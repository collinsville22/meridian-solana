//! Byte-exact `#[repr(C, align(8))]` zero-copy account state definitions for Project MERIDIAN.
//! Matches `protocol specification (#18) and `protocol specification (#21) 1-to-1.

use bytemuck::{Pod, Zeroable};
use meridian_math::{
    funding_par_micro, funding_unit_100pct_micro, AlignedI128, EQ_OP_FUNDING_RATE_EMA, EQ_OP_NONE,
    EQ_OP_PROB_WEIGHTED, MAX_Z_Q64, OR_DEFAULT_REBAL_FEE_BPS, OR_DEFAULT_SIGMA_BPS,
    OR_DEFAULT_SKEW_SLOPE_BPS, OR_MAX_SIGMA_BPS, OR_MAX_SKEW_PENALTY_BPS, OR_MIN_SIGMA_BPS,
};

use crate::error::{MeridianError, MeridianResult};
use crate::{
    MeridianAccountPod, COMPACT_SLAB_SIZE, DISC_COMPACT_SLAB, DISC_GLOBAL_CONFIG,
    DISC_GOVERNANCE_TIMELOCK, DISC_HYPER_SIMPLEX_MARKET, DISC_HYPER_SIMPLEX_POSITION,
    DISC_LIQUIDITY_VAULT, DISC_LP_POSITION, DISC_MARGIN_ACCOUNT, DISC_MARKET_STATE,
    DISC_ORDERBOOK_SLAB, GLOBAL_CONFIG_SIZE, GOVERNANCE_TIMELOCK_SIZE, HYPER_SIMPLEX_MARKET_SIZE,
    HYPER_SIMPLEX_POSITION_SIZE, LIQUIDITY_VAULT_SIZE, LP_POSITION_SIZE, MARGIN_ACCOUNT_SIZE,
    MARKET_STATE_SIZE, ORDERBOOK_SLAB_SIZE,
};

// ============================================================================
// CONSTANTS & BITFLAGS
// ============================================================================

pub const INSTRUMENT_LINEAR_PERP: u8 = 0;
pub const INSTRUMENT_BINARY_OUTCOME: u8 = 1;
pub const INSTRUMENT_BARRIER_LOGIT: u8 = 2;

pub const MARKET_STATUS_INIT: u8 = 0;
pub const MARKET_STATUS_ACTIVE: u8 = 1;
pub const MARKET_STATUS_REDUCE_ONLY: u8 = 2;
pub const MARKET_STATUS_FROZEN_DISPUTE: u8 = 3;
pub const MARKET_STATUS_RESOLVED: u8 = 4;

pub const RESOLUTION_PERPETUAL: u8 = 0;
pub const RESOLUTION_PARAMETRIC_PYTH: u8 = 1;
pub const RESOLUTION_NON_PARAMETRIC_DCR: u8 = 2;

pub const DCR_STATE_UNRESOLVED: u8 = 0;
pub const DCR_STATE_FAST_TRACK_PENDING: u8 = 1;
pub const DCR_STATE_CIRCUIT_BREAKER_FROZEN: u8 = 2;
pub const DCR_STATE_FINALIZED: u8 = 3;

pub const COMPARE_GREATER_OR_EQUAL: u8 = 0;
pub const COMPARE_LESS_OR_EQUAL: u8 = 1;
pub const COMPARE_IN_RANGE: u8 = 2;
pub const COMPARE_STRICTLY_LESS: u8 = 3;

pub const LEVERAGE_MODE_SPOT_1X: u8 = 0;
pub const LEVERAGE_MODE_TRANCHED_COLLAR: u8 = 1;
pub const LEVERAGE_MODE_BARRIER_LOGIT: u8 = 2;

pub const VAULT_KIND_BACKSTOP_MLP: u8 = 0;
pub const VAULT_KIND_JUNIOR_TAIL: u8 = 1;

pub const SLAB_MAX_TICKS: usize = 10_000;
pub const SLAB_L2_WORDS: usize = 157; // 157 * 64 = 10,048 bits >= 10,000 ticks
pub const SLAB_L1_WORDS: usize = 3; // 3 * 64 = 192 bits >= 157 L2 words
pub const SLAB_PERP_ACTIVE_WORDS: usize = 156; // 156 * 64 = 9,984 modular perp ticks
pub const SLAB_MAX_ORDERS: usize = 1_508; // Exact fit for 131,072 bytes (128 KB)
pub const SENTINEL_SLOT: u16 = 0xFFFF;

pub const ORDER_FLAG_ACTIVE: u8 = 1 << 0;
pub const ORDER_FLAG_IS_BID: u8 = 1 << 1; // 1 = Canonical YES Bid, 0 = Canonical YES Ask
pub const ORDER_FLAG_SYNTHETIC_NO: u8 = 1 << 2; // 1 = Mapped via 10000 - p_NO involution
pub const ORDER_FLAG_POST_ONLY: u8 = 1 << 3;
pub const ORDER_FLAG_ORACLE_PEGGED: u8 = 1 << 4; // Re-indexes to p_lazer + peg_offset_bps
pub const ORDER_FLAG_TAIL_LIQ_STOP: u8 = 1 << 5; // Junior Tail Vault auto-liquidation stop order
pub const ORDER_FLAG_EVICTED_ORPHAN: u8 = 1 << 6; // Tick scrolled outside active perp ring; detached
pub const ORDER_FLAG_RPI: u8 = 1 << 7; // Retail Price Improvement (verified TEE-VRF 0x41 batch-only)

/// `OR-pm-AMM` + Asymmetric Fee flags stored in `MarketState._reserved[35]` bits `0..8`.
pub const OR_FLAG_ENABLED: u8 = 1 << 0;
pub const OR_FLAG_ASYM_FEE_ENABLED: u8 = 1 << 1;
pub const OR_FLAG_RV_EWMA_ENABLED: u8 = 1 << 2;
pub const OR_FLAG_HARBERGER_RESERVED: u8 = 1 << 3;
pub const OR_FLAG_ZERO_REBAL_FEE: u8 = 1 << 4;

/// `Simplex-pm-AMM` (`0x45`) flags stored in `MarketState._reserved[39]` bits `40..48`.
pub const SIMPLEX_FLAG_ACTIVE: u8 = 1 << 0;
pub const SIMPLEX_FLAG_WINNER_LOCKED: u8 = 1 << 1;
pub const SIMPLEX_FLAG_EMERGENCY_VOID: u8 = 1 << 2;
pub const SIMPLEX_WINNER_NONE: u8 = 0xFF;

/// Rolling 5-min Anomaly Cooldown constants (`MarketState._reserved[37]`).
pub const ANOMALY_COOLDOWN_SEC: u16 = 600;
pub const ANOMALY_ANCHOR_WINDOW_SEC: u16 = 300;

pub const MAX_PERP_SLOTS: usize = 4;
pub const MAX_OUTCOME_SLOTS: usize = 8;

pub const PAUSE_FLAG_NEW_ORDERS: u8 = 1 << 0;
pub const PAUSE_FLAG_WITHDRAWALS: u8 = 1 << 1;
pub const PAUSE_FLAG_CANCEL_ONLY: u8 = 1 << 2;
/// Bit 7 of `GlobalConfig::global_pause_flags`: when set, `total_borrowed_usdc` &
/// `protocol_usdc_float` use `$1.00` (`1_000_000` micro-USDC) units instead of `$0.01`,
/// lifting the protocol solvency float/borrow ceiling 100× from `$42.95M` to `$4.295B`
/// with zero change to the `512 B` `GlobalConfig` ABI!
pub const GLOBAL_FLAG_FLOAT_DOLLAR_SCALE: u8 = 1 << 7;
pub const PAUSE_FLAGS_USER_MASK: u8 =
    PAUSE_FLAG_NEW_ORDERS | PAUSE_FLAG_WITHDRAWALS | PAUSE_FLAG_CANCEL_ONLY;

/// Jito BAM / ACE execution tiering flags (`0x04 GOV_ACTION_SET_BAM_ACE_CONFIG`).
pub const BAM_FLAG_ENABLED: u8 = 1 << 0;
pub const BAM_FLAG_PRIORITY_REBATE: u8 = 1 << 1;
pub const BAM_FLAG_REQUIRE_TIP_FLOOR: u8 = 1 << 2;
pub const BAM_VALID_FLAGS_MASK: u8 =
    BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE | BAM_FLAG_REQUIRE_TIP_FLOOR;
/// Hard cap (`<= 10` bps) on additional BAM/ACE maker rebate boost so `taker_fee >= maker_rebate`
/// conservation can never break.
pub const BAM_MAX_MAKER_REBATE_BOOST_BPS: u8 = 10;

/// Mirror of `BAM_FLAG_*` inside unused bits `3..=5` of `GlobalConfig::global_pause_flags`,
/// preserving `PAUSE_FLAGS_USER_MASK` (`0..=2`), `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE` (`7`),
/// and all 13 active bytes of `GlobalConfig::_reserved[0..13]` without collision.
pub const GLOBAL_FLAG_BAM_ENABLED: u8 = 1 << 3;
pub const GLOBAL_FLAG_BAM_PRIORITY_REBATE: u8 = 1 << 4;
pub const GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR: u8 = 1 << 5;
pub const GLOBAL_BAM_FLAGS_MASK: u8 =
    GLOBAL_FLAG_BAM_ENABLED | GLOBAL_FLAG_BAM_PRIORITY_REBATE | GLOBAL_FLAG_BAM_REQUIRE_TIP_FLOOR;

/// Compact Binary Slab (`9,264 B`, 1-tx, `~0.065 SOL`) constants.
pub const COMPACT_SLAB_MAX_TICKS: usize = 100; // 1¢..99¢ grid (index 1..=99)
pub const COMPACT_SLAB_MAX_ORDERS: usize = 256;

/// `HyperSimplexMarket` winner sentinels and flags.
pub const HYPER_WINNER_UNRESOLVED: u8 = 0xFF;
pub const HYPER_WINNER_EMERGENCY_VOID: u8 = 0xFE;
pub const HYPER_FLAG_MICRO_ISOLATED: u8 = 1 << 0;
pub const HYPER_FLAG_EMERGENCY_VOIDED: u8 = 1 << 1;
pub const HYPER_FLAG_BOND_SLASHED: u8 = 1 << 2;
pub const HYPER_FLAG_BOND_RECLAIMED: u8 = 1 << 3;
/// Grace period (`14d`) after which even a frozen/pending DCR market can be emergency-voided
/// so disputed markets can never permanently deadlock user funds.
pub const MICRO_EMERGENCY_VOID_FROZEN_DCR_GRACE_S: i64 = 14 * 86_400;

/// Permissionless Isolated Micro-Slab (`Gate 5 Invention #7` + V6.2) flags stored in
/// `SlabHeader._reserved[11]` bits `56..64` and mirrored
/// (`ISOLATED | GRADUATED | BOND_SLASHED | WIND_DOWN | BOND_RECLAIMED | EMERGENCY_VOIDED`)
/// into `MarketState._pad_dcr` via `set_micro_mode`.
pub const MICRO_FLAG_ISOLATED: u8 = 1 << 0; // 0x01
pub const MICRO_FLAG_GRADUATED: u8 = 1 << 1; // 0x02
pub const MICRO_FLAG_BOND_SLASHED: u8 = 1 << 2; // 0x04
pub const MICRO_FLAG_WIND_DOWN: u8 = 1 << 3; // 0x08
pub const MICRO_FLAG_BOND_RECLAIMED: u8 = 1 << 4; // 0x10
pub const MICRO_FLAG_EMERGENCY_VOIDED: u8 = 1 << 5; // 0x20
pub const MICRO_MODE_MIRROR_MASK: u16 = (MICRO_FLAG_ISOLATED
    | MICRO_FLAG_GRADUATED
    | MICRO_FLAG_BOND_SLASHED
    | MICRO_FLAG_WIND_DOWN
    | MICRO_FLAG_BOND_RECLAIMED
    | MICRO_FLAG_EMERGENCY_VOIDED) as u16;

/// Permissionless Isolated Micro-Slab economic, bounds & graduation constants (V6.2).
pub const MICRO_MIN_BOND_MICRO_USDC: u64 = 500_000_000; // $500 (Perp/Formula/Funding/DCR)
pub const MICRO_MIN_BOND_BINARY_MICRO_USDC: u64 = 100_000_000; // $100 (Pyth Binary)
pub const MICRO_MIN_BOND_SIMPLEX_MICRO_USDC: u64 = 250_000_000; // $250 (Simplex Anchor; $0 children)
pub const MICRO_MAX_STRIKE_MICRO_USDC: u64 = 1_000_000_000_000_000; // $1B (< 1<<62; zero <<64 wrap)
pub const MICRO_MIN_EXPIRY_OFFSET_S: i64 = 900; // 15 min minimum expiry
pub const MICRO_MAX_EXPIRY_OFFSET_S: i64 = 365 * 86_400; // 365 days maximum expiry
pub const MICRO_FUNDING_VOLUNTARY_LOCK_S: i64 = 86_400; // 24h lock before voluntary Type 5 wind-down
pub const MICRO_EMERGENCY_VOID_PYTH_GRACE_S: i64 = 48 * 3_600; // 48h dead-feed Pyth void grace
pub const MICRO_EMERGENCY_VOID_DCR_GRACE_S: i64 = 7 * 86_400; // 7d abandoned DCR void grace
pub const MICRO_DCR_MIN_PROPOSER_BOND_MICRO_USDC: u64 = 500_000_000; // $500 min proposer bond on community DCR
pub const MICRO_CREATOR_FEE_SHARE_BPS: u64 = 2_000; // 20% of raw protocol fee
pub const MICRO_GRAD_MIN_CKPTS: u8 = 73; // >= 73 hourly checkpoints (~72h)
pub const MICRO_GRAD_MIN_REAL_FEES_MICRO: u64 = 2_500_000_000; // $2,500 net retained protocol fees
pub const MICRO_GRAD_MIN_DEPTH_KUSD: u16 = 50; // $50k min depth per hour
pub const MICRO_GRAD_CKPT_MIN_DT_S: i64 = 3_600; // 1h minimum spacing
pub const MICRO_GRAD_CKPT_MAX_DT_S: i64 = 7_200; // 2h maximum spacing
pub const MICRO_GRAD_BOND_LOCK_S: i64 = 30 * 86_400; // 30-day post-graduation bond + creator-fee clawback lock
pub const MICRO_MIN_MARKET_ID: u16 = 0x8000; // Permissionless market_id range
pub const MICRO_MAX_MARK_STEP_BPS_PER_SEC: u64 = 500; // dt-scaled ±500 bps/sec clamp
pub const MICRO_UNBACKED_U48_MASK: u64 = 0x0000_FFFF_FFFF_FFFF; // u48 max ($281M)

// ============================================================================
// 2.1 `GlobalConfig` (512 Bytes Exact)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct GlobalConfig {
    pub discriminator: u64,
    pub admin_authority: [u8; 32],
    pub usdc_mint: [u8; 32],
    pub jitosol_mint: [u8; 32],
    pub jito_stake_pool: [u8; 32],
    pub insurance_vault: [u8; 32],
    pub pyth_lazer_storage: [u8; 32],
    pub jitosol_exchange_rate_q64: AlignedI128,
    pub group_spot_price_q64: [AlignedI128; 3],
    pub group_maint_radius_bps: [u16; 3],
    pub group_init_radius_bps: [u16; 3],
    pub sol_lazer_feed_id: u32,
    pub last_oracle_sync_ts_s: i64,
    pub tee_enclave_signers: [[u8; 32]; 5],
    pub dcr_council_merkle_root: [u8; 32],
    pub total_markets_created: u64,
    pub sol_maint_weight_bps: u16,
    pub sol_init_weight_bps: u16,
    pub jitosol_maint_weight_bps: u16,
    pub jitosol_init_weight_bps: u16,
    pub global_pause_flags: u8,
    pub tee_quorum_threshold: u8,
    pub bump: u8,
    pub _reserved: [u8; 13],
}

const _: () = {
    assert!(core::mem::size_of::<GlobalConfig>() == GLOBAL_CONFIG_SIZE);
    assert!(core::mem::align_of::<GlobalConfig>() == 8);
};

impl MeridianAccountPod for GlobalConfig {
    const DISCRIMINATOR: u64 = DISC_GLOBAL_CONFIG;
    const EXACT_SIZE: usize = GLOBAL_CONFIG_SIZE;
}

/// Quantization unit (`$0.01 = 10_000` micro-USDC) for `GlobalConfig` solvency float & borrow
/// accounting in default cent-scale mode (max `$42,949,672.95`).
pub const USDC_CENT_MICRO: u64 = 10_000;

/// High-scale quantization unit (`$1.00 = 1_000_000` micro-USDC) when `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`
/// is enabled on `GlobalConfig`, raising the solvency float & borrow cap 100× to `$4,294,967,295.00`.
pub const USDC_DOLLAR_MICRO: u64 = 1_000_000;

/// Maximum share of protocol-owned unencumbered USDC float (`80% = 8_000 bps`) that may back
/// realized negative-USDC margin balances (`100% JitoSOL`/`SOL` collateral accounts, `[G3-P0-4]`).
pub const PROTOCOL_BORROW_CAP_BPS: u64 = 8_000;

impl GlobalConfig {
    /// Active quantization unit in micro-USDC (`$0.01` default, `$1.00` in high-scale dollar mode).
    #[inline(always)]
    pub const fn usdc_float_unit_micro(&self) -> u64 {
        if (self.global_pause_flags & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE) != 0 {
            USDC_DOLLAR_MICRO
        } else {
            USDC_CENT_MICRO
        }
    }

    #[inline(always)]
    pub const fn is_dollar_float_scale(&self) -> bool {
        (self.global_pause_flags & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE) != 0
    }

    /// Upgrade `GlobalConfig` float/borrow accounting from `$0.01` cents (`$42.95M` max) to
    /// `$1.00` dollars (`$4.295B` max). Requires `total_borrowed_usdc == 0` so telescoping per-account
    /// debt accounting remains 100% zero-drift.
    #[inline(never)]
    pub fn enable_dollar_float_scale(&mut self) -> MeridianResult<()> {
        if self.is_dollar_float_scale() {
            return Ok(());
        }
        if self.total_borrowed_usdc_cents() != 0 {
            return Err(MeridianError::UnauthorizedCaller);
        }
        let cur_float_cents = self.protocol_usdc_float_cents();
        self.set_protocol_usdc_float_cents(cur_float_cents / 100);
        self.global_pause_flags |= GLOBAL_FLAG_FLOAT_DOLLAR_SCALE;
        Ok(())
    }
    /// Unaligned-safe reader for the timestamp (seconds) of the last authoritative SOL spot
    /// oracle update (`group_spot_price_q64[0]`), stored as a `u16` lag relative to
    /// `last_oracle_sync_ts_s` in `_reserved[0..2]` (`0xFFFF` = unset, `[R3-P1-2]`, `[G3-P0-4]`).
    pub const fn last_sol_sync_ts_s(&self) -> i64 {
        let lag = u16::from_le_bytes([self._reserved[0], self._reserved[1]]);
        if lag == u16::MAX || self.last_oracle_sync_ts_s <= 0 {
            0
        } else {
            self.last_oracle_sync_ts_s.saturating_sub(lag as i64)
        }
    }

    /// Unaligned-safe writer for `last_sol_sync_ts_s` in `_reserved[0..2]` (`[R3-P1-2]`, `[G3-P0-4]`).
    #[inline(never)]
    pub fn set_last_sol_sync_ts_s(&mut self, ts_s: i64) {
        if ts_s <= 0 {
            self._reserved[0..2].copy_from_slice(&u16::MAX.to_le_bytes());
        } else {
            if self.last_oracle_sync_ts_s < ts_s {
                self.last_oracle_sync_ts_s = ts_s;
            }
            let diff = self.last_oracle_sync_ts_s.saturating_sub(ts_s);
            let lag = if diff >= (u16::MAX as i64) {
                u16::MAX - 1
            } else {
                diff as u16
            };
            self._reserved[0..2].copy_from_slice(&lag.to_le_bytes());
        }
    }

    /// Advance `last_oracle_sync_ts_s` while preserving the exact `last_sol_sync_ts_s()` timestamp
    /// when a non-SOL oracle updates (`[G3-P0-4]`).
    #[inline(never)]
    pub fn advance_last_oracle_sync_ts_s(&mut self, new_ts_s: i64) {
        let prev_sol = self.last_sol_sync_ts_s();
        if new_ts_s > self.last_oracle_sync_ts_s {
            self.last_oracle_sync_ts_s = new_ts_s;
        }
        if prev_sol > 0 {
            self.set_last_sol_sync_ts_s(prev_sol);
        } else {
            self._reserved[0..2].copy_from_slice(&u16::MAX.to_le_bytes());
        }
    }

    /// Protocol-wide sum of quantized realized negative-USDC margin debt across all accounts,
    /// in `$0.01` (`10_000` micro-USDC) ceiling units, stored in `_reserved[2..6]` (`[G3-P0-4]`).
    pub const fn total_borrowed_usdc_cents(&self) -> u32 {
        u32::from_le_bytes([
            self._reserved[2],
            self._reserved[3],
            self._reserved[4],
            self._reserved[5],
        ])
    }

    pub const fn total_borrowed_usdc_micro(&self) -> u64 {
        (self.total_borrowed_usdc_cents() as u64).saturating_mul(self.usdc_float_unit_micro())
    }

    pub fn set_total_borrowed_usdc_cents(&mut self, cents: u32) {
        self._reserved[2..6].copy_from_slice(&cents.to_le_bytes());
    }

    /// Unencumbered protocol-owned USDC float (Backstop MLP deposits + protocol fees minus
    /// socialized bad debt) in `usdc_float_unit_micro()` floor units, stored in
    /// `_reserved[6..8]` (lo) + `_reserved[11..13]` (hi) (`[G3-P0-4]`).
    #[inline(never)]
    pub const fn protocol_usdc_float_cents(&self) -> u32 {
        u32::from_le_bytes([
            self._reserved[6],
            self._reserved[7],
            self._reserved[11],
            self._reserved[12],
        ])
    }

    pub const fn protocol_usdc_float_micro(&self) -> u64 {
        (self.protocol_usdc_float_cents() as u64).saturating_mul(self.usdc_float_unit_micro())
    }

    pub fn set_protocol_usdc_float_cents(&mut self, cents: u32) {
        let b = cents.to_le_bytes();
        self._reserved[6] = b[0];
        self._reserved[7] = b[1];
        self._reserved[11] = b[2];
        self._reserved[12] = b[3];
    }

    /// Maximum allowed protocol-wide realized negative-USDC borrow (`80%` of unencumbered float).
    pub const fn protocol_usdc_borrow_cap_cents(&self) -> u32 {
        (((self.protocol_usdc_float_cents() as u64) * PROTOCOL_BORROW_CAP_BPS) / 10_000) as u32
    }

    /// Credit unencumbered protocol USDC float (floor-rounded to active quantization unit).
    /// Auto-upgrades cleanly to `$1.00` scale (`$4.295B` cap) if crediting would exceed the `$42.95M`
    /// cent ceiling and `total_borrowed_usdc == 0`.
    #[inline(never)]
    pub fn add_protocol_usdc_float_micro(&mut self, delta_micro: u64) {
        if !self.is_dollar_float_scale() && self.total_borrowed_usdc_cents() == 0 {
            let cur_micro = self.protocol_usdc_float_micro();
            if cur_micro.saturating_add(delta_micro) > (u32::MAX as u64) * USDC_CENT_MICRO {
                let _ = self.enable_dollar_float_scale();
            }
        }
        let unit = self.usdc_float_unit_micro();
        let add_units = (delta_micro / unit).min(u32::MAX as u64) as u32;
        if add_units > 0 {
            let next = self.protocol_usdc_float_cents().saturating_add(add_units);
            self.set_protocol_usdc_float_cents(next);
        }
    }

    /// Credit unencumbered protocol USDC float by an exact active-scale unit delta
    /// (auto-upgrading to `$1.00` dollar scale if adding cents would exceed `u32::MAX` while `total_borrowed == 0`).
    #[inline(never)]
    pub fn add_protocol_usdc_float_cents(&mut self, delta_units: u32) {
        if delta_units == 0 {
            return;
        }
        if !self.is_dollar_float_scale()
            && self.total_borrowed_usdc_cents() == 0
            && (self.protocol_usdc_float_cents() as u64).saturating_add(delta_units as u64)
                > (u32::MAX as u64)
            && self.enable_dollar_float_scale().is_ok()
        {
            let add_dollars = delta_units / 100;
            if add_dollars > 0 {
                let next = self.protocol_usdc_float_cents().saturating_add(add_dollars);
                self.set_protocol_usdc_float_cents(next);
            }
            return;
        }
        let next = self.protocol_usdc_float_cents().saturating_add(delta_units);
        self.set_protocol_usdc_float_cents(next);
    }

    /// Telescoping cumulative protocol fee float credit (`[P0-16]`):
    /// Computes `(post_fee_micro / unit) - (pre_fee_micro / unit)` in the active float scale
    /// (`$0.01` normally or `$1.00` under `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`) so sub-`$1` retail fees
    /// accumulate cleanly across trades without ever flooring to `0` and collapsing float on sweep!
    #[inline(never)]
    pub fn add_protocol_fee_float_telescoping(&mut self, pre_fee_micro: u64, post_fee_micro: u64) {
        if post_fee_micro <= pre_fee_micro {
            return;
        }
        let delta_micro = post_fee_micro - pre_fee_micro;
        if !self.is_dollar_float_scale() && self.total_borrowed_usdc_cents() == 0 {
            let cur_micro = self.protocol_usdc_float_micro();
            if cur_micro.saturating_add(delta_micro) > (u32::MAX as u64) * USDC_CENT_MICRO {
                let _ = self.enable_dollar_float_scale();
            }
        }
        let unit = self.usdc_float_unit_micro();
        let add_units = (post_fee_micro / unit)
            .saturating_sub(pre_fee_micro / unit)
            .min(u32::MAX as u64) as u32;
        if add_units > 0 {
            let next = self.protocol_usdc_float_cents().saturating_add(add_units);
            self.set_protocol_usdc_float_cents(next);
        }
    }

    /// Debit unencumbered protocol USDC float (ceil-rounded so bad debt/withdrawals never understate draw).
    #[inline(never)]
    pub fn sub_protocol_usdc_float_micro(&mut self, delta_micro: u64) {
        let unit = self.usdc_float_unit_micro();
        let sub_units = delta_micro.div_ceil(unit).min(u32::MAX as u64) as u32;
        if sub_units > 0 {
            let next = self.protocol_usdc_float_cents().saturating_sub(sub_units);
            self.set_protocol_usdc_float_cents(next);
        }
    }

    /// Convert a quantized cent count (`ceil(micro / 10_000)`) into the active `GlobalConfig`
    /// float/borrow unit (`$0.01` cents normally, `$1.00` dollars when `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`
    /// is enabled) so dollar-scale mode never overcounts debt by `100x`.
    pub const fn cents_to_active_units(&self, cents: u32) -> u32 {
        if self.is_dollar_float_scale() {
            cents.div_ceil(100)
        } else {
            cents
        }
    }

    /// Verify (without mutating) whether increasing an account's quantized realized debt from
    /// `prev_cents` to `next_cents` respects the `80%` `protocol_usdc_float` solvency cap (`[G3-P0-4]`).
    #[inline(never)]
    pub fn check_borrow_cap_delta(&self, prev_cents: u32, next_cents: u32) -> MeridianResult<()> {
        let prev_u = self.cents_to_active_units(prev_cents);
        let next_u = self.cents_to_active_units(next_cents);
        if next_u <= prev_u {
            return Ok(());
        }
        let delta = next_u - prev_u;
        let projected = self
            .total_borrowed_usdc_cents()
            .checked_add(delta)
            .ok_or(MeridianError::MathOverflow)?;
        if projected > self.protocol_usdc_borrow_cap_cents() {
            return Err(MeridianError::InsufficientVaultLiquidity);
        }
        Ok(())
    }

    /// Telescoping reconciliation of an account's quantized realized negative-USDC debt (`[G3-P0-4]`).
    /// Exact zero-drift property under both `$0.01` and `$1.00` (`GLOBAL_FLAG_FLOAT_DOLLAR_SCALE`) modes.
    #[inline(never)]
    pub fn reconcile_borrowed_usdc_cents(
        &mut self,
        prev_cents: u32,
        next_cents: u32,
        enforce_cap: bool,
    ) -> MeridianResult<()> {
        let prev_u = self.cents_to_active_units(prev_cents);
        let next_u = self.cents_to_active_units(next_cents);
        if prev_u == next_u {
            return Ok(());
        }
        let cur = self.total_borrowed_usdc_cents();
        let updated = if next_u > prev_u {
            let delta = next_u - prev_u;
            let next = cur.checked_add(delta).ok_or(MeridianError::MathOverflow)?;
            if enforce_cap && next > self.protocol_usdc_borrow_cap_cents() {
                return Err(MeridianError::InsufficientVaultLiquidity);
            }
            next
        } else {
            cur.saturating_sub(prev_u - next_u)
        };
        self.set_total_borrowed_usdc_cents(updated);
        Ok(())
    }

    /// Endogenous `pm-AMM` annualized implied volatility in bps (`0..=50_000`) for Risk Group `g` (`0..3`),
    /// quantized in `200 bps` (`2%`) steps inside `_reserved[8..11]` (`Kill-Shot #2`, zero size change).
    pub const fn group_implied_vol_bps(&self, g: usize) -> u32 {
        if g < 3 {
            (self._reserved[8 + g] as u32) * 200
        } else {
            0
        }
    }

    /// Store endogenous `pm-AMM` implied volatility for Risk Group `g` (`0..3`) into `_reserved[8..11]`.
    #[inline(never)]
    pub fn set_group_implied_vol_bps(&mut self, g: usize, vol_bps: u32) {
        if let Some(slot) = self._reserved.get_mut(8 + g) {
            if g < 3 {
                let q = (vol_bps.min(50_000) / 200).min(255) as u8;
                *slot = q;
            }
        }
    }

    /// Mirrored Jito BAM / ACE execution tier flags (`BAM_FLAG_*`) stored in bits `3..=5` of
    /// `global_pause_flags` (zero collision with `_reserved[0..13]` solvency float/borrow bytes).
    #[inline(always)]
    pub const fn bam_ace_tier_flags(&self) -> u8 {
        (self.global_pause_flags & GLOBAL_BAM_FLAGS_MASK) >> 3
    }

    /// Update mirrored Jito BAM / ACE tier flags in `global_pause_flags` bits `3..=5`,
    /// preserving user pause bits (`0..=2`) and `GLOBAL_FLAG_FLOAT_DOLLAR_SCALE` (bit `7`).
    #[inline(always)]
    pub fn set_bam_ace_tier_flags(&mut self, flags: u8) {
        let shifted = (flags & BAM_VALID_FLAGS_MASK) << 3;
        self.global_pause_flags = (self.global_pause_flags & !GLOBAL_BAM_FLAGS_MASK) | shifted;
    }
}

// ============================================================================
// 2.2 `MarketState` (1,024 Bytes Exact)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct MarketState {
    pub discriminator: u64,
    pub market_id: u16,
    pub instrument_kind: u8,
    pub risk_group_id: u8,
    pub market_status: u8,
    pub resolution_kind: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub orderbook_slab: [u8; 32],
    pub usdc_vault: [u8; 32],
    pub pyth_pull_price_account: [u8; 32],
    pub pyth_lazer_feed_id: u32,
    pub base_taker_fee_bps: u16,
    pub base_maker_rebate_bps: i16,
    pub lot_size_micro_usdc: u64,
    pub last_lazer_ts_us: u64,
    pub expiry_ts_s: i64,
    pub mark_price_q64: AlignedI128,
    pub index_price_q64: AlignedI128,
    pub ema_price_300s_q64: AlignedI128,
    pub parametric_strike_q64: AlignedI128,
    pub amm_yes_reserve_q64: AlignedI128,
    pub amm_no_reserve_q64: AlignedI128,
    pub amm_l0_q64: AlignedI128,
    pub amm_l_eff_q64: AlignedI128,
    pub amm_score_z_q64: AlignedI128,
    pub amm_phi_z_q64: AlignedI128,
    pub acc_usdc_per_share_q64: AlignedI128,
    pub acc_yes_per_share_q64: AlignedI128,
    pub acc_no_per_share_q64: AlignedI128,
    pub amm_total_lp_shares: u64,
    pub amm_last_decay_ts_s: i64,
    pub amm_bled_usdc_micro: u64,
    pub amm_bled_yes_lots: u64,
    pub amm_bled_no_lots: u64,
    pub vault_minted_pairs_lots: u64,
    pub resting_bid_collateral_micro: u64,
    pub d_eff_micro_usdc: u64,
    pub d_raw_last_micro_usdc: u64,
    pub d_eff_last_ts_s: i64,
    pub open_interest_lots: u64,
    pub oi_window_start_lots: u64,
    pub cum_funding_long_q64: AlignedI128,
    pub cum_funding_short_q64: AlignedI128,
    pub cum_tail_funding_q64: AlignedI128,
    pub last_funding_ts_s: i64,
    pub vwap_num_300s: u64,
    pub vwap_den_300s: u64,
    pub vwap_price_300s_bps: u32,
    pub oracle_conf_bps: u16,
    pub amm_f_base_bps: u16,
    pub resolution_spec_hash: [u8; 32],
    pub dcr_proposer: [u8; 32],
    pub dcr_challenger: [u8; 32],
    pub dcr_evidence_hash: [u8; 32],
    pub proposer_bond_micro_usdc: u64,
    pub challenger_bond_micro_usdc: u64,
    pub fast_track_unlock_ts_s: i64,
    pub proposed_outcome_bps: u16,
    pub resolved_outcome_bps: u16,
    pub dcr_state: u8,
    pub tee_attestation_mask: u8,
    pub comparison_op: u8,
    pub bond_in_margin: u8,
    pub challenger_outcome_bps: u16,
    pub _pad_dcr: u16,
    pub tick_size_micro_usdc: u32,
    pub _reserved: [u64; 41],
}

const _: () = {
    assert!(core::mem::size_of::<MarketState>() == MARKET_STATE_SIZE);
    assert!(core::mem::align_of::<MarketState>() == 8);
};

impl MeridianAccountPod for MarketState {
    const DISCRIMINATOR: u64 = DISC_MARKET_STATE;
    const EXACT_SIZE: usize = MARKET_STATE_SIZE;
}

impl MarketState {
    /// Store epoch-anchored `pm-AMM` baseline inside `_reserved[0..10]` so crankless decay
    /// between LP/swap epochs has identically 0 ULP multi-step drift.
    #[inline(never)]
    #[allow(clippy::too_many_arguments)]
    pub fn set_amm_epoch_anchor(
        &mut self,
        epoch_x_q64: i128,
        epoch_y_q64: i128,
        epoch_l_q64: i128,
        epoch_tau_s: u64,
        epoch_merged_usdc_micro: u64,
        epoch_bled_yes_lots: u64,
        epoch_bled_no_lots: u64,
    ) {
        let x = AlignedI128::from_i128(epoch_x_q64);
        let y = AlignedI128::from_i128(epoch_y_q64);
        let l = AlignedI128::from_i128(epoch_l_q64);
        self._reserved[0] = x.lo;
        self._reserved[1] = x.hi as u64;
        self._reserved[2] = y.lo;
        self._reserved[3] = y.hi as u64;
        self._reserved[4] = l.lo;
        self._reserved[5] = l.hi as u64;
        self._reserved[6] = epoch_tau_s;
        self._reserved[7] = epoch_merged_usdc_micro;
        self._reserved[8] = epoch_bled_yes_lots;
        self._reserved[9] = epoch_bled_no_lots;
        let acc_u = self.acc_usdc_per_share_q64;
        let acc_y = self.acc_yes_per_share_q64;
        let acc_n = self.acc_no_per_share_q64;
        self._reserved[10] = acc_u.lo;
        self._reserved[11] = acc_u.hi as u64;
        self._reserved[12] = acc_y.lo;
        self._reserved[13] = acc_y.hi as u64;
        self._reserved[14] = acc_n.lo;
        self._reserved[15] = acc_n.hi as u64;
    }

    #[inline(never)]
    #[allow(clippy::type_complexity)]
    pub fn get_amm_epoch_anchor(&self) -> (i128, i128, i128, u64, u64, u64, u64, i128, i128, i128) {
        let x = AlignedI128 {
            lo: self._reserved[0],
            hi: self._reserved[1] as i64,
        }
        .to_i128();
        let y = AlignedI128 {
            lo: self._reserved[2],
            hi: self._reserved[3] as i64,
        }
        .to_i128();
        let l = AlignedI128 {
            lo: self._reserved[4],
            hi: self._reserved[5] as i64,
        }
        .to_i128();
        let tau = self._reserved[6];
        let merged = self._reserved[7];
        let bled_y = self._reserved[8];
        let bled_n = self._reserved[9];
        let acc_u = AlignedI128 {
            lo: self._reserved[10],
            hi: self._reserved[11] as i64,
        }
        .to_i128();
        let acc_y = AlignedI128 {
            lo: self._reserved[12],
            hi: self._reserved[13] as i64,
        }
        .to_i128();
        let acc_n = AlignedI128 {
            lo: self._reserved[14],
            hi: self._reserved[15] as i64,
        }
        .to_i128();
        (x, y, l, tau, merged, bled_y, bled_n, acc_u, acc_y, acc_n)
    }

    #[inline(always)]
    pub fn add_protocol_fee_micro_usdc(&mut self, fee_micro: u64) {
        self._reserved[16] = self._reserved[16].saturating_add(fee_micro);
    }

    #[inline(always)]
    pub fn sub_protocol_fee_micro_usdc(&mut self, fee_micro: u64) {
        self._reserved[16] = self._reserved[16].saturating_sub(fee_micro);
    }

    #[inline(always)]
    pub const fn protocol_fee_micro_usdc(&self) -> u64 {
        self._reserved[16]
    }

    #[inline(always)]
    pub fn add_amm_lp_fee_micro_usdc(&mut self, fee_micro: u64) {
        self._reserved[17] = self._reserved[17].saturating_add(fee_micro);
    }

    #[inline(always)]
    pub fn sub_amm_lp_fee_micro_usdc(&mut self, fee_micro: u64) {
        self._reserved[17] = self._reserved[17].saturating_sub(fee_micro);
    }

    #[inline(always)]
    pub const fn amm_lp_fee_micro_usdc(&self) -> u64 {
        self._reserved[17]
    }

    #[inline(always)]
    pub fn sync_amm_epoch_acc_usdc(&mut self) {
        let acc_u = self.acc_usdc_per_share_q64;
        self._reserved[10] = acc_u.lo;
        self._reserved[11] = acc_u.hi as u64;
    }

    #[inline(always)]
    pub fn add_tail_vault_backed_micro_usdc(&mut self, amount_micro: u64) {
        self._reserved[18] = self._reserved[18].saturating_add(amount_micro);
    }

    #[inline(always)]
    pub fn sub_tail_vault_backed_micro_usdc(&mut self, amount_micro: u64) {
        self._reserved[18] = self._reserved[18].saturating_sub(amount_micro);
    }

    #[inline(always)]
    pub const fn tail_vault_backed_micro_usdc(&self) -> u64 {
        self._reserved[18]
    }

    #[inline(always)]
    pub fn add_redeemed_payout_micro_usdc(&mut self, payout_micro: u64) {
        self._reserved[19] = self._reserved[19].saturating_add(payout_micro);
    }

    #[inline(always)]
    pub const fn redeemed_payout_micro_usdc(&self) -> u64 {
        self._reserved[19]
    }

    #[inline(always)]
    pub fn add_collar_minted_lots(&mut self, lots: u64) {
        self._reserved[20] = self._reserved[20].saturating_add(lots);
    }

    #[inline(always)]
    pub fn sub_collar_minted_lots(&mut self, lots: u64) {
        self._reserved[20] = self._reserved[20].saturating_sub(lots);
    }

    #[inline(always)]
    pub fn add_net_funding_escrow_micro(&mut self, delta_micro: i64) {
        let cur = self._reserved[21] as i64;
        self._reserved[21] = cur.saturating_add(delta_micro) as u64;
    }

    #[inline(always)]
    pub const fn net_funding_escrow_micro(&self) -> i64 {
        self._reserved[21] as i64
    }

    #[inline(always)]
    pub fn set_vwap_window_start_ts_s(&mut self, ts_s: i64) {
        self._reserved[22] = ts_s as u64;
    }

    #[inline(always)]
    pub const fn vwap_window_start_ts_s(&self) -> i64 {
        self._reserved[22] as i64
    }

    #[inline(always)]
    pub fn set_expiry_print_frozen(&mut self, frozen: bool) {
        self._reserved[23] = if frozen { 1 } else { 0 };
    }

    #[inline(always)]
    pub const fn expiry_print_frozen(&self) -> bool {
        self._reserved[23] != 0
    }

    /// Configure Event-Contingent ("Multiverse / Futarchy") Perpetual metadata inside `_reserved[24]` (`Kill-Shot #1`):
    /// - `event_market_id`: linked Binary/DCR event market ID (`0` = unconditional standard market)
    /// - `trigger_outcome`: `1 = YES (10_000 bps)`, `2 = NO (0 bps)`
    /// - `target_perp_market_id`: live Perp market ID to atomically activate into when condition holds
    #[inline(never)]
    pub fn set_contingent_config(
        &mut self,
        event_market_id: u16,
        trigger_outcome: u8,
        target_perp_market_id: u16,
    ) {
        self._reserved[24] = (event_market_id as u64)
            | ((trigger_outcome as u64) << 16)
            | ((target_perp_market_id as u64) << 24);
    }

    #[inline(always)]
    pub const fn contingent_event_market_id(&self) -> u16 {
        (self._reserved[24] & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn contingent_trigger_outcome(&self) -> u8 {
        ((self._reserved[24] >> 16) & 0xFF) as u8
    }

    #[inline(always)]
    pub const fn contingent_target_perp_market_id(&self) -> u16 {
        ((self._reserved[24] >> 24) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn is_contingent_perp(&self) -> bool {
        self.instrument_kind == INSTRUMENT_LINEAR_PERP && self.contingent_event_market_id() != 0
    }

    /// Returns `true` iff a contingent perp's linked event resolved IN FAVOR of activation.
    #[inline(always)]
    pub const fn contingent_condition_met(&self, resolved_outcome_bps: u16) -> bool {
        let trig = self.contingent_trigger_outcome();
        (trig == 1 && resolved_outcome_bps == 10_000) || (trig == 2 && resolved_outcome_bps == 0)
    }

    /// Exact zero-drift quote-entry escrow offset for partially-voided contingent perp slots (`_reserved[25]`).
    #[inline(always)]
    pub fn add_contingent_void_quote_micro(&mut self, delta_micro: i64) {
        let cur = self._reserved[25] as i64;
        self._reserved[25] = cur.saturating_add(delta_micro) as u64;
    }

    #[inline(always)]
    pub const fn contingent_void_quote_micro(&self) -> i64 {
        self._reserved[25] as i64
    }

    /// Exact net base-lots offset for partially-voided contingent perp slots (`_reserved[26]`).
    #[inline(always)]
    pub fn add_contingent_void_base_lots(&mut self, delta_lots: i64) {
        let cur = self._reserved[26] as i64;
        self._reserved[26] = cur.saturating_add(delta_lots) as u64;
    }

    #[inline(always)]
    pub const fn contingent_void_base_lots(&self) -> i64 {
        self._reserved[26] as i64
    }

    /// Endogenous `pm-AMM` annualized implied volatility in bps (`0..=50_000`, `_reserved[27]`, `Kill-Shot #2`).
    #[inline(always)]
    pub fn set_implied_vol_bps(&mut self, vol_bps: u32) {
        self._reserved[27] = vol_bps.min(50_000) as u64;
    }

    #[inline(always)]
    pub const fn implied_vol_bps(&self) -> u32 {
        (self._reserved[27] & 0xFFFF_FFFF) as u32
    }

    /// Minimum persistence window (seconds) after a downward `pm-AMM` move before `0x24` or
    /// `0x20` Step 1b may execute a Tranched Collar stop-liquidation (`[G3-P1-10]` flash-swap guard).
    pub const COLLAR_FLASH_COOLDOWN_S: i64 = 2;

    /// Record any downward `pm-AMM` probability move into `_reserved[28]` (`win_ts_s`) and
    /// `_reserved[30]` (`pre_crash_mark_bps`) so no single-tx, same-slot, or rapid `< 2s`
    /// multi-swap `pm-AMM` flash-crash can trigger `0x24` or `0x20` Step 1b collar liquidations.
    #[inline(never)]
    pub fn observe_pmamm_flash_window(
        &mut self,
        now_ts_s: i64,
        pre_swap_mark_bps: u32,
        post_swap_mark_bps: u32,
    ) {
        let pre_c = pre_swap_mark_bps.clamp(1, 9_999) as u64;
        let post_c = post_swap_mark_bps.clamp(1, 9_999) as u64;
        if post_c < pre_c {
            let prev_ts = self._reserved[28] as i64;
            let prev_pre = self._reserved[30];
            let anchor = if prev_pre > 0
                && now_ts_s < prev_ts.saturating_add(Self::COLLAR_FLASH_COOLDOWN_S)
            {
                prev_pre.max(pre_c)
            } else {
                pre_c
            };
            self._reserved[28] = now_ts_s as u64;
            self._reserved[30] = anchor;
        }
    }

    /// Returns `true` iff a collar stop breach is NOT an unconfirmed `< 2s` `pm-AMM` flash-crash.
    pub const fn collar_flash_window_confirmed(&self, now_ts_s: i64, stop_thresh_bps: u32) -> bool {
        let pre_mark = self._reserved[30] as u32;
        if pre_mark == 0 {
            return true;
        }
        let win_ts = self._reserved[28] as i64;
        !(now_ts_s < win_ts.saturating_add(Self::COLLAR_FLASH_COOLDOWN_S)
            && pre_mark > stop_thresh_bps)
    }

    /// Last unix timestamp (seconds) at which this market stepped implied volatility
    /// (`_reserved[29]`, `[G3-P0-3]` single-slot IV spam rate limiter).
    #[inline(always)]
    pub fn set_last_iv_ts_s(&mut self, ts_s: i64) {
        self._reserved[29] = ts_s as u64;
    }

    #[inline(always)]
    pub const fn last_iv_ts_s(&self) -> i64 {
        self._reserved[29] as i64
    }

    // ========================================================================
    // Invention #1 (`OR-pm-AMM` + Asymmetric Fee): `_reserved[31..=35]`
    // (`[BLOCKER P0-A #219]`: Mutually exclusive with Simplex — every `or_*`
    // getter returns `0`/`false` and every `set_or_*` writer is a no-op when
    // `self.is_simplex_market()` so Simplex metadata in `_reserved[31..=35]`
    // can NEVER alias or be wiped!)
    // ========================================================================

    #[inline(always)]
    pub const fn or_flags(&self) -> u8 {
        if self.is_simplex_market() && self.is_micro_slab() {
            return 0;
        }
        (self._reserved[35] & 0xFF) as u8
    }

    #[inline(always)]
    pub const fn or_pm_amm_enabled(&self) -> bool {
        if self.is_simplex_market() {
            return false;
        }
        (self.or_flags() & OR_FLAG_ENABLED) != 0
    }

    #[inline(always)]
    pub const fn or_asym_fee_enabled(&self) -> bool {
        if self.is_simplex_market() && self.is_micro_slab() {
            return false;
        }
        (self.or_flags() & OR_FLAG_ASYM_FEE_ENABLED) != 0
    }

    #[inline(always)]
    pub const fn or_rv_ewma_enabled(&self) -> bool {
        if self.is_simplex_market() {
            return false;
        }
        (self.or_flags() & OR_FLAG_RV_EWMA_ENABLED) != 0
    }

    #[inline(never)]
    pub const fn or_z_offset_q64(&self) -> i128 {
        if self.is_simplex_market() || self.comparison_op == COMPARE_IN_RANGE {
            return 0;
        }
        AlignedI128 {
            lo: self._reserved[31],
            hi: self._reserved[32] as i64,
        }
        .to_i128()
    }

    #[inline(never)]
    pub fn set_or_z_offset_q64(&mut self, delta_q64: i128) {
        if self.is_simplex_market() || self.comparison_op == COMPARE_IN_RANGE {
            return;
        }
        let clamped = delta_q64.clamp(-(2 * MAX_Z_Q64), 2 * MAX_Z_Q64);
        let a = AlignedI128::from_i128(clamped);
        self._reserved[31] = a.lo;
        self._reserved[32] = a.hi as u64;
    }

    #[inline(always)]
    pub const fn or_rv_last_spot_micro(&self) -> u64 {
        if self.is_simplex_market() {
            return 0;
        }
        self._reserved[33]
    }

    #[inline(always)]
    pub fn set_or_rv_last_spot_micro(&mut self, spot_micro: u64) {
        if self.is_simplex_market() {
            return;
        }
        self._reserved[33] = spot_micro;
    }

    #[inline(always)]
    pub const fn or_rv_last_ts_s(&self) -> u32 {
        if self.is_simplex_market() {
            return 0;
        }
        (self._reserved[34] & 0xFFFF_FFFF) as u32
    }

    #[inline(always)]
    pub fn set_or_rv_last_ts_s(&mut self, ts_s: u32) {
        if self.is_simplex_market() {
            return;
        }
        self._reserved[34] = (self._reserved[34] & !0xFFFF_FFFFu64) | (ts_s as u64);
    }

    #[inline(always)]
    pub const fn or_anchor_pool_z_q28(&self) -> i32 {
        if self.is_simplex_market() {
            return 0;
        }
        ((self._reserved[34] >> 32) as u32) as i32
    }

    #[inline(always)]
    pub const fn or_anchor_pool_z_q64(&self) -> i128 {
        if self.is_simplex_market() {
            return 0;
        }
        (self.or_anchor_pool_z_q28() as i128) << 36
    }

    #[inline(never)]
    pub fn set_or_anchor_pool_z_q64(&mut self, z0_q64: i128) {
        if self.is_simplex_market() {
            return;
        }
        let q28 = (z0_q64 >> 36).clamp(i32::MIN as i128, i32::MAX as i128) as i32;
        self._reserved[34] = (self._reserved[34] & 0xFFFF_FFFFu64) | (((q28 as u32) as u64) << 32);
    }

    #[inline(never)]
    pub const fn or_sigma_bps(&self) -> u16 {
        if self.is_simplex_market() {
            return OR_DEFAULT_SIGMA_BPS;
        }
        let raw = ((self._reserved[35] >> 8) & 0xFFFF) as u16;
        if raw == 0 {
            OR_DEFAULT_SIGMA_BPS
        } else if raw < OR_MIN_SIGMA_BPS {
            OR_MIN_SIGMA_BPS
        } else if raw > OR_MAX_SIGMA_BPS {
            OR_MAX_SIGMA_BPS
        } else {
            raw
        }
    }

    #[inline(never)]
    pub fn set_or_sigma_bps(&mut self, sigma_bps: u16) {
        if self.is_simplex_market() {
            return;
        }
        let clamped = sigma_bps.clamp(OR_MIN_SIGMA_BPS, OR_MAX_SIGMA_BPS);
        self._reserved[35] = (self._reserved[35] & !(0xFFFFu64 << 8)) | ((clamped as u64) << 8);
    }

    pub const fn or_rebal_fee_bps(&self) -> u16 {
        if self.is_simplex_market() {
            return OR_DEFAULT_REBAL_FEE_BPS;
        }
        if (self.or_flags() & OR_FLAG_ZERO_REBAL_FEE) != 0 {
            return 0;
        }
        let raw = ((self._reserved[35] >> 24) & 0xFFFF) as u16;
        if raw == 0 {
            OR_DEFAULT_REBAL_FEE_BPS
        } else if raw > 50 {
            50
        } else {
            raw
        }
    }

    pub const fn or_skew_slope_bps(&self) -> u16 {
        if self.is_simplex_market() {
            return OR_DEFAULT_SKEW_SLOPE_BPS;
        }
        let raw = ((self._reserved[35] >> 40) & 0xFFFF) as u16;
        if raw == 0 {
            OR_DEFAULT_SKEW_SLOPE_BPS
        } else if raw > OR_MAX_SKEW_PENALTY_BPS {
            OR_MAX_SKEW_PENALTY_BPS
        } else {
            raw
        }
    }

    #[inline(never)]
    pub fn init_or_pm_amm(&mut self, flags: u8, sigma_bps: u16, init_pool_z_q64: i128) {
        if self.is_simplex_market() || self.comparison_op == COMPARE_IN_RANGE {
            // Core Simplex only sets asymmetric-fee flag in `_reserved[35]` (never touching `_reserved[31..=34]`);
            // Permissionless Simplex reserves `_reserved[31..=35]` exclusively for cluster metadata!
            if !self.is_micro_slab() {
                self._reserved[35] = (flags & OR_FLAG_ASYM_FEE_ENABLED) as u64;
            }
            return;
        }
        self._reserved[31] = 0;
        self._reserved[32] = 0;
        self._reserved[33] = 0;
        self._reserved[34] = 0;
        let eff_sigma = if sigma_bps == 0 {
            0u16
        } else {
            sigma_bps.clamp(OR_MIN_SIGMA_BPS, OR_MAX_SIGMA_BPS)
        };
        self._reserved[35] = (flags as u64) | ((eff_sigma as u64) << 8);
        if (flags & OR_FLAG_ENABLED) != 0 {
            self.set_or_anchor_pool_z_q64(init_pool_z_q64);
        }
    }

    // ========================================================================
    // Invention #3B (Cashback Escrow): `_reserved[36]`
    // ========================================================================

    #[inline(always)]
    pub const fn cashback_pool_micro_usdc(&self) -> u64 {
        self._reserved[36]
    }

    #[inline(always)]
    pub fn add_cashback_pool_micro_usdc(&mut self, delta: u64) {
        self._reserved[36] = self._reserved[36].saturating_add(delta);
    }

    #[inline(always)]
    pub fn sub_cashback_pool_micro_usdc(&mut self, delta: u64) {
        self._reserved[36] = self._reserved[36].saturating_sub(delta);
    }

    // ========================================================================
    // Invention #4B (Rolling 5-Min Anomaly Cooldown): `_reserved[37]`
    // ========================================================================

    pub const fn encode_anomaly_px_fp32(px_micro: u64) -> u32 {
        if px_micro <= 0x03FF_FFFF {
            px_micro as u32
        } else {
            let bits = 64 - px_micro.leading_zeros();
            let shift = bits - 26;
            let mant = ((px_micro >> shift) & 0x03FF_FFFF) as u32;
            ((shift & 0x3F) << 26) | mant
        }
    }

    #[inline(always)]
    pub const fn decode_anomaly_px_fp32(raw: u32) -> u64 {
        let mant = (raw & 0x03FF_FFFF) as u64;
        let shift = (raw >> 26) & 0x3F;
        mant << shift
    }

    #[inline(never)]
    pub const fn anomaly_cooldown_remaining_s(&self, now_ts_s: i64) -> u16 {
        let stored_rem = (self._reserved[37] >> 48) as u16;
        if stored_rem == 0 {
            return 0;
        }
        let last_ts_s = (self.last_lazer_ts_us / 1_000_000) as i64;
        let elapsed = now_ts_s.saturating_sub(last_ts_s);
        let dec = if elapsed <= 0 {
            0u16
        } else if elapsed >= 65_535 {
            65_535u16
        } else {
            elapsed as u16
        };
        stored_rem.saturating_sub(dec)
    }

    #[inline(never)]
    pub fn observe_anomaly_price(
        &mut self,
        now_ts_s: i64,
        prev_lazer_ts_s: i64,
        price_micro: u64,
        prev_ema_micro: u64,
        threshold_bps: u16,
    ) {
        if price_micro == 0 {
            return;
        }
        let raw = self._reserved[37];
        if raw == 0 {
            let enc = Self::encode_anomaly_px_fp32(price_micro) as u64;
            self._reserved[37] = enc;
            return;
        }
        let anchor_raw = (raw & 0xFFFF_FFFF) as u32;
        let anchor_px = Self::decode_anomaly_px_fp32(anchor_raw);
        let anchor_age_s = ((raw >> 32) & 0xFFFF) as u16;
        let prev_rem = (raw >> 48) as u16;
        let dt_lazer_s = now_ts_s.saturating_sub(prev_lazer_ts_s).max(0);
        let thr = threshold_bps as u128;

        let anchor_trip = anchor_px > 0
            && (price_micro.abs_diff(anchor_px) as u128).saturating_mul(10_000)
                > (anchor_px as u128).saturating_mul(thr);
        let ema_trip = prev_ema_micro > 0
            && (price_micro.abs_diff(prev_ema_micro) as u128).saturating_mul(10_000)
                > (prev_ema_micro as u128).saturating_mul(thr);

        if anchor_trip || ema_trip {
            let enc = Self::encode_anomaly_px_fp32(price_micro) as u64;
            self._reserved[37] = enc | ((ANOMALY_COOLDOWN_SEC as u64) << 48);
        } else {
            let next_rem = prev_rem.saturating_sub(dt_lazer_s.min(65_535) as u16);
            let next_age = (anchor_age_s as i64).saturating_add(dt_lazer_s);
            if next_age >= (ANOMALY_ANCHOR_WINDOW_SEC as i64) {
                let enc = Self::encode_anomaly_px_fp32(price_micro) as u64;
                self._reserved[37] = enc | ((next_rem as u64) << 48);
            } else {
                self._reserved[37] = (anchor_raw as u64)
                    | (((next_age as u16) as u64) << 32)
                    | ((next_rem as u64) << 48);
            }
        }
    }

    // ========================================================================
    // Invention #5 (Composable Rational Market Equations): `_reserved[38]`
    // ========================================================================

    #[inline(never)]
    pub fn set_equation_config(
        &mut self,
        feed_b_id: u32,
        eq_op: u8,
        linked_event_mkt_id: u16,
        scale_exp: i8,
    ) {
        self._reserved[38] = (feed_b_id as u64)
            | ((eq_op as u64) << 32)
            | ((linked_event_mkt_id as u64) << 40)
            | (((scale_exp as u8) as u64) << 56);
    }

    #[inline(always)]
    pub const fn equation_feed_b_id(&self) -> u32 {
        (self._reserved[38] & 0xFFFF_FFFF) as u32
    }

    #[inline(always)]
    pub const fn equation_op(&self) -> u8 {
        ((self._reserved[38] >> 32) & 0xFF) as u8
    }

    #[inline(always)]
    pub const fn equation_linked_event_mkt_id(&self) -> u16 {
        ((self._reserved[38] >> 40) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn equation_spread_bias_usd(&self) -> u16 {
        self.equation_linked_event_mkt_id()
    }

    #[inline(always)]
    pub const fn equation_scale_exp(&self) -> i8 {
        ((self._reserved[38] >> 56) & 0xFF) as u8 as i8
    }

    #[inline(always)]
    pub const fn is_equation_market(&self) -> bool {
        self.instrument_kind == INSTRUMENT_LINEAR_PERP && self.equation_op() != EQ_OP_NONE
    }

    #[inline(always)]
    pub const fn is_prob_weighted_equation(&self) -> bool {
        self.instrument_kind == INSTRUMENT_LINEAR_PERP && self.equation_op() == EQ_OP_PROB_WEIGHTED
    }

    // ========================================================================
    // Gate 5 Invention #6B (`EQ_OP_FUNDING_RATE_EMA = 5`) helpers
    // ========================================================================

    #[inline(always)]
    pub const fn is_funding_rate_ema_equation(&self) -> bool {
        self.instrument_kind == INSTRUMENT_LINEAR_PERP
            && self.equation_op() == EQ_OP_FUNDING_RATE_EMA
    }

    #[inline(always)]
    pub const fn funding_par_micro_usdc(&self) -> u64 {
        match funding_par_micro(self.equation_feed_b_id()) {
            Some(v) => v,
            None => 100_000_000,
        }
    }

    #[inline(always)]
    pub const fn funding_unit_100pct_micro_usdc(&self) -> u64 {
        match funding_unit_100pct_micro(self.equation_scale_exp()) {
            Some(v) => v,
            None => 100_000_000,
        }
    }

    #[inline(always)]
    pub const fn funding_source_market_id(&self) -> u16 {
        self.equation_linked_event_mkt_id()
    }

    /// For `EQ_OP_FUNDING_RATE_EMA = 5` ONLY, `index_price_q64` encodes the source market's
    /// gated depth `d_gate = min(d_eff, d_raw_last)` in micro-USDC (`<< 64`), never an APR/USD price.
    pub const fn funding_source_d_gate_micro(&self) -> u64 {
        let raw = self.index_price_q64.to_i128() >> 64;
        if raw <= 0 {
            0
        } else if raw > (u64::MAX as i128) {
            u64::MAX
        } else {
            raw as u64
        }
    }

    // ========================================================================
    // Gate 5 Invention #7 (Isolated Micro-Slabs): `_pad_dcr` mirror
    // ========================================================================

    #[inline(always)]
    pub const fn micro_slab_mode(&self) -> u16 {
        self._pad_dcr
    }

    #[inline(always)]
    pub const fn is_micro_slab(&self) -> bool {
        (self._pad_dcr & ((MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED) as u16)) != 0
    }

    #[inline(always)]
    pub const fn is_micro_slab_pre_grad(&self) -> bool {
        (self._pad_dcr & (MICRO_FLAG_ISOLATED as u16)) != 0
            && (self._pad_dcr & (MICRO_FLAG_GRADUATED as u16)) == 0
    }

    #[inline(always)]
    pub const fn is_micro_slab_graduated(&self) -> bool {
        (self._pad_dcr & (MICRO_FLAG_GRADUATED as u16)) != 0
    }

    #[inline(always)]
    pub const fn is_micro_slab_wind_down(&self) -> bool {
        (self._pad_dcr & (MICRO_FLAG_WIND_DOWN as u16)) != 0
    }

    /// `true` iff this is a permissionless isolated outcome market (Types 2, 3, 6) which
    /// runs under strict cash-only USDC isolation and permanently never graduates.
    #[inline(always)]
    pub const fn is_micro_outcome_pre_grad(&self) -> bool {
        self.is_micro_slab_pre_grad() && self.instrument_kind == INSTRUMENT_BINARY_OUTCOME
    }

    /// `true` iff this is a permissionless Pyth Binary/Simplex market whose first real
    /// `0x02 SyncPythLazer` print has NOT landed yet (`RT-P0-8 FIRST_ORACLE_SYNCED` gate).
    #[inline(always)]
    pub const fn is_micro_pyth_unsynced(&self) -> bool {
        self.is_micro_slab()
            && self.instrument_kind == INSTRUMENT_BINARY_OUTCOME
            && self.resolution_kind == RESOLUTION_PARAMETRIC_PYTH
            && self.last_lazer_ts_us == 0
    }

    /// Exact signed net vault micro-USDC including associated `SlabHeader` micro-slab custody
    /// (`bond + creator_fees - U`, Gate 5 SPL Conservation Identity).
    pub const fn net_vault_usdc_micro_with_slab(&self, slab: &SlabHeader) -> i64 {
        self.net_vault_usdc_micro()
            .saturating_add(slab.micro_slab_net_vault_micro())
    }

    // ========================================================================
    // Invention #2 (`0x45 Simplex-pm-AMM`): `_reserved[39..=40]`
    // ========================================================================

    #[inline(never)]
    pub fn init_simplex_config(
        &mut self,
        group_id: u16,
        n_outcomes: u8,
        outcome_idx: u8,
        anchor_market_id: u16,
    ) {
        self._reserved[39] = (group_id as u64)
            | (((n_outcomes & 0x0F) as u64) << 16)
            | (((outcome_idx & 0x0F) as u64) << 20)
            | ((anchor_market_id as u64) << 24)
            | ((SIMPLEX_FLAG_ACTIVE as u64) << 40)
            | ((SIMPLEX_WINNER_NONE as u64) << 56);
        self._reserved[40] = 0;
    }

    #[inline(always)]
    pub const fn simplex_group_id(&self) -> u16 {
        (self._reserved[39] & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn simplex_n_outcomes(&self) -> u8 {
        ((self._reserved[39] >> 16) & 0x0F) as u8
    }

    #[inline(always)]
    pub const fn simplex_outcome_idx(&self) -> u8 {
        ((self._reserved[39] >> 20) & 0x0F) as u8
    }

    #[inline(always)]
    pub const fn simplex_anchor_market_id(&self) -> u16 {
        ((self._reserved[39] >> 24) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn simplex_flags(&self) -> u8 {
        ((self._reserved[39] >> 40) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_simplex_flags(&mut self, flags: u8) {
        self._reserved[39] = (self._reserved[39] & !(0xFFu64 << 40)) | ((flags as u64) << 40);
    }

    #[inline(always)]
    pub const fn simplex_resolved_no_mask(&self) -> u8 {
        ((self._reserved[39] >> 48) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_simplex_resolved_no_mask(&mut self, mask: u8) {
        self._reserved[39] = (self._reserved[39] & !(0xFFu64 << 48)) | ((mask as u64) << 48);
    }

    #[inline(always)]
    pub const fn simplex_winner_idx(&self) -> u8 {
        ((self._reserved[39] >> 56) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_simplex_winner_idx(&mut self, winner_idx: u8) {
        self._reserved[39] = (self._reserved[39] & !(0xFFu64 << 56)) | ((winner_idx as u64) << 56);
    }

    #[inline(always)]
    pub const fn simplex_net_complete_sets_lots(&self) -> i64 {
        self._reserved[40] as i64
    }

    #[inline(always)]
    pub fn set_simplex_net_complete_sets_lots(&mut self, q_net: i64) {
        self._reserved[40] = q_net as u64;
    }

    #[inline(always)]
    pub const fn is_simplex_market(&self) -> bool {
        self.instrument_kind == INSTRUMENT_BINARY_OUTCOME && self.simplex_group_id() != 0
    }

    // ========================================================================
    // V6.2 Permissionless Simplex Pyth Range metadata (`_reserved[31..=35]`,
    // mutually exclusive with `OR-pm-AMM` via `is_simplex_market()` guards)
    // ========================================================================

    /// Anchor (`outcome_idx == 0`): bitmask of initialized legs `0..N-1` (`_reserved[31]` bits `0..8`).
    /// Core Devnet `#5/#6/#7` store `0` here.
    #[inline(always)]
    pub const fn simplex_init_mask(&self) -> u8 {
        if !self.is_simplex_market() {
            return 0;
        }
        (self._reserved[31] & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_simplex_init_mask(&mut self, mask: u8) {
        if !self.is_simplex_market() {
            return;
        }
        self._reserved[31] = (self._reserved[31] & !0xFFu64) | (mask as u64);
    }

    /// Range leg (`comparison_op == COMPARE_IN_RANGE`): exclusive upper strike `K_hi` in micro-USDC (`_reserved[32]`).
    #[inline(always)]
    pub const fn upper_strike_micro_usdc(&self) -> u64 {
        if !self.is_simplex_market() && self.comparison_op != COMPARE_IN_RANGE {
            return 0;
        }
        self._reserved[32]
    }

    #[inline(always)]
    pub fn set_upper_strike_micro_usdc(&mut self, k_hi: u64) {
        if !self.is_simplex_market() && self.comparison_op != COMPARE_IN_RANGE {
            return;
        }
        self._reserved[32] = k_hi;
    }

    /// Alias for standalone `CompactBinarySlab` `COMPARE_IN_RANGE` upper strike configuration (`[P1-12]`).
    #[inline(always)]
    pub fn set_range_upper_strike_micro(&mut self, k_hi: u64) {
        self.set_upper_strike_micro_usdc(k_hi);
    }

    /// Anchor (`outcome_idx == 0`): previous bucket's upper boundary `K_i` during sequential `0x01` init (`_reserved[33]`).
    #[inline(always)]
    pub const fn simplex_last_boundary_micro(&self) -> u64 {
        if !self.is_simplex_market() {
            return 0;
        }
        self._reserved[33]
    }

    #[inline(always)]
    pub fn set_simplex_last_boundary_micro(&mut self, k_micro: u64) {
        if !self.is_simplex_market() {
            return;
        }
        self._reserved[33] = k_micro;
    }

    /// Anchor (`outcome_idx == 0`): canonical atomic expiry Pyth spot `S*` locked on first `0x03` leg (`_reserved[34]`).
    #[inline(always)]
    pub const fn simplex_settled_spot_micro(&self) -> u64 {
        if !self.is_simplex_market() {
            return 0;
        }
        self._reserved[34]
    }

    #[inline(always)]
    pub fn set_simplex_settled_spot_micro(&mut self, spot_micro: u64) {
        if !self.is_simplex_market() {
            return;
        }
        self._reserved[34] = spot_micro;
    }

    /// Anchor (`outcome_idx == 0`): creator `margin_key_prefix()` verified across child legs `1..N-1` (`_reserved[35]`).
    #[inline(always)]
    pub const fn simplex_creator_prefix(&self) -> u64 {
        if !self.is_simplex_market() {
            return 0;
        }
        self._reserved[35]
    }

    #[inline(always)]
    pub fn set_simplex_creator_prefix(&mut self, pfx: u64) {
        if !self.is_simplex_market() {
            return;
        }
        self._reserved[35] = pfx;
    }

    /// Exact signed micro-USDC balance accounted inside the market vault (net of `JuniorTailVault`
    /// principal backing active Tranched Collars, already-redeemed resolution payouts, lazy
    /// zero-sum Perp funding settlement offsets, voided contingent perp quote-entry offsets,
    /// `25%` cashback escrow `_reserved[36]`, and Simplex Anchor `Q_net * 1e6` `_reserved[40]`).
    #[inline(never)]
    pub const fn net_vault_usdc_micro(&self) -> i64 {
        let minted_usdc = (self.vault_minted_pairs_lots as i128) * 1_000_000;
        let simplex_complete_usdc = (self.simplex_net_complete_sets_lots() as i128) * 1_000_000;
        let credits = minted_usdc
            + simplex_complete_usdc
            + (self.resting_bid_collateral_micro as i128)
            + (self.amm_bled_usdc_micro as i128)
            + (self._reserved[16] as i128)
            + (self._reserved[17] as i128)
            + (self._reserved[36] as i128)
            + (self.proposer_bond_micro_usdc as i128)
            + (self.challenger_bond_micro_usdc as i128)
            + (self.net_funding_escrow_micro() as i128)
            + (self.contingent_void_quote_micro() as i128);
        let debits = (self._reserved[19] as i128) + (self._reserved[18] as i128);
        (credits - debits) as i64
    }

    /// Non-negative total micro-USDC held inside the market vault.
    pub const fn total_vault_usdc_micro(&self) -> u64 {
        let net = self.net_vault_usdc_micro();
        if net > 0 {
            net as u64
        } else {
            0
        }
    }
}

// ============================================================================
// 2.3 `OrderbookSlab` (131,072 Bytes = 128 KB Exact)
// ============================================================================

/// 240-byte `SlabHeader` (`0x00000..0x000F0`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct SlabHeader {
    pub discriminator: u64,
    pub market_key: [u8; 32],
    pub order_seq_no: u64,
    pub base_global_tick: i64,
    pub total_bid_lots: u64,
    pub total_ask_lots: u64,
    pub market_id: u16,
    pub ring_word_offset: u16,
    pub free_list_head: u16,
    pub active_order_count: u16,
    pub best_bid_hint_tick: u16,
    pub best_ask_hint_tick: u16,
    pub oracle_peg_head_bid: u16,
    pub oracle_peg_head_ask: u16,
    pub bump: u8,
    pub instrument_kind: u8,
    pub bump_alloc_watermark: u16,
    pub tick_size_micro_usdc: u32,
    pub _reserved: [u64; 18],
}

const _: () = {
    assert!(core::mem::size_of::<SlabHeader>() == 240);
    assert!(core::mem::align_of::<SlabHeader>() == 8);
};

impl SlabHeader {
    /// Live oracle mark tick anchored in `_reserved[0]` on every `0x02` update (`O(1)` `0-CU`
    /// repricing for HumidiFi-style intrusive `OraclePegged` orders, `Kill-Shot #3`).
    #[inline(always)]
    pub const fn last_oracle_mark_tick(&self) -> i64 {
        self._reserved[0] as i64
    }

    #[inline(always)]
    pub fn set_last_oracle_mark_tick(&mut self, mark_tick: i64) {
        self._reserved[0] = mark_tick as u64;
    }

    #[inline(always)]
    pub const fn oracle_peg_count(&self) -> u16 {
        (self._reserved[1] & 0xFFFF) as u16
    }

    #[inline(always)]
    pub fn set_oracle_peg_count(&mut self, count: u16) {
        self._reserved[1] = count as u64;
    }

    /// Running O(1) sum of resting `OraclePegged` bid lots in `_reserved[2]` (`[G3-P1-4]`).
    #[inline(always)]
    pub const fn oracle_peg_bid_lots(&self) -> u64 {
        self._reserved[2]
    }

    #[inline(always)]
    pub fn set_oracle_peg_bid_lots(&mut self, lots: u64) {
        self._reserved[2] = lots;
    }

    /// Running O(1) sum of resting `OraclePegged` ask lots in `_reserved[3]` (`[G3-P1-4]`).
    #[inline(always)]
    pub const fn oracle_peg_ask_lots(&self) -> u64 {
        self._reserved[3]
    }

    #[inline(always)]
    pub fn set_oracle_peg_ask_lots(&mut self, lots: u64) {
        self._reserved[3] = lots;
    }

    pub fn add_oracle_peg_lots(&mut self, is_bid: bool, delta: u64) {
        if is_bid {
            self._reserved[2] = self._reserved[2].saturating_add(delta);
        } else {
            self._reserved[3] = self._reserved[3].saturating_add(delta);
        }
    }

    pub fn sub_oracle_peg_lots(&mut self, is_bid: bool, delta: u64) {
        if is_bid {
            self._reserved[2] = self._reserved[2].saturating_sub(delta);
        } else {
            self._reserved[3] = self._reserved[3].saturating_sub(delta);
        }
    }

    /// Monotonic single-use TEE VRF batch nonce in `_reserved[4]` (`[P0-RPI-1]`).
    #[inline(always)]
    pub const fn vrf_batch_seq(&self) -> u64 {
        self._reserved[4]
    }

    #[inline(always)]
    pub fn inc_vrf_batch_seq(&mut self) {
        self._reserved[4] = self._reserved[4].wrapping_add(1);
    }

    // ========================================================================
    // Gate 5 Invention #7 (Isolated Micro-Slabs): `_reserved[5..=11]`
    // ========================================================================

    #[inline(always)]
    pub const fn micro_creator_margin_prefix(&self) -> u64 {
        self._reserved[5]
    }

    #[inline(always)]
    pub fn set_micro_creator_margin_prefix(&mut self, prefix: u64) {
        self._reserved[5] = prefix;
    }

    #[inline(always)]
    pub const fn micro_bond_micro_usdc(&self) -> u64 {
        self._reserved[6]
    }

    #[inline(always)]
    pub fn set_micro_bond_micro_usdc(&mut self, bond: u64) {
        self._reserved[6] = bond;
    }

    #[inline(always)]
    pub const fn micro_creator_fee_accrued_micro(&self) -> u64 {
        self._reserved[7]
    }

    #[inline(always)]
    pub fn set_micro_creator_fee_accrued_micro(&mut self, fees: u64) {
        self._reserved[7] = fees;
    }

    #[inline(always)]
    pub const fn micro_cum_real_fees_micro(&self) -> u64 {
        self._reserved[8]
    }

    #[inline(always)]
    pub fn set_micro_cum_real_fees_micro(&mut self, fees: u64) {
        self._reserved[8] = fees;
    }

    /// `P`: collected isolated losses + slashed bond/creator fees - escrow paid out.
    /// Counter ONLY — NOT part of the SPL conservation sum (`#93`, `#104`).
    #[inline(always)]
    pub const fn micro_iso_pool_micro(&self) -> u64 {
        self._reserved[9]
    }

    #[inline(always)]
    pub fn set_micro_iso_pool_micro(&mut self, pool: u64) {
        self._reserved[9] = pool;
    }

    /// Last checkpoint timestamp (`u32`, holds `graduated_ts` post-grad or `wind_down_ts` in wind-down).
    #[inline(always)]
    pub const fn micro_grad_last_ckpt_ts_s(&self) -> u32 {
        (self._reserved[10] & 0xFFFF_FFFF) as u32
    }

    #[inline(always)]
    pub fn set_micro_grad_last_ckpt_ts_s(&mut self, ts_s: u32) {
        self._reserved[10] = (self._reserved[10] & !0xFFFF_FFFFu64) | (ts_s as u64);
    }

    /// Minimum observed `min(d_eff, raw_depth)` in $1k units since last checkpoint (`u16::MAX` = unseeded).
    #[inline(always)]
    pub const fn micro_grad_min_depth_kusd(&self) -> u16 {
        ((self._reserved[10] >> 32) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub fn set_micro_grad_min_depth_kusd(&mut self, kusd: u16) {
        self._reserved[10] = (self._reserved[10] & !(0xFFFFu64 << 32)) | ((kusd as u64) << 32);
    }

    /// Pre-graduation fees credited toward `micro_cum_real_fees_micro` since `micro_grad_last_ckpt_ts_s`,
    /// ceiling-quantized in `$0.01` (`10_000` micro-USDC) units (`_reserved[10]` bits `48..64`),
    /// enforcing the `5%/hr` (`$125/hr`) graduation fee-credit velocity cap across multiple trades (`[S2A-P0-1]`).
    #[inline(always)]
    pub const fn micro_grad_ckpt_fee_cents(&self) -> u16 {
        ((self._reserved[10] >> 48) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub fn set_micro_grad_ckpt_fee_cents(&mut self, cents: u16) {
        self._reserved[10] = (self._reserved[10] & !(0xFFFFu64 << 48)) | ((cents as u64) << 48);
    }

    /// `U`: unbacked isolated shortfall (`u48` in `_reserved[11]` bits `0..48`, max `$281M`).
    #[inline(always)]
    pub const fn micro_iso_unbacked_micro(&self) -> u64 {
        self._reserved[11] & MICRO_UNBACKED_U48_MASK
    }

    #[inline(always)]
    pub fn set_micro_iso_unbacked_micro(&mut self, u: u64) {
        let clamped = u & MICRO_UNBACKED_U48_MASK;
        self._reserved[11] = (self._reserved[11] & !MICRO_UNBACKED_U48_MASK) | clamped;
    }

    /// Consecutive healthy hourly graduation checkpoints (`u8` in `_reserved[11]` bits `48..56`).
    #[inline(always)]
    pub const fn micro_grad_ckpt_count(&self) -> u8 {
        ((self._reserved[11] >> 48) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_micro_grad_ckpt_count(&mut self, count: u8) {
        self._reserved[11] = (self._reserved[11] & !(0xFFu64 << 48)) | ((count as u64) << 48);
    }

    /// Micro-slab isolation flags (`u8` in `_reserved[11]` bits `56..64`).
    #[inline(always)]
    pub const fn micro_isolation_flags(&self) -> u8 {
        ((self._reserved[11] >> 56) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_micro_isolation_flags(&mut self, flags: u8) {
        self._reserved[11] = (self._reserved[11] & !(0xFFu64 << 56)) | ((flags as u64) << 56);
    }

    /// Exact micro-slab custody contribution to the Gate 5 SPL conservation identity:
    /// `bond ([6]) + creator_fees ([7]) - U ([11] bits 0..48)`.
    pub const fn micro_slab_net_vault_micro(&self) -> i64 {
        let bond = self._reserved[6] as i128;
        let fees = self._reserved[7] as i128;
        let u = self.micro_iso_unbacked_micro() as i128;
        (bond + fees - u) as i64
    }

    // ========================================================================
    // Gate 5 Invention #6B (`EQ_OP_FUNDING_RATE_EMA = 5`): `_reserved[12..=14]`
    // ========================================================================

    /// Funding-perp slab: annualized EMA in `Q64.64` (`_reserved[12..=13]`).
    #[inline(always)]
    pub const fn funding_rate_ema_q64(&self) -> i128 {
        AlignedI128 {
            lo: self._reserved[12],
            hi: self._reserved[13] as i64,
        }
        .to_i128()
    }

    #[inline(always)]
    pub fn set_funding_rate_ema_q64(&mut self, ema_q64: i128) {
        let a = AlignedI128::from_i128(ema_q64);
        self._reserved[12] = a.lo;
        self._reserved[13] = a.hi as u64;
    }

    /// Funding-perp slab: last EMA update unix timestamp (`u48` in `_reserved[14]` bits `0..48`).
    #[inline(always)]
    pub const fn funding_ema_last_ts_s(&self) -> i64 {
        (self._reserved[14] & 0x0000_FFFF_FFFF_FFFF) as i64
    }

    /// Funding-perp slab: initialized flag (`bit 48` of `_reserved[14]`).
    #[inline(always)]
    pub const fn funding_ema_initialized(&self) -> bool {
        ((self._reserved[14] >> 48) & 1) != 0
    }

    /// Funding-perp slab: update count (`u15` in `_reserved[14]` bits `49..64`, saturates `32_767`).
    #[inline(always)]
    pub const fn funding_ema_update_count(&self) -> u16 {
        ((self._reserved[14] >> 49) & 0x7FFF) as u16
    }

    #[inline(never)]
    pub fn set_funding_ema_meta(&mut self, ts_s: i64, initialized: bool, count: u16) {
        let ts_u48 = (ts_s.max(0) as u64) & 0x0000_FFFF_FFFF_FFFF;
        let init_bit = if initialized { 1u64 << 48 } else { 0u64 };
        let cnt_u15 = ((count.min(0x7FFF)) as u64) << 49;
        self._reserved[14] = ts_u48 | init_bit | cnt_u15;
    }

    /// Source perp slab ONLY (a market is never both source and funding perp):
    /// claimed child funding-perp `market_id` (`u16` in `_reserved[12]` bits `0..16`).
    #[inline(always)]
    pub const fn funding_child_market_id(&self) -> u16 {
        (self._reserved[12] & 0xFFFF) as u16
    }

    /// Source perp slab ONLY: `true` iff a funding-rate perp child has already claimed this source (`bit 16`).
    #[inline(always)]
    pub const fn has_funding_child(&self) -> bool {
        ((self._reserved[12] >> 16) & 1) != 0
    }

    #[inline(always)]
    pub fn claim_funding_child(&mut self, child_market_id: u16) {
        self._reserved[12] = (child_market_id as u64) | (1u64 << 16);
    }

    /// Source perp slab ONLY (`RT-P0-7`): release claimed funding child slot when child winds down.
    pub fn release_funding_child(&mut self, child_market_id: u16) -> bool {
        if self.has_funding_child() && self.funding_child_market_id() == child_market_id {
            self._reserved[12] = 0;
            true
        } else {
            false
        }
    }

    /// Immutable creation timestamp (`i64`) stored in `_reserved[15]` for permissionless markets
    /// (`0` on legacy `#32769`, so 24h voluntary Funding Swap lock stays 100% backward compatible).
    #[inline(always)]
    pub const fn micro_created_ts_s(&self) -> i64 {
        self._reserved[15] as i64
    }

    #[inline(always)]
    pub fn set_micro_created_ts_s(&mut self, ts_s: i64) {
        self._reserved[15] = ts_s as u64;
    }
}

/// Atomic single-point writer keeping `SlabHeader._reserved[11]` isolation flags and
/// `MarketState._pad_dcr` (`ISOLATED | GRADUATED | BOND_SLASHED | WIND_DOWN | BOND_RECLAIMED | EMERGENCY_VOIDED`)
/// strictly synchronized (`#96`, `#104`, `[S2A-P0-2]`).
#[inline(always)]
pub fn set_micro_mode(market: &mut MarketState, slab: &mut SlabHeader, flags: u8) {
    slab.set_micro_isolation_flags(flags);
    market._pad_dcr = (flags as u16) & MICRO_MODE_MIRROR_MASK;
}

/// 1,288-byte Hierarchical Tick Bitmap (`24 B` L1 + `8 B` pad + `1,256 B` L2)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct HierarchicalTickBitmap {
    pub l1_summary: [u64; SLAB_L1_WORDS],
    pub _pad: u64,
    pub l2_words: [u64; SLAB_L2_WORDS],
}

const _: () = {
    assert!(core::mem::size_of::<HierarchicalTickBitmap>() == 1288);
    assert!(core::mem::align_of::<HierarchicalTickBitmap>() == 8);
};

/// 8-byte `TickLevel` entry (`10,000 * 8 B = 80,000 bytes`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct TickLevel {
    pub head_slot: u16,
    pub tail_slot: u16,
    pub order_count: u16,
    pub word_epoch: u16,
}

const _: () = {
    assert!(core::mem::size_of::<TickLevel>() == 8);
    assert!(core::mem::align_of::<TickLevel>() == 8);
};

/// 32-byte Intrusive `OrderSlot` (`1,508 * 32 B = 48,256 bytes`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct OrderSlot {
    pub qty_lots: u64,
    pub client_order_id: u64,
    pub owner_margin_prefix: u64,
    pub price_bps: u16,
    pub prev_slot: u16,
    pub next_slot: u16,
    pub flags: u8,
    pub peg_or_ttl_slots: i8,
}

const _: () = {
    assert!(core::mem::size_of::<OrderSlot>() == 32);
    assert!(core::mem::align_of::<OrderSlot>() == 8);
};

/// 131,072-byte (`128 KB` exact) Unified Single-Slab Orderbook
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct OrderbookSlab {
    pub header: SlabHeader,
    pub bid_bitmap: HierarchicalTickBitmap,
    pub ask_bitmap: HierarchicalTickBitmap,
    pub ticks: [TickLevel; SLAB_MAX_TICKS],
    pub orders: [OrderSlot; SLAB_MAX_ORDERS],
}

const _: () = {
    assert!(core::mem::size_of::<OrderbookSlab>() == ORDERBOOK_SLAB_SIZE);
    assert!(core::mem::align_of::<OrderbookSlab>() == 8);
};

impl MeridianAccountPod for OrderbookSlab {
    const DISCRIMINATOR: u64 = DISC_ORDERBOOK_SLAB;
    const EXACT_SIZE: usize = ORDERBOOK_SLAB_SIZE;
}

// ============================================================================
// 2.4 `MarginAccount` (1,280 Bytes Exact)
// ============================================================================

/// 96-byte Perpetual Position Slot (`4 * 96 B = 384 bytes`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct PerpPositionSlot {
    pub base_lots: i64,
    pub quote_entry_micro_usdc: i64,
    pub last_cum_funding_q64: AlignedI128,
    pub entry_mark_q64: AlignedI128,
    pub locked_bid_lots: u64,
    pub locked_ask_lots: u64,
    pub realized_pnl_micro: i64,
    pub cached_mark_price_q64: AlignedI128,
    pub market_id: u16,
    pub risk_group_id: u8,
    pub is_active: u8,
    pub oi_mult_init_bps: u16,
    pub oi_mult_maint_bps: u16,
}

const _: () = {
    assert!(core::mem::size_of::<PerpPositionSlot>() == 96);
    assert!(core::mem::align_of::<PerpPositionSlot>() == 8);
};

/// 96-byte Binary Outcome / Tranched Collar Position Slot (`8 * 96 B = 768 bytes`)
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct OutcomePositionSlot {
    pub yes_lots: i64,
    pub no_lots: i64,
    pub parametric_strike_q64: AlignedI128,
    pub last_cum_tail_funding_q64: AlignedI128,
    pub tranche_trader_collateral_micro: u64,
    pub tranche_tail_debt_micro: u64,
    pub expiry_ts_s: i64,
    pub locked_order_lots: u64,
    pub market_id: u16,
    pub collar_floor_bps: u16,
    pub collar_liq_buffer_bps: u16,
    pub cached_mark_prob_bps: u16,
    pub cached_score_z_bps: i16,
    pub cached_phi_z_bps: u16,
    pub risk_group_id: u8,
    pub leverage_mode: u8,
    pub comparison_op: u8,
    pub is_active: u8,
}

const _: () = {
    assert!(core::mem::size_of::<OutcomePositionSlot>() == 96);
    assert!(core::mem::align_of::<OutcomePositionSlot>() == 8);
};

/// 1,280-byte Unified Portfolio Cross-Margin Account
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct MarginAccount {
    pub discriminator: u64,
    pub owner: [u8; 32],
    pub delegate: [u8; 32],
    pub usdc_balance_micro: i64,
    pub sol_lamports: u64,
    pub jitosol_lamports: u64,
    pub locked_order_usdc_micro: u64,
    pub last_health_slot: u64,
    pub subaccount_id: u16,
    pub active_perp_mask: u8,
    pub active_outcome_mask: u8,
    pub account_flags: u8,
    pub bump: u8,
    pub open_order_count: u16,
    pub _pad_header: u64,
    pub perp_positions: [PerpPositionSlot; MAX_PERP_SLOTS],
    pub outcome_positions: [OutcomePositionSlot; MAX_OUTCOME_SLOTS],
}

const _: () = {
    assert!(core::mem::size_of::<MarginAccount>() == MARGIN_ACCOUNT_SIZE);
    assert!(core::mem::align_of::<MarginAccount>() == 8);
};

impl MeridianAccountPod for MarginAccount {
    const DISCRIMINATOR: u64 = DISC_MARGIN_ACCOUNT;
    const EXACT_SIZE: usize = MARGIN_ACCOUNT_SIZE;
}

impl MarginAccount {
    /// Store the 8-byte Little-Endian prefix of this `MarginAccount`'s on-chain address
    /// inside `_pad_header` (or derive from `owner` if `_pad_header == 0`) for fast matching.
    #[inline(never)]
    pub fn margin_key_prefix(&self) -> u64 {
        if self._pad_header != 0 {
            self._pad_header
        } else {
            u64::from_le_bytes([
                self.owner[0],
                self.owner[1],
                self.owner[2],
                self.owner[3],
                self.owner[4],
                self.owner[5],
                self.owner[6],
                self.owner[7],
            ])
        }
    }

    #[inline(always)]
    pub fn set_margin_key_prefix(&mut self, prefix: u64) {
        self._pad_header = prefix;
    }

    /// Anti-vanity-prefix invariant (`03-svm-kernel-spec.md` Section 3.1.1):
    /// Returns `true` iff this `MarginAccount` has an active order or position in `market_id`.
    #[inline(never)]
    pub fn has_active_order_in_market(&self, market_id: u16) -> bool {
        if self.open_order_count == 0 {
            return false;
        }
        if self.locked_order_usdc_micro > 0 {
            return true;
        }
        for p in self.perp_positions.iter() {
            if p.is_active != 0
                && p.market_id == market_id
                && (p.locked_bid_lots > 0 || p.locked_ask_lots > 0)
            {
                return true;
            }
        }
        for o in self.outcome_positions.iter() {
            if o.is_active != 0 && o.market_id == market_id && o.locked_order_lots > 0 {
                return true;
            }
        }
        false
    }

    /// Returns `true` iff Perp slot `idx` (`0..MAX_PERP_SLOTS`) holds an unresolved
    /// Event-Contingent ("Multiverse") Perpetual position whose realized PnL is escrowed in
    /// `p.realized_pnl_micro` (stored in bits `0..4` of `MarginAccount::account_flags` to
    /// preserve the exact `96`-byte `PerpPositionSlot` and `1,280`-byte `MarginAccount` ABIs,
    /// `[G3.5-P1-5]`).
    #[inline(always)]
    pub const fn is_contingent_perp_slot(&self, idx: usize) -> bool {
        idx < MAX_PERP_SLOTS && (self.account_flags & (1u8 << idx)) != 0
    }

    #[inline(never)]
    pub fn set_contingent_perp_slot(&mut self, idx: usize, is_contingent: bool) {
        if idx < MAX_PERP_SLOTS {
            if is_contingent {
                self.account_flags |= 1u8 << idx;
            } else {
                self.account_flags &= !(1u8 << idx);
            }
        }
    }

    /// Returns `true` iff Perp slot `idx` (`0..MAX_PERP_SLOTS`) holds realized profit earned during
    /// an active Rolling 5-Min Anomaly Cooldown (`account_flags` bits `4..=7`, `Invention #4B`).
    #[inline(always)]
    pub const fn is_perp_slot_anomaly_profit(&self, idx: usize) -> bool {
        idx < MAX_PERP_SLOTS && (self.account_flags & (1u8 << (4 + idx))) != 0
    }

    pub fn set_perp_slot_anomaly_profit(&mut self, idx: usize, armed: bool) {
        if idx < MAX_PERP_SLOTS {
            let bit = 1u8 << (4 + idx);
            if armed {
                self.account_flags |= bit;
            } else {
                self.account_flags &= !bit;
            }
        }
    }

    /// Returns `true` iff this `MarginAccount` holds any leveraged perp position, active perp order
    /// notional, or anomaly-cooldown profit lock that relies on `usdc_balance_micro` for SPAN margin.
    #[inline(never)]
    pub fn has_leveraged_perp_exposure(&self) -> bool {
        if self.active_perp_mask != 0 || (self.account_flags & 0xF0) != 0 {
            return true;
        }
        for p in self.perp_positions.iter() {
            if p.is_active != 0
                || p.base_lots != 0
                || p.locked_bid_lots != 0
                || p.locked_ask_lots != 0
            {
                return true;
            }
        }
        false
    }

    /// Realized negative-USDC cash balance in micro-USDC:
    /// `max(0, -(usdc + locked_order_usdc + sum_{is_active && is_contingent_slot && realized_pnl < 0} realized_pnl))`.
    /// - Resting Binary bids move cash from `usdc_balance_micro` to `locked_order_usdc_micro` with
    ///   zero change to `usdc + locked` (`[G3-P0-4]`, `[G3-P1-5]`).
    /// - Escrowed pre-resolution Contingent Perp realized losses (`p.realized_pnl_micro < 0`,
    ///   including partial closes like `+100 -> +1`) are counted immediately against the `80%`
    ///   `protocol_usdc_float` cap so `0x44 ACTIVATED` can NEVER trigger an unbacked
    ///   `InsuranceVault` bank run (`[G3-P0-1]`, `[G3-P0-4]`, `[G3.5-P1-5]`).
    pub const fn realized_borrowed_usdc_micro(&self) -> u64 {
        self.realized_borrowed_usdc_micro_at(self.usdc_balance_micro, self.locked_order_usdc_micro)
    }

    /// Sum of negative escrowed realized PnL across active Event-Contingent Perp slots (`<= 0`).
    /// Matches the escrowed loss term inside `realized_borrowed_usdc_micro_at` (`[G3.6-P1-1]`).
    #[inline(never)]
    pub const fn contingent_escrowed_loss_micro(&self) -> i128 {
        let mut loss = 0i128;
        let mut i = 0usize;
        while i < MAX_PERP_SLOTS {
            let p = &self.perp_positions[i];
            if p.is_active != 0 && self.is_contingent_perp_slot(i) && p.realized_pnl_micro < 0 {
                loss += p.realized_pnl_micro as i128;
            }
            i = i.saturating_add(1);
        }
        loss
    }

    /// Effective USDC cash for conservative spot-collateral backing checks, incorporating
    /// negative escrowed Contingent Perp realized PnL (`[G3.6-P1-1]`).
    #[inline(never)]
    pub const fn effective_usdc_for_spot_backing(&self, usdc_micro: i64) -> i64 {
        let eff = (usdc_micro as i128) + self.contingent_escrowed_loss_micro();
        if eff < (i64::MIN as i128) {
            i64::MIN
        } else if eff > (i64::MAX as i128) {
            i64::MAX
        } else {
            eff as i64
        }
    }

    /// Projected `realized_borrowed_usdc_micro` at hypothetical `(usdc_micro, locked_micro)`.
    #[inline(never)]
    pub const fn realized_borrowed_usdc_micro_at(&self, usdc_micro: i64, locked_micro: u64) -> u64 {
        let net =
            (usdc_micro as i128) + (locked_micro as i128) + self.contingent_escrowed_loss_micro();
        if net < 0 {
            let abs = -net;
            if abs > (u64::MAX as i128) {
                u64::MAX
            } else {
                abs as u64
            }
        } else {
            0
        }
    }

    /// Realized negative-USDC debt rounded UP to `$0.01` (`10_000` micro-USDC) ceiling units for
    /// exact telescoping protocol-wide solvency accounting (`[G3-P0-4]`).
    pub const fn realized_borrowed_usdc_cents(&self) -> u32 {
        self.realized_borrowed_usdc_cents_at_usdc_and_locked(
            self.usdc_balance_micro,
            self.locked_order_usdc_micro,
        )
    }

    /// Projected `realized_borrowed_usdc_cents` if `usdc_balance_micro` were `usdc_micro`.
    pub const fn realized_borrowed_usdc_cents_at_usdc(&self, usdc_micro: i64) -> u32 {
        self.realized_borrowed_usdc_cents_at_usdc_and_locked(
            usdc_micro,
            self.locked_order_usdc_micro,
        )
    }

    /// Scale-aware realized negative-USDC debt rounded UP to `global.usdc_float_unit_micro()`.
    #[inline(never)]
    pub const fn realized_borrowed_usdc_units(&self, global: &GlobalConfig) -> u32 {
        let micro = self
            .realized_borrowed_usdc_micro_at(self.usdc_balance_micro, self.locked_order_usdc_micro);
        if micro == 0 {
            0
        } else {
            let units = micro.div_ceil(global.usdc_float_unit_micro());
            if units > (u32::MAX as u64) {
                u32::MAX
            } else {
                units as u32
            }
        }
    }

    /// Projected `realized_borrowed_usdc_cents` at hypothetical `(usdc_micro, locked_micro)`
    /// (used for Binary maker cash-bid borrow-cap pre-checks, `[G3.5-P1-4]`).
    #[inline(never)]
    pub const fn realized_borrowed_usdc_cents_at_usdc_and_locked(
        &self,
        usdc_micro: i64,
        locked_micro: u64,
    ) -> u32 {
        let micro = self.realized_borrowed_usdc_micro_at(usdc_micro, locked_micro);
        if micro == 0 {
            0
        } else {
            let cents = micro.div_ceil(USDC_CENT_MICRO);
            if cents > (u32::MAX as u64) {
                u32::MAX
            } else {
                cents as u32
            }
        }
    }

    /// Synchronize `is_active` flags and `active_perp_mask` / `active_outcome_mask` bitmasks
    /// strictly with non-zero position, escrowed contingent PnL (`[G3-P0-1]`, `[G3.5-P1-5]`), or
    /// resting-order slot activity (`[P0-1]`, `[P1-4]`).
    #[inline(never)]
    pub fn sync_active_masks(&mut self) {
        let mut p_mask = 0u8;
        let mut flags = self.account_flags;
        for (i, p) in self.perp_positions.iter_mut().enumerate() {
            let is_cont = (flags & (1u8 << i)) != 0;
            let active = p.base_lots != 0
                || p.quote_entry_micro_usdc != 0
                || (is_cont && p.realized_pnl_micro != 0)
                || p.locked_bid_lots != 0
                || p.locked_ask_lots != 0;
            if active {
                p.is_active = 1;
                p_mask |= 1u8 << i;
            } else {
                p.is_active = 0;
                flags &= !(1u8 << i);
            }
        }
        self.account_flags = flags;
        self.active_perp_mask = p_mask;

        let mut o_mask = 0u8;
        for (i, o) in self.outcome_positions.iter_mut().enumerate() {
            let active = o.yes_lots != 0
                || o.no_lots != 0
                || o.locked_order_lots != 0
                || o.tranche_tail_debt_micro != 0
                || o.tranche_trader_collateral_micro != 0;
            if active {
                o.is_active = 1;
                o_mask |= 1u8 << i;
            } else {
                o.is_active = 0;
            }
        }
        self.active_outcome_mask = o_mask;
    }

    #[inline(never)]
    pub fn find_or_alloc_perp_slot(
        &mut self,
        market_id: u16,
        risk_group_id: u8,
    ) -> MeridianResult<usize> {
        let flags = self.account_flags;
        // Pass 1 (`[P1-RPI-4]`): Match existing active slot OR inactive anomaly-profit slot for the
        // SAME `market_id` WITHOUT zeroing `realized_pnl_micro` or clearing bit `4 + i`!
        for (i, p) in self.perp_positions.iter_mut().enumerate() {
            let armed = (flags & (1u8 << (4 + i))) != 0;
            if (p.is_active != 0 || armed) && p.market_id == market_id {
                p.is_active = 1;
                self.active_perp_mask |= 1u8 << i;
                return Ok(i);
            }
        }
        // Pass 2: Allocate only a truly free slot (`is_active == 0 && !is_perp_slot_anomaly_profit`)
        for (i, p) in self.perp_positions.iter_mut().enumerate() {
            let armed = (flags & (1u8 << (4 + i))) != 0;
            if p.is_active == 0 && !armed {
                *p = PerpPositionSlot::zeroed();
                p.market_id = market_id;
                p.risk_group_id = risk_group_id;
                p.is_active = 1;
                p.oi_mult_init_bps = 10_000;
                p.oi_mult_maint_bps = 10_000;
                self.active_perp_mask |= 1u8 << i;
                self.account_flags &= !(1u8 << i);
                return Ok(i);
            }
        }
        Err(MeridianError::PositionSlotsFull)
    }

    /// State-predicate micro-slab binding (`H-P1-2`, `MarginAccount` bit 15 stays FREE):
    /// Returns `Some(market_id)` iff this account holds an active Perp slot on a pre-graduation
    /// isolated micro-slab. Fail-closed if an active slot has `market_id >= 0x8000` + contingent
    /// bit set and its `MarketState` was omitted from `markets`.
    #[inline(never)]
    pub fn bound_pre_grad_micro_market_id(&self, markets: &[&MarketState]) -> Option<u16> {
        for (i, p) in self.perp_positions.iter().enumerate() {
            if p.is_active != 0 {
                if let Some(m) = markets.iter().copied().find(|m| {
                    m.market_id == p.market_id && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                }) {
                    if m.is_micro_slab_pre_grad() {
                        return Some(p.market_id);
                    }
                } else if p.market_id >= MICRO_MIN_MARKET_ID && self.is_contingent_perp_slot(i) {
                    return Some(p.market_id);
                }
            }
        }
        None
    }

    /// Returns `true` iff this account holds any active (or anomaly-profit-armed) Perp slot on
    /// ANY isolated micro-slab (pre-graduation OR graduated): fail-closed on
    /// `p.market_id >= MICRO_MIN_MARKET_ID` and also checks any provided `MarketState` in `markets`
    /// for `m.is_micro_slab()`.
    #[inline(never)]
    pub fn has_active_micro_perp_slot(&self, markets: &[&MarketState]) -> bool {
        for (i, p) in self.perp_positions.iter().enumerate() {
            if p.is_active != 0 || self.is_perp_slot_anomaly_profit(i) {
                if p.market_id >= MICRO_MIN_MARKET_ID {
                    return true;
                }
                if markets.iter().copied().any(|m| {
                    m.market_id == p.market_id
                        && m.instrument_kind != INSTRUMENT_BINARY_OUTCOME
                        && m.is_micro_slab()
                }) {
                    return true;
                }
            }
        }
        false
    }

    /// Verify entry-gate isolation invariants (`H-P1-2` / `H-P1-3`) when an account touches a
    /// pre-graduation isolated micro-slab `target_market_id`:
    /// - No other active perp slot (or inactive anomaly-profit slot) for another market
    /// - No active outcome slots
    /// - `sol_lamports == 0 && jitosol_lamports == 0`
    /// - `usdc_balance_micro >= 0 && realized_borrowed_usdc_micro() == 0`
    /// - `locked_order_usdc_micro == 0` (Perp orders never lock Binary bid collateral)
    /// - `!has_active_collateral_ext()` (`CollateralExt` cannot be atomically seized by micro loss collection)
    #[inline(never)]
    pub fn verify_pre_grad_micro_entry_gate(&self, target_market_id: u16) -> MeridianResult<()> {
        if self.sol_lamports != 0
            || self.jitosol_lamports != 0
            || self.usdc_balance_micro < 0
            || self.locked_order_usdc_micro != 0
            || self.realized_borrowed_usdc_micro() != 0
            || self.active_outcome_mask != 0
            || self.has_active_collateral_ext()
        {
            return Err(MeridianError::UnauthorizedCaller);
        }
        for o in self.outcome_positions.iter() {
            if o.is_active != 0 {
                return Err(MeridianError::UnauthorizedCaller);
            }
        }
        for (i, p) in self.perp_positions.iter().enumerate() {
            if (p.is_active != 0 || self.is_perp_slot_anomaly_profit(i))
                && p.market_id != target_market_id
            {
                return Err(MeridianError::UnauthorizedCaller);
            }
        }
        Ok(())
    }

    /// Micro-aware Perp slot allocator (`H-P0-2`, `H-P1-2`):
    /// - Rejects if account is bound to a DIFFERENT pre-graduation micro market.
    /// - Rejects if entering ANY micro-slab (pre- or post-grad) while `has_active_collateral_ext()`.
    /// - Enforces strict empty-account entry gate when `market.is_micro_slab_pre_grad()`.
    /// - Sets `account_flags |= 1 << idx` immediately when `market.is_micro_slab()` (pre- or post-grad).
    #[inline(never)]
    pub fn find_or_alloc_perp_slot_for(
        &mut self,
        market: &MarketState,
        markets: &[&MarketState],
    ) -> MeridianResult<usize> {
        if let Some(bound_id) = self.bound_pre_grad_micro_market_id(markets) {
            if bound_id != market.market_id {
                return Err(MeridianError::UnauthorizedCaller);
            }
        }
        if market.is_micro_slab() && self.has_active_collateral_ext() {
            return Err(MeridianError::UnauthorizedCaller);
        }
        if market.is_micro_slab_pre_grad() {
            self.verify_pre_grad_micro_entry_gate(market.market_id)?;
        }
        let idx = self.find_or_alloc_perp_slot(market.market_id, market.risk_group_id)?;
        if market.is_micro_slab() {
            self.set_contingent_perp_slot(idx, true);
        }
        Ok(idx)
    }

    #[inline(never)]
    pub fn find_or_alloc_outcome_slot(&mut self, market: &MarketState) -> MeridianResult<usize> {
        for (i, o) in self.outcome_positions.iter().enumerate() {
            if o.is_active != 0
                && o.market_id == market.market_id
                && o.leverage_mode == LEVERAGE_MODE_SPOT_1X
            {
                return Ok(i);
            }
        }
        for (i, o) in self.outcome_positions.iter_mut().enumerate() {
            if o.is_active == 0 {
                *o = OutcomePositionSlot::zeroed();
                o.market_id = market.market_id;
                o.risk_group_id = market.risk_group_id;
                o.parametric_strike_q64 = market.parametric_strike_q64;
                o.expiry_ts_s = market.expiry_ts_s;
                o.comparison_op = market.comparison_op;
                o.leverage_mode = LEVERAGE_MODE_SPOT_1X;
                o.is_active = 1;
                self.active_outcome_mask |= 1u8 << i;
                return Ok(i);
            }
        }
        Err(MeridianError::PositionSlotsFull)
    }

    /// Find an existing `LEVERAGE_MODE_TRANCHED_COLLAR` slot with matching `(market_id, floor_bps)`
    /// or allocate a fresh isolated slot so collar positions never mix with Spot 1x CLOB positions
    /// or different strike floors.
    #[inline(never)]
    pub fn find_or_alloc_collar_slot(
        &mut self,
        market: &MarketState,
        floor_bps: u16,
    ) -> MeridianResult<usize> {
        for (i, o) in self.outcome_positions.iter().enumerate() {
            if o.is_active != 0
                && o.market_id == market.market_id
                && o.leverage_mode == LEVERAGE_MODE_TRANCHED_COLLAR
                && o.collar_floor_bps == floor_bps
                && o.last_cum_tail_funding_q64.to_i128() == market.cum_tail_funding_q64.to_i128()
            {
                return Ok(i);
            }
        }
        for (i, o) in self.outcome_positions.iter_mut().enumerate() {
            if o.is_active == 0 {
                *o = OutcomePositionSlot::zeroed();
                o.market_id = market.market_id;
                o.risk_group_id = market.risk_group_id;
                o.parametric_strike_q64 = market.parametric_strike_q64;
                o.expiry_ts_s = market.expiry_ts_s;
                o.comparison_op = market.comparison_op;
                o.leverage_mode = LEVERAGE_MODE_TRANCHED_COLLAR;
                o.collar_floor_bps = floor_bps;
                o.is_active = 1;
                self.active_outcome_mask |= 1u8 << i;
                return Ok(i);
            }
        }
        Err(MeridianError::PositionSlotsFull)
    }

    /// Returns `true` iff this `MarginAccount` has an active `CollateralExt` receipt pledge
    /// mirrored into the previously unused `last_health_slot` (`offset 104`) without modifying
    /// the `1,280 B` `MarginAccount` ABI.
    #[inline(always)]
    pub const fn has_active_collateral_ext(&self) -> bool {
        self.last_health_slot != 0
    }

    /// Cached haircutted collateral value (`micro-USDC`) stored in bits `0..63` of `last_health_slot`
    /// when bit `63` is set (`0` otherwise).
    #[inline(always)]
    pub const fn collateral_ext_cached_value_micro(&self) -> u64 {
        if (self.last_health_slot & MARGIN_ACTIVE_PLEDGE_BIT) != 0 {
            self.last_health_slot & MARGIN_PLEDGE_VALUE_MASK
        } else {
            0
        }
    }

    /// Update the backward-compatible `CollateralExt` active-pledge indicator inside `last_health_slot`.
    #[inline(always)]
    pub fn set_collateral_ext_pledge(&mut self, active: bool, value_micro: u64) {
        if active {
            self.last_health_slot =
                MARGIN_ACTIVE_PLEDGE_BIT | (value_micro & MARGIN_PLEDGE_VALUE_MASK);
        } else {
            self.last_health_slot = 0;
        }
    }
}

pub const MARGIN_ACTIVE_PLEDGE_BIT: u64 = 1u64 << 63;
pub const MARGIN_PLEDGE_VALUE_MASK: u64 = (1u64 << 63) - 1;

// ============================================================================
// 2.5 `LiquidityVault` (512 Bytes Exact) & `LpPosition` (128 Bytes Exact)
// ============================================================================

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct LiquidityVault {
    pub discriminator: u64,
    pub usdc_token_vault: [u8; 32],
    pub total_equity_micro_usdc: u64,
    pub locked_exposure_micro_usdc: u64,
    pub total_lp_shares: u64,
    pub acc_usdc_per_share_q64: AlignedI128,
    pub market_exposure_micro_usdc: [u64; 32],
    pub group_exposure_micro_usdc: [u64; 4],
    pub max_single_market_cap_bps: u16,
    pub max_group_cap_bps: u16,
    pub max_utilization_bps: u16,
    pub cooldown_seconds: u16,
    pub vault_kind: u8,
    pub bump: u8,
    pub token_vault_bump: u8,
    pub _pad: [u8; 5],
    pub _reserved: [u64; 16],
}

const _: () = {
    assert!(core::mem::size_of::<LiquidityVault>() == LIQUIDITY_VAULT_SIZE);
    assert!(core::mem::align_of::<LiquidityVault>() == 8);
};

impl MeridianAccountPod for LiquidityVault {
    const DISCRIMINATOR: u64 = DISC_LIQUIDITY_VAULT;
    const EXACT_SIZE: usize = LIQUIDITY_VAULT_SIZE;
}

impl LiquidityVault {
    /// Epoch counter incremented by admin-only zero-equity share reset (`VAULT_EXT_RESET_WIPED_SHARES`)
    /// so stale `LpPosition` shares from a wiped-out vault epoch can NEVER steal fresh LP deposits!
    #[inline(always)]
    pub const fn share_epoch(&self) -> u64 {
        self._reserved[0]
    }

    #[inline(always)]
    pub fn set_share_epoch(&mut self, epoch: u64) {
        self._reserved[0] = epoch;
    }
}

#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct LpPosition {
    pub discriminator: u64,
    pub owner: [u8; 32],
    pub vault_or_market: [u8; 32],
    pub lp_shares: u64,
    pub reward_debt_usdc_q64: AlignedI128,
    pub reward_debt_yes_q64: AlignedI128,
    pub reward_debt_no_q64: AlignedI128,
}

const _: () = {
    assert!(core::mem::size_of::<LpPosition>() == LP_POSITION_SIZE);
    assert!(core::mem::align_of::<LpPosition>() == 8);
};

impl MeridianAccountPod for LpPosition {
    const DISCRIMINATOR: u64 = DISC_LP_POSITION;
    const EXACT_SIZE: usize = LP_POSITION_SIZE;
}

// ============================================================================
// 2.6 MERIDIAN HYPER-SIMPLEX (`4,096 B` Market, `1,152 B` Position),
//     COMPACT BINARY SLAB (`9,264 B`), & GOVERNANCE TIMELOCK (`256 B`)
// ============================================================================

/// 4,096-byte (`4 KB` exact, 1-tx, `~0.0294 SOL`) Multi-Outcome `HyperSimplexMarket` (`2–64` outcomes).
/// Uses shared `GlobalConfig::insurance_vault` (no per-market SPL ATA) and Physical Inventory-Backed
/// Micro-Share LMSR (`meridian_math::lmsr`) with optional per-outcome promoted `CompactBinarySlab`.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct HyperSimplexMarket {
    // --- 512 B Shared Header ---
    pub discriminator: u64,
    pub creator: [u8; 32],
    pub resolution_spec_hash: [u8; 32],
    pub dcr_proposer: [u8; 32],
    pub dcr_challenger: [u8; 32],
    pub dcr_evidence_hash: [u8; 32],
    pub b_micro_q64: AlignedI128,
    pub eliminated_mask: u64,
    pub promoted_clob_mask: u64,
    pub total_minted_micro_sets: u64,
    pub total_lp_shares: u64,
    pub resting_bid_collateral_micro: u64,
    pub protocol_fee_micro_usdc: u64,
    pub lp_fee_micro_usdc: u64,
    pub creator_fee_micro_usdc: u64,
    pub creator_bond_micro_usdc: u64,
    pub proposer_bond_micro_usdc: u64,
    pub challenger_bond_micro_usdc: u64,
    pub redeemed_payout_micro_usdc: u64,
    pub total_volume_micro_usdc: u64,
    pub expiry_ts_s: i64,
    pub created_ts_s: i64,
    pub fast_track_unlock_ts_s: i64,
    pub last_lazer_ts_us: u64,
    pub settled_spot_micro_usdc: u64,
    pub event_id: u32,
    pub pyth_lazer_feed_id: u32,
    pub taker_fee_bps: u16,
    pub lp_fee_share_bps: u16,
    pub proposed_winner_idx: u8,
    pub challenger_winner_idx: u8,
    pub n_outcomes: u8,
    pub winner_idx: u8,
    pub market_status: u8,
    pub resolution_kind: u8,
    pub dcr_state: u8,
    pub tee_attestation_mask: u8,
    pub risk_group_id: u8,
    pub bump: u8,
    pub flags: u8,
    pub bond_in_margin: u8,
    pub header_reserved: [u64; 20],
    // --- 3,200 B 64-Outcome Arrays ---
    pub pool_yes_micro: [u64; 64],
    pub cached_prob_bps: [u16; 64],
    pub strike_lo_micro: [u64; 64],
    pub strike_hi_micro: [u64; 64],
    pub outcome_volume_micro: [u64; 64],
    pub outcome_reserved: [u64; 128],
    // --- 384 B Headroom ---
    pub _headroom: [u64; 48],
}

const _: () = {
    assert!(core::mem::size_of::<HyperSimplexMarket>() == HYPER_SIMPLEX_MARKET_SIZE);
    assert!(core::mem::align_of::<HyperSimplexMarket>() == 8);
};

impl MeridianAccountPod for HyperSimplexMarket {
    const DISCRIMINATOR: u64 = DISC_HYPER_SIMPLEX_MARKET;
    const EXACT_SIZE: usize = HYPER_SIMPLEX_MARKET_SIZE;
}

impl HyperSimplexMarket {
    /// Exact net micro-USDC backed by this `HyperSimplexMarket` inside `GlobalConfig::insurance_vault`.
    #[inline(never)]
    pub const fn net_vault_usdc_micro(&self) -> i64 {
        let credits = (self.total_minted_micro_sets as i128)
            + (self.resting_bid_collateral_micro as i128)
            + (self.protocol_fee_micro_usdc as i128)
            + (self.lp_fee_micro_usdc as i128)
            + (self.creator_fee_micro_usdc as i128)
            + (self.creator_bond_micro_usdc as i128)
            + (self.proposer_bond_micro_usdc as i128)
            + (self.challenger_bond_micro_usdc as i128);
        let debits = self.redeemed_payout_micro_usdc as i128;
        (credits - debits) as i64
    }

    #[inline(always)]
    pub const fn is_outcome_active(&self, idx: u8) -> bool {
        (idx as usize) < (self.n_outcomes as usize)
            && (idx as usize) < 64
            && (self.eliminated_mask & (1u64 << idx)) == 0
    }

    #[inline(always)]
    pub const fn is_outcome_promoted(&self, idx: u8) -> bool {
        (idx as usize) < 64 && (self.promoted_clob_mask & (1u64 << idx)) != 0
    }

    /// Cumulative LP fees accrued per LP share in `Q64.64` (stored in `header_reserved[0..2]`).
    /// Defeats atomic deposit-withdraw LP fee sandwich theft on `0x34`.
    #[inline(always)]
    pub const fn acc_lp_fee_per_share_q64(&self) -> i128 {
        AlignedI128 {
            lo: self.header_reserved[0],
            hi: self.header_reserved[1] as i64,
        }
        .to_i128()
    }

    #[inline(always)]
    pub fn set_acc_lp_fee_per_share_q64(&mut self, val: i128) {
        let a = AlignedI128::from_i128(val);
        self.header_reserved[0] = a.lo;
        self.header_reserved[1] = a.hi as u64;
    }

    /// Fractional void-redemption remainder shares in `0..active_cnt` (`header_reserved[2]`).
    #[inline(always)]
    pub const fn void_dust_rem_shares(&self) -> u64 {
        self.header_reserved[2]
    }

    /// Exact full micro-USDC void-redemption rounding dust (`header_reserved[3]`).
    /// Allows `0x09 CloseHyperMarket` to close cleanly at ANY user count (`> n`) without
    /// ever bricking closure or permitting premature closure with unredeemed shares (`[P1-4]`, `[P2-2]`).
    #[inline(always)]
    pub const fn void_dust_micro_usdc(&self) -> u64 {
        self.header_reserved[3]
    }

    #[inline(never)]
    pub fn record_void_dust_shares(&mut self, rem_active_shares: u64, active_cnt: u64) {
        if active_cnt == 0 || rem_active_shares == 0 {
            return;
        }
        let next_rem = (self.header_reserved[2] as u128).saturating_add(rem_active_shares as u128);
        let (carry_q, rem_u) = crate::div_u128_rem(next_rem, active_cnt as u128);
        self.header_reserved[2] = rem_u as u64;
        self.header_reserved[3] = self.header_reserved[3].saturating_add(carry_q as u64);
    }
}

/// 1,152-byte (`~0.0089 SOL`, rent-reclaimable) per-event user position PDA for `HyperSimplexMarket`.
/// Lifts `MarginAccount`'s `MAX_OUTCOME_SLOTS = 8` exchange-wide cap without breaking `MarginAccount (1,280 B)`.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct HyperSimplexPosition {
    pub discriminator: u64,
    pub owner: [u8; 32],
    pub margin_key_prefix: u64,
    pub locked_bid_usdc_micro: u64,
    pub active_mask: u64,
    pub lp_shares: u64,
    pub event_id: u32,
    pub subaccount_id: u16,
    pub open_order_count: u16,
    pub bump: u8,
    pub flags: u8,
    pub _pad: [u8; 6],
    pub _reserved: [u64; 5],
    pub yes_micro: [u64; 64],
    pub locked_yes_micro: [u64; 64],
}

const _: () = {
    assert!(core::mem::size_of::<HyperSimplexPosition>() == HYPER_SIMPLEX_POSITION_SIZE);
    assert!(core::mem::align_of::<HyperSimplexPosition>() == 8);
};

impl MeridianAccountPod for HyperSimplexPosition {
    const DISCRIMINATOR: u64 = DISC_HYPER_SIMPLEX_POSITION;
    const EXACT_SIZE: usize = HYPER_SIMPLEX_POSITION_SIZE;
}

impl HyperSimplexPosition {
    /// Synchronize `active_mask` across all 64 outcomes (`yes_micro[j] > 0 || locked_yes_micro[j] > 0`).
    #[inline(never)]
    pub fn sync_active_mask(&mut self, n_outcomes: usize) {
        let n = n_outcomes.min(64);
        let mut mask = 0u64;
        for (j, (&y, &ly)) in self
            .yes_micro
            .iter()
            .zip(self.locked_yes_micro.iter())
            .enumerate()
            .take(n)
        {
            if y > 0 || ly > 0 {
                mask |= 1u64 << j;
            }
        }
        self.active_mask = mask;
    }

    /// Cumulative LP fee reward debt in micro-USDC (`_reserved[0..2]` as `u128` LE).
    #[inline(always)]
    pub const fn lp_fee_debt_micro(&self) -> u128 {
        (self._reserved[0] as u128) | ((self._reserved[1] as u128) << 64)
    }

    #[inline(always)]
    pub fn set_lp_fee_debt_micro(&mut self, debt: u128) {
        self._reserved[0] = debt as u64;
        self._reserved[1] = (debt >> 64) as u64;
    }

    /// Returns `true` iff this position holds zero shares, zero locked orders, and zero LP shares
    /// and is safe to close via `CloseAccountRent`.
    #[inline(never)]
    pub fn is_empty(&self) -> bool {
        if self.locked_bid_usdc_micro != 0 || self.open_order_count != 0 || self.lp_shares != 0 {
            return false;
        }
        for (&y, &ly) in self.yes_micro.iter().zip(self.locked_yes_micro.iter()) {
            if y != 0 || ly != 0 {
                return false;
            }
        }
        true
    }
}

/// 9,264-byte (`~0.065 SOL`, 1-tx, rent-reclaimable) 1¢-grid (`1..=99`) 256-order `CompactBinarySlab`.
/// Serves BOTH standalone 1-tx community binary markets AND optional Elastic CLOB Promotion on
/// hot outcomes inside `HyperSimplexMarket`.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct CompactBinarySlab {
    pub header: SlabHeader,
    pub bid_bitmap: [u64; 2],
    pub ask_bitmap: [u64; 2],
    pub ticks: [TickLevel; COMPACT_SLAB_MAX_TICKS],
    pub orders: [OrderSlot; COMPACT_SLAB_MAX_ORDERS],
}

const _: () = {
    assert!(core::mem::size_of::<CompactBinarySlab>() == COMPACT_SLAB_SIZE);
    assert!(core::mem::align_of::<CompactBinarySlab>() == 8);
};

impl MeridianAccountPod for CompactBinarySlab {
    const DISCRIMINATOR: u64 = DISC_COMPACT_SLAB;
    const EXACT_SIZE: usize = COMPACT_SLAB_SIZE;
}

impl CompactBinarySlab {
    /// For promoted Hyper-Simplex slabs, store `(event_id: u32, outcome_idx: u8, is_hyper: u8)` in `header._reserved[16]`.
    #[inline(always)]
    pub const fn is_hyper_promoted(&self) -> bool {
        ((self.header._reserved[16] >> 40) & 0xFF) != 0
    }

    #[inline(always)]
    pub const fn hyper_event_id(&self) -> u32 {
        (self.header._reserved[16] & 0xFFFF_FFFF) as u32
    }

    #[inline(always)]
    pub const fn hyper_outcome_idx(&self) -> u8 {
        ((self.header._reserved[16] >> 32) & 0xFF) as u8
    }

    #[inline(always)]
    pub fn set_hyper_binding(&mut self, event_id: u32, outcome_idx: u8) {
        self.header._reserved[16] = (event_id as u64) | ((outcome_idx as u64) << 32) | (1u64 << 40);
    }

    /// Mode B promoted Hyper-Simplex CLOB rent-payer / promoter pubkey (`header._reserved[12..16]`).
    #[inline(never)]
    pub fn hyper_promoter_pubkey(&self) -> [u8; 32] {
        let mut out = [0u8; 32];
        out[0..8].copy_from_slice(&self.header._reserved[12].to_le_bytes());
        out[8..16].copy_from_slice(&self.header._reserved[13].to_le_bytes());
        out[16..24].copy_from_slice(&self.header._reserved[14].to_le_bytes());
        out[24..32].copy_from_slice(&self.header._reserved[15].to_le_bytes());
        out
    }

    #[inline(never)]
    pub fn set_hyper_promoter_pubkey(&mut self, pk: [u8; 32]) {
        self.header._reserved[12] =
            u64::from_le_bytes([pk[0], pk[1], pk[2], pk[3], pk[4], pk[5], pk[6], pk[7]]);
        self.header._reserved[13] =
            u64::from_le_bytes([pk[8], pk[9], pk[10], pk[11], pk[12], pk[13], pk[14], pk[15]]);
        self.header._reserved[14] = u64::from_le_bytes([
            pk[16], pk[17], pk[18], pk[19], pk[20], pk[21], pk[22], pk[23],
        ]);
        self.header._reserved[15] = u64::from_le_bytes([
            pk[24], pk[25], pk[26], pk[27], pk[28], pk[29], pk[30], pk[31],
        ]);
    }

    #[inline(never)]
    fn update_compact_bitmap(bitmap: &mut [u64; 2], tick_cents: u8, set: bool) {
        let t = tick_cents as usize;
        if t < 64 {
            let mask = 1u64 << t;
            if set {
                bitmap[0] |= mask;
            } else {
                bitmap[0] &= !mask;
            }
        } else if t < COMPACT_SLAB_MAX_TICKS {
            let mask = 1u64 << (t - 64);
            if set {
                bitmap[1] |= mask;
            } else {
                bitmap[1] &= !mask;
            }
        }
    }

    pub fn set_bid_bit(&mut self, tick_cents: u8) {
        Self::update_compact_bitmap(&mut self.bid_bitmap, tick_cents, true);
    }

    pub fn clear_bid_bit(&mut self, tick_cents: u8) {
        Self::update_compact_bitmap(&mut self.bid_bitmap, tick_cents, false);
    }

    pub fn set_ask_bit(&mut self, tick_cents: u8) {
        Self::update_compact_bitmap(&mut self.ask_bitmap, tick_cents, true);
    }

    pub fn clear_ask_bit(&mut self, tick_cents: u8) {
        Self::update_compact_bitmap(&mut self.ask_bitmap, tick_cents, false);
    }

    pub fn best_bid_cents(&self) -> Option<u8> {
        if self.bid_bitmap[1] != 0 {
            Some((64 + (63 - self.bid_bitmap[1].leading_zeros())) as u8)
        } else if self.bid_bitmap[0] != 0 {
            Some((63 - self.bid_bitmap[0].leading_zeros()) as u8)
        } else {
            None
        }
    }

    pub fn best_ask_cents(&self) -> Option<u8> {
        if self.ask_bitmap[0] != 0 {
            Some(self.ask_bitmap[0].trailing_zeros() as u8)
        } else if self.ask_bitmap[1] != 0 {
            Some((64 + self.ask_bitmap[1].trailing_zeros()) as u8)
        } else {
            None
        }
    }
}

/// 256-byte Timelocked Governance PDA (`SEED_GOV_TIMELOCK`) supporting 24h-timelocked signer
/// rotation, DCR council root updates, and 2-step `admin_authority` transfers.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Pod, Zeroable)]
pub struct GovernanceTimelock {
    pub discriminator: u64,
    pub pending_admin: [u8; 32],
    pub pending_payload_hash: [u8; 32],
    pub pending_pubkey_arg: [u8; 32],
    pub proposed_ts_s: i64,
    pub unlock_ts_s: i64,
    pub timelock_delay_s: i64,
    pub pending_action: u8,
    pub pending_slot_idx: u8,
    pub pending_u8_arg: u8,
    pub bump: u8,
    pub _pad: [u8; 4],
    pub _reserved: [u64; 15],
}

const _: () = {
    assert!(core::mem::size_of::<GovernanceTimelock>() == GOVERNANCE_TIMELOCK_SIZE);
    assert!(core::mem::align_of::<GovernanceTimelock>() == 8);
    assert!(core::mem::offset_of!(GovernanceTimelock, _reserved) == 136);
};

impl MeridianAccountPod for GovernanceTimelock {
    const DISCRIMINATOR: u64 = DISC_GOVERNANCE_TIMELOCK;
    const EXACT_SIZE: usize = GOVERNANCE_TIMELOCK_SIZE;
}

impl GovernanceTimelock {
    /// Packed 64-bit Jito BAM / ACE execution tier config word stored in `_reserved[0]` (`@136..144`):
    /// - `bits[0..8]`: `bam_ace_tier_flags: u8` (`BAM_FLAG_*`)
    /// - `bits[8..16]`: `bam_ace_maker_rebate_boost_bps: u8` (`<= 10` bps)
    /// - `bits[16..32]`: `bam_ace_min_tip_lamports_k: u16` (LE, thousands of lamports; `0` = no floor)
    #[inline(always)]
    pub const fn bam_ace_config_word(&self) -> u64 {
        self._reserved[0]
    }

    #[inline(always)]
    pub const fn bam_ace_tier_flags(&self) -> u8 {
        (self._reserved[0] & 0xFF) as u8
    }

    #[inline(always)]
    pub const fn bam_ace_maker_rebate_boost_bps(&self) -> u8 {
        ((self._reserved[0] >> 8) & 0xFF) as u8
    }

    #[inline(always)]
    pub const fn bam_ace_min_tip_lamports_k(&self) -> u16 {
        ((self._reserved[0] >> 16) & 0xFFFF) as u16
    }

    #[inline(always)]
    pub const fn bam_ace_min_tip_lamports(&self) -> u64 {
        (self.bam_ace_min_tip_lamports_k() as u64).saturating_mul(1_000)
    }

    /// Validate and store Jito BAM / ACE execution tier config into `_reserved[0]`, returning
    /// the packed config word. Rejects unknown flags or `maker_rebate_boost_bps > 10`.
    #[inline(never)]
    pub fn set_bam_ace_config(
        &mut self,
        tier_flags: u8,
        maker_rebate_boost_bps: u8,
        min_tip_lamports_k: u16,
    ) -> MeridianResult<u64> {
        if (tier_flags & !BAM_VALID_FLAGS_MASK) != 0
            || maker_rebate_boost_bps > BAM_MAX_MAKER_REBATE_BOOST_BPS
        {
            return Err(MeridianError::InvalidLeverageParameters);
        }
        let word = (tier_flags as u64)
            | ((maker_rebate_boost_bps as u64) << 8)
            | ((min_tip_lamports_k as u64) << 16);
        self._reserved[0] = word;
        Ok(word)
    }

    /// Compute safe BAM/ACE boosted maker rebate in bps, strictly bounded so
    /// `taker_fee_bps >= |effective_maker_rebate_bps|` conservation can never break.
    #[inline(always)]
    pub const fn effective_bam_maker_rebate_bps(
        &self,
        base_maker_rebate_bps: i16,
        taker_fee_bps: u16,
    ) -> i16 {
        let req = BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE;
        if (self.bam_ace_tier_flags() & req) != req {
            return base_maker_rebate_bps;
        }
        let boost = self.bam_ace_maker_rebate_boost_bps() as i32;
        let max_rebate = if taker_fee_bps > (i16::MAX as u16) {
            i16::MAX as i32
        } else {
            taker_fee_bps as i32
        };
        let boosted = (base_maker_rebate_bps as i32) - boost;
        if boosted < -max_rebate {
            (-max_rebate) as i16
        } else {
            boosted as i16
        }
    }
}

// ============================================================================
// ZERO-COPY SLICE CASTING HELPERS (ZERO STACK ALLOCATION)
// ============================================================================

/// Non-generic mutable byte-slice validator for `load_pod_mut<T>` (checks size, alignment, and discriminator once).
#[inline(never)]
pub fn load_pod_mut_raw(
    bytes: &mut [u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> MeridianResult<&mut [u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(MeridianError::InvalidAccountSize);
    }
    let ptr = bytes.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(MeridianError::InvalidAlignment);
    }
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(MeridianError::InvalidDiscriminator);
    }
    Ok(&mut bytes[..exact_size])
}

/// Non-generic immutable byte-slice validator for `load_pod_ref<T>` (checks size, alignment, and discriminator once).
#[inline(never)]
pub fn load_pod_ref_raw(
    bytes: &[u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> MeridianResult<&[u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(MeridianError::InvalidAccountSize);
    }
    let ptr = bytes.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(MeridianError::InvalidAlignment);
    }
    let disc = unsafe { *(ptr as *const u64) };
    if disc != expected_disc {
        return Err(MeridianError::InvalidDiscriminator);
    }
    Ok(&bytes[..exact_size])
}

/// Non-generic byte-slice initializer for `init_pod_mut<T>` (checks size, alignment, and discriminator,
/// zeroing small buffers when uninitialized and writing `expected_disc` once).
#[inline(never)]
pub fn init_pod_raw(
    bytes: &mut [u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> MeridianResult<&mut [u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(MeridianError::InvalidAccountSize);
    }
    let ptr = bytes.as_mut_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(MeridianError::InvalidAlignment);
    }
    let existing_disc = unsafe { *(ptr as *const u64) };
    if existing_disc != 0 && existing_disc != expected_disc {
        return Err(MeridianError::InvalidDiscriminator);
    }
    if existing_disc == 0 {
        if exact_size <= 2_048 {
            bytes[..exact_size].fill(0);
        }
        bytes[..8].copy_from_slice(&expected_disc.to_le_bytes());
    }
    Ok(&mut bytes[..exact_size])
}

/// Zero-copy cast a mutable byte slice to `&mut T` after verifying length, 8-byte alignment,
/// and 8-byte discriminator.
pub fn load_pod_mut<T: MeridianAccountPod>(bytes: &mut [u8]) -> MeridianResult<&mut T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(MeridianError::InvalidAccountSize);
    }
    let raw = load_pod_mut_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_pod_mut_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &mut *(raw.as_mut_ptr() as *mut T) })
}

/// Zero-copy cast an immutable byte slice to `&T` after verifying length, 8-byte alignment,
/// and 8-byte discriminator.
pub fn load_pod_ref<T: MeridianAccountPod>(bytes: &[u8]) -> MeridianResult<&T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(MeridianError::InvalidAccountSize);
    }
    let raw = load_pod_ref_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_pod_ref_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &*(raw.as_ptr() as *const T) })
}

/// Zero-copy initialize an uninitialized (zeroed) account buffer in-place, writing `T::DISCRIMINATOR`
/// at offset `0x000` without constructing `T` on the stack!
pub fn init_pod_mut<T: MeridianAccountPod>(bytes: &mut [u8]) -> MeridianResult<&mut T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(MeridianError::InvalidAccountSize);
    }
    let raw = init_pod_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>() - 1,
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `init_pod_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &mut *(raw.as_mut_ptr() as *mut T) })
}

pub use crate::stage2_state::*;
