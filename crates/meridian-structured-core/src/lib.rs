#![no_std]
#![deny(clippy::float_arithmetic)]
#![deny(unsafe_op_in_unsafe_fn)]
#![deny(non_snake_case)]

//! Pure `#![no_std]` zero-copy state, payloads, Intent-Aware OP-AMM DP, all 14 institutional
//! structured note templates (`0..=13`), and 2-step Fair-Genesis math for `meridian-structured`.
//! Zero Solana syscall dependencies and zero float arithmetic.

#[cfg(test)]
extern crate std;

use bytemuck::{Pod, Zeroable};
pub use meridian_math::AlignedI128;

pub mod error;
pub mod genesis;
pub mod op_amm;
pub mod payloads;
pub mod state;
pub mod templates;

pub use error::*;
pub use genesis::*;
pub use op_amm::*;
pub use payloads::*;
pub use state::*;
pub use templates::*;

/// Canonical Base58 program ID string for `meridian-structured`.
#[cfg(not(feature = "devnet-ids"))]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_STR: &str = "MerdStruc1111111111111111111111111111111111";
#[cfg(feature = "devnet-ids")]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_STR: &str = "6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq";

/// Canonical 32-byte program ID for `meridian-structured`.
#[cfg(not(feature = "devnet-ids"))]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES: [u8; 32] = [
    5, 74, 107, 114, 110, 7, 198, 15, 27, 43, 244, 131, 123, 32, 104, 40, 169, 89, 114, 229, 37,
    174, 78, 117, 232, 39, 186, 60, 0, 0, 0, 0,
];
#[cfg(feature = "devnet-ids")]
pub const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES: [u8; 32] = [
    78, 48, 156, 57, 193, 198, 131, 60, 134, 178, 59, 130, 166, 214, 38, 207, 72, 149, 192, 227,
    204, 252, 156, 13, 179, 173, 75, 210, 26, 197, 14, 234,
];

/// Canonical 32-byte program ID for `meridian-clearing`.
#[cfg(not(feature = "devnet-ids"))]
pub const MERIDIAN_CLEARING_PROGRAM_ID_BYTES: [u8; 32] = [
    5, 74, 107, 104, 209, 16, 56, 188, 45, 238, 167, 92, 67, 52, 31, 27, 234, 62, 146, 247, 17,
    172, 97, 35, 164, 50, 83, 107, 244, 232, 0, 0,
];
#[cfg(feature = "devnet-ids")]
pub const MERIDIAN_CLEARING_PROGRAM_ID_BYTES: [u8; 32] = [
    79, 123, 44, 138, 117, 3, 186, 253, 86, 69, 211, 0, 205, 103, 5, 29, 75, 35, 32, 18, 170, 254,
    204, 234, 58, 255, 244, 254, 58, 17, 161, 211,
];

// 8-byte ASCII + version account discriminators (Little-Endian u64)
pub const DISC_STRUCTURED_NOTE_SERIES: u64 = 0x0153_4e53_4452_454d; // "MERDSNS\x01"
pub const DISC_NOTE_RECEIPT_ACCOUNT: u64 = 0x0143_524e_4452_454d; // "MERDNRC\x01"
pub const DISC_OP_AMM_POOL_STATE: u64 = 0x014d_4150_4452_454d; // "MERDPAM\x01"
pub const DISC_FAIR_GENESIS_AUCTION: u64 = 0x0141_4746_4452_454d; // "MERDFGA\x01"
pub const DISC_GENESIS_BID_RECEIPT: u64 = 0x0152_4247_4452_454d; // "MERDGBR\x01"
pub const DISC_SERIES_POOL_BINDING: u64 = 0x0142_5053_4452_454d; // "MERDSPB\x01"

// Locked byte footprints
pub const STRUCTURED_LEG_DESC_SIZE: usize = 32;
pub const STRUCTURED_NOTE_SERIES_SIZE: usize = 512;
pub const NOTE_RECEIPT_ACCOUNT_SIZE: usize = 256;
pub const OP_AMM_POOL_STATE_SIZE: usize = 512;
pub const FAIR_GENESIS_AUCTION_SIZE: usize = 8_192;
pub const GENESIS_BID_RECEIPT_SIZE: usize = 128;
pub const SERIES_POOL_BINDING_SIZE: usize = 32;

// Canonical PDA seed prefixes
pub const SEED_NOTE_SERIES: &[u8] = b"meridian_note_series";
pub const SEED_SERIES_AUTH: &[u8] = b"meridian_series_auth";
pub const SEED_NOTE_RECEIPT: &[u8] = b"meridian_note_receipt";
pub const SEED_OP_AMM_POOL: &[u8] = b"meridian_op_amm_pool";
pub const SEED_SERIES_POOL: &[u8] = b"meridian_series_pool";
pub const SEED_FAIR_GENESIS: &[u8] = b"meridian_fair_genesis";
pub const SEED_AUCTION_AUTH: &[u8] = b"meridian_auction_auth";
pub const SEED_GENESIS_BID: &[u8] = b"meridian_genesis_bid";
pub const SEED_SERIES_RECEIPT_MINT: &[u8] = b"meridian_series_receipt_mint";
pub const SEED_SERIES_USDC_VAULT: &[u8] = b"meridian_series_usdc_vault";
pub const SEED_GENESIS_USDC_VAULT: &[u8] = b"meridian_genesis_usdc_vault";
pub const SEED_GENESIS_TOKEN_VAULT: &[u8] = b"meridian_genesis_token_vault";

/// Trait implemented by all zero-copy `#[repr(C, align(8))]` `meridian-structured` state accounts.
pub trait MeridianAccountPod: Pod + Zeroable {
    const DISCRIMINATOR: u64;
    const EXACT_SIZE: usize;
}

/// Exact unsigned `floor((a * b) / den)` via `mul_u128_wide` + `div_u256_by_u128`
/// (eliminates `__udivti3` and division-by-zero panic sites in SBF `.text`).
#[inline(never)]
pub const fn mul_div_u128_floor(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = meridian_math::mul_u128_wide(a, b);
    let (q, _) = meridian_math::div_u256_by_u128(hi, lo, den);
    q
}

/// Exact unsigned `ceil((a * b) / den)` via `mul_u128_wide` + `div_u256_by_u128`.
#[inline(never)]
pub const fn mul_div_u128_ceil(a: u128, b: u128, den: u128) -> u128 {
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
pub const fn div_u128_rem(num: u128, den: u128) -> (u128, u128) {
    match meridian_math::div_u256_by_u128_checked(0, num, den) {
        Some((q, r, _)) => (q, r),
        None => (0, 0),
    }
}

/// Exact unsigned `floor(num / den)` via `div_u256_by_u128` (zero `__udivti3`).
#[inline(always)]
pub const fn div_u128_floor(num: u128, den: u128) -> u128 {
    if den == 0 {
        return 0;
    }
    let (q, _) = meridian_math::div_u256_by_u128(0, num, den);
    q
}

/// Exact signed truncating-toward-zero `(a * b) / den` via `mul_u128_wide` + `div_u256_by_u128`.
#[inline(never)]
pub const fn mul_div_i128_trunc(a: i128, b: i128, den: i128) -> i128 {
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

/// Exact unsigned ratio `floor((num << 64) / den)` as `Q64.64` `i128` (zero `__udivti3`).
#[inline(never)]
pub const fn div_u128_to_q64(num: u128, den: u128) -> i128 {
    if den == 0 || num == 0 {
        return 0;
    }
    let hi = num >> 64;
    let lo = num << 64;
    let (q, _) = meridian_math::div_u256_by_u128(hi, lo, den);
    let max_mag = i128::MAX as u128;
    if q > max_mag {
        i128::MAX
    } else {
        q as i128
    }
}

/// Convert signed basis points (`10_000 = 1.0`) to `Q64.64` `i128`.
#[inline(always)]
pub const fn signed_bps_to_q64(bps: i64) -> i128 {
    if bps == 0 {
        return 0;
    }
    let neg = bps < 0;
    let abs_bps = bps.unsigned_abs() as u128;
    let q = div_u128_to_q64(abs_bps, 10_000);
    if neg {
        -q
    } else {
        q
    }
}

/// Pure `#![no_std]` FIPS 180-4 streaming SHA-256 implementation (zero heap, zero syscalls).
pub struct Sha256 {
    state: [u32; 8],
    buf: [u8; 64],
    buf_len: usize,
    total_len: u64,
}

impl Sha256 {
    const K: [u32; 64] = [
        0x428a_2f98,
        0x7137_4491,
        0xb5c0_fbcf,
        0xe9b5_dba5,
        0x3956_c25b,
        0x59f1_11f1,
        0x923f_82a4,
        0xab1c_5ed5,
        0xd807_aa98,
        0x1283_5b01,
        0x2431_85be,
        0x550c_7dc3,
        0x72be_5d74,
        0x80de_b1fe,
        0x9bdc_06a7,
        0xc19b_f174,
        0xe49b_69c1,
        0xefbe_4786,
        0x0fc1_9dc6,
        0x240c_a1cc,
        0x2de9_2c6f,
        0x4a74_84aa,
        0x5cb0_a9dc,
        0x76f9_88da,
        0x983e_5152,
        0xa831_c66d,
        0xb003_27c8,
        0xbf59_7fc7,
        0xc6e0_0bf3,
        0xd5a7_9147,
        0x06ca_6351,
        0x1429_2967,
        0x27b7_0a85,
        0x2e1b_2138,
        0x4d2c_6dfc,
        0x5338_0d13,
        0x650a_7354,
        0x766a_0abb,
        0x81c2_c92e,
        0x9272_2c85,
        0xa2bf_e8a1,
        0xa81a_664b,
        0xc24b_8b70,
        0xc76c_51a3,
        0xd192_e819,
        0xd699_0624,
        0xf40e_3585,
        0x106a_a070,
        0x19a4_c116,
        0x1e37_6c08,
        0x2748_774c,
        0x34b0_bcb5,
        0x391c_0cb3,
        0x4ed8_aa4a,
        0x5b9c_ca4f,
        0x682e_6ff3,
        0x748f_82ee,
        0x78a5_636f,
        0x84c8_7814,
        0x8cc7_0208,
        0x90be_fffa,
        0xa450_6ceb,
        0xbef9_a3f7,
        0xc671_78f2,
    ];

    pub const fn new() -> Self {
        Self {
            state: [
                0x6a09_e667,
                0xbb67_ae85,
                0x3c6e_f372,
                0xa54f_f53a,
                0x510e_527f,
                0x9b05_688c,
                0x1f83_d9ab,
                0x5be0_cd19,
            ],
            buf: [0u8; 64],
            buf_len: 0,
            total_len: 0,
        }
    }

    #[inline(never)]
    fn compress_block(state: &mut [u32; 8], block: &[u8; 64]) {
        let mut w = [0u32; 64];
        let mut i = 0usize;
        while i < 16 {
            let b = i * 4;
            w[i] = u32::from_be_bytes([block[b], block[b + 1], block[b + 2], block[b + 3]]);
            i += 1;
        }
        let mut t = 16usize;
        while t < 64 {
            let s0 = w[t - 15].rotate_right(7) ^ w[t - 15].rotate_right(18) ^ (w[t - 15] >> 3);
            let s1 = w[t - 2].rotate_right(17) ^ w[t - 2].rotate_right(19) ^ (w[t - 2] >> 10);
            w[t] = w[t - 16]
                .wrapping_add(s0)
                .wrapping_add(w[t - 7])
                .wrapping_add(s1);
            t += 1;
        }

        let mut a = state[0];
        let mut b = state[1];
        let mut c = state[2];
        let mut d = state[3];
        let mut e = state[4];
        let mut f = state[5];
        let mut g = state[6];
        let mut h = state[7];

        let mut j = 0usize;
        while j < 64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let temp1 = h
                .wrapping_add(s1)
                .wrapping_add(ch)
                .wrapping_add(Self::K[j])
                .wrapping_add(w[j]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let temp2 = s0.wrapping_add(maj);

            h = g;
            g = f;
            f = e;
            e = d.wrapping_add(temp1);
            d = c;
            c = b;
            b = a;
            a = temp1.wrapping_add(temp2);
            j += 1;
        }

        state[0] = state[0].wrapping_add(a);
        state[1] = state[1].wrapping_add(b);
        state[2] = state[2].wrapping_add(c);
        state[3] = state[3].wrapping_add(d);
        state[4] = state[4].wrapping_add(e);
        state[5] = state[5].wrapping_add(f);
        state[6] = state[6].wrapping_add(g);
        state[7] = state[7].wrapping_add(h);
    }

    pub fn update(&mut self, data: &[u8]) {
        self.total_len = self.total_len.wrapping_add(data.len() as u64);
        let mut idx = 0usize;
        if self.buf_len > 0 {
            let need = 64usize.saturating_sub(self.buf_len);
            let take = need.min(data.len());
            self.buf[self.buf_len..self.buf_len + take].copy_from_slice(&data[..take]);
            self.buf_len += take;
            idx += take;
            if self.buf_len == 64 {
                let blk = self.buf;
                Self::compress_block(&mut self.state, &blk);
                self.buf_len = 0;
            }
        }
        while idx + 64 <= data.len() {
            let mut blk = [0u8; 64];
            blk.copy_from_slice(&data[idx..idx + 64]);
            Self::compress_block(&mut self.state, &blk);
            idx += 64;
        }
        let rem = data.len().saturating_sub(idx);
        if rem > 0 {
            self.buf[..rem].copy_from_slice(&data[idx..]);
            self.buf_len = rem;
        }
    }

    pub fn finalize(mut self) -> [u8; 32] {
        let bit_len = self.total_len.wrapping_mul(8);
        self.buf[self.buf_len] = 0x80;
        self.buf_len += 1;
        if self.buf_len > 56 {
            self.buf[self.buf_len..64].fill(0);
            let blk = self.buf;
            Self::compress_block(&mut self.state, &blk);
            self.buf_len = 0;
        }
        self.buf[self.buf_len..56].fill(0);
        self.buf[56..64].copy_from_slice(&bit_len.to_be_bytes());
        let blk = self.buf;
        Self::compress_block(&mut self.state, &blk);

        let mut out = [0u8; 32];
        let mut i = 0usize;
        while i < 8 {
            out[i * 4..i * 4 + 4].copy_from_slice(&self.state[i].to_be_bytes());
            i += 1;
        }
        out
    }
}

impl Default for Sha256 {
    fn default() -> Self {
        Self::new()
    }
}

/// Compute pure `#![no_std]` SHA-256 over a slice of byte slices.
#[inline(never)]
pub fn sha256_slices(chunks: &[&[u8]]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for chunk in chunks {
        hasher.update(chunk);
    }
    hasher.finalize()
}

/// Non-generic mutable byte-slice validator for `load_pod_mut<T>`.
#[inline(never)]
pub fn load_pod_mut_raw(
    bytes: &mut [u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> StructuredResult<&mut [u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(StructuredError::InvalidAccountSize);
    }
    let ptr = bytes.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(StructuredError::InvalidAlignment);
    }
    let disc = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    if disc != expected_disc {
        return Err(StructuredError::InvalidDiscriminator);
    }
    Ok(&mut bytes[..exact_size])
}

/// Non-generic immutable byte-slice validator for `load_pod_ref<T>`.
#[inline(never)]
pub fn load_pod_ref_raw(
    bytes: &[u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> StructuredResult<&[u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(StructuredError::InvalidAccountSize);
    }
    let ptr = bytes.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(StructuredError::InvalidAlignment);
    }
    let disc = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    if disc != expected_disc {
        return Err(StructuredError::InvalidDiscriminator);
    }
    Ok(&bytes[..exact_size])
}

/// Non-generic byte-slice initializer for `init_pod_mut<T>`.
#[inline(never)]
pub fn init_pod_raw(
    bytes: &mut [u8],
    exact_size: usize,
    align_mask: usize,
    expected_disc: u64,
) -> StructuredResult<&mut [u8]> {
    if exact_size < 8 || bytes.len() < exact_size {
        return Err(StructuredError::InvalidAccountSize);
    }
    let ptr = bytes.as_ptr();
    if (ptr as usize) & align_mask != 0 {
        return Err(StructuredError::InvalidAlignment);
    }
    let existing_disc = u64::from_le_bytes([
        bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
    ]);
    if existing_disc != 0 && existing_disc != expected_disc {
        return Err(StructuredError::InvalidDiscriminator);
    }
    if existing_disc == 0 {
        bytes[..exact_size].fill(0);
        bytes[..8].copy_from_slice(&expected_disc.to_le_bytes());
    }
    Ok(&mut bytes[..exact_size])
}

/// Zero-copy cast a mutable byte slice to `&mut T` after verifying length, alignment, and discriminator.
pub fn load_pod_mut<T: MeridianAccountPod>(bytes: &mut [u8]) -> StructuredResult<&mut T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(StructuredError::InvalidAccountSize);
    }
    let raw = load_pod_mut_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_pod_mut_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &mut *(raw.as_mut_ptr() as *mut T) })
}

/// Zero-copy cast an immutable byte slice to `&T` after verifying length, alignment, and discriminator.
pub fn load_pod_ref<T: MeridianAccountPod>(bytes: &[u8]) -> StructuredResult<&T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(StructuredError::InvalidAccountSize);
    }
    let raw = load_pod_ref_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `load_pod_ref_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &*(raw.as_ptr() as *const T) })
}

/// Zero-copy initialize an uninitialized account buffer in-place without constructing `T` on stack.
pub fn init_pod_mut<T: MeridianAccountPod>(bytes: &mut [u8]) -> StructuredResult<&mut T> {
    if core::mem::size_of::<T>() != T::EXACT_SIZE {
        return Err(StructuredError::InvalidAccountSize);
    }
    let raw = init_pod_raw(
        bytes,
        T::EXACT_SIZE,
        core::mem::align_of::<T>().saturating_sub(1),
        T::DISCRIMINATOR,
    )?;
    // SAFETY: `init_pod_raw` verified `raw.len() == T::EXACT_SIZE == size_of::<T>()` and
    // alignment to `align_of::<T>()`; `T: Pod` allows any initialized byte pattern.
    Ok(unsafe { &mut *(raw.as_mut_ptr() as *mut T) })
}
