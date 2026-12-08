//! JELLY-Proof Asymmetric Fast-Down / Slow-Up EMA Depth $D_{\text{eff},m}(t)$, Open Interest
//! Ceiling $\text{OI}_m \le 2.5 D_{\text{eff},m}$, and Convex Margin Multipliers $\Psi_m^{\text{init}}, \Psi_m^{\text{maint}}$.

use crate::i256::{div_u256_by_u128, isqrt_u128, mul_div_u128_floor};

/// 30-minute (`1,800` seconds) slow-up EMA time constant defeating 1-slot liquidity spoofing.
pub const DEPTH_EMA_RISE_WINDOW_SEC: i64 = 1_800;

/// Update the manipulation-resistant Asymmetric EMA Depth $D_{\text{eff},m}(t)$ (`Invariant 4.3A`, `01c` / `02`):
/// - **Fast-Down ($\alpha_{\text{down}} = 1.0$):** If instantaneous depth `d_raw_now_micro <= d_eff_prev_micro`,
///   $D_{\text{eff},m}$ drops **immediately in 1 slot** to `d_raw_now_micro`.
/// - **Slow-Up ($\alpha_{\text{up}} = \min(1, \Delta t / 1800\text{s})$):** If `d_raw_now_micro > d_eff_prev_micro`,
///   $D_{\text{eff},m}$ rises slowly over a 30-minute window.
#[inline(never)]
pub const fn update_asymmetric_ema_depth(
    d_eff_prev_micro: u64,
    d_raw_now_micro: u64,
    dt_sec: i64,
) -> u64 {
    if d_raw_now_micro <= d_eff_prev_micro || d_eff_prev_micro == 0 {
        return d_raw_now_micro;
    }
    if dt_sec <= 0 {
        return d_eff_prev_micro;
    }
    let dt_clamped = if dt_sec >= DEPTH_EMA_RISE_WINDOW_SEC {
        DEPTH_EMA_RISE_WINDOW_SEC as u128
    } else {
        dt_sec as u128
    };
    let w_total = DEPTH_EMA_RISE_WINDOW_SEC as u128;
    let w_prev = w_total - dt_clamped;
    let num = (d_eff_prev_micro as u128) * w_prev + (d_raw_now_micro as u128) * dt_clamped;
    let (q, _) = div_u256_by_u128(0, num, w_total);
    q as u64
}

/// Compute hard Open Interest ceiling $\text{OI}_{\max,m}(t) = 2.5 \times D_{\text{eff},m}(t)$ in micro-USDC.
#[inline(never)]
pub const fn max_oi_ceiling_micro(d_eff_micro: u64) -> u64 {
    let v = ((d_eff_micro as u128) * 5) >> 1;
    if v > (u64::MAX as u128) {
        u64::MAX
    } else {
        v as u64
    }
}

/// Verify that a risk-increasing trade leaves market Open Interest within $\text{OI}_m \le 2.5 D_{\text{eff},m}$.
#[inline(never)]
pub const fn check_oi_ceiling(new_oi_micro: u64, d_eff_micro: u64) -> bool {
    new_oi_micro <= max_oi_ceiling_micro(d_eff_micro)
}

/// Compute the asymmetric convex position-size & market-OI margin multipliers
/// $(\Psi_m^{\text{init}}, \Psi_m^{\text{maint}})$ in basis points (`10_000 bps = 1.00x`, `Invariant 4.3B`):
///   $$\Psi_m^{(k)}(N_{i,m}, \text{OI}_m, D_{\text{eff},m}) = \left[1 + \left(\frac{N_{i,m}}{D_{\text{eff},m}}\right)^{3/2}\right] \cdot \left[1 + \beta_{\text{OI}}^{(k)}\left(\frac{\text{OI}_m}{\text{OI}_{\max,m}}\right)^2\right]$$
/// with $\beta_{\text{OI}}^{\text{init}} = 3.0 \gg \beta_{\text{OI}}^{\text{maint}} = 0.5$ so attackers cannot open oversized squeezes
/// or grief-liquidate existing honest traders.
#[inline(never)]
pub const fn compute_convex_margin_multipliers_bps(
    pos_notional_micro: u64,
    oi_notional_micro: u64,
    d_eff_micro: u64,
) -> (u16, u16) {
    let d = if d_eff_micro == 0 {
        1u128
    } else {
        d_eff_micro as u128
    };
    let n = pos_notional_micro as u128;

    let raw_r_pos = mul_div_u128_floor(n, 10_000, d);
    let r_pos_bps = if raw_r_pos > 100_000 {
        100_000u64
    } else {
        raw_r_pos as u64
    };
    let sqrt_r_pos = isqrt_u128((r_pos_bps as u128) * 10_000) as u64;
    let pos_term_bps = 10_000u64 + (r_pos_bps * sqrt_r_pos) / 10_000;

    let raw_oi_max = (d * 5) >> 1;
    let oi_max = if raw_oi_max == 0 { 1 } else { raw_oi_max };
    let raw_r_oi = mul_div_u128_floor(oi_notional_micro as u128, 10_000, oi_max);
    let r_oi_bps = if raw_r_oi > 10_000 {
        10_000u64
    } else {
        raw_r_oi as u64
    };
    let r_oi_sq_bps = (r_oi_bps * r_oi_bps) / 10_000;

    let oi_init_bps = 10_000u64 + 3 * r_oi_sq_bps;
    let oi_maint_bps = 10_000u64 + (r_oi_sq_bps >> 1);

    let raw_init = (pos_term_bps * oi_init_bps) / 10_000;
    let raw_maint = (pos_term_bps * oi_maint_bps) / 10_000;

    let psi_init = if raw_init < 10_000 {
        10_000u16
    } else if raw_init > 65_535 {
        65_535u16
    } else {
        raw_init as u16
    };
    let psi_maint = if raw_maint < 10_000 {
        10_000u16
    } else if raw_maint > 65_535 {
        65_535u16
    } else {
        raw_maint as u16
    };
    (psi_init, psi_maint)
}
