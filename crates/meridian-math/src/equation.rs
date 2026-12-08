//! Composable Rational Market Equations (`Invention #5` — `RATIO`, `SPREAD`, `PRODUCT`, `PROB_WEIGHTED`).
//!
//! Pure `#![no_std]` integer `u128`/`U256` math (`0` floats, Knuth Algorithm D `div64`).

use crate::i256::{div_u256_by_u128, div_u256_by_u128_checked, mul_u128_wide, mul_u64_wide};
use crate::q64::ONE_Q64;

pub const EQ_OP_NONE: u8 = 0;
pub const EQ_OP_RATIO: u8 = 1;
pub const EQ_OP_SPREAD: u8 = 2;
pub const EQ_OP_PRODUCT: u8 = 3;
pub const EQ_OP_PROB_WEIGHTED: u8 = 4;
/// Gate 5 (`Invention #6B`): Manipulation-proof `Boros-Native` Funding-Rate Perpetual.
pub const EQ_OP_FUNDING_RATE_EMA: u8 = 5;

pub const EQ_MIN_SCALE_EXP: i8 = -6;
pub const EQ_MAX_SCALE_EXP: i8 = 6;

/// `EQ_OP_FUNDING_RATE_EMA` (`#6B`) locked constants (`0` floats, pure `Q64.64` / micro-USDC).
pub const FUNDING_EMA_MIN_SCALE_EXP: i8 = -2;
pub const FUNDING_EMA_MAX_SCALE_EXP: i8 = 2;
pub const FUNDING_EMA_DEFAULT_PAR_USD: u16 = 100;
pub const FUNDING_EMA_MIN_PAR_USD: u16 = 10;
pub const FUNDING_EMA_MAX_PAR_USD: u16 = 10_000;
/// `-95%` APR lower clamp in signed `Q64.64` (`-0.95 * 2^64`).
pub const FUNDING_EMA_MIN_Q64: i128 = -((95 * ONE_Q64) / 100);
/// `+300%` APR upper clamp in signed `Q64.64` (`+3.00 * 2^64`).
pub const FUNDING_EMA_MAX_Q64: i128 = 3 * ONE_Q64;
/// Maximum EMA slew rate (`±0.02% APR/s = 0.0002 * 2^64 = ONE_Q64 / 5_000`, `B-P0-2`).
pub const MAX_FUNDING_SLEW_PER_SEC_Q64: i128 = ONE_Q64 / 5_000;
/// Minimum gated source market depth (`$50,000` = `50_000_000_000` micro-USDC, `B-P1-2`).
pub const FUNDING_EMA_MIN_SOURCE_DEPTH_MICRO: u64 = 50_000_000_000;
/// Funding-rate EMA time constant (`300` seconds = 5 minutes).
pub const FUNDING_EMA_WINDOW_SEC: i128 = 300;
/// Maximum aggregate funding-perp OI as a fraction of source `d_gate` (`2.5% = 250 bps`, `B-P0-2`).
pub const FUNDING_OI_SOURCE_CAP_BPS: u128 = 250;
/// Hard positive mark price floor (`$1.00 = 1_000_000` micro-USDC) for funding-rate perps.
pub const FUNDING_MIN_MARK_MICRO_USDC: u64 = 1_000_000;

/// Upper bound on synthetic equation mark price (`$100,000,000 / lot`, `< 2^47`).
pub const MAX_EQ_MARK_MICRO_USDC: u64 = 100_000_000_000_000;

/// Exact powers of 10 for `|scale_exp| in 0..=6`.
pub const POW10_U64: [u64; 7] = [1, 10, 100, 1_000, 10_000, 100_000, 1_000_000];

/// Evaluate a Composable Rational Market Equation in micro-USDC (`0` floats, exact `u128`/`U256`).
///
/// - `EQ_OP_RATIO (1)`: `(price_a_micro / price_b_micro) * 10^6 * 10^scale_exp`
/// - `EQ_OP_SPREAD (2)`: `(price_a_micro - price_b_micro) * 10^scale_exp + spread_bias_usd * 10^6`
/// - `EQ_OP_PRODUCT (3)`: `(price_a_micro * price_b_micro / 10^6) * 10^scale_exp`
/// - `EQ_OP_PROB_WEIGHTED (4)`: `price_a_micro * (event_prob_q64 / 2^64) * 10^scale_exp`
///
/// Returns `None` on invalid `eq_op`, out-of-range `scale_exp`, zero divisor/price, invalid probability,
/// or result exceeding `MAX_EQ_MARK_MICRO_USDC`. Floors valid results at `floor_micro.max(1)`.
#[inline(never)]
pub const fn eval_market_equation_micro_usdc(
    eq_op: u8,
    price_a_micro: u64,
    price_b_micro: u64,
    event_prob_q64: i128,
    spread_bias_usd: u16,
    scale_exp: i8,
    floor_micro: u64,
) -> Option<u64> {
    if scale_exp < EQ_MIN_SCALE_EXP || scale_exp > EQ_MAX_SCALE_EXP {
        return None;
    }
    let floor = if floor_micro == 0 { 1u64 } else { floor_micro };
    let (scale_num, scale_den): (u128, u128) = if scale_exp >= 0 {
        (POW10_U64[scale_exp as usize] as u128, 1u128)
    } else {
        (1u128, POW10_U64[(-scale_exp) as usize] as u128)
    };

    match eq_op {
        EQ_OP_NONE => {
            if price_a_micro == 0 || price_a_micro > MAX_EQ_MARK_MICRO_USDC {
                return None;
            }
            Some(if price_a_micro < floor {
                floor
            } else {
                price_a_micro
            })
        }
        EQ_OP_RATIO => {
            if price_a_micro == 0 || price_b_micro == 0 {
                return None;
            }
            let num = (price_a_micro as u128) * (1_000_000u128 * scale_num);
            let den = (price_b_micro as u128) * scale_den;
            let Some((q, _, _)) = div_u256_by_u128_checked(0, num, den) else {
                return None;
            };
            if q > (MAX_EQ_MARK_MICRO_USDC as u128) {
                return None;
            }
            let q_u64 = q as u64;
            Some(if q_u64 < floor { floor } else { q_u64 })
        }
        EQ_OP_SPREAD => {
            if price_a_micro == 0 || price_b_micro == 0 {
                return None;
            }
            let diff = (price_a_micro as i128) - (price_b_micro as i128);
            let scaled = if scale_exp >= 0 {
                diff * (scale_num as i128)
            } else {
                let (q, has_rem) = div_u256_by_u128(0, diff.unsigned_abs(), scale_den);
                if diff >= 0 {
                    q as i128
                } else if has_rem {
                    -(q as i128) - 1
                } else {
                    -(q as i128)
                }
            };
            let shifted = scaled + (spread_bias_usd as i128) * 1_000_000;
            if shifted > (MAX_EQ_MARK_MICRO_USDC as i128) {
                return None;
            }
            Some(if shifted <= (floor as i128) {
                floor
            } else {
                shifted as u64
            })
        }
        EQ_OP_PRODUCT => {
            if price_a_micro == 0 || price_b_micro == 0 {
                return None;
            }
            let prod_ab = mul_u64_wide(price_a_micro, price_b_micro);
            let (lo, hi) = mul_u128_wide(prod_ab, scale_num);
            let den = 1_000_000u128 * scale_den;
            let Some((q, _, _)) = div_u256_by_u128_checked(hi, lo, den) else {
                return None;
            };
            if q > (MAX_EQ_MARK_MICRO_USDC as u128) {
                return None;
            }
            let q_u64 = q as u64;
            Some(if q_u64 < floor { floor } else { q_u64 })
        }
        EQ_OP_PROB_WEIGHTED => {
            if price_a_micro == 0 || event_prob_q64 < 0 || event_prob_q64 > ONE_Q64 {
                return None;
            }
            if event_prob_q64 == 0 {
                return Some(floor);
            }
            let a_scaled = (price_a_micro as u128) * scale_num;
            let (lo, hi) = mul_u128_wide(a_scaled, event_prob_q64 as u128);
            if hi >= (1u128 << 64) {
                return None;
            }
            let shifted = ((lo >> 64) | (hi << 64)).saturating_add((lo >> 63) & 1);
            let q = if scale_den > 1 {
                let Some((qv, _, _)) = div_u256_by_u128_checked(0, shifted, scale_den) else {
                    return None;
                };
                qv
            } else {
                shifted
            };
            if q > (MAX_EQ_MARK_MICRO_USDC as u128) {
                return None;
            }
            let q_u64 = q as u64;
            Some(if q_u64 < floor { floor } else { q_u64 })
        }
        _ => None,
    }
}

/// Decode `par_micro_usdc` from `MarketEquationInitExt::feed_b_id` for `EQ_OP_FUNDING_RATE_EMA = 5`.
/// High 16 bits (`[16..32]`) MUST be zero; low 16 bits `0 => DEFAULT $100`, else `10..=10_000` USD.
#[inline(never)]
pub const fn funding_par_micro(feed_b_id: u32) -> Option<u64> {
    if (feed_b_id >> 16) != 0 {
        return None;
    }
    let raw_usd = (feed_b_id & 0xFFFF) as u16;
    let par_usd = if raw_usd == 0 {
        FUNDING_EMA_DEFAULT_PAR_USD
    } else if raw_usd < FUNDING_EMA_MIN_PAR_USD || raw_usd > FUNDING_EMA_MAX_PAR_USD {
        return None;
    } else {
        raw_usd
    };
    Some((par_usd as u64) * 1_000_000)
}

/// Compute `unit_100pct_micro = $100 * 10^scale_exp` in micro-USDC for `scale_exp in -2..=2`.
/// (`-2 => $1`, `-1 => $10`, `0 => $100`, `+1 => $1,000`, `+2 => $10,000`).
#[inline(never)]
pub const fn funding_unit_100pct_micro(scale_exp: i8) -> Option<u64> {
    if scale_exp < FUNDING_EMA_MIN_SCALE_EXP || scale_exp > FUNDING_EMA_MAX_SCALE_EXP {
        return None;
    }
    let unit = match scale_exp {
        -2 => 1_000_000u64,
        -1 => 10_000_000u64,
        0 => 100_000_000u64,
        1 => 1_000_000_000u64,
        2 => 10_000_000_000u64,
        _ => return None,
    };
    Some(unit)
}

/// Evaluate `EQ_OP_FUNDING_RATE_EMA = 5` mark price in micro-USDC (`0` floats, nearest rounding):
///   `mark = clamp(par_micro + round_nearest(clamp(ema_q64, -95%, +300%) * unit_100pct / 2^64), $1, MAX_EQ_MARK_MICRO_USDC)`.
#[inline(never)]
pub const fn eval_funding_rate_mark_micro(
    ema_q64: i128,
    par_micro: u64,
    scale_exp: i8,
) -> Option<u64> {
    let Some(unit_micro) = funding_unit_100pct_micro(scale_exp) else {
        return None;
    };
    let clamped_ema = if ema_q64 < FUNDING_EMA_MIN_Q64 {
        FUNDING_EMA_MIN_Q64
    } else if ema_q64 > FUNDING_EMA_MAX_Q64 {
        FUNDING_EMA_MAX_Q64
    } else {
        ema_q64
    };
    // `|clamped_ema| <= 3 * 2^64 < 6e19`, `unit_micro <= 1e10` => product `< 6e29 << i128::MAX`
    let prod = clamped_ema * (unit_micro as i128);
    let delta_micro = if prod >= 0 {
        (prod + (1i128 << 63)) >> 64
    } else {
        -((-prod + (1i128 << 63)) >> 64)
    };
    let raw_mark = (par_micro as i128) + delta_micro;
    if raw_mark <= (FUNDING_MIN_MARK_MICRO_USDC as i128) {
        Some(FUNDING_MIN_MARK_MICRO_USDC)
    } else if raw_mark >= (MAX_EQ_MARK_MICRO_USDC as i128) {
        Some(MAX_EQ_MARK_MICRO_USDC)
    } else {
        Some(raw_mark as u64)
    }
}

/// Step the slew-capped 300s funding-rate EMA in `Q64.64` (`#6B`, `B-P0-2`, `B-P0-3`):
/// - Clamps `r_inst_q64` to `[-95% APR, +300% APR]`.
/// - `dt_eff = 1` on cold init (`!initialized`), else `dt_raw_s.clamp(1, 10)` (anti-hiatus jump).
/// - `raw_ema = (prev_ema * (300 - dt_eff) + r_clamped * dt_eff) / 300`.
/// - Slew-capped by `±0.02% APR/s * dt_eff` (`max ±0.20% APR/crank`).
#[inline(never)]
pub const fn step_funding_rate_ema_q64(
    prev_ema_q64: i128,
    r_inst_q64: i128,
    dt_raw_s: i64,
    initialized: bool,
) -> i128 {
    let r_clamped = if r_inst_q64 < FUNDING_EMA_MIN_Q64 {
        FUNDING_EMA_MIN_Q64
    } else if r_inst_q64 > FUNDING_EMA_MAX_Q64 {
        FUNDING_EMA_MAX_Q64
    } else {
        r_inst_q64
    };
    let dt_eff: i128 = if !initialized || dt_raw_s <= 1 {
        1
    } else if dt_raw_s >= 10 {
        10
    } else {
        dt_raw_s as i128
    };
    let num = prev_ema_q64 * (FUNDING_EMA_WINDOW_SEC - dt_eff) + r_clamped * dt_eff;
    let (q, _) = div_u256_by_u128(0, num.unsigned_abs(), FUNDING_EMA_WINDOW_SEC as u128);
    let raw_ema = if num < 0 { -(q as i128) } else { q as i128 };
    let max_step = MAX_FUNDING_SLEW_PER_SEC_Q64 * dt_eff;
    let lo = prev_ema_q64.saturating_sub(max_step);
    let hi = prev_ema_q64.saturating_add(max_step);
    let slewed = if raw_ema < lo {
        lo
    } else if raw_ema > hi {
        hi
    } else {
        raw_ema
    };
    if slewed < FUNDING_EMA_MIN_Q64 {
        FUNDING_EMA_MIN_Q64
    } else if slewed > FUNDING_EMA_MAX_Q64 {
        FUNDING_EMA_MAX_Q64
    } else {
        slewed
    }
}

/// Compute aggregate OI notional ceiling for `EQ_OP_FUNDING_RATE_EMA = 5` (`B-P0-2`):
///   `cap = min(2.5 * d_eff_fund, 2.5% * d_gate_src)` in micro-USDC.
#[inline(never)]
pub const fn compute_funding_oi_cap_micro(d_eff_fund_micro: u64, d_gate_src_micro: u64) -> u128 {
    let cap_fund = ((d_eff_fund_micro as u128) * 5) >> 1;
    let cap_src = (d_gate_src_micro / 40) as u128;
    if cap_fund < cap_src {
        cap_fund
    } else {
        cap_src
    }
}
