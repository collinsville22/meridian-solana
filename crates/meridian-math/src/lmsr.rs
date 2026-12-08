//! Physical Inventory-Backed Micro-Share LMSR (`MERIDIAN Hyper-Simplex`, `2–64` outcomes).
//!
//! Pure `#![no_std]` fixed-point `Q64.64` solver with zero floats and zero overflow.
//!
//! - Exact conservation invariant ($\forall j \in \mathcal{A}$):
//!   $$R_j + \sum_{\text{users}} (\text{yes\_micro}[j] + \text{locked\_yes\_micro}[j]) \equiv \text{total\_minted\_micro\_sets}$$
//! - Shifted cost function ($m = \min_{j \in \mathcal{A}} R_j$, $u_j = (R_j - m)/b \ge 0$, $e^{-u_j} \in (0, 1]$):
//!   $$C(-R; b) = -m + b \cdot \ln\left(\sum_{j \in \mathcal{A}} e^{-u_j}\right) \le 0$$
//! - Supports arbitrary finite buy sizes $L > R_i$ using signed virtual quantities $q_j = -(R_j - L\delta_{ji})$
//!   shifted by $M_q = \max_{j \in \mathcal{A}} q_j$, guaranteeing $R'_i > 0$ unconditionally and
//!   $C(-R'; b) \le C(-R; b) \le 0$ on every trade, LP deposit, LP withdrawal, and mid-event elimination.

use crate::gaussian::{EXP_C_Q64, LN2_Q64};
use crate::i256::{div_u256_by_u128, mul_u128_wide, mul_u64_wide};
use crate::options::{clz_u128_fast, inv_q64_fast, HALF_LN2_Q64, SQRT2_Q64};
use crate::q64::{
    div_q64_floor, ln_q64, mul_div_ceil_q64, mul_div_floor_q64, mul_q64_ceil, mul_q64_floor,
    mul_q64_nearest, LN_ODD_INV_Q64, ONE_Q64,
};

/// Minimum outcomes in a `HyperSimplexMarket`.
pub const HYPER_SIMPLEX_MIN_OUTCOMES: usize = 2;

/// Maximum outcomes in a `HyperSimplexMarket` (`u64` bitmask).
pub const HYPER_SIMPLEX_MAX_OUTCOMES: usize = 64;

/// 1 full `$1.00` outcome share = `1,000,000` micro-shares.
pub const HYPER_MICRO_SHARE_UNIT: u64 = 1_000_000;

/// Minimum allowed LMSR liquidity parameter `b` (`$0.10 = 100,000` micro-shares in `Q64.64`).
pub const MIN_LMSR_B_MICRO_Q64: i128 = 100_000i128 << 64;

/// Maximum allowed LMSR liquidity parameter `b` (`$100B` in micro-shares in `Q64.64`).
pub const MAX_LMSR_B_MICRO_Q64: i128 = 100_000_000_000_000_000i128 << 64;

/// Maximum single-trade micro-share quantity (`$1B` = `10^15` micro-shares, avoids `<< 64` wrap).
pub const MAX_LMSR_TRADE_MICRO: u64 = 1_000_000_000_000_000;

/// Zero-dilution LP deposit quote.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LmsrLpDepositQuote {
    /// New liquidity parameter `b' = floor((1 + alpha) * b)` in `Q64.64`.
    pub next_b_micro_q64: i128,
    /// Complete sets `M = max_{j in A} ceil(alpha * R_j)` the LP must mint (micro-USDC cost).
    pub mint_sets_micro: u64,
    /// Reserve delta `Delta R_j = ceil(alpha * R_j)` added to each active outcome `j`.
    pub delta_reserves_micro: [u64; HYPER_SIMPLEX_MAX_OUTCOMES],
    /// Excess shares `(M - Delta R_j)` returned directly into the LP's `HyperSimplexPosition`.
    pub excess_yes_micro: [u64; HYPER_SIMPLEX_MAX_OUTCOMES],
}

/// Provably safe LP withdrawal quote (`b' = floor((1-f)b)`, `Delta R_j = floor(f * R_j)`).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LmsrLpWithdrawQuote {
    /// New liquidity parameter `b' = floor((1 - f) * b)` in `Q64.64`.
    pub next_b_micro_q64: i128,
    /// Complete sets auto-merged straight into USDC (`min_{j in A} Delta R_j`).
    pub merged_usdc_micro: u64,
    /// Reserve reduction `Delta R_j = floor(f * R_j)` removed from pool for each active outcome `j`.
    pub delta_reserves_micro: [u64; HYPER_SIMPLEX_MAX_OUTCOMES],
    /// Residual outcome shares `(Delta R_j - merged_usdc_micro)` delivered to LP's `HyperSimplexPosition`.
    pub residual_yes_micro: [u64; HYPER_SIMPLEX_MAX_OUTCOMES],
}

/// Dynamic-shifted 127-bit `1/b` reciprocal (`inv_b_scaled = floor(2^(128 + shift_s) / b_micro_q64)`).
///
/// Stored as `u128` (not `i128`) because exact power-of-two `b_micro_q64` produces
/// `inv_b_scaled == 2^127`, which overflows `i128::MAX`.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LmsrReciprocal {
    pub inv_b_scaled: u128,
    pub shift_s: u32,
}

/// Shifted LMSR cost snapshot (`max_q`, `argmax_count`, `sum_exp`, `cost_q64`) for `O(1)` delta updates.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LmsrCostState {
    pub max_q: i128,
    pub argmax_count: u32,
    pub sum_exp: i128,
    pub cost_q64: i128,
}

/// Compute dynamic-shifted 127-bit `1/b` reciprocal via a single `div_u256_by_u128` call.
///
/// Subsequent `u_q64 = ((diff_micro * inv_b_scaled) >> shift_s)` evaluations use `mul_u128_wide`
/// (`190`-bit safe at `b = $100B`) with `0` divisions and `max_ulp_err <= 1`.
#[inline(never)]
pub const fn compute_lmsr_reciprocal(b_micro_q64: i128) -> Option<LmsrReciprocal> {
    if b_micro_q64 < MIN_LMSR_B_MICRO_Q64 || b_micro_q64 > MAX_LMSR_B_MICRO_Q64 {
        return None;
    }
    let b_u = b_micro_q64 as u128;
    let bit_len = 128 - clz_u128_fast(b_u);
    if bit_len < 2 {
        return None;
    }
    let shift_s = bit_len - 2;
    let (inv_b_scaled, _) = div_u256_by_u128(1u128 << shift_s, 0, b_u);
    Some(LmsrReciprocal {
        inv_b_scaled,
        shift_s,
    })
}

/// Multiply non-negative `diff_micro` by hoisted `1/b`.
///
/// Uses an exact 192-bit `mul_u64_wide` + pure `u64` shift fast path when
/// `diff_micro <= u64::MAX && inv.shift_s >= 64` (zero `mul_u128_wide`/`__ashlti3`/`__lshrti3`,
/// bit-for-bit identical to `(diff_micro * inv_b_scaled) >> shift_s`), falling back to
/// `mul_u128_wide` otherwise.
#[inline(never)]
const fn mul_diff_inv_b_q64(diff_micro: i128, inv: &LmsrReciprocal) -> Option<i128> {
    if diff_micro <= 0 {
        return Some(0);
    }
    let s = inv.shift_s;
    if s >= 128 {
        return None;
    }
    if diff_micro <= (u64::MAX as i128) && s >= 64 {
        let d = diff_micro as u64;
        let inv_lo = inv.inv_b_scaled as u64;
        let inv_hi = (inv.inv_b_scaled >> 64) as u64;
        let p0 = mul_u64_wide(d, inv_lo);
        let p1 = mul_u64_wide(d, inv_hi);
        let w = p1 + (p0 >> 64);
        let w_lo = w as u64;
        let w_hi = (w >> 64) as u64;
        let s_hi = s - 64;
        let (q_lo, q_hi) = if s_hi == 0 {
            (w_lo, w_hi)
        } else {
            ((w_lo >> s_hi) | (w_hi << (64 - s_hi)), w_hi >> s_hi)
        };
        if q_hi >= 0x8000_0000_0000_0000 {
            return None;
        }
        let u = (q_lo as u128) | ((q_hi as u128) << 64);
        return Some(u as i128);
    }
    let (lo, hi) = mul_u128_wide(diff_micro as u128, inv.inv_b_scaled);
    if s == 0 {
        if hi != 0 || lo > (i128::MAX as u128) {
            return None;
        }
        return Some(lo as i128);
    }
    if (hi >> s) != 0 {
        return None;
    }
    let u = (lo >> s) | (hi << (128 - s));
    if u > (i128::MAX as u128) {
        return None;
    }
    Some(u as i128)
}

const EXP_LMSR_C13_Q62: [u64; 14] = [
    ((EXP_C_Q64[0] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[1] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[2] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[3] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[4] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[5] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[6] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[7] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[8] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[9] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[10] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[11] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[12] as u128 + 2) >> 2) as u64,
    ((EXP_C_Q64[13] as u128 + 2) >> 2) as u64,
];

#[inline(always)]
const fn mul_u64_q64_lmsr(a: u64, b: u64) -> u64 {
    ((mul_u64_wide(a, b) + (1u128 << 63)) >> 64) as u64
}

/// High-precision (`<= 95 ULP`, zero `__multi3`) `e^{-u}` for non-negative `u_q64 >= 0` in LMSR pricing.
///
/// Uses half-range reduction `|r| <= ln(2)/2` and degree-13 `EXP_C_Q64` in `Q2.62` `mul_u64_wide`
/// to prevent round-trip arbitrage leaks at large `b` (`$100B`).
#[inline(never)]
fn exp_neg_lmsr_q64(u_q64: i128) -> i128 {
    if u_q64 <= 0 {
        return ONE_Q64;
    }
    if u_q64 >= (45i128 << 64) {
        return 0;
    }
    let u = u_q64 as u128;
    let ln2_u64 = LN2_Q64 as u64;
    let num = u + (HALF_LN2_Q64 as u128);
    let k_est = ((num >> 32) as u64) / (((LN2_Q64 >> 32) as u64) + 1);
    let mut k = k_est as u32;
    let rem = (num as i128) - (mul_u64_wide(k as u64, ln2_u64) as i128);
    if rem >= LN2_Q64 {
        k += 1;
    }
    if k >= 65 {
        return 0;
    }
    let r = (u as i128) - (mul_u64_wide(k as u64, ln2_u64) as i128);
    let r_neg = -r;
    let r_pos = r_neg >= 0;
    let r_u = r_neg.unsigned_abs() as u64;

    let mut acc = EXP_LMSR_C13_Q62[13];
    if r_pos {
        let mut j = 13usize;
        while j > 1 {
            j -= 1;
            acc = EXP_LMSR_C13_Q62[j] + mul_u64_q64_lmsr(r_u, acc);
        }
    } else {
        let mut j = 13usize;
        while j > 1 {
            j -= 1;
            acc = EXP_LMSR_C13_Q62[j] - mul_u64_q64_lmsr(r_u, acc);
        }
    }
    let term0 = (mul_u64_wide(r_u, acc) + (1u128 << 61)) >> 62;
    let acc_u: u128 = if r_pos {
        (ONE_Q64 as u128) + term0
    } else {
        (ONE_Q64 as u128) - term0
    };
    if k == 0 {
        acc_u.min(ONE_Q64 as u128) as i128
    } else {
        let half_bit = 1u128 << (k - 1);
        ((acc_u + half_bit) >> k) as i128
    }
}

/// High-precision (`<= 22 ULP`, `0` Knuth-D divisions) `ln(x)` in `Q64.64` for LMSR pricing.
///
/// Uses `inv_q64_fast(m + 1)` + degree-11 `LN_ODD_INV_Q64[0..=11]` on `[1/sqrt(2), sqrt(2)]`.
#[inline(never)]
fn ln_lmsr_q64(x_q64: i128) -> Option<i128> {
    if x_q64 <= 0 {
        return None;
    }
    if x_q64 == ONE_Q64 {
        return Some(0);
    }
    let ux = x_q64 as u128;
    let bit_pos = 127i32 - (clz_u128_fast(ux) as i32);
    let mut k = bit_pos - 64;
    let mut m: u128 = if k > 0 {
        let sh = k as u32;
        (ux + (1u128 << (sh - 1))) >> sh
    } else if k < 0 {
        ux << ((-k) as u32)
    } else {
        ux
    };
    if m > (SQRT2_Q64 as u128) {
        m = (m + 1) >> 1;
        k += 1;
    }
    let m_i128 = m as i128;
    let inv_mp1 = inv_q64_fast(m_i128 + ONE_Q64)?;
    let diff_m = m_i128 - ONE_Q64;
    let t_neg = diff_m < 0;
    let t_abs = mul_u64_q64_lmsr(diff_m.unsigned_abs() as u64, inv_mp1 as u64);
    let t2 = mul_u64_q64_lmsr(t_abs, t_abs);

    let mut acc = LN_ODD_INV_Q64[11] as u64;
    let mut j = 11usize;
    while j > 1 {
        j -= 1;
        acc = (LN_ODD_INV_Q64[j] as u64) + mul_u64_q64_lmsr(t2, acc);
    }
    let acc_frac = mul_u64_q64_lmsr(t2, acc);
    let ln_m_abs = ((t_abs as u128) << 1) + ((mul_u64_wide(t_abs, acc_frac) + (1u128 << 62)) >> 63);
    let ln_m = if t_neg {
        -(ln_m_abs as i128)
    } else {
        ln_m_abs as i128
    };
    let k_ln2 = mul_u64_wide(k.unsigned_abs() as u64, LN2_Q64 as u64) as i128;
    let k_ln2_signed = if k < 0 { -k_ln2 } else { k_ln2 };
    k_ln2_signed.checked_add(ln_m)
}

/// Count active (non-eliminated) outcomes in `0..n_outcomes`.
#[inline(always)]
pub const fn active_outcome_count(n_outcomes: usize, eliminated_mask: u64) -> usize {
    if n_outcomes == 0 {
        return 0;
    }
    let n = if n_outcomes > HYPER_SIMPLEX_MAX_OUTCOMES {
        HYPER_SIMPLEX_MAX_OUTCOMES
    } else {
        n_outcomes
    };
    let valid_mask = if n == 64 { u64::MAX } else { (1u64 << n) - 1 };
    (valid_mask & !eliminated_mask).count_ones() as usize
}

/// Returns `true` iff `outcome_idx < n_outcomes` and is not eliminated.
#[inline(always)]
pub const fn is_outcome_active(
    n_outcomes: usize,
    eliminated_mask: u64,
    outcome_idx: usize,
) -> bool {
    outcome_idx < n_outcomes
        && outcome_idx < HYPER_SIMPLEX_MAX_OUTCOMES
        && (eliminated_mask & (1u64 << outcome_idx)) == 0
}

/// Exact minimum initial complete-set subsidy $M_0 = \lceil b \cdot \ln(N) \rceil + 1$ in micro-shares
/// so equal initial reserves $R_j = M_0$ satisfy $C(-R; b) \le 0$ with strict safety margin.
#[inline(never)]
pub const fn lmsr_min_subsidy_micro(n_outcomes: usize, b_micro_q64: i128) -> Option<u64> {
    if n_outcomes < HYPER_SIMPLEX_MIN_OUTCOMES
        || n_outcomes > HYPER_SIMPLEX_MAX_OUTCOMES
        || b_micro_q64 < MIN_LMSR_B_MICRO_Q64
        || b_micro_q64 > MAX_LMSR_B_MICRO_Q64
    {
        return None;
    }
    let ln_n_q64 = ln_q64((n_outcomes as i128) << 64);
    if ln_n_q64 <= 0 {
        return None;
    }
    let prod_q64 = mul_q64_ceil(b_micro_q64, ln_n_q64);
    if prod_q64 <= 0 {
        return None;
    }
    let ceil_micro = ((prod_q64 as u128).saturating_add((ONE_Q64 as u128) - 1)) >> 64;
    if ceil_micro >= (u64::MAX as u128) - 1 {
        return None;
    }
    Some((ceil_micro as u64) + 1)
}

/// Compute shifted LMSR cost state `(max_q, argmax_count, sum_exp, cost_q64)` in `Q64.64`
/// reusing precomputed `LmsrReciprocal` (`0` Knuth-D divisions).
#[inline(never)]
pub fn lmsr_cost_state_with_override_hoisted(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    override_idx: usize,
    override_delta_r: i128,
) -> Option<LmsrCostState> {
    if !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n_outcomes)
        || pool_yes_micro.len() < n_outcomes
        || !(MIN_LMSR_B_MICRO_Q64..=MAX_LMSR_B_MICRO_Q64).contains(&b_micro_q64)
    {
        return None;
    }

    let pool = &pool_yes_micro[..n_outcomes];

    // Pass 1: Find M_q = max_{j in A} q_j where q_j = -(R_j + delta_j) and count ties
    let mut max_q: i128 = i128::MIN;
    let mut argmax_count: u32 = 0;
    let mut active_cnt = 0usize;
    for (j, &r_base) in pool.iter().enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let delta_j = if j == override_idx {
                override_delta_r
            } else {
                0
            };
            let r_j = (r_base as i128).checked_add(delta_j)?;
            let q_j = r_j.checked_neg()?;
            if q_j > max_q {
                max_q = q_j;
                argmax_count = 1;
            } else if q_j == max_q {
                argmax_count += 1;
            }
            active_cnt += 1;
        }
    }
    if active_cnt == 0 {
        return None;
    }

    // Pass 2: Sum S = sum_{j in A} exp(-(M_q - q_j) / b) using hoisted 1/b (0 divisions)
    let b_int = (b_micro_q64 >> 64).max(1);
    let max_diff_cutoff = b_int.saturating_mul(46);
    let mut sum_exp: i128 = 0;
    for (j, &r_base) in pool.iter().enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let delta_j = if j == override_idx {
                override_delta_r
            } else {
                0
            };
            let r_j = (r_base as i128).checked_add(delta_j)?;
            let q_j = r_j.checked_neg()?;
            let diff_micro = max_q.saturating_sub(q_j);
            if diff_micro == 0 {
                sum_exp = sum_exp.checked_add(ONE_Q64)?;
            } else if diff_micro <= max_diff_cutoff {
                let u_q64 = mul_diff_inv_b_q64(diff_micro, inv)?;
                sum_exp = sum_exp.checked_add(exp_neg_lmsr_q64(u_q64))?;
            }
        }
    }

    let ln_sum_q64 = ln_lmsr_q64(sum_exp)?;
    let b_ln_q64 = mul_q64_floor(b_micro_q64, ln_sum_q64);
    let max_q_q64 = max_q.checked_mul(ONE_Q64)?;
    let cost_q64 = max_q_q64.checked_add(b_ln_q64)?;
    Some(LmsrCostState {
        max_q,
        argmax_count,
        sum_exp,
        cost_q64,
    })
}

/// Compute shifted LMSR cost state for current reserves using precomputed `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_cost_state_hoisted(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
) -> Option<LmsrCostState> {
    lmsr_cost_state_with_override_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        usize::MAX,
        0,
    )
}

/// Compute shifted LMSR cost $C(q; b)$ with single-outcome override using precomputed `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_cost_with_override_hoisted(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    override_idx: usize,
    override_delta_r: i128,
) -> Option<i128> {
    lmsr_cost_state_with_override_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        override_idx,
        override_delta_r,
    )
    .map(|s| s.cost_q64)
}

/// Compute shifted LMSR cost $C(-R; b)$ for current reserves using precomputed `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_cost_micro_q64_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
) -> Option<i128> {
    lmsr_cost_with_override_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        usize::MAX,
        0,
    )
}

/// Compute shifted LMSR cost $C(q; b)$ in `Q64.64` where virtual quantities are
/// $q_j = -(R_j + \Delta R_j)$ for $j \in \mathcal{A}$, with a single outcome `override_idx`
/// optionally shifted by signed `override_delta_r` (`-L` when buying YES, `+L` when selling YES).
#[inline(never)]
pub fn lmsr_cost_with_override_q64(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    override_idx: usize,
    override_delta_r: i128,
) -> Option<i128> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_cost_with_override_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        override_idx,
        override_delta_r,
    )
}

/// Evaluate exact shifted LMSR cost $C(-R; b)$ in `Q64.64` for current reserves `pool_yes_micro`.
/// Solvency invariant requires $C(-R; b) \le 0$.
#[inline(never)]
pub fn lmsr_cost_micro_q64(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
) -> Option<i128> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_cost_micro_q64_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
    )
}

/// Simultaneously compute LMSR cost $C(-R; b)$ in `Q64.64` AND normalized marginal probabilities
/// in basis points (`0..=10_000`, $\sum p_j \equiv 10\_000$), using precomputed `LmsrReciprocal`
/// and a single `1/sum_w` division (`1` Knuth-D division total, `0` duplicate `exp` calls).
#[inline(never)]
pub fn lmsr_cost_and_prices_bps_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    out_bps: &mut [u16; HYPER_SIMPLEX_MAX_OUTCOMES],
) -> Option<i128> {
    *out_bps = [0u16; HYPER_SIMPLEX_MAX_OUTCOMES];
    if !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n_outcomes)
        || pool_yes_micro.len() < n_outcomes
        || !(MIN_LMSR_B_MICRO_Q64..=MAX_LMSR_B_MICRO_Q64).contains(&b_micro_q64)
    {
        return None;
    }

    let pool = &pool_yes_micro[..n_outcomes];

    let mut min_r: u64 = u64::MAX;
    let mut active_cnt = 0usize;
    for (j, &r_j) in pool.iter().enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            if r_j < min_r {
                min_r = r_j;
            }
            active_cnt += 1;
        }
    }
    if active_cnt == 0 {
        return None;
    }

    let b_int = (b_micro_q64 >> 64).max(1);
    let max_diff_cutoff = b_int.saturating_mul(46);
    let mut weights = [0i128; HYPER_SIMPLEX_MAX_OUTCOMES];
    let w_slice = &mut weights[..n_outcomes];
    let mut sum_w: i128 = 0;
    let mut max_w: i128 = -1;
    let mut max_idx: usize = 0;

    for (j, (&r_j, w_slot)) in pool.iter().zip(w_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let diff = (r_j - min_r) as i128;
            let w = if diff == 0 {
                ONE_Q64
            } else if diff <= max_diff_cutoff {
                let u_q64 = mul_diff_inv_b_q64(diff, inv)?;
                exp_neg_lmsr_q64(u_q64)
            } else {
                0
            };
            *w_slot = w;
            sum_w += w;
            if w > max_w {
                max_w = w;
                max_idx = j;
            }
        }
    }
    if sum_w <= 0 {
        return None;
    }

    let ln_sum_q64 = ln_lmsr_q64(sum_w)?;
    let b_ln_q64 = mul_q64_floor(b_micro_q64, ln_sum_q64);
    let max_q_q64 = (-(min_r as i128)).checked_mul(ONE_Q64)?;
    let cost_q64 = max_q_q64.checked_add(b_ln_q64)?;

    // Single 1/sum_w hoist (1 Knuth-D division across all N outcomes!)
    let scale_bps_q64 = div_q64_floor(10_000i128 << 64, sum_w);
    let out_slice = &mut out_bps[..n_outcomes];
    let mut assigned_sum: u32 = 0;
    for (j, (&w, out_slot)) in w_slice.iter().zip(out_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let p_bps = (mul_q64_floor(w, scale_bps_q64) >> 64).clamp(0, 10_000) as u16;
            *out_slot = p_bps;
            assigned_sum += p_bps as u32;
        }
    }
    if let Some(slot) = out_slice.get_mut(max_idx) {
        if assigned_sum < 10_000 {
            *slot = slot.saturating_add((10_000 - assigned_sum) as u16);
        } else if assigned_sum > 10_000 {
            *slot = slot.saturating_sub((assigned_sum - 10_000) as u16);
        }
    }
    Some(cost_q64)
}

/// Hoisted variant of [`lmsr_prices_bps`] reusing precomputed `LmsrReciprocal` (`1` Knuth-D division).
#[inline(never)]
pub fn lmsr_prices_bps_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    out_bps: &mut [u16; HYPER_SIMPLEX_MAX_OUTCOMES],
) -> Option<()> {
    lmsr_cost_and_prices_bps_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        out_bps,
    )
    .map(|_| ())
}

/// Compute exact normalized LMSR marginal probabilities in basis points (`0..=10_000`) for all
/// `n_outcomes`, guaranteeing $\sum_{j \in \mathcal{A}} p_j \equiv 10\_000$ bps and $p_j = 0$
/// for eliminated or unused outcomes.
#[inline(never)]
pub fn lmsr_prices_bps(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    out_bps: &mut [u16; HYPER_SIMPLEX_MAX_OUTCOMES],
) -> Option<()> {
    *out_bps = [0u16; HYPER_SIMPLEX_MAX_OUTCOMES];
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_prices_bps_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        out_bps,
    )
}

/// Quote buying `buy_micro` micro-shares of `YES_{outcome_idx}` reusing `LmsrReciprocal`.
///
/// Uses `O(1)` delta update when `q_new <= before.max_q`, and `O(1)` re-centering at `M_1 = q_new`
/// when `q_new > before.max_q` so `exp(+Delta/b)` never overflows `i128`.
#[inline(never)]
pub fn lmsr_quote_buy_yes_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    outcome_idx: usize,
    buy_micro: u64,
) -> Option<u64> {
    if buy_micro == 0
        || buy_micro > MAX_LMSR_TRADE_MICRO
        || !is_outcome_active(n_outcomes, eliminated_mask, outcome_idx)
        || active_outcome_count(n_outcomes, eliminated_mask) < 2
    {
        return None;
    }
    let r_i = *pool_yes_micro.get(outcome_idx)?;
    if r_i == 0 {
        return None;
    }

    let before = lmsr_cost_state_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
    )?;
    let b_int = (b_micro_q64 >> 64).max(1);
    let max_diff_cutoff = b_int.saturating_mul(46);

    let q_old = -(r_i as i128);
    let q_new = q_old + (buy_micro as i128);
    let diff_old = before.max_q.saturating_sub(q_old);
    let w_old = if diff_old == 0 {
        ONE_Q64
    } else if diff_old <= max_diff_cutoff {
        exp_neg_lmsr_q64(mul_diff_inv_b_q64(diff_old, inv)?)
    } else {
        0
    };

    let c_after = if q_new > before.max_q {
        // O(1) re-centering at M_1 = q_new so exp(+Delta/b) never overflows i128
        let delta = q_new - before.max_q;
        let s_rem = before.sum_exp.saturating_sub(w_old);
        let exp_neg_delta = if delta <= max_diff_cutoff {
            exp_neg_lmsr_q64(mul_diff_inv_b_q64(delta, inv)?)
        } else {
            0
        };
        let s_1 = ONE_Q64.saturating_add(mul_q64_nearest(exp_neg_delta, s_rem));
        let ln_s1 = ln_lmsr_q64(s_1)?;
        let m1_q64 = q_new.checked_mul(ONE_Q64)?;
        m1_q64.checked_add(mul_q64_floor(b_micro_q64, ln_s1))?
    } else {
        let diff_new = before.max_q.saturating_sub(q_new);
        let w_new = if diff_new == 0 {
            ONE_Q64
        } else if diff_new <= max_diff_cutoff {
            exp_neg_lmsr_q64(mul_diff_inv_b_q64(diff_new, inv)?)
        } else {
            0
        };
        let sum_after = before.sum_exp - w_old + w_new;
        let ln_sum = ln_lmsr_q64(sum_after)?;
        let max_q_q64 = before.max_q.checked_mul(ONE_Q64)?;
        max_q_q64.checked_add(mul_q64_floor(b_micro_q64, ln_sum))?
    };

    let eps_q64 = (b_int * 128).max(0);
    let diff_q64 = c_after
        .checked_sub(before.cost_q64)?
        .saturating_add(eps_q64);
    // Ceiling in micro-shares (strictly favors pool solvency)
    let raw_cost = if diff_q64 <= 0 {
        1u64
    } else {
        let ceil_u = ((diff_q64 as u128).saturating_add((ONE_Q64 as u128) - 1)) >> 64;
        ceil_u.max(1) as u64
    };
    // Guarantee R'_i = R_i + delta_c - L >= 1 unconditionally (even under extreme exp underflow)
    let min_for_pos_reserve = if buy_micro >= r_i {
        (buy_micro - r_i).saturating_add(1)
    } else {
        1
    };
    let cost = raw_cost.max(min_for_pos_reserve).min(buy_micro);
    Some(cost)
}

/// Quote buying `buy_micro` micro-shares of `YES_{outcome_idx}` from the pool.
///
/// Returns exact micro-USDC cost $\Delta C = \lceil C(-(R - L e_i); b) - C(-R; b) \rceil \in [1, L]$.
/// Executing the trade mints $\Delta C$ complete sets into `pool_yes_micro` and delivers `L` of `YES_i`
/// to the user (`R'_i = R_i + DeltaC - L >= 1` unconditionally, `R'_j = R_j + DeltaC`).
#[inline(never)]
pub fn lmsr_quote_buy_yes(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    outcome_idx: usize,
    buy_micro: u64,
) -> Option<u64> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_quote_buy_yes_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        outcome_idx,
        buy_micro,
    )
}

/// Guarded hoisted variant of [`lmsr_quote_sell_yes`] returning `(payout_micro, used_fallback)`.
///
/// Implements the `[T4-C]` unique-argmax sell guard: when `q_old == before.max_q && before.argmax_count == 1`
/// and `(before.sum_exp - ONE_Q64) < (ONE_Q64 >> 4)`, falls back to re-centered
/// [`lmsr_cost_with_override_hoisted`] (`0` extra divisions, immune to `ln(0)` cancellation).
#[inline(never)]
pub fn lmsr_quote_sell_yes_guarded_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    outcome_idx: usize,
    sell_micro: u64,
) -> Option<(u64, bool)> {
    if sell_micro == 0
        || sell_micro > MAX_LMSR_TRADE_MICRO
        || !is_outcome_active(n_outcomes, eliminated_mask, outcome_idx)
        || active_outcome_count(n_outcomes, eliminated_mask) < 2
    {
        return None;
    }

    let pool = pool_yes_micro.get(..n_outcomes)?;
    let mut min_other_r: u64 = u64::MAX;
    for (j, &r_j) in pool.iter().enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            if r_j == 0 {
                return None;
            }
            if j != outcome_idx && r_j < min_other_r {
                min_other_r = r_j;
            }
        }
    }
    if min_other_r == u64::MAX {
        return None;
    }

    let before = lmsr_cost_state_hoisted(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
    )?;
    let q_old = -(*pool.get(outcome_idx)? as i128);
    let q_new = q_old - (sell_micro as i128);

    // [T4-C] Detect unique-argmax sell cancellation (`S_rem < ONE_Q64 >> 4`)
    let b_int = (b_micro_q64 >> 64).max(1);
    let is_unique_argmax_sell = q_old == before.max_q && before.argmax_count == 1;
    let s_rem = before.sum_exp.saturating_sub(ONE_Q64);
    let (c_after, used_fallback) = if is_unique_argmax_sell && s_rem < (ONE_Q64 >> 4) {
        let after_cost = lmsr_cost_with_override_hoisted(
            pool_yes_micro,
            n_outcomes,
            eliminated_mask,
            b_micro_q64,
            inv,
            outcome_idx,
            sell_micro as i128,
        )?;
        (after_cost, true)
    } else {
        let max_diff_cutoff = b_int.saturating_mul(46);
        let diff_old = before.max_q.saturating_sub(q_old);
        let w_old = if diff_old == 0 {
            ONE_Q64
        } else if diff_old <= max_diff_cutoff {
            exp_neg_lmsr_q64(mul_diff_inv_b_q64(diff_old, inv)?)
        } else {
            0
        };
        let diff_new = before.max_q.saturating_sub(q_new);
        let w_new = if diff_new <= max_diff_cutoff {
            exp_neg_lmsr_q64(mul_diff_inv_b_q64(diff_new, inv)?)
        } else {
            0
        };
        let sum_after = before.sum_exp - w_old + w_new;
        let ln_sum = ln_lmsr_q64(sum_after)?;
        let max_q_q64 = before.max_q.checked_mul(ONE_Q64)?;
        (
            max_q_q64.checked_add(mul_q64_floor(b_micro_q64, ln_sum))?,
            false,
        )
    };

    let eps_q64 = (b_int * 128).max(0);
    let diff_q64 = before
        .cost_q64
        .checked_sub(c_after)?
        .saturating_sub(eps_q64);
    let raw_payout = if diff_q64 <= 0 {
        0u64
    } else {
        (diff_q64 >> 64) as u64
    };
    // Strictly preserve R'_j >= 1 across all active outcomes and P <= L - 1
    let max_safe_burn = min_other_r.saturating_sub(1);
    let payout = raw_payout
        .min(sell_micro.saturating_sub(1))
        .min(max_safe_burn);
    Some((payout, used_fallback))
}

/// Quote selling `sell_micro` micro-shares of `YES_{outcome_idx}` reusing `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_quote_sell_yes_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    outcome_idx: usize,
    sell_micro: u64,
) -> Option<u64> {
    lmsr_quote_sell_yes_guarded_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        outcome_idx,
        sell_micro,
    )
    .map(|(payout, _)| payout)
}

/// Quote selling `sell_micro` micro-shares of `YES_{outcome_idx}` back into the pool.
///
/// Returns exact micro-USDC payout $P = \lfloor C(-R; b) - C(-(R + L e_i); b) \rfloor \in [0, L-1]$.
/// Executing the trade adds `L` to `pool_yes_micro[outcome_idx]` and burns `P` complete sets from the pool
/// (`R'_j = R_j - P >= 1` unconditionally).
#[inline(never)]
pub fn lmsr_quote_sell_yes(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    outcome_idx: usize,
    sell_micro: u64,
) -> Option<u64> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_quote_sell_yes_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        outcome_idx,
        sell_micro,
    )
}

/// Quote buying `buy_micro` micro-shares of `NO_{outcome_idx}` reusing `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_quote_buy_no_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    outcome_idx: usize,
    buy_micro: u64,
) -> Option<(u64, u64)> {
    let sell_yes_payout = lmsr_quote_sell_yes_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        outcome_idx,
        buy_micro,
    )?;
    let net_cost_micro = buy_micro.checked_sub(sell_yes_payout)?;
    Some((net_cost_micro, sell_yes_payout))
}

/// Quote buying `buy_micro` micro-shares of `NO_{outcome_idx}` ($O(1)$ NegRisk synthesis:
/// mint `L` complete sets for `L` micro-USDC and sell `L` `YES_i` to pool for `P`,
/// net user cost = `L - P` micro-USDC, user receives `L` of `YES_j` for all active $j \ne i$).
#[inline(never)]
pub fn lmsr_quote_buy_no(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    outcome_idx: usize,
    buy_micro: u64,
) -> Option<(u64, u64)> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_quote_buy_no_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        outcome_idx,
        buy_micro,
    )
}

/// Quote selling `sell_micro` micro-shares of `NO_{outcome_idx}` reusing `LmsrReciprocal`.
#[inline(never)]
pub fn lmsr_quote_sell_no_with_inv(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    inv: &LmsrReciprocal,
    outcome_idx: usize,
    sell_micro: u64,
) -> Option<(u64, u64)> {
    let buy_yes_cost = lmsr_quote_buy_yes_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        inv,
        outcome_idx,
        sell_micro,
    )?;
    let net_payout_micro = sell_micro.checked_sub(buy_yes_cost)?;
    Some((net_payout_micro, buy_yes_cost))
}

/// Quote selling `sell_micro` micro-shares of `NO_{outcome_idx}` (i.e. selling a bundle of `L` `YES_j`
/// for all active $j \ne i$: buy `L` `YES_i` from pool for $\Delta C$, merge `L` complete sets for `L`,
/// net user payout = `L - DeltaC` micro-USDC).
#[inline(never)]
pub fn lmsr_quote_sell_no(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    outcome_idx: usize,
    sell_micro: u64,
) -> Option<(u64, u64)> {
    let inv = compute_lmsr_reciprocal(b_micro_q64)?;
    lmsr_quote_sell_no_with_inv(
        pool_yes_micro,
        n_outcomes,
        eliminated_mask,
        b_micro_q64,
        &inv,
        outcome_idx,
        sell_micro,
    )
}

/// Quote zero-dilution proportional LP deposit minting `mint_lp_shares` against `total_lp_shares`.
///
/// Scales $b' = \lfloor (1 + \alpha) b \rfloor$ and $\Delta R_j = \lceil \alpha R_j \rceil$
/// with $\alpha = \text{mint\_lp\_shares} / \text{total\_lp\_shares}$.
/// Deposits $M = \max_{j \in \mathcal{A}} \Delta R_j$ complete sets and returns $(M - \Delta R_j)$
/// excess outcome shares directly to the LP's `HyperSimplexPosition` (0% dilution, 0 bps slippage).
#[inline(never)]
pub fn lmsr_quote_lp_deposit(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    total_lp_shares: u64,
    mint_lp_shares: u64,
) -> Option<LmsrLpDepositQuote> {
    if total_lp_shares == 0
        || mint_lp_shares == 0
        || !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n_outcomes)
        || pool_yes_micro.len() < n_outcomes
        || b_micro_q64 < MIN_LMSR_B_MICRO_Q64
    {
        return None;
    }
    let next_shares = total_lp_shares.checked_add(mint_lp_shares)?;
    let next_b = mul_div_floor_q64(b_micro_q64, next_shares as i128, total_lp_shares as i128);
    if next_b < b_micro_q64 || next_b > MAX_LMSR_B_MICRO_Q64 {
        return None;
    }

    let pool = &pool_yes_micro[..n_outcomes];
    let mut delta_reserves = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    let mut excess_yes = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    let dr_slice = &mut delta_reserves[..n_outcomes];
    let ex_slice = &mut excess_yes[..n_outcomes];
    let mut max_delta: u64 = 0;

    for (j, (&r_j, dr_slot)) in pool.iter().zip(dr_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let dr_i128 =
                mul_div_ceil_q64(r_j as i128, mint_lp_shares as i128, total_lp_shares as i128);
            if dr_i128 <= 0 || dr_i128 > (u64::MAX as i128) {
                return None;
            }
            let dr = dr_i128 as u64;
            let _ = r_j.checked_add(dr)?;
            *dr_slot = dr;
            if dr > max_delta {
                max_delta = dr;
            }
        }
    }
    if max_delta == 0 {
        return None;
    }

    for (j, (&dr, ex_slot)) in dr_slice.iter().zip(ex_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            *ex_slot = max_delta - dr;
        }
    }

    Some(LmsrLpDepositQuote {
        next_b_micro_q64: next_b,
        mint_sets_micro: max_delta,
        delta_reserves_micro: delta_reserves,
        excess_yes_micro: excess_yes,
    })
}

/// Quote provably safe LP withdrawal burning `burn_lp_shares` out of `total_lp_shares`.
///
/// Scales $b' = \lfloor (1 - f) b \rfloor$ and $\Delta R_j = \lfloor f R_j \rfloor$.
/// Because $\partial C / \partial b = H(p) \ge 0$, flooring both strictly preserves
/// $C(-R'; b') \le 0$. Auto-merges $\min_{j \in \mathcal{A}} \Delta R_j$ straight into USDC and
/// credits residual outcome shares into the LP's `HyperSimplexPosition`.
#[inline(never)]
pub fn lmsr_quote_lp_withdraw(
    pool_yes_micro: &[u64],
    n_outcomes: usize,
    eliminated_mask: u64,
    b_micro_q64: i128,
    total_lp_shares: u64,
    burn_lp_shares: u64,
) -> Option<LmsrLpWithdrawQuote> {
    if total_lp_shares == 0
        || burn_lp_shares == 0
        || burn_lp_shares > total_lp_shares
        || !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n_outcomes)
        || pool_yes_micro.len() < n_outcomes
    {
        return None;
    }

    let rem_shares = total_lp_shares - burn_lp_shares;
    let next_b = if rem_shares == 0 {
        0
    } else {
        mul_div_floor_q64(b_micro_q64, rem_shares as i128, total_lp_shares as i128)
    };

    let pool = &pool_yes_micro[..n_outcomes];
    let mut delta_reserves = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    let mut residual_yes = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    let dr_slice = &mut delta_reserves[..n_outcomes];
    let res_slice = &mut residual_yes[..n_outcomes];
    let mut min_delta: u64 = u64::MAX;

    for (j, (&r_j, dr_slot)) in pool.iter().zip(dr_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            let dr = if rem_shares == 0 {
                r_j
            } else {
                mul_div_floor_q64(r_j as i128, burn_lp_shares as i128, total_lp_shares as i128)
                    .max(0) as u64
            };
            *dr_slot = dr;
            if dr < min_delta {
                min_delta = dr;
            }
        }
    }
    if min_delta == u64::MAX {
        return None;
    }

    for (j, (&dr, res_slot)) in dr_slice.iter().zip(res_slice.iter_mut()).enumerate() {
        if (eliminated_mask & (1u64 << j)) == 0 {
            *res_slot = dr - min_delta;
        }
    }

    Some(LmsrLpWithdrawQuote {
        next_b_micro_q64: next_b,
        merged_usdc_micro: min_delta,
        delta_reserves_micro: delta_reserves,
        residual_yes_micro: residual_yes,
    })
}
