import {
  ONE_Q64,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
  SLAB_MAX_TICKS,
  TIF_IMMEDIATE_OR_CANCEL,
  ammEffectiveAskPriceQ64,
  ammEffectiveBidPriceQ64,
  bpsToQ64,
  clampBigInt,
  computeOrOracleScoreZQ64,
  normalPdfCdfQ64,
  q64ToBpsFloor,
  type ExecuteHybridTradeArgs,
  type PlaceMakerOrderArgs,
} from "@meridian/sdk";

export interface QuoterRiskParams {
  /** Risk-aversion parameter gamma in Probit Avellaneda-Stoikov reservation score */
  gammaProbit: number;
  /** Perp inventory skew sensitivity (ticks per lot-variance unit) */
  gammaPerp: number;
  /** Default annualized spot volatility (e.g. 0.75 = 75% ann. vol) */
  annualVol: number;
  /** Score diffusion variance proxy for horizon invariance */
  scoreVolSq: number;
  /** Base Probit half-spread in z-score units (e.g. 0.025 ~= 100 bps around p=0.50) */
  baseProbitHalfSpread: number;
  /** Symmetric Perp ladder offsets in basis points (positive integers) */
  perpLadderBps: readonly number[];
  /** Minimum integer tick spacing per Perp ladder level when 1 tick > bps offset */
  perpMinTicks: readonly number[];
  /** Base quote size per level on LinearPerp markets */
  perpLevelSizes: readonly bigint[];
  /** Per-order USD notional cap on LinearPerp quotes so high-priced contracts (BTC) scale safely within margin */
  maxPerpLevelNotionalUsd: number;
  /** Symmetric BinaryOutcome ladder offsets in basis points (positive integers, mapped into Probit z-space) */
  binaryLadderBps?: readonly number[];
  /** Base quote size per level on BinaryOutcome markets */
  binaryLevelSizes: readonly bigint[];
  /** Minimum binary quote price in canonical YES bps */
  minProbBps: number;
  /** Maximum binary quote price in canonical YES bps */
  maxProbBps: number;
  /** Maximum inventory position before one-sided quote throttling (lots) */
  maxInventoryLots: bigint;
  /** Gate 3.8 Invention #3A: Enable optional `ORDER_FLAG_RPI` inside-spread retail quotes */
  enableRpiQuotes?: boolean;
  /** Price improvement inside public L1 for Binary RPI quotes (bps) */
  rpiBinaryImproveBps?: number;
  /** Price improvement inside public L1 for Perp RPI quotes (ticks) */
  rpiPerpImproveTicks?: number;
  /** Lot size for optional Binary RPI inside-spread quotes */
  rpiBinaryQtyLots?: bigint;
  /** Lot size for optional Perp RPI inside-spread quotes */
  rpiPerpQtyLots?: bigint;
}

export const DEFAULT_QUOTER_PARAMS: QuoterRiskParams = {
  gammaProbit: 0.000015,
  gammaPerp: 0.015,
  annualVol: 0.75,
  scoreVolSq: 1.0,
  baseProbitHalfSpread: 0.022,
  perpLadderBps: [2, 5, 9, 14, 20, 28, 38, 50, 65, 85, 110, 140, 180, 230],
  perpMinTicks: [2, 4, 6, 9, 12, 16, 20, 25, 31, 38, 46, 55, 66, 80],
  perpLevelSizes: [10n, 15n, 20n, 26n, 32n, 40n, 50n, 60n, 72n, 85n, 100n, 118n, 138n, 160n],
  maxPerpLevelNotionalUsd: 120_000,
  binaryLadderBps: [14, 24, 36, 50, 66, 84, 104, 126, 150, 174, 198, 220],
  binaryLevelSizes: [40n, 60n, 85n, 110n, 140n, 180n, 220n, 260n, 300n, 350n, 400n, 450n],
  minProbBps: 100,
  maxProbBps: 9_900,
  maxInventoryLots: 10_000n,
  enableRpiQuotes: false,
  rpiBinaryImproveBps: 5,
  rpiPerpImproveTicks: 1,
  rpiBinaryQtyLots: 50n,
  rpiPerpQtyLots: 10n,
};

export interface BinaryQuoteLevelPreview {
  level: number;
  bidYesBps: number;
  askYesBps: number;
  syntheticNoPriceBps: number;
  bidQtyLots: bigint;
  askQtyLots: bigint;
}

export interface BinaryQuotePlan {
  fairScoreZQ64: bigint;
  reservationScoreZQ64: bigint;
  fairProbBps: number;
  reservationProbBps: number;
  deltaPerYesLot: number;
  levels: BinaryQuoteLevelPreview[];
  posts: PlaceMakerOrderArgs[];
  optionalAmmArbTake: ExecuteHybridTradeArgs | null;
}

export interface PerpMarginBudgetParams {
  /** Available free initial-margin headroom (micro-USDC) allocated to this perp market */
  availableMarginMicroUsdc: bigint;
  /** Safety utilization factor in bps (default 8_000 = 80% of allocated headroom) */
  utilizationBps?: number;
  /** Market on-chain depth EMA (`dEffMicroUsdc`) for Anti-JELLY convex multiplier parity */
  dEffMicroUsdc?: bigint;
  /** Market current open interest lots */
  openInterestLots?: bigint;
  /** Risk group initial margin radius in bps (default 500 = 5%) */
  groupInitRadiusBps?: number;
  /** Equation op (`0` standard, `1..3` ratio/spread/product, `4` prob-weighted, `5` funding EMA) */
  eqOp?: number;
  /** True for pre-graduation isolated Micro-Slab (`20%` IM floor) */
  isMicroSlab?: boolean;
  /** Funding swap par micro-USDC (`eqOp === 5`, default $100) */
  fundingParMicroUsdc?: bigint;
  /** Funding swap 100% APR unit micro-USDC (`eqOp === 5`, default $100) */
  fundingUnit100PctMicroUsdc?: bigint;
  /** Underlying spot micro-USDC for `eqOp === 4` short-corner `s_max` */
  underlyingSpotMicroUsdc?: bigint;
  /** Enforce exact on-chain `is_perp_price_within_band_at_mark` collar (default true when `marginBudget` provided) */
  enforcePriceBand?: boolean;
}

export interface PerpQuoteLevelPreview {
  level: number;
  bidGlobalTick: number;
  askGlobalTick: number;
  bidPhysTick: number;
  askPhysTick: number;
  bidPegOffsetI8: number;
  askPegOffsetI8: number;
  bidQtyLots: bigint;
  askQtyLots: bigint;
}

export interface PerpQuotePlan {
  markTick: number;
  effectiveInventoryLots: bigint;
  skewTicks: number;
  levels: PerpQuoteLevelPreview[];
  posts: PlaceMakerOrderArgs[];
  estimatedInitMarginMicroUsdc?: bigint;
}

function bigintIsqrt(n: bigint): bigint {
  if (n <= 0n) return 0n;
  if (n < 4n) return 1n;
  let x = n;
  let y = (x + 1n) >> 1n;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1n;
  }
  return x;
}

/**
 * Exact TypeScript parity with `crates/meridian-math/src/depth_ema.rs::compute_convex_margin_multipliers_bps`
 * returning the Anti-JELLY initial-margin multiplier `psi_init_bps` in `[10_000, 65_535]`.
 */
export function estimateConvexOiMultInitBps(
  posNotionalMicro: bigint,
  oiNotionalMicro: bigint,
  dEffMicro: bigint
): bigint {
  const d = dEffMicro > 0n ? dEffMicro : 1n;
  const n = posNotionalMicro > 0n ? posNotionalMicro : 0n;
  const oi = oiNotionalMicro > 0n ? oiNotionalMicro : 0n;

  const rawRPos = (n * 10_000n) / d;
  const rPosBps = rawRPos > 100_000n ? 100_000n : rawRPos;
  const sqrtRPos = bigintIsqrt(rPosBps * 10_000n);
  const posTermBps = 10_000n + (rPosBps * sqrtRPos) / 10_000n;

  const rawOiMax = (d * 25n) / 10n;
  const oiMax = rawOiMax > 0n ? rawOiMax : 1n;
  const rawROi = (oi * 10_000n) / oiMax;
  const rOiBps = rawROi > 10_000n ? 10_000n : rawROi;
  const rOiSqBps = (rOiBps * rOiBps) / 10_000n;

  const oiInitBps = 10_000n + 3n * rOiSqBps;
  const rawInit = (posTermBps * oiInitBps) / 10_000n;
  if (rawInit < 10_000n) return 10_000n;
  if (rawInit > 65_535n) return 65_535n;
  return rawInit;
}

/**
 * Conservative on-chain SPAN initial-margin requirement estimator for a LinearPerp / EquationPerp /
 * FundingSwap / MicroSlab position (micro-USDC), matching `crates/meridian-core/src/clearing.rs`
 * (`compute_equation_perp_standalone_req_micro` + `evaluate_margin_account_span_health_with_markets`)
 * so MM quotes never breach `0x1772 InsufficientMargin` even when `dEffMicroUsdc == 0`.
 */
export function estimatePerpSideInitMarginMicro(params: {
  effectiveLots: bigint;
  markMicroUsdc: bigint;
  dEffMicroUsdc?: bigint;
  openInterestLots?: bigint;
  groupInitRadiusBps?: number;
  eqOp?: number;
  isMicroSlab?: boolean;
  fundingParMicroUsdc?: bigint;
  fundingUnit100PctMicroUsdc?: bigint;
  underlyingSpotMicroUsdc?: bigint;
}): bigint {
  const absLots = params.effectiveLots < 0n ? -params.effectiveLots : params.effectiveLots;
  if (absLots === 0n) return 0n;

  const markMicro = params.markMicroUsdc > 0n ? params.markMicroUsdc : 1_000_000n;
  const dEff = params.dEffMicroUsdc ?? 0n;
  const oiLots =
    params.openInterestLots !== undefined && params.openInterestLots > absLots
      ? params.openInterestLots
      : absLots;
  const rG = BigInt(Math.max(100, Math.round(params.groupInitRadiusBps ?? 500)));

  const posNotional = absLots * markMicro;
  const oiNotional = oiLots * markMicro;
  const psiInitBps = estimateConvexOiMultInitBps(posNotional, oiNotional, dEff);

  const eqOp = params.eqOp ?? 0;
  let eqReq = 0n;
  if (eqOp === 1 || eqOp === 2 || eqOp === 3) {
    const rEq = clampBigInt(rG * 2n, 200n, 5_000n);
    eqReq = (posNotional * rEq * psiInitBps) / 100_000_000n;
  } else if (eqOp === 4) {
    // EQ_OP_PROB_WEIGHTED: Long = 100% of mark; Short = (s_max - mark) + s_max * r_g * psi
    const longReq = posNotional;
    const rawSpot = params.underlyingSpotMicroUsdc ?? 0n;
    const sMax = rawSpot > markMicro ? rawSpot : markMicro * 2n;
    const binaryCorner = absLots * (sMax - markMicro);
    const spotStress = (absLots * sMax * rG * psiInitBps) / 100_000_000n;
    const shortReq = binaryCorner + spotStress;
    eqReq = longReq > shortReq ? longReq : shortReq;
  } else if (eqOp === 5) {
    // EQ_OP_FUNDING_RATE_EMA: Standalone DV01 par-floor (`25%..50%` IM on max(mark, par, unit))
    const rFund = clampBigInt((rG * 5n) / 2n, 2_500n, 5_000n);
    const parMicro = params.fundingParMicroUsdc && params.fundingParMicroUsdc > 0n
      ? params.fundingParMicroUsdc
      : 100_000_000n;
    const unitMicro = params.fundingUnit100PctMicroUsdc && params.fundingUnit100PctMicroUsdc > 0n
      ? params.fundingUnit100PctMicroUsdc
      : 100_000_000n;
    let refMicro = markMicro;
    if (parMicro > refMicro) refMicro = parMicro;
    if (unitMicro > refMicro) refMicro = unitMicro;
    eqReq = (absLots * refMicro * rFund * psiInitBps) / 100_000_000n;
  }

  let microReq = 0n;
  if (params.isMicroSlab) {
    const microR = rG > 2_000n ? rG : 2_000n;
    microReq = (posNotional * microR * psiInitBps) / 100_000_000n;
  }

  if (eqOp > 0) {
    return microReq > eqReq ? microReq : eqReq;
  }
  if (params.isMicroSlab) {
    return microReq;
  }
  return (posNotional * rG * psiInitBps) / 100_000_000n;
}

/**
 * Binary-search the exact maximum resting lots per side that fits within `budget`
 * (including existing `netPerpLots` inventory and convex Anti-JELLY multiplier growth).
 */
export function computeMaxPerpSideLotsForBudget(params: {
  maxDesiredLots: bigint;
  netPerpLots: bigint;
  markMicroUsdc: bigint;
  budget: PerpMarginBudgetParams;
}): bigint {
  if (params.maxDesiredLots <= 0n) return 0n;
  const avail = params.budget.availableMarginMicroUsdc;
  if (avail <= 0n) return 0n;
  const utilBps = BigInt(Math.max(1_000, Math.min(9_500, Math.round(params.budget.utilizationBps ?? 8_000))));
  const usableBudget = (avail * utilBps) / 10_000n;
  if (usableBudget <= 0n) return 0n;

  const absNet = params.netPerpLots < 0n ? -params.netPerpLots : params.netPerpLots;
  const fits = (sideLots: bigint): boolean => {
    const worstEffLots = absNet + sideLots;
    const req = estimatePerpSideInitMarginMicro({
      effectiveLots: worstEffLots,
      markMicroUsdc: params.markMicroUsdc,
      dEffMicroUsdc: params.budget.dEffMicroUsdc,
      openInterestLots: params.budget.openInterestLots,
      groupInitRadiusBps: params.budget.groupInitRadiusBps,
      eqOp: params.budget.eqOp,
      isMicroSlab: params.budget.isMicroSlab,
      fundingParMicroUsdc: params.budget.fundingParMicroUsdc,
      fundingUnit100PctMicroUsdc: params.budget.fundingUnit100PctMicroUsdc,
      underlyingSpotMicroUsdc: params.budget.underlyingSpotMicroUsdc,
    });
    return req <= usableBudget;
  };

  if (fits(params.maxDesiredLots)) {
    return params.maxDesiredLots;
  }
  if (!fits(1n)) {
    return 0n;
  }

  let lo = 1n;
  let hi = params.maxDesiredLots;
  while (lo < hi) {
    const mid = (lo + hi + 1n) >> 1n;
    if (fits(mid)) {
      lo = mid;
    } else {
      hi = mid - 1n;
    }
  }
  return lo;
}

export interface BinaryDeltaExposureInput {
  marketId: number;
  riskGroupId: number;
  netYesLots: bigint;
  ammScoreZQ64: bigint;
  spotUsd: number;
  tauRemSec: number;
  annualVol?: number;
}

export interface GroupDeltaHedgeResult {
  riskGroupId: number;
  rawOutcomeDeltaPerpEquiv: number;
  targetHedgePerpLots: bigint;
  currentPerpLots: bigint;
  hedgeGapLots: bigint;
}

/**
 * Clamp signed peg offset to `i8` wire bounds (`[-127, 127]`) for `OrderSlot.peg_or_ttl_slots`.
 */
export function clampPegOffsetI8(offset: number): number {
  const rounded = Math.round(offset);
  if (rounded > 127) return 127;
  if (rounded < -127) return -127;
  return rounded;
}

/**
 * Convert a floating-point z-score into clamped `Q64.64` (`[-4, +4]`).
 */
export function floatToScoreQ64(z: number): bigint {
  if (!Number.isFinite(z)) return 0n;
  const clamped = Math.max(-4.0, Math.min(4.0, z));
  const scaled = BigInt(Math.round(clamped * 4_294_967_296)) << 32n;
  return clampBigInt(scaled, -4n * ONE_Q64, 4n * ONE_Q64);
}

/**
 * Convert positive `Q64.64` scalar to JS `number`.
 */
export function q64ToFloat(vQ64: bigint): number {
  const whole = vQ64 >> 64n;
  const frac = Number(vQ64 & ((1n << 64n) - 1n)) / 18_446_744_073_709_551_616;
  return Number(whole) + frac;
}

/**
 * Convert on-chain `MarketState` USD `Q64.64` (`price_micro_usdc << 64` per `oracle.rs:116,159,224`)
 * into whole USD (`$185.00` instead of `185_000_000`).
 */
export function q64MicroUsdcToUsd(vQ64: bigint): number {
  return q64ToFloat(vQ64) / 1_000_000;
}

/**
 * Compute Black-Scholes log-normal digital score:
 * `z = (ln(S_0 / K) - 0.5 * sigma^2 * tau) / (sigma * sqrt(tau))`.
 */
export function computeBlackScholesScoreZ(params: {
  spotUsd: number;
  strikeUsd: number;
  tauRemSec: number;
  annualVol: number;
}): number {
  if (params.spotUsd <= 0 || params.strikeUsd <= 0 || params.annualVol <= 0) {
    return 0;
  }
  const tauYears = Math.max(params.tauRemSec, 60) / (365 * 86_400);
  const sigSqrtTau = Math.max(params.annualVol * Math.sqrt(tauYears), 1e-4);
  const z =
    (Math.log(params.spotUsd / params.strikeUsd) -
      0.5 * params.annualVol * params.annualVol * tauYears) /
    sigSqrtTau;
  return Math.max(-4.0, Math.min(4.0, z));
}

/**
 * Compute Avellaneda-Stoikov Probit reservation score:
 * `z* = z_fair - gamma * q * sigma_score^2 * tau_frac`.
 * Long YES (`q > 0`) shifts `z*` downward (lowers both bid & ask YES probability).
 * Short YES / Long NO (`q < 0`) shifts `z*` upward (raises both bid & ask YES probability).
 */
export function computeProbitReservationScoreQ64(params: {
  zFairQ64: bigint;
  netYesLots: bigint;
  tauFrac: number;
  gammaProbit: number;
  scoreVolSq: number;
}): bigint {
  const zFair = q64ToFloat(params.zFairQ64);
  const qNum = Number(clampBigInt(params.netYesLots, -1_000_000n, 1_000_000n));
  const tauClamped = Math.max(0.01, Math.min(1.0, params.tauFrac));
  const shift = params.gammaProbit * qNum * params.scoreVolSq * tauClamped;
  return floatToScoreQ64(zFair - shift);
}

/**
 * Build two-sided Binary Outcome quotes around the Probit reservation score,
 * using Direct `YES` bids (`side=1, isNo=0`) and `ORDER_FLAG_SYNTHETIC_NO` asks
 * (`side=1, isNo=1, priceBps = 10000 - askYesBps`) matching `meridian-core`'s single-slab involution.
 */
export function computeBinaryQuotes(params: {
  ammScoreZQ64: bigint;
  parametricStrikeQ64: bigint;
  groupSpotQ64?: bigint;
  tauRemSec: number;
  totalDurationSec?: number;
  ammDynamicFeeBps: number;
  netYesLots: bigint;
  externalBestBidBps?: number | null;
  externalBestAskBps?: number | null;
  nextClientOrderId: bigint;
  risk?: QuoterRiskParams;
  enableAmmArbTake?: boolean;
  ammArbEdgeBps?: number;
  /** Gate 3.8 Invention #1: `OR-pm-AMM` exact Rust score & RV parity for parametric binaries */
  orPmAmm?: {
    enabled: boolean;
    sigmaBps: number;
    zOffsetQ64?: bigint;
    comparisonOp?: number;
  };
  /** Gate 3.8 Invention #3A: Emit inside-spread `ORDER_FLAG_RPI` quotes */
  enableRpiQuotes?: boolean;
}): { plan: BinaryQuotePlan; nextClientOrderId: bigint } {
  const risk = params.risk ?? DEFAULT_QUOTER_PARAMS;
  const totalSec = Math.max(params.totalDurationSec ?? 86_400, 60);
  const tauRemSec = Math.max(params.tauRemSec, 60);
  const tauFrac = Math.min(1.0, tauRemSec / totalSec);

  let zFairQ64 = clampBigInt(params.ammScoreZQ64, -4n * ONE_Q64, 4n * ONE_Q64);
  const spotMicro = params.groupSpotQ64 ? params.groupSpotQ64 >> 64n : 0n;
  const strikeMicro = params.parametricStrikeQ64 > 0n ? params.parametricStrikeQ64 >> 64n : 0n;
  const spotUsd = params.groupSpotQ64 ? q64MicroUsdcToUsd(params.groupSpotQ64) : 0;
  const strikeUsd =
    params.parametricStrikeQ64 > 0n ? q64MicroUsdcToUsd(params.parametricStrikeQ64) : 0;
  const effAnnualVol =
    params.orPmAmm?.enabled && params.orPmAmm.sigmaBps > 0
      ? params.orPmAmm.sigmaBps / 10_000
      : risk.annualVol;

  // For parametric markets with valid spot & strike, use exact Rust OR-pm-AMM parity when enabled
  if (spotMicro > 0n && strikeMicro > 0n) {
    if (params.orPmAmm?.enabled) {
      const zOrQ64 = clampBigInt(
        computeOrOracleScoreZQ64(
          spotMicro,
          strikeMicro,
          params.orPmAmm.comparisonOp ?? 0,
          params.orPmAmm.sigmaBps,
          BigInt(tauRemSec)
        ),
        -4n * ONE_Q64,
        4n * ONE_Q64
      );
      zFairQ64 = (zFairQ64 + zOrQ64) >> 1n;
    } else if (spotUsd > 0 && strikeUsd > 0) {
      const zBs = computeBlackScholesScoreZ({
        spotUsd,
        strikeUsd,
        tauRemSec,
        annualVol: effAnnualVol,
      });
      const zBsQ64 = floatToScoreQ64(zBs);
      zFairQ64 = (zFairQ64 + zBsQ64) >> 1n;
    }
  }

  const fairG = normalPdfCdfQ64(zFairQ64);
  const fairProbBps = q64ToBpsFloor(fairG.cdfPosQ64);

  const zStarQ64 = computeProbitReservationScoreQ64({
    zFairQ64,
    netYesLots: params.netYesLots,
    tauFrac,
    gammaProbit: risk.gammaProbit,
    scoreVolSq: risk.scoreVolSq,
  });
  const resG = normalPdfCdfQ64(zStarQ64);
  const reservationProbBps = q64ToBpsFloor(resG.cdfPosQ64);
  const zStarFloat = q64ToFloat(zStarQ64);

  // Unit YES delta w.r.t. group spot (contracts of perp per 1 YES binary lot)
  const tauYears = tauRemSec / (365 * 86_400);
  const deltaPerYesLot =
    spotUsd > 0 && strikeUsd > 0
      ? q64ToFloat(fairG.phiQ64) / Math.max(spotUsd * effAnnualVol * Math.sqrt(tauYears), 1e-4)
      : 0;

  // Expand Probit half-spread gracefully as AMM dynamic fee or |inventory| grows.
  // Map tight bps offsets (`10..220` bps at p=0.50 where phi(0)=0.398942) into Probit z-space
  // so tail compression (narrowing near 0% / 100%) holds naturally across all 12 levels.
  const feeHalfZ = Math.max(0, params.ammDynamicFeeBps / 10_000) * 0.8;
  const invRatio = Math.min(
    1.0,
    Math.abs(Number(params.netYesLots)) / Math.max(1, Number(risk.maxInventoryLots))
  );
  const spreadScale =
    DEFAULT_QUOTER_PARAMS.baseProbitHalfSpread > 0
      ? risk.baseProbitHalfSpread / DEFAULT_QUOTER_PARAMS.baseProbitHalfSpread
      : 1.0;
  const binaryLadderBps = risk.binaryLadderBps ?? DEFAULT_QUOTER_PARAMS.binaryLadderBps!;

  const extBid =
    params.externalBestBidBps !== undefined && params.externalBestBidBps !== null
      ? params.externalBestBidBps
      : 0;
  const extAsk =
    params.externalBestAskBps !== undefined && params.externalBestAskBps !== null
      ? params.externalBestAskBps
      : 10_000;

  const levels: BinaryQuoteLevelPreview[] = [];
  const posts: PlaceMakerOrderArgs[] = [];
  let clientId = params.nextClientOrderId;
  let prevBidYesBps = risk.maxProbBps;
  let prevAskYesBps = risk.minProbBps;

  for (let i = 0; i < risk.binaryLevelSizes.length; i += 1) {
    const mult = i + 1;
    const rawBps =
      i < binaryLadderBps.length
        ? binaryLadderBps[i]!
        : (binaryLadderBps[binaryLadderBps.length - 1] ?? 220) +
          (i - binaryLadderBps.length + 1) * 25;
    const levelHalfZ = (rawBps / 3_989.42) * spreadScale * (1 + invRatio) + feeHalfZ;
    const zBid = floatToScoreQ64(zStarFloat - levelHalfZ);
    const zAsk = floatToScoreQ64(zStarFloat + levelHalfZ);

    let bidYesBps = q64ToBpsFloor(normalPdfCdfQ64(zBid).cdfPosQ64);
    let askYesBps = q64ToBpsFloor(normalPdfCdfQ64(zAsk).cdfPosQ64);

    // Ensure PostOnly never crosses opposite resting liquidity or collapses bid >= ask
    if (extAsk > risk.minProbBps && bidYesBps >= extAsk) {
      bidYesBps = extAsk - 10 * mult;
    }
    if (extBid < risk.maxProbBps && askYesBps <= extBid) {
      askYesBps = extBid + 10 * mult;
    }
    if (i > 0 && bidYesBps >= prevBidYesBps) {
      bidYesBps = prevBidYesBps - 1;
    }
    if (i > 0 && askYesBps <= prevAskYesBps) {
      askYesBps = prevAskYesBps + 1;
    }
    bidYesBps = Math.max(risk.minProbBps, Math.min(risk.maxProbBps - 20, bidYesBps));
    askYesBps = Math.max(bidYesBps + 10, Math.min(risk.maxProbBps, askYesBps));
    prevBidYesBps = bidYesBps;
    prevAskYesBps = askYesBps;

    const baseQty = risk.binaryLevelSizes[i] ?? 100n;
    const rawBidQty =
      params.netYesLots >= risk.maxInventoryLots
        ? 0n
        : params.netYesLots > risk.maxInventoryLots / 2n
          ? baseQty / 2n
          : baseQty;
    const rawAskQty =
      params.netYesLots <= -risk.maxInventoryLots
        ? 0n
        : params.netYesLots < -risk.maxInventoryLots / 2n
          ? baseQty / 2n
          : baseQty;
    // Never emit PostOnly orders that would cross external top-of-book even after min/maxProbBps clamping
    const bidQty = bidYesBps < extAsk ? rawBidQty : 0n;
    const askQty = askYesBps > extBid ? rawAskQty : 0n;

    const syntheticNoPriceBps = 10_000 - askYesBps;
    levels.push({
      level: i,
      bidYesBps,
      askYesBps,
      syntheticNoPriceBps,
      bidQtyLots: bidQty,
      askQtyLots: askQty,
    });

    if (bidQty > 0n) {
      posts.push({
        side: 1,
        isNo: 0,
        priceBps: bidYesBps,
        qtyLots: bidQty,
        clientId,
        flags: ORDER_FLAG_POST_ONLY,
        pegOrTtl: 0,
      });
      clientId += 1n;
    }

    if (askQty > 0n) {
      // Synthetic YES Ask via Buy NO @ (10000 - askYesBps)
      posts.push({
        side: 1,
        isNo: 1,
        priceBps: syntheticNoPriceBps,
        qtyLots: askQty,
        clientId,
        flags: ORDER_FLAG_POST_ONLY,
        pegOrTtl: 0,
      });
      clientId += 1n;
    }
  }

  // Gate 3.8 Invention #3A: Optional `ORDER_FLAG_RPI` retail price-improvement quotes strictly inside L1 spread.
  // Enforce on-chain `MIN_RPI_NOTIONAL_MICRO` ($10.00 = 10_000_000 micro-USDC) anti-dust floor (`slab.rs:1623`).
  const MIN_RPI_NOTIONAL_MICRO = 10_000_000n;
  const emitRpi = params.enableRpiQuotes ?? risk.enableRpiQuotes ?? false;
  if (emitRpi && levels.length > 0) {
    const l0 = levels[0]!;
    const improve = Math.max(1, risk.rpiBinaryImproveBps ?? 5);
    const rpiQty = risk.rpiBinaryQtyLots ?? 50n;
    const rpiBid = Math.min(l0.bidYesBps + improve, l0.askYesBps - 2, extAsk - 2);
    const rpiAsk = Math.max(l0.askYesBps - improve, rpiBid + 2, extBid + 2);
    const rpiBidNotionalMicro = rpiQty * BigInt(Math.max(0, rpiBid)) * 100n;
    const rpiAskNotionalMicro = rpiQty * BigInt(Math.max(0, 10_000 - rpiAsk)) * 100n;
    if (
      rpiBid > l0.bidYesBps &&
      rpiBid < rpiAsk &&
      l0.bidQtyLots > 0n &&
      rpiQty > 0n &&
      rpiBidNotionalMicro >= MIN_RPI_NOTIONAL_MICRO
    ) {
      posts.push({
        side: 1,
        isNo: 0,
        priceBps: rpiBid,
        qtyLots: rpiQty,
        clientId,
        flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
        pegOrTtl: 0,
      });
      clientId += 1n;
    }
    if (
      rpiAsk < l0.askYesBps &&
      rpiAsk > rpiBid &&
      l0.askQtyLots > 0n &&
      rpiQty > 0n &&
      rpiAskNotionalMicro >= MIN_RPI_NOTIONAL_MICRO
    ) {
      posts.push({
        side: 1,
        isNo: 1,
        priceBps: 10_000 - rpiAsk,
        qtyLots: rpiQty,
        clientId,
        flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
        pegOrTtl: 0,
      });
      clientId += 1n;
    }
  }

  // Optional pm-AMM equilibrium arbitrage leg when fair probability exceeds effective AMM band
  let optionalAmmArbTake: ExecuteHybridTradeArgs | null = null;
  if (params.enableAmmArbTake) {
    const fDynQ64 = bpsToQ64(Math.max(10, params.ammDynamicFeeBps));
    const ammAskBps = q64ToBpsFloor(ammEffectiveAskPriceQ64(params.ammScoreZQ64, fDynQ64));
    const ammBidBps = q64ToBpsFloor(ammEffectiveBidPriceQ64(params.ammScoreZQ64, fDynQ64));
    const edgeThreshold = params.ammArbEdgeBps ?? 150;
    if (fairProbBps >= ammAskBps + edgeThreshold) {
      optionalAmmArbTake = {
        side: 1,
        isNo: 0,
        limitPriceBps: Math.min(risk.maxProbBps, fairProbBps - 10),
        maxLots: 25n,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      };
    } else if (fairProbBps <= ammBidBps - edgeThreshold) {
      optionalAmmArbTake = {
        side: 0,
        isNo: 0,
        limitPriceBps: Math.max(risk.minProbBps, fairProbBps + 10),
        maxLots: 25n,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      };
    }
  }

  return {
    plan: {
      fairScoreZQ64: zFairQ64,
      reservationScoreZQ64: zStarQ64,
      fairProbBps,
      reservationProbBps,
      deltaPerYesLot,
      levels,
      posts,
      optionalAmmArbTake,
    },
    nextClientOrderId: clientId,
  };
}

/**
 * Build multi-level `ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED` quotes
 * for Linear Perpetual markets (`SOL-PERP`, `BTC-PERP`), incorporating inventory skew
 * from both direct perp holdings and cross-margin outcome delta-hedge targets.
 */
export function computePerpLadderQuotes(params: {
  markPriceQ64: bigint;
  baseGlobalTick: bigint;
  tickSizeMicroUsdc?: number;
  netPerpLots: bigint;
  crossHedgeTargetPerpLots: bigint;
  externalBestBidTick?: number | null;
  externalBestAskTick?: number | null;
  nextClientOrderId: bigint;
  risk?: QuoterRiskParams;
  /** Gate 3.8 Invention #3A: Emit inside-spread `ORDER_FLAG_RPI` quotes */
  enableRpiQuotes?: boolean;
  /** Collateral-aware initial-margin budget so ladders scale cleanly and never breach `0x1772 InsufficientMargin` */
  marginBudget?: PerpMarginBudgetParams;
}): { plan: PerpQuotePlan; nextClientOrderId: bigint } {
  const risk = params.risk ?? DEFAULT_QUOTER_PARAMS;
  const tickUnitMicro =
    params.tickSizeMicroUsdc && params.tickSizeMicroUsdc > 0
      ? Math.round(params.tickSizeMicroUsdc)
      : 1_000_000;
  const markUsd = Math.max(0.01, q64MicroUsdcToUsd(params.markPriceQ64));
  const markMicro = Math.max(1, q64ToFloat(params.markPriceQ64));
  const markMicroBig = params.markPriceQ64 > 0n ? (params.markPriceQ64 >> 64n) || 1n : 1_000_000n;
  const markTick = Math.max(1, Math.round(markMicro / tickUnitMicro));

  // Effective risk-group inventory excess:
  // If we hold more perp than our target hedge (effectiveInventory > 0), skew DOWN to sell.
  const effectiveInventory = params.netPerpLots - params.crossHedgeTargetPerpLots;
  const skewRaw = -Math.round(
    risk.gammaPerp *
      Number(clampBigInt(effectiveInventory, -50_000n, 50_000n)) *
      Math.max(1, markTick / 200)
  );
  const maxSkewTicks = Math.max(20, Math.round((20 * 1_000_000) / tickUnitMicro));
  const skewTicks = Math.max(-maxSkewTicks, Math.min(maxSkewTicks, skewRaw));

  const baseTickNum = Number(params.baseGlobalTick);
  const extBid =
    params.externalBestBidTick !== undefined && params.externalBestBidTick !== null
      ? params.externalBestBidTick
      : Number.MIN_SAFE_INTEGER;
  const extAsk =
    params.externalBestAskTick !== undefined && params.externalBestAskTick !== null
      ? params.externalBestAskTick
      : Number.MAX_SAFE_INTEGER;

  const count = Math.min(
    risk.perpLadderBps.length,
    risk.perpLevelSizes.length,
    risk.perpMinTicks.length
  );
  let prevTickDelta = 0;
  let prevBidGlobal = Number.MAX_SAFE_INTEGER;
  let prevAskGlobal = Number.MIN_SAFE_INTEGER;

  const maxByNotional = BigInt(
    Math.max(1, Math.floor((risk.maxPerpLevelNotionalUsd ?? 500_000) / Math.max(1, markUsd)))
  );

  interface CandidatePerpLevel {
    level: number;
    bidGlobal: number;
    askGlobal: number;
    bidPhys: number;
    askPhys: number;
    bidCanPeg: boolean;
    askCanPeg: boolean;
    bidPeg: number;
    askPeg: number;
    bidQty: bigint;
    askQty: bigint;
  }

  const candidates: CandidatePerpLevel[] = [];

  for (let i = 0; i < count; i += 1) {
    const bpsOff = risk.perpLadderBps[i] ?? 10;
    const minOff = risk.perpMinTicks[i] ?? i + 1;
    const tickDelta = Math.max(
      minOff,
      Math.round((markTick * bpsOff) / 10_000),
      prevTickDelta + 1
    );
    prevTickDelta = tickDelta;

    let bidGlobal = markTick + skewTicks - tickDelta;
    let askGlobal = markTick + skewTicks + tickDelta;

    if (extAsk < Number.MAX_SAFE_INTEGER && bidGlobal >= extAsk) {
      bidGlobal = extAsk - (i + 1);
    }
    if (extBid > Number.MIN_SAFE_INTEGER && askGlobal <= extBid) {
      askGlobal = extBid + (i + 1);
    }
    if (i > 0 && bidGlobal >= prevBidGlobal) {
      bidGlobal = prevBidGlobal - 1;
    }
    if (i > 0 && askGlobal <= prevAskGlobal) {
      askGlobal = prevAskGlobal + 1;
    }
    if (bidGlobal >= askGlobal) {
      bidGlobal = askGlobal - 1;
    }
    prevBidGlobal = bidGlobal;
    prevAskGlobal = askGlobal;

    // Never emit a perp bid at <= 0 global tick ($0.00) on low-priced tokens (e.g. MEME-PERP)
    if (bidGlobal < 1) {
      continue;
    }
    // Enforce exact on-chain `is_perp_price_within_band_at_mark` collar (`slab.rs:1294`) with a
    // 5% live-oracle jitter cushion so outer levels on low-priced tokens (e.g. MEME-PERP @ $0.66)
    // NEVER revert with `0x1788 InvalidTickRange`!
    const shouldEnforceBand = params.marginBudget
      ? (params.marginBudget.enforcePriceBand ?? true)
      : false;
    if (shouldEnforceBand) {
      const eqOp = params.marginBudget?.eqOp ?? 0;
      const rGroupBps = Math.max(100, Math.round(params.marginBudget?.groupInitRadiusBps ?? 500));
      const onChainBandBps = eqOp > 0
        ? Math.max(1_000, Math.min(5_000, rGroupBps * 4))
        : Math.max(1_000, rGroupBps * 2);
      const safeBandBps = BigInt(Math.max(500, Math.floor((onChainBandBps * 95) / 100)));
      const tickUnitBig = BigInt(tickUnitMicro);
      const bidPriceMicro = BigInt(bidGlobal) * tickUnitBig;
      const askPriceMicro = BigInt(askGlobal) * tickUnitBig;
      const bidDiff = bidPriceMicro > markMicroBig ? bidPriceMicro - markMicroBig : markMicroBig - bidPriceMicro;
      const askDiff = askPriceMicro > markMicroBig ? askPriceMicro - markMicroBig : markMicroBig - askPriceMicro;
      const maxAllowedDiff = (markMicroBig * safeBandBps) / 10_000n;
      if (bidDiff > maxAllowedDiff || askDiff > maxAllowedDiff) {
        continue;
      }
    }

    const bidPhys = bidGlobal - baseTickNum;
    const askPhys = askGlobal - baseTickNum;
    if (bidPhys < 1 || bidPhys >= SLAB_MAX_TICKS - 1 || askPhys < 1 || askPhys >= SLAB_MAX_TICKS - 1) {
      continue;
    }

    const rawQty = risk.perpLevelSizes[i] ?? 20n;
    const baseQty = rawQty > maxByNotional ? maxByNotional : rawQty;
    const bidQty = effectiveInventory > risk.maxInventoryLots ? 0n : baseQty;
    const askQty = effectiveInventory < -risk.maxInventoryLots ? 0n : baseQty;
    const bidOffsetRaw = bidGlobal - markTick;
    const askOffsetRaw = askGlobal - markTick;
    const bidCanPeg = Math.abs(bidOffsetRaw) <= 127;
    const askCanPeg = Math.abs(askOffsetRaw) <= 127;
    const bidPeg = bidCanPeg ? bidOffsetRaw : 0;
    const askPeg = askCanPeg ? askOffsetRaw : 0;

    candidates.push({
      level: i,
      bidGlobal,
      askGlobal,
      bidPhys,
      askPhys,
      bidCanPeg,
      askCanPeg,
      bidPeg,
      askPeg,
      bidQty,
      askQty,
    });
  }

  // Collateral-aware ladder sizing: dynamically scale lot sizes (and if necessary, level count)
  // so total per-side resting notional + inventory stays strictly within safe SPAN initial margin!
  const emitRpi = params.enableRpiQuotes ?? risk.enableRpiQuotes ?? false;
  const rawRpiQty = risk.rpiPerpQtyLots ?? 10n;
  let rpiQty = rawRpiQty > maxByNotional ? maxByNotional : rawRpiQty;

  let activeCandidates = candidates;
  if (params.marginBudget && activeCandidates.length > 0) {
    let totalBidDesired = 0n;
    let totalAskDesired = 0n;
    for (const c of activeCandidates) {
      totalBidDesired += c.bidQty;
      totalAskDesired += c.askQty;
    }
    const maxMainDesired = totalBidDesired > totalAskDesired ? totalBidDesired : totalAskDesired;
    const desiredWithRpi = maxMainDesired + (emitRpi ? rpiQty : 0n);

    const maxAllowedSideLots = computeMaxPerpSideLotsForBudget({
      maxDesiredLots: desiredWithRpi,
      netPerpLots: params.netPerpLots,
      markMicroUsdc: markMicroBig,
      budget: params.marginBudget,
    });

    if (maxAllowedSideLots <= 0n) {
      activeCandidates = [];
      rpiQty = 0n;
    } else if (maxAllowedSideLots < desiredWithRpi) {
      const scaleSide = (desiredArr: bigint[], budgetLots: bigint): bigint[] => {
        const nonZeroIndices: number[] = [];
        let sumDesired = 0n;
        for (let idx = 0; idx < desiredArr.length; idx += 1) {
          if (desiredArr[idx]! > 0n) {
            nonZeroIndices.push(idx);
            sumDesired += desiredArr[idx]!;
          }
        }
        if (sumDesired <= budgetLots || nonZeroIndices.length === 0) {
          return [...desiredArr];
        }
        const out = new Array<bigint>(desiredArr.length).fill(0n);
        if (budgetLots < BigInt(nonZeroIndices.length)) {
          // Keep the innermost `budgetLots` levels at 1 lot each for tight L1..LN spread
          const keepCount = Number(budgetLots);
          for (let k = 0; k < keepCount; k += 1) {
            out[nonZeroIndices[k]!] = 1n;
          }
          return out;
        }
        // Proportional scaling keeping at least 1 lot on every level
        let allocated = 0n;
        for (const idx of nonZeroIndices) {
          const scaled = (desiredArr[idx]! * budgetLots) / sumDesired;
          const q = scaled > 1n ? scaled : 1n;
          out[idx] = q;
          allocated += q;
        }
        // Trim any rounding overshoot from outermost levels inward (preserving >= 1n per level)
        for (let k = nonZeroIndices.length - 1; k >= 0 && allocated > budgetLots; k -= 1) {
          const idx = nonZeroIndices[k]!;
          const reducible = out[idx]! - 1n;
          if (reducible <= 0n) continue;
          const excess = allocated - budgetLots;
          const cut = reducible < excess ? reducible : excess;
          out[idx] = out[idx]! - cut;
          allocated -= cut;
        }
        return out;
      };

      // Prioritize main ladder depth first; allocate RPI only from remaining headroom
      const mainBudget = maxAllowedSideLots < maxMainDesired ? maxAllowedSideLots : maxMainDesired;
      const scaledBids = scaleSide(
        activeCandidates.map((c) => c.bidQty),
        mainBudget
      );
      const scaledAsks = scaleSide(
        activeCandidates.map((c) => c.askQty),
        mainBudget
      );

      let usedBid = 0n;
      let usedAsk = 0n;
      const kept: CandidatePerpLevel[] = [];
      for (let idx = 0; idx < activeCandidates.length; idx += 1) {
        const bq = scaledBids[idx]!;
        const aq = scaledAsks[idx]!;
        if (bq === 0n && aq === 0n) continue;
        usedBid += bq;
        usedAsk += aq;
        kept.push({ ...activeCandidates[idx]!, bidQty: bq, askQty: aq });
      }
      activeCandidates = kept;

      const usedMain = usedBid > usedAsk ? usedBid : usedAsk;
      const remForRpi = maxAllowedSideLots > usedMain ? maxAllowedSideLots - usedMain : 0n;
      if (remForRpi <= 0n) {
        rpiQty = 0n;
      } else if (rpiQty > remForRpi) {
        rpiQty = remForRpi;
      }
    }
  }

  const levels: PerpQuoteLevelPreview[] = [];
  const posts: PlaceMakerOrderArgs[] = [];
  let clientId = params.nextClientOrderId;
  let totalPostedBidLots = 0n;
  let totalPostedAskLots = 0n;

  for (const c of activeCandidates) {
    levels.push({
      level: c.level,
      bidGlobalTick: c.bidGlobal,
      askGlobalTick: c.askGlobal,
      bidPhysTick: c.bidPhys,
      askPhysTick: c.askPhys,
      bidPegOffsetI8: c.bidPeg,
      askPegOffsetI8: c.askPeg,
      bidQtyLots: c.bidQty,
      askQtyLots: c.askQty,
    });

    if (c.bidQty > 0n) {
      totalPostedBidLots += c.bidQty;
      posts.push({
        side: 1,
        isNo: 0,
        priceBps: c.bidPhys,
        qtyLots: c.bidQty,
        clientId,
        flags: c.bidCanPeg ? ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED : ORDER_FLAG_POST_ONLY,
        pegOrTtl: c.bidPeg,
      });
      clientId += 1n;
    }

    if (c.askQty > 0n) {
      totalPostedAskLots += c.askQty;
      posts.push({
        side: 0,
        isNo: 0,
        priceBps: c.askPhys,
        qtyLots: c.askQty,
        clientId,
        flags: c.askCanPeg ? ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED : ORDER_FLAG_POST_ONLY,
        pegOrTtl: c.askPeg,
      });
      clientId += 1n;
    }
  }

  // Gate 3.8 Invention #3A: Optional `ORDER_FLAG_RPI` inside-spread retail price-improvement quotes.
  // Enforce on-chain `MIN_RPI_NOTIONAL_MICRO` ($10.00 = 10_000_000 micro-USDC) anti-dust floor (`slab.rs:1623`).
  const MIN_RPI_NOTIONAL_MICRO = 10_000_000n;
  if (emitRpi && rpiQty > 0n && levels.length > 0) {
    const l0 = levels[0]!;
    const improve = Math.max(1, risk.rpiPerpImproveTicks ?? 1);
    const rpiBidGlobal = Math.min(l0.bidGlobalTick + improve, l0.askGlobalTick - 1, extAsk - 1);
    const rpiAskGlobal = Math.max(l0.askGlobalTick - improve, rpiBidGlobal + 1, extBid + 1);
    const rpiBidPhys = rpiBidGlobal - baseTickNum;
    const rpiAskPhys = rpiAskGlobal - baseTickNum;
    const tickUnitBig = BigInt(tickUnitMicro);
    const rpiBidNotional = rpiQty * BigInt(Math.max(0, rpiBidGlobal)) * tickUnitBig;
    const rpiAskNotional = rpiQty * BigInt(Math.max(0, rpiAskGlobal)) * tickUnitBig;
    if (
      l0.bidQtyLots > 0n &&
      rpiBidGlobal >= 1 &&
      rpiBidNotional >= MIN_RPI_NOTIONAL_MICRO &&
      rpiBidGlobal > l0.bidGlobalTick &&
      rpiBidGlobal < rpiAskGlobal &&
      rpiBidPhys >= 1 &&
      rpiBidPhys < SLAB_MAX_TICKS - 1
    ) {
      const off = rpiBidGlobal - markTick;
      const canPeg = Math.abs(off) <= 127;
      totalPostedBidLots += rpiQty;
      posts.push({
        side: 1,
        isNo: 0,
        priceBps: rpiBidPhys,
        qtyLots: rpiQty,
        clientId,
        flags: canPeg
          ? ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI
          : ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
        pegOrTtl: canPeg ? off : 0,
      });
      clientId += 1n;
    }
    if (
      l0.askQtyLots > 0n &&
      rpiAskNotional >= MIN_RPI_NOTIONAL_MICRO &&
      rpiAskGlobal < l0.askGlobalTick &&
      rpiAskGlobal > rpiBidGlobal &&
      rpiAskPhys >= 1 &&
      rpiAskPhys < SLAB_MAX_TICKS - 1
    ) {
      const off = rpiAskGlobal - markTick;
      const canPeg = Math.abs(off) <= 127;
      totalPostedAskLots += rpiQty;
      posts.push({
        side: 0,
        isNo: 0,
        priceBps: rpiAskPhys,
        qtyLots: rpiQty,
        clientId,
        flags: canPeg
          ? ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI
          : ORDER_FLAG_POST_ONLY | ORDER_FLAG_RPI,
        pegOrTtl: canPeg ? off : 0,
      });
      clientId += 1n;
    }
  }

  const absNet = params.netPerpLots < 0n ? -params.netPerpLots : params.netPerpLots;
  const maxSidePosted = totalPostedBidLots > totalPostedAskLots ? totalPostedBidLots : totalPostedAskLots;
  const estimatedInitMarginMicroUsdc = params.marginBudget
    ? estimatePerpSideInitMarginMicro({
        effectiveLots: absNet + maxSidePosted,
        markMicroUsdc: markMicroBig,
        dEffMicroUsdc: params.marginBudget.dEffMicroUsdc,
        openInterestLots: params.marginBudget.openInterestLots,
        groupInitRadiusBps: params.marginBudget.groupInitRadiusBps,
        eqOp: params.marginBudget.eqOp,
        isMicroSlab: params.marginBudget.isMicroSlab,
        fundingParMicroUsdc: params.marginBudget.fundingParMicroUsdc,
        fundingUnit100PctMicroUsdc: params.marginBudget.fundingUnit100PctMicroUsdc,
        underlyingSpotMicroUsdc: params.marginBudget.underlyingSpotMicroUsdc,
      })
    : undefined;

  return {
    plan: {
      markTick,
      effectiveInventoryLots: effectiveInventory,
      skewTicks,
      levels,
      posts,
      estimatedInitMarginMicroUsdc,
    },
    nextClientOrderId: clientId,
  };
}

/**
 * Compute aggregate Risk Group cross-margin delta hedge target in Perp lots:
 * `Delta_outcomes = sum((q_yes - q_no) * phi(z_e) / (S_g * sigma_g * sqrt(tau_e)))`,
 * `targetHedgePerpLots = -round(Delta_outcomes)`.
 */
export function computeCrossMarginGroupDeltaHedge(params: {
  riskGroupId: number;
  outcomes: readonly BinaryDeltaExposureInput[];
  currentPerpLots: bigint;
  defaultAnnualVol?: number;
}): GroupDeltaHedgeResult {
  const sigmaDefault = params.defaultAnnualVol ?? DEFAULT_QUOTER_PARAMS.annualVol;
  let totalDelta = 0;

  for (const outcome of params.outcomes) {
    if (outcome.riskGroupId !== params.riskGroupId) continue;
    if (outcome.spotUsd <= 0 || outcome.netYesLots === 0n) continue;
    const zQ64 = clampBigInt(outcome.ammScoreZQ64, -4n * ONE_Q64, 4n * ONE_Q64);
    const phiFloat = q64ToFloat(normalPdfCdfQ64(zQ64).phiQ64);
    const sigma = outcome.annualVol ?? sigmaDefault;
    const tauYears = Math.max(outcome.tauRemSec, 60) / (365 * 86_400);
    const denom = Math.max(outcome.spotUsd * sigma * Math.sqrt(tauYears), 1e-4);
    totalDelta += (Number(outcome.netYesLots) * phiFloat) / denom;
  }

  const targetHedgePerpLots = BigInt(-Math.round(totalDelta));
  const hedgeGapLots = targetHedgePerpLots - params.currentPerpLots;

  return {
    riskGroupId: params.riskGroupId,
    rawOutcomeDeltaPerpEquiv: totalDelta,
    targetHedgePerpLots,
    currentPerpLots: params.currentPerpLots,
    hedgeGapLots,
  };
}
