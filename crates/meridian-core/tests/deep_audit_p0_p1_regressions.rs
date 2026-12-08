#![deny(clippy::float_arithmetic)]

//! Adversarial & negative regression test suite covering all core P0, P1, and P2
//! findings from the independent Deep Audit (`meridian-core`).

use meridian_core::{
    deposit_liquidity_vault_lp, execute_atomic_pair_flow, execute_compact_hyper_trade,
    execute_compact_standalone_trade, execute_hybrid_trade_with_markets,
    execute_hyper_simplex_trade, init_global_config, init_hyper_simplex_market,
    init_market_and_slab, init_or_fund_liquidity_vault, init_standalone_compact_binary_market,
    manage_hyper_simplex_liquidity, manage_micro_slab_v7, place_compact_hyper_order,
    place_compact_standalone_order, place_maker_order, place_maker_order_with_markets,
    promote_hyper_outcome_to_compact_slab, redeem_hyper_simplex_position, reduce_order_qty,
    reduce_order_qty_with_markets, release_vault_market_exposure,
    resolve_or_eliminate_hyper_simplex, settle_parametric_market, sweep_evicted_orphans,
    update_global_config, validate_close_compact_slab, validate_close_hyper_market,
    validate_close_market_and_slab, withdraw_liquidity_vault_lp, AlignedI128, AtomicPairFlowArgs,
    CompactBinarySlab, CompactSlabTradeArgs, GlobalConfig, GovernanceTimelock, HybridTradeArgs,
    HyperSimplexLpArgs, HyperSimplexMarket, HyperSimplexPosition, HyperSimplexTradeArgs,
    InitCompactBinaryArgs, InitGlobalArgs, InitHyperSimplexArgs, InitMarketArgs,
    InitOrFundVaultArgs, LiquidityVault, LpPosition, ManageMicroSlabArgs, MarginAccount,
    MarketState, MeridianAccountPod, MeridianError, OrderbookSlab, PlaceCompactOrderArgs,
    PlaceMakerArgs, RedeemHyperSimplexArgs, ReduceOrderArgs, ResolveHyperSimplexArgs,
    UpdateGlobalConfigArgs, COMPARE_GREATER_OR_EQUAL, COMPARE_IN_RANGE,
    DCR_STATE_CIRCUIT_BREAKER_FROZEN, DCR_STATE_FAST_TRACK_PENDING, DCR_STATE_UNRESOLVED,
    GLOBAL_FLAG_FLOAT_DOLLAR_SCALE, GOV_ACTION_ENABLE_DOLLAR_SCALE, HYPER_FLAG_EMERGENCY_VOIDED,
    HYPER_RESOLVE_DCR_CHALLENGE, HYPER_RESOLVE_DCR_FINALIZE, HYPER_RESOLVE_DCR_PROPOSE,
    HYPER_RESOLVE_ELIMINATE_OUTCOME, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
    MARKET_STATUS_REDUCE_ONLY, MARKET_STATUS_RESOLVED, MICRO_ACTION_EMERGENCY_VOID,
    MICRO_ACTION_RECLAIM_BOND, MICRO_EMERGENCY_VOID_DCR_GRACE_S, MICRO_FLAG_ISOLATED,
    ORDER_FLAG_ACTIVE, ORDER_FLAG_EVICTED_ORPHAN, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY,
    PAIR_MODE_BILATERAL_FLOW_CROSS, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH,
    RESOLUTION_PERPETUAL, SIMPLEX_FLAG_EMERGENCY_VOID, SLAB_DUST_PRESSURE_ORDERS,
    TIF_IMMEDIATE_OR_CANCEL, VAULT_KIND_BACKSTOP_MLP,
};
use meridian_math::lmsr_min_subsidy_micro;

fn alloc_pod<T: MeridianAccountPod>() -> Box<T> {
    let mut b = Box::new(T::zeroed());
    let _ = meridian_core::init_pod_mut::<T>(bytemuck::bytes_of_mut(&mut *b)).unwrap();
    b
}

fn setup_global(now_ts: i64) -> Box<GlobalConfig> {
    let mut g = alloc_pod::<GlobalConfig>();
    init_global_config(
        &mut g,
        [1u8; 32],
        [[2u8; 32], [3u8; 32], [4u8; 32], [5u8; 32], [6u8; 32]],
        now_ts,
        &InitGlobalArgs {
            usdc_mint: [10u8; 32],
            jitosol_mint: [11u8; 32],
            jito_stake_pool: [12u8; 32],
            insurance_vault: [13u8; 32],
            pyth_lazer_storage: [14u8; 32],
            dcr_council_merkle_root: [15u8; 32],
            group_spot_micro_usdc: [200_000_000, 90_000_000_000, 3_500_000_000],
            group_maint_radius_bps: [500, 400, 450],
            group_init_radius_bps: [1_000, 800, 900],
            sol_lazer_feed_id: 6,
            sol_maint_weight_bps: 9_250,
            sol_init_weight_bps: 8_500,
            jitosol_maint_weight_bps: 9_000,
            jitosol_init_weight_bps: 8_000,
            tee_quorum_threshold: 3,
            bump: 254,
            _pad: [0; 6],
        },
    )
    .unwrap();
    g
}

fn make_margin(owner_byte: u8, prefix: u64, usdc: i64) -> Box<MarginAccount> {
    let mut m = alloc_pod::<MarginAccount>();
    m.owner = [owner_byte; 32];
    m.set_margin_key_prefix(prefix);
    m.usdc_balance_micro = usdc;
    m
}

fn base_compact_args(market_id: u16, expiry_ts: i64) -> InitCompactBinaryArgs {
    InitCompactBinaryArgs {
        market_id,
        risk_group_id: 0,
        resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
        comparison_op: COMPARE_GREATER_OR_EQUAL,
        market_bump: 250,
        slab_bump: 249,
        outcome_idx: 0,
        hyper_event_id: 0,
        pyth_lazer_feed_id: 6,
        base_taker_fee_bps: 15,
        base_maker_rebate_bps: 5,
        init_mark_prob_bps: 5_000,
        creator_subaccount_id: 0,
        expiry_ts_s: expiry_ts,
        parametric_strike_micro_usdc: 200_000_000,
        upper_strike_micro_usdc: 0,
        bond_micro_usdc: 0,
        amm_initial_l_lots: 0,
        resolution_spec_hash: [0x22; 32],
    }
}

fn base_market_args(market_id: u16, expiry_ts: i64) -> InitMarketArgs {
    InitMarketArgs {
        market_id,
        instrument_kind: INSTRUMENT_BINARY_OUTCOME,
        risk_group_id: 0,
        resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
        comparison_op: COMPARE_GREATER_OR_EQUAL,
        bump: 250,
        vault_bump: 249,
        slab_bump: 248,
        _pad0: [0; 3],
        pyth_lazer_feed_id: 6,
        base_taker_fee_bps: 10,
        base_maker_rebate_bps: 0,
        amm_f_base_bps: 20,
        init_mark_prob_or_price_bps: 5_000,
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s: expiry_ts,
        parametric_strike_micro_usdc: 200_000_000,
        amm_initial_l_lots: 0,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: [0; 32],
    }
}

/// P0-1, P0-8, P1-12:
/// - Rejects overwriting live `MarketState` / `CompactBinarySlab` (`P0-1`)
/// - Rejects non-zero `amm_initial_l_lots` on standalone init (`P0-8`)
/// - Rejects invalid `comparison_op`, missing Pyth feed/strike, invalid `COMPARE_IN_RANGE` bounds (`P1-12`)
/// - Stores `upper_strike_micro_usdc` on standalone `COMPARE_IN_RANGE` and settles accurately (`P1-12`)
#[test]
fn test_p0_1_p0_8_p1_12_compact_standalone_init_guards_and_range_settlement() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut creator = make_margin(0x11, 0x1111, 50_000_000_000);

    // P0-8: non-zero `amm_initial_l_lots` MUST fail
    {
        let mut m = alloc_pod::<MarketState>();
        let mut s = alloc_pod::<CompactBinarySlab>();
        let mut args = base_compact_args(101, expiry_ts);
        args.amm_initial_l_lots = 1_000;
        assert_eq!(
            init_standalone_compact_binary_market(
                &mut global,
                &mut m,
                &mut s,
                &mut creator,
                [0xAA; 32],
                [0xBB; 32],
                now_ts,
                &args
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
    }

    // P1-12: invalid `comparison_op > 3`, zero Pyth feed/strike, or `upper <= lower` for `COMPARE_IN_RANGE` MUST fail
    for bad_args in [
        {
            let mut a = base_compact_args(102, expiry_ts);
            a.comparison_op = 4;
            a
        },
        {
            let mut a = base_compact_args(103, expiry_ts);
            a.pyth_lazer_feed_id = 0;
            a
        },
        {
            let mut a = base_compact_args(104, expiry_ts);
            a.parametric_strike_micro_usdc = 0;
            a
        },
        {
            let mut a = base_compact_args(105, expiry_ts);
            a.comparison_op = COMPARE_IN_RANGE;
            a.parametric_strike_micro_usdc = 200_000_000;
            a.upper_strike_micro_usdc = 200_000_000; // must be strictly greater!
            a
        },
    ] {
        let mut m = alloc_pod::<MarketState>();
        let mut s = alloc_pod::<CompactBinarySlab>();
        assert_eq!(
            init_standalone_compact_binary_market(
                &mut global,
                &mut m,
                &mut s,
                &mut creator,
                [0xAA; 32],
                [0xBB; 32],
                now_ts,
                &bad_args
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
    }

    // Valid `COMPARE_IN_RANGE` standalone init: [200M, 250M)
    let mut market = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<CompactBinarySlab>();
    let mut range_args = base_compact_args(106, expiry_ts);
    range_args.comparison_op = COMPARE_IN_RANGE;
    range_args.parametric_strike_micro_usdc = 200_000_000;
    range_args.upper_strike_micro_usdc = 250_000_000;
    init_standalone_compact_binary_market(
        &mut global,
        &mut market,
        &mut slab,
        &mut creator,
        [0xAA; 32],
        [0xBB; 32],
        now_ts,
        &range_args,
    )
    .unwrap();
    assert_eq!(market.upper_strike_micro_usdc(), 250_000_000);

    // P0-1: attempting to overwrite already-live `MarketState` with a fresh slab MUST fail!
    let mut fresh_slab = alloc_pod::<CompactBinarySlab>();
    let overwrite_args = base_compact_args(107, expiry_ts);
    assert_eq!(
        init_standalone_compact_binary_market(
            &mut global,
            &mut market,
            &mut fresh_slab,
            &mut creator,
            [0xCC; 32],
            [0xDD; 32],
            now_ts,
            &overwrite_args
        )
        .unwrap_err(),
        MeridianError::MarketAlreadyResolved
    );

    // P1-12: settle `COMPARE_IN_RANGE` with oracle print $225 (in [200, 250)) => YES (10_000 bps)
    market.index_price_q64 = AlignedI128::from_i128((225_000_000i128) << 64);
    market.last_lazer_ts_us = (expiry_ts as u64) * 1_000_000;
    let payout_yes = settle_parametric_market(&mut market, expiry_ts).unwrap();
    assert_eq!(market.market_status, MARKET_STATUS_RESOLVED);
    assert_eq!(payout_yes, 10_000);
    assert_eq!(market.resolved_outcome_bps, 10_000);

    // Verify out-of-range spot ($260 >= 250) settles NO (0 bps)
    let mut market_no = alloc_pod::<MarketState>();
    let mut slab_no = alloc_pod::<CompactBinarySlab>();
    range_args.market_id = 108;
    init_standalone_compact_binary_market(
        &mut global,
        &mut market_no,
        &mut slab_no,
        &mut creator,
        [0xA1; 32],
        [0xB1; 32],
        now_ts,
        &range_args,
    )
    .unwrap();
    market_no.index_price_q64 = AlignedI128::from_i128((260_000_000i128) << 64);
    market_no.last_lazer_ts_us = (expiry_ts as u64) * 1_000_000;
    let payout_no = settle_parametric_market(&mut market_no, expiry_ts).unwrap();
    assert_eq!(payout_no, 0);
    assert_eq!(market_no.resolved_outcome_bps, 0);
}

/// P0-4 & P0-13:
/// - Forbid `HYPER_RESOLVE_ELIMINATE_OUTCOME` on `RESOLUTION_PARAMETRIC_PYTH`
/// - Forbid `HYPER_RESOLVE_ELIMINATE_OUTCOME` once `dcr_state != DCR_STATE_UNRESOLVED`
/// - Forbid trading / compact hyper order placement / matching when `dcr_state != DCR_STATE_UNRESOLVED`
/// - Forbid proposing or finalizing an eliminated outcome
/// - P0-3: DCR proposer/challenger records `margin.owner`, NOT delegate signer pubkey!
#[test]
fn test_p0_3_p0_4_and_p0_13_hyper_simplex_elimination_dcr_and_trading_locks() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut creator = make_margin(0x11, 0x1111, 500_000_000_000);
    let mut trader = make_margin(0x22, 0x2222, 200_000_000_000);

    // 1. Pyth Range Hyper-Simplex MUST reject `HYPER_RESOLVE_ELIMINATE_OUTCOME`
    let mut hm_pyth = alloc_pod::<HyperSimplexMarket>();
    let mut c_pos_p = alloc_pod::<HyperSimplexPosition>();
    let b_micro = 2_000_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(4, (b_micro as i128) << 64).unwrap();
    init_hyper_simplex_market(
        &mut global,
        &mut hm_pyth,
        &mut creator,
        &mut c_pos_p,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 201,
            pyth_lazer_feed_id: 6,
            n_outcomes: 4,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 20,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x11; 32],
        },
        &[
            (0, 100_000_000),
            (100_000_000, 200_000_000),
            (200_000_000, 300_000_000),
            (300_000_000, u64::MAX),
        ],
        249,
    )
    .unwrap();
    assert_eq!(
        resolve_or_eliminate_hyper_simplex(
            &mut hm_pyth,
            None,
            None,
            [0x01; 32],
            now_ts + 100,
            true,
            0,
            &ResolveHyperSimplexArgs {
                action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
                outcome_idx: 0,
                ed25519_ix_idx: 0,
                mode: 0,
                _pad: [0; 4],
                spot_or_extra: 0,
                evidence_hash: [0; 32],
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );

    // 2. DCR Hyper-Simplex: eliminate outcome 0 while UNRESOLVED, promote outcome 1, then propose DCR
    let mut hm_dcr = alloc_pod::<HyperSimplexMarket>();
    let mut c_pos_d = alloc_pod::<HyperSimplexPosition>();
    let mut t_pos_d = alloc_pod::<HyperSimplexPosition>();
    let mut cslab = alloc_pod::<CompactBinarySlab>();
    init_hyper_simplex_market(
        &mut global,
        &mut hm_dcr,
        &mut creator,
        &mut c_pos_d,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 202,
            pyth_lazer_feed_id: 0,
            n_outcomes: 4,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 20,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x22; 32],
        },
        &[],
        249,
    )
    .unwrap();

    // Promote outcome 1 to CompactBinarySlab
    promote_hyper_outcome_to_compact_slab(&mut hm_dcr, &mut cslab, [0x55; 32], 1, 248).unwrap();

    // Eliminate outcome 0 while UNRESOLVED => succeeds
    resolve_or_eliminate_hyper_simplex(
        &mut hm_dcr,
        None,
        None,
        global.admin_authority,
        now_ts + 20,
        true,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
    )
    .unwrap();
    assert!(!hm_dcr.is_outcome_active(0));

    // Proposing eliminated outcome 0 MUST fail!
    assert_eq!(
        resolve_or_eliminate_hyper_simplex(
            &mut hm_dcr,
            Some(&mut trader),
            None,
            [0x99; 32],
            expiry_ts + 5,
            false,
            0x07, // 3-of-5 TEE quorum
            &ResolveHyperSimplexArgs {
                action: HYPER_RESOLVE_DCR_PROPOSE,
                outcome_idx: 0,
                ed25519_ix_idx: 0,
                mode: 0,
                _pad: [0; 4],
                spot_or_extra: 5_000_000_000,
                evidence_hash: [0x11; 32],
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );

    // Propose active outcome 1 using delegate signer `[0x99; 32]` => P0-3: dcr_proposer MUST be `trader.owner`, NOT delegate!
    resolve_or_eliminate_hyper_simplex(
        &mut hm_dcr,
        Some(&mut trader),
        None,
        [0x99; 32],
        expiry_ts + 5,
        false,
        0x07,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 1,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 5_000_000_000,
            evidence_hash: [0x11; 32],
        },
    )
    .unwrap();
    assert_eq!(hm_dcr.dcr_state, DCR_STATE_FAST_TRACK_PENDING);
    assert_eq!(hm_dcr.dcr_proposer, trader.owner);

    // P0-13: While DCR is pending, elimination MUST be rejected!
    assert_eq!(
        resolve_or_eliminate_hyper_simplex(
            &mut hm_dcr,
            None,
            None,
            global.admin_authority,
            expiry_ts + 10,
            true,
            0,
            &ResolveHyperSimplexArgs {
                action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
                outcome_idx: 2,
                ed25519_ix_idx: 0,
                mode: 0,
                _pad: [0; 4],
                spot_or_extra: 0,
                evidence_hash: [0; 32],
            },
        )
        .unwrap_err(),
        MeridianError::MarketNotActive
    );

    // P0-13: Trading on HyperSimplex AND on promoted CompactBinarySlab MUST be rejected while `dcr_state != UNRESOLVED`!
    assert_eq!(
        execute_hyper_simplex_trade(
            &global,
            now_ts + 30,
            &mut hm_dcr,
            &mut trader,
            &mut t_pos_d,
            &HyperSimplexTradeArgs {
                outcome_idx: 1,
                side: 1,
                is_no: 0,
                pos_bump: 247,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 10_000_000,
                limit_usdc_micro: 20_000_000,
            },
        )
        .unwrap_err(),
        MeridianError::MarketNotActive
    );
    assert_eq!(
        place_compact_hyper_order(
            &global,
            now_ts + 30,
            &mut hm_dcr,
            &mut cslab,
            &mut trader,
            &mut t_pos_d,
            0,
            247,
            &PlaceCompactOrderArgs {
                side: 1,
                is_no: 0,
                price_cents: 25,
                flags: ORDER_FLAG_POST_ONLY,
                qty_lots: 50,
                client_id: 1,
            },
        )
        .unwrap_err(),
        MeridianError::MarketNotActive
    );
    assert_eq!(
        execute_compact_hyper_trade(
            &global,
            now_ts + 30,
            &mut hm_dcr,
            &mut cslab,
            &mut trader,
            &mut t_pos_d,
            &mut [],
            &CompactSlabTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_cents: 50,
                tif: TIF_IMMEDIATE_OR_CANCEL,
                max_lots: 10,
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );
}

/// P0-5: `$0.01` Orderbook-Bricking DoS on Standalone `CompactBinarySlab`:
/// - `place_compact_standalone_order` rejects buy orders if all 8 `outcome_positions` slots are full.
/// - `execute_compact_standalone_trade` auto-cancels/evicts a resting maker bid whose 8 slots filled up later,
///   so taker can fill past the bricked order without failing!
#[test]
fn test_p0_5_compact_standalone_orderbook_brick_dos_and_auto_evict() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut creator = make_margin(0x11, 0x1111, 100_000_000_000);
    let mut attacker = make_margin(0x22, 0x2222, 50_000_000_000);
    let mut honest_maker = make_margin(0x33, 0x3333, 50_000_000_000);
    let mut taker = make_margin(0x44, 0x4444, 50_000_000_000);

    let mut market = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<CompactBinarySlab>();
    let args = base_compact_args(301, expiry_ts);
    init_standalone_compact_binary_market(
        &mut global,
        &mut market,
        &mut slab,
        &mut creator,
        [0xAA; 32],
        [0xBB; 32],
        now_ts,
        &args,
    )
    .unwrap();

    // Fill all 8 outcome slots on `attacker` with other markets 1..=8
    for (i, pos) in attacker.outcome_positions.iter_mut().take(8).enumerate() {
        pos.market_id = (i as u16) + 1;
        pos.yes_lots = 1;
        pos.is_active = 1;
    }
    attacker.sync_active_masks();

    // 1. Direct placement with full 8 outcome slots MUST be rejected immediately!
    assert_eq!(
        place_compact_standalone_order(
            &global,
            now_ts + 10,
            &mut market,
            &mut slab,
            &mut attacker,
            &PlaceCompactOrderArgs {
                side: 1, // buy YES
                is_no: 0,
                price_cents: 99,
                flags: ORDER_FLAG_POST_ONLY,
                qty_lots: 10,
                client_id: 1,
            },
        )
        .unwrap_err(),
        MeridianError::PositionSlotsFull
    );

    // 2. Now suppose `attacker` had 1 free slot at order placement time, placed top bid at 99c,
    //    and THEN filled their 8th slot on another market while `honest_maker` placed a bid at 50c.
    attacker.outcome_positions[7].yes_lots = 0;
    attacker.outcome_positions[7].is_active = 0;
    attacker.outcome_positions[7].market_id = 0;
    attacker.sync_active_masks();

    let att_slot = place_compact_standalone_order(
        &global,
        now_ts + 11,
        &mut market,
        &mut slab,
        &mut attacker,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 99,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 10,
            client_id: 2,
        },
    )
    .unwrap();
    assert!(att_slot < 128);

    // Honest maker places a valid bid at 50c
    place_compact_standalone_order(
        &global,
        now_ts + 12,
        &mut market,
        &mut slab,
        &mut honest_maker,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 0,
            price_cents: 50,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 20,
            client_id: 3,
        },
    )
    .unwrap();

    // Attacker fills all 8 slots with other markets so slot for market 301 is gone
    attacker.outcome_positions[7].market_id = 999;
    attacker.outcome_positions[7].yes_lots = 1;
    attacker.outcome_positions[7].is_active = 1;
    attacker.sync_active_masks();

    // Give taker 20 YES lots on market 301 to sell
    let t_slot = taker.find_or_alloc_outcome_slot(&market).unwrap();
    taker.outcome_positions[t_slot].yes_lots = 20;
    market.vault_minted_pairs_lots = 20;

    let att_usdc_before = attacker.usdc_balance_micro;
    let taker_usdc_before = taker.usdc_balance_micro;
    let mut makers: [&mut MarginAccount; 2] = [&mut attacker, &mut honest_maker];
    // Taker sells 20 YES at limit 40c => attacker's unfillable bid at 99c is auto-evicted & refunded,
    // and taker fills cleanly against `honest_maker` at 50c!
    let filled_lots = execute_compact_standalone_trade(
        &global,
        now_ts + 15,
        &mut market,
        &mut slab,
        &mut taker,
        &mut makers,
        &CompactSlabTradeArgs {
            side: 0, // sell YES
            is_no: 0,
            limit_price_cents: 40,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 20,
        },
    )
    .unwrap();
    assert_eq!(filled_lots, 20);
    // Taker received 20 * 500_000 minus taker fee (15 bps = 15_000)
    assert_eq!(
        taker.usdc_balance_micro,
        taker_usdc_before + 10_000_000 - 15_000
    );
    // Attacker's locked collateral (10 * 990_000 = 9_900_000) was cleanly refunded on eviction!
    assert_eq!(attacker.usdc_balance_micro, att_usdc_before + 9_900_000);
    assert_eq!(slab.header.active_order_count, 0);
}

/// P0-9: Safety Vault share-dilution theft (new & legacy), dust theft, NAV-proportional legacy minting,
/// wiped-out worthless share drain, and `release_vault_market_exposure`.
#[test]
fn test_p0_9_vault_share_dilution_dust_theft_legacy_nav_and_var_release() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut vault = alloc_pod::<LiquidityVault>();
    let mut lp1 = make_margin(0x11, 0x1111, 500_000_000_000);
    let mut lp2 = make_margin(0x22, 0x2222, 500_000_000_000);
    let mut lp1_pos = alloc_pod::<LpPosition>();
    let mut lp2_pos = alloc_pod::<LpPosition>();

    // 1. Seed BackstopMlpVault with $10,000 via LP deposit => 10_000_000_000 shares
    deposit_liquidity_vault_lp(
        &mut global,
        &mut vault,
        [0x55; 32],
        &mut lp1,
        &mut lp1_pos,
        now_ts,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 10_000_000_000,
        },
    )
    .unwrap();
    assert_eq!(vault.total_equity_micro_usdc, 10_000_000_000);
    assert_eq!(vault.total_lp_shares, 10_000_000_000);

    // Suppose vault accrues $10,000 fee profit => equity = $20,000, shares = 10B (NAV = $2/share)
    vault.total_equity_micro_usdc = 20_000_000_000;

    // Legacy `init_or_fund_liquidity_vault` depositing $10,000 MUST mint 5B NAV-proportional shares (NOT 10B!)
    init_or_fund_liquidity_vault(
        &global,
        &mut vault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 10_000_000_000,
        },
    )
    .unwrap();
    assert_eq!(vault.total_equity_micro_usdc, 30_000_000_000);
    assert_eq!(vault.total_lp_shares, 15_000_000_000);

    // 2. Wiped-out vault (`pre_eq == 0 && pre_shares > 0`) MUST reject BOTH legacy & LP deposits!
    vault.total_equity_micro_usdc = 0;
    assert_eq!(
        deposit_liquidity_vault_lp(
            &mut global,
            &mut vault,
            [0x55; 32],
            &mut lp2,
            &mut lp2_pos,
            now_ts + 10,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 250,
                market_id: 0,
                max_single_market_cap_bps: 2_000,
                max_group_cap_bps: 5_000,
                max_utilization_bps: 8_000,
                cooldown_seconds: 100,
                deposit_amount_micro_usdc: 1_000_000,
            },
        )
        .unwrap_err(),
        MeridianError::InsufficientVaultLiquidity
    );
    assert_eq!(
        init_or_fund_liquidity_vault(
            &global,
            &mut vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 250,
                market_id: 0,
                max_single_market_cap_bps: 2_000,
                max_group_cap_bps: 5_000,
                max_utilization_bps: 8_000,
                cooldown_seconds: 100,
                deposit_amount_micro_usdc: 1_000_000,
            },
        )
        .unwrap_err(),
        MeridianError::InsufficientVaultLiquidity
    );

    // Existing LP can still burn worthless shares cleanly (`withdraw_micro == 0`) after cooldown
    let lp1_shares = lp1_pos.lp_shares;
    let w = withdraw_liquidity_vault_lp(
        &mut global,
        &mut vault,
        [0x55; 32],
        &mut lp1,
        &mut lp1_pos,
        now_ts + 200,
        lp1_shares,
    )
    .unwrap();
    assert_eq!(w, 0);
    assert_eq!(lp1_pos.lp_shares, 0);

    // 3. Dust-theft scenario (`pre_shares == 0 && pre_eq > 0`) MUST be rejected!
    vault.total_lp_shares = 0;
    vault.total_equity_micro_usdc = 5_000_000;
    assert_eq!(
        deposit_liquidity_vault_lp(
            &mut global,
            &mut vault,
            [0x55; 32],
            &mut lp2,
            &mut lp2_pos,
            now_ts + 300,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 250,
                market_id: 0,
                max_single_market_cap_bps: 2_000,
                max_group_cap_bps: 5_000,
                max_utilization_bps: 8_000,
                cooldown_seconds: 100,
                deposit_amount_micro_usdc: 1_000_000,
            },
        )
        .unwrap_err(),
        MeridianError::AmmSolvencyInvariant
    );

    // 4. `release_vault_market_exposure` decrements per-market & per-group VaR buckets cleanly
    let m_idx = 77usize % 32;
    vault.locked_exposure_micro_usdc = 5_000_000;
    vault.group_exposure_micro_usdc[1] = 5_000_000;
    vault.market_exposure_micro_usdc[m_idx] = 5_000_000;
    release_vault_market_exposure(&mut vault, 77, 1, 3_000_000);
    assert_eq!(vault.locked_exposure_micro_usdc, 2_000_000);
    assert_eq!(vault.group_exposure_micro_usdc[1], 2_000_000);
    assert_eq!(vault.market_exposure_micro_usdc[m_idx], 2_000_000);
    release_vault_market_exposure(&mut vault, 77, 1, 2_000_000);
    assert_eq!(vault.locked_exposure_micro_usdc, 0);
    assert_eq!(vault.group_exposure_micro_usdc[1], 0);
    assert_eq!(vault.market_exposure_micro_usdc[m_idx], 0);
}

/// P0-14: `0x13 sweep_evicted_orphans` MUST NOT erase an order or burn locked shares
/// if `release_maker_collateral_at_mark` returns `Err(PositionSlotsFull)`!
#[test]
fn test_p0_14_sweep_evicted_orphans_preserves_shares_on_position_slots_full() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut market = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut market,
        &mut slab,
        [0xAA; 32],
        [0xBB; 32],
        [0xCC; 32],
        [0xDD; 32],
        now_ts,
        &base_market_args(401, expiry_ts),
    )
    .unwrap();

    let mut maker = make_margin(0x22, 0x2222, 50_000_000_000);
    let slot = maker.find_or_alloc_outcome_slot(&market).unwrap();
    maker.outcome_positions[slot].yes_lots = 100;
    market.vault_minted_pairs_lots = 100;

    let order_slot = place_maker_order(
        &global,
        now_ts + 5,
        &mut market,
        &mut slab,
        &mut maker,
        &PlaceMakerArgs {
            side: 0, // ask YES (locks maker's 100 YES shares)
            is_no: 0,
            price_bps: 6_000,
            qty_lots: 100,
            client_id: 42,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .unwrap() as usize;
    assert_ne!(slab.orders[order_slot].flags & ORDER_FLAG_ACTIVE, 0);
    assert_eq!(maker.open_order_count, 1);

    // Simulate slab eviction: mark order slot as evicted orphan
    slab.orders[order_slot].flags |= ORDER_FLAG_EVICTED_ORPHAN;

    // Fill all 8 outcome slots on `maker` with other markets so returning 100 YES shares fails with `PositionSlotsFull`
    for (i, pos) in maker.outcome_positions.iter_mut().take(8).enumerate() {
        pos.market_id = 800 + i as u16;
        pos.yes_lots = 1;
        pos.locked_order_lots = 0;
        pos.is_active = 1;
    }
    maker.sync_active_masks();

    // Sweep MUST skip this orphan cleanly (swept == 0) and MUST NOT erase the order or decrement open_order_count!
    let mut owners: [&mut MarginAccount; 1] = [&mut maker];
    let swept = sweep_evicted_orphans(&mut market, &mut slab, &mut owners, 10).unwrap();
    assert_eq!(swept, 0);
    assert_ne!(slab.orders[order_slot].flags & ORDER_FLAG_ACTIVE, 0);
    assert_eq!(slab.orders[order_slot].qty_lots, 100);
    assert_eq!(maker.open_order_count, 1);

    // Once maker frees 1 outcome slot, re-sweeping succeeds and restores the 100 YES shares!
    maker.outcome_positions[7].yes_lots = 0;
    maker.outcome_positions[7].is_active = 0;
    maker.outcome_positions[7].market_id = 0;
    maker.sync_active_masks();
    let mut owners2: [&mut MarginAccount; 1] = [&mut maker];
    let swept2 = sweep_evicted_orphans(&mut market, &mut slab, &mut owners2, 10).unwrap();
    assert_eq!(swept2, 1);
    assert_eq!(slab.orders[order_slot].flags & ORDER_FLAG_ACTIVE, 0);
    assert_eq!(maker.open_order_count, 0);
    assert_eq!(maker.outcome_positions[7].market_id, 401);
    assert_eq!(maker.outcome_positions[7].yes_lots, 100);
}

/// P0-15: Anti-dust `$25` SlabFull guard cannot be bypassed via `ORDER_FLAG_ORACLE_PEGGED`
/// fake `price_bps`, and uses actual `market.lot_size_micro_usdc` on Perps!
#[test]
fn test_p0_15_anti_dust_guard_oracle_pegged_and_perp_lot_size() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut maker = make_margin(0x22, 0x2222, 100_000_000_000);

    // 1. Binary market under dust pressure with mark = 200 bps ($0.02):
    //    `ORDER_FLAG_ORACLE_PEGGED` with fake `price_bps = 9_999` and `peg_or_ttl = -100` => effective 100 bps ($0.01)
    //    For 30 lots: effective notional = $0.30 < $25 => MUST be rejected!
    let mut bin_mkt = alloc_pod::<MarketState>();
    let mut bin_slab = alloc_pod::<OrderbookSlab>();
    let mut b_args = base_market_args(501, expiry_ts);
    b_args.init_mark_prob_or_price_bps = 200; // 2% mark ($0.02)
    init_market_and_slab(
        &mut global,
        &mut bin_mkt,
        &mut bin_slab,
        [0xAA; 32],
        [0xBB; 32],
        [0xCC; 32],
        [0xDD; 32],
        now_ts,
        &b_args,
    )
    .unwrap();
    bin_slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;

    assert_eq!(
        place_maker_order(
            &global,
            now_ts + 5,
            &mut bin_mkt,
            &mut bin_slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1, // buy
                is_no: 0,
                price_bps: 9_999, // fake high cap!
                qty_lots: 30,     // 30 * $0.01 = $0.30 < $25
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: -100, // pegs to 100 bps ($0.01)
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );

    // 2. Perp market with `lot_size_micro_usdc = 10_000` (0.01 unit/lot) under dust pressure:
    //    Mark = $200, lot_size = 0.01 => $2/lot. 5 lots = $10 < $25 => MUST be rejected!
    let mut perp_mkt = alloc_pod::<MarketState>();
    let mut perp_slab = alloc_pod::<OrderbookSlab>();
    let mut p_args = base_market_args(502, 0);
    p_args.instrument_kind = INSTRUMENT_LINEAR_PERP;
    p_args.resolution_kind = RESOLUTION_PERPETUAL;
    p_args.comparison_op = 0;
    p_args.amm_f_base_bps = 0;
    p_args.parametric_strike_micro_usdc = 0;
    p_args.init_mark_prob_or_price_bps = 200; // $200 SOL perp
    p_args.lot_size_micro_usdc = 10_000; // 0.01 SOL per lot ($2/lot at $200)
    init_market_and_slab(
        &mut global,
        &mut perp_mkt,
        &mut perp_slab,
        [0xA2; 32],
        [0xB2; 32],
        [0xC2; 32],
        [0xD2; 32],
        now_ts,
        &p_args,
    )
    .unwrap();
    perp_slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;
    assert_eq!(
        place_maker_order(
            &global,
            now_ts + 5,
            &mut perp_mkt,
            &mut perp_slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 200, // $200 mark tick (tick_size = $1)
                qty_lots: 5,    // 5 * $2 = $10 < $25!
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );
}

/// P0-16: Under `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`, 20 consecutive `$0.50` retail fees MUST telescope
/// into `$10.00` (`10_000_000` micro-USDC), NOT drop to `$0` via per-trade floor truncation!
#[test]
fn test_p0_16_dollar_scale_telescoping_sub_dollar_fees() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut gov = alloc_pod::<GovernanceTimelock>();
    let admin = global.admin_authority;

    update_global_config(
        &mut global,
        &mut gov,
        admin,
        now_ts,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert_ne!(
        global.global_pause_flags & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
        0
    );
    assert_eq!(global.protocol_usdc_float_micro(), 0);

    let mut cumulative_fee_micro = 0u64;
    for _ in 0..20 {
        let pre = cumulative_fee_micro;
        cumulative_fee_micro += 500_000; // $0.50 each trade
        global.add_protocol_fee_float_telescoping(pre, cumulative_fee_micro);
    }
    assert_eq!(cumulative_fee_micro, 10_000_000);
    assert_eq!(global.protocol_usdc_float_micro(), 10_000_000);
}

/// P1-2: Micro Simplex child leg omitting Anchor from `extra_markets` MUST fail with `MissingMarketState`
/// on BOTH `place_maker_order_with_markets` and `execute_hybrid_trade_with_markets`!
#[test]
fn test_p1_2_micro_simplex_child_omitting_anchor_rejected() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut child = alloc_pod::<MarketState>();
    let mut child_slab = alloc_pod::<OrderbookSlab>();
    let mut m_args = base_market_args(602, expiry_ts);
    m_args.risk_group_id = 255;
    m_args.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
    m_args.pyth_lazer_feed_id = 0;
    m_args.parametric_strike_micro_usdc = 0;
    m_args.resolution_spec_hash = [0x55; 32];
    init_market_and_slab(
        &mut global,
        &mut child,
        &mut child_slab,
        [0xAA; 32],
        [0xBB; 32],
        [0xCC; 32],
        [0xDD; 32],
        now_ts,
        &m_args,
    )
    .unwrap();
    // Mark `child` as micro Simplex child outcome_idx = 1 bound to Anchor market_id = 601
    child._pad_dcr = MICRO_FLAG_ISOLATED as u16;
    child.init_simplex_config(1, 3, 1, 601);

    let mut trader = make_margin(0x22, 0x2222, 50_000_000_000);
    // 1. `place_maker_order_with_markets` without anchor in `extra_markets` => `MissingMarketState`
    assert_eq!(
        place_maker_order_with_markets(
            &global,
            now_ts + 10,
            &mut child,
            &mut child_slab,
            &mut trader,
            &[], // anchor omitted!
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 3_300,
                qty_lots: 100,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap_err(),
        MeridianError::MissingMarketState
    );

    // 2. `execute_hybrid_trade_with_markets` without anchor in `extra_markets` => `MissingMarketState`
    assert_eq!(
        execute_hybrid_trade_with_markets(
            &global,
            now_ts + 10,
            &mut child,
            &mut child_slab,
            &mut trader,
            &mut [],
            &[], // anchor omitted!
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap_err(),
        MeridianError::MissingMarketState
    );
}

/// P1-4 & P2-2:
/// - Hyper-Simplex emergency void with `10 > n=3` users (each leaving fractional dust) redeems all users + LP
///   and passes `validate_close_hyper_market` with exact `void_dust_rem_shares == 0 && net_vault == void_dust_micro_usdc`.
/// - Premature close while 1 user still holds shares is rejected.
/// - `validate_close_compact_slab` rejects non-zero `amm_total_lp_shares`, `proposer_bond`, `challenger_bond`.
#[test]
fn test_p1_4_and_p2_2_hyper_void_dust_over_n_users_and_compact_close_guards() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut creator = make_margin(0x11, 0x1111, 500_000_000_000);
    let mut hm = alloc_pod::<HyperSimplexMarket>();
    let mut c_pos = alloc_pod::<HyperSimplexPosition>();

    let n = 3usize;
    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(n, (b_micro as i128) << 64).unwrap();
    init_hyper_simplex_market(
        &mut global,
        &mut hm,
        &mut creator,
        &mut c_pos,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 701,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 0, // 0 fee so vault matches exact payout + void dust
            lp_fee_share_bps: 0,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x33; 32],
        },
        &[],
        249,
    )
    .unwrap();

    // 12 distinct users (> n=3!) each buy 1_000_000 micro-lots (1 lot) of outcome 0 so every user incurs 1_000_000 % 3 = 1 share remainder -> 12/3 = 4 micro-USDC (> n=3)!
    let mut users: Vec<Box<MarginAccount>> = Vec::new();
    let mut poses: Vec<Box<HyperSimplexPosition>> = Vec::new();
    for u in 0..12u8 {
        let mut m = make_margin(0x30 + u, 0x3000 + u as u64, 50_000_000_000);
        let mut p = alloc_pod::<HyperSimplexPosition>();
        execute_hyper_simplex_trade(
            &global,
            now_ts + 10 + u as i64,
            &mut hm,
            &mut m,
            &mut p,
            &HyperSimplexTradeArgs {
                outcome_idx: 0,
                side: 1,
                is_no: 0,
                pos_bump: 240,
                subaccount_id: 0,
                max_slippage_bps: 0,
                qty_micro: 1_000_000, // 1 lot => 1_000_000 / 3 = 333_333, remainder = 1 share!
                limit_usdc_micro: 2_000_000,
            },
        )
        .unwrap();
        users.push(m);
        poses.push(p);
    }

    // Council voids the market via DCR propose -> challenge -> finalize(mode=4)
    let creator_pk = creator.owner;
    let user0_pk = users[0].owner;
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        Some(&mut creator),
        None,
        creator_pk,
        expiry_ts + 5,
        false,
        0x07,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 1_000_000_000,
            evidence_hash: [0x11; 32],
        },
    )
    .unwrap();
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        Some(&mut users[0]),
        None,
        user0_pk,
        expiry_ts + 10,
        false,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_CHALLENGE,
            outcome_idx: 1,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 1_000_000_000,
            evidence_hash: [0x22; 32],
        },
    )
    .unwrap();
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        None,
        None,
        global.admin_authority,
        expiry_ts + 20,
        true,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_FINALIZE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 4, // Council Void!
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
    )
    .unwrap();
    assert_eq!(hm.market_status, MARKET_STATUS_RESOLVED);
    assert_ne!(hm.flags & HYPER_FLAG_EMERGENCY_VOIDED, 0);
    // Both bonds ($500 proposer + $1,000 challenger = $1,500) slashed into protocol_fee_micro_usdc!
    assert_eq!(hm.protocol_fee_micro_usdc, 1_500_000_000);

    // Sweep protocol fees via canonical `GOV_ACTION_SWEEP_PROTOCOL_FEES` (`0x04`) before closing
    // (In SVM, `0x49` credits slashed-bond fees into `global.protocol_usdc_float` via `reconcile_global_solvency`.)
    global.add_protocol_usdc_float_micro(hm.protocol_fee_micro_usdc);
    let mut gov_sweep = alloc_pod::<GovernanceTimelock>();
    let admin_pk = global.admin_authority;
    let swept_fees = update_global_config(
        &mut global,
        &mut gov_sweep,
        admin_pk,
        expiry_ts + 25,
        None,
        Some(&mut hm),
        &UpdateGlobalConfigArgs {
            action: meridian_core::GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert_eq!(swept_fees, 1_500_000_000);
    assert_eq!(hm.protocol_fee_micro_usdc, 0);

    // Creator withdraws all LP shares
    let creator_lp_shares = c_pos.lp_shares;
    manage_hyper_simplex_liquidity(
        &global,
        &mut hm,
        &mut creator,
        &mut c_pos,
        &HyperSimplexLpArgs {
            is_deposit: 0, // withdraw
            pos_bump: 249,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: creator_lp_shares,
        },
    )
    .unwrap();

    // Redeem first 11 users -> 1 user still unredeemed -> close MUST fail!
    for u in 0..11 {
        redeem_hyper_simplex_position(
            &mut hm,
            &mut users[u],
            &mut poses[u],
            &RedeemHyperSimplexArgs {
                event_id: 701,
                subaccount_id: 0,
                _pad: [0; 2],
            },
        )
        .unwrap();
    }
    assert_eq!(
        validate_close_hyper_market(&hm).unwrap_err(),
        MeridianError::MarketNotActive
    );

    // Redeem 12th user -> total void dust >= 4 micro-USDC (> n=3!), and close MUST succeed cleanly!
    redeem_hyper_simplex_position(
        &mut hm,
        &mut users[11],
        &mut poses[11],
        &RedeemHyperSimplexArgs {
            event_id: 701,
            subaccount_id: 0,
            _pad: [0; 2],
        },
    )
    .unwrap();
    assert!(hm.void_dust_micro_usdc() > n as u64);
    assert_eq!(hm.void_dust_rem_shares(), 0);
    assert_eq!(hm.net_vault_usdc_micro(), hm.void_dust_micro_usdc() as i64);
    validate_close_hyper_market(&hm).unwrap();

    // P1-4: `validate_close_compact_slab` standalone rejects non-zero `amm_total_lp_shares`, `proposer_bond`, `challenger_bond`
    let mut sm = alloc_pod::<MarketState>();
    let mut cs = alloc_pod::<CompactBinarySlab>();
    sm.market_id = 702;
    sm.market_status = MARKET_STATUS_RESOLVED;
    cs.header.market_id = 702;
    sm.amm_total_lp_shares = 1;
    assert_eq!(
        validate_close_compact_slab(&cs, Some(&sm), None).unwrap_err(),
        MeridianError::MarketNotResolved
    );
    sm.amm_total_lp_shares = 0;
    sm.proposer_bond_micro_usdc = 100;
    assert_eq!(
        validate_close_compact_slab(&cs, Some(&sm), None).unwrap_err(),
        MeridianError::MarketNotResolved
    );
    sm.proposer_bond_micro_usdc = 0;
    sm.challenger_bond_micro_usdc = 100;
    assert_eq!(
        validate_close_compact_slab(&cs, Some(&sm), None).unwrap_err(),
        MeridianError::MarketNotResolved
    );
    sm.challenger_bond_micro_usdc = 0;
    validate_close_compact_slab(&cs, Some(&sm), None).unwrap();
}

/// P1-9: Simplex child leg can trigger `SIMPLEX_FLAG_EMERGENCY_VOID` on writable Anchor
/// when Anchor already resolved `NO` (`(resolved_no_mask & 1) != 0 && WINNER_LOCKED == 0`).
#[test]
fn test_p1_9_simplex_child_emergency_void_when_anchor_resolved_no() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);

    let mut anchor = alloc_pod::<MarketState>();
    let mut anchor_slab = alloc_pod::<OrderbookSlab>();
    let mut child1 = alloc_pod::<MarketState>();
    let mut child1_slab = alloc_pod::<OrderbookSlab>();
    for (id, m, s) in [
        (801u16, &mut anchor, &mut anchor_slab),
        (802u16, &mut child1, &mut child1_slab),
    ] {
        let mut ma = base_market_args(id, expiry_ts);
        ma.risk_group_id = 255;
        ma.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
        ma.pyth_lazer_feed_id = 0;
        ma.parametric_strike_micro_usdc = 0;
        ma.resolution_spec_hash = [0x66; 32];
        init_market_and_slab(
            &mut global,
            m,
            s,
            [id as u8; 32],
            [(id + 10) as u8; 32],
            [(id + 20) as u8; 32],
            [(id + 30) as u8; 32],
            now_ts,
            &ma,
        )
        .unwrap();
    }
    // 3-way Simplex: anchor=0 (resolved NO!), child1=1 (still active), child2=2 (still active)
    anchor.init_simplex_config(7, 3, 0, 801);
    anchor.market_status = MARKET_STATUS_RESOLVED;
    anchor.resolved_outcome_bps = 0;
    anchor.set_simplex_resolved_no_mask(1u8 << 0); // Anchor resolved NO; 2 legs remain unresolved!
    child1.init_simplex_config(7, 3, 1, 801);

    // After DCR emergency-void grace window, child1 calls `manage_micro_slab_v7` with writable Anchor!
    let payout_bps = manage_micro_slab_v7(
        expiry_ts + MICRO_EMERGENCY_VOID_DCR_GRACE_S + 10,
        &global,
        &mut child1,
        &mut child1_slab,
        &[0x99; 32],
        None,
        None,
        &[],
        Some(&mut anchor),
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_EMERGENCY_VOID,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
    )
    .unwrap();
    // 10_000 bps split across the 2 remaining unresolved legs (indices 1 & 2) => 5_000 bps!
    assert_eq!(payout_bps, 5_000);
    assert_eq!(child1.market_status, MARKET_STATUS_RESOLVED);
    assert_eq!(child1.resolved_outcome_bps, 5_000);
    assert_ne!(anchor.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID, 0);
}

/// P1-13: Disputed Hyper-Simplex DCR Council Collusion Override (`mode == 3`)
/// resolves to any active `outcome_idx` (neither proposer nor challenger) and slashes BOTH bonds!
#[test]
fn test_p1_13_hyper_simplex_council_collusion_override() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut proposer = make_margin(0x11, 0x1111, 500_000_000_000);
    let mut challenger = make_margin(0x22, 0x2222, 500_000_000_000);
    let mut hm = alloc_pod::<HyperSimplexMarket>();
    let mut p_pos = alloc_pod::<HyperSimplexPosition>();

    let b_micro = 500_000_000u64;
    let min_sub = lmsr_min_subsidy_micro(4, (b_micro as i128) << 64).unwrap();
    init_hyper_simplex_market(
        &mut global,
        &mut hm,
        &mut proposer,
        &mut p_pos,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 901,
            pyth_lazer_feed_id: 0,
            n_outcomes: 4,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 10,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x44; 32],
        },
        &[],
        249,
    )
    .unwrap();

    // Proposer proposes 0, challenger collusively challenges with 1 (true winner is 3!)
    let prop_pk = proposer.owner;
    let chal_pk = challenger.owner;
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        Some(&mut proposer),
        None,
        prop_pk,
        expiry_ts + 10,
        false,
        0x07,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_PROPOSE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 2_000_000_000,
            evidence_hash: [0x11; 32],
        },
    )
    .unwrap();
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        Some(&mut challenger),
        None,
        chal_pk,
        expiry_ts + 20,
        false,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_CHALLENGE,
            outcome_idx: 1,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 2_000_000_000,
            evidence_hash: [0x22; 32],
        },
    )
    .unwrap();
    assert_eq!(hm.dcr_state, DCR_STATE_CIRCUIT_BREAKER_FROZEN);

    let prop_bal = proposer.usdc_balance_micro;
    let chal_bal = challenger.usdc_balance_micro;

    // Council overrides to outcome 3 via `mode == 3`: neither party refunded, BOTH bonds ($4k) slashed!
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        Some(&mut proposer),
        Some(&mut challenger),
        global.admin_authority,
        expiry_ts + 30,
        true,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_DCR_FINALIZE,
            outcome_idx: 3,
            ed25519_ix_idx: 0,
            mode: 3,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
    )
    .unwrap();
    assert_eq!(hm.market_status, MARKET_STATUS_RESOLVED);
    assert_eq!(hm.winner_idx, 3);
    assert_eq!(proposer.usdc_balance_micro, prop_bal);
    assert_eq!(challenger.usdc_balance_micro, chal_bal);
    // Both bonds ($500 proposer + $1,000 challenger = $1,500) slashed!
    assert_eq!(hm.protocol_fee_micro_usdc, 1_500_000_000);
}

/// P1-14: `0x46 execute_atomic_pair_flow` Mode 2 MUST reject expired, DCR-pending,
/// and unsynced micro Pyth markets on either leg!
#[test]
fn test_p1_14_atomic_pair_flow_rejects_expired_dcr_pending_and_unsynced() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut m_a = alloc_pod::<MarketState>();
    let mut s_a = alloc_pod::<OrderbookSlab>();
    let mut m_b = alloc_pod::<MarketState>();
    let mut s_b = alloc_pod::<OrderbookSlab>();
    for (id, m, s) in [(951u16, &mut m_a, &mut s_a), (952u16, &mut m_b, &mut s_b)] {
        let mut ma = base_market_args(id, expiry_ts);
        ma.risk_group_id = 255;
        ma.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
        ma.pyth_lazer_feed_id = 0;
        ma.parametric_strike_micro_usdc = 0;
        ma.resolution_spec_hash = [0x66; 32];
        init_market_and_slab(
            &mut global,
            m,
            s,
            [id as u8; 32],
            [(id + 5) as u8; 32],
            [(id + 10) as u8; 32],
            [(id + 15) as u8; 32],
            now_ts,
            &ma,
        )
        .unwrap();
    }

    let mut taker = make_margin(0x11, 0x1111, 50_000_000_000);
    let mut cpty = make_margin(0x22, 0x2222, 50_000_000_000);
    let pair_args = AtomicPairFlowArgs {
        mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
        flags: 0,
        side_a: 1,
        is_no_a: 0,
        limit_price_a_bps: 5_000,
        side_b: 1,
        is_no_b: 0,
        limit_price_b_bps: 5_000,
        ratio_a: 1,
        ratio_b: 1,
        min_bundles: 10,
        max_bundles: 10,
        max_net_debit_per_bundle_micro: 0,
    };

    // 1. Expired market (`now_ts_s >= expiry_ts_s`) MUST fail!
    {
        let mut makers = [&mut *cpty];
        assert_eq!(
            execute_atomic_pair_flow(
                &global,
                expiry_ts,
                &mut m_a,
                &mut s_a,
                &mut m_b,
                &mut s_b,
                &mut taker,
                &mut makers,
                &[],
                &pair_args,
            )
            .unwrap_err(),
            MeridianError::MarketNotActive
        );
    }

    // 2. DCR pending on MarketB MUST fail!
    m_b.dcr_state = DCR_STATE_FAST_TRACK_PENDING;
    {
        let mut makers = [&mut *cpty];
        assert_eq!(
            execute_atomic_pair_flow(
                &global,
                now_ts + 10,
                &mut m_a,
                &mut s_a,
                &mut m_b,
                &mut s_b,
                &mut taker,
                &mut makers,
                &[],
                &pair_args,
            )
            .unwrap_err(),
            MeridianError::MarketNotActive
        );
    }
    m_b.dcr_state = DCR_STATE_UNRESOLVED;

    // 3. Unsynced micro Pyth market on MarketA (`is_micro_pyth_unsynced() == true`) MUST fail!
    m_a._pad_dcr = MICRO_FLAG_ISOLATED as u16;
    m_a.resolution_kind = RESOLUTION_PARAMETRIC_PYTH;
    m_a.last_lazer_ts_us = 0;
    {
        let mut makers = [&mut *cpty];
        assert_eq!(
            execute_atomic_pair_flow(
                &global,
                now_ts + 10,
                &mut m_a,
                &mut s_a,
                &mut m_b,
                &mut s_b,
                &mut taker,
                &mut makers,
                &[],
                &pair_args,
            )
            .unwrap_err(),
            MeridianError::OracleStaleOrInvalid
        );
    }
}

/// P1-15: Empty wind-down aborted micro markets (`MARKET_STATUS_REDUCE_ONLY` + wind-down flag,
/// 0 OI, 0 minted pairs, 0 orders, 0 bond) MUST pass `validate_close_market_and_slab` and `validate_close_compact_slab`!
#[test]
fn test_p1_15_wind_down_aborted_empty_market_closeable() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut creator = make_margin(0x11, 0x1111, 50_000_000_000);
    let mut m = alloc_pod::<MarketState>();
    let mut s = alloc_pod::<OrderbookSlab>();
    let mut ma = base_market_args(980, expiry_ts);
    ma.risk_group_id = 255;
    ma.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
    ma.pyth_lazer_feed_id = 0;
    ma.parametric_strike_micro_usdc = 0;
    ma.resolution_spec_hash = [0x77; 32];
    init_market_and_slab(
        &mut global,
        &mut m,
        &mut s,
        [0xAA; 32],
        [0xBB; 32],
        [0xCC; 32],
        [0xDD; 32],
        now_ts,
        &ma,
    )
    .unwrap();
    // Mark as pre-grad micro market with creator bond, then abort & reclaim bond via `0x47:2`
    m._pad_dcr = MICRO_FLAG_ISOLATED as u16;
    s.header
        .set_micro_creator_margin_prefix(creator.margin_key_prefix());
    s.header.set_micro_bond_micro_usdc(100_000_000);
    s.header.set_micro_created_ts_s(now_ts);
    let creator_pk = creator.owner;
    let reclaimed = manage_micro_slab_v7(
        now_ts + 100,
        &global,
        &mut m,
        &mut s,
        &creator_pk,
        Some(&mut creator),
        None,
        &[],
        None,
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_RECLAIM_BOND,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
    )
    .unwrap();
    assert_eq!(reclaimed, 100_000_000);
    assert_eq!(m.market_status, MARKET_STATUS_REDUCE_ONLY);
    assert!(m.is_micro_slab_wind_down());
    // Now `validate_close_market_and_slab` MUST succeed!
    validate_close_market_and_slab(&m, &s).unwrap();

    // Same for CompactBinarySlab standalone aborted wind-down
    let mut cs = alloc_pod::<CompactBinarySlab>();
    cs.header.market_id = m.market_id;
    validate_close_compact_slab(&cs, Some(&m), None).unwrap();
}

/// Round-2 Audit Regression: Wiped-out safety vault (`total_equity == 0 && total_lp_shares > 0`)
/// recovered cleanly via `reset_wiped_liquidity_vault_shares` (epoch bump) so legacy/abandoned
/// shares NEVER brick the vault AND stale-epoch `LpPosition`s can NEVER steal fresh deposits!
#[test]
fn test_round2_wiped_safety_vault_epoch_reset_blocks_stale_lp_theft() {
    use meridian_core::oracle::{
        init_or_fund_liquidity_vault_with_float, reset_wiped_liquidity_vault_shares,
    };

    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut vault = alloc_pod::<LiquidityVault>();
    let vault_pk = [0x55; 32];

    let mut alice = make_margin(0x11, 0x1111, 500_000_000);
    let mut alice_pos = alloc_pod::<LpPosition>();
    let mut bob = make_margin(0x22, 0x2222, 500_000_000);
    let mut bob_pos = alloc_pod::<LpPosition>();

    // Admin seeds legacy $100 (no LpPosition!) + Alice deposits $100 LP shares in epoch 0
    init_or_fund_liquidity_vault_with_float(
        &mut global,
        &mut vault,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 100_000_000,
        },
    )
    .unwrap();
    let alice_shares = deposit_liquidity_vault_lp(
        &mut global,
        &mut vault,
        vault_pk,
        &mut alice,
        &mut alice_pos,
        now_ts,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 100_000_000,
        },
    )
    .unwrap();
    assert_eq!(alice_shares, 100_000_000);
    assert_eq!(vault.total_lp_shares, 200_000_000);

    // Catastrophic bad debt wipes vault equity to 0 while legacy + Alice shares remain!
    vault.total_equity_micro_usdc = 0;

    // Reset MUST fail if locked_exposure > 0
    vault.locked_exposure_micro_usdc = 1;
    assert_eq!(
        reset_wiped_liquidity_vault_shares(&mut vault).unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );
    vault.locked_exposure_micro_usdc = 0;

    // Admin resets wiped shares -> epoch bumps to 1, total_lp_shares == 0
    let ep = reset_wiped_liquidity_vault_shares(&mut vault).unwrap();
    assert_eq!(ep, 1);
    assert_eq!(vault.share_epoch(), 1);
    assert_eq!(vault.total_lp_shares, 0);

    // Bob deposits $100 fresh equity into epoch 1
    let bob_shares = deposit_liquidity_vault_lp(
        &mut global,
        &mut vault,
        vault_pk,
        &mut bob,
        &mut bob_pos,
        now_ts + 50,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 2_000,
            max_group_cap_bps: 5_000,
            max_utilization_bps: 8_000,
            cooldown_seconds: 100,
            deposit_amount_micro_usdc: 100_000_000,
        },
    )
    .unwrap();
    assert_eq!(bob_shares, 100_000_000);
    assert_eq!(vault.total_equity_micro_usdc, 100_000_000);
    assert_eq!(vault.total_lp_shares, 100_000_000);

    // Stale LP Alice attempts to withdraw her old epoch-0 shares:
    // MUST receive $0 (ZERO theft from Bob!) AND leave Bob's epoch-1 equity/shares 100% intact,
    // while zeroing `alice_pos.lp_shares` so Alice can close her LpPosition PDA for rent!
    let alice_before = alice.usdc_balance_micro;
    let alice_payout = withdraw_liquidity_vault_lp(
        &mut global,
        &mut vault,
        vault_pk,
        &mut alice,
        &mut alice_pos,
        now_ts + 500,
        alice_shares,
    )
    .unwrap();
    assert_eq!(alice_payout, 0);
    assert_eq!(alice.usdc_balance_micro, alice_before);
    assert_eq!(alice_pos.lp_shares, 0);
    assert_eq!(vault.total_equity_micro_usdc, 100_000_000);
    assert_eq!(vault.total_lp_shares, 100_000_000);

    // Bob withdraws 100% of his $100 intact!
    let bob_payout = withdraw_liquidity_vault_lp(
        &mut global,
        &mut vault,
        vault_pk,
        &mut bob,
        &mut bob_pos,
        now_ts + 500,
        bob_shares,
    )
    .unwrap();
    assert_eq!(bob_payout, 100_000_000);
    assert_eq!(vault.total_equity_micro_usdc, 0);
    assert_eq!(vault.total_lp_shares, 0);
}

/// Round-2 Audit Regression: `validate_close_hyper_market` MUST reject closing `HyperSimplexMarket`
/// while ANY Mode B promoted `CompactBinarySlab` bit remains set in `promoted_clob_mask`,
/// INCLUDING after `HYPER_RESOLVE_ELIMINATE_OUTCOME` eliminates that outcome!
#[test]
fn test_round2_hyper_market_close_blocked_while_promoted_clob_exists_even_after_elimination() {
    use meridian_core::compact_slab::promote_hyper_outcome_to_compact_slab;
    use meridian_core::governance::validate_close_hyper_market;

    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);
    let mut hm = alloc_pod::<HyperSimplexMarket>();
    let mut creator = make_margin(0x11, 0x1111, 50_000_000_000);
    let mut creator_pos = alloc_pod::<HyperSimplexPosition>();
    init_hyper_simplex_market(
        &mut global,
        &mut hm,
        &mut creator,
        &mut creator_pos,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 999,
            pyth_lazer_feed_id: 0,
            n_outcomes: 3,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 10,
            lp_fee_share_bps: 5_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: 1_000_000_000,
            initial_subsidy_micro: 2_000_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0x99; 32],
        },
        &[],
        251,
    )
    .unwrap();

    // Promote outcome 2 to a Mode B CompactBinarySlab
    let mut cslab = alloc_pod::<CompactBinarySlab>();
    promote_hyper_outcome_to_compact_slab(&mut hm, &mut cslab, [0xAA; 32], 2, 249).unwrap();
    assert_ne!(hm.promoted_clob_mask & (1u64 << 2), 0);

    // Eliminate outcome 2 -> promoted_clob_mask bit 2 MUST stay set until 0x09 closes the slab!
    resolve_or_eliminate_hyper_simplex(
        &mut hm,
        None,
        None,
        [0xCC; 32],
        now_ts + 10,
        true,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
            outcome_idx: 2,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 0,
            evidence_hash: [0; 32],
        },
    )
    .unwrap();
    assert_ne!(hm.promoted_clob_mask & (1u64 << 2), 0);

    // Placing an order on eliminated promoted outcome 2 is STILL rejected!
    assert_eq!(
        place_compact_hyper_order(
            &global,
            now_ts + 20,
            &mut hm,
            &mut cslab,
            &mut creator,
            &mut creator_pos,
            0,
            251,
            &PlaceCompactOrderArgs {
                side: 1,
                is_no: 0,
                price_cents: 50,
                flags: 0,
                qty_lots: 1,
                client_id: 1,
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters
    );

    // Resolve and drain market completely, leaving ONLY `promoted_clob_mask` bit 2 set
    hm.market_status = MARKET_STATUS_RESOLVED;
    hm.winner_idx = 0;
    hm.total_lp_shares = 0;
    hm.redeemed_payout_micro_usdc = hm.total_minted_micro_sets;
    assert_eq!(
        validate_close_hyper_market(&hm).unwrap_err(),
        MeridianError::MarketNotActive
    );

    // Clearing bit 2 (as `0x09 CLOSE_TARGET_COMPACT_SLAB` does) unlocks `validate_close_hyper_market`!
    hm.promoted_clob_mask &= !(1u64 << 2);
    validate_close_hyper_market(&hm).unwrap();
}

/// Round-3 Final Sign-Off Core Regressions:
/// - `NEW-P0-2`: Pre-grad micro-slab fees never debit `global.protocol_usdc_float` on `0x04` sweep;
///   Core / graduated / HyperSimplex fees telescope 1-to-1 under both cent and dollar scale!
/// - `NEW-P1-6`: Residual Perp `cashback_pool_micro_usdc` (`_reserved[36]`) is sweepable via `0x04`
///   once resolved (or empty wind-down) without over-debiting `protocol_usdc_float`, unblocking `0x09`!
/// - `NEW-P2-2`: Post-resolution `0x34` LP withdrawal automatically refunds `creator_bond + creator_fee`!
/// - `NEW-P2-3`: Perp `ORDER_FLAG_RPI` anti-dust notional scales by `lot_size_micro_usdc / 1_000_000`!
/// - `NEW-P2-7`: `init_standalone_compact_binary_market` rejects `|base_maker_rebate_bps| > base_taker_fee_bps`!
#[test]
fn test_round3_new_p0_2_p1_6_p2_2_p2_3_p2_7_core_regressions() {
    let now_ts = 1_750_000_000i64;
    let expiry_ts = now_ts + 86_400;

    // 1. NEW-P1-6 + NEW-P0-2: Perp cashback_pool sweep on resolved market & telescoping float conservation
    {
        let mut global = setup_global(now_ts);
        let mut timelock = alloc_pod::<GovernanceTimelock>();
        let mut mkt = alloc_pod::<MarketState>();
        let mut slab = alloc_pod::<OrderbookSlab>();
        let mut init_args = base_market_args(12, expiry_ts);
        init_args.instrument_kind = INSTRUMENT_LINEAR_PERP;
        init_args.resolution_kind = RESOLUTION_PERPETUAL;
        init_args.init_mark_prob_or_price_bps = 100;
        init_args.lot_size_micro_usdc = 1_000_000;
        init_args.expiry_ts_s = 0;
        init_market_and_slab(
            &mut global,
            &mut mkt,
            &mut slab,
            [0xAA; 32],
            [0xBB; 32],
            [0xCC; 32],
            [0xDD; 32],
            now_ts,
            &init_args,
        )
        .unwrap();

        // Credit $12.50 protocol fee into Core market & global float, plus $4.25 residual cashback pool
        mkt.add_protocol_fee_micro_usdc(12_500_000);
        global.add_protocol_fee_float_telescoping(0, 12_500_000);
        mkt.add_cashback_pool_micro_usdc(4_250_000);
        // Add $100 baseline MLP float so we can verify zero over-debit
        global.add_protocol_usdc_float_micro(100_000_000);
        let baseline_float = global.protocol_usdc_float_micro();
        assert_eq!(baseline_float, 112_500_000);

        let sweep_all_args = UpdateGlobalConfigArgs {
            action: meridian_core::payloads::GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0; 32],
        };
        let admin_pk = global.admin_authority;
        // While ACTIVE: sweeps ONLY protocol_fee ($12.50), leaving cashback_pool ($4.25) untouched!
        let swept_active = update_global_config(
            &mut global,
            &mut timelock,
            admin_pk,
            now_ts,
            Some(&mut mkt),
            None,
            &sweep_all_args,
        )
        .unwrap();
        assert_eq!(swept_active, 12_500_000);
        assert_eq!(mkt.protocol_fee_micro_usdc(), 0);
        assert_eq!(mkt.cashback_pool_micro_usdc(), 4_250_000);
        assert_eq!(global.protocol_usdc_float_micro(), 100_000_000);

        // Mark market RESOLVED -> residual cashback blocks close until swept!
        mkt.market_status = MARKET_STATUS_RESOLVED;
        assert_eq!(
            validate_close_market_and_slab(&mkt, &slab).unwrap_err(),
            MeridianError::MarketNotActive
        );
        // Now `0x04` sweeps residual cashback ($4.25) WITHOUT touching `protocol_usdc_float` ($100)!
        let swept_cb = update_global_config(
            &mut global,
            &mut timelock,
            admin_pk,
            now_ts,
            Some(&mut mkt),
            None,
            &sweep_all_args,
        )
        .unwrap();
        assert_eq!(swept_cb, 4_250_000);
        assert_eq!(mkt.cashback_pool_micro_usdc(), 0);
        assert_eq!(global.protocol_usdc_float_micro(), 100_000_000);
        validate_close_market_and_slab(&mkt, &slab).unwrap();

        // Dollar-scale partial sweeps: 10 x $0.10 sweeps from $1.50 fee MUST debit EXACTLY $1.00 (NOT $10.00)!
        global.enable_dollar_float_scale().unwrap();
        let pre_dollar_float = global.protocol_usdc_float_micro();
        assert_eq!(pre_dollar_float, 100_000_000);
        mkt.add_protocol_fee_micro_usdc(1_500_000);
        global.add_protocol_fee_float_telescoping(0, 1_500_000);
        assert_eq!(global.protocol_usdc_float_micro(), 101_000_000);
        let partial_args = UpdateGlobalConfigArgs {
            amount_or_delay: 100_000,
            ..sweep_all_args
        };
        for _ in 0..15 {
            let s = update_global_config(
                &mut global,
                &mut timelock,
                admin_pk,
                now_ts,
                Some(&mut mkt),
                None,
                &partial_args,
            )
            .unwrap();
            assert_eq!(s, 100_000);
        }
        assert_eq!(mkt.protocol_fee_micro_usdc(), 0);
        assert_eq!(global.protocol_usdc_float_micro(), 100_000_000);
    }

    // 2. NEW-P2-2: Post-resolution `0x34` LP withdrawal releases `creator_bond + creator_fee`!
    {
        let mut global = setup_global(now_ts);
        let mut hm = alloc_pod::<HyperSimplexMarket>();
        let mut creator = make_margin(0x11, 0x1111, 500_000_000_000);
        let mut creator_pos = alloc_pod::<HyperSimplexPosition>();
        let b_micro = 50_000_000u64;
        let min_sub = meridian_math::lmsr_min_subsidy_micro(2, (b_micro as i128) << 64).unwrap();
        init_hyper_simplex_market(
            &mut global,
            &mut hm,
            &mut creator,
            &mut creator_pos,
            now_ts,
            &InitHyperSimplexArgs {
                event_id: 9301,
                pyth_lazer_feed_id: 0,
                n_outcomes: 2,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                risk_group_id: 0,
                bump: 250,
                taker_fee_bps: 50,
                lp_fee_share_bps: 5_000,
                expiry_ts_s: expiry_ts,
                initial_b_micro: b_micro,
                initial_subsidy_micro: min_sub + 1_000_000,
                creator_bond_micro: 25_000_000,
                creator_subaccount_id: 0,
                flags: 0,
                _pad: [0; 5],
                resolution_spec_hash: [0x22; 32],
            },
            &[],
            251,
        )
        .unwrap();
        // Simulate accrued creator fees and resolve market
        hm.creator_fee_micro_usdc = 3_500_000;
        hm.market_status = MARKET_STATUS_RESOLVED;
        hm.winner_idx = 0;

        let usdc_before = creator.usdc_balance_micro;
        let all_lp = creator_pos.lp_shares;
        let (credit, _) = manage_hyper_simplex_liquidity(
            &global,
            &mut hm,
            &mut creator,
            &mut creator_pos,
            &HyperSimplexLpArgs {
                is_deposit: 0,
                pos_bump: 251,
                subaccount_id: 0,
                _pad: [0; 4],
                share_amount: all_lp,
            },
        )
        .unwrap();
        assert_eq!(hm.creator_bond_micro_usdc, 0);
        assert_eq!(hm.creator_fee_micro_usdc, 0);
        assert!(credit >= 28_500_000);
        assert_eq!(creator.usdc_balance_micro - usdc_before, credit as i64);
        assert!(creator_pos.is_empty());
        validate_close_hyper_market(&hm).unwrap();
    }

    // 3. NEW-P2-3: Perp `ORDER_FLAG_RPI` anti-dust floor scales by `lot_size_micro_usdc / 1_000_000`!
    {
        let mut global = setup_global(now_ts);
        let mut mkt = alloc_pod::<MarketState>();
        let mut slab = alloc_pod::<OrderbookSlab>();
        let mut init_args = base_market_args(13, 0);
        init_args.instrument_kind = INSTRUMENT_LINEAR_PERP;
        init_args.resolution_kind = RESOLUTION_PERPETUAL;
        init_args.comparison_op = 0;
        init_args.amm_f_base_bps = 0;
        init_args.parametric_strike_micro_usdc = 0;
        init_args.init_mark_prob_or_price_bps = 200; // $200 SOL-PERP (tick_size = $1)
        init_args.lot_size_micro_usdc = 10_000; // 0.01 SOL/lot => $2.00/lot!
        init_market_and_slab(
            &mut global,
            &mut mkt,
            &mut slab,
            [0xAA; 32],
            [0xBB; 32],
            [0xCC; 32],
            [0xDD; 32],
            now_ts,
            &init_args,
        )
        .unwrap();
        let mut maker = make_margin(0x55, 0x5555, 50_000_000_000);
        let tick_200 = (200i64 - slab.header.base_global_tick) as u16;
        // 4 lots @ $200 * (10_000 / 1_000_000) = $8.00 < $10.00 (`MIN_RPI_NOTIONAL_MICRO`) -> MUST REJECT!
        // (Without NEW-P2-3 fix, 4 * $200 = $800 wrongly passed!)
        assert_eq!(
            place_maker_order(
                &global,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_200,
                    qty_lots: 4,
                    client_id: 901,
                    flags: ORDER_FLAG_POST_ONLY | meridian_core::state::ORDER_FLAG_RPI,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // Ask-price inflation anti-dust guard: at lot_size = 1_000 (0.001 SOL = $0.20/lot @ $200 mark),
        // 45 lots ASK @ $225 (+12.5%, inside band) has raw ask notional $10.125 (>= $10) but mark-capped
        // notional $9.00 (< $10) -> MUST REJECT!
        mkt.lot_size_micro_usdc = 1_000;
        let tick_225 = (225i64 - slab.header.base_global_tick) as u16;
        assert_eq!(
            place_maker_order(
                &global,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut maker,
                &PlaceMakerArgs {
                    side: 0, // ASK @ $225 (+12.5% above $200 mark)
                    is_no: 0,
                    price_bps: tick_225,
                    qty_lots: 45, // 45 * $225 * 0.001 = $10.125 raw, but 45 * $200 * 0.001 = $9.00 < $10!
                    client_id: 9015,
                    flags: ORDER_FLAG_POST_ONLY | meridian_core::state::ORDER_FLAG_RPI,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        mkt.lot_size_micro_usdc = 10_000;
        // 5 lots @ $200 * (10_000 / 1_000_000) = $10.00 >= $10.00 -> MUST SUCCEED!
        place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 5,
                client_id: 902,
                flags: ORDER_FLAG_POST_ONLY | meridian_core::state::ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
    }

    // 4. NEW-P2-7: `init_standalone_compact_binary_market` rejects `|base_maker_rebate_bps| > base_taker_fee_bps`!
    {
        let mut global = setup_global(now_ts);
        let mut creator = make_margin(0x66, 0x6666, 50_000_000_000);
        for bad_rebate in [25i16, -25i16, i16::MIN] {
            let mut m = alloc_pod::<MarketState>();
            let mut s = alloc_pod::<CompactBinarySlab>();
            let mut a = base_compact_args(0x8020, expiry_ts);
            a.base_taker_fee_bps = 10;
            a.base_maker_rebate_bps = bad_rebate;
            assert_eq!(
                init_standalone_compact_binary_market(
                    &mut global,
                    &mut m,
                    &mut s,
                    &mut creator,
                    [0xAA; 32],
                    [0xBB; 32],
                    now_ts,
                    &a,
                )
                .unwrap_err(),
                MeridianError::InvalidLeverageParameters
            );
        }
    }
}

/// `[R3-P1-1]` & `[R3-P2-1]`: Opcode `0x12 ReduceOrderQty` anti-dust parity with `place_maker_order`:
/// 1. Binary `0x12` under slab dust pressure (`active_order_count >= SLAB_DUST_PRESSURE_ORDERS`):
///    - Rejects reducing a resting static order below `$25.00` notional, while allowing valid `>= $25.00`
///      reductions and full cancel (`new_qty_lots == 0`).
///    - Rejects reducing an oracle-pegged Binary order where `min(eff_notional, cap_notional) < $25.00`.
/// 2. Perp `0x12` under slab dust pressure (`active_order_count >= SLAB_DUST_PRESSURE_ORDERS`):
///    - Scales notional by `lot_size_micro_usdc / 1_000_000` AND caps price at `live_mark_micro.max(1)`.
///    - Rejects omitted `extra_markets` on a `PROB_WEIGHTED` Perp static order under dust pressure!
/// 3. Perp `0x12` `ORDER_FLAG_RPI` (`$10.00` floor):
///    - Rejects fractional-lot reduction below `$10.00` AND far-OTM ask-price cap reduction below `$10.00`.
///    - Rejects omitted `extra_markets` on a `PROB_WEIGHTED` Perp static RPI order!
#[test]
fn test_r3_p1_1_and_r3_p2_1_reduce_order_qty_dust_pressure_and_perp_rpi_parity() {
    let now_ts = 1_750_000_000i64;
    let expiry_ts = now_ts + 86_400;

    // 1. Binary `0x12` under slab dust pressure (`active_order_count >= SLAB_DUST_PRESSURE_ORDERS`)
    {
        let mut global = setup_global(now_ts);
        let mut mkt = alloc_pod::<MarketState>();
        let mut slab = alloc_pod::<OrderbookSlab>();
        let init_args = base_market_args(21, expiry_ts);
        init_market_and_slab(
            &mut global,
            &mut mkt,
            &mut slab,
            [0xAA; 32],
            [0xBB; 32],
            [0xCC; 32],
            [0xDD; 32],
            now_ts,
            &init_args,
        )
        .unwrap();

        let mut maker = make_margin(0x31, 0x3131, 50_000_000_000);
        // Place static Buy YES @ 50c for 100 lots ($50.00 notional) while slab is below pressure
        let static_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_000,
                qty_lots: 100,
                client_id: 1001,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Place OraclePegged Buy YES with cap @ 80c, peg_offset = -100 bps (eff @ 49c on 50c mark), 100 lots ($49 eff)
        let pegged_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 8_000,
                qty_lots: 100,
                client_id: 1002,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: -100,
            },
        )
        .unwrap();

        // Simulate slab dust pressure (`>= 384` active orders)
        slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;

        // Static order: reducing 100 -> 49 lots @ 50c = $24.50 < $25.00 MUST FAIL!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: static_slot,
                    new_qty_lots: 49,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // Static order: reducing 100 -> 50 lots @ 50c = $25.00 >= $25.00 MUST SUCCEED!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: static_slot,
                    new_qty_lots: 50,
                },
            )
            .unwrap(),
            50
        );

        // Pegged order: reducing 100 -> 50 lots has cap_notional = 50 * 80c = $40 (>= $25),
        // but eff_notional = 50 * 49c = $24.50 < $25 -> `eff.min(cap)` MUST REJECT!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: pegged_slot,
                    new_qty_lots: 50,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // Pegged Buy NO (`ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_SYNTHETIC_NO`):
        // Mark = 50c YES (50c NO). Buy NO with cap @ 80c NO (YES floor = 2000 bps) & peg_or_ttl = +100 bps
        // => eff YES = 5100 bps => eff NO = 49c (4900 bps), while cap NO = 80c (8000 bps)!
        slab.header.active_order_count = 2;
        let pegged_buy_no_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 8_000, // 80c NO cap -> canonical YES floor = 2_000
                qty_lots: 100,
                client_id: 1003,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: 100, // eff YES = 5000 + 100 = 5100 -> eff NO = 4900 (49c)
            },
        )
        .unwrap();
        slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;
        // Reducing 100 -> 50 lots: cap_notional = 50 * 80c = $40 (>= $25),
        // but eff_notional = 50 * 49c = $24.50 < $25 -> `eff.min(cap)` MUST REJECT!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: pegged_buy_no_slot,
                    new_qty_lots: 50,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // Reducing 100 -> 52 lots: eff_notional = 52 * 49c = $25.48 >= $25 -> MUST SUCCEED!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: pegged_buy_no_slot,
                    new_qty_lots: 52,
                },
            )
            .unwrap(),
            48
        );

        // Full cancel (`new_qty_lots == 0`) frees a slot and MUST ALWAYS SUCCEED under dust pressure!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: static_slot,
                    new_qty_lots: 0,
                },
            )
            .unwrap(),
            50
        );
    }

    // 2. Perp `0x12`: dust-pressure floor + RPI floor with fractional `lot_size` & ask-price cap
    {
        let mut global = setup_global(now_ts);
        let mut mkt = alloc_pod::<MarketState>();
        let mut slab = alloc_pod::<OrderbookSlab>();
        let mut init_args = base_market_args(22, 0);
        init_args.instrument_kind = INSTRUMENT_LINEAR_PERP;
        init_args.resolution_kind = RESOLUTION_PERPETUAL;
        init_args.comparison_op = 0;
        init_args.amm_f_base_bps = 0;
        init_args.parametric_strike_micro_usdc = 0;
        init_args.init_mark_prob_or_price_bps = 200; // $200 mark, tick = $1
        init_args.lot_size_micro_usdc = 10_000; // 0.01 SOL/lot => $2.00/lot @ $200
        init_market_and_slab(
            &mut global,
            &mut mkt,
            &mut slab,
            [0xAA; 32],
            [0xBB; 32],
            [0xCC; 32],
            [0xDD; 32],
            now_ts,
            &init_args,
        )
        .unwrap();

        let mut maker = make_margin(0x32, 0x3232, 50_000_000_000);
        let tick_200 = (200i64 - slab.header.base_global_tick) as u16;
        let tick_225 = (225i64 - slab.header.base_global_tick) as u16;

        // Place RPI Bid @ $200 for 20 lots ($40 notional)
        let rpi_bid_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 20,
                client_id: 2001,
                flags: ORDER_FLAG_POST_ONLY | meridian_core::state::ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Place RPI Ask @ $225 (+12.5% above $200 mark, inside band) for 100 lots @ lot_size = 1_000 (0.001 SOL)
        mkt.lot_size_micro_usdc = 1_000; // $0.20/lot at $200 mark, $0.225/lot at $225 ask
        let rpi_ask_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_225,
                qty_lots: 100, // $20 mark-capped notional (>= $10)
                client_id: 2002,
                flags: ORDER_FLAG_POST_ONLY | meridian_core::state::ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // `[R3-P2-1]` (b): Far-OTM ask-price cap on `0x12` RPI reduction!
        // Reducing 100 -> 45 lots @ $225 ask: raw notional = 45 * $225 * 0.001 = $10.125 (>= $10),
        // but mark-capped notional = 45 * $200 * 0.001 = $9.00 < $10.00 -> MUST REJECT!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: rpi_ask_slot,
                    new_qty_lots: 45,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // Reducing 100 -> 50 lots @ $225 ask: mark-capped notional = 50 * $200 * 0.001 = $10.00 -> MUST SUCCEED!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: rpi_ask_slot,
                    new_qty_lots: 50,
                },
            )
            .unwrap(),
            50
        );

        // `[R3-P2-1]` (a): Fractional `lot_size_micro_usdc = 10_000` ($2/lot) on `0x12` RPI reduction!
        mkt.lot_size_micro_usdc = 10_000;
        // 4 lots * $200 * 0.01 = $8.00 < $10.00 -> MUST REJECT (without lot_sz scaling, 4 * $200 = $800 passed!)
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: rpi_bid_slot,
                    new_qty_lots: 4,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // Place non-RPI static Ask @ $225 for 200 lots ($40 mark-capped notional @ lot_size = 1_000)
        mkt.lot_size_micro_usdc = 1_000;
        let dust_ask_slot = place_maker_order(
            &global,
            now_ts,
            &mut mkt,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_225,
                qty_lots: 200,
                client_id: 2003,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // `[R3-P1-1]`: Enable slab dust pressure (`>= 384` active orders)
        slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;
        // Reducing 200 -> 115 lots @ $225 ask: raw notional = 115 * $225 * 0.001 = $25.875 (>= $25),
        // but mark-capped notional = 115 * $200 * 0.001 = $23.00 < $25.00 -> MUST REJECT!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: dust_ask_slot,
                    new_qty_lots: 115,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // Reducing 200 -> 125 lots @ $225 ask: mark-capped notional = 125 * $200 * 0.001 = $25.00 -> MUST SUCCEED!
        assert_eq!(
            reduce_order_qty(
                &mut mkt,
                &mut slab,
                &mut maker,
                &ReduceOrderArgs {
                    order_slot_idx: dust_ask_slot,
                    new_qty_lots: 125,
                },
            )
            .unwrap(),
            75
        );

        // `[R3-P1-1]` & `[R3-P2-1]` `PROB_WEIGHTED` Perp: omitting `extra_markets` on static RPI OR
        // static dust-pressure order MUST return `MissingMarketState`!
        let mut event_mkt = alloc_pod::<MarketState>();
        event_mkt.market_id = 99;
        event_mkt.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
        event_mkt.mark_price_q64 =
            AlignedI128::from_i128((meridian_math::ONE_Q64 * 5_000) / 10_000); // 50% prob => live mark = $100
        mkt.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);
        mkt.set_equation_config(0, meridian_math::equation::EQ_OP_PROB_WEIGHTED, 99, 0);

        // Static non-RPI order under dust pressure without `event_mkt` -> MissingMarketState!
        assert_eq!(
            reduce_order_qty_with_markets(
                &mut mkt,
                &mut slab,
                &mut maker,
                &[],
                &ReduceOrderArgs {
                    order_slot_idx: dust_ask_slot,
                    new_qty_lots: 120,
                },
            )
            .unwrap_err(),
            MeridianError::MissingMarketState
        );

        // Static RPI order (even below dust pressure!) without `event_mkt` -> MissingMarketState!
        slab.header.active_order_count = 10;
        assert_eq!(
            reduce_order_qty_with_markets(
                &mut mkt,
                &mut slab,
                &mut maker,
                &[],
                &ReduceOrderArgs {
                    order_slot_idx: rpi_ask_slot,
                    new_qty_lots: 48,
                },
            )
            .unwrap_err(),
            MeridianError::MissingMarketState
        );

        // Passing `event_mkt` (live mark = $100 => 48 * $100 * 0.001 = $4.80 < $10) -> InvalidLeverageParameters!
        assert_eq!(
            reduce_order_qty_with_markets(
                &mut mkt,
                &mut slab,
                &mut maker,
                &[&event_mkt],
                &ReduceOrderArgs {
                    order_slot_idx: rpi_ask_slot,
                    new_qty_lots: 48,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // With `scale_exp = 2` (`index_price_q64` ALREADY stores pre-scaled `raw * 10^2` = $200):
        // live mark MUST remain $100 (NO `10^2` double-scaling to $10,000!), so 48 lots ($4.80 < $10)
        // STILL rejects instead of falsely passing at $480!
        mkt.set_equation_config(0, meridian_math::equation::EQ_OP_PROB_WEIGHTED, 99, 2);
        assert_eq!(
            reduce_order_qty_with_markets(
                &mut mkt,
                &mut slab,
                &mut maker,
                &[&event_mkt],
                &ReduceOrderArgs {
                    order_slot_idx: rpi_ask_slot,
                    new_qty_lots: 48,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
    }
}

/// `[Adv P1-1]` & `[Adv P1-2]`:
/// - `[Adv P1-1]`: A pre-graduation slashed & flat micro-slab Perp MUST reject `0x47:1`
///   (`MICRO_ACTION_CLAIM_CREATOR_FEES`) while still LIVE (`is_micro_slab_pre_grad()`), forcing
///   the creator through `MICRO_ACTION_RECLAIM_BOND` (`MICRO_FLAG_WIND_DOWN` + `REDUCE_ONLY`) first.
/// - `[Adv P1-2]`: Once wound down and completely flat (`OI == 0`, `active_order_count == 0`,
///   `micro_iso_unbacked_micro == 0`, `micro_iso_pool_micro <= funding_dust`), `0x04`
///   (`GOV_ACTION_SWEEP_PROTOCOL_FEES` via `update_global_config_with_slab`) sweeps positive
///   conservative funding rounding dust (`net_funding_escrow_micro > 0`) at exact `0` micro-USDC
///   conservation drift and zero `protocol_usdc_float` over-debit, unbricking `0x09` slab rent closure!
#[test]
fn test_adv_p1_1_and_p1_2_slashed_live_fee_drain_and_funding_dust_rent_unbrick() {
    let t0 = 1_760_000_000i64;
    let mut global = setup_global(t0);
    global.add_protocol_usdc_float_micro(100_000_000); // $100 Core baseline float
    let mut timelock = alloc_pod::<GovernanceTimelock>();
    let mut mkt = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<OrderbookSlab>();

    let mut creator = make_margin(0xC1, 0x5500_0001, 50_000_000_000);
    let mut maker = make_margin(0xC2, 0x5500_0002, 50_000_000_000);
    let mut taker = make_margin(0xC3, 0x5500_0003, 50_000_000_000);
    let init_total_usdc: i128 = (creator.usdc_balance_micro as i128)
        + (maker.usdc_balance_micro as i128)
        + (taker.usdc_balance_micro as i128);

    let init_args = InitMarketArgs {
        market_id: 0x8055,
        instrument_kind: INSTRUMENT_LINEAR_PERP,
        risk_group_id: 2,
        resolution_kind: RESOLUTION_PERPETUAL,
        comparison_op: 0,
        bump: 201,
        vault_bump: 200,
        slab_bump: 199,
        _pad0: [0; 3],
        pyth_lazer_feed_id: 78,
        base_taker_fee_bps: 20,
        base_maker_rebate_bps: 0,
        amm_f_base_bps: 10,
        init_mark_prob_or_price_bps: 100,
        lot_size_micro_usdc: 1_000_000,
        expiry_ts_s: 0,
        parametric_strike_micro_usdc: 0,
        amm_initial_l_lots: 0,
        init_d_eff_micro_usdc: 0,
        resolution_spec_hash: [0u8; 32],
    };
    meridian_core::init_market_and_slab_full(
        &mut global,
        &mut mkt,
        &mut slab,
        [81u8; 32],
        [82u8; 32],
        [83u8; 32],
        [0u8; 32],
        t0,
        &init_args,
        None,
        None,
        None,
        None,
        None,
        Some((
            meridian_core::MicroSlabInitExt {
                bond_micro_usdc: meridian_core::MICRO_MIN_BOND_MICRO_USDC,
                creator_subaccount_id: 0,
                _pad: [0; 6],
            },
            &mut creator,
            &[],
        )),
    )
    .expect("init pre-grad micro perp");
    mkt.d_eff_micro_usdc = 500_000_000_000;
    mkt.d_raw_last_micro_usdc = 500_000_000_000;

    // 1. Open 100 lots @ $100 (accrues Layer-2 creator fees + protocol fees)
    let tick_100 = (100 - slab.header.base_global_tick) as u16;
    place_maker_order_with_markets(
        &global,
        t0 + 5,
        &mut mkt,
        &mut slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 0,
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 100,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("open ask");
    let mut mkrs_open: [&mut MarginAccount; 1] = [&mut *maker];
    execute_hybrid_trade_with_markets(
        &global,
        t0 + 5,
        &mut mkt,
        &mut slab,
        &mut taker,
        &mut mkrs_open,
        &[],
        &HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 100,
            tif: meridian_core::TIF_FILL_OR_KILL,
        },
    )
    .expect("open fill");
    assert!(slab.header.micro_creator_fee_accrued_micro() > 0);
    assert_eq!(mkt.open_interest_lots, 100);

    // 2. Accrue fractional funding (`10.0625` micro/lot => long pays ceil = 1007, short receives floor = 1006,
    //    leaving exact `+1` micro-USDC conservative funding rounding dust in `net_funding_escrow_micro`)
    let delta_cum_q64: i128 = (10i128 << 64) + (1i128 << 60);
    mkt.cum_funding_long_q64 = AlignedI128::from_i128(delta_cum_q64);
    mkt.cum_funding_short_q64 = AlignedI128::from_i128(-delta_cum_q64);

    // Close 100 lots @ $100 -> settles funding on both legs and flattens OI to 0
    place_maker_order_with_markets(
        &global,
        t0 + 10,
        &mut mkt,
        &mut slab,
        &mut maker,
        &[],
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: tick_100,
            qty_lots: 100,
            client_id: 2,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .expect("close bid");
    let mut mkrs_close: [&mut MarginAccount; 1] = [&mut *maker];
    execute_hybrid_trade_with_markets(
        &global,
        t0 + 10,
        &mut mkt,
        &mut slab,
        &mut taker,
        &mut mkrs_close,
        &[],
        &HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: tick_100,
            max_lots: 100,
            tif: meridian_core::TIF_FILL_OR_KILL,
        },
    )
    .expect("close fill");
    assert_eq!(mkt.open_interest_lots, 0);
    assert_eq!(slab.header.active_order_count, 0);
    assert_eq!(mkt.net_funding_escrow_micro(), 1);
    assert_eq!(slab.header.micro_iso_pool_micro(), 1_007);
    let creator_fees_before_slash = slab.header.micro_creator_fee_accrued_micro();
    assert!(creator_fees_before_slash > 0);

    // 3. Simulate a $0.01 conservation-preserving bad-debt slash on the bond (`MICRO_FLAG_BOND_SLASHED` set
    //    while market stays LIVE & pre-grad, NOT wound down) and let `maker` claim all isolated PnL (`11_006`)
    let maker_p_idx = maker
        .perp_positions
        .iter()
        .position(|p| p.is_active != 0 && p.market_id == mkt.market_id)
        .expect("maker funding escrow slot");
    assert_eq!(maker.perp_positions[maker_p_idx].realized_pnl_micro, 1_006);
    maker.perp_positions[maker_p_idx].realized_pnl_micro += 10_000;
    slab.header.set_micro_iso_unbacked_micro(10_000);
    meridian_core::run_micro_slab_waterfall(&mut mkt, &mut slab.header, t0 + 15);
    assert_ne!(
        slab.header.micro_isolation_flags() & meridian_core::MICRO_FLAG_BOND_SLASHED,
        0
    );
    assert!(mkt.is_micro_slab_pre_grad());
    assert!(!mkt.is_micro_slab_wind_down());
    assert_eq!(mkt.market_status, meridian_core::MARKET_STATUS_ACTIVE);
    assert_eq!(slab.header.micro_iso_unbacked_micro(), 0);
    assert_eq!(slab.header.micro_iso_pool_micro(), 11_007);

    let maker_owner = maker.owner;
    let settled_iso = meridian_core::manage_micro_slab(
        t0 + 16,
        &global,
        &mut mkt,
        &mut slab,
        &maker_owner,
        Some(&mut maker),
        None,
        &[],
        &ManageMicroSlabArgs {
            action: meridian_core::MICRO_ACTION_SETTLE_ISOLATED_PNL,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
    )
    .expect("maker claims isolated pnl");
    assert_eq!(settled_iso, 11_006);
    assert_eq!(slab.header.micro_iso_pool_micro(), 1); // exact funding rounding dust remains

    // 4. [Adv P1-1]: Pre-grad slashed & flat micro-slab MUST STILL REJECT `CLAIM_CREATOR_FEES` while LIVE!
    let creator_owner = creator.owner;
    let claim_args = ManageMicroSlabArgs {
        action: meridian_core::MICRO_ACTION_CLAIM_CREATOR_FEES,
        _pad: [0; 7],
        amount_micro_usdc: 0,
    };
    let reclaim_args = ManageMicroSlabArgs {
        action: MICRO_ACTION_RECLAIM_BOND,
        _pad: [0; 7],
        amount_micro_usdc: 0,
    };
    assert_eq!(
        meridian_core::manage_micro_slab(
            t0 + 20,
            &global,
            &mut mkt,
            &mut slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &claim_args,
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );
    assert_eq!(
        slab.header.micro_creator_fee_accrued_micro(),
        creator_fees_before_slash
    );

    // Creator MUST wind down via `MICRO_ACTION_RECLAIM_BOND` first -> sets `WIND_DOWN | REDUCE_ONLY`
    let reclaimed = meridian_core::manage_micro_slab(
        t0 + 21,
        &global,
        &mut mkt,
        &mut slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &reclaim_args,
    )
    .expect("reclaim bond winds down slashed flat pre-grad perp");
    assert_eq!(reclaimed, meridian_core::MICRO_MIN_BOND_MICRO_USDC - 10_000);
    assert!(mkt.is_micro_slab_wind_down());
    assert_eq!(mkt.market_status, MARKET_STATUS_REDUCE_ONLY);
    assert_ne!(
        slab.header.micro_isolation_flags() & meridian_core::MICRO_FLAG_BOND_RECLAIMED,
        0
    );

    // Now post-wind-down `CLAIM_CREATOR_FEES` succeeds cleanly!
    let claimed = meridian_core::manage_micro_slab(
        t0 + 22,
        &global,
        &mut mkt,
        &mut slab,
        &creator_owner,
        Some(&mut creator),
        None,
        &[],
        &claim_args,
    )
    .expect("claim creator fees after wind-down");
    assert_eq!(claimed, creator_fees_before_slash);
    assert_eq!(slab.header.micro_creator_fee_accrued_micro(), 0);

    // 5. [Adv P1-2]: Sweep protocol fees + positive funding rounding dust via `0x04` at exact 0 drift!
    let admin_pk = global.admin_authority;
    let sweep_all_args = UpdateGlobalConfigArgs {
        action: meridian_core::GOV_ACTION_SWEEP_PROTOCOL_FEES,
        slot_idx: 0,
        u8_arg: 0,
        timelock_bump: 250,
        _pad: [0; 4],
        amount_or_delay: 0,
        pubkey_arg: [0; 32],
    };

    // Mismatched slab MUST reject with InvalidDiscriminator
    let mut wrong_slab = alloc_pod::<OrderbookSlab>();
    wrong_slab.header.market_id = 999;
    assert_eq!(
        meridian_core::update_global_config_with_slab(
            &mut global,
            &mut timelock,
            admin_pk,
            t0 + 25,
            Some(&mut mkt),
            None,
            Some(&mut wrong_slab),
            &sweep_all_args,
        ),
        Err(MeridianError::InvalidDiscriminator)
    );

    // Sweeping WITHOUT `opt_slab` sweeps only protocol_fee, leaving `+1` funding dust bricking rent close!
    let expected_prot_fee = mkt.protocol_fee_micro_usdc();
    assert!(expected_prot_fee > 0);
    let swept_prot = update_global_config(
        &mut global,
        &mut timelock,
        admin_pk,
        t0 + 26,
        Some(&mut mkt),
        None,
        &sweep_all_args,
    )
    .expect("sweep protocol fee without slab");
    assert_eq!(swept_prot, expected_prot_fee);
    assert_eq!(mkt.protocol_fee_micro_usdc(), 0);
    assert_eq!(mkt.net_funding_escrow_micro(), 1);
    assert_eq!(slab.header.micro_iso_pool_micro(), 1);
    assert_eq!(
        validate_close_market_and_slab(&mkt, &slab),
        Err(MeridianError::MarketNotActive)
    );

    // If `micro_iso_pool_micro > funding_dust` (unclaimed winner escrow), sweep MUST reject!
    slab.header.set_micro_iso_pool_micro(2);
    assert_eq!(
        meridian_core::update_global_config_with_slab(
            &mut global,
            &mut timelock,
            admin_pk,
            t0 + 27,
            Some(&mut mkt),
            None,
            Some(&mut slab),
            &sweep_all_args,
        ),
        Err(MeridianError::InsufficientVaultLiquidity)
    );
    slab.header.set_micro_iso_pool_micro(1);

    // Sweeping WITH `opt_slab` drains the exact `+1` funding dust & zeroes `micro_iso_pool_micro`
    let pre_net_vault = mkt.net_vault_usdc_micro();
    assert_eq!(pre_net_vault, 1);
    let swept_dust = meridian_core::update_global_config_with_slab(
        &mut global,
        &mut timelock,
        admin_pk,
        t0 + 28,
        Some(&mut mkt),
        None,
        Some(&mut slab),
        &sweep_all_args,
    )
    .expect("sweep funding rounding dust");
    assert_eq!(swept_dust, 1);
    assert_eq!(mkt.net_funding_escrow_micro(), 0);
    assert_eq!(slab.header.micro_iso_pool_micro(), 0);
    assert_eq!(mkt.net_vault_usdc_micro(), 0);
    assert_eq!(mkt.net_vault_usdc_micro_with_slab(&slab.header), 0);
    // Pre-grad fees & funding dust NEVER over-debit `global.protocol_usdc_float`!
    assert_eq!(global.protocol_usdc_float_micro(), 100_000_000);

    // Exact 0 micro-USDC conservation drift across margins + treasury sweep + market/slab vault!
    let treasury_swept: i128 = (swept_prot as i128) + (swept_dust as i128);
    let final_total_usdc: i128 = (creator.usdc_balance_micro as i128)
        + (maker.usdc_balance_micro as i128)
        + (taker.usdc_balance_micro as i128)
        + treasury_swept
        + (mkt.net_vault_usdc_micro_with_slab(&slab.header) as i128);
    assert_eq!(
        final_total_usdc, init_total_usdc,
        "[Adv P1-2] Funding-dust sweep MUST have EXACT 0 micro-USDC conservation drift!"
    );

    // `0x09 CloseAccountRent` (`CLOSE_TARGET_MARKET_AND_SLAB`) now passes cleanly to reclaim ~0.92 SOL!
    validate_close_market_and_slab(&mkt, &slab).expect("0x09 slab rent close unbricked");
}

#[test]
fn phase2_tranche_vault_progressive_tvl_cap_enforcement() {
    use meridian_core::stage2_state::{TrancheVaultState, TRANCHE_MUSD_SENIOR};
    use meridian_core::apply_tranche_deposit;

    let mut vault = alloc_pod::<TrancheVaultState>();
    vault.tranche_kind = TRANCHE_MUSD_SENIOR;
    vault.allow_deposit = 1;
    vault.share_epoch = 0;
    vault.active_mint_epoch = 0;
    vault.deposit_tvl_cap_micro = 0; // Uncapped by default

    // 1. Uncapped (`0`) accepts deposits cleanly
    let s1 = apply_tranche_deposit(&mut vault, 100_000_000, 1).expect("uncapped deposit");
    assert!(s1 > 0);
    assert_eq!(vault.realized_equity_micro, 100_000_000);

    // 2. Progressive TVL cap ($250): deposit to exact cap succeeds
    vault.deposit_tvl_cap_micro = 250_000_000;
    let s2 = apply_tranche_deposit(&mut vault, 150_000_000, 1).expect("deposit up to exact cap");
    assert!(s2 > 0);
    assert_eq!(vault.realized_equity_micro, 250_000_000);
    let shares_at_cap = vault.total_shares.to_u128();

    // 3. Exceeding cap by $10 (>= MIN_TRANCHE_DEPOSIT_MICRO) rejects with `OiCapExceeded` (6003) and preserves state
    assert_eq!(
        apply_tranche_deposit(&mut vault, 10_000_000, 1),
        Err(MeridianError::OiCapExceeded)
    );
    assert_eq!(vault.realized_equity_micro, 250_000_000);
    assert_eq!(vault.total_shares.to_u128(), shares_at_cap);

    // 4. Raising cap to $500 unlocks subsequent deposits
    vault.deposit_tvl_cap_micro = 500_000_000;
    let s3 = apply_tranche_deposit(&mut vault, 100_000_000, 1).expect("deposit after cap raise");
    assert!(s3 > 0);
    assert_eq!(vault.realized_equity_micro, 350_000_000);

    // 5. Overflowing `realized_equity_micro + amount_micro` under a cap rejects with `MathOverflow`
    vault.deposit_tvl_cap_micro = u64::MAX;
    assert_eq!(
        apply_tranche_deposit(&mut vault, u64::MAX, 1),
        Err(MeridianError::MathOverflow)
    );

    // 6. Setting cap back to `0` restores uncapped deposits
    vault.deposit_tvl_cap_micro = 0;
    let s4 = apply_tranche_deposit(&mut vault, 10_000_000_000, 1).expect("re-uncapped deposit");
    assert!(s4 > 0);
    assert_eq!(vault.realized_equity_micro, 10_350_000_000);
}

#[test]
fn phase2_global_config_bam_ace_config_and_governance_action() {
    use meridian_core::{
        BAM_FLAG_ENABLED, BAM_FLAG_PRIORITY_REBATE, BAM_FLAG_REQUIRE_TIP_FLOOR,
        GOV_ACTION_SET_BAM_ACE_CONFIG, GOV_ACTION_TOGGLE_PAUSE, PAUSE_FLAG_NEW_ORDERS,
    };

    let t0 = 1_772_000_000i64;
    let mut global = setup_global(t0);
    let mut timelock = alloc_pod::<GovernanceTimelock>();
    let admin = global.admin_authority;
    let rogue = [0x99u8; 32];

    // Seed solvency float/borrow & user pause + dollar-scale flags to prove 0-collision storage
    global.set_total_borrowed_usdc_cents(12_345);
    global.set_protocol_usdc_float_cents(99_999);
    global.global_pause_flags = PAUSE_FLAG_NEW_ORDERS | GLOBAL_FLAG_FLOAT_DOLLAR_SCALE;

    let valid_flags = BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;
    let base_args = UpdateGlobalConfigArgs {
        action: GOV_ACTION_SET_BAM_ACE_CONFIG,
        slot_idx: 10, // maker_rebate_boost_bps == max 10 bps
        u8_arg: valid_flags,
        timelock_bump: 251,
        _pad: [0; 4],
        amount_or_delay: 250, // 250k lamports min tip floor
        pubkey_arg: [0; 32],
    };

    // 1. Non-admin caller MUST reject with UnauthorizedCaller
    assert_eq!(
        update_global_config(&mut global, &mut timelock, rogue, t0, None, None, &base_args),
        Err(MeridianError::UnauthorizedCaller)
    );
    assert_eq!(timelock.bam_ace_config_word(), 0);
    assert_eq!(global.bam_ace_tier_flags(), 0);

    // 2. `maker_rebate_boost_bps > 10` MUST reject with InvalidLeverageParameters
    let mut bad_boost = base_args;
    bad_boost.slot_idx = 11;
    assert_eq!(
        update_global_config(&mut global, &mut timelock, admin, t0, None, None, &bad_boost),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 3. Unknown BAM tier flag bit MUST reject with InvalidLeverageParameters
    let mut bad_flags = base_args;
    bad_flags.u8_arg = 0x80;
    assert_eq!(
        update_global_config(&mut global, &mut timelock, admin, t0, None, None, &bad_flags),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 4. Out-of-range `min_tip_lamports_k > u16::MAX` MUST reject with InvalidLeverageParameters
    let mut bad_tip = base_args;
    bad_tip.amount_or_delay = u64::from(u16::MAX) + 1;
    assert_eq!(
        update_global_config(&mut global, &mut timelock, admin, t0, None, None, &bad_tip),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // 5. Valid admin config persists into `GovernanceTimelock::_reserved[0]` and mirrors flags onto `GlobalConfig`
    let packed = update_global_config(&mut global, &mut timelock, admin, t0, None, None, &base_args)
        .expect("valid BAM ACE config");
    assert_eq!(packed, timelock.bam_ace_config_word());
    assert_eq!(timelock.bam_ace_tier_flags(), valid_flags);
    assert_eq!(timelock.bam_ace_maker_rebate_boost_bps(), 10);
    assert_eq!(timelock.bam_ace_min_tip_lamports_k(), 250);
    assert_eq!(timelock.bam_ace_min_tip_lamports(), 250_000);
    assert_eq!(global.bam_ace_tier_flags(), valid_flags);

    // 6. Maker rebate boost conservation bound (`taker_fee_bps >= |effective_maker_rebate_bps|`)
    assert_eq!(timelock.effective_bam_maker_rebate_bps(-2, 15), -12);
    assert_eq!(timelock.effective_bam_maker_rebate_bps(-2, 8), -8);

    // 7. `GOV_ACTION_TOGGLE_PAUSE` preserves BOTH `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE` AND mirrored BAM flags
    let unpause_args = UpdateGlobalConfigArgs {
        action: GOV_ACTION_TOGGLE_PAUSE,
        slot_idx: 0,
        u8_arg: 0,
        timelock_bump: 251,
        _pad: [0; 4],
        amount_or_delay: 0,
        pubkey_arg: [0; 32],
    };
    let _ = update_global_config(&mut global, &mut timelock, admin, t0 + 1, None, None, &unpause_args)
        .expect("toggle pause");
    assert_eq!(global.global_pause_flags & PAUSE_FLAG_NEW_ORDERS, 0);
    assert!(global.is_dollar_float_scale());
    assert_eq!(global.bam_ace_tier_flags(), valid_flags);

    // 8. Exact zero-collision with `GlobalConfig::_reserved[0..13]` solvency accounting
    assert_eq!(global.total_borrowed_usdc_cents(), 12_345);
    assert_eq!(global.protocol_usdc_float_cents(), 99_999);
}

#[test]
fn phase2_enable_dollar_scale_4_295b_conservation_and_zero_drift() {
    use meridian_core::{USDC_CENT_MICRO, USDC_DOLLAR_MICRO};

    let t0 = 1_772_000_000i64;
    let mut global = setup_global(t0);
    let mut timelock = alloc_pod::<GovernanceTimelock>();
    let admin = global.admin_authority;
    let rogue = [0x88u8; 32];

    // Default cent scale (`$0.01`)
    assert!(!global.is_dollar_float_scale());
    assert_eq!(global.usdc_float_unit_micro(), USDC_CENT_MICRO);
    global.add_protocol_usdc_float_micro(100_000_500_000); // $100,000.50
    assert_eq!(global.protocol_usdc_float_cents(), 10_000_050);
    assert_eq!(global.protocol_usdc_float_micro(), 100_000_500_000);

    let enable_args = UpdateGlobalConfigArgs {
        action: GOV_ACTION_ENABLE_DOLLAR_SCALE,
        slot_idx: 0,
        u8_arg: 0,
        timelock_bump: 251,
        _pad: [0; 4],
        amount_or_delay: 0,
        pubkey_arg: [0; 32],
    };

    // 1. Non-admin MUST reject
    assert_eq!(
        update_global_config(&mut global, &mut timelock, rogue, t0, None, None, &enable_args),
        Err(MeridianError::UnauthorizedCaller)
    );

    // 2. Open borrowed USDC (`total_borrowed > 0`) MUST reject scale switch to keep 0-drift
    global
        .reconcile_borrowed_usdc_cents(0, 500, true)
        .expect("borrow $5 in cent scale");
    assert_eq!(
        update_global_config(&mut global, &mut timelock, admin, t0, None, None, &enable_args),
        Err(MeridianError::UnauthorizedCaller)
    );
    global
        .reconcile_borrowed_usdc_cents(500, 0, true)
        .expect("repay $5 in cent scale");
    assert_eq!(global.total_borrowed_usdc_cents(), 0);

    // 3. Upgrade to `$1.00` dollar scale ($4.295B ceiling) floors fractional cents conservatively
    let unit = update_global_config(&mut global, &mut timelock, admin, t0, None, None, &enable_args)
        .expect("enable dollar scale");
    assert_eq!(unit, USDC_DOLLAR_MICRO);
    assert!(global.is_dollar_float_scale());
    assert_eq!(global.protocol_usdc_float_cents(), 100_000);
    assert_eq!(global.protocol_usdc_float_micro(), 100_000_000_000);

    // 4. Idempotent second invocation does NOT re-divide float
    let unit2 = update_global_config(&mut global, &mut timelock, admin, t0 + 1, None, None, &enable_args)
        .expect("idempotent dollar scale");
    assert_eq!(unit2, USDC_DOLLAR_MICRO);
    assert_eq!(global.protocol_usdc_float_cents(), 100_000);

    // 5. Credit $2.0B float (46x beyond the legacy $42.95M cent cap) & verify 80% borrow solvency + 0-drift
    global.add_protocol_usdc_float_micro(2_000_000_000_000_000);
    assert_eq!(global.protocol_usdc_float_micro(), 2_000_100_000_000_000);

    let per_acct_cents: u32 = 3_000_000_000; // $30M per MarginAccount (fits u32 cents)
    for _ in 0..50 {
        global
            .reconcile_borrowed_usdc_cents(0, per_acct_cents, true)
            .expect("$30M borrow within 80% of $2.0001B float");
    }
    assert_eq!(global.total_borrowed_usdc_cents(), 1_500_000_000); // $1.5B borrowed
    assert_eq!(global.total_borrowed_usdc_micro(), 1_500_000_000_000_000);

    // Exceeding 80% cap ($1.60008B) MUST reject with InsufficientVaultLiquidity
    // Borrow 3 more accounts ($90M -> $1.59B OK), then 4th ($1.62B -> reject!)
    for _ in 0..3 {
        global
            .reconcile_borrowed_usdc_cents(0, per_acct_cents, true)
            .expect("borrow up to $1.59B");
    }
    assert_eq!(
        global.reconcile_borrowed_usdc_cents(0, per_acct_cents, true),
        Err(MeridianError::InsufficientVaultLiquidity)
    );

    // Repay all 53 accounts -> exact 0-drift reconciliation
    for _ in 0..53 {
        global
            .reconcile_borrowed_usdc_cents(per_acct_cents, 0, false)
            .expect("repay $30M");
    }
    assert_eq!(global.total_borrowed_usdc_cents(), 0);
    assert_eq!(global.total_borrowed_usdc_micro(), 0);

    // 6. Telescoping sub-dollar fee float credits accumulate cleanly without flooring to 0
    let pre_float_units = global.protocol_usdc_float_cents();
    global.add_protocol_fee_float_telescoping(0, 300_000);
    global.add_protocol_fee_float_telescoping(300_000, 600_000);
    global.add_protocol_fee_float_telescoping(600_000, 900_000);
    global.add_protocol_fee_float_telescoping(900_000, 1_200_000);
    assert_eq!(global.protocol_usdc_float_cents(), pre_float_units + 1);
}
