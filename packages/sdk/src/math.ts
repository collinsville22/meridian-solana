/**
 * Pure bigint quantitative math mirror for Project MERIDIAN (`crates/meridian-math`).
 * Includes:
 * - Locked 16-term Clenshaw-Chebyshev Mills-ratio Gaussian kernel (`phi`, `Phi`, `Phi^-1`)
 * - Symmetric unit-reserve `pm-AMM` solver, epoch-anchored crankless decay & dynamic fee preview
 * - Mint-and-Swap marginal price alignment & Gaussian Score Martingale probability cones
 * - Tranched Collar `$1.00` 3-way decomposition & hazard rate preview
 * - Asymmetric Fast-Down / Slow-Up EMA depth & convex OI multipliers
 * - 9-node `{K-, K+}` SPAN-on-SVM portfolio health, liquidation preview & partial liq solver
 */

import { sha256 } from "@noble/hashes/sha256";
import {
  EXEC_SOURCE_MAKER_RFQ,
  EXEC_SOURCE_OP_AMM,
  GENESIS_BID_DOMAIN,
  GENESIS_BUCKET_STEP_BPS,
  GENESIS_NUM_BUCKETS,
  NoteTemplateKind,
  SUM_LEAF_DOMAIN,
  SUM_NODE_DOMAIN,
} from "./constants.js";
import type { TrancheVaultStateData } from "./codecs.js";
import {
  BPS_SCALE,
  HALF_Q64,
  I128_MAX,
  I128_MIN,
  MAX_Z_Q64,
  MIN_TAU_EFF_SECONDS,
  ONE_Q64,
  U64_MAX,
  absBigInt,
  absLnRatioQ64,
  bpsToQ64,
  clampBigInt,
  clz128,
  divQ64Ceil,
  divQ64Floor,
  divQ64NearestPos,
  isqrtBigInt,
  lnQ64,
  maxBigInt,
  minBigInt,
  mulDivFloorQ64,
  mulQ64Ceil,
  mulQ64Floor,
  mulQ64Nearest,
  q64ToBpsFloor,
  saturatingAddI128,
  saturatingAddU64,
  saturatingSubI128,
  saturatingSubU64,
  sqrtQ64Ceil,
  sqrtQ64Floor,
} from "./q64.js";

// ============================================================================
// 1. GAUSSIAN KERNEL (Clenshaw-Chebyshev Mills Ratio + Cubic Halley PPF)
// ============================================================================

export const LOG2_E_Q64 = 26_613_026_195_688_644_983n;
export const LN2_Q64 = 12_786_308_645_202_655_660n;
export const INV_SQRT_2PI_Q64 = 7_359_186_146_747_308_027n;
export const SQRT_PI_OVER_2_Q64 = 23_119_564_345_517_279_371n;
export const SQRT_2PI_Q64 = 46_239_225_549_264_658_940n;
export const INV_1_25_Q64 = 14_757_395_258_967_641_293n;
export const INV_1_75_Q64 = 10_540_996_613_548_315_209n;

export const EXP_C_Q64: readonly bigint[] = [
  18_446_744_073_709_551_616n,
  18_446_744_073_709_551_616n,
  9_223_372_036_854_775_808n,
  3_074_457_345_618_258_603n,
  768_614_336_404_564_651n,
  153_722_867_280_912_930n,
  25_620_477_880_152_155n,
  3_660_068_268_593_165n,
  457_508_533_574_146n,
  50_834_281_508_238n,
  5_083_428_150_824n,
  462_129_831_893n,
  38_510_819_324n,
  2_962_370_717n,
  211_597_908n,
  14_106_527n,
  881_658n,
] as const;

export const LOCKED_CHEB1_Q64: readonly bigint[] = [
  23_580_895_653_260_812_288n,
  -390_980_591_406_252_544n,
  -501_073_100_969_665_024n,
  245_759_892_741_529_088n,
  -78_721_918_195_619_840n,
  20_704_930_982_339_584n,
  -4_797_288_151_430_144n,
  1_011_944_873_470_720n,
  -198_043_524_075_776n,
  36_402_025_053_952n,
  -6_338_522_700_288n,
  1_052_266_686_720n,
  -167_375_189_504n,
  25_609_568_000n,
  -3_780_325_376n,
  530_291_360n,
] as const;

export const LOCKED_CHEB2_Q64: readonly bigint[] = [
  21_806_105_269_753_937_920n,
  -942_667_774_448_527_872n,
  113_849_209_953_485_312n,
  -10_215_218_397_254_144n,
  130_113_356_793_344n,
  234_948_165_530_624n,
  -77_544_125_216_256n,
  18_162_259_613_440n,
  -3_665_186_159_872n,
  675_997_248_512n,
  -116_996_339_968n,
  19_275_867_904n,
  -3_049_980_288n,
  466_000_768n,
  -68_799_744n,
  9_610_720n,
] as const;

export interface GaussianPdfCdf {
  phiQ64: bigint;
  cdfPosQ64: bigint;
  cdfNegQ64: bigint;
}

/**
 * Standard Normal PDF `phi(z)` in `Q64.64`.
 */
export function normalPdfQ64(zQ64: bigint): bigint {
  const u = minBigInt(absBigInt(zQ64), MAX_Z_Q64);
  const uSq = mulQ64Nearest(u, u);
  const w = uSq >> 1n;

  const k = maxBigInt(w / LN2_Q64, 0n);
  const r = maxBigInt(w - k * LN2_Q64, 0n);

  let acc = EXP_C_Q64[16]!;
  for (let j = 15; j >= 0; j -= 1) {
    acc = EXP_C_Q64[j]! - mulQ64Nearest(r, acc);
  }

  const scaled = mulQ64Nearest(INV_SQRT_2PI_Q64, acc);
  if (k >= 64n) return 0n;
  if (k === 0n) return scaled;
  const halfBit = 1n << (k - 1n);
  return (scaled + halfBit) >> k;
}

/**
 * Gaussian Mills Ratio `R(u) = (1 - Phi(u)) / phi(u)` via 16-term Clenshaw-Chebyshev recurrence.
 */
export function millsRatioQ64(uQ64: bigint): bigint {
  const u = minBigInt(absBigInt(uQ64), MAX_Z_Q64);
  if (u === 0n) return SQRT_PI_OVER_2_Q64;

  const twoPointFiveQ64 = (2n << 64n) + HALF_Q64;
  let xQ64: bigint;
  let c: readonly bigint[];
  if (u <= twoPointFiveQ64) {
    xQ64 = mulQ64Nearest(u, INV_1_25_Q64) - ONE_Q64;
    c = LOCKED_CHEB1_Q64;
  } else {
    xQ64 = mulQ64Nearest(u - twoPointFiveQ64, INV_1_75_Q64) - ONE_Q64;
    c = LOCKED_CHEB2_Q64;
  }

  const twoX = xQ64 << 1n;
  let bK1 = 0n;
  let bK2 = 0n;
  for (let k = 15; k >= 1; k -= 1) {
    const bK = mulQ64Nearest(twoX, bK1) - bK2 + c[k]!;
    bK2 = bK1;
    bK1 = bK;
  }
  const gQ64 = mulQ64Nearest(xQ64, bK1) - bK2 + c[0]!;
  return divQ64NearestPos(gQ64, u + ONE_Q64);
}

/**
 * Simultaneously compute `(phi(z), Phi(z), Phi(-z))` in `Q64.64` with exact 0-ULP partition of unity.
 */
export function normalPdfCdfQ64(zQ64: bigint): GaussianPdfCdf {
  if (zQ64 === 0n) {
    return {
      phiQ64: INV_SQRT_2PI_Q64,
      cdfPosQ64: HALF_Q64,
      cdfNegQ64: HALF_Q64,
    };
  }
  const u = minBigInt(absBigInt(zQ64), MAX_Z_Q64);
  const phi = normalPdfQ64(u);
  const r = millsRatioQ64(u);
  const tail = clampBigInt(mulQ64Nearest(phi, r), 1n, HALF_Q64);
  if (zQ64 > 0n) {
    return { phiQ64: phi, cdfPosQ64: ONE_Q64 - tail, cdfNegQ64: tail };
  }
  return { phiQ64: phi, cdfPosQ64: tail, cdfNegQ64: ONE_Q64 - tail };
}

export function normalCdfQ64(zQ64: bigint): bigint {
  return normalPdfCdfQ64(zQ64).cdfPosQ64;
}

/**
 * Inverse Standard Normal CDF (probit) `Phi^-1(P)` in `Q64.64`.
 * Exact bit-for-bit mirror of `meridian_math::gaussian::normal_ppf_q64`.
 */
export function normalPpfQ64(pQ64: bigint): bigint {
  const { cdfPosQ64: cdfMin } = normalPdfCdfQ64(-MAX_Z_Q64);
  const p = clampBigInt(pQ64, cdfMin, ONE_Q64 - cdfMin);
  if (p === HALF_Q64) return 0n;

  let low = p < HALF_Q64 ? -MAX_Z_Q64 : 0n;
  let high = p < HALF_Q64 ? 0n : MAX_Z_Q64;

  const q = p - HALF_Q64;
  let z: bigint;
  if (absBigInt(q) <= (ONE_Q64 * 42n) / 100n) {
    z = mulQ64Nearest(q, SQRT_2PI_Q64);
  } else {
    const pTail = q < 0n ? p : ONE_Q64 - p;
    const lz = BigInt(clz128(pTail) - 64);
    const twoNegLnP = 2n * maxBigInt(lz, 1n) * LN2_Q64;
    const zAbs = clampBigInt(sqrtQ64Floor(twoNegLnP), ONE_Q64, MAX_Z_Q64);
    z = q < 0n ? -zAbs : zAbs;
  }
  z = clampBigInt(z, low, high);

  for (let iter = 0; iter < 16; iter += 1) {
    const { phiQ64: phi, cdfPosQ64: cdf } = normalPdfCdfQ64(z);
    const err = cdf - p;
    if (absBigInt(err) <= 1n) break;
    if (err < 0n) {
      low = z;
    } else {
      high = z;
    }
    if (high - low <= 1n) break;

    let nextZ: bigint;
    if (phi > 0n) {
      const delta = clampBigInt(divQ64Floor(err, phi), -MAX_Z_Q64, MAX_Z_Q64);
      const halfZDelta = mulQ64Nearest(z >> 1n, delta);
      const denom = maxBigInt(ONE_Q64 + halfZDelta, ONE_Q64 >> 2n);
      const step = divQ64Floor(delta, denom);
      nextZ = saturatingSubI128(z, step);
    } else {
      nextZ = (low + high) >> 1n;
    }

    if (nextZ <= low || nextZ >= high) {
      z = (low + high) >> 1n;
    } else {
      z = nextZ;
    }
  }
  return z;
}

// ============================================================================
// 2. SYMMETRIC `pm-AMM` & CRANKLESS DECAY (`pm_amm.rs` + `router_math.ts`)
// ============================================================================

export function unitReserveUQ64(zQ64: bigint): bigint {
  const z = clampBigInt(zQ64, -MAX_Z_Q64, MAX_Z_Q64);
  const { phiQ64, cdfNegQ64 } = normalPdfCdfQ64(z);
  return maxBigInt(phiQ64 - mulQ64Ceil(z, cdfNegQ64), 1n);
}

export function optimalReservesQ64(
  zQ64: bigint,
  lQ64: bigint
): { xQ64: bigint; yQ64: bigint } {
  const l = maxBigInt(lQ64, 1n);
  const uPos = unitReserveUQ64(zQ64) + 2n;
  const uNeg = unitReserveUQ64(-zQ64) + 2n;
  return {
    xQ64: mulQ64Ceil(l, uPos) + 4n,
    yQ64: mulQ64Ceil(l, uNeg) + 4n,
  };
}

export function poolValueVQ64(zQ64: bigint, lQ64: bigint): bigint {
  const { phiQ64 } = normalPdfCdfQ64(zQ64);
  return mulQ64Floor(maxBigInt(lQ64, 0n), phiQ64);
}

export function invariantFQ64(xQ64: bigint, yQ64: bigint, lQ64: bigint): bigint {
  const l = maxBigInt(lQ64, 1n);
  const diff = yQ64 - xQ64;
  const z = clampBigInt(divQ64Floor(diff, l), -MAX_Z_Q64, MAX_Z_Q64);
  const { phiQ64, cdfPosQ64 } = normalPdfCdfQ64(z);
  const term1 = mulQ64Floor(diff, cdfPosQ64);
  const term2 = mulQ64Floor(l, phiQ64);
  return term1 + term2 - yQ64;
}

// ============================================================================
// 2B. ORACLE-RECENTERED `OR-pm-AMM` (Form-B Invariant, RV EWMA, Asym Fee)
// ============================================================================

export const OR_DEFAULT_SIGMA_BPS = 8_000;
export const OR_MIN_SIGMA_BPS = 2_000;
export const OR_MAX_SIGMA_BPS = 25_000;
export const OR_DEFAULT_REBAL_FEE_BPS = 2;
export const OR_DEFAULT_SKEW_SLOPE_BPS = 40;
export const OR_MAX_SKEW_PENALTY_BPS = 150;
export const OR_RV_BUCKET_SEC = 60n;
const OR_SECONDS_PER_YEAR = 31_536_000n;
export const MAX_OR_DELTA_Q64 = 2n * MAX_Z_Q64;

/**
 * Evaluate the oracle-recentered `OR-pm-AMM` effective score `z_eff` in `Q64.64`.
 * Bit-for-bit identical to `meridian_math::pm_amm::shifted_score_z_q64`.
 */
export function shiftedScoreZQ64(
  xQ64: bigint,
  yQ64: bigint,
  lQ64: bigint,
  deltaQ64: bigint
): bigint {
  const l = lQ64 > 0n ? lQ64 : 1n;
  const delta = clampBigInt(deltaQ64, -MAX_OR_DELTA_Q64, MAX_OR_DELTA_Q64);
  const dTilde = saturatingAddI128(saturatingSubI128(yQ64, xQ64), mulQ64Floor(l, delta));
  return clampBigInt(divQ64Floor(dTilde, l), -MAX_Z_Q64, MAX_Z_Q64);
}

/**
 * Evaluate the globally C1 & convex Form-B `OR-pm-AMM` invariant in `Q64.64`.
 * Bit-for-bit identical to `meridian_math::pm_amm::shifted_invariant_f_q64`.
 */
export function shiftedInvariantFQ64(
  xQ64: bigint,
  yQ64: bigint,
  lQ64: bigint,
  deltaQ64: bigint
): bigint {
  const l = maxBigInt(lQ64, 1n);
  const delta = clampBigInt(deltaQ64, -MAX_OR_DELTA_Q64, MAX_OR_DELTA_Q64);
  const dTilde = saturatingAddI128(saturatingSubI128(yQ64, xQ64), mulQ64Floor(l, delta));
  const zEff = clampBigInt(divQ64Floor(dTilde, l), -MAX_Z_Q64, MAX_Z_Q64);
  const { phiQ64, cdfPosQ64 } = normalPdfCdfQ64(zEff);
  const term1 = mulQ64Floor(dTilde, cdfPosQ64);
  const term2 = mulQ64Floor(l, phiQ64);
  return term1 + term2 - yQ64;
}

/**
 * Compute exact sign-symmetric `OR-pm-AMM` oracle score `z_oracle(t)` in `[-6, +6]` `Q64.64`.
 * Bit-for-bit identical to `meridian_math::pm_amm::compute_or_oracle_score_z_q64`.
 */
export function computeOrOracleScoreZQ64(
  spotMicro: bigint,
  strikeMicro: bigint,
  comparisonOp: number,
  sigmaBps: number,
  tauRemSec: bigint
): bigint {
  if (spotMicro <= 0n || strikeMicro <= 0n || spotMicro === strikeMicro) {
    return 0n;
  }
  const sigmaClamped =
    sigmaBps === 0
      ? OR_DEFAULT_SIGMA_BPS
      : Math.max(OR_MIN_SIGMA_BPS, Math.min(OR_MAX_SIGMA_BPS, Math.floor(sigmaBps)));
  const sigmaQ64 = bpsToQ64(sigmaClamped);
  const tauEff = clampBigInt(tauRemSec, MIN_TAU_EFF_SECONDS, 315_360_000n);
  const tauYrQ64 = divQ64Floor(tauEff, OR_SECONDS_PER_YEAR);
  const sqrtTauQ64 = sqrtQ64Ceil(tauYrQ64);
  const denomQ64 = mulQ64Ceil(sigmaQ64, sqrtTauQ64);
  if (denomQ64 <= 0n) return 0n;
  const absLn = absLnRatioQ64(spotMicro, strikeMicro);
  const rawMag = divQ64Floor(absLn, denomQ64);
  const zMag = clampBigInt(rawMag, 0n, MAX_Z_Q64);
  const pos = comparisonOp === 0 ? spotMicro >= strikeMicro : spotMicro <= strikeMicro;
  return pos ? zMag : -zMag;
}

/**
 * Exogenous 60-second Pyth Lazer spot realized-volatility RiskMetrics EWMA (`lambda = 1/16`).
 * Bit-for-bit identical to `meridian_math::pm_amm::update_or_spot_rv_ewma_bps`.
 */
export function updateOrSpotRvEwmaBps(
  prevSigmaBps: number,
  prevSpotMicro: bigint,
  newSpotMicro: bigint,
  dtSec: bigint
): number {
  const prevS =
    prevSigmaBps === 0
      ? OR_DEFAULT_SIGMA_BPS
      : Math.max(OR_MIN_SIGMA_BPS, Math.min(OR_MAX_SIGMA_BPS, Math.floor(prevSigmaBps)));
  if (prevSpotMicro <= 0n || newSpotMicro <= 0n || dtSec < OR_RV_BUCKET_SEC) {
    return prevS;
  }
  const prevSigmaQ64 = bpsToQ64(prevS);
  const prevVarQ64 = mulQ64Floor(prevSigmaQ64, prevSigmaQ64);
  const rRaw = absLnRatioQ64(newSpotMicro, prevSpotMicro);
  const r = rRaw > ONE_Q64 ? ONE_Q64 : rRaw;
  const r2 = mulQ64Floor(r, r);
  const dtClamped = clampBigInt(dtSec, OR_RV_BUCKET_SEC, 86_400n);
  const annVarRaw = mulDivFloorQ64(r2, OR_SECONDS_PER_YEAR, dtClamped);
  const maxVar = (25n * ONE_Q64) >> 2n;
  const annVar = clampBigInt(annVarRaw, 0n, maxVar);
  const nextVar = (15n * prevVarQ64 + annVar) >> 4n;
  const nextSigmaQ64 = sqrtQ64Floor(nextVar);
  const bps = (nextSigmaQ64 * 10_000n) >> 64n;
  return Number(clampBigInt(bps, BigInt(OR_MIN_SIGMA_BPS), BigInt(OR_MAX_SIGMA_BPS)));
}

/**
 * Globally monotonic, cross-zero slice-weighted Asymmetric Inventory-Rebalancing Fee (`0..=500 bps`).
 * Bit-for-bit identical to `meridian_math::pm_amm::compute_asymmetric_fee_bps`.
 */
export function computeAsymmetricFeeBps(
  fBaseBps: number,
  rebalFeeBps: number,
  skewSlopeBps: number,
  tauRemSec: bigint,
  zInvBeforeQ64: bigint,
  zInvAfterQ64: bigint,
  isBuyYes: boolean
): number {
  const fBase = Math.max(10, Math.min(500, Math.floor(fBaseBps)));
  const fRed = Math.min(Math.min(Math.max(0, Math.floor(rebalFeeBps)), fBase), 50);
  const slope = BigInt(Math.min(Math.max(0, Math.floor(skewSlopeBps)), OR_MAX_SKEW_PENALTY_BPS));

  const tauEff = clampBigInt(tauRemSec, MIN_TAU_EFF_SECONDS, 315_360_000n);
  const slotRatioQ64 = (2n << 64n) / (5n * tauEff);
  const sqrtRatioQ64 = sqrtQ64Floor(slotRatioQ64);
  const fTime = Number(maxBigInt(mulQ64Ceil(150n << 64n, sqrtRatioQ64) >> 64n, 0n));

  const fSkew = (absZ: bigint): number => {
    const clampedZ = minBigInt(absZ, MAX_Z_Q64);
    return Number(
      clampBigInt(mulQ64Ceil(slope << 64n, clampedZ) >> 64n, 0n, BigInt(OR_MAX_SKEW_PENALTY_BPS))
    );
  };

  const z0 = zInvBeforeQ64;
  const z1 = zInvAfterQ64;
  const dz = saturatingSubI128(z1, z0);
  if (dz === 0n) {
    if ((isBuyYes && z0 < 0n) || (!isBuyYes && z0 > 0n)) {
      return fRed;
    }
    return Math.min(500, fBase + fTime + fSkew(absBigInt(z0)));
  }

  const dzAbs = absBigInt(dz);
  const movingToZero = (z0 < 0n && dz > 0n) || (z0 > 0n && dz < 0n);
  const dzRed = movingToZero ? minBigInt(dzAbs, absBigInt(z0)) : 0n;
  const dzInc = dzAbs - dzRed;
  if (dzInc === 0n) {
    return fRed;
  }

  const clampedDzInc = minBigInt(dzInc, 10n << 64n);
  const fJump = Number(clampBigInt(mulQ64Ceil(80n << 64n, clampedDzInc) >> 64n, 0n, 500n));
  const fInc = Math.min(500, fBase + fTime + fSkew(absBigInt(z1)) + fJump);

  if (dzRed === 0n) {
    return fInc;
  }

  const num = dzRed * BigInt(fRed) + dzInc * BigInt(fInc);
  const q = num / dzAbs;
  const rem = num % dzAbs !== 0n;
  const blended = rem ? q + 1n : q;
  return Number(minBigInt(blended, 500n));
}

export const computeAsymmetricPmAmmFeeBps = computeAsymmetricFeeBps;

/**
 * Exact level-curve `O(1)` lot capacity to step an `OR-pm-AMM` (or standard `pm-AMM`)
 * from `zCurrQ64` to `zTargetQ64`: `ceil(L * |z_target - z_curr|)`.
 */
export function segmentScoreStepLotsQ64(
  zCurrQ64: bigint,
  zTargetQ64: bigint,
  lQ64: bigint
): bigint {
  const l = lQ64 > 0n ? lQ64 : 0n;
  const dz = absBigInt(saturatingSubI128(zTargetQ64, zCurrQ64));
  return mulQ64Ceil(l, dz);
}

export function solveUnitReserveZQ64(targetUQ64: bigint, zUpperBound: bigint): bigint {
  const maxU = unitReserveUQ64(-MAX_Z_Q64);
  const minU = unitReserveUQ64(MAX_Z_Q64);
  if (targetUQ64 >= maxU) return -MAX_Z_Q64;
  if (targetUQ64 <= minU) return MAX_Z_Q64;

  let low = -MAX_Z_Q64;
  let high = clampBigInt(zUpperBound, -MAX_Z_Q64, MAX_Z_Q64);
  if (targetUQ64 >= INV_SQRT_2PI_Q64) {
    high = minBigInt(high, 0n);
    low = maxBigInt(-targetUQ64 - INV_SQRT_2PI_Q64, -MAX_Z_Q64);
  } else {
    low = maxBigInt(low, 0n);
  }
  if (low > high || unitReserveUQ64(low) <= targetUQ64) {
    low = targetUQ64 >= INV_SQRT_2PI_Q64 ? -MAX_Z_Q64 : 0n;
  }
  if (low > high || unitReserveUQ64(high) > targetUQ64) {
    high = targetUQ64 >= INV_SQRT_2PI_Q64 ? 0n : MAX_Z_Q64;
  }

  let z = low + ((high - low) >> 1n);
  let lastWasLow = false;
  for (let iter = 0; iter < 20 && high - low > 1n; iter += 1) {
    const { phiQ64, cdfNegQ64 } = normalPdfCdfQ64(z);
    const uVal = maxBigInt(phiQ64 - mulQ64Ceil(z, cdfNegQ64), 1n);
    const err = uVal - targetUQ64;
    if (err === 0n) {
      return z;
    }
    if (err > 0n) {
      low = z;
      if (high - low <= 1n) break;
      const zNewton = divQ64Ceil(phiQ64 - targetUQ64, maxBigInt(cdfNegQ64, 1n));
      let candidate = zNewton;
      if (lastWasLow && zNewton >= low) {
        const step = maxBigInt(zNewton - low, 2n);
        candidate = saturatingAddI128(zNewton, step);
      }
      z = candidate > low && candidate < high ? candidate : low + ((high - low) >> 1n);
      lastWasLow = true;
    } else {
      high = z;
      if (high - low <= 1n) break;
      const zNewton = divQ64Ceil(phiQ64 - targetUQ64, maxBigInt(cdfNegQ64, 1n));
      z = zNewton > low && zNewton < high ? zNewton : low + ((high - low) >> 1n);
      lastWasLow = false;
    }
  }
  return high;
}

export interface PmAmmSwapResult {
  x1Q64: bigint;
  y1Q64: bigint;
  outQ64: bigint;
}

export function swapYesForNoQ64(
  x0Q64: bigint,
  y0Q64: bigint,
  dxNetQ64: bigint,
  lQ64: bigint
): PmAmmSwapResult {
  if (dxNetQ64 <= 0n) {
    return { x1Q64: x0Q64, y1Q64: y0Q64, outQ64: 0n };
  }
  const l = maxBigInt(lQ64, 1n);
  const fTarget = minBigInt(invariantFQ64(x0Q64, y0Q64, l), 0n);
  const x1Q64 = saturatingAddI128(x0Q64, dxNetQ64);
  const targetU = divQ64Floor(x1Q64, l);
  const z0 = clampBigInt(divQ64Floor(y0Q64 - x0Q64, l), -MAX_Z_Q64, MAX_Z_Q64);

  const z1 = solveUnitReserveZQ64(targetU, z0);
  const { yQ64: y1Curve } = optimalReservesQ64(z1, l);
  const y1Linear = maxBigInt(x1Q64 + mulQ64Ceil(l, z1), 1n);
  let y1Q64 = maxBigInt(y1Curve, y1Linear);

  for (let step = 0n; step < 6n; step += 1n) {
    const fPost = invariantFQ64(x1Q64, y1Q64, l);
    if (fPost <= fTarget) break;
    const deficit = (fPost - fTarget) << (step * 2n);
    const zCurr = clampBigInt(divQ64Floor(y1Q64 - x1Q64, l), -MAX_Z_Q64, MAX_Z_Q64);
    const { cdfNegQ64 } = normalPdfCdfQ64(zCurr);
    const dyFix = maxBigInt(divQ64Ceil(deficit, maxBigInt(cdfNegQ64, 1n)), 1n) + 4n;
    y1Q64 = saturatingAddI128(y1Q64, dyFix);
  }
  const dyOut = maxBigInt(y0Q64 - y1Q64, 0n);
  return { x1Q64, y1Q64: y0Q64 - dyOut, outQ64: dyOut };
}

export function swapNoForYesQ64(
  x0Q64: bigint,
  y0Q64: bigint,
  dyNetQ64: bigint,
  lQ64: bigint
): PmAmmSwapResult {
  if (dyNetQ64 <= 0n) {
    return { x1Q64: x0Q64, y1Q64: y0Q64, outQ64: 0n };
  }
  const l = maxBigInt(lQ64, 1n);
  const fTarget = minBigInt(invariantFQ64(x0Q64, y0Q64, l), 0n);
  const swapped = swapYesForNoQ64(y0Q64, x0Q64, dyNetQ64, l);
  const y1Q64 = swapped.x1Q64;
  let x1Q64 = swapped.y1Q64;

  for (let step = 0n; step < 6n; step += 1n) {
    const fPost = invariantFQ64(x1Q64, y1Q64, l);
    if (fPost <= fTarget) break;
    const deficit = (fPost - fTarget) << (step * 2n);
    const zCurr = clampBigInt(divQ64Floor(y1Q64 - x1Q64, l), -MAX_Z_Q64, MAX_Z_Q64);
    const { cdfPosQ64 } = normalPdfCdfQ64(zCurr);
    const dxFix = maxBigInt(divQ64Ceil(deficit, maxBigInt(cdfPosQ64, 1n)), 1n) + 4n;
    x1Q64 = saturatingAddI128(x1Q64, dxFix);
  }
  const dxOut = maxBigInt(x0Q64 - x1Q64, 0n);
  return { x1Q64: x0Q64 - dxOut, y1Q64, outQ64: dxOut };
}

export function dynamicLEffQ64(
  l0Q64: bigint,
  tauRemSec: bigint,
  totalDurationSec: bigint
): bigint {
  const tauEff = maxBigInt(tauRemSec, MIN_TAU_EFF_SECONDS);
  const total = maxBigInt(totalDurationSec, MIN_TAU_EFF_SECONDS);
  if (tauEff >= total) return maxBigInt(l0Q64, 1n);
  const ratioQ64 = divQ64Floor(tauEff << 64n, total << 64n);
  const thetaQ64 = sqrtQ64Floor(ratioQ64);
  return maxBigInt(mulQ64Floor(l0Q64, thetaQ64), 1n);
}

export function computeDynamicFeeBps(
  fBaseBps: number,
  tauRemSec: bigint,
  deltaZAbsQ64: bigint
): number {
  const tauEff = maxBigInt(tauRemSec, MIN_TAU_EFF_SECONDS);
  const slotRatioQ64 = (2n << 64n) / (5n * tauEff);
  const sqrtRatioQ64 = sqrtQ64Floor(slotRatioQ64);
  const timeSurchargeBps = Number(maxBigInt(mulQ64Ceil(150n << 64n, sqrtRatioQ64) >> 64n, 0n));
  const jumpSurchargeBps = Number(
    minBigInt(mulQ64Ceil(80n << 64n, absBigInt(deltaZAbsQ64)) >> 64n, 500n)
  );
  const minFloor = Math.max(fBaseBps, 1);
  return Math.min(500, Math.max(minFloor, fBaseBps + timeSurchargeBps + jumpSurchargeBps));
}

export function computeDynamicFeeQ64(
  fBaseBps: number,
  tauRemSec: bigint,
  deltaZAbsQ64: bigint
): bigint {
  return bpsToQ64(computeDynamicFeeBps(fBaseBps, tauRemSec, deltaZAbsQ64));
}

export function computeToxicSurchargeSplit(surchargeMicroUsdc: bigint): {
  makerLpRebateMicro: bigint;
  protocolFeeMicro: bigint;
} {
  const rebate = (surchargeMicroUsdc * 80n) / 100n;
  return {
    makerLpRebateMicro: rebate,
    protocolFeeMicro: surchargeMicroUsdc - rebate,
  };
}

export interface EpochDecayAnchor {
  epochXQ64: bigint;
  epochYQ64: bigint;
  epochLQ64: bigint;
  epochTauSec: bigint;
  epochAccUsdcQ64: bigint;
  epochAccYesQ64: bigint;
  epochAccNoQ64: bigint;
  epochMergedUsdc: bigint;
  epochBledYes: bigint;
  epochBledNo: bigint;
}

export interface DecaySyncOutput {
  activeXQ64: bigint;
  activeYQ64: bigint;
  activeLQ64: bigint;
  currentTauSec: bigint;
  accUsdcPerShareQ64: bigint;
  accYesPerShareQ64: bigint;
  accNoPerShareQ64: bigint;
  totalMergedUsdc: bigint;
  totalBledYes: bigint;
  totalBledNo: bigint;
  newlyMergedPairs: bigint;
}

export function syncEpochDecay(
  anchor: EpochDecayAnchor,
  prevMergedUsdc: bigint,
  currentTauSec: bigint,
  newTauSec: bigint,
  totalLpShares: bigint
): DecaySyncOutput {
  const tauMin = MIN_TAU_EFF_SECONDS;
  const tauClamped = maxBigInt(newTauSec, tauMin);
  const epochTau = maxBigInt(anchor.epochTauSec, tauMin);
  if (tauClamped >= currentTauSec || tauClamped >= epochTau) {
    return {
      activeXQ64: anchor.epochXQ64,
      activeYQ64: anchor.epochYQ64,
      activeLQ64: anchor.epochLQ64,
      currentTauSec,
      accUsdcPerShareQ64: anchor.epochAccUsdcQ64,
      accYesPerShareQ64: anchor.epochAccYesQ64,
      accNoPerShareQ64: anchor.epochAccNoQ64,
      totalMergedUsdc: anchor.epochMergedUsdc,
      totalBledYes: anchor.epochBledYes,
      totalBledNo: anchor.epochBledNo,
      newlyMergedPairs: 0n,
    };
  }

  const ratioQ64 = divQ64Floor(tauClamped << 64n, epochTau << 64n);
  const thetaQ64 = sqrtQ64Floor(ratioQ64);

  const newX = mulQ64Floor(anchor.epochXQ64, thetaQ64);
  const newY = mulQ64Floor(anchor.epochYQ64, thetaQ64);
  const newL = maxBigInt(mulQ64Floor(anchor.epochLQ64, thetaQ64), 1n);

  const nowBledX = maxBigInt(anchor.epochXQ64 - newX, 0n) >> 64n;
  const nowBledY = maxBigInt(anchor.epochYQ64 - newY, 0n) >> 64n;

  const mergedPairs = minBigInt(nowBledX, nowBledY);
  const remYes = nowBledX - mergedPairs;
  const remNo = nowBledY - mergedPairs;

  const totalMergedUsdc = saturatingAddU64(anchor.epochMergedUsdc, mergedPairs);
  const totalBledYes = saturatingAddU64(anchor.epochBledYes, remYes);
  const totalBledNo = saturatingAddU64(anchor.epochBledNo, remNo);
  const newlyMergedPairs = saturatingSubU64(totalMergedUsdc, prevMergedUsdc);

  let accU = anchor.epochAccUsdcQ64;
  let accY = anchor.epochAccYesQ64;
  let accN = anchor.epochAccNoQ64;
  if (totalLpShares > 0n) {
    const sharesQ64 = totalLpShares << 64n;
    accU += divQ64Floor(mergedPairs << 64n, sharesQ64);
    accY += divQ64Floor(remYes << 64n, sharesQ64);
    accN += divQ64Floor(remNo << 64n, sharesQ64);
  }

  return {
    activeXQ64: newX,
    activeYQ64: newY,
    activeLQ64: newL,
    currentTauSec: tauClamped,
    accUsdcPerShareQ64: accU,
    accYesPerShareQ64: accY,
    accNoPerShareQ64: accN,
    totalMergedUsdc,
    totalBledYes,
    totalBledNo,
    newlyMergedPairs,
  };
}

// ============================================================================
// 3. MINT-AND-SWAP MARGINAL PRICING & HYBRID ROUTER TICK-STEPPING
// ============================================================================

export function ammEffectiveAskPriceQ64(zQ64: bigint, fDynQ64: bigint): bigint {
  const { cdfPosQ64, cdfNegQ64 } = normalPdfCdfQ64(zQ64);
  const f = clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n);
  const denom = ONE_Q64 - mulQ64Floor(f, cdfNegQ64);
  return minBigInt(divQ64Ceil(cdfPosQ64, maxBigInt(denom, 1n)), ONE_Q64 - 1n);
}

export function ammEffectiveBidPriceQ64(zQ64: bigint, fDynQ64: bigint): bigint {
  const { cdfPosQ64 } = normalPdfCdfQ64(zQ64);
  const f = clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n);
  const num = mulQ64Floor(ONE_Q64 - f, cdfPosQ64);
  const den = ONE_Q64 - mulQ64Ceil(f, cdfPosQ64);
  return maxBigInt(divQ64Floor(num, maxBigInt(den, 1n)), 1n);
}

export function ammTargetScoreForClobAskQ64(
  pTickQ64: bigint,
  fDynQ64: bigint,
  tauTakerQ64: bigint
): bigint {
  const f = clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n);
  const pClobEff = minBigInt(
    mulQ64Floor(pTickQ64, ONE_Q64 + maxBigInt(tauTakerQ64, 0n)),
    ONE_Q64 - 19n
  );
  const num = mulQ64Floor(ONE_Q64 - f, pClobEff);
  const den = ONE_Q64 - mulQ64Ceil(f, pClobEff);
  const targetCdf = divQ64Floor(num, maxBigInt(den, 1n));
  return normalPpfQ64(targetCdf);
}

export function ammTargetScoreForClobBidQ64(
  pTickQ64: bigint,
  fDynQ64: bigint,
  tauTakerQ64: bigint
): bigint {
  const f = clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n);
  const pClobEff = maxBigInt(
    mulQ64Ceil(pTickQ64, ONE_Q64 - maxBigInt(tauTakerQ64, 0n)),
    19n
  );
  const den = ONE_Q64 - mulQ64Floor(f, ONE_Q64 - pClobEff);
  const targetCdf = divQ64Ceil(pClobEff, maxBigInt(den, 1n));
  return normalPpfQ64(targetCdf);
}

export function segmentBuyYesCapacityQ64(
  xCurrQ64: bigint,
  yCurrQ64: bigint,
  zTargetQ64: bigint,
  lQ64: bigint,
  fDynQ64: bigint
): { xTargetQ64: bigint; yTargetQ64: bigint; yesOutQ64: bigint; usdcGrossQ64: bigint } {
  const zT = clampBigInt(zTargetQ64, -MAX_Z_Q64, MAX_Z_Q64);
  const { xQ64: xTarget, yQ64: yTarget } = optimalReservesQ64(zT, lQ64);
  if (yTarget <= yCurrQ64 || xTarget >= xCurrQ64) {
    return { xTargetQ64: xCurrQ64, yTargetQ64: yCurrQ64, yesOutQ64: 0n, usdcGrossQ64: 0n };
  }
  const dyNet = yTarget - yCurrQ64;
  const dxReleased = xCurrQ64 - xTarget;
  const oneMinusF = maxBigInt(ONE_Q64 - clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n), 1n);
  const usdcGross = divQ64Ceil(dyNet, oneMinusF);
  const yesOut = saturatingAddI128(usdcGross, dxReleased);
  return { xTargetQ64: xTarget, yTargetQ64: yTarget, yesOutQ64: yesOut, usdcGrossQ64: usdcGross };
}

export function segmentSellYesCapacityQ64(
  xCurrQ64: bigint,
  yCurrQ64: bigint,
  zTargetQ64: bigint,
  lQ64: bigint,
  fDynQ64: bigint
): { xTargetQ64: bigint; yTargetQ64: bigint; yesInGrossQ64: bigint; usdcProceedsQ64: bigint } {
  const zT = clampBigInt(zTargetQ64, -MAX_Z_Q64, MAX_Z_Q64);
  const { xQ64: xTarget, yQ64: yTarget } = optimalReservesQ64(zT, lQ64);
  if (xTarget <= xCurrQ64 || yTarget >= yCurrQ64) {
    return { xTargetQ64: xCurrQ64, yTargetQ64: yCurrQ64, yesInGrossQ64: 0n, usdcProceedsQ64: 0n };
  }
  const dxNet = xTarget - xCurrQ64;
  const dyReleased = yCurrQ64 - yTarget;
  const oneMinusF = maxBigInt(ONE_Q64 - clampBigInt(fDynQ64, 0n, ONE_Q64 - 1n), 1n);
  const dxSwappedGross = divQ64Ceil(dxNet, oneMinusF);
  const yesInGross = saturatingAddI128(dxSwappedGross, dyReleased);
  return {
    xTargetQ64: xTarget,
    yTargetQ64: yTarget,
    yesInGrossQ64: yesInGross,
    usdcProceedsQ64: dyReleased,
  };
}

export interface PmAmmQuotePreview {
  lotsRequested: bigint;
  lotsQuoted: bigint;
  usdcNotionalMicro: bigint;
  feeMicro: bigint;
  effectiveAvgPriceBps: number;
  spotImpliedProbBps: number;
  marginalAskBps: number;
  marginalBidBps: number;
  dynamicFeeBps: number;
  postScoreZQ64: bigint;
  postImpliedProbBps: number;
  invariantPreQ64: bigint;
  invariantPostQ64: bigint;
  /** Exact post-trade `YES` pool reserve in `Q64.64` (`[G3.8c-P1-2]`). */
  newXQ64: bigint;
  /** Exact post-trade `NO` pool reserve in `Q64.64` (`[G3.8c-P1-2]`). */
  newYQ64: bigint;
}

/**
 * Symmetric / Oracle-Recentered (`OR-pm-AMM`) quote preview for UI order tickets & MM bot quoting.
 * Mirrors Rust `hybrid_router.rs` (`solve_exact_mint_and_swap` / `solve_exact_swap_and_merge`)
 * bit-for-bit across all 4 sides (`Buy YES`, `Buy NO`, `Sell YES`, `Sell NO`).
 */
export function previewPmAmmQuote(params: {
  xQ64: bigint;
  yQ64: bigint;
  lEffQ64: bigint;
  fBaseBps: number;
  tauRemSec: bigint;
  side: "buy" | "sell";
  isNo: boolean;
  lots: bigint;
  /** Enable `OR-pm-AMM` level-curve continuity `f_target = f_pre` even at `delta == 0` (`[G3.8c-P0-5/P1-2]`). */
  orEnabled?: boolean;
  /** Optional `OR-pm-AMM` oracle score offset `delta` in `Q64.64` (default `0n`). */
  orZOffsetQ64?: bigint;
  /** Enable asymmetric LVR inventory-rebalancing fee schedule (default `false`). */
  orAsymFeeEnabled?: boolean;
  /** Skew-reducing asymmetric rebalancing fee in bps (default `OR_DEFAULT_REBAL_FEE_BPS = 2`). */
  orRebalFeeBps?: number;
  /** Skew-increasing asymmetric slope in bps per 1.0 `|z_inv|` (default `OR_DEFAULT_SKEW_SLOPE_BPS = 40`). */
  orSkewSlopeBps?: number;
}): PmAmmQuotePreview {
  const {
    xQ64,
    yQ64,
    lEffQ64,
    fBaseBps,
    tauRemSec,
    side,
    isNo,
    lots,
    orZOffsetQ64 = 0n,
    orAsymFeeEnabled = false,
    orRebalFeeBps = OR_DEFAULT_REBAL_FEE_BPS,
    orSkewSlopeBps = OR_DEFAULT_SKEW_SLOPE_BPS,
  } = params;
  const orEnabled = params.orEnabled ?? orZOffsetQ64 !== 0n;
  const lEff = maxBigInt(lEffQ64, ONE_Q64);
  const deltaQ64 = clampBigInt(orZOffsetQ64, -MAX_OR_DELTA_Q64, MAX_OR_DELTA_Q64);
  const diff0 = saturatingSubI128(yQ64, xQ64);
  const dTilde0 = saturatingAddI128(diff0, mulQ64Floor(lEff, deltaQ64));
  const zInv0 = clampBigInt(divQ64Floor(diff0, lEff), -MAX_Z_Q64, MAX_Z_Q64);
  const z0 =
    deltaQ64 !== 0n ? clampBigInt(divQ64Floor(dTilde0, lEff), -MAX_Z_Q64, MAX_Z_Q64) : zInv0;
  const isCanonicalBuyYes = (side === "buy" && !isNo) || (side === "sell" && isNo);
  const spotFeeBps = orAsymFeeEnabled
    ? computeAsymmetricFeeBps(
        Math.max(fBaseBps, 10),
        orRebalFeeBps,
        orSkewSlopeBps,
        tauRemSec,
        zInv0,
        zInv0,
        isCanonicalBuyYes
      )
    : computeDynamicFeeBps(Math.max(fBaseBps, 10), tauRemSec, 0n);
  const fBaseQ64 = bpsToQ64(spotFeeBps);
  const { cdfPosQ64: prob0Q64 } = normalPdfCdfQ64(z0);
  const spotImpliedProbBps = q64ToBpsFloor(prob0Q64);
  const marginalAskBps = q64ToBpsFloor(ammEffectiveAskPriceQ64(z0, fBaseQ64));
  const marginalBidBps = q64ToBpsFloor(ammEffectiveBidPriceQ64(z0, fBaseQ64));
  const invariantPreQ64 =
    deltaQ64 !== 0n
      ? shiftedInvariantFQ64(xQ64, yQ64, lEff, deltaQ64)
      : invariantFQ64(xQ64, yQ64, lEff);

  const emptyResult = (): PmAmmQuotePreview => ({
    lotsRequested: lots,
    lotsQuoted: 0n,
    usdcNotionalMicro: 0n,
    feeMicro: 0n,
    effectiveAvgPriceBps: isNo ? 10_000 - spotImpliedProbBps : spotImpliedProbBps,
    spotImpliedProbBps,
    marginalAskBps,
    marginalBidBps,
    dynamicFeeBps: spotFeeBps,
    postScoreZQ64: z0,
    postImpliedProbBps: spotImpliedProbBps,
    invariantPreQ64,
    invariantPostQ64: invariantPreQ64,
    newXQ64: xQ64,
    newYQ64: yQ64,
  });

  if (lots <= 0n) {
    return emptyResult();
  }

  // Exact closed-form Form-B integer solver matching Rust `hybrid_router.rs:2292-2590` bit-for-bit
  // across ALL 4 sides (`Buy YES`, `Buy NO`, `Sell YES`, `Sell NO`) and both `OR-pm-AMM` & standard `pm-AMM`!
  const fTarget = orEnabled ? invariantPreQ64 : minBigInt(invariantPreQ64, 0n);
  const lotsQ64 = lots << 64n;

  if (side === "buy") {
    // Mint-and-Swap (`Buy YES`: isBuyYes=true; `Buy NO`: isBuyYes=false)
    const isBuyYes = !isNo;
    const diff1 = isBuyYes ? saturatingAddI128(diff0, lotsQ64) : saturatingSubI128(diff0, lotsQ64);
    const dTilde1 = isBuyYes
      ? saturatingAddI128(dTilde0, lotsQ64)
      : saturatingSubI128(dTilde0, lotsQ64);
    const z1 = clampBigInt(divQ64Floor(dTilde1, lEff), -MAX_Z_Q64, MAX_Z_Q64);
    const zInv1 = clampBigInt(divQ64Floor(diff1, lEff), -MAX_Z_Q64, MAX_Z_Q64);
    const { phiQ64: phi1, cdfPosQ64: cdf1 } = normalPdfCdfQ64(z1);
    const curveY1 = saturatingSubI128(
      saturatingAddI128(mulQ64Floor(dTilde1, cdf1), mulQ64Floor(lEff, phi1)),
      fTarget
    );
    const reqMQ64 = isBuyYes
      ? saturatingSubI128(curveY1, yQ64)
      : saturatingAddI128(saturatingSubI128(curveY1, yQ64), lotsQ64);
    const mInv = reqMQ64 <= ONE_Q64 ? 1n : maxBigInt((reqMQ64 + ONE_Q64 - 1n) >> 64n, 1n);
    const maxPoolOut = isBuyYes
      ? maxBigInt(xQ64 - ONE_Q64, 0n) >> 64n
      : maxBigInt(yQ64 - ONE_Q64, 0n) >> 64n;
    const m = maxBigInt(mInv, maxBigInt(saturatingSubU64(lots, maxPoolOut), 1n));
    if (m > lots) {
      return emptyResult();
    }
    const outFromPool = lots - m;
    const x1Q64 = isBuyYes
      ? saturatingSubI128(xQ64, outFromPool << 64n)
      : saturatingAddI128(xQ64, m << 64n);
    const y1Q64 = isBuyYes
      ? saturatingAddI128(yQ64, m << 64n)
      : saturatingSubI128(yQ64, outFromPool << 64n);
    if (x1Q64 < ONE_Q64 || y1Q64 < ONE_Q64) {
      return emptyResult();
    }

    const fDynBps = orAsymFeeEnabled
      ? computeAsymmetricFeeBps(
          Math.max(fBaseBps, 10),
          orRebalFeeBps,
          orSkewSlopeBps,
          tauRemSec,
          zInv0,
          zInv1,
          isBuyYes
        )
      : computeDynamicFeeBps(Math.max(fBaseBps, 10), tauRemSec, absBigInt(z1 - z0));
    const grossMicro = m * 1_000_000n;
    const feeMicro = (grossMicro * BigInt(fDynBps)) / 10_000n;
    const totalCostMicro = grossMicro + feeMicro;
    const effPriceBps = Number(minBigInt((totalCostMicro * 10_000n) / (lots * 1_000_000n), 9_999n));
    return {
      lotsRequested: lots,
      lotsQuoted: lots,
      usdcNotionalMicro: totalCostMicro,
      feeMicro,
      effectiveAvgPriceBps: effPriceBps,
      spotImpliedProbBps,
      marginalAskBps,
      marginalBidBps,
      dynamicFeeBps: fDynBps,
      postScoreZQ64: z1,
      postImpliedProbBps: q64ToBpsFloor(normalCdfQ64(z1)),
      invariantPreQ64,
      invariantPostQ64:
        deltaQ64 !== 0n
          ? shiftedInvariantFQ64(x1Q64, y1Q64, lEff, deltaQ64)
          : invariantFQ64(x1Q64, y1Q64, lEff),
      newXQ64: x1Q64,
      newYQ64: y1Q64,
    };
  }

  // Swap-and-Merge (`Sell YES`: isSellYes=true; `Sell NO`: isSellYes=false)
  if (lots < 2n) {
    return emptyResult();
  }
  const isSellYes = !isNo;
  const maxPoolOut = isSellYes
    ? maxBigInt(yQ64 - ONE_Q64, 0n) >> 64n
    : maxBigInt(xQ64 - ONE_Q64, 0n) >> 64n;
  if (maxPoolOut <= 0n) {
    return emptyResult();
  }
  const diff1 = isSellYes ? saturatingSubI128(diff0, lotsQ64) : saturatingAddI128(diff0, lotsQ64);
  const dTilde1 = isSellYes
    ? saturatingSubI128(dTilde0, lotsQ64)
    : saturatingAddI128(dTilde0, lotsQ64);
  const z1 = clampBigInt(divQ64Floor(dTilde1, lEff), -MAX_Z_Q64, MAX_Z_Q64);
  const zInv1 = clampBigInt(divQ64Floor(diff1, lEff), -MAX_Z_Q64, MAX_Z_Q64);
  const { phiQ64: phi1, cdfPosQ64: cdf1 } = normalPdfCdfQ64(z1);
  const curveSum = saturatingSubI128(
    saturatingAddI128(mulQ64Floor(dTilde1, cdf1), mulQ64Floor(lEff, phi1)),
    fTarget
  );
  const availOutQ64 = isSellYes
    ? saturatingSubI128(yQ64, curveSum)
    : saturatingSubI128(saturatingAddI128(yQ64, lotsQ64), curveSum);
  if (availOutQ64 < ONE_Q64) {
    return emptyResult();
  }
  const outLots = minBigInt(availOutQ64 >> 64n, minBigInt(maxPoolOut, lots - 1n));
  if (outLots <= 0n) {
    return emptyResult();
  }
  const s = lots - outLots;
  const x1Q64 = isSellYes
    ? saturatingAddI128(xQ64, s << 64n)
    : saturatingSubI128(xQ64, outLots << 64n);
  const y1Q64 = isSellYes
    ? saturatingSubI128(yQ64, outLots << 64n)
    : saturatingAddI128(yQ64, s << 64n);
  if (x1Q64 < ONE_Q64 || y1Q64 < ONE_Q64) {
    return emptyResult();
  }

  const fDynBps = orAsymFeeEnabled
    ? computeAsymmetricFeeBps(
        Math.max(fBaseBps, 10),
        orRebalFeeBps,
        orSkewSlopeBps,
        tauRemSec,
        zInv0,
        zInv1,
        !isSellYes
      )
    : computeDynamicFeeBps(Math.max(fBaseBps, 10), tauRemSec, absBigInt(z1 - z0));
  const grossProceeds = outLots * 1_000_000n;
  const feeMicro = (grossProceeds * BigInt(fDynBps)) / 10_000n;
  const netProceeds = saturatingSubU64(grossProceeds, feeMicro);
  const effPriceBps = Number(minBigInt((netProceeds * 10_000n) / (lots * 1_000_000n), 9_999n));

  return {
    lotsRequested: lots,
    lotsQuoted: lots,
    usdcNotionalMicro: netProceeds,
    feeMicro,
    effectiveAvgPriceBps: effPriceBps,
    spotImpliedProbBps,
    marginalAskBps,
    marginalBidBps,
    dynamicFeeBps: fDynBps,
    postScoreZQ64: z1,
    postImpliedProbBps: q64ToBpsFloor(normalCdfQ64(z1)),
    invariantPreQ64,
    invariantPostQ64:
      deltaQ64 !== 0n
        ? shiftedInvariantFQ64(x1Q64, y1Q64, lEff, deltaQ64)
        : invariantFQ64(x1Q64, y1Q64, lEff),
    newXQ64: x1Q64,
    newYQ64: y1Q64,
  };
}

export interface ProbabilityConePoint {
  tsS: number;
  medianBps: number;
  upper1SigmaBps: number;
  lower1SigmaBps: number;
  upper2SigmaBps: number;
  lower2SigmaBps: number;
  projectedLEffRatioBps: number;
}

/**
 * Pure `Q64.64` Gaussian Score Martingale probability cone generator (`ARCHITECTURE.md` Sec 4.3).
 */
export function computeProbabilityCone(params: {
  zTQ64: bigint;
  nowTsS: bigint;
  expiryTsS: bigint;
  steps?: number;
}): ProbabilityConePoint[] {
  const steps = Math.max(2, Math.min(64, params.steps ?? 24));
  const tauNow = maxBigInt(params.expiryTsS - params.nowTsS, MIN_TAU_EFF_SECONDS);
  const sqrtTauNowQ64 = sqrtQ64Floor(tauNow << 64n);
  const numBaseQ64 = mulQ64Nearest(params.zTQ64, sqrtTauNowQ64);

  const out: ProbabilityConePoint[] = [];
  for (let i = 1; i <= steps; i += 1) {
    const dtS = (tauNow * BigInt(i)) / BigInt(steps);
    const tauRem = maxBigInt(tauNow - dtS, MIN_TAU_EFF_SECONDS);
    const sqrtDtQ64 = sqrtQ64Floor(dtS << 64n);
    const sqrtRemQ64 = sqrtQ64Floor(tauRem << 64n);

    const zMed = divQ64Floor(numBaseQ64, maxBigInt(sqrtRemQ64, 1n));
    const zU1 = divQ64Floor(numBaseQ64 + sqrtDtQ64, maxBigInt(sqrtRemQ64, 1n));
    const zL1 = divQ64Floor(numBaseQ64 - sqrtDtQ64, maxBigInt(sqrtRemQ64, 1n));
    const zU2 = divQ64Floor(numBaseQ64 + (sqrtDtQ64 << 1n), maxBigInt(sqrtRemQ64, 1n));
    const zL2 = divQ64Floor(numBaseQ64 - (sqrtDtQ64 << 1n), maxBigInt(sqrtRemQ64, 1n));

    const lRatioQ64 = sqrtQ64Floor(divQ64Floor(tauRem << 64n, tauNow << 64n));

    out.push({
      tsS: Number(params.nowTsS + dtS),
      medianBps: q64ToBpsFloor(normalCdfQ64(zMed)),
      upper1SigmaBps: q64ToBpsFloor(normalCdfQ64(zU1)),
      lower1SigmaBps: q64ToBpsFloor(normalCdfQ64(zL1)),
      upper2SigmaBps: q64ToBpsFloor(normalCdfQ64(zU2)),
      lower2SigmaBps: q64ToBpsFloor(normalCdfQ64(zL2)),
      projectedLEffRatioBps: q64ToBpsFloor(lRatioQ64),
    });
  }
  return out;
}

// ============================================================================
// 4. TRANCHED COLLAR `$1.00` DECOMPOSITION (`collar.ts` mirror)
// ============================================================================

export interface TranchedCollarQuote {
  lots: bigint;
  cTraderMicro: bigint;
  cTailMicro: bigint;
  cShortMicro: bigint;
  totalBackedMicro: bigint;
  floorBps: number;
  liqTriggerBps: number;
  leverageBps: number;
  badDebtOnZeroJumpMicro: bigint;
}

export const MAX_COLLAR_LOTS = 1_000_000_000n;
const I64_MAX_BIG = 9_223_372_036_854_775_807n;

export function decomposeTranchedCollarMicro(
  notionalLots: bigint,
  entryPriceBps: number,
  floorBps: number,
  liqBufferBps = 200
): TranchedCollarQuote | null {
  if (
    notionalLots <= 0n ||
    notionalLots > MAX_COLLAR_LOTS ||
    entryPriceBps <= 0 ||
    entryPriceBps >= 10_000 ||
    floorBps <= 0 ||
    floorBps >= entryPriceBps
  ) {
    return null;
  }
  const liqTriggerBps = floorBps + liqBufferBps;
  if (liqTriggerBps >= entryPriceBps) {
    return null;
  }

  const cTraderPerLot = BigInt(entryPriceBps - floorBps) * 100n;
  const cTailPerLot = BigInt(floorBps) * 100n;
  const cShortPerLot = BigInt(10_000 - entryPriceBps) * 100n;
  if (cTraderPerLot + cTailPerLot + cShortPerLot !== 1_000_000n) {
    return null;
  }

  const cTraderMicro = notionalLots * cTraderPerLot;
  const cTailMicro = notionalLots * cTailPerLot;
  const cShortMicro = notionalLots * cShortPerLot;
  const totalBackedMicro = cTraderMicro + cTailMicro + cShortMicro;
  if (totalBackedMicro > I64_MAX_BIG) {
    return null;
  }
  const leverageBps = Math.floor((entryPriceBps * 10_000) / Math.max(1, entryPriceBps - floorBps));

  return {
    lots: notionalLots,
    cTraderMicro,
    cTailMicro,
    cShortMicro,
    totalBackedMicro,
    floorBps,
    liqTriggerBps,
    leverageBps,
    badDebtOnZeroJumpMicro: 0n,
  };
}

export function accrueTailFundingDriftBps(
  lots: bigint,
  initialFloorBps: number,
  traderCollMicro: bigint,
  tailDebtMicro: bigint,
  cumTailNowQ64: bigint,
  cumTailLastQ64: bigint,
  liqBufferBps = 200
): {
  newTraderMicro: bigint;
  newTailMicro: bigint;
  newFloorBps: number;
  newLiqBps: number;
} {
  if (lots <= 0n || cumTailNowQ64 <= cumTailLastQ64) {
    return {
      newTraderMicro: traderCollMicro,
      newTailMicro: tailDebtMicro,
      newFloorBps: initialFloorBps,
      newLiqBps: Math.min(9_999, initialFloorBps + liqBufferBps),
    };
  }
  const deltaIdxQ64 = cumTailNowQ64 - cumTailLastQ64;
  // `[P2-1]`: Exact floor rounding (`mulQ64Floor`) over static `tailDebtMicro` for 100% crank-frequency path independence
  const accruedRaw = mulQ64Floor(tailDebtMicro << 64n, deltaIdxQ64) >> 64n;
  const accruedMicro =
    accruedRaw <= 0n ? 0n : minBigInt(accruedRaw, traderCollMicro);

  const newTraderMicro = traderCollMicro - accruedMicro;
  const newTailMicro = tailDebtMicro + accruedMicro;
  const denom = maxBigInt(lots * 100n, 1n);
  // `[P1-1]` / `[P2-1]`: Exact floor division from `newTailMicro` so lazy cranks do not compound `+1 bps` per crank
  const floorDiv = maxBigInt(newTailMicro / denom, BigInt(initialFloorBps));
  const newFloorBps = Number(minBigInt(floorDiv, 9_999n));
  const newLiqBps = Math.min(9_999, newFloorBps + liqBufferBps);

  return { newTraderMicro, newTailMicro, newFloorBps, newLiqBps };
}

export function computeLiveCollarDrift(params: {
  yesLots: bigint;
  collarFloorBps: number;
  collarLiqBufferBps: number;
  trancheTraderCollateralMicro: bigint;
  trancheTailDebtMicro: bigint;
  lastCumTailFundingQ64: bigint;
  marketCumTailFundingQ64: bigint;
}): {
  remainingTraderCollMicro: bigint;
  driftedFloorBps: number;
  driftedLiqBps: number;
} {
  const lots = maxBigInt(params.yesLots, 0n);
  if (lots === 0n) {
    return {
      remainingTraderCollMicro: params.trancheTraderCollateralMicro,
      driftedFloorBps: params.collarFloorBps,
      driftedLiqBps: Math.min(9_999, params.collarFloorBps + params.collarLiqBufferBps),
    };
  }
  const denom = maxBigInt(lots * 100n, 1n);
  const totalEntryMicro =
    params.trancheTraderCollateralMicro + lots * BigInt(params.collarFloorBps) * 100n;
  const initFloorBps = Number(minBigInt(params.trancheTailDebtMicro / denom, 9_999n));
  const initTraderCollMicro = saturatingSubU64(totalEntryMicro, params.trancheTailDebtMicro);

  if (params.marketCumTailFundingQ64 <= params.lastCumTailFundingQ64) {
    return {
      remainingTraderCollMicro: params.trancheTraderCollateralMicro,
      driftedFloorBps: params.collarFloorBps,
      driftedLiqBps: Math.min(9_999, params.collarFloorBps + params.collarLiqBufferBps),
    };
  }

  const drifted = accrueTailFundingDriftBps(
    lots,
    initFloorBps,
    initTraderCollMicro,
    params.trancheTailDebtMicro,
    params.marketCumTailFundingQ64,
    params.lastCumTailFundingQ64,
    params.collarLiqBufferBps
  );
  // `[R3-P2-3]`: Match on-chain monotonic floor clamp (`max(drifted, stored collar_floor_bps)`).
  const effFloorBps = Math.max(drifted.newFloorBps, params.collarFloorBps);
  const remTrader = saturatingSubU64(totalEntryMicro, lots * BigInt(effFloorBps) * 100n);
  const effLiqBps = Math.min(9_999, effFloorBps + params.collarLiqBufferBps);
  return {
    remainingTraderCollMicro: remTrader,
    driftedFloorBps: effFloorBps,
    driftedLiqBps: effLiqBps,
  };
}

/**
 * Dust-safe Perp funding computation (`[P0-4]`):
 * Rounds payers (`rawOwed > 0`) UP (`ceil`) and receivers (`rawOwed < 0`) DOWN (`floor` in magnitude)
 * so fragmented positions can never extract unbacked USDC from `InsuranceVault`.
 */
export function computePerpFundingOwedMicro(baseLots: bigint, deltaCumQ64: bigint): bigint {
  if (baseLots === 0n || deltaCumQ64 === 0n) {
    return 0n;
  }
  const prod = baseLots * deltaCumQ64;
  if (prod > 0n) {
    const q = prod >> 64n;
    const rem = prod & ((1n << 64n) - 1n);
    return minBigInt(rem !== 0n ? q + 1n : q, I64_MAX_BIG);
  }
  const absProd = -prod;
  const q = absProd >> 64n;
  return -minBigInt(q, I64_MAX_BIG);
}

export function computeTailHazardRateQ64(
  baseHazardPerSecQ64: bigint,
  phiZQ64: bigint,
  tauRemSec: bigint,
  distToFloorBps: number,
  utilizationBps: number,
  maxUtilizationBps: number
): bigint {
  const tauEff = maxBigInt(tauRemSec, MIN_TAU_EFF_SECONDS);
  const phiSq = mulQ64Floor(phiZQ64, phiZQ64);
  const sigmaPSq = divQ64Ceil(phiSq, tauEff << 64n);

  const distQ64 = (BigInt(Math.max(distToFloorBps, 50)) << 64n) / 10_000n;
  const diffHazard = divQ64Ceil(sigmaPSq >> 1n, maxBigInt(distQ64, 1n));
  const rawRate = saturatingAddI128(maxBigInt(baseHazardPerSecQ64, 0n), diffHazard);

  const uCap = BigInt(Math.max(maxUtilizationBps, 1));
  const uCur = minBigInt(BigInt(Math.max(0, utilizationBps)), uCap);
  const uRatioQ64 = divQ64Floor(uCur << 64n, uCap << 64n);
  const uSqQ64 = minBigInt(mulQ64Floor(uRatioQ64, uRatioQ64), (ONE_Q64 * 95n) / 100n);
  const denom = maxBigInt(ONE_Q64 - uSqQ64, ONE_Q64 / 20n);
  return divQ64Ceil(rawRate, denom);
}

export function checkVaultAllocationCaps(params: {
  vaultEquityMicro: bigint;
  currentLockedMicro: bigint;
  currentMarketMicro: bigint;
  currentGroupMicro: bigint;
  additionalMicro: bigint;
  maxMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilBps: number;
}): boolean {
  if (params.vaultEquityMicro <= 0n) return false;
  const eq = params.vaultEquityMicro;
  const maxLocked = (eq * BigInt(params.maxUtilBps)) / 10_000n;
  const maxMarket = (eq * BigInt(params.maxMarketCapBps)) / 10_000n;
  const maxGroup = (eq * BigInt(params.maxGroupCapBps)) / 10_000n;
  return (
    params.currentLockedMicro + params.additionalMicro <= maxLocked &&
    params.currentMarketMicro + params.additionalMicro <= maxMarket &&
    params.currentGroupMicro + params.additionalMicro <= maxGroup
  );
}

// ============================================================================
// 5. ASYMMETRIC EMA DEPTH & CONVEX MARGIN MULTIPLIERS (`depth_ema.ts` mirror)
// ============================================================================

export const DEPTH_EMA_RISE_WINDOW_SEC = 1_800n;

export function updateAsymmetricEmaDepth(
  dEffPrevMicro: bigint,
  dRawNowMicro: bigint,
  dtSec: bigint
): bigint {
  if (dRawNowMicro <= dEffPrevMicro || dEffPrevMicro === 0n) {
    return dRawNowMicro;
  }
  if (dtSec <= 0n) return dEffPrevMicro;
  const dtClamped = minBigInt(dtSec, DEPTH_EMA_RISE_WINDOW_SEC);
  const wPrev = DEPTH_EMA_RISE_WINDOW_SEC - dtClamped;
  return (dEffPrevMicro * wPrev + dRawNowMicro * dtClamped) / DEPTH_EMA_RISE_WINDOW_SEC;
}

export function maxOiCeilingMicro(dEffMicro: bigint): bigint {
  return (dEffMicro * 25n) / 10n;
}

export function checkOiCeiling(newOiMicro: bigint, dEffMicro: bigint): boolean {
  return newOiMicro <= maxOiCeilingMicro(dEffMicro);
}

export function computeConvexMarginMultipliersBps(
  posNotionalMicro: bigint,
  oiNotionalMicro: bigint,
  dEffMicro: bigint
): { psiInitBps: number; psiMaintBps: number } {
  const d = dEffMicro === 0n ? 1n : dEffMicro;
  const rawRPos = (posNotionalMicro * 10_000n) / d;
  const rPosBps = minBigInt(rawRPos, 100_000n);
  const sqrtRPos = isqrtBigInt(rPosBps * 10_000n);
  const posTermBps = 10_000n + (rPosBps * sqrtRPos) / 10_000n;

  const oiMax = maxBigInt((d * 25n) / 10n, 1n);
  const rOiBps = minBigInt((oiNotionalMicro * 10_000n) / oiMax, 10_000n);
  const rOiSqBps = (rOiBps * rOiBps) / 10_000n;

  const oiInitBps = 10_000n + 3n * rOiSqBps;
  const oiMaintBps = 10_000n + rOiSqBps / 2n;

  const rawInit = (posTermBps * oiInitBps) / 10_000n;
  const rawMaint = (posTermBps * oiMaintBps) / 10_000n;

  return {
    psiInitBps: Number(clampBigInt(rawInit, 10_000n, 65_535n)),
    psiMaintBps: Number(clampBigInt(rawMaint, 10_000n, 65_535n)),
  };
}

// ============================================================================
// 6. 9-NODE `{K-, K+}` SPAN PORTFOLIO HEALTH & LIQUIDATION (`span.ts` mirror)
// ============================================================================

export const PIN_RISK_CUTOFF_SEC = 300n;
export const MIN_IV_TAU_S = 3_600n;
export const SECONDS_PER_YEAR = 31_536_000n;
export const JITOSOL_UNBOND_HAIRCUT_BPS = 50n;

/**
 * Endogenous `pm-AMM` Implied Volatility Extractor (`Kill-Shot #2`, `0` external vol oracle, `0` floats).
 * Bit-for-bit identical to `meridian_math::span::compute_pm_amm_implied_vol_bps`.
 */
export function computePmAmmImpliedVolBps(
  spotMicro: bigint,
  strikeMicro: bigint,
  scoreZQ64: bigint,
  tauRemSec: bigint
): number {
  if (
    spotMicro <= 0n ||
    strikeMicro <= 0n ||
    spotMicro === strikeMicro ||
    tauRemSec < MIN_IV_TAU_S
  ) {
    return 0;
  }
  // Black-Scholes sign consistency (`sign(z_K) == sign(ln(S/K))`) + `|z_K| >= 0.25` guard
  if (
    (spotMicro > strikeMicro && scoreZQ64 < ONE_Q64 / 4n) ||
    (spotMicro < strikeMicro && scoreZQ64 > -(ONE_Q64 / 4n))
  ) {
    return 0;
  }
  const zAbs = absBigInt(scoreZQ64);
  const absLn = absLnRatioQ64(spotMicro, strikeMicro);
  if (absLn < ONE_Q64 / 200n) return 0;
  const tauYrQ64 = divQ64Floor(tauRemSec, SECONDS_PER_YEAR);
  const sqrtTauQ64 = sqrtQ64Floor(tauYrQ64);
  if (sqrtTauQ64 <= 0n) return 0;
  const denomQ64 = mulQ64Floor(zAbs, sqrtTauQ64);
  if (denomQ64 <= 0n) return 0;
  const sigmaQ64 = divQ64Floor(absLn, denomQ64);
  const maxSigmaQ64 = 5n << 64n;
  const clamped = sigmaQ64 > maxSigmaQ64 ? maxSigmaQ64 : sigmaQ64 < 0n ? 0n : sigmaQ64;
  const bps = (clamped * 10_000n) >> 64n;
  return bps > 50_000n ? 50_000 : Number(bps);
}

/**
 * Conservatively auto-scale a Risk Group's Perp `SPAN` stress radius using endogenous `pm-AMM`
 * implied volatility (`effective >= base` ALWAYS, hardened by `[G3-P0-3]`).
 * Bit-for-bit identical to `meridian_math::span::effective_stress_radius_bps`.
 */
export function effectiveStressRadiusBps(
  baseRadiusBps: number,
  impliedVolBps: number,
  isMaintenance: boolean
): number {
  const base = Math.max(100, Math.floor(baseRadiusBps));
  if (impliedVolBps <= 10_000) return base;
  const excess = impliedVolBps - 10_000;
  const horizonBps = isMaintenance ? 25 : 250;
  const addon = Math.floor((excess * horizonBps) / 10_000);
  const scaled = base + addon;
  const maxCap = isMaintenance
    ? Math.min(base + Math.floor(base / 4), 4_000)
    : Math.min(base * 2, 5_000);
  return Math.max(base, Math.min(scaled, maxCap));
}

export interface RangeStripQuote {
  lots: bigint;
  lowStrikeMicro: bigint;
  highStrikeMicro: bigint;
  yesLowBps: number;
  noHighBps: number;
  grossCostMicro: bigint;
  netRangeCostMicro: bigint;
  impliedRangeProbBps: number;
  maxPayoutMicro: bigint;
  frechetMarginSavingBps: number;
}

/**
 * Compute atomic Multi-Strike Range / Volatility Strip (`YES_{K1} + NO_{K2} - $1`) pricing and
 * Fréchet-Simplex SPAN capital efficiency (`Kill-Shot #4`).
 */
export function computeRangeStripQuote(params: {
  lots: bigint;
  lowStrikeMicro: bigint;
  highStrikeMicro: bigint;
  yesLowProbBps: number;
  yesHighProbBps: number;
  expiryTsS: bigint;
  pythLazerFeedId?: number;
}): RangeStripQuote {
  const feedId = params.pythLazerFeedId ?? 6;
  const lots = maxBigInt(params.lots, 0n);
  const yesLowBps = Math.max(1, Math.min(9_999, Math.round(params.yesLowProbBps)));
  const yesHighBps = Math.max(1, Math.min(9_999, Math.round(params.yesHighProbBps)));
  const noHighBps = 10_000 - yesHighBps;
  const grossCostMicro = lots * BigInt(yesLowBps + noHighBps) * 100n;
  const guaranteedFloorMicro = lots * 1_000_000n;
  const netRangeCostMicro = maxBigInt(grossCostMicro - guaranteedFloorMicro, 0n);
  const impliedRangeProbBps = Math.max(0, Math.min(10_000, yesLowBps - yesHighBps));
  const standaloneMargin =
    outcomeTwoCornerLossMicro({
      yesLots: lots,
      noLots: 0n,
      strikePriceMicro: params.lowStrikeMicro,
      markProbBps: yesLowBps,
      collarFloorBps: 0,
      phiZBps: 2_000,
      expiryTsS: params.expiryTsS,
      comparisonOp: 0,
      isTranchedCollar: false,
      remainingTraderCollMicro: 0n,
      pythLazerFeedId: feedId,
    }) +
    outcomeTwoCornerLossMicro({
      yesLots: 0n,
      noLots: lots,
      strikePriceMicro: params.highStrikeMicro,
      markProbBps: yesHighBps,
      collarFloorBps: 0,
      phiZBps: 2_000,
      expiryTsS: params.expiryTsS,
      comparisonOp: 0,
      isTranchedCollar: false,
      remainingTraderCollMicro: 0n,
      pythLazerFeedId: feedId,
    });
  const frechetMargin = frechetSimplexCohortLossMicro([
    {
      yesLots: lots,
      noLots: 0n,
      strikePriceMicro: params.lowStrikeMicro,
      markProbBps: yesLowBps,
      collarFloorBps: 0,
      phiZBps: 2_000,
      expiryTsS: params.expiryTsS,
      comparisonOp: 0,
      isTranchedCollar: false,
      remainingTraderCollMicro: 0n,
      pythLazerFeedId: feedId,
    },
    {
      yesLots: 0n,
      noLots: lots,
      strikePriceMicro: params.highStrikeMicro,
      markProbBps: yesHighBps,
      collarFloorBps: 0,
      phiZBps: 2_000,
      expiryTsS: params.expiryTsS,
      comparisonOp: 0,
      isTranchedCollar: false,
      remainingTraderCollMicro: 0n,
      pythLazerFeedId: feedId,
    },
  ]);
  const frechetMarginSavingBps =
    standaloneMargin > 0n
      ? Number(((standaloneMargin - frechetMargin) * 10_000n) / standaloneMargin)
      : 0;
  return {
    lots,
    lowStrikeMicro: params.lowStrikeMicro,
    highStrikeMicro: params.highStrikeMicro,
    yesLowBps,
    noHighBps,
    grossCostMicro,
    netRangeCostMicro,
    impliedRangeProbBps,
    maxPayoutMicro: guaranteedFloorMicro,
    frechetMarginSavingBps,
  };
}

/**
 * Exact Fréchet-Simplex multi-strike outcome netting across non-collar parametric outcomes
 * sharing the exact same non-zero `(pythLazerFeedId, expiryTsS)` (`Kill-Shot #4`, `[G3-P0-5]`).
 * Bit-for-bit identical to `meridian_math::span::frechet_simplex_cohort_loss_micro`.
 */
export function frechetSimplexCohortLossMicro(outcomes: readonly SpanOutcomeLeg[]): bigint {
  if (outcomes.length === 0) return 0n;
  const maxTracked = Math.min(outcomes.length, 8);
  const visited = new Array<boolean>(maxTracked).fill(false);
  let totalLoss = 0n;

  for (let i = 0; i < maxTracked; i += 1) {
    if (visited[i]) continue;
    const o0 = outcomes[i]!;
    const feed0 = o0.pythLazerFeedId ?? 0;
    const eligible0 =
      !o0.isTranchedCollar &&
      o0.strikePriceMicro > 1n &&
      o0.expiryTsS > 0n &&
      feed0 !== 0 &&
      o0.yesLots >= 0n &&
      o0.noLots >= 0n;
    if (!eligible0) {
      visited[i] = true;
      totalLoss = minBigInt(totalLoss + outcomeTwoCornerLossMicro(o0), I64_MAX_BIG);
      continue;
    }

    const cohort: SpanOutcomeLeg[] = [];
    for (let j = i; j < maxTracked; j += 1) {
      if (visited[j]) continue;
      const oj = outcomes[j]!;
      const feedJ = oj.pythLazerFeedId ?? 0;
      if (
        !oj.isTranchedCollar &&
        oj.strikePriceMicro > 1n &&
        oj.expiryTsS === o0.expiryTsS &&
        feedJ === feed0 &&
        oj.yesLots >= 0n &&
        oj.noLots >= 0n
      ) {
        visited[j] = true;
        cohort.push(oj);
      }
    }

    if (cohort.length <= 1) {
      totalLoss = minBigInt(totalLoss + outcomeTwoCornerLossMicro(o0), I64_MAX_BIG);
      continue;
    }

    let cohortMark = 0n;
    for (const leg of cohort) {
      const pBps = BigInt(Math.max(0, Math.min(10_000, leg.markProbBps)));
      cohortMark += leg.yesLots * pBps * 100n + leg.noLots * (10_000n - pBps) * 100n;
    }

    const strikes = Array.from(new Set(cohort.map((c) => c.strikePriceMicro))).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0
    );
    const probes: bigint[] = [];
    if (strikes.length > 0) {
      probes.push(strikes[0]! - 1n);
      for (const k of strikes) {
        probes.push(k);
        probes.push(k + 1n);
      }
    }

    let minPayoff: bigint | null = null;
    for (const sProbe of probes) {
      let payoff = 0n;
      for (const leg of cohort) {
        const isYes =
          leg.comparisonOp === 0
            ? sProbe >= leg.strikePriceMicro
            : sProbe <= leg.strikePriceMicro;
        payoff += (isYes ? leg.yesLots : leg.noLots) * 1_000_000n;
      }
      if (minPayoff === null || payoff < minPayoff) {
        minPayoff = payoff;
      }
    }
    const cohortLoss =
      minPayoff === null
        ? maxBigInt(cohortMark, 0n)
        : maxBigInt(cohortMark - minPayoff, 0n);
    totalLoss = minBigInt(totalLoss + minBigInt(cohortLoss, I64_MAX_BIG), I64_MAX_BIG);
  }

  for (let i = maxTracked; i < outcomes.length; i += 1) {
    totalLoss = minBigInt(totalLoss + outcomeTwoCornerLossMicro(outcomes[i]!), I64_MAX_BIG);
  }
  return totalLoss;
}

export interface SpanPerpLeg {
  baseLots: bigint;
  markPriceMicro: bigint;
  oiMultBps: number;
}

export interface SpanOutcomeLeg {
  yesLots: bigint;
  noLots: bigint;
  strikePriceMicro: bigint;
  markProbBps: number;
  collarFloorBps: number;
  phiZBps: number;
  expiryTsS: bigint;
  comparisonOp: number; // 0 = AboveStrike (>=), 1 = BelowStrike (<=)
  isTranchedCollar: boolean;
  remainingTraderCollMicro: bigint;
  /** `[G3-P0-5]`: Canonical Pyth Lazer feed ID (`0`/omitted = isolated, never cross-nets!). */
  pythLazerFeedId?: number;
}

export interface SpanScenarioNode {
  index: number;
  label: string;
  spotMicro: bigint;
  pnlMicro: bigint;
  lossMicro: bigint;
  isCliffNode: boolean;
}

export interface SpanGroupEvalDetail {
  riskGroupId: number;
  spotMicro: bigint;
  worstLossMicro: bigint;
  basisFloorMicro: bigint;
  maxPsiBps: number;
  requiredMarginMicro: bigint;
  worstNodeLabel: string;
  nodes: SpanScenarioNode[];
}

export function valueCollateralConservativeMicro(params: {
  usdcMicro: bigint;
  solLamports: bigint;
  jitosolLamports: bigint;
  solMarkMicro: bigint;
  solConfBps: number;
  solEmaMicro: bigint;
  jitoRateBps: number;
  jitoDexBps: number;
  solWeightBps: number;
  jitoWeightBps: number;
}): bigint {
  const twoConfBps = minBigInt(BigInt(Math.max(0, params.solConfBps)) * 2n, 5_000n);
  const sMarkBand = (params.solMarkMicro * (10_000n - twoConfBps)) / 10_000n;
  const sSolConserv =
    params.solEmaMicro > 0n && params.solEmaMicro < sMarkBand
      ? params.solEmaMicro
      : sMarkBand;

  const solRawMicro = (params.solLamports * sSolConserv) / 1_000_000_000n;
  const solWeightedMicro = (solRawMicro * BigInt(params.solWeightBps)) / 10_000n;

  const minJitoRatioBps = BigInt(Math.min(params.jitoRateBps, params.jitoDexBps));
  const sJitoConserv =
    (sSolConserv * minJitoRatioBps * (10_000n - JITOSOL_UNBOND_HAIRCUT_BPS)) /
    (10_000n * 10_000n);
  const jitoRawMicro = (params.jitosolLamports * sJitoConserv) / 1_000_000_000n;
  const jitoWeightedMicro = (jitoRawMicro * BigInt(params.jitoWeightBps)) / 10_000n;
  const nonUsdcMicro = minBigInt(solWeightedMicro + jitoWeightedMicro, I64_MAX_BIG);

  return minBigInt(params.usdcMicro + nonUsdcMicro, I64_MAX_BIG);
}

export function outcomeTwoCornerLossMicro(o: SpanOutcomeLeg): bigint {
  const netYes = o.yesLots - o.noLots;
  const p = BigInt(Math.max(0, Math.min(10_000, o.markProbBps)));
  const rawLoss =
    netYes > 0n
      ? netYes * p * 100n
      : netYes < 0n
      ? -netYes * (10_000n - p) * 100n
      : 0n;
  const clamped = minBigInt(rawLoss, I64_MAX_BIG);
  if (o.isTranchedCollar) {
    return minBigInt(clamped, minBigInt(o.remainingTraderCollMicro, I64_MAX_BIG));
  }
  return clamped;
}

export function pinRiskDecayFactorBps(tauRemSec: bigint, totalDurationSec: bigint): number {
  if (tauRemSec <= PIN_RISK_CUTOFF_SEC) return 0;
  const num = tauRemSec - PIN_RISK_CUTOFF_SEC;
  const rawDen = totalDurationSec <= PIN_RISK_CUTOFF_SEC ? num : totalDurationSec;
  const den = rawDen === 0n ? 1n : rawDen;
  const ratioBpsSq = minBigInt((num * 100_000_000n) / den, 100_000_000n);
  return Number(isqrtBigInt(ratioBpsSq));
}

export function evaluateGroupSpanDetail(params: {
  riskGroupId: number;
  spotMicro: bigint;
  stressRadiusBps: number;
  nowTsS: bigint;
  perps: readonly SpanPerpLeg[];
  outcomes: readonly SpanOutcomeLeg[];
}): SpanGroupEvalDetail {
  const s0 = maxBigInt(params.spotMicro, 1n);

  // `[P0-2](a)` + `Kill-Shot #4`: Pure outcome group evaluates exact Fréchet-Simplex multi-strike
  // netting across same-expiry cohorts (collapsing to exact `{0, 10_000}` 2-corner loss for single strikes!)
  if (params.perps.length === 0) {
    const pureLoss = frechetSimplexCohortLossMicro(params.outcomes);
    return {
      riskGroupId: params.riskGroupId,
      spotMicro: s0,
      worstLossMicro: pureLoss,
      basisFloorMicro: 0n,
      maxPsiBps: 10_000,
      requiredMarginMicro: pureLoss,
      worstNodeLabel: params.outcomes.length > 1 ? "Fréchet-Simplex" : params.outcomes.length > 0 ? "{0,10000} Corner" : "0.0%",
      nodes: [],
    };
  }

  const rBps = clampBigInt(BigInt(params.stressRadiusBps), 0n, 9_999n);
  const sMin = (s0 * (10_000n - rBps)) / 10_000n;
  const sMax = (s0 * (10_000n + rBps)) / 10_000n;
  const halfR = rBps / 2n;

  const rawSpots: Array<{ spot: bigint; label: string; isCliff: boolean }> = [
    { spot: sMin, label: `-${(Number(rBps) / 100).toFixed(1)}%`, isCliff: false },
    {
      spot: (s0 * (10_000n - halfR)) / 10_000n,
      label: `-${(Number(halfR) / 100).toFixed(1)}%`,
      isCliff: false,
    },
    { spot: s0, label: "0.0%", isCliff: false },
    {
      spot: (s0 * (10_000n + halfR)) / 10_000n,
      label: `+${(Number(halfR) / 100).toFixed(1)}%`,
      isCliff: false,
    },
    { spot: sMax, label: `+${(Number(rBps) / 100).toFixed(1)}%`, isCliff: false },
  ];

  const inBandMask: boolean[] = params.outcomes.map(() => false);
  for (let i = 0; i < params.outcomes.length && rawSpots.length + 2 <= 21; i += 1) {
    const k = params.outcomes[i]!.strikePriceMicro;
    if (k >= sMin && k <= sMax) {
      const kUsd = Number(k) / 1_000_000;
      rawSpots.push({
        spot: maxBigInt(k - 1n, 1n),
        label: `K- ($${kUsd.toFixed(2)} Cliff)`,
        isCliff: true,
      });
      rawSpots.push({
        spot: k + 1n,
        label: `K+ ($${kUsd.toFixed(2)} Cliff)`,
        isCliff: true,
      });
      inBandMask[i] = true;
    }
  }

  let maxPsiBps = 10_000;
  for (const p of params.perps) {
    if (p.oiMultBps > maxPsiBps) maxPsiBps = p.oiMultBps;
  }

  let basisFloorMicro = 0n;
  const outOfBandLegs: SpanOutcomeLeg[] = [];
  for (let i = 0; i < params.outcomes.length; i += 1) {
    const o = params.outcomes[i]!;
    if (inBandMask[i]) {
      const pBps = BigInt(o.markProbBps);
      const varBps = (pBps * (10_000n - pBps)) / 10_000n;
      const netLots = absBigInt(o.yesLots - o.noLots);
      basisFloorMicro += minBigInt(netLots * varBps * 5n, I64_MAX_BIG);
    } else {
      outOfBandLegs.push(o);
    }
  }
  const outOfBandLossMicro = frechetSimplexCohortLossMicro(outOfBandLegs);

  let worstLossMicro = 0n;
  let worstNodeLabel = "0.0%";
  const nodes: SpanScenarioNode[] = [];

  for (let nIdx = 0; nIdx < rawSpots.length; nIdx += 1) {
    const { spot: sNode, label, isCliff } = rawSpots[nIdx]!;
    let scenarioPnlMicro = 0n;

    for (const perp of params.perps) {
      const effMark = maxBigInt(perp.markPriceMicro, 1n);
      const legPnl = (perp.baseLots * effMark * (sNode - s0)) / maxBigInt(s0, 1n);
      scenarioPnlMicro += legPnl;
    }

    for (let k = 0; k < params.outcomes.length; k += 1) {
      if (!inBandMask[k]) continue;
      const o = params.outcomes[k]!;
      const netYesLots = o.yesLots - o.noLots;
      if (netYesLots !== 0n) {
        const above =
          o.comparisonOp === 0
            ? sNode > o.strikePriceMicro
            : sNode < o.strikePriceMicro;
        const targetProbBps = above ? 10_000n : 0n;
        let rawLegPnl: bigint;
        if (o.isTranchedCollar) {
          const yesPos = maxBigInt(o.yesLots, 0n);
          if (targetProbBps === 10_000n) {
            const effMarkBps = BigInt(Math.max(o.markProbBps, o.collarFloorBps));
            rawLegPnl = yesPos * maxBigInt(10_000n - effMarkBps, 0n) * 100n;
          } else {
            rawLegPnl = -o.remainingTraderCollMicro;
          }
        } else {
          rawLegPnl = netYesLots * (targetProbBps - BigInt(o.markProbBps)) * 100n;
        }
        let adjustedPnl: bigint;
        if (rawLegPnl >= 0n) {
          const tauRem = o.expiryTsS - params.nowTsS;
          const kappaBps = BigInt(pinRiskDecayFactorBps(tauRem, 86_400n));
          adjustedPnl = (rawLegPnl * kappaBps) / 10_000n;
        } else if (o.isTranchedCollar) {
          adjustedPnl = maxBigInt(rawLegPnl, -o.remainingTraderCollMicro);
        } else {
          adjustedPnl = rawLegPnl;
        }
        scenarioPnlMicro += adjustedPnl;
      }
    }

    const loss = maxBigInt(-scenarioPnlMicro, 0n);
    if (loss > worstLossMicro || nIdx === 0) {
      if (loss > worstLossMicro) {
        worstLossMicro = loss;
        worstNodeLabel = label;
      }
    }
    nodes.push({
      index: nIdx,
      label,
      spotMicro: sNode,
      pnlMicro: scenarioPnlMicro,
      lossMicro: loss,
      isCliffNode: isCliff,
    });
  }

  const rawInBandReq = worstLossMicro + basisFloorMicro;
  const scaledInBand = minBigInt((rawInBandReq * BigInt(maxPsiBps)) / 10_000n, I64_MAX_BIG);
  const requiredMarginMicro = minBigInt(scaledInBand + outOfBandLossMicro, I64_MAX_BIG);

  return {
    riskGroupId: params.riskGroupId,
    spotMicro: s0,
    worstLossMicro,
    basisFloorMicro,
    maxPsiBps,
    requiredMarginMicro,
    worstNodeLabel,
    nodes,
  };
}

export function evaluateGroupSpanLossMicro(params: {
  spotMicro: bigint;
  stressRadiusBps: number;
  nowTsS: bigint;
  perps: readonly SpanPerpLeg[];
  outcomes: readonly SpanOutcomeLeg[];
}): bigint {
  return evaluateGroupSpanDetail({
    riskGroupId: 0,
    spotMicro: params.spotMicro,
    stressRadiusBps: params.stressRadiusBps,
    nowTsS: params.nowTsS,
    perps: params.perps,
    outcomes: params.outcomes,
  }).requiredMarginMicro;
}

export function computeAccountHealthBps(
  weightedCollateralMicro: bigint,
  unrealizedPnlMicro: bigint,
  accruedFeesMicro: bigint,
  totalMarginReqMicro: bigint
): bigint {
  const equity = weightedCollateralMicro + unrealizedPnlMicro - accruedFeesMicro;
  if (totalMarginReqMicro <= 0n) {
    return equity >= 0n ? 1_000_000n : 0n;
  }
  if (equity <= 0n) return 0n;
  return (equity * 10_000n) / totalMarginReqMicro;
}

export function solveGroupPartialLiquidationSliceBps(params: {
  equityMicro: bigint;
  totalMaintReqMicro: bigint;
  targetGroupMaintMicro: bigint;
  targetGroupNotionalMicro: bigint;
  liqFeeBps: number;
}): number {
  const {
    equityMicro,
    totalMaintReqMicro,
    targetGroupMaintMicro,
    targetGroupNotionalMicro,
    liqFeeBps,
  } = params;
  if (totalMaintReqMicro <= 0n || equityMicro >= totalMaintReqMicro) {
    return 0;
  }
  if (equityMicro <= 0n || targetGroupMaintMicro <= 0n) {
    return 10_000;
  }
  const targetHealthBps = 10_500n;
  const num = targetHealthBps * totalMaintReqMicro - 10_000n * equityMicro;
  if (num <= 0n) return 0;

  const notionalPos = maxBigInt(targetGroupNotionalMicro, 0n);
  const liqFeeFull = (notionalPos * BigInt(liqFeeBps)) / 10_000n;
  const den = targetHealthBps * targetGroupMaintMicro - 10_000n * liqFeeFull;
  if (den <= 0n) return 10_000;

  const sliceBps = (num * 10_000n + den - 1n) / den;
  if (sliceBps >= 10_000n) return 10_000;
  if (sliceBps < 100n) return 100;
  return Number(sliceBps);
}

/**
 * Evaluate two-factor DCR circuit-breaker predicate (`crates/meridian-core/src/oracle.rs`).
 */
export function shouldTriggerDcrCircuitBreaker(params: {
  proposedOutcomeBps: number;
  vwap300sBps: number;
  currentOiLots: bigint;
  windowStartOiLots: bigint;
  teeQuorumCount: number;
}): boolean {
  const deltaPDiv = Math.abs(params.proposedOutcomeBps - params.vwap300sBps);
  const oiSurgeLots = saturatingSubU64(params.currentOiLots, params.windowStartOiLots);
  const baseOi = maxBigInt(params.windowStartOiLots, 1_000n);
  const condA = deltaPDiv > 6_500 && oiSurgeLots * 10_000n > baseOi * 2_500n;
  const condB = deltaPDiv > 7_500 && params.teeQuorumCount < 5;
  return condA || condB;
}

// ============================================================================
// 7. GATE 3.8 CHOICE-1 SUPER-WEAPONS: SIMPLEX-PM-AMM, JUMP-CVAR, EQUATIONS, #3B FEES
// ============================================================================

export const SIMPLEX_MAX_ORDER_LOTS = 1_000_000_000n;
export const JUMP_CVAR_FULL_DEPTH_MICRO = 50_000_000_000n;
export const JUMP_CVAR_TAIL_ALPHA_BPS = 500n;
export const ANOMALY_COOLDOWN_SEC = 600;
export const ANOMALY_ANCHOR_WINDOW_SEC = 300;

export const EQ_OP_NONE = 0;
export const EQ_OP_RATIO = 1;
export const EQ_OP_SPREAD = 2;
export const EQ_OP_PRODUCT = 3;
export const EQ_OP_PROB_WEIGHTED = 4;
/** Gate 5 (`Invention #6B`): Manipulation-proof `Boros-Native` Funding-Rate Perpetual. */
export const EQ_OP_FUNDING_RATE_EMA = 5;
export const EQ_MIN_SCALE_EXP = -6;
export const EQ_MAX_SCALE_EXP = 6;
export const MAX_EQ_MARK_MICRO_USDC = 100_000_000_000_000n;

/** Gate 5 `#6B` locked constants (`crates/meridian-math/src/equation.rs`). */
export const FUNDING_EMA_MIN_SCALE_EXP = -2;
export const FUNDING_EMA_MAX_SCALE_EXP = 2;
export const FUNDING_EMA_DEFAULT_PAR_USD = 100;
export const FUNDING_EMA_MIN_PAR_USD = 10;
export const FUNDING_EMA_MAX_PAR_USD = 10_000;
export const FUNDING_EMA_MIN_Q64 = -((95n * ONE_Q64) / 100n);
export const FUNDING_EMA_MAX_Q64 = 3n * ONE_Q64;
export const MAX_FUNDING_SLEW_PER_SEC_Q64 = ONE_Q64 / 5_000n;
export const FUNDING_EMA_MIN_SOURCE_DEPTH_MICRO = 50_000_000_000n;
export const FUNDING_EMA_WINDOW_SEC = 300n;
export const FUNDING_OI_SOURCE_CAP_BPS = 250n;
export const FUNDING_MIN_MARK_MICRO_USDC = 1_000_000n;

const POW10_BIG: readonly bigint[] = [
  1n,
  10n,
  100n,
  1_000n,
  10_000n,
  100_000n,
  1_000_000n,
];

function divEuclidPos(a: bigint, posDen: bigint): bigint {
  const q = a / posDen;
  const r = a % posDen;
  return r < 0n ? q - 1n : q;
}

/**
 * Evaluate a Composable Rational Market Equation in micro-USDC (`0` floats).
 * Bit-for-bit identical to `meridian_math::equation::eval_market_equation_micro_usdc`.
 */
export function evalMarketEquationMicroUsdc(params: {
  eqOp: number;
  priceAMicro: bigint;
  priceBMicro: bigint;
  eventProbQ64: bigint;
  spreadBiasUsd: number;
  scaleExp: number;
  floorMicro?: bigint;
}): bigint | null {
  const {
    eqOp,
    priceAMicro,
    priceBMicro,
    eventProbQ64,
    spreadBiasUsd,
    scaleExp,
    floorMicro = 1n,
  } = params;
  if (scaleExp < EQ_MIN_SCALE_EXP || scaleExp > EQ_MAX_SCALE_EXP) {
    return null;
  }
  const floor = floorMicro <= 0n ? 1n : floorMicro;
  const scaleNum = scaleExp >= 0 ? POW10_BIG[scaleExp]! : 1n;
  const scaleDen = scaleExp >= 0 ? 1n : POW10_BIG[-scaleExp]!;

  switch (eqOp) {
    case EQ_OP_NONE: {
      if (priceAMicro <= 0n || priceAMicro > MAX_EQ_MARK_MICRO_USDC) return null;
      return priceAMicro < floor ? floor : priceAMicro;
    }
    case EQ_OP_RATIO: {
      if (priceAMicro <= 0n || priceBMicro <= 0n) return null;
      const num = priceAMicro * (1_000_000n * scaleNum);
      const den = priceBMicro * scaleDen;
      const q = num / den;
      if (q > MAX_EQ_MARK_MICRO_USDC) return null;
      return q < floor ? floor : q;
    }
    case EQ_OP_SPREAD: {
      if (priceAMicro <= 0n || priceBMicro <= 0n) return null;
      const diff = priceAMicro - priceBMicro;
      const scaled = scaleExp >= 0 ? diff * scaleNum : divEuclidPos(diff, scaleDen);
      const shifted = scaled + BigInt(spreadBiasUsd) * 1_000_000n;
      if (shifted > MAX_EQ_MARK_MICRO_USDC) return null;
      return shifted <= floor ? floor : shifted;
    }
    case EQ_OP_PRODUCT: {
      if (priceAMicro <= 0n || priceBMicro <= 0n) return null;
      const num = priceAMicro * priceBMicro * scaleNum;
      const den = 1_000_000n * scaleDen;
      const q = num / den;
      if (q > MAX_EQ_MARK_MICRO_USDC) return null;
      return q < floor ? floor : q;
    }
    case EQ_OP_PROB_WEIGHTED: {
      if (priceAMicro <= 0n || eventProbQ64 < 0n || eventProbQ64 > ONE_Q64) return null;
      if (eventProbQ64 === 0n) return floor;
      const aScaled = priceAMicro * scaleNum;
      const prod = aScaled * eventProbQ64;
      const hi = prod >> 128n;
      if (hi >= ONE_Q64) return null;
      const roundBit = (prod >> 63n) & 1n;
      const shifted = (prod >> 64n) + roundBit;
      const q = scaleDen > 1n ? shifted / scaleDen : shifted;
      if (q > MAX_EQ_MARK_MICRO_USDC) return null;
      return q < floor ? floor : q;
    }
    default:
      return null;
  }
}

/**
 * Evaluate a Composable Rational Market Equation returning the on-chain `Q64.64` mark price
 * (`evalMarketEquationMicroUsdc(...) << 64n`), matching `MarketState.mark_price_q64`.
 */
export function evalRationalMarketEquationQ64(params: {
  eqOp: number;
  priceAMicro: bigint;
  priceBMicro: bigint;
  eventProbQ64: bigint;
  spreadBiasUsd: number;
  scaleExp: number;
  floorMicro?: bigint;
}): bigint | null {
  const micro = evalMarketEquationMicroUsdc(params);
  return micro === null ? null : micro << 64n;
}

/**
 * Decode `par_micro_usdc` from `MarketEquationInitExt::feed_b_id` for `EQ_OP_FUNDING_RATE_EMA = 5`.
 * Exact mirror of `meridian_math::equation::funding_par_micro`.
 */
export function fundingParMicro(feedBId: number): bigint | null {
  const u32 = feedBId >>> 0;
  if (u32 >>> 16 !== 0) {
    return null;
  }
  const rawUsd = u32 & 0xffff;
  const parUsd =
    rawUsd === 0
      ? FUNDING_EMA_DEFAULT_PAR_USD
      : rawUsd < FUNDING_EMA_MIN_PAR_USD || rawUsd > FUNDING_EMA_MAX_PAR_USD
      ? null
      : rawUsd;
  if (parUsd === null) return null;
  return BigInt(parUsd) * 1_000_000n;
}

/**
 * Compute `unit_100pct_micro = $100 * 10^scale_exp` in micro-USDC for `scale_exp in -2..=2`.
 * Exact mirror of `meridian_math::equation::funding_unit_100pct_micro`.
 */
export function fundingUnit100PctMicro(scaleExp: number): bigint | null {
  switch (scaleExp) {
    case -2:
      return 1_000_000n;
    case -1:
      return 10_000_000n;
    case 0:
      return 100_000_000n;
    case 1:
      return 1_000_000_000n;
    case 2:
      return 10_000_000_000n;
    default:
      return null;
  }
}

/**
 * Evaluate `EQ_OP_FUNDING_RATE_EMA = 5` mark price in micro-USDC (`0` floats, nearest rounding):
 *   `mark = clamp(par_micro + round_nearest(clamp(ema_q64, -95%, +300%) * unit_100pct / 2^64), $1, MAX_EQ_MARK_MICRO_USDC)`.
 * Bit-for-bit identical to `meridian_math::equation::eval_funding_rate_mark_micro`.
 */
export function evalFundingRateMarkMicro(
  emaQ64: bigint,
  parMicro: bigint,
  scaleExp: number
): bigint | null {
  const unitMicro = fundingUnit100PctMicro(scaleExp);
  if (unitMicro === null) return null;
  const clampedEma = clampBigInt(emaQ64, FUNDING_EMA_MIN_Q64, FUNDING_EMA_MAX_Q64);
  const prod = clampedEma * unitMicro;
  const deltaMicro =
    prod >= 0n ? (prod + (1n << 63n)) >> 64n : -((-prod + (1n << 63n)) >> 64n);
  const rawMark = parMicro + deltaMicro;
  return clampBigInt(rawMark, FUNDING_MIN_MARK_MICRO_USDC, MAX_EQ_MARK_MICRO_USDC);
}

/**
 * Step the slew-capped 300s funding-rate EMA in `Q64.64` (`#6B`, `B-P0-2`, `B-P0-3`).
 * Bit-for-bit identical to `meridian_math::equation::step_funding_rate_ema_q64`.
 */
export function stepFundingRateEmaQ64(
  prevEmaQ64: bigint,
  rInstQ64: bigint,
  dtRawS: bigint,
  initialized: boolean
): bigint {
  const rClamped = clampBigInt(rInstQ64, FUNDING_EMA_MIN_Q64, FUNDING_EMA_MAX_Q64);
  const dtEff = !initialized || dtRawS <= 1n ? 1n : dtRawS >= 10n ? 10n : dtRawS;
  const rawEma =
    (prevEmaQ64 * (FUNDING_EMA_WINDOW_SEC - dtEff) + rClamped * dtEff) / FUNDING_EMA_WINDOW_SEC;
  const maxStep = MAX_FUNDING_SLEW_PER_SEC_Q64 * dtEff;
  const lo = saturatingSubI128(prevEmaQ64, maxStep);
  const hi = saturatingAddI128(prevEmaQ64, maxStep);
  const slewed = clampBigInt(rawEma, lo, hi);
  return clampBigInt(slewed, FUNDING_EMA_MIN_Q64, FUNDING_EMA_MAX_Q64);
}

/**
 * Compute aggregate OI notional ceiling for `EQ_OP_FUNDING_RATE_EMA = 5` (`B-P0-2`):
 *   `cap = min(2.5 * d_eff_fund, 2.5% * d_gate_src)` in micro-USDC.
 * Bit-for-bit identical to `meridian_math::equation::compute_funding_oi_cap_micro`.
 */
export function computeFundingOiCapMicro(
  dEffFundMicro: bigint,
  dGateSrcMicro: bigint
): bigint {
  const capFund = (dEffFundMicro * 25n) / 10n;
  const capSrc = (dGateSrcMicro * FUNDING_OI_SOURCE_CAP_BPS) / 10_000n;
  return minBigInt(capFund, capSrc);
}

export interface SimplexRebalanceSolution {
  /** `true` = Direction A (Mint-and-Sell, `sum(P_i) > 1`), `false` = Direction B (Buy-and-Burn, `sum(P_i) < 1`). */
  isMintAndSell: boolean;
  qLots: bigint;
  surplusLots: bigint;
  mLots: bigint[];
  x1Q64: bigint[];
  y1Q64: bigint[];
  nIters: number;
}

function evalSimplexIntegerCandidate(params: {
  n: number;
  isMintAndSell: boolean;
  qCand: bigint;
  x0: readonly bigint[];
  y0: readonly bigint[];
  l0: readonly bigint[];
  vMinted: readonly bigint[];
  diff0: readonly bigint[];
  fTarget: readonly bigint[];
  qNetCur: bigint;
  nIters: number;
}): { solution: SimplexRebalanceSolution; absRes: bigint } | null {
  const {
    n,
    isMintAndSell,
    qCand,
    x0,
    y0,
    l0,
    vMinted,
    diff0,
    fTarget,
    qNetCur,
    nIters,
  } = params;
  if (qCand <= 0n) return null;
  const qQ64 = qCand << 64n;
  const mLots = new Array<bigint>(n).fill(0n);
  const x1Q64 = new Array<bigint>(n).fill(0n);
  const y1Q64 = new Array<bigint>(n).fill(0n);
  let sumM = 0n;
  let sumP1 = 0n;

  if (isMintAndSell) {
    const nextQNet = qNetCur + qCand;
    if (nextQNet > SIMPLEX_MAX_ORDER_LOTS) return null;
    for (let i = 0; i < n; i += 1) {
      const diff1 = saturatingSubI128(diff0[i]!, qQ64);
      const z1 = clampBigInt(divQ64Floor(diff1, l0[i]!), -MAX_Z_Q64, MAX_Z_Q64);
      const { phiQ64: phi1, cdfPosQ64: cdf1 } = normalPdfCdfQ64(z1);
      sumP1 = saturatingAddI128(sumP1, cdf1);
      const fCore = saturatingAddI128(mulQ64Floor(diff1, cdf1), mulQ64Floor(l0[i]!, phi1));
      const y1Min = saturatingSubI128(fCore, fTarget[i]!);
      const availM = saturatingSubI128(y0[i]!, y1Min);
      const maxYOut = maxBigInt(y0[i]! - ONE_Q64, 0n) >> 64n;
      const mi =
        availM < ONE_Q64
          ? 0n
          : minBigInt(minBigInt(minBigInt(availM >> 64n, maxYOut), vMinted[i]!), qCand);
      const x1 = saturatingAddI128(x0[i]!, (qCand - mi) << 64n);
      const y1 = saturatingSubI128(y0[i]!, mi << 64n);
      if (x1 < ONE_Q64 || y1 < ONE_Q64 || y1 - x1 !== diff1 || fCore - y1 > fTarget[i]!) {
        return null;
      }
      mLots[i] = mi;
      x1Q64[i] = x1;
      y1Q64[i] = y1;
      sumM += mi;
    }
    if (sumM < qCand) return null;
    const surplusLots = minBigInt(sumM - qCand, U64_MAX);
    const absRes = absBigInt(saturatingSubI128(sumP1, ONE_Q64));
    return {
      solution: { isMintAndSell: true, qLots: qCand, surplusLots, mLots, x1Q64, y1Q64, nIters },
      absRes,
    };
  }

  // Direction B: Buy-and-Burn
  const nextQNet = qNetCur - qCand;
  if (nextQNet < -SIMPLEX_MAX_ORDER_LOTS) return null;
  for (let i = 0; i < n; i += 1) {
    const diff1 = saturatingAddI128(diff0[i]!, qQ64);
    const z1 = clampBigInt(divQ64Floor(diff1, l0[i]!), -MAX_Z_Q64, MAX_Z_Q64);
    const { phiQ64: phi1, cdfPosQ64: cdf1 } = normalPdfCdfQ64(z1);
    sumP1 = saturatingAddI128(sumP1, cdf1);
    const fCore = saturatingAddI128(mulQ64Floor(diff1, cdf1), mulQ64Floor(l0[i]!, phi1));
    const y1Min = saturatingSubI128(fCore, fTarget[i]!);
    const reqM = saturatingSubI128(y1Min, y0[i]!);
    let mInv = 0n;
    if (reqM > 0n) {
      const raw = (reqM + ONE_Q64 - 1n) >> 64n;
      if (raw > qCand) return null;
      mInv = raw;
    }
    const maxXOut = maxBigInt(x0[i]! - ONE_Q64, 0n) >> 64n;
    const mi = maxBigInt(mInv, saturatingSubU64(qCand, maxXOut));
    if (mi > qCand) return null;
    const nextV = vMinted[i]! + mi;
    if (nextV > SIMPLEX_MAX_ORDER_LOTS) return null;
    if (nextV + nextQNet < 1n) return null;
    const x1 = saturatingSubI128(x0[i]!, (qCand - mi) << 64n);
    const y1 = saturatingAddI128(y0[i]!, mi << 64n);
    if (x1 < ONE_Q64 || y1 < ONE_Q64 || y1 - x1 !== diff1 || fCore - y1 > fTarget[i]!) {
      return null;
    }
    mLots[i] = mi;
    x1Q64[i] = x1;
    y1Q64[i] = y1;
    sumM += mi;
  }
  if (qCand < sumM) return null;
  const surplusLots = qCand - sumM;
  const absRes = absBigInt(saturatingSubI128(sumP1, ONE_Q64));
  return {
    solution: { isMintAndSell: false, qLots: qCand, surplusLots, mLots, x1Q64, y1Q64, nIters },
    absRes,
  };
}

/**
 * Safeguarded Monotone 1D Newton-Bisection Solver for `N in 2..=8` Simplex `pm-AMM` pools.
 * Bit-for-bit identical to `meridian_math::simplex::solve_simplex_rebalance_q64`.
 */
export function solveSimplexRebalanceQ64(params: {
  x0: readonly bigint[];
  y0: readonly bigint[];
  l0: readonly bigint[];
  vMinted: readonly bigint[];
  qNetCur: bigint;
  maxQLots?: bigint;
}): SimplexRebalanceSolution | null {
  const { x0, y0, l0, vMinted, qNetCur, maxQLots = 0n } = params;
  const n = x0.length;
  if (n < 2 || n > 8 || y0.length < n || l0.length < n || vMinted.length < n) {
    return null;
  }

  const diff0 = new Array<bigint>(n).fill(0n);
  const z0 = new Array<bigint>(n).fill(0n);
  const phi0 = new Array<bigint>(n).fill(0n);
  const fTarget = new Array<bigint>(n).fill(0n);
  let s0 = 0n;
  let lMin = I128_MAX;

  for (let i = 0; i < n; i += 1) {
    if (x0[i]! < ONE_Q64 || y0[i]! < ONE_Q64 || l0[i]! < ONE_Q64) return null;
    const d = y0[i]! - x0[i]!;
    const z = clampBigInt(divQ64Floor(d, l0[i]!), -MAX_Z_Q64, MAX_Z_Q64);
    const { phiQ64: phi, cdfPosQ64: p } = normalPdfCdfQ64(z);
    const ft = minBigInt(mulQ64Floor(d, p) + mulQ64Floor(l0[i]!, phi) - y0[i]!, 0n);
    diff0[i] = d;
    z0[i] = z;
    phi0[i] = phi;
    fTarget[i] = ft;
    s0 = saturatingAddI128(s0, p);
    if (l0[i]! < lMin) lMin = l0[i]!;
  }

  if (s0 === ONE_Q64) return null;
  const isMintAndSell = s0 > ONE_Q64;
  const sign = isMintAndSell ? -1n : 1n;

  let qMaxCurve = 0n;
  const w = new Array<bigint>(n).fill(0n);
  let sPhi0 = 0n;
  for (let i = 0; i < n; i += 1) {
    w[i] = l0[i]! === lMin ? ONE_Q64 : divQ64Floor(lMin, l0[i]!);
    sPhi0 = saturatingAddI128(sPhi0, mulQ64Floor(w[i]!, phi0[i]!));
    const dzRoom = isMintAndSell
      ? maxBigInt(saturatingAddI128(z0[i]!, MAX_Z_Q64), 0n)
      : maxBigInt(saturatingSubI128(MAX_Z_Q64, z0[i]!), 0n);
    const capI = clampBigInt(mulQ64Floor(l0[i]!, dzRoom) >> 64n, 0n, SIMPLEX_MAX_ORDER_LOTS);
    if (capI > qMaxCurve) qMaxCurve = capI;
  }

  const qNetHeadroom = isMintAndSell
    ? maxBigInt(SIMPLEX_MAX_ORDER_LOTS - qNetCur, 0n)
    : maxBigInt(SIMPLEX_MAX_ORDER_LOTS + qNetCur, 0n);
  let qMax = minBigInt(minBigInt(qMaxCurve, SIMPLEX_MAX_ORDER_LOTS), qNetHeadroom);
  if (maxQLots > 0n) {
    qMax = minBigInt(qMax, maxQLots);
  }
  if (qMax === 0n) return null;

  const evalRSphi = (qQ64: bigint): [bigint, bigint] => {
    const qOverLmin = divQ64Floor(qQ64, lMin);
    let sumP = 0n;
    let sumWPhi = 0n;
    for (let k = 0; k < n; k += 1) {
      const step = w[k]! === ONE_Q64 ? qOverLmin : mulQ64Floor(qOverLmin, w[k]!);
      const zi = clampBigInt(saturatingAddI128(z0[k]!, sign * step), -MAX_Z_Q64, MAX_Z_Q64);
      const { phiQ64: phi, cdfPosQ64: cdf } = normalPdfCdfQ64(zi);
      sumP = saturatingAddI128(sumP, cdf);
      sumWPhi = saturatingAddI128(sumWPhi, mulQ64Floor(w[k]!, phi));
    }
    const r = isMintAndSell ? saturatingSubI128(sumP, ONE_Q64) : saturatingSubI128(ONE_Q64, sumP);
    return [r, sumWPhi];
  };

  let loQ64 = 0n;
  let hiQ64 = qMax << 64n;
  let nIters = 0;

  const [rHi] = evalRSphi(hiQ64);
  if (rHi >= 0n) {
    loQ64 = hiQ64;
  } else {
    const r0 = isMintAndSell ? saturatingSubI128(s0, ONE_Q64) : saturatingSubI128(ONE_Q64, s0);
    let q: bigint;
    if (sPhi0 > 0n) {
      const ratio0 = clampBigInt(divQ64Floor(r0, sPhi0), -12n * ONE_Q64, 12n * ONE_Q64);
      const cand0 = mulQ64Floor(lMin, ratio0);
      q = cand0 > loQ64 && cand0 < hiQ64 ? cand0 : loQ64 + ((hiQ64 - loQ64) >> 1n);
    } else {
      q = loQ64 + ((hiQ64 - loQ64) >> 1n);
    }

    while (nIters < 16 && hiQ64 - loQ64 > ONE_Q64) {
      const [r, sPhi] = evalRSphi(q);
      nIters += 1;
      // `[G3.8c-P2-1]`: Stop immediately at exact evaluated `q` when `|r| <= 2^-24`!
      if (r === 0n || absBigInt(r) <= ONE_Q64 >> 24n) {
        loQ64 = q;
        break;
      }
      if (r > 0n) {
        loQ64 = q;
      } else {
        hiQ64 = q;
      }
      if (hiQ64 - loQ64 <= ONE_Q64) break;
      if (sPhi > 0n) {
        const ratio = clampBigInt(divQ64Floor(r, sPhi), -12n * ONE_Q64, 12n * ONE_Q64);
        const deltaQ = mulQ64Floor(lMin, ratio);
        const qCand = saturatingAddI128(q, deltaQ);
        if (
          qCand >= loQ64 &&
          qCand <= hiQ64 &&
          absBigInt(deltaQ) <= ONE_Q64 >> 2n
        ) {
          loQ64 = qCand;
          break;
        }
        q = qCand > loQ64 && qCand < hiQ64 ? qCand : loQ64 + ((hiQ64 - loQ64) >> 1n);
      } else {
        q = loQ64 + ((hiQ64 - loQ64) >> 1n);
      }
    }
  }

  const qBase = minBigInt(maxBigInt(loQ64 >> 64n, 0n), qMax);
  const rawCands = [
    maxBigInt(saturatingSubU64(qBase, 1n), 1n),
    minBigInt(maxBigInt(qBase, 1n), qMax),
    minBigInt(qBase + 1n, qMax),
  ];

  let best: { solution: SimplexRebalanceSolution; absRes: bigint } | null = null;
  for (let cIdx = 0; cIdx < 3; cIdx += 1) {
    const qc = rawCands[cIdx]!;
    let dup = false;
    for (let prev = 0; prev < cIdx; prev += 1) {
      if (rawCands[prev] === qc) {
        dup = true;
        break;
      }
    }
    if (dup) continue;
    const cand = evalSimplexIntegerCandidate({
      n,
      isMintAndSell,
      qCand: qc,
      x0,
      y0,
      l0,
      vMinted,
      diff0,
      fTarget,
      qNetCur,
      nIters,
    });
    if (cand) {
      if (
        best === null ||
        cand.solution.surplusLots > best.solution.surplusLots ||
        (cand.solution.surplusLots === best.solution.surplusLots && cand.absRes < best.absRes)
      ) {
        best = cand;
      }
    }
  }
  return best ? best.solution : null;
}

export interface JumpCvarStrike {
  strikeMicro: bigint;
  markProbBps: number;
  comparisonOp: number;
  dEffMicro: bigint;
}

function evalJumpCvarSide(entries: Array<[bigint, bigint]>, base: bigint): bigint {
  const len = entries.length;
  if (len === 0) return base;
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const surv = new Array<bigint>(len + 1).fill(0n);
  for (let k = len - 1; k >= 0; k -= 1) {
    const q = entries[k]![1];
    surv[k] = surv[k + 1]! > q ? surv[k + 1]! : q;
  }

  let remAlpha = JUMP_CVAR_TAIL_ALPHA_BPS;
  let weightedSum = 0n;
  for (let idx = len - 1; idx >= 0 && remAlpha > 0n; idx -= 1) {
    const mass = saturatingSubU64(surv[idx]!, surv[idx + 1]!);
    const take = remAlpha < mass ? remAlpha : mass;
    weightedSum += take * entries[idx]![0];
    remAlpha -= take;
  }
  weightedSum += remAlpha * base;
  return weightedSum / JUMP_CVAR_TAIL_ALPHA_BPS;
}

/**
 * `d_eff`-Weighted Monotone `Jump-CVaR` SPAN Stress Radius (`Invention #4A`, `0` floats).
 * Bit-for-bit identical to `meridian_math::span::compute_jump_cvar_radius_bps`.
 */
export function computeJumpCvarRadiusBps(params: {
  spotMicro: bigint;
  baseRadiusBps: number;
  tauRemSec: bigint;
  strikes: readonly JumpCvarStrike[];
  isMaintenance: boolean;
}): number {
  const base = maxBigInt(BigInt(Math.floor(params.baseRadiusBps)), 100n);
  if (params.spotMicro <= 0n || params.strikes.length === 0) {
    return Number(base);
  }
  const hBps =
    params.tauRemSec <= 86_400n
      ? 10_000n
      : minBigInt(isqrtBigInt((86_400n * 100_000_000n) / params.tauRemSec), 10_000n);

  const down: Array<[bigint, bigint]> = [];
  const up: Array<[bigint, bigint]> = [];

  for (const s of params.strikes) {
    if (s.strikeMicro <= 0n || s.dEffMicro <= 0n) continue;
    const isDown = s.strikeMicro < params.spotMicro;
    const diff = absBigInt(s.strikeMicro - params.spotMicro);
    const deltaJ = minBigInt((diff * 10_000n) / params.spotMicro, 9_999n);
    if (deltaJ < 200n) continue;
    const pJ = minBigInt(BigInt(Math.max(0, Math.floor(s.markProbBps))), 10_000n);
    const qJ = isDown
      ? s.comparisonOp === 0
        ? 10_000n - pJ
        : pJ
      : s.comparisonOp === 0
      ? pJ
      : 10_000n - pJ;
    const qEff = (qJ * hBps) / 10_000n;
    if (qEff === 0n) continue;
    const wJ = minBigInt((s.dEffMicro * 10_000n) / JUMP_CVAR_FULL_DEPTH_MICRO, 10_000n);
    const deltaTilde = base + (wJ * saturatingSubU64(deltaJ, base)) / 10_000n;
    if (isDown) {
      if (down.length < 5) down.push([deltaTilde, qEff]);
    } else if (up.length < 5) {
      up.push([deltaTilde, qEff]);
    }
  }

  const cvarDown = evalJumpCvarSide(down, base);
  const cvarUp = evalJumpCvarSide(up, base);
  const cvarSide = cvarDown > cvarUp ? cvarDown : cvarUp;

  if (!params.isMaintenance) {
    return Number(clampBigInt(cvarSide, base, 5_000n));
  }
  const cvarMm = base + saturatingSubU64(cvarSide, base) / 4n;
  const mmCap = minBigInt(base + base / 4n, 4_000n);
  return Number(clampBigInt(cvarMm, base, mmCap));
}

/**
 * Shared Binary CLOB fee + Invention #3B zero-sum OI/skew rebate calculator.
 * Bit-for-bit identical to `meridian_core::hybrid_router::compute_binary_clob_fees`.
 */
export function computeBinaryClobFees(params: {
  markPriceQ64: bigint;
  baseTakerFeeBps: number;
  baseMakerRebateBps: number;
  fillLots: bigint;
  pYesBps: number;
  isAtomicMint: boolean;
  isAtomicMerge: boolean;
}): {
  totalFeeMicro: bigint;
  makerRebateMicro: bigint;
  protocolFeeMicro: bigint;
  effectiveBaseBps: number;
  toxicSurchargeBps: number;
} {
  const markBps = Math.max(1, Math.min(9_999, q64ToBpsFloor(params.markPriceQ64)));
  const jumpBps = Math.abs(Math.floor(params.pYesBps) - markBps);
  const toxicSurchargeBps =
    jumpBps > 100 ? Math.min(45, Math.floor((jumpBps * jumpBps) / 2_000)) : 0;
  const baseTaker = Math.max(0, Math.floor(params.baseTakerFeeBps));
  const effBaseBps = params.isAtomicMerge
    ? 0
    : params.isAtomicMint
    ? baseTaker + Math.min(Math.floor(baseTaker / 2), 5)
    : baseTaker;
  const totalFeeBps = BigInt(effBaseBps + toxicSurchargeBps);
  const pYes = BigInt(Math.max(0, Math.floor(params.pYesBps)));
  const totalFeeMicro = minBigInt((params.fillLots * pYes * totalFeeBps) / 100n, I64_MAX_BIG);
  const baseFee = minBigInt(
    (params.fillLots * pYes * BigInt(effBaseBps)) / 100n,
    totalFeeMicro
  );
  const rebBps = params.isAtomicMerge
    ? 0n
    : params.baseMakerRebateBps < 0
    ? BigInt(Math.abs(Math.floor(params.baseMakerRebateBps)))
    : 0n;
  const baseRebate = minBigInt((params.fillLots * pYes * rebBps) / 100n, baseFee);
  const surcharge = saturatingSubU64(totalFeeMicro, baseFee);
  const { makerLpRebateMicro: toxicReb, protocolFeeMicro: toxicProt } =
    surcharge > 0n
      ? computeToxicSurchargeSplit(surcharge)
      : { makerLpRebateMicro: 0n, protocolFeeMicro: 0n };
  return {
    totalFeeMicro,
    makerRebateMicro: baseRebate + toxicReb,
    protocolFeeMicro: baseFee - baseRebate + toxicProt,
    effectiveBaseBps: effBaseBps,
    toxicSurchargeBps,
  };
}

/**
 * Invention #3B zero-sum OI/skew Perp CLOB taker fee schedule:
 * - OI-reducing (`postOi < preOi`): `0 bps`
 * - OI-increasing (`postOi > preOi`): `base + min(base/2, 5)`
 * - OI-neutral (`postOi === preOi`): `base`
 */
export function computePerpClobTakerFeeBps(
  baseTakerFeeBps: number,
  preOiLots: bigint,
  postOiLots: bigint
): number {
  const base = Math.max(0, Math.floor(baseTakerFeeBps));
  if (postOiLots < preOiLots) return 0;
  if (postOiLots > preOiLots) return base + Math.min(Math.floor(base / 2), 5);
  return base;
}

/**
 * Pure bigint SipHash-2-4 cashback lottery roll (`0..9_999` bps).
 * Bit-for-bit identical to `meridian_core::hybrid_router::compute_cashback_roll_bps`.
 */
export function computeCashbackRollBps(
  vrfSig64: Uint8Array,
  takerPrefix: bigint,
  ordIdx: number
): number {
  if (vrfSig64.byteLength < 64) {
    throw new Error(`vrfSig64 must be at least 64 bytes, got ${vrfSig64.byteLength}`);
  }
  const MASK = (1n << 64n) - 1n;
  const rotl64 = (x: bigint, r: bigint): bigint => ((x << r) | (x >> (64n - r))) & MASK;
  const view = new DataView(vrfSig64.buffer, vrfSig64.byteOffset, vrfSig64.byteLength);
  const k0 = view.getBigUint64(0, true);
  const k1 = view.getBigUint64(8, true);

  let v0 = (0x736f_6d65_7073_6575n ^ k0) & MASK;
  let v1 = (0x646f_7261_6e64_6f6dn ^ k1) & MASK;
  let v2 = (0x6c79_6765_6e65_7261n ^ k0) & MASK;
  let v3 = (0x7465_6462_7974_6573n ^ k1) & MASK;

  const sipround = (): void => {
    v0 = (v0 + v1) & MASK;
    v1 = rotl64(v1, 13n) ^ v0;
    v0 = rotl64(v0, 32n);
    v2 = (v2 + v3) & MASK;
    v3 = rotl64(v3, 16n) ^ v2;
    v0 = (v0 + v3) & MASK;
    v3 = rotl64(v3, 21n) ^ v0;
    v2 = (v2 + v1) & MASK;
    v1 = rotl64(v1, 17n) ^ v2;
    v2 = rotl64(v2, 32n);
  };

  const blocks: bigint[] = [];
  for (let i = 0; i < 6; i += 1) {
    blocks.push(view.getBigUint64(16 + i * 8, true));
  }
  blocks.push(BigInt.asUintN(64, takerPrefix));
  blocks.push((57n << 56n) | BigInt(ordIdx & 0xff));

  for (const m of blocks) {
    v3 = (v3 ^ m) & MASK;
    sipround();
    sipround();
    v0 = (v0 ^ m) & MASK;
  }
  v2 = (v2 ^ 0xffn) & MASK;
  sipround();
  sipround();
  sipround();
  sipround();

  const hash = (v0 ^ v1 ^ v2 ^ v3) & MASK;
  return Number(hash % 10_000n);
}

// ============================================================================
// STAGE 2 OPTIONS, STRUCTURED PAYOFF, OP-AMM/RFQ, FAIR-GENESIS & MTUVE MATH
// ============================================================================

export const BGK_BETA_Q64 = 10_747_020_489_900_000_000n;
export const SVI_W_MIN_Q64 = 1_000_000_000n;
export const VIRTUAL_SHARES = 1_000_000n;
export const VIRTUAL_ASSETS = 1_000_000n;
export const MTUVE_MAX_EXIT_HAIRCUT_BPS = 9_500;
export const MTUVE_GATE_QUEUE_HALVING_BPS = 2_000;
export const MTUVE_GATE_IV_HALVING_BPS = 8_000;

export interface SviParamsQ64 {
  a: bigint;
  b: bigint;
  rho: bigint;
  m: bigint;
  sigma: bigint;
}

export interface DimlessGreeksQ64 {
  iv: bigint;
  callPctS: bigint;
  putPctS: bigint;
  deltaCall: bigint;
  deltaPut: bigint;
  gammaS: bigint;
  vegaPctS: bigint;
  thetaCallPctS: bigint;
  thetaPutPctS: bigint;
  digitalCall: bigint;
  digitalPut: bigint;
  digitalDeltaS: bigint;
  digitalGammaS2: bigint;
  digitalVega: bigint;
}

/** Signed `e^x` in `Q64.64` matching `meridian_math::options::exp_signed_fast_q64`. */
export function expSignedQ64(xQ64: bigint): bigint {
  if (xQ64 === 0n) return ONE_Q64;
  if (xQ64 < -(62n << 64n)) return 0n;
  if (xQ64 > (40n << 64n)) return I128_MAX;

  const isNeg = xQ64 < 0n;
  const w = isNeg ? -xQ64 : xQ64;
  const k = w / LN2_Q64;
  const r = w - k * LN2_Q64;

  // Taylor series for exp(-r) if negative, exp(+r) if positive.
  let acc = EXP_C_Q64[16]!;
  if (isNeg) {
    for (let j = 15; j >= 0; j -= 1) {
      acc = EXP_C_Q64[j]! - mulQ64Nearest(r, acc);
    }
    if (k >= 64n) return 0n;
    if (k === 0n) return acc;
    const halfBit = 1n << (k - 1n);
    return (acc + halfBit) >> k;
  }
  for (let j = 15; j >= 0; j -= 1) {
    acc = EXP_C_Q64[j]! + mulQ64Nearest(r, acc);
  }
  const shifted = acc << k;
  return shifted > I128_MAX ? I128_MAX : shifted;
}

/** Evaluate SVI total variance `w(k) = a + b*(rho*(k-m) + sqrt((k-m)^2 + sigma^2))` in `Q64.64`. */
export function sviTotalVarianceQ64(kLogMnyQ64: bigint, params: SviParamsQ64): bigint {
  const dk = kLogMnyQ64 - params.m;
  const dk2 = mulQ64Nearest(dk, dk);
  const sig2 = mulQ64Nearest(params.sigma, params.sigma);
  const inner = dk2 + sig2;
  const rad = inner <= 0n ? 0n : sqrtQ64Floor(inner);
  const rhoDk = mulQ64Nearest(params.rho, dk);
  const w = params.a + mulQ64Nearest(params.b, rhoDk + rad);
  return w < SVI_W_MIN_Q64 ? SVI_W_MIN_Q64 : w;
}

/** Pure-integer dimensionless `Q64.64` Black-Scholes + SVI pricer & all analytical Greeks. */
export function evalBsSviDimlessQ64(params: {
  kOverSQ64: bigint;
  tauQ64: bigint;
  rQ64: bigint;
  qQ64: bigint;
  svi: SviParamsQ64;
}): DimlessGreeksQ64 | null {
  const { kOverSQ64, tauQ64, rQ64, qQ64, svi } = params;
  if (kOverSQ64 <= 0n || tauQ64 <= 0n) return null;

  const dfR = expSignedQ64(-mulQ64Nearest(rQ64, tauQ64));
  const dfQ = expSignedQ64(-mulQ64Nearest(qQ64, tauQ64));
  const lnKOverS = lnQ64(kOverSQ64);

  const carryTau = mulQ64Nearest(rQ64 - qQ64, tauQ64);
  const kLogMny = lnKOverS - carryTau;
  const lnFOverK = -kLogMny;

  const w = sviTotalVarianceQ64(kLogMny, svi);
  const nu = sqrtQ64Floor(w);
  const sqrtTau = sqrtQ64Floor(tauQ64);
  if (nu <= 0n || sqrtTau <= 0n) return null;

  const invNu = divQ64Floor(ONE_Q64, nu);
  const invSqrtTau = divQ64Floor(ONE_Q64, sqrtTau);
  const sigma = mulQ64Nearest(nu, invSqrtTau);
  const invSigma = mulQ64Nearest(sqrtTau, invNu);

  const d1 = mulQ64Nearest(lnFOverK + (w >> 1n), invNu);
  const d2 = d1 - nu;

  const phi1 = normalPdfQ64(d1);
  const cdfPos1 = normalCdfQ64(d1);
  const cdfNeg1 = ONE_Q64 - cdfPos1;
  const phi2 = normalPdfQ64(d2);
  const cdfPos2 = normalCdfQ64(d2);
  const cdfNeg2 = ONE_Q64 - cdfPos2;

  const kNormDfR = mulQ64Nearest(kOverSQ64, dfR);
  const dfQCdfPos1 = mulQ64Nearest(dfQ, cdfPos1);
  const dfQCdfNeg1 = mulQ64Nearest(dfQ, cdfNeg1);

  const callPctS = maxBigInt(dfQCdfPos1 - mulQ64Nearest(kNormDfR, cdfPos2), 0n);
  const putPctS = maxBigInt(mulQ64Nearest(kNormDfR, cdfNeg2) - dfQCdfNeg1, 0n);

  const dfQPhi1 = mulQ64Nearest(dfQ, phi1);
  const diffTerm = mulQ64Nearest(dfQPhi1, mulQ64Nearest(sigma, invSqrtTau >> 1n));
  const rKNormDfR = mulQ64Nearest(rQ64, kNormDfR);
  const qDfQ = mulQ64Nearest(qQ64, dfQ);

  const dfRPhi2 = mulQ64Nearest(dfR, phi2);
  const digitalDeltaS = mulQ64Nearest(dfRPhi2, invNu);

  return {
    iv: sigma,
    callPctS,
    putPctS,
    deltaCall: dfQCdfPos1,
    deltaPut: -dfQCdfNeg1,
    gammaS: mulQ64Nearest(dfQPhi1, invNu),
    vegaPctS: mulQ64Nearest(dfQPhi1, sqrtTau),
    thetaCallPctS: -diffTerm - mulQ64Nearest(rKNormDfR, cdfPos2) + mulQ64Nearest(qDfQ, cdfPos1),
    thetaPutPctS: -diffTerm + mulQ64Nearest(rKNormDfR, cdfNeg2) - mulQ64Nearest(qDfQ, cdfNeg1),
    digitalCall: mulQ64Nearest(dfR, cdfPos2),
    digitalPut: mulQ64Nearest(dfR, cdfNeg2),
    digitalDeltaS,
    digitalGammaS2: -mulQ64Nearest(mulQ64Nearest(digitalDeltaS, d1), invNu),
    digitalVega: -mulQ64Nearest(mulQ64Nearest(dfRPhi2, d1), invSigma),
  };
}

function evalBsVanillaPutDimlessQ64(
  kOverSQ64: bigint,
  tauQ64: bigint,
  rQ64: bigint,
  qQ64: bigint,
  sigmaQ64: bigint
): { pricePctSQ64: bigint; deltaQ64: bigint } | null {
  const sqrtTau = sqrtQ64Floor(tauQ64);
  if (sqrtTau <= 0n) return null;
  const nu = mulQ64Nearest(sigmaQ64, sqrtTau);
  if (nu <= 0n) return null;
  const invNu = divQ64Floor(ONE_Q64, nu);
  const dfR = expSignedQ64(-mulQ64Nearest(rQ64, tauQ64));
  const dfQ = expSignedQ64(-mulQ64Nearest(qQ64, tauQ64));
  const lnKOverS = lnQ64(kOverSQ64);

  const carryTau = mulQ64Nearest(rQ64 - qQ64, tauQ64);
  const lnFOverK = carryTau - lnKOverS;
  const w = mulQ64Nearest(nu, nu);
  const d1 = mulQ64Nearest(lnFOverK + (w >> 1n), invNu);
  const d2 = d1 - nu;

  const cdfNeg1 = ONE_Q64 - normalCdfQ64(d1);
  const cdfNeg2 = ONE_Q64 - normalCdfQ64(d2);
  const kDfR = mulQ64Nearest(kOverSQ64, dfR);
  const dfQCdfNeg1 = mulQ64Nearest(dfQ, cdfNeg1);
  return {
    pricePctSQ64: maxBigInt(mulQ64Nearest(kDfR, cdfNeg2) - dfQCdfNeg1, 0n),
    deltaQ64: -dfQCdfNeg1,
  };
}

/**
 * Pure-integer Reiner-Rubinstein Down-and-In Put pricer with BGK discrete barrier adjustment
 * (`meridian_math::options::eval_barrier_di_put_dimless_q64`).
 */
export function evalBarrierDiPutDimlessQ64(params: {
  kOverSQ64: bigint;
  hOverSQ64: bigint;
  tauQ64: bigint;
  rQ64: bigint;
  qQ64: bigint;
  sigmaQ64: bigint;
  dtObsQ64: bigint;
}): { pricePctSQ64: bigint; deltaQ64: bigint } | null {
  const { kOverSQ64, hOverSQ64, tauQ64, rQ64, qQ64, sigmaQ64, dtObsQ64 } = params;
  if (kOverSQ64 <= 0n || hOverSQ64 <= 0n || tauQ64 <= 0n || sigmaQ64 <= 0n || dtObsQ64 < 0n) {
    return null;
  }
  if (hOverSQ64 >= ONE_Q64 || kOverSQ64 <= hOverSQ64) {
    return evalBsVanillaPutDimlessQ64(kOverSQ64, tauQ64, rQ64, qQ64, sigmaQ64);
  }

  const sqrtTau = sqrtQ64Floor(tauQ64);
  const nu = mulQ64Nearest(sigmaQ64, sqrtTau);
  if (nu <= 0n) return null;
  const invNu = divQ64Floor(ONE_Q64, nu);

  let hEffOverS = hOverSQ64;
  if (dtObsQ64 > 0n) {
    const sqrtDt = sqrtQ64Floor(dtObsQ64);
    const shift = mulQ64Nearest(mulQ64Nearest(BGK_BETA_Q64, sigmaQ64), sqrtDt);
    hEffOverS = mulQ64Nearest(hOverSQ64, expSignedQ64(-shift));
  }
  if (hEffOverS >= ONE_Q64 || kOverSQ64 <= hEffOverS) {
    return evalBsVanillaPutDimlessQ64(kOverSQ64, tauQ64, rQ64, qQ64, sigmaQ64);
  }

  const dfR = expSignedQ64(-mulQ64Nearest(rQ64, tauQ64));
  const dfQ = expSignedQ64(-mulQ64Nearest(qQ64, tauQ64));
  const sigma2 = mulQ64Nearest(sigmaQ64, sigmaQ64);
  if (sigma2 <= 0n) return null;
  const lambda = HALF_Q64 + mulQ64Nearest(rQ64 - qQ64, divQ64Floor(ONE_Q64, sigma2));
  const lamNu = mulQ64Nearest(lambda, nu);
  const twoLam = lambda + lambda;
  const twoLamM2 = twoLam - (2n << 64n);

  const lnHOverS = lnQ64(hEffOverS);
  const lnKOverS = lnQ64(kOverSQ64);
  const twoLnHOverS = lnHOverS + lnHOverS;
  const lnH2OverSk = twoLnHOverS - lnKOverS;

  const zHs = mulQ64Nearest(lnHOverS, invNu);
  const x1 = lamNu - zHs;
  const y1 = zHs + lamNu;
  const y = mulQ64Nearest(lnH2OverSk, invNu) + lamNu;

  const a1 = mulQ64Nearest(twoLam, lnHOverS);
  const a2 = a1 - twoLnHOverS;

  const phiNx1 = normalPdfQ64(-x1);
  const cdfNx1 = normalCdfQ64(-x1);
  const phiNx1Nu = normalPdfQ64(-x1 + nu);
  const cdfNx1Nu = normalCdfQ64(-x1 + nu);

  const expA1 = expSignedQ64(a1);
  const expA2 = expSignedQ64(a2);
  const yMNu = y - nu;
  const y1MNu = y1 - nu;

  const sphiYA1 = mulQ64Nearest(expA1, normalPdfQ64(y));
  const scdfYA1 = mulQ64Nearest(expA1, normalCdfQ64(y));
  const scdfY1A1 = mulQ64Nearest(expA1, normalCdfQ64(y1));

  const sphiYnuA2 = mulQ64Nearest(expA2, normalPdfQ64(yMNu));
  const scdfYnuA2 = mulQ64Nearest(expA2, normalCdfQ64(yMNu));
  const scdfY1nuA2 = mulQ64Nearest(expA2, normalCdfQ64(y1MNu));

  const kDfR = mulQ64Nearest(kOverSQ64, dfR);
  const diffCdfA1 = scdfYA1 - scdfY1A1;
  const diffCdfA2 = scdfYnuA2 - scdfY1nuA2;

  const negDfQCdfNx1 = -mulQ64Nearest(dfQ, cdfNx1);
  const pricePctSQ64 = maxBigInt(
    negDfQCdfNx1 +
      mulQ64Nearest(kDfR, cdfNx1Nu) +
      mulQ64Nearest(dfQ, diffCdfA1) -
      mulQ64Nearest(kDfR, diffCdfA2),
    0n
  );

  const d2Part = mulQ64Nearest(dfQ, mulQ64Nearest(ONE_Q64 - twoLam, diffCdfA1));
  const d3Part = mulQ64Nearest(kDfR, mulQ64Nearest(twoLamM2, diffCdfA2));
  const dfQInvNu = mulQ64Nearest(dfQ, invNu);
  const kDfRInvNu = mulQ64Nearest(kDfR, invNu);
  const d4Part = mulQ64Nearest(dfQInvNu, (phiNx1 << 1n) - sphiYA1);
  const d5Part = -mulQ64Nearest(kDfRInvNu, (phiNx1Nu << 1n) - sphiYnuA2);

  return {
    pricePctSQ64,
    deltaQ64: negDfQCdfNx1 + d2Part + d3Part + d4Part + d5Part,
  };
}

export interface StructuredPayoffPoint {
  spotMicro: bigint;
  payoutPerShareMicro: bigint;
  roiBps: number;
}

/**
 * Deterministic Structured Note expiry payoff curve generator for Terminal Payoff Scrubber
 * across `mBASIS-SOL (0)`, `SOL Autocallable (1)`, and `SOL Covered Call (2)`.
 */
export function previewStructuredPayoffCurve(params: {
  templateKind: number;
  spotGridMicro: readonly bigint[];
  strikePriceMicro: bigint;
  barrierKiMicro?: bigint;
  couponBps?: number;
  obsCount?: number;
  principalPerShareMicro?: bigint;
  knockInTriggered?: boolean;
}): StructuredPayoffPoint[] {
  const par = params.principalPerShareMicro ?? 1_000_000n;
  const couponBps = BigInt(params.couponBps ?? 0);
  const obsCount = BigInt(Math.max(1, params.obsCount ?? 1));
  const barrier = params.barrierKiMicro ?? 0n;

  return params.spotGridMicro.map((spot) => {
    let payout = par;
    if (params.templateKind === NoteTemplateKind.MbasisSol) {
      // Delta-neutral basis vault: principal + accrued coupon yield
      payout = par + (par * couponBps) / BPS_SCALE;
    } else if (params.templateKind === NoteTemplateKind.SolAutocallable) {
      const kiHit = Boolean(params.knockInTriggered) || (barrier > 0n && spot <= barrier);
      if (spot >= params.strikePriceMicro) {
        payout = par + (par * couponBps * obsCount) / BPS_SCALE;
      } else if (!kiHit) {
        payout = par + (par * couponBps) / BPS_SCALE;
      } else {
        payout = params.strikePriceMicro > 0n ? (par * spot) / params.strikePriceMicro : par;
      }
    } else if (params.templateKind === NoteTemplateKind.SolCoveredCall) {
      const premium = (par * couponBps) / BPS_SCALE;
      if (params.strikePriceMicro > 0n && spot >= params.strikePriceMicro) {
        payout = par + premium;
      } else if (params.strikePriceMicro > 0n) {
        payout = (par * spot) / params.strikePriceMicro + premium;
      }
    }
    const roiBps = par > 0n ? Number(((payout - par) * BPS_SCALE) / par) : 0;
    return { spotMicro: spot, payoutPerShareMicro: payout, roiBps };
  });
}

/** Best-execution spread selector (`EXEC_SOURCE_MAKER_RFQ` iff strictly tighter than OP-AMM). */
export function compareQuoteSpread(
  rfqSpreadMicro: bigint,
  opAmmSpreadMicro: bigint
): { execSource: number; winningSpreadMicro: bigint; rfqSavedMicro: bigint } {
  if (rfqSpreadMicro < opAmmSpreadMicro) {
    return {
      execSource: EXEC_SOURCE_MAKER_RFQ,
      winningSpreadMicro: rfqSpreadMicro,
      rfqSavedMicro: opAmmSpreadMicro - rfqSpreadMicro,
    };
  }
  return {
    execSource: EXEC_SOURCE_OP_AMM,
    winningSpreadMicro: opAmmSpreadMicro,
    rfqSavedMicro: 0n,
  };
}

// ============================================================================
// FAIR-GENESIS AUCTION GRID, COMMIT HASH, SUM-TREE MERKLE & ANTI-FLIP SKIM
// ============================================================================

function u32LeBuf(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, true);
  return out;
}

function u64LeBuf(val: bigint): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, val, true);
  return out;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

const mathTextEnc = new TextEncoder();

/** Initialize canonical 128-bucket geometric price grid (`stepBps` default `250 bps = +2.5%`). */
export function initBucketTickGrid(
  floorPriceMicro: bigint,
  stepBps = GENESIS_BUCKET_STEP_BPS
): bigint[] {
  const ticks: bigint[] = new Array(GENESIS_NUM_BUCKETS);
  let px = floorPriceMicro > 1n ? floorPriceMicro : 1n;
  const stepFactor = 10_000n + BigInt(stepBps);
  for (let b = 0; b < GENESIS_NUM_BUCKETS; b += 1) {
    ticks[b] = px;
    const prod = px * stepFactor;
    const nextPx = (prod + 9_999n) / 10_000n;
    px = nextPx <= px ? px + 1n : nextPx;
  }
  return ticks;
}

/** Map `maxPriceMicro` to highest bucket `0..127` with `tickPrices[b] <= maxPriceMicro`. */
export function findBucketIdx(
  tickPricesMicro: readonly bigint[],
  maxPriceMicro: bigint
): number {
  let best = 0;
  const len = Math.min(tickPricesMicro.length, GENESIS_NUM_BUCKETS);
  for (let b = 0; b < len; b += 1) {
    const t = tickPricesMicro[b]!;
    if (t > 0n && t <= maxPriceMicro) {
      best = b;
    }
  }
  return best;
}

/** Domain-separated SHA-256 Fair-Genesis bid commit hash matching `genesis::compute_bid_commit_hash`. */
export function computeGenesisBidCommitHash(params: {
  auctionPubkey: Uint8Array;
  bidder: Uint8Array;
  bidSeq: number;
  maxPriceMicro: bigint;
  escrowUsdcMicro: bigint;
  salt: Uint8Array;
}): Uint8Array {
  if (params.auctionPubkey.length !== 32) throw new Error("auctionPubkey must be 32 bytes");
  if (params.bidder.length !== 32) throw new Error("bidder must be 32 bytes");
  if (params.salt.length !== 32) throw new Error("salt must be 32 bytes");
  const domain = mathTextEnc.encode(GENESIS_BID_DOMAIN);
  return sha256(
    concatBytes([
      domain,
      params.auctionPubkey,
      params.bidder,
      u32LeBuf(params.bidSeq),
      u64LeBuf(params.maxPriceMicro),
      u64LeBuf(params.escrowUsdcMicro),
      params.salt,
    ])
  );
}

export interface SumTreeLeafInput {
  bidSeq: number;
  bucketIdx: number;
  escrowUsdcMicro: bigint;
  bidCommit: Uint8Array;
}

export interface SumTreeNodeData {
  hash: Uint8Array;
  count: number;
  sumUsdcMicro: bigint;
}

export interface SumTreeProofSibling {
  hash: Uint8Array;
  count: number;
  sumUsdcMicro: bigint;
}

export function sumTreeLeafHash(leaf: SumTreeLeafInput): Uint8Array {
  if (leaf.bidCommit.length !== 32) throw new Error("bidCommit must be 32 bytes");
  return sha256(
    concatBytes([
      mathTextEnc.encode(SUM_LEAF_DOMAIN),
      u32LeBuf(leaf.bidSeq),
      Uint8Array.of(leaf.bucketIdx & 0xff),
      u64LeBuf(leaf.escrowUsdcMicro),
      leaf.bidCommit,
    ])
  );
}

export function sumTreeNodeHash(left: SumTreeNodeData, right: SumTreeNodeData): Uint8Array {
  if (left.hash.length !== 32 || right.hash.length !== 32) {
    throw new Error("SumTree child hashes must be 32 bytes");
  }
  return sha256(
    concatBytes([
      mathTextEnc.encode(SUM_NODE_DOMAIN),
      left.hash,
      u32LeBuf(left.count),
      u64LeBuf(left.sumUsdcMicro),
      right.hash,
      u32LeBuf(right.count),
      u64LeBuf(right.sumUsdcMicro),
    ])
  );
}

/** Sum-Tree Augmented Merkle Tree builder & inclusion proof verifier matching `meridian-structured-core::genesis`. */
export class SumTree {
  readonly root: SumTreeNodeData;
  private readonly levels: SumTreeNodeData[][];

  constructor(leaves: readonly SumTreeLeafInput[]) {
    if (leaves.length === 0) {
      this.root = { hash: new Uint8Array(32), count: 0, sumUsdcMicro: 0n };
      this.levels = [];
      return;
    }
    const base: SumTreeNodeData[] = leaves.map((l) => ({
      hash: sumTreeLeafHash(l),
      count: 1,
      sumUsdcMicro: l.escrowUsdcMicro,
    }));
    this.levels = [base];
    let cur = base;
    while (cur.length > 1) {
      const next: SumTreeNodeData[] = [];
      for (let i = 0; i < cur.length; i += 2) {
        const left = cur[i]!;
        const right = cur[i + 1] ?? { hash: new Uint8Array(32), count: 0, sumUsdcMicro: 0n };
        next.push({
          hash: sumTreeNodeHash(left, right),
          count: left.count + right.count,
          sumUsdcMicro: left.sumUsdcMicro + right.sumUsdcMicro,
        });
      }
      this.levels.push(next);
      cur = next;
    }
    this.root = cur[0]!;
  }

  getProof(leafIndex: number): SumTreeProofSibling[] {
    if (leafIndex < 0 || this.levels.length === 0 || leafIndex >= this.levels[0]!.length) {
      throw new Error(`Leaf index ${leafIndex} out of bounds`);
    }
    const siblings: SumTreeProofSibling[] = [];
    let idx = leafIndex;
    for (let lvl = 0; lvl < this.levels.length - 1; lvl += 1) {
      const row = this.levels[lvl]!;
      const sibIdx = idx ^ 1;
      const sib = row[sibIdx] ?? { hash: new Uint8Array(32), count: 0, sumUsdcMicro: 0n };
      siblings.push({ hash: sib.hash, count: sib.count, sumUsdcMicro: sib.sumUsdcMicro });
      idx >>= 1;
    }
    return siblings;
  }

  static verifyInclusion(params: {
    rootHash: Uint8Array;
    rootCount: number;
    rootSumUsdcMicro: bigint;
    leaf: SumTreeLeafInput;
    leafIndex: number;
    siblings: readonly SumTreeProofSibling[];
  }): boolean {
    let cur: SumTreeNodeData = {
      hash: sumTreeLeafHash(params.leaf),
      count: 1,
      sumUsdcMicro: params.leaf.escrowUsdcMicro,
    };
    let idx = params.leafIndex;
    for (const sib of params.siblings) {
      cur = {
        hash: (idx & 1) === 0 ? sumTreeNodeHash(cur, sib) : sumTreeNodeHash(sib, cur),
        count: cur.count + sib.count,
        sumUsdcMicro: cur.sumUsdcMicro + sib.sumUsdcMicro,
      };
      idx >>= 1;
    }
    if (cur.count !== params.rootCount || cur.sumUsdcMicro !== params.rootSumUsdcMicro) {
      return false;
    }
    if (cur.hash.length !== params.rootHash.length) return false;
    for (let i = 0; i < 32; i += 1) {
      if (cur.hash[i] !== params.rootHash[i]) return false;
    }
    return true;
  }
}

export const verifySumTreeInclusion = SumTree.verifyInclusion;

/**
 * Progressive profit-only anti-flip POL skim preview (`0%` at/below `1.0x`, `20%` on `(1.0x..1.5x]`, `65%` above `1.5x`).
 */
export function computeProfitOnlySkimMicro(
  grossProceedsMicro: bigint,
  costBasisMicro: bigint,
  skimTier1Bps = 2_000,
  skimTier2Bps = 6_500
): bigint {
  if (grossProceedsMicro <= costBasisMicro || costBasisMicro === 0n) {
    return 0n;
  }
  const tier1Cap = (costBasisMicro * 15_000n) / 10_000n;
  const tier1Profit = minBigInt(grossProceedsMicro, tier1Cap) - costBasisMicro;
  const tier2Profit = grossProceedsMicro > tier1Cap ? grossProceedsMicro - tier1Cap : 0n;
  const skim1 = (tier1Profit * BigInt(skimTier1Bps)) / 10_000n;
  const skim2 = (tier2Profit * BigInt(skimTier2Bps)) / 10_000n;
  return skim1 + skim2;
}

export interface MtUveWithdrawPreview {
  withdrawableNavMicro: bigint;
  utilizationBps: number;
  queueRatioBps: number;
  utilPenaltyBps: number;
  queuePenaltyBps: number;
  ivAddonBps: number;
  stressAddonBps: number;
  haircutBps: number;
  effectiveEpochCapBps: number;
  grossAssetsMicro: bigint;
  haircutMicro: bigint;
  netPayoutMicro: bigint;
}

/**
 * Stage 2 MtUVE quadratic utilization & queue-haircut preview matching `stage2_clearing::compute_tranche_withdraw_quote_and_haircut`.
 */
export function previewTrancheWithdrawMtUVE(params: {
  vault: Pick<
    TrancheVaultStateData,
    | "realizedEquityMicro"
    | "pendingLossReserveMicro"
    | "lockedExposureMicro"
    | "totalShares"
    | "queuedSharesTotal"
    | "baseExitFeeBps"
    | "utilKinkBps"
    | "maxUtilHaircutBps"
    | "queueKinkBps"
    | "maxQueueHaircutBps"
    | "ivCatalystAddonBps"
    | "stressAddonBps"
    | "endogenousGroupIvBps"
    | "inStressMode"
    | "maxEpochOutflowBps"
  >;
  shares: bigint;
}): MtUveWithdrawPreview {
  const { vault, shares } = params;
  const eq = vault.realizedEquityMicro > 0n ? vault.realizedEquityMicro : 0n;
  const withdrawableNavMicro = eq > vault.pendingLossReserveMicro ? eq - vault.pendingLossReserveMicro : 0n;

  const totalShares = vault.totalShares;
  const queueRatioBps =
    totalShares > 0n
      ? Number(minBigInt((vault.queuedSharesTotal * BPS_SCALE) / totalShares, BPS_SCALE))
      : 0;

  const gateHalved =
    queueRatioBps > MTUVE_GATE_QUEUE_HALVING_BPS ||
    vault.endogenousGroupIvBps > MTUVE_GATE_IV_HALVING_BPS;
  const effectiveEpochCapBps = gateHalved
    ? Math.floor(vault.maxEpochOutflowBps / 2)
    : vault.maxEpochOutflowBps;

  const grossAssetsMicro =
    shares > 0n
      ? (shares * (withdrawableNavMicro + VIRTUAL_ASSETS)) / (totalShares + VIRTUAL_SHARES)
      : 0n;

  const utilizationBps =
    withdrawableNavMicro === 0n
      ? vault.lockedExposureMicro > 0n
        ? 10_000
        : 0
      : Number(minBigInt((vault.lockedExposureMicro * BPS_SCALE) / withdrawableNavMicro, BPS_SCALE));

  let utilPenaltyBps = 0;
  if (utilizationBps > vault.utilKinkBps && vault.utilKinkBps < 10_000) {
    const num = BigInt(utilizationBps - vault.utilKinkBps);
    const den = BigInt(10_000 - vault.utilKinkBps);
    utilPenaltyBps = Number((num * num * BigInt(vault.maxUtilHaircutBps)) / (den * den));
  }

  let queuePenaltyBps = 0;
  if (queueRatioBps > vault.queueKinkBps && vault.queueKinkBps < 10_000) {
    const num = BigInt(queueRatioBps - vault.queueKinkBps);
    const den = BigInt(10_000 - vault.queueKinkBps);
    queuePenaltyBps = Number((num * num * BigInt(vault.maxQueueHaircutBps)) / (den * den));
  }

  const ivAddonBps =
    vault.endogenousGroupIvBps > MTUVE_GATE_IV_HALVING_BPS ? vault.ivCatalystAddonBps : 0;
  const stressAddonBps = vault.inStressMode ? vault.stressAddonBps : 0;

  const rawHaircutBps =
    vault.baseExitFeeBps + utilPenaltyBps + queuePenaltyBps + ivAddonBps + stressAddonBps;
  const haircutBps = Math.min(rawHaircutBps, MTUVE_MAX_EXIT_HAIRCUT_BPS);
  const haircutMicro = (grossAssetsMicro * BigInt(haircutBps)) / BPS_SCALE;
  const netPayoutMicro = grossAssetsMicro - haircutMicro;

  return {
    withdrawableNavMicro,
    utilizationBps,
    queueRatioBps,
    utilPenaltyBps,
    queuePenaltyBps,
    ivAddonBps,
    stressAddonBps,
    haircutBps,
    effectiveEpochCapBps,
    grossAssetsMicro,
    haircutMicro,
    netPayoutMicro,
  };
}
