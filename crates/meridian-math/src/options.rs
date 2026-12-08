//! Scale-Invariant Dimensionless `Q64.64` Options, SVI Volatility Surface, Analytical Greeks,
//! and Log-Domain-Fused Down-and-In Barrier Put Kernel (`#![no_std]`, `0` floats, `0` Knuth-D divisions).
//!
//! All kernel helpers and entrypoints are marked `#[inline(never)]` so every SBF stack frame stays
//! strictly `< 512 B` (well under the `4,096 B` SBF limit), return `Option` on domain/overflow errors
//! (zero `panic!` formatting bloat), and avoid `div_u256_by_u128` via 3-step Newton LUT reciprocals
//! and square-roots (`56`-bit precision).
//!
//! Reusable fast math primitives (`pub` for workspace crates including `lmsr.rs`):
//! - [`inv_q64_fast`]
//! - [`sqrt_and_rsqrt_q64_fast`]
//! - [`exp_signed_fast_q64`]
//! - [`ln_q64_fast`]
//! - [`mills_ratio_fast_q64`]
//! - [`normal_pdf_cdf_ext_fast_q64`]
//! - [`exp_times_pdf_cdf_fused_q64`]

use crate::gaussian::{INV_1_25_Q64, INV_1_75_Q64, INV_SQRT_2PI_Q64, LN2_Q64, SQRT_PI_OVER_2_Q64};
use crate::i256::{mul_u128_wide_inline, mul_u64_wide};
use crate::q64::{HALF_Q64, MAX_Z_Q64, ONE_Q64};

/// $\frac{1}{2}\ln(2) \cdot 2^{64}$ for half-range exponential reduction $|r| \le \frac{\ln 2}{2}$.
pub const HALF_LN2_Q64: i128 = LN2_Q64 >> 1;

/// $\lfloor \sqrt{2} \cdot 2^{64} \rceil$.
pub const SQRT2_Q64: i128 = 26_087_635_650_665_564_425;

/// Broadie-Glasserman-Kou discrete barrier continuity constant $\beta = -\zeta(1/2)/\sqrt{2\pi} \approx 0.582597157939$ in `Q64.64`.
pub const BGK_BETA_Q64: i128 = 10_747_020_489_900_000_000;

/// Extended Gaussian tail clamp $|z| \ge 9.5$ in `Q64.64`.
pub const EXT_MAX_Z_Q64: i128 = (9i128 << 64) + HALF_Q64;

/// Minimum SVI total variance floor ($10^9 / 2^{64} \approx 5.42 \times 10^{-11}$).
pub const SVI_W_MIN_Q64: i128 = 1_000_000_000;

/// Degree-7 Taylor coefficients $\lfloor 2^{64} / n! \rceil$ for $e^r$ on $|r| \le \frac{\ln 2}{2} \approx 0.3466$.
pub const EXP_C7_Q64: [i128; 8] = [
    18_446_744_073_709_551_616, // 1 / 0!
    18_446_744_073_709_551_616, // 1 / 1!
    9_223_372_036_854_775_808,  // 1 / 2!
    3_074_457_345_618_258_603,  // 1 / 3!
    768_614_336_404_564_651,    // 1 / 4!
    153_722_867_280_912_930,    // 1 / 5!
    25_620_477_880_152_155,     // 1 / 6!
    3_660_068_268_593_165,      // 1 / 7!
];

/// Degree-10 Clenshaw-Chebyshev coefficients in `Q64.64` for $G(u) = (u+1)R(u)$ on $u \in [0, 2.5]$.
pub const CHEB1_D10_Q64: [i128; 11] = [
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
];

/// Degree-10 Clenshaw-Chebyshev coefficients in `Q64.64` for $G(u) = (u+1)R(u)$ on $u \in (2.5, 6.0]$.
pub const CHEB2_D10_Q64: [i128; 11] = [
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
];

/// Degree-6 odd reciprocals $\lfloor 2^{64}/(2j+1) \rceil$ for $\ln(m) = 2t \sum_{j=0}^{5} \frac{t^{2j}}{2j+1}$ on $m \in [1/\sqrt{2}, \sqrt{2}]$.
pub const LN_ODD_INV6_Q64: [i128; 6] = [
    ONE_Q64,
    (((1u128 << 64) + 1) / 3) as i128,
    (((1u128 << 64) + 2) / 5) as i128,
    (((1u128 << 64) + 3) / 7) as i128,
    (((1u128 << 64) + 4) / 9) as i128,
    (((1u128 << 64) + 5) / 11) as i128,
];

/// 64-entry midpoint LUT for $1 / m$ on $m \in [1, 2)$ (`7`-bit seed -> `56`-bit precision in 3 Newton steps).
pub const INV_LUT_Q64: [i128; 64] = [
    18_303_746_057_634_283_520,
    18_024_299_552_937_576_448,
    17_753_257_454_397_161_472,
    17_490_246_232_850_538_496,
    17_234_914_171_057_098_752,
    16_986_929_794_495_127_552,
    16_745_980_435_707_961_344,
    16_511_770_919_124_633_600,
    16_284_022_354_722_914_304,
    16_062_471_030_168_860_672,
    15_846_867_392_180_017_152,
    15_636_975_108_839_884_800,
    15_432_570_205_456_357_376,
    15_233_440_267_321_436_160,
    15_039_383_703_406_514_176,
    14_850_209_065_627_815_936,
    14_665_734_418_849_828_864,
    14_485_786_757_268_850_688,
    14_310_201_463_241_349_120,
    14_138_821_804_998_938_624,
    13_971_498_470_028_535_808,
    13_808_089_131_197_792_256,
    13_648_458_042_975_852_544,
    13_492_475_665_341_843_456,
    13_340_018_313_191_088_128,
    13_190_967_829_244_819_456,
    13_045_211_278_645_428_224,
    12_902_640_663_578_265_600,
    12_763_152_656_404_447_232,
    12_626_648_349_918_836_736,
    12_493_033_023_464_669_184,
    12_362_215_923_742_527_488,
    12_234_110_059_247_785_984,
    12_108_632_007_358_064_640,
    11_985_701_733_171_687_424,
    11_865_242_419_270_465_536,
    11_747_180_305_645_883_392,
    11_631_444_539_087_796_224,
    11_517_967_031_389_378_560,
    11_406_682_325_772_089_344,
    11_297_527_470_980_012_032,
    11_190_441_902_534_705_152,
    11_085_367_330_679_918_592,
    10_982_247_634_580_570_112,
    10_881_028_762_372_454_400,
    10_781_658_636_688_687_104,
    10_684_087_065_315_940_352,
    10_588_265_656_658_397_184,
    10_494_147_739_710_322_688,
    10_401_688_288_259_131_392,
    10_310_843_849_060_360_192,
    10_221_572_473_743_820_800,
    10_133_833_654_226_706_432,
    10_047_588_261_424_777_216,
    9_962_798_487_066_761_216,
    9_879_427_788_430_219_264,
    9_797_440_835_829_139_456,
    9_716_803_462_694_744_064,
    9_637_482_618_101_317_632,
    9_559_446_321_598_472_192,
    9_482_663_620_220_170_240,
    9_407_104_547_549_093_888,
    9_332_740_084_722_618_368,
    9_259_542_123_273_814_016,
];

/// 128-entry midpoint LUT for $1 / \sqrt{m}$ on $m \in [1, 2) \cup [2, 4)$ (`7`-bit seed -> `56`-bit precision in 3 Newton steps).
pub const RSQRT_LUT_Q64: [i128; 128] = [
    18_375_105_962_016_921_600,
    18_234_298_477_345_294_336,
    18_096_679_163_203_971_072,
    17_962_129_496_347_488_256,
    17_830_537_031_896_721_408,
    17_701_795_008_335_263_744,
    17_575_801_983_433_129_984,
    17_452_461_498_276_167_680,
    17_331_681_766_872_444_928,
    17_213_375_389_065_875_456,
    17_097_459_084_716_591_104,
    16_983_853_447_310_946_304,
    16_872_482_715_344_789_504,
    16_763_274_559_984_398_336,
    16_656_159_887_652_919_296,
    16_551_072_656_318_013_440,
    16_447_949_704_370_946_048,
    16_346_730_591_089_750_016,
    16_247_357_447_770_918_912,
    16_149_774_838_696_652_800,
    16_053_929_631_178_809_344,
    15_959_770_873_987_389_440,
    15_867_249_683_531_745_280,
    15_776_319_137_216_860_160,
    15_686_934_173_446_213_632,
    15_599_051_497_787_138_048,
    15_512_629_494_854_881_280,
    15_427_628_145_507_858_432,
    15_344_008_948_980_025_344,
    15_261_734_849_606_049_792,
    15_180_770_167_822_665_728,
    15_101_080_535_154_272_256,
    15_022_632_832_913_795_072,
    14_945_395_134_370_392_064,
    14_869_336_650_154_745_856,
    14_794_427_676_689_782_784,
    14_720_639_547_450_740_736,
    14_647_944_586_872_899_584,
    14_576_316_066_738_673_664,
    14_505_728_164_887_959_552,
    14_436_155_926_106_902_528,
    14_367_575_225_060_528_128,
    14_299_962_731_144_204_288,
    14_233_295_875_137_630_208,
    14_167_552_817_553_115_136,
    14_102_712_418_577_373_184,
    14_038_754_209_512_810_496,
    13_975_658_365_630_783_488,
    13_913_405_680_354_967_552,
    13_851_977_540_698_591_232,
    13_791_355_903_884_099_584,
    13_731_523_275_078_643_712,
    13_672_462_686_182_944_768,
    13_614_157_675_615_158_272,
    13_556_592_269_035_065_344,
    13_499_750_960_957_265_920,
    13_443_618_697_205_417_984,
    13_388_180_858_162_348_032,
    13_333_423_242_773_751_808,
    13_279_332_053_265_750_016,
    13_225_893_880_538_949_632,
    13_173_095_690_203_856_896,
    13_120_924_809_224_712_192,
    13_069_368_913_140_572_160,
    12_993_162_030_763_524_096,
    12_893_596_103_510_396_928,
    12_796_284_553_258_823_680,
    12_701_143_571_418_214_400,
    12_608_093_647_452_026_880,
    12_517_059_289_568_040_960,
    12_427_968_767_277_539_328,
    12_340_753_873_828_212_736,
    12_255_349_706_722_750_464,
    12_171_694_464_718_106_624,
    12_089_729_259_862_644_736,
    12_009_397_943_272_091_648,
    11_930_646_943_473_113_088,
    11_853_425_116_256_907_264,
    11_777_683_605_086_742_528,
    11_703_375_711_193_710_592,
    11_630_456_772_575_965_184,
    11_558_884_051_189_143_552,
    11_488_616_627_680_573_440,
    11_419_615_303_078_285_312,
    11_351_842_506_898_186_240,
    11_285_262_211_180_034_048,
    11_219_839_850_005_397_504,
    11_155_542_244_089_145_344,
    11_092_337_530_070_806_528,
    11_030_195_094_163_458_048,
    10_969_085_509_846_333_440,
    10_908_980_479_313_047_552,
    10_849_852_778_410_844_160,
    10_791_676_204_827_492_352,
    10_734_425_529_301_850_112,
    10_678_076_449_651_765_248,
    10_622_605_547_429_017_600,
    10_567_990_247_025_737_728,
    10_514_208_777_070_084_096,
    10_461_240_133_961_283_584,
    10_409_064_047_405_289_472,
    10_357_660_947_822_610_432,
    10_307_011_935_509_340_160,
    10_257_098_751_440_969_728,
    10_207_903_749_616_553_984,
    10_159_409_870_848_137_216,
    10_111_600_617_906_970_624,
    10_064_460_031_944_333_312,
    10_017_972_670_110_386_176,
    9_972_123_584_299_796_480,
    9_926_898_300_957_698_048,
    9_882_282_801_884_028_928,
    9_838_263_505_978_427_392,
    9_794_827_251_871_729_664,
    9_751_961_281_393_573_888,
    9_709_653_223_829_018_624,
    9_667_891_080_919_998_464,
    9_626_663_212_570_365_952,
    9_585_958_323_215_818_752,
    9_545_765_448_822_493_184,
    9_506_073_944_480_210_944,
    9_466_873_472_558_526_464,
    9_428_153_991_395_645_440,
    9_389_905_744_492_091_392,
    9_352_119_250_182_752_256,
    9_314_785_291_762_429_952,
    9_277_894_908_041_601_024,
    9_241_439_384_310_358_016,
];

/// SVI total-variance surface parameters in signed `Q64.64`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct SviParamsQ64 {
    pub a: i128,
    pub b: i128,
    pub rho: i128,
    pub m: i128,
    pub sigma: i128,
}

/// Dimensionless Black-Scholes + SVI prices and analytical vanilla & digital Greeks in `Q64.64`.
#[derive(Copy, Clone, Debug, Default, PartialEq, Eq)]
pub struct DimlessGreeksQ64 {
    pub iv: i128,
    pub call_pct_s: i128,
    pub put_pct_s: i128,
    pub delta_call: i128,
    pub delta_put: i128,
    pub gamma_s: i128,
    pub vega_pct_s: i128,
    pub theta_call_pct_s: i128,
    pub theta_put_pct_s: i128,
    pub digital_call: i128,
    pub digital_put: i128,
    pub digital_delta_s: i128,
    pub digital_gamma_s2: i128,
    pub digital_vega: i128,
}

const EXP_C7_Q62: [u64; 8] = [
    ((EXP_C7_Q64[0] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[1] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[2] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[3] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[4] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[5] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[6] as u128 + 2) >> 2) as u64,
    ((EXP_C7_Q64[7] as u128 + 2) >> 2) as u64,
];

const LN_ODD_INV6_U64: [u64; 6] = [
    0,
    LN_ODD_INV6_Q64[1] as u64,
    LN_ODD_INV6_Q64[2] as u64,
    LN_ODD_INV6_Q64[3] as u64,
    LN_ODD_INV6_Q64[4] as u64,
    LN_ODD_INV6_Q64[5] as u64,
];

const INV_1_25_Q29: i64 = ((INV_1_25_Q64 + (1i128 << 34)) >> 35) as i64;
const INV_1_75_Q29: i64 = ((INV_1_75_Q64 + (1i128 << 34)) >> 35) as i64;

const CHEB1_D10_Q29: [i64; 11] = [
    ((CHEB1_D10_Q64[0] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[1] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[2] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[3] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[4] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[5] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[6] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[7] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[8] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[9] + (1i128 << 34)) >> 35) as i64,
    ((CHEB1_D10_Q64[10] + (1i128 << 34)) >> 35) as i64,
];

const CHEB2_D10_Q29: [i64; 11] = [
    ((CHEB2_D10_Q64[0] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[1] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[2] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[3] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[4] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[5] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[6] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[7] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[8] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[9] + (1i128 << 34)) >> 35) as i64,
    ((CHEB2_D10_Q64[10] + (1i128 << 34)) >> 35) as i64,
];

const INV_LUT_Q62: [u64; 64] = {
    let mut t = [0u64; 64];
    let mut i = 0;
    while i < 64 {
        t[i] = ((INV_LUT_Q64[i] as u128 + 2) >> 2) as u64;
        i += 1;
    }
    t
};

const INV_LUT_Q30: [u64; 64] = {
    let mut t = [0u64; 64];
    let mut i = 0;
    while i < 64 {
        t[i] = ((INV_LUT_Q64[i] as u128 + (1u128 << 33)) >> 34) as u64;
        i += 1;
    }
    t
};

const RSQRT_LUT_Q61: [u64; 128] = {
    let mut t = [0u64; 128];
    let mut i = 0;
    while i < 128 {
        t[i] = ((RSQRT_LUT_Q64[i] as u128 + 4) >> 3) as u64;
        i += 1;
    }
    t
};

/// Fast branch-search `u64::leading_zeros` avoiding LLVM's 80-instruction SWAR popcount on SBF.
#[inline(always)]
const fn clz_u64_fast(mut x: u64) -> u32 {
    if x == 0 {
        return 64;
    }
    let mut n = 0u32;
    if (x >> 32) == 0 {
        n += 32;
        x <<= 32;
    }
    if (x >> 48) == 0 {
        n += 16;
        x <<= 16;
    }
    if (x >> 56) == 0 {
        n += 8;
        x <<= 8;
    }
    if (x >> 60) == 0 {
        n += 4;
        x <<= 4;
    }
    if (x >> 62) == 0 {
        n += 2;
        x <<= 2;
    }
    if (x >> 63) == 0 {
        n += 1;
    }
    n
}

/// Fast `u128::leading_zeros` using [`clz_u64_fast`] (zero SWAR popcounts on SBF).
#[inline(always)]
pub(crate) const fn clz_u128_fast(x: u128) -> u32 {
    let hi = (x >> 64) as u64;
    if hi != 0 {
        clz_u64_fast(hi)
    } else {
        64 + clz_u64_fast(x as u64)
    }
}

#[inline(always)]
const fn mul_small_ln2(k: u32) -> u128 {
    mul_u64_wide(k as u64, LN2_Q64 as u64)
}

#[inline(always)]
const fn mul_u64_q64(a: u64, b: u64) -> u64 {
    ((mul_u64_wide(a, b) + (1u128 << 63)) >> 64) as u64
}

#[inline(always)]
const fn mul_u64_q62(a: u64, b: u64) -> u64 {
    ((mul_u64_wide(a, b) + (1u128 << 61)) >> 62) as u64
}

#[inline(always)]
const fn mul_u64_q61(a: u64, b: u64) -> u64 {
    ((mul_u64_wide(a, b) + (1u128 << 60)) >> 61) as u64
}

/// Checked signed `Q64.64` multiplication rounded to nearest (`None` on `i128` overflow).
#[inline(never)]
const fn checked_mul_q64_nearest(a: i128, b: i128) -> Option<i128> {
    if a == 0 || b == 0 {
        return Some(0);
    }
    let neg = (a < 0) ^ (b < 0);
    let (lo, hi) = mul_u128_wide_inline(a.unsigned_abs(), b.unsigned_abs());
    if hi >= (1u128 << 63) {
        return None;
    }
    let q = (lo >> 64) | (hi << 64);
    let rem = lo & 0xFFFF_FFFF_FFFF_FFFF;
    let rounded = if rem >= (1u128 << 63) { q + 1 } else { q };
    if rounded > (i128::MAX as u128) {
        return None;
    }
    if neg {
        Some(-(rounded as i128))
    } else {
        Some(rounded as i128)
    }
}

/// Fast `1 / x` in `Q64.64` (`0` Knuth-D divisions, `6` `mul_u64_wide`s, `7`-bit LUT + `3` Newton steps -> `56`-bit precision).
///
/// Returns `None` if `x_q64 <= 2` or the reciprocal overflows signed `i128`.
#[inline(never)]
pub fn inv_q64_fast(x_q64: i128) -> Option<i128> {
    if x_q64 <= 2 {
        return None;
    }
    let ux = x_q64 as u128;
    let bit_pos = 127i32 - (clz_u128_fast(ux) as i32);
    let mut k = bit_pos - 64;
    let mut m: u128 = if k > 0 {
        let sh = k as u32;
        (ux + (1u128 << (sh - 1))) >> sh
    } else if k < 0 {
        ux << ((-k) as u32)
    } else {
        ux
    };
    let two_q64 = (ONE_Q64 as u128) << 1;
    if m >= two_q64 {
        m >>= 1;
        k += 1;
    }
    let yu: u128 = if m == (ONE_Q64 as u128) {
        ONE_Q64 as u128
    } else {
        let idx = (((m - (ONE_Q64 as u128)) >> 58) & 63) as usize;
        let m_q62 = ((m + 2) >> 2) as u64;
        let two_q62 = 1u64 << 63;
        let mut y = INV_LUT_Q62[idx];
        let mut i = 0;
        while i < 3 {
            let my = mul_u64_q62(m_q62, y);
            y = mul_u64_q62(y, two_q62.wrapping_sub(my));
            i += 1;
        }
        (y as u128) << 2
    };
    if k > 0 {
        let sh = k as u32;
        let shifted = if sh >= 128 {
            0
        } else {
            (yu + (1u128 << (sh - 1))) >> sh
        };
        Some(shifted as i128)
    } else if k < 0 {
        let sh = (-k) as u32;
        if sh >= 128 || clz_u128_fast(yu) <= sh {
            return None;
        }
        let shifted = yu << sh;
        if shifted > (i128::MAX as u128) {
            return None;
        }
        Some(shifted as i128)
    } else {
        Some(yu as i128)
    }
}

/// Fast simultaneous `(\sqrt{x}, 1/\sqrt{x})` in `Q64.64` (`0` Knuth-D divisions, `10` `mul_u64_wide`s, `7`-bit LUT + `3` Newton steps -> `56`-bit precision).
///
/// Returns `None` if `x_q64 <= 0` or on `i128` shift overflow.
#[inline(never)]
pub fn sqrt_and_rsqrt_q64_fast(x_q64: i128) -> Option<(i128, i128)> {
    if x_q64 <= 0 {
        return None;
    }
    let ux = x_q64 as u128;
    let bit_pos = 127i32 - (clz_u128_fast(ux) as i32);
    let exp_diff = bit_pos - 64;
    let mut e = if exp_diff >= 0 {
        exp_diff >> 1
    } else {
        -((-exp_diff + 1) >> 1)
    };
    let two_e = 2 * e;
    let mut m: u128 = if two_e > 0 {
        let sh = two_e as u32;
        (ux + (1u128 << (sh - 1))) >> sh
    } else if two_e < 0 {
        ux << ((-two_e) as u32)
    } else {
        ux
    };
    let two_q64 = (ONE_Q64 as u128) << 1;
    let four_q64 = (ONE_Q64 as u128) << 2;
    if m >= four_q64 {
        m >>= 2;
        e += 1;
    }
    let (sqrt_m, yu) = if m == (ONE_Q64 as u128) {
        (ONE_Q64 as u128, ONE_Q64 as u128)
    } else {
        let idx = if m < two_q64 {
            (((m - (ONE_Q64 as u128)) >> 58) & 63) as usize
        } else {
            64 + ((((m - two_q64) >> 59) & 63) as usize)
        };
        let m_q61 = ((m + 4) >> 3) as u64;
        let three_q61 = 3u64 << 61;
        let mut y = RSQRT_LUT_Q61[idx];
        let mut i = 0;
        while i < 3 {
            let y2 = mul_u64_q61(y, y);
            let my2 = mul_u64_q61(m_q61, y2);
            y = mul_u64_q61(y, three_q61.wrapping_sub(my2) >> 1);
            i += 1;
        }
        let sqrt_m_q61 = mul_u64_q61(m_q61, y);
        ((sqrt_m_q61 as u128) << 3, (y as u128) << 3)
    };
    if e > 0 {
        let sh = e as u32;
        if sh >= 128 || clz_u128_fast(sqrt_m) <= sh {
            return None;
        }
        let s_val = sqrt_m << sh;
        if s_val > (i128::MAX as u128) {
            return None;
        }
        let r_val = (yu + (1u128 << (sh - 1))) >> sh;
        Some((s_val as i128, r_val as i128))
    } else if e < 0 {
        let sh = (-e) as u32;
        let s_val = (sqrt_m + (1u128 << (sh - 1))) >> sh;
        if sh >= 128 || clz_u128_fast(yu) <= sh {
            return None;
        }
        let r_val = yu << sh;
        if r_val > (i128::MAX as u128) {
            return None;
        }
        Some((s_val as i128, r_val as i128))
    } else {
        Some((sqrt_m as i128, yu as i128))
    }
}

/// Fast signed $e^x$ in `Q64.64` (`0` Knuth-D divisions, `7` `mul_u64_wide`s, half-range $|r| \le \frac{\ln 2}{2}$ + deg-7 Taylor).
///
/// Uses a single 64-bit hardware division `(x_abs >> 32) / (LN2_Q64 >> 32)` with a 1-step correction
/// for exact range reduction. Returns `Some(0)` for `x_q64 <= -45 * ONE_Q64` and `None` on positive overflow.
#[inline(never)]
pub fn exp_signed_fast_q64(x_q64: i128) -> Option<i128> {
    if x_q64 == 0 {
        return Some(ONE_Q64);
    }
    if x_q64 <= -(45i128 << 64) {
        return Some(0);
    }
    if x_q64 >= (45i128 << 64) {
        return None;
    }
    let neg = x_q64 < 0;
    let x_abs = x_q64.unsigned_abs();
    let num = x_abs + (HALF_LN2_Q64 as u128);
    let k_est = ((num >> 32) as u64) / (((LN2_Q64 >> 32) as u64) + 1);
    let mut k = k_est as i32;
    let rem = (num as i128) - (mul_small_ln2(k_est as u32) as i128);
    if rem >= LN2_Q64 {
        k += 1;
    }
    let r_abs = (x_abs as i128) - (mul_small_ln2(k as u32) as i128);
    let (k, r) = if neg { (-k, -r_abs) } else { (k, r_abs) };

    let r_pos = r >= 0;
    let r_u = r.unsigned_abs() as u64;
    let mut acc = EXP_C7_Q62[7];
    if r_pos {
        acc = EXP_C7_Q62[6] + mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[5] + mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[4] + mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[3] + mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[2] + mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[1] + mul_u64_q64(r_u, acc);
    } else {
        acc = EXP_C7_Q62[6] - mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[5] - mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[4] - mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[3] - mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[2] - mul_u64_q64(r_u, acc);
        acc = EXP_C7_Q62[1] - mul_u64_q64(r_u, acc);
    }
    let term0 = (mul_u64_wide(r_u, acc) + (1u128 << 61)) >> 62;
    let acc_u: u128 = if r_pos {
        (ONE_Q64 as u128) + term0
    } else {
        (ONE_Q64 as u128) - term0
    };
    if acc_u == 0 {
        return Some(0);
    }
    if k == 0 {
        return Some(acc_u as i128);
    }
    if k > 0 {
        let sh = k as u32;
        if sh >= 64 || sh >= 128 || clz_u128_fast(acc_u) <= sh {
            return None;
        }
        let shifted = acc_u << sh;
        if shifted > (i128::MAX as u128) {
            return None;
        }
        Some(shifted as i128)
    } else {
        let shr = (-k) as u32;
        if shr >= 65 {
            return Some(0);
        }
        let half_bit = 1u128 << (shr - 1);
        Some(((acc_u + half_bit) >> shr) as i128)
    }
}

/// Fast natural logarithm $\ln(x)$ in `Q64.64` (`0` Knuth-D divisions, deg-6 atanh series on $[1/\sqrt{2}, \sqrt{2}]$).
///
/// Returns `None` if `x_q64 <= 0`.
#[inline(never)]
pub fn ln_q64_fast(x_q64: i128) -> Option<i128> {
    if x_q64 <= 0 {
        return None;
    }
    if x_q64 == ONE_Q64 {
        return Some(0);
    }
    let ux = x_q64 as u128;
    let bit_pos = 127i32 - (clz_u128_fast(ux) as i32);
    let mut k = bit_pos - 64;
    let mut m: u128 = if k > 0 {
        let sh = k as u32;
        (ux + (1u128 << (sh - 1))) >> sh
    } else if k < 0 {
        ux << ((-k) as u32)
    } else {
        ux
    };
    if m > (SQRT2_Q64 as u128) {
        m = (m + 1) >> 1;
        k += 1;
    }
    let m_i128 = m as i128;
    let inv_mp1 = inv_q64_fast(m_i128 + ONE_Q64)?;
    let diff_m = m_i128 - ONE_Q64;
    let t_neg = diff_m < 0;
    let t_abs = mul_u64_q64(diff_m.unsigned_abs() as u64, inv_mp1 as u64);
    let t2 = mul_u64_q64(t_abs, t_abs);

    let mut acc = LN_ODD_INV6_U64[5];
    acc = LN_ODD_INV6_U64[4] + mul_u64_q64(t2, acc);
    acc = LN_ODD_INV6_U64[3] + mul_u64_q64(t2, acc);
    acc = LN_ODD_INV6_U64[2] + mul_u64_q64(t2, acc);
    acc = LN_ODD_INV6_U64[1] + mul_u64_q64(t2, acc);
    let acc_frac = mul_u64_q64(t2, acc);
    let ln_m_abs = ((t_abs as u128) << 1) + ((mul_u64_wide(t_abs, acc_frac) + (1u128 << 62)) >> 63);
    let ln_m = if t_neg {
        -(ln_m_abs as i128)
    } else {
        ln_m_abs as i128
    };
    let k_ln2 = mul_small_ln2(k.unsigned_abs()) as i128;
    let k_ln2_signed = if k < 0 { -k_ln2 } else { k_ln2 };
    k_ln2_signed.checked_add(ln_m)
}

/// Fast Mills Ratio $R(u) = \frac{1 - \Phi(u)}{\phi(u)}$ for $u = |z|$ (`0` Knuth-D divisions).
///
/// Uses native `mul64` degree-10 Clenshaw-Chebyshev in `Q3.29` + `Q2.30` Newton reciprocal for $u \in (0, 6]$
/// and a 4-`mul_u64_wide` asymptotic continued fraction for $u > 6$. Returns `None` on `i128::MIN` overflow.
#[inline(never)]
pub fn mills_ratio_fast_q64(u_q64: i128) -> Option<i128> {
    let u = u_q64.checked_abs()?;
    if u == 0 {
        return Some(SQRT_PI_OVER_2_Q64);
    }
    if u > MAX_Z_Q64 {
        let inv_u = inv_q64_fast(u)? as u64;
        let inv_u2 = mul_u64_q64(inv_u, inv_u);
        let one_u = ONE_Q64 as u128;
        let p1 = (one_u - 5 * (inv_u2 as u128)) as u64;
        let p2 = (one_u - ((mul_u64_wide(3 * inv_u2, p1) + (1u128 << 63)) >> 64)) as u64;
        let p3 = (one_u - ((mul_u64_wide(inv_u2, p2) + (1u128 << 63)) >> 64)) as u64;
        return Some(mul_u64_q64(inv_u, p3) as i128);
    }
    let two_point_five = (2i128 << 64) + HALF_Q64;
    let u_q29 = ((u + (1i128 << 34)) >> 35) as i64;
    let one_q29 = 1i64 << 29;
    let (x_q29, c): (i64, &[i64; 11]) = if u <= two_point_five {
        (
            ((u_q29 * INV_1_25_Q29 + (1i64 << 28)) >> 29) - one_q29,
            &CHEB1_D10_Q29,
        )
    } else {
        let two_point_five_q29 = 5i64 << 28;
        (
            (((u_q29 - two_point_five_q29) * INV_1_75_Q29 + (1i64 << 28)) >> 29) - one_q29,
            &CHEB2_D10_Q29,
        )
    };
    let two_x = x_q29 << 1;
    let mut b_k1 = 0i64;
    let mut b_k2 = 0i64;
    let mut k = 10usize;
    while k >= 1 {
        let b_k = ((two_x * b_k1 + (1i64 << 28)) >> 29) - b_k2 + c[k];
        b_k2 = b_k1;
        b_k1 = b_k;
        k -= 1;
    }
    let g_q29 = ((x_q29 * b_k1 + (1i64 << 28)) >> 29) - b_k2 + c[0];

    let up1 = (u as u128) + (ONE_Q64 as u128);
    let bit_pos = 127i32 - (clz_u128_fast(up1) as i32);
    let mut k_sh = (bit_pos - 64) as u32;
    let mut m_q30 = ((up1 + (1u128 << (33 + k_sh))) >> (34 + k_sh)) as u64;
    if m_q30 >= (2u64 << 30) {
        m_q30 >>= 1;
        k_sh += 1;
    }
    let idx = (((m_q30 - (1u64 << 30)) >> 24) & 63) as usize;
    let two_q30 = 2u64 << 30;
    let mut y = INV_LUT_Q30[idx];
    let my1 = (m_q30 * y + (1u64 << 29)) >> 30;
    y = (y * two_q30.wrapping_sub(my1) + (1u64 << 29)) >> 30;
    let my2 = (m_q30 * y + (1u64 << 29)) >> 30;
    y = (y * two_q30.wrapping_sub(my2) + (1u64 << 29)) >> 30;
    let my3 = (m_q30 * y + (1u64 << 29)) >> 30;
    y = (y * two_q30.wrapping_sub(my3) + (1u64 << 29)) >> 30;

    let prod = (g_q29 as u64) * y;
    let r_q64 = if k_sh == 0 {
        (prod as u128) << 5
    } else {
        (((prod as u128) << 5) + (1u128 << (k_sh - 1))) >> k_sh
    };
    Some(r_q64 as i128)
}

/// Extended-tail standard normal `(phi(z), Phi(z), Phi(-z))` in `Q64.64` valid across `|z| < 9.5`.
///
/// Eliminates premature clamping at `|z| = 6.0` while maintaining exact partition of unity.
#[inline(never)]
pub fn normal_pdf_cdf_ext_fast_q64(z_q64: i128) -> Option<(i128, i128, i128)> {
    if z_q64 == 0 {
        return Some((INV_SQRT_2PI_Q64, HALF_Q64, HALF_Q64));
    }
    let abs_z = z_q64.checked_abs()?;
    if abs_z >= EXT_MAX_Z_Q64 {
        return if z_q64 > 0 {
            Some((0, ONE_Q64, 0))
        } else {
            Some((0, 0, ONE_Q64))
        };
    }
    let abs_z_60 = ((abs_z as u128 + 8) >> 4) as u64;
    let w = ((mul_u64_wide(abs_z_60, abs_z_60) + (1u128 << 56)) >> 57) as i128;
    let exp_neg_w = exp_signed_fast_q64(-w)?;
    let phi = if exp_neg_w >= ONE_Q64 {
        INV_SQRT_2PI_Q64
    } else {
        mul_u64_q64(INV_SQRT_2PI_Q64 as u64, exp_neg_w as u64) as i128
    };
    let r = mills_ratio_fast_q64(abs_z)?;
    let r_q63 = ((r as u128 + 1) >> 1) as u64;
    let tail =
        (((mul_u64_wide(phi as u64, r_q63) + (1u128 << 62)) >> 63) as i128).clamp(0, HALF_Q64);
    if z_q64 > 0 {
        Some((phi, ONE_Q64 - tail, tail))
    } else {
        Some((phi, tail, ONE_Q64 - tail))
    }
}

/// Compute `e^a * Phi(z)` directly from an already-computed `known_sphi = e^a * phi(z)` and hoisted `exp_a_opt`.
#[inline(never)]
fn exp_times_cdf_from_known_phi_q64(
    exp_a_opt: Option<i128>,
    known_sphi: i128,
    z_q64: i128,
) -> Option<i128> {
    if z_q64 < 0 {
        if known_sphi == 0 {
            return Some(0);
        }
        let u = z_q64.checked_abs()?;
        let r = mills_ratio_fast_q64(u)?;
        if (0..ONE_Q64).contains(&known_sphi) && r <= (2i128 << 64) {
            let r_q63 = ((r as u128 + 1) >> 1) as u64;
            Some(((mul_u64_wide(known_sphi as u64, r_q63) + (1u128 << 62)) >> 63) as i128)
        } else {
            checked_mul_q64_nearest(known_sphi, r)
        }
    } else {
        let exp_a = exp_a_opt?;
        let tail = if known_sphi == 0 {
            0
        } else {
            let r = mills_ratio_fast_q64(z_q64)?;
            if (0..ONE_Q64).contains(&known_sphi) && r <= (2i128 << 64) {
                let r_q63 = ((r as u128 + 1) >> 1) as u64;
                ((mul_u64_wide(known_sphi as u64, r_q63) + (1u128 << 62)) >> 63) as i128
            } else {
                checked_mul_q64_nearest(known_sphi, r)?
            }
        };
        exp_a.checked_sub(tail)
    }
}

/// Log-domain fused `(e^a * phi(z), e^a * Phi(z))` reusing pre-hoisted `exp_a_opt = exp(a)` when `z >= 0`.
#[inline(never)]
fn exp_times_pdf_cdf_with_exp_a_q64(
    a_q64: i128,
    exp_a_opt: Option<i128>,
    z_q64: i128,
) -> Option<(i128, i128)> {
    let u = z_q64.checked_abs()?;
    let half_u2 = if u < (16i128 << 64) {
        let u_60 = ((u as u128 + 8) >> 4) as u64;
        ((mul_u64_wide(u_60, u_60) + (1u128 << 56)) >> 57) as i128
    } else if u >= (1i128 << 95) {
        if z_q64 < 0 && a_q64 <= (45i128 << 64) {
            return Some((0, 0));
        }
        if a_q64 < (45i128 << 64) {
            let exp_a = exp_a_opt?;
            return Some((0, exp_a));
        }
        return None;
    } else {
        checked_mul_q64_nearest(u, u)? >> 1
    };
    let fused_exp = a_q64.saturating_sub(half_u2);

    let scaled_phi = if fused_exp > -(45i128 << 64) {
        let exp_fused = exp_signed_fast_q64(fused_exp)?;
        if (0..ONE_Q64).contains(&exp_fused) {
            mul_u64_q64(INV_SQRT_2PI_Q64 as u64, exp_fused as u64) as i128
        } else {
            checked_mul_q64_nearest(INV_SQRT_2PI_Q64, exp_fused)?
        }
    } else {
        0
    };

    if z_q64 < 0 {
        if scaled_phi == 0 {
            return Some((0, 0));
        }
        let r = mills_ratio_fast_q64(u)?;
        let scaled_cdf = if scaled_phi < ONE_Q64 && r <= (2i128 << 64) {
            let r_q63 = ((r as u128 + 1) >> 1) as u64;
            ((mul_u64_wide(scaled_phi as u64, r_q63) + (1u128 << 62)) >> 63) as i128
        } else {
            checked_mul_q64_nearest(scaled_phi, r)?
        };
        Some((scaled_phi, scaled_cdf))
    } else {
        let exp_a = exp_a_opt?;
        let tail = if scaled_phi == 0 {
            0
        } else {
            let r = mills_ratio_fast_q64(u)?;
            if scaled_phi < ONE_Q64 && r <= (2i128 << 64) {
                let r_q63 = ((r as u128 + 1) >> 1) as u64;
                ((mul_u64_wide(scaled_phi as u64, r_q63) + (1u128 << 62)) >> 63) as i128
            } else {
                checked_mul_q64_nearest(scaled_phi, r)?
            }
        };
        let scaled_cdf = exp_a.checked_sub(tail)?;
        Some((scaled_phi, scaled_cdf))
    }
}

/// Log-domain fused `(e^a * phi(z), e^a * Phi(z))` in `Q64.64`.
///
/// Cancels `a - u^2/2` in log space prior to exponentiation when `z < 0`, preventing both
/// `i128` overflow (`a > 40`) and premature tail-zeroing (`z < -9.5` while `e^a >> 1`).
#[inline(never)]
pub fn exp_times_pdf_cdf_fused_q64(a_q64: i128, z_q64: i128) -> Option<(i128, i128)> {
    let exp_a_opt = if z_q64 >= 0 {
        exp_signed_fast_q64(a_q64)
    } else {
        None
    };
    exp_times_pdf_cdf_with_exp_a_q64(a_q64, exp_a_opt, z_q64)
}

/// Evaluate SVI total variance $w(k) = a + b(\rho(k - m) + \sqrt{(k - m)^2 + \sigma^2})$ in `Q64.64`.
#[inline(never)]
pub fn svi_total_variance_q64(k_log_mny_q64: i128, params: &SviParamsQ64) -> Option<i128> {
    let dk = k_log_mny_q64.checked_sub(params.m)?;
    let dk2 = checked_mul_q64_nearest(dk, dk)?;
    let sig2 = checked_mul_q64_nearest(params.sigma, params.sigma)?;
    let inner = dk2.checked_add(sig2)?;
    let rad = if inner <= 0 {
        0
    } else {
        sqrt_and_rsqrt_q64_fast(inner)?.0
    };
    let rho_dk = checked_mul_q64_nearest(params.rho, dk)?;
    let inner_sum = rho_dk.checked_add(rad)?;
    let w = params
        .a
        .checked_add(checked_mul_q64_nearest(params.b, inner_sum)?)?;
    Some(if w < SVI_W_MIN_Q64 { SVI_W_MIN_Q64 } else { w })
}

/// Write scale-invariant dimensionless `Q64.64` Black-Scholes + SVI prices and all analytical
/// vanilla & digital Greeks directly into `out`, keeping the SBF stack frame strictly `< 512 B`.
#[inline(never)]
pub fn eval_bs_svi_dimless_into_q64(
    k_over_s_q64: i128,
    tau_q64: i128,
    r_q64: i128,
    q_q64: i128,
    svi: &SviParamsQ64,
    out: &mut DimlessGreeksQ64,
) -> Option<()> {
    if k_over_s_q64 <= 0 || tau_q64 <= 0 {
        return None;
    }
    let df_r = exp_signed_fast_q64(-checked_mul_q64_nearest(r_q64, tau_q64)?)?;
    let df_q = exp_signed_fast_q64(-checked_mul_q64_nearest(q_q64, tau_q64)?)?;
    let ln_k_over_s = ln_q64_fast(k_over_s_q64)?;
    let carry_tau = checked_mul_q64_nearest(r_q64.checked_sub(q_q64)?, tau_q64)?;
    let k_log_mny = ln_k_over_s.checked_sub(carry_tau)?;
    let ln_f_over_k = k_log_mny.checked_neg()?;

    let w = svi_total_variance_q64(k_log_mny, svi)?;
    let (nu, inv_nu) = sqrt_and_rsqrt_q64_fast(w)?;
    let (sqrt_tau, inv_sqrt_tau) = sqrt_and_rsqrt_q64_fast(tau_q64)?;
    let sigma = checked_mul_q64_nearest(nu, inv_sqrt_tau)?;
    out.iv = sigma;
    let inv_sigma = checked_mul_q64_nearest(sqrt_tau, inv_nu)?;

    let d1 = checked_mul_q64_nearest(ln_f_over_k.checked_add(w >> 1)?, inv_nu)?;
    let d2 = d1.checked_sub(nu)?;
    let (phi1, cdf_pos1, cdf_neg1) = normal_pdf_cdf_ext_fast_q64(d1)?;
    let (phi2, cdf_pos2, cdf_neg2) = normal_pdf_cdf_ext_fast_q64(d2)?;

    let k_norm_df_r = checked_mul_q64_nearest(k_over_s_q64, df_r)?;
    let df_q_cdf_pos1 = checked_mul_q64_nearest(df_q, cdf_pos1)?;
    let df_q_cdf_neg1 = checked_mul_q64_nearest(df_q, cdf_neg1)?;

    out.call_pct_s = df_q_cdf_pos1
        .checked_sub(checked_mul_q64_nearest(k_norm_df_r, cdf_pos2)?)?
        .max(0);
    out.put_pct_s = checked_mul_q64_nearest(k_norm_df_r, cdf_neg2)?
        .checked_sub(df_q_cdf_neg1)?
        .max(0);

    out.delta_call = df_q_cdf_pos1;
    out.delta_put = -df_q_cdf_neg1;

    let df_q_phi1 = checked_mul_q64_nearest(df_q, phi1)?;
    out.gamma_s = checked_mul_q64_nearest(df_q_phi1, inv_nu)?;
    out.vega_pct_s = checked_mul_q64_nearest(df_q_phi1, sqrt_tau)?;

    let diff_term = checked_mul_q64_nearest(
        df_q_phi1,
        checked_mul_q64_nearest(sigma, inv_sqrt_tau >> 1)?,
    )?;
    let r_k_norm_df_r = checked_mul_q64_nearest(r_q64, k_norm_df_r)?;
    let q_df_q = checked_mul_q64_nearest(q_q64, df_q)?;
    out.theta_call_pct_s = (-diff_term)
        .checked_sub(checked_mul_q64_nearest(r_k_norm_df_r, cdf_pos2)?)?
        .checked_add(checked_mul_q64_nearest(q_df_q, cdf_pos1)?)?;
    out.theta_put_pct_s = (-diff_term)
        .checked_add(checked_mul_q64_nearest(r_k_norm_df_r, cdf_neg2)?)?
        .checked_sub(checked_mul_q64_nearest(q_df_q, cdf_neg1)?)?;

    out.digital_call = checked_mul_q64_nearest(df_r, cdf_pos2)?;
    out.digital_put = checked_mul_q64_nearest(df_r, cdf_neg2)?;
    let df_r_phi2 = checked_mul_q64_nearest(df_r, phi2)?;
    let digital_delta_s = checked_mul_q64_nearest(df_r_phi2, inv_nu)?;
    out.digital_delta_s = digital_delta_s;
    out.digital_gamma_s2 =
        -checked_mul_q64_nearest(checked_mul_q64_nearest(digital_delta_s, d1)?, inv_nu)?;
    out.digital_vega =
        -checked_mul_q64_nearest(checked_mul_q64_nearest(df_r_phi2, d1)?, inv_sigma)?;

    Some(())
}

/// Scale-invariant dimensionless `Q64.64` Black-Scholes + SVI prices and all 9 analytical vanilla & digital Greeks.
///
/// Accepts `k_over_s_q64 = K / S` directly so spot prices from `$1e-7` to `$100,000` execute
/// identical bit-for-bit arithmetic.
#[inline(never)]
pub fn eval_bs_svi_dimless_q64(
    k_over_s_q64: i128,
    tau_q64: i128,
    r_q64: i128,
    q_q64: i128,
    svi: &SviParamsQ64,
) -> Option<DimlessGreeksQ64> {
    let mut out = DimlessGreeksQ64::default();
    eval_bs_svi_dimless_into_q64(k_over_s_q64, tau_q64, r_q64, q_q64, svi, &mut out)?;
    Some(out)
}

/// Exact dimensionless Vanilla Put `(put_pct_s, delta_put)` for knocked-in barriers (`H >= S` or `K <= H`).
#[inline(never)]
fn eval_bs_vanilla_put_dimless_q64(
    k_over_s_q64: i128,
    tau_q64: i128,
    r_q64: i128,
    q_q64: i128,
    sigma_q64: i128,
) -> Option<(i128, i128)> {
    let (sqrt_tau, _) = sqrt_and_rsqrt_q64_fast(tau_q64)?;
    let nu = checked_mul_q64_nearest(sigma_q64, sqrt_tau)?;
    let inv_nu = inv_q64_fast(nu)?;
    let df_r = exp_signed_fast_q64(-checked_mul_q64_nearest(r_q64, tau_q64)?)?;
    let df_q = exp_signed_fast_q64(-checked_mul_q64_nearest(q_q64, tau_q64)?)?;

    let ln_k_over_s = ln_q64_fast(k_over_s_q64)?;
    let carry_tau = checked_mul_q64_nearest(r_q64.checked_sub(q_q64)?, tau_q64)?;
    let ln_f_over_k = carry_tau.checked_sub(ln_k_over_s)?;
    let w = checked_mul_q64_nearest(nu, nu)?;
    let d1 = checked_mul_q64_nearest(ln_f_over_k.checked_add(w >> 1)?, inv_nu)?;
    let d2 = d1.checked_sub(nu)?;

    let (_, _, cdf_neg1) = normal_pdf_cdf_ext_fast_q64(d1)?;
    let (_, _, cdf_neg2) = normal_pdf_cdf_ext_fast_q64(d2)?;
    let k_df_r = checked_mul_q64_nearest(k_over_s_q64, df_r)?;
    let df_q_cdf_neg1 = checked_mul_q64_nearest(df_q, cdf_neg1)?;
    let put_pct_s = checked_mul_q64_nearest(k_df_r, cdf_neg2)?
        .checked_sub(df_q_cdf_neg1)?
        .max(0);
    Some((put_pct_s, -df_q_cdf_neg1))
}

/// Scale-invariant log-domain-fused Down-and-In Put `(price_pct_s, delta)` with BGK discrete monitoring correction.
///
/// Handles knocked-in (`H >= S`) and ITM-below-barrier (`K <= H`) regimes via exact Vanilla Put, and
/// uses Reiner-Rubinstein algebraic factoring + hoisted `exp(a1)`/`exp(a2)` for `< 15k CUs` and `< 512 B` frame.
#[inline(never)]
pub fn eval_barrier_di_put_dimless_q64(
    k_over_s_q64: i128,
    h_over_s_q64: i128,
    tau_q64: i128,
    r_q64: i128,
    q_q64: i128,
    sigma_q64: i128,
    dt_obs_q64: i128,
) -> Option<(i128, i128)> {
    if k_over_s_q64 <= 0 || h_over_s_q64 <= 0 || tau_q64 <= 0 || sigma_q64 <= 0 || dt_obs_q64 < 0 {
        return None;
    }
    if h_over_s_q64 >= ONE_Q64 || k_over_s_q64 <= h_over_s_q64 {
        return eval_bs_vanilla_put_dimless_q64(k_over_s_q64, tau_q64, r_q64, q_q64, sigma_q64);
    }

    let (sqrt_tau, _) = sqrt_and_rsqrt_q64_fast(tau_q64)?;
    let nu = checked_mul_q64_nearest(sigma_q64, sqrt_tau)?;
    let inv_nu = inv_q64_fast(nu)?;

    let h_eff_over_s = if dt_obs_q64 > 0 {
        let (sqrt_dt, _) = sqrt_and_rsqrt_q64_fast(dt_obs_q64)?;
        let shift =
            checked_mul_q64_nearest(checked_mul_q64_nearest(BGK_BETA_Q64, sigma_q64)?, sqrt_dt)?;
        checked_mul_q64_nearest(h_over_s_q64, exp_signed_fast_q64(-shift)?)?
    } else {
        h_over_s_q64
    };
    if h_eff_over_s >= ONE_Q64 || k_over_s_q64 <= h_eff_over_s {
        return eval_bs_vanilla_put_dimless_q64(k_over_s_q64, tau_q64, r_q64, q_q64, sigma_q64);
    }

    let df_r = exp_signed_fast_q64(-checked_mul_q64_nearest(r_q64, tau_q64)?)?;
    let df_q = exp_signed_fast_q64(-checked_mul_q64_nearest(q_q64, tau_q64)?)?;
    let sigma2 = checked_mul_q64_nearest(sigma_q64, sigma_q64)?;
    let lambda = HALF_Q64.checked_add(checked_mul_q64_nearest(
        r_q64.checked_sub(q_q64)?,
        inv_q64_fast(sigma2)?,
    )?)?;
    let lam_nu = checked_mul_q64_nearest(lambda, nu)?;
    let two_lam = lambda.checked_add(lambda)?;
    let two_lam_m2 = two_lam.checked_sub(2i128 << 64)?;

    let ln_h_over_s = ln_q64_fast(h_eff_over_s)?;
    let ln_k_over_s = ln_q64_fast(k_over_s_q64)?;
    let two_ln_h_over_s = ln_h_over_s.checked_add(ln_h_over_s)?;
    let ln_h2_over_sk = two_ln_h_over_s.checked_sub(ln_k_over_s)?;

    let z_hs = checked_mul_q64_nearest(ln_h_over_s, inv_nu)?;
    let x1 = lam_nu.checked_sub(z_hs)?;
    let y1 = z_hs.checked_add(lam_nu)?;
    let y = checked_mul_q64_nearest(ln_h2_over_sk, inv_nu)?.checked_add(lam_nu)?;

    let a1 = checked_mul_q64_nearest(two_lam, ln_h_over_s)?;
    let a2 = a1.checked_sub(two_ln_h_over_s)?;

    let (phi_nx1, cdf_nx1, _) = normal_pdf_cdf_ext_fast_q64(-x1)?;
    let (phi_nx1_nu, cdf_nx1_nu, _) = normal_pdf_cdf_ext_fast_q64((-x1).checked_add(nu)?)?;

    let y_m_nu = y.checked_sub(nu)?;
    let y1_m_nu = y1.checked_sub(nu)?;
    let exp_a1_opt = if y >= 0 || y1 >= 0 {
        exp_signed_fast_q64(a1)
    } else {
        None
    };
    let exp_a2_opt = if y_m_nu >= 0 || y1_m_nu >= 0 {
        exp_signed_fast_q64(a2)
    } else {
        None
    };

    let (sphi_y_a1, scdf_y_a1) = exp_times_pdf_cdf_with_exp_a_q64(a1, exp_a1_opt, y)?;
    let scdf_y1_a1 = exp_times_cdf_from_known_phi_q64(exp_a1_opt, phi_nx1, y1)?;
    let (sphi_ynu_a2, scdf_ynu_a2) = exp_times_pdf_cdf_with_exp_a_q64(a2, exp_a2_opt, y_m_nu)?;
    let scdf_y1nu_a2 = exp_times_cdf_from_known_phi_q64(exp_a2_opt, phi_nx1_nu, y1_m_nu)?;

    let k_df_r = checked_mul_q64_nearest(k_over_s_q64, df_r)?;
    let diff_cdf_a1 = scdf_y_a1.checked_sub(scdf_y1_a1)?;
    let diff_cdf_a2 = scdf_ynu_a2.checked_sub(scdf_y1nu_a2)?;

    let neg_df_q_cdf_nx1 = -checked_mul_q64_nearest(df_q, cdf_nx1)?;
    let term1 = neg_df_q_cdf_nx1.checked_add(checked_mul_q64_nearest(k_df_r, cdf_nx1_nu)?)?;
    let term2 = checked_mul_q64_nearest(df_q, diff_cdf_a1)?;
    let term3 = -checked_mul_q64_nearest(k_df_r, diff_cdf_a2)?;
    let price_pct_s = term1.checked_add(term2)?.checked_add(term3)?;

    let d2_part = checked_mul_q64_nearest(
        df_q,
        checked_mul_q64_nearest(ONE_Q64.checked_sub(two_lam)?, diff_cdf_a1)?,
    )?;
    let d3_part =
        checked_mul_q64_nearest(k_df_r, checked_mul_q64_nearest(two_lam_m2, diff_cdf_a2)?)?;
    let df_q_inv_nu = checked_mul_q64_nearest(df_q, inv_nu)?;
    let k_df_r_inv_nu = checked_mul_q64_nearest(k_df_r, inv_nu)?;
    let d4_part = checked_mul_q64_nearest(df_q_inv_nu, (phi_nx1 << 1).checked_sub(sphi_y_a1)?)?;
    let d5_part =
        -checked_mul_q64_nearest(k_df_r_inv_nu, (phi_nx1_nu << 1).checked_sub(sphi_ynu_a2)?)?;
    let delta = neg_df_q_cdf_nx1
        .checked_add(d2_part)?
        .checked_add(d3_part)?
        .checked_add(d4_part)?
        .checked_add(d5_part)?;

    Some((price_pct_s, delta))
}
