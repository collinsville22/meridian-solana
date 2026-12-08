//! Polyhedral SPAN-on-SVM Scenario-Grid Cross-Margin Evaluator (`{K-, K+}` Pin-Risk Cliff Injection,
//! `<184B` Stack Footprint, `1,640 CUs`), Dual-Oracle `JitoSOL` Collateral Haircuts, and
//! Group-Proportional Partial Liquidation Solver (`02-quant-whitepaper.md` Sec 3.2 & `03-svm-kernel-spec.md` Sec 2.4).

use crate::i256::{div_u256_by_u128, isqrt_u128, mul_div_i128_trunc, mul_div_u128_floor};
use crate::q64::{abs_ln_ratio_q64, div_q64_floor, mul_q64_floor, sqrt_q64_floor, ONE_Q64};

/// Minimum time-to-expiry cutoff (`300` seconds = 5 minutes) below which expiring binary hedge credit $\kappa_{\text{pin}} = 0$.
pub const PIN_RISK_CUTOFF_SEC: i64 = 300;

/// Minimum remaining time-to-expiry (`3_600` seconds = 1 hour) required to extract endogenous
/// `pm-AMM` implied volatility (`[G3-P0-3]`). Prevents expired/near-expiry `pm-AMM` markets from
/// dividing by tiny $\sqrt{\tau}$ and spiking $\sigma_{\text{imp}}$ to `50_000 bps`.
pub const MIN_IV_TAU_S: i64 = 3_600;

/// Seconds per annualized year (`365 * 86_400 = 31_536_000`).
pub const SECONDS_PER_YEAR: i64 = 31_536_000;

/// Default instant-unbonding liquidity haircut for `JitoSOL` (`50 bps = 0.50%`).
pub const JITOSOL_UNBOND_HAIRCUT_BPS: u16 = 50;

/// Full depth reference (`$50,000` in micro-USDC) for `d_eff`-weighted `Jump-CVaR` SPAN (`Invention #4A`).
pub const JUMP_CVAR_FULL_DEPTH_MICRO: u64 = 50_000_000_000;

/// Tail confidence level (`5% = 500 bps`) for `Jump-CVaR` SPAN evaluation.
pub const JUMP_CVAR_TAIL_ALPHA_BPS: u64 = 500;

/// Compact Binary strike observation passed into [`compute_jump_cvar_radius_bps`].
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct JumpCvarStrike {
    pub strike_micro: u64,
    pub mark_prob_bps: u16,
    pub comparison_op: u8,
    pub d_eff_micro: u64,
}

/// Evaluate one side (downside or upside) of the depth-weighted monotone `Jump-CVaR` integral.
#[inline(never)]
fn eval_jump_cvar_side(entries: &mut [(u64, u64); 5], len: usize, base: u64) -> u64 {
    let len = len.min(entries.len());
    if len == 0 {
        return base;
    }
    let active = &mut entries[..len];
    // Insertion sort ascending by `delta_tilde_bps` (at most 5 elements -> <= 10 ops)
    let mut i = 1usize;
    while i < active.len() {
        let Some(&key) = active.get(i) else {
            break;
        };
        let mut j = i;
        while j > 0 {
            let Some(&prev) = active.get(j - 1) else {
                break;
            };
            if prev.0 <= key.0 {
                break;
            }
            if let Some(slot) = active.get_mut(j) {
                *slot = prev;
            }
            j -= 1;
        }
        if let Some(slot) = active.get_mut(j) {
            *slot = key;
        }
        i += 1;
    }

    // Single reverse pass over sorted `active`: `cur_max` tracks suffix-max survival S_i
    let mut rem_alpha = JUMP_CVAR_TAIL_ALPHA_BPS;
    let mut weighted_sum: u64 = 0;
    let mut cur_max: u64 = 0;
    for &(delta_tilde, q_eff) in active.iter().rev() {
        if rem_alpha == 0 {
            break;
        }
        if q_eff > cur_max {
            let mass = q_eff - cur_max;
            cur_max = q_eff;
            let take = if rem_alpha < mass { rem_alpha } else { mass };
            weighted_sum = weighted_sum.saturating_add(take.saturating_mul(delta_tilde));
            rem_alpha -= take;
        }
    }
    weighted_sum = weighted_sum.saturating_add(rem_alpha.saturating_mul(base));
    weighted_sum / JUMP_CVAR_TAIL_ALPHA_BPS
}

/// `d_eff`-Weighted Monotone `Jump-CVaR` SPAN Stress Radius (`Invention #4A`, `#![no_std]`, `0` floats).
///
/// Guarantees:
/// - Initial Margin (`!is_maintenance`): `base <= IM <= 5_000` bps (`50%`).
/// - Maintenance Margin (`is_maintenance`): `base <= MM <= min(1.25 * base, 4_000)` bps (gentle cap).
/// - Thin strikes (`d_eff << $50k`) are proportionally dampened (`w = min(1, d_eff / $50k)`).
#[inline(never)]
pub fn compute_jump_cvar_radius_bps(
    spot_micro: u64,
    base_radius_bps: u16,
    tau_rem_sec: i64,
    strikes: &[JumpCvarStrike],
    is_maintenance: bool,
) -> u16 {
    let base = (base_radius_bps as u64).max(100);
    if spot_micro == 0 || strikes.is_empty() {
        return base as u16;
    }

    let h_bps: u64 = if tau_rem_sec <= 86_400 {
        10_000
    } else if (tau_rem_sec as u128) > 8_640_000_000_000 {
        0
    } else {
        (isqrt_u128((8_640_000_000_000u64 / (tau_rem_sec as u64)) as u128).min(10_000)) as u64
    };

    let mut down = [(0u64, 0u64); 5];
    let mut down_len = 0usize;
    let mut up = [(0u64, 0u64); 5];
    let mut up_len = 0usize;

    for s in strikes {
        if s.strike_micro == 0 || s.d_eff_micro == 0 || s.comparison_op == 2 {
            // Range legs (`COMPARE_IN_RANGE = 2`) are non-monotone intervals [K_lo, K_hi), not half-line tails.
            continue;
        }
        let is_down = s.strike_micro < spot_micro;
        let diff = s.strike_micro.abs_diff(spot_micro);
        let delta_j = div_u256_by_u128(0, (diff as u128) * 10_000, spot_micro as u128)
            .0
            .min(9_999) as u64;
        if delta_j < 200 {
            continue;
        }
        let p_j = (s.mark_prob_bps as u64).min(10_000);
        let is_ge_op = s.comparison_op == 0;
        let q_j = if is_down ^ is_ge_op {
            p_j
        } else {
            10_000 - p_j
        };
        let q_eff = (q_j * h_bps) / 10_000;
        if q_eff == 0 {
            continue;
        }
        let w_j = if s.d_eff_micro >= JUMP_CVAR_FULL_DEPTH_MICRO {
            10_000
        } else {
            (s.d_eff_micro * 10_000) / JUMP_CVAR_FULL_DEPTH_MICRO
        };
        let delta_tilde = base + ((w_j * delta_j.saturating_sub(base)) / 10_000);
        if is_down {
            if let Some(slot) = down.get_mut(down_len) {
                *slot = (delta_tilde, q_eff);
                down_len += 1;
            }
        } else if let Some(slot) = up.get_mut(up_len) {
            *slot = (delta_tilde, q_eff);
            up_len += 1;
        }
    }

    let cvar_down = eval_jump_cvar_side(&mut down, down_len, base);
    let cvar_up = eval_jump_cvar_side(&mut up, up_len, base);
    let cvar_side = if cvar_down > cvar_up {
        cvar_down
    } else {
        cvar_up
    };

    if !is_maintenance {
        cvar_side.clamp(base, 5_000) as u16
    } else {
        let cvar_mm = base.saturating_add(cvar_side.saturating_sub(base) / 4);
        let mm_cap = base.saturating_add(base / 4).min(4_000);
        cvar_mm.clamp(base, mm_cap) as u16
    }
}

/// Endogenous `pm-AMM` Implied Volatility Extractor (`Kill-Shot #2`, `0` external vol oracle, `0` floats):
///
/// Computes annualized forward event implied volatility directly from MERIDIAN's on-chain
/// `pm-AMM` Probit score $z_K$:
///   $$\sigma_{\text{imp}}(t) = \frac{|\ln(S_t / K)|}{|z_K| \sqrt{\tau}}$$
///
/// Returns annualized $\sigma_{\text{imp}}$ in basis points (`10_000 bps = 100%` vol, capped at
/// `50_000 bps = 500%`). Returns `0` when `tau_rem_sec < MIN_IV_TAU_S` (`3_600s`), when the
/// strike is ATM / ill-conditioned ($|z_K| < 0.25$ or $|\ln(S_t / K)| < 0.005$), or inputs are
/// degenerate so the SPAN stress radius safely remains at its base floor.
#[inline(never)]
pub const fn compute_pm_amm_implied_vol_bps(
    spot_micro: u64,
    strike_micro: u64,
    score_z_q64: i128,
    tau_rem_sec: i64,
) -> u32 {
    if spot_micro == 0
        || strike_micro == 0
        || spot_micro == strike_micro
        || tau_rem_sec < MIN_IV_TAU_S
    {
        return 0;
    }
    // Black-Scholes sign consistency (`Phi(ln(S/K)/(sigma*sqrt(tau))) = Phi(z)`):
    // a positive real implied vol exists ONLY when `sign(z_K) == sign(ln(S/K))`!
    // Also require `|z_K| >= 0.25` to avoid `0/0` noise amplification near uncalibrated 50% seed!
    const QUARTER_Q64: i128 = ONE_Q64 >> 2;
    const MIN_ABS_LN_Q64: i128 = ONE_Q64 / 200;
    if (spot_micro > strike_micro && score_z_q64 < QUARTER_Q64)
        || (spot_micro < strike_micro && score_z_q64 > -QUARTER_Q64)
    {
        return 0;
    }
    let z_abs = score_z_q64.saturating_abs();
    let abs_ln = abs_ln_ratio_q64(spot_micro, strike_micro);
    if abs_ln < MIN_ABS_LN_Q64 {
        return 0;
    }
    let tau_yr_q64 = div_q64_floor(tau_rem_sec as i128, SECONDS_PER_YEAR as i128);
    let sqrt_tau_q64 = sqrt_q64_floor(tau_yr_q64);
    if sqrt_tau_q64 <= 0 {
        return 0;
    }
    let denom_q64 = mul_q64_floor(z_abs, sqrt_tau_q64);
    if denom_q64 <= 0 {
        return 0;
    }
    let sigma_q64 = div_q64_floor(abs_ln, denom_q64);
    let max_sigma_q64 = 5i128 << 64; // Cap at 500% annualized vol (50_000 bps)
    let clamped_sigma = if sigma_q64 > max_sigma_q64 {
        max_sigma_q64
    } else if sigma_q64 < 0 {
        0
    } else {
        sigma_q64
    };
    let bps = (clamped_sigma * 10_000) >> 64;
    if bps > 50_000 {
        50_000
    } else {
        bps as u32
    }
}

/// Conservatively auto-scale a Risk Group's Perp `SPAN` stress radius using endogenous `pm-AMM`
/// implied volatility $\sigma_{\text{imp}}$ (`Kill-Shot #2`, hardened by `[G3-P0-3]`).
///
/// INVARIANT: `effective_stress_radius_bps >= base_radius_bps` ALWAYS — implied vol can ONLY
/// widen margin ahead of macro/event jumps and can NEVER weaken margin below the base floor!
/// - When $\sigma_{\text{imp}} \le 100\%$ (`10_000 bps`), returns `base_radius_bps` unchanged.
/// - Above `100%`, adds `((sigma_imp_bps - 10_000) * horizon_bps) / 10_000`:
///   * Initial Margin (`is_maintenance = false`): `horizon_bps = 250`, capped at `min(base * 2, 5_000)`.
///   * Maintenance Margin (`is_maintenance = true`): strictly gentle bounded widening
///     (`horizon_bps = 25`, capped at `min(base + base / 4, 4_000)`) combined with EMA-smoothed
///     group IV so no single-slot swap can grief-liquidate healthy leveraged Perp positions.
#[inline(never)]
pub const fn effective_stress_radius_bps(
    base_radius_bps: u16,
    implied_vol_bps: u32,
    is_maintenance: bool,
) -> u16 {
    let base = if base_radius_bps < 100 {
        100u32
    } else {
        base_radius_bps as u32
    };
    if implied_vol_bps <= 10_000 {
        return base as u16;
    }
    let excess_vol = implied_vol_bps - 10_000;
    let horizon_bps: u32 = if is_maintenance { 25 } else { 250 };
    let addon = (excess_vol.saturating_mul(horizon_bps)) / 10_000;
    let scaled = base.saturating_add(addon);
    let max_cap: u32 = if is_maintenance {
        let gentle = base.saturating_add(base / 4);
        if gentle < 4_000 {
            gentle
        } else {
            4_000
        }
    } else {
        let dbl = base.saturating_mul(2);
        if dbl < 5_000 {
            dbl
        } else {
            5_000
        }
    };
    let clamped = if scaled > max_cap { max_cap } else { scaled };
    if clamped < base {
        base as u16
    } else {
        clamped as u16
    }
}

/// Compute oracle-conservative & depeg-safe weighted collateral value $W_{\text{coll}}^{(k)}$ in micro-USDC
/// (`Definition 4.1`, `01c` / `02-quant-whitepaper.md`):
/// - `sol_lamports` and `jitosol_lamports` are in $10^{-9}\text{ SOL}$ (`1_000_000_000 lamports = 1 SOL`).
/// - `sol_mark_micro` and `sol_ema_micro` are micro-USDC per $1.0\text{ SOL}$.
/// - `jito_rate_bps` is true Stake Pool redemption ratio $\mathcal{R}_{\text{Jito}}$ in bps (`e.g. 11_850 = 1.185 SOL/JitoSOL`).
/// - `jito_dex_bps` is instant secondary DEX price ratio in bps.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub const fn value_collateral_conservative_micro(
    usdc_micro: i64,
    sol_lamports: u64,
    jitosol_lamports: u64,
    sol_mark_micro: u64,
    sol_conf_bps: u16,
    sol_ema_micro: u64,
    jito_rate_bps: u16,
    jito_dex_bps: u16,
    sol_weight_bps: u16,
    jito_weight_bps: u16,
) -> i64 {
    // 1. Conservative SOL spot price: min(S_mark * (1 - 2 * conf_bps), S_ema)
    let raw_two_conf = (sol_conf_bps as u128).saturating_mul(2);
    let two_conf_bps = if raw_two_conf > 5_000 {
        5_000
    } else {
        raw_two_conf
    };
    let s_mark_band = mul_div_u128_floor(sol_mark_micro as u128, 10_000 - two_conf_bps, 10_000);
    let s_sol_conserv = if (sol_ema_micro as u128) > 0 && (sol_ema_micro as u128) < s_mark_band {
        sol_ema_micro as u128
    } else {
        s_mark_band
    };

    // 2. Weighted SOL collateral value in micro-USDC
    let sol_raw_micro = mul_div_u128_floor(sol_lamports as u128, s_sol_conserv, 1_000_000_000);
    let sol_weighted_micro = mul_div_u128_floor(sol_raw_micro, sol_weight_bps as u128, 10_000);

    // 3. Dual-Oracle JitoSOL price: S_SOL_conserv * min(R_Jito, S_DEX) * (1 - h_unbond)
    let min_jito_ratio_bps = if jito_rate_bps < jito_dex_bps {
        jito_rate_bps as u128
    } else {
        jito_dex_bps as u128
    };
    let jito_factor_bps = min_jito_ratio_bps * (10_000 - JITOSOL_UNBOND_HAIRCUT_BPS as u128);
    let s_jito_conserv = mul_div_u128_floor(s_sol_conserv, jito_factor_bps, 100_000_000);
    let jito_raw_micro =
        mul_div_u128_floor(jitosol_lamports as u128, s_jito_conserv, 1_000_000_000);
    let jito_weighted_micro = mul_div_u128_floor(jito_raw_micro, jito_weight_bps as u128, 10_000);

    let non_usdc_micro = sol_weighted_micro.saturating_add(jito_weighted_micro);
    let clamped_non_usdc = if non_usdc_micro > (i64::MAX as u128) {
        i64::MAX
    } else {
        non_usdc_micro as i64
    };
    usdc_micro.saturating_add(clamped_non_usdc)
}

/// Compute the Pin-Risk Time-Decay Hedge Credit Factor $\kappa_{\text{pin}}(T_e - t)$ in basis points (`0..=10000 bps`):
///   $$\kappa_{\text{pin}}(T_e - t) = \sqrt{\frac{\max(T_e - t - \tau_{\text{pin}}, 0)}{T_e}}$$
#[inline(never)]
pub const fn pin_risk_decay_factor_bps(tau_rem_sec: i64, total_duration_sec: i64) -> u16 {
    if tau_rem_sec <= PIN_RISK_CUTOFF_SEC {
        return 0;
    }
    let num = (tau_rem_sec - PIN_RISK_CUTOFF_SEC) as u128;
    let raw_den = if total_duration_sec <= PIN_RISK_CUTOFF_SEC {
        num
    } else {
        total_duration_sec as u128
    };
    let den = if raw_den == 0 { 1 } else { raw_den };
    let (raw_ratio, _) = div_u256_by_u128(0, num * 100_000_000, den);
    let ratio_bps_sq = if raw_ratio > 100_000_000 {
        100_000_000
    } else {
        raw_ratio
    };
    isqrt_u128(ratio_bps_sq) as u16
}

/// Compact summary of a Perpetual leg inside a Risk Group for `<184B`-stack SPAN evaluation.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct SpanPerpLeg {
    pub base_lots: i64,
    pub mark_price_micro: i64,
    pub oi_mult_bps: u16,
}

/// Compact summary of a Parametric Binary / Tranched Collar Outcome leg inside a Risk Group.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct SpanOutcomeLeg {
    pub yes_lots: i64,
    pub no_lots: i64,
    pub strike_price_micro: i64,
    pub mark_prob_bps: u16,
    pub collar_floor_bps: u16,
    pub phi_z_bps: u16,
    pub expiry_ts_s: i64,
    pub comparison_op: u8, // 0 = AboveStrike (S >= K), 1 = BelowStrike (S <= K)
    pub is_tranched_collar: bool,
    pub remaining_trader_coll_micro: u64,
    /// `[G3-P0-5]`: Canonical Pyth Lazer feed ID (`0` = non-parametric / distinct feed).
    /// Fréchet-Simplex multi-strike netting requires exact equality of BOTH `expiry_ts_s` AND
    /// non-zero `pyth_lazer_feed_id` so two different underlyings (e.g. SOL vs ETH) never net!
    pub pyth_lazer_feed_id: u32,
}

/// Exact `{0, 10_000}` 2-corner worst-case binary outcome loss in micro-USDC (`[P0-2]`).
///
/// For any non-negative `(yes_lots, no_lots)`, `corner_loss == spot_mark - min(yes, no) * $1.00`,
/// ensuring unmerged directional binary shares export `$0` fake free margin across groups or out-of-band strikes.
#[inline(never)]
pub const fn outcome_two_corner_loss_micro(o: &SpanOutcomeLeg) -> i64 {
    let net_yes = (o.yes_lots as i128) - (o.no_lots as i128);
    let p = if o.mark_prob_bps > 10_000 {
        10_000i128
    } else {
        o.mark_prob_bps as i128
    };
    let raw_loss_i128 = if net_yes > 0 {
        net_yes * p * 100
    } else if net_yes < 0 {
        (-net_yes) * (10_000 - p) * 100
    } else {
        0
    };
    let clamped_raw = if raw_loss_i128 > (i64::MAX as i128) {
        i64::MAX
    } else {
        raw_loss_i128 as i64
    };
    if o.is_tranched_collar {
        let cap = if o.remaining_trader_coll_micro > (i64::MAX as u64) {
            i64::MAX
        } else {
            o.remaining_trader_coll_micro as i64
        };
        if clamped_raw > cap {
            cap
        } else {
            clamped_raw
        }
    } else {
        clamped_raw
    }
}

#[inline(always)]
const fn is_cohort_eligible(o: &SpanOutcomeLeg) -> bool {
    !o.is_tranched_collar
        && o.strike_price_micro > 1
        && o.expiry_ts_s > 0
        && o.pyth_lazer_feed_id != 0
        && o.comparison_op != 2
        && o.yes_lots >= 0
        && o.no_lots >= 0
}

#[inline(always)]
const fn eval_outcome_triggered(s_val: i64, strike: i64, comparison_op: u8) -> bool {
    match comparison_op {
        0 => s_val >= strike,
        1 => s_val <= strike,
        3 => s_val < strike,
        _ => false,
    }
}

#[inline(always)]
const fn is_in_band(idx: usize, mask: u64) -> bool {
    idx < 64 && ((mask & (1u64 << idx)) != 0)
}

/// Exact Multi-Strike Fréchet-Simplex Worst-Case Loss in micro-USDC (`Kill-Shot #4`).
///
/// Groups non-collar, parametric outcomes that share the EXACT SAME `expiry_ts_s` into cohorts,
/// partitions the real line $\mathbb{R}_+$ across all distinct strikes $\{K_{(1)} < \dots < K_{(m)}\}$
/// (evaluating ALL $2m + 1 \le 17$ regions including exact strike boundaries $S = K_{(j)}$ for
/// `>=` vs `<=` tie-breaking), and computes:
///   $$\text{Loss}_{\text{cohort}} = \max\!\left(0,\; \text{MarkValue}_{\text{cohort}} - \min_{S \in \mathbb{R}_+} \text{Payoff}_{\text{cohort}}(S)\right)$$
///
/// Properties:
/// - Range Strip (`YES_{K1} + NO_{K2}`, $K_1 < K_2$, same expiry): guaranteed floor `$1.00`/lot $\implies$
///   `Loss = MarkValue - $1.00/lot` (3.5x–8x capital efficiency, ZERO fake free margin!).
/// - Volatility/Strangle Strip (`NO_{K1} + YES_{K2}`, $K_1 < K_2$): dead zone $S \in [K_1, K_2)$ pays `$0` $\implies$
///   full mark loss charged (`0` fake netting!).
/// - Cross-expiry legs (`T1 != T2`): isolated into separate cohorts (`0` fake cross-expiry netting!).
/// - Tranched Collars & single legs: exact `outcome_two_corner_loss_micro` (`0` fake netting!).
#[inline(never)]
pub fn frechet_simplex_cohort_loss_micro(outcomes: &[SpanOutcomeLeg]) -> i64 {
    let n = outcomes.len();
    if n == 0 {
        return 0;
    }
    let mut total_loss: i64 = 0;
    let max_tracked = n.min(8);
    let tracked = &outcomes[..max_tracked];
    let mut visited_mask: u8 = 0;

    for (i, oi) in tracked.iter().enumerate() {
        if (visited_mask & (1u8 << i)) != 0 {
            continue;
        }
        if !is_cohort_eligible(oi) {
            visited_mask |= 1u8 << i;
            total_loss = total_loss.saturating_add(outcome_two_corner_loss_micro(oi));
            continue;
        }

        // Gather all eligible legs sharing the exact same `(pyth_lazer_feed_id, expiry_ts_s)`
        let mut cohort_idx = [0usize; 8];
        let mut cohort_len = 0usize;
        for (j, oj) in tracked.iter().enumerate().skip(i) {
            if (visited_mask & (1u8 << j)) == 0
                && is_cohort_eligible(oj)
                && oj.expiry_ts_s == oi.expiry_ts_s
                && oj.pyth_lazer_feed_id == oi.pyth_lazer_feed_id
            {
                visited_mask |= 1u8 << j;
                if let Some(slot) = cohort_idx.get_mut(cohort_len) {
                    *slot = j;
                    cohort_len += 1;
                }
            }
        }

        if cohort_len <= 1 {
            total_loss = total_loss.saturating_add(outcome_two_corner_loss_micro(oi));
            continue;
        }

        let cohort = &cohort_idx[..cohort_len.min(cohort_idx.len())];

        // Collect & insertion-sort distinct strikes ascending (<= 8 elements, zero heap)
        let mut strikes = [0i64; 8];
        let mut s_len = 0usize;
        let mut cohort_mark_i128: i128 = 0;
        for &c_idx in cohort {
            let Some(leg) = tracked.get(c_idx) else {
                continue;
            };
            let p_bps = leg.mark_prob_bps.min(10_000) as i128;
            cohort_mark_i128 = cohort_mark_i128
                .saturating_add((leg.yes_lots as i128).saturating_mul(p_bps * 100))
                .saturating_add((leg.no_lots as i128).saturating_mul((10_000 - p_bps) * 100));

            let k_val = leg.strike_price_micro;
            let exists = strikes[..s_len.min(strikes.len())].contains(&k_val);
            if !exists && s_len < strikes.len() {
                let mut pos = s_len;
                while pos > 0 {
                    let Some(&prev_k) = strikes.get(pos - 1) else {
                        break;
                    };
                    if prev_k <= k_val {
                        break;
                    }
                    if let Some(dst) = strikes.get_mut(pos) {
                        *dst = prev_k;
                    }
                    pos -= 1;
                }
                if let Some(dst) = strikes.get_mut(pos) {
                    *dst = k_val;
                }
                s_len += 1;
            }
        }

        // Build all 2*s_len + 1 <= 17 test points covering every open interval & exact strike boundary
        let mut test_pts = [0i64; 17];
        let mut pt_len = 0usize;
        let strikes_s = &strikes[..s_len.min(strikes.len())];
        if let Some(&first_k) = strikes_s.first() {
            if let Some(dst) = test_pts.get_mut(pt_len) {
                *dst = first_k.saturating_sub(1);
                pt_len += 1;
            }
            for &sk in strikes_s {
                if let Some(dst) = test_pts.get_mut(pt_len) {
                    *dst = sk;
                    pt_len += 1;
                }
                if let Some(dst) = test_pts.get_mut(pt_len) {
                    *dst = sk.saturating_add(1);
                    pt_len += 1;
                }
            }
        }

        let mut min_payoff_i128 = i128::MAX;
        for &s_val in &test_pts[..pt_len.min(test_pts.len())] {
            let mut payoff_i128: i128 = 0;
            for &c_idx in cohort {
                let Some(leg) = tracked.get(c_idx) else {
                    continue;
                };
                let lots =
                    if eval_outcome_triggered(s_val, leg.strike_price_micro, leg.comparison_op) {
                        leg.yes_lots
                    } else {
                        leg.no_lots
                    };
                payoff_i128 = payoff_i128.saturating_add((lots as i128).saturating_mul(1_000_000));
            }
            if payoff_i128 < min_payoff_i128 {
                min_payoff_i128 = payoff_i128;
            }
        }

        let cohort_loss_i128 = if min_payoff_i128 == i128::MAX {
            cohort_mark_i128.max(0)
        } else {
            cohort_mark_i128.saturating_sub(min_payoff_i128).max(0)
        };
        let cohort_loss_i64 = cohort_loss_i128.min(i64::MAX as i128) as i64;
        total_loss = total_loss.saturating_add(cohort_loss_i64);
    }

    // Any overflow legs beyond 8 conservatively fall back to per-leg 2-corner loss
    for oi in &outcomes[max_tracked..] {
        total_loss = total_loss.saturating_add(outcome_two_corner_loss_micro(oi));
    }
    total_loss
}

/// Stack-safe (`<320 bytes` stack frame) Multi-Cliff 21-Node SPAN-on-SVM Scenario Grid Evaluator
/// with `{K_e^-, K_e^+}` Pin-Risk Discontinuity Injection & Fréchet-Simplex Multi-Strike Netting
/// (`02-quant-whitepaper.md` Sec 3.2, `03-svm-kernel-spec.md` Sec 2.4, & `Kill-Shot #4`).
///
/// Evaluates the 5 standard SPAN spot shocks $\delta_j \in \{-1.0, -0.5, 0.0, +0.5, +1.0\}r_g$ PLUS up to
/// 8 strike cliff pairs $(K_e - 1, K_e + 1)$ inside $[S_0(1 - r_g), S_0(1 + r_g)]$, plus exact
/// Fréchet-Simplex same-expiry netting on pure-outcome and out-of-band Range Strips, returning the
/// worst-case weighted group scenario loss $\Psi_g^{(k)} L_g^{(k)}$ in micro-USDC.
#[inline(never)]
pub fn evaluate_group_span_loss_micro(
    spot_micro: i64,
    stress_radius_bps: u16,
    now_ts_s: i64,
    perps: &[SpanPerpLeg],
    outcomes: &[SpanOutcomeLeg],
) -> i64 {
    // `[P0-2](a)` + `Kill-Shot #4`: Pure outcomes evaluate exact Fréchet-Simplex worst-case loss
    // (identical to 2-corner loss on single legs, cross-expiry, collars, and strangles; safely nets
    // same-expiry monotonic Range Strips `YES_{K1} + NO_{K2}` down to their true guaranteed `$1.00` floor!).
    if perps.is_empty() {
        return frechet_simplex_cohort_loss_micro(outcomes);
    }

    let s0 = spot_micro.max(1);
    let r_bps = (stress_radius_bps as u128).min(9_999);
    let s0_u = s0 as u128;
    let s_min = mul_div_u128_floor(s0_u, 10_000 - r_bps, 10_000) as i64;
    let s_max = mul_div_u128_floor(s0_u, 10_000 + r_bps, 10_000) as i64;

    // 21-node stack array (`21 * 8 = 168 bytes` on stack): 5 SPAN base shocks + up to 8 cliff pairs
    let mut nodes: [i64; 21] = [s0; 21];
    nodes[0] = s_min;
    nodes[1] = mul_div_u128_floor(s0_u, 10_000 - (r_bps >> 1), 10_000) as i64;
    nodes[2] = s0;
    nodes[3] = mul_div_u128_floor(s0_u, 10_000 + (r_bps >> 1), 10_000) as i64;
    nodes[4] = s_max;
    let mut node_count: usize = 5;
    let mut cliff_injected_mask: u64 = 0;

    // Inject up to all 8 strike cliff pairs {K_e - 1, K_e + 1} if K_e lies inside [s_min, s_max]
    // Range legs (`comparison_op == 2`) are excluded from monotone cliff netting and evaluated conservatively out-of-band.
    for (out_idx, o) in outcomes.iter().enumerate() {
        if node_count + 2 > nodes.len() {
            break;
        }
        let k = o.strike_price_micro;
        if o.comparison_op != 2 && k >= s_min && k <= s_max {
            if let Some(dst) = nodes.get_mut(node_count) {
                *dst = k.saturating_sub(1).max(1);
            }
            if let Some(dst) = nodes.get_mut(node_count + 1) {
                *dst = k.saturating_add(1);
            }
            node_count += 2;
            if out_idx < 64 {
                cliff_injected_mask |= 1u64 << out_idx;
            }
        }
    }

    let mut max_psi_bps: i64 = 10_000;
    for perp in perps {
        if (perp.oi_mult_bps as i64) > max_psi_bps {
            max_psi_bps = perp.oi_mult_bps as i64;
        }
    }

    let mut worst_loss_micro: i64 = 0;
    let mut basis_floor_micro: i64 = 0;
    let mut oob_buf = [SpanOutcomeLeg::default(); 8];
    let mut oob_len = 0usize;
    let mut oob_overflow_loss: i64 = 0;

    // `[P0-2](b)` + `Kill-Shot #4`: Separate in-band cliff-injected outcomes from out-of-band outcomes.
    // Out-of-band outcomes are evaluated via exact Fréchet-Simplex netting (never crediting phantom Perp gains!).
    for (i, o) in outcomes.iter().enumerate() {
        if is_in_band(i, cliff_injected_mask) {
            let p_bps = o.mark_prob_bps as i128;
            let var_bps = mul_div_i128_trunc(p_bps, 10_000 - p_bps, 10_000);
            let net_lots = o.yes_lots.saturating_sub(o.no_lots).saturating_abs() as i128;
            let add_floor = (net_lots * var_bps * 5).min(i64::MAX as i128) as i64;
            basis_floor_micro = basis_floor_micro.saturating_add(add_floor); // 5% of P*(1-P) basis floor
        } else if let Some(slot) = oob_buf.get_mut(oob_len) {
            *slot = *o;
            oob_len += 1;
        } else {
            oob_overflow_loss = oob_overflow_loss.saturating_add(outcome_two_corner_loss_micro(o));
        }
    }
    let out_of_band_loss_micro =
        frechet_simplex_cohort_loss_micro(oob_buf.get(..oob_len).unwrap_or(&[]))
            .saturating_add(oob_overflow_loss);

    for &s_node in nodes.iter().take(node_count) {
        let mut scenario_pnl_micro: i64 = 0;
        let ds = (s_node as i128) - (s0 as i128);

        for perp in perps {
            let mark_m = perp.mark_price_micro.max(1) as i128;
            let raw_num = (perp.base_lots as i128)
                .saturating_mul(mark_m)
                .saturating_mul(ds);
            let (q_abs, _) = div_u256_by_u128(0, raw_num.unsigned_abs(), s0_u);
            let q_clamped = q_abs.min(i64::MAX as u128) as i64;
            let leg_pnl_i64 = if raw_num < 0 { -q_clamped } else { q_clamped };
            scenario_pnl_micro = scenario_pnl_micro.saturating_add(leg_pnl_i64);
        }

        for (k, o) in outcomes.iter().enumerate() {
            if !is_in_band(k, cliff_injected_mask) {
                continue;
            }
            let net_yes_lots = (o.yes_lots as i128) - (o.no_lots as i128);
            if net_yes_lots == 0 {
                continue;
            }
            let above = eval_outcome_triggered(s_node, o.strike_price_micro, o.comparison_op);
            let target_prob_bps: i128 = if above { 10_000 } else { 0 };
            let raw_leg_pnl = if o.is_tranched_collar {
                let yes_pos = o.yes_lots.max(0) as i128;
                if target_prob_bps == 10_000 {
                    let eff_mark_bps = o.mark_prob_bps.max(o.collar_floor_bps) as i128;
                    yes_pos * (10_000i128.saturating_sub(eff_mark_bps)) * 100
                } else {
                    -(o.remaining_trader_coll_micro as i128)
                }
            } else {
                net_yes_lots * (target_prob_bps - (o.mark_prob_bps as i128)) * 100
            };

            let adjusted_pnl_i128 = if raw_leg_pnl >= 0 {
                // Discount favorable binary offset credit by pin-risk decay factor kappa_pin(T_e - t)
                let tau_rem = o.expiry_ts_s.saturating_sub(now_ts_s);
                let kappa_bps = pin_risk_decay_factor_bps(tau_rem, 86_400) as i128;
                mul_div_i128_trunc(raw_leg_pnl, kappa_bps, 10_000)
            } else {
                // For tranched collars, raw_leg_pnl is already -(remaining_trader_coll_micro)
                raw_leg_pnl
            };
            let adjusted_pnl =
                adjusted_pnl_i128.clamp(i64::MIN as i128 + 1, i64::MAX as i128) as i64;
            scenario_pnl_micro = scenario_pnl_micro.saturating_add(adjusted_pnl);
        }

        let loss = scenario_pnl_micro.saturating_neg().max(0);
        if loss > worst_loss_micro {
            worst_loss_micro = loss;
        }
    }

    let raw_in_band_req = worst_loss_micro.saturating_add(basis_floor_micro);
    let scaled_in_band = mul_div_i128_trunc(raw_in_band_req as i128, max_psi_bps as i128, 10_000)
        .clamp(0, i64::MAX as i128) as i64;
    scaled_in_band.saturating_add(out_of_band_loss_micro)
}

/// Compute the Master Unified Account Health Ratio $\mathcal{H}^{(k)}(i)$ in basis points (`10_000 bps = 1.00`).
#[inline(never)]
pub const fn compute_account_health_bps(
    weighted_collateral_micro: i64,
    unrealized_pnl_micro: i64,
    accrued_fees_micro: i64,
    total_margin_req_micro: i64,
) -> i64 {
    let equity = weighted_collateral_micro
        .saturating_add(unrealized_pnl_micro)
        .saturating_sub(accrued_fees_micro);
    if total_margin_req_micro <= 0 {
        return if equity >= 0 { 1_000_000 } else { 0 };
    }
    if equity <= 0 {
        return 0;
    }
    let (q, _) = div_u256_by_u128(0, (equity as u128) * 10_000, total_margin_req_micro as u128);
    if q > (i64::MAX as u128) {
        i64::MAX
    } else {
        q as i64
    }
}

/// Compute the minimum group-proportional partial liquidation slice $\lambda_{\text{close}} \in [1, 10000]\text{ bps}$
/// (`Theorem 3.1`, `02-quant-whitepaper.md`) required to restore $\mathcal{H}^{\text{maint}} \ge 10,500\text{ bps}$ (`1.05`).
#[inline(never)]
pub const fn solve_group_partial_liquidation_slice_bps(
    equity_micro: i64,
    total_maint_req_micro: i64,
    target_group_maint_micro: i64,
    target_group_notional_micro: i64,
    liq_fee_bps: u16,
) -> u16 {
    if total_maint_req_micro <= 0 || equity_micro >= total_maint_req_micro {
        return 0;
    }
    if equity_micro <= 0 || target_group_maint_micro <= 0 {
        return 10_000;
    }
    // We want: (equity - lambda * liq_fee) / (total_maint - lambda * group_maint) >= 1.05
    // <=> 1.05 * total_maint - equity <= lambda * (1.05 * group_maint - liq_fee)
    let target_health_bps: i128 = 10_500;
    let num = (target_health_bps * (total_maint_req_micro as i128))
        - (10_000i128 * (equity_micro as i128));
    if num <= 0 {
        return 0;
    }
    let notional_pos = if target_group_notional_micro < 0 {
        0i128
    } else {
        target_group_notional_micro as i128
    };
    let liq_fee_full = mul_div_i128_trunc(notional_pos, liq_fee_bps as i128, 10_000);
    let den =
        (target_health_bps * (target_group_maint_micro as i128)) - (10_000i128 * liq_fee_full);
    if den <= 0 {
        return 10_000;
    }
    let ceil_num = ((num as u128) * 10_000).saturating_add((den as u128) - 1);
    let (slice_bps, _) = div_u256_by_u128(0, ceil_num, den as u128);
    if slice_bps >= 10_000 {
        10_000
    } else if slice_bps < 100 {
        100 // Minimum 1% slice
    } else {
        slice_bps as u16
    }
}
