//! All 14 Institutional Structured Note Templates (`0..=13`),
//! 16h funding-breaker state machine, Autocall & Shark-Fin observation/extinguishment with
//! 1,800s anomaly deferral cap, 3-of-5 TEE DCR CLN default + 14-day emergency-void fallback,
//! deterministic maturity settlement across all 14 templates, and `[T1-E]` series-level
//! unvested discount recapture across SPL transfers.

use crate::error::{StructuredError, StructuredResult};
use crate::state::{
    is_valid_template_kind, NoteReceiptAccount, StructuredLegDesc, StructuredNoteSeries,
    DEFAULT_SURVIVAL_WEIGHT_BPS, LEG_FLAG_EXTINGUISHED, LEG_FLAG_IS_ABOVE_DIG,
    LEG_FLAG_IS_BARRIER_DI, LEG_FLAG_IS_DCR_CREDIT, LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
    LEG_FLAG_IS_JITOSOL, LEG_FLAG_IS_KNOCK_OUT, LEG_FLAG_IS_PUT, LEG_KIND_DIGITAL_SIMPLEX,
    LEG_KIND_FIXED_YIELD, LEG_KIND_OPTION, LEG_KIND_PERP, LEG_KIND_SPOT, MAX_STRUCTURED_LEGS,
    RECEIPT_FLAG_FULLY_REDEEMED, RECEIPT_FLAG_NOTICE_PENDING, SERIES_STATUS_ACTIVE,
    SERIES_STATUS_AUTOCALLED_EARLY, SERIES_STATUS_BREAKER_UNWOUND, SERIES_STATUS_CREDIT_DEFAULT,
    SERIES_STATUS_EMERGENCY_VOID, SERIES_STATUS_KNOCKED_IN, SERIES_STATUS_KNOCKED_OUT,
    SERIES_STATUS_MATURED_PAR, SERIES_STATUS_SETTLED, SERIES_TYPE_FIXED,
    SERIES_TYPE_OPEN_ENDED_VAULT, TEMPLATE_BASIS_TRADE, TEMPLATE_CLN, TEMPLATE_DCI,
    TEMPLATE_DELTA_NEUTRAL_YIELD, TEMPLATE_ETN, TEMPLATE_FIXED_YIELD, TEMPLATE_LEVERAGED_BOOSTER,
    TEMPLATE_MBASIS_SOL, TEMPLATE_PPN, TEMPLATE_RANGE_ACCRUAL, TEMPLATE_REVERSE_CONVERTIBLE,
    TEMPLATE_SHARK_FIN, TEMPLATE_SOL_AUTOCALLABLE, TEMPLATE_SOL_COVERED_CALL,
};
use crate::{div_u128_floor, mul_div_i128_trunc, mul_div_u128_ceil, mul_div_u128_floor};

/// `mBASIS-SOL`: `-50% APR` (`-5,000 bps`) threshold for 8h funding streak.
pub const MBASIS_BREAKER_APR_THRESHOLD_BPS: i64 = -5_000;
/// `mBASIS-SOL`: 2 consecutive 8h periods (`16h`) trips the unwind breaker.
pub const MBASIS_BREAKER_STREAK_LIMIT: u8 = 2;
/// `mBASIS-SOL`: minimum 8-hour (`28,800 s`) interval between funding checks.
pub const MBASIS_FUNDING_CHECK_INTERVAL_S: i64 = 28_800;
/// `mBASIS-SOL`: 72-hour zero-fee notice period (`259,200 s`).
pub const MBASIS_NOTICE_PERIOD_S: i64 = 72 * 3_600;
/// `mBASIS-SOL`: 10 bps instant exit fee when bypassing 72h notice.
pub const MBASIS_INSTANT_EXIT_FEE_BPS: u16 = 10;
/// Fixed-series early exit fee (`5 bps`).
pub const FIXED_SERIES_EARLY_EXIT_FEE_BPS: u16 = 5;
/// Hard cap on anomaly cooldown deferral (`1,800 s` = 30 min) before 300s EMA fallback (`[T1-D]`).
pub const MAX_OBS_DEFER_S: i64 = 1_800;
/// Initial par NAV per `1e6` share (`$1.00 = 1_000_000` micro-USDC).
pub const PAR_NAV_MICRO: u64 = 1_000_000;
/// 14-day (`1,209,600 s`) emergency-void fallback window for `TEMPLATE_CLN` TEE DCR liveness.
pub const CLN_DCR_EMERGENCY_VOID_S: i64 = 14 * 86_400;
/// Required 3-of-5 TEE DCR signer quorum for credit default attestations.
pub const CLN_DCR_QUORUM_REQUIRED: u8 = 3;
/// Total TEE DCR committee size.
pub const CLN_DCR_COMMITTEE_SIZE: u8 = 5;
/// Default CLN annualized default probability (`350 bps` = 3.5%).
pub const DEFAULT_CLN_DEFAULT_PROB_BPS: u16 = 350;
/// Default CLN residual recovery rate (`2,000 bps` = 20%, i.e. 80% LGD).
pub const DEFAULT_CLN_RECOVERY_BPS: u16 = 2_000;
/// Default Shark-Fin knock-out rebate coupon (`400 bps` = 4.0%).
pub const SHARK_FIN_DEFAULT_REBATE_BPS: u32 = 400;
/// Default Range Accrual aggregate coupon (`1,000 bps` = 10.0%).
pub const RANGE_ACCRUAL_DEFAULT_COUPON_BPS: u32 = 1_000;
/// Default PPN call-spread upside participation (`4,500 bps` = 45%).
pub const PPN_DEFAULT_PARTICIPATION_BPS: u32 = 4_500;
/// Canonical market ID for `#8 SOL-FUND-SWAP` inside `TEMPLATE_FIXED_YIELD`.
pub const FIXED_YIELD_FUND_SWAP_MARKET_ID: u16 = 8;
/// Default Equation Perp market ID (`#9 SOL^2`) for `TEMPLATE_ETN`.
pub const ETN_DEFAULT_EQUATION_MARKET_ID: u16 = 9;

/// Pack `(default_prob_bps, recovery_bps)` into `StructuredLegDesc.strike_micro` for `LEG_FLAG_IS_DCR_CREDIT`.
#[inline(always)]
pub const fn pack_cln_credit_params(default_prob_bps: u16, recovery_bps: u16) -> u64 {
    ((default_prob_bps as u64) << 16) | (recovery_bps as u64)
}

/// Unpack `(default_prob_bps, recovery_bps)` from `StructuredLegDesc.strike_micro` with safe defaults.
#[inline(always)]
pub const fn unpack_cln_credit_params(packed: u64) -> (u16, u16) {
    let raw_prob = ((packed >> 16) & 0xFFFF) as u16;
    let raw_rec = (packed & 0xFFFF) as u16;
    let prob = if raw_prob > 0 && raw_prob < 10_000 {
        raw_prob
    } else {
        DEFAULT_CLN_DEFAULT_PROB_BPS
    };
    let rec = if raw_rec < 10_000 && (raw_rec > 0 || raw_prob > 0) {
        raw_rec
    } else {
        DEFAULT_CLN_RECOVERY_BPS
    };
    (prob, rec)
}

/// Checked `u128 -> u64` conversion preventing silent wrap/truncation on payout/NAV math (`[P0-4/P0-7]`).
#[inline(always)]
fn checked_u128_to_u64(v: u128) -> StructuredResult<u64> {
    u64::try_from(v).map_err(|_| StructuredError::MathOverflow)
}

/// Checked `i128 -> u64` conversion preventing negative or `> u64::MAX` truncation (`[P0-4/P0-7]`).
#[inline(always)]
fn checked_i128_to_u64(v: i128) -> StructuredResult<u64> {
    u64::try_from(v).map_err(|_| StructuredError::MathOverflow)
}

/// Compute live mark-to-market NAV per share (`micro-USDC`) for `TEMPLATE_ETN`,
/// supporting linear (`S / S_0`) and quadratic (`#9 SOL^2`, `(S / S_0)^2`) equation perps
/// with checked `u128 -> u64` overflow protection.
#[inline]
pub fn compute_etn_mtm_nav_micro(
    initial_spot_micro: u64,
    spot_micro: u64,
    is_squared: bool,
) -> StructuredResult<u64> {
    if initial_spot_micro == 0 {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if spot_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }
    let ratio_1 = mul_div_u128_floor(
        PAR_NAV_MICRO as u128,
        spot_micro as u128,
        initial_spot_micro as u128,
    );
    let mtm_u128 = if is_squared {
        mul_div_u128_floor(ratio_1, spot_micro as u128, initial_spot_micro as u128)
    } else {
        ratio_1
    };
    checked_u128_to_u64(mtm_u128)
}

/// Outcome of redeeming `shares_to_redeem` from a `StructuredNoteSeries`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct RedemptionOutcome {
    pub gross_payout_micro: u64,
    pub discount_recaptured_micro: u64,
    pub exit_fee_micro: u64,
    pub net_payout_micro: u64,
}

/// Construct the canonical leg descriptors (`[StructuredLegDesc; 6]` and `leg_count`) for any
/// of the 14 institutional structured product templates (`0..=13`) given `spot_micro` (e.g.
/// `$150_000_000`), `perp_market_id`, `option_market_id`, `strike_price_micro`, `barrier_ki_micro`,
/// `coupon_bps`, `tenor_days`, and `q2_survival_weight_bps`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn build_template_legs(
    template_kind: u8,
    spot_micro: u64,
    perp_market_id: u16,
    option_market_id: u16,
    strike_price_micro: u64,
    barrier_ki_micro: u64,
    coupon_bps: u32,
    tenor_days: u32,
    q2_survival_weight_bps: u16,
) -> StructuredResult<(u8, [StructuredLegDesc; MAX_STRUCTURED_LEGS])> {
    if !is_valid_template_kind(template_kind) || spot_micro == 0 || tenor_days == 0 {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    let mut legs = [StructuredLegDesc::default(); MAX_STRUCTURED_LEGS];
    let tau_e4 = tenor_days.saturating_mul(10_000);
    // 1 share ($1.00) = 1e6 / spot_usd SOL => in 1e-6 units: 10^12 / spot_micro.
    let one_usd_u64 = checked_u128_to_u64(div_u128_floor(
        1_000_000_000_000u128,
        spot_micro as u128,
    ))?;
    if one_usd_u64 == 0 {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    let one_usd_in_sol_e6 =
        i64::try_from(one_usd_u64).map_err(|_| StructuredError::MathOverflow)?;

    match template_kind {
        TEMPLATE_MBASIS_SOL => {
            // 95% deployed 50/50 native SOL + JitoSOL vs -95% SOL-PERP, + 5% USDC reserve buffer.
            let half_basis_sol_e6 = (one_usd_u64.saturating_mul(475) / 1_000) as i64;
            let full_basis_sol_e6 = half_basis_sol_e6 * 2;
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: half_basis_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: LEG_FLAG_IS_JITOSOL,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: half_basis_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: perp_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: -full_basis_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[3] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 50_000, // 5.0% reserve buffer per $1.00 share
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((4, legs))
        }
        TEMPLATE_SOL_AUTOCALLABLE => {
            if strike_price_micro == 0
                || barrier_ki_micro == 0
                || barrier_ki_micro >= strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let surv = q2_survival_weight_bps.clamp(1_000, 10_000);
            let q1_tau_e4 = (tau_e4 / 2).max(1);
            let coupon_per_share_e6 = (coupon_bps as i64).saturating_mul(100); // 750 bps -> $0.075 = 75_000 e6

            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_PUT | LEG_FLAG_IS_BARRIER_DI,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: surv,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -((one_usd_u64 / 2) as i64),
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: surv,
            };
            legs[3] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: coupon_per_share_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: q1_tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[4] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: coupon_per_share_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: surv,
            };
            Ok((5, legs))
        }
        TEMPLATE_SOL_COVERED_CALL => {
            if strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((2, legs))
        }
        TEMPLATE_BASIS_TRADE => {
            // Direct Basis: 1x Long Spot SOL + 1x Short #1 SOL-PERP (100% Delta netting).
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: perp_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((2, legs))
        }
        TEMPLATE_REVERSE_CONVERTIBLE => {
            // 1x mUSD-Senior principal + 1x Short Vanilla Put (optional knock-in <= strike).
            if strike_price_micro == 0
                || (barrier_ki_micro > 0 && barrier_ki_micro > strike_price_micro)
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_PUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((2, legs))
        }
        TEMPLATE_PPN => {
            // Principal-Protected Note: 1x mUSD-Senior zero-coupon floor + Long Call Spread
            // (Long ATM/lower Call + Short OTM/upper Call, >= 95% Gamma/Vega spread netting).
            if strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let (k_low, k_high) = if barrier_ki_micro == 0 {
                if strike_price_micro <= spot_micro {
                    return Err(StructuredError::InvalidTemplateConfig);
                }
                (spot_micro, strike_price_micro)
            } else {
                if barrier_ki_micro == strike_price_micro {
                    return Err(StructuredError::InvalidTemplateConfig);
                }
                (
                    barrier_ki_micro.min(strike_price_micro),
                    barrier_ki_micro.max(strike_price_micro),
                )
            };
            let part_bps = if coupon_bps > 0 {
                coupon_bps.clamp(500, 10_000)
            } else {
                PPN_DEFAULT_PARTICIPATION_BPS
            };
            let call_qty_u64 = checked_u128_to_u64(mul_div_u128_floor(
                one_usd_u64 as u128,
                part_bps as u128,
                10_000,
            ))?;
            let call_qty_e6 = i64::try_from(call_qty_u64)
                .map_err(|_| StructuredError::MathOverflow)?
                .max(1);

            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: call_qty_e6,
                strike_micro: k_low,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -call_qty_e6,
                strike_micro: k_high,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((3, legs))
        }
        TEMPLATE_DCI => {
            // Dual-Currency Investment:
            // - strike >= spot: Sell-High (1x Spot SOL + 1x Short OTM Call)
            // - strike < spot:  Buy-Low   (1x USDC Fixed-Yield + 1x Short OTM Put)
            if strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            if strike_price_micro >= spot_micro {
                legs[0] = StructuredLegDesc {
                    market_id: 0,
                    leg_kind: LEG_KIND_SPOT,
                    flags: 0,
                    base_spread_bps: 2,
                    adv_sel_bps: 8,
                    qty_per_share_e6: one_usd_in_sol_e6,
                    strike_micro: 0,
                    tau_days_e4: tau_e4,
                    ext_hedge_floor_bps: 1,
                    survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
                };
                legs[1] = StructuredLegDesc {
                    market_id: option_market_id,
                    leg_kind: LEG_KIND_OPTION,
                    flags: 0,
                    base_spread_bps: 3,
                    adv_sel_bps: 16,
                    qty_per_share_e6: -one_usd_in_sol_e6,
                    strike_micro: strike_price_micro,
                    tau_days_e4: tau_e4,
                    ext_hedge_floor_bps: 4,
                    survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
                };
            } else {
                legs[0] = StructuredLegDesc {
                    market_id: 0,
                    leg_kind: LEG_KIND_FIXED_YIELD,
                    flags: 0,
                    base_spread_bps: 2,
                    adv_sel_bps: 2,
                    qty_per_share_e6: 1_000_000,
                    strike_micro: 0,
                    tau_days_e4: tau_e4,
                    ext_hedge_floor_bps: 1,
                    survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
                };
                legs[1] = StructuredLegDesc {
                    market_id: option_market_id,
                    leg_kind: LEG_KIND_OPTION,
                    flags: LEG_FLAG_IS_PUT,
                    base_spread_bps: 3,
                    adv_sel_bps: 16,
                    qty_per_share_e6: -one_usd_in_sol_e6,
                    strike_micro: strike_price_micro,
                    tau_days_e4: tau_e4,
                    ext_hedge_floor_bps: 4,
                    survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
                };
            }
            Ok((2, legs))
        }
        TEMPLATE_SHARK_FIN => {
            // Yield-Enhancement Shark-Fin:
            // 1x mUSD-Senior floor + 1x Long Up-and-Out Call (barrier_ki_micro > strike_price_micro)
            // + 1x Knock-Out Rebate Digital.
            if strike_price_micro == 0 || barrier_ki_micro <= strike_price_micro {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let surv = if q2_survival_weight_bps > 0 {
                q2_survival_weight_bps.clamp(1_000, 10_000)
            } else {
                DEFAULT_SURVIVAL_WEIGHT_BPS
            };
            let rebate_bps = if coupon_bps > 0 {
                coupon_bps
            } else {
                SHARK_FIN_DEFAULT_REBATE_BPS
            };
            let rebate_per_share_e6 = (rebate_bps as i64).saturating_mul(100);
            let half_sol_e6 = (one_usd_u64 / 2).max(1) as i64;

            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_KNOCK_OUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: half_sol_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: surv,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG | LEG_FLAG_IS_KNOCK_OUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: rebate_per_share_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((3, legs))
        }
        TEMPLATE_LEVERAGED_BOOSTER => {
            // 2x Leveraged Structured Booster: 1x Long 2x Perp + 0x32 Tranched Collar
            // (Long Put floor @ barrier_ki_micro + Short OTM Call cap @ strike_price_micro).
            if strike_price_micro == 0
                || barrier_ki_micro == 0
                || barrier_ki_micro >= strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let two_x_sol_e6 = one_usd_in_sol_e6.saturating_mul(2);
            legs[0] = StructuredLegDesc {
                market_id: perp_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: two_x_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_PUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: two_x_sol_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -two_x_sol_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((3, legs))
        }
        TEMPLATE_CLN => {
            // Credit-Linked Note: 100% funded mUSD-Senior collateral + 1x Short Credit Default
            // Digital backed by 3-of-5 TEE DCR + 14-day emergency-void fallback.
            if barrier_ki_micro >= 10_000 || strike_price_micro >= 10_000 {
                // Recovery >= 100% implies zero LGD; default probability must be strictly < 100%.
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let default_prob_bps = if strike_price_micro > 0 {
                strike_price_micro as u16
            } else {
                DEFAULT_CLN_DEFAULT_PROB_BPS
            };
            // Allow genuine 0% recovery (`recovery_bps = 0`) when `strike_price_micro > 0 && barrier_ki_micro == 0`.
            let recovery_bps = if barrier_ki_micro > 0 || strike_price_micro > 0 {
                barrier_ki_micro as u16
            } else {
                DEFAULT_CLN_RECOVERY_BPS
            };
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_DCR_CREDIT,
                base_spread_bps: 4,
                adv_sel_bps: 20,
                qty_per_share_e6: -1_000_000,
                strike_micro: pack_cln_credit_params(default_prob_bps, recovery_bps),
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 5,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((2, legs))
        }
        TEMPLATE_ETN => {
            // Exchange-Traded Note: Classic SPL collateral wrapper over MERIDIAN Equation Perps
            // (#9 SOL^2 / #10 Ratio/Vol Perp), non-liquidatable tokenized exposure.
            let eq_market_id = if perp_market_id == 0 {
                ETN_DEFAULT_EQUATION_MARKET_ID
            } else {
                perp_market_id
            };
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: eq_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
                base_spread_bps: 3,
                adv_sel_bps: 10,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: spot_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 2,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((2, legs))
        }
        TEMPLATE_RANGE_ACCRUAL => {
            // 1x mUSD-Senior floor + 2 multi-bucket Range Digital pairs (4 LEG_KIND_DIGITAL_SIMPLEX
            // legs across [barrier_ki_micro, strike_price_micro] at tau/2 and tau).
            if barrier_ki_micro == 0 || strike_price_micro <= barrier_ki_micro {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let tau_half_e4 = (tau_e4 / 2).max(1);
            let total_coupon_bps = if coupon_bps > 0 {
                coupon_bps
            } else {
                RANGE_ACCRUAL_DEFAULT_COUPON_BPS
            };
            let bucket_payout_e6 = ((total_coupon_bps as i64).saturating_mul(100) / 2).max(1_000);

            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_FIXED_YIELD,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 2,
                qty_per_share_e6: 1_000_000,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            // Bucket 1 (tau / 2): +Digital(Above K_lo) - Digital(Above K_hi)
            legs[1] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: bucket_payout_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_half_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -bucket_payout_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_half_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            // Bucket 2 (tau): +Digital(Above K_lo) - Digital(Above K_hi)
            legs[3] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: bucket_payout_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[4] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
                flags: LEG_FLAG_IS_ABOVE_DIG,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -bucket_payout_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((5, legs))
        }
        TEMPLATE_FIXED_YIELD => {
            // 1x Long Spot + 1x Short Perp Basis + 1x Fixed-Rate Receiver on #8 SOL-FUND-SWAP
            // (honest rate-duration & 15% basis-leakage pricing via LEG_FLAG_IS_EQUATION_OR_FUND_SWAP).
            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: perp_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: FIXED_YIELD_FUND_SWAP_MARKET_ID,
                leg_kind: LEG_KIND_PERP,
                flags: LEG_FLAG_IS_EQUATION_OR_FUND_SWAP,
                base_spread_bps: 3,
                adv_sel_bps: 7,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 2,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((3, legs))
        }
        TEMPLATE_DELTA_NEUTRAL_YIELD => {
            // 6/6 legs: 1x Long Spot + 1x Short Perp + 4-leg Iron Condor
            // (Short Call @ strike_price_micro + Long Upper Call wing +
            //  Short Put @ barrier_ki_micro + Long Lower Put wing).
            if barrier_ki_micro == 0
                || strike_price_micro == 0
                || barrier_ki_micro >= spot_micro
                || strike_price_micro <= spot_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let wing_hi = strike_price_micro
                .saturating_sub(spot_micro)
                .max(spot_micro / 10)
                .max(1);
            let k_lc = strike_price_micro.saturating_add(wing_hi);
            let wing_lo = (spot_micro
                .saturating_sub(barrier_ki_micro)
                .saturating_mul(4)
                / 5)
            .max(spot_micro / 10)
            .max(1);
            let k_lp = barrier_ki_micro
                .saturating_sub(wing_lo)
                .max(barrier_ki_micro / 2)
                .max(1);
            if k_lp >= barrier_ki_micro || k_lc <= strike_price_micro {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let half_sol_e6 = (one_usd_u64 / 2).max(1) as i64;

            legs[0] = StructuredLegDesc {
                market_id: 0,
                leg_kind: LEG_KIND_SPOT,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[1] = StructuredLegDesc {
                market_id: perp_market_id,
                leg_kind: LEG_KIND_PERP,
                flags: 0,
                base_spread_bps: 2,
                adv_sel_bps: 8,
                qty_per_share_e6: -one_usd_in_sol_e6,
                strike_micro: 0,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 1,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[2] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -half_sol_e6,
                strike_micro: strike_price_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[3] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: 0,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: half_sol_e6,
                strike_micro: k_lc,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[4] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_PUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: -half_sol_e6,
                strike_micro: barrier_ki_micro,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            legs[5] = StructuredLegDesc {
                market_id: option_market_id,
                leg_kind: LEG_KIND_OPTION,
                flags: LEG_FLAG_IS_PUT,
                base_spread_bps: 3,
                adv_sel_bps: 16,
                qty_per_share_e6: half_sol_e6,
                strike_micro: k_lp,
                tau_days_e4: tau_e4,
                ext_hedge_floor_bps: 4,
                survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
            };
            Ok((6, legs))
        }
        _ => Err(StructuredError::InvalidTemplateConfig),
    }
}

/// Initialize template-specific defaults on a newly created `StructuredNoteSeries` for ALL 14
/// templates (`0..=13`).
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn configure_series_for_template(
    series: &mut StructuredNoteSeries,
    template_kind: u8,
    now_ts_s: i64,
    expiry_ts_s: i64,
    cliff_vest_s: i64,
    strike_price_micro: u64,
    barrier_ki_micro: u64,
    coupon_bps: u32,
    obs_count: u8,
) -> StructuredResult<()> {
    if !is_valid_template_kind(template_kind) {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    let is_open_ended = matches!(template_kind, TEMPLATE_MBASIS_SOL | TEMPLATE_ETN);
    if !is_open_ended && expiry_ts_s <= now_ts_s {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if template_kind == TEMPLATE_CLN
        && (barrier_ki_micro >= 10_000 || strike_price_micro >= 10_000)
    {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    series.template_kind = template_kind;
    series.nav_per_share_micro = PAR_NAV_MICRO;
    series.status = SERIES_STATUS_ACTIVE;
    series.strike_price_micro = strike_price_micro;
    series.barrier_ki_micro = barrier_ki_micro;
    series.coupon_bps = coupon_bps;
    series.expiry_ts_s = expiry_ts_s;
    series.cliff_vest_end_ts_s = now_ts_s.saturating_add(cliff_vest_s.max(0));

    match template_kind {
        TEMPLATE_MBASIS_SOL => {
            series.series_type = SERIES_TYPE_OPEN_ENDED_VAULT;
            series.early_exit_fee_bps = MBASIS_INSTANT_EXIT_FEE_BPS;
            series.obs_count = 0;
            series.last_funding_check_ts_s = now_ts_s;
        }
        TEMPLATE_ETN => {
            series.series_type = SERIES_TYPE_OPEN_ENDED_VAULT;
            series.early_exit_fee_bps = MBASIS_INSTANT_EXIT_FEE_BPS;
            series.obs_count = 0;
            series.next_obs_ts_s = 0;
            series.barrier_ki_micro = 0;
        }
        TEMPLATE_SOL_AUTOCALLABLE => {
            if strike_price_micro == 0
                || barrier_ki_micro == 0
                || barrier_ki_micro >= strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            series.series_type = SERIES_TYPE_FIXED;
            series.early_exit_fee_bps = FIXED_SERIES_EARLY_EXIT_FEE_BPS;
            // Clamp to exact 2 observations (Q1 autocall + Q2 maturity) so `obs_index` never miscounts.
            series.obs_count = 2;
            series.obs_index = 0;
            let span = expiry_ts_s.saturating_sub(now_ts_s).max(2) as u64;
            let step = (span / 2) as i64;
            series.next_obs_ts_s = now_ts_s.saturating_add(step);
        }
        TEMPLATE_RANGE_ACCRUAL => {
            series.series_type = SERIES_TYPE_FIXED;
            series.early_exit_fee_bps = FIXED_SERIES_EARLY_EXIT_FEE_BPS;
            let count = obs_count.max(2);
            series.obs_count = count;
            series.obs_index = 0;
            let span = expiry_ts_s.saturating_sub(now_ts_s).max(2) as u64;
            let step = (span / (count as u64)) as i64;
            series.next_obs_ts_s = now_ts_s.saturating_add(step);
        }
        TEMPLATE_SHARK_FIN => {
            series.series_type = SERIES_TYPE_FIXED;
            series.early_exit_fee_bps = FIXED_SERIES_EARLY_EXIT_FEE_BPS;
            let count = obs_count.max(1);
            series.obs_count = count;
            series.obs_index = 0;
            if count > 1 {
                let span = expiry_ts_s.saturating_sub(now_ts_s).max(2) as u64;
                let step = (span / (count as u64)) as i64;
                series.next_obs_ts_s = now_ts_s.saturating_add(step);
            } else {
                series.next_obs_ts_s = now_ts_s;
            }
        }
        TEMPLATE_SOL_COVERED_CALL
        | TEMPLATE_BASIS_TRADE
        | TEMPLATE_REVERSE_CONVERTIBLE
        | TEMPLATE_PPN
        | TEMPLATE_DCI
        | TEMPLATE_LEVERAGED_BOOSTER
        | TEMPLATE_CLN
        | TEMPLATE_FIXED_YIELD
        | TEMPLATE_DELTA_NEUTRAL_YIELD => {
            series.series_type = SERIES_TYPE_FIXED;
            series.early_exit_fee_bps = FIXED_SERIES_EARLY_EXIT_FEE_BPS;
            series.obs_count = obs_count.max(1);
            series.obs_index = 0;
            series.next_obs_ts_s = expiry_ts_s;
        }
        _ => return Err(StructuredError::InvalidTemplateConfig),
    }

    Ok(())
}

/// Record a primary mint into `StructuredNoteSeries` and `NoteReceiptAccount`.
/// Adds `discount_saved_micro` into series-level `unvested_discount_pool_micro` (`[T1-E]`),
/// and allocates `5%` of principal to `reserve_buffer_usdc_micro` for `mBASIS-SOL`.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn record_mint_accounting(
    series: &mut StructuredNoteSeries,
    receipt: &mut NoteReceiptAccount,
    shares_minted: u64,
    principal_usdc_micro: u64,
    exec_spread_micro: u64,
    discount_saved_micro: u64,
    exec_source: u8,
    now_ts_s: i64,
) -> StructuredResult<()> {
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    if shares_minted == 0 {
        return Err(StructuredError::InsufficientShares);
    }

    series.total_shares_minted = series
        .total_shares_minted
        .checked_add(shares_minted)
        .ok_or(StructuredError::MathOverflow)?;
    series.total_principal_usdc_micro = series
        .total_principal_usdc_micro
        .checked_add(principal_usdc_micro)
        .ok_or(StructuredError::MathOverflow)?;

    if series.template_kind == TEMPLATE_MBASIS_SOL {
        let reserve_add = checked_u128_to_u64(mul_div_u128_floor(
            principal_usdc_micro as u128,
            500,
            10_000,
        ))?; // 5% buffer
        series.reserve_buffer_usdc_micro =
            series.reserve_buffer_usdc_micro.saturating_add(reserve_add);
    }

    series.unvested_discount_pool_micro = series
        .unvested_discount_pool_micro
        .saturating_add(discount_saved_micro);
    series.accrued_spread_usdc_micro = series
        .accrued_spread_usdc_micro
        .saturating_add(exec_spread_micro);

    receipt.series_id = series.series_id;
    receipt.shares_minted = receipt.shares_minted.saturating_add(shares_minted);
    receipt.shares_active = receipt.shares_active.saturating_add(shares_minted);
    receipt.entry_usdc_micro = receipt
        .entry_usdc_micro
        .saturating_add(principal_usdc_micro.saturating_add(exec_spread_micro));
    receipt.entry_nav_micro = series.nav_per_share_micro;
    receipt.opamm_discount_saved_micro = receipt
        .opamm_discount_saved_micro
        .saturating_add(discount_saved_micro);
    receipt.minted_ts_s = now_ts_s;
    receipt.last_exec_price_micro = exec_spread_micro;
    receipt.exec_source = exec_source;

    Ok(())
}

/// Compute `(active_basis_micro, carry_8h_micro)` for an `mBASIS-SOL` series.
#[inline]
pub fn compute_mbasis_carry_8h_micro(
    series: &StructuredNoteSeries,
    funding_apr_bps: i64,
    jito_stake_apr_bps: i64,
) -> (u128, i128) {
    // Active basis is principal minus initial 5% reserve (avoiding double-floor loss on small principals).
    let initial_reserve_micro =
        mul_div_u128_floor(series.total_principal_usdc_micro as u128, 500, 10_000);
    let active_basis_micro =
        (series.total_principal_usdc_micro as u128).saturating_sub(initial_reserve_micro);
    // 8h carry = active_basis * (0.5 * jito_stake_apr + funding_apr) / (10_000 * 365 * 3)
    let blended_apr_bps = (jito_stake_apr_bps / 2).saturating_add(funding_apr_bps);
    let carry_8h = mul_div_i128_trunc(
        active_basis_micro as i128,
        blended_apr_bps as i128,
        10_000i128 * 365 * 3,
    );
    (active_basis_micro, carry_8h)
}

/// `mBASIS-SOL` 8h funding-rate check and fast `16h` (`2 x 8h < -50% APR`) circuit breaker.
/// Enforces an 8-hour (`28,800 s`) minimum interval between checks, and validates optional
/// on-chain vault/equity backing caps when positive carry increases `reserve_buffer_usdc_micro`.
/// Returns `Ok(true)` if the breaker just tripped and unwound the basis position.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn step_mbasis_funding_check_backed(
    series: &mut StructuredNoteSeries,
    funding_apr_bps: i64,
    jito_stake_apr_bps: i64,
    jito_depeg_bps: u16,
    stressed_unwind_bps: u16,
    now_ts_s: i64,
    max_backed_vault_usdc_micro: Option<u64>,
    max_backed_total_equity_micro: Option<u128>,
) -> StructuredResult<bool> {
    if series.template_kind != TEMPLATE_MBASIS_SOL {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if series.circuit_breaker_tripped != 0 {
        return Err(StructuredError::BreakerAlreadyTripped);
    }
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    if series.last_funding_check_ts_s > 0
        && now_ts_s
            < series
                .last_funding_check_ts_s
                .saturating_add(MBASIS_FUNDING_CHECK_INTERVAL_S)
    {
        return Err(StructuredError::ObservationNotDue);
    }

    let (active_basis_micro, carry_8h) =
        compute_mbasis_carry_8h_micro(series, funding_apr_bps, jito_stake_apr_bps);

    if carry_8h > 0 {
        let carry_add = checked_i128_to_u64(carry_8h)?;
        let new_reserve = series
            .reserve_buffer_usdc_micro
            .checked_add(carry_add)
            .ok_or(StructuredError::MathOverflow)?;
        if let Some(vault_cap) = max_backed_vault_usdc_micro {
            if new_reserve > vault_cap {
                return Err(StructuredError::InsufficientPolLiquidity);
            }
        }
        if let Some(equity_cap) = max_backed_total_equity_micro {
            if active_basis_micro.saturating_add(new_reserve as u128) > equity_cap {
                return Err(StructuredError::InsufficientPolLiquidity);
            }
        }
        series.reserve_buffer_usdc_micro = new_reserve;
    } else if carry_8h < 0 {
        let loss = checked_u128_to_u64(carry_8h.unsigned_abs())?;
        series.reserve_buffer_usdc_micro = series.reserve_buffer_usdc_micro.saturating_sub(loss);
    }

    series.last_funding_check_ts_s = now_ts_s;

    if funding_apr_bps < MBASIS_BREAKER_APR_THRESHOLD_BPS {
        series.neg_funding_streak_8h = series.neg_funding_streak_8h.saturating_add(1);
    } else {
        series.neg_funding_streak_8h = 0;
    }

    if series.neg_funding_streak_8h >= MBASIS_BREAKER_STREAK_LIMIT {
        // Worst-case forced exit: 50% JitoSOL depeg + stressed perp/spot basis unwind slippage
        let forced_jito_loss = mul_div_u128_ceil(
            active_basis_micro,
            jito_depeg_bps as u128,
            20_000, // 0.5 * depeg_bps / 10_000
        );
        let stressed_exit_loss =
            mul_div_u128_ceil(active_basis_micro, stressed_unwind_bps as u128, 10_000);
        let total_exit_cost_u128 = forced_jito_loss
            .checked_add(stressed_exit_loss)
            .ok_or(StructuredError::MathOverflow)?;
        let total_exit_cost = checked_u128_to_u64(total_exit_cost_u128)?;

        let post_equity = active_basis_micro
            .saturating_add(series.reserve_buffer_usdc_micro as u128)
            .saturating_sub(total_exit_cost_u128);
        let new_nav_opt = if series.total_shares_minted > 0 {
            let new_nav = mul_div_u128_floor(
                post_equity,
                PAR_NAV_MICRO as u128,
                series.total_shares_minted as u128,
            );
            Some(checked_u128_to_u64(new_nav)?)
        } else {
            None
        };
        series.reserve_buffer_usdc_micro = series
            .reserve_buffer_usdc_micro
            .saturating_sub(total_exit_cost);

        if let Some(new_nav_u64) = new_nav_opt {
            series.nav_per_share_micro = new_nav_u64;
            series.settled_payout_per_share_micro = new_nav_u64;
        }
        series.circuit_breaker_tripped = 1;
        series.status = SERIES_STATUS_BREAKER_UNWOUND;
        return Ok(true);
    }

    if series.total_shares_minted > 0 {
        let cur_equity =
            active_basis_micro.saturating_add(series.reserve_buffer_usdc_micro as u128);
        series.nav_per_share_micro = checked_u128_to_u64(mul_div_u128_floor(
            cur_equity,
            PAR_NAV_MICRO as u128,
            series.total_shares_minted as u128,
        ))?;
    }

    Ok(false)
}

/// `mBASIS-SOL` 8h funding-rate check and fast `16h` (`2 x 8h < -50% APR`) circuit breaker.
/// Returns `Ok(true)` if the breaker just tripped and unwound the basis position.
#[inline(never)]
pub fn step_mbasis_funding_check(
    series: &mut StructuredNoteSeries,
    funding_apr_bps: i64,
    jito_stake_apr_bps: i64,
    jito_depeg_bps: u16,
    stressed_unwind_bps: u16,
    now_ts_s: i64,
) -> StructuredResult<bool> {
    step_mbasis_funding_check_backed(
        series,
        funding_apr_bps,
        jito_stake_apr_bps,
        jito_depeg_bps,
        stressed_unwind_bps,
        now_ts_s,
        None,
        None,
    )
}

/// Queue a 72h exit notice on `mBASIS-SOL` (`0x84 RequestNoteExitNotice`).
#[inline]
pub fn request_exit_notice(
    series: &StructuredNoteSeries,
    receipt: &mut NoteReceiptAccount,
    shares: u64,
    now_ts_s: i64,
) -> StructuredResult<()> {
    if series.series_type != SERIES_TYPE_OPEN_ENDED_VAULT {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if shares == 0 || shares > receipt.shares_active {
        return Err(StructuredError::InsufficientShares);
    }
    receipt.notice_shares = shares;
    receipt.notice_unlock_ts_s = now_ts_s.saturating_add(MBASIS_NOTICE_PERIOD_S);
    receipt.flags |= RECEIPT_FLAG_NOTICE_PENDING;
    Ok(())
}

/// `SOL Autocallable` (or `Covered Call` maturity) observation state machine (`0x83`).
/// Enforces `1,800s` max anomaly deferral cap (`[T1-D]`) with 300s EMA fallback, and on Q1
/// autocall extinguishes Q2 & Knock-In Put legs (`LEG_FLAG_EXTINGUISHED`) locking exact
/// `principal + coupon`.
#[inline(never)]
pub fn observe_autocall_step(
    series: &mut StructuredNoteSeries,
    spot_micro: u64,
    ema_300s_micro: u64,
    initial_spot_micro: u64,
    is_anomaly: bool,
    now_ts_s: i64,
) -> StructuredResult<u8> {
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    if now_ts_s < series.next_obs_ts_s {
        return Err(StructuredError::ObservationNotDue);
    }
    if spot_micro == 0 || ema_300s_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }

    let obs_price = if is_anomaly {
        if series.obs_defer_start_ts_s == 0 {
            series.obs_defer_start_ts_s = now_ts_s;
            return Ok(series.status);
        }
        if now_ts_s.saturating_sub(series.obs_defer_start_ts_s) < MAX_OBS_DEFER_S {
            return Ok(series.status);
        }
        // Anomaly deferral reached 1,800s ceiling -> deterministic 300s Pyth EMA fallback!
        ema_300s_micro
    } else {
        spot_micro
    };

    series.obs_defer_start_ts_s = 0;

    if series.template_kind == TEMPLATE_SOL_COVERED_CALL {
        if series.strike_price_micro == 0 {
            return Err(StructuredError::InvalidTemplateConfig);
        }
        // Covered Call maturity settlement: min(1.0, K / S_T) if S_T > K else 1.0 (in SOL terms)
        // or in USD per $1 initial share: S_T / S_0 capped at K / S_0!
        let ref_spot = if initial_spot_micro > 0 {
            initial_spot_micro
        } else {
            series.strike_price_micro
        };
        let capped_spot = obs_price.min(series.strike_price_micro);
        let payout_per_share = checked_u128_to_u64(mul_div_u128_floor(
            PAR_NAV_MICRO as u128,
            capped_spot as u128,
            ref_spot as u128,
        ))?;
        series.settled_spot_micro = obs_price;
        series.settled_payout_per_share_micro = payout_per_share;
        series.nav_per_share_micro = payout_per_share;
        series.status = SERIES_STATUS_SETTLED;
        return Ok(series.status);
    }

    if series.template_kind != TEMPLATE_SOL_AUTOCALLABLE {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if series.strike_price_micro == 0 {
        return Err(StructuredError::InvalidTemplateConfig);
    }

    let coupon_per_share_micro = checked_u128_to_u64(mul_div_u128_floor(
        PAR_NAV_MICRO as u128,
        series.coupon_bps as u128,
        10_000,
    ))?;
    let is_final_obs = series.obs_index.saturating_add(1) >= series.obs_count.max(2)
        || (series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s);

    if !is_final_obs {
        // Q1 Observation
        if obs_price >= series.strike_price_micro {
            // Autocall triggered at Q1 -> extinguish Q2 & Knock-In Put legs!
            series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
            let total_payout = PAR_NAV_MICRO.saturating_add(coupon_per_share_micro);
            series.settled_spot_micro = obs_price;
            series.settled_payout_per_share_micro = total_payout;
            series.nav_per_share_micro = total_payout;
            series.status = SERIES_STATUS_AUTOCALLED_EARLY;

            // Extinguish Q2 option & digital legs (legs[1], legs[2], legs[4])
            let mut i = 0usize;
            while i < (series.leg_count as usize).min(MAX_STRUCTURED_LEGS) {
                if i == 1 || i == 2 || i == 4 {
                    series.legs[i].flags |= LEG_FLAG_EXTINGUISHED;
                    series.legs[i].survival_weight_bps = 0;
                }
                i += 1;
            }
            return Ok(series.status);
        }

        // Did not autocall at Q1 -> advance to final observation
        series.obs_index = series.obs_index.saturating_add(1);
        series.next_obs_ts_s = series.expiry_ts_s;
        return Ok(series.status);
    }

    // Final Observation (Q2 / Maturity)
    series.settled_spot_micro = obs_price;
    if obs_price >= series.strike_price_micro {
        series.coupons_paid_count = series.coupons_paid_count.saturating_add(2);
        let payout = PAR_NAV_MICRO.saturating_add(coupon_per_share_micro.saturating_mul(2));
        series.settled_payout_per_share_micro = payout;
        series.nav_per_share_micro = payout;
        series.status = SERIES_STATUS_MATURED_PAR;
    } else if obs_price <= series.barrier_ki_micro {
        series.knock_in_triggered = 1;
        let ref_spot = if initial_spot_micro > 0 {
            initial_spot_micro
        } else {
            series.strike_price_micro
        };
        let payout = checked_u128_to_u64(mul_div_u128_floor(
            PAR_NAV_MICRO as u128,
            obs_price as u128,
            ref_spot as u128,
        ))?;
        series.settled_payout_per_share_micro = payout;
        series.nav_per_share_micro = payout;
        series.status = SERIES_STATUS_KNOCKED_IN;
    } else {
        series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
        let payout = PAR_NAV_MICRO.saturating_add(coupon_per_share_micro);
        series.settled_payout_per_share_micro = payout;
        series.nav_per_share_micro = payout;
        series.status = SERIES_STATUS_MATURED_PAR;
    }

    Ok(series.status)
}

/// `Yield-Enhancement Shark-Fin` (`TEMPLATE_SHARK_FIN`) upper knock-out barrier observer.
///
/// - Evaluates the upper knock-out barrier (`series.barrier_ki_micro > series.strike_price_micro`)
///   deterministically on `ema_300s_micro` (`300s Pyth EMA`), respecting the `1,800s` (`MAX_OBS_DEFER_S`)
///   anomaly deferral cap.
/// - On knock-out (`ema_300s_micro >= barrier_ki_micro`), extinguishes the Up-and-Out Call leg
///   (`LEG_FLAG_EXTINGUISHED`, `survival_weight_bps = 0`) and freezes payout at exact
///   `100% principal + rebate coupon` (`SERIES_STATUS_KNOCKED_OUT`).
#[inline(never)]
pub fn observe_shark_fin_knock_out(
    series: &mut StructuredNoteSeries,
    spot_micro: u64,
    ema_300s_micro: u64,
    is_anomaly: bool,
    now_ts_s: i64,
) -> StructuredResult<u8> {
    if series.template_kind != TEMPLATE_SHARK_FIN {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    if series.strike_price_micro == 0 || series.barrier_ki_micro <= series.strike_price_micro {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if spot_micro == 0 || ema_300s_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }

    let is_breach = ema_300s_micro >= series.barrier_ki_micro;
    let is_expiry = series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s;

    // `[P2-1]`: Only check/mutate `obs_defer_start_ts_s` on actual KO breach or expiry so
    // non-breach pre-expiry anomalous calls cannot poison the 1,800s deferral timer.
    if is_anomaly {
        if !is_breach && !is_expiry {
            return Ok(series.status);
        }
        if series.obs_defer_start_ts_s == 0 {
            series.obs_defer_start_ts_s = now_ts_s;
            return Ok(series.status);
        }
        if now_ts_s.saturating_sub(series.obs_defer_start_ts_s) < MAX_OBS_DEFER_S {
            return Ok(series.status);
        }
        // Reached 1,800s anomaly deferral cap -> deterministic 300s Pyth EMA fallback.
    }

    series.obs_defer_start_ts_s = 0;

    // Shark-Fin knock-out settles deterministically on the 300s Pyth EMA.
    if is_breach {
        let rebate_bps = if series.coupon_bps > 0 {
            series.coupon_bps
        } else {
            SHARK_FIN_DEFAULT_REBATE_BPS
        };
        let rebate_micro = checked_u128_to_u64(mul_div_u128_floor(
            PAR_NAV_MICRO as u128,
            rebate_bps as u128,
            10_000,
        ))?;
        let payout = PAR_NAV_MICRO.saturating_add(rebate_micro);

        series.knock_in_triggered = 1;
        series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
        series.settled_spot_micro = ema_300s_micro;
        series.settled_payout_per_share_micro = payout;
        series.nav_per_share_micro = payout;
        series.status = SERIES_STATUS_KNOCKED_OUT;

        // Extinguish the Up-and-Out Call leg(s).
        let mut i = 0usize;
        while i < (series.leg_count as usize).min(MAX_STRUCTURED_LEGS) {
            if series.legs[i].leg_kind == LEG_KIND_OPTION
                && (series.legs[i].flags & LEG_FLAG_IS_KNOCK_OUT) != 0
            {
                series.legs[i].flags |= LEG_FLAG_EXTINGUISHED;
                series.legs[i].survival_weight_bps = 0;
            }
            i += 1;
        }
        return Ok(series.status);
    }

    series.obs_index = series.obs_index.saturating_add(1);
    if series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s {
        let _ = settle_template_at_maturity(
            series,
            ema_300s_micro,
            series.strike_price_micro,
            0,
            now_ts_s,
        )?;
    }

    Ok(series.status)
}

/// `Credit-Linked Note` (`TEMPLATE_CLN`) 3-of-5 TEE DCR credit event & 14-day emergency-void
/// state machine.
///
/// - If `credit_default_triggered` with valid 3-of-5 TEE quorum (`3..=5` signatures):
///   slashes/extinguishes the `LEG_FLAG_IS_DCR_CREDIT` leg and settles at residual recovery
///   (`PAR_NAV_MICRO * recovery_rate_bps / 10_000`, `SERIES_STATUS_CREDIT_DEFAULT`).
/// - If `!credit_default_triggered` and TEE quorum is unavailable (`< 3` signatures):
///   once `now_ts_s >= expiry_ts_s + 14 days` (`CLN_DCR_EMERGENCY_VOID_S`), voids the credit
///   digital and returns `100% principal + accrued coupon` (`SERIES_STATUS_EMERGENCY_VOID`).
/// - If `!credit_default_triggered` with valid 3-of-5 TEE no-default attestation at/after
///   `expiry_ts_s`: settles at `100% principal + coupon` (`SERIES_STATUS_MATURED_PAR`).
#[inline(never)]
pub fn observe_cln_dcr_event(
    series: &mut StructuredNoteSeries,
    tee_quorum_sigs: u8,
    credit_default_triggered: bool,
    recovery_rate_bps: u16,
    now_ts_s: i64,
) -> StructuredResult<u8> {
    if series.template_kind != TEMPLATE_CLN {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    // `[P2-3]`: Reject out-of-range committee signature counts before branching so `> 5` sigs
    // can NEVER fall through to the `< 3` emergency-void fallback.
    if tee_quorum_sigs > CLN_DCR_COMMITTEE_SIZE {
        return Err(StructuredError::QuorumNotMet);
    }

    let coupon_micro = checked_u128_to_u64(mul_div_u128_floor(
        PAR_NAV_MICRO as u128,
        series.coupon_bps as u128,
        10_000,
    ))?;

    if credit_default_triggered {
        if !(CLN_DCR_QUORUM_REQUIRED..=CLN_DCR_COMMITTEE_SIZE).contains(&tee_quorum_sigs) {
            return Err(StructuredError::QuorumNotMet);
        }
        if recovery_rate_bps > 10_000 {
            return Err(StructuredError::InvalidTemplateConfig);
        }
        let recovery_payout = checked_u128_to_u64(mul_div_u128_floor(
            PAR_NAV_MICRO as u128,
            recovery_rate_bps as u128,
            10_000,
        ))?;

        let mut i = 0usize;
        while i < (series.leg_count as usize).min(MAX_STRUCTURED_LEGS) {
            if series.legs[i].leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (series.legs[i].flags & LEG_FLAG_IS_DCR_CREDIT) != 0
            {
                series.legs[i].flags |= LEG_FLAG_EXTINGUISHED;
                series.legs[i].survival_weight_bps = 0;
            }
            i += 1;
        }

        series.knock_in_triggered = 1;
        series.settled_payout_per_share_micro = recovery_payout;
        series.nav_per_share_micro = recovery_payout;
        series.status = SERIES_STATUS_CREDIT_DEFAULT;
        return Ok(series.status);
    }

    // No credit default triggered: check clean maturity attestation vs 14-day emergency-void fallback.
    if (CLN_DCR_QUORUM_REQUIRED..=CLN_DCR_COMMITTEE_SIZE).contains(&tee_quorum_sigs) {
        if series.expiry_ts_s > 0 && now_ts_s < series.expiry_ts_s {
            return Err(StructuredError::ObservationNotDue);
        }
        let payout = PAR_NAV_MICRO.saturating_add(coupon_micro);
        series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
        series.settled_payout_per_share_micro = payout;
        series.nav_per_share_micro = payout;
        series.status = SERIES_STATUS_MATURED_PAR;
        return Ok(series.status);
    }

    // TEE quorum unavailable (< 3 sigs): allow 14-day emergency-void fallback post-expiry.
    if series.expiry_ts_s <= 0
        || now_ts_s < series.expiry_ts_s.saturating_add(CLN_DCR_EMERGENCY_VOID_S)
    {
        return Err(StructuredError::ObservationNotDue);
    }

    let mut i = 0usize;
    while i < (series.leg_count as usize).min(MAX_STRUCTURED_LEGS) {
        if series.legs[i].leg_kind == LEG_KIND_DIGITAL_SIMPLEX
            && (series.legs[i].flags & LEG_FLAG_IS_DCR_CREDIT) != 0
        {
            series.legs[i].flags |= LEG_FLAG_EXTINGUISHED;
            series.legs[i].survival_weight_bps = 0;
        }
        i += 1;
    }

    let payout = PAR_NAV_MICRO.saturating_add(coupon_micro);
    series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
    series.settled_payout_per_share_micro = payout;
    series.nav_per_share_micro = payout;
    series.status = SERIES_STATUS_EMERGENCY_VOID;
    Ok(series.status)
}

/// Deterministic final maturity settlement across ALL 14 structured product templates (`0..=13`).
///
/// Updates `settled_spot_micro`, `settled_payout_per_share_micro`, `nav_per_share_micro`,
/// and `status` on `series`, returning `settled_payout_per_share_micro`.
#[inline(never)]
pub fn settle_template_at_maturity(
    series: &mut StructuredNoteSeries,
    final_spot_micro: u64,
    initial_spot_micro: u64,
    in_range_obs_hits: u8,
    now_ts_s: i64,
) -> StructuredResult<u64> {
    if series.status != SERIES_STATUS_ACTIVE {
        return Err(StructuredError::SeriesNotActive);
    }
    // `[P0-2]`: CLN MUST settle exclusively via 3-of-5 TEE DCR (`observe_cln_dcr_event`).
    if series.template_kind == TEMPLATE_CLN {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if final_spot_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }
    // `[P0-4/P2-4]`: Fixed series MUST have `expiry_ts_s > 0 && now_ts_s >= expiry_ts_s`;
    // open-ended vaults with a scheduled `expiry_ts_s > 0` also enforce `now_ts_s >= expiry_ts_s`.
    if series.series_type == SERIES_TYPE_FIXED {
        if series.expiry_ts_s <= 0 || now_ts_s < series.expiry_ts_s {
            return Err(StructuredError::ObservationNotDue);
        }
    } else if series.expiry_ts_s > 0 && now_ts_s < series.expiry_ts_s {
        return Err(StructuredError::ObservationNotDue);
    }

    let ref_spot = if initial_spot_micro > 0 {
        initial_spot_micro
    } else if series.strike_price_micro > 0 {
        series.strike_price_micro
    } else {
        final_spot_micro
    };
    let coupon_micro = checked_u128_to_u64(mul_div_u128_floor(
        PAR_NAV_MICRO as u128,
        series.coupon_bps as u128,
        10_000,
    ))?;

    let payout = match series.template_kind {
        TEMPLATE_MBASIS_SOL => {
            series.status = SERIES_STATUS_SETTLED;
            series.nav_per_share_micro.max(1)
        }
        TEMPLATE_SOL_AUTOCALLABLE => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            if final_spot_micro >= series.strike_price_micro {
                series.coupons_paid_count = series.coupons_paid_count.saturating_add(2);
                series.status = SERIES_STATUS_MATURED_PAR;
                PAR_NAV_MICRO.saturating_add(coupon_micro.saturating_mul(2))
            } else if series.barrier_ki_micro > 0 && final_spot_micro <= series.barrier_ki_micro {
                let ki_payout = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    final_spot_micro as u128,
                    ref_spot as u128,
                ))?;
                series.knock_in_triggered = 1;
                series.status = SERIES_STATUS_KNOCKED_IN;
                ki_payout
            } else {
                series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
                series.status = SERIES_STATUS_MATURED_PAR;
                PAR_NAV_MICRO.saturating_add(coupon_micro)
            }
        }
        TEMPLATE_SOL_COVERED_CALL => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let capped_spot = final_spot_micro.min(series.strike_price_micro);
            let cc_payout = checked_u128_to_u64(mul_div_u128_floor(
                PAR_NAV_MICRO as u128,
                capped_spot as u128,
                ref_spot as u128,
            ))?;
            series.status = SERIES_STATUS_SETTLED;
            cc_payout
        }
        TEMPLATE_BASIS_TRADE => {
            // Direct delta-neutral basis: 100% spot-invariant par + realized basis accrual.
            series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
            series.status = SERIES_STATUS_MATURED_PAR;
            PAR_NAV_MICRO.saturating_add(coupon_micro)
        }
        TEMPLATE_REVERSE_CONVERTIBLE => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let put_assigned = if series.barrier_ki_micro > 0
                && series.barrier_ki_micro < series.strike_price_micro
            {
                final_spot_micro <= series.barrier_ki_micro || series.knock_in_triggered != 0
            } else {
                final_spot_micro < series.strike_price_micro
            };
            if put_assigned && final_spot_micro < series.strike_price_micro {
                let adj_principal = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    final_spot_micro as u128,
                    series.strike_price_micro as u128,
                ))?;
                series.knock_in_triggered = 1;
                series.status = SERIES_STATUS_KNOCKED_IN;
                adj_principal.saturating_add(coupon_micro)
            } else {
                series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
                series.status = SERIES_STATUS_MATURED_PAR;
                PAR_NAV_MICRO.saturating_add(coupon_micro)
            }
        }
        TEMPLATE_PPN => {
            // 100% principal floor + capped Long Call Spread upside.
            let (k_low, k_high) = if series.leg_count >= 3
                && series.legs[1].strike_micro > 0
                && series.legs[2].strike_micro > series.legs[1].strike_micro
            {
                (series.legs[1].strike_micro, series.legs[2].strike_micro)
            } else if series.barrier_ki_micro > 0
                && series.barrier_ki_micro != series.strike_price_micro
            {
                (
                    series.barrier_ki_micro.min(series.strike_price_micro),
                    series.barrier_ki_micro.max(series.strike_price_micro),
                )
            } else {
                (ref_spot, series.strike_price_micro.max(ref_spot))
            };
            let spread_per_sol = final_spot_micro.min(k_high).saturating_sub(k_low);
            let call_qty_e6 = if series.leg_count >= 2 && series.legs[1].qty_per_share_e6 != 0 {
                series.legs[1].qty_per_share_e6.unsigned_abs()
            } else {
                let one_usd = div_u128_floor(1_000_000_000_000u128, ref_spot as u128);
                let part_bps = if series.coupon_bps > 0 {
                    series.coupon_bps.clamp(500, 10_000) as u128
                } else {
                    PPN_DEFAULT_PARTICIPATION_BPS as u128
                };
                checked_u128_to_u64(mul_div_u128_floor(one_usd, part_bps, 10_000))?
            };
            let upside_micro = checked_u128_to_u64(mul_div_u128_floor(
                call_qty_e6 as u128,
                spread_per_sol as u128,
                1_000_000,
            ))?;
            series.status = SERIES_STATUS_MATURED_PAR;
            PAR_NAV_MICRO.saturating_add(upside_micro)
        }
        TEMPLATE_DCI => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let is_put_mode = (series.leg_count >= 2
                && (series.legs[1].flags & LEG_FLAG_IS_PUT) != 0)
                || (series.leg_count < 2 && series.strike_price_micro < ref_spot);
            let base = if is_put_mode {
                // Buy-Low DCI (USDC deposit + Short Put): converts to SOL at K if S_T < K.
                if final_spot_micro < series.strike_price_micro {
                    checked_u128_to_u64(mul_div_u128_floor(
                        PAR_NAV_MICRO as u128,
                        final_spot_micro as u128,
                        series.strike_price_micro as u128,
                    ))?
                } else {
                    PAR_NAV_MICRO
                }
            } else {
                // Sell-High DCI (SOL deposit + Short Call): converts to USDC at K if S_T >= K.
                let eff_spot = final_spot_micro.min(series.strike_price_micro);
                checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    eff_spot as u128,
                    ref_spot as u128,
                ))?
            };
            series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
            series.status = SERIES_STATUS_SETTLED;
            base.saturating_add(coupon_micro)
        }
        TEMPLATE_SHARK_FIN => {
            if series.strike_price_micro == 0 || series.barrier_ki_micro <= series.strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            if final_spot_micro >= series.barrier_ki_micro || series.knock_in_triggered != 0 {
                let rebate_bps = if series.coupon_bps > 0 {
                    series.coupon_bps
                } else {
                    SHARK_FIN_DEFAULT_REBATE_BPS
                };
                let rebate_micro = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    rebate_bps as u128,
                    10_000,
                ))?;
                let mut i = 0usize;
                while i < (series.leg_count as usize).min(MAX_STRUCTURED_LEGS) {
                    if series.legs[i].leg_kind == LEG_KIND_OPTION
                        && (series.legs[i].flags & LEG_FLAG_IS_KNOCK_OUT) != 0
                    {
                        series.legs[i].flags |= LEG_FLAG_EXTINGUISHED;
                        series.legs[i].survival_weight_bps = 0;
                    }
                    i += 1;
                }
                series.knock_in_triggered = 1;
                series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
                series.status = SERIES_STATUS_KNOCKED_OUT;
                PAR_NAV_MICRO.saturating_add(rebate_micro)
            } else {
                // Uncapped-to-barrier call upside + 100% principal floor.
                let upside_per_sol = final_spot_micro.saturating_sub(series.strike_price_micro);
                let call_qty_e6 = if series.leg_count >= 2 && series.legs[1].qty_per_share_e6 != 0 {
                    series.legs[1].qty_per_share_e6.unsigned_abs()
                } else {
                    checked_u128_to_u64(
                        div_u128_floor(1_000_000_000_000u128, ref_spot as u128) >> 1,
                    )?
                };
                let upside_micro = checked_u128_to_u64(mul_div_u128_floor(
                    call_qty_e6 as u128,
                    upside_per_sol as u128,
                    1_000_000,
                ))?;
                series.status = SERIES_STATUS_MATURED_PAR;
                PAR_NAV_MICRO.saturating_add(upside_micro)
            }
        }
        TEMPLATE_LEVERAGED_BOOSTER => {
            if series.strike_price_micro == 0
                || series.barrier_ki_micro == 0
                || series.barrier_ki_micro >= series.strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            // 2x Leveraged Perp collared strictly within [barrier_ki_micro, strike_price_micro].
            let collared_spot =
                final_spot_micro.clamp(series.barrier_ki_micro, series.strike_price_micro);
            let delta_spot = (collared_spot as i128).saturating_sub(ref_spot as i128);
            let pnl_micro = mul_div_i128_trunc(
                2i128.saturating_mul(PAR_NAV_MICRO as i128),
                delta_spot,
                ref_spot as i128,
            );
            let booster_payout =
                checked_i128_to_u64(((PAR_NAV_MICRO as i128).saturating_add(pnl_micro)).max(0))?;
            series.status = SERIES_STATUS_SETTLED;
            booster_payout
        }
        TEMPLATE_CLN => {
            return Err(StructuredError::InvalidTemplateConfig);
        }
        TEMPLATE_ETN => {
            let entry_spot = if initial_spot_micro > 0 {
                initial_spot_micro
            } else if series.leg_count >= 2 && series.legs[1].strike_micro > 0 {
                series.legs[1].strike_micro
            } else {
                ref_spot
            };
            let is_quadratic = series.leg_count >= 2
                && series.legs[1].market_id == ETN_DEFAULT_EQUATION_MARKET_ID;
            let etn_payout =
                compute_etn_mtm_nav_micro(entry_spot, final_spot_micro, is_quadratic)?;
            series.status = SERIES_STATUS_SETTLED;
            etn_payout
        }
        TEMPLATE_RANGE_ACCRUAL => {
            let total_obs = series.obs_count.max(1);
            let hits = in_range_obs_hits.min(total_obs);
            let total_coupon_bps = if series.coupon_bps > 0 {
                series.coupon_bps
            } else {
                RANGE_ACCRUAL_DEFAULT_COUPON_BPS
            };
            let full_coupon_micro =
                mul_div_u128_floor(PAR_NAV_MICRO as u128, total_coupon_bps as u128, 10_000);
            let accrued_micro = checked_u128_to_u64(mul_div_u128_floor(
                full_coupon_micro,
                hits as u128,
                total_obs as u128,
            ))?;
            series.coupons_paid_count = hits;
            series.status = SERIES_STATUS_MATURED_PAR;
            PAR_NAV_MICRO.saturating_add(accrued_micro)
        }
        TEMPLATE_FIXED_YIELD => {
            // Locked fixed-rate yield via #8 SOL-FUND-SWAP.
            series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
            series.status = SERIES_STATUS_MATURED_PAR;
            PAR_NAV_MICRO.saturating_add(coupon_micro)
        }
        TEMPLATE_DELTA_NEUTRAL_YIELD => {
            // Par + realized condor/basis yield minus bounded Iron Condor wing loss.
            let (k_sc, k_lc, k_sp, k_lp, wing_qty_e6) = if series.leg_count >= 6 {
                (
                    series.legs[2].strike_micro,
                    series.legs[3].strike_micro,
                    series.legs[4].strike_micro,
                    series.legs[5].strike_micro,
                    series.legs[2].qty_per_share_e6.unsigned_abs(),
                )
            } else {
                (
                    series.strike_price_micro,
                    series.strike_price_micro,
                    series.barrier_ki_micro,
                    series.barrier_ki_micro,
                    0,
                )
            };
            let upper_loss_per_sol = if k_sc > 0 && final_spot_micro > k_sc {
                final_spot_micro.min(k_lc).saturating_sub(k_sc)
            } else {
                0
            };
            let lower_loss_per_sol = if k_sp > 0 && final_spot_micro < k_sp {
                k_sp.saturating_sub(final_spot_micro.max(k_lp))
            } else {
                0
            };
            let total_wing_loss_per_sol = upper_loss_per_sol.saturating_add(lower_loss_per_sol);
            let condor_loss_micro = checked_u128_to_u64(mul_div_u128_floor(
                wing_qty_e6 as u128,
                total_wing_loss_per_sol as u128,
                1_000_000,
            ))?;
            series.coupons_paid_count = series.coupons_paid_count.saturating_add(1);
            series.status = SERIES_STATUS_SETTLED;
            PAR_NAV_MICRO
                .saturating_add(coupon_micro)
                .saturating_sub(condor_loss_micro)
        }
        _ => return Err(StructuredError::InvalidTemplateConfig),
    };

    series.settled_spot_micro = final_spot_micro;
    series.settled_payout_per_share_micro = payout;
    series.nav_per_share_micro = payout;
    Ok(payout)
}

/// `[R2-P0-2 / R2-P0-4]` Compute deterministic MTM bounds `(conservative_exit_nav_micro, fair_mint_nav_micro)`
/// in micro-USDC per share at live `spot_micro` and timestamp `now_ts_s` across all `SERIES_TYPE_FIXED`
/// templates (zero float arithmetic, overflow-checked):
///
/// - `conservative_exit_nav_micro <= PAR_NAV_MICRO`: prevents underwater fixed notes from exiting early
///   at a free `$1.00` par put!
/// - `fair_mint_nav_micro >= PAR_NAV_MICRO`: prevents late pre-maturity / in-the-money attackers from
///   minting winning or coupon-accrued fixed notes at `$1.00` par to dilute early holders!
#[inline(never)]
pub fn compute_fixed_series_mtm_bounds_micro(
    series: &StructuredNoteSeries,
    spot_micro: u64,
    initial_spot_micro: u64,
    now_ts_s: i64,
) -> StructuredResult<(u64, u64)> {
    if spot_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }
    if series.series_type != SERIES_TYPE_FIXED {
        return Ok((
            series.nav_per_share_micro.min(PAR_NAV_MICRO),
            series.nav_per_share_micro.max(PAR_NAV_MICRO),
        ));
    }

    let ref_spot = if initial_spot_micro > 0 {
        initial_spot_micro
    } else if series.strike_price_micro > 0 {
        series.strike_price_micro
    } else {
        spot_micro
    };

    let full_coupon_micro = checked_u128_to_u64(mul_div_u128_floor(
        PAR_NAV_MICRO as u128,
        series.coupon_bps as u128,
        10_000,
    ))?;

    let full_tenor_s: i64 = if series.leg_count > 0 && series.legs[0].tau_days_e4 > 0 {
        let secs = checked_u128_to_u64(mul_div_u128_floor(
            series.legs[0].tau_days_e4 as u128,
            86_400,
            10_000,
        ))?
        .max(1);
        i64::try_from(secs).unwrap_or(i64::MAX)
    } else {
        0
    };

    let accrued_coupon_micro = if full_coupon_micro == 0 {
        0
    } else if series.expiry_ts_s > 0 && full_tenor_s > 0 && now_ts_s > 0 {
        let start_ts_s = series.expiry_ts_s.saturating_sub(full_tenor_s);
        if now_ts_s <= start_ts_s {
            0
        } else if now_ts_s >= series.expiry_ts_s {
            full_coupon_micro
        } else {
            let elapsed_s = (now_ts_s - start_ts_s) as u128;
            checked_u128_to_u64(mul_div_u128_ceil(
                full_coupon_micro as u128,
                elapsed_s,
                full_tenor_s as u128,
            ))?
            .min(full_coupon_micro)
        }
    } else {
        0
    };

    let (conservative_exit, fair_mint) = match series.template_kind {
        TEMPLATE_SOL_AUTOCALLABLE => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            if spot_micro >= series.strike_price_micro {
                let mult = if series.obs_index > 0 { 2u64 } else { 1u64 };
                let up = PAR_NAV_MICRO.saturating_add(full_coupon_micro.saturating_mul(mult));
                (PAR_NAV_MICRO, up)
            } else if spot_micro < ref_spot {
                let spot_ratio = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    spot_micro as u128,
                    ref_spot as u128,
                ))?;
                let mint_floor = if series.barrier_ki_micro > 0
                    && spot_micro <= series.barrier_ki_micro
                {
                    PAR_NAV_MICRO
                } else {
                    PAR_NAV_MICRO.saturating_add(accrued_coupon_micro)
                };
                (spot_ratio.min(PAR_NAV_MICRO), mint_floor)
            } else {
                (
                    PAR_NAV_MICRO,
                    PAR_NAV_MICRO.saturating_add(accrued_coupon_micro),
                )
            }
        }
        TEMPLATE_SOL_COVERED_CALL => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let capped_spot = spot_micro.min(series.strike_price_micro);
            let intrinsic = checked_u128_to_u64(mul_div_u128_floor(
                PAR_NAV_MICRO as u128,
                capped_spot as u128,
                ref_spot as u128,
            ))?;
            (
                intrinsic.min(PAR_NAV_MICRO),
                intrinsic.max(PAR_NAV_MICRO),
            )
        }
        TEMPLATE_REVERSE_CONVERTIBLE => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            if spot_micro < series.strike_price_micro {
                let down = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    spot_micro as u128,
                    series.strike_price_micro as u128,
                ))?;
                let has_ki_barrier = series.barrier_ki_micro > 0
                    && series.barrier_ki_micro < series.strike_price_micro;
                let put_currently_assigned = if has_ki_barrier {
                    spot_micro <= series.barrier_ki_micro || series.knock_in_triggered != 0
                } else {
                    true
                };
                let conservative_exit = down.min(PAR_NAV_MICRO);
                let fair_mint = if put_currently_assigned {
                    down.saturating_add(accrued_coupon_micro).max(PAR_NAV_MICRO)
                } else {
                    PAR_NAV_MICRO.saturating_add(accrued_coupon_micro)
                };
                (conservative_exit, fair_mint)
            } else {
                (
                    PAR_NAV_MICRO,
                    PAR_NAV_MICRO.saturating_add(accrued_coupon_micro),
                )
            }
        }
        TEMPLATE_DCI => {
            if series.strike_price_micro == 0 {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let is_put_mode = (series.leg_count >= 2
                && (series.legs[1].flags & LEG_FLAG_IS_PUT) != 0)
                || (series.leg_count < 2 && series.strike_price_micro < ref_spot);
            let base = if is_put_mode {
                if spot_micro < series.strike_price_micro {
                    checked_u128_to_u64(mul_div_u128_floor(
                        PAR_NAV_MICRO as u128,
                        spot_micro as u128,
                        series.strike_price_micro as u128,
                    ))?
                } else {
                    PAR_NAV_MICRO
                }
            } else {
                let eff_spot = spot_micro.min(series.strike_price_micro);
                checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    eff_spot as u128,
                    ref_spot as u128,
                ))?
            };
            (
                base.min(PAR_NAV_MICRO),
                base.saturating_add(accrued_coupon_micro).max(PAR_NAV_MICRO),
            )
        }
        TEMPLATE_LEVERAGED_BOOSTER => {
            if series.strike_price_micro == 0
                || series.barrier_ki_micro == 0
                || series.barrier_ki_micro >= series.strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let collared_spot = spot_micro.clamp(series.barrier_ki_micro, series.strike_price_micro);
            let delta_spot = (collared_spot as i128).saturating_sub(ref_spot as i128);
            let pnl_micro = mul_div_i128_trunc(
                2i128.saturating_mul(PAR_NAV_MICRO as i128),
                delta_spot,
                ref_spot as i128,
            );
            let intrinsic =
                checked_i128_to_u64(((PAR_NAV_MICRO as i128).saturating_add(pnl_micro)).max(0))?;
            (
                intrinsic.min(PAR_NAV_MICRO),
                intrinsic.max(PAR_NAV_MICRO),
            )
        }
        TEMPLATE_DELTA_NEUTRAL_YIELD => {
            let (k_sc, k_lc, k_sp, k_lp, wing_qty_e6) = if series.leg_count >= 6 {
                (
                    series.legs[2].strike_micro,
                    series.legs[3].strike_micro,
                    series.legs[4].strike_micro,
                    series.legs[5].strike_micro,
                    series.legs[2].qty_per_share_e6.unsigned_abs(),
                )
            } else {
                (
                    series.strike_price_micro,
                    series.strike_price_micro,
                    series.barrier_ki_micro,
                    series.barrier_ki_micro,
                    0,
                )
            };
            let upper_loss_per_sol = if k_sc > 0 && spot_micro > k_sc {
                spot_micro.min(k_lc).saturating_sub(k_sc)
            } else {
                0
            };
            let lower_loss_per_sol = if k_sp > 0 && spot_micro < k_sp {
                k_sp.saturating_sub(spot_micro.max(k_lp))
            } else {
                0
            };
            let total_wing_loss_per_sol = upper_loss_per_sol.saturating_add(lower_loss_per_sol);
            let condor_loss_micro = checked_u128_to_u64(mul_div_u128_floor(
                wing_qty_e6 as u128,
                total_wing_loss_per_sol as u128,
                1_000_000,
            ))?;
            let exit_val = PAR_NAV_MICRO.saturating_sub(condor_loss_micro);
            let mint_val = PAR_NAV_MICRO
                .saturating_add(accrued_coupon_micro)
                .saturating_sub(condor_loss_micro)
                .max(PAR_NAV_MICRO);
            (exit_val, mint_val)
        }
        TEMPLATE_PPN => {
            let (k_low, k_high) = if series.leg_count >= 3
                && series.legs[1].strike_micro > 0
                && series.legs[2].strike_micro > series.legs[1].strike_micro
            {
                (series.legs[1].strike_micro, series.legs[2].strike_micro)
            } else if series.barrier_ki_micro > 0
                && series.barrier_ki_micro != series.strike_price_micro
            {
                (
                    series.barrier_ki_micro.min(series.strike_price_micro),
                    series.barrier_ki_micro.max(series.strike_price_micro),
                )
            } else {
                (ref_spot, series.strike_price_micro.max(ref_spot))
            };
            let spread_per_sol = spot_micro.min(k_high).saturating_sub(k_low);
            let call_qty_e6 = if series.leg_count >= 2 && series.legs[1].qty_per_share_e6 != 0 {
                series.legs[1].qty_per_share_e6.unsigned_abs()
            } else {
                let one_usd = div_u128_floor(1_000_000_000_000u128, ref_spot as u128);
                let part_bps = if series.coupon_bps > 0 {
                    series.coupon_bps.clamp(500, 10_000) as u128
                } else {
                    PPN_DEFAULT_PARTICIPATION_BPS as u128
                };
                checked_u128_to_u64(mul_div_u128_floor(one_usd, part_bps, 10_000))?
            };
            let upside_micro = checked_u128_to_u64(mul_div_u128_floor(
                call_qty_e6 as u128,
                spread_per_sol as u128,
                1_000_000,
            ))?;
            (PAR_NAV_MICRO, PAR_NAV_MICRO.saturating_add(upside_micro))
        }
        TEMPLATE_SHARK_FIN => {
            if series.strike_price_micro == 0 || series.barrier_ki_micro <= series.strike_price_micro
            {
                return Err(StructuredError::InvalidTemplateConfig);
            }
            let intrinsic = if spot_micro >= series.barrier_ki_micro || series.knock_in_triggered != 0
            {
                let rebate_bps = if series.coupon_bps > 0 {
                    series.coupon_bps
                } else {
                    SHARK_FIN_DEFAULT_REBATE_BPS
                };
                let rebate_micro = checked_u128_to_u64(mul_div_u128_floor(
                    PAR_NAV_MICRO as u128,
                    rebate_bps as u128,
                    10_000,
                ))?;
                PAR_NAV_MICRO.saturating_add(rebate_micro)
            } else {
                let upside_per_sol = spot_micro.saturating_sub(series.strike_price_micro);
                let call_qty_e6 = if series.leg_count >= 2 && series.legs[1].qty_per_share_e6 != 0 {
                    series.legs[1].qty_per_share_e6.unsigned_abs()
                } else {
                    checked_u128_to_u64(
                        div_u128_floor(1_000_000_000_000u128, ref_spot as u128) >> 1,
                    )?
                };
                let upside_micro = checked_u128_to_u64(mul_div_u128_floor(
                    call_qty_e6 as u128,
                    upside_per_sol as u128,
                    1_000_000,
                ))?;
                PAR_NAV_MICRO.saturating_add(upside_micro)
            };
            (PAR_NAV_MICRO, intrinsic.max(PAR_NAV_MICRO))
        }
        TEMPLATE_BASIS_TRADE | TEMPLATE_FIXED_YIELD | TEMPLATE_CLN => (
            PAR_NAV_MICRO,
            PAR_NAV_MICRO.saturating_add(accrued_coupon_micro),
        ),
        TEMPLATE_RANGE_ACCRUAL => {
            let total_obs = series.obs_count.max(1);
            let total_coupon_bps = if series.coupon_bps > 0 {
                series.coupon_bps
            } else {
                RANGE_ACCRUAL_DEFAULT_COUPON_BPS
            };
            let full_ra_coupon =
                mul_div_u128_floor(PAR_NAV_MICRO as u128, total_coupon_bps as u128, 10_000);
            let accrued_hits = checked_u128_to_u64(mul_div_u128_floor(
                full_ra_coupon,
                series.coupons_paid_count.min(total_obs) as u128,
                total_obs as u128,
            ))?;
            let mint_val = PAR_NAV_MICRO
                .saturating_add(accrued_hits)
                .max(PAR_NAV_MICRO.saturating_add(accrued_coupon_micro));
            (PAR_NAV_MICRO, mint_val)
        }
        _ => return Err(StructuredError::InvalidTemplateConfig),
    };

    Ok((
        conservative_exit.min(PAR_NAV_MICRO),
        fair_mint.max(PAR_NAV_MICRO),
    ))
}

/// `[T1-E / R2-P0-4 / R2-P1-2]` Redeem `shares_to_redeem` Classic SPL receipt tokens using the
/// caller's verified pre-burn SPL token balance (`spl_balance_before_burn`).
///
/// - Blocks active redemptions after expiry (`now_ts_s >= expiry_ts_s`) or past an Autocallable
///   observation boundary (`now_ts_s >= next_obs_ts_s`) so settlement (`0x83`) cannot be front-run!
/// - Preserves pledged-margin share protection (`spl_balance_before_burn - shares_to_redeem >= shares_pledged_margin`)
///   while allowing primary minters who acquired additional SPL shares on secondary markets to redeem
///   their full unpledged SPL balance without lockout.
/// - Enforces series-level `unvested_discount_pool_micro` recapture if `now_ts_s < cliff_vest_end_ts_s`
///   regardless of which wallet holds the SPL tokens, and 72h notice / 10 bps instant-exit on `mBASIS-SOL`.
#[inline(never)]
pub fn compute_and_apply_redemption_with_spl_bal(
    series: &mut StructuredNoteSeries,
    mut receipt_opt: Option<&mut NoteReceiptAccount>,
    shares_to_redeem: u64,
    spl_balance_before_burn: u64,
    instant_exit: bool,
    now_ts_s: i64,
) -> StructuredResult<RedemptionOutcome> {
    if series.status == SERIES_STATUS_ACTIVE {
        if series.template_kind == TEMPLATE_CLN {
            return Err(StructuredError::SeriesNotActive);
        }
        if series.expiry_ts_s > 0 && now_ts_s >= series.expiry_ts_s {
            return Err(StructuredError::SeriesNotActive);
        }
        if series.template_kind == TEMPLATE_SOL_AUTOCALLABLE
            && series.next_obs_ts_s > 0
            && now_ts_s >= series.next_obs_ts_s
        {
            return Err(StructuredError::SeriesNotActive);
        }
    }
    if shares_to_redeem == 0
        || shares_to_redeem > series.total_shares_minted
        || shares_to_redeem > spl_balance_before_burn
    {
        return Err(StructuredError::InsufficientShares);
    }

    if let Some(ref receipt) = receipt_opt {
        if receipt.shares_pledged_margin > 0
            && spl_balance_before_burn.saturating_sub(shares_to_redeem)
                < receipt.shares_pledged_margin
        {
            return Err(StructuredError::SharesStillPledged);
        }
    }

    let gross_payout_micro = checked_u128_to_u64(mul_div_u128_floor(
        shares_to_redeem as u128,
        series.nav_per_share_micro as u128,
        PAR_NAV_MICRO as u128,
    ))?;

    let mut discount_recaptured_micro: u64 = 0;
    let mut exit_fee_micro: u64 = 0;

    // `[P1-6 / T1-E]`: Apply series-level pro-rata unvested discount recapture whenever active
    // and inside the cliff vesting window across BOTH fixed and open-ended vaults.
    if series.status == SERIES_STATUS_ACTIVE && now_ts_s < series.cliff_vest_end_ts_s {
        discount_recaptured_micro = checked_u128_to_u64(mul_div_u128_ceil(
            series.unvested_discount_pool_micro as u128,
            shares_to_redeem as u128,
            series.total_shares_minted as u128,
        ))?;
        discount_recaptured_micro =
            discount_recaptured_micro.min(series.unvested_discount_pool_micro);
    }

    if series.series_type == SERIES_TYPE_FIXED {
        // `[P1-6]`: Fixed series early exit fee applies whenever still ACTIVE (independent of cliff vest).
        if series.status == SERIES_STATUS_ACTIVE {
            exit_fee_micro = checked_u128_to_u64(mul_div_u128_ceil(
                gross_payout_micro as u128,
                series.early_exit_fee_bps_val() as u128,
                10_000,
            ))?;
        }
    } else {
        // OPEN_ENDED_VAULT (mBASIS-SOL / ETN)
        let notice_matured = match receipt_opt {
            Some(ref r) => {
                !instant_exit
                    && r.notice_shares >= shares_to_redeem
                    && now_ts_s >= r.notice_unlock_ts_s
            }
            None => false,
        };
        if !notice_matured && series.status == SERIES_STATUS_ACTIVE {
            exit_fee_micro = checked_u128_to_u64(mul_div_u128_ceil(
                gross_payout_micro as u128,
                series.early_exit_fee_bps_val() as u128,
                10_000,
            ))?;
        }
    }

    let total_deduction = discount_recaptured_micro.saturating_add(exit_fee_micro);
    let net_payout_micro = gross_payout_micro.saturating_sub(total_deduction);

    let prev_shares = series.total_shares_minted;
    let principal_burned = checked_u128_to_u64(mul_div_u128_floor(
        series.total_principal_usdc_micro as u128,
        shares_to_redeem as u128,
        prev_shares as u128,
    ))?;
    let reserve_burned = checked_u128_to_u64(mul_div_u128_floor(
        series.reserve_buffer_usdc_micro as u128,
        shares_to_redeem as u128,
        prev_shares as u128,
    ))?;

    if discount_recaptured_micro > 0 {
        series.unvested_discount_pool_micro = series
            .unvested_discount_pool_micro
            .saturating_sub(discount_recaptured_micro);
    }
    series.total_principal_usdc_micro = series
        .total_principal_usdc_micro
        .saturating_sub(principal_burned);
    series.reserve_buffer_usdc_micro = series
        .reserve_buffer_usdc_micro
        .saturating_sub(reserve_burned);
    series.total_shares_minted = prev_shares.saturating_sub(shares_to_redeem);

    if let Some(ref mut r) = receipt_opt {
        r.shares_active = r.shares_active.saturating_sub(shares_to_redeem);
        if r.notice_shares > 0 {
            r.notice_shares = r.notice_shares.saturating_sub(shares_to_redeem);
        }
        r.redeemed_usdc_micro = r.redeemed_usdc_micro.saturating_add(net_payout_micro);
        if r.shares_active == 0 {
            r.flags |= RECEIPT_FLAG_FULLY_REDEEMED;
            r.flags &= !RECEIPT_FLAG_NOTICE_PENDING;
        }
    }

    Ok(RedemptionOutcome {
        gross_payout_micro,
        discount_recaptured_micro,
        exit_fee_micro,
        net_payout_micro,
    })
}

/// `[T1-E]` Redeem `shares_to_redeem` Classic SPL receipt tokens (convenience wrapper delegating
/// to [`compute_and_apply_redemption_with_spl_bal`] with `receipt.shares_active` or
/// `series.total_shares_minted`).
#[inline(never)]
pub fn compute_and_apply_redemption(
    series: &mut StructuredNoteSeries,
    receipt_opt: Option<&mut NoteReceiptAccount>,
    shares_to_redeem: u64,
    instant_exit: bool,
    now_ts_s: i64,
) -> StructuredResult<RedemptionOutcome> {
    let spl_bal = match receipt_opt.as_deref() {
        Some(r) => r.shares_active,
        None => series.total_shares_minted,
    };
    compute_and_apply_redemption_with_spl_bal(
        series,
        receipt_opt,
        shares_to_redeem,
        spl_bal,
        instant_exit,
        now_ts_s,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::TEMPLATE_COUNT;
    use crate::DISC_STRUCTURED_NOTE_SERIES;
    use bytemuck::Zeroable;

    const SPOT: u64 = 150_000_000; // $150.00
    const T0: i64 = 1_700_000_000;
    const DAY: i64 = 86_400;

    fn sample_params(tpl: u8) -> (u16, u16, u64, u64, u32, u32, u8) {
        // (perp_mkt, opt_mkt, strike, barrier, coupon_bps, tenor_days, obs_count)
        match tpl {
            TEMPLATE_MBASIS_SOL => (1, 0, 0, 0, 0, 90, 0),
            TEMPLATE_SOL_AUTOCALLABLE => (1, 2, 160_000_000, 115_000_000, 750, 90, 2),
            TEMPLATE_SOL_COVERED_CALL => (0, 2, 170_000_000, 0, 0, 30, 1),
            TEMPLATE_BASIS_TRADE => (1, 0, 0, 0, 300, 30, 1),
            TEMPLATE_REVERSE_CONVERTIBLE => (0, 2, 135_000_000, 0, 600, 30, 1),
            TEMPLATE_PPN => (0, 2, 195_000_000, 150_000_000, 4_500, 90, 1),
            TEMPLATE_DCI => (0, 2, 165_000_000, 0, 400, 14, 1),
            TEMPLATE_SHARK_FIN => (0, 2, 150_000_000, 185_000_000, 400, 60, 2),
            TEMPLATE_LEVERAGED_BOOSTER => (1, 2, 180_000_000, 130_000_000, 0, 60, 1),
            TEMPLATE_CLN => (0, 2, 350, 2_000, 1_000, 90, 1),
            TEMPLATE_ETN => (9, 0, 0, 0, 0, 365, 0),
            TEMPLATE_RANGE_ACCRUAL => (0, 2, 175_000_000, 130_000_000, 1_000, 30, 2),
            TEMPLATE_FIXED_YIELD => (1, 0, 0, 0, 800, 90, 1),
            TEMPLATE_DELTA_NEUTRAL_YIELD => (1, 2, 175_000_000, 125_000_000, 500, 30, 1),
            _ => unreachable!(),
        }
    }

    fn build_and_configure(tpl: u8) -> StructuredNoteSeries {
        let (perp_m, opt_m, strike, barrier, coupon, tenor, obs) = sample_params(tpl);
        let (leg_count, legs) = build_template_legs(
            tpl,
            SPOT,
            perp_m,
            opt_m,
            strike,
            barrier,
            coupon,
            tenor,
            7_500,
        )
        .unwrap();
        let mut s = StructuredNoteSeries::zeroed();
        s.discriminator = DISC_STRUCTURED_NOTE_SERIES;
        s.series_id = (tpl as u64) + 1;
        s.leg_count = leg_count;
        s.legs = legs;
        let expiry = T0 + (tenor as i64) * DAY;
        configure_series_for_template(
            &mut s,
            tpl,
            T0,
            expiry,
            7 * DAY,
            strike,
            barrier,
            coupon,
            obs,
        )
        .unwrap();
        s
    }

    #[test]
    fn test_all_14_templates_build_configure_and_abi_size() {
        assert_eq!(core::mem::size_of::<StructuredNoteSeries>(), 512);
        assert_eq!(TEMPLATE_COUNT, 14);
        assert!(!is_valid_template_kind(TEMPLATE_COUNT));

        for tpl in 0..TEMPLATE_COUNT {
            assert!(is_valid_template_kind(tpl));
            let s = build_and_configure(tpl);
            assert!(
                (1..=MAX_STRUCTURED_LEGS as u8).contains(&s.leg_count),
                "template {tpl} leg_count out of range: {}",
                s.leg_count
            );
            assert_eq!(s.nav_per_share_micro, PAR_NAV_MICRO);
            assert_eq!(s.status, SERIES_STATUS_ACTIVE);
            assert_eq!(s.template_kind, tpl);
            for leg in &s.legs[..(s.leg_count as usize)] {
                assert!(leg.leg_kind <= LEG_KIND_FIXED_YIELD);
                assert!(leg.qty_per_share_e6 != 0);
                assert!(leg.survival_weight_bps > 0);
            }
        }

        // Exact expected leg counts for key multi-leg templates
        assert_eq!(build_and_configure(TEMPLATE_DELTA_NEUTRAL_YIELD).leg_count, 6);
        assert_eq!(build_and_configure(TEMPLATE_RANGE_ACCRUAL).leg_count, 5);
        assert_eq!(build_and_configure(TEMPLATE_SHARK_FIN).leg_count, 3);
        assert_eq!(build_and_configure(TEMPLATE_FIXED_YIELD).leg_count, 3);
        assert_eq!(build_and_configure(TEMPLATE_PPN).leg_count, 3);
        assert_eq!(build_and_configure(TEMPLATE_LEVERAGED_BOOSTER).leg_count, 3);
        assert_eq!(build_and_configure(TEMPLATE_CLN).leg_count, 2);
        assert_eq!(build_and_configure(TEMPLATE_ETN).leg_count, 2);
        assert_eq!(build_and_configure(TEMPLATE_BASIS_TRADE).leg_count, 2);

        // Parameter validation rejections
        assert_eq!(
            build_template_legs(TEMPLATE_COUNT, SPOT, 1, 2, 160_000_000, 120_000_000, 0, 30, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_SHARK_FIN, SPOT, 0, 2, 185_000_000, 185_000_000, 400, 60, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_PPN, SPOT, 0, 2, 150_000_000, 150_000_000, 0, 90, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_RANGE_ACCRUAL, SPOT, 0, 2, 130_000_000, 175_000_000, 1_000, 30, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_LEVERAGED_BOOSTER, SPOT, 1, 2, 130_000_000, 180_000_000, 0, 60, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_DELTA_NEUTRAL_YIELD, SPOT, 1, 2, 140_000_000, 125_000_000, 0, 30, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_CLN, SPOT, 0, 2, 350, 10_000, 1_000, 90, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
    }

    #[test]
    fn test_shark_fin_ko_observation_and_1800s_anomaly_deferral() {
        // Case 1: Knock-Out triggered after 1,800s anomaly deferral cap on 300s Pyth EMA
        let mut sf = build_and_configure(TEMPLATE_SHARK_FIN);
        let t_obs = T0 + 15 * DAY;

        assert_eq!(
            observe_shark_fin_knock_out(&mut sf, 190_000_000, 186_000_000, true, t_obs).unwrap(),
            SERIES_STATUS_ACTIVE
        );
        assert_eq!(
            observe_shark_fin_knock_out(&mut sf, 190_000_000, 186_000_000, true, t_obs + 1_799)
                .unwrap(),
            SERIES_STATUS_ACTIVE
        );
        assert_eq!(
            observe_shark_fin_knock_out(&mut sf, 190_000_000, 186_000_000, true, t_obs + 1_800)
                .unwrap(),
            SERIES_STATUS_KNOCKED_OUT
        );
        // 100% principal + 400 bps rebate = $1.04 / share
        assert_eq!(sf.settled_payout_per_share_micro, 1_040_000);
        assert_ne!(sf.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        assert_eq!(sf.legs[1].survival_weight_bps, 0);

        // Case 2: No knock-out -> matures at $180 (< $185 barrier) with 0.5x upside above $150 + 100% floor
        let mut sf2 = build_and_configure(TEMPLATE_SHARK_FIN);
        let t_exp = sf2.expiry_ts_s;
        assert_eq!(
            observe_shark_fin_knock_out(&mut sf2, 180_000_000, 180_000_000, false, t_exp).unwrap(),
            SERIES_STATUS_MATURED_PAR
        );
        // 0.5 * ($180 - $150) / $150 = +10% => ~$1.10 / share (3333 * 30_000_000 / 1e6 = 99_990)
        assert_eq!(sf2.settled_payout_per_share_micro, 1_099_990);
        assert_eq!(sf2.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
    }

    #[test]
    fn test_cln_dcr_default_and_14d_emergency_void_fallback() {
        // Case 1: 3-of-5 TEE DCR credit default -> pays residual 20% recovery & extinguishes credit leg
        let mut cln = build_and_configure(TEMPLATE_CLN);
        assert_eq!(
            observe_cln_dcr_event(&mut cln, 2, true, 2_000, T0 + 10 * DAY),
            Err(StructuredError::QuorumNotMet)
        );
        assert_eq!(
            observe_cln_dcr_event(&mut cln, 3, true, 2_000, T0 + 10 * DAY).unwrap(),
            SERIES_STATUS_CREDIT_DEFAULT
        );
        assert_eq!(cln.settled_payout_per_share_micro, 200_000); // 20% recovery
        assert_ne!(cln.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
        assert_eq!(cln.legs[1].survival_weight_bps, 0);

        // Case 2: TEE committee offline -> 14-day emergency-void fallback returns 100% principal + accrued coupon
        let mut cln_void = build_and_configure(TEMPLATE_CLN);
        let t_exp = cln_void.expiry_ts_s;
        assert_eq!(
            observe_cln_dcr_event(&mut cln_void, 0, false, 0, t_exp + CLN_DCR_EMERGENCY_VOID_S - 1),
            Err(StructuredError::ObservationNotDue)
        );
        assert_eq!(
            observe_cln_dcr_event(&mut cln_void, 0, false, 0, t_exp + CLN_DCR_EMERGENCY_VOID_S)
                .unwrap(),
            SERIES_STATUS_EMERGENCY_VOID
        );
        assert_eq!(cln_void.settled_payout_per_share_micro, 1_100_000); // 100% + 10% coupon
        assert_ne!(cln_void.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);

        // Case 3: Clean 3-of-5 no-default maturity attestation -> 100% principal + coupon
        let mut cln_ok = build_and_configure(TEMPLATE_CLN);
        let t_exp_ok = cln_ok.expiry_ts_s;
        assert_eq!(
            observe_cln_dcr_event(&mut cln_ok, 4, false, 0, t_exp_ok).unwrap(),
            SERIES_STATUS_MATURED_PAR
        );
        assert_eq!(cln_ok.settled_payout_per_share_micro, 1_100_000);
    }

    #[test]
    fn test_maturity_settlement_proofs_all_14_templates() {
        // 1. PPN: 100% principal floor on -80% crash + capped call spread upside at $250
        let mut ppn_crash = build_and_configure(TEMPLATE_PPN);
        let exp = ppn_crash.expiry_ts_s;
        let p_crash = settle_template_at_maturity(&mut ppn_crash, 30_000_000, SPOT, 0, exp).unwrap();
        assert_eq!(p_crash, PAR_NAV_MICRO); // 100% principal floor!

        let mut ppn_moon = build_and_configure(TEMPLATE_PPN);
        let p_moon = settle_template_at_maturity(&mut ppn_moon, 250_000_000, SPOT, 0, exp).unwrap();
        let mut ppn_cap = build_and_configure(TEMPLATE_PPN);
        let p_cap = settle_template_at_maturity(&mut ppn_cap, 195_000_000, SPOT, 0, exp).unwrap();
        assert_eq!(p_moon, p_cap); // Capped strictly at K_high = $195
        assert!(p_cap > PAR_NAV_MICRO + 130_000); // ~+13.5% capped upside (0.45 * 45/150)

        // 2. Reverse Convertible: above strike vs put-adjusted downside
        let mut rc_ok = build_and_configure(TEMPLATE_REVERSE_CONVERTIBLE);
        let exp_rc = rc_ok.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut rc_ok, 140_000_000, SPOT, 0, exp_rc).unwrap(),
            1_060_000 // par + 6% coupon
        );
        let mut rc_ki = build_and_configure(TEMPLATE_REVERSE_CONVERTIBLE);
        let p_rc_ki =
            settle_template_at_maturity(&mut rc_ki, 108_000_000, SPOT, 0, exp_rc).unwrap();
        assert_eq!(rc_ki.status, SERIES_STATUS_KNOCKED_IN);
        assert_eq!(p_rc_ki, 860_000); // (108/135 = 0.80) + 0.06 coupon = $0.86

        // 3. DCI: Sell-High (Call) AND Buy-Low (Put)
        let mut dci_high = build_and_configure(TEMPLATE_DCI);
        let exp_dci = dci_high.expiry_ts_s;
        // S_T = $200 >= K = $165 -> capped at 165/150 ($1.10) + 4% coupon = $1.14
        assert_eq!(
            settle_template_at_maturity(&mut dci_high, 200_000_000, SPOT, 0, exp_dci).unwrap(),
            1_140_000
        );
        // Buy-Low DCI (K = $130 < $150)
        let (n_dl, legs_dl) =
            build_template_legs(TEMPLATE_DCI, SPOT, 0, 2, 130_000_000, 0, 400, 14, 10_000).unwrap();
        assert_ne!(legs_dl[1].flags & LEG_FLAG_IS_PUT, 0);
        let mut dci_low = StructuredNoteSeries::zeroed();
        dci_low.discriminator = DISC_STRUCTURED_NOTE_SERIES;
        dci_low.leg_count = n_dl;
        dci_low.legs = legs_dl;
        configure_series_for_template(
            &mut dci_low,
            TEMPLATE_DCI,
            T0,
            T0 + 14 * DAY,
            3 * DAY,
            130_000_000,
            0,
            400,
            1,
        )
        .unwrap();
        // S_T = $104 < K = $130 -> converted at 104/130 ($0.80) + 4% coupon = $0.84
        assert_eq!(
            settle_template_at_maturity(&mut dci_low, 104_000_000, SPOT, 0, T0 + 14 * DAY)
                .unwrap(),
            840_000
        );

        // 4. 2x Leveraged Booster Collar: bounded floor at K_floor=$130 & capped upside at K_cap=$180
        let mut b_crash = build_and_configure(TEMPLATE_LEVERAGED_BOOSTER);
        let exp_b = b_crash.expiry_ts_s;
        // S_T = $50 -> floored at $130 => 1 + 2*(130-150)/150 = 1 - 40/150 = 733_334
        let p_b_crash =
            settle_template_at_maturity(&mut b_crash, 50_000_000, SPOT, 0, exp_b).unwrap();
        assert_eq!(p_b_crash, 733_334);
        let mut b_moon = build_and_configure(TEMPLATE_LEVERAGED_BOOSTER);
        // S_T = $300 -> capped at $180 => 1 + 2*(180-150)/150 = 1 + 60/150 = 1_400_000
        assert_eq!(
            settle_template_at_maturity(&mut b_moon, 300_000_000, SPOT, 0, exp_b).unwrap(),
            1_400_000
        );

        // 5. ETN (#9 SOL^2 Equation Perp): quadratic mark-to-market ratio, non-liquidatable
        let mut etn_up = build_and_configure(TEMPLATE_ETN);
        let exp_etn = etn_up.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut etn_up, 300_000_000, SPOT, 0, T0 + 30 * DAY),
            Err(StructuredError::ObservationNotDue)
        );
        assert_eq!(
            settle_template_at_maturity(&mut etn_up, 300_000_000, SPOT, 0, exp_etn).unwrap(),
            4_000_000 // (300/150)^2 = 4.0x
        );
        let mut etn_down = build_and_configure(TEMPLATE_ETN);
        assert_eq!(
            settle_template_at_maturity(&mut etn_down, 75_000_000, SPOT, 0, exp_etn).unwrap(),
            250_000 // (75/150)^2 = 0.25x (non-liquidatable!)
        );

        // 6. Range Accrual: 0/2 -> 100% floor, 1/2 -> +5%, 2/2 -> +10%
        let mut ra0 = build_and_configure(TEMPLATE_RANGE_ACCRUAL);
        let exp_ra = ra0.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut ra0, 210_000_000, SPOT, 0, exp_ra).unwrap(),
            1_000_000
        );
        let mut ra1 = build_and_configure(TEMPLATE_RANGE_ACCRUAL);
        assert_eq!(
            settle_template_at_maturity(&mut ra1, 155_000_000, SPOT, 1, exp_ra).unwrap(),
            1_050_000
        );
        let mut ra2 = build_and_configure(TEMPLATE_RANGE_ACCRUAL);
        assert_eq!(
            settle_template_at_maturity(&mut ra2, 155_000_000, SPOT, 2, exp_ra).unwrap(),
            1_100_000
        );

        // 7. Fixed-Yield & Direct Basis Trade: spot-invariant par + fixed/basis accrual
        let mut fy = build_and_configure(TEMPLATE_FIXED_YIELD);
        let exp_fy = fy.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut fy, 60_000_000, SPOT, 0, exp_fy).unwrap(),
            1_080_000
        );
        let mut bt = build_and_configure(TEMPLATE_BASIS_TRADE);
        let exp_bt = bt.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut bt, 60_000_000, SPOT, 0, exp_bt).unwrap(),
            1_030_000
        );

        // 8. Delta-Neutral Yield: full coupon inside [125, 175], strictly bounded wing loss outside
        let mut dny_in = build_and_configure(TEMPLATE_DELTA_NEUTRAL_YIELD);
        let exp_dny = dny_in.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut dny_in, 155_000_000, SPOT, 0, exp_dny).unwrap(),
            1_050_000
        );
        let mut dny_tail_a = build_and_configure(TEMPLATE_DELTA_NEUTRAL_YIELD);
        let p_tail_a =
            settle_template_at_maturity(&mut dny_tail_a, 200_000_000, SPOT, 0, exp_dny).unwrap();
        let mut dny_tail_b = build_and_configure(TEMPLATE_DELTA_NEUTRAL_YIELD);
        let p_tail_b =
            settle_template_at_maturity(&mut dny_tail_b, 500_000_000, SPOT, 0, exp_dny).unwrap();
        assert_eq!(p_tail_a, p_tail_b); // Bounded upper wing loss!
        assert!(p_tail_a > 900_000 && p_tail_a < 1_050_000);
    }

    #[test]
    fn test_stage1_audit_p0_p1_p2_core_hardening() {
        // 1. `[P0-4/P0-7]` Checked `u128 -> u64` overflow rejection
        assert_eq!(
            compute_etn_mtm_nav_micro(SPOT, 300_000_000, true).unwrap(),
            4_000_000
        );
        assert_eq!(
            compute_etn_mtm_nav_micro(SPOT, 300_000_000, false).unwrap(),
            2_000_000
        );
        assert_eq!(
            compute_etn_mtm_nav_micro(1, u64::MAX, true),
            Err(StructuredError::MathOverflow)
        );
        let mut etn_ovf = build_and_configure(TEMPLATE_ETN);
        let exp_etn = etn_ovf.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut etn_ovf, u64::MAX, 1, 0, exp_etn),
            Err(StructuredError::MathOverflow)
        );
        let mut redeem_ovf = build_and_configure(TEMPLATE_SOL_COVERED_CALL);
        redeem_ovf.total_shares_minted = u64::MAX;
        redeem_ovf.nav_per_share_micro = 2_000_000; // 2x PAR -> u64::MAX * 2 overflows u64
        assert_eq!(
            compute_and_apply_redemption(&mut redeem_ovf, None, u64::MAX, false, T0 + DAY),
            Err(StructuredError::MathOverflow)
        );
        let mut mb_ovf = build_and_configure(TEMPLATE_MBASIS_SOL);
        mb_ovf.total_principal_usdc_micro = u64::MAX;
        mb_ovf.total_shares_minted = u64::MAX;
        assert_eq!(
            step_mbasis_funding_check(&mut mb_ovf, i64::MAX, 0, 0, 0, T0 + MBASIS_FUNDING_CHECK_INTERVAL_S),
            Err(StructuredError::MathOverflow)
        );

        // 2. `[P0-2]` TEMPLATE_CLN rejected directly inside `settle_template_at_maturity`
        let mut cln_settle = build_and_configure(TEMPLATE_CLN);
        let exp_cln = cln_settle.expiry_ts_s;
        assert_eq!(
            settle_template_at_maturity(&mut cln_settle, SPOT, SPOT, 0, exp_cln),
            Err(StructuredError::InvalidTemplateConfig)
        );

        // 3. `[P0-4/P2-4]` Fixed series expiry bypass removed in configure & settle
        let mut bad_fixed = StructuredNoteSeries::zeroed();
        assert_eq!(
            configure_series_for_template(
                &mut bad_fixed,
                TEMPLATE_SOL_COVERED_CALL,
                T0,
                T0, // expiry <= now rejected
                DAY,
                170_000_000,
                0,
                0,
                1,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            configure_series_for_template(
                &mut bad_fixed,
                TEMPLATE_SOL_COVERED_CALL,
                T0,
                0, // expiry == 0 rejected for fixed series
                DAY,
                170_000_000,
                0,
                0,
                1,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        let mut zero_exp_fixed = build_and_configure(TEMPLATE_SOL_COVERED_CALL);
        zero_exp_fixed.expiry_ts_s = 0;
        assert_eq!(
            settle_template_at_maturity(&mut zero_exp_fixed, SPOT, SPOT, 0, T0 + 999 * DAY),
            Err(StructuredError::ObservationNotDue)
        );

        // 4. `[P2-6]` TEMPLATE_SOL_AUTOCALLABLE clamps `obs_count = 2`
        let mut ac_clamp = StructuredNoteSeries::zeroed();
        configure_series_for_template(
            &mut ac_clamp,
            TEMPLATE_SOL_AUTOCALLABLE,
            T0,
            T0 + 90 * DAY,
            7 * DAY,
            160_000_000,
            115_000_000,
            750,
            12,
        )
        .unwrap();
        assert_eq!(ac_clamp.obs_count, 2);

        // 5. `[P2-6]` TEMPLATE_CLN bounds (`>= 10_000` rejected) & genuine 0% recovery supported
        assert_eq!(
            build_template_legs(TEMPLATE_CLN, SPOT, 0, 2, 10_000, 2_000, 1_000, 90, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            build_template_legs(TEMPLATE_CLN, SPOT, 0, 2, 350, 12_500, 1_000, 90, 10_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        let mut cln_cfg = StructuredNoteSeries::zeroed();
        assert_eq!(
            configure_series_for_template(
                &mut cln_cfg,
                TEMPLATE_CLN,
                T0,
                T0 + 90 * DAY,
                7 * DAY,
                10_000,
                2_000,
                1_000,
                1,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            configure_series_for_template(
                &mut cln_cfg,
                TEMPLATE_CLN,
                T0,
                T0 + 90 * DAY,
                7 * DAY,
                350,
                10_000,
                1_000,
                1,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        let (n_cln0, legs_cln0) =
            build_template_legs(TEMPLATE_CLN, SPOT, 0, 2, 350, 0, 1_000, 90, 10_000).unwrap();
        assert_eq!(n_cln0, 2);
        assert_eq!(unpack_cln_credit_params(legs_cln0[1].strike_micro), (350, 0));

        // 6. `[P2-3]` `observe_cln_dcr_event` rejects `tee_quorum_sigs = 6` (> committee size 5)
        let mut cln_q6 = build_and_configure(TEMPLATE_CLN);
        let exp_q6 = cln_q6.expiry_ts_s;
        assert_eq!(
            observe_cln_dcr_event(&mut cln_q6, 6, true, 2_000, T0 + 10 * DAY),
            Err(StructuredError::QuorumNotMet)
        );
        assert_eq!(
            observe_cln_dcr_event(&mut cln_q6, 6, false, 0, exp_q6 + CLN_DCR_EMERGENCY_VOID_S + 1),
            Err(StructuredError::QuorumNotMet)
        );

        // 7. `[P2-1]` Shark-Fin non-breach pre-expiry anomaly does NOT poison `obs_defer_start_ts_s`
        let mut sf_poison = build_and_configure(TEMPLATE_SHARK_FIN);
        let t_probe = T0 + 5 * DAY;
        assert_eq!(
            observe_shark_fin_knock_out(&mut sf_poison, 160_000_000, 160_000_000, true, t_probe)
                .unwrap(),
            SERIES_STATUS_ACTIVE
        );
        assert_eq!(sf_poison.obs_defer_start_ts_s, 0);
        // Later genuine anomalous breach must still defer for full 1,800s (not immediately KO!)
        let t_breach = t_probe + 3_600;
        assert_eq!(
            observe_shark_fin_knock_out(&mut sf_poison, 190_000_000, 190_000_000, true, t_breach)
                .unwrap(),
            SERIES_STATUS_ACTIVE
        );
        assert_eq!(sf_poison.obs_defer_start_ts_s, t_breach);

        // 8. `[P1-6]` Active CLN redemption blocked; post-settlement redemption allowed
        let mut cln_lock = build_and_configure(TEMPLATE_CLN);
        let mut cln_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut cln_lock,
            &mut cln_rec,
            10_000_000_000,
            10_000_000_000,
            5_000_000,
            1_000_000,
            0,
            T0,
        )
        .unwrap();
        assert_eq!(
            compute_and_apply_redemption(&mut cln_lock, Some(&mut cln_rec), 1_000_000_000, true, T0 + DAY),
            Err(StructuredError::SeriesNotActive)
        );
        assert_eq!(
            observe_cln_dcr_event(&mut cln_lock, 3, true, 2_000, T0 + 2 * DAY).unwrap(),
            SERIES_STATUS_CREDIT_DEFAULT
        );
        let cln_post = compute_and_apply_redemption(
            &mut cln_lock,
            Some(&mut cln_rec),
            10_000_000_000,
            false,
            T0 + 2 * DAY,
        )
        .unwrap();
        assert_eq!(cln_post.net_payout_micro, 2_000_000_000); // 20% recovery, zero exit fee/recapture

        // 9. `[P1-6 / T1-E]` Open-ended vault recaptures unvested discount inside cliff window
        let mut mb_vest = build_and_configure(TEMPLATE_MBASIS_SOL); // cliff_vest = 7 * DAY
        let mut mb_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut mb_vest,
            &mut mb_rec,
            10_000_000_000,
            10_000_000_000,
            5_000_000,
            2_000_000,
            0,
            T0,
        )
        .unwrap();
        request_exit_notice(&mb_vest, &mut mb_rec, 5_000_000_000, T0).unwrap();
        // Redeem 50% at 72h (notice matured -> 0 exit fee, but < 7d cliff -> 50% discount recaptured!)
        let mb_out = compute_and_apply_redemption(
            &mut mb_vest,
            Some(&mut mb_rec),
            5_000_000_000,
            false,
            T0 + MBASIS_NOTICE_PERIOD_S,
        )
        .unwrap();
        assert_eq!(mb_out.exit_fee_micro, 0);
        assert_eq!(mb_out.discount_recaptured_micro, 1_000_000);
        assert_eq!(mb_vest.unvested_discount_pool_micro, 1_000_000);

        // 10. `[P1-6]` Fixed-series active early exit fee applies even AFTER cliff_vest_end_ts_s
        let mut cc_post_cliff = build_and_configure(TEMPLATE_SOL_COVERED_CALL); // cliff = 7d, exp = 30d
        let mut cc_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut cc_post_cliff,
            &mut cc_rec,
            10_000_000_000,
            10_000_000_000,
            5_000_000,
            2_000_000,
            0,
            T0,
        )
        .unwrap();
        let cc_out = compute_and_apply_redemption(
            &mut cc_post_cliff,
            Some(&mut cc_rec),
            10_000_000_000,
            false,
            T0 + 10 * DAY, // > 7d cliff vest, still ACTIVE before 30d expiry
        )
        .unwrap();
        assert_eq!(cc_out.discount_recaptured_micro, 0);
        assert_eq!(cc_out.exit_fee_micro, 5_000_000); // 5 bps of $10,000 = $5.00
    }

    #[test]
    fn test_stage1_round2_mtm_bounds_expiry_lock_secondary_spl_and_autocall_missed_q1() {
        // 1. `[R2-P0-2 / R2-P0-4]` Fixed-series MTM bounds:
        //    - Day-0 launch at ref spot => exact ($1.00, $1.00)
        //    - Underwater spot => conservative_exit < $1.00 (no free par-put!)
        //    - In-the-money / pre-maturity => fair_mint > $1.00 (no late dilution!)
        let ac = build_and_configure(TEMPLATE_SOL_AUTOCALLABLE); // S0=150, K=160, KI=115, 7.5% coupon, 90d
        assert_eq!(
            compute_fixed_series_mtm_bounds_micro(&ac, SPOT, SPOT, T0).unwrap(),
            (PAR_NAV_MICRO, PAR_NAV_MICRO)
        );
        let (ac_exit_down, ac_mint_down) =
            compute_fixed_series_mtm_bounds_micro(&ac, 105_000_000, SPOT, T0 + 30 * DAY).unwrap();
        assert_eq!(ac_exit_down, 700_000); // 105/150 = $0.70 (blocks $1.00 par put!)
        assert_eq!(ac_mint_down, PAR_NAV_MICRO);
        let (ac_exit_up, ac_mint_up) =
            compute_fixed_series_mtm_bounds_micro(&ac, 170_000_000, SPOT, T0 + 30 * DAY).unwrap();
        assert_eq!(ac_exit_up, PAR_NAV_MICRO);
        assert_eq!(ac_mint_up, 1_075_000); // $1.00 + 7.5% Q1 autocall coupon

        let cc = build_and_configure(TEMPLATE_SOL_COVERED_CALL); // S0=150, K=170, 30d
        let (cc_exit_crash, _) =
            compute_fixed_series_mtm_bounds_micro(&cc, 75_000_000, SPOT, T0 + 10 * DAY).unwrap();
        assert_eq!(cc_exit_crash, 500_000); // -50% crash => $0.50 conservative exit
        let (_, cc_mint_rally) =
            compute_fixed_series_mtm_bounds_micro(&cc, 180_000_000, SPOT, T0 + 10 * DAY).unwrap();
        assert_eq!(cc_mint_rally, 1_133_333); // capped at 170/150 = $1.133333

        let fy = build_and_configure(TEMPLATE_FIXED_YIELD); // 8% coupon, 90d
        assert_eq!(
            compute_fixed_series_mtm_bounds_micro(&fy, SPOT, SPOT, T0).unwrap(),
            (PAR_NAV_MICRO, PAR_NAV_MICRO)
        );
        let (fy_exit_late, fy_mint_late) =
            compute_fixed_series_mtm_bounds_micro(&fy, SPOT, SPOT, fy.expiry_ts_s - 1).unwrap();
        assert_eq!(fy_exit_late, PAR_NAV_MICRO);
        assert_eq!(fy_mint_late, 1_080_000); // 1s before maturity pays full 8% accrued coupon!

        let ppn = build_and_configure(TEMPLATE_PPN); // K_lo=150, K_hi=195, 45% participation
        let (ppn_exit_crash, ppn_mint_moon) =
            compute_fixed_series_mtm_bounds_micro(&ppn, 220_000_000, SPOT, T0 + 45 * DAY).unwrap();
        assert_eq!(ppn_exit_crash, PAR_NAV_MICRO);
        assert!(ppn_mint_moon > PAR_NAV_MICRO + 130_000);

        let dny = build_and_configure(TEMPLATE_DELTA_NEUTRAL_YIELD);
        let (dny_exit_breach, _) =
            compute_fixed_series_mtm_bounds_micro(&dny, 250_000_000, SPOT, T0 + 10 * DAY).unwrap();
        assert!(dny_exit_breach < PAR_NAV_MICRO);

        // 2. `[R2-P0-4]` Active redemption rejected at/after expiry & Autocallable next_obs_ts_s
        let mut ac_exp = build_and_configure(TEMPLATE_SOL_AUTOCALLABLE);
        let mut ac_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut ac_exp,
            &mut ac_rec,
            10_000_000_000,
            10_000_000_000,
            1_000_000,
            0,
            0,
            T0,
        )
        .unwrap();
        let ac_next_obs = ac_exp.next_obs_ts_s;
        assert_eq!(
            compute_and_apply_redemption(
                &mut ac_exp,
                Some(&mut ac_rec),
                1_000_000_000,
                false,
                ac_next_obs,
            ),
            Err(StructuredError::SeriesNotActive)
        );
        let mut cc_exp = build_and_configure(TEMPLATE_SOL_COVERED_CALL);
        let mut cc_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut cc_exp,
            &mut cc_rec,
            10_000_000_000,
            10_000_000_000,
            1_000_000,
            0,
            0,
            T0,
        )
        .unwrap();
        let cc_expiry = cc_exp.expiry_ts_s;
        assert_eq!(
            compute_and_apply_redemption(
                &mut cc_exp,
                Some(&mut cc_rec),
                1_000_000_000,
                false,
                cc_expiry,
            ),
            Err(StructuredError::SeriesNotActive)
        );

        // 3. `[R2-P1-2 / R2-P2-2]` Secondary SPL balance redemption without receipt lockout,
        //    while strictly preserving pledged-margin share floor
        let mut sec_s = build_and_configure(TEMPLATE_BASIS_TRADE);
        let mut alice_rec = NoteReceiptAccount::zeroed();
        record_mint_accounting(
            &mut sec_s,
            &mut alice_rec,
            100_000_000,
            100_000_000,
            100_000,
            0,
            0,
            T0,
        )
        .unwrap();
        // Bob also minted 50 shares and transferred SPL tokens to Alice (Alice now holds 150 SPL).
        sec_s.total_shares_minted = 150_000_000;
        sec_s.total_principal_usdc_micro = 150_000_000;
        alice_rec.shares_pledged_margin = 60_000_000;
        // Redeeming 91 shares out of 150 SPL leaves 59 < 60 pledged -> MUST fail!
        assert_eq!(
            compute_and_apply_redemption_with_spl_bal(
                &mut sec_s,
                Some(&mut alice_rec),
                91_000_000,
                150_000_000,
                false,
                T0 + 10 * DAY,
            ),
            Err(StructuredError::SharesStillPledged)
        );
        // Redeeming 90 shares out of 150 SPL leaves 60 == 60 pledged -> MUST succeed!
        let r_unpledged = compute_and_apply_redemption_with_spl_bal(
            &mut sec_s,
            Some(&mut alice_rec),
            90_000_000,
            150_000_000,
            false,
            T0 + 10 * DAY,
        )
        .unwrap();
        assert!(r_unpledged.net_payout_micro > 0);
        // Unpledge remaining 60 shares -> Alice can redeem all 60 even though shares_active == 10!
        alice_rec.shares_pledged_margin = 0;
        let r_rest = compute_and_apply_redemption_with_spl_bal(
            &mut sec_s,
            Some(&mut alice_rec),
            60_000_000,
            60_000_000,
            false,
            T0 + 10 * DAY,
        )
        .unwrap();
        assert!(r_rest.net_payout_micro > 0);
        assert_eq!(alice_rec.shares_active, 0);
        assert_eq!(sec_s.total_shares_minted, 0);

        // 4. `[R2-P1-3 / R2-P2-1]` Autocallable missed-Q1 forces final maturity at expiry,
        //    zero strike guard, and barrier_ki >= strike rejection
        assert_eq!(
            build_template_legs(
                TEMPLATE_SOL_AUTOCALLABLE,
                SPOT,
                1,
                2,
                160_000_000,
                160_000_000,
                750,
                90,
                7_500,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        let mut ac_zero_k = build_and_configure(TEMPLATE_SOL_AUTOCALLABLE);
        ac_zero_k.strike_price_micro = 0;
        let ac_zero_next_obs = ac_zero_k.next_obs_ts_s;
        assert_eq!(
            observe_autocall_step(
                &mut ac_zero_k,
                SPOT,
                SPOT,
                SPOT,
                false,
                ac_zero_next_obs,
            ),
            Err(StructuredError::InvalidTemplateConfig)
        );
        let mut ac_missed_q1 = build_and_configure(TEMPLATE_SOL_AUTOCALLABLE);
        assert_eq!(ac_missed_q1.obs_index, 0);
        let ac_missed_expiry = ac_missed_q1.expiry_ts_s;
        let st_final = observe_autocall_step(
            &mut ac_missed_q1,
            100_000_000, // below KI $115 at maturity with missed Q1
            100_000_000,
            SPOT,
            false,
            ac_missed_expiry,
        )
        .unwrap();
        assert_eq!(st_final, SERIES_STATUS_KNOCKED_IN);
        assert_eq!(ac_missed_q1.settled_payout_per_share_micro, 666_666);
    }

    #[test]
    fn test_stage1_round3_reverse_convertible_ki_fair_mint_and_1day_q1_tau() {
        // 1. `[R3-P1-2]` Reverse Convertible with KI barrier (`barrier_ki < spot < strike`):
        //    put is NOT yet assigned so `fair_mint` must include full accrued coupon on par,
        //    while `conservative_exit` remains discounted to `down`!
        let mut rc_ki = StructuredNoteSeries::zeroed();
        let (n_rc, legs_rc) = build_template_legs(
            TEMPLATE_REVERSE_CONVERTIBLE,
            SPOT,
            0,
            2,
            140_000_000, // strike = $140
            110_000_000, // KI barrier = $110
            1_000,       // 10% coupon
            30,
            10_000,
        )
        .unwrap();
        rc_ki.leg_count = n_rc;
        rc_ki.legs = legs_rc;
        configure_series_for_template(
            &mut rc_ki,
            TEMPLATE_REVERSE_CONVERTIBLE,
            T0,
            T0 + 30 * DAY,
            7 * DAY,
            140_000_000,
            110_000_000,
            1_000,
            1,
        )
        .unwrap();

        // Mid-tenor (15/30d => 5% accrued = 50_000 micro) at spot = $126 ($110 < $126 < $140):
        // down = 126/140 = $0.90 (900_000); not knocked in => fair_mint = $1.05 (1_050_000)!
        let t_mid = T0 + 15 * DAY;
        let (exit_unassigned, mint_unassigned) =
            compute_fixed_series_mtm_bounds_micro(&rc_ki, 126_000_000, SPOT, t_mid).unwrap();
        assert_eq!(exit_unassigned, 900_000);
        assert_eq!(mint_unassigned, 1_050_000);

        // Spot at/below KI barrier ($105 <= $110) => put assigned => fair_mint = max(down + 50k, par)
        let (exit_ki_spot, mint_ki_spot) =
            compute_fixed_series_mtm_bounds_micro(&rc_ki, 105_000_000, SPOT, t_mid).unwrap();
        assert_eq!(exit_ki_spot, 750_000); // 105/140
        assert_eq!(mint_ki_spot, PAR_NAV_MICRO);

        // Once `knock_in_triggered != 0`, even $126 treats put as assigned:
        rc_ki.knock_in_triggered = 1;
        let (exit_ki_flag, mint_ki_flag) =
            compute_fixed_series_mtm_bounds_micro(&rc_ki, 126_000_000, SPOT, t_mid).unwrap();
        assert_eq!(exit_ki_flag, 900_000);
        assert_eq!(mint_ki_flag, PAR_NAV_MICRO); // 900_000 + 50_000 < 1_000_000 => clamped to par

        // Without KI barrier (`barrier_ki_micro == 0`), put is always assigned below strike:
        rc_ki.barrier_ki_micro = 0;
        rc_ki.knock_in_triggered = 0;
        let (exit_no_ki, mint_no_ki) =
            compute_fixed_series_mtm_bounds_micro(&rc_ki, 126_000_000, SPOT, t_mid).unwrap();
        assert_eq!(exit_no_ki, 900_000);
        assert_eq!(mint_no_ki, PAR_NAV_MICRO);

        // 2. `[R3-P1-3]` 1-day (`tenor_days == 1`) Autocallable & Range Accrual preserve half-day Q1 tau (5_000 < 10_000)
        let (n_ac1, legs_ac1) = build_template_legs(
            TEMPLATE_SOL_AUTOCALLABLE,
            SPOT,
            1,
            2,
            160_000_000,
            115_000_000,
            750,
            1,
            7_500,
        )
        .unwrap();
        assert_eq!(n_ac1, 5);
        assert_eq!(legs_ac1[3].tau_days_e4, 5_000);
        assert_eq!(legs_ac1[4].tau_days_e4, 10_000);

        let (n_ra1, legs_ra1) = build_template_legs(
            TEMPLATE_RANGE_ACCRUAL,
            SPOT,
            0,
            2,
            175_000_000,
            130_000_000,
            1_000,
            1,
            10_000,
        )
        .unwrap();
        assert_eq!(n_ra1, 5);
        assert_eq!(legs_ra1[1].tau_days_e4, 5_000);
        assert_eq!(legs_ra1[2].tau_days_e4, 5_000);
        assert_eq!(legs_ra1[3].tau_days_e4, 10_000);
    }
}
