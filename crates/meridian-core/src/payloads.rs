//! Wire payload structs and safe unaligned byte decoders for all 18 ACE-tiered instructions
//! (`0x00..0x43`) and the 122-byte `DcrAttestationMessage` (`0x7A`).

use crate::error::{MeridianError, MeridianResult};
use crate::InstructionOpcode;

/// Exact byte length of the TEE DCR attestation message (`16 + 32 + 32 + 32 + 8 + 2 = 122`).
pub const DCR_ATTESTATION_MSG_LEN: usize = 122;

/// Canonical 16-byte domain prefix for TEE DCR attestations.
pub const DCR_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_DCR_V1\0";

/// Legacy Devnet Pyth Lazer wire payload magic constant (`0x97a627c9`).
pub const PYTH_LAZER_MAGIC: u32 = 0x97a6_27c9;

/// Official Mainnet & Devnet Pyth Lazer `PayloadData` wire magic constant (`0x93C7D375`).
pub const PYTH_LAZER_OFFICIAL_MAGIC: u32 = 0x93C7_D375;

/// Required value for `signature_instruction_index`, `public_key_instruction_index`,
/// and `message_instruction_index` inside Solana's `Ed25519SigVerify` precompile.
pub const SELF_INSTRUCTION_INDEX: u16 = 0xFFFF;

/// Time-In-Force modes for `ExecuteHybridTrade` (`0x40`).
pub const TIF_GOOD_TIL_CANCELLED: u8 = 0;
pub const TIF_IMMEDIATE_OR_CANCEL: u8 = 1;
pub const TIF_FILL_OR_KILL: u8 = 2;
pub const TIF_PARTIAL_ON_MISSING_MAKER: u8 = 3;

/// Collateral asset identifiers for `DepositOrWithdrawMargin` (`0x42`).
pub const ASSET_USDC: u8 = 0;
pub const ASSET_SOL: u8 = 1;
pub const ASSET_JITOSOL: u8 = 2;

/// Event-Contingent ("Multiverse / Futarchy") Perpetual trigger outcome tags (`Kill-Shot #1`).
pub const CONTINGENT_TRIGGER_NONE: u8 = 0;
pub const CONTINGENT_TRIGGER_YES: u8 = 1;
pub const CONTINGENT_TRIGGER_NO: u8 = 2;

/// Optional 5-byte trailing extension appended to `InitMarketArgs` (`0x01`) for Event-Contingent
/// Perpetual markets (`Long SOL-PERP | IF FOMC-CUT25 == YES`, `Kill-Shot #1`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ContingentPerpInitExt {
    pub event_market_id: u16,
    pub trigger_outcome: u8, // 1 = YES (10000 bps), 2 = NO (0 bps)
    pub target_perp_market_id: u16,
}

const _: () = {
    assert!(core::mem::size_of::<ContingentPerpInitExt>() == 5);
};

/// Optional 6-byte trailing extension appended to `InitMarketArgs` (`0x01`, `102 B` payload / `103 B` ix)
/// for `Simplex-pm-AMM` mutually-exclusive multi-outcome Binary markets (`Invention #2`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SimplexMarketInitExt {
    pub simplex_group_id: u16,
    pub simplex_n_outcomes: u8,
    pub simplex_outcome_idx: u8,
    pub simplex_anchor_market_id: u16,
}

const _: () = {
    assert!(core::mem::size_of::<SimplexMarketInitExt>() == 6);
};

/// Optional 8-byte trailing extension appended to `InitMarketArgs` (`0x01`, `104 B` / `109 B` payload)
/// for Composable Rational Market Equations (`Invention #5`: `RATIO`/`SPREAD`/`PRODUCT`/`PROB_WEIGHTED`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MarketEquationInitExt {
    pub feed_b_id: u32,
    pub eq_op: u8,
    pub linked_event_mkt_id: u16,
    pub scale_exp: i8,
}

const _: () = {
    assert!(core::mem::size_of::<MarketEquationInitExt>() == 8);
};

/// Optional 16-byte trailing extension appended to `InitMarketArgs` (`0x01`, `112 B` payload / `113 B` ix)
/// for Permissionless `$500`-Bond Isolated Micro-Slabs (`Gate 5 Invention #7`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MicroSlabInitExt {
    pub bond_micro_usdc: u64,
    pub creator_subaccount_id: u16,
    pub _pad: [u8; 6],
}

const _: () = {
    let base = core::mem::size_of::<InitMarketArgs>();
    let c = core::mem::size_of::<ContingentPerpInitExt>();
    let s = core::mem::size_of::<SimplexMarketInitExt>();
    let e = core::mem::size_of::<MarketEquationInitExt>();
    let m = core::mem::size_of::<MicroSlabInitExt>();
    assert!(m == 16);
    assert!(base == 96);
    assert!(base + c == 101);
    assert!(base + s == 102);
    assert!(base + e == 104);
    assert!(base + c + e == 109);
    assert!(base + m == 112);
    assert!(base + s + m == 118);
    assert!(base + e + m == 120);
    // Banned combinations (Contingent + Micro) stay strictly distinct from all valid lengths:
    assert!(base + c + m == 117);
    assert!(base + c + e + m == 125);
};

impl MicroSlabInitExt {
    /// Decode optional `u48 LE` upper-bound strike (`K_hi`, max `$281M`) packed in `_pad[0..6]`
    /// for Type 3 Simplex Range legs (`comparison_op == COMPARE_IN_RANGE`).
    #[inline(always)]
    pub const fn upper_strike_micro_usdc(&self) -> u64 {
        u64::from_le_bytes([
            self._pad[0],
            self._pad[1],
            self._pad[2],
            self._pad[3],
            self._pad[4],
            self._pad[5],
            0,
            0,
        ])
    }

    #[inline(always)]
    pub const fn has_zero_pad(&self) -> bool {
        self._pad[0] == 0
            && self._pad[1] == 0
            && self._pad[2] == 0
            && self._pad[3] == 0
            && self._pad[4] == 0
            && self._pad[5] == 0
    }
}

/// 122-byte (`0x7A`) TEE Enclave DCR Attestation Message (`03-svm-kernel-spec.md` Section 3.2).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct DcrAttestationMessage {
    pub domain: [u8; 16],               // +0x00 (16 B): b"MERIDIAN_DCR_V1\0"
    pub market_pubkey: [u8; 32],        // +0x10 (32 B)
    pub resolution_spec_hash: [u8; 32], // +0x30 (32 B)
    pub evidence_hash: [u8; 32],        // +0x50 (32 B)
    pub attestation_ts_s: i64,          // +0x70 (8 B)
    pub outcome_bps: u16,               // +0x78 (2 B): 0 = NO, 5000 = VOID_50_50, 10000 = YES
}

const _: () = {
    assert!(core::mem::size_of::<DcrAttestationMessage>() == DCR_ATTESTATION_MSG_LEN);
};

impl DcrAttestationMessage {
    #[inline(never)]
    pub fn decode(bytes: &[u8]) -> MeridianResult<Self> {
        if bytes.len() != DCR_ATTESTATION_MSG_LEN {
            return Err(MeridianError::InvalidEd25519Attestation);
        }
        // SAFETY: `bytes.len() == DCR_ATTESTATION_MSG_LEN == size_of::<DcrAttestationMessage>()`,
        // and `DcrAttestationMessage` is `#[repr(C, packed)]` + `Copy` with all integer/byte fields.
        let mut msg = unsafe { core::ptr::read_unaligned(bytes.as_ptr() as *const Self) };
        msg.attestation_ts_s = i64::from_le(msg.attestation_ts_s);
        msg.outcome_bps = u16::from_le(msg.outcome_bps);
        if msg.domain != *DCR_DOMAIN_PREFIX {
            return Err(MeridianError::InvalidEd25519Attestation);
        }
        if msg.outcome_bps != 0 && msg.outcome_bps != 5_000 && msg.outcome_bps != 10_000 {
            return Err(MeridianError::InvalidEd25519Attestation);
        }
        Ok(msg)
    }

    #[inline(never)]
    pub fn encode(&self) -> [u8; DCR_ATTESTATION_MSG_LEN] {
        let mut msg = *self;
        msg.attestation_ts_s = self.attestation_ts_s.to_le();
        msg.outcome_bps = self.outcome_bps.to_le();
        let mut out = [0u8; DCR_ATTESTATION_MSG_LEN];
        // SAFETY: `out.len() == DCR_ATTESTATION_MSG_LEN == size_of::<DcrAttestationMessage>()`.
        unsafe {
            core::ptr::write_unaligned(out.as_mut_ptr() as *mut Self, msg);
        }
        out
    }
}

/// 14-byte signature offset entry inside Solana's `Ed25519SigVerify` instruction.
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct Ed25519SignatureOffsets {
    pub signature_offset: u16,
    pub signature_instruction_index: u16,
    pub public_key_offset: u16,
    pub public_key_instruction_index: u16,
    pub message_data_offset: u16,
    pub message_data_size: u16,
    pub message_instruction_index: u16,
}

const _: () = {
    assert!(core::mem::size_of::<Ed25519SignatureOffsets>() == 14);
};

// ============================================================================
// WIRE PAYLOAD STRUCTS FOR ALL 18 OPCODES (`0x00..0x43`)
// ============================================================================

/// Opcode `0x00`: `InitGlobalConfig` (`248 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitGlobalArgs {
    pub usdc_mint: [u8; 32],
    pub jitosol_mint: [u8; 32],
    pub jito_stake_pool: [u8; 32],
    pub insurance_vault: [u8; 32],
    pub pyth_lazer_storage: [u8; 32],
    pub dcr_council_merkle_root: [u8; 32],
    pub group_spot_micro_usdc: [u64; 3],
    pub group_maint_radius_bps: [u16; 3],
    pub group_init_radius_bps: [u16; 3],
    pub sol_lazer_feed_id: u32,
    pub sol_maint_weight_bps: u16,
    pub sol_init_weight_bps: u16,
    pub jitosol_maint_weight_bps: u16,
    pub jitosol_init_weight_bps: u16,
    pub tee_quorum_threshold: u8,
    pub bump: u8,
    pub _pad: [u8; 6],
}

const _: () = {
    assert!(core::mem::size_of::<InitGlobalArgs>() == 248);
};

/// Opcode `0x01`: `InitMarketAndSlab` (`96 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitMarketArgs {
    pub market_id: u16,
    pub instrument_kind: u8,
    pub risk_group_id: u8,
    pub resolution_kind: u8,
    pub comparison_op: u8,
    pub bump: u8,
    pub vault_bump: u8,
    pub slab_bump: u8,
    pub _pad0: [u8; 3],
    pub pyth_lazer_feed_id: u32,
    pub base_taker_fee_bps: u16,
    pub base_maker_rebate_bps: i16,
    pub amm_f_base_bps: u16,
    pub init_mark_prob_or_price_bps: u16,
    pub lot_size_micro_usdc: u64,
    pub expiry_ts_s: i64,
    pub parametric_strike_micro_usdc: u64,
    pub amm_initial_l_lots: u64,
    pub init_d_eff_micro_usdc: u64,
    pub resolution_spec_hash: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<InitMarketArgs>() == 96);
};

/// Single feed entry inside a Pyth Lazer update.
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LazerFeedEntry {
    pub feed_id: u32,
    pub price_micro_usdc: u64,
    pub conf_bps: u16,
}

const _: () = {
    assert!(core::mem::size_of::<LazerFeedEntry>() == 14);
};

/// Opcode `0x02`: `SyncPythLazerAndJito` header (`2 bytes` minimum, optionally followed by inline feed params)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SyncLazerArgs {
    pub feed_count: u8,
    pub ed25519_ix_idx: u8,
}

const _: () = {
    assert!(core::mem::size_of::<SyncLazerArgs>() == 2);
};

/// Opcode `0x03`: `SettleParametricMarket` (`1 byte` minimum)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SettleParametricArgs {
    pub ed25519_ix_idx: u8,
}

const _: () = {
    assert!(core::mem::size_of::<SettleParametricArgs>() == 1);
};

/// Opcode `0x05`: `InitOrFundLiquidityVault` (`20 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitOrFundVaultArgs {
    pub vault_kind: u8,
    pub bump: u8,
    pub market_id: u16,
    pub max_single_market_cap_bps: u16,
    pub max_group_cap_bps: u16,
    pub max_utilization_bps: u16,
    pub cooldown_seconds: u16,
    pub deposit_amount_micro_usdc: u64,
}

const _: () = {
    assert!(core::mem::size_of::<InitOrFundVaultArgs>() == 20);
};

/// Opcode `0x10`: `CancelOrder` (`10 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CancelOrderArgs {
    pub order_slot_idx: u16,
    pub order_id: u64,
}

const _: () = {
    assert!(core::mem::size_of::<CancelOrderArgs>() == 10);
};

/// Opcode `0x11`: `CancelUpToTick` (`4 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CancelUpToArgs {
    pub is_bid: u8,
    pub limit_tick_bps: u16,
    pub max_cancels: u8,
}

const _: () = {
    assert!(core::mem::size_of::<CancelUpToArgs>() == 4);
};

/// Opcode `0x12`: `ReduceOrderQty` (`10 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ReduceOrderArgs {
    pub order_slot_idx: u16,
    pub new_qty_lots: u64,
}

const _: () = {
    assert!(core::mem::size_of::<ReduceOrderArgs>() == 10);
};

/// Opcode `0x20`: `LiquidatePartialSpan` (`9 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LiquidateArgs {
    pub target_group: u8,
    pub max_lots: u64,
}

const _: () = {
    assert!(core::mem::size_of::<LiquidateArgs>() == 9);
};

/// Opcode `0x21`: `SubmitDcrFastTrack` (`35 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct DcrProposeArgs {
    pub outcome_bps: u16,
    pub ed25519_ix_idx: u8,
    pub evidence_hash: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<DcrProposeArgs>() == 35);
};

/// Opcode `0x22`: `ChallengeDcrProposal` (`2 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct DcrChallengeArgs {
    pub counter_outcome_bps: u16,
}

const _: () = {
    assert!(core::mem::size_of::<DcrChallengeArgs>() == 2);
};

/// Opcode `0x23`: `FinalizeDcrResolution` (`2 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FinalizeDcrArgs {
    pub mode: u8,
    pub ed25519_ix_idx: u8,
}

const _: () = {
    assert!(core::mem::size_of::<FinalizeDcrArgs>() == 2);
};

/// Opcode `0x24`: `LiquidateCollarStop` (`10 bytes`, `Kill-Shot #4`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct LiquidateCollarStopArgs {
    pub outcome_slot_idx: u8, // 0..MAX_OUTCOME_SLOTS, or 0xFF = auto-find first breached collar slot
    pub _pad: u8,
    pub max_lots: u64, // 0 = unwind entire breached collar slot
}

const _: () = {
    assert!(core::mem::size_of::<LiquidateCollarStopArgs>() == 10);
};

/// Opcode `0x30`: `PlaceMakerOrder` (`22 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct PlaceMakerArgs {
    pub side: u8,       // 1 = Buy, 0 = Sell
    pub is_no: u8,      // 1 = NO outcome (involution 10000 - price_bps), 0 = YES / Perp
    pub price_bps: u16, // 1..=9999 bps for outcomes, or global tick offset for perps
    pub qty_lots: u64,
    pub client_id: u64,
    pub flags: u8, // ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED
    pub peg_or_ttl: i8,
}

const _: () = {
    assert!(core::mem::size_of::<PlaceMakerArgs>() == 22);
};

/// Opcode `0x31`: `ProvidePmAmmLiquidity` (`9 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct PmAmmLpArgs {
    pub is_deposit: u8,
    pub share_amount: u64,
}

const _: () = {
    assert!(core::mem::size_of::<PmAmmLpArgs>() == 9);
};

/// Opcode `0x32`: `OpenTranchedCollar` (`12 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct TranchedCollarArgs {
    pub lots: u64,
    pub floor_bps: u16,
    pub limit_price_bps: u16,
}

const _: () = {
    assert!(core::mem::size_of::<TranchedCollarArgs>() == 12);
};

/// Opcode `0x40`: `ExecuteHybridTrade` (`13 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct HybridTradeArgs {
    pub side: u8,             // 1 = Buy, 0 = Sell
    pub is_no: u8,            // 1 = NO outcome, 0 = YES / Perp
    pub limit_price_bps: u16, // 1..=9999 bps (in the requested outcome's price space)
    pub max_lots: u64,
    pub tif: u8, // TIF_* constant
}

const _: () = {
    assert!(core::mem::size_of::<HybridTradeArgs>() == 13);
};

/// Opcode `0x41`: `BatchUpdateMarket` header (`3 bytes` + packed sub-payloads)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct BatchUpdateHeader {
    pub n_cancels: u8,
    pub n_posts: u8,
    pub n_takes: u8,
}

const _: () = {
    assert!(core::mem::size_of::<BatchUpdateHeader>() == 3);
};

/// Opcode `0x42`: `DepositOrWithdrawMargin` (`10 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CollateralArgs {
    pub is_deposit: u8,
    pub asset_id: u8, // 0 = USDC, 1 = SOL, 2 = JitoSOL
    pub amount: u64,
}

const _: () = {
    assert!(core::mem::size_of::<CollateralArgs>() == 10);
};

/// Opcode `0x43`: `RedeemResolvedOutcome` (`2 bytes`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RedeemArgs {
    pub market_id: u16,
}

const _: () = {
    assert!(core::mem::size_of::<RedeemArgs>() == 2);
};

/// Opcode `0x44`: `SettleContingentPerp` (`2 bytes`, `Kill-Shot #1`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SettleContingentPerpArgs {
    pub contingent_market_id: u16,
}

const _: () = {
    assert!(core::mem::size_of::<SettleContingentPerpArgs>() == 2);
};

/// Opcode `0x45`: `ConvertNegRiskSimplex` (`19 bytes`, `Invention #2`)
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ConvertNegRiskSimplexArgs {
    pub simplex_group_id: u16,
    pub n_outcomes: u8,
    pub max_q_lots: u64,
    pub min_surplus_micro_usdc: u64,
}

const _: () = {
    assert!(core::mem::size_of::<ConvertNegRiskSimplexArgs>() == 19);
};

/// Execution modes for Opcode `0x46` (`AtomicPairFlow`, `Gate 5 Invention #6A`).
pub const PAIR_MODE_EXACT_FOK: u8 = 0;
pub const PAIR_MODE_PROPORTIONAL_FLOW: u8 = 1;
pub const PAIR_MODE_BILATERAL_FLOW_CROSS: u8 = 2;

/// Flags for Opcode `0x46` (`AtomicPairFlow`).
pub const PAIR_FLAG_ENFORCE_NET_LIMIT: u8 = 1 << 0;
pub const PAIR_FLAG_STOP_ON_MISSING_MAKER: u8 = 1 << 1; // valid ONLY for mode == 1
pub const PAIR_VALID_FLAGS_MASK: u8 = PAIR_FLAG_ENFORCE_NET_LIMIT | PAIR_FLAG_STOP_ON_MISSING_MAKER;

/// Opcode `0x46`: `AtomicPairFlow` (`42 bytes` exact, `43 B` with opcode).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct AtomicPairFlowArgs {
    pub mode: u8,                            // +0x00 (1 B): 0, 1, or 2
    pub flags: u8,   // +0x01 (1 B): bit0=ENFORCE_NET_LIMIT, bit1=STOP_ON_MISSING_MAKER
    pub side_a: u8,  // +0x02 (1 B): 1 = Buy, 0 = Sell
    pub is_no_a: u8, // +0x03 (1 B): 1 = NO, 0 = YES/Perp
    pub limit_price_a_bps: u16, // +0x04 (2 B): 1..=9999 bps (Binary) or slab tick offset (Perp)
    pub side_b: u8,  // +0x06 (1 B): 1 = Buy, 0 = Sell
    pub is_no_b: u8, // +0x07 (1 B): 1 = NO, 0 = YES/Perp
    pub limit_price_b_bps: u16, // +0x08 (2 B): 1..=9999 bps (Binary) or slab tick offset (Perp)
    pub ratio_a: u32, // +0x0A (4 B): >= 1 lots of Leg A per bundle
    pub ratio_b: u32, // +0x0E (4 B): >= 1 lots of Leg B per bundle
    pub min_bundles: u64, // +0x12 (8 B): >= 1 (must == max_bundles for mode 0 & mode 2)
    pub max_bundles: u64, // +0x1A (8 B): >= min_bundles
    pub max_net_debit_per_bundle_micro: i64, // +0x22 (8 B): signed micro-USDC/bundle (0 if bit0 == 0)
}

const _: () = {
    assert!(core::mem::size_of::<AtomicPairFlowArgs>() == 42);
};

/// Action discriminators for Opcode `0x47` (`ManageMicroSlab`, `Gate 5 Invention #7` + V6.2).
pub const MICRO_ACTION_GRADUATE: u8 = 0;
pub const MICRO_ACTION_CLAIM_CREATOR_FEES: u8 = 1;
pub const MICRO_ACTION_RECLAIM_BOND: u8 = 2;
pub const MICRO_ACTION_CHECKPOINT: u8 = 3;
pub const MICRO_ACTION_SETTLE_ISOLATED_PNL: u8 = 4;
pub const MICRO_ACTION_ISO_DELEVERAGE: u8 = 5;
pub const MICRO_ACTION_TOPUP_BOND: u8 = 6;
pub const MICRO_ACTION_EMERGENCY_VOID: u8 = 7;
pub const MICRO_ACTION_RELEASE_FUNDING_CHILD: u8 = 8;

/// Opcode `0x47`: `ManageMicroSlab` (`16 bytes` exact, `17 B` with opcode).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ManageMicroSlabArgs {
    pub action: u8,
    pub _pad: [u8; 7],
    pub amount_micro_usdc: u64,
}

impl ManageMicroSlabArgs {
    /// Ed25519 precompile instruction index inside `Sysvar1nstructions` for `0x47:0` (`MICRO_ACTION_GRADUATE`).
    #[inline(always)]
    pub const fn grad_ed25519_ix_idx(&self) -> u8 {
        self._pad[0]
    }

    /// TEE-attested effective trader dispersion `N_eff` in `1e-2` fixed-point units (`1_000 == 10.00`).
    #[inline(always)]
    pub const fn grad_n_eff_e2(&self) -> u32 {
        u32::from_le_bytes([self._pad[2], self._pad[3], self._pad[4], self._pad[5]])
    }

    /// Construct a `0x47:0` (`MICRO_ACTION_GRADUATE`) payload carrying the Ed25519 instruction index,
    /// TEE-attested `n_eff_e2` (`1_000 == 10.00`), and attestation timestamp `as_of_ts_s`.
    #[inline(always)]
    pub const fn with_grad_dispersion(ed25519_ix_idx: u8, n_eff_e2: u32, as_of_ts_s: i64) -> Self {
        let n_le = n_eff_e2.to_le_bytes();
        let ts_u64 = if as_of_ts_s > 0 {
            as_of_ts_s as u64
        } else {
            0
        };
        Self {
            action: MICRO_ACTION_GRADUATE,
            _pad: [ed25519_ix_idx, 1, n_le[0], n_le[1], n_le[2], n_le[3], 0],
            amount_micro_usdc: ts_u64,
        }
    }
}

const _: () = {
    assert!(core::mem::size_of::<ManageMicroSlabArgs>() == 16);
};

// ============================================================================
// PHASE 1 / 2 / 3 WIRE PAYLOAD STRUCTS (`0x04`, `0x06..0x09`, `0x13..0x14`,
// `0x33..0x34`, `0x48..0x4A`, & `0x05` Vault Withdraw Extension)
// ============================================================================

/// Optional 8-byte trailing extension appended to `InitOrFundVaultArgs` (`0x05`, `28 B` payload)
/// to withdraw LP shares from `BackstopMlpVault` or `JuniorTailVault` (`P0-3`).
/// `VaultWithdrawExt::is_withdraw` modes on Opcode `0x05`.
pub const VAULT_EXT_DEPOSIT: u8 = 0;
pub const VAULT_EXT_WITHDRAW: u8 = 1;
/// Admin-only epoch-safe share reset when a vault is wiped out (`total_equity == 0 && total_lp_shares > 0`).
pub const VAULT_EXT_RESET_WIPED_SHARES: u8 = 2;

#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct VaultWithdrawExt {
    pub is_withdraw: u8, // 0 = deposit with LP minting, 1 = withdraw LP shares, 2 = admin reset wiped vault shares
    pub _pad: [u8; 7],
}

const _: () = {
    assert!(core::mem::size_of::<VaultWithdrawExt>() == 8);
};

/// Governance actions for Opcode `0x04` (`UpdateGlobalConfig`).
pub const GOV_ACTION_PROPOSE_TEE_SIGNER: u8 = 0;
pub const GOV_ACTION_PROPOSE_COUNCIL_ROOT: u8 = 1;
pub const GOV_ACTION_PROPOSE_ADMIN_TRANSFER: u8 = 2;
pub const GOV_ACTION_EXECUTE_TIMELOCK: u8 = 3;
pub const GOV_ACTION_CANCEL_TIMELOCK: u8 = 4;
pub const GOV_ACTION_ACCEPT_ADMIN: u8 = 5;
pub const GOV_ACTION_TOGGLE_PAUSE: u8 = 6;
pub const GOV_ACTION_SWEEP_PROTOCOL_FEES: u8 = 7;
pub const GOV_ACTION_ENABLE_DOLLAR_SCALE: u8 = 8;
pub const GOV_ACTION_PROPOSE_TEE_QUORUM: u8 = 9;
pub const GOV_ACTION_SET_BAM_ACE_CONFIG: u8 = 10;

/// Opcode `0x04`: `UpdateGlobalConfig` (`48 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct UpdateGlobalConfigArgs {
    pub action: u8,
    pub slot_idx: u8,
    pub u8_arg: u8,
    pub timelock_bump: u8,
    pub _pad: [u8; 4],
    pub amount_or_delay: u64,
    pub pubkey_arg: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<UpdateGlobalConfigArgs>() == 48);
};

/// Opcode `0x06`: `InitHyperSimplexMarket` (`88 bytes` base + optional `n_outcomes * 16 B` strikes `[lo: u64, hi: u64]`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitHyperSimplexArgs {
    pub event_id: u32,
    pub pyth_lazer_feed_id: u32,
    pub n_outcomes: u8,
    pub resolution_kind: u8,
    pub risk_group_id: u8,
    pub bump: u8,
    pub taker_fee_bps: u16,
    pub lp_fee_share_bps: u16,
    pub expiry_ts_s: i64,
    pub initial_b_micro: u64,
    pub initial_subsidy_micro: u64,
    pub creator_bond_micro: u64,
    pub creator_subaccount_id: u16,
    pub flags: u8,
    pub _pad: [u8; 5],
    pub resolution_spec_hash: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<InitHyperSimplexArgs>() == 88);
};

/// Opcode `0x07`: `InitCompactBinaryMarket` (`104 bytes` exact).
/// When `hyper_event_id == 0`: creates standalone 1-tx binary market + `CompactBinarySlab` (`9,264 B`).
/// When `hyper_event_id != 0`: promotes `outcome_idx` of `HyperSimplexMarket` to a `CompactBinarySlab`.
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitCompactBinaryArgs {
    pub market_id: u16,
    pub risk_group_id: u8,
    pub resolution_kind: u8,
    pub comparison_op: u8,
    pub market_bump: u8,
    pub slab_bump: u8,
    pub outcome_idx: u8,
    pub hyper_event_id: u32,
    pub pyth_lazer_feed_id: u32,
    pub base_taker_fee_bps: u16,
    pub base_maker_rebate_bps: i16,
    pub init_mark_prob_bps: u16,
    pub creator_subaccount_id: u16,
    pub expiry_ts_s: i64,
    pub parametric_strike_micro_usdc: u64,
    pub upper_strike_micro_usdc: u64,
    pub bond_micro_usdc: u64,
    pub amm_initial_l_lots: u64,
    pub resolution_spec_hash: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<InitCompactBinaryArgs>() == 96);
};

/// Actions for Opcode `0x08` (`ResolveOrEliminateHyperSimplex`).
pub const HYPER_RESOLVE_PYTH_RANGE: u8 = 0;
pub const HYPER_RESOLVE_DCR_PROPOSE: u8 = 1;
pub const HYPER_RESOLVE_DCR_CHALLENGE: u8 = 2;
pub const HYPER_RESOLVE_DCR_FINALIZE: u8 = 3;
pub const HYPER_RESOLVE_ELIMINATE_OUTCOME: u8 = 4;
pub const HYPER_RESOLVE_EMERGENCY_VOID: u8 = 5;

/// Opcode `0x08`: `ResolveOrEliminateHyperSimplex` (`48 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ResolveHyperSimplexArgs {
    pub action: u8,
    pub outcome_idx: u8,
    pub ed25519_ix_idx: u8,
    pub mode: u8,
    pub _pad: [u8; 4],
    pub spot_or_extra: u64,
    pub evidence_hash: [u8; 32],
}

const _: () = {
    assert!(core::mem::size_of::<ResolveHyperSimplexArgs>() == 48);
};

/// Targets for Opcode `0x09` (`CloseAccountRent`).
pub const CLOSE_TARGET_MARKET_AND_SLAB: u8 = 0;
pub const CLOSE_TARGET_COMPACT_SLAB: u8 = 1;
pub const CLOSE_TARGET_LP_POSITION: u8 = 2;
pub const CLOSE_TARGET_MARGIN_ACCOUNT: u8 = 3;
pub const CLOSE_TARGET_HYPER_MARKET: u8 = 4;
pub const CLOSE_TARGET_HYPER_POSITION: u8 = 5;
pub const CLOSE_TARGET_OPTION_SERIES: u8 = 6;
pub const CLOSE_TARGET_WITHDRAW_TICKET: u8 = 7;
pub const CLOSE_TARGET_COLLATERAL_EXT: u8 = 8;

/// Opcode `0x09`: `CloseAccountRent` (`8 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CloseAccountArgs {
    pub target_kind: u8,
    pub outcome_idx: u8,
    pub market_id: u16,
    pub event_id: u32,
}

const _: () = {
    assert!(core::mem::size_of::<CloseAccountArgs>() == 8);
};

/// Opcode `0x13`: `SweepEvictedOrphans` (`4 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SweepOrphansArgs {
    pub max_sweeps: u8,
    pub _pad: [u8; 3],
}

const _: () = {
    assert!(core::mem::size_of::<SweepOrphansArgs>() == 4);
};

/// Opcode `0x14`: `CancelCompactSlabOrder` (`10 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CancelCompactOrderArgs {
    pub order_slot_idx: u16,
    pub order_id: u64,
}

const _: () = {
    assert!(core::mem::size_of::<CancelCompactOrderArgs>() == 10);
};

/// Opcode `0x33`: `PlaceCompactSlabOrder` (`20 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct PlaceCompactOrderArgs {
    pub side: u8,        // 1 = Buy, 0 = Sell
    pub is_no: u8,       // 1 = NO, 0 = YES
    pub price_cents: u8, // 1..=99
    pub flags: u8,       // ORDER_FLAG_POST_ONLY
    pub qty_lots: u64,
    pub client_id: u64,
}

const _: () = {
    assert!(core::mem::size_of::<PlaceCompactOrderArgs>() == 20);
};

/// Opcode `0x34`: `ManageHyperSimplexLiquidity` (`16 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct HyperSimplexLpArgs {
    pub is_deposit: u8, // 1 = zero-dilution LP deposit, 0 = provably safe LP withdraw
    pub pos_bump: u8,
    pub subaccount_id: u16,
    pub _pad: [u8; 4],
    pub share_amount: u64,
}

const _: () = {
    assert!(core::mem::size_of::<HyperSimplexLpArgs>() == 16);
};

/// Opcode `0x48`: `ExecuteHyperSimplexTrade` (`24 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct HyperSimplexTradeArgs {
    pub outcome_idx: u8,
    pub side: u8,  // 1 = Buy, 0 = Sell
    pub is_no: u8, // 1 = NO_i (O(1) + auto-NegRisk merge), 0 = YES_i
    pub pos_bump: u8,
    pub subaccount_id: u16,
    pub max_slippage_bps: u16,
    pub qty_micro: u64,
    pub limit_usdc_micro: u64, // max cost on buy (0 = no cap), min payout on sell
}

const _: () = {
    assert!(core::mem::size_of::<HyperSimplexTradeArgs>() == 24);
};

/// Opcode `0x49`: `RedeemHyperSimplexPosition` (`8 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RedeemHyperSimplexArgs {
    pub event_id: u32,
    pub subaccount_id: u16,
    pub _pad: [u8; 2],
}

const _: () = {
    assert!(core::mem::size_of::<RedeemHyperSimplexArgs>() == 8);
};

/// Opcode `0x4A`: `ExecuteCompactSlabTrade` (`12 bytes` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CompactSlabTradeArgs {
    pub side: u8,              // 1 = Buy, 0 = Sell
    pub is_no: u8,             // 1 = NO, 0 = YES
    pub limit_price_cents: u8, // 1..=99
    pub tif: u8,               // TIF_IMMEDIATE_OR_CANCEL / TIF_FILL_OR_KILL
    pub max_lots: u64,
}

const _: () = {
    assert!(core::mem::size_of::<CompactSlabTradeArgs>() == 12);
};

/// Safely decode a `#[repr(C, packed)]` Copy payload struct from an unaligned instruction slice.
#[inline(always)]
pub fn decode_packed<T: Copy>(payload: &[u8]) -> MeridianResult<T> {
    let sz = core::mem::size_of::<T>();
    if payload.len() < sz {
        return Err(MeridianError::PayloadTooShort);
    }
    // SAFETY: `payload.len() >= size_of::<T>()`, `T` is `#[repr(C, packed)]` + `Copy` with all
    // integer/byte array fields, so `read_unaligned` is unconditionally valid and alignment-safe.
    let val = unsafe { core::ptr::read_unaligned(payload.as_ptr() as *const T) };
    Ok(val)
}

/// Encode a `#[repr(C, packed)]` struct prefixed by its 1-byte `InstructionOpcode` into `out`.
#[inline(always)]
pub fn encode_instruction_with_opcode<T: Copy>(
    opcode: InstructionOpcode,
    args: &T,
    out: &mut [u8],
) -> MeridianResult<usize> {
    let sz = core::mem::size_of::<T>();
    if out.len() < 1 + sz {
        return Err(MeridianError::PayloadTooShort);
    }
    if let Some(first) = out.first_mut() {
        *first = opcode as u8;
    }
    // SAFETY: `out.len() >= 1 + sz`, so `out[1..1+sz]` is valid and writable for `sz` bytes.
    unsafe {
        core::ptr::copy_nonoverlapping(args as *const T as *const u8, out.as_mut_ptr().add(1), sz);
    }
    Ok(1 + sz)
}

/// Parse the 1-byte `InstructionOpcode` discriminator from `ix_data[0]`.
#[inline(always)]
pub fn parse_opcode(ix_data: &[u8]) -> MeridianResult<(InstructionOpcode, &[u8])> {
    let Some((&first, rest)) = ix_data.split_first() else {
        return Err(MeridianError::PayloadTooShort);
    };
    let op = match first {
        0x00 => InstructionOpcode::InitGlobalConfig,
        0x01 => InstructionOpcode::InitMarketAndSlab,
        0x02 => InstructionOpcode::SyncPythLazerAndJito,
        0x03 => InstructionOpcode::SettleParametricMarket,
        0x04 => InstructionOpcode::UpdateGlobalConfig,
        0x05 => InstructionOpcode::InitOrFundLiquidityVault,
        0x06 => InstructionOpcode::InitHyperSimplexMarket,
        0x07 => InstructionOpcode::InitCompactBinaryMarket,
        0x08 => InstructionOpcode::ResolveOrEliminateHyperSimplex,
        0x09 => InstructionOpcode::CloseAccountRent,
        0x0A => InstructionOpcode::InitOptionSeries,
        0x0B => InstructionOpcode::InitTrancheVault,
        0x0C => InstructionOpcode::InitRiskLedgerOrCluster,
        0x10 => InstructionOpcode::CancelOrder,
        0x11 => InstructionOpcode::CancelUpToTick,
        0x12 => InstructionOpcode::ReduceOrderQty,
        0x13 => InstructionOpcode::SweepEvictedOrphans,
        0x14 => InstructionOpcode::CancelCompactSlabOrder,
        0x15 => InstructionOpcode::MarkOrExpireOptionSeries,
        0x20 => InstructionOpcode::LiquidatePartialSpan,
        0x21 => InstructionOpcode::SubmitDcrFastTrack,
        0x22 => InstructionOpcode::ChallengeDcrProposal,
        0x23 => InstructionOpcode::FinalizeDcrResolution,
        0x24 => InstructionOpcode::LiquidateCollarStop,
        0x25 => InstructionOpcode::ExecuteSafetyWaterfall,
        0x30 => InstructionOpcode::PlaceMakerOrder,
        0x31 => InstructionOpcode::ProvidePmAmmLiquidity,
        0x32 => InstructionOpcode::OpenTranchedCollar,
        0x33 => InstructionOpcode::PlaceCompactSlabOrder,
        0x34 => InstructionOpcode::ManageHyperSimplexLiquidity,
        0x35 => InstructionOpcode::ManageTrancheVault,
        0x40 => InstructionOpcode::ExecuteHybridTrade,
        0x41 => InstructionOpcode::BatchUpdateMarket,
        0x42 => InstructionOpcode::DepositOrWithdrawMargin,
        0x43 => InstructionOpcode::RedeemResolvedOutcome,
        0x44 => InstructionOpcode::SettleContingentPerp,
        0x45 => InstructionOpcode::ConvertNegRiskSimplex,
        0x46 => InstructionOpcode::AtomicPairFlow,
        0x47 => InstructionOpcode::ManageMicroSlab,
        0x48 => InstructionOpcode::ExecuteHyperSimplexTrade,
        0x49 => InstructionOpcode::RedeemHyperSimplexPosition,
        0x4A => InstructionOpcode::ExecuteCompactSlabTrade,
        0x4B => InstructionOpcode::ManageCollateralExt,
        0x4C => InstructionOpcode::TradeOrSettleOptionSeries,
        _ => return Err(MeridianError::InvalidOpcode),
    };
    Ok((op, rest))
}

pub use crate::stage2_payloads::*;
