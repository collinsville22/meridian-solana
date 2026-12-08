//! Native `Ed25519SigVerify111111111111111111111111111` precompile introspection via
//! `Sysvar1nstructions1111111111111111111111111`.
//!
//! Enforces `signature_instruction_index == 0xFFFF`, `public_key_instruction_index == 0xFFFF`,
//! and `message_instruction_index == 0xFFFF` (`SELF_INSTRUCTION_INDEX`) on every signature entry
//! to eliminate cross-instruction offset malleability (`03-svm-kernel-spec.md` Section 3.2).

use pinocchio::{account_info::AccountInfo, program_error::ProgramError, pubkey::Pubkey};

/// Native Solana Ed25519 signature verification precompile Program ID.
pub const ED25519_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("Ed25519SigVerify111111111111111111111111111");

/// Solana Instructions Sysvar ID (`Sysvar1nstructions1111111111111111111111111`).
pub const SYSVAR_INSTRUCTIONS_ID: Pubkey =
    pinocchio_pubkey::pubkey!("Sysvar1nstructions1111111111111111111111111");

/// Canonical Pyth Lazer Program ID on Mainnet & Devnet (`pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt`).
pub const PYTH_LAZER_PROGRAM_ID: Pubkey =
    pinocchio_pubkey::pubkey!("pytd2yyk641x7ak7mkaasSJVXh6YYZnC7wTmtgAyxPt");

/// Canonical Pyth Lazer trusted signer storage PDA (`381 B`, signers at `81 + 40 * i` with `expires_at: i64`).
pub const PYTH_LAZER_STORAGE_ID: Pubkey =
    pinocchio_pubkey::pubkey!("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");

/// Official Pyth Lazer Storage PDA byte offset where `(pubkey: [u8; 32], expires_at: i64)` entries start.
pub const PYTH_LAZER_STORAGE_SIGNERS_OFFSET: usize = 81;
/// Official Pyth Lazer Storage signer entry stride (`32 B pubkey + 8 B expires_at`).
pub const PYTH_LAZER_SIGNER_ENTRY_LEN: usize = 40;
/// Official Pyth Lazer Storage max signer entries (`(381 - 81) / 40 = 7`, or up to 8).
pub const PYTH_LAZER_STORAGE_MIN_OFFICIAL_LEN: usize = 121;

/// Mandatory self-instruction index in `Ed25519SignatureOffsets` (`u16::MAX = 0xFFFF`).
pub const SELF_INSTRUCTION_INDEX: u16 = 0xFFFF;

/// Legacy Devnet Pyth Lazer Solana payload magic number (`0x97a627c9`).
pub const PYTH_LAZER_MAGIC: u32 = 0x97a6_27c9;

/// Official Mainnet & Devnet Pyth Lazer `PayloadData` magic number (`0x93C7D375`).
pub const PYTH_LAZER_OFFICIAL_MAGIC: u32 = 0x93C7_D375;

/// Official Pyth Lazer `PayloadPropertyValue` tags (`pyth-lazer-public/sdk/rust/protocol/src/payload/standard.rs`).
pub const LAZER_PROP_PRICE: u8 = 0;
pub const LAZER_PROP_BEST_BID_PRICE: u8 = 1;
pub const LAZER_PROP_BEST_ASK_PRICE: u8 = 2;
pub const LAZER_PROP_PUBLISHER_COUNT: u8 = 3;
pub const LAZER_PROP_EXPONENT: u8 = 4;
pub const LAZER_PROP_CONFIDENCE: u8 = 5;
pub const LAZER_PROP_FUNDING_RATE: u8 = 6;
pub const LAZER_PROP_FUNDING_TIMESTAMP: u8 = 7;
pub const LAZER_PROP_FUNDING_RATE_INTERVAL: u8 = 8;
pub const LAZER_PROP_MARKET_SESSION: u8 = 9;
pub const LAZER_PROP_EMA_PRICE: u8 = 10;
pub const LAZER_PROP_EMA_CONFIDENCE: u8 = 11;
pub const LAZER_PROP_FEED_UPDATE_TIMESTAMP: u8 = 12;

/// Exact byte length of `DcrAttestationMessage` (`16 + 32 + 32 + 32 + 8 + 2 = 122`).
pub const DCR_ATTESTATION_MSG_LEN: usize = 122;

/// Canonical 16-byte domain prefix for TEE DCR attestations.
pub const DCR_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_DCR_V1\0";

/// Exact byte length of V1 TEE RPI + Cashback VRF attestation message (`16 + 32 + 8 + 8 = 64`).
pub const RPI_VRF_MSG_LEN: usize = 64;

/// Exact byte length of hardened V2 TEE RPI + Cashback VRF message (`64 + 32 B sha256(batch_payload) = 96`).
pub const RPI_VRF_V2_MSG_LEN: usize = 96;

/// Maximum accepted slot lag for TEE VRF (`0..=4` slots eliminates 1-slot liveness reverts).
pub const RPI_VRF_MAX_SLOT_LAG: u64 = 4;

/// Canonical 16-byte domain prefix for V1 TEE RPI + Cashback VRF attestations.
pub const RPI_VRF_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_RPI_V1\0";

/// Canonical 16-byte domain prefix for hardened V2 TEE RPI + Cashback VRF attestations.
pub const RPI_VRF_V2_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_RPI_V2\0";

/// Canonical 16-byte domain prefix for TEE graduation trader-dispersion (`N_eff`) attestations.
pub const GRAD_NEFF_DOMAIN_PREFIX: &[u8; 16] = b"MERIDIAN_GRD_V1\0";

/// Exact byte length of `GradNeffAttestationMessage` (`16 + 32 + 2 + 4 + 8 = 62`).
pub const GRAD_NEFF_MSG_LEN: usize = 62;

/// Custom error code for invalid or malleable Ed25519 attestations (`MeridianError::InvalidEd25519Attestation`).
pub const ERR_INVALID_ED25519_ATTESTATION: u32 = 6019;

/// Custom error code for stale or invalid oracle data (`MeridianError::OracleStaleOrInvalid`).
pub const ERR_ORACLE_STALE_OR_INVALID: u32 = 6005;

#[inline(always)]
const fn ed25519_err() -> ProgramError {
    ProgramError::Custom(ERR_INVALID_ED25519_ATTESTATION)
}

#[inline(always)]
const fn oracle_err() -> ProgramError {
    ProgramError::Custom(ERR_ORACLE_STALE_OR_INVALID)
}

/// Zero-allocation parser for `Sysvar1nstructions1111111111111111111111111` raw account data.
/// Extracts the instruction data slice of instruction `target_ix_idx` and verifies that its
/// `program_id` equals `ED25519_PROGRAM_ID`.
#[inline(never)]
pub fn extract_ed25519_ix_data(
    sysvar_ix_data: &[u8],
    target_ix_idx: u16,
) -> Result<&[u8], ProgramError> {
    if sysvar_ix_data.len() < 4 {
        return Err(ed25519_err());
    }
    let num_ixs = u16::from_le_bytes([sysvar_ix_data[0], sysvar_ix_data[1]]);
    if target_ix_idx >= num_ixs {
        return Err(ed25519_err());
    }
    // `[P0-2]`: Compute exact `current_ix_idx` position immediately following the final instruction
    // (equals `len - 2` on real Solana SVM, and also exact inside oversized host test buffers) and
    // enforce `ed25519_ix_idx < current_ix_idx` so the Ed25519 precompile ran strictly BEFORE us!
    let last_table_pos = 2 + ((num_ixs - 1) as usize) * 2;
    if last_table_pos + 2 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }
    let last_ix_start = u16::from_le_bytes([
        sysvar_ix_data[last_table_pos],
        sysvar_ix_data[last_table_pos + 1],
    ]) as usize;
    if last_ix_start + 2 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }
    let last_num_accts = u16::from_le_bytes([
        sysvar_ix_data[last_ix_start],
        sysvar_ix_data[last_ix_start + 1],
    ]) as usize;
    let Some(last_data_len_pos) = last_num_accts.checked_mul(33).and_then(|v| {
        last_ix_start
            .checked_add(2)?
            .checked_add(v)?
            .checked_add(32)
    }) else {
        return Err(ed25519_err());
    };
    if last_data_len_pos + 2 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }
    let last_data_len = u16::from_le_bytes([
        sysvar_ix_data[last_data_len_pos],
        sysvar_ix_data[last_data_len_pos + 1],
    ]) as usize;
    let Some(cur_ix_pos) = last_data_len_pos
        .checked_add(2)
        .and_then(|v| v.checked_add(last_data_len))
    else {
        return Err(ed25519_err());
    };
    if cur_ix_pos + 2 <= sysvar_ix_data.len() {
        let cur_ix_idx =
            u16::from_le_bytes([sysvar_ix_data[cur_ix_pos], sysvar_ix_data[cur_ix_pos + 1]]);
        if cur_ix_idx <= target_ix_idx {
            return Err(ed25519_err());
        }
    }

    // Offset table sits at bytes 2 .. 2 + 2 * num_ixs
    let table_pos = 2 + (target_ix_idx as usize) * 2;
    if table_pos + 2 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }
    let ix_start =
        u16::from_le_bytes([sysvar_ix_data[table_pos], sysvar_ix_data[table_pos + 1]]) as usize;
    if ix_start + 2 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }

    // Skip per-instruction accounts array: `num_accounts: u16`, followed by `num_accounts * 33` bytes
    let num_accts =
        u16::from_le_bytes([sysvar_ix_data[ix_start], sysvar_ix_data[ix_start + 1]]) as usize;
    let Some(acct_bytes) = num_accts.checked_mul(33) else {
        return Err(ed25519_err());
    };
    let Some(prog_id_pos) = ix_start
        .checked_add(2)
        .and_then(|v| v.checked_add(acct_bytes))
    else {
        return Err(ed25519_err());
    };
    if prog_id_pos + 34 > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }

    // Verify program_id == Ed25519SigVerify111111111111111111111111111
    if sysvar_ix_data[prog_id_pos..prog_id_pos + 32] != ED25519_PROGRAM_ID {
        return Err(ed25519_err());
    }

    let data_len_pos = prog_id_pos + 32;
    let data_len = u16::from_le_bytes([
        sysvar_ix_data[data_len_pos],
        sysvar_ix_data[data_len_pos + 1],
    ]) as usize;
    let data_start = data_len_pos + 2;
    if data_start + data_len > sysvar_ix_data.len() {
        return Err(ed25519_err());
    }

    Ok(&sysvar_ix_data[data_start..data_start + data_len])
}

/// Borrowed tuple `(pubkey_32, message_slice, signature_64)` extracted from an `Ed25519SigVerify` instruction.
pub type VerifiedEd25519Entry<'a> = (&'a [u8; 32], &'a [u8], &'a [u8; 64]);

/// Verifies entry `sig_idx` inside an `Ed25519SigVerify` precompile instruction, enforcing
/// `0xFFFF` self-contained instruction indices and returning `(pubkey_32, message_slice, sig_64)`.
#[inline(never)]
pub fn verify_ed25519_entry(
    ed25519_ix_data: &[u8],
    sig_idx: u8,
) -> Result<VerifiedEd25519Entry<'_>, ProgramError> {
    if ed25519_ix_data.len() < 2 {
        return Err(ed25519_err());
    }
    let num_sigs = ed25519_ix_data[0];
    let padding = ed25519_ix_data[1];
    if sig_idx >= num_sigs || padding != 0 {
        return Err(ed25519_err());
    }

    let header_pos = 2 + (sig_idx as usize) * 14;
    if header_pos + 14 > ed25519_ix_data.len() {
        return Err(ed25519_err());
    }

    let h = &ed25519_ix_data[header_pos..header_pos + 14];
    let sig_offset = u16::from_le_bytes([h[0], h[1]]) as usize;
    let sig_ix_idx = u16::from_le_bytes([h[2], h[3]]);
    let pk_offset = u16::from_le_bytes([h[4], h[5]]) as usize;
    let pk_ix_idx = u16::from_le_bytes([h[6], h[7]]);
    let msg_offset = u16::from_le_bytes([h[8], h[9]]) as usize;
    let msg_size = u16::from_le_bytes([h[10], h[11]]) as usize;
    let msg_ix_idx = u16::from_le_bytes([h[12], h[13]]);

    // Anti-Malleability Proof: All 3 indices MUST equal 0xFFFF (residing inside this Ed25519 ix)
    if sig_ix_idx != SELF_INSTRUCTION_INDEX
        || pk_ix_idx != SELF_INSTRUCTION_INDEX
        || msg_ix_idx != SELF_INSTRUCTION_INDEX
    {
        return Err(ed25519_err());
    }

    // Bounds check signature (64 B), public key (32 B), and message inside ed25519_ix_data
    let min_payload_offset = 2 + (num_sigs as usize) * 14;
    if sig_offset < min_payload_offset
        || pk_offset < min_payload_offset
        || msg_offset < min_payload_offset
        || sig_offset + 64 > ed25519_ix_data.len()
        || pk_offset + 32 > ed25519_ix_data.len()
        || msg_offset + msg_size > ed25519_ix_data.len()
    {
        return Err(ed25519_err());
    }

    let sig: &[u8; 64] = ed25519_ix_data[sig_offset..sig_offset + 64]
        .try_into()
        .map_err(|_| ed25519_err())?;
    let pubkey: &[u8; 32] = ed25519_ix_data[pk_offset..pk_offset + 32]
        .try_into()
        .map_err(|_| ed25519_err())?;

    // Reject zeroed dummy signatures or zeroed public keys
    if *pubkey == [0u8; 32] || *sig == [0u8; 64] {
        return Err(ed25519_err());
    }

    let message = &ed25519_ix_data[msg_offset..msg_offset + msg_size];
    Ok((pubkey, message, sig))
}

/// Decoded Pyth Lazer feed update from a verified Ed25519 precompile payload.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct VerifiedLazerFeed {
    pub feed_id: u32,
    pub price_micro_usdc: u64,
    pub ema_price_micro_usdc: u64,
    pub conf_bps: u16,
}

/// Parsed Pyth Lazer update containing up to 16 normalized feeds (`VerifiedLazerFeed`) directly,
/// supporting BOTH Official Mainnet/Devnet Pyth Lazer (`0x93C7_D375` variable-length `PayloadFeedData`,
/// `Storage @ 81 + 40*i` with `expires_at`, and `PYTH_LAZER_PROGRAM_ID` owner check) AND legacy
/// Devnet fixed-14B format (`0x97a6_27c9`) for Devnet backward compatibility.
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
pub struct VerifiedLazerBatch {
    pub timestamp_us: u64,
    pub feed_count: u8,
    pub feeds: [VerifiedLazerFeed; 16],
}

impl VerifiedLazerBatch {
    #[inline(always)]
    pub fn get(&self, idx: usize) -> Result<VerifiedLazerFeed, ProgramError> {
        if idx >= (self.feed_count as usize) {
            return Err(oracle_err());
        }
        self.feeds.get(idx).copied().ok_or_else(oracle_err)
    }

    #[inline(always)]
    pub fn find_by_id(&self, target_feed_id: u32) -> Result<VerifiedLazerFeed, ProgramError> {
        let n = (self.feed_count as usize).min(16);
        for feed in self.feeds.iter().take(n) {
            if feed.feed_id == target_feed_id {
                return Ok(*feed);
            }
        }
        Err(oracle_err())
    }
}

const POW10_U64: [u64; 19] = [
    1,
    10,
    100,
    1_000,
    10_000,
    100_000,
    1_000_000,
    10_000_000,
    100_000_000,
    1_000_000_000,
    10_000_000_000,
    100_000_000_000,
    1_000_000_000_000,
    10_000_000_000_000,
    100_000_000_000_000,
    1_000_000_000_000_000,
    10_000_000_000_000_000,
    100_000_000_000_000_000,
    1_000_000_000_000_000_000,
];

/// Convert raw integer Pyth Lazer price with signed `exponent` (e.g. `-8`) into `10^-6` micro-USDC.
#[inline(never)]
fn scale_lazer_price_to_micro_usdc(raw_price: i64, exponent: i16) -> Option<u64> {
    if raw_price <= 0 {
        return None;
    }
    let val = raw_price as u64;
    // Target exponent is -6 (micro-USDC). shift = exponent - (-6) = exponent + 6.
    let shift = (exponent as i32) + 6;
    if shift == 0 {
        Some(val)
    } else if shift > 0 {
        let factor = POW10_U64.get(shift as usize).copied()?;
        val.checked_mul(factor)
    } else {
        let factor = POW10_U64.get((-shift) as usize).copied()?;
        let scaled = val / factor;
        if scaled == 0 {
            None
        } else {
            Some(scaled)
        }
    }
}

#[inline(always)]
fn take_u8(buf: &mut &[u8]) -> Result<u8, ProgramError> {
    let Some((&first, tail)) = buf.split_first() else {
        return Err(oracle_err());
    };
    *buf = tail;
    Ok(first)
}

#[inline(always)]
fn take_bytes<'a, const N: usize>(buf: &mut &'a [u8]) -> Result<&'a [u8; N], ProgramError> {
    let (Some(head), Some(tail)) = (buf.get(..N), buf.get(N..)) else {
        return Err(oracle_err());
    };
    *buf = tail;
    head.try_into().map_err(|_| oracle_err())
}

#[inline(always)]
fn skip_bytes(buf: &mut &[u8], n: usize) -> Result<(), ProgramError> {
    let Some(tail) = buf.get(n..) else {
        return Err(oracle_err());
    };
    *buf = tail;
    Ok(())
}

/// Parse official Mainnet & Devnet Pyth Lazer `PayloadData` (`magic == 0x93C7_D375` strict LE) with
/// variable-length property-tagged `PayloadFeedData` entries (`[P0-2 / R3-P2-1]`).
#[inline(never)]
pub fn parse_official_pyth_lazer_payload(
    message: &[u8],
) -> Result<VerifiedLazerBatch, ProgramError> {
    let mut cursor = message;
    let hdr = take_bytes::<14>(&mut cursor)?;
    let magic_le = u32::from_le_bytes([hdr[0], hdr[1], hdr[2], hdr[3]]);
    if magic_le != PYTH_LAZER_OFFICIAL_MAGIC {
        return Err(oracle_err());
    }
    let timestamp_us = u64::from_le_bytes([
        hdr[4], hdr[5], hdr[6], hdr[7], hdr[8], hdr[9], hdr[10], hdr[11],
    ]);
    let num_feeds = hdr[13] as usize;
    if num_feeds == 0 || num_feeds > 16 {
        return Err(oracle_err());
    }

    let mut out = VerifiedLazerBatch {
        timestamp_us,
        feed_count: 0,
        feeds: [VerifiedLazerFeed {
            feed_id: 0,
            price_micro_usdc: 0,
            ema_price_micro_usdc: 0,
            conf_bps: 0,
        }; 16],
    };

    let mut f_idx = 0usize;
    while f_idx < num_feeds {
        let fhdr = take_bytes::<5>(&mut cursor)?;
        let feed_id = u32::from_le_bytes([fhdr[0], fhdr[1], fhdr[2], fhdr[3]]);
        let num_props = fhdr[4] as usize;

        let mut raw_price: Option<i64> = None;
        let mut raw_ema_price: Option<i64> = None;
        let mut raw_conf: u64 = 0;
        let mut has_confidence = false;
        let mut has_exponent = false;
        let mut exponent: i16 = -8;

        let mut p_idx = 0usize;
        while p_idx < num_props {
            let tag = take_u8(&mut cursor)?;
            match tag {
                // `[P0-6]`: Official `pyth-lazer-public/sdk/rust/protocol/src/payload/standard.rs`:
                // Tags 0, 1, 2, 5, 10, 11 encode `Option<NonZeroI64>` as raw 8-byte `i64` LE (`0 == None`,
                // NO 1-byte presence prefix)!
                LAZER_PROP_PRICE
                | LAZER_PROP_BEST_BID_PRICE
                | LAZER_PROP_BEST_ASK_PRICE
                | LAZER_PROP_EMA_PRICE
                | LAZER_PROP_EMA_CONFIDENCE => {
                    let val = i64::from_le_bytes(*take_bytes::<8>(&mut cursor)?);
                    if tag == LAZER_PROP_PRICE {
                        if val < 0 {
                            return Err(oracle_err());
                        }
                        if val > 0 {
                            raw_price = Some(val);
                        }
                    } else if tag == LAZER_PROP_EMA_PRICE {
                        if val < 0 {
                            return Err(oracle_err());
                        }
                        if val > 0 {
                            raw_ema_price = Some(val);
                        }
                    }
                }
                LAZER_PROP_PUBLISHER_COUNT | LAZER_PROP_MARKET_SESSION => {
                    skip_bytes(&mut cursor, 2)?;
                }
                LAZER_PROP_EXPONENT => {
                    exponent = i16::from_le_bytes(*take_bytes::<2>(&mut cursor)?);
                    has_exponent = true;
                }
                LAZER_PROP_CONFIDENCE => {
                    let val = i64::from_le_bytes(*take_bytes::<8>(&mut cursor)?);
                    if val < 0 {
                        return Err(oracle_err());
                    }
                    if val > 0 {
                        raw_conf = val as u64;
                        has_confidence = true;
                    }
                }
                LAZER_PROP_FUNDING_RATE
                | LAZER_PROP_FUNDING_TIMESTAMP
                | LAZER_PROP_FUNDING_RATE_INTERVAL
                | LAZER_PROP_FEED_UPDATE_TIMESTAMP => {
                    if take_u8(&mut cursor)? != 0 {
                        skip_bytes(&mut cursor, 8)?;
                    }
                }
                _ => return Err(oracle_err()),
            }
            p_idx += 1;
        }

        if !has_confidence || !has_exponent {
            return Err(oracle_err());
        }
        let price_raw = raw_price.ok_or_else(oracle_err)?;
        let price_micro =
            scale_lazer_price_to_micro_usdc(price_raw, exponent).ok_or_else(oracle_err)?;
        let ema_price_micro = match raw_ema_price {
            Some(ema_raw) => {
                scale_lazer_price_to_micro_usdc(ema_raw, exponent).ok_or_else(oracle_err)?
            }
            None => 0,
        };
        let conf_bps = if raw_conf > 0 && price_raw > 0 {
            let price_u64 = price_raw as u64;
            if raw_conf >= price_u64 {
                10_000
            } else {
                let num = meridian_math::mul_u64_wide(raw_conf, 10_000);
                let (q, _) = meridian_math::div_u256_by_u128(0, num, price_u64 as u128);
                q.min(10_000) as u16
            }
        } else {
            0
        };
        if let Some(slot) = out.feeds.get_mut(f_idx) {
            *slot = VerifiedLazerFeed {
                feed_id,
                price_micro_usdc: price_micro,
                ema_price_micro_usdc: ema_price_micro,
                conf_bps,
            };
        }
        out.feed_count += 1;
        f_idx += 1;
    }

    Ok(out)
}

/// Verify `signer_pubkey` against Pyth Lazer Storage PDA (`[P0-2]`):
/// - Official Mainnet/Devnet Pyth Lazer Storage (`is_owned_by(PYTH_LAZER_PROGRAM_ID)` and
///   `len >= 121`): parses trusted signers at exact offset `81 + 40 * i` (`32 B pubkey + 8 B expires_at: i64`),
///   requiring `expires_at > now_ts_s`!
/// - Legacy Devnet mock storage (32-byte aligned slots when not owned by `PYTH_LAZER_PROGRAM_ID`):
///   supported ONLY when `cfg!(not(feature = "mainnet-strict"))` for local/devnet testing.
#[inline(never)]
pub fn verify_lazer_storage_signer(
    lazer_storage_account: &AccountInfo,
    signer_pubkey: &[u8; 32],
    now_ts_s: i64,
) -> Result<(), ProgramError> {
    let storage_bytes = unsafe { lazer_storage_account.borrow_data_unchecked() };
    if *signer_pubkey == [0u8; 32] || storage_bytes.len() < 32 {
        return Err(ed25519_err());
    }

    let is_official_owner = lazer_storage_account.is_owned_by(&PYTH_LAZER_PROGRAM_ID);
    if is_official_owner || storage_bytes.len() == 381 {
        if !is_official_owner || storage_bytes.len() < PYTH_LAZER_STORAGE_MIN_OFFICIAL_LEN {
            return Err(ed25519_err());
        }
        let Some(entries_slice) = storage_bytes.get(PYTH_LAZER_STORAGE_SIGNERS_OFFSET..) else {
            return Err(ed25519_err());
        };
        let (entries, _) = entries_slice.as_chunks::<PYTH_LAZER_SIGNER_ENTRY_LEN>();
        let raw_count = storage_bytes[PYTH_LAZER_STORAGE_SIGNERS_OFFSET - 1] as usize;
        let active_entries = if raw_count > 0 {
            let count = raw_count.min(entries.len());
            &entries[..count]
        } else {
            #[cfg(feature = "mainnet-strict")]
            {
                return Err(ed25519_err());
            }
            #[cfg(not(feature = "mainnet-strict"))]
            {
                entries
            }
        };
        for entry in active_entries {
            let (Some(pk), Some(exp_slice)) = (entry.get(..32), entry.get(32..40)) else {
                continue;
            };
            if pk == signer_pubkey && pk != [0u8; 32] {
                if let Ok(exp_arr) = <[u8; 8]>::try_from(exp_slice) {
                    if i64::from_le_bytes(exp_arr) > now_ts_s {
                        return Ok(());
                    }
                }
            }
        }
        return Err(ed25519_err());
    }

    // `[P0-6]`: Strictly gate legacy unowned 32-byte slot storage scan behind `not(feature = "mainnet-strict")`!
    #[cfg(not(feature = "mainnet-strict"))]
    {
        let (slots, _) = storage_bytes.as_chunks::<32>();
        for slot in slots {
            if slot == signer_pubkey && slot != &[0u8; 32] {
                return Ok(());
            }
        }
    }
    Err(ed25519_err())
}

/// Verifies a Pyth Lazer Ed25519 precompile instruction via `Sysvar1nstructions` supporting BOTH
/// official Mainnet/Devnet Pyth Lazer (`0x93C7_D375` + `Storage @ 81 + 40*i`) and legacy Devnet
/// fixed-14B format (`0x97a6_27c9`, gated under `not(feature = "mainnet-strict")`), returning a
/// normalized [`VerifiedLazerBatch`].
#[inline(never)]
pub fn verify_pyth_lazer_batch_ed25519(
    sysvar_ix_account: &AccountInfo,
    lazer_storage_account: &AccountInfo,
    ed25519_ix_idx: u8,
    expected_storage_key: &[u8; 32],
    now_ts_s: i64,
) -> Result<VerifiedLazerBatch, ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }
    // `[P0-6]`: Unconditionally reject zeroed `expected_storage_key == [0u8; 32]` so an
    // unconfigured GlobalConfig can NEVER accept attacker-crafted storage accounts!
    if *expected_storage_key == [0u8; 32] || lazer_storage_account.key() != expected_storage_key {
        return Err(oracle_err());
    }

    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    let (signer_pubkey, message, _sig) = verify_ed25519_entry(ed_ix_data, 0)?;

    verify_lazer_storage_signer(lazer_storage_account, signer_pubkey, now_ts_s)?;

    if message.len() < 14 {
        return Err(oracle_err());
    }
    let magic_le = u32::from_le_bytes([message[0], message[1], message[2], message[3]]);
    if magic_le == PYTH_LAZER_OFFICIAL_MAGIC {
        return parse_official_pyth_lazer_payload(message);
    }

    // Legacy Devnet fixed-14B format (`0x97a6_27c9`) — disabled under `mainnet-strict`!
    #[cfg(not(feature = "mainnet-strict"))]
    {
        if magic_le != PYTH_LAZER_MAGIC {
            return Err(oracle_err());
        }
        let timestamp_us = u64::from_le_bytes([
            message[4],
            message[5],
            message[6],
            message[7],
            message[8],
            message[9],
            message[10],
            message[11],
        ]);
        let feeds_count = message[13];
        if feeds_count == 0 || feeds_count > 16 {
            return Err(oracle_err());
        }
        let expected_len = 14 + (feeds_count as usize) * 14;
        if message.len() < expected_len {
            return Err(oracle_err());
        }
        let raw_slice = &message[14..expected_len];
        let mut batch = VerifiedLazerBatch {
            timestamp_us,
            feed_count: feeds_count,
            feeds: [VerifiedLazerFeed {
                feed_id: 0,
                price_micro_usdc: 0,
                ema_price_micro_usdc: 0,
                conf_bps: 0,
            }; 16],
        };
        let mut i = 0usize;
        while i < (feeds_count as usize) {
            batch.feeds[i] = read_lazer_feed_entry(raw_slice, i)?;
            i += 1;
        }
        Ok(batch)
    }
    #[cfg(feature = "mainnet-strict")]
    {
        Err(oracle_err())
    }
}

/// Legacy wrapper returning `(timestamp_us, feeds_count, raw_feeds_slice)` for `0x97a627c9` callers.
/// Disabled under `mainnet-strict` (`[R2-P2-3]`).
#[cfg(not(feature = "mainnet-strict"))]
#[inline(never)]
pub fn verify_pyth_lazer_ed25519<'a>(
    sysvar_ix_account: &'a AccountInfo,
    lazer_storage_account: &'a AccountInfo,
    ed25519_ix_idx: u8,
    expected_storage_key: &[u8; 32],
) -> Result<(u64, u8, &'a [u8]), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }
    if *expected_storage_key == [0u8; 32] || lazer_storage_account.key() != expected_storage_key {
        return Err(oracle_err());
    }

    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    let (signer_pubkey, message, _sig) = verify_ed25519_entry(ed_ix_data, 0)?;

    verify_lazer_storage_signer(lazer_storage_account, signer_pubkey, 0)?;

    if message.len() < 14 {
        return Err(oracle_err());
    }
    let magic = u32::from_le_bytes([message[0], message[1], message[2], message[3]]);
    if magic != PYTH_LAZER_MAGIC {
        return Err(oracle_err());
    }
    let timestamp_us = u64::from_le_bytes([
        message[4],
        message[5],
        message[6],
        message[7],
        message[8],
        message[9],
        message[10],
        message[11],
    ]);
    let feeds_count = message[13];
    if feeds_count == 0 || feeds_count > 16 {
        return Err(oracle_err());
    }
    let expected_len = 14 + (feeds_count as usize) * 14;
    if message.len() < expected_len {
        return Err(oracle_err());
    }

    Ok((timestamp_us, feeds_count, &message[14..expected_len]))
}

/// Reads feed entry `idx` (`0..feeds_count`) from the `raw_feeds_slice` returned by `verify_pyth_lazer_ed25519`.
#[inline(never)]
pub fn read_lazer_feed_entry(
    raw_feeds_slice: &[u8],
    idx: usize,
) -> Result<VerifiedLazerFeed, ProgramError> {
    let pos = idx * 14;
    if pos + 14 > raw_feeds_slice.len() {
        return Err(oracle_err());
    }
    let s = &raw_feeds_slice[pos..pos + 14];
    let feed_id = u32::from_le_bytes([s[0], s[1], s[2], s[3]]);
    let price_micro_usdc = u64::from_le_bytes([s[4], s[5], s[6], s[7], s[8], s[9], s[10], s[11]]);
    let conf_bps = u16::from_le_bytes([s[12], s[13]]);
    if price_micro_usdc == 0 {
        return Err(oracle_err());
    }
    Ok(VerifiedLazerFeed {
        feed_id,
        price_micro_usdc,
        ema_price_micro_usdc: 0,
        conf_bps,
    })
}

/// Scans `raw_feeds_slice` (`0..feeds_count`) for an exact `target_feed_id` match (`Invention #5` multi-feed lookup).
#[inline(never)]
pub fn find_lazer_feed_by_id(
    raw_feeds_slice: &[u8],
    feeds_count: u8,
    target_feed_id: u32,
) -> Result<VerifiedLazerFeed, ProgramError> {
    let n = (feeds_count as usize).min(16);
    let mut i = 0usize;
    while i < n {
        let entry = read_lazer_feed_entry(raw_feeds_slice, i)?;
        if entry.feed_id == target_feed_id {
            return Ok(entry);
        }
        i += 1;
    }
    Err(oracle_err())
}

/// Hardened V2 TEE Enclave Ed25519 VRF verifier for `0x41 BatchUpdateMarket` (`[P1-1]`):
/// - Accepts `MERIDIAN_RPI_V2` (`96 B`: `16B domain || 32B market || 8B slot || 8B vrf_seq || 32B sha256(batch_payload)`)
///   with `>= 2` distinct TEE signatures (or `quorum_threshold`) XOR-mixed into the 64-byte VRF output
///   so NO single compromised TEE key can pre-grind `subaccount_id`/`ord_idx` to drain `cashback_pool`!
/// - Accepts a `0..=4` slot liveness window (`msg_slot <= expected_slot && expected_slot - msg_slot <= 4`)
///   eliminating 1-slot liveness reverts!
/// - Retains backward compatibility with legacy `MERIDIAN_RPI_V1` (`64 B`) when `allow_v1_compat == true`.
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_tee_rpi_vrf_ed25519_v2(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_market_key: &[u8; 32],
    expected_slot: u64,
    expected_vrf_seq: u64,
    batch_payload: &[u8],
) -> Result<([u8; 32], [u8; 64], u8), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }
    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(ed25519_err());
    }
    let num_sigs = ed_ix_data[0];
    if num_sigs == 0 || num_sigs > 5 {
        return Err(ed25519_err());
    }
    let (first_pk, first_msg, first_sig) = verify_ed25519_entry(ed_ix_data, 0)?;

    let is_v2 =
        first_msg.len() == RPI_VRF_V2_MSG_LEN && &first_msg[0..16] == RPI_VRF_V2_DOMAIN_PREFIX;
    let is_v1 = first_msg.len() == RPI_VRF_MSG_LEN && &first_msg[0..16] == RPI_VRF_DOMAIN_PREFIX;
    if !is_v2 && !is_v1 {
        return Err(ed25519_err());
    }
    // `[P0-7]`: Block V2 -> V1 VRF downgrade unconditionally on SBF (`target_os = "solana"`) AND
    // whenever multi-TEE quorum (`quorum_threshold > 1`) or payload commitment (`!batch_payload.is_empty()`)
    // is active!
    if is_v1 && (cfg!(target_os = "solana") || quorum_threshold > 1 || !batch_payload.is_empty()) {
        return Err(ed25519_err());
    }

    if &first_msg[16..48] != expected_market_key {
        return Err(ed25519_err());
    }
    let msg_slot = u64::from_le_bytes([
        first_msg[48],
        first_msg[49],
        first_msg[50],
        first_msg[51],
        first_msg[52],
        first_msg[53],
        first_msg[54],
        first_msg[55],
    ]);
    // `[P1-1]`: Allow 0..=4 slot liveness window (`msg_slot <= expected_slot <= msg_slot + 4`)
    if msg_slot > expected_slot || expected_slot.saturating_sub(msg_slot) > RPI_VRF_MAX_SLOT_LAG {
        return Err(ed25519_err());
    }
    let msg_seq = u64::from_le_bytes([
        first_msg[56],
        first_msg[57],
        first_msg[58],
        first_msg[59],
        first_msg[60],
        first_msg[61],
        first_msg[62],
        first_msg[63],
    ]);
    if msg_seq != expected_vrf_seq {
        return Err(ed25519_err());
    }

    if is_v2 {
        let payload_hash = sha256_bytes(&[batch_payload]);
        if &first_msg[64..96] != payload_hash.as_slice() {
            return Err(ed25519_err());
        }
        let req_sigs = quorum_threshold.clamp(1, 5);
        if num_sigs < req_sigs {
            return Err(ed25519_err());
        }
        let mut signer_mask = 0u8;
        let mut mixed_vrf = [0u8; 64];
        let mut s_i = 0u8;
        while s_i < num_sigs {
            let (pk, msg, sig) = verify_ed25519_entry(ed_ix_data, s_i)?;
            if msg != first_msg {
                return Err(ed25519_err());
            }
            let mut found: Option<u8> = None;
            let mut t_i = 0usize;
            while t_i < 5 {
                if &tee_enclave_signers[t_i] == pk && *pk != [0u8; 32] {
                    found = Some(t_i as u8);
                    break;
                }
                t_i += 1;
            }
            let bit = found.ok_or_else(ed25519_err)?;
            if (signer_mask & (1u8 << bit)) != 0 {
                return Err(ed25519_err());
            }
            signer_mask |= 1u8 << bit;
            let mut b = 0usize;
            while b < 64 {
                mixed_vrf[b] ^= sig[b];
                b += 1;
            }
            s_i += 1;
        }
        if (signer_mask.count_ones() as u8) < req_sigs {
            return Err(ed25519_err());
        }
        return Ok((*first_pk, mixed_vrf, signer_mask));
    }

    // Legacy V1 single-TEE compatibility path
    let mut found_bit: Option<u8> = None;
    let mut idx = 0usize;
    while idx < 5 {
        if &tee_enclave_signers[idx] == first_pk && *first_pk != [0u8; 32] {
            found_bit = Some(idx as u8);
            break;
        }
        idx += 1;
    }
    let bit = found_bit.ok_or_else(ed25519_err)?;
    Ok((*first_pk, *first_sig, 1u8 << bit))
}

/// Legacy V1 wrapper for `verify_tee_rpi_vrf_ed25519` (preserved for existing callers/tests).
#[inline(never)]
pub fn verify_tee_rpi_vrf_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    expected_market_key: &[u8; 32],
    expected_slot: u64,
    expected_vrf_seq: u64,
) -> Result<([u8; 32], [u8; 64]), ProgramError> {
    let (pk, sig, _) = verify_tee_rpi_vrf_ed25519_v2(
        sysvar_ix_account,
        ed25519_ix_idx,
        tee_enclave_signers,
        1,
        expected_market_key,
        expected_slot,
        expected_vrf_seq,
        &[],
    )?;
    Ok((pk, sig))
}

/// Verifies a M-of-5 (default 3-of-5) TEE Enclave DCR attestation inside `Ed25519SigVerify`
/// over the exact 122-byte (`0x7A`) `DcrAttestationMessage`.
///
/// Returns `(evidence_hash, attestation_ts_s, outcome_bps, tee_signer_bitmask)`.
#[inline(never)]
pub fn verify_tee_dcr_quorum_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_market_key: &[u8; 32],
    expected_spec_hash: &[u8; 32],
) -> Result<([u8; 32], i64, u16, u8), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }

    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(ed25519_err());
    }
    let num_sigs = ed_ix_data[0];
    let req_quorum = quorum_threshold.max(1);
    if num_sigs < req_quorum || num_sigs > 8 {
        return Err(ed25519_err());
    }

    let mut signer_bitmask: u8 = 0;
    let mut canonical_msg: Option<&[u8]> = None;
    let mut evidence_hash = [0u8; 32];
    let mut attestation_ts_s: i64 = 0;
    let mut outcome_bps: u16 = 0;

    let mut i = 0u8;
    while i < num_sigs {
        let (pubkey, msg, _sig) = verify_ed25519_entry(ed_ix_data, i)?;
        if msg.len() != DCR_ATTESTATION_MSG_LEN {
            return Err(ed25519_err());
        }
        if &msg[0..16] != DCR_DOMAIN_PREFIX {
            return Err(ed25519_err());
        }
        if &msg[16..48] != expected_market_key {
            return Err(ed25519_err());
        }
        if &msg[48..80] != expected_spec_hash {
            return Err(ed25519_err());
        }

        if let Some(first_msg) = canonical_msg {
            if msg != first_msg {
                return Err(ed25519_err());
            }
        } else {
            canonical_msg = Some(msg);
            evidence_hash.copy_from_slice(&msg[80..112]);
            attestation_ts_s = i64::from_le_bytes([
                msg[112], msg[113], msg[114], msg[115], msg[116], msg[117], msg[118], msg[119],
            ]);
            outcome_bps = u16::from_le_bytes([msg[120], msg[121]]);
            if outcome_bps != 0 && outcome_bps != 5_000 && outcome_bps != 10_000 {
                return Err(ed25519_err());
            }
        }

        // Match pubkey against GlobalConfig::tee_enclave_signers[0..5]
        let mut found_idx: Option<u8> = None;
        let mut idx = 0usize;
        while idx < 5 {
            if &tee_enclave_signers[idx] == pubkey && *pubkey != [0u8; 32] {
                found_idx = Some(idx as u8);
                break;
            }
            idx += 1;
        }
        let Some(enclave_bit) = found_idx else {
            return Err(ed25519_err());
        };
        let mask = 1u8 << enclave_bit;
        // Reject duplicate signer replay (`[Signer_0, Signer_0, Signer_0]`)
        if (signer_bitmask & mask) != 0 {
            return Err(ed25519_err());
        }
        signer_bitmask |= mask;
        i += 1;
    }

    if (signer_bitmask.count_ones() as u8) < req_quorum {
        return Err(ed25519_err());
    }

    Ok((evidence_hash, attestation_ts_s, outcome_bps, signer_bitmask))
}

/// Verifies a M-of-5 TEE Enclave DCR attestation for `HyperSimplexMarket` (`0x08`) over the exact
/// 122-byte `DcrAttestationMessage`, returning the raw `u16` outcome code so callers strictly bind:
/// - `HYPER_RESOLVE_DCR_PROPOSE`: `outcome_code == outcome_idx as u16` (`0..64`)
/// - `HYPER_RESOLVE_ELIMINATE_OUTCOME`: `outcome_code == (0x8000 | outcome_idx as u16)`
///
/// Defeats outcome substitution and cross-action (elimination -> winner) replay attacks!
#[inline(never)]
pub fn verify_tee_hyper_dcr_quorum_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_market_key: &[u8; 32],
    expected_spec_hash: &[u8; 32],
) -> Result<([u8; 32], i64, u16, u8), ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }
    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(ed25519_err());
    }
    let num_sigs = ed_ix_data[0];
    let req_quorum = quorum_threshold.max(1);
    if num_sigs < req_quorum || num_sigs > 8 {
        return Err(ed25519_err());
    }
    let mut signer_bitmask: u8 = 0;
    let mut canonical_msg: Option<&[u8]> = None;
    let mut evidence_hash = [0u8; 32];
    let mut attestation_ts_s: i64 = 0;
    let mut outcome_code: u16 = 0;

    let mut i = 0u8;
    while i < num_sigs {
        let (pubkey, msg, _sig) = verify_ed25519_entry(ed_ix_data, i)?;
        if msg.len() != DCR_ATTESTATION_MSG_LEN
            || &msg[0..16] != DCR_DOMAIN_PREFIX
            || &msg[16..48] != expected_market_key
            || &msg[48..80] != expected_spec_hash
        {
            return Err(ed25519_err());
        }
        if let Some(first_msg) = canonical_msg {
            if msg != first_msg {
                return Err(ed25519_err());
            }
        } else {
            canonical_msg = Some(msg);
            evidence_hash.copy_from_slice(&msg[80..112]);
            attestation_ts_s = i64::from_le_bytes([
                msg[112], msg[113], msg[114], msg[115], msg[116], msg[117], msg[118], msg[119],
            ]);
            outcome_code = u16::from_le_bytes([msg[120], msg[121]]);
        }
        let mut found_idx: Option<u8> = None;
        let mut idx = 0usize;
        while idx < 5 {
            if &tee_enclave_signers[idx] == pubkey && *pubkey != [0u8; 32] {
                found_idx = Some(idx as u8);
                break;
            }
            idx += 1;
        }
        let Some(enclave_bit) = found_idx else {
            return Err(ed25519_err());
        };
        let mask = 1u8 << enclave_bit;
        if (signer_bitmask & mask) != 0 {
            return Err(ed25519_err());
        }
        signer_bitmask |= mask;
        i += 1;
    }
    if (signer_bitmask.count_ones() as u8) < req_quorum {
        return Err(ed25519_err());
    }
    Ok((
        evidence_hash,
        attestation_ts_s,
        outcome_code,
        signer_bitmask,
    ))
}

/// Build the exact 62-byte TEE attestation message for `0x47:0` (`MICRO_ACTION_GRADUATE`)
/// trader dispersion:
/// `16 B domain ("MERIDIAN_GRD_V1\0") || 32 B market_pda || 2 B market_id LE || 4 B n_eff_e2 LE || 8 B as_of_ts_s LE`.
#[inline(never)]
pub fn build_grad_neff_message(
    market_pda: &[u8; 32],
    market_id: u16,
    n_eff_e2: u32,
    as_of_ts_s: i64,
) -> [u8; GRAD_NEFF_MSG_LEN] {
    let mut out = [0u8; GRAD_NEFF_MSG_LEN];
    out[0..16].copy_from_slice(GRAD_NEFF_DOMAIN_PREFIX);
    out[16..48].copy_from_slice(market_pda);
    out[48..50].copy_from_slice(&market_id.to_le_bytes());
    out[50..54].copy_from_slice(&n_eff_e2.to_le_bytes());
    out[54..62].copy_from_slice(&as_of_ts_s.to_le_bytes());
    out
}

/// Verifies an M-of-5 TEE Enclave Ed25519 quorum attestation inside `Sysvar1nstructions`
/// over the exact 62-byte `MERIDIAN_GRD_V1\0` graduation trader-dispersion (`N_eff`) message,
/// enforcing `0xFFFF` self-instruction indices, distinct quorum signers from
/// `GlobalConfig::tee_enclave_signers`, exact `(market_pda, market_id, n_eff_e2, as_of_ts_s)`
/// binding, and freshness (`as_of_ts_s > 0 && as_of_ts_s <= now_ts_s + 15 && now_ts_s - as_of_ts_s <= 300`).
#[inline(never)]
#[allow(clippy::too_many_arguments)]
pub fn verify_grad_neff_ed25519(
    sysvar_ix_account: &AccountInfo,
    ed25519_ix_idx: u8,
    tee_enclave_signers: &[[u8; 32]; 5],
    quorum_threshold: u8,
    expected_market_pda: &[u8; 32],
    expected_market_id: u16,
    expected_n_eff_e2: u32,
    expected_as_of_ts_s: i64,
    now_ts_s: i64,
) -> Result<u8, ProgramError> {
    if sysvar_ix_account.key() != &SYSVAR_INSTRUCTIONS_ID {
        return Err(ed25519_err());
    }
    if expected_as_of_ts_s <= 0
        || expected_as_of_ts_s > now_ts_s.saturating_add(15)
        || now_ts_s.saturating_sub(expected_as_of_ts_s) > 300
    {
        return Err(ed25519_err());
    }

    let expected_msg = build_grad_neff_message(
        expected_market_pda,
        expected_market_id,
        expected_n_eff_e2,
        expected_as_of_ts_s,
    );

    let sysvar_bytes = unsafe { sysvar_ix_account.borrow_data_unchecked() };
    let ed_ix_data = extract_ed25519_ix_data(sysvar_bytes, ed25519_ix_idx as u16)?;
    if ed_ix_data.len() < 2 {
        return Err(ed25519_err());
    }
    let num_sigs = ed_ix_data[0];
    let req_quorum = quorum_threshold.clamp(1, 5);
    if num_sigs < req_quorum || num_sigs > 8 {
        return Err(ed25519_err());
    }

    let mut signer_bitmask: u8 = 0;
    let mut i = 0u8;
    while i < num_sigs {
        let (pubkey, msg, _sig) = verify_ed25519_entry(ed_ix_data, i)?;
        if msg != expected_msg.as_slice() {
            return Err(ed25519_err());
        }
        let mut found_idx: Option<u8> = None;
        let mut idx = 0usize;
        while idx < 5 {
            if &tee_enclave_signers[idx] == pubkey && *pubkey != [0u8; 32] {
                found_idx = Some(idx as u8);
                break;
            }
            idx += 1;
        }
        let Some(enclave_bit) = found_idx else {
            return Err(ed25519_err());
        };
        let mask = 1u8 << enclave_bit;
        if (signer_bitmask & mask) != 0 {
            return Err(ed25519_err());
        }
        signer_bitmask |= mask;
        i += 1;
    }

    if (signer_bitmask.count_ones() as u8) < req_quorum {
        return Err(ed25519_err());
    }
    Ok(signer_bitmask)
}

/// Helper to build a single-message multi-signer `Ed25519SigVerify` instruction data buffer into `out`.
/// Used by SDK/test harnesses to construct valid or custom-index (`ix_index`) payloads.
#[inline]
pub fn write_ed25519_ix_data(
    signers: &[[u8; 32]],
    signatures: &[[u8; 64]],
    message: &[u8],
    ix_index: u16,
    out: &mut [u8],
) -> Result<usize, ProgramError> {
    if signers.is_empty() || signers.len() != signatures.len() || signers.len() > 8 {
        return Err(ProgramError::InvalidArgument);
    }
    let n = signers.len();
    let headers_len = 2 + n * 14;
    let pks_offset = headers_len;
    let sigs_offset = pks_offset + n * 32;
    let msg_offset = sigs_offset + n * 64;
    let total_len = msg_offset + message.len();
    if out.len() < total_len {
        return Err(ProgramError::AccountDataTooSmall);
    }

    out[0] = n as u8;
    out[1] = 0;

    for i in 0..n {
        let h_pos = 2 + i * 14;
        let pk_off = (pks_offset + i * 32) as u16;
        let sig_off = (sigs_offset + i * 64) as u16;
        let msg_off = msg_offset as u16;
        let msg_sz = message.len() as u16;

        out[h_pos..h_pos + 2].copy_from_slice(&sig_off.to_le_bytes());
        out[h_pos + 2..h_pos + 4].copy_from_slice(&ix_index.to_le_bytes());
        out[h_pos + 4..h_pos + 6].copy_from_slice(&pk_off.to_le_bytes());
        out[h_pos + 6..h_pos + 8].copy_from_slice(&ix_index.to_le_bytes());
        out[h_pos + 8..h_pos + 10].copy_from_slice(&msg_off.to_le_bytes());
        out[h_pos + 10..h_pos + 12].copy_from_slice(&msg_sz.to_le_bytes());
        out[h_pos + 12..h_pos + 14].copy_from_slice(&ix_index.to_le_bytes());

        out[pk_off as usize..pk_off as usize + 32].copy_from_slice(&signers[i]);
        out[sig_off as usize..sig_off as usize + 64].copy_from_slice(&signatures[i]);
    }
    out[msg_offset..total_len].copy_from_slice(message);
    Ok(total_len)
}

/// Helper to wrap one instruction `(program_id, ix_data)` into a valid `Sysvar1nstructions`
/// account data buffer at `ix_index = 0`.
#[inline]
pub fn write_single_sysvar_instructions(
    program_id: &[u8; 32],
    ix_data: &[u8],
    out: &mut [u8],
) -> Result<usize, ProgramError> {
    // Layout:
    // 0..2: num_ixs = 1 (u16 LE)
    // 2..4: ix_0_offset = 4 (u16 LE)
    // 4..6: num_accounts = 0 (u16 LE)
    // 6..38: program_id (32 B)
    // 38..40: data_len (u16 LE)
    // 40..40+len: ix_data
    // 40+len..42+len: current_ix_idx = 1 (u16 LE)
    let total_len = 42 + ix_data.len();
    if out.len() < total_len {
        return Err(ProgramError::AccountDataTooSmall);
    }
    out[0..2].copy_from_slice(&1u16.to_le_bytes());
    out[2..4].copy_from_slice(&4u16.to_le_bytes());
    out[4..6].copy_from_slice(&0u16.to_le_bytes());
    out[6..38].copy_from_slice(program_id);
    out[38..40].copy_from_slice(&(ix_data.len() as u16).to_le_bytes());
    out[40..40 + ix_data.len()].copy_from_slice(ix_data);
    out[40 + ix_data.len()..total_len].copy_from_slice(&1u16.to_le_bytes());
    Ok(total_len)
}

/// Computes SHA-256 over `chunks` (`sol_sha256` syscall on SBF; zero-dependency FIPS 180-4 SHA-256 on host).
#[inline(never)]
pub fn sha256_bytes(chunks: &[&[u8]]) -> [u8; 32] {
    #[cfg(target_os = "solana")]
    {
        #[repr(C)]
        #[derive(Copy, Clone)]
        struct SolSlice {
            addr: *const u8,
            len: u64,
        }
        let mut sol_slices = [SolSlice {
            addr: core::ptr::null(),
            len: 0,
        }; 8];
        let n = chunks.len().min(8);
        for (dst, &chunk) in sol_slices.iter_mut().zip(chunks.iter().take(8)) {
            *dst = SolSlice {
                addr: chunk.as_ptr(),
                len: chunk.len() as u64,
            };
        }
        let mut out = [0u8; 32];
        unsafe {
            let _ = pinocchio::syscalls::sol_sha256(
                sol_slices.as_ptr() as *const u8,
                n as u64,
                out.as_mut_ptr(),
            );
        }
        out
    }
    #[cfg(not(target_os = "solana"))]
    {
        const K: [u32; 64] = [
            0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4,
            0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe,
            0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f,
            0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7,
            0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc,
            0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
            0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116,
            0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
            0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
            0xc67178f2,
        ];
        let mut h: [u32; 8] = [
            0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab,
            0x5be0cd19,
        ];
        let mut msg = std::vec::Vec::new();
        for c in chunks {
            msg.extend_from_slice(c);
        }
        let bit_len = (msg.len() as u64) * 8;
        msg.push(0x80);
        while (msg.len() % 64) != 56 {
            msg.push(0);
        }
        msg.extend_from_slice(&bit_len.to_be_bytes());
        let (blocks, _) = msg.as_chunks::<64>();
        for block in blocks {
            let mut w = [0u32; 64];
            for (i, word) in w.iter_mut().take(16).enumerate() {
                let b = i * 4;
                *word = u32::from_be_bytes([block[b], block[b + 1], block[b + 2], block[b + 3]]);
            }
            for i in 16..64 {
                let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
                let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
                w[i] = w[i - 16]
                    .wrapping_add(s0)
                    .wrapping_add(w[i - 7])
                    .wrapping_add(s1);
            }
            let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) =
                (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
            for i in 0..64 {
                let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
                let ch = (e & f) ^ ((!e) & g);
                let temp1 = hh
                    .wrapping_add(s1)
                    .wrapping_add(ch)
                    .wrapping_add(K[i])
                    .wrapping_add(w[i]);
                let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
                let maj = (a & b) ^ (a & c) ^ (b & c);
                let temp2 = s0.wrapping_add(maj);
                hh = g;
                g = f;
                f = e;
                e = d.wrapping_add(temp1);
                d = c;
                c = b;
                b = a;
                a = temp1.wrapping_add(temp2);
            }
            h[0] = h[0].wrapping_add(a);
            h[1] = h[1].wrapping_add(b);
            h[2] = h[2].wrapping_add(c);
            h[3] = h[3].wrapping_add(d);
            h[4] = h[4].wrapping_add(e);
            h[5] = h[5].wrapping_add(f);
            h[6] = h[6].wrapping_add(g);
            h[7] = h[7].wrapping_add(hh);
        }
        let mut out = [0u8; 32];
        for (i, word) in h.iter().enumerate() {
            out[i * 4..(i + 1) * 4].copy_from_slice(&word.to_be_bytes());
        }
        out
    }
}

/// Verifies a sorted-pair SHA-256 Merkle proof for a DCR council member (`dcr_council_merkle_root`).
/// Trailing proof format: `[proof_len: u8, sibling_0: [u8; 32], ..., sibling_{k-1}: [u8; 32]]` (`k <= 8`).
#[inline(never)]
pub fn verify_council_merkle_proof(
    signer_pubkey: &[u8; 32],
    merkle_root: &[u8; 32],
    proof_payload: &[u8],
) -> bool {
    let Some(&depth_byte) = proof_payload.first() else {
        return false;
    };
    let depth = depth_byte as usize;
    let Some(siblings) = proof_payload.get(1..1 + depth * 32) else {
        return false;
    };
    if *merkle_root == [0u8; 32] || depth > 8 {
        return false;
    }
    let mut node = sha256_bytes(&[b"MERIDIAN_COUNCIL_LEAF_V1", signer_pubkey.as_slice()]);
    let (sib_chunks, _) = siblings.as_chunks::<32>();
    for sib in sib_chunks {
        node = if node.as_slice() <= sib.as_slice() {
            sha256_bytes(&[node.as_slice(), sib.as_slice()])
        } else {
            sha256_bytes(&[sib.as_slice(), node.as_slice()])
        };
    }
    &node == merkle_root
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_hex_bytes(hex: &str) -> [u8; 98] {
        let b = hex.as_bytes();
        assert_eq!(b.len(), 196);
        let mut out = [0u8; 98];
        let mut i = 0usize;
        while i < 98 {
            let hi = (b[i * 2] as char).to_digit(16).unwrap() as u8;
            let lo = (b[i * 2 + 1] as char).to_digit(16).unwrap() as u8;
            out[i] = (hi << 4) | lo;
            i += 1;
        }
        out
    }

    /// `[P0-6]` Golden byte-exact regression test against the official
    /// `pyth-network/pyth-lazer-public/sdk/rust/protocol/src/payload/standard.rs` `SolanaMessage.payload`
    /// fixture (98 bytes = `0x0062`, 13 properties including Price, BestBid, BestAsk, PublisherCount,
    /// Exponent, Confidence, FundingRate/Ts/Interval, MarketSession, EmaPrice, EmaConfidence, FeedUpdateTs).
    #[test]
    fn test_p0_6_official_pyth_lazer_public_golden_payload() {
        let payload = decode_hex_bytes(
            "75d3c7934077d115064b06000301010000000d009032fc171b060000014e3a0cff1a06000002bcda8a211b06000003120004f8ff05fc0b7159000000000600070008000900000aa06616362e0600000b804f93312e0600000c014077d115064b0600",
        );
        let batch = parse_official_pyth_lazer_payload(&payload)
            .expect("must decode official pyth-lazer-public golden payload");
        assert_eq!(batch.timestamp_us, 1_771_339_368_200_000);
        assert_eq!(batch.feed_count, 1);
        let feed = batch.find_by_id(1).expect("feed_id 1 present");
        // Raw price = 6_713_436_287_632 * 10^-8 => 67_134_362_876 micro-USDC ($67,134.362876)
        assert_eq!(feed.price_micro_usdc, 67_134_362_876);
        // `[P1-5]` Raw EMA price (tag 10 = 0x0000062e361666a0 = 6_795_545_700_000 * 10^-8) => 67_955_457_000 micro-USDC
        assert_eq!(feed.ema_price_micro_usdc, 67_955_457_000);
        // Raw confidence = 1_500_580_860 -> floor(1_500_580_860 * 10_000 / 6_713_436_287_632) = 2 bps
        let expected_conf_bps = ((1_500_580_860u128 * 10_000) / 6_713_436_287_632u128) as u16;
        assert_eq!(feed.conf_bps, expected_conf_bps);
        assert_eq!(feed.conf_bps, 2);
    }

    #[test]
    fn test_r2_lazer_requires_confidence_and_bounds_storage_signer_count() {
        // 1. `[R2-P1-1]` Official payload omitting `LAZER_PROP_CONFIDENCE` MUST fail closed!
        let mut no_conf_msg = [0u8; 31];
        no_conf_msg[0..4].copy_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_le_bytes());
        no_conf_msg[4..12].copy_from_slice(&1_700_000_000_000_000u64.to_le_bytes());
        no_conf_msg[12] = 1; // channel
        no_conf_msg[13] = 1; // feed_count
        no_conf_msg[14..18].copy_from_slice(&6u32.to_le_bytes()); // feed_id = 6
        no_conf_msg[18] = 2; // only PRICE + EXPONENT (no CONFIDENCE!)
        no_conf_msg[19] = LAZER_PROP_PRICE;
        no_conf_msg[20..28].copy_from_slice(&15_000_000_000i64.to_le_bytes());
        no_conf_msg[28] = LAZER_PROP_EXPONENT;
        no_conf_msg[29..31].copy_from_slice(&(-8i16).to_le_bytes());
        assert_eq!(
            parse_official_pyth_lazer_payload(&no_conf_msg),
            Err(oracle_err())
        );

        // 2. `[R2-P1-1]` Official payload with `LAZER_PROP_CONFIDENCE == 0` (`None`) MUST fail closed!
        let mut zero_conf_msg = [0u8; 40];
        zero_conf_msg[..31].copy_from_slice(&no_conf_msg);
        zero_conf_msg[18] = 3;
        zero_conf_msg[31] = LAZER_PROP_CONFIDENCE;
        zero_conf_msg[32..40].copy_from_slice(&0i64.to_le_bytes());
        assert_eq!(
            parse_official_pyth_lazer_payload(&zero_conf_msg),
            Err(oracle_err())
        );

        // Positive confidence succeeds:
        zero_conf_msg[32..40].copy_from_slice(&15_000_000i64.to_le_bytes());
        let ok_batch = parse_official_pyth_lazer_payload(&zero_conf_msg).unwrap();
        assert_eq!(ok_batch.find_by_id(6).unwrap().conf_bps, 10);

        // `[R3-P2-1]` Big-endian magic MUST be rejected (strict LE `0x93C7_D375` only):
        let mut be_magic_msg = zero_conf_msg;
        be_magic_msg[0..4].copy_from_slice(&PYTH_LAZER_OFFICIAL_MAGIC.to_be_bytes());
        assert_eq!(
            parse_official_pyth_lazer_payload(&be_magic_msg),
            Err(oracle_err())
        );

        // 3. `[R2-P2-1]` Official 381 B Storage strictly bounds scan by `storage_bytes[80]` (`num_trusted_signers`)
        let now_ts_s = 1_700_000_000i64;
        let active_signer = [0x11u8; 32];
        let revoked_stale_signer = [0x22u8; 32];
        let storage = crate::loader::SvmTestAccount::new(
            PYTH_LAZER_STORAGE_ID,
            PYTH_LAZER_PROGRAM_ID,
            false,
            false,
            1,
            381,
        );
        {
            let data = storage.data_mut();
            data[PYTH_LAZER_STORAGE_SIGNERS_OFFSET - 1] = 1; // num_trusted_signers = 1
            let s0 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET;
            data[s0..s0 + 32].copy_from_slice(&active_signer);
            data[s0 + 32..s0 + 40].copy_from_slice(&(now_ts_s + 3_600).to_le_bytes());
            // Slot 1 still holds an unexpired stale key beyond `num_trusted_signers`!
            let s1 = PYTH_LAZER_STORAGE_SIGNERS_OFFSET + PYTH_LAZER_SIGNER_ENTRY_LEN;
            data[s1..s1 + 32].copy_from_slice(&revoked_stale_signer);
            data[s1 + 32..s1 + 40].copy_from_slice(&(now_ts_s + 3_600).to_le_bytes());
        }
        assert!(verify_lazer_storage_signer(
            &storage.as_account_info(),
            &active_signer,
            now_ts_s,
        )
        .is_ok());
        assert_eq!(
            verify_lazer_storage_signer(
                &storage.as_account_info(),
                &revoked_stale_signer,
                now_ts_s,
            ),
            Err(ed25519_err())
        );
        // Expired active signer MUST also fail:
        assert_eq!(
            verify_lazer_storage_signer(
                &storage.as_account_info(),
                &active_signer,
                now_ts_s + 3_600,
            ),
            Err(ed25519_err())
        );

        #[cfg(feature = "mainnet-strict")]
        {
            storage.data_mut()[PYTH_LAZER_STORAGE_SIGNERS_OFFSET - 1] = 0;
            assert_eq!(
                verify_lazer_storage_signer(
                    &storage.as_account_info(),
                    &active_signer,
                    now_ts_s,
                ),
                Err(ed25519_err())
            );
        }
    }
}
