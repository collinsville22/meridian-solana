//! `#![no_std]` Q64.64 Intent-Aware OP-AMM pricing engine:
//! - Precomputed Zero-BS Conservative Shock Matrix
//! - Pool-Short Gamma Pin-Risk (`user_gamma > 0`) & `< 30m` Near-Expiry Digital Cliff Freeze
//! - Bottom-Up Single-Bit-Removal Dominance DP (`0` BS calls inside DP!)
//! - Bilateral Ed25519 Maker RFQ comparison (`min(MakerRFQ, OP-AMM)`)

use meridian_math::{
    bps_to_q64, div_q64_floor, div_u256_by_u128, eval_barrier_di_put_dimless_q64,
    eval_bs_svi_dimless_q64, exp_signed_fast_q64, mul_q64_nearest, mul_u128_wide,
    sqrt_and_rsqrt_q64_fast, DimlessGreeksQ64, SviParamsQ64, ONE_Q64,
};

use crate::error::{StructuredError, StructuredResult};
use crate::state::{
    OpAmmPoolState, StructuredLegDesc, StructuredNoteSeries, EXEC_SOURCE_MAKER_RFQ,
    EXEC_SOURCE_OP_AMM, LEG_FLAG_EXTINGUISHED, LEG_FLAG_IS_ABOVE_DIG, LEG_FLAG_IS_BARRIER_DI,
    LEG_FLAG_IS_DCR_CREDIT, LEG_FLAG_IS_EQUATION_OR_FUND_SWAP, LEG_FLAG_IS_KNOCK_OUT,
    LEG_FLAG_IS_PUT, LEG_KIND_DIGITAL_SIMPLEX, LEG_KIND_FIXED_YIELD, LEG_KIND_OPTION,
    LEG_KIND_PERP, LEG_KIND_SPOT, MAX_STRUCTURED_LEGS, SERIES_TYPE_FIXED,
    TEMPLATE_RANGE_ACCRUAL, TEMPLATE_SOL_AUTOCALLABLE,
};
use crate::templates::{
    unpack_cln_credit_params, ETN_DEFAULT_EQUATION_MARKET_ID, FIXED_YIELD_FUND_SWAP_MARKET_ID,
};
use crate::{
    div_u128_floor, div_u128_to_q64, mul_div_i128_trunc, mul_div_u128_floor, signed_bps_to_q64,
};

/// 365 days in `1e-4` day units (`tau_days_e4`).
const DAYS_PER_YEAR_E4: u128 = 3_650_000;
/// 1 micro-USDC unit scale (`$1.00 = 1_000_000`).
const MICRO_SCALE: u128 = 1_000_000;
/// Maximum DP bitmask states (`2^6 = 64`).
pub const MAX_DP_STATES: usize = 1 << MAX_STRUCTURED_LEGS;
/// Maximum precomputed shock nodes (`5 base + 2*6 near-strike + 2 KO barrier + 1 credit = 20`).
pub const MAX_SHOCK_NODES: usize = 5 + 2 * MAX_STRUCTURED_LEGS + 2 + 1;

/// 5-axis signed portfolio risk vector in USD `Q64.64`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct RiskVectorQ64 {
    pub delta_usd_q64: i128,
    pub gamma_usd_q64: i128,
    pub vega_usd_q64: i128,
    pub funding_usd_q64: i128,
    pub jump_usd_q64: i128,
}

impl RiskVectorQ64 {
    #[inline]
    pub fn add_scaled(self, rhs: Self, sign: i128) -> Self {
        Self {
            delta_usd_q64: self
                .delta_usd_q64
                .saturating_add(rhs.delta_usd_q64.saturating_mul(sign)),
            gamma_usd_q64: self
                .gamma_usd_q64
                .saturating_add(rhs.gamma_usd_q64.saturating_mul(sign)),
            vega_usd_q64: self
                .vega_usd_q64
                .saturating_add(rhs.vega_usd_q64.saturating_mul(sign)),
            funding_usd_q64: self
                .funding_usd_q64
                .saturating_add(rhs.funding_usd_q64.saturating_mul(sign)),
            jump_usd_q64: self
                .jump_usd_q64
                .saturating_add(rhs.jump_usd_q64.saturating_mul(sign)),
        }
    }

    #[inline]
    pub fn accumulate(&mut self, rhs: Self) {
        self.delta_usd_q64 = self.delta_usd_q64.saturating_add(rhs.delta_usd_q64);
        self.gamma_usd_q64 = self.gamma_usd_q64.saturating_add(rhs.gamma_usd_q64);
        self.vega_usd_q64 = self.vega_usd_q64.saturating_add(rhs.vega_usd_q64);
        self.funding_usd_q64 = self.funding_usd_q64.saturating_add(rhs.funding_usd_q64);
        self.jump_usd_q64 = self.jump_usd_q64.saturating_add(rhs.jump_usd_q64);
    }
}

/// Pre-evaluated risk and mid-price profile for a single leg (`0` BS calls after creation).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct EvaluatedLegRisk {
    pub leg_kind: u8,
    pub flags: u8,
    pub tau_days_e4: u32,
    pub base_spread_bps: u16,
    pub adv_sel_bps: u16,
    pub ext_hedge_floor_bps: u16,
    pub strike_q64: i128,
    pub qty_q64: i128,
    pub notional_usd_q64: i128,
    pub mid_usd_q64: i128,
    pub risk: RiskVectorQ64,
    pub digital_price_q64: i128,
    pub digital_phi_z_q64: i128,
    pub rate_duration_shock_usd_q64: i128,
    pub credit_lgd_usd_q64: i128,
    pub ko_barrier_q64: i128,
}

/// Precomputed Zero-BS conservative shock matrix (`[leg][node]`) in USD `Q64.64`.
#[derive(Copy, Clone, Debug)]
pub struct ShockTableQ64 {
    pub node_count: usize,
    pub spot_nodes_q64: [i128; MAX_SHOCK_NODES],
    pub ds_rel_q64: [i128; MAX_SHOCK_NODES],
    pub is_credit_default: [u8; MAX_SHOCK_NODES],
    pub shock_pnl_q64: [[i128; MAX_SHOCK_NODES]; MAX_STRUCTURED_LEGS],
}

impl ShockTableQ64 {
    pub const ZERO: Self = Self {
        node_count: 0,
        spot_nodes_q64: [0; MAX_SHOCK_NODES],
        ds_rel_q64: [0; MAX_SHOCK_NODES],
        is_credit_default: [0; MAX_SHOCK_NODES],
        shock_pnl_q64: [[0; MAX_SHOCK_NODES]; MAX_STRUCTURED_LEGS],
    };
}

impl Default for ShockTableQ64 {
    fn default() -> Self {
        Self::ZERO
    }
}

/// Output of the Intent-Aware OP-AMM Bottom-Up DP pricer.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct OpAmmQuoteResult {
    pub final_spread_micro: u64,
    pub raw_spread_micro: u64,
    pub leg_by_leg_spread_micro: u64,
    pub discount_saved_micro: u64,
    pub total_notional_micro: u64,
    pub pin_risk_micro: u64,
    pub cliff_risk_micro: u64,
    pub tail_risk_micro: u64,
    pub net_risk_delta: RiskVectorQ64,
    pub dp_states: [i128; MAX_DP_STATES],
    pub dp_state_count: usize,
}

impl Default for OpAmmQuoteResult {
    fn default() -> Self {
        Self {
            final_spread_micro: 0,
            raw_spread_micro: 0,
            leg_by_leg_spread_micro: 0,
            discount_saved_micro: 0,
            total_notional_micro: 0,
            pin_risk_micro: 0,
            cliff_risk_micro: 0,
            tail_risk_micro: 0,
            net_risk_delta: RiskVectorQ64::default(),
            dp_states: [0; MAX_DP_STATES],
            dp_state_count: 0,
        }
    }
}

#[inline]
fn usd_q64_to_micro_ceil(x_q64: i128) -> u64 {
    if x_q64 <= 0 {
        return 0;
    }
    let (lo, hi) = mul_u128_wide(x_q64 as u128, MICRO_SCALE);
    let q = (lo >> 64) | (hi << 64);
    let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
    let rounded = if rem != 0 { q.saturating_add(1) } else { q };
    if rounded > (u64::MAX as u128) {
        u64::MAX
    } else {
        rounded as u64
    }
}

#[inline]
pub fn micro_to_usd_q64(micro: u64) -> i128 {
    div_u128_to_q64(micro as u128, MICRO_SCALE)
}

#[inline]
pub fn extract_svi_params(pool: &OpAmmPoolState) -> SviParamsQ64 {
    SviParamsQ64 {
        a: pool.svi_a_q64.to_i128(),
        b: pool.svi_b_q64.to_i128(),
        rho: pool.svi_rho_q64.to_i128(),
        m: pool.svi_m_q64.to_i128(),
        sigma: pool.svi_sigma_q64.to_i128(),
    }
}

/// Evaluate a single `StructuredLegDesc` for `shares_e6` shares at `spot_micro`, calling
/// `meridian_math::options` AT MOST ONCE for Option/Digital legs.
#[inline(never)]
pub fn evaluate_single_leg(
    leg: &StructuredLegDesc,
    shares_e6: u64,
    spot_micro: u64,
    barrier_ki_micro: u64,
    pool: &OpAmmPoolState,
) -> StructuredResult<EvaluatedLegRisk> {
    if spot_micro == 0 {
        return Err(StructuredError::InvalidOracleAttestation);
    }

    let extinguished = (leg.flags & LEG_FLAG_EXTINGUISHED) != 0 || leg.survival_weight_bps == 0;
    let mut out = EvaluatedLegRisk {
        leg_kind: leg.leg_kind,
        flags: leg.flags,
        tau_days_e4: leg.tau_days_e4,
        base_spread_bps: leg.base_spread_bps,
        adv_sel_bps: leg.adv_sel_bps,
        ext_hedge_floor_bps: leg.ext_hedge_floor_bps,
        strike_q64: micro_to_usd_q64(leg.strike_micro),
        ..EvaluatedLegRisk::default()
    };

    if extinguished || shares_e6 == 0 || leg.qty_per_share_e6 == 0 {
        return Ok(out);
    }

    let qty_per_share_q64 = mul_div_i128_trunc(leg.qty_per_share_e6 as i128, ONE_Q64, 1_000_000);
    let raw_qty_q64 = mul_div_i128_trunc(qty_per_share_q64, shares_e6 as i128, 1_000_000);
    let surv_q64 = bps_to_q64(leg.survival_weight_bps);
    let eff_qty_q64 = mul_q64_nearest(raw_qty_q64, surv_q64);
    out.qty_q64 = eff_qty_q64;

    let s0_q64 = micro_to_usd_q64(spot_micro);
    let r_q64 = pool.rf_rate_q64.to_i128();
    let q_q64 = pool.q_yield_q64.to_i128();
    let svi = extract_svi_params(pool);

    match leg.leg_kind {
        LEG_KIND_SPOT => {
            let notional = mul_q64_nearest(eff_qty_q64.abs(), s0_q64);
            let val = mul_q64_nearest(eff_qty_q64, s0_q64);
            out.notional_usd_q64 = notional;
            out.mid_usd_q64 = val;
            out.risk.delta_usd_q64 = val;
        }
        LEG_KIND_PERP => {
            let notional = mul_q64_nearest(eff_qty_q64.abs(), s0_q64);
            if (leg.flags & LEG_FLAG_IS_EQUATION_OR_FUND_SWAP) != 0 {
                let tau_yr_q64 = div_u128_to_q64(leg.tau_days_e4 as u128, DAYS_PER_YEAR_E4);
                if leg.strike_micro == 0 || leg.market_id == FIXED_YIELD_FUND_SWAP_MARKET_ID {
                    // #8 SOL-FUND-SWAP Fixed-Rate Receiver:
                    // Zero spot delta, 85% funding hedge efficacy (leaving honest 15% basis
                    // leakage against a -100% short perp), plus +/-40% APR * tau_yr * 15%
                    // rate-duration stress.
                    let signed_notional = mul_q64_nearest(eff_qty_q64, s0_q64);
                    out.notional_usd_q64 = notional;
                    out.mid_usd_q64 = 0;
                    out.risk.delta_usd_q64 = 0;
                    out.risk.funding_usd_q64 =
                        mul_q64_nearest(signed_notional, bps_to_q64(8_500));
                    let rate_shift_leakage =
                        mul_q64_nearest(bps_to_q64(4_000), bps_to_q64(1_500));
                    out.rate_duration_shock_usd_q64 =
                        mul_q64_nearest(notional, mul_q64_nearest(rate_shift_leakage, tau_yr_q64));
                } else {
                    // Equation Perp (#9 SOL^2 or #10 Ratio/Vol Perp) inside ETN wrapper.
                    let delta = mul_q64_nearest(eff_qty_q64, s0_q64);
                    out.notional_usd_q64 = notional;
                    out.mid_usd_q64 = 0;
                    if leg.market_id == ETN_DEFAULT_EQUATION_MARKET_ID {
                        // Quadratic SOL^2 perp: 2x local delta sensitivity + positive convexity.
                        out.risk.delta_usd_q64 = delta.saturating_mul(2);
                        out.risk.gamma_usd_q64 = delta.saturating_mul(2);
                    } else {
                        out.risk.delta_usd_q64 = delta;
                    }
                    out.risk.funding_usd_q64 = delta;
                    out.rate_duration_shock_usd_q64 =
                        mul_q64_nearest(notional, mul_q64_nearest(bps_to_q64(225), tau_yr_q64));
                }
            } else {
                let delta = mul_q64_nearest(eff_qty_q64, s0_q64);
                out.notional_usd_q64 = notional;
                out.mid_usd_q64 = 0;
                out.risk.delta_usd_q64 = delta;
                out.risk.funding_usd_q64 = delta;
            }
        }
        LEG_KIND_FIXED_YIELD => {
            let notional = eff_qty_q64.abs();
            let tau_yr_q64 = div_u128_to_q64(leg.tau_days_e4 as u128, DAYS_PER_YEAR_E4);
            let rt_q64 = mul_q64_nearest(r_q64, tau_yr_q64);
            let df_r = exp_signed_fast_q64(-rt_q64).ok_or(StructuredError::OptionsMathFailed)?;
            let is_fund_swap = (leg.flags & LEG_FLAG_IS_EQUATION_OR_FUND_SWAP) != 0;
            let leakage_bps = if is_fund_swap { 1_500 } else { 1_000 };
            let dur_bps = if is_fund_swap { 600 } else { 150 };
            out.notional_usd_q64 = notional;
            out.mid_usd_q64 = mul_q64_nearest(eff_qty_q64, df_r);
            out.risk.funding_usd_q64 = mul_q64_nearest(eff_qty_q64, bps_to_q64(leakage_bps));
            let dur_shock =
                mul_q64_nearest(notional, mul_q64_nearest(bps_to_q64(dur_bps), tau_yr_q64));
            out.rate_duration_shock_usd_q64 = dur_shock;
        }
        LEG_KIND_OPTION => {
            if leg.strike_micro == 0 || leg.tau_days_e4 == 0 {
                return Err(StructuredError::OptionsMathFailed);
            }
            let tau_yr_q64 = div_u128_to_q64(leg.tau_days_e4 as u128, DAYS_PER_YEAR_E4);
            let k_over_s_q64 = div_q64_floor(out.strike_q64, s0_q64);
            let greeks: DimlessGreeksQ64 =
                eval_bs_svi_dimless_q64(k_over_s_q64, tau_yr_q64, r_q64, q_q64, &svi)
                    .ok_or(StructuredError::OptionsMathFailed)?;

            let is_put = (leg.flags & LEG_FLAG_IS_PUT) != 0;
            let is_barrier_di = (leg.flags & LEG_FLAG_IS_BARRIER_DI) != 0 && barrier_ki_micro > 0;
            let is_knock_out_call = (leg.flags & LEG_FLAG_IS_KNOCK_OUT) != 0
                && !is_put
                && barrier_ki_micro > leg.strike_micro;

            let (price_pct_s, delta_dimless, gamma_s, vega_pct_s) = if is_barrier_di {
                let h_q64 = micro_to_usd_q64(barrier_ki_micro);
                let h_over_s_q64 = div_q64_floor(h_q64, s0_q64);
                let dt_obs_q64 = div_u128_to_q64(1, 365);
                let (p, d) = eval_barrier_di_put_dimless_q64(
                    k_over_s_q64,
                    h_over_s_q64,
                    tau_yr_q64,
                    r_q64,
                    q_q64,
                    greeks.iv,
                    dt_obs_q64,
                )
                .ok_or(StructuredError::OptionsMathFailed)?;
                (p, d, greeks.gamma_s, greeks.vega_pct_s)
            } else if is_knock_out_call {
                // Shark-Fin Up-and-Out Call adjustment: cap upper-barrier call sensitivity
                // by netting the upper barrier call at `barrier_ki_micro > strike_micro`.
                let h_q64 = micro_to_usd_q64(barrier_ki_micro);
                let h_over_s_q64 = div_q64_floor(h_q64, s0_q64);
                let cap_greeks: DimlessGreeksQ64 =
                    eval_bs_svi_dimless_q64(h_over_s_q64, tau_yr_q64, r_q64, q_q64, &svi)
                        .ok_or(StructuredError::OptionsMathFailed)?;
                out.ko_barrier_q64 = h_q64;
                (
                    greeks.call_pct_s.saturating_sub(cap_greeks.call_pct_s).max(0),
                    greeks.delta_call.saturating_sub(cap_greeks.delta_call).max(0),
                    greeks.gamma_s.saturating_sub(cap_greeks.gamma_s),
                    greeks.vega_pct_s.saturating_sub(cap_greeks.vega_pct_s),
                )
            } else if is_put {
                (
                    greeks.put_pct_s,
                    greeks.delta_put,
                    greeks.gamma_s,
                    greeks.vega_pct_s,
                )
            } else {
                (
                    greeks.call_pct_s,
                    greeks.delta_call,
                    greeks.gamma_s,
                    greeks.vega_pct_s,
                )
            };

            let notional = mul_q64_nearest(eff_qty_q64.abs(), s0_q64);
            out.notional_usd_q64 = notional;
            out.mid_usd_q64 = mul_q64_nearest(eff_qty_q64, mul_q64_nearest(price_pct_s, s0_q64));
            out.risk.delta_usd_q64 =
                mul_q64_nearest(eff_qty_q64, mul_q64_nearest(delta_dimless, s0_q64));
            out.risk.gamma_usd_q64 = mul_q64_nearest(eff_qty_q64, mul_q64_nearest(gamma_s, s0_q64));
            out.risk.vega_usd_q64 =
                mul_q64_nearest(eff_qty_q64, mul_q64_nearest(vega_pct_s, s0_q64));
        }
        LEG_KIND_DIGITAL_SIMPLEX => {
            if (leg.flags & LEG_FLAG_IS_DCR_CREDIT) != 0 {
                // CLN 3-of-5 TEE DCR Credit Default Digital: pure jump-hazard + wrong-way
                // equity-credit correlation pricing (zero Black-Scholes calls).
                let (def_prob_bps, rec_bps) = unpack_cln_credit_params(leg.strike_micro);
                let p_def_q64 = bps_to_q64(def_prob_bps);
                let lgd_q64 = bps_to_q64(10_000u16.saturating_sub(rec_bps));
                let p_var_q64 =
                    mul_q64_nearest(p_def_q64, ONE_Q64.saturating_sub(p_def_q64).max(0));
                let sqrt_p_var = if p_var_q64 > 0 {
                    sqrt_and_rsqrt_q64_fast(p_var_q64)
                        .ok_or(StructuredError::OptionsMathFailed)?
                        .0
                } else {
                    0
                };
                let credit_lgd = mul_q64_nearest(eff_qty_q64, lgd_q64);
                out.notional_usd_q64 = eff_qty_q64.abs();
                out.mid_usd_q64 = mul_q64_nearest(credit_lgd, p_def_q64);
                out.credit_lgd_usd_q64 = credit_lgd;
                out.digital_price_q64 = p_def_q64;
                // `[P2-2]`: CLN buyer has `credit_lgd < 0` (short credit protection) => positive
                // wrong-way spot delta (loses value when spot crashes), amplifying risk with Long Spot.
                out.risk.delta_usd_q64 = -mul_q64_nearest(credit_lgd, bps_to_q64(600));
                out.risk.jump_usd_q64 = mul_q64_nearest(credit_lgd, sqrt_p_var);
                return Ok(out);
            }
            if leg.strike_micro == 0 || leg.tau_days_e4 == 0 {
                return Err(StructuredError::OptionsMathFailed);
            }
            let tau_yr_q64 = div_u128_to_q64(leg.tau_days_e4 as u128, DAYS_PER_YEAR_E4);
            let k_over_s_q64 = div_q64_floor(out.strike_q64, s0_q64);
            let greeks: DimlessGreeksQ64 =
                eval_bs_svi_dimless_q64(k_over_s_q64, tau_yr_q64, r_q64, q_q64, &svi)
                    .ok_or(StructuredError::OptionsMathFailed)?;

            let is_above = (leg.flags & LEG_FLAG_IS_ABOVE_DIG) != 0;
            let sign = if is_above { 1i128 } else { -1i128 };
            let dig_price = if is_above {
                greeks.digital_call
            } else {
                greeks.digital_put
            };

            let (sqrt_tau, _) =
                sqrt_and_rsqrt_q64_fast(tau_yr_q64).ok_or(StructuredError::OptionsMathFailed)?;
            let nu = mul_q64_nearest(greeks.iv, sqrt_tau);
            let df_r = exp_signed_fast_q64(-mul_q64_nearest(r_q64, tau_yr_q64))
                .ok_or(StructuredError::OptionsMathFailed)?;
            let phi_z = if df_r > 0 {
                div_q64_floor(mul_q64_nearest(greeks.digital_delta_s, nu), df_r)
            } else {
                0
            };

            out.notional_usd_q64 = eff_qty_q64.abs();
            out.mid_usd_q64 = mul_q64_nearest(eff_qty_q64, dig_price);
            out.digital_price_q64 = dig_price;
            out.digital_phi_z_q64 = phi_z;
            out.risk.delta_usd_q64 = sign * mul_q64_nearest(eff_qty_q64, greeks.digital_delta_s);
            out.risk.gamma_usd_q64 = sign * mul_q64_nearest(eff_qty_q64, greeks.digital_gamma_s2);
            out.risk.vega_usd_q64 = sign * mul_q64_nearest(eff_qty_q64, greeks.digital_vega);
            out.risk.jump_usd_q64 = mul_q64_nearest(eff_qty_q64, bps_to_q64(1_500));
        }
        _ => return Err(StructuredError::InvalidTemplateConfig),
    }

    Ok(out)
}

#[inline(never)]
fn evaluate_legs_slice_into(
    legs: &[StructuredLegDesc],
    shares_e6: u64,
    spot_micro: u64,
    barrier_ki_micro: u64,
    pool: &OpAmmPoolState,
    out: &mut [EvaluatedLegRisk; MAX_STRUCTURED_LEGS],
) -> StructuredResult<usize> {
    if legs.is_empty() || legs.len() > MAX_STRUCTURED_LEGS {
        return Err(StructuredError::InvalidLegCount);
    }
    let mut i = 0usize;
    while i < legs.len() {
        out[i] = evaluate_single_leg(&legs[i], shares_e6, spot_micro, barrier_ki_micro, pool)?;
        i += 1;
    }
    while i < MAX_STRUCTURED_LEGS {
        out[i] = EvaluatedLegRisk::default();
        i += 1;
    }
    Ok(legs.len())
}

/// `[R2-P1-2]` Evaluate all `series.leg_count` legs directly into `out` at live wall-clock
/// timestamp `now_ts_s` (clamping `tau_days_e4` to remaining expiry / intermediate observation
/// time on `SERIES_TYPE_FIXED` so `< 30m` `DigitalCliffFreeze` fires accurately at runtime!).
#[inline(never)]
pub fn evaluate_series_legs_at_time_into(
    series: &StructuredNoteSeries,
    pool: &OpAmmPoolState,
    shares: u64,
    spot_micro: u64,
    now_ts_s: i64,
    out: &mut [EvaluatedLegRisk; MAX_STRUCTURED_LEGS],
) -> StructuredResult<usize> {
    let leg_count = series.leg_count as usize;
    if leg_count == 0 || leg_count > MAX_STRUCTURED_LEGS {
        return Err(StructuredError::InvalidLegCount);
    }

    let use_live_tau =
        now_ts_s > 0 && series.series_type == SERIES_TYPE_FIXED && series.expiry_ts_s > 0;
    let (rem_exp_tau_e4, rem_next_obs_tau_e4, full_tenor_e4) = if use_live_tau {
        if now_ts_s >= series.expiry_ts_s {
            return Err(StructuredError::SeriesNotActive);
        }
        let rem_exp_s = (series.expiry_ts_s - now_ts_s) as u128;
        let exp_tau =
            mul_div_u128_floor(rem_exp_s, 10_000, 86_400).clamp(1, u32::MAX as u128) as u32;
        let obs_tau = if series.next_obs_ts_s > 0 && series.next_obs_ts_s < series.expiry_ts_s {
            if now_ts_s >= series.next_obs_ts_s {
                1u32
            } else {
                let rem_obs_s = (series.next_obs_ts_s - now_ts_s) as u128;
                mul_div_u128_floor(rem_obs_s, 10_000, 86_400).clamp(1, u32::MAX as u128) as u32
            }
        } else {
            exp_tau
        };
        let mut max_tau = 0u32;
        let mut k = 0usize;
        while k < leg_count {
            if series.legs[k].tau_days_e4 > max_tau {
                max_tau = series.legs[k].tau_days_e4;
            }
            k += 1;
        }
        (exp_tau, obs_tau, max_tau)
    } else {
        (u32::MAX, u32::MAX, 0u32)
    };

    let has_intermediate_obs = series.next_obs_ts_s > 0 && series.next_obs_ts_s < series.expiry_ts_s;
    let mut i = 0usize;
    while i < leg_count {
        let mut leg = series.legs[i];
        if use_live_tau && leg.tau_days_e4 > 0 {
            let is_intermediate_digital = has_intermediate_obs
                && leg.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (leg.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                && ((full_tenor_e4 > 0 && leg.tau_days_e4 < full_tenor_e4)
                    || (series.template_kind == TEMPLATE_SOL_AUTOCALLABLE && i == 3)
                    || (series.template_kind == TEMPLATE_RANGE_ACCRUAL && (i == 1 || i == 2)));
            if is_intermediate_digital {
                leg.tau_days_e4 = leg.tau_days_e4.min(rem_next_obs_tau_e4).min(rem_exp_tau_e4);
            } else {
                leg.tau_days_e4 = leg.tau_days_e4.min(rem_exp_tau_e4);
            }
        }
        out[i] = evaluate_single_leg(&leg, shares, spot_micro, series.barrier_ki_micro, pool)?;
        i += 1;
    }
    while i < MAX_STRUCTURED_LEGS {
        out[i] = EvaluatedLegRisk::default();
        i += 1;
    }
    Ok(leg_count)
}

/// Evaluate all `series.leg_count` legs directly into `out` (outside DP), avoiding
/// returning `[EvaluatedLegRisk; 6]` by value (`1,456 B` sret stack savings on SBF).
#[inline(never)]
pub fn evaluate_series_legs_into(
    series: &StructuredNoteSeries,
    pool: &OpAmmPoolState,
    shares: u64,
    spot_micro: u64,
    out: &mut [EvaluatedLegRisk; MAX_STRUCTURED_LEGS],
) -> StructuredResult<usize> {
    evaluate_series_legs_at_time_into(series, pool, shares, spot_micro, 0, out)
}

/// Evaluate all `leg_count` legs once (outside DP).
#[inline(never)]
pub fn evaluate_series_legs(
    legs: &[StructuredLegDesc],
    shares_e6: u64,
    spot_micro: u64,
    barrier_ki_micro: u64,
    pool: &OpAmmPoolState,
) -> StructuredResult<(usize, [EvaluatedLegRisk; MAX_STRUCTURED_LEGS])> {
    let mut out = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
    let n = evaluate_legs_slice_into(
        legs,
        shares_e6,
        spot_micro,
        barrier_ki_micro,
        pool,
        &mut out,
    )?;
    Ok((n, out))
}

/// Precomputed mask-invariant pool risk weights & constants (computed ONCE per DP quote).
#[derive(Copy, Clone, Debug, Default)]
struct PrecomputedPoolWeights {
    w_dd: i128,
    w_gg: i128,
    w_vv: i128,
    w_ff: i128,
    w_jj: i128,
    w_dv: i128,
    w_df: i128,
    two_e_mlp: i128,
    iso_two_e_mlp: i128,
    inv_two_e_scaled: u128,
    inv_two_e_lz: u32,
    eta_min_q64: i128,
    lockup_factor_q64: i128,
    kappa_tail_q64: i128,
    kappa_pin_q64: i128,
    kappa_cliff_base_q64: i128,
    kappa_cliff_near_q64: i128,
}

impl PrecomputedPoolWeights {
    #[inline(never)]
    fn from_pool(pool: &OpAmmPoolState, require_e_mlp: bool) -> StructuredResult<Self> {
        if require_e_mlp && pool.e_mlp_micro == 0 {
            return Err(StructuredError::InvalidTemplateConfig);
        }
        let s_spot = bps_to_q64(pool.sigma_spot_bps);
        let s_spot2 = mul_q64_nearest(s_spot, s_spot);
        let s_spot4 = mul_q64_nearest(s_spot2, s_spot2);
        let s_vol = bps_to_q64(pool.sigma_vol_bps);
        let s_vol2 = mul_q64_nearest(s_vol, s_vol);
        let s_fund = bps_to_q64(pool.sigma_funding_bps);
        let s_fund2 = mul_q64_nearest(s_fund, s_fund);

        let w_dd = mul_q64_nearest(bps_to_q64(pool.lambda_delta_bps), s_spot2);
        let w_gg = mul_q64_nearest(bps_to_q64(pool.lambda_gamma_bps), s_spot4);
        let w_vv = mul_q64_nearest(bps_to_q64(pool.lambda_vega_bps), s_vol2);
        let w_ff = mul_q64_nearest(bps_to_q64(pool.lambda_funding_bps), s_fund2);
        let w_jj = bps_to_q64(pool.lambda_jump_bps);

        let w_dd_vv = mul_q64_nearest(w_dd, w_vv);
        let sqrt_dd_vv = if w_dd_vv > 0 {
            sqrt_and_rsqrt_q64_fast(w_dd_vv)
                .ok_or(StructuredError::OptionsMathFailed)?
                .0
        } else {
            0
        };
        let w_dv = mul_q64_nearest(
            signed_bps_to_q64(pool.rho_delta_vega_bps as i64),
            sqrt_dd_vv,
        );

        let w_dd_ff = mul_q64_nearest(w_dd, w_ff);
        let sqrt_dd_ff = if w_dd_ff > 0 {
            sqrt_and_rsqrt_q64_fast(w_dd_ff)
                .ok_or(StructuredError::OptionsMathFailed)?
                .0
        } else {
            0
        };
        let w_df = mul_q64_nearest(
            signed_bps_to_q64(pool.rho_delta_funding_bps as i64),
            sqrt_dd_ff,
        );

        let e_mlp_q64 = micro_to_usd_q64(pool.e_mlp_micro);
        let two_e_mlp = e_mlp_q64.saturating_mul(2);
        let iso_e_mlp = mul_q64_nearest(e_mlp_q64, bps_to_q64(3_500));
        let iso_two_e_mlp = iso_e_mlp.saturating_mul(2);
        let (inv_two_e_scaled, inv_two_e_lz) = if two_e_mlp > 0 {
            let d = two_e_mlp as u128;
            let lz = d.leading_zeros();
            let (rec, _) = div_u256_by_u128(1u128 << 126, 0, d << lz);
            (rec, lz)
        } else {
            (0u128, 0u32)
        };

        Ok(Self {
            w_dd,
            w_gg,
            w_vv,
            w_ff,
            w_jj,
            w_dv,
            w_df,
            two_e_mlp,
            iso_two_e_mlp,
            inv_two_e_scaled,
            inv_two_e_lz,
            eta_min_q64: bps_to_q64(pool.eta_min_bps),
            lockup_factor_q64: bps_to_q64(pool.lockup_factor_bps),
            kappa_tail_q64: bps_to_q64(pool.kappa_tail_bps),
            kappa_pin_q64: div_u128_to_q64(pool.kappa_pin_e5 as u128, 100_000),
            kappa_cliff_base_q64: bps_to_q64(pool.kappa_cliff_base_bps),
            kappa_cliff_near_q64: bps_to_q64(pool.kappa_cliff_near_bps),
        })
    }
}

/// Power-of-2 normalized quadratic form `q_u = u^T W u` (`u = v * 2^-shift`, `||u||_inf in [0.5, 1)`),
/// eliminating all `div_q64_floor` divisions from norm and potential evaluations.
#[inline(always)]
fn eval_quad_shifted_q64(v: RiskVectorQ64, w: &PrecomputedPoolWeights) -> (i32, i128) {
    let s = v
        .delta_usd_q64
        .abs()
        .max(v.gamma_usd_q64.abs())
        .max(v.vega_usd_q64.abs())
        .max(v.funding_usd_q64.abs())
        .max(v.jump_usd_q64.abs());
    if s == 0 {
        return (0, 0);
    }

    let lz = s.leading_zeros() as i32;
    let shift: i32 = 64 - lz;
    let (ud, ug, uv, uf, uj) = if shift > 0 {
        let sh = shift as u32;
        (
            v.delta_usd_q64 >> sh,
            v.gamma_usd_q64 >> sh,
            v.vega_usd_q64 >> sh,
            v.funding_usd_q64 >> sh,
            v.jump_usd_q64 >> sh,
        )
    } else if shift < 0 {
        let sh = (-shift) as u32;
        (
            v.delta_usd_q64 << sh,
            v.gamma_usd_q64 << sh,
            v.vega_usd_q64 << sh,
            v.funding_usd_q64 << sh,
            v.jump_usd_q64 << sh,
        )
    } else {
        (
            v.delta_usd_q64,
            v.gamma_usd_q64,
            v.vega_usd_q64,
            v.funding_usd_q64,
            v.jump_usd_q64,
        )
    };

    let q_u = mul_q64_nearest(w.w_dd, mul_q64_nearest(ud, ud))
        .saturating_add(mul_q64_nearest(w.w_gg, mul_q64_nearest(ug, ug)))
        .saturating_add(mul_q64_nearest(w.w_vv, mul_q64_nearest(uv, uv)))
        .saturating_add(mul_q64_nearest(w.w_ff, mul_q64_nearest(uf, uf)))
        .saturating_add(mul_q64_nearest(w.w_jj, mul_q64_nearest(uj, uj)))
        .saturating_add(mul_q64_nearest(w.w_dv, mul_q64_nearest(ud, uv)) << 1)
        .saturating_add(mul_q64_nearest(w.w_df, mul_q64_nearest(ud, uf)) << 1)
        .max(0);

    (shift, q_u)
}

#[inline(always)]
fn risk_norm_from_shifted_q64(shift: i32, q_u: i128) -> StructuredResult<i128> {
    if q_u <= 0 {
        return Ok(0);
    }
    let sqrt_q = sqrt_and_rsqrt_q64_fast(q_u)
        .ok_or(StructuredError::OptionsMathFailed)?
        .0;
    if shift > 0 {
        let sh = shift as u32;
        if sh >= 127 || (sqrt_q >> (127 - sh)) != 0 {
            return Err(StructuredError::MathOverflow);
        }
        Ok(sqrt_q << sh)
    } else if shift < 0 {
        let sh = (-shift) as u32;
        if sh >= 128 {
            Ok(0)
        } else {
            Ok(sqrt_q >> sh)
        }
    } else {
        Ok(sqrt_q)
    }
}

#[inline(never)]
fn risk_norm_with_weights_q64(
    v: RiskVectorQ64,
    w: &PrecomputedPoolWeights,
) -> StructuredResult<i128> {
    let (shift, q_u) = eval_quad_shifted_q64(v, w);
    risk_norm_from_shifted_q64(shift, q_u)
}

#[inline(always)]
fn fast_div_q64_u128(num: u128, den: u128) -> i128 {
    if num == 0 || den == 0 {
        return 0;
    }
    let dlz = den.leading_zeros();
    let d64 = ((den << dlz) >> 64) as u64;
    let d_hi = (d64 >> 32) + 1;
    let r0 = ((1u64 << 63) / d_hi) as u128;
    let err = (1u128 << 95).saturating_sub((d64 as u128) * r0);
    let r_rec = (r0 << 31).saturating_add((err * r0) >> 64);
    let (lo, hi) = mul_u128_wide(num, r_rec);
    let shift_right = 126i32 - (dlz as i32);
    let res = if shift_right >= 128 {
        hi >> (shift_right - 128) as u32
    } else if shift_right > 0 {
        let sr = shift_right as u32;
        let sl = 128 - sr;
        if hi.leading_zeros() <= sl {
            return i128::MAX;
        }
        (hi << sl) | (lo >> sr)
    } else if shift_right == 0 {
        if hi > 0 {
            return i128::MAX;
        }
        lo
    } else {
        let sl = (-shift_right) as u32;
        if hi > 0 || sl >= lo.leading_zeros() {
            return i128::MAX;
        }
        lo << sl
    };
    res.min(i128::MAX as u128) as i128
}

#[inline(always)]
fn potential_psi_from_shifted_inv_two_e(shift: i32, q_u: i128, w: &PrecomputedPoolWeights) -> i128 {
    if q_u <= 0 || w.inv_two_e_scaled == 0 {
        return 0;
    }
    let (lo, hi) = mul_u128_wide(q_u as u128, w.inv_two_e_scaled);
    let tot_right = 190i32 - shift.saturating_mul(2) - (w.inv_two_e_lz as i32);
    let res = if tot_right >= 256 {
        0u128
    } else if tot_right >= 128 {
        hi >> (tot_right - 128) as u32
    } else if tot_right > 0 {
        let sr = tot_right as u32;
        let sl = 128 - sr;
        if hi.leading_zeros() <= sl {
            return i128::MAX;
        }
        (hi << sl) | (lo >> sr)
    } else if tot_right == 0 {
        if hi > 0 {
            return i128::MAX;
        }
        lo
    } else {
        let sl = (-tot_right) as u32;
        if hi > 0 || sl >= lo.leading_zeros() {
            return i128::MAX;
        }
        lo << sl
    };
    res.min(i128::MAX as u128) as i128
}

#[inline(never)]
fn potential_psi_with_denom_q64(
    v: RiskVectorQ64,
    w: &PrecomputedPoolWeights,
    denom_q64: i128,
) -> i128 {
    if denom_q64 <= 0 {
        return 0;
    }
    let (shift, q_u) = eval_quad_shifted_q64(v, w);
    if q_u <= 0 {
        return 0;
    }
    let q = q_u as u128;
    let sh = 64i32 + shift.saturating_mul(2);
    let (hi, lo) = if sh >= 128 {
        let s = (sh - 128) as u32;
        if s >= q.leading_zeros() {
            return i128::MAX;
        }
        (q << s, 0u128)
    } else if sh > 0 {
        let s = sh as u32;
        (q >> (128 - s), q << s)
    } else if sh == 0 {
        (0u128, q)
    } else {
        let s = (-sh) as u32;
        if s >= 128 {
            (0u128, 0u128)
        } else {
            (0u128, q >> s)
        }
    };
    let (res, _) = div_u256_by_u128(hi, lo, denom_q64 as u128);
    if res > (i128::MAX as u128) {
        i128::MAX
    } else {
        res as i128
    }
}

#[inline(never)]
pub fn risk_norm_w_q64(v: RiskVectorQ64, pool: &OpAmmPoolState) -> StructuredResult<i128> {
    let w = PrecomputedPoolWeights::from_pool(pool, false)?;
    risk_norm_with_weights_q64(v, &w)
}

#[inline(never)]
pub fn potential_psi_usd_q64(v: RiskVectorQ64, pool: &OpAmmPoolState) -> StructuredResult<i128> {
    let w = PrecomputedPoolWeights::from_pool(pool, true)?;
    Ok(potential_psi_with_denom_q64(v, &w, w.two_e_mlp))
}

#[inline(never)]
fn eval_leg_shock_pnl(
    l: &EvaluatedLegRisk,
    s_node: i128,
    ds: i128,
    r_q64: i128,
    is_credit_default: bool,
) -> i128 {
    match l.leg_kind {
        LEG_KIND_SPOT | LEG_KIND_PERP => {
            let rate_term = if r_q64 > 0 {
                mul_div_i128_trunc(l.rate_duration_shock_usd_q64, ds, r_q64)
            } else {
                0
            };
            let gamma_term = if l.risk.gamma_usd_q64 != 0 {
                let ds2 = mul_q64_nearest(ds, ds);
                mul_q64_nearest(l.risk.gamma_usd_q64, ds2) >> 1
            } else {
                0
            };
            mul_q64_nearest(l.risk.delta_usd_q64, ds)
                .saturating_add(gamma_term)
                .saturating_add(rate_term)
        }
        LEG_KIND_FIXED_YIELD => {
            if r_q64 > 0 {
                mul_div_i128_trunc(l.rate_duration_shock_usd_q64, ds, r_q64)
            } else {
                0
            }
        }
        LEG_KIND_OPTION => {
            let is_put = (l.flags & LEG_FLAG_IS_PUT) != 0;
            let is_ko_call = (l.flags & LEG_FLAG_IS_KNOCK_OUT) != 0
                && !is_put
                && l.ko_barrier_q64 > l.strike_q64;
            let intrinsic_per_unit = if is_put {
                l.strike_q64.saturating_sub(s_node).max(0)
            } else if is_ko_call && s_node >= l.ko_barrier_q64 {
                0
            } else {
                s_node.saturating_sub(l.strike_q64).max(0)
            };
            let intrinsic = mul_q64_nearest(l.qty_q64, intrinsic_per_unit);
            let ds2 = mul_q64_nearest(ds, ds);
            let taylor = mul_q64_nearest(l.risk.delta_usd_q64, ds)
                .saturating_add(mul_q64_nearest(l.risk.gamma_usd_q64, ds2) >> 1);
            let intr_pnl = intrinsic.saturating_sub(l.mid_usd_q64);
            if l.qty_q64 > 0 {
                taylor.max(intr_pnl)
            } else {
                taylor.min(intr_pnl)
            }
        }
        LEG_KIND_DIGITAL_SIMPLEX => {
            if l.credit_lgd_usd_q64 != 0 {
                if is_credit_default {
                    return l.credit_lgd_usd_q64.saturating_sub(l.mid_usd_q64);
                }
                let neg_tenth_mid = -mul_q64_nearest(l.mid_usd_q64, bps_to_q64(1_000));
                return neg_tenth_mid.saturating_add(mul_q64_nearest(l.risk.delta_usd_q64, ds));
            }
            let is_above = (l.flags & LEG_FLAG_IS_ABOVE_DIG) != 0;
            let hit = if is_above {
                s_node >= l.strike_q64
            } else {
                s_node <= l.strike_q64
            };
            let payout = if hit { l.qty_q64 } else { 0 };
            payout.saturating_sub(l.mid_usd_q64)
        }
        _ => 0,
    }
}

/// Build the Zero-BS conservative shock matrix `[leg][node]` in-place without stack return copies.
#[inline(never)]
pub fn build_shock_table_zero_bs_into(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    stress_radius_bps: u16,
    table: &mut ShockTableQ64,
) -> StructuredResult<()> {
    if spot_micro == 0 || legs.len() > MAX_STRUCTURED_LEGS {
        return Err(StructuredError::InvalidLegCount);
    }
    let s0_q64 = micro_to_usd_q64(spot_micro);
    let r_q64 = bps_to_q64(stress_radius_bps);
    let half_r_q64 = r_q64 >> 1;

    table.node_count = 0;
    table.spot_nodes_q64 = [0; MAX_SHOCK_NODES];
    table.ds_rel_q64 = [0; MAX_SHOCK_NODES];
    table.is_credit_default = [0; MAX_SHOCK_NODES];
    table.shock_pnl_q64 = [[0; MAX_SHOCK_NODES]; MAX_STRUCTURED_LEGS];

    let base_ds = [-r_q64, -half_r_q64, 0, half_r_q64, r_q64];
    let mut count = 0usize;
    for &ds in &base_ds {
        let s_node = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(ds));
        table.spot_nodes_q64[count] = s_node;
        table.ds_rel_q64[count] = ds;
        count += 1;
    }

    let s_lo = table.spot_nodes_q64[0];
    let s_hi = table.spot_nodes_q64[4];
    let k_lo_mult = bps_to_q64(9_995); // 0.9995
    let k_hi_mult = bps_to_q64(10_005); // 1.0005

    let mut has_credit = false;
    let mut i = 0usize;
    while i < legs.len() {
        let l = &legs[i];
        if l.credit_lgd_usd_q64 != 0 {
            has_credit = true;
        }
        let is_strike_kink = (l.leg_kind == LEG_KIND_OPTION
            || (l.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (l.flags & LEG_FLAG_IS_DCR_CREDIT) == 0))
            && l.strike_q64 > 0;
        if is_strike_kink
            && (s_lo..=s_hi).contains(&l.strike_q64)
            && count + 2 < MAX_SHOCK_NODES
        {
            let k_q64 = l.strike_q64;
            let s_k_lo = mul_q64_nearest(k_q64, k_lo_mult);
            let s_k_hi = mul_q64_nearest(k_q64, k_hi_mult);
            table.spot_nodes_q64[count] = s_k_lo;
            table.ds_rel_q64[count] = div_q64_floor(s_k_lo.saturating_sub(s0_q64), s0_q64);
            count += 1;
            table.spot_nodes_q64[count] = s_k_hi;
            table.ds_rel_q64[count] = div_q64_floor(s_k_hi.saturating_sub(s0_q64), s0_q64);
            count += 1;
        }
        // `[P2-3]`: Insert Shark-Fin Up-and-Out barrier kink nodes `(0.9995*H, 1.0005*H)`
        if l.ko_barrier_q64 > 0
            && (s_lo..=s_hi).contains(&l.ko_barrier_q64)
            && count + 2 < MAX_SHOCK_NODES
        {
            let h_q64 = l.ko_barrier_q64;
            let s_h_lo = mul_q64_nearest(h_q64, k_lo_mult);
            let s_h_hi = mul_q64_nearest(h_q64, k_hi_mult);
            table.spot_nodes_q64[count] = s_h_lo;
            table.ds_rel_q64[count] = div_q64_floor(s_h_lo.saturating_sub(s0_q64), s0_q64);
            count += 1;
            table.spot_nodes_q64[count] = s_h_hi;
            table.ds_rel_q64[count] = div_q64_floor(s_h_hi.saturating_sub(s0_q64), s0_q64);
            count += 1;
        }
        i += 1;
    }

    if has_credit && count < MAX_SHOCK_NODES {
        let ds_def = -bps_to_q64(1_500); // -15% wrong-way spot shock on credit default
        table.spot_nodes_q64[count] = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(ds_def));
        table.ds_rel_q64[count] = ds_def;
        table.is_credit_default[count] = 1;
        count += 1;
    }
    table.node_count = count;

    i = 0;
    while i < legs.len() {
        let l = &legs[i];
        let mut j = 0usize;
        while j < count {
            table.shock_pnl_q64[i][j] = eval_leg_shock_pnl(
                l,
                table.spot_nodes_q64[j],
                table.ds_rel_q64[j],
                r_q64,
                table.is_credit_default[j] != 0,
            );
            j += 1;
        }
        i += 1;
    }

    Ok(())
}

/// Build the Zero-BS conservative shock matrix `[leg][node]` once before running the DP.
#[cfg(not(target_os = "solana"))]
#[inline(never)]
pub fn build_shock_table_zero_bs(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    stress_radius_bps: u16,
) -> StructuredResult<ShockTableQ64> {
    let mut table = ShockTableQ64::default();
    build_shock_table_zero_bs_into(legs, spot_micro, stress_radius_bps, &mut table)?;
    Ok(table)
}

/// Compute the Fréchet-Simplex netted aggregate probability bound (`<= ONE_Q64`) across active
/// non-credit `LEG_KIND_DIGITAL_SIMPLEX` range buckets in `mask` (enforcing 1-to-1 short-leg matching).
#[inline(never)]
pub fn compute_frechet_simplex_net_prob_q64(legs: &[EvaluatedLegRisk], mask: u8) -> i128 {
    let mut sum_p_q64: i128 = 0;
    let mut used_short_mask: u8 = 0;
    let mut i = 0usize;
    while i < legs.len() {
        if (mask & (1u8 << i)) != 0 {
            let l = &legs[i];
            if l.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (l.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                && l.qty_q64 > 0
            {
                let p_long = l.digital_price_q64.clamp(0, ONE_Q64);
                let is_above_i = (l.flags & LEG_FLAG_IS_ABOVE_DIG) != 0;
                let mut best_short_p: i128 = 0;
                let mut best_short_idx: Option<usize> = None;
                let mut j = 0usize;
                while j < legs.len() {
                    if j != i
                        && (mask & (1u8 << j)) != 0
                        && (used_short_mask & (1u8 << j)) == 0
                    {
                        let s = &legs[j];
                        if s.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                            && (s.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                            && s.qty_q64 < 0
                            && s.tau_days_e4 == l.tau_days_e4
                            && ((s.flags & LEG_FLAG_IS_ABOVE_DIG) != 0) == is_above_i
                        {
                            let valid_order = if is_above_i {
                                s.strike_q64 > l.strike_q64
                            } else {
                                s.strike_q64 < l.strike_q64
                            };
                            if valid_order {
                                let p_short = s.digital_price_q64.clamp(0, p_long);
                                let qty_ratio =
                                    div_q64_floor(s.qty_q64.abs().min(l.qty_q64), l.qty_q64);
                                let eff_short_p = mul_q64_nearest(p_short, qty_ratio);
                                if eff_short_p > best_short_p {
                                    best_short_p = eff_short_p;
                                    best_short_idx = Some(j);
                                }
                            }
                        }
                    }
                    j += 1;
                }
                if let Some(sj) = best_short_idx {
                    used_short_mask |= 1u8 << sj;
                }
                let p_bucket = p_long.saturating_sub(best_short_p).max(0);
                sum_p_q64 = sum_p_q64.saturating_add(p_bucket);
            }
        }
        i += 1;
    }
    sum_p_q64.min(ONE_Q64)
}

#[derive(Copy, Clone, Default)]
struct PairedRangeBucket {
    tau_days_e4: u32,
    k_lo_q64: i128,
    k_hi_q64: i128,
    p_net_q64: i128,
    cliff_after_pair_q64: i128,
    fully_capped: bool,
    is_above: bool,
    processed: bool,
}

/// Apply Fréchet-Simplex multi-bucket netting to raw binary digital cliff reserves in `mask`
/// (`[P1-1 / P1-2 / P2-6 / R2-P2-1]`):
///
/// - Enforces strict 1-to-1 matching via `used_short_mask` (zero short-leg reuse!).
/// - Splits partially-paired long digitals into `matched_cliff = leg_cliff * qty_ratio` vs
///   `unmatched_cliff = leg_cliff - matched_cliff` (keeping `unmatched_cliff` at 0% reduction).
/// - Leaves unpaired long digitals (such as `TEMPLATE_SOL_AUTOCALLABLE` `legs[3]`, `legs[4]`)
///   100% unreduced.
/// - Applies Fréchet-Simplex `sum(P) <= 1.0` normalization ONLY across genuinely paired,
///   `fully_capped` (`|s.qty| >= l.qty`), same-tenor (`tau_days_e4`), pairwise-disjoint
///   `[K_lo, K_hi]` range buckets (requiring strict `<` separation when opposite-direction
///   buckets meet at a shared closed boundary!).
/// - Floors netted paired cliffs at `>= 50%` of raw paired cliff; Bottom-Up Dominance DP
///   continues to enforce `EV <= 0` unconditionally across all `2^k - 2` subsets.
#[inline(never)]
fn apply_frechet_simplex_cliff_netting(
    legs: &[EvaluatedLegRisk],
    per_leg_cliff_q64: &[i128; MAX_STRUCTURED_LEGS],
    mask: u8,
    raw_cliff_q64: i128,
) -> i128 {
    if raw_cliff_q64 <= 0 {
        return 0;
    }

    let mut used_short_mask: u8 = 0;
    let mut unpaired_cliff_q64: i128 = 0;
    let mut paired_raw_cliff_q64: i128 = 0;
    let mut buckets = [PairedRangeBucket::default(); MAX_STRUCTURED_LEGS];
    let mut paired_count = 0usize;

    let mut i = 0usize;
    while i < legs.len() {
        if (mask & (1u8 << i)) != 0 {
            let l = &legs[i];
            if l.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (l.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                && l.qty_q64 > 0
            {
                let p_long = l.digital_price_q64.clamp(0, ONE_Q64);
                let is_above_i = (l.flags & LEG_FLAG_IS_ABOVE_DIG) != 0;
                let mut best_short_p: i128 = 0;
                let mut best_short_p_raw: i128 = 0;
                let mut best_qty_ratio: i128 = 0;
                let mut best_short_idx: Option<usize> = None;

                let mut j = 0usize;
                while j < legs.len() {
                    if j != i
                        && (mask & (1u8 << j)) != 0
                        && (used_short_mask & (1u8 << j)) == 0
                    {
                        let s = &legs[j];
                        if s.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                            && (s.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                            && s.qty_q64 < 0
                            && s.tau_days_e4 == l.tau_days_e4
                            && ((s.flags & LEG_FLAG_IS_ABOVE_DIG) != 0) == is_above_i
                        {
                            let valid_order = if is_above_i {
                                s.strike_q64 > l.strike_q64
                            } else {
                                s.strike_q64 < l.strike_q64
                            };
                            if valid_order {
                                let p_short = s.digital_price_q64.clamp(0, p_long);
                                let qty_ratio =
                                    div_q64_floor(s.qty_q64.abs().min(l.qty_q64), l.qty_q64);
                                let eff_short_p = mul_q64_nearest(p_short, qty_ratio);
                                if eff_short_p > best_short_p {
                                    best_short_p = eff_short_p;
                                    best_short_p_raw = p_short;
                                    best_qty_ratio = qty_ratio;
                                    best_short_idx = Some(j);
                                }
                            }
                        }
                    }
                    j += 1;
                }

                if let Some(sj) = best_short_idx {
                    used_short_mask |= 1u8 << sj;
                    let s = &legs[sj];
                    let leg_cliff = per_leg_cliff_q64[i];
                    let fully_capped = s.qty_q64.abs() >= l.qty_q64;
                    let matched_cliff = if fully_capped {
                        leg_cliff
                    } else {
                        mul_q64_nearest(leg_cliff, best_qty_ratio).min(leg_cliff)
                    };
                    let unmatched_cliff = leg_cliff.saturating_sub(matched_cliff);
                    unpaired_cliff_q64 = unpaired_cliff_q64.saturating_add(unmatched_cliff);

                    let red_frac = best_short_p_raw.min(bps_to_q64(3_500));
                    let leg_red = mul_q64_nearest(matched_cliff, red_frac);
                    let cliff_after_pair_q64 = matched_cliff.saturating_sub(leg_red);
                    let p_net_q64 = p_long.saturating_sub(best_short_p).max(0);
                    let k_lo_q64 = l.strike_q64.min(s.strike_q64);
                    let k_hi_q64 = l.strike_q64.max(s.strike_q64);

                    paired_raw_cliff_q64 = paired_raw_cliff_q64.saturating_add(matched_cliff);
                    if paired_count < MAX_STRUCTURED_LEGS {
                        buckets[paired_count] = PairedRangeBucket {
                            tau_days_e4: l.tau_days_e4,
                            k_lo_q64,
                            k_hi_q64,
                            p_net_q64,
                            cliff_after_pair_q64,
                            fully_capped,
                            is_above: is_above_i,
                            processed: false,
                        };
                        paired_count += 1;
                    }
                } else {
                    unpaired_cliff_q64 = unpaired_cliff_q64.saturating_add(per_leg_cliff_q64[i]);
                }
            }
        }
        i += 1;
    }

    if paired_count == 0 {
        return raw_cliff_q64;
    }

    let mut total_paired_cliff_q64: i128 = 0;
    let mut a = 0usize;
    while a < paired_count {
        if !buckets[a].processed {
            let tau = buckets[a].tau_days_e4;
            let mut group_idxs = [0usize; MAX_STRUCTURED_LEGS];
            let mut group_len = 0usize;
            let mut b = a;
            while b < paired_count {
                if !buckets[b].processed && buckets[b].tau_days_e4 == tau {
                    buckets[b].processed = true;
                    group_idxs[group_len] = b;
                    group_len += 1;
                }
                b += 1;
            }

            let mut group_cliff_q64: i128 = 0;
            let mut group_p_net_sum_q64: i128 = 0;
            let mut pairwise_disjoint = group_len >= 2;
            let mut all_fully_capped = group_len >= 2;
            let mut x = 0usize;
            while x < group_len {
                let bx = &buckets[group_idxs[x]];
                group_cliff_q64 = group_cliff_q64.saturating_add(bx.cliff_after_pair_q64);
                group_p_net_sum_q64 = group_p_net_sum_q64.saturating_add(bx.p_net_q64);
                if !bx.fully_capped {
                    all_fully_capped = false;
                }
                let mut y = x + 1;
                while y < group_len {
                    let by = &buckets[group_idxs[y]];
                    let disjoint_xy = if bx.is_above == by.is_above {
                        bx.k_hi_q64 <= by.k_lo_q64 || by.k_hi_q64 <= bx.k_lo_q64
                    } else {
                        // Opposite-direction buckets meet at a shared closed boundary
                        // (e.g. (100, 140] & [140, 180) both pay at S == 140): require strict `<`!
                        bx.k_hi_q64 < by.k_lo_q64 || by.k_hi_q64 < bx.k_lo_q64
                    };
                    if !disjoint_xy {
                        pairwise_disjoint = false;
                    }
                    y += 1;
                }
                x += 1;
            }

            let scaled_group =
                if pairwise_disjoint && all_fully_capped && group_p_net_sum_q64 > ONE_Q64 {
                    let scale = div_q64_floor(ONE_Q64, group_p_net_sum_q64)
                        .clamp(bps_to_q64(5_000), ONE_Q64);
                    mul_q64_nearest(group_cliff_q64, scale)
                } else {
                    group_cliff_q64
                };
            total_paired_cliff_q64 = total_paired_cliff_q64.saturating_add(scaled_group);
        }
        a += 1;
    }

    let paired_min_floor = paired_raw_cliff_q64 >> 1;
    unpaired_cliff_q64.saturating_add(total_paired_cliff_q64.max(paired_min_floor))
}

/// Compute Pool-Short Gamma pin-risk (`user_gamma > 0`) and Pool-Short Digital cliff reserve
/// (rejecting `< min_digital_cliff_tau_min`, default `30m`, with Fréchet-Simplex multi-bucket
/// netting across range digital strips).
#[inline(never)]
pub fn compute_pool_short_pin_and_cliff(
    legs: &[EvaluatedLegRisk],
    mask: u8,
    pool: &OpAmmPoolState,
) -> StructuredResult<(i128, i128)> {
    let mut strike_buckets: [(i128, u32, i128); MAX_STRUCTURED_LEGS] =
        [(0, 0, 0); MAX_STRUCTURED_LEGS];
    let mut per_leg_cliff_q64 = [0i128; MAX_STRUCTURED_LEGS];
    let mut bucket_count = 0usize;
    let mut raw_cliff_usd_q64: i128 = 0;

    let min_pin_tau_q64 = div_u128_to_q64(1, 1_440);
    let min_cliff_tau_q64 = div_u128_to_q64(5, 1_440);
    let min_phi_z_q64 = bps_to_q64(1_500); // 0.15
    let kappa_cliff_base_q64 = bps_to_q64(pool.kappa_cliff_base_bps);
    let kappa_cliff_near_q64 = bps_to_q64(pool.kappa_cliff_near_bps);
    let kappa_pin_q64 = div_u128_to_q64(pool.kappa_pin_e5 as u128, 100_000);

    let mut i = 0usize;
    while i < legs.len() {
        if (mask & (1u8 << i)) != 0 {
            let l = &legs[i];
            if l.leg_kind == LEG_KIND_OPTION && l.qty_q64 != 0 {
                let mut found = false;
                let mut b = 0usize;
                while b < bucket_count {
                    if strike_buckets[b].0 == l.strike_q64 && strike_buckets[b].1 == l.tau_days_e4 {
                        strike_buckets[b].2 =
                            strike_buckets[b].2.saturating_add(l.risk.gamma_usd_q64);
                        found = true;
                        break;
                    }
                    b += 1;
                }
                if !found && bucket_count < MAX_STRUCTURED_LEGS {
                    strike_buckets[bucket_count] =
                        (l.strike_q64, l.tau_days_e4, l.risk.gamma_usd_q64);
                    bucket_count += 1;
                }
            } else if l.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
                && (l.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
                && l.qty_q64 > 0
            {
                // User LONG parametric digital => POOL SHORT binary cliff!
                let tau_min = div_u128_floor((l.tau_days_e4 as u128).saturating_mul(1_440), 10_000);
                if tau_min < pool.min_digital_cliff_tau_min as u128 {
                    return Err(StructuredError::DigitalCliffFreeze);
                }
                let lgd_cliff = mul_q64_nearest(
                    l.qty_q64,
                    ONE_Q64.saturating_sub(l.digital_price_q64).max(0),
                );
                let tau_days_q64 =
                    div_u128_to_q64(l.tau_days_e4 as u128, 10_000).max(min_cliff_tau_q64);
                let (_, inv_sqrt_tau) = sqrt_and_rsqrt_q64_fast(tau_days_q64)
                    .ok_or(StructuredError::OptionsMathFailed)?;
                let near_factor = mul_q64_nearest(kappa_cliff_near_q64, inv_sqrt_tau);
                let mult = kappa_cliff_base_q64.saturating_add(near_factor);
                let phi_clamped = l.digital_phi_z_q64.max(min_phi_z_q64);
                let term = mul_q64_nearest(mul_q64_nearest(lgd_cliff, mult), phi_clamped);
                per_leg_cliff_q64[i] = term;
                raw_cliff_usd_q64 = raw_cliff_usd_q64.saturating_add(term);
            }
        }
        i += 1;
    }

    let cliff_usd_q64 =
        apply_frechet_simplex_cliff_netting(legs, &per_leg_cliff_q64, mask, raw_cliff_usd_q64);

    let mut pin_usd_q64: i128 = 0;
    let mut b = 0usize;
    while b < bucket_count {
        let user_gamma = strike_buckets[b].2;
        if user_gamma > 0 {
            let tau_days_q64 =
                div_u128_to_q64(strike_buckets[b].1 as u128, 10_000).max(min_pin_tau_q64);
            let (_, inv_sqrt_tau) =
                sqrt_and_rsqrt_q64_fast(tau_days_q64).ok_or(StructuredError::OptionsMathFailed)?;
            let term = mul_q64_nearest(mul_q64_nearest(kappa_pin_q64, user_gamma), inv_sqrt_tau);
            pin_usd_q64 = pin_usd_q64.saturating_add(term);
        }
        b += 1;
    }

    Ok((pin_usd_q64, cliff_usd_q64))
}

#[derive(Copy, Clone, Debug, Default)]
struct RawMaskEval {
    raw_spread_q64: i128,
    pin_usd_q64: i128,
    cliff_usd_q64: i128,
    tail_usd_q64: i128,
    net_risk: RiskVectorQ64,
    total_notional_q64: i128,
}

#[derive(Copy, Clone, Debug, Default)]
struct PrecomputedDpLeg {
    base_spread_usd_q64: i128,
    adv_gross_usd_q64: i128,
    leg_norm_q64: i128,
    ext_floor_q64: i128,
    cliff_usd_q64: i128,
    pin_bucket_idx: u8,
}

#[derive(Copy, Clone, Debug, Default)]
struct PrecomputedDpContext {
    weights: PrecomputedPoolWeights,
    dp_legs: [PrecomputedDpLeg; MAX_STRUCTURED_LEGS],
    bucket_pin_coeff_q64: [i128; MAX_STRUCTURED_LEGS],
    bucket_count: usize,
    leg_by_leg_q64: i128,
}

#[inline(never)]
fn precompute_dp_context(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    pool: &OpAmmPoolState,
    ctx: &mut PrecomputedDpContext,
) -> StructuredResult<()> {
    ctx.weights = PrecomputedPoolWeights::from_pool(pool, true)?;
    ctx.bucket_count = 0;
    ctx.leg_by_leg_q64 = 0;

    let min_pin_tau_q64 = div_u128_to_q64(1, 1_440);
    let min_cliff_tau_q64 = div_u128_to_q64(5, 1_440);
    let min_phi_z_q64 = bps_to_q64(1_500); // 0.15
    let mut strike_buckets: [(i128, u32); MAX_STRUCTURED_LEGS] = [(0, 0); MAX_STRUCTURED_LEGS];

    let mut i = 0usize;
    while i < legs.len() {
        let l = &legs[i];
        let base_spread_usd_q64 =
            mul_q64_nearest(bps_to_q64(l.base_spread_bps), l.notional_usd_q64);
        let adv_gross_usd_q64 = mul_q64_nearest(bps_to_q64(l.adv_sel_bps), l.notional_usd_q64);
        let leg_norm_q64 = risk_norm_with_weights_q64(l.risk, &ctx.weights)?;
        let ext_floor_q64 = mul_q64_nearest(bps_to_q64(l.ext_hedge_floor_bps), l.notional_usd_q64);

        let mut cliff_usd_q64: i128 = 0;
        let mut pin_bucket_idx: u8 = u8::MAX;

        if l.leg_kind == LEG_KIND_OPTION && l.qty_q64 != 0 {
            let mut found = false;
            let mut b = 0usize;
            while b < ctx.bucket_count {
                if strike_buckets[b].0 == l.strike_q64 && strike_buckets[b].1 == l.tau_days_e4 {
                    pin_bucket_idx = b as u8;
                    found = true;
                    break;
                }
                b += 1;
            }
            if !found && ctx.bucket_count < MAX_STRUCTURED_LEGS {
                let b_idx = ctx.bucket_count;
                strike_buckets[b_idx] = (l.strike_q64, l.tau_days_e4);
                let tau_days_q64 =
                    div_u128_to_q64(l.tau_days_e4 as u128, 10_000).max(min_pin_tau_q64);
                let (_, inv_sqrt_tau) = sqrt_and_rsqrt_q64_fast(tau_days_q64)
                    .ok_or(StructuredError::OptionsMathFailed)?;
                ctx.bucket_pin_coeff_q64[b_idx] =
                    mul_q64_nearest(ctx.weights.kappa_pin_q64, inv_sqrt_tau);
                pin_bucket_idx = b_idx as u8;
                ctx.bucket_count += 1;
            }
        } else if l.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
            && (l.flags & LEG_FLAG_IS_DCR_CREDIT) == 0
            && l.qty_q64 > 0
        {
            let tau_min = div_u128_floor((l.tau_days_e4 as u128).saturating_mul(1_440), 10_000);
            if tau_min < pool.min_digital_cliff_tau_min as u128 {
                return Err(StructuredError::DigitalCliffFreeze);
            }
            let lgd_cliff = mul_q64_nearest(
                l.qty_q64,
                ONE_Q64.saturating_sub(l.digital_price_q64).max(0),
            );
            let tau_days_q64 =
                div_u128_to_q64(l.tau_days_e4 as u128, 10_000).max(min_cliff_tau_q64);
            let (_, inv_sqrt_tau) =
                sqrt_and_rsqrt_q64_fast(tau_days_q64).ok_or(StructuredError::OptionsMathFailed)?;
            let near_factor = mul_q64_nearest(ctx.weights.kappa_cliff_near_q64, inv_sqrt_tau);
            let mult = ctx.weights.kappa_cliff_base_q64.saturating_add(near_factor);
            let phi_clamped = l.digital_phi_z_q64.max(min_phi_z_q64);
            cliff_usd_q64 = mul_q64_nearest(mul_q64_nearest(lgd_cliff, mult), phi_clamped);
        }

        let dp_leg = PrecomputedDpLeg {
            base_spread_usd_q64,
            adv_gross_usd_q64,
            leg_norm_q64,
            ext_floor_q64,
            cliff_usd_q64,
            pin_bucket_idx,
        };
        ctx.dp_legs[i] = dp_leg;

        let iso_pin_q64 = if pin_bucket_idx != u8::MAX && l.risk.gamma_usd_q64 > 0 {
            mul_q64_nearest(
                l.risk.gamma_usd_q64,
                ctx.bucket_pin_coeff_q64[pin_bucket_idx as usize],
            )
        } else {
            0
        };
        let worst_excess_q64 =
            eval_leg_isolated_worst_excess_q64(l, spot_micro, pool.stress_radius_bps)?;
        let iso_impact_q64 =
            potential_psi_with_denom_q64(l.risk, &ctx.weights, ctx.weights.iso_two_e_mlp);
        let iso_spread = base_spread_usd_q64
            .saturating_add(adv_gross_usd_q64)
            .saturating_add(iso_impact_q64)
            .saturating_add(mul_q64_nearest(
                ctx.weights.kappa_tail_q64,
                worst_excess_q64,
            ))
            .saturating_add(iso_pin_q64)
            .saturating_add(cliff_usd_q64);
        ctx.leg_by_leg_q64 = ctx.leg_by_leg_q64.saturating_add(iso_spread);

        i += 1;
    }

    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn eval_raw_mask_fast_into(
    mask: u8,
    legs: &[EvaluatedLegRisk],
    ctx: &PrecomputedDpContext,
    shock_table: &ShockTableQ64,
    g0: RiskVectorQ64,
    g0_is_zero: bool,
    psi_g0: i128,
    is_vault_locked: bool,
    out_eval: &mut RawMaskEval,
) -> StructuredResult<()> {
    let mut g_net = RiskVectorQ64::default();
    let mut base_q64: i128 = 0;
    let mut adv_gross_q64: i128 = 0;
    let mut gross_norm_q64: i128 = 0;
    let mut total_notional_q64: i128 = 0;
    let mut raw_cliff_usd_q64: i128 = 0;
    let mut per_leg_cliff_q64 = [0i128; MAX_STRUCTURED_LEGS];
    let mut bucket_gamma = [0i128; MAX_STRUCTURED_LEGS];
    let mut pnls = [0i128; MAX_SHOCK_NODES];
    let mut sub_count = 0usize;
    let node_count = shock_table.node_count;

    let mut m = mask;
    while m != 0 {
        let i = m.trailing_zeros() as usize;
        m &= m - 1;
        let l = &legs[i];
        let dl = &ctx.dp_legs[i];
        sub_count += 1;
        g_net.accumulate(l.risk);
        base_q64 = base_q64.saturating_add(dl.base_spread_usd_q64);
        adv_gross_q64 = adv_gross_q64.saturating_add(dl.adv_gross_usd_q64);
        gross_norm_q64 = gross_norm_q64.saturating_add(dl.leg_norm_q64);
        total_notional_q64 = total_notional_q64.saturating_add(l.notional_usd_q64);
        per_leg_cliff_q64[i] = dl.cliff_usd_q64;
        raw_cliff_usd_q64 = raw_cliff_usd_q64.saturating_add(dl.cliff_usd_q64);
        if dl.pin_bucket_idx != u8::MAX {
            let b = dl.pin_bucket_idx as usize;
            bucket_gamma[b] = bucket_gamma[b].saturating_add(l.risk.gamma_usd_q64);
        }
        let mut j = 0usize;
        while j < node_count {
            pnls[j] = pnls[j].saturating_add(shock_table.shock_pnl_q64[i][j]);
            j += 1;
        }
    }

    let cliff_usd_q64 =
        apply_frechet_simplex_cliff_netting(legs, &per_leg_cliff_q64, mask, raw_cliff_usd_q64);

    let w = &ctx.weights;
    let (adv_usd_q64, psi_g1) = if g0_is_zero {
        let (shift_net, q_u_net) = eval_quad_shifted_q64(g_net, w);
        let adv = if is_vault_locked {
            let net_norm_q64 = risk_norm_from_shifted_q64(shift_net, q_u_net)?;
            let raw_eta = if gross_norm_q64 > 1_000 {
                fast_div_q64_u128(net_norm_q64 as u128, gross_norm_q64 as u128)
            } else {
                ONE_Q64
            };
            let lockup_factor = if sub_count >= 2 {
                w.lockup_factor_q64
            } else {
                ONE_Q64
            };
            let eta = mul_q64_nearest(raw_eta, lockup_factor)
                .max(w.eta_min_q64)
                .min(ONE_Q64);
            mul_q64_nearest(eta, adv_gross_q64)
        } else {
            adv_gross_q64
        };
        let psi = potential_psi_from_shifted_inv_two_e(shift_net, q_u_net, w);
        (adv, psi)
    } else {
        let adv = if is_vault_locked {
            let net_norm_q64 = risk_norm_with_weights_q64(g_net, w)?;
            let raw_eta = if gross_norm_q64 > 1_000 {
                fast_div_q64_u128(net_norm_q64 as u128, gross_norm_q64 as u128)
            } else {
                ONE_Q64
            };
            let lockup_factor = if sub_count >= 2 {
                w.lockup_factor_q64
            } else {
                ONE_Q64
            };
            let eta = mul_q64_nearest(raw_eta, lockup_factor)
                .max(w.eta_min_q64)
                .min(ONE_Q64);
            mul_q64_nearest(eta, adv_gross_q64)
        } else {
            adv_gross_q64
        };
        let g1 = g0.add_scaled(g_net, -1);
        let (shift_g1, q_u_g1) = eval_quad_shifted_q64(g1, w);
        let psi = potential_psi_from_shifted_inv_two_e(shift_g1, q_u_g1, w);
        (adv, psi)
    };
    let delta_psi_q64 = psi_g1.saturating_sub(psi_g0);

    let mut worst_excess_q64: i128 = 0;
    let mut j = 0usize;
    while j < node_count {
        if pnls[j] > worst_excess_q64 {
            worst_excess_q64 = pnls[j];
        }
        j += 1;
    }

    let mut pin_usd_q64: i128 = 0;
    let mut b = 0usize;
    while b < ctx.bucket_count {
        if bucket_gamma[b] > 0 {
            pin_usd_q64 = pin_usd_q64.saturating_add(mul_q64_nearest(
                bucket_gamma[b],
                ctx.bucket_pin_coeff_q64[b],
            ));
        }
        b += 1;
    }

    let tail_usd_q64 = mul_q64_nearest(w.kappa_tail_q64, worst_excess_q64)
        .saturating_add(pin_usd_q64)
        .saturating_add(cliff_usd_q64);
    let floor_q64 = base_q64.saturating_add(tail_usd_q64 >> 1);
    let candidate_q64 = base_q64
        .saturating_add(adv_usd_q64)
        .saturating_add(delta_psi_q64)
        .saturating_add(tail_usd_q64);
    let raw_spread_q64 = floor_q64.max(candidate_q64);

    out_eval.raw_spread_q64 = raw_spread_q64;
    out_eval.pin_usd_q64 = pin_usd_q64;
    out_eval.cliff_usd_q64 = cliff_usd_q64;
    out_eval.tail_usd_q64 = tail_usd_q64;
    out_eval.net_risk = g_net;
    out_eval.total_notional_q64 = total_notional_q64;
    Ok(())
}

#[inline(never)]
fn eval_leg_isolated_worst_excess_q64(
    leg: &EvaluatedLegRisk,
    spot_micro: u64,
    stress_radius_bps: u16,
) -> StructuredResult<i128> {
    if spot_micro == 0 {
        return Err(StructuredError::InvalidLegCount);
    }
    let s0_q64 = micro_to_usd_q64(spot_micro);
    let r_q64 = bps_to_q64(stress_radius_bps);
    let half_r_q64 = r_q64 >> 1;
    let base_ds = [-r_q64, -half_r_q64, 0, half_r_q64, r_q64];
    let s_lo = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(base_ds[0]));
    let s_hi = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(base_ds[4]));

    let mut worst_excess_q64: i128 = 0;
    for &ds in &base_ds {
        let s_node = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(ds));
        let pnl = eval_leg_shock_pnl(leg, s_node, ds, r_q64, false);
        let excess = pnl.saturating_sub(mul_q64_nearest(leg.risk.delta_usd_q64, ds));
        if excess > worst_excess_q64 {
            worst_excess_q64 = excess;
        }
    }
    let is_strike_kink = (leg.leg_kind == LEG_KIND_OPTION
        || (leg.leg_kind == LEG_KIND_DIGITAL_SIMPLEX
            && (leg.flags & LEG_FLAG_IS_DCR_CREDIT) == 0))
        && leg.strike_q64 > 0;
    let k_q64 = leg.strike_q64;
    if is_strike_kink && (s_lo..=s_hi).contains(&k_q64) {
        for mult in [bps_to_q64(9_995), bps_to_q64(10_005)] {
            let s_node = mul_q64_nearest(k_q64, mult);
            let ds = div_q64_floor(s_node.saturating_sub(s0_q64), s0_q64);
            let pnl = eval_leg_shock_pnl(leg, s_node, ds, r_q64, false);
            let excess = pnl.saturating_sub(mul_q64_nearest(leg.risk.delta_usd_q64, ds));
            if excess > worst_excess_q64 {
                worst_excess_q64 = excess;
            }
        }
    }
    // `[P2-3]`: Also evaluate Shark-Fin KO barrier kink nodes `(0.9995*H, 1.0005*H)` in isolated eval
    if leg.ko_barrier_q64 > 0 && (s_lo..=s_hi).contains(&leg.ko_barrier_q64) {
        let h_q64 = leg.ko_barrier_q64;
        for mult in [bps_to_q64(9_995), bps_to_q64(10_005)] {
            let s_node = mul_q64_nearest(h_q64, mult);
            let ds = div_q64_floor(s_node.saturating_sub(s0_q64), s0_q64);
            let pnl = eval_leg_shock_pnl(leg, s_node, ds, r_q64, false);
            let excess = pnl.saturating_sub(mul_q64_nearest(leg.risk.delta_usd_q64, ds));
            if excess > worst_excess_q64 {
                worst_excess_q64 = excess;
            }
        }
    }
    if leg.credit_lgd_usd_q64 != 0 {
        let ds_def = -bps_to_q64(1_500);
        let s_node = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(ds_def));
        let pnl = eval_leg_shock_pnl(leg, s_node, ds_def, r_q64, true);
        let excess = pnl.saturating_sub(mul_q64_nearest(leg.risk.delta_usd_q64, ds_def));
        if excess > worst_excess_q64 {
            worst_excess_q64 = excess;
        }
    }
    Ok(worst_excess_q64)
}

#[inline(never)]
fn price_leg_isolated_with_worst_excess_q64(
    leg: &EvaluatedLegRisk,
    worst_excess_q64: i128,
    pool: &OpAmmPoolState,
) -> StructuredResult<i128> {
    let w = PrecomputedPoolWeights::from_pool(pool, false)?;
    let base_q64 = mul_q64_nearest(bps_to_q64(leg.base_spread_bps), leg.notional_usd_q64);
    let adv_q64 = mul_q64_nearest(bps_to_q64(leg.adv_sel_bps), leg.notional_usd_q64);
    let iso_impact_q64 = potential_psi_with_denom_q64(leg.risk, &w, w.iso_two_e_mlp);

    let legs = [*leg];
    let (pin_q64, cliff_q64) = compute_pool_short_pin_and_cliff(&legs, 1, pool)?;
    Ok(base_q64
        .saturating_add(adv_q64)
        .saturating_add(iso_impact_q64)
        .saturating_add(mul_q64_nearest(w.kappa_tail_q64, worst_excess_q64))
        .saturating_add(pin_q64)
        .saturating_add(cliff_q64))
}

/// Price a single leg in isolation without allocating a multi-leg `ShockTableQ64` on the stack.
#[inline(never)]
pub fn price_leg_isolated_q64(
    leg: &EvaluatedLegRisk,
    spot_micro: u64,
    pool: &OpAmmPoolState,
) -> StructuredResult<i128> {
    let worst_excess_q64 =
        eval_leg_isolated_worst_excess_q64(leg, spot_micro, pool.stress_radius_bps)?;
    price_leg_isolated_with_worst_excess_q64(leg, worst_excess_q64, pool)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn price_op_amm_dp_loop(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    stress_radius_bps: u16,
    ctx: &PrecomputedDpContext,
    g0: RiskVectorQ64,
    g0_is_zero: bool,
    psi_g0: i128,
    is_vault_locked: bool,
    out: &mut OpAmmQuoteResult,
) -> StructuredResult<()> {
    let n = legs.len();
    let mut shock_table = ShockTableQ64::ZERO;
    build_shock_table_zero_bs_into(legs, spot_micro, stress_radius_bps, &mut shock_table)?;

    // Convert raw per-leg shock PnL into delta-hedged excess PnL ONCE before the DP loop
    // (reduces 63 * 18 = 1,134 Q64.64 multiplications inside the DP loop down to 6 * 18 = 108).
    let node_count = shock_table.node_count;
    let mut i = 0usize;
    while i < n {
        let leg_delta = legs[i].risk.delta_usd_q64;
        let mut j = 0usize;
        while j < node_count {
            shock_table.shock_pnl_q64[i][j] = shock_table.shock_pnl_q64[i][j]
                .saturating_sub(mul_q64_nearest(leg_delta, shock_table.ds_rel_q64[j]));
            j += 1;
        }
        i += 1;
    }

    let total_states = 1usize << n;
    out.dp_states = [0i128; MAX_DP_STATES];
    let mut cur_eval = RawMaskEval::default();

    let mut mask = 1usize;
    while mask < total_states {
        eval_raw_mask_fast_into(
            mask as u8,
            legs,
            ctx,
            &shock_table,
            g0,
            g0_is_zero,
            psi_g0,
            is_vault_locked,
            &mut cur_eval,
        )?;
        let mut best = cur_eval.raw_spread_q64;
        let mut m = mask;
        while m != 0 {
            let bit = m.trailing_zeros() as usize;
            m &= m - 1;
            let sub = mask ^ (1usize << bit);
            if sub != 0 {
                let req = out.dp_states[sub].saturating_sub(ctx.dp_legs[bit].ext_floor_q64);
                if req > best {
                    best = req;
                }
            }
        }
        out.dp_states[mask] = best;
        mask += 1;
    }

    let final_spread_micro = usd_q64_to_micro_ceil(out.dp_states[total_states - 1]);
    let raw_spread_micro = usd_q64_to_micro_ceil(cur_eval.raw_spread_q64);
    let leg_by_leg_spread_micro = usd_q64_to_micro_ceil(ctx.leg_by_leg_q64);
    let discount_saved_micro = leg_by_leg_spread_micro.saturating_sub(final_spread_micro);

    out.final_spread_micro = final_spread_micro;
    out.raw_spread_micro = raw_spread_micro;
    out.leg_by_leg_spread_micro = leg_by_leg_spread_micro;
    out.discount_saved_micro = discount_saved_micro;
    out.total_notional_micro = usd_q64_to_micro_ceil(cur_eval.total_notional_q64);
    out.pin_risk_micro = usd_q64_to_micro_ceil(cur_eval.pin_usd_q64);
    out.cliff_risk_micro = usd_q64_to_micro_ceil(cur_eval.cliff_usd_q64);
    out.tail_risk_micro = usd_q64_to_micro_ceil(cur_eval.tail_usd_q64);
    out.net_risk_delta = cur_eval.net_risk;
    out.dp_state_count = total_states;
    Ok(())
}

/// Run the full Intent-Aware OP-AMM Bottom-Up Single-Bit-Removal Dominance DP (`H[mask]`)
/// directly into `out` (`0` Black-Scholes evaluations inside the DP loop, `< 4,096 B` stack frame).
#[inline(never)]
pub fn price_op_amm_dp_into(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    pool: &OpAmmPoolState,
    is_vault_locked: bool,
    out: &mut OpAmmQuoteResult,
) -> StructuredResult<()> {
    if pool.is_paused != 0 {
        return Err(StructuredError::PoolPaused);
    }
    let n = legs.len();
    if n == 0 || n > MAX_STRUCTURED_LEGS {
        return Err(StructuredError::InvalidLegCount);
    }

    let mut ctx = PrecomputedDpContext::default();
    precompute_dp_context(legs, spot_micro, pool, &mut ctx)?;

    let g0 = RiskVectorQ64 {
        delta_usd_q64: pool.g0_delta_q64.to_i128(),
        gamma_usd_q64: pool.g0_gamma_q64.to_i128(),
        vega_usd_q64: pool.g0_vega_q64.to_i128(),
        funding_usd_q64: pool.g0_funding_q64.to_i128(),
        jump_usd_q64: pool.g0_jump_q64.to_i128(),
    };
    let g0_is_zero = g0 == RiskVectorQ64::default();
    let psi_g0 = if g0_is_zero {
        0
    } else {
        let (shift_g0, q_u_g0) = eval_quad_shifted_q64(g0, &ctx.weights);
        potential_psi_from_shifted_inv_two_e(shift_g0, q_u_g0, &ctx.weights)
    };

    price_op_amm_dp_loop(
        legs,
        spot_micro,
        pool.stress_radius_bps,
        &ctx,
        g0,
        g0_is_zero,
        psi_g0,
        is_vault_locked,
        out,
    )
}

/// Run the full Intent-Aware OP-AMM Bottom-Up Single-Bit-Removal Dominance DP (`H[mask]`)
/// with `0` Black-Scholes evaluations inside the DP loop!
#[inline(never)]
pub fn price_op_amm_dp(
    legs: &[EvaluatedLegRisk],
    spot_micro: u64,
    pool: &OpAmmPoolState,
    is_vault_locked: bool,
) -> StructuredResult<OpAmmQuoteResult> {
    let mut out = OpAmmQuoteResult::default();
    price_op_amm_dp_into(legs, spot_micro, pool, is_vault_locked, &mut out)?;
    Ok(out)
}

/// Apply an executed OP-AMM trade's signed risk delta to `OpAmmPoolState` (`G1 = G0 - g_net`).
#[inline]
pub fn apply_op_amm_fill(
    pool: &mut OpAmmPoolState,
    quote: &OpAmmQuoteResult,
    spot_micro: u64,
    now_ts_s: i64,
) {
    let g0 = RiskVectorQ64 {
        delta_usd_q64: pool.g0_delta_q64.to_i128(),
        gamma_usd_q64: pool.g0_gamma_q64.to_i128(),
        vega_usd_q64: pool.g0_vega_q64.to_i128(),
        funding_usd_q64: pool.g0_funding_q64.to_i128(),
        jump_usd_q64: pool.g0_jump_q64.to_i128(),
    };
    let g1 = g0.add_scaled(quote.net_risk_delta, -1);
    pool.g0_delta_q64 = meridian_math::AlignedI128::from_i128(g1.delta_usd_q64);
    pool.g0_gamma_q64 = meridian_math::AlignedI128::from_i128(g1.gamma_usd_q64);
    pool.g0_vega_q64 = meridian_math::AlignedI128::from_i128(g1.vega_usd_q64);
    pool.g0_funding_q64 = meridian_math::AlignedI128::from_i128(g1.funding_usd_q64);
    pool.g0_jump_q64 = meridian_math::AlignedI128::from_i128(g1.jump_usd_q64);
    pool.total_notional_underwritten_micro = pool
        .total_notional_underwritten_micro
        .saturating_add(quote.total_notional_micro);
    pool.total_spread_earned_micro = pool
        .total_spread_earned_micro
        .saturating_add(quote.final_spread_micro);
    pool.total_user_discount_micro = pool
        .total_user_discount_micro
        .saturating_add(quote.discount_saved_micro);
    pool.last_spot_micro = spot_micro;
    pool.last_update_ts_s = now_ts_s;
}

/// Deterministic `min(MakerRFQ, OP-AMM)` router comparing an authenticated Ed25519 Maker RFQ
/// quote against the Intent-Aware OP-AMM spread.
#[inline]
pub fn select_best_execution_spread(
    op_amm_spread_micro: u64,
    rfq_quote_spread_micro: Option<u64>,
) -> (u64, u8) {
    match rfq_quote_spread_micro {
        Some(rfq) if rfq < op_amm_spread_micro => (rfq, EXEC_SOURCE_MAKER_RFQ),
        _ => (op_amm_spread_micro, EXEC_SOURCE_OP_AMM),
    }
}

/// Validate a bilateral `StructuredRfqQuoteMsg` against series, taker, side, shares, expiry & nonce.
#[inline]
#[allow(clippy::too_many_arguments)]
pub fn validate_rfq_quote_msg(
    msg: &crate::payloads::StructuredRfqQuoteMsg,
    expected_program_id: &[u8; 32],
    expected_series: &[u8; 32],
    expected_taker: &[u8; 32],
    expected_side: u8,
    requested_shares: u64,
    now_ts_s: i64,
    min_replay_nonce: u64,
) -> StructuredResult<u64> {
    if &msg.domain != crate::payloads::RFQ_DOMAIN_PREFIX {
        return Err(StructuredError::InvalidRfqQuote);
    }
    if &msg.program_id != expected_program_id || &msg.series_pubkey != expected_series {
        return Err(StructuredError::InvalidRfqQuote);
    }
    if msg.taker_pubkey != [0u8; 32] && &msg.taker_pubkey != expected_taker {
        return Err(StructuredError::InvalidRfqQuote);
    }
    if msg.side != expected_side || requested_shares == 0 || msg.shares < requested_shares {
        return Err(StructuredError::InvalidRfqQuote);
    }
    if now_ts_s > msg.expiry_ts_s {
        return Err(StructuredError::RfqExpired);
    }
    if msg.nonce <= min_replay_nonce {
        return Err(StructuredError::RfqReplayNonce);
    }
    Ok(msg.quote_spread_micro)
}

/// Unused helper re-exported cleanly for tests and downstream crates.
#[inline]
pub fn estimate_notional_micro(shares_e6: u64, nav_per_share_micro: u64) -> u64 {
    let q = mul_div_u128_floor(shares_e6 as u128, nav_per_share_micro as u128, MICRO_SCALE);
    if q > (u64::MAX as u128) {
        u64::MAX
    } else {
        q as u64
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{
        TEMPLATE_BASIS_TRADE, TEMPLATE_CLN, TEMPLATE_COUNT, TEMPLATE_DCI,
        TEMPLATE_DELTA_NEUTRAL_YIELD, TEMPLATE_ETN, TEMPLATE_FIXED_YIELD,
        TEMPLATE_LEVERAGED_BOOSTER, TEMPLATE_MBASIS_SOL, TEMPLATE_PPN,
        TEMPLATE_REVERSE_CONVERTIBLE, TEMPLATE_SHARK_FIN, TEMPLATE_SOL_COVERED_CALL,
    };
    use crate::templates::build_template_legs;
    use crate::DISC_OP_AMM_POOL_STATE;
    use bytemuck::Zeroable;
    use meridian_math::AlignedI128;

    const SPOT: u64 = 150_000_000; // $150.00
    const SHARES_100K: u64 = 100_000_000_000; // 100,000 shares @ $1.00 = $100,000

    fn make_pool(skewed: bool) -> OpAmmPoolState {
        let mut pool = OpAmmPoolState::zeroed();
        pool.discriminator = DISC_OP_AMM_POOL_STATE;
        pool.apply_default_risk_params();
        pool.e_mlp_micro = 10_000_000_000_000; // $10M
        pool.rf_rate_q64 = AlignedI128::from_i128(bps_to_q64(500));
        pool.q_yield_q64 = AlignedI128::from_i128(0);
        pool.svi_a_q64 = AlignedI128::from_i128(bps_to_q64(462));
        pool.svi_b_q64 = AlignedI128::from_i128(bps_to_q64(200));
        pool.svi_rho_q64 = AlignedI128::from_i128(-bps_to_q64(2_000));
        pool.svi_m_q64 = AlignedI128::from_i128(0);
        pool.svi_sigma_q64 = AlignedI128::from_i128(bps_to_q64(1_000));
        if skewed {
            pool.g0_delta_q64 = AlignedI128::from_i128(2_000_000i128 * ONE_Q64);
            pool.g0_gamma_q64 = AlignedI128::from_i128(-250_000i128 * ONE_Q64);
            pool.g0_vega_q64 = AlignedI128::from_i128(-300_000i128 * ONE_Q64);
            pool.g0_funding_q64 = AlignedI128::from_i128(-1_200_000i128 * ONE_Q64);
            pool.g0_jump_q64 = AlignedI128::from_i128(-180_000i128 * ONE_Q64);
        }
        pool
    }

    fn template_build_args(tpl: u8) -> (u16, u16, u64, u64, u32, u32) {
        // (perp_mkt, opt_mkt, strike, barrier, coupon_bps, tenor_days)
        match tpl {
            TEMPLATE_MBASIS_SOL => (1, 0, 0, 0, 0, 90),
            TEMPLATE_SOL_AUTOCALLABLE => (1, 2, 160_000_000, 115_000_000, 750, 90),
            TEMPLATE_SOL_COVERED_CALL => (0, 2, 170_000_000, 0, 0, 30),
            TEMPLATE_BASIS_TRADE => (1, 0, 0, 0, 300, 30),
            TEMPLATE_REVERSE_CONVERTIBLE => (0, 2, 135_000_000, 0, 600, 30),
            TEMPLATE_PPN => (0, 2, 195_000_000, 150_000_000, 4_500, 90),
            TEMPLATE_DCI => (0, 2, 165_000_000, 0, 400, 14),
            TEMPLATE_SHARK_FIN => (0, 2, 150_000_000, 185_000_000, 400, 60),
            TEMPLATE_LEVERAGED_BOOSTER => (1, 2, 180_000_000, 130_000_000, 0, 60),
            TEMPLATE_CLN => (0, 2, 350, 2_000, 1_000, 90),
            TEMPLATE_ETN => (9, 0, 0, 0, 0, 365),
            TEMPLATE_RANGE_ACCRUAL => (0, 2, 175_000_000, 130_000_000, 1_000, 30),
            TEMPLATE_FIXED_YIELD => (1, 0, 0, 0, 800, 90),
            TEMPLATE_DELTA_NEUTRAL_YIELD => (1, 2, 175_000_000, 125_000_000, 500, 30),
            _ => unreachable!(),
        }
    }

    #[test]
    fn test_all_14_templates_op_amm_quotes_and_netting_discounts() {
        let pool = make_pool(false);
        let discount_required = [
            TEMPLATE_MBASIS_SOL,
            TEMPLATE_SOL_AUTOCALLABLE,
            TEMPLATE_SOL_COVERED_CALL,
            TEMPLATE_BASIS_TRADE,
            TEMPLATE_PPN,
            TEMPLATE_CLN,
            TEMPLATE_RANGE_ACCRUAL,
            TEMPLATE_FIXED_YIELD,
            TEMPLATE_DELTA_NEUTRAL_YIELD,
        ];

        for tpl in 0..TEMPLATE_COUNT {
            let (perp_m, opt_m, strike, barrier, coupon, tenor) = template_build_args(tpl);
            let (leg_count, legs) = build_template_legs(
                tpl, SPOT, perp_m, opt_m, strike, barrier, coupon, tenor, 7_500,
            )
            .unwrap();
            let (n, eval_legs) = evaluate_series_legs(
                &legs[..leg_count as usize],
                SHARES_100K,
                SPOT,
                barrier,
                &pool,
            )
            .unwrap();
            let q = price_op_amm_dp(&eval_legs[..n], SPOT, &pool, true).unwrap();
            assert!(
                q.final_spread_micro > 0,
                "template {tpl} expected positive OP-AMM spread"
            );
            assert!(
                q.leg_by_leg_spread_micro >= q.final_spread_micro,
                "template {tpl} OP-AMM spread exceeded leg-by-leg"
            );
            if discount_required.contains(&tpl) {
                assert!(
                    q.discount_saved_micro > 0,
                    "template {tpl} expected positive netting discount vs leg-by-leg"
                );
            }
        }
    }

    #[test]
    fn test_all_14_templates_vector_b_dominance_flat_skewed_and_zero_ext_floor() {
        for skewed in [false, true] {
            let pool = make_pool(skewed);
            for zero_ext in [false, true] {
                for tpl in 0..TEMPLATE_COUNT {
                    let (perp_m, opt_m, strike, barrier, coupon, tenor) = template_build_args(tpl);
                    let (leg_count, mut legs) = build_template_legs(
                        tpl, SPOT, perp_m, opt_m, strike, barrier, coupon, tenor, 7_500,
                    )
                    .unwrap();
                    if zero_ext {
                        let mut k = 0usize;
                        while k < leg_count as usize {
                            legs[k].ext_hedge_floor_bps = 0;
                            k += 1;
                        }
                    }
                    let (n, eval_legs) = evaluate_series_legs(
                        &legs[..leg_count as usize],
                        SHARES_100K,
                        SPOT,
                        barrier,
                        &pool,
                    )
                    .unwrap();
                    let dp = price_op_amm_dp(&eval_legs[..n], SPOT, &pool, true).unwrap();
                    let full_mask = (1usize << n) - 1;
                    let h_full = dp.dp_states[full_mask];

                    // Exhaustive 2^k - 2 subset anti-spoof dominance verification:
                    // H[Full] >= H[S] - C_ext_floor(Full \ S)  <=>  EV <= 0.
                    let mut mask = 1usize;
                    while mask < full_mask {
                        let h_s = dp.dp_states[mask];
                        let mut ext_unwind_q64: i128 = 0;
                        let mut i = 0usize;
                        while i < n {
                            if (mask & (1usize << i)) == 0 {
                                ext_unwind_q64 = ext_unwind_q64.saturating_add(mul_q64_nearest(
                                    bps_to_q64(eval_legs[i].ext_hedge_floor_bps),
                                    eval_legs[i].notional_usd_q64,
                                ));
                            }
                            i += 1;
                        }
                        assert!(
                            h_full >= h_s.saturating_sub(ext_unwind_q64),
                            "Vector B violation: tpl={tpl} skewed={skewed} zero_ext={zero_ext} mask={mask}"
                        );
                        mask += 1;
                    }
                }
            }
        }
    }

    #[test]
    fn test_frechet_simplex_fixed_yield_cln_and_shark_fin_risk_decomposition() {
        let pool = make_pool(false);

        // 1. Range Accrual Fréchet-Simplex multi-bucket probability bound & cliff compression
        let (n_ra, legs_ra) = build_template_legs(
            TEMPLATE_RANGE_ACCRUAL,
            SPOT,
            0,
            2,
            175_000_000,
            130_000_000,
            1_000,
            30,
            10_000,
        )
        .unwrap();
        let (_, eval_ra) =
            evaluate_series_legs(&legs_ra[..n_ra as usize], SHARES_100K, SPOT, 130_000_000, &pool)
                .unwrap();
        let full_ra_mask = (1u8 << n_ra) - 1;
        let net_prob = compute_frechet_simplex_net_prob_q64(&eval_ra[..n_ra as usize], full_ra_mask);
        assert!(net_prob > 0 && net_prob <= ONE_Q64);

        let (_, netted_cliff) =
            compute_pool_short_pin_and_cliff(&eval_ra[..n_ra as usize], full_ra_mask, &pool)
                .unwrap();
        let (_, c1) =
            compute_pool_short_pin_and_cliff(&eval_ra[..n_ra as usize], 1u8 << 1, &pool).unwrap();
        let (_, c3) =
            compute_pool_short_pin_and_cliff(&eval_ra[..n_ra as usize], 1u8 << 3, &pool).unwrap();
        assert!(netted_cliff > 0);
        assert!(
            netted_cliff < c1.saturating_add(c3),
            "Fréchet-Simplex must compress multi-bucket digital cliff below independent sum"
        );

        // 2. Fixed-Yield rate-duration + exact 15% basis-leakage on #8 SOL-FUND-SWAP
        let (n_fy, legs_fy) =
            build_template_legs(TEMPLATE_FIXED_YIELD, SPOT, 1, 0, 0, 0, 800, 90, 10_000).unwrap();
        let (_, eval_fy) =
            evaluate_series_legs(&legs_fy[..n_fy as usize], SHARES_100K, SPOT, 0, &pool).unwrap();
        assert_eq!(eval_fy[2].risk.delta_usd_q64, 0);
        assert!(eval_fy[2].rate_duration_shock_usd_q64 > 0);
        let q_fy = price_op_amm_dp(&eval_fy[..n_fy as usize], SPOT, &pool, true).unwrap();
        // Net delta == 0 (100% hedged), net funding == -15% of notional (honest basis leakage)
        assert_eq!(q_fy.net_risk_delta.delta_usd_q64, 0);
        let expected_leakage = mul_q64_nearest(eval_fy[1].risk.funding_usd_q64, bps_to_q64(1_500));
        let diff_funding = q_fy
            .net_risk_delta
            .funding_usd_q64
            .saturating_sub(expected_leakage)
            .abs();
        assert!(diff_funding < ONE_Q64); // Within $1 Q64 rounding on $100k

        // 3. CLN Credit Jump-Hazard & Wrong-Way Shock Table Node
        let (n_cln, legs_cln) =
            build_template_legs(TEMPLATE_CLN, SPOT, 0, 2, 350, 2_000, 1_000, 90, 10_000).unwrap();
        let (_, eval_cln) =
            evaluate_series_legs(&legs_cln[..n_cln as usize], SHARES_100K, SPOT, 2_000, &pool)
                .unwrap();
        assert!(eval_cln[1].credit_lgd_usd_q64 < 0); // User short credit default digital
        assert!(eval_cln[1].risk.delta_usd_q64 > 0); // `[P2-2]` positive wrong-way spot delta
        assert!(eval_cln[1].risk.jump_usd_q64 < 0);
        let tbl = build_shock_table_zero_bs(&eval_cln[..n_cln as usize], SPOT, 2_500).unwrap();
        assert_eq!(tbl.is_credit_default[tbl.node_count - 1], 1);

        // 4. Shark-Fin Knock-Out Adjustment: capped Up-and-Out Call has strictly lower delta & mid
        //    than an uncapped vanilla call at the same strike.
        let (n_sf, legs_sf) = build_template_legs(
            TEMPLATE_SHARK_FIN,
            SPOT,
            0,
            2,
            150_000_000,
            185_000_000,
            400,
            60,
            10_000,
        )
        .unwrap();
        let ko_call =
            evaluate_single_leg(&legs_sf[1], SHARES_100K, SPOT, 185_000_000, &pool).unwrap();
        let mut vanilla_desc = legs_sf[1];
        vanilla_desc.flags &= !LEG_FLAG_IS_KNOCK_OUT;
        let van_call =
            evaluate_single_leg(&vanilla_desc, SHARES_100K, SPOT, 185_000_000, &pool).unwrap();
        assert!(ko_call.mid_usd_q64 > 0 && ko_call.mid_usd_q64 < van_call.mid_usd_q64);
        assert!(
            ko_call.risk.delta_usd_q64 > 0 && ko_call.risk.delta_usd_q64 < van_call.risk.delta_usd_q64
        );
        assert_eq!(n_sf, 3);
    }

    #[test]
    fn test_p1_p2_frechet_simplex_hardening_no_unpaired_or_short_reuse() {
        let pool = make_pool(false);

        // 1. Unpaired long digitals (TEMPLATE_SOL_AUTOCALLABLE legs[3], legs[4]) MUST NOT be reduced
        let (n_ac, legs_ac) = build_template_legs(
            TEMPLATE_SOL_AUTOCALLABLE,
            SPOT,
            1,
            2,
            160_000_000,
            115_000_000,
            750,
            90,
            7_500,
        )
        .unwrap();
        let (_, mut eval_ac) = evaluate_series_legs(
            &legs_ac[..n_ac as usize],
            SHARES_100K,
            SPOT,
            115_000_000,
            &pool,
        )
        .unwrap();
        // Force high digital prices so raw p_sum > 1.0 (1.40) to test anti-spoofing
        eval_ac[3].digital_price_q64 = bps_to_q64(7_000);
        eval_ac[4].digital_price_q64 = bps_to_q64(7_000);
        let (_, c3) = compute_pool_short_pin_and_cliff(&eval_ac[..5], 1u8 << 3, &pool).unwrap();
        let (_, c4) = compute_pool_short_pin_and_cliff(&eval_ac[..5], 1u8 << 4, &pool).unwrap();
        let (_, c_both) =
            compute_pool_short_pin_and_cliff(&eval_ac[..5], (1u8 << 3) | (1u8 << 4), &pool)
                .unwrap();
        assert!(c3 > 0 && c4 > 0);
        assert_eq!(
            c_both,
            c3.saturating_add(c4),
            "unpaired long digitals must receive zero Fréchet cliff reduction"
        );

        // 2. Duplicate identical unpaired long digitals MUST NOT be reduced
        let mut dup_longs = [EvaluatedLegRisk::default(); 2];
        dup_longs[0] = eval_ac[3];
        dup_longs[1] = eval_ac[3];
        let (_, c_dup_0) = compute_pool_short_pin_and_cliff(&dup_longs, 1u8 << 0, &pool).unwrap();
        let (_, c_dup_both) =
            compute_pool_short_pin_and_cliff(&dup_longs, 0b11, &pool).unwrap();
        assert_eq!(c_dup_both, c_dup_0.saturating_mul(2));

        // 3. Short-leg reuse prevention (`used_short_mask`): 2 longs + 1 short pairs at most 1 long!
        let (_, legs_ra) = build_template_legs(
            TEMPLATE_RANGE_ACCRUAL,
            SPOT,
            0,
            2,
            175_000_000,
            130_000_000,
            1_000,
            30,
            10_000,
        )
        .unwrap();
        let (_, eval_ra) =
            evaluate_series_legs(&legs_ra[..5], SHARES_100K, SPOT, 130_000_000, &pool).unwrap();
        let mut two_longs_one_short = [EvaluatedLegRisk::default(); 3];
        two_longs_one_short[0] = eval_ra[1]; // Long K=130, tau/2
        two_longs_one_short[1] = eval_ra[1]; // Duplicate Long K=130, tau/2
        two_longs_one_short[2] = eval_ra[2]; // Single Short K=175, tau/2

        let (_, c_single_raw) =
            compute_pool_short_pin_and_cliff(&two_longs_one_short, 1u8 << 0, &pool).unwrap();
        let (_, c_one_paired) =
            compute_pool_short_pin_and_cliff(&two_longs_one_short, 0b101, &pool).unwrap();
        let (_, c_two_longs_one_short) =
            compute_pool_short_pin_and_cliff(&two_longs_one_short, 0b111, &pool).unwrap();
        assert!(c_one_paired < c_single_raw);
        assert_eq!(
            c_two_longs_one_short,
            c_one_paired.saturating_add(c_single_raw),
            "second long digital must NOT reuse the already-paired short digital"
        );

        // 4. Overlapping/identical paired buckets at same tenor MUST NOT trigger sum(P) <= 1.0 scaling
        let mut overlap_pairs = [EvaluatedLegRisk::default(); 4];
        overlap_pairs[0] = eval_ra[1];
        overlap_pairs[1] = eval_ra[2];
        overlap_pairs[2] = eval_ra[1];
        overlap_pairs[3] = eval_ra[2];
        // Synthetic probabilities so each pair has p_net = 0.70 (sum = 1.40 > 1.0)
        overlap_pairs[0].digital_price_q64 = bps_to_q64(8_000);
        overlap_pairs[1].digital_price_q64 = bps_to_q64(1_000);
        overlap_pairs[2].digital_price_q64 = bps_to_q64(8_000);
        overlap_pairs[3].digital_price_q64 = bps_to_q64(1_000);
        let (_, c_pair_one) =
            compute_pool_short_pin_and_cliff(&overlap_pairs, 0b0011, &pool).unwrap();
        let (_, c_overlap_both) =
            compute_pool_short_pin_and_cliff(&overlap_pairs, 0b1111, &pool).unwrap();
        assert_eq!(
            c_overlap_both,
            c_pair_one.saturating_mul(2),
            "identical overlapping paired buckets must NOT receive Fréchet sum(P)<=1 scaling"
        );

        // 5. Same-tenor pairwise-disjoint paired buckets `[100, 140]` and `[140, 180]` DO trigger
        //    Fréchet `sum(p_net) <= 1.0` normalization when `sum(p_net) > 1.0`
        let mut disjoint_pairs = overlap_pairs;
        disjoint_pairs[0].strike_q64 = micro_to_usd_q64(100_000_000);
        disjoint_pairs[1].strike_q64 = micro_to_usd_q64(140_000_000);
        disjoint_pairs[2].strike_q64 = micro_to_usd_q64(140_000_000);
        disjoint_pairs[3].strike_q64 = micro_to_usd_q64(180_000_000);
        let (_, c_disjoint_a) =
            compute_pool_short_pin_and_cliff(&disjoint_pairs, 0b0011, &pool).unwrap();
        let (_, c_disjoint_b) =
            compute_pool_short_pin_and_cliff(&disjoint_pairs, 0b1100, &pool).unwrap();
        let (_, c_disjoint_both) =
            compute_pool_short_pin_and_cliff(&disjoint_pairs, 0b1111, &pool).unwrap();
        assert!(
            c_disjoint_both < c_disjoint_a.saturating_add(c_disjoint_b),
            "same-tenor pairwise-disjoint paired range buckets must apply Fréchet normalization"
        );
    }

    #[test]
    fn test_p2_shark_fin_ko_kink_node_and_evaluate_series_legs_into() {
        let pool = make_pool(false);
        let (n_sf, legs_sf) = build_template_legs(
            TEMPLATE_SHARK_FIN,
            SPOT,
            0,
            2,
            150_000_000,
            185_000_000,
            400,
            60,
            10_000,
        )
        .unwrap();

        let ko_call =
            evaluate_single_leg(&legs_sf[1], SHARES_100K, SPOT, 185_000_000, &pool).unwrap();
        assert_eq!(ko_call.ko_barrier_q64, micro_to_usd_q64(185_000_000));

        // 1. Shock table includes the `(0.9995*H, 1.0005*H)` KO barrier kink nodes
        let mut tbl = ShockTableQ64::ZERO;
        build_shock_table_zero_bs_into(&[ko_call], SPOT, 2_500, &mut tbl).unwrap();
        let expected_h_lo = mul_q64_nearest(ko_call.ko_barrier_q64, bps_to_q64(9_995));
        let expected_h_hi = mul_q64_nearest(ko_call.ko_barrier_q64, bps_to_q64(10_005));
        let mut found_lo = false;
        let mut found_hi = false;
        let mut idx = 0usize;
        while idx < tbl.node_count {
            if tbl.spot_nodes_q64[idx] == expected_h_lo {
                found_lo = true;
            }
            if tbl.spot_nodes_q64[idx] == expected_h_hi {
                found_hi = true;
            }
            idx += 1;
        }
        assert!(found_lo && found_hi, "KO barrier kink nodes missing from shock table");

        // 2. Isolated eval captures peak pre-KO payoff right below $185 (missed by base grid)
        let iso_with_ko = eval_leg_isolated_worst_excess_q64(&ko_call, SPOT, 2_500).unwrap();
        let s0_q64 = micro_to_usd_q64(SPOT);
        let r_q64 = bps_to_q64(2_500);
        let half_r_q64 = r_q64 >> 1;
        let mut base_only_worst: i128 = 0;
        for ds in [-r_q64, -half_r_q64, 0, half_r_q64, r_q64] {
            let s_node = mul_q64_nearest(s0_q64, ONE_Q64.saturating_add(ds));
            let pnl = eval_leg_shock_pnl(&ko_call, s_node, ds, r_q64, false);
            let excess = pnl.saturating_sub(mul_q64_nearest(ko_call.risk.delta_usd_q64, ds));
            if excess > base_only_worst {
                base_only_worst = excess;
            }
        }
        assert!(
            iso_with_ko > base_only_worst,
            "Shark-Fin KO kink node must capture peak payoff strictly above base-grid worst excess"
        );

        // 3. `evaluate_series_legs_into` matches `evaluate_series_legs` and zeroes trailing slots
        let mut series = StructuredNoteSeries::zeroed();
        series.leg_count = n_sf;
        series.legs = legs_sf;
        series.barrier_ki_micro = 185_000_000;
        let (n_val, eval_val) = evaluate_series_legs(
            &legs_sf[..n_sf as usize],
            SHARES_100K,
            SPOT,
            185_000_000,
            &pool,
        )
        .unwrap();
        let mut out_into = [ko_call; MAX_STRUCTURED_LEGS]; // pre-fill with non-zero sentinel
        let n_into =
            evaluate_series_legs_into(&series, &pool, SHARES_100K, SPOT, &mut out_into).unwrap();
        assert_eq!(n_into, n_val);
        assert_eq!(&out_into[..n_into], &eval_val[..n_val]);
        let mut k = n_into;
        while k < MAX_STRUCTURED_LEGS {
            assert_eq!(out_into[k], EvaluatedLegRisk::default());
            k += 1;
        }
    }

    #[test]
    fn test_r2_dynamic_live_tau_digital_cliff_freeze_and_frechet_simplex_edge_cases() {
        let pool = make_pool(false);
        let t0: i64 = 1_700_000_000;
        let day: i64 = 86_400;

        // 1. `[R2-P1-2]` Dynamic live remaining tau triggers `DigitalCliffFreeze` (< 30m)
        //    on Autocallable approaching Q1 observation, and `SeriesNotActive` at/after expiry!
        let (n_ac, legs_ac) = build_template_legs(
            TEMPLATE_SOL_AUTOCALLABLE,
            SPOT,
            1,
            2,
            160_000_000,
            115_000_000,
            750,
            90,
            7_500,
        )
        .unwrap();
        let mut series = StructuredNoteSeries::zeroed();
        series.leg_count = n_ac;
        series.legs = legs_ac;
        crate::templates::configure_series_for_template(
            &mut series,
            TEMPLATE_SOL_AUTOCALLABLE,
            t0,
            t0 + 90 * day,
            7 * day,
            160_000_000,
            115_000_000,
            750,
            2,
        )
        .unwrap();

        // 15 minutes before Q1 observation => Q1 digital leg tau < 30m => DigitalCliffFreeze!
        let mut eval_near_q1 = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
        let n1 = evaluate_series_legs_at_time_into(
            &series,
            &pool,
            SHARES_100K,
            SPOT,
            series.next_obs_ts_s - 900,
            &mut eval_near_q1,
        )
        .unwrap();
        assert_eq!(n1, n_ac as usize);
        assert!(eval_near_q1[3].tau_days_e4 < 200);
        assert_eq!(
            price_op_amm_dp(&eval_near_q1[..n1], SPOT, &pool, true),
            Err(StructuredError::DigitalCliffFreeze)
        );

        // 2 hours before Q1 observation => allowed!
        let mut eval_ok = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
        let n2 = evaluate_series_legs_at_time_into(
            &series,
            &pool,
            SHARES_100K,
            SPOT,
            series.next_obs_ts_s - 7_200,
            &mut eval_ok,
        )
        .unwrap();
        assert!(price_op_amm_dp(&eval_ok[..n2], SPOT, &pool, true).is_ok());

        // At/after expiry => SeriesNotActive!
        let mut eval_exp = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
        assert_eq!(
            evaluate_series_legs_at_time_into(
                &series,
                &pool,
                SHARES_100K,
                SPOT,
                series.expiry_ts_s,
                &mut eval_exp,
            ),
            Err(StructuredError::SeriesNotActive)
        );

        // 2. `[R2-P2-1]` Fréchet-Simplex partial short-leg split: tiny 10% short digital MUST keep
        //    90% unmatched cliff at 0% reduction and MUST NOT trigger group sum(p_net) <= 1.0 scaling!
        let (_, legs_ra) = build_template_legs(
            TEMPLATE_RANGE_ACCRUAL,
            SPOT,
            0,
            2,
            175_000_000,
            130_000_000,
            1_000,
            30,
            10_000,
        )
        .unwrap();
        let (_, eval_ra) =
            evaluate_series_legs(&legs_ra[..5], SHARES_100K, SPOT, 130_000_000, &pool).unwrap();

        let mut partial_pair = [EvaluatedLegRisk::default(); 4];
        partial_pair[0] = eval_ra[1]; // Long K=100, qty = Q
        partial_pair[1] = eval_ra[2]; // Short K=140, qty = -0.1*Q (NOT fully capped!)
        partial_pair[2] = eval_ra[1]; // Long K=140, qty = Q
        partial_pair[3] = eval_ra[2]; // Short K=180, qty = -Q (fully capped)
        partial_pair[0].strike_q64 = micro_to_usd_q64(100_000_000);
        partial_pair[1].strike_q64 = micro_to_usd_q64(140_000_000);
        partial_pair[1].qty_q64 = -(partial_pair[0].qty_q64 / 10);
        partial_pair[2].strike_q64 = micro_to_usd_q64(140_000_000);
        partial_pair[3].strike_q64 = micro_to_usd_q64(180_000_000);
        partial_pair[0].digital_price_q64 = bps_to_q64(8_000);
        partial_pair[1].digital_price_q64 = bps_to_q64(6_000); // eff_short_p = 0.06 > 0.04 so pair[0] pairs with pair[1]
        partial_pair[2].digital_price_q64 = bps_to_q64(8_000);
        partial_pair[3].digital_price_q64 = bps_to_q64(400); // eff_short_p = 0.04 < 0.06 so pair[2] keeps pair[3]

        let (_, c_part_a) =
            compute_pool_short_pin_and_cliff(&partial_pair, 0b0011, &pool).unwrap();
        let (_, c_part_b) =
            compute_pool_short_pin_and_cliff(&partial_pair, 0b1100, &pool).unwrap();
        let (_, c_part_both) =
            compute_pool_short_pin_and_cliff(&partial_pair, 0b1111, &pool).unwrap();
        // Because bucket A is NOT fully capped, group scaling MUST NOT fire!
        assert_eq!(
            c_part_both,
            c_part_a.saturating_add(c_part_b),
            "partially-capped range bucket must NOT trigger Fréchet group scaling"
        );
        // And 90% unmatched cliff stays unreduced: c_part_a >= 95% of raw single long cliff!
        let (_, c_long_raw) =
            compute_pool_short_pin_and_cliff(&partial_pair, 0b0001, &pool).unwrap();
        assert!(
            c_part_a >= mul_q64_nearest(c_long_raw, bps_to_q64(9_500)),
            "unmatched 90% of partially-paired long digital must keep 0% reduction"
        );

        // 3. `[R2-P2-1]` Opposite-direction buckets meeting at shared closed boundary `S == 140`
        //    ((100, 140] and [140, 180)) MUST NOT trigger group scaling, whereas strictly separated
        //    ((100, 139] and [141, 180)) DO trigger group scaling!
        let mut opp_touch = [EvaluatedLegRisk::default(); 4];
        opp_touch[0] = eval_ra[1]; // Below bucket: Long(S <= 140)
        opp_touch[1] = eval_ra[2]; // Below bucket: Short(S <= 100)
        opp_touch[0].flags &= !LEG_FLAG_IS_ABOVE_DIG;
        opp_touch[1].flags &= !LEG_FLAG_IS_ABOVE_DIG;
        opp_touch[0].strike_q64 = micro_to_usd_q64(140_000_000);
        opp_touch[1].strike_q64 = micro_to_usd_q64(100_000_000);
        opp_touch[2] = eval_ra[1]; // Above bucket: Long(S >= 140)
        opp_touch[3] = eval_ra[2]; // Above bucket: Short(S >= 180)
        opp_touch[2].strike_q64 = micro_to_usd_q64(140_000_000);
        opp_touch[3].strike_q64 = micro_to_usd_q64(180_000_000);
        opp_touch[0].digital_price_q64 = bps_to_q64(8_000);
        opp_touch[1].digital_price_q64 = bps_to_q64(1_000);
        opp_touch[2].digital_price_q64 = bps_to_q64(8_000);
        opp_touch[3].digital_price_q64 = bps_to_q64(1_000);

        let (_, c_opp_a) = compute_pool_short_pin_and_cliff(&opp_touch, 0b0011, &pool).unwrap();
        let (_, c_opp_b) = compute_pool_short_pin_and_cliff(&opp_touch, 0b1100, &pool).unwrap();
        let (_, c_opp_touch) = compute_pool_short_pin_and_cliff(&opp_touch, 0b1111, &pool).unwrap();
        assert_eq!(
            c_opp_touch,
            c_opp_a.saturating_add(c_opp_b),
            "opposite-direction buckets touching at S==140 must NOT get group scaling"
        );

        let mut opp_sep = opp_touch;
        opp_sep[0].strike_q64 = micro_to_usd_q64(139_000_000);
        opp_sep[2].strike_q64 = micro_to_usd_q64(141_000_000);
        let (_, c_sep_a) = compute_pool_short_pin_and_cliff(&opp_sep, 0b0011, &pool).unwrap();
        let (_, c_sep_b) = compute_pool_short_pin_and_cliff(&opp_sep, 0b1100, &pool).unwrap();
        let (_, c_sep_both) = compute_pool_short_pin_and_cliff(&opp_sep, 0b1111, &pool).unwrap();
        assert!(
            c_sep_both < c_sep_a.saturating_add(c_sep_b),
            "strictly separated opposite-direction buckets must apply Fréchet group scaling"
        );
    }

    #[test]
    fn test_stage1_round3_1day_autocallable_and_range_accrual_q1_digital_cliff_freeze() {
        let pool = make_pool(false);
        let t0: i64 = 1_700_000_000;
        let day: i64 = 86_400;

        // 1. 1-day Autocallable: Q1 at t0 + 12h => 15m before Q1 triggers DigitalCliffFreeze!
        let (n_ac, legs_ac) = build_template_legs(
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
        let mut ac = StructuredNoteSeries::zeroed();
        ac.leg_count = n_ac;
        ac.legs = legs_ac;
        crate::templates::configure_series_for_template(
            &mut ac,
            TEMPLATE_SOL_AUTOCALLABLE,
            t0,
            t0 + day,
            day,
            160_000_000,
            115_000_000,
            750,
            2,
        )
        .unwrap();
        assert_eq!(ac.legs[3].tau_days_e4, 5_000);
        let mut eval_buf = [EvaluatedLegRisk::default(); MAX_STRUCTURED_LEGS];
        let n1 = evaluate_series_legs_at_time_into(
            &ac,
            &pool,
            SHARES_100K,
            SPOT,
            ac.next_obs_ts_s - 900,
            &mut eval_buf,
        )
        .unwrap();
        assert!(eval_buf[3].tau_days_e4 < 200);
        assert_eq!(
            price_op_amm_dp(&eval_buf[..n1], SPOT, &pool, true),
            Err(StructuredError::DigitalCliffFreeze)
        );
        // Also verify legacy 1-day series where legs[3].tau_days_e4 == full_tenor_e4 (10_000)
        ac.legs[3].tau_days_e4 = 10_000;
        let n1_legacy = evaluate_series_legs_at_time_into(
            &ac,
            &pool,
            SHARES_100K,
            SPOT,
            ac.next_obs_ts_s - 900,
            &mut eval_buf,
        )
        .unwrap();
        assert!(eval_buf[3].tau_days_e4 < 200);
        assert_eq!(
            price_op_amm_dp(&eval_buf[..n1_legacy], SPOT, &pool, true),
            Err(StructuredError::DigitalCliffFreeze)
        );
        // 2 hours before Q1 => succeeds!
        let n1_ok = evaluate_series_legs_at_time_into(
            &ac,
            &pool,
            SHARES_100K,
            SPOT,
            ac.next_obs_ts_s - 7_200,
            &mut eval_buf,
        )
        .unwrap();
        assert!(price_op_amm_dp(&eval_buf[..n1_ok], SPOT, &pool, true).is_ok());

        // 2. 1-day Range Accrual: Q1 at t0 + 12h => 15m before Q1 triggers DigitalCliffFreeze!
        let (n_ra, legs_ra) = build_template_legs(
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
        let mut ra = StructuredNoteSeries::zeroed();
        ra.leg_count = n_ra;
        ra.legs = legs_ra;
        crate::templates::configure_series_for_template(
            &mut ra,
            TEMPLATE_RANGE_ACCRUAL,
            t0,
            t0 + day,
            day,
            175_000_000,
            130_000_000,
            1_000,
            2,
        )
        .unwrap();
        assert_eq!(ra.legs[1].tau_days_e4, 5_000);
        assert_eq!(ra.legs[2].tau_days_e4, 5_000);
        let n2 = evaluate_series_legs_at_time_into(
            &ra,
            &pool,
            SHARES_100K,
            SPOT,
            ra.next_obs_ts_s - 900,
            &mut eval_buf,
        )
        .unwrap();
        assert!(eval_buf[1].tau_days_e4 < 200);
        assert!(eval_buf[2].tau_days_e4 < 200);
        assert_eq!(
            price_op_amm_dp(&eval_buf[..n2], SPOT, &pool, true),
            Err(StructuredError::DigitalCliffFreeze)
        );
        // Also verify legacy 1-day Range Accrual where legs[1..=2].tau_days_e4 == full_tenor_e4 (10_000)
        ra.legs[1].tau_days_e4 = 10_000;
        ra.legs[2].tau_days_e4 = 10_000;
        let n2_legacy = evaluate_series_legs_at_time_into(
            &ra,
            &pool,
            SHARES_100K,
            SPOT,
            ra.next_obs_ts_s - 900,
            &mut eval_buf,
        )
        .unwrap();
        assert!(eval_buf[1].tau_days_e4 < 200);
        assert!(eval_buf[2].tau_days_e4 < 200);
        assert_eq!(
            price_op_amm_dp(&eval_buf[..n2_legacy], SPOT, &pool, true),
            Err(StructuredError::DigitalCliffFreeze)
        );
        // 2 hours before Q1 => succeeds!
        let n2_ok = evaluate_series_legs_at_time_into(
            &ra,
            &pool,
            SHARES_100K,
            SPOT,
            ra.next_obs_ts_s - 7_200,
            &mut eval_buf,
        )
        .unwrap();
        assert!(price_op_amm_dp(&eval_buf[..n2_ok], SPOT, &pool, true).is_ok());
    }
}
