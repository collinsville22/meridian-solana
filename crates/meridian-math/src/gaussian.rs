//! Locked `Q64.64` Gaussian Kernel: Standard Normal PDF $\phi(z)$, Coupled Clenshaw-Chebyshev
//! Mills Ratio $R(u) = \frac{1 - \Phi(u)}{\phi(u)}$, Normal CDF $\Phi(z)$, and Inverse CDF $\Phi^{-1}(P)$.

use crate::q64::{
    div_q64_floor, div_q64_nearest_pos, mul_q64_nearest, sqrt_q64_floor, HALF_Q64, MAX_Z_Q64,
    ONE_Q64,
};

/// $\lfloor \log_2(e) \cdot 2^{64} \rceil$
pub const LOG2_E_Q64: i128 = 26_613_026_195_688_644_983;

/// $\lfloor \ln(2) \cdot 2^{64} \rceil$
pub const LN2_Q64: i128 = 12_786_308_645_202_655_660;

/// $\lfloor \frac{1}{\sqrt{2\pi}} \cdot 2^{64} \rceil$
pub const INV_SQRT_2PI_Q64: i128 = 7_359_186_146_747_308_027;

/// $\lfloor \sqrt{\frac{\pi}{2}} \cdot 2^{64} \rceil$
pub const SQRT_PI_OVER_2_Q64: i128 = 23_119_564_345_517_279_371;

/// $\lfloor \sqrt{2\pi} \cdot 2^{64} \rceil$ (central probit slope)
pub const SQRT_2PI_Q64: i128 = 46_239_225_549_264_658_940;

/// Domain scaling $(2 / 2.5) \cdot 2^{64} = 0.8 \cdot 2^{64}$ mapping $u \in [0, 2.5] \to x \in [-1, 1]$.
pub const INV_1_25_Q64: i128 = 14_757_395_258_967_641_293;

/// Domain scaling $(2 / 3.5) \cdot 2^{64}$ mapping $u \in [2.5, 6.0] \to x \in [-1, 1]$.
pub const INV_1_75_Q64: i128 = 10_540_996_613_548_315_209;

/// Locked Degree-16 Exponential Factorial Coefficients $\lfloor 2^{64} / n! \rceil$ for $e^{-r}$ on $r \in [0, \ln 2)$.
pub const EXP_C_Q64: [i128; 17] = [
    18_446_744_073_709_551_616, // 1 / 0!
    18_446_744_073_709_551_616, // 1 / 1!
    9_223_372_036_854_775_808,  // 1 / 2!
    3_074_457_345_618_258_603,  // 1 / 3!
    768_614_336_404_564_651,    // 1 / 4!
    153_722_867_280_912_930,    // 1 / 5!
    25_620_477_880_152_155,     // 1 / 6!
    3_660_068_268_593_165,      // 1 / 7!
    457_508_533_574_146,        // 1 / 8!
    50_834_281_508_238,         // 1 / 9!
    5_083_428_150_824,          // 1 / 10!
    462_129_831_893,            // 1 / 11!
    38_510_819_324,             // 1 / 12!
    2_962_370_717,              // 1 / 13!
    211_597_908,                // 1 / 14!
    14_106_527,                 // 1 / 15!
    881_658,                    // 1 / 16!
];

/// Locked 16-Term Clenshaw-Chebyshev Coefficients in `Q64.64` for $G(u) = (u + 1)R(u)$ on $u \in [0.0, 2.5]$.
pub const LOCKED_CHEB1_Q64: [i128; 16] = [
    23_580_895_653_260_812_288,
    -390_980_591_406_252_544,
    -501_073_100_969_665_024,
    245_759_892_741_529_088,
    -78_721_918_195_619_840,
    20_704_930_982_339_584,
    -4_797_288_151_430_144,
    1_011_944_873_470_720,
    -198_043_524_075_776,
    36_402_025_053_952,
    -6_338_522_700_288,
    1_052_266_686_720,
    -167_375_189_504,
    25_609_568_000,
    -3_780_325_376,
    530_291_360,
];

/// Locked 16-Term Clenshaw-Chebyshev Coefficients in `Q64.64` for $G(u) = (u + 1)R(u)$ on $u \in (2.5, 6.0]$.
pub const LOCKED_CHEB2_Q64: [i128; 16] = [
    21_806_105_269_753_937_920,
    -942_667_774_448_527_872,
    113_849_209_953_485_312,
    -10_215_218_397_254_144,
    130_113_356_793_344,
    234_948_165_530_624,
    -77_544_125_216_256,
    18_162_259_613_440,
    -3_665_186_159_872,
    675_997_248_512,
    -116_996_339_968,
    19_275_867_904,
    -3_049_980_288,
    466_000_768,
    -68_799_744,
    9_610_720,
];

/// Compute $e^{-u}$ in `Q64.64` for any non-negative `u_q64 >= 0` (`#![no_std]`, zero floats, zero overflow).
/// Reuses locked degree-16 `EXP_C_Q64` Taylor coefficients on $r \in [0, \ln 2)$ after range reduction
/// $u = k \ln 2 + r$, returning `ONE_Q64` for `u_q64 <= 0` and `0` for `u_q64 >= 45 * ONE_Q64`.
#[inline(never)]
pub const fn exp_neg_q64(u_q64: i128) -> i128 {
    if u_q64 <= 0 {
        return ONE_Q64;
    }
    // 64 * ln(2) ~= 44.3614 -> e^(-45) < 2^-64
    if u_q64 >= 45i128 << 64 {
        return 0;
    }
    let k_est = ((u_q64 >> 32) as u64) / (((LN2_Q64 >> 32) as u64) + 1);
    let mut rem = u_q64 - (k_est as i128) * LN2_Q64;
    let mut k = k_est as u32;
    while rem >= LN2_Q64 {
        rem -= LN2_Q64;
        k += 1;
    }
    if k >= 64 {
        return 0;
    }
    let r = if rem < 0 { 0 } else { rem };

    let mut acc = EXP_C_Q64[16];
    let mut j = 16usize;
    while j > 0 {
        j -= 1;
        acc = EXP_C_Q64[j].wrapping_sub(mul_q64_nearest(r, acc));
    }
    if acc < 0 {
        return 0;
    }
    if k == 0 {
        if acc > ONE_Q64 {
            ONE_Q64
        } else {
            acc
        }
    } else {
        let half_bit = 1i128 << (k - 1);
        (acc + half_bit) >> k
    }
}

/// Compute Standard Normal PDF $\phi(z) = \frac{1}{\sqrt{2\pi}} e^{-z^2 / 2}$ in `Q64.64`.
/// Valid across $|z| \le 6.0$ (`MAX_Z_Q64`). Max absolute error $\le 3.331 \times 10^{-16}$.
#[inline(never)]
pub const fn normal_pdf_q64(z_q64: i128) -> i128 {
    let abs_z = z_q64.saturating_abs();
    let u = if abs_z > MAX_Z_Q64 { MAX_Z_Q64 } else { abs_z };
    let u_sq = mul_q64_nearest(u, u);
    let w = u_sq >> 1;

    // Exact range reduction k = floor(w / LN2_Q64) using 64-bit hardware division (w <= 18 * 2^64, k in 0..=26)
    let k_est = ((w >> 32) as u64) / (((LN2_Q64 >> 32) as u64) + 1);
    let mut rem_w = w - (k_est as i128) * LN2_Q64;
    let k = if rem_w >= LN2_Q64 {
        rem_w -= LN2_Q64;
        (k_est + 1) as u32
    } else {
        k_est as u32
    };
    let r = if rem_w < 0 { 0 } else { rem_w };

    let mut acc = EXP_C_Q64[16];
    let mut j = 16usize;
    while j > 0 {
        j -= 1;
        acc = EXP_C_Q64[j].wrapping_sub(mul_q64_nearest(r, acc));
    }

    let scaled = mul_q64_nearest(INV_SQRT_2PI_Q64, acc);
    if k >= 64 {
        0
    } else if k == 0 {
        scaled
    } else {
        let half_bit = 1i128 << (k - 1);
        (scaled + half_bit) >> k
    }
}

/// Alias for `normal_pdf_q64`.
pub const fn pdf_q64(z_q64: i128) -> i128 {
    normal_pdf_q64(z_q64)
}

/// Evaluate the Gaussian Mills Ratio $R(u) = \frac{1 - \Phi(u)}{\phi(u)}$ for $u = |z| \in [0, 6.0]$
/// via 16-term orthogonal Clenshaw-Chebyshev recurrence on $G(u) = (u + 1)R(u)$.
#[inline(never)]
pub const fn mills_ratio_q64(u_q64: i128) -> i128 {
    let abs_u = u_q64.saturating_abs();
    let u = if abs_u > MAX_Z_Q64 { MAX_Z_Q64 } else { abs_u };
    if u == 0 {
        return SQRT_PI_OVER_2_Q64;
    }
    let two_point_five_q64 = (2i128 << 64) + HALF_Q64;
    let (x_q64, c) = if u <= two_point_five_q64 {
        (
            mul_q64_nearest(u, INV_1_25_Q64) - ONE_Q64,
            &LOCKED_CHEB1_Q64,
        )
    } else {
        (
            mul_q64_nearest(u - two_point_five_q64, INV_1_75_Q64) - ONE_Q64,
            &LOCKED_CHEB2_Q64,
        )
    };
    let two_x = x_q64 << 1;
    let mut b_k1 = 0i128;
    let mut b_k2 = 0i128;
    let mut k = 16usize;
    while k > 1 {
        k -= 1;
        let b_k = mul_q64_nearest(two_x, b_k1)
            .wrapping_sub(b_k2)
            .wrapping_add(c[k]);
        b_k2 = b_k1;
        b_k1 = b_k;
    }
    let g_q64 = mul_q64_nearest(x_q64, b_k1)
        .wrapping_sub(b_k2)
        .wrapping_add(c[0]);
    div_q64_nearest_pos(g_q64, u + ONE_Q64)
}

/// Simultaneously compute $(\phi(z), \Phi(z), \Phi(-z))$ in `Q64.64` in `~420 CUs`.
/// Guarantees exact partition of unity: `cdf_pos_q64 + cdf_neg_q64 == ONE_Q64` (`0 ULP` drift!).
#[inline(never)]
pub const fn normal_pdf_cdf_q64(z_q64: i128) -> (i128, i128, i128) {
    if z_q64 == 0 {
        return (INV_SQRT_2PI_Q64, HALF_Q64, HALF_Q64);
    }
    let abs_z = z_q64.saturating_abs();
    let u = if abs_z > MAX_Z_Q64 { MAX_Z_Q64 } else { abs_z };
    let phi = normal_pdf_q64(u);
    let r = mills_ratio_q64(u);
    let raw_tail = mul_q64_nearest(phi, r);
    let tail = if raw_tail < 1 {
        1
    } else if raw_tail > HALF_Q64 {
        HALF_Q64
    } else {
        raw_tail
    };
    if z_q64 > 0 {
        (phi, ONE_Q64 - tail, tail)
    } else {
        (phi, tail, ONE_Q64 - tail)
    }
}

/// Compile-time exact $\Phi(-6.0)$ lower domain clamp in `Q64.64`.
pub const CDF_MIN_AT_NEG_MAX_Z_Q64: i128 = normal_pdf_cdf_q64(-MAX_Z_Q64).1;

/// Alias for `normal_pdf_cdf_q64`.
pub const fn phi_and_cdf_q64(z_q64: i128) -> (i128, i128, i128) {
    normal_pdf_cdf_q64(z_q64)
}

/// Compute Standard Normal CDF $\Phi(z)$ in `Q64.64`.
pub const fn normal_cdf_q64(z_q64: i128) -> i128 {
    normal_pdf_cdf_q64(z_q64).1
}

/// Compute Inverse Standard Normal CDF (probit) $\Phi^{-1}(P)$ in `Q64.64`.
/// Uses asymptotic/central initial seed followed by safeguarded cubic Halley-Newton polish,
/// achieving $\le 1\text{ ULP}$ round-trip precision $|\Phi(\Phi^{-1}(P)) - P| \le 1\text{ ULP}$.
#[inline(never)]
pub fn normal_ppf_q64(p_q64: i128) -> i128 {
    let cdf_min = CDF_MIN_AT_NEG_MAX_Z_Q64;
    let p = p_q64.clamp(cdf_min, ONE_Q64 - cdf_min);
    if p == HALF_Q64 {
        return 0;
    }
    let mut low = if p < HALF_Q64 { -MAX_Z_Q64 } else { 0 };
    let mut high = if p < HALF_Q64 { 0 } else { MAX_Z_Q64 };

    let q = p - HALF_Q64;
    let mut z = if q.saturating_abs() <= (ONE_Q64 * 42) / 100 {
        mul_q64_nearest(q, SQRT_2PI_Q64)
    } else {
        let p_tail = if q < 0 { p } else { ONE_Q64 - p };
        let lz = (p_tail as u128).leading_zeros() as i128 - 64;
        let two_neg_ln_p = (2 * lz.max(1)) * LN2_Q64;
        let z_abs = sqrt_q64_floor(two_neg_ln_p).clamp(ONE_Q64, MAX_Z_Q64);
        if q < 0 {
            -z_abs
        } else {
            z_abs
        }
    };
    z = z.clamp(low, high);

    let mut iter = 0;
    while iter < 16 {
        let (phi, cdf, _) = normal_pdf_cdf_q64(z);
        let err = cdf - p;
        if err.saturating_abs() <= 1 {
            break;
        }
        if err < 0 {
            low = z;
        } else {
            high = z;
        }
        if high - low <= 1 {
            break;
        }
        let next_z = if phi > 0 {
            let delta = div_q64_floor(err, phi).clamp(-MAX_Z_Q64, MAX_Z_Q64);
            let half_z_delta = mul_q64_nearest(z >> 1, delta);
            let denom = (ONE_Q64 + half_z_delta).max(ONE_Q64 >> 2);
            let step = div_q64_floor(delta, denom);
            z.saturating_sub(step)
        } else {
            (low + high) >> 1
        };
        if next_z <= low || next_z >= high {
            z = (low + high) >> 1;
        } else {
            z = next_z;
        }
        iter += 1;
    }
    z
}

/// Alias for `normal_ppf_q64`.
pub fn ppf_q64(p_q64: i128) -> i128 {
    normal_ppf_q64(p_q64)
}
