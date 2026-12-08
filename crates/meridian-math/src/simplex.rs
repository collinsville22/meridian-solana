//! Exact `#![no_std]` `Q64.64` Safeguarded 1D Newton-Bisection Solver for
//! `0x45 ConvertNegRiskSimplex` (Multi-Outcome Complete-Set `Simplex-pm-AMM`, $N \in [2, 8]$).
//!
//! Guarantees:
//! - Zero IEEE-754 floating-point instructions,
//! - Scale-invariant weights $w_i = L_{\min} / L_i$ (zero underflow up to $L_i = 10^9$),
//! - Anti-Bunni-v2 directed integer lot rounding with strict $F_{\text{post},i} \le f_{\text{target},i} \le 0$
//!   and physical floors $x_i' \ge 2^{64}, y_i' \ge 2^{64}$ on every pool $i \in 0..N$.

use crate::gaussian::normal_pdf_cdf_q64;
use crate::q64::{div_q64_floor, mul_q64_floor, MAX_Z_Q64, ONE_Q64};

/// Maximum legal lot size per outcome leg (`10^9` lots = `$1B` par).
pub const SIMPLEX_MAX_ORDER_LOTS: u64 = 1_000_000_000;

/// Exact integer solution returned by [`solve_simplex_rebalance_q64`].
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct SimplexRebalanceSolution {
    /// `true` = Direction A (`Mint-and-Sell`, $\sum P_i > 1$, `Q_net += q_lots`, `V_i -= m_lots[i]`).
    /// `false` = Direction B (`Buy-and-Burn`, $\sum P_i < 1$, `Q_net -= q_lots`, `V_i += m_lots[i]`).
    pub is_mint_and_sell: bool,
    pub q_lots: u64,
    pub surplus_lots: u64,
    pub m_lots: [u64; 8],
    pub x1_q64: [i128; 8],
    pub y1_q64: [i128; 8],
    pub n_iters: u8,
}

/// Evaluate exact integer lot transitions for a candidate complete-set batch size `q_cand`,
/// updating `best` in place if valid and strictly better.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn eval_simplex_integer_candidate(
    n: usize,
    is_mint_and_sell: bool,
    q_cand: u64,
    x0: &[i128; 8],
    y0: &[i128; 8],
    l0: &[i128; 8],
    v_minted: &[u64; 8],
    diff0: &[i128; 8],
    f_target: &[i128; 8],
    q_net_cur: i64,
    n_iters: u8,
    best: &mut Option<(SimplexRebalanceSolution, u128)>,
) {
    if q_cand == 0 || n > 8 {
        return;
    }
    let q_q64 = (q_cand as i128) << 64;
    let next_q_net = if is_mint_and_sell {
        (q_net_cur as i128) + (q_cand as i128)
    } else {
        (q_net_cur as i128) - (q_cand as i128)
    };
    if (is_mint_and_sell && next_q_net > (SIMPLEX_MAX_ORDER_LOTS as i128))
        || (!is_mint_and_sell && next_q_net < -(SIMPLEX_MAX_ORDER_LOTS as i128))
    {
        return;
    }

    let x0_s = &x0[..n];
    let y0_s = &y0[..n];
    let l0_s = &l0[..n];
    let v_s = &v_minted[..n];
    let diff0_s = &diff0[..n];
    let ft_s = &f_target[..n];

    let mut m_lots = [0u64; 8];
    let mut x1_q64 = [0i128; 8];
    let mut y1_q64 = [0i128; 8];
    let mut sum_m: u128 = 0;
    let mut sum_p1: i128 = 0;
    let q_signed = if is_mint_and_sell {
        q_q64.wrapping_neg()
    } else {
        q_q64
    };

    for ((((&x0_i, &y0_i), (&l0_i, &v_i)), (&diff0_i, &ft_i)), ((m_slot, x1_slot), y1_slot)) in x0_s
        .iter()
        .zip(y0_s.iter())
        .zip(l0_s.iter().zip(v_s.iter()))
        .zip(diff0_s.iter().zip(ft_s.iter()))
        .zip(
            m_lots[..n]
                .iter_mut()
                .zip(x1_q64[..n].iter_mut())
                .zip(y1_q64[..n].iter_mut()),
        )
    {
        let diff1 = diff0_i.saturating_add(q_signed);
        let z1 = div_q64_floor(diff1, l0_i).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (phi1, cdf1, _) = normal_pdf_cdf_q64(z1);
        sum_p1 = sum_p1.saturating_add(cdf1);
        let f_core = mul_q64_floor(diff1, cdf1).saturating_add(mul_q64_floor(l0_i, phi1));
        let y1_min = f_core.saturating_sub(ft_i);

        let mi = if is_mint_and_sell {
            // Direction A: Mint `q` Complete YES sets (`Q_net += q`), sell `q YES_i` into each pool `i`
            // via exact Swap-and-Merge (`floor` on pool payout `m_i`).
            let avail_m = y0_i.saturating_sub(y1_min);
            if avail_m < ONE_Q64 {
                0u64
            } else {
                let max_y_out = ((y0_i.saturating_sub(ONE_Q64)).max(0) >> 64) as u64;
                ((avail_m >> 64) as u64).min(max_y_out).min(v_i).min(q_cand)
            }
        } else {
            // Direction B: Buy `q YES_i` from each pool `i` via exact Mint-and-Swap (`ceil` on pool mint cost `m_i`),
            // burn `q` Complete YES sets (`Q_net -= q`).
            let req_m = y1_min.saturating_sub(y0_i);
            let m_inv = if req_m <= 0 {
                0u64
            } else {
                let raw = ((req_m as u128).saturating_add((ONE_Q64 as u128) - 1)) >> 64;
                if raw > (q_cand as u128) {
                    return;
                }
                raw as u64
            };
            let max_x_out = ((x0_i.saturating_sub(ONE_Q64)).max(0) >> 64) as u64;
            let mi = m_inv.max(q_cand.saturating_sub(max_x_out));
            if mi > q_cand {
                return;
            }
            let Some(next_v) = v_i.checked_add(mi) else {
                return;
            };
            if next_v > SIMPLEX_MAX_ORDER_LOTS || (next_v as i128) + next_q_net < 1 {
                return;
            }
            mi
        };

        let q_rem_q64 = (q_cand.saturating_sub(mi) as i128) << 64;
        let m_q64 = (mi as i128) << 64;
        let (dx, dy) = if is_mint_and_sell {
            (q_rem_q64, m_q64.wrapping_neg())
        } else {
            (q_rem_q64.wrapping_neg(), m_q64)
        };
        let x1 = x0_i.saturating_add(dx);
        let y1 = y0_i.saturating_add(dy);

        // Algebraic identity: y1 - x1 == (y0 -/+ mi) - (x0 +/- (q_cand - mi)) == diff0 -/+ q_cand == diff1,
        // so `f_core - y1` is bit-for-bit identical to `invariant_f_q64(x1, y1, l0[i])` without re-running div+cdf!
        if x1 < ONE_Q64 || y1 < ONE_Q64 || y1.checked_sub(x1) != Some(diff1) {
            return;
        }
        let Some(fv) = f_core.checked_sub(y1) else {
            return;
        };
        if fv > ft_i {
            return;
        }
        *m_slot = mi;
        *x1_slot = x1;
        *y1_slot = y1;
        sum_m = sum_m.saturating_add(mi as u128);
    }

    let surplus_lots = if is_mint_and_sell {
        let Some(s) = sum_m.checked_sub(q_cand as u128) else {
            return;
        };
        s.min(u64::MAX as u128) as u64
    } else {
        let Some(s) = (q_cand as u128).checked_sub(sum_m) else {
            return;
        };
        s as u64
    };
    let abs_res = sum_p1.saturating_sub(ONE_Q64).unsigned_abs();
    let better = match *best {
        None => true,
        Some((ref b_sol, b_res)) => {
            surplus_lots > b_sol.surplus_lots
                || (surplus_lots == b_sol.surplus_lots && abs_res < b_res)
        }
    };
    if better {
        *best = Some((
            SimplexRebalanceSolution {
                is_mint_and_sell,
                q_lots: q_cand,
                surplus_lots,
                m_lots,
                x1_q64,
                y1_q64,
                n_iters,
            },
            abs_res,
        ));
    }
}

/// Evaluate residual `R(q)` and weighted PDF sum `S_phi(q)` for `solve_simplex_rebalance_q64`.
#[inline(never)]
fn eval_r_sphi(
    n: usize,
    q_q64: i128,
    l_min: i128,
    sign: i128,
    is_mint_and_sell: bool,
    z0: &[i128; 8],
    w: &[i128; 8],
) -> (i128, i128) {
    // Single 128-bit division per iteration (`q / l_min`) scaled by `w[k] = l_min / l0[k] ∈ (0, 1]`.
    let q_over_lmin = div_q64_floor(q_q64, l_min);
    let mut sum_p: i128 = 0;
    let mut sum_w_phi: i128 = 0;
    for (&zk, &wk) in z0.iter().zip(w.iter()).take(n) {
        let step = if wk == ONE_Q64 {
            q_over_lmin
        } else {
            mul_q64_floor(q_over_lmin, wk)
        };
        let zi = zk
            .saturating_add(sign.saturating_mul(step))
            .clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (phi, cdf, _) = normal_pdf_cdf_q64(zi);
        sum_p = sum_p.saturating_add(cdf);
        sum_w_phi = sum_w_phi.saturating_add(mul_q64_floor(wk, phi));
    }
    let r = if is_mint_and_sell {
        sum_p.saturating_sub(ONE_Q64)
    } else {
        ONE_Q64.saturating_sub(sum_p)
    };
    (r, sum_w_phi)
}

/// Safeguarded Monotone 1D Newton-Bisection Solver for $N \in [2, 8]$ Simplex `pm-AMM` pools.
///
/// Marked `#[inline(never)]` to isolate its `~1.1 KB` stack frame cleanly beneath Solana's 4 KB SBF limit.
#[inline(never)]
pub fn solve_simplex_rebalance_q64(
    n: usize,
    x0: &[i128; 8],
    y0: &[i128; 8],
    l0: &[i128; 8],
    v_minted: &[u64; 8],
    q_net_cur: i64,
    max_q_lots: u64,
) -> Option<SimplexRebalanceSolution> {
    if !(2..=8).contains(&n) {
        return None;
    }

    let x0_s = &x0[..n];
    let y0_s = &y0[..n];
    let l0_s = &l0[..n];

    let mut diff0 = [0i128; 8];
    let mut z0 = [0i128; 8];
    let mut phi0 = [0i128; 8];
    let mut f_target = [0i128; 8];
    let mut s0: i128 = 0;
    let mut l_min = i128::MAX;

    for ((((&x0_i, &y0_i), &l0_i), d_slot), ((z_slot, phi_slot), ft_slot)) in x0_s
        .iter()
        .zip(y0_s.iter())
        .zip(l0_s.iter())
        .zip(diff0[..n].iter_mut())
        .zip(
            z0[..n]
                .iter_mut()
                .zip(phi0[..n].iter_mut())
                .zip(f_target[..n].iter_mut()),
        )
    {
        if x0_i < ONE_Q64 || y0_i < ONE_Q64 || l0_i < ONE_Q64 {
            return None;
        }
        let d = y0_i.saturating_sub(x0_i);
        let z = div_q64_floor(d, l0_i).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (phi, p, _) = normal_pdf_cdf_q64(z);
        let ft = mul_q64_floor(d, p)
            .saturating_add(mul_q64_floor(l0_i, phi))
            .saturating_sub(y0_i)
            .min(0);
        *d_slot = d;
        *z_slot = z;
        *phi_slot = phi;
        *ft_slot = ft;
        s0 = s0.saturating_add(p);
        if l0_i < l_min {
            l_min = l0_i;
        }
    }

    if s0 == ONE_Q64 {
        return None;
    }

    let is_mint_and_sell = s0 > ONE_Q64;
    let sign: i128 = if is_mint_and_sell { -1 } else { 1 };

    let mut q_max_curve: u64 = 0;
    let mut w = [0i128; 8];
    let mut s_phi0: i128 = 0;
    for (((&l0_i, &phi0_i), &z0_i), w_slot) in l0_s
        .iter()
        .zip(phi0[..n].iter())
        .zip(z0[..n].iter())
        .zip(w[..n].iter_mut())
    {
        let wi = if l0_i == l_min {
            ONE_Q64
        } else {
            div_q64_floor(l_min, l0_i)
        };
        *w_slot = wi;
        s_phi0 = s_phi0.saturating_add(mul_q64_floor(wi, phi0_i));
        let dz_room = if is_mint_and_sell {
            z0_i.saturating_add(MAX_Z_Q64).max(0)
        } else {
            MAX_Z_Q64.saturating_sub(z0_i).max(0)
        };
        let cap_i =
            (mul_q64_floor(l0_i, dz_room) >> 64).clamp(0, SIMPLEX_MAX_ORDER_LOTS as i128) as u64;
        if cap_i > q_max_curve {
            q_max_curve = cap_i;
        }
    }

    let q_net_headroom = if is_mint_and_sell {
        ((SIMPLEX_MAX_ORDER_LOTS as i128) - (q_net_cur as i128)).max(0) as u64
    } else {
        ((SIMPLEX_MAX_ORDER_LOTS as i128) + (q_net_cur as i128)).max(0) as u64
    };
    let mut q_max_lots = q_max_curve.min(SIMPLEX_MAX_ORDER_LOTS).min(q_net_headroom);
    if max_q_lots > 0 {
        q_max_lots = q_max_lots.min(max_q_lots);
    }
    if q_max_lots == 0 {
        return None;
    }

    let mut lo_q64: i128 = 0;
    let mut hi_q64: i128 = (q_max_lots as i128) << 64;
    let mut n_iters: u8 = 0;

    let (r_hi, _) = eval_r_sphi(n, hi_q64, l_min, sign, is_mint_and_sell, &z0, &w);
    if r_hi >= 0 {
        lo_q64 = hi_q64;
    } else {
        let r0 = if is_mint_and_sell {
            s0.saturating_sub(ONE_Q64)
        } else {
            ONE_Q64.saturating_sub(s0)
        };
        let mut q = if s_phi0 > 0 {
            let ratio0 = div_q64_floor(r0, s_phi0).clamp(-12 * ONE_Q64, 12 * ONE_Q64);
            let cand0 = mul_q64_floor(l_min, ratio0);
            if cand0 > lo_q64 && cand0 < hi_q64 {
                cand0
            } else {
                lo_q64 + ((hi_q64 - lo_q64) >> 1)
            }
        } else {
            lo_q64 + ((hi_q64 - lo_q64) >> 1)
        };

        while n_iters < 16 && hi_q64 - lo_q64 > ONE_Q64 {
            let (r, s_phi) = eval_r_sphi(n, q, l_min, sign, is_mint_and_sell, &z0, &w);
            n_iters += 1;
            // `[G3.8c-P2-1]`: Stop immediately at exact evaluated `q` when `|r| <= 2^-24`!
            if r == 0 || r.unsigned_abs() <= ((ONE_Q64 >> 24) as u128) {
                lo_q64 = q;
                break;
            }
            if r > 0 {
                lo_q64 = q;
            } else {
                hi_q64 = q;
            }
            if hi_q64 - lo_q64 <= ONE_Q64 {
                break;
            }
            if s_phi > 0 {
                let ratio = div_q64_floor(r, s_phi).clamp(-12 * ONE_Q64, 12 * ONE_Q64);
                let delta_q = mul_q64_floor(l_min, ratio);
                let q_cand = q.saturating_add(delta_q);
                // Early stop once Newton step <= 0.25 lots: the 3-candidate
                // `{q_base - 1, q_base, q_base + 1}` integer search covers both floor and ceil!
                if q_cand >= lo_q64
                    && q_cand <= hi_q64
                    && delta_q.unsigned_abs() <= ((ONE_Q64 >> 2) as u128)
                {
                    lo_q64 = q_cand;
                    break;
                }
                q = if q_cand > lo_q64 && q_cand < hi_q64 {
                    q_cand
                } else {
                    lo_q64 + ((hi_q64 - lo_q64) >> 1)
                };
            } else {
                q = lo_q64 + ((hi_q64 - lo_q64) >> 1);
            }
        }
    }

    // 3-Candidate Integer Lot Search (`[P1-SIM-5]`): `{max(1, q_base - 1), q_base, min(q_max, q_base + 1)}`
    let q_base = ((lo_q64 >> 64).max(0) as u64).min(q_max_lots);
    let c0 = q_base.saturating_sub(1).max(1);
    let c1 = q_base.max(1).min(q_max_lots);
    let c2 = q_base.saturating_add(1).min(q_max_lots);

    let mut best: Option<(SimplexRebalanceSolution, u128)> = None;
    let mut prev_qc = 0u64;
    for qc in [c0, c1, c2] {
        if qc != prev_qc {
            prev_qc = qc;
            eval_simplex_integer_candidate(
                n,
                is_mint_and_sell,
                qc,
                x0,
                y0,
                l0,
                v_minted,
                &diff0,
                &f_target,
                q_net_cur,
                n_iters,
                &mut best,
            );
        }
    }

    best.map(|(sol, _)| sol)
}
