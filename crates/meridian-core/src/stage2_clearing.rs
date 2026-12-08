//! Stage 2 R3.1 Pure `#![no_std]` Clearinghouse State-Transition Engine (`#[inline(never)]`).
//!
//! Covers:
//! - `init_tranche_vault_defaults` (`0=SITG`, `1=mTAIL`, `2=mLP`, `3=mUSD-Senior` canonical `exp3` presets)
//! - `eval_option_series_mark` (wired to `meridian_math::options`) + expiry payoff freeze
//! - `compute_collateral_ext_value_micro` + tranche/structured collateral valuation
//! - `execute_bad_debt_waterfall_6step` + `settle_senior_basis_shock` + `route_tranche_yield`
//! - `compute_tranche_deposit_shares` + `apply_tranche_deposit`
//! - `compute_tranche_withdraw_quote_and_haircut` + `apply_tranche_withdraw_settlement`
//! - `check_senior_to_mlp_covenant`

use meridian_math::{
    div_q64_floor, eval_barrier_di_put_dimless_q64, eval_bs_svi_dimless_into_q64, mul_q64_floor,
    AlignedI128, DimlessGreeksQ64, SviParamsQ64, ONE_Q64,
};

use crate::error::{MeridianError, MeridianResult};
use crate::stage2_state::{
    read_structured_series_collateral_view, AlignedU128, CollateralExt, CorrelationClusterState,
    MarketRiskLedger, OptionSeriesState, StructuredSeriesCollateralView, TrancheVaultState,
    WithdrawNoticeTicket, CLUSTER_FLAG_ANOMALY_HALT, COLLATERAL_FLAG_ACTIVE_PLEDGE,
    COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL, COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
    MARKET_TIER_BLUE_CHIP, MARKET_TIER_GRADUATED_CAP, OPTION_FLAG_SETTLE_FROZEN,
    OPTION_STATUS_ACTIVE, OPTION_STATUS_EXPIRED_MARKED, OPTION_STATUS_SETTLED,
    OPTION_STYLE_BARRIER_DI_PUT, TICKET_STATUS_PENDING, TICKET_STATUS_SETTLED,
    TICKET_STATUS_SWEPT_STALE_OR_DUST, TRANCHE_MLP, TRANCHE_MTAIL, TRANCHE_MUSD_SENIOR,
    TRANCHE_SITG,
};
use crate::state::{MICRO_GRAD_MIN_CKPTS, MICRO_GRAD_MIN_REAL_FEES_MICRO};
use crate::{div_u128_floor, mul_div_i128_trunc, mul_div_u128_ceil, mul_div_u128_floor};

// ============================================================================
// CANONICAL STAGE 2 ECONOMIC CONSTANTS (`exp3` / `exp5` / Blueprint §3.2 #3)
// ============================================================================

pub const BPS_SCALE_U64: u64 = 10_000;
pub const BPS_SCALE_U128: u128 = 10_000;
pub const SECONDS_PER_YEAR_U128: u128 = 31_536_000;
pub const SECONDS_PER_DAY_I64: i64 = 86_400;
pub const SECONDS_PER_HOUR_I64: i64 = 3_600;
pub const ANOMALY_WINDOW_SEC: i64 = 600;

/// Hardened 4-Gate `0x47:0` Graduation constants (`Blueprint §3.2 #3`).
/// `5%/hr` of `MICRO_GRAD_MIN_REAL_FEES_MICRO` (`$125/hr`) fee-credit velocity cap.
pub const GRAD_MAX_HOURLY_FEE_CREDIT_BPS: u64 = 500;
/// Minimum Herfindahl effective participant count (`N_eff >= 10.00` in `1e-2` fixed-point units).
pub const GRAD_MIN_N_EFF_E2: u32 = 1_000;
/// Canonical 30-day graduation bond + creator-fee clawback lock duration (`30 * 86_400` seconds).
pub const GRAD_CLAWBACK_LOCK_S: i64 = 30 * 86_400;

pub const VIRTUAL_SHARES: u128 = 1_000_000;
pub const VIRTUAL_ASSETS: u128 = 1_000_000;
pub const MIN_DEPOSIT_MICRO: u64 = 10_000_000; // $10.00
pub const DUST_SWEEP_SHARES: u128 = 1_000_000; // 1.0 share

pub const HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS: u16 = 1_000; // >= 10% (<= 90% LTV)
pub const HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS: u16 = 3_500; // >= 35% (<= 65% LTV) for mTAIL/mLP
pub const MBASIS_FUNDING_CHECK_MAX_AGE_S: i64 = 36_000; // 10h freshness bound for mBASIS-SOL pledges
pub const MBASIS_FUNDING_CHECK_HARD_STALE_S: i64 = 86_400; // 24h hard staleness floor -> $0 valuation
pub const MAX_EXIT_HAIRCUT_BPS: u64 = 9_500;
pub const GATE_QUEUE_HALVING_BPS: u64 = 2_500; // > 25% queued shares halves outflow cap
pub const GATE_IV_HALVING_BPS: u32 = 12_000; // > 120% group IV halves outflow cap & adds IV penalty
pub const SENIOR_LOAN_CLOB_COVENANT_BPS: u128 = 8_500; // <= 85% of cancelable mLP CLOB cash
pub const BLUE_CHIP_DEFF_THRESHOLD_MICRO: u64 = 20_000_000_000_000; // $20M D_eff

/// Blueprint §4.2 Senior & SITG risk/yield constants.
pub const SENIOR_TBILL_FLOOR_APR_BPS: i32 = 420; // 4.20% T-bill/USDC floor
pub const SENIOR_MAX_BASIS_ALLOC_BPS: u16 = 1_500; // <= 15.0% Native SOL delta-neutral basis
pub const SENIOR_MAX_MLP_CREDIT_LINE_BPS: u16 = 1_320; // <= 13.2% mLP credit line
pub const SENIOR_EMA_WINDOW_SEC: i64 = 259_200; // 72h EMA window
pub const SITG_BASIS_RESERVE_SHARE_BPS: u128 = 3_000; // 30% ring-fenced Senior Basis Reserve ($1.5M on $5M SITG)
pub const YIELD_SPLIT_SITG_BPS: u128 = 1_500; // 15% gross fees -> SITG
pub const YIELD_SPLIT_MTAIL_BPS: u128 = 2_000; // 20% gross fees -> mTAIL
pub const YIELD_SPLIT_MLP_BPS: u128 = 5_500; // 55% gross fees -> mLP
pub const YIELD_SPLIT_SENIOR_BPS: u128 = 1_000; // 10% gross fees -> mUSD-Senior

// ============================================================================
// OUTCOME STRUCTS
// ============================================================================

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct WaterfallOutcome {
    pub fee_reserve_used_micro: u64,
    pub sitg_absorbed_micro: u64,
    pub m_tail_absorbed_micro: u64,
    pub m_lp_absorbed_micro: u64,
    pub adl_extinguished_micro: u64,
    pub anomaly_triggered: bool,
    pub wipe_epochs_bumped_mask: u8,
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct BasisShockOutcome {
    pub sitg_reserve_used_micro: u64,
    pub sitg_equity_used_micro: u64,
    pub senior_loss_micro: u64,
    pub senior_gain_micro: u64,
}

#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct WithdrawQuoteOutcome {
    pub is_swept_stale_or_dust: bool,
    pub settle_shares: u128,
    pub gross_assets_micro: u64,
    pub haircut_bps: u16,
    pub haircut_micro: u64,
    pub net_payout_micro: u64,
    pub remaining_ticket_shares: u128,
    pub effective_epoch_cap_bps: u16,
    pub epoch_rolled: bool,
    pub new_epoch_anchor_ts_s: i64,
    pub new_epoch_outflow_used_micro: u64,
}

// ============================================================================
// 1. TRANCHE VAULT INITIALIZATION DEFAULTS (`exp3`)
// ============================================================================

/// Apply canonical Blueprint §4.2 defaults for `0=SITG`, `1=mTAIL`, `2=mLP`, `3=mUSD-Senior`.
/// Returns initial shares minted if `initial_seed_usdc_micro > 0`.
#[inline(never)]
pub fn init_tranche_vault_defaults(
    vault: &mut TrancheVaultState,
    tranche_kind: u8,
    allow_deposit_flag: u8,
    override_notice_sec: u32,
    override_epoch_sec: u32,
    initial_seed_usdc_micro: u64,
    now_ts_s: i64,
) -> MeridianResult<u128> {
    vault.tranche_kind = tranche_kind;
    vault.in_stress_mode = 0;
    vault.flags = 0;
    vault.endogenous_group_iv_bps = 8_000;
    vault.share_epoch = 0;
    vault.active_mint_epoch = 0;
    vault.next_ticket_id = 1;
    vault.loss_window_start_ts_s = now_ts_s;
    vault.last_epoch_settle_ts_s = now_ts_s;

    match tranche_kind {
        TRANCHE_SITG => {
            vault.allow_deposit = 0;
            vault.notice_sec = 0;
            vault.epoch_sec = 86_400;
            vault.max_epoch_outflow_bps = 0;
            vault.base_exit_fee_bps = 0;
            vault.util_kink_bps = 10_000;
            vault.max_util_haircut_bps = 0;
            vault.queue_kink_bps = 10_000;
            vault.max_queue_haircut_bps = 0;
            vault.iv_catalyst_addon_bps = 0;
            vault.stress_addon_bps = 0;
            vault.max_single_market_loss_bps = 1_000; // 10.0%
            vault.max_cluster_loss_bps = 3_000; // 30.0%
            vault.global_dd_halt_bps = 3_000;
            vault.max_util_cap_bps = 7_000; // 70% co-first-loss, 30% ring-fenced basis reserve
        }
        TRANCHE_MTAIL => {
            vault.allow_deposit = if allow_deposit_flag == 0 { 0 } else { 1 };
            vault.notice_sec = if override_notice_sec > 0 {
                override_notice_sec
            } else {
                604_800 // 7d
            };
            vault.epoch_sec = if override_epoch_sec > 0 {
                override_epoch_sec
            } else {
                86_400 // 24h
            };
            vault.max_epoch_outflow_bps = 500; // 5%
            vault.base_exit_fee_bps = 100;
            vault.util_kink_bps = 7_000;
            vault.max_util_haircut_bps = 4_000;
            vault.queue_kink_bps = 1_500;
            vault.max_queue_haircut_bps = 3_500;
            vault.iv_catalyst_addon_bps = 1_500;
            vault.stress_addon_bps = 1_500;
            vault.max_single_market_loss_bps = 250; // 2.5%
            vault.max_cluster_loss_bps = 900; // 9.0%
            vault.global_dd_halt_bps = 3_000;
            vault.max_util_cap_bps = 8_000; // 80%
        }
        TRANCHE_MLP => {
            vault.allow_deposit = if allow_deposit_flag == 0 { 0 } else { 1 };
            vault.notice_sec = if override_notice_sec > 0 {
                override_notice_sec
            } else {
                259_200 // 72h
            };
            vault.epoch_sec = if override_epoch_sec > 0 {
                override_epoch_sec
            } else {
                43_200 // 12h
            };
            vault.max_epoch_outflow_bps = 1_000; // 10%
            vault.base_exit_fee_bps = 50;
            vault.util_kink_bps = 7_000;
            vault.max_util_haircut_bps = 2_500;
            vault.queue_kink_bps = 1_500;
            vault.max_queue_haircut_bps = 1_000; // yields exact 6.35% (634 bps) haircut at 80% bank run
            vault.iv_catalyst_addon_bps = 1_000;
            vault.stress_addon_bps = 1_000;
            vault.max_single_market_loss_bps = 200; // 2.0%
            vault.max_cluster_loss_bps = 600; // 6.0%
            vault.global_dd_halt_bps = 1_500; // 15.0% 24h DD halt
            vault.max_util_cap_bps = 8_000; // 80%
        }
        TRANCHE_MUSD_SENIOR => {
            vault.allow_deposit = if allow_deposit_flag == 0 { 0 } else { 1 };
            vault.notice_sec = if override_notice_sec > 0 {
                override_notice_sec
            } else {
                86_400 // 24h
            };
            vault.epoch_sec = if override_epoch_sec > 0 {
                override_epoch_sec
            } else {
                21_600 // 6h
            };
            vault.max_epoch_outflow_bps = 2_000; // 20%
            vault.base_exit_fee_bps = 10;
            vault.util_kink_bps = 8_000;
            vault.max_util_haircut_bps = 1_000;
            vault.queue_kink_bps = 2_500;
            vault.max_queue_haircut_bps = 500;
            vault.iv_catalyst_addon_bps = 200;
            vault.stress_addon_bps = 0;
            vault.max_single_market_loss_bps = 0;
            vault.max_cluster_loss_bps = 0;
            vault.global_dd_halt_bps = 0;
            vault.max_util_cap_bps = 2_820; // <= 15.0% SOL basis + <= 13.2% mLP credit line
        }
        _ => return Err(MeridianError::InvalidTrancheKind),
    }

    if initial_seed_usdc_micro > 0 {
        let seed_i64 =
            i64::try_from(initial_seed_usdc_micro).map_err(|_| MeridianError::MathOverflow)?;
        let next_equity = vault
            .realized_equity_micro
            .checked_add(seed_i64)
            .ok_or(MeridianError::MathOverflow)?;
        let seed_shares = mul_div_u128_floor(
            initial_seed_usdc_micro as u128,
            vault.total_shares.to_u128().saturating_add(VIRTUAL_SHARES),
            (vault.realized_equity_micro.max(0) as u128).saturating_add(VIRTUAL_ASSETS),
        );
        vault.realized_equity_micro = next_equity;
        vault.peak_equity_24h_micro = vault
            .peak_equity_24h_micro
            .max(vault.realized_equity_micro.max(0) as u64);
        vault.total_shares = vault.total_shares.saturating_add(seed_shares);
        if tranche_kind == TRANCHE_SITG {
            vault.sitg_permanent_seed_shares =
                AlignedU128::from_u128(seed_shares.saturating_add(VIRTUAL_SHARES));
            // Ring-fence 30% ($1.5M on $5M SITG) into Senior Basis Reserve (Blueprint §4.2)
            vault.sitg_basis_reserve_micro = mul_div_u128_floor(
                initial_seed_usdc_micro as u128,
                SITG_BASIS_RESERVE_SHARE_BPS,
                BPS_SCALE_U128,
            )
            .min(u64::MAX as u128) as u64;
        }
        Ok(seed_shares)
    } else {
        if tranche_kind == TRANCHE_SITG {
            vault.sitg_permanent_seed_shares = AlignedU128::from_u128(VIRTUAL_SHARES);
        }
        Ok(0)
    }
}

// ============================================================================
// 2. OPTION SERIES MARKING & EXPIRY FREEZE (`0x15`)
// ============================================================================

#[inline(never)]
fn scale_pct_s_to_micro(pct_s_q64: i128, spot_q64: i128, notional_unit_micro: u64) -> u64 {
    if pct_s_q64 <= 0 || spot_q64 <= 0 || notional_unit_micro == 0 {
        return 0;
    }
    let usd_q64 = mul_q64_floor(pct_s_q64, spot_q64);
    if usd_q64 <= 0 {
        return 0;
    }
    let micro = mul_div_u128_floor(
        usd_q64 as u128,
        notional_unit_micro as u128,
        ONE_Q64 as u128,
    );
    if micro > (u64::MAX as u128) {
        u64::MAX
    } else {
        micro as u64
    }
}

/// Evaluate BS + SVI marks and analytical Greeks (plus Barrier DI Put when configured)
/// via `meridian_math::options`, latching barrier breach and freezing expiry payoffs when expired.
#[inline(never)]
pub fn eval_option_series_mark(
    series: &mut OptionSeriesState,
    spot_q64: i128,
    now_ts_s: i64,
    freeze_if_expired: bool,
) -> MeridianResult<()> {
    let strike_q64 = series.strike_q64.to_i128();
    let barrier_q64 = series.barrier_q64.to_i128();
    if spot_q64 <= 0 || strike_q64 <= 0 || series.notional_unit_micro == 0 {
        return Err(MeridianError::InvalidOptionParameters);
    }
    if series.status == OPTION_STATUS_SETTLED || (series.flags & OPTION_FLAG_SETTLE_FROZEN) != 0 {
        return Err(MeridianError::OptionSeriesExpired);
    }

    if series.option_style == OPTION_STYLE_BARRIER_DI_PUT
        && barrier_q64 > 0
        && spot_q64 <= barrier_q64
        && series.barrier_breached == 0
    {
        series.barrier_breached = 1;
        series.barrier_breach_ts_s = now_ts_s;
    }

    if now_ts_s >= series.expiry_ts_s {
        if !freeze_if_expired {
            return Err(MeridianError::OptionSeriesExpired);
        }
        let call_diff_q64 = spot_q64.saturating_sub(strike_q64).max(0);
        let put_diff_q64 = strike_q64.saturating_sub(spot_q64).max(0);
        let call_payout = mul_div_u128_floor(
            call_diff_q64 as u128,
            series.notional_unit_micro as u128,
            ONE_Q64 as u128,
        )
        .min(u64::MAX as u128) as u64;
        let put_payout = mul_div_u128_floor(
            put_diff_q64 as u128,
            series.notional_unit_micro as u128,
            ONE_Q64 as u128,
        )
        .min(u64::MAX as u128) as u64;
        let barrier_put_payout = if series.barrier_breached != 0 {
            put_payout
        } else {
            0
        };
        let digital_call_payout = if spot_q64 >= strike_q64 {
            series.notional_unit_micro
        } else {
            0
        };

        series.last_mark_ts_s = now_ts_s;
        series.spot_ref_q64 = AlignedI128::from_i128(spot_q64);
        series.settlement_spot_q64 = AlignedI128::from_i128(spot_q64);
        series.settlement_payout_call_micro = call_payout;
        series.settlement_payout_put_micro = put_payout;
        series.settlement_payout_barrier_put_micro = barrier_put_payout;
        series.call_mark_micro = call_payout;
        series.put_mark_micro = put_payout;
        series.barrier_di_put_mark_micro = barrier_put_payout;
        series.digital_call_mark_micro = digital_call_payout;
        series.status = OPTION_STATUS_EXPIRED_MARKED;
        series.flags |= OPTION_FLAG_SETTLE_FROZEN;
        return Ok(());
    }

    let dt_sec = (series.expiry_ts_s - now_ts_s) as u128;
    let tau_u128 = mul_div_u128_floor(dt_sec, ONE_Q64 as u128, SECONDS_PER_YEAR_U128);
    if tau_u128 == 0 || tau_u128 > (i128::MAX as u128) {
        return Err(MeridianError::InvalidOptionParameters);
    }
    let tau_q64 = tau_u128 as i128;

    let k_over_s_q64 = div_q64_floor(strike_q64, spot_q64);
    if k_over_s_q64 <= 0 {
        return Err(MeridianError::InvalidOptionParameters);
    }

    let r_q64 = series.r_q64.to_i128();
    let q_q64 = series.q_q64.to_i128();
    let dt_obs_q64 = series.dt_obs_q64.to_i128();
    let svi = SviParamsQ64 {
        a: series.svi_a_q64.to_i128(),
        b: series.svi_b_q64.to_i128(),
        rho: series.svi_rho_q64.to_i128(),
        m: series.svi_m_q64.to_i128(),
        sigma: series.svi_sigma_q64.to_i128(),
    };
    if svi.b < 0 || svi.rho.saturating_abs() >= ONE_Q64 || svi.sigma <= 0 {
        return Err(MeridianError::InvalidOptionParameters);
    }

    let mut greeks = DimlessGreeksQ64::default();
    eval_bs_svi_dimless_into_q64(k_over_s_q64, tau_q64, r_q64, q_q64, &svi, &mut greeks)
        .ok_or(MeridianError::MathOverflow)?;

    series.last_mark_ts_s = now_ts_s;
    series.spot_ref_q64 = AlignedI128::from_i128(spot_q64);
    series.call_mark_micro =
        scale_pct_s_to_micro(greeks.call_pct_s, spot_q64, series.notional_unit_micro);
    series.put_mark_micro =
        scale_pct_s_to_micro(greeks.put_pct_s, spot_q64, series.notional_unit_micro);
    series.digital_call_mark_micro = mul_div_u128_floor(
        greeks.digital_call.max(0) as u128,
        series.notional_unit_micro as u128,
        ONE_Q64 as u128,
    )
    .min(u64::MAX as u128) as u64;

    series.mark_iv_q64 = AlignedI128::from_i128(greeks.iv);
    series.delta_call_q64 = AlignedI128::from_i128(greeks.delta_call);
    series.delta_put_q64 = AlignedI128::from_i128(greeks.delta_put);
    series.gamma_s_q64 = AlignedI128::from_i128(greeks.gamma_s);
    series.vega_pct_s_q64 = AlignedI128::from_i128(greeks.vega_pct_s);
    series.theta_call_pct_s_q64 = AlignedI128::from_i128(greeks.theta_call_pct_s);
    series.theta_put_pct_s_q64 = AlignedI128::from_i128(greeks.theta_put_pct_s);
    series.digital_call_q64 = AlignedI128::from_i128(greeks.digital_call);
    series.digital_put_q64 = AlignedI128::from_i128(greeks.digital_put);

    series.mark_iv_bps =
        mul_div_u128_floor(greeks.iv.max(0) as u128, BPS_SCALE_U128, ONE_Q64 as u128)
            .min(u32::MAX as u128) as u32;
    series.implied_skew_bps = mul_div_i128_trunc(svi.rho, BPS_SCALE_U128 as i128, ONE_Q64)
        .clamp(i32::MIN as i128, i32::MAX as i128) as i32;

    if series.option_style == OPTION_STYLE_BARRIER_DI_PUT {
        if series.barrier_breached != 0 {
            series.barrier_di_put_mark_micro = series.put_mark_micro;
            series.barrier_di_put_delta_q64 = series.delta_put_q64;
        } else {
            if barrier_q64 <= 0 || dt_obs_q64 < 0 {
                return Err(MeridianError::InvalidOptionParameters);
            }
            let h_over_s_q64 = div_q64_floor(barrier_q64, spot_q64);
            let (di_pct_s, di_delta) = eval_barrier_di_put_dimless_q64(
                k_over_s_q64,
                h_over_s_q64,
                tau_q64,
                r_q64,
                q_q64,
                greeks.iv,
                dt_obs_q64,
            )
            .ok_or(MeridianError::MathOverflow)?;
            series.barrier_di_put_mark_micro =
                scale_pct_s_to_micro(di_pct_s, spot_q64, series.notional_unit_micro);
            series.barrier_di_put_delta_q64 = AlignedI128::from_i128(di_delta);
        }
    }

    series.status = OPTION_STATUS_ACTIVE;
    Ok(())
}

// ============================================================================
// 3. COLLATERAL EXT VALUATION (`0x4B`)
// ============================================================================

/// Determine minimum required haircut floor in bps:
/// - `mUSD-Senior` & `StructuredNoteSeries`: `>= 1,000 bps` (10% haircut, max 90% LTV)
/// - `mTAIL` & `mLP`: `>= 3,500 bps` (35% haircut, max 65% LTV)
#[inline(never)]
pub fn min_collateral_haircut_floor_bps(source_kind: u8, tranche_kind: u8) -> MeridianResult<u16> {
    match source_kind {
        COLLATERAL_SOURCE_TRANCHE_VAULT_SPL => match tranche_kind {
            TRANCHE_MUSD_SENIOR => Ok(HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS),
            TRANCHE_MTAIL | TRANCHE_MLP => Ok(HAIRCUT_FLOOR_JUNIOR_TRANCHE_BPS),
            _ => Err(MeridianError::InvalidCollateralSource),
        },
        COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL => Ok(HAIRCUT_FLOOR_SENIOR_AND_NOTE_BPS),
        _ => Err(MeridianError::InvalidCollateralSource),
    }
}

#[inline(never)]
fn receipt_decimals_scale(receipt_decimals: u8) -> MeridianResult<u128> {
    match receipt_decimals {
        6 => Ok(1_000_000),
        9 => Ok(1_000_000_000),
        _ => Err(MeridianError::InvalidCollateralSource),
    }
}

/// Compute `(haircutted_value_micro, unhaircutted_gross_micro, applied_haircut_bps)` from a unit
/// NAV (`unit_nav_micro` per `10^decimals`), clamping outputs to `i64::MAX` to prevent signed wraps.
#[inline(never)]
pub fn compute_collateral_ext_gross_and_net_micro(
    pledged_amount: u64,
    unit_nav_micro: u64,
    receipt_decimals: u8,
    source_kind: u8,
    tranche_kind: u8,
    haircut_bps_hint: u16,
) -> MeridianResult<(u64, u64, u16)> {
    let scale = receipt_decimals_scale(receipt_decimals)?;
    let floor_bps = min_collateral_haircut_floor_bps(source_kind, tranche_kind)?;
    let applied_haircut_bps = haircut_bps_hint.max(floor_bps).min(BPS_SCALE_U64 as u16);
    if pledged_amount == 0 || unit_nav_micro == 0 {
        return Ok((0, 0, applied_haircut_bps));
    }
    let gross_micro = mul_div_u128_floor(pledged_amount as u128, unit_nav_micro as u128, scale);
    let net_micro = mul_div_u128_floor(
        gross_micro,
        (BPS_SCALE_U64 as u128).saturating_sub(applied_haircut_bps as u128),
        BPS_SCALE_U128,
    );
    let max_i64 = i64::MAX as u128;
    let clamped_net = net_micro.min(max_i64) as u64;
    let clamped_gross = gross_micro.min(max_i64) as u64;
    Ok((clamped_net, clamped_gross, applied_haircut_bps))
}

/// Compute `(collateral_value_micro, applied_haircut_bps)` from a unit NAV (`unit_nav_micro` per `10^decimals`).
#[inline(never)]
pub fn compute_collateral_ext_value_micro(
    pledged_amount: u64,
    unit_nav_micro: u64,
    receipt_decimals: u8,
    source_kind: u8,
    tranche_kind: u8,
    haircut_bps_hint: u16,
) -> MeridianResult<(u64, u16)> {
    let (net, _gross, hc) = compute_collateral_ext_gross_and_net_micro(
        pledged_amount,
        unit_nav_micro,
        receipt_decimals,
        source_kind,
        tranche_kind,
        haircut_bps_hint,
    )?;
    Ok((net, hc))
}

/// Conservative withdrawable NAV of a `TrancheVaultState` (excludes positive unrealized PnL,
/// deducts negative unrealized PnL and pending loss reserve).
#[inline(never)]
pub fn tranche_withdrawable_nav_micro(vault: &TrancheVaultState) -> u128 {
    let neg_upnl = if vault.unrealized_pnl_inv_micro < 0 {
        vault.unrealized_pnl_inv_micro.unsigned_abs() as u128
    } else {
        0
    };
    let eq_pos = if vault.realized_equity_micro > 0 {
        vault.realized_equity_micro as u128
    } else {
        0
    };
    eq_pos
        .saturating_sub(neg_upnl)
        .saturating_sub(vault.pending_loss_reserve_micro as u128)
}

/// Deposit NAV of a `TrancheVaultState` (includes positive unrealized PnL to block MTM sandwiching).
#[inline(never)]
pub fn tranche_deposit_nav_micro(vault: &TrancheVaultState) -> u128 {
    let raw = (vault.realized_equity_micro as i128)
        .saturating_add(vault.unrealized_pnl_inv_micro as i128)
        .saturating_sub(vault.pending_loss_reserve_micro as i128);
    if raw > 0 {
        raw as u128
    } else {
        0
    }
}

/// Compute `(haircutted_value_micro, unhaircutted_gross_micro, applied_haircut_bps)` directly
/// against a live `TrancheVaultState` (`source_kind=1`), clamped to `i64::MAX`.
#[inline(never)]
pub fn compute_tranche_collateral_ext_gross_and_net_micro(
    vault: &TrancheVaultState,
    pledged_amount: u64,
    receipt_decimals: u8,
    haircut_bps_hint: u16,
) -> MeridianResult<(u64, u64, u16)> {
    let _ = receipt_decimals_scale(receipt_decimals)?;
    let floor_bps =
        min_collateral_haircut_floor_bps(COLLATERAL_SOURCE_TRANCHE_VAULT_SPL, vault.tranche_kind)?;
    let applied_haircut_bps = haircut_bps_hint.max(floor_bps).min(BPS_SCALE_U64 as u16);
    if pledged_amount == 0 {
        return Ok((0, 0, applied_haircut_bps));
    }
    let wd_nav = tranche_withdrawable_nav_micro(vault);
    if wd_nav == 0 {
        return Ok((0, 0, applied_haircut_bps));
    }
    let total_shares = vault.total_shares.to_u128();
    let gross_micro = mul_div_u128_floor(
        pledged_amount as u128,
        wd_nav.saturating_add(VIRTUAL_ASSETS),
        total_shares.saturating_add(VIRTUAL_SHARES),
    );
    let net_micro = mul_div_u128_floor(
        gross_micro,
        (BPS_SCALE_U64 as u128).saturating_sub(applied_haircut_bps as u128),
        BPS_SCALE_U128,
    );
    let max_i64 = i64::MAX as u128;
    let clamped_net = net_micro.min(max_i64) as u64;
    let clamped_gross = gross_micro.min(max_i64) as u64;
    Ok((clamped_net, clamped_gross, applied_haircut_bps))
}

/// Compute haircutted collateral valuation directly against a live `TrancheVaultState` (`source_kind=1`).
#[inline(never)]
pub fn compute_tranche_collateral_ext_value_micro(
    vault: &TrancheVaultState,
    pledged_amount: u64,
    receipt_decimals: u8,
    haircut_bps_hint: u16,
) -> MeridianResult<(u64, u16)> {
    let (net, _gross, hc) = compute_tranche_collateral_ext_gross_and_net_micro(
        vault,
        pledged_amount,
        receipt_decimals,
        haircut_bps_hint,
    )?;
    Ok((net, hc))
}

const STRUCTURED_PAR_NAV_MICRO: u64 = 1_000_000;
const STRUCTURED_SERIES_STATUS_ACTIVE: u8 = 1;
const STRUCTURED_SERIES_STATUS_MAX: u8 = 9;
const STRUCTURED_SERIES_TYPE_FIXED: u8 = 0;
const STRUCTURED_SERIES_TYPE_OPEN_ENDED: u8 = 1;
const STRUCTURED_TEMPLATE_MBASIS_SOL: u8 = 0;
const STRUCTURED_TEMPLATE_SOL_AUTOCALLABLE: u8 = 1;
const STRUCTURED_TEMPLATE_SOL_COVERED_CALL: u8 = 2;
const STRUCTURED_TEMPLATE_BASIS_TRADE: u8 = 3;
const STRUCTURED_TEMPLATE_REVERSE_CONVERTIBLE: u8 = 4;
const STRUCTURED_TEMPLATE_PPN: u8 = 5;
const STRUCTURED_TEMPLATE_DCI: u8 = 6;
const STRUCTURED_TEMPLATE_SHARK_FIN: u8 = 7;
const STRUCTURED_TEMPLATE_LEVERAGED_BOOSTER: u8 = 8;
const STRUCTURED_TEMPLATE_CLN: u8 = 9;
const STRUCTURED_TEMPLATE_ETN: u8 = 10;
const STRUCTURED_TEMPLATE_RANGE_ACCRUAL: u8 = 11;
const STRUCTURED_TEMPLATE_FIXED_YIELD: u8 = 12;
const STRUCTURED_TEMPLATE_DELTA_NEUTRAL_YIELD: u8 = 13;
const STRUCTURED_LEG_KIND_OPTION: u8 = 2;
const STRUCTURED_LEG_KIND_DIGITAL_SIMPLEX: u8 = 3;
const STRUCTURED_LEG_FLAG_IS_PUT: u8 = 1 << 0;
const STRUCTURED_ETN_DEFAULT_EQ_MARKET_ID: u16 = 9;

#[inline(never)]
fn resolve_structured_initial_spot(view: &StructuredSeriesCollateralView) -> u64 {
    if view.template_kind == STRUCTURED_TEMPLATE_ETN
        && view.leg_count >= 2
        && view.legs[1].strike_micro > 0
    {
        return view.legs[1].strike_micro;
    }
    if view.leg_count >= 1
        && matches!(
            view.template_kind,
            STRUCTURED_TEMPLATE_SOL_AUTOCALLABLE
                | STRUCTURED_TEMPLATE_SOL_COVERED_CALL
                | STRUCTURED_TEMPLATE_DCI
                | STRUCTURED_TEMPLATE_LEVERAGED_BOOSTER
        )
        && view.legs[0].strike_micro > 0
        && view.legs[0].leg_kind != STRUCTURED_LEG_KIND_OPTION
        && view.legs[0].leg_kind != STRUCTURED_LEG_KIND_DIGITAL_SIMPLEX
    {
        return view.legs[0].strike_micro;
    }
    if view.template_kind == STRUCTURED_TEMPLATE_LEVERAGED_BOOSTER
        && view.leg_count >= 1
        && view.legs[0].qty_per_share_e6 != 0
    {
        let half = view.legs[0].qty_per_share_e6.unsigned_abs() / 2;
        if half > 0 {
            return div_u128_floor(1_000_000_000_000u128, half as u128) as u64;
        }
    }
    0
}

#[inline(never)]
fn compute_structured_conservative_mtm_unit_nav_micro(
    view: &StructuredSeriesCollateralView,
    live_spot_micro: u64,
    now_ts_s: i64,
    for_new_pledge: bool,
) -> MeridianResult<u64> {
    if view.status == 0
        || view.status > STRUCTURED_SERIES_STATUS_MAX
        || view.template_kind > STRUCTURED_TEMPLATE_DELTA_NEUTRAL_YIELD
        || view.series_type > STRUCTURED_SERIES_TYPE_OPEN_ENDED
        || view.risk_group_id >= 3
    {
        return Err(MeridianError::InvalidCollateralSource);
    }
    let expected_type = if matches!(
        view.template_kind,
        STRUCTURED_TEMPLATE_MBASIS_SOL | STRUCTURED_TEMPLATE_ETN
    ) {
        STRUCTURED_SERIES_TYPE_OPEN_ENDED
    } else {
        STRUCTURED_SERIES_TYPE_FIXED
    };
    if view.series_type != expected_type {
        return Err(MeridianError::InvalidCollateralSource);
    }

    if for_new_pledge {
        if view.status != STRUCTURED_SERIES_STATUS_ACTIVE || view.circuit_breaker_tripped != 0 {
            return Err(MeridianError::InvalidCollateralSource);
        }
        if view.series_type == STRUCTURED_SERIES_TYPE_FIXED && view.expiry_ts_s <= 0 {
            return Err(MeridianError::InvalidCollateralSource);
        }
        if view.expiry_ts_s > 0 && now_ts_s >= view.expiry_ts_s {
            return Err(MeridianError::OptionSeriesExpired);
        }
    } else if view.status >= 2 {
        return Ok(view
            .settled_payout_per_share_micro
            .min(view.nav_per_share_micro));
    } else if view.circuit_breaker_tripped != 0
        || (view.expiry_ts_s > 0 && now_ts_s >= view.expiry_ts_s)
    {
        return Ok(0);
    } else if view.series_type == STRUCTURED_SERIES_TYPE_FIXED && view.expiry_ts_s <= 0 {
        return Err(MeridianError::InvalidCollateralSource);
    }

    if live_spot_micro == 0 {
        return Err(MeridianError::OracleStaleOrInvalid);
    }

    if view.template_kind == STRUCTURED_TEMPLATE_MBASIS_SOL {
        let is_missing_or_future = view.last_funding_check_ts_s <= 0
            || view.last_funding_check_ts_s > now_ts_s.saturating_add(30);
        let age_s = if is_missing_or_future {
            i64::MAX
        } else {
            now_ts_s.saturating_sub(view.last_funding_check_ts_s)
        };
        if for_new_pledge {
            if age_s > MBASIS_FUNDING_CHECK_MAX_AGE_S {
                return Err(MeridianError::OracleStaleOrInvalid);
            }
            return Ok(view.nav_per_share_micro);
        }
        if age_s > MBASIS_FUNDING_CHECK_HARD_STALE_S {
            return Ok(0);
        }
        if age_s > MBASIS_FUNDING_CHECK_MAX_AGE_S {
            let md = mul_div_u128_floor(view.nav_per_share_micro as u128, 9_000, BPS_SCALE_U128);
            return Ok(u64::try_from(md).unwrap_or(u64::MAX));
        }
        return Ok(view.nav_per_share_micro);
    }

    if view.template_kind == STRUCTURED_TEMPLATE_ETN {
        let init_spot = resolve_structured_initial_spot(view);
        if init_spot == 0 {
            return Err(MeridianError::InvalidCollateralSource);
        }
        let is_squared =
            view.leg_count >= 2 && view.legs[1].market_id == STRUCTURED_ETN_DEFAULT_EQ_MARKET_ID;
        let r1 = mul_div_u128_floor(
            STRUCTURED_PAR_NAV_MICRO as u128,
            live_spot_micro as u128,
            init_spot as u128,
        );
        let mtm = if is_squared {
            mul_div_u128_floor(r1, live_spot_micro as u128, init_spot as u128)
        } else {
            r1
        };
        return Ok(u64::try_from(mtm).unwrap_or(u64::MAX));
    }

    let init_spot = resolve_structured_initial_spot(view);
    let ref_spot = if init_spot > 0 {
        init_spot
    } else if view.strike_price_micro > 0 {
        view.strike_price_micro
    } else {
        live_spot_micro
    };

    let conservative_exit = match view.template_kind {
        STRUCTURED_TEMPLATE_SOL_AUTOCALLABLE => {
            if view.strike_price_micro == 0 {
                return Err(MeridianError::InvalidCollateralSource);
            }
            if live_spot_micro < view.strike_price_micro && live_spot_micro < ref_spot {
                u64::try_from(mul_div_u128_floor(
                    STRUCTURED_PAR_NAV_MICRO as u128,
                    live_spot_micro as u128,
                    ref_spot as u128,
                ))
                .unwrap_or(u64::MAX)
                .min(STRUCTURED_PAR_NAV_MICRO)
            } else {
                STRUCTURED_PAR_NAV_MICRO
            }
        }
        STRUCTURED_TEMPLATE_SOL_COVERED_CALL => {
            if view.strike_price_micro == 0 {
                return Err(MeridianError::InvalidCollateralSource);
            }
            let capped_spot = live_spot_micro.min(view.strike_price_micro);
            u64::try_from(mul_div_u128_floor(
                STRUCTURED_PAR_NAV_MICRO as u128,
                capped_spot as u128,
                ref_spot as u128,
            ))
            .unwrap_or(u64::MAX)
            .min(STRUCTURED_PAR_NAV_MICRO)
        }
        STRUCTURED_TEMPLATE_REVERSE_CONVERTIBLE => {
            if view.strike_price_micro == 0 {
                return Err(MeridianError::InvalidCollateralSource);
            }
            if live_spot_micro < view.strike_price_micro {
                u64::try_from(mul_div_u128_floor(
                    STRUCTURED_PAR_NAV_MICRO as u128,
                    live_spot_micro as u128,
                    view.strike_price_micro as u128,
                ))
                .unwrap_or(u64::MAX)
                .min(STRUCTURED_PAR_NAV_MICRO)
            } else {
                STRUCTURED_PAR_NAV_MICRO
            }
        }
        STRUCTURED_TEMPLATE_DCI => {
            if view.strike_price_micro == 0 {
                return Err(MeridianError::InvalidCollateralSource);
            }
            let is_put_mode = (view.leg_count >= 2
                && (view.legs[1].flags & STRUCTURED_LEG_FLAG_IS_PUT) != 0)
                || (view.leg_count < 2 && view.strike_price_micro < ref_spot);
            let base = if is_put_mode {
                if live_spot_micro < view.strike_price_micro {
                    u64::try_from(mul_div_u128_floor(
                        STRUCTURED_PAR_NAV_MICRO as u128,
                        live_spot_micro as u128,
                        view.strike_price_micro as u128,
                    ))
                    .unwrap_or(u64::MAX)
                } else {
                    STRUCTURED_PAR_NAV_MICRO
                }
            } else {
                let eff_spot = live_spot_micro.min(view.strike_price_micro);
                u64::try_from(mul_div_u128_floor(
                    STRUCTURED_PAR_NAV_MICRO as u128,
                    eff_spot as u128,
                    ref_spot as u128,
                ))
                .unwrap_or(u64::MAX)
            };
            base.min(STRUCTURED_PAR_NAV_MICRO)
        }
        STRUCTURED_TEMPLATE_LEVERAGED_BOOSTER => {
            if view.strike_price_micro == 0
                || view.barrier_ki_micro == 0
                || view.barrier_ki_micro >= view.strike_price_micro
            {
                return Err(MeridianError::InvalidCollateralSource);
            }
            let collared = live_spot_micro.clamp(view.barrier_ki_micro, view.strike_price_micro);
            let delta = (collared as i128).saturating_sub(ref_spot as i128);
            let pnl = mul_div_i128_trunc(
                2i128.saturating_mul(STRUCTURED_PAR_NAV_MICRO as i128),
                delta,
                ref_spot as i128,
            );
            let intrinsic =
                u64::try_from(((STRUCTURED_PAR_NAV_MICRO as i128).saturating_add(pnl)).max(0))
                    .unwrap_or(u64::MAX);
            intrinsic.min(STRUCTURED_PAR_NAV_MICRO)
        }
        STRUCTURED_TEMPLATE_DELTA_NEUTRAL_YIELD => {
            let (k_sc, k_lc, k_sp, k_lp, wing_qty_e6) = if view.leg_count >= 6 {
                (
                    view.legs[2].strike_micro,
                    view.legs[3].strike_micro,
                    view.legs[4].strike_micro,
                    view.legs[5].strike_micro,
                    view.legs[2].qty_per_share_e6.unsigned_abs(),
                )
            } else {
                (
                    view.strike_price_micro,
                    view.strike_price_micro,
                    view.barrier_ki_micro,
                    view.barrier_ki_micro,
                    0,
                )
            };
            let upper_loss = if k_sc > 0 && live_spot_micro > k_sc {
                live_spot_micro.min(k_lc).saturating_sub(k_sc)
            } else {
                0
            };
            let lower_loss = if k_sp > 0 && live_spot_micro < k_sp {
                k_sp.saturating_sub(live_spot_micro.max(k_lp))
            } else {
                0
            };
            let condor_loss = u64::try_from(mul_div_u128_floor(
                wing_qty_e6 as u128,
                upper_loss.saturating_add(lower_loss) as u128,
                1_000_000,
            ))
            .unwrap_or(u64::MAX);
            STRUCTURED_PAR_NAV_MICRO.saturating_sub(condor_loss)
        }
        STRUCTURED_TEMPLATE_SHARK_FIN => {
            if view.strike_price_micro == 0 || view.barrier_ki_micro <= view.strike_price_micro {
                return Err(MeridianError::InvalidCollateralSource);
            }
            STRUCTURED_PAR_NAV_MICRO
        }
        STRUCTURED_TEMPLATE_PPN
        | STRUCTURED_TEMPLATE_BASIS_TRADE
        | STRUCTURED_TEMPLATE_CLN
        | STRUCTURED_TEMPLATE_RANGE_ACCRUAL
        | STRUCTURED_TEMPLATE_FIXED_YIELD => STRUCTURED_PAR_NAV_MICRO,
        _ => return Err(MeridianError::InvalidCollateralSource),
    };

    Ok(view.nav_per_share_micro.min(conservative_exit))
}

/// Compute `(haircutted_value_micro, unhaircutted_gross_micro, applied_haircut_bps, receipt_mint, status)`
/// against a read-only `StructuredNoteSeries` buffer (`source_kind=2`) using live oracle spot MTM bounds,
/// status/expiry/staleness validation, and terminal payout handling.
#[inline(never)]
pub fn compute_structured_collateral_ext_gross_and_net_micro(
    series_data: &[u8],
    pledged_amount: u64,
    receipt_decimals: u8,
    haircut_bps_hint: u16,
    live_spot_micro: u64,
    now_ts_s: i64,
    for_new_pledge: bool,
) -> MeridianResult<(u64, u64, u16, [u8; 32], u8)> {
    let view = read_structured_series_collateral_view(series_data)?;
    let unit_nav_micro = compute_structured_conservative_mtm_unit_nav_micro(
        &view,
        live_spot_micro,
        now_ts_s,
        for_new_pledge,
    )?;
    let (value_micro, gross_micro, applied_haircut_bps) = compute_collateral_ext_gross_and_net_micro(
        pledged_amount,
        unit_nav_micro,
        receipt_decimals,
        COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
        0,
        haircut_bps_hint,
    )?;
    Ok((
        value_micro,
        gross_micro,
        applied_haircut_bps,
        view.receipt_mint,
        view.status,
    ))
}

/// Compute haircutted collateral valuation against a read-only `StructuredNoteSeries` buffer (`source_kind=2`)
/// using live oracle spot MTM bounds, status/expiry validation, and terminal payout handling.
#[inline(never)]
pub fn compute_structured_collateral_ext_value_micro(
    series_data: &[u8],
    pledged_amount: u64,
    receipt_decimals: u8,
    haircut_bps_hint: u16,
    live_spot_micro: u64,
    now_ts_s: i64,
    for_new_pledge: bool,
) -> MeridianResult<(u64, u16, [u8; 32], u8)> {
    let (value_micro, _gross_micro, applied_haircut_bps, receipt_mint, status) =
        compute_structured_collateral_ext_gross_and_net_micro(
            series_data,
            pledged_amount,
            receipt_decimals,
            haircut_bps_hint,
            live_spot_micro,
            now_ts_s,
            for_new_pledge,
        )?;
    Ok((value_micro, applied_haircut_bps, receipt_mint, status))
}

/// Synchronize `CollateralExt::flags` based on `pledged_amount`.
#[inline(never)]
pub fn sync_collateral_ext_flags(coll_ext: &mut CollateralExt) {
    if coll_ext.pledged_amount > 0 {
        coll_ext.flags |= COLLATERAL_FLAG_ACTIVE_PLEDGE;
    } else {
        coll_ext.flags &= !COLLATERAL_FLAG_ACTIVE_PLEDGE;
        coll_ext.collateral_value_micro = 0;
    }
}

// ============================================================================
// 4. 6-STEP BAD-DEBT WATERFALL & SENIOR BASIS SHOCK (`0x25`)
// ============================================================================

#[inline(never)]
fn reset_tranche_24h_window_if_needed(vault: &mut TrancheVaultState, now_ts_s: i64) {
    if vault.loss_window_start_ts_s == 0
        || now_ts_s.saturating_sub(vault.loss_window_start_ts_s) >= SECONDS_PER_DAY_I64
    {
        vault.loss_window_start_ts_s = now_ts_s;
        vault.realized_loss_24h_micro = 0;
        vault.peak_equity_24h_micro = vault.realized_equity_micro.max(0) as u64;
    }
}

#[inline(never)]
fn tranche_single_market_cap_micro(vault: &TrancheVaultState) -> u64 {
    let eq = vault.realized_equity_micro.max(0) as u128;
    u64::try_from(mul_div_u128_floor(
        eq,
        vault.max_single_market_loss_bps as u128,
        BPS_SCALE_U128,
    ))
    .unwrap_or(u64::MAX)
}

/// Dynamic Live-Locked Conservation Bound `R_eff(m, t)` (`Blueprint §3.2 #3`, aligned 1-to-1 with MTUVE):
///
/// - For `MARKET_TIER_GRADUATED_CAP`:
///   `R_eff(m, t) = min(agg_tranche_cap_micro, floor(0.80 * (F_burned + B_active)) - cum_grad_backstop_drawn, floor(0.25 * D_eff), R_anomaly_fastpath)`
/// - For `MARKET_TIER_BLUE_CHIP`:
///   `R_eff(m, t) = min(agg_tranche_cap_micro, R_anomaly_fastpath)`
/// - For `MARKET_TIER_PERMISSIONLESS_UNGRADUATED` (or unknown tier): `0` (100% isolated / ADL).
///
/// `R_anomaly_fastpath = floor(0.08 * D_eff)` whenever `in_anomaly_cooldown != 0 && now_ts_s < anomaly_cooldown_until_ts_s`
/// OR `active_10m_debt > floor(0.08 * D_eff)` (otherwise unconstrained `u64::MAX`), where `active_10m_debt`
/// automatically expires to `0` once `now_ts_s - anomaly_window_start_ts_s >= ANOMALY_WINDOW_SEC` (`[P2-1]`).
#[inline(never)]
pub fn compute_effective_market_var_cap_micro(
    ledger: &MarketRiskLedger,
    agg_tranche_cap_micro: u64,
    now_ts_s: i64,
) -> u64 {
    let anomaly_cap_micro =
        u64::try_from(mul_div_u128_floor(ledger.d_eff_micro as u128, 8, 100)).unwrap_or(u64::MAX);
    let in_active_cooldown =
        ledger.in_anomaly_cooldown != 0 && now_ts_s < ledger.anomaly_cooldown_until_ts_s;
    let active_10m_debt = if ledger.anomaly_window_start_ts_s > 0
        && now_ts_s.saturating_sub(ledger.anomaly_window_start_ts_s) < ANOMALY_WINDOW_SEC
    {
        ledger.agg_bad_debt_10m_micro
    } else {
        0
    };
    let r_anomaly_fastpath = if in_active_cooldown || active_10m_debt > anomaly_cap_micro {
        anomaly_cap_micro
    } else {
        u64::MAX
    };

    match ledger.market_tier {
        MARKET_TIER_GRADUATED_CAP => {
            let burned_plus_bond = (ledger.grad_net_burned_fees_micro as u128)
                .saturating_add(ledger.grad_active_bond_micro as u128);
            let conservation_cap_micro =
                u64::try_from(mul_div_u128_floor(burned_plus_bond, 80, 100))
                    .unwrap_or(u64::MAX)
                    .saturating_sub(ledger.cum_grad_backstop_drawn_micro());
            let depth_cap_micro =
                u64::try_from(mul_div_u128_floor(ledger.d_eff_micro as u128, 25, 100))
                    .unwrap_or(u64::MAX);
            agg_tranche_cap_micro
                .min(conservation_cap_micro)
                .min(depth_cap_micro)
                .min(r_anomaly_fastpath)
        }
        MARKET_TIER_BLUE_CHIP => agg_tranche_cap_micro.min(r_anomaly_fastpath),
        _ => 0,
    }
}

/// Exact integer Herfindahl effective participant count `N_eff = floor(10_000_000_000 / sum(s_i^2))`
/// in `1e-2` fixed-point units (`1_000` = `10.00` equal traders; `100` = `1.00` whale).
/// Fails closed (returns `0`) if `volume_shares_bps` is empty or `sum(s_i) != 10_000`.
#[inline(never)]
pub fn compute_effective_trader_dispersion_n_eff_e2(volume_shares_bps: &[u16]) -> u32 {
    if volume_shares_bps.is_empty() {
        return 0;
    }
    let mut sum_bps: u64 = 0;
    let mut sum_sq: u128 = 0;
    for &share in volume_shares_bps {
        sum_bps = sum_bps.saturating_add(share as u64);
        let s = share as u128;
        sum_sq = sum_sq.saturating_add(s.saturating_mul(s));
    }
    if sum_bps != BPS_SCALE_U64 || sum_sq == 0 {
        return 0;
    }
    let n_eff_u128 = div_u128_floor(10_000_000_000u128, sum_sq);
    u32::try_from(n_eff_u128).unwrap_or(u32::MAX)
}

/// Enforces the `5%/hr` graduation fee-credit velocity ceiling cleanly without overflow:
/// `min(requested_delta_micro, floor(min_real_fees_micro * 500 * elapsed_sec / (10_000 * 3_600)))`.
/// Returns `0` when `elapsed_sec <= 0` or `min_real_fees_micro == 0`.
#[inline(never)]
pub fn compute_capped_hourly_fee_credit_micro(
    requested_delta_micro: u64,
    elapsed_sec: i64,
    min_real_fees_micro: u64,
) -> u64 {
    if requested_delta_micro == 0 || elapsed_sec <= 0 || min_real_fees_micro == 0 {
        return 0;
    }
    let scaled_fees =
        (min_real_fees_micro as u128).saturating_mul(GRAD_MAX_HOURLY_FEE_CREDIT_BPS as u128);
    let cap_u128 = mul_div_u128_floor(
        scaled_fees,
        elapsed_sec as u128,
        BPS_SCALE_U128.saturating_mul(SECONDS_PER_HOUR_I64 as u128),
    );
    let cap_micro = u64::try_from(cap_u128).unwrap_or(u64::MAX);
    requested_delta_micro.min(cap_micro)
}

/// Evaluates all 4 hardened anti-wash graduation gates (`Blueprint §3.2 #3`):
/// 1. `ckpt_count >= 73` (`MICRO_GRAD_MIN_CKPTS`)
/// 2. `net_burned_fees_micro >= 2_500_000_000` (`MICRO_GRAD_MIN_REAL_FEES_MICRO`)
/// 3. `d_eff_micro > 0` and `anomaly_rem_s == 0`
/// 4. `n_eff_e2 >= 1_000` (`GRAD_MIN_N_EFF_E2`, `N_eff >= 10.00`)
#[inline(never)]
pub fn evaluate_hardened_4gate_graduation(
    ckpt_count: u32,
    net_burned_fees_micro: u64,
    d_eff_micro: u64,
    n_eff_e2: u32,
    anomaly_rem_s: i64,
) -> MeridianResult<()> {
    if ckpt_count < (MICRO_GRAD_MIN_CKPTS as u32)
        || net_burned_fees_micro < MICRO_GRAD_MIN_REAL_FEES_MICRO
        || d_eff_micro == 0
        || n_eff_e2 < GRAD_MIN_N_EFF_E2
        || anomaly_rem_s != 0
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn absorb_from_tranche(
    vault: &mut TrancheVaultState,
    rem: &mut u64,
    mkt_cap_rem: &mut u64,
    mkt_loss_24h: &mut u64,
    cluster_loss_24h: &mut u64,
    cluster_backstop_drawn: &mut u64,
    max_cluster_loss_override_bps: u16,
    protect_virtual_floor: bool,
) -> (u64, bool) {
    if *rem == 0 || *mkt_cap_rem == 0 {
        return (0, false);
    }
    let eq = vault.realized_equity_micro.max(0) as u64;
    if eq == 0 {
        return (0, false);
    }
    let floor_eq = u64::try_from(mul_div_u128_floor(
        vault.peak_equity_24h_micro as u128,
        BPS_SCALE_U128.saturating_sub(vault.global_dd_halt_bps as u128),
        BPS_SCALE_U128,
    ))
    .unwrap_or(u64::MAX);
    let cap_global = eq.saturating_sub(floor_eq);

    let single_mkt_cap = tranche_single_market_cap_micro(vault);
    let single_mkt_rem = single_mkt_cap.saturating_sub(*mkt_loss_24h);

    let eff_cluster_bps = if max_cluster_loss_override_bps > 0
        && max_cluster_loss_override_bps < vault.max_cluster_loss_bps
    {
        max_cluster_loss_override_bps
    } else {
        vault.max_cluster_loss_bps
    };
    let cluster_cap = u64::try_from(mul_div_u128_floor(
        eq as u128,
        eff_cluster_bps as u128,
        BPS_SCALE_U128,
    ))
    .unwrap_or(u64::MAX);
    let cluster_rem = cluster_cap.saturating_sub(*cluster_loss_24h);

    let equity_cap = if protect_virtual_floor {
        eq.saturating_sub(vault.sitg_basis_reserve_micro)
            .saturating_sub(VIRTUAL_ASSETS as u64)
    } else {
        eq
    };

    let take = (*rem)
        .min(*mkt_cap_rem)
        .min(cap_global)
        .min(single_mkt_rem)
        .min(cluster_rem)
        .min(equity_cap);
    if take == 0 {
        return (0, false);
    }

    *rem = rem.saturating_sub(take);
    *mkt_cap_rem = mkt_cap_rem.saturating_sub(take);
    let take_i64 = i64::try_from(take).unwrap_or(i64::MAX);
    vault.realized_equity_micro = vault.realized_equity_micro.saturating_sub(take_i64);
    vault.realized_loss_24h_micro = vault.realized_loss_24h_micro.saturating_add(take);
    vault.cum_losses_absorbed_micro = vault.cum_losses_absorbed_micro.saturating_add(take);
    *mkt_loss_24h = mkt_loss_24h.saturating_add(take);
    *cluster_loss_24h = cluster_loss_24h.saturating_add(take);
    *cluster_backstop_drawn = cluster_backstop_drawn.saturating_add(take);

    let wiped = if protect_virtual_floor {
        (vault.realized_equity_micro as i128) <= (VIRTUAL_ASSETS as i128)
    } else {
        vault.realized_equity_micro <= 0
    } && vault.total_shares.to_u128() > 0;
    if wiped {
        vault.allow_deposit = 0;
        vault.share_epoch = vault.share_epoch.saturating_add(1);
    }
    (take, wiped)
}

/// Execute the 6-step `exp3` + `exp5` bad-debt waterfall (`Fee Reserve -> SITG -> mTAIL -> mLP -> ADL`),
/// enforcing rolling 10m/24h windows, `> 0.08 * D_eff` anomaly fast-path, dynamic live-locked
/// `R_eff` conservation bounds across aggregate `SITG + mTAIL + mLP`, and 100% `mUSD-Senior` exemption.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn execute_bad_debt_waterfall_6step(
    ledger: &mut MarketRiskLedger,
    cluster: &mut CorrelationClusterState,
    sitg: &mut TrancheVaultState,
    m_tail: &mut TrancheVaultState,
    m_lp: &mut TrancheVaultState,
    bad_debt_micro: u64,
    fee_reserve_available_micro: u64,
    now_ts_s: i64,
) -> MeridianResult<WaterfallOutcome> {
    if sitg.tranche_kind != TRANCHE_SITG
        || m_tail.tranche_kind != TRANCHE_MTAIL
        || m_lp.tranche_kind != TRANCHE_MLP
    {
        return Err(MeridianError::InvalidTrancheKind);
    }
    if ledger.cluster_id != cluster.cluster_id {
        return Err(MeridianError::UnauthorizedCaller);
    }

    // Rolling 24h market loss window reset
    if ledger.loss_window_start_ts_s == 0
        || now_ts_s.saturating_sub(ledger.loss_window_start_ts_s) >= SECONDS_PER_DAY_I64
    {
        ledger.loss_window_start_ts_s = now_ts_s;
        ledger.sitg_loss_24h_micro = 0;
        ledger.m_tail_loss_24h_micro = 0;
        ledger.m_lp_loss_24h_micro = 0;
        ledger.fee_res_loss_24h_micro = 0;
    }

    // Rolling 10m anomaly window reset
    if ledger.anomaly_window_start_ts_s == 0
        || now_ts_s.saturating_sub(ledger.anomaly_window_start_ts_s) >= ANOMALY_WINDOW_SEC
    {
        ledger.anomaly_window_start_ts_s = now_ts_s;
        ledger.agg_bad_debt_10m_micro = 0;
    }
    if ledger.in_anomaly_cooldown != 0 && now_ts_s >= ledger.anomaly_cooldown_until_ts_s {
        ledger.in_anomaly_cooldown = 0;
    }

    // Rolling 24h cluster loss window reset
    if cluster.window_start_ts_s == 0
        || now_ts_s.saturating_sub(cluster.window_start_ts_s) >= SECONDS_PER_DAY_I64
    {
        cluster.window_start_ts_s = now_ts_s;
        cluster.sitg_cluster_loss_24h_micro = 0;
        cluster.m_tail_cluster_loss_24h_micro = 0;
        cluster.m_lp_cluster_loss_24h_micro = 0;
    }
    cluster.last_update_ts_s = now_ts_s;

    reset_tranche_24h_window_if_needed(sitg, now_ts_s);
    reset_tranche_24h_window_if_needed(m_tail, now_ts_s);
    reset_tranche_24h_window_if_needed(m_lp, now_ts_s);

    let mut out = WaterfallOutcome::default();
    if bad_debt_micro == 0 {
        return Ok(out);
    }

    // Anomaly fast-path (> 0.08 * D_eff in 10m, including d_eff == 0 fail-closed, or active anomaly cooldown -> Step 6 ADL)
    ledger.agg_bad_debt_10m_micro = ledger.agg_bad_debt_10m_micro.saturating_add(bad_debt_micro);
    let anomaly_cap_micro =
        u64::try_from(mul_div_u128_floor(ledger.d_eff_micro as u128, 8, 100)).unwrap_or(u64::MAX);
    let anomaly_breach = ledger.agg_bad_debt_10m_micro > anomaly_cap_micro;
    if ledger.in_anomaly_cooldown != 0 || anomaly_breach {
        ledger.in_anomaly_cooldown = 1;
        ledger.anomaly_cooldown_until_ts_s = now_ts_s.saturating_add(ANOMALY_WINDOW_SEC);
        cluster.flags |= CLUSTER_FLAG_ANOMALY_HALT;
        ledger.adl_extinguished_total_micro = ledger
            .adl_extinguished_total_micro
            .saturating_add(bad_debt_micro);
        out.adl_extinguished_micro = bad_debt_micro;
        out.anomaly_triggered = true;
        return Ok(out);
    }

    // Step 1: Fee / Insurance reserve
    let use_fee = bad_debt_micro.min(fee_reserve_available_micro);
    let mut rem = bad_debt_micro.saturating_sub(use_fee);
    ledger.fee_res_loss_24h_micro = ledger.fee_res_loss_24h_micro.saturating_add(use_fee);
    out.fee_reserve_used_micro = use_fee;
    if rem == 0 {
        return Ok(out);
    }

    // Step 2: Dynamic Market Backstop Cap `R_eff(m, t)` across aggregate `SITG + mTAIL + mLP`
    let agg_tranche_cap_micro = tranche_single_market_cap_micro(sitg)
        .saturating_add(tranche_single_market_cap_micro(m_tail))
        .saturating_add(tranche_single_market_cap_micro(m_lp));
    let already_drawn = ledger
        .sitg_loss_24h_micro
        .saturating_add(ledger.m_tail_loss_24h_micro)
        .saturating_add(ledger.m_lp_loss_24h_micro);
    let mut mkt_cap_rem = match ledger.market_tier {
        MARKET_TIER_GRADUATED_CAP => {
            let burned_plus_bond = (ledger.grad_net_burned_fees_micro as u128)
                .saturating_add(ledger.grad_active_bond_micro as u128);
            let lifetime_conservation_rem =
                u64::try_from(mul_div_u128_floor(burned_plus_bond, 80, 100))
                    .unwrap_or(u64::MAX)
                    .saturating_sub(ledger.cum_grad_backstop_drawn_micro());
            let depth_cap_micro =
                u64::try_from(mul_div_u128_floor(ledger.d_eff_micro as u128, 25, 100))
                    .unwrap_or(u64::MAX);
            // Intersect rolling 24h remaining capacity with monotonic lifetime conservation budget
            // so neither same-day multi-shock double-subtraction nor Day-2 24h reset drain can occur.
            agg_tranche_cap_micro
                .min(depth_cap_micro)
                .saturating_sub(already_drawn)
                .min(lifetime_conservation_rem)
        }
        _ => compute_effective_market_var_cap_micro(ledger, agg_tranche_cap_micro, now_ts_s)
            .saturating_sub(already_drawn),
    };

    if mkt_cap_rem > 0 {
        // Step 3: SITG (protects VIRTUAL_ASSETS floor)
        let (sitg_taken, sitg_wiped) = absorb_from_tranche(
            sitg,
            &mut rem,
            &mut mkt_cap_rem,
            &mut ledger.sitg_loss_24h_micro,
            &mut cluster.sitg_cluster_loss_24h_micro,
            &mut cluster.cluster_backstop_drawn_micro,
            cluster.max_cluster_loss_override_bps,
            true,
        );
        out.sitg_absorbed_micro = sitg_taken;
        if sitg_wiped {
            out.wipe_epochs_bumped_mask |= 1 << 0;
        }

        // Step 4: mTAIL
        let (tail_taken, tail_wiped) = absorb_from_tranche(
            m_tail,
            &mut rem,
            &mut mkt_cap_rem,
            &mut ledger.m_tail_loss_24h_micro,
            &mut cluster.m_tail_cluster_loss_24h_micro,
            &mut cluster.cluster_backstop_drawn_micro,
            cluster.max_cluster_loss_override_bps,
            false,
        );
        out.m_tail_absorbed_micro = tail_taken;
        if tail_wiped {
            out.wipe_epochs_bumped_mask |= 1 << 1;
        }

        // Step 5: mLP
        let (lp_taken, lp_wiped) = absorb_from_tranche(
            m_lp,
            &mut rem,
            &mut mkt_cap_rem,
            &mut ledger.m_lp_loss_24h_micro,
            &mut cluster.m_lp_cluster_loss_24h_micro,
            &mut cluster.cluster_backstop_drawn_micro,
            cluster.max_cluster_loss_override_bps,
            false,
        );
        out.m_lp_absorbed_micro = lp_taken;
        if lp_wiped {
            out.wipe_epochs_bumped_mask |= 1 << 2;
        }

        if ledger.market_tier == MARKET_TIER_GRADUATED_CAP {
            let grad_drawn_now = sitg_taken
                .saturating_add(tail_taken)
                .saturating_add(lp_taken);
            ledger.add_cum_grad_backstop_drawn_micro(grad_drawn_now);
        }
    }

    // Step 6: ADL_EXTINGUISH (mUSD-Senior is 100% exempt!)
    if rem > 0 {
        ledger.adl_extinguished_total_micro =
            ledger.adl_extinguished_total_micro.saturating_add(rem);
        out.adl_extinguished_micro = rem;
    }

    Ok(out)
}

/// Settle positive or negative `mUSD-Senior` basis PnL:
/// Negative shocks hit `sitg.sitg_basis_reserve_micro` FIRST, then `sitg.realized_equity_micro`,
/// and only any uncovered excess hits `senior.realized_equity_micro`.
#[inline(never)]
pub fn settle_senior_basis_shock(
    sitg: &mut TrancheVaultState,
    senior: &mut TrancheVaultState,
    basis_pnl_micro: i64,
) -> MeridianResult<BasisShockOutcome> {
    if sitg.tranche_kind != TRANCHE_SITG || senior.tranche_kind != TRANCHE_MUSD_SENIOR {
        return Err(MeridianError::InvalidTrancheKind);
    }
    if basis_pnl_micro >= 0 {
        if basis_pnl_micro > 0 && senior.share_epoch != senior.active_mint_epoch {
            return Err(MeridianError::DepositsDisabled);
        }
        let gain = basis_pnl_micro as u64;
        senior.realized_equity_micro = senior
            .realized_equity_micro
            .checked_add(basis_pnl_micro)
            .ok_or(MeridianError::MathOverflow)?;
        if senior.realized_equity_micro > 0 {
            senior.peak_equity_24h_micro = senior
                .peak_equity_24h_micro
                .max(senior.realized_equity_micro as u64);
        }
        senior.cum_yield_routed_micro = senior.cum_yield_routed_micro.saturating_add(gain);
        return Ok(BasisShockOutcome {
            senior_gain_micro: gain,
            ..BasisShockOutcome::default()
        });
    }

    let loss = basis_pnl_micro.unsigned_abs();
    let sitg_eq_u64 = sitg.realized_equity_micro.max(0) as u64;
    let use_res = loss.min(sitg.sitg_basis_reserve_micro).min(sitg_eq_u64);
    sitg.sitg_basis_reserve_micro = sitg.sitg_basis_reserve_micro.saturating_sub(use_res);
    sitg.realized_equity_micro = sitg
        .realized_equity_micro
        .saturating_sub(i64::try_from(use_res).unwrap_or(i64::MAX));
    sitg.cum_losses_absorbed_micro = sitg.cum_losses_absorbed_micro.saturating_add(use_res);
    let mut rem = loss.saturating_sub(use_res);

    let sitg_avail =
        (sitg.realized_equity_micro.max(0) as u64).saturating_sub(VIRTUAL_ASSETS as u64);
    let use_sitg_eq = rem.min(sitg_avail);
    sitg.realized_equity_micro = sitg
        .realized_equity_micro
        .saturating_sub(i64::try_from(use_sitg_eq).unwrap_or(i64::MAX));
    sitg.cum_losses_absorbed_micro = sitg.cum_losses_absorbed_micro.saturating_add(use_sitg_eq);
    rem = rem.saturating_sub(use_sitg_eq);

    let senior_avail = senior.realized_equity_micro.max(0) as u64;
    let use_senior = rem.min(senior_avail);
    senior.realized_equity_micro = senior
        .realized_equity_micro
        .saturating_sub(i64::try_from(use_senior).unwrap_or(i64::MAX));
    senior.cum_losses_absorbed_micro = senior.cum_losses_absorbed_micro.saturating_add(use_senior);
    if use_senior > 0
        && senior.realized_equity_micro <= 0
        && senior.total_shares.to_u128() > 0
        && senior.share_epoch == senior.active_mint_epoch
    {
        senior.allow_deposit = 0;
        senior.share_epoch = senior.share_epoch.saturating_add(1);
    }

    Ok(BasisShockOutcome {
        sitg_reserve_used_micro: use_res,
        sitg_equity_used_micro: use_sitg_eq,
        senior_loss_micro: use_senior,
        senior_gain_micro: 0,
    })
}

/// Split realized gross fee yield across the 4 Blueprint §4.2 tranches
/// (`15% SITG + rounding dust, 20% mTAIL, 55% mLP, 10% mUSD-Senior`) with exact conservation.
#[inline(never)]
pub fn compute_4tranche_yield_split(total_yield_micro: u64) -> (u64, u64, u64, u64) {
    if total_yield_micro == 0 {
        return (0, 0, 0, 0);
    }
    let total = total_yield_micro as u128;
    let m_tail = mul_div_u128_floor(total, YIELD_SPLIT_MTAIL_BPS, BPS_SCALE_U128) as u64;
    let m_lp = mul_div_u128_floor(total, YIELD_SPLIT_MLP_BPS, BPS_SCALE_U128) as u64;
    let senior = mul_div_u128_floor(total, YIELD_SPLIT_SENIOR_BPS, BPS_SCALE_U128) as u64;
    let sitg = total_yield_micro
        .saturating_sub(m_tail)
        .saturating_sub(m_lp)
        .saturating_sub(senior);
    (sitg, m_tail, m_lp, senior)
}

/// Route realized fee/funding yield to a tranche vault, updating `peak_equity_24h_micro`
/// and replenishing `sitg.sitg_basis_reserve_micro` by 30% of SITG yield (up to 30% of equity).
#[inline(never)]
pub fn route_tranche_yield(vault: &mut TrancheVaultState, yield_micro: u64) -> MeridianResult<()> {
    if vault.tranche_kind > TRANCHE_MUSD_SENIOR {
        return Err(MeridianError::InvalidTrancheKind);
    }
    if vault.tranche_kind != TRANCHE_SITG && vault.share_epoch != vault.active_mint_epoch {
        return Err(MeridianError::DepositsDisabled);
    }
    if yield_micro == 0 {
        return Ok(());
    }
    let next_eq = (vault.realized_equity_micro as i128).saturating_add(yield_micro as i128);
    if next_eq > (i64::MAX as i128) {
        return Err(MeridianError::MathOverflow);
    }
    vault.realized_equity_micro = next_eq as i64;
    vault.cum_yield_routed_micro = vault.cum_yield_routed_micro.saturating_add(yield_micro);
    if vault.realized_equity_micro > 0 {
        vault.peak_equity_24h_micro = vault
            .peak_equity_24h_micro
            .max(vault.realized_equity_micro as u64);
    }
    if vault.tranche_kind == TRANCHE_SITG {
        let res_add = mul_div_u128_floor(
            yield_micro as u128,
            SITG_BASIS_RESERVE_SHARE_BPS,
            BPS_SCALE_U128,
        )
        .min(u64::MAX as u128) as u64;
        let max_res = mul_div_u128_floor(
            vault.realized_equity_micro.max(0) as u128,
            SITG_BASIS_RESERVE_SHARE_BPS,
            BPS_SCALE_U128,
        )
        .min(u64::MAX as u128) as u64;
        let cur_eq = vault.realized_equity_micro.max(0) as u64;
        let cur_res = vault.sitg_basis_reserve_micro.min(cur_eq);
        let cap = max_res.max(cur_res);
        vault.sitg_basis_reserve_micro = cur_res.saturating_add(res_add).min(cap);
    }
    Ok(())
}

// ============================================================================
// 5. ERC-4626 VIRTUAL SHARE DEPOSIT & WITHDRAWAL QUEUE ENGINE (`0x35`)
// ============================================================================

/// Compute shares to mint for `amount_micro` using `deposit_nav` (includes positive `unrealized_pnl_inv_micro`
/// so depositors cannot sandwich positive MTM inventory PnL) and virtual shares/assets (`1_000_000`).
#[inline(never)]
pub fn compute_tranche_deposit_shares(
    vault: &TrancheVaultState,
    amount_micro: u64,
    min_shares_out: u64,
) -> MeridianResult<u128> {
    if vault.allow_deposit == 0
        || (vault.realized_equity_micro <= 0 && vault.total_shares.to_u128() > 0)
        || vault.share_epoch != vault.active_mint_epoch
    {
        return Err(MeridianError::DepositsDisabled);
    }
    if amount_micro < MIN_DEPOSIT_MICRO {
        return Err(MeridianError::DepositBelowMinimum);
    }
    if vault.deposit_tvl_cap_micro > 0 {
        let next_equity = (vault.realized_equity_micro.max(0) as u64)
            .checked_add(amount_micro)
            .ok_or(MeridianError::MathOverflow)?;
        if next_equity > vault.deposit_tvl_cap_micro {
            return Err(MeridianError::OiCapExceeded);
        }
    }
    let nav_dep = tranche_deposit_nav_micro(vault);
    let total_shares = vault.total_shares.to_u128();
    let shares = mul_div_u128_floor(
        amount_micro as u128,
        total_shares.saturating_add(VIRTUAL_SHARES),
        nav_dep.saturating_add(VIRTUAL_ASSETS),
    );
    if shares == 0 || shares < (min_shares_out as u128) {
        return Err(MeridianError::SlippageExceeded);
    }
    Ok(shares)
}

/// Apply a verified deposit to `TrancheVaultState`, returning minted shares as `u64`.
#[inline(never)]
pub fn apply_tranche_deposit(
    vault: &mut TrancheVaultState,
    amount_micro: u64,
    min_shares_out: u64,
) -> MeridianResult<u64> {
    let shares = compute_tranche_deposit_shares(vault, amount_micro, min_shares_out)?;
    if shares > (u64::MAX as u128) {
        return Err(MeridianError::MathOverflow);
    }
    let prev_eq = vault.realized_equity_micro.max(0) as u64;
    let next_eq = (vault.realized_equity_micro as i128).saturating_add(amount_micro as i128);
    if next_eq > (i64::MAX as i128) {
        return Err(MeridianError::MathOverflow);
    }
    vault.realized_equity_micro = next_eq as i64;
    vault.total_shares = vault.total_shares.saturating_add(shares);
    let next_eq_u64 = vault.realized_equity_micro.max(0) as u64;
    if prev_eq > 0 && vault.peak_equity_24h_micro > prev_eq {
        vault.peak_equity_24h_micro = mul_div_u128_ceil(
            vault.peak_equity_24h_micro as u128,
            next_eq_u64 as u128,
            prev_eq as u128,
        )
        .min(u64::MAX as u128) as u64;
    } else {
        vault.peak_equity_24h_micro = vault.peak_equity_24h_micro.max(next_eq_u64);
    }
    Ok(shares as u64)
}

/// Quote a withdrawal settlement or stale/dust sweep for a `WithdrawNoticeTicket`:
/// - Sweeps stale `share_epoch` or `<= DUST_SWEEP_SHARES` at `0` payout
/// - Halves epoch outflow cap when `queued_shares / total_shares > 25%` or `endogenous_group_iv_bps > 120%`
/// - Uses `withdraw_nav` (excludes positive `unrealized_pnl_inv_micro`)
/// - Computes quadratic utilization & queue haircuts + IV + stress add-ons (capped at `9,500` bps)
/// - Supports partial FIFO epoch settlement when `gross > remaining_outflow`
#[inline(never)]
pub fn compute_tranche_withdraw_quote_and_haircut(
    vault: &TrancheVaultState,
    ticket: &WithdrawNoticeTicket,
    liquid_usdc_balance: u64,
    now_ts_s: i64,
) -> MeridianResult<WithdrawQuoteOutcome> {
    if ticket.status != TICKET_STATUS_PENDING {
        return Err(MeridianError::TicketAlreadySettled);
    }
    if ticket.tranche_kind != vault.tranche_kind {
        return Err(MeridianError::InvalidTrancheKind);
    }

    let ticket_shares = ticket.shares.to_u128();
    if ticket.share_epoch_at_req != vault.share_epoch {
        return Ok(WithdrawQuoteOutcome {
            is_swept_stale_or_dust: true,
            settle_shares: ticket_shares,
            gross_assets_micro: 0,
            haircut_bps: 0,
            haircut_micro: 0,
            net_payout_micro: 0,
            remaining_ticket_shares: 0,
            effective_epoch_cap_bps: vault.max_epoch_outflow_bps,
            epoch_rolled: false,
            new_epoch_anchor_ts_s: vault.last_epoch_settle_ts_s,
            new_epoch_outflow_used_micro: vault.epoch_outflow_used_micro,
        });
    }

    if now_ts_s < ticket.earliest_settle_ts_s {
        return Err(MeridianError::WithdrawNoticeNotMatured);
    }

    if ticket_shares <= DUST_SWEEP_SHARES {
        return Ok(WithdrawQuoteOutcome {
            is_swept_stale_or_dust: true,
            settle_shares: ticket_shares,
            gross_assets_micro: 0,
            haircut_bps: 0,
            haircut_micro: 0,
            net_payout_micro: 0,
            remaining_ticket_shares: 0,
            effective_epoch_cap_bps: vault.max_epoch_outflow_bps,
            epoch_rolled: false,
            new_epoch_anchor_ts_s: vault.last_epoch_settle_ts_s,
            new_epoch_outflow_used_micro: vault.epoch_outflow_used_micro,
        });
    }

    if vault.realized_equity_micro <= 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }

    let epoch_sec = if vault.epoch_sec == 0 {
        SECONDS_PER_DAY_I64
    } else {
        vault.epoch_sec as i64
    };
    let (epoch_rolled, epoch_anchor, epoch_used) =
        if now_ts_s.saturating_sub(vault.last_epoch_settle_ts_s) >= epoch_sec {
            (true, now_ts_s, 0u64)
        } else {
            (
                false,
                vault.last_epoch_settle_ts_s,
                vault.epoch_outflow_used_micro,
            )
        };

    let total_shares = vault.total_shares.to_u128();
    let queued_shares = vault.queued_shares_total.to_u128();
    let q_bps = if total_shares > 0 {
        mul_div_u128_floor(queued_shares, BPS_SCALE_U128, total_shares).min(BPS_SCALE_U128) as u64
    } else {
        0
    };

    let gate_halved =
        q_bps > GATE_QUEUE_HALVING_BPS || vault.endogenous_group_iv_bps > GATE_IV_HALVING_BPS;
    let eff_cap_bps = if gate_halved {
        vault.max_epoch_outflow_bps / 2
    } else {
        vault.max_epoch_outflow_bps
    };
    if eff_cap_bps == 0 {
        return Err(MeridianError::WithdrawEpochCapExceeded);
    }

    let wd_nav = tranche_withdrawable_nav_micro(vault);
    let epoch_cap_micro = mul_div_u128_floor(wd_nav, eff_cap_bps as u128, BPS_SCALE_U128)
        .min(u64::MAX as u128) as u64;
    let remaining_outflow = epoch_cap_micro.saturating_sub(epoch_used);
    if remaining_outflow == 0 {
        return Err(MeridianError::WithdrawEpochCapExceeded);
    }

    let util_bps = if wd_nav == 0 {
        if vault.locked_exposure_micro > 0 {
            BPS_SCALE_U64
        } else {
            0
        }
    } else {
        mul_div_u128_floor(vault.locked_exposure_micro as u128, BPS_SCALE_U128, wd_nav)
            .min(BPS_SCALE_U128) as u64
    };

    let util_pen = if util_bps > (vault.util_kink_bps as u64) && vault.util_kink_bps < 10_000 {
        let num = (util_bps - vault.util_kink_bps as u64) as u128;
        let den = (BPS_SCALE_U64 - vault.util_kink_bps as u64) as u128;
        mul_div_u128_floor(
            num.saturating_mul(num),
            vault.max_util_haircut_bps as u128,
            den.saturating_mul(den),
        ) as u64
    } else {
        0
    };

    let q_pen = if q_bps > (vault.queue_kink_bps as u64) && vault.queue_kink_bps < 10_000 {
        let num = (q_bps - vault.queue_kink_bps as u64) as u128;
        let den = (BPS_SCALE_U64 - vault.queue_kink_bps as u64) as u128;
        mul_div_u128_floor(
            num.saturating_mul(num),
            vault.max_queue_haircut_bps as u128,
            den.saturating_mul(den),
        ) as u64
    } else {
        0
    };

    let iv_pen = if vault.endogenous_group_iv_bps > GATE_IV_HALVING_BPS {
        vault.iv_catalyst_addon_bps as u64
    } else {
        0
    };
    let stress_pen = if vault.in_stress_mode != 0 {
        vault.stress_addon_bps as u64
    } else {
        0
    };

    let haircut_bps = (vault.base_exit_fee_bps as u64)
        .saturating_add(util_pen)
        .saturating_add(q_pen)
        .saturating_add(iv_pen)
        .saturating_add(stress_pen)
        .min(MAX_EXIT_HAIRCUT_BPS) as u16;

    let gross_full = mul_div_u128_floor(
        ticket_shares,
        wd_nav.saturating_add(VIRTUAL_ASSETS),
        total_shares.saturating_add(VIRTUAL_SHARES),
    );
    let mut settle_shares = if gross_full <= (remaining_outflow as u128) {
        ticket_shares
    } else {
        let partial = mul_div_u128_floor(ticket_shares, remaining_outflow as u128, gross_full);
        if partial == 0 {
            return Err(MeridianError::WithdrawEpochCapExceeded);
        }
        partial.min(ticket_shares)
    };

    let mut gross_micro = mul_div_u128_floor(
        settle_shares,
        wd_nav.saturating_add(VIRTUAL_ASSETS),
        total_shares.saturating_add(VIRTUAL_SHARES),
    )
    .min(u64::MAX as u128) as u64;
    let mut haircut_micro =
        mul_div_u128_floor(gross_micro as u128, haircut_bps as u128, BPS_SCALE_U128)
            .min(u64::MAX as u128) as u64;
    let mut net_payout_micro = gross_micro.saturating_sub(haircut_micro);

    if net_payout_micro > liquid_usdc_balance {
        if liquid_usdc_balance == 0 || (haircut_bps as u64) >= BPS_SCALE_U64 {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        let keep_bps = BPS_SCALE_U128 - (haircut_bps as u128);
        let max_gross =
            mul_div_u128_floor(liquid_usdc_balance as u128, BPS_SCALE_U128, keep_bps);
        let liq_shares = mul_div_u128_floor(
            max_gross,
            total_shares.saturating_add(VIRTUAL_SHARES),
            wd_nav.saturating_add(VIRTUAL_ASSETS),
        )
        .min(settle_shares);
        if liq_shares == 0 {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        gross_micro = mul_div_u128_floor(
            liq_shares,
            wd_nav.saturating_add(VIRTUAL_ASSETS),
            total_shares.saturating_add(VIRTUAL_SHARES),
        )
        .min(u64::MAX as u128) as u64;
        haircut_micro =
            mul_div_u128_floor(gross_micro as u128, haircut_bps as u128, BPS_SCALE_U128)
                .min(u64::MAX as u128) as u64;
        net_payout_micro = gross_micro.saturating_sub(haircut_micro);
        if net_payout_micro > liquid_usdc_balance {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        settle_shares = liq_shares;
    }

    if net_payout_micro == 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }

    Ok(WithdrawQuoteOutcome {
        is_swept_stale_or_dust: false,
        settle_shares,
        gross_assets_micro: gross_micro,
        haircut_bps,
        haircut_micro,
        net_payout_micro,
        remaining_ticket_shares: ticket_shares.saturating_sub(settle_shares),
        effective_epoch_cap_bps: eff_cap_bps,
        epoch_rolled,
        new_epoch_anchor_ts_s: epoch_anchor,
        new_epoch_outflow_used_micro: epoch_used.saturating_add(net_payout_micro),
    })
}

/// Apply a computed `WithdrawQuoteOutcome` to `TrancheVaultState` and `WithdrawNoticeTicket`.
#[inline(never)]
pub fn apply_tranche_withdraw_settlement(
    vault: &mut TrancheVaultState,
    ticket: &mut WithdrawNoticeTicket,
    quote: &WithdrawQuoteOutcome,
) {
    if quote.is_swept_stale_or_dust {
        vault.total_shares = vault.total_shares.saturating_sub(quote.settle_shares);
        vault.queued_shares_total = vault
            .queued_shares_total
            .saturating_sub(quote.settle_shares);
        vault.cum_dust_swept_shares = vault
            .cum_dust_swept_shares
            .saturating_add(quote.settle_shares.min(u64::MAX as u128) as u64);
        ticket.shares = AlignedU128::ZERO;
        ticket.status = TICKET_STATUS_SWEPT_STALE_OR_DUST;
        vault.total_tickets_active = vault.total_tickets_active.saturating_sub(1);
        return;
    }

    vault.last_epoch_settle_ts_s = quote.new_epoch_anchor_ts_s;
    vault.epoch_outflow_used_micro = quote.new_epoch_outflow_used_micro;
    vault.total_shares = vault.total_shares.saturating_sub(quote.settle_shares);
    vault.queued_shares_total = vault
        .queued_shares_total
        .saturating_sub(quote.settle_shares);
    let prev_eq = vault.realized_equity_micro.max(0) as u64;
    vault.realized_equity_micro = vault
        .realized_equity_micro
        .saturating_sub(quote.net_payout_micro as i64);
    let new_eq = vault.realized_equity_micro.max(0) as u64;
    if prev_eq > 0 && vault.peak_equity_24h_micro > 0 {
        vault.peak_equity_24h_micro = (mul_div_u128_ceil(
            vault.peak_equity_24h_micro as u128,
            new_eq as u128,
            prev_eq as u128,
        )
        .min(u64::MAX as u128) as u64)
            .max(new_eq);
    } else {
        vault.peak_equity_24h_micro = new_eq;
    }
    vault.cum_exit_haircuts_micro = vault
        .cum_exit_haircuts_micro
        .saturating_add(quote.haircut_micro);
    vault.cum_epoch_settled_micro = vault
        .cum_epoch_settled_micro
        .saturating_add(quote.net_payout_micro);

    ticket.shares = AlignedU128::from_u128(quote.remaining_ticket_shares);
    ticket.applied_haircut_bps = quote.haircut_bps;
    if quote.remaining_ticket_shares == 0 {
        ticket.status = TICKET_STATUS_SETTLED;
        vault.total_tickets_active = vault.total_tickets_active.saturating_sub(1);
    }
}

/// Enforce the `mUSD-Senior` -> `mLP` credit covenant (Blueprint §4.2):
/// - `new_loan_micro <= 13.2% * senior.realized_equity_micro` (`SENIOR_MAX_MLP_CREDIT_LINE_BPS`)
/// - `new_loan_micro <= 85% * m_lp.instant_cancelable_clob_cash_micro` (1-slot CLOB-cash repayable)
/// - Senior total `locked_exposure_micro <= max_util_cap_bps * senior.realized_equity_micro` (`28.2%`).
#[inline(never)]
pub fn check_senior_to_mlp_covenant(
    senior: &TrancheVaultState,
    m_lp: &TrancheVaultState,
    new_loan_micro: u64,
) -> MeridianResult<()> {
    if senior.tranche_kind != TRANCHE_MUSD_SENIOR || m_lp.tranche_kind != TRANCHE_MLP {
        return Err(MeridianError::InvalidTrancheKind);
    }
    if new_loan_micro < senior.senior_loan_to_mlp_micro {
        return Ok(());
    }
    let max_clob_backed = mul_div_u128_floor(
        m_lp.instant_cancelable_clob_cash_micro as u128,
        SENIOR_LOAN_CLOB_COVENANT_BPS,
        BPS_SCALE_U128,
    );
    if (new_loan_micro as u128) > max_clob_backed {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    let senior_eq = senior.realized_equity_micro.max(0) as u128;
    let max_mlp_credit_line = mul_div_u128_floor(
        senior_eq,
        SENIOR_MAX_MLP_CREDIT_LINE_BPS as u128,
        BPS_SCALE_U128,
    );
    if (new_loan_micro as u128) > max_mlp_credit_line {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    let max_util_exposure =
        mul_div_u128_floor(senior_eq, senior.max_util_cap_bps as u128, BPS_SCALE_U128);
    let projected_exposure = (senior.locked_exposure_micro as u128)
        .saturating_sub(senior.senior_loan_to_mlp_micro as u128)
        .saturating_add(new_loan_micro as u128);
    if projected_exposure > max_util_exposure {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    Ok(())
}

/// Enforce the `mUSD-Senior` Native SOL delta-neutral basis covenant (Blueprint §4.2):
/// - Reject any NEW SOL basis deployment (`new > current`) while `TRANCHE_FLAG_SENIOR_TBILL_MODE` is active
/// - `new_basis_notional_micro <= 15.0% * senior.realized_equity_micro` (`SENIOR_MAX_BASIS_ALLOC_BPS`)
/// - Senior total `locked_exposure_micro <= max_util_cap_bps * senior.realized_equity_micro` (`28.2%`).
#[inline(never)]
pub fn check_senior_basis_covenant(
    senior: &TrancheVaultState,
    new_basis_notional_micro: u64,
) -> MeridianResult<()> {
    if senior.tranche_kind != TRANCHE_MUSD_SENIOR {
        return Err(MeridianError::InvalidTrancheKind);
    }
    if new_basis_notional_micro < senior.senior_basis_notional_micro {
        return Ok(());
    }
    if senior.is_senior_tbill_mode()
        && new_basis_notional_micro > senior.senior_basis_notional_micro
    {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    let senior_eq = senior.realized_equity_micro.max(0) as u128;
    let max_basis = mul_div_u128_floor(
        senior_eq,
        SENIOR_MAX_BASIS_ALLOC_BPS as u128,
        BPS_SCALE_U128,
    );
    if (new_basis_notional_micro as u128) > max_basis {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    let max_util_exposure =
        mul_div_u128_floor(senior_eq, senior.max_util_cap_bps as u128, BPS_SCALE_U128);
    let projected_exposure = (senior.locked_exposure_micro as u128)
        .saturating_sub(senior.senior_basis_notional_micro as u128)
        .saturating_add(new_basis_notional_micro as u128);
    if projected_exposure > max_util_exposure {
        return Err(MeridianError::SeniorCovenantBreached);
    }
    Ok(())
}

/// Update `mUSD-Senior`'s 72-hour time-weighted exponential moving average of observed Native SOL
/// basis funding APR (`observed_basis_apr_bps`, signed bps) in pure integer math with exact
/// numerator remainder carry in `_pad_senior_ema` (eliminates sub-bps Zeno truncation freeze on
/// frequent cranks), and flip `TRANCHE_FLAG_SENIOR_TBILL_MODE` ON when `ema_apr_bps < 420` (`4.20%`)
/// and OFF when `>= 420`.
#[inline(never)]
pub fn update_senior_basis_ema_and_tbill_switch(
    vault: &mut TrancheVaultState,
    observed_basis_apr_bps: i32,
    now_ts_s: i64,
) -> MeridianResult<bool> {
    if vault.tranche_kind != TRANCHE_MUSD_SENIOR {
        return Err(MeridianError::InvalidTrancheKind);
    }
    let obs = observed_basis_apr_bps.clamp(-100_000, 100_000);
    let next_ema = if vault.senior_basis_ema_last_ts_s <= 0 {
        vault._pad_senior_ema = [0u8; 4];
        obs
    } else {
        let dt = now_ts_s
            .saturating_sub(vault.senior_basis_ema_last_ts_s)
            .clamp(0, SENIOR_EMA_WINDOW_SEC);
        if dt == 0 {
            vault.senior_basis_ema_apr_bps
        } else if dt >= SENIOR_EMA_WINDOW_SEC {
            vault._pad_senior_ema = [0u8; 4];
            obs
        } else {
            let prev = vault.senior_basis_ema_apr_bps as i64;
            let diff = (obs as i64).saturating_sub(prev);
            let prev_rem = (i32::from_le_bytes(vault._pad_senior_ema) as i64)
                .clamp(-(SENIOR_EMA_WINDOW_SEC - 1), SENIOR_EMA_WINDOW_SEC - 1);
            let total_num = prev_rem.saturating_add(diff.saturating_mul(dt));
            let step = total_num / SENIOR_EMA_WINDOW_SEC;
            let new_rem = total_num.saturating_sub(step.saturating_mul(SENIOR_EMA_WINDOW_SEC));
            let raw_next = prev.saturating_add(step);
            let clamped_next = raw_next.clamp(-100_000, 100_000);
            if clamped_next != raw_next {
                vault._pad_senior_ema = [0u8; 4];
            } else {
                vault._pad_senior_ema = (new_rem as i32).to_le_bytes();
            }
            clamped_next as i32
        }
    };
    vault.senior_basis_ema_apr_bps = next_ema;
    if now_ts_s > vault.senior_basis_ema_last_ts_s {
        vault.senior_basis_ema_last_ts_s = now_ts_s;
    }
    let tbill_mode = next_ema < SENIOR_TBILL_FLOOR_APR_BPS;
    vault.set_senior_tbill_mode(tbill_mode);
    Ok(tbill_mode)
}
