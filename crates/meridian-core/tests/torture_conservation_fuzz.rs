#![deny(clippy::float_arithmetic)]

//! Project MERIDIAN — Adversarial SVM State-Machine Torture & Conservation Fuzz Suite
//! File: `crates/meridian-core/tests/torture_conservation_fuzz.rs`
//! Owner: `fuzzer-svm`
//!
//! Executes **200,000+ randomized state-machine instruction steps** in `<10s` natively on host
//! `x86_64` (`0` validator RAM) across:
//! 1. `proptest!` 102,400-step stateful multi-market conservation & `pm-AMM` solvency fuzzer
//! 2. 100,000-step continuous multi-market chaos campaign (`SOL-PERP` + `SOL >= $250` + DCR)
//! 3. `proptest!` `pm-AMM` multi-epoch crankless decay + zero late-LP dilution campaign
//! 4. Extreme 1-slot jump ($0.55 -> 0.00$, $0.45 -> 1.00$) + 50% 30-slot SOL crash & JELLY squeeze
//! 5. `proptest!` Perp >30% move `recenter_perp_slab_o1` + `ORDER_FLAG_EVICTED_ORPHAN` safety

use std::time::Instant;

use bytemuck::Zeroable;
use meridian_core::*;
use meridian_math::{
    check_oi_ceiling, check_vault_allocation_caps, invariant_f_q64, update_asymmetric_ema_depth,
    ONE_Q64,
};
use proptest::prelude::*;

/// Heap-backed 8-byte aligned container for zero-copy `MeridianAccountPod` structs.
/// Never places `OrderbookSlab` (128 KB) or `MarginAccount` (1,280 B) on the stack.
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

    fn clone_box(&self) -> Self {
        Self {
            words: self.words.clone(),
            _marker: core::marker::PhantomData,
        }
    }

    fn restore_from(&mut self, snap: &Self) {
        self.words.copy_from_slice(&snap.words);
    }
}

/// Deterministic SplitMix64 PRNG for continuous 100k-step chaos campaigns.
struct DetRng(u64);

impl DetRng {
    fn new(seed: u64) -> Self {
        Self(seed)
    }

    #[inline(always)]
    fn next_u64(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    #[inline(always)]
    fn range(&mut self, lo: u64, hi_excl: u64) -> u64 {
        if hi_excl <= lo {
            return lo;
        }
        lo + (self.next_u64() % (hi_excl - lo))
    }
}

fn default_init_global_args() -> InitGlobalArgs {
    InitGlobalArgs {
        usdc_mint: [3u8; 32],
        jitosol_mint: [4u8; 32],
        jito_stake_pool: [5u8; 32],
        insurance_vault: [6u8; 32],
        pyth_lazer_storage: [7u8; 32],
        dcr_council_merkle_root: [8u8; 32],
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
    }
}

fn build_tee_ed25519_ix(
    tee_keys: &[[u8; 32]; 5],
    signer_indices: &[usize],
    msg: &DcrAttestationMessage,
) -> Vec<u8> {
    let n = signer_indices.len();
    let encoded_msg = msg.encode();
    let pk_base = 2 + n * 14;
    let sig_base = pk_base + n * 32;
    let msg_base = sig_base + 64;
    let mut ed_ix = vec![0u8; msg_base + DCR_ATTESTATION_MSG_LEN];
    ed_ix[0] = n as u8;
    ed_ix[msg_base..msg_base + DCR_ATTESTATION_MSG_LEN].copy_from_slice(&encoded_msg);
    for (i, &enclave_idx) in signer_indices.iter().enumerate() {
        let h_pos = 2 + i * 14;
        let pk_off = (pk_base + i * 32) as u16;
        ed_ix[pk_off as usize..pk_off as usize + 32].copy_from_slice(&tee_keys[enclave_idx]);
        ed_ix[h_pos..h_pos + 2].copy_from_slice(&(sig_base as u16).to_le_bytes());
        ed_ix[h_pos + 2..h_pos + 4].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
        ed_ix[h_pos + 4..h_pos + 6].copy_from_slice(&pk_off.to_le_bytes());
        ed_ix[h_pos + 6..h_pos + 8].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
        ed_ix[h_pos + 8..h_pos + 10].copy_from_slice(&(msg_base as u16).to_le_bytes());
        ed_ix[h_pos + 10..h_pos + 12]
            .copy_from_slice(&(DCR_ATTESTATION_MSG_LEN as u16).to_le_bytes());
        ed_ix[h_pos + 12..h_pos + 14].copy_from_slice(&SELF_INSTRUCTION_INDEX.to_le_bytes());
    }
    ed_ix
}

/// Fast `O(active_slots)` slab integrity check executed after EVERY single fuzz step.
fn assert_slab_fast_integrity(slab: &OrderbookSlab, label: &str, step: usize) {
    let free_len = count_free_list_slots(slab);
    assert_eq!(
        free_len + (slab.header.active_order_count as usize),
        SLAB_MAX_ORDERS,
        "[{label} step={step}] OrderSlot conservation failed: free={free_len} active={}",
        slab.header.active_order_count
    );

    if let Some(best_b) = best_bid_phys_tick(slab) {
        assert!(
            slab.bid_bitmap.is_tick_active(best_b),
            "[{label} step={step}] best_bid_phys_tick {best_b} not active in bid_bitmap"
        );
        assert!(
            slab.ticks[best_b as usize].order_count > 0,
            "[{label} step={step}] best_bid_phys_tick {best_b} points to empty TickLevel"
        );
    }
    if let Some(best_a) = best_ask_phys_tick(slab) {
        assert!(
            slab.ask_bitmap.is_tick_active(best_a),
            "[{label} step={step}] best_ask_phys_tick {best_a} not active in ask_bitmap"
        );
        assert!(
            slab.ticks[best_a as usize].order_count > 0,
            "[{label} step={step}] best_ask_phys_tick {best_a} points to empty TickLevel"
        );
    }
}

/// Full 10,000-tick structural FIFO + bitmap audit run periodically and at campaign completion.
fn assert_slab_full_structural_integrity(slab: &OrderbookSlab, label: &str, step: usize) {
    assert_slab_fast_integrity(slab, label, step);

    let mut total_fifo_orders = 0usize;
    let mut calc_bid_lots = 0u64;
    let mut calc_ask_lots = 0u64;

    for t in 0..SLAB_MAX_TICKS {
        let lvl = &slab.ticks[t];
        let bid_bit = slab.bid_bitmap.is_tick_active(t as u16);
        let ask_bit = slab.ask_bitmap.is_tick_active(t as u16);

        if lvl.order_count == 0 {
            let unvisited = lvl.head_slot == 0 && lvl.tail_slot == 0 && lvl.word_epoch == 0;
            if !unvisited {
                assert_eq!(
                    lvl.head_slot, SENTINEL_SLOT,
                    "[{label} step={step}] tick {t} head != SENTINEL"
                );
                assert_eq!(
                    lvl.tail_slot, SENTINEL_SLOT,
                    "[{label} step={step}] tick {t} tail != SENTINEL"
                );
            }
            assert!(
                !bid_bit,
                "[{label} step={step}] tick {t} empty but bid_bitmap set"
            );
            assert!(
                !ask_bit,
                "[{label} step={step}] tick {t} empty but ask_bitmap set"
            );
            continue;
        }

        let mut seen = 0u16;
        let mut prev = SENTINEL_SLOT;
        let mut curr = lvl.head_slot;
        let mut has_bid = false;
        let mut has_ask = false;

        while curr != SENTINEL_SLOT {
            assert!((curr as usize) < SLAB_MAX_ORDERS, "invalid slot {curr}");
            let slot = &slab.orders[curr as usize];
            assert_ne!(slot.flags & ORDER_FLAG_ACTIVE, 0, "inactive slot in FIFO");
            assert_eq!(
                slot.flags & ORDER_FLAG_EVICTED_ORPHAN,
                0,
                "evicted orphan still linked in TickLevel {t}"
            );
            assert_eq!(slot.prev_slot, prev, "broken prev_slot at tick {t}");
            assert_eq!(slot.price_bps as usize, t, "slot price_bps != tick {t}");

            if (slot.flags & ORDER_FLAG_IS_BID) != 0 {
                has_bid = true;
                calc_bid_lots += slot.qty_lots;
            } else {
                has_ask = true;
                calc_ask_lots += slot.qty_lots;
            }

            seen += 1;
            assert!(seen <= lvl.order_count, "cycle in tick {t}");
            prev = curr;
            curr = slot.next_slot;
        }

        assert_eq!(seen, lvl.order_count, "order_count mismatch at tick {t}");
        assert_eq!(prev, lvl.tail_slot, "tail_slot mismatch at tick {t}");
        assert!(!(has_bid && has_ask), "Bid and Ask coexisting on tick {t}!");
        if has_bid {
            assert!(bid_bit, "tick {t} has bid orders but bid_bitmap clear");
            assert!(!ask_bit, "tick {t} has bid orders but ask_bitmap set");
        }
        if has_ask {
            assert!(ask_bit, "tick {t} has ask orders but ask_bitmap clear");
            assert!(!bid_bit, "tick {t} has ask orders but bid_bitmap set");
        }
        total_fifo_orders += seen as usize;
    }

    // Walk and rigorously verify HumidiFi-style intrusive `OraclePegged` doubly-linked lists (`Kill-Shot #3`)
    let mut peg_orders: usize = 0;
    for (is_bid_list, head_idx) in [
        (true, slab.header.oracle_peg_head_bid),
        (false, slab.header.oracle_peg_head_ask),
    ] {
        let mut curr = head_idx;
        let mut prev = SENTINEL_SLOT;
        let mut last_offset: Option<i8> = None;
        while curr != SENTINEL_SLOT {
            assert!(
                (curr as usize) < SLAB_MAX_ORDERS,
                "oracle peg slot OOB: {curr}"
            );
            let slot = &slab.orders[curr as usize];
            assert_ne!(
                slot.flags & ORDER_FLAG_ACTIVE,
                0,
                "inactive slot in oracle peg list"
            );
            assert_ne!(
                slot.flags & ORDER_FLAG_ORACLE_PEGGED,
                0,
                "non-pegged slot in oracle peg list"
            );
            assert_eq!(slot.prev_slot, prev, "broken prev_slot in oracle peg list");
            if is_bid_list {
                assert_ne!(
                    slot.flags & ORDER_FLAG_IS_BID,
                    0,
                    "ask order in oracle_peg_head_bid"
                );
                if let Some(lo) = last_offset {
                    assert!(
                        slot.peg_or_ttl_slots <= lo,
                        "oracle_peg_head_bid not sorted descending by offset"
                    );
                }
                calc_bid_lots += slot.qty_lots;
            } else {
                assert_eq!(
                    slot.flags & ORDER_FLAG_IS_BID,
                    0,
                    "bid order in oracle_peg_head_ask"
                );
                if let Some(lo) = last_offset {
                    assert!(
                        slot.peg_or_ttl_slots >= lo,
                        "oracle_peg_head_ask not sorted ascending by offset"
                    );
                }
                calc_ask_lots += slot.qty_lots;
            }
            last_offset = Some(slot.peg_or_ttl_slots);
            peg_orders += 1;
            assert!(peg_orders <= SLAB_MAX_ORDERS, "cycle in oracle peg list");
            prev = curr;
            curr = slot.next_slot;
        }
    }
    assert_eq!(
        peg_orders,
        slab.header.oracle_peg_count() as usize,
        "[{label} step={step}] oracle_peg_count mismatch"
    );

    let orphan_count = slab
        .orders
        .iter()
        .filter(|s| {
            (s.flags & ORDER_FLAG_ACTIVE) != 0 && (s.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0
        })
        .count();
    assert_eq!(
        total_fifo_orders + peg_orders + orphan_count,
        slab.header.active_order_count as usize,
        "[{label} step={step}] active_order_count mismatch"
    );
    assert_eq!(
        calc_bid_lots, slab.header.total_bid_lots,
        "[{label} step={step}] total_bid_lots drift"
    );
    assert_eq!(
        calc_ask_lots, slab.header.total_ask_lots,
        "[{label} step={step}] total_ask_lots drift"
    );
}

struct ExchangeHarness {
    global: PodBox<GlobalConfig>,
    perp_market: PodBox<MarketState>,
    perp_slab: PodBox<OrderbookSlab>,
    bin_market: PodBox<MarketState>,
    bin_slab: PodBox<OrderbookSlab>,
    dcr_market: PodBox<MarketState>,
    dcr_slab: PodBox<OrderbookSlab>,
    mlp_vault: PodBox<LiquidityVault>,
    tail_vault: PodBox<LiquidityVault>,
    traders: Vec<PodBox<MarginAccount>>,
    lps_bin: Vec<PodBox<LpPosition>>,
    net_external_usdc_in: i128,
    net_external_sol_in: u128,
    net_external_jito_in: u128,
    now_ts_s: i64,
    lazer_ts_us: u64,
    next_client_id: u64,
    tee_keys: [[u8; 32]; 5],
}

impl ExchangeHarness {
    fn new(amm_initial_l_lots: u64, bin_init_prob_bps: u16) -> Self {
        let mut global = PodBox::<GlobalConfig>::new_init();
        let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
        let now_ts_s = 1_700_000_000i64;
        init_global_config(
            global.as_mut(),
            [1u8; 32],
            tee_keys,
            now_ts_s,
            &default_init_global_args(),
        )
        .unwrap();

        let mut perp_market = PodBox::<MarketState>::new_init();
        let mut perp_slab = PodBox::<OrderbookSlab>::new_init();
        init_market_and_slab(
            global.as_mut(),
            perp_market.as_mut(),
            perp_slab.as_mut(),
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts_s,
            &InitMarketArgs {
                market_id: 0,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 2,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
        )
        .unwrap();

        let mut bin_market = PodBox::<MarketState>::new_init();
        let mut bin_slab = PodBox::<OrderbookSlab>::new_init();
        init_market_and_slab(
            global.as_mut(),
            bin_market.as_mut(),
            bin_slab.as_mut(),
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts_s,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: bin_init_prob_bps,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts_s + 86_400,
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x55; 32],
            },
        )
        .unwrap();

        let mut dcr_market = PodBox::<MarketState>::new_init();
        let mut dcr_slab = PodBox::<OrderbookSlab>::new_init();
        init_market_and_slab(
            global.as_mut(),
            dcr_market.as_mut(),
            dcr_slab.as_mut(),
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts_s,
            &InitMarketArgs {
                market_id: 2,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts_s + 172_800,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 25_000_000_000,
                resolution_spec_hash: [0xAA; 32],
            },
        )
        .unwrap();

        let mut mlp_vault = PodBox::<LiquidityVault>::new_init();
        init_or_fund_liquidity_vault(
            global.as_ref(),
            mlp_vault.as_mut(),
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 250,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 10_000_000_000_000,
            },
        )
        .unwrap();

        let mut tail_vault = PodBox::<LiquidityVault>::new_init();
        init_or_fund_liquidity_vault(
            global.as_ref(),
            tail_vault.as_mut(),
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 249,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 10_000_000_000_000,
            },
        )
        .unwrap();

        let mut traders = Vec::with_capacity(6);
        let mut lps_bin = Vec::with_capacity(6);
        let mut net_external_usdc_in = (mlp_vault.as_ref().total_equity_micro_usdc as i128)
            + (tail_vault.as_ref().total_equity_micro_usdc as i128)
            + (bin_market.as_ref().total_vault_usdc_micro() as i128);

        for i in 0..6usize {
            let mut m = PodBox::<MarginAccount>::new_init();
            m.as_mut().owner = [(i as u8) + 1; 32];
            m.as_mut().subaccount_id = i as u16;
            m.as_mut()
                .set_margin_key_prefix(0x1000_0000 + ((i as u64) + 1) * 0x1111);

            let init_usdc = 250_000_000_000u64;
            deposit_or_withdraw_margin(
                now_ts_s,
                global.as_ref(),
                m.as_mut(),
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_USDC,
                    amount: init_usdc,
                },
            )
            .unwrap();
            net_external_usdc_in += init_usdc as i128;

            let lp = PodBox::<LpPosition>::new_init();
            traders.push(m);
            lps_bin.push(lp);
        }

        Self {
            global,
            perp_market,
            perp_slab,
            bin_market,
            bin_slab,
            dcr_market,
            dcr_slab,
            mlp_vault,
            tail_vault,
            traders,
            lps_bin,
            net_external_usdc_in,
            net_external_sol_in: 0,
            net_external_jito_in: 0,
            now_ts_s,
            lazer_ts_us: (now_ts_s as u64) * 1_000_000,
            next_client_id: 1,
            tee_keys,
        }
    }

    fn assert_invariants(&self, step: usize, context: &str, full_slab_scan: bool) {
        if full_slab_scan {
            assert_slab_full_structural_integrity(self.perp_slab.as_ref(), "perp", step);
            assert_slab_full_structural_integrity(self.bin_slab.as_ref(), "bin", step);
            assert_slab_full_structural_integrity(self.dcr_slab.as_ref(), "dcr", step);
        } else {
            assert_slab_fast_integrity(self.perp_slab.as_ref(), "perp", step);
            assert_slab_fast_integrity(self.bin_slab.as_ref(), "bin", step);
            assert_slab_fast_integrity(self.dcr_slab.as_ref(), "dcr", step);
        }

        let mut sum_trader_usdc: i128 = 0;
        let mut sum_trader_locked_usdc: i128 = 0;
        let mut sum_perp_quote_entry: i128 = 0;
        let mut sum_perp_base_lots: i128 = 0;
        let mut sum_perp_abs_lots: u128 = 0;
        let mut sum_sol: u128 = 0;
        let mut sum_jito: u128 = 0;
        let mut sum_raw_pos_usdc: i128 = 0;
        let mut sum_raw_neg_usdc: i128 = 0;
        let mut sum_pos_claims: i128 = 0;
        let mut sum_neg_claims: i128 = 0;
        let perp_mark_px = (self.perp_market.as_ref().mark_price_q64.to_i128() >> 64).max(1);

        for (idx, t_box) in self.traders.iter().enumerate() {
            let t = t_box.as_ref();
            let has_remaining_assets = t.sol_lamports > 0
                || t.jitosol_lamports > 0
                || t.locked_order_usdc_micro > 0
                || t.perp_positions
                    .iter()
                    .any(|p| p.is_active != 0 && p.base_lots != 0)
                || t.outcome_positions.iter().any(|o| {
                    o.is_active != 0 && (o.yes_lots > 0 || o.no_lots > 0 || o.locked_order_lots > 0)
                });
            assert!(
                t.usdc_balance_micro >= 0
                    || has_remaining_assets
                    || self.mlp_vault.as_ref().total_equity_micro_usdc == 0,
                "step={step} ({context}): trader {idx} unbacked negative usdc_balance_micro={}",
                t.usdc_balance_micro
            );
            let raw_u = t.usdc_balance_micro as i128;
            sum_trader_usdc += raw_u;
            if raw_u >= 0 {
                sum_raw_pos_usdc += raw_u;
            } else {
                sum_raw_neg_usdc += -raw_u;
            }
            sum_trader_locked_usdc += t.locked_order_usdc_micro as i128;
            sum_sol += t.sol_lamports as u128;
            sum_jito += t.jitosol_lamports as u128;

            let mut net_claim = raw_u;
            for (i, p) in t.perp_positions.iter().enumerate() {
                let is_cont = t.is_contingent_perp_slot(i);
                // `[P0-1]` + `[G3.5-P1-5]`: Strictly assert `p.base_lots == 0 => p.quote_entry_micro_usdc == 0` on EVERY Perp slot!
                assert!(
                    p.base_lots != 0 || p.quote_entry_micro_usdc == 0,
                    "step={step} ({context}): trader {idx} has base_lots=0 with non-zero quote_entry_micro_usdc={}!",
                    p.quote_entry_micro_usdc
                );
                if p.is_active != 0
                    || p.base_lots != 0
                    || p.quote_entry_micro_usdc != 0
                    || (is_cont && p.realized_pnl_micro != 0)
                {
                    sum_perp_base_lots += p.base_lots as i128;
                    sum_perp_abs_lots += p.base_lots.unsigned_abs() as u128;
                    sum_perp_quote_entry += p.quote_entry_micro_usdc as i128;
                    if is_cont {
                        sum_perp_quote_entry += p.realized_pnl_micro as i128;
                        net_claim += p.realized_pnl_micro as i128;
                    }
                    if p.base_lots != 0 {
                        net_claim += (p.base_lots as i128) * perp_mark_px
                            + (p.quote_entry_micro_usdc as i128);
                        if !is_cont {
                            let cum_now = if p.base_lots >= 0 {
                                self.perp_market.as_ref().cum_funding_long_q64.to_i128()
                            } else {
                                self.perp_market.as_ref().cum_funding_short_q64.to_i128()
                            };
                            let owed = compute_perp_funding_owed_micro(
                                p.base_lots,
                                cum_now.saturating_sub(p.last_cum_funding_q64.to_i128()),
                            );
                            net_claim -= owed as i128;
                        }
                    }
                }
            }
            if net_claim >= 0 {
                sum_pos_claims += net_claim;
            } else {
                sum_neg_claims += -net_claim;
            }
        }

        assert_eq!(sum_sol, self.net_external_sol_in, "step={step}: SOL drift");
        assert_eq!(
            sum_jito, self.net_external_jito_in,
            "step={step}: JitoSOL drift"
        );
        assert_eq!(
            sum_perp_base_lots, 0,
            "step={step} ({context}): perp base_lots != 0"
        );

        let sum_resting_bid_coll = (self.perp_market.as_ref().resting_bid_collateral_micro as i128)
            + (self.bin_market.as_ref().resting_bid_collateral_micro as i128)
            + (self.dcr_market.as_ref().resting_bid_collateral_micro as i128);
        assert_eq!(
            sum_trader_locked_usdc, sum_resting_bid_coll,
            "step={step} ({context}): locked_order_usdc_micro != sum(resting_bid_collateral_micro)"
        );

        let pm_v = self
            .perp_market
            .as_ref()
            .net_vault_usdc_micro_with_slab(&self.perp_slab.as_ref().header)
            as i128;
        let bm_v =
            self.bin_market
                .as_ref()
                .net_vault_usdc_micro_with_slab(&self.bin_slab.as_ref().header) as i128;
        let dm_v =
            self.dcr_market
                .as_ref()
                .net_vault_usdc_micro_with_slab(&self.dcr_slab.as_ref().header) as i128;
        let mlp_eq = self.mlp_vault.as_ref().total_equity_micro_usdc as i128;
        let tail_eq = self.tail_vault.as_ref().total_equity_micro_usdc as i128;

        let total_system_usdc =
            sum_trader_usdc + sum_perp_quote_entry + pm_v + bm_v + dm_v + mlp_eq + tail_eq;

        assert_eq!(
            total_system_usdc, self.net_external_usdc_in,
            "step={step} ({context}): MICRO-USDC CONSERVATION DRIFT! actual={total_system_usdc}, expected={}, diff={}",
            self.net_external_usdc_in,
            total_system_usdc - self.net_external_usdc_in
        );

        // `[P0-1]`: Assert InsuranceVault solvency against all positive margin, vault, LP, and fee claims!
        let total_tail_backed = (self.perp_market.as_ref().tail_vault_backed_micro_usdc() as i128)
            + (self.bin_market.as_ref().tail_vault_backed_micro_usdc() as i128)
            + (self.dcr_market.as_ref().tail_vault_backed_micro_usdc() as i128);
        let unencumbered_tail_eq = tail_eq - total_tail_backed;
        let withdrawable_lp_and_fee_claims = (pm_v
            - (self.perp_market.as_ref().net_funding_escrow_micro() as i128)
            + bm_v
            + dm_v
            + total_tail_backed)
            .max(0);
        assert!(
            self.net_external_usdc_in + sum_neg_claims
                >= sum_pos_claims + mlp_eq + unencumbered_tail_eq + withdrawable_lp_and_fee_claims,
            "step={step} ({context}): InsuranceVault SOLVENCY VIOLATION! vault={} + neg={} < pos={} + mlp={} + tail={} + claims={}",
            self.net_external_usdc_in,
            sum_neg_claims,
            sum_pos_claims,
            mlp_eq,
            unencumbered_tail_eq,
            withdrawable_lp_and_fee_claims
        );
        if sum_perp_abs_lots == 0 {
            assert!(
                self.net_external_usdc_in + sum_raw_neg_usdc
                    >= sum_raw_pos_usdc
                        + mlp_eq
                        + unencumbered_tail_eq
                        + withdrawable_lp_and_fee_claims,
                "step={step} ({context}): Raw zero-Perp InsuranceVault solvency violation!"
            );
        }

        let bm = self.bin_market.as_ref();
        if bm.amm_l_eff_q64.to_i128() >= ONE_Q64 {
            let f_val = invariant_f_q64(
                bm.amm_yes_reserve_q64.to_i128(),
                bm.amm_no_reserve_q64.to_i128(),
                bm.amm_l_eff_q64.to_i128(),
            );
            assert!(
                f_val <= 0,
                "step={step} ({context}): pm-AMM F(x,y;L_eff)={f_val} > 0!"
            );
        }

        // Check token pair conservation periodically (or on non-active fast path)
        if full_slab_scan {
            for (mkt_name, mkt_box, slab_box) in [
                ("bin", &self.bin_market, &self.bin_slab),
                ("dcr", &self.dcr_market, &self.dcr_slab),
            ] {
                let mkt = mkt_box.as_ref();
                if mkt.market_status != MARKET_STATUS_RESOLVED {
                    let mut sum_yes: i128 = 0;
                    let mut sum_no: i128 = 0;
                    for t in &self.traders {
                        for o in &t.as_ref().outcome_positions {
                            if o.is_active != 0 && o.market_id == mkt.market_id {
                                sum_yes += o.yes_lots as i128;
                                sum_no += o.no_lots as i128;
                            }
                        }
                    }
                    let mut slab_yes: i128 = 0;
                    let mut slab_no: i128 = 0;
                    for slot in &slab_box.as_ref().orders {
                        if (slot.flags & ORDER_FLAG_ACTIVE) != 0
                            && (slot.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0
                        {
                            let is_bid = (slot.flags & ORDER_FLAG_IS_BID) != 0;
                            let is_syn_no = (slot.flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
                            match (is_bid, is_syn_no) {
                                (false, false) => slab_yes += slot.qty_lots as i128,
                                (true, true) => slab_no += slot.qty_lots as i128,
                                _ => {}
                            }
                        }
                    }
                    let amm_yes = (mkt.amm_yes_reserve_q64.to_i128() >> 64).max(0);
                    let amm_no = (mkt.amm_no_reserve_q64.to_i128() >> 64).max(0);
                    let tot_yes = sum_yes + slab_yes + amm_yes + (mkt.amm_bled_yes_lots as i128);
                    let tot_no = sum_no + slab_no + amm_no + (mkt.amm_bled_no_lots as i128);
                    let minted = mkt.vault_minted_pairs_lots as i128;
                    assert!(
                        tot_yes <= minted && tot_no <= minted,
                        "step={step} ({context}) [{mkt_name}]: unbacked tokens! yes={tot_yes}, no={tot_no}, minted={minted}"
                    );
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn apply_op_code(
        &mut self,
        op: u8,
        t_idx: usize,
        mkt_choice: u8,
        side: u8,
        is_no: u8,
        price_param: u16,
        qty_param: u64,
        flags_param: u8,
        dt_s: i64,
        step: usize,
    ) {
        self.now_ts_s += dt_s.clamp(1, 30);
        self.lazer_ts_us = (self.now_ts_s as u64) * 1_000_000;

        match op % 14 {
            // 0: DepositOrWithdrawMargin (`USDC`, `SOL`, `JitoSOL`)
            0 => {
                let is_deposit = if flags_param % 3 < 2 { 1u8 } else { 0u8 };
                let asset_id = mkt_choice % 3;
                let amount = match asset_id {
                    ASSET_USDC => (qty_param.max(1) % 500) * 1_000_000 + 1_000_000,
                    _ => (qty_param.max(1) % 50) * 100_000_000 + 100_000_000,
                };
                let snap_m = self.traders[t_idx].clone_box();
                let res = deposit_or_withdraw_margin_with_markets(
                    self.now_ts_s,
                    self.global.as_ref(),
                    self.traders[t_idx].as_mut(),
                    &[
                        self.perp_market.as_ref(),
                        self.bin_market.as_ref(),
                        self.dcr_market.as_ref(),
                    ],
                    &CollateralArgs {
                        is_deposit,
                        asset_id,
                        amount,
                    },
                );
                match res {
                    Ok(()) => {
                        if is_deposit != 0 {
                            match asset_id {
                                ASSET_USDC => self.net_external_usdc_in += amount as i128,
                                ASSET_SOL => self.net_external_sol_in += amount as u128,
                                ASSET_JITOSOL => self.net_external_jito_in += amount as u128,
                                _ => {}
                            }
                        } else {
                            match asset_id {
                                ASSET_USDC => self.net_external_usdc_in -= amount as i128,
                                ASSET_SOL => self.net_external_sol_in -= amount as u128,
                                ASSET_JITOSOL => self.net_external_jito_in -= amount as u128,
                                _ => {}
                            }
                        }
                    }
                    Err(_) => self.traders[t_idx].restore_from(&snap_m),
                }
            }
            // 1..=3: PlaceMakerOrder (`YES`, synthetic `NO`, `PostOnly`, `OraclePegged`, `peg_or_ttl`)
            1..=3 => {
                let mc = mkt_choice % 3;
                let is_no_eff = if mc == 0 { 0 } else { is_no & 1 };
                let price_bps = if mc == 0 {
                    let tick_sz = self
                        .perp_slab
                        .as_ref()
                        .header
                        .tick_size_micro_usdc
                        .max(self.perp_market.as_ref().tick_size_micro_usdc)
                        .max(1) as i64;
                    let perp_mark_micro =
                        (self.perp_market.as_ref().mark_price_q64.to_i128() >> 64).max(1) as i64;
                    let mark_rel = (perp_mark_micro / tick_sz)
                        - self.perp_slab.as_ref().header.base_global_tick;
                    // 7/8 in-band (±5% around live perp mark), 1/8 intentionally out-of-band (±25%) for negative fuzzing (`[R3-P0-1]`)!
                    let band_ticks = ((perp_mark_micro / tick_sz) / 20).max(10);
                    let delta = if (price_param & 7) == 0 {
                        if (side & 1) != 0 {
                            band_ticks * 5
                        } else {
                            -(band_ticks * 5)
                        }
                    } else {
                        ((price_param as i64) % (band_ticks * 2 + 1)) - band_ticks
                    };
                    (mark_rel + delta).clamp(1, 9_980) as u16
                } else {
                    200 + (price_param % 9_600)
                };
                let qty_lots = (qty_param % 40) + 1;
                let mut flags = if (flags_param & 1) == 0 {
                    ORDER_FLAG_POST_ONLY
                } else {
                    0
                };
                if mc > 0 && (flags_param & 2) != 0 {
                    flags |= ORDER_FLAG_ORACLE_PEGGED;
                }
                let cid = self.next_client_id;
                self.next_client_id += 1;
                let args = PlaceMakerArgs {
                    side: side & 1,
                    is_no: is_no_eff,
                    price_bps,
                    qty_lots,
                    client_id: cid,
                    flags,
                    peg_or_ttl: ((flags_param % 11) as i8) - 5,
                };
                let (mkt_box, slab_box, em1, em2) = match mc {
                    0 => (
                        &mut self.perp_market,
                        &mut self.perp_slab,
                        self.bin_market.as_ref(),
                        self.dcr_market.as_ref(),
                    ),
                    1 => (
                        &mut self.bin_market,
                        &mut self.bin_slab,
                        self.perp_market.as_ref(),
                        self.dcr_market.as_ref(),
                    ),
                    _ => (
                        &mut self.dcr_market,
                        &mut self.dcr_slab,
                        self.perp_market.as_ref(),
                        self.bin_market.as_ref(),
                    ),
                };
                let snap_mkt = mkt_box.clone_box();
                let snap_slab = slab_box.clone_box();
                let snap_m = self.traders[t_idx].clone_box();
                if place_maker_order_with_markets(
                    self.global.as_ref(),
                    self.now_ts_s,
                    mkt_box.as_mut(),
                    slab_box.as_mut(),
                    self.traders[t_idx].as_mut(),
                    &[em1, em2],
                    &args,
                )
                .is_err()
                {
                    mkt_box.restore_from(&snap_mkt);
                    slab_box.restore_from(&snap_slab);
                    self.traders[t_idx].restore_from(&snap_m);
                }
            }
            // 4: CancelOrder / CancelUpToTick / ReduceOrderQty
            4 => {
                let mc = mkt_choice % 3;
                let (mkt_box, slab_box) = match mc {
                    0 => (&mut self.perp_market, &mut self.perp_slab),
                    1 => (&mut self.bin_market, &mut self.bin_slab),
                    _ => (&mut self.dcr_market, &mut self.dcr_slab),
                };
                let prefix = self.traders[t_idx].as_ref().margin_key_prefix();
                let mut found: Option<(u16, u64, u64)> = None;
                for idx in 0..SLAB_MAX_ORDERS {
                    let s = &slab_box.as_ref().orders[idx];
                    if (s.flags & ORDER_FLAG_ACTIVE) != 0 && s.owner_margin_prefix == prefix {
                        found = Some((idx as u16, s.client_order_id, s.qty_lots));
                        break;
                    }
                }
                if let Some((slot_idx, oid, qty)) = found {
                    let snap_mkt = mkt_box.clone_box();
                    let snap_slab = slab_box.clone_box();
                    let snap_m = self.traders[t_idx].clone_box();
                    let res = match flags_param % 3 {
                        0 => cancel_order(
                            mkt_box.as_mut(),
                            slab_box.as_mut(),
                            self.traders[t_idx].as_mut(),
                            &CancelOrderArgs {
                                order_slot_idx: slot_idx,
                                order_id: oid,
                            },
                        ),
                        1 => cancel_up_to_tick(
                            mkt_box.as_mut(),
                            slab_box.as_mut(),
                            self.traders[t_idx].as_mut(),
                            &CancelUpToArgs {
                                is_bid: side & 1,
                                limit_tick_bps: 1_000 + (price_param % 8_000),
                                max_cancels: 4,
                            },
                        )
                        .map(|n| n as u64),
                        _ => reduce_order_qty(
                            mkt_box.as_mut(),
                            slab_box.as_mut(),
                            self.traders[t_idx].as_mut(),
                            &ReduceOrderArgs {
                                order_slot_idx: slot_idx,
                                new_qty_lots: qty / 2,
                            },
                        ),
                    };
                    if res.is_err() {
                        mkt_box.restore_from(&snap_mkt);
                        slab_box.restore_from(&snap_slab);
                        self.traders[t_idx].restore_from(&snap_m);
                    }
                }
            }
            // 5..=8: ExecuteHybridTrade (Direct YES, Direct NO, Mint, Merge, pm-AMM, STP::CancelResting)
            5..=8 => {
                let mc = mkt_choice % 3;
                let is_no_eff = if mc == 0 { 0 } else { is_no & 1 };
                let limit_price_bps = if mc == 0 {
                    let tick_sz = self
                        .perp_slab
                        .as_ref()
                        .header
                        .tick_size_micro_usdc
                        .max(self.perp_market.as_ref().tick_size_micro_usdc)
                        .max(1) as i64;
                    let perp_mark_micro =
                        (self.perp_market.as_ref().mark_price_q64.to_i128() >> 64).max(1) as i64;
                    let mark_rel = (perp_mark_micro / tick_sz)
                        - self.perp_slab.as_ref().header.base_global_tick;
                    let band_ticks = ((perp_mark_micro / tick_sz) / 16).max(12);
                    let delta = ((price_param as i64) % (band_ticks * 2 + 1)) - band_ticks;
                    (mark_rel + delta).clamp(1, 9_980) as u16
                } else {
                    200 + (price_param % 9_600)
                };
                let max_lots = (qty_param % 45) + 1;
                let tif = match flags_param % 4 {
                    0 => TIF_GOOD_TIL_CANCELLED,
                    1 => TIF_IMMEDIATE_OR_CANCEL,
                    2 => TIF_FILL_OR_KILL,
                    _ => TIF_PARTIAL_ON_MISSING_MAKER,
                };
                let args = HybridTradeArgs {
                    side: side & 1,
                    is_no: is_no_eff,
                    limit_price_bps,
                    max_lots,
                    tif,
                };
                let (mkt_box, slab_box, em1, em2) = match mc {
                    0 => (
                        &mut self.perp_market,
                        &mut self.perp_slab,
                        self.bin_market.as_ref(),
                        self.dcr_market.as_ref(),
                    ),
                    1 => (
                        &mut self.bin_market,
                        &mut self.bin_slab,
                        self.perp_market.as_ref(),
                        self.dcr_market.as_ref(),
                    ),
                    _ => (
                        &mut self.dcr_market,
                        &mut self.dcr_slab,
                        self.perp_market.as_ref(),
                        self.bin_market.as_ref(),
                    ),
                };

                let snap_mkt = mkt_box.clone_box();
                let snap_slab = slab_box.clone_box();
                let snap_traders: Vec<_> = self.traders.iter().map(|b| b.clone_box()).collect();

                let mut refs: Vec<&mut MarginAccount> =
                    self.traders.iter_mut().map(|b| b.as_mut()).collect();
                let (left, right) = refs.split_at_mut(t_idx);
                let (taker_ref, right_rest) = right.split_first_mut().unwrap();
                let mut maker_refs: Vec<&mut MarginAccount> = Vec::with_capacity(5);
                for r in left {
                    maker_refs.push(*r);
                }
                for r in right_rest {
                    maker_refs.push(*r);
                }

                if execute_hybrid_trade_with_markets(
                    self.global.as_ref(),
                    self.now_ts_s,
                    mkt_box.as_mut(),
                    slab_box.as_mut(),
                    taker_ref,
                    &mut maker_refs,
                    &[em1, em2],
                    &args,
                )
                .is_err()
                {
                    mkt_box.restore_from(&snap_mkt);
                    slab_box.restore_from(&snap_slab);
                    for (i, snap) in snap_traders.into_iter().enumerate() {
                        self.traders[i].restore_from(&snap);
                    }
                }
            }
            // 9: ProvidePmAmmLiquidity (Deposit / Withdraw across decay epochs)
            9 => {
                let held = self.lps_bin[t_idx].as_ref().lp_shares;
                let is_deposit = if held == 0 { 1 } else { side & 1 };
                let share_amount = if is_deposit == 1 {
                    (qty_param % 150) + 10
                } else {
                    ((qty_param % held) + 1).min(held)
                };
                let snap_mkt = self.bin_market.clone_box();
                let snap_m = self.traders[t_idx].clone_box();
                let snap_lp = self.lps_bin[t_idx].clone_box();
                if provide_pm_amm_liquidity_with_markets(
                    Some(self.global.as_ref()),
                    self.now_ts_s,
                    self.bin_market.as_mut(),
                    self.traders[t_idx].as_mut(),
                    self.lps_bin[t_idx].as_mut(),
                    &[self.perp_market.as_ref(), self.dcr_market.as_ref()],
                    &PmAmmLpArgs {
                        is_deposit,
                        share_amount,
                    },
                )
                .is_err()
                {
                    self.bin_market.restore_from(&snap_mkt);
                    self.traders[t_idx].restore_from(&snap_m);
                    self.lps_bin[t_idx].restore_from(&snap_lp);
                }
            }
            // 10: SyncPythLazerAndJito (Oracle price updates + perp window shifts)
            10 => {
                let cur_spot = (self.global.as_ref().group_spot_price_q64[0].to_i128() >> 64)
                    .clamp(50_000_000, 1_000_000_000) as u64;
                let pct = 85 + (price_param as u64 % 31);
                let new_spot = ((cur_spot as u128 * pct as u128) / 100) as u64;
                let snap_g = self.global.clone_box();
                let snap_pm = self.perp_market.clone_box();
                let snap_ps = self.perp_slab.clone_box();
                if sync_pyth_lazer_and_jito(
                    self.global.as_mut(),
                    self.perp_market.as_mut(),
                    Some(self.perp_slab.as_mut()),
                    self.lazer_ts_us,
                    new_spot,
                    15,
                    11_850,
                    50_000_000_000,
                )
                .is_err()
                {
                    self.global.restore_from(&snap_g);
                    self.perp_market.restore_from(&snap_pm);
                    self.perp_slab.restore_from(&snap_ps);
                }
            }
            // 11: OpenTranchedCollar (2x..10x against real hybrid slab + pm-AMM counterparties!)
            11 => {
                let entry_bps = 3_000 + (price_param % 4_500);
                let lev_div = 2 + (flags_param as u64 % 9);
                let floor_bps = ((entry_bps as u64 * (lev_div - 1)) / lev_div) as u16;
                let lots = (qty_param % 35) + 5;
                let snap_mkt = self.bin_market.clone_box();
                let snap_slab = self.bin_slab.clone_box();
                let snap_traders: Vec<_> = self.traders.iter().map(|b| b.clone_box()).collect();
                let snap_tv = self.tail_vault.clone_box();

                let mut refs: Vec<&mut MarginAccount> =
                    self.traders.iter_mut().map(|b| b.as_mut()).collect();
                let (left, right) = refs.split_at_mut(t_idx);
                let (trader_ref, right_rest) = right.split_first_mut().unwrap();
                let mut maker_refs: Vec<&mut MarginAccount> = Vec::with_capacity(5);
                for r in left {
                    maker_refs.push(*r);
                }
                for r in right_rest {
                    maker_refs.push(*r);
                }

                if open_tranched_collar_with_markets(
                    self.global.as_ref(),
                    self.now_ts_s,
                    self.bin_market.as_mut(),
                    self.bin_slab.as_mut(),
                    trader_ref,
                    self.tail_vault.as_mut(),
                    &mut maker_refs,
                    &[self.perp_market.as_ref(), self.dcr_market.as_ref()],
                    &TranchedCollarArgs {
                        lots,
                        floor_bps,
                        limit_price_bps: entry_bps,
                    },
                )
                .is_err()
                {
                    self.bin_market.restore_from(&snap_mkt);
                    self.bin_slab.restore_from(&snap_slab);
                    for (i, snap) in snap_traders.into_iter().enumerate() {
                        self.traders[i].restore_from(&snap);
                    }
                    self.tail_vault.restore_from(&snap_tv);
                }
            }
            // 12: LiquidatePartialSpan
            12 => {
                let liq_idx = (t_idx + 1) % self.traders.len();
                let snap_m = self.perp_market.clone_box();
                let snap_v = self.mlp_vault.clone_box();
                let snap_ee = self.traders[t_idx].clone_box();
                let snap_or = self.traders[liq_idx].clone_box();

                let mut refs: Vec<&mut MarginAccount> =
                    self.traders.iter_mut().map(|b| b.as_mut()).collect();
                let (ee_ref, or_ref) = if t_idx < liq_idx {
                    let (l, r) = refs.split_at_mut(liq_idx);
                    (&mut *l[t_idx], &mut *r[0])
                } else {
                    let (l, r) = refs.split_at_mut(t_idx);
                    (&mut *r[0], &mut *l[liq_idx])
                };

                if liquidate_partial_span_with_markets(
                    self.now_ts_s,
                    self.global.as_ref(),
                    self.perp_market.as_mut(),
                    ee_ref,
                    or_ref,
                    self.mlp_vault.as_mut(),
                    None,
                    &[self.bin_market.as_ref(), self.dcr_market.as_ref()],
                    &LiquidateArgs {
                        target_group: 0,
                        max_lots: 1_000,
                    },
                )
                .is_err()
                {
                    self.perp_market.restore_from(&snap_m);
                    self.mlp_vault.restore_from(&snap_v);
                    self.traders[t_idx].restore_from(&snap_ee);
                    self.traders[liq_idx].restore_from(&snap_or);
                }
            }
            // 13: BatchUpdateMarket (Cancel -> PostOnly -> Take)
            _ => {
                let mut payload = Vec::with_capacity(64);
                payload.extend_from_slice(&[0u8, 1u8, 1u8]);
                let cid = self.next_client_id;
                self.next_client_id += 1;
                let mut post_buf = [0u8; 23];
                let post_args = PlaceMakerArgs {
                    side: side & 1,
                    is_no: is_no & 1,
                    price_bps: 1_000 + (price_param % 8_000),
                    qty_lots: (qty_param % 20) + 1,
                    client_id: cid,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                };
                encode_instruction_with_opcode(
                    InstructionOpcode::PlaceMakerOrder,
                    &post_args,
                    &mut post_buf,
                )
                .unwrap();
                payload.extend_from_slice(&post_buf[1..]);

                let mut take_buf = [0u8; 14];
                let take_args = HybridTradeArgs {
                    side: side & 1,
                    is_no: is_no & 1,
                    limit_price_bps: 1_000 + (price_param % 8_000),
                    max_lots: (qty_param % 20) + 1,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                };
                encode_instruction_with_opcode(
                    InstructionOpcode::ExecuteHybridTrade,
                    &take_args,
                    &mut take_buf,
                )
                .unwrap();
                payload.extend_from_slice(&take_buf[1..]);

                let snap_mkt = self.bin_market.clone_box();
                let snap_slab = self.bin_slab.clone_box();
                let snap_traders: Vec<_> = self.traders.iter().map(|b| b.clone_box()).collect();

                let mut refs: Vec<&mut MarginAccount> =
                    self.traders.iter_mut().map(|b| b.as_mut()).collect();
                let (left, right) = refs.split_at_mut(t_idx);
                let (taker_ref, right_rest) = right.split_first_mut().unwrap();
                let mut maker_refs: Vec<&mut MarginAccount> = Vec::with_capacity(5);
                for r in left {
                    maker_refs.push(*r);
                }
                for r in right_rest {
                    maker_refs.push(*r);
                }

                if batch_update_market_with_markets(
                    self.global.as_ref(),
                    self.now_ts_s,
                    self.bin_market.as_mut(),
                    self.bin_slab.as_mut(),
                    taker_ref,
                    &mut maker_refs,
                    &[self.perp_market.as_ref(), self.dcr_market.as_ref()],
                    &payload,
                )
                .is_err()
                {
                    self.bin_market.restore_from(&snap_mkt);
                    self.bin_slab.restore_from(&snap_slab);
                    for (i, snap) in snap_traders.into_iter().enumerate() {
                        self.traders[i].restore_from(&snap);
                    }
                }
            }
        }

        self.crank_deficit_recovery();
        self.assert_invariants(step, &format!("op={op}"), step.is_multiple_of(500));
    }

    /// Permissionless keeper crank (`0x20` direct deficit recovery mode, `[P0-3]`):
    /// Whenever cancelling a resting Binary Bid (`locked_order_usdc_micro`) or redeeming a resolved
    /// outcome leaves an account with `usdc_balance_micro < 0` and zero remaining collateral/positions,
    /// invoke `liquidate_partial_span_with_markets` to socialize residual bad debt onto `BackstopMlpVault`.
    fn crank_deficit_recovery(&mut self) {
        if self.mlp_vault.as_ref().total_equity_micro_usdc == 0 {
            return;
        }
        for idx in 0..self.traders.len() {
            let needs_crank = {
                let t = self.traders[idx].as_ref();
                let has_non_usdc = t.sol_lamports > 0 || t.jitosol_lamports > 0;
                let has_rem = has_non_usdc
                    || t.locked_order_usdc_micro > 0
                    || t.perp_positions
                        .iter()
                        .any(|p| p.is_active != 0 && p.base_lots != 0)
                    || t.outcome_positions.iter().any(|o| {
                        o.is_active != 0
                            && (o.yes_lots > 0 || o.no_lots > 0 || o.locked_order_lots > 0)
                    });
                t.usdc_balance_micro < 0 && (!has_rem || has_non_usdc)
            };
            if needs_crank {
                let liq_idx = (idx + 1) % self.traders.len();
                let mut refs: Vec<&mut MarginAccount> =
                    self.traders.iter_mut().map(|b| b.as_mut()).collect();
                let (ee_ref, or_ref) = if idx < liq_idx {
                    let (l, r) = refs.split_at_mut(liq_idx);
                    (&mut *l[idx], &mut *r[0])
                } else {
                    let (l, r) = refs.split_at_mut(idx);
                    (&mut *r[0], &mut *l[liq_idx])
                };
                let _ = liquidate_partial_span_with_markets(
                    self.now_ts_s,
                    self.global.as_ref(),
                    self.perp_market.as_mut(),
                    ee_ref,
                    or_ref,
                    self.mlp_vault.as_mut(),
                    None,
                    &[self.bin_market.as_ref(), self.dcr_market.as_ref()],
                    &LiquidateArgs {
                        target_group: 0,
                        max_lots: 1_000,
                    },
                );
            }
        }
    }

    fn execute_random_op(&mut self, rng: &mut DetRng, step: usize) {
        let op = rng.range(0, 14) as u8;
        let t_idx = rng.range(0, self.traders.len() as u64) as usize;
        let mc = rng.range(0, 3) as u8;
        let side = rng.range(0, 2) as u8;
        let is_no = rng.range(0, 2) as u8;
        let price_param = rng.range(0, 10_000) as u16;
        let qty_param = rng.range(0, 500);
        let flags_param = rng.range(0, 256) as u8;
        let dt_s = rng.range(1, 20) as i64;
        self.apply_op_code(
            op,
            t_idx,
            mc,
            side,
            is_no,
            price_param,
            qty_param,
            flags_param,
            dt_s,
            step,
        );
    }
}

// ============================================================================
// CAMPAIGN 1: 102,400-STEP PROPTEST STATEFUL CONSERVATION & PM-AMM SOLVENCY FUZZER
// ============================================================================

#[derive(Clone, Debug)]
struct FuzzStep {
    op: u8,
    trader_idx: u8,
    mkt_choice: u8,
    side: u8,
    is_no: u8,
    price_param: u16,
    qty_param: u16,
    flags_param: u8,
    dt_s: u8,
}

fn fuzz_step_strategy() -> impl Strategy<Value = FuzzStep> {
    (
        0u8..14,
        0u8..6,
        0u8..3,
        0u8..2,
        0u8..2,
        0u16..10_000,
        1u16..500,
        any::<u8>(),
        1u8..25,
    )
        .prop_map(
            |(
                op,
                trader_idx,
                mkt_choice,
                side,
                is_no,
                price_param,
                qty_param,
                flags_param,
                dt_s,
            )| {
                FuzzStep {
                    op,
                    trader_idx,
                    mkt_choice,
                    side,
                    is_no,
                    price_param,
                    qty_param,
                    flags_param,
                    dt_s,
                }
            },
        )
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 256, max_shrink_iters: 1024, ..ProptestConfig::default() })]

    /// 256 cases * 400 stateful instructions = **102,400 proptest instruction steps**
    /// verifying 0 micro-USDC drift, 0 OrderSlot leaks, and F_post <= F_pre <= 0 after EVERY step.
    #[test]
    fn proptest_102400_step_stateful_conservation_and_pm_amm_solvency(
        steps in proptest::collection::vec(fuzz_step_strategy(), 400..=400)
    ) {
        let mut harness = ExchangeHarness::new(1_000, 5_000);
        for (idx, s) in steps.iter().enumerate() {
            harness.apply_op_code(
                s.op,
                (s.trader_idx as usize) % harness.traders.len(),
                s.mkt_choice,
                s.side,
                s.is_no,
                s.price_param,
                s.qty_param as u64,
                s.flags_param,
                s.dt_s as i64,
                idx,
            );
        }
        harness.assert_invariants(steps.len(), "proptest_end", true);
    }

    /// 512 cases verifying multi-epoch crankless decay + zero late-LP dilution across arbitrary swap & LP times.
    #[test]
    fn proptest_pm_amm_multi_epoch_decay_and_zero_late_lp_dilution(
        init_prob_bps in 1_000u16..9_000,
        dt1_s in 600i64..40_000,
        dt2_s in 600i64..40_000,
        swap_lots in 5u64..80,
        late_lp_shares in 50u64..500,
        buy_yes in any::<bool>(),
    ) {
        let mut harness = ExchangeHarness::new(1_000, init_prob_bps);
        let t1 = harness.now_ts_s + dt1_s;
        {
            let (t0_slice, rest) = harness.traders.split_at_mut(1);
            let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            let _ = execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                t1,
                harness.bin_market.as_mut(),
                harness.bin_slab.as_mut(),
                t0_slice[0].as_mut(),
                &mut makers,
                &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
                &HybridTradeArgs {
                    side: if buy_yes { 1 } else { 0 },
                    is_no: if buy_yes { 0 } else { 1 },
                    limit_price_bps: if buy_yes { 9_500 } else { 500 },
                    max_lots: swap_lots,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            );
        }

        // Advance time by 1 second and verify no catastrophic double-decay
        let l_before = harness.bin_market.as_ref().amm_l_eff_q64.to_i128();
        sync_market_amm_decay(harness.bin_market.as_mut(), t1 + 1);
        let l_1s = harness.bin_market.as_ref().amm_l_eff_q64.to_i128();
        prop_assert!((l_before - l_1s) * 100 <= l_before.max(1));

        // Late LP joins at t2 = t1 + dt2_s, then immediately withdraws at t2:
        // must receive 0 bled USDC / 0 bled YES / 0 bled NO from prior decay!
        let t2 = (t1 + dt2_s).min(harness.bin_market.as_ref().expiry_ts_s - 120);
        if t2 > t1 + 10 {
            let mut late_lp = PodBox::<LpPosition>::new_init();
            let usdc_before_join = harness.traders[2].as_ref().usdc_balance_micro;
            let (dx_in, dy_in, _) = provide_pm_amm_liquidity_with_markets(
                Some(harness.global.as_ref()),
                t2,
                harness.bin_market.as_mut(),
                harness.traders[2].as_mut(),
                late_lp.as_mut(),
                &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
                &PmAmmLpArgs {
                    is_deposit: 1,
                    share_amount: late_lp_shares,
                },
            )
            .unwrap();
            let (yes_out, no_out, usdc_claim) = provide_pm_amm_liquidity_with_markets(
                Some(harness.global.as_ref()),
                t2,
                harness.bin_market.as_mut(),
                harness.traders[2].as_mut(),
                late_lp.as_mut(),
                &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
                &PmAmmLpArgs {
                    is_deposit: 0,
                    share_amount: late_lp_shares,
                },
            )
            .unwrap();
            prop_assert_eq!(usdc_claim, 0, "Late LP diluted pre-existing bled USDC!");
            prop_assert!(yes_out <= dx_in && no_out <= dy_in, "Late LP extracted extra tokens!");
            prop_assert!(harness.traders[2].as_ref().usdc_balance_micro <= usdc_before_join);
            harness.assert_invariants(0, "proptest_late_lp", false);
        }
    }

    /// 256 cases forcing >30% perp price moves UP/DOWN + bounce-back + cancelling both
    /// `ORDER_FLAG_EVICTED_ORPHAN` and new-epoch orders on the exact same physical tick.
    #[test]
    fn proptest_perp_30pct_recenter_and_evicted_orphan_cancel_safety(
        tick_offsets in proptest::collection::vec(10u16..9_900, 12..=24),
        up_shift_ticks in 2_100i64..6_500,
    ) {
        let mut harness = ExchangeHarness::new(0, 5_000);
        let mut placed_old: Vec<(usize, u16, u64, u16)> = Vec::new();

        for (i, &off) in tick_offsets.iter().enumerate() {
            let tid = i % harness.traders.len();
            let cid = harness.next_client_id;
            harness.next_client_id += 1;
            if let Ok(slot_idx) = place_maker_order_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                harness.traders[tid].as_mut(),
                &[harness.bin_market.as_ref(), harness.dcr_market.as_ref()],
                &PlaceMakerArgs {
                    side: (i & 1) as u8,
                    is_no: 0,
                    price_bps: off,
                    qty_lots: 10,
                    client_id: cid,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ) {
                let phys_t = harness.perp_slab.as_ref().orders[slot_idx as usize].price_bps;
                placed_old.push((tid, slot_idx, cid, phys_t));
            }
        }

        // Force >30% upward perp move (`recenter_perp_slab_o1`), then bounce back down
        let orig_center = harness.perp_slab.as_ref().header.base_global_tick + 4_992;
        recenter_perp_slab_o1(harness.perp_slab.as_mut(), orig_center + up_shift_ticks);
        recenter_perp_slab_o1(harness.perp_slab.as_mut(), orig_center);
        assert_slab_full_structural_integrity(harness.perp_slab.as_ref(), "recenter_bounce", 1);

        // Place new-epoch orders on the same physical ticks that old orders occupied
        let mut placed_new: Vec<(usize, u16, u64)> = Vec::new();
        for &(tid, _, _, phys_t) in &placed_old {
            let cid = harness.next_client_id;
            harness.next_client_id += 1;
            if let Ok(slot_idx) = place_maker_order_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 1,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                harness.traders[tid].as_mut(),
                &[harness.bin_market.as_ref(), harness.dcr_market.as_ref()],
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: phys_t.min(9_980),
                    qty_lots: 5,
                    client_id: cid,
                    flags: 0,
                    peg_or_ttl: 0,
                },
            ) {
                placed_new.push((tid, slot_idx, cid));
            }
        }

        // Cancel ALL old orders (including evicted orphans) AND ALL new-epoch orders
        for (tid, slot_idx, cid, _) in placed_old {
            let _ = cancel_order(
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                harness.traders[tid].as_mut(),
                &CancelOrderArgs {
                    order_slot_idx: slot_idx,
                    order_id: cid,
                },
            );
        }
        for (tid, slot_idx, cid) in placed_new {
            let _ = cancel_order(
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                harness.traders[tid].as_mut(),
                &CancelOrderArgs {
                    order_slot_idx: slot_idx,
                    order_id: cid,
                },
            );
        }

        assert_slab_full_structural_integrity(harness.perp_slab.as_ref(), "after_orphan_cleanup", 2);
        prop_assert_eq!(harness.perp_slab.as_ref().header.active_order_count, 0);
        prop_assert_eq!(count_free_list_slots(harness.perp_slab.as_ref()), SLAB_MAX_ORDERS);
    }
}

// ============================================================================
// CAMPAIGN 2: 100,000-STEP CONTINUOUS MULTI-MARKET CHAOS + SETTLEMENT & REDEEM
// ============================================================================

#[test]
fn campaign_100k_continuous_multi_market_chaos_and_settlement() {
    let t0 = Instant::now();
    let mut harness = ExchangeHarness::new(1_000, 5_000);
    let mut rng = DetRng::new(0x4D45_5249_4449_414E);

    const TOTAL_STEPS: usize = 100_000;
    for step in 0..TOTAL_STEPS {
        harness.execute_random_op(&mut rng, step);
    }
    harness.assert_invariants(TOTAL_STEPS, "post_100k_chaos", true);

    // Non-Parametric DCR 4-tier resolution (`0x21 -> 0x22 -> 0x23`) + `0x43` Redeem
    let msg = DcrAttestationMessage {
        domain: *DCR_DOMAIN_PREFIX,
        market_pubkey: [30u8; 32],
        resolution_spec_hash: [0xAA; 32],
        evidence_hash: [0xCD; 32],
        attestation_ts_s: harness.now_ts_s + 10,
        outcome_bps: 10_000,
    };
    let ed_ix = build_tee_ed25519_ix(&harness.tee_keys, &[0, 1, 2, 3, 4], &msg);
    let st = submit_dcr_fast_track_with_markets(
        harness.global.as_ref(),
        harness.dcr_market.as_mut(),
        harness.traders[0].as_mut(),
        [1u8; 32],
        &[30u8; 32],
        &ed_ix,
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        harness.now_ts_s + 10,
        &DcrProposeArgs {
            outcome_bps: 10_000,
            ed25519_ix_idx: 0,
            evidence_hash: [0xCD; 32],
        },
    )
    .unwrap();
    assert_eq!(st, DCR_STATE_FAST_TRACK_PENDING);
    harness.assert_invariants(TOTAL_STEPS + 1, "dcr_propose", true);

    let _chal = challenge_dcr_proposal_with_markets(
        Some(harness.global.as_ref()),
        harness.dcr_market.as_mut(),
        harness.traders[1].as_mut(),
        [2u8; 32],
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        harness.now_ts_s + 20,
        &DcrChallengeArgs {
            counter_outcome_bps: 0,
        },
    )
    .unwrap();
    harness.assert_invariants(TOTAL_STEPS + 2, "dcr_challenge", true);

    let _fin = finalize_dcr_resolution(
        harness.dcr_market.as_mut(),
        harness.traders[0].as_mut(),
        harness.now_ts_s + 1_000,
        &FinalizeDcrArgs {
            mode: 1,
            ed25519_ix_idx: 0,
        },
    )
    .unwrap();
    harness.assert_invariants(TOTAL_STEPS + 3, "dcr_finalize", true);

    // Redeem all traders on DCR market and verify 0 micro-USDC drift!
    for idx in 0..harness.traders.len() {
        let _ = redeem_resolved_outcome(
            harness.dcr_market.as_mut(),
            harness.traders[idx].as_mut(),
            Some(harness.tail_vault.as_mut()),
            &RedeemArgs { market_id: 2 },
        )
        .unwrap();
        harness.crank_deficit_recovery();
        harness.assert_invariants(TOTAL_STEPS + 4 + idx, "dcr_redeem", false);
    }

    // Settle Parametric Binary Market (`0x03`) and redeem all traders + collars
    let exp_ts = harness.bin_market.as_ref().expiry_ts_s;
    sync_pyth_lazer_and_jito(
        harness.global.as_mut(),
        harness.bin_market.as_mut(),
        Some(harness.bin_slab.as_mut()),
        (exp_ts as u64) * 1_000_000,
        260_000_000,
        10,
        11_850,
        50_000_000_000,
    )
    .unwrap();
    let _out_bps = settle_parametric_market(harness.bin_market.as_mut(), exp_ts + 10).unwrap();
    for idx in 0..harness.traders.len() {
        let _ = redeem_resolved_outcome(
            harness.bin_market.as_mut(),
            harness.traders[idx].as_mut(),
            Some(harness.tail_vault.as_mut()),
            &RedeemArgs { market_id: 1 },
        )
        .unwrap();
        harness.crank_deficit_recovery();
        harness.assert_invariants(TOTAL_STEPS + 20 + idx, "bin_redeem", false);
    }

    eprintln!(
        "[fuzzer-svm] Campaign 100k PASS: {TOTAL_STEPS} continuous chaos steps + DCR/Parametric settlement & redemptions verified in {}ms with 0 micro-USDC drift",
        t0.elapsed().as_millis()
    );
}

// ============================================================================
// CAMPAIGN 3: EXTREME 1-SLOT JUMPS (0.55->0.00 & 0.45->1.00) + 50% FLASH CRASH & JELLY SQUEEZE
// ============================================================================

#[test]
fn campaign_extreme_jumps_10x_collar_and_50pct_crash_jelly_squeeze() {
    // Part A: 1-slot instant jumps (0.55 -> 0.00 AND 0.45 -> 1.00) on 2x..10x Tranched Collars
    // with REAL 3-party short counterparty execution (`[P0-01]`)
    for (entry_bps, floor_bps, spot_final, expected_outcome) in [
        (5_500u16, 4_950u16, 190_000_000u64, 0u16), // ~10x collar, p: 0.55 -> 0.00
        (4_500u16, 4_050u16, 260_000_000u64, 10_000u16), // ~10x collar, p: 0.45 -> 1.00
    ] {
        let mut harness = ExchangeHarness::new(0, entry_bps);
        // Set zero taker fee on bin_market so exact 10.0x entry_bps decomposition is tested cleanly
        harness.bin_market.as_mut().base_taker_fee_bps = 0;
        harness.bin_market.as_mut().base_maker_rebate_bps = 0;

        // [P0-01] Regression Proof: attempting to open a Tranched Collar on an empty book (0 counterparties) MUST revert!
        {
            let (t0_s, rest_s) = harness.traders.split_at_mut(1);
            let mut mk: Vec<&mut MarginAccount> = rest_s.iter_mut().map(|b| b.as_mut()).collect();
            assert_eq!(
                open_tranched_collar_with_markets(
                    harness.global.as_ref(),
                    harness.now_ts_s,
                    harness.bin_market.as_mut(),
                    harness.bin_slab.as_mut(),
                    t0_s[0].as_mut(),
                    harness.tail_vault.as_mut(),
                    &mut mk,
                    &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
                    &TranchedCollarArgs {
                        lots: 1_000,
                        floor_bps,
                        limit_price_bps: entry_bps,
                    },
                ),
                Err(MeridianError::InsufficientVaultLiquidity)
            );
        }

        // Counterparty `traders[1]` posts real `Buy NO` liquidity (`c_short = 10_000 - entry_bps`)
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s,
            harness.bin_market.as_mut(),
            harness.bin_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
            &PlaceMakerArgs {
                side: 1,  // Buy
                is_no: 1, // NO -> Synthetic YES Ask at `entry_bps`
                price_bps: 10_000 - entry_bps,
                qty_lots: 1_000,
                client_id: 901,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        let tail_committed = {
            let (t0_s, rest_s) = harness.traders.split_at_mut(1);
            let mut mk: Vec<&mut MarginAccount> = rest_s.iter_mut().map(|b| b.as_mut()).collect();
            open_tranched_collar_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 1,
                harness.bin_market.as_mut(),
                harness.bin_slab.as_mut(),
                t0_s[0].as_mut(),
                harness.tail_vault.as_mut(),
                &mut mk,
                &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
                &TranchedCollarArgs {
                    lots: 1_000,
                    floor_bps,
                    limit_price_bps: entry_bps,
                },
            )
            .unwrap()
        };
        assert_eq!(tail_committed, 1_000 * (floor_bps as u64) * 100);
        harness.assert_invariants(1, "after_10x_collar", true);

        let exp_ts = harness.bin_market.as_ref().expiry_ts_s;
        sync_pyth_lazer_and_jito(
            harness.global.as_mut(),
            harness.bin_market.as_mut(),
            Some(harness.bin_slab.as_mut()),
            (exp_ts as u64) * 1_000_000,
            spot_final,
            10,
            11_850,
            10_000_000_000,
        )
        .unwrap();
        let res = settle_parametric_market(harness.bin_market.as_mut(), exp_ts + 5).unwrap();
        assert_eq!(res, expected_outcome);

        // Counterparty `traders[1]` redeems FIRST (testing order-independence of vault accounting!), then `traders[0]` redeems!
        let _ = redeem_resolved_outcome(
            harness.bin_market.as_mut(),
            harness.traders[1].as_mut(),
            Some(harness.tail_vault.as_mut()),
            &RedeemArgs { market_id: 1 },
        )
        .unwrap();
        harness.assert_invariants(2, "after_short_redeem_first", false);

        let _ = redeem_resolved_outcome(
            harness.bin_market.as_mut(),
            harness.traders[0].as_mut(),
            Some(harness.tail_vault.as_mut()),
            &RedeemArgs { market_id: 1 },
        )
        .unwrap();
        assert_eq!(harness.tail_vault.as_ref().locked_exposure_micro_usdc, 0);
        harness.assert_invariants(3, "after_1_slot_jump_redeem", true);
    }

    // Verify 3-market correlated cluster cap strictly bounds JuniorTailVault drawdown <= 9% < 10%
    let vault_eq = 10_000_000_000_000u64;
    let mut locked = 0u64;
    let mut group_exp = 0u64;
    for _m in 0..3 {
        let add = (vault_eq * 300) / 10_000; // 3% per market
        assert!(check_vault_allocation_caps(
            vault_eq, locked, 0, group_exp, add, 300, 900, 8_000
        ));
        locked += add;
        group_exp += add;
    }
    // 4th market in same risk group MUST be rejected by 9% group cap!
    assert!(!check_vault_allocation_caps(
        vault_eq, locked, 0, group_exp, 1, 300, 900, 8_000
    ));
    assert!((group_exp * 10_000) / vault_eq <= 900);

    // Part B: 50% 30-slot SOL Flash Crash + Thin-Book JELLY Squeeze + Partial Liq Monotonicity (ZERO TEST CHEATS!)
    let mut harness = ExchangeHarness::new(0, 5_000);
    // Thin-book JELLY attack: depth collapses from $100B to $5B in 1 slot -> Asymmetric EMA snaps DOWN instantly
    let d_collapsed = update_asymmetric_ema_depth(100_000_000_000, 5_000_000_000, 1);
    assert_eq!(
        d_collapsed, 5_000_000_000,
        "Fast-down EMA must snap immediately!"
    );
    // Attempting to open OI > 2.5 * d_collapsed MUST be blocked (`check_oi_ceiling == false`)
    assert!(!check_oi_ceiling(13_000_000_000, d_collapsed));

    // Trader 0 buys 500 SOL-PERP @ $200 + 100 YES outcomes
    place_maker_order_with_markets(
        harness.global.as_ref(),
        harness.now_ts_s,
        harness.bin_market.as_mut(),
        harness.bin_slab.as_mut(),
        harness.traders[1].as_mut(),
        &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
        &PlaceMakerArgs {
            side: 1,
            is_no: 1,
            price_bps: 5_000,
            qty_lots: 100,
            client_id: 1,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .unwrap();
    {
        let (t0_slice, rest) = harness.traders.split_at_mut(1);
        let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
        execute_hybrid_trade_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s + 1,
            harness.bin_market.as_mut(),
            harness.bin_slab.as_mut(),
            t0_slice[0].as_mut(),
            &mut makers,
            &[harness.perp_market.as_ref(), harness.dcr_market.as_ref()],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 100,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
    }
    place_maker_order_with_markets(
        harness.global.as_ref(),
        harness.now_ts_s + 1,
        harness.perp_market.as_mut(),
        harness.perp_slab.as_mut(),
        harness.traders[1].as_mut(),
        &[harness.bin_market.as_ref(), harness.dcr_market.as_ref()],
        &PlaceMakerArgs {
            side: 0,
            is_no: 0,
            price_bps: 200, // Real $200.00/SOL resting ask on `base_global_tick = 0`!
            qty_lots: 500,
            client_id: 2,
            flags: ORDER_FLAG_POST_ONLY,
            peg_or_ttl: 0,
        },
    )
    .unwrap();
    {
        let (t0_slice, rest) = harness.traders.split_at_mut(1);
        let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
        execute_hybrid_trade_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s + 2,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            t0_slice[0].as_mut(),
            &mut makers,
            &[harness.bin_market.as_ref(), harness.dcr_market.as_ref()],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 205,
                max_lots: 500,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
    }

    let (_, cur_eq, init_req, _) = evaluate_margin_account_span_health_with_markets(
        harness.global.as_ref(),
        harness.traders[0].as_ref(),
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        harness.now_ts_s + 3,
        false,
    );
    let excess = (cur_eq - (init_req * 11) / 10).max(0) as u64;
    deposit_or_withdraw_margin_with_markets(
        harness.now_ts_s + 3,
        harness.global.as_ref(),
        harness.traders[0].as_mut(),
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        &CollateralArgs {
            is_deposit: 0,
            asset_id: ASSET_USDC,
            amount: excess,
        },
    )
    .unwrap();
    harness.net_external_usdc_in -= excess as i128;

    // 50% SOL flash crash across 30 slots ($200 -> $100) — NO `cached_mark_price_q64` CHEAT!
    let mut ts = harness.now_ts_s + 4;
    for slot in 1..=30i64 {
        ts += 1;
        let spot = 200_000_000 - ((100_000_000 * slot) / 30) as u64;
        sync_pyth_lazer_and_jito(
            harness.global.as_mut(),
            harness.perp_market.as_mut(),
            Some(harness.perp_slab.as_mut()),
            (ts as u64) * 1_000_000,
            spot,
            10,
            11_850,
            5_000_000_000,
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            harness.global.as_mut(),
            harness.bin_market.as_mut(),
            Some(harness.bin_slab.as_mut()),
            (ts as u64) * 1_000_000,
            spot,
            10,
            11_850,
            5_000_000_000,
        )
        .unwrap();
    }

    let (h_before, _, _, _) = evaluate_margin_account_span_health_with_markets(
        harness.global.as_ref(),
        harness.traders[0].as_ref(),
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        ts,
        true,
    );
    assert!(
        h_before < 10_000,
        "P0-04 regression: Long perp stayed artificially healthy ({h_before}) during 50% SOL crash!"
    );

    {
        let (t0_slice, rest) = harness.traders.split_at_mut(1);
        let (slice_bps, closed) = liquidate_partial_span_with_markets(
            ts,
            harness.global.as_ref(),
            harness.perp_market.as_mut(),
            t0_slice[0].as_mut(),
            rest[1].as_mut(),
            harness.mlp_vault.as_mut(),
            None,
            &[harness.bin_market.as_ref()],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 1_000,
            },
        )
        .unwrap();
        assert!(slice_bps > 0 && closed > 0);
    }

    let (h_after, _, _, _) = evaluate_margin_account_span_health_with_markets(
        harness.global.as_ref(),
        harness.traders[0].as_ref(),
        &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
        ts,
        true,
    );
    assert!(
        h_after > h_before,
        "Non-monotonic partial liquidation: h_after={h_after} <= h_before={h_before}"
    );
    harness.assert_invariants(99, "after_50pct_crash_liq", true);
}

// ============================================================================
// GATE 2.6 EXPLOIT REGRESSION SUITE ([P0-1..5], [P1-4], [P1-5], [P2-1])
// ============================================================================

#[test]
fn gate_2_6_perp_pnl_funding_collar_span_and_drift_regressions() {
    // ------------------------------------------------------------------------
    // 1. [P0-1]: Perp Open / Reduce / Flip / Close Realized PnL Settlement +
    //    Underwater Close Withdrawal Block + Winner Profit Withdrawal Solvency
    // ------------------------------------------------------------------------
    {
        let mut harness = ExchangeHarness::new(0, 5_000);
        harness.perp_market.as_mut().base_taker_fee_bps = 0;
        harness.perp_market.as_mut().base_maker_rebate_bps = 0;
        harness.perp_market.as_mut().d_eff_micro_usdc = 10_000_000_000_000;

        // Reduce Trader 0's initial deposit down to $5,000 so underwater close is sharply tested
        let drain_to_5k = 250_000_000_000u64 - 5_000_000_000u64;
        deposit_or_withdraw_margin_with_markets(
            harness.now_ts_s,
            harness.global.as_ref(),
            harness.traders[0].as_mut(),
            &[],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: drain_to_5k,
            },
        )
        .unwrap();
        harness.net_external_usdc_in -= drain_to_5k as i128;

        // Open: Trader 0 buys 100 SOL-PERP @ $200 from Trader 1
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 200,
                qty_lots: 100,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 1,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 200,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }

        // Partial reduce at loss ($180) + Flip across 0 at $180 + Close back to 0 at $180:
        // Total realized loss on 100 lots bought @ $200 and closed @ $180 = -$2,000 ($3,000 equity left!)
        harness.perp_market.as_mut().last_funding_ts_s = harness.now_ts_s + 2;
        sync_pyth_lazer_and_jito(
            harness.global.as_mut(),
            harness.perp_market.as_mut(),
            Some(harness.perp_slab.as_mut()),
            ((harness.now_ts_s + 2) as u64) * 1_000_000,
            180_000_000,
            10,
            11_850,
            50_000_000_000,
        )
        .unwrap();

        let off_180 = (180 - harness.perp_slab.as_ref().header.base_global_tick) as u16;
        // Maker Trader 1 posts bid for 140 lots @ $180 -> Trader 0 sells 40 (partial reduce), then 100 (flips +60 -> -40)
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s + 2,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: off_180,
                qty_lots: 140,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            // Partial reduce 40 lots -> realizes -$800 into usdc_balance_micro!
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 3,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: off_180,
                    max_lots: 40,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(t0[0].as_ref().usdc_balance_micro, 4_200_000_000);
            assert_eq!(t0[0].as_ref().perp_positions[0].base_lots, 60);
            assert_eq!(
                t0[0].as_ref().perp_positions[0].quote_entry_micro_usdc,
                -12_000_000_000
            );

            // Flip 100 lots (+60 -> -40) @ $180 -> realizes remaining -$1,200 into usdc_balance_micro!
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 4,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: off_180,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(t0[0].as_ref().usdc_balance_micro, 3_000_000_000);
            assert_eq!(t0[0].as_ref().perp_positions[0].base_lots, -40);
            assert_eq!(
                t0[0].as_ref().perp_positions[0].quote_entry_micro_usdc,
                7_200_000_000
            );
        }

        // Close remaining -40 lots @ $180 -> base_lots == 0, quote_entry == 0, active_perp_mask == 0!
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s + 5,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: off_180,
                qty_lots: 40,
                client_id: 3,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 6,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: off_180,
                    max_lots: 40,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        assert_eq!(harness.traders[0].as_ref().perp_positions[0].base_lots, 0);
        assert_eq!(
            harness.traders[0].as_ref().perp_positions[0].quote_entry_micro_usdc,
            0
        );
        assert_eq!(harness.traders[0].as_ref().perp_positions[0].is_active, 0);
        assert_eq!(harness.traders[0].as_ref().active_perp_mask, 0);
        assert_eq!(
            harness.traders[0].as_ref().usdc_balance_micro,
            3_000_000_000
        );
        assert_eq!(
            harness.traders[1].as_ref().usdc_balance_micro,
            252_000_000_000
        );

        // [P0-1] Exploit Attempt: Underwater Trader 0 tries to withdraw original $5,000 -> MUST REVERT!
        assert_eq!(
            deposit_or_withdraw_margin_with_markets(
                harness.now_ts_s + 7,
                harness.global.as_ref(),
                harness.traders[0].as_mut(),
                &[],
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: 5_000_000_000,
                },
            ),
            Err(MeridianError::InsufficientMargin)
        );

        // Winning Counterparty Trader 1 withdraws their full $250,000 + $2,000 realized profit!
        deposit_or_withdraw_margin_with_markets(
            harness.now_ts_s + 7,
            harness.global.as_ref(),
            harness.traders[1].as_mut(),
            &[],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 252_000_000_000,
            },
        )
        .unwrap();
        harness.net_external_usdc_in -= 252_000_000_000;
        harness.assert_invariants(10, "p0_1_perp_pnl_closed_and_withdrawn", true);
    }

    // ------------------------------------------------------------------------
    // 2. [P0-4]: Perp Funding into `usdc_balance_micro` + Fragmented Dust Safety
    //    + Unsettled Funding in SPAN + Pre-`0x20` Lazy Funding Liquidation
    // ------------------------------------------------------------------------
    {
        // Dust-safe rounding proof: 3 fragmented Longs (+1, +1, +1) vs 1 Short (-3)
        let delta_cum_q64 = (ONE_Q64 * 333_333) / 1_000_000; // fractional 0.333333 micro-USDC/lot
        let owed_long = compute_perp_funding_owed_micro(1, delta_cum_q64);
        let owed_short = compute_perp_funding_owed_micro(-3, -delta_cum_q64);
        assert_eq!(owed_long, 1, "Long payer must round UP (ceil)");
        assert_eq!(owed_short, 0, "Short receiver must round DOWN (floor)");
        assert!(
            3 * owed_long + owed_short >= 0,
            "Net funding escrow must never go negative!"
        );

        let mut harness = ExchangeHarness::new(0, 5_000);
        harness.perp_market.as_mut().base_taker_fee_bps = 0;
        harness.perp_market.as_mut().base_maker_rebate_bps = 0;
        harness.perp_market.as_mut().d_eff_micro_usdc = 10_000_000_000_000;

        // Trader 0 leaves $2,100 USDC and opens Long 100 SOL-PERP @ $200 ($20,000 notional; init req = $2,000, maint req = $1,000)
        let drain = 250_000_000_000u64 - 2_100_000_000u64;
        deposit_or_withdraw_margin_with_markets(
            harness.now_ts_s,
            harness.global.as_ref(),
            harness.traders[0].as_mut(),
            &[],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: drain,
            },
        )
        .unwrap();
        harness.net_external_usdc_in -= drain as i128;

        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 200,
                qty_lots: 100,
                client_id: 11,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let mut makers: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 1,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 200,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }

        // Accrue +$12.00/lot cumulative funding against Longs / to Shorts ($1,200 total funding owed by Trader 0!)
        harness.perp_market.as_mut().cum_funding_long_q64 =
            AlignedI128::from_i128(12_000_000 * ONE_Q64);
        harness.perp_market.as_mut().cum_funding_short_q64 =
            AlignedI128::from_i128(-12_000_000 * ONE_Q64);

        // Before any trade crank, SPAN must ALREADY see unsettled -$1,200 funding -> equity = $900 < $1,000 -> H = 9,000 bps!
        let (h_unsettled, eq_unsettled, _, _) = evaluate_margin_account_span_health_with_markets(
            harness.global.as_ref(),
            harness.traders[0].as_ref(),
            &[harness.perp_market.as_ref()],
            harness.now_ts_s + 2,
            true,
        );
        assert_eq!(eq_unsettled, 900_000_000);
        assert_eq!(h_unsettled, 9_000);

        // `0x20` settles lazy funding directly into `usdc_balance_micro` BEFORE health check and liquidates!
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let (_, closed) = liquidate_partial_span_with_markets(
                harness.now_ts_s + 2,
                harness.global.as_ref(),
                harness.perp_market.as_mut(),
                t0[0].as_mut(),
                rest[0].as_mut(),
                harness.mlp_vault.as_mut(),
                None,
                &[],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 100,
                },
            )
            .unwrap();
            assert!(closed > 0);
        }
        harness.assert_invariants(20, "p0_4_funding_pre_0x20_liquidation", true);
    }

    // ------------------------------------------------------------------------
    // 3. [P0-3] & [P0-5]: Resolved/Expired Binary Zero Hedge Credit +
    //    Tranched Collar Senior Upside Cap at `target_prob_bps == 10_000`
    // ------------------------------------------------------------------------
    {
        let mut harness = ExchangeHarness::new(0, 5_500);
        harness.bin_market.as_mut().base_taker_fee_bps = 0;
        harness.bin_market.as_mut().base_maker_rebate_bps = 0;
        harness.perp_market.as_mut().base_taker_fee_bps = 0;
        harness.perp_market.as_mut().base_maker_rebate_bps = 0;
        harness.perp_market.as_mut().d_eff_micro_usdc = 10_000_000_000_000;

        // Counterparty Trader 1 posts 1,000 Buy NO @ 4,500 bps + Bid 50 SOL-PERP @ $200
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s,
            harness.bin_market.as_mut(),
            harness.bin_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 4_500,
                qty_lots: 1_000,
                client_id: 21,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            harness.global.as_ref(),
            harness.now_ts_s,
            harness.perp_market.as_mut(),
            harness.perp_slab.as_mut(),
            harness.traders[1].as_mut(),
            &[harness.bin_market.as_ref()],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 200,
                qty_lots: 50,
                client_id: 22,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Trader 0 opens 1,000 Tranched Collar lots (entry=5500, floor=4950 -> $55k trader coll, $495k tail debt)
        // AND shorts 50 SOL-PERP @ $200 ($10,000 notional -> +5% maint shock = -$500 perp loss).
        {
            let (t0, rest) = harness.traders.split_at_mut(1);
            let mut mk: Vec<&mut MarginAccount> = rest.iter_mut().map(|b| b.as_mut()).collect();
            open_tranched_collar_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 1,
                harness.bin_market.as_mut(),
                harness.bin_slab.as_mut(),
                t0[0].as_mut(),
                harness.tail_vault.as_mut(),
                &mut mk,
                &[harness.perp_market.as_ref()],
                &TranchedCollarArgs {
                    lots: 1_000,
                    floor_bps: 4_950,
                    limit_price_bps: 5_500,
                },
            )
            .unwrap();
            execute_hybrid_trade_with_markets(
                harness.global.as_ref(),
                harness.now_ts_s + 2,
                harness.perp_market.as_mut(),
                harness.perp_slab.as_mut(),
                t0[0].as_mut(),
                &mut mk,
                &[harness.bin_market.as_ref()],
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 200,
                    max_lots: 50,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }

        // [P0-5]: Test when `mark_prob_bps < collar_floor_bps` (e.g. 4,000 bps < floor 4,950 bps):
        // Collar mark equity = $0; true senior payout at YES (10,000) = 1,000 * (10,000 - 4,950)*100 = $505.00 (NOT $600.00!).
        harness.bin_market.as_mut().mark_price_q64 =
            AlignedI128::from_i128((4_000i128 * ONE_Q64) / 10_000);
        let span_loss_big = meridian_math::evaluate_group_span_loss_micro(
            200_000_000,
            1_500,
            0,
            &[meridian_math::SpanPerpLeg {
                base_lots: -18, // +15% shock ($200 -> $230) -> -$540.00 perp loss (`-540_000_000` micro-USDC)
                mark_price_micro: 200_000_000,
                oi_mult_bps: 10_000,
            }],
            &[meridian_math::SpanOutcomeLeg {
                yes_lots: 1_000,
                no_lots: 0,
                strike_price_micro: 201_000_000,
                mark_prob_bps: 4_000,
                collar_floor_bps: 4_950,
                phi_z_bps: 2_000,
                expiry_ts_s: 1_000_000_000, // kappa == 10_000 bps (100% credit)
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                is_tranched_collar: true,
                remaining_trader_coll_micro: 0,
                pyth_lazer_feed_id: 6,
            }],
        );
        // At (+15% = $230 >= $201 -> target_prob = 10,000):
        // Perp loss = -$540.00; Collar senior upside = +$505.00 (`-$35.00` net scenario loss)
        // + Basis floor (`1,000 * 2,400 * 5 = $12.00`) = `$47.00` (`47_000_000` micro-USDC)!
        assert_eq!(span_loss_big, 47_000_000);

        // [P0-3]: Advance past expiry WITHOUT resolving -> expired-unsettled binary gives ZERO Perp hedge credit!
        let post_exp = harness.bin_market.as_ref().expiry_ts_s + 10;
        let (_, _, req_expired, _) = evaluate_margin_account_span_health_with_markets(
            harness.global.as_ref(),
            harness.traders[0].as_ref(),
            &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
            post_exp,
            true,
        );
        // Short 50 SOL-PERP @ $200 standalone 5% maint loss = $500 (`500_000_000` micro-USDC) — ZERO collar hedge credit!
        assert!(req_expired >= 500_000_000);

        // Settle `0x03` at YES (`resolved_outcome_bps == 10_000`) -> `mark_price_q64` == `ONE_Q64`, AND resolved binary gives ZERO Perp hedge credit!
        let exact_exp_ts = harness.bin_market.as_ref().expiry_ts_s;
        sync_pyth_lazer_and_jito(
            harness.global.as_mut(),
            harness.bin_market.as_mut(),
            Some(harness.bin_slab.as_mut()),
            (exact_exp_ts as u64) * 1_000_000,
            260_000_000,
            10,
            11_850,
            50_000_000_000,
        )
        .unwrap();
        let out_bps = settle_parametric_market(harness.bin_market.as_mut(), post_exp).unwrap();
        assert_eq!(out_bps, 10_000);
        assert_eq!(
            harness.bin_market.as_ref().mark_price_q64.to_i128(),
            ONE_Q64
        );

        let (_, _, req_resolved, _) = evaluate_margin_account_span_health_with_markets(
            harness.global.as_ref(),
            harness.traders[0].as_ref(),
            &[harness.perp_market.as_ref(), harness.bin_market.as_ref()],
            post_exp + 1,
            true,
        );
        assert_eq!(
            req_resolved, 500_000_000,
            "Resolved binary MUST NOT grant Perp cliff hedge credit!"
        );
    }

    // ------------------------------------------------------------------------
    // 4. [P2-1]: Collar Tail-Funding Drift 1-Crank vs 73-Crank Exact Parity
    // ------------------------------------------------------------------------
    {
        let mut mkt_single = PodBox::<MarketState>::new_init();
        mkt_single.as_mut().market_id = 1;
        mkt_single.as_mut().instrument_kind = INSTRUMENT_BINARY_OUTCOME;
        mkt_single.as_mut().market_status = MARKET_STATUS_ACTIVE;

        let mut margin_single = PodBox::<MarginAccount>::new_init();
        margin_single.as_mut().active_outcome_mask = 1;
        let mut slot0 = OutcomePositionSlot::zeroed();
        slot0.yes_lots = 1_000;
        slot0.tranche_tail_debt_micro = 495_000_000;
        slot0.tranche_trader_collateral_micro = 55_000_000;
        slot0.last_cum_tail_funding_q64 = AlignedI128::from_i128(0);
        slot0.market_id = 1;
        slot0.leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
        slot0.collar_floor_bps = 4_950;
        slot0.collar_liq_buffer_bps = 50;
        slot0.is_active = 1;
        margin_single.as_mut().outcome_positions[0] = slot0;
        let mut margin_multi = margin_single.clone_box();

        // Total cumulative tail funding = 5% of tail debt (`ONE_Q64 / 20`) split across 73 uneven steps
        let total_cum = ONE_Q64 / 20;
        for step in 1..=73i128 {
            let cum_step = (total_cum * step) / 73;
            mkt_single.as_mut().cum_tail_funding_q64 = AlignedI128::from_i128(cum_step);
            sync_collar_slots_drift_lazy(mkt_single.as_ref(), margin_multi.as_mut());
        }
        mkt_single.as_mut().cum_tail_funding_q64 = AlignedI128::from_i128(total_cum);
        sync_collar_slots_drift_lazy(mkt_single.as_ref(), margin_single.as_mut());

        let s1 = &margin_single.as_ref().outcome_positions[0];
        let s73 = &margin_multi.as_ref().outcome_positions[0];
        assert_eq!(
            s1.collar_floor_bps, s73.collar_floor_bps,
            "Collar floor drift must be 100% crank-independent!"
        );
        assert_eq!(
            s1.tranche_trader_collateral_micro, s73.tranche_trader_collateral_micro,
            "Collar remaining trader collateral must be 100% crank-independent!"
        );
        assert_eq!(
            s1.tranche_trader_collateral_micro + 1_000 * (s1.collar_floor_bps as u64) * 100,
            550_000_000
        );
    }
}
