#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Tier 2 (`meridian-core`): Zero-copy account Pod traits, discriminators, ACE instruction
//! opcodes, Single-Slab `YES/NO` + Perp orderbook, Hybrid `pm-AMM` router, SPAN cross-margin,
//! and 4-Tier DCR resolution state machine. Zero Solana syscall dependencies.

use bytemuck::{Pod, Zeroable};
pub use meridian_math::AlignedI128;

pub mod clearing;
pub mod compact_slab;
pub mod error;
pub mod governance;
pub mod hybrid_router;
pub mod hyper_simplex;
pub mod oracle;
pub mod payloads;
pub mod slab;
pub mod stage2_clearing;
pub mod stage2_payloads;
pub mod stage2_state;
pub mod state;

pub use clearing::*;
pub use compact_slab::*;
pub use error::*;
pub use governance::*;
pub use hybrid_router::*;
pub use hyper_simplex::*;
pub use oracle::*;
pub use payloads::*;
pub use slab::*;
pub use stage2_clearing::*;
pub use state::*;

/// Exact unsigned `floor((a * b) / den)` via `mul_u128_wide` + `div_u256_by_u128`
/// (eliminates `__udivti3` and division-by-zero panic sites in SBF `.text`).
#[inline(never)]
pub(crate) const fn mul_div_u128_floor(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = meridian_math::mul_u128_wide(a, b);
    let (q, _) = meridian_math::div_u256_by_u128(hi, lo, den);
    q
}

/// Exact unsigned `ceil((a * b) / den)` via `mul_u128_wide` + `div_u256_by_u128`.
#[inline(never)]
pub(crate) const fn mul_div_u128_ceil(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = meridian_math::mul_u128_wide(a, b);
    let (q, has_rem) = meridian_math::div_u256_by_u128(hi, lo, den);
    if has_rem {
        q.saturating_add(1)
    } else {
        q
    }
}

/// Exact unsigned `(num / den, num % den)` via `div_u256_by_u128_checked` (zero `__udivti3`/`__umodti3`).
#[inline(never)]
pub(crate) const fn div_u128_rem(num: u128, den: u128) -> (u128, u128) {
    match meridian_math::div_u256_by_u128_checked(0, num, den) {
        Some((q, r, _)) => (q, r),
        None => (0, 0),
    }
}

/// Exact unsigned `floor(num / den)` via `div_u256_by_u128` (zero `__udivti3`).
#[inline(always)]
pub(crate) const fn div_u128_floor(num: u128, den: u128) -> u128 {
    if den == 0 {
        return 0;
    }
    let (q, _) = meridian_math::div_u256_by_u128(0, num, den);
    q
}

/// Exact signed truncating-toward-zero `(a * b) / den` via `mul_u128_wide` + `div_u256_by_u128`
/// (matches Rust's `i128` `/` semantics with zero `__divti3` emission).
#[inline(never)]
pub(crate) const fn mul_div_i128_trunc(a: i128, b: i128, den: i128) -> i128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let neg = ((a < 0) ^ (b < 0)) ^ (den < 0);
    let (lo, hi) = meridian_math::mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    let (q, _) = meridian_math::div_u256_by_u128(hi, lo, den.unsigned_abs());
    let max_mag = i128::MAX as u128;
    let q_clamped = if q > max_mag { max_mag } else { q };
    if neg {
        -(q_clamped as i128)
    } else {
        q_clamped as i128
    }
}

/// Trait implemented by all zero-copy `#[repr(C, align(8))]` MERIDIAN state accounts.
pub trait MeridianAccountPod: Pod + Zeroable {
    const DISCRIMINATOR: u64;
    const EXACT_SIZE: usize;
}

// 8-byte ASCII + version account discriminators (Little-Endian u64)
pub const DISC_GLOBAL_CONFIG: u64 = 0x0147_4643_4452_454d; // "MERDCFG\x01"
pub const DISC_MARKET_STATE: u64 = 0x0154_4b4d_4452_454d; // "MERDMKT\x01"
pub const DISC_ORDERBOOK_SLAB: u64 = 0x0142_4c53_4452_454d; // "MERDSLB\x01"
pub const DISC_MARGIN_ACCOUNT: u64 = 0x0147_524d_4452_454d; // "MERDMRG\x01"
pub const DISC_LIQUIDITY_VAULT: u64 = 0x0154_4c56_4452_454d; // "MERDVLT\x01"
pub const DISC_LP_POSITION: u64 = 0x0150_504c_4452_454d; // "MERDLPP\x01"
pub const DISC_HYPER_SIMPLEX_MARKET: u64 = 0x0150_5948_4452_454d; // "MERDHYP\x01"
pub const DISC_HYPER_SIMPLEX_POSITION: u64 = 0x0153_5048_4452_454d; // "MERDHPS\x01"
pub const DISC_COMPACT_SLAB: u64 = 0x0142_5343_4452_454d; // "MERDCSB\x01"
pub const DISC_GOVERNANCE_TIMELOCK: u64 = 0x0156_4f47_4452_454d; // "MERDGOV\x01"
pub const DISC_OPTION_SERIES: u64 = 0x0154_504f_4452_454d; // "MERDOPT\x01"
pub const DISC_COLLATERAL_EXT: u64 = 0x0158_4c43_4452_454d; // "MERDCLX\x01"
pub const DISC_MARKET_RISK_LEDGER: u64 = 0x014c_524d_4452_454d; // "MERDMRL\x01"
pub const DISC_CORRELATION_CLUSTER: u64 = 0x0152_4c43_4452_454d; // "MERDCLR\x01"
pub const DISC_TRANCHE_VAULT: u64 = 0x0156_5254_4452_454d; // "MERDTRV\x01"
pub const DISC_WITHDRAW_TICKET: u64 = 0x0154_4457_4452_454d; // "MERDWDT\x01"

// Locked account byte footprints
pub const GLOBAL_CONFIG_SIZE: usize = 512;
pub const MARKET_STATE_SIZE: usize = 1_024;
pub const ORDERBOOK_SLAB_SIZE: usize = 131_072; // 128 KB exact
pub const MARGIN_ACCOUNT_SIZE: usize = 1_280;
pub const LIQUIDITY_VAULT_SIZE: usize = 512;
pub const LP_POSITION_SIZE: usize = 128;
pub const HYPER_SIMPLEX_MARKET_SIZE: usize = 4_096; // 4 KB exact (<= 10 KB single-tx)
pub const HYPER_SIMPLEX_POSITION_SIZE: usize = 1_152; // 1.15 KB exact
pub const COMPACT_SLAB_SIZE: usize = 9_264; // 9.26 KB exact (<= 10 KB single-tx)
pub const GOVERNANCE_TIMELOCK_SIZE: usize = 256;
pub const OPTION_SERIES_SIZE: usize = 1_024;
pub const COLLATERAL_EXT_SIZE: usize = 128;
pub const MARKET_RISK_LEDGER_SIZE: usize = 128;
pub const CORRELATION_CLUSTER_SIZE: usize = 128;
pub const TRANCHE_VAULT_SIZE: usize = 1_024;
pub const WITHDRAW_TICKET_SIZE: usize = 128;

// Canonical PDA seed prefixes
pub const SEED_GLOBAL_CONFIG: &[u8] = b"meridian_global_config";
pub const SEED_MARKET_STATE: &[u8] = b"meridian_market";
pub const SEED_MARKET_VAULT: &[u8] = b"meridian_market_vault";
pub const SEED_SLAB: &[u8] = b"meridian_slab";
pub const SEED_MARGIN: &[u8] = b"meridian_margin";
pub const SEED_VAULT_POOL: &[u8] = b"meridian_vault_pool";
pub const SEED_LP_POS: &[u8] = b"meridian_lp_pos";
pub const SEED_SOL_VAULT: &[u8] = b"meridian_sol_vault";
pub const SEED_JITOSOL_VAULT: &[u8] = b"meridian_jitosol_vault";
pub const SEED_HYPER_MARKET: &[u8] = b"meridian_hyper_mkt";
pub const SEED_HYPER_POS: &[u8] = b"meridian_hyper_pos";
pub const SEED_COMPACT_SLAB: &[u8] = b"meridian_compact_slab";
pub const SEED_GOV_TIMELOCK: &[u8] = b"meridian_gov_timelock";
pub const SEED_OPTION_SERIES: &[u8] = b"meridian_opt_series";
pub const SEED_COLLATERAL_EXT: &[u8] = b"meridian_coll_ext";
pub const SEED_COLLATERAL_VAULT: &[u8] = b"meridian_coll_vault";
pub const SEED_MARKET_RISK_LEDGER: &[u8] = b"meridian_risk_ledger";
pub const SEED_CORRELATION_CLUSTER: &[u8] = b"meridian_corr_cluster";
pub const SEED_TRANCHE_VAULT: &[u8] = b"meridian_tranche_vlt";
pub const SEED_TRANCHE_TOKEN_VAULT: &[u8] = b"meridian_tranche_usdc";
pub const SEED_TRANCHE_RECEIPT_MINT: &[u8] = b"meridian_tranche_mint";
pub const SEED_TRANCHE_QUEUE_ESCROW: &[u8] = b"meridian_tranche_q_esc";
pub const SEED_WITHDRAW_TICKET: &[u8] = b"meridian_wd_ticket";

/// Deterministic ACE Sequencing & Instruction Opcode Discriminators (`0x00..0x4F`).
/// Upper nibble (`ix >> 4`) encodes Jito BAM / ACE Priority Tier `0..=4`.
#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum InstructionOpcode {
    // Tier 0 (0x00..0x0F): Admin, Governance, Market Init, Rent Reclamation & Sub-Second Oracle Sync
    InitGlobalConfig = 0x00,
    InitMarketAndSlab = 0x01,
    SyncPythLazerAndJito = 0x02,
    SettleParametricMarket = 0x03,
    UpdateGlobalConfig = 0x04,
    InitOrFundLiquidityVault = 0x05,
    InitHyperSimplexMarket = 0x06,
    InitCompactBinaryMarket = 0x07,
    ResolveOrEliminateHyperSimplex = 0x08,
    CloseAccountRent = 0x09,
    InitOptionSeries = 0x0A,
    InitTrancheVault = 0x0B,
    InitRiskLedgerOrCluster = 0x0C,

    // Tier 1 (0x10..0x1F): Maker Cancels, Orphan Sweeps & Risk Reductions
    CancelOrder = 0x10,
    CancelUpToTick = 0x11,
    ReduceOrderQty = 0x12,
    SweepEvictedOrphans = 0x13,
    CancelCompactSlabOrder = 0x14,
    MarkOrExpireOptionSeries = 0x15,

    // Tier 2 (0x20..0x2F): Partial Liquidations & 4-Tier DCR Resolution
    LiquidatePartialSpan = 0x20,
    SubmitDcrFastTrack = 0x21,
    ChallengeDcrProposal = 0x22,
    FinalizeDcrResolution = 0x23,
    LiquidateCollarStop = 0x24,
    ExecuteSafetyWaterfall = 0x25,

    // Tier 3 (0x30..0x3F): Maker Post-Only, pm-AMM/LMSR LP & Tranched Collar Entry
    PlaceMakerOrder = 0x30,
    ProvidePmAmmLiquidity = 0x31,
    OpenTranchedCollar = 0x32,
    PlaceCompactSlabOrder = 0x33,
    ManageHyperSimplexLiquidity = 0x34,
    ManageTrancheVault = 0x35,

    // Tier 4 (0x40..0x4F): Aggressive Hybrid/Hyper-Simplex Taker Trades, Batch Cranks & Collateral
    ExecuteHybridTrade = 0x40,
    BatchUpdateMarket = 0x41,
    DepositOrWithdrawMargin = 0x42,
    RedeemResolvedOutcome = 0x43,
    SettleContingentPerp = 0x44,
    ConvertNegRiskSimplex = 0x45,
    AtomicPairFlow = 0x46,
    ManageMicroSlab = 0x47,
    ExecuteHyperSimplexTrade = 0x48,
    RedeemHyperSimplexPosition = 0x49,
    ExecuteCompactSlabTrade = 0x4A,
    ManageCollateralExt = 0x4B,
    TradeOrSettleOptionSeries = 0x4C,
}

impl InstructionOpcode {
    #[inline(always)]
    pub const fn ace_priority_tier(self) -> u8 {
        (self as u8) >> 4
    }
}

impl core::convert::TryFrom<u8> for InstructionOpcode {
    type Error = MeridianError;

    #[inline(always)]
    fn try_from(value: u8) -> Result<Self, Self::Error> {
        let (op, _) = crate::payloads::parse_opcode(&[value])?;
        Ok(op)
    }
}

#[cfg(test)]
extern crate alloc;

#[cfg(test)]
mod tests {
    use super::*;
    use alloc::boxed::Box;
    use alloc::vec;
    use alloc::vec::Vec;

    fn alloc_zeroed_pod<T: MeridianAccountPod>() -> Box<T> {
        let mut b: Box<T> = Box::new(T::zeroed());
        let bytes = bytemuck::bytes_of_mut(&mut *b);
        let _ = init_pod_mut::<T>(bytes).unwrap();
        b
    }

    #[test]
    fn discriminator_ascii_prefixes_sizes_and_ace_tiers() {
        assert_eq!(&DISC_GLOBAL_CONFIG.to_le_bytes(), b"MERDCFG\x01");
        assert_eq!(&DISC_MARKET_STATE.to_le_bytes(), b"MERDMKT\x01");
        assert_eq!(&DISC_ORDERBOOK_SLAB.to_le_bytes(), b"MERDSLB\x01");
        assert_eq!(&DISC_MARGIN_ACCOUNT.to_le_bytes(), b"MERDMRG\x01");
        assert_eq!(&DISC_LIQUIDITY_VAULT.to_le_bytes(), b"MERDVLT\x01");
        assert_eq!(&DISC_LP_POSITION.to_le_bytes(), b"MERDLPP\x01");

        assert_eq!(core::mem::size_of::<GlobalConfig>(), 512);
        assert_eq!(core::mem::size_of::<MarketState>(), 1_024);
        assert_eq!(core::mem::size_of::<OrderbookSlab>(), 131_072);
        assert_eq!(core::mem::size_of::<MarginAccount>(), 1_280);
        assert_eq!(core::mem::size_of::<LiquidityVault>(), 512);
        assert_eq!(core::mem::size_of::<LpPosition>(), 128);
        assert_eq!(core::mem::size_of::<DcrAttestationMessage>(), 122);

        assert_eq!(
            InstructionOpcode::SyncPythLazerAndJito.ace_priority_tier(),
            0
        );
        assert_eq!(InstructionOpcode::CancelOrder.ace_priority_tier(), 1);
        assert_eq!(
            InstructionOpcode::LiquidatePartialSpan.ace_priority_tier(),
            2
        );
        assert_eq!(InstructionOpcode::PlaceMakerOrder.ace_priority_tier(), 3);
        assert_eq!(InstructionOpcode::ExecuteHybridTrade.ace_priority_tier(), 4);
    }

    #[test]
    fn test_single_slab_yes_no_all_four_match_paths_and_stp() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut market = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut maker_a = alloc_zeroed_pod::<MarginAccount>();
        let mut maker_b = alloc_zeroed_pod::<MarginAccount>();
        let mut taker = alloc_zeroed_pod::<MarginAccount>();

        maker_a.set_margin_key_prefix(0xAAAA_0001);
        maker_b.set_margin_key_prefix(0xBBBB_0002);
        taker.set_margin_key_prefix(0xCCCC_0003);

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut market,
            &mut slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            1_700_000_000,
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
                base_taker_fee_bps: 0, // Zero fee to verify exact $1.00 Mint/Merge identity
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 205_000_000,
                amm_initial_l_lots: 0, // Pure CLOB test first
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [99u8; 32],
            },
        )
        .unwrap();

        // Fund Maker A, Maker B, and Taker with $10,000 USDC each
        for m in [&mut maker_a, &mut maker_b, &mut taker] {
            deposit_or_withdraw_margin(
                1_700_000_000,
                &global,
                m,
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_USDC,
                    amount: 10_000_000_000,
                },
            )
            .unwrap();
        }

        // 1. ATOMIC MINT (`Buy NO` @ 4000 bps -> Syn Sell YES @ 6000 bps vs `Buy YES` @ 6000 bps):
        let _slot_no_bid = place_maker_order(
            &global,
            1_700_000_005,
            &mut market,
            &mut slab,
            &mut maker_a,
            &PlaceMakerArgs {
                side: 1,  // Buy
                is_no: 1, // NO
                price_bps: 4_000,
                qty_lots: 100,
                client_id: 101,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        assert_eq!(market.resting_bid_collateral_micro, 100 * 400_000);

        let mut makers: [&mut MarginAccount; 2] = [&mut *maker_a, &mut *maker_b];
        let mint_fill = execute_hybrid_trade(
            &global,
            1_700_000_010,
            &mut market,
            &mut slab,
            &mut taker,
            &mut makers,
            &HybridTradeArgs {
                side: 1,  // Buy
                is_no: 0, // YES
                limit_price_bps: 6_000,
                max_lots: 100,
                tif: 1,
            },
        )
        .unwrap();

        assert_eq!(mint_fill.clob_filled_lots, 100);
        assert_eq!(mint_fill.vault_minted_delta_lots, 100);
        assert_eq!(market.vault_minted_pairs_lots, 100);
        assert_eq!(market.resting_bid_collateral_micro, 0);
        assert_eq!(taker.outcome_positions[0].yes_lots, 100);
        assert_eq!(maker_a.outcome_positions[0].no_lots, 100);

        // 2. ATOMIC MERGE (`Sell NO` @ 4500 bps -> Syn Buy YES @ 5500 bps vs `Sell YES` @ 5500 bps):
        let _slot_no_ask = place_maker_order(
            &global,
            1_700_000_015,
            &mut market,
            &mut slab,
            &mut maker_a,
            &PlaceMakerArgs {
                side: 0,  // Sell
                is_no: 1, // NO
                price_bps: 4_500,
                qty_lots: 60,
                client_id: 102,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        let mut makers2: [&mut MarginAccount; 2] = [&mut *maker_a, &mut *maker_b];
        let merge_fill = execute_hybrid_trade(
            &global,
            1_700_000_020,
            &mut market,
            &mut slab,
            &mut taker,
            &mut makers2,
            &HybridTradeArgs {
                side: 0,  // Sell
                is_no: 0, // YES
                limit_price_bps: 5_500,
                max_lots: 60,
                tif: 1,
            },
        )
        .unwrap();

        assert_eq!(merge_fill.clob_filled_lots, 60);
        assert_eq!(merge_fill.vault_minted_delta_lots, -60);
        assert_eq!(market.vault_minted_pairs_lots, 40);
        assert_eq!(taker.outcome_positions[0].yes_lots, 40);
        assert_eq!(maker_a.outcome_positions[0].no_lots, 40);

        // 3. Verify Exact Micro-USDC Conservation across all 3 accounts + Market Vault:
        let total_held_usdc = (maker_a.usdc_balance_micro
            + maker_b.usdc_balance_micro
            + taker.usdc_balance_micro) as u64;
        assert_eq!(
            total_held_usdc + market.total_vault_usdc_micro(),
            30_000_000_000
        );
        assert_eq!(
            count_free_list_slots(&slab) + (slab.header.active_order_count as usize),
            SLAB_MAX_ORDERS
        );
    }

    #[test]
    fn test_perp_recenter_o1_and_evicted_orphan_cancel_safety() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut market = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        maker.set_margin_key_prefix(0x1234_5678);

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut market,
            &mut slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 2,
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

        maker.usdc_balance_micro = 100_000_000_000;

        // Place a bid at relative tick 4,992 (word 78, right at $5,000 mark inside the ±10% band)
        let old_slot = place_maker_order(
            &global,
            1_700_000_005,
            &mut market,
            &mut slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 4_992,
                qty_lots: 25,
                client_id: 777,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let phys_t = slab.orders[old_slot as usize].price_bps;

        // Shift perp window by >2,048 ticks so word 1 is recycled
        let shifted_mark = slab.header.base_global_tick + 8_000;
        recenter_perp_slab_o1(&mut slab, shifted_mark);

        // Lazy epoch guard detaches old_slot as `ORDER_FLAG_EVICTED_ORPHAN` when new epoch touches `phys_t`
        prepare_perp_tick_level_lazy(&mut slab, phys_t as usize, 999);
        assert_ne!(
            slab.orders[old_slot as usize].flags & ORDER_FLAG_EVICTED_ORPHAN,
            0
        );

        // Insert a fake new-epoch order at `phys_t` and verify cancelling `old_slot` does NOT corrupt `phys_t`!
        slab.bid_bitmap.set_tick(phys_t);
        slab.ticks[phys_t as usize].order_count = 1;

        let cancelled_qty = cancel_order(
            &mut market,
            &mut slab,
            &mut maker,
            &CancelOrderArgs {
                order_slot_idx: old_slot,
                order_id: 777,
            },
        )
        .unwrap();
        assert_eq!(cancelled_qty, 25);
        // New epoch's bitmap and order_count on `phys_t` must remain intact!
        assert!(slab.bid_bitmap.is_tick_active(phys_t));
        assert_eq!(slab.ticks[phys_t as usize].order_count, 1);
        assert_eq!(
            count_free_list_slots(&slab) + (slab.header.active_order_count as usize),
            SLAB_MAX_ORDERS
        );
    }

    #[test]
    fn test_dcr_ed25519_0xffff_introspection_and_circuit_breaker() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut market = alloc_zeroed_pod::<MarketState>();
        let mut proposer = alloc_zeroed_pod::<MarginAccount>();
        let mut challenger = alloc_zeroed_pod::<MarginAccount>();

        let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
        global.discriminator = DISC_GLOBAL_CONFIG;
        global.tee_enclave_signers = tee_keys;
        global.tee_quorum_threshold = 3;

        market.discriminator = DISC_MARKET_STATE;
        market.market_id = 7;
        market.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
        market.resolution_kind = RESOLUTION_NON_PARAMETRIC_DCR;
        market.market_status = MARKET_STATUS_ACTIVE;
        market.dcr_state = DCR_STATE_UNRESOLVED;
        market.resolution_spec_hash = [0xAA; 32];
        market.vwap_price_300s_bps = 9_200; // 92% YES consensus
        market.open_interest_lots = 10_000;
        market.oi_window_start_lots = 10_000;

        proposer.usdc_balance_micro = 20_000_000_000;
        challenger.usdc_balance_micro = 40_000_000_000;

        let market_pk = [0x55u8; 32];
        let msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: market_pk,
            resolution_spec_hash: [0xAA; 32],
            evidence_hash: [0xBB; 32],
            attestation_ts_s: 1_700_090_000,
            outcome_bps: 10_000, // Agreeing with 92% consensus -> no circuit breaker
        };
        let encoded_msg = msg.encode();
        assert_eq!(encoded_msg.len(), 122);

        // Build a 3-signature Ed25519 precompile payload with `instruction_index == 0xFFFF`
        let mut ed_ix = [0u8; 2 + 3 * 14 + 3 * 32 + 64 + 122];
        ed_ix[0] = 3;
        let pk_base = 2 + 3 * 14;
        let sig_base = pk_base + 3 * 32;
        let msg_base = sig_base + 64;
        ed_ix[msg_base..msg_base + 122].copy_from_slice(&encoded_msg);

        for (i, tee_pk) in tee_keys.iter().enumerate().take(3usize) {
            let h_pos = 2 + i * 14;
            let pk_off = (pk_base + i * 32) as u16;
            ed_ix[pk_off as usize..pk_off as usize + 32].copy_from_slice(tee_pk);
            ed_ix[h_pos..h_pos + 2].copy_from_slice(&(sig_base as u16).to_le_bytes());
            ed_ix[h_pos + 2..h_pos + 4].copy_from_slice(&0xFFFFu16.to_le_bytes());
            ed_ix[h_pos + 4..h_pos + 6].copy_from_slice(&pk_off.to_le_bytes());
            ed_ix[h_pos + 6..h_pos + 8].copy_from_slice(&0xFFFFu16.to_le_bytes());
            ed_ix[h_pos + 8..h_pos + 10].copy_from_slice(&(msg_base as u16).to_le_bytes());
            ed_ix[h_pos + 10..h_pos + 12].copy_from_slice(&122u16.to_le_bytes());
            ed_ix[h_pos + 12..h_pos + 14].copy_from_slice(&0xFFFFu16.to_le_bytes());
        }

        // Tamper with `public_key_instruction_index != 0xFFFF` on all 3 and verify rejection!
        let mut bad_ed_ix = ed_ix;
        bad_ed_ix[2 + 6..2 + 8].copy_from_slice(&0x0001u16.to_le_bytes());
        bad_ed_ix[16 + 6..16 + 8].copy_from_slice(&0x0001u16.to_le_bytes());
        assert_eq!(
            submit_dcr_fast_track(
                &global,
                &mut market,
                &mut proposer,
                [1u8; 32],
                &market_pk,
                &bad_ed_ix,
                1_700_090_005,
                &DcrProposeArgs {
                    outcome_bps: 10_000,
                    ed25519_ix_idx: 0,
                    evidence_hash: [0xBB; 32],
                },
            ),
            Err(MeridianError::InvalidEd25519Attestation)
        );

        // Valid `0xFFFF` indices succeed and enter `DCR_STATE_FAST_TRACK_PENDING`
        let state = submit_dcr_fast_track(
            &global,
            &mut market,
            &mut proposer,
            [1u8; 32],
            &market_pk,
            &ed_ix,
            1_700_090_005,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0xBB; 32],
            },
        )
        .unwrap();
        assert_eq!(state, DCR_STATE_FAST_TRACK_PENDING);

        // Challenger posts 2x USDC bond during the 900s window -> transitions to `CircuitBreakerFrozen`
        let chal_bond = challenge_dcr_proposal_with_markets(
            Some(&global),
            &mut market,
            &mut challenger,
            [2u8; 32],
            &[],
            1_700_090_100,
            &DcrChallengeArgs {
                counter_outcome_bps: 0,
            },
        )
        .unwrap();
        assert_eq!(chal_bond, 2 * MIN_PROPOSER_BOND_MICRO_USDC);
        assert_eq!(market.dcr_state, DCR_STATE_CIRCUIT_BREAKER_FROZEN);

        // Finalize upholding Proposer (`mode = 1`) -> slashes 100% of Challenger's bond!
        let (final_out, slashed) = finalize_dcr_resolution(
            &mut market,
            &mut proposer,
            1_700_091_000,
            &FinalizeDcrArgs {
                mode: 1,
                ed25519_ix_idx: 0,
            },
        )
        .unwrap();
        assert_eq!(final_out, 10_000);
        assert_eq!(slashed, chal_bond);
        assert_eq!(market.market_status, MARKET_STATUS_RESOLVED);
    }

    #[test]
    fn test_hybrid_pm_amm_tranched_collar_and_span_liquidation() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut market = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        let mut lp = alloc_zeroed_pod::<MarginAccount>();
        let mut lp_pos = alloc_zeroed_pod::<LpPosition>();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();

        trader.set_margin_key_prefix(0x1111_2222);
        lp.set_margin_key_prefix(0x3333_4444);

        tail_vault.vault_kind = VAULT_KIND_JUNIOR_TAIL;
        tail_vault.total_equity_micro_usdc = 10_000_000_000_000; // $10M Junior Tail Vault
        tail_vault.max_single_market_cap_bps = 300;
        tail_vault.max_group_cap_bps = 900;
        tail_vault.max_utilization_bps = 8_000;

        mlp_vault.vault_kind = VAULT_KIND_BACKSTOP_MLP;
        mlp_vault.total_equity_micro_usdc = 20_000_000_000_000; // $20M Backstop MLP Vault
        mlp_vault.max_single_market_cap_bps = 200;

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut market,
            &mut slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 3,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 205_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x11; 32],
            },
        )
        .unwrap();

        trader.usdc_balance_micro = 50_000_000_000;
        lp.usdc_balance_micro = 50_000_000_000;

        // 1. LP deposits into Dynamic pm-AMM (`0x31`)
        let (dx_lp, dy_lp, _) = provide_pm_amm_liquidity_with_markets(
            Some(&global),
            1_700_000_100,
            &mut market,
            &mut lp,
            &mut lp_pos,
            &[],
            &PmAmmLpArgs {
                is_deposit: 1,
                share_amount: 200,
            },
        )
        .unwrap();
        assert!(dx_lp > 0 && dy_lp > 0);

        // 2. Trader executes hybrid Buy YES sweeping the pm-AMM curve (`0x40`)
        let mut empty_makers: [&mut MarginAccount; 0] = [];
        let amm_fill = execute_hybrid_trade(
            &global,
            1_700_001_000,
            &mut market,
            &mut slab,
            &mut trader,
            &mut empty_makers,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 6_500,
                max_lots: 50,
                tif: 1,
            },
        )
        .unwrap();
        assert!(amm_fill.amm_filled_lots > 0);
        assert!(
            amm_fill.amm_filled_lots <= 50,
            "P0-06 regression: overfilled max_lots!"
        );

        // 3. Trader opens a 5x Tranched Collar position (`0x32`: limit 5800 bps, floor 4400 bps) against real pm-AMM counterparty!
        let mut empty_collar_makers: [&mut MarginAccount; 0] = [];
        let tail_committed = open_tranched_collar(
            &global,
            1_700_001_005,
            &mut market,
            &mut slab,
            &mut trader,
            &mut tail_vault,
            &mut empty_collar_makers,
            &TranchedCollarArgs {
                lots: 100,
                floor_bps: 4_400,
                limit_price_bps: 5_800,
            },
        )
        .unwrap();
        assert_eq!(tail_committed, 100 * 440_000);

        // 4. Parametric settlement (`0x03`) after 1-slot jump to $0.00 (`spot = $190 < strike $205`)
        // `[G3-P0-5]`: Exact canonical `expiry_ts_s * 1_000_000` print freezes deterministically!
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut market,
            Some(&mut slab),
            1_700_086_400_000_000,
            190_000_000,
            10,
            11_850,
            40_000_000_000,
        )
        .unwrap();
        let outcome = settle_parametric_market(&mut market, 1_700_086_405).unwrap();
        assert_eq!(outcome, 0);

        // 5. Redeem (`0x43`) and verify $0.00 bad debt on 1-slot jump to 0!
        let _payout = redeem_resolved_outcome(
            &mut market,
            &mut trader,
            Some(&mut tail_vault),
            &RedeemArgs { market_id: 3 },
        )
        .unwrap();
        assert!(trader.usdc_balance_micro >= 0);
        assert_eq!(tail_vault.locked_exposure_micro_usdc, 0);
    }

    #[test]
    fn test_sdk_v2_bit_for_bit_parity_and_gate1_invariants() {
        extern crate std;
        use meridian_math::{
            amm_effective_ask_price_q64, amm_effective_bid_price_q64,
            amm_target_score_for_clob_ask_q64, amm_target_score_for_clob_bid_q64, bps_to_q64,
            compute_dynamic_fee_bps, optimal_reserves_q64, swap_no_for_yes_q64,
            swap_yes_for_no_q64, ONE_Q64,
        };

        // 1. Exact V2 pm-AMM swap & dynamic fee vectors at z = +0.75, L = 1,000
        let z_test = (ONE_Q64 * 75) / 100;
        let (x0, y0) = optimal_reserves_q64(z_test, 1_000 * ONE_Q64);
        let yn = swap_yes_for_no_q64(x0, y0, 50 * ONE_Q64, 1_000 * ONE_Q64);
        let ny = swap_no_for_yes_q64(x0, y0, 50 * ONE_Q64, 1_000 * ONE_Q64);
        assert!(
            yn.2 > 0 && ny.2 > 0,
            "P0-03: 50-lot swaps must produce positive output"
        );

        let f_bps = compute_dynamic_fee_bps(10, 43_200, ONE_Q64 / 4);
        let f_dyn = bps_to_q64(f_bps);
        let ask_eff = amm_effective_ask_price_q64(z_test, f_dyn);
        let bid_eff = amm_effective_bid_price_q64(z_test, f_dyn);
        let z_ask_t = amm_target_score_for_clob_ask_q64(bps_to_q64(7_800), f_dyn, bps_to_q64(5));
        let z_bid_t = amm_target_score_for_clob_bid_q64(bps_to_q64(7_500), f_dyn, bps_to_q64(5));

        std::println!("YN=({}, {}, {})", yn.0, yn.1, yn.2);
        std::println!("NY=({}, {}, {})", ny.0, ny.1, ny.2);
        std::println!(
            "FDYN=({}, {}, {}, {}, {})",
            f_bps,
            ask_eff,
            bid_eff,
            z_ask_t,
            z_bid_t
        );

        // 2. Perp sub-cent ($0.01) maker fill price, maker rebate, and net-delta OI reduction (`[P0-02]`, `[P0-07]`)
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        maker.set_margin_key_prefix(0xAAAA_0001);
        taker.set_margin_key_prefix(0xBBBB_0002);
        maker.usdc_balance_micro = 20_000_000_000;
        taker.usdc_balance_micro = 20_000_000_000;

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [185_000_000, 95_000_000_000, 3_500_000_000],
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

        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0x10, 0x27, 0x00], // $0.01 = 10_000 micro-USDC
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 185,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0; 32],
            },
        )
        .unwrap();

        // Maker posts Ask @ $185.25 -> offset = 18_525 - base_global_tick
        let ask_offset = (18_525 - perp_slab.header.base_global_tick) as u16;
        place_maker_order(
            &global,
            1_700_000_010,
            &mut perp_mkt,
            &mut perp_slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: ask_offset,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Taker sweeps with limit @ $186.00 -> MUST fill at Maker's $185.25 tick AND credit 1 bps maker rebate!
        let taker_limit = (18_600 - perp_slab.header.base_global_tick) as u16;
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *maker];
            let res = execute_hybrid_trade(
                &global,
                1_700_000_015,
                &mut perp_mkt,
                &mut perp_slab,
                &mut taker,
                &mut makers,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: taker_limit,
                    max_lots: 10,
                    tif: 1,
                },
            )
            .unwrap();
            assert_eq!(res.clob_filled_lots, 10);
        }
        assert_eq!(
            taker.perp_positions[0].quote_entry_micro_usdc,
            -1_852_500_000
        ); // exact $185.25 * 10!
        assert_eq!(maker.usdc_balance_micro, 20_000_000_000 + 185_250); // +1 bps maker rebate on $1,852.50!
        assert_eq!(perp_mkt.open_interest_lots, 10);

        // Closing trade MUST decrease `open_interest_lots` (`[P0-07]`)!
        let bid_offset = (18_500 - perp_slab.header.base_global_tick) as u16;
        place_maker_order(
            &global,
            1_700_000_020,
            &mut perp_mkt,
            &mut perp_slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: bid_offset,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *maker];
            execute_hybrid_trade(
                &global,
                1_700_000_025,
                &mut perp_mkt,
                &mut perp_slab,
                &mut taker,
                &mut makers,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: bid_offset,
                    max_lots: 10,
                    tif: 1,
                },
            )
            .unwrap();
        }
        assert_eq!(
            perp_mkt.open_interest_lots, 0,
            "P0-07: closing trade must reduce OI to 0!"
        );
    }

    #[test]
    fn test_gate2_5_sign_wrap_out_of_band_span_sol_seizure_and_vault_opcode() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut dcr_mkt = alloc_zeroed_pod::<MarketState>();
        let mut dcr_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        let mut liquidator = alloc_zeroed_pod::<MarginAccount>();
        let mut lp_pos = alloc_zeroed_pod::<LpPosition>();

        trader.set_margin_key_prefix(0x1111_0001);
        liquidator.set_margin_key_prefix(0x2222_0002);

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [185_000_000, 95_000_000_000, 3_500_000_000],
                group_maint_radius_bps: [500, 400, 450],
                group_init_radius_bps: [500, 800, 900],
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

        // 1. `[P0-6]`: Initialize & fund BackstopMlpVault + JuniorTailVault via Opcode 0x05
        init_or_fund_liquidity_vault(
            &global,
            &mut mlp_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 253,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
        )
        .unwrap();
        assert_eq!(mlp_vault.total_equity_micro_usdc, 500_000_000_000);
        assert_eq!(mlp_vault.usdc_token_vault, [6u8; 32]);

        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 250_000_000_000,
            },
        )
        .unwrap();
        assert_eq!(tail_vault.total_equity_micro_usdc, 250_000_000_000);

        // 2. `[P0-2]`: DCR market with `risk_group_id < 3` MUST be rejected!
        assert_eq!(
            init_market_and_slab(
                &mut global,
                &mut dcr_mkt,
                &mut dcr_slab,
                [30u8; 32],
                [31u8; 32],
                [32u8; 32],
                [0u8; 32],
                1_700_000_000,
                &InitMarketArgs {
                    market_id: 4,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 2, // INVALID (< 3) for DCR!
                    resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                    comparison_op: 0,
                    bump: 253,
                    vault_bump: 252,
                    slab_bump: 251,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 99,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: 0,
                    amm_f_base_bps: 10,
                    init_mark_prob_or_price_bps: 5_000,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 1_700_086_400,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 10_000_000_000,
                    resolution_spec_hash: [0xAB; 32],
                },
            ),
            Err(MeridianError::InvalidLeverageParameters)
        );

        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 185,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0; 32],
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 0,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 4_200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 200_000_000, // $200 > s_max ($194.25 at $185 SOL, 5% band)!
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x33; 32],
            },
        )
        .unwrap();

        // 3. `[P0-1]`: Verify `u64 as i64` sign-wrap (`10^17`, `u64::MAX`) rejections across 0x30, 0x31, 0x32, 0x40, 0x42
        assert_eq!(
            deposit_or_withdraw_margin(
                1_700_000_001,
                &global,
                &mut trader,
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_USDC,
                    amount: u64::MAX,
                },
            ),
            Err(MeridianError::MathOverflow)
        );
        assert!(place_maker_order(
            &global,
            1_700_000_001,
            &mut bin_mkt,
            &mut bin_slab,
            &mut trader,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_000,
                qty_lots: 100_000_000_000_000_000, // 10^17 sign-wrap probe!
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .is_err());
        assert!(provide_pm_amm_liquidity(
            1_700_000_001,
            &mut bin_mkt,
            &mut trader,
            &mut lp_pos,
            &PmAmmLpArgs {
                is_deposit: 1,
                share_amount: 100_000_000_000_000_000,
            },
        )
        .is_err());
        let mut no_makers: [&mut MarginAccount; 0] = [];
        assert!(open_tranched_collar(
            &global,
            1_700_000_001,
            &mut bin_mkt,
            &mut bin_slab,
            &mut trader,
            &mut tail_vault,
            &mut no_makers,
            &TranchedCollarArgs {
                lots: 100_000_000_000_000_000,
                floor_bps: 3_500,
                limit_price_bps: 4_500,
            },
        )
        .is_err());
        assert!(execute_hybrid_trade(
            &global,
            1_700_000_001,
            &mut bin_mkt,
            &mut bin_slab,
            &mut trader,
            &mut no_makers,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 100_000_000_000_000_000,
                tif: 1,
            },
        )
        .is_err());
        assert_eq!(trader.usdc_balance_micro, 0);

        // 4. `[P0-2]`: Out-of-band `$200` strike at `$185` SOL (`5%` band `[$175.75, $194.25]`) MUST export `$0` excess margin!
        let mut out_trader = alloc_zeroed_pod::<MarginAccount>();
        out_trader.usdc_balance_micro = 0;
        let out_slot = out_trader.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        out_trader.outcome_positions[out_slot].no_lots = 10_000; // $5,800 mark @ 5800 bps NO (`cached_mark_prob_bps = 4200`)
        out_trader.outcome_positions[out_slot].cached_mark_prob_bps = 4_200;
        let (_, eq_only_no, req_only_no, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &out_trader,
            &[&*bin_mkt],
            1_700_000_010,
            false,
        );
        assert_eq!(
            eq_only_no, req_only_no,
            "[P0-2] Pure NO outcome must export $0 excess margin: eq={eq_only_no} vs req={req_only_no}"
        );
        // Adding a 100-lot SOL-PERP long with $0 USDC MUST make the account unhealthy (< 10,000 bps)!
        let p_slot = out_trader.find_or_alloc_perp_slot(1, 0).unwrap();
        out_trader.perp_positions[p_slot].base_lots = 100;
        out_trader.perp_positions[p_slot].quote_entry_micro_usdc = -18_500_000_000;
        out_trader.perp_positions[p_slot].cached_mark_price_q64 = perp_mkt.mark_price_q64;
        let (h_with_perp, _, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &out_trader,
            &[&*perp_mkt, &*bin_mkt],
            1_700_000_010,
            false,
        );
        assert!(
            h_with_perp < 10_000,
            "[P0-2] Out-of-band NO outcome granted phantom margin to SOL-PERP: health={h_with_perp}"
        );

        // 5. `[P0-3]` & `[P0-4]`: `100 SOL + $0 USDC` trader loses `$15k` on `SOL-PERP`:
        //    - Outcome slice on `bin_mkt` is NOT liquidated when `bin_mkt` is omitted from `extra_markets` (`[P0-4]`).
        //    - `SOL` is seized to `liquidator` against `liquidator.usdc_balance_micro`, and `BackstopMlpVault` loses `$0` (`[P0-3]`).
        deposit_or_withdraw_margin(
            1_700_000_010,
            &global,
            &mut trader,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_SOL,
                amount: 100_000_000_000, // 100 SOL (~$18,500), $0 USDC!
            },
        )
        .unwrap();
        liquidator.usdc_balance_micro = 50_000_000_000; // $50,000 USDC

        let t_perp_slot = trader.find_or_alloc_perp_slot(1, 0).unwrap();
        trader.perp_positions[t_perp_slot].base_lots = 300;
        trader.perp_positions[t_perp_slot].quote_entry_micro_usdc = -70_500_000_000; // -$15,000 PnL at $185 mark!
        trader.perp_positions[t_perp_slot].cached_mark_price_q64 = perp_mkt.mark_price_q64;

        let t_out_slot = trader.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        trader.outcome_positions[t_out_slot].yes_lots = 50;
        trader.outcome_positions[t_out_slot].cached_mark_prob_bps = 9_900; // stale cached mark!

        let mlp_eq_before = mlp_vault.total_equity_micro_usdc;
        // `[P1-4]`: Omitting active `bin_mkt` from `extra_markets` MUST fail with `MissingMarketState`!
        assert_eq!(
            liquidate_partial_span_with_markets(
                1_700_000_020,
                &global,
                &mut perp_mkt,
                &mut trader,
                &mut liquidator,
                &mut mlp_vault,
                None,
                &[],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 300,
                },
            ),
            Err(MeridianError::MissingMarketState)
        );
        // Supplying `&[&*bin_mkt]` (`bin_mkt` expired-unsettled at `now = 1_700_086_500 > expiry`)
        // keeps `trader.outcome_positions[t_out_slot]` intact (not closed at stale mark) while seizing SOL!
        let (_slice, closed) = liquidate_partial_span_with_markets(
            1_700_086_500,
            &global,
            &mut perp_mkt,
            &mut trader,
            &mut liquidator,
            &mut mlp_vault,
            None,
            &[&*bin_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 300,
            },
        )
        .unwrap();
        assert!(closed > 0);
        assert_eq!(
            trader.outcome_positions[t_out_slot].yes_lots, 50,
            "[P0-4] Unverified outcome slot must not be liquidated at stale cached_mark_prob_bps!"
        );
        assert!(
            trader.sol_lamports < 100_000_000_000 && liquidator.sol_lamports > 0,
            "[P0-3] Liquidator must seize SOL collateral to cover negative USDC deficit!"
        );
        assert_eq!(
            trader.sol_lamports + liquidator.sol_lamports,
            100_000_000_000,
            "SOL conservation violated during collateral seizure"
        );
        assert!(
            mlp_vault.total_equity_micro_usdc >= mlp_eq_before,
            "[P0-3] BackstopMlpVault was drained while trader held 100 SOL: before={mlp_eq_before}, after={}",
            mlp_vault.total_equity_micro_usdc
        );
    }

    #[test]
    fn test_gate2_5_reviewer_audit_regressions() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut dcr_mkt = alloc_zeroed_pod::<MarketState>();
        let mut dcr_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();

        let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
        init_global_config(
            &mut global,
            [1u8; 32],
            tee_keys,
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [185_000_000, 95_000_000_000, 3_500_000_000],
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

        init_or_fund_liquidity_vault(
            &global,
            &mut mlp_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 253,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
        )
        .unwrap();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 250_000_000_000,
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 185,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0; 32],
            },
        )
        .unwrap();

        let dcr_pk = [30u8; 32];
        init_market_and_slab(
            &mut global,
            &mut dcr_mkt,
            &mut dcr_slab,
            dcr_pk,
            [31u8; 32],
            [32u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 4,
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
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 500,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0xEE; 32],
            },
        )
        .unwrap();

        // 1. `[P1-1]`: Sub-bps Tranched Collar funding remainder preservation across 100 cranks:
        //    1,000 lots @ floor 4,400 bps (`440M` tail, `110M` trader). Each crank adds `0.5 bps`
        //    (`50,000` micro-USDC). Across 100 cranks, floor MUST drift upward (`> 4,400`, ~`4,449..4,450`)
        //    and `trader_coll + 1000 * floor_bps * 100 == 550,000,000` MUST hold to 0 micro-USDC!
        let mut collar_margin = alloc_zeroed_pod::<MarginAccount>();
        let c_slot = collar_margin
            .find_or_alloc_collar_slot(&dcr_mkt, 4_400)
            .unwrap();
        collar_margin.outcome_positions[c_slot].yes_lots = 1_000;
        collar_margin.outcome_positions[c_slot].tranche_trader_collateral_micro = 110_000_000;
        collar_margin.outcome_positions[c_slot].tranche_tail_debt_micro = 440_000_000;
        collar_margin.outcome_positions[c_slot].collar_floor_bps = 4_400;
        collar_margin.outcome_positions[c_slot].collar_liq_buffer_bps = 200;
        let half_bps_idx_step = (meridian_math::ONE_Q64 * 50_000) / 440_000_000 + 2;
        for _ in 0..100 {
            dcr_mkt.cum_tail_funding_q64 = AlignedI128::from_i128(
                dcr_mkt
                    .cum_tail_funding_q64
                    .to_i128()
                    .saturating_add(half_bps_idx_step),
            );
            sync_collar_slots_drift_lazy(&dcr_mkt, &mut collar_margin);
            let p = &collar_margin.outcome_positions[c_slot];
            let conserved_sum = p.tranche_trader_collateral_micro
                + (p.yes_lots as u64) * (p.collar_floor_bps as u64) * 100;
            assert_eq!(
                conserved_sum, 550_000_000,
                "[P1-1] Sub-bps collar drift broke c_trader + c_tail conservation!"
            );
        }
        assert!(
            collar_margin.outcome_positions[c_slot].collar_floor_bps >= 4_445,
            "[P1-1] Sub-bps collar drift failed to advance floor_bps: got {}",
            collar_margin.outcome_positions[c_slot].collar_floor_bps
        );

        // 2. `[P0-3 / P0-4]`: Encumbered Perp margin siphon attempts via `0x31`, `0x21`, and `0x22` MUST fail!
        let mut siphon_trader = alloc_zeroed_pod::<MarginAccount>();
        siphon_trader.owner = [0x77; 32];
        siphon_trader.usdc_balance_micro = 6_000_000_000; // $6,000 cash
        let sp_idx = siphon_trader.find_or_alloc_perp_slot(1, 0).unwrap();
        siphon_trader.perp_positions[sp_idx].base_lots = 300; // $55,500 Perp notional -> $5,550 init margin req!
        siphon_trader.perp_positions[sp_idx].quote_entry_micro_usdc = -55_500_000_000;
        siphon_trader.perp_positions[sp_idx].cached_mark_price_q64 = perp_mkt.mark_price_q64;
        let mut siphon_lp = alloc_zeroed_pod::<LpPosition>();

        // Attempting to siphon $2,000 into `0x31` LP shares without `GlobalConfig` / `perp_mkt` -> `MissingMarketState`!
        assert_eq!(
            provide_pm_amm_liquidity(
                1_700_000_010,
                &mut dcr_mkt,
                &mut siphon_trader,
                &mut siphon_lp,
                &PmAmmLpArgs {
                    is_deposit: 1,
                    share_amount: 2_000,
                },
            ),
            Err(MeridianError::MissingMarketState)
        );
        // And even with `GlobalConfig` + `&[&*perp_mkt]`, leaving $4,000 < $5,550 Perp IM MUST fail with `InsufficientMargin`!
        assert_eq!(
            provide_pm_amm_liquidity_with_markets(
                Some(&global),
                1_700_000_010,
                &mut dcr_mkt,
                &mut siphon_trader,
                &mut siphon_lp,
                &[&*perp_mkt],
                &PmAmmLpArgs {
                    is_deposit: 1,
                    share_amount: 2_000,
                },
            ),
            Err(MeridianError::InsufficientMargin)
        );
        assert_eq!(siphon_trader.usdc_balance_micro, 6_000_000_000);

        // Build valid 3-of-5 Ed25519 attestation (`outcome_bps = 10_000` vs `vwap = 1_000` -> auto-freeze!)
        dcr_mkt.vwap_price_300s_bps = 1_000;
        let att_msg = DcrAttestationMessage {
            domain: *DCR_DOMAIN_PREFIX,
            market_pubkey: dcr_pk,
            resolution_spec_hash: [0xEE; 32],
            evidence_hash: [0xCC; 32],
            attestation_ts_s: 1_700_010_000,
            outcome_bps: 10_000,
        }
        .encode();
        let mut ed_ix = [0u8; 2 + 3 * 14 + 3 * 32 + 64 + 122];
        ed_ix[0] = 3;
        let pk_base = 2 + 3 * 14;
        let sig_base = pk_base + 3 * 32;
        let msg_base = sig_base + 64;
        ed_ix[msg_base..msg_base + 122].copy_from_slice(&att_msg);
        for (i, tee_pk) in tee_keys.iter().enumerate().take(3usize) {
            let h_pos = 2 + i * 14;
            let pk_off = (pk_base + i * 32) as u16;
            ed_ix[pk_off as usize..pk_off as usize + 32].copy_from_slice(tee_pk);
            ed_ix[h_pos..h_pos + 2].copy_from_slice(&(sig_base as u16).to_le_bytes());
            ed_ix[h_pos + 2..h_pos + 4].copy_from_slice(&0xFFFFu16.to_le_bytes());
            ed_ix[h_pos + 4..h_pos + 6].copy_from_slice(&pk_off.to_le_bytes());
            ed_ix[h_pos + 6..h_pos + 8].copy_from_slice(&0xFFFFu16.to_le_bytes());
            ed_ix[h_pos + 8..h_pos + 10].copy_from_slice(&(msg_base as u16).to_le_bytes());
            ed_ix[h_pos + 10..h_pos + 12].copy_from_slice(&122u16.to_le_bytes());
            ed_ix[h_pos + 12..h_pos + 14].copy_from_slice(&0xFFFFu16.to_le_bytes());
        }

        // Attempting to lock $5,000 DCR bond via `0x21` from encumbered Perp margin MUST fail!
        assert_eq!(
            submit_dcr_fast_track_with_markets(
                &global,
                &mut dcr_mkt,
                &mut siphon_trader,
                [0x77; 32],
                &dcr_pk,
                &ed_ix,
                &[&*perp_mkt],
                1_700_010_005,
                &DcrProposeArgs {
                    outcome_bps: 10_000,
                    ed25519_ix_idx: 0,
                    evidence_hash: [0xCC; 32],
                },
            ),
            Err(MeridianError::InsufficientMargin)
        );
        assert_eq!(siphon_trader.usdc_balance_micro, 6_000_000_000);

        // 3. `[P1-3]`: Real LP deposits into DCR market -> Proposer triggers auto-freeze (`dcr_challenger == [0; 32]`)
        //    -> Council rejects (`mode == 2`) -> LP withdraws post-resolution (`0x31`, `is_deposit = 0`) & claims 20% `lp_rebate`!
        let mut real_lp_margin = alloc_zeroed_pod::<MarginAccount>();
        real_lp_margin.owner = [0x88; 32];
        real_lp_margin.usdc_balance_micro = 10_000_000_000;
        let mut real_lp_pos = alloc_zeroed_pod::<LpPosition>();
        provide_pm_amm_liquidity_with_markets(
            Some(&global),
            1_700_005_000,
            &mut dcr_mkt,
            &mut real_lp_margin,
            &mut real_lp_pos,
            &[],
            &PmAmmLpArgs {
                is_deposit: 1,
                share_amount: 500, // 50% of total 1,000 LP shares!
            },
        )
        .unwrap();

        let mut solvent_proposer = alloc_zeroed_pod::<MarginAccount>();
        solvent_proposer.owner = [0x99; 32];
        solvent_proposer.usdc_balance_micro = 10_000_000_000;
        let dcr_st = submit_dcr_fast_track(
            &global,
            &mut dcr_mkt,
            &mut solvent_proposer,
            [0x99; 32],
            &dcr_pk,
            &ed_ix,
            1_700_010_005,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0xCC; 32],
            },
        )
        .unwrap();
        assert_eq!(dcr_st, DCR_STATE_CIRCUIT_BREAKER_FROZEN);
        assert_eq!(dcr_mkt.dcr_challenger, [0u8; 32]);

        let (final_out, slashed) = finalize_dcr_resolution(
            &mut dcr_mkt,
            &mut solvent_proposer,
            1_700_011_000,
            &FinalizeDcrArgs {
                mode: 2, // Council rejects auto-frozen proposer (`dcr_challenger == [0; 32]`)!
                ed25519_ix_idx: 0,
            },
        )
        .unwrap();
        assert_eq!(final_out, 0);
        assert_eq!(slashed, MIN_PROPOSER_BOND_MICRO_USDC);
        assert_eq!(dcr_mkt.market_status, MARKET_STATUS_RESOLVED);

        let lp_usdc_before = real_lp_margin.usdc_balance_micro;
        let (wd_yes, wd_no, wd_usdc_claim) = provide_pm_amm_liquidity(
            1_700_011_010,
            &mut dcr_mkt,
            &mut real_lp_margin,
            &mut real_lp_pos,
            &PmAmmLpArgs {
                is_deposit: 0, // Withdraw LP post-resolution!
                share_amount: 500,
            },
        )
        .unwrap();
        assert!(wd_yes > 0 || wd_no > 0);
        // 20% of $5,000 = $1,000 total `lp_rebate` -> 50% LP share claims >= $499.99 (`499_999_000` micro-USDC)!
        assert!(
            wd_usdc_claim >= 499_999_000,
            "[P1-3] Post-resolution LP must claim pro-rata 20% DCR lp_rebate: got {wd_usdc_claim}"
        );
        assert_eq!(
            real_lp_margin.usdc_balance_micro - lp_usdc_before,
            wd_usdc_claim as i64
        );
        let redeemed_lp = redeem_resolved_outcome(
            &mut dcr_mkt,
            &mut real_lp_margin,
            None,
            &RedeemArgs { market_id: 4 },
        )
        .unwrap();
        assert_eq!(redeemed_lp, wd_no * 1_000_000);

        // 4. `[P0-3]`: Multi-step partial SOL+JitoSOL seizure when Liquidator #1 has limited USDC,
        //    followed by 1-lamport dust sweep & bankrupt Perp resting-order auto-cancel at match time!
        let mut dust_ee = alloc_zeroed_pod::<MarginAccount>();
        let mut small_liq = alloc_zeroed_pod::<MarginAccount>();
        let mut full_liq = alloc_zeroed_pod::<MarginAccount>();
        dust_ee.set_margin_key_prefix(0xDEAD_0001);
        small_liq.set_margin_key_prefix(0xBEEF_0002);
        full_liq.set_margin_key_prefix(0xCAFE_0003);

        // Place a resting 10-lot Perp bid for `dust_ee` while initially funded, then simulate gap loss + 1-lamport dust!
        dust_ee.usdc_balance_micro = 5_000_000_000;
        let bid_tick = ((180_000_000i64 / (perp_slab.header.tick_size_micro_usdc.max(1) as i64))
            - perp_slab.header.base_global_tick)
            .clamp(100, 9_900) as u16;
        place_maker_order(
            &global,
            1_700_000_050,
            &mut perp_mkt,
            &mut perp_slab,
            &mut dust_ee,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: bid_tick,
                qty_lots: 10,
                client_id: 901,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Now give `dust_ee` 10 SOL + 1 lamport JitoSOL + -$3,000 deficit (`base_lots = 0`), while `small_liq` only has $500 USDC!
        dust_ee.usdc_balance_micro = -3_000_000_000;
        dust_ee.sol_lamports = 10_000_000_000; // ~$1,842.60 conservative
        dust_ee.jitosol_lamports = 1; // 1 lamport dust!
        small_liq.usdc_balance_micro = 500_000_000; // $500 USDC (< $3,000 deficit)
        full_liq.usdc_balance_micro = 10_000_000_000; // $10,000 USDC

        let mlp_pre = mlp_vault.total_equity_micro_usdc;
        // Crank 1 (`small_liq` seizes $500 worth of SOL; BackstopMlpVault untouched!)
        liquidate_partial_span_with_markets(
            1_700_000_060,
            &global,
            &mut perp_mkt,
            &mut dust_ee,
            &mut small_liq,
            &mut mlp_vault,
            None,
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
        )
        .unwrap();
        assert_eq!(mlp_vault.total_equity_micro_usdc, mlp_pre);
        assert!(dust_ee.sol_lamports > 0 && dust_ee.sol_lamports < 10_000_000_000);
        assert!(dust_ee.usdc_balance_micro < 0);

        // Crank 2 (`full_liq` sweeps remaining SOL + 1-lamport JitoSOL dust AND socializes residual deficit!)
        liquidate_partial_span_with_markets(
            1_700_000_065,
            &global,
            &mut perp_mkt,
            &mut dust_ee,
            &mut full_liq,
            &mut mlp_vault,
            None,
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
        )
        .unwrap();
        assert_eq!(dust_ee.sol_lamports, 0);
        assert_eq!(
            dust_ee.jitosol_lamports, 0,
            "[P0-3] 1-lamport JitoSOL dust must be swept!"
        );
        assert_eq!(dust_ee.usdc_balance_micro, 0);

        // Now `full_liq` tries to sell into `dust_ee`'s leftover $0-equity resting Perp bid via `0x40` -> MUST auto-cancel!
        let mut makers_arr: [&mut MarginAccount; 1] = [&mut *dust_ee];
        let sweep_res = execute_hybrid_trade(
            &global,
            1_700_000_070,
            &mut perp_mkt,
            &mut perp_slab,
            &mut full_liq,
            &mut makers_arr,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: bid_tick.saturating_sub(20),
                max_lots: 10,
                tif: 1,
            },
        )
        .unwrap();
        assert_eq!(
            sweep_res.clob_filled_lots, 0,
            "[P0-3] Bankrupt $0-equity maker's resting Perp order must be auto-cancelled, not filled!"
        );
        assert_eq!(dust_ee.perp_positions[0].base_lots, 0);
        assert_eq!(dust_ee.perp_positions[0].locked_bid_lots, 0);
        assert_eq!(dust_ee.open_order_count, 0);
    }

    #[test]
    fn test_gate2_7_round3_hardening_all_8_findings() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [185_000_000, 95_000_000_000, 3_500_000_000],
                group_maint_radius_bps: [250, 250, 250],
                group_init_radius_bps: [500, 500, 500],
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
        // `[R3-P1-2]`: `last_sol_sync_ts_s` initialized cleanly without changing 512B size!
        assert_eq!(core::mem::size_of::<GlobalConfig>(), 512);
        assert_eq!(global.last_sol_sync_ts_s(), 1_700_000_000);

        init_or_fund_liquidity_vault(
            &global,
            &mut mlp_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 253,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
        )
        .unwrap();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 250_000_000_000,
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0x10, 0x27, 0x00], // $0.01 = 10_000 micro-USDC
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 185,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0; 32],
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 3,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x33; 32],
            },
        )
        .unwrap();

        // ---------------------------------------------------------------------
        // 1. [R3-P0-1]: Sybil A ($930) + Sybil B ($20k) Off-Market Self-Match Vault Drain Attack!
        // ---------------------------------------------------------------------
        let mut sybil_a = alloc_zeroed_pod::<MarginAccount>();
        let mut sybil_b = alloc_zeroed_pod::<MarginAccount>();
        sybil_a.set_margin_key_prefix(0xA001_0001);
        sybil_b.set_margin_key_prefix(0xB002_0002);
        sybil_a.usdc_balance_micro = 930_000_000; // $930 USDC
        sybil_b.usdc_balance_micro = 20_000_000_000; // $20,000 USDC

        let bgt = perp_slab.header.base_global_tick;
        let tick_23487 = (23_487i64 - bgt) as u16; // $234.87 (+26.96% above $185 mark)
        let tick_19500 = (19_500i64 - bgt) as u16; // $195.00 (+5.4% above $185 mark -> within ±10% band, $1,000 adverse spread!)
        let tick_18500 = (18_500i64 - bgt) as u16; // $185.00 (at mark)

        // Layer (a): Out-of-band $234.87 Bid rejected with `InvalidTickRange`!
        assert_eq!(
            place_maker_order(
                &global,
                1_700_000_005,
                &mut perp_mkt,
                &mut perp_slab,
                &mut sybil_a,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_23487,
                    qty_lots: 100,
                    client_id: 1,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::InvalidTickRange),
            "[R3-P0-1 Layer a] Out-of-band $234.87 SOL-PERP Bid must be rejected!"
        );

        // Layer (b): In-band $195.00 Bid (+$10/lot = $1,000 immediate adverse spread > $930 USDC) rejected with `InsufficientMargin`!
        assert_eq!(
            place_maker_order(
                &global,
                1_700_000_006,
                &mut perp_mkt,
                &mut perp_slab,
                &mut sybil_a,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_19500,
                    qty_lots: 100,
                    client_id: 2,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::InsufficientMargin),
            "[R3-P0-1 Layer b] Adverse limit-vs-mark spread margin must reject under-margined $195 Bid!"
        );

        // Layer (c): Sybil A posts valid $185.00 Bid (95 lots -> ~$878.75 IM < $930).
        // Then SOL mark drops to $172.00 (within ±10% of $185 -> $185 is +7.56% above $172 mark, still in band!),
        // so filling at $185 gives Sybil A -$1,235 instant loss -> negative maintenance equity!
        // When Sybil B tries to sell into Sybil A via `0x40`, Layer (c) MUST roll back the fill AND
        // auto-cancel Sybil A's resting Bid in-place -> 0 lots filled, $0 BackstopMlpVault drain!
        sybil_a.usdc_balance_micro = 980_000_000; // $980 USDC (covers 95 lots @ $185 * 5% * ~1.01 convex mult)
        place_maker_order(
            &global,
            1_700_000_007,
            &mut perp_mkt,
            &mut perp_slab,
            &mut sybil_a,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_18500,
                qty_lots: 95,
                client_id: 3,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Sync mark to $172.00 (keeping d_eff healthy)
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut perp_mkt,
            Some(&mut perp_slab),
            1_700_000_020_000_000,
            172_000_000,
            8,
            11_850,
            500_000_000_000,
        )
        .unwrap();
        // Verify `[R3-P1-2]` updated `last_sol_sync_ts_s` and `[R3-P2-1]` stored un-haircutted JitoSOL rate (`11_850` bps)!
        assert_eq!(global.last_sol_sync_ts_s(), 1_700_000_020);
        assert_eq!(
            global.jitosol_exchange_rate_q64.to_i128(),
            (11_850i128 * meridian_math::ONE_Q64) / 10_000,
            "[R3-P2-1] global.jitosol_exchange_rate_q64 must store exact un-haircutted 11,850 bps Q64!"
        );

        let mlp_before = mlp_vault.total_equity_micro_usdc;
        let b_usdc_before = sybil_b.usdc_balance_micro;
        let lim_170 = (17_000i64 - perp_slab.header.base_global_tick) as u16;
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *sybil_a];
            let res = execute_hybrid_trade(
                &global,
                1_700_000_021,
                &mut perp_mkt,
                &mut perp_slab,
                &mut sybil_b,
                &mut makers,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: lim_170,
                    max_lots: 95,
                    tif: 1,
                },
            )
            .unwrap();
            assert_eq!(
                res.clob_filled_lots, 0,
                "[R3-P0-1 Layer c] Post-fill maker solvency guard MUST roll back & auto-cancel!"
            );
        }
        assert_eq!(sybil_a.perp_positions[0].base_lots, 0);
        assert_eq!(sybil_a.perp_positions[0].locked_bid_lots, 0);
        assert_eq!(sybil_a.open_order_count, 0);
        assert_eq!(sybil_b.usdc_balance_micro, b_usdc_before);
        assert_eq!(mlp_vault.total_equity_micro_usdc, mlp_before);

        // ---------------------------------------------------------------------
        // 2. [R3-P1-1]: 1-Lamport SOL Dust Bypass Rejected + Zombie Collar & Expired 1x Unwind
        // ---------------------------------------------------------------------
        let mut dust_taker = alloc_zeroed_pod::<MarginAccount>();
        dust_taker.set_margin_key_prefix(0xD001_0001);
        dust_taker.usdc_balance_micro = 0;
        dust_taker.sol_lamports = 1; // 1 lamport SOL dust ($0.000000172)
                                     // Post a 1-lot ask from sybil_b @ $172
        let tick_17200 = (17_200i64 - perp_slab.header.base_global_tick) as u16;
        place_maker_order(
            &global,
            1_700_000_025,
            &mut perp_mkt,
            &mut perp_slab,
            &mut sybil_b,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_17200,
                qty_lots: 1,
                client_id: 10,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            // Simulate Solana runtime rollback on Err by running negative check on cloned copies
            let mut mkt_clone = perp_mkt.clone();
            let mut slab_clone = perp_slab.clone();
            let mut sb_clone = sybil_b.clone();
            let mut makers: [&mut MarginAccount; 1] = [&mut *sb_clone];
            assert_eq!(
                execute_hybrid_trade(
                    &global,
                    1_700_000_026,
                    &mut mkt_clone,
                    &mut slab_clone,
                    &mut dust_taker,
                    &mut makers,
                    &HybridTradeArgs {
                        side: 1,
                        is_no: 0,
                        limit_price_bps: tick_17200 + 10,
                        max_lots: 1,
                        tif: 1,
                    },
                ),
                Err(MeridianError::InsufficientMargin),
                "[R3-P1-1] 1-lamport SOL dust MUST NOT bypass negative USDC fee check!"
            );
        }

        // Zombie negative-USDC account with Tranched Collar + expired-unsettled 1x outcome unwinds cleanly via 0x20!
        let mut zombie = alloc_zeroed_pod::<MarginAccount>();
        let mut liq_keeper = alloc_zeroed_pod::<MarginAccount>();
        zombie.set_margin_key_prefix(0xE001_0001);
        liq_keeper.set_margin_key_prefix(0xF001_0001);
        zombie.usdc_balance_micro = 2_000_000_000;
        liq_keeper.usdc_balance_micro = 50_000_000_000;
        let mut empty_m: [&mut MarginAccount; 0] = [];
        open_tranched_collar(
            &global,
            1_700_000_030,
            &mut bin_mkt,
            &mut bin_slab,
            &mut zombie,
            &mut tail_vault,
            &mut empty_m,
            &TranchedCollarArgs {
                lots: 50,
                floor_bps: 4_000,
                limit_price_bps: 6_000,
            },
        )
        .unwrap();
        // Give zombie an unlocked 1x outcome slot on bin_mkt too, then simulate post-Perp negative USDC deficit (-$500)
        // AFTER bin_mkt expiry (`1_700_086_500 > 1_700_086_400`)!
        let z_spot = zombie.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        zombie.outcome_positions[z_spot].yes_lots = 20;
        zombie.usdc_balance_micro = -500_000_000; // -$500 deficit, 0 Perps, 0 SOL, 0 JitoSOL!
        let tail_eq_before = tail_vault.total_equity_micro_usdc;
        let mlp_eq_before_z = mlp_vault.total_equity_micro_usdc;
        let total_usdc_before_z = (zombie.usdc_balance_micro as i128)
            + (liq_keeper.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        let (_, z_closed) = liquidate_partial_span_with_markets(
            1_700_086_500, // expired-unsettled!
            &global,
            &mut bin_mkt,
            &mut zombie,
            &mut liq_keeper,
            &mut mlp_vault,
            Some(&mut tail_vault),
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
        )
        .unwrap();
        assert!(
            z_closed >= 70,
            "[R3-P1-1] Both 20 expired 1x shares and 50 collar shares must unwind!"
        );
        assert_eq!(zombie.active_outcome_mask, 0);
        assert_eq!(
            zombie.usdc_balance_micro, 0,
            "[R3-P1-1] Residual bad debt cleanly socialized after asset unwind!"
        );
        assert_eq!(tail_vault.locked_exposure_micro_usdc, 0);
        assert!(tail_vault.total_equity_micro_usdc >= tail_eq_before);
        assert!(mlp_vault.total_equity_micro_usdc < mlp_eq_before_z);
        let total_usdc_after_z = (zombie.usdc_balance_micro as i128)
            + (liq_keeper.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        assert_eq!(
            total_usdc_before_z, total_usdc_after_z,
            "[R3-P1-1] Exact 0 micro-USDC conservation drift during zombie collar + expired 1x unwind!"
        );

        // ---------------------------------------------------------------------
        // 3. [R3-P1-3]: `maker_margin` Active-Market Completeness in `0x40`
        // ---------------------------------------------------------------------
        // Give `sybil_b` an active Binary position on `bin_mkt` (market 3), then try to fill
        // `sybil_b`'s resting Perp ask WITHOUT passing `bin_mkt` in `extra_markets`!
        let sb_out = sybil_b.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        sybil_b.outcome_positions[sb_out].yes_lots = 10;
        sybil_b.sync_active_masks();
        let mut fresh_taker = alloc_zeroed_pod::<MarginAccount>();
        fresh_taker.set_margin_key_prefix(0xF002_0002);
        fresh_taker.usdc_balance_micro = 10_000_000_000;
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *sybil_b];
            assert_eq!(
                execute_hybrid_trade_with_markets(
                    &global,
                    1_700_000_035,
                    &mut perp_mkt,
                    &mut perp_slab,
                    &mut fresh_taker,
                    &mut makers,
                    &[], // MISSING maker's active `bin_mkt`!
                    &HybridTradeArgs {
                        side: 1,
                        is_no: 0,
                        limit_price_bps: tick_17200 + 10,
                        max_lots: 1,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                ),
                Err(MeridianError::MissingMarketState),
                "[R3-P1-3] Missing maker active market MUST return MissingMarketState!"
            );
            // Under `TIF_PARTIAL_ON_MISSING_MAKER`, it breaks cleanly with 0 fills!
            let partial_res = execute_hybrid_trade_with_markets(
                &global,
                1_700_000_035,
                &mut perp_mkt,
                &mut perp_slab,
                &mut fresh_taker,
                &mut makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_17200 + 10,
                    max_lots: 1,
                    tif: TIF_PARTIAL_ON_MISSING_MAKER,
                },
            )
            .unwrap();
            assert_eq!(partial_res.clob_filled_lots, 0);
            // Passing `&[&*bin_mkt]` succeeds!
            let ok_res = execute_hybrid_trade_with_markets(
                &global,
                1_700_000_035,
                &mut perp_mkt,
                &mut perp_slab,
                &mut fresh_taker,
                &mut makers,
                &[&*bin_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_17200 + 10,
                    max_lots: 1,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(ok_res.clob_filled_lots, 1);
        }

        // ---------------------------------------------------------------------
        // 4. [R3-P1-4]: Anti-JELLY Convex Multiplier in `0x30` (base_lots == 0) & `0x20`
        // ---------------------------------------------------------------------
        perp_mkt.d_eff_micro_usdc = 50_000_000_000; // $50,000 thin book depth
        let mut whale = alloc_zeroed_pod::<MarginAccount>();
        whale.set_margin_key_prefix(0x9001_0001);
        // 1,000 lots @ $172 = $172,000 notional (`3.44x` D_eff -> `psi_init >> 1.0x`!).
        // Base 5% IM = $8,600, so $15,000 USDC would pass at 1.0x IM but MUST fail Anti-JELLY convex IM!
        whale.usdc_balance_micro = 15_000_000_000;
        assert_eq!(
            place_maker_order(
                &global,
                1_700_000_040,
                &mut perp_mkt,
                &mut perp_slab,
                &mut whale,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: tick_17200,
                    qty_lots: 1_000,
                    client_id: 99,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::InsufficientMargin),
            "[R3-P1-4] Whale resting Perp order with base_lots == 0 MUST enforce Anti-JELLY convex margin!"
        );
        // In `0x20`: liquidating a whale position updates `oi_mult_init_bps`/`oi_mult_maint_bps` on `liquidator`!
        let mut whale_ee = alloc_zeroed_pod::<MarginAccount>();
        let mut whale_or = alloc_zeroed_pod::<MarginAccount>();
        whale_ee.set_margin_key_prefix(0x9002_0002);
        whale_or.set_margin_key_prefix(0x9003_0003);
        whale_ee.usdc_balance_micro = 1_000_000_000;
        whale_or.usdc_balance_micro = 500_000_000_000;
        let ee_p = whale_ee.find_or_alloc_perp_slot(1, 0).unwrap();
        whale_ee.perp_positions[ee_p].base_lots = 500;
        whale_ee.perp_positions[ee_p].quote_entry_micro_usdc = -90_000_000_000; // -$4,000 PnL @ $172
        whale_ee.perp_positions[ee_p].cached_mark_price_q64 = perp_mkt.mark_price_q64;
        perp_mkt.open_interest_lots = 500;
        liquidate_partial_span_with_markets(
            1_700_000_045,
            &global,
            &mut perp_mkt,
            &mut whale_ee,
            &mut whale_or,
            &mut mlp_vault,
            None,
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 500,
            },
        )
        .unwrap();
        assert!(
            whale_or.perp_positions[0].oi_mult_init_bps > 10_000
                && whale_or.perp_positions[0].oi_mult_maint_bps > 10_000,
            "[R3-P1-4] 0x20 liquidation MUST recompute Anti-JELLY convex multipliers on liquidator!"
        );

        // ---------------------------------------------------------------------
        // 5. [R3-P2-3]: `find_or_alloc_collar_slot` Must Isolate Different `cum_tail_funding_q64` Epochs
        // ---------------------------------------------------------------------
        let mut collar_m = alloc_zeroed_pod::<MarginAccount>();
        bin_mkt.cum_tail_funding_q64 = AlignedI128::from_i128(100);
        let s1 = collar_m.find_or_alloc_collar_slot(&bin_mkt, 4_000).unwrap();
        collar_m.outcome_positions[s1].yes_lots = 10;
        collar_m.outcome_positions[s1].last_cum_tail_funding_q64 = bin_mkt.cum_tail_funding_q64;
        bin_mkt.cum_tail_funding_q64 = AlignedI128::from_i128(500);
        let s2 = collar_m.find_or_alloc_collar_slot(&bin_mkt, 4_000).unwrap();
        assert_ne!(
            s1, s2,
            "[R3-P2-3] find_or_alloc_collar_slot MUST NOT merge collars with different cum_tail_funding_q64!"
        );
    }

    #[test]
    fn test_gate2_7_adversarial_bypasses_sealed() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();

        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [185_000_000, 95_000_000_000, 3_500_000_000],
                group_maint_radius_bps: [250, 250, 250],
                group_init_radius_bps: [500, 500, 500], // 5% IM, ±10% band!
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
        init_or_fund_liquidity_vault(
            &global,
            &mut mlp_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 253,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 500_000_000_000,
            },
        )
        .unwrap();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 250_000_000_000,
            },
        )
        .unwrap();
        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0x10, 0x27, 0x00], // $0.01 = 10_000 micro-USDC
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 185,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0; 32],
            },
        )
        .unwrap();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            1_700_000_000,
            &InitMarketArgs {
                market_id: 3,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 1_700_086_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x33; 32],
            },
        )
        .unwrap();

        // ---------------------------------------------------------------------
        // 1. Reducing-Order Off-Mark Self-Match Bad-Debt Exploit (`[R3-P0-1]` Bypass Fix!)
        //    Sybil A deposits $3,000, opens +100 LONG @ $185, posts reducing Ask 100 @ $166.50
        //    (-10% in-band; $1,850 adverse spread passes Layer b with $3k), withdraws $2,000 via
        //    0x42 leaving $1,000 (~5.4% > 5% IM), then Sybil B buys 100 @ $166.50 via 0x40.
        //    Layer (c) MUST catch the reducing-order insolvency, roll back, & auto-cancel!
        // ---------------------------------------------------------------------
        let mut sybil_a = alloc_zeroed_pod::<MarginAccount>();
        let mut sybil_b = alloc_zeroed_pod::<MarginAccount>();
        sybil_a.set_margin_key_prefix(0xAA01_0001);
        sybil_b.set_margin_key_prefix(0xBB02_0002);
        sybil_a.usdc_balance_micro = 3_000_000_000;
        sybil_b.usdc_balance_micro = 50_000_000_000;

        let bgt = perp_slab.header.base_global_tick;
        let tick_18500 = (18_500i64 - bgt) as u16;
        let tick_16650 = (16_650i64 - bgt) as u16;

        // Open +100 LONG for Sybil A / -100 SHORT for Sybil B @ $185.00
        place_maker_order(
            &global,
            1_700_000_005,
            &mut perp_mkt,
            &mut perp_slab,
            &mut sybil_b,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_18500,
                qty_lots: 100,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *sybil_b];
            execute_hybrid_trade(
                &global,
                1_700_000_006,
                &mut perp_mkt,
                &mut perp_slab,
                &mut sybil_a,
                &mut makers,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_18500 + 5,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        assert_eq!(sybil_a.perp_positions[0].base_lots, 100);

        // Sybil A posts reducing Ask 100 @ $166.50 (-10% in-band, adverse spread $1,850 < $3,000 - IM)
        place_maker_order(
            &global,
            1_700_000_007,
            &mut perp_mkt,
            &mut perp_slab,
            &mut sybil_a,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_16650,
                qty_lots: 100,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Sybil A withdraws $2,000 via 0x42 leaving ~$992.60 USDC (passes IM for +100 LONG)
        deposit_or_withdraw_margin_with_markets(
            1_700_000_008,
            &global,
            &mut sybil_a,
            &[&*perp_mkt],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 2_000_000_000,
            },
        )
        .unwrap();

        let a_usdc_pre = sybil_a.usdc_balance_micro;
        let b_usdc_pre = sybil_b.usdc_balance_micro;
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *sybil_a];
            let res = execute_hybrid_trade(
                &global,
                1_700_000_009,
                &mut perp_mkt,
                &mut perp_slab,
                &mut sybil_b,
                &mut makers,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_16650 + 5,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                res.clob_filled_lots, 0,
                "[R3-P0-1] Off-market REDUCING self-match that causes maker bad debt MUST roll back & auto-cancel!"
            );
        }
        assert_eq!(sybil_a.perp_positions[0].base_lots, 100);
        assert_eq!(sybil_a.perp_positions[0].locked_ask_lots, 0);
        assert_eq!(sybil_a.open_order_count, 0);
        assert_eq!(sybil_a.usdc_balance_micro, a_usdc_pre);
        assert_eq!(sybil_b.usdc_balance_micro, b_usdc_pre);

        // ---------------------------------------------------------------------
        // 2. Multi-Maker `0x40` Sweep Interleaving Layer (c) Rollback:
        //    Maker 1 ($185, solvent) -> Maker 2 ($185, Layer c rollback+cancel) -> Maker 3 ($184, solvent)
        // ---------------------------------------------------------------------
        let mut m1 = alloc_zeroed_pod::<MarginAccount>();
        let mut m2 = alloc_zeroed_pod::<MarginAccount>();
        let mut m3 = alloc_zeroed_pod::<MarginAccount>();
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        m1.set_margin_key_prefix(0x1111_0001);
        m2.set_margin_key_prefix(0x2222_0002);
        m3.set_margin_key_prefix(0x3333_0003);
        taker.set_margin_key_prefix(0x4444_0004);
        m1.usdc_balance_micro = 20_000_000_000;
        m2.usdc_balance_micro = 980_000_000; // enough for 95 lots @ $185, insolvent if mark drops to $172!
        m3.usdc_balance_micro = 20_000_000_000;
        taker.usdc_balance_micro = 50_000_000_000;

        let tick_18400 = (18_400i64 - perp_slab.header.base_global_tick) as u16;
        place_maker_order(
            &global,
            1_700_000_010,
            &mut perp_mkt,
            &mut perp_slab,
            &mut m1,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_18500,
                qty_lots: 10,
                client_id: 101,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order(
            &global,
            1_700_000_011,
            &mut perp_mkt,
            &mut perp_slab,
            &mut m2,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_18500,
                qty_lots: 95,
                client_id: 102,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order(
            &global,
            1_700_000_012,
            &mut perp_mkt,
            &mut perp_slab,
            &mut m3,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_18400,
                qty_lots: 15,
                client_id: 103,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Drop mark to $172 (m1 & m3 remain super healthy; m2 breaches Layer c post-fill!)
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut perp_mkt,
            Some(&mut perp_slab),
            1_700_000_020_000_000,
            172_000_000,
            8,
            11_850,
            500_000_000_000,
        )
        .unwrap();

        let oi_before_mm = perp_mkt.open_interest_lots;
        let cash_before_mm: i128 = (m1.usdc_balance_micro as i128)
            + (m2.usdc_balance_micro as i128)
            + (m3.usdc_balance_micro as i128)
            + (taker.usdc_balance_micro as i128)
            + (perp_mkt.net_vault_usdc_micro() as i128);
        let lim_170 = (17_000i64 - perp_slab.header.base_global_tick) as u16;
        let mm_res = {
            let mut makers: [&mut MarginAccount; 3] = [&mut *m1, &mut *m2, &mut *m3];
            execute_hybrid_trade(
                &global,
                1_700_000_021,
                &mut perp_mkt,
                &mut perp_slab,
                &mut taker,
                &mut makers,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: lim_170,
                    max_lots: 120,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap()
        };
        assert_eq!(
            mm_res.clob_filled_lots, 25,
            "Maker 1 (10) + Maker 3 (15) must fill; Maker 2 rolled back!"
        );
        assert_eq!(m1.perp_positions[0].base_lots, 10);
        assert_eq!(m2.perp_positions[0].base_lots, 0);
        assert_eq!(m2.perp_positions[0].locked_bid_lots, 0);
        assert_eq!(m2.open_order_count, 0);
        assert_eq!(m3.perp_positions[0].base_lots, 15);
        assert_eq!(taker.perp_positions[0].base_lots, -25);
        assert_eq!(perp_mkt.open_interest_lots, oi_before_mm + 25);
        let cash_after_mm: i128 = (m1.usdc_balance_micro as i128)
            + (m2.usdc_balance_micro as i128)
            + (m3.usdc_balance_micro as i128)
            + (taker.usdc_balance_micro as i128)
            + (perp_mkt.net_vault_usdc_micro() as i128);
        assert_eq!(
            cash_before_mm, cash_after_mm,
            "Exact 0 drift across multi-maker rollback interleaving!"
        );

        // ---------------------------------------------------------------------
        // 3. `[R3-P1-4]` Resting-Order Anti-JELLY Multiplier Persistence Across 1-Lot Round-Trip
        // ---------------------------------------------------------------------
        perp_mkt.d_eff_micro_usdc = 50_000_000_000; // $50k thin book
        let mut whale = alloc_zeroed_pod::<MarginAccount>();
        let mut mm_cp = alloc_zeroed_pod::<MarginAccount>();
        whale.set_margin_key_prefix(0x7777_0001);
        mm_cp.set_margin_key_prefix(0x8888_0002);
        whale.usdc_balance_micro = 80_000_000_000;
        mm_cp.usdc_balance_micro = 80_000_000_000;
        let tick_17100 = (17_100i64 - perp_slab.header.base_global_tick) as u16;
        let tick_17200 = (17_200i64 - perp_slab.header.base_global_tick) as u16;
        // Whale posts 500-lot resting Bid @ $171 -> convex `oi_mult_init_bps >> 10_000`
        place_maker_order(
            &global,
            1_700_000_025,
            &mut perp_mkt,
            &mut perp_slab,
            &mut whale,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_17100,
                qty_lots: 500,
                client_id: 201,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mult_after_post = whale.perp_positions[0].oi_mult_init_bps;
        assert!(mult_after_post > 15_000);

        // Whale executes a 1-lot Buy and 1-lot Sell returning `base_lots` to 0
        place_maker_order(
            &global,
            1_700_000_026,
            &mut perp_mkt,
            &mut perp_slab,
            &mut mm_cp,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_17200,
                qty_lots: 1,
                client_id: 202,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *mm_cp];
            execute_hybrid_trade(
                &global,
                1_700_000_027,
                &mut perp_mkt,
                &mut perp_slab,
                &mut whale,
                &mut makers,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_17200 + 5,
                    max_lots: 1,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        place_maker_order(
            &global,
            1_700_000_028,
            &mut perp_mkt,
            &mut perp_slab,
            &mut mm_cp,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_17100 + 50,
                qty_lots: 1,
                client_id: 203,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut makers: [&mut MarginAccount; 1] = [&mut *mm_cp];
            execute_hybrid_trade(
                &global,
                1_700_000_029,
                &mut perp_mkt,
                &mut perp_slab,
                &mut whale,
                &mut makers,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_17100 + 40,
                    max_lots: 1,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        assert_eq!(whale.perp_positions[0].base_lots, 0);
        assert_eq!(whale.perp_positions[0].locked_bid_lots, 500);
        assert!(
            whale.perp_positions[0].oi_mult_init_bps >= mult_after_post,
            "[R3-P1-4] 1-lot round-trip MUST NOT reset resting-order Anti-JELLY oi_mult_init_bps! got {} vs {}",
            whale.perp_positions[0].oi_mult_init_bps,
            mult_after_post
        );
        // Attempting to withdraw down to $6,000 (< convex IM, > 1.0x IM = $4,300) MUST fail!
        let wd_amt = (whale.usdc_balance_micro - 6_000_000_000) as u64;
        assert_eq!(
            deposit_or_withdraw_margin_with_markets(
                1_700_000_030,
                &global,
                &mut whale,
                &[&*perp_mkt],
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: wd_amt,
                },
            ),
            Err(MeridianError::InsufficientMargin),
            "[R3-P1-4] Whale must NOT bypass convex IM on resting order after 1-lot round-trip!"
        );

        // ---------------------------------------------------------------------
        // 4. Multi-Slot Tranched Collar `max_lots` Cap in `0x20` Step 4b (`[R3-P1-1]`)
        // ---------------------------------------------------------------------
        let mut z2 = alloc_zeroed_pod::<MarginAccount>();
        let mut k2 = alloc_zeroed_pod::<MarginAccount>();
        z2.set_margin_key_prefix(0xE002_0001);
        k2.set_margin_key_prefix(0xF003_0002);
        z2.usdc_balance_micro = 5_000_000_000;
        k2.usdc_balance_micro = 50_000_000_000;
        let mut no_mk: [&mut MarginAccount; 0] = [];
        open_tranched_collar(
            &global,
            1_700_000_035,
            &mut bin_mkt,
            &mut bin_slab,
            &mut z2,
            &mut tail_vault,
            &mut no_mk,
            &TranchedCollarArgs {
                lots: 30,
                floor_bps: 4_000,
                limit_price_bps: 6_500,
            },
        )
        .unwrap();
        // Advance tail funding epoch so second collar opens in a separate slot (`[R3-P2-3]`)
        bin_mkt.cum_tail_funding_q64 = AlignedI128::from_i128(1_000_000);
        open_tranched_collar(
            &global,
            1_700_000_036,
            &mut bin_mkt,
            &mut bin_slab,
            &mut z2,
            &mut tail_vault,
            &mut no_mk,
            &TranchedCollarArgs {
                lots: 30,
                floor_bps: 4_000,
                limit_price_bps: 6_500,
            },
        )
        .unwrap();
        assert_eq!(z2.active_outcome_mask.count_ones(), 2);
        z2.usdc_balance_micro = -500_000_000;
        let tot_before: i128 = (z2.usdc_balance_micro as i128)
            + (k2.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        let (_, closed_c) = liquidate_partial_span_with_markets(
            1_700_000_040,
            &global,
            &mut bin_mkt,
            &mut z2,
            &mut k2,
            &mut mlp_vault,
            Some(&mut tail_vault),
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 40, // Strictly cap across both 30-lot collar slots!
            },
        )
        .unwrap();
        assert_eq!(
            closed_c, 40,
            "[R3-P1-1] Step 4b must respect args.max_lots across multiple collar slots!"
        );
        let rem_yes: i64 = z2.outcome_positions.iter().map(|o| o.yes_lots).sum();
        assert_eq!(rem_yes, 20);
        let tot_after: i128 = (z2.usdc_balance_micro as i128)
            + (k2.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        assert_eq!(
            tot_before, tot_after,
            "Exact 0 drift on multi-slot partial collar zombie unwind!"
        );

        // ---------------------------------------------------------------------
        // 5. `[R4-P2-4]` Multi-Slot Collar Step 4b Intra-Loop Debt-Cleared Break
        // ---------------------------------------------------------------------
        // When Slot 0's refund clears `liquidatee.usdc_balance_micro >= 0`, Step 4b MUST
        // stop immediately and leave Slot 1 completely untouched (no unnecessary unwind / 5% fee!).
        let mut z3 = alloc_zeroed_pod::<MarginAccount>();
        let mut k3 = alloc_zeroed_pod::<MarginAccount>();
        z3.set_margin_key_prefix(0xE003_0001);
        k3.set_margin_key_prefix(0xF004_0002);
        z3.usdc_balance_micro = 5_000_000_000;
        k3.usdc_balance_micro = 50_000_000_000;
        open_tranched_collar(
            &global,
            1_700_000_045,
            &mut bin_mkt,
            &mut bin_slab,
            &mut z3,
            &mut tail_vault,
            &mut no_mk,
            &TranchedCollarArgs {
                lots: 30,
                floor_bps: 3_000,
                limit_price_bps: 7_500,
            },
        )
        .unwrap();
        open_tranched_collar(
            &global,
            1_700_000_046,
            &mut bin_mkt,
            &mut bin_slab,
            &mut z3,
            &mut tail_vault,
            &mut no_mk,
            &TranchedCollarArgs {
                lots: 30,
                floor_bps: 3_500,
                limit_price_bps: 7_500,
            },
        )
        .unwrap();
        assert_eq!(z3.active_outcome_mask.count_ones(), 2);
        let mut active_slots = [0usize; 2];
        let mut active_cnt = 0usize;
        for (i, o) in z3.outcome_positions.iter().enumerate() {
            if o.is_active != 0 && o.yes_lots == 30 {
                active_slots[active_cnt] = i;
                active_cnt += 1;
            }
        }
        assert_eq!(active_cnt, 2);
        let first_slot = active_slots[0];
        let second_slot = active_slots[1];
        // Set negative USDC debt (-$1.00) strictly smaller than first Collar slot's unwind refund
        z3.usdc_balance_micro = -1_000_000;
        let tot3_before: i128 = (z3.usdc_balance_micro as i128)
            + (k3.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        let (_, closed_r4) = liquidate_partial_span_with_markets(
            1_700_000_050,
            &global,
            &mut bin_mkt,
            &mut z3,
            &mut k3,
            &mut mlp_vault,
            Some(&mut tail_vault),
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 60, // Enough to unwind both slots if loop did not break!
            },
        )
        .unwrap();
        assert_eq!(
            closed_r4, 5,
            "[Obs-2] Step 4b must size exact ceil(|usdc_balance| / per_lot_refund) lots (=5), NOT over-unwind all 30 lots!"
        );
        assert_eq!(z3.outcome_positions[first_slot].yes_lots, 25);
        assert_eq!(z3.outcome_positions[first_slot].is_active, 1);
        assert_eq!(
            z3.outcome_positions[second_slot].yes_lots, 30,
            "[R4-P2-4] Second Collar slot must remain completely untouched!"
        );
        assert_eq!(z3.outcome_positions[second_slot].is_active, 1);
        assert!(
            z3.usdc_balance_micro >= 0,
            "[R4-P2-4] Negative USDC debt must be cleared to >= 0! got {}",
            z3.usdc_balance_micro
        );
        let tot3_after: i128 = (z3.usdc_balance_micro as i128)
            + (k3.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (bin_mkt.net_vault_usdc_micro() as i128);
        assert_eq!(
            tot3_before, tot3_after,
            "Exact 0 drift on [Obs-2]/[R4-P2-4] exact collar sizing!"
        );
    }

    #[test]
    fn test_gate3_all_four_kill_shots_and_polish_invariants() {
        let mut global = GlobalConfig::zeroed();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            1_700_000_000,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [7u8; 32],
                pyth_lazer_storage: [6u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_200_000_000],
                group_maint_radius_bps: [1_000, 800, 1_000],
                group_init_radius_bps: [1_500, 1_200, 1_500],
                sol_lazer_feed_id: 1,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 3,
                bump: 255,
                _pad: [0u8; 6],
            },
        )
        .unwrap();

        let mk_args = |market_id: u16,
                       instrument_kind: u8,
                       risk_group_id: u8,
                       resolution_kind: u8,
                       expiry_ts_s: i64,
                       strike_micro: u64,
                       amm_l: u64|
         -> InitMarketArgs {
            InitMarketArgs {
                market_id,
                instrument_kind,
                risk_group_id,
                resolution_kind,
                comparison_op: 0,
                bump: 255,
                vault_bump: 253,
                slab_bump: 254,
                _pad0: if instrument_kind == INSTRUMENT_LINEAR_PERP {
                    [0x10, 0x27, 0x00] // 10_000 micro-USDC = $0.01 tick
                } else {
                    [0u8; 3]
                },
                pyth_lazer_feed_id: if resolution_kind == RESOLUTION_PARAMETRIC_PYTH {
                    1
                } else {
                    0
                },
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 30,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s,
                parametric_strike_micro_usdc: strike_micro,
                amm_initial_l_lots: amm_l,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [9u8; 32],
            }
        };

        // [Obs-3]: Reject LinearPerp + RESOLUTION_NON_PARAMETRIC_DCR in 0x01
        let mut bad_mkt = MarketState::zeroed();
        let mut bad_slab = OrderbookSlab::zeroed();
        let obs3_err = init_market_and_slab(
            &mut global,
            &mut bad_mkt,
            &mut bad_slab,
            [9u8; 32],
            [10u8; 32],
            [11u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                99,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_NON_PARAMETRIC_DCR,
                0,
                0,
                0,
            ),
        );
        assert_eq!(obs3_err, Err(MeridianError::InvalidLeverageParameters));

        // Init live SOL-PERP (id=0), FOMC Binary Event (id=1), Contingent SOL-PERP|FOMC==YES (id=2),
        // Contingent SOL-PERP|FOMC==NO (id=3), and Parametric SOL Binary K1=$185 (id=4)
        let mut sol_perp = MarketState::zeroed();
        let mut sol_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut sol_perp,
            &mut sol_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                0,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                0,
                0,
                0,
            ),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut sol_perp,
            Some(&mut sol_slab),
            1_700_000_010_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        let mut fomc_mkt = MarketState::zeroed();
        let mut fomc_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut fomc_mkt,
            &mut fomc_slab,
            [23u8; 32],
            [24u8; 32],
            [25u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                1,
                INSTRUMENT_BINARY_OUTCOME,
                3,
                RESOLUTION_NON_PARAMETRIC_DCR,
                1_700_086_400,
                0,
                10_000,
            ),
        )
        .unwrap();

        let mut cond_yes = MarketState::zeroed();
        let mut cond_yes_slab = OrderbookSlab::zeroed();
        init_market_and_slab_with_contingent(
            &mut global,
            &mut cond_yes,
            &mut cond_yes_slab,
            [26u8; 32],
            [27u8; 32],
            [28u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                2,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                0,
                0,
                0,
            ),
            Some(ContingentPerpInitExt {
                event_market_id: 1,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
                target_perp_market_id: 0,
            }),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut cond_yes,
            Some(&mut cond_yes_slab),
            1_700_000_010_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        let mut cond_no = MarketState::zeroed();
        let mut cond_no_slab = OrderbookSlab::zeroed();
        init_market_and_slab_with_contingent(
            &mut global,
            &mut cond_no,
            &mut cond_no_slab,
            [29u8; 32],
            [30u8; 32],
            [31u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                3,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                0,
                0,
                0,
            ),
            Some(ContingentPerpInitExt {
                event_market_id: 1,
                trigger_outcome: CONTINGENT_TRIGGER_NO,
                target_perp_market_id: 0,
            }),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut cond_no,
            Some(&mut cond_no_slab),
            1_700_000_010_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        // Setup Alice (pure USDC) and Bob (100% JitoSOL, $0 idle USDC -> Kill-Shot #2!)
        let mut alice = MarginAccount::zeroed();
        alice.owner = [101u8; 32];
        alice.set_margin_key_prefix(0xAAA1);
        alice.usdc_balance_micro = 50_000_000_000;

        let mut bob = MarginAccount::zeroed();
        bob.owner = [102u8; 32];
        bob.set_margin_key_prefix(0xBBB2);
        bob.usdc_balance_micro = 0; // $0 IDLE USDC!
        bob.jitosol_lamports = 100_000_000_000; // 100 JitoSOL (~$22,000)

        // `[G3-P0-4]`: Seed unencumbered BackstopMlpVault protocol USDC float so 100% JitoSOL borrow is physically backed!
        global.add_protocol_usdc_float_micro(100_000_000_000);

        // KILL-SHOT #2: Bob trades FOMC Binary `pm-AMM` with 100% JitoSOL ($0 idle USDC)!
        let mut empty_makers: [&mut MarginAccount; 0] = [];
        let jito_fill = execute_hybrid_trade_with_markets(
            &global,
            1_700_000_020,
            &mut fomc_mkt,
            &mut fomc_slab,
            &mut bob,
            &mut empty_makers,
            &[],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 7_000,
                max_lots: 100,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(jito_fill.total_filled_lots, 100);
        assert!(
            bob.usdc_balance_micro < 0,
            "Bob paid Binary pm-AMM trade via JitoSOL backing!"
        );

        // KILL-SHOT #3A: HumidiFi-style 0-CU Intrusive OraclePegged quote on `sol_perp`
        let peg_slot = place_maker_order_with_markets(
            &global,
            1_700_000_020,
            &mut sol_perp,
            &mut sol_slab,
            &mut alice,
            &[],
            &PlaceMakerArgs {
                side: 0, // Sell ask
                is_no: 0,
                price_bps: 0,
                qty_lots: 5,
                client_id: 777,
                flags: ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 5, // +5 ticks ($0.05) above oracle mark
            },
        )
        .unwrap();
        assert_eq!(sol_slab.header.oracle_peg_head_ask, peg_slot);
        assert_eq!(sol_slab.header.oracle_peg_count(), 1);
        // Oracle jumps from $200 -> $205: 0-CU repricing moves peg quote from $200.05 -> $205.05!
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut sol_perp,
            Some(&mut sol_slab),
            1_700_000_030_000_000,
            205_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();
        let new_eff_tick =
            effective_pegged_global_tick(&sol_perp, &sol_slab, &sol_slab.orders[peg_slot as usize]);
        assert_eq!(
            new_eff_tick, 20_505,
            "0-CU OraclePegged ask repriced automatically to $205.05!"
        );

        // Bob (with 100% JitoSOL) crosses Alice's repriced OraclePegged ask at $205.05!
        let rel_limit = (20_510 - sol_slab.header.base_global_tick) as u16;
        let mut makers_a = [&mut alice];
        let peg_fill = execute_hybrid_trade_with_markets(
            &global,
            1_700_000_035,
            &mut sol_perp,
            &mut sol_slab,
            &mut bob,
            &mut makers_a,
            &[&fomc_mkt],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: rel_limit,
                max_lots: 2,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(peg_fill.clob_filled_lots, 2);
        assert_eq!(sol_slab.orders[peg_slot as usize].qty_lots, 3);
        let _ = cancel_order(
            &mut sol_perp,
            &mut sol_slab,
            &mut alice,
            &CancelOrderArgs {
                order_slot_idx: peg_slot,
                order_id: 777,
            },
        )
        .unwrap();
        assert_eq!(sol_slab.header.oracle_peg_count(), 0);

        // KILL-SHOT #3B: Dual-Flow Batch Auction (DFBA) in `0x41` on `cond_yes` & `cond_no`
        let encode_hybrid = |a: &HybridTradeArgs| -> [u8; 13] {
            let mut b = [0u8; 13];
            b[0] = a.side;
            b[1] = a.is_no;
            let lp = a.limit_price_bps;
            let ml = a.max_lots;
            b[2..4].copy_from_slice(&lp.to_le_bytes());
            b[4..12].copy_from_slice(&ml.to_le_bytes());
            b[12] = a.tif;
            b
        };
        let rel_hi = (20_050 - cond_yes_slab.header.base_global_tick) as u16;
        let rel_lo = (19_950 - cond_yes_slab.header.base_global_tick) as u16;
        let t0 = HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: rel_hi,
            max_lots: 10,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        };
        let t1 = HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: rel_lo,
            max_lots: 10,
            tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL,
        };
        let mut dfba_payload = [0u8; 3 + 26];
        dfba_payload[0] = 0;
        dfba_payload[1] = 0;
        dfba_payload[2] = 2;
        dfba_payload[3..16].copy_from_slice(&encode_hybrid(&t0));
        dfba_payload[16..29].copy_from_slice(&encode_hybrid(&t1));

        // Reject unauthorized taker_slot=1 if auth mask only authorizes slot 0!
        {
            let mut m_bob = [&mut bob];
            let unauth = batch_update_market_with_markets_and_auth(
                &global,
                1_700_000_035,
                &mut cond_yes,
                &mut cond_yes_slab,
                &mut alice,
                &mut m_bob,
                &[&sol_perp, &fomc_mkt],
                &dfba_payload,
                0b01,
            );
            assert_eq!(unauth, Err(MeridianError::UnauthorizedCaller));
        }
        // Authorized DFBA match on `cond_yes` (`SOL-PERP | IF FOMC==YES`)
        {
            let mut m_bob = [&mut bob];
            let dfba_res = batch_update_market_with_markets_and_auth(
                &global,
                1_700_000_035,
                &mut cond_yes,
                &mut cond_yes_slab,
                &mut alice,
                &mut m_bob,
                &[&sol_perp, &fomc_mkt],
                &dfba_payload,
                0b11,
            )
            .unwrap();
            assert_eq!(
                dfba_res.total_filled_lots, 10,
                "DFBA cleared 10 opposing lots uniformly!"
            );
        }
        // Also open matching 10 lots on `cond_no` (`SOL-PERP | IF FOMC==NO`) via DFBA
        {
            let mut m_bob = [&mut bob];
            let dfba_no = batch_update_market_with_markets_and_auth(
                &global,
                1_700_000_035,
                &mut cond_no,
                &mut cond_no_slab,
                &mut alice,
                &mut m_bob,
                &[&sol_perp, &fomc_mkt, &cond_yes],
                &dfba_payload,
                0b11,
            )
            .unwrap();
            assert_eq!(dfba_no.total_filled_lots, 10);
        }

        // KILL-SHOT #1: FOMC resolves YES (10_000 bps)!
        fomc_mkt.resolved_outcome_bps = 10_000;
        fomc_mkt.market_status = MARKET_STATUS_RESOLVED;

        let sys_usdc = |a: &MarginAccount,
                        b: &MarginAccount,
                        m0: &MarketState,
                        m1: &MarketState,
                        m2: &MarketState,
                        m3: &MarketState|
         -> i128 {
            let mut sum = (a.usdc_balance_micro as i128)
                + (b.usdc_balance_micro as i128)
                + (m0.net_vault_usdc_micro() as i128)
                + (m1.net_vault_usdc_micro() as i128)
                + (m2.net_vault_usdc_micro() as i128)
                + (m3.net_vault_usdc_micro() as i128);
            for (i, p) in a.perp_positions.iter().enumerate() {
                if p.is_active != 0 {
                    sum += p.quote_entry_micro_usdc as i128;
                    if a.is_contingent_perp_slot(i) {
                        sum += p.realized_pnl_micro as i128;
                    }
                }
            }
            for (i, p) in b.perp_positions.iter().enumerate() {
                if p.is_active != 0 {
                    sum += p.quote_entry_micro_usdc as i128;
                    if b.is_contingent_perp_slot(i) {
                        sum += p.realized_pnl_micro as i128;
                    }
                }
            }
            sum
        };
        let tot_before = sys_usdc(&alice, &bob, &sol_perp, &fomc_mkt, &cond_yes, &cond_no);

        let (act_a, lots_a) = settle_contingent_perp_with_markets(
            &mut cond_yes,
            &fomc_mkt,
            Some(&mut sol_perp),
            None,
            &mut alice,
            &SettleContingentPerpArgs {
                contingent_market_id: 2,
            },
        )
        .unwrap();
        assert!(act_a && lots_a == 10);
        assert_eq!(
            sys_usdc(&alice, &bob, &sol_perp, &fomc_mkt, &cond_yes, &cond_no),
            tot_before
        );

        let (act_b, lots_b) = settle_contingent_perp_with_markets(
            &mut cond_yes,
            &fomc_mkt,
            Some(&mut sol_perp),
            None,
            &mut bob,
            &SettleContingentPerpArgs {
                contingent_market_id: 2,
            },
        )
        .unwrap();
        assert!(act_b && lots_b == -10);
        assert_eq!(
            sys_usdc(&alice, &bob, &sol_perp, &fomc_mkt, &cond_yes, &cond_no),
            tot_before
        );

        let alice_usdc_pre_void = alice.usdc_balance_micro;
        let (void_a, vlots_a) = settle_contingent_perp_with_markets(
            &mut cond_no,
            &fomc_mkt,
            None,
            None,
            &mut alice,
            &SettleContingentPerpArgs {
                contingent_market_id: 3,
            },
        )
        .unwrap();
        assert!(!void_a && vlots_a == 10);
        assert_eq!(
            alice.usdc_balance_micro, alice_usdc_pre_void,
            "Void PnL must be exact $0.00!"
        );
        assert_eq!(
            sys_usdc(&alice, &bob, &sol_perp, &fomc_mkt, &cond_yes, &cond_no),
            tot_before
        );

        let bob_usdc_pre_void = bob.usdc_balance_micro;
        let (void_b, vlots_b) = settle_contingent_perp_with_markets(
            &mut cond_no,
            &fomc_mkt,
            None,
            None,
            &mut bob,
            &SettleContingentPerpArgs {
                contingent_market_id: 3,
            },
        )
        .unwrap();
        assert!(!void_b && vlots_b == -10);
        assert_eq!(
            bob.usdc_balance_micro, bob_usdc_pre_void,
            "Void PnL must be exact $0.00!"
        );
        assert_eq!(cond_no.contingent_void_quote_micro(), 0);
        assert_eq!(cond_no.contingent_void_base_lots(), 0);
        assert_eq!(
            sys_usdc(&alice, &bob, &sol_perp, &fomc_mkt, &cond_yes, &cond_no),
            tot_before
        );

        // KILL-SHOT #4: Permissionless `0x24 LiquidateCollarStop` with exact 0 drift!
        let mut range_mkt = MarketState::zeroed();
        let mut range_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut range_mkt,
            &mut range_slab,
            [32u8; 32],
            [33u8; 32],
            [34u8; 32],
            [0u8; 32],
            1_700_000_000,
            &mk_args(
                4,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                1_700_086_400,
                185_000_000,
                10_000,
            ),
        )
        .unwrap();
        let mut tail_vault = LiquidityVault::zeroed();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 255,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 50_000_000_000,
            },
        )
        .unwrap();
        let mut carol = MarginAccount::zeroed();
        carol.owner = [103u8; 32];
        carol.set_margin_key_prefix(0xCCC3);
        carol.usdc_balance_micro = 5_000_000_000;
        let mut keeper = MarginAccount::zeroed();
        keeper.owner = [104u8; 32];
        keeper.set_margin_key_prefix(0xDDD4);
        keeper.usdc_balance_micro = 5_000_000_000;

        let mut no_m: [&mut MarginAccount; 0] = [];
        let _ = open_tranched_collar_with_markets(
            &global,
            1_700_000_040,
            &mut range_mkt,
            &mut range_slab,
            &mut carol,
            &mut tail_vault,
            &mut no_m,
            &[],
            &TranchedCollarArgs {
                lots: 50,
                floor_bps: 3_500,
                limit_price_bps: 7_500,
            },
        )
        .unwrap();

        assert_eq!(
            liquidate_collar_stop_with_markets(
                1_700_000_045,
                &global,
                &mut range_mkt,
                &mut carol,
                &mut keeper,
                &mut tail_vault,
                &[],
                &LiquidateCollarStopArgs {
                    outcome_slot_idx: 0,
                    _pad: 0,
                    max_lots: 50,
                },
            ),
            Err(MeridianError::AccountHealthy)
        );

        range_mkt.mark_price_q64 = AlignedI128::from_i128((3_600i128 << 64) / 10_000);
        // `[G3-P1-10]`: Single-slot mark drop WITHOUT VWAP confirmation is rejected as flash-swap!
        assert_eq!(
            liquidate_collar_stop_with_markets(
                1_700_000_050,
                &global,
                &mut range_mkt,
                &mut carol,
                &mut keeper,
                &mut tail_vault,
                &[],
                &LiquidateCollarStopArgs {
                    outcome_slot_idx: 0,
                    _pad: 0,
                    max_lots: 50,
                },
            ),
            Err(MeridianError::AccountHealthy)
        );
        // Sustained crash (BOTH mark AND 300s VWAP <= 3_700 bps) triggers 0x24 cleanly!
        // `[G3-P2-2]`: Explicit wrong `outcome_slot_idx: 0` (spot slot) is strictly rejected (no silent fallback!);
        // passing exact collar slot `1` (or `0xFF` auto-scan) unwinds cleanly!
        range_mkt.vwap_price_300s_bps = 3_600;
        assert_eq!(
            liquidate_collar_stop_with_markets(
                1_700_000_050,
                &global,
                &mut range_mkt,
                &mut carol,
                &mut keeper,
                &mut tail_vault,
                &[],
                &LiquidateCollarStopArgs {
                    outcome_slot_idx: 0,
                    _pad: 0,
                    max_lots: 50,
                },
            ),
            Err(MeridianError::AccountHealthy)
        );
        let c_tot_before = (carol.usdc_balance_micro as i128)
            + (keeper.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (range_mkt.net_vault_usdc_micro() as i128);
        let (closed_c, k_fee, t_ref) = liquidate_collar_stop_with_markets(
            1_700_000_050,
            &global,
            &mut range_mkt,
            &mut carol,
            &mut keeper,
            &mut tail_vault,
            &[],
            &LiquidateCollarStopArgs {
                outcome_slot_idx: 1,
                _pad: 0,
                max_lots: 0, // `[G3-P1-1]`: max_lots == 0 unwinds full breached collar slot!
            },
        )
        .unwrap();
        assert_eq!(closed_c, 50);
        assert!(k_fee > 0 && t_ref > 0);
        let c_tot_after = (carol.usdc_balance_micro as i128)
            + (keeper.usdc_balance_micro as i128)
            + (tail_vault.total_equity_micro_usdc as i128)
            + (range_mkt.net_vault_usdc_micro() as i128);
        assert_eq!(
            c_tot_before, c_tot_after,
            "Exact 0 drift on 0x24 LiquidateCollarStop!"
        );
    }

    #[test]
    fn test_gate3_5_all_6_p0_and_10_p1_adversarial_seals() {
        let now_ts = 1_700_000_000i64;
        let expiry_ts = now_ts + 86_400;
        let mut global = GlobalConfig::zeroed();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [7u8; 32],
                pyth_lazer_storage: [6u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_200_000_000],
                group_maint_radius_bps: [1_000, 800, 1_000],
                group_init_radius_bps: [1_500, 1_200, 1_500],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 3,
                bump: 255,
                _pad: [0u8; 6],
            },
        )
        .unwrap();
        global.add_protocol_usdc_float_micro(500_000_000_000); // $500k protocol float backing

        let mk_args = |id: u16,
                       kind: u8,
                       grp: u8,
                       res: u8,
                       exp: i64,
                       strike: u64,
                       amm_l: u64,
                       taker_fee: u16,
                       maker_reb: i16|
         -> InitMarketArgs {
            InitMarketArgs {
                market_id: id,
                instrument_kind: kind,
                risk_group_id: grp,
                resolution_kind: res,
                comparison_op: 0,
                bump: 254,
                vault_bump: 253,
                slab_bump: 252,
                _pad0: if kind == INSTRUMENT_LINEAR_PERP {
                    [0x10, 0x27, 0x00] // $0.01 tick
                } else {
                    [0; 3]
                },
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: taker_fee,
                base_maker_rebate_bps: maker_reb,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: if kind == INSTRUMENT_LINEAR_PERP {
                    200
                } else {
                    5_000
                },
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: exp,
                parametric_strike_micro_usdc: strike,
                amm_initial_l_lots: amm_l,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            }
        };

        // =========================================================================
        // 1. [G3-P0-1] & [G3-P0-2] & [G3-P0-6] & [G3-P1-6] & [G3-P1-9] & [G3-P2-1]
        //    Event-Contingent Perp Void-Conservation, Post-Resolution Guard & Activation Funding
        // =========================================================================
        // [G3-P1-6]: event_market_id == 0 MUST be rejected on Contingent Perp init!
        let mut bad_cond = MarketState::zeroed();
        let mut bad_slab = OrderbookSlab::zeroed();
        assert_eq!(
            init_market_and_slab_with_contingent(
                &mut global,
                &mut bad_cond,
                &mut bad_slab,
                [10u8; 32],
                [11u8; 32],
                [12u8; 32],
                [0u8; 32],
                now_ts,
                &mk_args(
                    90,
                    INSTRUMENT_LINEAR_PERP,
                    0,
                    RESOLUTION_PARAMETRIC_PYTH,
                    0,
                    0,
                    0,
                    10,
                    -2
                ),
                Some(ContingentPerpInitExt {
                    event_market_id: 0,
                    trigger_outcome: CONTINGENT_TRIGGER_YES,
                    target_perp_market_id: 0,
                }),
            ),
            Err(MeridianError::InvalidLeverageParameters),
            "[G3-P1-6] Contingent Perp with event_market_id == 0 must reject!"
        );

        let mut target_perp = MarketState::zeroed();
        let mut target_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut target_perp,
            &mut target_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                10,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PERPETUAL,
                0,
                0,
                0,
                10,
                -2,
            ),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut target_perp,
            Some(&mut target_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        let mut event_mkt = MarketState::zeroed();
        let mut event_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut event_mkt,
            &mut event_slab,
            [23u8; 32],
            [24u8; 32],
            [25u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                11,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                250_000_000,
                20_000,
                10,
                -2,
            ),
        )
        .unwrap();

        let mut cond_mkt = MarketState::zeroed();
        let mut cond_slab = OrderbookSlab::zeroed();
        init_market_and_slab_with_contingent(
            &mut global,
            &mut cond_mkt,
            &mut cond_slab,
            [26u8; 32],
            [27u8; 32],
            [28u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                12,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                0,
                0,
                0,
                0,
                0,
            ),
            Some(ContingentPerpInitExt {
                event_market_id: 11,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
                target_perp_market_id: 10,
            }),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut cond_mkt,
            Some(&mut cond_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        let mut alice = MarginAccount::zeroed();
        alice.owner = [1u8; 32];
        alice.set_margin_key_prefix(0x1111);
        alice.usdc_balance_micro = 50_000_000_000;
        let mut bob = MarginAccount::zeroed();
        bob.owner = [2u8; 32];
        bob.set_margin_key_prefix(0x2222);
        bob.usdc_balance_micro = 50_000_000_000;
        let init_sum_usdc = alice.usdc_balance_micro + bob.usdc_balance_micro;

        // Open +10 lots @ $200 then close @ $220 BEFORE event resolves -> $200 profit MUST stay
        // escrowed inside `quote_entry_micro_usdc` (`is_active == 1`, `base_lots == 0`), NOT in withdrawable USDC!
        let tick_200 = ((200_000_000i64 / cond_slab.header.tick_size_micro_usdc as i64)
            - cond_slab.header.base_global_tick) as u16;
        let tick_220 = ((220_000_000i64 / cond_slab.header.tick_size_micro_usdc as i64)
            - cond_slab.header.base_global_tick) as u16;
        // [G3-P0-2]: Omitting `event_mkt` from extra_markets MUST reject!
        assert_eq!(
            place_maker_order_with_markets(
                &global,
                now_ts,
                &mut cond_mkt,
                &mut cond_slab,
                &mut bob,
                &[],
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: tick_200,
                    qty_lots: 10,
                    client_id: 1,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::MarketNotActive),
            "[G3-P0-2] Contingent Perp 0x30 omitting event_market MUST reject!"
        );
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut bob,
            &[&event_mkt],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut maker_refs = [&mut bob];
        execute_hybrid_trade_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut alice,
            &mut maker_refs,
            &[&event_mkt],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_220,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        // Close Alice's +10 lots against Bob's bid @ $220!
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut bob,
            &[&event_mkt],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_220,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut maker_refs2 = [&mut bob];
        execute_hybrid_trade_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut alice,
            &mut maker_refs2,
            &[&event_mkt],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_200,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        // [G3-P0-1]: Neither Alice nor Bob received withdrawable USDC before `0x44`!
        assert_eq!(alice.usdc_balance_micro, 50_000_000_000);
        assert_eq!(bob.usdc_balance_micro, 50_000_000_000);
        assert_eq!(alice.perp_positions[0].base_lots, 0);
        assert_eq!(alice.perp_positions[0].quote_entry_micro_usdc, 0);
        assert_eq!(alice.perp_positions[0].realized_pnl_micro, 200_000_000);
        assert!(alice.is_contingent_perp_slot(0));
        assert_eq!(alice.perp_positions[0].is_active, 1);
        assert_eq!(bob.perp_positions[0].base_lots, 0);
        assert_eq!(bob.perp_positions[0].quote_entry_micro_usdc, 0);
        assert_eq!(bob.perp_positions[0].realized_pnl_micro, -200_000_000);
        assert!(bob.is_contingent_perp_slot(0));
        assert_eq!(bob.perp_positions[0].is_active, 1);

        // [G3-P0-2]: Once `now_ts >= event_mkt.expiry_ts_s`, Contingent Perp trading MUST reject!
        assert_eq!(
            place_maker_order_with_markets(
                &global,
                expiry_ts,
                &mut cond_mkt,
                &mut cond_slab,
                &mut bob,
                &[&event_mkt],
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: tick_200,
                    qty_lots: 1,
                    client_id: 3,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::MarketNotActive),
            "[G3-P0-2] Contingent Perp 0x30 at/after event expiry MUST reject!"
        );

        // VOID resolution (`event_mkt` resolves NO = 0 bps): both escrowed contingent PnLs void to $0 with 0 drift!
        let mut void_cond = cond_mkt;
        let mut void_event = event_mkt;
        void_event.market_status = MARKET_STATUS_RESOLVED;
        void_event.resolved_outcome_bps = 0;
        let mut void_alice = alice;
        let mut void_bob = bob;
        let mut void_target = target_perp;
        let (act_a, _) = settle_contingent_perp_with_markets(
            &mut void_cond,
            &void_event,
            Some(&mut void_target),
            None,
            &mut void_alice,
            &SettleContingentPerpArgs {
                contingent_market_id: 12,
            },
        )
        .unwrap();
        let (act_b, _) = settle_contingent_perp_with_markets(
            &mut void_cond,
            &void_event,
            Some(&mut void_target),
            None,
            &mut void_bob,
            &SettleContingentPerpArgs {
                contingent_market_id: 12,
            },
        )
        .unwrap();
        assert!(!act_a && !act_b);
        assert_eq!(void_alice.usdc_balance_micro, 50_000_000_000);
        assert_eq!(void_bob.usdc_balance_micro, 50_000_000_000);
        assert_eq!(void_alice.active_perp_mask, 0);
        assert_eq!(void_bob.active_perp_mask, 0);
        assert_eq!(
            void_alice.usdc_balance_micro + void_bob.usdc_balance_micro,
            init_sum_usdc,
            "[G3-P0-1] VOID resolution must have EXACT 0 conservation drift!"
        );

        // ACTIVATED resolution (`event_mkt` resolves YES = 10_000 bps) with open legs + asymmetric funding timing ([G3-P0-6]!):
        // Open +5 lots for Alice / -5 lots for Bob @ $200 on top of their escrowed ±$200 PnL!
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut bob,
            &[&event_mkt],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 5,
                client_id: 4,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut maker_refs3 = [&mut bob];
        execute_hybrid_trade_with_markets(
            &global,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut alice,
            &mut maker_refs3,
            &[&event_mkt],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_220,
                max_lots: 5,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        event_mkt.market_status = MARKET_STATUS_RESOLVED;
        event_mkt.resolved_outcome_bps = 10_000;
        // Set initial target_perp cumulative funding = +$1.00/lot (longs pay, shorts receive -> opposite sign!)
        target_perp.cum_funding_long_q64 = AlignedI128::from_i128(1_000_000i128 << 64);
        target_perp.cum_funding_short_q64 = AlignedI128::from_i128(-(1_000_000i128 << 64));
        // Alice settles immediately at activation!
        let (act1, mig1) = settle_contingent_perp_with_markets(
            &mut cond_mkt,
            &event_mkt,
            Some(&mut target_perp),
            Some(&mut cond_slab),
            &mut alice,
            &SettleContingentPerpArgs {
                contingent_market_id: 12,
            },
        )
        .unwrap();
        assert!(act1 && mig1 == 5);
        // Advance target_perp cumulative funding by +$3.00/lot BEFORE Bob settles!
        target_perp.cum_funding_long_q64 = AlignedI128::from_i128(4_000_000i128 << 64);
        target_perp.cum_funding_short_q64 = AlignedI128::from_i128(-(4_000_000i128 << 64));
        // Bob settles late and MUST receive exact +$15 funding; Alice pays $15 funding lazily!
        let (act2, mig2) = settle_contingent_perp_with_markets(
            &mut cond_mkt,
            &event_mkt,
            Some(&mut target_perp),
            None,
            &mut bob,
            &SettleContingentPerpArgs {
                contingent_market_id: 12,
            },
        )
        .unwrap();
        assert!(act2 && mig2 == -5);
        hybrid_router::settle_perp_funding_lazy(&mut target_perp, &mut alice, 0);
        assert_eq!(
            target_perp.net_funding_escrow_micro(),
            0,
            "[G3-P0-6] Asymmetric 0x44 activation timing MUST conserve funding to exact 0!"
        );
        assert_eq!(
            alice.usdc_balance_micro + bob.usdc_balance_micro,
            init_sum_usdc
        );
        assert_eq!(
            alice.perp_positions[0].quote_entry_micro_usdc
                + bob.perp_positions[0].quote_entry_micro_usdc,
            0
        );

        // =========================================================================
        // 2. [G3-P0-3] Endogenous pm-AMM -> SPAN IV Bridge Anti-Griefing
        // =========================================================================
        // Shallow market (L_eff < 1_000) & macro group (255) & expired/sub-hour (< 3600s) MUST be ineligible!
        let mut shallow_bin = event_mkt;
        shallow_bin.market_status = MARKET_STATUS_ACTIVE;
        shallow_bin.amm_l_eff_q64 = AlignedI128::from_i128(500i128 << 64);
        assert!(!oracle::is_market_iv_eligible(
            &global,
            &shallow_bin,
            now_ts
        ));
        let mut macro_bin = event_mkt;
        macro_bin.market_status = MARKET_STATUS_ACTIVE;
        macro_bin.risk_group_id = 255;
        assert!(!oracle::is_market_iv_eligible(&global, &macro_bin, now_ts));
        let mut expiring_bin = event_mkt;
        expiring_bin.market_status = MARKET_STATUS_ACTIVE;
        expiring_bin.expiry_ts_s = now_ts + 1_200; // < 3_600s
        assert!(!oracle::is_market_iv_eligible(
            &global,
            &expiring_bin,
            now_ts
        ));
        // Step-capped EMA smoothing: 0 never erases stored IV, and single swap step-capped at +400 bps!
        global.set_group_implied_vol_bps(0, 6_000);
        let unchanged = oracle::smooth_group_implied_vol_bps(
            global.group_implied_vol_bps(0),
            0,
            oracle::MAX_IV_SWAP_STEP_BPS,
        );
        assert_eq!(
            unchanged, 6_000,
            "[G3-P0-3] 0 bps must NEVER erase stored IV!"
        );
        let capped = oracle::smooth_group_implied_vol_bps(
            global.group_implied_vol_bps(0),
            15_000,
            oracle::MAX_IV_SWAP_STEP_BPS,
        );
        assert_eq!(
            capped, 6_400,
            "[G3-P0-3] Single update must be step-capped at +400 bps!"
        );

        // =========================================================================
        // 3. [G3-P0-4] & [G3-P1-5] 100% JitoSOL Borrow Cap & Healthy Bid Protection
        // =========================================================================
        let mut tiny_float_global = global;
        tiny_float_global.set_protocol_usdc_float_cents(100); // $1.00 float -> $0.80 max borrow!
        tiny_float_global.set_total_borrowed_usdc_cents(0);
        let mut jito_trader = MarginAccount::zeroed();
        jito_trader.owner = [9u8; 32];
        jito_trader.set_margin_key_prefix(0x9999);
        jito_trader.jitosol_lamports = 100_000_000_000; // 100 JitoSOL (~$22,000)
                                                        // Trying to borrow ~$5 via pm-AMM buy MUST revert with InsufficientVaultLiquidity!
        let mut active_bin = MarketState::zeroed();
        let mut active_bin_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut active_bin,
            &mut active_bin_slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                14,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                250_000_000,
                20_000,
                10,
                -2,
            ),
        )
        .unwrap();
        let mut no_makers: [&mut MarginAccount; 0] = [];
        assert_eq!(
            execute_hybrid_trade_with_markets(
                &tiny_float_global,
                now_ts,
                &mut active_bin,
                &mut active_bin_slab,
                &mut jito_trader,
                &mut no_makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 9_500,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            ),
            Err(MeridianError::InsufficientVaultLiquidity),
            "[G3-P0-4] Borrow exceeding 80% of protocol USDC float MUST revert!"
        );
        // [G3-P1-5]: Healthy 100% JitoSOL resting Binary bid (`usdc = -30_000_000, locked = +30_000_000`) MUST NOT be seized by 0x20!
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut active_bin,
            &mut active_bin_slab,
            &mut jito_trader,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 3_000,
                qty_lots: 100,
                client_id: 77,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        assert!(jito_trader.usdc_balance_micro < 0 && jito_trader.locked_order_usdc_micro > 0);
        assert_eq!(jito_trader.realized_borrowed_usdc_micro(), 0);
        let mut liq_keeper = MarginAccount::zeroed();
        liq_keeper.owner = [8u8; 32];
        liq_keeper.usdc_balance_micro = 10_000_000_000;
        let mut mlp_v = LiquidityVault::zeroed();
        mlp_v.total_equity_micro_usdc = 500_000_000_000;
        assert_eq!(
            liquidate_partial_span_with_markets(
                now_ts,
                &global,
                &mut active_bin,
                &mut jito_trader,
                &mut liq_keeper,
                &mut mlp_v,
                None,
                &[],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 100,
                },
            ),
            Err(MeridianError::AccountHealthy),
            "[G3-P1-5] Healthy 100% JitoSOL resting Binary bid MUST NOT be seized by 0x20!"
        );

        // =========================================================================
        // 4. [G3-P1-3] & [G3-P1-4] Binary OraclePegged Escrow-Cap Unshadowing & O(1) Totals
        // =========================================================================
        let mut peg_mkt = MarketState::zeroed();
        let mut peg_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut peg_mkt,
            &mut peg_slab,
            [33u8; 32],
            [34u8; 32],
            [35u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                15,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                250_000_000,
                10_000,
                10,
                -2,
            ),
        )
        .unwrap();
        let mut m1 = MarginAccount::zeroed();
        m1.owner = [0x11u8; 32];
        m1.set_margin_key_prefix(0xA111);
        m1.usdc_balance_micro = 10_000_000_000;
        let mut m2 = MarginAccount::zeroed();
        m2.owner = [0x22u8; 32];
        m2.set_margin_key_prefix(0xB222);
        m2.usdc_balance_micro = 10_000_000_000;
        // m1 posts OraclePegged Bid at mark=5000 with +100 bps -> eff=5100, capped at 5100;
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut peg_mkt,
            &mut peg_slab,
            &mut m1,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 0,
                qty_lots: 10,
                client_id: 101,
                flags: ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 100,
            },
        )
        .unwrap();
        // Shift mark to 7000 bps and have m2 post OraclePegged Bid with +50 bps (cap = 7050!)
        peg_mkt.mark_price_q64 = AlignedI128::from_i128((7_000i128 << 64) / 10_000);
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut peg_mkt,
            &mut peg_slab,
            &mut m2,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 0,
                qty_lots: 15,
                client_id: 102,
                flags: ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 50,
            },
        )
        .unwrap();
        assert_eq!(
            peg_slab.header.oracle_peg_bid_lots(),
            25,
            "[G3-P1-4] O(1) pegged bid lots!"
        );
        // [G3-P1-3]: m1's head node is escrow-capped at 5200, while m2's node behind it is 7050!
        let best_peg = slab::best_pegged_quote(&peg_mkt, &peg_slab, true).unwrap();
        assert_eq!(
            best_peg.0, 7_049,
            "[G3-P1-3] best_pegged_quote must scan past escrow-capped head!"
        );
        assert_eq!(
            best_peg.1, 1,
            "[G3-P1-3] best_pegged_quote must return unshadowed slot 1!"
        );
        assert_eq!(
            place_maker_order_with_markets(
                &global,
                now_ts,
                &mut peg_mkt,
                &mut peg_slab,
                &mut m1,
                &[],
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 6_500,
                    qty_lots: 1,
                    client_id: 103,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            ),
            Err(MeridianError::PostOnlyWouldCross),
            "[G3-P1-3] PostOnly Ask @ 6500 crossing unshadowed 7050 pegged bid MUST reject!"
        );

        // =========================================================================
        // 5. [G3-P1-8] DFBA Self-Wash Exclusion & max_lots == 0 Rejection
        // =========================================================================
        let mut dfba_mkt = MarketState::zeroed();
        let mut dfba_slab = OrderbookSlab::zeroed();
        init_market_and_slab(
            &mut global,
            &mut dfba_mkt,
            &mut dfba_slab,
            [36u8; 32],
            [37u8; 32],
            [38u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                16,
                INSTRUMENT_LINEAR_PERP,
                0,
                RESOLUTION_PERPETUAL,
                0,
                0,
                0,
                10,
                -2,
            ),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut dfba_mkt,
            Some(&mut dfba_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();
        let mut wash_u = MarginAccount::zeroed();
        wash_u.owner = [0x33u8; 32];
        wash_u.set_margin_key_prefix(0x3333);
        wash_u.usdc_balance_micro = 50_000_000_000;
        let mut honest_u = MarginAccount::zeroed();
        honest_u.owner = [0x44u8; 32];
        honest_u.set_margin_key_prefix(0x4444);
        honest_u.usdc_balance_micro = 50_000_000_000;

        let encode_hybrid = |a: &HybridTradeArgs| -> [u8; 13] {
            let mut b = [0u8; 13];
            b[0] = a.side;
            b[1] = a.is_no;
            let lp = a.limit_price_bps;
            let ml = a.max_lots;
            b[2..4].copy_from_slice(&lp.to_le_bytes());
            b[4..12].copy_from_slice(&ml.to_le_bytes());
            b[12] = a.tif;
            b
        };
        let rel_hi = (20_050 - dfba_slab.header.base_global_tick) as u16;
        let rel_lo = (19_950 - dfba_slab.header.base_global_tick) as u16;

        // max_lots == 0 MUST reject!
        let mut zero_lot_payload = [0u8; 3 + 13];
        zero_lot_payload[2] = 1;
        zero_lot_payload[3..16].copy_from_slice(&encode_hybrid(&HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: rel_hi,
            max_lots: 0,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        }));
        assert_eq!(
            batch_update_market_with_markets_and_auth(
                &global,
                now_ts,
                &mut dfba_mkt,
                &mut dfba_slab,
                &mut wash_u,
                &mut [],
                &[],
                &zero_lot_payload,
                1,
            ),
            Err(MeridianError::InvalidLeverageParameters),
            "[G3-P1-8] DFBA max_lots == 0 MUST reject!"
        );
        // Same trader wash_u submitting BOTH Buy 100 @ 20_050 AND Sell 100 @ 19_950 must clear 0 lots!
        let mut wash_payload = [0u8; 3 + 26];
        wash_payload[2] = 2;
        wash_payload[3..16].copy_from_slice(&encode_hybrid(&HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: rel_hi,
            max_lots: 100,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        }));
        wash_payload[16..29].copy_from_slice(&encode_hybrid(&HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: rel_lo,
            max_lots: 100,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        }));
        let mut dfba_extras = [&mut honest_u];
        let wash_res = batch_update_market_with_markets_and_auth(
            &global,
            now_ts,
            &mut dfba_mkt,
            &mut dfba_slab,
            &mut wash_u,
            &mut dfba_extras,
            &[],
            &wash_payload,
            0b11,
        )
        .unwrap();
        assert_eq!(
            wash_res.total_filled_lots, 0,
            "[G3-P1-8] Same-trader self-wash crossing in DFBA MUST clear 0 lots!"
        );
    }

    #[test]
    fn test_gate3_5_round2_adversarial_seals() {
        let now_ts = 1_700_000_000i64;
        let expiry_ts = now_ts + 86_400;

        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_500_000_000],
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
        global.set_protocol_usdc_float_cents(10_000_000); // $100,000 float

        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        init_or_fund_liquidity_vault(
            &global,
            &mut mlp_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_BACKSTOP_MLP,
                bump: 253,
                market_id: 0,
                max_single_market_cap_bps: 200,
                max_group_cap_bps: 600,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 100_000_000_000,
            },
        )
        .unwrap();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 50_000_000_000,
            },
        )
        .unwrap();

        let mk_args =
            |id: u16, kind: u8, rg: u8, rk: u8, exp: i64, strike: u64, amm_l: u64| InitMarketArgs {
                market_id: id,
                instrument_kind: kind,
                risk_group_id: rg,
                resolution_kind: rk,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: if kind == INSTRUMENT_BINARY_OUTCOME {
                    5_000
                } else {
                    200
                },
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: exp,
                parametric_strike_micro_usdc: strike,
                amm_initial_l_lots: amm_l,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            };

        // =========================================================================
        // TRACE 1: `[G3-P1-10]` Single-Slot Huge pm-AMM Flash-Swap MUST NOT Snipe
        //          a Healthy Tranched Collar via EITHER `0x24` OR `0x20` Step 1b!
        // =========================================================================
        let mut col_mkt = alloc_zeroed_pod::<MarketState>();
        let mut col_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut col_mkt,
            &mut col_slab,
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                30,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                10_000,
            ),
        )
        .unwrap();

        let mut victim = alloc_zeroed_pod::<MarginAccount>();
        victim.owner = [0xA1; 32];
        victim.set_margin_key_prefix(0xA1A1);
        victim.usdc_balance_micro = 5_000_000_000;
        let mut attacker = alloc_zeroed_pod::<MarginAccount>();
        attacker.owner = [0xA2; 32];
        attacker.set_margin_key_prefix(0xA2A2);
        attacker.usdc_balance_micro = 50_000_000_000;

        let mut no_makers: [&mut MarginAccount; 0] = [];
        open_tranched_collar_with_markets(
            &global,
            now_ts,
            &mut col_mkt,
            &mut col_slab,
            &mut victim,
            &mut tail_vault,
            &mut no_makers,
            &[],
            &TranchedCollarArgs {
                lots: 100,
                limit_price_bps: 5_500,
                floor_bps: 3_500, // stop_thresh = 3_700 bps
            },
        )
        .unwrap();
        let collar_slot = victim
            .outcome_positions
            .iter()
            .position(|o| o.is_active != 0 && o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR)
            .unwrap();

        // Attacker executes a massive single-slot pm-AMM Buy-NO flash-swap (and repeated same-slot swaps!)
        // to crash mark_prob_bps well below 3_700 bps in ONE slot (`now_ts + 1`)!
        let attack_ts = now_ts + 1;
        for _ in 0..4 {
            let _ = execute_hybrid_trade_with_markets(
                &global,
                attack_ts,
                &mut col_mkt,
                &mut col_slab,
                &mut attacker,
                &mut no_makers,
                &[],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 1,
                    limit_price_bps: 9_500,
                    max_lots: 3_000,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        let crashed_mark_bps = ((col_mkt.mark_price_q64.to_i128() * 10_000) >> 64) as u16;
        assert!(
            crashed_mark_bps <= 3_700,
            "Flash-swap should have crashed live mark <= 3700 bps, got {crashed_mark_bps}"
        );
        assert!(
            !col_mkt.collar_flash_window_confirmed(attack_ts, 3_700)
                && !col_mkt.collar_flash_window_confirmed(attack_ts + 1, 3_700),
            "[G3-P1-10] 2-second pm-AMM flash-crash window must block collar stop snipes!"
        );
        // BOTH `0x24` AND `0x20` Step 1b MUST REJECT at `attack_ts` AND `attack_ts + 1`!
        for check_ts in [attack_ts, attack_ts + 1] {
            assert_eq!(
                liquidate_collar_stop_with_markets(
                    check_ts,
                    &global,
                    &mut col_mkt,
                    &mut victim,
                    &mut attacker,
                    &mut tail_vault,
                    &[],
                    &LiquidateCollarStopArgs {
                        outcome_slot_idx: collar_slot as u8,
                        _pad: 0,
                        max_lots: 0,
                    },
                ),
                Err(MeridianError::AccountHealthy),
                "[G3-P1-10] 0x24 MUST resist single-slot & <2s pm-AMM flash-swap snipe!"
            );
            assert_eq!(
                liquidate_partial_span_with_markets(
                    check_ts,
                    &global,
                    &mut col_mkt,
                    &mut victim,
                    &mut attacker,
                    &mut mlp_vault,
                    Some(&mut tail_vault),
                    &[],
                    &LiquidateArgs {
                        target_group: 0,
                        max_lots: 100,
                    },
                ),
                Err(MeridianError::AccountHealthy),
                "[G3-P1-10] 0x20 Step 1b MUST ALSO resist single-slot & <2s pm-AMM flash-swap snipe!"
            );
        }
        assert!(
            col_mkt.collar_flash_window_confirmed(attack_ts + 2, 3_700),
            "[G3-P1-10] Sustained crash >= 2s past flash-swap window must unlock legitimate collar stop!"
        );

        // =========================================================================
        // TRACE 2 & 3: `[G3-P0-4]` Contingent Perp `b==0 && q<0` Bank-Run Guard
        //              + `[G3-P0-1]` Underwater Unresolved Contingent Perp `0x20` ($0 coll)
        // =========================================================================
        let mut target_perp = alloc_zeroed_pod::<MarketState>();
        let mut target_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut target_perp,
            &mut target_slab,
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(31, INSTRUMENT_LINEAR_PERP, 0, RESOLUTION_PERPETUAL, 0, 0, 0),
        )
        .unwrap();
        let mut ev_mkt = alloc_zeroed_pod::<MarketState>();
        let mut ev_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut ev_mkt,
            &mut ev_slab,
            [24u8; 32],
            [25u8; 32],
            [26u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                32,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                10_000,
            ),
        )
        .unwrap();
        let mut cond_mkt = alloc_zeroed_pod::<MarketState>();
        let mut cond_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_contingent(
            &mut global,
            &mut cond_mkt,
            &mut cond_slab,
            [27u8; 32],
            [28u8; 32],
            [29u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(33, INSTRUMENT_LINEAR_PERP, 0, RESOLUTION_PERPETUAL, 0, 0, 0),
            Some(ContingentPerpInitExt {
                event_market_id: 32,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
                target_perp_market_id: 31,
            }),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut cond_mkt,
            Some(&mut cond_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        // Trace 2: Tiny float ($100 -> $80 cap): 100% JitoSOL trader cannot close Contingent Perp
        // at a -$200 loss (`b==0 && q==-200M`) because `realized_borrowed_usdc_micro` counts it!
        let mut tiny_g = *global;
        tiny_g.set_protocol_usdc_float_cents(10_000); // $100 float -> $80 cap
        tiny_g.set_total_borrowed_usdc_cents(0);
        let mut jito_cp = alloc_zeroed_pod::<MarginAccount>();
        jito_cp.owner = [0xB1; 32];
        jito_cp.set_margin_key_prefix(0xB1B1);
        jito_cp.jitosol_lamports = 100_000_000_000; // ~$22k JitoSOL, $0 USDC
        let mut mm_cp = alloc_zeroed_pod::<MarginAccount>();
        mm_cp.owner = [0xB2; 32];
        mm_cp.set_margin_key_prefix(0xB2B2);
        mm_cp.usdc_balance_micro = 50_000_000_000;

        let tick_200 = ((200_000_000i64 / cond_slab.header.tick_size_micro_usdc as i64)
            - cond_slab.header.base_global_tick) as u16;
        let tick_180 = ((180_000_000i64 / cond_slab.header.tick_size_micro_usdc as i64)
            - cond_slab.header.base_global_tick) as u16;
        // Open +10 lots @ $200
        place_maker_order_with_markets(
            &tiny_g,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut mm_cp,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *mm_cp];
            execute_hybrid_trade_with_markets(
                &tiny_g,
                now_ts,
                &mut cond_mkt,
                &mut cond_slab,
                &mut jito_cp,
                &mut mrefs,
                &[&*ev_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_200,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        // Now try to close @ $180 (-$200 escrowed realized loss > $80 cap!) -> MUST REJECT!
        place_maker_order_with_markets(
            &tiny_g,
            now_ts,
            &mut cond_mkt,
            &mut cond_slab,
            &mut mm_cp,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_180,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *mm_cp];
            assert_eq!(
                execute_hybrid_trade_with_markets(
                    &tiny_g,
                    now_ts,
                    &mut cond_mkt,
                    &mut cond_slab,
                    &mut jito_cp,
                    &mut mrefs,
                    &[&*ev_mkt],
                    &HybridTradeArgs {
                        side: 0,
                        is_no: 0,
                        limit_price_bps: tick_180,
                        max_lots: 10,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                ),
                Err(MeridianError::InsufficientVaultLiquidity),
                "[G3-P0-4] 100% JitoSOL contingent perp realized loss exceeding 80% float MUST reject pre-0x44!"
            );
        }

        // Trace 3: Underwater unresolved Contingent Perp `0x20` liquidation with `$0` collateral!
        // Strip jito_cp's collateral to $0 and drop cond_mkt mark to $150 -> -$500 unrealized loss!
        let mut uw_ee = alloc_zeroed_pod::<MarginAccount>();
        uw_ee.owner = [0xC1; 32];
        uw_ee.set_margin_key_prefix(0xC1C1);
        uw_ee.usdc_balance_micro = 0; // $0 USDC, $0 SOL, $0 JitoSOL!
        let s_ee = uw_ee.find_or_alloc_perp_slot(33, 0).unwrap();
        uw_ee.perp_positions[s_ee].base_lots = 10;
        uw_ee.perp_positions[s_ee].quote_entry_micro_usdc = -2_000_000_000;
        let mut uw_counter = alloc_zeroed_pod::<MarginAccount>();
        uw_counter.owner = [0xC2; 32];
        uw_counter.set_margin_key_prefix(0xC2C2);
        uw_counter.usdc_balance_micro = 50_000_000_000;
        let s_ct = uw_counter.find_or_alloc_perp_slot(33, 0).unwrap();
        uw_counter.perp_positions[s_ct].base_lots = -10;
        uw_counter.perp_positions[s_ct].quote_entry_micro_usdc = 2_000_000_000;
        let mut uw_liq = alloc_zeroed_pod::<MarginAccount>();
        uw_liq.owner = [0xC3; 32];
        uw_liq.set_margin_key_prefix(0xC3C3);
        uw_liq.usdc_balance_micro = 50_000_000_000;

        cond_mkt.mark_price_q64 = AlignedI128::from_i128(150_000_000i128 << 64);
        let mlp_eq_pre = mlp_vault.total_equity_micro_usdc;
        let (_, closed_uw) = liquidate_partial_span_with_markets(
            now_ts + 5,
            &global,
            &mut cond_mkt,
            &mut uw_ee,
            &mut uw_liq,
            &mut mlp_vault,
            None,
            &[&*ev_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
        )
        .unwrap();
        assert_eq!(closed_uw, 10);
        assert_eq!(
            mlp_vault.total_equity_micro_usdc, mlp_eq_pre,
            "[G3-P0-1] Unresolved contingent perp 0x20 MUST NEVER socialize onto BackstopMlpVault!"
        );
        assert_eq!(uw_ee.usdc_balance_micro, 0);
        assert_eq!(uw_ee.perp_positions[s_ee].base_lots, 0);
        assert_eq!(uw_ee.perp_positions[s_ee].quote_entry_micro_usdc, 0);
        assert_eq!(uw_ee.perp_positions[s_ee].realized_pnl_micro, -500_000_000);
        assert!(uw_ee.is_contingent_perp_slot(s_ee));
        assert_eq!(uw_ee.perp_positions[s_ee].is_active, 1);
        let sum_q_uw = uw_ee.perp_positions[s_ee].quote_entry_micro_usdc
            + uw_ee.perp_positions[s_ee].realized_pnl_micro
            + uw_counter.perp_positions[s_ct].quote_entry_micro_usdc
            + uw_liq.perp_positions[0].quote_entry_micro_usdc;
        assert_eq!(sum_q_uw, 0, "[G3-P0-1] sum_i (q_i + escrowed_r_i) == 0 must stay identically conserved across 0x20!");

        // =========================================================================
        // TRACE 4: `[G3-P0-6]` `0x44` Combined Opposite-Sign Migration (Flip) + Elapsed Funding
        // =========================================================================
        let mut c4_cond = *cond_mkt;
        c4_cond.market_status = MARKET_STATUS_ACTIVE;
        c4_cond.open_interest_lots = 5;
        let mut c4_ev = *ev_mkt;
        c4_ev.market_status = MARKET_STATUS_RESOLVED;
        c4_ev.resolved_outcome_bps = 10_000;
        let mut c4_tgt = *target_perp;
        c4_tgt.open_interest_lots = 3;
        c4_tgt.cum_funding_long_q64 = AlignedI128::from_i128(1_000_000i128 << 64);
        c4_tgt.cum_funding_short_q64 = AlignedI128::from_i128(-(1_000_000i128 << 64));

        // Flip-trader holds -3 lots @ $200 on target_perp AND +5 lots @ $190 on cond_mkt!
        let mut flip_tr = alloc_zeroed_pod::<MarginAccount>();
        flip_tr.owner = [0xD1; 32];
        flip_tr.usdc_balance_micro = 20_000_000_000;
        let ft_t = flip_tr.find_or_alloc_perp_slot(31, 0).unwrap();
        flip_tr.perp_positions[ft_t].base_lots = -3;
        flip_tr.perp_positions[ft_t].quote_entry_micro_usdc = 600_000_000;
        flip_tr.perp_positions[ft_t].last_cum_funding_q64 = c4_tgt.cum_funding_short_q64;
        let ft_c = flip_tr.find_or_alloc_perp_slot(33, 0).unwrap();
        flip_tr.perp_positions[ft_c].base_lots = 5;
        flip_tr.perp_positions[ft_c].quote_entry_micro_usdc = -950_000_000;

        // Counterparty holds +3 lots @ $200 on target_perp AND -5 lots @ $190 on cond_mkt!
        let mut flip_cp = alloc_zeroed_pod::<MarginAccount>();
        flip_cp.owner = [0xD2; 32];
        flip_cp.usdc_balance_micro = 20_000_000_000;
        let fc_t = flip_cp.find_or_alloc_perp_slot(31, 0).unwrap();
        flip_cp.perp_positions[fc_t].base_lots = 3;
        flip_cp.perp_positions[fc_t].quote_entry_micro_usdc = -600_000_000;
        flip_cp.perp_positions[fc_t].last_cum_funding_q64 = c4_tgt.cum_funding_long_q64;
        let fc_c = flip_cp.find_or_alloc_perp_slot(33, 0).unwrap();
        flip_cp.perp_positions[fc_c].base_lots = -5;
        flip_cp.perp_positions[fc_c].quote_entry_micro_usdc = 950_000_000;

        let init_pair_usdc = flip_tr.usdc_balance_micro + flip_cp.usdc_balance_micro;
        // First trader activates at t_act (`cum = +-1M`)
        settle_contingent_perp_with_markets(
            &mut c4_cond,
            &c4_ev,
            Some(&mut c4_tgt),
            None,
            &mut flip_tr,
            &SettleContingentPerpArgs {
                contingent_market_id: 33,
            },
        )
        .unwrap();
        assert_eq!(flip_tr.perp_positions[ft_t].base_lots, 2); // Flipped -3 + 5 = +2!
        assert_eq!(flip_tr.perp_positions[ft_t].realized_pnl_micro, 30_000_000); // 3 * ($200 - $190) = +$30!
        assert_eq!(
            flip_tr.perp_positions[ft_t].quote_entry_micro_usdc,
            -380_000_000
        ); // 2 * -$190

        // Advance funding by +$2/lot before counterparty settles!
        c4_tgt.cum_funding_long_q64 = AlignedI128::from_i128(3_000_000i128 << 64);
        c4_tgt.cum_funding_short_q64 = AlignedI128::from_i128(-(3_000_000i128 << 64));
        settle_contingent_perp_with_markets(
            &mut c4_cond,
            &c4_ev,
            Some(&mut c4_tgt),
            None,
            &mut flip_cp,
            &SettleContingentPerpArgs {
                contingent_market_id: 33,
            },
        )
        .unwrap();
        hybrid_router::settle_perp_funding_lazy(&mut c4_tgt, &mut flip_tr, ft_t);
        assert_eq!(flip_cp.perp_positions[fc_t].base_lots, -2);
        assert_eq!(flip_cp.perp_positions[fc_t].realized_pnl_micro, -30_000_000);
        assert_eq!(
            c4_tgt.net_funding_escrow_micro(),
            0,
            "[G3-P0-6] Flip + elapsed funding escrow MUST be 0!"
        );
        assert_eq!(
            flip_tr.usdc_balance_micro + flip_cp.usdc_balance_micro,
            init_pair_usdc,
            "[G3-P0-6] Flip + elapsed funding USDC conservation drift MUST be 0!"
        );
        assert_eq!(
            flip_tr.perp_positions[ft_t].quote_entry_micro_usdc
                + flip_cp.perp_positions[fc_t].quote_entry_micro_usdc,
            0
        );

        // =========================================================================
        // TRACE 5: `[G3-P0-3]` Same-Slot (`dt == 0`) 50x `0x02` & `0x40` IV Spam Attack
        //          MUST NOT Grief-Liquidate a Healthy 18x Perp Trader!
        // =========================================================================
        let mut iv_global = *global;
        iv_global.set_group_implied_vol_bps(0, 10_000); // 100% baseline
        let mut iv_mkt = alloc_zeroed_pod::<MarketState>();
        let mut iv_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut iv_global,
            &mut iv_mkt,
            &mut iv_slab,
            [41u8; 32],
            [42u8; 32],
            [43u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                34,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                now_ts + 4_000,
                400_000_000,
                20_000,
            ),
        )
        .unwrap();
        // Push score_z to -0.30 (valid sign with S=$200 < K=$400, huge raw IV = 50_000 bps!)
        iv_mkt.amm_score_z_q64 = AlignedI128::from_i128(-(meridian_math::ONE_Q64 * 3) / 10);
        // Spam 0x02 50 times in the EXACT SAME SECOND (`now_ts + 10`)!
        let spam_ts_us = ((now_ts + 10) as u64) * 1_000_000;
        for _ in 0..50 {
            sync_pyth_lazer_and_jito(
                &mut iv_global,
                &mut iv_mkt,
                Some(&mut iv_slab),
                spam_ts_us,
                200_000_000,
                10,
                11_000,
                50_000_000_000,
            )
            .unwrap();
        }
        assert!(
            iv_global.group_implied_vol_bps(0) <= 10_400,
            "[G3-P0-3] 50x same-slot 0x02 spam must step IV at most once (<= 10_400), got {}",
            iv_global.group_implied_vol_bps(0)
        );
        // Healthy 18x Perp trader (notional $20,000, equity $1,100 = 5.5% > 5.0% base maint) MUST stay healthy!
        let mut perp_18x = alloc_zeroed_pod::<MarginAccount>();
        perp_18x.usdc_balance_micro = 1_100_000_000;
        let ps18 = perp_18x.find_or_alloc_perp_slot(31, 0).unwrap();
        perp_18x.perp_positions[ps18].base_lots = 100;
        perp_18x.perp_positions[ps18].quote_entry_micro_usdc = -20_000_000_000;
        let (h_18x, _, _, _) = evaluate_margin_account_span_health_with_markets(
            &iv_global,
            &perp_18x,
            &[&*target_perp, &*iv_mkt],
            now_ts + 10,
            true,
        );
        assert!(
            h_18x >= 10_000,
            "[G3-P0-3] Healthy 18x Perp trader MUST NOT be grief-liquidated by same-slot IV spam! h={h_18x}"
        );

        // =========================================================================
        // TRACE 6: `[G3-P0-5]` Exact Canonical Expiry Flash-Crash (`>25%` in 1s)
        //          `0x02` MUST Freeze Unclamped Exact Print Identical to `0x03`!
        // =========================================================================
        let mut fc_mkt = alloc_zeroed_pod::<MarketState>();
        let mut fc_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut fc_mkt,
            &mut fc_slab,
            [51u8; 32],
            [52u8; 32],
            [53u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                35,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                140_000_000,
                1_000,
            ),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut fc_mkt,
            Some(&mut fc_slab),
            ((expiry_ts - 1) as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();
        // 40% flash crash ($200 -> $120) at EXACT `expiry_ts * 1_000_000`: MUST NOT twist-clamp to $150!
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut fc_mkt,
            Some(&mut fc_slab),
            (expiry_ts as u64) * 1_000_000,
            120_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();
        assert_eq!(
            fc_mkt.index_price_q64.to_i128() >> 64,
            120_000_000,
            "[G3-P0-5] Exact canonical expiry print in 0x02 must NOT twist-clamp differently from 0x03!"
        );
        let out_fc = settle_parametric_market(&mut fc_mkt, expiry_ts).unwrap();
        assert_eq!(
            out_fc, 0,
            "[G3-P0-5] $120 < $140 strike must settle NO (0 bps)!"
        );

        // =========================================================================
        // TRACE 7: `[G3-P0-4]` Multi-Fill `0x40`, Binary DFBA `0x41`, & Sub-Cent Quantization
        // =========================================================================
        let mut mf_mkt = alloc_zeroed_pod::<MarketState>();
        let mut mf_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut mf_mkt,
            &mut mf_slab,
            [61u8; 32],
            [62u8; 32],
            [63u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                36,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                0,
            ),
        )
        .unwrap();
        let mut mf_m1 = alloc_zeroed_pod::<MarginAccount>();
        mf_m1.owner = [0xE1; 32];
        mf_m1.set_margin_key_prefix(0xE1E1);
        mf_m1.usdc_balance_micro = 50_000_000_000;
        let ms1 = mf_m1.find_or_alloc_outcome_slot(&mf_mkt).unwrap();
        mf_m1.outcome_positions[ms1].yes_lots = 1_000;
        // Post 4 separate 50-lot asks @ 5000 bps ($25 each -> $100 total > $80 borrow cap on tiny_g!)
        for cid in 1u64..=4 {
            place_maker_order_with_markets(
                &tiny_g,
                now_ts,
                &mut mf_mkt,
                &mut mf_slab,
                &mut mf_m1,
                &[],
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 50,
                    client_id: cid,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
        }
        let mut mf_taker = alloc_zeroed_pod::<MarginAccount>();
        mf_taker.owner = [0xE2; 32];
        mf_taker.set_margin_key_prefix(0xE2E2);
        mf_taker.jitosol_lamports = 100_000_000_000; // 100% JitoSOL, $0 USDC
        {
            let mut mrefs = [&mut *mf_m1];
            assert_eq!(
                execute_hybrid_trade_with_markets(
                    &tiny_g,
                    now_ts,
                    &mut mf_mkt,
                    &mut mf_slab,
                    &mut mf_taker,
                    &mut mrefs,
                    &[],
                    &HybridTradeArgs {
                        side: 1,
                        is_no: 0,
                        limit_price_bps: 5_000,
                        max_lots: 200, // 4 x $25 = $100 > $80 cap!
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                ),
                Err(MeridianError::InsufficientVaultLiquidity),
                "[G3-P0-4] Multi-fill 0x40 cumulative borrow > 80% float MUST reject!"
            );
        }

        // Binary DFBA `0x41` with two 100% JitoSOL takers borrowing $50 each ($100 > $80 cap) -> rolls back (0 fill)!
        let mut dfba_b = alloc_zeroed_pod::<MarginAccount>();
        dfba_b.owner = [0xE3; 32];
        dfba_b.set_margin_key_prefix(0xE3E3);
        dfba_b.jitosol_lamports = 100_000_000_000;
        let mut dfba_s = alloc_zeroed_pod::<MarginAccount>();
        dfba_s.owner = [0xE4; 32];
        dfba_s.set_margin_key_prefix(0xE4E4);
        dfba_s.jitosol_lamports = 100_000_000_000;
        let encode_h = |a: &HybridTradeArgs| -> [u8; 13] {
            let mut b = [0u8; 13];
            b[0] = a.side;
            b[1] = a.is_no;
            let lp = a.limit_price_bps;
            let ml = a.max_lots;
            b[2..4].copy_from_slice(&lp.to_le_bytes());
            b[4..12].copy_from_slice(&ml.to_le_bytes());
            b[12] = a.tif;
            b
        };
        let mut bdfba_payload = [0u8; 3 + 26];
        bdfba_payload[2] = 2;
        bdfba_payload[3..16].copy_from_slice(&encode_h(&HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 5_000,
            max_lots: 100, // Buy YES $50
            tif: TIF_IMMEDIATE_OR_CANCEL,
        }));
        bdfba_payload[16..29].copy_from_slice(&encode_h(&HybridTradeArgs {
            side: 1,
            is_no: 1,
            limit_price_bps: 5_000,
            max_lots: 100, // Buy NO $50 (Atomic Mint -> $100 combined borrow > $80 cap!)
            tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL,
        }));
        let mut bdfba_empty_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut bdfba_mkt = alloc_zeroed_pod::<MarketState>();
        init_market_and_slab(
            &mut global,
            &mut bdfba_mkt,
            &mut bdfba_empty_slab,
            [64u8; 32],
            [65u8; 32],
            [66u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                37,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                0,
            ),
        )
        .unwrap();
        let mut bdfba_extras = [&mut *dfba_s];
        let bdfba_res = batch_update_market_with_markets_and_auth(
            &tiny_g,
            now_ts,
            &mut bdfba_mkt,
            &mut bdfba_empty_slab,
            &mut dfba_b,
            &mut bdfba_extras,
            &[],
            &bdfba_payload,
            0b11,
        )
        .unwrap();
        assert_eq!(
            bdfba_res.total_filled_lots, 0,
            "[G3-P0-4] Binary DFBA exceeding 80% float cap MUST roll back cleanly!"
        );

        // Sub-cent ($0.004) borrow ceiling quantization across 10 accounts: tracked >= exact sum ALWAYS!
        let mut quant_g = *global;
        quant_g.set_protocol_usdc_float_cents(100); // $1.00 float -> $0.80 cap (80 cents)
        quant_g.set_total_borrowed_usdc_cents(0);
        let mut exact_micro_sum = 0u64;
        for _ in 0..10 {
            let mut m = MarginAccount::zeroed();
            let pre = m.realized_borrowed_usdc_cents();
            m.usdc_balance_micro = -4_000; // -$0.004
            let post = m.realized_borrowed_usdc_cents();
            assert_eq!(post, 1); // ceil($0.004 / $0.01) = 1 cent
            quant_g
                .reconcile_borrowed_usdc_cents(pre, post, true)
                .unwrap();
            exact_micro_sum += 4_000;
        }
        assert!(
            quant_g.total_borrowed_usdc_micro() >= exact_micro_sum,
            "[G3-P0-4] Ceiling-quantized borrow tracker must NEVER understate true negative USDC sum!"
        );
        assert_eq!(quant_g.total_borrowed_usdc_cents(), 10);
    }

    #[test]
    fn test_gate36_surgical_seal_core_regressions() {
        let now_ts: i64 = 1_770_500_000;
        let expiry_ts: i64 = now_ts + 86_400 * 30;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_500_000_000],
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
        global.set_protocol_usdc_float_cents(10_000); // $100 float -> $80 cap (8_000 cents)
        global.set_total_borrowed_usdc_cents(0);

        let mk_args =
            |id: u16, kind: u8, rg: u8, rk: u8, exp: i64, strike: u64, amm_l: u64| InitMarketArgs {
                market_id: id,
                instrument_kind: kind,
                risk_group_id: rg,
                resolution_kind: rk,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: if kind == INSTRUMENT_BINARY_OUTCOME {
                    5_000
                } else {
                    200
                },
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: exp,
                parametric_strike_micro_usdc: strike,
                amm_initial_l_lots: amm_l,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            };

        // =========================================================================
        // 1. `[G3.5-P1-4]`: `100% JitoSOL` top-of-book Binary cash-bid (`Buy YES` &
        //    `Buy NO` via Synthetic-NO) auto-cancelled cleanly in-place on BOTH
        //    `0x40` AND `0x32` when borrow-cap headroom is `$0`, letting honest
        //    USDC sweeps & Collar opens succeed!
        // =========================================================================
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                51,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                0,
            ),
        )
        .unwrap();

        let mut attacker = alloc_zeroed_pod::<MarginAccount>();
        attacker.owner = [0xA1; 32];
        attacker.set_margin_key_prefix(0xA1A1);
        attacker.jitosol_lamports = 100_000_000_000; // 100% JitoSOL, $0 USDC

        let mut honest_mm = alloc_zeroed_pod::<MarginAccount>();
        honest_mm.owner = [0xA2; 32];
        honest_mm.set_margin_key_prefix(0xA2A2);
        honest_mm.usdc_balance_micro = 50_000_000_000; // $50,000 USDC

        let mut honest_taker = alloc_zeroed_pod::<MarginAccount>();
        honest_taker.owner = [0xA3; 32];
        honest_taker.set_margin_key_prefix(0xA3A3);
        honest_taker.usdc_balance_micro = 50_000_000_000; // $50,000 USDC
        let s_t = honest_taker.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        honest_taker.outcome_positions[s_t].yes_lots = 200;
        bin_mkt.open_interest_lots = 200;
        bin_mkt.vault_minted_pairs_lots = 200;

        // Attacker posts top-of-book Buy YES @ 6000 bps ($0.60, 50 lots = $30) with 100% JitoSOL
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut bin_mkt,
            &mut bin_slab,
            &mut attacker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 6_000,
                qty_lots: 50,
                client_id: 101,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Honest MM posts behind attacker @ 5500 bps (50 lots) with real USDC
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut bin_mkt,
            &mut bin_slab,
            &mut honest_mm,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_500,
                qty_lots: 50,
                client_id: 102,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Saturate global borrow cap to exact 80% ($80.00 / $100.00 -> $0 headroom!)
        let mut full_cap_g = *global;
        full_cap_g.set_total_borrowed_usdc_cents(8_000);
        // Honest taker sells 50 YES down to 5500 bps -> attacker's top-of-book JitoSOL bid
        // MUST auto-cancel in-place and fill against honest_mm @ 5500 bps!
        {
            let mut mrefs = [&mut *attacker, &mut *honest_mm];
            let res = execute_hybrid_trade_with_markets(
                &full_cap_g,
                now_ts,
                &mut bin_mkt,
                &mut bin_slab,
                &mut honest_taker,
                &mut mrefs,
                &[],
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 5_500,
                    max_lots: 50,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                res.total_filled_lots, 50,
                "[G3.5-P1-4] Honest USDC sweep must fill after auto-cancelling attacker!"
            );
            // Filled against honest_mm @ 5500 bps: gross = $27.50 (27_500_000) minus taker+toxic fee (<= $0.20),
            // strictly below attacker's $30.00 (6000 bps) bid!
            assert_eq!(
                res.usdc_delta_taker_micro
                    + (res.protocol_fee_micro_usdc as i64)
                    + (res.maker_rebate_micro_usdc as i64),
                27_500_000,
                "[G3.5-P1-4] Gross fill notional must equal 50 * 5500 bps ($27.50) from honest_mm!"
            );
        }
        assert_eq!(
            attacker.usdc_balance_micro, 0,
            "[G3.5-P1-4] Auto-cancelled attacker must have 0 borrow!"
        );
        assert_eq!(
            attacker.locked_order_usdc_micro, 0,
            "[G3.5-P1-4] Auto-cancelled attacker lock must be released!"
        );

        // Also test Synthetic-NO (`Buy NO`, resting on YES Ask side with `is_syn_no = true`) blocking `0x32` Collar open!
        // Attacker posts top-of-book Buy NO @ 4000 bps (YES Ask @ 6000 bps, $0.40 * 50 = $20 JitoSOL cash-bid!)
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut bin_mkt,
            &mut bin_slab,
            &mut attacker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 4_000,
                qty_lots: 50,
                client_id: 103,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Honest MM posts Buy NO @ 3500 bps (YES Ask @ 6500 bps, 50 lots) with real USDC
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut bin_mkt,
            &mut bin_slab,
            &mut honest_mm,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 3_500,
                qty_lots: 50,
                client_id: 104,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        init_or_fund_liquidity_vault(
            &global,
            &mut tail_vault,
            &InitOrFundVaultArgs {
                vault_kind: VAULT_KIND_JUNIOR_TAIL,
                bump: 252,
                market_id: 0,
                max_single_market_cap_bps: 300,
                max_group_cap_bps: 900,
                max_utilization_bps: 8_000,
                cooldown_seconds: 0,
                deposit_amount_micro_usdc: 50_000_000_000,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *attacker, &mut *honest_mm];
            let tail_debt_c = open_tranched_collar_with_markets(
                &full_cap_g,
                now_ts,
                &mut bin_mkt,
                &mut bin_slab,
                &mut honest_taker,
                &mut tail_vault,
                &mut mrefs,
                &[],
                &TranchedCollarArgs {
                    lots: 50,
                    limit_price_bps: 7_000,
                    floor_bps: 3_000,
                },
            )
            .unwrap();
            assert_eq!(
                tail_debt_c, 15_000_000,
                "[G3.5-P1-4] 0x32 Collar open must auto-cancel top-of-book Buy NO JitoSOL bid and fill all 50 lots ($15 tail debt) against honest MM!"
            );
        }
        assert_eq!(attacker.usdc_balance_micro, 0);
        assert_eq!(attacker.locked_order_usdc_micro, 0);

        // =========================================================================
        // 2. `[G3.5-P1-4]` Direct `0x41` (`batch_update_market_with_markets_and_auth`)
        //    cumulative multi-pair borrow-cap enforcement across DFBA + Phase 3C!
        // =========================================================================
        let mut b41_mkt = alloc_zeroed_pod::<MarketState>();
        let mut b41_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut b41_mkt,
            &mut b41_slab,
            [14u8; 32],
            [15u8; 32],
            [16u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                52,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                0,
            ),
        )
        .unwrap();
        let mut b41_mm = alloc_zeroed_pod::<MarginAccount>();
        b41_mm.owner = [0xB4; 32];
        b41_mm.set_margin_key_prefix(0xB4B4);
        b41_mm.usdc_balance_micro = 50_000_000_000;
        // Resting honest ask @ 5000 bps (200 lots) for Phase 3C
        place_maker_order_with_markets(
            &global,
            now_ts,
            &mut b41_mkt,
            &mut b41_slab,
            &mut b41_mm,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 5_000,
                qty_lots: 200,
                client_id: 201,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut jito_p1 = alloc_zeroed_pod::<MarginAccount>();
        jito_p1.owner = [0xB5; 32];
        jito_p1.set_margin_key_prefix(0xB5B5);
        jito_p1.jitosol_lamports = 100_000_000_000;
        let mut jito_p2 = alloc_zeroed_pod::<MarginAccount>();
        jito_p2.owner = [0xB6; 32];
        jito_p2.set_margin_key_prefix(0xB6B6);
        jito_p2.jitosol_lamports = 100_000_000_000;
        let encode_h = |a: &HybridTradeArgs| -> [u8; 13] {
            let mut b = [0u8; 13];
            b[0] = a.side;
            b[1] = a.is_no;
            let lp = a.limit_price_bps;
            let ml = a.max_lots;
            b[2..4].copy_from_slice(&lp.to_le_bytes());
            b[4..12].copy_from_slice(&ml.to_le_bytes());
            b[12] = a.tif;
            b
        };
        // Two 100% JitoSOL Phase-3C sweeps of $50 each against $80 cap ($100 total > $80 cap!):
        // First fills ($50 <= $80), second MUST reject so cumulative batch borrow stays <= $80!
        let mut p41 = [0u8; 3 + 26];
        p41[2] = 2;
        p41[3..16].copy_from_slice(&encode_h(&HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 5_000,
            max_lots: 100, // $50 borrow
            tif: TIF_IMMEDIATE_OR_CANCEL,
        }));
        p41[16..29].copy_from_slice(&encode_h(&HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 5_000,
            max_lots: 100, // +$50 borrow -> $100 > $80 cap!
            tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL,
        }));
        let mut cap80_g = *global;
        cap80_g.set_protocol_usdc_float_cents(10_000); // $100 float -> $80 cap
        cap80_g.set_total_borrowed_usdc_cents(0);
        {
            let mut extras = [&mut *jito_p2, &mut *b41_mm];
            assert_eq!(
                batch_update_market_with_markets_and_auth(
                    &cap80_g,
                    now_ts,
                    &mut b41_mkt,
                    &mut b41_slab,
                    &mut jito_p1,
                    &mut extras,
                    &[],
                    &p41,
                    0b11,
                ),
                Err(MeridianError::InsufficientVaultLiquidity),
                "[G3.5-P1-4] Direct 0x41 must reject cumulative multi-taker borrows exceeding 80% float cap!"
            );
        }

        // =========================================================================
        // 3. `[G3.5-P1-5]`: `+100 -> +1` Partial-Close Contingent Perp Escrowed Loss
        //    Borrow-Cap Enforcement (`0x40` rejects oversized partial close immediately;
        //    in-cap partial close tracks `realized_pnl_micro` in borrow cap, SPAN, and
        //    `0x44 VOID` / `ACTIVATED` with zero conservation drift & zero float overrun!)
        // =========================================================================
        let mut tgt_perp = alloc_zeroed_pod::<MarketState>();
        let mut tgt_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut tgt_perp,
            &mut tgt_slab,
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(53, INSTRUMENT_LINEAR_PERP, 0, RESOLUTION_PERPETUAL, 0, 0, 0),
        )
        .unwrap();
        let mut ev54 = alloc_zeroed_pod::<MarketState>();
        let mut ev54_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut ev54,
            &mut ev54_slab,
            [24u8; 32],
            [25u8; 32],
            [26u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(
                54,
                INSTRUMENT_BINARY_OUTCOME,
                0,
                RESOLUTION_PARAMETRIC_PYTH,
                expiry_ts,
                220_000_000,
                0,
            ),
        )
        .unwrap();
        let mut cp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut cp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_contingent(
            &mut global,
            &mut cp_mkt,
            &mut cp_slab,
            [27u8; 32],
            [28u8; 32],
            [29u8; 32],
            [0u8; 32],
            now_ts,
            &mk_args(55, INSTRUMENT_LINEAR_PERP, 0, RESOLUTION_PERPETUAL, 0, 0, 0),
            Some(ContingentPerpInitExt {
                event_market_id: 54,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
                target_perp_market_id: 53,
            }),
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut cp_mkt,
            Some(&mut cp_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut tgt_perp,
            Some(&mut tgt_slab),
            (now_ts as u64) * 1_000_000,
            200_000_000,
            10,
            11_000,
            50_000_000_000,
        )
        .unwrap();

        let tick_200 = ((200_000_000i64 / cp_slab.header.tick_size_micro_usdc as i64)
            - cp_slab.header.base_global_tick) as u16;
        let tick_180 = ((180_000_000i64 / cp_slab.header.tick_size_micro_usdc as i64)
            - cp_slab.header.base_global_tick) as u16;
        let tick_199 = ((199_000_000i64 / cp_slab.header.tick_size_micro_usdc as i64)
            - cp_slab.header.base_global_tick) as u16; // -$1.00/lot -> 99 lots = -$99.00 loss
        let mut cap160_g = *global;
        cap160_g.set_protocol_usdc_float_cents(20_000); // $200 float -> $160 cap
        cap160_g.set_total_borrowed_usdc_cents(0);

        let mut cp_jito = alloc_zeroed_pod::<MarginAccount>();
        cp_jito.owner = [0xC5; 32];
        cp_jito.set_margin_key_prefix(0xC5C5);
        cp_jito.jitosol_lamports = 200_000_000_000; // ~$44k JitoSOL, $0 USDC
        let mut cp_mm = alloc_zeroed_pod::<MarginAccount>();
        cp_mm.owner = [0xC6; 32];
        cp_mm.set_margin_key_prefix(0xC6C6);
        cp_mm.usdc_balance_micro = 100_000_000_000;

        // Open +100 lots @ $200
        place_maker_order_with_markets(
            &cap80_g,
            now_ts,
            &mut cp_mkt,
            &mut cp_slab,
            &mut cp_mm,
            &[&*ev54],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 100,
                client_id: 301,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *cp_mm];
            execute_hybrid_trade_with_markets(
                &cap80_g,
                now_ts,
                &mut cp_mkt,
                &mut cp_slab,
                &mut cp_jito,
                &mut mrefs,
                &[&*ev54],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_200,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        let s_cp = cp_jito.find_or_alloc_perp_slot(55, 0).unwrap();
        assert!(cp_jito.is_contingent_perp_slot(s_cp));
        assert_eq!(cp_jito.perp_positions[s_cp].base_lots, 100);

        // Attack: partial-close +100 -> +1 (99 lots @ $180 = -$1,980 escrowed loss vs $80 cap!)
        // MUST reject IMMEDIATELY in `0x40`!
        let bid_302_seq = place_maker_order_with_markets(
            &cap80_g,
            now_ts,
            &mut cp_mkt,
            &mut cp_slab,
            &mut cp_mm,
            &[&*ev54],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_180,
                qty_lots: 99,
                client_id: 302,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut atk_mkt = *cp_mkt;
            let mut atk_slab = *cp_slab;
            let mut atk_jito = *cp_jito;
            let mut atk_mm = *cp_mm;
            let mut mrefs = [&mut atk_mm];
            assert_eq!(
                execute_hybrid_trade_with_markets(
                    &cap80_g,
                    now_ts,
                    &mut atk_mkt,
                    &mut atk_slab,
                    &mut atk_jito,
                    &mut mrefs,
                    &[&*ev54],
                    &HybridTradeArgs {
                        side: 0,
                        is_no: 0,
                        limit_price_bps: tick_180,
                        max_lots: 99,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                ),
                Err(MeridianError::InsufficientVaultLiquidity),
                "[G3.5-P1-5] Partial-close +100 -> +1 contingent loss (-$1,980 > $80 cap) MUST reject immediately in 0x40!"
            );
        }
        assert_eq!(cp_jito.perp_positions[s_cp].base_lots, 100);

        // Now execute an IN-CAP partial close: +100 -> +1 (99 lots @ $199.60 = -$39.60 escrowed loss <= $80 cap)
        let bid_302_oid = cp_slab.orders[bid_302_seq as usize].client_order_id;
        cancel_order(
            &mut cp_mkt,
            &mut cp_slab,
            &mut cp_mm,
            &CancelOrderArgs {
                order_slot_idx: bid_302_seq,
                order_id: bid_302_oid,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            &cap80_g,
            now_ts,
            &mut cp_mkt,
            &mut cp_slab,
            &mut cp_mm,
            &[&*ev54],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_199,
                qty_lots: 99,
                client_id: 303,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *cp_mm];
            let r = execute_hybrid_trade_with_markets(
                &cap160_g,
                now_ts,
                &mut cp_mkt,
                &mut cp_slab,
                &mut cp_jito,
                &mut mrefs,
                &[&*ev54],
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: tick_199,
                    max_lots: 99,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(r.total_filled_lots, 99);
        }
        assert_eq!(cp_jito.perp_positions[s_cp].base_lots, 1);
        assert_eq!(
            cp_jito.perp_positions[s_cp].quote_entry_micro_usdc,
            -200_000_000
        );
        assert_eq!(cp_jito.perp_positions[s_cp].realized_pnl_micro, -99_000_000);
        assert!(cp_jito.is_contingent_perp_slot(s_cp));
        // Realized borrow IMMEDIATELY includes escrowed -$99.00 loss even while b = +1!
        assert!(
            cp_jito.realized_borrowed_usdc_micro() >= 99_000_000,
            "[G3.5-P1-5] Escrowed contingent realized loss must count in realized_borrowed_usdc_micro while b=+1!"
        );
        // Zero conservation drift across (cp_jito, cp_mm): q_j + r_j + q_m + r_m == 0!
        let s_mm = cp_mm.find_or_alloc_perp_slot(55, 0).unwrap();
        assert_eq!(
            cp_jito.perp_positions[s_cp].quote_entry_micro_usdc
                + cp_jito.perp_positions[s_cp].realized_pnl_micro
                + cp_mm.perp_positions[s_mm].quote_entry_micro_usdc
                + cp_mm.perp_positions[s_mm].realized_pnl_micro,
            0
        );

        // Clone states to prove BOTH `0x44 VOID` AND `0x44 ACTIVATED`!
        let mut void_jito = *cp_jito;
        let mut void_mm = *cp_mm;
        let mut void_mkt = *cp_mkt;
        let mut void_ev = *ev54;
        void_ev.market_status = MARKET_STATUS_RESOLVED;
        void_ev.resolved_outcome_bps = 0; // NO -> VOID
        let (act_v1, _) = settle_contingent_perp_with_markets(
            &mut void_mkt,
            &void_ev,
            None,
            None,
            &mut void_jito,
            &SettleContingentPerpArgs {
                contingent_market_id: 55,
            },
        )
        .unwrap();
        let (act_v2, _) = settle_contingent_perp_with_markets(
            &mut void_mkt,
            &void_ev,
            None,
            None,
            &mut void_mm,
            &SettleContingentPerpArgs {
                contingent_market_id: 55,
            },
        )
        .unwrap();
        assert!(!act_v1 && !act_v2);
        let pre_void_borrow = cp_jito.realized_borrowed_usdc_micro();
        assert_eq!(
            pre_void_borrow,
            ((-cp_jito.usdc_balance_micro) as u64) + 99_000_000
        );
        assert_eq!(void_jito.perp_positions[s_cp].realized_pnl_micro, 0);
        assert!(!void_jito.is_contingent_perp_slot(s_cp));
        assert_eq!(
            void_jito.realized_borrowed_usdc_micro(),
            (-void_jito.usdc_balance_micro) as u64,
            "[G3.5-P1-5] VOID must drop realized_borrowed_usdc_micro by exact escrowed $99.00 loss!"
        );
        assert_eq!(
            pre_void_borrow - void_jito.realized_borrowed_usdc_micro(),
            99_000_000
        );
        assert_eq!(
            void_mkt.contingent_void_quote_micro(),
            0,
            "[G3.5-P1-5] VOID sum must net to exact 0!"
        );

        // Now test `0x44 ACTIVATED` -> zero borrow jump & zero InsuranceVault float overrun!
        let pre_act_borrow = cp_jito.realized_borrowed_usdc_micro();
        let mut act_ev = *ev54;
        act_ev.market_status = MARKET_STATUS_RESOLVED;
        act_ev.resolved_outcome_bps = 10_000; // YES -> ACTIVATED
        let (act_1, lots_1) = settle_contingent_perp_with_markets(
            &mut cp_mkt,
            &act_ev,
            Some(&mut tgt_perp),
            None,
            &mut cp_jito,
            &SettleContingentPerpArgs {
                contingent_market_id: 55,
            },
        )
        .unwrap();
        let (act_2, lots_2) = settle_contingent_perp_with_markets(
            &mut cp_mkt,
            &act_ev,
            Some(&mut tgt_perp),
            None,
            &mut cp_mm,
            &SettleContingentPerpArgs {
                contingent_market_id: 55,
            },
        )
        .unwrap();
        assert!(act_1 && lots_1 == 1 && act_2 && lots_2 == -1);
        assert!(!cp_jito.is_contingent_perp_slot(s_cp));
        assert_eq!(
            cp_jito.realized_borrowed_usdc_micro(),
            pre_act_borrow,
            "[G3.5-P1-5] 0x44 ACTIVATED must produce ZERO surprise borrow jump (already accounted pre-0x44)!"
        );
        let t_j = cp_jito.find_or_alloc_perp_slot(53, 0).unwrap();
        let t_m = cp_mm.find_or_alloc_perp_slot(53, 0).unwrap();
        assert_eq!(cp_jito.perp_positions[t_j].base_lots, 1);
        assert_eq!(
            cp_jito.perp_positions[t_j].quote_entry_micro_usdc,
            -200_000_000
        );
        assert_eq!(cp_mm.perp_positions[t_m].base_lots, -1);
        assert_eq!(
            cp_mm.perp_positions[t_m].quote_entry_micro_usdc,
            200_000_000
        );
    }

    #[test]
    fn gate_3_7_surgical_seal_regressions() {
        let now_ts = 1_700_000_000i64;
        let expiry_ts = now_ts + 86_400;

        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();
        // Ample BackstopMlpVault borrow float ($1,000 -> $800 cap) so borrow cap is NOT hit in [G3.6-P1-1]
        global.set_protocol_usdc_float_cents(100_000);
        global.set_total_borrowed_usdc_cents(0);
        // Set 1.0x JitoSOL/SOL exchange rate for crystal-clear collateral math ($200/JitoSOL -> $160 init, $180 maint)
        global.jitosol_exchange_rate_q64 = AlignedI128::from_i128(meridian_math::ONE_Q64);

        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 71,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: expiry_ts,
                parametric_strike_micro_usdc: 205_000_000,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [71u8; 32],
            },
        )
        .unwrap();

        // =========================================================================
        // 1. `[G3.6-P1-1]` Part A: 100% JitoSOL maker rests $150 Binary Buy YES bid
        //    (and Buy NO bid), JitoSOL crashes $200 -> $60 ($54 maint < $150) while
        //    borrow cap has $800 headroom -> crashed maker #1 auto-cancels in-place
        //    (0 unbacked bad debt!) and taker cleanly fills honest USDC maker #2!
        // =========================================================================
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let mut g = *global;

            let mut jito_maker = alloc_zeroed_pod::<MarginAccount>();
            jito_maker.set_margin_key_prefix(0x3711_0001);
            jito_maker.jitosol_lamports = 1_000_000_000; // 1.0 JitoSOL ($200 -> $160 init, $180 maint)

            let mut honest_maker = alloc_zeroed_pod::<MarginAccount>();
            honest_maker.set_margin_key_prefix(0x3711_0002);
            honest_maker.usdc_balance_micro = 500_000_000; // $500 USDC

            let mut taker = alloc_zeroed_pod::<MarginAccount>();
            taker.set_margin_key_prefix(0x3711_0003);
            taker.usdc_balance_micro = 500_000_000;
            let t_slot = taker.find_or_alloc_outcome_slot(&mkt).unwrap();
            taker.outcome_positions[t_slot].yes_lots = 300;
            mkt.vault_minted_pairs_lots = 300;
            taker.sync_active_masks();

            // Maker #1 rests $150 Buy YES (300 lots @ 5000 bps -> usdc = -$150, locked = +$150)
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut jito_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 300,
                    client_id: 3701,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
            assert_eq!(jito_maker.usdc_balance_micro, -150_000_000);
            assert_eq!(jito_maker.locked_order_usdc_micro, 150_000_000);
            assert_eq!(jito_maker.open_order_count, 1);

            // Honest Maker #2 rests $144 Buy YES (300 lots @ 4800 bps) at next tick
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut honest_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 4_800,
                    qty_lots: 300,
                    client_id: 3702,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            // Verify healthy 100% JitoSOL maker ($180 maint >= $150) DOES fill when JitoSOL stays $200!
            {
                let mut h_mkt = mkt;
                let mut h_slab = slab;
                let mut h_jito = *jito_maker;
                let mut h_honest = *honest_maker;
                let mut h_taker = *taker;
                let mut mrefs = [&mut h_jito, &mut h_honest];
                let r = execute_hybrid_trade(
                    &g,
                    now_ts + 5,
                    &mut h_mkt,
                    &mut h_slab,
                    &mut h_taker,
                    &mut mrefs,
                    &HybridTradeArgs {
                        side: 0,
                        is_no: 0,
                        limit_price_bps: 4_700,
                        max_lots: 300,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                )
                .unwrap();
                assert_eq!(r.clob_filled_lots, 300);
                assert_eq!(h_jito.outcome_positions[0].yes_lots, 300);
                assert_eq!(h_honest.outcome_positions[0].yes_lots, 0);
            }

            // Crash SOL/JitoSOL $200 -> $60 ($54 maint collateral < $150) while borrow cap has $800 headroom!
            g.group_spot_price_q64[0] = AlignedI128::from_i128(60_000_000i128 << 64);

            let mut mrefs = [&mut *jito_maker, &mut *honest_maker];
            let res = execute_hybrid_trade(
                &g,
                now_ts + 10,
                &mut mkt,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 4_700,
                    max_lots: 300,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                res.clob_filled_lots, 300,
                "[G3.6-P1-1] Taker must cleanly sweep past crashed JitoSOL maker into honest Maker #2!"
            );
            assert_eq!(
                jito_maker.open_order_count, 0,
                "[G3.6-P1-1] Crashed maker order must auto-cancel!"
            );
            assert_eq!(jito_maker.locked_order_usdc_micro, 0);
            assert_eq!(
                jito_maker.usdc_balance_micro, 0,
                "[G3.6-P1-1] Crashed maker locked USDC must refund to 0 (ZERO unbacked bad debt!)"
            );
            assert_eq!(jito_maker.realized_borrowed_usdc_micro(), 0);
            assert_eq!(jito_maker.outcome_positions[0].yes_lots, 0);
            assert_eq!(honest_maker.outcome_positions[0].yes_lots, 300);
        }

        // Also verify `Buy NO` (Synthetic Sell YES, Case 2A Atomic Mint) crashed JitoSOL maker path!
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let mut g = *global;

            let mut jito_maker = alloc_zeroed_pod::<MarginAccount>();
            jito_maker.set_margin_key_prefix(0x3712_0001);
            jito_maker.jitosol_lamports = 1_000_000_000; // $200

            let mut honest_maker = alloc_zeroed_pod::<MarginAccount>();
            honest_maker.set_margin_key_prefix(0x3712_0002);
            honest_maker.usdc_balance_micro = 500_000_000;

            let mut taker = alloc_zeroed_pod::<MarginAccount>();
            taker.set_margin_key_prefix(0x3712_0003);
            taker.usdc_balance_micro = 500_000_000;

            // Maker #1 rests $150 Buy NO (300 lots @ 5000 bps -> Syn Ask YES 5000 bps)
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut jito_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 5_000,
                    qty_lots: 300,
                    client_id: 3703,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
            // Honest Maker #2 rests Buy NO @ 4800 bps -> Syn Ask YES 5200 bps
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut honest_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 4_800,
                    qty_lots: 300,
                    client_id: 3704,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            // Crash JitoSOL $200 -> $60
            g.group_spot_price_q64[0] = AlignedI128::from_i128(60_000_000i128 << 64);

            let mut mrefs = [&mut *jito_maker, &mut *honest_maker];
            let res = execute_hybrid_trade(
                &g,
                now_ts + 10,
                &mut mkt,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 5_300,
                    max_lots: 300,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(res.clob_filled_lots, 300);
            assert_eq!(jito_maker.open_order_count, 0);
            assert_eq!(jito_maker.locked_order_usdc_micro, 0);
            assert_eq!(jito_maker.usdc_balance_micro, 0);
            assert_eq!(jito_maker.outcome_positions[0].no_lots, 0);
            assert_eq!(honest_maker.outcome_positions[0].no_lots, 300);
            assert_eq!(taker.outcome_positions[0].yes_lots, 300);
        }

        // =========================================================================
        // 2. `[G3.6-P1-1]` Part B: Cross-Product Contingent Perp Negative
        //    `realized_pnl_micro` Pushing `proj_maker_eff_usdc` Below Spot Backing!
        // =========================================================================
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let g = *global;

            let mut cp_maker = alloc_zeroed_pod::<MarginAccount>();
            cp_maker.set_margin_key_prefix(0x3713_0001);
            cp_maker.usdc_balance_micro = 150_000_000; // $150 USDC, 0 SOL/JitoSOL

            let mut taker = alloc_zeroed_pod::<MarginAccount>();
            taker.set_margin_key_prefix(0x3713_0002);
            taker.usdc_balance_micro = 500_000_000;
            let t_slot = taker.find_or_alloc_outcome_slot(&mkt).unwrap();
            taker.outcome_positions[t_slot].yes_lots = 300;
            mkt.vault_minted_pairs_lots = 300;
            taker.sync_active_masks();

            // Maker rests $150 Buy YES -> usdc = 0, locked = +$150
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut cp_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 300,
                    client_id: 3705,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
            assert_eq!(cp_maker.usdc_balance_micro, 0);
            assert_eq!(cp_maker.locked_order_usdc_micro, 150_000_000);

            // Simulate maker accruing -$80 escrowed Contingent Perp realized loss
            // (`proj_maker_usdc = 0 + rebate >= 0`, but `proj_maker_eff_usdc = -$80 + rebate < 0`!)
            let p_idx = cp_maker.find_or_alloc_perp_slot(99, 0).unwrap();
            cp_maker.set_contingent_perp_slot(p_idx, true);
            cp_maker.perp_positions[p_idx].base_lots = 0;
            cp_maker.perp_positions[p_idx].realized_pnl_micro = -80_000_000;
            cp_maker.sync_active_masks();

            let mut mrefs = [&mut *cp_maker];
            let res = execute_hybrid_trade(
                &g,
                now_ts + 10,
                &mut mkt,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 4_900,
                    max_lots: 300,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                res.clob_filled_lots, 0,
                "[G3.6-P1-1] Cross-product Contingent Perp -$80 escrowed loss must auto-cancel unbacked Binary bid!"
            );
            assert_eq!(cp_maker.open_order_count, 0);
            assert_eq!(cp_maker.locked_order_usdc_micro, 0);
            assert_eq!(
                cp_maker.usdc_balance_micro, 150_000_000,
                "[G3.6-P1-1] Refunding $150 locked escrow restores full coverage for -$80 escrowed loss!"
            );
            assert_eq!(cp_maker.realized_borrowed_usdc_micro(), 0);
        }

        // =========================================================================
        // 3. `[G3.6-P2-2]`: Dual 100% JitoSOL Taker + 100% JitoSOL Binary Maker
        //    Where `proj_maker_debt_inc <= headroom < proj_maker_debt_inc + proj_taker_this_fill_inc`
        //    MUST cleanly auto-cancel Maker #1 instead of reverting!
        // =========================================================================
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let mut g = *global;
            // $100 float -> $80 borrow cap (`8_000` cents headroom)
            g.set_protocol_usdc_float_cents(10_000);
            g.set_total_borrowed_usdc_cents(0);

            let mut jito_maker = alloc_zeroed_pod::<MarginAccount>();
            jito_maker.set_margin_key_prefix(0x3722_0001);
            jito_maker.jitosol_lamports = 10_000_000_000; // 10 JitoSOL ($2,000)

            let mut honest_maker = alloc_zeroed_pod::<MarginAccount>();
            honest_maker.set_margin_key_prefix(0x3722_0002);
            honest_maker.usdc_balance_micro = 500_000_000; // $500 USDC

            let mut jito_taker = alloc_zeroed_pod::<MarginAccount>();
            jito_taker.set_margin_key_prefix(0x3722_0003);
            jito_taker.jitosol_lamports = 10_000_000_000; // 10 JitoSOL ($2,000), $0 USDC

            // Maker #1 rests 100 lots Buy NO @ 5000 bps ($50 locked -> proj_maker_debt_inc = 5000 <= 8000 headroom!)
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut jito_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 5_000,
                    qty_lots: 100,
                    client_id: 3721,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
            // Honest Maker #2 rests 100 lots Buy NO @ 4800 bps (Syn Ask YES 5200 bps, 0 maker debt!)
            place_maker_order(
                &g,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut honest_maker,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 1,
                    price_bps: 4_800,
                    qty_lots: 100,
                    client_id: 3722,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            // 100% JitoSOL Taker buys 100 YES (limit 5300 bps):
            // - vs Maker #1: maker_inc (~5000) <= 8000, taker_inc (~5003), combined (~10003) > 8000 -> auto-cancels Maker #1!
            // - vs Honest Maker #2: maker_inc = 0, taker_inc (~5203) <= 8000 -> FILLS CLEANLY!
            let mut mrefs = [&mut *jito_maker, &mut *honest_maker];
            let res = execute_hybrid_trade(
                &g,
                now_ts + 10,
                &mut mkt,
                &mut slab,
                &mut jito_taker,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 5_300,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                res.clob_filled_lots, 100,
                "[G3.6-P2-2] Dual 100% JitoSOL taker+maker must auto-cancel Maker #1 and fill honest Maker #2 instead of reverting!"
            );
            assert_eq!(jito_maker.open_order_count, 0);
            assert_eq!(jito_maker.locked_order_usdc_micro, 0);
            assert_eq!(jito_maker.usdc_balance_micro, 0);
            assert_eq!(jito_maker.outcome_positions[0].no_lots, 0);
            assert_eq!(honest_maker.outcome_positions[0].no_lots, 100);
            assert_eq!(jito_taker.outcome_positions[0].yes_lots, 100);
            assert!(
                jito_taker.realized_borrowed_usdc_cents() <= g.protocol_usdc_borrow_cap_cents()
            );
        }
    }

    #[test]
    fn gate_3_7_adversarial_effective_usdc_seal_regressions() {
        let now_ts = 1_750_000_000i64;
        let expiry_ts = now_ts + 86_400;

        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_200_000_000],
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
        global.set_protocol_usdc_float_cents(500_000); // $5,000 float -> $4,000 borrow cap
        global.set_total_borrowed_usdc_cents(0);
        global.jitosol_exchange_rate_q64 = AlignedI128::from_i128(meridian_math::ONE_Q64);

        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 81,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: expiry_ts,
                parametric_strike_micro_usdc: 205_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [81u8; 32],
            },
        )
        .unwrap();
        bin_mkt.amm_total_lp_shares = 1_000;

        let mut cp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut cp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut cp_mkt,
            &mut cp_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 82,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 20_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [82u8; 32],
            },
        )
        .unwrap();
        cp_mkt.set_contingent_config(81, 1, 1);

        let mut reg_perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut reg_perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut reg_perp_mkt,
            &mut reg_perp_slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 83,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 247,
                vault_bump: 246,
                slab_bump: 245,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 20_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [83u8; 32],
            },
        )
        .unwrap();
        reg_perp_mkt.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);

        let make_trapped_trader = |prefix: u64, usdc_micro: i64, cperp_loss_micro: i64| {
            let mut m = alloc_zeroed_pod::<MarginAccount>();
            m.set_margin_key_prefix(prefix);
            m.usdc_balance_micro = usdc_micro;
            // Regular SOL-PERP with +$500 unrealized profit (10 Long @ $150, Mark $200, req = $200 -> +$300 free SPAN equity, 0 SOL/JitoSOL!)
            let rp_idx = m.find_or_alloc_perp_slot(83, 0).unwrap();
            m.perp_positions[rp_idx].base_lots = 10;
            m.perp_positions[rp_idx].quote_entry_micro_usdc = -1_500_000_000;
            m.perp_positions[rp_idx].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            m.perp_positions[rp_idx].oi_mult_init_bps = 10_000;
            m.perp_positions[rp_idx].oi_mult_maint_bps = 10_000;
            // Closed Event-Contingent Perp slot with escrowed realized loss
            let p_idx = m.find_or_alloc_perp_slot(82, 0).unwrap();
            m.set_contingent_perp_slot(p_idx, true);
            m.perp_positions[p_idx].base_lots = 0;
            m.perp_positions[p_idx].realized_pnl_micro = cperp_loss_micro;
            m.sync_active_masks();
            m
        };

        // (A) 0x40 ExecuteHybridTrade Taker: +$100 USDC, -$80 cperp loss, +$500 Perp uPnL, 0 SOL/JitoSOL
        //     buying 180 YES @ 50% (-$90.045 -> usdc = +$9.955 >= 0, effective_usdc = -$70.045 < 0!) MUST reject!
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let mut maker = alloc_zeroed_pod::<MarginAccount>();
            maker.set_margin_key_prefix(0x8801_0001);
            maker.usdc_balance_micro = 500_000_000;
            let ms = maker.find_or_alloc_outcome_slot(&mkt).unwrap();
            maker.outcome_positions[ms].yes_lots = 500;
            maker.sync_active_masks();
            place_maker_order(
                &global,
                now_ts,
                &mut mkt,
                &mut slab,
                &mut maker,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 200,
                    client_id: 8801,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            let mut taker = make_trapped_trader(0x8801_0002, 100_000_000, -80_000_000);
            let mut mrefs = [&mut *maker];
            let res_a = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 5,
                &mut mkt,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &[&*cp_mkt, &*reg_perp_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 5_000,
                    max_lots: 180,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            );
            assert_eq!(
                res_a.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-SEAL-A] 0x40 Taker must NOT create unbacked negative effective_usdc using volatile Perp uPnL!"
            );
        }

        // (B) 0x42 Withdraw: +$100 USDC, -$80 cperp loss, +$500 Perp uPnL, 0 SOL/JitoSOL
        //     withdrawing $30 USDC (leaving usdc = +$70, effective_usdc = -$10 < 0!) MUST reject;
        //     withdrawing $20 USDC (leaving usdc = +$80, effective_usdc = 0) MUST succeed!
        {
            let mut trader = make_trapped_trader(0x8802_0001, 100_000_000, -80_000_000);
            let res_b = deposit_or_withdraw_margin_with_markets(
                now_ts + 5,
                &global,
                &mut trader,
                &[&*bin_mkt, &*cp_mkt, &*reg_perp_mkt],
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: 30_000_000,
                },
            );
            assert_eq!(
                res_b.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-SEAL-B] 0x42 Withdraw must NOT drop effective_usdc below 0!"
            );
            assert_eq!(trader.usdc_balance_micro, 100_000_000);

            deposit_or_withdraw_margin_with_markets(
                now_ts + 5,
                &global,
                &mut trader,
                &[&*bin_mkt, &*cp_mkt, &*reg_perp_mkt],
                &CollateralArgs {
                    is_deposit: 0,
                    asset_id: ASSET_USDC,
                    amount: 20_000_000,
                },
            )
            .unwrap();
            assert_eq!(trader.usdc_balance_micro, 80_000_000);
            assert_eq!(
                trader.effective_usdc_for_spot_backing(trader.usdc_balance_micro),
                0
            );
        }

        // (C) 0x30 PlaceMakerOrder: +$150 USDC, -$80 cperp loss, +$500 Perp uPnL, 0 SOL/JitoSOL
        //     resting $150 Buy YES bid (next_usdc = 0, effective_usdc = -$80 < 0!) MUST reject!
        {
            let mut mkt = *bin_mkt;
            let mut slab = *bin_slab;
            let mut maker = make_trapped_trader(0x8803_0001, 150_000_000, -80_000_000);
            let res_c = place_maker_order_with_markets(
                &global,
                now_ts + 5,
                &mut mkt,
                &mut slab,
                &mut maker,
                &[&*cp_mkt, &*reg_perp_mkt],
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 300,
                    client_id: 8803,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            );
            assert_eq!(
                res_c.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-SEAL-C] 0x30 PlaceMakerOrder must reject unbacked negative effective_usdc!"
            );
        }

        // (D) 0x31 ProvidePmAmmLiquidity: +$100 USDC, -$80 cperp loss, +$500 Perp uPnL, 0 SOL/JitoSOL
        //     depositing LP shares that auto-mint USDC pushing effective_usdc < 0 MUST reject!
        {
            let mut mkt = *bin_mkt;
            let mut lp = make_trapped_trader(0x8804_0001, 100_000_000, -80_000_000);
            let mut lp_pos = alloc_zeroed_pod::<LpPosition>();
            lp_pos.owner = [99u8; 32];
            lp_pos.vault_or_market = [10u8; 32];
            let res_d = provide_pm_amm_liquidity_with_markets(
                Some(&global),
                now_ts + 5,
                &mut mkt,
                &mut lp,
                &mut lp_pos,
                &[&*cp_mkt, &*reg_perp_mkt],
                &PmAmmLpArgs {
                    is_deposit: 1,
                    share_amount: 100,
                },
            );
            assert_eq!(
                res_d.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-SEAL-D] 0x31 pm-AMM LP deposit must reject unbacked negative effective_usdc!"
            );
        }

        // (E) 0x41 Binary DFBA batch match: Buyer has +$100 USDC, -$80 cperp loss, +$500 Perp uPnL,
        //     0 SOL/JitoSOL buying 180 YES @ 50% MUST NOT match (0 lots cleared)!
        {
            let mut mkt = *bin_mkt;
            mkt.amm_l_eff_q64 = AlignedI128::from_i128(0); // isolate pure DFBA pair match
            let mut slab = *bin_slab;
            let mut buyer = make_trapped_trader(0x8805_0001, 100_000_000, -80_000_000);
            let mut seller = alloc_zeroed_pod::<MarginAccount>();
            seller.set_margin_key_prefix(0x8805_0002);
            seller.usdc_balance_micro = 500_000_000;
            let ss = seller.find_or_alloc_outcome_slot(&mkt).unwrap();
            seller.outcome_positions[ss].yes_lots = 500;
            seller.sync_active_masks();

            let encode_h = |a: &HybridTradeArgs| -> [u8; 13] {
                let mut b = [0u8; 13];
                b[0] = a.side;
                b[1] = a.is_no;
                let lp = a.limit_price_bps;
                let ml = a.max_lots;
                b[2..4].copy_from_slice(&lp.to_le_bytes());
                b[4..12].copy_from_slice(&ml.to_le_bytes());
                b[12] = a.tif;
                b
            };
            let mut p41 = [0u8; 3 + 26];
            p41[2] = 2; // n_takes = 2
            p41[3..16].copy_from_slice(&encode_h(&HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 180,
                tif: TIF_IMMEDIATE_OR_CANCEL, // taker_slot 0 = primary_margin (`buyer`)
            }));
            p41[16..29].copy_from_slice(&encode_h(&HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: 5_000,
                max_lots: 180,
                tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL, // taker_slot 1 = maker_margins[0] (`seller`)
            }));
            let mut mrefs = [&mut *seller];
            let res = batch_update_market_with_markets_and_auth(
                &global,
                now_ts + 5,
                &mut mkt,
                &mut slab,
                &mut buyer,
                &mut mrefs,
                &[&*cp_mkt, &*reg_perp_mkt],
                &p41,
                0b11,
            )
            .unwrap();
            assert_eq!(
                res.total_filled_lots, 0,
                "[G3.7-SEAL-E] 0x41 DFBA must NOT match buyer into unbacked negative effective_usdc!"
            );
            assert_eq!(buyer.usdc_balance_micro, 100_000_000);
        }
    }

    /// `[Gate 3.7b]` Regression Suite:
    /// 1. `[G3.7-P1-1]`: `0x20` Step 1b Collar Stop-Liq & Step 3 Perp takeover reject `0 SOL / 0 JitoSOL`
    ///    liquidators breaching `effective_usdc_for_spot_backing` AND reject `100% JitoSOL` liquidators
    ///    breaching the `80%` `protocol_usdc_float` borrow cap, while funded liquidators succeed.
    /// 2. `[G3.7-P1-2]`: `0x40` Perp flipping maker (`+10 -> -10` realizing `-$300` into unbacked negative
    ///    `effective_usdc` with `0 SOL / 0 JitoSOL` + volatile YES shares) auto-cancels in-place;
    ///    `0x41` Perp DFBA with `base_taker_fee_bps == 0` skips/rejects unbacked negative `effective_usdc`.
    /// 3. `[G3.7-P2-1]`: `100% JitoSOL` trader in `init < 1.0 < maint` band cleanly executes debt-reducing
    ///    `0x40` `Sell 20 YES` & `0x41` Binary DFBA sell, while additional `Buy YES` is still rejected.
    /// 4. `[G3.7-Obs-1]`: `0x31` `provide_pm_amm_liquidity_with_markets` enforces `80%` borrow cap in core.
    #[test]
    fn gate_3_7b_liquidator_perp_dfba_and_derisk_regressions() {
        let now_ts: i64 = 1_700_000_050;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 95_000_000_000, 3_200_000_000],
                group_maint_radius_bps: [800, 600, 650],
                group_init_radius_bps: [1_500, 1_200, 1_300],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 9_500,
                sol_init_weight_bps: 9_000,
                jitosol_maint_weight_bps: 9_400,
                jitosol_init_weight_bps: 8_800,
                tee_quorum_threshold: 3,
                bump: 254,
                _pad: [0; 6],
            },
        )
        .unwrap();
        global.group_spot_price_q64[0] = AlignedI128::from_i128(200_000_000i128 << 64);
        global.jitosol_exchange_rate_q64 = AlignedI128::from_i128(meridian_math::ONE_Q64);
        global.set_protocol_usdc_float_cents(10_000_000); // $100k float

        // Initialize Binary market #91, Event-Contingent Perp #92, and Regular Perp #93
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 91,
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
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 250_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [91u8; 32],
            },
        )
        .unwrap();

        let mut cp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut cp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut cp_mkt,
            &mut cp_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 92,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 20_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 10_000_000_000,
                resolution_spec_hash: [92u8; 32],
            },
        )
        .unwrap();
        cp_mkt.set_contingent_config(91, 1, 1);

        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 93,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 247,
                vault_bump: 246,
                slab_bump: 245,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [93u8; 32],
            },
        )
        .unwrap();
        perp_mkt.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);

        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        mlp_vault.vault_kind = VAULT_KIND_BACKSTOP_MLP;
        mlp_vault.total_equity_micro_usdc = 500_000_000_000;
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        tail_vault.vault_kind = VAULT_KIND_JUNIOR_TAIL;
        tail_vault.total_equity_micro_usdc = 500_000_000_000;

        // ------------------------------------------------------------------
        // 1. `[G3.7-P1-1]`: 0x20 Step 1b Collar Stop-Liq & Step 3 Perp Takeover
        // ------------------------------------------------------------------
        {
            // (1a) Step 1b Collar Stop-Liq: breached collar (300 YES @ 30% mark, floor 25%, buffer 5% -> stop 30%)
            let mut cm = *bin_mkt;
            cm.mark_price_q64 = AlignedI128::from_i128((3_000i128 << 64) / 10_000);
            cm.vwap_price_300s_bps = 3_000;
            cm.add_collar_minted_lots(300);
            cm.add_tail_vault_backed_micro_usdc(75_000_000);
            let mut tv = *tail_vault;
            tv.locked_exposure_micro_usdc = 75_000_000;
            let mut ee = alloc_zeroed_pod::<MarginAccount>();
            ee.set_margin_key_prefix(0x9901_0001);
            let eos = ee.find_or_alloc_outcome_slot(&cm).unwrap();
            ee.outcome_positions[eos].leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
            ee.outcome_positions[eos].yes_lots = 300;
            ee.outcome_positions[eos].collar_floor_bps = 2_500;
            ee.outcome_positions[eos].collar_liq_buffer_bps = 500;
            ee.outcome_positions[eos].tranche_tail_debt_micro = 75_000_000;
            ee.outcome_positions[eos].tranche_trader_collateral_micro = 15_000_000;
            ee.sync_active_masks();

            // Unbacked 0 SOL / 0 JitoSOL liquidator: +$100 USDC, -$80 cperp loss, +$500 Perp uPnL
            // Step 1b proceeds = 300 * 0.30 = $90, keeper_fee = $0.75 -> post_usdc = +$10.75, post_eff = -$69.25 < 0!
            let mut bad_liq = alloc_zeroed_pod::<MarginAccount>();
            bad_liq.set_margin_key_prefix(0x9901_0002);
            bad_liq.usdc_balance_micro = 100_000_000;
            let rpi = bad_liq.find_or_alloc_perp_slot(93, 0).unwrap();
            bad_liq.perp_positions[rpi].base_lots = 10;
            bad_liq.perp_positions[rpi].quote_entry_micro_usdc = -1_500_000_000;
            bad_liq.perp_positions[rpi].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            bad_liq.perp_positions[rpi].oi_mult_init_bps = 10_000;
            bad_liq.perp_positions[rpi].oi_mult_maint_bps = 10_000;
            let cpi = bad_liq.find_or_alloc_perp_slot(92, 0).unwrap();
            bad_liq.set_contingent_perp_slot(cpi, true);
            bad_liq.perp_positions[cpi].realized_pnl_micro = -80_000_000;
            bad_liq.sync_active_masks();

            let res_1b_unbacked = liquidate_partial_span_with_markets(
                now_ts + 5,
                &global,
                &mut cm,
                &mut ee,
                &mut bad_liq,
                &mut mlp_vault,
                Some(&mut tv),
                &[&*cp_mkt, &*perp_mkt],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 300,
                },
            );
            assert_eq!(
                res_1b_unbacked.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-P1-1] 0x20 Step 1b must reject 0 SOL/JitoSOL liquidator dropping effective_usdc < 0!"
            );
            // Verify zero partial mutation on rejection
            assert_eq!(ee.outcome_positions[eos].yes_lots, 300);
            assert_eq!(bad_liq.usdc_balance_micro, 100_000_000);

            // 100% JitoSOL liquidator breaching 80% borrow cap (`float == 0`) MUST reject with InsufficientVaultLiquidity!
            let mut g_zero = *global;
            g_zero.set_protocol_usdc_float_cents(0);
            let mut jito_liq = alloc_zeroed_pod::<MarginAccount>();
            jito_liq.set_margin_key_prefix(0x9901_0003);
            jito_liq.jitosol_lamports = 10_000_000_000; // 10 JitoSOL ($2,000)
            let res_1b_cap = liquidate_partial_span_with_markets(
                now_ts + 5,
                &g_zero,
                &mut cm,
                &mut ee,
                &mut jito_liq,
                &mut mlp_vault,
                Some(&mut tv),
                &[&*cp_mkt, &*perp_mkt],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 300,
                },
            );
            assert_eq!(
                res_1b_cap.err(),
                Some(MeridianError::InsufficientVaultLiquidity),
                "[G3.7-P1-1] 0x20 Step 1b must enforce 80% borrow cap on 100% JitoSOL liquidator!"
            );

            // Funded USDC liquidator succeeds even with `float == 0`!
            let mut good_liq = alloc_zeroed_pod::<MarginAccount>();
            good_liq.set_margin_key_prefix(0x9901_0004);
            good_liq.usdc_balance_micro = 500_000_000;
            let (_, closed_1b) = liquidate_partial_span_with_markets(
                now_ts + 5,
                &g_zero,
                &mut cm,
                &mut ee,
                &mut good_liq,
                &mut mlp_vault,
                Some(&mut tv),
                &[],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 300,
                },
            )
            .unwrap();
            assert_eq!(closed_1b, 300);

            // (1b) Step 3 Perp takeover: liquidator holds opposing losing Perp (+10 @ $230, mark $200 -> -$300 loss on close)
            //      with 0 SOL/JitoSOL + 1000 YES @ 50% ($500 volatile equity, $0 USDC). Taking over -10 short realizes -$300
            //      into unbacked negative USDC -> MUST reject with InsufficientMargin!
            let mut pm = *perp_mkt;
            pm.open_interest_lots = 100;
            let mut ee_p = alloc_zeroed_pod::<MarginAccount>();
            ee_p.set_margin_key_prefix(0x9901_0010);
            ee_p.usdc_balance_micro = 50_000_000;
            let ep = ee_p.find_or_alloc_perp_slot(93, 0).unwrap();
            ee_p.perp_positions[ep].base_lots = -10;
            ee_p.perp_positions[ep].quote_entry_micro_usdc = 1_800_000_000; // Short 10 @ $180, mark $200 -> -$200 uPnL, equity -$150
            ee_p.perp_positions[ep].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            ee_p.perp_positions[ep].oi_mult_init_bps = 10_000;
            ee_p.perp_positions[ep].oi_mult_maint_bps = 10_000;
            ee_p.sync_active_masks();

            let mut bad_p_liq = alloc_zeroed_pod::<MarginAccount>();
            bad_p_liq.set_margin_key_prefix(0x9901_0011);
            bad_p_liq.usdc_balance_micro = 0;
            let bos = bad_p_liq.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
            bad_p_liq.outcome_positions[bos].yes_lots = 1_000;
            bad_p_liq.outcome_positions[bos].no_lots = 1_000; // $1,000 paired outcome equity ($0 req -> liq_h_after >> 10_000!), 0 SOL/JitoSOL
            let bp = bad_p_liq.find_or_alloc_perp_slot(93, 0).unwrap();
            bad_p_liq.perp_positions[bp].base_lots = 10;
            bad_p_liq.perp_positions[bp].quote_entry_micro_usdc = -2_300_000_000; // Long 10 @ $230, mark $200 -> -$300 uPnL
            bad_p_liq.perp_positions[bp].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            bad_p_liq.perp_positions[bp].oi_mult_init_bps = 10_000;
            bad_p_liq.perp_positions[bp].oi_mult_maint_bps = 10_000;
            bad_p_liq.sync_active_masks();

            let res_s3 = liquidate_partial_span_with_markets(
                now_ts + 5,
                &global,
                &mut pm,
                &mut ee_p,
                &mut bad_p_liq,
                &mut mlp_vault,
                None,
                &[&*bin_mkt],
                &LiquidateArgs {
                    target_group: 0,
                    max_lots: 10,
                },
            );
            assert_eq!(
                res_s3.err(),
                Some(MeridianError::InsufficientMargin),
                "[G3.7-P1-1] 0x20 Step 3 must reject 0 SOL/JitoSOL liquidator realizing Perp loss into unbacked negative USDC!"
            );
        }

        // ------------------------------------------------------------------
        // 2. `[G3.7-P1-2]`: 0x40 Flipping Perp Maker + 0x41 Zero-Fee Perp DFBA
        // ------------------------------------------------------------------
        {
            // (2a) 0x40 Perp flipping maker: +10 Long @ $230 -> sells 20 @ $200 (flips +10 -> -10),
            //      realizing -$300 into unbacked negative USDC while holding 2,000 volatile YES shares & 0 SOL/JitoSOL!
            let mut pm = *perp_mkt;
            let mut ps = *perp_slab;
            pm.open_interest_lots = 100;
            let tick_200 = (200_000_000i64 / (ps.header.tick_size_micro_usdc.max(1) as i64)
                - ps.header.base_global_tick) as u16;

            let mut flip_maker = alloc_zeroed_pod::<MarginAccount>();
            flip_maker.set_margin_key_prefix(0x9902_0001);
            flip_maker.usdc_balance_micro = 0;
            let mos = flip_maker.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
            flip_maker.outcome_positions[mos].yes_lots = 1_000;
            flip_maker.outcome_positions[mos].no_lots = 1_000; // $1,000 outcome equity ($0 binary req -> h_maint >> 10_000 even after -$300 loss!), 0 SOL/JitoSOL
            let mp = flip_maker.find_or_alloc_perp_slot(93, 0).unwrap();
            flip_maker.perp_positions[mp].base_lots = 10;
            flip_maker.perp_positions[mp].quote_entry_micro_usdc = -2_300_000_000; // Long 10 @ $230 -> -$300 loss at $200
            flip_maker.perp_positions[mp].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            flip_maker.perp_positions[mp].oi_mult_init_bps = 10_000;
            flip_maker.perp_positions[mp].oi_mult_maint_bps = 10_000;
            flip_maker.sync_active_masks();

            place_maker_order_with_markets(
                &global,
                now_ts + 5,
                &mut pm,
                &mut ps,
                &mut flip_maker,
                &[&*bin_mkt],
                &PlaceMakerArgs {
                    side: 0, // Ask 20 -> flips +10 to -10!
                    is_no: 0,
                    price_bps: tick_200,
                    qty_lots: 20,
                    client_id: 9902,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            let mut taker = alloc_zeroed_pod::<MarginAccount>();
            taker.set_margin_key_prefix(0x9902_0002);
            taker.usdc_balance_micro = 50_000_000_000;
            let mut mrefs = [&mut *flip_maker];
            let sum_flip = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 5,
                &mut pm,
                &mut ps,
                &mut taker,
                &mut mrefs,
                &[&*bin_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: tick_200,
                    max_lots: 20,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                sum_flip.total_filled_lots, 0,
                "[G3.7-P1-2] 0x40 flipping Perp maker realizing -$300 unbacked USDC MUST auto-cancel!"
            );
            assert_eq!(flip_maker.open_order_count, 0);
            assert_eq!(flip_maker.usdc_balance_micro, 0);
            assert_eq!(flip_maker.perp_positions[mp].base_lots, 10);

            // (2b) 0x41 Perp DFBA with `base_taker_fee_bps == 0`:
            //      Seller holds +10 Long @ $230 (mark $200 -> -$300 realized loss on sell) + 4,000 YES shares,
            //      0 SOL/JitoSOL, $0 USDC. Even with 0 fee, 0x41 DFBA MUST skip/reject the match!
            let mut pm0 = *perp_mkt;
            let mut ps0 = *perp_slab;
            pm0.base_taker_fee_bps = 0;
            pm0.open_interest_lots = 100;
            let mut dfba_seller = alloc_zeroed_pod::<MarginAccount>();
            dfba_seller.set_margin_key_prefix(0x9902_0003);
            dfba_seller.usdc_balance_micro = 0;
            let sos = dfba_seller.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
            dfba_seller.outcome_positions[sos].yes_lots = 1_000;
            dfba_seller.outcome_positions[sos].no_lots = 1_000; // $1,000 outcome equity ($0 binary req -> sh >> 10_000!), 0 SOL/JitoSOL
            let sp = dfba_seller.find_or_alloc_perp_slot(93, 0).unwrap();
            dfba_seller.perp_positions[sp].base_lots = 10;
            dfba_seller.perp_positions[sp].quote_entry_micro_usdc = -2_300_000_000;
            dfba_seller.perp_positions[sp].cached_mark_price_q64 =
                AlignedI128::from_i128(200_000_000i128 << 64);
            dfba_seller.perp_positions[sp].oi_mult_init_bps = 10_000;
            dfba_seller.perp_positions[sp].oi_mult_maint_bps = 10_000;
            dfba_seller.sync_active_masks();

            let mut dfba_buyer = alloc_zeroed_pod::<MarginAccount>();
            dfba_buyer.set_margin_key_prefix(0x9902_0004);
            dfba_buyer.usdc_balance_micro = 50_000_000_000;

            let encode_h = |a: &HybridTradeArgs| -> [u8; 13] {
                let mut b = [0u8; 13];
                b[0] = a.side;
                b[1] = a.is_no;
                let lp = a.limit_price_bps;
                let ml = a.max_lots;
                b[2..4].copy_from_slice(&lp.to_le_bytes());
                b[4..12].copy_from_slice(&ml.to_le_bytes());
                b[12] = a.tif;
                b
            };
            let mut p41 = [0u8; 3 + 26];
            p41[2] = 2;
            p41[3..16].copy_from_slice(&encode_h(&HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: tick_200,
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            }));
            p41[16..29].copy_from_slice(&encode_h(&HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: tick_200,
                max_lots: 10,
                tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL,
            }));
            let mut mrefs0 = [&mut *dfba_seller];
            let res_dfba0 = batch_update_market_with_markets_and_auth(
                &global,
                now_ts + 5,
                &mut pm0,
                &mut ps0,
                &mut dfba_buyer,
                &mut mrefs0,
                &[&*bin_mkt],
                &p41,
                0b11,
            )
            .unwrap();
            assert_eq!(
                res_dfba0.total_filled_lots, 0,
                "[G3.7-P1-2] 0x41 zero-fee Perp DFBA must NOT settle seller into unbacked negative USDC!"
            );
            assert_eq!(dfba_seller.usdc_balance_micro, 0);
            assert_eq!(dfba_seller.perp_positions[sp].base_lots, 10);
        }

        // ------------------------------------------------------------------
        // 3. `[G3.7-P2-1]`: 100% JitoSOL Trader in `init < 1.0 < maint` Band
        //    Cleanly De-Risks via 0x40 & 0x41 Binary Sell, While Buy Rejects!
        // ------------------------------------------------------------------
        {
            // SOL drops 6%: $200 -> $188.
            // Trader holds 1 JitoSOL ($188): init backing = 188 * 0.996 * 0.995 * 0.88 = ~$163.95;
            // maint backing = 188 * 0.996 * 0.995 * 0.94 = ~$175.13.
            // Trader has usdc = -$170 (so net_spot_init < 0 < net_spot_maint!) + 340 YES shares @ 50% ($170).
            let mut g_dip = *global;
            g_dip.group_spot_price_q64[0] = AlignedI128::from_i128(188_000_000i128 << 64);

            let mut bm = *bin_mkt;
            bm.amm_l_eff_q64 = AlignedI128::from_i128(0); // pure CLOB / DFBA
            let mut bs = *bin_slab;

            let mut trader = alloc_zeroed_pod::<MarginAccount>();
            trader.set_margin_key_prefix(0x9903_0001);
            trader.jitosol_lamports = 1_000_000_000; // 1 JitoSOL
            trader.usdc_balance_micro = -170_000_000;
            let ts = trader.find_or_alloc_outcome_slot(&bm).unwrap();
            trader.outcome_positions[ts].yes_lots = 340;
            trader.sync_active_masks();

            assert!(
                conservative_net_spot_collateral_micro(
                    &g_dip,
                    trader.usdc_balance_micro,
                    0,
                    trader.jitosol_lamports,
                    false
                ) < 0,
                "setup sanity: net_spot_init must be < 0"
            );
            assert!(
                conservative_net_spot_collateral_micro(
                    &g_dip,
                    trader.usdc_balance_micro,
                    0,
                    trader.jitosol_lamports,
                    true
                ) > 0,
                "setup sanity: net_spot_maint must be > 0"
            );

            // Maker rests Buy 100 YES @ 50% and Sell 100 YES @ 50%
            let mut mm = alloc_zeroed_pod::<MarginAccount>();
            mm.set_margin_key_prefix(0x9903_0002);
            mm.usdc_balance_micro = 500_000_000;
            let ms = mm.find_or_alloc_outcome_slot(&bm).unwrap();
            mm.outcome_positions[ms].yes_lots = 200;
            mm.sync_active_masks();
            place_maker_order(
                &g_dip,
                now_ts + 5,
                &mut bm,
                &mut bs,
                &mut mm,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 5_000,
                    qty_lots: 100,
                    client_id: 99031,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
            place_maker_order(
                &g_dip,
                now_ts + 5,
                &mut bm,
                &mut bs,
                &mut mm,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 5_100,
                    qty_lots: 100,
                    client_id: 99032,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();

            // (3a) Additional 0x40 Buy 20 YES worsens effective_usdc -> MUST REJECT!
            {
                let mut mrefs = [&mut *mm];
                let res_buy = execute_hybrid_trade_with_markets(
                    &g_dip,
                    now_ts + 5,
                    &mut bm,
                    &mut bs,
                    &mut trader,
                    &mut mrefs,
                    &[],
                    &HybridTradeArgs {
                        side: 1,
                        is_no: 0,
                        limit_price_bps: 5_100,
                        max_lots: 20,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                );
                assert_eq!(
                    res_buy.err(),
                    Some(MeridianError::InsufficientMargin),
                    "[G3.7-P2-1] Additional Buy YES worsening effective_usdc in init<1<maint band MUST reject!"
                );
            }

            // (3b) Debt-reducing 0x40 Sell 20 YES improves effective_usdc (-$170 -> -$160.005) & lowers req -> MUST SUCCEED!
            {
                let pre_usdc = trader.usdc_balance_micro;
                let mut mrefs = [&mut *mm];
                let sum_sell = execute_hybrid_trade_with_markets(
                    &g_dip,
                    now_ts + 5,
                    &mut bm,
                    &mut bs,
                    &mut trader,
                    &mut mrefs,
                    &[],
                    &HybridTradeArgs {
                        side: 0,
                        is_no: 0,
                        limit_price_bps: 5_000,
                        max_lots: 20,
                        tif: TIF_IMMEDIATE_OR_CANCEL,
                    },
                )
                .unwrap();
                assert_eq!(
                    sum_sell.total_filled_lots, 20,
                    "[G3.7-P2-1] 0x40 debt-reducing Sell 20 YES MUST succeed!"
                );
                assert!(trader.usdc_balance_micro > pre_usdc);
            }

            // (3c) Debt-reducing 0x41 Binary DFBA Sell 10 YES while still in init<1<maint band -> MUST SUCCEED!
            {
                // Push debt slightly deeper so trader is still in init<1<maint before 0x41 sell
                trader.usdc_balance_micro = -168_000_000;
                assert!(
                    conservative_net_spot_collateral_micro(
                        &g_dip,
                        trader.usdc_balance_micro,
                        0,
                        trader.jitosol_lamports,
                        false
                    ) < 0
                );
                let mut bm_d = *bin_mkt;
                bm_d.amm_l_eff_q64 = AlignedI128::from_i128(0);
                let mut bs_d = *bin_slab;
                let mut buyer_d = alloc_zeroed_pod::<MarginAccount>();
                buyer_d.set_margin_key_prefix(0x9903_0003);
                buyer_d.usdc_balance_micro = 500_000_000;

                let encode_h = |a: &HybridTradeArgs| -> [u8; 13] {
                    let mut b = [0u8; 13];
                    b[0] = a.side;
                    b[1] = a.is_no;
                    let lp = a.limit_price_bps;
                    let ml = a.max_lots;
                    b[2..4].copy_from_slice(&lp.to_le_bytes());
                    b[4..12].copy_from_slice(&ml.to_le_bytes());
                    b[12] = a.tif;
                    b
                };
                let mut p41 = [0u8; 3 + 26];
                p41[2] = 2;
                p41[3..16].copy_from_slice(&encode_h(&HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 5_000,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                }));
                p41[16..29].copy_from_slice(&encode_h(&HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: 5_000,
                    max_lots: 10,
                    tif: (1 << 4) | TIF_IMMEDIATE_OR_CANCEL,
                }));
                let mut mrefs_d = [&mut *trader];
                let sum_d = batch_update_market_with_markets_and_auth(
                    &g_dip,
                    now_ts + 5,
                    &mut bm_d,
                    &mut bs_d,
                    &mut buyer_d,
                    &mut mrefs_d,
                    &[],
                    &p41,
                    0b11,
                )
                .unwrap();
                assert_eq!(
                    sum_d.total_filled_lots, 10,
                    "[G3.7-P2-1] 0x41 Binary DFBA debt-reducing Sell 10 YES MUST succeed!"
                );
                assert!(trader.usdc_balance_micro > -168_000_000);
            }
        }

        // ------------------------------------------------------------------
        // 4. `[G3.7-Obs-1]`: 0x31 `provide_pm_amm_liquidity_with_markets` 80% borrow cap parity
        // ------------------------------------------------------------------
        {
            let mut g_zero = *global;
            g_zero.set_protocol_usdc_float_cents(0);
            let mut mkt = *bin_mkt;
            mkt.amm_total_lp_shares = 1_000;
            let mut lp = alloc_zeroed_pod::<MarginAccount>();
            lp.set_margin_key_prefix(0x9904_0001);
            lp.usdc_balance_micro = 160_000_000;
            lp.jitosol_lamports = 10_000_000_000; // spot-backed, but float == 0!
            let cpi = lp.find_or_alloc_perp_slot(92, 0).unwrap();
            lp.set_contingent_perp_slot(cpi, true);
            lp.perp_positions[cpi].realized_pnl_micro = -150_000_000; // pre_eff = +$10 -> debiting ~$40 pushes debt to ~$30!
            lp.sync_active_masks();
            let mut lp_pos = alloc_zeroed_pod::<LpPosition>();
            lp_pos.owner = [99u8; 32];
            lp_pos.vault_or_market = [10u8; 32];
            let res_31 = provide_pm_amm_liquidity_with_markets(
                Some(&g_zero),
                now_ts + 5,
                &mut mkt,
                &mut lp,
                &mut lp_pos,
                &[&*cp_mkt],
                &PmAmmLpArgs {
                    is_deposit: 1,
                    share_amount: 100,
                },
            );
            assert_eq!(
                res_31.err(),
                Some(MeridianError::InsufficientVaultLiquidity),
                "[G3.7-Obs-1] 0x31 core must enforce 80% borrow cap delta parity with SBF!"
            );
            assert_eq!(lp.usdc_balance_micro, 160_000_000);
        }
    }

    fn gate3_8_global_args(init_sol_r: u16, maint_sol_r: u16) -> InitGlobalArgs {
        InitGlobalArgs {
            usdc_mint: [3u8; 32],
            jitosol_mint: [4u8; 32],
            jito_stake_pool: [6u8; 32],
            insurance_vault: [7u8; 32],
            pyth_lazer_storage: [5u8; 32],
            dcr_council_merkle_root: [8u8; 32],
            group_spot_micro_usdc: [200_000_000, 90_000_000_000, 4_000_000_000],
            group_maint_radius_bps: [maint_sol_r, 250, 250],
            group_init_radius_bps: [init_sol_r, 600, 600],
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

    #[test]
    fn test_gate3_8a_inv1_or_pm_amm_asymmetric_fee_and_0x31_ghost_drain_seal() {
        use crate::clearing::{provide_pm_amm_liquidity_with_markets, sync_market_amm_decay};
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{init_global_config, init_market_and_slab, sync_pyth_lazer_and_jito};
        use crate::payloads::{HybridTradeArgs, InitMarketArgs, PmAmmLpArgs};
        use crate::state::{
            COMPARE_GREATER_OR_EQUAL, INSTRUMENT_BINARY_OUTCOME, OR_FLAG_ASYM_FEE_ENABLED,
            OR_FLAG_ENABLED, RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH,
        };
        use meridian_math::ONE_Q64;

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(800, 300),
        )
        .unwrap();

        // 1. Parametric Binary gets OR + ASYM; DCR Binary gets ASYM only (`OR_FLAG_ENABLED == 0`)
        let mut param_mkt = alloc_zeroed_pod::<MarketState>();
        let mut param_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut param_mkt,
            &mut param_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 3_600,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 10_000,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0x11; 32],
            },
        )
        .unwrap();
        assert_ne!(param_mkt.or_flags() & OR_FLAG_ENABLED, 0);
        assert_ne!(param_mkt.or_flags() & OR_FLAG_ASYM_FEE_ENABLED, 0);

        let mut dcr_mkt = alloc_zeroed_pod::<MarketState>();
        let mut dcr_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut dcr_mkt,
            &mut dcr_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 5_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x22; 32],
            },
        )
        .unwrap();
        assert_eq!(dcr_mkt.or_flags() & OR_FLAG_ENABLED, 0);
        assert_ne!(dcr_mkt.or_flags() & OR_FLAG_ASYM_FEE_ENABLED, 0);

        // 2. Extreme spot crash ($200 -> $40) at tau = 60s recenters OR-pm-AMM via 0x02 with exact 0-ULP epoch decay parity!
        let mut clone_1step = *param_mkt;
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut param_mkt,
            Some(&mut param_slab),
            ((now_ts + 3_540) as u64) * 1_000_000,
            40_000_000,
            10,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        // Second 0x02 at same ts (`now_ts + 3_540`) with spot jump ($40 -> $35) MUST NOT mutate (x, y, L) at all!
        let x_after_decay = param_mkt.amm_yes_reserve_q64.to_i128();
        let y_after_decay = param_mkt.amm_no_reserve_q64.to_i128();
        let l_after_decay = param_mkt.amm_l_eff_q64.to_i128();
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut param_mkt,
            Some(&mut param_slab),
            ((now_ts + 3_540) as u64) * 1_000_000,
            35_000_000,
            10,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!(param_mkt.amm_yes_reserve_q64.to_i128(), x_after_decay);
        assert_eq!(param_mkt.amm_no_reserve_q64.to_i128(), y_after_decay);
        assert_eq!(param_mkt.amm_l_eff_q64.to_i128(), l_after_decay);
        assert!(
            param_mkt.or_z_offset_q64() < 0,
            "Crash below strike must shift delta < 0"
        );
        assert!(
            ((param_mkt.mark_price_q64.to_i128() * 10_000) >> 64) < 50,
            "Extreme OTM crash at tau=60s must price YES near 0%!"
        );
        // 0-ULP multi-step decay parity across 0x02 recenter!
        sync_market_amm_decay(&mut param_mkt, now_ts + 3_540);
        sync_market_amm_decay(&mut clone_1step, now_ts + 3_540);
        assert_eq!(
            param_mkt.amm_yes_reserve_q64.to_i128(),
            clone_1step.amm_yes_reserve_q64.to_i128(),
            "0x02 OR-pm-AMM recenter must preserve 0-ULP epoch decay parity!"
        );

        // 3. Asymmetric fee: skew-increasing swap pays strictly more fee than skew-reducing swap; round-trip < 0 PnL
        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x3801_0001);
        trader.usdc_balance_micro = 100_000_000_000;
        let usdc_before = trader.usdc_balance_micro;
        let buy_sum = execute_hybrid_trade(
            &global,
            now_ts + 10,
            &mut dcr_mkt,
            &mut dcr_slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_900,
                max_lots: 1_000,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(buy_sum.amm_filled_lots, 1_000);
        let sell_sum = execute_hybrid_trade(
            &global,
            now_ts + 11,
            &mut dcr_mkt,
            &mut dcr_slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: 100,
                max_lots: 1_000,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(sell_sum.amm_filled_lots, 1_000);
        let buy_fee = buy_sum.protocol_fee_micro_usdc + buy_sum.maker_rebate_micro_usdc;
        let sell_fee = sell_sum.protocol_fee_micro_usdc + sell_sum.maker_rebate_micro_usdc;
        assert!(
            sell_fee < buy_fee,
            "Skew-reducing rebalance sell fee ({sell_fee}) must be strictly lower than skew-increasing buy fee ({buy_fee})!"
        );
        assert!(
            trader.usdc_balance_micro < usdc_before,
            "Round-trip swap must strictly lose money for trader!"
        );

        // 4. [P0-OR-1] 0x31 Ghost-Reserve Drain Seal: final LP exit zeroes reserves; subsequent deposit rejected!
        let mut lp = alloc_zeroed_pod::<MarginAccount>();
        lp.set_margin_key_prefix(0x3801_0002);
        lp.usdc_balance_micro = 50_000_000_000;
        let mut lp_pos = alloc_zeroed_pod::<LpPosition>();
        lp_pos.owner = [2u8; 32];
        lp_pos.vault_or_market = [20u8; 32];
        let all_shares = dcr_mkt.amm_total_lp_shares;
        lp_pos.lp_shares = all_shares; // Owner of 100% of shares
        provide_pm_amm_liquidity_with_markets(
            Some(&global),
            now_ts + 20,
            &mut dcr_mkt,
            &mut lp,
            &mut lp_pos,
            &[],
            &PmAmmLpArgs {
                is_deposit: 0,
                share_amount: all_shares,
            },
        )
        .unwrap();
        assert_eq!(dcr_mkt.amm_total_lp_shares, 0);
        assert_eq!(dcr_mkt.amm_yes_reserve_q64.to_i128(), 0);
        assert_eq!(dcr_mkt.amm_no_reserve_q64.to_i128(), 0);
        assert_eq!(dcr_mkt.amm_l_eff_q64.to_i128(), 0);
        assert_eq!(dcr_mkt.or_z_offset_q64(), 0);
        let ghost_dep = provide_pm_amm_liquidity_with_markets(
            Some(&global),
            now_ts + 21,
            &mut dcr_mkt,
            &mut lp,
            &mut lp_pos,
            &[],
            &PmAmmLpArgs {
                is_deposit: 1,
                share_amount: 100,
            },
        );
        assert!(
            ghost_dep.is_err(),
            "[P0-OR-1] Depositing into an emptied pm-AMM pool (total_lp_shares == 0) MUST fail!"
        );
        let _ = ONE_Q64;
    }

    #[test]
    fn test_gate3_8a_inv2_simplex_pm_amm_dual_direction_resolution_and_bans() {
        use crate::clearing::{
            convert_neg_risk_simplex, provide_pm_amm_liquidity_with_markets,
            redeem_resolved_outcome,
        };
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{
            finalize_dcr_resolution_with_anchor, init_global_config,
            init_market_and_slab_with_extensions, submit_dcr_fast_track_with_markets,
        };
        use crate::payloads::{
            ConvertNegRiskSimplexArgs, DcrProposeArgs, FinalizeDcrArgs, HybridTradeArgs,
            InitMarketArgs, PmAmmLpArgs, RedeemArgs, SimplexMarketInitExt,
        };
        use crate::state::{
            DCR_STATE_FAST_TRACK_PENDING, INSTRUMENT_BINARY_OUTCOME, OR_FLAG_ASYM_FEE_ENABLED,
            OR_FLAG_ENABLED, RESOLUTION_NON_PARAMETRIC_DCR,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let tee_keys = [[11u8; 32], [22u8; 32], [33u8; 32], [44u8; 32], [55u8; 32]];
        init_global_config(
            &mut global,
            [1u8; 32],
            tee_keys,
            now_ts,
            &gate3_8_global_args(800, 300),
        )
        .unwrap();

        // Init N=4 Simplex group (ids 10..14, each 25% initial prob, L=5_000)
        let mut mkts = [
            alloc_zeroed_pod::<MarketState>(),
            alloc_zeroed_pod::<MarketState>(),
            alloc_zeroed_pod::<MarketState>(),
            alloc_zeroed_pod::<MarketState>(),
        ];
        let mut slabs = [
            alloc_zeroed_pod::<OrderbookSlab>(),
            alloc_zeroed_pod::<OrderbookSlab>(),
            alloc_zeroed_pod::<OrderbookSlab>(),
            alloc_zeroed_pod::<OrderbookSlab>(),
        ];
        let mut expected_usdc: i128 = 0;
        for i in 0..4usize {
            init_market_and_slab_with_extensions(
                &mut global,
                &mut mkts[i],
                &mut slabs[i],
                [(10 + i) as u8; 32],
                [(20 + i) as u8; 32],
                [(30 + i) as u8; 32],
                [0u8; 32],
                now_ts,
                &InitMarketArgs {
                    market_id: (10 + i) as u16,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 255,
                    resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                    comparison_op: 0,
                    bump: 253,
                    vault_bump: 252,
                    slab_bump: 251,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 0,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: -2,
                    amm_f_base_bps: 15,
                    init_mark_prob_or_price_bps: 2_500,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: now_ts + 86_400,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 5_000,
                    init_d_eff_micro_usdc: 50_000_000_000,
                    resolution_spec_hash: [(0xA0 + i) as u8; 32],
                },
                None,
                Some(SimplexMarketInitExt {
                    simplex_group_id: 7,
                    simplex_n_outcomes: 4,
                    simplex_outcome_idx: i as u8,
                    simplex_anchor_market_id: 10,
                }),
                None,
                None,
            )
            .unwrap();
            assert_eq!(mkts[i].or_flags() & OR_FLAG_ENABLED, 0);
            assert_ne!(mkts[i].or_flags() & OR_FLAG_ASYM_FEE_ENABLED, 0);
            expected_usdc += mkts[i].net_vault_usdc_micro() as i128;
        }

        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x3802_0001);
        trader.owner = [1u8; 32];
        trader.usdc_balance_micro = 50_000_000_000;
        expected_usdc += trader.usdc_balance_micro as i128;

        let mut keeper = alloc_zeroed_pod::<MarginAccount>();
        keeper.set_margin_key_prefix(0x3802_0002);
        keeper.owner = [2u8; 32];
        keeper.usdc_balance_micro = 10_000_000_000;
        expected_usdc += keeper.usdc_balance_micro as i128;

        let check_conservation =
            |mkts: &[Box<MarketState>; 4], t: &MarginAccount, k: &MarginAccount, exp: i128| {
                let total = mkts
                    .iter()
                    .map(|m| m.net_vault_usdc_micro() as i128)
                    .sum::<i128>()
                    + (t.usdc_balance_micro as i128)
                    + (k.usdc_balance_micro as i128);
                assert_eq!(total, exp, "Simplex conservation drift != 0!");
            };

        // 1. Skew leg 0 UP (`sum P_i > 1.0`) -> 0x45 Q_net > 0!
        execute_hybrid_trade(
            &global,
            now_ts + 10,
            &mut mkts[0],
            &mut slabs[0],
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 9_900,
                max_lots: 3_000,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        {
            let [m0, m1, m2, m3] = &mut mkts;
            let mut refs = [&mut **m0, &mut **m1, &mut **m2, &mut **m3];
            let sum_pos = convert_neg_risk_simplex(
                &global,
                now_ts + 15,
                &mut refs,
                &mut keeper,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 7,
                    n_outcomes: 4,
                    max_q_lots: 10_000,
                    min_surplus_micro_usdc: 1,
                },
            )
            .unwrap();
            assert!(
                sum_pos.is_mint_and_sell
                    && sum_pos.q_lots > 0
                    && sum_pos.surplus_micro_usdc > 0
                    && sum_pos.keeper_tip_micro_usdc > 0
            );
            assert!(refs[0].simplex_net_complete_sets_lots() > 0);
            let prob_sum: i128 = refs
                .iter()
                .map(|m| (m.mark_price_q64.to_i128() * 10_000) >> 64)
                .sum();
            assert!(
                (prob_sum - 10_000).abs() < 250,
                "Post-0x45 probability sum must snap tightly near 10_000 bps (got {prob_sum})"
            );
        }
        check_conservation(&mkts, &trader, &keeper, expected_usdc);

        // 2. Skew leg 1 & leg 2 DOWN (`Buy NO` -> `sum P_i < 1.0`) -> 0x45 Q_net decreases / flips negative!
        {
            let [m0, m1, m2, _] = &mut mkts;
            let [_, s1, s2, _] = &mut slabs;
            crate::hybrid_router::execute_hybrid_trade_with_markets(
                &global,
                now_ts + 20,
                m1,
                s1,
                &mut trader,
                &mut [],
                &[&**m0],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 1,
                    limit_price_bps: 9_900,
                    max_lots: 4_000,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            crate::hybrid_router::execute_hybrid_trade_with_markets(
                &global,
                now_ts + 21,
                m2,
                s2,
                &mut trader,
                &mut [],
                &[&**m0, &**m1],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 1,
                    limit_price_bps: 9_900,
                    max_lots: 4_000,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        {
            let [m0, m1, m2, m3] = &mut mkts;
            let mut refs = [&mut **m0, &mut **m1, &mut **m2, &mut **m3];
            let q_before = refs[0].simplex_net_complete_sets_lots();
            let sum_neg = convert_neg_risk_simplex(
                &global,
                now_ts + 25,
                &mut refs,
                &mut keeper,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 7,
                    n_outcomes: 4,
                    max_q_lots: 20_000,
                    min_surplus_micro_usdc: 1,
                },
            )
            .unwrap();
            assert!(
                !sum_neg.is_mint_and_sell && sum_neg.q_lots > 0 && sum_neg.surplus_micro_usdc > 0
            );
            assert!(refs[0].simplex_net_complete_sets_lots() < q_before);
        }
        check_conservation(&mkts, &trader, &keeper, expected_usdc);

        // 3. Reject 0x45 if any leg is DCR_STATE_FAST_TRACK_PENDING (`[P0-SIM-2]`)
        mkts[3].dcr_state = DCR_STATE_FAST_TRACK_PENDING;
        {
            let [m0, m1, m2, m3] = &mut mkts;
            let mut refs = [&mut **m0, &mut **m1, &mut **m2, &mut **m3];
            assert!(convert_neg_risk_simplex(
                &global,
                now_ts + 26,
                &mut refs,
                &mut keeper,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: 7,
                    n_outcomes: 4,
                    max_q_lots: 10_000,
                    min_surplus_micro_usdc: 0,
                },
            )
            .is_err());
        }
        mkts[3].dcr_state = 0;

        // 4. Resolution (`0x21`/`0x23`): 5000 VOID banned, Double-YES banned, All-NO banned, Winner=0 + Losers=1..3 + 0x43 + 0x31 conserve exact 0 drift!
        let make_dcr_ix = |mkt_pk: [u8; 32], spec: [u8; 32], out_bps: u16| -> Vec<u8> {
            let mut msg = [0u8; 122];
            msg[0..16].copy_from_slice(b"MERIDIAN_DCR_V1\0");
            msg[16..48].copy_from_slice(&mkt_pk);
            msg[48..80].copy_from_slice(&spec);
            msg[80..112].copy_from_slice(&[0x77; 32]);
            msg[112..120].copy_from_slice(&(now_ts + 30).to_le_bytes());
            msg[120..122].copy_from_slice(&out_bps.to_le_bytes());
            let mut buf = vec![0u8; 2 + 3 * 14 + 3 * 32 + 3 * 64 + 122];
            buf[0] = 3;
            buf[1] = 0;
            let pks_off = 2 + 3 * 14;
            let sigs_off = pks_off + 3 * 32;
            let msg_off = sigs_off + 3 * 64;
            for k in 0..3usize {
                let h = 2 + k * 14;
                buf[h..h + 2].copy_from_slice(&((sigs_off + k * 64) as u16).to_le_bytes());
                buf[h + 2..h + 4].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[h + 4..h + 6].copy_from_slice(&((pks_off + k * 32) as u16).to_le_bytes());
                buf[h + 6..h + 8].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[h + 8..h + 10].copy_from_slice(&(msg_off as u16).to_le_bytes());
                buf[h + 10..h + 12].copy_from_slice(&(122u16).to_le_bytes());
                buf[h + 12..h + 14].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[pks_off + k * 32..pks_off + (k + 1) * 32].copy_from_slice(&tee_keys[k]);
                buf[sigs_off + k * 64..sigs_off + (k + 1) * 64]
                    .copy_from_slice(&[(k + 1) as u8; 64]);
            }
            buf[msg_off..msg_off + 122].copy_from_slice(&msg);
            buf
        };
        // 5000 bps VOID MUST be banned on Simplex legs
        let ix_void = make_dcr_ix([10u8; 32], [0xA0; 32], 5_000);
        assert_eq!(
            submit_dcr_fast_track_with_markets(
                &global,
                &mut mkts[0],
                &mut keeper,
                [2u8; 32],
                &[10u8; 32],
                &ix_void,
                &[],
                now_ts + 30,
                &DcrProposeArgs {
                    outcome_bps: 5_000,
                    ed25519_ix_idx: 0,
                    evidence_hash: [0x77; 32],
                },
            )
            .err(),
            Some(MeridianError::InvalidLeverageParameters)
        );

        // Resolve leg 0 = YES (10_000)
        let ix_win0 = make_dcr_ix([10u8; 32], [0xA0; 32], 10_000);
        submit_dcr_fast_track_with_markets(
            &global,
            &mut mkts[0],
            &mut keeper,
            [2u8; 32],
            &[10u8; 32],
            &ix_win0,
            &[],
            now_ts + 30,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0x77; 32],
            },
        )
        .unwrap();
        finalize_dcr_resolution_with_anchor(
            &mut mkts[0],
            None,
            &mut keeper,
            now_ts + 1_000,
            &FinalizeDcrArgs {
                mode: 0,
                ed25519_ix_idx: 0,
            },
        )
        .unwrap();
        check_conservation(&mkts, &trader, &keeper, expected_usdc);

        // Double-YES on leg 1 MUST be rejected by anchor winner lock!
        let ix_win1 = make_dcr_ix([11u8; 32], [0xA1; 32], 10_000);
        submit_dcr_fast_track_with_markets(
            &global,
            &mut mkts[1],
            &mut keeper,
            [2u8; 32],
            &[11u8; 32],
            &ix_win1,
            &[],
            now_ts + 1_010,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0x77; 32],
            },
        )
        .unwrap();
        {
            let [m0, m1, _, _] = &mut mkts;
            assert!(finalize_dcr_resolution_with_anchor(
                m1,
                Some(m0),
                &mut keeper,
                now_ts + 2_000,
                &FinalizeDcrArgs {
                    mode: 0,
                    ed25519_ix_idx: 0,
                },
            )
            .is_err());
        }
        // Reset leg 1 to resolve NO (0), along with legs 2 & 3 = NO (0)
        mkts[1].dcr_state = 0;
        mkts[1].proposer_bond_micro_usdc = 0;
        mkts[1].bond_in_margin = 0;
        keeper.usdc_balance_micro += 5_000_000_000;
        for leg in 1..4usize {
            let ix_no = make_dcr_ix([(10 + leg) as u8; 32], [(0xA0 + leg) as u8; 32], 0);
            submit_dcr_fast_track_with_markets(
                &global,
                &mut mkts[leg],
                &mut keeper,
                [2u8; 32],
                &[(10 + leg) as u8; 32],
                &ix_no,
                &[],
                now_ts + 2_010,
                &DcrProposeArgs {
                    outcome_bps: 0,
                    ed25519_ix_idx: 0,
                    evidence_hash: [0x77; 32],
                },
            )
            .unwrap();
            let (left, right) = mkts.split_at_mut(leg);
            finalize_dcr_resolution_with_anchor(
                &mut right[0],
                Some(&mut left[0]),
                &mut keeper,
                now_ts + 3_000,
                &FinalizeDcrArgs {
                    mode: 0,
                    ed25519_ix_idx: 0,
                },
            )
            .unwrap();
        }
        assert_eq!(
            mkts[0].simplex_net_complete_sets_lots(),
            0,
            "Anchor Q_net must settle cleanly to 0!"
        );
        // Trader redeems all 4 legs via 0x43 + LP exits all 4 legs via 0x31 -> exact 0 micro-USDC drift!
        for (leg, leg_mkt) in mkts.iter_mut().enumerate() {
            let _ = redeem_resolved_outcome(
                leg_mkt,
                &mut trader,
                None,
                &RedeemArgs {
                    market_id: (10 + leg) as u16,
                },
            );
            let mut lp_pos = alloc_zeroed_pod::<LpPosition>();
            lp_pos.owner = [2u8; 32];
            lp_pos.vault_or_market = [(10 + leg) as u8; 32];
            let leg_shares = leg_mkt.amm_total_lp_shares;
            lp_pos.lp_shares = leg_shares;
            provide_pm_amm_liquidity_with_markets(
                Some(&global),
                now_ts + 3_010,
                leg_mkt,
                &mut keeper,
                &mut lp_pos,
                &[],
                &PmAmmLpArgs {
                    is_deposit: 0,
                    share_amount: leg_shares,
                },
            )
            .unwrap();
        }
        check_conservation(&mkts, &trader, &keeper, expected_usdc);
    }

    #[test]
    fn test_gate3_8a_inv3_rpi_skew_rebate_and_vrf_cashback_lottery() {
        use crate::hybrid_router::{
            batch_update_market_with_markets_and_auth_and_vrf, compute_cashback_roll_bps,
            execute_hybrid_trade,
        };
        use crate::oracle::{init_global_config, init_market_and_slab};
        use crate::payloads::{
            BatchUpdateHeader, HybridTradeArgs, InitMarketArgs, PlaceMakerArgs, ReduceOrderArgs,
        };
        use crate::slab::{place_maker_order, reduce_order_qty};
        use crate::state::{
            INSTRUMENT_LINEAR_PERP, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY, ORDER_FLAG_RPI,
            RESOLUTION_PERPETUAL,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(800, 300),
        )
        .unwrap();

        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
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

        let mut mm_rpi = alloc_zeroed_pod::<MarginAccount>();
        mm_rpi.set_margin_key_prefix(0x3803_0001);
        mm_rpi.usdc_balance_micro = 50_000_000_000;

        let mut mm_norm = alloc_zeroed_pod::<MarginAccount>();
        mm_norm.set_margin_key_prefix(0x3803_0002);
        mm_norm.usdc_balance_micro = 50_000_000_000;

        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        taker.set_margin_key_prefix(0x3803_0003);
        taker.usdc_balance_micro = 50_000_000_000;

        // Place RPI ask at $200 (qty 5 = $1,000 >= $10) + pegged RPI ask at $199 (-1 tick) + normal ask at $201
        let rpi_slot = place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm_rpi,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 200,
                qty_lots: 5,
                client_id: 101,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let _peg_rpi = place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm_rpi,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 200,
                qty_lots: 5,
                client_id: 102,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: -1,
            },
        )
        .unwrap();
        let _norm_slot = place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm_norm,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 201,
                qty_lots: 10,
                client_id: 103,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // 0x12 ReduceOrderQty must not shrink RPI below $10 (1 lot * $200 = $200 >= $10 ok, but on a $1 binary it would reject; test exact floor check on $1 perp/binary below)
        reduce_order_qty(
            &mut perp,
            &mut slab,
            &mut mm_rpi,
            &ReduceOrderArgs {
                order_slot_idx: rpi_slot,
                new_qty_lots: 4,
            },
        )
        .unwrap();

        // 0x40 skips BOTH pegged RPI ($199) and static RPI ($200) and fills normal ask ($201), funding cashback pool (25% of protocol fee)!
        let expected_usdc: i128 = (mm_rpi.usdc_balance_micro as i128)
            + (mm_norm.usdc_balance_micro as i128)
            + (taker.usdc_balance_micro as i128)
            + (perp.net_vault_usdc_micro() as i128);
        {
            let mut mrefs = [&mut *mm_rpi, &mut *mm_norm];
            let res_40 = execute_hybrid_trade(
                &global,
                now_ts + 5,
                &mut perp,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 201,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(res_40.clob_filled_lots, 10);
            assert_eq!(
                mm_rpi.perp_positions[0].base_lots, 0,
                "0x40 MUST NOT fill RPI maker!"
            );
            assert_eq!(
                mm_norm.perp_positions[0].base_lots, -10,
                "0x40 MUST fill normal ask!"
            );
            assert!(
                perp.cashback_pool_micro_usdc() > 0,
                "Non-contingent Perp OI-increasing fill must fund cashback pool!"
            );
        }

        // Now mm_rpi posts an RPI bid at $195 so taker closes 10 lots AT A LOSS (-$60) via TEE-VRF 0x41!
        // Because mm_rpi opens a fresh long (+10) while taker closes (-10), OI stays neutral -> base fee applies!
        place_maker_order(
            &global,
            now_ts + 6,
            &mut perp,
            &mut slab,
            &mut mm_rpi,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 195,
                qty_lots: 10,
                client_id: 104,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // Find a deterministic 64-byte VRF signature that hits a winning cashback roll (`roll_bps < 350`)
        let mut win_vrf = [0u8; 64];
        for seed in 1u64..10_000 {
            win_vrf[0..8].copy_from_slice(&seed.to_le_bytes());
            if compute_cashback_roll_bps(&win_vrf, taker.margin_key_prefix(), 0) < 350 {
                break;
            }
        }
        assert!(compute_cashback_roll_bps(&win_vrf, taker.margin_key_prefix(), 0) < 350);

        let hdr_b = BatchUpdateHeader {
            n_cancels: 0,
            n_posts: 0,
            n_takes: 1,
        };
        let take_b = HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: 195,
            max_lots: 10,
            tif: TIF_IMMEDIATE_OR_CANCEL,
        };
        let mut p41 = Vec::new();
        p41.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&hdr_b as *const BatchUpdateHeader) as *const u8,
                core::mem::size_of::<BatchUpdateHeader>(),
            )
        });
        p41.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&take_b as *const HybridTradeArgs) as *const u8,
                core::mem::size_of::<HybridTradeArgs>(),
            )
        });

        // First: non-VRF 0x41 MUST skip the RPI bid (0 fills!)
        {
            let mut mrefs = [&mut *mm_rpi, &mut *mm_norm];
            let sum_no_vrf = batch_update_market_with_markets_and_auth_and_vrf(
                &global,
                now_ts + 7,
                &mut perp,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &[],
                &p41,
                0b001,
                None,
            )
            .unwrap();
            assert_eq!(
                sum_no_vrf.total_filled_lots, 0,
                "Non-VRF 0x41 MUST NOT fill RPI bid!"
            );
        }

        // Second: TEE-VRF 0x41 fills the RPI bid AND pays winning losing-trade cashback from `_reserved[36]`!
        let pool_before_vrf = perp.cashback_pool_micro_usdc();
        {
            let mut mrefs = [&mut *mm_rpi, &mut *mm_norm];
            let sum_vrf = batch_update_market_with_markets_and_auth_and_vrf(
                &global,
                now_ts + 8,
                &mut perp,
                &mut slab,
                &mut taker,
                &mut mrefs,
                &[],
                &p41,
                0b001,
                Some(&win_vrf),
            )
            .unwrap();
            assert_eq!(
                sum_vrf.clob_filled_lots, 10,
                "TEE-VRF 0x41 MUST fill RPI bid!"
            );
            assert_eq!(mm_rpi.perp_positions[0].base_lots, 10);
            assert!(
                perp.cashback_pool_micro_usdc() < pool_before_vrf,
                "Winning TEE-VRF cashback roll must pay out from cashback_pool_micro_usdc!"
            );
        }
        // Exact micro-USDC conservation across trader + makers + market (including quote_entry + cashback_pool)!
        let total_after: i128 = (mm_rpi.usdc_balance_micro as i128)
            + (mm_norm.usdc_balance_micro as i128)
            + (taker.usdc_balance_micro as i128)
            + (mm_rpi.perp_positions[0].quote_entry_micro_usdc as i128)
            + (mm_norm.perp_positions[0].quote_entry_micro_usdc as i128)
            + (taker.perp_positions[0].quote_entry_micro_usdc as i128)
            + (perp.net_vault_usdc_micro() as i128);
        assert_eq!(
            total_after, expected_usdc,
            "RPI + Cashback conservation drift != 0!"
        );
    }

    #[test]
    fn test_gate3_8a_inv4_jump_cvar_and_anomaly_cooldown_warmup() {
        use crate::clearing::{
            compute_group_effective_radius_bps, deposit_or_withdraw_margin_with_markets,
            evaluate_margin_account_span_health_with_markets,
        };
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{init_global_config, init_market_and_slab, sync_pyth_lazer_and_jito};
        use crate::payloads::{
            CollateralArgs, HybridTradeArgs, InitMarketArgs, PlaceMakerArgs, ASSET_USDC,
        };
        use crate::slab::place_maker_order;
        use crate::state::{
            COMPARE_GREATER_OR_EQUAL, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
            ORDER_FLAG_POST_ONLY, RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        // 1. Jump-CVaR: Thin $5k strike dumped to 65% crash prob -> IM 10% -> 12%, MM <= 3.75%; Deep $100k strike -> IM 40%, MM <= 3.75%
        let mut thin_bin = alloc_zeroed_pod::<MarketState>();
        let mut thin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut thin_bin,
            &mut thin_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 3_500, // 65% crash prob (`S < $140`)
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 43_200,
                parametric_strike_micro_usdc: 140_000_000, // -30% strike
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 5_000_000_000, // $5,000 thin strike
                resolution_spec_hash: [0x33; 32],
            },
        )
        .unwrap();
        // Unsynced (`index_price_q64 >> 64 == 0`) parametric binary `0x01` seed MUST NOT widen Perp Jump-CVaR!
        assert_eq!(
            compute_group_effective_radius_bps(&global, 0, &[&*thin_bin], now_ts, false),
            1_000
        );
        // Once synced via `0x02` (`index_price_q64 = spot << 64`), Jump-CVaR activates cleanly!
        thin_bin.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);
        let thin_im = compute_group_effective_radius_bps(&global, 0, &[&*thin_bin], now_ts, false);
        let thin_mm = compute_group_effective_radius_bps(&global, 0, &[&*thin_bin], now_ts, true);
        assert_eq!(
            thin_im, 1_200,
            "Thin $5k strike must only raise IM from 10% -> 12%!"
        );
        assert!(
            thin_mm <= 375,
            "MM must be strictly capped <= 1.25 * base_mm (375 bps)!"
        );

        let mut deep_bin = *thin_bin;
        deep_bin.market_id = 2;
        deep_bin.d_eff_micro_usdc = 100_000_000_000; // $100k deep strike
        deep_bin.parametric_strike_q64 = AlignedI128::from_i128(120_000_000i128 << 64); // -40%
        deep_bin.mark_price_q64 = AlignedI128::from_i128((8_500i128 << 64) / 10_000); // 15% crash prob
        let deep_im = compute_group_effective_radius_bps(&global, 0, &[&deep_bin], now_ts, false);
        let deep_mm = compute_group_effective_radius_bps(&global, 0, &[&deep_bin], now_ts, true);
        assert_eq!(deep_im, 4_000, "Deep $100k strike must raise IM to 40%!");
        assert!(
            deep_mm <= 375,
            "Deep crash MM must remain gently capped <= 375 bps!"
        );

        // 2. Anomaly Cooldown: boundary-straddling drip triggers 600s cooldown; close-and-run profit linearly warms 0% -> 50% -> 100%!
        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut p_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut p_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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

        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x3804_0001);
        trader.usdc_balance_micro = 50_000_000_000; // $50,000 principal

        let mut mm = alloc_zeroed_pod::<MarginAccount>();
        mm.set_margin_key_prefix(0x3804_0002);
        mm.usdc_balance_micro = 500_000_000_000;

        // Open 100 Long SOL-PERP @ $200
        place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut p_slab,
            &mut mm,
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
            let mut mrefs = [&mut *mm];
            execute_hybrid_trade(
                &global,
                now_ts + 1,
                &mut perp,
                &mut p_slab,
                &mut trader,
                &mut mrefs,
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

        // Seed anomaly anchor at t=0 ($200), then drip across 5-min boundary (+10% to $220) -> triggers 600s cooldown!
        for (dt, px) in [
            (10i64, 200_000_000u64),
            (240, 204_000_000),
            (270, 209_000_000),
            (300, 214_000_000),
            (330, 220_000_000),
        ] {
            sync_pyth_lazer_and_jito(
                &mut global,
                &mut perp,
                Some(&mut p_slab),
                ((now_ts + dt) as u64) * 1_000_000,
                px,
                10,
                11_800,
                100_000_000_000,
            )
            .unwrap();
        }
        let trig_ts = now_ts + 330;
        assert_eq!(
            perp.anomaly_cooldown_remaining_s(trig_ts),
            600,
            "Boundary-straddling +10% drip must arm 600s anomaly cooldown!"
        );

        // Close-and-run: trader closes 100 lots @ $220 (+$2,000 realized profit)
        let bid_tick = (220 - p_slab.header.base_global_tick) as u16;
        place_maker_order(
            &global,
            trig_ts + 1,
            &mut perp,
            &mut p_slab,
            &mut mm,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: bid_tick,
                qty_lots: 100,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *mm];
            execute_hybrid_trade(
                &global,
                trig_ts + 2,
                &mut perp,
                &mut p_slab,
                &mut trader,
                &mut mrefs,
                &HybridTradeArgs {
                    side: 0,
                    is_no: 0,
                    limit_price_bps: bid_tick,
                    max_lots: 100,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
        }
        assert!(
            trader.is_perp_slot_anomaly_profit(0),
            "Close-and-run must arm bit 4+0!"
        );
        assert_eq!(trader.perp_positions[0].base_lots, 0);
        // Same-market slot reuse preserves bit 4+0, while another market skips slot 0!
        assert_eq!(trader.find_or_alloc_perp_slot(3, 0).unwrap(), 0);
        assert_eq!(trader.find_or_alloc_perp_slot(99, 0).unwrap(), 1);
        assert!(trader.is_perp_slot_anomaly_profit(0));

        // Principal ($49k) IS immediately withdrawable; trying to withdraw full balance (incl. $2k anomaly profit) is BLOCKED at t=0!
        let bal = trader.usdc_balance_micro as u64;
        assert!(deposit_or_withdraw_margin_with_markets(
            trig_ts + 2,
            &global,
            &mut trader,
            &[&*perp],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: bal,
            },
        )
        .is_err());
        // Withdraw principal minus $2,500 -> succeeds immediately!
        deposit_or_withdraw_margin_with_markets(
            trig_ts + 2,
            &global,
            &mut trader,
            &[&*perp],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: bal - 2_500_000_000,
            },
        )
        .unwrap();
        // At t + 300s (50% warmed), ~$1,000 of the $2,000 profit is withdrawable, $2,000 still blocked; at t + 600s, 100% withdrawable and bit cleared!
        let (_, eq_mid, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &trader,
            &[&*perp],
            trig_ts + 300,
            false,
        );
        assert!(
            eq_mid < trader.usdc_balance_micro
                && eq_mid > trader.usdc_balance_micro - 1_500_000_000
        );
        let rem_all = trader.usdc_balance_micro as u64;
        deposit_or_withdraw_margin_with_markets(
            trig_ts + 600,
            &global,
            &mut trader,
            &[&*perp],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: rem_all,
            },
        )
        .unwrap();
        assert_eq!(trader.usdc_balance_micro, 0);
        assert!(!trader.is_perp_slot_anomaly_profit(0));
    }

    #[test]
    fn test_gate3_8a_inv5_rational_market_equations_and_prob_weighted() {
        use crate::clearing::evaluate_margin_account_span_health_with_markets;
        use crate::oracle::{
            init_global_config, init_market_and_slab, init_market_and_slab_with_extensions,
            sync_pyth_lazer_and_jito_with_equation,
        };
        use crate::payloads::{
            ContingentPerpInitExt, InitMarketArgs, MarketEquationInitExt, CONTINGENT_TRIGGER_YES,
        };
        use crate::state::{
            INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP, MARKET_STATUS_RESOLVED,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL,
        };
        use meridian_math::{EQ_OP_PROB_WEIGHTED, EQ_OP_PRODUCT, EQ_OP_RATIO, EQ_OP_SPREAD};

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(800, 300),
        )
        .unwrap();

        // Linked DCR Event Market (P = 0.60)
        let mut evt_mkt = alloc_zeroed_pod::<MarketState>();
        let mut evt_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut evt_mkt,
            &mut evt_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 6_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 5_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x99; 32],
            },
        )
        .unwrap();

        let make_eq_perp = |g: &mut GlobalConfig,
                            id: u16,
                            init_px: u16,
                            cont: Option<ContingentPerpInitExt>,
                            eq: MarketEquationInitExt,
                            evt: Option<&MarketState>| {
            let mut m = alloc_zeroed_pod::<MarketState>();
            let mut s = alloc_zeroed_pod::<OrderbookSlab>();
            init_market_and_slab_with_extensions(
                g,
                &mut m,
                &mut s,
                [id as u8; 32],
                [(id + 40) as u8; 32],
                [(id + 80) as u8; 32],
                [0u8; 32],
                now_ts,
                &InitMarketArgs {
                    market_id: id,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: 253,
                    vault_bump: 252,
                    slab_bump: 251,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: init_px,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 100_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
                cont,
                None,
                Some(eq),
                evt,
            )
            .unwrap();
            (m, s)
        };

        // 1. RATIO: SOL / ETH * 1000 (`$200 / $4000 * 1000 = $50.00`)
        let (mut ratio_m, mut ratio_s) = make_eq_perp(
            &mut global,
            2,
            50,
            Some(ContingentPerpInitExt {
                event_market_id: 1,
                target_perp_market_id: 20,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
            }),
            MarketEquationInitExt {
                feed_b_id: 7,
                eq_op: EQ_OP_RATIO,
                linked_event_mkt_id: 0,
                scale_exp: 3,
            },
            None,
        );
        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut ratio_m,
            Some(&mut ratio_s),
            ((now_ts + 5) as u64) * 1_000_000,
            200_000_000,
            10,
            Some((4_000_000_000, 10)),
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!((ratio_m.mark_price_q64.to_i128() >> 64), 50_000_000);
        // Global SOL spot MUST remain $200, NOT corrupted to $50!
        assert_eq!(
            (global.group_spot_price_q64[0].to_i128() >> 64),
            200_000_000
        );

        // 2. SPREAD: `(S_A - S_B) * 10^0 + $10,000` (`($44,000 - $4,000) + $10,000 = $50,000`)
        let (mut spread_m, mut spread_s) = make_eq_perp(
            &mut global,
            3,
            50_000,
            None,
            MarketEquationInitExt {
                feed_b_id: 7,
                eq_op: EQ_OP_SPREAD,
                linked_event_mkt_id: 10_000,
                scale_exp: 0,
            },
            None,
        );
        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut spread_m,
            Some(&mut spread_s),
            ((now_ts + 5) as u64) * 1_000_000,
            44_000_000_000,
            10,
            Some((4_000_000_000, 10)),
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!((spread_m.mark_price_q64.to_i128() >> 64), 50_000_000_000);

        // 3. PRODUCT (Power Perp SOL^2 / 100 = $400)
        let (mut prod_m, mut prod_s) = make_eq_perp(
            &mut global,
            4,
            400,
            None,
            MarketEquationInitExt {
                feed_b_id: 6,
                eq_op: EQ_OP_PRODUCT,
                linked_event_mkt_id: 0,
                scale_exp: -2,
            },
            None,
        );
        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut prod_m,
            Some(&mut prod_s),
            ((now_ts + 5) as u64) * 1_000_000,
            200_000_000,
            10,
            Some((200_000_000, 10)),
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!((prod_m.mark_price_q64.to_i128() >> 64), 400_000_000);

        // 4. PROB_WEIGHTED (`SOL * P_event`): live pre-0x02 flash-dump evaluation + one-time resolution snap to 0 (`tick 1`)!
        let (mut pw_m, mut pw_s) = make_eq_perp(
            &mut global,
            5,
            120,
            None,
            MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 1,
                scale_exp: 0,
            },
            Some(&evt_mkt),
        );
        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut pw_m,
            Some(&mut pw_s),
            ((now_ts + 5) as u64) * 1_000_000,
            200_000_000,
            10,
            None,
            Some((evt_mkt.mark_price_q64.to_i128(), false)),
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!((pw_m.mark_price_q64.to_i128() >> 64), 120_000_000);

        // Suppose trader is +100 lots long PROB_WEIGHTED @ $120 (`$12k` notional) with $4k USDC,
        // and event probability flash-dumps 60% -> 10% BEFORE 0x02 runs: SPAN MUST immediately price at $20 (`-$10k` loss -> insolvent)!
        let mut t_pw = alloc_zeroed_pod::<MarginAccount>();
        t_pw.set_margin_key_prefix(0x3805_0001);
        t_pw.usdc_balance_micro = 4_000_000_000;
        let idx = t_pw.find_or_alloc_perp_slot(5, 0).unwrap();
        t_pw.perp_positions[idx].base_lots = 100;
        t_pw.perp_positions[idx].quote_entry_micro_usdc = -12_000_000_000;
        t_pw.sync_active_masks();
        evt_mkt.mark_price_q64 = AlignedI128::from_i128((1_000i128 << 64) / 10_000); // 10%
        let (h_dump, eq_dump, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &t_pw,
            &[&*pw_m, &*evt_mkt],
            now_ts + 10,
            true,
        );
        assert_eq!(
            h_dump, 0,
            "[P0-EQ-1] Pre-0x02 flash-dump must immediately mark PROB_WEIGHTED insolvent!"
        );
        assert!(eq_dump < 0);

        // Resolve linked event to NO (`0 bps`) -> 0x02 snaps PROB_WEIGHTED mark to `tick 1` (`1_000_000` micro = $1 or tick_size) and locks one-time snap!
        evt_mkt.market_status = MARKET_STATUS_RESOLVED;
        evt_mkt.resolved_outcome_bps = 0;
        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut pw_m,
            Some(&mut pw_s),
            ((now_ts + 20) as u64) * 1_000_000,
            200_000_000,
            10,
            None,
            Some((0, true)),
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!(
            (pw_m.mark_price_q64.to_i128() >> 64),
            pw_m.tick_size_micro_usdc as i128,
            "Resolved NO PROB_WEIGHTED must snap to tick 1 for clean closes!"
        );
    }

    #[test]
    fn test_gate3_8c_p0_1_prob_weighted_scale_exp_no_double_scaling_and_p2_2_zero_init_reject() {
        use crate::clearing::{
            compute_unwarmed_anomaly_profit_micro,
            evaluate_margin_account_span_health_with_markets, resolve_perp_mark_micro,
        };
        use crate::oracle::{
            init_global_config, init_market_and_slab, init_market_and_slab_with_extensions,
            sync_pyth_lazer_and_jito_with_equation,
        };
        use crate::payloads::{InitMarketArgs, MarketEquationInitExt};
        use crate::state::{
            COMPARE_GREATER_OR_EQUAL, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
            RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL,
        };
        use meridian_math::{EQ_OP_PROB_WEIGHTED, EQ_OP_RATIO};

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut evt_mkt = alloc_zeroed_pod::<MarketState>();
        let mut evt_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut evt_mkt,
            &mut evt_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000, // 50%
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 5_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x11; 32],
            },
        )
        .unwrap();

        // [P2-2]: Equation Perp with init_mark_prob_or_price_bps == 0 MUST be rejected!
        {
            let mut bad_m = alloc_zeroed_pod::<MarketState>();
            let mut bad_s = alloc_zeroed_pod::<OrderbookSlab>();
            let err = init_market_and_slab_with_extensions(
                &mut global,
                &mut bad_m,
                &mut bad_s,
                [14u8; 32],
                [15u8; 32],
                [16u8; 32],
                [0u8; 32],
                now_ts,
                &InitMarketArgs {
                    market_id: 99,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: 0,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: 253,
                    vault_bump: 252,
                    slab_bump: 251,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 0,
                    init_mark_prob_or_price_bps: 0,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 100_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
                None,
                None,
                Some(MarketEquationInitExt {
                    feed_b_id: 7,
                    eq_op: EQ_OP_RATIO,
                    linked_event_mkt_id: 0,
                    scale_exp: 3,
                }),
                None,
            )
            .unwrap_err();
            assert_eq!(err, MeridianError::InvalidLeverageParameters);
        }

        // [P0-1]: PROB_WEIGHTED with scale_exp: 2 (`S_A = $2.00`, `10^2 = 100` -> scaled spot = `$200`, P = 50% -> mark = `$100`, NEVER `$10,000`!)
        let mut pw_m = alloc_zeroed_pod::<MarketState>();
        let mut pw_s = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_extensions(
            &mut global,
            &mut pw_m,
            &mut pw_s,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [0u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 2,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100, // $100 initial mark
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 1,
                scale_exp: 2,
            }),
            Some(&evt_mkt),
        )
        .unwrap();

        sync_pyth_lazer_and_jito_with_equation(
            &mut global,
            &mut pw_m,
            Some(&mut pw_s),
            ((now_ts + 5) as u64) * 1_000_000,
            2_000_000, // $2.00 raw spot -> * 10^2 = $200.00 in index_price_q64
            10,
            None,
            Some((evt_mkt.mark_price_q64.to_i128(), false)),
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!(pw_m.index_price_q64.to_i128() >> 64, 200_000_000);
        assert_eq!(pw_m.mark_price_q64.to_i128() >> 64, 100_000_000);

        let resolved =
            resolve_perp_mark_micro(2, pw_m.mark_price_q64, 200_000_000, &[&*pw_m, &*evt_mkt]);
        assert_eq!(
            resolved, 100_000_000,
            "[P0-1] resolve_perp_mark_micro MUST NOT double-scale PROB_WEIGHTED by 10^scale_exp!"
        );

        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x38C1_0001);
        trader.usdc_balance_micro = 2_000_000_000; // $2,000
        let idx = trader.find_or_alloc_perp_slot(2, 0).unwrap();
        trader.perp_positions[idx].base_lots = 10; // +10 lots @ $100 ($1,000 notional)
        trader.perp_positions[idx].quote_entry_micro_usdc = -1_000_000_000;
        trader.sync_active_masks();

        let (h_ok, eq_ok, req_ok, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &trader,
            &[&*pw_m, &*evt_mkt],
            now_ts + 10,
            false,
        );
        assert_eq!(
            eq_ok, 2_000_000_000,
            "[P0-1] Exact $0 uPnL at $100 mark (no 100x inflation!)"
        );
        assert_eq!(
            req_ok, 1_000_000_000,
            "[P0-1] Long binary-corner req = 10 * $100 = $1,000!"
        );
        assert_eq!(h_ok, 20_000);

        // [P2-4b]: Event probability jumps 50% -> 80% BEFORE 0x02 runs during an active anomaly cooldown:
        // compute_unwarmed_anomaly_profit_micro MUST use live $160 mark (+$600 uPnL) instead of stale $100 ($0 uPnL)!
        evt_mkt.mark_price_q64 = AlignedI128::from_i128((8_000i128 << 64) / 10_000);
        pw_m.last_lazer_ts_us = ((now_ts + 10) as u64) * 1_000_000;
        pw_m._reserved[37] = (pw_m._reserved[37] & 0x0000_FFFF_FFFF_FFFF)
            | ((crate::state::ANOMALY_COOLDOWN_SEC as u64) << 48);
        let unwarmed =
            compute_unwarmed_anomaly_profit_micro(&trader, &[&*pw_m, &*evt_mkt], now_ts + 10);
        assert_eq!(
            unwarmed, 600_000_000,
            "[P2-4b] Unwarmed anomaly profit must use live PROB_WEIGHTED mark ($160 -> +$600 uPnL)!"
        );
    }

    #[test]
    fn test_gate3_8c_p0_2_anomaly_cooldown_armed_on_0x20_liquidation_and_0x44_contingent() {
        use crate::clearing::{
            deposit_or_withdraw_margin_with_markets, liquidate_partial_span_with_markets,
            settle_contingent_perp_with_markets_at,
        };
        use crate::oracle::{
            init_global_config, init_market_and_slab, init_market_and_slab_with_extensions,
        };
        use crate::payloads::{
            CollateralArgs, ContingentPerpInitExt, InitMarketArgs, LiquidateArgs,
            SettleContingentPerpArgs, ASSET_USDC, CONTINGENT_TRIGGER_YES,
        };
        use crate::state::{
            LiquidityVault, ANOMALY_COOLDOWN_SEC, COMPARE_GREATER_OR_EQUAL,
            INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP, MARKET_STATUS_RESOLVED,
            RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL, VAULT_KIND_BACKSTOP_MLP,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut perp_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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

        // Arm active 600s anomaly cooldown on `perp` and move mark to $240 (+20% jump)
        perp.mark_price_q64 = AlignedI128::from_i128(240_000_000i128 << 64);
        global.group_spot_price_q64[0] = perp.mark_price_q64;
        perp.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
        perp._reserved[37] =
            (perp._reserved[37] & 0x0000_FFFF_FFFF_FFFF) | ((ANOMALY_COOLDOWN_SEC as u64) << 48);

        // Part A: 0x20 liquidation where liquidator closes existing +50 long @ $200 against insolvent -50 short @ $200
        let mut liquidatee = alloc_zeroed_pod::<MarginAccount>();
        liquidatee.set_margin_key_prefix(0x38C2_0001);
        liquidatee.usdc_balance_micro = 2_100_000_000; // $2,100 vs -$2,000 uPnL = $100 equity < $360 MM (insolvent!)
        let ee_idx = liquidatee.find_or_alloc_perp_slot(1, 0).unwrap();
        liquidatee.perp_positions[ee_idx].base_lots = -50;
        liquidatee.perp_positions[ee_idx].quote_entry_micro_usdc = 10_000_000_000;
        liquidatee.sync_active_masks();

        let mut liquidator = alloc_zeroed_pod::<MarginAccount>();
        liquidator.set_margin_key_prefix(0x38C2_0002);
        liquidator.usdc_balance_micro = 5_000_000_000; // $5,000 principal
        let or_idx = liquidator.find_or_alloc_perp_slot(1, 0).unwrap();
        liquidator.perp_positions[or_idx].base_lots = 50; // +50 long @ $200 -> closing via 0x20 realizes +$2,000 profit!
        liquidator.perp_positions[or_idx].quote_entry_micro_usdc = -10_000_000_000;
        liquidator.sync_active_masks();
        perp.open_interest_lots = 50;

        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        mlp_vault.vault_kind = VAULT_KIND_BACKSTOP_MLP;

        let (_, closed) = liquidate_partial_span_with_markets(
            now_ts,
            &global,
            &mut perp,
            &mut liquidatee,
            &mut liquidator,
            &mut mlp_vault,
            None,
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 50,
            },
        )
        .unwrap();
        assert!(closed > 0);
        assert!(
            liquidator.is_perp_slot_anomaly_profit(or_idx),
            "[P0-2] 0x20 liquidation MUST arm PERP_SLOT_ANOMALY_PROFIT_BIT on profitable liquidator close!"
        );
        // Attempt immediate withdrawal of principal + anomaly profit -> MUST revert InsufficientMargin!
        let withdraw_err = deposit_or_withdraw_margin_with_markets(
            now_ts,
            &global,
            &mut liquidator,
            &[&*perp],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 6_500_000_000, // exceeds $5,000 principal (tries to pull anomaly profit)
            },
        )
        .unwrap_err();
        assert_eq!(withdraw_err, MeridianError::InsufficientMargin);

        // Part B: 0x44 contingent activation netting against opposing position on cooling target_perp!
        let mut evt = alloc_zeroed_pod::<MarketState>();
        let mut evt_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut evt,
            &mut evt_slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 2,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x22; 32],
            },
        )
        .unwrap();
        evt.market_status = MARKET_STATUS_RESOLVED;
        evt.resolved_outcome_bps = 10_000;

        let mut cond = alloc_zeroed_pod::<MarketState>();
        let mut cond_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_extensions(
            &mut global,
            &mut cond,
            &mut cond_slab,
            [40u8; 32],
            [41u8; 32],
            [42u8; 32],
            [43u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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
            Some(ContingentPerpInitExt {
                event_market_id: 2,
                target_perp_market_id: 1,
                trigger_outcome: CONTINGENT_TRIGGER_YES,
            }),
            None,
            None,
            None,
        )
        .unwrap();

        let mut trader44 = alloc_zeroed_pod::<MarginAccount>();
        trader44.set_margin_key_prefix(0x38C2_0003);
        trader44.usdc_balance_micro = 5_000_000_000; // $5,000 principal
        let t_slot = trader44.find_or_alloc_perp_slot(1, 0).unwrap();
        trader44.perp_positions[t_slot].base_lots = 20; // +20 long @ $200
        trader44.perp_positions[t_slot].quote_entry_micro_usdc = -4_000_000_000;
        let c_slot = trader44.find_or_alloc_perp_slot(3, 0).unwrap();
        trader44.set_contingent_perp_slot(c_slot, true);
        trader44.perp_positions[c_slot].base_lots = -20; // -20 contingent short @ $240 -> nets for +$800 realized profit!
        trader44.perp_positions[c_slot].quote_entry_micro_usdc = 4_800_000_000;
        trader44.sync_active_masks();

        let (activated, migrated) = settle_contingent_perp_with_markets_at(
            now_ts,
            &mut cond,
            &evt,
            Some(&mut perp),
            Some(&mut cond_slab),
            &mut trader44,
            &SettleContingentPerpArgs {
                contingent_market_id: 3,
            },
        )
        .unwrap();
        assert!(activated && migrated == -20);
        assert!(
            trader44.is_perp_slot_anomaly_profit(t_slot),
            "[P0-2] 0x44 activation netting profit on cooling target_perp MUST arm PERP_SLOT_ANOMALY_PROFIT_BIT!"
        );
        assert_eq!(
            trader44.perp_positions[t_slot].realized_pnl_micro,
            800_000_000
        );
        // Immediate 0x42 withdrawal of the $800 anomaly profit MUST revert InsufficientMargin!
        let w44_err = deposit_or_withdraw_margin_with_markets(
            now_ts,
            &global,
            &mut trader44,
            &[&*perp],
            &CollateralArgs {
                is_deposit: 0,
                asset_id: ASSET_USDC,
                amount: 5_500_000_000,
            },
        )
        .unwrap_err();
        assert_eq!(w44_err, MeridianError::InsufficientMargin);
    }

    #[test]
    fn test_gate3_8c_p0_3_jump_cvar_gated_strictly_to_initial_margin() {
        use crate::clearing::{
            compute_group_effective_radius_bps, evaluate_margin_account_span_health_with_markets,
            liquidate_partial_span_with_markets,
        };
        use crate::oracle::{init_global_config, init_market_and_slab};
        use crate::payloads::{InitMarketArgs, LiquidateArgs};
        use crate::state::{
            LiquidityVault, COMPARE_GREATER_OR_EQUAL, INSTRUMENT_BINARY_OUTCOME,
            INSTRUMENT_LINEAR_PERP, RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL,
            VAULT_KIND_BACKSTOP_MLP,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut deep_bin = alloc_zeroed_pod::<MarketState>();
        let mut deep_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut deep_bin,
            &mut deep_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 8_500, // 15% crash prob on -40% strike
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 43_200,
                parametric_strike_micro_usdc: 120_000_000,
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0x33; 32],
            },
        )
        .unwrap();
        deep_bin.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);

        let r_im = compute_group_effective_radius_bps(&global, 0, &[&*deep_bin], now_ts, false);
        let r_mm = compute_group_effective_radius_bps(&global, 0, &[&*deep_bin], now_ts, true);
        assert_eq!(
            r_im, 4_000,
            "[P0-3] Initial Margin MUST still enforce Jump-CVaR (40%)!"
        );
        assert_eq!(
            r_mm, 300,
            "[P0-3] Maintenance Margin MUST NEVER be spiked by Jump-CVaR (stays at exact base 300 bps)!"
        );

        // Healthy Perp trader at 3.5% equity ($700 on $20,000 notional):
        // Base MM = 3% ($600 -> healthy!), whereas old 3.75% Jump-CVaR MM ($750) would grief-liquidate!
        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut perp_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 2,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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

        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x38C3_0001);
        trader.usdc_balance_micro = 700_000_000; // $700
        let idx = trader.find_or_alloc_perp_slot(2, 0).unwrap();
        trader.perp_positions[idx].base_lots = 100; // $20,000 notional
        trader.perp_positions[idx].quote_entry_micro_usdc = -20_000_000_000;
        trader.sync_active_masks();

        let (h_mm, _, req_mm, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &trader,
            &[&*perp, &*deep_bin],
            now_ts,
            true,
        );
        assert_eq!(req_mm, 600_000_000);
        assert!(
            h_mm > 10_000,
            "Trader at 3.5% equity MUST stay healthy on Maintenance Margin!"
        );

        let mut attacker = alloc_zeroed_pod::<MarginAccount>();
        attacker.set_margin_key_prefix(0x38C3_0002);
        attacker.usdc_balance_micro = 50_000_000_000;
        let mut mlp = alloc_zeroed_pod::<LiquidityVault>();
        mlp.vault_kind = VAULT_KIND_BACKSTOP_MLP;

        let err = liquidate_partial_span_with_markets(
            now_ts,
            &global,
            &mut perp,
            &mut trader,
            &mut attacker,
            &mut mlp,
            None,
            &[&*deep_bin],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
        )
        .unwrap_err();
        assert_eq!(
            err,
            MeridianError::AccountHealthy,
            "[P0-3] Flash Binary swap MUST NOT grief-liquidate a healthy Perp trader!"
        );
    }

    #[test]
    fn test_gate3_8c_p0_4_pegged_rpi_never_inflates_d_eff() {
        use crate::oracle::{init_global_config, init_market_and_slab};
        use crate::payloads::{CancelOrderArgs, InitMarketArgs, PlaceMakerArgs, ReduceOrderArgs};
        use crate::slab::{
            cancel_order, compute_slab_book_depth_micro_usdc, place_maker_order, reduce_order_qty,
        };
        use crate::state::{
            INSTRUMENT_LINEAR_PERP, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY, ORDER_FLAG_RPI,
            RESOLUTION_PERPETUAL,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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

        let mut mm = alloc_zeroed_pod::<MarginAccount>();
        mm.set_margin_key_prefix(0x38C4_0001);
        mm.usdc_balance_micro = 500_000_000_000;

        let depth_before = compute_slab_book_depth_micro_usdc(&perp, &slab);
        assert_eq!(depth_before, 0);

        // Post Pegged + RPI bid & ask (each >= $500 notional)
        let s_bid = place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 199,
                qty_lots: 10,
                client_id: 101,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI,
                peg_or_ttl: -1,
            },
        )
        .unwrap();
        let s_ask = place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 201,
                qty_lots: 10,
                client_id: 102,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI,
                peg_or_ttl: 1,
            },
        )
        .unwrap();

        assert_eq!(
            slab.header.oracle_peg_bid_lots(),
            0,
            "[P0-4] Pegged RPI bid MUST NOT increment oracle_peg_bid_lots!"
        );
        assert_eq!(
            slab.header.oracle_peg_ask_lots(),
            0,
            "[P0-4] Pegged RPI ask MUST NOT increment oracle_peg_ask_lots!"
        );
        assert_eq!(
            compute_slab_book_depth_micro_usdc(&perp, &slab),
            depth_before
        );

        // Reduce qty (0x12) and cancel (0x10) must also keep oracle_peg_bid/ask_lots == 0
        reduce_order_qty(
            &mut perp,
            &mut slab,
            &mut mm,
            &ReduceOrderArgs {
                order_slot_idx: s_bid,
                new_qty_lots: 5,
            },
        )
        .unwrap();
        cancel_order(
            &mut perp,
            &mut slab,
            &mut mm,
            &CancelOrderArgs {
                order_slot_idx: s_bid,
                order_id: 101,
            },
        )
        .unwrap();
        cancel_order(
            &mut perp,
            &mut slab,
            &mut mm,
            &CancelOrderArgs {
                order_slot_idx: s_ask,
                order_id: 102,
            },
        )
        .unwrap();
        assert_eq!(slab.header.oracle_peg_bid_lots(), 0);
        assert_eq!(slab.header.oracle_peg_ask_lots(), 0);
        assert_eq!(
            compute_slab_book_depth_micro_usdc(&perp, &slab),
            depth_before
        );
    }

    #[test]
    fn test_gate3_8c_p0_5_or_pm_amm_zero_delta_continuity_no_freeze_or_cliff() {
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{init_global_config, init_market_and_slab, sync_pyth_lazer_and_jito};
        use crate::payloads::{HybridTradeArgs, InitMarketArgs};
        use crate::state::{
            COMPARE_GREATER_OR_EQUAL, INSTRUMENT_BINARY_OUTCOME, RESOLUTION_PARAMETRIC_PYTH,
        };
        use meridian_math::shifted_invariant_f_q64;

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut mkt = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut mkt,
            &mut slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x55; 32],
            },
        )
        .unwrap();
        assert!(mkt.or_pm_amm_enabled());

        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.set_margin_key_prefix(0x38C5_0001);
        trader.usdc_balance_micro = 100_000_000_000;
        let o_idx = trader.find_or_alloc_outcome_slot(&mkt).unwrap();
        trader.outcome_positions[o_idx].yes_lots = 200;
        mkt.vault_minted_pairs_lots = mkt.vault_minted_pairs_lots.saturating_add(200);
        trader.sync_active_masks();

        // 1. Move spot away from strike ($200 -> $240 => delta != 0)
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut mkt,
            Some(&mut slab),
            ((now_ts + 5) as u64) * 1_000_000,
            240_000_000,
            10,
            11_800,
            50_000_000_000,
        )
        .unwrap();
        assert_ne!(mkt.or_z_offset_q64(), 0);

        // 2. Sell 100 YES while delta != 0
        let s1 = execute_hybrid_trade(
            &global,
            now_ts + 6,
            &mut mkt,
            &mut slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: 1_000,
                max_lots: 100,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(s1.amm_filled_lots, 100);

        // 3. Return spot back to exact strike ($200 => delta == 0, with f_pre > 0!)
        sync_pyth_lazer_and_jito(
            &mut global,
            &mut mkt,
            Some(&mut slab),
            ((now_ts + 15) as u64) * 1_000_000,
            200_000_000,
            10,
            11_800,
            50_000_000_000,
        )
        .unwrap();
        assert_eq!(mkt.or_z_offset_q64(), 0);
        let f_at_zero = shifted_invariant_f_q64(
            mkt.amm_yes_reserve_q64.to_i128(),
            mkt.amm_no_reserve_q64.to_i128(),
            mkt.amm_l_eff_q64.to_i128(),
            0,
        );
        assert!(
            f_at_zero > 0,
            "Returning to delta==0 after shifted trade produces f_pre > 0!"
        );

        // 4. Subsequent small Sell YES (10 lots) and Buy YES (10 lots) MUST execute smoothly at fair prob!
        let s_sell = execute_hybrid_trade(
            &global,
            now_ts + 16,
            &mut mkt,
            &mut slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: 3_500, // fair ~48%
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(
            s_sell.amm_filled_lots, 10,
            "[P0-5] Small Sell YES at delta==0 with f_pre>0 MUST NOT freeze!"
        );
        // 10 lots @ ~48% => floor(4.8) = 4 integer merged pairs ($4.00) minus 2-15 bps fee (~$3.99)
        assert!(s_sell.usdc_delta_taker_micro >= 3_900_000);

        let s_buy = execute_hybrid_trade(
            &global,
            now_ts + 17,
            &mut mkt,
            &mut slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 6_000, // fair ~48%
                max_lots: 10,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(
            s_buy.amm_filled_lots, 10,
            "[P0-5] Small Buy YES at delta==0 with f_pre>0 MUST execute at fair prob without cliff-overcharge!"
        );
        assert!(
            (-s_buy.usdc_delta_taker_micro) <= 6_000_000,
            "Buy YES cost {} must not cliff-overcharge!",
            -s_buy.usdc_delta_taker_micro
        );
    }

    #[test]
    fn test_gate3_8c_p1_5_anomaly_market_completeness_on_0x20_0x21_0x22_0x24() {
        use crate::clearing::{
            liquidate_collar_stop_with_markets, liquidate_partial_span_with_markets,
        };
        use crate::oracle::{
            challenge_dcr_proposal_with_markets, init_global_config, init_market_and_slab,
            submit_dcr_fast_track_with_markets,
        };
        use crate::payloads::{
            DcrChallengeArgs, DcrProposeArgs, InitMarketArgs, LiquidateArgs,
            LiquidateCollarStopArgs,
        };
        use crate::state::{
            LiquidityVault, ANOMALY_COOLDOWN_SEC, COMPARE_GREATER_OR_EQUAL,
            INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP, LEVERAGE_MODE_TRANCHED_COLLAR,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PARAMETRIC_PYTH, RESOLUTION_PERPETUAL,
            VAULT_KIND_BACKSTOP_MLP, VAULT_KIND_JUNIOR_TAIL,
        };

        let now_ts = 1_700_000_000i64;
        let tee_keys: [[u8; 32]; 5] = [[11u8; 32], [12u8; 32], [13u8; 32], [14u8; 32], [15u8; 32]];
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            tee_keys,
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut cooling_perp = alloc_zeroed_pod::<MarketState>();
        let mut cooling_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut cooling_perp,
            &mut cooling_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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
        cooling_perp.last_lazer_ts_us = (now_ts as u64) * 1_000_000;
        cooling_perp._reserved[37] = (cooling_perp._reserved[37] & 0x0000_FFFF_FFFF_FFFF)
            | ((ANOMALY_COOLDOWN_SEC as u64) << 48);

        let mut dcr_mkt = alloc_zeroed_pod::<MarketState>();
        let mut dcr_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut dcr_mkt,
            &mut dcr_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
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
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x66; 32],
            },
        )
        .unwrap();

        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: COMPARE_GREATER_OR_EQUAL,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 2_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 1_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x77; 32],
            },
        )
        .unwrap();

        // Build actor holding closed/inactive Perp slot 0 with PERP_SLOT_ANOMALY_PROFIT_BIT armed!
        let make_armed_actor = |pfx: u64, owner: [u8; 32]| {
            let mut m = alloc_zeroed_pod::<MarginAccount>();
            m.owner = owner;
            m.set_margin_key_prefix(pfx);
            m.usdc_balance_micro = 50_000_000_000;
            m.perp_positions[0].market_id = 1;
            m.perp_positions[0].is_active = 0;
            m.perp_positions[0].realized_pnl_micro = 10_000_000_000;
            m.set_perp_slot_anomaly_profit(0, true);
            m
        };

        // 1. 0x20 liquidator omitting cooling market -> MissingMarketState
        let mut liq_or = make_armed_actor(0x38C6_0001, [5u8; 32]);
        let mut liq_ee = alloc_zeroed_pod::<MarginAccount>();
        liq_ee.set_margin_key_prefix(0x38C6_0002);
        let mut mlp = alloc_zeroed_pod::<LiquidityVault>();
        mlp.vault_kind = VAULT_KIND_BACKSTOP_MLP;
        let err_20 = liquidate_partial_span_with_markets(
            now_ts,
            &global,
            &mut bin_mkt,
            &mut liq_ee,
            &mut liq_or,
            &mut mlp,
            None,
            &[],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_20,
            MeridianError::MissingMarketState,
            "[P1-5] 0x20 liquidator must require cooling market!"
        );

        // 2. 0x24 keeper omitting cooling market -> MissingMarketState
        let mut keeper24 = make_armed_actor(0x38C6_0003, [6u8; 32]);
        let mut ee24 = alloc_zeroed_pod::<MarginAccount>();
        ee24.set_margin_key_prefix(0x38C6_0004);
        let oi = ee24.find_or_alloc_outcome_slot(&bin_mkt).unwrap();
        ee24.outcome_positions[oi].leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
        ee24.outcome_positions[oi].yes_lots = 10;
        ee24.outcome_positions[oi].collar_floor_bps = 2_000;
        ee24.outcome_positions[oi].collar_liq_buffer_bps = 200;
        ee24.sync_active_masks();
        let mut tail_v = alloc_zeroed_pod::<LiquidityVault>();
        tail_v.vault_kind = VAULT_KIND_JUNIOR_TAIL;
        let err_24 = liquidate_collar_stop_with_markets(
            now_ts,
            &global,
            &mut bin_mkt,
            &mut ee24,
            &mut keeper24,
            &mut tail_v,
            &[],
            &LiquidateCollarStopArgs {
                outcome_slot_idx: oi as u8,
                _pad: 0,
                max_lots: 10,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_24,
            MeridianError::MissingMarketState,
            "[P1-5] 0x24 keeper must require cooling market!"
        );

        // 3. 0x21 proposer omitting cooling market -> MissingMarketState
        let dcr_ed25519_ix = {
            let mut msg = [0u8; 122];
            msg[0..16].copy_from_slice(b"MERIDIAN_DCR_V1\0");
            msg[16..48].copy_from_slice(&[20u8; 32]);
            msg[48..80].copy_from_slice(&[0x66u8; 32]);
            msg[80..112].copy_from_slice(&[0xABu8; 32]);
            msg[112..120].copy_from_slice(&now_ts.to_le_bytes());
            msg[120..122].copy_from_slice(&10_000u16.to_le_bytes());
            let pks_off = 2 + 3 * 14;
            let sigs_off = pks_off + 3 * 32;
            let msg_off = sigs_off + 3 * 64;
            let mut buf = alloc::vec![0u8; msg_off + 122];
            buf[0] = 3;
            for k in 0..3usize {
                let h = 2 + k * 14;
                buf[h..h + 2].copy_from_slice(&((sigs_off + k * 64) as u16).to_le_bytes());
                buf[h + 2..h + 4].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[h + 4..h + 6].copy_from_slice(&((pks_off + k * 32) as u16).to_le_bytes());
                buf[h + 6..h + 8].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[h + 8..h + 10].copy_from_slice(&(msg_off as u16).to_le_bytes());
                buf[h + 10..h + 12].copy_from_slice(&(122u16).to_le_bytes());
                buf[h + 12..h + 14].copy_from_slice(&0xFFFFu16.to_le_bytes());
                buf[pks_off + k * 32..pks_off + (k + 1) * 32].copy_from_slice(&tee_keys[k]);
                buf[sigs_off + k * 64..sigs_off + (k + 1) * 64]
                    .copy_from_slice(&[(k + 1) as u8; 64]);
            }
            buf[msg_off..msg_off + 122].copy_from_slice(&msg);
            buf
        };
        let mut proposer = make_armed_actor(0x38C6_0005, [7u8; 32]);
        let err_21 = submit_dcr_fast_track_with_markets(
            &global,
            &mut dcr_mkt,
            &mut proposer,
            [7u8; 32],
            &[20u8; 32],
            &dcr_ed25519_ix,
            &[],
            now_ts,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0xAB; 32],
            },
        )
        .unwrap_err();
        assert_eq!(
            err_21,
            MeridianError::MissingMarketState,
            "[P1-5] 0x21 proposer must require cooling market!"
        );
        // Passing the cooling market succeeds!
        submit_dcr_fast_track_with_markets(
            &global,
            &mut dcr_mkt,
            &mut proposer,
            [7u8; 32],
            &[20u8; 32],
            &dcr_ed25519_ix,
            &[&*cooling_perp],
            now_ts,
            &DcrProposeArgs {
                outcome_bps: 10_000,
                ed25519_ix_idx: 0,
                evidence_hash: [0xAB; 32],
            },
        )
        .unwrap();

        // 4. 0x22 challenger omitting cooling market -> MissingMarketState; passing it succeeds!
        let mut challenger = make_armed_actor(0x38C6_0006, [8u8; 32]);
        let err_22 = challenge_dcr_proposal_with_markets(
            Some(&global),
            &mut dcr_mkt,
            &mut challenger,
            [8u8; 32],
            &[],
            now_ts + 10,
            &DcrChallengeArgs {
                counter_outcome_bps: 0,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_22,
            MeridianError::MissingMarketState,
            "[P1-5] 0x22 challenger must require cooling market!"
        );
        challenge_dcr_proposal_with_markets(
            Some(&global),
            &mut dcr_mkt,
            &mut challenger,
            [8u8; 32],
            &[&*cooling_perp],
            now_ts + 10,
            &DcrChallengeArgs {
                counter_outcome_bps: 0,
            },
        )
        .unwrap();
    }

    #[test]
    fn test_gate3_8c_p1_6_cached_pegged_quote_does_not_drain_rpi_skips_rem() {
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{init_global_config, init_market_and_slab};
        use crate::payloads::{HybridTradeArgs, InitMarketArgs, PlaceMakerArgs};
        use crate::slab::place_maker_order;
        use crate::state::{
            INSTRUMENT_LINEAR_PERP, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY, ORDER_FLAG_RPI,
            RESOLUTION_PERPETUAL,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut perp = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp,
            &mut slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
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

        let mut mm = alloc_zeroed_pod::<MarginAccount>();
        mm.set_margin_key_prefix(0x38C7_0001);
        mm.usdc_balance_micro = 500_000_000_000;

        // Place 20 pegged RPI asks at mark+1 ($201) + 1 public pegged ask at mark+15 ($215) + 10 small static public asks at $202..$211
        for i in 0..20u64 {
            place_maker_order(
                &global,
                now_ts,
                &mut perp,
                &mut slab,
                &mut mm,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 201,
                    qty_lots: 3, // $603 >= $500 MIN_RPI_NOTIONAL_MICRO
                    client_id: 100 + i,
                    flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI,
                    peg_or_ttl: 1,
                },
            )
            .unwrap();
        }
        place_maker_order(
            &global,
            now_ts,
            &mut perp,
            &mut slab,
            &mut mm,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 215,
                qty_lots: 5,
                client_id: 200,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: 15,
            },
        )
        .unwrap();
        for i in 0..10u16 {
            place_maker_order(
                &global,
                now_ts,
                &mut perp,
                &mut slab,
                &mut mm,
                &PlaceMakerArgs {
                    side: 0,
                    is_no: 0,
                    price_bps: 202 + i,
                    qty_lots: 2,
                    client_id: 300 + i as u64,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap();
        }

        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        taker.set_margin_key_prefix(0x38C7_0002);
        taker.usdc_balance_micro = 500_000_000_000;

        // Without caching/cursor, 10 static fills * 20 pegged RPI skips = 200 > 128 -> would abort before reaching public pegged ask!
        // With [G3.8c-P1-6], ALL 10 static asks (20 lots) + the 1 public pegged ask (5 lots) = 25 lots fill cleanly!
        let mut makers = [&mut *mm];
        let summary = execute_hybrid_trade(
            &global,
            now_ts + 1,
            &mut perp,
            &mut slab,
            &mut taker,
            &mut makers,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 220,
                max_lots: 25,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(
            summary.clob_filled_lots, 25,
            "[P1-6] Single 0x40 must fill ALL 10 static orders (20 lots) + 1 public pegged order (5 lots) without exhausting rpi_skips_rem!"
        );
    }

    #[test]
    fn test_gate3_8c_p1_6_amm_fill_reprices_cached_pegged_quote_before_clob_step() {
        use crate::hybrid_router::execute_hybrid_trade;
        use crate::oracle::{init_global_config, init_market_and_slab};
        use crate::payloads::{HybridTradeArgs, InitMarketArgs, PlaceMakerArgs};
        use crate::slab::place_maker_order;
        use crate::state::{
            INSTRUMENT_BINARY_OUTCOME, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY,
            RESOLUTION_PARAMETRIC_PYTH,
        };

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        let mut bin = alloc_zeroed_pod::<MarketState>();
        let mut slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin,
            &mut slab,
            [30u8; 32],
            [31u8; 32],
            [32u8; 32],
            [33u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 50,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
        )
        .unwrap();

        // `init_market_and_slab` with `amm_initial_l_lots: 2_000` already seeds pm-AMM reserves at z = 0 (50% mark)!

        // Place a share-backed pegged YES ask at mark + 120 bps (initial mark = 5000 -> eff = 5120 bps)
        let mut mm = alloc_zeroed_pod::<MarginAccount>();
        mm.set_margin_key_prefix(0x38C8_0002);
        mm.usdc_balance_micro = 500_000_000_000;
        let mm_o = mm.find_or_alloc_outcome_slot(&bin).unwrap();
        mm.outcome_positions[mm_o].yes_lots = 200;
        bin.vault_minted_pairs_lots = bin.vault_minted_pairs_lots.saturating_add(200);
        place_maker_order(
            &global,
            now_ts,
            &mut bin,
            &mut slab,
            &mut mm,
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: 5_120,
                qty_lots: 50,
                client_id: 901,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: 120, // mark + 120 bps!
            },
        )
        .unwrap();

        // Taker buys 50 YES with limit = 5_150 bps.
        // STEP A AMM fills up toward 5_120 bps, moving `mark_price_q64` upward to ~5_100 bps,
        // which immediately reprices the pegged ask (`mark + 120`) to ~5_220 bps (> limit 5_150 bps!).
        // Without `continue` after `peg_cache = None`, STEP B would erroneously fill the pegged ask
        // at its STALE pre-AMM 5_120 bps tick even though its live post-AMM price is ~5_220 > 5_150!
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        taker.set_margin_key_prefix(0x38C8_0003);
        taker.usdc_balance_micro = 500_000_000_000;
        let mut makers = [&mut *mm];
        let summary = execute_hybrid_trade(
            &global,
            now_ts + 1,
            &mut bin,
            &mut slab,
            &mut taker,
            &mut makers,
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 5_150,
                max_lots: 120,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();

        assert!(
            summary.amm_filled_lots > 0,
            "AMM must fill first up toward pegged ask"
        );
        let post_mark_bps = ((bin.mark_price_q64.to_i128() * 10_000) >> 64) as u16;
        assert!(
            post_mark_bps + 120 > 5_150,
            "Post-AMM pegged ask ({} + 120) must exceed taker limit 5150",
            post_mark_bps
        );
        assert_eq!(
            summary.clob_filled_lots, 0,
            "[P1-6] Pegged ask repriced above taker limit by AMM fill MUST NOT execute at stale pre-AMM tick!"
        );
    }

    #[test]
    fn test_gate3_8d_p0_prob_weighted_0x20_liquidates_at_live_mark_no_mlp_drain() {
        use crate::clearing::{
            evaluate_margin_account_span_health_with_markets, liquidate_partial_span_with_markets,
        };
        use crate::oracle::{
            init_global_config, init_market_and_slab, init_market_and_slab_with_extensions,
        };
        use crate::payloads::{InitMarketArgs, LiquidateArgs, MarketEquationInitExt};
        use crate::state::{
            LiquidityVault, INSTRUMENT_BINARY_OUTCOME, INSTRUMENT_LINEAR_PERP,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL, VAULT_KIND_BACKSTOP_MLP,
        };
        use meridian_math::{EQ_OP_PROB_WEIGHTED, ONE_Q64};

        let now_ts = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            now_ts,
            &gate3_8_global_args(1_000, 300),
        )
        .unwrap();

        // 1. Initialize linked Binary Event market (ID 80), then rebound P(Event) to 80%!
        let mut ev_mkt = alloc_zeroed_pod::<MarketState>();
        let mut ev_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut ev_mkt,
            &mut ev_slab,
            [40u8; 32],
            [41u8; 32],
            [42u8; 32],
            [43u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 80,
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
                init_mark_prob_or_price_bps: 8_000, // 80%
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x11u8; 32],
            },
        )
        .unwrap();
        // Set exact 80% probability (`0.8 * ONE_Q64`)
        ev_mkt.mark_price_q64 = AlignedI128::from_i128((ONE_Q64 * 8_000) / 10_000);

        // 2. Initialize PROB_WEIGHTED Equation Perp M_eq = SOL * P(Event #80) (ID 85)
        let mut pw_mkt = alloc_zeroed_pod::<MarketState>();
        let mut pw_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_extensions(
            &mut global,
            &mut pw_mkt,
            &mut pw_slab,
            [44u8; 32],
            [45u8; 32],
            [46u8; 32],
            [47u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 85,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 80,
                scale_exp: 0,
            }),
            Some(&*ev_mkt),
        )
        .unwrap();
        // Exact auditor exploit state:
        // SOL spot (`index_price_q64`) = $200; stale/clamped `mark_price_q64` = $100;
        // P(Event) = 80% -> live mark = $200 * 0.80 = $160 (`160_000_000` micro-USDC)!
        pw_mkt.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64);
        pw_mkt.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64);
        pw_mkt.open_interest_lots = 100;

        // Case A (Exact Auditor Exploit): Victim +100 LONG @ $170 with $2,000 margin
        let mut victim = alloc_zeroed_pod::<MarginAccount>();
        victim.set_margin_key_prefix(0x38D0_0001);
        victim.usdc_balance_micro = 2_000_000_000; // $2,000
        let v_slot = victim.find_or_alloc_perp_slot(85, 0).unwrap();
        victim.perp_positions[v_slot].base_lots = 100;
        victim.perp_positions[v_slot].quote_entry_micro_usdc = -17_000_000_000; // $170/lot
        victim.sync_active_masks();

        let mut liquidator = alloc_zeroed_pod::<MarginAccount>();
        liquidator.set_margin_key_prefix(0x38D0_0002);
        liquidator.usdc_balance_micro = 50_000_000_000; // $50,000

        let mut mlp_vault = alloc_zeroed_pod::<LiquidityVault>();
        mlp_vault.vault_kind = VAULT_KIND_BACKSTOP_MLP;
        mlp_vault.total_equity_micro_usdc = 100_000_000_000; // $100,000
        mlp_vault.max_single_market_cap_bps = 200;

        let cash_before: i128 = (victim.usdc_balance_micro as i128)
            + (liquidator.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128);
        let quote_before: i128 = victim.perp_positions[v_slot].quote_entry_micro_usdc as i128;

        let (_slice_bps, closed_lots) = liquidate_partial_span_with_markets(
            now_ts + 10,
            &global,
            &mut pw_mkt,
            &mut victim,
            &mut liquidator,
            &mut mlp_vault,
            None,
            &[&*ev_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
        )
        .unwrap();

        assert!(closed_lots > 0 && closed_lots <= 100);
        // MUST execute at exact live mark $160 (160_000_000), NEVER stale $100!
        let liq_slot = liquidator
            .perp_positions
            .iter()
            .position(|p| p.is_active != 0 && p.market_id == 85)
            .expect("liquidator must hold transferred perp lots");
        assert_eq!(
            liquidator.perp_positions[liq_slot].base_lots,
            closed_lots as i64
        );
        assert_eq!(
            liquidator.perp_positions[liq_slot].quote_entry_micro_usdc,
            -(closed_lots as i64) * 160_000_000,
            "[NEW-P0-1] 0x20 MUST execute PROB_WEIGHTED liquidation at exact live $160 mark, NOT stale $100!"
        );
        assert_eq!(
            liquidator.perp_positions[liq_slot]
                .cached_mark_price_q64
                .to_i128()
                >> 64,
            160_000_000,
            "[NEW-P0-1] Liquidator cached_mark_price_q64 must record live $160 mark!"
        );
        // Liquidator instant uPnL at live $160 mark MUST be exact $0 (NOT $5,700/$6,000 free profit!)
        let liq_instant_upnl = liquidator.perp_positions[liq_slot].base_lots * 160_000_000
            + liquidator.perp_positions[liq_slot].quote_entry_micro_usdc;
        assert_eq!(liq_instant_upnl, 0);

        // ZERO BackstopMlpVault drain (it actually receives 25 bps half of 50 bps fee!)
        let expected_liq_fee = ((closed_lots as i64) * 160_000_000 * 50) / 10_000;
        assert_eq!(
            mlp_vault.total_equity_micro_usdc,
            100_000_000_000 + ((expected_liq_fee - expected_liq_fee / 2) as u64),
            "[NEW-P0-1] BackstopMlpVault MUST suffer $0 drain!"
        );
        // Victim keeps positive USDC + positive live SPAN equity and is restored to healthy >= 10,500 bps!
        assert!(victim.usdc_balance_micro > 0);
        let (h_after, eq_after, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &victim,
            &[&*pw_mkt, &*ev_mkt],
            now_ts + 10,
            true,
        );
        assert!(
            eq_after > 0,
            "Victim must retain positive equity after live-$160 liquidation! got {eq_after}"
        );
        assert!(
            h_after >= 10_500,
            "Victim must be restored healthy >= 10,500 bps! got {h_after}"
        );

        // Exact 0 micro-USDC conservation across realized cash + remaining perp quote entry!
        let cash_after: i128 = (victim.usdc_balance_micro as i128)
            + (liquidator.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128);
        let quote_after: i128 = (victim.perp_positions[v_slot].quote_entry_micro_usdc as i128)
            + (liquidator.perp_positions[liq_slot].quote_entry_micro_usdc as i128);
        assert_eq!(
            cash_before + quote_before,
            cash_after + quote_after,
            "Exact 0 drift!"
        );

        // Case B (100% full close edge case): Victim +100 LONG @ $170 with $1,050 margin -> closes all 100 lots at $160,
        // $0 BackstopMlpVault drain (previously drained $5,950 at stale $100!), $0 liquidator windfall!
        let mut victim2 = alloc_zeroed_pod::<MarginAccount>();
        victim2.set_margin_key_prefix(0x38D0_0003);
        victim2.usdc_balance_micro = 1_050_000_000; // $1,050 -> live equity = $50 -> 100% close!
        let v2_slot = victim2.find_or_alloc_perp_slot(85, 0).unwrap();
        victim2.perp_positions[v2_slot].base_lots = 100;
        victim2.perp_positions[v2_slot].quote_entry_micro_usdc = -17_000_000_000;
        victim2.sync_active_masks();

        let mut liq2 = alloc_zeroed_pod::<MarginAccount>();
        liq2.set_margin_key_prefix(0x38D0_0004);
        liq2.usdc_balance_micro = 50_000_000_000;
        let mlp_before_b = mlp_vault.total_equity_micro_usdc;

        let (slice_b, closed_b) = liquidate_partial_span_with_markets(
            now_ts + 11,
            &global,
            &mut pw_mkt,
            &mut victim2,
            &mut liq2,
            &mut mlp_vault,
            None,
            &[&*ev_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 100,
            },
        )
        .unwrap();
        assert_eq!(slice_b, 10_000);
        assert_eq!(closed_b, 100);
        assert_eq!(victim2.perp_positions[v2_slot].base_lots, 0);
        assert!(victim2.usdc_balance_micro >= 0);
        assert_eq!(
            liq2.perp_positions[0].quote_entry_micro_usdc,
            -16_000_000_000
        );
        assert!(
            mlp_vault.total_equity_micro_usdc >= mlp_before_b,
            "[NEW-P0-1] 100% full close at live $160 must cause $0 BackstopMlpVault drain!"
        );

        // Case C (Resolved NO = 0 bps before 0x02 re-sync): live mark clamps to `tick_size_micro_usdc` ($1),
        // NOT stale $100 -> SHORT liquidatee or LONG liquidatee settles at exact resolved corner ($1), 0 drift!
        ev_mkt.market_status = crate::state::MARKET_STATUS_RESOLVED;
        ev_mkt.resolved_outcome_bps = 0; // Resolved NO -> live mark = tick_size_micro_usdc = $1 (1_000_000)
        pw_mkt.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64); // still stale $100!
        pw_mkt.open_interest_lots = 10;

        let mut vic_no = alloc_zeroed_pod::<MarginAccount>();
        vic_no.set_margin_key_prefix(0x38D0_0005);
        vic_no.usdc_balance_micro = 500_000_000; // $500 margin, LONG +10 @ $100 -> equity = $500 - $990 = -$490
        let vn_slot = vic_no.find_or_alloc_perp_slot(85, 0).unwrap();
        vic_no.perp_positions[vn_slot].base_lots = 10;
        vic_no.perp_positions[vn_slot].quote_entry_micro_usdc = -1_000_000_000;
        vic_no.sync_active_masks();

        let mut liq_no = alloc_zeroed_pod::<MarginAccount>();
        liq_no.set_margin_key_prefix(0x38D0_0006);
        liq_no.usdc_balance_micro = 50_000_000_000;
        let c_before: i128 = (vic_no.usdc_balance_micro as i128)
            + (liq_no.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (vic_no.perp_positions[vn_slot].quote_entry_micro_usdc as i128);

        let (slice_no, closed_no) = liquidate_partial_span_with_markets(
            now_ts + 12,
            &global,
            &mut pw_mkt,
            &mut vic_no,
            &mut liq_no,
            &mut mlp_vault,
            None,
            &[&*ev_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
        )
        .unwrap();
        assert_eq!(slice_no, 10_000);
        assert_eq!(closed_no, 10);
        let expected_floor = pw_mkt.tick_size_micro_usdc.max(1) as i64;
        assert_eq!(
            liq_no.perp_positions[0].quote_entry_micro_usdc,
            -10 * expected_floor,
            "[NEW-P0-1] Resolved-NO PROB_WEIGHTED 0x20 MUST settle at exact tick_size floor ({expected_floor}), NOT stale $100!"
        );
        let c_after: i128 = (vic_no.usdc_balance_micro as i128)
            + (liq_no.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (vic_no.perp_positions[vn_slot].quote_entry_micro_usdc as i128)
            + (liq_no.perp_positions[0].quote_entry_micro_usdc as i128);
        assert_eq!(
            c_before, c_after,
            "Exact 0 drift on resolved-NO corner liquidation!"
        );

        // Case D (Resolved YES = 10_000 bps before 0x02 re-sync): live mark = $200 (`index_price_q64`),
        // SHORT victim -10 @ $120 with $840 margin -> live equity = $840 - $800 = $40 < $60 maint req (3% of $2k) -> settles at exact $200, 0 drift!
        ev_mkt.resolved_outcome_bps = 10_000; // Resolved YES -> live mark = $200
        pw_mkt.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64); // still stale $100!
        pw_mkt.open_interest_lots = 10;

        let mut vic_yes = alloc_zeroed_pod::<MarginAccount>();
        vic_yes.set_margin_key_prefix(0x38D0_0007);
        vic_yes.usdc_balance_micro = 840_000_000; // $840 -> live equity $40 < $60 maint req!
        let vy_slot = vic_yes.find_or_alloc_perp_slot(85, 0).unwrap();
        vic_yes.perp_positions[vy_slot].base_lots = -10;
        vic_yes.perp_positions[vy_slot].quote_entry_micro_usdc = 1_200_000_000; // SHORT @ $120
        vic_yes.sync_active_masks();

        let mut liq_yes = alloc_zeroed_pod::<MarginAccount>();
        liq_yes.set_margin_key_prefix(0x38D0_0008);
        liq_yes.usdc_balance_micro = 50_000_000_000;
        let mlp_before_d = mlp_vault.total_equity_micro_usdc;
        let d_before: i128 = (vic_yes.usdc_balance_micro as i128)
            + (liq_yes.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (vic_yes.perp_positions[vy_slot].quote_entry_micro_usdc as i128);

        let (_slice_yes, closed_yes) = liquidate_partial_span_with_markets(
            now_ts + 13,
            &global,
            &mut pw_mkt,
            &mut vic_yes,
            &mut liq_yes,
            &mut mlp_vault,
            None,
            &[&*ev_mkt],
            &LiquidateArgs {
                target_group: 0,
                max_lots: 10,
            },
        )
        .unwrap();
        assert!(closed_yes > 0 && closed_yes <= 10);
        assert_eq!(
            liq_yes.perp_positions[0].quote_entry_micro_usdc,
            (closed_yes as i64) * 200_000_000,
            "[NEW-P0-1] Resolved-YES PROB_WEIGHTED 0x20 MUST settle SHORT liquidation at exact live $200, NOT stale $100!"
        );
        assert!(mlp_vault.total_equity_micro_usdc >= mlp_before_d);
        let d_after: i128 = (vic_yes.usdc_balance_micro as i128)
            + (liq_yes.usdc_balance_micro as i128)
            + (mlp_vault.total_equity_micro_usdc as i128)
            + (vic_yes.perp_positions[vy_slot].quote_entry_micro_usdc as i128)
            + (liq_yes.perp_positions[0].quote_entry_micro_usdc as i128);
        assert_eq!(
            d_before, d_after,
            "Exact 0 drift on resolved-YES corner liquidation!"
        );
    }

    /// Gate 3.8e Final Seal (`[G3.8d-AUDIT-P0-1]` + `[G3.8d-AUDIT-P1-1]`):
    /// 1. Unconditional `require_prob_weighted_event_present` gate on `0x30`, `0x40` (including the
    ///    exact fresh-taker vs reducing-maker exploit!), and `0x41` DFBA rejects `MissingMarketState`
    ///    whenever `M_ev` is omitted (while pure `0x41` cancels remain permitted).
    /// 2. Live `PROB_WEIGHTED` mark threading immediately reprices resting `OraclePegged` quotes from
    ///    stale `$100` to live `$160` prior to `0x02`, protecting `0x40` matching, `0x30` PostOnly
    ///    non-crossing checks, GTC-vs-RPI remainder guards, and `0x41` DFBA `ref_tick`!
    #[test]
    fn test_gate3_8e_prob_weighted_event_gate_and_live_pegged_repricing() {
        use crate::hybrid_router::{
            batch_update_market_with_markets_and_auth_and_vrf, execute_hybrid_trade_with_markets,
        };
        use crate::oracle::{init_global_config, init_market_and_slab_with_extensions};
        use crate::payloads::{
            BatchUpdateHeader, CancelOrderArgs, CancelUpToArgs, HybridTradeArgs, InitGlobalArgs,
            InitMarketArgs, MarketEquationInitExt, PlaceMakerArgs, ReduceOrderArgs,
            TIF_GOOD_TIL_CANCELLED, TIF_IMMEDIATE_OR_CANCEL,
        };
        use crate::slab::{
            best_pegged_quote_at_mark, cancel_up_to_tick_with_markets,
            live_oracle_mark_tick_with_markets, place_maker_order_with_markets,
            reduce_order_qty_with_markets,
        };
        use crate::state::{
            GlobalConfig, MarginAccount, MarketState, OrderbookSlab, INSTRUMENT_BINARY_OUTCOME,
            INSTRUMENT_LINEAR_PERP, ORDER_FLAG_ORACLE_PEGGED, ORDER_FLAG_POST_ONLY, ORDER_FLAG_RPI,
            RESOLUTION_NON_PARAMETRIC_DCR, RESOLUTION_PERPETUAL,
        };
        use meridian_math::{EQ_OP_PROB_WEIGHTED, ONE_Q64};

        let now_ts: i64 = 1_750_000_000;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[9u8; 32]; 5],
            now_ts,
            &InitGlobalArgs {
                usdc_mint: [2u8; 32],
                jitosol_mint: [3u8; 32],
                jito_stake_pool: [4u8; 32],
                insurance_vault: [5u8; 32],
                pyth_lazer_storage: [6u8; 32],
                dcr_council_merkle_root: [7u8; 32],
                group_spot_micro_usdc: [200_000_000, 100_000_000_000, 3_500_000_000],
                group_maint_radius_bps: [300, 200, 250],
                group_init_radius_bps: [500, 400, 450],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 9_000,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_800,
                jitosol_init_weight_bps: 7_800,
                tee_quorum_threshold: 3,
                bump: 254,
                _pad: [0u8; 6],
            },
        )
        .unwrap();

        // Linked Binary Event Market #90 (initially 50%, later moves to 80% before 0x02!)
        let mut ev_mkt = alloc_zeroed_pod::<MarketState>();
        let mut ev_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_extensions(
            &mut global,
            &mut ev_mkt,
            &mut ev_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 90,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 20,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: now_ts + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0x90u8; 32],
            },
            None,
            None,
            None,
            None,
        )
        .unwrap();

        // PROB_WEIGHTED Perp Market #91: `SOL ($200) * P(Event #90)`
        let mut pw_mkt = alloc_zeroed_pod::<MarketState>();
        let mut pw_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_with_extensions(
            &mut global,
            &mut pw_mkt,
            &mut pw_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            now_ts,
            &InitMarketArgs {
                market_id: 91,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 247,
                vault_bump: 246,
                slab_bump: 245,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100, // $100 initial mark ($200 * 50%)
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 0,
                eq_op: EQ_OP_PROB_WEIGHTED,
                linked_event_mkt_id: 90,
                scale_exp: 0,
            }),
            Some(&*ev_mkt),
        )
        .unwrap();
        pw_mkt.index_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64); // $200 SOL
        pw_mkt.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64); // $100 at 50%

        let base_t = pw_slab.header.base_global_tick;
        let to_rel_tick = |usd: i64| -> u16 { (usd - base_t) as u16 };

        // Maker rests OraclePegged ASK (offset = 0) at 50% ($100) AND holds +10 LONG (so Ask is reducing!)
        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        maker.set_margin_key_prefix(0x38E0_0001);
        maker.usdc_balance_micro = 50_000_000_000;
        let m_slot = maker.find_or_alloc_perp_slot(91, 0).unwrap();
        maker.perp_positions[m_slot].base_lots = 10;
        maker.perp_positions[m_slot].quote_entry_micro_usdc = -1_000_000_000;
        maker.sync_active_masks();
        pw_mkt.open_interest_lots = 10;

        // Fresh taker with ZERO prior position on Market #91 (the exact `[G3.8d-AUDIT-P0-1]` exploit actor!)
        let mut fresh_taker = alloc_zeroed_pod::<MarginAccount>();
        fresh_taker.set_margin_key_prefix(0x38E0_0002);
        fresh_taker.usdc_balance_micro = 50_000_000_000;

        let mut fresh_seller = alloc_zeroed_pod::<MarginAccount>();
        fresh_seller.set_margin_key_prefix(0x38E0_0003);
        fresh_seller.usdc_balance_micro = 50_000_000_000;

        // (A) Omitting `M_ev` on `0x30` MUST reject `MissingMarketState` even for a fresh maker!
        let err_30 = place_maker_order_with_markets(
            &global,
            now_ts + 1,
            &mut pw_mkt,
            &mut pw_slab,
            &mut fresh_taker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: to_rel_tick(95),
                qty_lots: 2,
                client_id: 38_001,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_30,
            MeridianError::MissingMarketState,
            "[G3.8d-AUDIT-P0-1] 0x30 on PROB_WEIGHTED Perp omitting M_ev MUST reject MissingMarketState!"
        );

        // Maker places resting OraclePegged ASK (offset = 0) WITH `M_ev` at 50% ($100)
        let peg_ask_slot = place_maker_order_with_markets(
            &global,
            now_ts + 2,
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 0, // Ask
                is_no: 0,
                price_bps: 0,
                qty_lots: 5,
                client_id: 38_002,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED,
                peg_or_ttl: 0, // peg directly to live mark!
            },
        )
        .unwrap();
        assert_eq!(
            best_pegged_quote_at_mark(&pw_mkt, &pw_slab, false, 100_000_000),
            Some((100, peg_ask_slot))
        );

        // Now Binary Event #90 jumps to 80% BEFORE `0x02` updates `pw_mkt.mark_price_q64` (still stale $100!)
        // Live mark = `$200 * 0.80 = $160`!
        ev_mkt.mark_price_q64 = AlignedI128::from_i128((ONE_Q64 * 8_000) / 10_000);
        assert_eq!(
            live_oracle_mark_tick_with_markets(&pw_mkt, &pw_slab, &[&*ev_mkt]),
            160,
            "[G3.8d-AUDIT-P1-1] live_oracle_mark_tick_with_markets must resolve live $160!"
        );

        // (B) Exact `[G3.8d-AUDIT-P0-1]` exploit: fresh taker (0 position!) vs reducing maker, omitting `M_ev`!
        // MUST reject `MissingMarketState` on `0x40`!
        {
            let mut mrefs = [&mut *maker];
            let err_40 = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 3,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[], // omitting M_ev!
                &HybridTradeArgs {
                    side: 1, // Buy
                    is_no: 0,
                    limit_price_bps: to_rel_tick(150),
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap_err();
            assert_eq!(
                err_40,
                MeridianError::MissingMarketState,
                "[G3.8d-AUDIT-P0-1] 0x40 fresh taker vs reducing maker omitting M_ev MUST reject MissingMarketState!"
            );
        }

        // (C) Omitting `M_ev` on `0x41` DFBA (two fresh traders!) MUST reject `MissingMarketState`!
        let mut p41_dfba = Vec::new();
        let hdr_dfba = BatchUpdateHeader {
            n_cancels: 0,
            n_posts: 0,
            n_takes: 2,
        };
        let t_buy = HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: to_rel_tick(170),
            max_lots: 3,
            tif: TIF_IMMEDIATE_OR_CANCEL, // taker_slot = 0 (fresh_taker)
        };
        let t_sell = HybridTradeArgs {
            side: 0,
            is_no: 0,
            limit_price_bps: to_rel_tick(120),
            max_lots: 3,
            tif: (1u8 << 4) | TIF_IMMEDIATE_OR_CANCEL, // taker_slot = 1 (fresh_seller)
        };
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&hdr_dfba as *const BatchUpdateHeader) as *const u8,
                core::mem::size_of::<BatchUpdateHeader>(),
            )
        });
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&t_buy as *const HybridTradeArgs) as *const u8,
                core::mem::size_of::<HybridTradeArgs>(),
            )
        });
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&t_sell as *const HybridTradeArgs) as *const u8,
                core::mem::size_of::<HybridTradeArgs>(),
            )
        });
        {
            let mut mrefs = [&mut *fresh_seller];
            let err_41 = batch_update_market_with_markets_and_auth_and_vrf(
                &global,
                now_ts + 4,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[], // omitting M_ev!
                &p41_dfba,
                0b11,
                None,
            )
            .unwrap_err();
            assert_eq!(
                err_41,
                MeridianError::MissingMarketState,
                "[G3.8d-AUDIT-P0-1] 0x41 DFBA omitting M_ev MUST reject MissingMarketState!"
            );
        }

        // (D) `[G3.8d-AUDIT-P1-1]`: With `M_ev` supplied, `0x41` DFBA `ref_tick` MUST use live `$160`
        // (clearing Buyer @ $170 vs Seller @ $120 at exact live `$160`, NOT stale `$100` / `$120`!)
        {
            let mut mrefs = [&mut *fresh_seller];
            let sum_dfba = batch_update_market_with_markets_and_auth_and_vrf(
                &global,
                now_ts + 5,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &p41_dfba,
                0b11,
                None,
            )
            .unwrap();
            assert_eq!(sum_dfba.total_filled_lots, 3);
            assert_eq!(
                fresh_taker.perp_positions[0].quote_entry_micro_usdc,
                -3 * 160_000_000,
                "[G3.8d-AUDIT-P1-1] 0x41 DFBA ref_tick MUST clear at exact live $160, NOT stale $100/$120!"
            );
            assert_eq!(
                fresh_seller.perp_positions[0].quote_entry_micro_usdc,
                3 * 160_000_000
            );
        }

        // (E) `[G3.8d-AUDIT-P1-1]`: Resting OraclePegged ASK immediately repriced to live `$160`!
        // A `0x40` Buy at `$150` MUST get `0` fills (cannot snipe at stale `$100`!)
        {
            let mut mrefs = [&mut *maker];
            let sum_no_snipe = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 6,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &HybridTradeArgs {
                    side: 1, // Buy
                    is_no: 0,
                    limit_price_bps: to_rel_tick(150),
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(
                sum_no_snipe.total_filled_lots, 0,
                "[G3.8d-AUDIT-P1-1] 0x40 Buy @ $150 MUST get 0 fills against live-$160 OraclePegged Ask (cannot snipe stale $100)!"
            );
        }

        // (F) `[G3.8d-AUDIT-P1-1]`: `0x30` PostOnly Bid @ `$155` MUST succeed (does NOT falsely cross
        // stale `$100`), while PostOnly Bid @ `$160` MUST reject `PostOnlyWouldCross`!
        let bid_155_slot = place_maker_order_with_markets(
            &global,
            now_ts + 7,
            &mut pw_mkt,
            &mut pw_slab,
            &mut fresh_taker,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 1, // Bid
                is_no: 0,
                price_bps: to_rel_tick(155),
                qty_lots: 2,
                client_id: 38_003,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let err_cross = place_maker_order_with_markets(
            &global,
            now_ts + 8,
            &mut pw_mkt,
            &mut pw_slab,
            &mut fresh_taker,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 1, // Bid
                is_no: 0,
                price_bps: to_rel_tick(160),
                qty_lots: 2,
                client_id: 38_004,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_cross,
            MeridianError::PostOnlyWouldCross,
            "[G3.8d-AUDIT-P1-1] 0x30 PostOnly Bid @ $160 MUST reject PostOnlyWouldCross against live-$160 OraclePegged Ask!"
        );

        // Verify pure cancel in `0x41` (`n_posts == 0 && n_takes == 0`) cancels `bid_155_slot` cleanly
        let mut p41_cancel = Vec::new();
        let hdr_c = BatchUpdateHeader {
            n_cancels: 1,
            n_posts: 0,
            n_takes: 0,
        };
        let c_arg = CancelOrderArgs {
            order_id: 38_003,
            order_slot_idx: bid_155_slot,
        };
        p41_cancel.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&hdr_c as *const BatchUpdateHeader) as *const u8,
                core::mem::size_of::<BatchUpdateHeader>(),
            )
        });
        p41_cancel.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&c_arg as *const CancelOrderArgs) as *const u8,
                core::mem::size_of::<CancelOrderArgs>(),
            )
        });
        {
            let mut mrefs: [&mut MarginAccount; 0] = [];
            let _ = batch_update_market_with_markets_and_auth_and_vrf(
                &global,
                now_ts + 9,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &p41_cancel,
                0b1,
                None,
            )
            .unwrap();
        }

        // (G) `[G3.8d-AUDIT-P1-1]`: `0x40` Buy @ `$160` fills cleanly at exact live `$160`!
        let quote_before_fill = fresh_taker.perp_positions[0].quote_entry_micro_usdc;
        {
            let mut mrefs = [&mut *maker];
            let sum_fill = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 10,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &HybridTradeArgs {
                    side: 1, // Buy
                    is_no: 0,
                    limit_price_bps: to_rel_tick(160),
                    max_lots: 5,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap();
            assert_eq!(sum_fill.total_filled_lots, 5);
            assert_eq!(
                fresh_taker.perp_positions[0].quote_entry_micro_usdc - quote_before_fill,
                -5 * 160_000_000,
                "[G3.8d-AUDIT-P1-1] 0x40 Buy @ $160 MUST fill OraclePegged Ask at exact live $160!"
            );
            assert_eq!(maker.perp_positions[m_slot].base_lots, 5);
        }

        // (H) `[G3.8d-AUDIT-P1-1]` GTC-vs-RPI Remainder Guard with live `$160` RPI OraclePegged Ask:
        // Resting RPI Pegged Ask @ offset 0 (= live $160):
        // - Non-VRF `0x40` GTC Buy @ `$160` skips RPI and MUST NOT rest crossed (`resting_posted_lots == 0`)!
        // - Non-VRF `0x40` GTC Buy @ `$155` skips RPI and DOES rest cleanly (`resting_posted_lots == 2`)!
        let _rpi_peg_slot = place_maker_order_with_markets(
            &global,
            now_ts + 11,
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[&*ev_mkt],
            &PlaceMakerArgs {
                side: 0, // Ask
                is_no: 0,
                price_bps: 0,
                qty_lots: 2, // 2 * $160 = $320 >= $10 MIN_RPI_NOTIONAL_MICRO
                client_id: 38_005,
                flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        {
            let mut mrefs = [&mut *maker];
            let sum_gtc_cross = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 12,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: to_rel_tick(160),
                    max_lots: 2,
                    tif: TIF_GOOD_TIL_CANCELLED,
                },
            )
            .unwrap();
            assert_eq!(sum_gtc_cross.total_filled_lots, 0);
            assert_eq!(
                sum_gtc_cross.resting_posted_lots, 0,
                "[G3.8d-AUDIT-P1-1] GTC Buy @ $160 MUST NOT rest crossed against live-$160 RPI OraclePegged Ask!"
            );

            let sum_gtc_ok = execute_hybrid_trade_with_markets(
                &global,
                now_ts + 13,
                &mut pw_mkt,
                &mut pw_slab,
                &mut fresh_taker,
                &mut mrefs,
                &[&*ev_mkt],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: to_rel_tick(155),
                    max_lots: 2,
                    tif: TIF_GOOD_TIL_CANCELLED,
                },
            )
            .unwrap();
            assert_eq!(sum_gtc_ok.total_filled_lots, 0);
            assert_eq!(
                sum_gtc_ok.resting_posted_lots, 2,
                "[G3.8d-AUDIT-P1-1] GTC Buy @ $155 MUST rest cleanly below live-$160 RPI OraclePegged Ask!"
            );
        }

        // (I) `[G3.8e-REV-1]` `0x11 CancelUpToTick` on `PROB_WEIGHTED` Perp with `M_ev` at 80% ($160):
        // Resting RPI OraclePegged Ask is at live `$160` (stale `mark_price_q64` still `$100`!).
        // - `limit_tick = $150` MUST NOT cancel the live-$160 Ask (`cancelled == 0`)!
        let c11_none = cancel_up_to_tick_with_markets(
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[&*ev_mkt],
            &CancelUpToArgs {
                is_bid: 0,
                limit_tick_bps: to_rel_tick(150),
                max_cancels: 8,
            },
        )
        .unwrap();
        assert_eq!(
            c11_none, 0,
            "[G3.8e-REV-1] 0x11 CancelUpToTick @ $150 MUST NOT cancel live-$160 OraclePegged Ask!"
        );

        // (J) `[G3.8e-REV-1]` `0x12 ReduceOrderQty` RPI Anti-Dust CU-Bomb Floor on `PROB_WEIGHTED` Perp:
        // Drop linked Binary event to `1%` -> live mark = `$200 * 0.01 = $2.00` (while `pw_mkt.mark_price_q64`
        // is STILL stale-high `$100`!).
        // - Omitting `M_ev` on partial reduction (`new_qty_lots = 1`) MUST reject `MissingMarketState`!
        // - Passing `M_ev` with `new_qty_lots = 1` (`1 * $2 = $2 < $10 MIN_RPI_NOTIONAL_MICRO`) MUST reject
        //   `InvalidLeverageParameters` (closing stale-mark RPI dust bypass)!
        // - Full cancel (`new_qty_lots = 0`) STILL succeeds even without `M_ev`!
        ev_mkt.mark_price_q64 = AlignedI128::from_i128((ONE_Q64 * 100) / 10_000); // 1% -> $2 live mark
        let err_12_omit = reduce_order_qty_with_markets(
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[],
            &ReduceOrderArgs {
                order_slot_idx: _rpi_peg_slot,
                new_qty_lots: 1,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_12_omit,
            MeridianError::MissingMarketState,
            "[G3.8e-REV-1] 0x12 partial reduce of PROB_WEIGHTED RPI pegged order omitting M_ev MUST reject MissingMarketState!"
        );
        let err_12_dust = reduce_order_qty_with_markets(
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[&*ev_mkt],
            &ReduceOrderArgs {
                order_slot_idx: _rpi_peg_slot,
                new_qty_lots: 1,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_12_dust,
            MeridianError::InvalidLeverageParameters,
            "[G3.8e-REV-1] 0x12 MUST reject $2 dust RPI pegged order (< $10 floor) despite stale $100 mark_price_q64!"
        );
        let cancelled_12 = reduce_order_qty_with_markets(
            &mut pw_mkt,
            &mut pw_slab,
            &mut maker,
            &[],
            &ReduceOrderArgs {
                order_slot_idx: _rpi_peg_slot,
                new_qty_lots: 0,
            },
        )
        .unwrap();
        assert_eq!(cancelled_12, 2);
    }

    #[test]
    fn test_gate5_6a_atomic_pair_flow_modes_derisk_and_redteam_fp01() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut mkt_perp = alloc_zeroed_pod::<MarketState>();
        let mut slab_perp = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mkt_bin = alloc_zeroed_pod::<MarketState>();
        let mut slab_bin = alloc_zeroed_pod::<OrderbookSlab>();
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        let mut maker1 = alloc_zeroed_pod::<MarginAccount>();
        let mut maker2 = alloc_zeroed_pod::<MarginAccount>();
        let mut cpty = alloc_zeroed_pod::<MarginAccount>();

        taker.owner = [0x11u8; 32];
        maker1.owner = [0x22u8; 32];
        maker2.owner = [0x33u8; 32];
        cpty.owner = [0x44u8; 32];
        taker.set_margin_key_prefix(0xAAAA_0011);
        maker1.set_margin_key_prefix(0xBBBB_0022);
        maker2.set_margin_key_prefix(0xCCCC_0033);
        cpty.set_margin_key_prefix(0xDDDD_0044);

        let t0 = 1_700_000_000i64;
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut mkt_perp,
            &mut slab_perp,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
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

        init_market_and_slab(
            &mut global,
            &mut mkt_bin,
            &mut slab_bin,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 2,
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
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: t0 + 86_400,
                parametric_strike_micro_usdc: 200_000_000,
                amm_initial_l_lots: 500,
                init_d_eff_micro_usdc: 100_000_000_000,
                resolution_spec_hash: [7u8; 32],
            },
        )
        .unwrap();

        let expected_amm_seed = mkt_bin.net_vault_usdc_micro() as i128;
        let dep_each = 50_000_000_000u64; // $50k
        for m in [&mut taker, &mut maker1, &mut maker2, &mut cpty] {
            deposit_or_withdraw_margin(
                t0,
                &global,
                m,
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_USDC,
                    amount: dep_each,
                },
            )
            .unwrap();
        }
        let expected_total_usdc: i128 = 4 * (dep_each as i128) + expected_amm_seed;

        let check_conservation =
            |label: &str, mp: &MarketState, mb: &MarketState, accs: &[&MarginAccount]| {
                let mut sum: i128 =
                    (mp.net_vault_usdc_micro() as i128) + (mb.net_vault_usdc_micro() as i128);
                for a in accs {
                    sum += a.usdc_balance_micro as i128;
                    for (i, p) in a.perp_positions.iter().enumerate() {
                        if p.is_active != 0 || p.base_lots != 0 || p.quote_entry_micro_usdc != 0 {
                            sum += p.quote_entry_micro_usdc as i128;
                            if a.is_contingent_perp_slot(i) {
                                sum += p.realized_pnl_micro as i128;
                            }
                        }
                    }
                }
                assert_eq!(
                    sum, expected_total_usdc,
                    "0x46 conservation drift at {label}"
                );
            };

        // Maker1 posts Perp Bid @ $200 (10 lots) & Maker2 posts Binary NO Bid @ 5000 bps (100 lots -> Syn Ask YES @ 5000 bps)
        let perp_200_rel = (200 - slab_perp.header.base_global_tick) as u16;
        let perp_199_rel = (199 - slab_perp.header.base_global_tick) as u16;
        let perp_201_rel = (201 - slab_perp.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 1,
            &mut mkt_perp,
            &mut slab_perp,
            &mut maker1,
            &[&*mkt_bin],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: perp_200_rel,
                qty_lots: 6,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            &global,
            t0 + 1,
            &mut mkt_perp,
            &mut slab_perp,
            &mut maker1,
            &[&*mkt_bin],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: perp_201_rel,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            &global,
            t0 + 1,
            &mut mkt_bin,
            &mut slab_bin,
            &mut maker2,
            &[&*mkt_perp],
            &PlaceMakerArgs {
                side: 1,
                is_no: 1,
                price_bps: 5_000,
                qty_lots: 100,
                client_id: 3,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        // 1. Mode 1 (`ProportionalFlow`): Taker requests max 10 bundles (ratio 1 Perp Sell : 10 Binary Buy YES),
        //    book only has 6 Perp bids -> scales proportionally to exact 6 bundles (6 Perp : 60 Binary)!
        let mut mkrs: [&mut MarginAccount; 2] = [&mut *maker1, &mut *maker2];
        let res1 = execute_atomic_pair_flow(
            &global,
            t0 + 2,
            &mut mkt_perp,
            &mut slab_perp,
            &mut mkt_bin,
            &mut slab_bin,
            &mut taker,
            &mut mkrs,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_PROPORTIONAL_FLOW,
                flags: PAIR_FLAG_ENFORCE_NET_LIMIT,
                side_a: 0, // Sell Perp
                is_no_a: 0,
                limit_price_a_bps: perp_199_rel,
                side_b: 1, // Buy YES
                is_no_b: 0,
                limit_price_b_bps: 5_200,
                ratio_a: 1,
                ratio_b: 10,
                min_bundles: 2,
                max_bundles: 10,
                max_net_debit_per_bundle_micro: -100_000_000, // Perp short credit -$200 + 10 YES @ ~$0.50 = -$195/bundle
            },
        )
        .unwrap();
        assert_eq!(res1.bundles_filled, 6);
        assert_eq!(res1.leg_a.total_filled_lots, 6);
        assert_eq!(res1.leg_b.total_filled_lots, 60);
        check_conservation(
            "mode1",
            &mkt_perp,
            &mkt_bin,
            &[&taker, &maker1, &maker2, &cpty],
        );

        // 2. Mode 2 (`BilateralFlowCross`): Co-signed RFQ at $200 Perp + 5000 bps Binary (inside BBO / ±50 bps):
        //    Verify VWAP is completely untouched (`F-P1-1`), and out-of-50bps one-sided cross is rejected!
        let vwap_num_a_pre = mkt_perp.vwap_num_300s;
        let vwap_den_a_pre = mkt_perp.vwap_den_300s;
        let vwap_num_b_pre = mkt_bin.vwap_num_300s;
        let vwap_den_b_pre = mkt_bin.vwap_den_300s;
        let perp_205_rel = (205 - slab_perp.header.base_global_tick) as u16; // +250 bps > 50 bps on one-sided book!
        let mut cpty_slice: [&mut MarginAccount; 1] = [&mut *cpty];
        let err_50bps = execute_atomic_pair_flow(
            &global,
            t0 + 3,
            &mut mkt_perp,
            &mut slab_perp,
            &mut mkt_bin,
            &mut slab_bin,
            &mut taker,
            &mut cpty_slice,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: perp_205_rel,
                side_b: 0,
                is_no_b: 0,
                limit_price_b_bps: 5_000,
                ratio_a: 1,
                ratio_b: 10,
                min_bundles: 2,
                max_bundles: 2,
                max_net_debit_per_bundle_micro: 0,
            },
        )
        .unwrap_err();
        assert_eq!(err_50bps, MeridianError::InvalidTickRange);

        // Valid Mode 2 cross at exact $200 / 5000 bps (within ±50 bps) succeeds with ZERO VWAP change!
        let res2 = execute_atomic_pair_flow(
            &global,
            t0 + 3,
            &mut mkt_perp,
            &mut slab_perp,
            &mut mkt_bin,
            &mut slab_bin,
            &mut taker,
            &mut cpty_slice,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                flags: 0,
                side_a: 1, // Buy Perp back (reduces short 6 -> 4)
                is_no_a: 0,
                limit_price_a_bps: perp_200_rel,
                side_b: 0, // Sell YES (60 -> 40)
                is_no_b: 0,
                limit_price_b_bps: 5_000,
                ratio_a: 1,
                ratio_b: 10,
                min_bundles: 2,
                max_bundles: 2,
                max_net_debit_per_bundle_micro: 0,
            },
        )
        .unwrap();
        assert_eq!(res2.bundles_filled, 2);
        assert_eq!(
            mkt_perp.vwap_num_300s, vwap_num_a_pre,
            "[F-P1-1] Mode 2 MUST NOT mutate Perp VWAP!"
        );
        assert_eq!(mkt_perp.vwap_den_300s, vwap_den_a_pre);
        assert_eq!(
            mkt_bin.vwap_num_300s, vwap_num_b_pre,
            "[F-P1-1] Mode 2 MUST NOT mutate Binary VWAP!"
        );
        assert_eq!(mkt_bin.vwap_den_300s, vwap_den_b_pre);
        check_conservation(
            "mode2",
            &mkt_perp,
            &mkt_bin,
            &[&taker, &maker1, &maker2, &cpty],
        );

        // 3. Red-Team `F-P0-1`: Under-IM account CANNOT use Mode 2 escape (unconditional IM >= 10_000)!
        let saved_taker_usdc = taker.usdc_balance_micro;
        taker.usdc_balance_micro = 20_000_000; // $20 + $5 Binary sale = $25 << post-trade IM req for -3 Perp ($48)!
        let mut cpty_slice2: [&mut MarginAccount; 1] = [&mut *cpty];
        let err_fp01 = execute_atomic_pair_flow(
            &global,
            t0 + 4,
            &mut mkt_perp,
            &mut slab_perp,
            &mut mkt_bin,
            &mut slab_bin,
            &mut taker,
            &mut cpty_slice2,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_BILATERAL_FLOW_CROSS,
                flags: 0,
                side_a: 1,
                is_no_a: 0,
                limit_price_a_bps: perp_200_rel,
                side_b: 0,
                is_no_b: 0,
                limit_price_b_bps: 5_000,
                ratio_a: 1,
                ratio_b: 10,
                min_bundles: 1,
                max_bundles: 1,
                max_net_debit_per_bundle_micro: 0,
            },
        )
        .unwrap_err();
        assert_eq!(
            err_fp01,
            MeridianError::InsufficientMargin,
            "[F-P0-1] Mode 2 MUST have ZERO de-risk escape!"
        );
        taker.usdc_balance_micro = saved_taker_usdc;
    }

    #[test]
    fn test_gate5_6b_funding_rate_ema_perp_gates_oi_cap_and_fail_closed_margin() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut src_mkt = alloc_zeroed_pod::<MarketState>();
        let mut src_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut fund_mkt = alloc_zeroed_pod::<MarketState>();
        let mut fund_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut fund_mkt2 = alloc_zeroed_pod::<MarketState>();
        let mut fund_slab2 = alloc_zeroed_pod::<OrderbookSlab>();

        let t0 = 1_700_000_000i64;
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        init_market_and_slab(
            &mut global,
            &mut src_mkt,
            &mut src_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 200_000_000_000, // $200k source depth
                resolution_spec_hash: [0u8; 32],
            },
        )
        .unwrap();

        // Reject undercollateralized DV01 config (`par = $100 < unit = $1,000` when `scale_exp = +1`)
        let bad_args = InitMarketArgs {
            market_id: 50,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 0,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: 240,
            vault_bump: 239,
            slab_bump: 238,
            _pad0: [0x10, 0x27, 0x00], // $0.01 = 10_000 micro-USDC tick
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 5,
            base_maker_rebate_bps: -2,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 100,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 60_000_000_000,
            resolution_spec_hash: [0u8; 32],
        };
        assert_eq!(
            init_market_and_slab_full(
                &mut global,
                &mut fund_mkt,
                &mut fund_slab,
                [50u8; 32],
                [51u8; 32],
                [52u8; 32],
                [53u8; 32],
                t0,
                &bad_args,
                None,
                None,
                Some(MarketEquationInitExt {
                    feed_b_id: 100,
                    eq_op: meridian_math::EQ_OP_FUNDING_RATE_EMA,
                    linked_event_mkt_id: 1,
                    scale_exp: 1,
                }),
                Some(&src_mkt),
                Some(&mut src_slab),
                None,
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // Valid `EQ_OP_FUNDING_RATE_EMA = 5` init (`par = 0 -> $100`, `scale_exp = 0`, source = 1)
        init_market_and_slab_full(
            &mut global,
            &mut fund_mkt,
            &mut fund_slab,
            [50u8; 32],
            [51u8; 32],
            [52u8; 32],
            [53u8; 32],
            t0,
            &bad_args,
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 0, // defaults to $100 par
                eq_op: meridian_math::EQ_OP_FUNDING_RATE_EMA,
                linked_event_mkt_id: 1,
                scale_exp: 0,
            }),
            Some(&src_mkt),
            Some(&mut src_slab),
            None,
        )
        .unwrap();
        assert!(src_slab.header.has_funding_child());
        assert_eq!(src_slab.header.funding_child_market_id(), 50);
        assert_eq!(fund_mkt.mark_price_q64.to_i128() >> 64, 100_000_000);
        assert_eq!(fund_mkt.funding_source_d_gate_micro(), 200_000_000_000);

        // Second funding child on same source MUST be rejected (`B-P0-2` single-child claim!)
        let mut args2 = bad_args;
        args2.market_id = 51;
        assert_eq!(
            init_market_and_slab_full(
                &mut global,
                &mut fund_mkt2,
                &mut fund_slab2,
                [60u8; 32],
                [61u8; 32],
                [62u8; 32],
                [63u8; 32],
                t0,
                &args2,
                None,
                None,
                Some(MarketEquationInitExt {
                    feed_b_id: 0,
                    eq_op: meridian_math::EQ_OP_FUNDING_RATE_EMA,
                    linked_event_mkt_id: 1,
                    scale_exp: 0,
                }),
                Some(&src_mkt),
                Some(&mut src_slab),
                None,
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // `B-P0-3`: Zero-trade source (`vwap_den == 0` even with stale `vwap_price_300s_bps = 21_000`) -> $100.00 ($0 drift!)
        src_mkt.vwap_den_300s = 0;
        src_mkt.vwap_price_300s_bps = 21_000;
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut fund_mkt,
            Some(&mut fund_slab),
            ((t0 + 10) as u64) * 1_000_000,
            200_000_000,
            10,
            None,
            None,
            Some(&src_mkt),
            11_800,
            60_000_000_000,
        )
        .unwrap();
        assert_eq!(fund_mkt.mark_price_q64.to_i128() >> 64, 100_000_000);
        assert_eq!(fund_mkt.funding_source_d_gate_micro(), 200_000_000_000);

        // `B-P1-2`: Depth-gate (`d_raw_last = $10k < $50k`) freezes EMA completely!
        src_mkt.vwap_den_300s = 100;
        src_mkt.vwap_price_300s_bps = 21_000; // +500 bps basis
        src_mkt.d_raw_last_micro_usdc = 10_000_000_000; // $10k < $50k
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut fund_mkt,
            Some(&mut fund_slab),
            ((t0 + 20) as u64) * 1_000_000,
            200_000_000,
            10,
            None,
            None,
            Some(&src_mkt),
            11_800,
            60_000_000_000,
        )
        .unwrap();
        assert_eq!(fund_mkt.mark_price_q64.to_i128() >> 64, 100_000_000);
        assert_eq!(fund_mkt.funding_source_d_gate_micro(), 10_000_000_000);

        // Restore depth $200k and crank +10s -> slew-capped at +0.20% APR = $100.20!
        src_mkt.d_raw_last_micro_usdc = 200_000_000_000;
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut fund_mkt,
            Some(&mut fund_slab),
            ((t0 + 30) as u64) * 1_000_000,
            200_000_000,
            10,
            None,
            None,
            Some(&src_mkt),
            11_800,
            60_000_000_000,
        )
        .unwrap();
        assert_eq!(fund_mkt.mark_price_q64.to_i128() >> 64, 100_200_000);
        assert_eq!(fund_mkt.funding_source_d_gate_micro(), 200_000_000_000);

        // `B-P0-2`: Par-floored OI cap `2.5% * $200k = $5,000` => 49 lots @ $100.20 ($4,909.80) OK, 50 lots ($5,010) REJECTED!
        assert!(check_perp_oi_cap(&fund_mkt, None, 49, 100_200_000));
        assert!(!check_perp_oi_cap(&fund_mkt, None, 50, 100_200_000));
        // Even if mark drops to $5, par-floor $100 STILL caps OI at 50 lots ($5,000), NOT 1,000 lots!
        assert!(check_perp_oi_cap(&fund_mkt, None, 50, 5_000_000));
        assert!(!check_perp_oi_cap(&fund_mkt, None, 51, 5_000_000));

        // `B-P1-4`: DV01 par-floor margin (Long @ $5 capped at $4; Short @ $5 uses $100 par * 25% IM = $25)
        let req_long_floor = compute_equation_perp_standalone_req_micro(
            &fund_mkt,
            1,
            5_000_000,
            1_000,
            10_000,
            &[],
            false,
        );
        assert_eq!(req_long_floor, 4_000_000); // mark ($5) - $1 floor
        let req_short_floor = compute_equation_perp_standalone_req_micro(
            &fund_mkt,
            -1,
            5_000_000,
            1_000,
            10_000,
            &[],
            false,
        );
        assert_eq!(req_short_floor, 25_000_000); // $100 par * 25% IM

        // Fail-closed unknown eq_op (`clearing.rs:1427` `_ => i64::MAX`)
        let mut bad_eq = *fund_mkt;
        bad_eq.set_equation_config(0, 99, 1, 0);
        assert_eq!(
            compute_equation_perp_standalone_req_micro(
                &bad_eq,
                1,
                100_000_000,
                500,
                10_000,
                &[],
                true
            ),
            i64::MAX
        );
    }

    #[test]
    fn test_gate5_7_isolated_micro_slab_firewall_waterfall_graduation_and_amendment_a1() {
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        let mut core_mkt = alloc_zeroed_pod::<MarketState>();
        let mut core_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut micro_mkt = alloc_zeroed_pod::<MarketState>();
        let mut micro_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        let mut trader_a = alloc_zeroed_pod::<MarginAccount>();
        let mut trader_b = alloc_zeroed_pod::<MarginAccount>();
        let mut core_liq = alloc_zeroed_pod::<MarginAccount>();

        creator.owner = [0x01u8; 32];
        creator.subaccount_id = 7;
        trader_a.owner = [0x02u8; 32];
        trader_b.owner = [0x03u8; 32];
        core_liq.owner = [0x04u8; 32];
        creator.set_margin_key_prefix(0x1111_0001);
        trader_a.set_margin_key_prefix(0x2222_0002);
        trader_b.set_margin_key_prefix(0x3333_0003);
        core_liq.set_margin_key_prefix(0x4444_0004);

        let t0 = 1_700_000_000i64;
        init_global_config(
            &mut global,
            [99u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 90_000_000_000, 100_000_000],
                group_maint_radius_bps: [500, 400, 500],
                group_init_radius_bps: [1_000, 800, 1_000],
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

        init_market_and_slab(
            &mut global,
            &mut core_mkt,
            &mut core_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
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

        // Fund accounts: creator $5k, trader_a $2k, trader_b $2k, core_liq $10k + 10 SOL
        deposit_or_withdraw_margin(
            t0,
            &global,
            &mut creator,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 5_000_000_000,
            },
        )
        .unwrap();
        deposit_or_withdraw_margin(
            t0,
            &global,
            &mut trader_a,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 2_000_000_000,
            },
        )
        .unwrap();
        deposit_or_withdraw_margin(
            t0,
            &global,
            &mut trader_b,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 2_000_000_000,
            },
        )
        .unwrap();
        deposit_or_withdraw_margin(
            t0,
            &global,
            &mut core_liq,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_USDC,
                amount: 10_000_000_000,
            },
        )
        .unwrap();
        deposit_or_withdraw_margin(
            t0,
            &global,
            &mut core_liq,
            &CollateralArgs {
                is_deposit: 1,
                asset_id: ASSET_SOL,
                amount: 10_000_000_000,
            },
        )
        .unwrap();
        let expected_usdc: i128 = 19_000_000_000;

        let assert_spl_conservation =
            |label: &str, mm: &MarketState, ms: &OrderbookSlab, accs: &[&MarginAccount]| {
                let mut sum: i128 = mm.net_vault_usdc_micro_with_slab(&ms.header) as i128;
                for a in accs {
                    sum += a.usdc_balance_micro as i128;
                    for (i, p) in a.perp_positions.iter().enumerate() {
                        if p.is_active != 0
                            || p.base_lots != 0
                            || p.quote_entry_micro_usdc != 0
                            || (a.is_contingent_perp_slot(i) && p.realized_pnl_micro != 0)
                        {
                            sum += p.quote_entry_micro_usdc as i128;
                            if a.is_contingent_perp_slot(i) {
                                assert!(p.realized_pnl_micro >= 0, "micro escrow < 0 at {label}");
                                sum += p.realized_pnl_micro as i128;
                            }
                        }
                    }
                }
                assert_eq!(
                    sum, expected_usdc,
                    "Gate 5 SPL conservation drift at {label}!"
                );
            };

        // 1. Permissionless `0x01` (112B): `$500` bond debited from creator -> `slab[6]`, `ISOLATED` set!
        let micro_args = InitMarketArgs {
            market_id: 0x8001,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 2,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: 200,
            vault_bump: 199,
            slab_bump: 198,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 77,
            base_taker_fee_bps: 20,
            base_maker_rebate_bps: -5,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 100,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 0,
            resolution_spec_hash: [0u8; 32],
        };
        init_market_and_slab_full(
            &mut global,
            &mut micro_mkt,
            &mut micro_slab,
            [80u8; 32],
            [81u8; 32],
            [82u8; 32],
            [0u8; 32],
            t0,
            &micro_args,
            None,
            None,
            None,
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: 500_000_000,
                    creator_subaccount_id: 7,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
        )
        .unwrap();
        assert!(micro_mkt.is_micro_slab_pre_grad());
        assert_eq!(micro_slab.header.micro_bond_micro_usdc(), 500_000_000);
        assert_eq!(creator.usdc_balance_micro, 4_500_000_000);
        assert_spl_conservation(
            "init_micro",
            &micro_mkt,
            &micro_slab,
            &[&creator, &trader_a, &trader_b, &core_liq],
        );

        // 2. `H-P1-1`: dt-scaled `±500 bps/s` mark clamp (`dt == 0 => unchanged`, `dt = 1s => max +5%`!)
        let ts_init_s = (micro_mkt.last_lazer_ts_us / 1_000_000) as i64;
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut micro_mkt,
            Some(&mut micro_slab),
            (ts_init_s as u64) * 1_000_000,
            150_000_000,
            10,
            None,
            None,
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!(
            micro_mkt.mark_price_q64.to_i128() >> 64,
            100_000_000,
            "[H-P1-1] dt=0 MUST NOT move mark!"
        );
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut micro_mkt,
            Some(&mut micro_slab),
            ((ts_init_s + 1) as u64) * 1_000_000,
            150_000_000,
            10,
            None,
            None,
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();
        assert_eq!(
            micro_mkt.mark_price_q64.to_i128() >> 64,
            105_000_000,
            "[H-P1-1] dt=1s MUST clamp to +500 bps!"
        );
        // Bring mark back to $100 at +2s
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut micro_mkt,
            Some(&mut micro_slab),
            ((ts_init_s + 2) as u64) * 1_000_000,
            100_000_000,
            10,
            None,
            None,
            None,
            11_800,
            100_000_000_000,
        )
        .unwrap();

        // 3. Open 50 lots @ $100 between `trader_a` (Long) and `trader_b` (Short) on micro-slab
        let micro_100_rel = (100 - micro_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 5,
            &mut micro_mkt,
            &mut micro_slab,
            &mut trader_b,
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: micro_100_rel,
                qty_lots: 50,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        // Core account with SOL (`core_liq`) MUST be rejected by micro entry gate (`H-P1-2`)!
        assert_eq!(
            place_maker_order_with_markets(
                &global,
                t0 + 5,
                &mut micro_mkt,
                &mut micro_slab,
                &mut core_liq,
                &[],
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: micro_100_rel - 1,
                    qty_lots: 1,
                    client_id: 2,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::UnauthorizedCaller
        );

        let mut mkrs: [&mut MarginAccount; 1] = [&mut *trader_b];
        execute_hybrid_trade_with_markets(
            &global,
            t0 + 6,
            &mut micro_mkt,
            &mut micro_slab,
            &mut trader_a,
            &mut mkrs,
            &[],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: micro_100_rel,
                max_lots: 50,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        assert!(micro_slab.header.micro_creator_fee_accrued_micro() > 0);
        assert!(micro_slab.header.micro_cum_real_fees_micro() > 0);
        assert_spl_conservation(
            "micro_open",
            &micro_mkt,
            &micro_slab,
            &[&creator, &trader_a, &trader_b, &core_liq],
        );

        // `H-P1-2`: Micro-bound `trader_a` MUST be rejected on SOL deposit (`0x42`) AND core market (`0x30`)!
        assert_eq!(
            deposit_or_withdraw_margin_with_markets(
                t0 + 7,
                &global,
                &mut trader_a,
                &[&*micro_mkt],
                &CollateralArgs {
                    is_deposit: 1,
                    asset_id: ASSET_SOL,
                    amount: 1_000_000
                },
            )
            .unwrap_err(),
            MeridianError::UnauthorizedCaller
        );
        let core_200_rel = (200 - core_slab.header.base_global_tick) as u16;
        assert_eq!(
            place_maker_order_with_markets(
                &global,
                t0 + 7,
                &mut core_mkt,
                &mut core_slab,
                &mut trader_a,
                &[&*micro_mkt],
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: core_200_rel,
                    qty_lots: 1,
                    client_id: 99,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::UnauthorizedCaller
        );

        // 4. `H-P0-1` & `H-P0-2`: Crash mark to $40 (-$3,000 loss on `trader_a` who only has ~$1,985 USDC!):
        //    Run `0x47` Action 5 (`ISO_DELEVERAGE`) -> `trader_a` loses all USDC into `P`, shortfall ~$1,015
        //    slashes `$500` bond + creator fees -> residual `U > 0` triggers `WIND_DOWN`, `trader_b` gets
        //    `+$3,000` escrowed, then Action 4 (`SETTLE_ISOLATED_PNL`) pays exact pro-rata `floor(E*P/(P+U))`!
        //    Verify `0` micro-USDC drift and `trader_a.usdc >= 0` at every step!
        micro_mkt.mark_price_q64 = AlignedI128::from_i128(40_000_000i128 << 64);
        // `H-P1-3`: Core liquidator with SOL MUST be rejected on pre-grad micro `0x20`!
        assert_eq!(
            liquidate_partial_span_full(
                t0 + 20,
                &global,
                &mut micro_mkt,
                &mut trader_a,
                &mut core_liq,
                None,
                Some(&mut micro_slab),
                None,
                &[],
                &LiquidateArgs {
                    target_group: 2,
                    max_lots: 50
                },
            )
            .unwrap_err(),
            MeridianError::UnauthorizedCaller
        );

        let adl_lots = manage_micro_slab(
            t0 + 20,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &[0x77u8; 32], // permissionless keeper
            Some(&mut trader_a),
            Some(&mut trader_b),
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_ISO_DELEVERAGE,
                _pad: [0; 7],
                amount_micro_usdc: 50,
            },
        )
        .unwrap();
        assert_eq!(adl_lots, 50);
        assert_eq!(micro_mkt.open_interest_lots, 0);
        assert!(micro_mkt.is_micro_slab_wind_down());
        assert_eq!(
            trader_a.usdc_balance_micro, 0,
            "[H-P0-1] Pre-grad micro USDC MUST NEVER go < 0!"
        );
        assert_eq!(
            micro_slab.header.micro_bond_micro_usdc(),
            0,
            "Bond slashed first in waterfall"
        );
        assert!(micro_slab.header.micro_iso_unbacked_micro() > 0);
        let b_esc = trader_b.perp_positions[0].realized_pnl_micro as u64;
        assert_eq!(b_esc, 3_000_000_000);
        assert_eq!(
            b_esc,
            micro_slab.header.micro_iso_pool_micro() + micro_slab.header.micro_iso_unbacked_micro(),
            "Exact Σescrow == P + U invariant at OI == 0!"
        );
        assert_spl_conservation(
            "after_adl_waterfall",
            &micro_mkt,
            &micro_slab,
            &[&creator, &trader_a, &trader_b, &core_liq],
        );

        // Settle `trader_b` pro-rata in `WIND_DOWN && OI == 0` -> exact `0` drift, `P == 0, U == 0`!
        let trader_b_owner = trader_b.owner;
        let paid = manage_micro_slab(
            t0 + 25,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &trader_b_owner,
            Some(&mut trader_b),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_SETTLE_ISOLATED_PNL,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert!(paid > 2_400_000_000 && paid < 3_000_000_000);
        assert_eq!(micro_slab.header.micro_iso_pool_micro(), 0);
        assert_eq!(micro_slab.header.micro_iso_unbacked_micro(), 0);
        assert_spl_conservation(
            "after_wind_down_settle",
            &micro_mkt,
            &micro_slab,
            &[&creator, &trader_a, &trader_b, &core_liq],
        );

        // 5. Test Graduation (`Action 3 CHECKPOINT` x 73 + `Action 0 GRADUATE`) + Post-Grad Amendment A1 + `Action 2 RECLAIM_BOND`!
        let mut grad_mkt = alloc_zeroed_pod::<MarketState>();
        let mut grad_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut grad_args = micro_args;
        grad_args.market_id = 0x8002;
        init_market_and_slab_full(
            &mut global,
            &mut grad_mkt,
            &mut grad_slab,
            [88u8; 32],
            [89u8; 32],
            [90u8; 32],
            [0u8; 32],
            t0,
            &grad_args,
            None,
            None,
            None,
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: 500_000_000,
                    creator_subaccount_id: 7,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
        )
        .unwrap();
        // Top up bond by $200 (`Action 6`)
        let creator_owner = creator.owner;
        manage_micro_slab(
            t0 + 10,
            &global,
            &mut grad_mkt,
            &mut grad_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_TOPUP_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 200_000_000,
            },
        )
        .unwrap();
        assert_eq!(grad_slab.header.micro_bond_micro_usdc(), 700_000_000);

        // Simulate 73 healthy hourly checkpoints (sync depth >= $60k every hour) + $2,500 net retained fees
        let mut ts = t0;
        for _ in 0..73 {
            // Two syncs inside each hour so `now - prev_d_eff_last_ts <= 300` before checkpoint
            let t_mid = ts + 3_500;
            grad_mkt.d_eff_last_ts_s = t_mid - 60;
            grad_mkt.d_eff_micro_usdc = 60_000_000_000;
            sync_pyth_lazer_and_jito_full(
                &mut global,
                &mut grad_mkt,
                Some(&mut grad_slab),
                (t_mid as u64) * 1_000_000,
                100_000_000,
                10,
                None,
                None,
                None,
                11_800,
                60_000_000_000,
            )
            .unwrap();
            ts += 3_600;
            manage_micro_slab(
                ts,
                &global,
                &mut grad_mkt,
                &mut grad_slab,
                &[0xAAu8; 32],
                None,
                None,
                &[],
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_CHECKPOINT,
                    _pad: [0; 7],
                    amount_micro_usdc: 0,
                },
            )
            .unwrap();
        }
        assert_eq!(grad_slab.header.micro_grad_ckpt_count(), 73);
        grad_slab
            .header
            .set_micro_cum_real_fees_micro(MICRO_GRAD_MIN_REAL_FEES_MICRO);
        // `Action 0 GRADUATE` (permissionless, with N_eff >= 10.00)
        manage_micro_slab(
            ts + 10,
            &global,
            &mut grad_mkt,
            &mut grad_slab,
            &[0xBBu8; 32],
            None,
            None,
            &[],
            &ManageMicroSlabArgs::with_grad_dispersion(0, 1_000, ts + 10),
        )
        .unwrap();
        assert!(grad_mkt.is_micro_slab_graduated());
        assert!(!grad_mkt.is_micro_slab_pre_grad());

        // Post-grad `Amendment A1`: core account holding SOL (`core_liq`) can now take a graduated micro slot
        // and loses into `usdc < 0` backed by SOL instead of dumping shortfall onto `U`!
        global.set_protocol_usdc_float_cents(5_000_000); // $50,000 borrowable protocol USDC float
        let mut grad_maker = alloc_zeroed_pod::<MarginAccount>();
        grad_maker.owner = [0x55u8; 32];
        grad_maker.set_margin_key_prefix(0x5555_0005);
        grad_maker.usdc_balance_micro = 5_000_000_000;
        core_liq.usdc_balance_micro = 0; // $0 idle USDC, 10 SOL (~$2,000) collateral!
        let g100_rel = (100 - grad_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            ts + 20,
            &mut grad_mkt,
            &mut grad_slab,
            &mut grad_maker,
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: g100_rel,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut gm_slice: [&mut MarginAccount; 1] = [&mut *grad_maker];
        execute_hybrid_trade_with_markets(
            &global,
            ts + 21,
            &mut grad_mkt,
            &mut grad_slab,
            &mut core_liq,
            &mut gm_slice,
            &[],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: g100_rel,
                max_lots: 10,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        // Close at $90 (-$100 realized loss on `core_liq` with $0 USDC + 10 SOL):
        // Under Amendment A1, `core_liq.usdc` goes negative (-$100 backed by SOL) and `U == 0`!
        let g90_rel = (90 - grad_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            ts + 22,
            &mut grad_mkt,
            &mut grad_slab,
            &mut grad_maker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: g90_rel,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut gm_slice2: [&mut MarginAccount; 1] = [&mut *grad_maker];
        execute_hybrid_trade_with_markets(
            &global,
            ts + 23,
            &mut grad_mkt,
            &mut grad_slab,
            &mut core_liq,
            &mut gm_slice2,
            &[],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: g90_rel,
                max_lots: 10,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        assert!(
            core_liq.usdc_balance_micro < -90_000_000,
            "[Amendment A1] Post-grad SOL-backed account MUST pay micro loss into negative USDC!"
        );
        assert_eq!(
            grad_slab.header.micro_iso_unbacked_micro(),
            0,
            "[Amendment A1] Solvent JitoSOL/SOL account MUST leave U == 0!"
        );
        assert!(grad_slab.header.micro_iso_pool_micro() >= 100_000_000);

        // `Action 2 RECLAIM_BOND`: rejected before 7 days, succeeds at >= 7 days!
        assert_eq!(
            manage_micro_slab(
                ts + 100,
                &global,
                &mut grad_mkt,
                &mut grad_slab,
                &creator_owner,
                Some(&mut creator),
                None,
                &[],
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_RECLAIM_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        let reclaimed = manage_micro_slab(
            ts + 10 + MICRO_GRAD_BOND_LOCK_S,
            &global,
            &mut grad_mkt,
            &mut grad_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_RECLAIM_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(reclaimed, 700_000_000);
        assert_eq!(grad_slab.header.micro_bond_micro_usdc(), 0);
    }

    #[test]
    fn test_gate5c_surgical_seal_p0_1_micro_isolation_0x41_binary_dfba_and_0x24_collar_stop() {
        use crate::clearing::liquidate_collar_stop_with_markets;
        use crate::hybrid_router::batch_update_market_with_markets_and_auth_and_vrf;
        use crate::payloads::{BatchUpdateHeader, LiquidateCollarStopArgs, MicroSlabInitExt};
        use crate::state::{
            LiquidityVault, LEVERAGE_MODE_TRANCHED_COLLAR, MICRO_MIN_BOND_MICRO_USDC,
            MICRO_MIN_MARKET_ID, VAULT_KIND_JUNIOR_TAIL,
        };
        use meridian_math::ONE_Q64;

        let t0 = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        // 1. Initialize a Core Binary market (#10) and a Pre-Grad Micro-Slab (#0x8010)
        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 10,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: t0 + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0xABu8; 32],
            },
        )
        .unwrap();

        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        creator.owner = [0x99u8; 32];
        creator.set_margin_key_prefix(0x9999_0001);
        creator.usdc_balance_micro = 5_000_000_000;

        let mut micro_mkt = alloc_zeroed_pod::<MarketState>();
        let mut micro_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_full(
            &mut global,
            &mut micro_mkt,
            &mut micro_slab,
            [0x80u8; 32],
            [0x81u8; 32],
            [0x82u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: MICRO_MIN_MARKET_ID + 16,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 2,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 240,
                vault_bump: 239,
                slab_bump: 238,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 777,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: -2,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 100,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 0,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            None,
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                    creator_subaccount_id: 0,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
        )
        .unwrap();

        // Bind `attacker` to the pre-grad micro-slab by opening a 10-lot micro-slab perp position!
        micro_mkt.d_eff_micro_usdc = 50_000_000_000;
        let mut attacker = alloc_zeroed_pod::<MarginAccount>();
        attacker.owner = [0xAAu8; 32];
        attacker.set_margin_key_prefix(0xAAAA_0001);
        attacker.usdc_balance_micro = 2_000_000_000;
        let mut counterparty = alloc_zeroed_pod::<MarginAccount>();
        counterparty.owner = [0xBBu8; 32];
        counterparty.set_margin_key_prefix(0xBBBB_0002);
        counterparty.usdc_balance_micro = 5_000_000_000;
        let m_rel = (100 - micro_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 1,
            &mut micro_mkt,
            &mut micro_slab,
            &mut counterparty,
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: m_rel,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut c_slice: [&mut MarginAccount; 1] = [&mut *counterparty];
        execute_hybrid_trade_with_markets(
            &global,
            t0 + 2,
            &mut micro_mkt,
            &mut micro_slab,
            &mut attacker,
            &mut c_slice,
            &[],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: m_rel,
                max_lots: 10,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        assert_eq!(
            attacker.bound_pre_grad_micro_market_id(&[&*micro_mkt]),
            Some(micro_mkt.market_id)
        );

        // [G5-P0-1a]: Attack #1 — Core Binary `0x41` DFBA match using micro-bound `attacker`
        // (attempting to funnel USDC out into a Core Binary market to drain the $500 micro bond)!
        let mut core_trader = alloc_zeroed_pod::<MarginAccount>();
        core_trader.owner = [0xCCu8; 32];
        core_trader.set_margin_key_prefix(0xCCCC_0003);
        core_trader.usdc_balance_micro = 5_000_000_000;
        // Build 2-take `0x41` DFBA payload: slot 0 (`attacker` Buy YES @ 5000 bps) vs slot 1 (`core_trader` Buy NO @ 5000 bps)!
        let mut p41_dfba: Vec<u8> = Vec::new();
        let hdr_dfba = BatchUpdateHeader {
            n_cancels: 0,
            n_posts: 0,
            n_takes: 2,
        };
        let t_buy_yes = HybridTradeArgs {
            side: 1,
            is_no: 0,
            limit_price_bps: 5_000,
            max_lots: 100,
            tif: TIF_IMMEDIATE_OR_CANCEL, // taker_slot = 0 (`attacker`)
        };
        let t_buy_no = HybridTradeArgs {
            side: 1,
            is_no: 1,
            limit_price_bps: 5_000,
            max_lots: 100,
            tif: (1u8 << 4) | TIF_IMMEDIATE_OR_CANCEL, // taker_slot = 1 (`core_trader`)
        };
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&hdr_dfba as *const BatchUpdateHeader) as *const u8,
                core::mem::size_of::<BatchUpdateHeader>(),
            )
        });
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&t_buy_yes as *const HybridTradeArgs) as *const u8,
                core::mem::size_of::<HybridTradeArgs>(),
            )
        });
        p41_dfba.extend_from_slice(unsafe {
            core::slice::from_raw_parts(
                (&t_buy_no as *const HybridTradeArgs) as *const u8,
                core::mem::size_of::<HybridTradeArgs>(),
            )
        });
        let mut makers_41: [&mut MarginAccount; 1] = [&mut *core_trader];
        let dfba_err = batch_update_market_with_markets_and_auth_and_vrf(
            &global,
            t0 + 4,
            &mut bin_mkt,
            &mut bin_slab,
            &mut attacker,
            &mut makers_41,
            &[&*micro_mkt],
            &p41_dfba,
            0b11,
            None,
        )
        .unwrap_err();
        assert_eq!(dfba_err, MeridianError::UnauthorizedCaller);

        // [G5-P0-1b]: Attack #2 — Core Binary `0x24 LiquidateCollarStop` with micro-bound `attacker` as keeper!
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        tail_vault.discriminator = crate::DISC_LIQUIDITY_VAULT;
        tail_vault.vault_kind = VAULT_KIND_JUNIOR_TAIL;
        tail_vault.total_equity_micro_usdc = 10_000_000_000;

        let mut victim_collar = alloc_zeroed_pod::<MarginAccount>();
        victim_collar.owner = [0xDDu8; 32];
        victim_collar.set_margin_key_prefix(0xDDDD_0004);
        victim_collar.usdc_balance_micro = 1_000_000_000;
        victim_collar.outcome_positions[0].is_active = 1;
        victim_collar.outcome_positions[0].market_id = bin_mkt.market_id;
        victim_collar.outcome_positions[0].risk_group_id = 255;
        victim_collar.outcome_positions[0].leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
        victim_collar.outcome_positions[0].yes_lots = 100;
        victim_collar.outcome_positions[0].collar_floor_bps = 4_800;
        victim_collar.outcome_positions[0].collar_liq_buffer_bps = 300;
        victim_collar.outcome_positions[0].tranche_trader_collateral_micro = 2_000_000;
        victim_collar.outcome_positions[0].tranche_tail_debt_micro = 48_000_000;
        victim_collar.sync_active_masks();
        bin_mkt.mark_price_q64 = AlignedI128::from_i128((ONE_Q64 * 4_900) / 10_000);
        bin_mkt.vwap_price_300s_bps = 4_900;

        let err_0x24 = liquidate_collar_stop_with_markets(
            t0 + 10,
            &global,
            &mut bin_mkt,
            &mut victim_collar,
            &mut attacker,
            &mut tail_vault,
            &[&*micro_mkt],
            &LiquidateCollarStopArgs {
                outcome_slot_idx: 0,
                _pad: 0,
                max_lots: 100,
            },
        )
        .unwrap_err();
        assert_eq!(err_0x24, MeridianError::UnauthorizedCaller);
    }

    #[test]
    fn test_gate5c_surgical_seal_p0_2_anomaly_lock_in_micro_init_and_topup_bond() {
        use crate::clearing::manage_micro_slab;
        use crate::payloads::{ManageMicroSlabArgs, MicroSlabInitExt, MICRO_ACTION_TOPUP_BOND};
        use crate::state::{MICRO_MIN_BOND_MICRO_USDC, MICRO_MIN_MARKET_ID};

        let t0 = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        // Cooling Core Perp market #1 with active 600s `#4B` anomaly cooldown (`t0 .. t0 + 600`)
        let mut cool_mkt = alloc_zeroed_pod::<MarketState>();
        let mut cool_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut cool_mkt,
            &mut cool_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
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
        cool_mkt.last_lazer_ts_us = (t0 as u64) * 1_000_000;
        cool_mkt._reserved[37] = 600u64 << 48;

        // Flat trader (`active_perp_mask == 0`, `active_outcome_mask == 0`), holding $600 USDC of which
        // $500 is locked realized `#4B` anomaly profit on slot 0 (`(account_flags & 0xF0) != 0`)!
        let mut flat_trader = alloc_zeroed_pod::<MarginAccount>();
        flat_trader.owner = [0x42u8; 32];
        flat_trader.set_margin_key_prefix(0x4242_0001);
        flat_trader.usdc_balance_micro = 600_000_000;
        flat_trader.perp_positions[0].is_active = 0;
        flat_trader.perp_positions[0].market_id = 1;
        flat_trader.perp_positions[0].realized_pnl_micro = 500_000_000;
        flat_trader.set_perp_slot_anomaly_profit(0, true);
        flat_trader.sync_active_masks();
        assert_eq!(flat_trader.active_perp_mask, 0);
        assert_ne!(flat_trader.account_flags & 0xF0, 0);

        let micro_args = InitMarketArgs {
            market_id: MICRO_MIN_MARKET_ID + 20,
            instrument_kind: INSTRUMENT_LINEAR_PERP,
            risk_group_id: 2,
            resolution_kind: RESOLUTION_PERPETUAL,
            comparison_op: 0,
            bump: 240,
            vault_bump: 239,
            slab_bump: 238,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 888,
            base_taker_fee_bps: 10,
            base_maker_rebate_bps: -2,
            amm_f_base_bps: 10,
            init_mark_prob_or_price_bps: 50,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: 0,
            parametric_strike_micro_usdc: 0,
            amm_initial_l_lots: 0,
            init_d_eff_micro_usdc: 0,
            resolution_spec_hash: [0u8; 32],
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };

        // 1a. `0x01` Micro-Init omitting cooling market -> MUST reject `MissingMarketState`!
        let mut m1 = alloc_zeroed_pod::<MarketState>();
        let mut s1 = alloc_zeroed_pod::<OrderbookSlab>();
        assert_eq!(
            init_market_and_slab_full(
                &mut global,
                &mut m1,
                &mut s1,
                [0x80u8; 32],
                [0x81u8; 32],
                [0x82u8; 32],
                [0u8; 32],
                t0 + 10,
                &micro_args,
                None,
                None,
                None,
                None,
                None,
                Some((mext, &mut flat_trader, &[])),
            )
            .unwrap_err(),
            MeridianError::MissingMarketState
        );

        // 1b. `0x01` Micro-Init WITH cooling market during active cooldown -> MUST reject `InsufficientMargin`!
        assert_eq!(
            init_market_and_slab_full(
                &mut global,
                &mut m1,
                &mut s1,
                [0x80u8; 32],
                [0x81u8; 32],
                [0x82u8; 32],
                [0u8; 32],
                t0 + 10,
                &micro_args,
                None,
                None,
                None,
                None,
                None,
                Some((mext, &mut flat_trader, &[&*cool_mkt])),
            )
            .unwrap_err(),
            MeridianError::InsufficientMargin
        );
        assert_eq!(flat_trader.usdc_balance_micro, 600_000_000);

        // 1c. After 600s cooldown expires, `0x01` Micro-Init succeeds AND clears expired anomaly flag!
        init_market_and_slab_full(
            &mut global,
            &mut m1,
            &mut s1,
            [0x80u8; 32],
            [0x81u8; 32],
            [0x82u8; 32],
            [0u8; 32],
            t0 + 601,
            &micro_args,
            None,
            None,
            None,
            None,
            None,
            Some((mext, &mut flat_trader, &[&*cool_mkt])),
        )
        .unwrap();
        assert_eq!(flat_trader.usdc_balance_micro, 100_000_000);
        assert_eq!(flat_trader.account_flags & 0xF0, 0);

        // 2. Re-arm `#4B` cooldown on flat creator and test `0x47 Action 6 TOPUP_BOND`!
        cool_mkt.last_lazer_ts_us = ((t0 + 700) as u64) * 1_000_000;
        cool_mkt._reserved[37] = 600u64 << 48;
        flat_trader.usdc_balance_micro = 300_000_000;
        flat_trader.perp_positions[0].is_active = 0;
        flat_trader.perp_positions[0].market_id = 1;
        flat_trader.perp_positions[0].realized_pnl_micro = 250_000_000;
        flat_trader.set_perp_slot_anomaly_profit(0, true);
        flat_trader.sync_active_masks();

        // 2a. Omitting cooling market -> `MissingMarketState`
        assert_eq!(
            manage_micro_slab(
                t0 + 710,
                &global,
                &mut m1,
                &mut s1,
                &flat_trader.owner.clone(),
                Some(&mut flat_trader),
                None,
                &[],
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_TOPUP_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 200_000_000,
                },
            )
            .unwrap_err(),
            MeridianError::MissingMarketState
        );
        // 2b. Passing cooling market during cooldown ($300 - $200 = $100 < ~$245 unwarmed) -> `InsufficientMargin`
        assert_eq!(
            manage_micro_slab(
                t0 + 710,
                &global,
                &mut m1,
                &mut s1,
                &flat_trader.owner.clone(),
                Some(&mut flat_trader),
                None,
                &[&*cool_mkt],
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_TOPUP_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 200_000_000,
                },
            )
            .unwrap_err(),
            MeridianError::InsufficientMargin
        );
        assert_eq!(flat_trader.usdc_balance_micro, 300_000_000);

        // 2c. After cooldown expires (`t0 + 1301`), `Action 6 TOPUP_BOND` succeeds & clears expired flag!
        let next_bond = manage_micro_slab(
            t0 + 1301,
            &global,
            &mut m1,
            &mut s1,
            &flat_trader.owner.clone(),
            Some(&mut flat_trader),
            None,
            &[&*cool_mkt],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_TOPUP_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 200_000_000,
            },
        )
        .unwrap();
        assert_eq!(next_bond, MICRO_MIN_BOND_MICRO_USDC + 200_000_000);
        assert_eq!(flat_trader.account_flags & 0xF0, 0);
    }

    #[test]
    fn test_gate5c_surgical_seal_p1_1_0x46_healthy_account_cannot_escape_below_im() {
        use crate::hybrid_router::execute_atomic_pair_flow;
        use crate::payloads::{AtomicPairFlowArgs, PAIR_MODE_EXACT_FOK};

        let t0 = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        let mut mkt_a = alloc_zeroed_pod::<MarketState>();
        let mut slab_a = alloc_zeroed_pod::<OrderbookSlab>();
        let mut mkt_b = alloc_zeroed_pod::<MarketState>();
        let mut slab_b = alloc_zeroed_pod::<OrderbookSlab>();
        for (id, grp, px, m, s) in [
            (1u16, 0u8, 200u16, &mut mkt_a, &mut slab_a),
            (2u16, 1u8, 200u16, &mut mkt_b, &mut slab_b),
        ] {
            init_market_and_slab(
                &mut global,
                m,
                s,
                [id as u8; 32],
                [id as u8 + 10; 32],
                [id as u8 + 20; 32],
                [id as u8 + 30; 32],
                t0,
                &InitMarketArgs {
                    market_id: id,
                    instrument_kind: INSTRUMENT_LINEAR_PERP,
                    risk_group_id: grp,
                    resolution_kind: RESOLUTION_PERPETUAL,
                    comparison_op: 0,
                    bump: 250,
                    vault_bump: 249,
                    slab_bump: 248,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6 + (id as u32),
                    base_taker_fee_bps: 5,
                    base_maker_rebate_bps: -1,
                    amm_f_base_bps: 10,
                    init_mark_prob_or_price_bps: px,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: 0,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 100_000_000_000,
                    resolution_spec_hash: [0u8; 32],
                },
            )
            .unwrap();
        }
        // Align group 1 spot with market B mark ($200)
        global.group_spot_price_q64[1] = AlignedI128::from_i128(200_000_000i128 << 64);

        // Setup a HEALTHY taker (`pre_h_init >= 10_000`) holding 10 long on A ($200) and 10 long on B ($200).
        // IM req = 10 * $200 * 10% ($200) + 10 * $200 * 8% ($160) = $360.
        // Give taker $370 USDC so pre_h_init = 370/360 = 10,277 bps >= 10,000 (HEALTHY!).
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        taker.owner = [0x11u8; 32];
        taker.set_margin_key_prefix(0x1111_0001);
        taker.usdc_balance_micro = 370_000_000;
        taker.perp_positions[0].is_active = 1;
        taker.perp_positions[0].market_id = 1;
        taker.perp_positions[0].risk_group_id = 0;
        taker.perp_positions[0].base_lots = 10;
        taker.perp_positions[0].quote_entry_micro_usdc = -2_000_000_000;
        taker.perp_positions[0].oi_mult_init_bps = 10_000;
        taker.perp_positions[0].oi_mult_maint_bps = 10_000;
        taker.perp_positions[1].is_active = 1;
        taker.perp_positions[1].market_id = 2;
        taker.perp_positions[1].risk_group_id = 1;
        taker.perp_positions[1].base_lots = 10;
        taker.perp_positions[1].quote_entry_micro_usdc = -2_000_000_000;
        taker.perp_positions[1].oi_mult_init_bps = 10_000;
        taker.perp_positions[1].oi_mult_maint_bps = 10_000;
        taker.sync_active_masks();
        mkt_a.open_interest_lots = 10;
        mkt_b.open_interest_lots = 10;

        let (pre_h_i, _, pre_req_i, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &taker,
            &[&*mkt_a, &*mkt_b],
            t0 + 1,
            false,
        );
        assert!(
            pre_h_i >= 10_000,
            "Taker must start healthy: pre_h_i={pre_h_i}, req={pre_req_i}"
        );

        // Maker places deeply adverse in-band bids: $182 on A (-9%) and $182 on B (-9%)!
        // Selling 2 lots on A + 2 lots on B strictly reduces BOTH legs (`8 < 10`, `post_req < pre_req`),
        // loses $36 + $36 = $72 -> post equity = $298 < post IM ($288)? Let's sell 3 lots on each:
        // Post positions: 7 lots A ($140 IM) + 7 lots B ($112 IM) = $252 IM.
        // Loss = 3*$18 + 3*$18 = $108 -> post equity = $370 - $108 = $262? Still > $252.
        // Use 5 lots on each at $181 (-9.5%, inside 10% band):
        // Loss = 5*$19 + 5*$19 = $190 -> post equity = $370 - $190 = $180 == post IM ($180) minus fees -> < $180!
        // So post_h_init < 10_000 while post_eq_init > 0 AND post_req < pre_req AND strict_both_legs == true!
        // Previously, because `pre_eq_m = 0`, `post_eq_maint (~$179) >= 0 - fees` bypassed IM!
        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        maker.owner = [0x22u8; 32];
        maker.set_margin_key_prefix(0x2222_0002);
        maker.usdc_balance_micro = 50_000_000_000;
        let tick_a_181 = (181 - slab_a.header.base_global_tick) as u16;
        let tick_b_181 = (181 - slab_b.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 2,
            &mut mkt_a,
            &mut slab_a,
            &mut maker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_a_181,
                qty_lots: 5,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            &global,
            t0 + 2,
            &mut mkt_b,
            &mut slab_b,
            &mut maker,
            &[&*mkt_a],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_b_181,
                qty_lots: 5,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        let mut makers: [&mut MarginAccount; 1] = [&mut *maker];
        let err = execute_atomic_pair_flow(
            &global,
            t0 + 3,
            &mut mkt_a,
            &mut slab_a,
            &mut mkt_b,
            &mut slab_b,
            &mut taker,
            &mut makers,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_EXACT_FOK,
                flags: 0,
                side_a: 0,
                is_no_a: 0,
                limit_price_a_bps: tick_a_181,
                side_b: 0,
                is_no_b: 0,
                limit_price_b_bps: tick_b_181,
                ratio_a: 1,
                ratio_b: 1,
                min_bundles: 5,
                max_bundles: 5,
                max_net_debit_per_bundle_micro: 0,
            },
        )
        .unwrap_err();
        assert_eq!(err, MeridianError::InsufficientMargin);
    }

    #[test]
    fn test_gate5c_surgical_seal_p1_4_p1_5_p1_7_p2_1_p2_5() {
        use crate::clearing::{
            compute_equation_perp_standalone_req_micro, compute_unwarmed_anomaly_profit_micro,
            convert_neg_risk_simplex_with_extra, manage_micro_slab,
        };
        use crate::payloads::{
            ConvertNegRiskSimplexArgs, ManageMicroSlabArgs, MarketEquationInitExt,
            MicroSlabInitExt, SimplexMarketInitExt, MICRO_ACTION_CLAIM_CREATOR_FEES,
            MICRO_ACTION_RECLAIM_BOND,
        };
        use crate::state::{
            set_micro_mode, MICRO_FLAG_GRADUATED, MICRO_FLAG_ISOLATED, MICRO_MIN_BOND_MICRO_USDC,
            MICRO_MIN_MARKET_ID,
        };
        use meridian_math::EQ_OP_FUNDING_RATE_EMA;

        let t0 = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
                usdc_mint: [3u8; 32],
                jitosol_mint: [4u8; 32],
                jito_stake_pool: [5u8; 32],
                insurance_vault: [6u8; 32],
                pyth_lazer_storage: [7u8; 32],
                dcr_council_merkle_root: [8u8; 32],
                group_spot_micro_usdc: [200_000_000, 90_000_000_000, 3_500_000_000],
                group_maint_radius_bps: [850, 400, 450],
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

        // === [G5-P1-7]: `#6B` EQ_OP_FUNDING_RATE_EMA = 5 Non-Inverting MM < IM ===
        let mut src_mkt = alloc_zeroed_pod::<MarketState>();
        let mut src_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut src_mkt,
            &mut src_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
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
        let mut fund_mkt = alloc_zeroed_pod::<MarketState>();
        let mut fund_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_full(
            &mut global,
            &mut fund_mkt,
            &mut fund_slab,
            [40u8; 32],
            [41u8; 32],
            [42u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 40,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 245,
                vault_bump: 244,
                slab_bump: 243,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 120,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 25_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 100,
                eq_op: EQ_OP_FUNDING_RATE_EMA,
                linked_event_mkt_id: 1,
                scale_exp: 0,
            }),
            Some(&src_mkt),
            Some(&mut src_slab),
            None,
        )
        .unwrap();
        let req_mm_850 = compute_equation_perp_standalone_req_micro(
            &fund_mkt,
            -10,
            120_000_000,
            850,
            10_000,
            &[&*fund_mkt],
            true,
        );
        let req_im_1000 = compute_equation_perp_standalone_req_micro(
            &fund_mkt,
            -10,
            120_000_000,
            1_000,
            10_000,
            &[&*fund_mkt],
            false,
        );
        // 850 * 2 = 1700 bps (17% = $204) < 1000 * 5/2 = 2500 bps (25% = $300)
        assert_eq!(req_mm_850, 204_000_000);
        assert_eq!(req_im_1000, 300_000_000);
        assert!(req_mm_850 < req_im_1000);
        // Exhaustive monotonicity sweep across valid `maint <= init` radii!
        for r_init in (100u16..=4_000).step_by(150) {
            for r_maint in (100u16..=r_init).step_by(150) {
                let mm = compute_equation_perp_standalone_req_micro(
                    &fund_mkt,
                    -10,
                    120_000_000,
                    r_maint,
                    10_000,
                    &[&*fund_mkt],
                    true,
                );
                let im = compute_equation_perp_standalone_req_micro(
                    &fund_mkt,
                    -10,
                    120_000_000,
                    r_init,
                    10_000,
                    &[&*fund_mkt],
                    false,
                );
                assert!(
                    mm < im,
                    "Inversion at maint={r_maint}, init={r_init}: mm={mm} >= im={im}"
                );
            }
        }

        // === [G5-P1-4] + [G5-P2-1] + [G5-P2-5]: Micro-slab anomaly cooldown, 0 cashback, & post-reclaim creator fee claim ===
        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        creator.owner = [0x77u8; 32];
        creator.set_margin_key_prefix(0x7777_0001);
        creator.usdc_balance_micro = 5_000_000_000;
        let mut micro_mkt = alloc_zeroed_pod::<MarketState>();
        let mut micro_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_full(
            &mut global,
            &mut micro_mkt,
            &mut micro_slab,
            [0x88u8; 32],
            [0x89u8; 32],
            [0x8Au8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: MICRO_MIN_MARKET_ID + 30,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 2,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 240,
                vault_bump: 239,
                slab_bump: 238,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 909,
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
            },
            None,
            None,
            None,
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                    creator_subaccount_id: 0,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
        )
        .unwrap();

        // Winning micro-slab trader during active 600s `#4B` anomaly cooldown (`[G5-P1-4]`)
        micro_mkt.last_lazer_ts_us = (t0 as u64) * 1_000_000;
        micro_mkt._reserved[37] = 600u64 << 48;
        micro_mkt.mark_price_q64 = AlignedI128::from_i128(200_000_000i128 << 64); // jumped $100 -> $200 (+$10,000 uPnL!)
        let mut winner = alloc_zeroed_pod::<MarginAccount>();
        winner.owner = [0x66u8; 32];
        winner.set_margin_key_prefix(0x6666_0001);
        winner.usdc_balance_micro = 1_000_000_000; // $1,000 USDC
        winner.perp_positions[0].is_active = 1;
        winner.perp_positions[0].market_id = micro_mkt.market_id;
        winner.perp_positions[0].risk_group_id = 2;
        winner.perp_positions[0].base_lots = 100;
        winner.perp_positions[0].quote_entry_micro_usdc = -10_000_000_000; // entry $100 -> +$10,000 uPnL
        winner.perp_positions[0].oi_mult_init_bps = 10_000;
        winner.perp_positions[0].oi_mult_maint_bps = 10_000;
        winner.set_contingent_perp_slot(0, true);
        winner.sync_active_masks();

        let unwarmed = compute_unwarmed_anomaly_profit_micro(&winner, &[&*micro_mkt], t0 + 10);
        assert_eq!(
            unwarmed, 0,
            "[G5-P1-4] Micro-slab MUST NOT compute unwarmed anomaly deduction!"
        );
        let (_, eq_init, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &winner,
            &[&*micro_mkt],
            t0 + 10,
            false,
        );
        assert_eq!(
            eq_init, 1_000_000_000,
            "[G5-P1-4] Positive micro-slab uPnL must be clamped once to $0, NEVER double-deducted!"
        );

        // `[G5-P2-1]`: Execute a micro-slab trade & verify `cashback_pool == 0` (20% creator + 80% net protocol!)
        micro_mkt.mark_price_q64 = AlignedI128::from_i128(100_000_000i128 << 64);
        micro_mkt.d_eff_micro_usdc = 50_000_000_000;
        let mut mm = alloc_zeroed_pod::<MarginAccount>();
        mm.owner = [0x51u8; 32];
        mm.set_margin_key_prefix(0x5151_0001);
        mm.usdc_balance_micro = 5_000_000_000;
        let mut tk = alloc_zeroed_pod::<MarginAccount>();
        tk.owner = [0x52u8; 32];
        tk.set_margin_key_prefix(0x5252_0002);
        tk.usdc_balance_micro = 5_000_000_000;
        let rel100 = (100 - micro_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 20,
            &mut micro_mkt,
            &mut micro_slab,
            &mut mm,
            &[],
            &PlaceMakerArgs {
                side: 0,
                is_no: 0,
                price_bps: rel100,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut mm_s: [&mut MarginAccount; 1] = [&mut *mm];
        execute_hybrid_trade_with_markets(
            &global,
            t0 + 21,
            &mut micro_mkt,
            &mut micro_slab,
            &mut tk,
            &mut mm_s,
            &[],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: rel100,
                max_lots: 10,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        assert_eq!(
            micro_mkt.cashback_pool_micro_usdc(),
            0,
            "[G5-P2-1] Micro-slab cashback MUST be 0!"
        );
        assert!(micro_slab.header.micro_creator_fee_accrued_micro() > 0);
        // Close position so OI == 0, then reclaim bond (enters WIND_DOWN) and verify Action 1 STILL claims fees (`[G5-P2-5]`)!
        place_maker_order_with_markets(
            &global,
            t0 + 22,
            &mut micro_mkt,
            &mut micro_slab,
            &mut mm,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: rel100,
                qty_lots: 10,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        let mut mm_s2: [&mut MarginAccount; 1] = [&mut *mm];
        execute_hybrid_trade_with_markets(
            &global,
            t0 + 23,
            &mut micro_mkt,
            &mut micro_slab,
            &mut tk,
            &mut mm_s2,
            &[],
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: rel100,
                max_lots: 10,
                tif: TIF_FILL_OR_KILL,
            },
        )
        .unwrap();
        assert_eq!(micro_mkt.open_interest_lots, 0);
        let reclaimed_pre = manage_micro_slab(
            t0 + 24,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator.owner.clone(),
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_RECLAIM_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(reclaimed_pre, MICRO_MIN_BOND_MICRO_USDC);
        assert!(micro_mkt.is_micro_slab_wind_down());
        let expected_fees = micro_slab.header.micro_creator_fee_accrued_micro();
        let claimed = manage_micro_slab(
            t0 + 25,
            &global,
            &mut micro_mkt,
            &mut micro_slab,
            &creator.owner.clone(),
            Some(&mut creator),
            None,
            &[],
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_CLAIM_CREATOR_FEES,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(
            claimed, expected_fees,
            "[G5-P2-5] Unclaimed creator fees MUST NOT be stranded after pre-grad bond reclaim!"
        );
        assert_eq!(micro_slab.header.micro_creator_fee_accrued_micro(), 0);

        // === [G5-P1-5]: `0x45 ConvertNegRiskSimplex` unlocks graduated micro-slab holders with trailing `extra_markets` ===
        let mut sx0 = alloc_zeroed_pod::<MarketState>();
        let mut sxs0 = alloc_zeroed_pod::<OrderbookSlab>();
        let mut sx1 = alloc_zeroed_pod::<MarketState>();
        let mut sxs1 = alloc_zeroed_pod::<OrderbookSlab>();
        for (idx, (m, s, init_bps)) in [
            (&mut sx0, &mut sxs0, 6_000u16),
            (&mut sx1, &mut sxs1, 6_000u16),
        ]
        .into_iter()
        .enumerate()
        {
            init_market_and_slab_full(
                &mut global,
                m,
                s,
                [60 + idx as u8; 32],
                [70 + idx as u8; 32],
                [80 + idx as u8; 32],
                [0u8; 32],
                t0,
                &InitMarketArgs {
                    market_id: 60 + idx as u16,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 255,
                    resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                    comparison_op: 0,
                    bump: 230,
                    vault_bump: 229,
                    slab_bump: 228,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 6,
                    base_taker_fee_bps: 10,
                    base_maker_rebate_bps: 0,
                    amm_f_base_bps: 10,
                    init_mark_prob_or_price_bps: init_bps,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: t0 + 86_400,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 10_000,
                    init_d_eff_micro_usdc: 10_000_000_000,
                    resolution_spec_hash: [0x55u8; 32],
                },
                None,
                Some(SimplexMarketInitExt {
                    simplex_group_id: 7,
                    simplex_n_outcomes: 2,
                    simplex_outcome_idx: idx as u8,
                    simplex_anchor_market_id: 60,
                }),
                None,
                None,
                None,
                None,
            )
            .unwrap();
        }

        let sx_args = ConvertNegRiskSimplexArgs {
            simplex_group_id: 7,
            n_outcomes: 2,
            max_q_lots: 50,
            min_surplus_micro_usdc: 1,
        };
        // Pre-grad micro-slab holder (`winner`) is STILL rejected `UnauthorizedCaller` even with `micro_mkt` passed!
        {
            let mut sx_arr: [&mut MarketState; 2] = [&mut *sx0, &mut *sx1];
            assert_eq!(
                convert_neg_risk_simplex_with_extra(
                    &global,
                    t0 + 30,
                    &mut sx_arr,
                    &[&*micro_mkt],
                    &mut winner,
                    &sx_args,
                )
                .unwrap_err(),
                MeridianError::UnauthorizedCaller
            );
        }
        // Now graduate `micro_mkt`!
        set_micro_mode(
            &mut micro_mkt,
            &mut micro_slab.header,
            MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED,
        );
        // Without trailing `extra_markets`, graduated holder fails closed (`UnauthorizedCaller`)
        {
            let mut sx_arr: [&mut MarketState; 2] = [&mut *sx0, &mut *sx1];
            assert_eq!(
                convert_neg_risk_simplex_with_extra(
                    &global,
                    t0 + 31,
                    &mut sx_arr,
                    &[],
                    &mut winner,
                    &sx_args,
                )
                .unwrap_err(),
                MeridianError::UnauthorizedCaller
            );
        }
        // WITH trailing graduated `micro_mkt` in `extra_markets`, `0x45` SUCCEEDS!
        {
            let mut sx_arr: [&mut MarketState; 2] = [&mut *sx0, &mut *sx1];
            let res = convert_neg_risk_simplex_with_extra(
                &global,
                t0 + 32,
                &mut sx_arr,
                &[&*micro_mkt],
                &mut winner,
                &sx_args,
            )
            .unwrap();
            assert!(res.q_lots > 0);
            assert!(res.keeper_tip_micro_usdc > 0);
        }
    }

    #[test]
    fn test_gate5c_p2_2_0x46_binary_inventory_ignores_tranched_collar_slot() {
        use crate::hybrid_router::execute_atomic_pair_flow;
        use crate::payloads::{AtomicPairFlowArgs, PAIR_MODE_EXACT_FOK};
        use crate::state::{LEVERAGE_MODE_SPOT_1X, LEVERAGE_MODE_TRANCHED_COLLAR};
        use meridian_math::ONE_Q64;

        let t0 = 1_700_000_000i64;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [1u8; 32],
            [[2u8; 32]; 5],
            t0,
            &InitGlobalArgs {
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
            },
        )
        .unwrap();

        let mut perp_mkt = alloc_zeroed_pod::<MarketState>();
        let mut perp_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut perp_mkt,
            &mut perp_slab,
            [10u8; 32],
            [11u8; 32],
            [12u8; 32],
            [13u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 253,
                vault_bump: 252,
                slab_bump: 251,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 5,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 10,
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

        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [20u8; 32],
            [21u8; 32],
            [22u8; 32],
            [23u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 3,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 249,
                vault_bump: 248,
                slab_bump: 247,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 10,
                base_maker_rebate_bps: 0,
                amm_f_base_bps: 10,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: t0 + 86_400,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 50_000_000_000,
                resolution_spec_hash: [0x77u8; 32],
            },
        )
        .unwrap();
        bin_mkt.mark_price_q64 = AlignedI128::from_i128((ONE_Q64 * 5_000) / 10_000);

        // Underwater-IM taker (`pre_h_init < 10_000`) holding:
        // - Perp #1: +10 lots @ $200 ($200 IM req)
        // - Binary #3 slot 0: TRANCHED_COLLAR (100 YES lots, floor 4000 bps -> $10 mark)
        // - Binary #3 slot 1: SPOT_1X (20 YES lots @ 5000 bps -> $10 mark)
        // USDC = $160 -> equity = $160 + $10 (collar) + $10 (spot) = $180 < IM ($200 + $10 + $10 = $220) -> pre_h_init < 10_000!
        // Selling 1 lot Perp #1 @ $200 + 5 lots SPOT_1X YES on Binary #3 @ 5000 bps strictly de-risks BOTH legs!
        // Before `[G5-P2-2]`, `binary_inventory_for_market` matched slot 0 (TRANCHED_COLLAR = 100) before AND after,
        // so `post_pos (100) < pre_pos (100)` was FALSE and falsely rejected the legitimate de-risk!
        let mut taker = alloc_zeroed_pod::<MarginAccount>();
        taker.owner = [0x31u8; 32];
        taker.set_margin_key_prefix(0x3131_0001);
        taker.usdc_balance_micro = 160_000_000;
        taker.perp_positions[0].is_active = 1;
        taker.perp_positions[0].market_id = 1;
        taker.perp_positions[0].risk_group_id = 0;
        taker.perp_positions[0].base_lots = 10;
        taker.perp_positions[0].quote_entry_micro_usdc = -2_000_000_000;
        taker.perp_positions[0].oi_mult_init_bps = 10_000;
        taker.perp_positions[0].oi_mult_maint_bps = 10_000;
        // Slot 0 = TRANCHED_COLLAR on market #3
        taker.outcome_positions[0].is_active = 1;
        taker.outcome_positions[0].market_id = 3;
        taker.outcome_positions[0].risk_group_id = 255;
        taker.outcome_positions[0].leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
        taker.outcome_positions[0].yes_lots = 100;
        taker.outcome_positions[0].collar_floor_bps = 4_000;
        taker.outcome_positions[0].collar_liq_buffer_bps = 200;
        taker.outcome_positions[0].tranche_trader_collateral_micro = 10_000_000;
        taker.outcome_positions[0].tranche_tail_debt_micro = 40_000_000;
        // Slot 1 = SPOT_1X on market #3
        taker.outcome_positions[1].is_active = 1;
        taker.outcome_positions[1].market_id = 3;
        taker.outcome_positions[1].risk_group_id = 255;
        taker.outcome_positions[1].leverage_mode = LEVERAGE_MODE_SPOT_1X;
        taker.outcome_positions[1].yes_lots = 20;
        taker.sync_active_masks();
        perp_mkt.open_interest_lots = 10;

        let (pre_h_i, _, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &taker,
            &[&*perp_mkt, &*bin_mkt],
            t0 + 1,
            false,
        );
        assert!(
            pre_h_i < 10_000,
            "Taker must start below IM: pre_h_i={pre_h_i}"
        );

        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        maker.owner = [0x32u8; 32];
        maker.set_margin_key_prefix(0x3232_0002);
        maker.usdc_balance_micro = 50_000_000_000;
        let tick_200 = (200 - perp_slab.header.base_global_tick) as u16;
        place_maker_order_with_markets(
            &global,
            t0 + 2,
            &mut perp_mkt,
            &mut perp_slab,
            &mut maker,
            &[],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: tick_200,
                qty_lots: 10,
                client_id: 1,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        place_maker_order_with_markets(
            &global,
            t0 + 2,
            &mut bin_mkt,
            &mut bin_slab,
            &mut maker,
            &[&*perp_mkt],
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_000,
                qty_lots: 20,
                client_id: 2,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();

        let mut makers: [&mut MarginAccount; 1] = [&mut *maker];
        let res = execute_atomic_pair_flow(
            &global,
            t0 + 3,
            &mut perp_mkt,
            &mut perp_slab,
            &mut bin_mkt,
            &mut bin_slab,
            &mut taker,
            &mut makers,
            &[],
            &AtomicPairFlowArgs {
                mode: PAIR_MODE_EXACT_FOK,
                flags: 0,
                side_a: 0, // Sell Perp #1
                is_no_a: 0,
                limit_price_a_bps: tick_200,
                side_b: 0, // Sell SPOT_1X YES on Binary #3
                is_no_b: 0,
                limit_price_b_bps: 5_000,
                ratio_a: 1,
                ratio_b: 5,
                min_bundles: 1,
                max_bundles: 1,
                max_net_debit_per_bundle_micro: 0,
            },
        )
        .unwrap();
        assert_eq!(res.bundles_filled, 1);
        assert_eq!(taker.perp_positions[0].base_lots, 9);
        assert_eq!(taker.outcome_positions[0].yes_lots, 100); // Collar slot untouched
        assert_eq!(taker.outcome_positions[1].yes_lots, 15); // SPOT_1X reduced 20 -> 15!
    }

    // ========================================================================
    // V6.2 UNIVERSAL PERMISSIONLESS MARKETS — ALL 6 TYPES & RED-TEAM INVARIANTS
    // ========================================================================

    #[test]
    fn test_v6_2_type2_pyth_binary_cash_only_maker_autocancel_0x32_0x24_ban_and_reclaim() {
        let t0: i64 = 1_740_000_000;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [9u8; 32],
            [[1u8; 32], [2u8; 32], [3u8; 32], [4u8; 32], [5u8; 32]],
            t0,
            &InitGlobalArgs {
                usdc_mint: [1u8; 32],
                jitosol_mint: [2u8; 32],
                jito_stake_pool: [3u8; 32],
                insurance_vault: [4u8; 32],
                pyth_lazer_storage: [5u8; 32],
                dcr_council_merkle_root: [6u8; 32],
                group_spot_micro_usdc: [200_000_000, 100_000_000_000, 50_000_000],
                group_maint_radius_bps: [500, 500, 500],
                group_init_radius_bps: [1_000, 1_000, 1_000],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 3,
                bump: 255,
                _pad: [0; 6],
            },
        )
        .unwrap();
        global.add_protocol_usdc_float_cents(10_000_000); // $100k Core float

        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        creator.owner = [0xC1u8; 32];
        creator.subaccount_id = 0;
        creator.set_margin_key_prefix(0xC100_0001);
        creator.usdc_balance_micro = 50_000_000_000; // $50k

        let mut bin_mkt = alloc_zeroed_pod::<MarketState>();
        let mut bin_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let mut creator_lp = alloc_zeroed_pod::<LpPosition>();

        // 1. Launch Type 2 Permissionless Pyth Binary (`$100` bond + seeded `pm-AMM` LP shares)
        let expiry = t0 + 86_400;
        let init_args = InitMarketArgs {
            market_id: 0x8010,
            instrument_kind: INSTRUMENT_BINARY_OUTCOME,
            risk_group_id: 255,
            resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
            comparison_op: COMPARE_GREATER_OR_EQUAL,
            bump: 250,
            vault_bump: 249,
            slab_bump: 248,
            _pad0: [0; 3],
            pyth_lazer_feed_id: 6,
            base_taker_fee_bps: 20,
            base_maker_rebate_bps: -5,
            amm_f_base_bps: 20,
            init_mark_prob_or_price_bps: 5_000,
            lot_size_micro_usdc: 1_000_000,
            expiry_ts_s: expiry,
            parametric_strike_micro_usdc: 210_000_000, // $210
            amm_initial_l_lots: 1_000,
            init_d_eff_micro_usdc: 0,
            resolution_spec_hash: [0xABu8; 32],
        };
        let mext = MicroSlabInitExt {
            bond_micro_usdc: MICRO_MIN_BOND_BINARY_MICRO_USDC,
            creator_subaccount_id: 0,
            _pad: [0; 6],
        };
        let creator_usdc_before = creator.usdc_balance_micro;
        init_market_and_slab_v6(
            &mut global,
            &mut bin_mkt,
            &mut bin_slab,
            [0x10u8; 32],
            [0x11u8; 32],
            [0x12u8; 32],
            [0u8; 32],
            t0,
            &init_args,
            None,
            None,
            None,
            None,
            None,
            Some((mext, &mut creator, &[])),
            None,
            Some(&mut creator_lp),
        )
        .unwrap();

        // Verify exact RT-P0-10 seed + bond debit and CreatorLpPosition ownership + 0 SPL drift!
        let init_seed_usdc = (bin_mkt.vault_minted_pairs_lots * 1_000_000) as i64;
        assert_eq!(creator_lp.lp_shares, 1_000);
        assert_eq!(creator_lp.owner, creator.owner);
        assert_eq!(
            creator.usdc_balance_micro,
            creator_usdc_before - (MICRO_MIN_BOND_BINARY_MICRO_USDC as i64) - init_seed_usdc
        );
        assert_eq!(bin_mkt.resolution_spec_hash, [0xABu8; 32]);
        assert_eq!(bin_mkt.last_lazer_ts_us, 0); // RT-P0-8 FIRST_ORACLE_SYNCED starts at 0!

        // 2. RT-P0-8: Trading & LP deposit MUST fail before first `0x02` Pyth Lazer print lands!
        let mut trader = alloc_zeroed_pod::<MarginAccount>();
        trader.owner = [0x71u8; 32];
        trader.set_margin_key_prefix(0x7100_0001);
        trader.usdc_balance_micro = 500_000_000; // $500 USDC
        trader.sol_lamports = 10_000_000_000; // 10 SOL ($2k)
        assert_eq!(
            execute_hybrid_trade(
                &global,
                t0 + 5,
                &mut bin_mkt,
                &mut bin_slab,
                &mut trader,
                &mut [],
                &HybridTradeArgs {
                    side: 1,
                    is_no: 0,
                    limit_price_bps: 6_000,
                    max_lots: 10,
                    tif: TIF_IMMEDIATE_OR_CANCEL,
                },
            )
            .unwrap_err(),
            MeridianError::OracleStaleOrInvalid
        );

        // First `0x02` Pyth Lazer sync lands -> unlocks trading (and MUST NOT overwrite Binary mark_price_q64!)
        let pre_mark_q64 = bin_mkt.mark_price_q64;
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut bin_mkt,
            Some(&mut bin_slab),
            ((t0 + 10) as u64) * 1_000_000,
            205_000_000,
            10,
            None,
            None,
            None,
            11_850,
            0,
        )
        .unwrap();
        assert_eq!(bin_mkt.last_lazer_ts_us, ((t0 + 10) as u64) * 1_000_000);
        // `0x02` updates `index_price_q64` to exact `$205` spot (never clamped toward `0.50`!)
        // and lets OR-pm-AMM smoothly reprice probability downward (`$205 < $250` strike, still `< 1.0`).
        assert_eq!(bin_mkt.index_price_q64.to_i128() >> 64, 205_000_000);
        assert!(
            bin_mkt.mark_price_q64.to_i128() > 0
                && bin_mkt.mark_price_q64.to_i128() < pre_mark_q64.to_i128()
        );

        // 3. RT-P0-2: 0x32 OpenTranchedCollar & 0x24 LiquidateCollarStop MUST unconditionally reject micro markets!
        let mut tail_vault = alloc_zeroed_pod::<LiquidityVault>();
        tail_vault.vault_kind = VAULT_KIND_JUNIOR_TAIL;
        tail_vault.total_equity_micro_usdc = 100_000_000_000;
        assert_eq!(
            open_tranched_collar(
                &global,
                t0 + 11,
                &mut bin_mkt,
                &mut bin_slab,
                &mut trader,
                &mut tail_vault,
                &mut [],
                &TranchedCollarArgs {
                    lots: 10,
                    limit_price_bps: 7_000,
                    floor_bps: 3_000,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        assert_eq!(
            liquidate_collar_stop(
                t0 + 11,
                &global,
                &mut bin_mkt,
                &mut trader,
                &mut creator,
                &mut tail_vault,
                &LiquidateCollarStopArgs {
                    outcome_slot_idx: 0,
                    _pad: 0,
                    max_lots: 10,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // 4. RT-P0-1: Cash-only USDC (zero SOL margin borrowing!) AND ban ORDER_FLAG_ORACLE_PEGGED!
        assert_eq!(
            place_maker_order(
                &global,
                t0 + 12,
                &mut bin_mkt,
                &mut bin_slab,
                &mut trader,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 4_500,
                    qty_lots: 10,
                    client_id: 1,
                    flags: ORDER_FLAG_ORACLE_PEGGED,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // Trader has $500 USDC + 10 SOL ($2k): buying 2,000 YES @ 50% ($1,000 > $500 cash) MUST fail despite SOL!
        assert_eq!(
            place_maker_order(
                &global,
                t0 + 12,
                &mut bin_mkt,
                &mut bin_slab,
                &mut trader,
                &PlaceMakerArgs {
                    side: 1,
                    is_no: 0,
                    price_bps: 4_000,
                    qty_lots: 2_000, // costs $800 > $500 cash
                    client_id: 2,
                    flags: ORDER_FLAG_POST_ONLY,
                    peg_or_ttl: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InsufficientMargin
        );

        // 5. `#219 Point 4` Adversarial Shared-Account Resting Bid -> Core Perp Loss -> Maker Auto-Cancel (0 debt jump!)
        let mut maker = alloc_zeroed_pod::<MarginAccount>();
        maker.owner = [0x81u8; 32];
        maker.set_margin_key_prefix(0x8100_0001);
        maker.usdc_balance_micro = 100_000_000; // +$100 USDC
        maker.sol_lamports = 10_000_000_000; // +10 SOL
                                             // Post $100 resting YES bid @ 50% (200 lots) -> usdc = $0, locked = $100, debt = $0!
        place_maker_order(
            &global,
            t0 + 13,
            &mut bin_mkt,
            &mut bin_slab,
            &mut maker,
            &PlaceMakerArgs {
                side: 1,
                is_no: 0,
                price_bps: 5_000,
                qty_lots: 200,
                client_id: 10,
                flags: ORDER_FLAG_POST_ONLY,
                peg_or_ttl: 0,
            },
        )
        .unwrap();
        assert_eq!(maker.usdc_balance_micro, 0);
        assert_eq!(maker.locked_order_usdc_micro, 100_000_000);
        // Simulate Core Perp realized loss pushing `usdc = -$500` (`debt = $400` because `usdc + locked = -$400`)
        maker.usdc_balance_micro = -500_000_000;
        let debt_before = maker.realized_borrowed_usdc_cents();
        assert_eq!(debt_before, 40_000); // $400.00 in cents
                                         // Give taker 200 YES shares to sell into maker's resting bid!
        let buy_res = execute_hybrid_trade(
            &global,
            t0 + 14,
            &mut bin_mkt,
            &mut bin_slab,
            &mut trader,
            &mut [],
            &HybridTradeArgs {
                side: 1,
                is_no: 0,
                limit_price_bps: 7_000,
                max_lots: 200,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(buy_res.total_filled_lots, 200);
        // Verify RT-P1-1: 20% creator fee from pm-AMM protocol slice accrued in `bin_slab.header[7]`!
        assert!(bin_slab.header.micro_creator_fee_accrued_micro() > 0);
        // Verify RT-P0-1: Unresolved permissionless binary shares contribute `$0` to SPAN equity!
        let (_, eq_with_shares, req_with_shares, _) =
            evaluate_margin_account_span_health_with_markets(
                &global,
                &trader,
                &[&*bin_mkt],
                t0 + 14,
                false,
            );
        let (_, eq_cash_only, _, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &MarginAccount {
                usdc_balance_micro: trader.usdc_balance_micro,
                sol_lamports: trader.sol_lamports,
                ..*alloc_zeroed_pod::<MarginAccount>()
            },
            &[],
            t0 + 14,
            false,
        );
        assert_eq!(eq_with_shares, eq_cash_only);
        assert_eq!(req_with_shares, 0);
        // `[RUST-P1-1]`: Even when `bin_mkt` is omitted from `markets` (`&[]`), `market_id >= 0x8000`
        // outcome slots MUST fail-closed to `$0` unrealized PnL and `$0` macro req!
        let (_, eq_omitted, req_omitted, _) =
            evaluate_margin_account_span_health_with_markets(&global, &trader, &[], t0 + 14, false);
        assert_eq!(eq_omitted, eq_cash_only);
        assert_eq!(req_omitted, 0);

        // Now taker sells 200 YES into maker's resting bid -> maker MUST be auto-cancelled with ZERO debt jump!
        let mut makers: [&mut MarginAccount; 1] = [&mut *maker];
        let sell_res = execute_hybrid_trade(
            &global,
            t0 + 15,
            &mut bin_mkt,
            &mut bin_slab,
            &mut trader,
            &mut makers,
            &HybridTradeArgs {
                side: 0,
                is_no: 0,
                limit_price_bps: 4_000,
                max_lots: 200,
                tif: TIF_IMMEDIATE_OR_CANCEL,
            },
        )
        .unwrap();
        assert_eq!(sell_res.maker_auto_cancelled_lots, 200);
        assert_eq!(maker.locked_order_usdc_micro, 0);
        assert_eq!(maker.usdc_balance_micro, -400_000_000); // $100 locked refunded cleanly!
        assert_eq!(maker.realized_borrowed_usdc_cents(), debt_before); // EXACT 0 debt jump!

        // 6. Settle at expiry ($220 >= $210 -> YES) + Post-Resolution Bond Reclaim (`0x47:2`) + Creator LP withdraw (`0x31`)!
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut bin_mkt,
            Some(&mut bin_slab),
            (expiry as u64) * 1_000_000,
            220_000_000,
            10,
            None,
            None,
            None,
            11_850,
            0,
        )
        .unwrap();
        let res_bps = settle_parametric_market(&mut bin_mkt, expiry + 1).unwrap();
        assert_eq!(res_bps, 10_000);

        // Action 0 (GRADUATE) MUST reject Outcome markets (`RT-P0-11`)!
        assert_eq!(
            manage_micro_slab_v6(
                expiry + 2,
                &global,
                &mut bin_mkt,
                &mut bin_slab,
                &creator.owner,
                None,
                None,
                &[],
                None,
                None,
                &ManageMicroSlabArgs::with_grad_dispersion(0, 1_000, expiry + 2),
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        // Action 2 (RECLAIM_BOND) succeeds post-resolution even BEFORE trader redeems or LP exits (`RT-P0-11`)!
        let creator_owner = creator.owner;
        let reclaimed = manage_micro_slab_v6(
            expiry + 2,
            &global,
            &mut bin_mkt,
            &mut bin_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            None,
            None,
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_RECLAIM_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(reclaimed, MICRO_MIN_BOND_BINARY_MICRO_USDC);
        assert_eq!(bin_mkt.market_status, MARKET_STATUS_RESOLVED); // Kept RESOLVED for 0x43/0x31!

        // Creator withdraws LP shares via `0x31` post-resolution cleanly!
        let (lp_y, lp_n, lp_u) = provide_pm_amm_liquidity_with_markets(
            Some(&global),
            expiry + 3,
            &mut bin_mkt,
            &mut creator,
            &mut creator_lp,
            &[],
            &PmAmmLpArgs {
                is_deposit: 0,
                share_amount: 1_000,
            },
        )
        .unwrap();
        assert!(lp_y > 0 || lp_n > 0 || lp_u > 0);
        assert_eq!(creator_lp.lp_shares, 0);
        // Creator redeems winning shares cleanly via `0x43`!
        let _ = redeem_resolved_outcome(
            &mut bin_mkt,
            &mut creator,
            None,
            &RedeemArgs { market_id: 0x8010 },
        )
        .unwrap();
    }

    #[test]
    fn test_v6_2_type3_simplex_partition_lp_exit_or_guard_0x03_locked_spot_and_action7_qnet_drift()
    {
        let t0: i64 = 1_740_000_000;
        let expiry = t0 + 86_400;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [9u8; 32],
            [[1u8; 32]; 5],
            t0,
            &InitGlobalArgs {
                usdc_mint: [1u8; 32],
                jitosol_mint: [2u8; 32],
                jito_stake_pool: [3u8; 32],
                insurance_vault: [4u8; 32],
                pyth_lazer_storage: [5u8; 32],
                dcr_council_merkle_root: [6u8; 32],
                group_spot_micro_usdc: [200_000_000, 100_000_000_000, 50_000_000],
                group_maint_radius_bps: [500, 500, 500],
                group_init_radius_bps: [1_000, 1_000, 1_000],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 3,
                bump: 255,
                _pad: [0; 6],
            },
        )
        .unwrap();

        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        // Choose a creator prefix with bit 0 == 1 (`0x...1`) to prove `[P0-A]` never flips `OR_FLAG_ENABLED`!
        creator.owner = [0xD1u8; 32];
        creator.set_margin_key_prefix(0xD100_0001);
        creator.usdc_balance_micro = 100_000_000_000;

        let anchor_id: u16 = 0x8020;
        let mut mkts: [Box<MarketState>; 3] =
            [alloc_zeroed_pod(), alloc_zeroed_pod(), alloc_zeroed_pod()];
        let mut slabs: [Box<OrderbookSlab>; 3] =
            [alloc_zeroed_pod(), alloc_zeroed_pod(), alloc_zeroed_pod()];
        let mut lps: [Box<LpPosition>; 3] =
            [alloc_zeroed_pod(), alloc_zeroed_pod(), alloc_zeroed_pod()];

        // Contiguous disjoint half-open partition: `[0, $180)`, `[$180, $210)`, `[$210, +inf)`
        let k1: u64 = 180_000_000;
        let k2: u64 = 210_000_000;
        let k2_le = k2.to_le_bytes();
        let pad_k2 = [k2_le[0], k2_le[1], k2_le[2], k2_le[3], k2_le[4], k2_le[5]];

        let specs = [
            (
                0u8,
                COMPARE_STRICTLY_LESS,
                k1,
                [0u8; 6],
                MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
                3_500u16,
            ),
            (1u8, COMPARE_IN_RANGE, k1, pad_k2, 0u64, 4_000u16),
            (2u8, COMPARE_GREATER_OR_EQUAL, k2, [0u8; 6], 0u64, 3_500u16),
        ];

        for &(idx, cmp_op, strike, pad, bond, init_p) in &specs {
            let i = idx as usize;
            let args = InitMarketArgs {
                market_id: anchor_id + (idx as u16),
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_PARAMETRIC_PYTH,
                comparison_op: cmp_op,
                bump: 250 - idx,
                vault_bump: 240 - idx,
                slab_bump: 230 - idx,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 15,
                base_maker_rebate_bps: -3,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: init_p,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: expiry,
                parametric_strike_micro_usdc: strike,
                amm_initial_l_lots: 2_000,
                init_d_eff_micro_usdc: 0,
                resolution_spec_hash: [0x20 + idx; 32],
            };
            let sext = SimplexMarketInitExt {
                simplex_group_id: anchor_id,
                simplex_n_outcomes: 3,
                simplex_outcome_idx: idx,
                simplex_anchor_market_id: anchor_id,
            };
            let mext = MicroSlabInitExt {
                bond_micro_usdc: bond,
                creator_subaccount_id: 0,
                _pad: pad,
            };
            if i == 0 {
                init_market_and_slab_v6(
                    &mut global,
                    &mut mkts[0],
                    &mut slabs[0],
                    [0x20u8; 32],
                    [0x21u8; 32],
                    [0x22u8; 32],
                    [0u8; 32],
                    t0,
                    &args,
                    None,
                    Some(sext),
                    None,
                    None,
                    None,
                    Some((mext, &mut creator, &[])),
                    None,
                    Some(&mut lps[0]),
                )
                .unwrap();
            } else {
                let (head, tail) = mkts.split_at_mut(i);
                init_market_and_slab_v6(
                    &mut global,
                    &mut tail[0],
                    &mut slabs[i],
                    [0x20 + idx; 32],
                    [0x21 + idx; 32],
                    [0x22 + idx; 32],
                    [0u8; 32],
                    t0,
                    &args,
                    None,
                    Some(sext),
                    None,
                    None,
                    None,
                    Some((mext, &mut creator, &[])),
                    Some(&mut head[0]),
                    Some(&mut lps[i]),
                )
                .unwrap();
            }
        }

        // Verify `[P0-A]`: `or_flags() == 0`, `or_pm_amm_enabled() == false`, `or_z_offset_q64() == 0` even with odd creator prefix!
        assert_eq!(mkts[0].simplex_init_mask(), 0b111);
        assert_eq!(mkts[1].upper_strike_micro_usdc(), k2);
        assert!(!mkts[0].or_pm_amm_enabled());
        assert_eq!(mkts[0].or_flags(), 0);
        assert_eq!(mkts[0].or_z_offset_q64(), 0);
        assert_eq!(mkts[1].or_z_offset_q64(), 0);

        // Verify `[P0-A]` final LP exit (`0x31`) on middle bucket preserves `K_hi` (`_reserved[32]`) & `init_mask` (`_reserved[31]`)!
        let mut mkts_lp_test = mkts[1].clone();
        let mut lp_test = lps[1].clone();
        let mut creator_clone = creator.clone();
        provide_pm_amm_liquidity_with_markets(
            Some(&global),
            t0 + 5,
            &mut mkts_lp_test,
            &mut creator_clone,
            &mut lp_test,
            &[],
            &PmAmmLpArgs {
                is_deposit: 0,
                share_amount: 2_000,
            },
        )
        .unwrap();
        assert_eq!(mkts_lp_test.amm_total_lp_shares, 0);
        assert_eq!(mkts_lp_test.upper_strike_micro_usdc(), k2); // NOT wiped to 0!

        // Sync first Pyth Lazer print across all 3 buckets so `0x45` unlocks
        for i in 0..3 {
            sync_pyth_lazer_and_jito_full(
                &mut global,
                &mut mkts[i],
                Some(&mut slabs[i]),
                ((t0 + 10) as u64) * 1_000_000,
                195_000_000,
                10,
                None,
                None,
                None,
                11_850,
                0,
            )
            .unwrap();
        }

        // Run `0x45` mint-and-sell (`sum P = 110% > 100% -> Q_net > 0`)!
        let mut keeper = alloc_zeroed_pod::<MarginAccount>();
        keeper.owner = [0x99u8; 32];
        keeper.set_margin_key_prefix(0x9900_0001);
        keeper.usdc_balance_micro = 5_000_000_000;
        let conv = {
            let [m0, m1, m2] = &mut mkts;
            let mut refs: [&mut MarketState; 3] = [&mut **m0, &mut **m1, &mut **m2];
            convert_neg_risk_simplex(
                &global,
                t0 + 12,
                &mut refs,
                &mut keeper,
                &ConvertNegRiskSimplexArgs {
                    simplex_group_id: anchor_id,
                    n_outcomes: 3,
                    max_q_lots: 500,
                    min_surplus_micro_usdc: 1,
                },
            )
            .unwrap()
        };
        assert!(conv.q_lots > 0);
        assert!(mkts[0].simplex_net_complete_sets_lots() > 0);

        // Clone cluster to test TWO paths:
        // Path A (`P1-C`): `0x03` expiry settlement locks `S* = $180.00` (exact boundary!) -> leg 0 `<180` NO, leg 1 `[180,210)` YES, leg 2 `>=210` NO,
        //   AND legs 1 & 2 settle directly from locked `anchor._reserved[34]` even with STALE/ZERO Pyth timestamps on legs 1 & 2!
        {
            let mut m_a = [mkts[0].clone(), mkts[1].clone(), mkts[2].clone()];
            let mut s_a = [slabs[0].clone(), slabs[1].clone(), slabs[2].clone()];
            sync_pyth_lazer_and_jito_full(
                &mut global,
                &mut m_a[0],
                Some(&mut s_a[0]),
                (expiry as u64) * 1_000_000,
                180_000_000, // Exact boundary K1 = $180!
                10,
                None,
                None,
                None,
                11_850,
                0,
            )
            .unwrap();
            // Intentionally wipe child legs' Pyth print to prove `P1-C` reuses locked `S*`!
            m_a[1].last_lazer_ts_us = 0;
            m_a[1].index_price_q64 = AlignedI128::ZERO;
            m_a[2].last_lazer_ts_us = 0;
            m_a[2].index_price_q64 = AlignedI128::ZERO;

            assert_eq!(
                settle_parametric_market(&mut m_a[0], expiry + 1).unwrap(),
                0
            ); // $180 < $180 is FALSE -> NO
            assert_eq!(m_a[0].simplex_settled_spot_micro(), 180_000_000);
            let (head, tail) = m_a.split_at_mut(1);
            assert_eq!(
                settle_parametric_market_with_anchor(&mut tail[0], Some(&mut head[0]), expiry + 1)
                    .unwrap(),
                10_000 // $180 in [$180, $210) -> YES!
            );
            assert_eq!(
                settle_parametric_market_with_anchor(&mut tail[1], Some(&mut head[0]), expiry + 1)
                    .unwrap(),
                0 // $180 >= $210 -> NO!
            );
        }

        // Path B (`#219 P0-B`): Dead-feed `0x47 Action 7 (EMERGENCY_VOID)` with `Q_net > 0` AND `amm_total_lp_shares > 0`
        // -> exact `0 µUSDC` drift across LP exit (`0x31`) + redemption (`0x43`)!
        {
            let total_before: i128 = (0..3)
                .map(|i| mkts[i].net_vault_usdc_micro_with_slab(&slabs[i].header) as i128)
                .sum::<i128>()
                + (creator.usdc_balance_micro as i128)
                + (keeper.usdc_balance_micro as i128);

            let void_ts = expiry + MICRO_EMERGENCY_VOID_PYTH_GRACE_S + 1;
            let p0 = manage_micro_slab_v6(
                void_ts,
                &global,
                &mut mkts[0],
                &mut slabs[0],
                &keeper.owner,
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
            assert_eq!(p0, 3_334);
            assert_eq!(slabs[0].header.micro_bond_micro_usdc(), 0); // Slashed to protocol_fee!
                                                                    // `#233` P1 mirror parity: `MICRO_FLAG_EMERGENCY_VOIDED` (`0x20`) MUST be mirrored into `MarketState._pad_dcr`!
            assert_ne!(mkts[0]._pad_dcr & (MICRO_FLAG_EMERGENCY_VOIDED as u16), 0);
            // Q_net MUST remain untouched on Anchor (`#219 P0-B`)!
            assert!(mkts[0].simplex_net_complete_sets_lots() > 0);

            for (i, slab) in slabs.iter_mut().enumerate().skip(1) {
                let (head, tail) = mkts.split_at_mut(i);
                let pi = manage_micro_slab_v6(
                    void_ts,
                    &global,
                    &mut tail[0],
                    slab,
                    &keeper.owner,
                    None,
                    None,
                    &[],
                    Some(&head[0]),
                    None,
                    &ManageMicroSlabArgs {
                        action: MICRO_ACTION_EMERGENCY_VOID,
                        _pad: [0; 7],
                        amount_micro_usdc: 0,
                    },
                )
                .unwrap();
                assert_eq!(pi, 3_333);
            }
            assert_eq!(p0 + 3_333 + 3_333, 10_000);

            // Creator exits LP on all 3 legs and redeems all shares via `0x43` -> EXACT `0 µUSDC` drift!
            for i in 0..3 {
                provide_pm_amm_liquidity_with_markets(
                    Some(&global),
                    void_ts + 1,
                    &mut mkts[i],
                    &mut creator,
                    &mut lps[i],
                    &[],
                    &PmAmmLpArgs {
                        is_deposit: 0,
                        share_amount: 2_000,
                    },
                )
                .unwrap();
                redeem_resolved_outcome(
                    &mut mkts[i],
                    &mut creator,
                    None,
                    &RedeemArgs {
                        market_id: anchor_id + (i as u16),
                    },
                )
                .unwrap();
            }
            let total_after: i128 = (0..3)
                .map(|i| mkts[i].net_vault_usdc_micro_with_slab(&slabs[i].header) as i128)
                .sum::<i128>()
                + (creator.usdc_balance_micro as i128)
                + (keeper.usdc_balance_micro as i128);
            assert_eq!(total_after, total_before, "Simplex Action 7 drift != 0!");
        }

        // Also prove negative `Q_net < 0` on Anchor NEVER underflows on `Action 7` (`#219 P0-B`)!
        {
            let mut anc = alloc_zeroed_pod::<MarketState>();
            let mut anc_slab = alloc_zeroed_pod::<OrderbookSlab>();
            anc.market_id = 0x8030;
            anc.instrument_kind = INSTRUMENT_BINARY_OUTCOME;
            anc.resolution_kind = RESOLUTION_PARAMETRIC_PYTH;
            anc.market_status = MARKET_STATUS_ACTIVE;
            anc.expiry_ts_s = expiry;
            anc.init_simplex_config(0x8030, 3, 0, 0x8030);
            anc.set_simplex_init_mask(0b111);
            anc.vault_minted_pairs_lots = 10;
            anc.set_simplex_net_complete_sets_lots(-500); // |Q_net| > V_0!
            anc_slab.header.market_id = 0x8030;
            anc_slab
                .header
                .set_micro_bond_micro_usdc(MICRO_MIN_BOND_SIMPLEX_MICRO_USDC);
            set_micro_mode(&mut anc, &mut anc_slab.header, MICRO_FLAG_ISOLATED);

            let res = manage_micro_slab_v6(
                expiry + MICRO_EMERGENCY_VOID_PYTH_GRACE_S + 1,
                &global,
                &mut anc,
                &mut anc_slab,
                &keeper.owner,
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
            assert_eq!(res, 3_334);
            assert_eq!(anc.simplex_net_complete_sets_lots(), -500); // Untouched, zero underflow!
        }
    }

    #[test]
    fn test_v6_2_types_4_5_6_equation_funding_release_and_dcr_void_slash() {
        let t0: i64 = 1_740_000_000;
        let mut global = alloc_zeroed_pod::<GlobalConfig>();
        init_global_config(
            &mut global,
            [9u8; 32],
            [[1u8; 32], [2u8; 32], [3u8; 32], [4u8; 32], [5u8; 32]],
            t0,
            &InitGlobalArgs {
                usdc_mint: [1u8; 32],
                jitosol_mint: [2u8; 32],
                jito_stake_pool: [3u8; 32],
                insurance_vault: [4u8; 32],
                pyth_lazer_storage: [5u8; 32],
                dcr_council_merkle_root: [6u8; 32],
                group_spot_micro_usdc: [200_000_000, 100_000_000_000, 50_000_000],
                group_maint_radius_bps: [500, 500, 400], // r_g2 = 4% MM -> micro floor 10% MM MUST win!
                group_init_radius_bps: [1_000, 1_000, 800],
                sol_lazer_feed_id: 6,
                sol_maint_weight_bps: 8_500,
                sol_init_weight_bps: 8_000,
                jitosol_maint_weight_bps: 8_500,
                jitosol_init_weight_bps: 8_000,
                tee_quorum_threshold: 3,
                bump: 255,
                _pad: [0; 6],
            },
        )
        .unwrap();

        let mut creator = alloc_zeroed_pod::<MarginAccount>();
        creator.owner = [0xE1u8; 32];
        creator.set_margin_key_prefix(0xE100_0001);
        creator.usdc_balance_micro = 50_000_000_000;

        // 1. Type 4 Formula Perp (`RATIO` + Micro): verify `max(eq_req, micro_req)` SPAN floor (`RT-P0-3`)!
        let mut eq_mkt = alloc_zeroed_pod::<MarketState>();
        let mut eq_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_v6(
            &mut global,
            &mut eq_mkt,
            &mut eq_slab,
            [0x40u8; 32],
            [0x41u8; 32],
            [0x42u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 0x8040,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 2,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 20,
                base_maker_rebate_bps: -5,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100, // $100
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 0,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 2,
                eq_op: meridian_math::EQ_OP_RATIO,
                linked_event_mkt_id: 0,
                scale_exp: 3,
            }),
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                    creator_subaccount_id: 0,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
            None,
            None,
        )
        .unwrap();

        let mut eq_trader = alloc_zeroed_pod::<MarginAccount>();
        eq_trader.owner = [0xE2u8; 32];
        eq_trader.set_margin_key_prefix(0xE200_0001);
        eq_trader.usdc_balance_micro = 500_000_000;
        eq_trader.perp_positions[0].is_active = 1;
        eq_trader.perp_positions[0].market_id = 0x8040;
        eq_trader.perp_positions[0].risk_group_id = 2;
        eq_trader.perp_positions[0].base_lots = 10; // $1,000 notional
        eq_trader.perp_positions[0].quote_entry_micro_usdc = -1_000_000_000;
        eq_trader.perp_positions[0].oi_mult_init_bps = 10_000;
        eq_trader.perp_positions[0].oi_mult_maint_bps = 10_000;
        eq_trader.set_contingent_perp_slot(0, true);
        eq_trader.sync_active_masks();
        // `RATIO` standalone MM is `2 * r_g2 = 8% ($80)`, whereas micro MM floor is `10% ($100)` -> MUST return `$100`!
        let (_, _, mm_req, _) = evaluate_margin_account_span_health_with_markets(
            &global,
            &eq_trader,
            &[&*eq_mkt],
            t0 + 5,
            true,
        );
        assert_eq!(mm_req, 100_000_000);

        // 2. Type 5 Funding Rate Swap (`EQ_OP_FUNDING_RATE_EMA` + Micro):
        //    - Source perp Core #1 (`d_eff = $500B`), verify `min(funding_oi_cap, 100 * bond)` (`RT-P0-3`),
        //    - Verify 24h lock + `0x47:2` & `0x47:8` `release_funding_child` (`RT-P0-7`),
        //    - Verify graceful EMA freeze in `0x02` when source enters non-ACTIVE (`RT-P0-7`)!
        let mut src_mkt = alloc_zeroed_pod::<MarketState>();
        let mut src_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab(
            &mut global,
            &mut src_mkt,
            &mut src_slab,
            [0x01u8; 32],
            [0x02u8; 32],
            [0x03u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 1,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 0,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 251,
                vault_bump: 250,
                slab_bump: 249,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 6,
                base_taker_fee_bps: 4,
                base_maker_rebate_bps: -1,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 200,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 500_000_000_000,
                resolution_spec_hash: [0u8; 32],
            },
        )
        .unwrap();

        let mut fund_mkt = alloc_zeroed_pod::<MarketState>();
        let mut fund_slab = alloc_zeroed_pod::<OrderbookSlab>();
        init_market_and_slab_v6(
            &mut global,
            &mut fund_mkt,
            &mut fund_slab,
            [0x50u8; 32],
            [0x51u8; 32],
            [0x52u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 0x8050,
                instrument_kind: INSTRUMENT_LINEAR_PERP,
                risk_group_id: 2,
                resolution_kind: RESOLUTION_PERPETUAL,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0x10, 0x27, 0x00],
                pyth_lazer_feed_id: 0, // RT-P0-8: 0 on Funding Swap!
                base_taker_fee_bps: 20,
                base_maker_rebate_bps: -5,
                amm_f_base_bps: 0,
                init_mark_prob_or_price_bps: 100,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: 0,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 0,
                resolution_spec_hash: [0u8; 32],
            },
            None,
            None,
            Some(MarketEquationInitExt {
                feed_b_id: 0, // par = $100
                eq_op: meridian_math::EQ_OP_FUNDING_RATE_EMA,
                linked_event_mkt_id: 1,
                scale_exp: 0,
            }),
            Some(&src_mkt),
            Some(&mut src_slab),
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                    creator_subaccount_id: 0,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
            None,
            None,
        )
        .unwrap();
        assert!(src_slab.header.has_funding_child());
        assert_eq!(src_slab.header.funding_child_market_id(), 0x8050);
        // RT-P0-3: OI cap MUST enforce `min(funding_oi_cap, 100 * bond)`:
        // (a) With `src d_gate = $500k` (`2.5% = $12.5k = 125 lots @ $100`) < `100 * bond ($50k)`: caps at 125 lots!
        fund_mkt.d_eff_micro_usdc = 500_000_000_000;
        assert!(check_perp_oi_cap(
            &fund_mkt,
            Some(&fund_slab.header),
            125,
            100_000_000
        ));
        assert!(!check_perp_oi_cap(
            &fund_mkt,
            Some(&fund_slab.header),
            126,
            100_000_000
        ));
        // (b) With `src d_gate = $4M` (`2.5% = $100k`) > `100 * bond ($50k)`: caps at `100 * bond` = 500 lots!
        fund_mkt.index_price_q64 = AlignedI128::from_i128((4_000_000_000_000i128) << 64);
        assert!(check_perp_oi_cap(
            &fund_mkt,
            Some(&fund_slab.header),
            500,
            100_000_000
        ));
        assert!(!check_perp_oi_cap(
            &fund_mkt,
            Some(&fund_slab.header),
            501,
            100_000_000
        ));

        // RT-P0-7: Graceful `0x02` EMA freeze when source enters non-ACTIVE (no revert!)
        src_mkt.market_status = MARKET_STATUS_REDUCE_ONLY;
        sync_pyth_lazer_and_jito_full(
            &mut global,
            &mut fund_mkt,
            Some(&mut fund_slab),
            ((t0 + 60) as u64) * 1_000_000,
            0, // price_a_micro == 0 valid for Funding Swap!
            0,
            None,
            None,
            Some(&src_mkt),
            11_850,
            0,
        )
        .unwrap();
        assert_eq!(fund_slab.header.funding_ema_last_ts_s(), t0 + 60);

        // RT-P0-7: Voluntary `0x47:2` RECLAIM_BOND before 24h lock MUST fail!
        let creator_owner = creator.owner;
        assert_eq!(
            manage_micro_slab_v6(
                t0 + 3_600,
                &global,
                &mut fund_mkt,
                &mut fund_slab,
                &creator_owner,
                Some(&mut creator),
                None,
                &[],
                None,
                Some(&mut src_slab),
                &ManageMicroSlabArgs {
                    action: MICRO_ACTION_RECLAIM_BOND,
                    _pad: [0; 7],
                    amount_micro_usdc: 0,
                },
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );
        // After 24h lock, `0x47:2` reclaims `$500` bond AND atomically releases `src_slab._reserved[12]`!
        let rec = manage_micro_slab_v6(
            t0 + MICRO_FUNDING_VOLUNTARY_LOCK_S + 1,
            &global,
            &mut fund_mkt,
            &mut fund_slab,
            &creator_owner,
            Some(&mut creator),
            None,
            &[],
            None,
            Some(&mut src_slab),
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_RECLAIM_BOND,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(rec, MICRO_MIN_BOND_MICRO_USDC);
        assert!(!src_slab.header.has_funding_child());

        // Also test permissionless `0x47:8` (`RELEASE_FUNDING_CHILD`) after bond-slash wind-down!
        src_slab.header.claim_funding_child(0x8050);
        let rel = manage_micro_slab_v6(
            t0 + MICRO_FUNDING_VOLUNTARY_LOCK_S + 2,
            &global,
            &mut fund_mkt,
            &mut fund_slab,
            &[0xFFu8; 32], // permissionless caller!
            None,
            None,
            &[],
            None,
            Some(&mut src_slab),
            &ManageMicroSlabArgs {
                action: MICRO_ACTION_RELEASE_FUNDING_CHILD,
                _pad: [0; 7],
                amount_micro_usdc: 0,
            },
        )
        .unwrap();
        assert_eq!(rel, 1);
        assert!(!src_slab.header.has_funding_child());

        // 3. Type 6 Community DCR:
        //    - Reject zero `resolution_spec_hash`,
        //    - Test `0x47:7` (`EMERGENCY_VOID`) after `expiry + 7d` slashes `$500` bond & resolves `5_000 bps`!
        let mut dcr_mkt = alloc_zeroed_pod::<MarketState>();
        let mut dcr_slab = alloc_zeroed_pod::<OrderbookSlab>();
        let dcr_expiry = t0 + 86_400;
        assert_eq!(
            init_market_and_slab_v6(
                &mut global,
                &mut dcr_mkt,
                &mut dcr_slab,
                [0x60u8; 32],
                [0x61u8; 32],
                [0x62u8; 32],
                [0u8; 32],
                t0,
                &InitMarketArgs {
                    market_id: 0x8060,
                    instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                    risk_group_id: 255,
                    resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                    comparison_op: 0,
                    bump: 250,
                    vault_bump: 249,
                    slab_bump: 248,
                    _pad0: [0; 3],
                    pyth_lazer_feed_id: 0,
                    base_taker_fee_bps: 20,
                    base_maker_rebate_bps: -5,
                    amm_f_base_bps: 15,
                    init_mark_prob_or_price_bps: 5_000,
                    lot_size_micro_usdc: 1_000_000,
                    expiry_ts_s: dcr_expiry,
                    parametric_strike_micro_usdc: 0,
                    amm_initial_l_lots: 0,
                    init_d_eff_micro_usdc: 0,
                    resolution_spec_hash: [0u8; 32], // MUST reject!
                },
                None,
                None,
                None,
                None,
                None,
                Some((
                    MicroSlabInitExt {
                        bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                        creator_subaccount_id: 0,
                        _pad: [0; 6],
                    },
                    &mut creator,
                    &[],
                )),
                None,
                None,
            )
            .unwrap_err(),
            MeridianError::InvalidLeverageParameters
        );

        init_market_and_slab_v6(
            &mut global,
            &mut dcr_mkt,
            &mut dcr_slab,
            [0x60u8; 32],
            [0x61u8; 32],
            [0x62u8; 32],
            [0u8; 32],
            t0,
            &InitMarketArgs {
                market_id: 0x8060,
                instrument_kind: INSTRUMENT_BINARY_OUTCOME,
                risk_group_id: 255,
                resolution_kind: RESOLUTION_NON_PARAMETRIC_DCR,
                comparison_op: 0,
                bump: 250,
                vault_bump: 249,
                slab_bump: 248,
                _pad0: [0; 3],
                pyth_lazer_feed_id: 0,
                base_taker_fee_bps: 20,
                base_maker_rebate_bps: -5,
                amm_f_base_bps: 15,
                init_mark_prob_or_price_bps: 5_000,
                lot_size_micro_usdc: 1_000_000,
                expiry_ts_s: dcr_expiry,
                parametric_strike_micro_usdc: 0,
                amm_initial_l_lots: 0,
                init_d_eff_micro_usdc: 0,
                resolution_spec_hash: [0x66u8; 32],
            },
            None,
            None,
            None,
            None,
            None,
            Some((
                MicroSlabInitExt {
                    bond_micro_usdc: MICRO_MIN_BOND_MICRO_USDC,
                    creator_subaccount_id: 0,
                    _pad: [0; 6],
                },
                &mut creator,
                &[],
            )),
            None,
            None,
        )
        .unwrap();
        assert_eq!(
            required_proposer_bond_for_market(&dcr_mkt),
            MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC
        );

        // Before 7d grace -> MUST reject Action 7!
        assert_eq!(
            manage_micro_slab_v6(
                dcr_expiry + 86_400,
                &global,
                &mut dcr_mkt,
                &mut dcr_slab,
                &[0xFFu8; 32],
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
            .unwrap_err(),
            MeridianError::MarketNotResolved
        );
        // After 7d grace -> permissionlessly voids at 5_000 bps and slashes creator's $500 bond!
        let void_bps = manage_micro_slab_v6(
            dcr_expiry + MICRO_EMERGENCY_VOID_DCR_GRACE_S + 1,
            &global,
            &mut dcr_mkt,
            &mut dcr_slab,
            &[0xFFu8; 32],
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
        assert_eq!(dcr_mkt.market_status, MARKET_STATUS_RESOLVED);
        assert_eq!(dcr_slab.header.micro_bond_micro_usdc(), 0);
        assert_eq!(dcr_mkt.protocol_fee_micro_usdc(), MICRO_MIN_BOND_MICRO_USDC);
        assert_ne!(
            dcr_slab.header.micro_isolation_flags()
                & (MICRO_FLAG_BOND_SLASHED | MICRO_FLAG_EMERGENCY_VOIDED),
            0
        );
    }

    #[test]
    fn pod_raw_helpers_enforce_size_alignment_discriminator_and_roundtrip() {
        let mut aligned_words = vec![0u64; (MARGIN_ACCOUNT_SIZE / 8) + 2];
        let bytes: &mut [u8] = bytemuck::cast_slice_mut(&mut aligned_words);

        // Too-short slice rejected on init, load_ref, and load_mut
        assert_eq!(
            init_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE - 1]).unwrap_err(),
            MeridianError::InvalidAccountSize
        );
        assert_eq!(
            load_pod_ref::<MarginAccount>(&bytes[..MARGIN_ACCOUNT_SIZE - 1]).unwrap_err(),
            MeridianError::InvalidAccountSize
        );
        assert_eq!(
            load_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE - 1]).unwrap_err(),
            MeridianError::InvalidAccountSize
        );

        // Misaligned slice rejected on init, load_ref, and load_mut
        assert_eq!(
            init_pod_mut::<MarginAccount>(&mut bytes[1..1 + MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidAlignment
        );
        assert_eq!(
            load_pod_ref::<MarginAccount>(&bytes[1..1 + MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidAlignment
        );
        assert_eq!(
            load_pod_mut::<MarginAccount>(&mut bytes[1..1 + MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidAlignment
        );

        // Uninitialized buffer rejected by load_ref / load_mut
        assert_eq!(
            load_pod_ref::<MarginAccount>(&bytes[..MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidDiscriminator
        );
        assert_eq!(
            load_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidDiscriminator
        );

        // Initialize, mutate, and re-load idempotently
        {
            let m = init_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE]).unwrap();
            assert_eq!(m.discriminator, DISC_MARGIN_ACCOUNT);
            m.usdc_balance_micro = 42_000_000;
        }
        {
            let m = init_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE]).unwrap();
            assert_eq!(m.usdc_balance_micro, 42_000_000);
            m.usdc_balance_micro = 99_000_000;
        }
        assert_eq!(
            load_pod_ref::<MarginAccount>(&bytes[..MARGIN_ACCOUNT_SIZE])
                .unwrap()
                .usdc_balance_micro,
            99_000_000
        );
        assert_eq!(
            load_pod_mut::<MarginAccount>(&mut bytes[..MARGIN_ACCOUNT_SIZE])
                .unwrap()
                .usdc_balance_micro,
            99_000_000
        );

        // Mismatched discriminator rejected across all three helpers
        assert_eq!(
            init_pod_mut::<MarketState>(&mut bytes[..MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidDiscriminator
        );
        assert_eq!(
            load_pod_ref::<MarketState>(&bytes[..MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidDiscriminator
        );
        assert_eq!(
            load_pod_mut::<MarketState>(&mut bytes[..MARGIN_ACCOUNT_SIZE]).unwrap_err(),
            MeridianError::InvalidDiscriminator
        );
    }
}
