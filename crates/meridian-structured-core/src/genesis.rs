//! `#![no_std]` 2-Step Fair-Genesis & Anti-Bundle Engine math:
//! - Walrasian Uniform Clearing (bucket histogram & bid slice)
//! - 20% / 80% P1 / P2 skew isolation + `<= 45%` elastic pull-forward + P1 -> P2 retail rollover
//! - Organic quorum check (`actual cleared >= quorum`, auto-extend / clean abort)
//! - Quadratic cancel penalty (`50..500 bps`)
//! - Sum-Tree Augmented Merkle omission/mis-bucketing fraud-proof verifier (`[T2-A]`)
//! - `min_slot_delay` enforcement & constant-product POL AMM early-sell (`20%/65%/0%` profit-only skim)

use crate::error::{StructuredError, StructuredResult};
use crate::payloads::SumTreeSibling;
use crate::state::{
    FairGenesisAuction, GenesisBidReceipt, BID_PHASE_1, BID_PHASE_2, BID_PHASE_ROLLED_P2,
    BID_STATUS_CANCELLED, BID_STATUS_COMMITTED, BID_STATUS_CUSTODY_LOCKED,
    BID_STATUS_EARLY_EXITED_POL, BID_STATUS_REFUNDED, BID_STATUS_REVEALED,
    GENESIS_HISTOGRAM_BUCKETS, GENESIS_P2_EPOCHS, GENESIS_PHASE_ABORTED, GENESIS_PHASE_INIT,
    GENESIS_PHASE_P1_CHALLENGE, GENESIS_PHASE_P1_OPEN, GENESIS_PHASE_P2_CCA, GENESIS_PHASE_SETTLED,
    GENESIS_PHASE_TEE_FALLBACK_REVEAL, GENESIS_TARGET_PREDICTION, GENESIS_TARGET_STRUCTURED_NOTE,
};
use crate::{
    div_u128_floor, div_u128_rem, mul_div_u128_ceil, mul_div_u128_floor, sha256_slices, Sha256,
};

pub const GENESIS_BID_DOMAIN: &[u8] = b"MERIDIAN_GENESIS_BID_V1\0";
pub const SUM_TREE_LEAF_DOMAIN: &[u8] = b"MERIDIAN_SUM_LEAF_V1\0";
pub const SUM_TREE_NODE_DOMAIN: &[u8] = b"MERIDIAN_SUM_NODE_V1\0";

/// Sentinel bucket index assigned by the TEE in the Sum-Tree leaf for a sealed bid whose
/// `max_price_micro < anchor_floor_price_micro` (accounted in `below_floor_escrow_micro`
/// and excluded from `price_histogram_usdc`, preventing false slashing under `0x8C mode == 2`).
pub const BUCKET_IDX_BELOW_FLOOR: u8 = 0xFF;

pub const POL_RESERVE_BPS: u64 = 2_000; // 20% dedicated POL reserve tranche
pub const P1_BASE_SUPPLY_BPS: u64 = 2_000; // 20% of auctionable supply
pub const P1_MAX_PULL_FORWARD_BPS: u64 = 4_500; // 45% hard ceiling of auctionable supply
pub const P1_DEFAULT_FEE_BPS: u16 = 0;
pub const P2_DEFAULT_FEE_BPS: u16 = 50;
pub const SKIM_TIER1_DEFAULT_BPS: u16 = 2_000; // 20% on profit in [1.0x..1.5x]
pub const SKIM_TIER2_DEFAULT_BPS: u16 = 6_500; // 65% on profit > 1.5x
pub const DEFAULT_W_MIN_SLOTS: u64 = 150;
pub const DEFAULT_W_MAX_SLOTS: u64 = 270;
pub const DEFAULT_CHALLENGE_WINDOW_SLOTS: u64 = 50;
pub const DEFAULT_REVEAL_GRACE_SLOTS: u64 = 100;
pub const DEFAULT_ANTI_SPAM_FEE_MICRO: u64 = 50_000; // $0.05
pub const CANCEL_MIN_PENALTY_BPS: u64 = 50;
pub const CANCEL_MAX_PENALTY_BPS: u64 = 500;
pub const NON_REVEAL_PENALTY_BPS: u64 = 1_000; // 10% routed to POL on post-settled non-reveal refund
pub const PREDICTION_PROB_SCALE_MICRO: u64 = 1_000_000; // $1.00 probability par in micro-USDC
pub const PREDICTION_MIN_PROB_BPS: u16 = 100; // 1.00% lower opening probability bound
pub const PREDICTION_MAX_PROB_BPS: u16 = 9_900; // 99.00% upper opening probability bound

/// Maximum Sum-Tree Augmented Merkle proof depth (`2^16 = 65,536` max P1 bids).
pub const MAX_MERKLE_DEPTH: usize = 16;

/// Canonical Sum-Tree Merkle depth `ceil(log2(max(1, p1_bound)))` for `p1_bound` committed P1 bids.
/// Enforced unconditionally on `0x8C` modes `1`, `2`, and `3` to prevent truncated internal-node
/// false-slashing against an honest TEE.
#[inline(always)]
pub const fn canonical_sum_tree_depth(p1_bound: u32) -> usize {
    if p1_bound <= 1 {
        0
    } else {
        (32 - (p1_bound - 1).leading_zeros()) as usize
    }
}

/// Checked narrowing conversion from `u128` to `u64`, eliminating silent truncation.
#[inline(always)]
pub fn checked_u128_to_u64(v: u128) -> StructuredResult<u64> {
    u64::try_from(v).map_err(|_| StructuredError::MathOverflow)
}

/// Returns `true` iff `target_kind` is one of the 4 supported Fair-Genesis target asset classes
/// (`0=Spot`, `1=Perp`, `2=Prediction`, `3=StructuredNote`).
#[inline(always)]
pub const fn is_valid_genesis_target_kind(target_kind: u8) -> bool {
    target_kind <= GENESIS_TARGET_STRUCTURED_NOTE
}

/// Map a cleared Walrasian price on a `GENESIS_TARGET_PREDICTION` launch cleanly into a
/// bounded `[100, 9_900]` bps (`1%..99%`) opening probability vector `p*`.
///
/// Prediction share prices are denominated on a `$0.01..$1.00` (`10_000..=1_000_000` micro-USDC)
/// tick grid where `$1.00 == 10_000 bps`. If `clearing_price_micro == 0`, falls back to
/// `anchor_floor_price_micro`.
#[inline(never)]
pub fn derive_prediction_opening_prob_bps(
    clearing_price_micro: u64,
    anchor_floor_price_micro: u64,
) -> u16 {
    let eff_price = if clearing_price_micro > 0 {
        clearing_price_micro
    } else {
        anchor_floor_price_micro
    };
    let raw_bps = mul_div_u128_floor(
        eff_price as u128,
        10_000,
        PREDICTION_PROB_SCALE_MICRO as u128,
    );
    let clamped = raw_bps.clamp(
        PREDICTION_MIN_PROB_BPS as u128,
        PREDICTION_MAX_PROB_BPS as u128,
    );
    clamped as u16
}

/// Compute the uniform sealed bookbuilding allocation `(allocated_shares_e6, implied_spread_bps)`
/// for `GENESIS_TARGET_STRUCTURED_NOTE` launches without front-running:
/// - `allocated_shares_e6 = floor(cleared_usdc_micro * 1_000_000 / clearing_price_micro)`
/// - `implied_spread_bps = min(10_000, floor(|clearing - anchor| * 10_000 / anchor))`
#[inline(never)]
pub fn compute_structured_bookbuild_allocation(
    clearing_price_micro: u64,
    anchor_floor_price_micro: u64,
    cleared_usdc_micro: u64,
) -> StructuredResult<(u64, u16)> {
    if clearing_price_micro == 0 || anchor_floor_price_micro == 0 {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    let shares_u128 = mul_div_u128_floor(
        cleared_usdc_micro as u128,
        1_000_000,
        clearing_price_micro as u128,
    );
    let allocated_shares = checked_u128_to_u64(shares_u128)?;
    let diff = clearing_price_micro.abs_diff(anchor_floor_price_micro);
    let spread_u128 = mul_div_u128_floor(
        diff as u128,
        10_000,
        anchor_floor_price_micro as u128,
    )
    .min(10_000);
    let spread_bps = u16::try_from(spread_u128).map_err(|_| StructuredError::MathOverflow)?;
    Ok((allocated_shares, spread_bps))
}

/// Output of clearing one sequential Phase 2 CCA epoch (`0..20`).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct P2EpochClearOutcome {
    pub epoch_idx: u8,
    pub epoch_supply_lots: u64,
    pub clearing_price_micro: u64,
    pub allocated_lots: u64,
    pub gross_raised_usdc_micro: u64,
    pub p2_fee_usdc_micro: u64,
    pub net_proceeds_usdc_micro: u64,
}

/// Uniform clearing output over a bucket histogram or bid slice.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct UniformClearSummary {
    pub clearing_price_micro: u64,
    pub strict_fill_bps: u64,
    pub marginal_fill_bps: u64,
    pub total_allocated_lots: u64,
    pub total_raised_usdc_micro: u64,
}

/// Input bid item for slice-based deterministic Walrasian uniform clearing.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct ClearBidInput {
    pub bid_seq: u32,
    pub escrow_usdc_micro: u64,
    pub max_price_micro: u64,
}

/// Output fill item for slice-based deterministic Walrasian uniform clearing.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct ClearBidFill {
    pub bid_seq: u32,
    pub allocated_lots: u64,
    pub spent_usdc_micro: u64,
    pub refund_usdc_micro: u64,
}

/// Output of `0x8E EarlySellGenesisAllocation`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct EarlySellOutcome {
    pub gross_usdc_micro: u64,
    pub fee_usdc_micro: u64,
    pub profit_skim_usdc_micro: u64,
    pub net_payout_usdc_micro: u64,
}

/// Output of `0x8C ChallengeTeeSettlement`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct TeeChallengeOutcome {
    pub slashed_bond_micro: u64,
    pub challenger_bounty_micro: u64,
    pub pol_addition_micro: u64,
}

/// Compute streaming SHA-256 over the 128 little-endian `u64` entries of `price_histogram_usdc`
/// (zero large stack buffers, SBF-stack-safe).
#[inline(never)]
pub fn hash_price_histogram_usdc(histogram: &[u64; GENESIS_HISTOGRAM_BUCKETS]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    let mut i = 0usize;
    while i < GENESIS_HISTOGRAM_BUCKETS {
        hasher.update(&histogram[i].to_le_bytes());
        i += 1;
    }
    hasher.finalize()
}

/// Initialize canonical ascending 128-bucket geometric price grid starting at `floor_price_micro`.
/// Each bucket steps by `step_bps` (e.g. `250 bps = +2.5%` per bucket, covering `1x..23.5x` floor).
#[inline]
pub fn init_bucket_tick_grid(
    tick_prices: &mut [u64; GENESIS_HISTOGRAM_BUCKETS],
    floor_price_micro: u64,
    step_bps: u16,
) {
    let mut px = floor_price_micro.max(1);
    let mut b = 0usize;
    while b < GENESIS_HISTOGRAM_BUCKETS {
        tick_prices[b] = px;
        let next_px_u128 = mul_div_u128_ceil(px as u128, 10_000u128 + step_bps as u128, 10_000);
        let next_px = u64::try_from(next_px_u128).unwrap_or(u64::MAX);
        px = if next_px <= px {
            px.saturating_add(1)
        } else {
            next_px
        };
        b += 1;
    }
}

/// Target-aware bucket tick grid initializer: for `GENESIS_TARGET_PREDICTION`, clamps all active
/// tick prices strictly `<= PREDICTION_PROB_SCALE_MICRO` (`$1.00 = 1_000_000`) and leaves unused
/// upper slots zeroed so every active bucket is strictly increasing and bounded by probability par.
#[inline(never)]
pub fn init_bucket_tick_grid_for_target(
    tick_prices: &mut [u64; GENESIS_HISTOGRAM_BUCKETS],
    floor_price_micro: u64,
    step_bps: u16,
    target_kind: u8,
) {
    if target_kind != GENESIS_TARGET_PREDICTION {
        init_bucket_tick_grid(tick_prices, floor_price_micro, step_bps);
        return;
    }
    tick_prices.fill(0);
    let cap = PREDICTION_PROB_SCALE_MICRO;
    let mut px = floor_price_micro.clamp(1, cap);
    let mut b = 0usize;
    while b < GENESIS_HISTOGRAM_BUCKETS {
        tick_prices[b] = px;
        if px >= cap {
            break;
        }
        let next_px_u128 = mul_div_u128_ceil(px as u128, 10_000u128 + step_bps as u128, 10_000);
        let next_px = u64::try_from(next_px_u128).unwrap_or(cap).min(cap);
        px = if next_px <= px {
            px.saturating_add(1).min(cap)
        } else {
            next_px
        };
        b += 1;
    }
}

/// Map `max_price_micro` to the highest bucket index `0..127` with `tick_prices[b] <= max_price_micro`.
/// Returns `None` when `tick_prices[0] == 0` or `max_price_micro < tick_prices[0]`.
#[inline]
pub fn find_bucket_idx(
    tick_prices: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    max_price_micro: u64,
) -> Option<u8> {
    if tick_prices[0] == 0 || max_price_micro < tick_prices[0] {
        return None;
    }
    let mut best = 0u8;
    let mut b = 0usize;
    while b < GENESIS_HISTOGRAM_BUCKETS {
        if tick_prices[b] > 0 && tick_prices[b] <= max_price_micro {
            best = b as u8;
        }
        b += 1;
    }
    Some(best)
}

/// Target-aware bucket lookup: returns `None` (`BUCKET_IDX_BELOW_FLOOR`) when
/// `target_kind == GENESIS_TARGET_PREDICTION && max_price_micro > PREDICTION_PROB_SCALE_MICRO`
/// (invalid >$1.00 prediction bid), otherwise delegates to `find_bucket_idx`.
#[inline]
pub fn find_bucket_idx_for_target(
    tick_prices: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    max_price_micro: u64,
    target_kind: u8,
) -> Option<u8> {
    if target_kind == GENESIS_TARGET_PREDICTION && max_price_micro > PREDICTION_PROB_SCALE_MICRO {
        return None;
    }
    find_bucket_idx(tick_prices, max_price_micro)
}

/// Checked deterministic `O(128)` Walrasian uniform clearing solver over an ascending 128-bucket
/// demand histogram (`price_histogram_usdc`). Rejects any `u128 -> u64` overflow with `MathOverflow`.
#[inline(never)]
pub fn solve_uniform_clearing_buckets_checked(
    tick_prices: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    demand_usdc: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    supply_lots: u64,
    floor_price_micro: u64,
) -> StructuredResult<UniformClearSummary> {
    let floor = floor_price_micro.max(1);
    if supply_lots == 0 {
        return Ok(UniformClearSummary {
            clearing_price_micro: floor,
            ..UniformClearSummary::default()
        });
    }

    let mut cum_budget: u128 = 0;
    let mut clearing_price: u64 = floor;
    let mut cleared_full = false;
    let mut any_demand = false;

    let mut b = GENESIS_HISTOGRAM_BUCKETS;
    while b > 0 {
        b -= 1;
        let d = demand_usdc[b];
        let p_hi = tick_prices[b];
        if d == 0 || p_hi < floor {
            continue;
        }
        any_demand = true;

        // Find next lower active bucket price (or floor)
        let mut p_lo = floor;
        let mut nb = b;
        while nb > 0 {
            nb -= 1;
            if demand_usdc[nb] > 0 && tick_prices[nb] >= floor {
                p_lo = tick_prices[nb];
                break;
            }
        }

        cum_budget = cum_budget
            .checked_add(d as u128)
            .ok_or(StructuredError::MathOverflow)?;
        let p_eq = div_u128_floor(cum_budget, supply_lots as u128);
        if ((p_lo as u128)..=(p_hi as u128)).contains(&p_eq) {
            clearing_price = checked_u128_to_u64(p_eq)?.max(floor);
            cleared_full = true;
            break;
        }
        if p_eq > (p_hi as u128) {
            clearing_price = p_hi.max(floor);
            cleared_full = true;
            break;
        }
    }

    if !any_demand {
        return Ok(UniformClearSummary {
            clearing_price_micro: floor,
            ..UniformClearSummary::default()
        });
    }

    if !cleared_full {
        let p_eq = div_u128_floor(cum_budget, supply_lots as u128);
        clearing_price = checked_u128_to_u64(p_eq)?.max(floor);
    }

    let mut strict_budget: u128 = 0;
    let mut marginal_budget: u128 = 0;
    let mut idx = 0usize;
    while idx < GENESIS_HISTOGRAM_BUCKETS {
        let d = demand_usdc[idx] as u128;
        let px = tick_prices[idx];
        if d > 0 && px >= floor {
            if px > clearing_price {
                strict_budget = strict_budget
                    .checked_add(d)
                    .ok_or(StructuredError::MathOverflow)?;
            } else if px == clearing_price {
                marginal_budget = marginal_budget
                    .checked_add(d)
                    .ok_or(StructuredError::MathOverflow)?;
            }
        }
        idx += 1;
    }

    let strict_lots = div_u128_floor(strict_budget, clearing_price as u128);
    let (strict_fill_bps, marginal_fill_bps) = if strict_lots >= (supply_lots as u128) {
        let s_bps = mul_div_u128_floor(supply_lots as u128, 10_000, strict_lots);
        (checked_u128_to_u64(s_bps)?, 0u64)
    } else if marginal_budget > 0 {
        let rem_lots = (supply_lots as u128).saturating_sub(strict_lots);
        let marg_lots = div_u128_floor(marginal_budget, clearing_price as u128);
        let m_bps = if marg_lots > 0 {
            mul_div_u128_floor(rem_lots, 10_000, marg_lots).min(10_000)
        } else {
            0
        };
        (10_000u64, checked_u128_to_u64(m_bps)?)
    } else {
        (10_000u64, 0u64)
    };

    let mut total_allocated_lots: u64 = 0;
    let mut total_raised_usdc_micro: u64 = 0;
    idx = 0;
    while idx < GENESIS_HISTOGRAM_BUCKETS {
        let d = demand_usdc[idx];
        let px = tick_prices[idx];
        if d > 0 && px >= floor {
            let ratio_bps = if px > clearing_price {
                strict_fill_bps
            } else if px == clearing_price {
                marginal_fill_bps
            } else {
                0
            };
            if ratio_bps > 0 {
                let spent =
                    checked_u128_to_u64(mul_div_u128_floor(d as u128, ratio_bps as u128, 10_000))?;
                let lots =
                    checked_u128_to_u64(div_u128_floor(spent as u128, clearing_price as u128))?;
                let actual_spent = checked_u128_to_u64(
                    (lots as u128)
                        .checked_mul(clearing_price as u128)
                        .ok_or(StructuredError::MathOverflow)?,
                )?;
                total_allocated_lots = total_allocated_lots
                    .checked_add(lots)
                    .ok_or(StructuredError::MathOverflow)?;
                total_raised_usdc_micro = total_raised_usdc_micro
                    .checked_add(actual_spent)
                    .ok_or(StructuredError::MathOverflow)?;
            }
        }
        idx += 1;
    }

    Ok(UniformClearSummary {
        clearing_price_micro: clearing_price,
        strict_fill_bps,
        marginal_fill_bps,
        total_allocated_lots,
        total_raised_usdc_micro,
    })
}

/// Deterministic `O(128)` Walrasian uniform clearing solver over an ascending 128-bucket
/// demand histogram (`price_histogram_usdc`). Zero heap allocation.
#[inline(never)]
pub fn solve_uniform_clearing_buckets(
    tick_prices: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    demand_usdc: &[u64; GENESIS_HISTOGRAM_BUCKETS],
    supply_lots: u64,
    floor_price_micro: u64,
) -> UniformClearSummary {
    solve_uniform_clearing_buckets_checked(tick_prices, demand_usdc, supply_lots, floor_price_micro)
        .unwrap_or(UniformClearSummary {
            clearing_price_micro: floor_price_micro.max(1),
            ..UniformClearSummary::default()
        })
}

/// Exact slice-based Walrasian uniform clearer for batch reveals (`<= N` items, zero heap).
/// `fills_out` must have length `>= bids.len()`.
#[inline(never)]
pub fn solve_uniform_clearing_slice(
    bids: &[ClearBidInput],
    supply_lots: u64,
    floor_price_micro: u64,
    fills_out: &mut [ClearBidFill],
) -> StructuredResult<UniformClearSummary> {
    if fills_out.len() < bids.len() {
        return Err(StructuredError::PayloadTooShort);
    }
    let floor = floor_price_micro.max(1);
    let mut i = 0usize;
    while i < bids.len() {
        fills_out[i] = ClearBidFill {
            bid_seq: bids[i].bid_seq,
            allocated_lots: 0,
            spent_usdc_micro: 0,
            refund_usdc_micro: bids[i].escrow_usdc_micro,
        };
        i += 1;
    }

    if supply_lots == 0 || bids.is_empty() {
        return Ok(UniformClearSummary {
            clearing_price_micro: floor,
            ..UniformClearSummary::default()
        });
    }

    // Iterate distinct descending candidate price levels without heap allocation.
    let mut prev_high: Option<u64> = None;
    let mut cum_budget: u128 = 0;
    let mut clearing_price = floor;
    let mut cleared_full = false;
    let mut any_eligible = false;

    loop {
        let mut cur_hi = 0u64;
        let mut found = false;
        let mut k = 0usize;
        while k < bids.len() {
            let b = &bids[k];
            let below_prev = match prev_high {
                Some(ph) => b.max_price_micro < ph,
                None => true,
            };
            if b.escrow_usdc_micro > 0
                && b.max_price_micro >= floor
                && below_prev
                && (!found || b.max_price_micro > cur_hi)
            {
                cur_hi = b.max_price_micro;
                found = true;
            }
            k += 1;
        }
        if !found {
            break;
        }
        any_eligible = true;

        // Add all bids at price `cur_hi`
        k = 0;
        while k < bids.len() {
            let b = &bids[k];
            if b.escrow_usdc_micro > 0 && b.max_price_micro == cur_hi {
                cum_budget = cum_budget
                    .checked_add(b.escrow_usdc_micro as u128)
                    .ok_or(StructuredError::MathOverflow)?;
            }
            k += 1;
        }

        // Next lower eligible price
        let mut p_lo = floor;
        k = 0;
        while k < bids.len() {
            let b = &bids[k];
            if b.escrow_usdc_micro > 0
                && b.max_price_micro >= floor
                && b.max_price_micro < cur_hi
                && b.max_price_micro > p_lo
            {
                p_lo = b.max_price_micro;
            }
            k += 1;
        }

        let p_eq = div_u128_floor(cum_budget, supply_lots as u128);
        if ((p_lo as u128)..=(cur_hi as u128)).contains(&p_eq) {
            clearing_price = checked_u128_to_u64(p_eq)?.max(floor);
            cleared_full = true;
            break;
        }
        if p_eq > (cur_hi as u128) {
            clearing_price = cur_hi.max(floor);
            cleared_full = true;
            break;
        }
        prev_high = Some(cur_hi);
    }

    if !any_eligible {
        return Ok(UniformClearSummary {
            clearing_price_micro: floor,
            ..UniformClearSummary::default()
        });
    }
    if !cleared_full {
        let p_eq = div_u128_floor(cum_budget, supply_lots as u128);
        clearing_price = checked_u128_to_u64(p_eq)?.max(floor);
    }

    let mut strict_budget: u128 = 0;
    let mut marginal_budget: u128 = 0;
    i = 0;
    while i < bids.len() {
        let b = &bids[i];
        if b.escrow_usdc_micro > 0 && b.max_price_micro >= floor {
            if b.max_price_micro > clearing_price {
                strict_budget = strict_budget
                    .checked_add(b.escrow_usdc_micro as u128)
                    .ok_or(StructuredError::MathOverflow)?;
            } else if b.max_price_micro == clearing_price {
                marginal_budget = marginal_budget
                    .checked_add(b.escrow_usdc_micro as u128)
                    .ok_or(StructuredError::MathOverflow)?;
            }
        }
        i += 1;
    }

    let strict_lots = div_u128_floor(strict_budget, clearing_price as u128);
    let (strict_fill_bps, marginal_fill_bps) = if strict_lots >= (supply_lots as u128) {
        let s_bps = mul_div_u128_floor(supply_lots as u128, 10_000, strict_lots);
        (checked_u128_to_u64(s_bps)?, 0u64)
    } else if marginal_budget > 0 {
        let rem_lots = (supply_lots as u128).saturating_sub(strict_lots);
        let marg_lots = div_u128_floor(marginal_budget, clearing_price as u128);
        let m_bps = if marg_lots > 0 {
            mul_div_u128_floor(rem_lots, 10_000, marg_lots).min(10_000)
        } else {
            0
        };
        (10_000u64, checked_u128_to_u64(m_bps)?)
    } else {
        (10_000u64, 0u64)
    };

    let mut total_allocated_lots: u64 = 0;
    let mut total_raised_usdc_micro: u64 = 0;
    i = 0;
    while i < bids.len() {
        let b = &bids[i];
        if b.escrow_usdc_micro > 0 && b.max_price_micro >= floor {
            let ratio_bps = if b.max_price_micro > clearing_price {
                strict_fill_bps
            } else if b.max_price_micro == clearing_price {
                marginal_fill_bps
            } else {
                0
            };
            if ratio_bps > 0 {
                let spent = checked_u128_to_u64(mul_div_u128_floor(
                    b.escrow_usdc_micro as u128,
                    ratio_bps as u128,
                    10_000,
                ))?;
                let lots =
                    checked_u128_to_u64(div_u128_floor(spent as u128, clearing_price as u128))?;
                let actual_spent = lots
                    .checked_mul(clearing_price)
                    .ok_or(StructuredError::MathOverflow)?;
                fills_out[i].allocated_lots = lots;
                fills_out[i].spent_usdc_micro = actual_spent;
                fills_out[i].refund_usdc_micro = b.escrow_usdc_micro.saturating_sub(actual_spent);
                total_allocated_lots = total_allocated_lots
                    .checked_add(lots)
                    .ok_or(StructuredError::MathOverflow)?;
                total_raised_usdc_micro = total_raised_usdc_micro
                    .checked_add(actual_spent)
                    .ok_or(StructuredError::MathOverflow)?;
            }
        }
        i += 1;
    }

    Ok(UniformClearSummary {
        clearing_price_micro: clearing_price,
        strict_fill_bps,
        marginal_fill_bps,
        total_allocated_lots,
        total_raised_usdc_micro,
    })
}

/// Evaluate Phase 1 Organic Quorum (`actual cleared >= organic_quorum_micro`, NEVER padded escrow)
/// at live `current_slot >= vrf_close_slot`, anchoring a non-overlapping slot schedule:
/// - `challenge_end_slot = current_slot + DEFAULT_CHALLENGE_WINDOW_SLOTS`
/// - `p2_end_slot = challenge_end_slot + 400` (`20 epochs x 20 slots`)
/// - `p2_reveal_end_slot = p2_end_slot + min_slot_delay + DEFAULT_REVEAL_GRACE_SLOTS`
/// - `vest_end_slot = p2_reveal_end_slot + orig_vest_slots`
///
/// Computes the 20%/80% skew-isolated slice of `auctionable_supply_lots()` with `<= 45%` elastic
/// pull-forward and locks the global `(p1_clearing_price_micro, p1_strict_fill_bps, p1_marginal_fill_bps)`.
#[inline(never)]
pub fn evaluate_p1_quorum_and_supply_at_slot(
    auction: &mut FairGenesisAuction,
    vrf_close_slot: u64,
    current_slot: u64,
) -> StructuredResult<UniformClearSummary> {
    if auction.phase != GENESIS_PHASE_P1_OPEN {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    if !(auction.w_min_slot..=auction.w_max_slot).contains(&vrf_close_slot)
        || current_slot < vrf_close_slot
    {
        return Err(StructuredError::InvalidGenesisPhase);
    }

    let auctionable_supply = auction.auctionable_supply_lots();
    let base_p1_supply = checked_u128_to_u64(mul_div_u128_floor(
        auctionable_supply as u128,
        P1_BASE_SUPPLY_BPS as u128,
        10_000,
    ))?;

    let mut summary = solve_uniform_clearing_buckets_checked(
        &auction.bucket_tick_prices_micro,
        &auction.price_histogram_usdc,
        base_p1_supply,
        auction.anchor_floor_price_micro,
    )?;

    let old_reveal_end = auction.effective_p2_reveal_end_slot();
    let orig_vest_slots = if auction.vest_slots > 0 {
        auction.vest_slots
    } else {
        auction.vest_end_slot.saturating_sub(old_reveal_end)
    };

    let challenge_end_slot = current_slot
        .checked_add(DEFAULT_CHALLENGE_WINDOW_SLOTS)
        .ok_or(StructuredError::MathOverflow)?;
    let extra_p1_delay = auction
        .min_slot_delay
        .saturating_sub(DEFAULT_CHALLENGE_WINDOW_SLOTS);
    let p2_end_slot = challenge_end_slot
        .checked_add(extra_p1_delay)
        .and_then(|v| v.checked_add(400))
        .ok_or(StructuredError::MathOverflow)?;
    let p2_reveal_end_slot = p2_end_slot
        .checked_add(auction.min_slot_delay)
        .and_then(|v| v.checked_add(DEFAULT_REVEAL_GRACE_SLOTS))
        .ok_or(StructuredError::MathOverflow)?;
    let vest_end_slot = p2_reveal_end_slot
        .checked_add(orig_vest_slots)
        .ok_or(StructuredError::MathOverflow)?;

    auction.p1_close_slot = vrf_close_slot;
    auction.challenge_end_slot = challenge_end_slot;
    auction.p2_end_slot = p2_end_slot;
    auction.p2_reveal_end_slot = p2_reveal_end_slot;
    auction.vest_end_slot = vest_end_slot;

    if summary.total_raised_usdc_micro < auction.organic_quorum_micro {
        // Stealth-starved Phase 1: auto-extend sealed into Phase 2!
        auction.p1_quorum_met = 0;
        auction.p1_supply_lots = 0;
        auction.p2_supply_lots = auctionable_supply;
        auction.p1_clearing_price_micro = 0;
        auction.p1_strict_fill_bps = 0;
        auction.p1_marginal_fill_bps = 0;
        auction.phase = GENESIS_PHASE_P1_CHALLENGE;
        return Ok(summary);
    }

    // Organic quorum met: apply elastic pull-forward strictly capped at <= 45% of auctionable supply.
    let threshold_2_2x = mul_div_u128_floor(auction.organic_quorum_micro as u128, 22, 10);
    let mut eff_p1_supply = base_p1_supply;
    if (summary.total_raised_usdc_micro as u128) > threshold_2_2x
        && auction.organic_quorum_micro > 0
    {
        let denom_1_5x = mul_div_u128_floor(auction.organic_quorum_micro as u128, 15, 10).max(1);
        let pull_ratio_bps =
            mul_div_u128_floor(summary.total_raised_usdc_micro as u128, 10_000, denom_1_5x)
                .min(22_500);
        let max_p1_lots = mul_div_u128_floor(
            auctionable_supply as u128,
            P1_MAX_PULL_FORWARD_BPS as u128,
            10_000,
        );
        let pulled = mul_div_u128_floor(base_p1_supply as u128, pull_ratio_bps, 10_000);
        eff_p1_supply = checked_u128_to_u64(pulled.min(max_p1_lots))?;
        summary = solve_uniform_clearing_buckets_checked(
            &auction.bucket_tick_prices_micro,
            &auction.price_histogram_usdc,
            eff_p1_supply,
            auction.anchor_floor_price_micro,
        )?;
    }

    auction.p1_quorum_met = 1;
    auction.p1_supply_lots = eff_p1_supply;
    auction.p2_supply_lots = auctionable_supply.saturating_sub(eff_p1_supply);
    auction.p1_clearing_price_micro = summary.clearing_price_micro;
    auction.p1_strict_fill_bps =
        u16::try_from(summary.strict_fill_bps).map_err(|_| StructuredError::MathOverflow)?;
    auction.p1_marginal_fill_bps =
        u16::try_from(summary.marginal_fill_bps).map_err(|_| StructuredError::MathOverflow)?;
    auction.last_clearing_price_micro = summary.clearing_price_micro;
    auction.phase = GENESIS_PHASE_P1_CHALLENGE;

    Ok(summary)
}

/// Evaluate Phase 1 Organic Quorum assuming `current_slot == vrf_close_slot`.
#[inline(never)]
pub fn evaluate_p1_quorum_and_supply(
    auction: &mut FairGenesisAuction,
    vrf_close_slot: u64,
) -> StructuredResult<UniformClearSummary> {
    evaluate_p1_quorum_and_supply_at_slot(auction, vrf_close_slot, vrf_close_slot)
}

/// Lock the global Phase 2 / Fallback clearing price and fill ratios over the full accumulated
/// `auction.price_histogram_usdc` (`0` cherry-picking across batches).
#[inline(never)]
pub fn lock_p2_global_clearing(
    auction: &mut FairGenesisAuction,
) -> StructuredResult<UniformClearSummary> {
    if auction.phase != GENESIS_PHASE_P2_CCA && auction.phase != GENESIS_PHASE_TEE_FALLBACK_REVEAL {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let p2_cleared_so_far = auction
        .allocated_supply_lots
        .saturating_sub(auction.p1_cleared_lots);
    let remaining_p2_supply = auction
        .auctionable_supply_lots()
        .saturating_sub(auction.allocated_supply_lots)
        .min(auction.p2_supply_lots.saturating_sub(p2_cleared_so_far));

    let summary = solve_uniform_clearing_buckets_checked(
        &auction.bucket_tick_prices_micro,
        &auction.price_histogram_usdc,
        remaining_p2_supply,
        auction.anchor_floor_price_micro,
    )?;

    auction.p2_clearing_price_micro = summary.clearing_price_micro;
    auction.p2_strict_fill_bps =
        u16::try_from(summary.strict_fill_bps).map_err(|_| StructuredError::MathOverflow)?;
    auction.p2_marginal_fill_bps =
        u16::try_from(summary.marginal_fill_bps).map_err(|_| StructuredError::MathOverflow)?;
    auction.p2_clearing_locked = 1;
    if summary.total_allocated_lots > 0 {
        auction.last_clearing_price_micro = summary.clearing_price_micro;
    }

    let ep_idx = (auction.current_p2_epoch as usize).min(GENESIS_P2_EPOCHS - 1);
    auction.epoch_clearing_prices[ep_idx] = summary.clearing_price_micro;
    Ok(summary)
}

/// Step one sequential Phase 2 CCA epoch (`0..GENESIS_P2_EPOCHS`) using the accumulated
/// `p2_epoch_demand_usdc[ep]` and global `price_histogram_usdc` without prematurely allocating
/// individual receipts (eliminating 1-bid floor sweeps).
#[inline(never)]
pub fn step_p2_cca_epoch_from_histogram(
    auction: &mut FairGenesisAuction,
) -> StructuredResult<P2EpochClearOutcome> {
    if auction.phase != GENESIS_PHASE_P2_CCA && auction.phase != GENESIS_PHASE_TEE_FALLBACK_REVEAL {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let ep = auction.current_p2_epoch as usize;
    if ep >= GENESIS_P2_EPOCHS {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let p2_cleared_so_far = auction
        .allocated_supply_lots
        .saturating_sub(auction.p1_cleared_lots);
    let remaining_p2_supply = auction
        .auctionable_supply_lots()
        .saturating_sub(auction.allocated_supply_lots)
        .min(auction.p2_supply_lots.saturating_sub(p2_cleared_so_far));
    let remaining_epochs = (GENESIS_P2_EPOCHS - ep) as u64;
    let epoch_supply = if remaining_epochs <= 1 {
        remaining_p2_supply
    } else {
        checked_u128_to_u64(div_u128_floor(
            remaining_p2_supply as u128,
            remaining_epochs as u128,
        ))?
    };

    let ep_demand = auction.p2_epoch_demand_usdc[ep];
    let eff_price = if ep_demand > 0 && remaining_p2_supply > 0 {
        let hist_summary = solve_uniform_clearing_buckets_checked(
            &auction.bucket_tick_prices_micro,
            &auction.price_histogram_usdc,
            remaining_p2_supply,
            auction.anchor_floor_price_micro,
        )?;
        let demand_implied = if epoch_supply > 0 {
            checked_u128_to_u64(div_u128_floor(ep_demand as u128, epoch_supply as u128))?
                .max(auction.anchor_floor_price_micro)
        } else {
            auction.anchor_floor_price_micro
        };
        if hist_summary.total_allocated_lots > 0 {
            hist_summary.clearing_price_micro
        } else {
            demand_implied
        }
    } else {
        auction
            .last_clearing_price_micro
            .max(auction.anchor_floor_price_micro)
    };

    let p2_fee_usdc_micro = checked_u128_to_u64(mul_div_u128_ceil(
        ep_demand as u128,
        auction.p2_fee_bps as u128,
        10_000,
    ))?;
    let net_proceeds_usdc_micro = ep_demand.saturating_sub(p2_fee_usdc_micro);

    auction.epoch_clearing_prices[ep] = eff_price;
    auction.current_p2_epoch = (ep + 1) as u8;
    auction.last_clearing_price_micro = eff_price;

    Ok(P2EpochClearOutcome {
        epoch_idx: ep as u8,
        epoch_supply_lots: epoch_supply,
        clearing_price_micro: eff_price,
        allocated_lots: 0,
        gross_raised_usdc_micro: ep_demand,
        p2_fee_usdc_micro,
        net_proceeds_usdc_micro,
    })
}

/// Clear the next sequential Phase 2 CCA epoch (`0..GENESIS_P2_EPOCHS`), dividing remaining
/// unallocated P2 supply evenly across remaining epochs (so unsold lots roll forward cleanly
/// and epoch 19 clears 100% of remaining P2 supply). Records clearing price, allocated lots,
/// gross raised USDC, and computes the `p2_fee_bps` (`50 bps`) Phase 2 fee routed to POL.
#[inline(never)]
pub fn clear_p2_cca_epoch(
    auction: &mut FairGenesisAuction,
    bids: &[ClearBidInput],
    fills_out: &mut [ClearBidFill],
) -> StructuredResult<P2EpochClearOutcome> {
    if auction.phase != GENESIS_PHASE_P2_CCA && auction.phase != GENESIS_PHASE_TEE_FALLBACK_REVEAL {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let ep = auction.current_p2_epoch as usize;
    if ep >= GENESIS_P2_EPOCHS {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let p2_cleared_so_far = auction
        .allocated_supply_lots
        .saturating_sub(auction.p1_cleared_lots);
    let remaining_p2_supply = auction
        .auctionable_supply_lots()
        .saturating_sub(auction.allocated_supply_lots)
        .min(auction.p2_supply_lots.saturating_sub(p2_cleared_so_far));
    let remaining_epochs = (GENESIS_P2_EPOCHS - ep) as u64;
    let epoch_supply = if remaining_epochs <= 1 {
        remaining_p2_supply
    } else {
        checked_u128_to_u64(div_u128_floor(
            remaining_p2_supply as u128,
            remaining_epochs as u128,
        ))?
    };

    let summary = solve_uniform_clearing_slice(
        bids,
        epoch_supply,
        auction.anchor_floor_price_micro,
        fills_out,
    )?;

    let p2_fee_usdc_micro = checked_u128_to_u64(mul_div_u128_ceil(
        summary.total_raised_usdc_micro as u128,
        auction.p2_fee_bps as u128,
        10_000,
    ))?;
    let net_proceeds_usdc_micro = summary
        .total_raised_usdc_micro
        .saturating_sub(p2_fee_usdc_micro);

    let eff_price = if summary.total_allocated_lots > 0 {
        summary.clearing_price_micro
    } else {
        auction
            .last_clearing_price_micro
            .max(auction.anchor_floor_price_micro)
    };
    auction.epoch_clearing_prices[ep] = eff_price;
    auction.epoch_allocated_lots[ep] = summary.total_allocated_lots;
    auction.epoch_raised_usdc[ep] = summary.total_raised_usdc_micro;
    auction.current_p2_epoch = (ep + 1) as u8;
    auction.last_clearing_price_micro = eff_price;

    Ok(P2EpochClearOutcome {
        epoch_idx: ep as u8,
        epoch_supply_lots: epoch_supply,
        clearing_price_micro: eff_price,
        allocated_lots: summary.total_allocated_lots,
        gross_raised_usdc_micro: summary.total_raised_usdc_micro,
        p2_fee_usdc_micro,
        net_proceeds_usdc_micro,
    })
}

/// Handle Phase 1 clearing/rollover on a `GenesisBidReceipt`:
/// - When `filled_lots > 0`: lock allocated lots in custody (`BID_STATUS_CUSTODY_LOCKED`,
///   `BID_PHASE_1`), zero `receipt.escrow_usdc_micro`, credit `unspent` to
///   `receipt.refund_usdc_micro`, and return `unspent` for immediate SPL refund (without
///   polluting `p2_epoch_demand_usdc`).
/// - When `filled_lots == 0` (completely outbid): keep `receipt.status = BID_STATUS_COMMITTED`
///   and `receipt.escrow_usdc_micro` intact for P2 `0x8D`, roll `unspent / 20` evenly into
///   `p2_epoch_demand_usdc`, and return `0`.
#[inline]
pub fn rollover_unspent_p1_to_p2(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
    filled_lots: u64,
    spent_usdc_micro: u64,
    p1_clearing_price_micro: u64,
) -> u64 {
    let unspent = receipt.escrow_usdc_micro.saturating_sub(spent_usdc_micro);
    if filled_lots > 0 {
        receipt.allocated_lots = receipt.allocated_lots.saturating_add(filled_lots);
        receipt.entry_price_micro = p1_clearing_price_micro;
        receipt.status = BID_STATUS_CUSTODY_LOCKED;
        receipt.phase_filled = BID_PHASE_1;
        receipt.escrow_usdc_micro = 0;
        receipt.refund_usdc_micro = receipt.refund_usdc_micro.saturating_add(unspent);
        auction.allocated_supply_lots = auction.allocated_supply_lots.saturating_add(filled_lots);
        auction.p1_cleared_lots = auction.p1_cleared_lots.saturating_add(filled_lots);
        auction.total_cleared_usdc_micro = auction
            .total_cleared_usdc_micro
            .saturating_add(spent_usdc_micro);
        auction.total_escrowed_usdc_micro =
            auction.total_escrowed_usdc_micro.saturating_sub(unspent);
        return unspent;
    }

    receipt.status = BID_STATUS_COMMITTED;
    if unspent > 0 {
        let (per_epoch_u128, rem_u128) = div_u128_rem(unspent as u128, GENESIS_P2_EPOCHS as u128);
        let per_epoch = u64::try_from(per_epoch_u128).unwrap_or(0);
        let rem = u64::try_from(rem_u128).unwrap_or(0);
        let mut e = 0usize;
        while e < GENESIS_P2_EPOCHS {
            auction.p2_epoch_demand_usdc[e] =
                auction.p2_epoch_demand_usdc[e].saturating_add(per_epoch);
            e += 1;
        }
        auction.p2_epoch_demand_usdc[0] = auction.p2_epoch_demand_usdc[0].saturating_add(rem);
        receipt.phase_filled = BID_PHASE_ROLLED_P2;
    }
    0
}

/// Quadratic cancel penalty in `[50..=500 bps]`: `50 + 450 * t^2` for `t in [0, 1]`.
/// Rejects cancellations once `current_slot >= w_min_slot`.
#[inline(never)]
pub fn compute_cancel_penalty_bps(
    current_slot: u64,
    start_slot: u64,
    w_min_slot: u64,
) -> StructuredResult<u16> {
    if current_slot >= w_min_slot {
        return Err(StructuredError::CancelWindowClosed);
    }
    let elapsed = current_slot.saturating_sub(start_slot);
    let window = w_min_slot.saturating_sub(start_slot).max(1);
    let t_bps = mul_div_u128_floor(elapsed as u128, 10_000, window as u128).min(10_000);
    let t_sq = mul_div_u128_floor(t_bps, t_bps, 10_000); // [0..10_000]
    let extra = mul_div_u128_floor(
        CANCEL_MAX_PENALTY_BPS.saturating_sub(CANCEL_MIN_PENALTY_BPS) as u128,
        t_sq,
        10_000,
    );
    let extra_u64 = checked_u128_to_u64(extra)?;
    let pen = CANCEL_MIN_PENALTY_BPS
        .checked_add(extra_u64)
        .ok_or(StructuredError::MathOverflow)?;
    u16::try_from(pen).map_err(|_| StructuredError::MathOverflow)
}

/// Refund an unrevealed `BID_STATUS_COMMITTED` receipt on a `GENESIS_PHASE_SETTLED` auction,
/// routing `NON_REVEAL_PENALTY_BPS` (`10%`, rounded up) to `pol_usdc_micro` and returning the
/// remaining `(refund_micro, penalty_micro)`.
#[inline(never)]
pub fn refund_unrevealed_settled_bid_receipt(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
) -> StructuredResult<(u64, u64)> {
    if auction.phase != GENESIS_PHASE_SETTLED || receipt.status != BID_STATUS_COMMITTED {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let escrow = receipt.escrow_usdc_micro;
    let penalty_micro = checked_u128_to_u64(mul_div_u128_ceil(
        escrow as u128,
        NON_REVEAL_PENALTY_BPS as u128,
        10_000,
    ))?;
    let refund_micro = escrow.saturating_sub(penalty_micro);

    auction.total_escrowed_usdc_micro = auction.total_escrowed_usdc_micro.saturating_sub(escrow);
    auction.pol_usdc_micro = auction
        .pol_usdc_micro
        .checked_add(penalty_micro)
        .ok_or(StructuredError::MathOverflow)?;
    auction.cancelled_count = auction.cancelled_count.saturating_add(1);
    receipt.refund_usdc_micro = receipt
        .refund_usdc_micro
        .checked_add(refund_micro)
        .ok_or(StructuredError::MathOverflow)?;
    receipt.escrow_usdc_micro = 0;
    receipt.status = BID_STATUS_REFUNDED;

    Ok((refund_micro, penalty_micro))
}

/// Apply a quadratic cancel penalty in `GENESIS_PHASE_P1_OPEN` (or delegate to
/// `refund_unrevealed_settled_bid_receipt` when `auction.phase == GENESIS_PHASE_SETTLED`),
/// routing the penalty to `pol_usdc_micro`.
#[inline(never)]
pub fn apply_cancel_genesis_bid(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
    current_slot: u64,
) -> StructuredResult<(u64, u64)> {
    if auction.phase == GENESIS_PHASE_SETTLED {
        return refund_unrevealed_settled_bid_receipt(auction, receipt);
    }
    if auction.phase != GENESIS_PHASE_P1_OPEN {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    if receipt.status != BID_STATUS_COMMITTED {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let penalty_bps =
        compute_cancel_penalty_bps(current_slot, auction.start_slot, auction.w_min_slot)?;
    let penalty_micro = checked_u128_to_u64(mul_div_u128_ceil(
        receipt.escrow_usdc_micro as u128,
        penalty_bps as u128,
        10_000,
    ))?;
    let refund_micro = receipt.escrow_usdc_micro.saturating_sub(penalty_micro);

    auction.total_escrowed_usdc_micro = auction
        .total_escrowed_usdc_micro
        .saturating_sub(receipt.escrow_usdc_micro);
    auction.pol_usdc_micro = auction
        .pol_usdc_micro
        .checked_add(penalty_micro)
        .ok_or(StructuredError::MathOverflow)?;
    auction.cancelled_count = auction.cancelled_count.saturating_add(1);
    receipt.refund_usdc_micro = refund_micro;
    receipt.escrow_usdc_micro = 0;
    receipt.status = BID_STATUS_CANCELLED;

    Ok((refund_micro, penalty_micro))
}

/// Compute domain-separated SHA-256 bid commit hash.
#[inline(never)]
pub fn compute_bid_commit_hash(
    auction_pubkey: &[u8; 32],
    bidder: &[u8; 32],
    bid_seq: u32,
    max_price_micro: u64,
    escrow_usdc_micro: u64,
    salt: &[u8; 32],
) -> [u8; 32] {
    let seq_b = bid_seq.to_le_bytes();
    let px_b = max_price_micro.to_le_bytes();
    let esc_b = escrow_usdc_micro.to_le_bytes();
    sha256_slices(&[
        GENESIS_BID_DOMAIN,
        auction_pubkey,
        bidder,
        &seq_b,
        &px_b,
        &esc_b,
        salt,
    ])
}

/// Append a bid commitment to the sequential `commit_chain_hash`.
#[inline(never)]
pub fn advance_commit_chain_hash(
    prev_chain_hash: &[u8; 32],
    bid_seq: u32,
    escrow_usdc_micro: u64,
    bid_commit: &[u8; 32],
) -> [u8; 32] {
    let seq_b = bid_seq.to_le_bytes();
    let esc_b = escrow_usdc_micro.to_le_bytes();
    sha256_slices(&[prev_chain_hash, &seq_b, &esc_b, bid_commit])
}

/// Enforce `min_slot_delay` and verify `sha256` reveal preimage against `GenesisBidReceipt.bid_commit`.
#[inline(never)]
pub fn verify_reveal_preimage_and_delay(
    auction: &FairGenesisAuction,
    receipt: &GenesisBidReceipt,
    current_slot: u64,
    auction_pubkey: &[u8; 32],
    max_price_micro: u64,
    salt: &[u8; 32],
) -> StructuredResult<()> {
    if current_slot < receipt.commit_slot.saturating_add(auction.min_slot_delay) {
        return Err(StructuredError::SlotDelayNotElapsed);
    }
    let computed = compute_bid_commit_hash(
        auction_pubkey,
        &receipt.bidder,
        receipt.bid_seq,
        max_price_micro,
        receipt.escrow_usdc_micro,
        salt,
    );
    if computed != receipt.bid_commit {
        return Err(StructuredError::InvalidCommitPreimage);
    }
    Ok(())
}

/// Compute Sum-Tree Augmented Merkle leaf hash
/// (`H(domain || bidder || bid_seq || bucket_idx || escrow || commit)`).
#[inline(never)]
pub fn sum_tree_leaf_hash(
    bidder: &[u8; 32],
    bid_seq: u32,
    bucket_idx: u8,
    escrow_usdc_micro: u64,
    bid_commit: &[u8; 32],
) -> [u8; 32] {
    let seq_b = bid_seq.to_le_bytes();
    let bucket_b = [bucket_idx];
    let esc_b = escrow_usdc_micro.to_le_bytes();
    sha256_slices(&[
        SUM_TREE_LEAF_DOMAIN,
        bidder,
        &seq_b,
        &bucket_b,
        &esc_b,
        bid_commit,
    ])
}

/// Compute Sum-Tree Augmented Merkle internal node hash committing to child counts & escrow sums.
#[inline(never)]
pub fn sum_tree_node_hash(
    left_hash: &[u8; 32],
    left_count: u32,
    left_sum: u64,
    right_hash: &[u8; 32],
    right_count: u32,
    right_sum: u64,
) -> [u8; 32] {
    let lc = left_count.to_le_bytes();
    let ls = left_sum.to_le_bytes();
    let rc = right_count.to_le_bytes();
    let rs = right_sum.to_le_bytes();
    sha256_slices(&[
        SUM_TREE_NODE_DOMAIN,
        left_hash,
        &lc,
        &ls,
        right_hash,
        &rc,
        &rs,
    ])
}

/// Verify a Sum-Tree Augmented Merkle inclusion proof for an arbitrary leaf tuple
/// `(leaf_hash, leaf_count, leaf_sum)` against `(root_hash, root_count, root_sum)`.
/// Uses checked addition (`false` on overflow) and requires `idx == 0` after the loop so high
/// bits of `leaf_index >= 2^depth` cannot alias.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_sum_tree_raw_leaf_inclusion(
    root_hash: &[u8; 32],
    root_count: u32,
    root_sum: u64,
    leaf_hash: &[u8; 32],
    leaf_count: u32,
    leaf_sum: u64,
    siblings: &[SumTreeSibling],
    leaf_index: u32,
) -> bool {
    let mut cur_hash = *leaf_hash;
    let mut cur_count: u32 = leaf_count;
    let mut cur_sum: u64 = leaf_sum;
    let mut idx = leaf_index;

    let mut level = 0usize;
    while level < siblings.len() {
        let sib = &siblings[level];
        let sib_count = sib.count;
        let sib_sum = sib.sum_usdc_micro;
        if (idx & 1) == 0 {
            cur_hash =
                sum_tree_node_hash(&cur_hash, cur_count, cur_sum, &sib.hash, sib_count, sib_sum);
        } else {
            cur_hash =
                sum_tree_node_hash(&sib.hash, sib_count, sib_sum, &cur_hash, cur_count, cur_sum);
        }
        cur_count = match cur_count.checked_add(sib_count) {
            Some(v) => v,
            None => return false,
        };
        cur_sum = match cur_sum.checked_add(sib_sum) {
            Some(v) => v,
            None => return false,
        };
        idx >>= 1;
        level += 1;
    }

    idx == 0 && &cur_hash == root_hash && cur_count == root_count && cur_sum == root_sum
}

/// Verify a Sum-Tree Augmented Merkle inclusion proof against `(root_hash, root_count, root_sum)`
/// for an active (`leaf_count = 1`) bid leaf.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_sum_tree_inclusion(
    root_hash: &[u8; 32],
    root_count: u32,
    root_sum: u64,
    bidder: &[u8; 32],
    bid_seq: u32,
    bucket_idx: u8,
    escrow_usdc_micro: u64,
    bid_commit: &[u8; 32],
    siblings: &[SumTreeSibling],
    leaf_index: u32,
) -> bool {
    let leaf_hash =
        sum_tree_leaf_hash(bidder, bid_seq, bucket_idx, escrow_usdc_micro, bid_commit);
    verify_sum_tree_raw_leaf_inclusion(
        root_hash,
        root_count,
        root_sum,
        &leaf_hash,
        1,
        escrow_usdc_micro,
        siblings,
        leaf_index,
    )
}

/// Verify and execute a `0x8C ChallengeTeeSettlement` fraud proof during the 50-slot challenge window
/// with explicit `claimed_leaf_count` and optional `receipt`.
/// Succeeds (and slashes 100% of `tee_bond_micro` -> 50% bounty / 50% POL, rolling 100% of
/// auctionable supply into `p2_supply_lots` and zeroing `price_histogram_usdc`) if:
/// - `mode == 0`: `root_bid_count != active_bids` or `root_total_escrow_micro != total_escrowed_usdc_micro`
/// - `mode == 1`: At canonical `leaf_index == receipt.bid_seq` for an active receipt, EITHER
///   `claimed_leaf_count != 1` (e.g., dummy `(count = 0, sum = 0)` leaf verified via
///   `verify_sum_tree_raw_leaf_inclusion` with `leaf_hash = claimed_commit`), OR `claimed_leaf_count == 1`
///   and the TEE's Sum-Tree leaf commits to a contradicting `(bidder, bid_seq, escrow, bid_commit)`
///   or invalid `bucket_idx` (neither `< 128` nor `BUCKET_IDX_BELOW_FLOOR`)
/// - `mode == 2`: Challenger reveals `(max_price_micro, salt)` matching `receipt.bid_commit` and
///   proves the TEE placed `receipt` at canonical `leaf_index == receipt.bid_seq` in
///   `claimed_bucket_idx` where
///   `find_bucket_idx(&bucket_tick_prices_micro, max_price_micro).unwrap_or(BUCKET_IDX_BELOW_FLOOR) != claimed_bucket_idx`
/// - `mode == 3`: Phantom or cancelled leaf fraud with `claimed_leaf_count > 0 || claimed_escrow_micro > 0`:
///   Case A (`leaf_index >= p1_end_bid_seq`) or Case B (`receipt.status == BID_STATUS_CANCELLED && leaf_index == receipt.bid_seq`)
///   verified via `verify_sum_tree_raw_leaf_inclusion(leaf_hash = claimed_commit)`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn evaluate_tee_omission_challenge_with_count(
    auction: &mut FairGenesisAuction,
    auction_pubkey: &[u8; 32],
    receipt: Option<&GenesisBidReceipt>,
    current_slot: u64,
    mode: u8,
    claimed_bidder: &[u8; 32],
    claimed_bid_seq: u32,
    claimed_bucket_idx: u8,
    claimed_leaf_count: u8,
    claimed_escrow_micro: u64,
    claimed_commit: &[u8; 32],
    reveal_preimage: Option<(u64, &[u8; 32])>,
    siblings: &[SumTreeSibling],
    leaf_index: u32,
) -> StructuredResult<TeeChallengeOutcome> {
    if auction.tee_slashed != 0 {
        return Err(StructuredError::TeeAlreadySlashed);
    }
    if auction.phase != GENESIS_PHASE_P1_CHALLENGE {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    if current_slot >= auction.challenge_end_slot {
        return Err(StructuredError::ChallengeWindowExpired);
    }

    let expected_escrow_u128_for = |r: &GenesisBidReceipt| -> StructuredResult<u128> {
        if r.status == BID_STATUS_CUSTODY_LOCKED {
            (r.allocated_lots as u128)
                .checked_mul(r.entry_price_micro as u128)
                .and_then(|v| v.checked_add(r.refund_usdc_micro as u128))
                .and_then(|v| v.checked_add(r.escrow_usdc_micro as u128))
                .ok_or(StructuredError::MathOverflow)
        } else {
            Ok(r.escrow_usdc_micro as u128)
        }
    };

    let active_bids = auction.bid_count.saturating_sub(auction.cancelled_count);
    let p1_bound = if auction.p1_end_bid_seq > 0 {
        auction.p1_end_bid_seq
    } else {
        auction.bid_count
    };
    let expected_depth = canonical_sum_tree_depth(p1_bound);
    let depth_canonical =
        p1_bound <= (1u32 << MAX_MERKLE_DEPTH) && siblings.len() == expected_depth;

    let fraud_proven = if mode == 0 {
        auction.root_bid_count != active_bids
            || auction.root_total_escrow_micro != auction.total_escrowed_usdc_micro
    } else if !depth_canonical {
        false
    } else if mode == 1 {
        let Some(receipt) = receipt else {
            return Err(StructuredError::InvalidMerkleChallenge);
        };
        if (receipt.status != BID_STATUS_COMMITTED && receipt.status != BID_STATUS_CUSTODY_LOCKED)
            || leaf_index != receipt.bid_seq
        {
            return Err(StructuredError::InvalidMerkleChallenge);
        }
        let expected_escrow_u128 = expected_escrow_u128_for(receipt)?;
        if claimed_leaf_count != 1 {
            // Active receipt has expected leaf_count == 1; a canonical-depth raw proof for any
            // leaf_count != 1 (e.g. dummy count == 0) immediately proves omission even for H_fake!
            verify_sum_tree_raw_leaf_inclusion(
                &auction.sum_tree_root,
                auction.root_bid_count,
                auction.root_total_escrow_micro,
                claimed_commit,
                claimed_leaf_count as u32,
                claimed_escrow_micro,
                siblings,
                leaf_index,
            )
        } else {
            let raw_wrong_escrow = (claimed_escrow_micro as u128) != expected_escrow_u128
                && verify_sum_tree_raw_leaf_inclusion(
                    &auction.sum_tree_root,
                    auction.root_bid_count,
                    auction.root_total_escrow_micro,
                    claimed_commit,
                    1,
                    claimed_escrow_micro,
                    siblings,
                    leaf_index,
                );
            if raw_wrong_escrow {
                true
            } else {
                let branch_valid = verify_sum_tree_inclusion(
                    &auction.sum_tree_root,
                    auction.root_bid_count,
                    auction.root_total_escrow_micro,
                    claimed_bidder,
                    claimed_bid_seq,
                    claimed_bucket_idx,
                    claimed_escrow_micro,
                    claimed_commit,
                    siblings,
                    leaf_index,
                );
                let bucket_invalid = (claimed_bucket_idx as usize) >= GENESIS_HISTOGRAM_BUCKETS
                    && claimed_bucket_idx != BUCKET_IDX_BELOW_FLOOR;
                let leaf_contradicts_receipt = claimed_bidder != &receipt.bidder
                    || claimed_bid_seq != receipt.bid_seq
                    || (claimed_escrow_micro as u128) != expected_escrow_u128
                    || claimed_commit != &receipt.bid_commit
                    || bucket_invalid;
                branch_valid && leaf_contradicts_receipt
            }
        }
    } else if mode == 2 {
        let Some(receipt) = receipt else {
            return Err(StructuredError::InvalidMerkleChallenge);
        };
        if (receipt.status != BID_STATUS_COMMITTED && receipt.status != BID_STATUS_CUSTODY_LOCKED)
            || leaf_index != receipt.bid_seq
        {
            return Err(StructuredError::InvalidMerkleChallenge);
        }
        let Some((max_price_micro, salt)) = reveal_preimage else {
            return Err(StructuredError::InvalidMerkleChallenge);
        };
        let expected_escrow_u128 = expected_escrow_u128_for(receipt)?;
        let expected_escrow = checked_u128_to_u64(expected_escrow_u128)?;
        let computed = compute_bid_commit_hash(
            auction_pubkey,
            &receipt.bidder,
            receipt.bid_seq,
            max_price_micro,
            expected_escrow,
            salt,
        );
        if computed != receipt.bid_commit {
            return Err(StructuredError::InvalidCommitPreimage);
        }
        let expected_bucket_idx = find_bucket_idx_for_target(
            &auction.bucket_tick_prices_micro,
            max_price_micro,
            auction.target_kind,
        )
        .unwrap_or(BUCKET_IDX_BELOW_FLOOR);
        let expected_leaf = sum_tree_leaf_hash(
            &receipt.bidder,
            receipt.bid_seq,
            expected_bucket_idx,
            expected_escrow,
            &receipt.bid_commit,
        );
        let structured_valid = claimed_bucket_idx != expected_bucket_idx && {
            let claimed_leaf = sum_tree_leaf_hash(
                &receipt.bidder,
                receipt.bid_seq,
                claimed_bucket_idx,
                expected_escrow,
                &receipt.bid_commit,
            );
            verify_sum_tree_raw_leaf_inclusion(
                &auction.sum_tree_root,
                auction.root_bid_count,
                auction.root_total_escrow_micro,
                &claimed_leaf,
                1,
                expected_escrow,
                siblings,
                leaf_index,
            )
        };
        let raw_valid = !structured_valid
            && claimed_commit != &expected_leaf
            && verify_sum_tree_raw_leaf_inclusion(
                &auction.sum_tree_root,
                auction.root_bid_count,
                auction.root_total_escrow_micro,
                claimed_commit,
                1,
                expected_escrow,
                siblings,
                leaf_index,
            );
        structured_valid || raw_valid
    } else if mode == 3 {
        if claimed_leaf_count == 0 && claimed_escrow_micro == 0 {
            return Err(StructuredError::InvalidMerkleChallenge);
        }
        let target_is_phantom_or_cancelled = if leaf_index >= p1_bound {
            true
        } else {
            let Some(receipt) = receipt else {
                return Err(StructuredError::InvalidMerkleChallenge);
            };
            receipt.status == BID_STATUS_CANCELLED && leaf_index == receipt.bid_seq
        };
        if !target_is_phantom_or_cancelled {
            return Err(StructuredError::InvalidMerkleChallenge);
        }
        verify_sum_tree_raw_leaf_inclusion(
            &auction.sum_tree_root,
            auction.root_bid_count,
            auction.root_total_escrow_micro,
            claimed_commit,
            claimed_leaf_count as u32,
            claimed_escrow_micro,
            siblings,
            leaf_index,
        )
    } else {
        return Err(StructuredError::InvalidMerkleChallenge);
    };

    if !fraud_proven {
        return Err(StructuredError::InvalidMerkleChallenge);
    }

    let bond = auction.tee_bond_micro;
    let bounty = bond / 2;
    let pol_add = bond.saturating_sub(bounty);

    auction.tee_bond_micro = 0;
    auction.tee_slashed = 1;
    auction.pol_usdc_micro = auction
        .pol_usdc_micro
        .checked_add(pol_add)
        .ok_or(StructuredError::MathOverflow)?;
    auction.p1_quorum_met = 0;
    auction.p1_supply_lots = 0;
    auction.p1_clearing_price_micro = 0;
    auction.p1_strict_fill_bps = 0;
    auction.p1_marginal_fill_bps = 0;
    auction.p2_supply_lots = auction.auctionable_supply_lots();
    auction.p2_clearing_locked = 0;
    auction.p2_clearing_price_micro = 0;
    auction.p2_strict_fill_bps = 0;
    auction.p2_marginal_fill_bps = 0;
    auction.price_histogram_usdc.fill(0);
    auction.phase = GENESIS_PHASE_TEE_FALLBACK_REVEAL;

    Ok(TeeChallengeOutcome {
        slashed_bond_micro: bond,
        challenger_bounty_micro: bounty,
        pol_addition_micro: pol_add,
    })
}

/// Verify and execute a `0x8C ChallengeTeeSettlement` fraud proof assuming `claimed_leaf_count = 1`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn evaluate_tee_omission_challenge(
    auction: &mut FairGenesisAuction,
    auction_pubkey: &[u8; 32],
    receipt: &GenesisBidReceipt,
    current_slot: u64,
    mode: u8,
    claimed_bidder: &[u8; 32],
    claimed_bid_seq: u32,
    claimed_bucket_idx: u8,
    claimed_escrow_micro: u64,
    claimed_commit: &[u8; 32],
    reveal_preimage: Option<(u64, &[u8; 32])>,
    siblings: &[SumTreeSibling],
    leaf_index: u32,
) -> StructuredResult<TeeChallengeOutcome> {
    evaluate_tee_omission_challenge_with_count(
        auction,
        auction_pubkey,
        Some(receipt),
        current_slot,
        mode,
        claimed_bidder,
        claimed_bid_seq,
        claimed_bucket_idx,
        1,
        claimed_escrow_micro,
        claimed_commit,
        reveal_preimage,
        siblings,
        leaf_index,
    )
}

/// Refund a single un-settled `GenesisBidReceipt` during an unmet-quorum abort (`100%` refund,
/// including any USDC already spent in P1/P2 clearing on `BID_STATUS_CUSTODY_LOCKED` receipts).
#[inline]
pub fn refund_aborted_bid_receipt(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
) -> StructuredResult<u64> {
    if auction.total_cleared_usdc_micro >= auction.organic_quorum_micro {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    if receipt.status != BID_STATUS_COMMITTED
        && receipt.status != BID_STATUS_REVEALED
        && receipt.status != BID_STATUS_CUSTODY_LOCKED
    {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let (spent_from_escrow, fee_from_pol) = if receipt.status == BID_STATUS_CUSTODY_LOCKED {
        let spent_u128 = (receipt.allocated_lots as u128)
            .checked_mul(receipt.entry_price_micro as u128)
            .ok_or(StructuredError::MathOverflow)?;
        let spent = checked_u128_to_u64(spent_u128)?;
        auction.allocated_supply_lots = auction
            .allocated_supply_lots
            .saturating_sub(receipt.allocated_lots);
        auction.total_cleared_usdc_micro = auction.total_cleared_usdc_micro.saturating_sub(spent);
        if receipt.phase_filled == BID_PHASE_1 {
            auction.p1_cleared_lots = auction
                .p1_cleared_lots
                .saturating_sub(receipt.allocated_lots);
            (spent, 0u64)
        } else if receipt.phase_filled == BID_PHASE_2 {
            let p2_fee = checked_u128_to_u64(mul_div_u128_ceil(
                spent as u128,
                auction.p2_fee_bps as u128,
                10_000,
            ))?;
            auction.pol_usdc_micro = auction.pol_usdc_micro.saturating_sub(p2_fee);
            (spent, p2_fee)
        } else {
            (spent, 0u64)
        }
    } else {
        if receipt.status == BID_STATUS_COMMITTED {
            auction.cancelled_count = auction.cancelled_count.saturating_add(1);
        } else if receipt.status == BID_STATUS_REVEALED {
            auction.p2_revealed_pending_settle =
                auction.p2_revealed_pending_settle.saturating_sub(1);
        }
        (0u64, 0u64)
    };
    let escrow_dec = receipt
        .escrow_usdc_micro
        .checked_add(spent_from_escrow)
        .ok_or(StructuredError::MathOverflow)?;
    let refund = escrow_dec
        .checked_add(fee_from_pol)
        .ok_or(StructuredError::MathOverflow)?;
    auction.total_escrowed_usdc_micro = auction.total_escrowed_usdc_micro.saturating_sub(escrow_dec);
    receipt.refund_usdc_micro = receipt
        .refund_usdc_micro
        .checked_add(refund)
        .ok_or(StructuredError::MathOverflow)?;
    receipt.escrow_usdc_micro = 0;
    receipt.allocated_lots = 0;
    receipt.status = BID_STATUS_REFUNDED;
    Ok(refund)
}

/// Abort an auction if total cleared USDC failed to reach `organic_quorum_micro` (`100%` refund)
/// after `p2_end_slot`, disallowing uninitialized, `P1_OPEN` (which must go through offline TEE
/// timeout slashing first), or already-settled auctions while allowing multi-batch refunds across
/// `GENESIS_PHASE_ABORTED`.
#[inline]
pub fn abort_if_quorum_unmet(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
    current_slot: u64,
) -> StructuredResult<u64> {
    if auction.phase == GENESIS_PHASE_INIT
        || auction.phase == GENESIS_PHASE_P1_OPEN
        || auction.phase == GENESIS_PHASE_SETTLED
        || current_slot < auction.p2_end_slot
    {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    let refund = refund_aborted_bid_receipt(auction, receipt)?;
    auction.phase = GENESIS_PHASE_ABORTED;
    Ok(refund)
}

/// Checked progressive profit-only anti-flip skim (`20%` on `(1.0x..=1.5x]`, `65%` `> 1.5x`,
/// `0%` on stop-losses where `gross_proceeds_micro <= cost_basis_micro`).
#[inline(never)]
pub fn compute_profit_only_skim_micro_checked(
    gross_proceeds_micro: u64,
    cost_basis_micro: u64,
    skim_tier1_bps: u16,
    skim_tier2_bps: u16,
) -> StructuredResult<u64> {
    if skim_tier1_bps > 10_000 || skim_tier2_bps > 10_000 {
        return Err(StructuredError::InvalidTemplateConfig);
    }
    if gross_proceeds_micro <= cost_basis_micro || cost_basis_micro == 0 {
        return Ok(0);
    }
    let tier1_cap = mul_div_u128_floor(cost_basis_micro as u128, 15_000, 10_000);
    let gross = gross_proceeds_micro as u128;
    let cost = cost_basis_micro as u128;
    let tier1_profit = gross.min(tier1_cap).saturating_sub(cost);
    let tier2_profit = gross.saturating_sub(tier1_cap);
    let skim1 = mul_div_u128_ceil(tier1_profit, skim_tier1_bps as u128, 10_000);
    let skim2 = mul_div_u128_ceil(tier2_profit, skim_tier2_bps as u128, 10_000);
    let total = skim1
        .checked_add(skim2)
        .ok_or(StructuredError::MathOverflow)?
        .min(gross.saturating_sub(cost));
    checked_u128_to_u64(total)
}

/// Progressive profit-only anti-flip skim (`20%` on `(1.0x..=1.5x]`, `65%` `> 1.5x`, `0%` on losses).
#[inline(never)]
pub fn compute_profit_only_skim_micro(
    gross_proceeds_micro: u64,
    cost_basis_micro: u64,
    skim_tier1_bps: u16,
    skim_tier2_bps: u16,
) -> u64 {
    compute_profit_only_skim_micro_checked(
        gross_proceeds_micro,
        cost_basis_micro,
        skim_tier1_bps,
        skim_tier2_bps,
    )
    .unwrap_or(0)
}

/// Sell custody-locked unvested `allocated_lots` into the canonical constant-product POL AMM
/// (`0x8E EarlySellGenesisAllocation`), retaining the progressive profit-only skim inside POL,
/// rejecting dust sells with `net_payout == 0` (`InsufficientPolLiquidity`), and enforcing
/// `net_payout >= min_usdc_out_micro` (`SlippageExceeded`) BEFORE mutating any state.
#[inline(never)]
pub fn execute_pol_early_sell_with_min_out(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
    lots_to_sell: u64,
    min_usdc_out_micro: u64,
) -> StructuredResult<EarlySellOutcome> {
    if lots_to_sell == 0 || lots_to_sell > receipt.allocated_lots {
        return Err(StructuredError::InsufficientShares);
    }
    if auction.pol_usdc_micro == 0 || auction.pol_token_lots == 0 {
        return Err(StructuredError::InsufficientPolLiquidity);
    }

    let old_u = auction.pol_usdc_micro as u128;
    let old_t = auction.pol_token_lots as u128;
    let new_t = old_t
        .checked_add(lots_to_sell as u128)
        .ok_or(StructuredError::MathOverflow)?;
    let new_t_u64 = checked_u128_to_u64(new_t)?;
    // Round new_u UP so invariant k = u * t never decreases!
    let new_u = mul_div_u128_ceil(old_u, old_t, new_t);
    let new_u_u64 = checked_u128_to_u64(new_u)?;
    let raw_out = checked_u128_to_u64(old_u.saturating_sub(new_u))?;
    let fee_usdc = checked_u128_to_u64(mul_div_u128_ceil(
        raw_out as u128,
        auction.p2_fee_bps as u128,
        10_000,
    ))?;
    let gross_usdc = raw_out.saturating_sub(fee_usdc);

    let cost_basis_u128 = (lots_to_sell as u128)
        .checked_mul(receipt.entry_price_micro as u128)
        .ok_or(StructuredError::MathOverflow)?;
    let cost_basis_micro = checked_u128_to_u64(cost_basis_u128)?;

    let profit_skim = compute_profit_only_skim_micro_checked(
        gross_usdc,
        cost_basis_micro,
        auction.skim_tier1_bps,
        auction.skim_tier2_bps,
    )?;
    let net_payout = gross_usdc.saturating_sub(profit_skim);
    if net_payout == 0 {
        return Err(StructuredError::InsufficientPolLiquidity);
    }
    if net_payout < min_usdc_out_micro {
        return Err(StructuredError::SlippageExceeded);
    }

    // Fee and profit-only skim stay inside POL!
    let next_pol_usdc = new_u_u64
        .checked_add(fee_usdc)
        .and_then(|v| v.checked_add(profit_skim))
        .ok_or(StructuredError::MathOverflow)?;
    auction.pol_token_lots = new_t_u64;
    auction.pol_usdc_micro = next_pol_usdc;

    receipt.allocated_lots = receipt.allocated_lots.saturating_sub(lots_to_sell);
    if receipt.allocated_lots == 0 {
        receipt.status = BID_STATUS_EARLY_EXITED_POL;
    }

    Ok(EarlySellOutcome {
        gross_usdc_micro: gross_usdc,
        fee_usdc_micro: fee_usdc,
        profit_skim_usdc_micro: profit_skim,
        net_payout_usdc_micro: net_payout,
    })
}

/// Sell custody-locked unvested `allocated_lots` into the canonical constant-product POL AMM
/// with `min_usdc_out_micro = 0`.
#[inline(never)]
pub fn execute_pol_early_sell(
    auction: &mut FairGenesisAuction,
    receipt: &mut GenesisBidReceipt,
    lots_to_sell: u64,
) -> StructuredResult<EarlySellOutcome> {
    execute_pol_early_sell_with_min_out(auction, receipt, lots_to_sell, 0)
}

/// Claim an unslashed `tee_bond_micro` after the auction reaches a terminal phase
/// (`GENESIS_PHASE_SETTLED` or `GENESIS_PHASE_ABORTED`), zeroing `auction.tee_bond_micro`.
#[inline(never)]
pub fn claim_unslashed_tee_bond(auction: &mut FairGenesisAuction) -> StructuredResult<u64> {
    if auction.phase != GENESIS_PHASE_SETTLED && auction.phase != GENESIS_PHASE_ABORTED {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    if auction.tee_slashed != 0 {
        return Err(StructuredError::TeeAlreadySlashed);
    }
    if auction.tee_bond_micro == 0 {
        return Err(StructuredError::InsufficientShares);
    }
    let bond = auction.tee_bond_micro;
    auction.tee_bond_micro = 0;
    Ok(bond)
}

/// Claim an unslashed `tee_bond_micro` strictly after `auction.challenge_end_slot` once the
/// auction has reached a terminal phase (`GENESIS_PHASE_SETTLED` or `GENESIS_PHASE_ABORTED`).
/// Requires `auction.challenge_end_slot > 0` so an unclosed `P1_OPEN` auction can never reclaim
/// `tee_bond_micro` without passing through `0x8B` + the 50-slot challenge window.
#[inline(never)]
pub fn claim_unslashed_tee_bond_at_slot(
    auction: &mut FairGenesisAuction,
    current_slot: u64,
) -> StructuredResult<u64> {
    if auction.challenge_end_slot == 0 || current_slot <= auction.challenge_end_slot {
        return Err(StructuredError::InvalidGenesisPhase);
    }
    claim_unslashed_tee_bond(auction)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::{
        GENESIS_TARGET_PERP, GENESIS_TARGET_PREDICTION, GENESIS_TARGET_SPOT,
        GENESIS_TARGET_STRUCTURED_NOTE,
    };
    use crate::{DISC_FAIR_GENESIS_AUCTION, DISC_GENESIS_BID_RECEIPT};
    use bytemuck::Zeroable;
    use std::boxed::Box;

    #[test]
    fn test_4asset_target_kinds_prediction_prob_and_structured_bookbuild() {
        assert!(is_valid_genesis_target_kind(GENESIS_TARGET_SPOT));
        assert!(is_valid_genesis_target_kind(GENESIS_TARGET_PERP));
        assert!(is_valid_genesis_target_kind(GENESIS_TARGET_PREDICTION));
        assert!(is_valid_genesis_target_kind(GENESIS_TARGET_STRUCTURED_NOTE));
        assert!(!is_valid_genesis_target_kind(4));
        assert!(!is_valid_genesis_target_kind(u8::MAX));

        // Prediction opening probability vector p* in [100, 9_900] bps
        assert_eq!(derive_prediction_opening_prob_bps(500_000, 100_000), 5_000);
        assert_eq!(derive_prediction_opening_prob_bps(625_000, 100_000), 6_250);
        assert_eq!(derive_prediction_opening_prob_bps(5_000, 100_000), 100); // lower clamp 1%
        assert_eq!(derive_prediction_opening_prob_bps(995_000, 100_000), 9_900); // upper clamp 99%
        assert_eq!(
            derive_prediction_opening_prob_bps(1_500_000, 100_000),
            9_900
        );
        // Zero clearing price falls back to anchor floor
        assert_eq!(derive_prediction_opening_prob_bps(0, 350_000), 3_500);
        assert_eq!(derive_prediction_opening_prob_bps(0, 0), 100);

        // Structured Note sealed bookbuilding allocation & spread bps
        let (shares_at_par, spread_par) =
            compute_structured_bookbuild_allocation(1_000_000, 1_000_000, 500_000_000_000).unwrap();
        assert_eq!(shares_at_par, 500_000_000_000);
        assert_eq!(spread_par, 0);

        let (shares_disc, spread_disc) =
            compute_structured_bookbuild_allocation(992_400, 1_000_000, 496_200_000_000).unwrap();
        assert_eq!(shares_disc, 500_000_000_000);
        assert_eq!(spread_disc, 76); // 0.76% discount below par

        let (shares_prem, spread_prem) =
            compute_structured_bookbuild_allocation(1_050_000, 1_000_000, 105_000_000_000).unwrap();
        assert_eq!(shares_prem, 100_000_000_000);
        assert_eq!(spread_prem, 500); // 5.00% premium above anchor

        assert_eq!(
            compute_structured_bookbuild_allocation(0, 1_000_000, 1_000_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
        assert_eq!(
            compute_structured_bookbuild_allocation(1_000_000, 0, 1_000_000),
            Err(StructuredError::InvalidTemplateConfig)
        );
    }

    #[test]
    fn test_full_20_epoch_p2_cca_and_elastic_pull_forward_cap() {
        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
        auc.auction_id = 42;
        auc.target_kind = GENESIS_TARGET_PERP;
        auc.total_supply_lots = 1_000_000;
        auc.anchor_floor_price_micro = 20_000;
        auc.organic_quorum_micro = 22_000_000_000; // $22k
        auc.start_slot = 1_000;
        auc.w_min_slot = 1_150;
        auc.w_max_slot = 1_270;
        auc.p1_fee_bps = P1_DEFAULT_FEE_BPS;
        auc.p2_fee_bps = P2_DEFAULT_FEE_BPS;
        auc.phase = GENESIS_PHASE_P1_OPEN;
        init_bucket_tick_grid(&mut auc.bucket_tick_prices_micro, 20_000, 250);

        // Massive P1 demand at $0.40/lot (200k base lots * ~$0.40 = ~$80k > 3.375x quorum)
        // triggers elastic pull-forward strictly capped at 45% (450,000 lots)
        let b_high = find_bucket_idx(&auc.bucket_tick_prices_micro, 400_000).unwrap();
        auc.price_histogram_usdc[b_high as usize] = 200_000_000_000; // $200k (> 9x quorum)
        let p1 = evaluate_p1_quorum_and_supply(&mut auc, 1_200).unwrap();
        assert_eq!(auc.p1_quorum_met, 1);
        assert_eq!(auc.p1_supply_lots, 450_000);
        assert_eq!(auc.p2_supply_lots, 550_000);
        assert!(p1.total_raised_usdc_micro >= auc.organic_quorum_micro);

        // Simulate P1 clearing full 450,000 lots and transitioning to P2_CCA
        auc.allocated_supply_lots = 450_000;
        auc.p1_cleared_lots = 450_000;
        auc.phase = GENESIS_PHASE_P2_CCA;

        let mut total_p2_lots = 0u64;
        let mut total_p2_fees = 0u64;
        for ep in 0..GENESIS_P2_EPOCHS {
            let bid = ClearBidInput {
                bid_seq: ep as u32,
                escrow_usdc_micro: 2_750_000_000, // $2,750 per epoch @ $0.10 = 27,500 lots
                max_price_micro: 100_000,
            };
            let mut fills = [ClearBidFill::default(); 1];
            let out = clear_p2_cca_epoch(&mut auc, &[bid], &mut fills).unwrap();
            assert_eq!(out.epoch_idx, ep as u8);
            assert_eq!(out.epoch_supply_lots, 27_500);
            assert_eq!(out.allocated_lots, 27_500);
            assert_eq!(out.clearing_price_micro, 100_000);
            assert_eq!(out.gross_raised_usdc_micro, 2_750_000_000);
            // 50 bps fee on $2,750 = $13.75 (13_750_000 micro-USDC)
            assert_eq!(out.p2_fee_usdc_micro, 13_750_000);
            assert_eq!(
                out.p2_fee_usdc_micro + out.net_proceeds_usdc_micro,
                out.gross_raised_usdc_micro
            );
            assert_eq!(auc.epoch_clearing_prices[ep], 100_000);
            assert_eq!(auc.epoch_allocated_lots[ep], 27_500);
            assert_eq!(auc.epoch_raised_usdc[ep], 2_750_000_000);
            auc.allocated_supply_lots += out.allocated_lots;
            auc.total_cleared_usdc_micro += out.gross_raised_usdc_micro;
            total_p2_lots += out.allocated_lots;
            total_p2_fees += out.p2_fee_usdc_micro;
        }
        assert_eq!(auc.current_p2_epoch, GENESIS_P2_EPOCHS as u8);
        assert_eq!(total_p2_lots, 550_000);
        assert_eq!(auc.allocated_supply_lots, auc.total_supply_lots);
        assert_eq!(total_p2_fees, 275_000_000);

        // 21st epoch must be rejected
        let mut fills = [ClearBidFill::default(); 1];
        assert_eq!(
            clear_p2_cca_epoch(&mut auc, &[], &mut fills),
            Err(StructuredError::InvalidGenesisPhase)
        );
    }

    #[test]
    fn test_profit_only_skim_tiers_and_pol_stop_loss_vs_windfall() {
        // Stop-loss (0.75x): 0% skim
        assert_eq!(
            compute_profit_only_skim_micro_checked(750_000, 1_000_000, 2_000, 6_500).unwrap(),
            0
        );
        // Breakeven (1.0x): 0% skim
        assert_eq!(
            compute_profit_only_skim_micro_checked(1_000_000, 1_000_000, 2_000, 6_500).unwrap(),
            0
        );
        // 1.25x profit (+250k): 20% tier-1 skim = 50k
        assert_eq!(
            compute_profit_only_skim_micro_checked(1_250_000, 1_000_000, 2_000, 6_500).unwrap(),
            50_000
        );
        // 2.5x profit (+1.5M): 20% on first 500k (=100k) + 65% on next 1M (=650k) = 750k
        assert_eq!(
            compute_profit_only_skim_micro_checked(2_500_000, 1_000_000, 2_000, 6_500).unwrap(),
            750_000
        );
        // Invalid > 10_000 bps skim rejected
        assert_eq!(
            compute_profit_only_skim_micro_checked(2_000_000, 1_000_000, 10_001, 6_500),
            Err(StructuredError::InvalidTemplateConfig)
        );

        // POL early sell: stop-loss exits with 0% skim; 2.5x windfall pays 20%/65% skim to POL
        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
        auc.p2_fee_bps = P2_DEFAULT_FEE_BPS;
        auc.skim_tier1_bps = SKIM_TIER1_DEFAULT_BPS;
        auc.skim_tier2_bps = SKIM_TIER2_DEFAULT_BPS;
        auc.pol_usdc_micro = 100_000_000_000; // $100k
        auc.pol_token_lots = 1_000_000; // $0.10 implied spot

        // Stop-loss bidder (entry $0.20, exits @ ~$0.10 -> 0% skim)
        let mut r_loss = GenesisBidReceipt::zeroed();
        r_loss.discriminator = DISC_GENESIS_BID_RECEIPT;
        r_loss.allocated_lots = 10_000;
        r_loss.entry_price_micro = 200_000;
        let out_loss = execute_pol_early_sell(&mut auc, &mut r_loss, 10_000).unwrap();
        assert_eq!(out_loss.profit_skim_usdc_micro, 0);
        assert_eq!(out_loss.net_payout_usdc_micro, out_loss.gross_usdc_micro);

        // Windfall sniper (entry $0.03, exits @ ~$0.10 > 3x -> tier1 + tier2 skim routed to POL)
        let mut r_win = GenesisBidReceipt::zeroed();
        r_win.discriminator = DISC_GENESIS_BID_RECEIPT;
        r_win.allocated_lots = 10_000;
        r_win.entry_price_micro = 30_000;
        let pol_before = auc.pol_usdc_micro;
        let out_win = execute_pol_early_sell(&mut auc, &mut r_win, 10_000).unwrap();
        assert!(out_win.profit_skim_usdc_micro > 0);
        assert_eq!(
            out_win.net_payout_usdc_micro + out_win.profit_skim_usdc_micro,
            out_win.gross_usdc_micro
        );
        assert_eq!(pol_before - out_win.net_payout_usdc_micro, auc.pol_usdc_micro);
    }

    #[test]
    fn test_checked_u128_to_u64_overflow_rejections() {
        assert_eq!(checked_u128_to_u64(u64::MAX as u128), Ok(u64::MAX));
        assert_eq!(
            checked_u128_to_u64((u64::MAX as u128) + 1),
            Err(StructuredError::MathOverflow)
        );

        // Structured bookbuilding shares overflow when cleared_usdc * 1_000_000 / 1 > u64::MAX
        assert_eq!(
            compute_structured_bookbuild_allocation(1, 1_000_000, u64::MAX),
            Err(StructuredError::MathOverflow)
        );

        // Slice clearing rejects overflow when total raised USDC exceeds u64::MAX
        let half_plus = (u64::MAX / 2) + 100;
        let huge_bids = [
            ClearBidInput {
                bid_seq: 0,
                escrow_usdc_micro: u64::MAX,
                max_price_micro: half_plus,
            },
            ClearBidInput {
                bid_seq: 1,
                escrow_usdc_micro: u64::MAX,
                max_price_micro: half_plus,
            },
        ];
        let mut fills = [ClearBidFill::default(); 2];
        assert_eq!(
            solve_uniform_clearing_slice(&huge_bids, 2, 1, &mut fills),
            Err(StructuredError::MathOverflow)
        );

        // Bucket clearing checked solver also rejects total raised USDC overflow
        let mut ticks = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        let mut demand = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        ticks[0] = half_plus;
        ticks[1] = half_plus + 100;
        demand[0] = u64::MAX;
        demand[1] = u64::MAX;
        assert_eq!(
            solve_uniform_clearing_buckets_checked(&ticks, &demand, 2, 1),
            Err(StructuredError::MathOverflow)
        );

        // POL early sell rejects pol_token_lots overflow and cost_basis overflow
        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.pol_usdc_micro = 1_000_000;
        auc.pol_token_lots = u64::MAX;
        let mut rec = GenesisBidReceipt::zeroed();
        rec.allocated_lots = 10;
        rec.entry_price_micro = 1_000;
        assert_eq!(
            execute_pol_early_sell(&mut auc, &mut rec, 1),
            Err(StructuredError::MathOverflow)
        );

        auc.pol_token_lots = 1_000;
        rec.allocated_lots = u64::MAX;
        rec.entry_price_micro = 1_000;
        assert_eq!(
            execute_pol_early_sell(&mut auc, &mut rec, u64::MAX / 2),
            Err(StructuredError::MathOverflow)
        );
    }

    #[test]
    fn test_stage2b_round1_core_invariants_p1_6_p2_1_p2_2_p2_3() {
        // [P2-1]: find_bucket_idx returns None on uninitialized ticks or below-floor price
        let empty_ticks = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        assert_eq!(find_bucket_idx(&empty_ticks, 100_000), None);
        let mut pred_ticks = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        init_bucket_tick_grid_for_target(&mut pred_ticks, 50_000, 250, GENESIS_TARGET_PREDICTION);
        assert_eq!(find_bucket_idx(&pred_ticks, 49_999), None);
        assert_eq!(find_bucket_idx(&pred_ticks, 50_000), Some(0));
        for &px in &pred_ticks {
            assert!(px <= PREDICTION_PROB_SCALE_MICRO);
        }

        // [P1-6]: solve_uniform_clearing_buckets_checked accumulates actual_spent = lots * clearing_price
        let mut ticks = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        let mut demand = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        ticks[0] = 30_000;
        demand[0] = 100_000; // 3 lots @ 30_000 = 90_000 (10_000 dust excluded!)
        let sum = solve_uniform_clearing_buckets_checked(&ticks, &demand, 10, 30_000).unwrap();
        assert_eq!(sum.total_allocated_lots, 3);
        assert_eq!(sum.total_raised_usdc_micro, 90_000);

        // [P2-2]: verify_sum_tree_inclusion rejects high-bit leaf_index aliasing & sum overflow
        let bidder = [0x11u8; 32];
        let commit = [0x22u8; 32];
        let l0 = sum_tree_leaf_hash(&bidder, 0, 0, 1_000, &commit);
        let sib = [SumTreeSibling {
            hash: l0,
            count: 1,
            _pad: 0,
            sum_usdc_micro: 1_000,
        }];
        let root = sum_tree_node_hash(&l0, 1, 1_000, &l0, 1, 1_000);
        assert!(verify_sum_tree_inclusion(
            &root, 2, 2_000, &bidder, 0, 0, 1_000, &commit, &sib, 0
        ));
        // leaf_index = 2 has bit 0 == 0, bit 1 == 1 -> idx == 1 != 0 after depth-1 loop -> REJECTED!
        assert!(!verify_sum_tree_inclusion(
            &root, 2, 2_000, &bidder, 0, 0, 1_000, &commit, &sib, 2
        ));
        // u64::MAX sum overflow in sibling -> REJECTED!
        let ovf_sib = [SumTreeSibling {
            hash: l0,
            count: 1,
            _pad: 0,
            sum_usdc_micro: u64::MAX,
        }];
        let ovf_root = sum_tree_node_hash(&l0, 1, 1_000, &l0, 1, u64::MAX);
        assert!(!verify_sum_tree_inclusion(
            &ovf_root, 2, u64::MAX, &bidder, 0, 0, 1_000, &commit, &ovf_sib, 0
        ));

        // [P2-3]: dust sell yielding net_payout == 0 rejected without mutating receipt/POL,
        //         and min_usdc_out_micro slippage guard rejects without mutating state!
        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.pol_usdc_micro = 100;
        auc.pol_token_lots = 1_000_000;
        auc.p2_fee_bps = P2_DEFAULT_FEE_BPS;
        let mut rec = GenesisBidReceipt::zeroed();
        rec.allocated_lots = 10;
        rec.entry_price_micro = 1;
        assert_eq!(
            execute_pol_early_sell_with_min_out(&mut auc, &mut rec, 1, 0),
            Err(StructuredError::InsufficientPolLiquidity)
        );
        assert_eq!(rec.allocated_lots, 10);

        auc.pol_usdc_micro = 100_000_000;
        auc.pol_token_lots = 1_000;
        assert_eq!(
            execute_pol_early_sell_with_min_out(&mut auc, &mut rec, 10, u64::MAX),
            Err(StructuredError::SlippageExceeded)
        );
        assert_eq!(rec.allocated_lots, 10);
        assert_eq!(auc.pol_token_lots, 1_000);
    }

    #[test]
    fn test_stage2b_round2_core_invariants_below_floor_dummy_phantom_dust_and_bond() {
        // 1. [P0-2] BUCKET_IDX_BELOW_FLOOR prevents honest-TEE false slash in mode == 1 & mode == 2,
        //    while dishonest TEE placing below-floor bid in bucket 0 IS slashed!
        let auc_pk = [0x44u8; 32];
        let bidder = [0x11u8; 32];
        let salt = [0x77u8; 32];
        let esc = 5_000_000_000u64;
        let commit = compute_bid_commit_hash(&auc_pk, &bidder, 0, 10_000, esc, &salt); // $0.01 < $0.02 floor

        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
        auc.total_supply_lots = 1_000_000;
        auc.anchor_floor_price_micro = 20_000;
        auc.tee_bond_micro = 6_000_000_000;
        auc.challenge_end_slot = 1_250;
        auc.bid_count = 1;
        auc.p1_end_bid_seq = 1;
        auc.root_bid_count = 1;
        auc.total_escrowed_usdc_micro = esc;
        auc.root_total_escrow_micro = esc;
        auc.phase = GENESIS_PHASE_P1_CHALLENGE;
        init_bucket_tick_grid(&mut auc.bucket_tick_prices_micro, 20_000, 250);

        let mut rec = GenesisBidReceipt::zeroed();
        rec.discriminator = DISC_GENESIS_BID_RECEIPT;
        rec.bidder = bidder;
        rec.bid_commit = commit;
        rec.bid_seq = 0;
        rec.escrow_usdc_micro = esc;
        rec.status = BID_STATUS_COMMITTED;

        // Honest TEE assigns BUCKET_IDX_BELOW_FLOOR (0xFF)
        auc.sum_tree_root =
            sum_tree_leaf_hash(&bidder, 0, BUCKET_IDX_BELOW_FLOOR, esc, &commit);
        assert_eq!(
            evaluate_tee_omission_challenge(
                &mut auc,
                &auc_pk,
                &rec,
                1_220,
                1,
                &bidder,
                0,
                BUCKET_IDX_BELOW_FLOOR,
                esc,
                &commit,
                None,
                &[],
                0,
            ),
            Err(StructuredError::InvalidMerkleChallenge)
        );
        assert_eq!(
            evaluate_tee_omission_challenge(
                &mut auc,
                &auc_pk,
                &rec,
                1_220,
                2,
                &bidder,
                0,
                BUCKET_IDX_BELOW_FLOOR,
                esc,
                &commit,
                Some((10_000, &salt)),
                &[],
                0,
            ),
            Err(StructuredError::InvalidMerkleChallenge)
        );
        assert_eq!(auc.tee_slashed, 0);

        // Dishonest TEE places below-floor bid in bucket 0 -> mode == 2 SLASHES!
        auc.sum_tree_root = sum_tree_leaf_hash(&bidder, 0, 0, esc, &commit);
        let slash_bf = evaluate_tee_omission_challenge(
            &mut auc,
            &auc_pk,
            &rec,
            1_220,
            2,
            &bidder,
            0,
            0,
            esc,
            &commit,
            Some((10_000, &salt)),
            &[],
            0,
        )
        .unwrap();
        assert_eq!(slash_bf.challenger_bounty_micro, 3_000_000_000);

        // 2. [P0-3 / P1-1] Malicious TEE omits active bid 0 with (count = 0, sum = 0) dummy leaf
        //    and pads slot 3 (>= p1_end_bid_seq == 3, canonical depth == 2) with phantom (count = 1, sum = esc):
        //    BOTH mode == 1 (claimed_leaf_count = 0) AND mode == 3 (Case A phantom) SLASH TEE!
        let dummy_hash = [0u8; 32];
        let leaf1 = sum_tree_leaf_hash(&[0x22u8; 32], 1, 0, esc, &[0xBBu8; 32]);
        let phantom_hash = sum_tree_leaf_hash(&[0x99u8; 32], 3, 0, esc, &[0xCCu8; 32]);
        let n01 = sum_tree_node_hash(&dummy_hash, 0, 0, &leaf1, 1, esc);
        let n23 = sum_tree_node_hash(&dummy_hash, 0, 0, &phantom_hash, 1, esc);
        let root_omitted = sum_tree_node_hash(&n01, 1, esc, &n23, 1, esc);

        let mut auc_dummy = Box::new(FairGenesisAuction::zeroed());
        auc_dummy.discriminator = DISC_FAIR_GENESIS_AUCTION;
        auc_dummy.total_supply_lots = 1_000_000;
        auc_dummy.tee_bond_micro = 8_000_000_000;
        auc_dummy.challenge_end_slot = 1_250;
        auc_dummy.bid_count = 3;
        auc_dummy.cancelled_count = 1;
        auc_dummy.p1_end_bid_seq = 3;
        auc_dummy.root_bid_count = 2;
        auc_dummy.total_escrowed_usdc_micro = esc * 2;
        auc_dummy.root_total_escrow_micro = esc * 2;
        auc_dummy.sum_tree_root = root_omitted;
        auc_dummy.phase = GENESIS_PHASE_P1_CHALLENGE;

        let sibs_leaf0 = [
            SumTreeSibling {
                hash: leaf1,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            },
            SumTreeSibling {
                hash: n23,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            },
        ];
        assert!(verify_sum_tree_raw_leaf_inclusion(
            &root_omitted,
            2,
            esc * 2,
            &dummy_hash,
            0,
            0,
            &sibs_leaf0,
            0
        ));
        let mut auc_m1 = auc_dummy.clone();
        let out_m1 = evaluate_tee_omission_challenge_with_count(
            &mut auc_m1,
            &auc_pk,
            Some(&rec),
            1_220,
            1,
            &[0u8; 32],
            0,
            0,
            0, // claimed_leaf_count == 0 proves dummy omission!
            0,
            &dummy_hash,
            None,
            &sibs_leaf0,
            0,
        )
        .unwrap();
        assert_eq!(out_m1.challenger_bounty_micro, 4_000_000_000);

        let sibs_phantom3 = [
            SumTreeSibling {
                hash: dummy_hash,
                count: 0,
                _pad: 0,
                sum_usdc_micro: 0,
            },
            SumTreeSibling {
                hash: n01,
                count: 1,
                _pad: 0,
                sum_usdc_micro: esc,
            },
        ];
        let out_m3a = evaluate_tee_omission_challenge_with_count(
            &mut auc_dummy,
            &auc_pk,
            None,
            1_220,
            3,
            &[0u8; 32],
            0,
            0,
            1,
            esc,
            &phantom_hash,
            None,
            &sibs_phantom3,
            3, // >= p1_end_bid_seq (3)
        )
        .unwrap();
        assert_eq!(out_m3a.challenger_bounty_micro, 4_000_000_000);

        // 3. [P2-1] rollover_unspent_p1_to_p2 preserves modulo remainder in p2_epoch_demand_usdc[0]
        let mut auc_dust = Box::new(FairGenesisAuction::zeroed());
        let mut r_dust = GenesisBidReceipt::zeroed();
        r_dust.escrow_usdc_micro = 103; // 103 = 20 * 5 + 3 remainder
        r_dust.status = BID_STATUS_COMMITTED;
        let _ = rollover_unspent_p1_to_p2(&mut auc_dust, &mut r_dust, 0, 0, 20_000);
        let sum_ep: u64 = auc_dust.p2_epoch_demand_usdc.iter().sum();
        assert_eq!(sum_ep, 103);
        assert_eq!(auc_dust.p2_epoch_demand_usdc[0], 8);
        assert_eq!(auc_dust.p2_epoch_demand_usdc[1], 5);

        // 4. [P1-2] abort_if_quorum_unmet rejects P1_OPEN, and claim_unslashed_tee_bond_at_slot
        //    requires challenge_end_slot > 0!
        let mut auc_open = Box::new(FairGenesisAuction::zeroed());
        auc_open.phase = GENESIS_PHASE_P1_OPEN;
        auc_open.p2_end_slot = 1_500;
        auc_open.organic_quorum_micro = 10_000;
        let mut r_open = GenesisBidReceipt::zeroed();
        r_open.status = BID_STATUS_COMMITTED;
        r_open.escrow_usdc_micro = 1_000;
        assert_eq!(
            abort_if_quorum_unmet(&mut auc_open, &mut r_open, 1_600),
            Err(StructuredError::InvalidGenesisPhase)
        );
        auc_open.phase = GENESIS_PHASE_ABORTED;
        auc_open.tee_bond_micro = 5_000;
        auc_open.challenge_end_slot = 0;
        assert_eq!(
            claim_unslashed_tee_bond_at_slot(&mut auc_open, 1_600),
            Err(StructuredError::InvalidGenesisPhase)
        );
    }

    #[test]
    fn test_stage2b_round3_canonical_depth_h_fake_conservation_prediction_and_delay() {
        // 1. Canonical sum-tree depth formula
        assert_eq!(canonical_sum_tree_depth(0), 0);
        assert_eq!(canonical_sum_tree_depth(1), 0);
        assert_eq!(canonical_sum_tree_depth(2), 1);
        assert_eq!(canonical_sum_tree_depth(3), 2);
        assert_eq!(canonical_sum_tree_depth(4), 2);
        assert_eq!(canonical_sum_tree_depth(5), 3);
        assert_eq!(canonical_sum_tree_depth(1u32 << MAX_MERKLE_DEPTH), MAX_MERKLE_DEPTH);

        // 2. Truncated proof_depth = 0 internal-node false-slash attack on honest 2-bid TEE MUST FAIL!
        let auc_pk = [0x51u8; 32];
        let b0 = [0x11u8; 32];
        let b1 = [0x22u8; 32];
        let salt0 = [0xA1u8; 32];
        let esc0 = 5_000_000_000u64;
        let esc1 = 7_000_000_000u64;
        let c0 = compute_bid_commit_hash(&auc_pk, &b0, 0, 100_000, esc0, &salt0);
        let c1 = compute_bid_commit_hash(&auc_pk, &b1, 1, 100_000, esc1, &[0xA2u8; 32]);

        let mut auc = Box::new(FairGenesisAuction::zeroed());
        auc.discriminator = DISC_FAIR_GENESIS_AUCTION;
        auc.total_supply_lots = 1_000_000;
        auc.anchor_floor_price_micro = 20_000;
        auc.tee_bond_micro = 10_000_000_000;
        auc.challenge_end_slot = 1_250;
        auc.bid_count = 2;
        auc.p1_end_bid_seq = 2;
        auc.root_bid_count = 2;
        auc.total_escrowed_usdc_micro = esc0 + esc1;
        auc.root_total_escrow_micro = esc0 + esc1;
        auc.phase = GENESIS_PHASE_P1_CHALLENGE;
        init_bucket_tick_grid(&mut auc.bucket_tick_prices_micro, 20_000, 250);
        let b_100k = find_bucket_idx(&auc.bucket_tick_prices_micro, 100_000).unwrap();

        let l0 = sum_tree_leaf_hash(&b0, 0, b_100k, esc0, &c0);
        let l1 = sum_tree_leaf_hash(&b1, 1, b_100k, esc1, &c1);
        let honest_root = sum_tree_node_hash(&l0, 1, esc0, &l1, 1, esc1);
        auc.sum_tree_root = honest_root;

        let mut r0 = GenesisBidReceipt::zeroed();
        r0.discriminator = DISC_GENESIS_BID_RECEIPT;
        r0.bidder = b0;
        r0.bid_commit = c0;
        r0.bid_seq = 0;
        r0.escrow_usdc_micro = esc0;
        r0.status = BID_STATUS_COMMITTED;

        // Attacker supplies proof_depth = 0 treating `honest_root` as a raw leaf with count=2 != 1!
        assert_eq!(
            evaluate_tee_omission_challenge_with_count(
                &mut auc,
                &auc_pk,
                Some(&r0),
                1_220,
                1,
                &[0u8; 32],
                0,
                0,
                2,
                esc0 + esc1,
                &honest_root,
                None,
                &[], // Truncated depth 0 != canonical depth 1 -> MUST REJECT!
                0,
            ),
            Err(StructuredError::InvalidMerkleChallenge)
        );
        assert_eq!(auc.tee_slashed, 0);

        // 3. [P0-2] Dishonest TEE placing arbitrary non-leaf hash `H_fake` at slot 0 with
        //    (count=1, sum=esc0) IS SLASHED in mode == 2 at canonical depth 1!
        let h_fake = [0xDEu8; 32];
        let fake_root = sum_tree_node_hash(&h_fake, 1, esc0, &l1, 1, esc1);
        let mut auc_fake = auc.clone();
        auc_fake.sum_tree_root = fake_root;
        let sib_l1 = [SumTreeSibling {
            hash: l1,
            count: 1,
            _pad: 0,
            sum_usdc_micro: esc1,
        }];
        let out_hfake = evaluate_tee_omission_challenge_with_count(
            &mut auc_fake,
            &auc_pk,
            Some(&r0),
            1_220,
            2,
            &r0.bidder,
            0,
            b_100k,
            1,
            esc0,
            &h_fake,
            Some((100_000, &salt0)),
            &sib_l1,
            0,
        )
        .unwrap();
        assert_eq!(out_hfake.challenger_bounty_micro, 5_000_000_000);
        assert_eq!(auc_fake.tee_slashed, 1);

        // 4. [P1] Prediction `max_price_micro > $1.00` maps to None (`BUCKET_IDX_BELOW_FLOOR`)
        let mut pred_ticks = [0u64; GENESIS_HISTOGRAM_BUCKETS];
        init_bucket_tick_grid_for_target(&mut pred_ticks, 100_000, 250, GENESIS_TARGET_PREDICTION);
        assert_eq!(
            find_bucket_idx_for_target(&pred_ticks, 1_500_000, GENESIS_TARGET_PREDICTION),
            None
        );
        assert!(find_bucket_idx_for_target(&pred_ticks, 1_000_000, GENESIS_TARGET_PREDICTION).is_some());
        assert!(find_bucket_idx_for_target(&pred_ticks, 1_500_000, GENESIS_TARGET_SPOT).is_some());

        // 5. [P0] Exact `S == vault` conservation in `refund_aborted_bid_receipt` on BID_PHASE_2
        let mut auc_cons = Box::new(FairGenesisAuction::zeroed());
        auc_cons.organic_quorum_micro = 100_000_000_000;
        auc_cons.p2_fee_bps = 50; // 0.50%
        auc_cons.allocated_supply_lots = 100_000;
        auc_cons.total_cleared_usdc_micro = 10_000_000_000; // $10,000 spent
        // After P2 settle Step 3 moved p2_fee ($50) into pol_usdc_micro and subtracted (refund + p2_fee)
        // from total_escrowed_usdc_micro:
        auc_cons.total_escrowed_usdc_micro = 10_000_000_000;
        auc_cons.pol_usdc_micro = 50_000_000; // $50 P2 fee
        let vault_before = auc_cons.total_escrowed_usdc_micro + auc_cons.pol_usdc_micro;
        let mut r_p2 = GenesisBidReceipt::zeroed();
        r_p2.status = BID_STATUS_CUSTODY_LOCKED;
        r_p2.phase_filled = BID_PHASE_2;
        r_p2.allocated_lots = 100_000;
        r_p2.entry_price_micro = 100_000; // spent = $10,000, p2_fee = $50
        r_p2.escrow_usdc_micro = 0;
        let ref_p2 = refund_aborted_bid_receipt(&mut auc_cons, &mut r_p2).unwrap();
        assert_eq!(ref_p2, 10_050_000_000);
        assert_eq!(auc_cons.total_escrowed_usdc_micro, 0);
        assert_eq!(auc_cons.pol_usdc_micro, 0);
        assert_eq!(vault_before - ref_p2, auc_cons.total_escrowed_usdc_micro + auc_cons.pol_usdc_micro);

        // 6. [P1] `min_slot_delay = 150` extends `p2_end_slot` by `150 - 50 = 100` slots
        let mut auc_delay = Box::new(FairGenesisAuction::zeroed());
        auc_delay.phase = GENESIS_PHASE_P1_OPEN;
        auc_delay.total_supply_lots = 1_000_000;
        auc_delay.anchor_floor_price_micro = 20_000;
        auc_delay.organic_quorum_micro = 1_000_000;
        auc_delay.start_slot = 1_000;
        auc_delay.w_min_slot = 1_150;
        auc_delay.w_max_slot = 1_270;
        auc_delay.min_slot_delay = 150;
        auc_delay.vest_slots = 500;
        init_bucket_tick_grid(&mut auc_delay.bucket_tick_prices_micro, 20_000, 250);
        let _ = evaluate_p1_quorum_and_supply_at_slot(&mut auc_delay, 1_200, 1_200).unwrap();
        assert_eq!(auc_delay.challenge_end_slot, 1_250);
        assert_eq!(auc_delay.p2_end_slot, 1_750); // 1_250 + (150 - 50) + 400
    }
}
