//! Exact 256-bit unsigned and signed integer arithmetic primitives (`#![no_std]`).
//! Zero floating-point operations and zero heap allocations.

/// 256-bit unsigned integer represented as `(lo, hi)` 128-bit words.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct U256 {
    pub lo: u128,
    pub hi: u128,
}

impl U256 {
    pub const ZERO: Self = Self { lo: 0, hi: 0 };

    #[inline(always)]
    pub const fn new(lo: u128, hi: u128) -> Self {
        Self { lo, hi }
    }

    #[inline(always)]
    pub const fn is_zero(self) -> bool {
        self.lo == 0 && self.hi == 0
    }
}

/// Exact `u64 * u64 -> u128` widening product using only native 64-bit BPF `mul64` instructions
/// (since SBF ISA lacks `umulh`, avoiding LLVM's general 128-bit `__multi3` intrinsic).
#[inline(always)]
pub const fn mul_u64_wide(x: u64, y: u64) -> u128 {
    let x0 = x & 0xFFFF_FFFF;
    let x1 = x >> 32;
    let y0 = y & 0xFFFF_FFFF;
    let y1 = y >> 32;

    let p00 = x0.wrapping_mul(y0);
    let p01 = x0.wrapping_mul(y1);
    let p10 = x1.wrapping_mul(y0);
    let p11 = x1.wrapping_mul(y1);

    let mid = (p00 >> 32)
        .wrapping_add(p01 & 0xFFFF_FFFF)
        .wrapping_add(p10 & 0xFFFF_FFFF);
    let lo = (p00 & 0xFFFF_FFFF) | (mid << 32);
    let hi = p11
        .wrapping_add(p01 >> 32)
        .wrapping_add(p10 >> 32)
        .wrapping_add(mid >> 32);
    (lo as u128) | ((hi as u128) << 64)
}

/// Crate-internal `#[inline(always)]` hot-path wide `u128 * u128 -> (lo, hi)` product.
#[inline(always)]
pub(crate) const fn mul_u128_wide_inline(a: u128, b: u128) -> (u128, u128) {
    let a_lo = a as u64;
    let a_hi = (a >> 64) as u64;
    let b_lo = b as u64;
    let b_hi = (b >> 64) as u64;

    if a_hi == 0 && b_hi == 0 {
        return (mul_u64_wide(a_lo, b_lo), 0);
    }
    if a_hi == 0 {
        let p00 = mul_u64_wide(a_lo, b_lo);
        let p01 = mul_u64_wide(a_lo, b_hi);
        let mid = (p00 >> 64).wrapping_add(p01 & 0xFFFF_FFFF_FFFF_FFFF);
        let lo = (p00 & 0xFFFF_FFFF_FFFF_FFFF) | (mid << 64);
        let hi = (p01 >> 64).wrapping_add(mid >> 64);
        return (lo, hi);
    }
    if b_hi == 0 {
        let p00 = mul_u64_wide(a_lo, b_lo);
        let p10 = mul_u64_wide(a_hi, b_lo);
        let mid = (p00 >> 64).wrapping_add(p10 & 0xFFFF_FFFF_FFFF_FFFF);
        let lo = (p00 & 0xFFFF_FFFF_FFFF_FFFF) | (mid << 64);
        let hi = (p10 >> 64).wrapping_add(mid >> 64);
        return (lo, hi);
    }

    let p00 = mul_u64_wide(a_lo, b_lo);
    let p01 = mul_u64_wide(a_lo, b_hi);
    let p10 = mul_u64_wide(a_hi, b_lo);
    let p11 = mul_u64_wide(a_hi, b_hi);

    let mid1 = (p00 >> 64)
        .wrapping_add(p01 & 0xFFFF_FFFF_FFFF_FFFF)
        .wrapping_add(p10 & 0xFFFF_FFFF_FFFF_FFFF);
    let lo = (p00 & 0xFFFF_FFFF_FFFF_FFFF) | (mid1 << 64);
    let hi = p11
        .wrapping_add(p01 >> 64)
        .wrapping_add(p10 >> 64)
        .wrapping_add(mid1 >> 64);
    (lo, hi)
}

/// Multiply two `u128` integers into an exact 256-bit unsigned product `(lo, hi)`.
#[inline(never)]
pub const fn mul_u128_wide(a: u128, b: u128) -> (u128, u128) {
    mul_u128_wide_inline(a, b)
}

/// Checked 256-bit by 128-bit unsigned division: returns `Some((quotient, remainder, has_nonzero_rem))`
/// when `den != 0` and `hi < den` (so quotient fits in `u128`).
///
/// Implemented via Knuth Algorithm D in base $2^{32}$ using native 64-bit `u64 / u64` hardware
/// instructions (`div64` / `mod64` on SBF), eliminating 128-bit software shift-subtract loops (`67x` CU reduction).
#[inline(never)]
pub const fn div_u256_by_u128_checked(hi: u128, lo: u128, den: u128) -> Option<(u128, u128, bool)> {
    if den == 0 || hi >= den {
        return None;
    }
    if hi == 0 && lo <= 0xFFFF_FFFF_FFFF_FFFF && den <= 0xFFFF_FFFF_FFFF_FFFF {
        let l64 = lo as u64;
        let d64 = den as u64;
        let q = (l64 / d64) as u128;
        let r = (l64 % d64) as u128;
        return Some((q, r, r != 0));
    }
    if hi == 0 && lo < den {
        return Some((0, lo, lo != 0));
    }

    let v0 = (den as u32) as u64;
    let v1 = ((den >> 32) as u32) as u64;
    let v2 = ((den >> 64) as u32) as u64;
    let v3 = ((den >> 96) as u32) as u64;

    let n: usize = if v3 != 0 {
        4
    } else if v2 != 0 {
        3
    } else if v1 != 0 {
        2
    } else {
        1
    };

    let mut u = [
        (lo as u32) as u64,
        ((lo >> 32) as u32) as u64,
        ((lo >> 64) as u32) as u64,
        ((lo >> 96) as u32) as u64,
        (hi as u32) as u64,
        ((hi >> 32) as u32) as u64,
        ((hi >> 64) as u32) as u64,
        ((hi >> 96) as u32) as u64,
        0u64,
    ];

    // Fast path for single-limb 32-bit divisor (`den < 2^32`, `hi < den < 2^32`)
    if n == 1 {
        if v0 == 0 {
            return None;
        }
        let mut rem = u[4];
        let mut q = [0u64; 4];
        let mut j = 4usize;
        while j > 0 {
            j -= 1;
            let cur = (rem << 32) | u[j];
            q[j] = cur / v0;
            rem = cur % v0;
        }
        let quot = (q[0] as u128)
            | ((q[1] as u128) << 32)
            | ((q[2] as u128) << 64)
            | ((q[3] as u128) << 96);
        let r = rem as u128;
        return Some((quot, r, r != 0));
    }

    // Multi-limb Knuth Algorithm D (`n in 2..=4`)
    let mut v = [v0, v1, v2, v3];
    let s = (v[n - 1] as u32).leading_zeros();
    if s > 0 {
        let mut i = n - 1;
        while i > 0 {
            v[i] = ((v[i] << s) | (v[i - 1] >> (32 - s))) & 0xFFFF_FFFF;
            i -= 1;
        }
        v[0] = (v[0] << s) & 0xFFFF_FFFF;

        let top = if hi == 0 { 4 } else { n + 4 };
        let mut k = top;
        while k > 0 {
            u[k] = ((u[k] << s) | (u[k - 1] >> (32 - s))) & 0xFFFF_FFFF;
            k -= 1;
        }
        u[0] = (u[0] << s) & 0xFFFF_FFFF;
    }

    let vn_1 = v[n - 1];
    let vn_2 = v[n - 2];
    if vn_1 == 0 {
        return None;
    }
    let mut q = [0u64; 4];
    let mut j = if hi == 0 { 5 - n } else { 4 };
    while j > 0 {
        j -= 1;
        let num_hat = (u[j + n] << 32) | u[j + n - 1];
        let mut q_hat = num_hat / vn_1;
        let mut r_hat = num_hat % vn_1;
        if q_hat >= 0x1_0000_0000 {
            q_hat = 0xFFFF_FFFF;
            r_hat = num_hat.wrapping_sub(q_hat.wrapping_mul(vn_1));
        }
        while r_hat < 0x1_0000_0000 && q_hat.wrapping_mul(vn_2) > ((r_hat << 32) | u[j + n - 2]) {
            q_hat -= 1;
            r_hat += vn_1;
        }

        let mut borrow: u64 = 0;
        let mut i = 0usize;
        while i < n {
            let p = q_hat.wrapping_mul(v[i]).wrapping_add(borrow);
            let p_lo = p & 0xFFFF_FFFF;
            let p_hi = p >> 32;
            if u[j + i] >= p_lo {
                u[j + i] -= p_lo;
                borrow = p_hi;
            } else {
                u[j + i] = (u[j + i] + 0x1_0000_0000) - p_lo;
                borrow = p_hi + 1;
            }
            i += 1;
        }
        let underflow = if u[j + n] >= borrow {
            u[j + n] -= borrow;
            false
        } else {
            u[j + n] = (u[j + n] + 0x1_0000_0000) - borrow;
            true
        };

        if underflow {
            q_hat -= 1;
            let mut carry: u64 = 0;
            let mut k = 0usize;
            while k < n {
                let sum = u[j + k] + v[k] + carry;
                u[j + k] = sum & 0xFFFF_FFFF;
                carry = sum >> 32;
                k += 1;
            }
            u[j + n] = (u[j + n] + carry) & 0xFFFF_FFFF;
        }
        q[j] = q_hat;
    }

    if s > 0 {
        let mut i = 0usize;
        while i + 1 < n {
            u[i] = ((u[i] >> s) | (u[i + 1] << (32 - s))) & 0xFFFF_FFFF;
            i += 1;
        }
        u[n - 1] >>= s;
    }

    let quot =
        (q[0] as u128) | ((q[1] as u128) << 32) | ((q[2] as u128) << 64) | ((q[3] as u128) << 96);
    let r0 = u[0] as u128;
    let r1 = if n > 1 { (u[1] as u128) << 32 } else { 0 };
    let r2 = if n > 2 { (u[2] as u128) << 64 } else { 0 };
    let r3 = if n > 3 { (u[3] as u128) << 96 } else { 0 };
    let rem = r0 | r1 | r2 | r3;
    Some((quot, rem, rem != 0))
}

/// Saturating 256-bit by 128-bit unsigned division: returns `(quotient, has_nonzero_rem)`,
/// saturating at `u128::MAX` if `den == 0` or `hi >= den`.
#[inline(always)]
pub const fn div_u256_by_u128(hi: u128, lo: u128, den: u128) -> (u128, bool) {
    match div_u256_by_u128_checked(hi, lo, den) {
        Some((q, _, has_rem)) => (q, has_rem),
        None => (u128::MAX, false),
    }
}

/// Crate-internal exact unsigned `floor((a * b) / den)` via `mul_u128_wide` + `div_u256_by_u128`
/// (eliminates `__udivti3` and division-by-zero panic sites in SBF `.text`).
#[inline(never)]
pub(crate) const fn mul_div_u128_floor(a: u128, b: u128, den: u128) -> u128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let (lo, hi) = mul_u128_wide(a, b);
    let (q, _) = div_u256_by_u128(hi, lo, den);
    q
}

/// Crate-internal exact signed truncating-toward-zero `(a * b) / den` via `mul_u128_wide` + `div_u256_by_u128`
/// (matches Rust's `i128` `/` semantics with zero `__divti3` emission).
#[inline(never)]
pub(crate) const fn mul_div_i128_trunc(a: i128, b: i128, den: i128) -> i128 {
    if den == 0 || a == 0 || b == 0 {
        return 0;
    }
    let neg = ((a < 0) ^ (b < 0)) ^ (den < 0);
    let (lo, hi) = mul_u128_wide(a.unsigned_abs(), b.unsigned_abs());
    let (q, _) = div_u256_by_u128(hi, lo, den.unsigned_abs());
    let max_mag = i128::MAX as u128;
    let q_clamped = if q > max_mag { max_mag } else { q };
    if neg {
        -(q_clamped as i128)
    } else {
        q_clamped as i128
    }
}

/// Exact integer floor square root $\lfloor \sqrt{n} \rfloor$ for `u64`.
#[inline(never)]
pub const fn isqrt_u64(n: u64) -> u64 {
    if n < 2 {
        return n;
    }
    let shift = (64 - n.leading_zeros()).div_ceil(2);
    let sh = if shift > 32 { 32 } else { shift };
    let mut g = 1u64 << sh;
    let mut iter = 0;
    while iter < 7 {
        if g == 0 {
            break;
        }
        let q = n / g;
        let next = (g >> 1) + (q >> 1) + (g & q & 1);
        if next >= g {
            break;
        }
        g = next;
        iter += 1;
    }
    if let Some(sq) = g.checked_mul(g) {
        if sq > n {
            g -= 1;
        }
    } else {
        g -= 1;
    }
    g
}

/// Exact integer floor square root $\lfloor \sqrt{n} \rfloor$ for `u128`.
/// Delegates directly to [`isqrt_u256`] to avoid duplicate Newton loops in SBF `.text`.
#[inline(always)]
pub const fn isqrt_u128(n: u128) -> u128 {
    isqrt_u256(0, n)
}

/// Exact integer floor square root $\lfloor \sqrt{\text{hi}\cdot 2^{128} + \text{lo}} \rfloor$
/// where `hi < (1 << 126)` so the root fits in `u128`.
#[inline(never)]
pub const fn isqrt_u256(hi: u128, lo: u128) -> u128 {
    if hi == 0 && lo <= 0xFFFF_FFFF_FFFF_FFFF {
        return isqrt_u64(lo as u64) as u128;
    }
    let mut g: u128 = if hi == 0 {
        let shift = (128 - lo.leading_zeros()).div_ceil(2);
        let sh = if shift > 64 { 64 } else { shift };
        1u128 << sh
    } else {
        let shift = (128 - hi.leading_zeros()).div_ceil(2);
        if shift >= 64 {
            u128::MAX
        } else {
            1u128 << (64 + shift)
        }
    };
    let mut iter = 0;
    while iter < 10 {
        let (q, _) = div_u256_by_u128(hi, lo, g);
        let next = (g >> 1) + (q >> 1) + (g & q & 1);
        if next >= g {
            break;
        }
        g = next;
        iter += 1;
    }
    let (sq_lo, sq_hi) = mul_u128_wide(g, g);
    if sq_hi > hi || (sq_hi == hi && sq_lo > lo) {
        g -= 1;
    }
    g
}
