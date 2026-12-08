#![deny(clippy::float_arithmetic)]

use meridian_math::{
    compute_lmsr_reciprocal, div_u256_by_u128, lmsr_cost_and_prices_bps_with_inv,
    lmsr_cost_micro_q64, lmsr_cost_micro_q64_with_inv, lmsr_cost_state_hoisted,
    lmsr_cost_state_with_override_hoisted, lmsr_cost_with_override_hoisted, lmsr_min_subsidy_micro,
    lmsr_prices_bps, lmsr_prices_bps_with_inv, lmsr_quote_buy_no_with_inv, lmsr_quote_buy_yes,
    lmsr_quote_buy_yes_with_inv, lmsr_quote_lp_deposit, lmsr_quote_lp_withdraw,
    lmsr_quote_sell_no_with_inv, lmsr_quote_sell_yes, lmsr_quote_sell_yes_guarded_with_inv,
    mul_u128_wide, HYPER_SIMPLEX_MAX_OUTCOMES, MAX_LMSR_B_MICRO_Q64, MAX_LMSR_TRADE_MICRO,
    MIN_LMSR_B_MICRO_Q64, ONE_Q64,
};

#[test]
fn test_t4c_critic_dominant_favorite_sell_ln0_fallback_exact() {
    // Exact @critic [T4-C] counter-example:
    // N=36, b=$100 (100_000_000 micro), R_0=100M, R_{1..35}=100M+50*b, SELL L=60*b
    let n = 36usize;
    let b_micro: u64 = 100_000_000;
    let b_q64 = (b_micro as i128) << 64;
    let inv = compute_lmsr_reciprocal(b_q64).expect("valid b");

    let mut reserves = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    reserves[0] = b_micro;
    for slot in reserves.iter_mut().take(n).skip(1) {
        *slot = b_micro + 50 * b_micro;
    }

    // Verify precondition: unique argmax at index 0 with s_rem < ONE_Q64 >> 4
    let before = lmsr_cost_state_hoisted(&reserves, n, 0, b_q64, &inv).unwrap();
    assert_eq!(before.max_q, -(b_micro as i128));
    assert_eq!(before.argmax_count, 1);
    assert!(before.sum_exp - ONE_Q64 < (ONE_Q64 >> 4));

    let sell_l = 60 * b_micro; // $6,000
    let (payout_micro, used_fallback) =
        lmsr_quote_sell_yes_guarded_with_inv(&reserves, n, 0, b_q64, &inv, 0, sell_l).unwrap();

    assert!(
        used_fallback,
        "expected [T4-C] unique-argmax fallback to trigger"
    );
    // Exact value: 5000 - 100 * ln(35 + e^-10) = $4,644.465064149181 -> floor = 4_644_465_064 micro-USDC
    assert_eq!(payout_micro, 4_644_465_064);
    assert_eq!(
        lmsr_quote_sell_yes(&reserves, n, 0, b_q64, 0, sell_l).unwrap(),
        4_644_465_064
    );

    // Apply trade and verify exact conservation + post-trade solvency C(-R'; b) <= 0
    let mut minted = reserves[1]; // user_yes[0] = 50*b, user_yes[1..35] = 0 -> minted = 51*b
    let mut user_yes_0 = 50 * b_micro;
    reserves[0] += sell_l;
    user_yes_0 += 10 * b_micro; // user held >= sell_l
    user_yes_0 -= sell_l;
    for r_j in reserves.iter_mut().take(n) {
        *r_j -= payout_micro;
    }
    minted -= payout_micro;
    assert_eq!(reserves[0] + user_yes_0, minted + 10 * b_micro);
    for &r_j in reserves.iter().take(n).skip(1) {
        assert_eq!(r_j, minted);
        assert!(r_j >= 1);
    }
    let c_post = lmsr_cost_micro_q64_with_inv(&reserves, n, 0, b_q64, &inv).unwrap();
    assert!(c_post <= 0, "post-sell cost must remain <= 0, got {c_post}");

    // Tied argmax (argmax_count == 2) MUST NOT trigger fallback
    let mut tied = [b_micro + 50 * b_micro; HYPER_SIMPLEX_MAX_OUTCOMES];
    tied[0] = b_micro;
    tied[1] = b_micro;
    let (tied_payout, tied_fallback) =
        lmsr_quote_sell_yes_guarded_with_inv(&tied, n, 0, b_q64, &inv, 0, b_micro).unwrap();
    assert!(!tied_fallback);
    assert!(tied_payout > 0 && tied_payout < b_micro);

    // Non-negligible secondary mass (s_rem >= ONE_Q64 >> 4) MUST NOT trigger fallback
    let mut balanced = [b_micro + 50 * b_micro; HYPER_SIMPLEX_MAX_OUTCOMES];
    balanced[0] = b_micro;
    balanced[1] = b_micro + b_micro; // e^-1 ~= 0.3679 >= 1/16
    let (bal_payout, bal_fallback) =
        lmsr_quote_sell_yes_guarded_with_inv(&balanced, n, 0, b_q64, &inv, 0, b_micro).unwrap();
    assert!(!bal_fallback);
    assert!(bal_payout > 0 && bal_payout < b_micro);
}

#[test]
fn test_lmsr_reciprocal_power_of_two_u128_and_100b_190bit_precision() {
    // Out-of-bounds b rejected cleanly
    assert!(compute_lmsr_reciprocal(MIN_LMSR_B_MICRO_Q64 - 1).is_none());
    assert!(compute_lmsr_reciprocal(MAX_LMSR_B_MICRO_Q64 + 1).is_none());
    assert!(compute_lmsr_reciprocal(0).is_none());
    assert!(compute_lmsr_reciprocal(-ONE_Q64).is_none());

    // Exact power-of-two b_q64 produces inv_b_scaled == 2^127 (overflows i128::MAX!)
    for pow in [17u32, 20, 30, 40, 50, 56] {
        let b_int = 1u128 << pow;
        let b_q64 = (b_int as i128) << 64;
        let inv = compute_lmsr_reciprocal(b_q64).expect("power-of-two b in range");
        assert_eq!(inv.inv_b_scaled, 1u128 << 127);
        assert!(inv.inv_b_scaled > (i128::MAX as u128));
        assert_eq!(inv.shift_s, (pow + 65) - 2);
    }

    // Verify max_ulp_err <= 1 across b = $0.10 .. $100B (including 190-bit products at $100B)
    let b_samples: [u128; 7] = [
        100_000,                 // $0.10
        1_000_000,               // $1.00
        50_000_000,              // $50.00
        5_000_000_000,           // $5,000
        1_000_000_000_000,       // $1M
        1u128 << 50,             // exact power-of-two
        100_000_000_000_000_000, // $100B
    ];

    let mut max_ulp_err: u128 = 0;
    for &b_int in &b_samples {
        let b_u = b_int << 64;
        let inv = compute_lmsr_reciprocal(b_u as i128).unwrap();
        for j in 0..=46u128 {
            let diff_micro = if j == 46 {
                b_int * 46
            } else {
                (b_int * j * 13) / 10
            };
            if diff_micro > b_int * 46 {
                continue;
            }
            let (u_exact, _) = div_u256_by_u128(diff_micro, 0, b_u);
            let (lo, hi) = mul_u128_wide(diff_micro, inv.inv_b_scaled);
            assert_eq!(hi >> inv.shift_s, 0);
            let u_hoisted = (lo >> inv.shift_s) | (hi << (128 - inv.shift_s));
            let err = u_exact.abs_diff(u_hoisted);
            if err > max_ulp_err {
                max_ulp_err = err;
            }
        }
    }
    assert!(
        max_ulp_err <= 1,
        "1/b hoisted max_ulp_err exceeded 1 ULP: {max_ulp_err}"
    );
}

#[test]
fn test_o1_buy_recentering_large_delta_and_price_symmetry() {
    // 1. Price symmetry on equal reserves (verifies 1/sum_w precision)
    let b_q64 = 1_000_000_000i128 << 64; // $1,000
    let inv = compute_lmsr_reciprocal(b_q64).unwrap();
    let mut probs = [0u16; HYPER_SIMPLEX_MAX_OUTCOMES];

    for n in [2usize, 4, 5, 8, 10, 16, 20, 25, 40, 50] {
        let r = [10_000_000_000u64; HYPER_SIMPLEX_MAX_OUTCOMES];
        lmsr_prices_bps_with_inv(&r, n, 0, b_q64, &inv, &mut probs).unwrap();
        let expected = (10_000 / n) as u16;
        for &p in probs.iter().take(n) {
            assert_eq!(p, expected, "asymmetric equal-reserve price for N={n}");
        }
        let sum: u32 = probs.iter().map(|&p| p as u32).sum();
        assert_eq!(sum, 10_000);
    }

    // Eliminated outcome gets exact 0 bps, active sum == 10_000
    let r = [10_000_000_000u64; HYPER_SIMPLEX_MAX_OUTCOMES];
    let elim = 1u64 << 3;
    lmsr_prices_bps(&r, 8, elim, b_q64, &mut probs).unwrap();
    assert_eq!(probs[3], 0);
    assert_eq!(probs.iter().map(|&p| p as u32).sum::<u32>(), 10_000);

    // 2. O(1) buy re-centering across large delta >= 44*b (would overflow exp(+Delta/b))
    let b_small = 100_000_000i128 << 64; // $100
    let inv_small = compute_lmsr_reciprocal(b_small).unwrap();
    let m0 = lmsr_min_subsidy_micro(8, b_small).unwrap();
    let mut reserves = [m0; HYPER_SIMPLEX_MAX_OUTCOMES];
    // Push outcome 0 ahead by 48*b so Delta >= 44*b
    let huge_buy = 48 * 100_000_000u64; // $4,800
    let cost_o1 =
        lmsr_quote_buy_yes_with_inv(&reserves, 8, 0, b_small, &inv_small, 0, huge_buy).unwrap();
    let c_before = lmsr_cost_micro_q64_with_inv(&reserves, 8, 0, b_small, &inv_small).unwrap();
    let c_after_full = lmsr_cost_with_override_hoisted(
        &reserves,
        8,
        0,
        b_small,
        &inv_small,
        0,
        -(huge_buy as i128),
    )
    .unwrap();
    let diff = c_after_full - c_before;
    let expected_raw = if diff <= 0 {
        1u64
    } else {
        (((diff as u128) + (ONE_Q64 as u128) - 1) >> 64).max(1) as u64
    };
    let min_pos = (huge_buy - reserves[0]).saturating_add(1);
    let expected_cost = expected_raw.max(min_pos).min(huge_buy);
    assert_eq!(cost_o1, expected_cost);

    for r_j in reserves.iter_mut().take(8) {
        *r_j += cost_o1;
    }
    reserves[0] -= huge_buy;
    assert!(reserves[0] >= 1);

    // Second large buy on outcome 1 overtaking max_q by >= 44*b
    let huge_buy_2 = 95 * 100_000_000u64;
    let cost_2 =
        lmsr_quote_buy_yes_with_inv(&reserves, 8, 0, b_small, &inv_small, 1, huge_buy_2).unwrap();
    for r_j in reserves.iter_mut().take(8) {
        *r_j += cost_2;
    }
    reserves[1] -= huge_buy_2;
    assert!(reserves[1] >= 1);

    let c_post =
        lmsr_cost_and_prices_bps_with_inv(&reserves, 8, 0, b_small, &inv_small, &mut probs)
            .unwrap();
    assert!(c_post <= 0);
    assert_eq!(probs.iter().map(|&p| p as u32).sum::<u32>(), 10_000);
}

#[test]
fn test_multi_trade_zero_conservation_drift_fuzz_n2_to_n64() {
    let mut rng: u64 = 0xCAFE_BABE_1234_5678;
    let mut next_u64 = || -> u64 {
        rng = rng.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = rng;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    };

    let configs: [(usize, u64); 6] = [
        (2, 100_000),        // N=2, b=$0.10
        (3, 1_000_000),      // N=3, b=$1.00
        (7, 50_000_000),     // N=7, b=$50
        (16, 500_000_000),   // N=16, b=$500
        (36, 100_000_000),   // N=36, b=$100
        (64, 5_000_000_000), // N=64, b=$5,000
    ];

    for &(n, b_micro) in &configs {
        let mut cur_b = (b_micro as i128) << 64;
        let m0 = lmsr_min_subsidy_micro(n, cur_b).unwrap() + 100;
        let mut reserves = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
        for slot in reserves.iter_mut().take(n) {
            *slot = m0;
        }
        let mut user_yes = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
        let mut minted = m0;
        let mut elim_mask = 0u64;
        let mut total_lp = m0;
        let mut probs = [0u16; HYPER_SIMPLEX_MAX_OUTCOMES];

        for step in 0..150usize {
            let inv = compute_lmsr_reciprocal(cur_b).unwrap();
            let idx = (next_u64() as usize) % n;
            if (elim_mask & (1u64 << idx)) != 0 {
                continue;
            }
            let op = next_u64() % 10;
            if op < 4 {
                // Buy YES_idx (mix small and large buys)
                let l = if step % 11 == 0 {
                    b_micro * 3
                } else {
                    1 + (next_u64() % (b_micro * 2).max(10))
                };
                if let Some(dc) =
                    lmsr_quote_buy_yes_with_inv(&reserves, n, elim_mask, cur_b, &inv, idx, l)
                {
                    for (j, slot) in reserves.iter_mut().take(n).enumerate() {
                        if (elim_mask & (1u64 << j)) == 0 {
                            *slot += dc;
                        }
                    }
                    reserves[idx] -= l;
                    user_yes[idx] += l;
                    minted += dc;
                }
            } else if op < 7 && user_yes[idx] > 1 {
                // Sell YES_idx
                let l = 1 + (next_u64() % user_yes[idx]);
                if let Some((payout, _)) = lmsr_quote_sell_yes_guarded_with_inv(
                    &reserves, n, elim_mask, cur_b, &inv, idx, l,
                ) {
                    reserves[idx] += l;
                    user_yes[idx] -= l;
                    for (j, slot) in reserves.iter_mut().take(n).enumerate() {
                        if (elim_mask & (1u64 << j)) == 0 {
                            *slot -= payout;
                        }
                    }
                    minted -= payout;
                }
            } else if op == 7 {
                // Buy NO_idx
                let l = 1 + (next_u64() % b_micro.max(10));
                if let Some((net_cost, sell_payout)) =
                    lmsr_quote_buy_no_with_inv(&reserves, n, elim_mask, cur_b, &inv, idx, l)
                {
                    reserves[idx] = reserves[idx] + l - sell_payout;
                    for j in 0..n {
                        if j != idx && (elim_mask & (1u64 << j)) == 0 {
                            reserves[j] -= sell_payout;
                            user_yes[j] += l;
                        }
                    }
                    minted += net_cost;
                }
            } else if op == 8 {
                // Sell NO_idx if user holds >= l of every active j != idx
                let mut min_other = u64::MAX;
                for (j, &u) in user_yes.iter().take(n).enumerate() {
                    if j != idx && (elim_mask & (1u64 << j)) == 0 && u < min_other {
                        min_other = u;
                    }
                }
                if min_other != u64::MAX && min_other > 1 {
                    let l = 1 + (next_u64() % min_other);
                    if let Some((net_payout, buy_cost)) =
                        lmsr_quote_sell_no_with_inv(&reserves, n, elim_mask, cur_b, &inv, idx, l)
                    {
                        for j in 0..n {
                            if (elim_mask & (1u64 << j)) == 0 {
                                reserves[j] += buy_cost;
                                if j != idx {
                                    user_yes[j] -= l;
                                }
                            }
                        }
                        reserves[idx] -= l;
                        minted -= net_payout;
                    }
                }
            } else if step == 75 {
                let mint_lp = (total_lp / 5).max(1);
                if let Some(q) =
                    lmsr_quote_lp_deposit(&reserves, n, elim_mask, cur_b, total_lp, mint_lp)
                {
                    for j in 0..n {
                        if (elim_mask & (1u64 << j)) == 0 {
                            reserves[j] += q.delta_reserves_micro[j];
                            user_yes[j] += q.excess_yes_micro[j];
                        }
                    }
                    minted += q.mint_sets_micro;
                    cur_b = q.next_b_micro_q64;
                    total_lp += mint_lp;
                }
            } else if step == 100 {
                let burn_lp = (total_lp / 10).max(1);
                if burn_lp < total_lp {
                    if let Some(q) =
                        lmsr_quote_lp_withdraw(&reserves, n, elim_mask, cur_b, total_lp, burn_lp)
                    {
                        let mut ok = true;
                        for (j, &r_j) in reserves.iter().enumerate().take(n) {
                            if (elim_mask & (1u64 << j)) == 0 && r_j <= q.delta_reserves_micro[j] {
                                ok = false;
                            }
                        }
                        if ok {
                            for j in 0..n {
                                if (elim_mask & (1u64 << j)) == 0 {
                                    reserves[j] -= q.delta_reserves_micro[j];
                                    user_yes[j] += q.residual_yes_micro[j];
                                }
                            }
                            minted -= q.merged_usdc_micro;
                            cur_b = q.next_b_micro_q64;
                            total_lp -= burn_lp;
                        }
                    }
                }
            }

            // Also verify direct non-inv wrappers match and 0 uUSDC conservation drift
            let inv_cur = compute_lmsr_reciprocal(cur_b).unwrap();
            let c_post = lmsr_cost_and_prices_bps_with_inv(
                &reserves, n, elim_mask, cur_b, &inv_cur, &mut probs,
            )
            .unwrap();
            assert!(
                c_post <= 0,
                "N={n} b={b_micro} step={step}: solvency c_post={c_post} > 0"
            );
            assert_eq!(probs.iter().map(|&p| p as u32).sum::<u32>(), 10_000);
            for j in 0..n {
                if (elim_mask & (1u64 << j)) == 0 {
                    assert!(reserves[j] >= 1);
                    assert_eq!(
                        reserves[j] + user_yes[j],
                        minted,
                        "N={n} step={step} outcome={j}: conservation drift"
                    );
                }
            }

            // Mid-event elimination when N >= 4
            if step == 120 && n >= 4 {
                elim_mask |= 1u64 << (n - 1);
            }
        }

        // Verify non-inv wrapper parity with _with_inv
        let inv_end = compute_lmsr_reciprocal(cur_b).unwrap();
        let active_idx = 0usize;
        if (elim_mask & 1) == 0 {
            assert_eq!(
                lmsr_quote_buy_yes(&reserves, n, elim_mask, cur_b, active_idx, 10_000),
                lmsr_quote_buy_yes_with_inv(
                    &reserves, n, elim_mask, cur_b, &inv_end, active_idx, 10_000
                )
            );
        }
        assert_eq!(
            lmsr_cost_micro_q64(&reserves, n, elim_mask, cur_b),
            lmsr_cost_micro_q64_with_inv(&reserves, n, elim_mask, cur_b, &inv_end)
        );
    }
}

#[test]
fn test_lmsr_roundtrip_zero_arbitrage_100_to_100b_and_i128_min_override() {
    let b_scales: [u64; 7] = [
        100_000_000,             // $100
        1_000_000_000,           // $1,000
        1_000_000_000_000,       // $1M
        1_000_000_000_000_000,   // $1B
        1u64 << 50,              // 2^50 (~$1.125B)
        10_000_000_000_000_000,  // $10B
        100_000_000_000_000_000, // $100B
    ];

    for &b_micro in &b_scales {
        let b_q64 = (b_micro as i128) << 64;
        let inv = compute_lmsr_reciprocal(b_q64).unwrap();

        // Check override_delta_r = i128::MIN cleanly returns None (no panic or silent wrap)
        let small_pool = [0u64, 0u64];
        assert_eq!(
            lmsr_cost_state_with_override_hoisted(&small_pool, 2, 0, b_q64, &inv, 0, i128::MIN),
            None
        );

        let trade_l = ((b_micro as u128 * 346) / 1_000).min(MAX_LMSR_TRADE_MICRO as u128) as u64;
        for &n in &[2usize, 36, 64] {
            let m0 = lmsr_min_subsidy_micro(n, b_q64).unwrap();
            let mut reserves = [0u64; HYPER_SIMPLEX_MAX_OUTCOMES];
            for slot in reserves.iter_mut().take(n) {
                *slot = m0;
            }
            let c0 = lmsr_cost_micro_q64_with_inv(&reserves, n, 0, b_q64, &inv).unwrap();
            assert!(c0 <= 0, "initial cost > 0 at b={b_micro}, n={n}: {c0}");

            let buy_cost =
                lmsr_quote_buy_yes_with_inv(&reserves, n, 0, b_q64, &inv, 0, trade_l).unwrap();
            for slot in reserves.iter_mut().take(n) {
                *slot += buy_cost;
            }
            reserves[0] -= trade_l;

            let (sell_payout, _) =
                lmsr_quote_sell_yes_guarded_with_inv(&reserves, n, 0, b_q64, &inv, 0, trade_l)
                    .unwrap();
            assert!(
                sell_payout <= buy_cost,
                "LMSR round-trip arb at b={b_micro}, n={n}, L={trade_l}: buy={buy_cost}, sell={sell_payout}"
            );

            reserves[0] += trade_l;
            for slot in reserves.iter_mut().take(n) {
                *slot -= sell_payout;
            }
            let c_post = lmsr_cost_micro_q64_with_inv(&reserves, n, 0, b_q64, &inv).unwrap();
            assert!(
                c_post <= 0,
                "LMSR post-round-trip insolvency at b={b_micro}, n={n}: c_post={c_post}"
            );
        }
    }
}
