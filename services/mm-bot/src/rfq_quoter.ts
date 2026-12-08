/**
 * MERIDIAN v2 — Authorized Maker RFQ Ed25519 Quoting Engine
 * (All 14 Canonical Structured Templates `0..=13` + Custom `<= 6`-Leg Baskets, `0x82` Byte-Parity).
 *
 * Wire layout matches `crates/meridian-structured-core/src/payloads.rs::StructuredRfqQuoteMsg`
 * and `crates/meridian-structured-svm/src/cpi.rs::verify_maker_rfq_ed25519` byte-for-byte (`184 B`):
 *   [0..16]   domain            : b"MERIDIAN_RFQ_V1\0" (16 B)
 *   [16..48]  program_id        : [u8; 32]
 *   [48..80]  series_pubkey     : [u8; 32]
 *   [80..112] maker_pubkey      : [u8; 32]
 *   [112..144] taker_pubkey     : [u8; 32] ([0; 32] for any taker)
 *   [144]     side              : u8 (0 = Mint/Buy, 1 = Redeem/Sell)
 *   [145..152] _pad             : [0u8; 7]
 *   [152..160] shares           : u64 LE (1e6 scale)
 *   [160..168] quote_spread_micro: u64 LE (micro-USDC)
 *   [168..176] expiry_ts_s      : i64 LE
 *   [176..184] nonce            : u64 LE
 */

import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  RFQ_DOMAIN_PREFIX,
  STRUCTURED_RFQ_QUOTE_MSG_SIZE,
  buildEd25519SigVerifyInstruction,
  signEd25519,
  verifyEd25519,
} from "@meridian/sdk";

export const RFQ_QUOTE_MSG_LEN = 184;
export const RFQ_MAX_CUSTOM_LEGS = 6;
export const MIN_INSTITUTIONAL_RFQ_EDGE_BPS = 10;
export const MICRO_SCALE = 1_000_000;
export const MICRO_SCALE_BIGINT = 1_000_000n;
export const RFQ_U64_MAX = 0xffff_ffff_ffff_ffffn;
export const RFQ_I64_MIN = -(1n << 63n);
export const RFQ_I64_MAX = (1n << 63n) - 1n;
export const RFQ_MAX_NONCE_JUMP = 1_000_000n;

/**
 * Exact 1-to-1 match with `crates/meridian-structured-core/src/state.rs::TEMPLATE_*` (`0..=13`).
 */
export const StructuredTemplateKind = {
  MbasisSol: 0,
  SolAutocallable: 1,
  SolCoveredCall: 2,
  BasisTrade: 3,
  ReverseConvertible: 4,
  PrincipalProtectedNote: 5,
  DualCurrencyInvestment: 6,
  SharkFin: 7,
  LeveragedBooster: 8,
  CreditLinkedNote: 9,
  ExchangeTradedNote: 10,
  RangeAccrual: 11,
  FixedYield: 12,
  DeltaNeutralYield: 13,
} as const;

export type StructuredTemplateKind =
  (typeof StructuredTemplateKind)[keyof typeof StructuredTemplateKind];

export const ALL_STRUCTURED_TEMPLATE_KINDS: readonly StructuredTemplateKind[] = [
  StructuredTemplateKind.MbasisSol,
  StructuredTemplateKind.SolAutocallable,
  StructuredTemplateKind.SolCoveredCall,
  StructuredTemplateKind.BasisTrade,
  StructuredTemplateKind.ReverseConvertible,
  StructuredTemplateKind.PrincipalProtectedNote,
  StructuredTemplateKind.DualCurrencyInvestment,
  StructuredTemplateKind.SharkFin,
  StructuredTemplateKind.LeveragedBooster,
  StructuredTemplateKind.CreditLinkedNote,
  StructuredTemplateKind.ExchangeTradedNote,
  StructuredTemplateKind.RangeAccrual,
  StructuredTemplateKind.FixedYield,
  StructuredTemplateKind.DeltaNeutralYield,
];

export const RfqLegKind = {
  Spot: 0,
  Perp: 1,
  Option: 2,
  DigitalSimplex: 3,
  FixedYield: 4,
} as const;
export type RfqLegKind = (typeof RfqLegKind)[keyof typeof RfqLegKind];

export interface SviSurfaceParams {
  /** Total-variance level parameter `a` */
  a: number;
  /** Wing slope `b >= 0` */
  b: number;
  /** Skew correlation `rho in (-1, 1)` */
  rho: number;
  /** Log-moneyness shift `m` */
  m: number;
  /** Curvature smoothing `sigma > 0` */
  sigma: number;
  /** Continuously compounded risk-free rate `r` (e.g. `0.042`) */
  riskFreeRate: number;
  /** Continuous carry/dividend/funding yield `q` (e.g. `0.02`) */
  carryYield: number;
}

export const DEFAULT_SVI_SURFACE: SviSurfaceParams = {
  a: 0.04,
  b: 0.32,
  rho: -0.25,
  m: 0.0,
  sigma: 0.25,
  riskFreeRate: 0.042,
  carryYield: 0.0,
};

export interface RfqLegSpec {
  legKind: RfqLegKind;
  /** Signed quantity per $1 share (for SPOT/PERP/OPTION in underlying units; for DIGITAL/FIXED_YIELD in USD payout units) */
  qtyPerShare: number;
  /** Strike price `K` in USD (0 for linear spot/perp/fixed-yield) */
  strikeUsd: number;
  /** Optional barrier level `H` in USD (for DI Put or Up-and-Out Call) */
  barrierUsd?: number;
  /** Tenor in years */
  tauYears: number;
  /** True for Put option (false for Call) */
  isPut?: boolean;
  /** True for Above-strike digital (`S >= K`), false for Below-strike (`S <= K`) */
  isAboveDigital?: boolean;
  /** True for Down-and-In Barrier Put */
  isBarrierDownIn?: boolean;
  /** True for Up-and-Out Barrier Call */
  isKnockOutCall?: boolean;
  /** True for Credit-Linked Note DCR default digital */
  isCreditDigital?: boolean;
  /** Annualized default probability for CLN leg (e.g. `0.035` = 350 bps) */
  defaultProbAnnual?: number;
  /** Recovery rate on default for CLN leg (e.g. `0.20` = 20%) */
  recoveryRate?: number;
  /** True for squared equation perp (`#9 SOL^2`) or rate-duration swap */
  isSquaredOrFundSwap?: boolean;
  /** Survival weight in `[0, 1]` for autocall-extinguishable legs */
  survivalWeight?: number;
  /** Leg standalone base spread in bps (for leg-by-leg benchmark comparison) */
  baseSpreadBps?: number;
  /** Leg standalone adverse-selection spread in bps */
  advSelBps?: number;
}

export interface RfqQuoterConfig {
  /** Minimum institutional edge floor in bps (strictly clamped to `>= 10 bps`) */
  minEdgeBps: number;
  /** Inventory spread sensitivity (bps per 100% of `inventoryScaleUsd`) */
  inventorySpreadBps: number;
  /** Reference inventory delta notional scale in USD (default `$1,000,000`) */
  inventoryScaleUsd: number;
  /** Gamma charge multiplier applied to `0.5 * |netGammaUsd| * (sigma * sqrt(hedgeTau))^2` */
  gammaChargeCoeff: number;
  /** Vega charge multiplier applied to `|netVegaUsd| * volOfVol` */
  vegaChargeCoeff: number;
  /** Annualized vol-of-vol for vega hedging reserve */
  volOfVol: number;
  /** Hedge re-balancing horizon in years (default 4h = `4 / 8760`) */
  hedgeHorizonYears: number;
  /** Jump/barrier/credit risk multiplier */
  jumpChargeCoeff: number;
  /** Discrete monitoring interval for BGK barrier correction (years, default 5m EMA) */
  barrierObsDtYears: number;
  /** Default quote TTL in seconds */
  defaultQuoteTtlSec: number;
  /** Default `meridian-structured` program ID bytes (32 B) */
  structuredProgramId?: PublicKey | Uint8Array;
}

export const DEFAULT_RFQ_QUOTER_CONFIG: RfqQuoterConfig = {
  minEdgeBps: MIN_INSTITUTIONAL_RFQ_EDGE_BPS,
  inventorySpreadBps: 18,
  inventoryScaleUsd: 1_000_000,
  gammaChargeCoeff: 1.75,
  vegaChargeCoeff: 0.12,
  volOfVol: 0.35,
  hedgeHorizonYears: 4 / 8_760,
  jumpChargeCoeff: 0.15,
  barrierObsDtYears: 300 / 31_536_000,
  defaultQuoteTtlSec: 30,
};

export interface StructuredRfqRequest {
  seriesPubkey: PublicKey | Uint8Array;
  /** Optional specific taker pubkey; omit for open quote (`[0; 32]`) */
  takerPubkey?: PublicKey | Uint8Array;
  /** `0` = Mint/Buy, `1` = Redeem/Sell */
  side: 0 | 1;
  /** Canonical template kind `0..=13` */
  templateKind: StructuredTemplateKind;
  /** Optional custom leg basket (`<= 6` legs) overriding template decomposition */
  customLegs?: readonly RfqLegSpec[];
  /** Requested shares in `1e6` units (e.g. `100_000_000_000n` = $100,000 par notional) */
  sharesE6: bigint;
  /** Current share NAV in micro-USDC (default `1_000_000n` = $1.00 par) */
  navPerShareMicro?: bigint;
  /** Underlying spot price `S` in USD */
  spotUsd: number;
  /** Primary strike price `K` in USD (or defaultProbBps/10_000 when CLN) */
  strikeUsd?: number;
  /** Secondary strike / knock-in / knock-out / lower-range barrier `H` in USD */
  barrierUsd?: number;
  /** Coupon / participation / rebate rate in bps */
  couponBps?: number;
  /** Tenor in days (default `30`) */
  tenorDays?: number;
  /** Autocall Q2 survival weight in `[0.1, 1.0]` (default `0.65`) */
  survivalWeight?: number;
  /** CLN default probability in bps (default `350`) */
  clnDefaultProbBps?: number;
  /** CLN recovery rate in bps (default `2_000`) */
  clnRecoveryBps?: number;
  /** ETN leverage factor (`1` = linear 1x, `2` = quadratic `#9 SOL^2`) */
  etnIsSquared?: boolean;
  /** SVI volatility surface parameters */
  svi?: Partial<SviSurfaceParams>;
  /** Maker's current signed portfolio delta USD (positive = long underlying) */
  makerInventoryDeltaUsd?: number;
  /** Current Unix timestamp in seconds */
  nowTsS: bigint;
  /** Quote expiry Unix timestamp in seconds (defaults to `nowTsS + defaultQuoteTtlSec`) */
  expiryTsS?: bigint;
  /** Strictly monotonic replay-protected nonce (`0 < nonce < u64::MAX`, `<= minReplayNonce + 1_000_000`) */
  nonce: bigint;
  /** Optional on-chain minimum replay nonce (`notes_handlers.rs` enforces `nonce > min && nonce <= min + 1_000_000`) */
  minReplayNonce?: bigint;
  /** Optional `meridian-structured` program ID override */
  programId?: PublicKey | Uint8Array;
}

export interface RfqPricingBreakdown {
  templateKind: StructuredTemplateKind;
  legCount: number;
  notionalUsd: number;
  fairValueUsd: number;
  impliedVolAtm: number;
  netDeltaUsd: number;
  netGammaUsd: number;
  netVegaUsd: number;
  jumpRiskUsd: number;
  baseEdgeUsd: number;
  inventoryChargeUsd: number;
  gammaChargeUsd: number;
  vegaChargeUsd: number;
  jumpChargeUsd: number;
  legByLegSpreadUsd: number;
  legByLegSpreadBps: number;
  totalQuoteSpreadUsd: number;
  effectiveEdgeBps: number;
  netRiskDiscountBps: number;
  quoteSpreadMicro: bigint;
}

export interface StructuredRfqQuoteFields {
  domain: Uint8Array;
  programId: Uint8Array;
  seriesPubkey: Uint8Array;
  makerPubkey: Uint8Array;
  takerPubkey: Uint8Array;
  side: 0 | 1;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
}

export interface SignedRfqQuote {
  pricing: RfqPricingBreakdown;
  fields: StructuredRfqQuoteFields;
  /** Exact 184-byte canonical wire message matching Rust `StructuredRfqQuoteMsg::encode()` */
  messageBytes: Uint8Array;
  /** 64-byte Ed25519 signature */
  signature: Uint8Array;
  makerPubkey: PublicKey;
  /** Verified locally via Ed25519 before returning */
  verifiedLocally: boolean;
  /** Ready-to-prepend Solana `Ed25519SigVerify` precompile instruction (`0xFFFF` self-contained) */
  ed25519VerifyIx: TransactionInstruction;
  /** Convenience fields matching `0x82 MintNoteArgs` */
  mintNoteRfqArgs: {
    useRfq: 1;
    rfqNonce: bigint;
    rfqExpiryTsS: bigint;
    rfqQuoteSpreadMicro: bigint;
  };
}

const SQRT_2PI = Math.sqrt(2 * Math.PI);
const BGK_BETA = 0.5825971579390107; // -zeta(1/2) / sqrt(2*pi)
const TEXT_ENCODER = new TextEncoder();
const RFQ_DOMAIN_BYTES = TEXT_ENCODER.encode(RFQ_DOMAIN_PREFIX);

function toPubkeyBytes32(input: PublicKey | Uint8Array): Uint8Array {
  const bytes = input instanceof PublicKey ? input.toBytes() : input;
  if (bytes.length !== 32) {
    throw new Error(`Expected 32-byte public key, got ${bytes.length}`);
  }
  return new Uint8Array(bytes);
}

/**
 * Standard normal PDF `phi(x) = exp(-x^2 / 2) / sqrt(2*pi)`.
 */
export function normalPdf(x: number): number {
  if (!Number.isFinite(x)) return 0;
  if (Math.abs(x) > 38) return 0;
  return Math.exp(-0.5 * x * x) / SQRT_2PI;
}

/**
 * High-precision standard normal CDF `Phi(x)` (Abramowitz & Stegun 7.1.26, max err `< 1.5e-7`).
 */
export function normalCdf(x: number): number {
  if (!Number.isFinite(x)) return x > 0 ? 1 : 0;
  if (x <= -10) return 0;
  if (x >= 10) return 1;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    t *
    (0.254829592 +
      t * (-0.284496736 + t * (1.421413741 + t * (-1.453152027 + t * 1.061405429))));
  const erf = 1 - poly * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * erf);
}

/**
 * Overflow-safe log-fused `exp(logFactor) * Phi(x)` for extreme barrier option terms
 * (mirrors `meridian-math`'s `expTimesPdfCdfFusedQ64` log-domain fusion).
 */
export function expTimesNormalCdfLogFused(logFactor: number, x: number): number {
  if (!Number.isFinite(logFactor) || !Number.isFinite(x)) return 0;
  if (x >= -6) {
    const cdf = normalCdf(x);
    if (cdf <= 0) return 0;
    const totalLog = logFactor + Math.log(cdf);
    if (totalLog < -700) return 0;
    if (totalLog > 700) return Number.MAX_VALUE;
    return Math.exp(totalLog);
  }
  // Asymptotic Mills-ratio log expansion for deep negative x (< -6):
  // Phi(x) ~= phi(x) / |x| * (1 - 1/x^2 + 3/x^4)
  const ax = -x;
  const invX2 = 1 / (ax * ax);
  const corr = Math.max(0.1, 1 - invX2 + 3 * invX2 * invX2);
  const logPhi = -0.5 * ax * ax - Math.log(SQRT_2PI * ax) + Math.log(corr);
  const totalLog = logFactor + logPhi;
  if (totalLog < -700) return 0;
  if (totalLog > 700) return Number.MAX_VALUE;
  return Math.exp(totalLog);
}

/**
 * Evaluate raw SVI implied volatility `sigma(K, T)` for strike `strikeUsd` and spot `spotUsd`.
 */
const SQRT_PI = Math.sqrt(Math.PI);
const TWO_OVER_SQRT_PI = 2 / SQRT_PI;
const LOG_SQRT_2PI = Math.log(SQRT_2PI);
const LOG_SQRT_HALF_PI = Math.log(Math.sqrt(Math.PI / 2));
const MAX_LOG_DOUBLE = 709.782712893384; // ln(Number.MAX_VALUE)

function expClamped(logVal: number): number {
  if (Number.isNaN(logVal) || logVal <= -746) return 0;
  if (logVal >= MAX_LOG_DOUBLE) return Number.MAX_VALUE;
  const v = Math.exp(logVal);
  return Number.isFinite(v) ? v : Number.MAX_VALUE;
}

/**
 * Full-precision scaled complementary error function `erfcx(z) = exp(z^2) * erfc(z)` for `z >= 0`
 * (max relative error `< 2e-14` across `[0, +Infinity)`, zero seam discontinuity).
 */
function erfcxPos(z: number): number {
  if (z <= 0) return 1;
  if (z <= 1.6) {
    // Positive-term Maclaurin series for exp(z^2) * erf(z) (zero alternating cancellation)
    const twoZ2 = 2 * z * z;
    let term = z;
    let sum = term;
    for (let n = 1; n < 45; n += 1) {
      term *= twoZ2 / (2 * n + 1);
      sum += term;
      if (term <= sum * 1e-17) break;
    }
    return Math.exp(z * z) - TWO_OVER_SQRT_PI * sum;
  }
  if (z > 1e8) {
    return 1 / (SQRT_PI * z);
  }
  // Exact Laplace continued fraction: 1 / (sqrt(pi) * (z + 0.5 / (z + 1.0 / (z + ...))))
  let cf = 0;
  for (let k = 90; k >= 1; k -= 1) {
    cf = (0.5 * k) / (z + cf);
  }
  return 1 / (SQRT_PI * (z + cf));
}

/**
 * Exact log Mills ratio `ln(Phi(x) / phi(x))` for `x <= 0` across the entire IEEE-754 domain.
 * Smooth and strictly monotonic (`< 2e-14` relative error, no seam discontinuity at `x = -6`).
 */
function logMillsRatioNeg(x: number): number {
  const absX = -x;
  if (!Number.isFinite(absX)) return -Infinity;
  if (absX > 1e8) {
    const invX2 = 1 / (absX * absX);
    return -Math.log(absX) + Math.log1p(-invX2);
  }
  return LOG_SQRT_HALF_PI + Math.log(erfcxPos(absX * Math.SQRT1_2));
}

/**
 * Overflow-safe log Mills ratio `ln(Phi(x) / phi(x))` for `x <= 0`, falling back to
 * `-(ln(|xPerSqrtT|) + 0.5 * ln(t))` when `x === -Infinity` so `+Infinity + (-Infinity) = NaN`
 * and finite-PDF `-Infinity` collapses never occur.
 */
function logMillsRatioNegScaled(x: number, xPerSqrtT: number, halfLogT: number): number {
  if (Number.isFinite(x)) {
    return logMillsRatioNeg(x);
  }
  const absPerSqrtT = Math.abs(xPerSqrtT);
  if (!Number.isFinite(absPerSqrtT) || absPerSqrtT === 0) {
    return -Infinity;
  }
  return -(Math.log(absPerSqrtT) + halfLogT);
}

/**
 * Exact `ln(Phi(x))` for `x > 0` (`[-ln(2), 0]`, full float64 precision).
 */
function logNormalCdfPos(x: number): number {
  if (!Number.isFinite(x) || x >= 10) return 0;
  const tail = 0.5 * Math.exp(-0.5 * x * x) * erfcxPos(x * Math.SQRT1_2);
  return Math.log1p(-tail);
}

function log1mExpNeg(diff: number): number {
  // Computes ln(1 - exp(diff)) for diff < 0 without catastrophic cancellation
  return diff > -Math.LN2 ? Math.log(-Math.expm1(diff)) : Math.log1p(-Math.exp(diff));
}

const DEKKER_SPLIT = 134_217_729; // 2^27 + 1 (exact Veltkamp split for IEEE-754 binary64)
const SCALE_DOWN_64 = 2 ** -64;
const SCALE_UP_64 = 2 ** 64;
const SCALE_DOWN_32 = 2 ** -32;

/** Knuth error-free sum (`a + b === s + e` exactly in IEEE-754 binary64). */
function twoSum(a: number, b: number): [number, number] {
  const s = a + b;
  const bb = s - a;
  const e = a - (s - bb) + (b - bb);
  return [s, e];
}

/** Dekker/Veltkamp error-free product (`a * b === p + e` when `|a|, |b| < 2^995` & `|a*b| < 2^1023`). */
function twoProd(a: number, b: number): [number, number] {
  const p = a * b;
  const ca = DEKKER_SPLIT * a;
  const aHi = ca - (ca - a);
  const aLo = a - aHi;
  const cb = DEKKER_SPLIT * b;
  const bHi = cb - (cb - b);
  const bLo = b - bHi;
  const e = aHi * bHi - p + aHi * bLo + aLo * bHi + aLo * bLo;
  return [p, e];
}

/**
 * Shewchuk exact grow-expansion summation returning the top two non-overlapping components `[hi, lo]`
 * (`hi + lo` accurate to 106 bits with zero order-dependent term swallowing).
 */
function sumCompensatedPair(terms: readonly number[]): [number, number] {
  const exp: number[] = [];
  for (let i = 0; i < terms.length; i += 1) {
    let q = terms[i]!;
    if (q === 0) continue;
    if (!Number.isFinite(q)) return [q, 0];
    let write = 0;
    for (let j = 0; j < exp.length; j += 1) {
      const ej = exp[j]!;
      const sumCheck = q + ej;
      if (!Number.isFinite(sumCheck)) return [sumCheck, 0];
      const [s, e] = twoSum(q, ej);
      q = s;
      if (e !== 0) {
        exp[write] = e;
        write += 1;
      }
    }
    exp.length = write;
    if (q !== 0) exp.push(q);
  }
  if (exp.length === 0) return [0, 0];
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < exp.length; i += 1) {
    const [s, e] = twoSum(hi, exp[i]!);
    hi = s;
    lo += e;
  }
  const [fHi, fLo] = twoSum(hi, lo);
  return [fHi, fLo];
}

function sumCompensated(terms: readonly number[]): number {
  const [hi, lo] = sumCompensatedPair(terms);
  return hi + lo;
}

/**
 * Shared exact Black-Scholes log-PDF identity:
 * `ln(S * exp(-q*t) * phi(d1)) === ln(K * exp(-r*t) * phi(d2))`
 * Evaluated with 106-bit IEEE-754 double-double EFT (`twoSum` / `twoProd`) and Shewchuk
 * compensated summation so zero 53-bit squaring truncation, `r - q` swallowing, `crossTerm`
 * truncation, or `0.5 * (logS + logK)` order-of-operations cancellation can occur across any regime.
 */
function computeSharedBsLogPdf(
  logS: number,
  logK: number,
  logMoneyness: number,
  logTerm: number,
  rateOverVol: number,
  vol: number,
  r: number,
  q: number,
  t: number,
  sqrtT: number
): number {
  const halfVol = 0.5 * vol;
  const rateSqrtT = rateOverVol * sqrtT;
  if (
    Number.isFinite(rateSqrtT) &&
    logTerm * rateSqrtT < 0 &&
    Math.abs(logTerm + rateSqrtT) <= 0.5 * Math.max(Math.abs(logTerm), Math.abs(rateSqrtT))
  ) {
    // Sterbenz ATM-forward window: `dMid = logTerm + rateSqrtT` is bit-exact!
    // Guard `halfVol < 2^512.5` guarantees `(0.5 * halfVol)^2 < 2^1023` for `twoProd`.
    if (halfVol >= 2 ** 512.5) {
      return -Infinity;
    }
    const dMid = logTerm + rateSqrtT;
    const [qHi, qLo] = twoProd(0.5 * halfVol, 0.5 * halfVol);
    const [baseHi, baseLo] = sumCompensatedPair([-0.5 * r, -qHi, -0.5 * q, -qHi, -qLo, -qLo]);
    const baseRateT = baseHi * t;
    if (!Number.isFinite(baseRateT)) {
      return baseRateT;
    }
    const [brtHi, brtLo] =
      Math.abs(baseHi) < 2 ** 995 && t < 2 ** 995 && Math.abs(baseRateT) < 2 ** 1023
        ? twoProd(baseHi, t)
        : [baseRateT, 0];
    const [dSqHi, dSqLo] = twoProd(0.5 * dMid, dMid);
    return sumCompensated([
      brtHi,
      brtLo,
      baseLo * t,
      -dSqHi,
      -dSqLo,
      0.5 * (logS + logK),
      -LOG_SQRT_2PI,
    ]);
  }

  // Unified 106-bit double-double shifted-square evaluator across ALL drift regimes:
  // sharedTailRate = -baseRate - 0.5 * (((baseRate - otherRate) - 0.5 * vol^2) / vol)^2
  if (Math.abs(rateOverVol) >= 2 ** 513 || halfVol >= 2 ** 513) {
    return -Infinity;
  }
  const needsScale =
    Math.max(Math.abs(r), Math.abs(q)) >= 2 ** 990 ||
    vol >= 2 ** 495 ||
    Math.abs(rateOverVol) >= 2 ** 495;
  const rS = needsScale ? r * SCALE_DOWN_64 : r;
  const qS = needsScale ? q * SCALE_DOWN_64 : q;
  const vS = needsScale ? vol * SCALE_DOWN_32 : vol;
  const hvS = 0.5 * vS;

  const rawBaseRate = r >= q ? r : q;
  const deferBaseRate = needsScale && Math.abs(rawBaseRate) < 2 ** -950;
  const baseRate = rS >= qS ? rS : qS;
  const otherRate = rS >= qS ? qS : rS;
  const [dHi, dLo] = twoSum(baseRate, -otherRate);
  const [vHi, vLo] = twoProd(hvS, vS);
  const [n0, n1] = twoSum(dHi, -vHi);
  const [n2, n3] = twoSum(dLo, -vLo);
  const [nHi, nLo1] = twoSum(n0, n1 + n2);
  const nLo = nLo1 + n3;

  // 106-bit quotient s = (nHi + nLo) / vS = sHi + sLo
  const sHi = nHi / vS;
  const [pHi, pLo] = twoProd(sHi, vS);
  const sLo = (nHi - pHi - pLo + nLo) / vS;

  // 106-bit -baseRate - 0.5 * (sHi + sLo)^2 (deferring ultra-small `rawBaseRate` to avoid subnormal flush)
  const [sqHi, sqLo] = twoProd(0.5 * sHi, sHi);
  const [strHiScaled, strLoScaled] = sumCompensatedPair([
    deferBaseRate ? 0 : -baseRate,
    -sqHi,
    -sqLo,
    -(sHi * sLo),
    -0.5 * sLo * sLo,
  ]);
  const [strHi, strLo] = needsScale
    ? deferBaseRate
      ? sumCompensatedPair([-rawBaseRate, strHiScaled * SCALE_UP_64, strLoScaled * SCALE_UP_64])
      : [strHiScaled * SCALE_UP_64, strLoScaled * SCALE_UP_64]
    : [strHiScaled, strLoScaled];

  const sharedRateT = strHi * t;
  if (!Number.isFinite(sharedRateT)) {
    return sharedRateT;
  }

  const [srtHi, srtLo] =
    Math.abs(strHi) < 2 ** 995 && t < 2 ** 995 && Math.abs(sharedRateT) < 2 ** 1023
      ? twoProd(strHi, t)
      : [sharedRateT, 0];

  // 106-bit crossTerm = (logMoneyness * (r - q)) / vol^2 = (logMoneyness * signDiff * (dHi + dLo)) / (2 * (vHi + vLo))
  let cHi = 0;
  let cLo = 0;
  if (logMoneyness !== 0 && dHi !== 0) {
    const signDiff = rS >= qS ? 1 : -1;
    const sDiffHi = signDiff * dHi;
    const sDiffLo = signDiff * dLo;
    const [mHi, mLo1] = twoProd(logMoneyness, sDiffHi);
    const mLo = mLo1 + logMoneyness * sDiffLo;
    const denHi = 2 * vHi;
    const denLo = 2 * vLo;
    cHi = mHi / denHi;
    const [cdHi, cdLo] = twoProd(cHi, denHi);
    cLo = (mHi - cdHi - cdLo + mLo - cHi * denLo) / denHi;
  }

  const [hHi, hLo] = twoProd(0.5 * logTerm, logTerm);
  return sumCompensated([
    srtHi,
    srtLo,
    strLo * t,
    -cHi,
    -cLo,
    -hHi,
    -hLo,
    0.5 * (logS + logK),
    -LOG_SQRT_2PI,
  ]);
}

/**
 * Evaluate raw SVI implied volatility `sigma(K, T)` for strike `strikeUsd` and spot `spotUsd`.
 * Evaluated directly in `safeTau`-normalized space so asymptotic annualized variance stays smooth,
 * monotonic, and overflow-free across the entire finite IEEE-754 domain.
 */
export function evalSviImpliedVol(
  spotUsd: number,
  strikeUsd: number,
  tauYears: number,
  svi: SviSurfaceParams
): number {
  const safeTau = Math.max(tauYears, 1 / 8_760);
  const aOverTau = svi.a / safeTau;
  if (svi.b <= 0) {
    const annVar = Number.isNaN(aOverTau) ? 0.0225 : Math.max(aOverTau, 0.0225);
    return Math.min(3.5, Math.sqrt(annVar));
  }
  const logSpot = Math.log(Math.max(spotUsd, Number.MIN_VALUE));
  const logStrike = Math.log(Math.max(strikeUsd, Number.MIN_VALUE));
  const dxOverTau =
    (logStrike - logSpot) / safeTau - svi.m / safeTau - (svi.riskFreeRate - svi.carryYield);
  const sigmaOverTau = Math.abs(svi.sigma) / safeTau;
  if (!Number.isFinite(dxOverTau) || !Number.isFinite(sigmaOverTau)) {
    return 3.5;
  }
  const scale = Math.max(Math.abs(dxOverTau), sigmaOverTau);
  let bWing = 0;
  if (scale > 0) {
    const u = dxOverTau / scale;
    const v = sigmaOverTau / scale;
    const hyp = Math.hypot(u, v);
    const unitWing =
      svi.rho * u >= 0
        ? svi.rho * u + hyp
        : (1 - Math.abs(svi.rho)) * Math.abs(u) + (v * v) / (hyp + Math.abs(u));
    bWing = svi.b * unitWing * scale;
  }
  const rawAnnVar = aOverTau + bWing;
  const annVar = Number.isNaN(rawAnnVar) ? 12.25 : Math.max(rawAnnVar, 0.0225); // floor 15% vol
  return Math.min(3.5, Math.sqrt(annVar));
}

export interface BsOptionValuation {
  price: number;
  delta: number;
  gamma: number;
  vega: number;
  impliedVol: number;
}

/**
 * Analytic Black-Scholes Vanilla Call or Put price & Greeks evaluated in shared log-PDF domain
 * with full-precision `erfcx` so `price`, `delta`, `gamma`, and `vega` remain smooth, monotonic,
 * and finite across the entire finite IEEE-754 domain.
 */
export function priceBlackScholesVanilla(params: {
  spotUsd: number;
  strikeUsd: number;
  tauYears: number;
  sigma: number;
  r: number;
  q: number;
  isPut: boolean;
}): BsOptionValuation {
  const { spotUsd: s, strikeUsd: k, isPut, r, q } = params;
  const safeS = Math.max(s, Number.MIN_VALUE);
  const safeK = Math.max(k, Number.MIN_VALUE);
  const t = Math.max(params.tauYears, 1e-6);
  const vol = Math.max(params.sigma, 0.05);
  const sqrtT = Math.sqrt(t);
  const volSqrtT = vol * sqrtT;

  const logS = Math.log(safeS);
  const logK = Math.log(safeK);
  const logVol = Math.log(vol);
  const halfLogT = 0.5 * Math.log(t);
  const logMoneyness = logS - logK;
  const logTerm = logMoneyness / volSqrtT;
  const rateDiff = r - q;
  const rateOverVol = Number.isFinite(rateDiff)
    ? rateDiff / vol
    : (0.5 * r - 0.5 * q) / (0.5 * vol);
  const halfVol = 0.5 * vol;

  const d1 = logTerm + (rateOverVol + halfVol) * sqrtT;
  const d2 = logTerm + (rateOverVol - halfVol) * sqrtT;
  const logOverVolT = logMoneyness / (vol * t);
  const d1PerSqrtT = logOverVolT + rateOverVol + halfVol;
  const d2PerSqrtT = logOverVolT + rateOverVol - halfVol;
  const logSharedPdf = computeSharedBsLogPdf(
    logS,
    logK,
    logMoneyness,
    logTerm,
    rateOverVol,
    vol,
    r,
    q,
    t,
    sqrtT
  );
  const logDfQPdfD1 = logSharedPdf - logS;

  const x1 = isPut ? -d2 : d1;
  const x2 = isPut ? -d1 : d2;
  const x1PerSqrtT = isPut ? -d2PerSqrtT : d1PerSqrtT;
  const x2PerSqrtT = isPut ? -d1PerSqrtT : d2PerSqrtT;

  let price: number;
  if (x1 <= 0) {
    // Both legs in negative tail: share `logSharedPdf` identically (`Leg1 - Leg2 = exp(logSharedPdf) * (M(x1) - M(x2))`)
    if (logSharedPdf >= MAX_LOG_DOUBLE + 750) {
      price = Number.MAX_VALUE;
    } else if (!Number.isFinite(logSharedPdf)) {
      price = 0;
    } else if (x1 <= -1e4) {
      // Cancellation-free asymptotic Mills difference for `a1 = -x1 >= 1e4` (incl. `x1/x2 = -Infinity` & `d1 === d2`):
      // M(-a1) - M(-(a1+s)) = (s / (a1 * (a1 + s))) * (1 - (u1^2 + u1*u2 + u2^2) + 3*(u1^4 + ... + u2^4))
      const logA1 = Number.isFinite(x1)
        ? Math.log(-x1)
        : Math.log(Math.abs(x1PerSqrtT)) + halfLogT;
      if (!Number.isFinite(logA1)) {
        price = 0;
      } else {
        const logSOverA1 = logVol + halfLogT - logA1;
        const logBaseDiff =
          logSOverA1 <= 0
            ? logSOverA1 - logA1 - Math.log1p(Math.exp(logSOverA1))
            : -logA1 - Math.log1p(Math.exp(-logSOverA1));
        let logDiff = logBaseDiff;
        if (Number.isFinite(x1) && logA1 < 18.5) {
          const a1 = -x1;
          const u1 = 1 / a1;
          const a2 = a1 + volSqrtT;
          const u2 = Number.isFinite(a2) ? 1 / a2 : 0;
          const u1Sq = u1 * u1;
          const u2Sq = u2 * u2;
          const u1u2 = u1 * u2;
          const c1 = u1Sq + u1u2 + u2Sq;
          const c2 =
            3 * (u1Sq * u1Sq + u1Sq * u1u2 + u1Sq * u2Sq + u1u2 * u2Sq + u2Sq * u2Sq);
          logDiff = logBaseDiff + Math.log1p(-c1 + c2);
        }
        price = expClamped(logSharedPdf + logDiff);
      }
    } else {
      const m1 = logMillsRatioNeg(x1);
      const m2 = logMillsRatioNegScaled(x2, x2PerSqrtT, halfLogT);
      if (m2 === -Infinity) {
        price = expClamped(logSharedPdf + m1);
      } else if (m1 <= m2) {
        price = 0;
      } else {
        price = expClamped(logSharedPdf + m1 + log1mExpNeg(m2 - m1));
      }
    }
  } else {
    const logLeg1 = isPut
      ? logK - r * t + logNormalCdfPos(x1)
      : logS - q * t + logNormalCdfPos(x1);
    const logLeg2 =
      x2 <= 0
        ? logSharedPdf >= MAX_LOG_DOUBLE + 750
          ? Infinity
          : !Number.isFinite(logSharedPdf)
            ? -Infinity
            : logSharedPdf + logMillsRatioNegScaled(x2, x2PerSqrtT, halfLogT)
        : isPut
          ? logS - q * t + logNormalCdfPos(x2)
          : logK - r * t + logNormalCdfPos(x2);

    if (Number.isNaN(logLeg1)) {
      price = 0;
    } else if (logLeg1 >= MAX_LOG_DOUBLE + 750) {
      // Strictly positive `Leg1 - Leg2` guaranteed > Number.MAX_VALUE across all finite inputs
      price = Number.MAX_VALUE;
    } else if (logLeg1 <= logLeg2) {
      price = 0;
    } else if (logLeg2 === -Infinity) {
      price = expClamped(logLeg1);
    } else {
      price = expClamped(logLeg1 + log1mExpNeg(logLeg2 - logLeg1));
    }
  }

  const xDelta = isPut ? -d1 : d1;
  const xDeltaPerSqrtT = isPut ? -d1PerSqrtT : d1PerSqrtT;
  let deltaMag: number;
  if (xDelta <= 0) {
    if (logDfQPdfD1 >= MAX_LOG_DOUBLE + 715) {
      deltaMag = Number.MAX_VALUE;
    } else if (!Number.isFinite(logDfQPdfD1)) {
      deltaMag = 0;
    } else {
      deltaMag = expClamped(
        logDfQPdfD1 + logMillsRatioNegScaled(xDelta, xDeltaPerSqrtT, halfLogT)
      );
    }
  } else {
    deltaMag = expClamped(-q * t + logNormalCdfPos(xDelta));
  }
  const delta = isPut ? (deltaMag === 0 ? 0 : -deltaMag) : deltaMag;

  const gamma = expClamped(logDfQPdfD1 - logS - logVol - halfLogT);
  const vega = expClamped(logSharedPdf + halfLogT);

  return { price, delta, gamma, vega, impliedVol: vol };
}

/**
 * Analytic Black-Scholes Cash-or-Nothing Digital (`$1` payout) price & Greeks evaluated in shared
 * log-PDF domain across the entire finite IEEE-754 domain.
 */
export function priceBlackScholesDigital(params: {
  spotUsd: number;
  strikeUsd: number;
  tauYears: number;
  sigma: number;
  r: number;
  q: number;
  isAbove: boolean;
}): BsOptionValuation {
  const { spotUsd: s, strikeUsd: k, isAbove, r, q } = params;
  const safeS = Math.max(s, Number.MIN_VALUE);
  const safeK = Math.max(k, Number.MIN_VALUE);
  const t = Math.max(params.tauYears, 1e-6);
  const vol = Math.max(params.sigma, 0.05);
  const sqrtT = Math.sqrt(t);
  const volSqrtT = vol * sqrtT;

  const logS = Math.log(safeS);
  const logK = Math.log(safeK);
  const logVol = Math.log(vol);
  const halfLogT = 0.5 * Math.log(t);
  const logMoneyness = logS - logK;
  const logTerm = logMoneyness / volSqrtT;
  const rateDiff = r - q;
  const rateOverVol = Number.isFinite(rateDiff)
    ? rateDiff / vol
    : (0.5 * r - 0.5 * q) / (0.5 * vol);
  const halfVol = 0.5 * vol;

  const d1 = logTerm + (rateOverVol + halfVol) * sqrtT;
  const d2 = logTerm + (rateOverVol - halfVol) * sqrtT;
  const logOverVolT = logMoneyness / (vol * t);
  const d1PerSqrtT = logOverVolT + rateOverVol + halfVol;
  const d2PerSqrtT = logOverVolT + rateOverVol - halfVol;
  const sign = isAbove ? 1 : -1;

  const logSharedPdf = computeSharedBsLogPdf(
    logS,
    logK,
    logMoneyness,
    logTerm,
    rateOverVol,
    vol,
    r,
    q,
    t,
    sqrtT
  );
  const logDfRPdfD2 = logSharedPdf - logK;

  const xDig = sign * d2;
  const xDigPerSqrtT = sign * d2PerSqrtT;
  let rawPrice: number;
  if (xDig <= 0) {
    if (logDfRPdfD2 >= MAX_LOG_DOUBLE + 715) {
      rawPrice = Number.MAX_VALUE;
    } else if (!Number.isFinite(logDfRPdfD2)) {
      rawPrice = 0;
    } else {
      rawPrice = expClamped(
        logDfRPdfD2 + logMillsRatioNegScaled(xDig, xDigPerSqrtT, halfLogT)
      );
    }
  } else {
    rawPrice = expClamped(-r * t + logNormalCdfPos(xDig));
  }
  const parCeiling = expClamped(-r * t);
  const price = Math.min(parCeiling, rawPrice);

  const deltaMag = expClamped(logDfRPdfD2 - logS - logVol - halfLogT);
  const delta = deltaMag === 0 ? 0 : sign * deltaMag;

  let gamma = 0;
  let vega = 0;
  if (d1 !== 0 && !Number.isNaN(d1)) {
    const gSign = -sign * Math.sign(d1);
    if (logDfRPdfD2 === Infinity) {
      gamma = gSign * Number.MAX_VALUE;
      vega = gSign * Number.MAX_VALUE;
    } else if (Number.isFinite(logDfRPdfD2)) {
      const logAbsD1 = Number.isFinite(d1)
        ? Math.log(Math.abs(d1))
        : Math.log(Math.abs(d1PerSqrtT)) + halfLogT;
      const gammaMag = expClamped(logDfRPdfD2 + logAbsD1 - 2 * (logS + logVol + halfLogT));
      const vegaMag = expClamped(logDfRPdfD2 + logAbsD1 - logVol);
      gamma = gammaMag === 0 ? 0 : gSign * gammaMag;
      vega = vegaMag === 0 ? 0 : gSign * vegaMag;
    }
  }

  return { price, delta, gamma, vega, impliedVol: vol };
}

/**
 * Analytic Log-Fused Down-and-In Barrier Put (Reiner-Rubinstein + BGK discrete shift)
 * with central finite-difference Greeks in dimensionless spot space.
 */
export function priceBarrierDownInPut(params: {
  spotUsd: number;
  strikeUsd: number;
  barrierUsd: number;
  tauYears: number;
  sigma: number;
  r: number;
  q: number;
  obsDtYears?: number;
}): BsOptionValuation {
  const evalPrice = (s: number, vol: number): number => {
    const k = params.strikeUsd;
    const t = Math.max(params.tauYears, 1e-6);
    const dt = Math.max(0, params.obsDtYears ?? 0);
    const hAdj = params.barrierUsd * Math.exp(-BGK_BETA * vol * Math.sqrt(dt));
    if (s <= hAdj || hAdj >= k) {
      return priceBlackScholesVanilla({
        spotUsd: s,
        strikeUsd: k,
        tauYears: t,
        sigma: vol,
        r: params.r,
        q: params.q,
        isPut: true,
      }).price;
    }
    const sqrtT = Math.sqrt(t);
    const vSqrtT = vol * sqrtT;
    const mu = (params.r - params.q) / (vol * vol) - 0.5;
    const dfR = Math.exp(-params.r * t);
    const dfQ = Math.exp(-params.q * t);
    const logHS = Math.log(hAdj / s);
    const logH2SK = Math.log((hAdj * hAdj) / (s * k));

    const x1 = Math.log(s / hAdj) / vSqrtT + (1 + mu) * vSqrtT;
    const y1 = logH2SK / vSqrtT + (1 + mu) * vSqrtT;
    const y2 = logHS / vSqrtT + (1 + mu) * vSqrtT;

    const term1 = -s * dfQ * normalCdf(-x1) + k * dfR * normalCdf(-x1 + vSqrtT);
    const logPow2Mu2 = 2 * (mu + 1) * logHS;
    const logPow2Mu = 2 * mu * logHS;

    const term2 =
      s *
        dfQ *
        (expTimesNormalCdfLogFused(logPow2Mu2, y1) - expTimesNormalCdfLogFused(logPow2Mu2, y2)) -
      k *
        dfR *
        (expTimesNormalCdfLogFused(logPow2Mu, y1 - vSqrtT) -
          expTimesNormalCdfLogFused(logPow2Mu, y2 - vSqrtT));

    const vanilla = priceBlackScholesVanilla({
      spotUsd: s,
      strikeUsd: k,
      tauYears: t,
      sigma: vol,
      r: params.r,
      q: params.q,
      isPut: true,
    }).price;
    return Math.max(0, Math.min(vanilla, term1 + term2));
  };

  const s = params.spotUsd;
  const vol = Math.max(params.sigma, 0.05);
  const p0 = evalPrice(s, vol);
  const ds = Math.max(s * 0.0025, Number.MIN_VALUE);
  const pUp = evalPrice(s + ds, vol);
  const pDn = evalPrice(s - ds, vol);
  const delta = (pUp - pDn) / (2 * ds);
  const gamma = (pUp - 2 * p0 + pDn) / (ds * ds);
  const dVol = 0.005;
  const vega = (evalPrice(s, vol + dVol) - evalPrice(s, Math.max(0.05, vol - dVol))) / (2 * dVol);

  return { price: p0, delta, gamma, vega, impliedVol: vol };
}

/**
 * Analytic Up-and-Out Barrier Call (Shark-Fin upside leg) via Reiner-Rubinstein + BGK shift.
 */
export function priceBarrierUpOutCall(params: {
  spotUsd: number;
  strikeUsd: number;
  barrierUsd: number;
  tauYears: number;
  sigma: number;
  r: number;
  q: number;
  obsDtYears?: number;
}): BsOptionValuation {
  const evalPrice = (s: number, vol: number): number => {
    const k = params.strikeUsd;
    const t = Math.max(params.tauYears, 1e-6);
    const dt = Math.max(0, params.obsDtYears ?? 0);
    const hAdj = params.barrierUsd * Math.exp(BGK_BETA * vol * Math.sqrt(dt));
    if (params.barrierUsd <= k || s >= hAdj || hAdj <= k) return 0;

    const sqrtT = Math.sqrt(t);
    const vSqrtT = vol * sqrtT;
    const mu = (params.r - params.q) / (vol * vol) - 0.5;
    const dfR = Math.exp(-params.r * t);
    const dfQ = Math.exp(-params.q * t);
    const logHS = Math.log(hAdj / s);
    const logH2SK = Math.log((hAdj * hAdj) / (s * k));

    const d1K = Math.log(s / k) / vSqrtT + (1 + mu) * vSqrtT;
    const d1H = Math.log(s / hAdj) / vSqrtT + (1 + mu) * vSqrtT;
    const y1 = logH2SK / vSqrtT + (1 + mu) * vSqrtT;
    const y2 = logHS / vSqrtT + (1 + mu) * vSqrtT;

    const direct =
      s * dfQ * (normalCdf(d1K) - normalCdf(d1H)) -
      k * dfR * (normalCdf(d1K - vSqrtT) - normalCdf(d1H - vSqrtT));
    const logPow2Mu2 = 2 * (mu + 1) * logHS;
    const logPow2Mu = 2 * mu * logHS;
    const image =
      s *
        dfQ *
        (expTimesNormalCdfLogFused(logPow2Mu2, -y1) -
          expTimesNormalCdfLogFused(logPow2Mu2, -y2)) -
      k *
        dfR *
        (expTimesNormalCdfLogFused(logPow2Mu, -y1 + vSqrtT) -
          expTimesNormalCdfLogFused(logPow2Mu, -y2 + vSqrtT));
    return Math.max(0, direct + image);
  };

  const s = params.spotUsd;
  const vol = Math.max(params.sigma, 0.05);
  const p0 = evalPrice(s, vol);
  const ds = Math.max(s * 0.0025, Number.MIN_VALUE);
  const pUp = evalPrice(s + ds, vol);
  const pDn = evalPrice(s - ds, vol);
  const delta = (pUp - pDn) / (2 * ds);
  const gamma = (pUp - 2 * p0 + pDn) / (ds * ds);
  const dVol = 0.005;
  const vega = (evalPrice(s, vol + dVol) - evalPrice(s, Math.max(0.05, vol - dVol))) / (2 * dVol);

  return { price: p0, delta, gamma, vega, impliedVol: vol };
}

function validateCustomLeg(leg: RfqLegSpec, idx: number): void {
  if (!Number.isFinite(leg.qtyPerShare)) {
    throw new RangeError(`Custom leg[${idx}] qtyPerShare must be finite`);
  }
  if (!Number.isFinite(leg.tauYears) || leg.tauYears <= 0) {
    throw new RangeError(`Custom leg[${idx}] tauYears must be finite and > 0`);
  }
  const needsPositiveStrike =
    leg.legKind === RfqLegKind.Option ||
    (leg.legKind === RfqLegKind.DigitalSimplex && !leg.isCreditDigital);
  if (
    !Number.isFinite(leg.strikeUsd) ||
    (needsPositiveStrike ? leg.strikeUsd <= 0 : leg.strikeUsd < 0)
  ) {
    throw new RangeError(
      `Custom leg[${idx}] strikeUsd must be finite and ${needsPositiveStrike ? "> 0" : ">= 0"}`
    );
  }
  if (leg.isBarrierDownIn && leg.isKnockOutCall) {
    throw new RangeError(
      `Custom leg[${idx}] cannot set both isBarrierDownIn and isKnockOutCall`
    );
  }
  if (leg.isBarrierDownIn || leg.isKnockOutCall) {
    if (
      typeof leg.barrierUsd !== "number" ||
      !Number.isFinite(leg.barrierUsd) ||
      leg.barrierUsd <= 0
    ) {
      throw new RangeError(
        `Custom leg[${idx}] requires finite barrierUsd > 0 when isBarrierDownIn or isKnockOutCall is set`
      );
    }
  } else if (
    leg.barrierUsd !== undefined &&
    (!Number.isFinite(leg.barrierUsd) || leg.barrierUsd <= 0)
  ) {
    throw new RangeError(`Custom leg[${idx}] barrierUsd must be finite and > 0`);
  }
  if (
    leg.survivalWeight !== undefined &&
    (!Number.isFinite(leg.survivalWeight) || leg.survivalWeight < 0 || leg.survivalWeight > 1)
  ) {
    throw new RangeError(`Custom leg[${idx}] survivalWeight must be finite in [0, 1]`);
  }
  if (
    leg.baseSpreadBps !== undefined &&
    (!Number.isFinite(leg.baseSpreadBps) || leg.baseSpreadBps < 0)
  ) {
    throw new RangeError(`Custom leg[${idx}] baseSpreadBps must be finite and >= 0`);
  }
  if (leg.advSelBps !== undefined && (!Number.isFinite(leg.advSelBps) || leg.advSelBps < 0)) {
    throw new RangeError(`Custom leg[${idx}] advSelBps must be finite and >= 0`);
  }
  if (
    leg.defaultProbAnnual !== undefined &&
    (!Number.isFinite(leg.defaultProbAnnual) ||
      leg.defaultProbAnnual < 0 ||
      leg.defaultProbAnnual > 1)
  ) {
    throw new RangeError(`Custom leg[${idx}] defaultProbAnnual must be finite in [0, 1]`);
  }
  if (
    leg.recoveryRate !== undefined &&
    (!Number.isFinite(leg.recoveryRate) || leg.recoveryRate < 0 || leg.recoveryRate > 1)
  ) {
    throw new RangeError(`Custom leg[${idx}] recoveryRate must be finite in [0, 1]`);
  }
}

function validateSviSurface(svi: SviSurfaceParams): void {
  if (
    !Number.isFinite(svi.a) ||
    !Number.isFinite(svi.b) ||
    !Number.isFinite(svi.rho) ||
    !Number.isFinite(svi.m) ||
    !Number.isFinite(svi.sigma) ||
    !Number.isFinite(svi.riskFreeRate) ||
    !Number.isFinite(svi.carryYield)
  ) {
    throw new RangeError("All SVI surface parameters must be finite");
  }
  if (svi.b < 0 || svi.b > 100) {
    throw new RangeError(`Invalid SVI b: ${svi.b}`);
  }
  if (svi.rho <= -1 || svi.rho >= 1) {
    throw new RangeError(`Invalid SVI rho (must be in (-1, 1)): ${svi.rho}`);
  }
  if (svi.sigma <= 0 || svi.sigma > 100) {
    throw new RangeError(`Invalid SVI sigma (must be in (0, 100]): ${svi.sigma}`);
  }
  if (Math.abs(svi.a) > 100 || Math.abs(svi.m) > 20) {
    throw new RangeError(`SVI a/m out of bounds: a=${svi.a}, m=${svi.m}`);
  }
  if (Math.abs(svi.riskFreeRate) > 5 || Math.abs(svi.carryYield) > 5) {
    throw new RangeError(
      `SVI rate/carry out of bounds: r=${svi.riskFreeRate}, q=${svi.carryYield}`
    );
  }
}

function validateRfqQuoterConfig(cfg: RfqQuoterConfig): void {
  if (
    !Number.isFinite(cfg.minEdgeBps) ||
    !Number.isFinite(cfg.inventorySpreadBps) ||
    !Number.isFinite(cfg.inventoryScaleUsd) ||
    !Number.isFinite(cfg.gammaChargeCoeff) ||
    !Number.isFinite(cfg.vegaChargeCoeff) ||
    !Number.isFinite(cfg.volOfVol) ||
    !Number.isFinite(cfg.hedgeHorizonYears) ||
    !Number.isFinite(cfg.jumpChargeCoeff) ||
    !Number.isFinite(cfg.barrierObsDtYears) ||
    !Number.isFinite(cfg.defaultQuoteTtlSec)
  ) {
    throw new RangeError("All RfqQuoterConfig numeric parameters must be finite");
  }
  if (
    cfg.inventorySpreadBps < 0 ||
    cfg.inventoryScaleUsd <= 0 ||
    cfg.gammaChargeCoeff < 0 ||
    cfg.vegaChargeCoeff < 0 ||
    cfg.volOfVol < 0 ||
    cfg.hedgeHorizonYears <= 0 ||
    cfg.jumpChargeCoeff < 0 ||
    cfg.barrierObsDtYears < 0 ||
    Math.trunc(cfg.defaultQuoteTtlSec) < 1
  ) {
    throw new RangeError("RfqQuoterConfig contains invalid negative or non-positive bounds");
  }
}

/**
 * Decompose any of the 14 canonical MERIDIAN structured templates (`0..=13`) into `<= 6` typed
 * legs matching `crates/meridian-structured-core/src/templates.rs::build_template_legs`.
 */
export function buildRfqTemplateLegs(req: StructuredRfqRequest): RfqLegSpec[] {
  const s = req.spotUsd;
  if (!Number.isFinite(s) || s <= 0) {
    throw new RangeError(`Invalid spotUsd: ${s}`);
  }
  if (req.tenorDays !== undefined && (!Number.isFinite(req.tenorDays) || req.tenorDays <= 0)) {
    throw new RangeError(`Invalid tenorDays: ${req.tenorDays}`);
  }

  if (req.customLegs && req.customLegs.length > 0) {
    if (req.customLegs.length > RFQ_MAX_CUSTOM_LEGS) {
      throw new RangeError(`Custom RFQ basket cannot exceed ${RFQ_MAX_CUSTOM_LEGS} legs`);
    }
    for (let i = 0; i < req.customLegs.length; i += 1) {
      validateCustomLeg(req.customLegs[i]!, i);
    }
    return req.customLegs.slice();
  }

  if (req.strikeUsd !== undefined && (!Number.isFinite(req.strikeUsd) || req.strikeUsd <= 0)) {
    throw new RangeError(`Invalid strikeUsd: ${req.strikeUsd}`);
  }
  if (req.barrierUsd !== undefined && (!Number.isFinite(req.barrierUsd) || req.barrierUsd <= 0)) {
    throw new RangeError(`Invalid barrierUsd: ${req.barrierUsd}`);
  }
  if (req.couponBps !== undefined && (!Number.isFinite(req.couponBps) || req.couponBps < 0)) {
    throw new RangeError(`Invalid couponBps: ${req.couponBps}`);
  }
  if (
    req.survivalWeight !== undefined &&
    (!Number.isFinite(req.survivalWeight) || req.survivalWeight <= 0)
  ) {
    throw new RangeError(`Invalid survivalWeight: ${req.survivalWeight}`);
  }
  if (
    req.clnDefaultProbBps !== undefined &&
    (!Number.isFinite(req.clnDefaultProbBps) || req.clnDefaultProbBps < 0)
  ) {
    throw new RangeError(`Invalid clnDefaultProbBps: ${req.clnDefaultProbBps}`);
  }
  if (
    req.clnRecoveryBps !== undefined &&
    (!Number.isFinite(req.clnRecoveryBps) || req.clnRecoveryBps < 0 || req.clnRecoveryBps > 10_000)
  ) {
    throw new RangeError(`Invalid clnRecoveryBps: ${req.clnRecoveryBps}`);
  }

  const tauYears = Math.max((req.tenorDays ?? 30) / 365, 1 / 365);
  const oneUsdSol = 1 / s;
  const strike = req.strikeUsd ?? s * 1.1;
  const barrier = req.barrierUsd ?? s * 0.75;
  const couponFrac = (req.couponBps ?? 750) / 10_000;
  const surv = Math.max(0.1, Math.min(1.0, req.survivalWeight ?? 0.65));

  switch (req.templateKind) {
    case StructuredTemplateKind.MbasisSol: {
      const halfBasis = oneUsdSol * 0.475;
      return [
        { legKind: RfqLegKind.Spot, qtyPerShare: halfBasis, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Spot, qtyPerShare: halfBasis, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Perp, qtyPerShare: -halfBasis * 2, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 0.05, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
      ];
    }
    case StructuredTemplateKind.SolAutocallable: {
      const kCall = req.strikeUsd ?? s;
      const hKi = Math.min(req.barrierUsd ?? s * 0.75, kCall * 0.95);
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        {
          legKind: RfqLegKind.Option,
          qtyPerShare: -oneUsdSol,
          strikeUsd: kCall,
          barrierUsd: hKi,
          tauYears,
          isPut: true,
          isBarrierDownIn: true,
          survivalWeight: surv,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
        {
          legKind: RfqLegKind.Option,
          qtyPerShare: -0.5 * oneUsdSol,
          strikeUsd: kCall,
          tauYears,
          isPut: false,
          survivalWeight: surv,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
        {
          legKind: RfqLegKind.DigitalSimplex,
          qtyPerShare: couponFrac,
          strikeUsd: kCall,
          tauYears: tauYears * 0.5,
          isAboveDigital: true,
          survivalWeight: 1.0,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
        {
          legKind: RfqLegKind.DigitalSimplex,
          qtyPerShare: couponFrac,
          strikeUsd: kCall,
          tauYears,
          isAboveDigital: true,
          survivalWeight: surv,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
      ];
    }
    case StructuredTemplateKind.SolCoveredCall: {
      return [
        { legKind: RfqLegKind.Spot, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        {
          legKind: RfqLegKind.Option,
          qtyPerShare: -oneUsdSol,
          strikeUsd: strike,
          tauYears,
          isPut: false,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
      ];
    }
    case StructuredTemplateKind.BasisTrade: {
      return [
        { legKind: RfqLegKind.Spot, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Perp, qtyPerShare: -oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
      ];
    }
    case StructuredTemplateKind.ReverseConvertible: {
      const kPut = req.strikeUsd ?? s * 0.9;
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        {
          legKind: RfqLegKind.Option,
          qtyPerShare: -oneUsdSol,
          strikeUsd: kPut,
          tauYears,
          isPut: true,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
      ];
    }
    case StructuredTemplateKind.PrincipalProtectedNote: {
      const kLow = req.barrierUsd ? Math.min(req.barrierUsd, strike) : s;
      const kHigh = req.barrierUsd ? Math.max(req.barrierUsd, strike) : Math.max(strike, s * 1.15);
      const part = Math.max(0.05, Math.min(1.0, (req.couponBps ?? 4_500) / 10_000));
      const callQty = oneUsdSol * part;
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        { legKind: RfqLegKind.Option, qtyPerShare: callQty, strikeUsd: kLow, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.Option, qtyPerShare: -callQty, strikeUsd: kHigh, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
      ];
    }
    case StructuredTemplateKind.DualCurrencyInvestment: {
      const kDci = req.strikeUsd ?? s * 1.08;
      if (kDci >= s) {
        return [
          { legKind: RfqLegKind.Spot, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
          { legKind: RfqLegKind.Option, qtyPerShare: -oneUsdSol, strikeUsd: kDci, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
        ];
      }
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        { legKind: RfqLegKind.Option, qtyPerShare: -oneUsdSol, strikeUsd: kDci, tauYears, isPut: true, baseSpreadBps: 3, advSelBps: 16 },
      ];
    }
    case StructuredTemplateKind.SharkFin: {
      const kSf = req.strikeUsd ?? s;
      const hKo = Math.max(req.barrierUsd ?? s * 1.25, kSf * 1.05);
      const rebate = (req.couponBps ?? 400) / 10_000;
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        {
          legKind: RfqLegKind.Option,
          qtyPerShare: 0.5 * oneUsdSol,
          strikeUsd: kSf,
          barrierUsd: hKo,
          tauYears,
          isPut: false,
          isKnockOutCall: true,
          survivalWeight:
            req.survivalWeight !== undefined
              ? Math.max(0.1, Math.min(1.0, req.survivalWeight))
              : 1.0,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
        {
          legKind: RfqLegKind.DigitalSimplex,
          qtyPerShare: rebate,
          strikeUsd: hKo,
          tauYears,
          isAboveDigital: true,
          baseSpreadBps: 3,
          advSelBps: 16,
        },
      ];
    }
    case StructuredTemplateKind.LeveragedBooster: {
      const kCap = req.strikeUsd ?? s * 1.2;
      const kFloor = Math.min(req.barrierUsd ?? s * 0.85, kCap * 0.95);
      const twoX = 2 * oneUsdSol;
      return [
        { legKind: RfqLegKind.Perp, qtyPerShare: twoX, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Option, qtyPerShare: twoX, strikeUsd: kFloor, tauYears, isPut: true, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.Option, qtyPerShare: -twoX, strikeUsd: kCap, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
      ];
    }
    case StructuredTemplateKind.CreditLinkedNote: {
      const defaultProb = (req.clnDefaultProbBps ?? 350) / 10_000;
      const recovery = (req.clnRecoveryBps ?? 2_000) / 10_000;
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        {
          legKind: RfqLegKind.DigitalSimplex,
          qtyPerShare: -1.0,
          strikeUsd: 0,
          tauYears,
          isCreditDigital: true,
          defaultProbAnnual: defaultProb,
          recoveryRate: recovery,
          baseSpreadBps: 4,
          advSelBps: 20,
        },
      ];
    }
    case StructuredTemplateKind.ExchangeTradedNote: {
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        {
          legKind: RfqLegKind.Perp,
          qtyPerShare: oneUsdSol,
          strikeUsd: s,
          tauYears,
          isSquaredOrFundSwap: req.etnIsSquared ?? true,
          baseSpreadBps: 3,
          advSelBps: 10,
        },
      ];
    }
    case StructuredTemplateKind.RangeAccrual: {
      const kLo = req.barrierUsd ?? s * 0.85;
      const kHi = Math.max(req.strikeUsd ?? s * 1.15, kLo * 1.05);
      const bucket = ((req.couponBps ?? 1_000) / 10_000) * 0.5;
      return [
        { legKind: RfqLegKind.FixedYield, qtyPerShare: 1.0, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 2 },
        { legKind: RfqLegKind.DigitalSimplex, qtyPerShare: bucket, strikeUsd: kLo, tauYears: tauYears * 0.5, isAboveDigital: true, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.DigitalSimplex, qtyPerShare: -bucket, strikeUsd: kHi, tauYears: tauYears * 0.5, isAboveDigital: true, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.DigitalSimplex, qtyPerShare: bucket, strikeUsd: kLo, tauYears, isAboveDigital: true, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.DigitalSimplex, qtyPerShare: -bucket, strikeUsd: kHi, tauYears, isAboveDigital: true, baseSpreadBps: 3, advSelBps: 16 },
      ];
    }
    case StructuredTemplateKind.FixedYield: {
      return [
        { legKind: RfqLegKind.Spot, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Perp, qtyPerShare: -oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Perp, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, isSquaredOrFundSwap: true, baseSpreadBps: 3, advSelBps: 7 },
      ];
    }
    case StructuredTemplateKind.DeltaNeutralYield: {
      const kSc = Math.max(req.strikeUsd ?? s * 1.15, s * 1.05);
      const kSp = Math.min(barrier, s * 0.95);
      const kLc = kSc + Math.max(kSc - s, s * 0.1);
      const kLp = Math.max(kSp * 0.5, kSp - Math.max((s - kSp) * 0.8, s * 0.1));
      const half = 0.5 * oneUsdSol;
      return [
        { legKind: RfqLegKind.Spot, qtyPerShare: oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Perp, qtyPerShare: -oneUsdSol, strikeUsd: 0, tauYears, baseSpreadBps: 2, advSelBps: 8 },
        { legKind: RfqLegKind.Option, qtyPerShare: -half, strikeUsd: kSc, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.Option, qtyPerShare: half, strikeUsd: kLc, tauYears, isPut: false, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.Option, qtyPerShare: -half, strikeUsd: kSp, tauYears, isPut: true, baseSpreadBps: 3, advSelBps: 16 },
        { legKind: RfqLegKind.Option, qtyPerShare: half, strikeUsd: kLp, tauYears, isPut: true, baseSpreadBps: 3, advSelBps: 16 },
      ];
    }
  }
}

/**
 * Price any of the 14 MERIDIAN structured templates (or custom `<= 6`-leg basket)
 * and compute net Greeks, leg-by-leg benchmark spread, and maker RFQ quote spread
 * with hard `>= 10 bps` institutional minimum edge floor.
 */
export function priceStructuredRfq(
  req: StructuredRfqRequest,
  configOverrides?: Partial<RfqQuoterConfig>
): RfqPricingBreakdown {
  if (req.sharesE6 <= 0n || req.sharesE6 > RFQ_U64_MAX) {
    throw new RangeError(`sharesE6 must be in [1, ${RFQ_U64_MAX}], got ${req.sharesE6}`);
  }
  const navPerShareMicro = req.navPerShareMicro ?? MICRO_SCALE_BIGINT;
  if (navPerShareMicro <= 0n || navPerShareMicro > RFQ_U64_MAX) {
    throw new RangeError(
      `navPerShareMicro must be in [1, ${RFQ_U64_MAX}], got ${navPerShareMicro}`
    );
  }
  if (req.tenorDays !== undefined && (!Number.isFinite(req.tenorDays) || req.tenorDays <= 0)) {
    throw new RangeError(`tenorDays must be finite and > 0, got ${req.tenorDays}`);
  }
  if (req.makerInventoryDeltaUsd !== undefined && !Number.isFinite(req.makerInventoryDeltaUsd)) {
    throw new RangeError(`makerInventoryDeltaUsd must be finite, got ${req.makerInventoryDeltaUsd}`);
  }

  const rawMinEdgeBps = configOverrides?.minEdgeBps ?? DEFAULT_RFQ_QUOTER_CONFIG.minEdgeBps;
  if (!Number.isFinite(rawMinEdgeBps)) {
    throw new RangeError(`minEdgeBps must be finite, got ${rawMinEdgeBps}`);
  }
  const cfg: RfqQuoterConfig = {
    ...DEFAULT_RFQ_QUOTER_CONFIG,
    ...(configOverrides ?? {}),
    minEdgeBps: Math.max(MIN_INSTITUTIONAL_RFQ_EDGE_BPS, rawMinEdgeBps),
  };
  validateRfqQuoterConfig(cfg);

  const svi: SviSurfaceParams = {
    ...DEFAULT_SVI_SURFACE,
    ...(req.svi ?? {}),
  };
  validateSviSurface(svi);

  const legs = buildRfqTemplateLegs(req);
  const sharesFloat = Number(req.sharesE6) / MICRO_SCALE;
  const navUsd = Number(navPerShareMicro) / MICRO_SCALE;
  const notionalUsd = Math.max(1e-6, sharesFloat * navUsd);
  if (!Number.isFinite(notionalUsd) || notionalUsd <= 0) {
    throw new RangeError(`Computed notionalUsd is not finite/positive: ${notionalUsd}`);
  }
  const sideSign = req.side === 0 ? 1 : -1;
  const s = req.spotUsd;
  const atmTau = Math.max((req.tenorDays ?? 30) / 365, 1 / 365);
  const impliedVolAtm = evalSviImpliedVol(s, s, atmTau, svi);

  let fairValueUsd = 0;
  let netDeltaUsd = 0;
  let netGammaUsd = 0;
  let netVegaUsd = 0;
  let jumpRiskUsd = 0;
  let legByLegSpreadUsd = 0;
  let baseFeeUsd = 0;

  for (const leg of legs) {
    const surv = Math.max(0, Math.min(1, leg.survivalWeight ?? 1.0));
    const qty = leg.qtyPerShare * sharesFloat * sideSign * surv;
    const absQty = Math.abs(qty);
    const tau = Math.max(leg.tauYears, 1 / 8_760);
    const baseBps = leg.baseSpreadBps ?? 3;
    const advBps = leg.advSelBps ?? 10;

    if (leg.legKind === RfqLegKind.FixedYield) {
      const df = Math.exp(-svi.riskFreeRate * tau);
      fairValueUsd += qty * df;
      const legNotional = absQty;
      baseFeeUsd += (legNotional * baseBps) / 10_000;
      legByLegSpreadUsd += (legNotional * (baseBps + advBps)) / 10_000;
    } else if (leg.legKind === RfqLegKind.Spot || leg.legKind === RfqLegKind.Perp) {
      const legNotional = absQty * s;
      if (leg.isSquaredOrFundSwap && req.templateKind === StructuredTemplateKind.ExchangeTradedNote) {
        // #9 SOL^2 quadratic ETN: delta = 2 * qty * S, dollar gamma = 2 * qty * S^2
        const s0 = leg.strikeUsd > 0 ? leg.strikeUsd : s;
        fairValueUsd += qty * ((s * s) / s0);
        netDeltaUsd += 2 * qty * ((s * s) / s0);
        netGammaUsd += 2 * qty * ((s * s) / s0);
      } else if (leg.isSquaredOrFundSwap && req.templateKind === StructuredTemplateKind.FixedYield) {
        // #8 SOL-FUND-SWAP rate-duration & 15% basis-leakage risk
        fairValueUsd += qty * s * svi.riskFreeRate * tau;
        jumpRiskUsd += legNotional * 0.15 * Math.sqrt(tau) * 0.1;
      } else {
        fairValueUsd += qty * s;
        netDeltaUsd += qty * s;
      }
      baseFeeUsd += (legNotional * baseBps) / 10_000;
      legByLegSpreadUsd += (legNotional * (baseBps + advBps)) / 10_000;
    } else if (leg.legKind === RfqLegKind.Option) {
      const k = Math.max(leg.strikeUsd, Number.MIN_VALUE);
      const vol = evalSviImpliedVol(s, k, tau, svi);
      let val: BsOptionValuation;
      if (leg.isBarrierDownIn && leg.barrierUsd && leg.barrierUsd > 0) {
        val = priceBarrierDownInPut({
          spotUsd: s,
          strikeUsd: k,
          barrierUsd: leg.barrierUsd,
          tauYears: tau,
          sigma: vol,
          r: svi.riskFreeRate,
          q: svi.carryYield,
          obsDtYears: cfg.barrierObsDtYears,
        });
        jumpRiskUsd += absQty * s * 0.015;
      } else if (leg.isKnockOutCall && leg.barrierUsd !== undefined && leg.barrierUsd > 0) {
        val = priceBarrierUpOutCall({
          spotUsd: s,
          strikeUsd: k,
          barrierUsd: leg.barrierUsd,
          tauYears: tau,
          sigma: vol,
          r: svi.riskFreeRate,
          q: svi.carryYield,
          obsDtYears: cfg.barrierObsDtYears,
        });
        jumpRiskUsd += absQty * s * 0.012;
      } else {
        val = priceBlackScholesVanilla({
          spotUsd: s,
          strikeUsd: k,
          tauYears: tau,
          sigma: vol,
          r: svi.riskFreeRate,
          q: svi.carryYield,
          isPut: Boolean(leg.isPut),
        });
      }
      fairValueUsd += qty * val.price;
      netDeltaUsd += qty * val.delta * s;
      netGammaUsd += qty * val.gamma * s * s;
      netVegaUsd += qty * val.vega;
      const legNotional = absQty * s;
      baseFeeUsd += (legNotional * baseBps) / 10_000;
      legByLegSpreadUsd += (legNotional * (baseBps + advBps)) / 10_000;
    } else if (leg.legKind === RfqLegKind.DigitalSimplex) {
      if (leg.isCreditDigital) {
        const pd = Math.max(0.001, Math.min(0.95, leg.defaultProbAnnual ?? 0.035));
        const rec = Math.max(0, Math.min(0.95, leg.recoveryRate ?? 0.2));
        const lgd = 1 - rec;
        const pDef = 1 - Math.exp(-pd * tau);
        const df = Math.exp(-svi.riskFreeRate * tau);
        fairValueUsd += qty * df * pDef * lgd;
        jumpRiskUsd += absQty * lgd * Math.sqrt(pDef * (1 - pDef)) * 0.12;
        const legNotional = absQty;
        baseFeeUsd += (legNotional * baseBps) / 10_000;
        legByLegSpreadUsd += (legNotional * (baseBps + advBps)) / 10_000;
      } else {
        const k = Math.max(leg.strikeUsd, Number.MIN_VALUE);
        const vol = evalSviImpliedVol(s, k, tau, svi);
        const val = priceBlackScholesDigital({
          spotUsd: s,
          strikeUsd: k,
          tauYears: tau,
          sigma: vol,
          r: svi.riskFreeRate,
          q: svi.carryYield,
          isAbove: leg.isAboveDigital !== false,
        });
        fairValueUsd += qty * val.price;
        netDeltaUsd += qty * val.delta * s;
        netGammaUsd += qty * val.gamma * s * s;
        netVegaUsd += qty * val.vega;
        jumpRiskUsd += absQty * 0.025;
        const legNotional = absQty;
        baseFeeUsd += (legNotional * baseBps) / 10_000;
        legByLegSpreadUsd += (legNotional * (baseBps + advBps)) / 10_000;
      }
    }
  }

  // Net-risk charges (maker takes `-netDeltaUsd`, `-netGammaUsd`, `-netVegaUsd` when user trades)
  const baseEdgeUsd = (notionalUsd * cfg.minEdgeBps) / 10_000;

  // Quadratic inventory potential charge: (q_after^2 - q_before^2) / (2 * invScale^2).
  // Strictly larger when the trade compounds existing maker delta; strictly smaller (down to 0)
  // when the trade reduces existing maker delta (total quote edge still floored at >= minEdgeBps).
  const makerInv = req.makerInventoryDeltaUsd ?? 0;
  const makerDeltaAfter = makerInv - netDeltaUsd;
  const invScale = Math.max(cfg.inventoryScaleUsd, 1);
  const quadDeltaVar =
    (makerDeltaAfter * makerDeltaAfter - makerInv * makerInv) / (2 * invScale * invScale);
  const alignedLinearRatio =
    (Math.abs(makerDeltaAfter) - Math.abs(makerInv)) / invScale;
  const netDeltaRiskBps =
    (Math.abs(netDeltaUsd) / Math.max(notionalUsd, 1)) * (cfg.inventorySpreadBps * 0.25);
  const invSkewBps = Math.max(
    0,
    netDeltaRiskBps +
      Math.max(0, quadDeltaVar) * cfg.inventorySpreadBps * 4 +
      Math.max(0, alignedLinearRatio) * cfg.inventorySpreadBps * 0.5
  );
  const inventoryChargeUsd = (notionalUsd * invSkewBps) / 10_000;

  const sigmaMoveSq = impliedVolAtm * impliedVolAtm * cfg.hedgeHorizonYears;
  const gammaChargeUsd = 0.5 * cfg.gammaChargeCoeff * Math.abs(netGammaUsd) * sigmaMoveSq;
  const vegaChargeUsd = cfg.vegaChargeCoeff * Math.abs(netVegaUsd) * cfg.volOfVol * Math.sqrt(cfg.hedgeHorizonYears);
  const jumpChargeUsd = cfg.jumpChargeCoeff * jumpRiskUsd;

  const rawSpreadUsd =
    baseEdgeUsd + inventoryChargeUsd + gammaChargeUsd + vegaChargeUsd + jumpChargeUsd;
  const minFloorUsd = Math.max(baseEdgeUsd, baseFeeUsd);
  const totalQuoteSpreadUsd = Math.max(rawSpreadUsd, minFloorUsd);
  if (!Number.isFinite(totalQuoteSpreadUsd) || totalQuoteSpreadUsd < 0) {
    throw new RangeError(`Computed totalQuoteSpreadUsd is invalid: ${totalQuoteSpreadUsd}`);
  }
  const spreadMicroCeil = Math.ceil(totalQuoteSpreadUsd * MICRO_SCALE);
  if (!Number.isFinite(spreadMicroCeil) || spreadMicroCeil > Number.MAX_SAFE_INTEGER) {
    throw new RangeError(`Computed quoteSpreadMicro exceeds safe bounds: ${spreadMicroCeil}`);
  }
  const quoteSpreadMicro = BigInt(Math.max(1, spreadMicroCeil));
  if (quoteSpreadMicro > RFQ_U64_MAX) {
    throw new RangeError(`quoteSpreadMicro exceeds u64::MAX: ${quoteSpreadMicro}`);
  }
  const effectiveEdgeBps = (Number(quoteSpreadMicro) / MICRO_SCALE / notionalUsd) * 10_000;
  const legByLegSpreadBps = (legByLegSpreadUsd / notionalUsd) * 10_000;
  const netRiskDiscountBps = Math.max(0, legByLegSpreadBps - effectiveEdgeBps);

  return {
    templateKind: req.templateKind,
    legCount: legs.length,
    notionalUsd,
    fairValueUsd,
    impliedVolAtm,
    netDeltaUsd,
    netGammaUsd,
    netVegaUsd,
    jumpRiskUsd,
    baseEdgeUsd,
    inventoryChargeUsd,
    gammaChargeUsd,
    vegaChargeUsd,
    jumpChargeUsd,
    legByLegSpreadUsd,
    legByLegSpreadBps,
    totalQuoteSpreadUsd,
    effectiveEdgeBps,
    netRiskDiscountBps,
    quoteSpreadMicro,
  };
}

/**
 * Encode `StructuredRfqQuoteMsg` into its exact 184-byte canonical wire representation
 * matching `crates/meridian-structured-core/src/payloads.rs::StructuredRfqQuoteMsg::encode()`.
 */
export function encodeRfqQuoteMessage184(fields: {
  programId?: PublicKey | Uint8Array;
  seriesPubkey: PublicKey | Uint8Array;
  makerPubkey: PublicKey | Uint8Array;
  takerPubkey?: PublicKey | Uint8Array;
  side: 0 | 1;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
}): Uint8Array {
  if (fields.side !== 0 && fields.side !== 1) {
    throw new RangeError(`RFQ side must be 0 or 1, got ${String(fields.side)}`);
  }
  if (fields.shares <= 0n || fields.shares > RFQ_U64_MAX) {
    throw new RangeError(`RFQ shares must be in [1, ${RFQ_U64_MAX}], got ${fields.shares}`);
  }
  if (fields.quoteSpreadMicro <= 0n || fields.quoteSpreadMicro > RFQ_U64_MAX) {
    throw new RangeError(
      `RFQ quoteSpreadMicro must be in [1, ${RFQ_U64_MAX}], got ${fields.quoteSpreadMicro}`
    );
  }
  if (fields.expiryTsS < RFQ_I64_MIN || fields.expiryTsS > RFQ_I64_MAX) {
    throw new RangeError(
      `RFQ expiryTsS must be in [${RFQ_I64_MIN}, ${RFQ_I64_MAX}], got ${fields.expiryTsS}`
    );
  }
  if (fields.nonce < 0n || fields.nonce > RFQ_U64_MAX) {
    throw new RangeError(`RFQ nonce must be in [0, ${RFQ_U64_MAX}], got ${fields.nonce}`);
  }
  const out = new Uint8Array(STRUCTURED_RFQ_QUOTE_MSG_SIZE);
  const programIdBytes = fields.programId
    ? toPubkeyBytes32(fields.programId)
    : MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES;
  const seriesBytes = toPubkeyBytes32(fields.seriesPubkey);
  const makerBytes = toPubkeyBytes32(fields.makerPubkey);
  const takerBytes = fields.takerPubkey ? toPubkeyBytes32(fields.takerPubkey) : new Uint8Array(32);

  out.set(RFQ_DOMAIN_BYTES, 0);        // [0..16]   b"MERIDIAN_RFQ_V1\0"
  out.set(programIdBytes, 16);         // [16..48]  program_id
  out.set(seriesBytes, 48);            // [48..80]  series_pubkey
  out.set(makerBytes, 80);             // [80..112] maker_pubkey
  out.set(takerBytes, 112);            // [112..144] taker_pubkey
  out[144] = fields.side & 0xff;       // [144]     side
  // [145..152] _pad = 7 zero bytes (already zero-initialized)
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setBigUint64(152, fields.shares, true);           // [152..160] shares u64 LE
  view.setBigUint64(160, fields.quoteSpreadMicro, true); // [160..168] quote_spread_micro u64 LE
  view.setBigInt64(168, fields.expiryTsS, true);         // [168..176] expiry_ts_s i64 LE
  view.setBigUint64(176, fields.nonce, true);            // [176..184] nonce u64 LE
  return out;
}

/**
 * Decode a 184-byte `StructuredRfqQuoteMsg` buffer back into structured fields.
 */
export function decodeRfqQuoteMessage184(bytes: Uint8Array): StructuredRfqQuoteFields {
  if (bytes.length !== RFQ_QUOTE_MSG_LEN) {
    throw new Error(`Expected ${RFQ_QUOTE_MSG_LEN}-byte RFQ message, got ${bytes.length}`);
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const sideRaw = view.getUint8(144);
  if (sideRaw !== 0 && sideRaw !== 1) {
    throw new Error(`Invalid RFQ side byte: ${sideRaw}`);
  }
  return {
    domain: bytes.slice(0, 16),
    programId: bytes.slice(16, 48),
    seriesPubkey: bytes.slice(48, 80),
    makerPubkey: bytes.slice(80, 112),
    takerPubkey: bytes.slice(112, 144),
    side: sideRaw,
    shares: view.getBigUint64(152, true),
    quoteSpreadMicro: view.getBigUint64(160, true),
    expiryTsS: view.getBigInt64(168, true),
    nonce: view.getBigUint64(176, true),
  };
}

/**
 * Verify a signed RFQ quote locally against every check enforced on-chain by
 * `crates/meridian-structured-svm/src/cpi.rs::verify_maker_rfq_ed25519` and
 * `crates/meridian-structured-core/src/op_amm.rs::validate_rfq_quote_msg`.
 */
export function verifySignedRfqQuoteLocally(params: {
  messageBytes: Uint8Array;
  signature: Uint8Array;
  expectedProgramId: PublicKey | Uint8Array;
  expectedSeriesPubkey: PublicKey | Uint8Array;
  expectedTakerPubkey: PublicKey | Uint8Array;
  expectedSide: 0 | 1;
  requestedSharesE6: bigint;
  nowTsS: bigint;
  minReplayNonce: bigint;
}): { ok: boolean; reason?: string; fields?: StructuredRfqQuoteFields } {
  if (params.messageBytes.length !== RFQ_QUOTE_MSG_LEN) {
    return { ok: false, reason: "Invalid message length" };
  }
  if (params.signature.length !== 64) {
    return { ok: false, reason: "Invalid signature length" };
  }
  const fields = decodeRfqQuoteMessage184(params.messageBytes);
  for (let i = 0; i < 16; i += 1) {
    if (fields.domain[i] !== RFQ_DOMAIN_BYTES[i]) {
      return { ok: false, reason: "Invalid RFQ domain prefix" };
    }
  }
  const expProg = toPubkeyBytes32(params.expectedProgramId);
  const expSeries = toPubkeyBytes32(params.expectedSeriesPubkey);
  const expTaker = toPubkeyBytes32(params.expectedTakerPubkey);
  for (let i = 0; i < 32; i += 1) {
    if (fields.programId[i] !== expProg[i]) return { ok: false, reason: "Program ID mismatch" };
    if (fields.seriesPubkey[i] !== expSeries[i]) return { ok: false, reason: "Series mismatch" };
  }
  let takerIsZero = true;
  for (let i = 0; i < 32; i += 1) {
    if (fields.takerPubkey[i] !== 0) {
      takerIsZero = false;
      break;
    }
  }
  if (!takerIsZero) {
    for (let i = 0; i < 32; i += 1) {
      if (fields.takerPubkey[i] !== expTaker[i]) return { ok: false, reason: "Taker mismatch" };
    }
  }
  if (fields.side !== params.expectedSide) {
    return { ok: false, reason: "Side mismatch" };
  }
  if (params.requestedSharesE6 <= 0n || fields.shares < params.requestedSharesE6) {
    return { ok: false, reason: "Insufficient quoted shares" };
  }
  if (params.nowTsS > fields.expiryTsS) {
    return { ok: false, reason: "RFQ quote expired" };
  }
  if (fields.nonce <= 0n || fields.nonce >= RFQ_U64_MAX) {
    return { ok: false, reason: "RFQ nonce must satisfy 0 < nonce < u64::MAX" };
  }
  if (fields.nonce <= params.minReplayNonce) {
    return { ok: false, reason: "RFQ replay nonce too low" };
  }
  if (fields.nonce > params.minReplayNonce + RFQ_MAX_NONCE_JUMP) {
    return { ok: false, reason: "RFQ nonce exceeds max replay jump (+1,000,000)" };
  }
  if (fields.quoteSpreadMicro <= 0n) {
    return { ok: false, reason: "Quote spread must be positive" };
  }
  const sigValid = verifyEd25519(params.signature, params.messageBytes, fields.makerPubkey);
  if (!sigValid) {
    return { ok: false, reason: "Ed25519 signature verification failed" };
  }
  return { ok: true, fields };
}

/**
 * Authorized Maker RFQ Ed25519 Quoting Engine for all 14 MERIDIAN structured templates
 * and custom `<= 6`-leg baskets.
 */
export class RfqMakerQuoter {
  private readonly makerKeypair: Keypair;
  private readonly config: RfqQuoterConfig;
  private lastNonce = 0n;

  constructor(makerKeypair: Keypair, configOverrides?: Partial<RfqQuoterConfig>) {
    this.makerKeypair = makerKeypair;
    const rawMinEdgeBps = configOverrides?.minEdgeBps ?? DEFAULT_RFQ_QUOTER_CONFIG.minEdgeBps;
    if (!Number.isFinite(rawMinEdgeBps)) {
      throw new RangeError(`minEdgeBps must be finite, got ${rawMinEdgeBps}`);
    }
    this.config = {
      ...DEFAULT_RFQ_QUOTER_CONFIG,
      ...(configOverrides ?? {}),
      minEdgeBps: Math.max(MIN_INSTITUTIONAL_RFQ_EDGE_BPS, rawMinEdgeBps),
    };
    validateRfqQuoterConfig(this.config);
  }

  public getMakerPubkey(): PublicKey {
    return this.makerKeypair.publicKey;
  }

  public getConfig(): RfqQuoterConfig {
    return { ...this.config };
  }

  public nextNonce(minReplayNonce = 0n): bigint {
    if (minReplayNonce < 0n || minReplayNonce >= RFQ_U64_MAX - 1n) {
      throw new RangeError(`minReplayNonce out of range: ${minReplayNonce}`);
    }
    const base = minReplayNonce > this.lastNonce ? minReplayNonce : this.lastNonce;
    const next = base + 1n;
    if (next >= RFQ_U64_MAX) {
      throw new RangeError(`Next RFQ nonce would reach u64::MAX (${next})`);
    }
    this.lastNonce = next;
    return this.lastNonce;
  }

  public price(req: StructuredRfqRequest): RfqPricingBreakdown {
    return priceStructuredRfq(req, this.config);
  }

  /**
   * Price the requested structured product, construct the exact 184-byte `StructuredRfqQuoteMsg`,
   * sign with Ed25519, verify locally before returning, and build the `0xFFFF` Solana
   * `Ed25519SigVerify` precompile instruction ready for `0x82 MintStructuredNote`.
   */
  public quoteAndSign(req: StructuredRfqRequest): SignedRfqQuote {
    if (req.nonce <= 0n || req.nonce >= RFQ_U64_MAX) {
      throw new RangeError(`RFQ nonce must satisfy 0 < nonce < u64::MAX, got ${req.nonce}`);
    }
    const minReplayNonce = req.minReplayNonce ?? this.lastNonce;
    if (minReplayNonce < 0n || minReplayNonce > RFQ_U64_MAX) {
      throw new RangeError(`minReplayNonce out of u64 range: ${minReplayNonce}`);
    }
    if (req.minReplayNonce !== undefined && req.nonce <= req.minReplayNonce) {
      throw new RangeError(
        `RFQ nonce (${req.nonce}) must be strictly greater than minReplayNonce (${req.minReplayNonce})`
      );
    }
    if (req.nonce > minReplayNonce + RFQ_MAX_NONCE_JUMP) {
      throw new RangeError(
        `RFQ nonce (${req.nonce}) exceeds minReplayNonce + ${RFQ_MAX_NONCE_JUMP} (${minReplayNonce + RFQ_MAX_NONCE_JUMP})`
      );
    }
    const pricing = this.price(req);
    const expiryTsS =
      req.expiryTsS ?? req.nowTsS + BigInt(Math.trunc(this.config.defaultQuoteTtlSec));
    if (expiryTsS < req.nowTsS) {
      throw new RangeError(`Quote expiryTsS (${expiryTsS}) cannot precede nowTsS (${req.nowTsS})`);
    }
    const programIdBytes = req.programId
      ? toPubkeyBytes32(req.programId)
      : this.config.structuredProgramId
        ? toPubkeyBytes32(this.config.structuredProgramId)
        : MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES;

    const messageBytes = encodeRfqQuoteMessage184({
      programId: programIdBytes,
      seriesPubkey: req.seriesPubkey,
      makerPubkey: this.makerKeypair.publicKey,
      takerPubkey: req.takerPubkey,
      side: req.side,
      shares: req.sharesE6,
      quoteSpreadMicro: pricing.quoteSpreadMicro,
      expiryTsS,
      nonce: req.nonce,
    });

    const { signature, publicKey } = signEd25519(messageBytes, this.makerKeypair.secretKey);
    const verifiedLocally = verifyEd25519(signature, messageBytes, publicKey);
    if (!verifiedLocally) {
      throw new Error("Local Ed25519 verification of signed RFQ quote failed");
    }

    const ed25519VerifyIx = buildEd25519SigVerifyInstruction([
      {
        publicKey,
        signature,
        message: messageBytes,
      },
    ]);

    if (req.nonce > this.lastNonce) {
      this.lastNonce = req.nonce;
    }

    return {
      pricing,
      fields: decodeRfqQuoteMessage184(messageBytes),
      messageBytes,
      signature,
      makerPubkey: this.makerKeypair.publicKey,
      verifiedLocally,
      ed25519VerifyIx,
      mintNoteRfqArgs: {
        useRfq: 1,
        rfqNonce: req.nonce,
        rfqExpiryTsS: expiryTsS,
        rfqQuoteSpreadMicro: pricing.quoteSpreadMicro,
      },
    };
  }
}
