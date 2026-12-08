/**
 * MERIDIAN v2 — Institutional `mLP` Delta-Hedged Avellaneda-Stoikov Quoting Engine
 * (Blueprint §4.1–§4.2).
 *
 * Enforces hard clearinghouse risk invariants:
 * - Per-market inventory cap `|inv_m_usd| <= 2%` (`200 bps`) of `mLP` TVL
 *   (aggressive skew at `>= 80%`, one-sided reduce-only suppression at `>= 100%`).
 * - Portfolio-wide net delta cap `|portfolioDeltaUsd| <= 5%` (`500 bps`) of `mLP` TVL
 *   with automatic perp delta-hedge order generation.
 * - Single-product OP-AMM underwriting cap `<= 25%` (`2_500 bps`) of `mLP` TVL.
 * - SPAN margin utilization cap `<= 80%` (`8_000 bps`).
 * - 1-Slot Instant Cancelable CLOB Cash Covenant:
 *   `seniorCreditLineMicro <= min(0.132 * seniorTvlMicro, instantCancelableClobCashMicro)`
 *   (plus on-chain `85%` CLOB-cash safety headroom matching `stage2_clearing.rs`).
 */

export const MLP_PER_MARKET_INV_CAP_BPS = 200;
export const MLP_INV_AGGRESSIVE_SKEW_RATIO = 0.8;
export const MLP_PORTFOLIO_NET_DELTA_CAP_BPS = 500;
export const MLP_SINGLE_PRODUCT_OPAMM_CAP_BPS = 2_500;
export const MLP_SPAN_UTIL_CAP_BPS = 8_000;
export const SENIOR_CREDIT_LINE_TVL_CAP_BPS = 1_320;
export const SENIOR_LOAN_ONCHAIN_CLOB_COVENANT_BPS = 8_500;
export const BPS_DENOM = 10_000;
export const BPS_DENOM_BIGINT = 10_000n;

export interface MlpAsQuoterConfig {
  /** Avellaneda-Stoikov risk aversion parameter `gamma > 0` */
  gamma: number;
  /** Avellaneda-Stoikov order arrival intensity `k > 0` */
  orderArrivalK: number;
  /** Minimum half-spread floor in bps before fee add-on */
  minHalfSpreadBps: number;
  /** Maximum half-spread cap in bps */
  maxHalfSpreadBps: number;
  /** Taker/maker fee buffer added to half-spread floor (bps) */
  feeFloorBps: number;
  /** Baseline annualized volatility used for regime scaling (e.g. 0.75 = 75%) */
  volRegimeBaseline: number;
  /** Minimum volatility regime scaling multiplier */
  volRegimeMinScale: number;
  /** Maximum volatility regime scaling multiplier */
  volRegimeMaxScale: number;
  /** Hard per-market inventory cap in bps of `mLP` TVL (`200` = 2.0%) */
  perMarketInvCapBps: number;
  /** Inventory utilization ratio where aggressive skew begins (`0.80` = 80%) */
  aggressiveSkewStartRatio: number;
  /** Additional spread multiplier on the inventory-increasing side at 100% cap */
  aggressiveSkewMultiplier: number;
  /** Hard portfolio-wide net delta cap in bps of `mLP` TVL (`500` = 5.0%) */
  portfolioNetDeltaCapBps: number;
  /** Target residual delta ratio after hedging (`0.0` = fully delta-neutral) */
  hedgeTargetDeltaRatio: number;
  /** Hard single-product OP-AMM underwriting cap in bps of `mLP` TVL (`2_500` = 25.0%) */
  singleProductOpAmmCapBps: number;
  /** Hard SPAN initial-margin utilization cap in bps (`8_000` = 80.0%) */
  spanUtilCapBps: number;
  /** Blueprint §4.2 Senior credit-line TVL cap in bps (`1_320` = 13.2% of Senior TVL) */
  seniorCreditTvlCapBps: number;
  /** On-chain `stage2_clearing.rs` safety covenant (`8_500` = 85% of cancelable CLOB cash) */
  onChainClobCovenantBps: number;
  /** Warning threshold as bps of the effective credit-line cap (`9_000` = 90%) */
  covenantWarningRatioBps: number;
}

export const DEFAULT_MLP_AS_QUOTER_CONFIG: MlpAsQuoterConfig = {
  gamma: 0.15,
  orderArrivalK: 1.5,
  minHalfSpreadBps: 4,
  maxHalfSpreadBps: 500,
  feeFloorBps: 2,
  volRegimeBaseline: 0.75,
  volRegimeMinScale: 0.75,
  volRegimeMaxScale: 3.0,
  perMarketInvCapBps: MLP_PER_MARKET_INV_CAP_BPS,
  aggressiveSkewStartRatio: MLP_INV_AGGRESSIVE_SKEW_RATIO,
  aggressiveSkewMultiplier: 3.5,
  portfolioNetDeltaCapBps: MLP_PORTFOLIO_NET_DELTA_CAP_BPS,
  hedgeTargetDeltaRatio: 0.0,
  singleProductOpAmmCapBps: MLP_SINGLE_PRODUCT_OPAMM_CAP_BPS,
  spanUtilCapBps: MLP_SPAN_UTIL_CAP_BPS,
  seniorCreditTvlCapBps: SENIOR_CREDIT_LINE_TVL_CAP_BPS,
  onChainClobCovenantBps: SENIOR_LOAN_ONCHAIN_CLOB_COVENANT_BPS,
  covenantWarningRatioBps: 9_000,
};

export interface MlpMarketQuoteInput {
  marketId: number;
  symbol: string;
  /** Current reference mid/mark price `s` in USD (must be > 0) */
  midPriceUsd: number;
  /** Signed market inventory in base units `q` (`inventoryUsd = q * midPriceUsd`) */
  inventoryUnits: number;
  /** Annualized volatility `sigma` (e.g. `0.80` for 80% vol) */
  annualVol: number;
  /** Remaining quoting horizon `tau` in years (e.g. `1 / 365` for 1 day, `1 / 8760` for 1 hour) */
  tauYears: number;
  /** Minimum price increment in USD (e.g. `0.01` for SOL-PERP) */
  tickSizeUsd: number;
  /** Total `mLP` tranche TVL in USD */
  mlpTvlUsd: number;
  /** Desired base quote notional per side in USD */
  baseQuoteNotionalUsd: number;
  /** Optional per-market override for risk aversion `gamma` */
  gammaOverride?: number;
  /** Optional per-market override for order arrival intensity `k` */
  orderArrivalKOverride?: number;
  /** Optional current CLOB best bid in USD for strict PostOnly non-crossing bounds */
  bestBidUsd?: number;
  /** Optional current CLOB best ask in USD for strict PostOnly non-crossing bounds */
  bestAskUsd?: number;
}

export type MlpQuoteRegime =
  | "NORMAL"
  | "AGGRESSIVE_SKEW_LONG"
  | "AGGRESSIVE_SKEW_SHORT"
  | "REDUCE_ONLY_ASK"
  | "REDUCE_ONLY_BID";

export interface MlpMarketQuoteOutput {
  marketId: number;
  symbol: string;
  midPriceUsd: number;
  /** Scale-invariant Avellaneda-Stoikov reservation price `r = s * (1 - qNorm * gamma * sigma^2 * tau)` */
  rawReservationPriceUsd: number;
  /** Effective reservation price after aggressive skew adjustment */
  effectiveReservationPriceUsd: number;
  /** Dimensionless Avellaneda-Stoikov optimal relative half-spread `(gamma * sigma^2 * tau)/2 + (1/gamma) * ln(1 + gamma / (1000 * k))` */
  asOptimalHalfSpreadRaw: number;
  /** Volatility-regime scaling factor applied to half-spread */
  volRegimeScale: number;
  /** Minimum tick/fee half-spread floor in USD */
  minFloorHalfSpreadUsd: number;
  /** Effective symmetric half-spread before asymmetric inventory widening (USD) */
  effectiveHalfSpreadUsd: number;
  bidPriceUsd: number | null;
  askPriceUsd: number | null;
  bidNotionalUsd: number;
  askNotionalUsd: number;
  bidSuppressed: boolean;
  askSuppressed: boolean;
  inventoryUsd: number;
  perMarketCapUsd: number;
  inventoryUtilizationRatio: number;
  regime: MlpQuoteRegime;
}

export interface MlpMarketDeltaExposure {
  marketId: number;
  symbol: string;
  /** Signed USD delta exposure of this market or product */
  netDeltaUsd: number;
  /** Current perp mark price in USD for converting hedge notional to perp contracts */
  hedgeMarkPriceUsd: number;
  /** Associated perp market ID used to hedge this exposure */
  hedgePerpMarketId: number;
  /** Whether this market is eligible as a perp hedge venue (default true) */
  hedgeable?: boolean;
}

export interface MlpProductUnderwritingExposure {
  productId: string;
  templateKind: number;
  underwrittenNotionalUsd: number;
}

export interface MlpPortfolioRiskInput {
  mlpTvlUsd: number;
  spanInitMarginUsedUsd: number;
  exposures: readonly MlpMarketDeltaExposure[];
  opAmmProducts: readonly MlpProductUnderwritingExposure[];
}

export interface MlpPerpHedgeOrder {
  hedgePerpMarketId: number;
  symbol: string;
  side: "BUY" | "SELL";
  hedgeNotionalUsd: number;
  hedgeUnits: number;
  markPriceUsd: number;
  reason: string;
}

export interface MlpProductCapStatus {
  productId: string;
  templateKind: number;
  underwrittenNotionalUsd: number;
  capUsd: number;
  utilizationBps: number;
  breached: boolean;
  headroomUsd: number;
}

export interface MlpPortfolioRiskReport {
  mlpTvlUsd: number;
  portfolioNetDeltaUsd: number;
  portfolioDeltaCapUsd: number;
  portfolioDeltaUtilBps: number;
  deltaCapBreached: boolean;
  hedgeOrders: MlpPerpHedgeOrder[];
  postHedgeNetDeltaUsd: number;
  spanInitMarginUsedUsd: number;
  spanCapUsd: number;
  spanUtilBps: number;
  spanCapBreached: boolean;
  spanHeadroomUsd: number;
  opAmmProductStatuses: MlpProductCapStatus[];
  opAmmCapBreached: boolean;
  /** True iff quoting new risk-increasing inventory/OP-AMM positions is allowed */
  canUnderwriteNewRisk: boolean;
}

export interface RestingMlpOrder {
  marketId: number;
  orderId: bigint;
  /** Locked USDC collateral backing this resting order (micro-USDC) */
  lockedCashMicro: bigint;
  /** True iff order is currently resting on-book */
  isActive: boolean;
  /** True iff order can be atomically canceled in 1 Solana slot (`0x41` / `0x45`) */
  isCancelableIn1Slot: boolean;
}

export interface ClobCashCovenantInput {
  /** Total `mUSD-Senior` tranche equity/TVL (micro-USDC) */
  seniorTvlMicro: bigint;
  /** Current outstanding `mUSD-Senior` credit line extended to `mLP` (micro-USDC) */
  seniorCreditLineMicro: bigint;
  /** All tracked resting `mLP` CLOB orders */
  restingOrders: readonly RestingMlpOrder[];
}

export type ClobCovenantAction =
  | "OK"
  | "WARN_APPROACHING_FLOOR"
  | "SHRINK_CREDIT_LINE_IMMEDIATELY";

export interface ClobCashCovenantStatus {
  instantCancelableClobCashMicro: bigint;
  activeCancelableOrderCount: number;
  seniorTvlCapMicro: bigint;
  /** Blueprint §4.2 hard limit: `min(0.132 * seniorTvlMicro, instantCancelableClobCashMicro)` */
  blueprintMaxCreditLineMicro: bigint;
  /** On-chain `stage2_clearing.rs` safety limit: `min(0.132 * seniorTvlMicro, 0.85 * instantCancelableClobCashMicro)` */
  onChainSafeCreditLineMicro: bigint;
  seniorCreditLineMicro: bigint;
  covenantUtilizationBps: number;
  covenantBreached: boolean;
  onChainSafetyBreached: boolean;
  shrinkRequiredMicro: bigint;
  onChainShrinkRequiredMicro: bigint;
  warningActive: boolean;
  recommendedAction: ClobCovenantAction;
}

function clampNum(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function minBigInt(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

function roundDownToTick(price: number, tick: number): number {
  if (tick <= 0) return price;
  return Math.floor(price / tick + 1e-12) * tick;
}

function roundUpToTick(price: number, tick: number): number {
  if (tick <= 0) return price;
  return Math.ceil(price / tick - 1e-12) * tick;
}

function sanitizePositiveFinite(
  val: number | undefined,
  fallback: number,
  minVal = 1e-6,
  maxVal = Number.MAX_SAFE_INTEGER
): number {
  if (val !== undefined && Number.isFinite(val) && val > 0) {
    return Math.min(maxVal, Math.max(minVal, val));
  }
  return fallback;
}

function sanitizeNonNegativeFinite(
  val: number | undefined,
  fallback: number,
  maxVal = Number.MAX_SAFE_INTEGER
): number {
  if (val !== undefined && Number.isFinite(val) && val >= 0) {
    return Math.min(maxVal, val);
  }
  return fallback;
}

/**
 * Resolve partial config merged with institutional Blueprint §4.1–§4.2 defaults,
 * sanitizing every numeric field against `NaN`, `Infinity`, negative values, and
 * ordering inversions (`minHalfSpreadBps <= maxHalfSpreadBps`, `volRegimeMinScale <= volRegimeMaxScale`,
 * `0 <= feeFloorBps <= maxHalfSpreadBps`).
 */
export function resolveMlpAsQuoterConfig(
  overrides?: Partial<MlpAsQuoterConfig>
): MlpAsQuoterConfig {
  const d = DEFAULT_MLP_AS_QUOTER_CONFIG;
  const o = overrides ?? {};

  const gamma = sanitizePositiveFinite(o.gamma, d.gamma, 1e-6, 1e6);
  const orderArrivalK = sanitizePositiveFinite(o.orderArrivalK, d.orderArrivalK, 1e-6, 1e9);

  const rawMinSpread = sanitizeNonNegativeFinite(o.minHalfSpreadBps, d.minHalfSpreadBps, BPS_DENOM);
  const rawMaxSpread = sanitizePositiveFinite(o.maxHalfSpreadBps, d.maxHalfSpreadBps, 1e-6, BPS_DENOM);
  const maxHalfSpreadBps =
    o.maxHalfSpreadBps !== undefined && o.minHalfSpreadBps === undefined
      ? rawMaxSpread
      : Math.max(rawMinSpread, rawMaxSpread);
  const minHalfSpreadBps = Math.min(rawMinSpread, maxHalfSpreadBps);
  const feeFloorBps = Math.min(
    sanitizeNonNegativeFinite(o.feeFloorBps, d.feeFloorBps, BPS_DENOM),
    maxHalfSpreadBps
  );

  const volRegimeBaseline = sanitizePositiveFinite(
    o.volRegimeBaseline,
    d.volRegimeBaseline,
    1e-4,
    100
  );
  const rawVolMin = sanitizePositiveFinite(o.volRegimeMinScale, d.volRegimeMinScale, 1e-4, 100);
  const rawVolMax = sanitizePositiveFinite(o.volRegimeMaxScale, d.volRegimeMaxScale, 1e-4, 100);
  const volRegimeMinScale = Math.min(rawVolMin, rawVolMax);
  const volRegimeMaxScale = Math.max(rawVolMin, rawVolMax);

  const perMarketInvCapBps = sanitizePositiveFinite(
    o.perMarketInvCapBps,
    d.perMarketInvCapBps,
    1e-6,
    BPS_DENOM
  );
  const aggressiveSkewStartRatio =
    o.aggressiveSkewStartRatio !== undefined &&
    Number.isFinite(o.aggressiveSkewStartRatio) &&
    o.aggressiveSkewStartRatio >= 0 &&
    o.aggressiveSkewStartRatio <= 1
      ? o.aggressiveSkewStartRatio
      : d.aggressiveSkewStartRatio;
  const aggressiveSkewMultiplier = sanitizeNonNegativeFinite(
    o.aggressiveSkewMultiplier,
    d.aggressiveSkewMultiplier,
    1_000
  );
  const portfolioNetDeltaCapBps = sanitizePositiveFinite(
    o.portfolioNetDeltaCapBps,
    d.portfolioNetDeltaCapBps,
    1e-6,
    BPS_DENOM
  );
  const hedgeTargetDeltaRatio =
    o.hedgeTargetDeltaRatio !== undefined &&
    Number.isFinite(o.hedgeTargetDeltaRatio) &&
    o.hedgeTargetDeltaRatio >= 0
      ? Math.min(0.9, o.hedgeTargetDeltaRatio)
      : d.hedgeTargetDeltaRatio;
  const singleProductOpAmmCapBps = sanitizePositiveFinite(
    o.singleProductOpAmmCapBps,
    d.singleProductOpAmmCapBps,
    1e-6,
    BPS_DENOM
  );
  const spanUtilCapBps = sanitizePositiveFinite(
    o.spanUtilCapBps,
    d.spanUtilCapBps,
    1e-6,
    BPS_DENOM
  );
  const seniorCreditTvlCapBps = sanitizePositiveFinite(
    o.seniorCreditTvlCapBps,
    d.seniorCreditTvlCapBps,
    1e-6,
    BPS_DENOM
  );
  const onChainClobCovenantBps = sanitizePositiveFinite(
    o.onChainClobCovenantBps,
    d.onChainClobCovenantBps,
    1e-6,
    BPS_DENOM
  );
  const covenantWarningRatioBps = sanitizePositiveFinite(
    o.covenantWarningRatioBps,
    d.covenantWarningRatioBps,
    1e-6,
    BPS_DENOM
  );

  return {
    gamma,
    orderArrivalK,
    minHalfSpreadBps,
    maxHalfSpreadBps,
    feeFloorBps,
    volRegimeBaseline,
    volRegimeMinScale,
    volRegimeMaxScale,
    perMarketInvCapBps,
    aggressiveSkewStartRatio,
    aggressiveSkewMultiplier,
    portfolioNetDeltaCapBps,
    hedgeTargetDeltaRatio,
    singleProductOpAmmCapBps,
    spanUtilCapBps,
    seniorCreditTvlCapBps,
    onChainClobCovenantBps,
    covenantWarningRatioBps,
  };
}

function resolvePositiveFinite(
  val: number | undefined,
  fallback: number,
  minVal = 1e-6
): number {
  if (val !== undefined && Number.isFinite(val) && val > 0) {
    return Math.max(minVal, val);
  }
  const safeFallback = Number.isFinite(fallback) && fallback > 0 ? fallback : minVal;
  return Math.max(minVal, safeFallback);
}

/**
 * Pure scale-invariant Avellaneda-Stoikov quoting engine for a single `mLP` market with:
 * - Dimensionless reservation price `r = s * (1 - qNorm * gamma * sigma^2 * tau)` where
 *   `qNorm = clamp(inventoryUsd / perMarketCapUsd, -4, 4)`
 * - Dimensionless optimal relative half-spread
 *   `deltaRel = (gamma * sigma^2 * tau) / 2 + (1 / gamma) * ln(1 + gamma / (1000 * k))`
 * - Minimum tick/fee floor, volatility-regime scaling, and strict PostOnly non-crossing bounds
 * - Hard Blueprint §4.1 `|inv_m_usd| <= 2%` (`200 bps`) of `mLP` TVL boundary:
 *   aggressive skew at `>= 80%`, complete suppression of the inventory-increasing side at `>= 100%`.
 */
export function computeAvellanedaStoikovQuote(
  input: MlpMarketQuoteInput,
  configOverrides?: Partial<MlpAsQuoterConfig>
): MlpMarketQuoteOutput {
  const cfg = resolveMlpAsQuoterConfig(configOverrides);
  const s = input.midPriceUsd;
  if (!Number.isFinite(s) || s <= 0) {
    throw new Error(`Invalid midPriceUsd: ${s}`);
  }
  const tick = input.tickSizeUsd > 0 && Number.isFinite(input.tickSizeUsd) ? input.tickSizeUsd : s * 1e-4;
  const volBaseline = resolvePositiveFinite(
    cfg.volRegimeBaseline,
    DEFAULT_MLP_AS_QUOTER_CONFIG.volRegimeBaseline,
    1e-4
  );
  const sigma = Math.max(0.01, Number.isFinite(input.annualVol) && input.annualVol > 0 ? input.annualVol : volBaseline);
  const tau = Math.max(1e-6, Number.isFinite(input.tauYears) && input.tauYears > 0 ? input.tauYears : 1 / 365);
  const cfgGamma = resolvePositiveFinite(cfg.gamma, DEFAULT_MLP_AS_QUOTER_CONFIG.gamma);
  const cfgK = resolvePositiveFinite(cfg.orderArrivalK, DEFAULT_MLP_AS_QUOTER_CONFIG.orderArrivalK);
  const gamma = resolvePositiveFinite(input.gammaOverride, cfgGamma);
  const k = resolvePositiveFinite(input.orderArrivalKOverride, cfgK);
  const q = Number.isFinite(input.inventoryUnits) ? input.inventoryUnits : 0;

  const mlpTvlUsd = Math.max(0, Number.isFinite(input.mlpTvlUsd) ? input.mlpTvlUsd : 0);
  const perMarketCapUsd = (mlpTvlUsd * cfg.perMarketInvCapBps) / BPS_DENOM;
  const inventoryUsd = q * s;
  const absInvUsd = Math.abs(inventoryUsd);
  const inventoryUtilizationRatio =
    perMarketCapUsd > 0 ? absInvUsd / perMarketCapUsd : absInvUsd > 0 ? Number.POSITIVE_INFINITY : 0;
  const qNorm = perMarketCapUsd > 0 ? clampNum(inventoryUsd / perMarketCapUsd, -4, 4) : 0;

  const sigmaSqTau = sigma * sigma * tau;

  // Scale-invariant Avellaneda-Stoikov closed-form equations in relative price units:
  // r = s * (1 - qNorm * gamma * sigma^2 * tau)
  const rawReservationPriceUsd = Math.max(tick, s * (1 - qNorm * gamma * sigmaSqTau));
  // deltaRel = (gamma * sigma^2 * tau) / 2 + (1 / gamma) * ln(1 + gamma / (1000 * k))
  const kRel = k * 1_000;
  const asOptimalHalfSpreadRaw =
    (gamma * sigmaSqTau) / 2 + (1 / gamma) * Math.log(1 + gamma / kRel);

  // Volatility-regime scaling + minimum tick/fee floor (all proportional to mid price `s`)
  const volRegimeScale = clampNum(
    sigma / volBaseline,
    cfg.volRegimeMinScale,
    cfg.volRegimeMaxScale
  );
  const minFloorHalfSpreadUsd = Math.max(
    tick,
    (s * (cfg.minHalfSpreadBps + cfg.feeFloorBps)) / BPS_DENOM
  );
  const maxHalfSpreadUsd = Math.max(
    minFloorHalfSpreadUsd,
    (s * cfg.maxHalfSpreadBps) / BPS_DENOM
  );
  const scaledAsHalfSpreadUsd = s * asOptimalHalfSpreadRaw * volRegimeScale;
  const effectiveHalfSpreadUsd = clampNum(
    Math.max(scaledAsHalfSpreadUsd, minFloorHalfSpreadUsd),
    minFloorHalfSpreadUsd,
    maxHalfSpreadUsd
  );

  const baseNotional =
    Number.isFinite(input.baseQuoteNotionalUsd) && input.baseQuoteNotionalUsd > 0
      ? input.baseQuoteNotionalUsd
      : 0;
  let bidHalfSpread = effectiveHalfSpreadUsd;
  let askHalfSpread = effectiveHalfSpreadUsd;
  let effectiveReservationPriceUsd = rawReservationPriceUsd;
  let bidNotionalUsd = baseNotional;
  let askNotionalUsd = baseNotional;
  let bidSuppressed = false;
  let askSuppressed = false;
  let regime: MlpQuoteRegime = "NORMAL";

  if (perMarketCapUsd <= 0) {
    bidSuppressed = true;
    askSuppressed = true;
    bidNotionalUsd = 0;
    askNotionalUsd = 0;
    regime = inventoryUsd >= 0 ? "REDUCE_ONLY_ASK" : "REDUCE_ONLY_BID";
  } else if (inventoryUtilizationRatio >= 1.0) {
    if (inventoryUsd > 0) {
      // Long cap breached -> suppress BID completely (reduce-only ASK)
      bidSuppressed = true;
      bidNotionalUsd = 0;
      askHalfSpread = Math.max(minFloorHalfSpreadUsd, effectiveHalfSpreadUsd * 0.75);
      effectiveReservationPriceUsd = Math.max(
        tick,
        rawReservationPriceUsd - effectiveHalfSpreadUsd * 0.5
      );
      regime = "REDUCE_ONLY_ASK";
    } else if (inventoryUsd < 0) {
      // Short cap breached -> suppress ASK completely (reduce-only BID)
      askSuppressed = true;
      askNotionalUsd = 0;
      bidHalfSpread = Math.max(minFloorHalfSpreadUsd, effectiveHalfSpreadUsd * 0.75);
      effectiveReservationPriceUsd = rawReservationPriceUsd + effectiveHalfSpreadUsd * 0.5;
      regime = "REDUCE_ONLY_BID";
    }
  } else if (inventoryUtilizationRatio >= cfg.aggressiveSkewStartRatio) {
    // >= 80% of per-market cap: skew spreads aggressively against inventory-increasing side
    const rampDenom = Math.max(1e-6, 1.0 - cfg.aggressiveSkewStartRatio);
    const excessRatio = clampNum(
      (inventoryUtilizationRatio - cfg.aggressiveSkewStartRatio) / rampDenom,
      0,
      1
    );
    const widenMult = 1 + (0.5 + 0.5 * excessRatio) * cfg.aggressiveSkewMultiplier;
    const tightenMult = Math.max(0.6, 1 - 0.35 * excessRatio);
    const sizeScale = Math.max(0.25, 1 - 0.75 * excessRatio);
    const extraSkewShift = effectiveHalfSpreadUsd * (0.5 + excessRatio);

    if (inventoryUsd > 0) {
      effectiveReservationPriceUsd = Math.max(tick, rawReservationPriceUsd - extraSkewShift);
      bidHalfSpread = Math.min(maxHalfSpreadUsd, effectiveHalfSpreadUsd * widenMult);
      askHalfSpread = Math.max(minFloorHalfSpreadUsd, effectiveHalfSpreadUsd * tightenMult);
      bidNotionalUsd = baseNotional * sizeScale;
      regime = "AGGRESSIVE_SKEW_LONG";
    } else if (inventoryUsd < 0) {
      effectiveReservationPriceUsd = rawReservationPriceUsd + extraSkewShift;
      askHalfSpread = Math.min(maxHalfSpreadUsd, effectiveHalfSpreadUsd * widenMult);
      bidHalfSpread = Math.max(minFloorHalfSpreadUsd, effectiveHalfSpreadUsd * tightenMult);
      askNotionalUsd = baseNotional * sizeScale;
      regime = "AGGRESSIVE_SKEW_SHORT";
    }
  }

  // Cap remaining quote size so a single fill cannot trivially blow through the 2% cap
  if (!bidSuppressed && perMarketCapUsd > 0) {
    const remainingLongRoom = Math.max(0, perMarketCapUsd - inventoryUsd);
    if (remainingLongRoom <= 0) {
      bidSuppressed = true;
      bidNotionalUsd = 0;
    } else {
      bidNotionalUsd = Math.min(bidNotionalUsd, remainingLongRoom);
    }
  }
  if (!askSuppressed && perMarketCapUsd > 0) {
    const remainingShortRoom = Math.max(0, perMarketCapUsd + inventoryUsd);
    if (remainingShortRoom <= 0) {
      askSuppressed = true;
      askNotionalUsd = 0;
    } else {
      askNotionalUsd = Math.min(askNotionalUsd, remainingShortRoom);
    }
  }

  // Strict PostOnly non-crossing bounds relative to mid (and optional L1 book bounds)
  let maxPostOnlyBid = roundDownToTick(s - tick, tick);
  if (maxPostOnlyBid >= s) {
    maxPostOnlyBid -= tick;
  }
  if (input.bestAskUsd !== undefined && Number.isFinite(input.bestAskUsd) && input.bestAskUsd > 0) {
    let belowAsk = roundDownToTick(input.bestAskUsd - tick, tick);
    if (belowAsk >= input.bestAskUsd) {
      belowAsk -= tick;
    }
    maxPostOnlyBid = Math.min(maxPostOnlyBid, belowAsk);
  }
  if (input.bestBidUsd !== undefined && Number.isFinite(input.bestBidUsd) && input.bestBidUsd > 0) {
    maxPostOnlyBid = Math.min(maxPostOnlyBid, roundDownToTick(input.bestBidUsd, tick));
  }

  let minPostOnlyAsk = Math.max(tick * 2, roundUpToTick(s + tick, tick));
  if (minPostOnlyAsk <= s) {
    minPostOnlyAsk += tick;
  }
  if (input.bestBidUsd !== undefined && Number.isFinite(input.bestBidUsd) && input.bestBidUsd > 0) {
    let aboveBid = roundUpToTick(input.bestBidUsd + tick, tick);
    if (aboveBid <= input.bestBidUsd) {
      aboveBid += tick;
    }
    minPostOnlyAsk = Math.max(minPostOnlyAsk, aboveBid);
  }
  if (input.bestAskUsd !== undefined && Number.isFinite(input.bestAskUsd) && input.bestAskUsd > 0) {
    minPostOnlyAsk = Math.max(minPostOnlyAsk, roundUpToTick(input.bestAskUsd, tick));
  }

  let bidPriceUsd: number | null = null;
  if (!bidSuppressed) {
    if (maxPostOnlyBid < tick) {
      bidSuppressed = true;
      bidNotionalUsd = 0;
    } else {
      const rawBid = roundDownToTick(effectiveReservationPriceUsd - bidHalfSpread, tick);
      bidPriceUsd = Math.max(tick, Math.min(maxPostOnlyBid, rawBid));
    }
  }

  let askPriceUsd: number | null = askSuppressed
    ? null
    : Math.max(minPostOnlyAsk, roundUpToTick(effectiveReservationPriceUsd + askHalfSpread, tick));

  if (bidPriceUsd !== null && askPriceUsd !== null && bidPriceUsd >= askPriceUsd) {
    askPriceUsd = roundUpToTick(bidPriceUsd + tick, tick);
  }

  return {
    marketId: input.marketId,
    symbol: input.symbol,
    midPriceUsd: s,
    rawReservationPriceUsd,
    effectiveReservationPriceUsd,
    asOptimalHalfSpreadRaw,
    volRegimeScale,
    minFloorHalfSpreadUsd,
    effectiveHalfSpreadUsd,
    bidPriceUsd,
    askPriceUsd,
    bidNotionalUsd,
    askNotionalUsd,
    bidSuppressed,
    askSuppressed,
    inventoryUsd,
    perMarketCapUsd,
    inventoryUtilizationRatio,
    regime,
  };
}

/**
 * Evaluate `mLP` portfolio-wide net delta (`<= 5%` TVL), single-product OP-AMM underwriting
 * (`<= 25%` TVL), and SPAN margin utilization (`<= 80%`), generating deterministic perp
 * delta-hedge orders whenever net portfolio delta breaches the 5% cap.
 */
export function evaluatePortfolioRiskAndHedges(
  input: MlpPortfolioRiskInput,
  configOverrides?: Partial<MlpAsQuoterConfig>
): MlpPortfolioRiskReport {
  const cfg = resolveMlpAsQuoterConfig(configOverrides);
  const tvl = Math.max(0, Number.isFinite(input.mlpTvlUsd) ? input.mlpTvlUsd : 0);

  let portfolioNetDeltaUsd = 0;
  for (const exp of input.exposures) {
    if (Number.isFinite(exp.netDeltaUsd)) {
      portfolioNetDeltaUsd += exp.netDeltaUsd;
    }
  }

  const portfolioDeltaCapUsd = (tvl * cfg.portfolioNetDeltaCapBps) / BPS_DENOM;
  const portfolioDeltaUtilBps =
    tvl > 0 ? Math.round((Math.abs(portfolioNetDeltaUsd) / tvl) * BPS_DENOM) : 0;
  const deltaCapBreached =
    portfolioDeltaCapUsd > 0
      ? Math.abs(portfolioNetDeltaUsd) > portfolioDeltaCapUsd
      : Math.abs(portfolioNetDeltaUsd) > 0;

  const hedgeOrders: MlpPerpHedgeOrder[] = [];
  let postHedgeNetDeltaUsd = portfolioNetDeltaUsd;

  if (deltaCapBreached) {
    const sign = portfolioNetDeltaUsd >= 0 ? 1 : -1;
    const targetDeltaUsd = sign * portfolioDeltaCapUsd * clampNum(cfg.hedgeTargetDeltaRatio, 0, 0.9);
    let remainingToHedgeUsd = Math.abs(portfolioNetDeltaUsd - targetDeltaUsd);
    const hedgeSide: "BUY" | "SELL" = portfolioNetDeltaUsd > 0 ? "SELL" : "BUY";

    // Prioritize hedging the largest same-sign contributors first, falling back to any hedgeable perp
    const hedgeableExposures = input.exposures
      .filter(
        (e) =>
          e.hedgeable !== false &&
          Number.isFinite(e.netDeltaUsd) &&
          Number.isFinite(e.hedgeMarkPriceUsd) &&
          e.hedgeMarkPriceUsd > 0
      )
      .slice()
      .sort((a, b) => {
        const aAligned = a.netDeltaUsd * sign > 0 ? Math.abs(a.netDeltaUsd) : 0;
        const bAligned = b.netDeltaUsd * sign > 0 ? Math.abs(b.netDeltaUsd) : 0;
        if (bAligned !== aAligned) return bAligned - aAligned;
        return a.hedgePerpMarketId - b.hedgePerpMarketId;
      });

    // Aggregate signed netDeltaUsd by hedgePerpMarketId first so offsetting exposures sharing
    // a hedge perp net to $0 before proportional hedge allocation
    const byPerpMarket = new Map<
      number,
      { symbol: string; markPriceUsd: number; netDeltaUsd: number }
    >();
    for (const exp of hedgeableExposures) {
      const existing = byPerpMarket.get(exp.hedgePerpMarketId);
      if (existing) {
        existing.netDeltaUsd += exp.netDeltaUsd;
      } else {
        byPerpMarket.set(exp.hedgePerpMarketId, {
          symbol: exp.symbol,
          markPriceUsd: exp.hedgeMarkPriceUsd,
          netDeltaUsd: exp.netDeltaUsd,
        });
      }
    }

    const candidates = Array.from(byPerpMarket.entries())
      .map(([perpMarketId, meta]) => {
        const alignedDeltaUsd =
          meta.netDeltaUsd * sign > 0 ? Math.abs(meta.netDeltaUsd) : 0;
        return [
          perpMarketId,
          {
            symbol: meta.symbol,
            markPriceUsd: meta.markPriceUsd,
            netDeltaUsd: meta.netDeltaUsd,
            alignedDeltaUsd,
          },
        ] as const;
      })
      .sort((a, b) => b[1].alignedDeltaUsd - a[1].alignedDeltaUsd || a[0] - b[0]);
    const totalAligned = candidates.reduce((acc, [, v]) => acc + v.alignedDeltaUsd, 0);
    const initialToHedgeUsd = remainingToHedgeUsd;
    const alignedCandidates =
      totalAligned > 0
        ? candidates.filter(([, meta]) => meta.alignedDeltaUsd > 0)
        : candidates;

    for (let i = 0; i < alignedCandidates.length && remainingToHedgeUsd > 1e-6; i += 1) {
      const [perpMarketId, meta] = alignedCandidates[i]!;
      const isLastAligned = i === alignedCandidates.length - 1;
      const allocUsd =
        totalAligned > 0
          ? isLastAligned
            ? remainingToHedgeUsd
            : Math.min(
                remainingToHedgeUsd,
                (initialToHedgeUsd * meta.alignedDeltaUsd) / totalAligned
              )
          : remainingToHedgeUsd;
      if (!Number.isFinite(allocUsd) || allocUsd <= 1e-6) continue;
      hedgeOrders.push({
        hedgePerpMarketId: perpMarketId,
        symbol: meta.symbol,
        side: hedgeSide,
        hedgeNotionalUsd: allocUsd,
        hedgeUnits: allocUsd / meta.markPriceUsd,
        markPriceUsd: meta.markPriceUsd,
        reason: `Portfolio net delta $${portfolioNetDeltaUsd.toFixed(2)} breached ${cfg.portfolioNetDeltaCapBps} bps cap ($${portfolioDeltaCapUsd.toFixed(2)})`,
      });
      remainingToHedgeUsd -= allocUsd;
      postHedgeNetDeltaUsd += hedgeSide === "SELL" ? -allocUsd : allocUsd;
    }
  }

  // Single-product OP-AMM underwriting cap (<= 25% of mLP TVL)
  const productCapUsd = (tvl * cfg.singleProductOpAmmCapBps) / BPS_DENOM;
  const opAmmProductStatuses: MlpProductCapStatus[] = input.opAmmProducts.map((p) => {
    const used = Math.max(0, Number.isFinite(p.underwrittenNotionalUsd) ? p.underwrittenNotionalUsd : 0);
    const utilBps = tvl > 0 ? Math.round((used / tvl) * BPS_DENOM) : used > 0 ? BPS_DENOM : 0;
    const breached = used > productCapUsd;
    return {
      productId: p.productId,
      templateKind: p.templateKind,
      underwrittenNotionalUsd: used,
      capUsd: productCapUsd,
      utilizationBps: utilBps,
      breached,
      headroomUsd: Math.max(0, productCapUsd - used),
    };
  });
  const opAmmCapBreached = opAmmProductStatuses.some((s) => s.breached);

  // SPAN initial-margin utilization cap (<= 80%)
  const spanUsed = Math.max(0, Number.isFinite(input.spanInitMarginUsedUsd) ? input.spanInitMarginUsedUsd : 0);
  const spanCapUsd = (tvl * cfg.spanUtilCapBps) / BPS_DENOM;
  const spanUtilBps = tvl > 0 ? Math.round((spanUsed / tvl) * BPS_DENOM) : spanUsed > 0 ? BPS_DENOM : 0;
  const spanCapBreached = spanUsed > spanCapUsd;

  return {
    mlpTvlUsd: tvl,
    portfolioNetDeltaUsd,
    portfolioDeltaCapUsd,
    portfolioDeltaUtilBps,
    deltaCapBreached,
    hedgeOrders,
    postHedgeNetDeltaUsd,
    spanInitMarginUsedUsd: spanUsed,
    spanCapUsd,
    spanUtilBps,
    spanCapBreached,
    spanHeadroomUsd: Math.max(0, spanCapUsd - spanUsed),
    opAmmProductStatuses,
    opAmmCapBreached,
    canUnderwriteNewRisk: !deltaCapBreached && !spanCapBreached && !opAmmCapBreached,
  };
}

/**
 * 1-Slot Instant Cancelable CLOB Cash Covenant Tracker (Blueprint §4.2 + `stage2_clearing.rs`).
 *
 * Computes exact `instantCancelableClobCashMicro` across all active 1-slot-cancelable `mLP`
 * orders and enforces:
 *   `seniorCreditLineMicro <= min(0.132 * seniorTvlMicro, instantCancelableClobCashMicro)`
 * while also reporting on-chain `85%` CLOB-cash safety compliance so the bot shrinks credit
 * utilization immediately before an on-chain covenant revert can ever occur.
 */
export function evaluateClobCashCovenant(
  input: ClobCashCovenantInput,
  configOverrides?: Partial<MlpAsQuoterConfig>
): ClobCashCovenantStatus {
  const cfg = resolveMlpAsQuoterConfig(configOverrides);
  let instantCancelableClobCashMicro = 0n;
  let activeCancelableOrderCount = 0;

  for (const ord of input.restingOrders) {
    if (ord.isActive && ord.isCancelableIn1Slot && ord.lockedCashMicro > 0n) {
      instantCancelableClobCashMicro += ord.lockedCashMicro;
      activeCancelableOrderCount += 1;
    }
  }

  const seniorTvl = input.seniorTvlMicro > 0n ? input.seniorTvlMicro : 0n;
  const creditLine = input.seniorCreditLineMicro > 0n ? input.seniorCreditLineMicro : 0n;

  const seniorTvlCapMicro =
    (seniorTvl * BigInt(Math.round(cfg.seniorCreditTvlCapBps))) / BPS_DENOM_BIGINT;
  const blueprintMaxCreditLineMicro = minBigInt(
    seniorTvlCapMicro,
    instantCancelableClobCashMicro
  );
  const onChainClobBackedMicro =
    (instantCancelableClobCashMicro * BigInt(Math.round(cfg.onChainClobCovenantBps))) /
    BPS_DENOM_BIGINT;
  const onChainSafeCreditLineMicro = minBigInt(seniorTvlCapMicro, onChainClobBackedMicro);

  const covenantBreached = creditLine > blueprintMaxCreditLineMicro;
  const onChainSafetyBreached = creditLine > onChainSafeCreditLineMicro;
  const shrinkRequiredMicro = covenantBreached ? creditLine - blueprintMaxCreditLineMicro : 0n;
  const onChainShrinkRequiredMicro = onChainSafetyBreached
    ? creditLine - onChainSafeCreditLineMicro
    : 0n;

  const covenantUtilizationBps =
    blueprintMaxCreditLineMicro > 0n
      ? Number((creditLine * BPS_DENOM_BIGINT) / blueprintMaxCreditLineMicro)
      : creditLine > 0n
        ? BPS_DENOM
        : 0;

  const warningThresholdMicro =
    (blueprintMaxCreditLineMicro * BigInt(Math.round(cfg.covenantWarningRatioBps))) /
    BPS_DENOM_BIGINT;
  const warningActive =
    covenantBreached ||
    onChainSafetyBreached ||
    (blueprintMaxCreditLineMicro > 0n && creditLine >= warningThresholdMicro);

  let recommendedAction: ClobCovenantAction = "OK";
  if (covenantBreached || onChainSafetyBreached) {
    recommendedAction = "SHRINK_CREDIT_LINE_IMMEDIATELY";
  } else if (warningActive) {
    recommendedAction = "WARN_APPROACHING_FLOOR";
  }

  return {
    instantCancelableClobCashMicro,
    activeCancelableOrderCount,
    seniorTvlCapMicro,
    blueprintMaxCreditLineMicro,
    onChainSafeCreditLineMicro,
    seniorCreditLineMicro: creditLine,
    covenantUtilizationBps,
    covenantBreached,
    onChainSafetyBreached,
    shrinkRequiredMicro,
    onChainShrinkRequiredMicro,
    warningActive,
    recommendedAction,
  };
}

export interface MlpPortfolioQuoteSnapshot {
  quotes: MlpMarketQuoteOutput[];
  riskReport: MlpPortfolioRiskReport;
  covenant: ClobCashCovenantStatus;
}

/**
 * Stateful institutional `mLP` Avellaneda-Stoikov quoting & covenant controller.
 */
export class MlpAsQuoter {
  private readonly config: MlpAsQuoterConfig;
  private lastCovenant: ClobCashCovenantStatus | null = null;
  private lastRiskReport: MlpPortfolioRiskReport | null = null;

  constructor(config?: Partial<MlpAsQuoterConfig>) {
    this.config = resolveMlpAsQuoterConfig(config);
  }

  public getConfig(): MlpAsQuoterConfig {
    return { ...this.config };
  }

  public getLastCovenantStatus(): ClobCashCovenantStatus | null {
    return this.lastCovenant;
  }

  public getLastRiskReport(): MlpPortfolioRiskReport | null {
    return this.lastRiskReport;
  }

  public quoteMarket(input: MlpMarketQuoteInput): MlpMarketQuoteOutput {
    return computeAvellanedaStoikovQuote(input, this.config);
  }

  public evaluatePortfolio(input: MlpPortfolioRiskInput): MlpPortfolioRiskReport {
    const report = evaluatePortfolioRiskAndHedges(input, this.config);
    this.lastRiskReport = report;
    return report;
  }

  public evaluateCovenant(input: ClobCashCovenantInput): ClobCashCovenantStatus {
    const status = evaluateClobCashCovenant(input, this.config);
    this.lastCovenant = status;
    return status;
  }

  /**
   * Run a complete institutional quoting + risk + 1-slot CLOB-cash covenant cycle.
   * If SPAN utilization exceeds the 80% cap, inventory-increasing quotes are scaled down
   * automatically to preserve solvency headroom.
   */
  public quotePortfolio(params: {
    markets: readonly MlpMarketQuoteInput[];
    risk: MlpPortfolioRiskInput;
    covenant: ClobCashCovenantInput;
  }): MlpPortfolioQuoteSnapshot {
    const riskReport = this.evaluatePortfolio(params.risk);
    const covenant = this.evaluateCovenant(params.covenant);
    const quotes = params.markets.map((m) => {
      const q = this.quoteMarket(m);
      let suppressBid = false;
      let suppressAsk = false;
      if (riskReport.spanCapBreached) {
        // Under SPAN breach, throttle risk-increasing side to reduce-only
        suppressBid = suppressBid || q.inventoryUsd >= 0;
        suppressAsk = suppressAsk || q.inventoryUsd <= 0;
      }
      if (riskReport.deltaCapBreached) {
        // Under portfolio delta breach, suppress the portfolio delta-increasing side
        if (riskReport.portfolioNetDeltaUsd > 0) {
          suppressBid = true;
        } else if (riskReport.portfolioNetDeltaUsd < 0) {
          suppressAsk = true;
        }
      }
      if (suppressBid || suppressAsk) {
        const nextBidSuppressed = q.bidSuppressed || suppressBid;
        const nextAskSuppressed = q.askSuppressed || suppressAsk;
        return {
          ...q,
          bidSuppressed: nextBidSuppressed,
          askSuppressed: nextAskSuppressed,
          bidPriceUsd: nextBidSuppressed ? null : q.bidPriceUsd,
          askPriceUsd: nextAskSuppressed ? null : q.askPriceUsd,
          bidNotionalUsd: nextBidSuppressed ? 0 : q.bidNotionalUsd,
          askNotionalUsd: nextAskSuppressed ? 0 : q.askNotionalUsd,
        };
      }
      return q;
    });
    return { quotes, riskReport, covenant };
  }
}
