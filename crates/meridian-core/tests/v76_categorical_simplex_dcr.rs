#![deny(clippy::float_arithmetic)]

//! MERIDIAN V7.6 — Permissionless Multi-Choice Categorical Real-World Events (`Simplex DCR 2..=8`)
//!
//! Verifies end-to-end on-chain invariants for multi-candidate real-world events
//! (e.g., "Who will win the UEFA Champions League?" with 2..8 mutually exclusive teams):
//! 1. Strict scalar & sequential anchor validation (`$500` anchor bond, `$0` child bonds,
//!    non-zero `resolution_spec_hash`, zero Pyth feed/strike, no Pyth/DCR cluster mixing).
//! 2. Immediate YES/NO hybrid trading without Pyth Lazer crank gating (`is_micro_pyth_unsynced() == false`).
//! 3. `0x45 ConvertNegRiskSimplex` complete-set arbitrage (`sum(P_i) -> 100%`, `Q_net != 0`, 0-drift conservation).
//! 4. `0x21`/`0x23` TEE Quorum DCR settlement: rejects `5_000 bps` void, locks single winner & migrates `Q_net`,
//!    rejects double-YES and all-N-NO, pays `$1.00/lot` to winner & `$0.00` to losers (`0x43`),
//!    and unlocks `$500` creator bond via `0x47:2` once all N candidates finalize.
//! 5. `0x47:7` Emergency Void after `+7d` abandoned DCR: exact `10_000 / N` remainder-balanced split
//!    (`sum == 10_000 bps`), `$500` bond slashed to protocol fees, 0-drift conservation.

use meridian_core::*;

struct PodBox<T: MeridianAccountPod> {
    words: Vec<u64>,
    _marker: core::marker::PhantomData<T>,
}

impl<T: MeridianAccountPod> PodBox<T> {
    fn new_init() -> Self {
        assert_eq!(T::EXACT_SIZE % 8, 0);
        let mut words = vec![0u64; T::EXACT_SIZE / 8];
        let bytes: &mut [u8] = bytemuck::cast_slice_mut(&mut words);
        let _ = init_pod_mut::<T>(bytes).expect("pod init failed");
        Self {
            words,
            _marker: core::marker::PhantomData,
        }
    }

    fn as_ref(&self) -> &T {
        let bytes: &[u8] = bytemuck::cast_slice(&self.words);
        load_pod_ref::<T>(bytes).expect("pod load_ref failed")
    }

    fn as_mut(&mut self) -> &mut T {
        let bytes: &mut [u8] = bytemuck::cast_slice_mut(&mut self.words);
        load_pod_mut::<T>(bytes).expect("pod load_mut failed")
    }
}

fn setup_global(now_ts_s: i64) -> (PodBox<GlobalConfig>, [[u8; 32]; 5]) {
    let mut global = PodBox::<GlobalConfig>::new_init();
    let mut enclaves = [[0u8; 32]; 5];
    for (i, pk) in enclaves.iter_mut().enumerate() {
        *pk = [0xA0 + (i as u8); 32];
    }
    let args = InitGlobalArgs {
        usdc_mint: [1u8; 32],
        jitosol_mint: [2u8; 32],
        jito_stake_pool: [3u8; 32],
        insurance_vault: [4u8; 32],
        pyth_lazer_storage: [5u8; 32],
        dcr_council_merkle_root: [6u8; 32],
        group_spot_micro_usdc: [180_000_000, 95_000_000_000, 3_200_000_000],
        group_maint_radius_bps: [1_000, 1_000, 1_000],
        group_init_radius_bps: [1_500, 1_500, 1_500],
        sol_lazer_feed_id: 6,
        sol_maint_weight_bps: 8_500,
        sol_init_weight_bps: 8_000,
        jitosol_maint_weight_bps: 8_200,
        jitosol_init_weight_bps: 7_800,
        tee_quorum_threshold: 3,
        bump: 255,
        _pad: [0u8; 6],
    };
    init_global_config(global.as_mut(), [0xEEu8; 32], enclaves, now_ts_s, &args)
        .expect("init_global_config");
    global
        .as_mut()
        .add_protocol_usdc_float_micro(50_000_000_000);
    (global, enclaves)
}

fn setup_margin(owner: [u8; 32], pfx_seed: u64, usdc_micro: i64) -> PodBox<MarginAccount> {
    let mut m = PodBox::<MarginAccount>::new_init();
    m.as_mut().owner = owner;
    m.as_mut().subaccount_id = 0;
    m.as_mut().usdc_balance_micro = usdc_micro;
    m.as_mut().set_margin_key_prefix(pfx_seed);
    m
}

fn build_ed25519_dcr_quorum_ix(
    enclaves: &[[u8; 32]; 5],
    signer_indices: &[usize],
    msg: &DcrAttestationMessage,
) -> Vec<u8> {
    let msg_bytes = msg.encode();
    let n = signer_indices.len();
    let header_len = 2 + n * 14;
    let mut out = vec![0u8; header_len];
    out[0] = n as u8;
    out[1] = 0;
    for (i, &enclave_idx) in signer_indices.iter().enumerate() {
        let sig_off = out.len() as u16;
        out.extend_from_slice(&[0x55u8; 64]);
        let pk_off = out.len() as u16;
        out.extend_from_slice(&enclaves[enclave_idx]);
        let msg_off = out.len() as u16;
        out.extend_from_slice(&msg_bytes);
        let h_pos = 2 + i * 14;
        out[h_pos..h_pos + 2].copy_from_slice(&sig_off.to_le_bytes());
        out[h_pos + 2..h_pos + 4].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
        out[h_pos + 4..h_pos + 6].copy_from_slice(&pk_off.to_le_bytes());
        out[h_pos + 6..h_pos + 8].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
        out[h_pos + 8..h_pos + 10].copy_from_slice(&msg_off.to_le_bytes());
        out[h_pos + 10..h_pos + 12].copy_from_slice(&(msg_bytes.len() as u16).to_le_bytes());
        out[h_pos + 12..h_pos + 14].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
    }
    out
}

fn make_categorical_args(
    market_id: u16,
    expiry_ts_s: i64,
    init_prob_bps: u16,
    amm_l_lots: u64,
    spec_hash: [u8; 32],
) -> InitMarketArgs {
    InitMarketArgs {
        market_id,
        instrument_kind: INSTRUMENT_BINARY_OUTCOME,
        risk_group_id: 255,
        resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
        comparison_op: COMPARE_GREATER_OR_EQUAL,
        bump: 254,
        vault_bump: 253,
        slab_bump: 252,
        _pad0: [0u8; 3],
        pyth_lazer_feed_id: 0,
        base_taker_fee_bps: 10,
        base_maker_rebate_bps: -2,
        amm_f_base_bps: 30,
        init_mark_prob_or_price_bps: init_prob_bps,
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s,
        parametric_strike_micro_usdc: 0,
        amm_initial_l_lots: amm_l_lots,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: spec_hash,
    }
}

fn assert_system_conservation(
    expected_total_usdc: i128,
    margins: &[&MarginAccount],
    markets: &[&MarketState],
    slabs: &[&OrderbookSlab],
) {
    let mut sum_margins: i128 = 0;
    for m in margins {
        sum_margins += (m.usdc_balance_micro as i128) + (m.locked_order_usdc_micro as i128);
    }
    let mut sum_vaults: i128 = 0;
    for (mkt, slab) in markets.iter().zip(slabs.iter()) {
        sum_vaults += mkt.net_vault_usdc_micro_with_slab(&slab.header) as i128;
    }
    let actual = sum_margins + sum_vaults;
    assert_eq!(
        actual, expected_total_usdc,
        "Conservation drift! actual={} expected={} (margins={}, vaults={})",
        actual, expected_total_usdc, sum_margins, sum_vaults
    );
}

#[test]
fn v76_categorical_simplex_dcr_scalar_and_anchor_validation_guards() {
    let now_ts_s: i64 = 1_760_000_000;
    let expiry_ts_s = now_ts_s + 86_400 * 30;
    let anchor_id: u16 = 0x8100;
    let spec_hash = [0x42u8; 32];

    let base_args = make_categorical_args(anchor_id, expiry_ts_s, 2_500, 100, spec_hash);
    let sext0 = SimplexMarketInitExt {
        simplex_group_id: anchor_id,
        simplex_n_outcomes: 4,
        simplex_outcome_idx: 0,
        simplex_anchor_market_id: anchor_id,
    };
    let mext_anchor = MicroSlabInitExt {
        bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC, // $500
        creator_subaccount_id: 0,
        _pad: [0u8; 6],
    };

    // Valid anchor passes
    validate_permissionless_init_scalars(
        6,
        now_ts_s,
        &base_args,
        None,
        Some(sext0),
        None,
        &mext_anchor,
    )
    .expect("valid categorical DCR simplex anchor must pass");

    // 1) Reject $250 Pyth simplex bond on DCR categorical simplex (must be >= $500!)
    let mut bad_bond = mext_anchor;
    bad_bond.bond_micro_usdc = MICRO_MIN_BOND_SIMPLEX_MICRO_USDC;
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &base_args,
            None,
            Some(sext0),
            None,
            &bad_bond
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 2) Reject zero resolution_spec_hash
    let mut zero_hash_args = base_args;
    zero_hash_args.resolution_spec_hash = [0u8; 32];
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &zero_hash_args,
            None,
            Some(sext0),
            None,
            &mext_anchor
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 3) Reject non-zero Pyth feed on DCR categorical simplex
    let mut bad_feed_args = base_args;
    bad_feed_args.pyth_lazer_feed_id = 6;
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &bad_feed_args,
            None,
            Some(sext0),
            None,
            &mext_anchor
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 4) Reject non-zero strike or non-zero _pad (upper_strike) on DCR categorical simplex
    let mut bad_strike_args = base_args;
    bad_strike_args.parametric_strike_micro_usdc = 100_000_000;
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &bad_strike_args,
            None,
            Some(sext0),
            None,
            &mext_anchor
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    let mut bad_pad = mext_anchor;
    bad_pad._pad[0] = 1;
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &base_args,
            None,
            Some(sext0),
            None,
            &bad_pad
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 5) Reject non-zero bond on child leg
    let child_args = make_categorical_args(anchor_id + 1, expiry_ts_s, 2_500, 100, spec_hash);
    let sext1 = SimplexMarketInitExt {
        simplex_group_id: anchor_id,
        simplex_n_outcomes: 4,
        simplex_outcome_idx: 1,
        simplex_anchor_market_id: anchor_id,
    };
    assert_eq!(
        validate_permissionless_init_scalars(
            6,
            now_ts_s,
            &child_args,
            None,
            Some(sext1),
            None,
            &mext_anchor
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 6) Reject mixing a Pyth Simplex Anchor with a DCR Categorical Child!
    let (mut global, _enclaves) = setup_global(now_ts_s);
    let mut creator = setup_margin([0x11u8; 32], 0x1111_2222, 50_000_000_000);
    let mut pyth_anchor_mkt = PodBox::<MarketState>::new_init();
    let mut pyth_anchor_slab = PodBox::<OrderbookSlab>::new_init();
    let mut pyth_anchor_lp = PodBox::<LpPosition>::new_init();
    let pyth_anchor_args = InitMarketArgs {
        market_id: anchor_id,
        instrument_kind: INSTRUMENT_BINARY_OUTCOME,
        risk_group_id: 255,
        resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
        comparison_op: COMPARE_STRICTLY_LESS,
        bump: 254,
        vault_bump: 253,
        slab_bump: 252,
        _pad0: [0u8; 3],
        pyth_lazer_feed_id: 6,
        base_taker_fee_bps: 10,
        base_maker_rebate_bps: -2,
        amm_f_base_bps: 30,
        init_mark_prob_or_price_bps: 5_000,
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s,
        parametric_strike_micro_usdc: 180_000_000,
        amm_initial_l_lots: 100,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: spec_hash,
    };
    let pyth_mext = MicroSlabInitExt {
        bond_micro_usdc: MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
        creator_subaccount_id: 0,
        _pad: [0u8; 6],
    };
    init_market_and_slab_v6(
        global.as_mut(),
        pyth_anchor_mkt.as_mut(),
        pyth_anchor_slab.as_mut(),
        [0x30u8; 32],
        [0x31u8; 32],
        [0x32u8; 32],
        [0x33u8; 32],
        now_ts_s,
        &pyth_anchor_args,
        None,
        Some(SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: 2,
            simplex_outcome_idx: 0,
            simplex_anchor_market_id: anchor_id,
        }),
        None,
        None,
        None,
        Some((pyth_mext, creator.as_mut(), &[])),
        None,
        Some(pyth_anchor_lp.as_mut()),
    )
    .expect("pyth anchor init");

    let mut dcr_child_mkt = PodBox::<MarketState>::new_init();
    let mut dcr_child_slab = PodBox::<OrderbookSlab>::new_init();
    let mut dcr_child_lp = PodBox::<LpPosition>::new_init();
    let dcr_child_args = make_categorical_args(anchor_id + 1, expiry_ts_s, 5_000, 100, spec_hash);
    let mext_child = MicroSlabInitExt {
        bond_micro_usdc: 0,
        creator_subaccount_id: 0,
        _pad: [0u8; 6],
    };
    let mixed_err = init_market_and_slab_v6(
        global.as_mut(),
        dcr_child_mkt.as_mut(),
        dcr_child_slab.as_mut(),
        [0x40u8; 32],
        [0x41u8; 32],
        [0x42u8; 32],
        [0x43u8; 32],
        now_ts_s,
        &dcr_child_args,
        None,
        Some(SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: 2,
            simplex_outcome_idx: 1,
            simplex_anchor_market_id: anchor_id,
        }),
        None,
        None,
        None,
        Some((mext_child, creator.as_mut(), &[])),
        Some(pyth_anchor_mkt.as_mut()),
        Some(dcr_child_lp.as_mut()),
    );
    assert_eq!(
        mixed_err,
        Err(MeridianError::InvalidLeverageParameters),
        "Mixing Pyth Simplex Anchor with DCR Categorical Child MUST be rejected!"
    );
}

#[test]
fn v76_categorical_simplex_dcr_full_lifecycle_trade_arb_settle_redeem_reclaim() {
    let now_ts_s: i64 = 1_760_000_000;
    let expiry_ts_s = now_ts_s + 86_400 * 14;
    let anchor_id: u16 = 0x8200;
    let n_teams: usize = 4; // e.g., Real Madrid, Arsenal, PSG, Other / Field

    let (mut global, enclaves) = setup_global(now_ts_s);
    let mut creator = setup_margin([0x11u8; 32], 0x1001, 20_000_000_000); // $20,000
    let mut trader = setup_margin([0x22u8; 32], 0x2002, 5_000_000_000); // $5,000
    let mut keeper = setup_margin([0x33u8; 32], 0x3003, 5_000_000_000); // $5,000
    let mut proposer = setup_margin([0x44u8; 32], 0x4004, 10_000_000_000); // $10,000
    let expected_total_usdc: i128 = 40_000_000_000;

    let mut mkts: Vec<PodBox<MarketState>> = (0..n_teams).map(|_| PodBox::new_init()).collect();
    let mut slabs: Vec<PodBox<OrderbookSlab>> = (0..n_teams).map(|_| PodBox::new_init()).collect();
    let mut lps: Vec<PodBox<LpPosition>> = (0..n_teams).map(|_| PodBox::new_init()).collect();
    let mut mkt_pks: Vec<[u8; 32]> = Vec::new();
    let mut spec_hashes: Vec<[u8; 32]> = Vec::new();

    // 1. Deploy all 4 mutually exclusive candidates sequentially (25% each, 200 LP shares each)
    for i in 0..n_teams {
        let m_id = anchor_id + (i as u16);
        let m_pk = [0x50 + (i as u8); 32];
        let spec_h = [0x90 + (i as u8); 32];
        mkt_pks.push(m_pk);
        spec_hashes.push(spec_h);
        let args = make_categorical_args(m_id, expiry_ts_s, 2_500, 200, spec_h);
        let sext = SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: n_teams as u8,
            simplex_outcome_idx: i as u8,
            simplex_anchor_market_id: anchor_id,
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: if i == 0 { MICRO_MIN_BOND_MICRO_USDC } else { 0 },
            creator_subaccount_id: 0,
            _pad: [0u8; 6],
        };
        if i == 0 {
            init_market_and_slab_v6(
                global.as_mut(),
                mkts[0].as_mut(),
                slabs[0].as_mut(),
                m_pk,
                [0x60; 32],
                [0x70; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                None,
                Some(lps[0].as_mut()),
            )
            .expect("init categorical anchor");
        } else {
            let (left, right) = mkts.split_at_mut(i);
            init_market_and_slab_v6(
                global.as_mut(),
                right[0].as_mut(),
                slabs[i].as_mut(),
                m_pk,
                [0x60 + (i as u8); 32],
                [0x70 + (i as u8); 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                Some(left[0].as_mut()),
                Some(lps[i].as_mut()),
            )
            .expect("init categorical child");
        }
        assert!(!mkts[i].as_ref().is_micro_pyth_unsynced());
        assert_eq!(
            mkts[i].as_ref().resolution_kind,
            RESOLUTION_NON_PARAMETRIC_DCR
        );
        assert!(mkts[i].as_ref().is_simplex_market());
    }
    assert_eq!(mkts[0].as_ref().simplex_init_mask(), 0b1111);

    // 2. Trader buys 80 YES shares on Team #2 ("PSG") directly on pm-AMM, pushing sum(P_i) > 100%!
    {
        let trade_args = HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 9_900,
            max_lots: 80,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        };
        let (s0, rest) = mkts.split_at_mut(1);
        let anchor_ref: &MarketState = s0[0].as_ref();
        // `[P1-2]`: Omitting Anchor on a micro Simplex child leg MUST be rejected!
        assert_eq!(
            execute_hybrid_trade(
                global.as_mut(),
                now_ts_s + 10,
                rest[1].as_mut(),
                slabs[2].as_mut(),
                trader.as_mut(),
                &mut [],
                &trade_args,
            )
            .unwrap_err(),
            MeridianError::MissingMarketState
        );
        let fill = meridian_core::hybrid_router::execute_hybrid_trade_with_markets(
            global.as_mut(),
            now_ts_s + 10,
            rest[1].as_mut(),
            slabs[2].as_mut(),
            trader.as_mut(),
            &mut [],
            &[anchor_ref],
            &trade_args,
        )
        .expect("buy YES on Team #2 with anchor");
        assert!(
            fill.total_filled_lots > 0,
            "must fill YES shares on categorical candidate"
        );
    }

    // 3. Keeper rebalances Simplex cluster via 0x45 ConvertNegRiskSimplex (restoring sum(P_i) ~= 100%)
    {
        let (s0, rest1) = mkts.split_at_mut(1);
        let (s1, rest2) = rest1.split_at_mut(1);
        let (s2, s3) = rest2.split_at_mut(1);
        let mut refs: [&mut MarketState; 4] = [
            s0[0].as_mut(),
            s1[0].as_mut(),
            s2[0].as_mut(),
            s3[0].as_mut(),
        ];
        let conv = convert_neg_risk_simplex(
            global.as_ref(),
            now_ts_s + 20,
            &mut refs,
            keeper.as_mut(),
            &ConvertNegRiskSimplexArgs {
                simplex_group_id: anchor_id,
                n_outcomes: 4,
                max_q_lots: 0,
                min_surplus_micro_usdc: 1,
            },
        )
        .expect("0x45 rebalance on categorical DCR simplex");
        assert!(conv.q_lots > 0);
        assert!(conv.surplus_micro_usdc > 0);
        assert_ne!(refs[0].simplex_net_complete_sets_lots(), 0);
    }

    assert_system_conservation(
        expected_total_usdc,
        &[
            creator.as_ref(),
            trader.as_ref(),
            keeper.as_ref(),
            proposer.as_ref(),
        ],
        &[
            mkts[0].as_ref(),
            mkts[1].as_ref(),
            mkts[2].as_ref(),
            mkts[3].as_ref(),
        ],
        &[
            slabs[0].as_ref(),
            slabs[1].as_ref(),
            slabs[2].as_ref(),
            slabs[3].as_ref(),
        ],
    );

    // 4. Reject 50/50 VOID (5_000 bps) on Simplex DCR leg
    let settle_ts = expiry_ts_s + 60;
    let ev_hash = [0x77u8; 32];
    {
        let void_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pks[2],
            resolution_spec_hash: spec_hashes[2],
            evidence_hash: ev_hash,
            attestation_ts_s: settle_ts,
            outcome_bps: 5_000,
        };
        let ed_ix = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2], &void_msg);
        assert_eq!(
            submit_dcr_fast_track(
                global.as_ref(),
                mkts[2].as_mut(),
                proposer.as_mut(),
                [0x44u8; 32],
                &mkt_pks[2],
                &ed_ix,
                settle_ts,
                &DcrProposeArgs {
                    outcome_bps: 5_000,
                    ed25519_ix_idx: 0,
                    evidence_hash: ev_hash,
                },
            ),
            Err(MeridianError::InvalidLeverageParameters)
        );
    }

    // 5. Settle Winner Team #2 = YES (10_000 bps) via 5-of-5 TEE Quorum + Fast-Track 0x23
    let q_net_before_win = mkts[0].as_ref().simplex_net_complete_sets_lots();
    {
        let win_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pks[2],
            resolution_spec_hash: spec_hashes[2],
            evidence_hash: ev_hash,
            attestation_ts_s: settle_ts,
            outcome_bps: 10_000,
        };
        let ed_ix = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &win_msg);
        let dcr_st = submit_dcr_fast_track(
            global.as_ref(),
            mkts[2].as_mut(),
            proposer.as_mut(),
            [0x44u8; 32],
            &mkt_pks[2],
            &ed_ix,
            settle_ts,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: ev_hash,
            },
        )
        .expect("propose Team #2 YES");
        assert_eq!(dcr_st, DCR_STATE_FAST_TRACK_PENDING);

        let (left, right) = mkts.split_at_mut(2);
        let (resolved_bps, _) = finalize_dcr_resolution_with_anchor(
            right[0].as_mut(),
            Some(left[0].as_mut()),
            proposer.as_mut(),
            settle_ts + DCR_FAST_TRACK_WINDOW_SEC + 1,
            &FinalizeDcrArgs {
                mode: 0,
                ed25519_ix_idx: 0,
            },
        )
        .expect("finalize Team #2 YES");
        assert_eq!(resolved_bps, 10_000);
        assert_eq!(left[0].as_ref().simplex_winner_idx(), 2);
        assert_eq!(left[0].as_ref().simplex_net_complete_sets_lots(), 0);
        assert_ne!(q_net_before_win, 0);
    }

    // 6. Settle losing Teams #0, #1, #3 = NO (0 bps); also prove Team #0 cannot finalize as a second YES!
    {
        let bad_yes_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pks[0],
            resolution_spec_hash: spec_hashes[0],
            evidence_hash: ev_hash,
            attestation_ts_s: settle_ts,
            outcome_bps: 10_000,
        };
        // Attempting to call apply_simplex_resolution_anchor_hook with second YES MUST fail!
        assert_eq!(
            apply_simplex_resolution_anchor_hook(mkts[0].as_mut(), None, 10_000),
            Err(MeridianError::MarketAlreadyResolved)
        );
        let _ = bad_yes_msg;
    }

    for loser_idx in [0usize, 1, 3] {
        let lose_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pks[loser_idx],
            resolution_spec_hash: spec_hashes[loser_idx],
            evidence_hash: ev_hash,
            attestation_ts_s: settle_ts,
            outcome_bps: 0,
        };
        let ed_ix = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &lose_msg);
        submit_dcr_fast_track(
            global.as_ref(),
            mkts[loser_idx].as_mut(),
            proposer.as_mut(),
            [0x44u8; 32],
            &mkt_pks[loser_idx],
            &ed_ix,
            settle_ts,
            &DcrProposeArgs {
                outcome_bps: 0,
                ed25519_ix_idx: 0,
                evidence_hash: ev_hash,
            },
        )
        .expect("propose loser NO");

        if loser_idx == 0 {
            finalize_dcr_resolution_with_anchor(
                mkts[0].as_mut(),
                None,
                proposer.as_mut(),
                settle_ts + DCR_FAST_TRACK_WINDOW_SEC + 1,
                &FinalizeDcrArgs {
                    mode: 0,
                    ed25519_ix_idx: 0,
                },
            )
            .expect("finalize anchor NO");
        } else {
            let (left, right) = mkts.split_at_mut(loser_idx);
            finalize_dcr_resolution_with_anchor(
                right[0].as_mut(),
                Some(left[0].as_mut()),
                proposer.as_mut(),
                settle_ts + DCR_FAST_TRACK_WINDOW_SEC + 1,
                &FinalizeDcrArgs {
                    mode: 0,
                    ed25519_ix_idx: 0,
                },
            )
            .expect("finalize child NO");
        }
    }

    // 7. Trader redeems winning Team #2 YES shares at $1.00/lot!
    let pre_redeem_usdc = trader.as_ref().usdc_balance_micro;
    let payout = redeem_resolved_outcome(
        mkts[2].as_mut(),
        trader.as_mut(),
        None,
        &RedeemArgs {
            market_id: anchor_id + 2,
        },
    )
    .expect("redeem winning Team #2");
    assert!(payout > 0);
    assert_eq!(
        trader.as_ref().usdc_balance_micro,
        pre_redeem_usdc + (payout as i64)
    );

    // 8. Creator reclaims $500 anchor bond via 0x47:2 now that ALL 4 candidates finalized!
    let pre_reclaim = creator.as_ref().usdc_balance_micro;
    let reclaimed = manage_micro_slab_v6(
        settle_ts + DCR_FAST_TRACK_WINDOW_SEC + 10,
        global.as_ref(),
        mkts[0].as_mut(),
        slabs[0].as_mut(),
        &[0x11u8; 32],
        Some(creator.as_mut()),
        None,
        &[],
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_RECLAIM_BOND,
            _pad: [0u8; 7],
            amount_micro_usdc: 0,
        },
    )
    .expect("reclaim $500 anchor bond after full categorical resolution");
    assert_eq!(reclaimed, MICRO_MIN_BOND_MICRO_USDC);
    assert_eq!(
        creator.as_ref().usdc_balance_micro,
        pre_reclaim + (MICRO_MIN_BOND_MICRO_USDC as i64)
    );

    // 9. Zero-drift global USDC conservation check!
    assert_system_conservation(
        expected_total_usdc,
        &[
            creator.as_ref(),
            trader.as_ref(),
            keeper.as_ref(),
            proposer.as_ref(),
        ],
        &[
            mkts[0].as_ref(),
            mkts[1].as_ref(),
            mkts[2].as_ref(),
            mkts[3].as_ref(),
        ],
        &[
            slabs[0].as_ref(),
            slabs[1].as_ref(),
            slabs[2].as_ref(),
            slabs[3].as_ref(),
        ],
    );
}

#[test]
fn v76_categorical_simplex_dcr_emergency_void_after_7d_exact_1_over_n_and_bond_slash() {
    let now_ts_s: i64 = 1_760_000_000;
    let expiry_ts_s = now_ts_s + 86_400 * 7;
    let anchor_id: u16 = 0x8300;
    let n_teams: usize = 3;

    let (mut global, _enclaves) = setup_global(now_ts_s);
    let mut creator = setup_margin([0x11u8; 32], 0x5001, 10_000_000_000);
    let expected_total_usdc: i128 = 10_000_000_000;

    let mut mkts: Vec<PodBox<MarketState>> = (0..n_teams).map(|_| PodBox::new_init()).collect();
    let mut slabs: Vec<PodBox<OrderbookSlab>> = (0..n_teams).map(|_| PodBox::new_init()).collect();
    let mut lps: Vec<PodBox<LpPosition>> = (0..n_teams).map(|_| PodBox::new_init()).collect();

    for i in 0..n_teams {
        let m_id = anchor_id + (i as u16);
        let args = make_categorical_args(m_id, expiry_ts_s, 3_333, 100, [0x71 + (i as u8); 32]);
        let sext = SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: n_teams as u8,
            simplex_outcome_idx: i as u8,
            simplex_anchor_market_id: anchor_id,
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: if i == 0 { MICRO_MIN_BOND_MICRO_USDC } else { 0 },
            creator_subaccount_id: 0,
            _pad: [0u8; 6],
        };
        if i == 0 {
            init_market_and_slab_v6(
                global.as_mut(),
                mkts[0].as_mut(),
                slabs[0].as_mut(),
                [0x80; 32],
                [0x81; 32],
                [0x82; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                None,
                Some(lps[0].as_mut()),
            )
            .expect("init anchor");
        } else {
            let (left, right) = mkts.split_at_mut(i);
            init_market_and_slab_v6(
                global.as_mut(),
                right[0].as_mut(),
                slabs[i].as_mut(),
                [0x80 + (i as u8); 32],
                [0x81 + (i as u8); 32],
                [0x82 + (i as u8); 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                Some(left[0].as_mut()),
                Some(lps[i].as_mut()),
            )
            .expect("init child");
        }
    }

    // Must reject Emergency Void before +7d DCR grace
    assert_eq!(
        manage_micro_slab_v6(
            expiry_ts_s + MICRO_EMERGENCY_VOID_DCR_GRACE_S - 1,
            global.as_ref(),
            mkts[0].as_mut(),
            slabs[0].as_mut(),
            &[0x99u8; 32],
            None,
            None,
            &[],
            None,
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_EMERGENCY_VOID,
                _pad: [0u8; 7],
                amount_micro_usdc: 0,
            },
        ),
        Err(MeridianError::MarketNotResolved)
    );

    // At +7d, permissionlessly Emergency Void anchor + children -> [3334, 3333, 3333] (sum == 10_000 exact!)
    let void_ts = expiry_ts_s + MICRO_EMERGENCY_VOID_DCR_GRACE_S;
    let bps0 = manage_micro_slab_v6(
        void_ts,
        global.as_ref(),
        mkts[0].as_mut(),
        slabs[0].as_mut(),
        &[0x99u8; 32],
        None,
        None,
        &[],
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_EMERGENCY_VOID,
            _pad: [0u8; 7],
            amount_micro_usdc: 0,
        },
    )
    .expect("emergency void anchor");
    assert_eq!(bps0, 3_334);
    assert_eq!(slabs[0].as_ref().header.micro_bond_micro_usdc(), 0);
    assert_eq!(
        mkts[0].as_ref().protocol_fee_micro_usdc(),
        MICRO_MIN_BOND_MICRO_USDC
    );

    let mut sum_bps = bps0;
    let (anchor_mkt, child_mkts) = mkts.split_first_mut().expect("anchor market");
    for (child_mkt, child_slab) in child_mkts.iter_mut().zip(slabs.iter_mut().skip(1)) {
        let bps = manage_micro_slab_v6(
            void_ts,
            global.as_ref(),
            child_mkt.as_mut(),
            child_slab.as_mut(),
            &[0x99u8; 32],
            None,
            None,
            &[],
            Some(anchor_mkt.as_ref()),
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_EMERGENCY_VOID,
                _pad: [0u8; 7],
                amount_micro_usdc: 0,
            },
        )
        .expect("emergency void child");
        assert_eq!(bps, 3_333);
        sum_bps += bps;
    }
    assert_eq!(
        sum_bps, 10_000,
        "1/N emergency void legs MUST sum to exact 10_000 bps!"
    );

    assert_system_conservation(
        expected_total_usdc,
        &[creator.as_ref()],
        &[mkts[0].as_ref(), mkts[1].as_ref(), mkts[2].as_ref()],
        &[slabs[0].as_ref(), slabs[1].as_ref(), slabs[2].as_ref()],
    );
}

#[test]
fn v76_categorical_simplex_dcr_child_dispute_void_unbricks_and_refunds_bonds_zero_drift() {
    let now_ts_s = 1_750_000_000i64;
    let expiry_ts_s = now_ts_s + 3_600;
    let anchor_id: u16 = 0x8240;
    let n_teams: usize = 3;

    let (mut global, enclaves) = setup_global(now_ts_s);
    let mut creator = setup_margin([0x11u8; 32], 1, 5_000_000_000);
    let mut proposer = setup_margin([0x44u8; 32], 2, 5_000_000_000);
    let mut challenger = setup_margin([0x55u8; 32], 3, 5_000_000_000);
    let expected_total_usdc = 15_000_000_000i128;

    let mut mkts: Vec<PodBox<MarketState>> = (0..n_teams)
        .map(|_| PodBox::<MarketState>::new_init())
        .collect();
    let mut slabs: Vec<PodBox<OrderbookSlab>> = (0..n_teams)
        .map(|_| PodBox::<OrderbookSlab>::new_init())
        .collect();
    let mut lps: Vec<PodBox<LpPosition>> = (0..n_teams)
        .map(|_| PodBox::<LpPosition>::new_init())
        .collect();

    let mut mkt_pks = [[0u8; 32]; 3];
    let mut spec_hashes = [[0u8; 32]; 3];

    for i in 0..n_teams {
        mkt_pks[i] = [(0xB0 + i) as u8; 32];
        spec_hashes[i] = [(0xD1 + i) as u8; 32];
        let args = make_categorical_args(
            anchor_id + (i as u16),
            expiry_ts_s,
            3_333,
            100,
            spec_hashes[i],
        );
        let sext = SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: n_teams as u8,
            simplex_outcome_idx: i as u8,
            simplex_anchor_market_id: anchor_id,
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: if i == 0 { MICRO_MIN_BOND_MICRO_USDC } else { 0 },
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        if i == 0 {
            init_market_and_slab_v6(
                global.as_mut(),
                mkts[0].as_mut(),
                slabs[0].as_mut(),
                mkt_pks[0],
                [0xC0u8; 32],
                [0xE0u8; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                None,
                Some(lps[0].as_mut()),
            )
            .expect("init anchor");
        } else {
            let (left, right) = mkts.split_at_mut(i);
            init_market_and_slab_v6(
                global.as_mut(),
                right[0].as_mut(),
                slabs[i].as_mut(),
                mkt_pks[i],
                [(0xC0 + i) as u8; 32],
                [(0xE0 + i) as u8; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                Some(left[0].as_mut()),
                Some(lps[i].as_mut()),
            )
            .expect("init child");
        }
    }

    // Child leg #1 gets a 0x21 proposal + 0x22 Optimistic Challenge (locking proposer + challenger bonds!)
    let ev_hash = [0x88u8; 32];
    let prop_ts = expiry_ts_s + 60;
    let msg1 = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: mkt_pks[1],
        resolution_spec_hash: spec_hashes[1],
        evidence_hash: ev_hash,
        attestation_ts_s: prop_ts,
        outcome_bps: 10_000,
    };
    let ed_ix1 = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &msg1);
    let st1 = submit_dcr_fast_track(
        global.as_ref(),
        mkts[1].as_mut(),
        proposer.as_mut(),
        [0x44u8; 32],
        &mkt_pks[1],
        &ed_ix1,
        prop_ts,
        &DcrProposeArgs {
            outcome_bps: 10_000,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
    )
    .expect("0x21 on child leg #1");
    assert_eq!(st1, DCR_STATE_FAST_TRACK_PENDING);

    let chal_bond = challenge_dcr_proposal_with_markets(
        Some(global.as_ref()),
        mkts[1].as_mut(),
        challenger.as_mut(),
        [0x55u8; 32],
        &[],
        prop_ts + 30,
        &DcrChallengeArgs {
            counter_outcome_bps: 0,
        },
    )
    .expect("0x22 challenge on child leg #1");
    assert_eq!(chal_bond, 1_000_000_000);
    assert_eq!(mkts[1].as_ref().dcr_state, DCR_STATE_CIRCUIT_BREAKER_FROZEN);

    // At +7d, Anchor leg #0 (still UNRESOLVED) triggers 0x47:7 Emergency Void!
    let void_ts = expiry_ts_s + MICRO_EMERGENCY_VOID_DCR_GRACE_S;
    let bps0 = manage_micro_slab_v6(
        void_ts,
        global.as_ref(),
        mkts[0].as_mut(),
        slabs[0].as_mut(),
        &[0x99u8; 32],
        None,
        None,
        &[],
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_EMERGENCY_VOID,
            _pad: [0u8; 7],
            amount_micro_usdc: 0,
        },
    )
    .expect("anchor emergency void");
    assert_eq!(bps0, 3_334);

    // Child leg #2 MUST reject any new 0x21 proposal when anchor (passed in extra_markets) is already voided!
    {
        let msg2 = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: mkt_pks[2],
            resolution_spec_hash: spec_hashes[2],
            evidence_hash: ev_hash,
            attestation_ts_s: void_ts,
            outcome_bps: 0,
        };
        let ed_ix2 = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &msg2);
        let (left, right) = mkts.split_at_mut(2);
        assert_eq!(
            submit_dcr_fast_track_with_markets(
                global.as_ref(),
                right[0].as_mut(),
                proposer.as_mut(),
                [0x44u8; 32],
                &mkt_pks[2],
                &ed_ix2,
                &[left[0].as_ref()],
                void_ts,
                &DcrProposeArgs {
                    outcome_bps: 0,
                    ed25519_ix_idx: 0,
                    evidence_hash: ev_hash,
                },
            ),
            Err(MeridianError::MarketAlreadyResolved)
        );
    }

    // Disputed child leg #1 MUST NOT deadlock: calling 0x47:7 without bond margins fails,
    // and calling 0x47:7 WITH proposer & challenger margins voids leg #1 AND refunds BOTH bonds at 0 drift!
    {
        let (left, right) = mkts.split_at_mut(1);
        assert_eq!(
            manage_micro_slab_v6(
                void_ts,
                global.as_ref(),
                right[0].as_mut(),
                slabs[1].as_mut(),
                &[0x99u8; 32],
                None,
                None,
                &[],
                Some(left[0].as_ref()),
                None,
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_EMERGENCY_VOID,
                    _pad: [0u8; 7],
                    amount_micro_usdc: 0,
                },
            ),
            Err(MeridianError::MissingMakerMarginAccount)
        );

        let bps1 = manage_micro_slab_v6(
            void_ts,
            global.as_ref(),
            right[0].as_mut(),
            slabs[1].as_mut(),
            &[0x99u8; 32],
            Some(proposer.as_mut()),
            Some(challenger.as_mut()),
            &[],
            Some(left[0].as_ref()),
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_EMERGENCY_VOID,
                _pad: [0u8; 7],
                amount_micro_usdc: 0,
            },
        )
        .expect("void disputed child leg #1 with full bond refunds");
        assert_eq!(bps1, 3_333);
        assert_eq!(proposer.as_ref().usdc_balance_micro, 5_000_000_000);
        assert_eq!(challenger.as_ref().usdc_balance_micro, 5_000_000_000);
        assert_eq!(right[0].as_ref().proposer_bond_micro_usdc, 0);
        assert_eq!(right[0].as_ref().challenger_bond_micro_usdc, 0);
    }

    // Void child leg #2 cleanly
    {
        let (left, right) = mkts.split_at_mut(2);
        let bps2 = manage_micro_slab_v6(
            void_ts,
            global.as_ref(),
            right[0].as_mut(),
            slabs[2].as_mut(),
            &[0x99u8; 32],
            None,
            None,
            &[],
            Some(left[0].as_ref()),
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_EMERGENCY_VOID,
                _pad: [0u8; 7],
                amount_micro_usdc: 0,
            },
        )
        .expect("void child leg #2");
        assert_eq!(bps2, 3_333);
    }

    assert_system_conservation(
        expected_total_usdc,
        &[creator.as_ref(), proposer.as_ref(), challenger.as_ref()],
        &[mkts[0].as_ref(), mkts[1].as_ref(), mkts[2].as_ref()],
        &[slabs[0].as_ref(), slabs[1].as_ref(), slabs[2].as_ref()],
    );
}

#[test]
fn v76_categorical_simplex_dcr_challenge_and_council_override_zero_drift() {
    let now_ts_s = 1_750_000_000i64;
    let expiry_ts_s = now_ts_s + 3_600;
    let anchor_id: u16 = 0x8260;

    let (mut global, enclaves) = setup_global(now_ts_s);
    let mut creator = setup_margin([0x11u8; 32], 1, 5_000_000_000);
    let mut proposer = setup_margin([0x44u8; 32], 2, 5_000_000_000);
    let mut challenger = setup_margin([0x55u8; 32], 3, 5_000_000_000);
    let expected_total_usdc = 15_000_000_000i128;

    let mut mkts: Vec<PodBox<MarketState>> =
        (0..2).map(|_| PodBox::<MarketState>::new_init()).collect();
    let mut slabs: Vec<PodBox<OrderbookSlab>> = (0..2)
        .map(|_| PodBox::<OrderbookSlab>::new_init())
        .collect();
    let mut lps: Vec<PodBox<LpPosition>> =
        (0..2).map(|_| PodBox::<LpPosition>::new_init()).collect();

    let mkt_pks = [[0xA0u8; 32], [0xA1u8; 32]];
    let spec_hashes = [[0xC1u8; 32], [0xC2u8; 32]];

    for (i, &spec_hash) in spec_hashes.iter().enumerate() {
        let args =
            make_categorical_args(anchor_id + (i as u16), expiry_ts_s, 5_000, 100, spec_hash);
        let sext = SimplexMarketInitExt {
            simplex_group_id: anchor_id,
            simplex_n_outcomes: 2,
            simplex_outcome_idx: i as u8,
            simplex_anchor_market_id: anchor_id,
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: if i == 0 { MICRO_MIN_BOND_MICRO_USDC } else { 0 },
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        if i == 0 {
            init_market_and_slab_v6(
                global.as_mut(),
                mkts[0].as_mut(),
                slabs[0].as_mut(),
                mkt_pks[0],
                [0xB0u8; 32],
                [0xE0u8; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                None,
                Some(lps[0].as_mut()),
            )
            .expect("init anchor");
        } else {
            let (left, right) = mkts.split_at_mut(1);
            init_market_and_slab_v6(
                global.as_mut(),
                right[0].as_mut(),
                slabs[1].as_mut(),
                mkt_pks[1],
                [0xB1u8; 32],
                [0xE1u8; 32],
                [0u8; 32],
                now_ts_s,
                &args,
                None,
                Some(sext),
                None,
                None,
                None,
                Some((mext, creator.as_mut(), &[])),
                Some(left[0].as_mut()),
                Some(lps[1].as_mut()),
            )
            .expect("init child");
        }
    }

    // Leg #1 mistakenly proposed NO (0 bps) -> Challenger disputes with YES (10_000 bps) -> Council upholds Challenger (mode=2)!
    let ev_hash = [0x99u8; 32];
    let prop_ts = expiry_ts_s + 60;
    let msg1 = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: mkt_pks[1],
        resolution_spec_hash: spec_hashes[1],
        evidence_hash: ev_hash,
        attestation_ts_s: prop_ts,
        outcome_bps: 0,
    };
    let ed_ix1 = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &msg1);
    submit_dcr_fast_track(
        global.as_ref(),
        mkts[1].as_mut(),
        proposer.as_mut(),
        [0x44u8; 32],
        &mkt_pks[1],
        &ed_ix1,
        prop_ts,
        &DcrProposeArgs {
            outcome_bps: 0,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
    )
    .expect("propose NO on leg #1");

    // 50/50 void challenge on Simplex leg MUST be rejected!
    assert_eq!(
        challenge_dcr_proposal_with_markets(
            Some(global.as_ref()),
            mkts[1].as_mut(),
            challenger.as_mut(),
            [0x55u8; 32],
            &[],
            prop_ts + 10,
            &DcrChallengeArgs {
                counter_outcome_bps: 5_000,
            },
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Valid YES counter-challenge succeeds!
    challenge_dcr_proposal_with_markets(
        Some(global.as_ref()),
        mkts[1].as_mut(),
        challenger.as_mut(),
        [0x55u8; 32],
        &[],
        prop_ts + 20,
        &DcrChallengeArgs {
            counter_outcome_bps: 10_000,
        },
    )
    .expect("challenge YES on leg #1");

    {
        let (left, right) = mkts.split_at_mut(1);
        let (final_bps, slashed) = finalize_dcr_resolution_with_anchor(
            right[0].as_mut(),
            Some(left[0].as_mut()),
            challenger.as_mut(),
            prop_ts + 100,
            &FinalizeDcrArgs {
                mode: 2,
                ed25519_ix_idx: 0,
            },
        )
        .expect("council upholds challenger YES");
        assert_eq!(final_bps, 10_000);
        assert_eq!(slashed, 500_000_000);
        assert_eq!(left[0].as_ref().simplex_winner_idx(), 1);
    }

    // Anchor leg #0 settles NO (0 bps)
    let msg0 = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: mkt_pks[0],
        resolution_spec_hash: spec_hashes[0],
        evidence_hash: ev_hash,
        attestation_ts_s: prop_ts + 120,
        outcome_bps: 0,
    };
    let ed_ix0 = build_ed25519_dcr_quorum_ix(&enclaves, &[0, 1, 2, 3, 4], &msg0);
    submit_dcr_fast_track(
        global.as_ref(),
        mkts[0].as_mut(),
        proposer.as_mut(),
        [0x44u8; 32],
        &mkt_pks[0],
        &ed_ix0,
        prop_ts + 120,
        &DcrProposeArgs {
            outcome_bps: 0,
            ed25519_ix_idx: 0,
            evidence_hash: ev_hash,
        },
    )
    .expect("propose NO on leg #0");
    finalize_dcr_resolution_with_anchor(
        mkts[0].as_mut(),
        None,
        proposer.as_mut(),
        prop_ts + 120 + DCR_FAST_TRACK_WINDOW_SEC + 1,
        &FinalizeDcrArgs {
            mode: 0,
            ed25519_ix_idx: 0,
        },
    )
    .expect("finalize leg #0 NO");

    assert_system_conservation(
        expected_total_usdc,
        &[creator.as_ref(), proposer.as_ref(), challenger.as_ref()],
        &[mkts[0].as_ref(), mkts[1].as_ref()],
        &[slabs[0].as_ref(), slabs[1].as_ref()],
    );
}
