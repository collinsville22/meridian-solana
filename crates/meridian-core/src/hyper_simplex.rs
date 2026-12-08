//! MERIDIAN Hyper-Simplex (`2–64` Outcomes, `4,096 B` Market PDA, `1,152 B` Position PDA).
//!
//! Physical Inventory-Backed Micro-Share LMSR with:
//! - 1-tx atomic creation (`~0.0294 SOL` for 64 outcomes vs `33.3 SOL` / `468 txs` for 36 slabs)
//! - Exact conservation invariant: `pool_yes_micro[j] + sum_users(yes_micro[j] + locked_yes_micro[j]) == total_minted_micro_sets`
//! - $O(1)$ `Buy/Sell NO_i` with automatic NegRisk complete-set merge inside the same tx
//! - Zero-dilution proportional LP deposit & provably safe LP withdrawal
//! - Mid-event outcome elimination (`eliminated_mask |= 1 << k`) unlocking instant `NO_k` auto-merge
//! - Shared `GlobalConfig::insurance_vault` custody (no per-market SPL ATA)

use meridian_math::{
    active_outcome_count, compute_lmsr_reciprocal, div_q64_floor, is_outcome_active,
    lmsr_cost_and_prices_bps_with_inv, lmsr_min_subsidy_micro, lmsr_prices_bps,
    lmsr_quote_buy_no_with_inv, lmsr_quote_buy_yes_with_inv, lmsr_quote_sell_no_with_inv,
    lmsr_quote_sell_yes_with_inv, mul_div_ceil_q64, mul_div_floor_q64, mul_q64_floor, AlignedI128,
    HYPER_SIMPLEX_MAX_OUTCOMES, HYPER_SIMPLEX_MIN_OUTCOMES, MAX_LMSR_B_MICRO_Q64,
    MIN_LMSR_B_MICRO_Q64,
};

use crate::error::{MeridianError, MeridianResult};
use crate::oracle::{BOND_CUSTODY_MARGIN, BOND_CUSTODY_NONE, DCR_FAST_TRACK_WINDOW_SEC};
use crate::payloads::{
    HyperSimplexLpArgs, HyperSimplexTradeArgs, InitHyperSimplexArgs, RedeemHyperSimplexArgs,
    ResolveHyperSimplexArgs, HYPER_RESOLVE_DCR_CHALLENGE, HYPER_RESOLVE_DCR_FINALIZE,
    HYPER_RESOLVE_DCR_PROPOSE, HYPER_RESOLVE_ELIMINATE_OUTCOME, HYPER_RESOLVE_EMERGENCY_VOID,
    HYPER_RESOLVE_PYTH_RANGE,
};
use crate::state::{
    GlobalConfig, HyperSimplexMarket, HyperSimplexPosition, MarginAccount,
    DCR_STATE_CIRCUIT_BREAKER_FROZEN, DCR_STATE_FAST_TRACK_PENDING, DCR_STATE_FINALIZED,
    DCR_STATE_UNRESOLVED, HYPER_FLAG_BOND_SLASHED, HYPER_FLAG_EMERGENCY_VOIDED,
    HYPER_WINNER_EMERGENCY_VOID, HYPER_WINNER_UNRESOLVED, MARKET_STATUS_ACTIVE,
    MARKET_STATUS_FROZEN_DISPUTE, MARKET_STATUS_RESOLVED, MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC,
    MICRO_EMERGENCY_VOID_DCR_GRACE_S, MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S,
    MICRO_EMERGENCY_VOID_PYTH_GRACE_S, MICRO_MAX_EXPIRY_OFFSET_S, MICRO_MIN_EXPIRY_OFFSET_S,
    PAUSE_FLAG_CANCEL_ONLY, PAUSE_FLAG_NEW_ORDERS, RESOLUTION_NON_PARAMETRIC_DCR,
    RESOLUTION_PARAMETRIC_PYTH,
};

/// Result summary for `ExecuteHyperSimplexTrade` (`0x48`).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct HyperTradeSummary {
    pub qty_micro: u64,
    pub trade_usdc_micro: u64,
    pub fee_micro: u64,
    pub auto_merged_micro: u64,
    pub post_prob_bps: u16,
}

/// Auto-merge complete sets (`min_{j in A} pos.yes_micro[j]`) on `pos` directly into `margin.usdc_balance_micro`.
/// Preserves exact inventory conservation across all active outcomes.
#[inline(never)]
pub fn auto_merge_hyper_position(
    market: &mut HyperSimplexMarket,
    pos: &mut HyperSimplexPosition,
    margin: &mut MarginAccount,
) -> MeridianResult<u64> {
    let n = (market.n_outcomes as usize).min(HYPER_SIMPLEX_MAX_OUTCOMES);
    if n < HYPER_SIMPLEX_MIN_OUTCOMES {
        return Ok(0);
    }
    let mut min_yes: u64 = u64::MAX;
    let mut active_cnt = 0usize;
    for (j, &ym) in pos.yes_micro.iter().enumerate().take(n) {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            if ym < min_yes {
                min_yes = ym;
            }
            active_cnt = active_cnt.saturating_add(1);
        }
    }
    if active_cnt == 0 || min_yes == 0 || min_yes == u64::MAX {
        return Ok(0);
    }
    if market.total_minted_micro_sets < min_yes {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    let credit_i64 = i64::try_from(min_yes).map_err(|_| MeridianError::MathOverflow)?;
    let next_usdc = margin
        .usdc_balance_micro
        .checked_add(credit_i64)
        .ok_or(MeridianError::MathOverflow)?;

    for (j, ym) in pos.yes_micro.iter_mut().enumerate().take(n) {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            *ym -= min_yes;
        }
    }
    market.total_minted_micro_sets -= min_yes;
    margin.usdc_balance_micro = next_usdc;
    pos.sync_active_mask(n);
    Ok(min_yes)
}

/// Ensure `HyperSimplexPosition` is initialized and bound to `(event_id, owner, subaccount_id)`.
#[inline(never)]
pub fn ensure_hyper_position_bound(
    pos: &mut HyperSimplexPosition,
    event_id: u32,
    margin: &MarginAccount,
    subaccount_id: u16,
    bump: u8,
) -> MeridianResult<()> {
    if pos.owner == [0u8; 32] && pos.event_id == 0 {
        pos.discriminator = crate::DISC_HYPER_SIMPLEX_POSITION;
        pos.owner = margin.owner;
        pos.margin_key_prefix = margin.margin_key_prefix();
        pos.event_id = event_id;
        pos.subaccount_id = subaccount_id;
        pos.bump = bump;
        return Ok(());
    }
    if pos.discriminator != crate::DISC_HYPER_SIMPLEX_POSITION
        || pos.event_id != event_id
        || pos.owner != margin.owner
        || pos.subaccount_id != subaccount_id
    {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if pos.margin_key_prefix == 0 {
        pos.margin_key_prefix = margin.margin_key_prefix();
    }
    Ok(())
}

/// Opcode `0x06`: `InitHyperSimplexMarket` — Atomically creates a `2..=64` outcome
/// `HyperSimplexMarket` in 1 transaction (`4,096 B`, `~0.0294 SOL`), funding the initial
/// inventory-backed LMSR pool and crediting LP shares into `creator_pos`.
#[allow(clippy::too_many_arguments)]
pub fn init_hyper_simplex_market(
    global: &mut GlobalConfig,
    market: &mut HyperSimplexMarket,
    creator_margin: &mut MarginAccount,
    creator_pos: &mut HyperSimplexPosition,
    now_ts_s: i64,
    args: &InitHyperSimplexArgs,
    optional_strikes: &[(u64, u64)],
    pos_bump: u8,
) -> MeridianResult<()> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if args.event_id == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let n = args.n_outcomes as usize;
    if !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n) {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.resolution_kind != RESOLUTION_PARAMETRIC_PYTH
        && args.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.taker_fee_bps > 500 || args.lp_fee_share_bps > 10_000 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.expiry_ts_s <= now_ts_s.saturating_add(MICRO_MIN_EXPIRY_OFFSET_S)
        || args.expiry_ts_s > now_ts_s.saturating_add(MICRO_MAX_EXPIRY_OFFSET_S)
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let b_q64 = (args.initial_b_micro as i128) << 64;
    if !(MIN_LMSR_B_MICRO_Q64..=MAX_LMSR_B_MICRO_Q64).contains(&b_q64) {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let min_subsidy =
        lmsr_min_subsidy_micro(n, b_q64).ok_or(MeridianError::InvalidLeverageParameters)?;
    if args.initial_subsidy_micro < min_subsidy {
        return Err(MeridianError::InsufficientMargin);
    }

    // Validate contiguous non-overlapping range partition for Pyth Parametric Hyper-Simplex
    if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
        if args.pyth_lazer_feed_id == 0 || optional_strikes.len() != n {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let first_lo = optional_strikes.first().map_or(1, |s| s.0);
        let last_hi = optional_strikes.last().map_or(0, |s| s.1);
        if first_lo != 0 || last_hi != u64::MAX {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let mut prev_hi: Option<u64> = None;
        for &(lo, hi) in optional_strikes.iter() {
            if lo >= hi || prev_hi.is_some_and(|ph| lo != ph) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            prev_hi = Some(hi);
        }
    }

    creator_margin.sync_active_masks();
    if creator_margin.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    let total_funding = args
        .initial_subsidy_micro
        .checked_add(args.creator_bond_micro)
        .ok_or(MeridianError::MathOverflow)?;
    let funding_i64 = i64::try_from(total_funding).map_err(|_| MeridianError::MathOverflow)?;
    if creator_margin.usdc_balance_micro < funding_i64 {
        return Err(MeridianError::InsufficientMargin);
    }

    // Prevent re-initializing an already active market
    if market.event_id != 0 && market.market_status != 0 {
        return Err(MeridianError::MarketAlreadyResolved);
    }

    creator_margin.usdc_balance_micro -= funding_i64;

    market.discriminator = crate::DISC_HYPER_SIMPLEX_MARKET;
    market.creator = creator_margin.owner;
    market.resolution_spec_hash = args.resolution_spec_hash;
    market.b_micro_q64 = AlignedI128::from_i128(b_q64);
    market.eliminated_mask = 0;
    market.promoted_clob_mask = 0;
    market.total_minted_micro_sets = args.initial_subsidy_micro;
    market.total_lp_shares = args.initial_subsidy_micro;
    market.resting_bid_collateral_micro = 0;
    market.protocol_fee_micro_usdc = 0;
    market.lp_fee_micro_usdc = 0;
    market.creator_fee_micro_usdc = 0;
    market.creator_bond_micro_usdc = args.creator_bond_micro;
    market.proposer_bond_micro_usdc = 0;
    market.challenger_bond_micro_usdc = 0;
    market.redeemed_payout_micro_usdc = 0;
    market.total_volume_micro_usdc = 0;
    market.expiry_ts_s = args.expiry_ts_s;
    market.created_ts_s = now_ts_s;
    market.fast_track_unlock_ts_s = 0;
    market.last_lazer_ts_us = (now_ts_s.max(0) as u64).saturating_mul(1_000_000);
    market.settled_spot_micro_usdc = 0;
    market.event_id = args.event_id;
    market.pyth_lazer_feed_id = args.pyth_lazer_feed_id;
    market.taker_fee_bps = args.taker_fee_bps;
    market.lp_fee_share_bps = if args.lp_fee_share_bps == 0 {
        7_000
    } else {
        args.lp_fee_share_bps
    };
    market.proposed_winner_idx = HYPER_WINNER_UNRESOLVED;
    market.challenger_winner_idx = HYPER_WINNER_UNRESOLVED;
    market.n_outcomes = args.n_outcomes;
    market.winner_idx = HYPER_WINNER_UNRESOLVED;
    market.market_status = MARKET_STATUS_ACTIVE;
    market.resolution_kind = args.resolution_kind;
    market.dcr_state = DCR_STATE_UNRESOLVED;
    market.tee_attestation_mask = 0;
    market.risk_group_id = args.risk_group_id;
    market.bump = args.bump;
    market.flags = args.flags;
    market.bond_in_margin = BOND_CUSTODY_NONE;
    market.set_acc_lp_fee_per_share_q64(0);

    for (j, (py, ov)) in market
        .pool_yes_micro
        .iter_mut()
        .zip(market.outcome_volume_micro.iter_mut())
        .enumerate()
        .take(n)
    {
        *py = args.initial_subsidy_micro;
        *ov = 0;
        if let Some(&(lo, hi)) = optional_strikes.get(j) {
            if let (Some(slo), Some(shi)) = (
                market.strike_lo_micro.get_mut(j),
                market.strike_hi_micro.get_mut(j),
            ) {
                *slo = lo;
                *shi = hi;
            }
        }
    }

    let inv = compute_lmsr_reciprocal(b_q64).ok_or(MeridianError::AmmSolvencyInvariant)?;
    let c0 = lmsr_cost_and_prices_bps_with_inv(
        &market.pool_yes_micro,
        n,
        0,
        b_q64,
        &inv,
        &mut market.cached_prob_bps,
    )
    .ok_or(MeridianError::AmmSolvencyInvariant)?;
    if c0 > 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }

    ensure_hyper_position_bound(
        creator_pos,
        args.event_id,
        creator_margin,
        args.creator_subaccount_id,
        pos_bump,
    )?;
    creator_pos.lp_shares = creator_pos
        .lp_shares
        .checked_add(args.initial_subsidy_micro)
        .ok_or(MeridianError::MathOverflow)?;
    creator_pos.set_lp_fee_debt_micro(0);

    global.total_markets_created = global.total_markets_created.saturating_add(1);
    Ok(())
}

#[inline(never)]
fn read_strike_pair(strike_bytes: &[u8], idx: usize) -> (u64, u64) {
    let off = idx.saturating_mul(16);
    let Some(chunk) = strike_bytes.get(off..off.saturating_add(16)) else {
        return (0, 0);
    };
    let Some(lo_b) = chunk.get(..8).and_then(|s| <[u8; 8]>::try_from(s).ok()) else {
        return (0, 0);
    };
    let Some(hi_b) = chunk.get(8..16).and_then(|s| <[u8; 8]>::try_from(s).ok()) else {
        return (0, 0);
    };
    (u64::from_le_bytes(lo_b), u64::from_le_bytes(hi_b))
}

/// Zero-stack-copy wrapper for SBF (`0x06`): validates & loads packed little-endian
/// `(strike_lo: u64, strike_hi: u64)` pairs directly into `HyperSimplexMarket` without allocating
/// a `1,024 B` `[(u64, u64); 64]` array on the 4 KB SBF stack frame!
#[allow(clippy::too_many_arguments)]
pub fn init_hyper_simplex_market_with_strike_bytes(
    global: &mut GlobalConfig,
    market: &mut HyperSimplexMarket,
    creator_margin: &mut MarginAccount,
    creator_pos: &mut HyperSimplexPosition,
    now_ts_s: i64,
    args: &InitHyperSimplexArgs,
    strike_bytes: &[u8],
    pos_bump: u8,
) -> MeridianResult<()> {
    if !strike_bytes.len().is_multiple_of(16) {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let strike_count = strike_bytes.len() / 16;
    if strike_count > HYPER_SIMPLEX_MAX_OUTCOMES {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let n = args.n_outcomes as usize;
    if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
        if args.pyth_lazer_feed_id == 0 || strike_count != n || n < HYPER_SIMPLEX_MIN_OUTCOMES {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let mut prev_hi = 0u64;
        let mut j = 0usize;
        while j < n {
            let (lo, hi) = read_strike_pair(strike_bytes, j);
            if (j == 0 && lo != 0)
                || (j == n - 1 && hi != u64::MAX)
                || lo >= hi
                || (j > 0 && lo != prev_hi)
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            prev_hi = hi;
            j = j.saturating_add(1);
        }
    }
    // Temporarily run core init with DCR check bypassed if Pyth strikes validated above, then copy strikes directly in-place
    let mut core_args = *args;
    if args.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
        core_args.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
    }
    init_hyper_simplex_market(
        global,
        market,
        creator_margin,
        creator_pos,
        now_ts_s,
        &core_args,
        &[],
        pos_bump,
    )?;
    market.resolution_kind = args.resolution_kind;
    let limit = strike_count.min(n);
    for (j, (slo, shi)) in market
        .strike_lo_micro
        .iter_mut()
        .zip(market.strike_hi_micro.iter_mut())
        .enumerate()
        .take(limit)
    {
        let (lo, hi) = read_strike_pair(strike_bytes, j);
        *slo = lo;
        *shi = hi;
    }
    Ok(())
}

/// Helper: MasterChef LP fee entitlement `floor(lp_shares * acc_q64 / 2^64)` in micro-USDC.
#[inline(always)]
fn lp_entitled_fee_micro(lp_shares: u64, acc_q64: i128) -> u128 {
    if lp_shares == 0 || acc_q64 <= 0 {
        return 0;
    }
    mul_q64_floor(lp_shares as i128, acc_q64).max(0) as u128
}

/// Helper: split taker fee into LP fee (accumulated via MasterChef `acc_lp_fee_per_share_q64` to
/// defeat atomic sandwich fee theft), creator fee (if creator bond > 0), and protocol fee.
#[inline(never)]
fn credit_hyper_fees(market: &mut HyperSimplexMarket, fee_micro: u64) {
    if fee_micro == 0 {
        return;
    }
    let raw_lp_fee =
        crate::mul_div_u128_floor(fee_micro as u128, market.lp_fee_share_bps as u128, 10_000)
            as u64;
    let rem = fee_micro - raw_lp_fee;
    let creator_fee = if market.creator_bond_micro_usdc > 0 {
        (rem * 2_000) / 10_000
    } else {
        0
    };
    let mut prot_fee = rem - creator_fee;
    if raw_lp_fee > 0 && market.total_lp_shares > 0 {
        let delta_acc = div_q64_floor(raw_lp_fee as i128, market.total_lp_shares as i128);
        market.set_acc_lp_fee_per_share_q64(
            market.acc_lp_fee_per_share_q64().saturating_add(delta_acc),
        );
        market.lp_fee_micro_usdc = market.lp_fee_micro_usdc.saturating_add(raw_lp_fee);
    } else {
        prot_fee = prot_fee.saturating_add(raw_lp_fee);
    }
    market.creator_fee_micro_usdc = market.creator_fee_micro_usdc.saturating_add(creator_fee);
    market.protocol_fee_micro_usdc = market.protocol_fee_micro_usdc.saturating_add(prot_fee);
}

/// Opcode `0x48`: `ExecuteHyperSimplexTrade` — Executes Buy/Sell `YES_i` or `NO_i` ($O(1)$ + Auto-NegRisk)
/// directly against `HyperSimplexMarket`'s physical inventory-backed LMSR pool.
pub fn execute_hyper_simplex_trade(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut HyperSimplexMarket,
    trader_margin: &mut MarginAccount,
    trader_pos: &mut HyperSimplexPosition,
    args: &HyperSimplexTradeArgs,
) -> MeridianResult<HyperTradeSummary> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market.market_status != MARKET_STATUS_ACTIVE || market.dcr_state != DCR_STATE_UNRESOLVED {
        return Err(MeridianError::MarketNotActive);
    }
    if market.expiry_ts_s > 0 && now_ts_s >= market.expiry_ts_s {
        return Err(MeridianError::MarketNotActive);
    }
    let n = (market.n_outcomes as usize).min(HYPER_SIMPLEX_MAX_OUTCOMES);
    let idx = args.outcome_idx as usize;
    if args.qty_micro == 0
        || !is_outcome_active(n, market.eliminated_mask, idx)
        || active_outcome_count(n, market.eliminated_mask) < 2
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    ensure_hyper_position_bound(
        trader_pos,
        market.event_id,
        trader_margin,
        args.subaccount_id,
        args.pos_bump,
    )?;

    let b_q64 = market.b_micro_q64.to_i128();
    let inv = compute_lmsr_reciprocal(b_q64).ok_or(MeridianError::AmmSolvencyInvariant)?;
    let is_buy = args.side != 0;
    let is_no = args.is_no != 0;
    let qty = args.qty_micro;

    if !is_buy {
        if !is_no {
            let y_idx = trader_pos
                .yes_micro
                .get(idx)
                .copied()
                .ok_or(MeridianError::InvalidLeverageParameters)?;
            if y_idx < qty {
                return Err(MeridianError::InsufficientMargin);
            }
        } else {
            for (j, &ym) in trader_pos.yes_micro.iter().enumerate().take(n) {
                if j != idx && (market.eliminated_mask & (1u64 << j)) == 0 && ym < qty {
                    return Err(MeridianError::InsufficientMargin);
                }
            }
        }
    }

    let (trade_usdc, pool_all_delta) = match (is_buy, is_no) {
        (true, false) => {
            let cost = lmsr_quote_buy_yes_with_inv(
                &market.pool_yes_micro,
                n,
                market.eliminated_mask,
                b_q64,
                &inv,
                idx,
                qty,
            )
            .ok_or(MeridianError::AmmSolvencyInvariant)?;
            (cost, cost)
        }
        (false, false) => {
            let payout = lmsr_quote_sell_yes_with_inv(
                &market.pool_yes_micro,
                n,
                market.eliminated_mask,
                b_q64,
                &inv,
                idx,
                qty,
            )
            .ok_or(MeridianError::AmmSolvencyInvariant)?;
            (payout, payout)
        }
        (true, true) => lmsr_quote_buy_no_with_inv(
            &market.pool_yes_micro,
            n,
            market.eliminated_mask,
            b_q64,
            &inv,
            idx,
            qty,
        )
        .ok_or(MeridianError::AmmSolvencyInvariant)?,
        (false, true) => lmsr_quote_sell_no_with_inv(
            &market.pool_yes_micro,
            n,
            market.eliminated_mask,
            b_q64,
            &inv,
            idx,
            qty,
        )
        .ok_or(MeridianError::AmmSolvencyInvariant)?,
    };

    let fee_micro =
        crate::mul_div_u128_floor(trade_usdc as u128, market.taker_fee_bps as u128, 10_000) as u64;
    if is_buy {
        let total_debit = trade_usdc
            .checked_add(fee_micro)
            .ok_or(MeridianError::MathOverflow)?;
        if args.limit_usdc_micro > 0 && total_debit > args.limit_usdc_micro {
            return Err(MeridianError::InvalidTickRange);
        }
        let debit_i64 = i64::try_from(total_debit).map_err(|_| MeridianError::MathOverflow)?;
        trader_margin.sync_active_masks();
        if trader_margin.has_leveraged_perp_exposure()
            || trader_margin.usdc_balance_micro < debit_i64
        {
            return Err(MeridianError::InsufficientMargin);
        }
        let next_minted = market
            .total_minted_micro_sets
            .checked_add(trade_usdc)
            .ok_or(MeridianError::MathOverflow)?;
        trader_margin.usdc_balance_micro -= debit_i64;
        market.total_minted_micro_sets = next_minted;
    } else {
        let net_payout = trade_usdc.saturating_sub(fee_micro);
        if net_payout < args.limit_usdc_micro {
            return Err(MeridianError::InvalidTickRange);
        }
        let credit_i64 = i64::try_from(net_payout).map_err(|_| MeridianError::MathOverflow)?;
        let next_usdc = trader_margin
            .usdc_balance_micro
            .checked_add(credit_i64)
            .ok_or(MeridianError::MathOverflow)?;
        if market.total_minted_micro_sets < trade_usdc {
            return Err(MeridianError::AmmSolvencyInvariant);
        }
        market.total_minted_micro_sets -= trade_usdc;
        trader_margin.usdc_balance_micro = next_usdc;
    }

    // Pool and position updates:
    // - `(true, false)` & `(false, true)` (`is_buy != is_no`): pool += pool_all_delta, pool[idx] -= qty.
    // - `(false, false)` & `(true, true)` (`is_buy == is_no`): pool[idx] += qty, pool -= pool_all_delta.
    let pool_add_all = is_buy != is_no;
    for (j, (py, ty)) in market
        .pool_yes_micro
        .iter_mut()
        .zip(trader_pos.yes_micro.iter_mut())
        .enumerate()
        .take(n)
    {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            if pool_add_all {
                *py = py
                    .checked_add(pool_all_delta)
                    .ok_or(MeridianError::MathOverflow)?;
                if j == idx {
                    *py = py
                        .checked_sub(qty)
                        .ok_or(MeridianError::AmmSolvencyInvariant)?;
                }
            } else {
                if j == idx {
                    *py = py.checked_add(qty).ok_or(MeridianError::MathOverflow)?;
                }
                *py = py
                    .checked_sub(pool_all_delta)
                    .ok_or(MeridianError::AmmSolvencyInvariant)?;
            }
            let pos_match = if is_no { j != idx } else { j == idx };
            if pos_match {
                if is_buy {
                    *ty = ty.checked_add(qty).ok_or(MeridianError::MathOverflow)?;
                } else {
                    *ty -= qty;
                }
            }
        }
    }
    credit_hyper_fees(market, fee_micro);

    // Strict post-trade LMSR solvency verification: C(-R; b) <= 0 (reusing hoisted 1/b)
    let c_post = lmsr_cost_and_prices_bps_with_inv(
        &market.pool_yes_micro,
        n,
        market.eliminated_mask,
        b_q64,
        &inv,
        &mut market.cached_prob_bps,
    )
    .ok_or(MeridianError::AmmSolvencyInvariant)?;
    if c_post > 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }

    if let Some(ov) = market.outcome_volume_micro.get_mut(idx) {
        *ov = ov.saturating_add(trade_usdc);
    }
    market.total_volume_micro_usdc = market.total_volume_micro_usdc.saturating_add(trade_usdc);

    // Auto-NegRisk complete-set merge inside the same transaction!
    // O(1) bitmask guard: on Buy YES/NO update `active_mask` in O(1) and skip the `0..N` scan
    // unless all active outcomes are non-zero in `trader_pos.active_mask`.
    let n_mask: u64 = if n >= 64 { u64::MAX } else { (1u64 << n) - 1 };
    let active_mask = n_mask & !market.eliminated_mask;
    let idx_bit = 1u64 << idx;
    if is_buy {
        if !is_no {
            trader_pos.active_mask |= idx_bit;
        } else {
            trader_pos.active_mask |= active_mask & !idx_bit;
        }
    }
    let auto_merged = if (trader_pos.active_mask & active_mask) == active_mask {
        auto_merge_hyper_position(market, trader_pos, trader_margin)?
    } else {
        0
    };
    if !is_buy {
        trader_pos.sync_active_mask(n);
    }

    Ok(HyperTradeSummary {
        qty_micro: qty,
        trade_usdc_micro: trade_usdc,
        fee_micro,
        auto_merged_micro: auto_merged,
        post_prob_bps: market.cached_prob_bps.get(idx).copied().unwrap_or(0),
    })
}

#[inline(never)]
fn manage_hyper_simplex_deposit(
    global: &GlobalConfig,
    market: &mut HyperSimplexMarket,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut HyperSimplexPosition,
    args: &HyperSimplexLpArgs,
    n: usize,
    acc_fee_q64: i128,
) -> MeridianResult<(u64, u64)> {
    if (global.global_pause_flags & (PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_CANCEL_ONLY)) != 0 {
        return Err(MeridianError::GlobalPaused);
    }
    if market.market_status != MARKET_STATUS_ACTIVE
        || market.dcr_state != DCR_STATE_UNRESOLVED
        || market.total_lp_shares == 0
    {
        return Err(MeridianError::MarketNotActive);
    }
    lp_margin.sync_active_masks();
    if lp_margin.has_leveraged_perp_exposure() {
        return Err(MeridianError::InsufficientMargin);
    }
    let b_cur = market.b_micro_q64.to_i128();
    if b_cur < MIN_LMSR_B_MICRO_Q64 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    let next_total_shares = market
        .total_lp_shares
        .checked_add(args.share_amount)
        .ok_or(MeridianError::MathOverflow)?;
    let next_b = mul_div_floor_q64(
        b_cur,
        next_total_shares as i128,
        market.total_lp_shares as i128,
    );
    if next_b < b_cur || next_b > MAX_LMSR_B_MICRO_Q64 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }

    // Pass 1 (zero large stack arrays): validate reserve deltas, find `max_delta`, and bound `excess_yes`.
    let mut max_delta: u64 = 0;
    let mut max_ly: u64 = 0;
    for (j, (&py, &ly)) in market
        .pool_yes_micro
        .iter()
        .zip(lp_pos.yes_micro.iter())
        .enumerate()
        .take(n)
    {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            let dr_i128 = mul_div_ceil_q64(
                py as i128,
                args.share_amount as i128,
                market.total_lp_shares as i128,
            );
            if dr_i128 <= 0 || dr_i128 > (u64::MAX as i128) {
                return Err(MeridianError::AmmSolvencyInvariant);
            }
            let dr = dr_i128 as u64;
            let _ = py.checked_add(dr).ok_or(MeridianError::MathOverflow)?;
            if dr > max_delta {
                max_delta = dr;
            }
            if ly > max_ly {
                max_ly = ly;
            }
        }
    }
    if max_delta == 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    let _ = max_ly
        .checked_add(max_delta)
        .ok_or(MeridianError::MathOverflow)?;

    // Settle any previously earned LP fees for this LP via MasterChef before minting new shares!
    let pending_fees = lp_entitled_fee_micro(lp_pos.lp_shares, acc_fee_q64)
        .saturating_sub(lp_pos.lp_fee_debt_micro())
        .min(market.lp_fee_micro_usdc as u128) as u64;
    let debit_i64 = i64::try_from(max_delta).map_err(|_| MeridianError::MathOverflow)?;
    if lp_margin.usdc_balance_micro < debit_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    let next_minted = market
        .total_minted_micro_sets
        .checked_add(max_delta)
        .ok_or(MeridianError::MathOverflow)?;
    let next_lp_shares = lp_pos
        .lp_shares
        .checked_add(args.share_amount)
        .ok_or(MeridianError::MathOverflow)?;

    let post_usdc = lp_margin
        .usdc_balance_micro
        .checked_sub(debit_i64)
        .and_then(|v| v.checked_add(pending_fees as i64))
        .ok_or(MeridianError::MathOverflow)?;
    lp_margin.usdc_balance_micro = post_usdc;
    market.lp_fee_micro_usdc -= pending_fees;

    // Pass 2: apply exact deltas directly into market & position accounts
    let old_total_shares = market.total_lp_shares as i128;
    for (j, (py, ly)) in market
        .pool_yes_micro
        .iter_mut()
        .zip(lp_pos.yes_micro.iter_mut())
        .enumerate()
        .take(n)
    {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            let dr =
                mul_div_ceil_q64(*py as i128, args.share_amount as i128, old_total_shares) as u64;
            *py += dr;
            *ly += max_delta - dr;
        }
    }
    market.b_micro_q64 = AlignedI128::from_i128(next_b);
    market.total_minted_micro_sets = next_minted;
    market.total_lp_shares = next_total_shares;
    lp_pos.lp_shares = next_lp_shares;
    lp_pos.set_lp_fee_debt_micro(lp_entitled_fee_micro(next_lp_shares, acc_fee_q64));

    let next_inv = compute_lmsr_reciprocal(next_b).ok_or(MeridianError::AmmSolvencyInvariant)?;
    let c_post = lmsr_cost_and_prices_bps_with_inv(
        &market.pool_yes_micro,
        n,
        market.eliminated_mask,
        next_b,
        &next_inv,
        &mut market.cached_prob_bps,
    )
    .ok_or(MeridianError::AmmSolvencyInvariant)?;
    if c_post > 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    lp_pos.sync_active_mask(n);
    Ok((max_delta, args.share_amount))
}

#[inline(never)]
fn manage_hyper_simplex_withdraw_resolved(
    market: &mut HyperSimplexMarket,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut HyperSimplexPosition,
    share_amount: u64,
    n: usize,
    acc_fee_q64: i128,
    pro_rata_fees: u64,
) -> MeridianResult<(u64, u64)> {
    // Post-resolution LP claim from remaining winning pool inventory + earned LP fees
    let mut void_rem_shares: u64 = 0;
    let mut void_active_cnt: u64 = 0;
    let pool_payout = if market.winner_idx == HYPER_WINNER_EMERGENCY_VOID {
        let active_cnt = active_outcome_count(n, market.eliminated_mask).max(1) as u64;
        void_active_cnt = active_cnt;
        let mut total_pool_active: u128 = 0;
        for (j, py) in market.pool_yes_micro.iter_mut().enumerate().take(n) {
            if (market.eliminated_mask & (1u64 << j)) == 0 {
                let dr = crate::mul_div_u128_floor(
                    *py as u128,
                    share_amount as u128,
                    market.total_lp_shares as u128,
                ) as u64;
                *py -= dr;
                total_pool_active += dr as u128;
            }
        }
        let (q, r) = crate::div_u128_rem(total_pool_active, active_cnt as u128);
        void_rem_shares = r as u64;
        q as u64
    } else if (market.winner_idx as usize) < n {
        let w = market.winner_idx as usize;
        if let Some(py_w) = market.pool_yes_micro.get_mut(w) {
            let win_share = crate::mul_div_u128_floor(
                *py_w as u128,
                share_amount as u128,
                market.total_lp_shares as u128,
            ) as u64;
            *py_w -= win_share;
            win_share
        } else {
            0
        }
    } else {
        0
    };
    let creator_claim_micro = if lp_margin.owner == market.creator
        && (market.creator_bond_micro_usdc > 0 || market.creator_fee_micro_usdc > 0)
    {
        market
            .creator_bond_micro_usdc
            .checked_add(market.creator_fee_micro_usdc)
            .ok_or(MeridianError::MathOverflow)?
    } else {
        0
    };
    let total_credit = pool_payout
        .checked_add(pro_rata_fees)
        .and_then(|v| v.checked_add(creator_claim_micro))
        .ok_or(MeridianError::MathOverflow)?;
    let credit_i64 = i64::try_from(total_credit).map_err(|_| MeridianError::MathOverflow)?;
    lp_margin.usdc_balance_micro = lp_margin
        .usdc_balance_micro
        .checked_add(credit_i64)
        .ok_or(MeridianError::MathOverflow)?;
    if creator_claim_micro > 0 {
        market.creator_bond_micro_usdc = 0;
        market.creator_fee_micro_usdc = 0;
    }
    market.lp_fee_micro_usdc -= pro_rata_fees;
    market.redeemed_payout_micro_usdc = market
        .redeemed_payout_micro_usdc
        .saturating_add(pool_payout);
    if void_active_cnt > 0 && void_rem_shares > 0 {
        market.record_void_dust_shares(void_rem_shares, void_active_cnt);
    }
    market.total_lp_shares -= share_amount;
    lp_pos.lp_shares -= share_amount;
    lp_pos.set_lp_fee_debt_micro(lp_entitled_fee_micro(lp_pos.lp_shares, acc_fee_q64));
    if market.total_lp_shares == 0 {
        market.b_micro_q64 = AlignedI128::ZERO;
    }
    Ok((total_credit, share_amount))
}

#[inline(never)]
fn manage_hyper_simplex_withdraw(
    market: &mut HyperSimplexMarket,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut HyperSimplexPosition,
    args: &HyperSimplexLpArgs,
    n: usize,
    acc_fee_q64: i128,
) -> MeridianResult<(u64, u64)> {
    // LP Withdraw — MasterChef fee settlement (defeats atomic deposit-withdraw fee sandwich theft!)
    if lp_pos.lp_shares < args.share_amount || market.total_lp_shares < args.share_amount {
        return Err(MeridianError::InsufficientMargin);
    }
    let earned_fees = lp_entitled_fee_micro(lp_pos.lp_shares, acc_fee_q64)
        .saturating_sub(lp_pos.lp_fee_debt_micro())
        .min(market.lp_fee_micro_usdc as u128) as u64;
    // When the very last LP exits post-resolution, sweep any tiny integer-division rounding dust
    // left in `market.lp_fee_micro_usdc` so `0x09 CloseHyperMarket` can reclaim full SOL rent!
    let pro_rata_fees = if market.market_status == MARKET_STATUS_RESOLVED
        && market.total_lp_shares == args.share_amount
    {
        market.lp_fee_micro_usdc
    } else {
        earned_fees
    };

    if market.market_status == MARKET_STATUS_RESOLVED {
        return manage_hyper_simplex_withdraw_resolved(
            market,
            lp_margin,
            lp_pos,
            args.share_amount,
            n,
            acc_fee_q64,
            pro_rata_fees,
        );
    }

    // Active market withdrawal: must preserve b' >= MIN_LMSR_B_MICRO_Q64 so trading stays live
    let rem_shares = market.total_lp_shares - args.share_amount;
    if rem_shares == 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    let next_b = mul_div_floor_q64(
        market.b_micro_q64.to_i128(),
        rem_shares as i128,
        market.total_lp_shares as i128,
    );
    if next_b < MIN_LMSR_B_MICRO_Q64 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }

    // Pass 1 (zero large stack arrays): compute `min_delta`, verify reserves >= 1, and bound residual `ly`.
    let mut min_delta: u64 = u64::MAX;
    let mut max_dr: u64 = 0;
    let mut max_ly: u64 = 0;
    for (j, (&py, &ly)) in market
        .pool_yes_micro
        .iter()
        .zip(lp_pos.yes_micro.iter())
        .enumerate()
        .take(n)
    {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            let dr = mul_div_floor_q64(
                py as i128,
                args.share_amount as i128,
                market.total_lp_shares as i128,
            )
            .max(0) as u64;
            if py <= dr {
                return Err(MeridianError::AmmSolvencyInvariant);
            }
            if dr < min_delta {
                min_delta = dr;
            }
            if dr > max_dr {
                max_dr = dr;
            }
            if ly > max_ly {
                max_ly = ly;
            }
        }
    }
    if min_delta == u64::MAX {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    let _ = max_ly
        .checked_add(max_dr - min_delta)
        .ok_or(MeridianError::MathOverflow)?;
    if market.total_minted_micro_sets < min_delta {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    let total_credit = min_delta
        .checked_add(pro_rata_fees)
        .ok_or(MeridianError::MathOverflow)?;
    let credit_i64 = i64::try_from(total_credit).map_err(|_| MeridianError::MathOverflow)?;
    let next_usdc = lp_margin
        .usdc_balance_micro
        .checked_add(credit_i64)
        .ok_or(MeridianError::MathOverflow)?;

    // Pass 2: apply exact reserve reductions and credit residual shares
    let old_total_shares = market.total_lp_shares as i128;
    for (j, (py, ly)) in market
        .pool_yes_micro
        .iter_mut()
        .zip(lp_pos.yes_micro.iter_mut())
        .enumerate()
        .take(n)
    {
        if (market.eliminated_mask & (1u64 << j)) == 0 {
            let dr = mul_div_floor_q64(*py as i128, args.share_amount as i128, old_total_shares)
                .max(0) as u64;
            *py -= dr;
            *ly += dr - min_delta;
        }
    }
    market.b_micro_q64 = AlignedI128::from_i128(next_b);
    market.total_minted_micro_sets -= min_delta;
    market.lp_fee_micro_usdc -= pro_rata_fees;
    market.total_lp_shares = rem_shares;
    lp_pos.lp_shares -= args.share_amount;
    lp_pos.set_lp_fee_debt_micro(lp_entitled_fee_micro(lp_pos.lp_shares, acc_fee_q64));
    lp_margin.usdc_balance_micro = next_usdc;

    let next_inv = compute_lmsr_reciprocal(next_b).ok_or(MeridianError::AmmSolvencyInvariant)?;
    let c_post = lmsr_cost_and_prices_bps_with_inv(
        &market.pool_yes_micro,
        n,
        market.eliminated_mask,
        next_b,
        &next_inv,
        &mut market.cached_prob_bps,
    )
    .ok_or(MeridianError::AmmSolvencyInvariant)?;
    if c_post > 0 {
        return Err(MeridianError::AmmSolvencyInvariant);
    }
    lp_pos.sync_active_mask(n);
    Ok((total_credit, args.share_amount))
}

/// Opcode `0x34`: `ManageHyperSimplexLiquidity` — Zero-dilution proportional LP deposit
/// (`is_deposit == 1`) or provably safe LP withdrawal (`is_deposit == 0`, including post-resolution
/// final pool liquidation).
///
/// Marked `#[inline(never)]` and delegates to `#[inline(never)]` deposit/withdraw helpers
/// to stay far below the 4 KB SBF stack frame limit (`[P1-3]`).
#[inline(never)]
pub fn manage_hyper_simplex_liquidity(
    global: &GlobalConfig,
    market: &mut HyperSimplexMarket,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut HyperSimplexPosition,
    args: &HyperSimplexLpArgs,
) -> MeridianResult<(u64, u64)> {
    if args.share_amount == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let n = (market.n_outcomes as usize).min(HYPER_SIMPLEX_MAX_OUTCOMES);
    if !(HYPER_SIMPLEX_MIN_OUTCOMES..=HYPER_SIMPLEX_MAX_OUTCOMES).contains(&n) {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    ensure_hyper_position_bound(
        lp_pos,
        market.event_id,
        lp_margin,
        args.subaccount_id,
        args.pos_bump,
    )?;

    let acc_fee_q64 = market.acc_lp_fee_per_share_q64();
    if args.is_deposit != 0 {
        manage_hyper_simplex_deposit(global, market, lp_margin, lp_pos, args, n, acc_fee_q64)
    } else {
        manage_hyper_simplex_withdraw(market, lp_margin, lp_pos, args, n, acc_fee_q64)
    }
}

/// Opcode `0x08`: `ResolveOrEliminateHyperSimplex` — Mid-event elimination, 1-tx Pyth range
/// settlement, 1-tx DCR propose/challenge/finalize, or permissionless emergency void.
#[allow(clippy::too_many_arguments)]
pub fn resolve_or_eliminate_hyper_simplex(
    market: &mut HyperSimplexMarket,
    mut opt_actor_margin: Option<&mut MarginAccount>,
    mut opt_other_margin: Option<&mut MarginAccount>,
    actor_pubkey: [u8; 32],
    now_ts_s: i64,
    is_authorized_council: bool,
    tee_signer_mask: u8,
    args: &ResolveHyperSimplexArgs,
) -> MeridianResult<u8> {
    let n = (market.n_outcomes as usize).min(HYPER_SIMPLEX_MAX_OUTCOMES);
    if n < HYPER_SIMPLEX_MIN_OUTCOMES {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    match args.action {
        HYPER_RESOLVE_ELIMINATE_OUTCOME => {
            // `[P0-4 / P0-13]`: Forbid mid-event elimination on Pyth parametric range markets
            // (where Pyth spot can land in ANY contiguous range bucket!) AND whenever DCR has
            // already started (`dcr_state != DCR_STATE_UNRESOLVED`), eliminating double-payout insolvency!
            if market.resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            if market.market_status != MARKET_STATUS_ACTIVE
                || market.dcr_state != DCR_STATE_UNRESOLVED
            {
                return Err(MeridianError::MarketNotActive);
            }
            let k = args.outcome_idx as usize;
            if !is_outcome_active(n, market.eliminated_mask, k)
                || active_outcome_count(n, market.eliminated_mask) <= 2
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            if !is_authorized_council && tee_signer_mask == 0 {
                return Err(MeridianError::UnauthorizedCaller);
            }
            market.eliminated_mask |= 1u64 << k;
            // NOTE: Keep `promoted_clob_mask` bit `k` set until `0x09 CLOSE_TARGET_COMPACT_SLAB`
            // closes the promoted `CompactBinarySlab` PDA! Trading/placing on eliminated outcome `k`
            // is already blocked by `!market.is_outcome_active(k)`, and preserving the bit prevents
            // closing `HyperSimplexMarket` before the promoter's rent is reclaimed!
            if let Some(cp) = market.cached_prob_bps.get_mut(k) {
                *cp = 0;
            }

            // Surplus remains inside the pool for LPs; C(-R; b) strictly decreases!
            let b_q64 = market.b_micro_q64.to_i128();
            if b_q64 >= MIN_LMSR_B_MICRO_Q64 {
                lmsr_prices_bps(
                    &market.pool_yes_micro,
                    n,
                    market.eliminated_mask,
                    b_q64,
                    &mut market.cached_prob_bps,
                )
                .ok_or(MeridianError::AmmSolvencyInvariant)?;
            }
            Ok(args.outcome_idx)
        }
        HYPER_RESOLVE_PYTH_RANGE => {
            if market.resolution_kind != RESOLUTION_PARAMETRIC_PYTH {
                return Err(MeridianError::InvalidDiscriminator);
            }
            if market.market_status == MARKET_STATUS_RESOLVED {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            if now_ts_s < market.expiry_ts_s {
                return Err(MeridianError::MarketNotResolved);
            }
            let spot = args.spot_or_extra;
            if spot == 0 {
                return Err(MeridianError::OracleStaleOrInvalid);
            }
            let mut winner: Option<u8> = None;
            for (j, (&slo, &shi)) in market
                .strike_lo_micro
                .iter()
                .zip(market.strike_hi_micro.iter())
                .enumerate()
                .take(n)
            {
                if spot >= slo && spot < shi {
                    winner = Some(j as u8);
                    break;
                }
            }
            let w_idx = winner.ok_or(MeridianError::OracleStaleOrInvalid)?;
            // `[P0-4]`: Defense-in-depth — an eliminated outcome can NEVER win settlement!
            if !is_outcome_active(n, market.eliminated_mask, w_idx as usize) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            market.settled_spot_micro_usdc = spot;
            market.winner_idx = w_idx;
            market.market_status = MARKET_STATUS_RESOLVED;
            market.dcr_state = DCR_STATE_FINALIZED;
            market.cached_prob_bps = [0u16; 64];
            if let Some(cp) = market.cached_prob_bps.get_mut(w_idx as usize) {
                *cp = 10_000;
            }
            Ok(w_idx)
        }
        HYPER_RESOLVE_DCR_PROPOSE => {
            if market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR {
                return Err(MeridianError::InvalidDiscriminator);
            }
            if market.market_status == MARKET_STATUS_RESOLVED
                || market.dcr_state != DCR_STATE_UNRESOLVED
            {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            if tee_signer_mask == 0 {
                return Err(MeridianError::InvalidEd25519Attestation);
            }
            let w = args.outcome_idx as usize;
            if !is_outcome_active(n, market.eliminated_mask, w) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let bond = MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC;
            let prop_margin = opt_actor_margin
                .as_mut()
                .ok_or(MeridianError::MissingMakerMarginAccount)?;
            prop_margin.sync_active_masks();
            let bond_i64 = bond as i64;
            if prop_margin.has_leveraged_perp_exposure()
                || prop_margin.usdc_balance_micro < bond_i64
            {
                return Err(MeridianError::InsufficientBond);
            }
            prop_margin.usdc_balance_micro -= bond_i64;
            // `[P0-3]`: Record `prop_margin.owner` (NOT delegate `actor_pubkey`) so a trading
            // delegate can NEVER hijack the margin owner's DCR bond refund/reward!
            let _ = actor_pubkey;
            market.dcr_proposer = prop_margin.owner;
            market.dcr_evidence_hash = args.evidence_hash;
            market.proposer_bond_micro_usdc = bond;
            market.proposed_winner_idx = args.outcome_idx;
            market.tee_attestation_mask = tee_signer_mask;
            market.bond_in_margin = BOND_CUSTODY_MARGIN;
            market.fast_track_unlock_ts_s = now_ts_s.saturating_add(DCR_FAST_TRACK_WINDOW_SEC);
            market.dcr_state = DCR_STATE_FAST_TRACK_PENDING;
            Ok(args.outcome_idx)
        }
        HYPER_RESOLVE_DCR_CHALLENGE => {
            if market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR
                || market.dcr_state != DCR_STATE_FAST_TRACK_PENDING
            {
                return Err(MeridianError::MarketNotActive);
            }
            if now_ts_s >= market.fast_track_unlock_ts_s {
                return Err(MeridianError::FastTrackNotUnlocked);
            }
            let alt = args.outcome_idx as usize;
            if !is_outcome_active(n, market.eliminated_mask, alt)
                || args.outcome_idx == market.proposed_winner_idx
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let req = market
                .proposer_bond_micro_usdc
                .checked_mul(2)
                .ok_or(MeridianError::MathOverflow)?;
            let chal_margin = opt_actor_margin
                .as_mut()
                .ok_or(MeridianError::MissingMakerMarginAccount)?;
            chal_margin.sync_active_masks();
            let req_i64 = i64::try_from(req).map_err(|_| MeridianError::MathOverflow)?;
            if chal_margin.has_leveraged_perp_exposure() || chal_margin.usdc_balance_micro < req_i64
            {
                return Err(MeridianError::InsufficientBond);
            }
            chal_margin.usdc_balance_micro -= req_i64;
            // `[P0-3]`: Record `chal_margin.owner` (NOT delegate `actor_pubkey`)!
            market.dcr_challenger = chal_margin.owner;
            market.challenger_bond_micro_usdc = req;
            market.challenger_winner_idx = args.outcome_idx;
            market.dcr_state = DCR_STATE_CIRCUIT_BREAKER_FROZEN;
            market.market_status = MARKET_STATUS_FROZEN_DISPUTE;
            Ok(args.outcome_idx)
        }
        HYPER_RESOLVE_DCR_FINALIZE => {
            if market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR
                || market.market_status == MARKET_STATUS_RESOLVED
            {
                return Err(MeridianError::MarketAlreadyResolved);
            }

            let final_winner = match market.dcr_state {
                DCR_STATE_FAST_TRACK_PENDING => {
                    if now_ts_s < market.fast_track_unlock_ts_s {
                        return Err(MeridianError::FastTrackNotUnlocked);
                    }
                    // `[P0-13]`: Assert proposed winner is still active!
                    if !is_outcome_active(
                        n,
                        market.eliminated_mask,
                        market.proposed_winner_idx as usize,
                    ) {
                        return Err(MeridianError::InvalidLeverageParameters);
                    }
                    let win_margin = opt_actor_margin
                        .as_mut()
                        .ok_or(MeridianError::MissingMakerMarginAccount)?;
                    if win_margin.owner != market.dcr_proposer {
                        return Err(MeridianError::UnauthorizedCaller);
                    }
                    let refund = market.proposer_bond_micro_usdc;
                    win_margin.usdc_balance_micro = win_margin
                        .usdc_balance_micro
                        .checked_add(refund as i64)
                        .ok_or(MeridianError::MathOverflow)?;
                    market.proposer_bond_micro_usdc = 0;
                    market.bond_in_margin = BOND_CUSTODY_NONE;
                    market.proposed_winner_idx
                }
                DCR_STATE_CIRCUIT_BREAKER_FROZEN => {
                    if !is_authorized_council {
                        return Err(MeridianError::UnauthorizedCaller);
                    }
                    let total_bonds = market
                        .proposer_bond_micro_usdc
                        .checked_add(market.challenger_bond_micro_usdc)
                        .ok_or(MeridianError::MathOverflow)?;
                    if args.mode == 3 {
                        // `[P1-13]`: Council Collusion Override — resolve to ANY active outcome
                        // `args.outcome_idx` while slashing BOTH colluding proposer & challenger bonds!
                        if !is_outcome_active(n, market.eliminated_mask, args.outcome_idx as usize)
                        {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                        market.protocol_fee_micro_usdc =
                            market.protocol_fee_micro_usdc.saturating_add(total_bonds);
                        market.proposer_bond_micro_usdc = 0;
                        market.challenger_bond_micro_usdc = 0;
                        market.bond_in_margin = BOND_CUSTODY_NONE;
                        args.outcome_idx
                    } else if args.mode == 4 {
                        // `[P1-13]`: Immediate Council Void — void disputed market cleanly while
                        // slashing BOTH colluding bonds to protocol fees!
                        market.protocol_fee_micro_usdc =
                            market.protocol_fee_micro_usdc.saturating_add(total_bonds);
                        market.proposer_bond_micro_usdc = 0;
                        market.challenger_bond_micro_usdc = 0;
                        market.bond_in_margin = BOND_CUSTODY_NONE;
                        market.flags |= HYPER_FLAG_EMERGENCY_VOIDED;
                        HYPER_WINNER_EMERGENCY_VOID
                    } else {
                        let win_margin = opt_actor_margin
                            .as_mut()
                            .ok_or(MeridianError::MissingMakerMarginAccount)?;
                        let winner = if args.mode == 2 {
                            // Uphold challenger
                            if win_margin.owner != market.dcr_challenger {
                                return Err(MeridianError::UnauthorizedCaller);
                            }
                            market.challenger_winner_idx
                        } else {
                            // Uphold proposer
                            if win_margin.owner != market.dcr_proposer {
                                return Err(MeridianError::UnauthorizedCaller);
                            }
                            market.proposed_winner_idx
                        };
                        if !is_outcome_active(n, market.eliminated_mask, winner as usize) {
                            return Err(MeridianError::InvalidLeverageParameters);
                        }
                        win_margin.usdc_balance_micro = win_margin
                            .usdc_balance_micro
                            .checked_add(total_bonds as i64)
                            .ok_or(MeridianError::MathOverflow)?;
                        market.proposer_bond_micro_usdc = 0;
                        market.challenger_bond_micro_usdc = 0;
                        market.bond_in_margin = BOND_CUSTODY_NONE;
                        winner
                    }
                }
                _ => return Err(MeridianError::MarketNotResolved),
            };

            market.winner_idx = final_winner;
            market.dcr_state = DCR_STATE_FINALIZED;
            market.market_status = MARKET_STATUS_RESOLVED;
            market.cached_prob_bps = [0u16; 64];
            if final_winner != HYPER_WINNER_EMERGENCY_VOID && (final_winner as usize) < n {
                if let Some(cp) = market.cached_prob_bps.get_mut(final_winner as usize) {
                    *cp = 10_000;
                }
            }
            Ok(final_winner)
        }
        HYPER_RESOLVE_EMERGENCY_VOID => {
            if market.market_status == MARKET_STATUS_RESOLVED {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            let required_grace = match market.resolution_kind {
                RESOLUTION_PARAMETRIC_PYTH => MICRO_EMERGENCY_VOID_PYTH_GRACE_S,
                RESOLUTION_NON_PARAMETRIC_DCR => {
                    if market.dcr_state == DCR_STATE_UNRESOLVED {
                        MICRO_EMERGENCY_VOID_DCR_GRACE_S
                    } else {
                        MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S
                    }
                }
                _ => return Err(MeridianError::InvalidLeverageParameters),
            };
            if now_ts_s < market.expiry_ts_s.saturating_add(required_grace) {
                return Err(MeridianError::MarketNotResolved);
            }

            // Refund any locked DCR proposer/challenger margin bonds cleanly
            if market.proposer_bond_micro_usdc > 0 {
                let p_m = opt_actor_margin
                    .as_mut()
                    .ok_or(MeridianError::MissingMakerMarginAccount)?;
                if p_m.owner != market.dcr_proposer {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                let same = market.challenger_bond_micro_usdc > 0
                    && market.dcr_proposer == market.dcr_challenger;
                let add = if same {
                    market
                        .proposer_bond_micro_usdc
                        .checked_add(market.challenger_bond_micro_usdc)
                        .ok_or(MeridianError::MathOverflow)?
                } else {
                    market.proposer_bond_micro_usdc
                };
                p_m.usdc_balance_micro = p_m
                    .usdc_balance_micro
                    .checked_add(add as i64)
                    .ok_or(MeridianError::MathOverflow)?;
                market.proposer_bond_micro_usdc = 0;
                if same {
                    market.challenger_bond_micro_usdc = 0;
                }
            }
            if market.challenger_bond_micro_usdc > 0 {
                let c_m = opt_other_margin
                    .as_mut()
                    .ok_or(MeridianError::MissingMakerMarginAccount)?;
                if c_m.owner != market.dcr_challenger {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                c_m.usdc_balance_micro = c_m
                    .usdc_balance_micro
                    .checked_add(market.challenger_bond_micro_usdc as i64)
                    .ok_or(MeridianError::MathOverflow)?;
                market.challenger_bond_micro_usdc = 0;
            }
            market.bond_in_margin = BOND_CUSTODY_NONE;

            if market.creator_bond_micro_usdc > 0 || market.creator_fee_micro_usdc > 0 {
                let slash_total = market
                    .creator_bond_micro_usdc
                    .saturating_add(market.creator_fee_micro_usdc);
                market.protocol_fee_micro_usdc =
                    market.protocol_fee_micro_usdc.saturating_add(slash_total);
                market.creator_bond_micro_usdc = 0;
                market.creator_fee_micro_usdc = 0;
                market.flags |= HYPER_FLAG_BOND_SLASHED;
            }
            market.flags |= HYPER_FLAG_EMERGENCY_VOIDED;
            market.winner_idx = HYPER_WINNER_EMERGENCY_VOID;
            market.dcr_state = DCR_STATE_FINALIZED;
            market.market_status = MARKET_STATUS_RESOLVED;
            Ok(HYPER_WINNER_EMERGENCY_VOID)
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}

/// Opcode `0x49`: `RedeemHyperSimplexPosition` —
/// - When market is ACTIVE: executes instant permissionless auto-NegRisk complete-set merge
///   (immediately freeing `$1.00/lot` for `NO_k` holders after mid-event elimination of outcome `k`).
/// - When market is RESOLVED: pays out winning outcome shares (or equal active-set split on void).
pub fn redeem_hyper_simplex_position(
    market: &mut HyperSimplexMarket,
    margin: &mut MarginAccount,
    pos: &mut HyperSimplexPosition,
    args: &RedeemHyperSimplexArgs,
) -> MeridianResult<u64> {
    if market.event_id != args.event_id
        || pos.event_id != args.event_id
        || pos.owner != margin.owner
        || pos.subaccount_id != args.subaccount_id
    {
        return Err(MeridianError::UnauthorizedCaller);
    }

    if market.market_status != MARKET_STATUS_RESOLVED {
        return auto_merge_hyper_position(market, pos, margin);
    }

    let n = (market.n_outcomes as usize).min(HYPER_SIMPLEX_MAX_OUTCOMES);
    let mut void_rem_shares: u64 = 0;
    let mut void_active_cnt: u64 = 0;
    let payout_micro: u64 = if market.winner_idx == HYPER_WINNER_EMERGENCY_VOID {
        let active_cnt = active_outcome_count(n, market.eliminated_mask).max(1) as u128;
        void_active_cnt = active_cnt as u64;
        let mut sum_active: u128 = 0;
        for (j, ym) in pos.yes_micro.iter_mut().enumerate().take(n) {
            if (market.eliminated_mask & (1u64 << j)) == 0 {
                sum_active += *ym as u128;
            }
            *ym = 0;
        }
        let (q, r) = crate::div_u128_rem(sum_active, active_cnt);
        void_rem_shares = r as u64;
        q as u64
    } else if (market.winner_idx as usize) < n {
        let w = market.winner_idx as usize;
        let pay = pos.yes_micro.get(w).copied().unwrap_or(0);
        for ym in pos.yes_micro.iter_mut().take(n) {
            *ym = 0;
        }
        pay
    } else {
        return Err(MeridianError::MarketNotResolved);
    };

    if payout_micro > 0 {
        let pay_i64 = i64::try_from(payout_micro).map_err(|_| MeridianError::MathOverflow)?;
        margin.usdc_balance_micro = margin
            .usdc_balance_micro
            .checked_add(pay_i64)
            .ok_or(MeridianError::MathOverflow)?;
        market.redeemed_payout_micro_usdc = market
            .redeemed_payout_micro_usdc
            .saturating_add(payout_micro);
    }
    if void_active_cnt > 0 && void_rem_shares > 0 {
        market.record_void_dust_shares(void_rem_shares, void_active_cnt);
    }
    // Automatically refund creator bond & accrued creator fees to `market.creator` post-resolution
    // so creator funds are never permanently locked and `0x09 CloseHyperMarket` can drain cleanly!
    let mut creator_claim_micro: u64 = 0;
    if margin.owner == market.creator
        && (market.creator_bond_micro_usdc > 0 || market.creator_fee_micro_usdc > 0)
    {
        creator_claim_micro = market
            .creator_bond_micro_usdc
            .checked_add(market.creator_fee_micro_usdc)
            .ok_or(MeridianError::MathOverflow)?;
        let claim_i64 =
            i64::try_from(creator_claim_micro).map_err(|_| MeridianError::MathOverflow)?;
        margin.usdc_balance_micro = margin
            .usdc_balance_micro
            .checked_add(claim_i64)
            .ok_or(MeridianError::MathOverflow)?;
        market.creator_bond_micro_usdc = 0;
        market.creator_fee_micro_usdc = 0;
    }
    pos.sync_active_mask(n);
    Ok(payout_micro.saturating_add(creator_claim_micro))
}
