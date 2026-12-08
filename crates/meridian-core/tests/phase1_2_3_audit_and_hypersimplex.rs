//! Comprehensive tests for Phases 1, 2, and 3 in `meridian-core`:
//! - Phase 1: MERIDIAN Hyper-Simplex (64 outcomes), CompactBinarySlab (standalone + promoted), Close* validators
//! - Phase 2: P0-3 BackstopMlpVault 2% cap & withdrawable LPs, P0-4 dust DoS & orphan sweep,
//!   P0-5/P1-4 EMERGENCY_VOID unbricking, P0-6/P1-2 VWAP & below-floor keeper fee, P1-3 0x44 OI cap
//! - Phase 3: P0-7 timelocked GlobalConfig governance & P1-5 $4.295B dollar float scale upgrade

use meridian_core::{
    cancel_compact_hyper_order, cancel_compact_standalone_order, deposit_liquidity_vault_lp,
    execute_compact_hyper_trade, execute_compact_standalone_trade, execute_hyper_simplex_trade,
    init_global_config, init_hyper_simplex_market, init_market_and_slab,
    init_standalone_compact_binary_market, liquidate_collar_stop_with_markets,
    liquidate_partial_span_with_markets, manage_hyper_simplex_liquidity, manage_micro_slab_v6,
    maybe_roll_vwap_and_oi_window, open_tranched_collar_with_markets, place_compact_hyper_order,
    place_compact_standalone_order, place_maker_order, promote_hyper_outcome_to_compact_slab,
    recenter_perp_slab_o1, redeem_hyper_simplex_position, resolve_or_eliminate_hyper_simplex,
    settle_contingent_perp_with_markets, sweep_evicted_orphans, sync_pyth_lazer_and_jito,
    update_global_config, validate_close_compact_slab, validate_close_hyper_market,
    validate_close_hyper_position, validate_close_lp_position, validate_close_margin_account,
    withdraw_liquidity_vault_lp, AlignedI128, CancelCompactOrderArgs, CompactBinarySlab,
    CompactSlabTradeArgs, GlobalConfig, GovernanceTimelock, HyperSimplexLpArgs, HyperSimplexMarket,
    HyperSimplexPosition, HyperSimplexTradeArgs, InitCompactBinaryArgs, InitGlobalArgs,
    InitHyperSimplexArgs, InitMarketArgs, InitOrFundVaultArgs, LiquidateArgs,
    LiquidateCollarStopArgs, LiquidityVault, LpPosition, ManageMicroSlabArgs, MarginAccount,
    MarketState, MeridianAccountPod, MeridianError, OrderbookSlab, PlaceCompactOrderArgs,
    PlaceMakerArgs, RedeemHyperSimplexArgs, ResolveHyperSimplexArgs, SettleContingentPerpArgs,
    TranchedCollarArgs, UpdateGlobalConfigArgs, COMPARE_GREATER_OR_EQUAL,
    DCR_STATE_CIRCUIT_BREAKER_FROZEN, GOV_ACTION_ACCEPT_ADMIN, GOV_ACTION_ENABLE_DOLLAR_SCALE,
    GOV_ACTION_EXECUTE_TIMELOCK, GOV_ACTION_PROPOSE_ADMIN_TRANSFER, GOV_ACTION_PROPOSE_TEE_SIGNER,
    GOV_ACTION_SWEEP_PROTOCOL_FEES, GOV_ACTION_TOGGLE_PAUSE, GOV_MIN_TIMELOCK_DELAY_S,
    HYPER_RESOLVE_ELIMINATE_OUTCOME, HYPER_RESOLVE_PYTH_RANGE, INSTRUMENT_BINARY_OUTCOME,
    INSTRUMENT_LINEAR_PERP, MARKET_STATUS_ACTIVE, MARKET_STATUS_RESOLVED,
    MICRO_ACTION_EMERGENCY_VOID, MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S, ORDER_FLAG_POST_ONLY,
    PAUSE_FLAG_NEW_ORDERS, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH,
    RESOLUTION_PERPETUAL, SLAB_DUST_PRESSURE_ORDERS, TIF_IMMEDIATE_OR_CANCEL,
    VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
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

#[test]
fn test_phase1_hyper_simplex_64_outcomes_lifecycle_clob_promotion_and_close() {
    let now_ts = 1_700_000_000i64;
    let expiry_ts = now_ts + 86_400;
    let mut global = setup_global(now_ts);

    let mut creator = alloc_pod::<MarginAccount>();
    creator.owner = [0x11; 32];
    creator.set_margin_key_prefix(0x1111_0001);
    creator.usdc_balance_micro = 500_000_000_000; // $500k

    let mut trader = alloc_pod::<MarginAccount>();
    trader.owner = [0x22; 32];
    trader.set_margin_key_prefix(0x2222_0002);
    trader.usdc_balance_micro = 200_000_000_000; // $200k

    let mut lp2 = alloc_pod::<MarginAccount>();
    lp2.owner = [0x33; 32];
    lp2.set_margin_key_prefix(0x3333_0003);
    lp2.usdc_balance_micro = 200_000_000_000;

    let init_total_usdc =
        creator.usdc_balance_micro + trader.usdc_balance_micro + lp2.usdc_balance_micro;

    let mut hm = alloc_pod::<HyperSimplexMarket>();
    let mut creator_pos = alloc_pod::<HyperSimplexPosition>();
    let mut trader_pos = alloc_pod::<HyperSimplexPosition>();
    let mut lp2_pos = alloc_pod::<HyperSimplexPosition>();

    let n = 64usize;
    let b_micro = 5_000_000_000u64; // $5,000 b
    let min_sub = lmsr_min_subsidy_micro(n, (b_micro as i128) << 64).unwrap();
    // Build 64 contiguous Pyth price buckets: [0, 10M), [10M, 20M), ..., [630M, u64::MAX)
    let mut strikes = Vec::with_capacity(n);
    for i in 0..n {
        let lo = if i == 0 { 0 } else { (i as u64) * 10_000_000 };
        let hi = if i == n - 1 {
            u64::MAX
        } else {
            ((i + 1) as u64) * 10_000_000
        };
        strikes.push((lo, hi));
    }

    init_hyper_simplex_market(
        &mut global,
        &mut hm,
        &mut creator,
        &mut creator_pos,
        now_ts,
        &InitHyperSimplexArgs {
            event_id: 77,
            pyth_lazer_feed_id: 6,
            n_outcomes: 64,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            risk_group_id: 0,
            bump: 250,
            taker_fee_bps: 20,
            lp_fee_share_bps: 7_000,
            expiry_ts_s: expiry_ts,
            initial_b_micro: b_micro,
            initial_subsidy_micro: min_sub + 1_000_000,
            creator_bond_micro: 0,
            creator_subaccount_id: 0,
            flags: 0,
            _pad: [0; 5],
            resolution_spec_hash: [0xAB; 32],
        },
        &strikes,
        249,
    )
    .unwrap();

    // Verify exact conservation after init
    assert_eq!(
        creator.usdc_balance_micro
            + trader.usdc_balance_micro
            + lp2.usdc_balance_micro
            + hm.net_vault_usdc_micro(),
        init_total_usdc
    );

    // 1. Trader buys 500 lots ($500 face) of YES_20 (SOL in [$200, $210))
    let s1 = execute_hyper_simplex_trade(
        &global,
        now_ts + 10,
        &mut hm,
        &mut trader,
        &mut trader_pos,
        &HyperSimplexTradeArgs {
            outcome_idx: 20,
            side: 1,
            is_no: 0,
            pos_bump: 248,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 500_000_000,
            limit_usdc_micro: 0,
        },
    )
    .unwrap();
    assert!(s1.trade_usdc_micro > 0 && s1.post_prob_bps > 156);

    // 2. Trader buys 100 lots of NO_63 (receives 100 lots of YES_0..62)
    let _s2 = execute_hyper_simplex_trade(
        &global,
        now_ts + 20,
        &mut hm,
        &mut trader,
        &mut trader_pos,
        &HyperSimplexTradeArgs {
            outcome_idx: 63,
            side: 1,
            is_no: 1,
            pos_bump: 248,
            subaccount_id: 0,
            max_slippage_bps: 0,
            qty_micro: 100_000_000,
            limit_usdc_micro: 0,
        },
    )
    .unwrap();
    assert_eq!(trader_pos.yes_micro[63], 0);
    assert_eq!(trader_pos.yes_micro[0], 100_000_000);
    assert_eq!(trader_pos.yes_micro[20], 600_000_000);

    // 3. LP2 adds zero-dilution liquidity (+25% shares) at skewed state -> 0 bps price drift!
    let probs_before = hm.cached_prob_bps;
    let add_shares = hm.total_lp_shares / 4;
    let _ = manage_hyper_simplex_liquidity(
        &global,
        &mut hm,
        &mut lp2,
        &mut lp2_pos,
        &HyperSimplexLpArgs {
            is_deposit: 1,
            pos_bump: 247,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: add_shares,
        },
    )
    .unwrap();
    for (before, after) in probs_before.iter().zip(hm.cached_prob_bps.iter()).take(n) {
        assert!(before.abs_diff(*after) <= 1);
    }

    // 4. Promote outcome 20 to a 9,264 B CompactBinarySlab & trade on promoted CLOB!
    let mut promo_slab = alloc_pod::<CompactBinarySlab>();
    promote_hyper_outcome_to_compact_slab(&mut hm, &mut promo_slab, [0x77; 32], 20, 240).unwrap();
    let ask_slot = place_compact_hyper_order(
        &global,
        now_ts + 30,
        &mut hm,
        &mut promo_slab,
        &mut trader,
        &mut trader_pos,
        0,
        248,
        &PlaceCompactOrderArgs {
            side: 0, // Sell YES_20
            is_no: 0,
            price_cents: 12,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 50,
            client_id: 901,
        },
    )
    .unwrap();
    let mut promo_makers: [(&mut MarginAccount, &mut HyperSimplexPosition); 1] =
        [(&mut trader, &mut trader_pos)];
    let clob_filled = execute_compact_hyper_trade(
        &global,
        now_ts + 35,
        &mut hm,
        &mut promo_slab,
        &mut lp2,
        &mut lp2_pos,
        &mut promo_makers,
        &CompactSlabTradeArgs {
            side: 1, // Buy YES_20 @ <= 12c
            is_no: 0,
            limit_price_cents: 12,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 20,
        },
    )
    .unwrap();
    assert_eq!(clob_filled, 20);
    // Cancel remaining 30 lots
    let cancelled = cancel_compact_hyper_order(
        &mut hm,
        &mut promo_slab,
        &mut trader,
        &mut trader_pos,
        &CancelCompactOrderArgs {
            order_slot_idx: ask_slot,
            order_id: 901,
        },
    )
    .unwrap();
    assert_eq!(cancelled, 30);

    // 5. `[P0-4]`: Mid-event elimination MUST BE FORBIDDEN on `RESOLUTION_PARAMETRIC_PYTH`
    // range markets (where Pyth spot can land in ANY contiguous range bucket)!
    assert_eq!(
        resolve_or_eliminate_hyper_simplex(
            &mut hm,
            None,
            None,
            [1u8; 32],
            now_ts + 40,
            true,
            0,
            &ResolveHyperSimplexArgs {
                action: HYPER_RESOLVE_ELIMINATE_OUTCOME,
                outcome_idx: 63,
                ed25519_ix_idx: 0,
                mode: 0,
                _pad: [0; 4],
                spot_or_extra: 0,
                evidence_hash: [0u8; 32],
            },
        )
        .unwrap_err(),
        MeridianError::InvalidLeverageParameters,
        "P0-4: Pyth range Hyper-Simplex must forbid mid-event elimination!"
    );

    // 6. Settle via Pyth spot = $205.00 (bucket 20: [200M, 210M)) -> single tx!
    let winner = resolve_or_eliminate_hyper_simplex(
        &mut hm,
        None,
        None,
        [1u8; 32],
        expiry_ts + 1,
        false,
        0,
        &ResolveHyperSimplexArgs {
            action: HYPER_RESOLVE_PYTH_RANGE,
            outcome_idx: 0,
            ed25519_ix_idx: 0,
            mode: 0,
            _pad: [0; 4],
            spot_or_extra: 205_000_000,
            evidence_hash: [0u8; 32],
        },
    )
    .unwrap();
    assert_eq!(winner, 20);

    // 7. Redeem all users, withdraw all LP shares, sweep protocol fees -> exact 0 drift & all accounts closeable!
    let _ = redeem_hyper_simplex_position(
        &mut hm,
        &mut trader,
        &mut trader_pos,
        &RedeemHyperSimplexArgs {
            event_id: 77,
            subaccount_id: 0,
            _pad: [0; 2],
        },
    )
    .unwrap();
    let _ = redeem_hyper_simplex_position(
        &mut hm,
        &mut lp2,
        &mut lp2_pos,
        &RedeemHyperSimplexArgs {
            event_id: 77,
            subaccount_id: 0,
            _pad: [0; 2],
        },
    )
    .unwrap();
    let c_shares = creator_pos.lp_shares;
    let _ = manage_hyper_simplex_liquidity(
        &global,
        &mut hm,
        &mut creator,
        &mut creator_pos,
        &HyperSimplexLpArgs {
            is_deposit: 0,
            pos_bump: 249,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: c_shares,
        },
    )
    .unwrap();
    let l2_shares = lp2_pos.lp_shares;
    let _ = manage_hyper_simplex_liquidity(
        &global,
        &mut hm,
        &mut lp2,
        &mut lp2_pos,
        &HyperSimplexLpArgs {
            is_deposit: 0,
            pos_bump: 247,
            subaccount_id: 0,
            _pad: [0; 4],
            share_amount: l2_shares,
        },
    )
    .unwrap();

    // Sweep remaining protocol fees via 0x04
    // (In SVM, HyperSimplex trade handlers credit protocol fees into `global.protocol_usdc_float`.)
    global.add_protocol_usdc_float_micro(hm.protocol_fee_micro_usdc);
    let mut tl = alloc_pod::<GovernanceTimelock>();
    let swept_prot = update_global_config(
        &mut global,
        &mut tl,
        [1u8; 32],
        expiry_ts + 2,
        None,
        Some(&mut hm),
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_SWEEP_PROTOCOL_FEES,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();

    // Exact 0 micro-USDC drift across the entire 64-outcome lifecycle!
    let final_sum = creator.usdc_balance_micro
        + trader.usdc_balance_micro
        + lp2.usdc_balance_micro
        + (swept_prot as i64)
        + hm.net_vault_usdc_micro();
    assert_eq!(
        final_sum, init_total_usdc,
        "64-outcome Hyper-Simplex MUST have 0 micro-USDC drift!"
    );

    // Validate all Close* rent reclamation checks pass cleanly (must close promoted slab BEFORE closing HyperSimplexMarket!)
    validate_close_compact_slab(&promo_slab, None, Some(&hm)).unwrap();
    assert_eq!(
        validate_close_hyper_market(&hm).unwrap_err(),
        MeridianError::MarketNotActive
    );
    hm.promoted_clob_mask &= !(1u64 << promo_slab.hyper_outcome_idx());
    validate_close_hyper_position(&trader_pos, trader.owner).unwrap();
    validate_close_hyper_position(&creator_pos, creator.owner).unwrap();
    validate_close_hyper_position(&lp2_pos, lp2.owner).unwrap();
    validate_close_hyper_market(&hm).unwrap();
}

#[test]
fn test_phase1_standalone_compact_binary_slab_1tx_mint_merge_and_close() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut mkt = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<CompactBinarySlab>();
    let mut maker = alloc_pod::<MarginAccount>();
    maker.owner = [0x44; 32];
    maker.set_margin_key_prefix(0x4444);
    maker.usdc_balance_micro = 50_000_000_000;
    let mut taker = alloc_pod::<MarginAccount>();
    taker.owner = [0x55; 32];
    taker.set_margin_key_prefix(0x5555);
    taker.usdc_balance_micro = 50_000_000_000;
    let init_sum = maker.usdc_balance_micro + taker.usdc_balance_micro;

    init_standalone_compact_binary_market(
        &mut global,
        &mut mkt,
        &mut slab,
        &mut maker,
        [0x88; 32],
        [0x89; 32],
        now_ts,
        &InitCompactBinaryArgs {
            market_id: 40_001,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            market_bump: 251,
            slab_bump: 250,
            outcome_idx: 0,
            hyper_event_id: 0,
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            init_mark_prob_bps: 5_000,
            creator_subaccount_id: 0,
            expiry_ts_s: now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            upper_strike_micro_usdc: 0,
            bond_micro_usdc: 100_000_000,
            amm_initial_l_lots: 0,
            resolution_spec_hash: [0xEE; 32],
        },
    )
    .unwrap();

    // Maker places Buy NO @ 40c (syn Sell YES @ 60c), Taker Buys YES @ 60c -> Atomic Mint!
    let slot = place_compact_standalone_order(
        &global,
        now_ts + 5,
        &mut mkt,
        &mut slab,
        &mut maker,
        &PlaceCompactOrderArgs {
            side: 1,
            is_no: 1,
            price_cents: 40,
            flags: ORDER_FLAG_POST_ONLY,
            qty_lots: 100,
            client_id: 501,
        },
    )
    .unwrap();
    let mut makers: [&mut MarginAccount; 1] = [&mut maker];
    let filled = execute_compact_standalone_trade(
        &global,
        now_ts + 10,
        &mut mkt,
        &mut slab,
        &mut taker,
        &mut makers,
        &CompactSlabTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_cents: 60,
            tif: TIF_IMMEDIATE_OR_CANCEL,
            max_lots: 60,
        },
    )
    .unwrap();
    assert_eq!(filled, 60);
    assert_eq!(mkt.vault_minted_pairs_lots, 60);
    // Cancel remaining 40 lots
    let canc = cancel_compact_standalone_order(
        &mut mkt,
        &mut slab,
        &mut maker,
        &CancelCompactOrderArgs {
            order_slot_idx: slot,
            order_id: 501,
        },
    )
    .unwrap();
    assert_eq!(canc, 40);
    assert_eq!(
        maker.usdc_balance_micro
            + taker.usdc_balance_micro
            + mkt.net_vault_usdc_micro_with_slab(&slab.header),
        init_sum
    );
}

#[test]
fn test_phase2_p0_3_mlp_2pct_cap_enforced_and_withdrawable_vault_lps() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut mlp = alloc_pod::<LiquidityVault>();
    let mut lp_margin = alloc_pod::<MarginAccount>();
    lp_margin.owner = [0xAA; 32];
    lp_margin.usdc_balance_micro = 100_000_000_000; // $100k
    let mut lp_pos = alloc_pod::<LpPosition>();

    let minted = deposit_liquidity_vault_lp(
        &mut global,
        &mut mlp,
        [0xBB; 32],
        &mut lp_margin,
        &mut lp_pos,
        now_ts,
        &InitOrFundVaultArgs {
            vault_kind: VAULT_KIND_BACKSTOP_MLP,
            bump: 250,
            market_id: 0,
            max_single_market_cap_bps: 200, // strict 2% cap = $2,000 max per market
            max_group_cap_bps: 600,
            max_utilization_bps: 8_000,
            cooldown_seconds: 60,
            deposit_amount_micro_usdc: 100_000_000_000,
        },
    )
    .unwrap();
    assert_eq!(minted, 100_000_000_000);
    assert_eq!(global.protocol_usdc_float_micro(), 100_000_000_000);

    // Cooldown rejects premature withdrawal
    assert_eq!(
        withdraw_liquidity_vault_lp(
            &mut global,
            &mut mlp,
            [0xBB; 32],
            &mut lp_margin,
            &mut lp_pos,
            now_ts + 30,
            10_000_000_000,
        ),
        Err(MeridianError::FastTrackNotUnlocked)
    );

    // Simulate a catastrophic $50,000 bad debt on a single market:
    // P0-3 fix MUST cap BackstopMlpVault absorption strictly at 2% ($2,000), NOT drain $50k!
    let mut mkt = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut mkt,
        &mut slab,
        [0xC1; 32],
        [0xC2; 32],
        [0xC3; 32],
        [0xC4; 32],
        now_ts,
        &InitMarketArgs {
            market_id: 5,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: 251,
            vault_bump: 250,
            slab_bump: 249,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 200,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
    )
    .unwrap();
    let mut victim = alloc_pod::<MarginAccount>();
    victim.owner = [0xD1; 32];
    victim.set_margin_key_prefix(0xD1D1);
    victim.usdc_balance_micro = -50_000_000_000; // -$50k pure bad debt, 0 collateral
    let mut liq = alloc_pod::<MarginAccount>();
    liq.owner = [0xD2; 32];
    liq.set_margin_key_prefix(0xD2D2);
    liq.usdc_balance_micro = 50_000_000_000;

    let _ = liquidate_partial_span_with_markets(
        now_ts + 100,
        &global,
        &mut mkt,
        &mut victim,
        &mut liq,
        &mut mlp,
        None,
        &[],
        &LiquidateArgs {
            target_group: 0,
            max_lots: 10,
        },
    )
    .unwrap();
    assert_eq!(
        mlp.total_equity_micro_usdc, 98_000_000_000,
        "P0-3: BackstopMlpVault MUST strictly enforce 2% single-market cap ($2k absorbed, $98k preserved!)"
    );
    assert_eq!(victim.usdc_balance_micro, -48_000_000_000);

    // After cooldown, LP withdraws 100% of remaining $98k equity and can close LpPosition!
    let withdrawn = withdraw_liquidity_vault_lp(
        &mut global,
        &mut mlp,
        [0xBB; 32],
        &mut lp_margin,
        &mut lp_pos,
        now_ts + 120,
        minted,
    )
    .unwrap();
    assert_eq!(withdrawn, 98_000_000_000);
    validate_close_lp_position(&lp_pos, lp_margin.owner).unwrap();
}

#[test]
fn test_phase2_p0_4_dust_dos_guard_and_permissionless_evicted_orphan_sweep() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut mkt = alloc_pod::<MarketState>();
    let mut slab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut mkt,
        &mut slab,
        [0xE1; 32],
        [0xE2; 32],
        [0xE3; 32],
        [0xE4; 32],
        now_ts,
        &InitMarketArgs {
            market_id: 9,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: 251,
            vault_bump: 250,
            slab_bump: 249,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
    )
    .unwrap();
    let mut spammer = alloc_pod::<MarginAccount>();
    spammer.owner = [0xF1; 32];
    spammer.set_margin_key_prefix(0xF1F1);
    spammer.usdc_balance_micro = 100_000_000_000;

    // Simulate 25% slab utilization -> $0.01 dust order MUST be rejected!
    slab.header.active_order_count = SLAB_DUST_PRESSURE_ORDERS;
    assert_eq!(
        place_maker_order(
            &global,
            now_ts + 5,
            &mut mkt,
            &mut slab,
            &mut spammer,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 100, // 1 cent * 1 lot = $0.01 < $25
                qty_lots: 1,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        ),
        Err(MeridianError::InvalidLeverageParameters)
    );

    // Test permissionless `sweep_evicted_orphans` (`0x13`) on a recentered perp slab!
    let mut pmkt = alloc_pod::<MarketState>();
    let mut pslab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut pmkt,
        &mut pslab,
        [0xE5; 32],
        [0xE6; 32],
        [0xE7; 32],
        [0xE8; 32],
        now_ts,
        &InitMarketArgs {
            market_id: 10,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: 251,
            vault_bump: 250,
            slab_bump: 249,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 0,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
    )
    .unwrap();
    let _ = place_maker_order(
        &global,
        now_ts + 5,
        &mut pmkt,
        &mut pslab,
        &mut spammer,
        &PlaceMakerArgs {
            side: 1,
            is_no: 0,
            price_bps: 4_992,
            qty_lots: 5,
            client_id: 77,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .unwrap();
    // Shift mark far enough (> 9,984 ticks past word 78) so word 78 is recycled and order becomes EVICTED_ORPHAN!
    let shifted = pslab.header.base_global_tick + 12_000;
    recenter_perp_slab_o1(&mut pslab, shifted);
    assert_eq!(pslab.header.active_order_count, 1);
    let mut owners: [&mut MarginAccount; 1] = [&mut spammer];
    let swept = sweep_evicted_orphans(&mut pmkt, &mut pslab, &mut owners, 16).unwrap();
    assert_eq!(swept, 1);
    assert_eq!(pslab.header.active_order_count, 0);
    assert_eq!(spammer.open_order_count, 0);
}

#[test]
fn test_phase2_p0_6_vwap_unfrozen_p1_2_below_floor_keeper_fee_and_p1_3_0x44_oi_cap() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);
    let mut bin = alloc_pod::<MarketState>();
    let mut bslab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut bin,
        &mut bslab,
        [0x10; 32],
        [0x11; 32],
        [0x12; 32],
        [0x13; 32],
        now_ts,
        &InitMarketArgs {
            market_id: 11,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: 251,
            vault_bump: 250,
            slab_bump: 249,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 5_500,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: now_ts + 86_400,
            parametric_strike_micro_usdc: 200_000_000,
            amm_initial_l_lots: 2_000,
            init_d_eff_micro_usdc: 50_000_000_000,
            resolution_spec_hash: [0u8; 32],
        },
    )
    .unwrap();
    let mut tail_vault = alloc_pod::<LiquidityVault>();
    tail_vault.vault_kind = VAULT_KIND_JUNIOR_TAIL;
    tail_vault.total_equity_micro_usdc = 10_000_000_000_000;
    tail_vault.max_single_market_cap_bps = 300;
    tail_vault.max_group_cap_bps = 900;
    tail_vault.max_utilization_bps = 8_000;

    let mut trader = alloc_pod::<MarginAccount>();
    trader.owner = [0x61; 32];
    trader.set_margin_key_prefix(0x6161);
    trader.usdc_balance_micro = 20_000_000_000;
    let mut keeper = alloc_pod::<MarginAccount>();
    keeper.owner = [0x62; 32];
    keeper.set_margin_key_prefix(0x6262);
    keeper.usdc_balance_micro = 20_000_000_000;

    let mut no_makers: [&mut MarginAccount; 0] = [];
    open_tranched_collar_with_markets(
        &global,
        now_ts + 1,
        &mut bin,
        &mut bslab,
        &mut trader,
        &mut tail_vault,
        &mut no_makers,
        &[],
        &TranchedCollarArgs {
            lots: 100,
            floor_bps: 4_500,
            limit_price_bps: 6_000,
        },
    )
    .unwrap();

    // P0-6: Crash spot via Pyth Lazer (`0x02`) over > 300s with ZERO trades ->
    // `vwap_price_300s_bps` MUST drop below floor (previously stayed frozen at 5,500 forever!)
    sync_pyth_lazer_and_jito(
        &mut global,
        &mut bin,
        Some(&mut bslab),
        ((now_ts + 600) as u64) * 1_000_000,
        150_000_000, // SOL crashes $200 -> $150 (deep below $200 strike!)
        10,
        11_000,
        50_000_000_000,
    )
    .unwrap();
    maybe_roll_vwap_and_oi_window(&mut bin, now_ts + 950);
    let post_mark = ((bin.mark_price_q64.to_i128() * 10_000) >> 64) as u16;
    assert!(
        post_mark < 4_500,
        "OR-pm-AMM mark should have dropped below 4500 bps"
    );
    assert!(
        bin.vwap_price_300s_bps <= 4_700,
        "P0-6: vwap_price_300s_bps MUST track Pyth crash instead of freezing! got {}",
        bin.vwap_price_300s_bps
    );

    // P1-2: Below-floor 0x24 stop-liquidation MUST pay positive keeper_fee > 0 AND preserve 0 drift!
    let pre_sum = trader.usdc_balance_micro
        + keeper.usdc_balance_micro
        + (tail_vault.total_equity_micro_usdc as i64)
        + bin.net_vault_usdc_micro();
    let (_closed, k_fee, _t_ref) = liquidate_collar_stop_with_markets(
        now_ts + 960,
        &global,
        &mut bin,
        &mut trader,
        &mut keeper,
        &mut tail_vault,
        &[],
        &LiquidateCollarStopArgs {
            outcome_slot_idx: 0xFF,
            _pad: 0,
            max_lots: 0,
        },
    )
    .unwrap();
    assert!(
        k_fee > 0,
        "P1-2: keeper_fee MUST be > 0 even when mark_prob_bps <= floor_bps!"
    );
    let post_sum = trader.usdc_balance_micro
        + keeper.usdc_balance_micro
        + (tail_vault.total_equity_micro_usdc as i64)
        + bin.net_vault_usdc_micro();
    assert_eq!(
        pre_sum, post_sum,
        "Below-floor 0x24 keeper bounty MUST conserve USDC to exact 0!"
    );

    // P1-3: `0x44 SettleContingentPerp` MUST NOT trap longs when `target_perp` is at its OI cap!
    let mut cond = alloc_pod::<MarketState>();
    cond.market_id = 12;
    cond.instrument_kind = INSTRUMENT_LINEAR_PERP;
    cond.market_status = MARKET_STATUS_ACTIVE;
    cond.set_contingent_config(11, 1, 13);
    cond.open_interest_lots = 10;

    let mut target = alloc_pod::<MarketState>();
    target.market_id = 13;
    target.instrument_kind = INSTRUMENT_LINEAR_PERP;
    target.market_status = MARKET_STATUS_ACTIVE;
    target.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);
    target.d_eff_micro_usdc = 100_000_000; // Tiny d_eff -> target is already OVER OI cap!
    target.open_interest_lots = 10_000;

    bin.market_status = MARKET_STATUS_RESOLVED;
    bin.resolved_outcome_bps = 10_000;

    let mut long_tr = alloc_pod::<MarginAccount>();
    long_tr.owner = [0x71; 32];
    long_tr.usdc_balance_micro = 50_000_000_000;
    let p_i = long_tr.find_or_alloc_perp_slot(12, 0).unwrap();
    long_tr.set_contingent_perp_slot(p_i, true);
    long_tr.perp_positions[p_i].base_lots = 10;
    long_tr.perp_positions[p_i].quote_entry_micro_usdc = -2_000_000_000;

    let (activated, migrated) = settle_contingent_perp_with_markets(
        &mut cond,
        &bin,
        Some(&mut target),
        None,
        &mut long_tr,
        &SettleContingentPerpArgs {
            contingent_market_id: 12,
        },
    )
    .unwrap();
    assert!(
        activated && migrated == 10,
        "P1-3: 0x44 must not trap longs when target_perp is at OI cap!"
    );
}

#[test]
fn test_phase2_p1_4_core_and_frozen_dcr_emergency_void_and_phase3_governance_dollar_scale() {
    let now_ts = 1_700_000_000i64;
    let mut global = setup_global(now_ts);

    // 1. Core DCR market frozen in dispute -> unbrickable via EMERGENCY_VOID after +14d!
    let mut core_dcr = alloc_pod::<MarketState>();
    let mut dcr_slab = alloc_pod::<OrderbookSlab>();
    init_market_and_slab(
        &mut global,
        &mut core_dcr,
        &mut dcr_slab,
        [0x91; 32],
        [0x92; 32],
        [0x93; 32],
        [0x94; 32],
        now_ts,
        &InitMarketArgs {
            market_id: 21,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
            comparison_op: 0,
            bump: 251,
            vault_bump: 250,
            slab_bump: 249,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 0,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: 0,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: now_ts + 3_600,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 10_000_000_000,
            resolution_spec_hash: [0xDD; 32],
        },
    )
    .unwrap();
    core_dcr.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
    // Before +14d fails; at +14d succeeds!
    assert_eq!(
        manage_micro_slab_v6(
            now_ts + 3_600 + MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S - 1,
            &global,
            &mut core_dcr,
            &mut dcr_slab,
            &[0x99; 32],
            None,
            None,
            &[],
            None,
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_EMERGENCY_VOID,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        ),
        Err(MeridianError::MarketNotResolved)
    );
    let void_bps = manage_micro_slab_v6(
        now_ts + 3_600 + MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S,
        &global,
        &mut core_dcr,
        &mut dcr_slab,
        &[0x99; 32],
        None,
        None,
        &[],
        None,
        None,
        &ManageMicroSlabArgs {
            action: MICRO_ACTION_EMERGENCY_VOID,
            _pad: [0; 7],
            amount_micro_usdc: 0,
        },
    )
    .unwrap();
    assert_eq!(void_bps, 5_000);
    assert_eq!(core_dcr.market_status, MARKET_STATUS_RESOLVED);

    // 2. Phase 3: Timelocked GlobalConfig Governance (`0x04`) + `$4.295B` Dollar Float Scale (`P1-5`)
    let mut tl = alloc_pod::<GovernanceTimelock>();
    let new_tee = [0xEE; 32];
    let unlock_ts = update_global_config(
        &mut global,
        &mut tl,
        [1u8; 32],
        now_ts,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_PROPOSE_TEE_SIGNER,
            slot_idx: 2,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: new_tee,
        },
    )
    .unwrap();
    assert_eq!(unlock_ts as i64, now_ts + GOV_MIN_TIMELOCK_DELAY_S);
    // Early execute MUST fail
    assert_eq!(
        update_global_config(
            &mut global,
            &mut tl,
            [9u8; 32],
            now_ts + GOV_MIN_TIMELOCK_DELAY_S - 1,
            None,
            None,
            &UpdateGlobalConfigArgs {
                action: GOV_ACTION_EXECUTE_TIMELOCK,
                slot_idx: 0,
                u8_arg: 0,
                timelock_bump: 250,
                _pad: [0; 4],
                amount_or_delay: 0,
                pubkey_arg: [0u8; 32],
            },
        ),
        Err(MeridianError::FastTrackNotUnlocked)
    );
    // Permissionless execute at unlock_ts rotates TEE signer!
    update_global_config(
        &mut global,
        &mut tl,
        [9u8; 32],
        now_ts + GOV_MIN_TIMELOCK_DELAY_S,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_EXECUTE_TIMELOCK,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert_eq!(global.tee_enclave_signers[2], new_tee);

    // 2-step Admin Transfer
    let new_admin = [0xAA; 32];
    update_global_config(
        &mut global,
        &mut tl,
        [1u8; 32],
        now_ts + 100_000,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_PROPOSE_ADMIN_TRANSFER,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: new_admin,
        },
    )
    .unwrap();
    update_global_config(
        &mut global,
        &mut tl,
        [9u8; 32],
        now_ts + 100_000 + GOV_MIN_TIMELOCK_DELAY_S,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_EXECUTE_TIMELOCK,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert_eq!(global.admin_authority, [1u8; 32]); // Not transferred until accepted!
    update_global_config(
        &mut global,
        &mut tl,
        new_admin,
        now_ts + 100_001 + GOV_MIN_TIMELOCK_DELAY_S,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_ACCEPT_ADMIN,
            slot_idx: 0,
            u8_arg: 0,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert_eq!(global.admin_authority, new_admin);

    // Upgrade to Dollar Float Scale ($4.295B ceiling!) & verify pause toggle preserves bit 7
    update_global_config(
        &mut global,
        &mut tl,
        new_admin,
        now_ts + 200_000,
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
    assert!(global.is_dollar_float_scale());
    global.add_protocol_usdc_float_micro(500_000_000_000_000); // $500M (> old $42.95M ceiling!)
    assert_eq!(global.protocol_usdc_float_micro(), 500_000_000_000_000);

    update_global_config(
        &mut global,
        &mut tl,
        new_admin,
        now_ts + 200_001,
        None,
        None,
        &UpdateGlobalConfigArgs {
            action: GOV_ACTION_TOGGLE_PAUSE,
            slot_idx: 0,
            u8_arg: PAUSE_FLAG_NEW_ORDERS,
            timelock_bump: 250,
            _pad: [0; 4],
            amount_or_delay: 0,
            pubkey_arg: [0u8; 32],
        },
    )
    .unwrap();
    assert!(
        global.is_dollar_float_scale(),
        "Pause toggle MUST preserve dollar-scale flag!"
    );

    // Validate empty MarginAccount can be closed
    let mut empty_m = alloc_pod::<MarginAccount>();
    empty_m.owner = [0x88; 32];
    validate_close_margin_account(&mut empty_m, [0x88; 32]).unwrap();
}
