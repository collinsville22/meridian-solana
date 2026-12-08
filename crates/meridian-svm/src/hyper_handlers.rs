//! Phase 1 / 2 / 3 Instruction Handlers (`0x04`, `0x06..0x09`, `0x13..0x14`, `0x33..0x34`, `0x48..0x4A`)
//! for MERIDIAN Hyper-Simplex (`2–64` outcomes), `CompactBinarySlab` (`9,264 B`), Timelocked
//! `GlobalConfig` Governance, Permissionless `SweepEvictedOrphans`, and `CloseAccountRent`.

use meridian_core::{
    compact_slab::{
        cancel_compact_hyper_order, cancel_compact_standalone_order, execute_compact_hyper_trade,
        execute_compact_standalone_trade, init_standalone_compact_binary_market,
        place_compact_hyper_order, place_compact_standalone_order,
        promote_hyper_outcome_to_compact_slab,
    },
    error::MeridianError,
    governance::{
        update_global_config_with_slab, validate_close_compact_slab, validate_close_hyper_market,
        validate_close_hyper_position, validate_close_lp_position, validate_close_margin_account,
        validate_close_market_and_slab,
    },
    hyper_simplex::{
        ensure_hyper_position_bound, execute_hyper_simplex_trade,
        init_hyper_simplex_market_with_strike_bytes, manage_hyper_simplex_liquidity,
        redeem_hyper_simplex_position, resolve_or_eliminate_hyper_simplex,
    },
    oracle::{
        release_vault_market_exposure, EXPIRY_OUTAGE_GRACE_SEC, EXPIRY_PRINT_FREEZE_WINDOW_SEC,
    },
    payloads::{
        CancelCompactOrderArgs, CloseAccountArgs, CompactSlabTradeArgs, HyperSimplexLpArgs,
        HyperSimplexTradeArgs, InitCompactBinaryArgs, InitHyperSimplexArgs, PlaceCompactOrderArgs,
        RedeemHyperSimplexArgs, ResolveHyperSimplexArgs, SweepOrphansArgs, UpdateGlobalConfigArgs,
        CLOSE_TARGET_COMPACT_SLAB, CLOSE_TARGET_HYPER_MARKET, CLOSE_TARGET_HYPER_POSITION,
        CLOSE_TARGET_LP_POSITION, CLOSE_TARGET_MARGIN_ACCOUNT, CLOSE_TARGET_MARKET_AND_SLAB,
        GOV_ACTION_SWEEP_PROTOCOL_FEES, HYPER_RESOLVE_DCR_CHALLENGE, HYPER_RESOLVE_DCR_PROPOSE,
        HYPER_RESOLVE_ELIMINATE_OUTCOME, HYPER_RESOLVE_PYTH_RANGE, TIF_FILL_OR_KILL,
        TIF_IMMEDIATE_OR_CANCEL,
    },
    slab::sweep_evicted_orphans,
    state::{
        CompactBinarySlab, GlobalConfig, GovernanceTimelock, HyperSimplexMarket,
        HyperSimplexPosition, LiquidityVault, LpPosition, MarginAccount, MarketState,
        OrderbookSlab, MARKET_STATUS_RESOLVED, MICRO_MIN_MARKET_ID, VAULT_KIND_BACKSTOP_MLP,
    },
    CLOSE_TARGET_COLLATERAL_EXT, CLOSE_TARGET_OPTION_SERIES, CLOSE_TARGET_WITHDRAW_TICKET,
    COMPACT_SLAB_SIZE, DISC_GLOBAL_CONFIG, DISC_HYPER_SIMPLEX_MARKET, DISC_HYPER_SIMPLEX_POSITION,
    DISC_LIQUIDITY_VAULT, GLOBAL_CONFIG_SIZE, GOVERNANCE_TIMELOCK_SIZE, HYPER_SIMPLEX_MARKET_SIZE,
    HYPER_SIMPLEX_POSITION_SIZE, LIQUIDITY_VAULT_SIZE, MARGIN_ACCOUNT_SIZE, MARKET_STATE_SIZE,
    ORDERBOOK_SLAB_SIZE, SEED_COMPACT_SLAB, SEED_GOV_TIMELOCK, SEED_HYPER_MARKET, SEED_HYPER_POS,
    SEED_LP_POS, SEED_MARKET_STATE, SEED_SLAB, SEED_VAULT_POOL,
};
use pinocchio::{
    account_info::{AccountInfo, RefMut},
    program_error::ProgramError,
    pubkey::Pubkey,
    ProgramResult,
};

use crate::{
    cpi::{close_pda_account, transfer_from_global_vault_signed, SPL_TOKEN_PROGRAM_ID},
    ed25519::{
        verify_council_merkle_proof, verify_pyth_lazer_batch_ed25519,
        verify_tee_hyper_dcr_quorum_ed25519, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{
        decode_packed_svm, init_account_zero_copy, load_account_mut, load_account_ref,
        load_verified_global_mut, load_verified_global_ref, load_verified_margin_mut,
        load_verified_margin_signer_mut, load_verified_market_mut, load_verified_market_ref,
        load_verified_slab_mut, pubkey_prefix_u64, read_clock_unix_timestamp, require_signer,
        require_writable, to_program_error, verify_margin_pda, verify_market_pda, verify_pda_find,
        verify_pda_with_bump, verify_slab_pda, verify_strict_margin_owner,
        verify_trader_or_delegate,
    },
    processor::{
        alloc_pda_with_bump, compute_fee_add_units, ensure_or_alloc_pda, find_optional_global,
        peek_account_discriminator, reconcile_global_solvency, reconcile_optional_global_solvency,
        GuardList, MakerGuardList,
    },
};

#[inline(never)]
fn verify_close_market_authority(
    program_id: &Pubkey,
    caller: &AccountInfo,
    auth_acct: &AccountInfo,
    micro_creator_pfx: u64,
) -> Result<(bool, bool), ProgramError> {
    if auth_acct.data_len() == GLOBAL_CONFIG_SIZE {
        let g = load_verified_global_ref(auth_acct, program_id)?;
        let is_admin = caller.key() == &g.admin_authority;
        Ok((is_admin, is_admin))
    } else if auth_acct.data_len() == MARGIN_ACCOUNT_SIZE {
        let cm = load_account_ref::<MarginAccount>(auth_acct, program_id)?;
        verify_margin_pda(auth_acct, &cm, program_id)?;
        let ok = verify_strict_margin_owner(caller, &cm).is_ok()
            && micro_creator_pfx != 0
            && pubkey_prefix_u64(auth_acct.key()) == micro_creator_pfx;
        Ok((ok, false))
    } else {
        Ok((false, false))
    }
}

#[inline(never)]
fn verify_hyper_market_pda(
    acct: &AccountInfo,
    event_id: u32,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let id_le = event_id.to_le_bytes();
    let b = [bump];
    verify_pda_with_bump(
        acct.key(),
        &[SEED_HYPER_MARKET, id_le.as_slice(), b.as_slice()],
        program_id,
    )
}

#[inline(never)]
fn verify_hyper_pos_pda(
    acct: &AccountInfo,
    event_id: u32,
    owner: &[u8; 32],
    subaccount_id: u16,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = event_id.to_le_bytes();
    let sub_le = subaccount_id.to_le_bytes();
    if bump != 0 {
        let b = [bump];
        if verify_pda_with_bump(
            acct.key(),
            &[
                SEED_HYPER_POS,
                id_le.as_slice(),
                owner.as_slice(),
                sub_le.as_slice(),
                b.as_slice(),
            ],
            program_id,
        )
        .is_ok()
        {
            return Ok(bump);
        }
    }
    verify_pda_find(
        acct.key(),
        &[
            SEED_HYPER_POS,
            id_le.as_slice(),
            owner.as_slice(),
            sub_le.as_slice(),
        ],
        program_id,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn load_or_init_hyper_pos<'a>(
    program_id: &Pubkey,
    payer: &AccountInfo,
    pos_acct: &'a AccountInfo,
    accounts: &[AccountInfo],
    event_id: u32,
    owner: &[u8; 32],
    subaccount_id: u16,
    expected_bump: u8,
) -> Result<(RefMut<'a, HyperSimplexPosition>, u8), ProgramError> {
    let pos_initialized = pos_acct.is_owned_by(program_id)
        && pos_acct.data_len() == HYPER_SIMPLEX_POSITION_SIZE
        && peek_account_discriminator(pos_acct)? == DISC_HYPER_SIMPLEX_POSITION;
    if pos_initialized {
        let p = load_account_mut::<HyperSimplexPosition>(pos_acct, program_id)?;
        let bump =
            verify_hyper_pos_pda(pos_acct, event_id, owner, subaccount_id, p.bump, program_id)?;
        if p.bump != 0 && expected_bump != 0 && expected_bump != p.bump {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        Ok((p, bump))
    } else {
        let id_le = event_id.to_le_bytes();
        let sub_le = subaccount_id.to_le_bytes();
        let pos_bump = verify_pda_find(
            pos_acct.key(),
            &[
                SEED_HYPER_POS,
                id_le.as_slice(),
                owner.as_slice(),
                sub_le.as_slice(),
            ],
            program_id,
        )?;
        // `[NEW-P1-4]`: Reject bogus non-zero `expected_bump` BEFORE SBF PDA allocation
        // and always persist canonical `pos_bump`!
        if expected_bump != 0 && expected_bump != pos_bump {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        alloc_pda_with_bump(
            payer,
            pos_acct,
            accounts,
            program_id,
            &[
                SEED_HYPER_POS,
                id_le.as_slice(),
                owner.as_slice(),
                sub_le.as_slice(),
            ],
            pos_bump,
            HYPER_SIMPLEX_POSITION_SIZE,
        )?;
        let p = init_account_zero_copy::<HyperSimplexPosition>(pos_acct, program_id)?;
        Ok((p, pos_bump))
    }
}

#[inline(never)]
fn verify_compact_slab_pda(
    acct: &AccountInfo,
    market_id: u16,
    event_id: u32,
    outcome_idx: u8,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let b = [bump];
    if event_id != 0 {
        let ev_le = event_id.to_le_bytes();
        let out_b = [outcome_idx];
        verify_pda_with_bump(
            acct.key(),
            &[
                SEED_COMPACT_SLAB,
                ev_le.as_slice(),
                out_b.as_slice(),
                b.as_slice(),
            ],
            program_id,
        )
    } else {
        let id_le = market_id.to_le_bytes();
        verify_pda_with_bump(
            acct.key(),
            &[SEED_COMPACT_SLAB, id_le.as_slice(), b.as_slice()],
            program_id,
        )
    }
}

/// Opcode `0x04`: `UpdateGlobalConfig` — Timelocked `GlobalConfig` governance + protocol fee sweep.
/// Accounts: `0: Caller[S,W]`, `1: GlobalConfig[W]`, `2: GovernanceTimelock[W]`,
///           optional `3: MarketOrHyperMarket[W]`, `4: VaultUsdc[W]`, `5: DestUsdc[W]`, `6: TokenProgram`,
///           optional `7: OrderbookSlab[W]` (for flat wound-down/resolved micro-slab funding-dust sweep), `SystemProgram`
#[inline(never)]
pub fn process_update_global_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;

    let args: UpdateGlobalConfigArgs = decode_packed_svm(payload)?;
    let _ = ensure_or_alloc_pda(
        a0,
        a2,
        accounts,
        program_id,
        &[SEED_GOV_TIMELOCK],
        GOVERNANCE_TIMELOCK_SIZE,
    )?;

    let opt_sweep_accts = match rest.get(1..4) {
        Some([a4, a5, a6]) => Some((a4, a5, a6)),
        _ => None,
    };

    let (global_bump, swept) = {
        let mut global = load_verified_global_mut(a1, program_id)?;
        if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES {
            if let Some((a4, a5, a6)) = opt_sweep_accts {
                require_writable(a4)?;
                require_writable(a5)?;
                if a6.key() != &SPL_TOKEN_PROGRAM_ID {
                    return Err(ProgramError::IncorrectProgramId);
                }
                // `[NEW-P0-2]`: ALL trading fees & cashback pools physically reside in `global.insurance_vault`
                // (`mkt.usdc_vault` only holds temporary unfinalized SPL DCR bonds!). Always bind `accounts[4]`
                // strictly to `global.insurance_vault` BEFORE mutating market/global state!
                if a4.key() != &global.insurance_vault {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
            }
        }
        let mut timelock = init_account_zero_copy::<GovernanceTimelock>(a2, program_id)?;
        let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);

        let mut opt_mkt_guard: Option<RefMut<MarketState>> = None;
        let mut opt_hm_guard: Option<RefMut<HyperSimplexMarket>> = None;
        let mut opt_slab_guard: Option<RefMut<OrderbookSlab>> = None;
        if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES {
            if let Some(a3) = rest.first() {
                require_writable(a3)?;
                if a3.data_len() == MARKET_STATE_SIZE {
                    let mkt = load_verified_market_mut(a3, program_id)?;
                    if let Some(slab_acct) = rest.get(1..).and_then(|tail| {
                        tail.iter().find(|acct| {
                            acct.is_owned_by(program_id) && acct.data_len() == ORDERBOOK_SLAB_SIZE
                        })
                    }) {
                        require_writable(slab_acct)?;
                        opt_slab_guard = Some(load_verified_slab_mut(
                            slab_acct,
                            Some(mkt.market_id),
                            program_id,
                        )?);
                    }
                    opt_mkt_guard = Some(mkt);
                } else if a3.data_len() == HYPER_SIMPLEX_MARKET_SIZE {
                    let hm = load_account_mut::<HyperSimplexMarket>(a3, program_id)?;
                    verify_hyper_market_pda(a3, hm.event_id, hm.bump, program_id)?;
                    opt_hm_guard = Some(hm);
                }
            }
        }

        let res = update_global_config_with_slab(
            &mut global,
            &mut timelock,
            *a0.key(),
            now_ts_s,
            opt_mkt_guard.as_deref_mut(),
            opt_hm_guard.as_deref_mut(),
            opt_slab_guard.as_deref_mut(),
            &args,
        )
        .map_err(to_program_error)?;

        (global.bump, res)
    };

    #[cfg(target_os = "solana")]
    if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES && swept > 0 && opt_sweep_accts.is_none() {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    if args.action == GOV_ACTION_SWEEP_PROTOCOL_FEES && swept > 0 {
        if let Some((a4, a5, a6)) = opt_sweep_accts {
            transfer_from_global_vault_signed(a4, a5, a1, a6, swept, global_bump)?;
        }
    }

    Ok(())
}

/// Opcode `0x06`: `InitHyperSimplexMarket` — 1-tx atomic creation of `4,096 B` `HyperSimplexMarket` (`2–64` outcomes).
/// Accounts: `0: Creator[S,W]`, `1: GlobalConfig[W]`, `2: HyperSimplexMarket[W]`,
///           `3: CreatorMargin[W]`, `4: CreatorHyperPos[W]`, optional `5: SystemProgram`
#[inline(never)]
pub fn process_init_hyper_simplex_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;

    let args: InitHyperSimplexArgs = decode_packed_svm(payload)?;
    let base_sz = core::mem::size_of::<InitHyperSimplexArgs>();
    let trailing = payload
        .get(base_sz..)
        .ok_or_else(|| to_program_error(MeridianError::PayloadTooShort))?;
    if !trailing.len().is_multiple_of(16) || trailing.len() / 16 > 64 {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }

    let id_le = args.event_id.to_le_bytes();
    let mkt_bump = verify_pda_find(a2.key(), &[SEED_HYPER_MARKET, id_le.as_slice()], program_id)?;
    if args.bump != mkt_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let mut creator_margin = load_verified_margin_mut(a3, program_id)?;
    // `[NEW-P2-7]`: Market creation locks creator bond & subsidy — require strict margin owner!
    verify_strict_margin_owner(a0, &creator_margin)?;
    // `[P0-2]`: Enforce subaccount match so a subaccount delegate CANNOT redirect LP shares to another subaccount!
    if args.creator_subaccount_id != creator_margin.subaccount_id {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let sub_le = args.creator_subaccount_id.to_le_bytes();
    alloc_pda_with_bump(
        a0,
        a2,
        accounts,
        program_id,
        &[SEED_HYPER_MARKET, id_le.as_slice()],
        mkt_bump,
        HYPER_SIMPLEX_MARKET_SIZE,
    )?;
    let pos_bump = ensure_or_alloc_pda(
        a0,
        a4,
        accounts,
        program_id,
        &[
            SEED_HYPER_POS,
            id_le.as_slice(),
            creator_margin.owner.as_slice(),
            sub_le.as_slice(),
        ],
        HYPER_SIMPLEX_POSITION_SIZE,
    )?;

    let mut global = load_verified_global_mut(a1, program_id)?;
    let mut hm = init_account_zero_copy::<HyperSimplexMarket>(a2, program_id)?;
    let mut creator_pos = init_account_zero_copy::<HyperSimplexPosition>(a4, program_id)?;
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let pre_debt = creator_margin.realized_borrowed_usdc_cents();

    init_hyper_simplex_market_with_strike_bytes(
        &mut global,
        &mut hm,
        &mut creator_margin,
        &mut creator_pos,
        now_ts_s,
        &args,
        trailing,
        pos_bump,
    )
    .map_err(to_program_error)?;
    // `[P0-10]`: Reconcile creator negative-USDC debt against `GlobalConfig`!
    let post_debt = creator_margin.realized_borrowed_usdc_cents();
    global
        .reconcile_borrowed_usdc_cents(pre_debt, post_debt, true)
        .map_err(to_program_error)?;

    Ok(())
}

/// Opcode `0x07`: `InitCompactBinaryMarket` — 1-tx atomic creation of standalone `MarketState + CompactBinarySlab`
/// (`hyper_event_id == 0`) OR Elastic CLOB Promotion of `outcome_idx` on `HyperSimplexMarket` (`hyper_event_id != 0`).
/// Standalone Accounts: `0: Creator[S,W]`, `1: GlobalConfig[W]`, `2: MarketState[W]`, `3: CompactBinarySlab[W]`, `4: CreatorMargin[W]`, optional `5: SystemProgram`
/// Promoted Accounts: `0: Payer[S,W]`, `1: GlobalConfig`, `2: HyperSimplexMarket[W]`, `3: CompactBinarySlab[W]`, optional `4: SystemProgram`
#[inline(never)]
pub fn process_init_compact_binary_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;
    require_writable(a3)?;

    let args: InitCompactBinaryArgs = decode_packed_svm(payload)?;

    if args.hyper_event_id != 0 {
        // Mode B: Promote outcome_idx of HyperSimplexMarket to a 9,264 B CompactBinarySlab
        let ev_le = args.hyper_event_id.to_le_bytes();
        let out_b = [args.outcome_idx];
        let slab_bump = ensure_or_alloc_pda(
            a0,
            a3,
            accounts,
            program_id,
            &[SEED_COMPACT_SLAB, ev_le.as_slice(), out_b.as_slice()],
            COMPACT_SLAB_SIZE,
        )?;
        let mut hm = load_account_mut::<HyperSimplexMarket>(a2, program_id)?;
        verify_hyper_market_pda(a2, hm.event_id, hm.bump, program_id)?;
        if hm.event_id != args.hyper_event_id {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        // `[P0-1]`: Reject non-zero discriminator on `CompactBinarySlab` before initializing!
        if peek_account_discriminator(a3)? != 0 {
            return Err(to_program_error(MeridianError::MarketAlreadyResolved));
        }
        let mut slab = init_account_zero_copy::<CompactBinarySlab>(a3, program_id)?;
        promote_hyper_outcome_to_compact_slab(
            &mut hm,
            &mut slab,
            *a2.key(),
            args.outcome_idx,
            slab_bump,
        )
        .map_err(to_program_error)?;
        // `[P1-4]`: Pin Mode B promoter pubkey so ONLY promoter (or creator refunding promoter) reclaims rent!
        slab.set_hyper_promoter_pubkey(*a0.key());
        return Ok(());
    }

    // Mode A: Standalone 1-tx binary MarketState (1,024 B) + CompactBinarySlab (9,264 B)
    let Some(a4) = rest.first() else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a1)?;
    require_writable(a4)?;

    let id_le = args.market_id.to_le_bytes();
    let mkt_bump = verify_pda_find(a2.key(), &[SEED_MARKET_STATE, id_le.as_slice()], program_id)?;
    let slab_bump = verify_pda_find(a3.key(), &[SEED_COMPACT_SLAB, id_le.as_slice()], program_id)?;
    if args.market_bump != mkt_bump || args.slab_bump != slab_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    // `[P0-1]`: Strictly reject overwriting ANY already-initialized `MarketState` or `CompactBinarySlab`!
    if (a2.data_len() >= 8 && peek_account_discriminator(a2)? != 0)
        || (a3.data_len() >= 8 && peek_account_discriminator(a3)? != 0)
    {
        return Err(to_program_error(MeridianError::MarketAlreadyResolved));
    }

    // `[NEW-P1-5]`: Prevent permissionless squatting of Core `market_id < MICRO_MIN_MARKET_ID` (`0x8000`)!
    // `[NEW-P2-7]`: Require strict margin owner BEFORE SBF PDA allocation so unauthorized callers
    // fail fast without spending CU on SystemProgram CPIs or mutating account discriminators.
    let mut global = load_verified_global_mut(a1, program_id)?;
    if args.market_id < MICRO_MIN_MARKET_ID && a0.key() != &global.admin_authority {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    let mut creator = load_verified_margin_mut(a4, program_id)?;
    verify_strict_margin_owner(a0, &creator)?;

    alloc_pda_with_bump(
        a0,
        a2,
        accounts,
        program_id,
        &[SEED_MARKET_STATE, id_le.as_slice()],
        mkt_bump,
        MARKET_STATE_SIZE,
    )?;
    alloc_pda_with_bump(
        a0,
        a3,
        accounts,
        program_id,
        &[SEED_COMPACT_SLAB, id_le.as_slice()],
        slab_bump,
        COMPACT_SLAB_SIZE,
    )?;

    let mut market = init_account_zero_copy::<MarketState>(a2, program_id)?;
    let mut slab = init_account_zero_copy::<CompactBinarySlab>(a3, program_id)?;

    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let pre_debt = creator.realized_borrowed_usdc_cents();
    init_standalone_compact_binary_market(
        &mut global,
        &mut market,
        &mut slab,
        &mut creator,
        *a2.key(),
        *a3.key(),
        now_ts_s,
        &args,
    )
    .map_err(to_program_error)?;
    let post_debt = creator.realized_borrowed_usdc_cents();
    global
        .reconcile_borrowed_usdc_cents(pre_debt, post_debt, true)
        .map_err(to_program_error)?;

    Ok(())
}

#[inline(never)]
fn resolve_hyper_pyth_range(
    accounts: &[AccountInfo],
    global: &GlobalConfig,
    hm: &mut HyperSimplexMarket,
    eff_args: &mut ResolveHyperSimplexArgs,
    now_ts_s: i64,
) -> ProgramResult {
    let (Some(sysvar_acct), Some(lazer_acct)) = (accounts.get(3), accounts.get(4)) else {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    };
    if sysvar_acct.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    }
    let batch = verify_pyth_lazer_batch_ed25519(
        sysvar_acct,
        lazer_acct,
        eff_args.ed25519_ix_idx,
        &global.pyth_lazer_storage,
        now_ts_s,
    )?;
    let feed = batch.find_by_id(hm.pyth_lazer_feed_id)?;
    // `[P1-1]`: Mirror `process_settle_parametric` (`processor.rs:1937-1972`) — enforce
    // `conf_bps <= 500`, exact expiry print (`lazer_ts_us == expiry_ts_s * 1_000_000`)
    // or post-`EXPIRY_OUTAGE_GRACE_SEC` freshness bounds to defeat cherry-picking!
    if feed.price_micro_usdc == 0 || feed.conf_bps > 500 {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    }
    let batch_ts_s = (batch.timestamp_us / 1_000_000) as i64;
    let eff_now_s = read_clock_unix_timestamp(now_ts_s.max(batch_ts_s));
    if eff_now_s < hm.expiry_ts_s {
        return Err(to_program_error(MeridianError::MarketNotResolved));
    }
    let canonical_expiry_us = (hm.expiry_ts_s.max(0) as u64).saturating_mul(1_000_000);
    let publish_exact_expiry = hm.expiry_ts_s > 0 && batch.timestamp_us == canonical_expiry_us;
    if publish_exact_expiry {
        hm.last_lazer_ts_us = batch.timestamp_us;
    } else if eff_now_s > hm.expiry_ts_s.saturating_add(EXPIRY_OUTAGE_GRACE_SEC) {
        if batch_ts_s < hm.expiry_ts_s
            || (eff_now_s - batch_ts_s).abs() > EXPIRY_PRINT_FREEZE_WINDOW_SEC
            || batch.timestamp_us < hm.last_lazer_ts_us
        {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        hm.last_lazer_ts_us = batch.timestamp_us;
    } else {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    }
    eff_args.spot_or_extra = feed.price_micro_usdc;
    Ok(())
}

#[inline(never)]
fn verify_hyper_dcr_tee_attestation(
    accounts: &[AccountInfo],
    hm_key: &Pubkey,
    global: &GlobalConfig,
    hm: &HyperSimplexMarket,
    args: &ResolveHyperSimplexArgs,
    now_ts_s: i64,
) -> Result<u8, ProgramError> {
    let sysvar = accounts
        .iter()
        .find(|a| a.key() == &SYSVAR_INSTRUCTIONS_ID)
        .ok_or_else(|| to_program_error(MeridianError::InvalidEd25519Attestation))?;
    let (ev_hash, att_ts, out_code, mask) = verify_tee_hyper_dcr_quorum_ed25519(
        sysvar,
        args.ed25519_ix_idx,
        &global.tee_enclave_signers,
        global.tee_quorum_threshold,
        hm_key,
        &hm.resolution_spec_hash,
    )?;
    let expected_code = if args.action == HYPER_RESOLVE_ELIMINATE_OUTCOME {
        0x8000u16 | (args.outcome_idx as u16)
    } else {
        args.outcome_idx as u16
    };
    // `[P2-1]`: Enforce `att_ts >= hm.created_ts_s && att_ts <= now_ts_s + 60`!
    if ev_hash != args.evidence_hash
        || att_ts <= 0
        || att_ts < hm.created_ts_s
        || (now_ts_s > 0 && att_ts > now_ts_s.saturating_add(60))
        || out_code != expected_code
    {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    }
    Ok(mask)
}

type HyperResolveMargins<'a> = (
    Option<RefMut<'a, MarginAccount>>,
    Option<RefMut<'a, MarginAccount>>,
);

#[inline(never)]
fn load_hyper_resolve_margins<'a>(
    program_id: &Pubkey,
    caller: &AccountInfo,
    trailing: &'a [AccountInfo],
    action: u8,
) -> Result<HyperResolveMargins<'a>, ProgramError> {
    let mut actor_m: Option<RefMut<MarginAccount>> = None;
    let mut actor_m_key = [0u8; 32];
    let mut other_m: Option<RefMut<MarginAccount>> = None;
    let check_auth = matches!(
        action,
        HYPER_RESOLVE_DCR_PROPOSE | HYPER_RESOLVE_DCR_CHALLENGE
    );
    for acct in trailing {
        if acct.is_owned_by(program_id) && acct.data_len() == MARGIN_ACCOUNT_SIZE {
            require_writable(acct)?;
            if actor_m.is_some() && acct.key() == &actor_m_key {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            if actor_m.is_some() && other_m.is_some() {
                continue;
            }
            let m = load_account_mut::<MarginAccount>(acct, program_id)?;
            verify_margin_pda(acct, &m, program_id)?;
            if actor_m.is_none() {
                if check_auth {
                    verify_trader_or_delegate(caller, &m)?;
                }
                actor_m_key = *acct.key();
                actor_m = Some(m);
            } else {
                other_m = Some(m);
            }
        }
    }
    Ok((actor_m, other_m))
}

/// Opcode `0x08`: `ResolveOrEliminateHyperSimplex`
/// Accounts: `0: Caller[S]`, `1: GlobalConfig`, `2: HyperSimplexMarket[W]`,
///           optional `3..`: ActorMargin[W], OtherMargin[W], SysvarInstructions, PythLazerStorage
#[inline(never)]
pub fn process_resolve_hyper_simplex(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;

    let args: ResolveHyperSimplexArgs = decode_packed_svm(payload)?;
    let trailing_proof = payload
        .get(core::mem::size_of::<ResolveHyperSimplexArgs>()..)
        .unwrap_or(&[]);

    let mut eff_args = args;
    let mut tee_mask: u8 = 0;

    let mut hm = load_account_mut::<HyperSimplexMarket>(a2, program_id)?;
    verify_hyper_market_pda(a2, hm.event_id, hm.bump, program_id)?;

    let (now_ts_s, is_council, float_unit) = {
        let global = load_verified_global_ref(a1, program_id)?;
        let ts = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(hm.created_ts_s));
        let council =
            verify_council_merkle_proof(a0.key(), &global.dcr_council_merkle_root, trailing_proof);
        if args.action == HYPER_RESOLVE_PYTH_RANGE {
            resolve_hyper_pyth_range(accounts, &global, &mut hm, &mut eff_args, ts)?;
        } else if args.action == HYPER_RESOLVE_DCR_PROPOSE
            || (args.action == HYPER_RESOLVE_ELIMINATE_OUTCOME && !council)
        {
            tee_mask =
                verify_hyper_dcr_tee_attestation(accounts, a2.key(), &global, &hm, &args, ts)?;
        }
        (ts, council, global.usdc_float_unit_micro())
    };

    let (pre_actor_debt, post_actor_debt, pre_other_debt, post_other_debt, fee_add_units) = {
        let (mut actor_m, mut other_m) =
            load_hyper_resolve_margins(program_id, a0, trailing, args.action)?;
        let pre_a = actor_m
            .as_deref()
            .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
        let pre_o = other_m
            .as_deref()
            .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
        let pre_prot_fee = hm.protocol_fee_micro_usdc;
        let actor_owner_pk = actor_m.as_deref().map_or(*a0.key(), |m| m.owner);

        let _ = resolve_or_eliminate_hyper_simplex(
            &mut hm,
            actor_m.as_deref_mut(),
            other_m.as_deref_mut(),
            actor_owner_pk,
            now_ts_s,
            is_council,
            tee_mask,
            &eff_args,
        )
        .map_err(to_program_error)?;

        let post_a = actor_m
            .as_deref()
            .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
        let post_o = other_m
            .as_deref()
            .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
        let f_units =
            compute_fee_add_units(pre_prot_fee, hm.protocol_fee_micro_usdc, float_unit, false);
        (pre_a, post_a, pre_o, post_o, f_units)
    };
    drop(hm);

    let enforce_cap = matches!(
        args.action,
        HYPER_RESOLVE_DCR_PROPOSE | HYPER_RESOLVE_DCR_CHALLENGE
    );
    // `[P0-10 / P0-16]`: Reconcile margin debts & slashed-bond protocol fee float!
    reconcile_global_solvency(
        a1,
        program_id,
        &[
            (pre_actor_debt, post_actor_debt),
            (pre_other_debt, post_other_debt),
        ],
        fee_add_units,
        0,
        enforce_cap,
    )?;
    Ok(())
}

#[inline(never)]
fn close_target_market_and_slab(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market_id: u16,
) -> ProgramResult {
    let [a0, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    // `[P0-11]`: Payer-only abort-close path when `accounts[2]` is an uninitialized
    // (`disc == 0`) multi-tx `OrderbookSlab` PDA (`[SEED_SLAB, market_id]`) with pinned
    // step-1 payer in `[8..40]`!
    if a2.is_owned_by(program_id) && a2.data_len() >= 40 && peek_account_discriminator(a2)? == 0 {
        let id_le = market_id.to_le_bytes();
        let _ = verify_pda_find(a2.key(), &[SEED_SLAB, id_le.as_slice()], program_id)?;
        let pinned_ok = {
            let data = unsafe { a2.borrow_data_unchecked() };
            data.get(8..40)
                .is_some_and(|p| p != [0u8; 32] && p == a0.key().as_slice())
        };
        if !pinned_ok {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        return close_pda_account(a2, a1, program_id);
    }

    let [a3, a4, trailing @ ..] = rest else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a3)?;
    let (closed_mkt_id, closed_rg_id, closed_is_micro, is_admin_caller) = {
        let mkt = load_account_ref::<MarketState>(a2, program_id)?;
        let slab = load_account_ref::<OrderbookSlab>(a3, program_id)?;
        if mkt.market_id != market_id
            || slab.header.market_id != market_id
            || mkt.orderbook_slab != *a3.key()
        {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        verify_market_pda(a2, mkt.market_id, mkt.bump, program_id)?;
        verify_slab_pda(a3, mkt.market_id, slab.header.bump, program_id)?;
        // Strictly verify rent-reclaim authority (`GlobalConfig::admin_authority` or micro creator margin!)
        let (auth_ok, is_admin) = verify_close_market_authority(
            program_id,
            a0,
            a4,
            slab.header.micro_creator_margin_prefix(),
        )?;
        if !auth_ok {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        validate_close_market_and_slab(&mkt, &slab).map_err(to_program_error)?;
        (
            mkt.market_id,
            mkt.risk_group_id,
            mkt.is_micro_slab(),
            is_admin,
        )
    };
    // Admin-only residual `BackstopMlpVault` VaR release on closed core (non-micro) markets!
    if is_admin_caller && !closed_is_micro {
        for extra in trailing {
            if extra.is_owned_by(program_id)
                && extra.is_writable()
                && extra.data_len() == LIQUIDITY_VAULT_SIZE
                && peek_account_discriminator(extra)? == DISC_LIQUIDITY_VAULT
            {
                let mut v = load_account_mut::<LiquidityVault>(extra, program_id)?;
                if v.vault_kind != VAULT_KIND_BACKSTOP_MLP || v.locked_exposure_micro_usdc != 0 {
                    continue;
                }
                let kind_b = [v.vault_kind];
                let zero_mkt = 0u16.to_le_bytes();
                let vb = [v.bump];
                verify_pda_with_bump(
                    extra.key(),
                    &[
                        SEED_VAULT_POOL,
                        kind_b.as_slice(),
                        zero_mkt.as_slice(),
                        vb.as_slice(),
                    ],
                    program_id,
                )?;
                let amt = v
                    .market_exposure_micro_usdc
                    .get((closed_mkt_id as usize) % 32)
                    .copied()
                    .unwrap_or(0);
                if amt > 0 {
                    release_vault_market_exposure(&mut v, closed_mkt_id, closed_rg_id, amt);
                }
            }
        }
    }
    close_pda_account(a3, a1, program_id)?;
    close_pda_account(a2, a1, program_id)
}

#[inline(never)]
fn close_target_compact_slab(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [a0, a1, a2, a3, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let close_companion_market = {
        let slab = load_account_ref::<CompactBinarySlab>(a2, program_id)?;
        if slab.header.market_key != *a3.key() {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        if slab.is_hyper_promoted() {
            require_writable(a3)?;
            let mut hm = load_account_mut::<HyperSimplexMarket>(a3, program_id)?;
            verify_hyper_market_pda(a3, hm.event_id, hm.bump, program_id)?;
            let promo_idx = slab.hyper_outcome_idx();
            verify_compact_slab_pda(a2, 0, hm.event_id, promo_idx, slab.header.bump, program_id)?;
            // `[P1-4]`: Only Mode B promoter (or creator sending rent to promoter) can reclaim rent!
            let promoter = slab.hyper_promoter_pubkey();
            let auth_ok = if promoter != [0u8; 32] {
                a0.key() == &promoter || (a0.key() == &hm.creator && a1.key() == &promoter)
            } else {
                a0.key() == &hm.creator
            };
            if !auth_ok {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            validate_close_compact_slab(&slab, None, Some(&hm)).map_err(to_program_error)?;
            if (promo_idx as usize) < 64 {
                hm.promoted_clob_mask &= !(1u64 << promo_idx);
            }
            false
        } else {
            let Some(a4) = rest.first() else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            require_writable(a3)?;
            let m = load_verified_market_ref(a3, program_id)?;
            if m.orderbook_slab != *a2.key() {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            verify_compact_slab_pda(a2, m.market_id, 0, 0, slab.header.bump, program_id)?;
            let (auth_ok, _) = verify_close_market_authority(
                program_id,
                a0,
                a4,
                slab.header.micro_creator_margin_prefix(),
            )?;
            if !auth_ok {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            validate_close_compact_slab(&slab, Some(&m), None).map_err(to_program_error)?;
            true
        }
    };
    close_pda_account(a2, a1, program_id)?;
    // `[P1-4]`: In standalone Mode A, close BOTH `CompactBinarySlab` AND `MarketState`!
    if close_companion_market {
        close_pda_account(a3, a1, program_id)?;
    }
    Ok(())
}

#[inline(never)]
fn close_target_hyper_position(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    event_id: u32,
) -> ProgramResult {
    let [a0, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    {
        let pos = load_account_ref::<HyperSimplexPosition>(a2, program_id)?;
        if pos.event_id != event_id {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        let _ = verify_hyper_pos_pda(
            a2,
            pos.event_id,
            &pos.owner,
            pos.subaccount_id,
            pos.bump,
            program_id,
        )?;
        validate_close_hyper_position(&pos, *a0.key()).map_err(to_program_error)?;
        // `[NEW-P2-2]`: If the parent `HyperSimplexMarket` is supplied at `accounts[3]`,
        // block closing the creator's position while creator bond/fees remain unclaimed!
        if let Some(hm_acct) = rest.first() {
            if hm_acct.is_owned_by(program_id)
                && hm_acct.data_len() == HYPER_SIMPLEX_MARKET_SIZE
                && peek_account_discriminator(hm_acct)? == DISC_HYPER_SIMPLEX_MARKET
            {
                let hm = load_account_ref::<HyperSimplexMarket>(hm_acct, program_id)?;
                verify_hyper_market_pda(hm_acct, hm.event_id, hm.bump, program_id)?;
                if hm.event_id == pos.event_id
                    && pos.owner == hm.creator
                    && (hm.creator_bond_micro_usdc > 0 || hm.creator_fee_micro_usdc > 0)
                {
                    return Err(to_program_error(MeridianError::MarketNotActive));
                }
            }
        }
    }
    close_pda_account(a2, a1, program_id)
}

/// Opcode `0x09`: `CloseAccountRent` — Full SOL rent reclamation across all drained MERIDIAN PDAs (`[P0-7]`).
/// Accounts: `0: AuthorityOrPayer[S,W]`, `1: Recipient[W]`, `2: TargetPda[W]`, optional `3: CompanionPda[W/R]`
#[inline(never)]
pub fn process_close_account_rent(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;

    let args: CloseAccountArgs = decode_packed_svm(payload)?;

    match args.target_kind {
        CLOSE_TARGET_MARKET_AND_SLAB => {
            close_target_market_and_slab(program_id, accounts, args.market_id)
        }
        CLOSE_TARGET_COMPACT_SLAB => close_target_compact_slab(program_id, accounts),
        CLOSE_TARGET_LP_POSITION => {
            {
                let lp = load_account_ref::<LpPosition>(a2, program_id)?;
                let _ = verify_pda_find(
                    a2.key(),
                    &[
                        SEED_LP_POS,
                        lp.vault_or_market.as_slice(),
                        lp.owner.as_slice(),
                    ],
                    program_id,
                )?;
                validate_close_lp_position(&lp, *a0.key()).map_err(to_program_error)?;
            }
            close_pda_account(a2, a1, program_id)
        }
        CLOSE_TARGET_MARGIN_ACCOUNT => {
            {
                let mut m = load_verified_margin_mut(a2, program_id)?;
                verify_strict_margin_owner(a0, &m)?;
                validate_close_margin_account(&mut m, *a0.key()).map_err(to_program_error)?;
            }
            close_pda_account(a2, a1, program_id)
        }
        CLOSE_TARGET_HYPER_MARKET => {
            {
                let hm = load_account_ref::<HyperSimplexMarket>(a2, program_id)?;
                if hm.event_id != args.event_id {
                    return Err(to_program_error(MeridianError::InvalidDiscriminator));
                }
                verify_hyper_market_pda(a2, hm.event_id, hm.bump, program_id)?;
                if a0.key() != &hm.creator {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
                validate_close_hyper_market(&hm).map_err(to_program_error)?;
            }
            close_pda_account(a2, a1, program_id)
        }
        CLOSE_TARGET_HYPER_POSITION => {
            close_target_hyper_position(program_id, accounts, args.event_id)
        }
        CLOSE_TARGET_OPTION_SERIES | CLOSE_TARGET_WITHDRAW_TICKET | CLOSE_TARGET_COLLATERAL_EXT => {
            crate::stage2_handlers::close_stage2_account_rent(
                program_id,
                accounts,
                args.target_kind,
            )
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}

/// Opcode `0x13`: `SweepEvictedOrphans` (`[P0-4]`)
/// Accounts: `0: Keeper[S]`, `1: MarketState[W]`, `2: OrderbookSlab[W]`, `3..: OwnerMargins[W]`
#[inline(never)]
pub fn process_sweep_evicted_orphans(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;

    let args: SweepOrphansArgs = decode_packed_svm(payload)?;
    let mut market = load_verified_market_mut(a1, program_id)?;
    if market.orderbook_slab != *a2.key() {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    let mut slab = load_verified_slab_mut(a2, Some(market.market_id), program_id)?;

    let mut opt_global_info: Option<&AccountInfo> = None;
    let mut guards: MakerGuardList<'_> = GuardList::new();
    let mut debt_pairs: [(u32, u32); 16] = [(0, 0); 16];
    for acct in core::iter::once(a3).chain(rest.iter()) {
        if acct.is_owned_by(program_id)
            && acct.data_len() == GLOBAL_CONFIG_SIZE
            && peek_account_discriminator(acct)? == DISC_GLOBAL_CONFIG
        {
            let _g_ref = load_verified_global_ref(acct, program_id)?;
            opt_global_info = Some(acct);
        } else if acct.is_owned_by(program_id)
            && acct.data_len() == MARGIN_ACCOUNT_SIZE
            && guards.len() < 16
        {
            require_writable(acct)?;
            let m = load_verified_margin_mut(acct, program_id)?;
            if let Some(dp) = debt_pairs.get_mut(guards.len()) {
                dp.0 = m.realized_borrowed_usdc_cents();
            }
            guards.push(m)?;
        }
    }
    let cnt = guards.len();
    if cnt == 0 {
        return Ok(());
    }
    sweep_with_guards(&mut market, &mut slab, &mut guards, args.max_sweeps)?;
    let mut any_debt_change = false;
    for (m, dp) in guards.as_slice().iter().zip(debt_pairs.iter_mut()) {
        dp.1 = m.realized_borrowed_usdc_cents();
        if dp.1 != dp.0 {
            any_debt_change = true;
        }
    }
    drop(guards);
    drop(slab);
    drop(market);
    let pairs = debt_pairs.get(..cnt).unwrap_or(&debt_pairs);
    // `[P0-10 / P0-14]`: Reconcile swept owner negative-USDC debt against `GlobalConfig[W]`!
    if any_debt_change {
        let g_info =
            opt_global_info.ok_or_else(|| to_program_error(MeridianError::MissingMarketState))?;
        reconcile_global_solvency(g_info, program_id, pairs, 0, 0, false)?;
    } else if let Some(g_info) = opt_global_info {
        reconcile_global_solvency(g_info, program_id, pairs, 0, 0, false)?;
    }
    Ok(())
}

#[inline(never)]
fn sweep_with_guards(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    guards: &mut MakerGuardList<'_>,
    max_sweeps: u8,
) -> ProgramResult {
    // Sweep iteratively per distinct owner margin account (zero heap, zero borrow conflicts)
    let mut remaining = if max_sweeps == 0 { 32u8 } else { max_sweeps };
    for m in guards.as_mut_slice().iter_mut() {
        if remaining == 0 {
            break;
        }
        let mut one: [&mut MarginAccount; 1] = [m];
        let swept =
            sweep_evicted_orphans(market, slab, &mut one, remaining).map_err(to_program_error)?;
        remaining = remaining.saturating_sub(swept.min(u8::MAX as u16) as u8);
    }
    Ok(())
}

#[inline(never)]
fn load_verified_compact_hyper_market<'a>(
    program_id: &Pubkey,
    hm_acct: &'a AccountInfo,
    slab_acct: &AccountInfo,
    slab: &CompactBinarySlab,
) -> Result<RefMut<'a, HyperSimplexMarket>, ProgramError> {
    let hm = load_account_mut::<HyperSimplexMarket>(hm_acct, program_id)?;
    verify_hyper_market_pda(hm_acct, hm.event_id, hm.bump, program_id)?;
    if slab.header.market_key != *hm_acct.key() || slab.hyper_event_id() != hm.event_id {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    verify_compact_slab_pda(
        slab_acct,
        0,
        hm.event_id,
        slab.hyper_outcome_idx(),
        slab.header.bump,
        program_id,
    )?;
    Ok(hm)
}

#[inline(never)]
fn load_verified_compact_standalone_market<'a>(
    program_id: &Pubkey,
    mkt_acct: &'a AccountInfo,
    slab_acct: &AccountInfo,
    slab: &CompactBinarySlab,
) -> Result<RefMut<'a, MarketState>, ProgramError> {
    let market = load_verified_market_mut(mkt_acct, program_id)?;
    if market.orderbook_slab != *slab_acct.key() || slab.header.market_id != market.market_id {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    verify_compact_slab_pda(
        slab_acct,
        market.market_id,
        0,
        0,
        slab.header.bump,
        program_id,
    )?;
    Ok(market)
}

/// Opcode `0x33`: `PlaceCompactSlabOrder` (Standalone OR Promoted Hyper-Simplex CLOB)
#[inline(never)]
pub fn process_place_compact_slab_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;

    let args: PlaceCompactOrderArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut slab = load_account_mut::<CompactBinarySlab>(a3, program_id)?;
    let mut margin = load_verified_margin_signer_mut(a4, a0, program_id)?;
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let pre_debt = margin.realized_borrowed_usdc_cents();

    if slab.is_hyper_promoted() {
        let Some(pos_acct) = rest.first() else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        require_writable(pos_acct)?;
        let mut hm = load_verified_compact_hyper_market(program_id, a2, a3, &slab)?;
        let sub_id = margin.subaccount_id;
        let (mut pos, pos_bump) = load_or_init_hyper_pos(
            program_id,
            a0,
            pos_acct,
            accounts,
            hm.event_id,
            &margin.owner,
            sub_id,
            0,
        )?;
        let _ = place_compact_hyper_order(
            &global,
            now_ts_s,
            &mut hm,
            &mut slab,
            &mut margin,
            &mut pos,
            sub_id,
            pos_bump,
            &args,
        )
        .map_err(to_program_error)?;
    } else {
        let mut market = load_verified_compact_standalone_market(program_id, a2, a3, &slab)?;
        let _ = place_compact_standalone_order(
            &global,
            now_ts_s,
            &mut market,
            &mut slab,
            &mut margin,
            &args,
        )
        .map_err(to_program_error)?;
    }
    let post_debt = margin.realized_borrowed_usdc_cents();
    drop(margin);
    drop(slab);
    drop(global);
    // `[P0-10]`: Reconcile margin negative-USDC debt against `GlobalConfig`!
    reconcile_global_solvency(a1, program_id, &[(pre_debt, post_debt)], 0, 0, true)?;
    Ok(())
}

/// Opcode `0x14`: `CancelCompactSlabOrder` (Standalone OR Promoted Hyper-Simplex CLOB)
#[inline(never)]
pub fn process_cancel_compact_slab_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;
    require_writable(a3)?;

    let args: CancelCompactOrderArgs = decode_packed_svm(payload)?;
    let mut slab = load_account_mut::<CompactBinarySlab>(a2, program_id)?;
    let mut margin = load_verified_margin_mut(a3, program_id)?;
    let pre_debt = margin.realized_borrowed_usdc_cents();
    let is_promoted = slab.is_hyper_promoted();

    if is_promoted {
        let Some(pos_acct) = rest.first() else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        require_writable(pos_acct)?;
        let mut hm = load_verified_compact_hyper_market(program_id, a1, a2, &slab)?;
        // `[NEW-P1-2]`: Allow permissionless cancel once resolved OR outcome eliminated so
        // abandoned resting orders can never permanently brick `0x09` rent reclamation!
        let permissionless_ok = hm.market_status == MARKET_STATUS_RESOLVED
            || !hm.is_outcome_active(slab.hyper_outcome_idx());
        if !permissionless_ok {
            verify_trader_or_delegate(a0, &margin)?;
        }
        let mut pos = load_account_mut::<HyperSimplexPosition>(pos_acct, program_id)?;
        let _ = verify_hyper_pos_pda(
            pos_acct,
            hm.event_id,
            &margin.owner,
            margin.subaccount_id,
            pos.bump,
            program_id,
        )?;
        let _ = cancel_compact_hyper_order(&mut hm, &mut slab, &mut margin, &mut pos, &args)
            .map_err(to_program_error)?;
    } else {
        let mut market = load_verified_compact_standalone_market(program_id, a1, a2, &slab)?;
        // `[NEW-P1-2]`: Allow permissionless cancel once resolved OR in micro wind-down!
        let permissionless_ok =
            market.market_status == MARKET_STATUS_RESOLVED || market.is_micro_slab_wind_down();
        if !permissionless_ok {
            verify_trader_or_delegate(a0, &margin)?;
        }
        let _ = cancel_compact_standalone_order(&mut market, &mut slab, &mut margin, &args)
            .map_err(to_program_error)?;
    }
    let post_debt = margin.realized_borrowed_usdc_cents();
    drop(margin);
    drop(slab);
    let trailing = if is_promoted {
        rest.get(1..).unwrap_or(&[])
    } else {
        rest
    };
    let opt_global_info = find_optional_global(trailing, program_id);
    reconcile_optional_global_solvency(
        opt_global_info,
        program_id,
        &[(pre_debt, post_debt)],
        true,
    )?;
    Ok(())
}

/// Opcode `0x34`: `ManageHyperSimplexLiquidity`
/// Accounts: `0: LP[S,W]`, `1: GlobalConfig`, `2: HyperSimplexMarket[W]`, `3: LpMargin[W]`, `4: LpHyperPos[W]`, optional `5: SystemProgram`
#[inline(never)]
pub fn process_manage_hyper_simplex_liquidity(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;

    let args: HyperSimplexLpArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut hm = load_account_mut::<HyperSimplexMarket>(a2, program_id)?;
    verify_hyper_market_pda(a2, hm.event_id, hm.bump, program_id)?;
    let mut lp_margin = load_verified_margin_signer_mut(a3, a0, program_id)?;
    // `[P0-2]`: Enforce subaccount match so a subaccount delegate CANNOT touch another subaccount's LP shares!
    if args.subaccount_id != lp_margin.subaccount_id {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let id_le = hm.event_id.to_le_bytes();
    let sub_le = args.subaccount_id.to_le_bytes();
    let pos_bump = verify_pda_find(
        a4.key(),
        &[
            SEED_HYPER_POS,
            id_le.as_slice(),
            lp_margin.owner.as_slice(),
            sub_le.as_slice(),
        ],
        program_id,
    )?;

    // `[NEW-P1-4]`: Reject bogus non-zero `args.pos_bump` BEFORE SBF PDA allocation
    // and always persist canonical `pos_bump`!
    if args.pos_bump != 0 && args.pos_bump != pos_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    let mut eff_args = args;
    eff_args.pos_bump = pos_bump;

    alloc_pda_with_bump(
        a0,
        a4,
        accounts,
        program_id,
        &[
            SEED_HYPER_POS,
            id_le.as_slice(),
            lp_margin.owner.as_slice(),
            sub_le.as_slice(),
        ],
        pos_bump,
        HYPER_SIMPLEX_POSITION_SIZE,
    )?;

    let mut lp_pos = init_account_zero_copy::<HyperSimplexPosition>(a4, program_id)?;
    let pre_debt = lp_margin.realized_borrowed_usdc_cents();
    let _ =
        manage_hyper_simplex_liquidity(&global, &mut hm, &mut lp_margin, &mut lp_pos, &eff_args)
            .map_err(to_program_error)?;
    let post_debt = lp_margin.realized_borrowed_usdc_cents();
    drop(lp_pos);
    drop(lp_margin);
    drop(hm);
    drop(global);
    // `[P0-10]`: Reconcile LP margin debt against `GlobalConfig`!
    reconcile_global_solvency(
        a1,
        program_id,
        &[(pre_debt, post_debt)],
        0,
        0,
        args.is_deposit != 0,
    )?;
    Ok(())
}

/// Opcode `0x48`: `ExecuteHyperSimplexTrade`
/// Accounts: `0: Trader[S,W]`, `1: GlobalConfig`, `2: HyperSimplexMarket[W]`, `3: TraderMargin[W]`, `4: TraderHyperPos[W]`, optional `5: SystemProgram`
#[inline(never)]
pub fn process_execute_hyper_simplex_trade(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;

    let args: HyperSimplexTradeArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut hm = load_account_mut::<HyperSimplexMarket>(a2, program_id)?;
    verify_hyper_market_pda(a2, hm.event_id, hm.bump, program_id)?;
    let mut trader = load_verified_margin_signer_mut(a3, a0, program_id)?;
    // `[P0-2]`: Enforce subaccount match so a subaccount delegate CANNOT touch another subaccount's shares!
    if args.subaccount_id != trader.subaccount_id {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let mut eff_args = args;
    let (mut pos, resolved_bump) = load_or_init_hyper_pos(
        program_id,
        a0,
        a4,
        accounts,
        hm.event_id,
        &trader.owner,
        args.subaccount_id,
        args.pos_bump,
    )?;
    if pos.bump != 0 || eff_args.pos_bump == 0 {
        eff_args.pos_bump = resolved_bump;
    }
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(hm.created_ts_s));
    let pre_debt = trader.realized_borrowed_usdc_cents();
    let pre_prot_fee = hm.protocol_fee_micro_usdc;
    let float_unit = global.usdc_float_unit_micro();
    let _ =
        execute_hyper_simplex_trade(&global, now_ts_s, &mut hm, &mut trader, &mut pos, &eff_args)
            .map_err(to_program_error)?;
    let post_debt = trader.realized_borrowed_usdc_cents();
    let fee_add_units =
        compute_fee_add_units(pre_prot_fee, hm.protocol_fee_micro_usdc, float_unit, false);
    drop(pos);
    drop(trader);
    drop(hm);
    drop(global);
    // `[P0-10 / P0-16]`: Reconcile trader debt & telescoping protocol fee float!
    reconcile_global_solvency(
        a1,
        program_id,
        &[(pre_debt, post_debt)],
        fee_add_units,
        0,
        true,
    )?;
    Ok(())
}

/// Opcode `0x49`: `RedeemHyperSimplexPosition`
/// Accounts: `0: Trader[S]`, `1: HyperSimplexMarket[W]`, `2: TraderMargin[W]`, `3: TraderHyperPos[W]`
#[inline(never)]
pub fn process_redeem_hyper_simplex_position(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a1)?;
    require_writable(a2)?;
    require_writable(a3)?;

    let args: RedeemHyperSimplexArgs = decode_packed_svm(payload)?;
    let mut hm = load_account_mut::<HyperSimplexMarket>(a1, program_id)?;
    verify_hyper_market_pda(a1, hm.event_id, hm.bump, program_id)?;
    let mut trader = load_verified_margin_signer_mut(a2, a0, program_id)?;
    // `[P0-2]`: Enforce subaccount match so a subaccount delegate CANNOT redeem another subaccount's shares!
    if args.subaccount_id != trader.subaccount_id {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    let pre_debt = trader.realized_borrowed_usdc_cents();
    let pos_initialized = a3.is_owned_by(program_id)
        && a3.data_len() == HYPER_SIMPLEX_POSITION_SIZE
        && peek_account_discriminator(a3)? == DISC_HYPER_SIMPLEX_POSITION;
    if pos_initialized {
        let mut pos = load_account_mut::<HyperSimplexPosition>(a3, program_id)?;
        let _ = verify_hyper_pos_pda(
            a3,
            hm.event_id,
            &trader.owner,
            args.subaccount_id,
            pos.bump,
            program_id,
        )?;
        let _ = redeem_hyper_simplex_position(&mut hm, &mut trader, &mut pos, &args)
            .map_err(to_program_error)?;
    } else if hm.market_status == MARKET_STATUS_RESOLVED
        && hm.event_id == args.event_id
        && trader.owner == hm.creator
        && (hm.creator_bond_micro_usdc > 0 || hm.creator_fee_micro_usdc > 0)
    {
        // `[NEW-P2-2]`: Even if the creator closed their `HyperSimplexPosition` earlier via `0x09`,
        // allow post-resolution creator bond + fee claim via `0x49` passing the canonical position PDA!
        let id_le = hm.event_id.to_le_bytes();
        let sub_le = args.subaccount_id.to_le_bytes();
        let _ = verify_pda_find(
            a3.key(),
            &[
                SEED_HYPER_POS,
                id_le.as_slice(),
                trader.owner.as_slice(),
                sub_le.as_slice(),
            ],
            program_id,
        )?;
        let claim = hm
            .creator_bond_micro_usdc
            .checked_add(hm.creator_fee_micro_usdc)
            .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
        let claim_i64 =
            i64::try_from(claim).map_err(|_| to_program_error(MeridianError::MathOverflow))?;
        trader.usdc_balance_micro = trader
            .usdc_balance_micro
            .checked_add(claim_i64)
            .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
        hm.creator_bond_micro_usdc = 0;
        hm.creator_fee_micro_usdc = 0;
    } else {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    let post_debt = trader.realized_borrowed_usdc_cents();
    drop(trader);
    drop(hm);
    let opt_global_info = find_optional_global(trailing, program_id);
    reconcile_optional_global_solvency(
        opt_global_info,
        program_id,
        &[(pre_debt, post_debt)],
        true,
    )?;
    Ok(())
}

enum CompactTradeTarget<'b> {
    Hyper {
        hm: &'b mut HyperSimplexMarket,
        taker_pos: &'b mut HyperSimplexPosition,
    },
    Standalone {
        market: &'b mut MarketState,
    },
}

struct CompactTradeLoopCtx<'a> {
    program_id: &'a Pubkey,
    global: &'a GlobalConfig,
    taker_key: &'a Pubkey,
    opt_taker_pos_key: Option<&'a Pubkey>,
    now_ts_s: i64,
    args: CompactSlabTradeArgs,
    maker_cnt: usize,
}

#[inline(never)]
fn check_compact_maker_aliases(
    accounts: &[AccountInfo],
    program_id: &Pubkey,
    is_hyper: bool,
    cnt: usize,
) -> ProgramResult {
    if is_hyper {
        for i in 0..cnt {
            let (Some(ma_i), Some(pa_i)) = (accounts.get(6 + i * 2), accounts.get(6 + i * 2 + 1))
            else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            for j in (i + 1)..cnt {
                if let (Some(ma_j), Some(pa_j)) =
                    (accounts.get(6 + j * 2), accounts.get(6 + j * 2 + 1))
                {
                    if ma_i.key() == ma_j.key() || pa_i.key() == pa_j.key() {
                        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                    }
                }
            }
        }
    } else {
        for i in 0..cnt {
            let Some(ma_i) = accounts.get(5 + i) else {
                break;
            };
            if !ma_i.is_owned_by(program_id) || ma_i.data_len() != MARGIN_ACCOUNT_SIZE {
                continue;
            }
            for j in (i + 1)..cnt {
                if let Some(ma_j) = accounts.get(5 + j) {
                    if ma_j.is_owned_by(program_id)
                        && ma_j.data_len() == MARGIN_ACCOUNT_SIZE
                        && ma_i.key() == ma_j.key()
                    {
                        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                    }
                }
            }
        }
    }
    Ok(())
}

#[inline(never)]
fn invoke_compact_trade_step(
    ctx: &CompactTradeLoopCtx<'_>,
    target: &mut CompactTradeTarget<'_>,
    slab: &mut CompactBinarySlab,
    taker: &mut MarginAccount,
    rem_args: &CompactSlabTradeArgs,
    opt_maker: Option<(&mut MarginAccount, Option<&AccountInfo>)>,
) -> Result<u64, ProgramError> {
    match target {
        CompactTradeTarget::Hyper { hm, taker_pos } => {
            if let Some((m, Some(pa))) = opt_maker {
                let mut p = load_account_mut::<HyperSimplexPosition>(pa, ctx.program_id)?;
                let _ = verify_hyper_pos_pda(
                    pa,
                    hm.event_id,
                    &m.owner,
                    m.subaccount_id,
                    p.bump,
                    ctx.program_id,
                )?;
                let mut one = [(m, &mut *p)];
                execute_compact_hyper_trade(
                    ctx.global,
                    ctx.now_ts_s,
                    hm,
                    slab,
                    taker,
                    taker_pos,
                    &mut one,
                    rem_args,
                )
                .map_err(to_program_error)
            } else {
                let mut empty: [(&mut MarginAccount, &mut HyperSimplexPosition); 0] = [];
                execute_compact_hyper_trade(
                    ctx.global,
                    ctx.now_ts_s,
                    hm,
                    slab,
                    taker,
                    taker_pos,
                    &mut empty,
                    rem_args,
                )
                .map_err(to_program_error)
            }
        }
        CompactTradeTarget::Standalone { market } => {
            if let Some((m, _)) = opt_maker {
                let mut one: [&mut MarginAccount; 1] = [m];
                execute_compact_standalone_trade(
                    ctx.global,
                    ctx.now_ts_s,
                    market,
                    slab,
                    taker,
                    &mut one,
                    rem_args,
                )
                .map_err(to_program_error)
            } else {
                let mut empty: [&mut MarginAccount; 0] = [];
                execute_compact_standalone_trade(
                    ctx.global,
                    ctx.now_ts_s,
                    market,
                    slab,
                    taker,
                    &mut empty,
                    rem_args,
                )
                .map_err(to_program_error)
            }
        }
    }
}

#[inline(never)]
fn run_compact_trade_retry_loop(
    ctx: &CompactTradeLoopCtx<'_>,
    accounts: &[AccountInfo],
    target: &mut CompactTradeTarget<'_>,
    slab: &mut CompactBinarySlab,
    taker: &mut MarginAccount,
    debt_pairs: &mut [(u32, u32); 25],
    debt_seen: &mut [bool; 25],
) -> ProgramResult {
    let mut rem_args = ctx.args;
    rem_args.tif = TIF_IMMEDIATE_OR_CANCEL;
    let mut total_filled = 0u64;
    let mut saw_missing_maker = false;
    let is_hyper = matches!(target, CompactTradeTarget::Hyper { .. });

    loop {
        if rem_args.max_lots == 0 {
            break;
        }
        let mut progress = false;
        let mut any_non_self = false;
        saw_missing_maker = false;
        for i in 0..ctx.maker_cnt {
            if rem_args.max_lots == 0 {
                break;
            }
            let (ma, opt_pa) = if is_hyper {
                let (Some(ma), Some(pa)) = (accounts.get(6 + i * 2), accounts.get(6 + i * 2 + 1))
                else {
                    break;
                };
                if ma.key() == ctx.taker_key
                    || ctx.opt_taker_pos_key.is_some_and(|pk| pa.key() == pk)
                {
                    continue;
                }
                (ma, Some(pa))
            } else {
                let Some(ma) = accounts.get(5 + i) else {
                    break;
                };
                if ma.key() == ctx.taker_key
                    || !ma.is_owned_by(ctx.program_id)
                    || ma.data_len() != MARGIN_ACCOUNT_SIZE
                {
                    continue;
                }
                (ma, None)
            };
            any_non_self = true;
            require_writable(ma)?;
            if let Some(pa) = opt_pa {
                require_writable(pa)?;
            }
            let mut m = load_verified_margin_mut(ma, ctx.program_id)?;
            let pre_m_debt = m.realized_borrowed_usdc_cents();
            let pre_orders = slab.header.active_order_count;
            let res = invoke_compact_trade_step(
                ctx,
                target,
                slab,
                taker,
                &rem_args,
                Some((&mut m, opt_pa)),
            );
            let post_m_debt = m.realized_borrowed_usdc_cents();
            let slot = 1 + i;
            if let (Some(dp), Some(ds)) = (debt_pairs.get_mut(slot), debt_seen.get_mut(slot)) {
                if !*ds {
                    *dp = (pre_m_debt, post_m_debt);
                    *ds = true;
                } else {
                    dp.1 = post_m_debt;
                }
            }
            if slab.header.active_order_count < pre_orders {
                progress = true;
            }
            match res {
                Ok(f) => {
                    if f > 0 {
                        total_filled += f;
                        rem_args.max_lots = rem_args.max_lots.saturating_sub(f);
                        progress = true;
                    }
                }
                Err(e) if e == to_program_error(MeridianError::MissingMakerMarginAccount) => {
                    saw_missing_maker = true;
                    continue;
                }
                Err(e) => return Err(e),
            }
        }
        // `[P2-3]`: Run self-order cancel pass consistently even when maker list contained ONLY taker!
        if !any_non_self {
            let f = invoke_compact_trade_step(ctx, target, slab, taker, &rem_args, None)?;
            total_filled += f;
            break;
        }
        if !progress {
            break;
        }
    }
    if total_filled == 0 && saw_missing_maker {
        return Err(to_program_error(MeridianError::MissingMakerMarginAccount));
    }
    if ctx.args.tif == TIF_FILL_OR_KILL && total_filled < ctx.args.max_lots {
        return Err(to_program_error(MeridianError::InvalidTickRange));
    }
    Ok(())
}

/// Opcode `0x4A`: `ExecuteCompactSlabTrade` (Standalone OR Promoted Hyper-Simplex CLOB)
/// Standalone Accounts: `0: Taker[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: CompactBinarySlab[W]`, `4: TakerMargin[W]`, `5..: MakerMargins[W]`
/// Promoted Accounts: `0: Taker[S]`, `1: GlobalConfig`, `2: HyperSimplexMarket[W]`, `3: CompactBinarySlab[W]`, `4: TakerMargin[W]`, `5: TakerHyperPos[W]`, `6..: pairs of (MakerMargin[W], MakerHyperPos[W])`
#[inline(never)]
pub fn process_execute_compact_slab_trade(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;

    let args: CompactSlabTradeArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut slab = load_account_mut::<CompactBinarySlab>(a3, program_id)?;
    let mut taker = load_verified_margin_signer_mut(a4, a0, program_id)?;
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let float_unit = global.usdc_float_unit_micro();
    let pre_taker_debt = taker.realized_borrowed_usdc_cents();
    // Per-account `(first_pre_debt, latest_post_debt)` tracking across all outer-loop passes:
    // slot `0` is taker; slots `1..=24` map 1-to-1 to maker index `i` (`0..24`), so multi-pass
    // fills/evictions can NEVER overflow or drop any maker's net debt reconciliation!
    let mut debt_pairs: [(u32, u32); 25] = [(0, 0); 25];
    let mut debt_seen: [bool; 25] = [false; 25];
    debt_pairs[0] = (pre_taker_debt, pre_taker_debt);
    debt_seen[0] = true;

    let fee_add_units: u32 = if slab.is_hyper_promoted() {
        let Some(taker_pos_acct) = rest.first() else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        require_writable(taker_pos_acct)?;
        let mut hm = load_verified_compact_hyper_market(program_id, a2, a3, &slab)?;
        // `[P1-5]`: Auto-allocate & bind `taker_pos` (`accounts[5]`) if fresh, matching `0x33` & `0x48`!
        let (mut taker_pos, taker_pos_bump) = load_or_init_hyper_pos(
            program_id,
            a0,
            taker_pos_acct,
            accounts,
            hm.event_id,
            &taker.owner,
            taker.subaccount_id,
            0,
        )?;
        ensure_hyper_position_bound(
            &mut taker_pos,
            hm.event_id,
            &taker,
            taker.subaccount_id,
            taker_pos_bump,
        )
        .map_err(to_program_error)?;

        let pre_prot_fee = hm.protocol_fee_micro_usdc;
        // Count only valid maker `(MarginAccount, HyperSimplexPosition)` pairs (ignoring trailing SystemProgram)
        let mut pair_cnt = 0usize;
        let mut scan = 6usize;
        while pair_cnt < 24 {
            let (Some(ma), Some(pa)) = (accounts.get(scan), accounts.get(scan + 1)) else {
                break;
            };
            if ma.is_owned_by(program_id)
                && ma.data_len() == MARGIN_ACCOUNT_SIZE
                && pa.is_owned_by(program_id)
            {
                pair_cnt += 1;
                scan += 2;
            } else {
                break;
            }
        }
        check_compact_maker_aliases(accounts, program_id, true, pair_cnt)?;
        let ctx = CompactTradeLoopCtx {
            program_id,
            global: &global,
            taker_key: a4.key(),
            opt_taker_pos_key: Some(taker_pos_acct.key()),
            now_ts_s,
            args,
            maker_cnt: pair_cnt,
        };
        let mut target = CompactTradeTarget::Hyper {
            hm: &mut hm,
            taker_pos: &mut taker_pos,
        };
        run_compact_trade_retry_loop(
            &ctx,
            accounts,
            &mut target,
            &mut slab,
            &mut taker,
            &mut debt_pairs,
            &mut debt_seen,
        )?;
        compute_fee_add_units(pre_prot_fee, hm.protocol_fee_micro_usdc, float_unit, false)
    } else {
        let mut market = load_verified_compact_standalone_market(program_id, a2, a3, &slab)?;
        let pre_prot_fee = market.protocol_fee_micro_usdc();
        let maker_cnt = rest.len().min(24);
        check_compact_maker_aliases(accounts, program_id, false, maker_cnt)?;
        let ctx = CompactTradeLoopCtx {
            program_id,
            global: &global,
            taker_key: a4.key(),
            opt_taker_pos_key: None,
            now_ts_s,
            args,
            maker_cnt,
        };
        let mut target = CompactTradeTarget::Standalone {
            market: &mut market,
        };
        run_compact_trade_retry_loop(
            &ctx,
            accounts,
            &mut target,
            &mut slab,
            &mut taker,
            &mut debt_pairs,
            &mut debt_seen,
        )?;
        compute_fee_add_units(
            pre_prot_fee,
            market.protocol_fee_micro_usdc(),
            float_unit,
            market.is_micro_slab_pre_grad(),
        )
    };

    debt_pairs[0].1 = taker.realized_borrowed_usdc_cents();
    drop(taker);
    drop(slab);
    drop(global);
    // `[P0-10 / P0-16]`: Reconcile taker + maker debts & telescoping protocol fee float!
    let mut active_pairs: [(u32, u32); 25] = [(0, 0); 25];
    let mut active_cnt = 0usize;
    for (&seen, &pair) in debt_seen.iter().zip(debt_pairs.iter()) {
        if seen && pair.0 != pair.1 {
            if let Some(dst) = active_pairs.get_mut(active_cnt) {
                *dst = pair;
                active_cnt += 1;
            }
        }
    }
    reconcile_global_solvency(
        a1,
        program_id,
        active_pairs.get(..active_cnt).unwrap_or(&active_pairs),
        fee_add_units,
        0,
        true,
    )?;
    Ok(())
}
