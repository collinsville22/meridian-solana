//! Native Tranched Collar Outcome Leverage (Zero-Bad-Debt Decomposition of `$1.00 USDC`),
//! Dynamic Strike-Floor Drift $p_{\text{floor}}(t)$, and Junior Tail Vault Cluster Caps.

use crate::i256::mul_div_u128_floor;
use crate::q64::{
    bps_to_q64, div_q64_ceil, div_q64_floor, mul_q64_floor, MIN_TAU_EFF_SECONDS, ONE_Q64,
};

/// Maximum legal order / collar notional size (`1_000_000_000` lots = `$1B` binary par).
/// Guarantees `lots * 1_000_000 <= 10^15 < i64::MAX` (`9.22e18`), eliminating `u64 as i64` sign-wrap (`[P0-1]`).
pub const MAX_COLLAR_LOTS: u64 = 1_000_000_000;

/// Physically backed 3-tranche decomposition of a Leveraged Binary Outcome position (`$1.00 = 1_000_000 micro-USDC` per pair).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct TranchedCollarQuote {
    pub lots: u64,
    pub c_trader_micro: u64,
    pub c_tail_micro: u64,
    pub c_short_micro: u64,
    pub floor_bps: u16,
    pub liq_trigger_bps: u16,
}

/// Decompose `notional_lots` of a binary outcome at `entry_price_bps` (`1..=9999`) with strike floor `floor_bps`
/// (`0 < floor_bps < entry_price_bps`) into three mutually exclusive, 100% physically backed USDC tranches:
///   $$c_{\text{trader}} + c_{\text{tail}} + c_{\text{short}} \equiv \text{lots} \times 1,000,000\text{ }\mu\text{USDC}$$
#[inline(never)]
pub const fn decompose_tranched_collar_micro(
    notional_lots: u64,
    entry_price_bps: u16,
    floor_bps: u16,
    liq_buffer_bps: u16,
) -> Option<TranchedCollarQuote> {
    if notional_lots == 0
        || notional_lots > MAX_COLLAR_LOTS
        || entry_price_bps == 0
        || entry_price_bps >= 10_000
        || floor_bps == 0
        || floor_bps >= entry_price_bps
    {
        return None;
    }
    let liq_trigger_bps = floor_bps.saturating_add(liq_buffer_bps);
    if liq_trigger_bps >= entry_price_bps {
        return None;
    }

    let c_trader_per_lot = ((entry_price_bps - floor_bps) as u64) * 100;
    let c_tail_per_lot = (floor_bps as u64) * 100;
    let c_short_per_lot = ((10_000 - entry_price_bps) as u64) * 100;

    // Exact $1.00 = 1,000,000 micro-USDC per lot invariant
    if c_trader_per_lot + c_tail_per_lot + c_short_per_lot != 1_000_000 {
        return None;
    }

    let Some(c_trader_micro) = notional_lots.checked_mul(c_trader_per_lot) else {
        return None;
    };
    let Some(c_tail_micro) = notional_lots.checked_mul(c_tail_per_lot) else {
        return None;
    };
    let Some(c_short_micro) = notional_lots.checked_mul(c_short_per_lot) else {
        return None;
    };
    let Some(sum_two) = c_trader_micro.checked_add(c_tail_micro) else {
        return None;
    };
    let Some(total_micro) = sum_two.checked_add(c_short_micro) else {
        return None;
    };
    if total_micro > (i64::MAX as u64) {
        return None;
    }

    Some(TranchedCollarQuote {
        lots: notional_lots,
        c_trader_micro,
        c_tail_micro,
        c_short_micro,
        floor_bps,
        liq_trigger_bps,
    })
}

/// Lazily accrue jump-hazard tail funding from `c_trader_micro` to `c_tail_micro`, drifting
/// `floor_bps(t)` and `liq_trigger_bps(t)` upward while preserving $c_{\text{trader}}(t) + c_{\text{tail}}(t) \equiv \text{const}$
/// to `0 micro-USDC` (`02-quant-whitepaper.md` Section 3.1, `[P1-1]` ratchet-free floor division).
#[inline(never)]
pub const fn accrue_tail_funding_drift_bps(
    lots: u64,
    initial_floor_bps: u16,
    trader_coll_micro: u64,
    tail_debt_micro: u64,
    cum_tail_now_q64: i128,
    cum_tail_last_q64: i128,
    liq_buffer_bps: u16,
) -> (u64, u64, u16, u16) {
    if lots == 0 || cum_tail_now_q64 <= cum_tail_last_q64 {
        let liq_bps = initial_floor_bps.saturating_add(liq_buffer_bps);
        let clamped_liq = if liq_bps > 9_999 { 9_999 } else { liq_bps };
        return (
            trader_coll_micro,
            tail_debt_micro,
            initial_floor_bps,
            clamped_liq,
        );
    }
    let delta_idx_q64 = cum_tail_now_q64.saturating_sub(cum_tail_last_q64);
    let accrued_raw = mul_q64_floor((tail_debt_micro as i128) << 64, delta_idx_q64) >> 64;
    let accrued_micro = if accrued_raw <= 0 {
        0u64
    } else if (accrued_raw as u128) > (trader_coll_micro as u128) {
        trader_coll_micro
    } else {
        accrued_raw as u64
    };

    let new_trader_micro = trader_coll_micro - accrued_micro;
    let new_tail_micro = tail_debt_micro.saturating_add(accrued_micro);
    let raw_denom = lots.saturating_mul(100);
    let denom = if raw_denom == 0 { 1 } else { raw_denom };
    let floor_div = new_tail_micro / denom;
    let base_floor = if floor_div < (initial_floor_bps as u64) {
        initial_floor_bps as u64
    } else {
        floor_div
    };
    let new_floor_bps = if base_floor > 9_999 {
        9_999u16
    } else {
        base_floor as u16
    };
    let raw_liq = new_floor_bps.saturating_add(liq_buffer_bps);
    let new_liq_bps = if raw_liq > 9_999 { 9_999 } else { raw_liq };

    (new_trader_micro, new_tail_micro, new_floor_bps, new_liq_bps)
}

/// Compute instantaneous jump-hazard funding rate $r_{\text{tail}}(p_t, t, U)$ in `Q64.64` per second
/// using the hyperbolic utilization multiplier (`02-quant-whitepaper.md` Section 3.1):
///   $$r_{\text{tail}} = \frac{\lambda_{J,0} + \frac{\sigma_P^2(p_t, t)}{2\,\max(p_t - p_{\text{floor}}, \delta_{\text{liq}})}}{1 - \min(0.95, u^2)}$$
#[inline(never)]
pub fn compute_tail_hazard_rate_q64(
    base_hazard_per_sec_q64: i128,
    phi_z_q64: i128,
    tau_rem_sec: i64,
    dist_to_floor_bps: u16,
    utilization_bps: u16,
    max_utilization_bps: u16,
) -> i128 {
    let tau_eff = tau_rem_sec.max(MIN_TAU_EFF_SECONDS) as i128;
    let phi_sq = mul_q64_floor(phi_z_q64, phi_z_q64);
    let sigma_p_sq = div_q64_ceil(phi_sq, tau_eff << 64);

    let dist_q64 = bps_to_q64(dist_to_floor_bps.max(50));
    let diff_hazard = div_q64_ceil(sigma_p_sq >> 1, dist_q64.max(1));
    let raw_rate = base_hazard_per_sec_q64.max(0).saturating_add(diff_hazard);

    let u_cap = max_utilization_bps.max(1) as i128;
    let u_cur = (utilization_bps as i128).min(u_cap);
    let u_ratio_q64 = div_q64_floor(u_cur << 64, u_cap << 64);
    const MAX_U_SQ_Q64: i128 = (ONE_Q64 * 95) / 100;
    const MIN_DENOM_Q64: i128 = ONE_Q64 / 20;
    let u_sq_q64 = mul_q64_floor(u_ratio_q64, u_ratio_q64).min(MAX_U_SQ_Q64);
    let denom = (ONE_Q64 - u_sq_q64).max(MIN_DENOM_Q64);

    div_q64_ceil(raw_rate, denom)
}

/// Enforce `LiquidityVault` single-market (`<=2%` MLP / `<=3%` JuniorTail), correlated risk-group (`<=9%`),
/// and global utilization (`<=80%`) caps (`03-svm-kernel-spec.md` Section 2.5).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub const fn check_vault_allocation_caps(
    vault_equity_micro: u64,
    current_locked_micro: u64,
    current_market_micro: u64,
    current_group_micro: u64,
    additional_micro: u64,
    max_market_cap_bps: u16,
    max_group_cap_bps: u16,
    max_util_bps: u16,
) -> bool {
    if vault_equity_micro == 0 {
        return false;
    }
    let eq = vault_equity_micro as u128;
    let next_locked = (current_locked_micro as u128) + (additional_micro as u128);
    let next_market = (current_market_micro as u128) + (additional_micro as u128);
    let next_group = (current_group_micro as u128) + (additional_micro as u128);

    let max_locked = mul_div_u128_floor(eq, max_util_bps as u128, 10_000);
    let max_market = mul_div_u128_floor(eq, max_market_cap_bps as u128, 10_000);
    let max_group = mul_div_u128_floor(eq, max_group_cap_bps as u128, 10_000);

    next_locked <= max_locked && next_market <= max_market && next_group <= max_group
}
