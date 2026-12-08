//! Stage 2 R3.1 Packed Wire Payloads & Safe Decoders (`0x0A`, `0x0B`, `0x0C`, `0x15`, `0x25`, `0x35`, `0x4B`, `0x4C`).
//!
//! All structs are `#[repr(C, packed)]` with compile-time byte-size assertions and safe unaligned decoding.

use crate::error::MeridianResult;
use crate::payloads::decode_packed;

// ============================================================================
// SUB-OP / ACTION DISCRIMINATORS
// ============================================================================

/// Sub-ops for `0x0C` (`InitRiskLedgerOrCluster`).
pub const RISK_SUBOP_INIT_LEDGER: u8 = 0;
pub const RISK_SUBOP_INIT_CLUSTER: u8 = 1;
pub const RISK_SUBOP_SYNC_GRADUATION: u8 = 2;

/// Actions for `0x15` (`MarkOrExpireOptionSeries`).
pub const OPTION_MARK_SURFACE: u8 = 0;
pub const OPTION_MARK_UPDATE_SVI: u8 = 1;
pub const OPTION_MARK_EXPIRE_AND_FREEZE: u8 = 2;

/// Sub-ops for `0x25` (`ExecuteSafetyWaterfall`).
pub const WATERFALL_SUBOP_ABSORB_BAD_DEBT: u8 = 0;
pub const WATERFALL_SUBOP_ROUTE_YIELD: u8 = 1;
pub const WATERFALL_SUBOP_SETTLE_SENIOR_BASIS: u8 = 2;
pub const WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY: u8 = 3;

/// Sub-ops for `0x35` (`ManageTrancheVault`).
pub const TRANCHE_SUBOP_DEPOSIT: u8 = 0;
pub const TRANCHE_SUBOP_REQUEST_WITHDRAW: u8 = 1;
pub const TRANCHE_SUBOP_EXECUTE_WITHDRAW: u8 = 2;
pub const TRANCHE_SUBOP_PRUNE_STALE_OR_DUST: u8 = 3;
pub const TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI: u8 = 4;
pub const TRANCHE_SUBOP_UPDATE_GATE_AND_IV: u8 = 5;
pub const TRANCHE_SUBOP_ROTATE_EPOCH_MINT: u8 = 6;

/// `0x35:5` (`TRANCHE_SUBOP_UPDATE_GATE_AND_IV`) `ticket_id == 3`: admin sets progressive
/// `TrancheVaultState::deposit_tvl_cap_micro = amount_or_shares` (`0` = uncapped).
pub const TRANCHE_ADMIN_SET_TVL_CAP: u64 = 3;

/// Sub-ops for `0x4B` (`ManageCollateralExt`).
pub const COLL_EXT_SUBOP_PLEDGE: u8 = 0;
pub const COLL_EXT_SUBOP_UNPLEDGE: u8 = 1;
pub const COLL_EXT_SUBOP_REFRESH_VALUATION: u8 = 2;
pub const COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION: u8 = 3;

/// Sub-ops for `0x4C` (`TradeOrSettleOptionSeries`).
pub const OPTION_TRADE_SUBOP_OPEN_CPI: u8 = 0;
pub const OPTION_TRADE_SUBOP_CLOSE_CPI: u8 = 1;
pub const OPTION_TRADE_SUBOP_SETTLE_SERIES: u8 = 2;

// ============================================================================
// PACKED INSTRUCTION PAYLOADS
// ============================================================================

/// Opcode `0x0A`: `InitOptionSeries` (`328 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitOptionSeriesArgs {
    pub series_id: u64,
    pub underlying_market_id: u64,
    pub cluster_id: u64,
    pub expiry_ts_s: i64,
    pub notional_unit_micro: u64,
    pub max_series_oi_micro: u64,
    pub pyth_feed_id: [u8; 32],
    pub authorized_cpi_program: [u8; 32],
    pub authorized_cpi_authority: [u8; 32],
    pub spot_ref_q64: i128,
    pub strike_q64: i128,
    pub barrier_q64: i128,
    pub r_q64: i128,
    pub q_q64: i128,
    pub dt_obs_q64: i128,
    pub svi_a_q64: i128,
    pub svi_b_q64: i128,
    pub svi_rho_q64: i128,
    pub svi_m_q64: i128,
    pub svi_sigma_q64: i128,
    pub option_style: u8,
    pub is_call: u8,
    pub flags: u8,
    pub bump: u8,
    pub _pad: [u8; 4],
}

/// Opcode `0x0B`: `InitTrancheVault` (`88 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitTrancheVaultArgs {
    pub tranche_kind: u8,
    pub bump: u8,
    pub token_vault_bump: u8,
    pub receipt_mint_bump: u8,
    pub queue_escrow_bump: u8,
    pub allow_deposit: u8,
    pub _pad: [u8; 2],
    pub initial_seed_usdc_micro: u64,
    pub authorized_cpi_program: [u8; 32],
    pub authorized_cpi_authority: [u8; 32],
    pub override_notice_sec: u32,
    pub override_epoch_sec: u32,
}

/// Opcode `0x0C`: `InitRiskLedgerOrCluster` (`120 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitRiskLedgerOrClusterArgs {
    pub sub_op: u8,
    pub market_tier: u8,
    pub bump: u8,
    pub flags: u8,
    pub max_cluster_loss_override_bps: u16,
    pub endogenous_group_iv_bps: u16,
    pub market_id: u64,
    pub cluster_id: u64,
    pub d_eff_micro: u64,
    pub max_cluster_oi_micro: u64,
    pub grad_burned_fees_delta_micro: u64,
    pub grad_active_bond_micro: u64,
    pub _reserved: [u64; 8],
}

/// Opcode `0x15`: `MarkOrExpireOptionSeries` (`152 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MarkOrExpireOptionSeriesArgs {
    pub action: u8,
    pub feed_index: u8,
    pub _pad: [u8; 6],
    pub lazer_spot_q64_override: i128,
    pub svi_a_q64: i128,
    pub svi_b_q64: i128,
    pub svi_rho_q64: i128,
    pub svi_m_q64: i128,
    pub svi_sigma_q64: i128,
    pub r_q64: i128,
    pub q_q64: i128,
    pub dt_obs_q64: i128,
}

/// Opcode `0x25`: `ExecuteSafetyWaterfall` (`64 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ExecuteSafetyWaterfallArgs {
    pub sub_op: u8,
    pub tranche_mask: u8,
    pub _pad: [u8; 6],
    pub market_id: u64,
    pub cluster_id: u64,
    pub amount_micro: u64,
    pub basis_pnl_micro: i64,
    pub fee_reserve_available_micro: u64,
    pub is_blue_chip_override: u8,
    pub stress_mode_flag: u8,
    pub _pad2: [u8; 6],
    pub _reserved: [u64; 1],
}

/// Opcode `0x35`: `ManageTrancheVault` (`40 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ManageTrancheVaultArgs {
    pub sub_op: u8,
    pub tranche_kind: u8,
    pub bump: u8,
    pub _pad: [u8; 5],
    pub amount_or_shares: u64,
    pub ticket_id: u64,
    pub min_shares_or_assets_out: u64,
    pub extra_u64: u64,
}

/// Opcode `0x4B`: `ManageCollateralExt` (`32 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ManageCollateralExtArgs {
    pub sub_op: u8,
    pub source_kind: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub haircut_bps_hint: u16,
    pub _pad: [u8; 2],
    pub amount: u64,
    pub seize_deficit_micro: u64,
    pub _reserved: u64,
}

/// Opcode `0x4C`: `TradeOrSettleOptionSeries` (`32 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct TradeOrSettleOptionSeriesArgs {
    pub sub_op: u8,
    pub is_long: u8,
    pub _pad: [u8; 6],
    pub notional_delta_micro: u64,
    pub payout_micro_override: u64,
    pub _reserved: u64,
}

// ============================================================================
// COMPILE-TIME SIZE ASSERTIONS
// ============================================================================

const _: () = {
    assert!(core::mem::size_of::<InitOptionSeriesArgs>() == 328);
    assert!(core::mem::size_of::<InitTrancheVaultArgs>() == 88);
    assert!(core::mem::size_of::<InitRiskLedgerOrClusterArgs>() == 120);
    assert!(core::mem::size_of::<MarkOrExpireOptionSeriesArgs>() == 152);
    assert!(core::mem::size_of::<ExecuteSafetyWaterfallArgs>() == 64);
    assert!(core::mem::size_of::<ManageTrancheVaultArgs>() == 40);
    assert!(core::mem::size_of::<ManageCollateralExtArgs>() == 32);
    assert!(core::mem::size_of::<TradeOrSettleOptionSeriesArgs>() == 32);
};

// ============================================================================
// SAFE DECODERS
// ============================================================================

#[inline(always)]
pub fn decode_init_option_series_args(payload: &[u8]) -> MeridianResult<InitOptionSeriesArgs> {
    decode_packed::<InitOptionSeriesArgs>(payload)
}

#[inline(always)]
pub fn decode_init_tranche_vault_args(payload: &[u8]) -> MeridianResult<InitTrancheVaultArgs> {
    decode_packed::<InitTrancheVaultArgs>(payload)
}

#[inline(always)]
pub fn decode_init_risk_ledger_or_cluster_args(
    payload: &[u8],
) -> MeridianResult<InitRiskLedgerOrClusterArgs> {
    decode_packed::<InitRiskLedgerOrClusterArgs>(payload)
}

#[inline(always)]
pub fn decode_mark_or_expire_option_series_args(
    payload: &[u8],
) -> MeridianResult<MarkOrExpireOptionSeriesArgs> {
    decode_packed::<MarkOrExpireOptionSeriesArgs>(payload)
}

#[inline(always)]
pub fn decode_execute_safety_waterfall_args(
    payload: &[u8],
) -> MeridianResult<ExecuteSafetyWaterfallArgs> {
    decode_packed::<ExecuteSafetyWaterfallArgs>(payload)
}

#[inline(always)]
pub fn decode_manage_tranche_vault_args(payload: &[u8]) -> MeridianResult<ManageTrancheVaultArgs> {
    decode_packed::<ManageTrancheVaultArgs>(payload)
}

#[inline(always)]
pub fn decode_manage_collateral_ext_args(
    payload: &[u8],
) -> MeridianResult<ManageCollateralExtArgs> {
    decode_packed::<ManageCollateralExtArgs>(payload)
}

#[inline(always)]
pub fn decode_trade_or_settle_option_series_args(
    payload: &[u8],
) -> MeridianResult<TradeOrSettleOptionSeriesArgs> {
    decode_packed::<TradeOrSettleOptionSeriesArgs>(payload)
}
