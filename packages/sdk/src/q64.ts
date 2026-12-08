/**
 * Pure bigint Q64.64 fixed-point arithmetic & AlignedI128 codec.
 * Mirrors `crates/meridian-math/src/i256.rs` and `crates/meridian-math/src/q64.rs` 1-to-1.
 * Zero floating-point arithmetic is used in any fixed-point calculation.
 */

export const ONE_Q64 = 1n << 64n; // 18_446_744_073_709_551_616n
export const HALF_Q64 = 1n << 63n; // 9_223_372_036_854_775_808n
export const MAX_Z_Q64 = 6n << 64n; // 110_680_464_442_257_309_696n
export const MIN_TAU_EFF_SECONDS = 60n;
export const BPS_SCALE = 10_000n;
export const MICRO_USDC_SCALE = 1_000_000n;
export const LAMPORTS_PER_SOL = 1_000_000_000n;

export const I128_MIN = -(1n << 127n);
export const I128_MAX = (1n << 127n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;
export const U64_MAX = (1n << 64n) - 1n;

const MASK_64 = (1n << 64n) - 1n;
const SAT_HI_THRESHOLD = 1n << 63n;

export interface AlignedI128Parts {
  lo: bigint;
  hi: bigint;
}

export function absBigInt(v: bigint): bigint {
  return v < 0n ? -v : v;
}

export function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

export function maxBigInt(a: bigint, b: bigint): bigint {
  return a > b ? a : b;
}

export function clampBigInt(v: bigint, minVal: bigint, maxVal: bigint): bigint {
  if (v < minVal) return minVal;
  if (v > maxVal) return maxVal;
  return v;
}

export function saturatingAddI128(a: bigint, b: bigint): bigint {
  return clampBigInt(a + b, I128_MIN, I128_MAX);
}

export function saturatingSubI128(a: bigint, b: bigint): bigint {
  return clampBigInt(a - b, I128_MIN, I128_MAX);
}

export function saturatingAddU64(a: bigint, b: bigint): bigint {
  const sum = a + b;
  return sum > U64_MAX ? U64_MAX : sum;
}

export function saturatingSubU64(a: bigint, b: bigint): bigint {
  return a > b ? a - b : 0n;
}

export function decodeAlignedI128Parts(lo: bigint, hi: bigint): bigint {
  return (hi << 64n) | (lo & MASK_64);
}

export function encodeAlignedI128Parts(value: bigint): AlignedI128Parts {
  return {
    lo: BigInt.asUintN(64, value),
    hi: BigInt.asIntN(64, value >> 64n),
  };
}

/**
 * Decode an `AlignedI128 { lo: u64, hi: i64 }` (16 bytes LE, 8-byte aligned) into signed `bigint`.
 */
export function readAlignedI128(view: DataView, offset: number): bigint {
  const lo = view.getBigUint64(offset, true);
  const hi = view.getBigInt64(offset + 8, true);
  return (hi << 64n) | lo;
}

/**
 * Encode a signed `bigint` into `AlignedI128 { lo: u64, hi: i64 }` (16 bytes LE).
 */
export function writeAlignedI128(view: DataView, offset: number, value: bigint): void {
  view.setBigUint64(offset, BigInt.asUintN(64, value), true);
  view.setBigInt64(offset + 8, BigInt.asIntN(64, value >> 64n), true);
}

/**
 * Count leading zeros in an unsigned 128-bit integer (`u128::leading_zeros`).
 */
export function clz128(v: bigint): number {
  const u = v & U128_MAX;
  if (u === 0n) return 128;
  return 128 - u.toString(2).length;
}

/**
 * Exact integer floor square root for non-negative bigint (`isqrt_u128` / `isqrt_u256`).
 */
export function isqrtBigInt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  if (n < 2n) return n;
  const bitLen = BigInt(n.toString(2).length);
  let x = 1n << ((bitLen + 1n) >> 1n);
  for (;;) {
    const next = (x + n / x) >> 1n;
    if (next >= x) {
      return x;
    }
    x = next;
  }
}

/**
 * Signed `Q64.64` multiplication rounded strictly toward -infinity (`floor`).
 * Mirrors `meridian_math::q64::mul_q64_floor`.
 */
export function mulQ64Floor(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  const neg = (a < 0n) !== (b < 0n);
  const absProd = absBigInt(a) * absBigInt(b);
  const hi = absProd >> 128n;
  if (hi >= SAT_HI_THRESHOLD) {
    return neg ? I128_MIN : I128_MAX;
  }
  const q = absProd >> 64n;
  const rem = absProd & MASK_64;
  if (!neg) {
    return q;
  }
  return rem !== 0n ? -q - 1n : -q;
}

/**
 * Signed `Q64.64` multiplication rounded strictly toward +infinity (`ceil`).
 * Mirrors `meridian_math::q64::mul_q64_ceil`.
 */
export function mulQ64Ceil(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  const neg = (a < 0n) !== (b < 0n);
  const absProd = absBigInt(a) * absBigInt(b);
  const hi = absProd >> 128n;
  if (hi >= SAT_HI_THRESHOLD) {
    return neg ? I128_MIN : I128_MAX;
  }
  const q = absProd >> 64n;
  const rem = absProd & MASK_64;
  if (!neg) {
    if (rem !== 0n) {
      return q + 1n > I128_MAX ? I128_MAX : q + 1n;
    }
    return q;
  }
  return -q;
}

/**
 * Signed `Q64.64` multiplication rounded to nearest (`rem >= 2^63` rounds away from zero).
 * Mirrors `meridian_math::q64::mul_q64_nearest`.
 */
export function mulQ64Nearest(a: bigint, b: bigint): bigint {
  if (a === 0n || b === 0n) return 0n;
  const neg = (a < 0n) !== (b < 0n);
  const absProd = absBigInt(a) * absBigInt(b);
  const hi = absProd >> 128n;
  if (hi >= SAT_HI_THRESHOLD) {
    return neg ? I128_MIN : I128_MAX;
  }
  const q = absProd >> 64n;
  const rem = absProd & MASK_64;
  const rounded = rem >= HALF_Q64 ? q + 1n : q;
  const clamped = rounded > I128_MAX ? I128_MAX : rounded;
  return neg ? -clamped : clamped;
}

/**
 * Signed `Q64.64` division `(num << 64) / den` rounded strictly toward -infinity (`floor`).
 * Mirrors `meridian_math::q64::div_q64_floor`.
 */
export function divQ64Floor(num: bigint, den: bigint): bigint {
  if (den === 0n) {
    return num < 0n ? I128_MIN : I128_MAX;
  }
  if (num === 0n) return 0n;
  const neg = (num < 0n) !== (den < 0n);
  const nAbs = absBigInt(num) << 64n;
  const dAbs = absBigInt(den);
  const q = nAbs / dAbs;
  const hasRem = nAbs % dAbs !== 0n;
  const qClamped = q > I128_MAX ? I128_MAX : q;
  if (!neg) {
    return qClamped;
  }
  if (hasRem) {
    const res = -qClamped - 1n;
    return res < I128_MIN ? I128_MIN : res;
  }
  return -qClamped;
}

/**
 * Signed `Q64.64` division `(num << 64) / den` rounded strictly toward +infinity (`ceil`).
 * Mirrors `meridian_math::q64::div_q64_ceil`.
 */
export function divQ64Ceil(num: bigint, den: bigint): bigint {
  if (den === 0n) {
    return num < 0n ? I128_MIN : I128_MAX;
  }
  if (num === 0n) return 0n;
  const neg = (num < 0n) !== (den < 0n);
  const nAbs = absBigInt(num) << 64n;
  const dAbs = absBigInt(den);
  const q = nAbs / dAbs;
  const hasRem = nAbs % dAbs !== 0n;
  const qClamped = q > I128_MAX ? I128_MAX : q;
  if (!neg) {
    if (hasRem) {
      return qClamped + 1n > I128_MAX ? I128_MAX : qClamped + 1n;
    }
    return qClamped;
  }
  return -qClamped;
}

export function divQ64NearestPos(num: bigint, den: bigint): bigint {
  return divQ64Floor(num, den);
}

/**
 * Compute `floor((a * b) / den)` with exact 256-bit intermediate product.
 * Mirrors `meridian_math::q64::mul_div_floor_q64`.
 */
export function mulDivFloorQ64(a: bigint, b: bigint, den: bigint): bigint {
  if (den === 0n) return I128_MAX;
  if (a === 0n || b === 0n) return 0n;
  const neg = ((a < 0n) !== (b < 0n)) !== (den < 0n);
  const nAbs = absBigInt(a) * absBigInt(b);
  const dAbs = absBigInt(den);
  const q = nAbs / dAbs;
  const hasRem = nAbs % dAbs !== 0n;
  const qClamped = q > I128_MAX ? I128_MAX : q;
  if (!neg) return qClamped;
  if (hasRem) {
    const res = -qClamped - 1n;
    return res < I128_MIN ? I128_MIN : res;
  }
  return -qClamped;
}

/**
 * Compute `ceil((a * b) / den)` with exact 256-bit intermediate product.
 * Mirrors `meridian_math::q64::mul_div_ceil_q64`.
 */
export function mulDivCeilQ64(a: bigint, b: bigint, den: bigint): bigint {
  if (den === 0n) return I128_MAX;
  if (a === 0n || b === 0n) return 0n;
  const neg = ((a < 0n) !== (b < 0n)) !== (den < 0n);
  const nAbs = absBigInt(a) * absBigInt(b);
  const dAbs = absBigInt(den);
  const q = nAbs / dAbs;
  const hasRem = nAbs % dAbs !== 0n;
  const qClamped = q > I128_MAX ? I128_MAX : q;
  if (!neg) {
    if (hasRem) {
      return qClamped + 1n > I128_MAX ? I128_MAX : qClamped + 1n;
    }
    return qClamped;
  }
  return -qClamped;
}

/**
 * Exact integer floor square root of a non-negative `Q64.64` value: `floor(sqrt(x * 2^64))`.
 */
export function sqrtQ64Floor(xQ64: bigint): bigint {
  if (xQ64 <= 0n) return 0n;
  return isqrtBigInt(xQ64 << 64n);
}

/**
 * Exact integer ceil square root of a non-negative `Q64.64` value: `ceil(sqrt(x * 2^64))`.
 */
export function sqrtQ64Ceil(xQ64: bigint): bigint {
  if (xQ64 <= 0n) return 0n;
  const root = sqrtQ64Floor(xQ64);
  const sqFloor = mulQ64Floor(root, root);
  return sqFloor < xQ64 ? root + 1n : root;
}

/**
 * Convert basis points (`1..=10000`) to `Q64.64` (`(bps << 64) / 10000`).
 */
export function bpsToQ64(bps: number | bigint): bigint {
  return (BigInt(bps) << 64n) / BPS_SCALE;
}

/**
 * Convert `Q64.64` probability in `[0, ONE_Q64]` to basis points (`0..=10000`, floor).
 */
export function q64ToBpsFloor(xQ64: bigint): number {
  if (xQ64 <= 0n) return 0;
  const scaled = mulQ64Floor(xQ64, BPS_SCALE << 64n) >> 64n;
  return scaled > 10_000n ? 10_000 : Number(scaled);
}

/**
 * Convert `Q64.64` probability in `[0, ONE_Q64]` to basis points (`0..=10000`, ceil).
 */
export function q64ToBpsCeil(xQ64: bigint): number {
  if (xQ64 <= 0n) return 0;
  const prod = (xQ64 * BPS_SCALE + (ONE_Q64 - 1n)) >> 64n;
  return prod > 10_000n ? 10_000 : Number(prod);
}

/**
 * Convert integer micro-USDC (or integer units) to `Q64.64` (`value << 64n`).
 */
export function intToQ64(value: bigint | number): bigint {
  return BigInt(value) << 64n;
}

/**
 * Truncate `Q64.64` toward zero / -infinity (`x >> 64n`) to integer part.
 */
export function q64ToIntFloor(xQ64: bigint): bigint {
  return xQ64 >> 64n;
}

/**
 * Display-boundary helper: convert `Q64.64` to JS number (never use for consensus/collateral math!).
 */
export function q64ToDisplayNumber(xQ64: bigint, precision = 1_000_000n): number {
  const scaled = (xQ64 * precision) >> 64n;
  return Number(scaled) / Number(precision);
}

/**
 * Convert a decimal number (e.g. from display input) to `Q64.64` via micro-scale integer math.
 */
export function displayNumberToQ64(value: number, scale = 1_000_000): bigint {
  const scaledInt = BigInt(Math.round(value * scale));
  return (scaledInt << 64n) / BigInt(scale);
}

/**
 * Format `Q64.64` fixed-point value as a decimal string without IEEE-754 float intermediate.
 */
export function formatQ64(xQ64: bigint, decimals = 6): string {
  const neg = xQ64 < 0n;
  const absVal = absBigInt(xQ64);
  const scale = 10n ** BigInt(decimals);
  const scaled = (absVal * scale + HALF_Q64) >> 64n;
  const whole = scaled / scale;
  const frac = (scaled % scale).toString().padStart(decimals, "0");
  return `${neg ? "-" : ""}${whole.toString()}.${frac}`;
}

const LN2_Q64_LOCAL = 12_786_308_645_202_655_660n;
const SQRT2_Q64_U128 = 26_087_635_650_665_564_425n;
const LN_ODD_INV_Q64: readonly bigint[] = [
  ONE_Q64,
  ((1n << 64n) + 1n) / 3n,
  ((1n << 64n) + 2n) / 5n,
  ((1n << 64n) + 3n) / 7n,
  ((1n << 64n) + 4n) / 9n,
  ((1n << 64n) + 5n) / 11n,
  ((1n << 64n) + 6n) / 13n,
  ((1n << 64n) + 7n) / 15n,
  ((1n << 64n) + 8n) / 17n,
  ((1n << 64n) + 9n) / 19n,
  ((1n << 64n) + 10n) / 21n,
  ((1n << 64n) + 11n) / 23n,
];

/**
 * Pure bigint fixed-point natural logarithm `ln(x)` in signed `Q64.64` (`0` floats, bit-for-bit
 * identical to `meridian_math::q64::ln_q64`).
 */
export function lnQ64(xQ64: bigint): bigint {
  if (xQ64 <= 0n) return I128_MIN;
  if (xQ64 === ONE_Q64) return 0n;
  const ux = xQ64 & U128_MAX;
  const bitPos = 127 - clz128(ux);
  let k = bitPos - 64;
  let m: bigint;
  if (k > 0) {
    const shift = BigInt(k);
    m = (ux + (1n << (shift - 1n))) >> shift;
  } else if (k < 0) {
    m = ux << BigInt(-k);
  } else {
    m = ux;
  }
  if (m > SQRT2_Q64_U128) {
    m = (m + 1n) >> 1n;
    k += 1;
  }
  const t = divQ64Floor(m - ONE_Q64, m + ONE_Q64);
  const t2 = mulQ64Nearest(t, t);
  let acc = LN_ODD_INV_Q64[11]!;
  for (let j = 10; j >= 0; j -= 1) {
    acc = LN_ODD_INV_Q64[j]! + mulQ64Nearest(t2, acc);
  }
  const lnM = mulQ64Nearest(t, acc) << 1n;
  return BigInt(k) * LN2_Q64_LOCAL + lnM;
}

/**
 * Exact non-negative `|ln(num / den)|` in `Q64.64` (`0` floats, bit-for-bit identical to
 * `meridian_math::q64::abs_ln_ratio_q64`).
 */
export function absLnRatioQ64(num: bigint, den: bigint): bigint {
  if (num <= 0n || den <= 0n || num === den) return 0n;
  const hi = num > den ? num : den;
  const lo = num > den ? den : num;
  const ratioQ64 = divQ64Floor(hi, lo);
  const l = lnQ64(ratioQ64);
  return l < 0n ? 0n : l;
}
