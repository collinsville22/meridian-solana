use bytemuck::Zeroable;
use meridian_math::{bps_to_q64, div_q64_floor, mul_q64_nearest, AlignedI128, ONE_Q64};
use meridian_structured_core::{
    abort_if_quorum_unmet, apply_cancel_genesis_bid, apply_op_amm_fill, build_template_legs,
    canonical_sum_tree_depth, claim_unslashed_tee_bond, claim_unslashed_tee_bond_at_slot,
    compute_and_apply_redemption, compute_bid_commit_hash, compute_cancel_penalty_bps,
    compute_profit_only_skim_micro, configure_series_for_template, evaluate_p1_quorum_and_supply,
    evaluate_p1_quorum_and_supply_at_slot, evaluate_series_legs, evaluate_single_leg,
    evaluate_tee_omission_challenge, evaluate_tee_omission_challenge_with_count,
    execute_pol_early_sell, find_bucket_idx, find_bucket_idx_for_target, init_bucket_tick_grid,
    init_bucket_tick_grid_for_target, init_pod_mut, load_pod_mut, load_pod_ref,
    observe_autocall_step, price_op_amm_dp, record_mint_accounting, refund_aborted_bid_receipt,
    refund_unrevealed_settled_bid_receipt, request_exit_notice, rollover_unspent_p1_to_p2,
    select_best_execution_spread, sha256_slices, solve_uniform_clearing_slice,
    step_mbasis_funding_check, step_mbasis_funding_check_backed, sum_tree_leaf_hash,
    sum_tree_node_hash, validate_rfq_quote_msg, verify_reveal_preimage_and_delay,
    verify_sum_tree_inclusion, verify_sum_tree_raw_leaf_inclusion, ChallengeTeeArgs, ClearBidFill,
    ClearBidInput, FairGenesisAuction, FinalizeP1Args, GenesisBidReceipt, MeridianAccountPod,
    NoteReceiptAccount, OpAmmPoolState, StructuredError, StructuredLegDesc, StructuredNoteSeries,
    StructuredOpcode, StructuredRfqQuoteMsg, SumTreeSibling, BID_PHASE_1, BID_PHASE_2,
    BID_PHASE_ROLLED_P2, BID_STATUS_CANCELLED, BID_STATUS_CLAIMED, BID_STATUS_COMMITTED,
    BID_STATUS_CUSTODY_LOCKED, BID_STATUS_EARLY_EXITED_POL, BID_STATUS_REFUNDED,
    BUCKET_IDX_BELOW_FLOOR, DEFAULT_SURVIVAL_WEIGHT_BPS, DISC_FAIR_GENESIS_AUCTION,
    DISC_GENESIS_BID_RECEIPT, DISC_NOTE_RECEIPT_ACCOUNT, DISC_OP_AMM_POOL_STATE,
    DISC_STRUCTURED_NOTE_SERIES, EXEC_SOURCE_MAKER_RFQ, EXEC_SOURCE_OP_AMM,
    GENESIS_HISTOGRAM_BUCKETS, GENESIS_P2_EPOCHS, GENESIS_PHASE_ABORTED,
    GENESIS_PHASE_P1_CHALLENGE, GENESIS_PHASE_P1_OPEN, GENESIS_PHASE_P2_CCA, GENESIS_PHASE_SETTLED,
    GENESIS_PHASE_TEE_FALLBACK_REVEAL, GENESIS_TARGET_PREDICTION, LEG_FLAG_EXTINGUISHED,
    LEG_FLAG_IS_ABOVE_DIG, LEG_FLAG_IS_PUT, LEG_KIND_DIGITAL_SIMPLEX, LEG_KIND_FIXED_YIELD,
    LEG_KIND_OPTION, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, PAR_NAV_MICRO,
    PREDICTION_PROB_SCALE_MICRO, RFQ_DOMAIN_PREFIX, SERIES_STATUS_AUTOCALLED_EARLY,
    SERIES_STATUS_BREAKER_UNWOUND, SERIES_STATUS_SETTLED, TEMPLATE_MBASIS_SOL,
    TEMPLATE_SOL_AUTOCALLABLE, TEMPLATE_SOL_COVERED_CALL,
};

fn alloc_aligned_zeroed<T: MeridianAccountPod>() -> Vec<u8> {
    // Vec<u64> ensures 8-byte alignment; convert length in bytes cleanly via boxed T.
    let mut b: Box<T> = Box::new(T::zeroed());
    let slice = bytemuck::bytes_of_mut(&mut *b);
    let _ = init_pod_mut::<T>(slice).unwrap();
    slice.to_vec()
}

fn make_default_pool() -> OpAmmPoolState {
    let mut pool = OpAmmPoolState::zeroed();
    pool.discriminator = DISC_OP_AMM_POOL_STATE;
    pool.apply_default_risk_params();
    pool.e_mlp_micro = 10_000_000_000_000; // $10M
    pool.rf_rate_q64 = AlignedI128::from_i128(bps_to_q64(500)); // 5% RF
    pool.q_yield_q64 = AlignedI128::from_i128(0);
    // Flat SVI surface: sigma = 75% => w(k) = 0.5625 * tau; set SVI params to ~75% 30d IV
    // Note svi_total_variance_q64(k) returns total variance w = sigma^2 * tau!
    // At tau = 30/365, sigma^2 * tau = 0.5625 * (30/365) = 0.046233 => ~462 bps
    pool.svi_a_q64 = AlignedI128::from_i128(bps_to_q64(462));
    pool.svi_b_q64 = AlignedI128::from_i128(bps_to_q64(200));
    pool.svi_rho_q64 = AlignedI128::from_i128(-bps_to_q64(2_000));
    pool.svi_m_q64 = AlignedI128::from_i128(0);
    pool.svi_sigma_q64 = AlignedI128::from_i128(bps_to_q64(1_000));
    pool
}

#[test]
fn test_pod_discriminators_sizes_offsets_and_payloads() {
    assert_eq!(&DISC_STRUCTURED_NOTE_SERIES.to_le_bytes(), b"MERDSNS\x01");
    assert_eq!(&DISC_NOTE_RECEIPT_ACCOUNT.to_le_bytes(), b"MERDNRC\x01");
    assert_eq!(&DISC_OP_AMM_POOL_STATE.to_le_bytes(), b"MERDPAM\x01");
    assert_eq!(&DISC_FAIR_GENESIS_AUCTION.to_le_bytes(), b"MERDFGA\x01");
    assert_eq!(&DISC_GENESIS_BID_RECEIPT.to_le_bytes(), b"MERDGBR\x01");

    assert_eq!(core::mem::size_of::<StructuredLegDesc>(), 32);
    assert_eq!(core::mem::size_of::<StructuredNoteSeries>(), 512);
    assert_eq!(core::mem::size_of::<NoteReceiptAccount>(), 256);
    assert_eq!(core::mem::size_of::<OpAmmPoolState>(), 512);
    assert_eq!(core::mem::size_of::<FairGenesisAuction>(), 8_192);
    assert_eq!(core::mem::size_of::<GenesisBidReceipt>(), 128);

    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, discriminator),
        0
    );
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, receipt_mint),
        0x030
    );
    assert_eq!(
        core::mem::offset_of!(StructuredNoteSeries, nav_per_share_micro),
        0x090
    );
    assert_eq!(core::mem::offset_of!(StructuredNoteSeries, status), 0x0F8);

    // Zero-copy init + load roundtrip
    let mut series_box = Box::new(StructuredNoteSeries::zeroed());
    {
        let raw = bytemuck::bytes_of_mut(&mut *series_box);
        let s = init_pod_mut::<StructuredNoteSeries>(raw).unwrap();
        s.series_id = 42;
        s.nav_per_share_micro = PAR_NAV_MICRO;
        let s_ref = load_pod_ref::<StructuredNoteSeries>(raw).unwrap();
        assert_eq!(s_ref.series_id, 42);
        assert_eq!(s_ref.nav_per_share_micro, PAR_NAV_MICRO);
        let s_mut = load_pod_mut::<StructuredNoteSeries>(raw).unwrap();
        s_mut.status = 1;
    }
    assert_eq!(series_box.status, 1);

    // Unused buffer checks
    let _ = alloc_aligned_zeroed::<FairGenesisAuction>();

    // Opcodes 0x80..=0x90 (0x87 intentionally unused)
    assert_eq!(
        StructuredOpcode::from_u8(0x80),
        Some(StructuredOpcode::InitOpAmmPool)
    );
    assert_eq!(
        StructuredOpcode::from_u8(0x86),
        Some(StructuredOpcode::UpdateOpAmmPool)
    );
    assert_eq!(StructuredOpcode::from_u8(0x87), None);
    assert_eq!(
        StructuredOpcode::from_u8(0x8F),
        Some(StructuredOpcode::ClaimVestedGenesisTokens)
    );
    assert_eq!(
        StructuredOpcode::from_u8(0x90),
        Some(StructuredOpcode::ClaimTeeBond)
    );

    // StructuredRfqQuoteMsg 184 B encode/decode roundtrip
    let rfq = StructuredRfqQuoteMsg {
        domain: *RFQ_DOMAIN_PREFIX,
        program_id: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        series_pubkey: [11u8; 32],
        maker_pubkey: [22u8; 32],
        taker_pubkey: [33u8; 32],
        side: 0,
        _pad: [0; 7],
        shares: 100_000_000_000,
        quote_spread_micro: 125_000_000,
        expiry_ts_s: 1_700_010_000,
        nonce: 9,
    };
    let encoded = rfq.encode();
    assert_eq!(encoded.len(), 184);
    let decoded = StructuredRfqQuoteMsg::decode(&encoded).unwrap();
    assert_eq!(decoded, rfq);
}

#[test]
fn test_op_amm_bottom_up_dp_vector_b_neutral_and_skewed() {
    let spot_micro = 150_000_000u64; // $150
    let shares_e6 = 100_000_000_000u64; // $100,000 notional (100,000 shares @ $1)

    let configs = [
        (TEMPLATE_SOL_COVERED_CALL, 170_000_000u64, 0u64, 30u32),
        (
            TEMPLATE_SOL_AUTOCALLABLE,
            160_000_000u64,
            115_000_000u64,
            90u32,
        ),
        (TEMPLATE_MBASIS_SOL, 0u64, 0u64, 90u32),
    ];

    for skew in [false, true] {
        let mut pool = make_default_pool();
        if skew {
            // Adversarial skewed pool: G0_delta = +$2M, G0_gamma = -$250k, G0_vega = -$300k
            pool.g0_delta_q64 = AlignedI128::from_i128(2_000_000i128 * ONE_Q64);
            pool.g0_gamma_q64 = AlignedI128::from_i128(-250_000i128 * ONE_Q64);
            pool.g0_vega_q64 = AlignedI128::from_i128(-300_000i128 * ONE_Q64);
            pool.g0_funding_q64 = AlignedI128::from_i128(-1_200_000i128 * ONE_Q64);
            pool.g0_jump_q64 = AlignedI128::from_i128(-180_000i128 * ONE_Q64);
        }

        for &(tpl, strike, barrier, tenor) in &configs {
            let (leg_count, legs) =
                build_template_legs(tpl, spot_micro, 1, 2, strike, barrier, 750, tenor, 7_500)
                    .unwrap();

            let (n, eval_legs) = evaluate_series_legs(
                &legs[..leg_count as usize],
                shares_e6,
                spot_micro,
                barrier,
                &pool,
            )
            .unwrap();

            let dp = price_op_amm_dp(&eval_legs[..n], spot_micro, &pool, true).unwrap();
            assert!(dp.final_spread_micro > 0);
            if !skew {
                assert!(
                    dp.discount_saved_micro > 0,
                    "Expected positive bundle discount on template {tpl}"
                );
            }

            // Exhaustive Vector B cross-venue unwind check across ALL 2^n - 2 proper subsets:
            // H[full] >= H[S] - C_ext_floor(full \ S)
            let full_mask = (1usize << n) - 1;
            let h_full = dp.dp_states[full_mask];
            for (mask, &h_s) in dp.dp_states.iter().enumerate().take(full_mask).skip(1) {
                let mut ext_unwind_q64: i128 = 0;
                for (i, leg) in eval_legs.iter().enumerate().take(n) {
                    if (mask & (1 << i)) == 0 {
                        ext_unwind_q64 = ext_unwind_q64.saturating_add(mul_q64_nearest(
                            bps_to_q64(leg.ext_hedge_floor_bps),
                            leg.notional_usd_q64,
                        ));
                    }
                }
                assert!(
                    h_full >= h_s.saturating_sub(ext_unwind_q64),
                    "Vector B violation on tpl={tpl}, skew={skew}, mask={mask}: h_full={h_full} < h_s-ext={}",
                    h_s.saturating_sub(ext_unwind_q64)
                );
            }
        }
    }
}

#[test]
fn test_pool_short_gamma_pin_cliff_freeze_and_rfq_comparison() {
    let spot_micro = 150_000_000u64;
    let mut pool = make_default_pool();
    // 2h SVI total variance at 75% IV: 0.5625 * (2 / (365*24)) = 0.000128 -> 0.00013
    pool.svi_a_q64 = AlignedI128::from_i128(div_q64_floor(13, 100_000));
    pool.svi_b_q64 = AlignedI128::from_i128(0);
    pool.svi_sigma_q64 = AlignedI128::from_i128(bps_to_q64(100));

    let tau_2h_e4 = (2 * 10_000) / 24; // 833 -> 0.0833 days
    let shares_e6 = 1_000_000u64; // 1 share

    // Long 2h Butterfly (User +200 ATM Call -100 K=147 -100 K=153) => POOL is SHORT ATM Gamma!
    let long_bf = [
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 200_000_000,
            strike_micro: 150_000_000,
            tau_days_e4: tau_2h_e4,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -100_000_000,
            strike_micro: 147_000_000,
            tau_days_e4: tau_2h_e4,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -100_000_000,
            strike_micro: 153_000_000,
            tau_days_e4: tau_2h_e4,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
    ];
    let (n_bf, eval_long_bf) =
        evaluate_series_legs(&long_bf, shares_e6, spot_micro, 0, &pool).unwrap();
    let res_long_bf = price_op_amm_dp(&eval_long_bf[..n_bf], spot_micro, &pool, true).unwrap();
    assert!(
        res_long_bf.pin_risk_micro > 0,
        "Pool-short ATM butterfly must pay pin-risk surcharge"
    );

    // Short 2h Butterfly (User -200 ATM Call +100 wings) => ATM Gamma is Pool-Long (0 ATM pin), only small wing pin
    let mut short_bf = long_bf;
    for l in &mut short_bf {
        l.qty_per_share_e6 = -l.qty_per_share_e6;
    }
    let (_, eval_short_bf) =
        evaluate_series_legs(&short_bf, shares_e6, spot_micro, 0, &pool).unwrap();
    let res_short_bf = price_op_amm_dp(&eval_short_bf[..n_bf], spot_micro, &pool, true).unwrap();
    assert!(res_long_bf.pin_risk_micro > res_short_bf.pin_risk_micro);

    // 5-min ATM Long Digital => rejected by 30-min DigitalCliffFreeze
    let dig_5m = StructuredLegDesc {
        market_id: 2,
        leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
        flags: LEG_FLAG_IS_ABOVE_DIG,
        base_spread_bps: 3,
        adv_sel_bps: 16,
        qty_per_share_e6: 100_000_000_000, // $100k payout
        strike_micro: 150_000_000,
        tau_days_e4: 34, // 5m ~ 0.00347 days => 34 * 1e-4 days (4.89 min < 30 min)
        ext_hedge_floor_bps: 4,
        survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
    };
    let eval_5m = evaluate_single_leg(&dig_5m, shares_e6, spot_micro, 0, &pool).unwrap();
    assert_eq!(
        price_op_amm_dp(&[eval_5m], spot_micro, &pool, true),
        Err(StructuredError::DigitalCliffFreeze)
    );

    // 45-min ATM Long Digital => accepted with non-zero cliff reserve surcharge
    let mut dig_45m = dig_5m;
    dig_45m.tau_days_e4 = 313; // 45m = 0.03125 days
    let eval_45m = evaluate_single_leg(&dig_45m, shares_e6, spot_micro, 0, &pool).unwrap();
    let res_45m = price_op_amm_dp(&[eval_45m], spot_micro, &pool, true).unwrap();
    assert!(res_45m.cliff_risk_micro > 0);

    // min(MakerRFQ, OP-AMM) routing + replay/expiry validation
    let op_spread = res_45m.final_spread_micro;
    assert_eq!(
        select_best_execution_spread(op_spread, Some(op_spread - 10_000)),
        (op_spread - 10_000, EXEC_SOURCE_MAKER_RFQ)
    );
    assert_eq!(
        select_best_execution_spread(op_spread, Some(op_spread + 10_000)),
        (op_spread, EXEC_SOURCE_OP_AMM)
    );
    assert_eq!(
        select_best_execution_spread(op_spread, None),
        (op_spread, EXEC_SOURCE_OP_AMM)
    );

    let series_pk = [7u8; 32];
    let taker_pk = [8u8; 32];
    let rfq_msg = StructuredRfqQuoteMsg {
        domain: *RFQ_DOMAIN_PREFIX,
        program_id: MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
        series_pubkey: series_pk,
        maker_pubkey: [9u8; 32],
        taker_pubkey: taker_pk,
        side: 0,
        _pad: [0; 7],
        shares: 1_000_000,
        quote_spread_micro: 50_000,
        expiry_ts_s: 2_000,
        nonce: 5,
    };
    assert_eq!(
        validate_rfq_quote_msg(
            &rfq_msg,
            &MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
            &series_pk,
            &taker_pk,
            0,
            1_000_000,
            1_999,
            4
        ),
        Ok(50_000)
    );
    assert_eq!(
        validate_rfq_quote_msg(
            &rfq_msg,
            &MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
            &series_pk,
            &taker_pk,
            0,
            1_000_000,
            2_001,
            4
        ),
        Err(StructuredError::RfqExpired)
    );
    assert_eq!(
        validate_rfq_quote_msg(
            &rfq_msg,
            &MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
            &series_pk,
            &taker_pk,
            0,
            1_000_000,
            1_999,
            5
        ),
        Err(StructuredError::RfqReplayNonce)
    );
}

#[test]
fn test_flagship_templates_lifecycles_breaker_autocall_and_t1e_recapture() {
    let spot_micro = 150_000_000u64;
    let pool = make_default_pool();

    // ------------------------------------------------------------------------
    // 1. mBASIS-SOL: 50/50 SOL/JitoSOL + 5% reserve + 16h crash breaker + 72h/10bps exit
    // ------------------------------------------------------------------------
    let mut mbasis = StructuredNoteSeries::zeroed();
    mbasis.discriminator = DISC_STRUCTURED_NOTE_SERIES;
    mbasis.series_id = 1;
    let (n_mb, legs_mb) =
        build_template_legs(TEMPLATE_MBASIS_SOL, spot_micro, 1, 0, 0, 0, 0, 90, 10_000).unwrap();
    mbasis.leg_count = n_mb;
    mbasis.legs = legs_mb;
    configure_series_for_template(
        &mut mbasis,
        TEMPLATE_MBASIS_SOL,
        1_700_000_000,
        0,
        0,
        0,
        0,
        0,
        0,
    )
    .unwrap();

    let mut receipt_mb = NoteReceiptAccount::zeroed();
    receipt_mb.discriminator = DISC_NOTE_RECEIPT_ACCOUNT;
    let principal = 150_000_000_000u64; // $150,000
    let shares = 150_000_000_000u64; // 150,000 shares @ $1.00
    record_mint_accounting(
        &mut mbasis,
        &mut receipt_mb,
        shares,
        principal,
        120_000_000,
        40_000_000,
        EXEC_SOURCE_OP_AMM,
        1_700_000_000,
    )
    .unwrap();
    assert_eq!(mbasis.reserve_buffer_usdc_micro, 7_500_000_000); // $7,500 (5.0%)

    // Notice queue vs instant exit check BEFORE crash
    request_exit_notice(&mbasis, &mut receipt_mb, 10_000_000_000, 1_700_000_100).unwrap();
    // Immediate instant exit pays 10 bps
    let instant_res = compute_and_apply_redemption(
        &mut mbasis,
        Some(&mut receipt_mb),
        10_000_000_000,
        true,
        1_700_000_200,
    )
    .unwrap();
    assert_eq!(instant_res.exit_fee_micro, 10_000_000); // 10 bps of $10,000 = $10

    // Re-queue notice and wait 72h -> 0 bps exit fee!
    request_exit_notice(&mbasis, &mut receipt_mb, 10_000_000_000, 1_700_000_300).unwrap();
    let notice_res = compute_and_apply_redemption(
        &mut mbasis,
        Some(&mut receipt_mb),
        10_000_000_000,
        false,
        1_700_000_300 + 72 * 3_600,
    )
    .unwrap();
    assert_eq!(notice_res.exit_fee_micro, 0);

    // Brutal crash: 2x 8h periods @ -200% APR funding + 2.5% JitoSOL depeg + 1.5% unwind
    let tripped_1 = step_mbasis_funding_check(
        &mut mbasis,
        -20_000, // -200% APR
        750,     // 7.5% JitoSOL staking APR
        250,     // 2.5% depeg
        150,     // 1.5% unwind slippage
        1_700_028_800,
    )
    .unwrap();
    assert!(!tripped_1);
    let tripped_2 =
        step_mbasis_funding_check(&mut mbasis, -20_000, 750, 250, 150, 1_700_057_600).unwrap();
    assert!(tripped_2);
    assert_eq!(mbasis.status, SERIES_STATUS_BREAKER_UNWOUND);
    assert!(mbasis.reserve_buffer_usdc_micro > 0);
    assert!(mbasis.nav_per_share_micro > 950_000); // > 95% NAV, $0 bad debt!

    // ------------------------------------------------------------------------
    // 2. SOL Autocallable: Q1=$170 -> Q2=$90 exact $107.5k + 1,800s anomaly deferral cap
    // ------------------------------------------------------------------------
    let mut ac = StructuredNoteSeries::zeroed();
    ac.discriminator = DISC_STRUCTURED_NOTE_SERIES;
    ac.series_id = 2;
    let t0 = 1_700_000_000i64;
    let t_exp = t0 + 90 * 86_400;
    let (n_ac, legs_ac) = build_template_legs(
        TEMPLATE_SOL_AUTOCALLABLE,
        spot_micro,
        1,
        2,
        160_000_000, // K_AC = $160
        115_000_000, // K_KI = $115
        750,         // 7.5% coupon per obs
        90,
        7_500,
    )
    .unwrap();
    ac.leg_count = n_ac;
    ac.legs = legs_ac;
    configure_series_for_template(
        &mut ac,
        TEMPLATE_SOL_AUTOCALLABLE,
        t0,
        t_exp,
        14 * 86_400,
        160_000_000,
        115_000_000,
        750,
        2,
    )
    .unwrap();

    // Anomaly deferral griefing: 5.1% spike at Q1 defers up to 1,800s, then settles via 300s EMA!
    let t_q1 = ac.next_obs_ts_s;
    let s1 =
        observe_autocall_step(&mut ac, 170_000_000, 170_000_000, spot_micro, true, t_q1).unwrap();
    assert_eq!(s1, 1); // Still active (deferred)
    let s2 = observe_autocall_step(
        &mut ac,
        170_000_000,
        170_000_000,
        spot_micro,
        true,
        t_q1 + 1_799,
    )
    .unwrap();
    assert_eq!(s2, 1); // Still < 1,800s
    let s3 = observe_autocall_step(
        &mut ac,
        170_000_000,
        170_000_000,
        spot_micro,
        true,
        t_q1 + 1_800,
    )
    .unwrap();
    assert_eq!(s3, SERIES_STATUS_AUTOCALLED_EARLY);
    assert_eq!(ac.settled_payout_per_share_micro, 1_075_000); // Exact $1.075/share ($107.5k on $100k)!
    assert_ne!(ac.legs[1].flags & LEG_FLAG_EXTINGUISHED, 0);
    assert_ne!(ac.legs[4].flags & LEG_FLAG_EXTINGUISHED, 0);
    assert_eq!(ac.legs[1].survival_weight_bps, 0);

    // ------------------------------------------------------------------------
    // 3. SOL Covered Call + [T1-E] Alice -> Bob SPL transfer discount recapture
    // ------------------------------------------------------------------------
    let mut cc = StructuredNoteSeries::zeroed();
    cc.discriminator = DISC_STRUCTURED_NOTE_SERIES;
    cc.series_id = 3;
    let (n_cc, legs_cc) = build_template_legs(
        TEMPLATE_SOL_COVERED_CALL,
        spot_micro,
        0,
        2,
        170_000_000,
        0,
        0,
        30,
        10_000,
    )
    .unwrap();
    cc.leg_count = n_cc;
    cc.legs = legs_cc;
    configure_series_for_template(
        &mut cc,
        TEMPLATE_SOL_COVERED_CALL,
        t0,
        t0 + 30 * 86_400,
        7 * 86_400,
        170_000_000,
        0,
        0,
        1,
    )
    .unwrap();

    let (n_eval, eval_cc) = evaluate_series_legs(
        &cc.legs[..cc.leg_count as usize],
        150_000_000_000,
        spot_micro,
        0,
        &pool,
    )
    .unwrap();
    let op_cc = price_op_amm_dp(&eval_cc[..n_eval], spot_micro, &pool, true).unwrap();
    let mut pool_mut = pool;
    apply_op_amm_fill(&mut pool_mut, &op_cc, spot_micro, t0);
    assert_eq!(
        pool_mut.total_user_discount_micro,
        op_cc.discount_saved_micro
    );

    let mut alice_receipt = NoteReceiptAccount::zeroed();
    alice_receipt.discriminator = DISC_NOTE_RECEIPT_ACCOUNT;
    record_mint_accounting(
        &mut cc,
        &mut alice_receipt,
        150_000_000_000,
        150_000_000_000,
        op_cc.final_spread_micro,
        op_cc.discount_saved_micro,
        EXEC_SOURCE_OP_AMM,
        t0,
    )
    .unwrap();

    // Alice transfers Classic SPL receipt tokens to Bob at t0 + 1s; Bob tries to redeem immediately
    // WITHOUT an Alice NoteReceiptAccount (`None`) -> series-level recapture STILL applies!
    let bob_redeem =
        compute_and_apply_redemption(&mut cc, None, 150_000_000_000, false, t0 + 1).unwrap();
    assert_eq!(
        bob_redeem.discount_recaptured_micro,
        op_cc.discount_saved_micro
    );
    assert!(bob_redeem.exit_fee_micro > 0);
    assert!(bob_redeem.net_payout_micro < bob_redeem.gross_payout_micro);

    // Covered call maturity test: S_T = $190 > K = $170 => capped at $170 / $150
    cc.total_shares_minted = 150_000_000_000;
    let status_end = observe_autocall_step(
        &mut cc,
        190_000_000,
        190_000_000,
        spot_micro,
        false,
        t0 + 30 * 86_400,
    )
    .unwrap();
    assert_eq!(status_end, SERIES_STATUS_SETTLED);
    assert_eq!(cc.settled_payout_per_share_micro, 1_133_333); // 170 / 150 * 1e6
}

#[test]
fn test_fair_genesis_clearing_skew_isolation_merkle_challenge_and_pol_skim() {
    // 1. NIST SHA-256 test vector ("abc")
    let abc_hash = sha256_slices(&[b"abc"]);
    assert_eq!(
        abc_hash,
        [
            0xba, 0x78, 0x16, 0xbf, 0x8f, 0x01, 0xcf, 0xea, 0x41, 0x41, 0x40, 0xde, 0x5d, 0xae,
            0x22, 0x23, 0xb0, 0x03, 0x61, 0xa3, 0x96, 0x17, 0x7a, 0x9c, 0xb4, 0x10, 0xff, 0x61,
            0xf2, 0x00, 0x15, 0xad
        ]
    );

    // 2. Setup 8,192 B FairGenesisAuction
    let mut auction = FairGenesisAuction::zeroed();
    auction.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auction.auction_id = 77;
    auction.total_supply_lots = 1_000_000;
    auction.anchor_floor_price_micro = 20_000; // $0.02
    auction.organic_quorum_micro = 22_000_000_000; // $22,000
    auction.start_slot = 1_000;
    auction.w_min_slot = 1_150;
    auction.w_max_slot = 1_270;
    auction.min_slot_delay = 10;
    auction.tee_bond_micro = 10_000_000_000; // $10,000 TEE bond
    auction.p2_fee_bps = 50;
    auction.skim_tier1_bps = 2_000;
    auction.skim_tier2_bps = 6_500;
    auction.phase = GENESIS_PHASE_P1_OPEN;
    init_bucket_tick_grid(&mut auction.bucket_tick_prices_micro, 20_000, 250);

    // 3. Quadratic cancel penalty (50..500 bps) & cutoff >= w_min_slot
    assert_eq!(compute_cancel_penalty_bps(1_000, 1_000, 1_150).unwrap(), 50);
    let mid_pen = compute_cancel_penalty_bps(1_075, 1_000, 1_150).unwrap();
    assert!((160..=165).contains(&mid_pen)); // 50 + 450 * 0.25 = 162.5
    assert_eq!(
        compute_cancel_penalty_bps(1_150, 1_000, 1_150),
        Err(StructuredError::CancelWindowClosed)
    );

    let mut cancel_receipt = GenesisBidReceipt::zeroed();
    cancel_receipt.discriminator = DISC_GENESIS_BID_RECEIPT;
    cancel_receipt.escrow_usdc_micro = 10_000_000_000;
    cancel_receipt.status = BID_STATUS_COMMITTED;
    auction.total_escrowed_usdc_micro = 10_000_000_000;
    let (ref_usdc, pen_usdc) =
        apply_cancel_genesis_bid(&mut auction, &mut cancel_receipt, 1_149).unwrap();
    assert_eq!(cancel_receipt.status, BID_STATUS_CANCELLED);
    assert_eq!(ref_usdc + pen_usdc, 10_000_000_000);
    assert!(pen_usdc >= 490_000_000); // ~500 bps at slot 1149

    // 4. Organic quorum auto-extend when stealth-starved (< $22k)
    assert_eq!(find_bucket_idx(&auction.bucket_tick_prices_micro, 19_999), None);
    let b_low = find_bucket_idx(&auction.bucket_tick_prices_micro, 30_000).unwrap();
    auction.price_histogram_usdc[b_low as usize] = 12_000_000_000; // $12k < $22k
    let stealth_summary = evaluate_p1_quorum_and_supply(&mut auction, 1_200).unwrap();
    assert_eq!(auction.p1_quorum_met, 0);
    assert_eq!(auction.p1_supply_lots, 0);
    assert_eq!(auction.p2_supply_lots, 1_000_000);
    assert!(stealth_summary.total_raised_usdc_micro < auction.organic_quorum_micro);

    // 5. Over-bid + quorum met => <= 45% elastic pull-forward + P1 -> P2 rollover
    auction.phase = GENESIS_PHASE_P1_OPEN;
    auction.price_histogram_usdc = [0; GENESIS_HISTOGRAM_BUCKETS];
    let b_whale = find_bucket_idx(&auction.bucket_tick_prices_micro, 400_000).unwrap(); // $0.40
    let b_retail = find_bucket_idx(&auction.bucket_tick_prices_micro, 90_000).unwrap(); // $0.09
    auction.price_histogram_usdc[b_whale as usize] = 120_000_000_000; // $120k whale
    auction.price_histogram_usdc[b_retail as usize] = 40_000_000_000; // $40k retail
    let p1_ok = evaluate_p1_quorum_and_supply(&mut auction, 1_200).unwrap();
    assert_eq!(auction.p1_quorum_met, 1);
    assert!(auction.p1_supply_lots <= 450_000); // <= 45% ceiling
    assert_eq!(auction.p1_supply_lots + auction.p2_supply_lots, 1_000_000);
    assert!(p1_ok.clearing_price_micro >= 90_000);

    // Slice clearing + P1 -> P2 rollover
    let bids = [
        ClearBidInput {
            bid_seq: 1,
            escrow_usdc_micro: 120_000_000_000,
            max_price_micro: 400_000,
        },
        ClearBidInput {
            bid_seq: 2,
            escrow_usdc_micro: 40_000_000_000,
            max_price_micro: 90_000,
        },
    ];
    let mut fills = [ClearBidFill::default(); 2];
    let slice_res = solve_uniform_clearing_slice(
        &bids,
        auction.p1_supply_lots,
        auction.anchor_floor_price_micro,
        &mut fills,
    )
    .unwrap();
    assert!(slice_res.total_allocated_lots <= auction.p1_supply_lots);

    let mut retail_receipt = GenesisBidReceipt::zeroed();
    retail_receipt.discriminator = DISC_GENESIS_BID_RECEIPT;
    retail_receipt.bid_seq = 2;
    retail_receipt.status = BID_STATUS_COMMITTED;
    retail_receipt.escrow_usdc_micro = 40_000_000_000;
    let retail_refund = rollover_unspent_p1_to_p2(
        &mut auction,
        &mut retail_receipt,
        fills[1].allocated_lots,
        fills[1].spent_usdc_micro,
        slice_res.clearing_price_micro,
    );
    assert_eq!(retail_refund, 0);
    assert_eq!(
        retail_receipt.phase_filled,
        if fills[1].allocated_lots > 0 {
            BID_PHASE_1
        } else {
            BID_PHASE_ROLLED_P2
        }
    );

    // 6. Anti-bundle min_slot_delay & commit preimage verification
    let auction_pk = [3u8; 32];
    let bidder_pk = [4u8; 32];
    let salt = [5u8; 32];
    let commit = compute_bid_commit_hash(&auction_pk, &bidder_pk, 0, 100_000, 5_000_000_000, &salt);
    let mut r0 = GenesisBidReceipt::zeroed();
    r0.discriminator = DISC_GENESIS_BID_RECEIPT;
    r0.bidder = bidder_pk;
    r0.bid_commit = commit;
    r0.escrow_usdc_micro = 5_000_000_000;
    r0.commit_slot = 1_050;
    r0.bid_seq = 0;
    r0.bucket_idx = 10;
    r0.status = BID_STATUS_COMMITTED;

    assert_eq!(
        verify_reveal_preimage_and_delay(&auction, &r0, 1_059, &auction_pk, 100_000, &salt),
        Err(StructuredError::SlotDelayNotElapsed)
    );
    verify_reveal_preimage_and_delay(&auction, &r0, 1_060, &auction_pk, 100_000, &salt).unwrap();
    assert_eq!(
        verify_reveal_preimage_and_delay(&auction, &r0, 1_060, &auction_pk, 99_999, &salt),
        Err(StructuredError::InvalidCommitPreimage)
    );

    // 7. Sum-Tree Augmented Merkle Omission Challenge (2 leaves: TEE omits leaf 0's escrow = 0!)
    let mut r1 = r0;
    r1.bidder = [6u8; 32];
    r1.bid_seq = 1;
    r1.escrow_usdc_micro = 7_000_000_000;
    let fake_leaf0 = sum_tree_leaf_hash(&[0u8; 32], 0, 10, 0, &[0u8; 32]); // TEE omitted leaf 0!
    let leaf1 = sum_tree_leaf_hash(&r1.bidder, 1, 10, 7_000_000_000, &r1.bid_commit);
    let fake_root = sum_tree_node_hash(&fake_leaf0, 1, 0, &leaf1, 1, 7_000_000_000);

    auction.phase = GENESIS_PHASE_P1_CHALLENGE;
    auction.sum_tree_root = fake_root;
    auction.root_bid_count = 2;
    auction.root_total_escrow_micro = 7_000_000_000;
    auction.bid_count = 2;
    auction.total_escrowed_usdc_micro = 12_000_000_000;
    auction.challenge_end_slot = 1_250;

    let sib = [SumTreeSibling {
        hash: leaf1,
        count: 1,
        _pad: 0,
        sum_usdc_micro: 7_000_000_000,
    }];
    assert!(verify_sum_tree_inclusion(
        &fake_root,
        2,
        7_000_000_000,
        &[0u8; 32],
        0,
        10,
        0,
        &[0u8; 32],
        &sib,
        0
    ));
    let chal = evaluate_tee_omission_challenge(
        &mut auction,
        &auction_pk,
        &r0,
        1_220,
        1,
        &[0u8; 32],
        0,
        10,
        0,
        &[0u8; 32],
        None,
        &sib,
        0,
    )
    .unwrap();
    assert_eq!(chal.slashed_bond_micro, 10_000_000_000);
    assert_eq!(chal.challenger_bounty_micro, 5_000_000_000);
    assert_eq!(chal.pol_addition_micro, 5_000_000_000);
    assert_eq!(auction.phase, GENESIS_PHASE_TEE_FALLBACK_REVEAL);
    assert_eq!(auction.p1_supply_lots, 0);
    assert_eq!(auction.p2_supply_lots, auction.auctionable_supply_lots());

    // 7b. Real mis-bucketing verification (mode == 2): TEE places r0 ($0.10) into bucket 0 ($0.02)!
    let true_bucket = find_bucket_idx(&auction.bucket_tick_prices_micro, 100_000).unwrap();
    assert!(true_bucket > 0);
    let mut mis_auc = FairGenesisAuction::zeroed();
    mis_auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    mis_auc.total_supply_lots = 1_000_000;
    mis_auc.anchor_floor_price_micro = 20_000;
    mis_auc.tee_bond_micro = 4_000_000_000;
    mis_auc.challenge_end_slot = 1_250;
    mis_auc.bid_count = 1;
    mis_auc.root_bid_count = 1;
    mis_auc.total_escrowed_usdc_micro = r0.escrow_usdc_micro;
    mis_auc.root_total_escrow_micro = r0.escrow_usdc_micro;
    mis_auc.phase = GENESIS_PHASE_P1_CHALLENGE;
    init_bucket_tick_grid(&mut mis_auc.bucket_tick_prices_micro, 20_000, 250);
    // Honest bucket -> mode == 2 MUST fail InvalidMerkleChallenge
    mis_auc.sum_tree_root = sum_tree_leaf_hash(
        &r0.bidder,
        0,
        true_bucket,
        r0.escrow_usdc_micro,
        &r0.bid_commit,
    );
    assert_eq!(
        evaluate_tee_omission_challenge(
            &mut mis_auc,
            &auction_pk,
            &r0,
            1_220,
            2,
            &r0.bidder,
            0,
            true_bucket,
            r0.escrow_usdc_micro,
            &r0.bid_commit,
            Some((100_000, &salt)),
            &[],
            0,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    // Mis-bucketed into bucket 0 -> mode == 2 SLASHES TEE!
    mis_auc.sum_tree_root = sum_tree_leaf_hash(&r0.bidder, 0, 0, r0.escrow_usdc_micro, &r0.bid_commit);
    let mis_out = evaluate_tee_omission_challenge(
        &mut mis_auc,
        &auction_pk,
        &r0,
        1_220,
        2,
        &r0.bidder,
        0,
        0,
        r0.escrow_usdc_micro,
        &r0.bid_commit,
        Some((100_000, &salt)),
        &[],
        0,
    )
    .unwrap();
    assert_eq!(mis_out.challenger_bounty_micro, 2_000_000_000);
    assert_eq!(mis_auc.phase, GENESIS_PHASE_TEE_FALLBACK_REVEAL);

    // 8. Progressive profit-only skim (20% in [1x..1.5x], 65% > 1.5x, 0% on losses) & POL early sell
    assert_eq!(compute_profit_only_skim_micro(800, 1_000, 2_000, 6_500), 0); // Stop-loss: 0% skim
    assert_eq!(
        compute_profit_only_skim_micro(1_500, 1_000, 2_000, 6_500),
        100
    ); // 20% of 500 = 100
       // Gross 2,500 on 1,000 cost: 20% of 500 (=100) + 65% of 1,000 (=650) = 750 skim
    assert_eq!(
        compute_profit_only_skim_micro(2_500, 1_000, 2_000, 6_500),
        750
    );

    auction.pol_usdc_micro = 100_000_000_000; // $100k POL
    auction.pol_token_lots = 500_000; // $0.20 implied POL spot
    let mut exit_bid = GenesisBidReceipt::zeroed();
    exit_bid.discriminator = DISC_GENESIS_BID_RECEIPT;
    exit_bid.allocated_lots = 10_000;
    exit_bid.entry_price_micro = 90_000; // $0.09 entry vs ~$0.20 POL spot (>2x profit!)
    let sell = execute_pol_early_sell(&mut auction, &mut exit_bid, 10_000).unwrap();
    assert_eq!(exit_bid.status, BID_STATUS_EARLY_EXITED_POL);
    assert!(sell.profit_skim_usdc_micro > 0);
    assert_eq!(
        sell.net_payout_usdc_micro + sell.profit_skim_usdc_micro,
        sell.gross_usdc_micro
    );

    // 9. Clean abort when total cleared < organic quorum (rejects early < p2_end_slot, SETTLED;
    //    allows multi-batch refunds across GENESIS_PHASE_ABORTED while blocking double-refunds)
    auction.total_cleared_usdc_micro = 5_000_000_000;
    auction.p2_end_slot = 1_670;
    let mut abort_bid = r0;
    let mut abort_bid_2 = r1;
    assert_eq!(
        abort_if_quorum_unmet(&mut auction, &mut abort_bid, 1_669),
        Err(StructuredError::InvalidGenesisPhase)
    );
    auction.phase = GENESIS_PHASE_SETTLED;
    assert_eq!(
        abort_if_quorum_unmet(&mut auction, &mut abort_bid, 1_670),
        Err(StructuredError::InvalidGenesisPhase)
    );
    auction.phase = GENESIS_PHASE_TEE_FALLBACK_REVEAL;
    let refund = abort_if_quorum_unmet(&mut auction, &mut abort_bid, 1_670).unwrap();
    assert_eq!(refund, 5_000_000_000);
    assert_eq!(auction.phase, GENESIS_PHASE_ABORTED);
    assert_eq!(abort_bid.status, BID_STATUS_REFUNDED);
    // Same receipt cannot be double-refunded
    assert_eq!(
        abort_if_quorum_unmet(&mut auction, &mut abort_bid, 1_670),
        Err(StructuredError::InvalidGenesisPhase)
    );
    // Second un-refunded receipt CAN be refunded in subsequent batch when phase == GENESIS_PHASE_ABORTED
    let refund_2 = abort_if_quorum_unmet(&mut auction, &mut abort_bid_2, 1_670).unwrap();
    assert_eq!(refund_2, 7_000_000_000);
    assert_eq!(abort_bid_2.status, BID_STATUS_REFUNDED);
    assert_eq!(
        abort_if_quorum_unmet(&mut auction, &mut abort_bid_2, 1_670),
        Err(StructuredError::InvalidGenesisPhase)
    );
}

#[test]
fn test_stage2_it2_core_regressions_mbasis_8h_backing_and_6leg_opamm() {
    // 1. mBASIS-SOL 8h cooldown + unbacked reserve rejection
    let mut mb = StructuredNoteSeries::zeroed();
    mb.discriminator = DISC_STRUCTURED_NOTE_SERIES;
    mb.series_id = 55;
    let spot = 150_000_000u64;
    let (n, legs) =
        build_template_legs(TEMPLATE_MBASIS_SOL, spot, 1, 2, 0, 0, 0, 30, 10_000).unwrap();
    mb.leg_count = n;
    mb.legs = legs;
    configure_series_for_template(
        &mut mb,
        TEMPLATE_MBASIS_SOL,
        1_700_000_000,
        0,
        0,
        0,
        0,
        0,
        0,
    )
    .unwrap();
    let mut rec = NoteReceiptAccount::zeroed();
    rec.discriminator = DISC_NOTE_RECEIPT_ACCOUNT;
    record_mint_accounting(
        &mut mb,
        &mut rec,
        100_000_000_000,
        100_000_000_000,
        50_000_000,
        10_000_000,
        EXEC_SOURCE_OP_AMM,
        1_700_000_000,
    )
    .unwrap();

    // < 8h rejected with ObservationNotDue
    assert_eq!(
        step_mbasis_funding_check(&mut mb, 2_000, 750, 250, 150, 1_700_028_799),
        Err(StructuredError::ObservationNotDue)
    );
    // Positive carry exceeding vault cash rejected with InsufficientPolLiquidity
    let cur_res = mb.reserve_buffer_usdc_micro;
    assert_eq!(
        step_mbasis_funding_check_backed(
            &mut mb,
            5_000,
            750,
            250,
            150,
            1_700_028_800,
            Some(cur_res), // no surplus for new carry!
            None,
        ),
        Err(StructuredError::InsufficientPolLiquidity)
    );
    // Backed positive carry succeeds
    let pre_res = mb.reserve_buffer_usdc_micro;
    assert!(!step_mbasis_funding_check_backed(
        &mut mb,
        5_000,
        750,
        250,
        150,
        1_700_028_800,
        Some(pre_res + 1_000_000_000),
        Some(101_000_000_000),
    )
    .unwrap());
    assert!(mb.reserve_buffer_usdc_micro > pre_res);

    // 2. 6-leg OP-AMM DP pricing (6 distinct strikes/tenors) invariants
    let pool = make_default_pool();
    let custom_legs = [
        StructuredLegDesc {
            market_id: 0,
            leg_kind: LEG_KIND_FIXED_YIELD,
            flags: 0,
            base_spread_bps: 2,
            adv_sel_bps: 2,
            qty_per_share_e6: 1_000_000,
            strike_micro: 0,
            tau_days_e4: 900_000,
            ext_hedge_floor_bps: 1,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: LEG_FLAG_IS_PUT,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -6_666,
            strike_micro: 120_000_000,
            tau_days_e4: 300_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 6_666,
            strike_micro: 155_000_000,
            tau_days_e4: 450_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_OPTION,
            flags: 0,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: -4_000,
            strike_micro: 175_000_000,
            tau_days_e4: 600_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: 8_000,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
            flags: LEG_FLAG_IS_ABOVE_DIG,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 75_000,
            strike_micro: 160_000_000,
            tau_days_e4: 750_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: DEFAULT_SURVIVAL_WEIGHT_BPS,
        },
        StructuredLegDesc {
            market_id: 2,
            leg_kind: LEG_KIND_DIGITAL_SIMPLEX,
            flags: LEG_FLAG_IS_ABOVE_DIG,
            base_spread_bps: 3,
            adv_sel_bps: 16,
            qty_per_share_e6: 75_000,
            strike_micro: 185_000_000,
            tau_days_e4: 900_000,
            ext_hedge_floor_bps: 4,
            survival_weight_bps: 7_500,
        },
    ];
    let (ne, eval6) = evaluate_series_legs(&custom_legs, 50_000_000_000, spot, 0, &pool).unwrap();
    assert_eq!(ne, 6);
    let q6 = price_op_amm_dp(&eval6[..ne], spot, &pool, true).unwrap();
    assert_eq!(q6.dp_state_count, 64);
    assert!(q6.final_spread_micro >= q6.raw_spread_micro);
    assert!(q6.final_spread_micro <= q6.leg_by_leg_spread_micro);
}

#[test]
fn test_stage2_it4_mbasis_partial_redemption_reserve_and_custody_locked_abort_refund() {
    // 1. mBASIS-SOL multi-depositor partial redemption scales reserve_buffer proportionally
    let mut mb = StructuredNoteSeries::zeroed();
    mb.discriminator = DISC_STRUCTURED_NOTE_SERIES;
    mb.series_id = 901;
    let spot = 150_000_000u64;
    let (n, legs) =
        build_template_legs(TEMPLATE_MBASIS_SOL, spot, 1, 2, 0, 0, 0, 90, 10_000).unwrap();
    mb.leg_count = n;
    mb.legs = legs;
    configure_series_for_template(
        &mut mb,
        TEMPLATE_MBASIS_SOL,
        1_700_000_000,
        0,
        0,
        0,
        0,
        0,
        0,
    )
    .unwrap();

    let mut alice_rec = NoteReceiptAccount::zeroed();
    alice_rec.discriminator = DISC_NOTE_RECEIPT_ACCOUNT;
    let mut bob_rec = NoteReceiptAccount::zeroed();
    bob_rec.discriminator = DISC_NOTE_RECEIPT_ACCOUNT;

    record_mint_accounting(
        &mut mb,
        &mut alice_rec,
        5_000_000_000,
        5_000_000_000,
        4_000_000,
        1_000_000,
        EXEC_SOURCE_OP_AMM,
        1_700_000_000,
    )
    .unwrap();
    record_mint_accounting(
        &mut mb,
        &mut bob_rec,
        5_000_000_000,
        5_000_000_000,
        4_582_987,
        1_000_000,
        EXEC_SOURCE_OP_AMM,
        1_700_000_000,
    )
    .unwrap();
    assert_eq!(mb.total_shares_minted, 10_000_000_000);
    assert_eq!(mb.total_principal_usdc_micro, 10_000_000_000);
    assert_eq!(mb.reserve_buffer_usdc_micro, 500_000_000);

    // Alice redeems 50% (5B shares, instant exit)
    let alice_out = compute_and_apply_redemption(
        &mut mb,
        Some(&mut alice_rec),
        5_000_000_000,
        true,
        1_700_000_100,
    )
    .unwrap();
    assert_eq!(alice_out.net_payout_micro, 4_995_000_000);
    assert_eq!(mb.total_shares_minted, 5_000_000_000);
    assert_eq!(mb.total_principal_usdc_micro, 5_000_000_000);
    assert_eq!(mb.reserve_buffer_usdc_micro, 250_000_000);

    // Zero-carry 8h funding check MUST keep NAV at exact $1.00 (no phantom +5% inflation!)
    assert!(!step_mbasis_funding_check_backed(
        &mut mb,
        -375, // blended_apr = 750/2 - 375 = 0
        750,
        250,
        150,
        1_700_028_800,
        Some(250_000_000),
        Some(5_000_000_000),
    )
    .unwrap());
    assert_eq!(mb.nav_per_share_micro, PAR_NAV_MICRO);

    // Positive-carry 8h check succeeds with backed carry in vault
    assert!(!step_mbasis_funding_check_backed(
        &mut mb,
        1_000,
        750,
        250,
        150,
        1_700_057_600,
        Some(260_000_000),
        Some(5_010_000_000),
    )
    .unwrap());
    assert!(mb.reserve_buffer_usdc_micro > 250_000_000);
    assert!(mb.nav_per_share_micro > PAR_NAV_MICRO);

    // Negative-carry 8h check reduces reserve buffer & NAV cleanly
    let pre_neg_res = mb.reserve_buffer_usdc_micro;
    assert!(!step_mbasis_funding_check_backed(
        &mut mb,
        -1_000,
        750,
        250,
        150,
        1_700_086_400,
        None,
        None,
    )
    .unwrap());
    assert!(mb.reserve_buffer_usdc_micro < pre_neg_res);

    // Bob redeems remaining 100% -> reserve_buffer_usdc_micro drops to 0
    let bob_out = compute_and_apply_redemption(
        &mut mb,
        Some(&mut bob_rec),
        5_000_000_000,
        true,
        1_700_086_500,
    )
    .unwrap();
    assert!(bob_out.net_payout_micro > 4_990_000_000);
    assert_eq!(mb.total_shares_minted, 0);
    assert_eq!(mb.total_principal_usdc_micro, 0);
    assert_eq!(mb.reserve_buffer_usdc_micro, 0);

    // 2. Fair-Genesis abort refunds spent USDC of BID_STATUS_CUSTODY_LOCKED receipts across P1 & P2
    let mut auc = FairGenesisAuction::zeroed();
    auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc.auction_id = 902;
    auc.organic_quorum_micro = 50_000_000_000;
    auc.p2_end_slot = 1_670;
    auc.phase = GENESIS_PHASE_TEE_FALLBACK_REVEAL;
    auc.allocated_supply_lots = 300_000;
    auc.p1_cleared_lots = 100_000;
    auc.total_cleared_usdc_micro = 20_000_000_000;

    // P1 partially-cleared receipt: 100k lots @ $0.10 = $10k spent + $5k unspent escrow
    let mut r_p1 = GenesisBidReceipt::zeroed();
    r_p1.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_p1.bid_seq = 0;
    r_p1.status = BID_STATUS_CUSTODY_LOCKED;
    r_p1.phase_filled = BID_PHASE_1;
    r_p1.allocated_lots = 100_000;
    r_p1.entry_price_micro = 100_000;
    r_p1.escrow_usdc_micro = 5_000_000_000;

    // P2 cleared receipt: 200k lots @ $0.05 = $10k spent, $0 unspent escrow
    let mut r_p2 = GenesisBidReceipt::zeroed();
    r_p2.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_p2.bid_seq = 1;
    r_p2.status = BID_STATUS_CUSTODY_LOCKED;
    r_p2.phase_filled = BID_PHASE_2;
    r_p2.allocated_lots = 200_000;
    r_p2.entry_price_micro = 50_000;
    r_p2.escrow_usdc_micro = 0;

    // Unrevealed committed receipt: $5k escrow
    let mut r_unrev = GenesisBidReceipt::zeroed();
    r_unrev.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_unrev.bid_seq = 2;
    r_unrev.status = BID_STATUS_COMMITTED;
    r_unrev.escrow_usdc_micro = 5_000_000_000;

    assert_eq!(
        abort_if_quorum_unmet(&mut auc, &mut r_p1, 1_670).unwrap(),
        15_000_000_000
    );
    assert_eq!(auc.phase, GENESIS_PHASE_ABORTED);
    assert_eq!(auc.allocated_supply_lots, 200_000);
    assert_eq!(auc.p1_cleared_lots, 0);
    assert_eq!(auc.total_cleared_usdc_micro, 10_000_000_000);
    assert_eq!(r_p1.status, BID_STATUS_REFUNDED);
    assert_eq!(r_p1.allocated_lots, 0);

    assert_eq!(
        abort_if_quorum_unmet(&mut auc, &mut r_p2, 1_670).unwrap(),
        10_000_000_000
    );
    assert_eq!(auc.allocated_supply_lots, 0);
    assert_eq!(auc.total_cleared_usdc_micro, 0);
    assert_eq!(r_p2.status, BID_STATUS_REFUNDED);

    assert_eq!(
        refund_aborted_bid_receipt(&mut auc, &mut r_unrev).unwrap(),
        5_000_000_000
    );
    assert_eq!(r_unrev.status, BID_STATUS_REFUNDED);

    // Already-claimed / early-exited / double-refunded receipts MUST be rejected
    let mut r_claimed = GenesisBidReceipt::zeroed();
    r_claimed.status = BID_STATUS_CLAIMED;
    assert_eq!(
        refund_aborted_bid_receipt(&mut auc, &mut r_claimed),
        Err(StructuredError::InvalidGenesisPhase)
    );
    let mut r_exited = GenesisBidReceipt::zeroed();
    r_exited.status = BID_STATUS_EARLY_EXITED_POL;
    assert_eq!(
        refund_aborted_bid_receipt(&mut auc, &mut r_exited),
        Err(StructuredError::InvalidGenesisPhase)
    );
    assert_eq!(
        refund_aborted_bid_receipt(&mut auc, &mut r_p2),
        Err(StructuredError::InvalidGenesisPhase)
    );
}

#[test]
fn test_stage2_it5_p1_partial_fill_direct_refund_and_full_rollover() {
    let mut auc = FairGenesisAuction::zeroed();
    auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc.auction_id = 999;
    auc.organic_quorum_micro = 50_000_000_000;
    auc.p2_end_slot = 1_670;
    auc.phase = GENESIS_PHASE_P1_CHALLENGE;

    // 1. Partial fill (`filled_lots > 0`, `unspent > 0`):
    //    Immediately refunds unspent remainder, zeroes escrow, sets CUSTODY_LOCKED + BID_PHASE_1,
    //    and does NOT pollute `p2_epoch_demand_usdc`.
    let mut partial = GenesisBidReceipt::zeroed();
    partial.discriminator = DISC_GENESIS_BID_RECEIPT;
    partial.bid_seq = 0;
    partial.status = BID_STATUS_COMMITTED;
    partial.escrow_usdc_micro = 15_000_000_000; // $15,000

    let filled_lots = 999_900u64;
    let entry_px = 10_000u64; // $0.01
    let spent = 9_999_000_000u64; // $9,999
    let expected_unspent = 5_001_000_000u64; // $5,001

    let refund_now =
        rollover_unspent_p1_to_p2(&mut auc, &mut partial, filled_lots, spent, entry_px);
    assert_eq!(refund_now, expected_unspent);
    assert_eq!(partial.escrow_usdc_micro, 0);
    assert_eq!(partial.refund_usdc_micro, expected_unspent);
    assert_eq!(partial.status, BID_STATUS_CUSTODY_LOCKED);
    assert_eq!(partial.phase_filled, BID_PHASE_1);
    assert_eq!(partial.allocated_lots, filled_lots);
    assert_eq!(partial.entry_price_micro, entry_px);
    assert_eq!(auc.p1_cleared_lots, filled_lots);
    assert_eq!(auc.allocated_supply_lots, filled_lots);
    assert_eq!(auc.total_cleared_usdc_micro, spent);
    assert_eq!(auc.p2_epoch_demand_usdc, [0u64; GENESIS_P2_EPOCHS]);

    // 2. Full rollover (`filled_lots == 0`):
    //    Preserves `escrow_usdc_micro == original`, keeps `status == BID_STATUS_COMMITTED`,
    //    marks `BID_PHASE_ROLLED_P2`, adds `unspent / 20` per epoch, and returns `0` refund_now.
    let mut outbid = GenesisBidReceipt::zeroed();
    outbid.discriminator = DISC_GENESIS_BID_RECEIPT;
    outbid.bid_seq = 1;
    outbid.status = BID_STATUS_COMMITTED;
    outbid.escrow_usdc_micro = 5_000_000_000; // $5,000

    let rollover_refund = rollover_unspent_p1_to_p2(&mut auc, &mut outbid, 0, 0, entry_px);
    assert_eq!(rollover_refund, 0);
    assert_eq!(outbid.escrow_usdc_micro, 5_000_000_000);
    assert_eq!(outbid.refund_usdc_micro, 0);
    assert_eq!(outbid.status, BID_STATUS_COMMITTED);
    assert_eq!(outbid.phase_filled, BID_PHASE_ROLLED_P2);
    assert_eq!(outbid.allocated_lots, 0);
    assert_eq!(
        auc.p2_epoch_demand_usdc,
        [250_000_000u64; GENESIS_P2_EPOCHS]
    );

    // 3. Subsequent abort refunds ONLY the remaining spent USDC for the partial fill (no double refund)
    //    and full original escrow for the rolled-over bid.
    let abort_partial = abort_if_quorum_unmet(&mut auc, &mut partial, 1_670).unwrap();
    assert_eq!(abort_partial, spent);
    assert_eq!(partial.refund_usdc_micro, 15_000_000_000);
    assert_eq!(partial.status, BID_STATUS_REFUNDED);

    let abort_outbid = abort_if_quorum_unmet(&mut auc, &mut outbid, 1_670).unwrap();
    assert_eq!(abort_outbid, 5_000_000_000);
    assert_eq!(outbid.refund_usdc_micro, 5_000_000_000);
    assert_eq!(outbid.status, BID_STATUS_REFUNDED);
}

#[test]
fn test_stage2_it6_settled_unrevealed_refund_8c_boundary_and_claim_tee_bond() {
    // 1. refund_unrevealed_settled_bid_receipt + apply_cancel_genesis_bid post-SETTLED
    let mut auc = FairGenesisAuction::zeroed();
    auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc.auction_id = 1_006;
    auc.phase = GENESIS_PHASE_P2_CCA;
    auc.p2_end_slot = 1_670;
    auc.p2_reveal_end_slot = 1_770;
    auc.bid_count = 3;
    auc.revealed_count = 1;
    auc.total_escrowed_usdc_micro = 25_000_000_000;
    auc.pol_usdc_micro = 10_000_000_000;
    auc.tee_bond_micro = 10_000_000_000;

    assert_eq!(auc.effective_p2_reveal_end_slot(), 1_770);
    assert_eq!(auc.unrevealed_committed_count(), 2);

    let mut r_unrev_1 = GenesisBidReceipt::zeroed();
    r_unrev_1.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_unrev_1.bid_seq = 1;
    r_unrev_1.status = BID_STATUS_COMMITTED;
    r_unrev_1.escrow_usdc_micro = 15_000_000_000; // $15,000

    let mut r_unrev_2 = GenesisBidReceipt::zeroed();
    r_unrev_2.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_unrev_2.bid_seq = 2;
    r_unrev_2.status = BID_STATUS_COMMITTED;
    r_unrev_2.escrow_usdc_micro = 10_000_000_000; // $10,000

    // Must fail before GENESIS_PHASE_SETTLED
    assert_eq!(
        refund_unrevealed_settled_bid_receipt(&mut auc, &mut r_unrev_1),
        Err(StructuredError::InvalidGenesisPhase)
    );
    // claim_unslashed_tee_bond must fail before terminal phase
    assert_eq!(
        claim_unslashed_tee_bond(&mut auc),
        Err(StructuredError::InvalidGenesisPhase)
    );

    auc.phase = GENESIS_PHASE_SETTLED;

    // 90% refunded / 10% routed to POL / escrow zeroed / BID_STATUS_REFUNDED
    let (ref1, pen1) = refund_unrevealed_settled_bid_receipt(&mut auc, &mut r_unrev_1).unwrap();
    assert_eq!(ref1, 13_500_000_000);
    assert_eq!(pen1, 1_500_000_000);
    assert_eq!(r_unrev_1.escrow_usdc_micro, 0);
    assert_eq!(r_unrev_1.refund_usdc_micro, 13_500_000_000);
    assert_eq!(r_unrev_1.status, BID_STATUS_REFUNDED);
    assert_eq!(auc.pol_usdc_micro, 11_500_000_000);
    assert_eq!(auc.total_escrowed_usdc_micro, 10_000_000_000);
    assert_eq!(auc.cancelled_count, 1);
    assert_eq!(auc.unrevealed_committed_count(), 1);

    // Double-refund rejected
    assert_eq!(
        refund_unrevealed_settled_bid_receipt(&mut auc, &mut r_unrev_1),
        Err(StructuredError::InvalidGenesisPhase)
    );

    // apply_cancel_genesis_bid delegates cleanly when SETTLED
    let (ref2, pen2) = apply_cancel_genesis_bid(&mut auc, &mut r_unrev_2, 1_780).unwrap();
    assert_eq!(ref2, 9_000_000_000);
    assert_eq!(pen2, 1_000_000_000);
    assert_eq!(r_unrev_2.escrow_usdc_micro, 0);
    assert_eq!(r_unrev_2.status, BID_STATUS_REFUNDED);
    assert_eq!(auc.pol_usdc_micro, 12_500_000_000);
    assert_eq!(auc.unrevealed_committed_count(), 0);

    // 2. claim_unslashed_tee_bond lifecycle (SETTLED, double-claim, ABORTED, tee_slashed == 1)
    let bond = claim_unslashed_tee_bond(&mut auc).unwrap();
    assert_eq!(bond, 10_000_000_000);
    assert_eq!(auc.tee_bond_micro, 0);
    assert_eq!(
        claim_unslashed_tee_bond(&mut auc),
        Err(StructuredError::InsufficientShares)
    );

    let mut auc_ab = FairGenesisAuction::zeroed();
    auc_ab.phase = GENESIS_PHASE_ABORTED;
    auc_ab.tee_bond_micro = 4_000_000_000;
    assert_eq!(
        claim_unslashed_tee_bond(&mut auc_ab).unwrap(),
        4_000_000_000
    );
    assert_eq!(auc_ab.tee_bond_micro, 0);

    let mut auc_slashed = FairGenesisAuction::zeroed();
    auc_slashed.phase = GENESIS_PHASE_SETTLED;
    auc_slashed.tee_slashed = 1;
    auc_slashed.tee_bond_micro = 4_000_000_000;
    assert_eq!(
        claim_unslashed_tee_bond(&mut auc_slashed),
        Err(StructuredError::TeeAlreadySlashed)
    );

    // 3. evaluate_tee_omission_challenge: rejects P2_CCA, rejects slot >= challenge_end_slot,
    //    and mode == 1 does NOT falsely slash an honest P1-cleared CUSTODY_LOCKED receipt!
    let mut auc_c = FairGenesisAuction::zeroed();
    auc_c.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc_c.auction_id = 1_007;
    auc_c.tee_bond_micro = 5_000_000_000;
    auc_c.challenge_end_slot = 1_250;
    auc_c.bid_count = 1;
    auc_c.total_escrowed_usdc_micro = 15_000_000_000;
    auc_c.root_bid_count = 1;
    auc_c.root_total_escrow_micro = 15_000_000_000;

    let mut r_honest = GenesisBidReceipt::zeroed();
    r_honest.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_honest.bidder = [0x11u8; 32];
    r_honest.bid_seq = 0;
    r_honest.bid_commit = [0xAAu8; 32];
    r_honest.status = BID_STATUS_COMMITTED;
    r_honest.escrow_usdc_micro = 15_000_000_000;
    auc_c.sum_tree_root =
        sum_tree_leaf_hash(&r_honest.bidder, 0, 0, 15_000_000_000, &r_honest.bid_commit);

    // P1 partial clear sets escrow_usdc_micro = 0, refund = 5_001_000_000, lots * px = 9_999_000_000
    auc_c.phase = GENESIS_PHASE_P1_CHALLENGE;
    let _ = rollover_unspent_p1_to_p2(&mut auc_c, &mut r_honest, 999_900, 9_999_000_000, 10_000);
    assert_eq!(r_honest.status, BID_STATUS_CUSTODY_LOCKED);
    assert_eq!(r_honest.escrow_usdc_micro, 0);

    // Honest mode == 1 challenge MUST be rejected (no false slash)
    assert_eq!(
        evaluate_tee_omission_challenge(
            &mut auc_c,
            &[0x22u8; 32],
            &r_honest,
            1_249,
            1,
            &r_honest.bidder,
            0,
            0,
            15_000_000_000,
            &r_honest.bid_commit,
            None,
            &[],
            0,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    // Slot >= challenge_end_slot MUST fail ChallengeWindowExpired
    assert_eq!(
        evaluate_tee_omission_challenge(
            &mut auc_c,
            &[0x22u8; 32],
            &r_honest,
            1_250,
            0,
            &[0u8; 32],
            0,
            0,
            0,
            &[0u8; 32],
            None,
            &[],
            0,
        ),
        Err(StructuredError::ChallengeWindowExpired)
    );
    // GENESIS_PHASE_P2_CCA MUST fail InvalidGenesisPhase even if bid_count != root_bid_count
    auc_c.phase = GENESIS_PHASE_P2_CCA;
    auc_c.bid_count = 2;
    assert_eq!(
        evaluate_tee_omission_challenge(
            &mut auc_c,
            &[0x22u8; 32],
            &r_honest,
            1_250,
            0,
            &[0u8; 32],
            0,
            0,
            0,
            &[0u8; 32],
            None,
            &[],
            0,
        ),
        Err(StructuredError::InvalidGenesisPhase)
    );
    assert_eq!(auc_c.tee_slashed, 0);
    assert_eq!(auc_c.tee_bond_micro, 5_000_000_000);
}

#[test]
fn test_stage2b_round2_audit_core_regressions() {
    // ABI & payload size locks
    assert_eq!(core::mem::size_of::<FairGenesisAuction>(), 8_192);
    assert_eq!(core::mem::align_of::<FairGenesisAuction>(), 8);
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, p1_end_bid_seq),
        0x1F4
    );
    assert_eq!(
        core::mem::offset_of!(FairGenesisAuction, price_histogram_usdc),
        0x200
    );
    assert_eq!(core::mem::size_of::<FinalizeP1Args>(), 64);
    assert_eq!(core::mem::size_of::<ChallengeTeeArgs>(), 24);
    assert_eq!(BUCKET_IDX_BELOW_FLOOR, 0xFF);

    let auc_pk = [0x31u8; 32];
    let bidder_a = [0x41u8; 32];
    let bidder_b = [0x42u8; 32];
    let salt_a = [0x51u8; 32];
    let salt_b = [0x52u8; 32];
    let esc_a = 10_000_000_000u64;
    let esc_b = 8_000_000_000u64;

    // Sealed below-floor bid ($0.01 < $0.02 anchor) + cancelled bid seq=1
    let commit_a = compute_bid_commit_hash(&auc_pk, &bidder_a, 0, 10_000, esc_a, &salt_a);
    let commit_b = compute_bid_commit_hash(&auc_pk, &bidder_b, 1, 50_000, esc_b, &salt_b);

    let mut r_a = GenesisBidReceipt::zeroed();
    r_a.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_a.bidder = bidder_a;
    r_a.bid_commit = commit_a;
    r_a.bid_seq = 0;
    r_a.escrow_usdc_micro = esc_a;
    r_a.status = BID_STATUS_COMMITTED;

    let mut r_cancelled = GenesisBidReceipt::zeroed();
    r_cancelled.discriminator = DISC_GENESIS_BID_RECEIPT;
    r_cancelled.bidder = bidder_b;
    r_cancelled.bid_commit = commit_b;
    r_cancelled.bid_seq = 1;
    r_cancelled.escrow_usdc_micro = 0;
    r_cancelled.status = BID_STATUS_CANCELLED;

    // Honest TEE: slot 0 = (leaf_a @ BUCKET_IDX_BELOW_FLOOR, count=1, sum=esc_a), slot 1 = (zero, count=0, sum=0)
    let leaf_a_bf = sum_tree_leaf_hash(&bidder_a, 0, BUCKET_IDX_BELOW_FLOOR, esc_a, &commit_a);
    let zero_leaf = [0u8; 32];
    let honest_root = sum_tree_node_hash(&leaf_a_bf, 1, esc_a, &zero_leaf, 0, 0);

    let mut auc = Box::new(FairGenesisAuction::zeroed());
    auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc.total_supply_lots = 1_000_000;
    auc.anchor_floor_price_micro = 20_000;
    auc.tee_bond_micro = 10_000_000_000;
    auc.challenge_end_slot = 1_250;
    auc.bid_count = 2;
    auc.cancelled_count = 1;
    auc.p1_end_bid_seq = 2;
    auc.root_bid_count = 1;
    auc.total_escrowed_usdc_micro = esc_a;
    auc.root_total_escrow_micro = esc_a;
    auc.sum_tree_root = honest_root;
    auc.phase = GENESIS_PHASE_P1_CHALLENGE;
    init_bucket_tick_grid(&mut auc.bucket_tick_prices_micro, 20_000, 250);

    let sib_zero = [SumTreeSibling {
        hash: zero_leaf,
        count: 0,
        _pad: 0,
        sum_usdc_micro: 0,
    }];
    let sib_a = [SumTreeSibling {
        hash: leaf_a_bf,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc_a,
    }];

    // Honest TEE cannot be false-slashed via mode == 2 (below-floor) OR mode == 3 (cancelled slot has count=0, sum=0)
    assert_eq!(
        evaluate_tee_omission_challenge(
            &mut auc,
            &auc_pk,
            &r_a,
            1_220,
            2,
            &bidder_a,
            0,
            BUCKET_IDX_BELOW_FLOOR,
            esc_a,
            &commit_a,
            Some((10_000, &salt_a)),
            &sib_zero,
            0,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    assert_eq!(
        evaluate_tee_omission_challenge_with_count(
            &mut auc,
            &auc_pk,
            Some(&r_cancelled),
            1_220,
            3,
            &[0u8; 32],
            1,
            0,
            0,
            0,
            &zero_leaf,
            None,
            &sib_a,
            1,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    assert_eq!(auc.tee_slashed, 0);

    // Malicious TEE includes cancelled bid 1 as active (count=1, sum=esc_a) and omits bid 0 as dummy (count=0, sum=0)!
    let fake_cancelled_leaf = sum_tree_leaf_hash(&bidder_b, 1, 0, esc_a, &commit_b);
    let malicious_root = sum_tree_node_hash(&zero_leaf, 0, 0, &fake_cancelled_leaf, 1, esc_a);
    auc.sum_tree_root = malicious_root;

    let sib_fake_b = [SumTreeSibling {
        hash: fake_cancelled_leaf,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc_a,
    }];
    let sib_dummy_0 = [SumTreeSibling {
        hash: zero_leaf,
        count: 0,
        _pad: 0,
        sum_usdc_micro: 0,
    }];
    assert!(verify_sum_tree_raw_leaf_inclusion(
        &malicious_root,
        1,
        esc_a,
        &zero_leaf,
        0,
        0,
        &sib_fake_b,
        0,
    ));

    // Mode 1 (claimed_leaf_count = 0) catches dummy omission of active bid 0!
    let mut auc_m1 = auc.clone();
    let res_m1 = evaluate_tee_omission_challenge_with_count(
        &mut auc_m1,
        &auc_pk,
        Some(&r_a),
        1_220,
        1,
        &[0u8; 32],
        0,
        0,
        0,
        0,
        &zero_leaf,
        None,
        &sib_fake_b,
        0,
    )
    .unwrap();
    assert_eq!(res_m1.challenger_bounty_micro, 5_000_000_000);

    // Mode 3 Case B catches cancelled bid 1 included with count=1, sum=esc_a!
    let res_m3b = evaluate_tee_omission_challenge_with_count(
        &mut auc,
        &auc_pk,
        Some(&r_cancelled),
        1_220,
        3,
        &[0u8; 32],
        1,
        0,
        1,
        esc_a,
        &fake_cancelled_leaf,
        None,
        &sib_dummy_0,
        1,
    )
    .unwrap();
    assert_eq!(res_m3b.challenger_bounty_micro, 5_000_000_000);

    // Abort rejects P1_OPEN, decrements total_escrowed_usdc_micro to 0, and claim_unslashed_tee_bond_at_slot requires challenge_end_slot > 0
    let mut auc_ab = Box::new(FairGenesisAuction::zeroed());
    auc_ab.phase = GENESIS_PHASE_P1_OPEN;
    auc_ab.p2_end_slot = 1_500;
    auc_ab.organic_quorum_micro = 50_000_000_000;
    auc_ab.total_escrowed_usdc_micro = esc_a;
    auc_ab.tee_bond_micro = 4_000_000_000;
    assert_eq!(
        abort_if_quorum_unmet(&mut auc_ab, &mut r_a, 1_500),
        Err(StructuredError::InvalidGenesisPhase)
    );
    auc_ab.phase = GENESIS_PHASE_P2_CCA;
    assert_eq!(abort_if_quorum_unmet(&mut auc_ab, &mut r_a, 1_500).unwrap(), esc_a);
    assert_eq!(auc_ab.total_escrowed_usdc_micro, 0);
    assert_eq!(
        claim_unslashed_tee_bond_at_slot(&mut auc_ab, 1_600),
        Err(StructuredError::InvalidGenesisPhase)
    );
    auc_ab.challenge_end_slot = 1_250;
    assert_eq!(
        claim_unslashed_tee_bond_at_slot(&mut auc_ab, 1_600).unwrap(),
        4_000_000_000
    );
}

#[test]
fn test_stage2b_round3_audit_core_regressions() {
    assert_eq!(canonical_sum_tree_depth(1), 0);
    assert_eq!(canonical_sum_tree_depth(2), 1);
    assert_eq!(canonical_sum_tree_depth(3), 2);
    assert_eq!(canonical_sum_tree_depth(4), 2);
    assert_eq!(canonical_sum_tree_depth(5), 3);

    // 1. Honest 2-bid Prediction auction with a >$1.00 sealed bid at slot 0 mapped to BUCKET_IDX_BELOW_FLOOR:
    //    - Truncated depth-0 internal-node false-slash rejected!
    //    - Honest mode == 2 on >$1.00 bid rejected (no false-slash)!
    //    - Dishonest TEE placing arbitrary H_fake (or [0; 32]) at slot 0 IS slashed via mode == 2!
    let auc_pk = [0x61u8; 32];
    let b0 = [0x71u8; 32];
    let b1 = [0x72u8; 32];
    let s0 = [0x81u8; 32];
    let s1 = [0x82u8; 32];
    let esc0 = 6_000_000_000u64;
    let esc1 = 9_000_000_000u64;
    let c0 = compute_bid_commit_hash(
        &auc_pk,
        &b0,
        0,
        PREDICTION_PROB_SCALE_MICRO + 500_000, // $1.50 > $1.00!
        esc0,
        &s0,
    );
    let c1 = compute_bid_commit_hash(&auc_pk, &b1, 1, 500_000, esc1, &s1);

    let mut auc = Box::new(FairGenesisAuction::zeroed());
    auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
    auc.target_kind = GENESIS_TARGET_PREDICTION;
    auc.total_supply_lots = 1_000_000;
    auc.anchor_floor_price_micro = 100_000;
    auc.tee_bond_micro = 8_000_000_000;
    auc.challenge_end_slot = 1_250;
    auc.bid_count = 2;
    auc.p1_end_bid_seq = 2;
    auc.root_bid_count = 2;
    auc.total_escrowed_usdc_micro = esc0 + esc1;
    auc.root_total_escrow_micro = esc0 + esc1;
    auc.phase = GENESIS_PHASE_P1_CHALLENGE;
    init_bucket_tick_grid_for_target(
        &mut auc.bucket_tick_prices_micro,
        100_000,
        250,
        GENESIS_TARGET_PREDICTION,
    );
    assert_eq!(
        find_bucket_idx_for_target(
            &auc.bucket_tick_prices_micro,
            PREDICTION_PROB_SCALE_MICRO + 500_000,
            GENESIS_TARGET_PREDICTION,
        ),
        None
    );
    let b_500k = find_bucket_idx_for_target(
        &auc.bucket_tick_prices_micro,
        500_000,
        GENESIS_TARGET_PREDICTION,
    )
    .unwrap();

    let l0_honest = sum_tree_leaf_hash(&b0, 0, BUCKET_IDX_BELOW_FLOOR, esc0, &c0);
    let l1_honest = sum_tree_leaf_hash(&b1, 1, b_500k, esc1, &c1);
    let honest_root = sum_tree_node_hash(&l0_honest, 1, esc0, &l1_honest, 1, esc1);
    auc.sum_tree_root = honest_root;

    let mut r0 = GenesisBidReceipt::zeroed();
    r0.discriminator = DISC_GENESIS_BID_RECEIPT;
    r0.bidder = b0;
    r0.bid_commit = c0;
    r0.bid_seq = 0;
    r0.escrow_usdc_micro = esc0;
    r0.status = BID_STATUS_COMMITTED;

    // Truncated proof_depth = 0 false-slash attack on honest TEE MUST fail!
    assert_eq!(
        evaluate_tee_omission_challenge_with_count(
            &mut auc,
            &auc_pk,
            Some(&r0),
            1_220,
            1,
            &[0u8; 32],
            0,
            0,
            2,
            esc0 + esc1,
            &honest_root,
            None,
            &[],
            0,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    // Honest mode == 2 on >$1.00 Prediction bid MUST fail (no false-slash)!
    let sib_l1 = [SumTreeSibling {
        hash: l1_honest,
        count: 1,
        _pad: 0,
        sum_usdc_micro: esc1,
    }];
    assert_eq!(
        evaluate_tee_omission_challenge_with_count(
            &mut auc,
            &auc_pk,
            Some(&r0),
            1_220,
            2,
            &b0,
            0,
            BUCKET_IDX_BELOW_FLOOR,
            1,
            esc0,
            &[0u8; 32],
            Some((PREDICTION_PROB_SCALE_MICRO + 500_000, &s0)),
            &sib_l1,
            0,
        ),
        Err(StructuredError::InvalidMerkleChallenge)
    );
    assert_eq!(auc.tee_slashed, 0);

    // Malicious TEE puts arbitrary non-leaf hash `H_fake` at slot 0 with (count=1, sum=esc0) -> SLASHED!
    let h_fake = [0xEEu8; 32];
    let mut auc_hfake = auc.clone();
    auc_hfake.sum_tree_root = sum_tree_node_hash(&h_fake, 1, esc0, &l1_honest, 1, esc1);
    let slash_out = evaluate_tee_omission_challenge_with_count(
        &mut auc_hfake,
        &auc_pk,
        Some(&r0),
        1_220,
        2,
        &b0,
        0,
        BUCKET_IDX_BELOW_FLOOR,
        1,
        esc0,
        &h_fake,
        Some((PREDICTION_PROB_SCALE_MICRO + 500_000, &s0)),
        &sib_l1,
        0,
    )
    .unwrap();
    assert_eq!(slash_out.challenger_bounty_micro, 4_000_000_000);
    assert_eq!(auc_hfake.tee_slashed, 1);

    // 2. Exact conservation in `refund_aborted_bid_receipt` across P1 + P2 + committed bids
    let mut auc_ab = Box::new(FairGenesisAuction::zeroed());
    auc_ab.organic_quorum_micro = 100_000_000_000;
    auc_ab.p2_fee_bps = 50;
    auc_ab.allocated_supply_lots = 200_000;
    auc_ab.p1_cleared_lots = 100_000;
    auc_ab.total_cleared_usdc_micro = 20_000_000_000;
    // Vault holds: $10k P1 spent (in total_escrowed) + $10k P2 spent (in total_escrowed)
    // + $50 P2 fee (in pol_usdc_micro) + $5k unrevealed (in total_escrowed) = $25,050
    auc_ab.total_escrowed_usdc_micro = 25_000_000_000;
    auc_ab.pol_usdc_micro = 50_000_000;
    let mut vault = auc_ab.total_escrowed_usdc_micro + auc_ab.pol_usdc_micro;

    let mut r_p1 = GenesisBidReceipt::zeroed();
    r_p1.status = BID_STATUS_CUSTODY_LOCKED;
    r_p1.phase_filled = BID_PHASE_1;
    r_p1.allocated_lots = 100_000;
    r_p1.entry_price_micro = 100_000;
    let ref1 = refund_aborted_bid_receipt(&mut auc_ab, &mut r_p1).unwrap();
    vault -= ref1;
    assert_eq!(vault, auc_ab.total_escrowed_usdc_micro + auc_ab.pol_usdc_micro);

    let mut r_p2 = GenesisBidReceipt::zeroed();
    r_p2.status = BID_STATUS_CUSTODY_LOCKED;
    r_p2.phase_filled = BID_PHASE_2;
    r_p2.allocated_lots = 100_000;
    r_p2.entry_price_micro = 100_000;
    let ref2 = refund_aborted_bid_receipt(&mut auc_ab, &mut r_p2).unwrap();
    assert_eq!(ref2, 10_050_000_000);
    vault -= ref2;
    assert_eq!(vault, auc_ab.total_escrowed_usdc_micro + auc_ab.pol_usdc_micro);

    let mut r_c = GenesisBidReceipt::zeroed();
    r_c.status = BID_STATUS_COMMITTED;
    r_c.escrow_usdc_micro = 5_000_000_000;
    let ref3 = refund_aborted_bid_receipt(&mut auc_ab, &mut r_c).unwrap();
    vault -= ref3;
    assert_eq!(vault, 0);
    assert_eq!(auc_ab.total_escrowed_usdc_micro, 0);
    assert_eq!(auc_ab.pol_usdc_micro, 0);

    // 3. `min_slot_delay = 150` extends `p2_end_slot` so P1 reveal window leaves >= 100 P2 slots
    let mut auc_d = Box::new(FairGenesisAuction::zeroed());
    auc_d.phase = GENESIS_PHASE_P1_OPEN;
    auc_d.total_supply_lots = 1_000_000;
    auc_d.anchor_floor_price_micro = 20_000;
    auc_d.organic_quorum_micro = 1_000_000;
    auc_d.start_slot = 1_000;
    auc_d.w_min_slot = 1_150;
    auc_d.w_max_slot = 1_270;
    auc_d.min_slot_delay = 150;
    auc_d.vest_slots = 500;
    init_bucket_tick_grid(&mut auc_d.bucket_tick_prices_micro, 20_000, 250);
    let _ = evaluate_p1_quorum_and_supply_at_slot(&mut auc_d, 1_200, 1_200).unwrap();
    assert_eq!(auc_d.challenge_end_slot, 1_250);
    assert_eq!(auc_d.p2_end_slot, 1_750);
    let p1_delay_end = auc_d.challenge_end_slot - 50 + auc_d.min_slot_delay;
    let p1_reveal_end = auc_d.challenge_end_slot.max(p1_delay_end) + 50;
    assert_eq!(p1_reveal_end, 1_400);
    assert!(auc_d.p2_end_slot - p1_reveal_end >= 100);
}
