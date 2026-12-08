//! Stage 2 R3.1 Zero-ABI-Break Companion PDA Handlers (`0x0A`, `0x0B`, `0x0C`, `0x15`, `0x25`,
//! `0x35`, `0x4B`, `0x4C`, plus `0x09` targets `6..=8`) and `CollateralExt` Anti-Omission Guards.
//!
//! All handlers and helpers are marked `#[inline(never)]`, construct `1,024 B` PDAs solely via
//! zero-copy `init_account_zero_copy`, avoid `u128`/`i128` `/` or `%`, and maintain CPI depth `<= 3`.

use meridian_core::{
    error::MeridianError,
    payloads::{CollateralArgs, ASSET_JITOSOL, ASSET_SOL, ASSET_USDC},
    stage2_clearing::{
        apply_tranche_deposit, apply_tranche_withdraw_settlement, check_senior_basis_covenant,
        check_senior_to_mlp_covenant, compute_4tranche_yield_split,
        compute_capped_hourly_fee_credit_micro,
        compute_structured_collateral_ext_gross_and_net_micro,
        compute_tranche_collateral_ext_gross_and_net_micro,
        compute_tranche_withdraw_quote_and_haircut, eval_option_series_mark,
        execute_bad_debt_waterfall_6step, init_tranche_vault_defaults,
        min_collateral_haircut_floor_bps, route_tranche_yield, settle_senior_basis_shock,
        sync_collateral_ext_flags, update_senior_basis_ema_and_tbill_switch, ANOMALY_WINDOW_SEC,
        BLUE_CHIP_DEFF_THRESHOLD_MICRO, BPS_SCALE_U128, DUST_SWEEP_SHARES,
    },
    stage2_payloads::{
        COLL_EXT_SUBOP_PLEDGE, COLL_EXT_SUBOP_REFRESH_VALUATION,
        COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION, COLL_EXT_SUBOP_UNPLEDGE,
        OPTION_MARK_EXPIRE_AND_FREEZE, OPTION_MARK_UPDATE_SVI, OPTION_TRADE_SUBOP_CLOSE_CPI,
        OPTION_TRADE_SUBOP_OPEN_CPI, OPTION_TRADE_SUBOP_SETTLE_SERIES, RISK_SUBOP_INIT_CLUSTER,
        RISK_SUBOP_INIT_LEDGER, RISK_SUBOP_SYNC_GRADUATION, TRANCHE_ADMIN_SET_TVL_CAP,
        TRANCHE_SUBOP_DEPOSIT, TRANCHE_SUBOP_EXECUTE_WITHDRAW, TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
        TRANCHE_SUBOP_PRUNE_STALE_OR_DUST, TRANCHE_SUBOP_REQUEST_WITHDRAW,
        TRANCHE_SUBOP_ROTATE_EPOCH_MINT, TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
        WATERFALL_SUBOP_ABSORB_BAD_DEBT, WATERFALL_SUBOP_ROUTE_YIELD,
        WATERFALL_SUBOP_SETTLE_SENIOR_BASIS, WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
    },
    stage2_state::{
        read_structured_series_collateral_view, AlignedU128, CollateralExt,
        CorrelationClusterState, MarketRiskLedger, OptionSeriesState, TrancheVaultState,
        WithdrawNoticeTicket, CLUSTER_FLAG_ANOMALY_HALT, CLUSTER_FLAG_FROZEN,
        COLLATERAL_FLAG_ACTIVE_PLEDGE, COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
        COLLATERAL_SOURCE_TRANCHE_VAULT_SPL, DISC_STRUCTURED_NOTE_SERIES,
        LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED, MARKET_TIER_BLUE_CHIP, MARKET_TIER_GRADUATED_CAP,
        MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, OPTION_FLAG_CPI_ENABLED, OPTION_FLAG_SETTLE_FROZEN,
        OPTION_STATUS_ACTIVE, OPTION_STATUS_EXPIRED_MARKED, OPTION_STATUS_INIT,
        OPTION_STATUS_SETTLED, OPTION_STYLE_BARRIER_DI_PUT, STRUCTURED_NOTE_SERIES_SIZE,
        TICKET_STATUS_PENDING, TRANCHE_MLP, TRANCHE_MTAIL, TRANCHE_MUSD_SENIOR, TRANCHE_SITG,
    },
    state::{
        GlobalConfig, MarginAccount, MarketState, OrderbookSlab, INSTRUMENT_LINEAR_PERP,
        MARKET_STATUS_ACTIVE, MICRO_FLAG_BOND_RECLAIMED, MICRO_FLAG_BOND_SLASHED,
        MICRO_GRAD_CKPT_MAX_DT_S, MICRO_GRAD_MIN_REAL_FEES_MICRO, PAUSE_FLAG_NEW_ORDERS,
        PAUSE_FLAG_WITHDRAWALS,
    },
    CLOSE_TARGET_COLLATERAL_EXT, CLOSE_TARGET_OPTION_SERIES, CLOSE_TARGET_WITHDRAW_TICKET,
    COLLATERAL_EXT_SIZE, CORRELATION_CLUSTER_SIZE, DISC_COLLATERAL_EXT, DISC_MARKET_STATE,
    DISC_ORDERBOOK_SLAB, DISC_TRANCHE_VAULT, MARGIN_ACCOUNT_SIZE, MARKET_RISK_LEDGER_SIZE,
    MARKET_STATE_SIZE, OPTION_SERIES_SIZE, ORDERBOOK_SLAB_SIZE, SEED_COLLATERAL_EXT,
    SEED_COLLATERAL_VAULT, SEED_CORRELATION_CLUSTER, SEED_MARKET_RISK_LEDGER, SEED_OPTION_SERIES,
    SEED_TRANCHE_QUEUE_ESCROW, SEED_TRANCHE_RECEIPT_MINT, SEED_TRANCHE_TOKEN_VAULT,
    SEED_TRANCHE_VAULT, SEED_WITHDRAW_TICKET, TRANCHE_VAULT_SIZE, WITHDRAW_TICKET_SIZE,
};
use meridian_math::{
    compute_account_health_bps, div_u256_by_u128, mul_u128_wide, AlignedI128, ONE_Q64,
};
use pinocchio::{
    account_info::AccountInfo, instruction::Seed, program_error::ProgramError, pubkey::Pubkey,
    ProgramResult,
};

use crate::{
    cpi::{
        burn_tokens_pda_signed, close_pda_account, ensure_spl_account3_pda_initialized,
        ensure_spl_mint_pda_initialized, find_account_by_key, mint_tokens_pda_signed,
        read_spl_mint_info, read_token_balance, transfer_from_global_vault_signed,
        transfer_tokens_from_user, transfer_tokens_pda_signed, verify_token_program,
        SPL_TOKEN_ACCOUNT_LEN, SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID,
    },
    ed25519::{extract_ed25519_ix_data, verify_pyth_lazer_batch_ed25519, SYSVAR_INSTRUCTIONS_ID},
    loader::{
        decode_packed_svm, init_account_zero_copy, load_account_mut, load_account_ref,
        load_verified_global_mut, load_verified_global_ref, load_verified_margin_mut,
        load_verified_market_mut, load_verified_market_ref, read_clock_unix_timestamp,
        read_spl_token_mint,
        read_spl_token_mint_and_owner, require_signer, require_writable, to_program_error,
        verify_pda_find, verify_pda_with_bump, verify_slab_pda, verify_strict_margin_owner,
        verify_trader_or_delegate,
    },
    processor::{
        alloc_pda_with_bump, peek_account_discriminator, reconcile_global_solvency_per_account,
        GuardList, MarketGuardList, MAX_TRAILING_MARKET_ACCOUNTS,
    },
};

// ============================================================================
// SBF-SAFE 128-BIT HELPERS & PDA / CPI SIGNER VERIFIERS
// ============================================================================

#[inline(never)]
fn mul_div_u128_floor_svm(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = mul_u128_wide(a, b);
    let (q, _) = div_u256_by_u128(hi, lo, den);
    q
}

#[inline(never)]
fn mul_div_u128_ceil_svm(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = mul_u128_wide(a, b);
    let (q, has_rem) = div_u256_by_u128(hi, lo, den);
    if has_rem {
        q.saturating_add(1)
    } else {
        q
    }
}

#[inline(never)]
fn verify_pda_canonical_or_bump(
    acct: &AccountInfo,
    seeds: &[&[u8]],
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    if bump != 0 {
        let b = [bump];
        let s0 = seeds.first().copied().unwrap_or(&[]);
        let s1 = seeds.get(1).copied().unwrap_or(&[]);
        let s2 = seeds.get(2).copied().unwrap_or(&[]);
        let s3 = seeds.get(3).copied().unwrap_or(&[]);
        let ok = match seeds.len() {
            1 => verify_pda_with_bump(acct.key(), &[s0, b.as_slice()], program_id).is_ok(),
            2 => verify_pda_with_bump(acct.key(), &[s0, s1, b.as_slice()], program_id).is_ok(),
            3 => verify_pda_with_bump(acct.key(), &[s0, s1, s2, b.as_slice()], program_id).is_ok(),
            4 => verify_pda_with_bump(acct.key(), &[s0, s1, s2, s3, b.as_slice()], program_id)
                .is_ok(),
            _ => false,
        };
        if ok {
            return Ok(bump);
        }
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    verify_pda_find(acct.key(), seeds, program_id)
}

#[inline(never)]
fn verify_authorized_cpi_or_admin(
    caller: &AccountInfo,
    admin_authority: &[u8; 32],
    cpi_program: &[u8; 32],
    cpi_authority: &[u8; 32],
    allow_admin: bool,
) -> Result<(), ProgramError> {
    require_signer(caller)?;
    if allow_admin && caller.key() == admin_authority {
        return Ok(());
    }
    if *cpi_program != [0u8; 32] && *cpi_authority != [0u8; 32] && caller.key() == cpi_authority {
        return Ok(());
    }
    Err(to_program_error(MeridianError::UnauthorizedCaller))
}

#[inline(never)]
fn verify_tranche_vault_pda(
    acct: &AccountInfo,
    tranche_kind: u8,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let kb = [tranche_kind];
    verify_pda_canonical_or_bump(acct, &[SEED_TRANCHE_VAULT, kb.as_slice()], bump, program_id)
}

#[inline(never)]
fn verify_tranche_queue_escrow_pda(
    acct: &AccountInfo,
    vault: &TrancheVaultState,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    if vault.queue_escrow_ata != [0u8; 32] && acct.key() != &vault.queue_escrow_ata {
        return Err(to_program_error(MeridianError::CollateralMintMismatch));
    }
    let kb = [vault.tranche_kind];
    if vault.active_mint_epoch == 0 {
        verify_pda_canonical_or_bump(
            acct,
            &[SEED_TRANCHE_QUEUE_ESCROW, kb.as_slice()],
            vault.queue_escrow_bump,
            program_id,
        )
    } else {
        let ep_le = vault.active_mint_epoch.to_le_bytes();
        verify_pda_canonical_or_bump(
            acct,
            &[SEED_TRANCHE_QUEUE_ESCROW, kb.as_slice(), ep_le.as_slice()],
            vault.queue_escrow_bump,
            program_id,
        )
    }
}

#[inline(never)]
fn verify_option_series_pda(
    acct: &AccountInfo,
    series_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = series_id.to_le_bytes();
    verify_pda_canonical_or_bump(
        acct,
        &[SEED_OPTION_SERIES, id_le.as_slice()],
        bump,
        program_id,
    )
}

#[inline(never)]
fn verify_market_risk_ledger_pda(
    acct: &AccountInfo,
    market_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = market_id.to_le_bytes();
    verify_pda_canonical_or_bump(
        acct,
        &[SEED_MARKET_RISK_LEDGER, id_le.as_slice()],
        bump,
        program_id,
    )
}

#[inline(never)]
fn verify_correlation_cluster_pda(
    acct: &AccountInfo,
    cluster_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = cluster_id.to_le_bytes();
    verify_pda_canonical_or_bump(
        acct,
        &[SEED_CORRELATION_CLUSTER, id_le.as_slice()],
        bump,
        program_id,
    )
}

#[inline(never)]
fn verify_collateral_ext_pda(
    acct: &AccountInfo,
    margin_key: &Pubkey,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    verify_pda_canonical_or_bump(
        acct,
        &[SEED_COLLATERAL_EXT, margin_key.as_slice()],
        bump,
        program_id,
    )
}

#[inline(never)]
fn verify_collateral_vault_pda(
    acct: &AccountInfo,
    receipt_mint: &Pubkey,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    verify_pda_canonical_or_bump(
        acct,
        &[SEED_COLLATERAL_VAULT, receipt_mint.as_slice()],
        bump,
        program_id,
    )
}

#[inline(never)]
fn verify_withdraw_ticket_pda(
    acct: &AccountInfo,
    vault_key: &Pubkey,
    owner: &Pubkey,
    ticket_id: u64,
    bump: u8,
    program_id: &Pubkey,
) -> Result<u8, ProgramError> {
    let id_le = ticket_id.to_le_bytes();
    verify_pda_canonical_or_bump(
        acct,
        &[
            SEED_WITHDRAW_TICKET,
            vault_key.as_slice(),
            owner.as_slice(),
            id_le.as_slice(),
        ],
        bump,
        program_id,
    )
}

// ============================================================================
// COLLATERAL EXT ANTI-OMISSION HELPERS (`0x20` & `0x42`)
// ============================================================================

/// Returns `true` iff `acct` is a Stage 2 collateral companion account (`CollateralExt`,
/// `TrancheVaultState`, or external `StructuredNoteSeries`) rather than a `MarketState`.
#[inline(never)]
pub fn is_stage2_collateral_helper_account(
    acct: &AccountInfo,
    program_id: &Pubkey,
) -> Result<bool, ProgramError> {
    if acct.is_owned_by(program_id) {
        if acct.data_len() == COLLATERAL_EXT_SIZE {
            return Ok(peek_account_discriminator(acct)? == DISC_COLLATERAL_EXT);
        }
        if acct.data_len() == TRANCHE_VAULT_SIZE {
            return Ok(peek_account_discriminator(acct)? == DISC_TRANCHE_VAULT);
        }
        return Ok(false);
    }
    if acct.is_owned_by(&MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES)
        && acct.data_len() == STRUCTURED_NOTE_SERIES_SIZE
    {
        return Ok(peek_account_discriminator(acct)? == DISC_STRUCTURED_NOTE_SERIES);
    }
    Ok(false)
}

const COLLATERAL_EXT_ORACLE_MAX_AGE_S: i64 = 300;
const COLLATERAL_EXT_ORACLE_MAX_FUTURE_S: i64 = 30;

#[derive(Copy, Clone)]
struct OracleSpotSnapshot {
    group_spot_micro: [u64; 3],
    sol_sync_ts_s: i64,
    oracle_sync_ts_s: i64,
    sol_lazer_feed_id: u32,
}

#[inline(never)]
fn snapshot_global_oracle(global: &GlobalConfig) -> OracleSpotSnapshot {
    let mut spots = [0u64; 3];
    let mut g = 0usize;
    while g < 3 {
        let raw = global.group_spot_price_q64[g].to_i128() >> 64;
        spots[g] = if raw > 0 {
            u64::try_from(raw).unwrap_or(u64::MAX)
        } else {
            0
        };
        g += 1;
    }
    OracleSpotSnapshot {
        group_spot_micro: spots,
        sol_sync_ts_s: global.last_sol_sync_ts_s(),
        oracle_sync_ts_s: global.last_oracle_sync_ts_s,
        sol_lazer_feed_id: global.sol_lazer_feed_id,
    }
}

#[inline(never)]
fn resolve_structured_series_oracle_spot(
    program_id: &Pubkey,
    oracle: &OracleSpotSnapshot,
    now_ts_s: i64,
    series_data: &[u8],
    opt_primary_mkt: Option<&MarketState>,
    trailing: &[AccountInfo],
) -> Result<u64, ProgramError> {
    let view = read_structured_series_collateral_view(series_data).map_err(to_program_error)?;
    if view.status >= 2 && view.status <= 9 {
        return Ok(0);
    }
    if view.status != 1 || view.risk_group_id >= 3 {
        return Err(to_program_error(MeridianError::InvalidCollateralSource));
    }

    let feed_id = view.pyth_lazer_feed_id;
    let mut best_mkt_spot = 0u64;
    let mut best_mkt_ts = 0i64;

    if feed_id != 0 {
        if let Some(pm) = opt_primary_mkt {
            if pm.pyth_lazer_feed_id == feed_id
                && pm.instrument_kind == INSTRUMENT_LINEAR_PERP
                && !pm.is_equation_market()
                && !pm.is_micro_slab()
                && !pm.is_contingent_perp()
                && pm.market_status == MARKET_STATUS_ACTIVE
                && pm.risk_group_id == view.risk_group_id
            {
                let s_raw = pm.mark_price_q64.to_i128() >> 64;
                if s_raw > 0 {
                    best_mkt_spot = u64::try_from(s_raw).unwrap_or(u64::MAX);
                    best_mkt_ts = (pm.last_lazer_ts_us / 1_000_000) as i64;
                }
            }
        }
        for acct in trailing {
            if acct.is_owned_by(program_id)
                && acct.data_len() == MARKET_STATE_SIZE
                && peek_account_discriminator(acct)? == DISC_MARKET_STATE
            {
                let m = load_verified_market_ref(acct, program_id)?;
                if m.pyth_lazer_feed_id == feed_id
                    && m.instrument_kind == INSTRUMENT_LINEAR_PERP
                    && !m.is_equation_market()
                    && !m.is_micro_slab()
                    && !m.is_contingent_perp()
                    && m.market_status == MARKET_STATUS_ACTIVE
                    && m.risk_group_id == view.risk_group_id
                {
                    let s_raw = m.mark_price_q64.to_i128() >> 64;
                    let m_ts = (m.last_lazer_ts_us / 1_000_000) as i64;
                    if s_raw > 0 && m_ts >= best_mkt_ts {
                        best_mkt_spot = u64::try_from(s_raw).unwrap_or(u64::MAX);
                        best_mkt_ts = m_ts;
                    }
                }
            }
        }
    }

    let grp = view.risk_group_id as usize;
    let allow_global_fallback = feed_id == 0
        || (grp == 0 && oracle.sol_lazer_feed_id != 0 && feed_id == oracle.sol_lazer_feed_id);
    let (g_spot, g_ts) = if allow_global_fallback {
        let ts = if grp == 0 {
            oracle.sol_sync_ts_s
        } else {
            oracle.oracle_sync_ts_s
        };
        (oracle.group_spot_micro[grp], ts)
    } else {
        (0u64, 0i64)
    };

    let (chosen_spot, chosen_ts) = if best_mkt_spot > 0 {
        (best_mkt_spot, best_mkt_ts)
    } else {
        (g_spot, g_ts)
    };

    if chosen_spot == 0
        || chosen_ts <= 0
        || now_ts_s.saturating_sub(chosen_ts) > COLLATERAL_EXT_ORACLE_MAX_AGE_S
        || chosen_ts > now_ts_s.saturating_add(COLLATERAL_EXT_ORACLE_MAX_FUTURE_S)
    {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    }

    Ok(chosen_spot)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn evaluate_collateral_source_value(
    program_id: &Pubkey,
    oracle: &OracleSpotSnapshot,
    now_ts_s: i64,
    opt_primary_mkt: Option<&MarketState>,
    trailing: &[AccountInfo],
    source_acct: &AccountInfo,
    source_kind: u8,
    expected_mint: &[u8; 32],
    pledged_amount: u64,
    receipt_decimals: u8,
    haircut_bps_hint: u16,
    for_new_pledge: bool,
) -> Result<(u64, u64, u16), ProgramError> {
    match source_kind {
        COLLATERAL_SOURCE_TRANCHE_VAULT_SPL => {
            let tv = load_account_ref::<TrancheVaultState>(source_acct, program_id)?;
            verify_tranche_vault_pda(source_acct, tv.tranche_kind, tv.bump, program_id)?;
            if tv.receipt_mint == [0u8; 32] {
                return Err(to_program_error(MeridianError::CollateralMintMismatch));
            }
            if for_new_pledge {
                if &tv.receipt_mint != expected_mint {
                    return Err(to_program_error(MeridianError::CollateralMintMismatch));
                }
                if tv.share_epoch != tv.active_mint_epoch || tv.realized_equity_micro <= 0 {
                    return Err(to_program_error(MeridianError::InvalidCollateralSource));
                }
            } else {
                if &tv.receipt_mint != expected_mint && tv.active_mint_epoch == 0 {
                    return Err(to_program_error(MeridianError::CollateralMintMismatch));
                }
                if (&tv.receipt_mint != expected_mint && tv.active_mint_epoch > 0)
                    || tv.share_epoch != tv.active_mint_epoch
                {
                    let floor_bps = min_collateral_haircut_floor_bps(
                        COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
                        tv.tranche_kind,
                    )
                    .map_err(to_program_error)?;
                    let applied_hc = haircut_bps_hint.max(floor_bps).min(10_000);
                    return Ok((0, 0, applied_hc));
                }
            }
            compute_tranche_collateral_ext_gross_and_net_micro(
                &tv,
                pledged_amount,
                receipt_decimals,
                haircut_bps_hint,
            )
            .map_err(to_program_error)
        }
        COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL => {
            if !source_acct.is_owned_by(&MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let data = source_acct.try_borrow_data()?;
            if pledged_amount == 0 && !for_new_pledge {
                let view =
                    read_structured_series_collateral_view(&data).map_err(to_program_error)?;
                if &view.receipt_mint != expected_mint {
                    return Err(to_program_error(MeridianError::CollateralMintMismatch));
                }
                if view.status == 0 || view.status > 9 {
                    return Err(to_program_error(MeridianError::InvalidCollateralSource));
                }
                let hc = haircut_bps_hint.clamp(
                    meridian_core::stage2_clearing::HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS,
                    10_000,
                );
                return Ok((0, 0, hc));
            }
            let live_spot_micro = resolve_structured_series_oracle_spot(
                program_id,
                oracle,
                now_ts_s,
                &data,
                opt_primary_mkt,
                trailing,
            )?;
            let (val, gross, hc, series_mint, _status) =
                compute_structured_collateral_ext_gross_and_net_micro(
                    &data,
                    pledged_amount,
                    receipt_decimals,
                    haircut_bps_hint,
                    live_spot_micro,
                    now_ts_s,
                    for_new_pledge,
                )
                .map_err(to_program_error)?;
            if &series_mint != expected_mint {
                return Err(to_program_error(MeridianError::CollateralMintMismatch));
            }
            Ok((val, gross, hc))
        }
        _ => Err(to_program_error(MeridianError::InvalidCollateralSource)),
    }
}

/// Enforces `margin.has_active_collateral_ext()` anti-omission in `0x20` & `0x42`:
/// locates `CollateralExt` PDA + matching `source_state` in `trailing`, verifies PDAs and
/// receipt mint binding, recomputes live `collateral_value_micro` (using live oracle MTM + staleness
/// checks for `StructuredNoteSeries`), and syncs `CollateralExt` + `MarginAccount::last_health_slot`
/// when `sync_writable && coll_ext_acct.is_writable()`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn resolve_active_collateral_ext_value(
    program_id: &Pubkey,
    global: &GlobalConfig,
    now_ts_s: i64,
    opt_primary_mkt: Option<&MarketState>,
    margin_key: &Pubkey,
    margin: &mut MarginAccount,
    trailing: &[AccountInfo],
    sync_writable: bool,
) -> Result<u64, ProgramError> {
    if !margin.has_active_collateral_ext() {
        return Ok(0);
    }
    let mut found_coll_acct: Option<&AccountInfo> = None;
    for acct in trailing {
        if acct.is_owned_by(program_id)
            && acct.data_len() == COLLATERAL_EXT_SIZE
            && peek_account_discriminator(acct)? == DISC_COLLATERAL_EXT
        {
            let c_ref = load_account_ref::<CollateralExt>(acct, program_id)?;
            if &c_ref.margin_account == margin_key {
                verify_collateral_ext_pda(acct, margin_key, c_ref.bump, program_id)?;
                found_coll_acct = Some(acct);
                break;
            }
        }
    }
    let coll_acct =
        found_coll_acct.ok_or_else(|| to_program_error(MeridianError::MissingCollateralExt))?;

    let (source_key, source_kind, receipt_mint, pledged_amount, receipt_decimals, haircut_bps) = {
        let c = load_account_ref::<CollateralExt>(coll_acct, program_id)?;
        (
            c.source_state,
            c.source_kind,
            c.receipt_mint,
            c.pledged_amount,
            c.receipt_decimals,
            c.haircut_bps,
        )
    };

    if pledged_amount == 0 {
        margin.set_collateral_ext_pledge(false, 0);
        return Ok(0);
    }

    let source_acct = find_account_by_key(trailing, &source_key)
        .ok_or_else(|| to_program_error(MeridianError::MissingCollateralExt))?;

    let oracle = snapshot_global_oracle(global);
    let (refreshed_val, _gross_val, applied_hc) = evaluate_collateral_source_value(
        program_id,
        &oracle,
        now_ts_s,
        opt_primary_mkt,
        trailing,
        source_acct,
        source_kind,
        &receipt_mint,
        pledged_amount,
        receipt_decimals,
        haircut_bps,
        false,
    )?;

    if sync_writable && coll_acct.is_writable() {
        let mut c_mut = load_account_mut::<CollateralExt>(coll_acct, program_id)?;
        c_mut.collateral_value_micro = refreshed_val;
        c_mut.haircut_bps = applied_hc;
        sync_collateral_ext_flags(&mut c_mut);
    }
    margin.set_collateral_ext_pledge(pledged_amount > 0, refreshed_val);
    Ok(refreshed_val)
}

#[inline(never)]
pub(crate) fn load_trailing_markets_skip_coll<'a>(
    trailing: &'a [AccountInfo],
    program_id: &Pubkey,
    guards: &mut MarketGuardList<'a>,
) -> ProgramResult {
    for acct in trailing {
        if acct.key() == &SYSTEM_PROGRAM_ID || acct.key() == &SPL_TOKEN_PROGRAM_ID {
            continue;
        }
        if is_stage2_collateral_helper_account(acct, program_id)? {
            continue;
        }
        guards.push(load_verified_market_ref(acct, program_id)?)?;
    }
    Ok(())
}

/// Filters `trailing` into `MarketState`s while enforcing `CollateralExt` + `source_state`
/// presence when `margin.has_active_collateral_ext()` is true (`0x42` withdraw & `0x20`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn load_markets_with_collateral_ext<'a>(
    program_id: &Pubkey,
    global: &GlobalConfig,
    now_ts_s: i64,
    margin_key: &Pubkey,
    margin: &mut MarginAccount,
    trailing: &'a [AccountInfo],
    guards: &mut MarketGuardList<'a>,
    sync_writable: bool,
) -> Result<u64, ProgramError> {
    let val = resolve_active_collateral_ext_value(
        program_id,
        global,
        now_ts_s,
        None,
        margin_key,
        margin,
        trailing,
        sync_writable,
    )?;
    load_trailing_markets_skip_coll(trailing, program_id, guards)?;
    Ok(val)
}

/// Loads `MarketState`s from `trailing` while enforcing `CollateralExt` + `source_state`
/// presence for both `liquidatee` and `liquidator` whenever either has an active pledge (`0x20`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn load_markets_for_liquidate_with_collateral_ext<'a>(
    program_id: &Pubkey,
    global: &GlobalConfig,
    now_ts_s: i64,
    primary_mkt: &MarketState,
    liquidatee_key: &Pubkey,
    liquidatee: &mut MarginAccount,
    liquidator_key: &Pubkey,
    liquidator: &mut MarginAccount,
    trailing: &'a [AccountInfo],
    guards: &mut MarketGuardList<'a>,
) -> Result<u64, ProgramError> {
    let ee_val = resolve_active_collateral_ext_value(
        program_id,
        global,
        now_ts_s,
        Some(primary_mkt),
        liquidatee_key,
        liquidatee,
        trailing,
        true,
    )?;
    if liquidator.has_active_collateral_ext() {
        let _ = resolve_active_collateral_ext_value(
            program_id,
            global,
            now_ts_s,
            Some(primary_mkt),
            liquidator_key,
            liquidator,
            trailing,
            false,
        )?;
    }
    load_trailing_markets_skip_coll(trailing, program_id, guards)?;
    Ok(ee_val)
}

/// Evaluates `0x42` spot withdrawal backed by live `CollateralExt` (`coll_val_micro > 0`)
/// without creating negative-USDC debt or draining locked order / anomaly-locked equity.
#[inline(never)]
pub fn try_withdraw_with_collateral_ext(
    ts: i64,
    global: &GlobalConfig,
    margin: &mut MarginAccount,
    extra_refs: &[&MarketState],
    args: &CollateralArgs,
    coll_val_micro: u64,
) -> ProgramResult {
    if args.is_deposit != 0
        || args.amount == 0
        || coll_val_micro == 0
        || (global.global_pause_flags & PAUSE_FLAG_WITHDRAWALS) != 0
    {
        return Err(to_program_error(MeridianError::InsufficientMargin));
    }
    margin.sync_active_masks();
    meridian_core::clearing::clear_expired_anomaly_profit_slots(margin, extra_refs, ts);
    meridian_core::clearing::verify_complete_active_markets_with_anomaly(margin, extra_refs, true)
        .map_err(to_program_error)?;
    if margin.has_active_micro_perp_slot(extra_refs) {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    if margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro) < 0 {
        return Err(to_program_error(MeridianError::InsufficientMargin));
    }

    let prev_usdc = margin.usdc_balance_micro;
    let prev_sol = margin.sol_lamports;
    let prev_jito = margin.jitosol_lamports;

    match args.asset_id {
        ASSET_USDC => {
            let amt_i64 = i64::try_from(args.amount)
                .map_err(|_| to_program_error(MeridianError::MathOverflow))?;
            let next_usdc = prev_usdc.saturating_sub(amt_i64);
            if next_usdc < 0 || margin.effective_usdc_for_spot_backing(next_usdc) < 0 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            margin.usdc_balance_micro = next_usdc;
        }
        ASSET_SOL => {
            let Some(next_sol) = prev_sol.checked_sub(args.amount) else {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            };
            margin.sol_lamports = next_sol;
        }
        ASSET_JITOSOL => {
            let Some(next_jito) = prev_jito.checked_sub(args.amount) else {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            };
            margin.jitosol_lamports = next_jito;
        }
        _ => return Err(to_program_error(MeridianError::InvalidDiscriminator)),
    }

    let (_, eq_after, req_after, _) =
        meridian_core::clearing::evaluate_margin_account_span_health_with_markets(
            global, margin, extra_refs, ts, false,
        );
    let eq_with_coll = eq_after.saturating_add(coll_val_micro.min(i64::MAX as u64) as i64);
    let h_with_coll = compute_account_health_bps(eq_with_coll, 0, 0, req_after);
    if eq_with_coll < 0 || h_with_coll < 10_000 {
        margin.usdc_balance_micro = prev_usdc;
        margin.sol_lamports = prev_sol;
        margin.jitosol_lamports = prev_jito;
        return Err(to_program_error(MeridianError::InsufficientMargin));
    }
    Ok(())
}

// ============================================================================
// OPCODE 0x0A: `InitOptionSeries`
// ============================================================================

/// Accounts:
/// `[0]` `GlobalConfig` (ro)
/// `[1]` `admin_authority` or authorized CPI authority (signer, w)
/// `[2]` `OptionSeriesState` PDA (w)
/// `[3]` `MarketState` (ro)
/// `[4]` `SystemProgram` (optional on host)
#[inline(never)]
pub fn process_init_option_series(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;
    require_writable(a1)?;
    require_writable(a2)?;

    let args = decode_packed_svm::<meridian_core::InitOptionSeriesArgs>(payload)?;
    let global = load_verified_global_ref(a0, program_id)?;

    if a1.key() != &global.admin_authority {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }

    let mkt = load_verified_market_ref(a3, program_id)?;
    if (mkt.market_id as u64) != args.underlying_market_id {
        return Err(to_program_error(MeridianError::InvalidOptionParameters));
    }

    let id_le = args.series_id.to_le_bytes();
    let bump = verify_option_series_pda(a2, args.series_id, args.bump, program_id)?;

    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000));
    if args.expiry_ts_s <= now_ts_s
        || args.notional_unit_micro == 0
        || args.option_style > OPTION_STYLE_BARRIER_DI_PUT
        || args.strike_q64 <= 0
        || args.svi_b_q64 < 0
        || args.svi_rho_q64.saturating_abs() >= ONE_Q64
        || args.svi_sigma_q64 <= 0
    {
        return Err(to_program_error(MeridianError::InvalidOptionParameters));
    }
    if args.option_style == OPTION_STYLE_BARRIER_DI_PUT
        && (args.barrier_q64 <= 0 || args.dt_obs_q64 < 0)
    {
        return Err(to_program_error(MeridianError::InvalidOptionParameters));
    }

    if a2.is_owned_by(program_id)
        && a2.data_len() == OPTION_SERIES_SIZE
        && peek_account_discriminator(a2)? != 0
    {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    drop(mkt);
    drop(global);

    alloc_pda_with_bump(
        a1,
        a2,
        accounts,
        program_id,
        &[SEED_OPTION_SERIES, id_le.as_slice()],
        bump,
        OPTION_SERIES_SIZE,
    )?;

    let mut series = init_account_zero_copy::<OptionSeriesState>(a2, program_id)?;
    series.authority = *a1.key();
    series.authorized_cpi_program = args.authorized_cpi_program;
    series.authorized_cpi_authority = args.authorized_cpi_authority;
    series.pyth_feed_id = args.pyth_feed_id;
    series.series_id = args.series_id;
    series.underlying_market_id = args.underlying_market_id;
    series.cluster_id = args.cluster_id;
    series.init_ts_s = now_ts_s;
    series.expiry_ts_s = args.expiry_ts_s;
    series.notional_unit_micro = args.notional_unit_micro;
    series.max_series_oi_micro = args.max_series_oi_micro;
    series.bump = bump;
    series.status = OPTION_STATUS_INIT;
    series.option_style = args.option_style;
    series.is_call = args.is_call;
    series.flags = args.flags
        | if args.authorized_cpi_program != [0u8; 32] && args.authorized_cpi_authority != [0u8; 32]
        {
            OPTION_FLAG_CPI_ENABLED
        } else {
            0
        };
    series.spot_ref_q64 = AlignedI128::from_i128(args.spot_ref_q64);
    series.strike_q64 = AlignedI128::from_i128(args.strike_q64);
    series.barrier_q64 = AlignedI128::from_i128(args.barrier_q64);
    series.r_q64 = AlignedI128::from_i128(args.r_q64);
    series.q_q64 = AlignedI128::from_i128(args.q_q64);
    series.dt_obs_q64 = AlignedI128::from_i128(args.dt_obs_q64);
    series.svi_a_q64 = AlignedI128::from_i128(args.svi_a_q64);
    series.svi_b_q64 = AlignedI128::from_i128(args.svi_b_q64);
    series.svi_rho_q64 = AlignedI128::from_i128(args.svi_rho_q64);
    series.svi_m_q64 = AlignedI128::from_i128(args.svi_m_q64);
    series.svi_sigma_q64 = AlignedI128::from_i128(args.svi_sigma_q64);

    if args.spot_ref_q64 > 0 {
        eval_option_series_mark(&mut series, args.spot_ref_q64, now_ts_s, false)
            .map_err(to_program_error)?;
    }
    Ok(())
}

// ============================================================================
// OPCODE 0x0B: `InitTrancheVault`
// ============================================================================

/// Accounts (`tranche_kind != 0`):
/// `[0] GlobalConfig (ro)`, `[1] admin_authority (S,W)`, `[2] TrancheVaultState PDA (W)`,
/// `[3] USDC Mint (ro)`, `[4] Tranche USDC Vault PDA (W)`, `[5] Receipt Mint PDA (W)`,
/// `[6] Queue Escrow SPL PDA (W)`, optional `[7] admin_usdc_ata (W)`, `[8] Tokenkeg`, `[9] SystemProgram`
/// (plus optional trailing `admin_receipt_ata (W)` if `initial_seed_usdc_micro > 0` on non-SITG).
/// When `tranche_kind == 0 (SITG)`: `[5]`/`[6]` Receipt Mint & Queue Escrow are omitted or unused.
#[inline(never)]
pub fn process_init_tranche_vault(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;
    require_writable(a1)?;
    require_writable(a2)?;
    require_writable(a4)?;

    let args = decode_packed_svm::<meridian_core::InitTrancheVaultArgs>(payload)?;
    if args.tranche_kind > TRANCHE_MUSD_SENIOR {
        return Err(to_program_error(MeridianError::InvalidTrancheKind));
    }

    let (global_usdc_mint, now_ts_s) = {
        let global = load_verified_global_ref(a0, program_id)?;
        if a1.key() != &global.admin_authority {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        (
            global.usdc_mint,
            read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };
    if a3.key() != &global_usdc_mint {
        return Err(ProgramError::InvalidAccountData);
    }

    let kind_b = [args.tranche_kind];
    let tv_bump = verify_tranche_vault_pda(a2, args.tranche_kind, args.bump, program_id)?;
    let uv_bump = verify_pda_canonical_or_bump(
        a4,
        &[SEED_TRANCHE_TOKEN_VAULT, kind_b.as_slice()],
        args.token_vault_bump,
        program_id,
    )?;

    if a2.is_owned_by(program_id)
        && a2.data_len() == TRANCHE_VAULT_SIZE
        && peek_account_discriminator(a2)? != 0
    {
        return Err(ProgramError::AccountAlreadyInitialized);
    }

    let tok_prog = find_account_by_key(accounts, &SPL_TOKEN_PROGRAM_ID)
        .ok_or(ProgramError::NotEnoughAccountKeys)?;
    let sys_prog = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID).unwrap_or(a0);

    let (opt_receipt_mint, opt_queue_escrow, rm_bump, qe_bump) =
        if args.tranche_kind != TRANCHE_SITG {
            let [a5, a6, ..] = rest else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            require_writable(a5)?;
            require_writable(a6)?;
            if a4.key() == a6.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            let r_b = verify_pda_canonical_or_bump(
                a5,
                &[SEED_TRANCHE_RECEIPT_MINT, kind_b.as_slice()],
                args.receipt_mint_bump,
                program_id,
            )?;
            let q_b = verify_pda_canonical_or_bump(
                a6,
                &[SEED_TRANCHE_QUEUE_ESCROW, kind_b.as_slice()],
                args.queue_escrow_bump,
                program_id,
            )?;
            (Some(a5), Some(a6), r_b, q_b)
        } else {
            (None, None, 0u8, 0u8)
        };

    alloc_pda_with_bump(
        a1,
        a2,
        accounts,
        program_id,
        &[SEED_TRANCHE_VAULT, kind_b.as_slice()],
        tv_bump,
        TRANCHE_VAULT_SIZE,
    )?;

    let uv_bump_b = [uv_bump];
    let uv_seeds = [
        Seed::from(SEED_TRANCHE_TOKEN_VAULT),
        Seed::from(kind_b.as_slice()),
        Seed::from(uv_bump_b.as_slice()),
    ];
    ensure_spl_account3_pda_initialized(a1, a4, a3, a2.key(), tok_prog, sys_prog, &uv_seeds)?;

    if let (Some(rm_acct), Some(qe_acct)) = (opt_receipt_mint, opt_queue_escrow) {
        let rm_bump_b = [rm_bump];
        let rm_seeds = [
            Seed::from(SEED_TRANCHE_RECEIPT_MINT),
            Seed::from(kind_b.as_slice()),
            Seed::from(rm_bump_b.as_slice()),
        ];
        ensure_spl_mint_pda_initialized(a1, rm_acct, a2.key(), 6, tok_prog, sys_prog, &rm_seeds)?;

        let qe_bump_b = [qe_bump];
        let qe_seeds = [
            Seed::from(SEED_TRANCHE_QUEUE_ESCROW),
            Seed::from(kind_b.as_slice()),
            Seed::from(qe_bump_b.as_slice()),
        ];
        ensure_spl_account3_pda_initialized(
            a1,
            qe_acct,
            rm_acct,
            a2.key(),
            tok_prog,
            sys_prog,
            &qe_seeds,
        )?;
    }

    let seed_shares = {
        let mut vault = init_account_zero_copy::<TrancheVaultState>(a2, program_id)?;
        vault.usdc_token_vault = *a4.key();
        vault.receipt_mint = opt_receipt_mint.map_or([0u8; 32], |m| *m.key());
        vault.queue_escrow_ata = opt_queue_escrow.map_or([0u8; 32], |q| *q.key());
        vault.active_mint_epoch = 0;
        vault.authorized_cpi_program = args.authorized_cpi_program;
        vault.authorized_cpi_authority = args.authorized_cpi_authority;
        vault.bump = tv_bump;
        vault.token_vault_bump = uv_bump;
        vault.receipt_mint_bump = rm_bump;
        vault.queue_escrow_bump = qe_bump;
        init_tranche_vault_defaults(
            &mut vault,
            args.tranche_kind,
            args.allow_deposit,
            args.override_notice_sec,
            args.override_epoch_sec,
            args.initial_seed_usdc_micro,
            now_ts_s,
        )
        .map_err(to_program_error)?
    };

    if args.initial_seed_usdc_micro > 0 {
        let mut admin_usdc: Option<&AccountInfo> = None;
        let mut admin_receipt: Option<&AccountInfo> = None;
        let mut uninit_receipt: Option<&AccountInfo> = None;
        for cand in rest {
            if cand.key() == a4.key()
                || opt_queue_escrow.is_some_and(|q| cand.key() == q.key())
                || !cand.is_owned_by(&SPL_TOKEN_PROGRAM_ID)
                || !cand.is_writable()
            {
                continue;
            }
            if cand.data_len() == crate::cpi::SPL_TOKEN_ACCOUNT_LEN {
                let state_byte = {
                    let d = cand.try_borrow_data()?;
                    d.get(108).copied().unwrap_or(0)
                };
                if state_byte == 0 {
                    if opt_receipt_mint.is_some() && uninit_receipt.is_none() {
                        uninit_receipt = Some(cand);
                    }
                    continue;
                }
                let (m, o) = read_spl_token_mint_and_owner(cand)?;
                if &o == a1.key() {
                    if m == global_usdc_mint && admin_usdc.is_none() {
                        admin_usdc = Some(cand);
                    } else if let Some(rm) = opt_receipt_mint {
                        if &m == rm.key() && admin_receipt.is_none() {
                            admin_receipt = Some(cand);
                        }
                    }
                }
            }
        }
        let usdc_src = admin_usdc.ok_or(ProgramError::NotEnoughAccountKeys)?;
        transfer_tokens_from_user(usdc_src, a4, a1, tok_prog, args.initial_seed_usdc_micro)?;
        if let Some(rm_acct) = opt_receipt_mint {
            let seed_u64 = u64::try_from(seed_shares)
                .map_err(|_| to_program_error(MeridianError::MathOverflow))?;
            if seed_u64 > 0 {
                let rec_dest = if let Some(existing) = admin_receipt {
                    existing
                } else if let Some(fresh) = uninit_receipt {
                    crate::cpi::initialize_spl_account3_existing(
                        fresh,
                        rm_acct,
                        a1.key(),
                        tok_prog,
                    )?;
                    fresh
                } else {
                    return Err(ProgramError::NotEnoughAccountKeys);
                };
                let tv_bump_b = [tv_bump];
                let tv_seeds = [
                    Seed::from(SEED_TRANCHE_VAULT),
                    Seed::from(kind_b.as_slice()),
                    Seed::from(tv_bump_b.as_slice()),
                ];
                mint_tokens_pda_signed(rm_acct, rec_dest, a2, tok_prog, seed_u64, &tv_seeds)?;
            }
        }
    }

    Ok(())
}

// ============================================================================
// OPCODE 0x0C: `InitRiskLedgerOrCluster`
// ============================================================================

#[inline(never)]
pub fn process_init_risk_ledger_or_cluster(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;

    let args = decode_packed_svm::<meridian_core::InitRiskLedgerOrClusterArgs>(payload)?;
    let (global_admin, now_ts_s) = {
        let global = load_verified_global_ref(a0, program_id)?;
        (
            global.admin_authority,
            read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };

    match args.sub_op {
        RISK_SUBOP_INIT_LEDGER => {
            if a1.key() != &global_admin {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            require_writable(a1)?;
            let [_, _, a2_mkt, a3_ledger, a4_cluster, ..] = accounts else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            require_writable(a3_ledger)?;
            require_writable(a4_cluster)?;

            let mkt = load_verified_market_ref(a2_mkt, program_id)?;
            if (mkt.market_id as u64) != args.market_id
                || args.market_tier > MARKET_TIER_BLUE_CHIP
                || (args.market_tier == MARKET_TIER_BLUE_CHIP
                    && args.d_eff_micro < BLUE_CHIP_DEFF_THRESHOLD_MICRO)
            {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            drop(mkt);

            let l_bump =
                verify_market_risk_ledger_pda(a3_ledger, args.market_id, args.bump, program_id)?;
            let mut cluster = load_account_mut::<CorrelationClusterState>(a4_cluster, program_id)?;
            verify_correlation_cluster_pda(a4_cluster, args.cluster_id, cluster.bump, program_id)?;
            if cluster.cluster_id != args.cluster_id {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }

            if a3_ledger.is_owned_by(program_id)
                && a3_ledger.data_len() == MARKET_RISK_LEDGER_SIZE
                && peek_account_discriminator(a3_ledger)? != 0
            {
                return Err(ProgramError::AccountAlreadyInitialized);
            }

            let id_le = args.market_id.to_le_bytes();
            alloc_pda_with_bump(
                a1,
                a3_ledger,
                accounts,
                program_id,
                &[SEED_MARKET_RISK_LEDGER, id_le.as_slice()],
                l_bump,
                MARKET_RISK_LEDGER_SIZE,
            )?;

            let mut ledger = init_account_zero_copy::<MarketRiskLedger>(a3_ledger, program_id)?;
            ledger.market_id = args.market_id;
            ledger.cluster_id = args.cluster_id;
            ledger.d_eff_micro = args.d_eff_micro;
            ledger.anomaly_window_start_ts_s = now_ts_s;
            ledger.loss_window_start_ts_s = now_ts_s;
            ledger.grad_net_burned_fees_micro = args.grad_burned_fees_delta_micro;
            ledger.grad_active_bond_micro = args.grad_active_bond_micro;
            ledger.bump = l_bump;
            ledger.market_tier = args.market_tier;
            ledger.flags = args.flags | LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED;

            cluster.active_market_count = cluster.active_market_count.saturating_add(1);
            cluster.last_update_ts_s = now_ts_s;
            Ok(())
        }
        RISK_SUBOP_INIT_CLUSTER => {
            if a1.key() != &global_admin {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            require_writable(a1)?;
            require_writable(a2)?;

            let c_bump =
                verify_correlation_cluster_pda(a2, args.cluster_id, args.bump, program_id)?;
            if a2.is_owned_by(program_id)
                && a2.data_len() == CORRELATION_CLUSTER_SIZE
                && peek_account_discriminator(a2)? != 0
            {
                return Err(ProgramError::AccountAlreadyInitialized);
            }

            let id_le = args.cluster_id.to_le_bytes();
            alloc_pda_with_bump(
                a1,
                a2,
                accounts,
                program_id,
                &[SEED_CORRELATION_CLUSTER, id_le.as_slice()],
                c_bump,
                CORRELATION_CLUSTER_SIZE,
            )?;

            let mut cluster = init_account_zero_copy::<CorrelationClusterState>(a2, program_id)?;
            cluster.cluster_id = args.cluster_id;
            cluster.window_start_ts_s = now_ts_s;
            cluster.last_update_ts_s = now_ts_s;
            cluster.max_cluster_oi_micro = args.max_cluster_oi_micro;
            cluster.max_cluster_loss_override_bps = args.max_cluster_loss_override_bps;
            cluster.endogenous_group_iv_bps = if args.endogenous_group_iv_bps > 0 {
                args.endogenous_group_iv_bps
            } else {
                8_000
            };
            cluster.bump = c_bump;
            cluster.flags = args.flags;
            Ok(())
        }
        RISK_SUBOP_SYNC_GRADUATION => {
            risk_subop_sync_graduation(program_id, accounts, &args, &global_admin, now_ts_s)
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}

/// Phase 1 Stage 2A (`0x0C` `RISK_SUBOP_SYNC_GRADUATION`):
/// - Supports both `[Global, caller, MarketRiskLedger(W), optional MarketState(R), optional Slab(R)]`
///   and `[Global, caller, MarketState(R), MarketRiskLedger(W), optional Slab(R)]`.
/// - Allows ANY permissionless keeper to immediately drop `ledger.grad_active_bond_micro = 0`
///   (and sync `ledger.d_eff_micro = market.d_eff_micro_usdc`) whenever `MarketState` (or `Slab`)
///   has `MICRO_FLAG_BOND_RECLAIMED` or `MICRO_FLAG_BOND_SLASHED` set — killing Day-32 rugs even if
///   the creator omitted `MarketRiskLedger` during `0x47:2`.
/// - `[P1-5]`: When `Slab` is passed (and verified against `market.orderbook_slab`), uses
///   `slab.header.micro_cum_real_fees_micro()` as the authoritative cumulative burned-fee source/ceiling
///   (surviving `0x04` protocol fee sweeps!), falling back to `market.protocol_fee_micro_usdc()` only
///   when no slab is provided.
/// - `[P2-3]`: Rejects any mismatched trailing slab account (`InvalidDiscriminator`) instead of silently skipping.
#[inline(never)]
fn risk_subop_sync_graduation(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::InitRiskLedgerOrClusterArgs,
    global_admin: &[u8; 32],
    now_ts_s: i64,
) -> ProgramResult {
    let [_, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (ledger_acct, opt_mkt_acct, opt_slab_acct) = if a2.is_owned_by(program_id)
        && a2.data_len() == MARKET_STATE_SIZE
        && peek_account_discriminator(a2)? == DISC_MARKET_STATE
    {
        let [a3_ledger, tail @ ..] = rest else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        (a3_ledger, Some(a2), tail.first())
    } else {
        (a2, rest.first(), rest.get(1))
    };

    require_writable(ledger_acct)?;
    let mut ledger = load_account_mut::<MarketRiskLedger>(ledger_acct, program_id)?;
    verify_market_risk_ledger_pda(ledger_acct, ledger.market_id, ledger.bump, program_id)?;
    if ledger.market_id != args.market_id {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }

    let opt_mkt = if let Some(mkt_acct) = opt_mkt_acct {
        if mkt_acct.is_owned_by(program_id)
            && mkt_acct.data_len() == MARKET_STATE_SIZE
            && peek_account_discriminator(mkt_acct)? == DISC_MARKET_STATE
        {
            let m = load_verified_market_ref(mkt_acct, program_id)?;
            if (m.market_id as u64) != ledger.market_id {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            Some(m)
        } else if a1.key() != global_admin {
            return Err(to_program_error(MeridianError::InvalidDiscriminator));
        } else {
            None
        }
    } else {
        None
    };

    let mut bond_reclaimed_or_slashed = opt_mkt.as_ref().is_some_and(|m| {
        (m.micro_slab_mode() & ((MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED) as u16)) != 0
    });
    let mut opt_slab_cum_real_fees: Option<u64> = None;
    let mut opt_slab_bond: Option<u64> = None;
    if let Some(slab_acct) = opt_slab_acct {
        if slab_acct.key() != &SYSTEM_PROGRAM_ID && slab_acct.key() != &SPL_TOKEN_PROGRAM_ID {
            let Some(mkt) = opt_mkt.as_ref() else {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            };
            if !slab_acct.is_owned_by(program_id)
                || slab_acct.data_len() != ORDERBOOK_SLAB_SIZE
                || peek_account_discriminator(slab_acct)? != DISC_ORDERBOOK_SLAB
                || slab_acct.key() != &mkt.orderbook_slab
            {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            let slab = load_account_ref::<OrderbookSlab>(slab_acct, program_id)?;
            if slab.header.market_id != mkt.market_id {
                return Err(to_program_error(MeridianError::InvalidDiscriminator));
            }
            verify_slab_pda(slab_acct, mkt.market_id, slab.header.bump, program_id)?;
            if (slab.header.micro_isolation_flags()
                & (MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED))
                != 0
            {
                bond_reclaimed_or_slashed = true;
            }
            opt_slab_cum_real_fees = Some(slab.header.micro_cum_real_fees_micro());
            opt_slab_bond = Some(slab.header.micro_bond_micro_usdc());
        }
    }

    let opt_auth_burned_fees = opt_slab_cum_real_fees
        .or_else(|| opt_mkt.as_ref().map(|mkt| mkt.protocol_fee_micro_usdc()));

    if a1.key() == global_admin {
        let fee_delta = if opt_mkt.as_ref().is_some_and(|m| m.is_micro_slab_pre_grad())
            && opt_slab_cum_real_fees.is_none()
            && args.grad_burned_fees_delta_micro > 0
        {
            let bounded_elapsed = now_ts_s
                .saturating_sub(ledger.loss_window_start_ts_s)
                .clamp(0, MICRO_GRAD_CKPT_MAX_DT_S);
            compute_capped_hourly_fee_credit_micro(
                args.grad_burned_fees_delta_micro,
                bounded_elapsed,
                MICRO_GRAD_MIN_REAL_FEES_MICRO,
            )
        } else {
            args.grad_burned_fees_delta_micro
        };
        let next_burned = ledger.grad_net_burned_fees_micro.saturating_add(fee_delta);
        if fee_delta > 0 && opt_auth_burned_fees.is_some_and(|ceil| next_burned > ceil) {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        if !bond_reclaimed_or_slashed
            && opt_slab_bond.is_some_and(|b| args.grad_active_bond_micro > b)
        {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        ledger.grad_net_burned_fees_micro = next_burned;
        ledger.grad_active_bond_micro = if bond_reclaimed_or_slashed {
            0
        } else {
            args.grad_active_bond_micro
        };
        if args.d_eff_micro > 0 {
            ledger.d_eff_micro = args.d_eff_micro;
        }
        if args.market_tier <= MARKET_TIER_BLUE_CHIP {
            if args.market_tier == MARKET_TIER_BLUE_CHIP
                && ledger.d_eff_micro < BLUE_CHIP_DEFF_THRESHOLD_MICRO
            {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            ledger.market_tier = args.market_tier;
        }
    } else {
        let Some(ref mkt) = opt_mkt else {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        };
        if !mkt.is_micro_slab() {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if bond_reclaimed_or_slashed {
            ledger.grad_active_bond_micro = 0;
            ledger.d_eff_micro = mkt.d_eff_micro_usdc;
            if !mkt.is_micro_slab_pre_grad() {
                if ledger.market_tier < MARKET_TIER_GRADUATED_CAP {
                    ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
                }
                if let Some(auth_fees) = opt_auth_burned_fees {
                    ledger.grad_net_burned_fees_micro =
                        ledger.grad_net_burned_fees_micro.max(auth_fees);
                }
            }
            return Ok(());
        }
        if mkt.is_micro_slab_pre_grad() {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if ledger.market_tier < MARKET_TIER_GRADUATED_CAP {
            ledger.market_tier = MARKET_TIER_GRADUATED_CAP;
        }
        ledger.d_eff_micro = mkt.d_eff_micro_usdc;
        if let Some(auth_fees) = opt_auth_burned_fees {
            ledger.grad_net_burned_fees_micro = ledger.grad_net_burned_fees_micro.max(auth_fees);
        }
    }
    Ok(())
}

// ============================================================================
// OPCODE 0x15: `MarkOrExpireOptionSeries`
// ============================================================================

/// Accounts:
/// `[0] GlobalConfig (ro)`, `[1] caller (signer)`, `[2] OptionSeriesState (W)`,
/// optional `[3] SysvarInstructions (ro)`, `[4] PythLazerStorage (ro)`
#[inline(never)]
pub fn process_mark_or_expire_option_series(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;
    require_writable(a2)?;

    let args = decode_packed_svm::<meridian_core::MarkOrExpireOptionSeriesArgs>(payload)?;
    if args.action > OPTION_MARK_EXPIRE_AND_FREEZE {
        return Err(to_program_error(MeridianError::InvalidOptionParameters));
    }

    let (global_admin, lazer_storage_pk, fallback_ts) = {
        let g = load_verified_global_ref(a0, program_id)?;
        (
            g.admin_authority,
            g.pyth_lazer_storage,
            g.last_oracle_sync_ts_s.max(1_700_000_000),
        )
    };
    let now_ts_s = read_clock_unix_timestamp(fallback_ts);

    let mut series = load_account_mut::<OptionSeriesState>(a2, program_id)?;
    verify_option_series_pda(a2, series.series_id, series.bump, program_id)?;

    let is_auth_caller = a1.key() == &global_admin
        || a1.key() == &series.authority
        || (series.authorized_cpi_program != [0u8; 32]
            && series.authorized_cpi_authority != [0u8; 32]
            && a1.key() == &series.authorized_cpi_authority);

    if args.action == OPTION_MARK_UPDATE_SVI {
        if !is_auth_caller {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if args.svi_b_q64 < 0
            || args.svi_rho_q64.saturating_abs() >= ONE_Q64
            || args.svi_sigma_q64 <= 0
            || args.dt_obs_q64 < 0
        {
            return Err(to_program_error(MeridianError::InvalidOptionParameters));
        }
        series.svi_a_q64 = AlignedI128::from_i128(args.svi_a_q64);
        series.svi_b_q64 = AlignedI128::from_i128(args.svi_b_q64);
        series.svi_rho_q64 = AlignedI128::from_i128(args.svi_rho_q64);
        series.svi_m_q64 = AlignedI128::from_i128(args.svi_m_q64);
        series.svi_sigma_q64 = AlignedI128::from_i128(args.svi_sigma_q64);
        series.r_q64 = AlignedI128::from_i128(args.r_q64);
        series.q_q64 = AlignedI128::from_i128(args.q_q64);
        series.dt_obs_q64 = AlignedI128::from_i128(args.dt_obs_q64);
    }

    if args.action == OPTION_MARK_EXPIRE_AND_FREEZE && now_ts_s < series.expiry_ts_s {
        return Err(to_program_error(MeridianError::OptionSeriesNotExpired));
    }

    let spot_q64: i128 = if let [sysvar_acct, storage_acct, ..] = rest {
        if sysvar_acct.key() != &SYSVAR_INSTRUCTIONS_ID {
            return Err(to_program_error(MeridianError::InvalidEd25519Attestation));
        }
        let sys_bytes = sysvar_acct.try_borrow_data()?;
        let ix_idx = if extract_ed25519_ix_data(&sys_bytes, args.feed_index as u16).is_ok() {
            args.feed_index
        } else {
            0
        };
        drop(sys_bytes);
        let batch = verify_pyth_lazer_batch_ed25519(
            sysvar_acct,
            storage_acct,
            ix_idx,
            &lazer_storage_pk,
            now_ts_s,
        )?;
        #[cfg(target_os = "solana")]
        {
            let batch_ts_s = (batch.timestamp_us / 1_000_000) as i64;
            if batch_ts_s <= 0 || now_ts_s.abs_diff(batch_ts_s) > 300 {
                return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
            }
        }
        let target_feed_id = u32::from_le_bytes([
            series.pyth_feed_id[0],
            series.pyth_feed_id[1],
            series.pyth_feed_id[2],
            series.pyth_feed_id[3],
        ]);
        let feed = if target_feed_id != 0 {
            batch.find_by_id(target_feed_id)?
        } else {
            batch.get(args.feed_index as usize)?
        };
        if feed.price_micro_usdc == 0 || feed.conf_bps > 500 {
            return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
        }
        let q = mul_div_u128_floor_svm(feed.price_micro_usdc as u128, ONE_Q64 as u128, 1_000_000);
        i128::try_from(q).map_err(|_| to_program_error(MeridianError::MathOverflow))?
    } else if cfg!(not(feature = "mainnet-strict"))
        && is_auth_caller
        && args.lazer_spot_q64_override > 0
    {
        args.lazer_spot_q64_override
    } else {
        return Err(to_program_error(MeridianError::OracleStaleOrInvalid));
    };

    eval_option_series_mark(
        &mut series,
        spot_q64,
        now_ts_s,
        args.action == OPTION_MARK_EXPIRE_AND_FREEZE,
    )
    .map_err(to_program_error)?;
    Ok(())
}

// ============================================================================
// OPCODE 0x25: `ExecuteSafetyWaterfall`
// ============================================================================

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn transfer_from_caller_usdc_ata<'a>(
    src_ata: &'a AccountInfo,
    dst_vault: &'a AccountInfo,
    a1_caller: &'a AccountInfo,
    tok_prog: &'a AccountInfo,
    amount: u64,
    global_ins_vault: &[u8; 32],
    global_usdc_mint: &[u8; 32],
) -> ProgramResult {
    if amount == 0 {
        return Ok(());
    }
    // `[S3R2-P0-1]`: Funding `0x25:1` (yield routing) or positive `0x25:2` (Senior basis gain)
    // MUST originate from a caller-owned external USDC ATA, NEVER from traders' omnibus
    // `global.insurance_vault` (protocol fees must be swept via `0x04 GOV_ACTION_SWEEP_PROTOCOL_FEES` first).
    if src_ata.key() == global_ins_vault {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    if src_ata.key() == dst_vault.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    verify_token_program(tok_prog)?;
    let (src_mint, src_owner) = read_spl_token_mint_and_owner(src_ata)?;
    let dst_mint = read_spl_token_mint(dst_vault)?;
    if &src_mint != global_usdc_mint || &dst_mint != global_usdc_mint {
        return Err(ProgramError::InvalidAccountData);
    }
    if &src_owner != a1_caller.key() {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    transfer_tokens_from_user(src_ata, dst_vault, a1_caller, tok_prog, amount)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn waterfall_absorb_bad_debt(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ExecuteSafetyWaterfallArgs,
    global_admin: &[u8; 32],
    global_usdc_mint: &[u8; 32],
    global_ins_vault: &[u8; 32],
    now_ts_s: i64,
) -> ProgramResult {
    let [a0_global, a1, a2_ledger, a3_cluster, a4_sitg, a5_tail, a6_mlp, trailing @ ..] = accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let mut matched_mkt_acct: Option<&AccountInfo> = None;
    for acct in trailing {
        if acct.key() == &SYSTEM_PROGRAM_ID || acct.key() == &SPL_TOKEN_PROGRAM_ID {
            continue;
        }
        if acct.is_owned_by(program_id)
            && acct.data_len() == MARKET_STATE_SIZE
            && peek_account_discriminator(acct)? == DISC_MARKET_STATE
        {
            matched_mkt_acct = Some(acct);
            break;
        }
    }

    let (out, sitg_bump, sitg_uv_pk, tail_bump, tail_uv_pk, mlp_bump, mlp_uv_pk) = {
        let mut ledger = load_account_mut::<MarketRiskLedger>(a2_ledger, program_id)?;
        let mut cluster = load_account_mut::<CorrelationClusterState>(a3_cluster, program_id)?;
        let mut sitg = load_account_mut::<TrancheVaultState>(a4_sitg, program_id)?;
        let mut m_tail = load_account_mut::<TrancheVaultState>(a5_tail, program_id)?;
        let mut m_lp = load_account_mut::<TrancheVaultState>(a6_mlp, program_id)?;

        verify_market_risk_ledger_pda(a2_ledger, ledger.market_id, ledger.bump, program_id)?;
        verify_correlation_cluster_pda(a3_cluster, cluster.cluster_id, cluster.bump, program_id)?;
        verify_tranche_vault_pda(a4_sitg, TRANCHE_SITG, sitg.bump, program_id)?;
        verify_tranche_vault_pda(a5_tail, TRANCHE_MTAIL, m_tail.bump, program_id)?;
        verify_tranche_vault_pda(a6_mlp, TRANCHE_MLP, m_lp.bump, program_id)?;

        verify_authorized_cpi_or_admin(
            a1,
            global_admin,
            &sitg.authorized_cpi_program,
            &sitg.authorized_cpi_authority,
            true,
        )?;

        if ledger.market_id != args.market_id || ledger.cluster_id != args.cluster_id {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }

        // `[S2A-P0-6]`: Same-slot Day-31+ bond-reclaim/slash protection on `0x25`:
        // If an optional trailing `MarketState` matching `ledger.market_id` is passed, immediately
        // zero `ledger.grad_active_bond_micro` whenever `MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED`
        // is set, sync live `d_eff_micro` on graduated micro-slabs, and clamp `fee_reserve_available_micro`
        // against real `mkt.protocol_fee_micro_usdc()`.
        let mut mkt_proto_fee_opt: Option<u64> = None;
        if let Some(mkt_acct) = matched_mkt_acct {
            let mkt = load_verified_market_ref(mkt_acct, program_id)?;
            if (mkt.market_id as u64) != ledger.market_id {
                return Err(to_program_error(MeridianError::InvalidLeverageParameters));
            }
            if (mkt.micro_slab_mode()
                & ((MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED) as u16))
                != 0
            {
                ledger.grad_active_bond_micro = 0;
            }
            if ledger.market_tier == MARKET_TIER_GRADUATED_CAP && mkt.is_micro_slab() {
                ledger.d_eff_micro = mkt.d_eff_micro_usdc;
            }
            mkt_proto_fee_opt = Some(mkt.protocol_fee_micro_usdc());
        }
        #[cfg(any(target_os = "solana", feature = "mainnet-strict"))]
        if ledger.market_tier == MARKET_TIER_GRADUATED_CAP
            && ledger.grad_active_bond_micro > 0
            && matched_mkt_acct.is_none()
        {
            return Err(to_program_error(MeridianError::MissingMarketState));
        }

        if args.is_blue_chip_override != 0
            && a1.key() == global_admin
            && ledger.d_eff_micro >= BLUE_CHIP_DEFF_THRESHOLD_MICRO
        {
            ledger.market_tier = MARKET_TIER_BLUE_CHIP;
        }

        let eff_fee_reserve = match mkt_proto_fee_opt {
            Some(real_fee) => args.fee_reserve_available_micro.min(real_fee),
            None => 0,
        };

        let wf_out = execute_bad_debt_waterfall_6step(
            &mut ledger,
            &mut cluster,
            &mut sitg,
            &mut m_tail,
            &mut m_lp,
            args.amount_micro,
            eff_fee_reserve,
            now_ts_s,
        )
        .map_err(to_program_error)?;

        (
            wf_out,
            sitg.bump,
            sitg.usdc_token_vault,
            m_tail.bump,
            m_tail.usdc_token_vault,
            m_lp.bump,
            m_lp.usdc_token_vault,
        )
    };

    if out.fee_reserve_used_micro > 0 {
        if let Some(mkt_acct) = matched_mkt_acct {
            let (pre_fee, post_fee, is_pre_grad) = {
                let mut mkt_mut = load_verified_market_mut(mkt_acct, program_id)?;
                let pre_f = mkt_mut.protocol_fee_micro_usdc();
                let is_pg = mkt_mut.is_micro_slab_pre_grad();
                mkt_mut.sub_protocol_fee_micro_usdc(out.fee_reserve_used_micro);
                (pre_f, mkt_mut.protocol_fee_micro_usdc(), is_pg)
            };
            if !is_pre_grad {
                let unit = {
                    let g_ref = load_verified_global_ref(a0_global, program_id)?;
                    g_ref.usdc_float_unit_micro()
                };
                let sub_units = (pre_fee / unit)
                    .saturating_sub(post_fee / unit)
                    .min(u32::MAX as u64) as u32;
                if sub_units > 0 {
                    require_writable(a0_global)?;
                    let mut g_mut = load_verified_global_mut(a0_global, program_id)?;
                    let cur_float = g_mut.protocol_usdc_float_cents();
                    g_mut.set_protocol_usdc_float_cents(cur_float.saturating_sub(sub_units));
                }
            }
        }
    }

    // `[S3-P0-2]`: Unconditional physical SPL USDC transfer from each absorbing tranche vault
    // into `global.insurance_vault` whenever `total_tranche_absorbed > 0`.
    let total_tranche_absorbed = out
        .sitg_absorbed_micro
        .saturating_add(out.m_tail_absorbed_micro)
        .saturating_add(out.m_lp_absorbed_micro);
    if total_tranche_absorbed > 0 {
        let ins_vault = find_account_by_key(trailing, global_ins_vault)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let tok_prog = find_account_by_key(trailing, &SPL_TOKEN_PROGRAM_ID)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        verify_token_program(tok_prog)?;
        if &read_spl_token_mint(ins_vault)? != global_usdc_mint {
            return Err(ProgramError::InvalidAccountData);
        }

        let transfers = [
            (
                out.sitg_absorbed_micro,
                TRANCHE_SITG,
                sitg_bump,
                sitg_uv_pk,
                a4_sitg,
            ),
            (
                out.m_tail_absorbed_micro,
                TRANCHE_MTAIL,
                tail_bump,
                tail_uv_pk,
                a5_tail,
            ),
            (
                out.m_lp_absorbed_micro,
                TRANCHE_MLP,
                mlp_bump,
                mlp_uv_pk,
                a6_mlp,
            ),
        ];
        for (absorbed, kind, tv_bump, uv_pk, tv_acct) in transfers {
            if absorbed == 0 {
                continue;
            }
            let src_uv = find_account_by_key(trailing, &uv_pk)
                .ok_or(ProgramError::NotEnoughAccountKeys)?;
            if src_uv.key() == ins_vault.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            if &read_spl_token_mint(src_uv)? != global_usdc_mint {
                return Err(ProgramError::InvalidAccountData);
            }
            let kb = [kind];
            let sb = [tv_bump];
            let seeds = [
                Seed::from(SEED_TRANCHE_VAULT),
                Seed::from(kb.as_slice()),
                Seed::from(sb.as_slice()),
            ];
            transfer_tokens_pda_signed(src_uv, ins_vault, tv_acct, tok_prog, absorbed, &seeds)?;
        }
    }

    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn waterfall_route_yield(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ExecuteSafetyWaterfallArgs,
    global_admin: &[u8; 32],
    global_usdc_mint: &[u8; 32],
    global_ins_vault: &[u8; 32],
) -> ProgramResult {
    // Support BOTH 4-tranche Blueprint §4.2 batch split (`[G, caller, SITG, mTAIL, mLP, Senior, src, 4 uvs, tok]`)
    // AND legacy single-tranche routing (`[G, caller, TrancheVault, src, dst_uv, tok]`).
    let is_4tranche_batch = accounts.len() >= 6
        && accounts[2].is_owned_by(program_id)
        && accounts[2].data_len() == TRANCHE_VAULT_SIZE
        && accounts[3].is_owned_by(program_id)
        && accounts[3].data_len() == TRANCHE_VAULT_SIZE
        && accounts[4].is_owned_by(program_id)
        && accounts[4].data_len() == TRANCHE_VAULT_SIZE
        && accounts[5].is_owned_by(program_id)
        && accounts[5].data_len() == TRANCHE_VAULT_SIZE;

    if is_4tranche_batch {
        let [_a0_global, a1, a2_sitg, a3_tail, a4_mlp, a5_senior, rest @ ..] = accounts else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        let (shares, uv_pks) = {
            let sitg = load_account_ref::<TrancheVaultState>(a2_sitg, program_id)?;
            let m_tail = load_account_ref::<TrancheVaultState>(a3_tail, program_id)?;
            let m_lp = load_account_ref::<TrancheVaultState>(a4_mlp, program_id)?;
            let senior = load_account_ref::<TrancheVaultState>(a5_senior, program_id)?;

            verify_tranche_vault_pda(a2_sitg, TRANCHE_SITG, sitg.bump, program_id)?;
            verify_tranche_vault_pda(a3_tail, TRANCHE_MTAIL, m_tail.bump, program_id)?;
            verify_tranche_vault_pda(a4_mlp, TRANCHE_MLP, m_lp.bump, program_id)?;
            verify_tranche_vault_pda(a5_senior, TRANCHE_MUSD_SENIOR, senior.bump, program_id)?;
            verify_authorized_cpi_or_admin(
                a1,
                global_admin,
                &sitg.authorized_cpi_program,
                &sitg.authorized_cpi_authority,
                true,
            )?;

            let (mut s_sitg, mut s_tail, mut s_mlp, mut s_senior) =
                compute_4tranche_yield_split(args.amount_micro);
            if m_tail.share_epoch != m_tail.active_mint_epoch {
                s_sitg = s_sitg.saturating_add(s_tail);
                s_tail = 0;
            }
            if m_lp.share_epoch != m_lp.active_mint_epoch {
                s_sitg = s_sitg.saturating_add(s_mlp);
                s_mlp = 0;
            }
            if senior.share_epoch != senior.active_mint_epoch {
                s_sitg = s_sitg.saturating_add(s_senior);
                s_senior = 0;
            }

            (
                [s_sitg, s_tail, s_mlp, s_senior],
                [
                    sitg.usdc_token_vault,
                    m_tail.usdc_token_vault,
                    m_lp.usdc_token_vault,
                    senior.usdc_token_vault,
                ],
            )
        };

        if args.amount_micro > 0 {
            let [src_ata, sitg_uv, tail_uv, mlp_uv, senior_uv, tok_prog, ..] = rest else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            if src_ata.key() == global_ins_vault {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            let dst_accts = [sitg_uv, tail_uv, mlp_uv, senior_uv];
            let mut i = 0usize;
            while i < 4 {
                if dst_accts[i].key() != &uv_pks[i] {
                    return Err(ProgramError::InvalidAccountData);
                }
                i += 1;
            }
            {
                let mut sitg = load_account_mut::<TrancheVaultState>(a2_sitg, program_id)?;
                let mut m_tail = load_account_mut::<TrancheVaultState>(a3_tail, program_id)?;
                let mut m_lp = load_account_mut::<TrancheVaultState>(a4_mlp, program_id)?;
                let mut senior = load_account_mut::<TrancheVaultState>(a5_senior, program_id)?;
                if shares[0] > 0 {
                    route_tranche_yield(&mut sitg, shares[0]).map_err(to_program_error)?;
                }
                if shares[1] > 0 {
                    route_tranche_yield(&mut m_tail, shares[1]).map_err(to_program_error)?;
                }
                if shares[2] > 0 {
                    route_tranche_yield(&mut m_lp, shares[2]).map_err(to_program_error)?;
                }
                if shares[3] > 0 {
                    route_tranche_yield(&mut senior, shares[3]).map_err(to_program_error)?;
                }
            }
            let mut j = 0usize;
            while j < 4 {
                transfer_from_caller_usdc_ata(
                    src_ata,
                    dst_accts[j],
                    a1,
                    tok_prog,
                    shares[j],
                    global_ins_vault,
                    global_usdc_mint,
                )?;
                j += 1;
            }
        }
        return Ok(());
    }

    let [_a0_global, a1, a2_vault, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let v_usdc_vault = {
        let vault = load_account_ref::<TrancheVaultState>(a2_vault, program_id)?;
        verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
        verify_authorized_cpi_or_admin(
            a1,
            global_admin,
            &vault.authorized_cpi_program,
            &vault.authorized_cpi_authority,
            true,
        )?;
        if vault.tranche_kind != TRANCHE_SITG && vault.share_epoch != vault.active_mint_epoch {
            return Err(to_program_error(MeridianError::DepositsDisabled));
        }
        vault.usdc_token_vault
    };
    if args.amount_micro > 0 {
        let [src_ata, dst_vault, tok_prog, ..] = rest else {
            return Err(ProgramError::NotEnoughAccountKeys);
        };
        if src_ata.key() == global_ins_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if dst_vault.key() != &v_usdc_vault {
            return Err(ProgramError::InvalidAccountData);
        }
        {
            let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
            route_tranche_yield(&mut vault, args.amount_micro).map_err(to_program_error)?;
        }
        transfer_from_caller_usdc_ata(
            src_ata,
            dst_vault,
            a1,
            tok_prog,
            args.amount_micro,
            global_ins_vault,
            global_usdc_mint,
        )?;
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn waterfall_settle_senior_basis(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ExecuteSafetyWaterfallArgs,
    global_admin: &[u8; 32],
    global_usdc_mint: &[u8; 32],
    global_ins_vault: &[u8; 32],
) -> ProgramResult {
    let [_a0_global, a1, a2_sitg, a3_senior, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let (sitg_bump, sitg_usdc_vault, senior_bump, senior_usdc_vault) = {
        let sitg = load_account_ref::<TrancheVaultState>(a2_sitg, program_id)?;
        let senior = load_account_ref::<TrancheVaultState>(a3_senior, program_id)?;
        verify_tranche_vault_pda(a2_sitg, TRANCHE_SITG, sitg.bump, program_id)?;
        verify_tranche_vault_pda(a3_senior, TRANCHE_MUSD_SENIOR, senior.bump, program_id)?;
        verify_authorized_cpi_or_admin(
            a1,
            global_admin,
            &senior.authorized_cpi_program,
            &senior.authorized_cpi_authority,
            true,
        )?;
        if args.basis_pnl_micro < 0 {
            verify_authorized_cpi_or_admin(
                a1,
                global_admin,
                &sitg.authorized_cpi_program,
                &sitg.authorized_cpi_authority,
                true,
            )?;
        }
        if args.basis_pnl_micro > 0 && senior.share_epoch != senior.active_mint_epoch {
            return Err(to_program_error(MeridianError::DepositsDisabled));
        }
        (
            sitg.bump,
            sitg.usdc_token_vault,
            senior.bump,
            senior.usdc_token_vault,
        )
    };

    if args.basis_pnl_micro > 0 {
        let gain = args.basis_pnl_micro as u64;
        let senior_vault_ata = find_account_by_key(rest, &senior_usdc_vault)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let tok_prog = find_account_by_key(rest, &SPL_TOKEN_PROGRAM_ID)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let mut payer_ata: Option<&AccountInfo> = None;
        for cand in rest {
            if cand.key() == &sitg_usdc_vault
                || cand.key() == &senior_usdc_vault
                || !cand.is_owned_by(&SPL_TOKEN_PROGRAM_ID)
                || !cand.is_writable()
                || cand.data_len() != SPL_TOKEN_ACCOUNT_LEN
            {
                continue;
            }
            payer_ata = Some(cand);
            break;
        }
        let src_ata = payer_ata.ok_or(ProgramError::NotEnoughAccountKeys)?;
        if src_ata.key() == global_ins_vault {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        {
            let mut sitg = load_account_mut::<TrancheVaultState>(a2_sitg, program_id)?;
            let mut senior = load_account_mut::<TrancheVaultState>(a3_senior, program_id)?;
            let _ = settle_senior_basis_shock(&mut sitg, &mut senior, args.basis_pnl_micro)
                .map_err(to_program_error)?;
        }
        return transfer_from_caller_usdc_ata(
            src_ata,
            senior_vault_ata,
            a1,
            tok_prog,
            gain,
            global_ins_vault,
            global_usdc_mint,
        );
    }

    let (sitg_covered, senior_loss) = {
        let mut sitg = load_account_mut::<TrancheVaultState>(a2_sitg, program_id)?;
        let mut senior = load_account_mut::<TrancheVaultState>(a3_senior, program_id)?;
        let out = settle_senior_basis_shock(&mut sitg, &mut senior, args.basis_pnl_micro)
            .map_err(to_program_error)?;
        (
            out.sitg_reserve_used_micro
                .saturating_add(out.sitg_equity_used_micro),
            out.senior_loss_micro,
        )
    };
    // `[S3R2-P0-2]`: Exact 1:1 SPL conservation mirroring `0x25:0` (`waterfall_absorb_bad_debt`):
    // transfer BOTH `sitg_covered` (from `sitg_usdc_vault`) AND `senior_loss` (from `senior_usdc_vault`)
    // into `global.insurance_vault` so `realized_equity_micro == usdc_token_vault.amount` holds
    // across SITG-only absorption, partial Senior loss, and full Senior wipeout!
    if sitg_covered > 0 || senior_loss > 0 {
        let ins_vault = find_account_by_key(rest, global_ins_vault)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        let tok_prog = find_account_by_key(rest, &SPL_TOKEN_PROGRAM_ID)
            .ok_or(ProgramError::NotEnoughAccountKeys)?;
        verify_token_program(tok_prog)?;
        if &read_spl_token_mint(ins_vault)? != global_usdc_mint {
            return Err(ProgramError::InvalidAccountData);
        }

        let transfers = [
            (
                sitg_covered,
                TRANCHE_SITG,
                sitg_bump,
                sitg_usdc_vault,
                a2_sitg,
            ),
            (
                senior_loss,
                TRANCHE_MUSD_SENIOR,
                senior_bump,
                senior_usdc_vault,
                a3_senior,
            ),
        ];
        for (loss_amt, kind, tv_bump, uv_pk, tv_acct) in transfers {
            if loss_amt == 0 {
                continue;
            }
            let src_uv = find_account_by_key(rest, &uv_pk)
                .ok_or(ProgramError::NotEnoughAccountKeys)?;
            if src_uv.key() == ins_vault.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            if &read_spl_token_mint(src_uv)? != global_usdc_mint {
                return Err(ProgramError::InvalidAccountData);
            }
            let kb = [kind];
            let sb = [tv_bump];
            let seeds = [
                Seed::from(SEED_TRANCHE_VAULT),
                Seed::from(kb.as_slice()),
                Seed::from(sb.as_slice()),
            ];
            transfer_tokens_pda_signed(src_uv, ins_vault, tv_acct, tok_prog, loss_amt, &seeds)?;
        }
    }
    Ok(())
}

#[inline(never)]
pub fn process_execute_safety_waterfall(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;

    let args = decode_packed_svm::<meridian_core::ExecuteSafetyWaterfallArgs>(payload)?;
    let (global_admin, global_usdc_mint, global_ins_vault, now_ts_s) = {
        let g = load_verified_global_ref(a0, program_id)?;
        (
            g.admin_authority,
            g.usdc_mint,
            g.insurance_vault,
            read_clock_unix_timestamp(g.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };

    match args.sub_op {
        WATERFALL_SUBOP_ABSORB_BAD_DEBT => waterfall_absorb_bad_debt(
            program_id,
            accounts,
            &args,
            &global_admin,
            &global_usdc_mint,
            &global_ins_vault,
            now_ts_s,
        ),
        WATERFALL_SUBOP_ROUTE_YIELD => waterfall_route_yield(
            program_id,
            accounts,
            &args,
            &global_admin,
            &global_usdc_mint,
            &global_ins_vault,
        ),
        WATERFALL_SUBOP_SETTLE_SENIOR_BASIS => waterfall_settle_senior_basis(
            program_id,
            accounts,
            &args,
            &global_admin,
            &global_usdc_mint,
            &global_ins_vault,
        ),
        WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY => {
            if a1.key() != &global_admin {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            let [_, _, a2_cluster, rest @ ..] = accounts else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            let mut cluster = load_account_mut::<CorrelationClusterState>(a2_cluster, program_id)?;
            verify_correlation_cluster_pda(
                a2_cluster,
                cluster.cluster_id,
                cluster.bump,
                program_id,
            )?;
            if args.amount_micro > 0 {
                cluster.endogenous_group_iv_bps = args.amount_micro.min(u16::MAX as u64) as u16;
            }
            if args.stress_mode_flag != 0 {
                cluster.flags |= CLUSTER_FLAG_ANOMALY_HALT;
            } else {
                cluster.flags &= !(CLUSTER_FLAG_ANOMALY_HALT | CLUSTER_FLAG_FROZEN);
            }
            cluster.last_update_ts_s = now_ts_s;

            for acct in rest {
                if !acct.is_owned_by(program_id) || !acct.is_writable() {
                    continue;
                }
                if acct.data_len() == MARKET_RISK_LEDGER_SIZE {
                    let mut l = load_account_mut::<MarketRiskLedger>(acct, program_id)?;
                    verify_market_risk_ledger_pda(acct, l.market_id, l.bump, program_id)?;
                    l.in_anomaly_cooldown = if args.stress_mode_flag != 0 { 1 } else { 0 };
                    if l.in_anomaly_cooldown != 0 {
                        l.anomaly_cooldown_until_ts_s = now_ts_s.saturating_add(ANOMALY_WINDOW_SEC);
                    } else {
                        l.anomaly_cooldown_until_ts_s = 0;
                    }
                } else if acct.data_len() == TRANCHE_VAULT_SIZE {
                    let mut v = load_account_mut::<TrancheVaultState>(acct, program_id)?;
                    verify_tranche_vault_pda(acct, v.tranche_kind, v.bump, program_id)?;
                    v.in_stress_mode = if args.stress_mode_flag != 0 { 1 } else { 0 };
                    if args.amount_micro > 0 {
                        v.endogenous_group_iv_bps = args.amount_micro.min(u32::MAX as u64) as u32;
                    }
                }
            }
            Ok(())
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}

// ============================================================================
// OPCODE 0x35: `ManageTrancheVault`
// ============================================================================

#[inline(never)]
fn tranche_deposit(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageTrancheVaultArgs,
    global_pause_flags: u8,
    global_usdc_mint: &[u8; 32],
) -> ProgramResult {
    if (global_pause_flags & PAUSE_FLAG_NEW_ORDERS) != 0 {
        return Err(to_program_error(MeridianError::GlobalPaused));
    }
    let [_, a1_user, a2_vault, a3_user_usdc, a4_vault_usdc, a5_rec_mint, a6_user_rec, a7_tok, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a1_user)?;

    let (v_kind, v_bump, minted_shares) = {
        let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
        verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
        if vault.tranche_kind != args.tranche_kind {
            return Err(to_program_error(MeridianError::InvalidTrancheKind));
        }
        if a4_vault_usdc.key() != &vault.usdc_token_vault {
            return Err(ProgramError::InvalidAccountData);
        }
        if a5_rec_mint.key() != &vault.receipt_mint || vault.receipt_mint == [0u8; 32] {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        if &read_spl_token_mint(a3_user_usdc)? != global_usdc_mint
            || &read_spl_token_mint(a4_vault_usdc)? != global_usdc_mint
        {
            return Err(ProgramError::InvalidAccountData);
        }
        if read_spl_token_mint(a6_user_rec)? != vault.receipt_mint {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        let shares = apply_tranche_deposit(
            &mut vault,
            args.amount_or_shares,
            args.min_shares_or_assets_out,
        )
        .map_err(to_program_error)?;
        (vault.tranche_kind, vault.bump, shares)
    };

    transfer_tokens_from_user(
        a3_user_usdc,
        a4_vault_usdc,
        a1_user,
        a7_tok,
        args.amount_or_shares,
    )?;

    let kb = [v_kind];
    let sb = [v_bump];
    let seeds = [
        Seed::from(SEED_TRANCHE_VAULT),
        Seed::from(kb.as_slice()),
        Seed::from(sb.as_slice()),
    ];
    mint_tokens_pda_signed(
        a5_rec_mint,
        a6_user_rec,
        a2_vault,
        a7_tok,
        minted_shares,
        &seeds,
    )
}

#[inline(never)]
fn tranche_request_withdraw(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageTrancheVaultArgs,
    now_ts_s: i64,
) -> ProgramResult {
    let [_, a1_user, a2_vault, a3_ticket, a4_user_rec, a5_escrow, a6_tok, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a1_user)?;
    require_writable(a3_ticket)?;

    if (args.amount_or_shares as u128) <= DUST_SWEEP_SHARES {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }

    let (t_bump, req_shares) = {
        let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
        verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
        if vault.tranche_kind != args.tranche_kind || vault.tranche_kind == TRANCHE_SITG {
            return Err(to_program_error(MeridianError::InvalidTrancheKind));
        }
        if vault.realized_equity_micro <= 0 {
            return Err(to_program_error(MeridianError::InsufficientVaultLiquidity));
        }
        if vault.share_epoch != vault.active_mint_epoch {
            return Err(to_program_error(MeridianError::DepositsDisabled));
        }
        if args.ticket_id != vault.next_ticket_id {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        let _ = verify_tranche_queue_escrow_pda(a5_escrow, &vault, program_id)?;
        if read_spl_token_mint(a4_user_rec)? != vault.receipt_mint
            || read_spl_token_mint(a5_escrow)? != vault.receipt_mint
        {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        let tb = verify_withdraw_ticket_pda(
            a3_ticket,
            a2_vault.key(),
            a1_user.key(),
            args.ticket_id,
            args.bump,
            program_id,
        )?;
        if a3_ticket.is_owned_by(program_id)
            && a3_ticket.data_len() == WITHDRAW_TICKET_SIZE
            && peek_account_discriminator(a3_ticket)? != 0
        {
            return Err(ProgramError::AccountAlreadyInitialized);
        }
        let req_s = args.amount_or_shares;
        vault.next_ticket_id = vault.next_ticket_id.saturating_add(1);
        vault.queued_shares_total = vault.queued_shares_total.saturating_add(req_s as u128);
        vault.total_tickets_active = vault.total_tickets_active.saturating_add(1);
        (tb, req_s)
    };

    let tid_le = args.ticket_id.to_le_bytes();
    alloc_pda_with_bump(
        a1_user,
        a3_ticket,
        accounts,
        program_id,
        &[
            SEED_WITHDRAW_TICKET,
            a2_vault.key().as_slice(),
            a1_user.key().as_slice(),
            tid_le.as_slice(),
        ],
        t_bump,
        WITHDRAW_TICKET_SIZE,
    )?;

    transfer_tokens_from_user(a4_user_rec, a5_escrow, a1_user, a6_tok, req_shares)?;

    let vault_ro = load_account_ref::<TrancheVaultState>(a2_vault, program_id)?;
    let mut ticket = init_account_zero_copy::<WithdrawNoticeTicket>(a3_ticket, program_id)?;
    ticket.tranche_vault = *a2_vault.key();
    ticket.owner = *a1_user.key();
    ticket.shares = AlignedU128::from_u128(req_shares as u128);
    ticket.ticket_id = args.ticket_id;
    ticket.requested_ts_s = now_ts_s;
    ticket.earliest_settle_ts_s = now_ts_s.saturating_add(vault_ro.notice_sec as i64);
    ticket.share_epoch_at_req = vault_ro.share_epoch;
    ticket.tranche_kind = vault_ro.tranche_kind;
    ticket.bump = t_bump;
    ticket.status = TICKET_STATUS_PENDING;
    Ok(())
}

#[inline(never)]
fn tranche_execute_or_prune_withdraw(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageTrancheVaultArgs,
    global_pause_flags: u8,
    global_usdc_mint: &[u8; 32],
    now_ts_s: i64,
    prune_only: bool,
) -> ProgramResult {
    let [_, a1, a2_vault, a3_ticket, a4_escrow, a5_rec_mint, a6_vault_usdc, a7_owner_usdc, a8_tok, ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };

    let liquid_usdc = read_token_balance(a6_vault_usdc)?;
    let (v_kind, v_bump, burn_shares, net_payout) = {
        let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
        let mut ticket = load_account_mut::<WithdrawNoticeTicket>(a3_ticket, program_id)?;
        if !prune_only && a1.key() != &ticket.owner {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
        verify_withdraw_ticket_pda(
            a3_ticket,
            a2_vault.key(),
            &ticket.owner,
            ticket.ticket_id,
            ticket.bump,
            program_id,
        )?;
        if ticket.tranche_vault != *a2_vault.key() {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        let _ = verify_tranche_queue_escrow_pda(a4_escrow, &vault, program_id)?;
        if a5_rec_mint.key() != &vault.receipt_mint {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        if a6_vault_usdc.key() != &vault.usdc_token_vault {
            return Err(ProgramError::InvalidAccountData);
        }

        let quote =
            compute_tranche_withdraw_quote_and_haircut(&vault, &ticket, liquid_usdc, now_ts_s)
                .map_err(to_program_error)?;

        if prune_only && !quote.is_swept_stale_or_dust {
            return Err(to_program_error(MeridianError::WithdrawNoticeNotMatured));
        }
        if !quote.is_swept_stale_or_dust {
            if (global_pause_flags & PAUSE_FLAG_WITHDRAWALS) != 0 {
                return Err(to_program_error(MeridianError::GlobalPaused));
            }
            if quote.net_payout_micro < args.min_shares_or_assets_out {
                return Err(to_program_error(MeridianError::SlippageExceeded));
            }
            let (dest_mint, dest_owner) = read_spl_token_mint_and_owner(a7_owner_usdc)?;
            if &dest_mint != global_usdc_mint || dest_owner != ticket.owner {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
        }

        let burn_u64 = u64::try_from(quote.settle_shares)
            .map_err(|_| to_program_error(MeridianError::MathOverflow))?;
        apply_tranche_withdraw_settlement(&mut vault, &mut ticket, &quote);
        (
            vault.tranche_kind,
            vault.bump,
            burn_u64,
            quote.net_payout_micro,
        )
    };

    let kb = [v_kind];
    let sb = [v_bump];
    let seeds = [
        Seed::from(SEED_TRANCHE_VAULT),
        Seed::from(kb.as_slice()),
        Seed::from(sb.as_slice()),
    ];
    if burn_shares > 0 {
        burn_tokens_pda_signed(
            a4_escrow,
            a5_rec_mint,
            a2_vault,
            a8_tok,
            burn_shares,
            &seeds,
        )?;
    }
    if net_payout > 0 {
        transfer_tokens_pda_signed(
            a6_vault_usdc,
            a7_owner_usdc,
            a2_vault,
            a8_tok,
            net_payout,
            &seeds,
        )?;
    }
    Ok(())
}

/// `[S3-P0-1]`: Admin-only post-wipe `share_epoch` mint & queue escrow rotation (`0x35` sub-op `6`).
/// Permanently invalidates old-epoch SPL receipt tokens across `0x35` & `0x4B` and opens fresh 1:1 deposits.
/// Accounts:
/// `[0] GlobalConfig (ro)`, `[1] admin_authority (S, W)`, `[2] TrancheVaultState PDA (W)`,
/// `[3] new_receipt_mint PDA (W)`, `[4] new_queue_escrow SPL PDA (W)`,
/// `[5] SPL_TOKEN_PROGRAM_ID (ro)`, optional `[6] SYSTEM_PROGRAM_ID (ro)`
#[inline(never)]
fn tranche_rotate_epoch_mint(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageTrancheVaultArgs,
    global_admin: &[u8; 32],
) -> ProgramResult {
    let [a0_global, a1_admin, a2_vault, a3_new_mint, a4_new_escrow, a5_tok, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if a1_admin.key() != global_admin {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    require_writable(a1_admin)?;
    require_writable(a2_vault)?;
    require_writable(a3_new_mint)?;
    require_writable(a4_new_escrow)?;
    verify_token_program(a5_tok)?;
    if a3_new_mint.key() == a4_new_escrow.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }

    let (kind, target_epoch, rm_bump, qe_bump) = {
        let vault = load_account_ref::<TrancheVaultState>(a2_vault, program_id)?;
        verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
        if vault.tranche_kind != args.tranche_kind || vault.tranche_kind == TRANCHE_SITG {
            return Err(to_program_error(MeridianError::InvalidTrancheKind));
        }
        if vault.realized_equity_micro != 0
            || vault.share_epoch == 0
            || vault.share_epoch <= vault.active_mint_epoch
            || vault.queued_shares_total.to_u128() != 0
            || vault.total_tickets_active != 0
            || vault.locked_exposure_micro != 0
            || vault.senior_loan_to_mlp_micro != 0
            || vault.senior_basis_notional_micro != 0
        {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }
        if a3_new_mint.key() == &vault.receipt_mint {
            return Err(to_program_error(MeridianError::DuplicateAccountAlias));
        }
        let kb = [vault.tranche_kind];
        let ep_le = vault.share_epoch.to_le_bytes();
        let r_b = verify_pda_canonical_or_bump(
            a3_new_mint,
            &[SEED_TRANCHE_RECEIPT_MINT, kb.as_slice(), ep_le.as_slice()],
            args.bump,
            program_id,
        )?;
        let q_b = verify_pda_canonical_or_bump(
            a4_new_escrow,
            &[SEED_TRANCHE_QUEUE_ESCROW, kb.as_slice(), ep_le.as_slice()],
            args._pad[0],
            program_id,
        )?;
        (vault.tranche_kind, vault.share_epoch, r_b, q_b)
    };

    let sys_prog = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID).unwrap_or(a0_global);
    let kb = [kind];
    let ep_le = target_epoch.to_le_bytes();
    let rm_bump_b = [rm_bump];
    let rm_seeds = [
        Seed::from(SEED_TRANCHE_RECEIPT_MINT),
        Seed::from(kb.as_slice()),
        Seed::from(ep_le.as_slice()),
        Seed::from(rm_bump_b.as_slice()),
    ];
    ensure_spl_mint_pda_initialized(
        a1_admin,
        a3_new_mint,
        a2_vault.key(),
        6,
        a5_tok,
        sys_prog,
        &rm_seeds,
    )?;

    let (dec, sup, opt_auth) = read_spl_mint_info(a3_new_mint)?;
    if dec != 6 || sup != 0 || opt_auth.as_ref() != Some(a2_vault.key()) {
        return Err(ProgramError::InvalidAccountData);
    }

    let qe_bump_b = [qe_bump];
    let qe_seeds = [
        Seed::from(SEED_TRANCHE_QUEUE_ESCROW),
        Seed::from(kb.as_slice()),
        Seed::from(ep_le.as_slice()),
        Seed::from(qe_bump_b.as_slice()),
    ];
    ensure_spl_account3_pda_initialized(
        a1_admin,
        a4_new_escrow,
        a3_new_mint,
        a2_vault.key(),
        a5_tok,
        sys_prog,
        &qe_seeds,
    )?;

    let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
    vault.receipt_mint = *a3_new_mint.key();
    vault.queue_escrow_ata = *a4_new_escrow.key();
    vault.receipt_mint_bump = rm_bump;
    vault.queue_escrow_bump = qe_bump;
    vault.active_mint_epoch = target_epoch;
    vault.total_shares = AlignedU128::ZERO;
    vault.queued_shares_total = AlignedU128::ZERO;
    vault.unrealized_pnl_inv_micro = 0;
    vault.pending_loss_reserve_micro = 0;
    vault.peak_equity_24h_micro = 0;
    vault.realized_loss_24h_micro = 0;
    vault.epoch_outflow_used_micro = 0;
    vault.sitg_basis_reserve_micro = 0;
    vault.in_stress_mode = 0;
    vault.allow_deposit = 1;
    Ok(())
}

#[inline(never)]
pub fn process_manage_tranche_vault(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;

    let args = decode_packed_svm::<meridian_core::ManageTrancheVaultArgs>(payload)?;
    let (global_admin, global_usdc_mint, pause_flags, now_ts_s) = {
        let g = load_verified_global_ref(a0, program_id)?;
        (
            g.admin_authority,
            g.usdc_mint,
            g.global_pause_flags,
            read_clock_unix_timestamp(g.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };

    match args.sub_op {
        TRANCHE_SUBOP_DEPOSIT => {
            tranche_deposit(program_id, accounts, &args, pause_flags, &global_usdc_mint)
        }
        TRANCHE_SUBOP_REQUEST_WITHDRAW => {
            tranche_request_withdraw(program_id, accounts, &args, now_ts_s)
        }
        TRANCHE_SUBOP_EXECUTE_WITHDRAW => tranche_execute_or_prune_withdraw(
            program_id,
            accounts,
            &args,
            pause_flags,
            &global_usdc_mint,
            now_ts_s,
            false,
        ),
        TRANCHE_SUBOP_PRUNE_STALE_OR_DUST => tranche_execute_or_prune_withdraw(
            program_id,
            accounts,
            &args,
            pause_flags,
            &global_usdc_mint,
            now_ts_s,
            true,
        ),
        TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI => {
            let [_, _, a2_vault, rest @ ..] = accounts else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
            verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
            verify_authorized_cpi_or_admin(
                a1,
                &global_admin,
                &vault.authorized_cpi_program,
                &vault.authorized_cpi_authority,
                true,
            )?;

            match args.ticket_id {
                0 => {
                    if vault.tranche_kind == TRANCHE_MUSD_SENIOR {
                        return Err(to_program_error(MeridianError::InvalidTrancheKind));
                    }
                    // Lock exposure respecting max_util_cap_bps
                    let next_locked = vault
                        .locked_exposure_micro
                        .checked_add(args.amount_or_shares)
                        .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
                    let eq = vault.realized_equity_micro.max(0) as u128;
                    let max_exp =
                        mul_div_u128_floor_svm(eq, vault.max_util_cap_bps as u128, BPS_SCALE_U128);
                    if vault.max_util_cap_bps > 0 && (next_locked as u128) > max_exp {
                        return Err(to_program_error(MeridianError::VaultVaRCapExceeded));
                    }
                    vault.locked_exposure_micro = next_locked;
                }
                1 => {
                    if vault.tranche_kind == TRANCHE_MUSD_SENIOR {
                        return Err(to_program_error(MeridianError::InvalidTrancheKind));
                    }
                    // Release exposure
                    vault.locked_exposure_micro = vault
                        .locked_exposure_micro
                        .saturating_sub(args.amount_or_shares);
                }
                2 => {
                    // Update mLP instant cancelable CLOB cash backing Senior loan covenant
                    if vault.tranche_kind != TRANCHE_MLP {
                        return Err(to_program_error(MeridianError::InvalidTrancheKind));
                    }
                    vault.instant_cancelable_clob_cash_micro = args.amount_or_shares;
                }
                3 => {
                    // Set Senior -> mLP loan enforcing `<= 13.2%` Senior equity & `<= 85%` cancelable CLOB cash,
                    // plus optional SOL basis deployment enforcing `<= 15.0%` Senior equity & T-bill mode gate.
                    if vault.tranche_kind != TRANCHE_MUSD_SENIOR {
                        return Err(to_program_error(MeridianError::InvalidTrancheKind));
                    }
                    let Some(a3_mlp) = rest.first() else {
                        return Err(ProgramError::NotEnoughAccountKeys);
                    };
                    let m_lp = load_account_ref::<TrancheVaultState>(a3_mlp, program_id)?;
                    verify_tranche_vault_pda(a3_mlp, TRANCHE_MLP, m_lp.bump, program_id)?;
                    check_senior_to_mlp_covenant(&vault, &m_lp, args.amount_or_shares)
                        .map_err(to_program_error)?;
                    let prev_locked = vault.locked_exposure_micro;
                    let prev_loan = vault.senior_loan_to_mlp_micro;
                    vault.locked_exposure_micro = prev_locked
                        .saturating_sub(prev_loan)
                        .saturating_add(args.amount_or_shares);
                    vault.senior_loan_to_mlp_micro = args.amount_or_shares;
                    if args.extra_u64 > 0 || args.min_shares_or_assets_out == 1 {
                        if let Err(e) = check_senior_basis_covenant(&vault, args.extra_u64) {
                            vault.locked_exposure_micro = prev_locked;
                            vault.senior_loan_to_mlp_micro = prev_loan;
                            return Err(to_program_error(e));
                        }
                        vault.locked_exposure_micro = vault
                            .locked_exposure_micro
                            .saturating_sub(vault.senior_basis_notional_micro)
                            .saturating_add(args.extra_u64);
                        vault.senior_basis_notional_micro = args.extra_u64;
                    }
                }
                4 => {
                    // Standalone Senior Native SOL delta-neutral basis deploy/unwind enforcing
                    // `<= 15.0%` equity cap, `<= 28.2%` total util cap, and 72h EMA T-bill switch gate.
                    if vault.tranche_kind != TRANCHE_MUSD_SENIOR {
                        return Err(to_program_error(MeridianError::InvalidTrancheKind));
                    }
                    check_senior_basis_covenant(&vault, args.amount_or_shares)
                        .map_err(to_program_error)?;
                    vault.locked_exposure_micro = vault
                        .locked_exposure_micro
                        .saturating_sub(vault.senior_basis_notional_micro)
                        .saturating_add(args.amount_or_shares);
                    vault.senior_basis_notional_micro = args.amount_or_shares;
                }
                _ => return Err(to_program_error(MeridianError::InvalidLeverageParameters)),
            }
            Ok(())
        }
        TRANCHE_SUBOP_UPDATE_GATE_AND_IV => {
            let [_, _, a2_vault, ..] = accounts else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            let mut vault = load_account_mut::<TrancheVaultState>(a2_vault, program_id)?;
            verify_tranche_vault_pda(a2_vault, vault.tranche_kind, vault.bump, program_id)?;
            verify_authorized_cpi_or_admin(
                a1,
                &global_admin,
                &vault.authorized_cpi_program,
                &vault.authorized_cpi_authority,
                true,
            )?;
            if args.ticket_id == TRANCHE_ADMIN_SET_TVL_CAP {
                if a1.key() != &global_admin {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
                if vault.tranche_kind != args.tranche_kind {
                    return Err(to_program_error(MeridianError::InvalidTrancheKind));
                }
                vault.deposit_tvl_cap_micro = args.amount_or_shares;
                return Ok(());
            }
            if args.ticket_id == 2 {
                // Blueprint §4 Senior 72h basis funding EMA & 4.20% T-bill switch
                let observed_apr_bps = (args.min_shares_or_assets_out as i64)
                    .clamp(i32::MIN as i64, i32::MAX as i64)
                    as i32;
                let _ = update_senior_basis_ema_and_tbill_switch(
                    &mut vault,
                    observed_apr_bps,
                    now_ts_s,
                )
                .map_err(to_program_error)?;
                return Ok(());
            }
            if args.extra_u64 > 0 {
                vault.endogenous_group_iv_bps = args.extra_u64.min(u32::MAX as u64) as u32;
            }
            vault.in_stress_mode = if args.amount_or_shares != 0 { 1 } else { 0 };
            if args.ticket_id == 1
                && a1.key() == &global_admin
                && vault.tranche_kind != TRANCHE_SITG
            {
                let want_enable = args.min_shares_or_assets_out != 0;
                if want_enable
                    && ((vault.realized_equity_micro <= 0 && vault.total_shares.to_u128() > 0)
                        || vault.share_epoch != vault.active_mint_epoch)
                {
                    return Err(to_program_error(MeridianError::DepositsDisabled));
                }
                vault.allow_deposit = if want_enable { 1 } else { 0 };
            }
            Ok(())
        }
        TRANCHE_SUBOP_ROTATE_EPOCH_MINT => {
            tranche_rotate_epoch_mint(program_id, accounts, &args, &global_admin)
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}

// ============================================================================
// OPCODE 0x4B: `ManageCollateralExt`
// ============================================================================

#[inline(never)]
fn coll_ext_pledge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageCollateralExtArgs,
) -> ProgramResult {
    let [a0_global, a1_signer, a2_margin, a3_coll_ext, a4_mint, a5_source, a6_user_ata, a7_vault_ata, a8_tok, trailing @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_writable(a1_signer)?;
    require_writable(a3_coll_ext)?;
    require_writable(a6_user_ata)?;
    require_writable(a7_vault_ata)?;
    if a6_user_ata.key() == a7_vault_ata.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }

    if args.amount == 0 {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    let (oracle, now_ts_s) = {
        let global = load_verified_global_ref(a0_global, program_id)?;
        (
            snapshot_global_oracle(&global),
            read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };

    let ce_bump = verify_collateral_ext_pda(a3_coll_ext, a2_margin.key(), args.bump, program_id)?;
    let cv_bump =
        verify_collateral_vault_pda(a7_vault_ata, a4_mint.key(), args.vault_bump, program_id)?;

    {
        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        for acct in trailing {
            if acct.is_owned_by(program_id)
                && acct.data_len() == MARKET_STATE_SIZE
                && peek_account_discriminator(acct)? == DISC_MARKET_STATE
            {
                extra_mkt_guards.push(load_verified_market_ref(acct, program_id)?)?;
            }
        }
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_len = extra_mkt_guards.len();
        for (dst, g) in em_storage
            .iter_mut()
            .zip(extra_mkt_guards.as_slice().iter())
        {
            dst.write(&**g);
        }
        let extra_refs: &[&MarketState] = unsafe {
            core::slice::from_raw_parts(em_storage.as_ptr().cast::<&MarketState>(), extra_len)
        };
        let margin = load_verified_margin_mut(a2_margin, program_id)?;
        verify_trader_or_delegate(a1_signer, &margin)?;
        if margin.has_active_micro_perp_slot(extra_refs)
            || margin.bound_pre_grad_micro_market_id(extra_refs).is_some()
        {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
    }

    alloc_pda_with_bump(
        a1_signer,
        a3_coll_ext,
        accounts,
        program_id,
        &[SEED_COLLATERAL_EXT, a2_margin.key().as_slice()],
        ce_bump,
        COLLATERAL_EXT_SIZE,
    )?;

    let sys_prog = find_account_by_key(accounts, &SYSTEM_PROGRAM_ID).unwrap_or(a0_global);
    let cv_bump_b = [cv_bump];
    let cv_seeds = [
        Seed::from(SEED_COLLATERAL_VAULT),
        Seed::from(a4_mint.key().as_slice()),
        Seed::from(cv_bump_b.as_slice()),
    ];
    ensure_spl_account3_pda_initialized(
        a1_signer,
        a7_vault_ata,
        a4_mint,
        a0_global.key(),
        a8_tok,
        sys_prog,
        &cv_seeds,
    )?;

    let (decimals, _, _) = read_spl_mint_info(a4_mint)?;
    if &read_spl_token_mint(a6_user_ata)? != a4_mint.key() {
        return Err(ProgramError::InvalidAccountData);
    }
    let (v_mint, v_owner) = read_spl_token_mint_and_owner(a7_vault_ata)?;
    if &v_mint != a4_mint.key() || &v_owner != a0_global.key() {
        return Err(ProgramError::InvalidAccountData);
    }

    let (next_pledged, val, applied_hc) = {
        let coll_ext = init_account_zero_copy::<CollateralExt>(a3_coll_ext, program_id)?;
        if coll_ext.margin_account != [0u8; 32] && &coll_ext.margin_account != a2_margin.key() {
            return Err(to_program_error(MeridianError::UnauthorizedCaller));
        }
        if coll_ext.pledged_amount > 0
            && (&coll_ext.receipt_mint != a4_mint.key()
                || &coll_ext.source_state != a5_source.key()
                || coll_ext.source_kind != args.source_kind)
        {
            return Err(to_program_error(MeridianError::CollateralPledgeActive));
        }
        let next_p = coll_ext
            .pledged_amount
            .checked_add(args.amount)
            .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
        let (v, _gross, hc) = evaluate_collateral_source_value(
            program_id,
            &oracle,
            now_ts_s,
            None,
            trailing,
            a5_source,
            args.source_kind,
            a4_mint.key(),
            next_p,
            decimals,
            args.haircut_bps_hint,
            true,
        )?;
        (next_p, v, hc)
    };

    transfer_tokens_from_user(a6_user_ata, a7_vault_ata, a1_signer, a8_tok, args.amount)?;

    let mut coll_ext = load_account_mut::<CollateralExt>(a3_coll_ext, program_id)?;
    coll_ext.margin_account = *a2_margin.key();
    coll_ext.receipt_mint = *a4_mint.key();
    coll_ext.source_state = *a5_source.key();
    coll_ext.pledged_amount = next_pledged;
    coll_ext.collateral_value_micro = val;
    coll_ext.haircut_bps = applied_hc;
    coll_ext.source_kind = args.source_kind;
    coll_ext.bump = ce_bump;
    coll_ext.vault_bump = cv_bump;
    coll_ext.receipt_decimals = decimals;
    sync_collateral_ext_flags(&mut coll_ext);

    let mut margin = load_verified_margin_mut(a2_margin, program_id)?;
    margin.set_collateral_ext_pledge(true, val);
    Ok(())
}

#[inline(never)]
fn coll_ext_unpledge(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageCollateralExtArgs,
) -> ProgramResult {
    let [a0_global, a1_signer, a2_margin, a3_coll_ext, a4_mint, a5_source, a6_user_ata, a7_vault_ata, a8_tok, trailing @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.amount == 0 {
        return Err(to_program_error(MeridianError::InvalidLeverageParameters));
    }
    require_writable(a3_coll_ext)?;
    require_writable(a6_user_ata)?;
    require_writable(a7_vault_ata)?;
    if a6_user_ata.key() == a7_vault_ata.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }

    let (global_bump, next_pledged, next_val, next_hc) = {
        let global = load_verified_global_ref(a0_global, program_id)?;
        if (global.global_pause_flags & PAUSE_FLAG_WITHDRAWALS) != 0 {
            return Err(to_program_error(MeridianError::GlobalPaused));
        }
        let mut margin = load_verified_margin_mut(a2_margin, program_id)?;
        verify_strict_margin_owner(a1_signer, &margin)?;
        margin.sync_active_masks();

        let coll_ext = load_account_mut::<CollateralExt>(a3_coll_ext, program_id)?;
        verify_collateral_ext_pda(a3_coll_ext, a2_margin.key(), coll_ext.bump, program_id)?;
        let _ = verify_collateral_vault_pda(
            a7_vault_ata,
            a4_mint.key(),
            coll_ext.vault_bump,
            program_id,
        )?;
        if &coll_ext.margin_account != a2_margin.key()
            || &coll_ext.receipt_mint != a4_mint.key()
            || &coll_ext.source_state != a5_source.key()
        {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        if coll_ext.pledged_amount < args.amount {
            return Err(to_program_error(MeridianError::InsufficientMargin));
        }
        if &read_spl_token_mint(a6_user_ata)? != a4_mint.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        let (v_mint, v_owner) = read_spl_token_mint_and_owner(a7_vault_ata)?;
        if &v_mint != a4_mint.key() || &v_owner != a0_global.key() {
            return Err(ProgramError::InvalidAccountData);
        }

        let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000));
        let oracle = snapshot_global_oracle(&global);
        let rem_pledged = coll_ext.pledged_amount - args.amount;
        let (rem_val, _rem_gross, rem_hc) = evaluate_collateral_source_value(
            program_id,
            &oracle,
            now_ts_s,
            None,
            trailing,
            a5_source,
            coll_ext.source_kind,
            a4_mint.key(),
            rem_pledged,
            coll_ext.receipt_decimals,
            args.haircut_bps_hint.max(coll_ext.haircut_bps),
            false,
        )?;

        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        load_trailing_markets_skip_coll(trailing, program_id, &mut extra_mkt_guards)?;
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_len = extra_mkt_guards.len();
        for (dst, g) in em_storage
            .iter_mut()
            .zip(extra_mkt_guards.as_slice().iter())
        {
            dst.write(&**g);
        }
        let extra_refs: &[&MarketState] = unsafe {
            core::slice::from_raw_parts(em_storage.as_ptr().cast::<&MarketState>(), extra_len)
        };

        meridian_core::clearing::clear_expired_anomaly_profit_slots(
            &mut margin,
            extra_refs,
            now_ts_s,
        );
        meridian_core::clearing::verify_complete_active_markets_with_anomaly(
            &margin, extra_refs, true,
        )
        .map_err(to_program_error)?;

        if margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro) < 0 {
            return Err(to_program_error(MeridianError::InsufficientMargin));
        }

        #[cfg(target_os = "solana")]
        if margin.active_perp_mask != 0
            || margin.active_outcome_mask != 0
            || margin.usdc_balance_micro < 0
        {
            let require_sol = margin.sol_lamports > 0 || margin.jitosol_lamports > 0;
            crate::processor::verify_sbf_oracle_freshness_with_primary(
                &global,
                now_ts_s,
                &[],
                extra_refs,
                require_sol,
            )?;
        }

        let (_, eq_after, req_after, _) =
            meridian_core::clearing::evaluate_margin_account_span_health_with_markets(
                &global, &margin, extra_refs, now_ts_s, false,
            );
        let eq_with_coll = eq_after.saturating_add(rem_val.min(i64::MAX as u64) as i64);
        let h_with_coll = compute_account_health_bps(eq_with_coll, 0, 0, req_after);
        if eq_with_coll < 0 || h_with_coll < 10_000 {
            return Err(to_program_error(MeridianError::InsufficientMargin));
        }

        (global.bump, rem_pledged, rem_val, rem_hc)
    };

    transfer_from_global_vault_signed(
        a7_vault_ata,
        a6_user_ata,
        a0_global,
        a8_tok,
        args.amount,
        global_bump,
    )?;

    let mut coll_ext = load_account_mut::<CollateralExt>(a3_coll_ext, program_id)?;
    let mut margin = load_verified_margin_mut(a2_margin, program_id)?;
    coll_ext.pledged_amount = next_pledged;
    coll_ext.collateral_value_micro = next_val;
    coll_ext.haircut_bps = next_hc;
    if next_pledged == 0 {
        coll_ext.receipt_mint = [0u8; 32];
        coll_ext.source_state = [0u8; 32];
        coll_ext.source_kind = 0;
    }
    sync_collateral_ext_flags(&mut coll_ext);
    margin.set_collateral_ext_pledge(next_pledged > 0, next_val);
    Ok(())
}

#[inline(never)]
fn coll_ext_refresh_valuation(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let [a0_global, _a1_caller, a2_margin, a3_coll_ext, a4_mint, a5_source, trailing @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    let global = load_verified_global_ref(a0_global, program_id)?;
    let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000));
    let oracle = snapshot_global_oracle(&global);
    let mut margin = load_verified_margin_mut(a2_margin, program_id)?;
    let mut coll_ext = load_account_mut::<CollateralExt>(a3_coll_ext, program_id)?;
    verify_collateral_ext_pda(a3_coll_ext, a2_margin.key(), coll_ext.bump, program_id)?;
    if &coll_ext.margin_account != a2_margin.key() {
        return Err(to_program_error(MeridianError::UnauthorizedCaller));
    }
    if coll_ext.pledged_amount == 0 {
        sync_collateral_ext_flags(&mut coll_ext);
        margin.set_collateral_ext_pledge(false, 0);
        return Ok(());
    }
    if &coll_ext.receipt_mint != a4_mint.key() || &coll_ext.source_state != a5_source.key() {
        return Err(to_program_error(MeridianError::CollateralMintMismatch));
    }
    let (val, _gross, hc) = evaluate_collateral_source_value(
        program_id,
        &oracle,
        now_ts_s,
        None,
        trailing,
        a5_source,
        coll_ext.source_kind,
        a4_mint.key(),
        coll_ext.pledged_amount,
        coll_ext.receipt_decimals,
        coll_ext.haircut_bps,
        false,
    )?;
    coll_ext.collateral_value_micro = val;
    coll_ext.haircut_bps = hc;
    sync_collateral_ext_flags(&mut coll_ext);
    margin.set_collateral_ext_pledge(true, val);
    Ok(())
}

#[inline(never)]
fn coll_ext_seize_on_liquidation(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    args: &meridian_core::ManageCollateralExtArgs,
) -> ProgramResult {
    let [a0_global, a1_liq, a2_ee_margin, a3_coll_ext, a4_mint, a5_source, a6_dest_ata, a7_vault_ata, a8_tok, trailing @ ..] =
        accounts
    else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if a2_ee_margin.key() == a1_liq.key() || a6_dest_ata.key() == a7_vault_ata.key() {
        return Err(to_program_error(MeridianError::DuplicateAccountAlias));
    }
    require_writable(a3_coll_ext)?;
    require_writable(a6_dest_ata)?;
    require_writable(a7_vault_ata)?;

    let mut opt_liq_margin_acct: Option<&AccountInfo> = None;
    for acct in trailing {
        if acct.is_owned_by(program_id) && acct.data_len() == MARGIN_ACCOUNT_SIZE {
            if acct.key() == a2_ee_margin.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            opt_liq_margin_acct = Some(acct);
            break;
        }
    }

    let (global_bump, seize_amt, pre_ee_debt, post_ee_debt, pre_or_debt, post_or_debt) = {
        let global = load_verified_global_ref(a0_global, program_id)?;
        let mut ee_margin = load_verified_margin_mut(a2_ee_margin, program_id)?;
        ee_margin.sync_active_masks();
        let mut coll_ext = load_account_mut::<CollateralExt>(a3_coll_ext, program_id)?;
        verify_collateral_ext_pda(a3_coll_ext, a2_ee_margin.key(), coll_ext.bump, program_id)?;
        let _ = verify_collateral_vault_pda(
            a7_vault_ata,
            a4_mint.key(),
            coll_ext.vault_bump,
            program_id,
        )?;

        if &coll_ext.margin_account != a2_ee_margin.key()
            || &coll_ext.receipt_mint != a4_mint.key()
            || &coll_ext.source_state != a5_source.key()
        {
            return Err(to_program_error(MeridianError::CollateralMintMismatch));
        }
        if coll_ext.pledged_amount == 0 {
            return Err(to_program_error(MeridianError::InvalidLeverageParameters));
        }

        let (dest_mint, dest_owner) = read_spl_token_mint_and_owner(a6_dest_ata)?;
        if &dest_mint != a4_mint.key() {
            return Err(ProgramError::InvalidAccountData);
        }
        let (v_mint, v_owner) = read_spl_token_mint_and_owner(a7_vault_ata)?;
        if &v_mint != a4_mint.key() || &v_owner != a0_global.key() {
            return Err(ProgramError::InvalidAccountData);
        }

        let now_ts_s = read_clock_unix_timestamp(global.last_oracle_sync_ts_s.max(1_700_000_000));
        if coll_ext.source_kind == COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL {
            if !a5_source.is_owned_by(&MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES) {
                return Err(ProgramError::IncorrectProgramId);
            }
            let s_data = a5_source.try_borrow_data()?;
            let view =
                read_structured_series_collateral_view(&s_data).map_err(to_program_error)?;
            if view.status == 1
                && (view.circuit_breaker_tripped != 0
                    || (view.expiry_ts_s > 0 && now_ts_s >= view.expiry_ts_s))
            {
                return Err(to_program_error(MeridianError::InvalidCollateralSource));
            }
        }
        let oracle = snapshot_global_oracle(&global);
        let (refreshed_val, unhaircutted_val, applied_hc) = evaluate_collateral_source_value(
            program_id,
            &oracle,
            now_ts_s,
            None,
            trailing,
            a5_source,
            coll_ext.source_kind,
            a4_mint.key(),
            coll_ext.pledged_amount,
            coll_ext.receipt_decimals,
            coll_ext.haircut_bps,
            false,
        )?;
        coll_ext.collateral_value_micro = refreshed_val;
        coll_ext.haircut_bps = applied_hc;

        let mut extra_mkt_guards: MarketGuardList<'_> = GuardList::new();
        for acct in trailing {
            if acct.is_owned_by(program_id)
                && acct.data_len() == MARKET_STATE_SIZE
                && peek_account_discriminator(acct)? == DISC_MARKET_STATE
            {
                extra_mkt_guards.push(load_verified_market_ref(acct, program_id)?)?;
            }
        }
        let mut em_storage =
            [const { core::mem::MaybeUninit::uninit() }; MAX_TRAILING_MARKET_ACCOUNTS];
        let extra_len = extra_mkt_guards.len();
        for (dst, g) in em_storage
            .iter_mut()
            .zip(extra_mkt_guards.as_slice().iter())
        {
            dst.write(&**g);
        }
        let extra_refs: &[&MarketState] = unsafe {
            core::slice::from_raw_parts(em_storage.as_ptr().cast::<&MarketState>(), extra_len)
        };
        meridian_core::clearing::clear_expired_anomaly_profit_slots(
            &mut ee_margin,
            extra_refs,
            now_ts_s,
        );
        meridian_core::clearing::verify_complete_active_markets(&ee_margin, extra_refs)
            .map_err(to_program_error)?;

        #[cfg(target_os = "solana")]
        {
            let require_ee_sol = ee_margin.sol_lamports > 0 || ee_margin.jitosol_lamports > 0;
            crate::processor::verify_sbf_oracle_freshness_with_primary(
                &global,
                now_ts_s,
                &[],
                extra_refs,
                require_ee_sol,
            )?;
        }

        let (_, eq_maint, req_maint, _) =
            meridian_core::clearing::evaluate_margin_account_span_health_with_markets(
                &global, &ee_margin, extra_refs, now_ts_s, true,
            );
        let total_eq = eq_maint.saturating_add(refreshed_val.min(i64::MAX as u64) as i64);
        let h_maint = compute_account_health_bps(total_eq, 0, 0, req_maint);
        let locked_usdc_i64 = (ee_margin.locked_order_usdc_micro.min(i64::MAX as u64)) as i64;
        let realized_cash = ee_margin.usdc_balance_micro.saturating_add(locked_usdc_i64);
        if h_maint >= 10_000 && realized_cash >= 0 {
            return Err(to_program_error(MeridianError::AccountHealthy));
        }

        let mut seize_amount = if args.amount > 0 {
            args.amount.min(coll_ext.pledged_amount)
        } else {
            coll_ext.pledged_amount
        };
        let credit = if h_maint >= 10_000 && realized_cash < 0 {
            // Healthy negative-USDC conversion: 99.90% (10 bps keeper incentive, matching `0x20`
            // healthy SOL conversion) of unhaircutted fair NAV so liquidators cannot extract
            // predatory 10%-35% haircut discounts from a 100%-healthy account.
            let healthy_conv_val =
                mul_div_u128_floor_svm(unhaircutted_val as u128, 9_990, BPS_SCALE_U128)
                    .min(i64::MAX as u128) as u64;
            if refreshed_val == 0 || healthy_conv_val == 0 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            let deficit_micro = realized_cash.unsigned_abs();
            let target_deficit = if args.seize_deficit_micro > 0 {
                args.seize_deficit_micro.min(deficit_micro)
            } else {
                deficit_micro
            };
            let max_for_def = mul_div_u128_ceil_svm(
                target_deficit as u128,
                coll_ext.pledged_amount as u128,
                healthy_conv_val as u128,
            )
            .min(coll_ext.pledged_amount as u128) as u64;
            seize_amount = seize_amount.min(max_for_def.max(1));
            mul_div_u128_floor_svm(
                seize_amount as u128,
                healthy_conv_val as u128,
                coll_ext.pledged_amount.max(1) as u128,
            )
            .min(i64::MAX as u128) as u64
        } else {
            if args.seize_deficit_micro > 0 && refreshed_val > 0 {
                let max_for_def = mul_div_u128_ceil_svm(
                    args.seize_deficit_micro as u128,
                    coll_ext.pledged_amount as u128,
                    refreshed_val as u128,
                )
                .min(coll_ext.pledged_amount as u128) as u64;
                seize_amount = seize_amount.min(max_for_def.max(1));
            }
            mul_div_u128_floor_svm(
                seize_amount as u128,
                refreshed_val as u128,
                coll_ext.pledged_amount.max(1) as u128,
            )
            .min(i64::MAX as u128) as u64
        };

        let pre_ee = ee_margin.realized_borrowed_usdc_cents();
        let (pre_or, post_or) = if let Some(or_acct) = opt_liq_margin_acct {
            if or_acct.key() == a2_ee_margin.key() {
                return Err(to_program_error(MeridianError::DuplicateAccountAlias));
            }
            if refreshed_val == 0 || seize_amount == 0 || credit == 0 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            let mut or_margin = load_verified_margin_mut(or_acct, program_id)?;
            verify_strict_margin_owner(a1_liq, &or_margin)?;
            if dest_owner != or_margin.owner {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            if or_margin.bound_pre_grad_micro_market_id(extra_refs).is_some() {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            or_margin.sync_active_masks();
            meridian_core::clearing::clear_expired_anomaly_profit_slots(
                &mut or_margin,
                extra_refs,
                now_ts_s,
            );
            meridian_core::clearing::verify_complete_active_markets_with_anomaly(
                &or_margin, extra_refs, true,
            )
            .map_err(to_program_error)?;
            #[cfg(target_os = "solana")]
            if or_margin.sol_lamports > 0 || or_margin.jitosol_lamports > 0 {
                crate::processor::verify_sbf_oracle_freshness_with_primary(
                    &global,
                    now_ts_s,
                    &[],
                    extra_refs,
                    true,
                )?;
            }
            let pre_d = or_margin.realized_borrowed_usdc_cents();
            let credit_i64 = credit as i64;
            if or_margin.usdc_balance_micro < credit_i64 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            or_margin.usdc_balance_micro -= credit_i64;
            if or_margin.effective_usdc_for_spot_backing(or_margin.usdc_balance_micro) < 0 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            let (_, or_eq, or_req, _) =
                meridian_core::clearing::evaluate_margin_account_span_health_with_markets(
                    &global, &or_margin, extra_refs, now_ts_s, false,
                );
            let or_h = compute_account_health_bps(or_eq, 0, 0, or_req);
            if or_eq < 0 || or_h < 10_000 {
                return Err(to_program_error(MeridianError::InsufficientMargin));
            }
            ee_margin.usdc_balance_micro = ee_margin
                .usdc_balance_micro
                .checked_add(credit_i64)
                .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
            (pre_d, or_margin.realized_borrowed_usdc_cents())
        } else {
            // Protocol/treasury seizure without liquidator margin USDC credit: only allowed by admin to admin/global treasury
            if a1_liq.key() != &global.admin_authority
                || (dest_owner != global.admin_authority && &dest_owner != a0_global.key())
            {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            (0u32, 0u32)
        };
        let post_ee = ee_margin.realized_borrowed_usdc_cents();

        coll_ext.pledged_amount = coll_ext.pledged_amount.saturating_sub(seize_amount);
        let (rem_val, _, _) = evaluate_collateral_source_value(
            program_id,
            &oracle,
            now_ts_s,
            None,
            trailing,
            a5_source,
            coll_ext.source_kind,
            a4_mint.key(),
            coll_ext.pledged_amount,
            coll_ext.receipt_decimals,
            coll_ext.haircut_bps,
            false,
        )?;
        coll_ext.collateral_value_micro = rem_val;
        if coll_ext.pledged_amount == 0 {
            coll_ext.receipt_mint = [0u8; 32];
            coll_ext.source_state = [0u8; 32];
            coll_ext.source_kind = 0;
        }
        sync_collateral_ext_flags(&mut coll_ext);
        ee_margin.set_collateral_ext_pledge(coll_ext.pledged_amount > 0, rem_val);

        (global.bump, seize_amount, pre_ee, post_ee, pre_or, post_or)
    };

    if pre_ee_debt != post_ee_debt || pre_or_debt != post_or_debt {
        reconcile_global_solvency_per_account(
            a0_global,
            program_id,
            &[
                (pre_ee_debt, post_ee_debt, false),
                (pre_or_debt, post_or_debt, true),
            ],
            0,
            0,
        )?;
    }

    transfer_from_global_vault_signed(
        a7_vault_ata,
        a6_dest_ata,
        a0_global,
        a8_tok,
        seize_amt,
        global_bump,
    )
}

#[inline(never)]
pub fn process_manage_collateral_ext(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [_, a1_signer, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1_signer)?;

    let args = decode_packed_svm::<meridian_core::ManageCollateralExtArgs>(payload)?;
    match args.sub_op {
        COLL_EXT_SUBOP_PLEDGE => coll_ext_pledge(program_id, accounts, &args),
        COLL_EXT_SUBOP_UNPLEDGE => coll_ext_unpledge(program_id, accounts, &args),
        COLL_EXT_SUBOP_REFRESH_VALUATION => coll_ext_refresh_valuation(program_id, accounts),
        COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION => {
            coll_ext_seize_on_liquidation(program_id, accounts, &args)
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}

// ============================================================================
// OPCODE 0x4C: `TradeOrSettleOptionSeries`
// ============================================================================

/// Accounts:
/// `[0] GlobalConfig (ro)`, `[1] authorized_cpi_authority or admin (S)`,
/// `[2] OptionSeriesState (W)`, `[3] MarketRiskLedger (ro)`, `[4] CorrelationClusterState (W)`
#[inline(never)]
pub fn process_trade_or_settle_option_series(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    payload: &[u8],
) -> ProgramResult {
    let [a0, a1, a2, a3, a4, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    require_signer(a1)?;

    let args = decode_packed_svm::<meridian_core::TradeOrSettleOptionSeriesArgs>(payload)?;
    let (global_admin, now_ts_s) = {
        let g = load_verified_global_ref(a0, program_id)?;
        (
            g.admin_authority,
            read_clock_unix_timestamp(g.last_oracle_sync_ts_s.max(1_700_000_000)),
        )
    };

    let mut series = load_account_mut::<OptionSeriesState>(a2, program_id)?;
    let ledger = load_account_ref::<MarketRiskLedger>(a3, program_id)?;
    let mut cluster = load_account_mut::<CorrelationClusterState>(a4, program_id)?;

    verify_option_series_pda(a2, series.series_id, series.bump, program_id)?;
    verify_market_risk_ledger_pda(a3, ledger.market_id, ledger.bump, program_id)?;
    verify_correlation_cluster_pda(a4, cluster.cluster_id, cluster.bump, program_id)?;

    if series.underlying_market_id != ledger.market_id
        || series.cluster_id != ledger.cluster_id
        || series.cluster_id != cluster.cluster_id
    {
        return Err(to_program_error(MeridianError::InvalidOptionParameters));
    }

    match args.sub_op {
        OPTION_TRADE_SUBOP_OPEN_CPI => {
            if (series.flags & OPTION_FLAG_CPI_ENABLED) == 0 {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            verify_authorized_cpi_or_admin(
                a1,
                &global_admin,
                &series.authorized_cpi_program,
                &series.authorized_cpi_authority,
                false,
            )?;
            if series.status >= OPTION_STATUS_EXPIRED_MARKED || now_ts_s >= series.expiry_ts_s {
                return Err(to_program_error(MeridianError::OptionSeriesExpired));
            }
            if (cluster.flags & (CLUSTER_FLAG_FROZEN | CLUSTER_FLAG_ANOMALY_HALT)) != 0 {
                return Err(to_program_error(MeridianError::CircuitBreakerFrozen));
            }
            if args.notional_delta_micro == 0 {
                return Err(to_program_error(MeridianError::InvalidOptionParameters));
            }
            let (next_long, next_short) = if args.is_long != 0 {
                let nl = series
                    .oi_long_micro
                    .checked_add(args.notional_delta_micro)
                    .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
                (nl, series.oi_short_micro)
            } else {
                let ns = series
                    .oi_short_micro
                    .checked_add(args.notional_delta_micro)
                    .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
                (series.oi_long_micro, ns)
            };
            let total_series_oi = next_long.saturating_add(next_short);
            if series.max_series_oi_micro > 0 && total_series_oi > series.max_series_oi_micro {
                return Err(to_program_error(MeridianError::OiCapExceeded));
            }
            let next_cluster_oi = cluster
                .cluster_oi_notional_micro
                .checked_add(args.notional_delta_micro)
                .ok_or_else(|| to_program_error(MeridianError::MathOverflow))?;
            if cluster.max_cluster_oi_micro > 0 && next_cluster_oi > cluster.max_cluster_oi_micro {
                return Err(to_program_error(MeridianError::ClusterOiCapExceeded));
            }
            series.oi_long_micro = next_long;
            series.oi_short_micro = next_short;
            cluster.cluster_oi_notional_micro = next_cluster_oi;
            cluster.last_update_ts_s = now_ts_s;
            if series.status == OPTION_STATUS_INIT {
                series.status = OPTION_STATUS_ACTIVE;
            }
            Ok(())
        }
        OPTION_TRADE_SUBOP_CLOSE_CPI => {
            if (series.flags & OPTION_FLAG_CPI_ENABLED) == 0 {
                return Err(to_program_error(MeridianError::UnauthorizedCaller));
            }
            verify_authorized_cpi_or_admin(
                a1,
                &global_admin,
                &series.authorized_cpi_program,
                &series.authorized_cpi_authority,
                false,
            )?;
            if args.notional_delta_micro == 0 {
                return Err(to_program_error(MeridianError::InvalidOptionParameters));
            }
            if args.is_long != 0 {
                series.oi_long_micro = series
                    .oi_long_micro
                    .checked_sub(args.notional_delta_micro)
                    .ok_or_else(|| to_program_error(MeridianError::InvalidLeverageParameters))?;
            } else {
                series.oi_short_micro = series
                    .oi_short_micro
                    .checked_sub(args.notional_delta_micro)
                    .ok_or_else(|| to_program_error(MeridianError::InvalidLeverageParameters))?;
            }
            cluster.cluster_oi_notional_micro = cluster
                .cluster_oi_notional_micro
                .saturating_sub(args.notional_delta_micro);
            cluster.last_update_ts_s = now_ts_s;
            Ok(())
        }
        OPTION_TRADE_SUBOP_SETTLE_SERIES => {
            let is_series_auth = a1.key() == &series.authority;
            if !is_series_auth {
                verify_authorized_cpi_or_admin(
                    a1,
                    &global_admin,
                    &series.authorized_cpi_program,
                    &series.authorized_cpi_authority,
                    true,
                )?;
            }
            if series.status != OPTION_STATUS_EXPIRED_MARKED
                || (series.flags & OPTION_FLAG_SETTLE_FROZEN) == 0
            {
                return Err(to_program_error(MeridianError::OptionSeriesNotExpired));
            }
            if args.notional_delta_micro == 0 {
                let rem_oi = series.oi_long_micro.saturating_add(series.oi_short_micro);
                cluster.cluster_oi_notional_micro =
                    cluster.cluster_oi_notional_micro.saturating_sub(rem_oi);
                series.oi_long_micro = 0;
                series.oi_short_micro = 0;
            } else if args.is_long != 0 {
                let dec = args.notional_delta_micro.min(series.oi_long_micro);
                series.oi_long_micro = series.oi_long_micro.saturating_sub(dec);
                cluster.cluster_oi_notional_micro =
                    cluster.cluster_oi_notional_micro.saturating_sub(dec);
            } else {
                let dec = args.notional_delta_micro.min(series.oi_short_micro);
                series.oi_short_micro = series.oi_short_micro.saturating_sub(dec);
                cluster.cluster_oi_notional_micro =
                    cluster.cluster_oi_notional_micro.saturating_sub(dec);
            }
            cluster.last_update_ts_s = now_ts_s;
            if series.oi_long_micro == 0 && series.oi_short_micro == 0 {
                series.status = OPTION_STATUS_SETTLED;
            }
            Ok(())
        }
        _ => Err(to_program_error(MeridianError::InvalidOptionParameters)),
    }
}

// ============================================================================
// OPCODE 0x09 EXTENSIONS: STAGE 2 RENT RECLAMATION (`target_kind` `6..=8`)
// ============================================================================

#[inline(never)]
pub fn close_stage2_account_rent(
    program_id: &Pubkey,
    accounts: &[AccountInfo],
    target_kind: u8,
) -> ProgramResult {
    let [a0, a1, a2, rest @ ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    match target_kind {
        CLOSE_TARGET_OPTION_SERIES => {
            {
                let series = load_account_ref::<OptionSeriesState>(a2, program_id)?;
                verify_option_series_pda(a2, series.series_id, series.bump, program_id)?;
                let is_admin = if let Some(g_acct) = rest.first() {
                    let g = load_verified_global_ref(g_acct, program_id)?;
                    a0.key() == &g.admin_authority
                } else {
                    false
                };
                let is_auth = a0.key() == &series.authority
                    || is_admin
                    || (series.authorized_cpi_program != [0u8; 32]
                        && series.authorized_cpi_authority != [0u8; 32]
                        && a0.key() == &series.authorized_cpi_authority);
                if !is_auth {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
                if series.status != OPTION_STATUS_SETTLED
                    || series.oi_long_micro != 0
                    || series.oi_short_micro != 0
                {
                    return Err(to_program_error(MeridianError::OptionSeriesNotExpired));
                }
            }
            close_pda_account(a2, a1, program_id)
        }
        CLOSE_TARGET_WITHDRAW_TICKET => {
            {
                let ticket = load_account_ref::<WithdrawNoticeTicket>(a2, program_id)?;
                verify_withdraw_ticket_pda(
                    a2,
                    &ticket.tranche_vault,
                    &ticket.owner,
                    ticket.ticket_id,
                    ticket.bump,
                    program_id,
                )?;
                if a0.key() != &ticket.owner {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
                if ticket.status == TICKET_STATUS_PENDING || ticket.shares.to_u128() != 0 {
                    return Err(to_program_error(MeridianError::WithdrawNoticeNotMatured));
                }
            }
            close_pda_account(a2, a1, program_id)
        }
        CLOSE_TARGET_COLLATERAL_EXT => {
            let Some(a3_margin) = rest.first() else {
                return Err(ProgramError::NotEnoughAccountKeys);
            };
            {
                let coll_ext = load_account_ref::<CollateralExt>(a2, program_id)?;
                verify_collateral_ext_pda(a2, a3_margin.key(), coll_ext.bump, program_id)?;
                if &coll_ext.margin_account != a3_margin.key() {
                    return Err(to_program_error(MeridianError::UnauthorizedCaller));
                }
                let margin = load_account_ref::<MarginAccount>(a3_margin, program_id)?;
                crate::loader::verify_margin_pda(a3_margin, &margin, program_id)?;
                verify_strict_margin_owner(a0, &margin)?;
                if coll_ext.pledged_amount != 0
                    || coll_ext.collateral_value_micro != 0
                    || (coll_ext.flags & COLLATERAL_FLAG_ACTIVE_PLEDGE) != 0
                    || margin.has_active_collateral_ext()
                {
                    return Err(to_program_error(MeridianError::CollateralPledgeActive));
                }
            }
            close_pda_account(a2, a1, program_id)
        }
        _ => Err(to_program_error(MeridianError::InvalidLeverageParameters)),
    }
}
