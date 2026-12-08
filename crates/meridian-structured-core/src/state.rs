//! Zero-copy `#[repr(C, align(8))]` POD state accounts and constants for `meridian-structured`.

use bytemuck::{Pod, Zeroable};
use meridian_math::AlignedI128;

use crate::{
    MeridianAccountPod, DISC_FAIR_GENESIS_AUCTION, DISC_GENESIS_BID_RECEIPT,
    DISC_NOTE_RECEIPT_ACCOUNT, DISC_OP_AMM_POOL_STATE, DISC_SERIES_POOL_BINDING,
    DISC_STRUCTURED_NOTE_SERIES, FAIR_GENESIS_AUCTION_SIZE, GENESIS_BID_RECEIPT_SIZE,
    NOTE_RECEIPT_ACCOUNT_SIZE, OP_AMM_POOL_STATE_SIZE, SERIES_POOL_BINDING_SIZE,
    STRUCTURED_LEG_DESC_SIZE, STRUCTURED_NOTE_SERIES_SIZE,
};

// ============================================================================
// CONSTANTS & BITFLAGS
// ============================================================================

pub const MAX_STRUCTURED_LEGS: usize = 6;

pub const LEG_KIND_SPOT: u8 = 0;
pub const LEG_KIND_PERP: u8 = 1;
pub const LEG_KIND_OPTION: u8 = 2;
pub const LEG_KIND_DIGITAL_SIMPLEX: u8 = 3;
pub const LEG_KIND_FIXED_YIELD: u8 = 4;

pub const LEG_FLAG_IS_PUT: u8 = 1 << 0;
pub const LEG_FLAG_IS_ABOVE_DIG: u8 = 1 << 1;
pub const LEG_FLAG_EXTINGUISHED: u8 = 1 << 2;
pub const LEG_FLAG_IS_JITOSOL: u8 = 1 << 3;
pub const LEG_FLAG_IS_BARRIER_DI: u8 = 1 << 4;
pub const LEG_FLAG_IS_KNOCK_OUT: u8 = 1 << 5;
pub const LEG_FLAG_IS_DCR_CREDIT: u8 = 1 << 6;
pub const LEG_FLAG_IS_EQUATION_OR_FUND_SWAP: u8 = 1 << 7;

pub const TEMPLATE_MBASIS_SOL: u8 = 0;
pub const TEMPLATE_SOL_AUTOCALLABLE: u8 = 1;
pub const TEMPLATE_SOL_COVERED_CALL: u8 = 2;
pub const TEMPLATE_BASIS_TRADE: u8 = 3;
pub const TEMPLATE_REVERSE_CONVERTIBLE: u8 = 4;
pub const TEMPLATE_PPN: u8 = 5;
pub const TEMPLATE_DCI: u8 = 6;
pub const TEMPLATE_SHARK_FIN: u8 = 7;
pub const TEMPLATE_LEVERAGED_BOOSTER: u8 = 8;
pub const TEMPLATE_CLN: u8 = 9;
pub const TEMPLATE_ETN: u8 = 10;
pub const TEMPLATE_RANGE_ACCRUAL: u8 = 11;
pub const TEMPLATE_FIXED_YIELD: u8 = 12;
pub const TEMPLATE_DELTA_NEUTRAL_YIELD: u8 = 13;
pub const TEMPLATE_COUNT: u8 = 14;

/// Returns `true` iff `kind` is one of the 14 canonical MERIDIAN structured templates (`0..=13`).
#[inline(always)]
pub const fn is_valid_template_kind(kind: u8) -> bool {
    kind < TEMPLATE_COUNT
}

pub const SERIES_TYPE_FIXED: u8 = 0;
pub const SERIES_TYPE_OPEN_ENDED_VAULT: u8 = 1;

pub const SERIES_STATUS_INIT: u8 = 0;
pub const SERIES_STATUS_ACTIVE: u8 = 1;
pub const SERIES_STATUS_AUTOCALLED_EARLY: u8 = 2;
pub const SERIES_STATUS_KNOCKED_IN: u8 = 3;
pub const SERIES_STATUS_MATURED_PAR: u8 = 4;
pub const SERIES_STATUS_BREAKER_UNWOUND: u8 = 5;
pub const SERIES_STATUS_SETTLED: u8 = 6;
pub const SERIES_STATUS_KNOCKED_OUT: u8 = 7;
pub const SERIES_STATUS_CREDIT_DEFAULT: u8 = 8;
pub const SERIES_STATUS_EMERGENCY_VOID: u8 = 9;

pub const EXEC_SOURCE_OP_AMM: u8 = 0;
pub const EXEC_SOURCE_MAKER_RFQ: u8 = 1;

pub const RECEIPT_FLAG_PLEDGED: u8 = 1 << 0;
pub const RECEIPT_FLAG_NOTICE_PENDING: u8 = 1 << 1;
pub const RECEIPT_FLAG_FULLY_REDEEMED: u8 = 1 << 2;

pub const RECEIPT_POOL_FLAG_BOUND: u8 = 1 << 0;
pub const RECEIPT_POOL_FLAG_CAP_TRACKED: u8 = 1 << 1;

pub const SERIES_EARLY_EXIT_FEE_BPS_MASK: u16 = 0x3FFF;
pub const SERIES_FEE_FLAG_CAP_TRACKED: u16 = 1 << 14;
pub const SERIES_FEE_FLAG_POOL_BOUND: u16 = 1 << 15;

pub const GENESIS_PHASE_INIT: u8 = 0;
pub const GENESIS_PHASE_P1_OPEN: u8 = 1;
pub const GENESIS_PHASE_P1_CHALLENGE: u8 = 2;
pub const GENESIS_PHASE_P2_CCA: u8 = 3;
pub const GENESIS_PHASE_SETTLED: u8 = 4;
pub const GENESIS_PHASE_ABORTED: u8 = 5;
pub const GENESIS_PHASE_TEE_FALLBACK_REVEAL: u8 = 6;

pub const GENESIS_TARGET_SPOT: u8 = 0;
pub const GENESIS_TARGET_PERP: u8 = 1;
pub const GENESIS_TARGET_PREDICTION: u8 = 2;
pub const GENESIS_TARGET_STRUCTURED_NOTE: u8 = 3;

pub const BID_STATUS_COMMITTED: u8 = 0;
pub const BID_STATUS_REVEALED: u8 = 1;
pub const BID_STATUS_CUSTODY_LOCKED: u8 = 2;
pub const BID_STATUS_EARLY_EXITED_POL: u8 = 3;
pub const BID_STATUS_CLAIMED: u8 = 4;
pub const BID_STATUS_CANCELLED: u8 = 5;
pub const BID_STATUS_REFUNDED: u8 = 6;

pub const BID_PHASE_NONE: u8 = 0;
pub const BID_PHASE_1: u8 = 1;
pub const BID_PHASE_2: u8 = 2;
pub const BID_PHASE_ROLLED_P2: u8 = 3;

pub const DEFAULT_MIN_DIGITAL_CLIFF_TAU_MIN: u8 = 30;
pub const DEFAULT_SURVIVAL_WEIGHT_BPS: u16 = 10_000;
pub const GENESIS_HISTOGRAM_BUCKETS: usize = 128;
pub const GENESIS_P2_EPOCHS: usize = 20;

// ============================================================================
// POD STATE ACCOUNTS
// ============================================================================

/// 32-byte descriptor of a single leg inside a `StructuredNoteSeries`.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct StructuredLegDesc {
    pub market_id: u16,           // +0x00 (2 B)
    pub leg_kind: u8, // +0x02 (1 B): 0=SPOT, 1=PERP, 2=OPTION, 3=DIGITAL_SIMPLEX, 4=FIXED_YIELD
    pub flags: u8,    // +0x03 (1 B): LEG_FLAG_*
    pub base_spread_bps: u16, // +0x04 (2 B)
    pub adv_sel_bps: u16, // +0x06 (2 B)
    pub qty_per_share_e6: i64, // +0x08 (8 B): Signed leg qty in 1e-6 units per 1e6 share
    pub strike_micro: u64, // +0x10 (8 B): Strike K (or barrier H) in micro-USDC
    pub tau_days_e4: u32, // +0x18 (4 B): Tenor in 1e-4 days
    pub ext_hedge_floor_bps: u16, // +0x1C (2 B): External MM hedge floor in bps
    pub survival_weight_bps: u16, // +0x1E (2 B): 10_000 = 1.0000
}

/// 512-byte Structured Note Series PDA (`SEED_NOTE_SERIES`).
///
/// Cross-program offsets read by `meridian-clearing` `CollateralExt`:
/// - `discriminator` @ `+0x000` (`0`)
/// - `receipt_mint` @ `+0x030` (`48`)
/// - `nav_per_share_micro` @ `+0x090` (`144`)
/// - `status` @ `+0x0F8` (`248`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct StructuredNoteSeries {
    pub discriminator: u64,                  // +0x000 (8 B)
    pub series_id: u64,                      // +0x008 (8 B)
    pub creator: [u8; 32],                   // +0x010 (32 B)
    pub receipt_mint: [u8; 32],              // +0x030 (32 B)
    pub margin_account: [u8; 32],            // +0x050 (32 B)
    pub usdc_vault: [u8; 32],                // +0x070 (32 B)
    pub nav_per_share_micro: u64,            // +0x090 (8 B)
    pub total_shares_minted: u64,            // +0x098 (8 B)
    pub total_principal_usdc_micro: u64,     // +0x0A0 (8 B)
    pub reserve_buffer_usdc_micro: u64,      // +0x0A8 (8 B)
    pub unvested_discount_pool_micro: u64,   // +0x0B0 (8 B)
    pub cliff_vest_end_ts_s: i64,            // +0x0B8 (8 B)
    pub expiry_ts_s: i64,                    // +0x0C0 (8 B)
    pub next_obs_ts_s: i64,                  // +0x0C8 (8 B)
    pub obs_defer_start_ts_s: i64,           // +0x0D0 (8 B)
    pub last_funding_check_ts_s: i64,        // +0x0D8 (8 B)
    pub strike_price_micro: u64,             // +0x0E0 (8 B)
    pub barrier_ki_micro: u64,               // +0x0E8 (8 B)
    pub coupon_bps: u32,                     // +0x0F0 (4 B)
    pub early_exit_fee_bps: u16,             // +0x0F4 (2 B)
    pub template_kind: u8,                   // +0x0F6 (1 B)
    pub series_type: u8,                     // +0x0F7 (1 B)
    pub status: u8,                          // +0x0F8 (1 B)
    pub obs_index: u8,                       // +0x0F9 (1 B)
    pub obs_count: u8,                       // +0x0FA (1 B)
    pub neg_funding_streak_8h: u8,           // +0x0FB (1 B)
    pub leg_count: u8,                       // +0x0FC (1 B)
    pub bump: u8,                            // +0x0FD (1 B)
    pub auth_bump: u8,                       // +0x0FE (1 B)
    pub mint_bump: u8,                       // +0x0FF (1 B)
    pub legs: [StructuredLegDesc; 6],        // +0x100 (192 B)
    pub settled_spot_micro: u64,             // +0x1C0 (8 B)
    pub settled_payout_per_share_micro: u64, // +0x1C8 (8 B)
    pub pyth_lazer_feed_id: u32,             // +0x1D0 (4 B)
    pub risk_group_id: u8,                   // +0x1D4 (1 B)
    pub knock_in_triggered: u8,              // +0x1D5 (1 B)
    pub coupons_paid_count: u8,              // +0x1D6 (1 B)
    pub circuit_breaker_tripped: u8,         // +0x1D7 (1 B)
    pub spot_collateral_vault: [u8; 32],     // +0x1D8 (32 B)
    pub accrued_spread_usdc_micro: u64,      // +0x1F8 (8 B)
}

impl MeridianAccountPod for StructuredNoteSeries {
    const DISCRIMINATOR: u64 = DISC_STRUCTURED_NOTE_SERIES;
    const EXACT_SIZE: usize = STRUCTURED_NOTE_SERIES_SIZE;
}

impl StructuredNoteSeries {
    /// Early-exit fee in basis points (low 14 bits of `early_exit_fee_bps`, excluding pool flags).
    #[inline(always)]
    pub const fn early_exit_fee_bps_val(&self) -> u16 {
        self.early_exit_fee_bps & SERIES_EARLY_EXIT_FEE_BPS_MASK
    }

    /// Returns `true` iff this series is bound to a specific OP-AMM pool via `SeriesPoolBinding`.
    #[inline(always)]
    pub const fn is_pool_bound(&self) -> bool {
        (self.early_exit_fee_bps & SERIES_FEE_FLAG_POOL_BOUND) != 0
    }

    /// Returns `true` iff active principal for this series is tracked against an OP-AMM pool TVL cap.
    #[inline(always)]
    pub const fn is_cap_tracked(&self) -> bool {
        (self.early_exit_fee_bps & SERIES_FEE_FLAG_CAP_TRACKED) != 0
    }
}

/// 32-byte Series-to-OP-AMM Pool Binding PDA (`SEED_SERIES_POOL`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct SeriesPoolBinding {
    pub discriminator: u64,          // +0x00 (8 B)
    pub series_id: u64,              // +0x08 (8 B)
    pub bound_pool_id: u16,          // +0x10 (2 B)
    pub flags: u8,                   // +0x12 (1 B): RECEIPT_POOL_FLAG_BOUND | RECEIPT_POOL_FLAG_CAP_TRACKED
    pub bump: u8,                    // +0x13 (1 B)
    pub _pad: [u8; 4],               // +0x14 (4 B)
    pub active_principal_micro: u64, // +0x18 (8 B)
}

impl MeridianAccountPod for SeriesPoolBinding {
    const DISCRIMINATOR: u64 = DISC_SERIES_POOL_BINDING;
    const EXACT_SIZE: usize = SERIES_POOL_BINDING_SIZE;
}

/// 256-byte per-user Note Receipt Account PDA (`SEED_NOTE_RECEIPT`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct NoteReceiptAccount {
    pub discriminator: u64,              // +0x00 (8 B)
    pub series: [u8; 32],                // +0x08 (32 B)
    pub owner: [u8; 32],                 // +0x28 (32 B)
    pub series_id: u64,                  // +0x48 (8 B)
    pub shares_minted: u64,              // +0x50 (8 B)
    pub shares_active: u64,              // +0x58 (8 B)
    pub shares_pledged_margin: u64,      // +0x60 (8 B)
    pub entry_usdc_micro: u64,           // +0x68 (8 B)
    pub entry_nav_micro: u64,            // +0x70 (8 B)
    pub opamm_discount_saved_micro: u64, // +0x78 (8 B)
    pub notice_shares: u64,              // +0x80 (8 B)
    pub notice_unlock_ts_s: i64,         // +0x88 (8 B)
    pub minted_ts_s: i64,                // +0x90 (8 B)
    pub coupons_claimed_micro: u64,      // +0x98 (8 B)
    pub redeemed_usdc_micro: u64,        // +0xA0 (8 B)
    pub last_exec_price_micro: u64,      // +0xA8 (8 B)
    pub exec_source: u8,                 // +0xB0 (1 B)
    pub bump: u8,                        // +0xB1 (1 B)
    pub flags: u8,                       // +0xB2 (1 B)
    pub bound_pool_flags: u8,            // +0xB3 (1 B): RECEIPT_POOL_FLAG_*
    pub bound_pool_id: u16,              // +0xB4 (2 B): bound OpAmmPoolState::pool_id
    pub _pad: [u8; 2],                   // +0xB6 (2 B)
    pub _reserved: [u64; 9],             // +0xB8 (72 B)
}

impl MeridianAccountPod for NoteReceiptAccount {
    const DISCRIMINATOR: u64 = DISC_NOTE_RECEIPT_ACCOUNT;
    const EXACT_SIZE: usize = NOTE_RECEIPT_ACCOUNT_SIZE;
}

/// 512-byte Intent-Aware OP-AMM Pool State PDA (`SEED_OP_AMM_POOL`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct OpAmmPoolState {
    pub discriminator: u64,                     // +0x000 (8 B)
    pub authority: [u8; 32],                    // +0x008 (32 B)
    pub mlp_vault: [u8; 32],                    // +0x028 (32 B)
    pub pool_id: u16,                           // +0x048 (2 B)
    pub risk_group_id: u8,                      // +0x04A (1 B)
    pub bump: u8,                               // +0x04B (1 B)
    pub is_paused: u8,                          // +0x04C (1 B)
    pub min_digital_cliff_tau_min: u8,          // +0x04D (1 B)
    pub _pad0: u16,                             // +0x04E (2 B)
    pub g0_delta_q64: AlignedI128,              // +0x050 (16 B)
    pub g0_gamma_q64: AlignedI128,              // +0x060 (16 B)
    pub g0_vega_q64: AlignedI128,               // +0x070 (16 B)
    pub g0_funding_q64: AlignedI128,            // +0x080 (16 B)
    pub g0_jump_q64: AlignedI128,               // +0x090 (16 B)
    pub svi_a_q64: AlignedI128,                 // +0x0A0 (16 B)
    pub svi_b_q64: AlignedI128,                 // +0x0B0 (16 B)
    pub svi_rho_q64: AlignedI128,               // +0x0C0 (16 B)
    pub svi_m_q64: AlignedI128,                 // +0x0D0 (16 B)
    pub svi_sigma_q64: AlignedI128,             // +0x0E0 (16 B)
    pub e_mlp_micro: u64,                       // +0x0F0 (8 B)
    pub rf_rate_q64: AlignedI128,               // +0x0F8 (16 B)
    pub q_yield_q64: AlignedI128,               // +0x108 (16 B)
    pub sigma_spot_bps: u16,                    // +0x118 (2 B): 7_500
    pub sigma_vol_bps: u16,                     // +0x11A (2 B): 6_000
    pub sigma_funding_bps: u16,                 // +0x11C (2 B): 2_500
    pub lambda_delta_bps: u16,                  // +0x11E (2 B): 400
    pub lambda_gamma_bps: u16,                  // +0x120 (2 B): 150
    pub lambda_vega_bps: u16,                   // +0x122 (2 B): 650
    pub lambda_funding_bps: u16,                // +0x124 (2 B): 400
    pub lambda_jump_bps: u16,                   // +0x126 (2 B): 1_400
    pub rho_delta_vega_bps: i16,                // +0x128 (2 B): -2_500
    pub rho_delta_funding_bps: i16,             // +0x12A (2 B): 4_500
    pub eta_min_bps: u16,                       // +0x12C (2 B): 2_500
    pub kappa_tail_bps: u16,                    // +0x12E (2 B): 140
    pub kappa_pin_e5: u16,                      // +0x130 (2 B): 40
    pub kappa_cliff_base_bps: u16,              // +0x132 (2 B): 150
    pub kappa_cliff_near_bps: u16,              // +0x134 (2 B): 200
    pub stress_radius_bps: u16,                 // +0x136 (2 B): 2_500
    pub lockup_factor_bps: u16,                 // +0x138 (2 B): 6_500
    pub _pad1: [u16; 3],                        // +0x13A (6 B)
    pub total_notional_underwritten_micro: u64, // +0x140 (8 B)
    pub total_spread_earned_micro: u64,         // +0x148 (8 B)
    pub total_user_discount_micro: u64,         // +0x150 (8 B)
    pub last_spot_micro: u64,                   // +0x158 (8 B)
    pub last_update_ts_s: i64,                  // +0x160 (8 B)
    pub rfq_replay_nonce_epoch: u64,            // +0x168 (8 B)
    pub max_pool_tvl_cap_micro: u64,            // +0x170 (8 B): 0 = uncapped
    pub active_underwritten_principal_micro: u64, // +0x178 (8 B): live active principal across notes
    pub _reserved: [u64; 16],                   // +0x180 (128 B)
}

impl MeridianAccountPod for OpAmmPoolState {
    const DISCRIMINATOR: u64 = DISC_OP_AMM_POOL_STATE;
    const EXACT_SIZE: usize = OP_AMM_POOL_STATE_SIZE;
}

impl OpAmmPoolState {
    /// Populate calibrated default OP-AMM risk hyperparameters (`exp1` defaults).
    pub fn apply_default_risk_params(&mut self) {
        self.min_digital_cliff_tau_min = DEFAULT_MIN_DIGITAL_CLIFF_TAU_MIN;
        self.sigma_spot_bps = 7_500;
        self.sigma_vol_bps = 6_000;
        self.sigma_funding_bps = 2_500;
        self.lambda_delta_bps = 400;
        self.lambda_gamma_bps = 150;
        self.lambda_vega_bps = 650;
        self.lambda_funding_bps = 400;
        self.lambda_jump_bps = 1_400;
        self.rho_delta_vega_bps = -2_500;
        self.rho_delta_funding_bps = 4_500;
        self.eta_min_bps = 2_500;
        self.kappa_tail_bps = 140;
        self.kappa_pin_e5 = 40;
        self.kappa_cliff_base_bps = 150;
        self.kappa_cliff_near_bps = 200;
        self.stress_radius_bps = 2_500;
        self.lockup_factor_bps = 6_500;
    }
}

/// 8,192-byte 2-Step Fair-Genesis Auction PDA (`SEED_FAIR_GENESIS`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct FairGenesisAuction {
    // --- 512 B Header ---
    pub discriminator: u64,              // +0x000 (8 B)
    pub auction_id: u64,                 // +0x008 (8 B)
    pub creator: [u8; 32],               // +0x010 (32 B)
    pub target_mint_or_market: [u8; 32], // +0x030 (32 B)
    pub usdc_vault: [u8; 32],            // +0x050 (32 B)
    pub token_vault: [u8; 32],           // +0x070 (32 B)
    pub sum_tree_root: [u8; 32],         // +0x090 (32 B)
    pub commit_chain_hash: [u8; 32],     // +0x0B0 (32 B)
    pub total_supply_lots: u64,          // +0x0D0 (8 B)
    pub p1_supply_lots: u64,             // +0x0D8 (8 B)
    pub p2_supply_lots: u64,             // +0x0E0 (8 B)
    pub allocated_supply_lots: u64,      // +0x0E8 (8 B)
    pub anchor_floor_price_micro: u64,   // +0x0F0 (8 B)
    pub p1_clearing_price_micro: u64,    // +0x0F8 (8 B)
    pub last_clearing_price_micro: u64,  // +0x100 (8 B)
    pub organic_quorum_micro: u64,       // +0x108 (8 B)
    pub total_escrowed_usdc_micro: u64,  // +0x110 (8 B)
    pub total_cleared_usdc_micro: u64,   // +0x118 (8 B)
    pub pol_usdc_micro: u64,             // +0x120 (8 B)
    pub pol_token_lots: u64,             // +0x128 (8 B)
    pub max_bid_usdc_micro: u64,         // +0x130 (8 B)
    pub anti_spam_fee_micro: u64,        // +0x138 (8 B)
    pub tee_bond_micro: u64,             // +0x140 (8 B)
    pub start_slot: u64,                 // +0x148 (8 B)
    pub w_min_slot: u64,                 // +0x150 (8 B)
    pub w_max_slot: u64,                 // +0x158 (8 B)
    pub p1_close_slot: u64,              // +0x160 (8 B)
    pub challenge_end_slot: u64,         // +0x168 (8 B)
    pub p2_end_slot: u64,                // +0x170 (8 B)
    pub vest_end_slot: u64,              // +0x178 (8 B)
    pub min_slot_delay: u64,             // +0x180 (8 B)
    pub root_total_escrow_micro: u64,    // +0x188 (8 B)
    pub bid_count: u32,                  // +0x190 (4 B)
    pub root_bid_count: u32,             // +0x194 (4 B)
    pub revealed_count: u32,             // +0x198 (4 B)
    pub p1_fee_bps: u16,                 // +0x19C (2 B)
    pub p2_fee_bps: u16,                 // +0x19E (2 B)
    pub skim_tier1_bps: u16,             // +0x1A0 (2 B)
    pub skim_tier2_bps: u16,             // +0x1A2 (2 B)
    pub phase: u8,                       // +0x1A4 (1 B)
    pub target_kind: u8,                 // +0x1A5 (1 B)
    pub current_p2_epoch: u8,            // +0x1A6 (1 B)
    pub tee_slashed: u8,                 // +0x1A7 (1 B)
    pub bump: u8,                        // +0x1A8 (1 B)
    pub auth_bump: u8,                   // +0x1A9 (1 B)
    pub p1_quorum_met: u8,               // +0x1AA (1 B)
    pub _pad0: u8,                       // +0x1AB (1 B)
    pub cancelled_count: u32,            // +0x1AC (4 B)
    pub p1_cleared_lots: u64,               // +0x1B0 (8 B)
    pub p2_reveal_end_slot: u64,            // +0x1B8 (8 B)
    pub pol_reserve_lots: u64,              // +0x1C0 (8 B): Dedicated 20% POL reserve tranche
    pub vest_slots: u64,                    // +0x1C8 (8 B): Original vesting duration in slots
    pub treasury_usdc_micro: u64,           // +0x1D0 (8 B): Non-POL raised USDC proceeds
    pub p2_clearing_price_micro: u64,       // +0x1D8 (8 B): Locked global P2 clearing price
    pub settlement_bookbuild_shares: u64,   // +0x1E0 (8 B): Structured-note bookbuild shares_e6
    pub p1_strict_fill_bps: u16,            // +0x1E8 (2 B): Locked P1 strict fill ratio (bps)
    pub p1_marginal_fill_bps: u16,          // +0x1EA (2 B): Locked P1 marginal fill ratio (bps)
    pub p2_strict_fill_bps: u16,            // +0x1EC (2 B): Locked P2 strict fill ratio (bps)
    pub p2_marginal_fill_bps: u16,          // +0x1EE (2 B): Locked P2 marginal fill ratio (bps)
    pub settlement_derived_bps: u16,        // +0x1F0 (2 B): Prediction p*_bps or Note spread_bps
    pub p2_clearing_locked: u8,             // +0x1F2 (1 B): 1 once global P2 clearing is locked
    pub _header_pad: u8,                    // +0x1F3 (1 B)
    pub p1_end_bid_seq: u32,                // +0x1F4 (4 B): Exclusive P1 bid_seq bound snapshotted at 0x8B
    pub p2_revealed_pending_settle: u32,    // +0x1F8 (4 B): Revealed P2 receipts awaiting settle
    pub _header_pad2: u32,                  // +0x1FC (4 B) -> 512 B
    // --- Clearing & 20-Epoch CCA Tables ---
    pub price_histogram_usdc: [u64; 128],     // +0x200 (1,024 B)
    pub epoch_clearing_prices: [u64; 20],     // +0x600 (160 B)
    pub epoch_allocated_lots: [u64; 20],      // +0x6A0 (160 B)
    pub epoch_raised_usdc: [u64; 20],         // +0x740 (160 B)
    pub p2_epoch_demand_usdc: [u64; 20],      // +0x7E0 (160 B)
    pub bucket_tick_prices_micro: [u64; 128], // +0x880 (1,024 B)
    pub bucket_fill_num_lots: [u64; 128],     // +0xC80 (1,024 B)
    pub bucket_rollover_usdc: [u64; 128],     // +0x1080 (1,024 B)
    pub _reserved_tail: [u64; 368],           // +0x1480 (2,944 B) -> 8,192 B
}

impl MeridianAccountPod for FairGenesisAuction {
    const DISCRIMINATOR: u64 = DISC_FAIR_GENESIS_AUCTION;
    const EXACT_SIZE: usize = FAIR_GENESIS_AUCTION_SIZE;
}

impl FairGenesisAuction {
    /// Effective P2 reveal deadline (`p2_reveal_end_slot` when initialized > `p2_end_slot`,
    /// otherwise `p2_end_slot` for zero-initialized test structs).
    #[inline(always)]
    pub const fn effective_p2_reveal_end_slot(&self) -> u64 {
        if self.p2_reveal_end_slot > self.p2_end_slot {
            self.p2_reveal_end_slot
        } else {
            self.p2_end_slot
        }
    }

    /// Total auctionable supply excluding the dedicated POL reserve tranche.
    #[inline(always)]
    pub const fn auctionable_supply_lots(&self) -> u64 {
        self.total_supply_lots.saturating_sub(self.pol_reserve_lots)
    }

    /// Count of committed bids not yet cancelled/refunded or permanently resolved out of
    /// `BID_STATUS_COMMITTED`.
    #[inline(always)]
    pub const fn unrevealed_committed_count(&self) -> u32 {
        self.bid_count
            .saturating_sub(self.cancelled_count)
            .saturating_sub(self.revealed_count)
    }
}

/// 128-byte custody-locked Fair-Genesis Bid Receipt PDA (`SEED_GENESIS_BID`).
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct GenesisBidReceipt {
    pub discriminator: u64,     // +0x00 (8 B)
    pub bidder: [u8; 32],       // +0x08 (32 B)
    pub bid_commit: [u8; 32],   // +0x28 (32 B)
    pub auction_id: u64,        // +0x48 (8 B)
    pub escrow_usdc_micro: u64, // +0x50 (8 B)
    pub allocated_lots: u64,    // +0x58 (8 B)
    pub entry_price_micro: u64, // +0x60 (8 B)
    pub refund_usdc_micro: u64, // +0x68 (8 B)
    pub commit_slot: u64,       // +0x70 (8 B)
    pub bid_seq: u32,           // +0x78 (4 B)
    pub bucket_idx: u8,         // +0x7C (1 B)
    pub status: u8,             // +0x7D (1 B)
    pub bump: u8,               // +0x7E (1 B)
    pub phase_filled: u8,       // +0x7F (1 B)
}

impl MeridianAccountPod for GenesisBidReceipt {
    const DISCRIMINATOR: u64 = DISC_GENESIS_BID_RECEIPT;
    const EXACT_SIZE: usize = GENESIS_BID_RECEIPT_SIZE;
}

// Compile-time layout, alignment, and cross-program ABI offset assertions.
const _: () = {
    assert!(core::mem::size_of::<StructuredLegDesc>() == STRUCTURED_LEG_DESC_SIZE);
    assert!(core::mem::align_of::<StructuredLegDesc>() == 8);

    assert!(core::mem::size_of::<StructuredNoteSeries>() == STRUCTURED_NOTE_SERIES_SIZE);
    assert!(core::mem::align_of::<StructuredNoteSeries>() == 8);
    assert!(core::mem::offset_of!(StructuredNoteSeries, discriminator) == 0);
    assert!(core::mem::offset_of!(StructuredNoteSeries, receipt_mint) == 0x030);
    assert!(core::mem::offset_of!(StructuredNoteSeries, nav_per_share_micro) == 0x090);
    assert!(core::mem::offset_of!(StructuredNoteSeries, status) == 0x0F8);

    assert!(core::mem::size_of::<NoteReceiptAccount>() == NOTE_RECEIPT_ACCOUNT_SIZE);
    assert!(core::mem::align_of::<NoteReceiptAccount>() == 8);
    assert!(core::mem::offset_of!(NoteReceiptAccount, bound_pool_flags) == 0xB3);
    assert!(core::mem::offset_of!(NoteReceiptAccount, bound_pool_id) == 0xB4);
    assert!(core::mem::offset_of!(NoteReceiptAccount, _reserved) == 0xB8);

    assert!(core::mem::size_of::<OpAmmPoolState>() == OP_AMM_POOL_STATE_SIZE);
    assert!(core::mem::align_of::<OpAmmPoolState>() == 8);
    assert!(core::mem::offset_of!(OpAmmPoolState, max_pool_tvl_cap_micro) == 0x170);
    assert!(core::mem::offset_of!(OpAmmPoolState, active_underwritten_principal_micro) == 0x178);
    assert!(core::mem::offset_of!(OpAmmPoolState, _reserved) == 0x180);

    assert!(core::mem::size_of::<FairGenesisAuction>() == FAIR_GENESIS_AUCTION_SIZE);
    assert!(core::mem::align_of::<FairGenesisAuction>() == 8);
    assert!(core::mem::offset_of!(FairGenesisAuction, cancelled_count) == 0x1AC);
    assert!(core::mem::offset_of!(FairGenesisAuction, p2_reveal_end_slot) == 0x1B8);
    assert!(core::mem::offset_of!(FairGenesisAuction, pol_reserve_lots) == 0x1C0);
    assert!(core::mem::offset_of!(FairGenesisAuction, p2_clearing_locked) == 0x1F2);
    assert!(core::mem::offset_of!(FairGenesisAuction, p1_end_bid_seq) == 0x1F4);
    assert!(core::mem::offset_of!(FairGenesisAuction, p2_revealed_pending_settle) == 0x1F8);
    assert!(core::mem::offset_of!(FairGenesisAuction, price_histogram_usdc) == 0x200);

    assert!(core::mem::size_of::<GenesisBidReceipt>() == GENESIS_BID_RECEIPT_SIZE);
    assert!(core::mem::align_of::<GenesisBidReceipt>() == 8);

    assert!(core::mem::size_of::<SeriesPoolBinding>() == SERIES_POOL_BINDING_SIZE);
    assert!(core::mem::align_of::<SeriesPoolBinding>() == 8);
    assert!(core::mem::offset_of!(SeriesPoolBinding, discriminator) == 0x00);
    assert!(core::mem::offset_of!(SeriesPoolBinding, series_id) == 0x08);
    assert!(core::mem::offset_of!(SeriesPoolBinding, bound_pool_id) == 0x10);
    assert!(core::mem::offset_of!(SeriesPoolBinding, flags) == 0x12);
    assert!(core::mem::offset_of!(SeriesPoolBinding, bump) == 0x13);
    assert!(core::mem::offset_of!(SeriesPoolBinding, _pad) == 0x14);
    assert!(core::mem::offset_of!(SeriesPoolBinding, active_principal_micro) == 0x18);
};
