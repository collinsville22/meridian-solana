//! `CompactBinarySlab` (`9,264 B`, `~0.065 SOL`, 1-tx atomic creation, rent-reclaimable).
//!
//! 1¢-grid (`1..=99` cents) 256-order CLOB serving BOTH:
//! 1. Standalone 1-tx community binary markets (`0x07` with `hyper_event_id == 0`) — eliminates the
//!    13-tx `0.925 SOL` slab realloc rent-hijacking bug (`P0-1`)!
//! 2. Optional Elastic CLOB Promotion on hot favorites inside `HyperSimplexMarket` (`0x07` with
//!    `hyper_event_id != 0`)!

use meridian_math::{bps_to_q64, AlignedI128};

use crate::error::{MeridianError, MeridianResult};
use crate::hyper_simplex::{auto_merge_hyper_position, ensure_hyper_position_bound};
use crate::payloads::{
    CancelCompactOrderArgs, CompactSlabTradeArgs, InitCompactBinaryArgs, PlaceCompactOrderArgs,
    TIF_FILL_OR_KILL,
};
use crate::state::{
    set_micro_mode, CompactBinarySlab, GlobalConfig, HyperSimplexMarket, HyperSimplexPosition,
    MarginAccount, MarketState, OrderSlot, TickLevel, COMPACT_SLAB_MAX_ORDERS, COMPARE_IN_RANGE,
    DCR_STATE_UNRESOLVED, INSTRUMENT_BINARY_OUTCOME, MARKET_STATUS_ACTIVE, MARKET_STATUS_RESOLVED,
    MICRO_FLAG_ISOLATED, MICRO_MAX_EXPIRY_OFFSET_S, MICRO_MIN_EXPIRY_OFFSET_S, ORDER_FLAG_ACTIVE,
    ORDER_FLAG_IS_BID, ORDER_FLAG_POST_ONLY, ORDER_FLAG_SYNTHETIC_NO, PAUSE_FLAG_CANCEL_ONLY,
    PAUSE_FLAG_NEW_ORDERS, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH,
    SENTINEL_SLOT,
};

/// Minimum order notional (`$5.00` = `5_000_000` micro-USDC) when `CompactBinarySlab` utilization
/// exceeds 25% (`>= 64` active orders) to block cheap dust-DoS (`P0-4`).
pub const COMPACT_SLAB_DUST_PRESSURE_ORDERS: u16 = 64;
pub const COMPACT_SLAB_MIN_NOTIONAL_UNDER_PRESSURE_MICRO: u64 = 5_000_000;

/// Initialize a fresh `CompactBinarySlab` (`9,264 B`) in-place (`O(1)` bump watermark, zero stack bloat).
#[inline]
pub fn init_compact_slab_in_place(
    slab: &mut CompactBinarySlab,
    market_key: [u8; 32],
    market_id: u16,
    bump: u8,
) {
    slab.header.discriminator = crate::DISC_COMPACT_SLAB;
    slab.header.market_key = market_key;
    slab.header.order_seq_no = 1;
    slab.header.base_global_tick = 0;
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
    slab.header.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
    slab.header.bump_alloc_watermark = 0;
    slab.header.tick_size_micro_usdc = 10_000; // 1 cent = 10,000 micro-USDC
    slab.bid_bitmap = [0u64; 2];
    slab.ask_bitmap = [0u64; 2];
    for tick in slab.ticks.iter_mut() {
        *tick = TickLevel {
            head_slot: SENTINEL_SLOT,
            tail_slot: SENTINEL_SLOT,
            order_count: 0,
            word_epoch: 0,
        };
    }
}

/// Opcode `0x07` (Mode A, `hyper_event_id == 0`): Atomically create a standalone 1-tx binary
/// `MarketState (1,024 B)` + `CompactBinarySlab (9,264 B)` (`~0.075 SOL` total, single tx!).
#[allow(clippy::too_many_arguments)]
pub fn init_standalone_compact_binary_market(
    global: &mut GlobalConfig,
    market: &mut MarketState,
    slab: &mut CompactBinarySlab,
    creator_margin: &mut MarginAccount,
    market_pubkey: [u8; 32],
    slab_pubkey: [u8; 32],
    now_ts_s: i64,
    args: &InitCompactBinaryArgs,
) -> MeridianResult<()> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    // `[P0-1]`: Never allow overwriting an already-initialized `MarketState` or `CompactBinarySlab`!
    // (Note: `init_account_zero_copy` writes `discriminator` on fresh accounts before calling here,
    // while `process_init_compact_binary_market` separately rejects non-zero discriminators pre-init.)
    if market.market_id != 0
        || market.market_status != 0
        || slab.header.market_id != 0
        || slab.header.market_key != [0u8; 32]
    {
        return Err(MeridianError::MarketAlreadyResolved);
    }
    if args.hyper_event_id != 0 || args.market_id == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // `[P0-8]`: Reject unowned initial AMM LP seed on standalone `0x07` init (seed post-init via `0x31`
    // so every LP share is tracked in a withdrawable `LpPosition` and `0x09` is never bricked!).
    if args.amm_initial_l_lots != 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.resolution_kind != RESOLUTION_PARAMETRIC_PYTH
        && args.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // `[P1-12]`: Validate `comparison_op` and Pyth parametric strike parameters cleanly!
    if args.comparison_op > 3 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
        if args.pyth_lazer_feed_id == 0 || args.parametric_strike_micro_usdc == 0 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        if args.comparison_op == COMPARE_IN_RANGE
            && args.upper_strike_micro_usdc <= args.parametric_strike_micro_usdc
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }
    if args.expiry_ts_s <= now_ts_s.saturating_add(MICRO_MIN_EXPIRY_OFFSET_S)
        || args.expiry_ts_s > now_ts_s.saturating_add(MICRO_MAX_EXPIRY_OFFSET_S)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.base_taker_fee_bps > 500
        || args.base_maker_rebate_bps.unsigned_abs() > args.base_taker_fee_bps
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let p_bps = args.init_mark_prob_bps.clamp(100, 9_900);
    let p_q64 = bps_to_q64(p_bps);

    let total_debit = args.bond_micro_usdc;
    creator_margin.sync_active_masks();
    if creator_margin.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    let debit_i64 = i64::try_from(total_debit).map_err(|_| MeridianError::MathOverflow)?;
    if creator_margin.usdc_balance_micro < debit_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    creator_margin.usdc_balance_micro -= debit_i64;

    market.discriminator = crate::DISC_MARKET_STATE;
    market.market_id = args.market_id;
    market.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
    market.risk_group_id = args.risk_group_id;
    market.market_status = MARKET_STATUS_ACTIVE;
    market.resolution_kind = args.resolution_kind;
    market.bump = args.market_bump;
    market.vault_bump = 0;
    market.orderbook_slab = slab_pubkey;
    market.usdc_vault = global.insurance_vault;
    market.pyth_lazer_feed_id = args.pyth_lazer_feed_id;
    market.base_taker_fee_bps = args.base_taker_fee_bps;
    market.base_maker_rebate_bps = args.base_maker_rebate_bps;
    market.lot_size_micro_usdc = 1_000_000;
    market.last_lazer_ts_us = (now_ts_s.max(0) as u64).saturating_mul(1_000_000);
    market.expiry_ts_s = args.expiry_ts_s;
    market.mark_price_q64 = AlignedI128::from_i128(p_q64);
    market.index_price_q64 = market.mark_price_q64;
    market.ema_price_300s_q64 = market.mark_price_q64;
    market.vwap_price_300s_bps = p_bps as u32;
    market.parametric_strike_q64 =
        AlignedI128::from_i128((args.parametric_strike_micro_usdc as i128) << 64);
    market.comparison_op = args.comparison_op;
    if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH && args.comparison_op == COMPARE_IN_RANGE
    {
        market.set_range_upper_strike_micro(args.upper_strike_micro_usdc);
    }
    market.resolution_spec_hash = args.resolution_spec_hash;
    market.dcr_state = DCR_STATE_UNRESOLVED;
    market.tick_size_micro_usdc = 10_000; // 1 cent grid
    market.set_vwap_window_start_ts_s(now_ts_s);

    init_compact_slab_in_place(slab, market_pubkey, args.market_id, args.slab_bump);
    slab.header
        .set_micro_creator_margin_prefix(creator_margin.margin_key_prefix());
    slab.header.set_micro_bond_micro_usdc(args.bond_micro_usdc);
    slab.header.set_micro_created_ts_s(now_ts_s);
    set_micro_mode(market, &mut slab.header, MICRO_FLAG_ISOLATED);

    global.total_markets_created = global.total_markets_created.saturating_add(1);
    Ok(())
}

/// Opcode `0x07` (Mode B, `hyper_event_id != 0`): Promote outcome `outcome_idx` of an active
/// `HyperSimplexMarket` to an Elastic CLOB `CompactBinarySlab` (`9,264 B`).
pub fn promote_hyper_outcome_to_compact_slab(
    market: &mut HyperSimplexMarket,
    slab: &mut CompactBinarySlab,
    market_pubkey: [u8; 32],
    outcome_idx: u8,
    slab_bump: u8,
) -> MeridianResult<()> {
    if market.market_status != MARKET_STATUS_ACTIVE
        || market.dcr_state != DCR_STATE_UNRESOLVED
        || !market.is_outcome_active(outcome_idx)
    {
        return Err(MeridianError::MarketNotActive);
    }
    if market.is_outcome_promoted(outcome_idx) || slab.header.market_key != [0u8; 32] {
        return Err(MeridianError::MarketAlreadyResolved);
    }
    init_compact_slab_in_place(
        slab,
        market_pubkey,
        (market.event_id & 0xFFFF) as u16,
        slab_bump,
    );
    slab.set_hyper_binding(market.event_id, outcome_idx);
    market.promoted_clob_mask |= 1u64 << outcome_idx;
    Ok(())
}

#[inline]
fn alloc_compact_slot(slab: &mut CompactBinarySlab) -> MeridianResult<u16> {
    if slab.header.free_list_head != SENTINEL_SLOT {
        let idx = slab.header.free_list_head;
        let next = slab
            .orders
            .get(idx as usize)
            .ok_or(MeridianError::SlabFull)?
            .next_slot;
        slab.header.free_list_head = next;
        slab.header.active_order_count = slab.header.active_order_count.saturating_add(1);
        return Ok(idx);
    }
    let wm = slab.header.bump_alloc_watermark as usize;
    if wm >= COMPACT_SLAB_MAX_ORDERS {
        return Err(MeridianError::SlabFull);
    }
    slab.header.bump_alloc_watermark = slab.header.bump_alloc_watermark.saturating_add(1);
    slab.header.active_order_count = slab.header.active_order_count.saturating_add(1);
    Ok(wm as u16)
}

#[inline]
fn free_compact_slot(slab: &mut CompactBinarySlab, slot_idx: u16) {
    if let Some(s) = slab.orders.get_mut(slot_idx as usize) {
        *s = OrderSlot {
            qty_lots: 0,
            client_order_id: 0,
            owner_margin_prefix: 0,
            price_bps: 0,
            prev_slot: SENTINEL_SLOT,
            next_slot: slab.header.free_list_head,
            flags: 0,
            peg_or_ttl_slots: 0,
        };
        slab.header.free_list_head = slot_idx;
        slab.header.active_order_count = slab.header.active_order_count.saturating_sub(1);
    }
}

struct CompactInsertCtx {
    tick_cents: u8,
    is_bid: bool,
    is_synth_no: bool,
    extra_flags: u8,
    qty_lots: u64,
    owner_prefix: u64,
    client_id: u64,
}

#[inline(never)]
fn insert_compact_order(
    slab: &mut CompactBinarySlab,
    ctx: &CompactInsertCtx,
) -> MeridianResult<u16> {
    let slot_idx = alloc_compact_slot(slab)?;
    let prev_tail = slab
        .ticks
        .get(ctx.tick_cents as usize)
        .ok_or(MeridianError::InvalidTickRange)?
        .tail_slot;
    let flags = ORDER_FLAG_ACTIVE
        | if ctx.is_bid { ORDER_FLAG_IS_BID } else { 0 }
        | if ctx.is_synth_no {
            ORDER_FLAG_SYNTHETIC_NO
        } else {
            0
        }
        | (ctx.extra_flags & ORDER_FLAG_POST_ONLY);

    let client_order_id = if ctx.client_id != 0 {
        ctx.client_id
    } else {
        let seq = slab.header.order_seq_no;
        slab.header.order_seq_no = seq.wrapping_add(1);
        seq
    };
    let ord_ref = slab
        .orders
        .get_mut(slot_idx as usize)
        .ok_or(MeridianError::SlabFull)?;
    *ord_ref = OrderSlot {
        qty_lots: ctx.qty_lots,
        client_order_id,
        owner_margin_prefix: ctx.owner_prefix,
        price_bps: (ctx.tick_cents as u16) * 100,
        prev_slot: prev_tail,
        next_slot: SENTINEL_SLOT,
        flags,
        peg_or_ttl_slots: 0,
    };

    if prev_tail != SENTINEL_SLOT {
        if let Some(prev_ord) = slab.orders.get_mut(prev_tail as usize) {
            prev_ord.next_slot = slot_idx;
        }
    }
    if let Some(lvl) = slab.ticks.get_mut(ctx.tick_cents as usize) {
        if prev_tail == SENTINEL_SLOT {
            lvl.head_slot = slot_idx;
        }
        lvl.tail_slot = slot_idx;
        lvl.order_count = lvl.order_count.saturating_add(1);
    }

    if ctx.is_bid {
        slab.set_bid_bit(ctx.tick_cents);
        slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_add(ctx.qty_lots);
    } else {
        slab.set_ask_bit(ctx.tick_cents);
        slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_add(ctx.qty_lots);
    }
    slab.header.best_bid_hint_tick = slab
        .best_bid_cents()
        .map_or(SENTINEL_SLOT, |c| (c as u16) * 100);
    slab.header.best_ask_hint_tick = slab
        .best_ask_cents()
        .map_or(SENTINEL_SLOT, |c| (c as u16) * 100);
    Ok(slot_idx)
}

#[inline(never)]
fn unlink_compact_order(slab: &mut CompactBinarySlab, slot_idx: u16) -> MeridianResult<OrderSlot> {
    let ord = slab
        .orders
        .get(slot_idx as usize)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    if (ord.flags & ORDER_FLAG_ACTIVE) == 0 {
        return Err(MeridianError::OrderNotFound);
    }
    let tick_cents = (ord.price_bps / 100) as u8;
    let is_bid = (ord.flags & ORDER_FLAG_IS_BID) != 0;

    if ord.prev_slot != SENTINEL_SLOT {
        if let Some(prev) = slab.orders.get_mut(ord.prev_slot as usize) {
            prev.next_slot = ord.next_slot;
        }
    } else if let Some(lvl) = slab.ticks.get_mut(tick_cents as usize) {
        lvl.head_slot = ord.next_slot;
    }
    if ord.next_slot != SENTINEL_SLOT {
        if let Some(next) = slab.orders.get_mut(ord.next_slot as usize) {
            next.prev_slot = ord.prev_slot;
        }
    } else if let Some(lvl) = slab.ticks.get_mut(tick_cents as usize) {
        lvl.tail_slot = ord.prev_slot;
    }

    let mut clear_bit = false;
    if let Some(lvl) = slab.ticks.get_mut(tick_cents as usize) {
        lvl.order_count = lvl.order_count.saturating_sub(1);
        if lvl.order_count == 0 {
            lvl.head_slot = SENTINEL_SLOT;
            lvl.tail_slot = SENTINEL_SLOT;
            clear_bit = true;
        }
    }
    if clear_bit {
        if is_bid {
            slab.clear_bid_bit(tick_cents);
        } else {
            slab.clear_ask_bit(tick_cents);
        }
    }
    if is_bid {
        slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(ord.qty_lots);
    } else {
        slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(ord.qty_lots);
    }
    free_compact_slot(slab, slot_idx);
    slab.header.best_bid_hint_tick = slab
        .best_bid_cents()
        .map_or(SENTINEL_SLOT, |c| (c as u16) * 100);
    slab.header.best_ask_hint_tick = slab
        .best_ask_cents()
        .map_or(SENTINEL_SLOT, |c| (c as u16) * 100);
    Ok(ord)
}

#[inline(never)]
fn check_compact_market_active(
    global: &GlobalConfig,
    market_status: u8,
    dcr_state: u8,
    expiry_ts_s: i64,
    now_ts_s: i64,
) -> MeridianResult<()> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market_status != MARKET_STATUS_ACTIVE
        || dcr_state != DCR_STATE_UNRESOLVED
        || (expiry_ts_s > 0 && now_ts_s >= expiry_ts_s)
    {
        return Err(MeridianError::MarketNotActive);
    }
    Ok(())
}

#[inline(never)]
fn compute_and_check_compact_notional(
    slab: &CompactBinarySlab,
    qty_lots: u64,
    price_cents: u8,
) -> MeridianResult<u64> {
    let notional_micro = qty_lots
        .checked_mul((price_cents as u64) * 10_000)
        .ok_or(MeridianError::MathOverflow)?;
    if slab.header.active_order_count >= COMPACT_SLAB_DUST_PRESSURE_ORDERS
        && notional_micro < COMPACT_SLAB_MIN_NOTIONAL_UNDER_PRESSURE_MICRO
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    Ok(notional_micro)
}

#[inline(never)]
fn check_compact_post_only(
    slab: &CompactBinarySlab,
    canon_is_bid: bool,
    canon_cents: u8,
) -> MeridianResult<()> {
    if canon_is_bid {
        if let Some(best_ask) = slab.best_ask_cents() {
            if canon_cents >= best_ask {
                return Err(MeridianError::PostOnlyWouldCross);
            }
        }
    } else if let Some(best_bid) = slab.best_bid_cents() {
        if canon_cents <= best_bid {
            return Err(MeridianError::PostOnlyWouldCross);
        }
    }
    Ok(())
}

#[inline(never)]
fn debit_compact_bid_margin(
    margin: &mut MarginAccount,
    opt_market_for_slot: Option<&MarketState>,
    market_resting_bid: u64,
    opt_pos_locked: Option<&mut u64>,
    notional_micro: u64,
) -> MeridianResult<u64> {
    margin.sync_active_masks();
    if margin.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    if let Some(mkt) = opt_market_for_slot {
        let _ = margin.find_or_alloc_outcome_slot(mkt)?;
    }
    let lock_i64 = i64::try_from(notional_micro).map_err(|_| MeridianError::MathOverflow)?;
    if margin.usdc_balance_micro < lock_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    margin.usdc_balance_micro -= lock_i64;
    if let Some(pos_locked) = opt_pos_locked {
        *pos_locked = pos_locked
            .checked_add(notional_micro)
            .ok_or(MeridianError::MathOverflow)?;
    } else {
        margin.locked_order_usdc_micro = margin
            .locked_order_usdc_micro
            .checked_add(notional_micro)
            .ok_or(MeridianError::MathOverflow)?;
    }
    market_resting_bid
        .checked_add(notional_micro)
        .ok_or(MeridianError::MathOverflow)
}

#[inline(never)]
fn next_compact_match_head(
    slab: &CompactBinarySlab,
    canon_taker_is_bid: bool,
    canon_limit_cents: u8,
) -> Option<(u8, u16, OrderSlot)> {
    let best_tick = if canon_taker_is_bid {
        match slab.best_ask_cents() {
            Some(t) if t <= canon_limit_cents => t,
            _ => return None,
        }
    } else {
        match slab.best_bid_cents() {
            Some(t) if t >= canon_limit_cents => t,
            _ => return None,
        }
    };
    let head = slab.ticks.get(best_tick as usize)?.head_slot;
    if head == SENTINEL_SLOT {
        return None;
    }
    let ord = slab.orders.get(head as usize).copied()?;
    Some((best_tick, head, ord))
}

#[inline(never)]
fn validate_compact_taker_buy(taker: &mut MarginAccount, total_debit: u64) -> MeridianResult<()> {
    taker.sync_active_masks();
    if taker.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    let debit_i64 = i64::try_from(total_debit).map_err(|_| MeridianError::MathOverflow)?;
    if taker.usdc_balance_micro < debit_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    Ok(())
}

#[inline(never)]
fn consume_compact_resting_order(
    slab: &mut CompactBinarySlab,
    head: u16,
    ord_qty: u64,
    fill_lots: u64,
    maker_canon_is_bid: bool,
    maker_open_orders: &mut u16,
) -> MeridianResult<()> {
    if fill_lots == ord_qty {
        let _ = unlink_compact_order(slab, head)?;
        *maker_open_orders = maker_open_orders.saturating_sub(1);
    } else {
        let ord = slab
            .orders
            .get_mut(head as usize)
            .ok_or(MeridianError::OrderNotFound)?;
        ord.qty_lots = ord.qty_lots.saturating_sub(fill_lots);
        if maker_canon_is_bid {
            slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(fill_lots);
        } else {
            slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(fill_lots);
        }
    }
    Ok(())
}

/// Opcode `0x33` (Standalone): Place resting post-only maker order on standalone `CompactBinarySlab`.
#[inline(never)]
pub fn place_compact_standalone_order(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut CompactBinarySlab,
    margin: &mut MarginAccount,
    args: &PlaceCompactOrderArgs,
) -> MeridianResult<u16> {
    check_compact_market_active(
        global,
        market.market_status,
        market.dcr_state,
        market.expiry_ts_s,
        now_ts_s,
    )?;
    if slab.is_hyper_promoted() || args.qty_lots == 0 || !(1..=99).contains(&args.price_cents) {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let is_buy = args.side != 0;
    let is_no = args.is_no != 0;
    let (canon_is_bid, canon_cents) = if !is_no {
        (is_buy, args.price_cents)
    } else {
        (!is_buy, 100 - args.price_cents)
    };

    let notional_micro = compute_and_check_compact_notional(slab, args.qty_lots, args.price_cents)?;
    check_compact_post_only(slab, canon_is_bid, canon_cents)?;

    // Reserve collateral or physical shares strictly upfront (100% funded cash-isolated)
    if is_buy {
        market.resting_bid_collateral_micro = debit_compact_bid_margin(
            margin,
            Some(market),
            market.resting_bid_collateral_micro,
            None,
            notional_micro,
        )?;
    } else {
        let slot_i = margin.find_or_alloc_outcome_slot(market)?;
        let pos = margin
            .outcome_positions
            .get_mut(slot_i)
            .ok_or(MeridianError::PositionSlotsFull)?;
        let qty_i64 = i64::try_from(args.qty_lots).map_err(|_| MeridianError::MathOverflow)?;
        if !is_no {
            if pos.yes_lots < qty_i64 {
                return Err(MeridianError::InsufficientMargin);
            }
            pos.yes_lots -= qty_i64;
        } else {
            if pos.no_lots < qty_i64 {
                return Err(MeridianError::InsufficientMargin);
            }
            pos.no_lots -= qty_i64;
        }
        pos.locked_order_lots = pos
            .locked_order_lots
            .checked_add(args.qty_lots)
            .ok_or(MeridianError::MathOverflow)?;
    }

    let order_slot = insert_compact_order(
        slab,
        &CompactInsertCtx {
            tick_cents: canon_cents,
            is_bid: canon_is_bid,
            is_synth_no: is_no,
            extra_flags: args.flags | ORDER_FLAG_POST_ONLY,
            qty_lots: args.qty_lots,
            owner_prefix: margin.margin_key_prefix(),
            client_id: args.client_id,
        },
    )?;
    margin.open_order_count = margin.open_order_count.saturating_add(1);
    margin.sync_active_masks();
    Ok(order_slot)
}

/// Opcode `0x14` (Standalone): Cancel resting order on standalone `CompactBinarySlab`.
#[inline(never)]
pub fn cancel_compact_standalone_order(
    market: &mut MarketState,
    slab: &mut CompactBinarySlab,
    margin: &mut MarginAccount,
    args: &CancelCompactOrderArgs,
) -> MeridianResult<u64> {
    if slab.is_hyper_promoted() {
        return Err(MeridianError::OrderNotFound);
    }
    let ord = slab
        .orders
        .get(args.order_slot_idx as usize)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    if (ord.flags & ORDER_FLAG_ACTIVE) == 0
        || ord.owner_margin_prefix != margin.margin_key_prefix()
        || (args.order_id != 0 && ord.client_order_id != args.order_id)
    {
        return Err(MeridianError::OrderNotFound);
    }
    let unlinked = unlink_compact_order(slab, args.order_slot_idx)?;
    let canon_is_bid = (unlinked.flags & ORDER_FLAG_IS_BID) != 0;
    let is_no = (unlinked.flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
    let is_buy = canon_is_bid ^ is_no;
    let user_cents = if is_no {
        100 - (unlinked.price_bps / 100) as u64
    } else {
        (unlinked.price_bps / 100) as u64
    };

    if is_buy {
        let refund = unlinked.qty_lots.saturating_mul(user_cents * 10_000);
        margin.locked_order_usdc_micro = margin.locked_order_usdc_micro.saturating_sub(refund);
        market.resting_bid_collateral_micro =
            market.resting_bid_collateral_micro.saturating_sub(refund);
        margin.usdc_balance_micro = margin
            .usdc_balance_micro
            .checked_add(refund as i64)
            .ok_or(MeridianError::MathOverflow)?;
    } else {
        let slot_i = margin.find_or_alloc_outcome_slot(market)?;
        let pos = margin
            .outcome_positions
            .get_mut(slot_i)
            .ok_or(MeridianError::PositionSlotsFull)?;
        pos.locked_order_lots = pos.locked_order_lots.saturating_sub(unlinked.qty_lots);
        if !is_no {
            pos.yes_lots += unlinked.qty_lots as i64;
        } else {
            pos.no_lots += unlinked.qty_lots as i64;
        }
    }
    margin.open_order_count = margin.open_order_count.saturating_sub(1);
    margin.sync_active_masks();
    Ok(unlinked.qty_lots)
}

struct CompactMatchAmounts {
    taker_notional: u64,
    maker_notional: u64,
    maker_notional_i64: i64,
    taker_fee: u64,
    taker_credit_i64: i64,
}

#[inline(never)]
fn compute_compact_match_amounts(
    fill_lots: u64,
    taker_cents: u64,
    maker_cents: u64,
    fee_bps: u16,
) -> MeridianResult<CompactMatchAmounts> {
    let taker_notional = fill_lots
        .checked_mul(taker_cents * 10_000)
        .ok_or(MeridianError::MathOverflow)?;
    let maker_notional = if maker_cents == taker_cents {
        taker_notional
    } else {
        fill_lots
            .checked_mul(maker_cents * 10_000)
            .ok_or(MeridianError::MathOverflow)?
    };
    let taker_fee =
        crate::mul_div_u128_floor(taker_notional as u128, fee_bps as u128, 10_000) as u64;
    let maker_notional_i64 =
        i64::try_from(maker_notional).map_err(|_| MeridianError::MathOverflow)?;
    let taker_credit_i64 = i64::try_from(taker_notional.saturating_sub(taker_fee))
        .map_err(|_| MeridianError::MathOverflow)?;
    Ok(CompactMatchAmounts {
        taker_notional,
        maker_notional,
        maker_notional_i64,
        taker_fee,
        taker_credit_i64,
    })
}

#[inline(never)]
fn settle_compact_match_usdc_legs(
    taker: &mut MarginAccount,
    maker: &mut MarginAccount,
    taker_is_buy: bool,
    maker_is_buy: bool,
    amt: &CompactMatchAmounts,
    resting_bid_collateral: &mut u64,
    maker_pos_locked_bid: Option<&mut u64>,
) {
    if maker_is_buy {
        if let Some(pos_locked) = maker_pos_locked_bid {
            *pos_locked = pos_locked.saturating_sub(amt.maker_notional);
        } else {
            maker.locked_order_usdc_micro = maker
                .locked_order_usdc_micro
                .saturating_sub(amt.maker_notional);
        }
        *resting_bid_collateral = resting_bid_collateral.saturating_sub(amt.maker_notional);
    } else {
        maker.usdc_balance_micro += amt.maker_notional_i64;
    }
    if taker_is_buy {
        taker.usdc_balance_micro -= (amt.taker_notional + amt.taker_fee) as i64;
    } else {
        taker.usdc_balance_micro += amt.taker_credit_i64;
    }
}

/// Opcode `0x4A` (Standalone): Execute taker trade on standalone `CompactBinarySlab` (`YES/NO` atomic mint/merge/transfer).
#[inline(never)]
pub fn execute_compact_standalone_trade(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut CompactBinarySlab,
    taker: &mut MarginAccount,
    makers: &mut [&mut MarginAccount],
    args: &CompactSlabTradeArgs,
) -> MeridianResult<u64> {
    check_compact_market_active(
        global,
        market.market_status,
        market.dcr_state,
        market.expiry_ts_s,
        now_ts_s,
    )?;
    if slab.is_hyper_promoted() || args.max_lots == 0 || !(1..=99).contains(&args.limit_price_cents)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let taker_is_buy = args.side != 0;
    let taker_is_no = args.is_no != 0;
    let (canon_taker_is_bid, canon_limit_cents) = if !taker_is_no {
        (taker_is_buy, args.limit_price_cents)
    } else {
        (!taker_is_buy, 100 - args.limit_price_cents)
    };

    let mut rem = args.max_lots;
    let mut filled_total = 0u64;
    let taker_prefix = taker.margin_key_prefix();

    while rem > 0 {
        let Some((best_tick, head, ord)) =
            next_compact_match_head(slab, canon_taker_is_bid, canon_limit_cents)
        else {
            break;
        };
        // Self-trade prevention: cancel resting self order cleanly
        if ord.owner_margin_prefix == taker_prefix {
            let _ = cancel_compact_standalone_order(
                market,
                slab,
                taker,
                &CancelCompactOrderArgs {
                    order_slot_idx: head,
                    order_id: ord.client_order_id,
                },
            )?;
            continue;
        }

        let Some(maker_idx) = makers
            .iter()
            .position(|m| m.margin_key_prefix() == ord.owner_margin_prefix)
        else {
            if filled_total > 0 {
                break;
            }
            return Err(MeridianError::MissingMakerMarginAccount);
        };

        let fill_lots = rem.min(ord.qty_lots);
        let maker_canon_is_bid = (ord.flags & ORDER_FLAG_IS_BID) != 0;
        let maker_is_no = (ord.flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
        let maker_is_buy = maker_canon_is_bid ^ maker_is_no;

        let yes_cents = best_tick as u64;
        let no_cents = 100 - yes_cents;
        let taker_cents = if taker_is_no { no_cents } else { yes_cents };
        let maker_cents = if maker_is_no { no_cents } else { yes_cents };
        let amt = compute_compact_match_amounts(
            fill_lots,
            taker_cents,
            maker_cents,
            market.base_taker_fee_bps,
        )?;

        // Validate taker funds/shares & both outcome slots BEFORE mutating slab!
        if taker_is_buy {
            let total_debit = amt
                .taker_notional
                .checked_add(amt.taker_fee)
                .ok_or(MeridianError::MathOverflow)?;
            validate_compact_taker_buy(taker, total_debit)?;
        }
        let maker = makers
            .get_mut(maker_idx)
            .ok_or(MeridianError::MissingMakerMarginAccount)?;
        // `[P0-5]`: If maker subsequently filled all 8 outcome slots elsewhere, auto-cancel/evict
        // their unfillable resting buy order cleanly instead of bricking the orderbook!
        let m_slot = match maker.find_or_alloc_outcome_slot(market) {
            Ok(s) => s,
            Err(_) => {
                let _ = cancel_compact_standalone_order(
                    market,
                    slab,
                    maker,
                    &CancelCompactOrderArgs {
                        order_slot_idx: head,
                        order_id: ord.client_order_id,
                    },
                )?;
                continue;
            }
        };
        let t_slot = taker.find_or_alloc_outcome_slot(market)?;
        if !taker_is_buy {
            let t_pos = taker
                .outcome_positions
                .get(t_slot)
                .ok_or(MeridianError::PositionSlotsFull)?;
            let have = if taker_is_no {
                t_pos.no_lots
            } else {
                t_pos.yes_lots
            };
            if have < fill_lots as i64 {
                return Err(MeridianError::InsufficientMargin);
            }
        }
        if !maker_is_buy {
            let _ = maker
                .usdc_balance_micro
                .checked_add(amt.maker_notional_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }
        if !taker_is_buy {
            let _ = taker
                .usdc_balance_micro
                .checked_add(amt.taker_credit_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }

        // Update slab resting order
        consume_compact_resting_order(
            slab,
            head,
            ord.qty_lots,
            fill_lots,
            maker_canon_is_bid,
            &mut maker.open_order_count,
        )?;

        // Settle maker + taker legs
        settle_compact_match_usdc_legs(
            taker,
            maker,
            taker_is_buy,
            maker_is_buy,
            &amt,
            &mut market.resting_bid_collateral_micro,
            None,
        );
        if maker_is_buy {
            if let Some(m_pos) = maker.outcome_positions.get_mut(m_slot) {
                if maker_is_no {
                    m_pos.no_lots += fill_lots as i64;
                } else {
                    m_pos.yes_lots += fill_lots as i64;
                }
            }
        } else if let Some(m_pos) = maker.outcome_positions.get_mut(m_slot) {
            m_pos.locked_order_lots = m_pos.locked_order_lots.saturating_sub(fill_lots);
        }
        maker.sync_active_masks();

        if let Some(t_pos) = taker.outcome_positions.get_mut(t_slot) {
            let delta = if taker_is_buy {
                fill_lots as i64
            } else {
                -(fill_lots as i64)
            };
            if taker_is_no {
                t_pos.no_lots += delta;
            } else {
                t_pos.yes_lots += delta;
            }
        }
        taker.sync_active_masks();

        // Vault mint/merge reconciliation
        if taker_is_buy && maker_is_buy {
            market.vault_minted_pairs_lots =
                market.vault_minted_pairs_lots.saturating_add(fill_lots);
            market.open_interest_lots = market.open_interest_lots.saturating_add(fill_lots);
        } else if !taker_is_buy && !maker_is_buy {
            market.vault_minted_pairs_lots =
                market.vault_minted_pairs_lots.saturating_sub(fill_lots);
            market.open_interest_lots = market.open_interest_lots.saturating_sub(fill_lots);
        }
        market.add_protocol_fee_micro_usdc(amt.taker_fee);
        let mark_bps = (best_tick as u16) * 100;
        market.mark_price_q64 = AlignedI128::from_i128(bps_to_q64(mark_bps));
        crate::hybrid_router::update_vwap_300s(market, fill_lots, mark_bps as u64, true);

        filled_total = filled_total.saturating_add(fill_lots);
        rem = rem.saturating_sub(fill_lots);
    }

    if args.tif == TIF_FILL_OR_KILL && filled_total < args.max_lots {
        return Err(MeridianError::InvalidTickRange);
    }
    Ok(filled_total)
}

/// Opcode `0x33` (Promoted Hyper-Simplex CLOB): Place YES bid/ask resting on a promoted outcome's
/// `CompactBinarySlab` (`1 lot = 1_000_000 micro-shares = $1.00`), locking USDC bids or physical
/// `HyperSimplexPosition::locked_yes_micro[outcome_idx]` asks.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn place_compact_hyper_order(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut HyperSimplexMarket,
    slab: &mut CompactBinarySlab,
    margin: &mut MarginAccount,
    pos: &mut HyperSimplexPosition,
    subaccount_id: u16,
    pos_bump: u8,
    args: &PlaceCompactOrderArgs,
) -> MeridianResult<u16> {
    check_compact_market_active(
        global,
        market.market_status,
        market.dcr_state,
        market.expiry_ts_s,
        now_ts_s,
    )?;
    let idx = slab.hyper_outcome_idx();
    if !slab.is_hyper_promoted()
        || slab.hyper_event_id() != market.event_id
        || !market.is_outcome_promoted(idx)
        || !market.is_outcome_active(idx)
        || args.is_no != 0
        || args.qty_lots == 0
        || !(1..=99).contains(&args.price_cents)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    ensure_hyper_position_bound(pos, market.event_id, margin, subaccount_id, pos_bump)?;

    let is_bid = args.side != 0;
    let notional_micro = compute_and_check_compact_notional(slab, args.qty_lots, args.price_cents)?;
    if is_bid {
        margin.sync_active_masks();
        if margin.has_leveraged_perp_exposure() {
            return Err(MeridianError::InsufficientMargin);
        }
        check_compact_post_only(slab, true, args.price_cents)?;
        market.resting_bid_collateral_micro = debit_compact_bid_margin(
            margin,
            None,
            market.resting_bid_collateral_micro,
            Some(&mut pos.locked_bid_usdc_micro),
            notional_micro,
        )?;
    } else {
        check_compact_post_only(slab, false, args.price_cents)?;
        let qty_micro = args
            .qty_lots
            .checked_mul(1_000_000)
            .ok_or(MeridianError::MathOverflow)?;
        let yes_slot = pos
            .yes_micro
            .get_mut(idx as usize)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        if *yes_slot < qty_micro {
            return Err(MeridianError::InsufficientMargin);
        }
        *yes_slot -= qty_micro;
        let locked_slot = pos
            .locked_yes_micro
            .get_mut(idx as usize)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        *locked_slot = locked_slot
            .checked_add(qty_micro)
            .ok_or(MeridianError::MathOverflow)?;
    }

    let order_slot = insert_compact_order(
        slab,
        &CompactInsertCtx {
            tick_cents: args.price_cents,
            is_bid,
            is_synth_no: false,
            extra_flags: args.flags | ORDER_FLAG_POST_ONLY,
            qty_lots: args.qty_lots,
            owner_prefix: margin.margin_key_prefix(),
            client_id: args.client_id,
        },
    )?;
    pos.open_order_count = pos.open_order_count.saturating_add(1);
    pos.sync_active_mask(market.n_outcomes as usize);
    Ok(order_slot)
}

/// Opcode `0x14` (Promoted Hyper-Simplex CLOB): Cancel resting order on a promoted `CompactBinarySlab`.
#[inline(never)]
pub fn cancel_compact_hyper_order(
    market: &mut HyperSimplexMarket,
    slab: &mut CompactBinarySlab,
    margin: &mut MarginAccount,
    pos: &mut HyperSimplexPosition,
    args: &CancelCompactOrderArgs,
) -> MeridianResult<u64> {
    if !slab.is_hyper_promoted()
        || slab.hyper_event_id() != market.event_id
        || pos.discriminator != crate::DISC_HYPER_SIMPLEX_POSITION
        || pos.event_id != market.event_id
        || pos.owner != margin.owner
        || pos.margin_key_prefix != margin.margin_key_prefix()
    {
        return Err(MeridianError::OrderNotFound);
    }
    let ord = slab
        .orders
        .get(args.order_slot_idx as usize)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    if (ord.flags & ORDER_FLAG_ACTIVE) == 0
        || ord.owner_margin_prefix != margin.margin_key_prefix()
        || (args.order_id != 0 && ord.client_order_id != args.order_id)
    {
        return Err(MeridianError::OrderNotFound);
    }
    let unlinked = unlink_compact_order(slab, args.order_slot_idx)?;
    let is_bid = (unlinked.flags & ORDER_FLAG_IS_BID) != 0;
    let idx = slab.hyper_outcome_idx() as usize;
    if is_bid {
        let refund = unlinked
            .qty_lots
            .saturating_mul(((unlinked.price_bps / 100) as u64) * 10_000);
        pos.locked_bid_usdc_micro = pos.locked_bid_usdc_micro.saturating_sub(refund);
        market.resting_bid_collateral_micro =
            market.resting_bid_collateral_micro.saturating_sub(refund);
        margin.usdc_balance_micro = margin
            .usdc_balance_micro
            .checked_add(refund as i64)
            .ok_or(MeridianError::MathOverflow)?;
    } else {
        let qty_micro = unlinked.qty_lots.saturating_mul(1_000_000);
        if let (Some(ly), Some(ym)) = (
            pos.locked_yes_micro.get_mut(idx),
            pos.yes_micro.get_mut(idx),
        ) {
            *ly = ly.saturating_sub(qty_micro);
            *ym = ym.saturating_add(qty_micro);
        }
        if market.market_status != MARKET_STATUS_RESOLVED {
            let _ = auto_merge_hyper_position(market, pos, margin)?;
        }
    }
    pos.open_order_count = pos.open_order_count.saturating_sub(1);
    pos.sync_active_mask(market.n_outcomes as usize);
    Ok(unlinked.qty_lots)
}

/// Opcode `0x4A` (Promoted Hyper-Simplex CLOB): Execute secondary YES transfer against a promoted
/// outcome's `CompactBinarySlab` (`2 accts/maker`: `MarginAccount` + `HyperSimplexPosition`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn execute_compact_hyper_trade(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut HyperSimplexMarket,
    slab: &mut CompactBinarySlab,
    taker_margin: &mut MarginAccount,
    taker_pos: &mut HyperSimplexPosition,
    makers: &mut [(&mut MarginAccount, &mut HyperSimplexPosition)],
    args: &CompactSlabTradeArgs,
) -> MeridianResult<u64> {
    if let Err(e) = check_compact_market_active(
        global,
        market.market_status,
        market.dcr_state,
        market.expiry_ts_s,
        now_ts_s,
    ) {
        return Err(if matches!(e, MeridianError::MarketNotActive) {
            MeridianError::InvalidLeverageParameters
        } else {
            e
        });
    }
    let idx = slab.hyper_outcome_idx();
    if !slab.is_hyper_promoted()
        || slab.hyper_event_id() != market.event_id
        || !market.is_outcome_promoted(idx)
        || !market.is_outcome_active(idx)
        || args.is_no != 0
        || args.max_lots == 0
        || !(1..=99).contains(&args.limit_price_cents)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    // Strictly bind `taker_pos` to `(market.event_id, taker_margin.owner, taker_margin.margin_key_prefix())`
    // so a malicious taker can NEVER pass a victim's `HyperSimplexPosition` and drain their shares!
    if taker_pos.discriminator != crate::DISC_HYPER_SIMPLEX_POSITION
        || taker_pos.event_id != market.event_id
        || taker_pos.owner != taker_margin.owner
        || taker_pos.subaccount_id != taker_margin.subaccount_id
        || (taker_pos.margin_key_prefix != 0
            && taker_pos.margin_key_prefix != taker_margin.margin_key_prefix())
    {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if taker_pos.margin_key_prefix == 0 {
        taker_pos.margin_key_prefix = taker_margin.margin_key_prefix();
    }

    let taker_is_buy = args.side != 0;
    let taker_prefix = taker_margin.margin_key_prefix();
    let mut rem = args.max_lots;
    let mut filled_total = 0u64;

    while rem > 0 {
        let Some((best_tick, head, ord)) =
            next_compact_match_head(slab, taker_is_buy, args.limit_price_cents)
        else {
            break;
        };
        if ord.owner_margin_prefix == taker_prefix {
            let _ = cancel_compact_hyper_order(
                market,
                slab,
                taker_margin,
                taker_pos,
                &CancelCompactOrderArgs {
                    order_slot_idx: head,
                    order_id: ord.client_order_id,
                },
            )?;
            continue;
        }
        let Some(m_i) = makers.iter().position(|(m, p)| {
            m.margin_key_prefix() == ord.owner_margin_prefix
                && p.discriminator == crate::DISC_HYPER_SIMPLEX_POSITION
                && p.event_id == market.event_id
                && p.owner == m.owner
                && p.subaccount_id == m.subaccount_id
                && p.margin_key_prefix == m.margin_key_prefix()
        }) else {
            if filled_total > 0 {
                break;
            }
            return Err(MeridianError::MissingMakerMarginAccount);
        };

        let fill_lots = rem.min(ord.qty_lots);
        let fill_micro = fill_lots
            .checked_mul(1_000_000)
            .ok_or(MeridianError::MathOverflow)?;
        let amt = compute_compact_match_amounts(
            fill_lots,
            best_tick as u64,
            best_tick as u64,
            market.taker_fee_bps,
        )?;
        let (maker_margin, maker_pos) = makers
            .get_mut(m_i)
            .ok_or(MeridianError::MissingMakerMarginAccount)?;
        if taker_is_buy {
            let total_debit = amt
                .taker_notional
                .checked_add(amt.taker_fee)
                .ok_or(MeridianError::MathOverflow)?;
            validate_compact_taker_buy(taker_margin, total_debit)?;
            let _ = maker_margin
                .usdc_balance_micro
                .checked_add(amt.maker_notional_i64)
                .ok_or(MeridianError::MathOverflow)?;
        } else {
            let t_yes = taker_pos
                .yes_micro
                .get(idx as usize)
                .copied()
                .ok_or(MeridianError::InvalidLeverageParameters)?;
            if t_yes < fill_micro {
                return Err(MeridianError::InsufficientMargin);
            }
            let _ = taker_margin
                .usdc_balance_micro
                .checked_add(amt.taker_credit_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }

        consume_compact_resting_order(
            slab,
            head,
            ord.qty_lots,
            fill_lots,
            !taker_is_buy,
            &mut maker_pos.open_order_count,
        )?;

        settle_compact_match_usdc_legs(
            taker_margin,
            maker_margin,
            taker_is_buy,
            !taker_is_buy,
            &amt,
            &mut market.resting_bid_collateral_micro,
            Some(&mut maker_pos.locked_bid_usdc_micro),
        );
        if taker_is_buy {
            if let Some(t_yes) = taker_pos.yes_micro.get_mut(idx as usize) {
                *t_yes = t_yes
                    .checked_add(fill_micro)
                    .ok_or(MeridianError::MathOverflow)?;
            }
            if let Some(m_ly) = maker_pos.locked_yes_micro.get_mut(idx as usize) {
                *m_ly = m_ly.saturating_sub(fill_micro);
            }
        } else {
            if let Some(t_yes) = taker_pos.yes_micro.get_mut(idx as usize) {
                *t_yes -= fill_micro;
            }
            if let Some(m_yes) = maker_pos.yes_micro.get_mut(idx as usize) {
                *m_yes = m_yes
                    .checked_add(fill_micro)
                    .ok_or(MeridianError::MathOverflow)?;
            }
        }

        market.protocol_fee_micro_usdc =
            market.protocol_fee_micro_usdc.saturating_add(amt.taker_fee);
        if let Some(vol) = market.outcome_volume_micro.get_mut(idx as usize) {
            *vol = vol.saturating_add(amt.taker_notional);
        }
        market.total_volume_micro_usdc = market
            .total_volume_micro_usdc
            .saturating_add(amt.taker_notional);
        maker_pos.sync_active_mask(market.n_outcomes as usize);

        filled_total = filled_total.saturating_add(fill_lots);
        rem = rem.saturating_sub(fill_lots);
    }

    if args.tif == TIF_FILL_OR_KILL && filled_total < args.max_lots {
        return Err(MeridianError::InvalidTickRange);
    }
    let _ = auto_merge_hyper_position(market, taker_pos, taker_margin)?;
    taker_pos.sync_active_mask(market.n_outcomes as usize);
    Ok(filled_total)
}
