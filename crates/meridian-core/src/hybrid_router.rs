//! Telescoping Single-Pass Hybrid Single-Slab CLOB + Dynamic `pm-AMM` Atomic Router
//! (`crates/meridian-core/src/hybrid_router.rs`).
//!
//! Implements:
//! - Opcode `0x40` (`ExecuteHybridTrade`): Single-pass atomic execution across resting CLOB ticks
//!   (Direct `YES`, Direct `NO`, Atomic Mint $p_Y + p_N = 10000$, Atomic Merge $p_Y + p_N = 10000$,
//!   and Linear Perp fills) + continuous `pm-AMM` curve segments,
//! - In-place Self-Trade Prevention (`STP::CancelResting`) when `slot.owner_margin_prefix == taker_prefix`,
//! - Anti-vanity-prefix maker lookup (`resolve_maker_in_slice`) with `MissingMakerMarginAccount = 6008`
//!   and `TIF_PARTIAL_ON_MISSING_MAKER`,
//! - Opcode `0x41` (`BatchUpdateMarket`): Deterministic `Cancel -> PostOnly -> Take` intra-batch sequencer.

use meridian_math::pm_amm::MAX_OR_DELTA_Q64;
use meridian_math::{
    amm_effective_ask_price_q64, amm_effective_bid_price_q64, amm_target_score_for_clob_ask_q64,
    amm_target_score_for_clob_bid_q64, bps_to_q64, compute_asymmetric_fee_bps,
    compute_dynamic_fee_bps, compute_pm_amm_implied_vol_bps, compute_toxic_surcharge_split,
    div_q64_floor, div_u256_by_u128, mul_q64_floor, normal_pdf_cdf_q64,
    segment_score_step_lots_q64, shifted_invariant_f_q64, shifted_score_z_q64,
    value_collateral_conservative_micro, AlignedI128, MAX_Z_Q64, ONE_Q64,
};

use crate::clearing::{
    clear_expired_anomaly_profit_slots, evaluate_margin_account_span_health_with_markets,
    resolve_perp_mark_micro, sync_market_amm_decay, verify_complete_active_markets,
    verify_complete_active_markets_with_anomaly,
};
use crate::error::{MeridianError, MeridianResult};
use crate::payloads::{
    decode_packed, AtomicPairFlowArgs, BatchUpdateHeader, CancelOrderArgs, HybridTradeArgs,
    PlaceMakerArgs, PAIR_FLAG_ENFORCE_NET_LIMIT, PAIR_FLAG_STOP_ON_MISSING_MAKER,
    PAIR_MODE_BILATERAL_FLOW_CROSS, PAIR_MODE_EXACT_FOK, PAIR_MODE_PROPORTIONAL_FLOW,
    PAIR_VALID_FLAGS_MASK, TIF_FILL_OR_KILL, TIF_GOOD_TIL_CANCELLED, TIF_IMMEDIATE_OR_CANCEL,
    TIF_PARTIAL_ON_MISSING_MAKER,
};
use crate::slab::{
    best_ask_phys_tick, best_bid_phys_tick, best_pegged_quote_at_mark,
    best_pegged_quote_filtered_cursor_at_mark, cancel_order_at_mark, cancel_order_slot,
    canonicalize_order_side_and_price, check_perp_oi_cap, is_perp_price_within_band_at_mark,
    live_bbo_global_ticks, live_oracle_mark_tick_at_mark, next_ask_phys_tick, next_bid_phys_tick,
    phys_tick_to_global_tick, recompute_perp_slot_convex_multipliers,
    release_maker_collateral_at_mark, require_contingent_event_active,
    require_prob_weighted_event_present, PegScanCursor, MAX_RPI_SKIPS_PER_TRADE,
};
use crate::state::{
    set_micro_mode, GlobalConfig, MarginAccount, MarketState, OrderSlot, OrderbookSlab,
    PerpPositionSlot, SlabHeader, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
    MARKET_STATUS_ACTIVE, MARKET_STATUS_REDUCE_ONLY, MICRO_CREATOR_FEE_SHARE_BPS,
    MICRO_FLAG_BOND_SLASHED, MICRO_FLAG_WIND_DOWN, MICRO_UNBACKED_U48_MASK, ORDER_FLAG_ACTIVE,
    ORDER_FLAG_EVICTED_ORPHAN, ORDER_FLAG_IS_BID, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY,
    ORDER_FLAG_RPI, ORDER_FLAG_SYNTHETIC_NO, PAUSE_FLAG_CANCEL_ONLY, PAUSE_FLAG_NEW_ORDERS,
    SENTINEL_SLOT, SLAB_MAX_ORDERS,
};

/// Locked Gate 5 `0x46 AtomicPairFlow` (`F-P1-2`) SBF stack & CU caps (`< 180,000 CUs` worst case).
pub const MAX_PAIR_MAKER_ACCOUNTS: usize = 6;
pub const MAX_PAIR_EXTRA_MARKETS: usize = 8;
pub const MAX_PAIR_CLOB_FILLS_PER_LEG: u16 = 3;
pub const MAX_PAIR_RPI_SKIPS: u16 = 16;

/// Internal execution configuration for `execute_hybrid_trade_with_config` (`F-P1-4`).
#[derive(Copy, Clone, Debug)]
pub struct PairLegExecConfig {
    pub defer_taker_margin_checks: bool,
    pub max_clob_fills: u16,
    pub max_rpi_skips: u16,
}

impl Default for PairLegExecConfig {
    #[inline(always)]
    fn default() -> Self {
        Self {
            defer_taker_margin_checks: false,
            max_clob_fills: u16::MAX,
            max_rpi_skips: MAX_RPI_SKIPS_PER_TRADE,
        }
    }
}

/// Internal options for `settle_dfba_pair_match_with_opts` (`F-P1-1`, `F-P1-4`).
#[derive(Copy, Clone, Debug)]
pub struct DfbaMatchOpts {
    pub defer_span_and_spot: bool,
    pub update_vwap: bool,
}

impl Default for DfbaMatchOpts {
    #[inline(always)]
    fn default() -> Self {
        Self {
            defer_span_and_spot: false,
            update_vwap: true,
        }
    }
}

/// Execution summary returned by `execute_atomic_pair_flow` (`0x46`).
#[repr(C)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct AtomicPairFlowSummary {
    pub bundles_filled: u64,
    pub leg_a: HybridFillSummary,
    pub leg_b: HybridFillSummary,
    pub net_outlay_micro: i64,
}

/// Execution summary returned by `execute_hybrid_trade` (`0x40`).
#[repr(C)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct HybridFillSummary {
    pub clob_filled_lots: u64,
    pub amm_filled_lots: u64,
    pub total_filled_lots: u64,
    pub resting_posted_lots: u64,
    pub usdc_delta_taker_micro: i64,
    pub yes_delta_taker_lots: i64,
    pub no_delta_taker_lots: i64,
    pub perp_delta_taker_lots: i64,
    pub vault_minted_delta_lots: i64,
    pub protocol_fee_micro_usdc: u64,
    pub maker_rebate_micro_usdc: u64,
    pub stp_cancelled_lots: u64,
    pub maker_auto_cancelled_lots: u64,
}

/// Check & apply a signed USDC delta (`+credit` or `-debit`) on `margin`, permitting
/// `100% JitoSOL` / `SOL` margin (`$0` idle USDC, `Kill-Shot #2`) whenever negative USDC
/// is conservatively covered by haircutted non-USDC collateral (`>= 0` net spot collateral)
/// AND protocol-wide realized negative-USDC borrow stays within `80%` of unencumbered
/// `protocol_usdc_float` (`[G3-P0-4]`). Strictly gates spot-backing checks on `delta_micro < 0 && next < 0`
/// so positive credits that reduce a negative balance can never fail (`[G3-P2-3]`).
/// V6.2 (`RT-P0-1`): Applies `delta_micro` to `margin.usdc_balance_micro`. When
/// `strict_cash_only == true` (permissionless isolated Binary/Simplex/DCR), ANY debit (`delta < 0`)
/// MUST keep `next >= 0 && effective_usdc(next) >= 0 && post_debt_cents <= pre_debt_cents`
/// (zero SOL/JitoSOL margin credit, zero negative-USDC borrow against `BackstopMlpVault`).
#[inline(never)]
fn apply_usdc_delta_for_market(
    global: &GlobalConfig,
    margin: &mut MarginAccount,
    delta_micro: i64,
    defer_spot_and_cap: bool,
    strict_cash_only: bool,
) -> MeridianResult<()> {
    let prev_cents = margin.realized_borrowed_usdc_cents();
    let next = margin
        .usdc_balance_micro
        .checked_add(delta_micro)
        .ok_or(MeridianError::MathOverflow)?;
    if strict_cash_only && delta_micro < 0 {
        let next_eff = margin.effective_usdc_for_spot_backing(next);
        let next_cents = margin.realized_borrowed_usdc_cents_at_usdc(next);
        if next < 0 || next_eff < 0 || next_cents > prev_cents {
            return Err(MeridianError::InsufficientMargin);
        }
    } else if !defer_spot_and_cap {
        let next_eff = margin.effective_usdc_for_spot_backing(next);
        if delta_micro < 0 && next_eff < 0 {
            if conservative_net_spot_collateral_micro(
                global,
                next_eff,
                margin.sol_lamports,
                margin.jitosol_lamports,
                false,
            ) < 0
            {
                return Err(MeridianError::InsufficientMargin);
            }
            let next_cents = margin.realized_borrowed_usdc_cents_at_usdc(next);
            global.check_borrow_cap_delta(prev_cents, next_cents)?;
        }
    }
    margin.usdc_balance_micro = next;
    Ok(())
}

/// V6.2 (`RT-P1-1`): Credit non-LP protocol fee slice on Binary/Simplex/DCR markets, splitting
/// `20%` (`MICRO_CREATOR_FEE_SHARE_BPS`) into `slab_header[7]` (`micro_creator_fee_accrued_micro`)
/// for permissionless outcome markets (`0` micro-USDC drift with `net_vault_usdc_micro_with_slab`).
#[inline(never)]
fn credit_binary_protocol_fee_with_micro_split(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    prot_fee_micro: u64,
) {
    if prot_fee_micro == 0 {
        return;
    }
    if market.is_micro_slab() && market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let creator_cut = crate::mul_div_u128_floor(
            prot_fee_micro as u128,
            MICRO_CREATOR_FEE_SHARE_BPS as u128,
            10_000,
        ) as u64;
        let proto_rem = prot_fee_micro.saturating_sub(creator_cut);
        if creator_cut > 0 {
            let next_cf = slab_header
                .micro_creator_fee_accrued_micro()
                .saturating_add(creator_cut);
            slab_header.set_micro_creator_fee_accrued_micro(next_cf);
        }
        if proto_rem > 0 {
            market.add_protocol_fee_micro_usdc(proto_rem);
        }
    } else {
        market.add_protocol_fee_micro_usdc(prot_fee_micro);
    }
}

/// Conservative net spot collateral valuation (in micro-USDC), strictly EXCLUDING
/// `locked_order_usdc_micro` (`[R3-P1-1]`, defeats 1-lamport SOL dust bypass).
#[inline(never)]
pub fn conservative_net_spot_collateral_micro(
    global: &GlobalConfig,
    usdc_balance_micro: i64,
    sol_lamports: u64,
    jitosol_lamports: u64,
    is_maintenance: bool,
) -> i64 {
    let sol_spot_micro = (global.group_spot_price_q64[0].to_i128() >> 64).max(1) as u64;
    let jito_rate_bps =
        ((global.jitosol_exchange_rate_q64.to_i128() * 10_000) >> 64).clamp(10_000, 20_000) as u16;
    let (sol_w, jito_w) = if is_maintenance {
        (global.sol_maint_weight_bps, global.jitosol_maint_weight_bps)
    } else {
        (global.sol_init_weight_bps, global.jitosol_init_weight_bps)
    };
    value_collateral_conservative_micro(
        usdc_balance_micro,
        sol_lamports,
        jitosol_lamports,
        sol_spot_micro,
        20,
        sol_spot_micro,
        jito_rate_bps,
        jito_rate_bps,
        sol_w,
        jito_w,
    )
}

/// Stack-compact (`~448B`) exact rollback snapshot for a single `LinearPerp` CLOB pair fill
/// (`[R3-P0-1]` Layer c — avoids putting 3.5 KB of full Pod structs onto SBF's 4 KB stack).
struct PerpPairFillSnapshot {
    market_open_interest_lots: u64,
    market_status: u8,
    market_pad_dcr: u16,
    market_protocol_fee_raw: u64,
    market_cashback_pool_raw: u64,
    market_net_funding_escrow_raw: u64,
    market_vwap_num_300s: u64,
    market_vwap_den_300s: u64,
    market_vwap_price_300s_bps: u32,
    slab_micro_r6_11: [u64; 6],
    taker_usdc: i64,
    taker_mask: u8,
    taker_flags: u8,
    taker_slot: Option<(usize, PerpPositionSlot)>,
    maker_usdc: i64,
    maker_mask: u8,
    maker_flags: u8,
    maker_slot: Option<(usize, PerpPositionSlot)>,
    summary: HybridFillSummary,
}

impl PerpPairFillSnapshot {
    #[inline(never)]
    fn find_target_slot_idx(margin: &MarginAccount, market_id: u16) -> Option<usize> {
        for (i, p) in margin.perp_positions.iter().enumerate() {
            if (p.is_active != 0 || margin.is_perp_slot_anomaly_profit(i))
                && p.market_id == market_id
            {
                return Some(i);
            }
        }
        margin
            .perp_positions
            .iter()
            .enumerate()
            .find(|&(i, p)| p.is_active == 0 && !margin.is_perp_slot_anomaly_profit(i))
            .map(|(i, _)| i)
    }

    #[inline(never)]
    fn capture(
        market: &MarketState,
        slab: &SlabHeader,
        taker: &MarginAccount,
        maker: &MarginAccount,
        summary: &HybridFillSummary,
    ) -> Self {
        let taker_slot = Self::find_target_slot_idx(taker, market.market_id)
            .and_then(|idx| taker.perp_positions.get(idx).copied().map(|s| (idx, s)));
        let maker_slot = Self::find_target_slot_idx(maker, market.market_id)
            .and_then(|idx| maker.perp_positions.get(idx).copied().map(|s| (idx, s)));
        Self {
            market_open_interest_lots: market.open_interest_lots,
            market_status: market.market_status,
            market_pad_dcr: market._pad_dcr,
            market_protocol_fee_raw: market._reserved[16],
            market_cashback_pool_raw: market._reserved[36],
            market_net_funding_escrow_raw: market._reserved[21],
            market_vwap_num_300s: market.vwap_num_300s,
            market_vwap_den_300s: market.vwap_den_300s,
            market_vwap_price_300s_bps: market.vwap_price_300s_bps,
            slab_micro_r6_11: [
                slab._reserved[6],
                slab._reserved[7],
                slab._reserved[8],
                slab._reserved[9],
                slab._reserved[10],
                slab._reserved[11],
            ],
            taker_usdc: taker.usdc_balance_micro,
            taker_mask: taker.active_perp_mask,
            taker_flags: taker.account_flags,
            taker_slot,
            maker_usdc: maker.usdc_balance_micro,
            maker_mask: maker.active_perp_mask,
            maker_flags: maker.account_flags,
            maker_slot,
            summary: *summary,
        }
    }

    #[inline(never)]
    fn restore(
        self,
        market: &mut MarketState,
        slab: &mut SlabHeader,
        taker: &mut MarginAccount,
        maker: &mut MarginAccount,
        summary: &mut HybridFillSummary,
    ) {
        market.open_interest_lots = self.market_open_interest_lots;
        market.market_status = self.market_status;
        market._pad_dcr = self.market_pad_dcr;
        market._reserved[16] = self.market_protocol_fee_raw;
        market._reserved[36] = self.market_cashback_pool_raw;
        market._reserved[21] = self.market_net_funding_escrow_raw;
        market.vwap_num_300s = self.market_vwap_num_300s;
        market.vwap_den_300s = self.market_vwap_den_300s;
        market.vwap_price_300s_bps = self.market_vwap_price_300s_bps;
        if let Some(dst) = slab._reserved.get_mut(6..12) {
            dst.copy_from_slice(&self.slab_micro_r6_11);
        }
        taker.usdc_balance_micro = self.taker_usdc;
        taker.active_perp_mask = self.taker_mask;
        taker.account_flags = self.taker_flags;
        if let Some((idx, slot)) = self.taker_slot {
            if let Some(dst) = taker.perp_positions.get_mut(idx) {
                *dst = slot;
            }
        }
        maker.usdc_balance_micro = self.maker_usdc;
        maker.active_perp_mask = self.maker_mask;
        maker.account_flags = self.maker_flags;
        if let Some((idx, slot)) = self.maker_slot {
            if let Some(dst) = maker.perp_positions.get_mut(idx) {
                *dst = slot;
            }
        }
        *summary = self.summary;
    }
}

/// Resolve a distinct maker's mutable `MarginAccount` from the slice of passed maker accounts,
/// enforcing `margin_key_prefix == expected_prefix` AND `has_active_order_in_market(market_id)`
/// (`03-svm-kernel-spec.md` Section 3.1.1, `RT-W2-03`).
#[inline(never)]
pub fn resolve_maker_in_slice<'a, 'b>(
    maker_margins: &'a mut [&'b mut MarginAccount],
    expected_prefix: u64,
    market_id: u16,
) -> Option<&'a mut &'b mut MarginAccount> {
    maker_margins.iter_mut().find(|m| {
        m.margin_key_prefix() == expected_prefix && m.has_active_order_in_market(market_id)
    })
}

/// Rotate the rolling 300-second VWAP and OI surge baseline window when `now_ts_s` advances >= 300s.
/// `[P0-6]`: Properly decays stale volume weight AND refreshes binary `vwap_price_300s_bps` toward
/// live `mark_price_q64` across silent 300s windows so `vwap_price_300s_bps` never freezes forever!
#[inline(never)]
pub fn maybe_roll_vwap_and_oi_window(market: &mut MarketState, now_ts_s: i64) {
    let start_ts = market.vwap_window_start_ts_s();
    if start_ts == 0 {
        market.set_vwap_window_start_ts_s(now_ts_s);
    } else if now_ts_s.saturating_sub(start_ts) >= 300 {
        let elapsed = now_ts_s.saturating_sub(start_ts);
        market.oi_window_start_lots = market.open_interest_lots;
        if elapsed >= 600 || market.vwap_den_300s <= 16 {
            // More than 2 full windows elapsed or tiny residual weight -> reset window cleanly
            market.vwap_num_300s = 0;
            market.vwap_den_300s = 0;
            if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                let live_mark_bps =
                    ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
                market.vwap_price_300s_bps = live_mark_bps;
            }
        } else {
            market.vwap_num_300s >>= 3;
            market.vwap_den_300s >>= 3;
            if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                let live_mark_bps =
                    ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u64;
                let prev_v = (market.vwap_num_300s / market.vwap_den_300s.max(1)).clamp(1, 9_999);
                market.vwap_price_300s_bps = ((prev_v + live_mark_bps) / 2).clamp(1, 9_999) as u32;
            }
        }
        market.set_vwap_window_start_ts_s(now_ts_s);
    }
}

/// Compute exact dust-safe continuous Perp funding owed in micro-USDC (`[P0-4]`):
/// - Positive return (`owed > 0`, trader pays): rounded UP (`ceil(prod / 2^64)`)
/// - Negative return (`owed < 0`, trader receives): magnitude rounded DOWN (`-floor(|prod| / 2^64)`)
///
/// Guarantees `owed_longs + owed_shorts >= 0` across arbitrary lot fragmentation so total
/// positive claims never exceed `InsuranceVault` SPL conservation.
#[inline(never)]
pub const fn compute_perp_funding_owed_micro(base_lots: i64, delta_cum_q64: i128) -> i64 {
    if base_lots == 0 || delta_cum_q64 == 0 {
        return 0;
    }
    let prod = (base_lots.unsigned_abs() as i128).saturating_mul(delta_cum_q64);
    let owed = if prod > 0 {
        ((prod - 1) >> 64) + 1
    } else {
        -((-prod) >> 64)
    };
    if owed > (i64::MAX as i128) {
        i64::MAX
    } else if owed < (i64::MIN as i128 + 1) {
        i64::MIN + 1
    } else {
        owed as i64
    }
}

/// Settle accrued continuous Perp funding on `margin.perp_positions[p_idx]` directly into
/// `margin.usdc_balance_micro` (`[P0-4]`) while preserving exact micro-USDC conservation
/// via `market.net_funding_escrow_micro`.
#[inline(never)]
pub fn settle_perp_funding_lazy(
    market: &mut MarketState,
    margin: &mut MarginAccount,
    p_idx: usize,
) {
    // `[G3-P0-1]` / `[G3-P0-6]`: Contingent Perps NEVER accrue or settle funding prior to `0x44`!
    if market.is_contingent_perp() {
        if let Some(p) = margin.perp_positions.get_mut(p_idx) {
            p.last_cum_funding_q64 = AlignedI128::from_i128(0);
        }
        return;
    }
    let Some((base_lots, last_cum_q64)) = margin
        .perp_positions
        .get(p_idx)
        .map(|p| (p.base_lots, p.last_cum_funding_q64.to_i128()))
    else {
        return;
    };
    let cum_now = if base_lots >= 0 {
        market.cum_funding_long_q64.to_i128()
    } else {
        market.cum_funding_short_q64.to_i128()
    };
    if base_lots != 0 {
        let delta_cum = cum_now.saturating_sub(last_cum_q64);
        let funding_owed_micro = compute_perp_funding_owed_micro(base_lots, delta_cum);
        if funding_owed_micro != 0 {
            margin.usdc_balance_micro =
                margin.usdc_balance_micro.saturating_sub(funding_owed_micro);
            market.add_net_funding_escrow_micro(funding_owed_micro);
        }
    }
    if let Some(p) = margin.perp_positions.get_mut(p_idx) {
        p.last_cum_funding_q64 = AlignedI128::from_i128(cum_now);
    }
}

/// Shared exact-integer Perp position transition helper (`[P0-1]`) used by both CLOB matching
/// (`settle_clob_pair_fill`) and partial SPAN liquidation (`0x20 LiquidatePartialSpan`).
///
/// Algebraically guarantees:
/// 1. `(usdc_1 + q1) - (usdc_0 + q0) == trade_quote_cf` across pure open/increase, reduce/close, and flip (`0` micro-USDC drift!),
/// 2. For standard Perps (`is_contingent == false`), realized PnL settles immediately into `margin.usdc_balance_micro`,
/// 3. For Event-Contingent Perps (`is_contingent == true`, `[G3-P0-1]`), NEVER settles realized PnL into
///    withdrawable `margin.usdc_balance_micro` prior to `0x44`: ALL quote flows stay escrowed inside
///    `p.quote_entry_micro_usdc` with `p.is_active = 1` (even when `b1 == 0`) so `sum_i q_i == 0` holds
///    identically across opens, closes, flips, and liquidations, and `VOID` releases exact `$0.00`!
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn apply_perp_position_delta(
    margin: &mut MarginAccount,
    p_idx: usize,
    delta_b: i64,
    fill_notional_u64: u64,
    mark_price_q64: AlignedI128,
    cum_long_q64: AlignedI128,
    cum_short_q64: AlignedI128,
) -> MeridianResult<i64> {
    apply_perp_position_delta_with_contingent(
        margin,
        p_idx,
        delta_b,
        fill_notional_u64,
        mark_price_q64,
        cum_long_q64,
        cum_short_q64,
        false,
    )
}

#[inline(never)]
fn compute_perp_flip_or_reduce_q_rpnl(
    b0: i64,
    q0: i64,
    delta_b: i64,
    fill_notional_u64: u64,
    trade_quote_cf: i64,
) -> MeridianResult<(i64, i64)> {
    let abs_b0 = b0.unsigned_abs() as u128;
    let abs_db = delta_b.unsigned_abs() as u128;
    let close_qty = abs_b0.min(abs_db);
    let entry_slice: i128 = if close_qty == abs_b0 {
        q0 as i128
    } else {
        crate::mul_div_i128_trunc(q0 as i128, close_qty as i128, abs_b0 as i128)
    };

    let (close_cf, next_q_i128) = if abs_db == close_qty {
        (trade_quote_cf as i128, (q0 as i128) - entry_slice)
    } else {
        let close_notional =
            crate::mul_div_u128_floor(fill_notional_u64 as u128, close_qty, abs_db);
        let open_notional = (fill_notional_u64 as u128) - close_notional;
        let c_cf = if delta_b > 0 {
            -(close_notional as i128)
        } else {
            close_notional as i128
        };
        let o_cf = if delta_b > 0 {
            -(open_notional as i128)
        } else {
            open_notional as i128
        };
        (c_cf, o_cf)
    };

    let rpnl = i64::try_from(close_cf + entry_slice).map_err(|_| MeridianError::MathOverflow)?;
    let nq = i64::try_from(next_q_i128).map_err(|_| MeridianError::MathOverflow)?;
    Ok((nq, rpnl))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn apply_perp_position_delta_with_contingent(
    margin: &mut MarginAccount,
    p_idx: usize,
    delta_b: i64,
    fill_notional_u64: u64,
    mark_price_q64: AlignedI128,
    cum_long_q64: AlignedI128,
    cum_short_q64: AlignedI128,
    is_contingent: bool,
) -> MeridianResult<i64> {
    if delta_b == 0 {
        return Ok(0);
    }
    let fill_notional_i64 =
        i64::try_from(fill_notional_u64).map_err(|_| MeridianError::MathOverflow)?;
    let trade_quote_cf = if delta_b > 0 {
        fill_notional_i64
            .checked_neg()
            .ok_or(MeridianError::MathOverflow)?
    } else {
        fill_notional_i64
    };

    let (b0, q0) = {
        let p = margin
            .perp_positions
            .get(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        (p.base_lots, p.quote_entry_micro_usdc)
    };
    let b1 = b0.checked_add(delta_b).ok_or(MeridianError::MathOverflow)?;

    let (q1, realized_pnl) = if b0 == 0 || b0.signum() == delta_b.signum() {
        // Pure open or increase: realized_pnl = 0
        let next_q = q0
            .checked_add(trade_quote_cf)
            .ok_or(MeridianError::MathOverflow)?;
        (next_q, 0i64)
    } else {
        // Reduce, exact close to 0, or flip across 0
        compute_perp_flip_or_reduce_q_rpnl(b0, q0, delta_b, fill_notional_u64, trade_quote_cf)?
    };

    debug_assert!(b1 != 0 || q1 == 0);

    if is_contingent {
        // `[G3-P0-1]` + `[G3.5-P1-5]`: Keep `quote_entry_micro_usdc` strictly equal to the
        // proportional remaining entry quote for `b1` (`0` when `b1 == 0`) AND accumulate
        // escrowed realized contingent PnL into `p.realized_pnl_micro` (`0` USDC settled into
        // `usdc_balance_micro` prior to `0x44 SettleContingentPerp`!). Negative escrowed
        // `realized_pnl_micro` is counted immediately against the `80%` borrow cap even at `b1 = ±1`!
        let p = margin
            .perp_positions
            .get_mut(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        p.base_lots = b1;
        p.quote_entry_micro_usdc = if b1 == 0 { 0 } else { q1 };
        p.realized_pnl_micro = p
            .realized_pnl_micro
            .checked_add(realized_pnl)
            .ok_or(MeridianError::MathOverflow)?;
        p.cached_mark_price_q64 = mark_price_q64;
        p.entry_mark_q64 = if b1 == 0 {
            AlignedI128::from_i128(0)
        } else {
            mark_price_q64
        };
        p.last_cum_funding_q64 = AlignedI128::from_i128(0);
        if b1 == 0 && p.realized_pnl_micro == 0 && p.locked_bid_lots == 0 && p.locked_ask_lots == 0
        {
            p.is_active = 0;
            margin.active_perp_mask &= !(1u8 << p_idx);
            margin.set_contingent_perp_slot(p_idx, false);
        } else {
            p.is_active = 1;
            margin.active_perp_mask |= 1u8 << p_idx;
            margin.set_contingent_perp_slot(p_idx, true);
        }
        return Ok(0);
    }

    margin.usdc_balance_micro = margin
        .usdc_balance_micro
        .checked_add(realized_pnl)
        .ok_or(MeridianError::MathOverflow)?;

    let p = margin
        .perp_positions
        .get_mut(p_idx)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    p.base_lots = b1;
    p.quote_entry_micro_usdc = if b1 == 0 { 0 } else { q1 };
    p.realized_pnl_micro = p.realized_pnl_micro.saturating_add(realized_pnl);
    p.cached_mark_price_q64 = mark_price_q64;
    p.entry_mark_q64 = if b1 == 0 {
        AlignedI128::from_i128(0)
    } else {
        mark_price_q64
    };
    p.last_cum_funding_q64 = if b1 >= 0 { cum_long_q64 } else { cum_short_q64 };

    if b1 == 0 && p.locked_bid_lots == 0 && p.locked_ask_lots == 0 {
        p.is_active = 0;
        margin.active_perp_mask &= !(1u8 << p_idx);
    } else {
        p.is_active = 1;
        margin.active_perp_mask |= 1u8 << p_idx;
    }
    margin.set_contingent_perp_slot(p_idx, false);

    Ok(realized_pnl)
}

/// Gate 5 `#7` (`R3`): Isolated Micro-Slab Deficit Waterfall (`bond [6] -> creator_fees [7] -> U -> WIND_DOWN`).
/// NEVER touches `BackstopMlpVault`, `_reserved[16]`, or `protocol_usdc_float`.
/// Conservation: `w1` moves from `[6]` to `P` while decreasing `U` by `w1` (`-w1 - (-w1) = 0`).
#[inline(never)]
pub fn run_micro_slab_waterfall(market: &mut MarketState, slab: &mut SlabHeader, now_ts_s: i64) {
    let mut u = slab.micro_iso_unbacked_micro();
    if u == 0 {
        return;
    }
    let mut flags = slab.micro_isolation_flags();

    // Layer 1: Slash creator bond (`_reserved[6]`)
    let bond = slab.micro_bond_micro_usdc();
    let w1 = u.min(bond);
    if w1 > 0 {
        slab.set_micro_bond_micro_usdc(bond - w1);
        u -= w1;
        slab.set_micro_iso_pool_micro(slab.micro_iso_pool_micro().saturating_add(w1));
        flags |= MICRO_FLAG_BOND_SLASHED;
    }

    // Layer 2: Slash accrued creator fees (`_reserved[7]`)
    if u > 0 {
        let cf = slab.micro_creator_fee_accrued_micro();
        let w2 = u.min(cf);
        if w2 > 0 {
            slab.set_micro_creator_fee_accrued_micro(cf - w2);
            u -= w2;
            slab.set_micro_iso_pool_micro(slab.micro_iso_pool_micro().saturating_add(w2));
        }
    }

    slab.set_micro_iso_unbacked_micro(u);
    if u > 0 {
        if (flags & MICRO_FLAG_WIND_DOWN) == 0 {
            slab.set_micro_grad_last_ckpt_ts_s(now_ts_s.clamp(0, u32::MAX as i64) as u32);
        }
        flags |= MICRO_FLAG_WIND_DOWN;
        market.market_status = MARKET_STATUS_REDUCE_ONLY;
    }
    set_micro_mode(market, slab, flags);
}

/// Gate 5 `#7` (`H-P0-1`, `H-P0-2`, `H-P1-7`, **Amendment A1**):
/// Collect an isolated micro-slab loss `loss_micro > 0` from `margin`:
/// 1. Net against own positive escrow first (`y = min(L, esc)`).
/// 2. Collect `x = min(L - y, max(0, C))` from spot collateral, where:
///    - Pre-grad (`is_micro_slab_pre_grad`): `sol == jito == 0`, `C = max(0, eff_usdc)` (`usdc >= 0` always!).
///    - Post-grad (`is_micro_slab_graduated`): `C = conservative_net_spot_collateral_micro(global, eff_usdc, sol, jito, is_maint = !is_voluntary)`.
///      Uses init weights on `0x40`/`0x41`/`0x30` (`is_voluntary = true`) and maint weights on `0x20`/funding/`A5` (`is_voluntary = false`).
///      Debits `margin.usdc_balance_micro -= x` and credits `P += x`.
/// 3. Any residual shortfall `D = L - y - x` credits `U += D` and triggers `run_micro_slab_waterfall`.
///
/// Conservation: `Δ(esc) + Δ(usdc) + Δ(bond + fees - U) = -y - x - D = -L`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn apply_micro_loss_collection(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut SlabHeader,
    margin: &mut MarginAccount,
    p_idx: usize,
    loss_micro: u64,
    is_voluntary: bool,
    now_ts_s: i64,
) -> MeridianResult<()> {
    if loss_micro == 0 {
        return Ok(());
    }
    let p_slot = margin
        .perp_positions
        .get_mut(p_idx)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    let esc = p_slot.realized_pnl_micro.max(0) as u64;
    let y = loss_micro.min(esc);
    if y > 0 {
        p_slot.realized_pnl_micro -= y as i64;
    }
    let rem = loss_micro - y;
    if rem > 0 {
        let eff_usdc = margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro);
        let c_micro = if market.is_micro_slab_pre_grad() {
            eff_usdc.max(0) as u64
        } else {
            let is_maint = !is_voluntary;
            conservative_net_spot_collateral_micro(
                global,
                eff_usdc,
                margin.sol_lamports,
                margin.jitosol_lamports,
                is_maint,
            )
            .max(0) as u64
        };
        let x = rem.min(c_micro);
        if x > 0 {
            let x_i64 = i64::try_from(x).map_err(|_| MeridianError::MathOverflow)?;
            margin.usdc_balance_micro = margin
                .usdc_balance_micro
                .checked_sub(x_i64)
                .ok_or(MeridianError::MathOverflow)?;
            slab.set_micro_iso_pool_micro(slab.micro_iso_pool_micro().saturating_add(x));
        }
        let d = rem - x;
        if d > 0 {
            let next_u = slab
                .micro_iso_unbacked_micro()
                .checked_add(d)
                .ok_or(MeridianError::MathOverflow)?;
            if next_u > MICRO_UNBACKED_U48_MASK {
                return Err(MeridianError::MathOverflow);
            }
            slab.set_micro_iso_unbacked_micro(next_u);
            run_micro_slab_waterfall(market, slab, now_ts_s);
        }
    }
    Ok(())
}

/// Gate 5 `#7` (`H-P0-1`, `Amendment A1`): Micro-slab branch of `settle_perp_funding_lazy`,
/// dispatched strictly on `market.is_micro_slab()` (both pre- and post-graduation!).
/// Always uses maintenance weights (`is_voluntary = false`) for payer shortfall collection.
/// Conservation:
/// - Receiver (`owed < 0`): `esc += |owed|`, `net_funding_escrow += owed` -> `0`.
/// - Payer (`owed > 0`): `net_funding_escrow += owed`, `esc -= y`, `usdc -= x`, `U += D` -> `0`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn settle_perp_funding_lazy_micro(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut SlabHeader,
    margin: &mut MarginAccount,
    p_idx: usize,
    now_ts_s: i64,
) -> MeridianResult<()> {
    let (base_lots, last_cum_q64) = {
        let p = margin
            .perp_positions
            .get(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        (p.base_lots, p.last_cum_funding_q64.to_i128())
    };
    let cum_now = if base_lots >= 0 {
        market.cum_funding_long_q64.to_i128()
    } else {
        market.cum_funding_short_q64.to_i128()
    };
    if base_lots != 0 {
        let delta_cum = cum_now.saturating_sub(last_cum_q64);
        let funding_owed_micro = compute_perp_funding_owed_micro(base_lots, delta_cum);
        if funding_owed_micro != 0 {
            market.add_net_funding_escrow_micro(funding_owed_micro);
            if funding_owed_micro < 0 {
                let gain = funding_owed_micro.unsigned_abs();
                let gain_i64 = i64::try_from(gain).map_err(|_| MeridianError::MathOverflow)?;
                let p = margin
                    .perp_positions
                    .get_mut(p_idx)
                    .ok_or(MeridianError::InvalidLeverageParameters)?;
                p.realized_pnl_micro = p
                    .realized_pnl_micro
                    .checked_add(gain_i64)
                    .ok_or(MeridianError::MathOverflow)?;
                p.is_active = 1;
                margin.active_perp_mask |= 1u8 << p_idx;
                margin.set_contingent_perp_slot(p_idx, true);
            } else {
                apply_micro_loss_collection(
                    global,
                    market,
                    slab,
                    margin,
                    p_idx,
                    funding_owed_micro as u64,
                    false,
                    now_ts_s,
                )?;
            }
        }
    }
    let p = margin
        .perp_positions
        .get_mut(p_idx)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    p.last_cum_funding_q64 = AlignedI128::from_i128(cum_now);
    if p.base_lots != 0
        || p.realized_pnl_micro != 0
        || p.locked_bid_lots != 0
        || p.locked_ask_lots != 0
    {
        p.is_active = 1;
        margin.active_perp_mask |= 1u8 << p_idx;
        margin.set_contingent_perp_slot(p_idx, true);
    }
    Ok(())
}

/// Gate 5 `#7` (`H-P0-2`, `H-P1-7`, `Amendment A1`): Micro-slab exact-integer Perp position
/// transition helper. Dispatched strictly on `market.is_micro_slab()`, NEVER on a clearable slot bit!
/// Re-sets `account_flags |= 1 << p_idx` on EVERY call; invariant `realized_pnl_micro >= 0` ALWAYS.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn apply_perp_position_delta_micro(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut SlabHeader,
    margin: &mut MarginAccount,
    p_idx: usize,
    delta_b: i64,
    fill_notional_u64: u64,
    mark_price_q64: AlignedI128,
    is_voluntary: bool,
    now_ts_s: i64,
) -> MeridianResult<i64> {
    if delta_b == 0 {
        return Ok(0);
    }
    let fill_notional_i64 =
        i64::try_from(fill_notional_u64).map_err(|_| MeridianError::MathOverflow)?;
    let trade_quote_cf = if delta_b > 0 {
        fill_notional_i64
            .checked_neg()
            .ok_or(MeridianError::MathOverflow)?
    } else {
        fill_notional_i64
    };

    let (b0, q0) = {
        let p = margin
            .perp_positions
            .get(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        (p.base_lots, p.quote_entry_micro_usdc)
    };
    let b1 = b0.checked_add(delta_b).ok_or(MeridianError::MathOverflow)?;

    let (q1, realized_pnl) = if b0 == 0 || b0.signum() == delta_b.signum() {
        let next_q = q0
            .checked_add(trade_quote_cf)
            .ok_or(MeridianError::MathOverflow)?;
        (next_q, 0i64)
    } else {
        compute_perp_flip_or_reduce_q_rpnl(b0, q0, delta_b, fill_notional_u64, trade_quote_cf)?
    };

    {
        let p = margin
            .perp_positions
            .get_mut(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        p.base_lots = b1;
        p.quote_entry_micro_usdc = if b1 == 0 { 0 } else { q1 };
        p.cached_mark_price_q64 = mark_price_q64;
        p.entry_mark_q64 = if b1 == 0 {
            AlignedI128::from_i128(0)
        } else {
            mark_price_q64
        };
        p.last_cum_funding_q64 = if b1 >= 0 {
            market.cum_funding_long_q64
        } else {
            market.cum_funding_short_q64
        };
    }

    if realized_pnl > 0 {
        let p = margin
            .perp_positions
            .get_mut(p_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        p.realized_pnl_micro = p
            .realized_pnl_micro
            .checked_add(realized_pnl)
            .ok_or(MeridianError::MathOverflow)?;
    } else if realized_pnl < 0 {
        apply_micro_loss_collection(
            global,
            market,
            slab,
            margin,
            p_idx,
            realized_pnl.unsigned_abs(),
            is_voluntary,
            now_ts_s,
        )?;
    }

    let p = margin
        .perp_positions
        .get_mut(p_idx)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    if b1 == 0 && p.realized_pnl_micro == 0 && p.locked_bid_lots == 0 && p.locked_ask_lots == 0 {
        p.is_active = 0;
        margin.active_perp_mask &= !(1u8 << p_idx);
        margin.set_contingent_perp_slot(p_idx, false);
    } else {
        p.is_active = 1;
        margin.active_perp_mask |= 1u8 << p_idx;
        margin.set_contingent_perp_slot(p_idx, true);
    }
    Ok(0)
}

/// Update `PERP_SLOT_ANOMALY_PROFIT_BIT(p_idx)` and `realized_pnl_micro` after a non-contingent
/// `LinearPerp` realized PnL event (`Invention #4B`, `#73` §5.2).
#[inline(never)]
pub(crate) fn track_anomaly_realized_pnl(
    market: &MarketState,
    margin: &mut MarginAccount,
    p_idx: usize,
    was_armed: bool,
    prev_rpnl: i64,
    rpnl: i64,
    now_ts_s: i64,
) {
    if market.is_contingent_perp() || market.is_micro_slab() || rpnl == 0 {
        return;
    }
    if market.anomaly_cooldown_remaining_s(now_ts_s) > 0 {
        if !was_armed {
            if rpnl > 0 {
                if let Some(p) = margin.perp_positions.get_mut(p_idx) {
                    p.realized_pnl_micro = rpnl;
                }
                margin.set_perp_slot_anomaly_profit(p_idx, true);
            }
        } else {
            let next = prev_rpnl.saturating_add(rpnl).max(0);
            if let Some(p) = margin.perp_positions.get_mut(p_idx) {
                p.realized_pnl_micro = next;
            }
            if next == 0 {
                margin.set_perp_slot_anomaly_profit(p_idx, false);
            }
        }
    } else if was_armed {
        margin.set_perp_slot_anomaly_profit(p_idx, false);
        if let Some(p) = margin.perp_positions.get_mut(p_idx) {
            if p.is_active == 0 {
                p.realized_pnl_micro = 0;
            }
        }
    }
}

/// Shared Binary CLOB fee + zero-sum OI/skew rebate calculator (`Invention #3B`, `#73` §3.1).
/// Used identically by both the Binary maker cash-bid pre-check AND `settle_clob_pair_fill`:
/// - Atomic Merge (`is_atomic_merge`, OI-reducing): base fee `0 bps` (`base_rebate = 0`), toxic LVR surcharge preserved.
/// - Direct Transfer: `base_taker_fee_bps` + toxic surcharge.
/// - Atomic Mint (`is_atomic_mint`, OI-increasing): `base_taker_fee_bps + min(base/2, 5)` + toxic surcharge.
///
/// Returns `(total_fee_micro, maker_rebate_micro, protocol_fee_micro)` with exact sum conservation.
#[inline(never)]
pub fn compute_binary_clob_fees(
    market: &MarketState,
    fill_lots: u64,
    p_yes_bps: u64,
    is_atomic_mint: bool,
    is_atomic_merge: bool,
) -> (u64, u64, u64) {
    let mark_bps = ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
    let jump_bps = (p_yes_bps as u16).abs_diff(mark_bps);
    let toxic_surcharge_bps = if jump_bps > 100 {
        ((jump_bps as u64 * jump_bps as u64) / 2_000).min(45) as u16
    } else {
        0
    };
    let eff_base_bps: u64 = if is_atomic_merge {
        0
    } else if is_atomic_mint {
        (market.base_taker_fee_bps as u64)
            .saturating_add(((market.base_taker_fee_bps as u64) / 2).min(5))
    } else {
        market.base_taker_fee_bps as u64
    };
    #[inline(never)]
    fn compute_binary_fee_component(fill_lots: u64, p_yes_bps: u64, fee_bps: u64) -> u64 {
        crate::mul_div_u128_floor(
            fill_lots as u128,
            p_yes_bps.saturating_mul(fee_bps) as u128,
            100,
        )
        .min(i64::MAX as u128) as u64
    }

    let total_fee_bps = eff_base_bps.saturating_add(toxic_surcharge_bps as u64);
    let total_fee_micro = compute_binary_fee_component(fill_lots, p_yes_bps, total_fee_bps);
    let base_fee =
        compute_binary_fee_component(fill_lots, p_yes_bps, eff_base_bps).min(total_fee_micro);
    let reb_bps = if is_atomic_merge {
        0
    } else {
        crate::clearing::effective_market_maker_rebate_bps(market)
    };
    let base_rebate = compute_binary_fee_component(fill_lots, p_yes_bps, reb_bps).min(base_fee);
    let surcharge = total_fee_micro.saturating_sub(base_fee);
    let (toxic_reb, toxic_prot) = if surcharge > 0 {
        compute_toxic_surcharge_split(surcharge)
    } else {
        (0, 0)
    };
    let maker_rebate_micro = base_rebate.saturating_add(toxic_reb);
    let protocol_fee_micro = (base_fee - base_rebate).saturating_add(toxic_prot);
    (total_fee_micro, maker_rebate_micro, protocol_fee_micro)
}

/// Pure `#![no_std]` SipHash-2-4 cashback lottery roll (`0..10_000` bps, bit-identical host & SBF, `<80 CUs`).
/// Inputs: 64-byte deterministic RFC-8032 TEE Ed25519 VRF signature, `taker_prefix`, and `ord_idx`.
#[inline(never)]
pub fn compute_cashback_roll_bps(vrf_sig: &[u8; 64], taker_prefix: u64, ord_idx: u8) -> u16 {
    #[inline(always)]
    fn sipround(v0: &mut u64, v1: &mut u64, v2: &mut u64, v3: &mut u64) {
        *v0 = v0.wrapping_add(*v1);
        *v1 = v1.rotate_left(13);
        *v1 ^= *v0;
        *v0 = v0.rotate_left(32);
        *v2 = v2.wrapping_add(*v3);
        *v3 = v3.rotate_left(16);
        *v3 ^= *v2;
        *v0 = v0.wrapping_add(*v3);
        *v3 = v3.rotate_left(21);
        *v3 ^= *v0;
        *v2 = v2.wrapping_add(*v1);
        *v1 = v1.rotate_left(17);
        *v1 ^= *v2;
        *v2 = v2.rotate_left(32);
    }

    let k0 = u64::from_le_bytes([
        vrf_sig[0], vrf_sig[1], vrf_sig[2], vrf_sig[3], vrf_sig[4], vrf_sig[5], vrf_sig[6],
        vrf_sig[7],
    ]);
    let k1 = u64::from_le_bytes([
        vrf_sig[8],
        vrf_sig[9],
        vrf_sig[10],
        vrf_sig[11],
        vrf_sig[12],
        vrf_sig[13],
        vrf_sig[14],
        vrf_sig[15],
    ]);

    let mut v0 = 0x736f_6d65_7073_6575u64 ^ k0;
    let mut v1 = 0x646f_7261_6e64_6f6du64 ^ k1;
    let mut v2 = 0x6c79_6765_6e65_7261u64 ^ k0;
    let mut v3 = 0x7465_6462_7974_6573u64 ^ k1;

    // 7 full 8-byte words: vrf_sig[16..64] (6 words) + taker_prefix (1 word) + final word (57u64 << 56 | ord_idx)
    let mut blocks = [0u64; 8];
    if let Some(body) = vrf_sig.get(16..64) {
        let (chunks, _) = body.as_chunks::<8>();
        for (dst, &arr) in blocks.iter_mut().take(6).zip(chunks) {
            *dst = u64::from_le_bytes(arr);
        }
    }
    blocks[6] = taker_prefix;
    blocks[7] = (57u64 << 56) | (ord_idx as u64);

    for m in blocks {
        v3 ^= m;
        sipround(&mut v0, &mut v1, &mut v2, &mut v3);
        sipround(&mut v0, &mut v1, &mut v2, &mut v3);
        v0 ^= m;
    }

    v2 ^= 0xFF;
    sipround(&mut v0, &mut v1, &mut v2, &mut v3);
    sipround(&mut v0, &mut v1, &mut v2, &mut v3);
    sipround(&mut v0, &mut v1, &mut v2, &mut v3);
    sipround(&mut v0, &mut v1, &mut v2, &mut v3);

    let hash = v0 ^ v1 ^ v2 ^ v3;
    (hash % 10_000) as u16
}

/// Amortized `8 B` stack cursor for `!allow_rpi` static CLOB scanning (`Invention #3A`, `#73` §2.2).
#[derive(Copy, Clone, Debug, Default)]
struct StaticScanCursor {
    phys_tick: u16,
    slot_idx: u16,
    active: bool,
}

#[inline(never)]
fn find_next_eligible_static_slot(
    slab: &mut OrderbookSlab,
    taker_is_yes_bid: bool,
    allow_rpi: bool,
    cursor: &mut StaticScanCursor,
    rpi_skips_rem: &mut u16,
) -> Option<(i64, u16, u16)> {
    if allow_rpi {
        loop {
            let best_pt = if taker_is_yes_bid {
                best_ask_phys_tick(slab)
            } else {
                best_bid_phys_tick(slab)
            }?;
            let head = slab.ticks.get(best_pt as usize)?.head_slot;
            if head == SENTINEL_SLOT || (head as usize) >= SLAB_MAX_ORDERS {
                if taker_is_yes_bid {
                    slab.ask_bitmap.clear_tick(best_pt);
                } else {
                    slab.bid_bitmap.clear_tick(best_pt);
                }
                continue;
            }
            return Some((phys_tick_to_global_tick(slab, best_pt), best_pt, head));
        }
    }

    if !cursor.active {
        let best_pt = if taker_is_yes_bid {
            best_ask_phys_tick(slab)
        } else {
            best_bid_phys_tick(slab)
        }?;
        cursor.phys_tick = best_pt;
        cursor.slot_idx = slab.ticks.get(best_pt as usize)?.head_slot;
        cursor.active = true;
    }

    let mut tick_guard = 0usize;
    while tick_guard <= SLAB_MAX_ORDERS {
        tick_guard += 1;
        while cursor.slot_idx != SENTINEL_SLOT && (cursor.slot_idx as usize) < SLAB_MAX_ORDERS {
            let s_idx = cursor.slot_idx;
            let sl = slab.orders.get(s_idx as usize)?;
            if (sl.flags & ORDER_FLAG_ACTIVE) == 0 || (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0 {
                cursor.slot_idx = sl.next_slot;
                continue;
            }
            if (sl.flags & ORDER_FLAG_RPI) != 0 {
                if *rpi_skips_rem == 0 {
                    return None;
                }
                *rpi_skips_rem -= 1;
                cursor.slot_idx = sl.next_slot;
                continue;
            }
            return Some((
                phys_tick_to_global_tick(slab, cursor.phys_tick),
                cursor.phys_tick,
                s_idx,
            ));
        }

        if slab
            .ticks
            .get(cursor.phys_tick as usize)
            .is_some_and(|t| t.order_count == 0)
        {
            if taker_is_yes_bid {
                slab.ask_bitmap.clear_tick(cursor.phys_tick);
            } else {
                slab.bid_bitmap.clear_tick(cursor.phys_tick);
            }
        }
        let next_pt = if taker_is_yes_bid {
            next_ask_phys_tick(slab, cursor.phys_tick)
        } else {
            next_bid_phys_tick(slab, cursor.phys_tick)
        }?;
        cursor.phys_tick = next_pt;
        cursor.slot_idx = slab.ticks.get(next_pt as usize)?.head_slot;
    }
    None
}

/// Opcode `0x40`: `ExecuteHybridTrade` — Telescoping Single-Pass Hybrid CLOB + `pm-AMM` Atomic Router.
pub fn execute_hybrid_trade(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    args: &HybridTradeArgs,
) -> MeridianResult<HybridFillSummary> {
    execute_hybrid_trade_with_markets(
        global,
        now_ts_s,
        market,
        slab,
        taker_margin,
        maker_margins,
        &[],
        args,
    )
}

/// Opcode `0x40`: `ExecuteHybridTrade` with optional verified live `MarketState` references
/// for multi-market cross-margin SPAN evaluation (`[P0-4]`).
#[allow(clippy::too_many_arguments)]
pub fn execute_hybrid_trade_with_markets(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    extra_markets: &[&MarketState],
    args: &HybridTradeArgs,
) -> MeridianResult<HybridFillSummary> {
    let (summary, _, _) = execute_hybrid_trade_internal(
        global,
        now_ts_s,
        market,
        slab,
        taker_margin,
        maker_margins,
        extra_markets,
        args,
        0,
        false,
    )?;
    Ok(summary)
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn execute_hybrid_trade_internal(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    extra_markets: &[&MarketState],
    args: &HybridTradeArgs,
    prior_batch_debt_inc: u32,
    allow_rpi: bool,
) -> MeridianResult<(HybridFillSummary, i128, u64)> {
    let (summary, rpnl, close_fee, _, _) = execute_hybrid_trade_with_config(
        global,
        now_ts_s,
        market,
        slab,
        taker_margin,
        maker_margins,
        extra_markets,
        args,
        prior_batch_debt_inc,
        allow_rpi,
        PairLegExecConfig::default(),
    )?;
    Ok((summary, rpnl, close_fee))
}

#[inline(never)]
pub fn build_market_slice<'a, 'b>(
    primary: &'a MarketState,
    extra: &[&'a MarketState],
    buf: &'b mut [&'a MarketState; 17],
) -> &'b [&'a MarketState] {
    let Some((first, rest)) = buf.split_first_mut() else {
        return &[];
    };
    *first = primary;
    let mut n = 1usize;
    for (dst, &src) in rest.iter_mut().zip(extra.iter()) {
        *dst = src;
        n += 1;
    }
    buf.get(..n).unwrap_or(buf.as_slice())
}

#[inline(never)]
pub fn build_pair_market_slice<'a, 'b>(
    primary_a: &'a MarketState,
    primary_b: &'a MarketState,
    extra: &[&'a MarketState],
    buf: &'b mut [&'a MarketState; 17],
) -> &'b [&'a MarketState] {
    let Some((first, rem)) = buf.split_first_mut() else {
        return &[];
    };
    *first = primary_a;
    let Some((second, rest)) = rem.split_first_mut() else {
        return &[];
    };
    *second = primary_b;
    let mut n = 2usize;
    for (dst, &src) in rest.iter_mut().zip(extra.iter()) {
        *dst = src;
        n += 1;
    }
    buf.get(..n).unwrap_or(buf.as_slice())
}

struct HybridLoopState {
    remaining_lots: u64,
    amm_exhausted_tick: Option<u16>,
    static_cursor: StaticScanCursor,
    peg_cursor: PegScanCursor,
    peg_cache: Option<Option<(i64, u16)>>,
    rpi_skips_rem: u16,
}

struct AutoCancelCtx {
    head_idx: u16,
    is_pegged_quote: bool,
    allow_rpi: bool,
    live_perp_mark_micro: u64,
}

#[inline(never)]
fn auto_cancel_maker_slot(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    ctx: &AutoCancelCtx,
    state: &mut HybridLoopState,
) -> MeridianResult<u64> {
    let slot = slab
        .orders
        .get(ctx.head_idx as usize)
        .copied()
        .ok_or(MeridianError::OrderNotFound)?;
    if ctx.is_pegged_quote {
        if state.peg_cursor.head_slot == ctx.head_idx {
            state.peg_cursor.head_slot = slot.next_slot;
        }
        state.peg_cache = None;
    } else if !ctx.allow_rpi {
        state.static_cursor.slot_idx = slot.next_slot;
    }
    let (cancelled_qty, c_tick, c_flags) = cancel_order_slot(
        slab,
        ctx.head_idx,
        slot.client_order_id,
        slot.owner_margin_prefix,
    )?;
    release_maker_collateral_at_mark(
        market,
        margin,
        c_tick,
        c_flags,
        cancelled_qty,
        ctx.live_perp_mark_micro,
    )?;
    margin.open_order_count = margin.open_order_count.saturating_sub(1);
    Ok(cancelled_qty)
}

#[inline(never)]
fn auto_cancel_and_count(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    margin: &mut MarginAccount,
    ctx: &AutoCancelCtx,
    state: &mut HybridLoopState,
    counter: &mut u64,
) -> MeridianResult<()> {
    let cancelled_qty = auto_cancel_maker_slot(market, slab, margin, ctx, state)?;
    *counter = counter.saturating_add(cancelled_qty);
    Ok(())
}

struct HybridAmmStepCtx {
    taker_is_yes_bid: bool,
    taker_is_synthetic_no: bool,
    taker_limit_yes_bps: u16,
    clob_crosses: bool,
    best_clob_tick: i64,
    now_ts_s: i64,
    tau_rem_sec: i64,
    tau_taker_q64: i128,
    defer_taker_margin_checks: bool,
}

#[inline(never)]
fn try_execute_hybrid_amm_step(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    taker_margin: &mut MarginAccount,
    summary: &mut HybridFillSummary,
    state: &mut HybridLoopState,
    ctx: &HybridAmmStepCtx,
) -> MeridianResult<bool> {
    let amm_active = market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.amm_l_eff_q64.to_i128() >= ONE_Q64
        && market.amm_yes_reserve_q64.to_i128() >= ONE_Q64
        && market.amm_no_reserve_q64.to_i128() >= ONE_Q64;
    if !amm_active {
        return Ok(false);
    }
    let p_target_bps = if ctx.clob_crosses {
        let clob_t = ctx.best_clob_tick.clamp(1, 9_999) as u16;
        if ctx.taker_is_yes_bid {
            clob_t.min(ctx.taker_limit_yes_bps)
        } else {
            clob_t.max(ctx.taker_limit_yes_bps)
        }
    } else {
        ctx.taker_limit_yes_bps
    };
    if state.amm_exhausted_tick == Some(p_target_bps) {
        return Ok(false);
    }
    let x_curr = market.amm_yes_reserve_q64.to_i128();
    let y_curr = market.amm_no_reserve_q64.to_i128();
    let l_eff = market.amm_l_eff_q64.to_i128();
    let delta_q64 = market.or_z_offset_q64();
    let z_inv = div_q64_floor(y_curr - x_curr, l_eff).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let z_curr = shifted_score_z_q64(x_curr, y_curr, l_eff, delta_q64);
    let f_marg_bps = if market.or_asym_fee_enabled() {
        compute_asymmetric_fee_bps(
            market.amm_f_base_bps,
            market.or_rebal_fee_bps(),
            market.or_skew_slope_bps(),
            ctx.tau_rem_sec,
            z_inv,
            z_inv,
            ctx.taker_is_yes_bid,
        )
    } else {
        compute_dynamic_fee_bps(market.amm_f_base_bps.max(10), ctx.tau_rem_sec, 0)
    };
    let f_dyn_q64 = bps_to_q64(f_marg_bps);
    let p_target_q64 = bps_to_q64(p_target_bps);

    let (amm_better, z_target) = if ctx.taker_is_yes_bid {
        let p_amm_ask = amm_effective_ask_price_q64(z_curr, f_dyn_q64);
        let z_t = amm_target_score_for_clob_ask_q64(p_target_q64, f_dyn_q64, ctx.tau_taker_q64);
        (p_amm_ask < p_target_q64 && z_t > z_curr, z_t)
    } else {
        let p_amm_bid = amm_effective_bid_price_q64(z_curr, f_dyn_q64);
        let z_t = amm_target_score_for_clob_bid_q64(p_target_q64, f_dyn_q64, ctx.tau_taker_q64);
        (p_amm_bid > p_target_q64 && z_t < z_curr, z_t)
    };
    if amm_better {
        let cap_yes_q64 = segment_score_step_lots_q64(z_curr, z_target, l_eff);
        let cap_lots =
            (((cap_yes_q64 + ONE_Q64 - 1) >> 64).max(1) as u64).min(state.remaining_lots);
        if cap_lots > 0 {
            let filled = execute_amm_canonical(
                global,
                ctx.now_ts_s,
                market,
                slab_header,
                taker_margin,
                &AmmExecCtx {
                    canonical_is_buy: ctx.taker_is_yes_bid,
                    taker_is_synthetic_no: ctx.taker_is_synthetic_no,
                    target_lots: cap_lots,
                    p_limit_yes_bps: p_target_bps,
                    tau_rem_sec: ctx.tau_rem_sec,
                    defer_taker_margin_checks: ctx.defer_taker_margin_checks,
                },
                summary,
            )?;
            if filled > 0 {
                state.remaining_lots = state.remaining_lots.saturating_sub(filled);
                if state.remaining_lots > 0 && matches!(state.peg_cache, Some(Some(_))) {
                    state.peg_cache = None;
                    state.amm_exhausted_tick = Some(p_target_bps);
                    return Ok(true);
                }
            }
        }
    }
    state.amm_exhausted_tick = Some(p_target_bps);
    Ok(false)
}

#[derive(Copy, Clone, Default)]
struct PerpMakerPreState {
    opens_or_flips: bool,
    adverse: bool,
    pre_h_maint: i64,
    pre_usdc: i64,
}

enum PerpMakerPreOutcome {
    Proceed(PerpMakerPreState),
    AutoCancel,
    MissingMarket,
}

struct PerpMakerPreCtx {
    now_ts_s: i64,
    tick_sz: u64,
    maker_global_tick: i64,
    live_perp_mark_micro: u64,
    remaining_lots: u64,
    maker_qty_lots: u64,
    maker_flags: u8,
    taker_is_yes_bid: bool,
}

#[inline(never)]
fn check_perp_maker_pre_fill(
    global: &GlobalConfig,
    market: &MarketState,
    extra_markets: &[&MarketState],
    maker_margin: &MarginAccount,
    ctx: &PerpMakerPreCtx,
) -> PerpMakerPreOutcome {
    let cur_maker_lots = maker_margin
        .perp_positions
        .iter()
        .find(|p| p.is_active != 0 && p.market_id == market.market_id)
        .map_or(0, |p| p.base_lots);
    let cand_fill_i64 = (ctx
        .remaining_lots
        .min(ctx.maker_qty_lots)
        .min(i64::MAX as u64)) as i64;
    let maker_delta = if ctx.taker_is_yes_bid {
        -cand_fill_i64
    } else {
        cand_fill_i64
    };
    let next_maker_lots = cur_maker_lots.saturating_add(maker_delta);
    let opens_or_flips = next_maker_lots != 0
        && (cur_maker_lots == 0
            || next_maker_lots.signum() != cur_maker_lots.signum()
            || next_maker_lots.unsigned_abs() > cur_maker_lots.unsigned_abs());

    let mut m_buf = [market; 17];
    let m_chk = build_market_slice(market, extra_markets, &mut m_buf);
    let mark_micro = ctx.live_perp_mark_micro;
    let exec_px_micro = (ctx.maker_global_tick.max(1) as u64).saturating_mul(ctx.tick_sz);
    let maker_is_bid = (ctx.maker_flags & ORDER_FLAG_IS_BID) != 0;
    let adverse = if maker_is_bid {
        exec_px_micro > mark_micro
    } else {
        exec_px_micro < mark_micro
    };
    let out_of_band = !is_perp_price_within_band_at_mark(global, market, mark_micro, exec_px_micro);
    if (opens_or_flips || adverse) && verify_complete_active_markets(maker_margin, m_chk).is_err() {
        return PerpMakerPreOutcome::MissingMarket;
    }
    let (maker_h_pre, maker_eq_pre, _, _) = evaluate_margin_account_span_health_with_markets(
        global,
        maker_margin,
        m_chk,
        ctx.now_ts_s,
        true,
    );
    let pre_usdc = maker_margin.effective_usdc_for_spot_backing(maker_margin.usdc_balance_micro);
    let auto_cancel_pre = if opens_or_flips {
        out_of_band || maker_eq_pre <= 0
    } else {
        (out_of_band && adverse) || maker_eq_pre <= 0
    };
    if auto_cancel_pre {
        PerpMakerPreOutcome::AutoCancel
    } else {
        PerpMakerPreOutcome::Proceed(PerpMakerPreState {
            opens_or_flips,
            adverse,
            pre_h_maint: maker_h_pre,
            pre_usdc,
        })
    }
}

struct BinaryPreFillCtx {
    fill_lots: u64,
    exec_yes_bps: u16,
    maker_flags: u8,
    maker_price_bps: u16,
    taker_is_yes_bid: bool,
    taker_is_synthetic_no: bool,
    pre_taker_debt_total: u32,
    prior_and_cum_debt_inc: u32,
}

#[inline(never)]
fn check_binary_maker_cash_bid_pre_fill(
    global: &GlobalConfig,
    market: &MarketState,
    taker_margin: &MarginAccount,
    maker_margin: &MarginAccount,
    ctx: &BinaryPreFillCtx,
) -> bool {
    let maker_is_bid_flag = (ctx.maker_flags & ORDER_FLAG_IS_BID) != 0;
    let maker_is_syn_no = (ctx.maker_flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
    let is_binary_cash_bid =
        (maker_is_bid_flag && !maker_is_syn_no) || (!maker_is_bid_flag && maker_is_syn_no);
    if !is_binary_cash_bid {
        return false;
    }
    let p_yes_bps = ctx.exec_yes_bps as u64;
    let p_no_bps = 10_000u64.saturating_sub(p_yes_bps);
    let usdc_yes_u64 = ctx.fill_lots.saturating_mul(p_yes_bps).saturating_mul(100);
    let usdc_no_u64 = ctx.fill_lots.saturating_mul(p_no_bps).saturating_mul(100);
    let exec_leg_u64 = if maker_is_bid_flag {
        usdc_yes_u64
    } else {
        usdc_no_u64
    };
    let locked_u64 = if maker_is_bid_flag {
        ctx.fill_lots
            .saturating_mul(ctx.maker_price_bps as u64)
            .saturating_mul(100)
    } else {
        ctx.fill_lots
            .saturating_mul(10_000u64.saturating_sub(ctx.maker_price_bps as u64))
            .saturating_mul(100)
    };
    let is_atomic_mint = matches!(
        (
            ctx.taker_is_yes_bid,
            ctx.taker_is_synthetic_no,
            maker_is_syn_no
        ),
        (true, false, true) | (false, true, false)
    );
    let is_atomic_merge = matches!(
        (
            ctx.taker_is_yes_bid,
            ctx.taker_is_synthetic_no,
            maker_is_syn_no
        ),
        (true, true, false) | (false, false, true)
    );
    let (total_fee_micro, maker_rebate_micro, _) = compute_binary_clob_fees(
        market,
        ctx.fill_lots,
        p_yes_bps,
        is_atomic_mint,
        is_atomic_merge,
    );

    let maker_delta_i128 =
        (locked_u64 as i128) - (exec_leg_u64 as i128) + (maker_rebate_micro as i128);
    let proj_maker_usdc = ((maker_margin.usdc_balance_micro as i128) + maker_delta_i128)
        .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    let proj_maker_eff_usdc = maker_margin.effective_usdc_for_spot_backing(proj_maker_usdc);
    let proj_maker_locked = maker_margin
        .locked_order_usdc_micro
        .saturating_sub(locked_u64);

    let spot_backing_failed = proj_maker_eff_usdc < 0
        && conservative_net_spot_collateral_micro(
            global,
            proj_maker_eff_usdc,
            maker_margin.sol_lamports,
            maker_margin.jitosol_lamports,
            true,
        ) < 0;

    let pre_maker_debt = maker_margin.realized_borrowed_usdc_cents();
    let proj_maker_debt = maker_margin
        .realized_borrowed_usdc_cents_at_usdc_and_locked(proj_maker_usdc, proj_maker_locked);
    let proj_maker_debt_inc = proj_maker_debt.saturating_sub(pre_maker_debt);

    let taker_delta_i128: i128 = match (
        ctx.taker_is_yes_bid,
        ctx.taker_is_synthetic_no,
        maker_is_syn_no,
    ) {
        (true, false, true) => -((usdc_yes_u64 as i128) + (total_fee_micro as i128)),
        (false, true, false) => -((usdc_no_u64 as i128) + (total_fee_micro as i128)),
        (true, true, true) => (usdc_no_u64 as i128) - (total_fee_micro as i128),
        (false, false, false) => (usdc_yes_u64 as i128) - (total_fee_micro as i128),
        _ => 0,
    };
    let proj_taker_usdc = ((taker_margin.usdc_balance_micro as i128) + taker_delta_i128)
        .clamp(i64::MIN as i128, i64::MAX as i128) as i64;
    let proj_taker_debt = taker_margin.realized_borrowed_usdc_cents_at_usdc_and_locked(
        proj_taker_usdc,
        taker_margin.locked_order_usdc_micro,
    );
    let proj_taker_total_inc = proj_taker_debt.saturating_sub(ctx.pre_taker_debt_total);
    let proj_taker_this_fill_inc =
        proj_taker_debt.saturating_sub(taker_margin.realized_borrowed_usdc_cents());

    let proj_cum_inc = ctx
        .prior_and_cum_debt_inc
        .saturating_add(proj_taker_total_inc)
        .saturating_add(proj_maker_debt_inc);
    let this_fill_inc = proj_taker_this_fill_inc.saturating_add(proj_maker_debt_inc);
    let borrow_cap_hit = proj_maker_debt_inc > 0
        && (global.check_borrow_cap_delta(0, proj_cum_inc).is_err()
            || global.check_borrow_cap_delta(0, this_fill_inc).is_err());

    let micro_outcome_maker_underwater = market.is_micro_slab_pre_grad()
        && (proj_maker_debt_inc > 0 || proj_maker_usdc < 0 || proj_maker_eff_usdc < 0);

    spot_backing_failed || borrow_cap_hit || micro_outcome_maker_underwater
}

struct PerpMakerPostCtx {
    now_ts_s: i64,
    pre: PerpMakerPreState,
    maker_debt_inc: u32,
    projected_cum_inc: u32,
}

#[inline(never)]
fn check_perp_maker_post_fill(
    global: &GlobalConfig,
    market: &MarketState,
    extra_markets: &[&MarketState],
    maker_margin: &MarginAccount,
    ctx: &PerpMakerPostCtx,
) -> bool {
    let mut m_buf = [market; 17];
    let m_chk = build_market_slice(market, extra_markets, &mut m_buf);
    let (maker_h_maint, maker_eq_maint, _, _) = evaluate_margin_account_span_health_with_markets(
        global,
        maker_margin,
        m_chk,
        ctx.now_ts_s,
        true,
    );
    let maker_borrow_cap_hit = ctx.maker_debt_inc > 0
        && global
            .check_borrow_cap_delta(0, ctx.projected_cum_inc)
            .is_err();
    let maker_eff_usdc =
        maker_margin.effective_usdc_for_spot_backing(maker_margin.usdc_balance_micro);
    let maker_net_spot_maint = conservative_net_spot_collateral_micro(
        global,
        maker_eff_usdc,
        maker_margin.sol_lamports,
        maker_margin.jitosol_lamports,
        true,
    );
    let maker_spot_breached =
        maker_eff_usdc < 0 && maker_net_spot_maint < 0 && maker_eff_usdc < ctx.pre.pre_usdc;
    maker_borrow_cap_hit
        || maker_spot_breached
        || if ctx.pre.opens_or_flips {
            maker_h_maint < 10_000 || maker_eq_maint <= 0
        } else {
            maker_eq_maint <= 0
                || (ctx.pre.adverse
                    && maker_h_maint < 10_000
                    && maker_h_maint < ctx.pre.pre_h_maint)
        }
}

/// Configurable single-leg hybrid router helper (`F-P1-4`):
/// Returns `(summary, taker_cashback_rpnl, taker_cashback_close_fee, filled_notional_micro, taker_fees_paid_micro)`.
struct HybridPreCtx<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    args: &'a HybridTradeArgs,
    defer_taker_margin_checks: bool,
}

struct HybridTradePreState {
    pre_req_micro: i64,
    live_perp_mark_micro: u64,
    taker_is_yes_bid: bool,
    taker_is_synthetic_no: bool,
    taker_limit_yes_bps: u16,
    tau_rem_sec: i64,
    tau_taker_q64: i128,
    pre_taker_debt_total: u32,
    pre_taker_eff_usdc: i64,
}

#[inline(never)]
fn prepare_hybrid_trade_pre(
    market: &mut MarketState,
    taker_margin: &mut MarginAccount,
    ctx: &HybridPreCtx<'_>,
) -> MeridianResult<HybridTradePreState> {
    if (ctx.global.global_pause_flags & PAUSE_FLAG_CANCEL_ONLY) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market.market_status != MARKET_STATUS_ACTIVE
        && market.market_status != MARKET_STATUS_REDUCE_ONLY
    {
        return Err(MeridianError::MarketNotActive);
    }
    // `[RT-P0-8]` `FIRST_ORACLE_SYNCED`: Block trading on permissionless Pyth Binary/Simplex until first `0x02` print lands!
    if market.is_micro_pyth_unsynced() {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    // `[P1-4]`: Block trading on half-initialized permissionless Simplex clusters!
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
            // `[P1-2]`: Unconditionally require Anchor in `extra_markets` on micro Simplex child legs!
            let anchor = ctx
                .extra_markets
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
    require_contingent_event_active(market, ctx.extra_markets, ctx.now_ts_s)?;
    // `[G3.8d-AUDIT-P0-1]`: Unconditionally require linked Binary event market on `PROB_WEIGHTED` Perps!
    require_prob_weighted_event_present(market, ctx.extra_markets)?;
    if ctx.args.max_lots == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if ctx.args.max_lots > crate::oracle::MAX_ORDER_LOTS {
        return Err(MeridianError::MathOverflow);
    }

    maybe_roll_vwap_and_oi_window(market, ctx.now_ts_s);

    // 1. Cranklessly sync dynamic `pm-AMM` reserve bleeding up to `now_ts_s`
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.amm_l_eff_q64.to_i128() > 0
        && market.expiry_ts_s > 0
    {
        sync_market_amm_decay(market, ctx.now_ts_s);
    }

    let (pre_req_micro, live_perp_mark_micro) = {
        let mut m_buf = [&*market; 17];
        let m_pre = build_market_slice(market, ctx.extra_markets, &mut m_buf);
        verify_complete_active_markets_with_anomaly(taker_margin, m_pre, true)?;
        clear_expired_anomaly_profit_slots(taker_margin, m_pre, ctx.now_ts_s);
        // Gate 5 `#7` (`H-P1-2`): Reject micro-bound accounts touching ANY other market!
        if let Some(bound_id) = taker_margin.bound_pre_grad_micro_market_id(m_pre) {
            if bound_id != market.market_id {
                return Err(MeridianError::UnauthorizedCaller);
            }
        }
        let r = if ctx.defer_taker_margin_checks {
            0
        } else {
            let (_, _, req, _) = evaluate_margin_account_span_health_with_markets(
                ctx.global,
                taker_margin,
                m_pre,
                ctx.now_ts_s,
                false,
            );
            req
        };
        let live_mark: u64 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            0
        } else {
            let g_spot = ctx
                .global
                .group_spot_price_q64
                .get((market.risk_group_id as usize).min(2))
                .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
            resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, m_pre).max(1)
                as u64
        };
        (r, live_mark)
    };

    let side_is_buy = ctx.args.side != 0;
    let is_no = ctx.args.is_no != 0;
    let (taker_is_yes_bid, taker_is_synthetic_no, taker_limit_yes_bps) =
        canonicalize_order_side_and_price(
            market.instrument_kind,
            side_is_buy,
            is_no,
            ctx.args.limit_price_bps,
        )?;

    // Ensure taker has an allocated position slot in this market (enforcing micro entry gate!)
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let _ = taker_margin.find_or_alloc_outcome_slot(market)?;
    } else {
        let mut m_buf = [&*market; 17];
        let m_alloc = build_market_slice(market, ctx.extra_markets, &mut m_buf);
        let p_idx = taker_margin.find_or_alloc_perp_slot_for(market, m_alloc)?;
        if market.is_contingent_perp() || market.is_micro_slab() {
            taker_margin.set_contingent_perp_slot(p_idx, true);
        }
    }

    let tau_rem_sec = if market.expiry_ts_s > 0 {
        (market.expiry_ts_s - ctx.now_ts_s).max(60)
    } else {
        86_400
    };
    let tau_taker_q64 = bps_to_q64(market.base_taker_fee_bps);
    let pre_taker_debt_total = taker_margin.realized_borrowed_usdc_cents();
    let pre_taker_eff_usdc =
        taker_margin.effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro);

    Ok(HybridTradePreState {
        pre_req_micro,
        live_perp_mark_micro,
        taker_is_yes_bid,
        taker_is_synthetic_no,
        taker_limit_yes_bps,
        tau_rem_sec,
        tau_taker_q64,
        pre_taker_debt_total,
        pre_taker_eff_usdc,
    })
}

struct HybridTradePostCtx<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    args: &'a HybridTradeArgs,
    allow_rpi: bool,
    taker_is_yes_bid: bool,
    taker_limit_yes_bps: u16,
    remaining_lots: u64,
    pre_req_micro: i64,
    live_perp_mark_micro: u64,
    pre_taker_debt_total: u32,
    pre_taker_eff_usdc: i64,
    prior_batch_debt_inc: u32,
    cum_maker_debt_inc: u32,
    defer_taker_margin_checks: bool,
}

#[inline(never)]
fn finalize_hybrid_trade_post(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    summary: &mut HybridFillSummary,
    ctx: &HybridTradePostCtx<'_>,
) -> MeridianResult<()> {
    let tif_mode = ctx.args.tif & 0x0F;
    // Enforce Fill-Or-Kill if requested
    if tif_mode == TIF_FILL_OR_KILL && summary.total_filled_lots < ctx.args.max_lots {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }

    // If Good-Til-Cancelled (`TIF_GOOD_TIL_CANCELLED`) and remainder > 0, rest remainder on slab
    // (`#73` §2.2 GTC-vs-RPI Remainder Guard: in `!allow_rpi` mode, cancel unfillable remainder
    // cleanly if resting it would cross ANY opposing quote incl. RPI!)
    if tif_mode == TIF_GOOD_TIL_CANCELLED
        && ctx.remaining_lots > 0
        && (ctx.global.global_pause_flags & PAUSE_FLAG_NEW_ORDERS) == 0
        && market.market_status == MARKET_STATUS_ACTIVE
    {
        let would_cross_any = if !ctx.allow_rpi {
            let limit_global = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                ctx.taker_limit_yes_bps as i64
            } else {
                slab.header.base_global_tick + (ctx.taker_limit_yes_bps as i64)
            };
            let opp_static_cross = if ctx.taker_is_yes_bid {
                best_ask_phys_tick(slab)
                    .is_some_and(|pt| limit_global >= phys_tick_to_global_tick(slab, pt))
            } else {
                best_bid_phys_tick(slab)
                    .is_some_and(|pt| limit_global <= phys_tick_to_global_tick(slab, pt))
            };
            let opp_peg_cross = best_pegged_quote_at_mark(
                market,
                slab,
                !ctx.taker_is_yes_bid,
                ctx.live_perp_mark_micro,
            )
            .is_some_and(|(gt, _)| {
                if ctx.taker_is_yes_bid {
                    limit_global >= gt
                } else {
                    limit_global <= gt
                }
            });
            opp_static_cross || opp_peg_cross
        } else {
            false
        };
        if !would_cross_any {
            let _ = crate::slab::place_maker_order_with_markets(
                ctx.global,
                ctx.now_ts_s,
                market,
                slab,
                taker_margin,
                ctx.extra_markets,
                &PlaceMakerArgs {
                    side: ctx.args.side,
                    is_no: ctx.args.is_no,
                    price_bps: ctx.args.limit_price_bps,
                    qty_lots: ctx.remaining_lots,
                    client_id: slab.header.order_seq_no.wrapping_add(1),
                    flags: 0,
                    peg_or_ttl: 0,
                },
            )?;
            summary.resting_posted_lots = ctx.remaining_lots;
        }
    }

    taker_margin.sync_active_masks();

    // Enforce post-trade SPAN initial margin health (allowing strictly risk-reducing closes)
    // and cumulative protocol-wide realized negative-USDC borrow cap (`[G3-P0-4]`).
    // When `cfg.defer_taker_margin_checks == true` (`0x46`), deferred to Pass 3 joint check (`F-P1-4`).
    if !ctx.defer_taker_margin_checks
        && (summary.total_filled_lots > 0 || summary.resting_posted_lots > 0)
    {
        let final_taker_inc = taker_margin
            .realized_borrowed_usdc_cents()
            .saturating_sub(ctx.pre_taker_debt_total);
        let final_cum_inc = ctx
            .prior_batch_debt_inc
            .saturating_add(ctx.cum_maker_debt_inc)
            .saturating_add(final_taker_inc);
        if final_cum_inc > 0 {
            ctx.global.check_borrow_cap_delta(0, final_cum_inc)?;
        }
        let mut m_buf = [&*market; 17];
        let m_post = build_market_slice(market, ctx.extra_markets, &mut m_buf);
        let taker_eff_usdc =
            taker_margin.effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro);
        // `[RT-P0-1]`: Permissionless isolated outcomes (Types 2/3/6) enforce strict cash-only USDC!
        if market.is_micro_outcome_pre_grad()
            && (summary.usdc_delta_taker_micro < 0 || summary.resting_posted_lots > 0)
            && (taker_margin.usdc_balance_micro < 0 || taker_eff_usdc < 0 || final_taker_inc > 0)
        {
            return Err(MeridianError::InsufficientMargin);
        }
        let net_spot_coll_micro = conservative_net_spot_collateral_micro(
            ctx.global,
            taker_eff_usdc,
            taker_margin.sol_lamports,
            taker_margin.jitosol_lamports,
            false,
        );
        if taker_eff_usdc < 0 && taker_eff_usdc < ctx.pre_taker_eff_usdc && net_spot_coll_micro < 0
        {
            return Err(MeridianError::InsufficientMargin);
        }
        let (post_h, post_eq, post_req, _) = evaluate_margin_account_span_health_with_markets(
            ctx.global,
            taker_margin,
            m_post,
            ctx.now_ts_s,
            false,
        );
        if post_h < 10_000
            && !(post_req < ctx.pre_req_micro
                && post_eq > 0
                && (taker_eff_usdc >= 0
                    || taker_eff_usdc >= ctx.pre_taker_eff_usdc
                    || net_spot_coll_micro >= 0))
        {
            return Err(MeridianError::InsufficientMargin);
        }
    }

    Ok(())
}

/// When `cfg.defer_taker_margin_checks == true`, ONLY taker per-fill spot-backing, taker borrow-cap,
/// and end-of-leg taker SPAN/spot/borrow checks are deferred to `0x46` Pass 3 (ZERO maker checks deferred!).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn execute_hybrid_trade_with_config(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    extra_markets: &[&MarketState],
    args: &HybridTradeArgs,
    prior_batch_debt_inc: u32,
    allow_rpi: bool,
    cfg: PairLegExecConfig,
) -> MeridianResult<(HybridFillSummary, i128, u64, u128, u64)> {
    let pre = prepare_hybrid_trade_pre(
        market,
        taker_margin,
        &HybridPreCtx {
            global,
            now_ts_s,
            extra_markets,
            args,
            defer_taker_margin_checks: cfg.defer_taker_margin_checks,
        },
    )?;

    let taker_prefix = taker_margin.margin_key_prefix();
    let mut summary = HybridFillSummary::default();
    let mut taker_cashback_rpnl: i128 = 0;
    let mut taker_cashback_close_fee: u64 = 0;
    let mut filled_notional_micro: u128 = 0;
    let mut taker_fees_paid_micro: u64 = 0;
    let tif_mode = args.tif & 0x0F;
    let mut cum_maker_debt_inc: u32 = 0;

    // Main Single-Pass Telescoping Loop (Static CLOB + `0-CU` Intrusive `OraclePegged` + `pm-AMM`)
    let mut loop_state = HybridLoopState {
        remaining_lots: args.max_lots,
        amm_exhausted_tick: None,
        static_cursor: StaticScanCursor::default(),
        peg_cursor: PegScanCursor::default(),
        peg_cache: None,
        rpi_skips_rem: cfg.max_rpi_skips,
    };
    let mut clob_fills_done: u16 = 0;
    while loop_state.remaining_lots > 0 {
        // Discover next eligible opposing STATIC CLOB slot (RPI-aware amortized cursor walk!)
        let static_cand: Option<(i64, u16, u16, bool)> = find_next_eligible_static_slot(
            slab,
            pre.taker_is_yes_bid,
            allow_rpi,
            &mut loop_state.static_cursor,
            &mut loop_state.rpi_skips_rem,
        )
        .map(|(gt, pt, slot)| (gt, pt, slot, false));

        // Discover true best eligible opposing HumidiFi-style `OraclePegged` quote (`Kill-Shot #3`, `Invention #3A`, `[G3.8c-P1-6]`):
        // Cache across static-fill iterations AND advance `peg_cursor` monotonically so leading pegged RPI
        // nodes are NEVER re-walked or re-charged against `rpi_skips_rem`!
        let peg_raw = match loop_state.peg_cache {
            Some(cached) => cached,
            None => {
                let res = best_pegged_quote_filtered_cursor_at_mark(
                    market,
                    slab,
                    !pre.taker_is_yes_bid,
                    allow_rpi,
                    &mut loop_state.peg_cursor,
                    &mut loop_state.rpi_skips_rem,
                    pre.live_perp_mark_micro,
                );
                loop_state.peg_cache = Some(res);
                res
            }
        };
        let peg_cand: Option<(i64, u16, u16, bool)> =
            peg_raw.map(|(gt, slot)| (gt, gt.clamp(1, 9_999) as u16, slot, true));

        // Select better price between static CLOB and intrusive OraclePegged head (static wins ties)
        let best_quote: Option<(i64, u16, u16, bool)> = match (static_cand, peg_cand) {
            (Some(s), Some(p)) => {
                let peg_better = if pre.taker_is_yes_bid {
                    p.0 < s.0
                } else {
                    p.0 > s.0
                };
                if peg_better {
                    Some(p)
                } else {
                    Some(s)
                }
            }
            (Some(s), None) => Some(s),
            (None, Some(p)) => Some(p),
            (None, None) => None,
        };

        let clob_crosses = match best_quote {
            Some((global_t, _, _, _)) => {
                let cmp_t = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                    global_t
                } else {
                    global_t - slab.header.base_global_tick
                };
                if pre.taker_is_yes_bid {
                    cmp_t <= (pre.taker_limit_yes_bps as i64)
                } else {
                    cmp_t >= (pre.taker_limit_yes_bps as i64)
                }
            }
            None => false,
        };

        // STEP A: Check if `pm-AMM` has better marginal price than the next eligible crossing CLOB/Pegged tick
        if try_execute_hybrid_amm_step(
            global,
            market,
            &mut slab.header,
            taker_margin,
            &mut summary,
            &mut loop_state,
            &HybridAmmStepCtx {
                taker_is_yes_bid: pre.taker_is_yes_bid,
                taker_is_synthetic_no: pre.taker_is_synthetic_no,
                taker_limit_yes_bps: pre.taker_limit_yes_bps,
                clob_crosses,
                best_clob_tick: best_quote.map_or(pre.taker_limit_yes_bps as i64, |q| q.0),
                now_ts_s,
                tau_rem_sec: pre.tau_rem_sec,
                tau_taker_q64: pre.tau_taker_q64,
                defer_taker_margin_checks: cfg.defer_taker_margin_checks,
            },
        )? {
            continue;
        }

        // STEP B: If no CLOB / OraclePegged orders cross the taker's limit price, we are done matching
        if !clob_crosses || loop_state.remaining_lots == 0 || clob_fills_done >= cfg.max_clob_fills
        {
            break;
        }

        let Some((maker_global_tick, exec_yes_bps, head_idx, is_pegged_quote)) = best_quote else {
            break;
        };
        let maker_slot_copy = slab
            .orders
            .get(head_idx as usize)
            .copied()
            .ok_or(MeridianError::OrderNotFound)?;
        let cursor_next_after_unlink = maker_slot_copy.next_slot;
        let cancel_ctx = AutoCancelCtx {
            head_idx,
            is_pegged_quote,
            allow_rpi,
            live_perp_mark_micro: pre.live_perp_mark_micro,
        };

        // 1. Self-Trade Prevention (`STP::CancelResting` in-place on `taker_margin`)
        if maker_slot_copy.owner_margin_prefix == taker_prefix {
            auto_cancel_and_count(
                market,
                slab,
                taker_margin,
                &cancel_ctx,
                &mut loop_state,
                &mut summary.stp_cancelled_lots,
            )?;
            continue;
        }

        // 2. Resolve distinct Maker `MarginAccount` from `maker_margins` slice
        let maker_margin = match resolve_maker_in_slice(
            maker_margins,
            maker_slot_copy.owner_margin_prefix,
            market.market_id,
        ) {
            Some(m) => m,
            None => {
                if tif_mode == TIF_PARTIAL_ON_MISSING_MAKER {
                    break;
                }
                return Err(MeridianError::MissingMakerMarginAccount);
            }
        };

        // 2b. `LinearPerp` Maker Active-Market Completeness (`[R3-P1-3]`), Price-Band Collar
        // (`[R3-P0-1]` Layer a), Bankrupt Maker Guard (`[P0-3]`), and Post-Fill Solvency Guard (`[R3-P0-1]` Layer c)!
        let is_perp_mkt = market.instrument_kind != INSTRUMENT_BINARY_OUTCOME;
        let perp_pre_state = if is_perp_mkt {
            let tick_sz = slab
                .header
                .tick_size_micro_usdc
                .max(market.tick_size_micro_usdc)
                .max(1) as u64;
            match check_perp_maker_pre_fill(
                global,
                market,
                extra_markets,
                maker_margin,
                &PerpMakerPreCtx {
                    now_ts_s,
                    tick_sz,
                    maker_global_tick,
                    live_perp_mark_micro: pre.live_perp_mark_micro,
                    remaining_lots: loop_state.remaining_lots,
                    maker_qty_lots: maker_slot_copy.qty_lots,
                    maker_flags: maker_slot_copy.flags,
                    taker_is_yes_bid: pre.taker_is_yes_bid,
                },
            ) {
                PerpMakerPreOutcome::Proceed(st) => st,
                PerpMakerPreOutcome::MissingMarket => {
                    if tif_mode == TIF_PARTIAL_ON_MISSING_MAKER {
                        break;
                    }
                    return Err(MeridianError::MissingMarketState);
                }
                PerpMakerPreOutcome::AutoCancel => {
                    auto_cancel_and_count(
                        market,
                        slab,
                        maker_margin,
                        &cancel_ctx,
                        &mut loop_state,
                        &mut summary.maker_auto_cancelled_lots,
                    )?;
                    continue;
                }
            }
        } else {
            PerpMakerPreState::default()
        };

        // 3. Execute atomic fill between `taker_margin` and `maker_margin` at maker's effective tick!
        let fill_lots = loop_state.remaining_lots.min(maker_slot_copy.qty_lots);

        // `[G3.5-P1-4]` + `Invention #3B`: Pre-check ANY Binary maker cash-bid using shared `compute_binary_clob_fees`!
        if !is_perp_mkt
            && check_binary_maker_cash_bid_pre_fill(
                global,
                market,
                taker_margin,
                maker_margin,
                &BinaryPreFillCtx {
                    fill_lots,
                    exec_yes_bps,
                    maker_flags: maker_slot_copy.flags,
                    maker_price_bps: maker_slot_copy.price_bps,
                    taker_is_yes_bid: pre.taker_is_yes_bid,
                    taker_is_synthetic_no: pre.taker_is_synthetic_no,
                    pre_taker_debt_total: pre.pre_taker_debt_total,
                    prior_and_cum_debt_inc: prior_batch_debt_inc.saturating_add(cum_maker_debt_inc),
                },
            )
        {
            auto_cancel_and_count(
                market,
                slab,
                maker_margin,
                &cancel_ctx,
                &mut loop_state,
                &mut summary.maker_auto_cancelled_lots,
            )?;
            continue;
        }

        let pre_maker_debt_cents_loop = maker_margin.realized_borrowed_usdc_cents();
        let opt_perp_snap = if is_perp_mkt {
            Some(PerpPairFillSnapshot::capture(
                market,
                &slab.header,
                taker_margin,
                maker_margin,
                &summary,
            ))
        } else {
            None
        };
        let (fill_taker_rpnl, fill_taker_close_fee, fill_notional, fill_taker_fee) =
            settle_clob_pair_fill(
                global,
                now_ts_s,
                market,
                &mut slab.header,
                extra_markets,
                taker_margin,
                maker_margin,
                pre.taker_is_yes_bid,
                pre.taker_is_synthetic_no,
                &maker_slot_copy,
                exec_yes_bps,
                maker_global_tick,
                pre.live_perp_mark_micro,
                fill_lots,
                cfg.defer_taker_margin_checks,
                &mut summary,
            )?;

        // `[R3-P0-1]` Layer (c) + `[G3-P0-4]`: Post-Fill Maker Maintenance Solvency & Cumulative Borrow-Cap Guard!
        let maker_debt_inc = maker_margin
            .realized_borrowed_usdc_cents()
            .saturating_sub(pre_maker_debt_cents_loop);
        let taker_debt_total_inc = if cfg.defer_taker_margin_checks {
            0
        } else {
            taker_margin
                .realized_borrowed_usdc_cents()
                .saturating_sub(pre.pre_taker_debt_total)
        };
        let projected_cum_inc = prior_batch_debt_inc
            .saturating_add(cum_maker_debt_inc)
            .saturating_add(maker_debt_inc)
            .saturating_add(taker_debt_total_inc);
        if let Some(perp_snap) = opt_perp_snap {
            if check_perp_maker_post_fill(
                global,
                market,
                extra_markets,
                maker_margin,
                &PerpMakerPostCtx {
                    now_ts_s,
                    pre: perp_pre_state,
                    maker_debt_inc,
                    projected_cum_inc,
                },
            ) {
                perp_snap.restore(
                    market,
                    &mut slab.header,
                    taker_margin,
                    maker_margin,
                    &mut summary,
                );
                auto_cancel_and_count(
                    market,
                    slab,
                    maker_margin,
                    &cancel_ctx,
                    &mut loop_state,
                    &mut summary.maker_auto_cancelled_lots,
                )?;
                continue;
            }
        }
        if projected_cum_inc > 0 {
            global.check_borrow_cap_delta(0, projected_cum_inc)?;
        }
        cum_maker_debt_inc = cum_maker_debt_inc.saturating_add(maker_debt_inc);
        taker_cashback_rpnl = taker_cashback_rpnl.saturating_add(fill_taker_rpnl as i128);
        if fill_taker_rpnl < 0 {
            taker_cashback_close_fee =
                taker_cashback_close_fee.saturating_add(fill_taker_close_fee);
        }
        filled_notional_micro = filled_notional_micro.saturating_add(fill_notional);
        taker_fees_paid_micro = taker_fees_paid_micro.saturating_add(fill_taker_fee);
        clob_fills_done = clob_fills_done.saturating_add(1);

        loop_state.remaining_lots -= fill_lots;
        summary.clob_filled_lots += fill_lots;
        summary.total_filled_lots += fill_lots;

        // 4. Update or unlink resting Maker `OrderSlot`
        if fill_lots >= maker_slot_copy.qty_lots {
            if is_pegged_quote {
                if loop_state.peg_cursor.head_slot == head_idx {
                    loop_state.peg_cursor.head_slot = cursor_next_after_unlink;
                }
                loop_state.peg_cache = None;
            } else if !allow_rpi {
                loop_state.static_cursor.slot_idx = cursor_next_after_unlink;
            }
            let _ = cancel_order_slot(
                slab,
                head_idx,
                maker_slot_copy.client_order_id,
                maker_slot_copy.owner_margin_prefix,
            )?;
            maker_margin.open_order_count = maker_margin.open_order_count.saturating_sub(1);
        } else {
            if let Some(slot) = slab.orders.get_mut(head_idx as usize) {
                slot.qty_lots -= fill_lots;
            }
            let maker_is_bid = (maker_slot_copy.flags & ORDER_FLAG_IS_BID) != 0;
            if (maker_slot_copy.flags & ORDER_FLAG_ORACLE_PEGGED) != 0
                && (maker_slot_copy.flags & ORDER_FLAG_RPI) == 0
            {
                slab.header.sub_oracle_peg_lots(maker_is_bid, fill_lots);
            }
            if maker_is_bid {
                slab.header.total_bid_lots = slab.header.total_bid_lots.saturating_sub(fill_lots);
            } else {
                slab.header.total_ask_lots = slab.header.total_ask_lots.saturating_sub(fill_lots);
            }
        }
    }

    finalize_hybrid_trade_post(
        market,
        slab,
        taker_margin,
        &mut summary,
        &HybridTradePostCtx {
            global,
            now_ts_s,
            extra_markets,
            args,
            allow_rpi,
            taker_is_yes_bid: pre.taker_is_yes_bid,
            taker_limit_yes_bps: pre.taker_limit_yes_bps,
            remaining_lots: loop_state.remaining_lots,
            pre_req_micro: pre.pre_req_micro,
            live_perp_mark_micro: pre.live_perp_mark_micro,
            pre_taker_debt_total: pre.pre_taker_debt_total,
            pre_taker_eff_usdc: pre.pre_taker_eff_usdc,
            prior_batch_debt_inc,
            cum_maker_debt_inc,
            defer_taker_margin_checks: cfg.defer_taker_margin_checks,
        },
    )?;

    Ok((
        summary,
        taker_cashback_rpnl,
        taker_cashback_close_fee,
        filled_notional_micro,
        taker_fees_paid_micro,
    ))
}

struct BinaryClobFillCtx {
    fill_lots: u64,
    fq: i64,
    taker_slot_idx: usize,
    maker_slot_idx: usize,
    taker_is_yes_bid: bool,
    taker_is_synthetic_no: bool,
    maker_is_synthetic_no: bool,
    usdc_yes_leg: i64,
    usdc_no_leg: i64,
    total_fee_i64: i64,
    maker_rebate_i64: i64,
    maker_locked_yes_u64: u64,
    maker_locked_no_u64: u64,
    pre_maker_debt_cents: u32,
    defer_taker_margin_checks: bool,
    strict_cash_only: bool,
}

#[inline(never)]
fn settle_binary_clob_legs(
    global: &GlobalConfig,
    market: &mut MarketState,
    taker_margin: &mut MarginAccount,
    maker_margin: &mut MarginAccount,
    summary: &mut HybridFillSummary,
    ctx: &BinaryClobFillCtx,
) -> MeridianResult<()> {
    let fq = ctx.fq;
    let taker_is_buy_leg = ctx.taker_is_yes_bid ^ ctx.taker_is_synthetic_no;
    let maker_is_buy_leg = ctx.taker_is_yes_bid == ctx.maker_is_synthetic_no;
    let taker_leg_usdc = if ctx.taker_is_synthetic_no {
        ctx.usdc_no_leg
    } else {
        ctx.usdc_yes_leg
    };
    let maker_leg_usdc = if ctx.maker_is_synthetic_no {
        ctx.usdc_no_leg
    } else {
        ctx.usdc_yes_leg
    };

    if !taker_is_buy_leg {
        let t_pos = taker_margin
            .outcome_positions
            .get(ctx.taker_slot_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        let avail = if ctx.taker_is_synthetic_no {
            t_pos.no_lots
        } else {
            t_pos.yes_lots
        };
        if avail < fq {
            return Err(MeridianError::InsufficientMargin);
        }
    }

    let taker_usdc_delta = if taker_is_buy_leg {
        -(taker_leg_usdc
            .checked_add(ctx.total_fee_i64)
            .ok_or(MeridianError::MathOverflow)?)
    } else {
        taker_leg_usdc
            .checked_sub(ctx.total_fee_i64)
            .ok_or(MeridianError::MathOverflow)?
    };

    let maker_locked_u64 = if ctx.maker_is_synthetic_no {
        ctx.maker_locked_no_u64
    } else {
        ctx.maker_locked_yes_u64
    };
    let maker_delta = if maker_is_buy_leg {
        let maker_locked_i64 =
            i64::try_from(maker_locked_u64).map_err(|_| MeridianError::MathOverflow)?;
        let md = maker_locked_i64
            .checked_sub(maker_leg_usdc)
            .and_then(|d| d.checked_add(ctx.maker_rebate_i64))
            .ok_or(MeridianError::MathOverflow)?;
        let next_maker_usdc = maker_margin
            .usdc_balance_micro
            .checked_add(md)
            .ok_or(MeridianError::MathOverflow)?;
        let next_maker_eff_usdc = maker_margin.effective_usdc_for_spot_backing(next_maker_usdc);
        if ctx.strict_cash_only
            && check_binary_cash_only_bounds(
                maker_margin,
                next_maker_usdc,
                maker_margin
                    .locked_order_usdc_micro
                    .saturating_sub(maker_locked_u64),
                ctx.pre_maker_debt_cents,
            )
        {
            return Err(MeridianError::InsufficientMargin);
        }
        if next_maker_eff_usdc < 0
            && conservative_net_spot_collateral_micro(
                global,
                next_maker_eff_usdc,
                maker_margin.sol_lamports,
                maker_margin.jitosol_lamports,
                true,
            ) < 0
        {
            return Err(MeridianError::InsufficientMargin);
        }
        md
    } else {
        maker_leg_usdc
            .checked_add(ctx.maker_rebate_i64)
            .ok_or(MeridianError::MathOverflow)?
    };

    apply_usdc_delta_for_market(
        global,
        taker_margin,
        taker_usdc_delta,
        ctx.defer_taker_margin_checks,
        ctx.strict_cash_only,
    )?;

    {
        let t_pos = taker_margin
            .outcome_positions
            .get_mut(ctx.taker_slot_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        let t_lot_ref = if ctx.taker_is_synthetic_no {
            &mut t_pos.no_lots
        } else {
            &mut t_pos.yes_lots
        };
        if taker_is_buy_leg {
            *t_lot_ref = t_lot_ref
                .checked_add(fq)
                .ok_or(MeridianError::MathOverflow)?;
        } else {
            *t_lot_ref -= fq;
        }
    }

    if maker_is_buy_leg {
        maker_margin.locked_order_usdc_micro = maker_margin
            .locked_order_usdc_micro
            .saturating_sub(maker_locked_u64);
        market.resting_bid_collateral_micro = market
            .resting_bid_collateral_micro
            .saturating_sub(maker_locked_u64);
        let m_pos = maker_margin
            .outcome_positions
            .get_mut(ctx.maker_slot_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        let m_lot_ref = if ctx.maker_is_synthetic_no {
            &mut m_pos.no_lots
        } else {
            &mut m_pos.yes_lots
        };
        *m_lot_ref = m_lot_ref
            .checked_add(fq)
            .ok_or(MeridianError::MathOverflow)?;
    } else if let Some(m_pos) = maker_margin.outcome_positions.get_mut(ctx.maker_slot_idx) {
        m_pos.locked_order_lots = m_pos.locked_order_lots.saturating_sub(ctx.fill_lots);
    }
    maker_margin.usdc_balance_micro = maker_margin
        .usdc_balance_micro
        .checked_add(maker_delta)
        .ok_or(MeridianError::MathOverflow)?;

    let minted_delta = update_binary_minted_and_oi(
        market,
        ctx.fill_lots,
        fq,
        taker_is_buy_leg && maker_is_buy_leg,
        !taker_is_buy_leg && !maker_is_buy_leg,
    );
    summary.vault_minted_delta_lots = summary.vault_minted_delta_lots.saturating_add(minted_delta);

    summary.usdc_delta_taker_micro = summary
        .usdc_delta_taker_micro
        .saturating_add(taker_usdc_delta);
    let signed_t_fq = if taker_is_buy_leg { fq } else { -fq };
    if ctx.taker_is_synthetic_no {
        summary.no_delta_taker_lots = summary.no_delta_taker_lots.saturating_add(signed_t_fq);
    } else {
        summary.yes_delta_taker_lots = summary.yes_delta_taker_lots.saturating_add(signed_t_fq);
    }
    Ok(())
}

#[inline(never)]
fn check_binary_cash_only_bounds(
    margin: &MarginAccount,
    next_usdc: i64,
    next_locked: u64,
    pre_debt_cents: u32,
) -> bool {
    let next_eff = margin.effective_usdc_for_spot_backing(next_usdc);
    let next_debt = margin.realized_borrowed_usdc_cents_at_usdc_and_locked(next_usdc, next_locked);
    next_usdc < 0 || next_eff < 0 || next_debt > pre_debt_cents
}

#[inline(never)]
fn update_binary_minted_and_oi(
    market: &mut MarketState,
    fill_lots: u64,
    fq: i64,
    is_mint: bool,
    is_merge: bool,
) -> i64 {
    if is_mint {
        market.vault_minted_pairs_lots = market.vault_minted_pairs_lots.saturating_add(fill_lots);
        market.open_interest_lots = market.open_interest_lots.saturating_add(fill_lots);
        fq
    } else if is_merge {
        market.vault_minted_pairs_lots = market.vault_minted_pairs_lots.saturating_sub(fill_lots);
        market.open_interest_lots = market.open_interest_lots.saturating_sub(fill_lots);
        -fq
    } else {
        0
    }
}

#[inline(never)]
fn set_outcome_cached_marks_and_sync(
    a: &mut MarginAccount,
    a_idx: usize,
    b: &mut MarginAccount,
    b_idx: usize,
    p_yes_bps: u16,
) {
    if let Some(ap) = a.outcome_positions.get_mut(a_idx) {
        ap.cached_mark_prob_bps = p_yes_bps;
    }
    if let Some(bp) = b.outcome_positions.get_mut(b_idx) {
        bp.cached_mark_prob_bps = p_yes_bps;
    }
    a.sync_active_masks();
    b.sync_active_masks();
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn finalize_binary_pair_fees_and_summary(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    summary: &mut HybridFillSummary,
    protocol_fee_micro: u64,
    maker_rebate_micro: u64,
    fill_lots: u64,
    p_yes_bps: u64,
    update_vwap: bool,
) {
    credit_binary_protocol_fee_with_micro_split(market, slab_header, protocol_fee_micro);
    summary.protocol_fee_micro_usdc = summary
        .protocol_fee_micro_usdc
        .saturating_add(protocol_fee_micro);
    summary.maker_rebate_micro_usdc = summary
        .maker_rebate_micro_usdc
        .saturating_add(maker_rebate_micro);
    if update_vwap {
        update_vwap_300s(market, fill_lots, p_yes_bps, true);
    }
}

#[inline(never)]
fn compute_binary_legs_usdc(
    fill_lots: u64,
    p_yes_bps: u64,
) -> MeridianResult<(i64, i64, u64, u64)> {
    let p_no_bps = 10_000u64
        .checked_sub(p_yes_bps)
        .ok_or(MeridianError::InvalidTickRange)?;
    let usdc_yes_u64 = fill_lots
        .checked_mul(p_yes_bps)
        .and_then(|v| v.checked_mul(100))
        .ok_or(MeridianError::MathOverflow)?;
    let usdc_no_u64 = fill_lots
        .checked_mul(p_no_bps)
        .and_then(|v| v.checked_mul(100))
        .ok_or(MeridianError::MathOverflow)?;
    let usdc_yes_leg = i64::try_from(usdc_yes_u64).map_err(|_| MeridianError::MathOverflow)?;
    let usdc_no_leg = i64::try_from(usdc_no_u64).map_err(|_| MeridianError::MathOverflow)?;
    Ok((usdc_yes_leg, usdc_no_leg, usdc_yes_u64, usdc_no_u64))
}

#[inline(never)]
pub(crate) fn update_vwap_300s(
    market: &mut MarketState,
    fill_lots: u64,
    unit_val: u64,
    is_binary: bool,
) {
    market.vwap_num_300s = market
        .vwap_num_300s
        .saturating_add(fill_lots.saturating_mul(unit_val));
    market.vwap_den_300s = market.vwap_den_300s.saturating_add(fill_lots);
    let raw = market.vwap_num_300s / market.vwap_den_300s.max(1);
    market.vwap_price_300s_bps = if is_binary {
        raw.clamp(1, 9_999) as u32
    } else {
        raw.min(u32::MAX as u64) as u32
    };
}

#[inline(never)]
fn compute_perp_next_oi_and_fee_bps(
    market: &MarketState,
    b_a0: i64,
    b_b0: i64,
    signed_lots: i64,
) -> MeridianResult<(u64, u64)> {
    let b_a1 = b_a0
        .checked_add(signed_lots)
        .ok_or(MeridianError::MathOverflow)?;
    let b_b1 = b_b0
        .checked_sub(signed_lots)
        .ok_or(MeridianError::MathOverflow)?;
    let longs_before = (b_a0.max(0) as u64).saturating_add(b_b0.max(0) as u64);
    let longs_after = (b_a1.max(0) as u64).saturating_add(b_b1.max(0) as u64);
    let prev_oi_lots = market.open_interest_lots;
    let next_oi_lots = if longs_after >= longs_before {
        prev_oi_lots.saturating_add(longs_after - longs_before)
    } else {
        prev_oi_lots.saturating_sub(longs_before - longs_after)
    };
    let eff_fee_bps: u64 = if next_oi_lots < prev_oi_lots {
        0
    } else if next_oi_lots == prev_oi_lots {
        market.base_taker_fee_bps as u64
    } else {
        let base = market.base_taker_fee_bps as u64;
        base.saturating_add((base / 2).min(5))
    };
    Ok((next_oi_lots, eff_fee_bps))
}

#[inline(never)]
fn alloc_and_settle_perp_pair_funding(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    party_a: &mut MarginAccount,
    party_b: &mut MarginAccount,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
) -> MeridianResult<(usize, usize)> {
    let is_micro = market.is_micro_slab();
    let (a_idx, b_idx) = {
        let mut m_buf = [&*market; 17];
        let m_alloc = build_market_slice(market, extra_markets, &mut m_buf);
        let ai = party_a.find_or_alloc_perp_slot_for(market, m_alloc)?;
        let bi = party_b.find_or_alloc_perp_slot_for(market, m_alloc)?;
        (ai, bi)
    };
    if is_micro {
        settle_perp_funding_lazy_micro(global, market, slab_header, party_a, a_idx, now_ts_s)?;
        settle_perp_funding_lazy_micro(global, market, slab_header, party_b, b_idx, now_ts_s)?;
    } else {
        settle_perp_funding_lazy(market, party_a, a_idx);
        settle_perp_funding_lazy(market, party_b, b_idx);
    }
    Ok((a_idx, b_idx))
}

struct PerpPairDeltaCtx {
    a_idx: usize,
    b_idx: usize,
    signed_lots: i64,
    trade_notional_micro: u64,
    live_mark_q64: AlignedI128,
    now_ts_s: i64,
    is_micro: bool,
    is_contingent: bool,
}

#[inline(never)]
fn apply_perp_pair_deltas_and_anomaly(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    party_a: &mut MarginAccount,
    party_b: &mut MarginAccount,
    ctx: &PerpPairDeltaCtx,
) -> MeridianResult<(i64, i64)> {
    let a_was_armed = party_a.is_perp_slot_anomaly_profit(ctx.a_idx);
    let a_prev_rpnl = party_a
        .perp_positions
        .get(ctx.a_idx)
        .map_or(0, |p| p.realized_pnl_micro);
    let b_was_armed = party_b.is_perp_slot_anomaly_profit(ctx.b_idx);
    let b_prev_rpnl = party_b
        .perp_positions
        .get(ctx.b_idx)
        .map_or(0, |p| p.realized_pnl_micro);
    let (a_rpnl, b_rpnl) = if ctx.is_micro {
        let ar = apply_perp_position_delta_micro(
            global,
            market,
            slab_header,
            party_a,
            ctx.a_idx,
            ctx.signed_lots,
            ctx.trade_notional_micro,
            ctx.live_mark_q64,
            true,
            ctx.now_ts_s,
        )?;
        let br = apply_perp_position_delta_micro(
            global,
            market,
            slab_header,
            party_b,
            ctx.b_idx,
            -ctx.signed_lots,
            ctx.trade_notional_micro,
            ctx.live_mark_q64,
            true,
            ctx.now_ts_s,
        )?;
        (ar, br)
    } else {
        let ar = apply_perp_position_delta_with_contingent(
            party_a,
            ctx.a_idx,
            ctx.signed_lots,
            ctx.trade_notional_micro,
            ctx.live_mark_q64,
            market.cum_funding_long_q64,
            market.cum_funding_short_q64,
            ctx.is_contingent,
        )?;
        let br = apply_perp_position_delta_with_contingent(
            party_b,
            ctx.b_idx,
            -ctx.signed_lots,
            ctx.trade_notional_micro,
            ctx.live_mark_q64,
            market.cum_funding_long_q64,
            market.cum_funding_short_q64,
            ctx.is_contingent,
        )?;
        (ar, br)
    };
    track_anomaly_realized_pnl(
        market,
        party_a,
        ctx.a_idx,
        a_was_armed,
        a_prev_rpnl,
        a_rpnl,
        ctx.now_ts_s,
    );
    track_anomaly_realized_pnl(
        market,
        party_b,
        ctx.b_idx,
        b_was_armed,
        b_prev_rpnl,
        b_rpnl,
        ctx.now_ts_s,
    );
    Ok((a_rpnl, b_rpnl))
}

#[inline(never)]
fn distribute_perp_protocol_fees(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    raw_protocol_fee_micro: u64,
    is_contingent: bool,
    is_micro: bool,
    now_ts_s: i64,
) {
    let cashback_slice = if !is_contingent && !is_micro {
        raw_protocol_fee_micro / 4
    } else {
        0
    };
    let creator_slice = if is_micro
        && !market.is_micro_slab_wind_down()
        && (slab_header.micro_isolation_flags() & MICRO_FLAG_BOND_SLASHED) == 0
    {
        crate::mul_div_u128_floor(
            raw_protocol_fee_micro as u128,
            MICRO_CREATOR_FEE_SHARE_BPS as u128,
            10_000,
        ) as u64
    } else {
        0
    };
    let net_protocol_fee_micro = raw_protocol_fee_micro - cashback_slice - creator_slice;
    market.add_cashback_pool_micro_usdc(cashback_slice);
    market.add_protocol_fee_micro_usdc(net_protocol_fee_micro);
    if is_micro {
        slab_header.set_micro_creator_fee_accrued_micro(
            slab_header
                .micro_creator_fee_accrued_micro()
                .saturating_add(creator_slice),
        );
        let grad_fee_credit = if market.is_micro_slab_pre_grad() {
            let last_ckpt_ts = slab_header.micro_grad_last_ckpt_ts_s() as i64;
            let bounded_elapsed = now_ts_s
                .saturating_sub(last_ckpt_ts)
                .clamp(0, crate::state::MICRO_GRAD_CKPT_MAX_DT_S);
            let window_cap = crate::stage2_clearing::compute_capped_hourly_fee_credit_micro(
                u64::MAX,
                bounded_elapsed,
                crate::state::MICRO_GRAD_MIN_REAL_FEES_MICRO,
            );
            let already_credited =
                (slab_header.micro_grad_ckpt_fee_cents() as u64).saturating_mul(10_000);
            let rem_cap = window_cap.saturating_sub(already_credited);
            let credit = net_protocol_fee_micro.min(rem_cap);
            if credit > 0 {
                let add_cents = credit.saturating_add(9_999) / 10_000;
                let next_cents = (slab_header.micro_grad_ckpt_fee_cents() as u64)
                    .saturating_add(add_cents)
                    .min(u16::MAX as u64) as u16;
                slab_header.set_micro_grad_ckpt_fee_cents(next_cents);
            }
            credit
        } else {
            net_protocol_fee_micro
        };
        slab_header.set_micro_cum_real_fees_micro(
            slab_header
                .micro_cum_real_fees_micro()
                .saturating_add(grad_fee_credit),
        );
    }
}

#[inline(never)]
fn compute_perp_close_fee_slice(
    fee_micro: u64,
    rpnl: i64,
    prev_base: i64,
    signed_delta: i64,
    fill_lots: u64,
    eligible: bool,
) -> u64 {
    if !eligible || rpnl >= 0 || prev_base == 0 || prev_base.signum() == signed_delta.signum() {
        return 0;
    }
    let close_qty = prev_base.unsigned_abs().min(fill_lots);
    if close_qty == 0 {
        return 0;
    }
    crate::mul_div_u128_floor(fee_micro as u128, close_qty as u128, fill_lots as u128) as u64
}

#[inline(never)]
fn compute_perp_exec_price_and_notional(
    market: &MarketState,
    slab_header: &SlabHeader,
    global_tick: i64,
    fill_lots: u64,
) -> MeridianResult<(u64, u64)> {
    let tick_sz = slab_header
        .tick_size_micro_usdc
        .max(market.tick_size_micro_usdc)
        .max(1) as u64;
    let exec_price_micro = (global_tick.max(1) as u64)
        .checked_mul(tick_sz)
        .ok_or(MeridianError::MathOverflow)?
        .max(1);
    let trade_notional_micro = fill_lots
        .checked_mul(exec_price_micro)
        .ok_or(MeridianError::MathOverflow)?;
    let _ = i64::try_from(trade_notional_micro).map_err(|_| MeridianError::MathOverflow)?;
    Ok((exec_price_micro, trade_notional_micro))
}

#[inline(never)]
fn check_perp_oi_increase_allowed(
    market: &MarketState,
    slab_header: &SlabHeader,
    next_oi_lots: u64,
    mark_micro: u64,
) -> MeridianResult<()> {
    if next_oi_lots > market.open_interest_lots {
        if market.market_status == MARKET_STATUS_REDUCE_ONLY || market.is_micro_slab_wind_down() {
            return Err(MeridianError::MarketNotActive);
        }
        if !check_perp_oi_cap(market, Some(slab_header), next_oi_lots, mark_micro) {
            return Err(MeridianError::OiCapExceeded);
        }
    }
    Ok(())
}

#[inline(never)]
fn compute_perp_total_fee_micro(trade_notional_micro: u64, eff_fee_bps: u64) -> u64 {
    crate::mul_div_u128_floor(trade_notional_micro as u128, eff_fee_bps as u128, 10_000)
        .min(i64::MAX as u128) as u64
}

#[inline(never)]
fn finalize_perp_pair_oi_and_multipliers(
    market: &mut MarketState,
    party_a: &mut MarginAccount,
    a_idx: usize,
    party_b: &mut MarginAccount,
    b_idx: usize,
    next_oi_lots: u64,
    mark_micro: u64,
) {
    market.open_interest_lots = next_oi_lots;
    if let Some(ap) = party_a.perp_positions.get_mut(a_idx) {
        recompute_perp_slot_convex_multipliers(
            ap,
            market.d_eff_micro_usdc,
            mark_micro,
            next_oi_lots,
        );
    }
    if let Some(bp) = party_b.perp_positions.get_mut(b_idx) {
        recompute_perp_slot_convex_multipliers(
            bp,
            market.d_eff_micro_usdc,
            mark_micro,
            next_oi_lots,
        );
    }
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn finalize_perp_pair_fees_and_vwap(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    summary: &mut HybridFillSummary,
    raw_protocol_fee_micro: u64,
    maker_rebate_micro: u64,
    fill_lots: u64,
    exec_price_micro: u64,
    is_contingent: bool,
    is_micro: bool,
    update_vwap: bool,
    now_ts_s: i64,
) {
    distribute_perp_protocol_fees(
        market,
        slab_header,
        raw_protocol_fee_micro,
        is_contingent,
        is_micro,
        now_ts_s,
    );
    if update_vwap {
        let exec_cents = (exec_price_micro / 10_000).max(1);
        update_vwap_300s(market, fill_lots, exec_cents, false);
    }
    summary.protocol_fee_micro_usdc = summary
        .protocol_fee_micro_usdc
        .saturating_add(raw_protocol_fee_micro);
    summary.maker_rebate_micro_usdc = summary
        .maker_rebate_micro_usdc
        .saturating_add(maker_rebate_micro);
}

/// Settle a single matched CLOB order fill across all 4 binary match cases (`Direct YES`, `Direct NO`,
/// `Atomic Mint`, `Atomic Merge`) or `LinearPerp` at the Maker's actual resting tick price while
/// paying real Maker rebates and preserving exact micro-USDC conservation.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn settle_clob_pair_fill(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    extra_markets: &[&MarketState],
    taker_margin: &mut MarginAccount,
    maker_margin: &mut MarginAccount,
    taker_is_yes_bid: bool,
    taker_is_synthetic_no: bool,
    maker_slot: &OrderSlot,
    phys_tick: u16,
    maker_global_tick: i64,
    live_perp_mark_micro: u64,
    fill_lots: u64,
    defer_taker_margin_checks: bool,
    summary: &mut HybridFillSummary,
) -> MeridianResult<(i64, u64, u128, u64)> {
    if fill_lots == 0 || fill_lots > crate::oracle::MAX_ORDER_LOTS {
        return Err(MeridianError::MathOverflow);
    }
    let pre_taker_debt_cents = taker_margin.realized_borrowed_usdc_cents();
    let pre_maker_debt_cents = maker_margin.realized_borrowed_usdc_cents();
    let maker_is_synthetic_no = (maker_slot.flags & ORDER_FLAG_SYNTHETIC_NO) != 0;
    let mut ret_taker_rpnl = 0i64;
    let mut ret_taker_close_fee = 0u64;
    let mut ret_notional_micro = 0u128;
    let ret_taker_fee_micro: u64;

    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let strict_cash_only = market.is_micro_outcome_pre_grad();
        let p_yes_bps = phys_tick as u64;
        let (usdc_yes_leg, usdc_no_leg, usdc_yes_u64, usdc_no_u64) =
            compute_binary_legs_usdc(fill_lots, p_yes_bps)?;
        debug_assert_eq!(usdc_yes_u64 + usdc_no_u64, fill_lots * 1_000_000);

        let taker_slot_idx = taker_margin.find_or_alloc_outcome_slot(market)?;
        let maker_slot_idx = maker_margin.find_or_alloc_outcome_slot(market)?;
        let fq = i64::try_from(fill_lots).map_err(|_| MeridianError::MathOverflow)?;

        let is_atomic_mint = matches!(
            (
                taker_is_yes_bid,
                taker_is_synthetic_no,
                maker_is_synthetic_no
            ),
            (true, false, true) | (false, true, false)
        );
        let is_atomic_merge = matches!(
            (
                taker_is_yes_bid,
                taker_is_synthetic_no,
                maker_is_synthetic_no
            ),
            (true, true, false) | (false, false, true)
        );
        let (total_fee_micro, maker_rebate_micro, protocol_fee_micro) = compute_binary_clob_fees(
            market,
            fill_lots,
            p_yes_bps,
            is_atomic_mint,
            is_atomic_merge,
        );
        let total_fee_i64 =
            i64::try_from(total_fee_micro).map_err(|_| MeridianError::MathOverflow)?;
        let maker_rebate_i64 =
            i64::try_from(maker_rebate_micro).map_err(|_| MeridianError::MathOverflow)?;

        let maker_locked_yes_u64 = fill_lots
            .checked_mul(maker_slot.price_bps as u64)
            .and_then(|v| v.checked_mul(100))
            .ok_or(MeridianError::MathOverflow)?;
        let maker_locked_no_u64 = fill_lots
            .checked_mul(10_000u64.saturating_sub(maker_slot.price_bps as u64))
            .and_then(|v| v.checked_mul(100))
            .ok_or(MeridianError::MathOverflow)?;
        settle_binary_clob_legs(
            global,
            market,
            taker_margin,
            maker_margin,
            summary,
            &BinaryClobFillCtx {
                fill_lots,
                fq,
                taker_slot_idx,
                maker_slot_idx,
                taker_is_yes_bid,
                taker_is_synthetic_no,
                maker_is_synthetic_no,
                usdc_yes_leg,
                usdc_no_leg,
                total_fee_i64,
                maker_rebate_i64,
                maker_locked_yes_u64,
                maker_locked_no_u64,
                pre_maker_debt_cents,
                defer_taker_margin_checks,
                strict_cash_only,
            },
        )?;

        finalize_binary_pair_fees_and_summary(
            market,
            slab_header,
            summary,
            protocol_fee_micro,
            maker_rebate_micro,
            fill_lots,
            p_yes_bps,
            true,
        );
        set_outcome_cached_marks_and_sync(
            taker_margin,
            taker_slot_idx,
            maker_margin,
            maker_slot_idx,
            phys_tick,
        );
        ret_taker_fee_micro = total_fee_micro;
    } else {
        // LinearPerp Match Settlement at Maker's actual resting tick price (`[P0-02]`, `[P0-1]`)
        let is_micro = market.is_micro_slab();
        let is_micro_pre_grad = market.is_micro_slab_pre_grad();
        let (taker_p_idx, maker_p_idx) = alloc_and_settle_perp_pair_funding(
            global,
            market,
            slab_header,
            taker_margin,
            maker_margin,
            extra_markets,
            now_ts_s,
        )?;

        let (exec_price_micro, trade_notional_micro) = compute_perp_exec_price_and_notional(
            market,
            slab_header,
            maker_global_tick,
            fill_lots,
        )?;
        ret_notional_micro = trade_notional_micro as u128;

        let fill_i64 = i64::try_from(fill_lots).map_err(|_| MeridianError::MathOverflow)?;
        let signed_lots = if taker_is_yes_bid {
            fill_i64
        } else {
            -fill_i64
        };

        let b_t0 = taker_margin
            .perp_positions
            .get(taker_p_idx)
            .map_or(0, |p| p.base_lots);
        let b_m0 = maker_margin
            .perp_positions
            .get(maker_p_idx)
            .map_or(0, |p| p.base_lots);
        let (next_oi_lots, taker_fee_bps) =
            compute_perp_next_oi_and_fee_bps(market, b_t0, b_m0, signed_lots)?;

        let mark_micro = if live_perp_mark_micro > 0 {
            live_perp_mark_micro
        } else {
            (market.mark_price_q64.to_i128() >> 64).max(1) as u64
        };
        let live_mark_q64 = AlignedI128::from_i128((mark_micro as i128) << 64);
        check_perp_oi_increase_allowed(market, slab_header, next_oi_lots, mark_micro)?;

        let prev_oi_lots = market.open_interest_lots;
        let total_fee_micro = compute_perp_total_fee_micro(trade_notional_micro, taker_fee_bps);
        let reb_bps: u64 = if next_oi_lots < prev_oi_lots {
            0
        } else {
            crate::clearing::effective_market_maker_rebate_bps(market)
        };
        let maker_rebate_micro =
            compute_perp_total_fee_micro(trade_notional_micro, reb_bps).min(total_fee_micro);
        let raw_protocol_fee_micro = total_fee_micro - maker_rebate_micro;
        let total_fee_i64 =
            i64::try_from(total_fee_micro).map_err(|_| MeridianError::MathOverflow)?;
        let maker_rebate_i64 =
            i64::try_from(maker_rebate_micro).map_err(|_| MeridianError::MathOverflow)?;
        ret_taker_fee_micro = total_fee_micro;

        if is_micro_pre_grad && taker_margin.usdc_balance_micro < total_fee_i64 {
            return Err(MeridianError::InsufficientMargin);
        }

        if let Some(mp) = maker_margin.perp_positions.get_mut(maker_p_idx) {
            if (maker_slot.flags & ORDER_FLAG_IS_BID) != 0 {
                mp.locked_bid_lots = mp.locked_bid_lots.saturating_sub(fill_lots);
            } else {
                mp.locked_ask_lots = mp.locked_ask_lots.saturating_sub(fill_lots);
            }
        }

        let is_contingent = market.is_contingent_perp();
        let pre_taker_eff_pair =
            taker_margin.effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro);
        let (taker_realized_pnl, _) = apply_perp_pair_deltas_and_anomaly(
            global,
            market,
            slab_header,
            taker_margin,
            maker_margin,
            &PerpPairDeltaCtx {
                a_idx: taker_p_idx,
                b_idx: maker_p_idx,
                signed_lots,
                trade_notional_micro,
                live_mark_q64,
                now_ts_s,
                is_micro,
                is_contingent,
            },
        )?;

        if is_micro_pre_grad && taker_margin.usdc_balance_micro < total_fee_i64 {
            return Err(MeridianError::InsufficientMargin);
        }
        taker_margin.usdc_balance_micro = taker_margin
            .usdc_balance_micro
            .checked_sub(total_fee_i64)
            .ok_or(MeridianError::MathOverflow)?;
        if !defer_taker_margin_checks {
            let post_taker_eff_pair =
                taker_margin.effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro);
            if post_taker_eff_pair < 0 && post_taker_eff_pair < pre_taker_eff_pair {
                if conservative_net_spot_collateral_micro(
                    global,
                    post_taker_eff_pair,
                    taker_margin.sol_lamports,
                    taker_margin.jitosol_lamports,
                    false,
                ) < 0
                {
                    return Err(MeridianError::InsufficientMargin);
                }
                global.check_borrow_cap_delta(
                    pre_taker_debt_cents,
                    taker_margin.realized_borrowed_usdc_cents(),
                )?;
            }
        }
        maker_margin.usdc_balance_micro = maker_margin
            .usdc_balance_micro
            .checked_add(maker_rebate_i64)
            .ok_or(MeridianError::MathOverflow)?;
        summary.usdc_delta_taker_micro = summary
            .usdc_delta_taker_micro
            .saturating_add(taker_realized_pnl)
            .saturating_sub(total_fee_i64);

        ret_taker_rpnl = taker_realized_pnl;
        ret_taker_close_fee = compute_perp_close_fee_slice(
            total_fee_micro,
            taker_realized_pnl,
            b_t0,
            signed_lots,
            fill_lots,
            !is_contingent && !is_micro,
        );

        finalize_perp_pair_oi_and_multipliers(
            market,
            taker_margin,
            taker_p_idx,
            maker_margin,
            maker_p_idx,
            next_oi_lots,
            mark_micro,
        );
        finalize_perp_pair_fees_and_vwap(
            market,
            slab_header,
            summary,
            raw_protocol_fee_micro,
            maker_rebate_micro,
            fill_lots,
            exec_price_micro,
            is_contingent,
            is_micro,
            true,
            now_ts_s,
        );

        summary.perp_delta_taker_lots = summary.perp_delta_taker_lots.saturating_add(signed_lots);
    }

    // `[G3-P0-4]`: Enforce realized negative-USDC borrow cap against 80% unencumbered protocol float!
    // When `defer_taker_margin_checks == true`, ONLY `taker_inc` is deferred (`maker_inc` is STILL checked immediately!).
    let taker_inc = if defer_taker_margin_checks {
        0
    } else {
        taker_margin
            .realized_borrowed_usdc_cents()
            .saturating_sub(pre_taker_debt_cents)
    };
    let maker_inc = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        maker_margin
            .realized_borrowed_usdc_cents()
            .saturating_sub(pre_maker_debt_cents)
    } else {
        0
    };
    let combined_inc = taker_inc
        .checked_add(maker_inc)
        .ok_or(MeridianError::MathOverflow)?;
    if combined_inc > 0 {
        global.check_borrow_cap_delta(0, combined_inc)?;
    }

    Ok((
        ret_taker_rpnl,
        ret_taker_close_fee,
        ret_notional_micro,
        ret_taker_fee_micro,
    ))
}

/// Exact post-rounding Mint-and-Swap solver (`Buy YES` or `Buy NO`) ensuring
/// `delivered <= target_lots` AND `total_cost_micro <= delivered * limit_bps * 100` (`[P0-06]`).
struct AmmSolveCtx {
    or_enabled: bool,
    x0_q64: i128,
    y0_q64: i128,
    l_q64: i128,
    delta_q64: i128,
    f_pre: i128,
    f_base_bps: u16,
    asym_enabled: bool,
    rebal_fee_bps: u16,
    skew_slope_bps: u16,
    tau_rem_sec: i64,
}

#[derive(Clone, Copy)]
struct AmmStepSolution {
    minted_or_merged_lots: u64,
    user_lots: u64,
    x1_q64: i128,
    y1_q64: i128,
    fee_micro: u64,
    usdc_micro: u64,
}

/// Shared exact `O(1)` post-rounding solver for BOTH Mint-and-Swap (`is_mint_and_swap = true`)
/// and Swap-and-Merge (`is_mint_and_swap = false`), covering `YES` (`is_yes_leg = true`) and `NO`.
#[inline(never)]
fn solve_exact_amm_step(
    ctx: &AmmSolveCtx,
    is_mint_and_swap: bool,
    is_yes_leg: bool,
    target_lots: u64,
    user_limit_bps: u16,
) -> Option<AmmStepSolution> {
    let min_step = if is_mint_and_swap { 1u64 } else { 2u64 };
    if target_lots < min_step || (is_mint_and_swap && user_limit_bps == 0) {
        return None;
    }
    let l = ctx.l_q64.max(1);
    let delta = ctx.delta_q64.clamp(-MAX_OR_DELTA_Q64, MAX_OR_DELTA_Q64);
    let f_target = if ctx.or_enabled {
        ctx.f_pre
    } else {
        ctx.f_pre.min(0)
    };
    let diff0 = ctx.y0_q64 - ctx.x0_q64;
    let d_tilde0 = diff0.saturating_add(mul_q64_floor(l, delta));
    let z0_eff = div_q64_floor(d_tilde0, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let z_inv0 = div_q64_floor(diff0, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
    let add_diff = if is_mint_and_swap {
        is_yes_leg
    } else {
        !is_yes_leg
    };
    let max_pool_out = if add_diff {
        ((ctx.x0_q64 - ONE_Q64).max(0) >> 64) as u64
    } else {
        ((ctx.y0_q64 - ONE_Q64).max(0) >> 64) as u64
    };
    if !is_mint_and_swap && max_pool_out == 0 {
        return None;
    }

    let eval_step = |step_lots: u64| -> Result<AmmStepSolution, bool> {
        if step_lots < min_step {
            return Err(false);
        }
        if step_lots > target_lots {
            return Err(true);
        }
        let step_q64 = (step_lots as i128) << 64;
        let (diff1, d_tilde1) = if add_diff {
            (
                diff0.saturating_add(step_q64),
                d_tilde0.saturating_add(step_q64),
            )
        } else {
            (
                diff0.saturating_sub(step_q64),
                d_tilde0.saturating_sub(step_q64),
            )
        };
        let z1_eff = div_q64_floor(d_tilde1, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let z_inv1 = div_q64_floor(diff1, l).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let (phi, cdf_pos, _) = normal_pdf_cdf_q64(z1_eff);
        let curve_y1 = mul_q64_floor(d_tilde1, cdf_pos) + mul_q64_floor(l, phi) - f_target;

        let (mm_lots, x1_e, y1_e) = if is_mint_and_swap {
            let req_m_q64 = if is_yes_leg {
                curve_y1 - ctx.y0_q64
            } else {
                curve_y1 - ctx.y0_q64 + step_q64
            };
            let m_inv = if req_m_q64 <= ONE_Q64 {
                1u64
            } else {
                (((req_m_q64 + ONE_Q64 - 1) >> 64).max(1)) as u64
            };
            let m = m_inv.max(step_lots.saturating_sub(max_pool_out)).max(1);
            if m > step_lots {
                return Err(true);
            }
            let out_from_pool = step_lots - m;
            let (x1, y1) = if is_yes_leg {
                (
                    ctx.x0_q64 - ((out_from_pool as i128) << 64),
                    ctx.y0_q64 + ((m as i128) << 64),
                )
            } else {
                (
                    ctx.x0_q64 + ((m as i128) << 64),
                    ctx.y0_q64 - ((out_from_pool as i128) << 64),
                )
            };
            (m, x1, y1)
        } else {
            let avail_out_q64 = if is_yes_leg {
                ctx.y0_q64 - curve_y1
            } else {
                ctx.y0_q64 + step_q64 - curve_y1
            };
            if avail_out_q64 < ONE_Q64 {
                return Err(false);
            }
            let out_lots = ((avail_out_q64 >> 64) as u64)
                .min(max_pool_out)
                .min(step_lots - 1);
            if out_lots == 0 {
                return Err(false);
            }
            let s = step_lots - out_lots;
            let (x1, y1) = if is_yes_leg {
                (
                    ctx.x0_q64 + ((s as i128) << 64),
                    ctx.y0_q64 - ((out_lots as i128) << 64),
                )
            } else {
                (
                    ctx.x0_q64 - ((out_lots as i128) << 64),
                    ctx.y0_q64 + ((s as i128) << 64),
                )
            };
            (out_lots, x1, y1)
        };

        if x1_e < ONE_Q64 || y1_e < ONE_Q64 {
            return Err(true);
        }

        let f_dyn_bps = if ctx.asym_enabled {
            compute_asymmetric_fee_bps(
                ctx.f_base_bps.max(10),
                ctx.rebal_fee_bps,
                ctx.skew_slope_bps,
                ctx.tau_rem_sec,
                z_inv0,
                z_inv1,
                add_diff,
            )
        } else {
            compute_dynamic_fee_bps(
                ctx.f_base_bps.max(10),
                ctx.tau_rem_sec,
                z1_eff.saturating_sub(z0_eff).saturating_abs(),
            )
        };
        let gross_micro = mm_lots.saturating_mul(1_000_000);
        let fee_micro =
            crate::mul_div_u128_floor(gross_micro as u128, f_dyn_bps as u128, 10_000) as u64;
        let usdc_micro = if is_mint_and_swap {
            gross_micro.saturating_add(fee_micro)
        } else {
            gross_micro.saturating_sub(fee_micro)
        };
        let limit_cmp = (step_lots as u128) * (user_limit_bps as u128) * 100;
        let violated = if is_mint_and_swap {
            (usdc_micro as u128) > limit_cmp
        } else {
            (usdc_micro as u128) < limit_cmp
        };
        if violated {
            if step_lots < target_lots {
                let f_dyn_q64 = bps_to_q64(f_dyn_bps);
                let base_px = if is_yes_leg == is_mint_and_swap {
                    amm_effective_ask_price_q64(z1_eff, f_dyn_q64)
                } else {
                    amm_effective_bid_price_q64(z1_eff, f_dyn_q64)
                };
                let marginal_q64 = if is_yes_leg {
                    base_px
                } else {
                    ONE_Q64.saturating_sub(base_px)
                };
                let can_grow = if is_mint_and_swap {
                    marginal_q64 < bps_to_q64(user_limit_bps)
                } else {
                    marginal_q64 > bps_to_q64(user_limit_bps)
                };
                if can_grow {
                    return Err(false);
                }
            }
            return Err(true);
        }
        Ok(AmmStepSolution {
            minted_or_merged_lots: mm_lots,
            user_lots: step_lots,
            x1_q64: x1_e,
            y1_q64: y1_e,
            fee_micro,
            usdc_micro,
        })
    };

    if let Ok(full_ok) = eval_step(target_lots) {
        return Some(full_ok);
    }
    if target_lots <= min_step {
        return None;
    }

    let mut best: Option<AmmStepSolution> = None;
    let mut record = |cand: AmmStepSolution| {
        if best.as_ref().is_none_or(|b| {
            cand.user_lots > b.user_lots
                || (cand.user_lots == b.user_lots
                    && if is_mint_and_swap {
                        cand.usdc_micro < b.usdc_micro
                    } else {
                        cand.usdc_micro > b.usdc_micro
                    })
        }) {
            best = Some(cand);
        }
    };

    let mut lo = min_step;
    let mut hi = target_lots - 1;
    let mut steps = 0;
    while lo <= hi && steps < 32 {
        let mid = lo + ((hi - lo) >> 1);
        match eval_step(mid) {
            Ok(ok_sol) => {
                record(ok_sol);
                lo = mid.saturating_add(1);
            }
            Err(true) => {
                if mid <= min_step {
                    break;
                }
                hi = mid - 1;
            }
            Err(false) => {
                lo = mid.saturating_add(1);
            }
        }
        steps += 1;
    }
    best
}

struct AmmExecCtx {
    canonical_is_buy: bool,
    taker_is_synthetic_no: bool,
    target_lots: u64,
    p_limit_yes_bps: u16,
    tau_rem_sec: i64,
    defer_taker_margin_checks: bool,
}

#[inline(never)]
fn execute_amm_canonical(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    taker_margin: &mut MarginAccount,
    ctx: &AmmExecCtx,
    summary: &mut HybridFillSummary,
) -> MeridianResult<u64> {
    let strict_cash_only = market.is_micro_outcome_pre_grad();
    let x0_q64 = market.amm_yes_reserve_q64.to_i128();
    let y0_q64 = market.amm_no_reserve_q64.to_i128();
    let l_q64 = market.amm_l_eff_q64.to_i128();
    let delta_q64 = market.or_z_offset_q64();
    let solve_ctx = AmmSolveCtx {
        or_enabled: market.or_pm_amm_enabled(),
        x0_q64,
        y0_q64,
        l_q64,
        delta_q64,
        f_pre: shifted_invariant_f_q64(x0_q64, y0_q64, l_q64, delta_q64),
        f_base_bps: market.amm_f_base_bps,
        asym_enabled: market.or_asym_fee_enabled(),
        rebal_fee_bps: market.or_rebal_fee_bps(),
        skew_slope_bps: market.or_skew_slope_bps(),
        tau_rem_sec: ctx.tau_rem_sec,
    };
    let pre_swap_mark_bps =
        ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
    let taker_slot_idx = taker_margin.find_or_alloc_outcome_slot(market)?;

    let is_mint_and_swap = ctx.canonical_is_buy ^ ctx.taker_is_synthetic_no;
    let is_yes_leg = !ctx.taker_is_synthetic_no;
    let (avail_target, leg_limit_bps) = if is_mint_and_swap {
        let lim = if is_yes_leg {
            ctx.p_limit_yes_bps
        } else {
            10_000u16.saturating_sub(ctx.p_limit_yes_bps).max(1)
        };
        (ctx.target_lots, lim)
    } else {
        let avail = {
            let pos = taker_margin
                .outcome_positions
                .get(taker_slot_idx)
                .ok_or(MeridianError::InvalidLeverageParameters)?;
            if is_yes_leg {
                pos.yes_lots
            } else {
                pos.no_lots
            }
            .max(0) as u64
        };
        let lim = if is_yes_leg {
            ctx.p_limit_yes_bps
        } else {
            10_000u16.saturating_sub(ctx.p_limit_yes_bps)
        };
        (ctx.target_lots.min(avail), lim)
    };

    let Some(sol) = solve_exact_amm_step(
        &solve_ctx,
        is_mint_and_swap,
        is_yes_leg,
        avail_target,
        leg_limit_bps,
    ) else {
        return Ok(0);
    };

    let user_i64 = i64::try_from(sol.user_lots).map_err(|_| MeridianError::MathOverflow)?;
    let usdc_i64 = i64::try_from(sol.usdc_micro).map_err(|_| MeridianError::MathOverflow)?;
    if is_mint_and_swap {
        apply_usdc_delta_for_market(
            global,
            taker_margin,
            -usdc_i64,
            ctx.defer_taker_margin_checks,
            strict_cash_only,
        )?;
        let pos = taker_margin
            .outcome_positions
            .get_mut(taker_slot_idx)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        let lot_ref = if is_yes_leg {
            &mut pos.yes_lots
        } else {
            &mut pos.no_lots
        };
        *lot_ref = lot_ref
            .checked_add(user_i64)
            .ok_or(MeridianError::MathOverflow)?;
        market.vault_minted_pairs_lots = market
            .vault_minted_pairs_lots
            .saturating_add(sol.minted_or_merged_lots);
        market.open_interest_lots = market
            .open_interest_lots
            .saturating_add(sol.minted_or_merged_lots);
        summary.usdc_delta_taker_micro -= sol.usdc_micro as i64;
        summary.vault_minted_delta_lots += sol.minted_or_merged_lots as i64;
    } else {
        {
            let pos = taker_margin
                .outcome_positions
                .get_mut(taker_slot_idx)
                .ok_or(MeridianError::InvalidLeverageParameters)?;
            let lot_ref = if is_yes_leg {
                &mut pos.yes_lots
            } else {
                &mut pos.no_lots
            };
            *lot_ref = lot_ref
                .checked_sub(user_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }
        taker_margin.usdc_balance_micro = taker_margin
            .usdc_balance_micro
            .checked_add(usdc_i64)
            .ok_or(MeridianError::MathOverflow)?;
        market.vault_minted_pairs_lots = market
            .vault_minted_pairs_lots
            .saturating_sub(sol.minted_or_merged_lots);
        market.open_interest_lots = market
            .open_interest_lots
            .saturating_sub(sol.minted_or_merged_lots);
        summary.usdc_delta_taker_micro += sol.usdc_micro as i64;
        summary.vault_minted_delta_lots -= sol.minted_or_merged_lots as i64;
    }

    market.amm_yes_reserve_q64 = AlignedI128::from_i128(sol.x1_q64);
    market.amm_no_reserve_q64 = AlignedI128::from_i128(sol.y1_q64);
    update_market_amm_cached_score(market);
    refresh_market_implied_vol_from_spot(global, market, now_ts_s);

    let (lp_rebate, prot_fee) = compute_toxic_surcharge_split(sol.fee_micro);
    credit_amm_lp_fee_usdc(market, lp_rebate);
    credit_binary_protocol_fee_with_micro_split(market, slab_header, prot_fee);

    let avg_leg_bps = ((sol.usdc_micro / sol.user_lots.max(1)) / 100).clamp(1, 9_999);
    let avg_yes_bps = if is_yes_leg {
        avg_leg_bps
    } else {
        10_000u64.saturating_sub(avg_leg_bps).clamp(1, 9_999)
    };
    record_pm_amm_vwap_sample(
        market,
        now_ts_s,
        pre_swap_mark_bps,
        sol.user_lots,
        avg_yes_bps,
    );
    if let Some(pos) = taker_margin.outcome_positions.get_mut(taker_slot_idx) {
        pos.cached_mark_prob_bps =
            ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
    }

    summary.amm_filled_lots += sol.user_lots;
    summary.total_filled_lots += sol.user_lots;
    let signed_lots = if is_mint_and_swap {
        sol.user_lots as i64
    } else {
        -(sol.user_lots as i64)
    };
    if is_yes_leg {
        summary.yes_delta_taker_lots += signed_lots;
    } else {
        summary.no_delta_taker_lots += signed_lots;
    }
    summary.protocol_fee_micro_usdc += prot_fee;
    summary.maker_rebate_micro_usdc += lp_rebate;
    Ok(sol.user_lots)
}

/// Update `pm-AMM` 5-minute VWAP AND record the 2-second flash-crash confirmation window
/// (`[G3-P1-10]`) so real market volume accurately feeds DCR `vwap_price_300s_bps` while
/// single-tx, same-slot, and `< 2s` multi-swap `pm-AMM` flash-crashes CANNOT trigger
/// `0x24` or `0x20` Step 1b Tranched Collar stop-liquidations.
#[inline(never)]
fn record_pm_amm_vwap_sample(
    market: &mut MarketState,
    now_ts_s: i64,
    pre_swap_mark_bps: u32,
    filled_lots: u64,
    avg_yes_bps: u64,
) {
    if filled_lots == 0 {
        return;
    }
    let post_swap_mark_bps =
        ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
    market.observe_pmamm_flash_window(now_ts_s, pre_swap_mark_bps, post_swap_mark_bps);
    market.vwap_num_300s = market
        .vwap_num_300s
        .saturating_add(filled_lots.saturating_mul(avg_yes_bps.clamp(1, 9_999)));
    market.vwap_den_300s = market.vwap_den_300s.saturating_add(filled_lots);
    market.vwap_price_300s_bps =
        (market.vwap_num_300s / market.vwap_den_300s.max(1)).clamp(1, 9_999) as u32;
}

/// Extract endogenous forward implied volatility `sigma_imp` from a parametric Binary `pm-AMM`
/// market's Probit score `z_K` (`Kill-Shot #2`, hardened by `[G3-P0-3]`).
/// Enforces `is_market_iv_eligible` (`L_eff >= 1_000`, `tau >= 3_600s`, `risk_group_id < 3`,
/// matching feed ID), rate-limits updates to once per wall-clock second (`now_ts_s > last_iv_ts_s`),
/// and step-caps per-swap IV changes to `MAX_IV_SWAP_STEP_BPS` (`400 bps`).
#[inline(never)]
fn refresh_market_implied_vol_from_spot(
    global: &GlobalConfig,
    market: &mut MarketState,
    now_ts_s: i64,
) {
    if !crate::oracle::is_market_iv_eligible(global, market, now_ts_s)
        || market.comparison_op == crate::state::COMPARE_IN_RANGE
    {
        market.set_implied_vol_bps(0);
        return;
    }
    let strike_micro = (market.parametric_strike_q64.to_i128() >> 64).max(0) as u64;
    if strike_micro == 0 {
        market.set_implied_vol_bps(0);
        return;
    }
    let g = market.risk_group_id as usize;
    let spot_micro = global
        .group_spot_price_q64
        .get(g)
        .map_or(0, |q| (q.to_i128() >> 64).max(0) as u64);
    let tau_rem_sec = market.expiry_ts_s.saturating_sub(now_ts_s);
    let raw_z = market.amm_score_z_q64.to_i128();
    let signed_z = if market.comparison_op == crate::state::COMPARE_LESS_OR_EQUAL
        || market.comparison_op == crate::state::COMPARE_STRICTLY_LESS
    {
        -raw_z
    } else {
        raw_z
    };
    let vol_bps = compute_pm_amm_implied_vol_bps(spot_micro, strike_micro, signed_z, tau_rem_sec);
    if vol_bps > 0 {
        let cur_mkt_vol = market.implied_vol_bps();
        if cur_mkt_vol == 0 || now_ts_s > market.last_iv_ts_s() {
            let prev = cur_mkt_vol.max(global.group_implied_vol_bps(g));
            let smoothed = crate::oracle::smooth_group_implied_vol_bps(
                prev,
                vol_bps,
                crate::oracle::MAX_IV_SWAP_STEP_BPS,
            );
            market.set_implied_vol_bps(smoothed);
            market.set_last_iv_ts_s(now_ts_s);
        }
    } else {
        market.set_implied_vol_bps(0);
    }
}

/// Refresh `amm_score_z_q64`, `amm_phi_z_q64`, and Binary `mark_price_q64` from `(x, y, L, or_z_offset_q64)`
/// WITHOUT re-anchoring the `pm-AMM` epoch decay snapshot (`Invention #1` `0-ULP` multi-step decay parity on `0x02`).
#[inline(never)]
pub fn refresh_market_amm_cached_price_only(market: &mut MarketState) {
    let x = market.amm_yes_reserve_q64.to_i128();
    let y = market.amm_no_reserve_q64.to_i128();
    let l = market.amm_l_eff_q64.to_i128().max(1);
    let z = shifted_score_z_q64(x, y, l, market.or_z_offset_q64());
    let (phi, cdf_pos, _) = normal_pdf_cdf_q64(z);
    market.amm_score_z_q64 = AlignedI128::from_i128(z);
    market.amm_phi_z_q64 = AlignedI128::from_i128(phi);
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        market.mark_price_q64 = AlignedI128::from_i128(cdf_pos);
    }
}

/// Update `amm_score_z_q64`, `amm_phi_z_q64`, `mark_price_q64`, and re-anchor the `pm-AMM` epoch
/// after any swap or LP change.
#[inline(never)]
pub fn update_market_amm_cached_score(market: &mut MarketState) {
    let x = market.amm_yes_reserve_q64.to_i128();
    let y = market.amm_no_reserve_q64.to_i128();
    let l = market.amm_l_eff_q64.to_i128().max(1);
    refresh_market_amm_cached_price_only(market);
    let tau_s = (market.expiry_ts_s - market.amm_last_decay_ts_s).max(60) as u64;
    market.set_amm_epoch_anchor(
        x,
        y,
        l,
        tau_s,
        market.amm_bled_usdc_micro,
        market.amm_bled_yes_lots,
        market.amm_bled_no_lots,
    );
}

/// Credit `80%` LP swap fee share directly into `acc_usdc_per_share_q64` (and epoch anchor)
/// so `pm-AMM` LPs withdraw real earned swap fees on `0x31` (`[P1-04]`).
#[inline(never)]
pub fn credit_amm_lp_fee_usdc(market: &mut MarketState, fee_micro: u64) {
    if fee_micro == 0 {
        return;
    }
    if market.amm_total_lp_shares == 0 {
        market.add_protocol_fee_micro_usdc(fee_micro);
        return;
    }
    market.add_amm_lp_fee_micro_usdc(fee_micro);
    let (delta_acc_u128, _) = div_u256_by_u128(
        0,
        (fee_micro as u128) << 64,
        (market.amm_total_lp_shares as u128) * 1_000_000,
    );
    let delta_acc_u = delta_acc_u128 as i128;
    if delta_acc_u > 0 {
        market.acc_usdc_per_share_q64 = AlignedI128::from_i128(
            market
                .acc_usdc_per_share_q64
                .to_i128()
                .saturating_add(delta_acc_u),
        );
        market.sync_amm_epoch_acc_usdc();
    }
}

/// Opcode `0x41`: `BatchUpdateMarket` — Deterministic Intra-Batch `Cancel -> PostOnly -> DFBA -> Take` Sequencer.
/// Ensures all cancellations execute strictly before new `PostOnly` quotes, followed by **Dual-Flow Batch Auctions
/// (`DFBA`, Kill-Shot #3)** that clear opposing natural taker flow at a single uniform Walrasian clearing price
/// (eliminating intra-batch latency-arbitrage MEV) before sweeping residual imbalance into the CLOB + `pm-AMM`.
pub fn batch_update_market<'a>(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    primary_margin: &'a mut MarginAccount,
    maker_margins: &mut [&'a mut MarginAccount],
    payload: &[u8],
) -> MeridianResult<HybridFillSummary> {
    batch_update_market_with_markets_and_auth(
        global,
        now_ts_s,
        market,
        slab,
        primary_margin,
        maker_margins,
        &[],
        payload,
        u16::MAX,
    )
}

#[allow(clippy::too_many_arguments)]
pub fn batch_update_market_with_markets<'a>(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    primary_margin: &'a mut MarginAccount,
    maker_margins: &mut [&'a mut MarginAccount],
    extra_markets: &[&MarketState],
    payload: &[u8],
) -> MeridianResult<HybridFillSummary> {
    batch_update_market_with_markets_and_auth(
        global,
        now_ts_s,
        market,
        slab,
        primary_margin,
        maker_margins,
        extra_markets,
        payload,
        u16::MAX,
    )
}

#[derive(Clone, Copy)]
struct DfbaTakerOrder {
    args: HybridTradeArgs,
    taker_slot: u8,
    is_canonical_buy: bool,
    is_synthetic_no: bool,
    limit_global_tick: i64,
    remaining_lots: u64,
    dfba_filled_lots: u64,
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn settle_dfba_pair_match(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    extra_markets: &[&MarketState],
    buyer: &mut MarginAccount,
    seller: &mut MarginAccount,
    buyer_is_syn_no: bool,
    seller_is_syn_no: bool,
    clear_global_tick: i64,
    fill_lots: u64,
    prior_batch_debt_inc: u32,
    summary: &mut HybridFillSummary,
) -> MeridianResult<(bool, i64, u64, i64, u64)> {
    let (matched, b_rpnl, b_cf, s_rpnl, s_cf, _, _, _, _) = settle_dfba_pair_match_with_opts(
        global,
        now_ts_s,
        market,
        slab_header,
        extra_markets,
        buyer,
        seller,
        buyer_is_syn_no,
        seller_is_syn_no,
        clear_global_tick,
        fill_lots,
        prior_batch_debt_inc,
        DfbaMatchOpts::default(),
        summary,
    )?;
    Ok((matched, b_rpnl, b_cf, s_rpnl, s_cf))
}

struct PairSpanCtx {
    now_ts_s: i64,
    pre_buyer_req: i64,
    pre_seller_req: i64,
}

#[inline(never)]
fn eval_pair_pre_span_reqs(
    global: &GlobalConfig,
    market: &MarketState,
    extra_markets: &[&MarketState],
    buyer: &MarginAccount,
    seller: &MarginAccount,
    now_ts_s: i64,
) -> (i64, i64) {
    let mut m_buf = [market; 17];
    let m_chk = build_market_slice(market, extra_markets, &mut m_buf);
    let (_, _, b_req, _) =
        evaluate_margin_account_span_health_with_markets(global, buyer, m_chk, now_ts_s, false);
    let (_, _, s_req, _) =
        evaluate_margin_account_span_health_with_markets(global, seller, m_chk, now_ts_s, false);
    (b_req, s_req)
}

#[inline(never)]
fn verify_pair_post_span_im(
    global: &GlobalConfig,
    market: &MarketState,
    extra_markets: &[&MarketState],
    buyer: &MarginAccount,
    seller: &MarginAccount,
    ctx: &PairSpanCtx,
) -> bool {
    let mut m_buf = [market; 17];
    let mp = build_market_slice(market, extra_markets, &mut m_buf);
    let (bh, beq, breq, _) =
        evaluate_margin_account_span_health_with_markets(global, buyer, mp, ctx.now_ts_s, false);
    let (sh, seq, sreq, _) =
        evaluate_margin_account_span_health_with_markets(global, seller, mp, ctx.now_ts_s, false);
    let b_ok = bh >= 10_000 || (breq < ctx.pre_buyer_req && beq > 0);
    let s_ok = sh >= 10_000 || (sreq < ctx.pre_seller_req && seq > 0);
    b_ok && s_ok
}

struct SpotBackingPairCtx {
    b_check_spot: bool,
    s_check_spot: bool,
    b_eff_usdc: i64,
    s_eff_usdc: i64,
    pre_b_debt: u32,
    post_b_debt: u32,
    pre_s_debt: u32,
    post_s_debt: u32,
    prior_batch_debt_inc: u32,
}

#[inline(never)]
fn verify_spot_backing_pair(
    global: &GlobalConfig,
    buyer: &MarginAccount,
    seller: &MarginAccount,
    ctx: &SpotBackingPairCtx,
) -> bool {
    let b_bad = ctx.b_check_spot
        && ctx.b_eff_usdc < 0
        && conservative_net_spot_collateral_micro(
            global,
            ctx.b_eff_usdc,
            buyer.sol_lamports,
            buyer.jitosol_lamports,
            false,
        ) < 0;
    let s_bad = ctx.s_check_spot
        && ctx.s_eff_usdc < 0
        && conservative_net_spot_collateral_micro(
            global,
            ctx.s_eff_usdc,
            seller.sol_lamports,
            seller.jitosol_lamports,
            false,
        ) < 0;
    if b_bad || s_bad {
        return false;
    }
    let combined_debt_inc = ctx
        .post_b_debt
        .saturating_sub(ctx.pre_b_debt)
        .saturating_add(ctx.post_s_debt.saturating_sub(ctx.pre_s_debt));
    let proj_cum = ctx.prior_batch_debt_inc.saturating_add(combined_debt_inc);
    !(combined_debt_inc > 0 && global.check_borrow_cap_delta(0, proj_cum).is_err())
}

/// Configurable bilateral / DFBA pair match helper (`F-P1-1`, `F-P1-4`):
/// Returns `(matched, b_rpnl, b_close_fee, s_rpnl, s_close_fee, filled_notional_micro, b_usdc_delta_micro, fee_buyer_micro, fee_seller_micro)`.
/// - When `opts.update_vwap == false` (`0x46` Mode 2): leaves `vwap_num_300s`, `vwap_den_300s`, and `vwap_price_300s_bps` untouched!
/// - When `opts.defer_span_and_spot == true` (`0x46` Mode 2): defers intermediate SPAN & spot-backing/borrow-cap checks to Pass 3 joint strict IM verification (`h >= 10_000` for BOTH parties, zero escape!).
///   NEVER defers Binary share inventory, Perp price-band, Perp OI cap, or fee/vault conservation!
struct DfbaPairMatchCtx<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    buyer_is_syn_no: bool,
    seller_is_syn_no: bool,
    clear_global_tick: i64,
    fill_lots: u64,
    prior_batch_debt_inc: u32,
    opts: DfbaMatchOpts,
    pre_buyer_req: i64,
    pre_seller_req: i64,
}

#[derive(Default)]
struct DfbaMatchOutput {
    matched: bool,
    b_rpnl: i64,
    b_close_fee: u64,
    s_rpnl: i64,
    s_close_fee: u64,
    notional_u128: u128,
    b_cashflow: i64,
    fee_buyer: u64,
    fee_seller: u64,
}

impl DfbaMatchOutput {
    #[inline(always)]
    fn into_tuple(self) -> (bool, i64, u64, i64, u64, u128, i64, u64, u64) {
        (
            self.matched,
            self.b_rpnl,
            self.b_close_fee,
            self.s_rpnl,
            self.s_close_fee,
            self.notional_u128,
            self.b_cashflow,
            self.fee_buyer,
            self.fee_seller,
        )
    }
}

#[inline(never)]
fn settle_dfba_pair_binary(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    buyer: &mut MarginAccount,
    seller: &mut MarginAccount,
    summary: &mut HybridFillSummary,
    ctx: &DfbaPairMatchCtx<'_>,
) -> MeridianResult<DfbaMatchOutput> {
    let p_yes_bps = ctx.clear_global_tick.clamp(1, 9_999) as u64;
    let (usdc_yes_leg, usdc_no_leg, usdc_yes_u64, _) =
        compute_binary_legs_usdc(ctx.fill_lots, p_yes_bps)?;
    let fq = i64::try_from(ctx.fill_lots).map_err(|_| MeridianError::MathOverflow)?;

    let eff_fee_bps: u64 = match (ctx.buyer_is_syn_no, ctx.seller_is_syn_no) {
        (true, false) => 0,
        (false, true) => {
            let base = market.base_taker_fee_bps as u64;
            base.saturating_add((base / 2).min(5))
        }
        _ => market.base_taker_fee_bps as u64,
    };
    let total_fee_micro = crate::mul_div_u128_floor(
        ctx.fill_lots as u128,
        p_yes_bps.saturating_mul(eff_fee_bps) as u128,
        100,
    )
    .min(i64::MAX as u128) as u64;
    let fee_buyer_u64 = total_fee_micro / 2;
    let fee_seller_u64 = total_fee_micro - fee_buyer_u64;
    let fee_buyer = fee_buyer_u64 as i64;
    let fee_seller = fee_seller_u64 as i64;

    {
        let mut m_buf = [&*market; 17];
        let m_chk = build_market_slice(market, ctx.extra_markets, &mut m_buf);
        if buyer.bound_pre_grad_micro_market_id(m_chk).is_some()
            || seller.bound_pre_grad_micro_market_id(m_chk).is_some()
        {
            return Err(MeridianError::UnauthorizedCaller);
        }
    }

    let b_idx = buyer.find_or_alloc_outcome_slot(market)?;
    let s_idx = seller.find_or_alloc_outcome_slot(market)?;

    if ctx.buyer_is_syn_no
        && buyer
            .outcome_positions
            .get(b_idx)
            .is_none_or(|p| p.no_lots < fq)
    {
        return Ok(DfbaMatchOutput::default());
    }
    if !ctx.seller_is_syn_no
        && seller
            .outcome_positions
            .get(s_idx)
            .is_none_or(|p| p.yes_lots < fq)
    {
        return Ok(DfbaMatchOutput::default());
    }
    let b_usdc_delta = if !ctx.buyer_is_syn_no {
        -(usdc_yes_leg
            .checked_add(fee_buyer)
            .ok_or(MeridianError::MathOverflow)?)
    } else {
        usdc_no_leg
            .checked_sub(fee_buyer)
            .ok_or(MeridianError::MathOverflow)?
    };
    let s_usdc_delta = if !ctx.seller_is_syn_no {
        usdc_yes_leg
            .checked_sub(fee_seller)
            .ok_or(MeridianError::MathOverflow)?
    } else {
        -(usdc_no_leg
            .checked_add(fee_seller)
            .ok_or(MeridianError::MathOverflow)?)
    };

    if market.is_micro_pyth_unsynced() {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    let strict_cash_only = market.is_micro_outcome_pre_grad();
    let next_b_usdc = buyer
        .usdc_balance_micro
        .checked_add(b_usdc_delta)
        .ok_or(MeridianError::MathOverflow)?;
    let next_s_usdc = seller
        .usdc_balance_micro
        .checked_add(s_usdc_delta)
        .ok_or(MeridianError::MathOverflow)?;
    if strict_cash_only
        && ((b_usdc_delta < 0
            && check_binary_cash_only_bounds(
                buyer,
                next_b_usdc,
                buyer.locked_order_usdc_micro,
                buyer.realized_borrowed_usdc_cents(),
            ))
            || (s_usdc_delta < 0
                && check_binary_cash_only_bounds(
                    seller,
                    next_s_usdc,
                    seller.locked_order_usdc_micro,
                    seller.realized_borrowed_usdc_cents(),
                )))
    {
        return Ok(DfbaMatchOutput::default());
    }
    if !ctx.opts.defer_span_and_spot {
        let next_b_eff_usdc = buyer.effective_usdc_for_spot_backing(next_b_usdc);
        let next_s_eff_usdc = seller.effective_usdc_for_spot_backing(next_s_usdc);
        if !verify_spot_backing_pair(
            ctx.global,
            buyer,
            seller,
            &SpotBackingPairCtx {
                b_check_spot: b_usdc_delta < 0,
                s_check_spot: s_usdc_delta < 0,
                b_eff_usdc: next_b_eff_usdc,
                s_eff_usdc: next_s_eff_usdc,
                pre_b_debt: buyer.realized_borrowed_usdc_cents(),
                post_b_debt: buyer.realized_borrowed_usdc_cents_at_usdc(next_b_usdc),
                pre_s_debt: seller.realized_borrowed_usdc_cents(),
                post_s_debt: seller.realized_borrowed_usdc_cents_at_usdc(next_s_usdc),
                prior_batch_debt_inc: ctx.prior_batch_debt_inc,
            },
        ) {
            return Ok(DfbaMatchOutput::default());
        }
    }

    let pre_b_usdc = buyer.usdc_balance_micro;
    let pre_s_usdc = seller.usdc_balance_micro;
    let pre_b_pos = buyer
        .outcome_positions
        .get(b_idx)
        .copied()
        .unwrap_or_else(bytemuck::Zeroable::zeroed);
    let pre_s_pos = seller
        .outcome_positions
        .get(s_idx)
        .copied()
        .unwrap_or_else(bytemuck::Zeroable::zeroed);
    let pre_minted = market.vault_minted_pairs_lots;
    let pre_oi = market.open_interest_lots;

    buyer.usdc_balance_micro = next_b_usdc;
    seller.usdc_balance_micro = next_s_usdc;
    if let Some(bp) = buyer.outcome_positions.get_mut(b_idx) {
        if !ctx.buyer_is_syn_no {
            bp.yes_lots += fq;
        } else {
            bp.no_lots -= fq;
        }
    }
    if let Some(sp) = seller.outcome_positions.get_mut(s_idx) {
        if !ctx.seller_is_syn_no {
            sp.yes_lots -= fq;
        } else {
            sp.no_lots += fq;
        }
    }
    set_outcome_cached_marks_and_sync(buyer, b_idx, seller, s_idx, p_yes_bps as u16);

    let minted_delta = update_binary_minted_and_oi(
        market,
        ctx.fill_lots,
        fq,
        !ctx.buyer_is_syn_no && ctx.seller_is_syn_no,
        ctx.buyer_is_syn_no && !ctx.seller_is_syn_no,
    );

    if !ctx.opts.defer_span_and_spot
        && !verify_pair_post_span_im(
            ctx.global,
            market,
            ctx.extra_markets,
            buyer,
            seller,
            &PairSpanCtx {
                now_ts_s: ctx.now_ts_s,
                pre_buyer_req: ctx.pre_buyer_req,
                pre_seller_req: ctx.pre_seller_req,
            },
        )
    {
        buyer.usdc_balance_micro = pre_b_usdc;
        seller.usdc_balance_micro = pre_s_usdc;
        if let Some(bp) = buyer.outcome_positions.get_mut(b_idx) {
            *bp = pre_b_pos;
        }
        if let Some(sp) = seller.outcome_positions.get_mut(s_idx) {
            *sp = pre_s_pos;
        }
        buyer.sync_active_masks();
        seller.sync_active_masks();
        market.vault_minted_pairs_lots = pre_minted;
        market.open_interest_lots = pre_oi;
        return Ok(DfbaMatchOutput::default());
    }

    finalize_binary_pair_fees_and_summary(
        market,
        slab_header,
        summary,
        total_fee_micro,
        0,
        ctx.fill_lots,
        p_yes_bps,
        ctx.opts.update_vwap,
    );

    summary.clob_filled_lots = summary.clob_filled_lots.saturating_add(ctx.fill_lots);
    summary.total_filled_lots = summary.total_filled_lots.saturating_add(ctx.fill_lots);
    summary.vault_minted_delta_lots = summary.vault_minted_delta_lots.saturating_add(minted_delta);
    Ok(DfbaMatchOutput {
        matched: true,
        b_rpnl: 0,
        b_close_fee: 0,
        s_rpnl: 0,
        s_close_fee: 0,
        notional_u128: usdc_yes_u64 as u128,
        b_cashflow: b_usdc_delta,
        fee_buyer: fee_buyer_u64,
        fee_seller: fee_seller_u64,
    })
}

#[inline(never)]
fn settle_dfba_pair_perp(
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    buyer: &mut MarginAccount,
    seller: &mut MarginAccount,
    summary: &mut HybridFillSummary,
    ctx: &DfbaPairMatchCtx<'_>,
) -> MeridianResult<DfbaMatchOutput> {
    // LinearPerp DFBA Match at uniform clearing price `clear_global_tick`
    let is_micro = market.is_micro_slab();
    let is_micro_pre_grad = market.is_micro_slab_pre_grad();
    let (exec_price_micro, trade_notional_micro) = compute_perp_exec_price_and_notional(
        market,
        slab_header,
        ctx.clear_global_tick,
        ctx.fill_lots,
    )?;
    let mark_micro = {
        let mut m_buf = [&*market; 17];
        let mp = build_market_slice(market, ctx.extra_markets, &mut m_buf);
        let g_spot = ctx
            .global
            .group_spot_price_q64
            .get((market.risk_group_id as usize).min(2))
            .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
        resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, mp).max(1) as u64
    };
    let live_mark_q64 = AlignedI128::from_i128((mark_micro as i128) << 64);
    if !is_perp_price_within_band_at_mark(ctx.global, market, mark_micro, exec_price_micro) {
        return Ok(DfbaMatchOutput::default());
    }

    let snap = PerpPairFillSnapshot::capture(market, slab_header, buyer, seller, summary);
    let pre_b_eff_usdc = buyer.effective_usdc_for_spot_backing(buyer.usdc_balance_micro);
    let pre_s_eff_usdc = seller.effective_usdc_for_spot_backing(seller.usdc_balance_micro);
    let pre_b_debt_cents = buyer.realized_borrowed_usdc_cents();
    let pre_s_debt_cents = seller.realized_borrowed_usdc_cents();
    let (b_p_idx, s_p_idx) = alloc_and_settle_perp_pair_funding(
        ctx.global,
        market,
        slab_header,
        buyer,
        seller,
        ctx.extra_markets,
        ctx.now_ts_s,
    )?;

    let fill_i64 = i64::try_from(ctx.fill_lots).map_err(|_| MeridianError::MathOverflow)?;

    let b0 = buyer.perp_positions.get(b_p_idx).map_or(0, |p| p.base_lots);
    let s0 = seller
        .perp_positions
        .get(s_p_idx)
        .map_or(0, |p| p.base_lots);
    let (next_oi_lots, eff_fee_bps) = compute_perp_next_oi_and_fee_bps(market, b0, s0, fill_i64)?;
    if check_perp_oi_increase_allowed(market, slab_header, next_oi_lots, mark_micro).is_err() {
        snap.restore(market, slab_header, buyer, seller, summary);
        return Ok(DfbaMatchOutput::default());
    }

    let total_fee_micro = compute_perp_total_fee_micro(trade_notional_micro, eff_fee_bps);
    let fee_buyer_u64 = total_fee_micro / 2;
    let fee_seller_u64 = total_fee_micro - fee_buyer_u64;
    let fee_buyer = fee_buyer_u64 as i64;
    let fee_seller = fee_seller_u64 as i64;

    let is_contingent = market.is_contingent_perp();
    let (b_rpnl, s_rpnl) = apply_perp_pair_deltas_and_anomaly(
        ctx.global,
        market,
        slab_header,
        buyer,
        seller,
        &PerpPairDeltaCtx {
            a_idx: b_p_idx,
            b_idx: s_p_idx,
            signed_lots: fill_i64,
            trade_notional_micro,
            live_mark_q64,
            now_ts_s: ctx.now_ts_s,
            is_micro,
            is_contingent,
        },
    )?;

    if is_micro_pre_grad
        && (buyer.usdc_balance_micro < fee_buyer || seller.usdc_balance_micro < fee_seller)
    {
        snap.restore(market, slab_header, buyer, seller, summary);
        return Ok(DfbaMatchOutput::default());
    }
    let next_b_usdc = buyer.usdc_balance_micro.checked_sub(fee_buyer);
    let next_s_usdc = seller.usdc_balance_micro.checked_sub(fee_seller);
    match (next_b_usdc, next_s_usdc) {
        (Some(bu), Some(su)) => {
            buyer.usdc_balance_micro = bu;
            seller.usdc_balance_micro = su;
        }
        _ => {
            snap.restore(market, slab_header, buyer, seller, summary);
            return Ok(DfbaMatchOutput::default());
        }
    }
    if !ctx.opts.defer_span_and_spot {
        let post_b_eff_usdc = buyer.effective_usdc_for_spot_backing(buyer.usdc_balance_micro);
        let post_s_eff_usdc = seller.effective_usdc_for_spot_backing(seller.usdc_balance_micro);
        if !verify_spot_backing_pair(
            ctx.global,
            buyer,
            seller,
            &SpotBackingPairCtx {
                b_check_spot: post_b_eff_usdc < pre_b_eff_usdc,
                s_check_spot: post_s_eff_usdc < pre_s_eff_usdc,
                b_eff_usdc: post_b_eff_usdc,
                s_eff_usdc: post_s_eff_usdc,
                pre_b_debt: pre_b_debt_cents,
                post_b_debt: buyer.realized_borrowed_usdc_cents(),
                pre_s_debt: pre_s_debt_cents,
                post_s_debt: seller.realized_borrowed_usdc_cents(),
                prior_batch_debt_inc: ctx.prior_batch_debt_inc,
            },
        ) {
            snap.restore(market, slab_header, buyer, seller, summary);
            return Ok(DfbaMatchOutput::default());
        }
    }

    finalize_perp_pair_oi_and_multipliers(
        market,
        buyer,
        b_p_idx,
        seller,
        s_p_idx,
        next_oi_lots,
        mark_micro,
    );

    if !ctx.opts.defer_span_and_spot
        && !verify_pair_post_span_im(
            ctx.global,
            market,
            ctx.extra_markets,
            buyer,
            seller,
            &PairSpanCtx {
                now_ts_s: ctx.now_ts_s,
                pre_buyer_req: ctx.pre_buyer_req,
                pre_seller_req: ctx.pre_seller_req,
            },
        )
    {
        snap.restore(market, slab_header, buyer, seller, summary);
        return Ok(DfbaMatchOutput::default());
    }

    finalize_perp_pair_fees_and_vwap(
        market,
        slab_header,
        summary,
        total_fee_micro,
        0,
        ctx.fill_lots,
        exec_price_micro,
        is_contingent,
        is_micro,
        ctx.opts.update_vwap,
        ctx.now_ts_s,
    );

    summary.clob_filled_lots = summary.clob_filled_lots.saturating_add(ctx.fill_lots);
    summary.total_filled_lots = summary.total_filled_lots.saturating_add(ctx.fill_lots);

    let eligible = !is_contingent && !is_micro;
    let b_close_fee =
        compute_perp_close_fee_slice(fee_buyer_u64, b_rpnl, b0, fill_i64, ctx.fill_lots, eligible);
    let s_close_fee = compute_perp_close_fee_slice(
        fee_seller_u64,
        s_rpnl,
        s0,
        -fill_i64,
        ctx.fill_lots,
        eligible,
    );
    Ok(DfbaMatchOutput {
        matched: true,
        b_rpnl,
        b_close_fee,
        s_rpnl,
        s_close_fee,
        notional_u128: trade_notional_micro as u128,
        b_cashflow: b_rpnl.saturating_sub(fee_buyer),
        fee_buyer: fee_buyer_u64,
        fee_seller: fee_seller_u64,
    })
}

#[inline(never)]
#[allow(clippy::too_many_arguments, clippy::type_complexity)]
pub fn settle_dfba_pair_match_with_opts(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab_header: &mut SlabHeader,
    extra_markets: &[&MarketState],
    buyer: &mut MarginAccount,
    seller: &mut MarginAccount,
    buyer_is_syn_no: bool,
    seller_is_syn_no: bool,
    clear_global_tick: i64,
    fill_lots: u64,
    prior_batch_debt_inc: u32,
    opts: DfbaMatchOpts,
    summary: &mut HybridFillSummary,
) -> MeridianResult<(bool, i64, u64, i64, u64, u128, i64, u64, u64)> {
    if fill_lots == 0 || buyer.margin_key_prefix() == seller.margin_key_prefix() {
        return Ok((false, 0, 0, 0, 0, 0, 0, 0, 0));
    }

    let (pre_buyer_req, pre_seller_req) = if opts.defer_span_and_spot {
        (0i64, 0i64)
    } else {
        eval_pair_pre_span_reqs(global, market, extra_markets, buyer, seller, now_ts_s)
    };

    let ctx = DfbaPairMatchCtx {
        global,
        now_ts_s,
        extra_markets,
        buyer_is_syn_no,
        seller_is_syn_no,
        clear_global_tick,
        fill_lots,
        prior_batch_debt_inc,
        opts,
        pre_buyer_req,
        pre_seller_req,
    };

    let out = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        settle_dfba_pair_binary(market, slab_header, buyer, seller, summary, &ctx)?
    } else {
        settle_dfba_pair_perp(market, slab_header, buyer, seller, summary, &ctx)?
    };
    Ok(out.into_tuple())
}

#[allow(clippy::too_many_arguments)]
pub fn batch_update_market_with_markets_and_auth<'a>(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    primary_margin: &'a mut MarginAccount,
    maker_margins: &mut [&'a mut MarginAccount],
    extra_markets: &[&MarketState],
    payload: &[u8],
    taker_auth_mask: u16,
) -> MeridianResult<HybridFillSummary> {
    batch_update_market_with_markets_and_auth_and_vrf(
        global,
        now_ts_s,
        market,
        slab,
        primary_margin,
        maker_margins,
        extra_markets,
        payload,
        taker_auth_mask,
        None,
    )
}

struct BatchSweepEnv<'a, 'b> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'b MarketState],
    args: &'a HybridTradeArgs,
    prior_batch_debt_inc: u32,
    allow_rpi: bool,
}

#[inline(never)]
fn exec_batch_sweep_slot<'a>(
    env: &BatchSweepEnv<'_, '_>,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    primary_margin: &mut &'a mut MarginAccount,
    maker_margins: &mut [&'a mut MarginAccount],
    taker_slot: u8,
) -> MeridianResult<(HybridFillSummary, i128, u64)> {
    if taker_slot != 0 {
        core::mem::swap(
            primary_margin,
            &mut maker_margins[(taker_slot - 1) as usize],
        );
    }
    let res = execute_hybrid_trade_internal(
        env.global,
        env.now_ts_s,
        market,
        slab,
        primary_margin,
        maker_margins,
        env.extra_markets,
        env.args,
        env.prior_batch_debt_inc,
        env.allow_rpi,
    );
    if taker_slot != 0 {
        core::mem::swap(
            primary_margin,
            &mut maker_margins[(taker_slot - 1) as usize],
        );
    }
    res
}

const MAX_DFBA_TAKES: usize = 16;
const MAX_BATCH_DEBT_TRACKED: usize = 32;

#[inline(never)]
fn compute_batch_debt_deltas(
    global: &GlobalConfig,
    prim: &MarginAccount,
    pre_primary_debt: u32,
    makers: &[&mut MarginAccount],
    pre_maker_debts: &[u32],
) -> (u32, u32, u32) {
    let mut inc: u32 = 0;
    let mut dec: u32 = 0;
    let cur_p = global.cents_to_active_units(prim.realized_borrowed_usdc_cents());
    if cur_p > pre_primary_debt {
        inc = inc.saturating_add(cur_p - pre_primary_debt);
    } else {
        dec = dec.saturating_add(pre_primary_debt - cur_p);
    }
    for (m, &pre_m) in makers.iter().zip(pre_maker_debts.iter()) {
        let cur_m = global.cents_to_active_units(m.realized_borrowed_usdc_cents());
        if cur_m > pre_m {
            inc = inc.saturating_add(cur_m - pre_m);
        } else {
            dec = dec.saturating_add(pre_m - cur_m);
        }
    }
    (inc.saturating_sub(dec), inc, dec)
}

#[inline(never)]
fn accumulate_hybrid_summary(dst: &mut HybridFillSummary, src: &HybridFillSummary) {
    dst.clob_filled_lots = dst.clob_filled_lots.saturating_add(src.clob_filled_lots);
    dst.amm_filled_lots = dst.amm_filled_lots.saturating_add(src.amm_filled_lots);
    dst.total_filled_lots = dst.total_filled_lots.saturating_add(src.total_filled_lots);
    dst.resting_posted_lots = dst
        .resting_posted_lots
        .saturating_add(src.resting_posted_lots);
    dst.usdc_delta_taker_micro = dst
        .usdc_delta_taker_micro
        .saturating_add(src.usdc_delta_taker_micro);
    dst.yes_delta_taker_lots = dst
        .yes_delta_taker_lots
        .saturating_add(src.yes_delta_taker_lots);
    dst.no_delta_taker_lots = dst
        .no_delta_taker_lots
        .saturating_add(src.no_delta_taker_lots);
    dst.perp_delta_taker_lots = dst
        .perp_delta_taker_lots
        .saturating_add(src.perp_delta_taker_lots);
    dst.vault_minted_delta_lots = dst
        .vault_minted_delta_lots
        .saturating_add(src.vault_minted_delta_lots);
    dst.protocol_fee_micro_usdc = dst
        .protocol_fee_micro_usdc
        .saturating_add(src.protocol_fee_micro_usdc);
    dst.maker_rebate_micro_usdc = dst
        .maker_rebate_micro_usdc
        .saturating_add(src.maker_rebate_micro_usdc);
    dst.stp_cancelled_lots = dst
        .stp_cancelled_lots
        .saturating_add(src.stp_cancelled_lots);
    dst.maker_auto_cancelled_lots = dst
        .maker_auto_cancelled_lots
        .saturating_add(src.maker_auto_cancelled_lots);
}

struct DfbaSolveEnv<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    live_perp_mark_micro: u64,
    pre_primary_debt: u32,
    pre_maker_debts: &'a [u32],
}

struct DfbaSolveState<'a> {
    orders: &'a mut [Option<DfbaTakerOrder>; MAX_DFBA_TAKES],
    n_takes: usize,
    order_realized_pnl: &'a mut [i128; MAX_DFBA_TAKES],
    order_close_fee_micro: &'a mut [u64; MAX_DFBA_TAKES],
    total_summary: &'a mut HybridFillSummary,
}

#[inline(never)]
fn find_best_dfba_clearing_tick(
    market: &MarketState,
    slab: &OrderbookSlab,
    orders: &[Option<DfbaTakerOrder>; MAX_DFBA_TAKES],
    order_prefixes: &[u64; MAX_DFBA_TAKES],
    n_takes: usize,
    live_perp_mark_micro: u64,
) -> (u64, i64) {
    let ref_tick = live_oracle_mark_tick_at_mark(market, slab, live_perp_mark_micro);
    let mut best_vol = 0u64;
    let mut best_clear_tick = ref_tick;
    let mut best_dist = u64::MAX;

    let mut cand_ticks = [0i64; MAX_DFBA_TAKES + 1];
    let mut n_cands = 0usize;
    if let Some(slot) = cand_ticks.get_mut(n_cands) {
        *slot = ref_tick;
        n_cands = n_cands.saturating_add(1);
    }
    for ord in orders.iter().take(n_takes).flatten() {
        if let Some(slot) = cand_ticks.get_mut(n_cands) {
            *slot = ord.limit_global_tick;
            n_cands = n_cands.saturating_add(1);
        }
    }

    for &cand in cand_ticks.iter().take(n_cands) {
        let mut demand: u128 = 0;
        let mut supply: u128 = 0;
        let mut trader_keys = [0u64; MAX_DFBA_TAKES];
        let mut trader_buy = [0u128; MAX_DFBA_TAKES];
        let mut trader_sell = [0u128; MAX_DFBA_TAKES];
        let mut n_traders = 0usize;

        for (idx, oi) in orders.iter().take(n_takes).enumerate() {
            let Some(oi) = oi else { continue };
            let matches_buy = oi.is_canonical_buy && oi.limit_global_tick >= cand;
            let matches_sell = !oi.is_canonical_buy && oi.limit_global_tick <= cand;
            if !matches_buy && !matches_sell {
                continue;
            }
            let pfx = order_prefixes.get(idx).copied().unwrap_or(0);
            let mut t_idx = n_traders;
            for (k, &tk) in trader_keys.iter().enumerate().take(n_traders) {
                if tk == pfx {
                    t_idx = k;
                    break;
                }
            }
            if t_idx == n_traders {
                if let Some(dst) = trader_keys.get_mut(n_traders) {
                    *dst = pfx;
                }
                n_traders = n_traders.saturating_add(1);
            }
            let qty = oi.remaining_lots as u128;
            if matches_buy {
                demand = demand.saturating_add(qty);
                if let Some(tb) = trader_buy.get_mut(t_idx) {
                    *tb = tb.saturating_add(qty);
                }
            } else {
                supply = supply.saturating_add(qty);
                if let Some(ts) = trader_sell.get_mut(t_idx) {
                    *ts = ts.saturating_add(qty);
                }
            }
        }
        if demand == 0 || supply == 0 || n_traders < 2 {
            continue;
        }
        let mut cross_vol = demand.min(supply);
        let ds = demand.saturating_add(supply);
        for (&tb, &ts) in trader_buy.iter().zip(trader_sell.iter()).take(n_traders) {
            let self_sum = tb.saturating_add(ts);
            let rem = ds.saturating_sub(self_sum);
            if rem < cross_vol {
                cross_vol = rem;
            }
        }
        let vol = cross_vol.min(u64::MAX as u128) as u64;
        if vol == 0 {
            continue;
        }
        let dist = cand.abs_diff(ref_tick);
        if vol > best_vol || (vol == best_vol && dist < best_dist) {
            best_vol = vol;
            best_clear_tick = cand;
            best_dist = dist;
        }
    }
    (best_vol, best_clear_tick)
}

#[inline(never)]
fn run_phase3b_dfba_solver(
    env: &DfbaSolveEnv<'_>,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    primary_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    state: &mut DfbaSolveState<'_>,
) -> MeridianResult<()> {
    {
        let mut m_buf = [&*market; 17];
        let m_chk = build_market_slice(market, env.extra_markets, &mut m_buf);
        for ord in state.orders.iter().take(state.n_takes).flatten() {
            if ord.taker_slot > 0 {
                if let Some(m_ref) = maker_margins.get_mut((ord.taker_slot - 1) as usize) {
                    verify_complete_active_markets_with_anomaly(m_ref, m_chk, true)?;
                    clear_expired_anomaly_profit_slots(m_ref, m_chk, env.now_ts_s);
                }
            }
        }
    }

    let mut order_prefixes = [0u64; MAX_DFBA_TAKES];
    for (idx, ord) in state.orders.iter().take(state.n_takes).enumerate() {
        if let Some(o) = ord {
            let pfx = if o.taker_slot == 0 {
                primary_margin.margin_key_prefix()
            } else {
                maker_margins
                    .get((o.taker_slot - 1) as usize)
                    .map_or(0, |m| m.margin_key_prefix())
            };
            if let Some(slot) = order_prefixes.get_mut(idx) {
                *slot = pfx;
            }
        }
    }

    let (best_vol, best_clear_tick) = find_best_dfba_clearing_tick(
        market,
        slab,
        state.orders,
        &order_prefixes,
        state.n_takes,
        env.live_perp_mark_micro,
    );

    if best_vol == 0 {
        return Ok(());
    }

    for bi in 0..state.n_takes {
        let Some(b_ord) = state.orders.get(bi).and_then(|o| *o) else {
            continue;
        };
        if !b_ord.is_canonical_buy
            || b_ord.remaining_lots == 0
            || b_ord.limit_global_tick < best_clear_tick
        {
            continue;
        }
        for si in 0..state.n_takes {
            let Some(cur_b) = state.orders.get(bi).and_then(|o| *o) else {
                break;
            };
            if cur_b.remaining_lots == 0 {
                break;
            }
            let Some(s_ord) = state.orders.get(si).and_then(|o| *o) else {
                continue;
            };
            let b_pfx = order_prefixes.get(bi).copied().unwrap_or(0);
            let s_pfx = order_prefixes.get(si).copied().unwrap_or(0);
            if s_ord.is_canonical_buy
                || s_ord.remaining_lots == 0
                || s_ord.limit_global_tick > best_clear_tick
                || cur_b.taker_slot == s_ord.taker_slot
                || b_pfx == s_pfx
            {
                continue;
            }
            let fill_lots = cur_b.remaining_lots.min(s_ord.remaining_lots);
            if fill_lots == 0 {
                continue;
            }
            let (prior_batch_debt_inc, _, _) = compute_batch_debt_deltas(
                env.global,
                primary_margin,
                env.pre_primary_debt,
                maker_margins,
                env.pre_maker_debts,
            );
            let (buyer, seller): (&mut MarginAccount, &mut MarginAccount) = if cur_b.taker_slot == 0
            {
                let s_idx = (s_ord.taker_slot - 1) as usize;
                let s_ref = maker_margins
                    .get_mut(s_idx)
                    .ok_or(MeridianError::MissingMakerMarginAccount)?;
                (primary_margin, &mut **s_ref)
            } else if s_ord.taker_slot == 0 {
                let b_idx = (cur_b.taker_slot - 1) as usize;
                let b_ref = maker_margins
                    .get_mut(b_idx)
                    .ok_or(MeridianError::MissingMakerMarginAccount)?;
                (&mut **b_ref, primary_margin)
            } else {
                let b_idx = (cur_b.taker_slot - 1) as usize;
                let s_idx = (s_ord.taker_slot - 1) as usize;
                if b_idx < s_idx {
                    let (left, right) = maker_margins.split_at_mut(s_idx);
                    let b_ref = left
                        .get_mut(b_idx)
                        .ok_or(MeridianError::MissingMakerMarginAccount)?;
                    let s_ref = right
                        .get_mut(0)
                        .ok_or(MeridianError::MissingMakerMarginAccount)?;
                    (&mut **b_ref, &mut **s_ref)
                } else {
                    let (left, right) = maker_margins.split_at_mut(b_idx);
                    let b_ref = right
                        .get_mut(0)
                        .ok_or(MeridianError::MissingMakerMarginAccount)?;
                    let s_ref = left
                        .get_mut(s_idx)
                        .ok_or(MeridianError::MissingMakerMarginAccount)?;
                    (&mut **b_ref, &mut **s_ref)
                }
            };
            let (matched, b_rpnl, b_close_fee, s_rpnl, s_close_fee) = settle_dfba_pair_match(
                env.global,
                env.now_ts_s,
                market,
                &mut slab.header,
                env.extra_markets,
                buyer,
                seller,
                cur_b.is_synthetic_no,
                s_ord.is_synthetic_no,
                best_clear_tick,
                fill_lots,
                prior_batch_debt_inc,
                state.total_summary,
            )?;
            if matched {
                if let Some(slot) = state.order_realized_pnl.get_mut(bi) {
                    *slot = slot.saturating_add(b_rpnl as i128);
                }
                if b_rpnl < 0 {
                    if let Some(slot) = state.order_close_fee_micro.get_mut(bi) {
                        *slot = slot.saturating_add(b_close_fee);
                    }
                }
                if let Some(slot) = state.order_realized_pnl.get_mut(si) {
                    *slot = slot.saturating_add(s_rpnl as i128);
                }
                if s_rpnl < 0 {
                    if let Some(slot) = state.order_close_fee_micro.get_mut(si) {
                        *slot = slot.saturating_add(s_close_fee);
                    }
                }
                if let Some(Some(bo)) = state.orders.get_mut(bi) {
                    bo.remaining_lots -= fill_lots;
                    bo.dfba_filled_lots += fill_lots;
                }
                if let Some(Some(so)) = state.orders.get_mut(si) {
                    so.remaining_lots -= fill_lots;
                    so.dfba_filled_lots += fill_lots;
                }
            }
        }
    }
    Ok(())
}

struct DfbaCashbackCtx<'a> {
    orders: &'a [Option<DfbaTakerOrder>; MAX_DFBA_TAKES],
    n_takes: usize,
    order_realized_pnl: &'a [i128; MAX_DFBA_TAKES],
    order_close_fee_micro: &'a [u64; MAX_DFBA_TAKES],
}

#[inline(never)]
fn run_phase3d_vrf_cashback(
    market: &mut MarketState,
    primary_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    vrf_sig: &[u8; 64],
    ctx: &DfbaCashbackCtx<'_>,
    total_summary: &mut HybridFillSummary,
) -> MeridianResult<()> {
    for (ord_idx, ord_opt) in ctx.orders.iter().take(ctx.n_takes).enumerate() {
        let Some(ord) = ord_opt else { continue };
        let rpnl = ctx.order_realized_pnl.get(ord_idx).copied().unwrap_or(0);
        let c_fee = ctx.order_close_fee_micro.get(ord_idx).copied().unwrap_or(0);
        if rpnl >= 0 || c_fee == 0 {
            continue;
        }
        let pool_avail = market.cashback_pool_micro_usdc();
        if pool_avail == 0 {
            break;
        }
        let taker_ref: &mut MarginAccount = if ord.taker_slot == 0 {
            primary_margin
        } else {
            let Some(m) = maker_margins.get_mut((ord.taker_slot - 1) as usize) else {
                continue;
            };
            m
        };
        let roll_bps =
            compute_cashback_roll_bps(vrf_sig, taker_ref.margin_key_prefix(), ord_idx as u8);
        if roll_bps < 350 {
            let loss_mag = (-rpnl).min(u64::MAX as i128) as u64;
            let fee_cap = c_fee.saturating_mul(20);
            let payout = loss_mag.min(fee_cap).min(pool_avail);
            if payout > 0 {
                let payout_i64 = i64::try_from(payout).map_err(|_| MeridianError::MathOverflow)?;
                market.sub_cashback_pool_micro_usdc(payout);
                taker_ref.usdc_balance_micro = taker_ref
                    .usdc_balance_micro
                    .checked_add(payout_i64)
                    .ok_or(MeridianError::MathOverflow)?;
                total_summary.usdc_delta_taker_micro = total_summary
                    .usdc_delta_taker_micro
                    .saturating_add(payout_i64);
            }
        }
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn batch_update_market_with_markets_and_auth_and_vrf<'a>(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    mut primary_margin: &'a mut MarginAccount,
    maker_margins: &mut [&'a mut MarginAccount],
    extra_markets: &[&MarketState],
    payload: &[u8],
    taker_auth_mask: u16,
    opt_vrf_sig: Option<&[u8; 64]>,
) -> MeridianResult<HybridFillSummary> {
    let header: BatchUpdateHeader = decode_packed(payload)?;
    let mut offset = core::mem::size_of::<BatchUpdateHeader>();
    let allow_rpi = opt_vrf_sig.is_some();

    // `[G3-P0-2]`: Contingent Perp markets MUST verify their event market is active & pre-expiry
    // whenever any new maker quote or aggressive take is submitted (pure cancels remain permitted!).
    // `[G3.8d-AUDIT-P0-1]`: Unconditionally require linked Binary event market on `PROB_WEIGHTED` Perps!
    if header.n_posts > 0 || header.n_takes > 0 {
        require_contingent_event_active(market, extra_markets, now_ts_s)?;
        require_prob_weighted_event_present(market, extra_markets)?;
    }

    let live_perp_mark_micro: u64 = {
        let mut m_buf = [&*market; 17];
        let m_chk = build_market_slice(market, extra_markets, &mut m_buf);
        verify_complete_active_markets_with_anomaly(primary_margin, m_chk, true)?;
        clear_expired_anomaly_profit_slots(primary_margin, m_chk, now_ts_s);
        if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            0
        } else {
            let g_spot = (global.group_spot_price_q64[(market.risk_group_id as usize).min(2)]
                .to_i128()
                >> 64)
                .max(1) as i64;
            resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, m_chk).max(1)
                as u64
        }
    };

    // Phase 1: Execute all CancelOrder operations first
    for _ in 0..header.n_cancels {
        if offset + core::mem::size_of::<CancelOrderArgs>() > payload.len() {
            return Err(MeridianError::PayloadTooShort);
        }
        let c_args: CancelOrderArgs = decode_packed(&payload[offset..])?;
        offset += core::mem::size_of::<CancelOrderArgs>();
        let _ = cancel_order_at_mark(market, slab, primary_margin, &c_args, live_perp_mark_micro)?;
    }

    // Phase 2: Execute all Maker PostOnly / Limit operations second
    for _ in 0..header.n_posts {
        if offset + core::mem::size_of::<PlaceMakerArgs>() > payload.len() {
            return Err(MeridianError::PayloadTooShort);
        }
        let mut p_args: PlaceMakerArgs = decode_packed(&payload[offset..])?;
        offset += core::mem::size_of::<PlaceMakerArgs>();
        p_args.flags |= ORDER_FLAG_POST_ONLY;
        let _ = crate::slab::place_maker_order_with_markets(
            global,
            now_ts_s,
            market,
            slab,
            primary_margin,
            extra_markets,
            &p_args,
        )?;
    }

    // Phase 3A: Parse aggressive takers & validate per-slot taker authorization
    let n_takes = header.n_takes as usize;
    if n_takes > MAX_DFBA_TAKES {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let mut orders: [Option<DfbaTakerOrder>; MAX_DFBA_TAKES] = [None; MAX_DFBA_TAKES];
    for slot_ref in orders.iter_mut().take(n_takes) {
        if offset + core::mem::size_of::<HybridTradeArgs>() > payload.len() {
            return Err(MeridianError::PayloadTooShort);
        }
        let t_args: HybridTradeArgs = decode_packed(&payload[offset..])?;
        offset += core::mem::size_of::<HybridTradeArgs>();
        // `[G3-P1-8]`: Reject zero-lot or overflow DFBA taker orders
        if t_args.max_lots == 0 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        if t_args.max_lots > crate::oracle::MAX_ORDER_LOTS {
            return Err(MeridianError::MathOverflow);
        }
        let taker_slot = (t_args.tif >> 4) & 0x0F;
        if (taker_slot as usize) > maker_margins.len() {
            return Err(MeridianError::UnauthorizedCaller);
        }
        if (taker_auth_mask & (1u16 << taker_slot)) == 0 {
            return Err(MeridianError::UnauthorizedCaller);
        }
        let side_is_buy = t_args.side != 0;
        let is_no = t_args.is_no != 0;
        let (is_canonical_buy, is_synthetic_no, limit_yes_bps) = canonicalize_order_side_and_price(
            market.instrument_kind,
            side_is_buy,
            is_no,
            t_args.limit_price_bps,
        )?;
        let limit_global_tick = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            limit_yes_bps as i64
        } else {
            slab.header.base_global_tick + (limit_yes_bps as i64)
        };
        *slot_ref = Some(DfbaTakerOrder {
            args: t_args,
            taker_slot,
            is_canonical_buy,
            is_synthetic_no,
            limit_global_tick,
            remaining_lots: t_args.max_lots,
            dfba_filled_lots: 0,
        });
    }

    let mut total_summary = HybridFillSummary::default();
    let mut order_realized_pnl = [0i128; MAX_DFBA_TAKES];
    let mut order_close_fee_micro = [0u64; MAX_DFBA_TAKES];

    // `[G3.5-P1-4]`: Snapshot pre-batch realized borrowed debt across `primary_margin` and all
    // `maker_margins` so direct library callers enforce exact cumulative multi-pair borrow-cap
    // tracking across Phase 3B (DFBA) + Phase 3C (CLOB/pm-AMM sweeps), matching `processor.rs`.
    let pre_primary_debt =
        global.cents_to_active_units(primary_margin.realized_borrowed_usdc_cents());
    let mut pre_maker_debts = [0u32; MAX_BATCH_DEBT_TRACKED];
    for (dst, m) in pre_maker_debts.iter_mut().zip(maker_margins.iter()) {
        *dst = global.cents_to_active_units(m.realized_borrowed_usdc_cents());
    }

    // Phase 3B: Dual-Flow Batch Auction (`DFBA`) uniform clearing across distinct opposing takers!
    let trading_allowed =
        (global.global_pause_flags & (PAUSE_FLAG_CANCEL_ONLY | PAUSE_FLAG_NEW_ORDERS)) == 0
            && market.market_status == MARKET_STATUS_ACTIVE;
    if trading_allowed && n_takes >= 2 {
        let mut dfba_state = DfbaSolveState {
            orders: &mut orders,
            n_takes,
            order_realized_pnl: &mut order_realized_pnl,
            order_close_fee_micro: &mut order_close_fee_micro,
            total_summary: &mut total_summary,
        };
        run_phase3b_dfba_solver(
            &DfbaSolveEnv {
                global,
                now_ts_s,
                extra_markets,
                live_perp_mark_micro,
                pre_primary_debt,
                pre_maker_debts: &pre_maker_debts,
            },
            market,
            slab,
            primary_margin,
            maker_margins,
            &mut dfba_state,
        )?;
    }

    // Phase 3C: Sweep any residual unfilled lots into CLOB + `OraclePegged` + `pm-AMM`
    for (ord_idx, ord_opt) in orders.iter().take(n_takes).enumerate() {
        let Some(ord) = ord_opt else { continue };
        let tif_mode = ord.args.tif & 0x0F;
        if ord.remaining_lots == 0 {
            continue;
        }
        let mut sweep_args = ord.args;
        sweep_args.max_lots = ord.remaining_lots;
        if tif_mode == TIF_FILL_OR_KILL && ord.dfba_filled_lots > 0 {
            sweep_args.tif = TIF_IMMEDIATE_OR_CANCEL;
        } else {
            sweep_args.tif = tif_mode;
        }

        let (prior_batch_debt_inc, _, _) = compute_batch_debt_deltas(
            global,
            primary_margin,
            pre_primary_debt,
            maker_margins,
            &pre_maker_debts,
        );
        let (sub, sub_rpnl, sub_close_fee) = exec_batch_sweep_slot(
            &BatchSweepEnv {
                global,
                now_ts_s,
                extra_markets,
                args: &sweep_args,
                prior_batch_debt_inc,
                allow_rpi,
            },
            market,
            slab,
            &mut primary_margin,
            maker_margins,
            ord.taker_slot,
        )?;
        if tif_mode == TIF_FILL_OR_KILL
            && ord.dfba_filled_lots.saturating_add(sub.total_filled_lots) < ord.args.max_lots
        {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        if let Some(slot) = order_realized_pnl.get_mut(ord_idx) {
            *slot = slot.saturating_add(sub_rpnl);
        }
        if let Some(slot) = order_close_fee_micro.get_mut(ord_idx) {
            *slot = slot.saturating_add(sub_close_fee);
        }
        accumulate_hybrid_summary(&mut total_summary, &sub);
    }

    // Phase 3D (`Invention #3B`): TEE-VRF Losing-Trade Cashback Lottery
    if let Some(vrf_sig) = opt_vrf_sig {
        if market.instrument_kind == INSTRUMENT_LINEAR_PERP && !market.is_contingent_perp() {
            run_phase3d_vrf_cashback(
                market,
                primary_margin,
                maker_margins,
                vrf_sig,
                &DfbaCashbackCtx {
                    orders: &orders,
                    n_takes,
                    order_realized_pnl: &order_realized_pnl,
                    order_close_fee_micro: &order_close_fee_micro,
                },
                &mut total_summary,
            )?;
        }
    }

    // Final cumulative multi-pair borrow-cap enforcement across the entire `0x41` batch (`[G3.5-P1-4]`)
    let (_, total_inc, total_dec) = compute_batch_debt_deltas(
        global,
        primary_margin,
        pre_primary_debt,
        maker_margins,
        &pre_maker_debts,
    );
    if total_inc > 0 {
        let cur_b = global.total_borrowed_usdc_cents().saturating_sub(total_dec);
        let projected = cur_b
            .checked_add(total_inc)
            .ok_or(MeridianError::MathOverflow)?;
        if projected > global.protocol_usdc_borrow_cap_cents() {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
    }

    Ok(total_summary)
}

// ============================================================================
// GATE 5 INVENTION #6A — OPCODE `0x46` (`AtomicPairFlow`, `Flow-DFBA`)
// ============================================================================

/// Compact read-only probe result for 1 leg of `0x46` Mode 1 (`<= 3` CLOB levels + `<= 1` AMM estimate).
#[derive(Copy, Clone, Default)]
struct PairLegProbe {
    max_lots: u64,
    clob_count: usize,
    /// `(lots, per_lot_signed_outlay_micro_incl_fee)` for up to 3 scanned CLOB fills
    clob_levels: [(u64, i128); MAX_PAIR_CLOB_FILLS_PER_LEG as usize],
    /// Closed-form `pm-AMM` estimate: `(amm_cap_lots, amm_per_lot_signed_outlay_micro)`
    amm_cap_lots: u64,
    amm_per_lot_outlay: i128,
}

impl PairLegProbe {
    /// Evaluate estimated signed taker outlay (`i128` micro-USDC) for `qty_lots` strictly over
    /// the pre-scanned `<= 3` CLOB levels + closed-form `pm-AMM` estimate (zero bisection, `F-P1-2`).
    #[inline(never)]
    fn estimate_outlay_for_lots(&self, qty_lots: u64) -> Option<i128> {
        if qty_lots > self.max_lots {
            return None;
        }
        let mut rem = qty_lots;
        let mut outlay: i128 = 0;
        for &(lvl_lots, per_lot) in self.clob_levels.iter().take(self.clob_count) {
            if rem == 0 {
                break;
            }
            let take = rem.min(lvl_lots);
            outlay = outlay.saturating_add((take as i128).saturating_mul(per_lot));
            rem -= take;
        }
        if rem > 0 {
            if rem > self.amm_cap_lots {
                return None;
            }
            outlay = outlay.saturating_add((rem as i128).saturating_mul(self.amm_per_lot_outlay));
        }
        Some(outlay)
    }
}

/// Pure read-only static CLOB cursor walk for `0x46` Pass 1 (`0` bytes mutated).
#[inline(never)]
fn find_next_eligible_static_slot_readonly(
    slab: &OrderbookSlab,
    taker_is_yes_bid: bool,
    cursor: &mut StaticScanCursor,
    rpi_skips_rem: &mut u16,
) -> Option<(i64, u16, u16)> {
    if !cursor.active {
        let best_pt = if taker_is_yes_bid {
            best_ask_phys_tick(slab)
        } else {
            best_bid_phys_tick(slab)
        }?;
        cursor.phys_tick = best_pt;
        cursor.slot_idx = slab.ticks.get(best_pt as usize)?.head_slot;
        cursor.active = true;
    }

    let mut tick_guard = 0usize;
    while tick_guard <= 32 {
        tick_guard += 1;
        while cursor.slot_idx != SENTINEL_SLOT && (cursor.slot_idx as usize) < SLAB_MAX_ORDERS {
            let s_idx = cursor.slot_idx;
            let sl = slab.orders.get(s_idx as usize)?;
            if (sl.flags & ORDER_FLAG_ACTIVE) == 0 || (sl.flags & ORDER_FLAG_EVICTED_ORPHAN) != 0 {
                cursor.slot_idx = sl.next_slot;
                continue;
            }
            if (sl.flags & ORDER_FLAG_RPI) != 0 {
                if *rpi_skips_rem == 0 {
                    return None;
                }
                *rpi_skips_rem -= 1;
                cursor.slot_idx = sl.next_slot;
                continue;
            }
            return Some((
                phys_tick_to_global_tick(slab, cursor.phys_tick),
                cursor.phys_tick,
                s_idx,
            ));
        }

        let next_pt = if taker_is_yes_bid {
            next_ask_phys_tick(slab, cursor.phys_tick)
        } else {
            next_bid_phys_tick(slab, cursor.phys_tick)
        }?;
        cursor.phys_tick = next_pt;
        cursor.slot_idx = slab.ticks.get(next_pt as usize)?.head_slot;
    }
    None
}

/// `#[inline(never)]` Read-Only Pass-1 Probe for `0x46` Mode 1 (`0` bytes mutated, `F-P1-2`):
/// Scans up to `MAX_PAIR_CLOB_FILLS_PER_LEG = 3` crossing static + `OraclePegged` slots (skipping
/// `taker_prefix` STP and up to `MAX_PAIR_RPI_SKIPS = 16` RPI quotes) + closed-form `pm-AMM` capacity.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn probe_pair_leg_readonly(
    market: &MarketState,
    slab: &OrderbookSlab,
    taker_prefix: u64,
    maker_margins: &[&mut MarginAccount],
    side_is_buy: bool,
    is_no: bool,
    limit_price_bps: u16,
    max_target_lots: u64,
    live_perp_mark_micro: u64,
    now_ts_s: i64,
    stop_on_missing_maker: bool,
) -> MeridianResult<PairLegProbe> {
    let (taker_is_yes_bid, taker_is_synthetic_no, taker_limit_yes_bps) =
        canonicalize_order_side_and_price(
            market.instrument_kind,
            side_is_buy,
            is_no,
            limit_price_bps,
        )?;
    let mut probe = PairLegProbe::default();
    let mut rem_target = max_target_lots;
    let mut static_cursor = StaticScanCursor::default();
    let mut peg_cursor = PegScanCursor::default();
    let mut rpi_skips_rem: u16 = MAX_PAIR_RPI_SKIPS;
    let mut used_slots = [SENTINEL_SLOT; 8];
    let mut used_cnt = 0usize;

    let tick_sz = slab
        .header
        .tick_size_micro_usdc
        .max(market.tick_size_micro_usdc)
        .max(1) as u64;
    let fee_bps_est = (market.base_taker_fee_bps as u128)
        .saturating_add(((market.base_taker_fee_bps / 2) as u128).min(5));

    // Scan up to 3 crossing CLOB levels read-only
    let mut iter_guard = 0u16;
    while rem_target > 0
        && probe.clob_count < (MAX_PAIR_CLOB_FILLS_PER_LEG as usize)
        && iter_guard < 32
    {
        iter_guard += 1;
        let static_cand = find_next_eligible_static_slot_readonly(
            slab,
            taker_is_yes_bid,
            &mut static_cursor,
            &mut rpi_skips_rem,
        )
        .map(|(gt, pt, slot)| (gt, pt, slot, false));
        let peg_cand = best_pegged_quote_filtered_cursor_at_mark(
            market,
            slab,
            !taker_is_yes_bid,
            false,
            &mut peg_cursor,
            &mut rpi_skips_rem,
            live_perp_mark_micro,
        )
        .map(|(gt, slot)| (gt, gt.clamp(1, 9_999) as u16, slot, true));

        let best_quote = match (static_cand, peg_cand) {
            (Some(s), Some(p)) => {
                let peg_better = if taker_is_yes_bid {
                    p.0 < s.0
                } else {
                    p.0 > s.0
                };
                if peg_better {
                    Some(p)
                } else {
                    Some(s)
                }
            }
            (Some(s), None) => Some(s),
            (None, Some(p)) => Some(p),
            (None, None) => None,
        };
        let Some((global_t, exec_yes_bps, slot_idx, is_peg)) = best_quote else {
            break;
        };
        let cmp_t = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            global_t
        } else {
            global_t - slab.header.base_global_tick
        };
        let crosses = if taker_is_yes_bid {
            cmp_t <= (taker_limit_yes_bps as i64)
        } else {
            cmp_t >= (taker_limit_yes_bps as i64)
        };
        if !crosses {
            break;
        }
        let slot = slab
            .orders
            .get(slot_idx as usize)
            .copied()
            .ok_or(MeridianError::OrderNotFound)?;
        // Advance cursors read-only past this slot
        if is_peg {
            if peg_cursor.head_slot == slot_idx {
                peg_cursor.head_slot = slot.next_slot;
            }
        } else {
            static_cursor.slot_idx = slot.next_slot;
        }
        if used_slots
            .get(..used_cnt)
            .is_some_and(|s| s.contains(&slot_idx))
        {
            break;
        }
        if let Some(dst) = used_slots.get_mut(used_cnt) {
            *dst = slot_idx;
            used_cnt = used_cnt.saturating_add(1);
        }
        // Skip STP resting orders belonging to taker
        if slot.owner_margin_prefix == taker_prefix {
            continue;
        }
        // Verify maker account is present in `maker_margins`
        let maker_found = maker_margins.iter().any(|m| {
            m.margin_key_prefix() == slot.owner_margin_prefix
                && m.has_active_order_in_market(market.market_id)
        });
        if !maker_found {
            if stop_on_missing_maker {
                break;
            }
            return Err(MeridianError::MissingMakerMarginAccount);
        }
        let take = rem_target.min(slot.qty_lots);
        if take == 0 {
            continue;
        }
        let per_lot_outlay: i128 = if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            let p_yes = exec_yes_bps as i128;
            let p_no = 10_000i128 - p_yes;
            let fee_per_lot =
                crate::mul_div_u128_floor(exec_yes_bps as u128, fee_bps_est, 100) as i128;
            if side_is_buy {
                let px = if is_no { p_no } else { p_yes };
                px * 100 + fee_per_lot
            } else {
                let px = if is_no { p_no } else { p_yes };
                -(px * 100) + fee_per_lot
            }
        } else {
            let px_micro = (global_t.max(1) as u64).saturating_mul(tick_sz);
            let fee_per_lot =
                crate::mul_div_u128_floor(px_micro as u128, fee_bps_est, 10_000) as i128;
            let px_i = px_micro as i128;
            if side_is_buy {
                px_i + fee_per_lot
            } else {
                -px_i + fee_per_lot
            }
        };
        if let Some(dst) = probe.clob_levels.get_mut(probe.clob_count) {
            *dst = (take, per_lot_outlay);
            probe.clob_count = probe.clob_count.saturating_add(1);
        }
        probe.max_lots = probe.max_lots.saturating_add(take);
        rem_target -= take;
    }

    // Closed-form `pm-AMM` capacity estimate for Binary leg (zero bisection!)
    if rem_target > 0
        && market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.amm_l_eff_q64.to_i128() >= ONE_Q64
        && market.amm_yes_reserve_q64.to_i128() >= ONE_Q64
        && market.amm_no_reserve_q64.to_i128() >= ONE_Q64
    {
        let tau_rem_sec = if market.expiry_ts_s > 0 {
            (market.expiry_ts_s - now_ts_s).max(60)
        } else {
            86_400
        };
        let x_curr = market.amm_yes_reserve_q64.to_i128();
        let y_curr = market.amm_no_reserve_q64.to_i128();
        let l_eff = market.amm_l_eff_q64.to_i128();
        let delta_q64 = market.or_z_offset_q64();
        let z_inv = div_q64_floor(y_curr - x_curr, l_eff).clamp(-MAX_Z_Q64, MAX_Z_Q64);
        let z_curr = shifted_score_z_q64(x_curr, y_curr, l_eff, delta_q64);
        let f_marg_bps = if market.or_asym_fee_enabled() {
            compute_asymmetric_fee_bps(
                market.amm_f_base_bps,
                market.or_rebal_fee_bps(),
                market.or_skew_slope_bps(),
                tau_rem_sec,
                z_inv,
                z_inv,
                taker_is_yes_bid,
            )
        } else {
            compute_dynamic_fee_bps(market.amm_f_base_bps.max(10), tau_rem_sec, 0)
        };
        let f_dyn_q64 = bps_to_q64(f_marg_bps);
        let tau_taker_q64 = bps_to_q64(market.base_taker_fee_bps);
        let p_target_q64 = bps_to_q64(taker_limit_yes_bps);
        let cap_lots = if taker_is_yes_bid {
            let p_amm_ask = amm_effective_ask_price_q64(z_curr, f_dyn_q64);
            if p_amm_ask < p_target_q64 {
                let z_target =
                    amm_target_score_for_clob_ask_q64(p_target_q64, f_dyn_q64, tau_taker_q64);
                if z_target > z_curr {
                    let cap_q64 = segment_score_step_lots_q64(z_curr, z_target, l_eff);
                    (((cap_q64 >> 64).max(0)) as u64).min(rem_target)
                } else {
                    0
                }
            } else {
                0
            }
        } else {
            let p_amm_bid = amm_effective_bid_price_q64(z_curr, f_dyn_q64);
            if p_amm_bid > p_target_q64 {
                let z_target =
                    amm_target_score_for_clob_bid_q64(p_target_q64, f_dyn_q64, tau_taker_q64);
                if z_target < z_curr {
                    let cap_q64 = segment_score_step_lots_q64(z_curr, z_target, l_eff);
                    (((cap_q64 >> 64).max(0)) as u64).min(rem_target)
                } else {
                    0
                }
            } else {
                0
            }
        };
        if cap_lots > 0 {
            let mark_yes_bps = ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999);
            let avg_yes = ((mark_yes_bps as i64) + (taker_limit_yes_bps as i64)) / 2;
            let avg_px = if taker_is_synthetic_no {
                10_000 - avg_yes
            } else {
                avg_yes
            } as i128;
            let per_lot = if side_is_buy {
                avg_px * 100
            } else {
                -(avg_px * 100)
            };
            probe.amm_cap_lots = cap_lots;
            probe.amm_per_lot_outlay = per_lot;
            probe.max_lots = probe.max_lots.saturating_add(cap_lots);
        }
    }

    Ok(probe)
}

/// Helper: extract taker's current Binary total share inventory (`yes + no`) in `market_id` (`SPOT_1X` only, `G5-P2-2`).
#[inline(never)]
fn binary_inventory_for_market(margin: &MarginAccount, market_id: u16) -> i64 {
    for o in &margin.outcome_positions {
        if o.is_active != 0
            && o.market_id == market_id
            && o.leverage_mode == crate::state::LEVERAGE_MODE_SPOT_1X
        {
            return o.yes_lots.saturating_add(o.no_lots);
        }
    }
    0
}

/// Helper: extract taker's current Perp `base_lots` in `market_id`.
#[inline(never)]
fn perp_base_for_market(margin: &MarginAccount, market_id: u16) -> i64 {
    for p in &margin.perp_positions {
        if p.is_active != 0 && p.market_id == market_id {
            return p.base_lots;
        }
    }
    0
}

/// Helper: check strict per-leg de-risk predicate (`F-P0-1`, mirroring `0x40` `is_pure_perp_de_risk`).
#[inline(never)]
fn is_leg_strict_derisk(market: &MarketState, pre_oi: u64, pre_pos: i64, post_pos: i64) -> bool {
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        post_pos < pre_pos
    } else {
        market.open_interest_lots <= pre_oi
            && post_pos.unsigned_abs() < pre_pos.unsigned_abs()
            && (post_pos == 0 || post_pos.signum() == pre_pos.signum())
    }
}

/// Helper: verify Mode-2 strict inside-BBO or `±50 bps` one-sided/empty-book collar (`F-P1-1`).
#[inline(never)]
fn verify_mode2_bbo_or_50bps_collar(
    global: &GlobalConfig,
    market: &MarketState,
    slab: &OrderbookSlab,
    exec_global_tick: i64,
    live_perp_mark_micro: u64,
) -> MeridianResult<()> {
    let (best_bid, best_ask) = live_bbo_global_ticks(market, slab, live_perp_mark_micro);
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let p_yes_bps = exec_global_tick.clamp(1, 9_999) as u16;
        let mark_prob_bps =
            ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
        if p_yes_bps.abs_diff(mark_prob_bps) > 500 {
            return Err(MeridianError::InvalidTickRange);
        }
        match (best_bid, best_ask) {
            (Some(bb), Some(ba)) => {
                if exec_global_tick < bb || exec_global_tick > ba {
                    return Err(MeridianError::InvalidTickRange);
                }
            }
            _ => {
                if p_yes_bps.abs_diff(mark_prob_bps) > 50 {
                    return Err(MeridianError::InvalidTickRange);
                }
            }
        }
    } else {
        let tick_sz = slab
            .header
            .tick_size_micro_usdc
            .max(market.tick_size_micro_usdc)
            .max(1) as u64;
        let exec_px_micro = (exec_global_tick.max(1) as u64)
            .checked_mul(tick_sz)
            .ok_or(MeridianError::MathOverflow)?
            .max(1);
        if !is_perp_price_within_band_at_mark(global, market, live_perp_mark_micro, exec_px_micro) {
            return Err(MeridianError::InvalidTickRange);
        }
        match (best_bid, best_ask) {
            (Some(bb), Some(ba)) => {
                if exec_global_tick < bb || exec_global_tick > ba {
                    return Err(MeridianError::InvalidTickRange);
                }
            }
            _ => {
                let diff = exec_px_micro.abs_diff(live_perp_mark_micro) as u128;
                if diff.saturating_mul(10_000) > (live_perp_mark_micro as u128).saturating_mul(50) {
                    return Err(MeridianError::InvalidTickRange);
                }
            }
        }
    }
    Ok(())
}

struct Mode2Env<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    other_mkt: &'a MarketState,
    extra_markets: &'a [&'a MarketState],
}

struct Mode2LegArgs {
    taker_is_yes_bid: bool,
    taker_is_syn_no: bool,
    side_is_buy: bool,
    exec_tick: i64,
    qty: u64,
}

#[inline(never)]
fn run_mode2_leg(
    env: &Mode2Env<'_>,
    mkt: &mut MarketState,
    sl: &mut OrderbookSlab,
    taker: &mut MarginAccount,
    counterparty: &mut MarginAccount,
    args: &Mode2LegArgs,
    sum: &mut HybridFillSummary,
) -> MeridianResult<(i128, u64)> {
    let dfba_opts = DfbaMatchOpts {
        defer_span_and_spot: true,
        update_vwap: false,
    };
    let mut ex_buf = [env.other_mkt; 17];
    let ex = build_market_slice(env.other_mkt, env.extra_markets, &mut ex_buf);
    let pre_taker_usdc = taker.usdc_balance_micro;
    let (buyer_syn_no, seller_syn_no) = if mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        let cpty_slot = counterparty.outcome_positions.iter().find(|o| {
            o.is_active != 0
                && o.market_id == mkt.market_id
                && o.leverage_mode == crate::state::LEVERAGE_MODE_SPOT_1X
        });
        let qty_i64 = args.qty.min(i64::MAX as u64) as i64;
        if args.taker_is_yes_bid {
            let cpty_has_yes = cpty_slot.is_some_and(|o| o.yes_lots >= qty_i64);
            (args.taker_is_syn_no, !cpty_has_yes)
        } else {
            let cpty_has_no = cpty_slot.is_some_and(|o| o.no_lots >= qty_i64);
            (cpty_has_no, args.taker_is_syn_no)
        }
    } else {
        (false, false)
    };
    let (buyer, seller): (&mut MarginAccount, &mut MarginAccount) = if args.taker_is_yes_bid {
        (taker, counterparty)
    } else {
        (counterparty, taker)
    };
    let (matched, _, _, _, _, notional, _, fee_b, fee_s) = settle_dfba_pair_match_with_opts(
        env.global,
        env.now_ts_s,
        mkt,
        &mut sl.header,
        ex,
        buyer,
        seller,
        buyer_syn_no,
        seller_syn_no,
        args.exec_tick,
        args.qty,
        0,
        dfba_opts,
        sum,
    )?;
    if !matched {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    let taker_fee = if args.taker_is_yes_bid { fee_b } else { fee_s };
    let leg_outlay = if mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        -((taker.usdc_balance_micro as i128) - (pre_taker_usdc as i128))
    } else if args.side_is_buy {
        (notional as i128).saturating_add(taker_fee as i128)
    } else {
        -(notional as i128) + (taker_fee as i128)
    };
    Ok((leg_outlay, taker_fee))
}

struct PairHybridEnv<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    other_mkt: &'a MarketState,
    extra_markets: &'a [&'a MarketState],
    prior_debt_inc: u32,
    pair_cfg: PairLegExecConfig,
}

#[inline(never)]
fn run_pair_hybrid_leg(
    env: &PairHybridEnv<'_>,
    leg_mkt: &mut MarketState,
    leg_slab: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    args: &HybridTradeArgs,
) -> MeridianResult<(HybridFillSummary, u128, u64)> {
    let mut ex_buf = [env.other_mkt; 17];
    let ex = build_market_slice(env.other_mkt, env.extra_markets, &mut ex_buf);
    let (s, _, _, n, f) = execute_hybrid_trade_with_config(
        env.global,
        env.now_ts_s,
        leg_mkt,
        leg_slab,
        taker_margin,
        maker_margins,
        ex,
        args,
        env.prior_debt_inc,
        false,
        env.pair_cfg,
    )?;
    Ok((s, n, f))
}

#[inline(never)]
fn sync_and_roll_pair_leg(leg_mkt: &mut MarketState, now_ts_s: i64) {
    if leg_mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && leg_mkt.amm_l_eff_q64.to_i128() > 0
        && leg_mkt.expiry_ts_s > 0
    {
        sync_market_amm_decay(leg_mkt, now_ts_s);
    }
    maybe_roll_vwap_and_oi_window(leg_mkt, now_ts_s);
}

#[inline(never)]
fn check_pair_leg_links(
    leg_mkt: &MarketState,
    other_mkt: &MarketState,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
) -> MeridianResult<()> {
    let mut ex_buf = [other_mkt; 17];
    let ex = build_market_slice(other_mkt, extra_markets, &mut ex_buf);
    require_contingent_event_active(leg_mkt, ex, now_ts_s)?;
    require_prob_weighted_event_present(leg_mkt, ex)
}

#[inline(never)]
fn resolve_pair_leg_mark(
    global: &GlobalConfig,
    mkt: &MarketState,
    mkt_slice: &[&MarketState],
) -> u64 {
    if mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        0
    } else {
        let g_spot = (global.group_spot_price_q64[(mkt.risk_group_id as usize).min(2)].to_i128()
            >> 64)
            .max(1) as i64;
        resolve_perp_mark_micro(mkt.market_id, mkt.mark_price_q64, g_spot, mkt_slice).max(1) as u64
    }
}

#[inline(never)]
fn pair_leg_position(margin: &MarginAccount, mkt: &MarketState) -> i64 {
    if mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        binary_inventory_for_market(margin, mkt.market_id)
    } else {
        perp_base_for_market(margin, mkt.market_id)
    }
}

#[inline(never)]
fn compute_pair_leg_outlay(
    mkt: &MarketState,
    side_is_buy: bool,
    sum: &HybridFillSummary,
    notional: u128,
    fee: u64,
) -> i128 {
    if mkt.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        -(sum.usdc_delta_taker_micro as i128)
    } else if side_is_buy {
        (notional as i128).saturating_add(fee as i128)
    } else {
        -(notional as i128) + (fee as i128)
    }
}

/// Opcode `0x46`: `AtomicPairFlow` (`Gate 5 Invention #6A`, `Flow-DFBA`, `42 B` payload, Tier 4).
///
/// Atomically clears 2 distinct markets (`MarketA + MarketB`) in exact integer ratio `ratio_a : ratio_b`
/// with deferred joint SPAN Initial Margin (`{K-, K+}`), joint post-fee net outlay limit, zero leg risk,
/// and strict `< 180,000 CU` worst-case SBF execution (`F-P0-1`, `F-P1-1..4`).
///
/// Note (`#101` P2): `extra_markets.len() <= 4` (`all_mkts <= 6`), so accounts holding positions across
/// more than 6 distinct markets cannot execute `0x46`.
struct PairPreEnv<'a> {
    global: &'a GlobalConfig,
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    mode: u8,
}

struct PairFlowPreSnap {
    pre_taker_h_init: i64,
    pre_taker_req_init: i64,
    pre_taker_eq_maint: i64,
    pre_taker_eff_usdc: i64,
    pre_taker_debt: u32,
    pre_cpty_eff_usdc: i64,
    live_mark_a: u64,
    live_mark_b: u64,
    pre_oi_a: u64,
    pre_oi_b: u64,
    pre_pos_a: i64,
    pre_pos_b: i64,
    pre_maker_debts: [u32; MAX_PAIR_MAKER_ACCOUNTS],
    pre_maker_perp_a: [i64; MAX_PAIR_MAKER_ACCOUNTS],
    pre_maker_perp_b: [i64; MAX_PAIR_MAKER_ACCOUNTS],
}

#[inline(never)]
fn validate_atomic_pair_flow_args(
    global: &GlobalConfig,
    now_ts_s: i64,
    market_a: &MarketState,
    market_b: &MarketState,
    taker_margin: &MarginAccount,
    maker_margins: &[&mut MarginAccount],
    args: &AtomicPairFlowArgs,
) -> MeridianResult<(u64, u64)> {
    let mode = args.mode;
    let flags = args.flags;
    let ratio_a = args.ratio_a as u64;
    let ratio_b = args.ratio_b as u64;
    let min_bundles = args.min_bundles;
    let max_bundles = args.max_bundles;
    let max_net_debit = args.max_net_debit_per_bundle_micro;

    if mode > PAIR_MODE_BILATERAL_FLOW_CROSS
        || (flags & !PAIR_VALID_FLAGS_MASK) != 0
        || ((flags & PAIR_FLAG_STOP_ON_MISSING_MAKER) != 0 && mode != PAIR_MODE_PROPORTIONAL_FLOW)
        || args.side_a > 1
        || args.is_no_a > 1
        || args.side_b > 1
        || args.is_no_b > 1
        || ratio_a == 0
        || ratio_b == 0
        || min_bundles == 0
        || max_bundles < min_bundles
        || ((mode == PAIR_MODE_EXACT_FOK || mode == PAIR_MODE_BILATERAL_FLOW_CROSS)
            && min_bundles != max_bundles)
        || ((flags & PAIR_FLAG_ENFORCE_NET_LIMIT) == 0 && max_net_debit != 0)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let max_lots_a = max_bundles
        .checked_mul(ratio_a)
        .ok_or(MeridianError::MathOverflow)?;
    let max_lots_b = max_bundles
        .checked_mul(ratio_b)
        .ok_or(MeridianError::MathOverflow)?;
    if max_lots_a > crate::oracle::MAX_ORDER_LOTS || max_lots_b > crate::oracle::MAX_ORDER_LOTS {
        return Err(MeridianError::MathOverflow);
    }
    if maker_margins.len() > MAX_PAIR_MAKER_ACCOUNTS {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
        let Some(cpty) = maker_margins.first() else {
            return Err(MeridianError::InvalidLeverageParameters);
        };
        if maker_margins.len() != 1 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        if taker_margin.owner == cpty.owner
            || taker_margin.margin_key_prefix() == cpty.margin_key_prefix()
        {
            return Err(MeridianError::DuplicateAccountAlias);
        }
    }
    if (global.global_pause_flags & (PAUSE_FLAG_CANCEL_ONLY | PAUSE_FLAG_NEW_ORDERS)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market_a.market_id == market_b.market_id {
        return Err(MeridianError::DuplicateAccountAlias);
    }
    if market_a.market_status != MARKET_STATUS_ACTIVE
        || market_b.market_status != MARKET_STATUS_ACTIVE
        || (market_a.expiry_ts_s > 0 && now_ts_s >= market_a.expiry_ts_s)
        || (market_b.expiry_ts_s > 0 && now_ts_s >= market_b.expiry_ts_s)
        || market_a.dcr_state != crate::state::DCR_STATE_UNRESOLVED
        || market_b.dcr_state != crate::state::DCR_STATE_UNRESOLVED
    {
        return Err(MeridianError::MarketNotActive);
    }
    if market_a.is_micro_pyth_unsynced() || market_b.is_micro_pyth_unsynced() {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    if market_a.is_micro_slab_pre_grad() || market_b.is_micro_slab_pre_grad() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    Ok((max_lots_a, max_lots_b))
}

#[inline(never)]
fn prepare_atomic_pair_flow_prechecks(
    env: &PairPreEnv<'_>,
    market_a: &MarketState,
    market_b: &MarketState,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
) -> MeridianResult<PairFlowPreSnap> {
    let mut all_buf = [market_a; 17];
    let mkt_slice = build_pair_market_slice(market_a, market_b, env.extra_markets, &mut all_buf);

    if taker_margin
        .bound_pre_grad_micro_market_id(mkt_slice)
        .is_some()
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    for m in maker_margins.iter() {
        if m.bound_pre_grad_micro_market_id(mkt_slice).is_some() {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    verify_complete_active_markets_with_anomaly(taker_margin, mkt_slice, true)?;
    clear_expired_anomaly_profit_slots(taker_margin, mkt_slice, env.now_ts_s);
    if env.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
        let cpty = maker_margins
            .get_mut(0)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        verify_complete_active_markets_with_anomaly(cpty, mkt_slice, true)?;
        clear_expired_anomaly_profit_slots(cpty, mkt_slice, env.now_ts_s);
    }

    check_pair_leg_links(market_a, market_b, env.extra_markets, env.now_ts_s)?;
    check_pair_leg_links(market_b, market_a, env.extra_markets, env.now_ts_s)?;

    let (pre_taker_h_init, pre_taker_req_init, pre_taker_eq_maint) =
        if env.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
            (i64::MAX, 0i64, 0i64)
        } else {
            let (pre_h_i, _, r_i, _) = evaluate_margin_account_span_health_with_markets(
                env.global,
                taker_margin,
                mkt_slice,
                env.now_ts_s,
                false,
            );
            let eq_m = if pre_h_i < 10_000 {
                let (_, eq, _, _) = evaluate_margin_account_span_health_with_markets(
                    env.global,
                    taker_margin,
                    mkt_slice,
                    env.now_ts_s,
                    true,
                );
                eq
            } else {
                0
            };
            (pre_h_i, r_i, eq_m)
        };

    let live_mark_a = resolve_pair_leg_mark(env.global, market_a, mkt_slice);
    let live_mark_b = resolve_pair_leg_mark(env.global, market_b, mkt_slice);
    let pre_pos_a = pair_leg_position(taker_margin, market_a);
    let pre_pos_b = pair_leg_position(taker_margin, market_b);
    let pre_cpty_eff_usdc = if env.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
        maker_margins.first().map_or(0, |c| {
            c.effective_usdc_for_spot_backing(c.usdc_balance_micro)
        })
    } else {
        0
    };

    let mut pre_maker_debts = [0u32; MAX_PAIR_MAKER_ACCOUNTS];
    let mut pre_maker_perp_a = [0i64; MAX_PAIR_MAKER_ACCOUNTS];
    let mut pre_maker_perp_b = [0i64; MAX_PAIR_MAKER_ACCOUNTS];
    for (idx, m) in maker_margins.iter().enumerate() {
        if let Some(d) = pre_maker_debts.get_mut(idx) {
            *d = m.realized_borrowed_usdc_cents();
        }
        if market_a.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
            if let Some(pa) = pre_maker_perp_a.get_mut(idx) {
                *pa = perp_base_for_market(m, market_a.market_id);
            }
        }
        if market_b.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
            if let Some(pb) = pre_maker_perp_b.get_mut(idx) {
                *pb = perp_base_for_market(m, market_b.market_id);
            }
        }
    }

    Ok(PairFlowPreSnap {
        pre_taker_h_init,
        pre_taker_req_init,
        pre_taker_eq_maint,
        pre_taker_eff_usdc: taker_margin
            .effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro),
        pre_taker_debt: taker_margin.realized_borrowed_usdc_cents(),
        pre_cpty_eff_usdc,
        live_mark_a,
        live_mark_b,
        pre_oi_a: market_a.open_interest_lots,
        pre_oi_b: market_b.open_interest_lots,
        pre_pos_a,
        pre_pos_b,
        pre_maker_debts,
        pre_maker_perp_a,
        pre_maker_perp_b,
    })
}

struct PairSelectKCtx {
    now_ts_s: i64,
    max_lots_a: u64,
    max_lots_b: u64,
    live_mark_a: u64,
    live_mark_b: u64,
}

#[inline(never)]
fn select_pair_flow_k_star(
    market_a: &MarketState,
    slab_a: &OrderbookSlab,
    market_b: &MarketState,
    slab_b: &OrderbookSlab,
    taker_prefix: u64,
    maker_margins: &[&mut MarginAccount],
    args_and_ctx: (&AtomicPairFlowArgs, &PairSelectKCtx),
) -> MeridianResult<u64> {
    let (args, ctx) = args_and_ctx;
    let ratio_a = args.ratio_a as u64;
    let ratio_b = args.ratio_b as u64;
    if ratio_a == 0 || ratio_b == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let min_bundles = args.min_bundles;
    let max_bundles = args.max_bundles;
    let stop_missing = (args.flags & PAIR_FLAG_STOP_ON_MISSING_MAKER) != 0;
    let probe_a = probe_pair_leg_readonly(
        market_a,
        slab_a,
        taker_prefix,
        maker_margins,
        args.side_a != 0,
        args.is_no_a != 0,
        args.limit_price_a_bps,
        ctx.max_lots_a,
        ctx.live_mark_a,
        ctx.now_ts_s,
        stop_missing,
    )?;
    let probe_b = probe_pair_leg_readonly(
        market_b,
        slab_b,
        taker_prefix,
        maker_margins,
        args.side_b != 0,
        args.is_no_b != 0,
        args.limit_price_b_bps,
        ctx.max_lots_b,
        ctx.live_mark_b,
        ctx.now_ts_s,
        stop_missing,
    )?;
    let k_0 = max_bundles
        .min(probe_a.max_lots / ratio_a)
        .min(probe_b.max_lots / ratio_b);
    if k_0 < min_bundles {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    if (args.flags & PAIR_FLAG_ENFORCE_NET_LIMIT) == 0 {
        return Ok(k_0);
    }
    let limit_i128 = args.max_net_debit_per_bundle_micro as i128;
    let feasible = |k: u64| -> bool {
        if k < min_bundles {
            return false;
        }
        let Some(oa) = probe_a.estimate_outlay_for_lots(k * ratio_a) else {
            return false;
        };
        let Some(ob) = probe_b.estimate_outlay_for_lots(k * ratio_b) else {
            return false;
        };
        oa.saturating_add(ob) <= (k as i128).saturating_mul(limit_i128)
    };
    if feasible(k_0) {
        return Ok(k_0);
    }
    let k_1 = ((k_0 * 3) / 4).max(min_bundles);
    if k_1 < k_0 && feasible(k_1) {
        return Ok(k_1);
    }
    let k_2 = (k_0 / 2).max(min_bundles);
    if k_2 < k_1 && feasible(k_2) {
        return Ok(k_2);
    }
    if k_2 == min_bundles && feasible(min_bundles) {
        return Ok(min_bundles);
    }
    Err(MeridianError::InsufficientVaultLiquidity)
}

struct PairExecCtx<'a> {
    args: &'a AtomicPairFlowArgs,
    target_a: u64,
    target_b: u64,
    exec_b_first: bool,
    live_mark_a: u64,
    live_mark_b: u64,
    pre_maker_debts: &'a [u32; MAX_PAIR_MAKER_ACCOUNTS],
}

#[inline(never)]
fn exec_pair_flow_mode2(
    env: &PairPreEnv<'_>,
    legs: (
        &mut MarketState,
        &mut OrderbookSlab,
        &mut MarketState,
        &mut OrderbookSlab,
    ),
    taker_margin: &mut MarginAccount,
    cpty: &mut MarginAccount,
    ctx: &PairExecCtx<'_>,
) -> MeridianResult<(HybridFillSummary, HybridFillSummary, i128, i128, u64)> {
    let (market_a, slab_a, market_b, slab_b) = legs;
    let (a_is_yes_bid, a_is_syn_no, a_canon_bps) = canonicalize_order_side_and_price(
        market_a.instrument_kind,
        ctx.args.side_a != 0,
        ctx.args.is_no_a != 0,
        ctx.args.limit_price_a_bps,
    )?;
    let (b_is_yes_bid, b_is_syn_no, b_canon_bps) = canonicalize_order_side_and_price(
        market_b.instrument_kind,
        ctx.args.side_b != 0,
        ctx.args.is_no_b != 0,
        ctx.args.limit_price_b_bps,
    )?;
    let exec_tick_a = if market_a.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        a_canon_bps as i64
    } else {
        slab_a.header.base_global_tick + (a_canon_bps as i64)
    };
    let exec_tick_b = if market_b.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        b_canon_bps as i64
    } else {
        slab_b.header.base_global_tick + (b_canon_bps as i64)
    };
    verify_mode2_bbo_or_50bps_collar(env.global, market_a, slab_a, exec_tick_a, ctx.live_mark_a)?;
    verify_mode2_bbo_or_50bps_collar(env.global, market_b, slab_b, exec_tick_b, ctx.live_mark_b)?;

    let mut sum_a = HybridFillSummary::default();
    let mut sum_b = HybridFillSummary::default();
    let cfg_a = Mode2LegArgs {
        taker_is_yes_bid: a_is_yes_bid,
        taker_is_syn_no: a_is_syn_no,
        side_is_buy: ctx.args.side_a != 0,
        exec_tick: exec_tick_a,
        qty: ctx.target_a,
    };
    let cfg_b = Mode2LegArgs {
        taker_is_yes_bid: b_is_yes_bid,
        taker_is_syn_no: b_is_syn_no,
        side_is_buy: ctx.args.side_b != 0,
        exec_tick: exec_tick_b,
        qty: ctx.target_b,
    };
    let (m1, sl1, sum1, cfg1, m2, sl2, sum2, cfg2) = if ctx.exec_b_first {
        (
            market_b, slab_b, &mut sum_b, &cfg_b, market_a, slab_a, &mut sum_a, &cfg_a,
        )
    } else {
        (
            market_a, slab_a, &mut sum_a, &cfg_a, market_b, slab_b, &mut sum_b, &cfg_b,
        )
    };
    let (o1, f1) = run_mode2_leg(
        &Mode2Env {
            global: env.global,
            now_ts_s: env.now_ts_s,
            other_mkt: &*m2,
            extra_markets: env.extra_markets,
        },
        m1,
        sl1,
        taker_margin,
        cpty,
        cfg1,
        sum1,
    )?;
    let (o2, f2) = run_mode2_leg(
        &Mode2Env {
            global: env.global,
            now_ts_s: env.now_ts_s,
            other_mkt: &*m1,
            extra_markets: env.extra_markets,
        },
        m2,
        sl2,
        taker_margin,
        cpty,
        cfg2,
        sum2,
    )?;
    let (oa, fa, ob, fb) = if ctx.exec_b_first {
        (o2, f2, o1, f1)
    } else {
        (o1, f1, o2, f2)
    };
    Ok((sum_a, sum_b, oa, ob, fa.saturating_add(fb)))
}

#[inline(never)]
fn exec_pair_flow_modes01(
    env: &PairPreEnv<'_>,
    legs: (
        &mut MarketState,
        &mut OrderbookSlab,
        &mut MarketState,
        &mut OrderbookSlab,
    ),
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    ctx: &PairExecCtx<'_>,
) -> MeridianResult<(HybridFillSummary, HybridFillSummary, i128, i128, u64)> {
    let (market_a, slab_a, market_b, slab_b) = legs;
    let pair_cfg = PairLegExecConfig {
        defer_taker_margin_checks: true,
        max_clob_fills: MAX_PAIR_CLOB_FILLS_PER_LEG,
        max_rpi_skips: MAX_PAIR_RPI_SKIPS,
    };
    let args_a = HybridTradeArgs {
        side: ctx.args.side_a,
        is_no: ctx.args.is_no_a,
        limit_price_bps: ctx.args.limit_price_a_bps,
        max_lots: ctx.target_a,
        tif: TIF_FILL_OR_KILL,
    };
    let args_b = HybridTradeArgs {
        side: ctx.args.side_b,
        is_no: ctx.args.is_no_b,
        limit_price_bps: ctx.args.limit_price_b_bps,
        max_lots: ctx.target_b,
        tif: TIF_FILL_OR_KILL,
    };
    let (m1, sl1, a1, m2, sl2, a2) = if ctx.exec_b_first {
        (market_b, slab_b, &args_b, market_a, slab_a, &args_a)
    } else {
        (market_a, slab_a, &args_a, market_b, slab_b, &args_b)
    };
    let (s1, n1, f1) = run_pair_hybrid_leg(
        &PairHybridEnv {
            global: env.global,
            now_ts_s: env.now_ts_s,
            other_mkt: &*m2,
            extra_markets: env.extra_markets,
            prior_debt_inc: 0,
            pair_cfg,
        },
        m1,
        sl1,
        taker_margin,
        maker_margins,
        a1,
    )?;
    let mut maker_inc_leg1 = 0u32;
    for (m, &pre_d) in maker_margins.iter().zip(ctx.pre_maker_debts.iter()) {
        maker_inc_leg1 =
            maker_inc_leg1.saturating_add(m.realized_borrowed_usdc_cents().saturating_sub(pre_d));
    }
    let (s2, n2, f2) = run_pair_hybrid_leg(
        &PairHybridEnv {
            global: env.global,
            now_ts_s: env.now_ts_s,
            other_mkt: &*m1,
            extra_markets: env.extra_markets,
            prior_debt_inc: maker_inc_leg1,
            pair_cfg,
        },
        m2,
        sl2,
        taker_margin,
        maker_margins,
        a2,
    )?;
    let (sum_a, not_a, fee_a, m_a_ref, sum_b, not_b, fee_b, m_b_ref) = if ctx.exec_b_first {
        (s2, n2, f2, &*m2, s1, n1, f1, &*m1)
    } else {
        (s1, n1, f1, &*m1, s2, n2, f2, &*m2)
    };
    let outlay_a = compute_pair_leg_outlay(m_a_ref, ctx.args.side_a != 0, &sum_a, not_a, fee_a);
    let outlay_b = compute_pair_leg_outlay(m_b_ref, ctx.args.side_b != 0, &sum_b, not_b, fee_b);
    Ok((
        sum_a,
        sum_b,
        outlay_a,
        outlay_b,
        fee_a.saturating_add(fee_b),
    ))
}

struct PairPostCtx<'a> {
    snap: &'a PairFlowPreSnap,
    total_taker_fees_micro: u64,
}

#[inline(never)]
fn verify_atomic_pair_flow_post(
    env: &PairPreEnv<'_>,
    markets_ab: (&MarketState, &MarketState),
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    ctx: &PairPostCtx<'_>,
) -> MeridianResult<()> {
    let (market_a, market_b) = markets_ab;
    let snap = ctx.snap;

    taker_margin.sync_active_masks();
    for m in maker_margins.iter_mut() {
        m.sync_active_masks();
    }

    let mut all_post_buf = [market_a; 17];
    let mkt_post =
        build_pair_market_slice(market_a, market_b, env.extra_markets, &mut all_post_buf);

    let mut total_debt_inc = taker_margin
        .realized_borrowed_usdc_cents()
        .saturating_sub(snap.pre_taker_debt);
    let mut total_debt_dec = snap
        .pre_taker_debt
        .saturating_sub(taker_margin.realized_borrowed_usdc_cents());
    for (m, &pre_d) in maker_margins.iter().zip(snap.pre_maker_debts.iter()) {
        let post_d = m.realized_borrowed_usdc_cents();
        total_debt_inc = total_debt_inc.saturating_add(post_d.saturating_sub(pre_d));
        total_debt_dec = total_debt_dec.saturating_add(pre_d.saturating_sub(post_d));
    }
    if total_debt_inc > total_debt_dec {
        env.global
            .check_borrow_cap_delta(0, total_debt_inc - total_debt_dec)?;
    }

    let post_taker_eff_usdc =
        taker_margin.effective_usdc_for_spot_backing(taker_margin.usdc_balance_micro);
    if post_taker_eff_usdc < 0
        && post_taker_eff_usdc < snap.pre_taker_eff_usdc
        && conservative_net_spot_collateral_micro(
            env.global,
            post_taker_eff_usdc,
            taker_margin.sol_lamports,
            taker_margin.jitosol_lamports,
            false,
        ) < 0
    {
        return Err(MeridianError::InsufficientMargin);
    }

    let (post_h_init, post_eq_init, post_req_init, _) =
        evaluate_margin_account_span_health_with_markets(
            env.global,
            taker_margin,
            mkt_post,
            env.now_ts_s,
            false,
        );

    if env.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
        if post_h_init < 10_000 || post_eq_init <= 0 {
            return Err(MeridianError::InsufficientMargin);
        }
        let cpty = maker_margins
            .first()
            .map(|m| &**m)
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        let post_cpty_eff = cpty.effective_usdc_for_spot_backing(cpty.usdc_balance_micro);
        if post_cpty_eff < 0
            && post_cpty_eff < snap.pre_cpty_eff_usdc
            && conservative_net_spot_collateral_micro(
                env.global,
                post_cpty_eff,
                cpty.sol_lamports,
                cpty.jitosol_lamports,
                false,
            ) < 0
        {
            return Err(MeridianError::InsufficientMargin);
        }
        let (ch_init, ceq_init, _, _) = evaluate_margin_account_span_health_with_markets(
            env.global,
            cpty,
            mkt_post,
            env.now_ts_s,
            false,
        );
        if ch_init < 10_000 || ceq_init <= 0 {
            return Err(MeridianError::InsufficientMargin);
        }
    } else {
        if post_h_init < 10_000 {
            if snap.pre_taker_h_init >= 10_000 {
                return Err(MeridianError::InsufficientMargin);
            }
            let post_pos_a = pair_leg_position(taker_margin, market_a);
            let post_pos_b = pair_leg_position(taker_margin, market_b);
            let strict_both_legs =
                is_leg_strict_derisk(market_a, snap.pre_oi_a, snap.pre_pos_a, post_pos_a)
                    && is_leg_strict_derisk(market_b, snap.pre_oi_b, snap.pre_pos_b, post_pos_b);
            let (_, post_eq_maint, _, _) = evaluate_margin_account_span_health_with_markets(
                env.global,
                taker_margin,
                mkt_post,
                env.now_ts_s,
                true,
            );
            let fees_i64 = ctx.total_taker_fees_micro.min(i64::MAX as u64) as i64;
            let eq_preserved = post_eq_maint >= snap.pre_taker_eq_maint.saturating_sub(fees_i64);
            if !(post_req_init < snap.pre_taker_req_init
                && post_eq_init > 0
                && eq_preserved
                && strict_both_legs)
            {
                return Err(MeridianError::InsufficientMargin);
            }
        }

        for (idx, m) in maker_margins.iter().enumerate() {
            let post_a = if market_a.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
                perp_base_for_market(m, market_a.market_id)
            } else {
                0
            };
            let post_b = if market_b.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
                perp_base_for_market(m, market_b.market_id)
            } else {
                0
            };
            let pre_a = snap.pre_maker_perp_a.get(idx).copied().unwrap_or(0);
            let pre_b = snap.pre_maker_perp_b.get(idx).copied().unwrap_or(0);
            let touched_a =
                market_a.instrument_kind != INSTRUMENT_BINARY_OUTCOME && post_a != pre_a;
            let touched_b =
                market_b.instrument_kind != INSTRUMENT_BINARY_OUTCOME && post_b != pre_b;
            if touched_a || touched_b {
                let (mh, meq, _, _) = evaluate_margin_account_span_health_with_markets(
                    env.global,
                    m,
                    mkt_post,
                    env.now_ts_s,
                    true,
                );
                if mh < 10_000 || meq <= 0 {
                    return Err(MeridianError::InsufficientMargin);
                }
            }
        }
    }
    Ok(())
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn execute_atomic_pair_flow(
    global: &GlobalConfig,
    now_ts_s: i64,
    market_a: &mut MarketState,
    slab_a: &mut OrderbookSlab,
    market_b: &mut MarketState,
    slab_b: &mut OrderbookSlab,
    taker_margin: &mut MarginAccount,
    maker_margins: &mut [&mut MarginAccount],
    extra_markets: &[&MarketState],
    args: &AtomicPairFlowArgs,
) -> MeridianResult<AtomicPairFlowSummary> {
    if extra_markets.len() > MAX_PAIR_EXTRA_MARKETS {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let (max_lots_a, max_lots_b) = validate_atomic_pair_flow_args(
        global,
        now_ts_s,
        market_a,
        market_b,
        taker_margin,
        maker_margins,
        args,
    )?;

    sync_and_roll_pair_leg(market_a, now_ts_s);
    sync_and_roll_pair_leg(market_b, now_ts_s);

    let env = PairPreEnv {
        global,
        now_ts_s,
        extra_markets,
        mode: args.mode,
    };
    let snap =
        prepare_atomic_pair_flow_prechecks(&env, market_a, market_b, taker_margin, maker_margins)?;

    let exec_b_first = if market_a.is_prob_weighted_equation()
        && market_a.equation_linked_event_mkt_id() == market_b.market_id
    {
        true
    } else if market_b.is_prob_weighted_equation()
        && market_b.equation_linked_event_mkt_id() == market_a.market_id
    {
        false
    } else {
        market_b.instrument_kind == INSTRUMENT_BINARY_OUTCOME
            && args.side_b == 0
            && market_a.instrument_kind == INSTRUMENT_BINARY_OUTCOME
            && args.side_a == 1
    };

    let k_star: u64 = if args.mode == PAIR_MODE_PROPORTIONAL_FLOW {
        select_pair_flow_k_star(
            market_a,
            slab_a,
            market_b,
            slab_b,
            taker_margin.margin_key_prefix(),
            maker_margins,
            (
                args,
                &PairSelectKCtx {
                    now_ts_s,
                    max_lots_a,
                    max_lots_b,
                    live_mark_a: snap.live_mark_a,
                    live_mark_b: snap.live_mark_b,
                },
            ),
        )?
    } else {
        args.max_bundles
    };

    let target_a = k_star
        .checked_mul(args.ratio_a as u64)
        .ok_or(MeridianError::MathOverflow)?;
    let target_b = k_star
        .checked_mul(args.ratio_b as u64)
        .ok_or(MeridianError::MathOverflow)?;

    let exec_ctx = PairExecCtx {
        args,
        target_a,
        target_b,
        exec_b_first,
        live_mark_a: snap.live_mark_a,
        live_mark_b: snap.live_mark_b,
        pre_maker_debts: &snap.pre_maker_debts,
    };
    let (sum_a, sum_b, outlay_a, outlay_b, total_taker_fees_micro) =
        if args.mode == PAIR_MODE_BILATERAL_FLOW_CROSS {
            let cpty = maker_margins
                .get_mut(0)
                .ok_or(MeridianError::InvalidLeverageParameters)?;
            exec_pair_flow_mode2(
                &env,
                (market_a, slab_a, market_b, slab_b),
                taker_margin,
                cpty,
                &exec_ctx,
            )?
        } else {
            exec_pair_flow_modes01(
                &env,
                (market_a, slab_a, market_b, slab_b),
                taker_margin,
                maker_margins,
                &exec_ctx,
            )?
        };

    if sum_a.total_filled_lots != target_a || sum_b.total_filled_lots != target_b {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    let net_outlay_i128 = outlay_a.saturating_add(outlay_b);
    if (args.flags & PAIR_FLAG_ENFORCE_NET_LIMIT) != 0 {
        let max_allowed =
            (k_star as i128).saturating_mul(args.max_net_debit_per_bundle_micro as i128);
        if net_outlay_i128 > max_allowed {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
    }

    verify_atomic_pair_flow_post(
        &env,
        (market_a, market_b),
        taker_margin,
        maker_margins,
        &PairPostCtx {
            snap: &snap,
            total_taker_fees_micro,
        },
    )?;

    Ok(AtomicPairFlowSummary {
        bundles_filled: k_star,
        leg_a: sum_a,
        leg_b: sum_b,
        net_outlay_micro: net_outlay_i128.clamp(i64::MIN as i128, i64::MAX as i128) as i64,
    })
}
