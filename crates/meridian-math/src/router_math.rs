//! Fee-Adjusted Hybrid Single-Slab CLOB + `pm-AMM` Marginal Price Alignment & Telescoping
//! Closed-Form Tick-Stepping Math (`02-quant-whitepaper.md` Section 2).

use crate::gaussian::{normal_pdf_cdf_q64, normal_ppf_q64};
use crate::pm_amm::optimal_reserves_q64;
use crate::q64::{div_q64_ceil, div_q64_floor, mul_q64_ceil, mul_q64_floor, MAX_Z_Q64, ONE_Q64};

/// Exact all-in marginal `USDC` Ask price per `YES` share bought from the `pm-AMM` via atomic Mint-and-Swap:
///   $$P_{\text{amm}}^{\text{ask,eff}}(z, f_{\text{dyn}}) = \frac{\Phi(z)}{1 - f_{\text{dyn}}(1 - \Phi(z))} \in (\Phi(z), 1)$$
#[inline(never)]
pub fn amm_effective_ask_price_q64(z_q64: i128, f_dyn_q64: i128) -> i128 {
    let (_, cdf_pos, cdf_neg) = normal_pdf_cdf_q64(z_q64);
    let denom = ONE_Q64 - mul_q64_floor(f_dyn_q64.clamp(0, ONE_Q64 - 1), cdf_neg);
    div_q64_ceil(cdf_pos, denom.max(1)).min(ONE_Q64 - 1)
}

/// Exact all-in marginal `USDC` Bid price per `YES` share sold into the `pm-AMM` via Swap-and-Merge:
///   $$P_{\text{amm}}^{\text{bid,eff}}(z, f_{\text{dyn}}) = \frac{(1 - f_{\text{dyn}})\Phi(z)}{1 - f_{\text{dyn}}\Phi(z)} \in (0, \Phi(z))$$
#[inline(never)]
pub fn amm_effective_bid_price_q64(z_q64: i128, f_dyn_q64: i128) -> i128 {
    let (_, cdf_pos, _) = normal_pdf_cdf_q64(z_q64);
    let f = f_dyn_q64.clamp(0, ONE_Q64 - 1);
    let num = mul_q64_floor(ONE_Q64 - f, cdf_pos);
    let den = ONE_Q64 - mul_q64_ceil(f, cdf_pos);
    div_q64_floor(num, den.max(1)).max(1)
}

/// Compute the unique, strictly monotonic target Gaussian score $z_{\text{target}}(P_{\text{tick}}, f_{\text{dyn}}, \tau_{\text{taker}})$
/// where the `pm-AMM` all-in marginal Ask price equals a resting CLOB Ask at tick $P_{\text{tick}}$:
///   $$P_{\text{clob}}^{\text{eff}} = P_{\text{tick}}(1 + \tau_{\text{taker}}), \qquad \Phi(z_{\text{target}}) = \frac{(1 - f_{\text{dyn}})\,P_{\text{clob}}^{\text{eff}}}{1 - f_{\text{dyn}}\,P_{\text{clob}}^{\text{eff}}}$$
#[inline(never)]
pub fn amm_target_score_for_clob_ask_q64(
    p_tick_q64: i128,
    f_dyn_q64: i128,
    tau_taker_q64: i128,
) -> i128 {
    let f = f_dyn_q64.clamp(0, ONE_Q64 - 1);
    let p_clob_eff = mul_q64_floor(p_tick_q64, ONE_Q64 + tau_taker_q64.max(0)).min(ONE_Q64 - 19);
    let num = mul_q64_floor(ONE_Q64 - f, p_clob_eff);
    let den = ONE_Q64 - mul_q64_ceil(f, p_clob_eff);
    let target_cdf = div_q64_floor(num, den.max(1));
    normal_ppf_q64(target_cdf)
}

/// Compute the unique, strictly monotonic target Gaussian score $z_{\text{target}}(P_{\text{tick}}, f_{\text{dyn}}, \tau_{\text{taker}})$
/// where the `pm-AMM` all-in marginal Bid price equals a resting CLOB Bid at tick $P_{\text{tick}}$:
///   $$P_{\text{clob}}^{\text{bid,eff}} = P_{\text{tick}}(1 - \tau_{\text{taker}}), \qquad \Phi(z_{\text{target}}) = \frac{P_{\text{clob}}^{\text{bid,eff}}}{1 - f_{\text{dyn}}(1 - P_{\text{clob}}^{\text{bid,eff}})}$$
#[inline(never)]
pub fn amm_target_score_for_clob_bid_q64(
    p_tick_q64: i128,
    f_dyn_q64: i128,
    tau_taker_q64: i128,
) -> i128 {
    let f = f_dyn_q64.clamp(0, ONE_Q64 - 1);
    let p_clob_eff = mul_q64_ceil(p_tick_q64, ONE_Q64 - tau_taker_q64.max(0)).max(19);
    let den = ONE_Q64 - mul_q64_floor(f, ONE_Q64 - p_clob_eff);
    let target_cdf = div_q64_ceil(p_clob_eff, den.max(1));
    normal_ppf_q64(target_cdf)
}

/// Closed-form `O(1)` tick-stepping capacity when a Taker **Buy `YES`** sweeps the `pm-AMM` segment
/// from current state `(x_curr_q64, y_curr_q64)` up to target score `z_target_q64` (Theorem 2.1, `01c` / `02`).
///
/// Requires **ZERO Newton-Raphson iterations**:
/// 1. Evaluates closed-form `(x_target, y_target) = optimal_reserves_q64(z_target, l_q64)`.
/// 2. Net `NO` reserve added to pool is `dy_net = y_target - y_curr`; gross `USDC` minted into pairs is
///    `usdc_gross = ceil(dy_net / (1 - f_dyn))`.
/// 3. Total `YES` delivered to taker is `yes_out = usdc_gross + (x_curr - x_target)`.
///
/// Returns `(x_target_q64, y_target_q64, yes_out_q64, usdc_gross_q64)`.
#[inline(never)]
pub fn segment_buy_yes_capacity_q64(
    x_curr_q64: i128,
    y_curr_q64: i128,
    z_target_q64: i128,
    l_q64: i128,
    f_dyn_q64: i128,
) -> (i128, i128, i128, i128) {
    let z_t = z_target_q64.clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let (x_target, y_target) = optimal_reserves_q64(z_t, l_q64);
    if y_target <= y_curr_q64 || x_target >= x_curr_q64 {
        return (x_curr_q64, y_curr_q64, 0, 0);
    }
    let dy_net = y_target - y_curr_q64;
    let dx_released = x_curr_q64 - x_target;
    let one_minus_f = (ONE_Q64 - f_dyn_q64.clamp(0, ONE_Q64 - 1)).max(1);
    let usdc_gross = div_q64_ceil(dy_net, one_minus_f);
    let yes_out = usdc_gross.saturating_add(dx_released);
    (x_target, y_target, yes_out, usdc_gross)
}

/// Closed-form `O(1)` tick-stepping capacity when a Taker **Sell `YES`** (equivalent to Buy `NO`)
/// sweeps the `pm-AMM` segment down to `z_target_q64`.
///
/// Returns `(x_target_q64, y_target_q64, yes_in_gross_q64, usdc_proceeds_q64)`.
#[inline(never)]
pub fn segment_sell_yes_capacity_q64(
    x_curr_q64: i128,
    y_curr_q64: i128,
    z_target_q64: i128,
    l_q64: i128,
    f_dyn_q64: i128,
) -> (i128, i128, i128, i128) {
    let z_t = z_target_q64.clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let (x_target, y_target) = optimal_reserves_q64(z_t, l_q64);
    if x_target <= x_curr_q64 || y_target >= y_curr_q64 {
        return (x_curr_q64, y_curr_q64, 0, 0);
    }
    let dx_net = x_target - x_curr_q64;
    let dy_released = y_curr_q64 - y_target;
    let one_minus_f = (ONE_Q64 - f_dyn_q64.clamp(0, ONE_Q64 - 1)).max(1);
    let dx_swapped_gross = div_q64_ceil(dx_net, one_minus_f);
    // Taker provides `dx_swapped_gross + dy_released` YES tokens; `dx_swapped_gross` is swapped for
    // `dy_released` NO tokens, which merge with the remaining `dy_released` YES tokens into `dy_released` USDC!
    let yes_in_gross = dx_swapped_gross.saturating_add(dy_released);
    (x_target, y_target, yes_in_gross, dy_released)
}

/// Exact level-curve `O(1)` lot capacity (`~25 CUs`) to step an `OR-pm-AMM` (or standard `pm-AMM`)
/// from `z_curr_q64` to `z_target_q64` along any oracle offset $\delta$:
/// since exact Mint-and-Swap / Swap-and-Merge satisfy $\Delta\tilde{d} = \pm d$ identically,
/// `cap_lots_q64 = ceil(L * |z_target - z_curr|)`.
#[inline(never)]
pub const fn segment_score_step_lots_q64(
    z_curr_q64: i128,
    z_target_q64: i128,
    l_q64: i128,
) -> i128 {
    let l = if l_q64 > 0 { l_q64 } else { 0 };
    let dz = z_target_q64.saturating_sub(z_curr_q64).saturating_abs();
    mul_q64_ceil(l, dz)
}
