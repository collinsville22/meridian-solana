//! Clearinghouse, Dynamic `pm-AMM` LP Accounting, Tranched Collar Outcome Leverage,
//! SPAN-on-SVM `{K-, K+}` Portfolio Cross-Margin, and Partial Liquidation Engine
//! (`crates/meridian-core/src/clearing.rs`).

use meridian_math::{
    accrue_tail_funding_drift_bps, bps_to_q64, check_vault_allocation_caps,
    compute_account_health_bps, compute_convex_margin_multipliers_bps,
    compute_jump_cvar_radius_bps, compute_lp_deposit, compute_lp_withdrawal,
    decompose_tranched_collar_micro, effective_stress_radius_bps, evaluate_group_span_loss_micro,
    frechet_simplex_cohort_loss_micro, mul_q64_floor, solve_group_partial_liquidation_slice_bps,
    solve_simplex_rebalance_q64, sync_epoch_decay, value_collateral_conservative_micro,
    AlignedI128, EpochDecayAnchor, JumpCvarStrike, SpanOutcomeLeg, SpanPerpLeg,
    EQ_OP_FUNDING_RATE_EMA, EQ_OP_PROB_WEIGHTED, EQ_OP_PRODUCT, EQ_OP_RATIO, EQ_OP_SPREAD,
    MAX_EQ_MARK_MICRO_USDC, ONE_Q64,
};

use crate::error::{MeridianError, MeridianResult};
use crate::hybrid_router::{
    apply_perp_position_delta_micro, apply_perp_position_delta_with_contingent,
    compute_perp_funding_owed_micro, conservative_net_spot_collateral_micro,
    credit_amm_lp_fee_usdc, execute_hybrid_trade_with_markets, settle_perp_funding_lazy,
    settle_perp_funding_lazy_micro, update_market_amm_cached_score,
};
use crate::oracle::{
    is_market_iv_eligible, BOND_CUSTODY_MARGIN, BOND_CUSTODY_NONE, MAX_ORDER_LOTS,
};
use crate::payloads::{
    CollateralArgs, ConvertNegRiskSimplexArgs, HybridTradeArgs, LiquidateArgs,
    LiquidateCollarStopArgs, ManageMicroSlabArgs, PmAmmLpArgs, RedeemArgs,
    SettleContingentPerpArgs, TranchedCollarArgs, ASSET_JITOSOL, ASSET_SOL, ASSET_USDC,
    MICRO_ACTION_CHECKPOINT, MICRO_ACTION_CLAIM_CREATOR_FEES, MICRO_ACTION_EMERGENCY_VOID,
    MICRO_ACTION_GRADUATE, MICRO_ACTION_ISO_DELEVERAGE, MICRO_ACTION_RECLAIM_BOND,
    MICRO_ACTION_RELEASE_FUNDING_CHILD, MICRO_ACTION_SETTLE_ISOLATED_PNL, MICRO_ACTION_TOPUP_BOND,
    TIF_FILL_OR_KILL,
};
use crate::slab::{
    cancel_order_slot, check_perp_oi_cap, recompute_perp_slot_convex_multipliers,
    release_maker_collateral, require_prob_weighted_event_present,
};
use crate::state::{
    set_micro_mode, GlobalConfig, LiquidityVault, LpPosition, MarginAccount, MarketState,
    OrderbookSlab, OutcomePositionSlot, ANOMALY_COOLDOWN_SEC, DCR_STATE_FINALIZED,
    DCR_STATE_UNRESOLVED, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
    LEVERAGE_MODE_TRANCHED_COLLAR, MARKET_STATUS_ACTIVE, MARKET_STATUS_REDUCE_ONLY,
    MARKET_STATUS_RESOLVED, MAX_OUTCOME_SLOTS, MAX_PERP_SLOTS, MICRO_EMERGENCY_VOID_DCR_GRACE_S,
    MICRO_EMERGENCY_VOID_PYTH_GRACE_S, MICRO_FLAG_BOND_RECLAIMED, MICRO_FLAG_BOND_SLASHED,
    MICRO_FLAG_EMERGENCY_VOIDED, MICRO_FLAG_GRADUATED, MICRO_FLAG_ISOLATED, MICRO_FLAG_WIND_DOWN,
    MICRO_FUNDING_VOLUNTARY_LOCK_S, MICRO_GRAD_BOND_LOCK_S, MICRO_GRAD_CKPT_MAX_DT_S,
    MICRO_GRAD_CKPT_MIN_DT_S, MICRO_GRAD_MIN_DEPTH_KUSD, ORDER_FLAG_ACTIVE, PAUSE_FLAG_WITHDRAWALS,
    RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH, SIMPLEX_FLAG_EMERGENCY_VOID,
    SIMPLEX_FLAG_WINNER_LOCKED, SLAB_MAX_ORDERS, VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
};

// ============================================================================
// CRANKLESS EPOCH-ANCHORED `pm-AMM` DECAY & MULTI-LP SHARE ENGINE (`0x31`)
// ============================================================================

/// Synchronize the market's Dynamic `pm-AMM` reserves and per-share accumulators up to `now_ts_s`
/// using the Epoch-Anchored Crankless Decay engine (`0 ULP` multi-step drift, `02-quant-whitepaper.md`).
#[inline(never)]
pub fn sync_market_amm_decay(market: &mut MarketState, now_ts_s: i64) {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME || market.expiry_ts_s <= 0 {
        return;
    }
    let (
        epoch_x,
        epoch_y,
        epoch_l,
        epoch_tau,
        epoch_merged,
        epoch_bled_yes,
        epoch_bled_no,
        epoch_acc_u,
        epoch_acc_y,
        epoch_acc_n,
    ) = market.get_amm_epoch_anchor();
    if epoch_l <= 0 || epoch_tau == 0 {
        return;
    }

    let prev_tau = (market.expiry_ts_s - market.amm_last_decay_ts_s).max(60) as u64;
    let new_tau = (market.expiry_ts_s - now_ts_s).max(60) as u64;
    if new_tau >= prev_tau {
        return;
    }

    let anchor = EpochDecayAnchor {
        epoch_x_q64: epoch_x,
        epoch_y_q64: epoch_y,
        epoch_l_q64: epoch_l,
        epoch_tau_sec: epoch_tau,
        epoch_acc_usdc_q64: epoch_acc_u,
        epoch_acc_yes_q64: epoch_acc_y,
        epoch_acc_no_q64: epoch_acc_n,
        epoch_merged_usdc: epoch_merged / 1_000_000,
        epoch_bled_yes,
        epoch_bled_no,
    };

    let sub_dollar_rem_micro = epoch_merged % 1_000_000;
    let prev_merged_pairs = market.amm_bled_usdc_micro / 1_000_000;
    let out = sync_epoch_decay(
        &anchor,
        prev_merged_pairs,
        prev_tau,
        new_tau,
        market.amm_total_lp_shares,
    );

    market.amm_yes_reserve_q64 = AlignedI128::from_i128(out.active_x_q64);
    market.amm_no_reserve_q64 = AlignedI128::from_i128(out.active_y_q64);
    market.amm_l_eff_q64 = AlignedI128::from_i128(out.active_l_q64);
    market.amm_last_decay_ts_s = now_ts_s;
    market.acc_usdc_per_share_q64 = AlignedI128::from_i128(out.acc_usdc_per_share_q64);
    market.acc_yes_per_share_q64 = AlignedI128::from_i128(out.acc_yes_per_share_q64);
    market.acc_no_per_share_q64 = AlignedI128::from_i128(out.acc_no_per_share_q64);
    market.amm_bled_usdc_micro = out
        .total_merged_usdc
        .saturating_mul(1_000_000)
        .saturating_add(sub_dollar_rem_micro);
    market.amm_bled_yes_lots = out.total_bled_yes;
    market.amm_bled_no_lots = out.total_bled_no;

    // Auto-merging `newly_merged_pairs` of bled `YES + NO` pairs burns those pairs into riskless USDC
    market.vault_minted_pairs_lots = market
        .vault_minted_pairs_lots
        .saturating_sub(out.newly_merged_pairs);
    market.open_interest_lots = market
        .open_interest_lots
        .saturating_sub(out.newly_merged_pairs);

    // Keep cached `amm_score_z_q64` / `amm_phi_z_q64` / `mark_price_q64` 0-ULP consistent
    // with floor-rounded `(active_x_q64, active_y_q64, active_l_q64)` after proportional decay.
    if out.active_l_q64 > 0 {
        crate::hybrid_router::refresh_market_amm_cached_price_only(market);
    }
}

/// Verify that EVERY active Perp slot and EVERY active Outcome slot on `margin` has its
/// matching verified `MarketState` supplied in `mkt_refs` (`[P1-4]`, `[P0-2]`), preventing
/// callers from omitting underwater positions or falling back to stale cached marks.
#[inline]
pub fn verify_complete_active_markets(
    margin: &MarginAccount,
    mkt_refs: &[&MarketState],
) -> MeridianResult<()> {
    verify_complete_active_markets_with_anomaly(margin, mkt_refs, false)
}

/// Extended completeness verifier (`[P1-RPI-5]` + `#75` §4.1):
/// - When `require_anomaly_markets == true` (`0x30`/`0x31`/`0x32`/`0x40`/`0x41`/`0x42`), also requires
///   read-only `MarketState` for any slot with `is_perp_slot_anomaly_profit(i)` so an attacker cannot
///   omit a cooling market to escape unwarmed anomaly profit checks.
/// - Always requires the linked Binary `event_mkt` for active `is_contingent_perp()` AND
///   `is_prob_weighted_equation()` slots.
#[inline(never)]
pub fn verify_complete_active_markets_with_anomaly(
    margin: &MarginAccount,
    mkt_refs: &[&MarketState],
    require_anomaly_markets: bool,
) -> MeridianResult<()> {
    for (i, p) in margin.perp_positions.iter().enumerate() {
        let has_core_activity = p.is_active != 0
            || p.base_lots != 0
            || p.quote_entry_micro_usdc != 0
            || (margin.is_contingent_perp_slot(i) && p.realized_pnl_micro != 0)
            || p.locked_bid_lots != 0
            || p.locked_ask_lots != 0;
        let has_anomaly = require_anomaly_markets && margin.is_perp_slot_anomaly_profit(i);
        if has_core_activity || has_anomaly {
            let Some(perp_mkt) = mkt_refs.iter().find(|m| {
                m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
            }) else {
                return Err(MeridianError::MissingMarketState);
            };
            // Kill-Shot #1: Active contingent perp slots MUST also supply their linked Binary event market
            // so resolved-FOR activation PnL/margin can never be concealed!
            if has_core_activity && perp_mkt.is_contingent_perp() {
                let ev_id = perp_mkt.contingent_event_market_id();
                let has_event = mkt_refs.iter().any(|m| {
                    m.market_id == ev_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME
                });
                if !has_event {
                    return Err(MeridianError::MissingMarketState);
                }
            }
            // Invention #5 (`#75` §4.1): Active `PROB_WEIGHTED` Perp slots MUST supply their linked Binary event market!
            if has_core_activity && perp_mkt.is_prob_weighted_equation() {
                let ev_id = perp_mkt.equation_linked_event_mkt_id();
                let has_event = mkt_refs.iter().any(|m| {
                    m.market_id == ev_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME
                });
                if !has_event {
                    return Err(MeridianError::MissingMarketState);
                }
            }
        }
    }
    for o in &margin.outcome_positions {
        let has_outcome_activity = o.is_active != 0
            || o.yes_lots != 0
            || o.no_lots != 0
            || o.locked_order_lots != 0
            || o.tranche_tail_debt_micro != 0
            || o.tranche_trader_collateral_micro != 0;
        if has_outcome_activity {
            let found = mkt_refs.iter().any(|m| {
                m.market_id == o.market_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME
            });
            if !found {
                return Err(MeridianError::MissingMarketState);
            }
        }
    }
    Ok(())
}

/// Opportunistically clear expired `PERP_SLOT_ANOMALY_PROFIT_BIT(i)` flags (`rem_s == 0`)
/// and zero `realized_pnl_micro` on inactive slots (`[P1-RPI-4]`).
#[inline(never)]
pub fn clear_expired_anomaly_profit_slots(
    margin: &mut MarginAccount,
    markets: &[&MarketState],
    now_ts_s: i64,
) {
    for i in 0..MAX_PERP_SLOTS {
        if margin.is_perp_slot_anomaly_profit(i) {
            let mkt_id = margin.perp_positions[i].market_id;
            if let Some(pm) = markets
                .iter()
                .copied()
                .find(|m| m.market_id == mkt_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME)
            {
                if pm.anomaly_cooldown_remaining_s(now_ts_s) == 0 {
                    margin.set_perp_slot_anomaly_profit(i, false);
                    if margin.perp_positions[i].is_active == 0 {
                        margin.perp_positions[i].realized_pnl_micro = 0;
                    }
                }
            }
        }
    }
}

/// Compute total linearly-unwarmed anomaly cooldown profit (`Invention #4B`, `[P1-RPI-5]`) across all
/// non-contingent `LinearPerp` slots with an active 10-minute anomaly cooldown.
#[inline(never)]
pub fn compute_unwarmed_anomaly_profit_micro(
    margin: &MarginAccount,
    markets: &[&MarketState],
    now_ts_s: i64,
) -> i64 {
    let mut total_unwarmed: i64 = 0;
    for i in 0..MAX_PERP_SLOTS {
        let p = &margin.perp_positions[i];
        let armed = margin.is_perp_slot_anomaly_profit(i);
        if p.is_active == 0 && !armed {
            continue;
        }
        let Some(pm) = markets
            .iter()
            .copied()
            .find(|m| m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME)
        else {
            continue;
        };
        if pm.is_contingent_perp() || pm.is_micro_slab() {
            continue;
        }
        let rem_s = pm.anomaly_cooldown_remaining_s(now_ts_s) as i128;
        if rem_s == 0 {
            continue;
        }
        let upnl_pos: i128 = if p.is_active != 0 && p.base_lots != 0 {
            // `[G3.8c-P2-4b]`: Resolve live `PROB_WEIGHTED` mark instead of raw `mark_price_q64 >> 64`!
            let mark_micro =
                resolve_perp_mark_micro(pm.market_id, pm.mark_price_q64, 0, markets).max(1) as i128;
            let cum_now = if p.base_lots >= 0 {
                pm.cum_funding_long_q64.to_i128()
            } else {
                pm.cum_funding_short_q64.to_i128()
            };
            let pending_owed = compute_perp_funding_owed_micro(
                p.base_lots,
                cum_now.saturating_sub(p.last_cum_funding_q64.to_i128()),
            ) as i128;
            ((p.base_lots as i128) * mark_micro + (p.quote_entry_micro_usdc as i128) - pending_owed)
                .max(0)
        } else {
            0
        };
        let rpnl_pos: i128 = if armed {
            (p.realized_pnl_micro as i128).max(0)
        } else {
            0
        };
        let combined = upnl_pos.saturating_add(rpnl_pos);
        if combined > 0 {
            let unwarmed_i = crate::mul_div_u128_floor(
                combined as u128,
                rem_s as u128,
                ANOMALY_COOLDOWN_SEC as u128,
            );
            total_unwarmed = total_unwarmed.saturating_add(unwarmed_i.min(i64::MAX as u128) as i64);
        }
    }
    total_unwarmed
}

/// Opcode `0x31`: `ProvidePmAmmLiquidity` — Deposit or withdraw `pm-AMM` LP shares with
/// zero late-LP share dilution and exact epoch re-anchoring.
pub fn provide_pm_amm_liquidity(
    now_ts_s: i64,
    market: &mut MarketState,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut LpPosition,
    args: &PmAmmLpArgs,
) -> MeridianResult<(u64, u64, u64)> {
    provide_pm_amm_liquidity_with_markets(None, now_ts_s, market, lp_margin, lp_pos, &[], args)
}

struct AmmLpDepositSnap {
    usdc: i64,
    yes: i64,
    no: i64,
    debt_cents: u32,
}

#[inline(never)]
fn verify_amm_lp_deposit_margin(
    opt_global: Option<&GlobalConfig>,
    market: &MarketState,
    lp_margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
    slot_idx: usize,
    snap: AmmLpDepositSnap,
) -> MeridianResult<()> {
    let rollback = |m: &mut MarginAccount| {
        m.usdc_balance_micro = snap.usdc;
        m.outcome_positions[slot_idx].yes_lots = snap.yes;
        m.outcome_positions[slot_idx].no_lots = snap.no;
        m.sync_active_masks();
    };
    let Some(global) = opt_global else {
        rollback(lp_margin);
        return Err(MeridianError::MissingMarketState);
    };
    let mut m_slice: [&MarketState; 17] = [market; 17];
    let mut m_len = 1usize;
    for em in extra_markets.iter().take(16) {
        m_slice[m_len] = *em;
        m_len += 1;
    }
    if let Err(e) = verify_complete_active_markets_with_anomaly(lp_margin, &m_slice[..m_len], true)
    {
        rollback(lp_margin);
        return Err(e);
    }
    clear_expired_anomaly_profit_slots(lp_margin, &m_slice[..m_len], now_ts_s);
    let (h_init, eq_init, _, _) = evaluate_margin_account_span_health_with_markets(
        global,
        lp_margin,
        &m_slice[..m_len],
        now_ts_s,
        false,
    );
    let next_eff_usdc = lp_margin.effective_usdc_for_spot_backing(lp_margin.usdc_balance_micro);
    let post_lp_debt_cents = lp_margin.realized_borrowed_usdc_cents();
    // `[RT-P0-1]`: Permissionless isolated outcomes require strict cash-only USDC on `0x31` Deposit!
    let micro_cash_failed = market.is_micro_outcome_pre_grad()
        && (lp_margin.usdc_balance_micro < 0
            || next_eff_usdc < 0
            || post_lp_debt_cents > snap.debt_cents);
    let spot_unbacked = next_eff_usdc < 0
        && conservative_net_spot_collateral_micro(
            global,
            next_eff_usdc,
            lp_margin.sol_lamports,
            lp_margin.jitosol_lamports,
            false,
        ) < 0;
    if h_init < 10_000 || eq_init < 0 || spot_unbacked || micro_cash_failed {
        rollback(lp_margin);
        return Err(MeridianError::InsufficientMargin);
    }
    if let Err(e) = global.check_borrow_cap_delta(snap.debt_cents, post_lp_debt_cents) {
        rollback(lp_margin);
        return Err(e);
    }
    Ok(())
}

struct PmAmmStateCtx {
    active_x: i128,
    active_y: i128,
    active_l: i128,
    acc_u: i128,
    acc_y: i128,
    acc_n: i128,
    now_ts_s: i64,
    new_tau_s: u64,
    slot_idx: usize,
    share_amount: u64,
}

#[inline(never)]
fn update_amm_reserves_and_anchor(
    market: &mut MarketState,
    reserves: (i128, i128, i128),
    next_total_shares: u64,
    now_ts_s: i64,
    anchor_tau: u64,
) {
    let (new_x, new_y, new_l) = reserves;
    market.amm_yes_reserve_q64 = AlignedI128::from_i128(new_x);
    market.amm_no_reserve_q64 = AlignedI128::from_i128(new_y);
    market.amm_l_eff_q64 = AlignedI128::from_i128(new_l);
    market.amm_total_lp_shares = next_total_shares;
    let (ax, ay, al) = if next_total_shares == 0 {
        (0, 0, 0)
    } else {
        (new_x, new_y, new_l)
    };
    if market.market_status == MARKET_STATUS_ACTIVE {
        market.amm_last_decay_ts_s = now_ts_s;
    }
    market.set_amm_epoch_anchor(
        ax,
        ay,
        al,
        anchor_tau,
        market.amm_bled_usdc_micro,
        market.amm_bled_yes_lots,
        market.amm_bled_no_lots,
    );
    if next_total_shares != 0 && market.market_status == MARKET_STATUS_ACTIVE {
        update_market_amm_cached_score(market);
    }
}

#[inline(never)]
fn provide_pm_amm_deposit(
    opt_global: Option<&GlobalConfig>,
    market: &mut MarketState,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut LpPosition,
    extra_markets: &[&MarketState],
    ctx: &PmAmmStateCtx,
) -> MeridianResult<(u64, u64, u64)> {
    // `[P0-OR-1]` (`#78`): Reject deposits into empty/drained pools (`total_lp_shares == 0 || L < ONE_Q64`)
    // to permanently eliminate ghost-reserve LP drain attacks!
    if market.amm_total_lp_shares == 0
        || ctx.active_l < ONE_Q64
        || ctx.active_x < ONE_Q64
        || ctx.active_y < ONE_Q64
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let next_total_shares = market
        .amm_total_lp_shares
        .checked_add(ctx.share_amount)
        .ok_or(MeridianError::MathOverflow)?;
    let next_lp_shares = lp_pos
        .lp_shares
        .checked_add(ctx.share_amount)
        .ok_or(MeridianError::MathOverflow)?;

    let (dx_in_q64, dy_in_q64, dl_in_q64, debt_u, debt_y, debt_n) = compute_lp_deposit(
        ctx.active_x,
        ctx.active_y,
        ctx.active_l,
        market.amm_total_lp_shares,
        ctx.share_amount,
        ctx.acc_u,
        ctx.acc_y,
        ctx.acc_n,
    );
    // Bunni v2 dust-LP guard (`#72` + `#78`): reject `dl_in_q64 == 0` deposits!
    if dl_in_q64 <= 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let dx_u128 = ((dx_in_q64.max(0) as u128).saturating_add((ONE_Q64 as u128) - 1)) >> 64;
    let dy_u128 = ((dy_in_q64.max(0) as u128).saturating_add((ONE_Q64 as u128) - 1)) >> 64;
    let dx_lots = u64::try_from(dx_u128.max(1)).map_err(|_| MeridianError::MathOverflow)?;
    let dy_lots = u64::try_from(dy_u128.max(1)).map_err(|_| MeridianError::MathOverflow)?;
    let dx_i64 = i64::try_from(dx_lots).map_err(|_| MeridianError::MathOverflow)?;
    let dy_i64 = i64::try_from(dy_lots).map_err(|_| MeridianError::MathOverflow)?;

    // Allow LP to supply existing YES/NO shares OR auto-mint missing shares from USDC ($1.00/pair)
    let prev_usdc = lp_margin.usdc_balance_micro;
    let pre_lp_debt_cents = lp_margin.realized_borrowed_usdc_cents();
    let prev_yes = lp_margin.outcome_positions[ctx.slot_idx].yes_lots;
    let prev_no = lp_margin.outcome_positions[ctx.slot_idx].no_lots;
    let miss_yes = dx_lots.saturating_sub(prev_yes.max(0) as u64);
    let miss_no = dy_lots.saturating_sub(prev_no.max(0) as u64);
    let mint_pairs = miss_yes.max(miss_no);

    if mint_pairs > 0 {
        let cost_u64 = mint_pairs
            .checked_mul(1_000_000)
            .ok_or(MeridianError::MathOverflow)?;
        let cost_micro = i64::try_from(cost_u64).map_err(|_| MeridianError::MathOverflow)?;
        let mint_i64 = i64::try_from(mint_pairs).map_err(|_| MeridianError::MathOverflow)?;
        if lp_margin.usdc_balance_micro < cost_micro {
            return Err(MeridianError::InsufficientMargin);
        }
        lp_margin.usdc_balance_micro = lp_margin
            .usdc_balance_micro
            .checked_sub(cost_micro)
            .ok_or(MeridianError::MathOverflow)?;
        lp_margin.outcome_positions[ctx.slot_idx].yes_lots = lp_margin.outcome_positions
            [ctx.slot_idx]
            .yes_lots
            .checked_add(mint_i64)
            .ok_or(MeridianError::MathOverflow)?;
        lp_margin.outcome_positions[ctx.slot_idx].no_lots = lp_margin.outcome_positions
            [ctx.slot_idx]
            .no_lots
            .checked_add(mint_i64)
            .ok_or(MeridianError::MathOverflow)?;
    }

    lp_margin.outcome_positions[ctx.slot_idx].yes_lots = lp_margin.outcome_positions[ctx.slot_idx]
        .yes_lots
        .checked_sub(dx_i64)
        .ok_or(MeridianError::MathOverflow)?;
    lp_margin.outcome_positions[ctx.slot_idx].no_lots = lp_margin.outcome_positions[ctx.slot_idx]
        .no_lots
        .checked_sub(dy_i64)
        .ok_or(MeridianError::MathOverflow)?;
    lp_margin.sync_active_masks();

    // Enforce mandatory `GlobalConfig` + complete active `MarketState`s + SPAN health (`[P1-4]`, `[P0-2]`)
    verify_amm_lp_deposit_margin(
        opt_global,
        market,
        lp_margin,
        extra_markets,
        ctx.now_ts_s,
        ctx.slot_idx,
        AmmLpDepositSnap {
            usdc: prev_usdc,
            yes: prev_yes,
            no: prev_no,
            debt_cents: pre_lp_debt_cents,
        },
    )?;

    let new_x = ctx
        .active_x
        .checked_add((dx_lots as i128) << 64)
        .ok_or(MeridianError::MathOverflow)?;
    let new_y = ctx
        .active_y
        .checked_add((dy_lots as i128) << 64)
        .ok_or(MeridianError::MathOverflow)?;
    let new_l = ctx
        .active_l
        .checked_add(dl_in_q64)
        .ok_or(MeridianError::MathOverflow)?;
    let next_minted_pairs = market
        .vault_minted_pairs_lots
        .checked_add(mint_pairs)
        .ok_or(MeridianError::MathOverflow)?;
    let next_oi_lots = market
        .open_interest_lots
        .checked_add(mint_pairs)
        .ok_or(MeridianError::MathOverflow)?;
    market.vault_minted_pairs_lots = next_minted_pairs;
    market.open_interest_lots = next_oi_lots;

    update_amm_reserves_and_anchor(
        market,
        (new_x, new_y, new_l),
        next_total_shares,
        ctx.now_ts_s,
        ctx.new_tau_s,
    );

    lp_pos.lp_shares = next_lp_shares;
    lp_pos.reward_debt_usdc_q64 =
        AlignedI128::from_i128(lp_pos.reward_debt_usdc_q64.to_i128().saturating_add(debt_u));
    lp_pos.reward_debt_yes_q64 =
        AlignedI128::from_i128(lp_pos.reward_debt_yes_q64.to_i128().saturating_add(debt_y));
    lp_pos.reward_debt_no_q64 =
        AlignedI128::from_i128(lp_pos.reward_debt_no_q64.to_i128().saturating_add(debt_n));

    Ok((dx_lots, dy_lots, 0))
}

#[inline(never)]
fn provide_pm_amm_withdraw(
    market: &mut MarketState,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut LpPosition,
    ctx: &PmAmmStateCtx,
) -> MeridianResult<(u64, u64, u64)> {
    if lp_pos.lp_shares < ctx.share_amount || market.amm_total_lp_shares < ctx.share_amount {
        return Err(MeridianError::InsufficientMargin);
    }
    let ratio_num = ctx.share_amount as i128;
    let ratio_den = lp_pos.lp_shares.max(1) as i128;
    let debt_u_slice =
        crate::mul_div_i128_trunc(lp_pos.reward_debt_usdc_q64.to_i128(), ratio_num, ratio_den);
    let debt_y_slice =
        crate::mul_div_i128_trunc(lp_pos.reward_debt_yes_q64.to_i128(), ratio_num, ratio_den);
    let debt_n_slice =
        crate::mul_div_i128_trunc(lp_pos.reward_debt_no_q64.to_i128(), ratio_num, ratio_den);

    let (dx_out_q64, dy_out_q64, dl_out_q64, _usdc_claim_pairs, yes_claim, no_claim) =
        compute_lp_withdrawal(
            ctx.active_x,
            ctx.active_y,
            ctx.active_l,
            market.amm_total_lp_shares,
            ctx.share_amount,
            ctx.acc_u,
            ctx.acc_y,
            ctx.acc_n,
            debt_u_slice,
            debt_y_slice,
            debt_n_slice,
        );

    let next_total_shares = market.amm_total_lp_shares - ctx.share_amount;
    let (dx_lots, dy_lots) = if next_total_shares == 0 {
        (
            ((dx_out_q64 >> 64).max(0) as u64).min((ctx.active_x >> 64).max(0) as u64),
            ((dy_out_q64 >> 64).max(0) as u64).min((ctx.active_y >> 64).max(0) as u64),
        )
    } else {
        (
            ((dx_out_q64 >> 64).max(0) as u64).min(((ctx.active_x - ONE_Q64).max(0) >> 64) as u64),
            ((dy_out_q64 >> 64).max(0) as u64).min(((ctx.active_y - ONE_Q64).max(0) >> 64) as u64),
        )
    };

    // Exact micro-USDC claim across BOTH auto-merged decay pairs AND 80% LP swap fees (`[P1-04]`)
    let shares_q64 = (ctx.share_amount as i128) << 64;
    let raw_usdc_lots_q64 = (mul_q64_floor(shares_q64, ctx.acc_u) - debt_u_slice).max(0);
    let raw_claim_micro =
        ((mul_q64_floor(raw_usdc_lots_q64, 1_000_000i128 << 64)) >> 64).max(0) as u64;
    let avail_pool_usdc = market
        .amm_bled_usdc_micro
        .saturating_add(market.amm_lp_fee_micro_usdc());
    let claim_usdc_micro = raw_claim_micro.min(avail_pool_usdc);
    let from_lp_fees = claim_usdc_micro.min(market.amm_lp_fee_micro_usdc());
    let from_bled = claim_usdc_micro - from_lp_fees;

    let claim_yes_lots = yes_claim.min(market.amm_bled_yes_lots);
    let claim_no_lots = no_claim.min(market.amm_bled_no_lots);

    let total_yes = dx_lots
        .checked_add(claim_yes_lots)
        .ok_or(MeridianError::MathOverflow)?;
    let total_no = dy_lots
        .checked_add(claim_no_lots)
        .ok_or(MeridianError::MathOverflow)?;
    let total_yes_i64 = i64::try_from(total_yes).map_err(|_| MeridianError::MathOverflow)?;
    let total_no_i64 = i64::try_from(total_no).map_err(|_| MeridianError::MathOverflow)?;
    let claim_usdc_i64 =
        i64::try_from(claim_usdc_micro).map_err(|_| MeridianError::MathOverflow)?;

    let next_yes = lp_margin.outcome_positions[ctx.slot_idx]
        .yes_lots
        .checked_add(total_yes_i64)
        .ok_or(MeridianError::MathOverflow)?;
    let next_no = lp_margin.outcome_positions[ctx.slot_idx]
        .no_lots
        .checked_add(total_no_i64)
        .ok_or(MeridianError::MathOverflow)?;
    let next_usdc = lp_margin
        .usdc_balance_micro
        .checked_add(claim_usdc_i64)
        .ok_or(MeridianError::MathOverflow)?;

    let (new_x, new_y, new_l) = if next_total_shares == 0 {
        (0i128, 0i128, 0i128)
    } else {
        (
            ctx.active_x - ((dx_lots as i128) << 64),
            ctx.active_y - ((dy_lots as i128) << 64),
            (ctx.active_l - dl_out_q64).max(ONE_Q64),
        )
    };

    market.sub_amm_lp_fee_micro_usdc(from_lp_fees);
    market.amm_bled_usdc_micro -= from_bled;
    market.amm_bled_yes_lots -= claim_yes_lots;
    market.amm_bled_no_lots -= claim_no_lots;
    if next_total_shares == 0 {
        market.amm_score_z_q64 = AlignedI128::ZERO;
        market.amm_phi_z_q64 = AlignedI128::ZERO;
        // `[BLOCKER P0-A #219]`: Never wipe `_reserved[31..=32]` (`simplex_init_mask` / `K_hi`) on Simplex markets!
        if !market.is_simplex_market() {
            market.set_or_z_offset_q64(0);
        }
    }
    let anchor_tau = if market.market_status == MARKET_STATUS_ACTIVE {
        market.amm_last_decay_ts_s = ctx.now_ts_s;
        ctx.new_tau_s
    } else {
        (market.expiry_ts_s - market.amm_last_decay_ts_s).max(60) as u64
    };
    update_amm_reserves_and_anchor(
        market,
        (new_x, new_y, new_l),
        next_total_shares,
        ctx.now_ts_s,
        anchor_tau,
    );

    lp_pos.lp_shares -= ctx.share_amount;
    lp_pos.reward_debt_usdc_q64 = AlignedI128::from_i128(
        lp_pos
            .reward_debt_usdc_q64
            .to_i128()
            .saturating_sub(debt_u_slice),
    );
    lp_pos.reward_debt_yes_q64 = AlignedI128::from_i128(
        lp_pos
            .reward_debt_yes_q64
            .to_i128()
            .saturating_sub(debt_y_slice),
    );
    lp_pos.reward_debt_no_q64 = AlignedI128::from_i128(
        lp_pos
            .reward_debt_no_q64
            .to_i128()
            .saturating_sub(debt_n_slice),
    );

    lp_margin.outcome_positions[ctx.slot_idx].yes_lots = next_yes;
    lp_margin.outcome_positions[ctx.slot_idx].no_lots = next_no;
    lp_margin.usdc_balance_micro = next_usdc;
    lp_margin.sync_active_masks();

    Ok((total_yes, total_no, claim_usdc_micro))
}

/// Opcode `0x31` with optional `GlobalConfig` and trailing `MarketState` references (`[P0-4, P1-3]`).
/// Supports post-resolution LP withdrawals (`args.is_deposit == 0` when `MARKET_STATUS_RESOLVED`)
/// so LPs can claim `0x23` DCR `lp_rebate` + auto-merged USDC + remaining outcome reserves!
#[inline(never)]
pub fn provide_pm_amm_liquidity_with_markets(
    opt_global: Option<&GlobalConfig>,
    now_ts_s: i64,
    market: &mut MarketState,
    lp_margin: &mut MarginAccount,
    lp_pos: &mut LpPosition,
    extra_markets: &[&MarketState],
    args: &PmAmmLpArgs,
) -> MeridianResult<(u64, u64, u64)> {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.is_deposit != 0 {
        if market.market_status != MARKET_STATUS_ACTIVE {
            return Err(MeridianError::MarketNotActive);
        }
        // `[RT-P0-8]` `FIRST_ORACLE_SYNCED`: Block LP deposits on unsynced permissionless Pyth outcomes (withdrawals stay open!).
        if market.is_micro_pyth_unsynced() {
            return Err(MeridianError::OracleStaleOrInvalid);
        }
    } else if market.market_status != MARKET_STATUS_ACTIVE
        && market.market_status != MARKET_STATUS_RESOLVED
    {
        return Err(MeridianError::MarketNotActive);
    }
    if args.share_amount == 0 || args.share_amount > MAX_ORDER_LOTS {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // Gate 5 `#7` (`H-P1-2`): Reject `0x31` for pre-graduation micro-bound accounts!
    if lp_margin
        .bound_pre_grad_micro_market_id(extra_markets)
        .is_some()
    {
        return Err(MeridianError::UnauthorizedCaller);
    }

    if market.market_status == MARKET_STATUS_ACTIVE {
        sync_market_amm_decay(market, now_ts_s);
    }
    let slot_idx = lp_margin.find_or_alloc_outcome_slot(market)?;
    let ctx = PmAmmStateCtx {
        active_x: market.amm_yes_reserve_q64.to_i128(),
        active_y: market.amm_no_reserve_q64.to_i128(),
        active_l: market.amm_l_eff_q64.to_i128(),
        acc_u: market.acc_usdc_per_share_q64.to_i128(),
        acc_y: market.acc_yes_per_share_q64.to_i128(),
        acc_n: market.acc_no_per_share_q64.to_i128(),
        now_ts_s,
        new_tau_s: (market.expiry_ts_s - now_ts_s).max(60) as u64,
        slot_idx,
        share_amount: args.share_amount,
    };

    if args.is_deposit != 0 {
        provide_pm_amm_deposit(opt_global, market, lp_margin, lp_pos, extra_markets, &ctx)
    } else {
        provide_pm_amm_withdraw(market, lp_margin, lp_pos, &ctx)
    }
}

// ============================================================================
// TRANCHED COLLAR OUTCOME LEVERAGE (`0x32`) — ZERO JUMP BAD DEBT
// ============================================================================

/// Compute live epoch-anchored `(drifted_trader_coll_micro, drifted_floor_bps, drifted_liq_bps)`
/// for a Tranched Collar slot directly from static `tranche_tail_debt_micro` and `mul_q64_floor`
/// (`[P2-1]`, `[P0-5]`), guaranteeing 100% crank-frequency path independence, exact
/// `tranche_trader_collateral_micro + lots * collar_floor_bps * 100 == const` conservation,
/// and bit-for-bit Rust/TS parity.
#[inline(never)]
pub fn compute_live_collar_drift(
    pos: &OutcomePositionSlot,
    cum_tail_now_q64: i128,
) -> (u64, u16, u16) {
    let lots = pos.yes_lots.max(0) as u64;
    if lots == 0 {
        let liq = pos
            .collar_floor_bps
            .saturating_add(pos.collar_liq_buffer_bps)
            .min(9_999);
        return (
            pos.tranche_trader_collateral_micro,
            pos.collar_floor_bps,
            liq,
        );
    }
    let denom = lots.saturating_mul(100).max(1);
    let cur_floor_micro = denom.saturating_mul(pos.collar_floor_bps as u64);
    let total_entry_micro = pos
        .tranche_trader_collateral_micro
        .saturating_add(cur_floor_micro);
    let init_floor_bps = ((pos.tranche_tail_debt_micro / denom).min(9_999)) as u16;
    let init_trader_coll_micro = total_entry_micro.saturating_sub(pos.tranche_tail_debt_micro);
    let (_, _, drifted_floor, _) = accrue_tail_funding_drift_bps(
        lots,
        init_floor_bps,
        init_trader_coll_micro,
        pos.tranche_tail_debt_micro,
        cum_tail_now_q64,
        pos.last_cum_tail_funding_q64.to_i128(),
        pos.collar_liq_buffer_bps,
    );
    let eff_floor = drifted_floor.max(pos.collar_floor_bps);
    let eff_floor_micro = denom.saturating_mul(eff_floor as u64);
    let rem_whole_bps_trader = total_entry_micro.saturating_sub(eff_floor_micro);
    let eff_liq = eff_floor
        .saturating_add(pos.collar_liq_buffer_bps)
        .min(9_999);
    (rem_whole_bps_trader, eff_floor, eff_liq)
}

/// Lazily synchronize `collar_floor_bps` and whole-bps `tranche_trader_collateral_micro`
/// on all active Tranched Collar slots belonging to `market.market_id` directly from their
/// static `tranche_tail_debt_micro` and `last_cum_tail_funding_q64` epoch anchor (`[P2-1]`).
#[inline]
pub fn sync_collar_slots_drift_lazy(market: &MarketState, margin: &mut MarginAccount) {
    let cum_now = market.cum_tail_funding_q64.to_i128();
    for pos in &mut margin.outcome_positions {
        if pos.is_active != 0
            && pos.market_id == market.market_id
            && pos.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR
            && pos.yes_lots > 0
        {
            let (rem_trader, eff_floor, _) = compute_live_collar_drift(pos, cum_now);
            pos.collar_floor_bps = eff_floor;
            pos.tranche_trader_collateral_micro = rem_trader;
        }
    }
}

/// Opcode `0x32`: `OpenTranchedCollar` — Opens a $2\times\text{--}10\times$ leveraged binary outcome
/// position backed by REAL 3-party counterparty execution on the hybrid `OrderbookSlab` + `pm-AMM` book
/// (`c_trader + c_tail + c_short == $1.00`, `[P0-01]`), verifying Junior Tail Vault single-market (`<=3%`),
/// risk-group (`<=9%`), and utilization (`<=80%`) caps.
#[allow(clippy::too_many_arguments)]
pub fn open_tranched_collar(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    trader_margin: &mut MarginAccount,
    tail_vault: &mut LiquidityVault,
    maker_margins: &mut [&mut MarginAccount],
    args: &TranchedCollarArgs,
) -> MeridianResult<u64> {
    open_tranched_collar_with_markets(
        global,
        now_ts_s,
        market,
        slab,
        trader_margin,
        tail_vault,
        maker_margins,
        &[],
        args,
    )
}

/// Opcode `0x32` with optional trailing read-only `MarketState` references (`[P0-4]`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn open_tranched_collar_with_markets(
    global: &GlobalConfig,
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    trader_margin: &mut MarginAccount,
    tail_vault: &mut LiquidityVault,
    maker_margins: &mut [&mut MarginAccount],
    extra_markets: &[&MarketState],
    args: &TranchedCollarArgs,
) -> MeridianResult<u64> {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME || market.is_micro_slab() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if market.market_status != MARKET_STATUS_ACTIVE {
        return Err(MeridianError::MarketNotActive);
    }
    if tail_vault.vault_kind != VAULT_KIND_JUNIOR_TAIL {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if args.lots == 0 || args.lots > MAX_ORDER_LOTS {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // Gate 5 `#7` (`H-P1-2`): Reject `0x32` for pre-graduation micro-bound accounts!
    if trader_margin
        .bound_pre_grad_micro_market_id(extra_markets)
        .is_some()
    {
        return Err(MeridianError::UnauthorizedCaller);
    }

    let liq_buffer_bps: u16 = 200; // 2% diffusion liquidation buffer above floor
    let quote = decompose_tranched_collar_micro(
        args.lots,
        args.limit_price_bps,
        args.floor_bps,
        liq_buffer_bps,
    )
    .ok_or(MeridianError::InvalidLeverageParameters)?;
    let c_tail_i64 = i64::try_from(quote.c_tail_micro).map_err(|_| MeridianError::MathOverflow)?;
    let lots_i64 = i64::try_from(args.lots).map_err(|_| MeridianError::MathOverflow)?;

    let m_idx = (market.market_id as usize) % 32;
    let g_idx = (market.risk_group_id as usize) % 4;
    if !check_vault_allocation_caps(
        tail_vault.total_equity_micro_usdc,
        tail_vault.locked_exposure_micro_usdc,
        tail_vault.market_exposure_micro_usdc[m_idx],
        tail_vault.group_exposure_micro_usdc[g_idx],
        quote.c_tail_micro,
        tail_vault.max_single_market_cap_bps.max(300),
        tail_vault.max_group_cap_bps.max(900),
        tail_vault.max_utilization_bps.max(8_000),
    ) {
        return Err(MeridianError::VaultVaRCapExceeded);
    }

    // Advance JuniorTailVault's junior floor tranche `c_tail_micro` so atomic hybrid execution
    // sweeps real short counterparty liquidity (`c_short = $1.00 - P_exec`) on `slab` + `pm-AMM`!
    let pre_trader_debt_cents = trader_margin.realized_borrowed_usdc_cents();
    let usdc_before = trader_margin.usdc_balance_micro;
    trader_margin.usdc_balance_micro = trader_margin
        .usdc_balance_micro
        .checked_add(c_tail_i64)
        .ok_or(MeridianError::MathOverflow)?;

    let fill = match execute_hybrid_trade_with_markets(
        global,
        now_ts_s,
        market,
        slab,
        trader_margin,
        maker_margins,
        extra_markets,
        &HybridTradeArgs {
            side: 1,  // Buy
            is_no: 0, // YES
            limit_price_bps: args.limit_price_bps,
            max_lots: args.lots,
            tif: TIF_FILL_OR_KILL,
        },
    ) {
        Ok(f) => f,
        Err(e) => {
            trader_margin.usdc_balance_micro = usdc_before;
            return Err(e);
        }
    };

    let trader_eff_usdc =
        trader_margin.effective_usdc_for_spot_backing(trader_margin.usdc_balance_micro);
    let net_spot_after_collar = conservative_net_spot_collateral_micro(
        global,
        trader_eff_usdc,
        trader_margin.sol_lamports,
        trader_margin.jitosol_lamports,
        false,
    );
    if fill.total_filled_lots != args.lots || (trader_eff_usdc < 0 && net_spot_after_collar < 0) {
        return Err(MeridianError::InsufficientMargin);
    }
    global.check_borrow_cap_delta(
        pre_trader_debt_cents,
        trader_margin.realized_borrowed_usdc_cents(),
    )?;

    if market.is_micro_slab_pre_grad() && fill.maker_rebate_micro_usdc != 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let total_paid_micro = fill.usdc_delta_taker_micro.saturating_neg().max(0) as u64;
    let total_fees_micro = fill
        .protocol_fee_micro_usdc
        .saturating_add(fill.maker_rebate_micro_usdc);
    let ex_fee_paid_micro = total_paid_micro.saturating_sub(total_fees_micro);
    let min_exec_micro = args
        .lots
        .saturating_mul((args.floor_bps.saturating_add(liq_buffer_bps)) as u64)
        .saturating_mul(100);

    // Reject if actual market execution price fell at or below `floor_bps + liq_buffer_bps`
    if ex_fee_paid_micro < min_exec_micro || total_paid_micro <= quote.c_tail_micro {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let c_trader_actual_ex_fee = ex_fee_paid_micro - quote.c_tail_micro;
    let exec_prob_bps = ((ex_fee_paid_micro / args.lots.max(1)) / 100).clamp(1, 9_999) as u16;

    // Transfer the newly acquired `args.lots` YES shares from the 1x spot slot into the isolated Collar slot
    let spot_slot = trader_margin.find_or_alloc_outcome_slot(market)?;
    let spot_ref = trader_margin
        .outcome_positions
        .get_mut(spot_slot)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    if spot_ref.yes_lots < lots_i64 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    spot_ref.yes_lots -= lots_i64;

    sync_collar_slots_drift_lazy(market, trader_margin);
    let slot_idx = trader_margin.find_or_alloc_collar_slot(market, quote.floor_bps)?;
    if let Some(pos) = trader_margin.outcome_positions.get_mut(slot_idx) {
        if pos.yes_lots > 0
            && pos.last_cum_tail_funding_q64.to_i128() != market.cum_tail_funding_q64.to_i128()
        {
            let (rem_old, _, _) =
                compute_live_collar_drift(pos, market.cum_tail_funding_q64.to_i128());
            pos.tranche_trader_collateral_micro = rem_old;
        }
        pos.yes_lots = pos
            .yes_lots
            .checked_add(lots_i64)
            .ok_or(MeridianError::MathOverflow)?;
        pos.tranche_trader_collateral_micro = pos
            .tranche_trader_collateral_micro
            .checked_add(c_trader_actual_ex_fee)
            .ok_or(MeridianError::MathOverflow)?;
        pos.tranche_tail_debt_micro = pos
            .tranche_tail_debt_micro
            .checked_add(quote.c_tail_micro)
            .ok_or(MeridianError::MathOverflow)?;
        pos.collar_floor_bps = quote.floor_bps;
        pos.collar_liq_buffer_bps = liq_buffer_bps;
        pos.leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
        pos.last_cum_tail_funding_q64 = market.cum_tail_funding_q64;
        pos.cached_mark_prob_bps = exec_prob_bps;
    }
    trader_margin.sync_active_masks();

    tail_vault.locked_exposure_micro_usdc = tail_vault
        .locked_exposure_micro_usdc
        .checked_add(quote.c_tail_micro)
        .ok_or(MeridianError::MathOverflow)?;
    if let Some(m_exp) = tail_vault.market_exposure_micro_usdc.get_mut(m_idx) {
        *m_exp = m_exp
            .checked_add(quote.c_tail_micro)
            .ok_or(MeridianError::MathOverflow)?;
    }
    if let Some(g_exp) = tail_vault.group_exposure_micro_usdc.get_mut(g_idx) {
        *g_exp = g_exp
            .checked_add(quote.c_tail_micro)
            .ok_or(MeridianError::MathOverflow)?;
    }
    market.add_tail_vault_backed_micro_usdc(quote.c_tail_micro);
    market.add_collar_minted_lots(args.lots);

    let mut m_buf = [&*market; 17];
    let m_slice = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
    verify_complete_active_markets_with_anomaly(trader_margin, m_slice, true)?;
    clear_expired_anomaly_profit_slots(trader_margin, m_slice, now_ts_s);
    let (h_init, _, _, _) = evaluate_margin_account_span_health_with_markets(
        global,
        trader_margin,
        m_slice,
        now_ts_s,
        false,
    );
    if h_init < 10_000 {
        return Err(MeridianError::InsufficientMargin);
    }

    Ok(quote.c_tail_micro)
}

// ============================================================================
// STACK-SAFE (`<184B`) SPAN-ON-SVM EVALUATOR & PARTIAL LIQUIDATION (`0x20`)
// ============================================================================

#[inline(never)]
pub fn resolve_perp_mark_micro(
    market_id: u16,
    cached_mark_q64: AlignedI128,
    g_spot: i64,
    markets: &[&MarketState],
) -> i64 {
    for m in markets {
        if m.market_id == market_id {
            // `[P0-EQ-1]` + `[G3.8c-P0-1]`: For `PROB_WEIGHTED` equation markets, derive live
            // `(S_A * 10^k) * P_live` directly from `m.index_price_q64` (which ALREADY stores
            // `raw_spot_micro * 10^scale_exp` in `0x01`/`0x02`!) with `scale_exp = 0` so there
            // is NEVER `10^scale_exp` double-scaling!
            if m.equation_op() == EQ_OP_PROB_WEIGHTED {
                if let Some(ev) =
                    find_live_outcome_market(m.equation_linked_event_mkt_id(), markets)
                {
                    let s_a = (m.index_price_q64.to_i128() >> 64).max(0) as u64;
                    if s_a > 0 {
                        let p_live_q64 = if ev.market_status == MARKET_STATUS_RESOLVED {
                            bps_to_q64(ev.resolved_outcome_bps)
                        } else {
                            ev.mark_price_q64.to_i128().clamp(0, ONE_Q64)
                        };
                        if let Some(live_eq) = meridian_math::eval_market_equation_micro_usdc(
                            EQ_OP_PROB_WEIGHTED,
                            s_a,
                            0,
                            p_live_q64,
                            0,
                            0,
                            m.tick_size_micro_usdc.max(1) as u64,
                        ) {
                            return live_eq.min(i64::MAX as u64) as i64;
                        }
                    }
                }
            }
            let live = (m.mark_price_q64.to_i128() >> 64) as i64;
            if live > 0 {
                return live;
            }
        }
    }
    // Note (`[P0-04]` fix): NEVER take `.max(g_spot)`! If `market_id` wasn't passed directly,
    // use live oracle `g_spot` when positive, falling back to `cached_mark_q64` only if `g_spot <= 0`.
    if g_spot > 0 {
        g_spot
    } else {
        (cached_mark_q64.to_i128() >> 64).max(1) as i64
    }
}

#[inline(never)]
fn resolve_outcome_mark_bps(market_id: u16, cached_prob_bps: u16, markets: &[&MarketState]) -> u16 {
    for m in markets {
        if m.market_id == market_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            return ((m.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
        }
    }
    if cached_prob_bps == 0 {
        5_000
    } else {
        cached_prob_bps.clamp(1, 9_999)
    }
}

fn find_live_outcome_market<'a>(
    market_id: u16,
    markets: &[&'a MarketState],
) -> Option<&'a MarketState> {
    for m in markets {
        if m.market_id == market_id && m.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
            return Some(*m);
        }
    }
    None
}

#[inline(always)]
fn is_macro_corner_outcome(o: &OutcomePositionSlot) -> bool {
    (o.risk_group_id as usize) >= 3 || o.parametric_strike_q64.to_i128() < (2i128 << 64)
}

#[inline(never)]
fn has_remaining_assets_or_positions(margin: &MarginAccount) -> bool {
    if margin.sol_lamports > 0 || margin.jitosol_lamports > 0 || margin.locked_order_usdc_micro > 0
    {
        return true;
    }
    for (i, p) in margin.perp_positions.iter().enumerate() {
        if p.is_active != 0
            && (p.base_lots != 0
                || p.quote_entry_micro_usdc != 0
                || (margin.is_contingent_perp_slot(i) && p.realized_pnl_micro != 0))
        {
            return true;
        }
    }
    for o in &margin.outcome_positions {
        if o.is_active != 0 && (o.yes_lots > 0 || o.no_lots > 0 || o.locked_order_lots > 0) {
            return true;
        }
    }
    false
}

#[inline(never)]
fn seize_lamports_asset(
    liquidatee_lamports: &mut u64,
    liquidator_lamports: &mut u64,
    liquidatee_usdc: &mut i64,
    liquidator_usdc: &mut i64,
    s_conserv: u128,
    rem_need: &mut u128,
) -> MeridianResult<u64> {
    if *rem_need == 0 || *liquidatee_lamports == 0 || s_conserv == 0 || *liquidator_usdc <= 0 {
        return Ok(0);
    }
    let avail_liq = (*liquidator_usdc).max(0) as u128;
    let cap_usdc = (*rem_need).min(avail_liq);
    let mut seize_lamports = crate::mul_div_u128_ceil(cap_usdc, 1_000_000_000, s_conserv)
        .min(*liquidatee_lamports as u128) as u64;
    let mut usdc_paid = crate::mul_div_u128_floor(seize_lamports as u128, s_conserv, 1_000_000_000);
    if usdc_paid > avail_liq {
        seize_lamports = crate::mul_div_u128_floor(avail_liq, 1_000_000_000, s_conserv)
            .min(*liquidatee_lamports as u128) as u64;
        usdc_paid = crate::mul_div_u128_floor(seize_lamports as u128, s_conserv, 1_000_000_000);
    }
    // Sweep sub-micro-USDC dust lamports (`1..=5` lamports) for `1` micro-USDC so `1` lamport
    // of dust can never permanently block deficit settlement (`[P0-3]`)!
    if seize_lamports == *liquidatee_lamports
        && seize_lamports > 0
        && usdc_paid == 0
        && avail_liq >= 1
    {
        usdc_paid = 1;
    }
    if seize_lamports > 0 && usdc_paid > 0 {
        let paid_i64 = i64::try_from(usdc_paid).map_err(|_| MeridianError::MathOverflow)?;
        *liquidator_lamports = liquidator_lamports
            .checked_add(seize_lamports)
            .ok_or(MeridianError::MathOverflow)?;
        *liquidatee_lamports -= seize_lamports;
        *liquidatee_usdc = liquidatee_usdc
            .checked_add(paid_i64)
            .ok_or(MeridianError::MathOverflow)?;
        *liquidator_usdc = liquidator_usdc
            .checked_sub(paid_i64)
            .ok_or(MeridianError::MathOverflow)?;
        *rem_need = (*rem_need).saturating_sub(usdc_paid);
        return Ok(paid_i64 as u64);
    }
    Ok(0)
}

/// Seize/convert `liquidatee`'s `sol_lamports` and `jitosol_lamports` to `liquidator` against
/// `liquidator.usdc_balance_micro` (`[P0-3]`, `[P1-5]`, `[G3-P0-4]`) to cover up to `target_usdc_floor`,
/// preserving exact system-wide `USDC`, `SOL`, and `JitoSOL` conservation.
/// When `healthy_conversion_mode == true`, converts at fair oracle spot minus a `10 bps` (`0.10%`)
/// keeper liquidity-recycling incentive so keepers actively replenish `InsuranceVault` USDC float.
#[inline(never)]
fn seize_non_usdc_collateral_for_deficit_with_mode(
    global: &GlobalConfig,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    target_usdc_floor: i64,
    healthy_conversion_mode: bool,
) -> MeridianResult<u64> {
    if liquidatee.usdc_balance_micro >= target_usdc_floor || liquidator.usdc_balance_micro <= 0 {
        return Ok(0);
    }
    if liquidatee.sol_lamports == 0 && liquidatee.jitosol_lamports == 0 {
        return Ok(0);
    }

    let sol_spot_micro = (global.group_spot_price_q64[0].to_i128() >> 64).max(1) as u128;
    let (s_sol_conserv, s_jito_conserv) = if healthy_conversion_mode {
        let jito_q64 = global.jitosol_exchange_rate_q64.to_i128().max(ONE_Q64) as u128;
        let s_jito_fair = ((sol_spot_micro * jito_q64) >> 64).max(sol_spot_micro);
        // `[G3-P0-4]`: `10 bps` (`0.10%`) keeper incentive funded from borrower's SOL/JitoSOL
        let s_sol_incent = crate::mul_div_u128_floor(sol_spot_micro, 9_990, 10_000).max(1);
        let s_jito_incent = crate::mul_div_u128_floor(s_jito_fair, 9_990, 10_000).max(1);
        (s_sol_incent, s_jito_incent)
    } else {
        // Matches `value_collateral_conservative_micro` (`2 * 20 bps = 40 bps` conf band + `50 bps` JitoSOL unbond haircut)
        let s_sol_c = crate::mul_div_u128_floor(sol_spot_micro, 9_960, 10_000);
        let jito_rate_bps = ((global.jitosol_exchange_rate_q64.to_i128() * 10_000) >> 64)
            .clamp(10_000, 20_000) as u128;
        let s_jito_c =
            crate::mul_div_u128_floor(s_sol_c, jito_rate_bps.saturating_mul(9_950), 100_000_000);
        (s_sol_c, s_jito_c)
    };

    let mut rem_need =
        ((target_usdc_floor as i128) - (liquidatee.usdc_balance_micro as i128)).max(0) as u128;
    let mut total_seized_usdc = seize_lamports_asset(
        &mut liquidatee.sol_lamports,
        &mut liquidator.sol_lamports,
        &mut liquidatee.usdc_balance_micro,
        &mut liquidator.usdc_balance_micro,
        s_sol_conserv,
        &mut rem_need,
    )?;
    let seized_jito = seize_lamports_asset(
        &mut liquidatee.jitosol_lamports,
        &mut liquidator.jitosol_lamports,
        &mut liquidatee.usdc_balance_micro,
        &mut liquidator.usdc_balance_micro,
        s_jito_conserv,
        &mut rem_need,
    )?;
    total_seized_usdc = total_seized_usdc.saturating_add(seized_jito);
    Ok(total_seized_usdc)
}

/// Shared helper (`Invention #4A`): computes effective SPAN stress radius combining
/// endogenous `pm-AMM` implied volatility (`Kill-Shot #2`) and `d_eff`-weighted monotone
/// `Jump-CVaR` (`#73` §4) across up to 2 nearest-expiry cohorts of up to 5 Binary strikes.
#[inline(never)]
pub fn compute_group_effective_radius_bps(
    global: &GlobalConfig,
    g: usize,
    markets: &[&MarketState],
    now_ts_s: i64,
    is_maintenance: bool,
) -> u16 {
    let base_radius_bps = if is_maintenance {
        global.group_maint_radius_bps.get(g).copied().unwrap_or(0)
    } else {
        global.group_init_radius_bps.get(g).copied().unwrap_or(0)
    };
    let mut group_sigma_imp_bps = global.group_implied_vol_bps(g);
    if !is_maintenance {
        for m in markets {
            if (m.risk_group_id as usize) == g && is_market_iv_eligible(global, m, now_ts_s) {
                let mv = m.implied_vol_bps();
                if mv > group_sigma_imp_bps {
                    group_sigma_imp_bps = mv;
                }
            }
        }
    }
    let iv_r = effective_stress_radius_bps(base_radius_bps, group_sigma_imp_bps, is_maintenance);

    // `[G3.8c-P0-3]`: Gate `Jump-CVaR` strictly to Initial Margin (`!is_maintenance`), matching
    // `[G3-P0-3]` above so a flash Binary swap can NEVER spike Maintenance Margin or grief-liquidate
    // a healthy Perp trader!
    if is_maintenance {
        return iv_r;
    }

    let spot_micro = global
        .group_spot_price_q64
        .get(g)
        .map_or(0, |q| (q.to_i128() >> 64).max(0) as u64);
    if spot_micro == 0 || markets.is_empty() {
        return iv_r;
    }

    // Gather up to 2 nearest distinct expiries among `[G3-P0-3]` IV-eligible active parametric Binary markets in group `g`
    // that have been synced by at least one live Pyth Lazer `0x02` print (`(m.index_price_q64 >> 64) > 0`).
    // Requiring both `is_market_iv_eligible` and `(m.index_price_q64 >> 64) > 0` guarantees live `pm-AMM`
    // pricing with `L_eff >= 1_000` AND real oracle-calibrated `d_eff_micro_usdc` & `OR-pm-AMM` mark,
    // preventing uncalibrated `0x01` admin 50% seed placeholders from falsely spiking Perp `Jump-CVaR` IM!
    let mut exp_slots = [0i64; 2];
    let mut exp_count = 0usize;
    for m in markets {
        if (m.risk_group_id as usize) != g
            || !is_market_iv_eligible(global, m, now_ts_s)
            || (m.index_price_q64.to_i128() >> 64) <= 0
            || m.d_eff_micro_usdc == 0
            || (m.parametric_strike_q64.to_i128() >> 64) <= 0
        {
            continue;
        }
        let exp = m.expiry_ts_s;
        if (exp_count >= 1 && exp_slots[0] == exp) || (exp_count >= 2 && exp_slots[1] == exp) {
            continue;
        }
        if exp_count == 0 {
            exp_slots[0] = exp;
            exp_count = 1;
        } else if exp_count == 1 {
            if exp < exp_slots[0] {
                exp_slots[1] = exp_slots[0];
                exp_slots[0] = exp;
            } else {
                exp_slots[1] = exp;
            }
            exp_count = 2;
        } else if exp < exp_slots[0] {
            exp_slots[1] = exp_slots[0];
            exp_slots[0] = exp;
        } else if exp < exp_slots[1] {
            exp_slots[1] = exp;
        }
    }

    if exp_count == 0 {
        return iv_r;
    }

    let mut cvar_max = base_radius_bps.max(100);
    for &target_exp in exp_slots.iter().take(exp_count) {
        let mut cohort = [JumpCvarStrike::default(); 5];
        let mut c_len = 0usize;
        for m in markets {
            if c_len >= 5 {
                break;
            }
            if (m.risk_group_id as usize) == g
                && is_market_iv_eligible(global, m, now_ts_s)
                && (m.index_price_q64.to_i128() >> 64) > 0
                && m.d_eff_micro_usdc > 0
                && m.expiry_ts_s == target_exp
            {
                let strike_micro = (m.parametric_strike_q64.to_i128() >> 64).max(0) as u64;
                if strike_micro == 0 {
                    continue;
                }
                let mark_prob_bps =
                    ((m.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
                if let Some(slot) = cohort.get_mut(c_len) {
                    *slot = JumpCvarStrike {
                        strike_micro,
                        mark_prob_bps,
                        comparison_op: m.comparison_op,
                        d_eff_micro: m.d_eff_micro_usdc,
                    };
                    c_len += 1;
                }
            }
        }
        if let Some(cohort_slice) = cohort.get(..c_len).filter(|s| !s.is_empty()) {
            let r = compute_jump_cvar_radius_bps(
                spot_micro,
                base_radius_bps,
                target_exp.saturating_sub(now_ts_s),
                cohort_slice,
                is_maintenance,
            );
            if r > cvar_max {
                cvar_max = r;
            }
        }
    }

    let base_floor = base_radius_bps.max(100);
    if !is_maintenance {
        iv_r.max(cvar_max).clamp(base_floor, 5_000)
    } else {
        let mm_cap = base_floor.saturating_add(base_floor / 4).min(4_000);
        iv_r.max(cvar_max).clamp(base_floor, mm_cap)
    }
}

/// Shared standalone margin requirement for Composable Rational Market Equation Perps
/// (`Invention #5`, `#75` §4.1 + `#79` `[P0-EQ-1]`):
/// - `RATIO`/`SPREAD`/`PRODUCT`: `2.0x` group radius (capped `50%`) isolated standalone stress.
/// - `PROB_WEIGHTED`: exact binary-corner margin using twist-guarded `market.index_price_q64`
///   (`0` division by `p_bps`, `0` flash-dump grief-liquidation, `0` pre-snap withdrawal escape!).
#[inline]
pub fn compute_equation_perp_standalone_req_micro(
    market: &MarketState,
    eff_lots: i64,
    mark_micro: i64,
    group_radius_bps: u16,
    oi_mult_bps: u16,
    markets: &[&MarketState],
    is_maintenance: bool,
) -> i64 {
    let abs_b = eff_lots.unsigned_abs() as u128;
    if abs_b == 0 {
        return 0;
    }
    let m_u128 = mark_micro.max(1) as u128;
    let r_g = group_radius_bps.max(100) as u128;
    let oi_u128 = oi_mult_bps.max(10_000) as u128;

    match market.equation_op() {
        EQ_OP_RATIO | EQ_OP_SPREAD | EQ_OP_PRODUCT => {
            let r_eq = r_g.saturating_mul(2).clamp(200, 5_000);
            let req = scaled_perp_req_micro(abs_b.saturating_mul(m_u128), r_eq, oi_u128);
            req.min(i64::MAX as u128) as i64
        }
        EQ_OP_PROB_WEIGHTED => {
            let ev_resolved_and_snapped =
                find_live_outcome_market(market.equation_linked_event_mkt_id(), markets)
                    .is_some_and(|ev| ev.market_status == MARKET_STATUS_RESOLVED)
                    && market.expiry_print_frozen();
            if ev_resolved_and_snapped {
                let req = scaled_perp_req_micro(abs_b.saturating_mul(m_u128), r_g, oi_u128);
                req.min(i64::MAX as u128) as i64
            } else if eff_lots > 0 {
                // Long: 100% collateralized down to P = 0
                abs_b.saturating_mul(m_u128).min(i64::MAX as u128) as i64
            } else {
                // Short: exact binary corner up to `s_max_micro` + spot stress on `s_max_micro`
                let s_max_micro = ((market.index_price_q64.to_i128() >> 64)
                    .max(mark_micro as i128)
                    .min(MAX_EQ_MARK_MICRO_USDC as i128)) as u128;
                let binary_corner = abs_b.saturating_mul(s_max_micro.saturating_sub(m_u128));
                let spot_stress =
                    scaled_perp_req_micro(abs_b.saturating_mul(s_max_micro), r_g, oi_u128);
                binary_corner
                    .saturating_add(spot_stress)
                    .min(i64::MAX as u128) as i64
            }
        }
        EQ_OP_FUNDING_RATE_EMA => {
            // Gate 5 `#6B` (`B-P1-4`, `G5-P1-7`): Standalone DV01 par-floor margin (`15%-45% MM < 25%-50% IM`
            // on `max(mark, par, unit_100pct)`, strictly non-inverting for all `maint_radius <= init_radius`).
            let r_fund = if is_maintenance {
                r_g.saturating_mul(2).clamp(1_500, 4_500)
            } else {
                (r_g.saturating_mul(5) / 2).clamp(2_500, 5_000)
            };
            let ref_micro = m_u128
                .max(market.funding_par_micro_usdc() as u128)
                .max(market.funding_unit_100pct_micro_usdc() as u128);
            let mut req = scaled_perp_req_micro(abs_b.saturating_mul(ref_micro), r_fund, oi_u128);
            if eff_lots > 0 {
                // Long loss is strictly capped down to the `$1.00` hard floor
                let max_long_loss = abs_b.saturating_mul(m_u128.saturating_sub(1_000_000));
                req = req.min(max_long_loss);
            }
            req.min(i64::MAX as u128) as i64
        }
        // Fail-closed on unknown equation ops (`B-P1-4`, `#104`)!
        _ => i64::MAX,
    }
}

#[inline(never)]
fn scaled_perp_req_micro(notional_u128: u128, r_bps: u128, oi_u128: u128) -> u128 {
    crate::mul_div_u128_floor(notional_u128, r_bps.saturating_mul(oi_u128), 100_000_000)
}

/// Evaluate full portfolio SPAN health `(health_bps, equity_micro, total_req_micro, group_req_micro)`
/// across all active Perp and Outcome slots using authoritative live per-market marks (`[P0-04]`)
/// and full `1x` outcome + `locked_order_usdc_micro` equity accounting (`[P0-05]`, `[P0-1]`, `[P0-2]`).
#[inline(never)]
fn eval_perp_standalone_req_micro(
    opt_pm: Option<&MarketState>,
    lots: i64,
    mark_micro: i64,
    radius_bps: u16,
    oi_mult_bps: u16,
    markets: &[&MarketState],
    is_maintenance: bool,
) -> i64 {
    let is_micro = opt_pm.is_some_and(|m| m.is_micro_slab());
    let eff_r = if is_micro {
        if is_maintenance {
            radius_bps.max(1_000)
        } else {
            radius_bps.max(2_000)
        }
    } else {
        radius_bps.max(100)
    };
    let not_u128 = (lots.unsigned_abs() as u128) * (mark_micro.max(1) as u128);
    let base_req = scaled_perp_req_micro(not_u128, eff_r as u128, oi_mult_bps as u128)
        .min(i64::MAX as u128) as i64;
    if let Some(pm) = opt_pm.filter(|m| m.is_equation_market()) {
        let eq_req = compute_equation_perp_standalone_req_micro(
            pm,
            lots,
            mark_micro,
            radius_bps,
            oi_mult_bps,
            markets,
            is_maintenance,
        );
        if is_micro {
            eq_req.max(base_req)
        } else {
            eq_req
        }
    } else {
        base_req
    }
}

#[inline(never)]
fn build_span_outcome_leg(
    o: &crate::state::OutcomePositionSlot,
    opt_mkt: Option<&MarketState>,
    markets: &[&MarketState],
    eff_exp_ts: i64,
) -> (SpanOutcomeLeg, i64) {
    let mark_prob_bps = resolve_outcome_mark_bps(o.market_id, o.cached_mark_prob_bps, markets);
    let is_collar = o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR;
    let (drifted_floor_bps, collar_mark_micro, unrealized_add) = if is_collar {
        let df = if let Some(m) = opt_mkt {
            compute_live_collar_drift(o, m.cum_tail_funding_q64.to_i128()).1
        } else {
            o.collar_floor_bps
        };
        let yes_l = o.yes_lots.max(0) as i128;
        let net_bps = mark_prob_bps.saturating_sub(df) as i128;
        let cm = (yes_l * net_bps * 100).clamp(0, i64::MAX as i128) as u64;
        (df, cm, cm as i64)
    } else {
        let yes_l = o.yes_lots.max(0) as i128;
        let no_l = o.no_lots.max(0) as i128;
        let spot_mark = (yes_l * (mark_prob_bps as i128) * 100
            + no_l * ((10_000 - mark_prob_bps) as i128) * 100)
            .clamp(0, i64::MAX as i128) as i64;
        (0u16, 0u64, spot_mark)
    };
    let leg = SpanOutcomeLeg {
        yes_lots: o.yes_lots,
        no_lots: o.no_lots,
        strike_price_micro: (o.parametric_strike_q64.to_i128() >> 64).clamp(1, i64::MAX as i128)
            as i64,
        mark_prob_bps,
        collar_floor_bps: drifted_floor_bps,
        phi_z_bps: o.cached_phi_z_bps.max(100),
        expiry_ts_s: eff_exp_ts,
        comparison_op: o.comparison_op,
        is_tranched_collar: is_collar,
        remaining_trader_coll_micro: collar_mark_micro,
        pyth_lazer_feed_id: opt_mkt.map_or(0, |m| m.pyth_lazer_feed_id),
    };
    (leg, unrealized_add)
}

#[inline(never)]
pub(crate) fn eval_span_with_extra_markets(
    global: &GlobalConfig,
    margin: &MarginAccount,
    market: &MarketState,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
    is_maintenance: bool,
) -> (i64, i64, i64, [i64; 3]) {
    let mut mkt_refs: [&MarketState; 17] = [market; 17];
    let mut mkt_len = 1usize;
    for em in extra_markets.iter().take(16) {
        mkt_refs[mkt_len] = *em;
        mkt_len += 1;
    }
    evaluate_margin_account_span_health_with_markets(
        global,
        margin,
        &mkt_refs[..mkt_len],
        now_ts_s,
        is_maintenance,
    )
}

#[inline(never)]
fn check_liquidator_post_span_im(
    global: &GlobalConfig,
    liquidator: &MarginAccount,
    market: &MarketState,
    extra_markets: &[&MarketState],
    now_ts_s: i64,
) -> MeridianResult<()> {
    let (liq_h_after, liq_eq_after, _, _) =
        eval_span_with_extra_markets(global, liquidator, market, extra_markets, now_ts_s, false);
    if liq_h_after < 10_000 || liq_eq_after <= 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    Ok(())
}

struct SpanGroupCtx {
    g: usize,
    g_spot: i64,
    radius_bps: u16,
    is_maintenance: bool,
}

#[inline(never)]
fn collect_group_span_perp_legs(
    margin: &MarginAccount,
    markets: &[&MarketState],
    ctx: &SpanGroupCtx,
    perps_buf: &mut [SpanPerpLeg; MAX_PERP_SLOTS],
) -> (usize, i64, i64) {
    let mut p_len = 0usize;
    let mut unrealized_add: i64 = 0;
    let mut contingent_standalone_req: i64 = 0;

    for (i, p) in margin.perp_positions.iter().enumerate() {
        let is_cont_slot = margin.is_contingent_perp_slot(i);
        if p.is_active != 0 && (p.risk_group_id as usize) == ctx.g {
            let has_resting =
                !ctx.is_maintenance && (p.locked_bid_lots > 0 || p.locked_ask_lots > 0);
            // `[G3-P0-1]` + `[G3.5-P1-5]`: Include active contingent slots with escrowed `realized_pnl_micro`!
            let has_escrowed_rpnl = is_cont_slot && p.realized_pnl_micro != 0;
            if p.base_lots != 0 || p.quote_entry_micro_usdc != 0 || has_escrowed_rpnl || has_resting
            {
                let live_perp_mkt = markets.iter().copied().find(|m| {
                    m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                });

                // Kill-Shot #1: Event-Contingent ("Multiverse") Perpetuals SPAN classification
                // - Resolved AGAINST -> 0 PnL, 0 margin req (voids at $0.00 via 0x44)
                // - Resolved FOR     -> full directional PnL + normal cross-margined SPAN leg
                // - Unresolved       -> conservative `pnl.min(0)` + standalone stress req (NO cross-netting!)
                let is_micro_slot = live_perp_mkt.is_some_and(|pm| pm.is_micro_slab());
                let mut contingent_unresolved = is_micro_slot;
                if let Some(pm) = live_perp_mkt {
                    if pm.is_contingent_perp() {
                        let ev_id = pm.contingent_event_market_id();
                        let opt_ev = find_live_outcome_market(ev_id, markets);
                        if let Some(ev) = opt_ev {
                            if ev.market_status == MARKET_STATUS_RESOLVED {
                                if !pm.contingent_condition_met(ev.resolved_outcome_bps) {
                                    continue; // Resolved AGAINST: exact $0.00 PnL and 0 req!
                                }
                                // Resolved FOR: falls through as full live perp delta
                            } else {
                                contingent_unresolved = true;
                            }
                        } else {
                            contingent_unresolved = true;
                        }
                    }
                } else if is_cont_slot {
                    contingent_unresolved = true;
                }

                let mark_micro = resolve_perp_mark_micro(
                    p.market_id,
                    p.cached_mark_price_q64,
                    ctx.g_spot,
                    markets,
                );
                if p.base_lots != 0 || p.quote_entry_micro_usdc != 0 || has_escrowed_rpnl {
                    // Micro-slab positive escrow (`realized_pnl_micro >= 0`) is strictly excluded from
                    // margin equity (`#93`, `#99`); unrealized losses & pending funding count in full!
                    let escrowed_i128 = if is_cont_slot && !is_micro_slot {
                        p.realized_pnl_micro as i128
                    } else {
                        0
                    };
                    let pnl_i128 = (p.base_lots as i128) * (mark_micro as i128)
                        + (p.quote_entry_micro_usdc as i128)
                        + escrowed_i128;
                    let mut pnl_i64 = pnl_i128.clamp(i64::MIN as i128 + 1, i64::MAX as i128) as i64;
                    if p.base_lots != 0 && (!is_cont_slot || is_micro_slot) {
                        if let Some(pm) = live_perp_mkt {
                            if !pm.is_contingent_perp() {
                                let cum_now = if p.base_lots >= 0 {
                                    pm.cum_funding_long_q64.to_i128()
                                } else {
                                    pm.cum_funding_short_q64.to_i128()
                                };
                                let pending_owed = compute_perp_funding_owed_micro(
                                    p.base_lots,
                                    cum_now.saturating_sub(p.last_cum_funding_q64.to_i128()),
                                );
                                pnl_i64 = pnl_i64.saturating_sub(pending_owed);
                            }
                        }
                    }
                    if contingent_unresolved {
                        // Unresolved contingent / micro paper profit is NEVER withdrawable; losses count in full!
                        unrealized_add = unrealized_add.saturating_add(pnl_i64.min(0));
                    } else {
                        unrealized_add = unrealized_add.saturating_add(pnl_i64);
                    }
                }
                let eff_lots = if ctx.is_maintenance {
                    p.base_lots
                } else {
                    let lb = (p.locked_bid_lots.min(i64::MAX as u64)) as i64;
                    let la = (p.locked_ask_lots.min(i64::MAX as u64)) as i64;
                    let max_long = p.base_lots.saturating_add(lb);
                    let max_short = p.base_lots.saturating_sub(la);
                    if max_long.saturating_abs() >= max_short.saturating_abs() {
                        max_long
                    } else {
                        max_short
                    }
                };
                if eff_lots != 0 {
                    let oi_mult = if ctx.is_maintenance {
                        p.oi_mult_maint_bps.max(10_000)
                    } else {
                        p.oi_mult_init_bps.max(10_000)
                    };
                    if live_perp_mkt.is_some_and(|pm| pm.is_equation_market())
                        || is_micro_slot
                        || contingent_unresolved
                    {
                        let req = eval_perp_standalone_req_micro(
                            live_perp_mkt,
                            eff_lots,
                            mark_micro,
                            ctx.radius_bps,
                            oi_mult,
                            markets,
                            ctx.is_maintenance,
                        );
                        contingent_standalone_req = contingent_standalone_req.saturating_add(req);
                    } else if let Some(dst) = perps_buf.get_mut(p_len) {
                        *dst = SpanPerpLeg {
                            base_lots: eff_lots,
                            mark_price_micro: mark_micro,
                            oi_mult_bps: oi_mult,
                        };
                        p_len = p_len.saturating_add(1);
                    }
                }
            }
        }
    }

    (p_len, unrealized_add, contingent_standalone_req)
}

#[inline(never)]
fn eval_resolved_and_macro_outcomes(
    margin: &MarginAccount,
    markets: &[&MarketState],
    now_ts_s: i64,
) -> (i64, i64) {
    let mut unrealized_add: i64 = 0;
    let mut macro_req_add: i64 = 0;

    // Resolved (`[P0-3]`), Expired-Unsettled (`[P0-3]`), and Isolated Macro / Low-Strike Outcomes (`[P0-2]`):
    // - Resolved outcomes are valued at exact settled redeemable payout with `0` Perp cliff hedge credit!
    // - Expired-unsettled & macro outcomes are valued via standalone `{0, 10_000}` 2-corner worst-case loss with `0` Perp hedge credit!
    for o in &margin.outcome_positions {
        if o.is_active != 0 {
            let opt_mkt = find_live_outcome_market(o.market_id, markets);
            let is_resolved = opt_mkt.is_some_and(|m| m.market_status == MARKET_STATUS_RESOLVED);
            let eff_exp_ts = opt_mkt.map_or(o.expiry_ts_s, |m| m.expiry_ts_s);
            let is_expired_unsettled = !is_resolved && eff_exp_ts > 0 && now_ts_s >= eff_exp_ts;
            if !is_resolved && !is_expired_unsettled && !is_macro_corner_outcome(o) {
                continue;
            }

            let is_collar = o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR;
            let drifted_floor_bps = if is_collar {
                if let Some(m) = opt_mkt {
                    compute_live_collar_drift(o, m.cum_tail_funding_q64.to_i128()).1
                } else {
                    o.collar_floor_bps
                }
            } else {
                0u16
            };
            let yes_l = o.yes_lots.max(0) as i128;
            let no_l = o.no_lots.max(0) as i128;

            if let Some(res_mkt) = opt_mkt.filter(|_| is_resolved) {
                let res_bps = res_mkt.resolved_outcome_bps.min(10_000);
                let settled_payout = if is_collar {
                    (yes_l * (res_bps.saturating_sub(drifted_floor_bps) as i128) * 100
                        + no_l * ((10_000 - res_bps) as i128) * 100)
                        .clamp(0, i64::MAX as i128) as i64
                } else {
                    (yes_l * (res_bps as i128) * 100 + no_l * ((10_000 - res_bps) as i128) * 100)
                        .clamp(0, i64::MAX as i128) as i64
                };
                unrealized_add = unrealized_add.saturating_add(settled_payout);
            } else if opt_mkt.is_some_and(|m| m.is_micro_outcome_pre_grad())
                || o.market_id >= crate::state::MICRO_MIN_MARKET_ID
            {
                // `[RT-P0-1]` + `[RUST-P1-1]` V6.2: Unresolved permissionless Binary/Simplex/DCR
                // shares (`market_id >= 0x8000`, which never graduate) fail-closed to `$0` SPAN
                // equity and `$0` `macro_req_micro` even if `opt_mkt` is omitted!
                continue;
            } else {
                let mark_prob_bps =
                    resolve_outcome_mark_bps(o.market_id, o.cached_mark_prob_bps, markets);
                if is_collar {
                    let net_bps = mark_prob_bps.saturating_sub(drifted_floor_bps) as i128;
                    let collar_mark = (yes_l * net_bps * 100).clamp(0, i64::MAX as i128) as i64;
                    unrealized_add = unrealized_add.saturating_add(collar_mark);
                    macro_req_add = macro_req_add.saturating_add(collar_mark);
                } else {
                    let spot_mark = (yes_l * (mark_prob_bps as i128) * 100
                        + no_l * ((10_000 - mark_prob_bps) as i128) * 100)
                        .clamp(0, i64::MAX as i128) as i64;
                    let min_corner =
                        (yes_l.min(no_l) * 1_000_000).clamp(0, i64::MAX as i128) as i64;
                    let corner_loss = spot_mark.saturating_sub(min_corner).max(0);
                    unrealized_add = unrealized_add.saturating_add(spot_mark);
                    macro_req_add = macro_req_add.saturating_add(corner_loss);
                }
            }
        }
    }

    (unrealized_add, macro_req_add)
}

pub fn evaluate_margin_account_span_health_with_markets(
    global: &GlobalConfig,
    margin: &MarginAccount,
    markets: &[&MarketState],
    now_ts_s: i64,
    is_maintenance: bool,
) -> (i64, i64, i64, [i64; 3]) {
    let sol_spot_micro = (global.group_spot_price_q64[0].to_i128() >> 64).max(1) as u64;
    let jito_rate_bps =
        ((global.jitosol_exchange_rate_q64.to_i128() * 10_000) >> 64).clamp(10_000, 20_000) as u16;
    let (sol_w, jito_w) = if is_maintenance {
        (global.sol_maint_weight_bps, global.jitosol_maint_weight_bps)
    } else {
        (global.sol_init_weight_bps, global.jitosol_init_weight_bps)
    };

    let locked_usdc_i64 = (margin.locked_order_usdc_micro.min(i64::MAX as u64)) as i64;
    let weighted_coll_micro = value_collateral_conservative_micro(
        margin.usdc_balance_micro.saturating_add(locked_usdc_i64),
        margin.sol_lamports,
        margin.jitosol_lamports,
        sol_spot_micro,
        20,
        sol_spot_micro,
        jito_rate_bps,
        jito_rate_bps,
        sol_w,
        jito_w,
    );

    let mut unrealized_pnl_micro: i64 = 0;
    let mut group_reqs: [i64; 3] = [0; 3];
    let mut macro_req_micro: i64 = locked_usdc_i64;

    for (g, g_req_slot) in group_reqs.iter_mut().enumerate() {
        let g_spot = global
            .group_spot_price_q64
            .get(g)
            .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
        let radius_bps =
            compute_group_effective_radius_bps(global, g, markets, now_ts_s, is_maintenance);

        let mut perps_buf = [SpanPerpLeg::default(); MAX_PERP_SLOTS];
        let (p_len, perp_unrealized_add, contingent_standalone_req) = collect_group_span_perp_legs(
            margin,
            markets,
            &SpanGroupCtx {
                g,
                g_spot,
                radius_bps,
                is_maintenance,
            },
            &mut perps_buf,
        );
        unrealized_pnl_micro = unrealized_pnl_micro.saturating_add(perp_unrealized_add);

        let mut outcomes_buf = [SpanOutcomeLeg::default(); MAX_OUTCOME_SLOTS];
        let mut o_len = 0usize;
        for o in &margin.outcome_positions {
            if o.is_active != 0 && (o.risk_group_id as usize) == g && !is_macro_corner_outcome(o) {
                let opt_mkt = find_live_outcome_market(o.market_id, markets);
                let is_resolved =
                    opt_mkt.is_some_and(|m| m.market_status == MARKET_STATUS_RESOLVED);
                let eff_exp_ts = opt_mkt.map_or(o.expiry_ts_s, |m| m.expiry_ts_s);
                let is_expired_unsettled = !is_resolved && eff_exp_ts > 0 && now_ts_s >= eff_exp_ts;
                // Resolved and expired-unsettled binary outcomes get `0` Perp cliff hedge credit (`[P0-3]`)
                if is_resolved || is_expired_unsettled {
                    continue;
                }

                let (leg, unrealized_add) = build_span_outcome_leg(o, opt_mkt, markets, eff_exp_ts);
                unrealized_pnl_micro = unrealized_pnl_micro.saturating_add(unrealized_add);
                if let Some(dst) = outcomes_buf.get_mut(o_len) {
                    *dst = leg;
                    o_len = o_len.saturating_add(1);
                }
            }
        }

        if p_len > 0 || o_len > 0 {
            let p_slice = perps_buf.get(..p_len).unwrap_or(&[]);
            let o_slice = outcomes_buf.get(..o_len).unwrap_or(&[]);
            *g_req_slot = evaluate_group_span_loss_micro(
                g_spot,
                radius_bps.max(100),
                now_ts_s,
                p_slice,
                o_slice,
            )
            .saturating_add(contingent_standalone_req);
        } else {
            *g_req_slot = contingent_standalone_req;
        }
    }

    let (macro_unrealized_add, macro_req_add) =
        eval_resolved_and_macro_outcomes(margin, markets, now_ts_s);
    unrealized_pnl_micro = unrealized_pnl_micro.saturating_add(macro_unrealized_add);
    macro_req_micro = macro_req_micro.saturating_add(macro_req_add);

    // `[P1-RPI-5]` (`#80`): Deduct linearly-unwarmed anomaly cooldown profit strictly on Initial
    // Margin (`!is_maintenance`), NEVER on Maintenance Margin (`0` grief liquidations!).
    let adj_unrealized_pnl = if !is_maintenance {
        let unwarmed_micro = compute_unwarmed_anomaly_profit_micro(margin, markets, now_ts_s);
        unrealized_pnl_micro.saturating_sub(unwarmed_micro)
    } else {
        unrealized_pnl_micro
    };

    let total_req = group_reqs[0]
        .saturating_add(group_reqs[1])
        .saturating_add(group_reqs[2])
        .saturating_add(macro_req_micro);
    let health_bps =
        compute_account_health_bps(weighted_coll_micro, adj_unrealized_pnl, 0, total_req);
    let equity_micro = weighted_coll_micro.saturating_add(adj_unrealized_pnl);

    (health_bps, equity_micro, total_req, group_reqs)
}

/// Evaluate full portfolio SPAN health `(health_bps, equity_micro, total_req_micro, group_req_micro)`
/// across all active Perp and Outcome slots using `<184 bytes` stack.
#[inline]
pub fn evaluate_margin_account_span_health(
    global: &GlobalConfig,
    margin: &MarginAccount,
    now_ts_s: i64,
    is_maintenance: bool,
) -> (i64, i64, i64, [i64; 3]) {
    evaluate_margin_account_span_health_with_markets(global, margin, &[], now_ts_s, is_maintenance)
}

/// Opcode `0x20`: `LiquidatePartialSpan` (multi-market + optional Tranched Collar stop-liquidation).
#[allow(clippy::too_many_arguments)]
pub fn liquidate_partial_span_with_collar(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    mlp_vault: &mut LiquidityVault,
    opt_tail_vault: Option<&mut LiquidityVault>,
    args: &LiquidateArgs,
) -> MeridianResult<(u16, u64)> {
    liquidate_partial_span_with_markets(
        now_ts_s,
        global,
        market,
        liquidatee,
        liquidator,
        mlp_vault,
        opt_tail_vault,
        &[],
        args,
    )
}

/// `[G3.7-P1-1]`: Enforce liquidator effective-USDC spot-backing (`effective_usdc_for_spot_backing`)
/// AND `80%` `protocol_usdc_float` borrow cap whenever a liquidation increases `liquidator`'s
/// realized negative-USDC exposure. Healthy USDC-funded liquidators (`post_or_eff_usdc >= 0`) and
/// healthy `SOL`/`JitoSOL`-backed liquidators within the `80%` borrow cap remain permitted.
#[inline]
fn check_liquidator_spot_backing_and_borrow_cap(
    global: &GlobalConfig,
    liquidator: &MarginAccount,
    next_usdc: i64,
    pre_or_eff_usdc: i64,
    pre_or_debt_cents: u32,
) -> MeridianResult<()> {
    let post_or_eff_usdc = liquidator.effective_usdc_for_spot_backing(next_usdc);
    if post_or_eff_usdc < 0
        && post_or_eff_usdc < pre_or_eff_usdc
        && conservative_net_spot_collateral_micro(
            global,
            post_or_eff_usdc,
            liquidator.sol_lamports,
            liquidator.jitosol_lamports,
            false,
        ) < 0
    {
        return Err(MeridianError::InsufficientMargin);
    }
    let post_or_debt_cents = liquidator.realized_borrowed_usdc_cents_at_usdc(next_usdc);
    global.check_borrow_cap_delta(pre_or_debt_cents, post_or_debt_cents)
}

/// Opcode `0x20`: `LiquidatePartialSpan` with verified trailing read-only `MarketState` accounts (`[P0-3]`, `[P0-4]`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn liquidate_partial_span_with_markets(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    mlp_vault: &mut LiquidityVault,
    opt_tail_vault: Option<&mut LiquidityVault>,
    extra_markets: &[&MarketState],
    args: &LiquidateArgs,
) -> MeridianResult<(u16, u64)> {
    liquidate_partial_span_full(
        now_ts_s,
        global,
        market,
        liquidatee,
        liquidator,
        Some(mlp_vault),
        None,
        opt_tail_vault,
        extra_markets,
        args,
    )
}

struct CollarUnwindCtx {
    slot_idx: usize,
    close_lots: u64,
    mark_prob_bps: u16,
    pre_or_eff_usdc: i64,
    pre_or_debt_cents: u32,
}

#[inline(never)]
fn compute_collar_slices(
    pos: &crate::state::OutcomePositionSlot,
    close_lots: u64,
    total_yes: u64,
) -> (u64, u64) {
    let committed_slice = crate::mul_div_u128_floor(
        pos.tranche_tail_debt_micro as u128,
        close_lots as u128,
        total_yes.max(1) as u128,
    ) as u64;
    let trader_coll_slice = crate::mul_div_u128_floor(
        pos.tranche_trader_collateral_micro as u128,
        close_lots as u128,
        total_yes.max(1) as u128,
    ) as u64;
    (committed_slice, trader_coll_slice)
}

#[inline(never)]
fn unwind_tranched_collar_slice(
    global: &GlobalConfig,
    market: &mut MarketState,
    tv: &mut LiquidityVault,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    ctx: &CollarUnwindCtx,
) -> MeridianResult<()> {
    if tv.vault_kind != VAULT_KIND_JUNIOR_TAIL {
        return Err(MeridianError::InvalidDiscriminator);
    }
    let i = ctx.slot_idx;
    let close_lots = ctx.close_lots;
    let pos_ref = liquidatee
        .outcome_positions
        .get(i)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    let total_yes = pos_ref.yes_lots as u64;
    let close_i64 = i64::try_from(close_lots).map_err(|_| MeridianError::MathOverflow)?;
    let floor_bps = pos_ref.collar_floor_bps as u64;
    let proceeds_micro = close_lots
        .checked_mul(ctx.mark_prob_bps as u64)
        .and_then(|v| v.checked_mul(100))
        .ok_or(MeridianError::MathOverflow)?;
    let proceeds_i64 = i64::try_from(proceeds_micro).map_err(|_| MeridianError::MathOverflow)?;

    let (committed_slice, trader_coll_slice) =
        compute_collar_slices(pos_ref, close_lots, total_yes);

    let floor_target = close_lots.saturating_mul(floor_bps).saturating_mul(100);
    let tail_recovery = proceeds_micro.min(floor_target);
    let residual = proceeds_micro - tail_recovery;
    let keeper_fee = (residual * 50) / 1_000;
    let trader_refund = residual - keeper_fee;

    let next_liq_usdc = liquidator
        .usdc_balance_micro
        .checked_sub(proceeds_i64)
        .and_then(|v| v.checked_add(keeper_fee as i64))
        .ok_or(MeridianError::MathOverflow)?;
    check_liquidator_spot_backing_and_borrow_cap(
        global,
        liquidator,
        next_liq_usdc,
        ctx.pre_or_eff_usdc,
        ctx.pre_or_debt_cents,
    )?;

    let next_tv_equity = tv
        .total_equity_micro_usdc
        .checked_add(tail_recovery)
        .and_then(|v| v.checked_sub(committed_slice))
        .ok_or(MeridianError::InsufficientVaultLiquidity)?;

    let liq_spot_slot = liquidator.find_or_alloc_outcome_slot(market)?;
    liquidator.usdc_balance_micro = next_liq_usdc;
    if let Some(liq_pos) = liquidator.outcome_positions.get_mut(liq_spot_slot) {
        liq_pos.yes_lots = liq_pos
            .yes_lots
            .checked_add(close_i64)
            .ok_or(MeridianError::MathOverflow)?;
    }
    liquidatee.usdc_balance_micro = liquidatee
        .usdc_balance_micro
        .checked_add(trader_refund as i64)
        .ok_or(MeridianError::MathOverflow)?;

    crate::oracle::release_vault_market_exposure(
        tv,
        market.market_id,
        market.risk_group_id,
        committed_slice,
    );
    tv.total_equity_micro_usdc = next_tv_equity;

    market.sub_tail_vault_backed_micro_usdc(committed_slice);
    market.sub_collar_minted_lots(close_lots);

    if let Some(pos) = liquidatee.outcome_positions.get_mut(i) {
        pos.yes_lots -= close_i64;
        pos.tranche_tail_debt_micro = pos.tranche_tail_debt_micro.saturating_sub(committed_slice);
        pos.tranche_trader_collateral_micro = pos
            .tranche_trader_collateral_micro
            .saturating_sub(trader_coll_slice);
        if pos.yes_lots == 0 && pos.no_lots == 0 && pos.locked_order_lots == 0 {
            pos.is_active = 0;
            liquidatee.active_outcome_mask &= !(1u8 << i);
        }
    }
    Ok(())
}

#[inline(never)]
fn verify_liq_pair_coverage(
    liquidatee: &MarginAccount,
    liquidator: &MarginAccount,
    market: &MarketState,
    extra_markets: &[&MarketState],
) -> MeridianResult<()> {
    let mut mkt_chk: [&MarketState; 17] = [market; 17];
    let mut mkt_chk_len = 1usize;
    for em in extra_markets.iter().take(16) {
        if let Some(dst) = mkt_chk.get_mut(mkt_chk_len) {
            *dst = *em;
            mkt_chk_len = mkt_chk_len.saturating_add(1);
        }
    }
    let slice = mkt_chk.get(..mkt_chk_len).unwrap_or(&[]);
    verify_complete_active_markets(liquidatee, slice)?;
    verify_complete_active_markets_with_anomaly(liquidator, slice, true)?;
    if let Some(bound_id) = liquidator.bound_pre_grad_micro_market_id(slice) {
        if bound_id != market.market_id {
            return Err(MeridianError::UnauthorizedCaller);
        }
    }
    Ok(())
}

#[inline(never)]
fn alloc_perp_slot_with_extra(
    margin: &mut MarginAccount,
    market: &MarketState,
    extra_markets: &[&MarketState],
) -> MeridianResult<usize> {
    let mut m_alloc: [&MarketState; 17] = [market; 17];
    let mut m_cnt = 1usize;
    for em in extra_markets.iter().take(16) {
        m_alloc[m_cnt] = *em;
        m_cnt += 1;
    }
    margin.find_or_alloc_perp_slot_for(market, &m_alloc[..m_cnt])
}

#[inline(never)]
fn is_collar_slot_breached(
    market: &MarketState,
    o: &OutcomePositionSlot,
    mark_prob_bps: u16,
    now_ts_s: i64,
) -> bool {
    let stop_thresh = o.collar_floor_bps.saturating_add(o.collar_liq_buffer_bps);
    let vwap_bps = market.vwap_price_300s_bps;
    let vwap_confirmed = vwap_bps == 0 || vwap_bps <= (stop_thresh as u32);
    let flash_confirmed = market.collar_flash_window_confirmed(now_ts_s, stop_thresh as u32);
    o.is_active != 0
        && o.market_id == market.market_id
        && o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR
        && o.yes_lots > 0
        && mark_prob_bps <= stop_thresh
        && vwap_confirmed
        && flash_confirmed
}

struct LiqStep3Ctx {
    now_ts_s: i64,
    target_g: usize,
    slice_bps: u16,
    max_lots: u64,
    live_mark_micro: i64,
    is_micro_mkt: bool,
}

#[inline(never)]
fn liquidate_step3_perp_transfer(
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    opt_slab: &mut Option<&mut OrderbookSlab>,
    extra_markets: &[&MarketState],
    ctx: &LiqStep3Ctx,
) -> MeridianResult<(u64, i64)> {
    let mut total_closed_lots: u64 = 0;
    let mut closed_notional_actual_micro: i64 = 0;
    let is_contingent_perp_mkt = market.is_contingent_perp();
    if is_contingent_perp_mkt {
        let ev_id = market.contingent_event_market_id();
        if let Some(ev) = find_live_outcome_market(ev_id, extra_markets) {
            if ev.market_status == MARKET_STATUS_RESOLVED
                && !market.contingent_condition_met(ev.resolved_outcome_bps)
            {
                return Err(MeridianError::MarketNotActive);
            }
        }
    }
    for i in 0..MAX_PERP_SLOTS {
        let matches_mkt = liquidatee.perp_positions[i].is_active != 0
            && (liquidatee.perp_positions[i].risk_group_id as usize) == ctx.target_g
            && liquidatee.perp_positions[i].market_id == market.market_id
            && liquidatee.perp_positions[i].base_lots != 0;
        if matches_mkt {
            let liq_p_idx = alloc_perp_slot_with_extra(liquidator, market, extra_markets)?;
            if ctx.is_micro_mkt {
                let sl = opt_slab
                    .as_deref_mut()
                    .ok_or(MeridianError::InvalidDiscriminator)?;
                settle_perp_funding_lazy_micro(
                    global,
                    market,
                    &mut sl.header,
                    liquidatee,
                    i,
                    ctx.now_ts_s,
                )?;
                settle_perp_funding_lazy_micro(
                    global,
                    market,
                    &mut sl.header,
                    liquidator,
                    liq_p_idx,
                    ctx.now_ts_s,
                )?;
            } else {
                settle_perp_funding_lazy(market, liquidatee, i);
                settle_perp_funding_lazy(market, liquidator, liq_p_idx);
            }

            let b_ee0 = liquidatee.perp_positions.get(i).map_or(0, |p| p.base_lots);
            let abs_lots = b_ee0.unsigned_abs();
            let close_lots =
                (crate::mul_div_u128_ceil(abs_lots as u128, ctx.slice_bps as u128, 10_000) as u64)
                    .min(abs_lots)
                    .min(ctx.max_lots.max(1));
            let close_i64 = i64::try_from(close_lots).map_err(|_| MeridianError::MathOverflow)?;
            let signed_close = if b_ee0 > 0 { close_i64 } else { -close_i64 };

            let b_or0 = liquidator
                .perp_positions
                .get(liq_p_idx)
                .map_or(0, |p| p.base_lots);
            let b_ee1 = b_ee0
                .checked_sub(signed_close)
                .ok_or(MeridianError::MathOverflow)?;
            let b_or1 = b_or0
                .checked_add(signed_close)
                .ok_or(MeridianError::MathOverflow)?;

            let longs_before = (b_ee0.max(0) as u64).saturating_add(b_or0.max(0) as u64);
            let longs_after = (b_ee1.max(0) as u64).saturating_add(b_or1.max(0) as u64);
            let next_oi_lots = if longs_after >= longs_before {
                market
                    .open_interest_lots
                    .saturating_add(longs_after - longs_before)
            } else {
                market
                    .open_interest_lots
                    .saturating_sub(longs_before - longs_after)
            };

            let mark_micro = ctx.live_mark_micro;
            let mark_u64 = mark_micro as u64;
            let live_mark_q64 = AlignedI128::from_i128((mark_micro as i128) << 64);
            if longs_after > longs_before
                && !check_perp_oi_cap(
                    market,
                    opt_slab.as_deref().map(|s| &s.header),
                    next_oi_lots,
                    mark_u64,
                )
            {
                return Err(MeridianError::OiCapExceeded);
            }
            market.open_interest_lots = next_oi_lots;

            let fill_notional_u64 = close_lots
                .checked_mul(mark_u64)
                .ok_or(MeridianError::MathOverflow)?;

            let ee_was_armed = liquidatee.is_perp_slot_anomaly_profit(i);
            let ee_prev_rpnl = liquidatee
                .perp_positions
                .get(i)
                .map_or(0, |p| p.realized_pnl_micro);
            let or_was_armed = liquidator.is_perp_slot_anomaly_profit(liq_p_idx);
            let or_prev_rpnl = liquidator
                .perp_positions
                .get(liq_p_idx)
                .map_or(0, |p| p.realized_pnl_micro);
            let (ee_realized_pnl, or_realized_pnl) = if ctx.is_micro_mkt {
                let sl = opt_slab
                    .as_deref_mut()
                    .ok_or(MeridianError::InvalidDiscriminator)?;
                let ee_r = apply_perp_position_delta_micro(
                    global,
                    market,
                    &mut sl.header,
                    liquidatee,
                    i,
                    -signed_close,
                    fill_notional_u64,
                    live_mark_q64,
                    false,
                    ctx.now_ts_s,
                )?;
                let or_r = apply_perp_position_delta_micro(
                    global,
                    market,
                    &mut sl.header,
                    liquidator,
                    liq_p_idx,
                    signed_close,
                    fill_notional_u64,
                    live_mark_q64,
                    false,
                    ctx.now_ts_s,
                )?;
                (ee_r, or_r)
            } else {
                let ee_r = apply_perp_position_delta_with_contingent(
                    liquidatee,
                    i,
                    -signed_close,
                    fill_notional_u64,
                    live_mark_q64,
                    market.cum_funding_long_q64,
                    market.cum_funding_short_q64,
                    is_contingent_perp_mkt,
                )?;
                let or_r = apply_perp_position_delta_with_contingent(
                    liquidator,
                    liq_p_idx,
                    signed_close,
                    fill_notional_u64,
                    live_mark_q64,
                    market.cum_funding_long_q64,
                    market.cum_funding_short_q64,
                    is_contingent_perp_mkt,
                )?;
                (ee_r, or_r)
            };
            crate::hybrid_router::track_anomaly_realized_pnl(
                market,
                liquidatee,
                i,
                ee_was_armed,
                ee_prev_rpnl,
                ee_realized_pnl,
                ctx.now_ts_s,
            );
            crate::hybrid_router::track_anomaly_realized_pnl(
                market,
                liquidator,
                liq_p_idx,
                or_was_armed,
                or_prev_rpnl,
                or_realized_pnl,
                ctx.now_ts_s,
            );

            recompute_perp_slot_convex_multipliers(
                &mut liquidatee.perp_positions[i],
                market.d_eff_micro_usdc,
                mark_u64,
                next_oi_lots,
            );
            recompute_perp_slot_convex_multipliers(
                &mut liquidator.perp_positions[liq_p_idx],
                market.d_eff_micro_usdc,
                mark_u64,
                next_oi_lots,
            );

            total_closed_lots = total_closed_lots.saturating_add(close_lots);
            let closed_notional_add =
                ((close_i64 as i128) * (mark_micro as i128)).clamp(0, i64::MAX as i128) as i64;
            closed_notional_actual_micro =
                closed_notional_actual_micro.saturating_add(closed_notional_add);
        }
    }
    Ok((total_closed_lots, closed_notional_actual_micro))
}

struct LiqStep4Ctx {
    now_ts_s: i64,
    target_g: usize,
    slice_bps: u16,
    has_nonzero_perp: bool,
    pre_or_eff_usdc: i64,
    pre_or_debt_cents: u32,
}

#[inline(never)]
fn liquidate_step4_outcome_transfer(
    global: &GlobalConfig,
    market: &MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    extra_markets: &[&MarketState],
    ctx: &LiqStep4Ctx,
) -> MeridianResult<u64> {
    let mut m_buf = [market; 17];
    let live_markets = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);

    let zombie_unwind_mode = !ctx.has_nonzero_perp
        && liquidatee.sol_lamports == 0
        && liquidatee.jitosol_lamports == 0
        && liquidatee.usdc_balance_micro < 0;

    let mut total_closed_lots: u64 = 0;
    for i in 0..MAX_OUTCOME_SLOTS {
        let (is_act, r_group, yes_l, no_l, m_id, is_collar, is_macro) = {
            let o = &liquidatee.outcome_positions[i];
            (
                o.is_active,
                o.risk_group_id,
                o.yes_lots,
                o.no_lots,
                o.market_id,
                o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR,
                is_macro_corner_outcome(o),
            )
        };
        let eligible_group = if ctx.has_nonzero_perp {
            (r_group as usize) == ctx.target_g && !is_macro
        } else {
            true
        };
        if is_act != 0 && eligible_group && !is_collar && (yes_l > 0 || no_l > 0) {
            let Some(live_mkt) = find_live_outcome_market(m_id, live_markets) else {
                continue;
            };
            if live_mkt.is_micro_outcome_pre_grad() {
                continue;
            }
            if zombie_unwind_mode {
                if live_mkt.market_status == MARKET_STATUS_RESOLVED {
                    continue;
                }
            } else if live_mkt.market_status != MARKET_STATUS_ACTIVE
                || (live_mkt.expiry_ts_s > 0 && ctx.now_ts_s >= live_mkt.expiry_ts_s)
            {
                continue;
            }
            let prob_bps = ((live_mkt.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999);
            let close_yes =
                crate::mul_div_u128_floor(yes_l.max(0) as u128, ctx.slice_bps as u128, 10_000)
                    as i64;
            let close_no =
                crate::mul_div_u128_floor(no_l.max(0) as u128, ctx.slice_bps as u128, 10_000)
                    as i64;
            let val_i128 = (close_yes as i128) * prob_bps * 100
                + (close_no as i128) * (10_000 - prob_bps) * 100;
            let val_micro = val_i128.clamp(0, i64::MAX as i128) as i64;
            let liq_can_absorb_outcome = val_micro > 0
                && liquidator.usdc_balance_micro >= val_micro
                && liquidator
                    .usdc_balance_micro
                    .checked_sub(val_micro)
                    .is_some_and(|next_u| {
                        check_liquidator_spot_backing_and_borrow_cap(
                            global,
                            liquidator,
                            next_u,
                            ctx.pre_or_eff_usdc,
                            ctx.pre_or_debt_cents,
                        )
                        .is_ok()
                    });
            if liq_can_absorb_outcome {
                let mut liq_o_slot: Option<usize> = None;
                for (j, slot) in liquidator
                    .outcome_positions
                    .iter()
                    .take(MAX_OUTCOME_SLOTS)
                    .enumerate()
                {
                    if slot.is_active != 0
                        && slot.market_id == m_id
                        && slot.leverage_mode != LEVERAGE_MODE_TRANCHED_COLLAR
                    {
                        liq_o_slot = Some(j);
                        break;
                    }
                }
                if liq_o_slot.is_none() {
                    for j in 0..MAX_OUTCOME_SLOTS {
                        if liquidator.outcome_positions[j].is_active == 0 {
                            liquidator.outcome_positions[j] = liquidatee.outcome_positions[i];
                            liquidator.outcome_positions[j].yes_lots = 0;
                            liquidator.outcome_positions[j].no_lots = 0;
                            liquidator.outcome_positions[j].locked_order_lots = 0;
                            liquidator.outcome_positions[j].tranche_trader_collateral_micro = 0;
                            liquidator.outcome_positions[j].tranche_tail_debt_micro = 0;
                            liquidator.active_outcome_mask |= 1u8 << j;
                            liq_o_slot = Some(j);
                            break;
                        }
                    }
                }
                if let Some(j) = liq_o_slot {
                    let o = &mut liquidatee.outcome_positions[i];
                    o.yes_lots -= close_yes;
                    o.no_lots -= close_no;
                    if o.yes_lots == 0 && o.no_lots == 0 && o.locked_order_lots == 0 {
                        o.is_active = 0;
                        liquidatee.active_outcome_mask &= !(1u8 << i);
                    }
                    liquidatee.usdc_balance_micro = liquidatee
                        .usdc_balance_micro
                        .checked_add(val_micro)
                        .ok_or(MeridianError::MathOverflow)?;

                    liquidator.outcome_positions[j].yes_lots = liquidator.outcome_positions[j]
                        .yes_lots
                        .checked_add(close_yes)
                        .ok_or(MeridianError::MathOverflow)?;
                    liquidator.outcome_positions[j].no_lots = liquidator.outcome_positions[j]
                        .no_lots
                        .checked_add(close_no)
                        .ok_or(MeridianError::MathOverflow)?;
                    liquidator.usdc_balance_micro = liquidator
                        .usdc_balance_micro
                        .checked_sub(val_micro)
                        .ok_or(MeridianError::MathOverflow)?;
                    total_closed_lots = total_closed_lots
                        .saturating_add((close_yes as u64).saturating_add(close_no as u64));
                }
            }
        }
    }
    Ok(total_closed_lots)
}

struct LiqPreSnapshot {
    pre_or_eff_usdc: i64,
    pre_or_debt_cents: u32,
}

struct LiqSliceCtx {
    target_g: usize,
    liq_fee_bps: u16,
    equity_micro: i64,
    total_req_micro: i64,
    group_reqs: [i64; 3],
    has_nonzero_perp: bool,
    live_mark_micro: i64,
}

#[inline(never)]
fn liquidate_healthy_collateral_seize(
    global: &GlobalConfig,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    mkt_slice: &[&MarketState],
    now_ts_s: i64,
    target_usdc_floor: i64,
    snap: &LiqPreSnapshot,
) -> MeridianResult<u64> {
    let converted = seize_non_usdc_collateral_for_deficit_with_mode(
        global,
        liquidatee,
        liquidator,
        target_usdc_floor,
        true,
    )?;
    if converted == 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    let (liq_h_after, liq_eq_after, _, _) = evaluate_margin_account_span_health_with_markets(
        global, liquidator, mkt_slice, now_ts_s, false,
    );
    if liq_h_after < 10_000 || liq_eq_after <= 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    check_liquidator_spot_backing_and_borrow_cap(
        global,
        liquidator,
        liquidator.usdc_balance_micro,
        snap.pre_or_eff_usdc,
        snap.pre_or_debt_cents,
    )?;
    Ok((converted / 1_000_000).max(1))
}

#[inline(never)]
fn liquidate_compute_slice_bps(
    global: &GlobalConfig,
    market: &MarketState,
    liquidatee: &mut MarginAccount,
    mkt_slice: &[&MarketState],
    now_ts_s: i64,
    ctx: &mut LiqSliceCtx,
) -> MeridianResult<u16> {
    if market.instrument_kind == crate::state::INSTRUMENT_LINEAR_PERP {
        let mark_u64 = ctx.live_mark_micro as u64;
        let cur_oi_micro = market.open_interest_lots.saturating_mul(mark_u64);
        let d_eff_nz = market.d_eff_micro_usdc.max(1);
        let mut raised = false;
        for p in &mut liquidatee.perp_positions {
            if p.is_active != 0 && p.market_id == market.market_id && p.base_lots != 0 {
                let (live_init, live_maint) = compute_convex_margin_multipliers_bps(
                    p.base_lots.unsigned_abs().saturating_mul(mark_u64),
                    cur_oi_micro,
                    d_eff_nz,
                );
                if live_maint > p.oi_mult_maint_bps || live_init > p.oi_mult_init_bps {
                    p.oi_mult_init_bps = p.oi_mult_init_bps.max(live_init);
                    p.oi_mult_maint_bps = p.oi_mult_maint_bps.max(live_maint);
                    raised = true;
                }
            }
        }
        if raised {
            let (_, eq2, req2, greqs2) = evaluate_margin_account_span_health_with_markets(
                global, liquidatee, mkt_slice, now_ts_s, true,
            );
            ctx.equity_micro = eq2;
            ctx.total_req_micro = req2;
            ctx.group_reqs = greqs2;
        }
    }

    if !ctx.has_nonzero_perp {
        return Ok(10_000u16);
    }

    let g_req = ctx.group_reqs.get(ctx.target_g).copied().unwrap_or(0);
    if g_req <= 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let g_spot = global
        .group_spot_price_q64
        .get(ctx.target_g)
        .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
    let eff_maint_r =
        compute_group_effective_radius_bps(global, ctx.target_g, mkt_slice, now_ts_s, true);
    let maint_r_bps = (eff_maint_r.max(100) as u128).clamp(0, 9_999);
    let s_min = crate::mul_div_u128_floor(
        g_spot as u128,
        10_000u128.saturating_sub(maint_r_bps),
        10_000,
    ) as i64;
    let s_max = crate::mul_div_u128_floor(
        g_spot as u128,
        10_000u128.saturating_add(maint_r_bps),
        10_000,
    ) as i64;

    let mut group_notional_micro: i64 = 0;
    let mut non_reducible_req_micro: i64 = 0;
    for p in &liquidatee.perp_positions {
        if p.is_active != 0 && (p.risk_group_id as usize) == ctx.target_g && p.base_lots != 0 {
            let m_px =
                resolve_perp_mark_micro(p.market_id, p.cached_mark_price_q64, g_spot, mkt_slice);
            let not_i128 = (p.base_lots.saturating_abs() as i128) * (m_px as i128);
            let not_micro = not_i128.clamp(0, i64::MAX as i128) as i64;
            if p.market_id == market.market_id {
                group_notional_micro = group_notional_micro.saturating_add(not_micro);
            } else {
                let other_pm = mkt_slice.iter().copied().find(|m| {
                    m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                });
                let leg_maint = eval_perp_standalone_req_micro(
                    other_pm,
                    p.base_lots,
                    m_px,
                    eff_maint_r,
                    p.oi_mult_maint_bps.max(10_000),
                    mkt_slice,
                    true,
                );
                non_reducible_req_micro = non_reducible_req_micro.saturating_add(leg_maint);
            }
        }
    }

    let mut oob_non_red = [SpanOutcomeLeg::default(); MAX_OUTCOME_SLOTS];
    let mut oob_non_red_len = 0usize;
    for o in &liquidatee.outcome_positions {
        if o.is_active != 0
            && (o.risk_group_id as usize) == ctx.target_g
            && !is_macro_corner_outcome(o)
        {
            let opt_om = find_live_outcome_market(o.market_id, mkt_slice);
            let is_res = opt_om.is_some_and(|m| m.market_status == MARKET_STATUS_RESOLVED);
            let eff_exp = opt_om.map_or(o.expiry_ts_s, |m| m.expiry_ts_s);
            let is_exp = !is_res && eff_exp > 0 && now_ts_s >= eff_exp;
            if is_res || is_exp {
                continue;
            }
            let is_collar = o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR;
            let live_ok =
                !is_collar && opt_om.is_some_and(|m| m.market_status == MARKET_STATUS_ACTIVE);
            let k = (o.parametric_strike_q64.to_i128() >> 64).clamp(1, i64::MAX as i128) as i64;
            if !live_ok && (k < s_min || k > s_max) {
                if let Some(dst) = oob_non_red.get_mut(oob_non_red_len) {
                    let (leg, _) = build_span_outcome_leg(o, opt_om, mkt_slice, eff_exp);
                    *dst = leg;
                    oob_non_red_len = oob_non_red_len.saturating_add(1);
                }
            }
        }
    }
    if oob_non_red_len > 0 {
        if let Some(slice) = oob_non_red.get(..oob_non_red_len) {
            non_reducible_req_micro =
                non_reducible_req_micro.saturating_add(frechet_simplex_cohort_loss_micro(slice));
        }
    }
    let reducible_g_req = g_req.saturating_sub(non_reducible_req_micro);

    Ok(solve_group_partial_liquidation_slice_bps(
        ctx.equity_micro,
        ctx.total_req_micro,
        reducible_g_req,
        group_notional_micro,
        ctx.liq_fee_bps,
    ))
}

#[inline(never)]
fn liquidate_step4b_collar_unwind(
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    opt_tail_vault: &mut Option<&mut LiquidityVault>,
    max_lots: u64,
    snap: &LiqPreSnapshot,
) -> MeridianResult<u64> {
    sync_collar_slots_drift_lazy(market, liquidatee);
    let mark_prob_bps = ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;
    let mut rem_collar_lots = max_lots.max(1);
    let mut closed = 0u64;
    for i in 0..MAX_OUTCOME_SLOTS {
        if rem_collar_lots == 0 || liquidatee.usdc_balance_micro >= 0 {
            break;
        }
        let Some(o_meta) = liquidatee.outcome_positions.get(i).and_then(|o| {
            if o.is_active != 0
                && o.market_id == market.market_id
                && o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR
                && o.yes_lots > 0
            {
                Some((o.yes_lots as u64, o.collar_floor_bps as u64))
            } else {
                None
            }
        }) else {
            continue;
        };
        let Some(tv) = opt_tail_vault.as_deref_mut() else {
            break;
        };
        let (total_yes, floor_bps) = o_meta;
        let per_lot_excess = (mark_prob_bps as u64)
            .saturating_sub(floor_bps)
            .saturating_mul(100);
        let per_lot_refund = (per_lot_excess.saturating_mul(950)) / 1_000;
        let needed_lots = if per_lot_refund > 0 {
            liquidatee
                .usdc_balance_micro
                .unsigned_abs()
                .div_ceil(per_lot_refund)
                .max(1)
        } else {
            total_yes
        };
        let close_lots = total_yes.min(rem_collar_lots).min(needed_lots);
        rem_collar_lots = rem_collar_lots.saturating_sub(close_lots);
        unwind_tranched_collar_slice(
            global,
            market,
            tv,
            liquidatee,
            liquidator,
            &CollarUnwindCtx {
                slot_idx: i,
                close_lots,
                mark_prob_bps,
                pre_or_eff_usdc: snap.pre_or_eff_usdc,
                pre_or_debt_cents: snap.pre_or_debt_cents,
            },
        )?;
        closed = closed.saturating_add(close_lots);
    }
    Ok(closed)
}

#[inline(never)]
fn liquidate_step5_fee_and_waterfall(
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    opt_mlp_vault: Option<&mut LiquidityVault>,
    opt_slab: Option<&mut OrderbookSlab>,
    is_micro_mkt: bool,
    liq_fee_micro: i64,
) -> MeridianResult<bool> {
    if is_micro_mkt {
        let avail_fee = liq_fee_micro.min(liquidatee.usdc_balance_micro.max(0));
        if avail_fee > 0 {
            let half_fee = avail_fee / 2;
            let bond_fee = (avail_fee - half_fee) as u64;
            liquidatee.usdc_balance_micro -= avail_fee;
            liquidator.usdc_balance_micro = liquidator
                .usdc_balance_micro
                .checked_add(half_fee)
                .ok_or(MeridianError::MathOverflow)?;
            let sl = opt_slab.ok_or(MeridianError::InvalidDiscriminator)?;
            if (sl.header.micro_isolation_flags()
                & (MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED | MICRO_FLAG_WIND_DOWN))
                != 0
            {
                market.add_protocol_fee_micro_usdc(bond_fee);
            } else {
                sl.header.set_micro_bond_micro_usdc(
                    sl.header.micro_bond_micro_usdc().saturating_add(bond_fee),
                );
            }
        }
        return Ok(false);
    }

    let mlp_vault = opt_mlp_vault.ok_or(MeridianError::InvalidDiscriminator)?;
    let is_contingent_perp_mkt = market.is_contingent_perp();
    if liquidatee.usdc_balance_micro >= 0 {
        let avail_fee = liq_fee_micro.min(liquidatee.usdc_balance_micro);
        let half_fee = avail_fee / 2;
        let mlp_fee = (avail_fee - half_fee) as u64;
        liquidatee.usdc_balance_micro -= avail_fee;
        liquidator.usdc_balance_micro = liquidator
            .usdc_balance_micro
            .checked_add(half_fee)
            .ok_or(MeridianError::MathOverflow)?;
        mlp_vault.total_equity_micro_usdc =
            mlp_vault.total_equity_micro_usdc.saturating_add(mlp_fee);
        crate::oracle::release_vault_market_exposure(
            mlp_vault,
            market.market_id,
            market.risk_group_id,
            mlp_fee,
        );
        return Ok(false);
    }

    if !has_remaining_assets_or_positions(liquidatee) && !is_contingent_perp_mkt {
        let deficit_micro = liquidatee.usdc_balance_micro.unsigned_abs();
        let m_idx = (market.market_id as usize) % 32;
        let max_mlp_market_absorb = crate::mul_div_u128_floor(
            mlp_vault.total_equity_micro_usdc as u128,
            mlp_vault.max_single_market_cap_bps.max(200) as u128,
            10_000,
        ) as u64;
        let cur_m_exp = mlp_vault
            .market_exposure_micro_usdc
            .get(m_idx)
            .copied()
            .unwrap_or(0);
        let avail_mlp = max_mlp_market_absorb.saturating_sub(cur_m_exp);
        let absorbed_var = deficit_micro.min(avail_mlp);
        if let Some(m_exp) = mlp_vault.market_exposure_micro_usdc.get_mut(m_idx) {
            *m_exp = m_exp.saturating_add(absorbed_var);
        }
        mlp_vault.total_equity_micro_usdc = mlp_vault
            .total_equity_micro_usdc
            .saturating_sub(absorbed_var);

        let rem1 = deficit_micro - absorbed_var;
        let absorbed_prot = rem1.min(market.protocol_fee_micro_usdc());
        market.sub_protocol_fee_micro_usdc(absorbed_prot);

        let rem2 = rem1 - absorbed_prot;
        liquidatee.usdc_balance_micro = -(rem2.min(i64::MAX as u64) as i64);
        return Ok(absorbed_var > 0 || absorbed_prot > 0);
    }
    Ok(false)
}

/// Opcode `0x20`: Full Gate 5 `LiquidatePartialSpan` supporting Isolated Micro-Slab layout (`H-P1-4`:
/// `opt_mlp_vault = None`, `opt_slab = Some(&mut OrderbookSlab)`, liq fee split half liquidator / half `slab[6]` bond).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn liquidate_partial_span_full(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    opt_mlp_vault: Option<&mut LiquidityVault>,
    mut opt_slab: Option<&mut OrderbookSlab>,
    mut opt_tail_vault: Option<&mut LiquidityVault>,
    extra_markets: &[&MarketState],
    args: &LiquidateArgs,
) -> MeridianResult<(u16, u64)> {
    let is_micro_mkt = market.is_micro_slab();
    let is_micro_pre_grad = market.is_micro_slab_pre_grad();
    if is_micro_mkt {
        if opt_slab.is_none() {
            return Err(MeridianError::InvalidDiscriminator);
        }
        // `H-P1-3`: Pre-graduation micro 0x20 requires liquidator to be empty or already bound to same micro market!
        if is_micro_pre_grad {
            liquidator.verify_pre_grad_micro_entry_gate(market.market_id)?;
        }
    } else {
        let Some(mlp) = opt_mlp_vault.as_deref() else {
            return Err(MeridianError::InvalidDiscriminator);
        };
        if mlp.vault_kind != VAULT_KIND_BACKSTOP_MLP {
            return Err(MeridianError::InvalidDiscriminator);
        }
    }

    // 0. Enforce complete active-slot `MarketState` coverage on BOTH `liquidatee` and `liquidator` (`[P1-4]`, `[P0-2]`)
    verify_liq_pair_coverage(liquidatee, liquidator, market, extra_markets)?;

    // `[G3.7-P1-1]`: Snapshot liquidator pre-liquidation effective USDC & realized borrow cents
    let pre_or_eff_usdc = liquidator.effective_usdc_for_spot_backing(liquidator.usdc_balance_micro);
    let pre_or_debt_cents = liquidator.realized_borrowed_usdc_cents();
    let pre_snap = LiqPreSnapshot {
        pre_or_eff_usdc,
        pre_or_debt_cents,
    };

    // 1a. Settle lazy Perp funding on `market` for `liquidatee` BEFORE evaluating `health_before_bps` (`[P0-4]`).
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
        for i in 0..MAX_PERP_SLOTS {
            let active_match = liquidatee
                .perp_positions
                .get(i)
                .is_some_and(|p| p.is_active != 0 && p.market_id == market.market_id);
            if active_match {
                if is_micro_mkt {
                    let sl = opt_slab
                        .as_deref_mut()
                        .ok_or(MeridianError::InvalidDiscriminator)?;
                    settle_perp_funding_lazy_micro(
                        global,
                        market,
                        &mut sl.header,
                        liquidatee,
                        i,
                        now_ts_s,
                    )?;
                } else {
                    settle_perp_funding_lazy(market, liquidatee, i);
                }
            }
        }
    }

    // 1b. Sync lazy Tranched Collar floor drift on `market` & check Collar Stop-Liquidation trigger (`[P0-01]`, `[G3-P1-10]`)
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.market_status == MARKET_STATUS_ACTIVE
        && (market.expiry_ts_s == 0 || now_ts_s < market.expiry_ts_s)
    {
        sync_collar_slots_drift_lazy(market, liquidatee);
        let mark_prob_bps =
            ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;

        for i in 0..MAX_OUTCOME_SLOTS {
            let breached = liquidatee
                .outcome_positions
                .get(i)
                .is_some_and(|o| is_collar_slot_breached(market, o, mark_prob_bps, now_ts_s));
            if breached {
                let tv = opt_tail_vault
                    .as_deref_mut()
                    .ok_or(MeridianError::InvalidDiscriminator)?;
                let total_yes = liquidatee
                    .outcome_positions
                    .get(i)
                    .map_or(0, |o| o.yes_lots as u64);
                let close_lots = total_yes.min(args.max_lots.max(1));
                unwind_tranched_collar_slice(
                    global,
                    market,
                    tv,
                    liquidatee,
                    liquidator,
                    &CollarUnwindCtx {
                        slot_idx: i,
                        close_lots,
                        mark_prob_bps,
                        pre_or_eff_usdc,
                        pre_or_debt_cents,
                    },
                )?;

                liquidatee.sync_active_masks();
                liquidator.sync_active_masks();

                check_liquidator_post_span_im(global, liquidator, market, extra_markets, now_ts_s)?;

                let slice_bps =
                    crate::mul_div_u128_floor(close_lots as u128, 10_000, total_yes.max(1) as u128)
                        as u16;
                return Ok((slice_bps, close_lots));
            }
        }
    }

    // 2. Evaluate pre-liquidation SPAN health & handle `10 bps`-Incentivized Realized Negative-USDC Conversion (`[P1-5]`, `[G3-P1-5]`, `[G3-P0-4]`)
    let has_nonzero_perp = liquidatee
        .perp_positions
        .iter()
        .any(|p| p.is_active != 0 && p.base_lots != 0);
    let locked_usdc_i64 = (liquidatee.locked_order_usdc_micro.min(i64::MAX as u64)) as i64;
    let realized_cash_micro = liquidatee
        .usdc_balance_micro
        .saturating_add(locked_usdc_i64);
    if !has_nonzero_perp && realized_cash_micro >= 0 {
        return Err(MeridianError::AccountHealthy);
    }

    let target_g = (args.target_group as usize).min(2);
    let liq_fee_bps: u16 = 50; // 50 bps (0.50%) liquidation fee

    let (slice_bps, live_mark_micro) = {
        let mut m_buf = [&*market; 17];
        let mkt_slice = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);

        let mkt_g_spot = global
            .group_spot_price_q64
            .get((market.risk_group_id as usize).min(2))
            .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
        let live_mark_micro = resolve_perp_mark_micro(
            market.market_id,
            market.mark_price_q64,
            mkt_g_spot,
            mkt_slice,
        )
        .max(1);

        let (health_before_bps, equity_micro, total_req_micro, group_reqs) =
            evaluate_margin_account_span_health_with_markets(
                global, liquidatee, mkt_slice, now_ts_s, true,
            );

        if health_before_bps >= 10_000 {
            if realized_cash_micro < 0
                && (liquidatee.sol_lamports > 0 || liquidatee.jitosol_lamports > 0)
            {
                let lots = liquidate_healthy_collateral_seize(
                    global,
                    liquidatee,
                    liquidator,
                    mkt_slice,
                    now_ts_s,
                    locked_usdc_i64.saturating_neg(),
                    &pre_snap,
                )?;
                return Ok((0, lots));
            }
            return Err(MeridianError::AccountHealthy);
        }

        let mut slice_ctx = LiqSliceCtx {
            target_g,
            liq_fee_bps,
            equity_micro,
            total_req_micro,
            group_reqs,
            has_nonzero_perp,
            live_mark_micro,
        };
        let computed_slice_bps = liquidate_compute_slice_bps(
            global,
            market,
            liquidatee,
            mkt_slice,
            now_ts_s,
            &mut slice_ctx,
        )?;
        (computed_slice_bps, live_mark_micro)
    };

    // 3. Per-market matched Perp position slice transfer (`[P0-08]` — strictly `p.market_id == market.market_id`)
    // `[G3-P0-1]`: Reject `0x20` on resolved-AGAINST contingent Perps (they void at `$0` via `0x44`),
    // and keep unresolved contingent quote transfers strictly inside `quote_entry_micro_usdc` (`0` USDC settlement!).
    let (mut total_closed_lots, closed_notional_actual_micro) = liquidate_step3_perp_transfer(
        global,
        market,
        liquidatee,
        liquidator,
        &mut opt_slab,
        extra_markets,
        &LiqStep3Ctx {
            now_ts_s,
            target_g,
            slice_bps,
            max_lots: args.max_lots,
            live_mark_micro,
            is_micro_mkt,
        },
    )?;

    // 4. Proportional cross-margined Spot Outcome slice transfer (`[P0-4]`: STRICTLY requires live
    // verified `MarketState` in `mkt_refs` — NEVER transfers at stale `cached_mark_prob_bps`!)
    total_closed_lots = total_closed_lots.saturating_add(liquidate_step4_outcome_transfer(
        global,
        market,
        liquidatee,
        liquidator,
        extra_markets,
        &LiqStep4Ctx {
            now_ts_s,
            target_g,
            slice_bps,
            has_nonzero_perp,
            pre_or_eff_usdc,
            pre_or_debt_cents,
        },
    )?);

    // 4b. `[R3-P1-1]`: Zombie Negative-USDC Tranched Collar Unwind!
    // When Perp + non-USDC spot collateral are exhausted (`!has_nonzero_perp && sol == 0 && jitosol == 0`)
    // and `liquidatee.usdc_balance_micro < 0`, allow `0x20` on a Collar's `market` (with `JuniorTailVault`)
    // to unwind the underwater account's Tranched Collar slot, returning `floor_target` to `JuniorTailVault`
    // and applying remaining senior collateral / refund toward `liquidatee.usdc_balance_micro`!
    if !has_nonzero_perp
        && liquidatee.sol_lamports == 0
        && liquidatee.jitosol_lamports == 0
        && liquidatee.usdc_balance_micro < 0
        && market.instrument_kind == INSTRUMENT_BINARY_OUTCOME
        && market.market_status != MARKET_STATUS_RESOLVED
    {
        let collar_closed = liquidate_step4b_collar_unwind(
            global,
            market,
            liquidatee,
            liquidator,
            &mut opt_tail_vault,
            args.max_lots,
            &pre_snap,
        )?;
        total_closed_lots = total_closed_lots.saturating_add(collar_closed);
    }

    if has_nonzero_perp && total_closed_lots == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    // 5. Liquidation fee, Non-USDC Collateral Seizure (`[P0-3]`), & Bad-Debt Backstop Waterfall
    let liq_fee_micro = crate::mul_div_u128_floor(
        closed_notional_actual_micro as u128,
        liq_fee_bps as u128,
        10_000,
    )
    .min(i64::MAX as u128) as i64;

    // `[P0-3](a)`: Before touching `BackstopMlpVault`, seize/convert `liquidatee`'s `SOL` & `JitoSOL`
    // collateral to `liquidator` against `liquidator.usdc_balance_micro` at conservative oracle mark!
    let seized_coll_usdc = if liquidatee.usdc_balance_micro < liq_fee_micro {
        seize_non_usdc_collateral_for_deficit_with_mode(
            global,
            liquidatee,
            liquidator,
            liq_fee_micro,
            false,
        )?
    } else {
        0
    };

    if !has_nonzero_perp
        && total_closed_lots == 0
        && seized_coll_usdc == 0
        && has_remaining_assets_or_positions(liquidatee)
    {
        return Err(MeridianError::InsufficientMargin);
    }

    let absorbed_bad_debt = liquidate_step5_fee_and_waterfall(
        market,
        liquidatee,
        liquidator,
        opt_mlp_vault,
        opt_slab,
        is_micro_mkt,
        liq_fee_micro,
    )?;
    if total_closed_lots == 0 && absorbed_bad_debt {
        total_closed_lots = 1;
    }

    if total_closed_lots == 0 && seized_coll_usdc > 0 {
        total_closed_lots = (seized_coll_usdc / 1_000_000).max(1);
    }

    liquidatee.sync_active_masks();
    liquidator.sync_active_masks();

    // 6. Enforce post-liquidation Liquidator Initial Margin Health (`[P0-08]`, `[P0-4]`)
    check_liquidator_post_span_im(global, liquidator, market, extra_markets, now_ts_s)?;
    check_liquidator_spot_backing_and_borrow_cap(
        global,
        liquidator,
        liquidator.usdc_balance_micro,
        pre_or_eff_usdc,
        pre_or_debt_cents,
    )?;

    Ok((slice_bps, total_closed_lots))
}

/// Opcode `0x20`: `LiquidatePartialSpan` — Group-Proportional Partial Liquidation (`Theorem 3.1`,
/// `02-quant-whitepaper.md`) restoring $\mathcal{H}^{\text{maint}} \ge 1.05$ (`10,500 bps`) with
/// 2% MLP Backstop Vault VaR isolation cap and zero outcome ADL.
pub fn liquidate_partial_span(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    liquidator: &mut MarginAccount,
    mlp_vault: &mut LiquidityVault,
    args: &LiquidateArgs,
) -> MeridianResult<(u16, u64)> {
    liquidate_partial_span_with_collar(
        now_ts_s, global, market, liquidatee, liquidator, mlp_vault, None, args,
    )
}

// ============================================================================
// COLLATERAL DEPOSIT / WITHDRAWAL (`0x42`) & OUTCOME REDEMPTION (`0x43`)
// ============================================================================

/// Opcode `0x42`: `DepositOrWithdrawMargin` — Credits or debits `USDC`, `SOL`, or `JitoSOL`
/// on `MarginAccount`, enforcing $\mathcal{H}^{\text{init}} \ge 10,000\text{ bps}$ (`1.00`) on withdrawals.
pub fn deposit_or_withdraw_margin(
    now_ts_s: i64,
    global: &GlobalConfig,
    margin: &mut MarginAccount,
    args: &CollateralArgs,
) -> MeridianResult<()> {
    deposit_or_withdraw_margin_with_markets(now_ts_s, global, margin, &[], args)
}

/// Opcode `0x42` with optional trailing read-only `MarketState` references (`[P0-1]`, `[P0-3]`, `[P0-4]`).
pub fn deposit_or_withdraw_margin_with_markets(
    now_ts_s: i64,
    global: &GlobalConfig,
    margin: &mut MarginAccount,
    extra_markets: &[&MarketState],
    args: &CollateralArgs,
) -> MeridianResult<()> {
    if args.amount == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if args.is_deposit != 0 {
        match args.asset_id {
            ASSET_USDC => {
                let amt_i64 =
                    i64::try_from(args.amount).map_err(|_| MeridianError::MathOverflow)?;
                margin.usdc_balance_micro = margin
                    .usdc_balance_micro
                    .checked_add(amt_i64)
                    .ok_or(MeridianError::MathOverflow)?;
            }
            ASSET_SOL => {
                // Gate 5 `#7` (`H-P1-2`): Pre-graduation micro-bound accounts are strictly USDC-only!
                if margin
                    .bound_pre_grad_micro_market_id(extra_markets)
                    .is_some()
                {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                margin.sol_lamports = margin
                    .sol_lamports
                    .checked_add(args.amount)
                    .ok_or(MeridianError::MathOverflow)?;
            }
            ASSET_JITOSOL => {
                if margin
                    .bound_pre_grad_micro_market_id(extra_markets)
                    .is_some()
                {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                margin.jitosol_lamports = margin
                    .jitosol_lamports
                    .checked_add(args.amount)
                    .ok_or(MeridianError::MathOverflow)?;
            }
            _ => return Err(MeridianError::InvalidLeverageParameters),
        }
        Ok(())
    } else {
        if (global.global_pause_flags & PAUSE_FLAG_WITHDRAWALS) != 0 {
            return Err(MeridianError::GlobalPaused);
        }
        margin.sync_active_masks();
        verify_complete_active_markets_with_anomaly(margin, extra_markets, true)?;
        clear_expired_anomaly_profit_slots(margin, extra_markets, now_ts_s);
        // `[P0-3]`, `[P1-5]`, `[G3.6-P1-1]`: Never allow ANY collateral withdrawal (`USDC`, `SOL`, or `JitoSOL`)
        // while the account carries unsettled negative effective USDC debt (including negative escrowed
        // Contingent Perp realized PnL), and never let a USDC withdrawal create negative effective USDC debt!
        if margin.effective_usdc_for_spot_backing(margin.usdc_balance_micro) < 0 {
            return Err(MeridianError::InsufficientMargin);
        }
        let prev_usdc = margin.usdc_balance_micro;
        let prev_sol = margin.sol_lamports;
        let prev_jito = margin.jitosol_lamports;
        match args.asset_id {
            ASSET_USDC => {
                let amt_i64 =
                    i64::try_from(args.amount).map_err(|_| MeridianError::MathOverflow)?;
                if margin.usdc_balance_micro < amt_i64 {
                    return Err(MeridianError::InsufficientMargin);
                }
                let next_usdc = margin
                    .usdc_balance_micro
                    .checked_sub(amt_i64)
                    .ok_or(MeridianError::MathOverflow)?;
                if margin.effective_usdc_for_spot_backing(next_usdc) < 0 {
                    return Err(MeridianError::InsufficientMargin);
                }
                margin.usdc_balance_micro = next_usdc;
            }
            ASSET_SOL => {
                if margin.sol_lamports < args.amount {
                    return Err(MeridianError::InsufficientMargin);
                }
                margin.sol_lamports -= args.amount;
            }
            ASSET_JITOSOL => {
                if margin.jitosol_lamports < args.amount {
                    return Err(MeridianError::InsufficientMargin);
                }
                margin.jitosol_lamports -= args.amount;
            }
            _ => return Err(MeridianError::InvalidLeverageParameters),
        }
        let (health_init_bps, equity_after, _, _) =
            evaluate_margin_account_span_health_with_markets(
                global,
                margin,
                extra_markets,
                now_ts_s,
                false,
            );
        if health_init_bps < 10_000 || equity_after < 0 {
            margin.usdc_balance_micro = prev_usdc;
            margin.sol_lamports = prev_sol;
            margin.jitosol_lamports = prev_jito;
            return Err(MeridianError::InsufficientMargin);
        }
        Ok(())
    }
}

/// Opcode `0x43`: `RedeemResolvedOutcome` — Redeems winning `YES` / `NO` / `Void5050` shares
/// after a binary market has finalized (`market_status == MARKET_STATUS_RESOLVED`), including
/// exact Tranched Collar senior/junior payout splitting with `$0.00` bad debt and zero fake
/// protocol-fee accounting (`[P0-01]`, `[P1-1]`).
pub fn redeem_resolved_outcome(
    market: &mut MarketState,
    margin: &mut MarginAccount,
    mut tail_vault: Option<&mut LiquidityVault>,
    args: &RedeemArgs,
) -> MeridianResult<u64> {
    if market.market_id != args.market_id {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if market.market_status != MARKET_STATUS_RESOLVED {
        return Err(MeridianError::MarketNotResolved);
    }

    // Lazily accrue any final tail-funding floor drift up to resolution
    sync_collar_slots_drift_lazy(market, margin);

    let p_yes_res_bps = market.resolved_outcome_bps.min(10_000) as u64;
    let p_no_res_bps = 10_000u64 - p_yes_res_bps;

    let mut total_trader_payout_micro: u64 = 0;

    for i in 0..MAX_OUTCOME_SLOTS {
        let pos = &mut margin.outcome_positions[i];
        if pos.is_active == 0 || pos.market_id != market.market_id {
            continue;
        }
        // Only redeem unlocked shares held directly in `yes_lots` and `no_lots`.
        // Any shares still resting on `OrderbookSlab` (`pos.locked_order_lots > 0`) remain
        // backed in the vault until cancelled via `cancel_order` (`RT-W3-01` fix).
        let yes_lots = pos.yes_lots.max(0) as u64;
        let no_lots = pos.no_lots.max(0) as u64;

        if pos.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR && yes_lots > 0 {
            let tv = tail_vault
                .as_deref_mut()
                .ok_or(MeridianError::InvalidDiscriminator)?;
            if tv.vault_kind != VAULT_KIND_JUNIOR_TAIL {
                return Err(MeridianError::InvalidDiscriminator);
            }

            let floor_bps = (pos.collar_floor_bps as u64).min(10_000);
            let total_yes_payout = yes_lots
                .checked_mul(p_yes_res_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;
            let tail_recovery_micro = yes_lots
                .checked_mul(p_yes_res_bps.min(floor_bps))
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?
                .min(total_yes_payout);
            let trader_yes_payout = total_yes_payout - tail_recovery_micro;
            let no_payout = no_lots
                .checked_mul(p_no_res_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;

            let committed = pos.tranche_tail_debt_micro;
            let next_tv_equity = tv
                .total_equity_micro_usdc
                .checked_add(tail_recovery_micro)
                .and_then(|v| v.checked_sub(committed))
                .ok_or(MeridianError::InsufficientVaultLiquidity)?;
            crate::oracle::release_vault_market_exposure(
                tv,
                market.market_id,
                market.risk_group_id,
                committed,
            );
            tv.total_equity_micro_usdc = next_tv_equity;

            let redeemed_total = total_yes_payout
                .checked_add(no_payout)
                .ok_or(MeridianError::MathOverflow)?;
            let trader_slot_payout = trader_yes_payout
                .checked_add(no_payout)
                .ok_or(MeridianError::MathOverflow)?;
            market.sub_tail_vault_backed_micro_usdc(committed);
            market.sub_collar_minted_lots(yes_lots);
            market.add_redeemed_payout_micro_usdc(redeemed_total);

            total_trader_payout_micro = total_trader_payout_micro
                .checked_add(trader_slot_payout)
                .ok_or(MeridianError::MathOverflow)?;
            pos.tranche_trader_collateral_micro = 0;
            pos.tranche_tail_debt_micro = 0;
        } else {
            let yes_pay = yes_lots
                .checked_mul(p_yes_res_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;
            let no_pay = no_lots
                .checked_mul(p_no_res_bps)
                .and_then(|v| v.checked_mul(100))
                .ok_or(MeridianError::MathOverflow)?;
            let payout = yes_pay
                .checked_add(no_pay)
                .ok_or(MeridianError::MathOverflow)?;
            market.add_redeemed_payout_micro_usdc(payout);
            total_trader_payout_micro = total_trader_payout_micro
                .checked_add(payout)
                .ok_or(MeridianError::MathOverflow)?;
        }

        pos.yes_lots = 0;
        pos.no_lots = 0;
        if pos.locked_order_lots == 0 {
            pos.tranche_trader_collateral_micro = 0;
            pos.tranche_tail_debt_micro = 0;
            pos.is_active = 0;
            margin.active_outcome_mask &= !(1u8 << i);
        }
    }

    margin.sync_active_masks();

    let payout_i64 =
        i64::try_from(total_trader_payout_micro).map_err(|_| MeridianError::MathOverflow)?;
    margin.usdc_balance_micro = margin
        .usdc_balance_micro
        .checked_add(payout_i64)
        .ok_or(MeridianError::MathOverflow)?;
    Ok(total_trader_payout_micro)
}

// ============================================================================
// PERMISSIONLESS COLLAR DIFFUSION STOP-LIQUIDATION (`0x24` — KILL-SHOT #4)
// ============================================================================

/// Opcode `0x24`: `LiquidateCollarStop` — Permissionless diffusion stop-liquidation on a
/// Tranched Collar (`mark_prob_bps <= collar_floor_bps + collar_liq_buffer_bps`), cleanly unwinding
/// `JuniorTailVault`'s floor commitment and returning residual senior collateral (`5%` keeper fee)
/// with exact `0` micro-USDC drift and `100% JitoSOL` keeper support.
#[allow(clippy::too_many_arguments)]
pub fn liquidate_collar_stop(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    keeper: &mut MarginAccount,
    tail_vault: &mut LiquidityVault,
    args: &LiquidateCollarStopArgs,
) -> MeridianResult<(u64, u64, u64)> {
    liquidate_collar_stop_with_markets(
        now_ts_s,
        global,
        market,
        liquidatee,
        keeper,
        tail_vault,
        &[],
        args,
    )
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn liquidate_collar_stop_with_markets(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    liquidatee: &mut MarginAccount,
    keeper: &mut MarginAccount,
    tail_vault: &mut LiquidityVault,
    extra_markets: &[&MarketState],
    args: &LiquidateCollarStopArgs,
) -> MeridianResult<(u64, u64, u64)> {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME || market.is_micro_slab() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if market.market_status != MARKET_STATUS_ACTIVE
        || (market.expiry_ts_s > 0 && now_ts_s >= market.expiry_ts_s)
    {
        return Err(MeridianError::MarketNotActive);
    }
    if tail_vault.vault_kind != VAULT_KIND_JUNIOR_TAIL {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if liquidatee.margin_key_prefix() == keeper.margin_key_prefix() {
        return Err(MeridianError::DuplicateAccountAlias);
    }

    {
        let mut m_buf = [&*market; 17];
        let mkt_chk = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        verify_complete_active_markets(liquidatee, mkt_chk)?;
        verify_complete_active_markets_with_anomaly(keeper, mkt_chk, true)?;
        // `[G5-P0-1]`: Reject pre-graduation micro-bound keeper in Core `0x24 LiquidateCollarStop`!
        if keeper.bound_pre_grad_micro_market_id(mkt_chk).is_some() {
            return Err(MeridianError::UnauthorizedCaller);
        }
    }

    sync_collar_slots_drift_lazy(market, liquidatee);
    let mark_prob_bps = ((market.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u16;

    // `[G3-P1-10]` + `[G3-P2-2]`: Flash-swap resistance requires live `mark_prob_bps <= stop_thresh`,
    // 300s VWAP confirmation (`vwap_price_300s_bps == 0 || vwap_price_300s_bps <= stop_thresh`),
    // AND >= 2s persistence past any downward `pm-AMM` move (`collar_flash_window_confirmed`).
    // Explicit `outcome_slot_idx < MAX_OUTCOME_SLOTS` is checked STRICTLY (no silent fallback!);
    // auto-scan all slots ONLY when `outcome_slot_idx >= MAX_OUTCOME_SLOTS as u8` (e.g. `0xFF`).
    let target_slot: Option<usize> = if (args.outcome_slot_idx as usize) < MAX_OUTCOME_SLOTS {
        let idx = args.outcome_slot_idx as usize;
        if is_collar_slot_breached(
            market,
            &liquidatee.outcome_positions[idx],
            mark_prob_bps,
            now_ts_s,
        ) {
            Some(idx)
        } else {
            return Err(MeridianError::AccountHealthy);
        }
    } else {
        let mut found = None;
        for (i, pos) in liquidatee
            .outcome_positions
            .iter()
            .take(MAX_OUTCOME_SLOTS)
            .enumerate()
        {
            if is_collar_slot_breached(market, pos, mark_prob_bps, now_ts_s) {
                found = Some(i);
                break;
            }
        }
        found
    };
    let slot_i = target_slot.ok_or(MeridianError::AccountHealthy)?;

    let pos_ref = liquidatee
        .outcome_positions
        .get(slot_i)
        .ok_or(MeridianError::AccountHealthy)?;
    let total_yes = pos_ref.yes_lots as u64;
    // `[G3-P1-1]`: Treat `args.max_lots == 0` as full-slot unwind (`total_yes`)!
    let close_lots = if args.max_lots == 0 {
        total_yes
    } else {
        total_yes.min(args.max_lots)
    };
    let close_i64 = i64::try_from(close_lots).map_err(|_| MeridianError::MathOverflow)?;
    let floor_bps = pos_ref.collar_floor_bps as u64;

    let proceeds_micro = close_lots
        .checked_mul(mark_prob_bps as u64)
        .and_then(|v| v.checked_mul(100))
        .ok_or(MeridianError::MathOverflow)?;
    let (committed_slice, trader_coll_slice) =
        compute_collar_slices(pos_ref, close_lots, total_yes);

    let floor_target = close_lots.saturating_mul(floor_bps).saturating_mul(100);
    let raw_tail_recovery = proceeds_micro.min(floor_target);
    let residual = proceeds_micro - raw_tail_recovery;
    // `[P1-2]`: Above floor -> 5% of residual buffer to keeper; AT/BELOW floor (`residual == 0`) ->
    // 100 bps (1%) keeper bounty carved out of `raw_tail_recovery` so keepers ALWAYS have positive
    // incentive to stop-liquidate and save 99% of `JuniorTailVault` recovery during steep drops!
    let (tail_recovery, keeper_fee, trader_refund) = if residual > 0 {
        let kf = (residual * 50) / 1_000;
        (raw_tail_recovery, kf, residual - kf)
    } else {
        let kf = (raw_tail_recovery * 100) / 10_000;
        (raw_tail_recovery - kf, kf, 0u64)
    };

    // `[G3-P2-2]`: Checked tail_vault equity arithmetic (never silently saturates on underflow!)
    let next_tv_equity = tail_vault
        .total_equity_micro_usdc
        .checked_add(tail_recovery)
        .and_then(|v| v.checked_sub(committed_slice))
        .ok_or(MeridianError::InsufficientVaultLiquidity)?;

    let keeper_prev_debt_cents = keeper.realized_borrowed_usdc_cents();
    let keeper_net_debit_i64 =
        i64::try_from(proceeds_micro - keeper_fee).map_err(|_| MeridianError::MathOverflow)?;
    let next_keeper_usdc = keeper
        .usdc_balance_micro
        .checked_sub(keeper_net_debit_i64)
        .ok_or(MeridianError::MathOverflow)?;
    let next_keeper_eff_usdc = keeper.effective_usdc_for_spot_backing(next_keeper_usdc);
    if keeper_net_debit_i64 > 0 && next_keeper_eff_usdc < 0 {
        if conservative_net_spot_collateral_micro(
            global,
            next_keeper_eff_usdc,
            keeper.sol_lamports,
            keeper.jitosol_lamports,
            false,
        ) < 0
        {
            return Err(MeridianError::InsufficientMargin);
        }
        // `[G3-P0-4]` + `[G3.6-P1-1]`: Enforce protocol-wide 80% float borrow cap when keeper borrows USDC!
        let next_keeper_cents = keeper.realized_borrowed_usdc_cents_at_usdc(next_keeper_usdc);
        global.check_borrow_cap_delta(keeper_prev_debt_cents, next_keeper_cents)?;
    }

    let liq_spot_slot = keeper.find_or_alloc_outcome_slot(market)?;
    keeper.usdc_balance_micro = next_keeper_usdc;
    keeper.outcome_positions[liq_spot_slot].yes_lots = keeper.outcome_positions[liq_spot_slot]
        .yes_lots
        .checked_add(close_i64)
        .ok_or(MeridianError::MathOverflow)?;
    keeper.outcome_positions[liq_spot_slot].cached_mark_prob_bps = mark_prob_bps;

    liquidatee.usdc_balance_micro = liquidatee
        .usdc_balance_micro
        .checked_add(trader_refund as i64)
        .ok_or(MeridianError::MathOverflow)?;

    let m_idx = (market.market_id as usize) % 32;
    let g_idx = (market.risk_group_id as usize) % 4;
    tail_vault.locked_exposure_micro_usdc = tail_vault
        .locked_exposure_micro_usdc
        .saturating_sub(committed_slice);
    tail_vault.market_exposure_micro_usdc[m_idx] =
        tail_vault.market_exposure_micro_usdc[m_idx].saturating_sub(committed_slice);
    tail_vault.group_exposure_micro_usdc[g_idx] =
        tail_vault.group_exposure_micro_usdc[g_idx].saturating_sub(committed_slice);
    tail_vault.total_equity_micro_usdc = next_tv_equity;

    market.sub_tail_vault_backed_micro_usdc(committed_slice);
    market.sub_collar_minted_lots(close_lots);

    let pos = &mut liquidatee.outcome_positions[slot_i];
    pos.yes_lots -= close_i64;
    pos.tranche_tail_debt_micro = pos.tranche_tail_debt_micro.saturating_sub(committed_slice);
    pos.tranche_trader_collateral_micro = pos
        .tranche_trader_collateral_micro
        .saturating_sub(trader_coll_slice);
    if pos.yes_lots == 0 && pos.no_lots == 0 && pos.locked_order_lots == 0 {
        pos.is_active = 0;
        liquidatee.active_outcome_mask &= !(1u8 << slot_i);
    }

    liquidatee.sync_active_masks();
    keeper.sync_active_masks();

    {
        let mut m_buf = [&*market; 17];
        let mkt_post = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        let (liq_h_after, liq_eq_after, _, _) = evaluate_margin_account_span_health_with_markets(
            global, keeper, mkt_post, now_ts_s, false,
        );
        if liq_h_after < 10_000 || liq_eq_after <= 0 {
            return Err(MeridianError::InsufficientMargin);
        }
    }

    Ok((close_lots, keeper_fee, trader_refund))
}

// ============================================================================
// EVENT-CONTINGENT ("MULTIVERSE") PERPETUAL SETTLEMENT (`0x44` — KILL-SHOT #1)
// ============================================================================

/// Opcode `0x44`: `SettleContingentPerp` — Permissionlessly settles a trader's Event-Contingent
/// ("Multiverse / Futarchy") Perpetual position once its linked Binary/DCR `event_market` reaches
/// `MARKET_STATUS_RESOLVED`:
/// - If resolved **AGAINST** the trigger outcome: voids the position at exact `$0.00` PnL and `0`
///   micro-USDC drift (recording temporary void offset in `cond_market._reserved[25..26]` until
///   counterparties also void, canceling identically back to `0`).
/// - If resolved **FOR** the trigger outcome: atomically activates and merges `(base_lots, quote_entry)`
///   into `target_perp_market` (netting cleanly at exact `0` micro-USDC drift if an opposing target
///   position already exists!).
#[allow(clippy::too_many_arguments)]
pub fn settle_contingent_perp_with_markets(
    cond_market: &mut MarketState,
    event_market: &MarketState,
    opt_target_perp: Option<&mut MarketState>,
    opt_cond_slab: Option<&mut OrderbookSlab>,
    trader: &mut MarginAccount,
    args: &SettleContingentPerpArgs,
) -> MeridianResult<(bool, i64)> {
    let fallback_ts = opt_target_perp
        .as_deref()
        .map(|tp| (tp.last_lazer_ts_us / 1_000_000) as i64)
        .filter(|&t| t > 0)
        .unwrap_or((cond_market.last_lazer_ts_us / 1_000_000) as i64);
    settle_contingent_perp_with_markets_at(
        fallback_ts,
        cond_market,
        event_market,
        opt_target_perp,
        opt_cond_slab,
        trader,
        args,
    )
}

/// Opcode `0x44` with explicit wall-clock `now_ts_s` so realized PnL on `target_perp`
/// cleanly arms `PERP_SLOT_ANOMALY_PROFIT_BIT` during an active 600s anomaly cooldown (`[G3.8c-P0-2]`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn settle_contingent_perp_with_markets_at(
    now_ts_s: i64,
    cond_market: &mut MarketState,
    event_market: &MarketState,
    opt_target_perp: Option<&mut MarketState>,
    opt_cond_slab: Option<&mut OrderbookSlab>,
    trader: &mut MarginAccount,
    args: &SettleContingentPerpArgs,
) -> MeridianResult<(bool, i64)> {
    if cond_market.market_id != args.contingent_market_id {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if !cond_market.is_contingent_perp() || cond_market.is_micro_slab() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if event_market.instrument_kind != INSTRUMENT_BINARY_OUTCOME
        || event_market.market_id != cond_market.contingent_event_market_id()
    {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if event_market.market_status != MARKET_STATUS_RESOLVED {
        return Err(MeridianError::MarketNotResolved);
    }

    let was_already_resolved = cond_market.market_status == MARKET_STATUS_RESOLVED;
    let condition_met = cond_market.contingent_condition_met(event_market.resolved_outcome_bps);

    // `[G3-P0-6]` + `[G3-P1-9]`: When `condition_met == true`, validate `target_perp` BEFORE
    // mutating `cond_market` and freeze `(cum_funding_long_q64, cum_funding_short_q64)` on the
    // very first activation so every trader settling early or late pays/receives identical funding!
    let target_perp_opt = opt_target_perp;
    if condition_met {
        let tp = target_perp_opt
            .as_deref()
            .ok_or(MeridianError::MissingMarketState)?;
        if tp.market_status != MARKET_STATUS_ACTIVE {
            return Err(MeridianError::MarketNotActive);
        }
        if tp.market_id != cond_market.contingent_target_perp_market_id()
            || tp.instrument_kind != INSTRUMENT_LINEAR_PERP
            || tp.is_contingent_perp()
            || tp.is_micro_slab()
            || tp.risk_group_id != cond_market.risk_group_id
            || tp.lot_size_micro_usdc != cond_market.lot_size_micro_usdc
            || tp.pyth_lazer_feed_id != cond_market.pyth_lazer_feed_id
            || tp._reserved[38] != cond_market._reserved[38]
        {
            return Err(MeridianError::InvalidDiscriminator);
        }
        if !was_already_resolved {
            cond_market.cum_funding_long_q64 = tp.cum_funding_long_q64;
            cond_market.cum_funding_short_q64 = tp.cum_funding_short_q64;
        }
    }
    cond_market.market_status = MARKET_STATUS_RESOLVED;

    // Find trader's active contingent perp slot (including escrowed `realized_pnl_micro`, `[G3-P0-1]`, `[G3.5-P1-5]`)
    let mut found_idx: Option<usize> = None;
    for (i, p) in trader.perp_positions.iter().enumerate() {
        if (p.is_active != 0
            || p.base_lots != 0
            || p.quote_entry_micro_usdc != 0
            || (trader.is_contingent_perp_slot(i) && p.realized_pnl_micro != 0)
            || p.locked_bid_lots != 0
            || p.locked_ask_lots != 0)
            && p.market_id == cond_market.market_id
        {
            found_idx = Some(i);
            break;
        }
    }
    let Some(p_idx) = found_idx else {
        if !was_already_resolved {
            return Ok((condition_met, 0));
        }
        return Err(MeridianError::OrderNotFound);
    };

    let (locked_b0, locked_a0) = trader
        .perp_positions
        .get(p_idx)
        .map_or((0, 0), |p| (p.locked_bid_lots, p.locked_ask_lots));
    // Auto-cancel any resting orders owned by `trader` on `cond_market`'s slab if present
    if locked_b0 > 0 || locked_a0 > 0 {
        let slab = opt_cond_slab.ok_or(MeridianError::InvalidLeverageParameters)?;
        if slab.header.market_id != cond_market.market_id {
            return Err(MeridianError::InvalidDiscriminator);
        }
        let owner_prefix = trader.margin_key_prefix();
        let limit = (slab.header.bump_alloc_watermark as usize).min(SLAB_MAX_ORDERS);
        for s_idx in 0..limit {
            if let Some(slot) = slab.orders.get(s_idx).copied() {
                if (slot.flags & ORDER_FLAG_ACTIVE) != 0 && slot.owner_margin_prefix == owner_prefix
                {
                    let (c_qty, c_tick, c_flags) =
                        cancel_order_slot(slab, s_idx as u16, slot.client_order_id, owner_prefix)?;
                    release_maker_collateral(cond_market, trader, c_tick, c_flags, c_qty)?;
                    trader.open_order_count = trader.open_order_count.saturating_sub(1);
                }
            }
        }
        if trader
            .perp_positions
            .get(p_idx)
            .is_some_and(|p| p.locked_bid_lots > 0 || p.locked_ask_lots > 0)
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }

    let (b, q, escrowed_rpnl) = trader.perp_positions.get(p_idx).map_or((0, 0, 0), |p| {
        (p.base_lots, p.quote_entry_micro_usdc, p.realized_pnl_micro)
    });

    if !condition_met {
        // BRANCH 1: Event resolved AGAINST trigger condition -> VOID at exact `$0.00` PnL & `0` drift!
        let total_void_q = q
            .checked_add(escrowed_rpnl)
            .ok_or(MeridianError::MathOverflow)?;
        if let Some(p) = trader.perp_positions.get_mut(p_idx) {
            p.base_lots = 0;
            p.quote_entry_micro_usdc = 0;
            p.realized_pnl_micro = 0;
            p.is_active = 0;
        }
        trader.active_perp_mask &= !(1u8 << p_idx);
        trader.set_contingent_perp_slot(p_idx, false);
        if b > 0 {
            cond_market.open_interest_lots =
                cond_market.open_interest_lots.saturating_sub(b as u64);
        }
        if b != 0 || total_void_q != 0 {
            cond_market.add_contingent_void_quote_micro(total_void_q);
            cond_market.add_contingent_void_base_lots(b);
        }
        trader.sync_active_masks();
        return Ok((false, b));
    }

    // BRANCH 2: Event resolved FOR trigger condition -> ATOMICALLY ACTIVATE into `target_perp_market`!
    if b == 0 {
        let release_pnl = q
            .checked_add(escrowed_rpnl)
            .ok_or(MeridianError::MathOverflow)?;
        if let Some(p) = trader.perp_positions.get_mut(p_idx) {
            p.quote_entry_micro_usdc = 0;
            p.realized_pnl_micro = 0;
            p.is_active = 0;
        }
        trader.active_perp_mask &= !(1u8 << p_idx);
        trader.set_contingent_perp_slot(p_idx, false);
        if release_pnl != 0 {
            trader.usdc_balance_micro = trader
                .usdc_balance_micro
                .checked_add(release_pnl)
                .ok_or(MeridianError::MathOverflow)?;
        }
        trader.sync_active_masks();
        return Ok((true, 0));
    }

    let target_perp = target_perp_opt.ok_or(MeridianError::MissingMarketState)?;
    if target_perp.is_micro_slab() && trader.has_active_collateral_ext() {
        return Err(MeridianError::UnauthorizedCaller);
    }

    // `[P1-3]`: Do NOT block `0x44` migration when `target_perp` is at its OI cap!
    // Contingent Perp longs & shorts were already matched and OI-capped on `cond_market` prior to
    // event resolution; rejecting longs while allowing shorts traps longs paying perpetual funding.
    let existing_b0 = trader
        .perp_positions
        .iter()
        .find(|p| p.is_active != 0 && p.market_id == target_perp.market_id)
        .map_or(0, |p| p.base_lots);
    let cand_b1 = existing_b0
        .checked_add(b)
        .ok_or(MeridianError::MathOverflow)?;
    let longs_before = existing_b0.max(0) as u64;
    let longs_after = cand_b1.max(0) as u64;
    let next_target_oi = if longs_after >= longs_before {
        target_perp
            .open_interest_lots
            .saturating_add(longs_after - longs_before)
    } else {
        target_perp
            .open_interest_lots
            .saturating_sub(longs_before - longs_after)
    };
    let target_mark_u64 = (target_perp.mark_price_q64.to_i128() >> 64).max(1) as u64;

    // Clear the contingent perp slot now that all preconditions passed and release escrowed realized PnL
    trader.perp_positions[p_idx].base_lots = 0;
    trader.perp_positions[p_idx].quote_entry_micro_usdc = 0;
    trader.perp_positions[p_idx].realized_pnl_micro = 0;
    trader.perp_positions[p_idx].is_active = 0;
    trader.active_perp_mask &= !(1u8 << p_idx);
    trader.set_contingent_perp_slot(p_idx, false);
    if b > 0 {
        cond_market.open_interest_lots = cond_market.open_interest_lots.saturating_sub(b as u64);
    }
    if escrowed_rpnl != 0 {
        trader.usdc_balance_micro = trader
            .usdc_balance_micro
            .checked_add(escrowed_rpnl)
            .ok_or(MeridianError::MathOverflow)?;
    }

    let t_idx = trader.find_or_alloc_perp_slot(target_perp.market_id, target_perp.risk_group_id)?;
    settle_perp_funding_lazy(target_perp, trader, t_idx);

    // `[G3-P0-6]`: Settle exact elapsed funding on migrated `b` lots between first `0x44` activation
    // (`cond_market.cum_funding_long/short_q64`) and now (`target_perp.cum_funding_long/short_q64`)!
    let (cum_now_b, cum_at_act_b) = if b > 0 {
        (
            target_perp.cum_funding_long_q64.to_i128(),
            cond_market.cum_funding_long_q64.to_i128(),
        )
    } else {
        (
            target_perp.cum_funding_short_q64.to_i128(),
            cond_market.cum_funding_short_q64.to_i128(),
        )
    };
    let elapsed_funding_micro =
        compute_perp_funding_owed_micro(b, cum_now_b.saturating_sub(cum_at_act_b));
    if elapsed_funding_micro != 0 {
        trader.usdc_balance_micro = trader
            .usdc_balance_micro
            .checked_sub(elapsed_funding_micro)
            .ok_or(MeridianError::MathOverflow)?;
        target_perp.add_net_funding_escrow_micro(elapsed_funding_micro);
    }

    let b0 = trader.perp_positions[t_idx].base_lots;
    let q0 = trader.perp_positions[t_idx].quote_entry_micro_usdc;
    let b1 = b0.checked_add(b).ok_or(MeridianError::MathOverflow)?;

    let (q1, realized_pnl) = if b0 == 0 || (b0 > 0) == (b > 0) {
        (q0.checked_add(q).ok_or(MeridianError::MathOverflow)?, 0i64)
    } else {
        // Opposite sign: exact proportional cost-basis netting with `0` micro-USDC drift!
        let abs_b0 = b0.unsigned_abs() as i128;
        let abs_b = b.unsigned_abs() as i128;
        let close = abs_b0.min(abs_b);
        let closed_q0 = crate::mul_div_i128_trunc(q0 as i128, close, abs_b0) as i64;
        let closed_q = crate::mul_div_i128_trunc(q as i128, close, abs_b) as i64;
        let pnl = closed_q0
            .checked_add(closed_q)
            .ok_or(MeridianError::MathOverflow)?;
        let rem_q = q0
            .checked_sub(closed_q0)
            .and_then(|v| v.checked_add(q.checked_sub(closed_q)?))
            .ok_or(MeridianError::MathOverflow)?;
        (rem_q, pnl)
    };

    target_perp.open_interest_lots = next_target_oi;

    let target_was_armed = trader.is_perp_slot_anomaly_profit(t_idx);
    let target_prev_rpnl = trader.perp_positions[t_idx].realized_pnl_micro;

    trader.usdc_balance_micro = trader
        .usdc_balance_micro
        .checked_add(realized_pnl)
        .ok_or(MeridianError::MathOverflow)?;
    let slot = &mut trader.perp_positions[t_idx];
    slot.base_lots = b1;
    slot.quote_entry_micro_usdc = if b1 == 0 { 0 } else { q1 };
    slot.realized_pnl_micro = slot.realized_pnl_micro.saturating_add(realized_pnl);
    slot.cached_mark_price_q64 = target_perp.mark_price_q64;
    slot.entry_mark_q64 = if b1 == 0 {
        AlignedI128::from_i128(0)
    } else {
        target_perp.mark_price_q64
    };
    slot.last_cum_funding_q64 = if b1 >= 0 {
        target_perp.cum_funding_long_q64
    } else {
        target_perp.cum_funding_short_q64
    };
    if b1 == 0 && slot.locked_bid_lots == 0 && slot.locked_ask_lots == 0 {
        slot.is_active = 0;
        slot.oi_mult_init_bps = 10_000;
        slot.oi_mult_maint_bps = 10_000;
        trader.active_perp_mask &= !(1u8 << t_idx);
    } else {
        slot.is_active = 1;
        trader.active_perp_mask |= 1u8 << t_idx;
        recompute_perp_slot_convex_multipliers(
            slot,
            target_perp.d_eff_micro_usdc,
            target_mark_u64,
            target_perp.open_interest_lots,
        );
    }

    // `[G3.8c-P0-2]`: Arm `PERP_SLOT_ANOMALY_PROFIT_BIT` on `target_perp` if `0x44` netted
    // positive realized PnL during an active 600s anomaly cooldown!
    crate::hybrid_router::track_anomaly_realized_pnl(
        target_perp,
        trader,
        t_idx,
        target_was_armed,
        target_prev_rpnl,
        realized_pnl,
        now_ts_s,
    );

    trader.sync_active_masks();
    Ok((true, b))
}

// ============================================================================
// EXACT COMPLETE-SET SIMPLEX-pm-AMM REBALANCE (`0x45` — INVENTION #2)
// ============================================================================

/// Execution summary returned by [`convert_neg_risk_simplex`] (`0x45`).
#[repr(C)]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct SimplexConvertSummary {
    pub is_mint_and_sell: bool,
    pub q_lots: u64,
    pub surplus_micro_usdc: u64,
    pub keeper_tip_micro_usdc: u64,
    pub protocol_cut_micro_usdc: u64,
    pub lp_total_micro_usdc: u64,
    pub n_iters: u8,
}

/// Opcode `0x45`: `ConvertNegRiskSimplex` — Permissionless atomic $N$-outcome (`2..=8`)
/// Complete-Set `Simplex-pm-AMM` arbitrageur & surplus distributor (`Invention #2`, `#74` + `#81`).
///
/// Guarantees:
/// - Exact `0` micro-USDC drift across `keeper_margin`, Anchor `Q_net` (`_reserved[40]`),
///   `vault_minted_pairs_lots`, protocol fees (`_reserved[16]`), and LP accumulators (`_reserved[17]`).
/// - Strict post-`0x45` `update_market_amm_cached_score` re-anchoring BEFORE `credit_amm_lp_fee_usdc`
///   (`[P0-SIM-1]`), flash-window observation, and mutual exclusion with `OR-pm-AMM` (`[P0-SIM-3]`).
#[inline(never)]
pub fn convert_neg_risk_simplex(
    global: &GlobalConfig,
    now_ts_s: i64,
    markets: &mut [&mut MarketState],
    keeper_margin: &mut MarginAccount,
    args: &ConvertNegRiskSimplexArgs,
) -> MeridianResult<SimplexConvertSummary> {
    convert_neg_risk_simplex_with_extra(global, now_ts_s, markets, &[], keeper_margin, args)
}

#[inline(never)]
fn distribute_simplex_surplus(
    markets: &mut [&mut MarketState],
    keeper_margin: &mut MarginAccount,
    next_keeper_usdc: i64,
    protocol_cut: u64,
    lp_total: u64,
    weights: &[u128; 8],
    sum_w: u128,
) {
    keeper_margin.usdc_balance_micro = next_keeper_usdc;
    let Some((anchor, tail)) = markets.split_first_mut() else {
        return;
    };
    anchor.add_protocol_fee_micro_usdc(protocol_cut);
    let mut lp_assigned: u64 = 0;
    for (m, &w) in tail.iter_mut().zip(weights.iter().skip(1)) {
        let lp_i = if lp_total > 0 && sum_w > 0 {
            crate::mul_div_u128_floor(lp_total as u128, w, sum_w) as u64
        } else {
            0
        };
        lp_assigned = lp_assigned.saturating_add(lp_i);
        credit_amm_lp_fee_usdc(m, lp_i);
    }
    let lp_0 = lp_total.saturating_sub(lp_assigned);
    credit_amm_lp_fee_usdc(anchor, lp_0);
}

/// Complete-Set `Simplex-pm-AMM` arbitrageur & surplus distributor (`0x45`) with optional trailing
/// read-only `extra_markets` (`[G5-P1-5]`) so graduated micro-slab holders can prove graduation.
#[inline(never)]
pub fn convert_neg_risk_simplex_with_extra(
    _global: &GlobalConfig,
    now_ts_s: i64,
    markets: &mut [&mut MarketState],
    extra_markets: &[&MarketState],
    keeper_margin: &mut MarginAccount,
    args: &ConvertNegRiskSimplexArgs,
) -> MeridianResult<SimplexConvertSummary> {
    let n = args.n_outcomes as usize;
    if !(2..=8).contains(&n) || markets.len() != n || args.simplex_group_id == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    // Gate 5 `#7` (`H-P1-2`, `G5-P1-5`): Reject `0x45` for pre-graduation micro-bound accounts,
    // while allowing graduated micro-slab holders when trailing `extra_markets` prove graduation!
    if keeper_margin
        .bound_pre_grad_micro_market_id(extra_markets)
        .is_some()
    {
        return Err(MeridianError::UnauthorizedCaller);
    }

    let markets = markets
        .get_mut(..n)
        .ok_or(MeridianError::InvalidLeverageParameters)?;
    let (anchor_id, anchor_is_micro_pre_grad, q_net_cur) = {
        let anchor = markets
            .first()
            .ok_or(MeridianError::InvalidLeverageParameters)?;
        if anchor.simplex_outcome_idx() != 0
            || (anchor.simplex_flags() & (SIMPLEX_FLAG_WINNER_LOCKED | SIMPLEX_FLAG_EMERGENCY_VOID))
                != 0
            || anchor.simplex_resolved_no_mask() != 0
        {
            return Err(MeridianError::MarketNotActive);
        }
        // `[RT-P0-6]` V6.2: Block `0x45` on half-initialized permissionless Simplex clusters!
        let full_mask = ((1u16 << n) - 1) as u8;
        if (anchor.is_micro_slab() || anchor.simplex_init_mask() != 0)
            && anchor.simplex_init_mask() != full_mask
        {
            return Err(MeridianError::MarketNotActive);
        }
        (
            anchor.market_id,
            anchor.is_micro_slab_pre_grad(),
            anchor.simplex_net_complete_sets_lots(),
        )
    };

    let mut x0 = [0i128; 8];
    let mut y0 = [0i128; 8];
    let mut l0 = [0i128; 8];
    let mut v_minted = [0u64; 8];
    let mut pre_mark_bps = [0u32; 8];

    for (i, m_ref) in markets.iter_mut().enumerate() {
        let m = &mut **m_ref;
        if m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
            || m.simplex_group_id() != args.simplex_group_id
            || m.simplex_n_outcomes() != args.n_outcomes
            || (m.simplex_outcome_idx() as usize) != i
            || m.simplex_anchor_market_id() != anchor_id
            || m.market_id != anchor_id.wrapping_add(i as u16)
            || m.is_micro_slab_pre_grad() != anchor_is_micro_pre_grad
            || m.or_pm_amm_enabled()
            || m.or_z_offset_q64() != 0
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        // `[RT-P0-8]` `FIRST_ORACLE_SYNCED`: Block `0x45` until every permissionless Pyth leg has synced!
        if m.is_micro_pyth_unsynced() {
            return Err(MeridianError::OracleStaleOrInvalid);
        }
        // `[P0-SIM-2]`: Reject non-active, DCR Fast-Track pending / frozen, or expired legs
        if m.market_status != MARKET_STATUS_ACTIVE
            || m.dcr_state != DCR_STATE_UNRESOLVED
            || (m.expiry_ts_s > 0 && now_ts_s >= m.expiry_ts_s)
        {
            return Err(MeridianError::MarketNotActive);
        }
        if m.amm_l_eff_q64.to_i128() > 0 && m.expiry_ts_s > 0 {
            sync_market_amm_decay(m, now_ts_s);
        }
        let x = m.amm_yes_reserve_q64.to_i128();
        let y = m.amm_no_reserve_q64.to_i128();
        let l = m.amm_l_eff_q64.to_i128();
        if x < ONE_Q64 || y < ONE_Q64 || l < ONE_Q64 {
            return Err(MeridianError::AmmSolvencyInvariant);
        }
        if let (Some(xs), Some(ys), Some(ls), Some(vm), Some(pm)) = (
            x0.get_mut(i),
            y0.get_mut(i),
            l0.get_mut(i),
            v_minted.get_mut(i),
            pre_mark_bps.get_mut(i),
        ) {
            *xs = x;
            *ys = y;
            *ls = l;
            *vm = m.vault_minted_pairs_lots;
            *pm = ((m.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
        }
    }

    let sol = solve_simplex_rebalance_q64(n, &x0, &y0, &l0, &v_minted, q_net_cur, args.max_q_lots)
        .ok_or(MeridianError::AmmSolvencyInvariant)?;

    let surplus_micro = sol
        .surplus_lots
        .checked_mul(1_000_000)
        .ok_or(MeridianError::MathOverflow)?;
    if surplus_micro < args.min_surplus_micro_usdc {
        return Err(MeridianError::AmmSolvencyInvariant);
    }

    let keeper_tip = crate::mul_div_u128_floor(surplus_micro as u128, 500, 10_000) as u64; // 5%
    let protocol_cut = crate::mul_div_u128_floor(surplus_micro as u128, 1_500, 10_000) as u64; // 15%
    let lp_total = surplus_micro - keeper_tip - protocol_cut; // 80%
    let keeper_tip_i64 = i64::try_from(keeper_tip).map_err(|_| MeridianError::MathOverflow)?;
    let next_keeper_usdc = keeper_margin
        .usdc_balance_micro
        .checked_add(keeper_tip_i64)
        .ok_or(MeridianError::MathOverflow)?;

    let next_q_net = if sol.is_mint_and_sell {
        q_net_cur
            .checked_add(sol.q_lots as i64)
            .ok_or(MeridianError::MathOverflow)?
    } else {
        q_net_cur
            .checked_sub(sol.q_lots as i64)
            .ok_or(MeridianError::MathOverflow)?
    };

    // `[P0-SIM-1]`: Exact commit order on every leg `0..n`
    let mut sum_w: u128 = 0;
    let mut weights = [1u128; 8];
    for (i, m_ref) in markets.iter_mut().enumerate() {
        let m = &mut **m_ref;
        if let (Some(&x1), Some(&y1), Some(&ml), Some(&pm), Some(wt)) = (
            sol.x1_q64.get(i),
            sol.y1_q64.get(i),
            sol.m_lots.get(i),
            pre_mark_bps.get(i),
            weights.get_mut(i),
        ) {
            m.amm_yes_reserve_q64 = AlignedI128::from_i128(x1);
            m.amm_no_reserve_q64 = AlignedI128::from_i128(y1);
            if sol.is_mint_and_sell {
                m.vault_minted_pairs_lots = m.vault_minted_pairs_lots.saturating_sub(ml);
                m.open_interest_lots = m.open_interest_lots.saturating_sub(ml);
            } else {
                m.vault_minted_pairs_lots = m.vault_minted_pairs_lots.saturating_add(ml);
                m.open_interest_lots = m.open_interest_lots.saturating_add(ml);
            }
            if i == 0 {
                m.set_simplex_net_complete_sets_lots(next_q_net);
            }
            // Mandatory re-anchor BEFORE `credit_amm_lp_fee_usdc`!
            update_market_amm_cached_score(m);
            let post_mark_bps =
                ((m.mark_price_q64.to_i128() * 10_000) >> 64).clamp(1, 9_999) as u32;
            m.observe_pmamm_flash_window(now_ts_s, pm, post_mark_bps);
            let w = ((m.amm_l_eff_q64.to_i128() >> 64).max(1)) as u128;
            *wt = w;
            sum_w = sum_w.saturating_add(w);
        }
    }

    // Zero-dust surplus distribution (`keeper_tip + protocol_cut + sum(lp_i) == surplus_micro` exact!)
    distribute_simplex_surplus(
        markets,
        keeper_margin,
        next_keeper_usdc,
        protocol_cut,
        lp_total,
        &weights,
        sum_w,
    );

    Ok(SimplexConvertSummary {
        is_mint_and_sell: sol.is_mint_and_sell,
        q_lots: sol.q_lots,
        surplus_micro_usdc: surplus_micro,
        keeper_tip_micro_usdc: keeper_tip,
        protocol_cut_micro_usdc: protocol_cut,
        lp_total_micro_usdc: lp_total,
        n_iters: sol.n_iters,
    })
}

// ============================================================================
// GATE 5 INVENTION #7 — OPCODE `0x47` (`ManageMicroSlab`, Actions 0..=6)
// ============================================================================

/// Opcode `0x47`: `ManageMicroSlab` (`16 B` `{action: u8, _pad: [u8; 7], amount_micro_usdc: u64}`).
///
/// Implements all 7 isolated micro-slab lifecycle actions at exact `0` micro-USDC drift:
/// - `0` (`GRADUATE`, permissionless): 73 hourly checkpoints + `$2,500` net retained fees + `U == 0`
///   + fresh Lazer `<= 300s` + anomaly == 0 + ACTIVE.
/// - `1` (`CLAIM_CREATOR_FEES`, creator-only): moves `slab[7]` -> `creator_margin.usdc_balance_micro`.
/// - `2` (`RECLAIM_BOND`, creator-only): post-grad (`>= 7d` since graduation) OR pre-grad (`OI==0 && active_orders==0`,
///   entering permanent `WIND_DOWN`).
/// - `3` (`CHECKPOINT`, permissionless): hourly depth/health checkpoint (`dt in [3600, 7200]`, `min_depth_kusd >= 50`).
/// - `4` (`SETTLE_ISOLATED_PNL`): `min(E, P)` live; pro-rata `floor(E * P / (P + U))` in `WIND_DOWN && OI == 0`.
/// - `5` (`ISO_DELEVERAGE`, permissionless): closes `min(|b_u|, |b_v|)` at mark (no fee, zero-sum) when
///   `underwater` has `health_maint < 10_000` (escrow excluded) or market is in `WIND_DOWN`, against an
///   opposite-side `victim` with `uPnL_at_mark > 0` (or `>= 0` in `WIND_DOWN`).
/// - `6` (`TOPUP_BOND`, creator-only): debits `creator_margin.usdc` and credits `slab[6]` bond.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn manage_micro_slab(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    signer_pubkey: &[u8; 32],
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    extra_markets: &[&MarketState],
    args: &ManageMicroSlabArgs,
) -> MeridianResult<u64> {
    manage_micro_slab_v6(
        now_ts_s,
        global,
        market,
        slab,
        signer_pubkey,
        opt_primary_margin,
        opt_victim_margin,
        extra_markets,
        None,
        None,
        args,
    )
}

/// Opcode `0x47`: Full V6.2 `ManageMicroSlab` (Actions `0..=8`), adding:
/// - Post-resolution & empty-abort bond reclaim on Outcome markets (Types 2/3/6) (`RT-P0-11`).
/// - 24h lock + atomic `release_funding_child` on Type 5 Funding Swaps (`RT-P0-7`).
/// - Action `7` (`MICRO_ACTION_EMERGENCY_VOID`): permissionless dead-feed / abandoned-DCR escape hatch (`RT-P0-9`, `#219 P0-B`).
/// - Action `8` (`MICRO_ACTION_RELEASE_FUNDING_CHILD`): permissionless source-slab slot release post-wind-down (`RT-P0-7`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn manage_micro_slab_v6(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    signer_pubkey: &[u8; 32],
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    extra_markets: &[&MarketState],
    opt_anchor_market: Option<&MarketState>,
    opt_source_slab: Option<&mut OrderbookSlab>,
    args: &ManageMicroSlabArgs,
) -> MeridianResult<u64> {
    manage_micro_slab_inner(
        now_ts_s,
        global,
        market,
        slab,
        signer_pubkey,
        opt_primary_margin,
        opt_victim_margin,
        extra_markets,
        None,
        opt_anchor_market,
        opt_source_slab,
        args,
    )
}

/// Opcode `0x47`: V7 `ManageMicroSlab` with writable `opt_anchor_market_mut` (`[P1-9]`), allowing
/// unresolved Simplex child legs to trigger `SIMPLEX_FLAG_EMERGENCY_VOID` on Anchor when Anchor
/// already resolved `NO` (`(resolved_no_mask & 1) != 0 && WINNER_LOCKED == 0`) after the grace window!
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn manage_micro_slab_v7(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    signer_pubkey: &[u8; 32],
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    extra_markets: &[&MarketState],
    opt_anchor_market_mut: Option<&mut MarketState>,
    opt_anchor_market_ref: Option<&MarketState>,
    opt_source_slab: Option<&mut OrderbookSlab>,
    args: &ManageMicroSlabArgs,
) -> MeridianResult<u64> {
    manage_micro_slab_inner(
        now_ts_s,
        global,
        market,
        slab,
        signer_pubkey,
        opt_primary_margin,
        opt_victim_margin,
        extra_markets,
        opt_anchor_market_mut,
        opt_anchor_market_ref,
        opt_source_slab,
        args,
    )
}

/// Effective maker rebate in bps (`0` for all pre-graduation isolated micro-slab markets so
/// wash-traders cannot farm fee rebates while accumulating graduation fees; Blueprint §3.2 #3).
#[inline(never)]
pub const fn effective_market_maker_rebate_bps(market: &MarketState) -> u64 {
    if market.is_micro_slab_pre_grad() {
        return 0;
    }
    if market.base_maker_rebate_bps < 0 {
        (market.base_maker_rebate_bps as i64).unsigned_abs()
    } else {
        0
    }
}

#[inline(never)]
fn micro_action_graduate(
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    extra_markets: &[&MarketState],
    flags: u8,
    u_unb: u64,
    n_eff_e2: u32,
) -> MeridianResult<u64> {
    if market.instrument_kind != INSTRUMENT_LINEAR_PERP {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if (flags & MICRO_FLAG_ISOLATED) == 0
        || (flags
            & (MICRO_FLAG_GRADUATED
                | MICRO_FLAG_BOND_SLASHED
                | MICRO_FLAG_WIND_DOWN
                | MICRO_FLAG_BOND_RECLAIMED))
            != 0
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if u_unb != 0 || market.market_status != MARKET_STATUS_ACTIVE {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    crate::stage2_clearing::evaluate_hardened_4gate_graduation(
        slab.header.micro_grad_ckpt_count() as u32,
        slab.header.micro_cum_real_fees_micro(),
        market.d_eff_micro_usdc,
        n_eff_e2,
        market.anomaly_cooldown_remaining_s(now_ts_s) as i64,
    )?;
    if market.is_prob_weighted_equation() {
        let ev_id = market.equation_linked_event_mkt_id();
        let Some(ev) = find_live_outcome_market(ev_id, extra_markets) else {
            return Err(MeridianError::MissingMarketState);
        };
        if ev.is_micro_slab() {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    }
    let last_lazer_s = (market.last_lazer_ts_us / 1_000_000) as i64;
    if market.last_lazer_ts_us == 0 || now_ts_s.saturating_sub(last_lazer_s) > 300 {
        return Err(MeridianError::OracleStaleOrInvalid);
    }
    set_micro_mode(market, &mut slab.header, flags | MICRO_FLAG_GRADUATED);
    slab.header
        .set_micro_grad_last_ckpt_ts_s(now_ts_s.clamp(0, u32::MAX as i64) as u32);
    Ok(1)
}

#[inline(never)]
fn micro_action_reclaim_bond(
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    creator: &mut MarginAccount,
    opt_source_slab: Option<&mut OrderbookSlab>,
    flags: u8,
) -> MeridianResult<u64> {
    let bond = slab.header.micro_bond_micro_usdc();
    if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
        if bond == 0 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let (is_resolved_reclaim, is_empty_abort) = if market.is_simplex_market() {
            if market.simplex_outcome_idx() != 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let n_out = market.simplex_n_outcomes();
            let full_mask = ((1u16 << n_out) - 1) as u8;
            let all_legs_resolved = (market.simplex_flags() & SIMPLEX_FLAG_WINNER_LOCKED) != 0
                && (market.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) == 0
                && (market.simplex_resolved_no_mask() | (1u8 << market.simplex_winner_idx()))
                    == full_mask;
            let empty_abort = market.market_status == MARKET_STATUS_ACTIVE
                && market.dcr_state == DCR_STATE_UNRESOLVED
                && market.simplex_init_mask() == 0x01
                && market.open_interest_lots == 0
                && market.vault_minted_pairs_lots == 0
                && market.amm_total_lp_shares == 0
                && market.simplex_net_complete_sets_lots() == 0
                && slab.header.active_order_count == 0;
            (all_legs_resolved, empty_abort)
        } else {
            check_standard_binary_reclaimable(market, slab.header.active_order_count)
        };
        if !is_resolved_reclaim && !is_empty_abort {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        return finish_micro_bond_reclaim(
            market,
            &mut slab.header,
            creator,
            bond,
            flags,
            is_empty_abort,
        );
    }

    let graduated = market.is_micro_slab_graduated();
    if graduated {
        let grad_ts = slab.header.micro_grad_last_ckpt_ts_s() as i64;
        if now_ts_s < grad_ts.saturating_add(MICRO_GRAD_BOND_LOCK_S) {
            return Err(MeridianError::InvalidLeverageParameters);
        }
    } else {
        if market.open_interest_lots != 0 || slab.header.active_order_count != 0 {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        if market.is_funding_rate_ema_equation() {
            let created_ts = slab.header.micro_created_ts_s();
            if now_ts_s < created_ts.saturating_add(MICRO_FUNDING_VOLUNTARY_LOCK_S) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let Some(src_slab) = opt_source_slab else {
                return Err(MeridianError::InvalidDiscriminator);
            };
            if src_slab.header.market_id != market.funding_source_market_id() {
                return Err(MeridianError::InvalidDiscriminator);
            }
            src_slab.header.release_funding_child(market.market_id);
        }
    }
    finish_micro_bond_reclaim(market, &mut slab.header, creator, bond, flags, !graduated)
}

#[inline(never)]
fn micro_action_checkpoint(
    now_ts_s: i64,
    market: &MarketState,
    slab: &mut OrderbookSlab,
    u_unb: u64,
) -> MeridianResult<u64> {
    if market.instrument_kind != INSTRUMENT_LINEAR_PERP || !market.is_micro_slab_pre_grad() {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let last_ts = slab.header.micro_grad_last_ckpt_ts_s() as i64;
    let dt = now_ts_s.saturating_sub(last_ts);
    if dt < MICRO_GRAD_CKPT_MIN_DT_S {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let min_k = slab.header.micro_grad_min_depth_kusd();
    let depth_fresh = now_ts_s.saturating_sub(market.d_eff_last_ts_s) <= 300;
    let observed_depth_ok = min_k != u16::MAX && min_k >= MICRO_GRAD_MIN_DEPTH_KUSD && depth_fresh;
    let healthy = observed_depth_ok
        && dt <= MICRO_GRAD_CKPT_MAX_DT_S
        && market.anomaly_cooldown_remaining_s(now_ts_s) == 0
        && !market.is_micro_slab_wind_down()
        && u_unb == 0
        && market.market_status == MARKET_STATUS_ACTIVE;
    let next_count = if healthy {
        slab.header.micro_grad_ckpt_count().saturating_add(1)
    } else {
        0
    };
    slab.header.set_micro_grad_ckpt_count(next_count);
    slab.header
        .set_micro_grad_last_ckpt_ts_s(now_ts_s.clamp(0, u32::MAX as i64) as u32);
    slab.header.set_micro_grad_min_depth_kusd(u16::MAX);
    slab.header.set_micro_grad_ckpt_fee_cents(0);
    Ok(next_count as u64)
}

#[inline(never)]
fn micro_action_settle_isolated_pnl(
    market: &MarketState,
    slab: &mut OrderbookSlab,
    trader: &mut MarginAccount,
    signer_pubkey: &[u8; 32],
    amount_micro_usdc: u64,
) -> MeridianResult<u64> {
    if market.instrument_kind != INSTRUMENT_LINEAR_PERP {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let is_wind_down = market.is_micro_slab_wind_down();
    if !is_wind_down
        && &trader.owner != signer_pubkey
        && (trader.delegate == [0u8; 32] || &trader.delegate != signer_pubkey)
    {
        return Err(MeridianError::UnauthorizedCaller);
    }
    let Some(p_idx) = trader.perp_positions.iter().position(|p| {
        p.is_active != 0 && p.market_id == market.market_id && p.realized_pnl_micro > 0
    }) else {
        return Err(MeridianError::InsufficientVaultLiquidity);
    };
    let esc = trader
        .perp_positions
        .get(p_idx)
        .map_or(0, |p| p.realized_pnl_micro.max(0) as u64);
    let p_pool = slab.header.micro_iso_pool_micro();
    let u_unb = slab.header.micro_iso_unbacked_micro();

    let pay = if !is_wind_down {
        let max_pay = esc.min(p_pool);
        let amt = if amount_micro_usdc == 0 {
            max_pay
        } else {
            amount_micro_usdc.min(max_pay)
        };
        if amt == 0 {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        let amt_i64 = i64::try_from(amt).map_err(|_| MeridianError::MathOverflow)?;
        if let Some(p) = trader.perp_positions.get_mut(p_idx) {
            p.realized_pnl_micro -= amt_i64;
        }
        trader.usdc_balance_micro = trader
            .usdc_balance_micro
            .checked_add(amt_i64)
            .ok_or(MeridianError::MathOverflow)?;
        slab.header.set_micro_iso_pool_micro(p_pool - amt);
        amt
    } else {
        if market.open_interest_lots != 0 {
            return Err(MeridianError::MarketNotResolved);
        }
        let denom = (p_pool as u128).saturating_add(u_unb as u128);
        let amt = if denom == 0 {
            0u64
        } else {
            let q = crate::mul_div_u128_floor(esc as u128, p_pool as u128, denom);
            q.min(p_pool as u128).min(esc as u128) as u64
        };
        let hc = esc - amt;
        let amt_i64 = i64::try_from(amt).map_err(|_| MeridianError::MathOverflow)?;
        if let Some(p) = trader.perp_positions.get_mut(p_idx) {
            p.realized_pnl_micro = 0;
        }
        trader.usdc_balance_micro = trader
            .usdc_balance_micro
            .checked_add(amt_i64)
            .ok_or(MeridianError::MathOverflow)?;
        slab.header.set_micro_iso_pool_micro(p_pool - amt);
        slab.header
            .set_micro_iso_unbacked_micro(u_unb.saturating_sub(hc));
        amt
    };
    trader.sync_active_masks();
    Ok(pay)
}

struct IsoDelevCtx<'a> {
    now_ts_s: i64,
    extra_markets: &'a [&'a MarketState],
    amount_micro_usdc: u64,
}

#[inline(never)]
fn micro_action_iso_deleverage(
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    underwater: &mut MarginAccount,
    victim: &mut MarginAccount,
    ctx: &IsoDelevCtx<'_>,
) -> MeridianResult<u64> {
    let now_ts_s = ctx.now_ts_s;
    let extra_markets = ctx.extra_markets;
    let amount_micro_usdc = ctx.amount_micro_usdc;
    if market.instrument_kind != INSTRUMENT_LINEAR_PERP {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    require_prob_weighted_event_present(market, extra_markets)?;
    if underwater.margin_key_prefix() == victim.margin_key_prefix() {
        return Err(MeridianError::DuplicateAccountAlias);
    }
    let Some(u_idx) = underwater
        .perp_positions
        .iter()
        .position(|p| p.is_active != 0 && p.market_id == market.market_id && p.base_lots != 0)
    else {
        return Err(MeridianError::InvalidLeverageParameters);
    };
    let Some(v_idx) = victim
        .perp_positions
        .iter()
        .position(|p| p.is_active != 0 && p.market_id == market.market_id && p.base_lots != 0)
    else {
        return Err(MeridianError::InvalidLeverageParameters);
    };

    let mut m_buf = [&*market; 17];
    let all_mkts = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
    verify_complete_active_markets(underwater, all_mkts)?;

    let g_spot = global
        .group_spot_price_q64
        .get((market.risk_group_id as usize).min(2))
        .map_or(1, |q| (q.to_i128() >> 64).max(1) as i64);
    let mark_micro =
        resolve_perp_mark_micro(market.market_id, market.mark_price_q64, g_spot, all_mkts).max(1)
            as u64;
    let mark_q64 = AlignedI128::from_i128((mark_micro as i128) << 64);

    settle_perp_funding_lazy_micro(
        global,
        market,
        &mut slab.header,
        underwater,
        u_idx,
        now_ts_s,
    )?;
    settle_perp_funding_lazy_micro(global, market, &mut slab.header, victim, v_idx, now_ts_s)?;

    let is_wind_down = market.is_micro_slab_wind_down();
    if !is_wind_down {
        let (h_maint, _, _, _) =
            eval_span_with_extra_markets(global, underwater, market, extra_markets, now_ts_s, true);
        if h_maint >= 10_000 {
            return Err(MeridianError::AccountHealthy);
        }
    }

    let b_u = underwater
        .perp_positions
        .get(u_idx)
        .map_or(0, |p| p.base_lots);
    let (b_v, q_v) = victim
        .perp_positions
        .get(v_idx)
        .map_or((0, 0), |p| (p.base_lots, p.quote_entry_micro_usdc));
    if b_u == 0 || b_v == 0 || b_u.signum() == b_v.signum() {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let victim_upnl = (b_v as i128) * (mark_micro as i128) + (q_v as i128);
    if !is_wind_down && victim_upnl <= 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }

    let max_close = b_u.unsigned_abs().min(b_v.unsigned_abs());
    let close_lots = if amount_micro_usdc == 0 {
        max_close
    } else {
        max_close.min(amount_micro_usdc)
    };
    if close_lots == 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let close_i64 = i64::try_from(close_lots).map_err(|_| MeridianError::MathOverflow)?;
    let delta_u = if b_u > 0 { -close_i64 } else { close_i64 };
    let notional = close_lots
        .checked_mul(mark_micro)
        .ok_or(MeridianError::MathOverflow)?;

    apply_perp_position_delta_micro(
        global,
        market,
        &mut slab.header,
        underwater,
        u_idx,
        delta_u,
        notional,
        mark_q64,
        false,
        now_ts_s,
    )?;
    apply_perp_position_delta_micro(
        global,
        market,
        &mut slab.header,
        victim,
        v_idx,
        -delta_u,
        notional,
        mark_q64,
        false,
        now_ts_s,
    )?;
    market.open_interest_lots = market.open_interest_lots.saturating_sub(close_lots);
    if let Some(pu) = underwater.perp_positions.get_mut(u_idx) {
        recompute_perp_slot_convex_multipliers(
            pu,
            market.d_eff_micro_usdc,
            mark_micro,
            market.open_interest_lots,
        );
    }
    if let Some(pv) = victim.perp_positions.get_mut(v_idx) {
        recompute_perp_slot_convex_multipliers(
            pv,
            market.d_eff_micro_usdc,
            mark_micro,
            market.open_interest_lots,
        );
    }
    underwater.sync_active_masks();
    victim.sync_active_masks();
    Ok(close_lots)
}

#[inline(never)]
fn micro_action_topup_bond(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &MarketState,
    slab: &mut OrderbookSlab,
    creator: &mut MarginAccount,
    extra_markets: &[&MarketState],
    amount_micro_usdc: u64,
) -> MeridianResult<u64> {
    if amount_micro_usdc == 0
        || (slab.header.micro_isolation_flags() & MICRO_FLAG_BOND_RECLAIMED) != 0
        || market.is_micro_slab_wind_down()
        || market.market_status == MARKET_STATUS_RESOLVED
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let amt_i64 = i64::try_from(amount_micro_usdc).map_err(|_| MeridianError::MathOverflow)?;
    if creator.usdc_balance_micro < amt_i64 {
        return Err(MeridianError::InsufficientMargin);
    }
    let prev_usdc = creator.usdc_balance_micro;
    let next_usdc = prev_usdc
        .checked_sub(amt_i64)
        .ok_or(MeridianError::MathOverflow)?;
    if next_usdc < 0 || creator.effective_usdc_for_spot_backing(next_usdc) < 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    creator.usdc_balance_micro = next_usdc;
    if creator.active_perp_mask != 0
        || creator.active_outcome_mask != 0
        || (creator.account_flags & 0xF0) != 0
    {
        let mut m_buf = [market; 17];
        let m_chk = crate::hybrid_router::build_market_slice(market, extra_markets, &mut m_buf);
        if verify_complete_active_markets_with_anomaly(creator, m_chk, true).is_err() {
            creator.usdc_balance_micro = prev_usdc;
            return Err(MeridianError::MissingMarketState);
        }
        clear_expired_anomaly_profit_slots(creator, m_chk, now_ts_s);
        let (h_after, eq_after, _, _) = evaluate_margin_account_span_health_with_markets(
            global, creator, m_chk, now_ts_s, false,
        );
        if h_after < 10_000 || eq_after < 0 {
            creator.usdc_balance_micro = prev_usdc;
            return Err(MeridianError::InsufficientMargin);
        }
    }
    let next_bond = slab
        .header
        .micro_bond_micro_usdc()
        .checked_add(amount_micro_usdc)
        .ok_or(MeridianError::MathOverflow)?;
    slab.header.set_micro_bond_micro_usdc(next_bond);
    Ok(next_bond)
}

#[inline(never)]
fn split_alive_simplex_void_bps(full_mask: u8, no_mask: u8, leg_idx: u8) -> u16 {
    let alive_mask = full_mask & !no_mask;
    let n_alive = alive_mask.count_ones() as u16;
    if n_alive == 0 {
        return 5_000;
    }
    let mut rank: u16 = 0;
    let mut bit = 0u8;
    while bit < leg_idx {
        if (alive_mask & (1u8 << bit)) != 0 {
            rank = rank.saturating_add(1);
        }
        bit = bit.saturating_add(1);
    }
    let base = 10_000u16 / n_alive;
    let rem = 10_000u16 % n_alive;
    base + if rank < rem { 1 } else { 0 }
}

struct EmergencyVoidCtx<'a> {
    now_ts_s: i64,
    flags: u8,
    extra_markets: &'a [&'a MarketState],
    opt_anchor_mut: Option<&'a mut MarketState>,
    opt_anchor_ro: Option<&'a MarketState>,
}

#[inline(never)]
fn micro_action_emergency_void(
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    ctx: EmergencyVoidCtx<'_>,
) -> MeridianResult<u64> {
    let now_ts_s = ctx.now_ts_s;
    let flags = ctx.flags;
    let extra_markets = ctx.extra_markets;
    let opt_anchor_mut = ctx.opt_anchor_mut;
    let opt_anchor_ro = ctx.opt_anchor_ro;
    let is_simplex_child = market.is_simplex_market() && market.simplex_outcome_idx() > 0;
    check_emergency_void_grace(market, now_ts_s, is_simplex_child)?;
    validate_dcr_void_bonds(
        market,
        opt_primary_margin.as_deref(),
        opt_victim_margin.as_deref(),
    )?;

    let resolved_bps: u16 = if market.is_simplex_market() {
        let n_out = market.simplex_n_outcomes();
        let idx = market.simplex_outcome_idx();
        if !(2..=8).contains(&n_out) || idx >= n_out {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let full_mask = ((1u16 << n_out) - 1) as u8;
        if idx == 0 {
            if (market.simplex_flags() & (SIMPLEX_FLAG_WINNER_LOCKED | SIMPLEX_FLAG_EMERGENCY_VOID))
                != 0
                || market.simplex_settled_spot_micro() != 0
                || (market.simplex_resolved_no_mask() & 1u8) != 0
            {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            let complete = !market.is_micro_slab() || market.simplex_init_mask() == full_mask;
            market.set_simplex_flags(market.simplex_flags() | SIMPLEX_FLAG_EMERGENCY_VOID);
            if complete {
                split_alive_simplex_void_bps(full_mask, market.simplex_resolved_no_mask(), 0)
            } else {
                5_000
            }
        } else {
            let (anc_no_mask, anc_complete) = if let Some(anchor_mut) = opt_anchor_mut {
                if anchor_mut.market_id != market.simplex_anchor_market_id()
                    || anchor_mut.simplex_group_id() != market.simplex_group_id()
                    || anchor_mut.simplex_n_outcomes() != n_out
                    || anchor_mut.simplex_outcome_idx() != 0
                {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                if (anchor_mut.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) == 0 {
                    let anchor_resolved_no_no_winner =
                        (anchor_mut.simplex_resolved_no_mask() & 1u8) != 0
                            && (anchor_mut.simplex_flags() & SIMPLEX_FLAG_WINNER_LOCKED) == 0
                            && anchor_mut.simplex_settled_spot_micro() == 0;
                    if !anchor_resolved_no_no_winner {
                        return Err(MeridianError::UnauthorizedCaller);
                    }
                    anchor_mut.set_simplex_flags(
                        anchor_mut.simplex_flags() | SIMPLEX_FLAG_EMERGENCY_VOID,
                    );
                }
                (
                    anchor_mut.simplex_resolved_no_mask(),
                    !anchor_mut.is_micro_slab() || anchor_mut.simplex_init_mask() == full_mask,
                )
            } else {
                let anchor = opt_anchor_ro
                    .or_else(|| {
                        find_live_outcome_market(market.simplex_anchor_market_id(), extra_markets)
                    })
                    .ok_or(MeridianError::MissingMarketState)?;
                if anchor.market_id != market.simplex_anchor_market_id()
                    || anchor.simplex_group_id() != market.simplex_group_id()
                    || anchor.simplex_n_outcomes() != n_out
                    || anchor.simplex_outcome_idx() != 0
                    || (anchor.simplex_flags() & SIMPLEX_FLAG_EMERGENCY_VOID) == 0
                {
                    return Err(MeridianError::UnauthorizedCaller);
                }
                (
                    anchor.simplex_resolved_no_mask(),
                    !anchor.is_micro_slab() || anchor.simplex_init_mask() == full_mask,
                )
            };
            if anc_complete {
                split_alive_simplex_void_bps(full_mask, anc_no_mask, idx)
            } else {
                5_000
            }
        }
    } else {
        5_000
    };

    refund_dcr_void_bonds(market, opt_primary_margin, opt_victim_margin);
    if market.amm_l_eff_q64.to_i128() > 0 && market.expiry_ts_s > 0 {
        sync_market_amm_decay(market, now_ts_s.min(market.expiry_ts_s));
    }
    let opt_hdr = if market.is_micro_slab() {
        Some(&mut slab.header)
    } else {
        None
    };
    Ok(finish_emergency_void_market(
        market,
        opt_hdr,
        flags,
        resolved_bps,
    ))
}

#[inline(never)]
#[allow(clippy::too_many_arguments)]
fn manage_micro_slab_inner(
    now_ts_s: i64,
    global: &GlobalConfig,
    market: &mut MarketState,
    slab: &mut OrderbookSlab,
    signer_pubkey: &[u8; 32],
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    extra_markets: &[&MarketState],
    opt_anchor_market_mut: Option<&mut MarketState>,
    opt_anchor_market: Option<&MarketState>,
    opt_source_slab: Option<&mut OrderbookSlab>,
    args: &ManageMicroSlabArgs,
) -> MeridianResult<u64> {
    if !market.is_micro_slab() && args.action != MICRO_ACTION_EMERGENCY_VOID {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if slab.header.market_id != market.market_id {
        return Err(MeridianError::InvalidDiscriminator);
    }
    let flags = slab.header.micro_isolation_flags();
    let u_unb = slab.header.micro_iso_unbacked_micro();

    match args.action {
        MICRO_ACTION_GRADUATE => micro_action_graduate(
            now_ts_s,
            market,
            slab,
            extra_markets,
            flags,
            u_unb,
            args.grad_n_eff_e2(),
        ),
        MICRO_ACTION_CLAIM_CREATOR_FEES => {
            let creator =
                verify_micro_creator_account(&slab.header, opt_primary_margin, signer_pubkey)?;
            if u_unb != 0 {
                return Err(MeridianError::InsufficientVaultLiquidity);
            }
            let funding_dust = market.net_funding_escrow_micro().max(0) as u64;
            let slashed_flat_perp = (flags & MICRO_FLAG_BOND_SLASHED) != 0
                && market.open_interest_lots == 0
                && slab.header.active_order_count == 0
                && slab.header.micro_iso_pool_micro() <= funding_dust;
            if market.instrument_kind == INSTRUMENT_BINARY_OUTCOME {
                let bond_reclaimed = ((flags | (market.micro_slab_mode() as u8))
                    & MICRO_FLAG_BOND_RECLAIMED)
                    != 0;
                if market.market_status != MARKET_STATUS_RESOLVED && !bond_reclaimed {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            } else if market.is_micro_slab_graduated() {
                let grad_ts = slab.header.micro_grad_last_ckpt_ts_s() as i64;
                if now_ts_s < grad_ts.saturating_add(MICRO_GRAD_BOND_LOCK_S)
                    || ((flags & MICRO_FLAG_BOND_SLASHED) != 0 && !slashed_flat_perp)
                {
                    return Err(MeridianError::InvalidLeverageParameters);
                }
            } else if market.is_micro_slab_wind_down() {
                if (flags & MICRO_FLAG_BOND_RECLAIMED) == 0 && !slashed_flat_perp {
                    return Err(MeridianError::MarketNotActive);
                }
            } else if market.is_micro_slab_pre_grad() {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            claim_micro_creator_fees_common(&mut slab.header, creator, args.amount_micro_usdc)
        }
        MICRO_ACTION_RECLAIM_BOND => {
            let creator =
                verify_micro_creator_account(&slab.header, opt_primary_margin, signer_pubkey)?;
            let is_slashed = (flags & MICRO_FLAG_BOND_SLASHED) != 0;
            if (flags & MICRO_FLAG_BOND_RECLAIMED) != 0 || u_unb != 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let funding_dust = market.net_funding_escrow_micro().max(0) as u64;
            if is_slashed
                && (market.instrument_kind != INSTRUMENT_LINEAR_PERP
                    || market.open_interest_lots != 0
                    || slab.header.active_order_count != 0
                    || slab.header.micro_iso_pool_micro() > funding_dust)
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            micro_action_reclaim_bond(now_ts_s, market, slab, creator, opt_source_slab, flags)
        }
        MICRO_ACTION_CHECKPOINT => micro_action_checkpoint(now_ts_s, market, slab, u_unb),
        MICRO_ACTION_SETTLE_ISOLATED_PNL => {
            let trader = opt_primary_margin.ok_or(MeridianError::MissingMakerMarginAccount)?;
            micro_action_settle_isolated_pnl(
                market,
                slab,
                trader,
                signer_pubkey,
                args.amount_micro_usdc,
            )
        }
        MICRO_ACTION_ISO_DELEVERAGE => {
            let underwater = opt_primary_margin.ok_or(MeridianError::MissingMakerMarginAccount)?;
            let victim = opt_victim_margin.ok_or(MeridianError::MissingMakerMarginAccount)?;
            micro_action_iso_deleverage(
                global,
                market,
                slab,
                underwater,
                victim,
                &IsoDelevCtx {
                    now_ts_s,
                    extra_markets,
                    amount_micro_usdc: args.amount_micro_usdc,
                },
            )
        }
        MICRO_ACTION_TOPUP_BOND => {
            let creator =
                verify_micro_creator_account(&slab.header, opt_primary_margin, signer_pubkey)?;
            micro_action_topup_bond(
                now_ts_s,
                global,
                market,
                slab,
                creator,
                extra_markets,
                args.amount_micro_usdc,
            )
        }
        MICRO_ACTION_EMERGENCY_VOID => micro_action_emergency_void(
            market,
            slab,
            opt_primary_margin,
            opt_victim_margin,
            EmergencyVoidCtx {
                now_ts_s,
                flags,
                extra_markets,
                opt_anchor_mut: opt_anchor_market_mut,
                opt_anchor_ro: opt_anchor_market,
            },
        ),
        MICRO_ACTION_RELEASE_FUNDING_CHILD => {
            if !market.is_funding_rate_ema_equation()
                || !market.is_micro_slab_wind_down()
                || market.open_interest_lots != 0
                || slab.header.active_order_count != 0
            {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let Some(src_slab) = opt_source_slab else {
                return Err(MeridianError::InvalidDiscriminator);
            };
            if src_slab.header.market_id != market.funding_source_market_id() {
                return Err(MeridianError::InvalidDiscriminator);
            }
            if !src_slab.header.release_funding_child(market.market_id) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            Ok(1)
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}

#[inline(never)]
fn finish_micro_bond_reclaim(
    market: &mut MarketState,
    header: &mut crate::state::SlabHeader,
    creator: &mut MarginAccount,
    bond: u64,
    flags: u8,
    set_wind_down: bool,
) -> MeridianResult<u64> {
    let bond_i64 = i64::try_from(bond).map_err(|_| MeridianError::MathOverflow)?;
    creator.usdc_balance_micro = creator
        .usdc_balance_micro
        .checked_add(bond_i64)
        .ok_or(MeridianError::MathOverflow)?;
    header.set_micro_bond_micro_usdc(0);
    let next_flags = flags
        | MICRO_FLAG_BOND_RECLAIMED
        | if set_wind_down {
            MICRO_FLAG_WIND_DOWN
        } else {
            0
        };
    set_micro_mode(market, header, next_flags);
    if set_wind_down {
        market.market_status = MARKET_STATUS_REDUCE_ONLY;
    }
    Ok(bond)
}

#[inline(never)]
fn validate_dcr_void_bonds(
    market: &MarketState,
    opt_primary_margin: Option<&MarginAccount>,
    opt_victim_margin: Option<&MarginAccount>,
) -> MeridianResult<()> {
    let refund_prop_bond = market.proposer_bond_micro_usdc;
    let refund_chal_bond = market.challenger_bond_micro_usdc;
    if refund_prop_bond == 0 && refund_chal_bond == 0 {
        return Ok(());
    }
    let same_prop_chal = refund_prop_bond > 0
        && refund_chal_bond > 0
        && market.dcr_proposer == market.dcr_challenger;
    let is_margin_bond = market.bond_in_margin == BOND_CUSTODY_MARGIN;
    let is_spl_bond = market.bond_in_margin == crate::oracle::BOND_CUSTODY_SPL_VAULT;
    if !is_margin_bond && !is_spl_bond {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if is_margin_bond {
        if refund_prop_bond > 0 {
            let p_margin = opt_primary_margin.ok_or(MeridianError::MissingMakerMarginAccount)?;
            if market.dcr_proposer == [0u8; 32] || p_margin.owner != market.dcr_proposer {
                return Err(MeridianError::UnauthorizedCaller);
            }
            let add_total = if same_prop_chal {
                refund_prop_bond
                    .checked_add(refund_chal_bond)
                    .ok_or(MeridianError::MathOverflow)?
            } else {
                refund_prop_bond
            };
            let add_i64 = i64::try_from(add_total).map_err(|_| MeridianError::MathOverflow)?;
            let _ = p_margin
                .usdc_balance_micro
                .checked_add(add_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }
        if refund_chal_bond > 0 && !same_prop_chal {
            let c_margin = opt_victim_margin.ok_or(MeridianError::MissingMakerMarginAccount)?;
            if market.dcr_challenger == [0u8; 32] || c_margin.owner != market.dcr_challenger {
                return Err(MeridianError::UnauthorizedCaller);
            }
            let chal_i64 =
                i64::try_from(refund_chal_bond).map_err(|_| MeridianError::MathOverflow)?;
            let _ = c_margin
                .usdc_balance_micro
                .checked_add(chal_i64)
                .ok_or(MeridianError::MathOverflow)?;
        }
    }
    Ok(())
}

#[inline(never)]
fn refund_dcr_void_bonds(
    market: &mut MarketState,
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
) {
    let refund_prop_bond = market.proposer_bond_micro_usdc;
    let refund_chal_bond = market.challenger_bond_micro_usdc;
    if refund_prop_bond == 0 && refund_chal_bond == 0 {
        return;
    }
    let same_prop_chal = refund_prop_bond > 0
        && refund_chal_bond > 0
        && market.dcr_proposer == market.dcr_challenger;
    if market.bond_in_margin == BOND_CUSTODY_MARGIN {
        if refund_prop_bond > 0 {
            let add_total = if same_prop_chal {
                refund_prop_bond + refund_chal_bond
            } else {
                refund_prop_bond
            };
            if let Some(p_margin) = opt_primary_margin {
                p_margin.usdc_balance_micro += add_total as i64;
            }
        }
        if refund_chal_bond > 0 && !same_prop_chal {
            if let Some(c_margin) = opt_victim_margin {
                c_margin.usdc_balance_micro += refund_chal_bond as i64;
            }
        }
    }
    market.proposer_bond_micro_usdc = 0;
    market.challenger_bond_micro_usdc = 0;
    market.bond_in_margin = BOND_CUSTODY_NONE;
}

#[inline(never)]
fn verify_micro_creator_account<'a>(
    header: &crate::state::SlabHeader,
    opt_primary: Option<&'a mut MarginAccount>,
    signer_pubkey: &[u8; 32],
) -> MeridianResult<&'a mut MarginAccount> {
    let creator = opt_primary.ok_or(MeridianError::MissingMakerMarginAccount)?;
    let expected_pfx = header.micro_creator_margin_prefix();
    if expected_pfx == 0
        || creator.margin_key_prefix() != expected_pfx
        || &creator.owner != signer_pubkey
    {
        return Err(MeridianError::UnauthorizedCaller);
    }
    Ok(creator)
}

#[inline(never)]
fn claim_micro_creator_fees_common(
    header: &mut crate::state::SlabHeader,
    creator: &mut MarginAccount,
    amount_micro_usdc: u64,
) -> MeridianResult<u64> {
    let avail = header.micro_creator_fee_accrued_micro();
    let claim = if amount_micro_usdc == 0 {
        avail
    } else {
        amount_micro_usdc.min(avail)
    };
    if claim == 0 {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    let claim_i64 = i64::try_from(claim).map_err(|_| MeridianError::MathOverflow)?;
    creator.usdc_balance_micro = creator
        .usdc_balance_micro
        .checked_add(claim_i64)
        .ok_or(MeridianError::MathOverflow)?;
    header.set_micro_creator_fee_accrued_micro(avail - claim);
    Ok(claim)
}

#[inline(never)]
fn check_standard_binary_reclaimable(
    market: &MarketState,
    active_order_count: u16,
) -> (bool, bool) {
    let resolved_ok = market.market_status == MARKET_STATUS_RESOLVED
        && (market.resolution_kind != RESOLUTION_NON_PARAMETRIC_DCR
            || market.dcr_state == DCR_STATE_FINALIZED);
    let empty_abort = market.market_status == MARKET_STATUS_ACTIVE
        && market.dcr_state == DCR_STATE_UNRESOLVED
        && market.open_interest_lots == 0
        && market.vault_minted_pairs_lots == 0
        && market.amm_total_lp_shares == 0
        && active_order_count == 0;
    (resolved_ok, empty_abort)
}

#[inline(never)]
fn check_emergency_void_grace(
    market: &MarketState,
    now_ts_s: i64,
    is_simplex_child: bool,
) -> MeridianResult<()> {
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME
        || market.market_status == MARKET_STATUS_RESOLVED
    {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    if market.expiry_ts_s <= 0 {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    match market.resolution_kind {
        RESOLUTION_PARAMETRIC_PYTH => {
            if now_ts_s
                < market
                    .expiry_ts_s
                    .saturating_add(MICRO_EMERGENCY_VOID_PYTH_GRACE_S)
            {
                return Err(MeridianError::MarketNotResolved);
            }
        }
        RESOLUTION_NON_PARAMETRIC_DCR => {
            if market.dcr_state == DCR_STATE_FINALIZED {
                return Err(MeridianError::MarketAlreadyResolved);
            }
            let req_grace = if is_simplex_child || market.dcr_state == DCR_STATE_UNRESOLVED {
                MICRO_EMERGENCY_VOID_DCR_GRACE_S
            } else {
                crate::state::MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S
            };
            if now_ts_s < market.expiry_ts_s.saturating_add(req_grace) {
                return Err(MeridianError::MarketNotResolved);
            }
        }
        _ => return Err(MeridianError::InvalidLeverageParameters),
    }
    Ok(())
}

#[inline(never)]
fn finish_emergency_void_market(
    market: &mut MarketState,
    opt_micro_hdr: Option<&mut crate::state::SlabHeader>,
    flags: u8,
    resolved_bps: u16,
) -> u64 {
    if let Some(hdr) = opt_micro_hdr {
        let bond = hdr.micro_bond_micro_usdc();
        let mut next_flags = flags | MICRO_FLAG_EMERGENCY_VOIDED;
        if bond > 0 {
            hdr.set_micro_bond_micro_usdc(0);
            market.add_protocol_fee_micro_usdc(bond);
            next_flags |= MICRO_FLAG_BOND_SLASHED;
        }
        set_micro_mode(market, hdr, next_flags);
    }
    market.proposed_outcome_bps = resolved_bps;
    market.resolved_outcome_bps = resolved_bps;
    market.mark_price_q64 = AlignedI128::from_i128(bps_to_q64(resolved_bps));
    market.dcr_state = DCR_STATE_FINALIZED;
    market.market_status = MARKET_STATUS_RESOLVED;
    resolved_bps as u64
}

/// Opcode `0x47` (`ManageMicroSlab`) companion for standalone 1-tx `CompactBinarySlab` markets:
/// supports `MICRO_ACTION_CLAIM_CREATOR_FEES` (1), `MICRO_ACTION_RECLAIM_BOND` (2), and
/// `MICRO_ACTION_EMERGENCY_VOID` (7) so standalone compact binary markets can reclaim creator
/// bonds/fees and emergency-void identically to legacy `OrderbookSlab` micro markets!
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn manage_compact_micro_slab(
    now_ts_s: i64,
    market: &mut MarketState,
    slab: &mut crate::state::CompactBinarySlab,
    signer_pubkey: &[u8; 32],
    opt_primary_margin: Option<&mut MarginAccount>,
    opt_victim_margin: Option<&mut MarginAccount>,
    args: &ManageMicroSlabArgs,
) -> MeridianResult<u64> {
    if slab.is_hyper_promoted() || slab.header.market_id != market.market_id {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if market.instrument_kind != INSTRUMENT_BINARY_OUTCOME {
        return Err(MeridianError::InvalidLeverageParameters);
    }
    let flags = slab.header.micro_isolation_flags();
    match args.action {
        MICRO_ACTION_CLAIM_CREATOR_FEES => {
            let creator =
                verify_micro_creator_account(&slab.header, opt_primary_margin, signer_pubkey)?;
            claim_micro_creator_fees_common(&mut slab.header, creator, args.amount_micro_usdc)
        }
        MICRO_ACTION_RECLAIM_BOND => {
            let creator =
                verify_micro_creator_account(&slab.header, opt_primary_margin, signer_pubkey)?;
            if (flags & (MICRO_FLAG_BOND_RECLAIMED | MICRO_FLAG_BOND_SLASHED)) != 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let bond = slab.header.micro_bond_micro_usdc();
            if bond == 0 {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            let (resolved_ok, empty_abort) =
                check_standard_binary_reclaimable(market, slab.header.active_order_count);
            if !resolved_ok && !empty_abort {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            finish_micro_bond_reclaim(market, &mut slab.header, creator, bond, flags, empty_abort)
        }
        MICRO_ACTION_EMERGENCY_VOID => {
            check_emergency_void_grace(market, now_ts_s, false)?;
            validate_dcr_void_bonds(
                market,
                opt_primary_margin.as_deref(),
                opt_victim_margin.as_deref(),
            )?;
            refund_dcr_void_bonds(market, opt_primary_margin, opt_victim_margin);
            Ok(finish_emergency_void_market(
                market,
                Some(&mut slab.header),
                flags,
                5_000,
            ))
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}
