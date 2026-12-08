//! Single-Slab Intrusive Orderbook Engine (`crates/meridian-core/src/slab.rs`).
//!
//! Implements:
//! - 2-level hierarchical tick bitmap (`tzcnt` / `lzcnt` $O(1)$ best-bid/ask discovery),
//! - Price-complement involution $\mathcal{T}$ ($p_{\text{YES}} = 10000 - p_{\text{NO}}$) unifying `YES` and `NO` on one slab,
//! - $O(1)$ zero-iteration perpetual tick-window re-centering (`recenter_perp_slab_o1`) +
//!   `prepare_perp_tick_level_lazy` with `ORDER_FLAG_EVICTED_ORPHAN` slot conservation,
//! - Maker operations: `place_maker_order` (`0x30`), `cancel_order` (`0x10`),
//!   `cancel_up_to_tick` (`0x11`), and `reduce_order_qty` (`0x12`).

use meridian_math::{
    check_oi_ceiling, compute_convex_margin_multipliers_bps, compute_funding_oi_cap_micro,
    pool_value_v_q64, AlignedI128, EQ_OP_FUNDING_RATE_EMA,
};

use crate::clearing::{
    clear_expired_anomaly_profit_slots, evaluate_margin_account_span_health_with_markets,
    resolve_perp_mark_micro, verify_complete_active_markets_with_anomaly,
};
use crate::error::{MeridianError, MeridianResult};
use crate::payloads::{CancelOrderArgs, CancelUpToArgs, PlaceMakerArgs, ReduceOrderArgs};
use crate::state::{
    GlobalConfig, HierarchicalTickBitmap, MarginAccount, MarketState, OrderSlot, OrderbookSlab,
    PerpPositionSlot, TickLevel, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
    MARKET_STATUS_ACTIVE, ORDER_FLAG_ACTIVE, ORDER_FLAG_EVICTED_ORPHAN, ORDER_FLAG_IS_BID,
    ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY, ORDER_FLAG_RPI, ORDER_FLAG_SYNTHETIC_NO,
    PAUSE_FLAG_CANCEL_ONLY, PAUSE_FLAG_NEW_ORDERS, SENTINEL_SLOT, SLAB_L1_WORDS, SLAB_L2_WORDS,
    SLAB_MAX_ORDERS, SLAB_MAX_TICKS, SLAB_PERP_ACTIVE_WORDS,
};

/// Minimum notional floor (`$10.00 = 10_000_000` micro-USDC) for `ORDER_FLAG_RPI` quotes (defeats dust CU-bomb).
pub const MIN_RPI_NOTIONAL_MICRO: u64 = 10_000_000;

/// Maximum `ORDER_FLAG_RPI` slots skipped during a single non-batch `0x40` sweep (`<= ~2,560 CUs` worst case).
pub const MAX_RPI_SKIPS_PER_TRADE: u16 = 128;

// ============================================================================
// HIERARCHICAL TICK BITMAP OPERATIONS (`O(1)` TZCNT / LZCNT)
// ============================================================================

impl HierarchicalTickBitmap {
    /// Set tick `tick` (`0..9999`) active in $O(1)$ (4 CPU instructions).
    pub fn set_tick(&mut self, tick: u16) {
        let idx = tick as usize;
        if idx >= SLAB_MAX_TICKS {
            return;
        }
        let w2 = idx >> 6;
        let b2 = idx & 63;
        if let Some(w) = self.l2_words.get_mut(w2) {
            *w |= 1u64 << b2;
        }
        let w1 = w2 >> 6;
        let b1 = w2 & 63;
        if let Some(s) = self.l1_summary.get_mut(w1) {
            *s |= 1u64 << b1;
        }
    }

    /// Clear tick `tick` (`0..9999`) when its `TickLevel` becomes empty in $O(1)$.
    pub fn clear_tick(&mut self, tick: u16) {
        let idx = tick as usize;
        if idx >= SLAB_MAX_TICKS {
            return;
        }
        let w2 = idx >> 6;
        let b2 = idx & 63;
        let Some(w) = self.l2_words.get_mut(w2) else {
            return;
        };
        let next_w2 = *w & !(1u64 << b2);
        *w = next_w2;
        if next_w2 == 0 {
            let w1 = w2 >> 6;
            let b1 = w2 & 63;
            if let Some(s) = self.l1_summary.get_mut(w1) {
                *s &= !(1u64 << b1);
            }
        }
    }

    pub fn is_tick_active(&self, tick: u16) -> bool {
        let idx = tick as usize;
        if idx >= SLAB_MAX_TICKS {
            return false;
        }
        let w2 = idx >> 6;
        let b2 = idx & 63;
        self.l2_words
            .get(w2)
            .is_some_and(|&w| (w & (1u64 << b2)) != 0)
    }

    /// Find highest active physical tick in $O(1)$ using hardware `leading_zeros` (`lzcnt`).
    #[inline(never)]
    pub fn max_active_tick(&self) -> Option<u16> {
        for (w1, &s) in self.l1_summary.iter().enumerate().rev() {
            if s != 0 {
                let b1 = 63 - (s.leading_zeros() as usize);
                let w2 = (w1 << 6) + b1;
                if let Some(&word2) = self.l2_words.get(w2) {
                    if word2 != 0 {
                        let b2 = 63 - (word2.leading_zeros() as usize);
                        let tick = (w2 << 6) + b2;
                        if tick < SLAB_MAX_TICKS {
                            return Some(tick as u16);
                        }
                    }
                }
            }
        }
        None
    }

    /// Find lowest active physical tick in $O(1)$ using hardware `trailing_zeros` (`tzcnt`).
    #[inline(never)]
    pub fn min_active_tick(&self) -> Option<u16> {
        for (w1, &s) in self.l1_summary.iter().enumerate() {
            if s != 0 {
                let b1 = s.trailing_zeros() as usize;
                let w2 = (w1 << 6) + b1;
                if let Some(&word2) = self.l2_words.get(w2) {
                    if word2 != 0 {
                        let b2 = word2.trailing_zeros() as usize;
                        let tick = (w2 << 6) + b2;
                        if tick < SLAB_MAX_TICKS {
                            return Some(tick as u16);
                        }
                    }
                }
            }
        }
        None
    }

    /// Find lowest active physical tick strictly greater than `after_tick`.
    #[inline(never)]
    pub fn next_higher_active_tick(&self, after_tick: u16) -> Option<u16> {
        let start = (after_tick as usize).saturating_add(1);
        if start >= SLAB_MAX_TICKS {
            return None;
        }
        let mut w2 = start >> 6;
        let b2 = start & 63;
        let masked_first = self.l2_words.get(w2).copied().unwrap_or(0) & (!0u64 << b2);
        if masked_first != 0 {
            let bit = masked_first.trailing_zeros() as usize;
            let t = (w2 << 6) + bit;
            return if t < SLAB_MAX_TICKS {
                Some(t as u16)
            } else {
                None
            };
        }
        w2 = w2.saturating_add(1);
        while w2 < SLAB_L2_WORDS {
            let w1 = w2 >> 6;
            let b1 = w2 & 63;
            let s1 = self.l1_summary.get(w1).copied().unwrap_or(0) & (!0u64 << b1);
            if s1 != 0 {
                let next_b1 = s1.trailing_zeros() as usize;
                let target_w2 = (w1 << 6) + next_b1;
                if let Some(&word2) = self.l2_words.get(target_w2) {
                    if word2 != 0 {
                        let bit = word2.trailing_zeros() as usize;
                        let t = (target_w2 << 6) + bit;
                        return if t < SLAB_MAX_TICKS {
                            Some(t as u16)
                        } else {
                            None
                        };
                    }
                }
            }
            w2 = (w1 + 1) << 6;
        }
        None
    }

    /// Find highest active physical tick strictly less than `before_tick`.
    #[inline(never)]
    pub fn next_lower_active_tick(&self, before_tick: u16) -> Option<u16> {
        if before_tick == 0 {
            return None;
        }
        let end = (before_tick as usize) - 1;
        let mut w2 = end >> 6;
        let b2 = end & 63;
        let mask = if b2 == 63 {
            !0u64
        } else {
            (1u64 << (b2 + 1)) - 1
        };
        let masked_first = self.l2_words.get(w2).copied().unwrap_or(0) & mask;
        if masked_first != 0 {
            let bit = 63 - (masked_first.leading_zeros() as usize);
            return Some(((w2 << 6) + bit) as u16);
        }
        while w2 > 0 {
            let prev_w2 = w2 - 1;
            let w1 = prev_w2 >> 6;
            let b1 = prev_w2 & 63;
            let mask1 = if b1 == 63 {
                !0u64
            } else {
                (1u64 << (b1 + 1)) - 1
            };
            let s1 = self.l1_summary.get(w1).copied().unwrap_or(0) & mask1;
            if s1 != 0 {
                let target_b1 = 63 - (s1.leading_zeros() as usize);
                let target_w2 = (w1 << 6) + target_b1;
                if let Some(&word2) = self.l2_words.get(target_w2) {
                    if word2 != 0 {
                        let bit = 63 - (word2.leading_zeros() as usize);
                        return Some(((target_w2 << 6) + bit) as u16);
                    }
                }
            }
            w2 = w1 << 6;
        }
        None
    }
}

// ============================================================================
// PERPETUAL VIRTUAL TICK RING & O(1) RE-CENTERING
// ============================================================================

/// Convert a global integer price tick `global_tick` into `(phys_tick, word_epoch)` on the slab.
pub fn global_tick_to_phys_tick(
    slab: &OrderbookSlab,
    global_tick: i64,
) -> MeridianResult<(u16, u16)> {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        if !(1..=9_999).contains(&global_tick) {
            return Err(MeridianError::InvalidTickRange);
        }
        let word_epoch = (global_tick >> 6) as u16;
        return Ok((global_tick as u16, word_epoch));
    }

    let max_window_ticks = (SLAB_PERP_ACTIVE_WORDS * 64) as i64; // 9,984 ticks
    let offset = global_tick - slab.header.base_global_tick;
    if offset < 0 || offset >= max_window_ticks {
        return Err(MeridianError::InvalidTickRange);
    }
    let logical_w2 = (offset >> 6) as usize;
    let bit_in_word = (offset & 63) as usize;
    let phys_w2 = (slab.header.ring_word_offset as usize + logical_w2) % SLAB_PERP_ACTIVE_WORDS;
    let phys_tick = ((phys_w2 << 6) | bit_in_word) as u16;
    let word_epoch = ((global_tick >> 6) & 0xFFFF) as u16;
    Ok((phys_tick, word_epoch))
}

/// Convert a physical slab tick `phys_tick` back into its global integer tick.
#[inline(never)]
pub fn phys_tick_to_global_tick(slab: &OrderbookSlab, phys_tick: u16) -> i64 {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        return phys_tick as i64;
    }
    let phys_w2 = (phys_tick as usize) >> 6;
    let bit_in_word = (phys_tick as usize) & 63;
    let ring_off = slab.header.ring_word_offset as usize;
    let logical_w2 = (phys_w2 + SLAB_PERP_ACTIVE_WORDS - ring_off) % SLAB_PERP_ACTIVE_WORDS;
    slab.header.base_global_tick + ((logical_w2 as i64) << 6) + (bit_in_word as i64)
}

#[inline(never)]
fn scan_perp_ring_bid_word(l2: &[u64; SLAB_L2_WORDS], start: usize, end: usize) -> Option<u16> {
    let seg = l2.get(start..end)?;
    for (rel, &word) in seg.iter().enumerate().rev() {
        if word != 0 {
            let bit = 63 - (word.leading_zeros() as usize);
            return Some((((start + rel) << 6) + bit) as u16);
        }
    }
    None
}

#[inline(never)]
fn scan_perp_ring_ask_word(l2: &[u64; SLAB_L2_WORDS], start: usize, end: usize) -> Option<u16> {
    let seg = l2.get(start..end)?;
    for (rel, &word) in seg.iter().enumerate() {
        if word != 0 {
            let bit = word.trailing_zeros() as usize;
            return Some((((start + rel) << 6) + bit) as u16);
        }
    }
    None
}

/// Best canonical Bid tick (highest logical price) across both Outcome and rotated Perp slabs.
#[inline(never)]
pub fn best_bid_phys_tick(slab: &OrderbookSlab) -> Option<u16> {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME || slab.header.ring_word_offset == 0
    {
        return slab.bid_bitmap.max_active_tick();
    }
    let pivot_w2 = (slab.header.ring_word_offset as usize).min(SLAB_PERP_ACTIVE_WORDS);
    scan_perp_ring_bid_word(&slab.bid_bitmap.l2_words, 0, pivot_w2).or_else(|| {
        scan_perp_ring_bid_word(&slab.bid_bitmap.l2_words, pivot_w2, SLAB_PERP_ACTIVE_WORDS)
    })
}

/// Best canonical Ask tick (lowest logical price) across both Outcome and rotated Perp slabs.
#[inline(never)]
pub fn best_ask_phys_tick(slab: &OrderbookSlab) -> Option<u16> {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME || slab.header.ring_word_offset == 0
    {
        return slab.ask_bitmap.min_active_tick();
    }
    let pivot_w2 = (slab.header.ring_word_offset as usize).min(SLAB_PERP_ACTIVE_WORDS);
    scan_perp_ring_ask_word(&slab.ask_bitmap.l2_words, pivot_w2, SLAB_PERP_ACTIVE_WORDS)
        .or_else(|| scan_perp_ring_ask_word(&slab.ask_bitmap.l2_words, 0, pivot_w2))
}

/// Next higher logical Ask physical tick strictly above `after_phys_tick`,
/// aware of rotated `LinearPerp` ring wrapping (`Segment A: pivot..156`, then `Segment B: 0..pivot`).
#[inline(never)]
pub fn next_ask_phys_tick(slab: &OrderbookSlab, after_phys_tick: u16) -> Option<u16> {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME || slab.header.ring_word_offset == 0
    {
        return slab.ask_bitmap.next_higher_active_tick(after_phys_tick);
    }
    let pivot_w2 = (slab.header.ring_word_offset as usize).min(SLAB_PERP_ACTIVE_WORDS);
    let cur_w2 = (after_phys_tick as usize) >> 6;
    let cur_b = (after_phys_tick as usize) & 63;
    if cur_w2 >= SLAB_PERP_ACTIVE_WORDS {
        return None;
    }
    if cur_b < 63 {
        let masked =
            slab.ask_bitmap.l2_words.get(cur_w2).copied().unwrap_or(0) & (!0u64 << (cur_b + 1));
        if masked != 0 {
            let bit = masked.trailing_zeros() as usize;
            return Some(((cur_w2 << 6) + bit) as u16);
        }
    }
    if cur_w2 >= pivot_w2 {
        scan_perp_ring_ask_word(
            &slab.ask_bitmap.l2_words,
            cur_w2 + 1,
            SLAB_PERP_ACTIVE_WORDS,
        )
        .or_else(|| scan_perp_ring_ask_word(&slab.ask_bitmap.l2_words, 0, pivot_w2))
    } else {
        scan_perp_ring_ask_word(&slab.ask_bitmap.l2_words, cur_w2 + 1, pivot_w2)
    }
}

/// Next lower logical Bid physical tick strictly below `before_phys_tick`,
/// aware of rotated `LinearPerp` ring wrapping (`Segment B: 0..pivot` desc, then `Segment A: pivot..156` desc).
#[inline(never)]
pub fn next_bid_phys_tick(slab: &OrderbookSlab, before_phys_tick: u16) -> Option<u16> {
    if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME || slab.header.ring_word_offset == 0
    {
        return slab.bid_bitmap.next_lower_active_tick(before_phys_tick);
    }
    let pivot_w2 = (slab.header.ring_word_offset as usize).min(SLAB_PERP_ACTIVE_WORDS);
    let cur_w2 = (before_phys_tick as usize) >> 6;
    let cur_b = (before_phys_tick as usize) & 63;
    if cur_w2 >= SLAB_PERP_ACTIVE_WORDS {
        return None;
    }
    if cur_b > 0 {
        let masked =
            slab.bid_bitmap.l2_words.get(cur_w2).copied().unwrap_or(0) & ((1u64 << cur_b) - 1);
        if masked != 0 {
            let bit = 63 - (masked.leading_zeros() as usize);
            return Some(((cur_w2 << 6) + bit) as u16);
        }
    }
    if cur_w2 < pivot_w2 {
        scan_perp_ring_bid_word(&slab.bid_bitmap.l2_words, 0, cur_w2).or_else(|| {
            scan_perp_ring_bid_word(&slab.bid_bitmap.l2_words, pivot_w2, SLAB_PERP_ACTIVE_WORDS)
        })
    } else {
        scan_perp_ring_bid_word(&slab.bid_bitmap.l2_words, pivot_w2, cur_w2)
    }
}

#[inline(never)]
fn detach_tick_orphans(slab: &mut OrderbookSlab, phys_tick: usize, new_word_epoch: u16) {
    let Some(tick_ref) = slab.ticks.get(phys_tick) else {
        return;
    };
    let mut curr = tick_ref.head_slot;
    while curr != SENTINEL_SLOT {
        let Some(slot) = slab.orders.get_mut(curr as usize) else {
            break;
        };
        let next = slot.next_slot;
        if (slot.flags & ORDER_FLAG_ACTIVE) != 0 && (slot.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
            if (slot.flags & ORDER_FLAG_IS_BID) != 0 {
                slab.header.total_bid_lots =
                    slab.header.total_bid_lots.saturating_sub(slot.qty_lots);
            } else {
                slab.header.total_ask_lots =
                    slab.header.total_ask_lots.saturating_sub(slot.qty_lots);
            }
            slot.flags |= ORDER_FLAG_EVICTED_ORPHAN;
        }
        slot.prev_slot = SENTINEL_SLOT;
        slot.next_slot = SENTINEL_SLOT;
        curr = next;
    }
    if let Some(tick_mut) = slab.ticks.get_mut(phys_tick) {
        *tick_mut = TickLevel {
            head_slot: SENTINEL_SLOT,
            tail_slot: SENTINEL_SLOT,
            order_count: 0,
            word_epoch: new_word_epoch,
        };
    }
}

/// $O(1)$ Zero-Iteration Perpetual Tick Window Re-Centering (`~210 CUs`).
/// Shifts the 9,984-tick (`156` L2 words) circular window by `delta_words` without iterating
/// over the 10,000 `TickLevel` structs.
#[inline(never)]
pub fn recenter_perp_slab_o1(slab: &mut OrderbookSlab, new_mark_global_tick: i64) {
    if slab.header.instrument_kind != INSTRUMENT_LINEAR_PERP {
        return;
    }
    let center_tick = slab.header.base_global_tick + 4_992;
    let drift_ticks = new_mark_global_tick - center_tick;
    if drift_ticks.abs() < 2_048 {
        return;
    }

    let abs_delta_words = (drift_ticks.unsigned_abs() >> 6) as i64;
    let delta_words = if drift_ticks < 0 {
        -abs_delta_words
    } else {
        abs_delta_words
    };
    if delta_words == 0 {
        return;
    }
    let shift_count = (delta_words.unsigned_abs() as usize).min(SLAB_PERP_ACTIVE_WORDS);
    let old_ring_offset = slab.header.ring_word_offset as usize;

    for k in 0..shift_count {
        let phys_w2 = if delta_words > 0 {
            (old_ring_offset + k) % SLAB_PERP_ACTIVE_WORDS
        } else {
            (old_ring_offset + SLAB_PERP_ACTIVE_WORDS - 1 - (k % SLAB_PERP_ACTIVE_WORDS))
                % SLAB_PERP_ACTIVE_WORDS
        };
        let mut active_mask = slab.bid_bitmap.l2_words.get(phys_w2).copied().unwrap_or(0)
            | slab.ask_bitmap.l2_words.get(phys_w2).copied().unwrap_or(0);
        while active_mask != 0 {
            let bit = active_mask.trailing_zeros() as usize;
            active_mask &= active_mask - 1;
            let phys_tick = (phys_w2 << 6) | bit;
            detach_tick_orphans(slab, phys_tick, SENTINEL_SLOT);
        }
        if let Some(w) = slab.bid_bitmap.l2_words.get_mut(phys_w2) {
            *w = 0;
        }
        if let Some(w) = slab.ask_bitmap.l2_words.get_mut(phys_w2) {
            *w = 0;
        }
    }

    slab.header.base_global_tick += delta_words * 64;
    let ring_mod = SLAB_PERP_ACTIVE_WORDS as u64;
    let ring_sum = (old_ring_offset as i64) + delta_words;
    let next_ring = if ring_sum >= 0 {
        (ring_sum as u64) % ring_mod
    } else {
        let r = ring_sum.unsigned_abs() % ring_mod;
        if r == 0 {
            0
        } else {
            ring_mod - r
        }
    };
    slab.header.ring_word_offset = next_ring as u16;

    for w1 in 0..SLAB_L1_WORDS {
        let mut bid_s = 0u64;
        let mut ask_s = 0u64;
        let base_w2 = w1 << 6;
        let max_b = SLAB_L2_WORDS.saturating_sub(base_w2).min(64);
        for b in 0..max_b {
            if slab
                .bid_bitmap
                .l2_words
                .get(base_w2 + b)
                .copied()
                .unwrap_or(0)
                != 0
            {
                bid_s |= 1u64 << b;
            }
            if slab
                .ask_bitmap
                .l2_words
                .get(base_w2 + b)
                .copied()
                .unwrap_or(0)
                != 0
            {
                ask_s |= 1u64 << b;
            }
        }
        if let Some(s) = slab.bid_bitmap.l1_summary.get_mut(w1) {
            *s = bid_s;
        }
        if let Some(s) = slab.ask_bitmap.l1_summary.get_mut(w1) {
            *s = ask_s;
        }
    }
    slab.header.best_bid_hint_tick = best_bid_phys_tick(slab).unwrap_or(SENTINEL_SLOT);
    slab.header.best_ask_hint_tick = best_ask_phys_tick(slab).unwrap_or(SENTINEL_SLOT);
}

/// Lazy $O(1)$ amortized `TickLevel` epoch & zero-init guard invoked before inserting into `ticks[phys_tick]`.
/// Initializes previously unvisited zeroed ticks in $O(1)$ and detaches any stale orders from a prior `word_epoch`.
#[inline(never)]
pub fn prepare_perp_tick_level_lazy(
    slab: &mut OrderbookSlab,
    phys_tick: usize,
    expected_word_epoch: u16,
) {
    let p_u16 = phys_tick as u16;
    let is_active = slab.bid_bitmap.is_tick_active(p_u16) || slab.ask_bitmap.is_tick_active(p_u16);
    if !is_active {
        if let Some(t) = slab.ticks.get_mut(phys_tick) {
            *t = TickLevel {
                head_slot: SENTINEL_SLOT,
                tail_slot: SENTINEL_SLOT,
                order_count: 0,
                word_epoch: expected_word_epoch,
            };
        }
        return;
    }
    if slab
        .ticks
        .get(phys_tick)
        .is_some_and(|t| t.word_epoch == expected_word_epoch)
    {
        return;
    }
    detach_tick_orphans(slab, phys_tick, expected_word_epoch);
}

// ============================================================================
// O(1) SLAB INITIALIZATION, WATERMARK ALLOCATION & DEPTH MEASUREMENT
// ============================================================================

/// $O(1)$ zero-iteration `OrderbookSlab` initialization (`~1,200 CUs` on SBF vs `220,000 CUs` loop).
/// Exploits zero-initialized SVM account memory via `bump_alloc_watermark` + bitmap-gated lazy `TickLevel` init.
pub fn initialize_slab_in_place_with_tick_size(
    slab: &mut OrderbookSlab,
    market_key: [u8; 32],
    market_id: u16,
    instrument_kind: u8,
    base_global_tick: i64,
    bump: u8,
    tick_size_micro_usdc: u32,
) {
    // If re-initializing a dirty buffer in a host test, clear bitmaps first.
    if slab.header.order_seq_no != 0 || slab.header.bump_alloc_watermark != 0 {
        slab.bid_bitmap.l1_summary = [0; SLAB_L1_WORDS];
        slab.bid_bitmap.l2_words = [0; SLAB_L2_WORDS];
        slab.ask_bitmap.l1_summary = [0; SLAB_L1_WORDS];
        slab.ask_bitmap.l2_words = [0; SLAB_L2_WORDS];
    } else {
        slab.bid_bitmap.l1_summary = [0; SLAB_L1_WORDS];
        slab.ask_bitmap.l1_summary = [0; SLAB_L1_WORDS];
    }

    slab.header.discriminator = crate::DISC_ORDERBOOK_SLAB;
    slab.header.market_key = market_key;
    slab.header.order_seq_no = 0;
    slab.header.base_global_tick = base_global_tick;
    slab.header.total_bid_lots = 0;
    slab.header.total_ask_lots = 0;
    slab.header.market_id = market_id;
    slab.header.ring_word_offset = 0;
    slab.header.free_list_head = SENTINEL_SLOT;
    slab.header.active_order_count = 0;
    slab.header.best_bid_hint_tick = SENTINEL_SLOT;
    slab.header.best_ask_hint_tick = SENTINEL_SLOT;
    slab.header.oracle_peg_head_bid = SENTINEL_SLOT;
    slab.header.oracle_peg_head_ask = SENTINEL_SLOT;
    slab.header.bump = bump;
    slab.header.instrument_kind = instrument_kind;
    slab.header.bump_alloc_watermark = 0;
    slab.header.tick_size_micro_usdc = tick_size_micro_usdc.max(1);
    slab.header.set_oracle_peg_count(0);
    slab.header.set_oracle_peg_bid_lots(0);
    slab.header.set_oracle_peg_ask_lots(0);
}

/// Resolve the live mark price in micro-USDC for a Perp market (evaluating live `PROB_WEIGHTED`
/// equations against `extra_markets` via `resolve_perp_mark_micro`), or `0` for Binary markets.
#[inline(never)]
pub fn live_perp_mark_micro_with_markets(
    market: &MarketState,
    extra_markets: &[&MarketState],
) -> u64 {
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        return 0;
    }
    if market.is_prob_weighted_equation() {
        let mut mkt_refs: [&MarketState; 17] = [market; 17];
        let mut mkt_count = 1usize;
        for em in extra_markets.iter().take(16) {
            mkt_refs[mkt_count] = *em;
            mkt_count += 1;
        }
        resolve_perp_mark_micro(
            market.market_id,
            market.mark_price_q64,
            0,
            &mkt_refs[..mkt_count],
        )
        .max(1) as u64
    } else {
        (market.mark_price_q64.to_i128() >> 64).max(0) as u64
    }
}

/// Live oracle mark tick for `market` / `slab` using an explicit `live_mark_micro`
/// (bps `1..=9999` for Binary, global tick for Perp; when `live_mark_micro == 0` falls back to
/// `market.mark_price_q64 >> 64`, `[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn live_oracle_mark_tick_at_mark(
    market: &MarketState,
    slab: &OrderbookSlab,
    live_mark_micro: u64,
) -> i64 {
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as i64
    } else {
        let tick_sz = slab
            .header
            .tick_size_micro_usdc
            .max(market.tick_size_micro_usdc)
            .max(1) as u64;
        let mark_micro = if live_mark_micro > 0 {
            live_mark_micro.min(i64::MAX as u64) as i64
        } else {
            (market.mark_price_q64.to_i128() >> 64).max(0) as i64
        };
        let mkt_mark = if mark_micro > 0 {
            (((mark_micro as u64) / tick_sz) as i64).max(1)
        } else {
            0
        };
        let hdr_mark = slab.header.last_oracle_mark_tick();
        if mkt_mark > 0 {
            mkt_mark
        } else {
            hdr_mark.max(1)
        }
    }
}

/// Live oracle mark tick for `market` / `slab`, resolving live `PROB_WEIGHTED` equation marks
/// against `extra_markets` (`[G3.8d-AUDIT-P1-1]`).
pub fn live_oracle_mark_tick_with_markets(
    market: &MarketState,
    slab: &OrderbookSlab,
    extra_markets: &[&MarketState],
) -> i64 {
    let live_mark_micro = live_perp_mark_micro_with_markets(market, extra_markets);
    live_oracle_mark_tick_at_mark(market, slab, live_mark_micro)
}

/// Live oracle mark tick for `market` / `slab` (bps `1..=9999` for Binary, global tick for Perp).
pub fn live_oracle_mark_tick(market: &MarketState, slab: &OrderbookSlab) -> i64 {
    live_oracle_mark_tick_at_mark(market, slab, 0)
}

/// Compute the live effective global tick of an `ORDER_FLAG_ORACLE_PEGGED` slot in $O(1)$ (`0` CUs
/// on oracle updates!) at explicit `live_mark_micro`, respecting Binary escrow caps (`slot.price_bps`)
/// so `resting_bid_collateral` can never be over-drawn (`Kill-Shot #3`, `[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn effective_pegged_global_tick_at_mark(
    market: &MarketState,
    slab: &OrderbookSlab,
    slot: &OrderSlot,
    live_mark_micro: u64,
) -> i64 {
    let mark_tick = live_oracle_mark_tick_at_mark(market, slab, live_mark_micro);
    let raw = mark_tick.saturating_add(slot.peg_or_ttl_slots as i64);
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let clamped = raw.clamp(1, 9_999);
        let is_bid = (slot.flags & ORDER_FLAG_IS_BID) != 0;
        let is_syn_no = (slot.flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
        let cap = (slot.price_bps as i64).clamp(1, 9_999);
        match (is_bid, is_syn_no) {
            // Buy YES bid: cannot execute above escrowed YES cap `slot.price_bps`
            (true, false) => clamped.min(cap),
            // Buy NO (Syn Ask YES): cannot execute below escrowed YES floor `slot.price_bps` (so NO price <= 10000 - cap)
            (false, true) => clamped.max(cap),
            // Sell YES / Sell NO (share-backed): reprices freely across 1..=9999
            _ => clamped,
        }
    } else {
        raw.max(1)
    }
}

/// Compute the live effective global tick of an `ORDER_FLAG_ORACLE_PEGGED` slot in $O(1)$ (`0` CUs
/// on oracle updates!), respecting Binary escrow caps (`slot.price_bps`) so `resting_bid_collateral`
/// can never be over-drawn (`Kill-Shot #3`).
pub fn effective_pegged_global_tick(
    market: &MarketState,
    slab: &OrderbookSlab,
    slot: &OrderSlot,
) -> i64 {
    effective_pegged_global_tick_at_mark(market, slab, slot, 0)
}

/// Find the true best effective `OraclePegged` quote `(best_global_tick, slot_idx)` at explicit
/// `live_mark_micro` (`[G3-P1-3]`, `[G3.8d-AUDIT-P1-1]`):
/// - On `LinearPerp`: exact $O(1)$ head lookup (list sorted monotonically by `peg_or_ttl_slots` with no caps).
/// - On `BinaryOutcome`: scans past any escrow-capped head (`slot.price_bps`) with exact early exit
///   once `raw_curr = (mark + peg_offset).clamp(1, 9_999)` can no longer strictly beat `best_tick`,
///   guaranteeing strict price-time priority and eliminating cap-shadowing / crossed PostOnly books!
#[inline(never)]
pub fn best_pegged_quote_at_mark(
    market: &MarketState,
    slab: &OrderbookSlab,
    is_bid: bool,
    live_mark_micro: u64,
) -> Option<(i64, u16)> {
    let head = if is_bid {
        slab.header.oracle_peg_head_bid
    } else {
        slab.header.oracle_peg_head_ask
    };
    if head == SENTINEL_SLOT || (head as usize) >= SLAB_MAX_ORDERS {
        return None;
    }
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
        let sl = &slab.orders[head as usize];
        if (sl.flags & ORDER_FLAG_ACTIVE) == 0 {
            return None;
        }
        return Some((
            effective_pegged_global_tick_at_mark(market, slab, sl, live_mark_micro),
            head,
        ));
    }

    let mark_tick = live_oracle_mark_tick_at_mark(market, slab, live_mark_micro);
    let mut best_tick = if is_bid { i64::MIN } else { i64::MAX };
    let mut best_slot = SENTINEL_SLOT;
    let mut cur = head;
    let mut guard = 0usize;
    while cur != SENTINEL_SLOT && (cur as usize) < SLAB_MAX_ORDERS && guard < SLAB_MAX_ORDERS {
        guard += 1;
        let sl = &slab.orders[cur as usize];
        if (sl.flags & ORDER_FLAG_ACTIVE) != 0 && (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
            let raw_tick = mark_tick
                .saturating_add(sl.peg_or_ttl_slots as i64)
                .clamp(1, 9_999);
            if best_slot != SENTINEL_SLOT
                && ((is_bid && raw_tick <= best_tick) || (!is_bid && raw_tick >= best_tick))
            {
                break;
            }
            let eff_tick = effective_pegged_global_tick_at_mark(market, slab, sl, live_mark_micro);
            let is_better = best_slot == SENTINEL_SLOT
                || (is_bid && eff_tick > best_tick)
                || (!is_bid && eff_tick < best_tick);
            if is_better {
                best_tick = eff_tick;
                best_slot = cur;
            }
        }
        cur = sl.next_slot;
    }
    if best_slot != SENTINEL_SLOT {
        Some((best_tick, best_slot))
    } else {
        None
    }
}

/// Find the true best effective `OraclePegged` quote `(best_global_tick, slot_idx)` (`[G3-P1-3]`).
#[inline(never)]
pub fn best_pegged_quote(
    market: &MarketState,
    slab: &OrderbookSlab,
    is_bid: bool,
) -> Option<(i64, u16)> {
    best_pegged_quote_at_mark(market, slab, is_bid, 0)
}

/// Monotonic scan cursor for `best_pegged_quote_filtered_cursor` (`[G3.8c-P1-6]`),
/// ensuring leading `ORDER_FLAG_RPI` pegged nodes are NEVER re-walked or re-charged
/// against the shared `rpi_skips_rem` budget across `0x40` fill iterations.
#[derive(Clone, Copy)]
pub struct PegScanCursor {
    pub initialized: bool,
    pub head_slot: u16,
}

impl Default for PegScanCursor {
    #[inline(always)]
    fn default() -> Self {
        Self {
            initialized: false,
            head_slot: SENTINEL_SLOT,
        }
    }
}

/// RPI-aware version of [`best_pegged_quote`]: when `allow_rpi == false`, skips `ORDER_FLAG_RPI`
/// nodes up to `*skips_rem`, preserving Perp early-exit and Binary escrow-cap early-exit.
#[inline(never)]
pub fn best_pegged_quote_filtered(
    market: &MarketState,
    slab: &OrderbookSlab,
    is_bid: bool,
    allow_rpi: bool,
    skips_rem: &mut u16,
) -> Option<(i64, u16)> {
    let mut cursor = PegScanCursor::default();
    best_pegged_quote_filtered_cursor_at_mark(
        market,
        slab,
        is_bid,
        allow_rpi,
        &mut cursor,
        skips_rem,
        0,
    )
}

/// Cursor-amortized RPI-aware [`best_pegged_quote_at_mark`] (`[G3.8c-P1-6]`, `[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn best_pegged_quote_filtered_cursor_at_mark(
    market: &MarketState,
    slab: &OrderbookSlab,
    is_bid: bool,
    allow_rpi: bool,
    cursor: &mut PegScanCursor,
    skips_rem: &mut u16,
    live_mark_micro: u64,
) -> Option<(i64, u16)> {
    if allow_rpi {
        return best_pegged_quote_at_mark(market, slab, is_bid, live_mark_micro);
    }
    let head = if cursor.initialized {
        cursor.head_slot
    } else if is_bid {
        slab.header.oracle_peg_head_bid
    } else {
        slab.header.oracle_peg_head_ask
    };
    if head == SENTINEL_SLOT || (head as usize) >= SLAB_MAX_ORDERS {
        cursor.initialized = true;
        cursor.head_slot = SENTINEL_SLOT;
        return None;
    }

    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
        let mut cur = head;
        let mut guard = 0usize;
        while cur != SENTINEL_SLOT && (cur as usize) < SLAB_MAX_ORDERS && guard < SLAB_MAX_ORDERS {
            guard += 1;
            let sl = &slab.orders[cur as usize];
            if (sl.flags & ORDER_FLAG_ACTIVE) != 0 && (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
                if (sl.flags & ORDER_FLAG_RPI) != 0 {
                    if *skips_rem == 0 {
                        cursor.initialized = true;
                        cursor.head_slot = cur;
                        return None;
                    }
                    *skips_rem -= 1;
                    cur = sl.next_slot;
                    continue;
                }
                cursor.initialized = true;
                cursor.head_slot = cur;
                return Some((
                    effective_pegged_global_tick_at_mark(market, slab, sl, live_mark_micro),
                    cur,
                ));
            }
            cur = sl.next_slot;
        }
        cursor.initialized = true;
        cursor.head_slot = SENTINEL_SLOT;
        return None;
    }

    let mark_tick = live_oracle_mark_tick_at_mark(market, slab, live_mark_micro);
    let mut best_tick = if is_bid { i64::MIN } else { i64::MAX };
    let mut best_slot = SENTINEL_SLOT;
    let mut first_non_rpi_slot = SENTINEL_SLOT;
    let mut cur = head;
    let mut guard = 0usize;
    while cur != SENTINEL_SLOT && (cur as usize) < SLAB_MAX_ORDERS && guard < SLAB_MAX_ORDERS {
        guard += 1;
        let sl = &slab.orders[cur as usize];
        if (sl.flags & ORDER_FLAG_ACTIVE) != 0 && (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
            if (sl.flags & ORDER_FLAG_RPI) != 0 {
                if *skips_rem == 0 {
                    break;
                }
                *skips_rem -= 1;
                cur = sl.next_slot;
                continue;
            }
            if first_non_rpi_slot == SENTINEL_SLOT {
                first_non_rpi_slot = cur;
            }
            let raw_tick = mark_tick
                .saturating_add(sl.peg_or_ttl_slots as i64)
                .clamp(1, 9_999);
            if best_slot != SENTINEL_SLOT
                && ((is_bid && raw_tick <= best_tick) || (!is_bid && raw_tick >= best_tick))
            {
                break;
            }
            let eff_tick = effective_pegged_global_tick_at_mark(market, slab, sl, live_mark_micro);
            let is_better = best_slot == SENTINEL_SLOT
                || (is_bid && eff_tick > best_tick)
                || (!is_bid && eff_tick < best_tick);
            if is_better {
                best_tick = eff_tick;
                best_slot = cur;
            }
        }
        cur = sl.next_slot;
    }
    cursor.initialized = true;
    cursor.head_slot = if first_non_rpi_slot != SENTINEL_SLOT {
        first_non_rpi_slot
    } else {
        cur
    };
    if best_slot != SENTINEL_SLOT {
        Some((best_tick, best_slot))
    } else {
        None
    }
}

/// Cursor-amortized RPI-aware [`best_pegged_quote`] (`[G3.8c-P1-6]`).
#[inline(never)]
pub fn best_pegged_quote_filtered_cursor(
    market: &MarketState,
    slab: &OrderbookSlab,
    is_bid: bool,
    allow_rpi: bool,
    cursor: &mut PegScanCursor,
    skips_rem: &mut u16,
) -> Option<(i64, u16)> {
    best_pegged_quote_filtered_cursor_at_mark(market, slab, is_bid, allow_rpi, cursor, skips_rem, 0)
}

/// `[G3-P0-2]`: Enforce that any Event-Contingent Perp (`market.is_contingent_perp()`) may ONLY
/// accept new orders / trades while its underlying `event_market` is present in `extra_markets`,
/// `MARKET_STATUS_ACTIVE`, and strictly pre-expiry (`expiry_ts_s == 0 || now_ts_s < expiry_ts_s`).
#[inline(never)]
pub fn require_contingent_event_active(
    market: &MarketState,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
) -> MeridianResult<()> {
    if !market.is_contingent_perp() {
        return Ok(());
    }
    let ev_id = market.contingent_event_market_id();
    let ev_mkt = extra_markets
        .iter()
        .copied()
        .find(|m| m.market_id == ev_id)
        .ok_or(MeridianError::MarketNotActive)?;
    if ev_mkt.market_status != MARKET_STATUS_ACTIVE
        || (ev_mkt.expiry_ts_s > 0 && now_ts_s >= ev_mkt.expiry_ts_s)
    {
        return Err(MeridianError::MarketNotActive);
    }
    Ok(())
}

/// `[G3.8d-AUDIT-P0-1]`: Unconditionally require the linked Binary event `MarketState` in
/// `extra_markets` on every `0x30`/`0x40`/`0x41` entry for `PROB_WEIGHTED` Equation Perps,
/// preventing stale-mark band/collateral/pegged-repricing bypasses when a fresh taker or
/// maker has no pre-existing active position slot!
#[inline(never)]
pub fn require_prob_weighted_event_present(
    market: &MarketState,
    extra_markets: &[&MarketState],
) -> MeridianResult<()> {
    if !market.is_prob_weighted_equation() {
        return Ok(());
    }
    let ev_id = market.equation_linked_event_mkt_id();
    let has_event = extra_markets
        .iter()
        .any(|m| m.market_id == ev_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME);
    if !has_event {
        return Err(MeridianError::MissingMarketState);
    }
    Ok(())
}

/// Insert `slot_idx` into the intrusive doubly-linked `OraclePegged` list (`oracle_peg_head_bid`
/// sorted descending by `peg_or_ttl_slots`, or `oracle_peg_head_ask` sorted ascending, FIFO on ties).
#[inline(never)]
pub fn insert_oracle_peg_order(slab: &mut OrderbookSlab, slot_idx: u16, canonical_is_bid: bool) {
    let Some(new_off) = slab
        .orders
        .get(slot_idx as usize)
        .map(|s| s.peg_or_ttl_slots)
    else {
        return;
    };
    let head = if canonical_is_bid {
        slab.header.oracle_peg_head_bid
    } else {
        slab.header.oracle_peg_head_ask
    };

    if head == SENTINEL_SLOT {
        if let Some(s) = slab.orders.get_mut(slot_idx as usize) {
            s.prev_slot = SENTINEL_SLOT;
            s.next_slot = SENTINEL_SLOT;
        }
        if canonical_is_bid {
            slab.header.oracle_peg_head_bid = slot_idx;
        } else {
            slab.header.oracle_peg_head_ask = slot_idx;
        }
        slab.header
            .set_oracle_peg_count(slab.header.oracle_peg_count().saturating_add(1));
        return;
    }

    let mut prev = SENTINEL_SLOT;
    let mut curr = head;
    let mut guard = 0usize;
    while curr != SENTINEL_SLOT && guard < SLAB_MAX_ORDERS {
        guard = guard.saturating_add(1);
        let Some(curr_slot) = slab.orders.get(curr as usize) else {
            break;
        };
        let curr_off = curr_slot.peg_or_ttl_slots;
        let insert_before = if canonical_is_bid {
            new_off > curr_off // strictly better (higher) bid offset goes before; ties stay FIFO
        } else {
            new_off < curr_off // strictly better (lower) ask offset goes before; ties stay FIFO
        };
        if insert_before {
            break;
        }
        prev = curr;
        curr = curr_slot.next_slot;
    }

    if let Some(s) = slab.orders.get_mut(slot_idx as usize) {
        s.prev_slot = prev;
        s.next_slot = curr;
    }
    if prev != SENTINEL_SLOT {
        if let Some(p) = slab.orders.get_mut(prev as usize) {
            p.next_slot = slot_idx;
        }
    } else if canonical_is_bid {
        slab.header.oracle_peg_head_bid = slot_idx;
    } else {
        slab.header.oracle_peg_head_ask = slot_idx;
    }
    if curr != SENTINEL_SLOT {
        if let Some(c) = slab.orders.get_mut(curr as usize) {
            c.prev_slot = slot_idx;
        }
    }
    slab.header
        .set_oracle_peg_count(slab.header.oracle_peg_count().saturating_add(1));
}

/// Unlink `slot_idx` from the intrusive `OraclePegged` list in $O(1)$.
#[inline(never)]
pub fn unlink_oracle_peg_order(slab: &mut OrderbookSlab, slot_idx: u16, is_bid: bool) {
    let Some((prev, next)) = slab
        .orders
        .get(slot_idx as usize)
        .map(|s| (s.prev_slot, s.next_slot))
    else {
        return;
    };
    if prev != SENTINEL_SLOT {
        if let Some(p) = slab.orders.get_mut(prev as usize) {
            p.next_slot = next;
        }
    } else if is_bid {
        slab.header.oracle_peg_head_bid = next;
    } else {
        slab.header.oracle_peg_head_ask = next;
    }
    if next != SENTINEL_SLOT {
        if let Some(n) = slab.orders.get_mut(next as usize) {
            n.prev_slot = prev;
        }
    }
    slab.header
        .set_oracle_peg_count(slab.header.oracle_peg_count().saturating_sub(1));
}

/// Initialize a freshly zero-copy allocated `OrderbookSlab` in-place in $O(1)$ (`~1,200 CUs`).
#[inline(never)]
pub fn initialize_slab_in_place(
    slab: &mut OrderbookSlab,
    market_key: [u8; 32],
    market_id: u16,
    instrument_kind: u8,
    base_global_tick: i64,
    bump: u8,
) {
    let default_tick_micro = if instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        100
    } else {
        1_000_000
    };
    initialize_slab_in_place_with_tick_size(
        slab,
        market_key,
        market_id,
        instrument_kind,
        base_global_tick,
        bump,
        default_tick_micro,
    );
}

#[inline(always)]
pub const fn has_free_order_slot(slab: &OrderbookSlab) -> bool {
    slab.header.free_list_head != SENTINEL_SLOT
        || (slab.header.bump_alloc_watermark as usize) < SLAB_MAX_ORDERS
}

pub fn pop_free_order_slot(slab: &mut OrderbookSlab) -> MeridianResult<u16> {
    if slab.header.free_list_head != SENTINEL_SLOT {
        let idx = slab.header.free_list_head;
        let next = slab
            .orders
            .get(idx as usize)
            .ok_or(MeridianError::SlabFull)?
            .next_slot;
        slab.header.free_list_head = next;
        Ok(idx)
    } else if (slab.header.bump_alloc_watermark as usize) < SLAB_MAX_ORDERS {
        let idx = slab.header.bump_alloc_watermark;
        slab.header.bump_alloc_watermark = slab.header.bump_alloc_watermark.saturating_add(1);
        Ok(idx)
    } else {
        Err(MeridianError::SlabFull)
    }
}

#[inline(never)]
fn sum_slab_lots_at_tick(slab: &OrderbookSlab, pt: usize) -> u64 {
    let mut cur = slab.ticks.get(pt).map_or(SENTINEL_SLOT, |t| t.head_slot);
    let mut guard = 0usize;
    let mut lots_at_tick = 0u64;
    while cur != SENTINEL_SLOT && guard < SLAB_MAX_ORDERS {
        guard = guard.saturating_add(1);
        let Some(sl) = slab.orders.get(cur as usize) else {
            break;
        };
        if (sl.flags & ORDER_FLAG_ACTIVE) != 0
            && (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) == 0
            && (sl.flags & ORDER_FLAG_RPI) == 0
        {
            lots_at_tick = lots_at_tick.saturating_add(sl.qty_lots);
        }
        cur = sl.next_slot;
    }
    lots_at_tick
}

struct DepthBandCtx {
    is_binary: bool,
    is_bid: bool,
    mark_bps: i64,
    tick_sz: u64,
    lo_micro: u64,
    hi_micro: u64,
}

#[inline(never)]
fn sum_bitmap_depth_side(
    slab: &OrderbookSlab,
    bmap: &HierarchicalTickBitmap,
    ctx: &DepthBandCtx,
) -> u64 {
    let mut depth = 0u64;
    for (w1, &l1_val) in bmap.l1_summary.iter().enumerate() {
        let mut s1 = l1_val;
        while s1 != 0 {
            let b1 = s1.trailing_zeros() as usize;
            s1 &= s1 - 1;
            let w2 = (w1 << 6) + b1;
            let Some(&l2_val) = bmap.l2_words.get(w2) else {
                continue;
            };
            let mut w2v = l2_val;
            while w2v != 0 {
                let b2 = w2v.trailing_zeros() as usize;
                w2v &= w2v - 1;
                let pt = (w2 << 6) + b2;
                if pt >= SLAB_MAX_TICKS {
                    continue;
                }
                if ctx.is_binary {
                    if (pt as i64 - ctx.mark_bps).abs() <= 2_500 {
                        let lots = sum_slab_lots_at_tick(slab, pt);
                        let leg_bps = if ctx.is_bid {
                            pt as u64
                        } else {
                            10_000u64.saturating_sub(pt as u64)
                        };
                        depth = depth.saturating_add(lots.saturating_mul(leg_bps * 100));
                    }
                } else {
                    let gt = phys_tick_to_global_tick(slab, pt as u16);
                    let px_micro = (gt.max(1) as u64).saturating_mul(ctx.tick_sz);
                    if px_micro >= ctx.lo_micro && px_micro <= ctx.hi_micro {
                        let lots = sum_slab_lots_at_tick(slab, pt);
                        depth = depth.saturating_add(lots.saturating_mul(px_micro));
                    }
                }
            }
        }
    }
    depth
}

/// Compute genuine live executable depth (in micro-USDC) across active `OrderbookSlab` levels
/// within `±15%` (`Perp`) or `±2,000 bps` (`Binary`) of mark, plus `pm-AMM` `2 * V(z)` liquidity.
#[inline(never)]
pub fn compute_slab_book_depth_micro_usdc(market: &MarketState, slab: &OrderbookSlab) -> u64 {
    let mut depth_micro: u64 = 0;

    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let mark_bps = ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as i64;
        depth_micro = depth_micro
            .saturating_add(sum_bitmap_depth_side(
                slab,
                &slab.bid_bitmap,
                &DepthBandCtx {
                    is_binary: true,
                    is_bid: true,
                    mark_bps,
                    tick_sz: 1,
                    lo_micro: 0,
                    hi_micro: 0,
                },
            ))
            .saturating_add(sum_bitmap_depth_side(
                slab,
                &slab.ask_bitmap,
                &DepthBandCtx {
                    is_binary: true,
                    is_bid: false,
                    mark_bps,
                    tick_sz: 1,
                    lo_micro: 0,
                    hi_micro: 0,
                },
            ));
        let l_eff = market.amm_l_eff_q64.to_i128();
        if l_eff > 0 {
            let v_q64 = pool_value_v_q64(market.amm_score_z_q64.to_i128(), l_eff);
            let amm_depth_lots = ((v_q64.saturating_mul(2)) >> 64).max(0) as u64;
            depth_micro = depth_micro.saturating_add(amm_depth_lots.saturating_mul(1_000_000));
        }
        // `[G3-P1-4]`: True O(1) `OraclePegged` depth from running `SlabHeader` lot totals (`0` node walk!)
        let peg_bid_lots = slab.header.oracle_peg_bid_lots();
        let peg_ask_lots = slab.header.oracle_peg_ask_lots();
        if peg_bid_lots > 0 {
            depth_micro = depth_micro
                .saturating_add(peg_bid_lots.saturating_mul((mark_bps as u64).saturating_mul(100)));
        }
        if peg_ask_lots > 0 {
            let ask_leg_bps = 10_000u64.saturating_sub(mark_bps as u64);
            depth_micro = depth_micro
                .saturating_add(peg_ask_lots.saturating_mul(ask_leg_bps.saturating_mul(100)));
        }
    } else {
        let tick_sz = slab
            .header
            .tick_size_micro_usdc
            .max(market.tick_size_micro_usdc)
            .max(1) as u64;
        let mark_micro = (market.mark_price_q64.to_i128() >> 64).max(1) as u64;
        let lo_micro = (mark_micro * 85) / 100;
        let hi_micro = (mark_micro * 115) / 100;
        depth_micro = depth_micro
            .saturating_add(sum_bitmap_depth_side(
                slab,
                &slab.bid_bitmap,
                &DepthBandCtx {
                    is_binary: false,
                    is_bid: true,
                    mark_bps: 0,
                    tick_sz,
                    lo_micro,
                    hi_micro,
                },
            ))
            .saturating_add(sum_bitmap_depth_side(
                slab,
                &slab.ask_bitmap,
                &DepthBandCtx {
                    is_binary: false,
                    is_bid: false,
                    mark_bps: 0,
                    tick_sz,
                    lo_micro,
                    hi_micro,
                },
            ));
        // `[G3-P1-4]`: True O(1) `OraclePegged` depth from running `SlabHeader` lot totals (`0` node walk!)
        let peg_total_lots = slab
            .header
            .oracle_peg_bid_lots()
            .saturating_add(slab.header.oracle_peg_ask_lots());
        if peg_total_lots > 0 {
            depth_micro = depth_micro.saturating_add(peg_total_lots.saturating_mul(mark_micro));
        }
    }

    depth_micro
}

/// Enforce the `LinearPerp` price-band collar (`[R3-P0-1]` Layer a) against an explicit resolved
/// `mark_micro` (`resolve_perp_mark_micro` for `PROB_WEIGHTED` Equation Perps):
/// `|order_price_micro - mark_micro| * 10_000 <= mark_micro * band_bps`,
/// where `band_bps = (global.group_init_radius_bps[g] as u128 * 2).max(1_000)` (`±10%` default).
#[inline(never)]
pub fn is_perp_price_within_band_at_mark(
    global: &GlobalConfig,
    market: &MarketState,
    mark_micro: u64,
    order_price_micro: u64,
) -> bool {
    let m = mark_micro.max(1) as u128;
    let g = (market.risk_group_id as usize).min(2);
    let diff = (order_price_micro as u128).abs_diff(m);
    if market.equation_op() == EQ_OP_FUNDING_RATE_EMA {
        // Gate 5 `#6B` (`B-P1-4`): Widen floor to `max(m * band_bps / 10_000, par_micro / 5)` so
        // makers are never locked out near the `$5` (`-95% APR`) floor.
        let band_bps = ((global.group_init_radius_bps.get(g).copied().unwrap_or(0) as u128) * 4)
            .clamp(1_000, 5_000);
        let max_rel = crate::mul_div_u128_floor(m, band_bps, 10_000);
        let max_par = (market.funding_par_micro_usdc() / 5) as u128;
        return diff <= max_rel.max(max_par);
    }
    let rad = global.group_init_radius_bps.get(g).copied().unwrap_or(0) as u128;
    let band_bps = if market.is_equation_market() {
        (rad * 4).clamp(1_000, 5_000)
    } else {
        (rad * 2).max(1_000)
    };
    diff.saturating_mul(10_000) <= m.saturating_mul(band_bps)
}

/// Unified Gate 5 Perp Open-Interest ceiling check (`0x40`/`0x41`/`0x46`/`0x20`):
/// - `EQ_OP_FUNDING_RATE_EMA = 5` (`#6B`, `B-P0-2`): par-floored notional
///   `next_oi_lots * max(mark, par, unit_100pct) <= min(2.5 * d_eff_fund, 2.5% * d_gate_src)`.
/// - Pre-graduation Isolated Micro-Slab (`#7`, `R6`):
///   `next_oi_lots * mark <= min(2.5 * d_eff, 100 * bond)`.
/// - Core LinearPerp & Graduated Micro-Slab: `next_oi_lots * mark <= 2.5 * d_eff`.
#[inline(never)]
pub fn check_perp_oi_cap(
    market: &MarketState,
    slab: Option<&crate::state::SlabHeader>,
    next_oi_lots: u64,
    mark_micro: u64,
) -> bool {
    let m = mark_micro.max(1);
    if market.is_funding_rate_ema_equation() {
        let ref_px = m
            .max(market.funding_par_micro_usdc())
            .max(market.funding_unit_100pct_micro_usdc());
        let oi_notional = (next_oi_lots as u128).saturating_mul(ref_px as u128);
        let mut cap = compute_funding_oi_cap_micro(
            market.d_eff_micro_usdc,
            market.funding_source_d_gate_micro(),
        );
        // `[RT-P0-3]` V6.2: Pre-grad permissionless Funding Swaps MUST enforce BOTH caps (`min(funding_cap, 100 * bond)`)!
        if market.is_micro_slab_pre_grad() {
            let cap_bond = slab.map_or(0u128, |s| {
                (s.micro_bond_micro_usdc() as u128).saturating_mul(100)
            });
            cap = cap.min(cap_bond);
        }
        return oi_notional <= cap;
    }
    if market.is_micro_slab_pre_grad() {
        let oi_notional = (next_oi_lots as u128).saturating_mul(m as u128);
        let cap_deff = crate::mul_div_u128_floor(market.d_eff_micro_usdc as u128, 25, 10);
        let cap_bond = slab.map_or(0u128, |s| {
            (s.micro_bond_micro_usdc() as u128).saturating_mul(100)
        });
        return oi_notional <= cap_deff.min(cap_bond);
    }
    let next_oi_micro = next_oi_lots.saturating_mul(m);
    check_oi_ceiling(next_oi_micro, market.d_eff_micro_usdc)
}

#[inline(never)]
fn est_perp_order_notional_micro(
    qty_lots: u64,
    px_micro: u64,
    live_mark_micro: u64,
    lot_sz_raw: u64,
) -> u128 {
    let lot_sz = if lot_sz_raw == 0 {
        1_000_000u128
    } else {
        lot_sz_raw as u128
    };
    let eff_price = px_micro.min(live_mark_micro.max(1)) as u128;
    let prod = (qty_lots as u128)
        .saturating_mul(eff_price)
        .saturating_mul(lot_sz);
    crate::div_u128_floor(prod, 1_000_000)
}

/// Live BBO `(best_bid_global_tick, best_ask_global_tick)` merging static bitmap & `OraclePegged`
/// quotes (used by `0x46` Mode 2 strict BBO collar, `F-P1-1`).
#[inline(never)]
pub fn live_bbo_global_ticks(
    market: &MarketState,
    slab: &OrderbookSlab,
    live_perp_mark_micro: u64,
) -> (Option<i64>, Option<i64>) {
    let static_bid = best_bid_phys_tick(slab).map(|pt| phys_tick_to_global_tick(slab, pt));
    let peg_bid =
        best_pegged_quote_at_mark(market, slab, true, live_perp_mark_micro).map(|(g, _)| g);
    let best_bid = match (static_bid, peg_bid) {
        (Some(a), Some(b)) => Some(a.max(b)),
        (a, b) => a.or(b),
    };
    let static_ask = best_ask_phys_tick(slab).map(|pt| phys_tick_to_global_tick(slab, pt));
    let peg_ask =
        best_pegged_quote_at_mark(market, slab, false, live_perp_mark_micro).map(|(g, _)| g);
    let best_ask = match (static_ask, peg_ask) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (a, b) => a.or(b),
    };
    (best_bid, best_ask)
}

/// Enforce the `LinearPerp` price-band collar (`[R3-P0-1]` Layer a) using `market.mark_price_q64`.
pub fn is_perp_price_within_band(
    global: &GlobalConfig,
    market: &MarketState,
    order_price_micro: u64,
) -> bool {
    let mark_micro = (market.mark_price_q64.to_i128() >> 64).max(1) as u64;
    is_perp_price_within_band_at_mark(global, market, mark_micro, order_price_micro)
}

/// Apply the price-complement involution $\mathcal{T}$ for binary outcome markets:
/// - `Buy YES` at $p$ -> `(is_bid = true, is_syn_no = false, p_yes = p)`
/// - `Sell YES` at $p$ -> `(is_bid = false, is_syn_no = false, p_yes = p)`
/// - `Buy NO` at $p_{\text{NO}}$ -> `(is_bid = false [Syn Ask YES], is_syn_no = true, p_yes = 10000 - p_{\text{NO}})`
/// - `Sell NO` at $p_{\text{NO}}$ -> `(is_bid = true [Syn Bid YES], is_syn_no = true, p_yes = 10000 - p_{\text{NO}})`
#[inline(never)]
pub fn canonicalize_order_side_and_price(
    instrument_kind: u8,
    side_is_buy: bool,
    is_no_outcome: bool,
    price_bps: u16,
) -> MeridianResult<(bool, bool, u16)> {
    if instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        if !(1..=9_999).contains(&price_bps) {
            return Err(MeridianError::InvalidTickRange);
        }
        if !is_no_outcome {
            Ok((side_is_buy, false, price_bps))
        } else {
            let comp_yes_bps = 10_000u16 - price_bps;
            Ok((!side_is_buy, true, comp_yes_bps))
        }
    } else {
        if is_no_outcome {
            return Err(MeridianError::InvalidTickRange);
        }
        Ok((side_is_buy, false, price_bps))
    }
}

/// Compute the effective canonical tick price of an `OrderSlot`, dynamically re-indexing
/// `ORDER_FLAG_ORACLE_PEGGED` orders to `mark_tick + peg_offset_bps`.
pub fn effective_order_price_bps(slot: &OrderSlot, mark_tick_bps: u16) -> u16 {
    if (slot.flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
        let base = mark_tick_bps as i32 + (slot.peg_or_ttl_slots as i32);
        base.clamp(1, 9_999) as u16
    } else {
        slot.price_bps
    }
}

// ============================================================================
// MAKER ORDER PLACEMENT (`0x30`), CANCELLATION (`0x10`, `0x11`) & REDUCTION (`0x12`)
// ============================================================================

/// Place a resting maker order (`0x30` `PlaceMakerOrder`) onto the canonical `OrderbookSlab`.
/// Enforces `PostOnly` non-crossing, collateral/share reservation on `MarginAccount`,
/// live SPAN initial margin health (`evaluate_margin_account_span_health_with_markets`),
/// and exact `resting_bid_collateral_micro` tracking on `MarketState`.
pub fn place_maker_order(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &PlaceMakerArgs,
) -> MeridianResult<u16> {
    place_maker_order_with_markets(global, now_ts_s, market, slab, margin, &[], args)
}

/// Place a resting maker order (`0x30` `PlaceMakerOrder`) with optional verified live `MarketState`
/// references for multi-market cross-margin SPAN evaluation (`[P0-4]`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn place_maker_order_with_markets(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    args: &PlaceMakerArgs,
) -> MeridianResult<u16> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market.market_status != MARKET_STATUS_ACTIVE {
        return Err(MeridianError::MarketNotActive);
    }
    // `[RT-P0-8]` `FIRST_ORACLE_SYNCED`: Block trading on permissionless Pyth Binary/Simplex until first `0x02` print lands!
    if market.is_micro_pyth_unsynced() {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    // `[P1-4]`: Block resting orders on half-initialized permissionless Simplex clusters!
    if market.is_simplex_market() && market.is_micro_slab() {
        let n_out = market.simplex_n_outcomes();
        let full_mask = if (2..=8).contains(&n_out) {
            ((1u16 << n_out) - 1) as u8
        } else {
            0xFF
        };
        if market.simplex_outcome_idx() == 0 {
            if market.simplex_init_mask() != full_mask {
                return Err(MeridianError::MarketNotActive);
            }
        } else {
            // `[P1-2]`: Unconditionally require Anchor in `extra_markets` on micro Simplex child legs
            // so callers can NEVER bypass the half-initialized cluster guard by omitting Anchor!
            let anchor = extra_markets
                .iter()
                .copied()
                .find(|m| m.market_id == market.simplex_anchor_market_id())
                .ok_or(MeridianError::MissingMarketState)?;
            if anchor.simplex_init_mask() != full_mask {
                return Err(MeridianError::MarketNotActive);
            }
        }
    }
    // `[G3-P0-2]`: Contingent Perp markets MUST verify their event market is active & pre-expiry!
    require_contingent_event_active(market, extra_markets, now_ts_s)?;
    // `[G3.8d-AUDIT-P0-1]`: Unconditionally require linked Binary event market on `PROB_WEIGHTED` Perps!
    require_prob_weighted_event_present(market, extra_markets)?;
    if args.qty_lots == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.qty_lots > crate::oracle::MAX_ORDER_LOTS {
        return Err(MeridianError::MathOverflow);
    }
    if !has_free_order_slot(slab) {
        return Err(MeridianError::SlabFull);
    }

    let side_is_buy = args.side != 0;
    let is_no = args.is_no != 0;
    let is_oracle_pegged = (args.flags & ORDER_FLAG_ORACLE_PEGGED) != 0;
    // `[RT-P0-1 / #219 Point 4]`: Ban `ORDER_FLAG_ORACLE_PEGGED` on permissionless isolated outcomes
    // so resting bids lock 100% of max cost upfront and can NEVER debit USDC at match time!
    if is_oracle_pegged && market.is_micro_outcome_pre_grad() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let raw_price_bps = args.price_bps;
    let (canonical_is_bid, is_synthetic_no, raw_canonical_price_bps) = if is_oracle_pegged
        && market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && !(1..=9_999).contains(&raw_price_bps)
    {
        // Allow Binary OraclePegged callers to pass `price_bps == 0` to auto-anchor at live mark + offset
        let mark_bps = live_oracle_mark_tick(market, slab).clamp(1, 9_999);
        let eff_yes = mark_bps
            .saturating_add(args.peg_or_ttl as i64)
            .clamp(1, 9_999) as u16;
        if !is_no {
            (side_is_buy, false, eff_yes)
        } else {
            (!side_is_buy, true, eff_yes)
        }
    } else {
        canonicalize_order_side_and_price(
            market.instrument_kind,
            side_is_buy,
            is_no,
            args.price_bps,
        )?
    };

    let live_perp_mark_micro: u64 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        0
    } else {
        let mut m_buf = [&*market; 17];
        let mkt_refs = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        let g_spot = (global
            .group_spot_price_q64
            .get((market.risk_group_id as usize).min(2))
            .map_or(0, |p| p.to_i128())
            >> 64)
            .max(1) as i64;
        resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, mkt_refs).max(1)
            as u64
    };

    // Compute canonical price, physical tick / escrow cap, and live global tick
    let (phys_tick, word_epoch, perp_order_price_micro, global_order_tick, canonical_price_bps) =
        if is_oracle_pegged {
            let mark_tick = live_oracle_mark_tick_at_mark(market, slab, live_perp_mark_micro);
            let eff_global = mark_tick.saturating_add(args.peg_or_ttl as i64);
            if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                let eff_bps = eff_global.clamp(1, 9_999) as u16;
                // Escrow cap stored in `slot.price_bps`:
                // - Buy YES (`bid && !syn_no`): cap >= eff_bps (escrows up to `max(raw, eff)`)
                // - Buy NO (`!bid && syn_no`): YES floor <= eff_bps (escrows `10000 - min(raw, eff)`)
                // - Sell YES / Sell NO: share-backed (`eff_bps`)
                let cap_bps = match (canonical_is_bid, is_synthetic_no) {
                    (true, false) => raw_canonical_price_bps.max(eff_bps).clamp(1, 9_999),
                    (false, true) => raw_canonical_price_bps.min(eff_bps).clamp(1, 9_999),
                    _ => eff_bps,
                };
                (cap_bps, cap_bps >> 6, 0u64, eff_bps as i64, cap_bps)
            } else {
                if eff_global <= 0 {
                    return Err(MeridianError::InvalidTickRange);
                }
                let tick_sz = slab
                    .header
                    .tick_size_micro_usdc
                    .max(market.tick_size_micro_usdc)
                    .max(1) as u64;
                let order_price_micro = (eff_global as u64)
                    .checked_mul(tick_sz)
                    .ok_or(MeridianError::MathOverflow)?;
                if !is_perp_price_within_band_at_mark(
                    global,
                    market,
                    live_perp_mark_micro,
                    order_price_micro,
                ) {
                    return Err(MeridianError::InvalidTickRange);
                }
                (0u16, 0u16, order_price_micro, eff_global, 0u16)
            }
        } else if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            (
                raw_canonical_price_bps,
                raw_canonical_price_bps >> 6,
                0u64,
                raw_canonical_price_bps as i64,
                raw_canonical_price_bps,
            )
        } else {
            let global_tick = slab
                .header
                .base_global_tick
                .checked_add(raw_canonical_price_bps as i64)
                .ok_or(MeridianError::MathOverflow)?;
            if global_tick <= 0 {
                return Err(MeridianError::InvalidTickRange);
            }
            let tick_sz = slab
                .header
                .tick_size_micro_usdc
                .max(market.tick_size_micro_usdc)
                .max(1) as u64;
            let order_price_micro = (global_tick as u64)
                .checked_mul(tick_sz)
                .ok_or(MeridianError::MathOverflow)?;
            // `[R3-P0-1]` Layer (a): Enforce `LinearPerp` price-band collar around live `mark_price`!
            if !is_perp_price_within_band_at_mark(
                global,
                market,
                live_perp_mark_micro,
                order_price_micro,
            ) {
                return Err(MeridianError::InvalidTickRange);
            }
            let (pt, we) = global_tick_to_phys_tick(slab, global_tick)?;
            (
                pt,
                we,
                order_price_micro,
                global_tick,
                raw_canonical_price_bps,
            )
        };

    // `[P0-15]`: Anti-Dust `SlabFull` DoS Guard — evaluated strictly AFTER canonical price &
    // `ORDER_FLAG_ORACLE_PEGGED` resolution using resolved effective/escrow price and `lot_size_micro_usdc`
    // so attackers CANNOT bypass `$25.00` floor with fake `price_bps = 9_999` + negative `peg_or_ttl`!
    if slab.header.active_order_count >= SLAB_DUST_PRESSURE_ORDERS {
        let est_notional_micro: u128 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let eff_yes_bps = global_order_tick.clamp(1, 9_999) as u64;
            let eff_leg_bps = if is_synthetic_no {
                10_000u64.saturating_sub(eff_yes_bps)
            } else {
                eff_yes_bps
            };
            let cap_leg_bps = if is_synthetic_no {
                10_000u64.saturating_sub(canonical_price_bps as u64)
            } else {
                canonical_price_bps as u64
            };
            let eff_notional = (args.qty_lots as u128)
                .saturating_mul(eff_leg_bps as u128)
                .saturating_mul(100);
            let cap_notional = (args.qty_lots as u128)
                .saturating_mul(cap_leg_bps as u128)
                .saturating_mul(100);
            eff_notional.min(cap_notional)
        } else {
            est_perp_order_notional_micro(
                args.qty_lots,
                perp_order_price_micro,
                live_perp_mark_micro,
                market.lot_size_micro_usdc,
            )
        };
        if est_notional_micro < (SLAB_MIN_NOTIONAL_UNDER_PRESSURE_MICRO as u128) {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    // Anti-Dust CU-Bomb Floor for `ORDER_FLAG_RPI` quotes (`>= $10.00`, `Invention #3A`)
    if (args.flags & ORDER_FLAG_RPI) != 0 {
        let notional_micro: u128 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let eff_yes_bps = global_order_tick.clamp(1, 9_999) as u64;
            let leg_bps = if is_synthetic_no {
                10_000u64.saturating_sub(eff_yes_bps)
            } else {
                eff_yes_bps
            };
            (args.qty_lots as u128)
                .saturating_mul(leg_bps as u128)
                .saturating_mul(100)
        } else {
            est_perp_order_notional_micro(
                args.qty_lots,
                perp_order_price_micro,
                live_perp_mark_micro,
                market.lot_size_micro_usdc,
            )
        };
        if notional_micro < (MIN_RPI_NOTIONAL_MICRO as u128) {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    // Enforce strict non-crossing check against BOTH static CLOB and true best opposing OraclePegged quote (`[G3-P1-3]`, `[G3.8d-AUDIT-P1-1]`)!
    if canonical_is_bid {
        if let Some(best_ask_phys) = best_ask_phys_tick(slab) {
            let best_ask_global = phys_tick_to_global_tick(slab, best_ask_phys);
            if global_order_tick >= best_ask_global {
                return Err(MeridianError::PostOnlyWouldCross);
            }
        }
        if let Some((best_peg_ask, _)) =
            best_pegged_quote_at_mark(market, slab, false, live_perp_mark_micro)
        {
            if global_order_tick >= best_peg_ask {
                return Err(MeridianError::PostOnlyWouldCross);
            }
        }
    } else {
        if let Some(best_bid_phys) = best_bid_phys_tick(slab) {
            let best_bid_global = phys_tick_to_global_tick(slab, best_bid_phys);
            if global_order_tick <= best_bid_global {
                return Err(MeridianError::PostOnlyWouldCross);
            }
        }
        if let Some((best_peg_bid, _)) =
            best_pegged_quote_at_mark(market, slab, true, live_perp_mark_micro)
        {
            if global_order_tick <= best_peg_bid {
                return Err(MeridianError::PostOnlyWouldCross);
            }
        }
    }

    // Reserve collateral or outcome shares on `MarginAccount` + enforce live SPAN initial margin
    // + adverse limit-vs-mark spread margin (`[R3-P0-1]` Layer b) + Anti-JELLY convex multiplier (`[R3-P1-4]`)!
    reserve_maker_collateral_inner(
        global,
        now_ts_s,
        market,
        margin,
        extra_markets,
        canonical_is_bid,
        is_synthetic_no,
        canonical_price_bps,
        perp_order_price_micro,
        args.qty_lots,
    )?;

    // Pop a free OrderSlot in O(1) via recycled free list or bump watermark
    let slot_idx = pop_free_order_slot(slab)?;
    slab.header.active_order_count += 1;
    slab.header.order_seq_no = slab.header.order_seq_no.wrapping_add(1);

    let mut slot_flags = ORDER_FLAG_ACTIVE
        | (args.flags & (ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI));
    if canonical_is_bid {
        slot_flags |= ORDER_FLAG_IS_BID;
    }
    if is_synthetic_no {
        slot_flags |= ORDER_FLAG_SYNTHETIC_NO;
    }

    let client_order_id = if args.client_id != 0 {
        args.client_id
    } else {
        slab.header.order_seq_no
    };
    let owner_prefix = margin.margin_key_prefix();

    if is_oracle_pegged {
        // HumidiFi-style intrusive OraclePegged doubly-linked list (`0-CU` repricing on `0x02`!)
        let ord_slot = slab
            .orders
            .get_mut(slot_idx as usize)
            .ok_or(MeridianError::SlabFull)?;
        *ord_slot = OrderSlot {
            qty_lots: args.qty_lots,
            client_order_id,
            owner_margin_prefix: owner_prefix,
            price_bps: phys_tick,
            prev_slot: SENTINEL_SLOT,
            next_slot: SENTINEL_SLOT,
            flags: slot_flags,
            peg_or_ttl_slots: args.peg_or_ttl,
        };
        insert_oracle_peg_order(slab, slot_idx, canonical_is_bid);
        // `[G3.8c-P0-4]`: Exclude `ORDER_FLAG_RPI` pegged orders from public `oracle_peg_bid/ask_lots`
        // so un-crossable RPI liquidity NEVER inflates `d_eff_micro_usdc` or Anti-JELLY OI ceiling!
        if (slot_flags & ORDER_FLAG_RPI) == 0 {
            slab.header
                .add_oracle_peg_lots(canonical_is_bid, args.qty_lots);
        }
        if canonical_is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_add(args.qty_lots);
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_add(args.qty_lots);
        }
    } else {
        // Ensure target TickLevel matches current `word_epoch` (lazy init on zeroed slab + detach stale perp orphans)
        prepare_perp_tick_level_lazy(slab, phys_tick as usize, word_epoch);

        let t_idx = phys_tick as usize;
        let old_tail = slab
            .ticks
            .get(t_idx)
            .ok_or(MeridianError::InvalidTickRange)?
            .tail_slot;
        let ord_slot = slab
            .orders
            .get_mut(slot_idx as usize)
            .ok_or(MeridianError::SlabFull)?;
        *ord_slot = OrderSlot {
            qty_lots: args.qty_lots,
            client_order_id,
            owner_margin_prefix: owner_prefix,
            price_bps: phys_tick,
            prev_slot: old_tail,
            next_slot: SENTINEL_SLOT,
            flags: slot_flags,
            peg_or_ttl_slots: args.peg_or_ttl,
        };

        if old_tail != SENTINEL_SLOT {
            if let Some(prev) = slab.orders.get_mut(old_tail as usize) {
                prev.next_slot = slot_idx;
            }
        } else if let Some(tick) = slab.ticks.get_mut(t_idx) {
            tick.head_slot = slot_idx;
        }
        if let Some(tick) = slab.ticks.get_mut(t_idx) {
            tick.tail_slot = slot_idx;
            tick.order_count = tick.order_count.saturating_add(1);
        }

        if canonical_is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_add(args.qty_lots);
            slab.bid_bitmap.set_tick(phys_tick);
            slab.header.best_bid_hint_tick = best_bid_phys_tick(slab).unwrap_or(SENTINEL_SLOT);
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_add(args.qty_lots);
            slab.ask_bitmap.set_tick(phys_tick);
            slab.header.best_ask_hint_tick = best_ask_phys_tick(slab).unwrap_or(SENTINEL_SLOT);
        }
    }

    margin.open_order_count = margin.open_order_count.saturating_add(1);
    Ok(slot_idx)
}

/// Reserve maker collateral or existing outcome shares when placing a resting order,
/// enforcing full SPAN initial margin (`evaluate_margin_account_span_health_with_markets`)
/// across all open positions and resting Perp orders.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn reserve_maker_collateral(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    margin: &mut MarginAccount,
    canonical_is_bid: bool,
    is_synthetic_no: bool,
    canonical_price_bps: u16,
    qty_lots: u64,
) -> MeridianResult<()> {
    reserve_maker_collateral_with_markets(
        global,
        now_ts_s,
        market,
        margin,
        &[],
        canonical_is_bid,
        is_synthetic_no,
        canonical_price_bps,
        qty_lots,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn reserve_maker_collateral_with_markets(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    canonical_is_bid: bool,
    is_synthetic_no: bool,
    canonical_price_bps: u16,
    qty_lots: u64,
) -> MeridianResult<()> {
    let fallback_perp_px = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        0u64
    } else {
        let mut m_buf = [&*market; 17];
        let mkt_refs = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        let g_spot = (global
            .group_spot_price_q64
            .get((market.risk_group_id as usize).min(2))
            .map_or(0, |p| p.to_i128())
            >> 64)
            .max(1) as i64;
        resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, mkt_refs).max(1)
            as u64
    };
    reserve_maker_collateral_inner(
        global,
        now_ts_s,
        market,
        margin,
        extra_markets,
        canonical_is_bid,
        is_synthetic_no,
        canonical_price_bps,
        fallback_perp_px,
        qty_lots,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn reserve_maker_collateral_inner(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    canonical_is_bid: bool,
    is_synthetic_no: bool,
    canonical_price_bps: u16,
    perp_exec_price_micro: u64,
    qty_lots: u64,
) -> MeridianResult<()> {
    if qty_lots == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if qty_lots > crate::oracle::MAX_ORDER_LOTS {
        return Err(MeridianError::MathOverflow);
    }
    let qty_i64 = i64::try_from(qty_lots).map_err(|_| MeridianError::MathOverflow)?;

    margin.sync_active_masks();
    {
        let mut m_buf = [&*market; 17];
        let mkt_refs = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        verify_complete_active_markets_with_anomaly(margin, mkt_refs, true)?;
        clear_expired_anomaly_profit_slots(margin, mkt_refs, now_ts_s);
        // Gate 5 `#7` (`H-P1-2`): Reject `0x30` orders on ANY other market while micro-bound!
        if let Some(bound_id) = margin.bound_pre_grad_micro_market_id(mkt_refs) {
            if bound_id != market.market_id {
                return Err(MeridianError::UnauthorizedCaller);
            }
        }
    }

    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let is_micro_outcome = market.is_micro_outcome_pre_grad();
        let slot_idx = margin.find_or_alloc_outcome_slot(market)?;
        let is_cash_bid = canonical_is_bid != is_synthetic_no;
        let mut reserved_usdc: u64 = 0;
        if is_cash_bid {
            let eff_price_bps = if canonical_is_bid {
                canonical_price_bps as u64
            } else {
                10_000u64.saturating_sub(canonical_price_bps as u64)
            };
            let req_usdc = qty_lots
                .checked_mul(eff_price_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;
            let req_usdc_i64 = i64::try_from(req_usdc).map_err(|_| MeridianError::MathOverflow)?;
            let next_usdc = margin
                .usdc_balance_micro
                .checked_sub(req_usdc_i64)
                .ok_or(MeridianError::MathOverflow)?;
            // `Kill-Shot #2` + `[G3.6-P1-1]` + V6.2 `[RT-P0-1]`: Permissionless isolated outcomes are strictly cash-only USDC!
            let next_eff_usdc = margin.effective_usdc_for_spot_backing(next_usdc);
            let bad_spot = if is_micro_outcome {
                next_usdc < 0 || next_eff_usdc < 0
            } else {
                next_eff_usdc < 0
                    && crate::hybrid_router::conservative_net_spot_collateral_micro(
                        global,
                        next_eff_usdc,
                        margin.sol_lamports,
                        margin.jitosol_lamports,
                        false,
                    ) < 0
            };
            if bad_spot {
                margin.sync_active_masks();
                return Err(MeridianError::InsufficientMargin);
            }
            margin.usdc_balance_micro = next_usdc;
            margin.locked_order_usdc_micro = margin
                .locked_order_usdc_micro
                .checked_add(req_usdc)
                .ok_or(MeridianError::MathOverflow)?;
            market.resting_bid_collateral_micro = market
                .resting_bid_collateral_micro
                .checked_add(req_usdc)
                .ok_or(MeridianError::MathOverflow)?;
            reserved_usdc = req_usdc;
        } else {
            let pos = margin
                .outcome_positions
                .get_mut(slot_idx)
                .ok_or(MeridianError::PositionSlotsFull)?;
            let lot_ref = if is_synthetic_no {
                &mut pos.no_lots
            } else {
                &mut pos.yes_lots
            };
            if *lot_ref < qty_i64 {
                margin.sync_active_masks();
                return Err(MeridianError::InsufficientMargin);
            }
            *lot_ref -= qty_i64;
            pos.locked_order_lots = pos
                .locked_order_lots
                .checked_add(qty_lots)
                .ok_or(MeridianError::MathOverflow)?;
        }
        margin.sync_active_masks();
        // Verify locking collateral didn't breach portfolio SPAN initial margin!
        let (h_init, eq_init) = {
            let mut m_buf = [&*market; 17];
            let mkt_refs =
                crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
            let (h, eq, _, _) = evaluate_margin_account_span_health_with_markets(
                global, margin, mkt_refs, now_ts_s, false,
            );
            (h, eq)
        };
        if h_init < 10_000 || eq_init < 0 {
            // Roll back reservation before returning error
            if is_cash_bid {
                margin.locked_order_usdc_micro -= reserved_usdc;
                margin.usdc_balance_micro += reserved_usdc as i64;
                market.resting_bid_collateral_micro -= reserved_usdc;
            } else if let Some(pos) = margin.outcome_positions.get_mut(slot_idx) {
                pos.locked_order_lots -= qty_lots;
                if is_synthetic_no {
                    pos.no_lots += qty_i64;
                } else {
                    pos.yes_lots += qty_i64;
                }
            }
            margin.sync_active_masks();
            return Err(MeridianError::InsufficientMargin);
        }
    } else {
        // LinearPerp: track locked bid/ask lots and enforce full live SPAN initial margin health
        // + Anti-JELLY convex multiplier (`[R3-P1-4]`) + immediate adverse limit-vs-mark spread margin (`[R3-P0-1]` Layer b)!
        let mut m_buf = [&*market; 17];
        let mkt_refs = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        let p_idx = margin.find_or_alloc_perp_slot_for(market, mkt_refs)?;
        if market.is_contingent_perp() || market.is_micro_slab() {
            margin.set_contingent_perp_slot(p_idx, true);
        }
        let g_spot = (global
            .group_spot_price_q64
            .get((market.risk_group_id as usize).min(2))
            .map_or(0, |p| p.to_i128())
            >> 64)
            .max(1) as i64;
        let mark_micro =
            resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, mkt_refs)
                .max(1) as u64;
        let (prev_oi_mult_init, eff_abs_lots) = {
            let p = margin
                .perp_positions
                .get_mut(p_idx)
                .ok_or(MeridianError::PositionSlotsFull)?;
            p.cached_mark_price_q64 = AlignedI128::from_i128((mark_micro as i128) << 64);
            let prev_mult = p.oi_mult_init_bps;
            if canonical_is_bid {
                p.locked_bid_lots = p
                    .locked_bid_lots
                    .checked_add(qty_lots)
                    .ok_or(MeridianError::MathOverflow)?;
            } else {
                p.locked_ask_lots = p
                    .locked_ask_lots
                    .checked_add(qty_lots)
                    .ok_or(MeridianError::MathOverflow)?;
            }
            let lb = (p.locked_bid_lots.min(i64::MAX as u64)) as i64;
            let la = (p.locked_ask_lots.min(i64::MAX as u64)) as i64;
            let max_long = p.base_lots.saturating_add(lb);
            let max_short = p.base_lots.saturating_sub(la);
            (
                prev_mult,
                max_long.unsigned_abs().max(max_short.unsigned_abs()),
            )
        };
        let eff_notional_micro = eff_abs_lots.saturating_mul(mark_micro);
        let oi_notional_micro = market
            .open_interest_lots
            .max(eff_abs_lots)
            .saturating_mul(mark_micro);
        let (psi_init_eff, _) = compute_convex_margin_multipliers_bps(
            eff_notional_micro,
            oi_notional_micro,
            market.d_eff_micro_usdc.max(1),
        );
        if let Some(p) = margin.perp_positions.get_mut(p_idx) {
            p.oi_mult_init_bps = prev_oi_mult_init.max(psi_init_eff);
        }

        // Compute immediate adverse limit-vs-mark loss if this resting Perp quote is filled immediately:
        // - Bid above mark: (exec_px - mark) * qty_lots
        // - Ask below mark: (mark - exec_px) * qty_lots
        let adverse_spread_u64 = if perp_exec_price_micro > 0 {
            let per_lot_adverse = if canonical_is_bid {
                perp_exec_price_micro.saturating_sub(mark_micro)
            } else {
                mark_micro.saturating_sub(perp_exec_price_micro)
            };
            per_lot_adverse
                .checked_mul(qty_lots)
                .ok_or(MeridianError::MathOverflow)?
        } else {
            0
        };
        let adverse_spread_i64 =
            i64::try_from(adverse_spread_u64).map_err(|_| MeridianError::MathOverflow)?;

        let (h_init, eq_init, req_init) = {
            let (h, eq, req, _) = evaluate_margin_account_span_health_with_markets(
                global, margin, mkt_refs, now_ts_s, false,
            );
            (h, eq, req)
        };
        let eff_eq_init = eq_init.saturating_sub(adverse_spread_i64);
        if h_init < 10_000 || eff_eq_init <= 0 || eff_eq_init < req_init {
            if let Some(p) = margin.perp_positions.get_mut(p_idx) {
                if canonical_is_bid {
                    p.locked_bid_lots -= qty_lots;
                } else {
                    p.locked_ask_lots -= qty_lots;
                }
                p.oi_mult_init_bps = prev_oi_mult_init;
            }
            margin.sync_active_masks();
            return Err(MeridianError::InsufficientMargin);
        }
    }
    Ok(())
}

/// Recompute Anti-JELLY convex margin multipliers (`oi_mult_init_bps`, `oi_mult_maint_bps`) on a
/// `PerpPositionSlot` after fills (`0x40`) or liquidations (`0x20`) while preserving resting-order
/// concentration margin (`locked_bid_lots` / `locked_ask_lots`) so a 1-lot round-trip fill can
/// never reset a whale resting order's `oi_mult_init_bps` back to `10_000` (`[R3-P1-4]`).
#[inline(never)]
pub fn recompute_perp_slot_convex_multipliers(
    slot: &mut PerpPositionSlot,
    d_eff_micro_usdc: u64,
    mark_micro: u64,
    oi_lots: u64,
) {
    let d_eff_nz = d_eff_micro_usdc.max(1);
    let base_abs = slot.base_lots.unsigned_abs();
    let lb = (slot.locked_bid_lots.min(i64::MAX as u64)) as i64;
    let la = (slot.locked_ask_lots.min(i64::MAX as u64)) as i64;
    let eff_abs = slot
        .base_lots
        .saturating_add(lb)
        .unsigned_abs()
        .max(slot.base_lots.saturating_sub(la).unsigned_abs());

    if eff_abs == base_abs {
        if base_abs == 0 {
            slot.oi_mult_init_bps = 10_000;
            slot.oi_mult_maint_bps = 10_000;
        } else {
            let (psi_init, psi_maint) = compute_convex_margin_multipliers_bps(
                base_abs.saturating_mul(mark_micro),
                oi_lots.max(base_abs).saturating_mul(mark_micro),
                d_eff_nz,
            );
            slot.oi_mult_init_bps = psi_init;
            slot.oi_mult_maint_bps = psi_maint;
        }
    } else {
        if eff_abs == 0 {
            slot.oi_mult_init_bps = 10_000;
        } else {
            let (psi_init, _) = compute_convex_margin_multipliers_bps(
                eff_abs.saturating_mul(mark_micro),
                oi_lots.max(eff_abs).saturating_mul(mark_micro),
                d_eff_nz,
            );
            slot.oi_mult_init_bps = psi_init;
        }
        if base_abs == 0 {
            slot.oi_mult_maint_bps = 10_000;
        } else {
            let (_, psi_maint) = compute_convex_margin_multipliers_bps(
                base_abs.saturating_mul(mark_micro),
                oi_lots.max(base_abs).saturating_mul(mark_micro),
                d_eff_nz,
            );
            slot.oi_mult_maint_bps = psi_maint;
        }
    }
}

/// Release reserved collateral or outcome shares back to `MarginAccount` on cancel/reduce.
#[inline(never)]
pub fn release_maker_collateral(
    market: &mut MarketState,
    margin: &mut MarginAccount,
    phys_tick: u16,
    slot_flags: u8,
    qty_lots: u64,
) -> MeridianResult<()> {
    release_maker_collateral_at_mark(market, margin, phys_tick, slot_flags, qty_lots, 0)
}

/// Release reserved collateral or outcome shares back to `MarginAccount` on cancel/reduce,
/// resolving live `PROB_WEIGHTED` mark from `extra_markets` when recomputing `oi_mult_init_bps`
/// (`[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn release_maker_collateral_with_markets(
    market: &mut MarketState,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    phys_tick: u16,
    slot_flags: u8,
    qty_lots: u64,
) -> MeridianResult<()> {
    let live_mark = live_perp_mark_micro_with_markets(market, extra_markets);
    release_maker_collateral_at_mark(market, margin, phys_tick, slot_flags, qty_lots, live_mark)
}

/// Release reserved collateral or outcome shares back to `MarginAccount` using explicit
/// `live_mark_micro` (`[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn release_maker_collateral_at_mark(
    market: &mut MarketState,
    margin: &mut MarginAccount,
    phys_tick: u16,
    slot_flags: u8,
    qty_lots: u64,
    live_mark_micro: u64,
) -> MeridianResult<()> {
    let canonical_is_bid = (slot_flags & ORDER_FLAG_IS_BID) != 0;
    let is_synthetic_no = (slot_flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
    let qty_i64 = i64::try_from(qty_lots).map_err(|_| MeridianError::MathOverflow)?;

    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let slot_idx = margin.find_or_alloc_outcome_slot(market)?;
        if canonical_is_bid != is_synthetic_no {
            let eff_price_bps = if canonical_is_bid {
                phys_tick as u64
            } else {
                10_000u64.saturating_sub(phys_tick as u64)
            };
            let refund_usdc = qty_lots
                .checked_mul(eff_price_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;
            let refund_i64 = i64::try_from(refund_usdc).map_err(|_| MeridianError::MathOverflow)?;
            margin.locked_order_usdc_micro =
                margin.locked_order_usdc_micro.saturating_sub(refund_usdc);
            margin.usdc_balance_micro = margin
                .usdc_balance_micro
                .checked_add(refund_i64)
                .ok_or(MeridianError::MathOverflow)?;
            market.resting_bid_collateral_micro = market
                .resting_bid_collateral_micro
                .saturating_sub(refund_usdc);
        } else if let Some(pos) = margin.outcome_positions.get_mut(slot_idx) {
            pos.locked_order_lots = pos.locked_order_lots.saturating_sub(qty_lots);
            let lot_ref = if is_synthetic_no {
                &mut pos.no_lots
            } else {
                &mut pos.yes_lots
            };
            *lot_ref = lot_ref
                .checked_add(qty_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }
    } else {
        let p_idx = margin.find_or_alloc_perp_slot(market.market_id, market.risk_group_id)?;
        let p = margin
            .perp_positions
            .get_mut(p_idx)
            .ok_or(MeridianError::PositionSlotsFull)?;
        if canonical_is_bid {
            p.locked_bid_lots = p.locked_bid_lots.saturating_sub(qty_lots);
        } else {
            p.locked_ask_lots = p.locked_ask_lots.saturating_sub(qty_lots);
        }
        if p.base_lots == 0 && p.locked_bid_lots == 0 && p.locked_ask_lots == 0 {
            p.oi_mult_init_bps = 10_000;
            p.oi_mult_maint_bps = 10_000;
        } else {
            let mark_micro = if live_mark_micro > 0 {
                live_mark_micro
            } else {
                (market.mark_price_q64.to_i128() >> 64).max(1) as u64
            };
            let lb = (p.locked_bid_lots.min(i64::MAX as u64)) as i64;
            let la = (p.locked_ask_lots.min(i64::MAX as u64)) as i64;
            let eff_abs = p
                .base_lots
                .saturating_add(lb)
                .unsigned_abs()
                .max(p.base_lots.saturating_sub(la).unsigned_abs());
            let (psi_init, _) = compute_convex_margin_multipliers_bps(
                eff_abs.saturating_mul(mark_micro),
                market
                    .open_interest_lots
                    .max(eff_abs)
                    .saturating_mul(mark_micro),
                market.d_eff_micro_usdc.max(1),
            );
            p.oi_mult_init_bps = psi_init;
        }
    }
    margin.sync_active_masks();
    Ok(())
}

/// Low-level `OrderSlot` unlink (`03-svm-kernel-spec.md` Section 2.3).
/// Safely handles both active-window orders and `ORDER_FLAG_EVICTED_ORPHAN` slots.
#[inline(never)]
pub fn cancel_order_slot(
    slab: &mut OrderbookSlab,
    order_slot_idx: u16,
    expected_client_order_id: u64,
    caller_margin_prefix: u64,
) -> MeridianResult<(u64, u16, u8)> {
    let slot_flags = slab
        .orders
        .get(order_slot_idx as usize)
        .map(|s| s.flags)
        .ok_or(MeridianError::OrderNotFound)?;
    if (slot_flags & ORDER_FLAG_ACTIVE) == 0 {
        return Err(MeridianError::OrderNotFound);
    }
    let ord_copy = slab
        .orders
        .get(order_slot_idx as usize)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    if expected_client_order_id != 0 && ord_copy.client_order_id != expected_client_order_id {
        return Err(MeridianError::OrderNotFound);
    }
    if ord_copy.owner_margin_prefix != caller_margin_prefix {
        return Err(MeridianError::UnauthorizedCaller);
    }

    let qty_lots = ord_copy.qty_lots;
    let phys_tick = ord_copy.price_bps;
    let prev = ord_copy.prev_slot;
    let next = ord_copy.next_slot;
    let is_bid = (slot_flags & ORDER_FLAG_IS_BID) != 0;

    // CRITICAL BRANCH INVARIANT (`RT-W2-02` & `Kill-Shot #3`):
    // 1. If `ORDER_FLAG_ORACLE_PEGGED` is set, unlink from `oracle_peg_head_bid/ask` without touching `ticks`/`bitmaps`.
    // 2. Else if `ORDER_FLAG_EVICTED_ORPHAN` is set, `prepare_perp_tick_level_lazy` has ALREADY
    //    detached this slot from `slab.ticks[phys_tick]` and decremented `total_bid_lots`/`total_ask_lots`.
    if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
        unlink_oracle_peg_order(slab, order_slot_idx, is_bid);
        if (slot_flags & ORDER_FLAG_RPI) == 0 {
            slab.header.sub_oracle_peg_lots(is_bid, qty_lots);
        }
        if is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(qty_lots);
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(qty_lots);
        }
    } else if (slot_flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
        let t_idx = phys_tick as usize;
        if prev != SENTINEL_SLOT {
            if let Some(p) = slab.orders.get_mut(prev as usize) {
                p.next_slot = next;
            }
        } else if let Some(tick) = slab.ticks.get_mut(t_idx) {
            tick.head_slot = next;
        }
        if next != SENTINEL_SLOT {
            if let Some(n) = slab.orders.get_mut(next as usize) {
                n.prev_slot = prev;
            }
        } else if let Some(tick) = slab.ticks.get_mut(t_idx) {
            tick.tail_slot = prev;
        }

        let mut cleared_empty = false;
        if let Some(tick) = slab.ticks.get_mut(t_idx) {
            tick.order_count = tick.order_count.saturating_sub(1);
            cleared_empty = tick.order_count == 0;
        }
        if is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(qty_lots);
            if cleared_empty {
                slab.bid_bitmap.clear_tick(phys_tick);
            }
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(qty_lots);
            if cleared_empty {
                slab.ask_bitmap.clear_tick(phys_tick);
            }
        }
    }

    let free_head = slab.header.free_list_head;
    if let Some(slot_mut) = slab.orders.get_mut(order_slot_idx as usize) {
        *slot_mut = OrderSlot {
            qty_lots: 0,
            client_order_id: 0,
            owner_margin_prefix: 0,
            price_bps: 0,
            prev_slot: SENTINEL_SLOT,
            next_slot: free_head,
            flags: 0,
            peg_or_ttl_slots: 0,
        };
    }
    slab.header.free_list_head = order_slot_idx;
    slab.header.active_order_count = slab.header.active_order_count.saturating_sub(1);
    slab.header.best_bid_hint_tick = best_bid_phys_tick(slab).unwrap_or(SENTINEL_SLOT);
    slab.header.best_ask_hint_tick = best_ask_phys_tick(slab).unwrap_or(SENTINEL_SLOT);

    Ok((qty_lots, phys_tick, slot_flags))
}

/// Opcode `0x10`: `CancelOrder` — cancels a resting order and refunds locked collateral/shares.
pub fn cancel_order(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &CancelOrderArgs,
) -> MeridianResult<u64> {
    cancel_order_at_mark(market, slab, margin, args, 0)
}

/// Opcode `0x10` with optional trailing `extra_markets` for live `PROB_WEIGHTED` mark resolution.
pub fn cancel_order_with_markets(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    args: &CancelOrderArgs,
) -> MeridianResult<u64> {
    let live_mark = live_perp_mark_micro_with_markets(market, extra_markets);
    cancel_order_at_mark(market, slab, margin, args, live_mark)
}

/// Opcode `0x10` helper using explicit `live_mark_micro` for `oi_mult_init_bps` recomputation
/// (`[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn cancel_order_at_mark(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &CancelOrderArgs,
    live_mark_micro: u64,
) -> MeridianResult<u64> {
    let prefix = margin.margin_key_prefix();
    let (qty_lots, phys_tick, slot_flags) =
        cancel_order_slot(slab, args.order_slot_idx, args.order_id, prefix)?;
    release_maker_collateral_at_mark(
        market,
        margin,
        phys_tick,
        slot_flags,
        qty_lots,
        live_mark_micro,
    )?;
    margin.open_order_count = margin.open_order_count.saturating_sub(1);
    Ok(qty_lots)
}

/// Opcode `0x11`: `CancelUpToTick` — cancels up to `max_cancels` resting orders owned by `margin`
/// up to `limit_tick_bps`.
pub fn cancel_up_to_tick(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &CancelUpToArgs,
) -> MeridianResult<u32> {
    cancel_up_to_tick_at_mark(market, slab, margin, args, 0)
}

/// Opcode `0x11` with optional trailing `extra_markets` for live `PROB_WEIGHTED` mark resolution.
pub fn cancel_up_to_tick_with_markets(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    args: &CancelUpToArgs,
) -> MeridianResult<u32> {
    let live_mark = live_perp_mark_micro_with_markets(market, extra_markets);
    cancel_up_to_tick_at_mark(market, slab, margin, args, live_mark)
}

/// Opcode `0x11` helper using explicit `live_mark_micro` for `OraclePegged` tick comparison and
/// `oi_mult_init_bps` recomputation (`[G3.8d-AUDIT-P1-1]`).
#[inline(never)]
pub fn cancel_up_to_tick_at_mark(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &CancelUpToArgs,
    live_mark_micro: u64,
) -> MeridianResult<u32> {
    let prefix = margin.margin_key_prefix();
    let target_is_bid = args.is_bid != 0;
    let limit_tick = args.limit_tick_bps;
    let max_c = args.max_cancels.max(1) as u32;
    let mut cancelled = 0u32;

    let scan_bound = (slab.header.bump_alloc_watermark as usize).min(SLAB_MAX_ORDERS);
    for idx in 0..scan_bound {
        if cancelled >= max_c {
            break;
        }
        let Some(s) = slab.orders.get(idx).copied() else {
            break;
        };
        if (s.flags & ORDER_FLAG_ACTIVE) == 0 || s.owner_margin_prefix != prefix {
            continue;
        }
        let slot_is_bid = (s.flags & ORDER_FLAG_IS_BID) != 0;
        if slot_is_bid != target_is_bid {
            continue;
        }
        let should_cancel = if (s.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0 {
            true
        } else {
            let order_global = if (s.flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
                effective_pegged_global_tick_at_mark(market, slab, &s, live_mark_micro)
            } else {
                phys_tick_to_global_tick(slab, s.price_bps)
            };
            let limit_global = if slab.header.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                limit_tick as i64
            } else {
                slab.header.base_global_tick + (limit_tick as i64)
            };
            if target_is_bid {
                order_global >= limit_global
            } else {
                order_global <= limit_global
            }
        };
        if should_cancel {
            let order_id = s.client_order_id;
            let (qty_lots, phys_tick, slot_flags) =
                cancel_order_slot(slab, idx as u16, order_id, prefix)?;
            release_maker_collateral_at_mark(
                market,
                margin,
                phys_tick,
                slot_flags,
                qty_lots,
                live_mark_micro,
            )?;
            margin.open_order_count = margin.open_order_count.saturating_sub(1);
            cancelled = cancelled.saturating_add(1);
        }
    }
    Ok(cancelled)
}

/// Opcode `0x12`: `ReduceOrderQty` — reduces `qty_lots` of a resting order in-place without
/// losing FIFO queue priority. If `new_qty_lots == 0`, cancels the order completely.
pub fn reduce_order_qty(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &ReduceOrderArgs,
) -> MeridianResult<u64> {
    reduce_order_qty_with_markets(market, slab, margin, &[], args)
}

/// Opcode `0x12` with optional trailing `extra_markets` for live `PROB_WEIGHTED` mark resolution.
/// Unconditionally requires the linked Binary event market when partially reducing (`new_qty_lots > 0`)
/// any `ORDER_FLAG_RPI` order OR any order under slab dust pressure (`>= SLAB_DUST_PRESSURE_ORDERS`)
/// on a `PROB_WEIGHTED` Perp so an attacker cannot bypass the `$10.00` RPI or `$25.00` dust-pressure
/// anti-dust floors using a stale-high `mark_price_q64`!
pub fn reduce_order_qty_with_markets(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    args: &ReduceOrderArgs,
) -> MeridianResult<u64> {
    let idx = args.order_slot_idx as usize;
    let ord = slab
        .orders
        .get(idx)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    let slot_flags = ord.flags;
    if (slot_flags & ORDER_FLAG_ACTIVE) == 0 {
        return Err(MeridianError::OrderNotFound);
    }
    if ord.owner_margin_prefix != margin.margin_key_prefix() {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if args.new_qty_lots > 0
        && args.new_qty_lots < ord.qty_lots
        && market.is_prob_weighted_equation()
        && ((slot_flags & ORDER_FLAG_RPI) != 0
            || slab.header.active_order_count >= SLAB_DUST_PRESSURE_ORDERS)
    {
        require_prob_weighted_event_present(market, extra_markets)?;
    }
    let live_mark = live_perp_mark_micro_with_markets(market, extra_markets);
    reduce_order_qty_at_mark(market, slab, margin, args, live_mark)
}

/// Opcode `0x12` helper using explicit `live_mark_micro` (`[G3.8d-AUDIT-P1-1]`).
pub fn reduce_order_qty_at_mark(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    args: &ReduceOrderArgs,
    live_mark_micro: u64,
) -> MeridianResult<u64> {
    let idx = args.order_slot_idx as usize;
    let ord = slab
        .orders
        .get(idx)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    let prefix = margin.margin_key_prefix();
    let slot_flags = ord.flags;
    if (slot_flags & ORDER_FLAG_ACTIVE) == 0 {
        return Err(MeridianError::OrderNotFound);
    }
    if ord.owner_margin_prefix != prefix {
        return Err(MeridianError::UnauthorizedCaller);
    }
    let current_qty = ord.qty_lots;
    if args.new_qty_lots >= current_qty {
        return Ok(0);
    }
    if args.new_qty_lots == 0 {
        return cancel_order_at_mark(
            market,
            slab,
            margin,
            &CancelOrderArgs {
                order_slot_idx: args.order_slot_idx,
                order_id: ord.client_order_id,
            },
            live_mark_micro,
        );
    }

    // `[R3-P1-1]`: Anti-Dust `SlabFull` DoS Guard on `0x12` partial reductions (`new_qty_lots > 0`),
    // mirroring `place_maker_order` (`$25.00` floor when `active_order_count >= SLAB_DUST_PRESSURE_ORDERS`).
    if slab.header.active_order_count >= SLAB_DUST_PRESSURE_ORDERS {
        let est_notional_micro: u128 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let is_synthetic_no = (slot_flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
            let eff_yes_bps = if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
                effective_pegged_global_tick_at_mark(market, slab, &ord, live_mark_micro)
                    .clamp(1, 9_999) as u64
            } else {
                (ord.price_bps as u64).clamp(1, 9_999)
            };
            let eff_leg_bps = if is_synthetic_no {
                10_000u64.saturating_sub(eff_yes_bps)
            } else {
                eff_yes_bps
            };
            let cap_yes_bps = (ord.price_bps as u64).clamp(1, 9_999);
            let cap_leg_bps = if is_synthetic_no {
                10_000u64.saturating_sub(cap_yes_bps)
            } else {
                cap_yes_bps
            };
            let eff_notional = (args.new_qty_lots as u128)
                .saturating_mul(eff_leg_bps as u128)
                .saturating_mul(100);
            let cap_notional = (args.new_qty_lots as u128)
                .saturating_mul(cap_leg_bps as u128)
                .saturating_mul(100);
            eff_notional.min(cap_notional)
        } else {
            let tick_sz = slab
                .header
                .tick_size_micro_usdc
                .max(market.tick_size_micro_usdc)
                .max(1) as u64;
            let gt = if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
                effective_pegged_global_tick_at_mark(market, slab, &ord, live_mark_micro)
            } else {
                phys_tick_to_global_tick(slab, ord.price_bps)
            };
            let px_micro = (gt.max(1) as u64).saturating_mul(tick_sz);
            est_perp_order_notional_micro(
                args.new_qty_lots,
                px_micro,
                live_mark_micro,
                market.lot_size_micro_usdc,
            )
        };
        if est_notional_micro < (SLAB_MIN_NOTIONAL_UNDER_PRESSURE_MICRO as u128) {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    // Close `0x12` bypass of the `$10.00` `ORDER_FLAG_RPI` anti-dust floor (`Invention #3A`, `[G3.8d-AUDIT-P1-1]`, `[R3-P2-1]`)
    if (slot_flags & ORDER_FLAG_RPI) != 0 && args.new_qty_lots > 0 {
        let notional_micro: u128 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let eff_yes_bps = if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
                effective_pegged_global_tick_at_mark(market, slab, &ord, live_mark_micro)
                    .clamp(1, 9_999) as u64
            } else {
                (ord.price_bps as u64).clamp(1, 9_999)
            };
            let leg_bps = if (slot_flags & ORDER_FLAG_SYNTHETIC_NO) != 0 {
                10_000u64.saturating_sub(eff_yes_bps)
            } else {
                eff_yes_bps
            };
            (args.new_qty_lots as u128)
                .saturating_mul(leg_bps as u128)
                .saturating_mul(100)
        } else {
            let tick_sz = slab
                .header
                .tick_size_micro_usdc
                .max(market.tick_size_micro_usdc)
                .max(1) as u64;
            let gt = if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 {
                effective_pegged_global_tick_at_mark(market, slab, &ord, live_mark_micro)
            } else {
                phys_tick_to_global_tick(slab, ord.price_bps)
            };
            let px_micro = (gt.max(1) as u64).saturating_mul(tick_sz);
            est_perp_order_notional_micro(
                args.new_qty_lots,
                px_micro,
                live_mark_micro,
                market.lot_size_micro_usdc,
            )
        };
        if notional_micro < (MIN_RPI_NOTIONAL_MICRO as u128) {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    let delta_lots = current_qty - args.new_qty_lots;
    let phys_tick = ord.price_bps;
    if let Some(slot_mut) = slab.orders.get_mut(idx) {
        slot_mut.qty_lots = args.new_qty_lots;
    }

    if (slot_flags & ORDER_FLAG_EVICTED_ORPHAN) == 0 {
        let is_bid = (slot_flags & ORDER_FLAG_IS_BID) != 0;
        if (slot_flags & ORDER_FLAG_ORACLE_PEGGED) != 0 && (slot_flags & ORDER_FLAG_RPI) == 0 {
            slab.header.sub_oracle_peg_lots(is_bid, delta_lots);
        }
        if is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(delta_lots);
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(delta_lots);
        }
    }
    release_maker_collateral_at_mark(
        market,
        margin,
        phys_tick,
        slot_flags,
        delta_lots,
        live_mark_micro,
    )?;
    Ok(delta_lots)
}

/// Anti-Dust `SlabFull` DoS thresholds (`[P0-4]`): once `>= 384` slots (25%) are occupied,
/// enforce a `$25.00` minimum notional per new resting order.
pub const SLAB_DUST_PRESSURE_ORDERS: u16 = 384;
pub const SLAB_MIN_NOTIONAL_UNDER_PRESSURE_MICRO: u64 = 25_000_000;

/// Opcode `0x13`: `SweepEvictedOrphans` (`[P0-4]`) — Permissionlessly reclaims `ORDER_FLAG_EVICTED_ORPHAN`
/// slots on `OrderbookSlab` back to `slab.header.free_list_head`, releasing each matching owner's
/// `open_order_count` and locked perp/outcome collateral so evicted orphans can NEVER permanently
/// brick `SLAB_MAX_ORDERS = 1,508`!
pub fn sweep_evicted_orphans(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    owner_margins: &mut [&mut MarginAccount],
    max_sweeps: u8,
) -> MeridianResult<u16> {
    let limit = if max_sweeps == 0 {
        32usize
    } else {
        (max_sweeps as usize).min(64)
    };
    let live_mark_micro = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        0u64
    } else {
        (market.mark_price_q64.to_i128() >> 64).max(1) as u64
    };
    let scan_end = (slab.header.bump_alloc_watermark as usize).min(SLAB_MAX_ORDERS);
    let mut swept: u16 = 0;

    let mut idx = 0usize;
    while idx < scan_end && (swept as usize) < limit {
        let Some(ord) = slab.orders.get(idx).copied() else {
            break;
        };
        if (ord.flags & ORDER_FLAG_ACTIVE) != 0 && (ord.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0 {
            if let Some(owner_m) = owner_margins
                .iter_mut()
                .find(|m| m.margin_key_prefix() == ord.owner_margin_prefix)
            {
                let phys_tick = ord.price_bps;
                let flags = ord.flags;
                let qty = ord.qty_lots;
                // `[P0-14]`: Release maker collateral/shares FIRST; if release fails (e.g. `PositionSlotsFull`),
                // skip this orphan slot intact instead of burning the user's locked shares!
                if release_maker_collateral_at_mark(
                    market,
                    owner_m,
                    phys_tick,
                    flags,
                    qty,
                    live_mark_micro,
                )
                .is_err()
                {
                    idx = idx.saturating_add(1);
                    continue;
                }
                let free_head = slab.header.free_list_head;
                if let Some(slot_mut) = slab.orders.get_mut(idx) {
                    *slot_mut = OrderSlot {
                        qty_lots: 0,
                        client_order_id: 0,
                        owner_margin_prefix: 0,
                        price_bps: 0,
                        prev_slot: SENTINEL_SLOT,
                        next_slot: free_head,
                        flags: 0,
                        peg_or_ttl_slots: 0,
                    };
                }
                slab.header.free_list_head = idx as u16;
                slab.header.active_order_count = slab.header.active_order_count.saturating_sub(1);
                owner_m.open_order_count = owner_m.open_order_count.saturating_sub(1);
                owner_m.sync_active_masks();
                swept = swept.saturating_add(1);
            }
        }
        idx = idx.saturating_add(1);
    }
    Ok(swept)
}

/// Verify structural invariant: `active_order_count + free_list_count == SLAB_MAX_ORDERS` (`1,508`).
pub fn count_free_list_slots(slab: &OrderbookSlab) -> usize {
    let mut count = 0usize;
    let mut curr = slab.header.free_list_head;
    while curr != SENTINEL_SLOT && count <= SLAB_MAX_ORDERS {
        count = count.saturating_add(1);
        curr = slab
            .orders
            .get(curr as usize)
            .map_or(SENTINEL_SLOT, |s| s.next_slot);
    }
    let unbumped = SLAB_MAX_ORDERS.saturating_sub(slab.header.bump_alloc_watermark as usize);
    count + unbumped
}
