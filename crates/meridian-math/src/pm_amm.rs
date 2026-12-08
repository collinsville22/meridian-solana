//! Paradigm `pm-AMM` (`Moallemi, Robinson & Zhu`) Gaussian Score Invariant, Universal Symmetric
//! Unit-Reserve Swap Solver, Dynamic $L_{\text{eff}}(t) = L_0\sqrt{T - t}$ Decay, and $O(1)$
//! Epoch-Anchored Multi-LP Share Accumulators.

use crate::gaussian::{normal_pdf_cdf_q64, INV_SQRT_2PI_Q64};
use crate::i256::div_u256_by_u128;
use crate::q64::{
    abs_ln_ratio_q64, bps_to_q64, div_q64_ceil, div_q64_floor, mul_div_floor_q64, mul_q64_ceil,
    mul_q64_floor, sqrt_q64_ceil, sqrt_q64_floor, MAX_Z_Q64, MIN_TAU_EFF_SECONDS, ONE_Q64,
};

/// Default exogenous `OR-pm-AMM` annualized volatility (`8,000 bps` = 80%).
pub const OR_DEFAULT_SIGMA_BPS: u16 = 8_000;
/// Minimum exogenous `OR-pm-AMM` annualized volatility (`2,000 bps` = 20%).
pub const OR_MIN_SIGMA_BPS: u16 = 2_000;
/// Maximum exogenous `OR-pm-AMM` annualized volatility (`25,000 bps` = 250%).
pub const OR_MAX_SIGMA_BPS: u16 = 25_000;
/// Default skew-reducing asymmetric rebalancing fee (`2 bps`).
pub const OR_DEFAULT_REBAL_FEE_BPS: u16 = 2;
/// Default asymmetric inventory skew penalty slope (`40 bps` per `1.0` `|z_inv|`).
pub const OR_DEFAULT_SKEW_SLOPE_BPS: u16 = 40;
/// Maximum asymmetric inventory skew penalty (`150 bps`).
pub const OR_MAX_SKEW_PENALTY_BPS: u16 = 150;
/// Exogenous Pyth Lazer realized-vol EWMA sampling bucket (`60` seconds).
pub const OR_RV_BUCKET_SEC: i64 = 60;
/// Seconds per annualized year (`365 * 86_400`).
const OR_SECONDS_PER_YEAR: i128 = 31_536_000;
/// Maximum oracle score offset `|\delta| <= 2 * MAX_Z_Q64` (`12.0` in `Q64.64`).
pub const MAX_OR_DELTA_Q64: i128 = 2 * MAX_Z_Q64;

/// Evaluate the Universal Unit Reserve Function $U(z) = \phi(z) - z\Phi(-z) > 0$ in `Q64.64`.
///
/// By Theorem 1.1 (`02-quant-whitepaper.md`):
/// - $x^*(z) = L \cdot U(z)$
/// - $y^*(z) = L \cdot U(-z) = L \cdot (U(z) + z)$
/// - $F(x, y; L) \equiv L \cdot U\left(\frac{y - x}{L}\right) - x \equiv L \cdot U\left(\frac{x - y}{L}\right) - y \le 0$
#[inline(never)]
pub const fn unit_reserve_u_q64(z_q64: i128) -> i128 {
    let z = if z_q64 < -MAX_Z_Q64 {
        -MAX_Z_Q64
    } else if z_q64 > MAX_Z_Q64 {
        MAX_Z_Q64
    } else {
        z_q64
    };
    let (phi, _, cdf_neg) = normal_pdf_cdf_q64(z);
    let raw = phi - mul_q64_ceil(z, cdf_neg);
    if raw > 1 {
        raw
    } else {
        1
    }
}

/// Compile-time exact $U(-6.0)$ and $U(+6.0)$ domain bounds in `Q64.64`.
pub const MAX_UNIT_RESERVE_U_Q64: i128 = unit_reserve_u_q64(-MAX_Z_Q64);
pub const MIN_UNIT_RESERVE_U_Q64: i128 = unit_reserve_u_q64(MAX_Z_Q64);

/// Compute closed-form `pm-AMM` optimal reserves $(x^*(z), y^*(z))$ in `Q64.64` for score $z$ and liquidity $L$.
/// Includes the $+2\text{ ULP}$ homogeneous unit-reserve cushion guaranteeing $F(x^*(z), y^*(z); L) \le 0$ for all $L > 0$.
#[inline(never)]
pub fn optimal_reserves_q64(z_q64: i128, l_q64: i128) -> (i128, i128) {
    let l = l_q64.max(1);
    let z = z_q64.clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let (phi, cdf_pos, cdf_neg) = normal_pdf_cdf_q64(z);
    let u_pos = (phi - mul_q64_ceil(z, cdf_neg)).max(1) + 2;
    let u_neg = (phi - mul_q64_ceil(-z, cdf_pos)).max(1) + 2;
    (mul_q64_ceil(l, u_pos) + 4, mul_q64_ceil(l, u_neg) + 4)
}

/// Compute the marked-to-market pool value function $V(P) = L \cdot \phi(\Phi^{-1}(P)) = L \cdot \phi(z)$ in `Q64.64`.
#[inline(never)]
pub fn pool_value_v_q64(z_q64: i128, l_q64: i128) -> i128 {
    let (phi, _, _) = normal_pdf_cdf_q64(z_q64);
    mul_q64_floor(l_q64.max(0), phi)
}

/// Evaluate the static `pm-AMM` invariant $F(x, y; L) = (y - x)\Phi\left(\frac{y - x}{L}\right) + L\phi\left(\frac{y - x}{L}\right) - y$.
///
/// By Proposition 1.3 (`01c` / `02`), $\nabla_{(x, y)} F = (-P, -(1 - P))^\top < 0$, so increasing
/// reserves strictly decreases $F(x, y; L)$. The solvent interior is $F(x, y; L) \le 0$.
#[inline(never)]
pub fn invariant_f_q64(x_q64: i128, y_q64: i128, l_q64: i128) -> i128 {
    let l = l_q64.max(1);
    let diff = y_q64 - x_q64;
    let z = div_q64_floor(diff, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let (phi, cdf_pos, _) = normal_pdf_cdf_q64(z);
    let term1 = mul_q64_floor(diff, cdf_pos);
    let term2 = mul_q64_floor(l, phi);
    term1 + term2 - y_q64
}

/// Evaluate the oracle-recentered `OR-pm-AMM` effective score in `Q64.64`:
///   $$\tilde{d}(x, y; L, \delta) = (y - x) + \lfloor L\delta \rfloor_{Q64}, \qquad
///     z_{\text{eff}} = \operatorname{clamp}\!\left(\lfloor \tilde{d} / L \rfloor_{Q64},\; -Z_{\max},\; +Z_{\max}\right)$$
///
/// Bit-for-bit identical to `div_q64_floor(y - x, l).clamp(-MAX_Z_Q64, MAX_Z_Q64)` when `delta_q64 == 0`.
#[inline(never)]
pub const fn shifted_score_z_q64(x_q64: i128, y_q64: i128, l_q64: i128, delta_q64: i128) -> i128 {
    let l = if l_q64 > 0 { l_q64 } else { 1 };
    let delta = if delta_q64 < -MAX_OR_DELTA_Q64 {
        -MAX_OR_DELTA_Q64
    } else if delta_q64 > MAX_OR_DELTA_Q64 {
        MAX_OR_DELTA_Q64
    } else {
        delta_q64
    };
    let d_tilde = y_q64
        .saturating_sub(x_q64)
        .saturating_add(mul_q64_floor(l, delta));
    let z = div_q64_floor(d_tilde, l);
    if z < -MAX_Z_Q64 {
        -MAX_Z_Q64
    } else if z > MAX_Z_Q64 {
        MAX_Z_Q64
    } else {
        z
    }
}

/// Evaluate the globally $C^1$ & convex **Form-B** `OR-pm-AMM` invariant in `Q64.64`:
///   $$\widehat{F}_\delta(x, y; L) = \lfloor \tilde{d}\cdot\Phi(z_{\text{eff}}) \rfloor_{Q64}
///                                 + \lfloor L\cdot\phi(z_{\text{eff}}) \rfloor_{Q64} - y$$
///
/// Preserves $\nabla_{(x,y)} \widehat{F}_\delta = (-\Phi(z_{\text{eff}}), -\Phi(-z_{\text{eff}})) < 0$
/// across $|z_{\text{raw}}| > 6$ (no Form-A `$1.00` worthless-YES clamp bug!) and is bit-for-bit
/// identical to [`invariant_f_q64`] when `delta_q64 == 0`.
#[inline(never)]
pub fn shifted_invariant_f_q64(x_q64: i128, y_q64: i128, l_q64: i128, delta_q64: i128) -> i128 {
    let l = l_q64.max(1);
    let delta = delta_q64.clamp(-MAX_OR_DELTA_Q64, MAX_OR_DELTA_Q64);
    let d_tilde = y_q64
        .saturating_sub(x_q64)
        .saturating_add(mul_q64_floor(l, delta));
    let z_eff = div_q64_floor(d_tilde, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let (phi, cdf_pos, _) = normal_pdf_cdf_q64(z_eff);
    let term1 = mul_q64_floor(d_tilde, cdf_pos);
    let term2 = mul_q64_floor(l, phi);
    term1 + term2 - y_q64
}

/// Compute exact sign-symmetric `OR-pm-AMM` oracle score $z_{\text{oracle}}(t) \in [-6, +6]$ in `Q64.64`
/// (`[P1-OR-2]` sign-after-division ensures `z(S, K) == -z(K, S)` to `0 ULP`):
///   $$z_{\text{oracle}}(t) = s_{\text{cmp}}\cdot\operatorname{sign}(\ln(S_t / K))\cdot
///     \min\!\left(Z_{\max},\; \left\lfloor \frac{|\ln(S_t / K)|}{\lceil \hat{\sigma}_{\text{or}}\sqrt{\tau_{\text{eff}} / 31{,}536{,}000}\rceil} \right\rfloor_{Q64}\right)$$
#[inline(never)]
pub const fn compute_or_oracle_score_z_q64(
    spot_micro: u64,
    strike_micro: u64,
    comparison_op: u8,
    sigma_bps: u16,
    tau_rem_sec: i64,
) -> i128 {
    if spot_micro == 0 || strike_micro == 0 || spot_micro == strike_micro {
        return 0;
    }
    let sigma_clamped = if sigma_bps == 0 {
        OR_DEFAULT_SIGMA_BPS
    } else if sigma_bps < OR_MIN_SIGMA_BPS {
        OR_MIN_SIGMA_BPS
    } else if sigma_bps > OR_MAX_SIGMA_BPS {
        OR_MAX_SIGMA_BPS
    } else {
        sigma_bps
    };
    let sigma_q64 = bps_to_q64(sigma_clamped);
    let tau_eff = if tau_rem_sec < MIN_TAU_EFF_SECONDS {
        MIN_TAU_EFF_SECONDS
    } else if tau_rem_sec > 315_360_000 {
        315_360_000
    } else {
        tau_rem_sec
    };
    let tau_yr_q64 = div_q64_floor(tau_eff as i128, OR_SECONDS_PER_YEAR);
    let sqrt_tau_q64 = sqrt_q64_ceil(tau_yr_q64);
    let denom_q64 = mul_q64_ceil(sigma_q64, sqrt_tau_q64);
    if denom_q64 <= 0 {
        return 0;
    }
    let abs_ln = abs_ln_ratio_q64(spot_micro, strike_micro);
    let raw_mag = div_q64_floor(abs_ln, denom_q64);
    let z_mag = if raw_mag > MAX_Z_Q64 {
        MAX_Z_Q64
    } else if raw_mag < 0 {
        0
    } else {
        raw_mag
    };
    let pos = if comparison_op == 0 {
        spot_micro >= strike_micro
    } else {
        spot_micro <= strike_micro
    };
    if pos {
        z_mag
    } else {
        -z_mag
    }
}

/// Exogenous 60-second Pyth Lazer spot realized-volatility RiskMetrics EWMA ($\lambda = 1/16$).
/// Strictly decoupled from `pm-AMM` inventory skew (breaks the endogenous IV runaway loop!).
#[inline(never)]
pub const fn update_or_spot_rv_ewma_bps(
    prev_sigma_bps: u16,
    prev_spot_micro: u64,
    new_spot_micro: u64,
    dt_sec: i64,
) -> u16 {
    let prev_s = if prev_sigma_bps == 0 {
        OR_DEFAULT_SIGMA_BPS
    } else if prev_sigma_bps < OR_MIN_SIGMA_BPS {
        OR_MIN_SIGMA_BPS
    } else if prev_sigma_bps > OR_MAX_SIGMA_BPS {
        OR_MAX_SIGMA_BPS
    } else {
        prev_sigma_bps
    };
    if prev_spot_micro == 0 || new_spot_micro == 0 || dt_sec < OR_RV_BUCKET_SEC {
        return prev_s;
    }
    let prev_sigma_q64 = bps_to_q64(prev_s);
    let prev_var_q64 = mul_q64_floor(prev_sigma_q64, prev_sigma_q64);
    let r_raw = abs_ln_ratio_q64(new_spot_micro, prev_spot_micro);
    let r = if r_raw > ONE_Q64 { ONE_Q64 } else { r_raw };
    let r2 = mul_q64_floor(r, r);
    let dt_clamped = if dt_sec < OR_RV_BUCKET_SEC {
        OR_RV_BUCKET_SEC
    } else if dt_sec > 86_400 {
        86_400
    } else {
        dt_sec
    };
    let ann_var_raw = mul_div_floor_q64(r2, OR_SECONDS_PER_YEAR, dt_clamped as i128);
    let max_var = (25 * ONE_Q64) >> 2; // (250%)^2 = 6.25
    let ann_var = if ann_var_raw > max_var {
        max_var
    } else if ann_var_raw < 0 {
        0
    } else {
        ann_var_raw
    };
    let next_var = (15 * prev_var_q64 + ann_var) >> 4;
    let next_sigma_q64 = sqrt_q64_floor(next_var);
    let bps = (next_sigma_q64 * 10_000) >> 64;
    if bps < (OR_MIN_SIGMA_BPS as i128) {
        OR_MIN_SIGMA_BPS
    } else if bps > (OR_MAX_SIGMA_BPS as i128) {
        OR_MAX_SIGMA_BPS
    } else {
        bps as u16
    }
}

/// Globally monotonic, cross-zero slice-weighted Asymmetric Inventory-Rebalancing Fee (`0..=500 bps`):
/// - Skew-reducing trades ($z_{\text{inv}}$ moving toward $0$) pay `rebal_fee_bps` (default `2 bps`, down to `0 bps`).
/// - Skew-increasing trades pay `min(500, f_base + f_time(tau) + f_skew(|z_1|) + f_jump(dz_inc))`.
/// - Cross-zero whale trades pay the exact `u128` ceiling weighted blend of both slices.
#[inline(never)]
pub fn compute_asymmetric_fee_bps(
    f_base_bps: u16,
    rebal_fee_bps: u16,
    skew_slope_bps: u16,
    tau_rem_sec: i64,
    z_inv_before_q64: i128,
    z_inv_after_q64: i128,
    is_buy_yes: bool,
) -> u16 {
    let f_base = f_base_bps.clamp(10, 500);
    let f_red = rebal_fee_bps.min(f_base).min(50);
    let slope = skew_slope_bps.min(OR_MAX_SKEW_PENALTY_BPS) as i128;

    let tau_eff = tau_rem_sec.clamp(MIN_TAU_EFF_SECONDS, 315_360_000) as u128;
    let (slot_ratio_u128, _) = div_u256_by_u128(0, 2u128 << 64, 5 * tau_eff);
    let sqrt_ratio_q64 = sqrt_q64_floor(slot_ratio_u128 as i128);
    let f_time = (mul_q64_ceil(150i128 << 64, sqrt_ratio_q64) >> 64).max(0) as u16;

    let f_skew = |abs_z: i128| -> u16 {
        let clamped_z = abs_z.min(MAX_Z_Q64);
        (mul_q64_ceil(slope << 64, clamped_z) >> 64).clamp(0, OR_MAX_SKEW_PENALTY_BPS as i128)
            as u16
    };

    let z0 = z_inv_before_q64;
    let z1 = z_inv_after_q64;
    let dz = z1.saturating_sub(z0);
    if dz == 0 {
        if (is_buy_yes && z0 < 0) || (!is_buy_yes && z0 > 0) {
            return f_red;
        }
        return f_base
            .saturating_add(f_time)
            .saturating_add(f_skew(z0.saturating_abs()))
            .min(500);
    }

    let dz_abs = dz.unsigned_abs();
    let moving_to_zero = (z0 < 0 && dz > 0) || (z0 > 0 && dz < 0);
    let dz_red = if moving_to_zero {
        dz_abs.min(z0.unsigned_abs())
    } else {
        0u128
    };
    let dz_inc = dz_abs - dz_red;
    if dz_inc == 0 {
        return f_red;
    }

    let clamped_dz_inc = dz_inc.min(10u128 << 64) as i128;
    let f_jump = (mul_q64_ceil(80i128 << 64, clamped_dz_inc) >> 64).clamp(0, 500) as u16;
    let f_inc = f_base
        .saturating_add(f_time)
        .saturating_add(f_skew(z1.saturating_abs()))
        .saturating_add(f_jump)
        .min(500);

    if dz_red == 0 {
        return f_inc;
    }

    let num = dz_red
        .saturating_mul(f_red as u128)
        .saturating_add(dz_inc.saturating_mul(f_inc as u128));
    let (q, rem) = div_u256_by_u128(0, num, dz_abs);
    let blended = if rem { q.saturating_add(1) } else { q };
    blended.min(500) as u16
}

/// Universal Cancellation-Free Safeguarded Newton Solver for $U(z) = \phi(z) - z\Phi(-z) = u_{\text{target}}$:
/// Uses the exact algebraic cancellation $z^{(k+1)} = \frac{\phi(z^{(k)}) - u_{\text{target}}}{\Phi(-z^{(k)})}$
/// inside the monotone bracket $[z_{\text{low}}, z_{\text{high}}]$.
#[inline(never)]
pub fn solve_unit_reserve_z_q64(target_u_q64: i128, z_upper_bound: i128) -> i128 {
    let max_u = MAX_UNIT_RESERVE_U_Q64;
    let min_u = MIN_UNIT_RESERVE_U_Q64;
    if target_u_q64 >= max_u {
        return -MAX_Z_Q64;
    }
    if target_u_q64 <= min_u {
        return MAX_Z_Q64;
    }
    let mut low = -MAX_Z_Q64;
    let mut high = z_upper_bound.clamp(-MAX_Z_Q64, MAX_Z_Q64);
    if target_u_q64 >= INV_SQRT_2PI_Q64 {
        high = high.min(0);
        low = (-target_u_q64 - INV_SQRT_2PI_Q64).max(-MAX_Z_Q64);
    } else {
        low = low.max(0);
    }
    if low > high || unit_reserve_u_q64(low) <= target_u_q64 {
        low = if target_u_q64 >= INV_SQRT_2PI_Q64 {
            -MAX_Z_Q64
        } else {
            0
        };
    }
    if low > high || unit_reserve_u_q64(high) > target_u_q64 {
        high = if target_u_q64 >= INV_SQRT_2PI_Q64 {
            0
        } else {
            MAX_Z_Q64
        };
    }

    let mut z = low + ((high - low) >> 1);
    let mut last_was_low = false;
    let mut iter = 0;
    while iter < 20 && high - low > 1 {
        let (phi, _, cdf_neg) = normal_pdf_cdf_q64(z);
        let u_val = (phi - mul_q64_ceil(z, cdf_neg)).max(1);
        let err = u_val - target_u_q64;
        if err == 0 {
            return z;
        }
        if err > 0 {
            low = z;
            if high - low <= 1 {
                break;
            }
            let z_newton = div_q64_ceil(phi - target_u_q64, cdf_neg.max(1));
            let candidate = if last_was_low && z_newton >= low {
                let step = (z_newton - low).max(2);
                z_newton.saturating_add(step)
            } else {
                z_newton
            };
            z = if candidate > low && candidate < high {
                candidate
            } else {
                low + ((high - low) >> 1)
            };
            last_was_low = true;
        } else {
            high = z;
            if high - low <= 1 {
                break;
            }
            let z_newton = div_q64_ceil(phi - target_u_q64, cdf_neg.max(1));
            z = if z_newton > low && z_newton < high {
                z_newton
            } else {
                low + ((high - low) >> 1)
            };
            last_was_low = false;
        }
        iter += 1;
    }
    high
}

/// Execute a `YES -> NO` swap on the `pm-AMM` (`x_1 = x_0 + dx_net_q64`, solve for `y_1` and `dy_out`).
/// Returns `(x1_q64, y1_q64, dy_out_q64)` and strictly guarantees $F(x_1, y_1; L) \le F(x_0, y_0; L) \le 0$.
#[inline(never)]
pub fn swap_yes_for_no_q64(
    x0_q64: i128,
    y0_q64: i128,
    dx_net_q64: i128,
    l_q64: i128,
) -> (i128, i128, i128) {
    if dx_net_q64 <= 0 {
        return (x0_q64, y0_q64, 0);
    }
    let l = l_q64.max(1);
    let f_pre = invariant_f_q64(x0_q64, y0_q64, l);
    let x1_q64 = x0_q64.saturating_add(dx_net_q64);
    let target_u = div_q64_floor(x1_q64, l);
    let z0 = div_q64_floor(y0_q64 - x0_q64, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);

    let z1 = solve_unit_reserve_z_q64(target_u, z0);
    let (_, y1_curve) = optimal_reserves_q64(z1, l);
    let y1_linear = (x1_q64 + mul_q64_ceil(l, z1)).max(1);
    let mut y1_q64 = y1_curve.max(y1_linear);

    let f_target = f_pre.min(0);
    let mut polish = 0u32;
    while polish < 6 {
        let f_post = invariant_f_q64(x1_q64, y1_q64, l);
        if f_post <= f_target {
            break;
        }
        let deficit = (f_post - f_target).saturating_mul(1i128 << (polish * 2));
        let z_curr = div_q64_floor(y1_q64 - x1_q64, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (_, _, cdf_neg) = normal_pdf_cdf_q64(z_curr);
        let dy_fix = div_q64_ceil(deficit, cdf_neg.max(1)).max(1) + 4;
        y1_q64 = y1_q64.saturating_add(dy_fix);
        polish += 1;
    }
    let dy_out = (y0_q64 - y1_q64).max(0);
    (x1_q64, y0_q64 - dy_out, dy_out)
}

/// Execute a `NO -> YES` swap on the `pm-AMM` (`y_1 = y_0 + dy_net_q64`, solve for `x_1` and `dx_out`).
/// By Theorem 1.1 (`02-quant-whitepaper.md`), uses the exact `(x <-> y, z <-> -z)` symmetry of $F(x, y; L) = 0$.
/// Returns `(x1_q64, y1_q64, dx_out_q64)` and strictly guarantees $F(x_1, y_1; L) \le F(x_0, y_0; L) \le 0$.
#[inline(never)]
pub fn swap_no_for_yes_q64(
    x0_q64: i128,
    y0_q64: i128,
    dy_net_q64: i128,
    l_q64: i128,
) -> (i128, i128, i128) {
    if dy_net_q64 <= 0 {
        return (x0_q64, y0_q64, 0);
    }
    let l = l_q64.max(1);
    let f_pre = invariant_f_q64(x0_q64, y0_q64, l);
    let (y1_q64, mut x1_q64, _) = swap_yes_for_no_q64(y0_q64, x0_q64, dy_net_q64, l);

    let f_target = f_pre.min(0);
    let mut polish = 0u32;
    while polish < 6 {
        let f_post = invariant_f_q64(x1_q64, y1_q64, l);
        if f_post <= f_target {
            break;
        }
        let deficit = (f_post - f_target).saturating_mul(1i128 << (polish * 2));
        let z_curr = div_q64_floor(y1_q64 - x1_q64, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (_, cdf_pos, _) = normal_pdf_cdf_q64(z_curr);
        let dx_fix = div_q64_ceil(deficit, cdf_pos.max(1)).max(1) + 4;
        x1_q64 = x1_q64.saturating_add(dx_fix);
        polish += 1;
    }
    let dx_out = (x0_q64 - x1_q64).max(0);
    (x0_q64 - dx_out, y1_q64, dx_out)
}

/// Compute effective liquidity $L_{\text{eff}}(t) = L_0 \sqrt{\frac{\max(T - t, \tau_{\min})}{T}}$ in `Q64.64`.
#[inline(never)]
pub fn dynamic_l_eff_q64(l0_q64: i128, tau_rem_sec: i64, total_duration_sec: i64) -> i128 {
    let tau_eff = tau_rem_sec.max(MIN_TAU_EFF_SECONDS) as i128;
    let total = total_duration_sec.max(MIN_TAU_EFF_SECONDS) as i128;
    if tau_eff >= total {
        return l0_q64.max(1);
    }
    let ratio_q64 = div_q64_floor(tau_eff << 64, total << 64);
    let theta_q64 = sqrt_q64_floor(ratio_q64);
    mul_q64_floor(l0_q64, theta_q64).max(1)
}

/// Compute the dynamic LVR-compensating swap fee in basis points (`10..=500 bps`):
///   $f_{\text{dyn}}(t, \Delta z) = \min\left(500, \; f_{\text{base}} + 150\sqrt{\frac{0.4\text{s}}{\tau_{\text{eff}}(t)}} + 80\,|\Delta z|\right)$
#[inline(never)]
pub fn compute_dynamic_fee_bps(f_base_bps: u16, tau_rem_sec: i64, delta_z_abs_q64: i128) -> u16 {
    let tau_eff = tau_rem_sec.clamp(MIN_TAU_EFF_SECONDS, 315_360_000) as u128;
    // slot_ratio_q64 = floor((0.4s / tau_eff) * 2^64) = (2 << 64) / (5 * tau_eff)
    let (slot_ratio_u128, _) = div_u256_by_u128(0, 2u128 << 64, 5 * tau_eff);
    let slot_ratio_q64 = slot_ratio_u128 as i128;
    let sqrt_ratio_q64 = sqrt_q64_floor(slot_ratio_q64);
    let time_surcharge_bps = (mul_q64_ceil(150i128 << 64, sqrt_ratio_q64) >> 64).max(0) as u16;
    let clamped_dz = delta_z_abs_q64.saturating_abs().min(10i128 << 64);
    let jump_surcharge_bps = (mul_q64_ceil(80i128 << 64, clamped_dz) >> 64).min(500) as u16;

    f_base_bps
        .saturating_add(time_surcharge_bps)
        .saturating_add(jump_surcharge_bps)
        .clamp(f_base_bps.max(1), 500)
}

/// Compute the dynamic LVR-compensating swap fee directly in `Q64.64`.
#[inline(never)]
pub fn compute_dynamic_fee_q64(f_base_bps: u16, tau_rem_sec: i64, delta_z_abs_q64: i128) -> i128 {
    bps_to_q64(compute_dynamic_fee_bps(
        f_base_bps,
        tau_rem_sec,
        delta_z_abs_q64,
    ))
}

/// Split toxic-flow LVR surcharge into `(maker_lp_rebate_micro, protocol_fee_micro)` (`80%` / `20%`).
#[inline(never)]
pub const fn compute_toxic_surcharge_split(surcharge_micro_usdc: u64) -> (u64, u64) {
    let rebate = (surcharge_micro_usdc * 80) / 100;
    let protocol = surcharge_micro_usdc - rebate;
    (rebate, protocol)
}

/// Immutable anchor snapshot at the start of a `pm-AMM` Liquidity Epoch (`02-quant-whitepaper.md` Sec 1.4).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct EpochDecayAnchor {
    pub epoch_x_q64: i128,
    pub epoch_y_q64: i128,
    pub epoch_l_q64: i128,
    pub epoch_tau_sec: u64,
    pub epoch_acc_usdc_q64: i128,
    pub epoch_acc_yes_q64: i128,
    pub epoch_acc_no_q64: i128,
    pub epoch_merged_usdc: u64,
    pub epoch_bled_yes: u64,
    pub epoch_bled_no: u64,
}

/// Output of `sync_epoch_decay` at timestamp $t_{\text{now}}$.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct DecaySyncOutput {
    pub active_x_q64: i128,
    pub active_y_q64: i128,
    pub active_l_q64: i128,
    pub current_tau_sec: u64,
    pub acc_usdc_per_share_q64: i128,
    pub acc_yes_per_share_q64: i128,
    pub acc_no_per_share_q64: i128,
    pub total_merged_usdc: u64,
    pub total_bled_yes: u64,
    pub total_bled_no: u64,
    pub newly_merged_pairs: u64,
}

/// Crankless epoch-anchored decay evaluation (`0 ULP` drift between 1-step and $N$-step intermediate calls).
#[inline(never)]
pub fn sync_epoch_decay(
    anchor: &EpochDecayAnchor,
    prev_merged_usdc: u64,
    current_tau_sec: u64,
    new_tau_sec: u64,
    total_lp_shares: u64,
) -> DecaySyncOutput {
    let tau_min = MIN_TAU_EFF_SECONDS as u64;
    let tau_clamped = new_tau_sec.max(tau_min);
    let epoch_tau = anchor.epoch_tau_sec.max(tau_min);
    if tau_clamped >= current_tau_sec || tau_clamped >= epoch_tau {
        return DecaySyncOutput {
            active_x_q64: anchor.epoch_x_q64,
            active_y_q64: anchor.epoch_y_q64,
            active_l_q64: anchor.epoch_l_q64,
            current_tau_sec,
            acc_usdc_per_share_q64: anchor.epoch_acc_usdc_q64,
            acc_yes_per_share_q64: anchor.epoch_acc_yes_q64,
            acc_no_per_share_q64: anchor.epoch_acc_no_q64,
            total_merged_usdc: anchor.epoch_merged_usdc,
            total_bled_yes: anchor.epoch_bled_yes,
            total_bled_no: anchor.epoch_bled_no,
            newly_merged_pairs: 0,
        };
    }

    let ratio_q64 = div_q64_floor((tau_clamped as i128) << 64, (epoch_tau as i128) << 64);
    let theta_q64 = sqrt_q64_floor(ratio_q64);

    let new_x = mul_q64_floor(anchor.epoch_x_q64, theta_q64);
    let new_y = mul_q64_floor(anchor.epoch_y_q64, theta_q64);
    let new_l = mul_q64_floor(anchor.epoch_l_q64, theta_q64).max(1);

    let now_bled_x = ((anchor.epoch_x_q64 - new_x).max(0) >> 64) as u64;
    let now_bled_y = ((anchor.epoch_y_q64 - new_y).max(0) >> 64) as u64;

    let merged_pairs = now_bled_x.min(now_bled_y);
    let rem_yes = now_bled_x - merged_pairs;
    let rem_no = now_bled_y - merged_pairs;

    let total_merged_usdc = anchor.epoch_merged_usdc.saturating_add(merged_pairs);
    let total_bled_yes = anchor.epoch_bled_yes.saturating_add(rem_yes);
    let total_bled_no = anchor.epoch_bled_no.saturating_add(rem_no);
    let newly_merged_pairs = total_merged_usdc.saturating_sub(prev_merged_usdc);

    let (acc_usdc, acc_yes, acc_no) = if total_lp_shares > 0 {
        let shares_q64 = (total_lp_shares as i128) << 64;
        (
            anchor.epoch_acc_usdc_q64 + div_q64_floor((merged_pairs as i128) << 64, shares_q64),
            anchor.epoch_acc_yes_q64 + div_q64_floor((rem_yes as i128) << 64, shares_q64),
            anchor.epoch_acc_no_q64 + div_q64_floor((rem_no as i128) << 64, shares_q64),
        )
    } else {
        (
            anchor.epoch_acc_usdc_q64,
            anchor.epoch_acc_yes_q64,
            anchor.epoch_acc_no_q64,
        )
    };

    DecaySyncOutput {
        active_x_q64: new_x,
        active_y_q64: new_y,
        active_l_q64: new_l,
        current_tau_sec: tau_clamped,
        acc_usdc_per_share_q64: acc_usdc,
        acc_yes_per_share_q64: acc_yes,
        acc_no_per_share_q64: acc_no,
        total_merged_usdc,
        total_bled_yes,
        total_bled_no,
        newly_merged_pairs,
    }
}

/// Compute proportional active reserve obligation `(dx_in_q64, dy_in_q64, dl_in_q64)` and initial
/// reward debts `(debt_usdc_q64, debt_yes_q64, debt_no_q64)` when minting `mint_shares` LP shares.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn compute_lp_deposit(
    active_x_q64: i128,
    active_y_q64: i128,
    active_l_q64: i128,
    total_lp_shares: u64,
    mint_shares: u64,
    acc_usdc_q64: i128,
    acc_yes_q64: i128,
    acc_no_q64: i128,
) -> (i128, i128, i128, i128, i128, i128) {
    let ratio_q64 = div_q64_ceil(
        (mint_shares as i128) << 64,
        (total_lp_shares.max(1) as i128) << 64,
    );
    let dx_in = mul_q64_ceil(active_x_q64, ratio_q64);
    let dy_in = mul_q64_ceil(active_y_q64, ratio_q64);
    let dl_in = mul_q64_floor(active_l_q64, ratio_q64);

    let shares_q64 = (mint_shares as i128) << 64;
    let debt_usdc = mul_q64_ceil(shares_q64, acc_usdc_q64);
    let debt_yes = mul_q64_ceil(shares_q64, acc_yes_q64);
    let debt_no = mul_q64_ceil(shares_q64, acc_no_q64);

    (dx_in, dy_in, dl_in, debt_usdc, debt_yes, debt_no)
}

/// Compute active reserve payout `(dx_out_q64, dy_out_q64, dl_out_q64)` and accumulated bled/fee
/// claims `(usdc_lots, yes_lots, no_lots)` when burning `burn_shares` LP shares.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn compute_lp_withdrawal(
    active_x_q64: i128,
    active_y_q64: i128,
    active_l_q64: i128,
    total_lp_shares: u64,
    burn_shares: u64,
    acc_usdc_q64: i128,
    acc_yes_q64: i128,
    acc_no_q64: i128,
    debt_usdc_q64: i128,
    debt_yes_q64: i128,
    debt_no_q64: i128,
) -> (i128, i128, i128, u64, u64, u64) {
    let ratio_q64 = div_q64_floor(
        (burn_shares as i128) << 64,
        (total_lp_shares.max(1) as i128) << 64,
    );
    let dx_out = mul_q64_floor(active_x_q64, ratio_q64);
    let dy_out = mul_q64_floor(active_y_q64, ratio_q64);
    let dl_out = mul_q64_ceil(active_l_q64, ratio_q64);

    let shares_q64 = (burn_shares as i128) << 64;
    let usdc_claim =
        ((mul_q64_floor(shares_q64, acc_usdc_q64) - debt_usdc_q64).max(0) >> 64) as u64;
    let yes_claim = ((mul_q64_floor(shares_q64, acc_yes_q64) - debt_yes_q64).max(0) >> 64) as u64;
    let no_claim = ((mul_q64_floor(shares_q64, acc_no_q64) - debt_no_q64).max(0) >> 64) as u64;

    (dx_out, dy_out, dl_out, usdc_claim, yes_claim, no_claim)
}
