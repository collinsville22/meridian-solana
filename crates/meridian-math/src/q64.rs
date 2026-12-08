//! Signed `Q64.64` (`i128`) fixed-point primitives, `AlignedI128`, and directed rounding helpers.

use crate::i256::{div_u256_by_u128, isqrt_u256, mul_u128_wide, mul_u128_wide_inline};
use bytemuck::{Pod, Zeroable};

/// Canonical `1.0` in signed `Q64.64` fixed-point (`1 << 64`).
pub const ONE_Q64: i128 = 1i128 << 64;

/// Alias for `ONE_Q64` used by workspace constants.
pub const ONE_Q64_I128: i128 = ONE_Q64;

/// Canonical `0.5` in signed `Q64.64` fixed-point (`1 << 63`).
pub const HALF_Q64: i128 = 1i128 << 63;

/// Maximum standardized Gaussian score domain clamp `|z| <= 6.0` in `Q64.64`.
pub const MAX_Z_Q64: i128 = 6i128 << 64;

/// Alias for `MAX_Z_Q64`.
pub const MAX_SCORE_Z_Q64: i128 = MAX_Z_Q64;

/// Minimum effective time-to-expiry floor (`60` seconds) before terminal freeze.
pub const MIN_TAU_EFF_SECONDS: i64 = 60;

/// Basis points scale (`10_000 bps = 100% = $1.00`).
pub const BPS_SCALE: i128 = 10_000;

/// Micro-USDC scale (`1_000_000 micro-USDC = $1.00 USDC`).
pub const MICRO_USDC_SCALE: i128 = 1_000_000;

/// Maximum safe `u128` quotient before converting to signed `i128`.
const MAX_I128_MAG: u128 = i128::MAX as u128;

/// 8-byte aligned wrapper around signed `Q64.64` (`i128`) values.
///
/// Defeats the `rustc 1.78+` / `1.96` 16-byte `i128` alignment trap when zero-copy casting
/// SVM account buffers guaranteed only to 8-byte (`+0x58`) alignment.
#[repr(C, align(8))]
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq, Pod, Zeroable)]
pub struct AlignedI128 {
    pub lo: u64,
    pub hi: i64,
}

const _: () = {
    assert!(core::mem::size_of::<AlignedI128>() == 16);
    assert!(core::mem::align_of::<AlignedI128>() == 8);
};

impl AlignedI128 {
    pub const ZERO: Self = Self { lo: 0, hi: 0 };
    pub const ONE_Q64: Self = Self { lo: 0, hi: 1 };

    #[inline(always)]
    pub const fn from_i128(v: i128) -> Self {
        Self {
            lo: v as u64,
            hi: (v >> 64) as i64,
        }
    }

    #[inline(always)]
    pub const fn to_i128(self) -> i128 {
        ((self.hi as i128) << 64) | (self.lo as u128 as i128)
    }

    #[inline(always)]
    pub const fn saturating_add(self, rhs: i128) -> Self {
        Self::from_i128(self.to_i128().saturating_add(rhs))
    }

    #[inline(always)]
    pub const fn saturating_sub(self, rhs: i128) -> Self {
        Self::from_i128(self.to_i128().saturating_sub(rhs))
    }
}

/// Signed `Q64.64` multiplication rounded strictly toward $-\infty$ (`floor`).
#[inline(never)]
pub const fn mul_q64_floor(a: i128, b: i128) -> i128 {
    if a == 0 || b == 0 {
        return 0;
    }
    let neg = (a < 0) ^ (b < 0);
    let (lo, hi) = mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    if hi >= (1u128 << 63) {
        return if neg { i128::MIN } else { i128::MAX };
    }
    let q = (lo >> 64) | (hi << 64);
    let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
    if !neg {
        q as i128
    } else if rem != 0 {
        -(q as i128) - 1
    } else {
        -(q as i128)
    }
}

/// Signed `Q64.64` multiplication rounded strictly toward $+\infty$ (`ceil`).
#[inline(never)]
pub const fn mul_q64_ceil(a: i128, b: i128) -> i128 {
    if a == 0 || b == 0 {
        return 0;
    }
    let neg = (a < 0) ^ (b < 0);
    let (lo, hi) = mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    if hi >= (1u128 << 63) {
        return if neg { i128::MIN } else { i128::MAX };
    }
    let q = (lo >> 64) | (hi << 64);
    let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
    if !neg {
        if rem != 0 {
            (q as i128).saturating_add(1)
        } else {
            q as i128
        }
    } else {
        -(q as i128)
    }
}

/// Crate-internal `#[inline(always)]` signed `Q64.64` multiplication rounded to nearest.
#[inline(always)]
pub(crate) const fn mul_q64_nearest_inline(a: i128, b: i128) -> i128 {
    if a == 0 || b == 0 {
        return 0;
    }
    let neg = (a < 0) ^ (b < 0);
    let (lo, hi) = mul_u128_wide_inline(a.unsigned_abs(), b.unsigned_abs());
    if hi >= (1u128 << 63) {
        return if neg { i128::MIN } else { i128::MAX };
    }
    let q = (lo >> 64) | (hi << 64);
    let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
    let rounded = if rem >= (1u128 << 63) {
        q.saturating_add(1)
    } else {
        q
    };
    let clamped = if rounded > MAX_I128_MAG {
        MAX_I128_MAG
    } else {
        rounded
    };
    if neg {
        -(clamped as i128)
    } else {
        clamped as i128
    }
}

/// Signed `Q64.64` multiplication rounded to nearest (`rem >= 2^63` rounds away from zero).
#[inline(never)]
pub const fn mul_q64_nearest(a: i128, b: i128) -> i128 {
    mul_q64_nearest_inline(a, b)
}

/// Signed `Q64.64` division `(num << 64) / den` rounded strictly toward $-\infty$ (`floor`).
#[inline(never)]
pub const fn div_q64_floor(num: i128, den: i128) -> i128 {
    if den == 0 {
        return if num < 0 { i128::MIN } else { i128::MAX };
    }
    if num == 0 {
        return 0;
    }
    let neg = (num < 0) ^ (den < 0);
    let n_abs = num.unsigned_abs();
    let d_abs = den.unsigned_abs();
    let hi = n_abs >> 64;
    let lo = n_abs << 64;
    let (q, has_rem) = div_u256_by_u128(hi, lo, d_abs);
    let q_clamped = if q > MAX_I128_MAG { MAX_I128_MAG } else { q };
    if !neg {
        q_clamped as i128
    } else if has_rem {
        (-(q_clamped as i128)).saturating_sub(1)
    } else {
        -(q_clamped as i128)
    }
}

/// Signed `Q64.64` division `(num << 64) / den` rounded strictly toward $+\infty$ (`ceil`).
#[inline(never)]
pub const fn div_q64_ceil(num: i128, den: i128) -> i128 {
    if den == 0 {
        return if num < 0 { i128::MIN } else { i128::MAX };
    }
    if num == 0 {
        return 0;
    }
    let neg = (num < 0) ^ (den < 0);
    let n_abs = num.unsigned_abs();
    let d_abs = den.unsigned_abs();
    let hi = n_abs >> 64;
    let lo = n_abs << 64;
    let (q, has_rem) = div_u256_by_u128(hi, lo, d_abs);
    let q_clamped = if q > MAX_I128_MAG { MAX_I128_MAG } else { q };
    if !neg {
        if has_rem {
            (q_clamped as i128).saturating_add(1)
        } else {
            q_clamped as i128
        }
    } else {
        -(q_clamped as i128)
    }
}

/// Signed `Q64.64` division rounded toward zero for positive values.
#[inline(always)]
pub const fn div_q64_nearest_pos(num: i128, den: i128) -> i128 {
    div_q64_floor(num, den)
}

/// Compute $\lfloor (a \cdot b) / \text{den} \rfloor$ using a full 256-bit intermediate product.
#[inline(never)]
pub const fn mul_div_floor_q64(a: i128, b: i128, den: i128) -> i128 {
    if den == 0 {
        return i128::MAX;
    }
    if a == 0 || b == 0 {
        return 0;
    }
    let neg = ((a < 0) ^ (b < 0)) ^ (den < 0);
    let (lo, hi) = mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    let (q, has_rem) = div_u256_by_u128(hi, lo, den.unsigned_abs());
    let q_clamped = if q > MAX_I128_MAG { MAX_I128_MAG } else { q };
    if !neg {
        q_clamped as i128
    } else if has_rem {
        (-(q_clamped as i128)).saturating_sub(1)
    } else {
        -(q_clamped as i128)
    }
}

/// Compute $\lceil (a \cdot b) / \text{den} \rceil$ using a full 256-bit intermediate product.
#[inline(never)]
pub const fn mul_div_ceil_q64(a: i128, b: i128, den: i128) -> i128 {
    if den == 0 {
        return i128::MAX;
    }
    if a == 0 || b == 0 {
        return 0;
    }
    let neg = ((a < 0) ^ (b < 0)) ^ (den < 0);
    let (lo, hi) = mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    let (q, has_rem) = div_u256_by_u128(hi, lo, den.unsigned_abs());
    let q_clamped = if q > MAX_I128_MAG { MAX_I128_MAG } else { q };
    if !neg {
        if has_rem {
            (q_clamped as i128).saturating_add(1)
        } else {
            q_clamped as i128
        }
    } else {
        -(q_clamped as i128)
    }
}

/// Exact integer floor square root of a non-negative `Q64.64` number: $\lfloor \sqrt{x \cdot 2^{64}} \rfloor$.
#[inline(never)]
pub const fn sqrt_q64_floor(x_q64: i128) -> i128 {
    if x_q64 <= 0 {
        return 0;
    }
    let ux = x_q64 as u128;
    let hi = ux >> 64;
    let lo = ux << 64;
    isqrt_u256(hi, lo) as i128
}

/// Exact integer ceiling square root of a non-negative `Q64.64` number: $\lceil \sqrt{x \cdot 2^{64}} \rceil$.
#[inline(never)]
pub const fn sqrt_q64_ceil(x_q64: i128) -> i128 {
    if x_q64 <= 0 {
        return 0;
    }
    let root = sqrt_q64_floor(x_q64);
    let sq_floor = mul_q64_floor(root, root);
    if sq_floor < x_q64 {
        root + 1
    } else {
        root
    }
}

/// Convert basis points (`1..=10000`) to `Q64.64` (`bps * 2^64 / 10000`).
///
/// Uses two native 64-bit hardware divisions (`bps << 32 < 2^48`) so `__divti3` is never pulled in.
#[inline(never)]
pub const fn bps_to_q64(bps: u16) -> i128 {
    let hi_part = (bps as u64) << 32;
    let q_hi = hi_part / (BPS_SCALE as u64);
    let r_hi = hi_part % (BPS_SCALE as u64);
    let q_lo = (r_hi << 32) / (BPS_SCALE as u64);
    ((q_hi as i128) << 32) | (q_lo as i128)
}

/// Convert `Q64.64` probability in `[0, ONE_Q64]` to basis points (`0..=10000`, floor).
#[inline(never)]
pub const fn q64_to_bps_floor(x_q64: i128) -> u16 {
    if x_q64 <= 0 {
        return 0;
    }
    let scaled = mul_q64_floor(x_q64, BPS_SCALE << 64) >> 64;
    if scaled > 10_000 {
        10_000
    } else {
        scaled as u16
    }
}

/// Convert `Q64.64` probability in `[0, ONE_Q64]` to basis points (`0..=10000`, ceil).
#[inline(never)]
pub const fn q64_to_bps_ceil(x_q64: i128) -> u16 {
    if x_q64 <= 0 {
        return 0;
    }
    let prod = mul_q64_ceil(x_q64, BPS_SCALE);
    if prod > 10_000 {
        10_000
    } else {
        prod as u16
    }
}

/// $\lfloor \ln(2) \cdot 2^{64} \rceil$ for range-reduced fixed-point `ln_q64`.
const LN2_Q64_LOCAL: i128 = 12_786_308_645_202_655_660;

/// $\lfloor \sqrt{2} \cdot 2^{64} \rceil$ (`0x1_6A09_E667_F3BC_C909`) for optimal `[1/sqrt(2), sqrt(2)]` reduction.
const SQRT2_Q64_U128: u128 = 26_087_635_650_665_564_425;

/// Compile-time exact `Q64.64` odd reciprocals `round(2^64 / (2*j + 1))` for `j = 0..=11` (`1/1 .. 1/23`).
pub(crate) const LN_ODD_INV_Q64: [i128; 12] = [
    ONE_Q64,
    (((1u128 << 64) + 1) / 3) as i128,
    (((1u128 << 64) + 2) / 5) as i128,
    (((1u128 << 64) + 3) / 7) as i128,
    (((1u128 << 64) + 4) / 9) as i128,
    (((1u128 << 64) + 5) / 11) as i128,
    (((1u128 << 64) + 6) / 13) as i128,
    (((1u128 << 64) + 7) / 15) as i128,
    (((1u128 << 64) + 8) / 17) as i128,
    (((1u128 << 64) + 9) / 19) as i128,
    (((1u128 << 64) + 10) / 21) as i128,
    (((1u128 << 64) + 11) / 23) as i128,
];

/// Pure `#![no_std]` fixed-point natural logarithm $\ln(x)$ in signed `Q64.64` (`0` floats, `< 4 ULP`).
///
/// Reduces $x = m \cdot 2^k$ with $m \in [1/\sqrt{2}, \sqrt{2}]$ and evaluates the rapidly convergent
/// atanh series $\ln(m) = 2t \sum_{j=0}^{11} \frac{t^{2j}}{2j+1}$ for $t = \frac{m-1}{m+1} \in [-0.1716, 0.1716]$.
/// Returns `i128::MIN` for non-positive inputs `x_q64 <= 0`.
#[inline(never)]
pub const fn ln_q64(x_q64: i128) -> i128 {
    if x_q64 <= 0 {
        return i128::MIN;
    }
    if x_q64 == ONE_Q64 {
        return 0;
    }
    let ux = x_q64 as u128;
    let bit_pos = 127i32 - (ux.leading_zeros() as i32);
    let mut k = bit_pos - 64;
    let mut m: u128 = if k > 0 {
        let shift = k as u32;
        (ux + (1u128 << (shift - 1))) >> shift
    } else if k < 0 {
        ux << ((-k) as u32)
    } else {
        ux
    };
    if m > SQRT2_Q64_U128 {
        m = (m + 1) >> 1;
        k += 1;
    }
    let m_i128 = m as i128;
    let t = div_q64_floor(m_i128 - ONE_Q64, m_i128 + ONE_Q64);
    let t2 = mul_q64_nearest(t, t);

    let mut acc = LN_ODD_INV_Q64[11];
    let mut j = 11usize;
    while j > 0 {
        j -= 1;
        acc = LN_ODD_INV_Q64[j] + mul_q64_nearest(t2, acc);
    }
    let ln_m = mul_q64_nearest(t, acc) << 1;
    (k as i128) * LN2_Q64_LOCAL + ln_m
}

/// Exact non-negative $|\ln(\text{num} / \text{den})|$ in `Q64.64` (`0` floats), avoiding premature
/// precision loss on arbitrary positive `u64` ratios (e.g. spot $S_t$ vs strike $K$).
#[inline(never)]
pub const fn abs_ln_ratio_q64(num: u64, den: u64) -> i128 {
    if num == 0 || den == 0 || num == den {
        return 0;
    }
    let (hi, lo) = if num > den { (num, den) } else { (den, num) };
    let ratio_q64 = div_q64_floor(hi as i128, lo as i128);
    let l = ln_q64(ratio_q64);
    if l < 0 {
        0
    } else {
        l
    }
}
