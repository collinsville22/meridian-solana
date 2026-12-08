//! Timelocked `GlobalConfig` Governance (`0x04`) and `Close*` Rent-Reclamation Validators (`0x09`).
//!
//! Resolves `P0-7` (write-once `GlobalConfig` + zero `Close*` rent reclamation opcodes) and
//! `P1-5` (dollar-scale float upgrade raising the `$42.95M` cap to `$4.295B`).

use crate::error::{MeridianError, MeridianResult};
use crate::payloads::{
    UpdateGlobalConfigArgs, GOV_ACTION_ACCEPT_ADMIN, GOV_ACTION_CANCEL_TIMELOCK,
    GOV_ACTION_ENABLE_DOLLAR_SCALE, GOV_ACTION_EXECUTE_TIMELOCK, GOV_ACTION_PROPOSE_ADMIN_TRANSFER,
    GOV_ACTION_PROPOSE_COUNCIL_ROOT, GOV_ACTION_PROPOSE_TEE_QUORUM, GOV_ACTION_PROPOSE_TEE_SIGNER,
    GOV_ACTION_SET_BAM_ACE_CONFIG, GOV_ACTION_SWEEP_PROTOCOL_FEES, GOV_ACTION_TOGGLE_PAUSE,
};
use crate::state::{
    CompactBinarySlab, GlobalConfig, GovernanceTimelock, HyperSimplexMarket, HyperSimplexPosition,
    LpPosition, MarginAccount, MarketState, OrderbookSlab, HYPER_WINNER_EMERGENCY_VOID,
    INSTRUMENT_LINEAR_PERP, MARKET_STATUS_REDUCE_ONLY, MARKET_STATUS_RESOLVED,
    PAUSE_FLAGS_USER_MASK, PROTOCOL_BORROW_CAP_BPS,
};

/// Minimum governance timelock delay (`24 hours = 86_400s`) for security-critical mutations
/// (TEE signer rotation, DCR council root rotation, admin transfer, quorum threshold changes).
pub const GOV_MIN_TIMELOCK_DELAY_S: i64 = 86_400;

/// Maximum governance timelock delay (`14 days`).
pub const GOV_MAX_TIMELOCK_DELAY_S: i64 = 14 * 86_400;

/// Pending action tags stored in `GovernanceTimelock::pending_action`.
pub const TIMELOCK_NONE: u8 = 0;
pub const TIMELOCK_SET_TEE_SIGNER: u8 = 1;
pub const TIMELOCK_SET_COUNCIL_ROOT: u8 = 2;
pub const TIMELOCK_SET_ADMIN_TRANSFER: u8 = 3;
pub const TIMELOCK_SET_TEE_QUORUM: u8 = 4;

#[inline(never)]
fn stage_timelock_proposal(
    global: &GlobalConfig,
    timelock: &mut GovernanceTimelock,
    caller_pubkey: [u8; 32],
    now_ts_s: i64,
    delay: i64,
    pending_action: u8,
    args: &UpdateGlobalConfigArgs,
) -> MeridianResult<u64> {
    if caller_pubkey != global.admin_authority {
        return Err(MeridianError::UnauthorizedCaller);
    }
    match pending_action {
        TIMELOCK_SET_TEE_SIGNER => {
            if args.slot_idx >= 5 || args.pubkey_arg == [0u8; 32] {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            timelock.pending_slot_idx = args.slot_idx;
            timelock.pending_pubkey_arg = args.pubkey_arg;
        }
        TIMELOCK_SET_COUNCIL_ROOT | TIMELOCK_SET_ADMIN_TRANSFER => {
            if args.pubkey_arg == [0u8; 32] {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            timelock.pending_pubkey_arg = args.pubkey_arg;
        }
        TIMELOCK_SET_TEE_QUORUM => {
            if !(1..=5).contains(&args.u8_arg) {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            timelock.pending_u8_arg = args.u8_arg;
        }
        _ => return Err(MeridianError::InvalidLeverageParameters),
    }
    let req_delay = (args.amount_or_delay as i64).clamp(delay, GOV_MAX_TIMELOCK_DELAY_S);
    timelock.pending_action = pending_action;
    timelock.proposed_ts_s = now_ts_s;
    timelock.unlock_ts_s = now_ts_s.saturating_add(req_delay);
    Ok(timelock.unlock_ts_s as u64)
}

#[inline(never)]
fn deduct_protocol_float_units(
    global: &mut GlobalConfig,
    pre_fee: u64,
    post_fee: u64,
) -> MeridianResult<()> {
    let unit = global.usdc_float_unit_micro();
    let sub_units = (pre_fee / unit)
        .saturating_sub(post_fee / unit)
        .min(u32::MAX as u64) as u32;
    let next_float_units = global
        .protocol_usdc_float_cents()
        .checked_sub(sub_units)
        .ok_or(MeridianError::InsufficientVaultLiquidity)?;
    let next_borrow_cap = (((next_float_units as u64) * PROTOCOL_BORROW_CAP_BPS) / 10_000) as u32;
    if global.total_borrowed_usdc_cents() > next_borrow_cap {
        return Err(MeridianError::InsufficientVaultLiquidity);
    }
    global.set_protocol_usdc_float_cents(next_float_units);
    Ok(())
}

/// Opcode `0x04`: `UpdateGlobalConfig` — Timelocked governance over `GlobalConfig`:
/// - `PROPOSE_*`: schedules a 24h-timelocked change in `GovernanceTimelock` (signed by `admin_authority`).
/// - `EXECUTE_TIMELOCK`: applies the scheduled change once `now_ts_s >= unlock_ts_s` (permissionless!).
/// - `CANCEL_TIMELOCK`: cancels a pending proposal before execution (signed by `admin_authority`).
/// - `ACCEPT_ADMIN`: completes a 2-step `admin_authority` transfer (signed by `pending_admin`!).
/// - `TOGGLE_PAUSE`: immediate circuit-breaker pause toggle (preserves `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`).
/// - `ENABLE_DOLLAR_SCALE`: upgrades protocol float/borrow accounting from `$0.01` (`$42.95M`) to `$1.00` (`$4.295B`).
/// - `SWEEP_PROTOCOL_FEES`: returns swept micro-USDC amount from a `MarketState` or `HyperSimplexMarket`.
#[allow(clippy::too_many_arguments)]
pub fn update_global_config(
    global: &mut GlobalConfig,
    timelock: &mut GovernanceTimelock,
    caller_pubkey: [u8; 32],
    now_ts_s: i64,
    opt_market: Option<&mut MarketState>,
    opt_hyper_market: Option<&mut HyperSimplexMarket>,
    args: &UpdateGlobalConfigArgs,
) -> MeridianResult<u64> {
    update_global_config_with_slab(
        global,
        timelock,
        caller_pubkey,
        now_ts_s,
        opt_market,
        opt_hyper_market,
        None,
        args,
    )
}

/// Extended `0x04 UpdateGlobalConfig` entrypoint accepting an optional `OrderbookSlab` so
/// `GOV_ACTION_SWEEP_PROTOCOL_FEES` can also sweep positive conservative funding rounding dust
/// (`net_funding_escrow_micro > 0`) on flat wound-down/resolved micro-slab Perps at exact `0`
/// micro-USDC drift, unbricking `0x09 CLOSE_TARGET_MARKET_AND_SLAB` (~0.92 SOL slab rent).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn update_global_config_with_slab(
    global: &mut GlobalConfig,
    timelock: &mut GovernanceTimelock,
    caller_pubkey: [u8; 32],
    now_ts_s: i64,
    opt_market: Option<&mut MarketState>,
    opt_hyper_market: Option<&mut HyperSimplexMarket>,
    opt_slab: Option<&mut OrderbookSlab>,
    args: &UpdateGlobalConfigArgs,
) -> MeridianResult<u64> {
    if timelock.discriminator == 0 {
        timelock.discriminator = crate::DISC_GOVERNANCE_TIMELOCK;
        timelock.timelock_delay_s = GOV_MIN_TIMELOCK_DELAY_S;
        timelock.bump = args.timelock_bump;
    } else if timelock.discriminator != crate::DISC_GOVERNANCE_TIMELOCK {
        return Err(MeridianError::InvalidDiscriminator);
    }

    let delay = timelock
        .timelock_delay_s
        .clamp(GOV_MIN_TIMELOCK_DELAY_S, GOV_MAX_TIMELOCK_DELAY_S);

    match args.action {
        GOV_ACTION_PROPOSE_TEE_SIGNER
        | GOV_ACTION_PROPOSE_COUNCIL_ROOT
        | GOV_ACTION_PROPOSE_ADMIN_TRANSFER
        | GOV_ACTION_PROPOSE_TEE_QUORUM => {
            let pending_action = match args.action {
                GOV_ACTION_PROPOSE_TEE_SIGNER => TIMELOCK_SET_TEE_SIGNER,
                GOV_ACTION_PROPOSE_COUNCIL_ROOT => TIMELOCK_SET_COUNCIL_ROOT,
                GOV_ACTION_PROPOSE_ADMIN_TRANSFER => TIMELOCK_SET_ADMIN_TRANSFER,
                _ => TIMELOCK_SET_TEE_QUORUM,
            };
            stage_timelock_proposal(
                global,
                timelock,
                caller_pubkey,
                now_ts_s,
                delay,
                pending_action,
                args,
            )
        }
        GOV_ACTION_EXECUTE_TIMELOCK => {
            if timelock.pending_action == TIMELOCK_NONE {
                return Err(MeridianError::InvalidLeverageParameters);
            }
            if now_ts_s < timelock.unlock_ts_s {
                return Err(MeridianError::FastTrackNotUnlocked);
            }
            match timelock.pending_action {
                TIMELOCK_SET_TEE_SIGNER => {
                    let slot = timelock.pending_slot_idx as usize;
                    if slot >= 5 {
                        return Err(MeridianError::InvalidLeverageParameters);
                    }
                    global.tee_enclave_signers[slot] = timelock.pending_pubkey_arg;
                }
                TIMELOCK_SET_COUNCIL_ROOT => {
                    global.dcr_council_merkle_root = timelock.pending_pubkey_arg;
                }
                TIMELOCK_SET_ADMIN_TRANSFER => {
                    // Stage into `pending_admin` for mandatory 2-step acceptance by new admin!
                    timelock.pending_admin = timelock.pending_pubkey_arg;
                }
                TIMELOCK_SET_TEE_QUORUM => {
                    global.tee_quorum_threshold = timelock.pending_u8_arg.clamp(1, 5);
                }
                _ => return Err(MeridianError::InvalidLeverageParameters),
            }
            timelock.pending_action = TIMELOCK_NONE;
            timelock.pending_pubkey_arg = [0u8; 32];
            timelock.proposed_ts_s = 0;
            timelock.unlock_ts_s = 0;
            Ok(1)
        }
        GOV_ACTION_CANCEL_TIMELOCK => {
            if caller_pubkey != global.admin_authority {
                return Err(MeridianError::UnauthorizedCaller);
            }
            timelock.pending_action = TIMELOCK_NONE;
            timelock.pending_pubkey_arg = [0u8; 32];
            timelock.proposed_ts_s = 0;
            timelock.unlock_ts_s = 0;
            Ok(0)
        }
        GOV_ACTION_ACCEPT_ADMIN => {
            if timelock.pending_admin == [0u8; 32] || caller_pubkey != timelock.pending_admin {
                return Err(MeridianError::UnauthorizedCaller);
            }
            global.admin_authority = timelock.pending_admin;
            timelock.pending_admin = [0u8; 32];
            Ok(1)
        }
        GOV_ACTION_TOGGLE_PAUSE => {
            if caller_pubkey != global.admin_authority {
                return Err(MeridianError::UnauthorizedCaller);
            }
            let preserved_bits = global.global_pause_flags & !PAUSE_FLAGS_USER_MASK;
            global.global_pause_flags = (args.u8_arg & PAUSE_FLAGS_USER_MASK) | preserved_bits;
            Ok(global.global_pause_flags as u64)
        }
        GOV_ACTION_ENABLE_DOLLAR_SCALE => {
            if caller_pubkey != global.admin_authority {
                return Err(MeridianError::UnauthorizedCaller);
            }
            global.enable_dollar_float_scale()?;
            Ok(global.usdc_float_unit_micro())
        }
        GOV_ACTION_SET_BAM_ACE_CONFIG => {
            if caller_pubkey != global.admin_authority {
                return Err(MeridianError::UnauthorizedCaller);
            }
            let min_tip_lamports_k = u16::try_from(args.amount_or_delay)
                .map_err(|_| MeridianError::InvalidLeverageParameters)?;
            let packed = timelock.set_bam_ace_config(
                args.u8_arg,
                args.slot_idx,
                min_tip_lamports_k,
            )?;
            global.set_bam_ace_tier_flags(args.u8_arg);
            Ok(packed)
        }
        GOV_ACTION_SWEEP_PROTOCOL_FEES => {
            if caller_pubkey != global.admin_authority {
                return Err(MeridianError::UnauthorizedCaller);
            }
            if let Some(mkt) = opt_market {
                if let Some(slab) = opt_slab.as_deref() {
                    if slab.header.market_id != mkt.market_id {
                        return Err(MeridianError::InvalidDiscriminator);
                    }
                }
                let fee_avail = mkt.protocol_fee_micro_usdc();
                let empty_wind_down = mkt.market_status == MARKET_STATUS_REDUCE_ONLY
                    && mkt.is_micro_slab_wind_down()
                    && mkt.open_interest_lots == 0
                    && mkt.vault_minted_pairs_lots == 0
                    && mkt.resting_bid_collateral_micro == 0;
                // `[NEW-P1-6]`: Allow sweeping residual Perp `cashback_pool_micro_usdc` (`_reserved[36]`)
                // once resolved (or empty wind-down) so `0x09 CLOSE_TARGET_MARKET_AND_SLAB` is never bricked!
                let cashback_avail =
                    if mkt.market_status == MARKET_STATUS_RESOLVED || empty_wind_down {
                        mkt.cashback_pool_micro_usdc()
                    } else {
                        0
                    };
                // `[Adv P1-2]`: Allow sweeping positive conservative funding rounding dust
                // (`net_funding_escrow_micro > 0`) on a completely flat & resolved/wound-down
                // micro-slab Perp once `micro_iso_pool_micro <= funding_dust` (which by the exact
                // invariant `P - sum(esc) + U == net_funding_escrow_micro` guarantees `sum(esc) == 0`),
                // unbricking `0x09 CLOSE_TARGET_MARKET_AND_SLAB` (~0.92 SOL slab rent) at 0 drift!
                let funding_dust_avail = if let Some(slab) = opt_slab.as_deref() {
                    let raw_funding_dust = mkt.net_funding_escrow_micro().max(0) as u64;
                    if mkt.is_micro_slab()
                        && mkt.instrument_kind == INSTRUMENT_LINEAR_PERP
                        && raw_funding_dust > 0
                        && mkt.open_interest_lots == 0
                        && slab.header.active_order_count == 0
                        && slab.header.micro_iso_unbacked_micro() == 0
                        && (mkt.market_status == MARKET_STATUS_RESOLVED
                            || mkt.is_micro_slab_wind_down())
                        && slab.header.micro_iso_pool_micro() <= raw_funding_dust
                    {
                        raw_funding_dust
                    } else {
                        0
                    }
                } else {
                    0
                };
                let total_avail = fee_avail
                    .saturating_add(cashback_avail)
                    .saturating_add(funding_dust_avail);
                let sweep = if args.amount_or_delay == 0 {
                    total_avail
                } else {
                    args.amount_or_delay.min(total_avail)
                };
                if sweep == 0 {
                    return Err(MeridianError::InsufficientVaultLiquidity);
                }
                let fee_sweep = sweep.min(fee_avail);
                let rem_after_fee = sweep - fee_sweep;
                let cashback_sweep = rem_after_fee.min(cashback_avail);
                let funding_sweep = (rem_after_fee - cashback_sweep).min(funding_dust_avail);
                let funding_sweep_i64 =
                    i64::try_from(funding_sweep).map_err(|_| MeridianError::MathOverflow)?;
                // `[NEW-P0-2]`: Only Core & graduated markets (`!mkt.is_micro_slab_pre_grad()`) credit
                // `protocol_fee_micro_usdc` into `global.protocol_usdc_float` (and Perp `cashback_pool_micro_usdc`
                // and `net_funding_escrow_micro` never enter `protocol_usdc_float`). Use exact telescoping
                // floor-unit delta so partial/full sweeps never under- or over-debit `protocol_usdc_float`!
                if fee_sweep > 0 && !mkt.is_micro_slab_pre_grad() {
                    deduct_protocol_float_units(global, fee_avail, fee_avail - fee_sweep)?;
                }
                if fee_sweep > 0 {
                    mkt.sub_protocol_fee_micro_usdc(fee_sweep);
                }
                if cashback_sweep > 0 {
                    mkt.sub_cashback_pool_micro_usdc(cashback_sweep);
                }
                if funding_sweep > 0 {
                    mkt.add_net_funding_escrow_micro(-funding_sweep_i64);
                    if let Some(slab) = opt_slab {
                        let next_pool = slab
                            .header
                            .micro_iso_pool_micro()
                            .saturating_sub(funding_sweep);
                        slab.header.set_micro_iso_pool_micro(next_pool);
                    }
                }
                Ok(fee_sweep
                    .saturating_add(cashback_sweep)
                    .saturating_add(funding_sweep))
            } else if let Some(hmkt) = opt_hyper_market {
                let avail = hmkt.protocol_fee_micro_usdc;
                let sweep = if args.amount_or_delay == 0 {
                    avail
                } else {
                    args.amount_or_delay.min(avail)
                };
                if sweep == 0 {
                    return Err(MeridianError::InsufficientVaultLiquidity);
                }
                // Respect 80% borrow cap & keep `protocol_usdc_float` synchronized via exact telescoping units!
                let post_fee = avail - sweep;
                deduct_protocol_float_units(global, avail, post_fee)?;
                hmkt.protocol_fee_micro_usdc = post_fee;
                Ok(sweep)
            } else {
                Err(MeridianError::MissingMarketState)
            }
        }
        _ => Err(MeridianError::InvalidLeverageParameters),
    }
}

// ============================================================================
// `0x09 CloseAccountRent` SAFETY VALIDATORS (ZERO SOL RENT BURN)
// ============================================================================

/// Validate that a `MarketState` + `OrderbookSlab` pair is completely drained and safe to close.
#[inline]
pub fn validate_close_market_and_slab(
    market: &MarketState,
    slab: &OrderbookSlab,
) -> MeridianResult<()> {
    // `[P1-15]`: Allow `0x09` close on empty wind-down aborted micro markets (`0x47:2`) as well as resolved markets!
    let empty_aborted = market.market_status == MARKET_STATUS_REDUCE_ONLY
        && market.is_micro_slab_wind_down()
        && market.open_interest_lots == 0
        && market.vault_minted_pairs_lots == 0
        && slab.header.active_order_count == 0;
    if market.market_status != MARKET_STATUS_RESOLVED && !empty_aborted {
        return Err(MeridianError::MarketNotResolved);
    }
    if slab.header.active_order_count != 0
        || market.resting_bid_collateral_micro != 0
        || market.amm_total_lp_shares != 0
        || market.proposer_bond_micro_usdc != 0
        || market.challenger_bond_micro_usdc != 0
        || slab.header.micro_bond_micro_usdc() != 0
        || slab.header.micro_creator_fee_accrued_micro() != 0
        || slab.header.micro_iso_pool_micro() != 0
        || slab.header.micro_iso_unbacked_micro() != 0
        || market.net_vault_usdc_micro() > 0
    {
        return Err(MeridianError::MarketNotActive);
    }
    Ok(())
}

/// Validate that a `CompactBinarySlab` is empty and its bound market is resolved/unpromoted.
#[inline]
pub fn validate_close_compact_slab(
    slab: &CompactBinarySlab,
    opt_market: Option<&MarketState>,
    opt_hyper: Option<&HyperSimplexMarket>,
) -> MeridianResult<()> {
    if slab.header.active_order_count != 0
        || slab.header.total_bid_lots != 0
        || slab.header.total_ask_lots != 0
    {
        return Err(MeridianError::MarketNotActive);
    }
    if slab.is_hyper_promoted() {
        let hm = opt_hyper.ok_or(MeridianError::MissingMarketState)?;
        if slab.hyper_event_id() != hm.event_id {
            return Err(MeridianError::InvalidDiscriminator);
        }
        let idx = slab.hyper_outcome_idx();
        let can_close = hm.market_status == MARKET_STATUS_RESOLVED
            || !hm.is_outcome_active(idx)
            || !hm.is_outcome_promoted(idx);
        if !can_close {
            return Err(MeridianError::MarketNotResolved);
        }
    } else if let Some(m) = opt_market {
        if slab.header.market_id != m.market_id {
            return Err(MeridianError::InvalidDiscriminator);
        }
        let empty_aborted = m.market_status == MARKET_STATUS_REDUCE_ONLY
            && m.is_micro_slab_wind_down()
            && m.open_interest_lots == 0
            && m.vault_minted_pairs_lots == 0
            && slab.header.active_order_count == 0;
        if (m.market_status != MARKET_STATUS_RESOLVED && !empty_aborted)
            || m.resting_bid_collateral_micro != 0
            || m.amm_total_lp_shares != 0
            || m.proposer_bond_micro_usdc != 0
            || m.challenger_bond_micro_usdc != 0
            || slab.header.micro_bond_micro_usdc() != 0
            || slab.header.micro_creator_fee_accrued_micro() != 0
            || m.net_vault_usdc_micro() > 0
        {
            return Err(MeridianError::MarketNotResolved);
        }
    } else {
        return Err(MeridianError::MissingMarketState);
    }
    Ok(())
}

/// Validate that an `LpPosition` holds zero shares and is safe to close for full rent recovery.
#[inline]
pub fn validate_close_lp_position(lp_pos: &LpPosition, owner: [u8; 32]) -> MeridianResult<()> {
    if lp_pos.owner != owner {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if lp_pos.lp_shares != 0 {
        return Err(MeridianError::InsufficientMargin);
    }
    Ok(())
}

/// Validate that a `MarginAccount` has zero balances, zero active positions, and zero open orders.
#[inline]
pub fn validate_close_margin_account(
    margin: &mut MarginAccount,
    owner: [u8; 32],
) -> MeridianResult<()> {
    if margin.owner != owner {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if margin.has_active_collateral_ext() {
        return Err(MeridianError::CollateralPledgeActive);
    }
    margin.sync_active_masks();
    if margin.usdc_balance_micro != 0
        || margin.sol_lamports != 0
        || margin.jitosol_lamports != 0
        || margin.locked_order_usdc_micro != 0
        || margin.open_order_count != 0
        || margin.active_perp_mask != 0
        || margin.active_outcome_mask != 0
        || (margin.account_flags & 0xF0) != 0
    {
        return Err(MeridianError::InsufficientMargin);
    }
    Ok(())
}

/// Validate that a `HyperSimplexPosition` is completely empty (`0` shares, `0` locked, `0` LP shares).
#[inline]
pub fn validate_close_hyper_position(
    pos: &HyperSimplexPosition,
    owner: [u8; 32],
) -> MeridianResult<()> {
    if pos.owner != owner {
        return Err(MeridianError::UnauthorizedCaller);
    }
    if !pos.is_empty() {
        return Err(MeridianError::InsufficientMargin);
    }
    Ok(())
}

/// Validate that a resolved `HyperSimplexMarket` has zero remaining liabilities and is safe to close.
#[inline]
pub fn validate_close_hyper_market(market: &HyperSimplexMarket) -> MeridianResult<()> {
    if market.market_status != MARKET_STATUS_RESOLVED {
        return Err(MeridianError::MarketNotResolved);
    }
    if market.total_lp_shares != 0
        || market.promoted_clob_mask != 0
        || market.resting_bid_collateral_micro != 0
        || market.proposer_bond_micro_usdc != 0
        || market.challenger_bond_micro_usdc != 0
        || market.creator_bond_micro_usdc != 0
        || market.lp_fee_micro_usdc != 0
        || market.protocol_fee_micro_usdc != 0
        || market.creator_fee_micro_usdc != 0
    {
        return Err(MeridianError::MarketNotActive);
    }
    if market.winner_idx == HYPER_WINNER_EMERGENCY_VOID {
        // `[P1-4 / P2-2]`: Exact zero-unredeemed check via void-dust accumulator (works for ANY user count `> n`!)
        if market.void_dust_rem_shares() != 0
            || market.net_vault_usdc_micro() != (market.void_dust_micro_usdc() as i64)
        {
            return Err(MeridianError::MarketNotActive);
        }
    } else if market.net_vault_usdc_micro() > 0 {
        return Err(MeridianError::MarketNotActive);
    }
    Ok(())
}
