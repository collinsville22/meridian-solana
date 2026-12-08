//! Stage 2 R3.1 Zero-ABI-Break Companion PDA State Definitions (`#![no_std]`, `#[repr(C, align(8))]`).
//!
//! All 6 companion accounts (`OptionSeriesState 1,024 B`, `CollateralExt 128 B`,
//! `MarketRiskLedger 128 B`, `CorrelationClusterState 128 B`, `TrancheVaultState 1,024 B`,
//! `WithdrawNoticeTicket 128 B`) use `AlignedU128` / `AlignedI128` and have zero implicit padding,
//! preserving `MarginAccount (1,280 B)`, `MarketState (1,024 B)`, and `GlobalConfig (512 B)` unchanged.

use bytemuck::{Pod, Zeroable};
use meridian_math::AlignedI128;

use crate::error::MeridianError;
use crate::{
    MeridianAccountPod, COLLATERAL_EXT_SIZE, CORRELATION_CLUSTER_SIZE, DISC_COLLATERAL_EXT,
    DISC_CORRELATION_CLUSTER, DISC_MARKET_RISK_LEDGER, DISC_OPTION_SERIES, DISC_TRANCHE_VAULT,
    DISC_WITHDRAW_TICKET, MARKET_RISK_LEDGER_SIZE, OPTION_SERIES_SIZE, TRANCHE_VAULT_SIZE,
    WITHDRAW_TICKET_SIZE,
};

// ============================================================================
// STATUS, KIND & FLAG CONSTANTS
// ============================================================================

pub const OPTION_STATUS_INIT: u8 = 0;
pub const OPTION_STATUS_ACTIVE: u8 = 1;
pub const OPTION_STATUS_EXPIRED_MARKED: u8 = 2;
pub const OPTION_STATUS_SETTLED: u8 = 3;

pub const OPTION_STYLE_VANILLA: u8 = 0;
pub const OPTION_STYLE_DIGITAL: u8 = 1;
pub const OPTION_STYLE_BARRIER_DI_PUT: u8 = 2;

pub const OPTION_FLAG_CPI_ENABLED: u8 = 1 << 0;
pub const OPTION_FLAG_SETTLE_FROZEN: u8 = 1 << 1;

pub const COLLATERAL_SOURCE_NONE: u8 = 0;
pub const COLLATERAL_SOURCE_TRANCHE_VAULT_SPL: u8 = 1;
pub const COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL: u8 = 2;

pub const COLLATERAL_FLAG_ACTIVE_PLEDGE: u8 = 1 << 0;
pub const COLLATERAL_FLAG_SEIZE_IN_PROGRESS: u8 = 1 << 1;

pub const MARKET_TIER_PERMISSIONLESS_UNGRADUATED: u8 = 0;
pub const MARKET_TIER_GRADUATED_CAP: u8 = 1;
pub const MARKET_TIER_BLUE_CHIP: u8 = 2;

pub const LEDGER_FLAG_SENIOR_EXEMPT_CONFIRMED: u8 = 1 << 0;

pub const CLUSTER_FLAG_FROZEN: u8 = 1 << 0;
pub const CLUSTER_FLAG_ANOMALY_HALT: u8 = 1 << 1;

pub const TRANCHE_SITG: u8 = 0;
pub const TRANCHE_MTAIL: u8 = 1;
pub const TRANCHE_MLP: u8 = 2;
pub const TRANCHE_MUSD_SENIOR: u8 = 3;

/// `TrancheVaultState::flags` bit 0: `mUSD-Senior` 72h basis EMA < 4.20% T-bill switch active
/// (blocks new Native SOL delta-neutral basis deployments while permitting unwinds).
pub const TRANCHE_FLAG_SENIOR_TBILL_MODE: u8 = 1 << 0;

pub const TICKET_STATUS_PENDING: u8 = 0;
pub const TICKET_STATUS_SETTLED: u8 = 1;
pub const TICKET_STATUS_SWEPT_STALE_OR_DUST: u8 = 2;

/// Locked cross-program constants for R3.2 `StructuredNoteSeries` read-only inspection (`0x4B`).
#[cfg(not(feature = "devnet-ids"))]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES: [u8; 32] = [
    5, 74, 107, 114, 110, 7, 198, 15, 27, 43, 244, 131, 123, 32, 104, 40, 169, 89, 114, 229, 37,
    174, 78, 117, 232, 39, 186, 60, 0, 0, 0, 0,
];
/// Devnet `meridian-structured` Program ID (`6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq`).
#[cfg(feature = "devnet-ids")]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES: [u8; 32] = [
    78, 48, 156, 57, 193, 198, 131, 60, 134, 178, 59, 130, 166, 214, 38, 207, 72, 149, 192, 227,
    204, 252, 156, 13, 179, 173, 75, 210, 26, 197, 14, 234,
];
pub const DISC_STRUCTURED_NOTE_SERIES: u64 = 0x0153_4e53_4452_454d;
pub const STRUCTURED_NOTE_SERIES_SIZE: usize = 512;
pub const STRUCTURED_SERIES_RECEIPT_MINT_OFFSET: usize = 48; // +0x030 (48..80)
pub const STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET: usize = 144; // +0x090 (144..152)
pub const STRUCTURED_SERIES_EXPIRY_TS_OFFSET: usize = 192; // +0x0C0 (192..200)
pub const STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET: usize = 216; // +0x0D8 (216..224)
pub const STRUCTURED_SERIES_STRIKE_PRICE_OFFSET: usize = 224; // +0x0E0 (224..232)
pub const STRUCTURED_SERIES_BARRIER_KI_OFFSET: usize = 232; // +0x0E8 (232..240)
pub const STRUCTURED_SERIES_COUPON_BPS_OFFSET: usize = 240; // +0x0F0 (240..244)
pub const STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET: usize = 246; // +0x0F6 (246)
pub const STRUCTURED_SERIES_SERIES_TYPE_OFFSET: usize = 247; // +0x0F7 (247)
pub const STRUCTURED_SERIES_STATUS_OFFSET: usize = 248; // +0x0F8 (248)
pub const STRUCTURED_SERIES_LEG_COUNT_OFFSET: usize = 252; // +0x0FC (252)
pub const STRUCTURED_SERIES_LEGS_OFFSET: usize = 256; // +0x100 (256..448)
pub const STRUCTURED_SERIES_LEG_STRIDE: usize = 32;
pub const STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET: usize = 456; // +0x1C8 (456..464)
pub const STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET: usize = 464; // +0x1D0 (464..468)
pub const STRUCTURED_SERIES_RISK_GROUP_ID_OFFSET: usize = 468; // +0x1D4 (468)
pub const STRUCTURED_SERIES_KNOCK_IN_OFFSET: usize = 469; // +0x1D5 (469)
pub const STRUCTURED_SERIES_CIRCUIT_BREAKER_OFFSET: usize = 471; // +0x1D7 (471)

// ============================================================================
// `AlignedU128` (16 Bytes, 8-Byte Aligned)
// ============================================================================

/// 8-byte aligned unsigned 128-bit integer wrapper for zero-copy SVM account buffers.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct AlignedU128 {
    pub lo: u64,
    pub hi: u64,
}

impl AlignedU128 {
    pub const ZERO: Self = Self { lo: 0, hi: 0 };

    #[inline(always)]
    pub const fn to_u128(self) -> u128 {
        ((self.hi as u128) << 64) | (self.lo as u128)
    }

    #[inline(always)]
    pub const fn from_u128(v: u128) -> Self {
        Self {
            lo: v as u64,
            hi: (v >> 64) as u64,
        }
    }

    #[inline(always)]
    pub const fn saturating_add(self, rhs: u128) -> Self {
        Self::from_u128(self.to_u128().saturating_add(rhs))
    }

    #[inline(always)]
    pub const fn saturating_sub(self, rhs: u128) -> Self {
        Self::from_u128(self.to_u128().saturating_sub(rhs))
    }
}

// ============================================================================
// COMPANION PDA #1: `OptionSeriesState` (1,024 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct OptionSeriesState {
    pub discriminator: u64,                       // 0..8
    pub authority: [u8; 32],                      // 8..40
    pub authorized_cpi_program: [u8; 32],         // 40..72
    pub authorized_cpi_authority: [u8; 32],       // 72..104
    pub pyth_feed_id: [u8; 32],                   // 104..136
    pub series_id: u64,                           // 136..144
    pub underlying_market_id: u64,                // 144..152
    pub cluster_id: u64,                          // 152..160
    pub init_ts_s: i64,                           // 160..168
    pub expiry_ts_s: i64,                         // 168..176
    pub last_mark_ts_s: i64,                      // 176..184
    pub barrier_breach_ts_s: i64,                 // 184..192
    pub notional_unit_micro: u64,                 // 192..200
    pub oi_long_micro: u64,                       // 200..208
    pub oi_short_micro: u64,                      // 208..216
    pub max_series_oi_micro: u64,                 // 216..224
    pub call_mark_micro: u64,                     // 224..232
    pub put_mark_micro: u64,                      // 232..240
    pub digital_call_mark_micro: u64,             // 240..248
    pub barrier_di_put_mark_micro: u64,           // 248..256
    pub settlement_payout_call_micro: u64,        // 256..264
    pub settlement_payout_put_micro: u64,         // 264..272
    pub settlement_payout_barrier_put_micro: u64, // 272..280
    pub mark_iv_bps: u32,                         // 280..284
    pub implied_skew_bps: i32,                    // 284..288
    pub bump: u8,                                 // 288..289
    pub status: u8,                               // 289..290
    pub option_style: u8,                         // 290..291
    pub is_call: u8,                              // 291..292
    pub barrier_breached: u8,                     // 292..293
    pub flags: u8,                                // 293..294
    pub _pad_hdr: [u8; 2],                        // 294..296
    pub spot_ref_q64: AlignedI128,                // 296..312
    pub strike_q64: AlignedI128,                  // 312..328
    pub barrier_q64: AlignedI128,                 // 328..344
    pub r_q64: AlignedI128,                       // 344..360
    pub q_q64: AlignedI128,                       // 360..376
    pub dt_obs_q64: AlignedI128,                  // 376..392
    pub svi_a_q64: AlignedI128,                   // 392..408
    pub svi_b_q64: AlignedI128,                   // 408..424
    pub svi_rho_q64: AlignedI128,                 // 424..440
    pub svi_m_q64: AlignedI128,                   // 440..456
    pub svi_sigma_q64: AlignedI128,               // 456..472
    pub mark_iv_q64: AlignedI128,                 // 472..488
    pub delta_call_q64: AlignedI128,              // 488..504
    pub delta_put_q64: AlignedI128,               // 504..520
    pub gamma_s_q64: AlignedI128,                 // 520..536
    pub vega_pct_s_q64: AlignedI128,              // 536..552
    pub theta_call_pct_s_q64: AlignedI128,        // 552..568
    pub theta_put_pct_s_q64: AlignedI128,         // 568..584
    pub digital_call_q64: AlignedI128,            // 584..600
    pub digital_put_q64: AlignedI128,             // 600..616
    pub barrier_di_put_delta_q64: AlignedI128,    // 616..632
    pub settlement_spot_q64: AlignedI128,         // 632..648
    pub _reserved: [u64; 47],                     // 648..1024
}

impl Default for OptionSeriesState {
    #[inline(always)]
    fn default() -> Self {
        Self::zeroed()
    }
}

impl MeridianAccountPod for OptionSeriesState {
    const DISCRIMINATOR: u64 = DISC_OPTION_SERIES;
    const EXACT_SIZE: usize = OPTION_SERIES_SIZE;
}

// ============================================================================
// COMPANION PDA #2: `CollateralExt` (128 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct CollateralExt {
    pub discriminator: u64,          // 0..8
    pub margin_account: [u8; 32],    // 8..40
    pub receipt_mint: [u8; 32],      // 40..72
    pub source_state: [u8; 32],      // 72..104
    pub pledged_amount: u64,         // 104..112
    pub collateral_value_micro: u64, // 112..120
    pub haircut_bps: u16,            // 120..122
    pub source_kind: u8,             // 122..123
    pub bump: u8,                    // 123..124
    pub vault_bump: u8,              // 124..125
    pub receipt_decimals: u8,        // 125..126
    pub flags: u8,                   // 126..127
    pub _pad: u8,                    // 127..128
}

impl MeridianAccountPod for CollateralExt {
    const DISCRIMINATOR: u64 = DISC_COLLATERAL_EXT;
    const EXACT_SIZE: usize = COLLATERAL_EXT_SIZE;
}

// ============================================================================
// COMPANION PDA #3: `MarketRiskLedger` (128 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct MarketRiskLedger {
    pub discriminator: u64,                // 0..8
    pub market_id: u64,                    // 8..16
    pub cluster_id: u64,                   // 16..24
    pub d_eff_micro: u64,                  // 24..32
    pub anomaly_window_start_ts_s: i64,    // 32..40
    pub loss_window_start_ts_s: i64,       // 40..48
    pub agg_bad_debt_10m_micro: u64,       // 48..56
    pub sitg_loss_24h_micro: u64,          // 56..64
    pub m_tail_loss_24h_micro: u64,        // 64..72
    pub m_lp_loss_24h_micro: u64,          // 72..80
    pub fee_res_loss_24h_micro: u64,       // 80..88
    pub adl_extinguished_total_micro: u64, // 88..96
    pub grad_net_burned_fees_micro: u64,   // 96..104
    pub grad_active_bond_micro: u64,       // 104..112
    pub anomaly_cooldown_until_ts_s: i64,  // 112..120
    pub bump: u8,                          // 120..121
    pub in_anomaly_cooldown: u8,           // 121..122
    pub market_tier: u8,                   // 122..123
    pub flags: u8,                         // 123..124
    pub _pad: [u8; 4],                     // 124..128
}

impl MeridianAccountPod for MarketRiskLedger {
    const DISCRIMINATOR: u64 = DISC_MARKET_RISK_LEDGER;
    const EXACT_SIZE: usize = MARKET_RISK_LEDGER_SIZE;
}

impl MarketRiskLedger {
    /// Bit 31 of `_pad` (`u32`) switches between `$0.01` cent units (`10_000` micro-USDC, up to
    /// `$21.47M`) and `$1.00` dollar units (`1_000_000` micro-USDC, up to `$2.147B`) for the
    /// monotonic lifetime graduated-tier backstop draw counter (`[S2A-P0-3]`), preserving the
    /// locked `128 B` ABI and every existing field offset.
    const CUM_DRAWN_DOLLAR_SCALE_BIT: u32 = 1u32 << 31;
    const CUM_DRAWN_VAL_MASK: u32 = 0x7FFF_FFFF;

    /// Monotonic lifetime graduated-tier backstop (`SITG + mTAIL + mLP`) drawn on this market
    /// in micro-USDC (never reset at 24h window boundaries; `[S2A-P0-3]`).
    #[inline(never)]
    pub const fn cum_grad_backstop_drawn_micro(&self) -> u64 {
        let raw = u32::from_le_bytes(self._pad);
        if raw == u32::MAX {
            return u64::MAX;
        }
        let units = (raw & Self::CUM_DRAWN_VAL_MASK) as u64;
        if (raw & Self::CUM_DRAWN_DOLLAR_SCALE_BIT) != 0 {
            units.saturating_mul(1_000_000)
        } else {
            units.saturating_mul(10_000)
        }
    }

    /// Monotonically record `delta_micro` of graduated-tier backstop drawn, ceiling-rounded to
    /// the active quantization unit so sub-unit draws can never bypass the `0.80 * (F + B)`
    /// lifetime conservation bound (`[S2A-P0-3]`).
    #[inline(never)]
    pub fn add_cum_grad_backstop_drawn_micro(&mut self, delta_micro: u64) {
        if delta_micro == 0 {
            return;
        }
        let prev_micro = self.cum_grad_backstop_drawn_micro();
        let next_micro = prev_micro.saturating_add(delta_micro);
        let max_cent_micro = (Self::CUM_DRAWN_VAL_MASK as u64).saturating_mul(10_000);
        let encoded = if next_micro <= max_cent_micro {
            let cents = next_micro.saturating_add(9_999) / 10_000;
            if cents <= (Self::CUM_DRAWN_VAL_MASK as u64) {
                cents as u32
            } else {
                let dollars = next_micro.saturating_add(999_999) / 1_000_000;
                Self::CUM_DRAWN_DOLLAR_SCALE_BIT
                    | (dollars.min(Self::CUM_DRAWN_VAL_MASK as u64) as u32)
            }
        } else {
            let max_dollar_micro = (Self::CUM_DRAWN_VAL_MASK as u64).saturating_mul(1_000_000);
            if next_micro <= max_dollar_micro {
                let dollars = next_micro.saturating_add(999_999) / 1_000_000;
                Self::CUM_DRAWN_DOLLAR_SCALE_BIT
                    | (dollars.min(Self::CUM_DRAWN_VAL_MASK as u64) as u32)
            } else {
                u32::MAX
            }
        };
        self._pad = encoded.to_le_bytes();
    }
}

// ============================================================================
// COMPANION PDA #4: `CorrelationClusterState` (128 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct CorrelationClusterState {
    pub discriminator: u64,                 // 0..8
    pub cluster_id: u64,                    // 8..16
    pub window_start_ts_s: i64,             // 16..24
    pub last_update_ts_s: i64,              // 24..32
    pub sitg_cluster_loss_24h_micro: u64,   // 32..40
    pub m_tail_cluster_loss_24h_micro: u64, // 40..48
    pub m_lp_cluster_loss_24h_micro: u64,   // 48..56
    pub cluster_oi_notional_micro: u64,     // 56..64
    pub max_cluster_oi_micro: u64,          // 64..72
    pub cluster_backstop_drawn_micro: u64,  // 72..80
    pub max_cluster_loss_override_bps: u16, // 80..82
    pub endogenous_group_iv_bps: u16,       // 82..84
    pub active_market_count: u16,           // 84..86
    pub bump: u8,                           // 86..87
    pub flags: u8,                          // 87..88
    pub _reserved: [u64; 5],                // 88..128
}

impl MeridianAccountPod for CorrelationClusterState {
    const DISCRIMINATOR: u64 = DISC_CORRELATION_CLUSTER;
    const EXACT_SIZE: usize = CORRELATION_CLUSTER_SIZE;
}

// ============================================================================
// COMPANION PDA #5: `TrancheVaultState` (1,024 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, PartialEq, Eq, Pod, Zeroable)]
pub struct TrancheVaultState {
    pub discriminator: u64,                      // 0..8
    pub usdc_token_vault: [u8; 32],              // 8..40
    pub receipt_mint: [u8; 32],                  // 40..72
    pub authorized_cpi_program: [u8; 32],        // 72..104
    pub authorized_cpi_authority: [u8; 32],      // 104..136
    pub notice_sec: u32,                         // 136..140
    pub epoch_sec: u32,                          // 140..144
    pub max_epoch_outflow_bps: u16,              // 144..146
    pub base_exit_fee_bps: u16,                  // 146..148
    pub util_kink_bps: u16,                      // 148..150
    pub max_util_haircut_bps: u16,               // 150..152
    pub queue_kink_bps: u16,                     // 152..154
    pub max_queue_haircut_bps: u16,              // 154..156
    pub iv_catalyst_addon_bps: u16,              // 156..158
    pub stress_addon_bps: u16,                   // 158..160
    pub max_single_market_loss_bps: u16,         // 160..162
    pub max_cluster_loss_bps: u16,               // 162..164
    pub global_dd_halt_bps: u16,                 // 164..166
    pub max_util_cap_bps: u16,                   // 166..168
    pub endogenous_group_iv_bps: u32,            // 168..172
    pub tranche_kind: u8,                        // 172..173
    pub bump: u8,                                // 173..174
    pub token_vault_bump: u8,                    // 174..175
    pub receipt_mint_bump: u8,                   // 175..176
    pub in_stress_mode: u8,                      // 176..177
    pub allow_deposit: u8,                       // 177..178
    pub queue_escrow_bump: u8,                   // 178..179
    pub flags: u8,                               // 179..180
    pub _pad_cfg: [u8; 4],                       // 180..184
    pub total_shares: AlignedU128,               // 184..200
    pub queued_shares_total: AlignedU128,        // 200..216
    pub sitg_permanent_seed_shares: AlignedU128, // 216..232
    pub realized_equity_micro: i64,              // 232..240
    pub unrealized_pnl_inv_micro: i64,           // 240..248
    pub pending_loss_reserve_micro: u64,         // 248..256
    pub locked_exposure_micro: u64,              // 256..264
    pub instant_cancelable_clob_cash_micro: u64, // 264..272
    pub share_epoch: u64,                        // 272..280
    pub next_ticket_id: u64,                     // 280..288
    pub peak_equity_24h_micro: u64,              // 288..296
    pub realized_loss_24h_micro: u64,            // 296..304
    pub loss_window_start_ts_s: i64,             // 304..312
    pub last_epoch_settle_ts_s: i64,             // 312..320
    pub epoch_outflow_used_micro: u64,           // 320..328
    pub sitg_basis_reserve_micro: u64,           // 328..336
    pub senior_loan_to_mlp_micro: u64,           // 336..344
    pub senior_basis_notional_micro: u64,        // 344..352
    pub cum_yield_routed_micro: u64,             // 352..360
    pub cum_losses_absorbed_micro: u64,          // 360..368
    pub cum_exit_haircuts_micro: u64,            // 368..376
    pub cum_epoch_settled_micro: u64,            // 376..384
    pub cum_dust_swept_shares: u64,              // 384..392
    pub total_tickets_active: u64,               // 392..400
    pub queue_escrow_ata: [u8; 32],              // 400..432
    pub active_mint_epoch: u64,                  // 432..440
    pub senior_basis_ema_last_ts_s: i64,         // 440..448
    pub senior_basis_ema_apr_bps: i32,           // 448..452
    pub _pad_senior_ema: [u8; 4],                // 452..456
    pub deposit_tvl_cap_micro: u64,              // 456..464 (0 = uncapped)
    pub _reserved: [u64; 70],                    // 464..1024
}

impl TrancheVaultState {
    /// Returns `true` when `mUSD-Senior`'s 72h basis funding EMA is below the 4.20% T-bill floor.
    #[inline(always)]
    pub const fn is_senior_tbill_mode(&self) -> bool {
        (self.flags & TRANCHE_FLAG_SENIOR_TBILL_MODE) != 0
    }

    /// Sets or clears `TRANCHE_FLAG_SENIOR_TBILL_MODE`.
    #[inline(always)]
    pub fn set_senior_tbill_mode(&mut self, active: bool) {
        if active {
            self.flags |= TRANCHE_FLAG_SENIOR_TBILL_MODE;
        } else {
            self.flags &= !TRANCHE_FLAG_SENIOR_TBILL_MODE;
        }
    }
}

impl Default for TrancheVaultState {
    #[inline(always)]
    fn default() -> Self {
        Self::zeroed()
    }
}

impl MeridianAccountPod for TrancheVaultState {
    const DISCRIMINATOR: u64 = DISC_TRANCHE_VAULT;
    const EXACT_SIZE: usize = TRANCHE_VAULT_SIZE;
}

// ============================================================================
// COMPANION PDA #6: `WithdrawNoticeTicket` (128 Bytes Exact, align 8)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct WithdrawNoticeTicket {
    pub discriminator: u64,        // 0..8
    pub tranche_vault: [u8; 32],   // 8..40
    pub owner: [u8; 32],           // 40..72
    pub shares: AlignedU128,       // 72..88
    pub ticket_id: u64,            // 88..96
    pub requested_ts_s: i64,       // 96..104
    pub earliest_settle_ts_s: i64, // 104..112
    pub share_epoch_at_req: u64,   // 112..120
    pub tranche_kind: u8,          // 120..121
    pub bump: u8,                  // 121..122
    pub status: u8,                // 122..123
    pub flags: u8,                 // 123..124
    pub applied_haircut_bps: u16,  // 124..126
    pub _pad: [u8; 2],             // 126..128
}

impl MeridianAccountPod for WithdrawNoticeTicket {
    const DISCRIMINATOR: u64 = DISC_WITHDRAW_TICKET;
    const EXACT_SIZE: usize = WITHDRAW_TICKET_SIZE;
}

// ============================================================================
// COMPILE-TIME SIZE & ALIGNMENT ASSERTIONS
// ============================================================================

const _: () = {
    assert!(core::mem::size_of::<AlignedU128>() == 16 && core::mem::align_of::<AlignedU128>() == 8);
    assert!(
        core::mem::size_of::<OptionSeriesState>() == 1_024
            && core::mem::align_of::<OptionSeriesState>() == 8
    );
    assert!(
        core::mem::size_of::<CollateralExt>() == 128 && core::mem::align_of::<CollateralExt>() == 8
    );
    assert!(
        core::mem::size_of::<MarketRiskLedger>() == 128
            && core::mem::align_of::<MarketRiskLedger>() == 8
    );
    assert!(
        core::mem::size_of::<CorrelationClusterState>() == 128
            && core::mem::align_of::<CorrelationClusterState>() == 8
    );
    assert!(
        core::mem::size_of::<TrancheVaultState>() == 1_024
            && core::mem::align_of::<TrancheVaultState>() == 8
    );
    assert!(core::mem::offset_of!(TrancheVaultState, flags) == 179);
    assert!(core::mem::offset_of!(TrancheVaultState, total_shares) == 184);
    assert!(core::mem::offset_of!(TrancheVaultState, total_tickets_active) == 392);
    assert!(core::mem::offset_of!(TrancheVaultState, queue_escrow_ata) == 400);
    assert!(core::mem::offset_of!(TrancheVaultState, active_mint_epoch) == 432);
    assert!(core::mem::offset_of!(TrancheVaultState, senior_basis_ema_last_ts_s) == 440);
    assert!(core::mem::offset_of!(TrancheVaultState, senior_basis_ema_apr_bps) == 448);
    assert!(core::mem::offset_of!(TrancheVaultState, deposit_tvl_cap_micro) == 456);
    assert!(core::mem::offset_of!(TrancheVaultState, _reserved) == 464);
    assert!(
        core::mem::size_of::<WithdrawNoticeTicket>() == 128
            && core::mem::align_of::<WithdrawNoticeTicket>() == 8
    );
};

// ============================================================================
// CROSS-PROGRAM READ-ONLY `StructuredNoteSeries` INSPECTION (R3.2)
// ============================================================================

/// Read `(nav_per_share_micro, receipt_mint, status)` from an external `meridian-structured`
/// `StructuredNoteSeries` (`512 B`) account buffer without performing a reverse CPI.
/// Callers in `meridian-svm` must additionally verify `account.owner == MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES`.
#[inline(never)]
pub fn read_structured_series_nav_and_mint(
    data: &[u8],
) -> Result<(u64, [u8; 32], u8), MeridianError> {
    if data.len() != STRUCTURED_NOTE_SERIES_SIZE {
        return Err(MeridianError::InvalidAccountSize);
    }
    let Some(disc_slice) = data.get(0..8) else {
        return Err(MeridianError::InvalidAccountSize);
    };
    let disc = u64::from_le_bytes([
        disc_slice[0],
        disc_slice[1],
        disc_slice[2],
        disc_slice[3],
        disc_slice[4],
        disc_slice[5],
        disc_slice[6],
        disc_slice[7],
    ]);
    if disc != DISC_STRUCTURED_NOTE_SERIES {
        return Err(MeridianError::InvalidDiscriminator);
    }

    let Some(mint_slice) =
        data.get(STRUCTURED_SERIES_RECEIPT_MINT_OFFSET..STRUCTURED_SERIES_RECEIPT_MINT_OFFSET + 32)
    else {
        return Err(MeridianError::InvalidAccountSize);
    };
    let mut receipt_mint = [0u8; 32];
    receipt_mint.copy_from_slice(mint_slice);

    let Some(nav_slice) = data
        .get(STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET..STRUCTURED_SERIES_NAV_PER_SHARE_OFFSET + 8)
    else {
        return Err(MeridianError::InvalidAccountSize);
    };
    let nav_per_share_micro = u64::from_le_bytes([
        nav_slice[0],
        nav_slice[1],
        nav_slice[2],
        nav_slice[3],
        nav_slice[4],
        nav_slice[5],
        nav_slice[6],
        nav_slice[7],
    ]);

    let Some(&status) = data.get(STRUCTURED_SERIES_STATUS_OFFSET) else {
        return Err(MeridianError::InvalidAccountSize);
    };

    Ok((nav_per_share_micro, receipt_mint, status))
}

/// Compact read-only leg descriptor unpacked from `StructuredNoteSeries::legs`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct StructuredSeriesLegView {
    pub market_id: u16,
    pub leg_kind: u8,
    pub flags: u8,
    pub qty_per_share_e6: i64,
    pub strike_micro: u64,
}

/// Read-only inspection view of an external `meridian-structured` `StructuredNoteSeries` (`512 B`).
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct StructuredSeriesCollateralView {
    pub receipt_mint: [u8; 32],
    pub nav_per_share_micro: u64,
    pub settled_payout_per_share_micro: u64,
    pub expiry_ts_s: i64,
    pub last_funding_check_ts_s: i64,
    pub strike_price_micro: u64,
    pub barrier_ki_micro: u64,
    pub coupon_bps: u32,
    pub pyth_lazer_feed_id: u32,
    pub template_kind: u8,
    pub series_type: u8,
    pub status: u8,
    pub leg_count: u8,
    pub risk_group_id: u8,
    pub knock_in_triggered: u8,
    pub circuit_breaker_tripped: u8,
    pub legs: [StructuredSeriesLegView; 6],
}

#[inline(always)]
fn read_u64_le_at(data: &[u8], off: usize) -> Result<u64, MeridianError> {
    let s = data
        .get(off..off + 8)
        .ok_or(MeridianError::InvalidAccountSize)?;
    Ok(u64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

#[inline(always)]
fn read_i64_le_at(data: &[u8], off: usize) -> Result<i64, MeridianError> {
    let s = data
        .get(off..off + 8)
        .ok_or(MeridianError::InvalidAccountSize)?;
    Ok(i64::from_le_bytes([
        s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7],
    ]))
}

#[inline(always)]
fn read_u32_le_at(data: &[u8], off: usize) -> Result<u32, MeridianError> {
    let s = data
        .get(off..off + 4)
        .ok_or(MeridianError::InvalidAccountSize)?;
    Ok(u32::from_le_bytes([s[0], s[1], s[2], s[3]]))
}

#[inline(always)]
fn read_u16_le_at(data: &[u8], off: usize) -> Result<u16, MeridianError> {
    let s = data
        .get(off..off + 2)
        .ok_or(MeridianError::InvalidAccountSize)?;
    Ok(u16::from_le_bytes([s[0], s[1]]))
}

/// Read full read-only MTM & status fields from an external `StructuredNoteSeries` (`512 B`) account.
#[inline(never)]
pub fn read_structured_series_collateral_view(
    data: &[u8],
) -> Result<StructuredSeriesCollateralView, MeridianError> {
    let (nav_per_share_micro, receipt_mint, status) = read_structured_series_nav_and_mint(data)?;
    let mut view = StructuredSeriesCollateralView {
        receipt_mint,
        nav_per_share_micro,
        settled_payout_per_share_micro: read_u64_le_at(
            data,
            STRUCTURED_SERIES_SETTLED_PAYOUT_OFFSET,
        )?,
        expiry_ts_s: read_i64_le_at(data, STRUCTURED_SERIES_EXPIRY_TS_OFFSET)?,
        last_funding_check_ts_s: read_i64_le_at(data, STRUCTURED_SERIES_LAST_CHECK_TS_OFFSET)?,
        strike_price_micro: read_u64_le_at(data, STRUCTURED_SERIES_STRIKE_PRICE_OFFSET)?,
        barrier_ki_micro: read_u64_le_at(data, STRUCTURED_SERIES_BARRIER_KI_OFFSET)?,
        coupon_bps: read_u32_le_at(data, STRUCTURED_SERIES_COUPON_BPS_OFFSET)?,
        pyth_lazer_feed_id: read_u32_le_at(data, STRUCTURED_SERIES_LAZER_FEED_ID_OFFSET)?,
        template_kind: *data
            .get(STRUCTURED_SERIES_TEMPLATE_KIND_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        series_type: *data
            .get(STRUCTURED_SERIES_SERIES_TYPE_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        status,
        leg_count: *data
            .get(STRUCTURED_SERIES_LEG_COUNT_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        risk_group_id: *data
            .get(STRUCTURED_SERIES_RISK_GROUP_ID_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        knock_in_triggered: *data
            .get(STRUCTURED_SERIES_KNOCK_IN_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        circuit_breaker_tripped: *data
            .get(STRUCTURED_SERIES_CIRCUIT_BREAKER_OFFSET)
            .ok_or(MeridianError::InvalidAccountSize)?,
        legs: [StructuredSeriesLegView::default(); 6],
    };
    let mut i = 0usize;
    while i < 6 {
        let base = STRUCTURED_SERIES_LEGS_OFFSET + i * STRUCTURED_SERIES_LEG_STRIDE;
        view.legs[i] = StructuredSeriesLegView {
            market_id: read_u16_le_at(data, base)?,
            leg_kind: *data
                .get(base + 2)
                .ok_or(MeridianError::InvalidAccountSize)?,
            flags: *data
                .get(base + 3)
                .ok_or(MeridianError::InvalidAccountSize)?,
            qty_per_share_e6: read_i64_le_at(data, base + 8)?,
            strike_micro: read_u64_le_at(data, base + 16)?,
        };
        i += 1;
    }
    Ok(view)
}
