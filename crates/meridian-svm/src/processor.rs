//! 1-Byte Jump-Table Instruction Processor (`0x00..0x43`, 19 opcodes incl. `0x05`) for Project MERIDIAN.
//!
//! Dispatches all 19 ACE-tiered instructions with zero heap allocations, strict `<512B` stack
//! frames, 6-check zero-copy `Ref`/`RefMut` account loading, canonical PDA verification,
//! SPL Token & SystemProgram CPIs, `Clock` sysvar enforcement, and `0xFFFF` anti-malleability Ed25519 sysvar introspection.

use meridian_core::LP_POSITION_SIZE;
use meridian_core::{
    clearing::{
        convert_neg_risk_simplex_with_extra, deposit_or_withdraw_margin_with_markets,
        evaluate_margin_account_span_health_with_markets, liquidate_collar_stop_with_markets,
        liquidate_partial_span_full, manage_compact_micro_slab, manage_micro_slab_v7,
        open_tranched_collar_with_markets, provide_pm_amm_liquidity_with_markets,
        redeem_resolved_outcome, settle_contingent_perp_with_markets_at, sync_market_amm_decay,
        verify_complete_active_markets,
    },
    error::MeridianError,
    hybrid_router::{
        batch_update_market_with_markets_and_auth_and_vrf, execute_atomic_pair_flow,
        execute_hybrid_trade_with_markets, MAX_PAIR_EXTRA_MARKETS, MAX_PAIR_MAKER_ACCOUNTS,
    },
    oracle::{
        apply_simplex_resolution_anchor_hook, challenge_dcr_proposal_with_markets,
        deposit_liquidity_vault_lp, finalize_dcr_resolution_with_anchor_and_header,
        init_global_config, init_market_and_slab_v6, init_or_fund_liquidity_vault,
        required_proposer_bond_for_market, reset_wiped_liquidity_vault_shares,
        settle_parametric_market_with_anchor, should_trigger_dcr_circuit_breaker,
        submit_dcr_fast_track_with_markets, sync_pyth_lazer_and_jito_full,
        validate_permissionless_init_scalars, withdraw_liquidity_vault_lp, BOND_CUSTODY_NONE,
        BOND_CUSTODY_SPL_VAULT, DCR_FAST_TRACK_WINDOW_SEC, EXPIRY_OUTAGE_GRACE_SEC,
        EXPIRY_PRINT_FREEZE_WINDOW_SEC,
    },
    payloads::{
        parse_opcode, AtomicPairFlowArgs, BatchUpdateHeader, CancelOrderArgs, CancelUpToArgs,
        CollateralArgs, ContingentPerpInitExt, ConvertNegRiskSimplexArgs, DcrChallengeArgs,
        DcrProposeArgs, FinalizeDcrArgs, HybridTradeArgs, InitGlobalArgs, InitMarketArgs,
        InitOrFundVaultArgs, LiquidateArgs, LiquidateCollarStopArgs, ManageMicroSlabArgs,
        MarketEquationInitExt, MicroSlabInitExt, PlaceMakerArgs, PmAmmLpArgs, RedeemArgs,
        ReduceOrderArgs, SettleContingentPerpArgs, SettleParametricArgs, SimplexMarketInitExt,
        SyncLazerArgs, TranchedCollarArgs, VaultWithdrawExt, ASSET_JITOSOL, ASSET_SOL, ASSET_USDC,
        MICRO_ACTION_EMERGENCY_VOID, MICRO_ACTION_GRADUATE, MICRO_ACTION_ISO_DELEVERAGE,
        MICRO_ACTION_RECLAIM_BOND, MICRO_ACTION_RELEASE_FUNDING_CHILD,
        MICRO_ACTION_SETTLE_ISOLATED_PNL, PAIR_MODE_BILATERAL_FLOW_CROSS,
        VAULT_EXT_RESET_WIPED_SHARES,
    },
    slab::{
        cancel_order_at_mark, cancel_order_with_markets, cancel_up_to_tick_with_markets,
        compute_slab_book_depth_micro_usdc, live_perp_mark_micro_with_markets,
        place_maker_order_with_markets, reduce_order_qty_with_markets,
    },
    stage2_state::{MarketRiskLedger, MARKET_TIER_GRADUATED_CAP},
    state::{
        set_micro_mode, CompactBinarySlab, GlobalConfig, LiquidityVault, LpPosition, MarginAccount,
        MarketState, OrderbookSlab, DCR_STATE_CIRCUIT_BREAKER_FROZEN, DCR_STATE_FAST_TRACK_PENDING,
        DCR_STATE_FINALIZED, DCR_STATE_UNRESOLVED, INSTRUMENT_BINARY_OUTCOME,
        INSTRUMENT_LINEAR_PERP, MARKET_STATUS_ACTIVE, MARKET_STATUS_FROZEN_DISPUTE,
        MARKET_STATUS_RESOLVED, MICRO_FLAG_BOND_SLASHED, ORDER_FLAG_ACTIVE,
        RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH, SENTINEL_SLOT, SLAB_MAX_ORDERS,
        VAULT_KIND_BACKSTOP_MLP,
    },
    AlignedI128, InstructionOpcode, COMPACT_SLAB_SIZE, DISC_GLOBAL_CONFIG, DISC_LIQUIDITY_VAULT,
    DISC_MARGIN_ACCOUNT, DISC_MARKET_RISK_LEDGER, DISC_MARKET_STATE, DISC_ORDERBOOK_SLAB,
    GLOBAL_CONFIG_SIZE, LIQUIDITY_VAULT_SIZE, MARGIN_ACCOUNT_SIZE, MARKET_RISK_LEDGER_SIZE,
    MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE, SEED_COMPACT_SLAB, SEED_GLOBAL_CONFIG,
    SEED_JITOSOL_VAULT, SEED_LP_POS, SEED_MARGIN, SEED_MARKET_RISK_LEDGER, SEED_MARKET_STATE,
    SEED_MARKET_VAULT, SEED_SLAB, SEED_SOL_VAULT, SEED_VAULT_POOL,
};
use meridian_math::{EQ_OP_FUNDING_RATE_EMA, EQ_OP_PROB_WEIGHTED};
#[cfg(target_os = "solana")]
use pinocchio::instruction::Seed;
use pinocchio::{
    account_info::{AccountInfo, Ref, RefMut},
    program_error::ProgramError,
    pubkey::Pubkey,
    ProgramResult,
};

use crate::{
    cpi::{
        deposit_sol_to_vault, transfer_from_global_vault_signed,
        transfer_from_market_or_global_vault_signed, transfer_tokens_from_user,
        withdraw_sol_from_vault, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    },
    ed25519::{
        extract_ed25519_ix_data, verify_council_merkle_proof, verify_grad_neff_ed25519,
        verify_pyth_lazer_batch_ed25519, verify_tee_dcr_quorum_ed25519,
        verify_tee_rpi_vrf_ed25519_v2, SYSVAR_INSTRUCTIONS_ID,
    },
    loader::{
        decode_packed_svm, ensure_margin_prefix, init_account_zero_copy, load_account_mut,
        load_account_ref, load_verified_global_mut, load_verified_global_ref,
        load_verified_margin_mut, load_verified_margin_signer_mut, load_verified_market_mut,
        load_verified_market_ref, load_verified_slab_mut, read_clock_slot,
        read_clock_unix_timestamp, read_spl_token_mint, read_spl_token_mint_and_owner,
        require_signer, require_writable, to_program_error, verify_margin_pda, verify_pda_find,
        verify_pda_with_bump, verify_slab_pda, verify_strict_margin_owner,
        verify_trader_or_delegate,
    },
};
#[cfg(target_os = "solana")]
use crate::{
    cpi::{
        ensure_pda_allocated, ensure_slab_allocated_step, ensure_spl_token_pda_initialized,
        find_account_by_key,
    },
    loader::derive_pda,
};

#[cfg(target_os = "solana")]
const SEED_DEVNET_LAZER_STORAGE: &[u8] = b"meridian_lazer_storage";
#[cfg(target_os = "solana")]
const SEED_DEVNET_JITO_RATE: &[u8] = b"meridian_jito_rate";

/// Maximum trailing `MakerMargins[W]` accounts supported in a single `ExecuteHybridTrade` (`0x40`),
/// `BatchUpdateMarket` (`0x41`), or `OpenTranchedCollar` (`0x32`) instruction.
pub const MAX_TRAILING_MAKER_ACCOUNTS: usize = 16;

/// Maximum trailing read-only `MarketState` accounts supported in cross-margin SPAN checks (`[P0-4]`).
pub const MAX_TRAILING_MARKET_ACCOUNTS: usize = 12;

/// Zero-init, out-of-line-drop guard container replacing `[Option<Ref/RefMut<T>>; N]` arrays
/// to avoid per-handler `from_fn` initialization loops and 16-slot `drop_in_place` glue.
pub(crate) struct GuardList<T, const N: usize> {
    len: usize,
    items: [core::mem::MaybeUninit<T>; N],
}

impl<T, const N: usize> GuardList<T, N> {
    const UNINIT: core::mem::MaybeUninit<T> = core::mem::MaybeUninit::uninit();

    #[inline(always)]
    pub(crate) const fn new() -> Self {
        Self {
            len: 0,
            items: [Self::UNINIT; N],
        }
    }

    #[inline(always)]
    pub(crate) fn len(&self) -> usize {
        self.len
    }

    #[inline(always)]
    pub(crate) fn push(&mut self, val: T) -> Result<(), ProgramError> {
        self.push_capped(val, N, ProgramError::InvalidArgument)
    }

    #[inline(always)]
    pub(crate) fn push_capped(
        &mut self,
        val: T,
        cap: usize,
        err: ProgramError,
    ) -> Result<(), ProgramError> {
        let limit = cap.min(N);
        if self.len >= limit {
            return Err(err);
        }
        // SAFETY: `self.len < limit <= N`, so the slot is within bounds and uninitialized.
        unsafe {
            self.items
                .as_mut_ptr()
                .add(self.len)
                .write(core::mem::MaybeUninit::new(val));
        }
        self.len += 1;
        Ok(())
    }

    #[inline(always)]
    pub(crate) fn as_slice(&self) -> &[T] {
        // SAFETY: `0..self.len` are initialized and `MaybeUninit<T>` has identical layout to `T`.
        unsafe { core::slice::from_raw_parts(self.items.as_ptr().cast::<T>(), self.len) }
    }

    #[inline(always)]
    pub(crate) fn as_mut_slice(&mut self) -> &mut [T] {
        // SAFETY: `0..self.len` are initialized and `MaybeUninit<T>` has identical layout to `T`.
        unsafe { core::slice::from_raw_parts_mut(self.items.as_mut_ptr().cast::<T>(), self.len) }
    }
}

impl<T, const N: usize> Drop for GuardList<T, N> {
    #[inline(never)]
    fn drop(&mut self) {
        for i in 0..self.len {
            // SAFETY: `0..self.len` are initialized and dropped exactly once here.
            unsafe {
                (*self.items.as_mut_ptr().add(i)).assume_init_drop();
            }
        }
    }
}

pub(crate) type MakerGuardList<'a> =
    GuardList<RefMut<'a, MarginAccount>, MAX_TRAILING_MAKER_ACCOUNTS>;
pub(crate) type MarketGuardList<'a> = GuardList<Ref<'a, MarketState>, MAX_TRAILING_MARKET_ACCOUNTS>;

#[inline(never)]
pub(crate) fn compute_fee_add_units(
    pre_prot_fee: u64,
    post_prot_fee: u64,
    float_unit: u64,
    is_pre_grad: bool,
) -> u32 {
    if is_pre_grad {
        0u32
    } else {
        ((post_prot_fee / float_unit).saturating_sub(pre_prot_fee / float_unit))
            .min(u32::MAX as u64) as u32
    }
}

struct CoreMarketSlabMarginCtx<'a> {
    global: Ref<'a, GlobalConfig>,
    market: RefMut<'a, MarketState>,
    slab: RefMut<'a, OrderbookSlab>,
    margin: RefMut<'a, MarginAccount>,
}

#[inline(never)]
fn load_core_market_slab_margin<'a>(
    program_id: &Pubkey,
    accounts: &'a [AccountInfo],
) -> Result<CoreMarketSlabMarginCtx<'a>, ProgramError> {
    let [signer, g_acct, m_acct, s_acct, margin_acct, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let global = load_verified_global_ref(g_acct, program_id)?;
    let market = load_verified_market_mut(m_acct, program_id)?;
    let slab = load_verified_slab_mut(s_acct, Some(market.market_id), program_id)?;
    let margin = load_verified_margin_signer_mut(margin_acct, signer, program_id)?;

    Ok(CoreMarketSlabMarginCtx {
        global,
        market,
        slab,
        margin,
    })
}

/// Maximum oracle staleness window (`300` seconds = 5 minutes) enforced on Solana SBF (`[R3-P1-2]`).
#[cfg(target_os = "solana")]
const MAX_ORACLE_STALENESS_SEC: i64 = 300;

/// Enforce live SBF `Clock` freshness (`<= 300s`) on active `INSTRUMENT_LINEAR_PERP` markets
/// (strictly NOT gating `INSTRUMENT_BINARY_OUTCOME` DCR markets on Lazer timestamps!) and on
/// `global.last_sol_sync_ts_s()` whenever `sol_lamports > 0 || jitosol_lamports > 0` (`[R3-P1-2]`).
#[cfg(target_os = "solana")]
#[inline(never)]
pub(crate) fn verify_sbf_oracle_freshness_with_primary(
    global: &GlobalConfig,
    now_ts_s: i64,
    primary_mkts: &[&MarketState],
    extra_mkts: &[&MarketState],
    require_sol_fresh: bool,
) -> Result<(), ProgramError> {
    if require_sol_fresh {
        let sol_ts = global.last_sol_sync_ts_s();
        if sol_ts <= 0 || now_ts_s.saturating_sub(sol_ts) > MAX_ORACLE_STALENESS_SEC {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
    }
    for m in primary_mkts.iter().chain(extra_mkts.iter()) {
        if m.instrument_kind == INSTRUMENT_LINEAR_PERP {
            let m_ts = (m.last_lazer_ts_us / 1_000_000) as i64;
            if m_ts <= 0 || now_ts_s.saturating_sub(m_ts) > MAX_ORACLE_STALENESS_SEC {
                return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
            }
        }
    }
    Ok(())
}

#[inline(never)]
fn eval_span_health_with_primary(
    global: &GlobalConfig,
    margin: &MarginAccount,
    primary: &MarketState,
    extra_mkts: &[&MarketState],
    now_ts_s: i64,
    use_maint: bool,
    require_complete: bool,
) -> Result<(i64, i64, i64, [i64; 3]), ProgramError> {
    let em_cnt = extra_mkts.len().min(MAX_TRAILING_MARKET_ACCOUNTS);
    let mut all_mkts: [&MarketState; MAX_TRAILING_MARKET_ACCOUNTS + 1] =
        [primary; MAX_TRAILING_MARKET_ACCOUNTS + 1];
    if let (Some(dst), Some(src)) = (all_mkts.get_mut(1..1 + em_cnt), extra_mkts.get(..em_cnt)) {
        dst.copy_from_slice(src);
    }
    let slice = all_mkts.get(..1 + em_cnt).unwrap_or(&all_mkts);
    if require_complete {
        verify_complete_active_markets(margin, slice).map_err(to_program_error)?;
    }
    Ok(evaluate_margin_account_span_health_with_markets(
        global, margin, slice, now_ts_s, use_maint,
    ))
}

#[cfg(target_os = "solana")]
#[inline(always)]
fn perp_base_lots_for_market(margin: &MarginAccount, market_id: u16) -> i64 {
    for p in &margin.perp_positions {
        if p.is_active != 0 && p.market_id == market_id {
            return p.base_lots;
        }
    }
    0
}

#[cfg(target_os = "solana")]
#[inline(always)]
fn perp_risk_increased(pre_b: i64, post_b: i64) -> bool {
    post_b != 0
        && (pre_b == 0
            || post_b.signum() != pre_b.signum()
            || post_b.unsigned_abs() > pre_b.unsigned_abs())
}

/// Exact mark-to-market equity contribution (`usdc_balance_micro + unrealized Perp PnL
/// - pending Perp funding`) for `margin` on `market` (`[R4-P1-2]` + `[G3.8d-P2-4]` matched-maker
/// equity guard evaluated at live `resolve_perp_mark_micro` across `extra_markets`).
#[cfg(target_os = "solana")]
#[inline(never)]
fn perp_market_equity_micro(
    margin: &MarginAccount,
    market: &MarketState,
    extra_markets: &[&MarketState],
) -> i64 {
    let mut eq = margin.usdc_balance_micro as i128;
    let mut all_markets: [&MarketState; MAX_TRAILING_MARKET_ACCOUNTS + 1] =
        [market; MAX_TRAILING_MARKET_ACCOUNTS + 1];
    let mut cnt = 1usize;
    for (dst, &em) in all_markets[1..]
        .iter_mut()
        .zip(extra_markets.iter().take(MAX_TRAILING_MARKET_ACCOUNTS))
    {
        *dst = em;
        cnt += 1;
    }
    let mark_micro = meridian_core::clearing::resolve_perp_mark_micro(
        market.market_id,
        market.mark_price_q64,
        0,
        all_markets.get(..cnt).unwrap_or(&all_markets),
    )
    .max(1) as i128;
    for (i, p) in margin.perp_positions.iter().enumerate() {
        let is_cont = margin.is_contingent_perp_slot(i);
        if p.is_active != 0
            && p.market_id == market.market_id
            && (p.base_lots != 0 || (is_cont && p.realized_pnl_micro != 0))
        {
            eq += (p.base_lots as i128) * mark_micro + (p.quote_entry_micro_usdc as i128);
            if is_cont {
                eq += p.realized_pnl_micro as i128;
            } else if p.base_lots != 0 {
                let cum_now = if p.base_lots >= 0 {
                    market.cum_funding_long_q64.to_i128()
                } else {
                    market.cum_funding_short_q64.to_i128()
                };
                let pending = meridian_core::hybrid_router::compute_perp_funding_owed_micro(
                    p.base_lots,
                    cum_now.saturating_sub(p.last_cum_funding_q64.to_i128()),
                );
                eq -= pending as i128;
            }
        }
    }
    eq.clamp(i64::MIN as i128, i64::MAX as i128) as i64
}

/// Peek the 8-byte little-endian ASCII account discriminator (`data[0..8]`) without holding a
/// long-lived borrow (`[G3.5-P1-1]`, `[G3.5-P1-3]` — disambiguates equal-size `512 B` accounts).
#[inline(never)]
pub(crate) fn peek_account_discriminator(acct: &AccountInfo) -> Result<u64, ProgramError> {
    let data = acct.try_borrow_data()?;
    let [b0, b1, b2, b3, b4, b5, b6, b7, ..] = *data else {
        return Err(ProgramError::AccountDataTooSmall);
    };
    Ok(u64::from_le_bytes([b0, b1, b2, b3, b4, b5, b6, b7]))
}

/// Suppress unused-import warning on host targets for `BatchUpdateHeader` / `INSTRUMENT_LINEAR_PERP`.
#[cfg(not(target_os = "solana"))]
const _: (usize, u8) = (
    core::mem::size_of::<BatchUpdateHeader>(),
    INSTRUMENT_LINEAR_PERP,
);

#[inline(never)]
pub(crate) fn alloc_pda_with_bump(
    payer: &AccountInfo,
    target_pda: &AccountInfo,
    accounts: &[AccountInfo],
    program_id: &Pubkey,
    seeds: &[&[u8]],
    bump: u8,
    space: usize,
) -> ProgramResult {
    #[cfg(target_os = "solana")]
    if !(target_pda.is_owned_by(program_id) && target_pda.data_len() == space) {
        if let Some(sys_prog) = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID) {
            if seeds.is_empty() || seeds.len() > 4 {
                return Err(ProgramError::InvalidArgument);
            }
            let bump_slice = [bump];
            let s0 = Seed::from(seeds.first().copied().unwrap_or(bump_slice.as_slice()));
            let s1 = Seed::from(seeds.get(1).copied().unwrap_or(bump_slice.as_slice()));
            let s2 = Seed::from(seeds.get(2).copied().unwrap_or(bump_slice.as_slice()));
            let s3 = Seed::from(seeds.get(3).copied().unwrap_or(bump_slice.as_slice()));
            let s4 = Seed::from(bump_slice.as_slice());
            let all_seeds = [s0, s1, s2, s3, s4];
            let end = (seeds.len() + 1).min(all_seeds.len());
            ensure_pda_allocated(
                payer,
                target_pda,
                sys_prog,
                program_id,
                space,
                all_seeds.get(..end).unwrap_or(&all_seeds),
            )?;
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let _ = (payer, target_pda, accounts, program_id, seeds, bump, space);
    }
    Ok(())
}

#[inline(never)]
pub(crate) fn ensure_or_alloc_pda(
    payer: &AccountInfo,
    target_pda: &AccountInfo,
    accounts: &[AccountInfo],
    program_id: &Pubkey,
    seeds: &[&[u8]],
    space: usize,
) -> Result<u8, ProgramError> {
    let bump = verify_pda_find(target_pda.key(), seeds, program_id)?;
    alloc_pda_with_bump(payer, target_pda, accounts, program_id, seeds, bump, space)?;
    Ok(bump)
}

#[inline(never)]
pub(crate) fn find_optional_global<'a>(
    trailing: &'a [AccountInfo],
    program_id: &Pubkey,
) -> Option<&'a AccountInfo> {
    trailing.iter().find(|a| {
        a.is_owned_by(program_id)
            && a.data_len() == GLOBAL_CONFIG_SIZE
            && peek_account_discriminator(a).unwrap_or(0) == DISC_GLOBAL_CONFIG
    })
}

#[inline(never)]
pub(crate) fn reconcile_optional_global_solvency(
    opt_global_info: Option<&AccountInfo>,
    program_id: &Pubkey,
    debt_pairs: &[(u32, u32)],
    verify_global: bool,
) -> ProgramResult {
    let any_debt_change = debt_pairs.iter().any(|&(pre, post)| post != pre);
    let g_info = if any_debt_change {
        let g =
            opt_global_info.ok_or_else(|| to_program_error(MeridianError::MissingMarketState))?;
        if !verify_global && !g.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        g
    } else if let Some(g) = opt_global_info {
        g
    } else {
        return Ok(());
    };
    if verify_global {
        let _g_ref = load_verified_global_ref(g_info, program_id)?;
    }
    reconcile_global_solvency(g_info, program_id, debt_pairs, 0, 0, false)
}

#[inline(never)]
fn verify_and_transfer_to_insurance_vault(
    spl_accounts: &[AccountInfo],
    authority: &AccountInfo,
    global_acct: &AccountInfo,
    insurance_vault_pk: &Pubkey,
    usdc_mint: &Pubkey,
    amount: u64,
) -> ProgramResult {
    let [user_tok, vault_dest, tok_prog, ..] = spl_accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if vault_dest.key() != insurance_vault_pk {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    let (vault_mint, vault_owner) = read_spl_token_mint_and_owner(vault_dest)?;
    if read_spl_token_mint(user_tok)? != *usdc_mint || vault_mint != *usdc_mint {
        return Err(ProgramError::InvalidAccountData);
    }
    if &vault_owner != global_acct.key() {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    transfer_tokens_from_user(user_tok, vault_dest, authority, tok_prog, amount)
}

#[inline(never)]
fn verify_vault_pool_pda(
    vault_acct: &AccountInfo,
    vault_kind: u8,
    market_id: u16,
    bump: u8,
    program_id: &Pubkey,
) -> Result<(), ProgramError> {
    let kind_b = [vault_kind];
    let global_id_le = 0u16.to_le_bytes();
    let mkt_id_le = market_id.to_le_bytes();
    let b = [bump];
    // `[P2]`: `VAULT_KIND_BACKSTOP_MLP` is strictly global (`market_id == 0`).
    // `VAULT_KIND_JUNIOR_TAIL` checks exact `market_id` first and falls back to global (`market_id == 0`)
    // only if the vault's PDA matches the canonical global pool.
    let target_ids: &[[u8; 2]] = if vault_kind == VAULT_KIND_BACKSTOP_MLP || market_id == 0 {
        &[global_id_le]
    } else {
        &[mkt_id_le, global_id_le]
    };
    for id_le in target_ids {
        if bump != 0
            && verify_pda_with_bump(
                vault_acct.key(),
                &[
                    SEED_VAULT_POOL,
                    kind_b.as_slice(),
                    id_le.as_slice(),
                    b.as_slice(),
                ],
                program_id,
            )
            .is_ok()
        {
            return Ok(());
        }
        if verify_pda_find(
            vault_acct.key(),
            &[SEED_VAULT_POOL, kind_b.as_slice(), id_le.as_slice()],
            program_id,
        )
        .is_ok()
        {
            return Ok(());
        }
    }
    Err(to_program_error(MeridianError::UnauthorizedCaller))
}

#[inline(always)]
fn is_init_helper_account(acct: &AccountInfo, usdc_mint: &Pubkey) -> bool {
    acct.key() == &SYSTEM_PROGRAM_ID
        || acct.key() == &SPL_TOKEN_PROGRAM_ID
        || (*usdc_mint != [0u8; 32] && acct.key() == usdc_mint)
}

#[inline(never)]
fn load_trailing_markets_ref<'a>(
    trailing: &'a [AccountInfo],
    program_id: &Pubkey,
    guards: &mut MarketGuardList<'a>,
) -> ProgramResult {
    for acct in trailing {
        if acct.key() == &SYSTEM_PROGRAM_ID {
            continue;
        }
        guards.push(load_verified_market_ref(acct, program_id)?)?;
    }
    Ok(())
}

/// Load optional trailing read-only `MarketState` accounts for `0x10`/`0x11`/`0x12`, skipping any
/// optional `GlobalConfig` account (`accounts[4]` on third-party keeper cleanup) and rejecting
/// aliasing against the primary `MarketState` (`accounts[1]`).
#[inline(never)]
fn load_optional_cancel_extra_markets<'a>(
    trailing: &'a [AccountInfo],
    primary_market_key: &Pubkey,
    program_id: &Pubkey,
    guards: &mut MarketGuardList<'a>,
) -> ProgramResult {
    for acct in trailing {
        if !acct.is_owned_by(program_id)
            || acct.data_len() != MARKET_STATE_SIZE
            || peek_account_discriminator(acct)? != DISC_MARKET_STATE
        {
            continue;
        }
        if acct.key() == primary_market_key {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        guards.push(load_verified_market_ref(acct, program_id)?)?;
    }
    Ok(())
}

/// Top-level instruction processor invoked by the `Pinocchio` entrypoint.
pub fn process_instruction(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    instruction_data: &[u8],
) -> ProgramResult {
    let (opcode, payload) = parse_opcode(instruction_data).map_err(to_program_error)?;

    match opcode {
        InstructionOpcode::InitGlobalConfig => {
            process_init_global_config(program_id, accounts, payload)
        }
        InstructionOpcode::InitMarketAndSlab => {
            process_init_market_and_slab(program_id, accounts, payload)
        }
        InstructionOpcode::SyncPythLazerAndJito => {
            process_sync_pyth_lazer(program_id, accounts, payload)
        }
        InstructionOpcode::SettleParametricMarket => {
            process_settle_parametric(program_id, accounts, payload)
        }
        InstructionOpcode::UpdateGlobalConfig => {
            crate::hyper_handlers::process_update_global_config(program_id, accounts, payload)
        }
        InstructionOpcode::InitOrFundLiquidityVault => {
            process_init_or_fund_vault(program_id, accounts, payload)
        }
        InstructionOpcode::InitHyperSimplexMarket => {
            crate::hyper_handlers::process_init_hyper_simplex_market(program_id, accounts, payload)
        }
        InstructionOpcode::InitCompactBinaryMarket => {
            crate::hyper_handlers::process_init_compact_binary_market(program_id, accounts, payload)
        }
        InstructionOpcode::ResolveOrEliminateHyperSimplex => {
            crate::hyper_handlers::process_resolve_hyper_simplex(program_id, accounts, payload)
        }
        InstructionOpcode::CloseAccountRent => {
            crate::hyper_handlers::process_close_account_rent(program_id, accounts, payload)
        }
        InstructionOpcode::CancelOrder => process_cancel_order(program_id, accounts, payload),
        InstructionOpcode::CancelUpToTick => {
            process_cancel_up_to_tick(program_id, accounts, payload)
        }
        InstructionOpcode::ReduceOrderQty => {
            process_reduce_order_qty(program_id, accounts, payload)
        }
        InstructionOpcode::SweepEvictedOrphans => {
            crate::hyper_handlers::process_sweep_evicted_orphans(program_id, accounts, payload)
        }
        InstructionOpcode::CancelCompactSlabOrder => {
            crate::hyper_handlers::process_cancel_compact_slab_order(program_id, accounts, payload)
        }
        InstructionOpcode::LiquidatePartialSpan => {
            process_liquidate_partial(program_id, accounts, payload)
        }
        InstructionOpcode::SubmitDcrFastTrack => {
            process_submit_dcr_fast_track(program_id, accounts, payload)
        }
        InstructionOpcode::ChallengeDcrProposal => {
            process_challenge_dcr(program_id, accounts, payload)
        }
        InstructionOpcode::FinalizeDcrResolution => {
            process_finalize_dcr(program_id, accounts, payload)
        }
        InstructionOpcode::LiquidateCollarStop => {
            process_liquidate_collar_stop(program_id, accounts, payload)
        }
        InstructionOpcode::PlaceMakerOrder => {
            process_place_maker_order(program_id, accounts, payload)
        }
        InstructionOpcode::ProvidePmAmmLiquidity => {
            process_provide_pm_amm_lp(program_id, accounts, payload)
        }
        InstructionOpcode::OpenTranchedCollar => {
            process_open_tranched_collar(program_id, accounts, payload)
        }
        InstructionOpcode::PlaceCompactSlabOrder => {
            crate::hyper_handlers::process_place_compact_slab_order(program_id, accounts, payload)
        }
        InstructionOpcode::ManageHyperSimplexLiquidity => {
            crate::hyper_handlers::process_manage_hyper_simplex_liquidity(
                program_id, accounts, payload,
            )
        }
        InstructionOpcode::ExecuteHybridTrade => {
            process_execute_hybrid_trade(program_id, accounts, payload)
        }
        InstructionOpcode::BatchUpdateMarket => {
            process_batch_update_market(program_id, accounts, payload)
        }
        InstructionOpcode::DepositOrWithdrawMargin => {
            process_deposit_or_withdraw(program_id, accounts, payload)
        }
        InstructionOpcode::RedeemResolvedOutcome => {
            process_redeem_resolved(program_id, accounts, payload)
        }
        InstructionOpcode::SettleContingentPerp => {
            process_settle_contingent_perp(program_id, accounts, payload)
        }
        InstructionOpcode::ConvertNegRiskSimplex => {
            process_convert_neg_risk_simplex(program_id, accounts, payload)
        }
        InstructionOpcode::AtomicPairFlow => {
            process_atomic_pair_flow(program_id, accounts, payload)
        }
        InstructionOpcode::ManageMicroSlab => {
            process_manage_micro_slab(program_id, accounts, payload)
        }
        InstructionOpcode::ExecuteHyperSimplexTrade => {
            crate::hyper_handlers::process_execute_hyper_simplex_trade(
                program_id, accounts, payload,
            )
        }
        InstructionOpcode::RedeemHyperSimplexPosition => {
            crate::hyper_handlers::process_redeem_hyper_simplex_position(
                program_id, accounts, payload,
            )
        }
        InstructionOpcode::ExecuteCompactSlabTrade => {
            crate::hyper_handlers::process_execute_compact_slab_trade(program_id, accounts, payload)
        }
        InstructionOpcode::InitOptionSeries => {
            crate::stage2_handlers::process_init_option_series(program_id, accounts, payload)
        }
        InstructionOpcode::InitTrancheVault => {
            crate::stage2_handlers::process_init_tranche_vault(program_id, accounts, payload)
        }
        InstructionOpcode::InitRiskLedgerOrCluster => {
            crate::stage2_handlers::process_init_risk_ledger_or_cluster(
                program_id, accounts, payload,
            )
        }
        InstructionOpcode::MarkOrExpireOptionSeries => {
            crate::stage2_handlers::process_mark_or_expire_option_series(
                program_id, accounts, payload,
            )
        }
        InstructionOpcode::ExecuteSafetyWaterfall => {
            crate::stage2_handlers::process_execute_safety_waterfall(program_id, accounts, payload)
        }
        InstructionOpcode::ManageTrancheVault => {
            crate::stage2_handlers::process_manage_tranche_vault(program_id, accounts, payload)
        }
        InstructionOpcode::ManageCollateralExt => {
            crate::stage2_handlers::process_manage_collateral_ext(program_id, accounts, payload)
        }
        InstructionOpcode::TradeOrSettleOptionSeries => {
            crate::stage2_handlers::process_trade_or_settle_option_series(
                program_id, accounts, payload,
            )
        }
    }
}

/// Reconcile protocol-wide realized negative-USDC borrow & unencumbered protocol USDC float
/// inside `GlobalConfig` (`[G3-P0-4]`).
///
/// - When `global_info.is_writable()`: updates `total_borrowed_usdc_cents` across all `(pre, post)`
///   pairs (enforcing `total_borrowed <= 80% * protocol_usdc_float` whenever `enforce_cap && post > pre`)
///   and applies `float_add_cents` / `float_sub_micro`.
/// - When `!global_info.is_writable()`: REVERTS with `InsufficientVaultLiquidity` whenever ANY
///   account increased realized negative-USDC debt (`enforce_cap && post > pre`) or protocol float
///   decreased (`float_sub_micro > 0`), preventing read-only bypass of the physical solvency guard!
#[inline(never)]
pub(crate) fn reconcile_global_solvency(
    global_info: &AccountInfo,
    program_id: &Pubkey,
    debt_pairs: &[(u32, u32)],
    float_add_units: u32,
    float_sub_micro: u64,
    enforce_cap: bool,
) -> ProgramResult {
    let mut entries = [(0u32, 0u32, enforce_cap); 28];
    let mut n = 0usize;
    for &(pre, post) in debt_pairs {
        if post != pre {
            let Some(slot) = entries.get_mut(n) else {
                return Err(ProgramError::InvalidArgument);
            };
            *slot = (pre, post, enforce_cap);
            n += 1;
        }
    }
    reconcile_global_solvency_per_account(
        global_info,
        program_id,
        entries.get(..n).unwrap_or(&entries),
        float_add_units,
        float_sub_micro,
    )
}

/// `[G3.7-P1-1]`: Per-account solvency reconciliation for `0x20` (`LiquidatePartialSpan`), where
/// `liquidatee` MUST NEVER be blocked by the `80%` borrow cap (`enforce_cap = false`) while
/// `liquidator` MUST ALWAYS enforce the `80%` borrow cap (`enforce_cap = true`). Decreases across
/// all accounts run first to free borrow headroom before increases are checked.
#[inline(never)]
pub(crate) fn reconcile_global_solvency_per_account(
    global_info: &AccountInfo,
    program_id: &Pubkey,
    debt_entries: &[(u32, u32, bool)],
    float_add_units: u32,
    float_sub_micro: u64,
) -> ProgramResult {
    let mut any_debt_inc = false;
    let mut any_debt_change = false;
    for &(pre, post, _) in debt_entries {
        if post != pre {
            any_debt_change = true;
            if post > pre {
                any_debt_inc = true;
            }
        }
    }
    if !any_debt_change && float_add_units == 0 && float_sub_micro == 0 {
        return Ok(());
    }
    if !global_info.is_writable() {
        let g_ref = load_account_ref::<GlobalConfig>(global_info, program_id)?;
        let cur_float = g_ref.protocol_usdc_float_cents();
        let cur_borrowed = g_ref.total_borrowed_usdc_cents();
        if any_debt_inc
            || (any_debt_change && (cur_float > 0 || cur_borrowed > 0))
            || (float_sub_micro > 0 && cur_float > 0)
            || float_add_units > 0
        {
            return Err(to_program_error(MeridianError::InsufficientVaultLiquidity));
        }
        return Ok(());
    }
    let mut global = load_account_mut::<GlobalConfig>(global_info, program_id)?;
    if float_add_units > 0 {
        global.add_protocol_usdc_float_cents(float_add_units);
    }
    if float_sub_micro > 0 {
        global.sub_protocol_usdc_float_micro(float_sub_micro);
    }
    for &(pre, post, _) in debt_entries {
        if post < pre {
            global
                .reconcile_borrowed_usdc_cents(pre, post, false)
                .map_err(to_program_error)?;
        }
    }
    for &(pre, post, enforce_cap) in debt_entries {
        if post > pre {
            global
                .reconcile_borrowed_usdc_cents(pre, post, enforce_cap)
                .map_err(to_program_error)?;
        }
    }
    Ok(())
}

#[inline(never)]
fn process_vault_margin_lp_or_reset(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &InitOrFundVaultArgs,
    ext: VaultWithdrawExt,
) -> ProgramResult {
    let [a0, a1, a2, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let kind_b = [args.vault_kind];
    let mkt_le = args.market_id.to_le_bytes();
    let canonical_bump = verify_pda_find(
        a2.key(),
        &[SEED_VAULT_POOL, kind_b.as_slice(), mkt_le.as_slice()],
        program_id,
    )?;
    if args.bump != canonical_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    if ext.is_withdraw == VAULT_EXT_RESET_WIPED_SHARES {
        require_writable(a2)?;
        let global = load_verified_global_ref(a1, program_id)?;
        if a0.key() != &global.admin_authority {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        let mut vault = load_account_mut::<LiquidityVault>(a2, program_id)?;
        let _ = reset_wiped_liquidity_vault_shares(&mut vault).map_err(to_program_error)?;
        return Ok(());
    }
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a1)?;
    require_writable(a2)?;
    require_writable(a3)?;
    require_writable(a4)?;
    // `[P0-9]`: Allocate `accounts[2]` (`LiquidityVault`) on SBF if fresh before loading!
    alloc_pda_with_bump(
        a0,
        a2,
        accounts,
        program_id,
        &[SEED_VAULT_POOL, kind_b.as_slice(), mkt_le.as_slice()],
        canonical_bump,
        LIQUIDITY_VAULT_SIZE,
    )?;
    let mut global = load_verified_global_mut(a1, program_id)?;
    let mut vault = init_account_zero_copy::<LiquidityVault>(a2, program_id)?;
    let is_fresh = vault.usdc_token_vault == [0u8; 32]
        && vault.total_equity_micro_usdc == 0
        && vault.bump == 0;
    if (is_fresh || args.deposit_amount_micro_usdc == 0) && a0.key() != &global.admin_authority {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    let mut lp_margin = load_account_mut::<MarginAccount>(a3, program_id)?;
    // `[P0-12]`: Enforce strict margin owner (NEVER trading delegate) because `LpPosition` PDA
    // is keyed by `(vault_or_market, owner)` without `subaccount_id`!
    verify_strict_margin_owner(a0, &lp_margin)?;
    verify_margin_pda(a3, &lp_margin, program_id)?;
    let _ = ensure_or_alloc_pda(
        a0,
        a4,
        accounts,
        program_id,
        &[SEED_LP_POS, a2.key().as_slice(), lp_margin.owner.as_slice()],
        LP_POSITION_SIZE,
    )?;
    let mut lp_pos = init_account_zero_copy::<LpPosition>(a4, program_id)?;
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let pre_debt_cents = lp_margin.realized_borrowed_usdc_cents();
    if ext.is_withdraw != 0 {
        let _ = withdraw_liquidity_vault_lp(
            &mut global,
            &mut vault,
            *a2.key(),
            &mut lp_margin,
            &mut lp_pos,
            now_ts_s,
            args.deposit_amount_micro_usdc,
        )
        .map_err(to_program_error)?;
    } else {
        let _ = deposit_liquidity_vault_lp(
            &mut global,
            &mut vault,
            *a2.key(),
            &mut lp_margin,
            &mut lp_pos,
            now_ts_s,
            args,
        )
        .map_err(to_program_error)?;
    }
    let post_debt_cents = lp_margin.realized_borrowed_usdc_cents();
    // `[P0-10]`: Reconcile `lp_margin` negative-USDC debt against `GlobalConfig`!
    global
        .reconcile_borrowed_usdc_cents(pre_debt_cents, post_debt_cents, ext.is_withdraw == 0)
        .map_err(to_program_error)?;
    Ok(())
}

/// Opcode `0x05`: `InitOrFundLiquidityVault` (`[P0-6]`, `[G3-P0-4]`)
/// Accounts: `0: AdminOrFunder[S]`, `1: GlobalConfig[W when funding BackstopMLP]`, `2: LiquidityVault[W]`,
///           optional SPL custody (`3: FunderUsdc[W]`, `4: InsuranceVault[W]`, `5: TokenProgram`, mandatory on SBF when `deposit_amount_micro_usdc > 0`)
#[inline(never)]
fn process_init_or_fund_vault(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: InitOrFundVaultArgs = decode_packed_svm(payload)?;
    let base_vault_sz = core::mem::size_of::<InitOrFundVaultArgs>();
    let opt_ext: Option<VaultWithdrawExt> = if let Some(ext_bytes) = payload.get(base_vault_sz..) {
        if ext_bytes.len() >= 8 {
            Some(decode_packed_svm(ext_bytes)?)
        } else {
            None
        }
    } else {
        None
    };

    // `[P0-3]`: MarginAccount-backed Safety Vault LP Deposit / Withdraw (`VaultWithdrawExt` present):
    // Accounts: `0: LP[S,W]`, `1: GlobalConfig[W]`, `2: LiquidityVault[W]`, `3: LpMargin[W]`, `4: LpPosition[W]`, optional `5: SystemProgram`
    // Admin wiped-vault recovery (`ext.is_withdraw == VAULT_EXT_RESET_WIPED_SHARES`):
    // Accounts: `0: Admin[S]`, `1: GlobalConfig`, `2: LiquidityVault[W]`
    if let Some(ext) = opt_ext {
        return process_vault_margin_lp_or_reset(program_id, accounts, &args, ext);
    }

    #[cfg(target_os = "solana")]
    if args.deposit_amount_micro_usdc > 0 && accounts.len() < 6 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    #[cfg(not(target_os = "solana"))]
    if accounts.len() > 3 && accounts.len() < 6 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let kind_b = [args.vault_kind];
    let mkt_le = args.market_id.to_le_bytes();
    let canonical_bump = verify_pda_find(
        a2.key(),
        &[SEED_VAULT_POOL, kind_b.as_slice(), mkt_le.as_slice()],
        program_id,
    )?;
    if args.bump != canonical_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    #[cfg(target_os = "solana")]
    if !(a2.is_owned_by(program_id) && a2.data_len() == LIQUIDITY_VAULT_SIZE) {
        if find_account_by_key(accounts, &SYSTEM_PROGRAM_ID).is_some() {
            let admin_authority = {
                let g = load_verified_global_ref(a1, program_id)?;
                g.admin_authority
            };
            if a0.key() != &admin_authority {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            alloc_pda_with_bump(
                a0,
                a2,
                accounts,
                program_id,
                &[SEED_VAULT_POOL, kind_b.as_slice(), mkt_le.as_slice()],
                canonical_bump,
                LIQUIDITY_VAULT_SIZE,
            )?;
        }
    }

    let (usdc_mint, insurance_vault_pk, pre_eq, post_eq) = {
        let global = load_verified_global_ref(a1, program_id)?;
        let mut vault = init_account_zero_copy::<LiquidityVault>(a2, program_id)?;

        let is_fresh = vault.vault_kind == 0
            && vault.total_equity_micro_usdc == 0
            && vault.max_utilization_bps == 0;
        if (is_fresh || args.deposit_amount_micro_usdc == 0) && a0.key() != &global.admin_authority
        {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }

        let pre_eq = vault.total_equity_micro_usdc;
        let post_eq =
            init_or_fund_liquidity_vault(&global, &mut vault, &args).map_err(to_program_error)?;
        (global.usdc_mint, global.insurance_vault, pre_eq, post_eq)
    };

    if args.vault_kind == VAULT_KIND_BACKSTOP_MLP && args.deposit_amount_micro_usdc > 0 {
        require_writable(a1)?;
        let mut global = load_account_mut::<GlobalConfig>(a1, program_id)?;
        global.add_protocol_fee_float_telescoping(pre_eq, post_eq);
    }

    if args.deposit_amount_micro_usdc > 0 {
        if let Some(spl_slice) = accounts.get(3..6) {
            verify_and_transfer_to_insurance_vault(
                spl_slice,
                a0,
                a1,
                &insurance_vault_pk,
                &usdc_mint,
                args.deposit_amount_micro_usdc,
            )?;
        }
    }

    Ok(())
}

#[cfg(target_os = "solana")]
#[inline(never)]
fn bootstrap_devnet_global_helpers(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &InitGlobalArgs,
) -> ProgramResult {
    let [a0, a1, trailing @ ..] = accounts else {
        return Ok(());
    };
    let Some(sys_prog) = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID) else {
        return Ok(());
    };
    if args.pyth_lazer_storage != [0u8; 32] {
        if let Some(lazer_acct) = find_account_by_key(trailing, &args.pyth_lazer_storage) {
            if lazer_acct.is_writable() {
                if let Ok(lazer_bump) =
                    verify_pda_find(lazer_acct.key(), &[SEED_DEVNET_LAZER_STORAGE], program_id)
                {
                    let bump_slice = [lazer_bump];
                    let seeds = [
                        Seed::from(SEED_DEVNET_LAZER_STORAGE),
                        Seed::from(bump_slice.as_slice()),
                    ];
                    ensure_pda_allocated(a0, lazer_acct, sys_prog, program_id, 32, &seeds)?;
                    let mut data = lazer_acct.try_borrow_mut_data()?;
                    if data.len() == 32 {
                        if let Some(slot) = data.get_mut(0..32) {
                            if slot == [0u8; 32] {
                                slot.copy_from_slice(a0.key());
                            }
                        }
                    }
                }
            }
        }
    }

    if args.jito_stake_pool != [0u8; 32] {
        if let Some(jito_acct) = find_account_by_key(trailing, &args.jito_stake_pool) {
            if jito_acct.is_writable() {
                if let Ok(jito_bump) =
                    verify_pda_find(jito_acct.key(), &[SEED_DEVNET_JITO_RATE], program_id)
                {
                    let bump_slice = [jito_bump];
                    let seeds = [
                        Seed::from(SEED_DEVNET_JITO_RATE),
                        Seed::from(bump_slice.as_slice()),
                    ];
                    ensure_pda_allocated(a0, jito_acct, sys_prog, program_id, 8, &seeds)?;
                    let mut data = jito_acct.try_borrow_mut_data()?;
                    if data.len() == 8 {
                        if let Some(slot) = data.get_mut(0..2) {
                            if slot == [0u8; 2] {
                                slot.copy_from_slice(&11_850u16.to_le_bytes());
                            }
                        }
                    }
                }
            }
        }
    }

    if args.jitosol_mint != [0u8; 32] {
        if let Some((jito_vault_pk, jito_vault_bump)) =
            derive_pda(&[SEED_JITOSOL_VAULT], program_id)
        {
            if let (Some(jito_vault_acct), Some(jito_mint_acct), Some(tok_prog)) = (
                find_account_by_key(trailing, &jito_vault_pk),
                find_account_by_key(trailing, &args.jitosol_mint),
                find_account_by_key(trailing, &SPL_TOKEN_PROGRAM_ID),
            ) {
                if jito_vault_acct.is_writable() {
                    let bump_slice = [jito_vault_bump];
                    let seeds = [
                        Seed::from(SEED_JITOSOL_VAULT),
                        Seed::from(bump_slice.as_slice()),
                    ];
                    ensure_spl_token_pda_initialized(
                        a0,
                        jito_vault_acct,
                        jito_mint_acct,
                        a1.key(),
                        tok_prog,
                        sys_prog,
                        &seeds,
                    )?;
                }
            }
        }
    }
    Ok(())
}

/// Opcode `0x00`: `InitGlobalConfig`
/// Accounts: `0: Admin[S,W]`, `1: GlobalConfig[W]`, `2: SystemProgram` (optional `3..8: TeeSigners`)
#[inline(never)]
fn process_init_global_config(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a0)?;

    let args: InitGlobalArgs = decode_packed_svm(payload)?;
    // Canonical GlobalConfig PDA verification (`[P0-09]`)
    let canonical_bump = verify_pda_find(a1.key(), &[SEED_GLOBAL_CONFIG], program_id)?;
    if args.bump != canonical_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    alloc_pda_with_bump(
        a0,
        a1,
        accounts,
        program_id,
        &[SEED_GLOBAL_CONFIG],
        canonical_bump,
        GLOBAL_CONFIG_SIZE,
    )?;

    {
        let mut global = init_account_zero_copy::<GlobalConfig>(a1, program_id)?;
        if global.admin_authority != [0u8; 32] {
            return Err(ProgramError::AccountAlreadyInitialized);
        }

        // Determine 5 TEE Enclave signers from:
        // (a) trailing 160 bytes in payload (`248..408`), OR
        // (b) accounts[3..8] (when none are Devnet bootstrap helper accounts), OR
        // (c) pre-populated `global.tee_enclave_signers` if non-zero, OR
        // (d) deterministic default enclave keys `[1..=5]`
        let mut tee_signers = global.tee_enclave_signers;
        let args_sz = core::mem::size_of::<InitGlobalArgs>();
        let opt_tee_accts = accounts.get(3..8).filter(|slice| {
            !slice.iter().any(|a| {
                let k = a.key();
                k == &SYSTEM_PROGRAM_ID
                    || k == &SPL_TOKEN_PROGRAM_ID
                    || (args.pyth_lazer_storage != [0u8; 32] && k == &args.pyth_lazer_storage)
                    || (args.jito_stake_pool != [0u8; 32] && k == &args.jito_stake_pool)
                    || (args.jitosol_mint != [0u8; 32] && k == &args.jitosol_mint)
            })
        });
        if let Some(trailing_tee) = payload.get(args_sz..args_sz + 160) {
            let (chunks, _) = trailing_tee.as_chunks::<32>();
            for (slot, &chunk) in tee_signers.iter_mut().zip(chunks) {
                *slot = chunk;
            }
        } else if let Some(tee_accts) = opt_tee_accts {
            for (slot, acct) in tee_signers.iter_mut().zip(tee_accts.iter()) {
                *slot = *acct.key();
            }
        } else if tee_signers == [[0u8; 32]; 5] {
            for (i, slot) in tee_signers.iter_mut().enumerate() {
                *slot = [(i as u8) + 1; 32];
            }
        }

        let now_ts_s = read_clock_unix_timestamp(1_700_000_000);
        init_global_config(&mut global, *a0.key(), tee_signers, now_ts_s, &args)
            .map_err(to_program_error)?;
    }

    // Optional SBF Devnet bootstrap PDA helpers (only active when matching writable PDA is passed!)
    #[cfg(target_os = "solana")]
    if accounts.len() > 3 {
        bootstrap_devnet_global_helpers(program_id, accounts, &args)?;
    }

    Ok(())
}

struct DecodedInitMarketPayload {
    args: InitMarketArgs,
    opt_contingent: Option<ContingentPerpInitExt>,
    opt_simplex: Option<SimplexMarketInitExt>,
    opt_equation: Option<MarketEquationInitExt>,
    opt_micro: Option<MicroSlabInitExt>,
}

#[inline(never)]
fn decode_init_market_payload(payload: &[u8]) -> Result<DecodedInitMarketPayload, ProgramError> {
    let base_sz = core::mem::size_of::<InitMarketArgs>();
    let cont_sz = core::mem::size_of::<ContingentPerpInitExt>();
    let simp_sz = core::mem::size_of::<SimplexMarketInitExt>();
    let eq_sz = core::mem::size_of::<MarketEquationInitExt>();
    let micro_sz = core::mem::size_of::<MicroSlabInitExt>();
    let args: InitMarketArgs = decode_packed_svm(payload)?;
    let ext = payload.get(base_sz..).unwrap_or(&[]);
    let (opt_contingent, opt_simplex, opt_equation, opt_micro) = if ext.is_empty() {
        (None, None, None, None)
    } else if ext.len() == cont_sz {
        (Some(decode_packed_svm(ext)?), None, None, None)
    } else if ext.len() == simp_sz {
        (None, Some(decode_packed_svm(ext)?), None, None)
    } else if ext.len() == eq_sz {
        (None, None, Some(decode_packed_svm(ext)?), None)
    } else if ext.len() == cont_sz + eq_sz {
        let cont: ContingentPerpInitExt = decode_packed_svm(ext)?;
        let eq: MarketEquationInitExt = decode_packed_svm(ext.get(cont_sz..).unwrap_or(&[]))?;
        (Some(cont), None, Some(eq), None)
    } else if ext.len() == micro_sz {
        (None, None, None, Some(decode_packed_svm(ext)?))
    } else if ext.len() == simp_sz + micro_sz {
        // V6.2 Type 3 (`118 B`): Permissionless Simplex Pyth Price Ranges
        let simp: SimplexMarketInitExt = decode_packed_svm(ext)?;
        let micro: MicroSlabInitExt = decode_packed_svm(ext.get(simp_sz..).unwrap_or(&[]))?;
        (None, Some(simp), None, Some(micro))
    } else if ext.len() == eq_sz + micro_sz {
        // V6.2 Types 4 & 5 (`120 B`): Permissionless Formula Perp & Funding Rate Swap
        let eq: MarketEquationInitExt = decode_packed_svm(ext)?;
        let micro: MicroSlabInitExt = decode_packed_svm(ext.get(eq_sz..).unwrap_or(&[]))?;
        (None, None, Some(eq), Some(micro))
    } else {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    };
    Ok(DecodedInitMarketPayload {
        args,
        opt_contingent,
        opt_simplex,
        opt_equation,
        opt_micro,
    })
}

/// Opcode `0x01`: `InitMarketAndSlab`
/// Accounts: `0: Admin[S,W]`, `1: GlobalConfig[W]`, `2: MarketState[W]`, `3: OrderbookSlab[W]`, `4: UsdcVault[W]`,
///           optional `5: PythPullPriceAccount`, and when `amm_initial_l_lots > 0`:
///           `AdminUsdcToken[W], InsuranceVault[W], TokenProgram` at `accounts[5..8]` or `accounts[6..9]` (`[P0-6]`).
#[cfg(target_os = "solana")]
#[inline(never)]
fn alloc_init_market_pdas_sbf(
    accounts: &[AccountInfo],
    sys_prog: &AccountInfo,
    program_id: &Pubkey,
    market_id: u16,
    bumps: [u8; 3],
    global_usdc_mint: &Pubkey,
) -> Result<bool, ProgramError> {
    let [a0, a1, a2, a3, a4, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let id_le = market_id.to_le_bytes();
    let [mkt_bump, slab_bump, vault_bump] = bumps;
    let slab_bump_slice = [slab_bump];
    let slab_seeds = [
        Seed::from(SEED_SLAB),
        Seed::from(id_le.as_slice()),
        Seed::from(slab_bump_slice.as_slice()),
    ];
    let slab_ready = ensure_slab_allocated_step(
        a0,
        a3,
        sys_prog,
        program_id,
        ORDERBOOK_SLAB_SIZE,
        &slab_seeds,
    )?;
    if !slab_ready {
        return Ok(false);
    }

    alloc_pda_with_bump(
        a0,
        a2,
        accounts,
        program_id,
        &[SEED_MARKET_STATE, id_le.as_slice()],
        mkt_bump,
        MARKET_STATE_SIZE,
    )?;

    if a4.data_len() == 0 {
        if let (Some(usdc_mint_acct), Some(tok_prog)) = (
            find_account_by_key(trailing, global_usdc_mint),
            find_account_by_key(trailing, &SPL_TOKEN_PROGRAM_ID),
        ) {
            let vault_bump_slice = [vault_bump];
            let vault_seeds = [
                Seed::from(SEED_MARKET_VAULT),
                Seed::from(id_le.as_slice()),
                Seed::from(vault_bump_slice.as_slice()),
            ];
            ensure_spl_token_pda_initialized(
                a0,
                a4,
                usdc_mint_acct,
                a1.key(),
                tok_prog,
                sys_prog,
                &vault_seeds,
            )?;
        }
    }
    Ok(true)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn execute_init_market_and_slab_v6(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    decoded: &DecodedInitMarketPayload,
    pyth_pull_pk: [u8; 32],
    linked_event: Option<&MarketState>,
    source_slab: Option<&mut OrderbookSlab>,
    micro_ext: Option<(MicroSlabInitExt, &mut MarginAccount, &[&MarketState])>,
    simplex_anchor: Option<&mut MarketState>,
    creator_lp_pos: Option<&mut LpPosition>,
) -> Result<(u64, Pubkey, Pubkey), ProgramError> {
    let [_, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut global = load_account_mut::<GlobalConfig>(a1, program_id)?;

    // Verify UsdcVault in a single borrow (`mint` + `owner`)
    let (vault_mint, vault_owner) = read_spl_token_mint_and_owner(a4)?;
    if vault_mint != global.usdc_mint {
        return Err(ProgramError::InvalidAccountData);
    }
    if &vault_owner != a1.key() && &vault_owner != a2.key() && &vault_owner != a4.key() {
        return Err(ProgramError::InvalidAccountData);
    }

    let mut market = init_account_zero_copy::<MarketState>(a2, program_id)?;
    let mut slab = init_account_zero_copy::<OrderbookSlab>(a3, program_id)?;
    if slab.header.active_order_count != 0
        || (slab.header.free_list_head != 0 && slab.header.free_list_head != SENTINEL_SLOT)
        || slab.header.bump_alloc_watermark != 0
    {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let fallback_ts = global.last_oracle_sync_ts_s.max(1_700_000_000);
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    #[cfg(target_os = "solana")]
    if let Some((_, ref cm, creator_em_refs)) = micro_ext {
        let has_risk = cm.active_perp_mask != 0
            || cm.active_outcome_mask != 0
            || (cm.account_flags & 0xF0) != 0;
        let has_sol = cm.sol_lamports > 0 || cm.jitosol_lamports > 0;
        if has_risk || has_sol {
            verify_sbf_oracle_freshness_with_primary(
                &global,
                now_ts_s,
                &[],
                creator_em_refs,
                has_sol,
            )?;
        }
    }

    init_market_and_slab_v6(
        &mut global,
        &mut market,
        &mut slab,
        *a2.key(),
        *a3.key(),
        *a4.key(),
        pyth_pull_pk,
        now_ts_s,
        &decoded.args,
        decoded.opt_contingent,
        decoded.opt_simplex,
        decoded.opt_equation,
        linked_event,
        source_slab,
        micro_ext,
        simplex_anchor,
        creator_lp_pos,
    )
    .map_err(to_program_error)?;

    let seed_usdc = market
        .vault_minted_pairs_lots
        .checked_mul(1_000_000)
        .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
    Ok((seed_usdc, global.usdc_mint, global.insurance_vault))
}

#[inline(never)]
fn init_market_micro_branch(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    decoded: &DecodedInitMarketPayload,
    global_usdc_mint: &Pubkey,
) -> ProgramResult {
    let [a0, _, a2, a3, _, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let Some(mext) = decoded.opt_micro else {
        return Ok(());
    };
    let args = &decoded.args;
    let is_funding_op5 = decoded
        .opt_equation
        .is_some_and(|e| e.eq_op == EQ_OP_FUNDING_RATE_EMA);
    let need_linked_event = decoded
        .opt_equation
        .is_some_and(|e| e.eq_op == EQ_OP_PROB_WEIGHTED);
    let is_micro_simplex_child = decoded
        .opt_simplex
        .is_some_and(|s| s.simplex_outcome_idx > 0);
    let need_creator_lp =
        args.instrument_kind == INSTRUMENT_BINARY_OUTCOME && args.amm_initial_l_lots > 0;

    let Some(cm_acct) = rest.first() else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut cm = load_account_mut::<MarginAccount>(cm_acct, program_id)?;
    verify_strict_margin_owner(a0, &cm)?;
    verify_margin_pda(cm_acct, &cm, program_id)?;
    ensure_margin_prefix(&mut cm, cm_acct.key());
    let creator_owner = cm.owner;

    let mut next_idx = 6usize;
    let mut simplex_anchor_guard: Option<RefMut<MarketState>> = None;
    if is_micro_simplex_child {
        let Some(anc_acct) = accounts.get(next_idx) else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if anc_acct.key() == a2.key() {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        require_writable(anc_acct)?;
        simplex_anchor_guard = Some(load_verified_market_mut(anc_acct, program_id)?);
        next_idx += 1;
    }

    let mut creator_lp_guard: Option<RefMut<LpPosition>> = None;
    if need_creator_lp {
        let Some(lp_acct) = accounts.get(next_idx) else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        require_writable(lp_acct)?;
        let _ = ensure_or_alloc_pda(
            a0,
            lp_acct,
            accounts,
            program_id,
            &[SEED_LP_POS, a2.key(), creator_owner.as_slice()],
            LP_POSITION_SIZE,
        )?;
        creator_lp_guard = Some(init_account_zero_copy::<LpPosition>(lp_acct, program_id)?);
        next_idx += 1;
    }

    let mut linked_event_guard: Option<Ref<MarketState>> = None;
    let mut source_slab_guard: Option<RefMut<OrderbookSlab>> = None;
    if is_funding_op5 {
        let (Some(src_mkt_acct), Some(src_sl_acct)) =
            (accounts.get(next_idx), accounts.get(next_idx + 1))
        else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if src_mkt_acct.key() == a2.key() || src_sl_acct.key() == a3.key() {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        let src_mkt = load_verified_market_ref(src_mkt_acct, program_id)?;
        require_writable(src_sl_acct)?;
        let src_sl = load_verified_slab_mut(src_sl_acct, Some(src_mkt.market_id), program_id)?;
        linked_event_guard = Some(src_mkt);
        source_slab_guard = Some(src_sl);
        next_idx += 2;
    } else if need_linked_event {
        let Some(evt_acct) = accounts.get(next_idx) else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if evt_acct.key() == a2.key() {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        linked_event_guard = Some(load_verified_market_ref(evt_acct, program_id)?);
        next_idx += 1;
    }

    let mut creator_extra_guards: MarketGuardList<'_> = GuardList::new();
    if let Some(trailing) = accounts.get(next_idx..) {
        for acct in trailing {
            if is_init_helper_account(acct, global_usdc_mint) {
                continue;
            }
            creator_extra_guards.push(load_verified_market_ref(acct, program_id)?)?;
        }
    }

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let creator_em_refs = build_extra_mkt_slice(&creator_extra_guards, &mut em_storage);

    let _ = execute_init_market_and_slab_v6(
        program_id,
        accounts,
        decoded,
        [0u8; 32],
        linked_event_guard.as_deref(),
        source_slab_guard.as_deref_mut(),
        Some((mext, &mut cm, creator_em_refs)),
        simplex_anchor_guard.as_deref_mut(),
        creator_lp_guard.as_deref_mut(),
    )?;

    Ok(())
}

type AdminInitExtraAccounts<'a> = (
    Option<Ref<'a, MarketState>>,
    Option<RefMut<'a, OrderbookSlab>>,
    bool,
);

#[inline(never)]
fn resolve_admin_init_extra_accounts<'a>(
    program_id: &Pubkey,
    accounts: &'a [AccountInfo],
    is_funding_op5: bool,
    need_linked_event: bool,
) -> Result<AdminInitExtraAccounts<'a>, ProgramError> {
    let [_, _, a2, a3, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if is_funding_op5 {
        let (Some(a5), Some(a6)) = (accounts.get(5), accounts.get(6)) else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if a5.key() == a2.key() || a6.key() == a3.key() {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        let src_mkt = load_verified_market_ref(a5, program_id)?;
        let src_sl = load_verified_slab_mut(a6, Some(src_mkt.market_id), program_id)?;
        return Ok((Some(src_mkt), Some(src_sl), true));
    }
    if need_linked_event {
        for cand_idx in [5usize, 6usize] {
            if let Some(cand) = accounts.get(cand_idx) {
                if cand.key() != a2.key()
                    && cand.is_owned_by(program_id)
                    && cand.data_len() == MARKET_STATE_SIZE
                    && peek_account_discriminator(cand)? == DISC_MARKET_STATE
                {
                    let m = load_verified_market_ref(cand, program_id)?;
                    return Ok((Some(m), None, cand_idx == 5));
                }
            }
        }
    }
    Ok((None, None, false))
}

#[inline(never)]
fn resolve_admin_spl_offset(
    accounts: &[AccountInfo],
    global_usdc_mint: &Pubkey,
    is_funding_op5: bool,
    acct5_is_linked_event: bool,
) -> ([u8; 32], Option<usize>) {
    if is_funding_op5 {
        if accounts.len() >= 10
            && accounts
                .get(7)
                .is_some_and(|a| a.is_owned_by(&SPL_TOKEN_PROGRAM_ID))
        {
            return ([0u8; 32], Some(7usize));
        }
        return ([0u8; 32], None);
    }
    if accounts.len() >= 8
        && accounts
            .get(5)
            .is_some_and(|a| a.is_owned_by(&SPL_TOKEN_PROGRAM_ID))
    {
        return ([0u8; 32], Some(5usize));
    }
    let Some(a5) = accounts.get(5) else {
        return ([0u8; 32], None);
    };
    let pk5 = if acct5_is_linked_event || is_init_helper_account(a5, global_usdc_mint) {
        [0u8; 32]
    } else {
        *a5.key()
    };
    if accounts.len() >= 9
        && accounts
            .get(6)
            .is_some_and(|a| a.is_owned_by(&SPL_TOKEN_PROGRAM_ID))
    {
        return (pk5, Some(6usize));
    }
    if accounts.len() >= 10
        && accounts
            .get(7)
            .is_some_and(|a| a.is_owned_by(&SPL_TOKEN_PROGRAM_ID))
    {
        return (pk5, Some(7usize));
    }
    (pk5, None)
}

/// Opcode `0x01`: `InitMarketAndSlab`
/// Accounts: `0: Admin[S,W]`, `1: GlobalConfig[W]`, `2: MarketState[W]`, `3: OrderbookSlab[W]`, `4: UsdcVault[W]`,
///           optional `5: PythPullPriceAccount`, and when `amm_initial_l_lots > 0`:
///           `AdminUsdcToken[W], InsuranceVault[W], TokenProgram` at `accounts[5..8]` or `accounts[6..9]` (`[P0-6]`).
#[inline(never)]
fn process_init_market_and_slab(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a4)?;

    let decoded = decode_init_market_payload(payload)?;
    let args = &decoded.args;

    // `[RT-P0-5]` V6.2: Verify authority AND ALL cheap permissionless scalar bounds
    // (`market_id >= 0x8000`, `anchor_id >= 0x8000`, `simplex_group_id == anchor_id`,
    // `risk_group_id`, strike/expiry/feed/fee/hash bounds) BEFORE any PDA allocation step!
    let (global_admin, global_usdc_mint, global_sol_feed_id, global_fallback_ts) = {
        let g = load_verified_global_ref(a1, program_id)?;
        (
            g.admin_authority,
            g.usdc_mint,
            g.sol_lazer_feed_id,
            g.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    if decoded.opt_micro.is_none() && a0.key() != &global_admin {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    if let Some(ref mext) = decoded.opt_micro {
        let pre_now_ts_s = read_clock_unix_timestamp(global_fallback_ts);
        validate_permissionless_init_scalars(
            global_sol_feed_id,
            pre_now_ts_s,
            args,
            decoded.opt_contingent,
            decoded.opt_simplex,
            decoded.opt_equation,
            mext,
        )
        .map_err(to_program_error)?;
    }

    // Canonical MarketState, OrderbookSlab & MarketUsdcVault PDA checks (`[P0-09]`)
    let id_le = args.market_id.to_le_bytes();
    let mkt_bump = verify_pda_find(a2.key(), &[SEED_MARKET_STATE, id_le.as_slice()], program_id)?;
    let slab_bump = verify_pda_find(a3.key(), &[SEED_SLAB, id_le.as_slice()], program_id)?;
    let vault_bump = verify_pda_find(a4.key(), &[SEED_MARKET_VAULT, id_le.as_slice()], program_id)?;
    if args.bump != mkt_bump || args.slab_bump != slab_bump || args.vault_bump != vault_bump {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    // `[P0-11]`: Off-chain & SBF guard — if `slab_pda` is still uninitialized (`disc == 0`) with
    // a pinned step-1 rent payer in `[8..40]`, reject any hijacking caller!
    if a3.is_owned_by(program_id) && a3.data_len() >= 40 {
        let slab_bytes = unsafe { a3.borrow_data_unchecked() };
        if let (Some(disc), Some(pinned)) = (slab_bytes.get(0..8), slab_bytes.get(8..40)) {
            if disc == [0u8; 8] && pinned != [0u8; 32] && pinned != a0.key().as_slice() {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
        }
    }

    #[cfg(target_os = "solana")]
    if !a2.is_owned_by(program_id)
        || a2.data_len() != MARKET_STATE_SIZE
        || !a3.is_owned_by(program_id)
        || a3.data_len() != ORDERBOOK_SLAB_SIZE
        || a4.data_len() == 0
    {
        if let Some(sys_prog) = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID) {
            if !alloc_init_market_pdas_sbf(
                accounts,
                sys_prog,
                program_id,
                args.market_id,
                [mkt_bump, slab_bump, vault_bump],
                &global_usdc_mint,
            )? {
                return Ok(());
            }
        }
    }

    if decoded.opt_micro.is_some() {
        return init_market_micro_branch(program_id, accounts, &decoded, &global_usdc_mint);
    }

    let is_funding_op5 = decoded
        .opt_equation
        .is_some_and(|e| e.eq_op == EQ_OP_FUNDING_RATE_EMA);
    let need_linked_event = decoded
        .opt_equation
        .is_some_and(|e| e.eq_op == EQ_OP_PROB_WEIGHTED);

    let (linked_event_guard, mut source_slab_guard, acct5_is_linked_event) = if is_funding_op5
        || need_linked_event
    {
        resolve_admin_init_extra_accounts(program_id, accounts, is_funding_op5, need_linked_event)?
    } else {
        (None, None, false)
    };

    let (pyth_pull_pk, spl_seed_offset) = if accounts.len() >= 6 {
        resolve_admin_spl_offset(
            accounts,
            &global_usdc_mint,
            is_funding_op5,
            acct5_is_linked_event,
        )
    } else {
        ([0u8; 32], None)
    };

    let (init_seed_usdc, usdc_mint, insurance_vault_pk) = execute_init_market_and_slab_v6(
        program_id,
        accounts,
        &decoded,
        pyth_pull_pk,
        linked_event_guard.as_deref(),
        source_slab_guard.as_deref_mut(),
        None,
        None,
        None,
    )?;

    #[cfg(target_os = "solana")]
    if init_seed_usdc > 0 && spl_seed_offset.is_none() {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    if init_seed_usdc > 0 {
        if let Some(off) = spl_seed_offset {
            if let Some(spl_slice) = accounts.get(off..off + 3) {
                verify_and_transfer_to_insurance_vault(
                    spl_slice,
                    a0,
                    a1,
                    &insurance_vault_pk,
                    &usdc_mint,
                    init_seed_usdc,
                )?;
            }
        }
    }

    Ok(())
}

/// Opcode `0x02`: `SyncPythLazerAndJito`
/// Accounts: `0: Keeper[S]`, `1: GlobalConfig[W]`, `2: SysvarInstructions`, `3: LazerStorage`,
///           `4: JitoStakePool`, `5..N: (MarketState[W], OrderbookSlab[W])` pairs (`[P1-2]`)
#[inline(never)]
fn parse_jito_rate_bps(jito_acct: &AccountInfo) -> Result<u16, ProgramError> {
    // Parse canonical SPL Stake Pool layout (`total_lamports` @ 258..266, `pool_token_supply` @ 266..274)
    // with 8-byte compact fixture fallback (`[P1-07]`).
    let jito_data = jito_acct.try_borrow_data()?;
    if let (Some(tl_slice), Some(ps_slice)) = (jito_data.get(258..266), jito_data.get(266..274)) {
        let mut tl_b = [0u8; 8];
        let mut ps_b = [0u8; 8];
        tl_b.copy_from_slice(tl_slice);
        ps_b.copy_from_slice(ps_slice);
        let total_lamports = u64::from_le_bytes(tl_b);
        let pool_token_supply = u64::from_le_bytes(ps_b);
        if pool_token_supply == 0 {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        let rate_num = meridian_math::mul_u64_wide(total_lamports, 10_000);
        let (rate, _) = meridian_math::div_u256_by_u128(0, rate_num, pool_token_supply as u128);
        if !(10_000..=25_000).contains(&rate) {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        Ok(rate as u16)
    } else if jito_data.len() == 8 {
        let v = match jito_data.get(0..2) {
            Some([b0, b1]) => u16::from_le_bytes([*b0, *b1]),
            _ => return Err(to_program_error(MeridianError::OracleStaleOrInvalid)),
        };
        if !(10_000..=25_000).contains(&v) {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        Ok(v)
    } else {
        Err(to_program_error(MeridianError::OracleStaleOrInvalid))
    }
}

#[inline(never)]
fn try_match_sync_market<'a>(
    cand: &'a AccountInfo,
    mkt_key: &Pubkey,
    program_id: &Pubkey,
    target_id: u16,
) -> Result<Option<Ref<'a, MarketState>>, ProgramError> {
    if cand.key() == mkt_key
        || !cand.is_owned_by(program_id)
        || cand.data_len() != MARKET_STATE_SIZE
    {
        return Ok(None);
    }
    let m = load_verified_market_ref(cand, program_id)?;
    if m.market_id == target_id {
        Ok(Some(m))
    } else {
        Ok(None)
    }
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn find_sync_linked_market<'a>(
    program_id: &Pubkey,
    accounts: &'a [AccountInfo],
    mkt_key: &Pubkey,
    eq_op: u8,
    target_id: u16,
    trailing_extra_start: usize,
    count: usize,
    f_idx: usize,
    lazer_ts_s: i64,
) -> Result<Option<Ref<'a, MarketState>>, ProgramError> {
    if !matches!(eq_op, EQ_OP_PROB_WEIGHTED | EQ_OP_FUNDING_RATE_EMA) {
        return Ok(None);
    }
    let mut found: Option<Ref<'a, MarketState>> = None;
    for cand in accounts
        .get(trailing_extra_start..)
        .unwrap_or(&[])
        .iter()
        .take(8)
    {
        if let Some(m) = try_match_sync_market(cand, mkt_key, program_id, target_id)? {
            found = Some(m);
            break;
        }
    }
    if found.is_none() {
        for j in 0..count {
            if j == f_idx {
                continue;
            }
            if let Some(cand) = accounts.get(5 + j * 2) {
                if let Some(m) = try_match_sync_market(cand, mkt_key, program_id, target_id)? {
                    found = Some(m);
                    break;
                }
            }
        }
    }
    // `[P0-EQ-2]` & Gate 5 `#6B` (`B-P0-3`) + V6.2 (`RT-P0-7`): Enforce 300s freshness on unresolved
    // Parametric event markets (`PROB_WEIGHTED`) and ACTIVE source LinearPerps (`EQ_OP_FUNDING_RATE_EMA`);
    // if a graduated micro source perp is in `WIND_DOWN`/non-ACTIVE, allow `0x02` to freeze EMA gracefully!
    if let Some(ref linked) = found {
        let require_fresh = if eq_op == EQ_OP_FUNDING_RATE_EMA {
            linked.market_status == MARKET_STATUS_ACTIVE && !linked.is_micro_slab_wind_down()
        } else {
            linked.market_status != MARKET_STATUS_RESOLVED
                && linked.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
        };
        if require_fresh {
            let linked_ts_s = (linked.last_lazer_ts_us / 1_000_000) as i64;
            if linked.last_lazer_ts_us == 0 || (lazer_ts_s - linked_ts_s).abs() > 300 {
                return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
            }
        }
    }
    Ok(found)
}

#[inline(never)]
fn process_sync_pyth_lazer(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, _, _, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: SyncLazerArgs = decode_packed_svm(payload)?;
    if args.feed_count == 0 || args.feed_count > 16 {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    }

    let mut global = load_verified_global_mut(a1, program_id)?;

    // Verify JitoStakePool address matches `global.jito_stake_pool` (`[P0-10]`)
    if global.jito_stake_pool != [0u8; 32] && a4.key() != &global.jito_stake_pool {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    }

    let jito_rate_bps = parse_jito_rate_bps(a4)?;

    // Verify Ed25519 precompile instruction via Sysvar1nstructions (`[P0-2]` official + legacy Lazer)
    let clock_now_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s);
    let lazer_batch = verify_pyth_lazer_batch_ed25519(
        a2,
        a3,
        args.ed25519_ix_idx,
        &global.pyth_lazer_storage,
        clock_now_s,
    )?;
    let lazer_ts_us = lazer_batch.timestamp_us;
    let verified_feed_count = lazer_batch.feed_count;

    // `[P1-2]`: Enforce `Clock` sysvar wall-clock freshness (`<= 300s`) on SBF!
    #[cfg(target_os = "solana")]
    {
        let lazer_ts_s = (lazer_ts_us / 1_000_000) as i64;
        let clock_ts_s = read_clock_unix_timestamp(lazer_ts_s);
        if (clock_ts_s - lazer_ts_s).abs() > 300 {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
    }

    let count = args.feed_count as usize;
    if accounts.len() < 5 + count * 2 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let trailing_extra_start = 5 + count * 2;
    let lazer_ts_s = (lazer_ts_us / 1_000_000) as i64;

    for f_idx in 0..count {
        let (Some(mkt_info), Some(slab_info)) =
            (accounts.get(5 + f_idx * 2), accounts.get(5 + f_idx * 2 + 1))
        else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let mut market = load_verified_market_mut(mkt_info, program_id)?;

        let eq_op = market.equation_op();
        // Multi-feed lookup (`Invention #5` + V6.2 Type 5 `pyth_lazer_feed_id == 0` Funding Swaps).
        let (price_a_micro, conf_a_bps, feed_a_id) =
            if eq_op == EQ_OP_FUNDING_RATE_EMA && market.pyth_lazer_feed_id == 0 {
                (0u64, 0u16, 0u32)
            } else {
                let feed_a = if market.pyth_lazer_feed_id != 0 {
                    if f_idx < (verified_feed_count as usize) {
                        let cand = lazer_batch.get(f_idx)?;
                        if cand.feed_id == market.pyth_lazer_feed_id {
                            cand
                        } else {
                            lazer_batch.find_by_id(market.pyth_lazer_feed_id)?
                        }
                    } else {
                        lazer_batch.find_by_id(market.pyth_lazer_feed_id)?
                    }
                } else {
                    lazer_batch.get(f_idx)?
                };
                (feed_a.price_micro_usdc, feed_a.conf_bps, feed_a.feed_id)
            };

        let opt_feed_b: Option<(u64, u16)> = if market.is_equation_market()
            && !matches!(eq_op, EQ_OP_PROB_WEIGHTED | EQ_OP_FUNDING_RATE_EMA)
        {
            let fb_id = market.equation_feed_b_id();
            if fb_id == feed_a_id && feed_a_id != 0 {
                Some((price_a_micro, conf_a_bps))
            } else {
                let fb = lazer_batch.find_by_id(fb_id)?;
                Some((fb.price_micro_usdc, fb.conf_bps))
            }
        } else {
            None
        };

        let opt_linked_mkt = find_sync_linked_market(
            program_id,
            accounts,
            mkt_info.key(),
            eq_op,
            market.equation_linked_event_mkt_id(),
            trailing_extra_start,
            count,
            f_idx,
            lazer_ts_s,
        )?;

        // `[P1-2]` + `[P1-5]`: Require canonical `OrderbookSlab` OR `CompactBinarySlab` alongside
        // every `MarketState` in `0x02` and compute live book depth unconditionally!
        if slab_info.key() != &market.orderbook_slab {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }

        let opt_event_prob: Option<(i128, bool)> = if eq_op == EQ_OP_PROB_WEIGHTED {
            opt_linked_mkt.as_deref().map(|evt| {
                let is_res = evt.market_status == MARKET_STATUS_RESOLVED;
                let p_q64 = if is_res {
                    meridian_math::bps_to_q64(evt.resolved_outcome_bps)
                } else {
                    evt.mark_price_q64.to_i128()
                };
                (p_q64, is_res)
            })
        } else {
            None
        };
        let opt_funding_source: Option<&MarketState> = if eq_op == EQ_OP_FUNDING_RATE_EMA {
            opt_linked_mkt.as_deref()
        } else {
            None
        };

        let (opt_cslab, mut opt_slab, raw_depth) = if slab_info.data_len() == COMPACT_SLAB_SIZE {
            let cslab = load_account_mut::<CompactBinarySlab>(slab_info, program_id)?;
            if cslab.is_hyper_promoted() || cslab.header.market_id != market.market_id {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            let id_le = market.market_id.to_le_bytes();
            let sb = [cslab.header.bump];
            verify_pda_with_bump(
                slab_info.key(),
                &[SEED_COMPACT_SLAB, id_le.as_slice(), sb.as_slice()],
                program_id,
            )?;
            let raw_depth = cslab
                .header
                .total_bid_lots
                .saturating_add(cslab.header.total_ask_lots)
                .saturating_mul(500_000);
            (Some(cslab), None, raw_depth)
        } else {
            let slab = load_verified_slab_mut(slab_info, Some(market.market_id), program_id)?;
            let raw_depth = compute_slab_book_depth_micro_usdc(&market, &slab);
            (None, Some(slab), raw_depth)
        };
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut market,
            opt_slab.as_deref_mut(),
            lazer_ts_us,
            price_a_micro,
            conf_a_bps,
            opt_feed_b,
            opt_event_prob,
            opt_funding_source,
            jito_rate_bps,
            raw_depth,
        )
        .map_err(to_program_error)?;
        drop(opt_cslab);
    }

    Ok(())
}

/// Opcode `0x03`: `SettleParametricMarket`
/// Accounts: `0: Keeper[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: SysvarInstructions`, `4: LazerStorage`
#[inline(never)]
fn process_settle_parametric(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: SettleParametricArgs = decode_packed_svm(payload)?;
    let (global_storage_key, global_fallback_ts) = {
        let global = load_verified_global_ref(a1, program_id)?;
        (global.pyth_lazer_storage, global.last_oracle_sync_ts_s)
    };
    let mut market = load_verified_market_mut(a2, program_id)?;
    if market.resolution_kind != meridian_core::RESOLUTION_PARAMETRIC_PYTH {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }
    if market.market_status == MARKET_STATUS_RESOLVED {
        return Err(to_program_error(MeridianError::MarketAlreadyResolved));
    }

    let mut opt_anchor: Option<RefMut<MarketState>> =
        if market.simplex_group_id() != 0 && market.simplex_outcome_idx() > 0 {
            let Some(a5) = rest.first() else {
                return Err(to_program_error(MeridianError::MissingMarketState));
            };
            if a5.key() == a2.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            require_writable(a5)?;
            Some(load_verified_market_mut(a5, program_id)?)
        } else {
            None
        };

    // `[P1-C #219]`: If a Simplex sibling already locked canonical expiry spot `S*` into
    // `anchor._reserved[34]`, settle directly from `S*` without requiring a fresh live Lazer print!
    let anchor_locked_spot = if market.is_simplex_market() {
        if market.simplex_outcome_idx() == 0 {
            market.simplex_settled_spot_micro()
        } else {
            opt_anchor
                .as_deref()
                .map_or(0, |a| a.simplex_settled_spot_micro())
        }
    } else {
        0
    };

    let clock_ts_s = if anchor_locked_spot > 0 {
        read_clock_unix_timestamp(market.expiry_ts_s.max(global_fallback_ts))
    } else {
        let clock_now_s = read_clock_unix_timestamp(global_fallback_ts);
        let lazer_batch = verify_pyth_lazer_batch_ed25519(
            a3,
            a4,
            args.ed25519_ix_idx,
            &global_storage_key,
            clock_now_s,
        )?;
        let lazer_ts_us = lazer_batch.timestamp_us;

        // Match the feed corresponding to `market.pyth_lazer_feed_id` (`RT-P0-8`: no wildcard on micro markets!)
        if market.is_micro_slab() && market.pyth_lazer_feed_id == 0 {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        let mut matched: Option<(u64, u16)> = None;
        for i in 0..(lazer_batch.feed_count as usize) {
            let entry = lazer_batch.get(i)?;
            if market.pyth_lazer_feed_id == 0 || entry.feed_id == market.pyth_lazer_feed_id {
                matched = Some((entry.price_micro_usdc, entry.conf_bps));
                break;
            }
        }
        let Some((price_micro, conf_bps)) = matched else {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        };
        if price_micro == 0 || conf_bps > 500 {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }

        let publish_ts_s = (lazer_ts_us / 1_000_000) as i64;
        let now_s = read_clock_unix_timestamp(publish_ts_s);
        // Reject >300s clock-vs-Lazer skew BEFORE checking `expiry_ts_s` so stale or future-skewed
        // oracle attestations always fail with `OracleStaleOrInvalid (6005)` rather than `6015`.
        if publish_ts_s <= 0
            || publish_ts_s.abs_diff(now_s) > (EXPIRY_PRINT_FREEZE_WINDOW_SEC as u64)
        {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        if now_s < market.expiry_ts_s {
            return Err(to_program_error(MeridianError::MarketNotResolved));
        }

        // `[P1-2]` + `[G3-P0-5]`: Canonical single-print Parametric Expiry Settlement (zero split-printing!):
        let canonical_expiry_us = (market.expiry_ts_s.max(0) as u64).saturating_mul(1_000_000);
        let already_frozen_at_expiry = market.expiry_ts_s > 0
            && (market.expiry_print_frozen() || market.last_lazer_ts_us == canonical_expiry_us);
        let publish_exact_expiry = market.expiry_ts_s > 0 && lazer_ts_us == canonical_expiry_us;

        if already_frozen_at_expiry {
            market.set_expiry_print_frozen(true);
        } else if publish_exact_expiry {
            market.last_lazer_ts_us = lazer_ts_us;
            market.oracle_conf_bps = conf_bps;
            market.index_price_q64 = AlignedI128::from_i128((price_micro as i128) << 64);
            market.set_expiry_print_frozen(true);
        } else if now_s > market.expiry_ts_s.saturating_add(EXPIRY_OUTAGE_GRACE_SEC) {
            if publish_ts_s < market.expiry_ts_s || lazer_ts_us < market.last_lazer_ts_us {
                return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
            }
            market.last_lazer_ts_us = lazer_ts_us;
            market.oracle_conf_bps = conf_bps;
            market.index_price_q64 = AlignedI128::from_i128((price_micro as i128) << 64);
        } else {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        now_s
    };

    let _ =
        settle_parametric_market_with_anchor(&mut market, opt_anchor.as_deref_mut(), clock_ts_s)
            .map_err(to_program_error)?;
    Ok(())
}

/// Verify caller authorization for `0x10`, `0x11`, and `0x12` (`[P1-6]`):
/// Requires `verify_trader_or_delegate(&accounts[0], margin)` UNLESS `accounts[0]` is a signer
/// AND trailing `GlobalConfig` (`accounts[4]`) + complete active `MarketState`s (`accounts[5..]`)
/// prove maintenance equity `equity_maint_micro <= 0`!
#[inline(never)]
fn verify_cancel_authority(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    market: &MarketState,
    margin: &mut MarginAccount,
) -> ProgramResult {
    let Some(a0) = accounts.first() else {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    };
    if verify_trader_or_delegate(a0, margin).is_ok() {
        return Ok(());
    }
    require_signer(a0)?;
    let [_, _, _, a3, a4, trailing @ ..] = accounts else {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    };
    let global = load_verified_global_ref(a4, program_id)
        .map_err(|_| to_program_error(MeridianError::UnauthorizedCaller))?;

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    if margin.has_active_collateral_ext() {
        crate::stage2_handlers::load_trailing_markets_skip_coll(
            trailing,
            program_id,
            &mut extra_mkt_guards,
        )?;
    } else {
        load_trailing_markets_ref(trailing, program_id, &mut extra_mkt_guards)?;
    }
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    // `[R4-P2-3]`: Enforce live SBF oracle freshness (`<= 300s`) on the third-party keeper
    // cancellation path before evaluating maintenance SPAN health (owner/delegate exits above!).
    #[cfg(target_os = "solana")]
    verify_sbf_oracle_freshness_with_primary(
        &global,
        now_ts_s,
        &[market],
        extra_mkt_refs,
        margin.sol_lamports > 0 || margin.jitosol_lamports > 0,
    )?;
    let coll_val_micro = if margin.has_active_collateral_ext()
        && !(market.is_micro_slab() && market.instrument_kind != INSTRUMENT_BINARY_OUTCOME)
        && !margin.has_active_micro_perp_slot(extra_mkt_refs)
    {
        crate::stage2_handlers::resolve_active_collateral_ext_value(
            program_id,
            &global,
            now_ts_s,
            Some(market),
            a3.key(),
            margin,
            trailing,
            false,
        )?
    } else {
        0u64
    };
    let (health_maint_bps, equity_maint_micro, req_maint_micro, _) =
        eval_span_health_with_primary(
            &global,
            margin,
            market,
            extra_mkt_refs,
            now_ts_s,
            true,
            true,
        )?;
    let (eff_health_maint_bps, eff_equity_maint_micro) = if coll_val_micro > 0 {
        let total_eq_maint =
            equity_maint_micro.saturating_add(coll_val_micro.min(i64::MAX as u64) as i64);
        let h_with_coll =
            meridian_math::compute_account_health_bps(total_eq_maint, 0, 0, req_maint_micro);
        (h_with_coll, total_eq_maint)
    } else {
        (health_maint_bps, equity_maint_micro)
    };
    // `[R3-P1-1]` + `[G3.7-Obs-2]` + `[S2A-R4-P2-1]`: Permit third-party keeper cancellation ONLY when
    // `eff_equity_maint_micro <= 0` OR `(eff_health_maint_bps < 10_000 && effective_usdc_for_spot_backing < 0)`
    // (preserving 100% protection for healthy `health_maint_bps >= 10_000` `SOL`/`JitoSOL`/`CollateralExt` makers!).
    let allow_keeper_cancel = eff_equity_maint_micro <= 0
        || (eff_health_maint_bps < 10_000
            && margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro) < 0);
    if !allow_keeper_cancel {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    Ok(())
}

enum CancelOp {
    Order(CancelOrderArgs),
    UpToTick(CancelUpToArgs),
    ReduceQty(ReduceOrderArgs),
}

#[inline(never)]
fn process_cancel_common(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    op: CancelOp,
) -> ProgramResult {
    let [_, a1, a2, a3, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut market = load_verified_market_mut(a1, program_id)?;
    let mut slab = load_verified_slab_mut(a2, Some(market.market_id), program_id)?;
    let mut margin = load_verified_margin_mut(a3, program_id)?;
    margin.sync_active_masks();
    verify_cancel_authority(program_id, accounts, &market, &mut margin)?;

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    if !trailing.is_empty() {
        load_optional_cancel_extra_markets(trailing, a1.key(), program_id, &mut extra_mkt_guards)?;
    }
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);
    match op {
        CancelOp::Order(ref args) => {
            let _ = cancel_order_with_markets(&mut market, &mut slab, &mut margin, extra, args)
                .map_err(to_program_error)?;
        }
        CancelOp::UpToTick(ref args) => {
            let _ =
                cancel_up_to_tick_with_markets(&mut market, &mut slab, &mut margin, extra, args)
                    .map_err(to_program_error)?;
        }
        CancelOp::ReduceQty(ref args) => {
            let _ = reduce_order_qty_with_markets(&mut market, &mut slab, &mut margin, extra, args)
                .map_err(to_program_error)?;
        }
    }
    Ok(())
}

/// Opcode `0x10`: `CancelOrder`
/// Accounts: `0: TraderOrDelegate[S]`, `1: MarketState[W]`, `2: OrderbookSlab[W]`, `3: MarginAccount[W]`,
///           optional `[4: GlobalConfig, 5..: ExtraMarketStates]` for bankrupt third-party cleanup (`[P1-6]`)
#[inline(never)]
fn process_cancel_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let args: CancelOrderArgs = decode_packed_svm(payload)?;
    process_cancel_common(program_id, accounts, CancelOp::Order(args))
}

/// Opcode `0x11`: `CancelUpToTick`
/// Accounts: `0: TraderOrDelegate[S]`, `1: MarketState[W]`, `2: OrderbookSlab[W]`, `3: MarginAccount[W]`,
///           optional `[4: GlobalConfig, 5..: ExtraMarketStates]` for bankrupt third-party cleanup (`[P1-6]`)
#[inline(never)]
fn process_cancel_up_to_tick(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let args: CancelUpToArgs = decode_packed_svm(payload)?;
    process_cancel_common(program_id, accounts, CancelOp::UpToTick(args))
}

/// Opcode `0x12`: `ReduceOrderQty`
/// Accounts: `0: TraderOrDelegate[S]`, `1: MarketState[W]`, `2: OrderbookSlab[W]`, `3: MarginAccount[W]`,
///           optional `[4: GlobalConfig, 5..: ExtraMarketStates]` for bankrupt third-party cleanup (`[P1-6]`)
#[inline(never)]
fn process_reduce_order_qty(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let args: ReduceOrderArgs = decode_packed_svm(payload)?;
    process_cancel_common(program_id, accounts, CancelOp::ReduceQty(args))
}

#[inline(never)]
fn sweep_liquidatee_slab_orders(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    liquidatee: &mut MarginAccount,
    extra_mkts: &[&MarketState],
) -> u32 {
    let live_mark = live_perp_mark_micro_with_markets(market, extra_mkts);
    let pfx = liquidatee.margin_key_prefix();
    let wm = (slab.header.bump_alloc_watermark as usize).min(SLAB_MAX_ORDERS);
    let mut swept: u32 = 0;
    for slot_idx in 0..wm {
        let Some(&ord) = slab.orders.get(slot_idx) else {
            break;
        };
        if (ord.flags & ORDER_FLAG_ACTIVE) != 0
            && ord.owner_margin_prefix == pfx
            && cancel_order_at_mark(
                market,
                slab,
                liquidatee,
                &CancelOrderArgs {
                    order_slot_idx: slot_idx as u16,
                    order_id: ord.client_order_id,
                },
                live_mark,
            )
            .is_ok()
        {
            swept = swept.saturating_add(1);
        }
    }
    swept
}

/// Opcode `0x20`: `LiquidatePartialSpan`
/// Accounts: `0: Liquidator[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4: LiquidateeMargin[W]`, `5: LiquidatorMargin[W]`, `6: BackstopMlpVault[W]`,
///           optional `7: JuniorTailVault[W]`, optional trailing `MarketState`s (`[P0-4]`)
#[inline(never)]
fn process_liquidate_partial(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, a5, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: LiquidateArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut market = load_verified_market_mut(a2, program_id)?;
    let mut slab = load_verified_slab_mut(a3, Some(market.market_id), program_id)?;
    if a4.key() == a5.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    let mut liquidatee = load_verified_margin_mut(a4, program_id)?;
    let mut liquidator = load_verified_margin_signer_mut(a5, a0, program_id)?;

    // Gate 5 `#7` (`H-P1-4`): Micro-slab 0x20 layout loads NO MLP vault; trailing MarketStates start at `[6]`!
    let is_micro_mkt = market.is_micro_slab();
    let (mut opt_mlp, mut opt_tail, trailing_mkts): (
        Option<RefMut<LiquidityVault>>,
        Option<RefMut<LiquidityVault>>,
        &[AccountInfo],
    ) = if is_micro_mkt {
        (None, None, rest)
    } else {
        let Some((a6, after_6)) = rest.split_first() else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let mlp = load_account_mut::<LiquidityVault>(a6, program_id)?;
        verify_vault_pool_pda(a6, mlp.vault_kind, market.market_id, mlp.bump, program_id)?;
        match after_6.split_first() {
            Some((a7, after_7))
                if a7.is_owned_by(program_id) && a7.data_len() == LIQUIDITY_VAULT_SIZE =>
            {
                let tv = load_account_mut::<LiquidityVault>(a7, program_id)?;
                verify_vault_pool_pda(a7, tv.vault_kind, market.market_id, tv.bump, program_id)?;
                (Some(mlp), Some(tv), after_7)
            }
            _ => (Some(mlp), None, after_6),
        }
    };

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    let ee_coll_value_micro =
        if liquidatee.has_active_collateral_ext() || liquidator.has_active_collateral_ext() {
            crate::stage2_handlers::load_markets_for_liquidate_with_collateral_ext(
                program_id,
                &global,
                now_ts_s,
                &market,
                a4.key(),
                &mut liquidatee,
                a5.key(),
                &mut liquidator,
                trailing_mkts,
                &mut extra_mkt_guards,
            )?
        } else {
            load_trailing_markets_ref(trailing_mkts, program_id, &mut extra_mkt_guards)?;
            0u64
        };
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    if !market.is_micro_slab()
        && !liquidatee.has_active_micro_perp_slot(extra_mkt_refs)
        && liquidatee.has_active_collateral_ext()
        && ee_coll_value_micro > 0
    {
        let (_, eq_m, req_m, _) = eval_span_health_with_primary(
            &global,
            &liquidatee,
            &market,
            extra_mkt_refs,
            now_ts_s,
            true,
            true,
        )?;
        let total_eq_m = eq_m.saturating_add(ee_coll_value_micro.min(i64::MAX as u64) as i64);
        let h_with_coll = meridian_math::compute_account_health_bps(total_eq_m, 0, 0, req_m);
        if total_eq_m >= 0 && h_with_coll >= 10_000 {
            return Err(to_program_error(MeridianError::AccountHealthy));
        }
    }

    // `[R3-P1-2]`: Enforce live SBF oracle freshness (`<= 300s`) on Perp markets & SOL/JitoSOL collateral!
    #[cfg(target_os = "solana")]
    {
        let require_sol = liquidatee.sol_lamports > 0
            || liquidatee.jitosol_lamports > 0
            || liquidator.sol_lamports > 0
            || liquidator.jitosol_lamports > 0;
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market],
            extra_mkt_refs,
            require_sol,
        )?;
    }

    // `[R3-P1-1]`: When `health_before_bps < 10_000 && liquidatee.usdc_balance_micro < 0`,
    // sweep/cancel resting Binary & Perp orders of `liquidatee` on the passed `slab` FIRST
    // (releasing `locked_order_usdc_micro` into `usdc_balance_micro` and `locked_order_lots`
    // into `yes_lots`/`no_lots`) so locked-order zombie accounts can always be cleanly unwound!
    let pre_ee_debt_cents = liquidatee.realized_borrowed_usdc_cents();
    let pre_or_debt_cents = liquidator.realized_borrowed_usdc_cents();
    let pre_mlp_eq = opt_mlp
        .as_deref()
        .map_or(0u64, |v| v.total_equity_micro_usdc);
    let pre_prot_fee = market.protocol_fee_micro_usdc();

    let mut swept_pre_orders: u32 = 0;
    if liquidatee.effective_usdc_for_spot_backing(liquidatee.usdc_balance_micro) < 0
        && liquidatee.open_order_count > 0
    {
        let pre_underwater = eval_span_health_with_primary(
            &global,
            &liquidatee,
            &market,
            extra_mkt_refs,
            now_ts_s,
            true,
            true,
        )
        .is_ok_and(|(h_before, _, _, _)| h_before < 10_000);
        if pre_underwater {
            swept_pre_orders = swept_pre_orders.saturating_add(sweep_liquidatee_slab_orders(
                &mut market,
                &mut slab,
                &mut liquidatee,
                extra_mkt_refs,
            ));
        }
    }

    let run_post_sweep = match liquidate_partial_span_full(
        now_ts_s,
        &global,
        &mut market,
        &mut liquidatee,
        &mut liquidator,
        opt_mlp.as_deref_mut(),
        if is_micro_mkt { Some(&mut slab) } else { None },
        opt_tail.as_deref_mut(),
        extra_mkt_refs,
        &args,
    ) {
        Ok(_) => true,
        Err(MeridianError::AccountHealthy) | Err(MeridianError::InvalidLeverageParameters)
            if swept_pre_orders > 0 =>
        {
            // Releasing resting locked collateral/shares either restored the underwater account
            // to healthy or unwound resting orders on a non-Perp slab ahead of Perp liquidation!
            false
        }
        Err(e) => return Err(to_program_error(e)),
    };

    let (float_add_cents, float_sub_micro) = if run_post_sweep {
        // Sweep any leftover resting Binary or Perp orders on `slab` when a wiped-out/underwater
        // liquidatee has `effective_usdc_for_spot_backing <= 0` and exhausted spot collateral so `$0`-equity
        // accounts never leave zombie resting orders (`[P0-3]`, `[R3-P1-1]`, `[G3.7-Obs-2]`).
        let post_ee_eff_usdc =
            liquidatee.effective_usdc_for_spot_backing(liquidatee.usdc_balance_micro);
        if post_ee_eff_usdc <= 0 && liquidatee.open_order_count > 0 {
            let should_sweep_post = if post_ee_eff_usdc < 0 {
                eval_span_health_with_primary(
                    &global,
                    &liquidatee,
                    &market,
                    extra_mkt_refs,
                    now_ts_s,
                    true,
                    false,
                )
                .is_ok_and(|(h_after, _, _, _)| h_after < 10_000)
            } else {
                // `eff_usdc == 0`: only sweep zombie Perp orders when `base_lots == 0` AND no SOL/JitoSOL
                market.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                    && liquidatee.sol_lamports == 0
                    && liquidatee.jitosol_lamports == 0
                    && liquidatee.perp_positions.iter().any(|p| {
                        p.is_active != 0
                            && p.market_id == market.market_id
                            && p.base_lots == 0
                            && (p.locked_bid_lots > 0 || p.locked_ask_lots > 0)
                    })
            };
            if should_sweep_post {
                let _ = sweep_liquidatee_slab_orders(
                    &mut market,
                    &mut slab,
                    &mut liquidatee,
                    extra_mkt_refs,
                );
            }
        }
        if is_micro_mkt {
            let f_add = compute_fee_add_units(
                pre_prot_fee,
                market.protocol_fee_micro_usdc(),
                global.usdc_float_unit_micro(),
                market.is_micro_slab_pre_grad(),
            );
            (f_add, 0u64)
        } else {
            let post_mlp_eq = opt_mlp
                .as_deref()
                .map_or(0u64, |v| v.total_equity_micro_usdc);
            let post_prot_fee = market.protocol_fee_micro_usdc();
            let unit = global.usdc_float_unit_micro();
            let f_add = ((post_mlp_eq / unit).saturating_sub(pre_mlp_eq / unit))
                .min(u32::MAX as u64) as u32;
            let f_sub_units = (pre_mlp_eq / unit)
                .saturating_sub(post_mlp_eq / unit)
                .saturating_add((pre_prot_fee / unit).saturating_sub(post_prot_fee / unit));
            let f_sub = f_sub_units.saturating_mul(unit);
            (f_add, f_sub)
        }
    } else {
        (0u32, 0u64)
    };

    // `[G3.7b-P1-1]`: Defensively reconcile BOTH `liquidatee` (`enforce_cap = false`)
    // and `liquidator` (`enforce_cap = true`) so no early return can ever drift `GlobalConfig`.
    let post_ee_debt_cents = liquidatee.realized_borrowed_usdc_cents();
    let post_or_debt_cents = liquidator.realized_borrowed_usdc_cents();
    drop(global);
    reconcile_global_solvency_per_account(
        a1,
        program_id,
        &[
            (pre_ee_debt_cents, post_ee_debt_cents, false),
            (pre_or_debt_cents, post_or_debt_cents, true),
        ],
        float_add_cents,
        float_sub_micro,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn verify_dcr_fast_track_attestation(
    sysvar_acct: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    tee_quorum_threshold: u8,
    market_key: &Pubkey,
    resolution_spec_hash: &[u8; 32],
    expected_outcome_bps: u16,
    expected_evidence_hash: &[u8; 32],
    last_lazer_ts_us: u64,
    vwap_window_start_ts_s: i64,
    expiry_ts_s: i64,
    global_last_oracle_sync_ts_s: i64,
) -> Result<(u8, i64), ProgramError> {
    let (ev_hash, att_ts, out_bps, signer_mask) = verify_tee_dcr_quorum_ed25519(
        sysvar_acct,
        ed25519_ix_idx,
        tee_enclave_signers,
        tee_quorum_threshold,
        market_key,
        resolution_spec_hash,
    )?;
    if out_bps != expected_outcome_bps || &ev_hash != expected_evidence_hash || att_ts <= 0 {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    }
    let fallback_ts = (last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    // `[P2-1]`: Enforce `att_ts` lower & upper bounds (`>= created_ts` and `<= now_ts_s + 60` on SBF
    // or whenever host clock has reached `expiry_ts_s`, preventing pre-creation & future-dated replays!).
    let min_att_ts = vwap_window_start_ts_s.min(fallback_ts);
    if att_ts < min_att_ts {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    }
    #[cfg(target_os = "solana")]
    {
        let _ = (expiry_ts_s, global_last_oracle_sync_ts_s);
        if att_ts > now_ts_s.saturating_add(60) {
            return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
        }
    }
    #[cfg(not(target_os = "solana"))]
    {
        let host_now = now_ts_s.max(global_last_oracle_sync_ts_s);
        let upper = if host_now >= expiry_ts_s {
            host_now.saturating_add(60)
        } else {
            expiry_ts_s.saturating_add(86_400)
        };
        if host_now > 0 && att_ts > upper {
            return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
        }
    }
    Ok((signer_mask, now_ts_s))
}

#[inline(never)]
fn submit_dcr_fast_track_margin(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &DcrProposeArgs,
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, a5, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (pre_debt_cents, post_debt_cents) = {
        let global = load_verified_global_ref(a1, program_id)?;
        let mut market = load_verified_market_mut(a2, program_id)?;
        if a4.key() != &market.usdc_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }

        // `[P0-09]` + `[P2]`: Hardened Ed25519 sysvar verification + `attestation_ts_s` freshness guard
        let (_, now_ts_s) = verify_dcr_fast_track_attestation(
            a5,
            args.ed25519_ix_idx,
            &global.tee_enclave_signers,
            global.tee_quorum_threshold,
            a2.key(),
            &market.resolution_spec_hash,
            args.outcome_bps,
            &args.evidence_hash,
            market.last_lazer_ts_us,
            market.vwap_window_start_ts_s(),
            market.expiry_ts_s,
            global.last_oracle_sync_ts_s,
        )?;

        let mut prop_margin = load_verified_margin_signer_mut(a3, a0, program_id)?;
        let trailing_start = if accounts
            .get(6)
            .is_some_and(|a| a.key() == &SPL_TOKEN_PROGRAM_ID)
        {
            7
        } else {
            6
        };
        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        load_trailing_markets_ref(
            accounts.get(trailing_start..).unwrap_or(&[]),
            program_id,
            &mut extra_mkt_guards,
        )?;
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

        // `[R4-P1-1]`, `[Obs-4]`: Enforce live SBF oracle freshness (`<= 300s`) on MarginAccount-backed DCR bonds
        // passing `&*market` alongside `extra_mkt_refs` defensively.
        #[cfg(target_os = "solana")]
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market],
            extra_mkt_refs,
            prop_margin.sol_lamports > 0 || prop_margin.jitosol_lamports > 0,
        )?;

        let sysvar_bytes = a5.try_borrow_data()?;
        let ed25519_ix_data = extract_ed25519_ix_data(&sysvar_bytes, args.ed25519_ix_idx as u16)?;
        let pre_debt = prop_margin.realized_borrowed_usdc_cents();
        // `[P0-3]`: Record `prop_margin.owner` (NOT delegate `*accounts[0].key()`) as `dcr_proposer`
        // so trading delegates can NEVER hijack the margin owner's DCR bond!
        let prop_owner = prop_margin.owner;
        let _ = submit_dcr_fast_track_with_markets(
            &global,
            &mut market,
            &mut prop_margin,
            prop_owner,
            a2.key(),
            ed25519_ix_data,
            extra_mkt_refs,
            now_ts_s,
            args,
        )
        .map_err(to_program_error)?;
        (pre_debt, prop_margin.realized_borrowed_usdc_cents())
    };
    if post_debt_cents != pre_debt_cents {
        if !a1.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        reconcile_global_solvency(
            a1,
            program_id,
            &[(pre_debt_cents, post_debt_cents)],
            0,
            0,
            true,
        )?;
    }
    Ok(())
}

#[inline(never)]
fn submit_dcr_fast_track_spl(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &DcrProposeArgs,
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, a5, a6, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (usdc_mint, tee_signers, tee_quorum, global_sync_ts) = {
        let global = load_verified_global_ref(a1, program_id)?;
        (
            global.usdc_mint,
            global.tee_enclave_signers,
            global.tee_quorum_threshold,
            global.last_oracle_sync_ts_s,
        )
    };
    if read_spl_token_mint(a3)? != usdc_mint {
        return Err(ProgramError::InvalidAccountData);
    }
    if args.outcome_bps != 0 && args.outcome_bps != 5_000 && args.outcome_bps != 10_000 {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    let req_bond = {
        let mut market = load_verified_market_mut(a2, program_id)?;
        if a4.key() != &market.usdc_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        if market.simplex_group_id() != 0 && args.outcome_bps == 5_000 {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        if market.dcr_state != DCR_STATE_UNRESOLVED {
            return Err(to_program_error(MeridianError::MarketAlreadyResolved));
        }
        // `[P0-5]`: SPL-bonded `0x21` on a Simplex child leg MUST verify Anchor is NOT `EMERGENCY_VOID`
        // (prevents permanent deadlock where SPL-bonded child blocks both `0x23` and `0x47 EMERGENCY_VOID`!)
        if market.is_simplex_market() && market.simplex_outcome_idx() > 0 {
            let mut found_anchor = false;
            for cand in trailing {
                if cand.is_owned_by(program_id) && cand.data_len() == MARKET_STATE_SIZE {
                    let anc = load_account_ref::<MarketState>(cand, program_id)?;
                    if anc.market_id == market.simplex_anchor_market_id()
                        && anc.simplex_group_id() == market.simplex_group_id()
                        && anc.simplex_outcome_idx() == 0
                    {
                        if (anc.simplex_flags() & meridian_core::state::SIMPLEX_FLAG_EMERGENCY_VOID)
                            != 0
                        {
                            return Err(to_program_error(MeridianError::MarketAlreadyResolved));
                        }
                        found_anchor = true;
                        break;
                    }
                }
            }
            if !found_anchor {
                return Err(to_program_error(MeridianError::MissingMarketState));
            }
        }
        let (signer_mask, now_ts_s) = verify_dcr_fast_track_attestation(
            a5,
            args.ed25519_ix_idx,
            &tee_signers,
            tee_quorum,
            a2.key(),
            &market.resolution_spec_hash,
            args.outcome_bps,
            &args.evidence_hash,
            market.last_lazer_ts_us,
            market.vwap_window_start_ts_s(),
            market.expiry_ts_s,
            global_sync_ts,
        )?;
        let bond = required_proposer_bond_for_market(&market);
        market.dcr_proposer = *a0.key();
        market.dcr_evidence_hash = args.evidence_hash;
        market.proposer_bond_micro_usdc = bond;
        market.proposed_outcome_bps = args.outcome_bps;
        market.tee_attestation_mask = signer_mask;
        market.bond_in_margin = BOND_CUSTODY_SPL_VAULT;
        market.fast_track_unlock_ts_s = now_ts_s.saturating_add(DCR_FAST_TRACK_WINDOW_SEC);
        if should_trigger_dcr_circuit_breaker(
            args.outcome_bps,
            market.vwap_price_300s_bps,
            market.open_interest_lots,
            market.oi_window_start_lots,
            signer_mask.count_ones(),
        ) {
            market.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
            market.market_status = MARKET_STATUS_FROZEN_DISPUTE;
        } else {
            market.dcr_state = DCR_STATE_FAST_TRACK_PENDING;
        }
        bond
    };
    transfer_tokens_from_user(a3, a4, a0, a6, req_bond)
}

/// Opcode `0x21`: `SubmitDcrFastTrack`
/// Accounts: `0: Proposer[S,W]`, `1: GlobalConfig`, `2: MarketState[W]`,
///           `3: ProposerMarginOrUsdc[W]`, `4: MarketUsdcVault[W]`, `5: SysvarInstructions`, `6: TokenProgram`
#[inline(never)]
fn process_submit_dcr_fast_track(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, _, _, a3, _, a5, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a0)?;

    let args: DcrProposeArgs = decode_packed_svm(payload)?;
    if a5.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
    }

    // Support both MarginAccount-backed bond (`accounts[3]` is `MarginAccount`) and direct SPL Token bond
    if a3.is_owned_by(program_id) && a3.data_len() == MARGIN_ACCOUNT_SIZE {
        submit_dcr_fast_track_margin(program_id, accounts, &args)
    } else {
        submit_dcr_fast_track_spl(program_id, accounts, &args)
    }
}

/// Opcode `0x22`: `ChallengeDcrProposal`
/// Accounts: `0: Challenger[S,W]`, `1: GlobalConfig`, `2: MarketState[W]`,
///           `3: ChallengerMarginOrUsdc[W]`, `4: MarketUsdcVault[W]`, `5: TokenProgram`
#[inline(never)]
fn process_challenge_dcr(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;
    require_writable(a0)?;

    let args: DcrChallengeArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;

    if a3.is_owned_by(program_id) && a3.data_len() == MARGIN_ACCOUNT_SIZE {
        let mut market = load_verified_market_mut(a2, program_id)?;
        if a4.key() != &market.usdc_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        let mut chal_margin = load_verified_margin_signer_mut(a3, a0, program_id)?;
        let trailing_mkts = if rest
            .first()
            .is_some_and(|a| a.key() == &SPL_TOKEN_PROGRAM_ID)
        {
            rest.get(1..).unwrap_or(&[])
        } else {
            rest
        };
        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        load_trailing_markets_ref(trailing_mkts, program_id, &mut extra_mkt_guards)?;
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);
        let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
        let now_ts_s = read_clock_unix_timestamp(fallback_ts);
        // `[R4-P1-1]`, `[Obs-4]`: Enforce live SBF oracle freshness (`<= 300s`) on MarginAccount-backed DCR bonds
        // passing `&*market` alongside `extra_mkt_refs` defensively.
        #[cfg(target_os = "solana")]
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market],
            extra_mkt_refs,
            chal_margin.sol_lamports > 0 || chal_margin.jitosol_lamports > 0,
        )?;
        let pre_debt_cents = chal_margin.realized_borrowed_usdc_cents();
        // `[P0-3]`: Record `chal_margin.owner` (NOT delegate `*accounts[0].key()`) as `dcr_challenger`!
        let chal_owner = chal_margin.owner;
        let _ = challenge_dcr_proposal_with_markets(
            Some(&*global),
            &mut market,
            &mut chal_margin,
            chal_owner,
            extra_mkt_refs,
            now_ts_s,
            &args,
        )
        .map_err(to_program_error)?;
        let post_debt_cents = chal_margin.realized_borrowed_usdc_cents();
        if post_debt_cents != pre_debt_cents {
            drop(global);
            if !a1.is_writable() {
                return Err(ProgramError::InvalidAccountData);
            }
            reconcile_global_solvency(
                a1,
                program_id,
                &[(pre_debt_cents, post_debt_cents)],
                0,
                0,
                true,
            )?;
        }
    } else {
        let Some(a5) = rest.first() else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let user_mint = read_spl_token_mint(a3)?;
        if user_mint != global.usdc_mint {
            return Err(ProgramError::InvalidAccountData);
        }
        let counter_bond = {
            let mut market = load_verified_market_mut(a2, program_id)?;
            if a4.key() != &market.usdc_vault {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            if market.bond_in_margin != BOND_CUSTODY_SPL_VAULT {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
            let now_ts_s = read_clock_unix_timestamp(fallback_ts);
            if market.dcr_state != DCR_STATE_FAST_TRACK_PENDING {
                return Err(to_program_error(MeridianError::MarketNotActive));
            }
            if now_ts_s >= market.fast_track_unlock_ts_s {
                return Err(to_program_error(MeridianError::FastTrackNotUnlocked));
            }
            if (args.counter_outcome_bps != 0
                && args.counter_outcome_bps != 5_000
                && args.counter_outcome_bps != 10_000)
                || (market.simplex_group_id() != 0 && args.counter_outcome_bps == 5_000)
                || args.counter_outcome_bps == market.proposed_outcome_bps
            {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            let req = market
                .proposer_bond_micro_usdc
                .checked_mul(2)
                .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
            market.dcr_challenger = *a0.key();
            market.challenger_bond_micro_usdc = req;
            market.challenger_outcome_bps = args.counter_outcome_bps;
            market.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
            market.market_status = MARKET_STATUS_FROZEN_DISPUTE;
            req
        };
        drop(global);
        transfer_tokens_from_user(a3, a4, a0, a5, counter_bond)?;
    }
    Ok(())
}

struct BondCustodyOutput {
    market_id: u16,
    market_bump: u8,
    vault_bump: u8,
    winner_payout: u64,
    insurance_vault_transfer: u64,
    fee_add_units: u32,
}

type DcrAnchorAndSlabs<'a> = (
    Option<RefMut<'a, MarketState>>,
    Option<RefMut<'a, OrderbookSlab>>,
    Option<RefMut<'a, CompactBinarySlab>>,
);

#[inline(never)]
fn find_dcr_anchor_and_slab<'a>(
    trailing: &'a [AccountInfo],
    market: &MarketState,
    market_key: &Pubkey,
    program_id: &Pubkey,
) -> Result<DcrAnchorAndSlabs<'a>, ProgramError> {
    let mut opt_anchor: Option<RefMut<MarketState>> = None;
    if market.simplex_group_id() != 0 && market.simplex_outcome_idx() > 0 {
        for cand in trailing {
            if cand.key() != market_key
                && cand.is_owned_by(program_id)
                && cand.data_len() == MARKET_STATE_SIZE
            {
                require_writable(cand)?;
                opt_anchor = Some(load_verified_market_mut(cand, program_id)?);
                break;
            }
        }
    }
    let mut opt_slab: Option<RefMut<OrderbookSlab>> = None;
    let mut opt_compact: Option<RefMut<CompactBinarySlab>> = None;
    if market.is_micro_slab() {
        for cand in trailing {
            if cand.key() == &market.orderbook_slab && cand.is_owned_by(program_id) {
                if cand.data_len() == ORDERBOOK_SLAB_SIZE {
                    require_writable(cand)?;
                    opt_slab = Some(load_verified_slab_mut(
                        cand,
                        Some(market.market_id),
                        program_id,
                    )?);
                    break;
                } else if cand.data_len() == COMPACT_SLAB_SIZE {
                    require_writable(cand)?;
                    let cs = load_account_mut::<CompactBinarySlab>(cand, program_id)?;
                    let id_le = market.market_id.to_le_bytes();
                    let sb = [cs.header.bump];
                    verify_pda_with_bump(
                        cand.key(),
                        &[SEED_COMPACT_SLAB, id_le.as_slice(), sb.as_slice()],
                        program_id,
                    )?;
                    opt_compact = Some(cs);
                    break;
                }
            }
        }
    }
    Ok((opt_anchor, opt_slab, opt_compact))
}

#[inline(never)]
fn finalize_dcr_spl_custody(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &FinalizeDcrArgs,
    trailing_proof: &[u8],
    council_root: &[u8; 32],
    recipient_owner: &Pubkey,
    float_unit: u64,
) -> Result<BondCustodyOutput, ProgramError> {
    let [a0, _, a2, a3, _, _, _, _, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let mut market = load_verified_market_mut(a2, program_id)?;
    let pre_prot_fee = market.protocol_fee_micro_usdc();
    if a3.key() != &market.usdc_vault {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    if market.dcr_state == DCR_STATE_FINALIZED {
        return Err(to_program_error(MeridianError::MarketAlreadyResolved));
    }
    if market.bond_in_margin != BOND_CUSTODY_SPL_VAULT {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    // `[P1-4]`: Require verified council Merkle proof on frozen SPL-bond disputes too!
    if market.dcr_state == DCR_STATE_CIRCUIT_BREAKER_FROZEN
        && !verify_council_merkle_proof(a0.key(), council_root, trailing_proof)
    {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    // `[RUST-P1-2]` + `[BUG-23]`: Load optional anchor `MarketState` and `OrderbookSlab[W]` /
    // standalone `CompactBinarySlab[W]` so Council `5_000 bps` void slashes creator bond cleanly!
    let (mut opt_anchor, mut opt_slab, mut opt_compact) =
        find_dcr_anchor_and_slab(trailing, &market, a2.key(), program_id)?;
    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    if market.dcr_state == DCR_STATE_FAST_TRACK_PENDING {
        if now_ts_s < market.fast_track_unlock_ts_s {
            return Err(to_program_error(MeridianError::FastTrackNotUnlocked));
        }
        if *recipient_owner != market.dcr_proposer {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if market.simplex_group_id() != 0 && market.proposed_outcome_bps == 5_000 {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
            let sync_ts = now_ts_s.min(market.expiry_ts_s);
            sync_market_amm_decay(&mut market, sync_ts);
        }
        let final_bps = market.proposed_outcome_bps;
        apply_simplex_resolution_anchor_hook(&mut market, opt_anchor.as_deref_mut(), final_bps)
            .map_err(to_program_error)?;
        let bond = market.proposer_bond_micro_usdc;
        market.proposer_bond_micro_usdc = 0;
        market.bond_in_margin = BOND_CUSTODY_NONE;
        market.resolved_outcome_bps = final_bps;
        market.mark_price_q64 =
            AlignedI128::from_i128(meridian_math::bps_to_q64(market.resolved_outcome_bps));
        market.dcr_state = DCR_STATE_FINALIZED;
        market.market_status = MARKET_STATUS_RESOLVED;
        Ok(BondCustodyOutput {
            market_id: market.market_id,
            market_bump: market.bump,
            vault_bump: market.vault_bump,
            winner_payout: bond,
            insurance_vault_transfer: 0,
            fee_add_units: 0,
        })
    } else if market.dcr_state == DCR_STATE_CIRCUIT_BREAKER_FROZEN {
        let proposer_won = args.mode <= 1;
        let has_challenger = market.dcr_challenger != [0u8; 32];
        if proposer_won {
            if *recipient_owner != market.dcr_proposer {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
        } else if has_challenger && *recipient_owner != market.dcr_challenger {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }

        let prop_bond = market.proposer_bond_micro_usdc;
        let chal_bond = market.challenger_bond_micro_usdc;

        let (own_bond, slashed, final_out) = if proposer_won {
            (prop_bond, chal_bond, market.proposed_outcome_bps)
        } else {
            let chal_out = if has_challenger {
                market.challenger_outcome_bps
            } else if market.proposed_outcome_bps == 10_000 {
                0
            } else {
                10_000
            };
            (chal_bond, prop_bond, chal_out)
        };
        if market.simplex_group_id() != 0 && final_out == 5_000 {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        // `[RUST-P1-2]`: Mirror `finalize_dcr_resolution_with_anchor_and_header`: Council
        // `5_000 bps` void on community DCR MUST require & slash `slab[6]` creator bond!
        let slash_creator_hdr = if market.is_micro_slab() && final_out == 5_000 {
            let hdr = if let Some(ref mut sl) = opt_slab {
                &mut sl.header
            } else if let Some(ref mut cs) = opt_compact {
                &mut cs.header
            } else {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            };
            if hdr.market_id != market.market_id {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            Some(hdr)
        } else {
            None
        };

        if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
            let sync_ts = now_ts_s.min(market.expiry_ts_s);
            sync_market_amm_decay(&mut market, sync_ts);
            let frozen_tau = (market.expiry_ts_s - market.amm_last_decay_ts_s).max(60) as u64;
            let cur_x = market.amm_yes_reserve_q64.to_i128();
            let cur_y = market.amm_no_reserve_q64.to_i128();
            let cur_l = market.amm_l_eff_q64.to_i128();
            let cur_bu = market.amm_bled_usdc_micro;
            let cur_by = market.amm_bled_yes_lots;
            let cur_bn = market.amm_bled_no_lots;
            market.set_amm_epoch_anchor(cur_x, cur_y, cur_l, frozen_tau, cur_bu, cur_by, cur_bn);
        }

        apply_simplex_resolution_anchor_hook(&mut market, opt_anchor.as_deref_mut(), final_out)
            .map_err(to_program_error)?;

        market.proposer_bond_micro_usdc = 0;
        market.challenger_bond_micro_usdc = 0;
        market.bond_in_margin = BOND_CUSTODY_NONE;

        let win_reward = slashed / 2;
        let ins_cut = (slashed * 30) / 100;
        let lp_rebate = slashed - win_reward - ins_cut;

        let (payout, ins_transfer) = if proposer_won || has_challenger {
            let p = own_bond
                .checked_add(win_reward)
                .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
            let it = ins_cut
                .checked_add(lp_rebate)
                .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
            market.add_protocol_fee_micro_usdc(ins_cut);
            (p, it)
        } else {
            // Auto-freeze Council rejection (`dcr_challenger == [0; 32]`, `[P1-3]`):
            // route `win_reward + ins_cut + lp_rebate` into `InsuranceVault`.
            market.add_protocol_fee_micro_usdc(ins_cut.saturating_add(win_reward));
            let it = ins_cut.saturating_add(win_reward).saturating_add(lp_rebate);
            (0u64, it)
        };

        if market.amm_total_lp_shares > 0 && lp_rebate > 0 {
            market.add_amm_lp_fee_micro_usdc(lp_rebate);
            let den = meridian_math::mul_u64_wide(market.amm_total_lp_shares, 1_000_000);
            let (q, _) = meridian_math::div_u256_by_u128(0, (lp_rebate as u128) << 64, den);
            let delta_acc_u = q.min(i128::MAX as u128) as i128;
            if delta_acc_u > 0 {
                market.acc_usdc_per_share_q64 = AlignedI128::from_i128(
                    market
                        .acc_usdc_per_share_q64
                        .to_i128()
                        .saturating_add(delta_acc_u),
                );
                market.sync_amm_epoch_acc_usdc();
            }
        } else if lp_rebate > 0 {
            market.add_protocol_fee_micro_usdc(lp_rebate);
        }

        if let Some(hdr) = slash_creator_hdr {
            let creator_bond = hdr.micro_bond_micro_usdc();
            if creator_bond > 0 {
                hdr.set_micro_bond_micro_usdc(0);
                market.add_protocol_fee_micro_usdc(creator_bond);
            }
            let cur_flags = hdr.micro_isolation_flags();
            set_micro_mode(&mut market, hdr, cur_flags | MICRO_FLAG_BOND_SLASHED);
        }

        market.resolved_outcome_bps = final_out;
        market.mark_price_q64 = AlignedI128::from_i128(meridian_math::bps_to_q64(final_out));
        market.dcr_state = DCR_STATE_FINALIZED;
        market.market_status = MARKET_STATUS_RESOLVED;
        let fee_add_units = compute_fee_add_units(
            pre_prot_fee,
            market.protocol_fee_micro_usdc(),
            float_unit,
            market.is_micro_slab_pre_grad(),
        );
        Ok(BondCustodyOutput {
            market_id: market.market_id,
            market_bump: market.bump,
            vault_bump: market.vault_bump,
            winner_payout: payout,
            insurance_vault_transfer: ins_transfer,
            fee_add_units,
        })
    } else {
        Err(to_program_error(MeridianError::MarketNotResolved))
    }
}

/// Opcode `0x23`: `FinalizeDcrResolution`
/// Accounts: `0: Caller[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: MarketUsdcVault[W]`,
///           `4: WinnerMarginOrUsdc[W]`, `5: InsuranceVault[W]`, `6: SysvarInstructions`, `7: TokenProgram`
#[inline(never)]
fn process_finalize_dcr(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: FinalizeDcrArgs = decode_packed_svm(payload)?;
    let trailing_proof = payload
        .get(core::mem::size_of::<FinalizeDcrArgs>()..)
        .unwrap_or(&[]);
    let (global_bump, council_root, insurance_vault_pk, usdc_mint, float_unit) = {
        let global = load_verified_global_ref(a1, program_id)?;
        (
            global.bump,
            global.dcr_council_merkle_root,
            global.insurance_vault,
            global.usdc_mint,
            global.usdc_float_unit_micro(),
        )
    };

    if a4.is_owned_by(program_id) && a4.data_len() == MARGIN_ACCOUNT_SIZE {
        let mut market = load_verified_market_mut(a2, program_id)?;
        if a3.key() != &market.usdc_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        // `[P1-4]`: Remove unilateral `admin_authority` override in `0x23`!
        // Disputed (`DCR_STATE_CIRCUIT_BREAKER_FROZEN`) markets MUST verify a valid council Merkle proof!
        if market.dcr_state == DCR_STATE_CIRCUIT_BREAKER_FROZEN
            && !verify_council_merkle_proof(a0.key(), &council_root, trailing_proof)
        {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        let mut winner_margin = load_verified_margin_mut(a4, program_id)?;
        let (mut opt_anchor, mut opt_slab, mut opt_compact) =
            find_dcr_anchor_and_slab(rest, &market, a2.key(), program_id)?;
        let now_ts_s = if market.dcr_state == DCR_STATE_FAST_TRACK_PENDING {
            let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
            read_clock_unix_timestamp(fallback_ts)
        } else {
            market.fast_track_unlock_ts_s
        };
        let pre_debt_cents = winner_margin.realized_borrowed_usdc_cents();
        let pre_prot_fee = market.protocol_fee_micro_usdc();
        let opt_hdr = if let Some(ref mut sl) = opt_slab {
            Some(&mut sl.header)
        } else if let Some(ref mut cs) = opt_compact {
            Some(&mut cs.header)
        } else {
            None
        };
        let _ = finalize_dcr_resolution_with_anchor_and_header(
            &mut market,
            opt_anchor.as_deref_mut(),
            opt_hdr,
            &mut winner_margin,
            now_ts_s,
            &args,
        )
        .map_err(to_program_error)?;
        let post_debt_cents = winner_margin.realized_borrowed_usdc_cents();
        // `[NEW-P0-2]`: Keep pre-grad micro-slab fees isolated from Core `protocol_usdc_float`.
        let fee_add_units = compute_fee_add_units(
            pre_prot_fee,
            market.protocol_fee_micro_usdc(),
            float_unit,
            market.is_micro_slab_pre_grad(),
        );
        if post_debt_cents != pre_debt_cents || fee_add_units > 0 {
            if !a1.is_writable() {
                return Err(ProgramError::InvalidAccountData);
            }
            reconcile_global_solvency(
                a1,
                program_id,
                &[(pre_debt_cents, post_debt_cents)],
                fee_add_units,
                0,
                false,
            )?;
        }
    } else {
        let [a5, _a6, a7, ..] = rest else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if a5.key() != &insurance_vault_pk {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        let (dest_mint, recipient_owner) = read_spl_token_mint_and_owner(a4)?;
        if dest_mint != usdc_mint || read_spl_token_mint(a5)? != usdc_mint {
            return Err(ProgramError::InvalidAccountData);
        }

        let out = finalize_dcr_spl_custody(
            program_id,
            accounts,
            &args,
            trailing_proof,
            &council_root,
            &recipient_owner,
            float_unit,
        )?;
        if out.fee_add_units > 0 {
            reconcile_global_solvency(a1, program_id, &[], out.fee_add_units, 0, false)?;
        }
        if out.winner_payout > 0 {
            transfer_from_market_or_global_vault_signed(
                a3,
                a4,
                a1,
                a2,
                a7,
                out.winner_payout,
                global_bump,
                out.market_id,
                out.market_bump,
                out.vault_bump,
            )?;
        }
        // `[NEW-P2-6]`: Skip redundant SPL self-transfer when `market.usdc_vault == global.insurance_vault`
        // (e.g. standalone `0x07` Mode A `CompactBinarySlab` markets)!
        if out.insurance_vault_transfer > 0 && a3.key() != a5.key() {
            transfer_from_market_or_global_vault_signed(
                a3,
                a5,
                a1,
                a2,
                a7,
                out.insurance_vault_transfer,
                global_bump,
                out.market_id,
                out.market_bump,
                out.vault_bump,
            )?;
        }
    }
    Ok(())
}

/// Opcode `0x30`: `PlaceMakerOrder`
/// Accounts: `0: TraderOrDelegate[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4: MarginAccount[W]`, optional trailing `MarketState`s (`[P0-4]`)
#[inline(never)]
fn process_place_maker_order(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    if accounts.len() < 5 {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let args: PlaceMakerArgs = decode_packed_svm(payload)?;
    let CoreMarketSlabMarginCtx {
        global,
        mut market,
        mut slab,
        mut margin,
    } = load_core_market_slab_margin(program_id, accounts)?;

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    load_trailing_markets_ref(
        accounts.get(5..).unwrap_or(&[]),
        program_id,
        &mut extra_mkt_guards,
    )?;
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    // `[R3-P1-2]`: Enforce live SBF oracle freshness (`<= 300s`) on Perp markets & SOL/JitoSOL collateral!
    #[cfg(target_os = "solana")]
    verify_sbf_oracle_freshness_with_primary(
        &global,
        now_ts_s,
        &[&*market],
        extra_mkt_refs,
        margin.sol_lamports > 0 || margin.jitosol_lamports > 0,
    )?;
    let _ = place_maker_order_with_markets(
        &global,
        now_ts_s,
        &mut market,
        &mut slab,
        &mut margin,
        extra_mkt_refs,
        &args,
    )
    .map_err(to_program_error)?;
    Ok(())
}

/// Opcode `0x31`: `ProvidePmAmmLiquidity`
/// Accounts: `0: LpOwner[S]`, `1: MarketState[W]`, `2: MarginAccount[W]`, `3: LpPosition[W]`
#[inline(never)]
fn process_provide_pm_amm_lp(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let args: PmAmmLpArgs = decode_packed_svm(payload)?;

    #[cfg(target_os = "solana")]
    if !(a3.is_owned_by(program_id) && a3.data_len() == LP_POSITION_SIZE) {
        if find_account_by_key(accounts, &SYSTEM_PROGRAM_ID).is_some() {
            let margin_owner = {
                let m = load_account_ref::<MarginAccount>(a2, program_id)?;
                // `[NEW-P2-7]`: Match strict margin-owner enforcement during SBF pre-alloc!
                verify_strict_margin_owner(a0, &m)?;
                verify_margin_pda(a2, &m, program_id)?;
                m.owner
            };
            let _ = ensure_or_alloc_pda(
                a0,
                a3,
                accounts,
                program_id,
                &[SEED_LP_POS, a1.key(), margin_owner.as_slice()],
                LP_POSITION_SIZE,
            )?;
        }
    }

    let mut market = load_verified_market_mut(a1, program_id)?;
    let mut margin = load_verified_margin_mut(a2, program_id)?;
    // `[P0-12]`: Enforce strict margin owner (NEVER trading delegate) because `LpPosition` PDA
    // is keyed by `(market, owner)` without `subaccount_id`!
    verify_strict_margin_owner(a0, &margin)?;
    let mut lp_pos = init_account_zero_copy::<LpPosition>(a3, program_id)?;

    // Canonical LpPosition PDA check (`[SEED_LP_POS, market_key, margin.owner]`)
    let _ = verify_pda_find(
        a3.key(),
        &[SEED_LP_POS, a1.key(), margin.owner.as_slice()],
        program_id,
    )?;

    if lp_pos.owner == [0u8; 32] {
        lp_pos.owner = margin.owner;
        lp_pos.vault_or_market = *a1.key();
    } else if lp_pos.owner != margin.owner || lp_pos.vault_or_market != *a1.key() {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let (opt_global_guard, opt_global_info, trailing_mkts): (
        Option<Ref<GlobalConfig>>,
        Option<&AccountInfo>,
        &[AccountInfo],
    ) = match rest.split_first() {
        Some((a4, after_4))
            if a4.is_owned_by(program_id)
                && a4.data_len() == GLOBAL_CONFIG_SIZE
                && peek_account_discriminator(a4)? == DISC_GLOBAL_CONFIG =>
        {
            (
                Some(load_verified_global_ref(a4, program_id)?),
                Some(a4),
                after_4,
            )
        }
        _ => (None, None, rest),
    };

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    load_trailing_markets_ref(trailing_mkts, program_id, &mut extra_mkt_guards)?;
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    // `[R4-P1-1]`: Enforce live SBF oracle freshness (`<= 300s`) on `0x31` deposits
    // whenever the LP holds active `LinearPerp` positions or `SOL`/`JitoSOL` collateral.
    #[cfg(target_os = "solana")]
    if args.is_deposit != 0 {
        if let Some(global) = opt_global_guard.as_deref() {
            verify_sbf_oracle_freshness_with_primary(
                global,
                now_ts_s,
                &[],
                extra_mkt_refs,
                margin.sol_lamports > 0 || margin.jitosol_lamports > 0,
            )?;
        }
    }
    let pre_debt_cents = margin.realized_borrowed_usdc_cents();
    let _ = provide_pm_amm_liquidity_with_markets(
        opt_global_guard.as_deref(),
        now_ts_s,
        &mut market,
        &mut margin,
        &mut lp_pos,
        extra_mkt_refs,
        &args,
    )
    .map_err(to_program_error)?;
    let post_debt_cents = margin.realized_borrowed_usdc_cents();
    drop(opt_global_guard);
    if post_debt_cents != pre_debt_cents {
        let Some(g_info) = opt_global_info else {
            return Err(to_program_error(MeridianError::MissingMarketState));
        };
        if !g_info.is_writable() {
            return Err(ProgramError::InvalidAccountData);
        }
        reconcile_global_solvency(
            g_info,
            program_id,
            &[(pre_debt_cents, post_debt_cents)],
            0,
            0,
            args.is_deposit != 0,
        )?;
    }
    Ok(())
}

enum TrailingPartitionMode<'a> {
    Standard {
        allow_cosigners: bool,
        capture_sysvar: bool,
    },
    PairFlow {
        primary_markets: [(&'a Pubkey, u16); 2],
        taker_key: &'a Pubkey,
        allow_cpty_signer: bool,
    },
}

#[inline(never)]
fn partition_trailing_makers_and_markets<'a>(
    trailing: &'a [AccountInfo],
    program_id: &Pubkey,
    maker_guards: &mut MakerGuardList<'a>,
    extra_mkt_guards: &mut MarketGuardList<'a>,
    mode: TrailingPartitionMode<'a>,
) -> Result<Option<&'a AccountInfo>, ProgramError> {
    let mut extra_mkt_keys: [[u8; 32]; MAX_PAIR_EXTRA_MARKETS] =
        [[0u8; 32]; MAX_PAIR_EXTRA_MARKETS];
    let mut extra_mkt_ids: [u16; MAX_PAIR_EXTRA_MARKETS] = [0u16; MAX_PAIR_EXTRA_MARKETS];
    let mut opt_aux: Option<&'a AccountInfo> = None;

    for acct in trailing.iter() {
        match &mode {
            TrailingPartitionMode::Standard {
                allow_cosigners,
                capture_sysvar,
            } => {
                // `[P0-RPI-3]`: Capture optional `SYSVAR_INSTRUCTIONS_ID` BEFORE the non-program-owned signer check!
                if *capture_sysvar && acct.key() == &SYSVAR_INSTRUCTIONS_ID {
                    if opt_aux.is_some() {
                        return Err(ProgramError::InvalidArgument);
                    }
                    opt_aux = Some(acct);
                    continue;
                }
                if !acct.is_owned_by(program_id) {
                    if *allow_cosigners && acct.is_signer() {
                        continue;
                    }
                    return Err(ProgramError::IncorrectProgramId);
                }
                if acct.data_len() == MARKET_STATE_SIZE {
                    extra_mkt_guards.push(load_verified_market_ref(acct, program_id)?)?;
                } else {
                    maker_guards.push(load_verified_margin_mut(acct, program_id)?)?;
                }
            }
            TrailingPartitionMode::PairFlow {
                primary_markets,
                taker_key,
                allow_cpty_signer,
            } => {
                if !acct.is_owned_by(program_id) {
                    if *allow_cpty_signer && acct.is_signer() && opt_aux.is_none() {
                        opt_aux = Some(acct);
                        continue;
                    }
                    return Err(ProgramError::IncorrectProgramId);
                }
                let disc = peek_account_discriminator(acct)?;
                if acct.data_len() == MARKET_STATE_SIZE && disc == DISC_MARKET_STATE {
                    let em_cnt = extra_mkt_guards.len();
                    if em_cnt >= MAX_PAIR_EXTRA_MARKETS {
                        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
                    }
                    let seen_keys = extra_mkt_keys.get(..em_cnt).unwrap_or(&[]);
                    if acct.key() == primary_markets[0].0
                        || acct.key() == primary_markets[1].0
                        || seen_keys.contains(acct.key())
                    {
                        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                    }
                    let em = load_verified_market_ref(acct, program_id)?;
                    let seen_ids = extra_mkt_ids.get(..em_cnt).unwrap_or(&[]);
                    if em.market_id == primary_markets[0].1
                        || em.market_id == primary_markets[1].1
                        || seen_ids.contains(&em.market_id)
                    {
                        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                    }
                    if let (Some(k_slot), Some(id_slot)) = (
                        extra_mkt_keys.get_mut(em_cnt),
                        extra_mkt_ids.get_mut(em_cnt),
                    ) {
                        *k_slot = *acct.key();
                        *id_slot = em.market_id;
                    }
                    extra_mkt_guards.push_capped(
                        em,
                        MAX_PAIR_EXTRA_MARKETS,
                        to_program_error(MeridianError::InvalidLeverageParameters),
                    )?;
                } else if acct.data_len() == MARGIN_ACCOUNT_SIZE && disc == DISC_MARGIN_ACCOUNT {
                    if maker_guards.len() >= MAX_PAIR_MAKER_ACCOUNTS {
                        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
                    }
                    if acct.key() == *taker_key {
                        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                    }
                    let mut m = load_account_mut::<MarginAccount>(acct, program_id)
                        .map_err(|_| to_program_error(MeridianError::DuplicateAccountAlias))?;
                    verify_margin_pda(acct, &m, program_id)?;
                    ensure_margin_prefix(&mut m, acct.key());
                    maker_guards.push_capped(
                        m,
                        MAX_PAIR_MAKER_ACCOUNTS,
                        to_program_error(MeridianError::InvalidLeverageParameters),
                    )?;
                } else {
                    return Err(to_program_error(MeridianError::InvalidDiscriminator));
                }
            }
        }
    }
    Ok(opt_aux)
}

#[inline(never)]
fn build_extra_mkt_slice<'a, 'b>(
    guards: &'b MarketGuardList<'a>,
    storage: &'b mut [core::mem::MaybeUninit<&'b MarketState>; MAX_TRAILING_MARKET_ACCOUNTS],
) -> &'b [&'b MarketState] {
    let slice = guards.as_slice();
    let len = slice.len();
    for (dst, g) in storage.iter_mut().zip(slice.iter()) {
        dst.write(&**g);
    }
    // SAFETY: `0..len` are initialized above; `&MarketState` has identical layout to `MaybeUninit`.
    unsafe { core::slice::from_raw_parts(storage.as_ptr().cast::<&MarketState>(), len) }
}

#[inline(never)]
fn build_maker_mut_slice<'a, 'b>(
    guards: &'b mut MakerGuardList<'a>,
    storage: &'b mut [core::mem::MaybeUninit<&'b mut MarginAccount>; MAX_TRAILING_MAKER_ACCOUNTS],
) -> &'b mut [&'b mut MarginAccount] {
    let slice = guards.as_mut_slice();
    let len = slice.len();
    for (dst, g) in storage.iter_mut().zip(slice.iter_mut()) {
        let ptr: *mut MarginAccount = &mut **g;
        dst.write(unsafe { &mut *ptr });
    }
    // SAFETY: `0..len` are initialized above; `&mut MarginAccount` has identical layout to `MaybeUninit`.
    unsafe {
        core::slice::from_raw_parts_mut(storage.as_mut_ptr().cast::<&mut MarginAccount>(), len)
    }
}

#[inline(never)]
fn snapshot_maker_debts(
    primary: &MarginAccount,
    makers: &MakerGuardList<'_>,
    debt_pairs: &mut [(u32, u32)],
    is_post: bool,
) {
    let p_debt = primary.realized_borrowed_usdc_cents();
    if let Some(first) = debt_pairs.first_mut() {
        if is_post {
            first.1 = p_debt;
        } else {
            first.0 = p_debt;
        }
    }
    if let Some(rest) = debt_pairs.get_mut(1..) {
        for (slot, g) in rest.iter_mut().zip(makers.as_slice().iter()) {
            let d = g.realized_borrowed_usdc_cents();
            if is_post {
                slot.1 = d;
            } else {
                slot.0 = d;
            }
        }
    }
}

#[inline(never)]
fn finish_trailing_solvency(
    global: Ref<'_, GlobalConfig>,
    global_acct: &AccountInfo,
    program_id: &Pubkey,
    primary: &MarginAccount,
    makers: &MakerGuardList<'_>,
    debt_pairs: &mut [(u32, u32)],
    fee_add_units: u32,
) -> ProgramResult {
    snapshot_maker_debts(primary, makers, debt_pairs, true);
    let total = (1 + makers.len()).min(debt_pairs.len());
    drop(global);
    reconcile_global_solvency(
        global_acct,
        program_id,
        debt_pairs.get(..total).unwrap_or(debt_pairs),
        fee_add_units,
        0,
        true,
    )
}

#[cfg(target_os = "solana")]
struct PerpDeriskSnapshot {
    pre_eq_micro: i64,
    pre_req_micro: i64,
    pre_oi_lots: u64,
    pre_primary_base: i64,
    pre_maker_bases: [i64; MAX_TRAILING_MAKER_ACCOUNTS],
    pre_maker_eqs: [i64; MAX_TRAILING_MAKER_ACCOUNTS],
    pre_maker_order_counts: [u16; MAX_TRAILING_MAKER_ACCOUNTS],
}

#[cfg(target_os = "solana")]
struct PostTradeFreshnessCtx {
    now_ts_s: i64,
    clob_filled_lots: u64,
    total_filled_lots: u64,
    resting_posted_lots: u64,
    maker_auto_cancelled_lots: u64,
    stp_cancelled_lots: u64,
    taker_auth_mask: u16,
    allow_pure_derisk: bool,
    check_only_if_activity: bool,
}

#[cfg(target_os = "solana")]
#[inline(never)]
fn capture_perp_derisk_snapshot<'m>(
    global: &GlobalConfig,
    market: &'m MarketState,
    primary_margin: &MarginAccount,
    maker_guards: &MakerGuardList<'_>,
    extra_mkt_refs: &[&'m MarketState],
    now_ts_s: i64,
    eval_span_and_perp: bool,
) -> PerpDeriskSnapshot {
    let (pre_eq_micro, pre_req_micro) = if eval_span_and_perp {
        let (_, eq, req, _) = eval_span_health_with_primary(
            global,
            primary_margin,
            market,
            extra_mkt_refs,
            now_ts_s,
            false,
            false,
        )
        .unwrap_or((0, 0, 0, [0; 3]));
        (eq, req)
    } else {
        (0, 0)
    };
    let mut pre_maker_bases = [0i64; MAX_TRAILING_MAKER_ACCOUNTS];
    let mut pre_maker_eqs = [0i64; MAX_TRAILING_MAKER_ACCOUNTS];
    let mut pre_maker_order_counts = [0u16; MAX_TRAILING_MAKER_ACCOUNTS];
    let makers = maker_guards.as_slice();
    for (dst, m) in pre_maker_order_counts.iter_mut().zip(makers.iter()) {
        *dst = m.open_order_count;
    }
    let pre_primary_base = if eval_span_and_perp && market.instrument_kind == INSTRUMENT_LINEAR_PERP
    {
        for ((dst_b, dst_e), m) in pre_maker_bases
            .iter_mut()
            .zip(pre_maker_eqs.iter_mut())
            .zip(makers.iter())
        {
            *dst_b = perp_base_lots_for_market(m, market.market_id);
            *dst_e = perp_market_equity_micro(m, market, extra_mkt_refs);
        }
        perp_base_lots_for_market(primary_margin, market.market_id)
    } else {
        0
    };
    PerpDeriskSnapshot {
        pre_eq_micro,
        pre_req_micro,
        pre_oi_lots: market.open_interest_lots,
        pre_primary_base,
        pre_maker_bases,
        pre_maker_eqs,
        pre_maker_order_counts,
    }
}

#[cfg(target_os = "solana")]
#[inline(never)]
fn enforce_post_trade_oracle_freshness<'m>(
    global: &GlobalConfig,
    market: &'m MarketState,
    primary_margin: &MarginAccount,
    maker_guards: &MakerGuardList<'_>,
    extra_mkt_refs: &[&'m MarketState],
    snap: &PerpDeriskSnapshot,
    ctx: &PostTradeFreshnessCtx,
) -> ProgramResult {
    let makers = maker_guards.as_slice();
    let any_maker_cancelled = makers
        .iter()
        .zip(snap.pre_maker_order_counts.iter())
        .any(|(m, &pre_cnt)| m.open_order_count < pre_cnt);
    if ctx.check_only_if_activity
        && ctx.total_filled_lots == 0
        && ctx.resting_posted_lots == 0
        && !any_maker_cancelled
        && ctx.maker_auto_cancelled_lots == 0
    {
        return Ok(());
    }
    let (_, post_eq_micro, post_req_micro, _) = eval_span_health_with_primary(
        global,
        primary_margin,
        market,
        extra_mkt_refs,
        ctx.now_ts_s,
        false,
        false,
    )?;
    let mut any_perp_risk_inc = false;
    let mut strict_primary_perp_red = false;
    if market.instrument_kind == INSTRUMENT_LINEAR_PERP {
        let post_primary_base = perp_base_lots_for_market(primary_margin, market.market_id);
        strict_primary_perp_red =
            post_primary_base.unsigned_abs() < snap.pre_primary_base.unsigned_abs();
        if market.open_interest_lots > snap.pre_oi_lots
            || perp_risk_increased(snap.pre_primary_base, post_primary_base)
        {
            any_perp_risk_inc = true;
        } else {
            for ((m, &pre_b), &pre_eq) in makers
                .iter()
                .zip(snap.pre_maker_bases.iter())
                .zip(snap.pre_maker_eqs.iter())
            {
                let post_mb = perp_base_lots_for_market(m, market.market_id);
                let post_meq = perp_market_equity_micro(m, market, extra_mkt_refs);
                if perp_risk_increased(pre_b, post_mb) || post_meq < pre_eq {
                    any_perp_risk_inc = true;
                    break;
                }
            }
        }
    }
    let is_pure_perp_de_risk = market.instrument_kind == INSTRUMENT_LINEAR_PERP
        && ctx.allow_pure_derisk
        && strict_primary_perp_red
        && !any_perp_risk_inc
        && post_req_micro < snap.pre_req_micro
        && ctx.resting_posted_lots == 0
        && ctx.maker_auto_cancelled_lots == 0
        && ctx.stp_cancelled_lots == 0
        && post_eq_micro >= snap.pre_eq_micro;
    if !is_pure_perp_de_risk {
        let mut require_sol =
            primary_margin.sol_lamports > 0 || primary_margin.jitosol_lamports > 0;
        if !require_sol {
            for (idx, m) in makers.iter().enumerate() {
                let is_cosigned_taker =
                    idx < 15 && (ctx.taker_auth_mask & (1u16 << (idx + 1))) != 0;
                if (ctx.clob_filled_lots > 0
                    || any_maker_cancelled
                    || ctx.maker_auto_cancelled_lots > 0
                    || is_cosigned_taker)
                    && (m.sol_lamports > 0 || m.jitosol_lamports > 0)
                {
                    require_sol = true;
                    break;
                }
            }
        }
        verify_sbf_oracle_freshness_with_primary(
            global,
            ctx.now_ts_s,
            &[market],
            extra_mkt_refs,
            require_sol,
        )?;
    }
    Ok(())
}

/// Opcode `0x32`: `OpenTranchedCollar`
/// Accounts: `0: Trader[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4: TraderMargin[W]`, `5: JuniorTailVault[W]`, `6..K: MakerMargins[W] / ExtraMarketStates` (`[P0-4]`)
#[inline(never)]
fn process_open_tranched_collar(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [_, a1, _, _, _, a5, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let args: TranchedCollarArgs = decode_packed_svm(payload)?;
    let CoreMarketSlabMarginCtx {
        global,
        mut market,
        mut slab,
        margin: mut trader_margin,
    } = load_core_market_slab_margin(program_id, accounts)?;
    let mut tail_vault = load_account_mut::<LiquidityVault>(a5, program_id)?;
    verify_vault_pool_pda(
        a5,
        tail_vault.vault_kind,
        market.market_id,
        tail_vault.bump,
        program_id,
    )?;

    let mut maker_guards: MakerGuardList<'_> = GuardList::new();
    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    let _ = partition_trailing_makers_and_markets(
        trailing,
        program_id,
        &mut maker_guards,
        &mut extra_mkt_guards,
        TrailingPartitionMode::Standard {
            allow_cosigners: false,
            capture_sysvar: false,
        },
    )?;

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    // `[R4-P1-1]`: Enforce live SBF oracle freshness (`<= 300s`) on `0x32` across
    // `trader_margin`, all `maker_guards` accounts, and all active markets.
    #[cfg(target_os = "solana")]
    {
        let require_sol = trader_margin.sol_lamports > 0
            || trader_margin.jitosol_lamports > 0
            || maker_guards
                .as_slice()
                .iter()
                .any(|m| m.sol_lamports > 0 || m.jitosol_lamports > 0);
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market],
            extra_mkt_refs,
            require_sol,
        )?;
    }
    let pre_prot_fee = market.protocol_fee_micro_usdc();
    let mut debt_pairs = [(0u32, 0u32); MAX_TRAILING_MAKER_ACCOUNTS + 1];
    snapshot_maker_debts(&trader_margin, &maker_guards, &mut debt_pairs, false);
    {
        let mut m_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MAKER_ACCOUNTS];
        let maker_slice = build_maker_mut_slice(&mut maker_guards, &mut m_storage);
        let _ = open_tranched_collar_with_markets(
            &global,
            now_ts_s,
            &mut market,
            &mut slab,
            &mut trader_margin,
            &mut tail_vault,
            maker_slice,
            extra_mkt_refs,
            &args,
        )
        .map_err(to_program_error)?;
    }
    let fee_add_units = compute_fee_add_units(
        pre_prot_fee,
        market.protocol_fee_micro_usdc(),
        global.usdc_float_unit_micro(),
        market.is_micro_slab_pre_grad(),
    );
    finish_trailing_solvency(
        global,
        a1,
        program_id,
        &trader_margin,
        &maker_guards,
        &mut debt_pairs,
        fee_add_units,
    )
}

/// Opcode `0x40`: `ExecuteHybridTrade`
/// Accounts: `0: TakerOrDelegate[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4: TakerMargin[W]`, `5..K: MakerMargins[W] / ExtraMarketStates` (`[P0-4]`)
#[inline(never)]
fn process_execute_hybrid_trade(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [_, a1, _, _, _, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let args: HybridTradeArgs = decode_packed_svm(payload)?;
    let CoreMarketSlabMarginCtx {
        global,
        mut market,
        mut slab,
        margin: mut taker_margin,
    } = load_core_market_slab_margin(program_id, accounts)?;

    // Partition trailing accounts into up to 16 `MakerMargin[W]` accounts and up to 12 read-only `MarketState`s (`[P0-4]`).
    let mut maker_guards: MakerGuardList<'_> = GuardList::new();
    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    let _ = partition_trailing_makers_and_markets(
        trailing,
        program_id,
        &mut maker_guards,
        &mut extra_mkt_guards,
        TrailingPartitionMode::Standard {
            allow_cosigners: false,
            capture_sysvar: false,
        },
    )?;

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    #[cfg(target_os = "solana")]
    let derisk_snap = capture_perp_derisk_snapshot(
        &global,
        &market,
        &taker_margin,
        &maker_guards,
        extra_mkt_refs,
        now_ts_s,
        true,
    );
    let pre_prot_fee = market.protocol_fee_micro_usdc();
    let mut debt_pairs = [(0u32, 0u32); MAX_TRAILING_MAKER_ACCOUNTS + 1];
    snapshot_maker_debts(&taker_margin, &maker_guards, &mut debt_pairs, false);
    let summary = {
        let mut m_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MAKER_ACCOUNTS];
        let maker_slice = build_maker_mut_slice(&mut maker_guards, &mut m_storage);
        execute_hybrid_trade_with_markets(
            &global,
            now_ts_s,
            &mut market,
            &mut slab,
            &mut taker_margin,
            maker_slice,
            extra_mkt_refs,
            &args,
        )
        .map_err(to_program_error)?
    };

    // `[R3-P1-2]`, `[R4-P1-2]`, `[Obs-1]`: Enforce live SBF oracle freshness (`<= 300s`) on `0x40` trades
    // including zero-fill `maker_breached` auto-cancel paths (`any_maker_cancelled`), UNLESS it is a pure
    // equity-preserving LinearPerp de-risk for BOTH taker AND every matched maker.
    #[cfg(target_os = "solana")]
    enforce_post_trade_oracle_freshness(
        &global,
        &market,
        &taker_margin,
        &maker_guards,
        extra_mkt_refs,
        &derisk_snap,
        &PostTradeFreshnessCtx {
            now_ts_s,
            clob_filled_lots: summary.clob_filled_lots,
            total_filled_lots: summary.total_filled_lots,
            resting_posted_lots: summary.resting_posted_lots,
            maker_auto_cancelled_lots: summary.maker_auto_cancelled_lots,
            stp_cancelled_lots: summary.stp_cancelled_lots,
            taker_auth_mask: 1,
            allow_pure_derisk: true,
            check_only_if_activity: true,
        },
    )?;
    #[cfg(not(target_os = "solana"))]
    let _ = summary;

    let fee_add_units = compute_fee_add_units(
        pre_prot_fee,
        market.protocol_fee_micro_usdc(),
        global.usdc_float_unit_micro(),
        market.is_micro_slab_pre_grad(),
    );
    finish_trailing_solvency(
        global,
        a1,
        program_id,
        &taker_margin,
        &maker_guards,
        &mut debt_pairs,
        fee_add_units,
    )
}

/// Opcode `0x41`: `BatchUpdateMarket`
/// Accounts: `0: Submitter[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4: PrimaryMargin[W]`, `5..M: MakerMargins[W] / ExtraMarketStates` (`[P0-4]`)
#[inline(never)]
fn process_batch_update_market(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [_, a1, a2, _, _, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let CoreMarketSlabMarginCtx {
        global,
        mut market,
        mut slab,
        margin: mut primary_margin,
    } = load_core_market_slab_margin(program_id, accounts)?;

    let mut maker_guards: MakerGuardList<'_> = GuardList::new();
    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    let opt_sysvar_ix = partition_trailing_makers_and_markets(
        trailing,
        program_id,
        &mut maker_guards,
        &mut extra_mkt_guards,
        TrailingPartitionMode::Standard {
            allow_cosigners: true,
            capture_sysvar: true,
        },
    )?;

    // Parse exact `0x41` batch payload length & optionally verify TEE RPI + Cashback VRF (`Invention #3A/#3B`, `[P0-RPI-1]`)
    let parsed_hdr: BatchUpdateHeader = decode_packed_svm(payload)?;
    let base_len = core::mem::size_of::<BatchUpdateHeader>()
        .checked_add((parsed_hdr.n_cancels as usize) * core::mem::size_of::<CancelOrderArgs>())
        .and_then(|v| {
            v.checked_add((parsed_hdr.n_posts as usize) * core::mem::size_of::<PlaceMakerArgs>())
        })
        .and_then(|v| {
            v.checked_add((parsed_hdr.n_takes as usize) * core::mem::size_of::<HybridTradeArgs>())
        })
        .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
    let Some(batch_payload) = payload.get(..base_len) else {
        return Err(to_program_error(MeridianError::PayloadTooShort));
    };
    let opt_vrf_sig: Option<[u8; 64]> = if let Some(sysvar_acct) = opt_sysvar_ix {
        if payload.len() != base_len + 1 {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        let Some(&vrf_ix_idx) = payload.get(base_len) else {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        };
        let expected_slot = read_clock_slot(0);
        let expected_seq = slab.header.vrf_batch_seq();
        // `[P1-1]`: Hardened V2 VRF commits `sha256(batch_payload)`, accepts 0..=4 slot window,
        // and mixes M-of-5 TEE signatures so no single compromised TEE key can grind cashback!
        let (tee_pk, vrf_sig, _vrf_mask) = verify_tee_rpi_vrf_ed25519_v2(
            sysvar_acct,
            vrf_ix_idx,
            &global.tee_enclave_signers,
            global.tee_quorum_threshold,
            a2.key(),
            expected_slot,
            expected_seq,
            batch_payload,
        )?;
        // Require the TEE enclave key to ALSO be a top-level tx signer (defeats third-party CPI revert-grinding!)
        if !accounts.iter().any(|a| a.is_signer() && a.key() == &tee_pk) {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        // `[P0-RPI-1]`: Unconditionally advance single-use VRF nonce so same-slot replays always fail!
        slab.header.inc_vrf_batch_seq();
        Some(vrf_sig)
    } else {
        if payload.len() != base_len {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        None
    };

    // Build signature-verified `taker_auth_mask` for DFBA multi-trader clearing:
    // bit 0 = `primary_margin` (already verified via `accounts[0]`); bit `1 + i` = `maker_guards[i]`
    // iff `accounts[0]` OR any co-signer in `accounts` satisfies `verify_trader_or_delegate`!
    let mut taker_auth_mask: u16 = 1u16;
    for (idx, g) in maker_guards.as_slice().iter().enumerate().take(15) {
        if accounts
            .iter()
            .any(|a| a.is_signer() && verify_trader_or_delegate(a, g).is_ok())
        {
            taker_auth_mask |= 1u16 << (idx + 1);
        }
    }

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    let pre_prot_fee = market.protocol_fee_micro_usdc();
    let mut debt_pairs = [(0u32, 0u32); MAX_TRAILING_MAKER_ACCOUNTS + 1];
    snapshot_maker_debts(&primary_margin, &maker_guards, &mut debt_pairs, false);
    #[cfg(target_os = "solana")]
    let derisk_snap = capture_perp_derisk_snapshot(
        &global,
        &market,
        &primary_margin,
        &maker_guards,
        extra_mkt_refs,
        now_ts_s,
        parsed_hdr.n_posts > 0 || parsed_hdr.n_takes > 0,
    );
    let batch_summary = {
        let mut m_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MAKER_ACCOUNTS];
        let maker_slice = build_maker_mut_slice(&mut maker_guards, &mut m_storage);
        batch_update_market_with_markets_and_auth_and_vrf(
            &global,
            now_ts_s,
            &mut market,
            &mut slab,
            &mut primary_margin,
            maker_slice,
            extra_mkt_refs,
            batch_payload,
            taker_auth_mask,
            opt_vrf_sig.as_ref(),
        )
        .map_err(to_program_error)?
    };

    // `[R3-P1-2]`, `[R4-P1-2]`, `[R4-P2-1]`, `[G3-P1-2]`: Enforce live SBF oracle freshness (`<= 300s`)
    // on `0x41` batches (including `any_maker_cancelled` auto-cancel paths AND ALL authorized co-signer
    // `taker_slot >= 1` accounts even on pure `pm-AMM` fills where `clob_filled_lots == 0`!), UNLESS
    // it is a pure single-take equity-preserving LinearPerp de-risk for BOTH submitter AND every maker.
    #[cfg(target_os = "solana")]
    if parsed_hdr.n_posts > 0 || parsed_hdr.n_takes > 0 {
        enforce_post_trade_oracle_freshness(
            &global,
            &market,
            &primary_margin,
            &maker_guards,
            extra_mkt_refs,
            &derisk_snap,
            &PostTradeFreshnessCtx {
                now_ts_s,
                clob_filled_lots: batch_summary.clob_filled_lots,
                total_filled_lots: batch_summary.total_filled_lots,
                resting_posted_lots: batch_summary.resting_posted_lots,
                maker_auto_cancelled_lots: batch_summary.maker_auto_cancelled_lots,
                stp_cancelled_lots: batch_summary.stp_cancelled_lots,
                taker_auth_mask,
                allow_pure_derisk: parsed_hdr.n_takes == 1 && parsed_hdr.n_posts == 0,
                check_only_if_activity: false,
            },
        )?;
    }
    #[cfg(not(target_os = "solana"))]
    let _ = batch_summary;

    let fee_add_units = compute_fee_add_units(
        pre_prot_fee,
        market.protocol_fee_micro_usdc(),
        global.usdc_float_unit_micro(),
        market.is_micro_slab_pre_grad(),
    );
    finish_trailing_solvency(
        global,
        a1,
        program_id,
        &primary_margin,
        &maker_guards,
        &mut debt_pairs,
        fee_add_units,
    )
}

/// Opcode `0x42`: `DepositOrWithdrawMargin`
/// Accounts: `0: Owner[S]`, `1: GlobalConfig`, `2: MarginAccount[W]`,
///           `3: UserTokenOrLamport[W]`, `4: VaultTokenOrLamport[W]`,
///           `5: TokenProgram (SPL) / SystemProgram (SOL)`, optional trailing `MarketState`s (`[P0-4, P0-5]`)
#[inline(never)]
fn process_deposit_or_withdraw(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0_pre, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0_pre)?;

    let args: CollateralArgs = decode_packed_svm(payload)?;

    // `[P1-1]`: Disallow 3-account unbacked `0x42` deposits/withdrawals on ALL targets (`solana` SBF AND host/FFI)!
    // Every `0x42` deposit and withdrawal MUST supply real custody accounts (`accounts[0..5]` + program)
    // so unbacked `MarginAccount` balances can NEVER be minted!
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    #[cfg(target_os = "solana")]
    let need_a5 = !(args.asset_id == ASSET_SOL && args.is_deposit == 0);
    #[cfg(not(target_os = "solana"))]
    let need_a5 = args.asset_id != ASSET_SOL;

    let a5_opt = rest.first();
    if need_a5 && a5_opt.is_none() {
        return Err(ProgramError::NotEnoughAccountKeys);
    }

    let (opt_sys_prog, trailing_mkts): (Option<&AccountInfo>, &[AccountInfo]) =
        if args.asset_id == ASSET_SOL {
            match rest.split_first() {
                Some((a5, tail))
                    if a5.data_len() != MARKET_STATE_SIZE
                        && !crate::stage2_handlers::is_stage2_collateral_helper_account(
                            a5, program_id,
                        )? =>
                {
                    (Some(a5), tail)
                }
                _ => (None, rest),
            }
        } else {
            (None, rest.get(1..).unwrap_or(&[]))
        };

    let opt_subaccount = match payload.get(core::mem::size_of::<CollateralArgs>()..) {
        Some([b0, b1, ..]) => u16::from_le_bytes([*b0, *b1]),
        _ => 0u16,
    };

    #[cfg(target_os = "solana")]
    if args.is_deposit != 0 && !(a2.is_owned_by(program_id) && a2.data_len() == MARGIN_ACCOUNT_SIZE)
    {
        let sub_le = opt_subaccount.to_le_bytes();
        let _ = ensure_or_alloc_pda(
            a0,
            a2,
            accounts,
            program_id,
            &[SEED_MARGIN, a0.key(), sub_le.as_slice()],
            MARGIN_ACCOUNT_SIZE,
        )?;
    }

    let (global_bump, sol_vault_bump, pre_debt_cents, post_debt_cents) = {
        let global = load_verified_global_ref(a1, program_id)?;

        // Pre-validate custody accounts BEFORE mutating `MarginAccount` so direct host / FFI calls
        // never leave partial `MarginAccount` mutations if custody verification fails (`[P0-5]`).
        let sv_bump = if args.asset_id == ASSET_SOL {
            if a3.key() != a0.key() {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            verify_pda_find(a4.key(), &[SEED_SOL_VAULT], program_id)?
        } else {
            let expected_mint = match args.asset_id {
                ASSET_USDC => global.usdc_mint,
                ASSET_JITOSOL => global.jitosol_mint,
                _ => return Err(to_program_error(MeridianError::InvalidDiscriminator)),
            };
            let (vault_mint, vault_owner) = read_spl_token_mint_and_owner(a4)?;
            if read_spl_token_mint(a3)? != expected_mint || vault_mint != expected_mint {
                return Err(ProgramError::InvalidAccountData);
            }
            if &vault_owner != a1.key() {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            if args.asset_id == ASSET_USDC {
                // Strictly enforce `global.insurance_vault` (`[P0-5]` — prevent cross-vault `MarketUsdcVault` drain!)
                if a4.key() != &global.insurance_vault {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
            } else {
                let _ = verify_pda_find(a4.key(), &[SEED_JITOSOL_VAULT], program_id)?;
            }
            0u8
        };

        let mut margin = init_account_zero_copy::<MarginAccount>(a2, program_id)?;

        if margin.owner == [0u8; 32] {
            let sub_le = opt_subaccount.to_le_bytes();
            let bump = verify_pda_find(
                a2.key(),
                &[SEED_MARGIN, a0.key(), sub_le.as_slice()],
                program_id,
            )?;
            margin.owner = *a0.key();
            margin.subaccount_id = opt_subaccount;
            margin.bump = bump;
        }
        verify_strict_margin_owner(a0, &margin)?;
        verify_margin_pda(a2, &margin, program_id)?;
        ensure_margin_prefix(&mut margin, a2.key());
        let pre_debt = margin.realized_borrowed_usdc_cents();

        let fallback_ts = global.last_oracle_sync_ts_s.max(1_700_000_000);
        let ts = read_clock_unix_timestamp(fallback_ts);

        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        let coll_val_micro = if args.is_deposit == 0 && margin.has_active_collateral_ext() {
            crate::stage2_handlers::load_markets_with_collateral_ext(
                program_id,
                &global,
                ts,
                a2.key(),
                &mut margin,
                trailing_mkts,
                &mut extra_mkt_guards,
                true,
            )?
        } else {
            load_trailing_markets_ref(trailing_mkts, program_id, &mut extra_mkt_guards)?;
            0u64
        };
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);
        // `[R3-P1-2]`, `[R4-P2-2]`, `[P0-RPI-2]`: Enforce live SBF oracle freshness (`<= 300s`) on `0x42`
        // withdrawals ONLY when the account has open risk or negative-USDC debt (`has_risk_or_debt`).
        // Flat, debt-free accounts (`!has_risk_or_debt`, including those carrying an anomaly-profit
        // cooldown slot) bypass SBF oracle freshness so they can ALWAYS withdraw principal (and
        // fully warmed profit once `>= 600s` elapses) even during a `> 300s` Pyth outage!
        #[cfg(target_os = "solana")]
        if args.is_deposit == 0 {
            margin.sync_active_masks();
            let has_risk_or_debt = margin.active_perp_mask != 0
                || margin.active_outcome_mask != 0
                || margin.open_order_count > 0
                || margin.locked_order_usdc_micro > 0
                || margin.usdc_balance_micro < 0;
            if has_risk_or_debt {
                verify_sbf_oracle_freshness_with_primary(
                    &global,
                    ts,
                    &[],
                    extra_mkt_refs,
                    margin.sol_lamports > 0 || margin.jitosol_lamports > 0,
                )?;
            }
        }
        match deposit_or_withdraw_margin_with_markets(
            ts,
            &global,
            &mut margin,
            extra_mkt_refs,
            &args,
        ) {
            Ok(()) => {}
            Err(MeridianError::InsufficientMargin)
                if args.is_deposit == 0
                    && margin.has_active_collateral_ext()
                    && coll_val_micro > 0 =>
            {
                crate::stage2_handlers::try_withdraw_with_collateral_ext(
                    ts,
                    &global,
                    &mut margin,
                    extra_mkt_refs,
                    &args,
                    coll_val_micro,
                )?;
            }
            Err(e) => return Err(to_program_error(e)),
        }
        let post_debt = margin.realized_borrowed_usdc_cents();

        (global.bump, sv_bump, pre_debt, post_debt)
    };
    reconcile_global_solvency(
        a1,
        program_id,
        &[(pre_debt_cents, post_debt_cents)],
        0,
        0,
        true,
    )?;

    // Execute verified SPL Token or SystemProgram Lamport CPI when custody accounts are supplied (`[P0-5]`)
    if args.asset_id == ASSET_SOL {
        if args.is_deposit != 0 {
            deposit_sol_to_vault(a3, a4, opt_sys_prog, args.amount)?;
        } else {
            withdraw_sol_from_vault(
                a4,
                a3,
                opt_sys_prog,
                program_id,
                sol_vault_bump,
                args.amount,
            )?;
        }
    } else if let Some(a5) = a5_opt {
        if args.is_deposit != 0 {
            transfer_tokens_from_user(a3, a4, a0, a5, args.amount)?;
        } else {
            transfer_from_global_vault_signed(a4, a3, a1, a5, args.amount, global_bump)?;
        }
    }

    Ok(())
}

/// Opcode `0x43`: `RedeemResolvedOutcome`
/// Accounts: `0: AnyKeeperOrOwner[S]`, `1: MarketState[W]`, `2: MarginAccount[W]`,
///           optional `3..`: `JuniorTailVault[W]` and/or `GlobalConfig[W]` (disambiguated strictly by
///           8-byte discriminator `DISC_LIQUIDITY_VAULT` vs `DISC_GLOBAL_CONFIG`; writable `GlobalConfig`
///           is MANDATORY whenever `post_debt_cents != pre_debt_cents`, `[P1-1]`, `[G3.5-P1-3]`)
#[inline(never)]
fn process_redeem_resolved(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: RedeemArgs = decode_packed_svm(payload)?;
    let mut market = load_verified_market_mut(a1, program_id)?;
    let mut margin = load_verified_margin_mut(a2, program_id)?;

    // `[G3.5-P1-3]`: Both `GlobalConfig` and `LiquidityVault` are `512` bytes, so disambiguate
    // strictly by their 8-byte ASCII discriminator (`DISC_GLOBAL_CONFIG` vs `DISC_LIQUIDITY_VAULT`)!
    let mut opt_tail: Option<RefMut<LiquidityVault>> = None;
    let mut opt_global_info: Option<&AccountInfo> = None;
    for acct in trailing {
        if !acct.is_owned_by(program_id) {
            return Err(ProgramError::IncorrectProgramId);
        }
        let disc = peek_account_discriminator(acct)?;
        if disc == DISC_LIQUIDITY_VAULT && acct.data_len() == LIQUIDITY_VAULT_SIZE {
            if opt_tail.is_some() {
                return Err(ProgramError::InvalidArgument);
            }
            let tv = load_account_mut::<LiquidityVault>(acct, program_id)?;
            verify_vault_pool_pda(acct, tv.vault_kind, market.market_id, tv.bump, program_id)?;
            opt_tail = Some(tv);
        } else if disc == DISC_GLOBAL_CONFIG && acct.data_len() == GLOBAL_CONFIG_SIZE {
            if opt_global_info.is_some() {
                return Err(ProgramError::InvalidArgument);
            }
            let _g_ref = load_verified_global_ref(acct, program_id)?;
            opt_global_info = Some(acct);
        } else {
            return Err(ProgramError::InvalidAccountData);
        }
    }

    let pre_debt_cents = margin.realized_borrowed_usdc_cents();
    let _ = redeem_resolved_outcome(&mut market, &mut margin, opt_tail.as_deref_mut(), &args)
        .map_err(to_program_error)?;
    let post_debt_cents = margin.realized_borrowed_usdc_cents();
    reconcile_optional_global_solvency(
        opt_global_info,
        program_id,
        &[(pre_debt_cents, post_debt_cents)],
        false,
    )?;
    Ok(())
}

/// Opcode `0x24`: `LiquidateCollarStop` (`Kill-Shot #4`)
/// Accounts: `0: Keeper[S]`, `1: GlobalConfig`, `2: MarketState[W]`, `3: LiquidateeMargin[W]`,
///           `4: KeeperMargin[W]`, `5: JuniorTailVault[W]`, optional trailing `MarketState`s (`6..K`)
#[inline(never)]
fn process_liquidate_collar_stop(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, a5, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: LiquidateCollarStopArgs = decode_packed_svm(payload)?;
    let global = load_verified_global_ref(a1, program_id)?;
    let mut market = load_verified_market_mut(a2, program_id)?;
    if a3.key() == a4.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    let mut liquidatee = load_verified_margin_mut(a3, program_id)?;
    let mut keeper = load_verified_margin_signer_mut(a4, a0, program_id)?;
    let mut tail_vault = load_account_mut::<LiquidityVault>(a5, program_id)?;

    verify_vault_pool_pda(
        a5,
        tail_vault.vault_kind,
        market.market_id,
        tail_vault.bump,
        program_id,
    )?;

    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    load_trailing_markets_ref(trailing, program_id, &mut extra_mkt_guards)?;
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts = (market.last_lazer_ts_us / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    #[cfg(target_os = "solana")]
    {
        let require_sol = liquidatee.sol_lamports > 0
            || liquidatee.jitosol_lamports > 0
            || keeper.sol_lamports > 0
            || keeper.jitosol_lamports > 0;
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market],
            extra_mkt_refs,
            require_sol,
        )?;
    }

    let pre_ee_debt_cents = liquidatee.realized_borrowed_usdc_cents();
    let pre_k_debt_cents = keeper.realized_borrowed_usdc_cents();
    let _ = liquidate_collar_stop_with_markets(
        now_ts_s,
        &global,
        &mut market,
        &mut liquidatee,
        &mut keeper,
        &mut tail_vault,
        extra_mkt_refs,
        &args,
    )
    .map_err(to_program_error)?;
    let post_ee_debt_cents = liquidatee.realized_borrowed_usdc_cents();
    let post_k_debt_cents = keeper.realized_borrowed_usdc_cents();
    drop(global);
    reconcile_global_solvency(
        a1,
        program_id,
        &[
            (pre_ee_debt_cents, post_ee_debt_cents),
            (pre_k_debt_cents, post_k_debt_cents),
        ],
        0,
        0,
        true,
    )?;
    Ok(())
}

/// Opcode `0x44`: `SettleContingentPerp` (`Kill-Shot #1`)
/// Accounts: `0: AnyCaller[S]` (permissionless!), `1: CondMarketState[W]`, `2: EventMarketState`,
///           `3: TraderMargin[W]`, optional `4..`: `TargetPerpMarketState[W]` and/or `CondOrderbookSlab[W]`
#[inline(never)]
fn process_settle_contingent_perp(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: SettleContingentPerpArgs = decode_packed_svm(payload)?;
    let mut cond_market = load_verified_market_mut(a1, program_id)?;
    let event_market = load_verified_market_ref(a2, program_id)?;
    let mut trader = load_verified_margin_mut(a3, program_id)?;

    let mut opt_target_perp: Option<RefMut<MarketState>> = None;
    let mut opt_cond_slab: Option<RefMut<OrderbookSlab>> = None;
    let mut opt_global_info: Option<&AccountInfo> = None;
    for acct in trailing {
        if !acct.is_owned_by(program_id) {
            return Err(ProgramError::IncorrectProgramId);
        }
        let disc = peek_account_discriminator(acct)?;
        if disc == DISC_MARKET_STATE && acct.data_len() == MARKET_STATE_SIZE {
            if opt_target_perp.is_some() {
                return Err(ProgramError::InvalidArgument);
            }
            opt_target_perp = Some(load_verified_market_mut(acct, program_id)?);
        } else if disc == DISC_ORDERBOOK_SLAB && acct.data_len() == ORDERBOOK_SLAB_SIZE {
            if opt_cond_slab.is_some() {
                return Err(ProgramError::InvalidArgument);
            }
            opt_cond_slab = Some(load_verified_slab_mut(
                acct,
                Some(cond_market.market_id),
                program_id,
            )?);
        } else if disc == DISC_GLOBAL_CONFIG && acct.data_len() == GLOBAL_CONFIG_SIZE {
            if opt_global_info.is_some() {
                return Err(ProgramError::InvalidArgument);
            }
            let _g_ref = load_verified_global_ref(acct, program_id)?;
            opt_global_info = Some(acct);
        } else {
            return Err(ProgramError::InvalidAccountData);
        }
    }

    let pre_debt_cents = trader.realized_borrowed_usdc_cents();
    let fallback_ts = opt_target_perp
        .as_deref()
        .map(|tp| (tp.last_lazer_ts_us / 1_000_000) as i64)
        .filter(|&t| t > 0)
        .unwrap_or((cond_market.last_lazer_ts_us / 1_000_000) as i64);
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    let _ = settle_contingent_perp_with_markets_at(
        now_ts_s,
        &mut cond_market,
        &event_market,
        opt_target_perp.as_deref_mut(),
        opt_cond_slab.as_deref_mut(),
        &mut trader,
        &args,
    )
    .map_err(to_program_error)?;
    let post_debt_cents = trader.realized_borrowed_usdc_cents();
    // `[G3.5-P1-1]`: Mandate writable `GlobalConfig` whenever `post_debt_cents != pre_debt_cents`!
    reconcile_optional_global_solvency(
        opt_global_info,
        program_id,
        &[(pre_debt_cents, post_debt_cents)],
        false,
    )?;
    Ok(())
}

/// Opcode `0x45`: `ConvertNegRiskSimplex` (`Invention #2` — Exact Complete-Set Simplex-pm-AMM Rebalancer)
/// Accounts: `0: Keeper[S]`, `1: GlobalConfig[W when surplus/debt changes]`, `2: KeeperMargin[W]`,
///           `3..3+N: MarketState_0..MarketState_{N-1}[W]` (`N in 2..=8`, ordered `outcome_idx = 0..N-1`),
///           `3+N..: Optional ExtraMarkets[R]` (`[G5-P1-5]`, proving graduated micro-slab status).
#[inline(never)]
fn process_convert_neg_risk_simplex(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, _, _, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: ConvertNegRiskSimplexArgs = decode_packed_svm(payload)?;
    let n = args.n_outcomes as usize;
    if !(2..=8).contains(&n) {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    let rest = accounts.get(3..).unwrap_or(&[]);
    let (Some(mkt_accts), Some(trailing)) = (rest.get(..n), rest.get(n..)) else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let global = load_verified_global_ref(a1, program_id)?;
    let mut keeper = load_verified_margin_signer_mut(a2, a0, program_id)?;

    let mut mkt_guards: GuardList<RefMut<'_, MarketState>, 8> = GuardList::new();
    let mut pre_prot_fees = [0u64; 8];
    let mut fallback_ts = global.last_oracle_sync_ts_s.max(1_700_000_000);
    for (i, acct) in mkt_accts.iter().enumerate() {
        for prev in mkt_accts.get(..i).unwrap_or(&[]) {
            if prev.key() == acct.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
        }
        require_writable(acct)?;
        let m = load_verified_market_mut(acct, program_id)?;
        if let Some(pf_slot) = pre_prot_fees.get_mut(i) {
            *pf_slot = m.protocol_fee_micro_usdc();
        }
        let m_ts = (m.last_lazer_ts_us / 1_000_000) as i64;
        if m_ts > fallback_ts {
            fallback_ts = m_ts;
        }
        mkt_guards.push(m)?;
    }

    // `[G5-P1-5]`: Optional trailing read-only `MarketState` accounts (`accounts[3 + n..]`)
    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    if !trailing.is_empty() {
        for extra in trailing {
            for leg in mkt_accts {
                if extra.key() == leg.key() {
                    return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                }
            }
        }
        load_trailing_markets_ref(trailing, program_id, &mut extra_mkt_guards)?;
    }
    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let now_ts_s = read_clock_unix_timestamp(fallback_ts);
    let pre_keeper_debt = keeper.realized_borrowed_usdc_cents();
    {
        let mut mkt_storage: [core::mem::MaybeUninit<&mut MarketState>; 8] =
            [const { core::mem::MaybeUninit::uninit() }; 8];
        let slice = mkt_guards.as_mut_slice();
        let len = slice.len();
        for (dst, g) in mkt_storage.iter_mut().zip(slice.iter_mut()) {
            let ptr: *mut MarketState = &mut **g;
            dst.write(unsafe { &mut *ptr });
        }
        let mkt_slice = unsafe {
            core::slice::from_raw_parts_mut(
                mkt_storage.as_mut_ptr().cast::<&mut MarketState>(),
                len,
            )
        };
        let _ = convert_neg_risk_simplex_with_extra(
            &global,
            now_ts_s,
            mkt_slice,
            extra_mkt_refs,
            &mut keeper,
            &args,
        )
        .map_err(to_program_error)?;
    }

    let post_keeper_debt = keeper.realized_borrowed_usdc_cents();
    let mut float_add_cents: u32 = 0;
    let unit = global.usdc_float_unit_micro();
    for (g, &pre_pf) in mkt_guards.as_slice().iter().zip(pre_prot_fees.iter()) {
        // `[RT-P0-4]` V6.2: Skip `protocol_usdc_float_cents` credits for pre-grad permissionless Simplex legs!
        let delta_cents = compute_fee_add_units(
            pre_pf,
            g.protocol_fee_micro_usdc(),
            unit,
            g.is_micro_slab_pre_grad(),
        );
        float_add_cents = float_add_cents.saturating_add(delta_cents);
    }

    drop(global);
    reconcile_global_solvency(
        a1,
        program_id,
        &[(pre_keeper_debt, post_keeper_debt)],
        float_add_cents,
        0,
        true,
    )?;
    Ok(())
}

/// Opcode `0x46`: `AtomicPairFlow` (`Gate 5 Invention #6A`, `42 B` payload, Tier 4, `< 180k CUs`).
/// Accounts: `0: TakerOrDelegate[S]`, `1: GlobalConfig[W/R]`, `2: MarketA[W]`, `3: SlabA[W]`,
///           `4: MarketB[W]`, `5: SlabB[W]`, `6: TakerMargin[W]`,
///           `7..K: MakerMargins[W] (<=6) | ExtraMarkets[R] (<=4) | optional Mode-2 CounterpartySigner[S]`.
#[inline(never)]
fn process_atomic_pair_flow(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, a5, a6, trailing @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let exact_sz = core::mem::size_of::<AtomicPairFlowArgs>();
    if payload.len() < exact_sz {
        return Err(to_program_error(MeridianError::PayloadTooShort));
    }
    if payload.len() > exact_sz {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    let args: AtomicPairFlowArgs = decode_packed_svm(payload)?;

    // Strict anti-aliasing on fixed Market/Slab pairs (`DuplicateAccountAlias = 6001`)
    if a2.key() == a4.key() || a3.key() == a5.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }

    let global = load_verified_global_ref(a1, program_id)?;
    let mut market_a = load_verified_market_mut(a2, program_id)?;
    let mut market_b = load_verified_market_mut(a4, program_id)?;
    if market_a.market_id == market_b.market_id {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    let mut slab_a = load_verified_slab_mut(a3, Some(market_a.market_id), program_id)?;
    let mut slab_b = load_verified_slab_mut(a5, Some(market_b.market_id), program_id)?;
    let mut taker_margin = load_verified_margin_signer_mut(a6, a0, program_id)?;

    // Partition trailing `accounts[7..]` strictly by `(is_owned_by, data_len, discriminator)`
    let mut maker_guards: MakerGuardList<'_> = GuardList::new();
    let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
    let opt_cpty_signer = partition_trailing_makers_and_markets(
        trailing,
        program_id,
        &mut maker_guards,
        &mut extra_mkt_guards,
        TrailingPartitionMode::PairFlow {
            primary_markets: [
                (a2.key(), market_a.market_id),
                (a4.key(), market_b.market_id),
            ],
            taker_key: a6.key(),
            allow_cpty_signer: args.mode == PAIR_MODE_BILATERAL_FLOW_CROSS,
        },
    )?;

    if args.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
        let [cpty_margin] = maker_guards.as_slice() else {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        };
        let Some(cpty_signer) = opt_cpty_signer else {
            return Err(ProgramError::MissingRequiredSignature);
        };
        verify_trader_or_delegate(cpty_signer, cpty_margin)?;
    }

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts =
        ((market_a.last_lazer_ts_us.max(market_b.last_lazer_ts_us)) / 1_000_000) as i64;
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    // Unconditional SBF Oracle Freshness (`#[cfg(target_os = "solana")]`) before any mutation!
    #[cfg(target_os = "solana")]
    {
        let require_sol = taker_margin.sol_lamports > 0
            || taker_margin.jitosol_lamports > 0
            || maker_guards
                .as_slice()
                .iter()
                .any(|m| m.sol_lamports > 0 || m.jitosol_lamports > 0);
        verify_sbf_oracle_freshness_with_primary(
            &global,
            now_ts_s,
            &[&*market_a, &*market_b],
            extra_mkt_refs,
            require_sol,
        )?;
    }

    let pre_prot_a = market_a.protocol_fee_micro_usdc();
    let pre_prot_b = market_b.protocol_fee_micro_usdc();
    let mut debt_pairs = [(0u32, 0u32); MAX_PAIR_MAKER_ACCOUNTS + 1];
    snapshot_maker_debts(&taker_margin, &maker_guards, &mut debt_pairs, false);

    {
        let mut m_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MAKER_ACCOUNTS];
        let maker_slice = build_maker_mut_slice(&mut maker_guards, &mut m_storage);
        let _summary = execute_atomic_pair_flow(
            &global,
            now_ts_s,
            &mut market_a,
            &mut slab_a,
            &mut market_b,
            &mut slab_b,
            &mut taker_margin,
            maker_slice,
            extra_mkt_refs,
            &args,
        )
        .map_err(to_program_error)?;
    }

    // `X-1` Float Rule: sum per-market core fee deltas, strictly skipping any pre-graduation micro market!
    let unit = global.usdc_float_unit_micro();
    let core_delta_a = compute_fee_add_units(
        pre_prot_a,
        market_a.protocol_fee_micro_usdc(),
        unit,
        market_a.is_micro_slab_pre_grad(),
    );
    let core_delta_b = compute_fee_add_units(
        pre_prot_b,
        market_b.protocol_fee_micro_usdc(),
        unit,
        market_b.is_micro_slab_pre_grad(),
    );
    let float_add_cents = core_delta_a.saturating_add(core_delta_b);
    finish_trailing_solvency(
        global,
        a1,
        program_id,
        &taker_margin,
        &maker_guards,
        &mut debt_pairs,
        float_add_cents,
    )
}

#[inline(never)]
fn process_manage_micro_release_funding_child(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
) -> ProgramResult {
    let [_, _, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if a4.key() == a3.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    let child_mkt = load_verified_market_ref(a2, program_id)?;
    let child_slab = load_account_ref::<OrderbookSlab>(a3, program_id)?;
    verify_slab_pda(a3, child_mkt.market_id, child_slab.header.bump, program_id)?;
    if !child_mkt.is_micro_slab()
        || !child_mkt.is_funding_rate_ema_equation()
        || !child_mkt.is_micro_slab_wind_down()
        || child_mkt.open_interest_lots != 0
        || child_slab.header.active_order_count != 0
    {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    require_writable(a4)?;
    let mut src_slab =
        load_verified_slab_mut(a4, Some(child_mkt.funding_source_market_id()), program_id)?;
    if !src_slab.header.release_funding_child(child_mkt.market_id) {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    Ok(())
}

#[cfg(target_os = "solana")]
#[inline(never)]
fn verify_micro_slab_sbf_freshness(
    global: &GlobalConfig,
    market: &MarketState,
    primary: Option<&MarginAccount>,
    victim: Option<&MarginAccount>,
    extra_mkts: &[&MarketState],
    now_ts_s: i64,
    action: u8,
) -> ProgramResult {
    match action {
        meridian_core::payloads::MICRO_ACTION_GRADUATE => {
            verify_sbf_oracle_freshness_with_primary(global, now_ts_s, &[market], &[], false)?;
        }
        MICRO_ACTION_ISO_DELEVERAGE if !market.is_micro_slab_wind_down() => {
            let require_sol = primary.is_some_and(|m| m.sol_lamports > 0 || m.jitosol_lamports > 0)
                || victim.is_some_and(|m| m.sol_lamports > 0 || m.jitosol_lamports > 0);
            verify_sbf_oracle_freshness_with_primary(
                global,
                now_ts_s,
                &[market],
                extra_mkts,
                require_sol,
            )?;
        }
        meridian_core::payloads::MICRO_ACTION_TOPUP_BOND => {
            if let Some(cm) = primary {
                let has_risk = cm.active_perp_mask != 0
                    || cm.active_outcome_mask != 0
                    || (cm.account_flags & 0xF0) != 0;
                let has_sol = cm.sol_lamports > 0 || cm.jitosol_lamports > 0;
                if has_risk || has_sol {
                    let has_this_mkt = cm.perp_positions.iter().enumerate().any(|(i, p)| {
                        p.market_id == market.market_id
                            && (p.is_active != 0 || cm.is_perp_slot_anomaly_profit(i))
                    });
                    let primary_slice: &[&MarketState] = if has_this_mkt { &[market] } else { &[] };
                    verify_sbf_oracle_freshness_with_primary(
                        global,
                        now_ts_s,
                        primary_slice,
                        extra_mkts,
                        has_sol,
                    )?;
                }
            }
        }
        _ => {}
    }
    Ok(())
}

struct MicroTrailingAccounts<'a> {
    primary: Option<RefMut<'a, MarginAccount>>,
    victim: Option<RefMut<'a, MarginAccount>>,
    source_slab: Option<RefMut<'a, OrderbookSlab>>,
    anchor_mut: Option<RefMut<'a, MarketState>>,
    risk_ledger: Option<RefMut<'a, MarketRiskLedger>>,
    risk_ledger_verified_uninit: bool,
    extra_mkts: MarketGuardList<'a>,
    sysvar_ix: Option<&'a AccountInfo>,
    spl_vault: Option<&'a AccountInfo>,
    spl_prog: Option<&'a AccountInfo>,
    spl_prop_dest: Option<&'a AccountInfo>,
    spl_chal_dest: Option<&'a AccountInfo>,
}

struct SplVoidRefundMeta {
    prop_bond: u64,
    chal_bond: u64,
    proposer_pk: [u8; 32],
    challenger_pk: [u8; 32],
    mkt_id: u16,
    mkt_bump: u8,
    mkt_vbump: u8,
    global_bump: u8,
}

#[inline(never)]
fn try_capture_micro_void_spl<'a>(
    acct: &'a AccountInfo,
    market: &MarketState,
    usdc_mint_pk: &Pubkey,
    spl_void_needed: bool,
    spl_prop_bond: u64,
    spl_chal_bond: u64,
    out: &mut MicroTrailingAccounts<'a>,
) -> Result<bool, ProgramError> {
    if acct.key() == &SPL_TOKEN_PROGRAM_ID {
        out.spl_prog = Some(acct);
        return Ok(true);
    }
    if acct.key() == &market.usdc_vault {
        require_writable(acct)?;
        out.spl_vault = Some(acct);
        return Ok(true);
    }
    if spl_void_needed && acct.is_owned_by(&SPL_TOKEN_PROGRAM_ID) {
        let (tok_mint, tok_owner) = read_spl_token_mint_and_owner(acct)?;
        if &tok_mint != usdc_mint_pk {
            return Err(ProgramError::InvalidAccountData);
        }
        require_writable(acct)?;
        if spl_prop_bond > 0 && tok_owner == market.dcr_proposer && out.spl_prop_dest.is_none() {
            out.spl_prop_dest = Some(acct);
            return Ok(true);
        }
        if spl_chal_bond > 0 && tok_owner == market.dcr_challenger && out.spl_chal_dest.is_none() {
            out.spl_chal_dest = Some(acct);
            return Ok(true);
        }
    }
    Ok(false)
}

#[allow(clippy::too_many_arguments)]
#[inline(never)]
fn populate_micro_slab_trailing_accounts<'a>(
    program_id: &Pubkey,
    trailing: &'a [AccountInfo],
    mkt_key: &Pubkey,
    slab_key: &Pubkey,
    market: &MarketState,
    usdc_mint_pk: &Pubkey,
    action: u8,
    out: &mut MicroTrailingAccounts<'a>,
) -> ProgramResult {
    let spl_void_needed = action == MICRO_ACTION_EMERGENCY_VOID
        && market.bond_in_margin == BOND_CUSTODY_SPL_VAULT
        && (market.proposer_bond_micro_usdc > 0 || market.challenger_bond_micro_usdc > 0);
    let spl_prop_bond = if spl_void_needed {
        market.proposer_bond_micro_usdc
    } else {
        0
    };
    let spl_chal_bond = if spl_void_needed {
        market.challenger_bond_micro_usdc
    } else {
        0
    };
    let want_writable_anchor = action == MICRO_ACTION_EMERGENCY_VOID
        && market.is_simplex_market()
        && market.simplex_outcome_idx() > 0;
    let target_anchor_id = market.simplex_anchor_market_id();
    let mut primary_key = [0u8; 32];

    for acct in trailing {
        if !acct.is_owned_by(program_id) {
            if acct.key() == &SYSVAR_INSTRUCTIONS_ID {
                if out.sysvar_ix.is_some() {
                    return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                }
                out.sysvar_ix = Some(acct);
                continue;
            }
            if action == MICRO_ACTION_EMERGENCY_VOID
                && try_capture_micro_void_spl(
                    acct,
                    market,
                    usdc_mint_pk,
                    spl_void_needed,
                    spl_prop_bond,
                    spl_chal_bond,
                    out,
                )?
            {
                continue;
            }
            if action == MICRO_ACTION_RECLAIM_BOND
                && market.is_micro_slab_graduated()
                && acct.data_len() == 0
                && out.risk_ledger.is_none()
                && !out.risk_ledger_verified_uninit
            {
                let id_le = (market.market_id as u64).to_le_bytes();
                if verify_pda_find(
                    acct.key(),
                    &[SEED_MARKET_RISK_LEDGER, id_le.as_slice()],
                    program_id,
                )
                .is_ok()
                {
                    out.risk_ledger_verified_uninit = true;
                    continue;
                }
            }
            return Err(ProgramError::IncorrectProgramId);
        }
        let disc = peek_account_discriminator(acct)?;
        if acct.data_len() == MARKET_STATE_SIZE && disc == DISC_MARKET_STATE {
            let try_anchor = want_writable_anchor && out.anchor_mut.is_none() && acct.is_writable();
            if try_anchor && acct.key() == mkt_key {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            let m_ref = load_verified_market_ref(acct, program_id)?;
            if try_anchor && m_ref.market_id == target_anchor_id {
                drop(m_ref);
                out.anchor_mut = Some(load_account_mut::<MarketState>(acct, program_id)?);
                continue;
            }
            out.extra_mkts.push_capped(
                m_ref,
                MAX_TRAILING_MARKET_ACCOUNTS,
                to_program_error(MeridianError::InvalidLeverageParameters),
            )?;
        } else if acct.data_len() == ORDERBOOK_SLAB_SIZE && disc == DISC_ORDERBOOK_SLAB {
            if out.source_slab.is_some() || acct.key() == slab_key {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            require_writable(acct)?;
            out.source_slab = Some(load_verified_slab_mut(acct, None, program_id)?);
        } else if acct.data_len() == MARGIN_ACCOUNT_SIZE && disc == DISC_MARGIN_ACCOUNT {
            if out.primary.is_none() {
                let m = load_verified_margin_mut(acct, program_id)?;
                primary_key = *acct.key();
                out.primary = Some(m);
            } else if out.victim.is_none() {
                if acct.key() == &primary_key {
                    return Err(to_program_error(MeridianError::DuplicateAccountAlias));
                }
                let mut m = load_account_mut::<MarginAccount>(acct, program_id)
                    .map_err(|_| to_program_error(MeridianError::DuplicateAccountAlias))?;
                verify_margin_pda(acct, &m, program_id)?;
                ensure_margin_prefix(&mut m, acct.key());
                out.victim = Some(m);
            } else {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
        } else if acct.data_len() == MARKET_RISK_LEDGER_SIZE && disc == DISC_MARKET_RISK_LEDGER {
            if out.risk_ledger.is_some() || out.risk_ledger_verified_uninit {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            if action != MICRO_ACTION_GRADUATE && action != MICRO_ACTION_RECLAIM_BOND {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            let ledger = load_account_mut::<MarketRiskLedger>(acct, program_id)?;
            if ledger.market_id != (market.market_id as u64) {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            let id_le = (market.market_id as u64).to_le_bytes();
            if ledger.bump != 0 {
                let b = [ledger.bump];
                verify_pda_with_bump(
                    acct.key(),
                    &[SEED_MARKET_RISK_LEDGER, id_le.as_slice(), b.as_slice()],
                    program_id,
                )?;
            } else {
                let _ = verify_pda_find(
                    acct.key(),
                    &[SEED_MARKET_RISK_LEDGER, id_le.as_slice()],
                    program_id,
                )?;
            }
            out.risk_ledger = Some(ledger);
        } else {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
    }

    if spl_void_needed {
        let same_spl_owner =
            spl_prop_bond > 0 && spl_chal_bond > 0 && market.dcr_proposer == market.dcr_challenger;
        if out.spl_vault.is_none()
            || out.spl_prog.is_none()
            || (spl_prop_bond > 0 && out.spl_prop_dest.is_none())
            || (spl_chal_bond > 0 && !same_spl_owner && out.spl_chal_dest.is_none())
        {
            return Err(ProgramError::NotEnoughAccountKeys);
        }
    }
    Ok(())
}

#[inline(never)]
fn refund_micro_void_spl_bonds(
    global_acct: &AccountInfo,
    market_acct: &AccountInfo,
    spl_accts: [Option<&AccountInfo>; 4],
    meta: &SplVoidRefundMeta,
) -> ProgramResult {
    let [Some(vault_acct), Some(tok_prog), opt_prop_dest, opt_chal_dest] = spl_accts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let same_spl_owner =
        meta.prop_bond > 0 && meta.chal_bond > 0 && meta.proposer_pk == meta.challenger_pk;
    if meta.prop_bond > 0 {
        let Some(dest) = opt_prop_dest else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let amt = if same_spl_owner {
            meta.prop_bond.saturating_add(meta.chal_bond)
        } else {
            meta.prop_bond
        };
        transfer_from_market_or_global_vault_signed(
            vault_acct,
            dest,
            global_acct,
            market_acct,
            tok_prog,
            amt,
            meta.global_bump,
            meta.mkt_id,
            meta.mkt_bump,
            meta.mkt_vbump,
        )?;
    }
    if meta.chal_bond > 0 && !same_spl_owner {
        let Some(dest) = opt_chal_dest else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        transfer_from_market_or_global_vault_signed(
            vault_acct,
            dest,
            global_acct,
            market_acct,
            tok_prog,
            meta.chal_bond,
            meta.global_bump,
            meta.mkt_id,
            meta.mkt_bump,
            meta.mkt_vbump,
        )?;
    }
    Ok(())
}

/// Opcode `0x47`: `ManageMicroSlab` (`Gate 5 Invention #7`, `16 B` payload, Actions `0..=6`).
/// Accounts: `0: Signer[S]`, `1: GlobalConfig[W/R]`, `2: MarketState[W]`, `3: OrderbookSlab[W]`,
///           `4..: optional PrimaryMargin[W] | optional VictimMargin[W] (Action 5) | optional ExtraMarkets[R]`.
#[inline(never)]
fn process_manage_micro_slab(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, trailing_accts @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a0)?;

    let args: ManageMicroSlabArgs = decode_packed_svm(payload)?;
    if payload.len() != core::mem::size_of::<ManageMicroSlabArgs>() {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }

    let global = load_verified_global_ref(a1, program_id)?;

    // V6.2 (`RT-P0-7`): Fast-path permissionless `Action 8 (RELEASE_FUNDING_CHILD)` allowing
    // `[2] ChildMarket[R]`, `[3] ChildSlab[R]`, `[4] SourceSlab[W]` without requiring write locks on child!
    if args.action == MICRO_ACTION_RELEASE_FUNDING_CHILD {
        return process_manage_micro_release_funding_child(program_id, accounts);
    }

    // Support standalone 1-tx `CompactBinarySlab` (`9,264 B`) for `0x47` Actions 1, 2, 7 (`[BUG-23]`)!
    let is_compact_slab = a3.data_len() == COMPACT_SLAB_SIZE;
    let mut market = load_verified_market_mut(a2, program_id)?;
    if market.orderbook_slab != *a3.key() {
        return Err(to_program_error(MeridianError::InvalidDiscriminator));
    }

    let mut opt_orderbook_slab: Option<RefMut<OrderbookSlab>> = None;
    let mut opt_compact_slab: Option<RefMut<CompactBinarySlab>> = None;
    if is_compact_slab {
        let cs = load_account_mut::<CompactBinarySlab>(a3, program_id)?;
        if cs.header.market_id != market.market_id || cs.is_hyper_promoted() {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        }
        let id_le = market.market_id.to_le_bytes();
        let sb = [cs.header.bump];
        verify_pda_with_bump(
            a3.key(),
            &[SEED_COMPACT_SLAB, id_le.as_slice(), sb.as_slice()],
            program_id,
        )?;
        opt_compact_slab = Some(cs);
    } else {
        opt_orderbook_slab = Some(load_verified_slab_mut(
            a3,
            Some(market.market_id),
            program_id,
        )?);
    }

    // Capture pre-void SPL-custodied DCR bond metadata so `0x47:7 EMERGENCY_VOID` executes real SPL
    // refund CPIs (never silently zeroing/trapping SPL proposer or challenger bonds!) (`[BUG-16]`).
    let spl_void_needed = args.action == MICRO_ACTION_EMERGENCY_VOID
        && market.bond_in_margin == BOND_CUSTODY_SPL_VAULT
        && (market.proposer_bond_micro_usdc > 0 || market.challenger_bond_micro_usdc > 0);
    let spl_meta = SplVoidRefundMeta {
        prop_bond: if spl_void_needed {
            market.proposer_bond_micro_usdc
        } else {
            0
        },
        chal_bond: if spl_void_needed {
            market.challenger_bond_micro_usdc
        } else {
            0
        },
        proposer_pk: market.dcr_proposer,
        challenger_pk: market.dcr_challenger,
        mkt_id: market.market_id,
        mkt_bump: market.bump,
        mkt_vbump: market.vault_bump,
        global_bump: global.bump,
    };

    let mut trailing = MicroTrailingAccounts {
        primary: None,
        victim: None,
        source_slab: None,
        anchor_mut: None,
        risk_ledger: None,
        risk_ledger_verified_uninit: false,
        extra_mkts: GuardList::new(),
        sysvar_ix: None,
        spl_vault: None,
        spl_prog: None,
        spl_prop_dest: None,
        spl_chal_dest: None,
    };
    populate_micro_slab_trailing_accounts(
        program_id,
        trailing_accts,
        a2.key(),
        a3.key(),
        &market,
        &global.usdc_mint,
        args.action,
        &mut trailing,
    )?;
    let MicroTrailingAccounts {
        primary: mut primary_guard,
        victim: mut victim_guard,
        source_slab: mut source_slab_guard,
        anchor_mut: mut anchor_mut_guard,
        risk_ledger: mut risk_ledger_guard,
        risk_ledger_verified_uninit,
        extra_mkts: extra_mkt_guards,
        sysvar_ix,
        spl_vault,
        spl_prog,
        spl_prop_dest,
        spl_chal_dest,
    } = trailing;

    // `[S2A-P0-6]`: On SBF (`target_os = "solana"`) and `mainnet-strict`, require the canonical
    // `MarketRiskLedger` PDA on graduated `0x47:2 MICRO_ACTION_RECLAIM_BOND` (initialized writable
    // -> atomic zeroing of `grad_active_bond_micro`, or verified uninitialized 0-byte canonical PDA).
    #[cfg(any(target_os = "solana", feature = "mainnet-strict"))]
    if args.action == MICRO_ACTION_RECLAIM_BOND
        && market.is_micro_slab_graduated()
        && risk_ledger_guard.is_none()
        && !risk_ledger_verified_uninit
    {
        return Err(ProgramError::NotEnoughAccountKeys);
    }
    let _ = risk_ledger_verified_uninit;

    let mut em_storage = [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
    let extra_mkt_refs = build_extra_mkt_slice(&extra_mkt_guards, &mut em_storage);

    let fallback_ts =
        ((market.last_lazer_ts_us / 1_000_000) as i64).max(global.last_oracle_sync_ts_s);
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    // Unconditionally require a cryptographically verified TEE quorum `N_eff` attestation
    // on `0x47:0 MICRO_ACTION_GRADUATE` across all builds (eliminating self-reporting bypasses).
    if args.action == MICRO_ACTION_GRADUATE {
        let sysvar_acct =
            sysvar_ix.ok_or_else(|| to_program_error(MeridianError::InvalidEd25519Attestation))?;
        let as_of_ts_s = i64::try_from(args.amount_micro_usdc)
            .map_err(|_| to_program_error(MeridianError::InvalidEd25519Attestation))?;
        let _ = verify_grad_neff_ed25519(
            sysvar_acct,
            args.grad_ed25519_ix_idx(),
            &global.tee_enclave_signers,
            global.tee_quorum_threshold.max(3),
            a2.key(),
            market.market_id,
            args.grad_n_eff_e2(),
            as_of_ts_s,
            now_ts_s,
        )?;
    }

    // `[G5-P1-2]`: Enforce live SBF oracle freshness on `0x47` Action 0 (`GRADUATE`),
    // live Action 5 (`ISO_DELEVERAGE`, `!wind_down`), and active-risk Action 6 (`TOPUP_BOND`).
    #[cfg(target_os = "solana")]
    verify_micro_slab_sbf_freshness(
        &global,
        &market,
        primary_guard.as_deref(),
        victim_guard.as_deref(),
        extra_mkt_refs,
        now_ts_s,
        args.action,
    )?;

    let pre_p_debt = primary_guard
        .as_deref()
        .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
    let pre_v_debt = victim_guard
        .as_deref()
        .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
    let pre_prot_fee = market.protocol_fee_micro_usdc();
    let was_pre_grad = market.is_micro_slab_pre_grad();
    let opt_anchor_ref = extra_mkt_refs.first().copied();

    if let Some(ref mut compact_slab) = opt_compact_slab {
        let _res = manage_compact_micro_slab(
            now_ts_s,
            &mut market,
            compact_slab,
            a0.key(),
            primary_guard.as_deref_mut(),
            victim_guard.as_deref_mut(),
            &args,
        )
        .map_err(to_program_error)?;
    } else if let Some(ref mut slab) = opt_orderbook_slab {
        let _res = manage_micro_slab_v7(
            now_ts_s,
            &global,
            &mut market,
            slab,
            a0.key(),
            primary_guard.as_deref_mut(),
            victim_guard.as_deref_mut(),
            extra_mkt_refs,
            anchor_mut_guard.as_deref_mut(),
            opt_anchor_ref,
            source_slab_guard.as_deref_mut(),
            &args,
        )
        .map_err(to_program_error)?;
    }

    // Phase 1 Stage 2A (`Blueprint §3.2 #3`): Atomically sync optional trailing `MarketRiskLedger` PDA
    // on `0x47:0` Graduation and `0x47:2` Day-31+ Bond Reclaim so `R_eff` reflects live locked bond immediately!
    if let Some(ref mut ledger) = risk_ledger_guard {
        match args.action {
            MICRO_ACTION_GRADUATE => {
                if let Some(ref slab) = opt_orderbook_slab {
                    ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
                    ledger.grad_net_burned_fees_micro = slab.header.micro_cum_real_fees_micro();
                    ledger.grad_active_bond_micro = slab.header.micro_bond_micro_usdc();
                    ledger.d_eff_micro = market.d_eff_micro_usdc;
                }
            }
            MICRO_ACTION_RECLAIM_BOND => {
                ledger.grad_active_bond_micro = 0;
                ledger.d_eff_micro = market.d_eff_micro_usdc;
            }
            _ => {}
        }
    }

    let post_p_debt = primary_guard
        .as_deref()
        .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
    let post_v_debt = victim_guard
        .as_deref()
        .map_or(0u32, |m| m.realized_borrowed_usdc_cents());
    let post_prot_fee = market.protocol_fee_micro_usdc();
    let now_pre_grad = market.is_micro_slab_pre_grad();
    // `[NEW-P0-2]`: Exact 1-to-1 telescoping `protocol_usdc_float` accounting across pre-grad,
    // graduation (`0x47:0`), and post-grad/core transitions!
    let float_unit = global.usdc_float_unit_micro();
    let float_add_units = if now_pre_grad {
        0u32
    } else if was_pre_grad {
        // Transition `pre_grad -> graduated`: credit full accumulated pre-grad protocol fees!
        (post_prot_fee / float_unit).min(u32::MAX as u64) as u32
    } else {
        compute_fee_add_units(pre_prot_fee, post_prot_fee, float_unit, false)
    };

    let enforce_cap = !matches!(
        args.action,
        MICRO_ACTION_SETTLE_ISOLATED_PNL | MICRO_ACTION_ISO_DELEVERAGE
    );
    drop(opt_orderbook_slab);
    drop(opt_compact_slab);
    drop(source_slab_guard);
    drop(anchor_mut_guard);
    drop(risk_ledger_guard);
    drop(primary_guard);
    drop(victim_guard);
    drop(extra_mkt_guards);
    drop(market);
    drop(global);

    // Execute SPL refund CPIs for any `BOND_CUSTODY_SPL_VAULT` proposer/challenger bonds voided above!
    if spl_void_needed {
        refund_micro_void_spl_bonds(
            a1,
            a2,
            [spl_vault, spl_prog, spl_prop_dest, spl_chal_dest],
            &spl_meta,
        )?;
    }

    reconcile_global_solvency(
        a1,
        program_id,
        &[(pre_p_debt, post_p_debt), (pre_v_debt, post_v_debt)],
        float_add_units,
        0,
        enforce_cap,
    )?;
    Ok(())
}
