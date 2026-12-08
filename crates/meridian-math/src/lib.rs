#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]

//! Tier 1 (`meridian-math`): Pure `#![no_std]` deterministic `Q64.64` fixed-point engine.
//! Zero IEEE-754 floating-point operations and zero Solana syscall dependencies.
//!
//! Implements 100% of [`protocol specification and [`protocol specification
//! - `i256` & `q64`: Exact 256-bit `U256` mul/div/isqrt, `AlignedI128`, directed `floor`/`ceil` rounding.
//! - `gaussian`: Locked 16-term Clenshaw-Chebyshev Mills-ratio kernel (`0 ULP` partition of unity) & Halley PPF.
//! - `pm_amm`: Universal Symmetric Unit-Reserve `pm-AMM` solver, dynamic $L_{\text{eff}}(t) = L_0\sqrt{T-t}$ decay,
//!   and epoch-anchored path-independent LP share accumulators.
//! - `router_math`: Exact Mint-and-Swap fee-adjusted marginal pricing & closed-form tick-stepping capacity.
//! - `collar`: Tranched Collar Outcome Leverage (`$1.00` physical decomposition) & Junior Tail Vault caps.
//! - `depth_ema`: JELLY-proof Asymmetric Fast-Down/Slow-Up EMA Depth $D_{\text{eff}}(t)$ & convex OI multipliers.
//! - `span`: Stack-safe (`<184B`) 9-node `{K-, K+}` SPAN scenario grid & group-proportional partial liquidation.

pub mod collar;
pub mod depth_ema;
pub mod equation;
pub mod gaussian;
pub mod i256;
pub mod lmsr;
pub mod options;
pub mod pm_amm;
pub mod q64;
pub mod router_math;
pub mod simplex;
pub mod span;

pub use collar::*;
pub use depth_ema::*;
pub use equation::*;
pub use gaussian::*;
pub use i256::*;
pub use lmsr::*;
pub use options::*;
pub use pm_amm::*;
pub use q64::*;
pub use router_math::*;
pub use simplex::*;
pub use span::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_aligned_i128_roundtrip_and_layout() {
        assert_eq!(core::mem::size_of::<AlignedI128>(), 16);
        assert_eq!(core::mem::align_of::<AlignedI128>(), 8);
        assert_eq!(AlignedI128::ONE_Q64.to_i128(), ONE_Q64_I128);

        let samples: [i128; 5] = [0, 1, -1, ONE_Q64_I128, -MAX_SCORE_Z_Q64 + 123_456_789];
        for v in samples {
            assert_eq!(AlignedI128::from_i128(v).to_i128(), v);
        }
    }

    #[test]
    fn test_gaussian_kernel_partition_monotonicity_and_ppf_roundtrip() {
        let grid_n: i128 = 10_000;
        let mut prev_mills = i128::MAX;
        let mut prev_cdf = 0i128;

        for i in 0..=grid_n {
            let z_q64 = -MAX_Z_Q64 + ((12i128 << 64) * i) / grid_n;
            let (phi_q, cdf_pos_q, cdf_neg_q) = normal_pdf_cdf_q64(z_q64);

            // Exact 0-ULP partition of unity: Phi(z) + Phi(-z) == ONE_Q64
            assert_eq!(cdf_pos_q + cdf_neg_q, ONE_Q64);
            assert!(phi_q > 0);

            // Strict monotonicity of Phi(z)
            assert!(cdf_pos_q >= prev_cdf);
            prev_cdf = cdf_pos_q;

            // Strict monotonicity of Mills ratio R(u) on u >= 0
            if z_q64 >= 0 {
                let r_q = mills_ratio_q64(z_q64);
                assert!(r_q <= prev_mills);
                prev_mills = r_q;
            }

            // Round-trip PPF accuracy |Phi(Phi^-1(P)) - P| <= 1 ULP on |z| <= 5.0
            if i % 5 == 0 && z_q64.abs() <= (5i128 << 64) {
                let z_rec = normal_ppf_q64(cdf_pos_q);
                let (_, cdf_rt, _) = normal_pdf_cdf_q64(z_rec);
                assert!((cdf_rt - cdf_pos_q).abs() <= 1);
            }
        }
    }

    #[test]
    fn test_pm_amm_symmetric_newton_swaps_zero_value_leak() {
        let mut rng: u64 = 0x4D45_5249_4449_414E;
        let mut next_u64 = || -> u64 {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng
        };

        for _ in 0..5_000 {
            let r1 = (next_u64() % 9_000) as i128 - 4_500;
            let z0_q64 = (r1 * ONE_Q64) / 1_000;
            let l_q64 = (100 + (next_u64() % 50_000) as i128) * ONE_Q64;

            let (x0, y0) = optimal_reserves_q64(z0_q64, l_q64);
            let f_pre = invariant_f_q64(x0, y0, l_q64);
            assert!(f_pre <= 0);

            let frac = 1 + (next_u64() % 2_500) as i128;
            let d_in = (l_q64 * frac) / 10_000;

            if (next_u64() & 1) == 0 {
                let (x1, y1, dy_out) = swap_yes_for_no_q64(x0, y0, d_in, l_q64);
                let f_post = invariant_f_q64(x1, y1, l_q64);
                assert!(f_post <= f_pre && f_post <= 0);
                assert!(dy_out >= 0 && y1 == y0 - dy_out);
            } else {
                let (x1, y1, dx_out) = swap_no_for_yes_q64(x0, y0, d_in, l_q64);
                let f_post = invariant_f_q64(x1, y1, l_q64);
                assert!(f_post <= f_pre && f_post <= 0);
                assert!(dx_out >= 0 && x1 == x0 - dx_out);
            }
        }
    }

    #[test]
    fn test_epoch_anchored_decay_zero_path_drift_and_no_lp_dilution() {
        let z_init = (ONE_Q64 * 35) / 100;
        let l_init = 100_000 * ONE_Q64;
        let (x_init, y_init) = optimal_reserves_q64(z_init, l_init);

        let anchor = EpochDecayAnchor {
            epoch_x_q64: x_init,
            epoch_y_q64: y_init,
            epoch_l_q64: l_init,
            epoch_tau_sec: 86_400,
            epoch_acc_usdc_q64: 0,
            epoch_acc_yes_q64: 0,
            epoch_acc_no_q64: 0,
            epoch_merged_usdc: 0,
            epoch_bled_yes: 0,
            epoch_bled_no: 0,
        };

        let single_out = sync_epoch_decay(&anchor, 0, 86_400, 3_600, 100_000);

        let mut step_out = DecaySyncOutput::default();
        let mut prev_merged = 0u64;
        let mut cur_tau = 86_400u64;
        for step in 1..=200 {
            let next_tau = 86_400 - (82_800 * step) / 200;
            step_out = sync_epoch_decay(&anchor, prev_merged, cur_tau, next_tau, 100_000);
            prev_merged = step_out.total_merged_usdc;
            cur_tau = step_out.current_tau_sec;
        }

        assert_eq!(single_out.active_x_q64, step_out.active_x_q64);
        assert_eq!(single_out.active_y_q64, step_out.active_y_q64);
        assert_eq!(single_out.active_l_q64, step_out.active_l_q64);
        assert_eq!(single_out.total_merged_usdc, step_out.total_merged_usdc);
        assert_eq!(
            single_out.acc_usdc_per_share_q64,
            step_out.acc_usdc_per_share_q64
        );

        // Late-joining LP has 0 claim on prior bled reserves
        let (dx_in, dy_in, dl_in, debt_usdc, debt_yes, debt_no) = compute_lp_deposit(
            single_out.active_x_q64,
            single_out.active_y_q64,
            single_out.active_l_q64,
            100_000,
            50_000,
            single_out.acc_usdc_per_share_q64,
            single_out.acc_yes_per_share_q64,
            single_out.acc_no_per_share_q64,
        );
        let (_, _, _, usdc_claim, yes_claim, no_claim) = compute_lp_withdrawal(
            single_out.active_x_q64 + dx_in,
            single_out.active_y_q64 + dy_in,
            single_out.active_l_q64 + dl_in,
            150_000,
            50_000,
            single_out.acc_usdc_per_share_q64,
            single_out.acc_yes_per_share_q64,
            single_out.acc_no_per_share_q64,
            debt_usdc,
            debt_yes,
            debt_no,
        );
        assert_eq!((usdc_claim, yes_claim, no_claim), (0, 0, 0));
    }

    #[test]
    fn test_router_fee_adjusted_monotonicity_across_9999_ticks() {
        let f_dyn_q64 = (25 * ONE_Q64) / 10_000;
        let tau_taker_q64 = (5 * ONE_Q64) / 10_000;
        let mut prev_z = i128::MIN;
        let mut prev_p = 0i128;

        for tick_bps in 1..=9_999u16 {
            let p_tick_q64 = bps_to_q64(tick_bps);
            let z_t = amm_target_score_for_clob_ask_q64(p_tick_q64, f_dyn_q64, tau_taker_q64);
            let p_eff = amm_effective_ask_price_q64(z_t, f_dyn_q64);
            assert!(z_t >= prev_z);
            assert!(p_eff >= prev_p && p_eff < ONE_Q64);
            prev_z = z_t;
            prev_p = p_eff;
        }
    }

    #[test]
    fn test_tranched_collar_and_span_partial_liquidation_monotonicity() {
        let quote = decompose_tranched_collar_micro(1_000, 5_500, 4_400, 200).unwrap();
        assert_eq!(
            quote.c_trader_micro + quote.c_tail_micro + quote.c_short_micro,
            1_000 * 1_000_000
        );

        let perps = [SpanPerpLeg {
            base_lots: 50,
            mark_price_micro: 200_000_000,
            oi_mult_bps: 11_000,
        }];
        let outcomes = [SpanOutcomeLeg {
            yes_lots: 0,
            no_lots: 800,
            strike_price_micro: 202_000_000,
            mark_prob_bps: 3_000,
            collar_floor_bps: 0,
            phi_z_bps: 3_470,
            expiry_ts_s: 1_700_000_100,
            comparison_op: 0,
            is_tranched_collar: false,
            remaining_trader_coll_micro: 0,
            pyth_lazer_feed_id: 6,
        }];

        let loss_before =
            evaluate_group_span_loss_micro(200_000_000, 500, 1_700_000_000, &perps, &outcomes);
        let equity_before = (loss_before * 90) / 100;
        let h_before = compute_account_health_bps(equity_before, 0, 0, loss_before);
        assert!(h_before < 10_000);

        let slice_bps = solve_group_partial_liquidation_slice_bps(
            equity_before,
            loss_before,
            loss_before,
            50 * 200_000_000,
            50,
        );
        assert!(slice_bps > 0 && slice_bps <= 10_000);

        let rem_bps = (10_000 - slice_bps) as i64;
        let perps_after = [SpanPerpLeg {
            base_lots: (perps[0].base_lots * rem_bps) / 10_000,
            mark_price_micro: 200_000_000,
            oi_mult_bps: 10_800,
        }];
        let outcomes_after = [SpanOutcomeLeg {
            no_lots: (outcomes[0].no_lots * rem_bps) / 10_000,
            ..outcomes[0]
        }];
        let loss_after = evaluate_group_span_loss_micro(
            200_000_000,
            500,
            1_700_000_000,
            &perps_after,
            &outcomes_after,
        );
        let liq_fee = (50 * 200_000_000i64 * (slice_bps as i64) * 50) / (10_000 * 10_000);
        let h_after = compute_account_health_bps(equity_before - liq_fee, 0, 0, loss_after);
        assert!(h_after > h_before);
    }

    #[test]
    fn test_p0_03_unit_reserve_solver_no_stale_high_and_jump_fee_p1_01() {
        // P0-03 reproduction: L = 1,000, z0 = 0 (P = 0.50), dx = 100 YES -> exact Gaussian root z1 = -0.18619 gives dy_out = 86.192 lots (was 0 in V1!)
        let l_q64 = 1_000 * ONE_Q64;
        let (x0, y0) = optimal_reserves_q64(0, l_q64);
        let (_x1, _y1, dy_out) = swap_yes_for_no_q64(x0, y0, 100 * ONE_Q64, l_q64);
        assert!(
            dy_out > 86 * ONE_Q64 && dy_out < 87 * ONE_Q64,
            "P0-03 regression: expected ~86.19 NO lots out, got {}",
            dy_out >> 64
        );

        // Also test 1-lot small swap across z0 in [-3.0, +3.0]
        for step in -30..=30i128 {
            let z0 = (step * ONE_Q64) / 10;
            let (xa, ya) = optimal_reserves_q64(z0, l_q64);
            let (_, _, dy) = swap_yes_for_no_q64(xa, ya, ONE_Q64, l_q64);
            let (_, _, dx) = swap_no_for_yes_q64(xa, ya, ONE_Q64, l_q64);
            assert!(dy > 0, "dy_out == 0 at z0 step {step}");
            assert!(dx > 0, "dx_out == 0 at z0 step {step}");
        }

        // P1-01 reproduction: |delta_z| = 1.0 must add +80 bps jump surcharge
        let f_rest = compute_dynamic_fee_bps(10, 86_400, 0);
        let f_jump = compute_dynamic_fee_bps(10, 86_400, ONE_Q64);
        assert_eq!(
            f_jump - f_rest,
            80,
            "P1-01 regression: expected +80 bps jump surcharge, got {} - {}",
            f_jump,
            f_rest
        );
    }

    #[test]
    fn test_knuth_d_u256_division_and_isqrt_exact_identities() {
        let add_u256 = |lo: u128, hi: u128, add: u128| -> (u128, u128) {
            let (s_lo, carry) = lo.overflowing_add(add);
            (s_lo, hi + (carry as u128))
        };

        // Classic Knuth D add-back & limb boundary adversarial vectors (n = 1, 2, 3, 4)
        let boundary_dens: [u128; 14] = [
            1,
            2,
            10_000,
            0xFFFF_FFFF,
            0x1_0000_0000,
            0x8000_0000_FFFF_FFFF,
            0xFFFF_FFFF_FFFF_FFFF,
            1u128 << 64,
            (1u128 << 64) | 1,
            (0x8000_0000u128 << 64) | 0xFFFF_FFFF_FFFF_FFFF,
            1u128 << 96,
            (0x8000_0000u128 << 96) | 1,
            (0x8000_0000u128 << 96) | ((0xFFFF_FFFFu128) << 32) | 0xFFFF_FFFF,
            u128::MAX,
        ];
        for &den in &boundary_dens {
            for &hi in &[0u128, 1.min(den - 1), (den >> 1), den - 1] {
                for &lo in &[0u128, 1, 0xFFFF_FFFF_FFFF_FFFF, u128::MAX] {
                    let (q, r, has_r) = div_u256_by_u128_checked(hi, lo, den).unwrap();
                    assert!(r < den);
                    assert_eq!(has_r, r != 0);
                    let (p_lo, p_hi) = mul_u128_wide(q, den);
                    let (rec_lo, rec_hi) = add_u256(p_lo, p_hi, r);
                    assert_eq!(
                        (rec_hi, rec_lo),
                        (hi, lo),
                        "mismatch for hi={hi:#x} lo={lo:#x} den={den:#x}"
                    );
                }
            }
        }

        // 10,000 deterministic xorshift vectors across all limb widths + exact isqrt_u256 verification
        let mut s = 0x9E37_79B9_7F4A_7C15_u64;
        let mut next_u128 = || -> u128 {
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            let a = s as u128;
            s ^= s << 13;
            s ^= s >> 7;
            s ^= s << 17;
            (a << 64) | (s as u128)
        };
        for idx in 0..10_000usize {
            let shift = (idx % 127) as u32;
            let den = (next_u128() >> shift).max(1);
            let hi = if idx % 3 == 0 { 0 } else { next_u128() % den };
            let lo = next_u128();
            let (q, r, has_r) = div_u256_by_u128_checked(hi, lo, den).unwrap();
            assert!(r < den);
            assert_eq!(has_r, r != 0);
            let (p_lo, p_hi) = mul_u128_wide(q, den);
            let (rec_lo, rec_hi) = add_u256(p_lo, p_hi, r);
            assert_eq!((rec_hi, rec_lo), (hi, lo));

            let sq_hi = hi >> 2;
            let root = isqrt_u256(sq_hi, lo);
            let (r2_lo, r2_hi) = mul_u128_wide(root, root);
            assert!(r2_hi < sq_hi || (r2_hi == sq_hi && r2_lo <= lo));
            if let Some(rp1) = root.checked_add(1) {
                let (n2_lo, n2_hi) = mul_u128_wide(rp1, rp1);
                assert!(n2_hi > sq_hi || (n2_hi == sq_hi && n2_lo > lo));
            }
        }
    }

    #[test]
    fn test_gate2_5_overflow_out_of_band_span_and_collar_ratchet_guards() {
        // [P0-1] Collar overflow & MAX_COLLAR_LOTS guard
        assert!(
            decompose_tranched_collar_micro(100_000_000_000_000_000, 5_500, 4_500, 200).is_none()
        );
        assert!(decompose_tranched_collar_micro(u64::MAX, 5_500, 4_500, 200).is_none());
        assert!(decompose_tranched_collar_micro(MAX_COLLAR_LOTS + 1, 5_500, 4_500, 200).is_none());
        assert!(decompose_tranched_collar_micro(MAX_COLLAR_LOTS, 5_500, 4_500, 200).is_some());

        // [P0-1] Collateral conservative valuation clamp (no u128 -> i64 sign wrap)
        let huge_val = value_collateral_conservative_micro(
            0,
            u64::MAX,
            u64::MAX,
            u64::MAX,
            0,
            u64::MAX,
            12_000,
            12_000,
            9_250,
            9_000,
        );
        assert_eq!(huge_val, i64::MAX);

        // [P1-5] i128::MIN saturating_abs safety + large equity slice solver
        let (phi_min, cdf_pos_min, cdf_neg_min) = normal_pdf_cdf_q64(i128::MIN);
        assert!(phi_min > 0 && cdf_pos_min + cdf_neg_min == ONE_Q64);
        assert!(mills_ratio_q64(i128::MIN) > 0);
        assert_eq!(compute_dynamic_fee_bps(10, 86_400, i128::MIN), 500);
        assert_eq!(
            solve_group_partial_liquidation_slice_bps(
                i64::MAX / 2,
                i64::MAX / 4,
                1_000_000,
                1_000_000,
                50
            ),
            0
        );

        // [P0-2] Out-of-band strike ($200 at SOL=$185, 5% radius -> [$175.75, $194.25]) & pure outcome 2-corner loss
        let no_10k = [SpanOutcomeLeg {
            yes_lots: 0,
            no_lots: 10_000,
            strike_price_micro: 200_000_000,
            mark_prob_bps: 4_200, // NO = $0.58 -> $5,800 spot_mark
            collar_floor_bps: 0,
            phi_z_bps: 3_900,
            expiry_ts_s: 1_700_086_400,
            comparison_op: 0,
            is_tranched_collar: false,
            remaining_trader_coll_micro: 0,
            pyth_lazer_feed_id: 6,
        }];
        let pure_req =
            evaluate_group_span_loss_micro(185_000_000, 500, 1_700_000_000, &[], &no_10k);
        assert_eq!(pure_req, 5_800_000_000);

        for perp_lots in [1i64, -1, 50, -50] {
            let perps = [SpanPerpLeg {
                base_lots: perp_lots,
                mark_price_micro: 185_000_000,
                oi_mult_bps: 10_000,
            }];
            let perp_only =
                evaluate_group_span_loss_micro(185_000_000, 500, 1_700_000_000, &perps, &[]);
            let combined =
                evaluate_group_span_loss_micro(185_000_000, 500, 1_700_000_000, &perps, &no_10k);
            assert_eq!(combined, perp_only + 5_800_000_000);
        }

        // [P1-1] Collar drift: 1 microsecond / sub-bps funding does not ratchet floor_bps upward
        let (_, _, f_after_tiny, _) = accrue_tail_funding_drift_bps(
            1_000,
            4_400,
            110_000_000,
            440_000_000,
            1_000_000_000, // tiny Q64 delta (~5e-11)
            0,
            200,
        );
        assert_eq!(f_after_tiny, 4_400);
    }

    #[test]
    fn test_gate3_ln_q64_implied_vol_bridge_and_frechet_simplex_range_strips() {
        // 1. Exact ln_q64 identities & < 8 ULP accuracy across [2^-20, 2^20]
        assert_eq!(ln_q64(0), i128::MIN);
        assert_eq!(ln_q64(-1), i128::MIN);
        assert_eq!(ln_q64(ONE_Q64), 0);
        assert!((ln_q64(2 * ONE_Q64) - LN2_Q64).abs() <= 4);
        assert!((ln_q64(4 * ONE_Q64) - 2 * LN2_Q64).abs() <= 8);
        assert!((ln_q64(HALF_Q64) + LN2_Q64).abs() <= 4);

        // Functional equation: ln(a * b) == ln(a) + ln(b) and ln(1/x) == -ln(x)
        let samples = [
            (ONE_Q64 * 3) / 2,
            (ONE_Q64 * 185) / 200,
            (ONE_Q64 * 220) / 185,
            (ONE_Q64 * 10),
            (ONE_Q64 / 10),
            ONE_Q64 << 12,
            ONE_Q64 >> 12,
        ];
        for &x in &samples {
            let lx = ln_q64(x);
            let inv_x = div_q64_floor(ONE_Q64, x);
            let l_inv = ln_q64(inv_x);
            assert!(
                (lx + l_inv).abs() <= 16,
                "ln(x) + ln(1/x) drift too large for x={x}: {}",
                lx + l_inv
            );
        }
        // Known reference: ln(e) ~ 1.0 (e * 2^64 = 50_143_449_209_799_256_682)
        let e_q64: i128 = 50_143_449_209_799_256_682;
        assert!((ln_q64(e_q64) - ONE_Q64).abs() <= 8);

        // 2. Endogenous pm-AMM Implied Volatility Bridge: sigma_imp = |ln(S/K)| / (|z_K| * sqrt(tau))
        // S = $185, K = $200, z = -1.0 (P ~ 15.87%), tau = 86_400s (1 day) -> |ln(185/200)| = 0.07796,
        // sqrt(1/365) = 0.05234 => sigma_imp ~ 1.4894 = 14_894 bps (~148.9% annualized vol)
        let vol_bps = compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, -ONE_Q64, 86_400);
        assert!(
            (14_850..=14_950).contains(&vol_bps),
            "Expected ~14,894 bps implied vol, got {vol_bps}"
        );
        // Ill-conditioned ATM (|z| < 0.25 or S == K), wrong-sign Black-Scholes, and expired / sub-hour tau (< 3600s) return 0
        assert_eq!(
            compute_pm_amm_implied_vol_bps(200_000_000, 200_000_000, -ONE_Q64, 86_400),
            0
        );
        assert_eq!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, ONE_Q64 / 50, 86_400),
            0
        );
        assert_eq!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, ONE_Q64, 86_400),
            0
        );
        // [G3-P0-3] Expired / near-expiry (< MIN_IV_TAU_S = 3600s) MUST return 0 (never clamp to 300s & spike to 50_000 bps!)
        assert_eq!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, -ONE_Q64, 0),
            0
        );
        assert_eq!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, -ONE_Q64, -500),
            0
        );
        assert_eq!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, -ONE_Q64, MIN_IV_TAU_S - 1),
            0
        );
        assert!(
            compute_pm_amm_implied_vol_bps(185_000_000, 200_000_000, -ONE_Q64, MIN_IV_TAU_S) > 0
        );

        // Conservative floor: effective_stress_radius_bps NEVER weakens below base_radius_bps!
        assert_eq!(effective_stress_radius_bps(500, 0, true), 500);
        assert_eq!(effective_stress_radius_bps(500, 8_000, true), 500);
        assert_eq!(effective_stress_radius_bps(1_000, 10_000, false), 1_000);
        let widened_maint = effective_stress_radius_bps(500, 30_000, true);
        let widened_init = effective_stress_radius_bps(1_000, 30_000, false);
        assert!(widened_maint > 500 && widened_maint <= 625); // [G3-P0-3] gentle bounded maint (+25% max)
        assert!(widened_init > 1_000 && widened_init <= 2_000);

        // 3. Multi-Strike Fréchet-Simplex Range Strip Netting (`YES_{185} + NO_{220} - $1`)
        let t_exp = 1_700_086_400i64;
        let range_strip = [
            SpanOutcomeLeg {
                yes_lots: 100,
                no_lots: 0,
                strike_price_micro: 185_000_000,
                mark_prob_bps: 6_000, // $60 mark
                collar_floor_bps: 0,
                phi_z_bps: 3_800,
                expiry_ts_s: t_exp,
                comparison_op: 0, // S >= 185
                is_tranched_collar: false,
                remaining_trader_coll_micro: 0,
                pyth_lazer_feed_id: 6,
            },
            SpanOutcomeLeg {
                yes_lots: 0,
                no_lots: 100,
                strike_price_micro: 220_000_000,
                mark_prob_bps: 2_000, // NO = 80c -> $80 mark
                collar_floor_bps: 0,
                phi_z_bps: 2_800,
                expiry_ts_s: t_exp,
                comparison_op: 0, // S >= 220
                is_tranched_collar: false,
                remaining_trader_coll_micro: 0,
                pyth_lazer_feed_id: 6,
            },
        ];
        // Guaranteed physical floor across ALL S in (0, inf) is $100 (100 lots * $1.00) ->
        // True max loss = ($60 + $80) - $100 = $40 (vs $140 un-netted = 3.5x capital efficiency!)
        assert_eq!(frechet_simplex_cohort_loss_micro(&range_strip), 40_000_000);
        assert_eq!(
            evaluate_group_span_loss_micro(200_000_000, 500, 1_700_000_000, &[], &range_strip),
            40_000_000
        );

        // Adversarial 3a: Different expiries MUST NOT net (`$60 + $80 = $140` full loss!)
        let mut cross_expiry = range_strip;
        cross_expiry[1].expiry_ts_s = t_exp + 86_400;
        assert_eq!(
            frechet_simplex_cohort_loss_micro(&cross_expiry),
            140_000_000
        );

        // [G3-P0-5] Adversarial 3a-bis: Different Pyth Lazer feeds or feed_id == 0 MUST NOT net!
        let mut cross_feed = range_strip;
        cross_feed[1].pyth_lazer_feed_id = 99;
        assert_eq!(frechet_simplex_cohort_loss_micro(&cross_feed), 140_000_000);
        let mut zero_feed = range_strip;
        zero_feed[0].pyth_lazer_feed_id = 0;
        zero_feed[1].pyth_lazer_feed_id = 0;
        assert_eq!(frechet_simplex_cohort_loss_micro(&zero_feed), 140_000_000);

        // Adversarial 3b: Inverted Volatility/Strangle strip (`NO_{185} + YES_{220}`) has $0 dead-zone
        // on [185, 220) -> MUST NOT net (full mark loss `$40 + $20 = $60`!)
        let strangle = [
            SpanOutcomeLeg {
                yes_lots: 0,
                no_lots: 100,
                strike_price_micro: 185_000_000,
                mark_prob_bps: 6_000, // NO = 40c -> $40 mark
                ..range_strip[0]
            },
            SpanOutcomeLeg {
                yes_lots: 100,
                no_lots: 0,
                strike_price_micro: 220_000_000,
                mark_prob_bps: 2_000, // YES = 20c -> $20 mark
                ..range_strip[1]
            },
        ];
        assert_eq!(frechet_simplex_cohort_loss_micro(&strangle), 60_000_000);
    }

    #[test]
    fn test_gate3_8_or_pm_amm_form_b_rv_ewma_and_asymmetric_fee_monotonicity() {
        let l_q64 = 1_000 * ONE_Q64;
        let (x0, y0) = optimal_reserves_q64(0, l_q64);

        // delta == 0 is bit-for-bit identical to unshifted invariant_f_q64 & score
        assert_eq!(
            shifted_invariant_f_q64(x0, y0, l_q64, 0),
            invariant_f_q64(x0, y0, l_q64)
        );
        assert_eq!(
            shifted_score_z_q64(x0, y0, l_q64, 0),
            div_q64_floor(y0 - x0, l_q64).clamp(-MAX_Z_Q64, MAX_Z_Q64)
        );

        // Form-B remains strictly decreasing in x & y even deep past |z_raw| > 6 (no Form-A clamp bug!)
        let delta_neg = -10 * ONE_Q64;
        let f_base = shifted_invariant_f_q64(x0, y0, l_q64, delta_neg);
        let f_more_y = shifted_invariant_f_q64(x0, y0 + ONE_Q64, l_q64, delta_neg);
        assert!(f_more_y < f_base);
        assert_eq!(shifted_score_z_q64(x0, y0, l_q64, delta_neg), -MAX_Z_Q64);

        // Exact 0-ULP sign symmetry z(S, K) == -z(K, S) and S == K => 0
        let z_pos = compute_or_oracle_score_z_q64(220_000_000, 200_000_000, 0, 8_000, 86_400);
        let z_neg = compute_or_oracle_score_z_q64(200_000_000, 220_000_000, 0, 8_000, 86_400);
        assert_eq!(z_pos, -z_neg);
        assert!(z_pos > 0);
        assert_eq!(
            compute_or_oracle_score_z_q64(200_000_000, 200_000_000, 0, 8_000, 86_400),
            0
        );
        // Comparison op 1 (<=) flips sign cleanly
        assert_eq!(
            compute_or_oracle_score_z_q64(220_000_000, 200_000_000, 1, 8_000, 86_400),
            -z_pos
        );
        // Extreme jump clamps cleanly to +-MAX_Z_Q64 at tau=60s
        assert_eq!(
            compute_or_oracle_score_z_q64(450_000_000, 200_000_000, 0, 8_000, 60),
            MAX_Z_Q64
        );
        assert_eq!(
            compute_or_oracle_score_z_q64(50_000_000, 200_000_000, 0, 8_000, 60),
            -MAX_Z_Q64
        );

        // Exogenous 60s RV EWMA: flat spot decays sigma toward OR_MIN_SIGMA_BPS, never spikes
        let mut sig = OR_DEFAULT_SIGMA_BPS;
        for _ in 0..100 {
            sig = update_or_spot_rv_ewma_bps(sig, 185_000_000, 185_000_000, 60);
        }
        assert!((OR_MIN_SIGMA_BPS..4_000).contains(&sig));
        // Sub-60s dt is no-op
        assert_eq!(
            update_or_spot_rv_ewma_bps(8_000, 185_000_000, 250_000_000, 59),
            8_000
        );

        // Asymmetric fee monotonicity across pure-rebal -> cross-zero -> skew-increasing
        let z0 = -(ONE_Q64 / 2); // -0.50
        let f_marg_rebal = compute_asymmetric_fee_bps(15, 2, 40, 86_400, z0, z0, true);
        let f_marg_inc = compute_asymmetric_fee_bps(15, 2, 40, 86_400, z0, z0, false);
        assert_eq!(f_marg_rebal, 2);
        assert!(f_marg_inc >= 35);

        let mut prev_fee = 0u16;
        for step in 1..=200i128 {
            let z1 = z0 + (step * ONE_Q64) / 100; // -0.49 .. +1.50
            let f = compute_asymmetric_fee_bps(15, 2, 40, 86_400, z0, z1, true);
            assert!(
                f >= prev_fee,
                "asymmetric fee not monotonic at step {step}: {f} < {prev_fee}"
            );
            if z1 <= 0 {
                assert_eq!(f, 2);
            } else {
                assert!(f > 2, "cross-zero must pay strictly > 2 bps at step {step}");
            }
            prev_fee = f;
        }

        // segment_score_step_lots_q64 exact O(1) capacity
        let cap = segment_score_step_lots_q64(-ONE_Q64, ONE_Q64, l_q64);
        assert_eq!(cap, 2 * l_q64);
    }

    #[test]
    fn test_gate3_8_simplex_rebalance_dual_direction_and_scale_invariance() {
        // N = 8 heterogeneous pools with sum(P_i) > 1 (Direction A: Mint-and-Sell)
        let n = 8usize;
        let ls = [100, 250, 500, 1_000, 2_000, 4_000, 6_000, 10_000];
        let mut x0 = [0i128; 8];
        let mut y0 = [0i128; 8];
        let mut l0 = [0i128; 8];
        let mut v_minted = [0u64; 8];
        // Seed each pool at P ~ 0.18 -> sum(P_i) ~ 1.44 > 1.0
        let z_seed = normal_ppf_q64(bps_to_q64(1_800));
        for i in 0..n {
            l0[i] = (ls[i] as i128) << 64;
            let (x, y) = optimal_reserves_q64(z_seed, l0[i]);
            x0[i] = x;
            y0[i] = y;
            v_minted[i] = (((x.max(y) + ONE_Q64 - 1) >> 64) as u64).max(1);
        }

        let sol_a = solve_simplex_rebalance_q64(n, &x0, &y0, &l0, &v_minted, 0, 0).unwrap();
        assert!(sol_a.is_mint_and_sell);
        assert!(sol_a.n_iters <= 16);
        assert!(sol_a.q_lots > 0 && sol_a.surplus_lots > 0);
        let mut sum_p_post = 0i128;
        for i in 0..n {
            assert!(sol_a.x1_q64[i] >= ONE_Q64 && sol_a.y1_q64[i] >= ONE_Q64);
            assert!(
                invariant_f_q64(sol_a.x1_q64[i], sol_a.y1_q64[i], l0[i])
                    <= invariant_f_q64(x0[i], y0[i], l0[i]).min(0)
            );
            let z1 = div_q64_floor(sol_a.y1_q64[i] - sol_a.x1_q64[i], l0[i])
                .clamp(-MAX_Z_Q64, MAX_Z_Q64);
            let (_, cdf1, _) = normal_pdf_cdf_q64(z1);
            sum_p_post += cdf1;
        }
        // Post-rebalance sum(P_i) should be very close to 1.0 (within 25 bps)
        assert!((sum_p_post - ONE_Q64).abs() < bps_to_q64(25));

        // Direction B (Buy-and-Burn): seed each pool at P = 0.08 -> sum(P_i) = 0.64 < 1.0
        let z_low = normal_ppf_q64(bps_to_q64(800));
        for i in 0..n {
            let (x, y) = optimal_reserves_q64(z_low, l0[i]);
            x0[i] = x;
            y0[i] = y;
            v_minted[i] = (((x.max(y) + ONE_Q64 - 1) >> 64) as u64).max(1);
        }
        let sol_b = solve_simplex_rebalance_q64(n, &x0, &y0, &l0, &v_minted, 0, 0).unwrap();
        assert!(!sol_b.is_mint_and_sell);
        assert!(sol_b.q_lots > 0 && sol_b.surplus_lots > 0);
        for i in 0..n {
            assert!(sol_b.x1_q64[i] >= ONE_Q64 && sol_b.y1_q64[i] >= ONE_Q64);
            assert!(
                invariant_f_q64(sol_b.x1_q64[i], sol_b.y1_q64[i], l0[i])
                    <= invariant_f_q64(x0[i], y0[i], l0[i]).min(0)
            );
        }

        // Scale-invariance extreme test (10^7x depth spread: L_0 = 10, L_7 = 10^8) & tail saturation
        let wide_l = [
            10u64,
            100,
            1_000,
            10_000,
            100_000,
            1_000_000,
            10_000_000,
            100_000_000,
        ];
        let z_tail = (59 * ONE_Q64) / 10; // +5.9
        for i in 0..n {
            l0[i] = (wide_l[i] as i128) << 64;
            let (x, y) = optimal_reserves_q64(z_tail, l0[i]);
            x0[i] = x.max(ONE_Q64);
            y0[i] = y.max(ONE_Q64);
            v_minted[i] = (((x0[i].max(y0[i]) + ONE_Q64 - 1) >> 64) as u64).max(1);
        }
        let sol_wide = solve_simplex_rebalance_q64(n, &x0, &y0, &l0, &v_minted, 0, 0).unwrap();
        assert!(sol_wide.is_mint_and_sell);
        assert!(sol_wide.n_iters <= 16);
        assert!(sol_wide.surplus_lots > 0);

        // Sub-dollar 0.01% mispricing where sum(m_i) < q must cleanly return None (never negative surplus)
        let z_tiny = normal_ppf_q64(bps_to_q64(5_001)); // 2 pools at 50.01% -> sum = 100.02%
        for i in 0..2 {
            l0[i] = 100 * ONE_Q64;
            let (x, y) = optimal_reserves_q64(z_tiny, l0[i]);
            x0[i] = x.max(ONE_Q64);
            y0[i] = y.max(ONE_Q64);
            v_minted[i] = (((x0[i].max(y0[i]) + ONE_Q64 - 1) >> 64) as u64).max(1);
        }
        assert!(solve_simplex_rebalance_q64(2, &x0, &y0, &l0, &v_minted, 0, 0).is_none());
    }

    #[test]
    fn test_gate3_8_jump_cvar_thin_griefing_vs_deep_crash() {
        let spot = 200_000_000u64; // $200
                                   // Thin $5k strike at K = $140 (Delta = 3000 bps), q = 6500 bps -> w = 1000 bps -> IM = 1200 bps, MM <= 375 bps
        let thin = [JumpCvarStrike {
            strike_micro: 140_000_000,
            mark_prob_bps: 3_500, // op=0 (>= $140) => crash prob q = 10000 - 3500 = 6500
            comparison_op: 0,
            d_eff_micro: 5_000_000_000, // $5,000
        }];
        let im_thin = compute_jump_cvar_radius_bps(spot, 1_000, 43_200, &thin, false);
        let mm_thin = compute_jump_cvar_radius_bps(spot, 300, 43_200, &thin, true);
        assert_eq!(im_thin, 1_200);
        assert!((300..=375).contains(&mm_thin));

        // Deep $100k strike at K = $120 (Delta = 4000 bps), q = 1500 bps -> IM = 4000 bps, MM capped at 375 bps (1.25x)
        let deep = [JumpCvarStrike {
            strike_micro: 120_000_000,
            mark_prob_bps: 8_500, // crash prob q = 1500
            comparison_op: 0,
            d_eff_micro: 100_000_000_000, // $100,000
        }];
        let im_deep = compute_jump_cvar_radius_bps(spot, 1_000, 43_200, &deep, false);
        let mm_deep = compute_jump_cvar_radius_bps(spot, 300, 43_200, &deep, true);
        assert_eq!(im_deep, 4_000);
        assert_eq!(mm_deep, 375);

        // Long-dated 1-year binary is horizon-scaled down (`h_bps = sqrt(1/365) ~ 523 bps`)
        let im_1y = compute_jump_cvar_radius_bps(spot, 1_000, SECONDS_PER_YEAR, &deep, false);
        assert!(im_1y < im_deep && im_1y >= 1_000);
    }

    #[test]
    fn test_gate3_8_rational_market_equations_exact_and_overflow_safe() {
        // 1. RATIO: SOL ($180) / ETH ($3,000) * 10^3 = $60.000000 exact
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_RATIO,
                180_000_000,
                3_000_000_000,
                0,
                0,
                3,
                10_000
            ),
            Some(60_000_000)
        );
        // Zero divisor rejected
        assert_eq!(
            eval_market_equation_micro_usdc(EQ_OP_RATIO, 180_000_000, 0, 0, 0, 3, 10_000),
            None
        );

        // 2. SPREAD: SOL ($180) - ETH ($3,000) with bias=0 floors at tick_sz ($0.01); bias=$5,000 -> $2,180.00 exact
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_SPREAD,
                180_000_000,
                3_000_000_000,
                0,
                0,
                0,
                10_000
            ),
            Some(10_000)
        );
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_SPREAD,
                180_000_000,
                3_000_000_000,
                0,
                5_000,
                0,
                10_000
            ),
            Some(2_180_000_000)
        );

        // 3. PRODUCT: SOL^2 ($180 * $180 * 10^-2) = $324.000000 exact; u64::MAX * u64::MAX overflows cleanly
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_PRODUCT,
                180_000_000,
                180_000_000,
                0,
                0,
                -2,
                10_000
            ),
            Some(324_000_000)
        );
        assert_eq!(
            eval_market_equation_micro_usdc(EQ_OP_PRODUCT, u64::MAX, u64::MAX, 0, 0, 6, 10_000),
            None
        );

        // 4. PROB_WEIGHTED: SOL ($180) * P(65%) = $117.000000 exact; P=0 -> floor; P=100% -> $180
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_PROB_WEIGHTED,
                180_000_000,
                0,
                bps_to_q64(6_500),
                0,
                0,
                10_000
            ),
            Some(117_000_000)
        );
        assert_eq!(
            eval_market_equation_micro_usdc(EQ_OP_PROB_WEIGHTED, 180_000_000, 0, 0, 0, 0, 10_000),
            Some(10_000)
        );
        assert_eq!(
            eval_market_equation_micro_usdc(
                EQ_OP_PROB_WEIGHTED,
                180_000_000,
                0,
                ONE_Q64,
                0,
                0,
                10_000
            ),
            Some(180_000_000)
        );
        // Out-of-range scale_exp or op rejected
        assert_eq!(
            eval_market_equation_micro_usdc(EQ_OP_RATIO, 180_000_000, 100_000_000, 0, 0, 7, 1),
            None
        );
        assert_eq!(
            eval_market_equation_micro_usdc(5, 180_000_000, 100_000_000, 0, 0, 0, 1),
            None
        );
    }

    #[test]
    fn test_gate5_funding_rate_ema_math_boundaries_slew_and_oi_cap() {
        // 1. Par decoding & high-bit rejection
        assert_eq!(funding_par_micro(0), Some(100_000_000));
        assert_eq!(funding_par_micro(10), Some(10_000_000));
        assert_eq!(funding_par_micro(10_000), Some(10_000_000_000));
        assert_eq!(funding_par_micro(9), None);
        assert_eq!(funding_par_micro(10_001), None);
        assert_eq!(funding_par_micro(1u32 << 16), None);

        // 2. Unit scaling (`scale_exp in -2..=2`)
        assert_eq!(funding_unit_100pct_micro(-2), Some(1_000_000));
        assert_eq!(funding_unit_100pct_micro(-1), Some(10_000_000));
        assert_eq!(funding_unit_100pct_micro(0), Some(100_000_000));
        assert_eq!(funding_unit_100pct_micro(1), Some(1_000_000_000));
        assert_eq!(funding_unit_100pct_micro(2), Some(10_000_000_000));
        assert_eq!(funding_unit_100pct_micro(-3), None);
        assert_eq!(funding_unit_100pct_micro(3), None);

        // 3. Mark price evaluation across boundaries (`par = $100, scale_exp = 0`)
        assert_eq!(
            eval_funding_rate_mark_micro(0, 100_000_000, 0),
            Some(100_000_000)
        );
        assert_eq!(
            eval_funding_rate_mark_micro(ONE_Q64 / 10, 100_000_000, 0),
            Some(110_000_000)
        );
        assert_eq!(
            eval_funding_rate_mark_micro(-(ONE_Q64 / 10), 100_000_000, 0),
            Some(90_000_000)
        );
        // +300% and +5475% clamp to $400.00
        assert_eq!(
            eval_funding_rate_mark_micro(3 * ONE_Q64, 100_000_000, 0),
            Some(400_000_000)
        );
        assert_eq!(
            eval_funding_rate_mark_micro(55 * ONE_Q64, 100_000_000, 0),
            Some(400_000_000)
        );
        // -95% and -5475% clamp to $5.00
        assert_eq!(
            eval_funding_rate_mark_micro(FUNDING_EMA_MIN_Q64, 100_000_000, 0),
            Some(5_000_000)
        );
        assert_eq!(
            eval_funding_rate_mark_micro(-55 * ONE_Q64, 100_000_000, 0),
            Some(5_000_000)
        );
        // Hard $1.00 floor even at par=$10, scale_exp=-1, -95% APR (10 - 9.5 = 0.5 -> $1.00)
        assert_eq!(
            eval_funding_rate_mark_micro(FUNDING_EMA_MIN_Q64, 10_000_000, -1),
            Some(1_000_000)
        );

        // 4. Slew-cap (`0.02% APR/s`, `dt_eff in [1, 10]`, cold init `dt_eff = 1`)
        let step_init = step_funding_rate_ema_q64(0, 3 * ONE_Q64, 600, false);
        assert_eq!(step_init, MAX_FUNDING_SLEW_PER_SEC_Q64);
        let step_hiatus = step_funding_rate_ema_q64(0, 3 * ONE_Q64, 600, true);
        assert_eq!(step_hiatus, MAX_FUNDING_SLEW_PER_SEC_Q64 * 10); // max +0.20% APR/crank
        let step_neg = step_funding_rate_ema_q64(0, -10 * ONE_Q64, 10, true);
        assert_eq!(step_neg, -MAX_FUNDING_SLEW_PER_SEC_Q64 * 10);

        // 5. Aggregate OI cap (`min(2.5 * d_eff_fund, 2.5% * d_gate_src)`)
        // Source $200k => 2.5% = $5,000; Fund $60k => 2.5x = $150,000 => min = $5,000 (50 lots @ $100)
        assert_eq!(
            compute_funding_oi_cap_micro(60_000_000_000, 200_000_000_000),
            5_000_000_000
        );
        // Shallow fund $1k => 2.5x = $2,500 < $5,000 => min = $2,500
        assert_eq!(
            compute_funding_oi_cap_micro(1_000_000_000, 200_000_000_000),
            2_500_000_000
        );
    }

    #[test]
    fn test_phase1_exp_neg_q64_and_64_outcome_hyper_simplex_lmsr_invariants() {
        // 1. exp_neg_q64 exact identities & monotonicity across [0, 50]
        assert_eq!(exp_neg_q64(0), ONE_Q64);
        assert_eq!(exp_neg_q64(-100), ONE_Q64);
        assert!((exp_neg_q64(LN2_Q64) - HALF_Q64).abs() <= 2);
        assert!((exp_neg_q64(2 * LN2_Q64) - (ONE_Q64 >> 2)).abs() <= 2);
        assert_eq!(exp_neg_q64(45 * ONE_Q64), 0);
        let mut prev_e = ONE_Q64;
        for step in 1..=200i128 {
            let u = (step * ONE_Q64) / 4; // 0.25..50.0
            let v = exp_neg_q64(u);
            assert!(
                v >= 0 && v <= prev_e,
                "exp_neg_q64 non-monotone at step {step}"
            );
            prev_e = v;
        }

        // 2. 64-outcome Hyper-Simplex initialization, trades (including L > R_i), LP deposit/withdraw, elimination
        let n = 64usize;
        let b_q64 = 10_000_000_000i128 << 64; // b = $10,000 in micro-shares
        let m0 = lmsr_min_subsidy_micro(n, b_q64).unwrap();
        let mut r = [0u64; 64];
        for slot in r.iter_mut().take(n) {
            *slot = m0;
        }
        let mut minted = m0;
        let mut elim_mask = 0u64;
        let c0 = lmsr_cost_micro_q64(&r, n, elim_mask, b_q64).unwrap();
        assert!(c0 <= 0, "initial LMSR cost must be <= 0, got {c0}");

        // Exact softmax sum == 10,000 bps
        let mut probs = [0u16; 64];
        lmsr_prices_bps(&r, n, elim_mask, b_q64, &mut probs).unwrap();
        let p_sum: u32 = probs.iter().map(|&p| p as u32).sum();
        assert_eq!(p_sum, 10_000);

        // Huge buy L = 5 * m0 >> R_0 must NEVER overflow, keep R'_0 >= 1, and keep C(-R'; b) <= C(-R; b) <= 0
        let huge_buy = m0 * 5;
        let cost = lmsr_quote_buy_yes(&r, n, elim_mask, b_q64, 0, huge_buy).unwrap();
        assert!(cost >= 1 && cost <= huge_buy);
        for r_j in r.iter_mut().take(n) {
            *r_j += cost;
        }
        r[0] -= huge_buy;
        minted += cost;
        assert!(
            r[0] >= 1,
            "R'_0 must stay strictly positive even when L >> R_0"
        );
        let c1 = lmsr_cost_micro_q64(&r, n, elim_mask, b_q64).unwrap();
        assert!(
            c1 <= c0 && c1 <= 0,
            "buy violated cost solvency: c1={c1} > c0={c0}"
        );

        // Randomized 500-step buy/sell/NO fuzz keeping exact conservation & cost monotonicity
        let mut rng: u64 = 0x51A9_73C1_BEEF_CAFE;
        let mut next_u64 = || -> u64 {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng
        };
        let mut user_yes = [0u64; 64];
        user_yes[0] = huge_buy;
        let mut cur_b = b_q64;
        let mut total_lp = 1_000_000_000u64;

        for step in 0..500usize {
            let idx = (next_u64() as usize) % n;
            if (elim_mask & (1u64 << idx)) != 0 {
                continue;
            }
            let c_pre = lmsr_cost_micro_q64(&r, n, elim_mask, cur_b).unwrap();
            assert!(c_pre <= 0);
            if step % 3 == 0 {
                // Buy YES_idx
                let l = 10_000 + (next_u64() % 50_000_000);
                let dc = lmsr_quote_buy_yes(&r, n, elim_mask, cur_b, idx, l).unwrap();
                for (j, r_j) in r.iter_mut().take(n).enumerate() {
                    if (elim_mask & (1u64 << j)) == 0 {
                        *r_j += dc;
                    }
                }
                r[idx] -= l;
                user_yes[idx] += l;
                minted += dc;
            } else if step % 3 == 1 && user_yes[idx] > 10_000 {
                // Sell YES_idx
                let l = 1 + (next_u64() % user_yes[idx]);
                let p = lmsr_quote_sell_yes(&r, n, elim_mask, cur_b, idx, l).unwrap();
                r[idx] += l;
                user_yes[idx] -= l;
                for (j, r_j) in r.iter_mut().take(n).enumerate() {
                    if (elim_mask & (1u64 << j)) == 0 {
                        *r_j -= p;
                    }
                }
                minted -= p;
            } else if step == 250 {
                // Zero-dilution LP deposit (+25%)
                let mint_lp = total_lp / 4;
                let q = lmsr_quote_lp_deposit(&r, n, elim_mask, cur_b, total_lp, mint_lp).unwrap();
                let mut probs_before = [0u16; 64];
                let mut probs_after = [0u16; 64];
                lmsr_prices_bps(&r, n, elim_mask, cur_b, &mut probs_before).unwrap();
                for j in 0..n {
                    if (elim_mask & (1u64 << j)) == 0 {
                        r[j] += q.delta_reserves_micro[j];
                        user_yes[j] += q.excess_yes_micro[j];
                    }
                }
                minted += q.mint_sets_micro;
                cur_b = q.next_b_micro_q64;
                total_lp += mint_lp;
                lmsr_prices_bps(&r, n, elim_mask, cur_b, &mut probs_after).unwrap();
                for j in 0..n {
                    assert!(
                        probs_before[j].abs_diff(probs_after[j]) <= 1,
                        "LP deposit shifted price on outcome {j}"
                    );
                }
            } else if step == 350 {
                // Provably safe LP withdraw (20%)
                let burn_lp = total_lp / 5;
                let q = lmsr_quote_lp_withdraw(&r, n, elim_mask, cur_b, total_lp, burn_lp).unwrap();
                for j in 0..n {
                    if (elim_mask & (1u64 << j)) == 0 {
                        r[j] -= q.delta_reserves_micro[j];
                        user_yes[j] += q.residual_yes_micro[j];
                    }
                }
                minted -= q.merged_usdc_micro;
                cur_b = q.next_b_micro_q64;
                total_lp -= burn_lp;
            } else if step == 400 {
                // Mid-event elimination of outcome 63 strictly decreases C(-R; b)
                let c_before_elim = lmsr_cost_micro_q64(&r, n, elim_mask, cur_b).unwrap();
                elim_mask |= 1u64 << 63;
                let c_after_elim = lmsr_cost_micro_q64(&r, n, elim_mask, cur_b).unwrap();
                assert!(c_after_elim <= c_before_elim && c_after_elim <= 0);
            }

            // Exact conservation invariant across every active outcome: R_j + user_yes[j] == minted
            for j in 0..n {
                if (elim_mask & (1u64 << j)) == 0 {
                    assert!(r[j] >= 1);
                    assert_eq!(r[j] + user_yes[j], minted);
                }
            }
            let c_post = lmsr_cost_micro_q64(&r, n, elim_mask, cur_b).unwrap();
            assert!(
                c_post <= 0,
                "solvency violated at step {step}: c_post={c_post}"
            );
        }
    }

    #[test]
    fn test_phase3_span_comparison_op_2_and_3_safety() {
        // comparison_op == 2 (COMPARE_IN_RANGE) MUST NOT receive phantom Fréchet or Jump-CVaR netting
        let range_pair = [
            SpanOutcomeLeg {
                yes_lots: 100,
                no_lots: 0,
                strike_price_micro: 185_000_000,
                mark_prob_bps: 3_000, // $30 mark
                collar_floor_bps: 0,
                phi_z_bps: 2_500,
                expiry_ts_s: 1_700_086_400,
                comparison_op: 2, // [185, 200)
                is_tranched_collar: false,
                remaining_trader_coll_micro: 0,
                pyth_lazer_feed_id: 6,
            },
            SpanOutcomeLeg {
                yes_lots: 0,
                no_lots: 100,
                strike_price_micro: 200_000_000,
                mark_prob_bps: 4_000, // NO = 60c -> $60 mark
                collar_floor_bps: 0,
                phi_z_bps: 3_000,
                expiry_ts_s: 1_700_086_400,
                comparison_op: 0, // >= 200
                is_tranched_collar: false,
                remaining_trader_coll_micro: 0,
                pyth_lazer_feed_id: 6,
            },
        ];
        // Both legs can expire worthless at S = $150 (range leg NO, >= 200 NO => NO_200 wins $100,
        // wait: if YES_range=[185,200) + YES_ge200 at S=$150 both pay $0! Conservatively op==2 is NOT netted.)
        assert_eq!(frechet_simplex_cohort_loss_micro(&range_pair), 90_000_000);

        // comparison_op == 3 (COMPARE_STRICTLY_LESS) + comparison_op == 0 (COMPARE_GREATER_OR_EQUAL)
        // at the EXACT same strike K=$200 form a partition (S < 200 vs S >= 200 => guaranteed $100 floor!).
        let exact_partition = [
            SpanOutcomeLeg {
                yes_lots: 100,
                no_lots: 0,
                strike_price_micro: 200_000_000,
                mark_prob_bps: 5_000, // $50
                comparison_op: 3,     // S < 200
                ..range_pair[0]
            },
            SpanOutcomeLeg {
                yes_lots: 100,
                no_lots: 0,
                strike_price_micro: 200_000_000,
                mark_prob_bps: 5_000, // $50
                comparison_op: 0,     // S >= 200
                ..range_pair[1]
            },
        ];
        assert_eq!(frechet_simplex_cohort_loss_micro(&exact_partition), 0);

        // Jump-CVaR must ignore comparison_op == 2 range legs
        let range_j = [JumpCvarStrike {
            strike_micro: 120_000_000,
            mark_prob_bps: 9_000,
            comparison_op: 2,
            d_eff_micro: 100_000_000_000,
        }];
        assert_eq!(
            compute_jump_cvar_radius_bps(200_000_000, 1_000, 43_200, &range_j, false),
            1_000
        );
        assert_eq!(compute_account_health_bps(i64::MAX, 0, 0, 1), i64::MAX);
    }
}
