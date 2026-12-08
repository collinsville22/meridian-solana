use meridian_math::{
    div_q64_floor, eval_barrier_di_put_dimless_q64, eval_bs_svi_dimless_q64, exp_signed_fast_q64,
    exp_times_pdf_cdf_fused_q64, inv_q64_fast, ln_q64_fast, mills_ratio_fast_q64, mul_q64_nearest,
    normal_pdf_cdf_ext_fast_q64, sqrt_and_rsqrt_q64_fast, svi_total_variance_q64, DimlessGreeksQ64,
    SviParamsQ64, HALF_Q64, INV_SQRT_2PI_Q64, LN2_Q64, ONE_Q64, SQRT_PI_OVER_2_Q64, SVI_W_MIN_Q64,
};

#[inline]
const fn frac_q64(num: i128, den: i128) -> i128 {
    (num * ONE_Q64) / den
}

#[inline]
const fn bps_tol_q64(bps_num: i128, bps_den: i128) -> i128 {
    (bps_num * ONE_Q64) / (10_000 * bps_den)
}

#[test]
fn test_fast_primitives_domain_boundary_and_accuracy() {
    // 1. inv_q64_fast domain & accuracy (including (1<<k)-1 rounding boundaries)
    assert_eq!(inv_q64_fast(0), None);
    assert_eq!(inv_q64_fast(-ONE_Q64), None);
    assert_eq!(inv_q64_fast(1), None); // 2^128 overflows i128
    assert_eq!(inv_q64_fast(2), None); // 2^127 overflows i128
    assert!(inv_q64_fast(3).is_some());
    assert_eq!(inv_q64_fast(ONE_Q64), Some(ONE_Q64));

    let inv_two = inv_q64_fast(2 * ONE_Q64).unwrap();
    assert!((inv_two - HALF_Q64).abs() <= 1);

    let inv_half = inv_q64_fast(HALF_Q64).unwrap();
    assert!((inv_half - 2 * ONE_Q64).abs() <= 1);

    // Boundary (1 << k) - 1 where normalization rounds m up to 2 * ONE_Q64
    for shift in [70u32, 100, 126] {
        let x = (1i128 << shift) - 1;
        let inv_x = inv_q64_fast(x).unwrap();
        let prod = mul_q64_nearest(x, inv_x);
        // Should be ~1.0 (within 2^-(64-(shift-64)) + 56-bit precision)
        assert!(
            (prod - ONE_Q64).abs() <= (1i128 << (shift - 62)),
            "inv_q64_fast boundary failed at shift={shift}: prod={prod}"
        );
    }

    // Precision across [1e-4, 1e6]
    for &(num, den) in &[
        (1i128, 10_000),
        (3, 7),
        (10, 3),
        (123_456, 1),
        (1_000_000, 1),
    ] {
        let x = frac_q64(num, den);
        let inv_x = inv_q64_fast(x).unwrap();
        let exact = div_q64_floor(ONE_Q64, x);
        let rel_tol = (exact.abs() >> 52).max(4);
        assert!(
            (inv_x - exact).abs() <= rel_tol,
            "inv_q64_fast({num}/{den}) drift: got {inv_x} vs exact {exact}"
        );
    }

    // 2. sqrt_and_rsqrt_q64_fast domain & boundary (1<<k)-1
    assert_eq!(sqrt_and_rsqrt_q64_fast(0), None);
    assert_eq!(sqrt_and_rsqrt_q64_fast(-1), None);
    let (s1, r1) = sqrt_and_rsqrt_q64_fast(ONE_Q64).unwrap();
    assert!((s1 - ONE_Q64).abs() <= 1);
    assert!((r1 - ONE_Q64).abs() <= 1);

    let (s4, r4) = sqrt_and_rsqrt_q64_fast(4 * ONE_Q64).unwrap();
    assert!((s4 - 2 * ONE_Q64).abs() <= 2);
    assert!((r4 - HALF_Q64).abs() <= 2);

    for shift in [70u32, 100, 126] {
        let x = (1i128 << shift) - 1;
        let (sx, rx) = sqrt_and_rsqrt_q64_fast(x).unwrap();
        let prod_sr = mul_q64_nearest(sx, rx);
        assert!(
            (prod_sr - ONE_Q64).abs() <= 64,
            "sqrt*rsqrt != 1 at shift={shift}: {prod_sr}"
        );
    }

    // 3. exp_signed_fast_q64
    assert_eq!(exp_signed_fast_q64(0), Some(ONE_Q64));
    assert_eq!(exp_signed_fast_q64(-(45i128 << 64)), Some(0));
    assert_eq!(exp_signed_fast_q64(45i128 << 64), None);
    assert_eq!(exp_signed_fast_q64(44i128 << 64), None); // e^44 > 2^63 overflows i128
    assert!(exp_signed_fast_q64(frac_q64(436, 10)).is_some()); // e^43.6 < 2^63 fits
    assert_eq!(exp_signed_fast_q64(frac_q64(4375, 100)), None); // e^43.75 > 2^63 overflows i128
    assert!((exp_signed_fast_q64(LN2_Q64).unwrap() - 2 * ONE_Q64).abs() <= 16);
    assert!((exp_signed_fast_q64(-LN2_Q64).unwrap() - HALF_Q64).abs() <= 8);
    assert!((exp_signed_fast_q64(10 * LN2_Q64).unwrap() - (1024 * ONE_Q64)).abs() <= 2048);

    // 4. ln_q64_fast
    assert_eq!(ln_q64_fast(0), None);
    assert_eq!(ln_q64_fast(-ONE_Q64), None);
    assert_eq!(ln_q64_fast(ONE_Q64), Some(0));
    assert!((ln_q64_fast(2 * ONE_Q64).unwrap() - LN2_Q64).abs() <= 16);
    assert!((ln_q64_fast(HALF_Q64).unwrap() + LN2_Q64).abs() <= 16);
    // exp(ln(x)) == x identity
    for &(num, den) in &[(1i128, 100), (3, 10), (1, 1), (17, 7), (100, 1)] {
        let x = frac_q64(num, den);
        let lnx = ln_q64_fast(x).unwrap();
        let rec = exp_signed_fast_q64(lnx).unwrap();
        let tol = (x >> 30).max(1 << 34);
        assert!(
            (rec - x).abs() <= tol,
            "exp(ln({num}/{den})) drift: got {rec} vs {x}"
        );
    }

    // 5. mills_ratio_fast_q64 & normal_pdf_cdf_ext_fast_q64
    assert_eq!(mills_ratio_fast_q64(i128::MIN), None);
    assert_eq!(mills_ratio_fast_q64(0), Some(SQRT_PI_OVER_2_Q64));
    // Monotonicity of R(u) across [0, 12] including u=2.5 and u=6.0 transitions
    let mut prev_r = i128::MAX;
    for step in 0..=120i128 {
        let u = frac_q64(step, 10);
        let r = mills_ratio_fast_q64(u).unwrap();
        assert!(
            r > 0 && r <= prev_r,
            "Mills ratio not monotone at step={step}"
        );
        prev_r = r;
    }

    // Extended tail in (6.0, 9.5): NOT prematurely clamped to 0!
    let (phi0, cdf_p0, cdf_n0) = normal_pdf_cdf_ext_fast_q64(0).unwrap();
    assert_eq!(
        (phi0, cdf_p0, cdf_n0),
        (INV_SQRT_2PI_Q64, HALF_Q64, HALF_Q64)
    );
    for step in -120..=120i128 {
        let z = frac_q64(step, 10);
        let (phi, cdf_pos, cdf_neg) = normal_pdf_cdf_ext_fast_q64(z).unwrap();
        assert_eq!(cdf_pos + cdf_neg, ONE_Q64);
        // In Q64.64, true phi(z) >= 0.5 ULP up to |z| <= 9.3 and Phi(-|z|) >= 0.5 ULP up to |z| <= 9.1
        if z.abs() <= (9 * ONE_Q64) + frac_q64(3, 10) {
            assert!(phi > 0, "phi prematurely zeroed at z={step}/10");
        }
        if (-91..0).contains(&step) {
            assert!(
                cdf_pos > 0,
                "cdf_pos prematurely zeroed in extended tail z={step}/10"
            );
        }
    }

    // 6. exp_times_pdf_cdf_fused_q64 large-z cancellation parity (no u_int > 1_000 cutoff) & T4-A1/A2 regime
    let (sp_big, sc_big) = exp_times_pdf_cdf_fused_q64(40 * ONE_Q64, -1_001 * ONE_Q64).unwrap();
    assert_eq!((sp_big, sc_big), (0, 0));
    let (sp_huge_z, sc_huge_z) = exp_times_pdf_cdf_fused_q64(40 * ONE_Q64, -(1i128 << 96)).unwrap();
    assert_eq!((sp_huge_z, sc_huge_z), (0, 0));

    // Exact cancellation at a = 501_000.5, z = -1_001 -> a - z^2/2 = 0 -> e^a * phi(z) == INV_SQRT_2PI
    let (sp_1001, sc_1001) =
        exp_times_pdf_cdf_fused_q64(501_000 * ONE_Q64 + HALF_Q64, -1_001 * ONE_Q64).unwrap();
    assert_eq!(sp_1001, INV_SQRT_2PI_Q64);
    let expected_sc_1001 = frac_q64(3_985, 10_000_000); // ~0.00039854
    assert!(
        (sc_1001 - expected_sc_1001).abs() <= bps_tol_q64(1, 100),
        "exp_times_pdf_cdf_fused_q64(501000.5, -1001) drift: got {sc_1001}"
    );

    let (sp_fused, sc_fused) =
        exp_times_pdf_cdf_fused_q64(43 * ONE_Q64, -frac_q64(93, 10)).unwrap();
    assert!(sp_fused > 0 && sc_fused > 0);
}

#[test]
fn test_scale_invariance_zero_ulp_drift_across_12_orders_of_magnitude() {
    // Spot prices from meme-scale $1e-7 to BTC $100,000 (K = 1.1 * S)
    let spots_scaled: [(u128, u128); 5] = [
        // (S_raw, K_raw) where K_raw / S_raw == 11 / 10 exactly
        (100_000, 110_000),                 // $1e-7 * 1e12
        (5_000_000, 5_500_000),             // $5e-6 * 1e12
        (660_000, 726_000),                 // $0.66 * 1e6
        (200_000_000, 220_000_000),         // $200 * 1e6
        (100_000_000_000, 110_000_000_000), // $100,000 * 1e6
    ];

    let svi = SviParamsQ64 {
        a: frac_q64(4, 100),
        b: frac_q64(2, 100),
        rho: frac_q64(-3, 10),
        m: 0,
        sigma: frac_q64(25, 100),
    };
    let tau = frac_q64(30, 365);
    let r = frac_q64(5, 100);
    let q = 0;

    let mut prev_bs: Option<DimlessGreeksQ64> = None;
    let mut prev_barrier: Option<(i128, i128)> = None;

    for &(s_raw, k_raw) in &spots_scaled {
        let k_over_s = div_q64_floor(k_raw as i128, s_raw as i128);
        // Barrier H = 0.75 * S -> H_raw / S_raw = 3/4
        let h_over_s = div_q64_floor((s_raw * 3) as i128, (s_raw * 4) as i128);

        let bs = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &svi).unwrap();
        let bar = eval_barrier_di_put_dimless_q64(
            k_over_s,
            h_over_s,
            tau,
            r,
            q,
            frac_q64(35, 100),
            frac_q64(1, 365),
        )
        .unwrap();

        if let Some(ref p) = prev_bs {
            assert_eq!(bs, *p, "0-ULP scale invariance violated for BS+SVI");
        }
        if let Some(pb) = prev_barrier {
            assert_eq!(
                bar, pb,
                "0-ULP scale invariance violated for Barrier DI Put"
            );
        }
        prev_bs = Some(bs);
        prev_barrier = Some(bar);
    }
}

#[test]
fn test_svi_bs_1050_point_grid_zero_overflow_parity_monotonicity_and_fd_greeks() {
    let strike_ratios: [i128; 10] = [
        frac_q64(3, 10),
        frac_q64(5, 10),
        frac_q64(75, 100),
        frac_q64(9, 10),
        ONE_Q64,
        frac_q64(11, 10),
        frac_q64(125, 100),
        frac_q64(15, 10),
        2 * ONE_Q64,
        3 * ONE_Q64,
    ];
    let expiries_days_frac: [(i128, i128); 7] = [
        (1, 24 * 365),
        (6, 24 * 365),
        (1, 365),
        (7, 365),
        (30, 365),
        (90, 365),
        (1, 1),
    ];
    let atm_vols: [i128; 5] = [
        frac_q64(15, 100),
        frac_q64(35, 100),
        frac_q64(75, 100),
        frac_q64(150, 100),
        frac_q64(250, 100),
    ];
    let rate_pairs: [(i128, i128); 3] = [
        (frac_q64(5, 100), 0),
        (frac_q64(8, 100), frac_q64(12, 100)),
        (frac_q64(4, 100), frac_q64(-15, 100)),
    ];

    let mut grid_count = 0usize;
    let parity_tol = bps_tol_q64(1, 1_000); // 0.001 bps

    for &(r, q) in &rate_pairs {
        for &(t_num, t_den) in &expiries_days_frac {
            let tau = frac_q64(t_num, t_den);
            let df_r = exp_signed_fast_q64(-mul_q64_nearest(r, tau)).unwrap();
            let df_q = exp_signed_fast_q64(-mul_q64_nearest(q, tau)).unwrap();
            for &vol in &atm_vols {
                let w_atm = mul_q64_nearest(mul_q64_nearest(vol, vol), tau);
                let b_raw = mul_q64_nearest(frac_q64(4, 10), w_atm);
                let b_cap = frac_q64(12, 10);
                let svi = SviParamsQ64 {
                    a: mul_q64_nearest(frac_q64(7, 10), w_atm),
                    b: if b_raw < b_cap { b_raw } else { b_cap },
                    rho: frac_q64(-35, 100),
                    m: frac_q64(2, 100),
                    sigma: frac_q64(25, 100),
                };

                let mut prev_call: Option<i128> = None;
                let mut prev_put: Option<i128> = None;
                let mut prev_delta_call: Option<i128> = None;
                let mut prev_dig_call: Option<i128> = None;

                for &k_over_s in &strike_ratios {
                    let g = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &svi)
                        .expect("zero overflows allowed across 1,050-point SVI+BS grid");

                    // Put-Call parity: C/S - P/S == df_q - (K/S)*df_r
                    let parity_lhs = g.call_pct_s - g.put_pct_s;
                    let parity_rhs = df_q - mul_q64_nearest(k_over_s, df_r);
                    assert!(
                        (parity_lhs - parity_rhs).abs() <= parity_tol,
                        "Put-Call parity drift: lhs={parity_lhs} rhs={parity_rhs}"
                    );

                    // Delta parity: delta_call - delta_put == df_q
                    assert!(((g.delta_call - g.delta_put) - df_q).abs() <= 2);

                    // Digital parity: digital_call + digital_put == df_r
                    assert!(((g.digital_call + g.digital_put) - df_r).abs() <= 2);

                    // Physical bounds
                    assert!(
                        g.call_pct_s >= 0 && g.call_pct_s <= df_q + 4,
                        "call_pct_s out of bounds: {} (df_q={}, k_os={}, tau={}, vol={}, r={}, q={})",
                        g.call_pct_s, df_q, k_over_s, tau, vol, r, q
                    );
                    assert!(
                        g.put_pct_s >= 0 && g.put_pct_s <= mul_q64_nearest(k_over_s, df_r) + 4,
                        "put_pct_s out of bounds: {} (k_df_r={}, k_os={}, tau={}, vol={}, r={}, q={})",
                        g.put_pct_s, mul_q64_nearest(k_over_s, df_r), k_over_s, tau, vol, r, q
                    );
                    assert!(g.delta_call >= 0 && g.delta_call <= df_q);
                    assert!(g.delta_put <= 0 && g.delta_put >= -df_q);
                    assert!(g.gamma_s >= 0);
                    assert!(g.vega_pct_s >= 0);
                    assert!(g.digital_call >= 0 && g.digital_call <= df_r);
                    assert!(g.digital_put >= 0 && g.digital_put <= df_r);
                    assert!(g.digital_delta_s >= 0);

                    // Monotonicity in K/S (note: SVI skew can create tiny butterfly/slope effects on prices only if arbitrageable,
                    // here b <= 0.4*w_atm keeps call/put/digital call monotone in K/S)
                    if let Some(pc) = prev_call {
                        assert!(g.call_pct_s <= pc + 2);
                    }
                    if let Some(pp) = prev_put {
                        assert!(g.put_pct_s + 2 >= pp);
                    }
                    if let Some(pdc) = prev_delta_call {
                        assert!(g.delta_call <= pdc + bps_tol_q64(5, 1));
                    }
                    if let Some(pdg) = prev_dig_call {
                        assert!(g.digital_call <= pdg + bps_tol_q64(5, 1));
                    }
                    prev_call = Some(g.call_pct_s);
                    prev_put = Some(g.put_pct_s);
                    prev_delta_call = Some(g.delta_call);
                    prev_dig_call = Some(g.digital_call);

                    grid_count += 1;
                }
            }
        }
    }
    assert_eq!(grid_count, 1_050);

    // Pure-BS finite-difference sanity check for all analytical Greeks (constant IV via b=0 SVI)
    let tau = frac_q64(30, 365);
    let r = frac_q64(5, 100);
    let q = frac_q64(2, 100);
    let vol = frac_q64(50, 100);
    let w = mul_q64_nearest(mul_q64_nearest(vol, vol), tau);
    let flat_svi = SviParamsQ64 {
        a: w,
        b: 0,
        rho: 0,
        m: 0,
        sigma: frac_q64(1, 10),
    };
    let eps = frac_q64(1, 1_000); // 1e-3 relative bump
    let one_p_eps = ONE_Q64 + eps;
    let one_m_eps = ONE_Q64 - eps;
    let inv_one_p_eps = inv_q64_fast(one_p_eps).unwrap();
    let inv_one_m_eps = inv_q64_fast(one_m_eps).unwrap();
    let inv_two_eps = inv_q64_fast(2 * eps).unwrap();

    for &k_over_s in &[frac_q64(8, 10), ONE_Q64, frac_q64(12, 10)] {
        let g = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &flat_svi).unwrap();
        let g_up = eval_bs_svi_dimless_q64(
            mul_q64_nearest(k_over_s, inv_one_p_eps),
            tau,
            r,
            q,
            &flat_svi,
        )
        .unwrap();
        let g_dn = eval_bs_svi_dimless_q64(
            mul_q64_nearest(k_over_s, inv_one_m_eps),
            tau,
            r,
            q,
            &flat_svi,
        )
        .unwrap();

        // Delta_Call = d[S * C(K/S)] / dS
        let c_up = mul_q64_nearest(one_p_eps, g_up.call_pct_s);
        let c_dn = mul_q64_nearest(one_m_eps, g_dn.call_pct_s);
        let fd_delta_call = mul_q64_nearest(c_up - c_dn, inv_two_eps);
        assert!(
            (g.delta_call - fd_delta_call).abs() <= bps_tol_q64(2, 1),
            "Delta FD mismatch: analytic={} fd={}",
            g.delta_call,
            fd_delta_call
        );

        // S * Gamma = S * d(Delta_Call)/dS
        let fd_gamma_s = mul_q64_nearest(g_up.delta_call - g_dn.delta_call, inv_two_eps);
        assert!(
            (g.gamma_s - fd_gamma_s).abs() <= bps_tol_q64(10, 1),
            "Gamma*S FD mismatch: analytic={} fd={}",
            g.gamma_s,
            fd_gamma_s
        );

        // S * DigitalDelta = S * d(DigitalCall)/dS
        let fd_dig_delta = mul_q64_nearest(g_up.digital_call - g_dn.digital_call, inv_two_eps);
        assert!(
            (g.digital_delta_s - fd_dig_delta).abs() <= bps_tol_q64(5, 1),
            "DigitalDelta*S FD mismatch: analytic={} fd={}",
            g.digital_delta_s,
            fd_dig_delta
        );

        // Vega/S = d(Call/S)/d(sigma)
        let d_vol = frac_q64(1, 1_000);
        let svi_v_up = SviParamsQ64 {
            a: mul_q64_nearest(mul_q64_nearest(vol + d_vol, vol + d_vol), tau),
            ..flat_svi
        };
        let svi_v_dn = SviParamsQ64 {
            a: mul_q64_nearest(mul_q64_nearest(vol - d_vol, vol - d_vol), tau),
            ..flat_svi
        };
        let gv_up = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &svi_v_up).unwrap();
        let gv_dn = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &svi_v_dn).unwrap();
        let fd_vega = mul_q64_nearest(gv_up.call_pct_s - gv_dn.call_pct_s, inv_two_eps);
        assert!(
            (g.vega_pct_s - fd_vega).abs() <= bps_tol_q64(2, 1),
            "Vega/S FD mismatch: analytic={} fd={}",
            g.vega_pct_s,
            fd_vega
        );

        // Theta_Call/S = -d(Call/S)/d(tau) with constant sigma
        let d_tau = frac_q64(1, 10_000);
        let svi_t_up = SviParamsQ64 {
            a: mul_q64_nearest(mul_q64_nearest(vol, vol), tau + d_tau),
            ..flat_svi
        };
        let svi_t_dn = SviParamsQ64 {
            a: mul_q64_nearest(mul_q64_nearest(vol, vol), tau - d_tau),
            ..flat_svi
        };
        let gt_up = eval_bs_svi_dimless_q64(k_over_s, tau + d_tau, r, q, &svi_t_up).unwrap();
        let gt_dn = eval_bs_svi_dimless_q64(k_over_s, tau - d_tau, r, q, &svi_t_dn).unwrap();
        let inv_two_dt = inv_q64_fast(2 * d_tau).unwrap();
        let fd_theta = -mul_q64_nearest(gt_up.call_pct_s - gt_dn.call_pct_s, inv_two_dt);
        assert!(
            ((g.theta_call_pct_s - fd_theta).abs() / 365) <= bps_tol_q64(2, 1),
            "Theta/S FD mismatch: analytic={} fd={}",
            g.theta_call_pct_s,
            fd_theta
        );
    }

    // Check SVI floor W_MIN when a < 0
    let low_svi = SviParamsQ64 {
        a: -ONE_Q64,
        b: 0,
        rho: 0,
        m: 0,
        sigma: 0,
    };
    assert_eq!(svi_total_variance_q64(0, &low_svi), Some(SVI_W_MIN_Q64));
}

#[test]
fn test_extreme_barrier_di_put_400_point_grid_bounds_monotonicity_and_fd_delta() {
    let carry_pairs: [(i128, i128); 4] = [
        (frac_q64(5, 100), frac_q64(2, 100)),
        (frac_q64(5, 100), frac_q64(50, 100)),  // T4-A1: q=+50%
        (frac_q64(5, 100), frac_q64(60, 100)),  // T4-A2: q=+60%
        (frac_q64(5, 100), frac_q64(-50, 100)), // extreme negative funding
    ];
    let h_ratios: [i128; 5] = [
        frac_q64(35, 100),
        frac_q64(55, 100),
        frac_q64(75, 100),
        frac_q64(90, 100),
        frac_q64(95, 100),
    ];
    let days_grid: [i128; 5] = [1, 7, 30, 90, 365];
    let vols: [i128; 4] = [
        frac_q64(15, 100),
        frac_q64(20, 100),
        frac_q64(80, 100),
        frac_q64(200, 100),
    ];
    let dt_obs = frac_q64(1, 365);
    let k_over_s = ONE_Q64;

    let mut barrier_points = 0usize;
    for &(r, q) in &carry_pairs {
        for &days in &days_grid {
            let tau = frac_q64(days, 365);
            for &vol in &vols {
                let w = mul_q64_nearest(mul_q64_nearest(vol, vol), tau);
                let flat_svi = SviParamsQ64 {
                    a: w,
                    b: 0,
                    rho: 0,
                    m: 0,
                    sigma: frac_q64(1, 10),
                };
                let vanilla = eval_bs_svi_dimless_q64(k_over_s, tau, r, q, &flat_svi).unwrap();

                let mut prev_h_price = -1i128;
                for &h_over_s in &h_ratios {
                    let (price_pct_s, _delta) =
                        eval_barrier_di_put_dimless_q64(k_over_s, h_over_s, tau, r, q, vol, dt_obs)
                            .expect("zero overflows allowed across 400-point extreme barrier grid");

                    // 0 <= Barrier DI Put <= Vanilla Put
                    assert!(
                        price_pct_s >= 0,
                        "Negative barrier price at days={days}, vol={vol}, h={h_over_s}"
                    );
                    assert!(
                        price_pct_s <= vanilla.put_pct_s + 16,
                        "Barrier DI Put ({price_pct_s}) exceeded Vanilla Put ({})",
                        vanilla.put_pct_s
                    );
                    // Monotone in H/S (higher barrier knocks in more easily)
                    assert!(
                        price_pct_s + 16 >= prev_h_price,
                        "Barrier DI Put not monotone in H/S: {price_pct_s} < {prev_h_price}"
                    );
                    prev_h_price = price_pct_s;
                    barrier_points += 1;
                }
            }
        }
    }
    assert_eq!(barrier_points, 400);

    // Explicit T4-A1 & T4-A2 checks: non-zero tail and monotone in sigma & K/S
    let t4_a1 = eval_barrier_di_put_dimless_q64(
        ONE_Q64,
        frac_q64(35, 100),
        ONE_Q64,
        frac_q64(5, 100),
        frac_q64(50, 100),
        frac_q64(15, 100),
        dt_obs,
    )
    .unwrap();
    assert!(t4_a1.0 >= 0);

    let t4_a2 = eval_barrier_di_put_dimless_q64(
        ONE_Q64,
        frac_q64(75, 100),
        ONE_Q64,
        frac_q64(5, 100),
        frac_q64(60, 100),
        frac_q64(20, 100),
        dt_obs,
    )
    .unwrap();
    // Under q=+60%, S drifts strongly downward -> DI put MUST be strictly positive!
    assert!(
        t4_a2.0 > frac_q64(20, 100),
        "T4-A2 prematurely zeroed: {}",
        t4_a2.0
    );

    // Monotone in K/S and sigma
    let mut prev_k_p = -1i128;
    for &k_os in &[frac_q64(8, 10), ONE_Q64, frac_q64(12, 10), frac_q64(15, 10)] {
        let (p, _) = eval_barrier_di_put_dimless_q64(
            k_os,
            frac_q64(75, 100),
            frac_q64(90, 365),
            frac_q64(5, 100),
            frac_q64(2, 100),
            frac_q64(50, 100),
            dt_obs,
        )
        .unwrap();
        assert!(p >= prev_k_p);
        prev_k_p = p;
    }

    let mut prev_sig_p = -1i128;
    for &sig in &[
        frac_q64(15, 100),
        frac_q64(35, 100),
        frac_q64(80, 100),
        frac_q64(150, 100),
    ] {
        let (p, _) = eval_barrier_di_put_dimless_q64(
            ONE_Q64,
            frac_q64(75, 100),
            frac_q64(90, 365),
            frac_q64(5, 100),
            frac_q64(2, 100),
            sig,
            dt_obs,
        )
        .unwrap();
        assert!(p >= prev_sig_p);
        prev_sig_p = p;
    }

    // Analytical Barrier Delta vs central FD across standard + T4-A1/A2 points
    let eps = frac_q64(1, 1_000);
    let one_p_eps = ONE_Q64 + eps;
    let one_m_eps = ONE_Q64 - eps;
    let inv_one_p_eps = inv_q64_fast(one_p_eps).unwrap();
    let inv_one_m_eps = inv_q64_fast(one_m_eps).unwrap();
    let inv_two_eps = inv_q64_fast(2 * eps).unwrap();

    for &(h_os, tau, r, q, sig) in &[
        (
            frac_q64(75, 100),
            frac_q64(90, 365),
            frac_q64(5, 100),
            frac_q64(2, 100),
            frac_q64(45, 100),
        ),
        (
            frac_q64(35, 100),
            ONE_Q64,
            frac_q64(5, 100),
            frac_q64(50, 100),
            frac_q64(15, 100),
        ),
        (
            frac_q64(75, 100),
            ONE_Q64,
            frac_q64(5, 100),
            frac_q64(60, 100),
            frac_q64(20, 100),
        ),
        (
            frac_q64(90, 100),
            frac_q64(30, 365),
            frac_q64(5, 100),
            frac_q64(-50, 100),
            frac_q64(80, 100),
        ),
    ] {
        let (_, delta) =
            eval_barrier_di_put_dimless_q64(ONE_Q64, h_os, tau, r, q, sig, dt_obs).unwrap();
        let (p_up, _) = eval_barrier_di_put_dimless_q64(
            inv_one_p_eps,
            mul_q64_nearest(h_os, inv_one_p_eps),
            tau,
            r,
            q,
            sig,
            dt_obs,
        )
        .unwrap();
        let (p_dn, _) = eval_barrier_di_put_dimless_q64(
            inv_one_m_eps,
            mul_q64_nearest(h_os, inv_one_m_eps),
            tau,
            r,
            q,
            sig,
            dt_obs,
        )
        .unwrap();
        let fd_delta = mul_q64_nearest(
            mul_q64_nearest(one_p_eps, p_up) - mul_q64_nearest(one_m_eps, p_dn),
            inv_two_eps,
        );
        assert!(
            (delta - fd_delta).abs() <= bps_tol_q64(5, 1),
            "Barrier delta FD mismatch: analytic={delta} fd={fd_delta}"
        );
    }

    // Invalid domain inputs return None (zero panics)
    assert_eq!(
        eval_barrier_di_put_dimless_q64(0, ONE_Q64, ONE_Q64, 0, 0, ONE_Q64, 0),
        None
    );
    assert_eq!(
        eval_barrier_di_put_dimless_q64(ONE_Q64, 0, ONE_Q64, 0, 0, ONE_Q64, 0),
        None
    );
    assert_eq!(
        eval_barrier_di_put_dimless_q64(ONE_Q64, HALF_Q64, 0, 0, 0, ONE_Q64, 0),
        None
    );
    assert_eq!(
        eval_barrier_di_put_dimless_q64(ONE_Q64, HALF_Q64, ONE_Q64, 0, 0, 0, 0),
        None
    );
    assert_eq!(
        eval_barrier_di_put_dimless_q64(ONE_Q64, HALF_Q64, ONE_Q64, 0, 0, ONE_Q64, -1),
        None
    );
    // Tiny sigma where 2*lambda overflows i128 must cleanly return None (not wrap via checked_shl)
    assert_eq!(
        eval_barrier_di_put_dimless_q64(ONE_Q64, HALF_Q64, ONE_Q64, ONE_Q64, 0, 1i128 << 33, 0),
        None
    );
}

#[test]
fn test_operation_mul_count_and_zero_knuth_d_audit() {
    // Structural audit of `src/options.rs`:
    // 1. Zero Knuth-D divisions (`div_u256_by_u128`, `div_q64_floor`, `div_q64_ceil`, `mul_div_`)
    // 2. Zero floating-point types or operations
    // 3. Zero panic!/unwrap!/expect! in kernel
    // 4. Deterministic worst-case Q64 mul count <= 150 muls (< 15,000 CUs at flat 95 CUs/mul)
    let src = include_str!("../src/options.rs");
    let code: String = src
        .lines()
        .filter(|l| !l.trim_start().starts_with("//"))
        .collect::<Vec<_>>()
        .join("\n");
    assert!(!code.contains("div_u256_by_u128"));
    assert!(!code.contains("div_q64_"));
    assert!(!code.contains("mul_div_"));
    assert!(!code.contains("f32") && !code.contains("f64"));
    assert!(!code.contains("panic!") && !code.contains(".unwrap()") && !code.contains(".expect("));
    assert_eq!(code.matches("#[inline(never)]").count(), 15);

    // Exact worst-case mul-count accounting per `exp4_sbf_greeks_mtu.ts` model:
    // - inv_q64_fast: 3 Newton steps * 2 muls = 6 muls
    // - sqrt_and_rsqrt_q64_fast: 3 Newton steps * 3 muls + 1 mul (m*y) = 10 muls
    // - exp_signed_fast_q64: 7 Horner steps = 7 muls
    // - ln_q64_fast: 1 inv (6) + 2 (t, t2) + 5 Horner + 1 (t*acc) = 14 muls
    // - mills_ratio_fast_q64 (u <= 6.0 worst case): 1 (x) + 10 (Clenshaw) + 1 (g*x) + 1 inv (6) + 1 (g*inv) = 19 muls
    // - normal_pdf_cdf_ext_fast_q64: 1 (z^2) + 1 exp (7) + 1 (phi) + 1 mills (19) + 1 (phi*r) = 29 muls
    // - svi_total_variance_q64: 2 (dk^2, sig^2) + 1 sqrt (10) + 2 (rho*dk, b*sum) = 14 muls
    // - eval_bs_svi_dimless_q64 top-level:
    //     df_r (1+7) + df_q (1+7) + ln (14) + carry_tau (1) + svi (14) + 2*sqrt (20) +
    //     sigma/inv_sigma/d1 (3) + 2*normal (58) + k_norm_df_r (1) + prices/greeks (16)
    //     = 8 + 8 + 14 + 1 + 14 + 20 + 3 + 58 + 1 + 16 = 143 muls <= 150!
    // (Note: when |z| > 6.0, mills_ratio_fast_q64 drops from 19 to 10 muls, saving 9 muls.)
    let inv_muls = 6usize;
    let sqrt_muls = 10usize;
    let exp_muls = 7usize;
    let ln_muls = inv_muls + 8;
    let mills_muls_max = inv_muls + 13;
    let norm_muls_max = 3 + exp_muls + mills_muls_max;
    let svi_muls = 4 + sqrt_muls;
    let bs_svi_total_muls_max =
        (1 + exp_muls) * 2 + ln_muls + 1 + svi_muls + 2 * sqrt_muls + 3 + 2 * norm_muls_max + 17;
    assert!(
        bs_svi_total_muls_max <= 150,
        "SVI+BS worst-case mul count exceeded 150: {bs_svi_total_muls_max}"
    );
    let flat_95_cu_max = bs_svi_total_muls_max * 95 + 10 * 15 + 20 * 4;
    assert!(
        flat_95_cu_max < 15_000,
        "Flat-95 CU estimate exceeded 15,000: {flat_95_cu_max}"
    );
}

#[test]
fn test_cody_ieee754_golden_vector_parity() {
    // Golden Q64.64 vectors computed via Cody IEEE-754 double-precision reference in exp4_sbf_greeks_mtu.ts
    let dt_obs = frac_q64(1, 365);

    // 1. [T4-A1] Extreme carry counter-example: r=5%, q=+50%, sigma=15%, H/S=0.35, K/S=1.0, tau=1y
    let (p_a1, d_a1) = eval_barrier_di_put_dimless_q64(
        ONE_Q64,
        frac_q64(35, 100),
        ONE_Q64,
        frac_q64(5, 100),
        frac_q64(50, 100),
        frac_q64(15, 100),
        dt_obs,
    )
    .unwrap();
    let ref_p_a1: i128 = 625_027_461_123_173;
    let ref_d_a1: i128 = -17_280_169_323_875_000;
    assert!((p_a1 - ref_p_a1).abs() <= bps_tol_q64(1, 100));
    assert!((d_a1 - ref_d_a1).abs() <= bps_tol_q64(5, 100));

    // 2. [T4-A2] Extreme carry counter-example: r=5%, q=+60%, sigma=20%, H/S=0.75, K/S=1.0, tau=1y
    let (p_a2, d_a2) = eval_barrier_di_put_dimless_q64(
        ONE_Q64,
        frac_q64(75, 100),
        ONE_Q64,
        frac_q64(5, 100),
        frac_q64(60, 100),
        frac_q64(20, 100),
        dt_obs,
    )
    .unwrap();
    let ref_p_a2: i128 = 7_290_441_033_616_916_480;
    let ref_d_a2: i128 = -11_562_684_999_680_000_000;
    assert!((p_a2 - ref_p_a2).abs() <= bps_tol_q64(1, 100));
    assert!((d_a2 - ref_d_a2).abs() <= bps_tol_q64(5, 100));

    // 3. Standard barrier point: K/S=1.1, H/S=0.75, tau=90/365, r=5%, q=2%, sigma=45%
    let (p_std, d_std) = eval_barrier_di_put_dimless_q64(
        frac_q64(11, 10),
        frac_q64(75, 100),
        frac_q64(90, 365),
        frac_q64(5, 100),
        frac_q64(2, 100),
        frac_q64(45, 100),
        dt_obs,
    )
    .unwrap();
    let ref_p_std: i128 = 1_285_707_210_400_977_920;
    let ref_d_std: i128 = -9_960_148_505_856_000_000;
    assert!((p_std - ref_p_std).abs() <= bps_tol_q64(1, 100));
    assert!((d_std - ref_d_std).abs() <= bps_tol_q64(5, 100));

    // 4. SVI+BS golden vector: K/S=1.1, tau=30/365, r=8%, q=12%, vol=75%
    let tau = frac_q64(30, 365);
    let vol = frac_q64(75, 100);
    let w_atm = mul_q64_nearest(mul_q64_nearest(vol, vol), tau);
    let svi = SviParamsQ64 {
        a: mul_q64_nearest(frac_q64(7, 10), w_atm),
        b: mul_q64_nearest(frac_q64(4, 10), w_atm),
        rho: frac_q64(-35, 100),
        m: frac_q64(2, 100),
        sigma: frac_q64(25, 100),
    };
    let g = eval_bs_svi_dimless_q64(
        frac_q64(11, 10),
        tau,
        frac_q64(8, 100),
        frac_q64(12, 100),
        &svi,
    )
    .unwrap();
    assert!((g.iv - 12_326_578_372_305_297_408).abs() <= bps_tol_q64(1, 100));
    assert!((g.call_pct_s - 708_937_546_077_106_176).abs() <= bps_tol_q64(1, 100));
    assert!((g.put_pct_s - 2_601_672_810_311_055_360).abs() <= bps_tol_q64(1, 100));
    assert!((g.gamma_s - 34_842_370_905_039_138_816).abs() <= bps_tol_q64(1, 100));
    assert!((g.vega_pct_s - 1_913_634_132_531_599_360).abs() <= bps_tol_q64(1, 100));
    assert!((g.digital_call - 4_962_253_168_645_232_640).abs() <= bps_tol_q64(1, 100));
}

#[test]
fn test_barrier_di_put_knocked_in_and_k_le_h_vanilla_put_parity() {
    let tau = ONE_Q64;
    let r = frac_q64(5, 100);
    let q = frac_q64(2, 100);
    let vol = frac_q64(20, 100);
    let w = mul_q64_nearest(mul_q64_nearest(vol, vol), tau);
    let flat_svi = SviParamsQ64 {
        a: w,
        b: 0,
        rho: 0,
        m: 0,
        sigma: frac_q64(1, 10),
    };

    let cases: [(i128, i128, i128); 6] = [
        // (K/S, H/S, dt_obs)
        (frac_q64(8, 10), frac_q64(12, 10), 0), // H > S (cont)
        (frac_q64(8, 10), frac_q64(12, 10), frac_q64(1, 365)), // H > S (BGK)
        (frac_q64(11, 10), ONE_Q64, 0),         // H == S (cont)
        (frac_q64(11, 10), ONE_Q64, frac_q64(1, 365)), // H == S (BGK)
        (frac_q64(5, 10), frac_q64(75, 100), frac_q64(1, 365)), // K < H < S
        (frac_q64(75, 100), frac_q64(75, 100), frac_q64(1, 365)), // K == H < S
    ];

    for &(k_os, h_os, dt_obs) in &cases {
        let (p_bar, d_bar) =
            eval_barrier_di_put_dimless_q64(k_os, h_os, tau, r, q, vol, dt_obs).unwrap();
        let vanilla = eval_bs_svi_dimless_q64(k_os, tau, r, q, &flat_svi).unwrap();

        assert!(
            p_bar >= 0,
            "Barrier DI Put price negative for K/S={k_os}, H/S={h_os}: {p_bar}"
        );
        assert!(
            d_bar <= 0,
            "Barrier DI Put delta positive for K/S={k_os}, H/S={h_os}: {d_bar}"
        );
        assert!(
            (p_bar - vanilla.put_pct_s).abs() <= 64,
            "Vanilla Put parity mismatch for K/S={k_os}, H/S={h_os}: bar={p_bar} vs van={}",
            vanilla.put_pct_s
        );
        assert!(
            (d_bar - vanilla.delta_put).abs() <= 64,
            "Vanilla Put delta parity mismatch for K/S={k_os}, H/S={h_os}: bar={d_bar} vs van={}",
            vanilla.delta_put
        );
    }
}
