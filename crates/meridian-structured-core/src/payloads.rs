//! Wire opcodes (`0x80..=0x90`, `0x87` unused), packed `#[repr(C, packed)]` instruction arguments,
//! and bilateral Ed25519 Maker RFQ message codec (`StructuredRfqQuoteMsg`, 184 B).

use crate::error::{StructuredError, StructuredResult};

/// Canonical 16-byte domain prefix for bilateral Ed25519 Maker RFQ quotes.
pub const RFQ_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_RFQ_V1\0";

/// Sentinel instruction index indicating no Ed25519 signature instruction is present.
pub const NO_ED25519_IX: u8 = 0xFF;

/// Self-instruction index inside Solana `Ed25519SigVerify` precompile entries.
pub const SELF_INSTRUCTION_INDEX: u16 = 0xFFFF;

/// Instruction opcodes `0x80..=0x90` (`0x87` unused) for `meridian-structured`.
#[repr(u8)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub enum StructuredOpcode {
    InitOpAmmPool = 0x80,
    CreateStructuredSeries = 0x81,
    MintStructuredNote = 0x82,
    ObserveAutocallOrBreaker = 0x83,
    RequestNoteExitNotice = 0x84,
    RedeemStructuredNote = 0x85,
    UpdateOpAmmPool = 0x86,
    InitFairGenesisAuction = 0x88,
    CommitGenesisBid = 0x89,
    CancelGenesisBid = 0x8A,
    FinalizeP1VrfClose = 0x8B,
    ChallengeTeeSettlement = 0x8C,
    RevealAndClearGenesisBatch = 0x8D,
    EarlySellGenesisAllocation = 0x8E,
    ClaimVestedGenesisTokens = 0x8F,
    ClaimTeeBond = 0x90,
}

impl StructuredOpcode {
    #[inline]
    pub const fn from_u8(v: u8) -> Option<Self> {
        match v {
            0x80 => Some(Self::InitOpAmmPool),
            0x81 => Some(Self::CreateStructuredSeries),
            0x82 => Some(Self::MintStructuredNote),
            0x83 => Some(Self::ObserveAutocallOrBreaker),
            0x84 => Some(Self::RequestNoteExitNotice),
            0x85 => Some(Self::RedeemStructuredNote),
            0x86 => Some(Self::UpdateOpAmmPool),
            0x88 => Some(Self::InitFairGenesisAuction),
            0x89 => Some(Self::CommitGenesisBid),
            0x8A => Some(Self::CancelGenesisBid),
            0x8B => Some(Self::FinalizeP1VrfClose),
            0x8C => Some(Self::ChallengeTeeSettlement),
            0x8D => Some(Self::RevealAndClearGenesisBatch),
            0x8E => Some(Self::EarlySellGenesisAllocation),
            0x8F => Some(Self::ClaimVestedGenesisTokens),
            0x90 => Some(Self::ClaimTeeBond),
            _ => None,
        }
    }
}

/// Safely decode a `#[repr(C, packed)]` `Copy` struct from an unaligned instruction payload slice.
#[inline]
pub fn read_packed<T: Copy>(bytes: &[u8]) -> StructuredResult<T> {
    let sz = core::mem::size_of::<T>();
    if bytes.len() < sz {
        return Err(StructuredError::PayloadTooShort);
    }
    // SAFETY: `bytes.len() >= size_of::<T>()` is checked above; `read_unaligned` handles
    // arbitrary alignment on packed structs.
    Ok(unsafe { core::ptr::read_unaligned(bytes.as_ptr() as *const T) })
}

/// `0x80 InitOpAmmPool` packed payload (`128 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitOpAmmPoolArgs {
    pub pool_id: u16,
    pub risk_group_id: u8,
    pub bump: u8,
    pub min_digital_cliff_tau_min: u8,
    pub _pad: [u8; 3],
    pub e_mlp_micro: u64,
    pub svi_a_q64: i128,
    pub svi_b_q64: i128,
    pub svi_rho_q64: i128,
    pub svi_m_q64: i128,
    pub svi_sigma_q64: i128,
    pub rf_rate_q64: i128,
    pub q_yield_q64: i128,
}

/// `0x81 CreateStructuredSeries` packed header (`64 B`, followed by `leg_count * 32 B` `StructuredLegDesc`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CreateSeriesArgs {
    pub series_id: u64,
    pub template_kind: u8,
    pub series_type: u8,
    pub leg_count: u8,
    pub risk_group_id: u8,
    pub bump: u8,
    pub auth_bump: u8,
    pub mint_bump: u8,
    pub obs_count: u8,
    pub expiry_ts_s: i64,
    pub cliff_vest_s: i64,
    pub strike_price_micro: u64,
    pub barrier_ki_micro: u64,
    pub coupon_bps: u32,
    pub pyth_lazer_feed_id: u32,
    pub seed_usdc_micro: u64,
}

/// `0x82 MintStructuredNote` packed payload (`48 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct MintNoteArgs {
    pub shares_to_mint: u64,
    pub max_total_debit_micro: u64,
    pub lazer_ed25519_ix: u8,
    pub rfq_ed25519_ix: u8,
    pub use_rfq: u8,
    pub receipt_bump: u8,
    pub _pad: [u8; 4],
    pub rfq_nonce: u64,
    pub rfq_expiry_ts_s: i64,
    pub rfq_quote_spread_micro: u64,
}

/// `0x83 ObserveAutocallOrBreaker` packed payload (`16 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ObserveArgs {
    pub lazer_ed25519_ix: u8,
    pub action: u8, // 0 = Autocall observation, 1 = mBASIS 8h funding breaker check
    pub _pad: [u8; 6],
    pub funding_apr_bps: i64,
}

/// `0x84 RequestNoteExitNotice` packed payload (`8 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ExitNoticeArgs {
    pub shares: u64,
}

/// `0x85 RedeemStructuredNote` packed payload (`16 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RedeemNoteArgs {
    pub shares: u64,
    pub instant_exit: u8,
    pub lazer_ed25519_ix: u8,
    pub _pad: [u8; 6],
}

/// Optional trailing 8-byte progressive TVL cap extension appended to `0x80 InitOpAmmPool`
/// (`136 B` payload) or `0x86 UpdateOpAmmPool` (`136 B` for cap update, `144 B` to also sync
/// `active_underwritten_principal_micro`). Preserves 100% backward compatibility with `128 B` payloads.
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct OpAmmPoolTvlCapExt {
    pub max_pool_tvl_cap_micro: u64,
}

/// `0x86 UpdateOpAmmPool` packed payload (`128 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct UpdateOpAmmArgs {
    pub svi_a_q64: i128,
    pub svi_b_q64: i128,
    pub svi_rho_q64: i128,
    pub svi_m_q64: i128,
    pub svi_sigma_q64: i128,
    pub rf_rate_q64: i128,
    pub q_yield_q64: i128,
    pub e_mlp_micro: u64,
    pub is_paused: u8,
    pub min_digital_cliff_tau_min: u8,
    pub _pad: [u8; 6],
}

/// `0x88 InitFairGenesisAuction` packed payload (`104 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct InitGenesisArgs {
    pub auction_id: u64,
    pub target_kind: u8,
    pub bump: u8,
    pub auth_bump: u8,
    pub _pad: [u8; 5],
    pub total_supply_lots: u64,
    pub anchor_floor_price_micro: u64,
    pub organic_quorum_micro: u64,
    pub max_bid_usdc_micro: u64,
    pub min_slot_delay: u64,
    pub vest_slots: u64,
    pub tee_bond_micro: u64,
    pub target_mint_or_market: [u8; 32],
}

/// `0x89 CommitGenesisBid` packed payload (`48 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CommitBidArgs {
    pub bid_seq: u32,
    pub receipt_bump: u8,
    pub _pad: [u8; 3],
    pub escrow_usdc_micro: u64,
    pub bid_commit: [u8; 32],
}

/// `0x8A CancelGenesisBid` packed payload (`4 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct CancelBidArgs {
    pub bid_seq: u32,
}

/// `0x8B FinalizeP1VrfClose` packed header (`64 B`, followed by `num_nonzero_buckets` x `FinalizeP1BucketEntry`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FinalizeP1Args {
    pub sum_tree_root: [u8; 32],
    pub root_total_escrow_micro: u64,
    pub vrf_close_slot: u64,
    pub root_bid_count: u32,
    pub ed25519_ix: u8,
    pub num_nonzero_buckets: u8,
    pub _pad: [u8; 2],
    pub below_floor_escrow_micro: u64,
}

/// Trailing sparse histogram entry for `0x8B FinalizeP1VrfClose` (`16 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct FinalizeP1BucketEntry {
    pub bucket_idx: u8,
    pub _pad: [u8; 7],
    pub amount_usdc_micro: u64,
}

/// `0x8C ChallengeTeeSettlement` packed header (`24 B`, followed by `proof_depth` x `SumTreeSibling`,
/// and mode-specific trailing bytes: optional `claimed_commit (32 B) [|| claimed_bidder (32 B) || claimed_bid_seq (4 B)]`
/// for `mode == 1`, `ChallengeMisbucketReveal (40 B)` for `mode == 2`, or raw `leaf_hash (32 B)` for `mode == 3`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ChallengeTeeArgs {
    pub bid_seq: u32,
    pub claimed_bucket_idx: u8,
    pub proof_depth: u8,
    pub mode: u8, // 0 = global mismatch, 1 = leaf omission/substitution, 2 = mis-bucketing reveal, 3 = phantom/cancelled leaf
    pub claimed_leaf_count: u8, // 0 = empty/dummy leaf, 1 = active leaf (default 1 when mode == 2)
    pub claimed_escrow_micro: u64,
    pub leaf_index: u32,
    pub _pad2: u32,
}

/// Trailing reveal preimage for `0x8C ChallengeTeeSettlement` (`mode == 2`, `40 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ChallengeMisbucketReveal {
    pub max_price_micro: u64,
    pub salt: [u8; 32],
}

/// Sum-Tree Augmented Merkle sibling entry (`48 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct SumTreeSibling {
    pub hash: [u8; 32],
    pub count: u32,
    pub _pad: u32,
    pub sum_usdc_micro: u64,
}

/// `0x8D RevealAndClearGenesisBatch` packed header (`8 B`, followed by `item_count` x `RevealBidItem`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RevealClearArgs {
    pub item_count: u16,
    pub finalize_epoch: u8,
    pub _pad: [u8; 5],
}

/// Single revealed bid item in `0x8D RevealAndClearGenesisBatch` (`48 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct RevealBidItem {
    pub bid_seq: u32,
    pub _pad: [u8; 4],
    pub max_price_micro: u64,
    pub salt: [u8; 32],
}

/// `0x8E EarlySellGenesisAllocation` packed payload (`24 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct EarlySellArgs {
    pub bid_seq: u32,
    pub _pad: [u8; 4],
    pub lots_to_sell: u64,
    pub min_usdc_out_micro: u64,
}

/// `0x8F ClaimVestedGenesisTokens` packed payload (`4 B`).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct ClaimGenesisArgs {
    pub bid_seq: u32,
}

/// Domain-separated bilateral Ed25519 Maker RFQ message (`184 B` exact).
#[repr(C, packed)]
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct StructuredRfqQuoteMsg {
    pub domain: [u8; 16],        // b"MERIDIAN_RFQ_V1\0"
    pub program_id: [u8; 32],    // MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES
    pub series_pubkey: [u8; 32], // StructuredNoteSeries PDA
    pub maker_pubkey: [u8; 32],  // Quoting MM pubkey
    pub taker_pubkey: [u8; 32],  // Specific taker or [0;32] for any taker
    pub side: u8,                // 0 = Mint/Buy, 1 = Redeem/Sell
    pub _pad: [u8; 7],
    pub shares: u64,             // Max quoted shares (1e6 scale)
    pub quote_spread_micro: u64, // Quoted spread in micro-USDC
    pub expiry_ts_s: i64,        // Must satisfy now_ts_s <= expiry_ts_s
    pub nonce: u64,              // Replay-protected nonce
}

impl StructuredRfqQuoteMsg {
    /// Serialize into exact 184-byte canonical wire buffer.
    pub fn encode(&self) -> [u8; 184] {
        let mut out = [0u8; 184];
        out[0..16].copy_from_slice(&self.domain);
        out[16..48].copy_from_slice(&self.program_id);
        out[48..80].copy_from_slice(&self.series_pubkey);
        out[80..112].copy_from_slice(&self.maker_pubkey);
        out[112..144].copy_from_slice(&self.taker_pubkey);
        out[144] = self.side;
        out[145..152].copy_from_slice(&self._pad);
        let shares = self.shares;
        let spread = self.quote_spread_micro;
        let exp = self.expiry_ts_s;
        let nonce = self.nonce;
        out[152..160].copy_from_slice(&shares.to_le_bytes());
        out[160..168].copy_from_slice(&spread.to_le_bytes());
        out[168..176].copy_from_slice(&exp.to_le_bytes());
        out[176..184].copy_from_slice(&nonce.to_le_bytes());
        out
    }

    /// Decode from a 184-byte buffer.
    pub fn decode(bytes: &[u8]) -> StructuredResult<Self> {
        read_packed::<Self>(bytes)
    }
}

// Compile-time payload size assertions.
const _: () = {
    assert!(core::mem::size_of::<InitOpAmmPoolArgs>() == 128);
    assert!(core::mem::size_of::<CreateSeriesArgs>() == 64);
    assert!(core::mem::size_of::<MintNoteArgs>() == 48);
    assert!(core::mem::size_of::<ObserveArgs>() == 16);
    assert!(core::mem::size_of::<ExitNoticeArgs>() == 8);
    assert!(core::mem::size_of::<RedeemNoteArgs>() == 16);
    assert!(core::mem::size_of::<OpAmmPoolTvlCapExt>() == 8);
    assert!(core::mem::size_of::<UpdateOpAmmArgs>() == 128);
    assert!(core::mem::size_of::<InitGenesisArgs>() == 104);
    assert!(core::mem::size_of::<CommitBidArgs>() == 48);
    assert!(core::mem::size_of::<CancelBidArgs>() == 4);
    assert!(core::mem::size_of::<FinalizeP1Args>() == 64);
    assert!(core::mem::size_of::<FinalizeP1BucketEntry>() == 16);
    assert!(core::mem::size_of::<ChallengeTeeArgs>() == 24);
    assert!(core::mem::size_of::<ChallengeMisbucketReveal>() == 40);
    assert!(core::mem::size_of::<SumTreeSibling>() == 48);
    assert!(core::mem::size_of::<RevealClearArgs>() == 8);
    assert!(core::mem::size_of::<RevealBidItem>() == 48);
    assert!(core::mem::size_of::<EarlySellArgs>() == 24);
    assert!(core::mem::size_of::<ClaimGenesisArgs>() == 4);
    assert!(core::mem::size_of::<StructuredRfqQuoteMsg>() == 184);
};
