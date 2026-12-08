import { ONE_Q64, type ConservationReport, type SvmArena } from "./ffi";
import {
  DISC_MARGIN_ACCOUNT,
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_STRICTLY_LESS,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_PRODUCT,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  GLOBAL_CONFIG_SIZE,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  MICRO_GRAD_MIN_CKPTS,
  MICRO_GRAD_MIN_REAL_FEES_MICRO,
  ORDERBOOK_SLAB_SIZE,
  RESOLUTION_NON_PARAMETRIC_DCR,
  decodeGlobalConfig,
  decodeLiquidityVault,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeaderGate5,
  decodeSlabL2Book,
  type DecodedMarketState,
  type DecodedSlabGate5Meta,
  type MakerPrefixIndex,
} from "./decoders";
import type { GenesisContext, GenesisMarketMeta } from "./genesis";
import type { PublicKey } from "./solana_lite";
import {
  MERIDIAN_PROGRAM_ID,
  deriveGlobalConfigPda,
  deriveLiquidityVaultPda,
  deriveMarketPda,
  pubkeyToBase58,
} from "./pda";

export type ActivitySignerRole = "user" | "keeper" | "mm" | "tee" | "admin" | "warmup";

export interface ActivityEventDto {
  seq: number;
  tsMs: number;
  slot: number;
  marketId: number;
  marketSymbol: string;
  opcodeHex: string;
  actionName: string;
  signerRole: ActivitySignerRole;
  summary: string;
  cuEstimate: number;
  driftMicroUsdc: string;
}

export type CandleSource = "pyth-benchmarks" | "meridian-svm" | "simulated-offline";

export type OracleSourceKind = "pyth-hermes" | "pyth-benchmarks" | "gbm-offline" | "svm-local";

export type JitoSolApySource = "onchain-accrual" | "fixture-no-accrual" | "warming";

export interface HybridBookLevelDto {
  priceBps: number;
  clobDirectLots: string;
  clobSyntheticNoLots: string;
  oraclePeggedLots: string;
  pmAmmCurveLots: string;
  cumulativeTotalLots: string;
}

export interface UnifiedBookSnapshotFrame {
  topic: `book:${number}`;
  type: "snapshot" | "delta";
  slot: number;
  seqNo: string;
  marketId: number;
  instrumentKind: 0 | 1 | 2;
  markPriceQ64: string;
  indexPriceQ64: string;
  ammScoreZQ64: string;
  ammLEffQ64: string;
  ammDynamicFeeBps: number;
  dEffMicroUsdc: string;
  openInterestLots: string;
  vaultConservationOk: boolean;
  tickSizeMicroUsdc?: number;
  oraclePegCount?: number;
  vrfBatchSeq?: string;
  rpiOrderCount?: number;
  orPmAmm?: MarketOrPmAmmDto;
  anomalyCooldown?: MarketAnomalyCooldownDto;
  simplex?: MarketSimplexDto;
  microSlab?: MarketMicroSlabDto;
  fundingRate?: MarketFundingRateDto;
  printJitoYield?: MarketPrintJitoYieldDto;
  fundingRateHourlyBps?: number | null;
  premiumBps?: number;
  sessionOpenMarkMicro?: string;
  sessionChangeBps?: number | null;
  sessionStartTsMs?: number;
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
  rpiCashbackPoolMicroUsdc?: string;
  bids: HybridBookLevelDto[];
  asks: HybridBookLevelDto[];
  topBidMakerMargins: string[];
  topAskMakerMargins: string[];
}

export interface ProbabilityConePointDto {
  tsS: number;
  medianBps: number;
  upper1SigmaBps: number;
  lower1SigmaBps: number;
  upper2SigmaBps: number;
  lower2SigmaBps: number;
  projectedLEffRatioBps: number;
}

export interface ProbabilityConeFrame {
  topic: `cone:${number}`;
  slot: number;
  marketId: number;
  expiryTsS: number;
  tauEffSec: number;
  currentProbBps: number;
  ammAskEffBps: number;
  ammBidEffBps: number;
  bledMergedUsdcMicro: string;
  points: ProbabilityConePointDto[];
}

export interface SpanGroupTelemetryDto {
  riskGroupId: number;
  spotPriceQ64: string;
  worstNodeLabel: string;
  scenarioPnlNodesMicro: string[];
  scenarioNodeSpotsMicro: string[];
  oiMultiplierInitBps: number;
  oiMultiplierMaintBps: number;
  groupLossMaintMicro: string;
}

export interface SpanTelemetryDto {
  marginPubkey: string;
  owner: string;
  slot: number;
  weightedCollateralInitMicro: string;
  weightedCollateralMaintMicro: string;
  jitosolApyBps: number | null;
  jitosolApySource?: JitoSolApySource;
  unrealizedPnlMicro: string;
  totalInitReqMicro: string;
  totalMaintReqMicro: string;
  healthInitQ64: string;
  healthMaintQ64: string;
  groups: SpanGroupTelemetryDto[];
}

export interface TradeFillDto {
  slot: number;
  tsMs: number;
  marketId: number;
  side: "buy" | "sell";
  outcome: "PERP" | "YES" | "NO";
  matchKind: "DIRECT_YES" | "DIRECT_NO" | "MINT" | "MERGE" | "PM_AMM" | "TAIL_LIQ" | "PERP";
  priceBps: number;
  priceMicro: string;
  lots: string;
  maker?: string;
  taker?: string;
  isRpi?: boolean;
}

export interface CandleTickDto {
  tsMs: number;
  slot: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeLots: number;
  source?: CandleSource;
}

export interface MarketOrPmAmmDto {
  enabled: boolean;
  asymFeeEnabled: boolean;
  rvEwmaEnabled: boolean;
  orFlags: number;
  zOffsetQ64: string;
  sigmaBps: number;
  rebalFeeBps: number;
  skewSlopeBps: number;
  rvLastSpotMicro: string;
  rvLastTsS: number;
}

export interface MarketAnomalyCooldownDto {
  anchorPxMicro: string;
  anchorAgeS: number;
  cooldownRemS: number;
  liveCooldownRemS: number;
}

export interface MarketEquationDto {
  eqOp: number;
  feedBId: number;
  linkedEventMktId: number;
  spreadBiasUsd: number;
  scaleExp: number;
  formula?: string;
}

export interface MarketSimplexDto {
  groupId: number;
  nOutcomes: number;
  outcomeIdx: number;
  anchorMktId: number;
  flags: number;
  resolvedNoMask: number;
  winnerIdx: number;
  netCompleteSetsLots: string;
  initMask?: number;
  settledSpotMicro?: string;
  emergencyVoid?: boolean;
  upperStrikeMicroUsdc?: string;
}

export interface MarketMicroSlabDto {
  isolated: boolean;
  graduated: boolean;
  windDown: boolean;
  flags: number;
  modeFlags: number;
  creatorMarginKeyPrefix: string;
  bondMicroUsdc: string;
  creatorFeeAccruedMicro: string;
  cumRealFeesMicro: string;
  isoPoolMicro: string;
  uncoveredLossMicro: string;
  gradLastCkptTsS: number;
  minDepthKusd: number;
  gradCkptCount: number;
  gradMinCkpts: number;
  gradMinRealFeesMicro: string;
  microCreatedTsS?: number;
  emergencyVoided?: boolean;
}

export interface MarketFundingRateDto {
  sourceMarketId: number;
  parUsd: number;
  parMicroUsdc: string;
  unit100PctMicroUsdc: string;
  scaleExp: number;
  emaQ64: string;
  emaAprBps: number;
  impliedAprBps: number;
  dGateMicroUsdc: string;
  lastTsS: number;
  initialized: boolean;
  sampleCount: number;
}

export interface MarketPrintJitoYieldDto {
  jitosolExchangeRateQ64: string;
  jitosolExchangeRateBps: number;
  jitosolApyBps: number | null;
  jitosolApySource: JitoSolApySource;
  observationCount: number;
  jitosolStakingApyBps: number;
  baseMakerRebateBps: number;
  effectiveRestingYieldApyBps: number;
}

const GLOBAL_CONFIG_BYTES_CACHED = deriveGlobalConfigPda()[0].toBytes();

export interface JitoApyObservationResult {
  jitosolApyBps: number | null;
  jitosolApySource: JitoSolApySource;
  observationCount: number;
}

/**
 * Honest `Print-Jito` resting-order collateral yield readout computed strictly from
 * time-separated `GlobalConfig.jitosol_exchange_rate_q64` accrual observations + `MarketState.base_maker_rebate_bps`.
 * NEVER fabricates a hardcoded `850` bps estimate when the stake pool rate is static!
 */
export function computePrintJitoYield(
  jitosolExchangeRateQ64: bigint,
  baseMakerRebateBps: number,
  jitoObs?: JitoApyObservationResult
): MarketPrintJitoYieldDto {
  const rateBps = Number((jitosolExchangeRateQ64 * 10_000n) >> 64n);
  const jitosolApyBps = jitoObs ? jitoObs.jitosolApyBps : null;
  const jitosolApySource: JitoSolApySource = jitoObs ? jitoObs.jitosolApySource : "warming";
  const observationCount = jitoObs ? jitoObs.observationCount : 0;
  const jitosolStakingApyBps = jitosolApyBps ?? 0;
  const rebateAbsBps = baseMakerRebateBps < 0 ? Math.abs(baseMakerRebateBps) : 0;
  return {
    jitosolExchangeRateQ64: jitosolExchangeRateQ64.toString(),
    jitosolExchangeRateBps: rateBps,
    jitosolApyBps,
    jitosolApySource,
    observationCount,
    jitosolStakingApyBps,
    baseMakerRebateBps,
    effectiveRestingYieldApyBps: jitosolStakingApyBps + rebateAbsBps * 50,
  };
}

const FEED_LABEL_BY_ID: Readonly<Record<number, string>> = {
  1: "BTC",
  2: "ETH",
  6: "SOL",
  7: "JUP",
  8: "WIF",
  9: "SUI",
  10: "DOGE",
  11: "BONK",
  12: "AVAX",
  13: "LINK",
  14: "ARB",
  15: "HYPE",
};

export function formatFeedLabel(feedId: number): string {
  return FEED_LABEL_BY_ID[feedId] ?? `FEED#${feedId}`;
}

export function formatEquationFormula(
  m: Pick<
    DecodedMarketState,
    "pythLazerFeedId" | "eqOp" | "eqFeedBId" | "eqLinkedEventMktId" | "eqSpreadBiasUsd" | "eqScaleExp"
  >
): string {
  const a = formatFeedLabel(m.pythLazerFeedId);
  const b = formatFeedLabel(m.eqFeedBId);
  const scaleSuffix = m.eqScaleExp !== 0 ? ` * 10^${m.eqScaleExp}` : "";
  switch (m.eqOp) {
    case EQ_OP_RATIO:
      return `${a} / ${b}${scaleSuffix}`;
    case EQ_OP_SPREAD:
      // `[G3.8c-P2-4a]`: Match `crates/meridian-math/src/equation.rs:82-88`: `(S_A - S_B) * 10^k + bias`!
      return `(${a} - ${b})${scaleSuffix}${m.eqSpreadBiasUsd ? ` + $${m.eqSpreadBiasUsd}` : ""}`;
    case EQ_OP_PRODUCT:
      return `${a} * ${b}${scaleSuffix}`;
    case EQ_OP_PROB_WEIGHTED:
      return `${a} * P(MKT#${m.eqLinkedEventMktId})${scaleSuffix}`;
    case EQ_OP_FUNDING_RATE_EMA: {
      const rawPar = m.eqFeedBId & 0xffff;
      const parUsd = rawPar === 0 ? 100 : rawPar;
      return `FUNDING_EMA(MKT#${m.eqLinkedEventMktId}) @ $${parUsd}${scaleSuffix}`;
    }
    default:
      return a;
  }
}

export interface MarketSummaryExtendedDto {
  marketId: number;
  pubkey: string;
  slabPubkey: string;
  usdcVaultPubkey: string;
  symbol: string;
  title: string;
  resolutionSummary?: string;
  instrumentKind: 0 | 1 | 2;
  riskGroupId: number;
  marketStatus: number;
  resolutionKind: number;
  markPriceQ64: string;
  indexPriceQ64: string;
  parametricStrikeQ64: string;
  expiryTsS: number;
  ammScoreZQ64: string;
  ammLEffQ64: string;
  ammL0Q64: string;
  ammYesReserveQ64: string;
  ammNoReserveQ64: string;
  ammBledUsdcMicro: string;
  ammTotalLpShares: string;
  ammDynamicFeeBps: number;
  dEffMicroUsdc: string;
  openInterestLots: string;
  oiWindowStartLots: string;
  vwapPrice300sBps: number;
  dcrState: number;
  teeAttestationMask: number;
  proposedOutcomeBps: number;
  resolvedOutcomeBps: number;
  fastTrackUnlockTsS: number;
  proposerBondMicroUsdc: string;
  challengerBondMicroUsdc: string;
  resolutionSpecHashHex: string;
  comparisonOp: number;
  vaultConservationOk: boolean;
  totalVaultUsdcMicro: string;
  tickSizeMicroUsdc: number;
  impliedVolBps?: number;
  isContingentPerp?: boolean;
  contingentEventMarketId?: number;
  contingentTriggerOutcome?: number;
  contingentTargetPerpMarketId?: number;
  orPmAmm?: MarketOrPmAmmDto;
  cashbackPoolMicroUsdc?: string;
  anomalyCooldown?: MarketAnomalyCooldownDto;
  equation?: MarketEquationDto;
  simplex?: MarketSimplexDto;
  microSlab?: MarketMicroSlabDto;
  fundingRate?: MarketFundingRateDto;
  printJitoYield?: MarketPrintJitoYieldDto;
  fundingRateHourlyBps: number | null;
  premiumBps: number;
  sessionOpenMarkMicro: string;
  sessionChangeBps: number | null;
  sessionStartTsMs: number;
  change24hBps?: number | null;
  sessionVolumeMicroUsdc?: string;
  sparkline?: number[];
  oracleSource?: OracleSourceKind;
  oracleConfBps?: number;
  linkedMarketId?: number | null;
  lpFeeApyBps?: number | null;
  rawMarketBase64?: string;
  /** V6.2 Permissionless Market Metadata & Telemetry fields */
  slug?: string;
  category?: string;
  isCommunity?: boolean;
  creatorPubkey?: string;
  clusterHeading?: string;
  outcomeLabel?: string;
  upperStrikeMicroUsdc?: string;
  simplexInitMask?: number;
  simplexSettledSpotMicro?: string;
  microCreatedTsS?: number;
  emergencyVoided?: boolean;
  pythLazerFeedId?: number;
  lastLazerTsUs?: string;
  /** V7.4 Market Image Metadata */
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
}

/**
 * Pure helper computing honest Core Perp hourly funding rate in basis points from two consecutive
 * on-chain `(cum_funding_long_q64, last_funding_ts_s)` observations (`crates/meridian-core/src/oracle.rs:1416`,
 * `lib.rs:4053`, `hybrid_router.rs:350`).
 *
 * `cum_funding_long_q64` accumulates `μUSDC per lot << 64`.
 * `notionalPerLotMicro = (markPriceMicro * lotSizeMicroUsdc) / 1_000_000n`.
 * Returns `null` if `dtS <= 0` or `notionalPerLotMicro <= 0`.
 */
export function computeCoreFundingHourlyBps(
  prevCumFundingLongQ64: bigint,
  prevLastFundingTsS: bigint,
  curCumFundingLongQ64: bigint,
  curLastFundingTsS: bigint,
  markPriceMicro: bigint,
  lotSizeMicroUsdc: bigint
): number | null {
  const dtS = curLastFundingTsS - prevLastFundingTsS;
  if (dtS <= 0n || markPriceMicro <= 0n || lotSizeMicroUsdc <= 0n) {
    return null;
  }
  const notionalPerLotMicro = (markPriceMicro * lotSizeMicroUsdc) / 1_000_000n;
  if (notionalPerLotMicro <= 0n) {
    return null;
  }
  const deltaCum = curCumFundingLongQ64 - prevCumFundingLongQ64;
  // Preserve 4 decimal places of bp precision (1e-4 bps) with round-to-nearest in BigInt
  // so 1-ULP Q64.64 truncation in `oracle.rs` (`(basis << 64) / 28_800`) does not drift by 1e-4 bps.
  const den = (1n << 64n) * dtS * notionalPerLotMicro;
  const num = deltaCum * 3_600n * 10_000n * 10_000n;
  const half = den >> 1n;
  const scaled = num >= 0n ? (num + half) / den : (num - half) / den;
  return Number(scaled) / 10_000;
}

/**
 * Honest mark-vs-index basis in bps (for Depth-2 Inspector only, never mislabeled as Funding).
 * Excludes binary outcomes, `eqOp === 5` (`index_price_q64` holds `d_gate`), and `eqOp === 4` (`index_price_q64` holds `S_A`).
 */
export function computePremiumBps(
  m: Pick<
    DecodedMarketState,
    "instrumentKind" | "isFundingRateEmaEquation" | "isProbWeightedEquation" | "markPriceQ64" | "indexPriceQ64"
  >
): number {
  if (
    m.instrumentKind !== INSTRUMENT_LINEAR_PERP ||
    m.isFundingRateEmaEquation ||
    m.isProbWeightedEquation
  ) {
    return 0;
  }
  const indexMicro = m.indexPriceQ64 >> 64n;
  const markMicro = m.markPriceQ64 >> 64n;
  if (indexMicro <= 0n || markMicro <= 0n) {
    return 0;
  }
  const scaled = ((markMicro - indexMicro) * 10_000n * 100n) / indexMicro;
  return Number(scaled) / 100;
}

/**
 * Honest bps change since first observed non-zero session open mark (`null` if unchanged or uninitialized).
 */
export function computeSessionChangeBps(openMarkMicro: bigint, currentMarkMicro: bigint): number | null {
  if (openMarkMicro <= 0n || currentMarkMicro <= 0n || currentMarkMicro === openMarkMicro) {
    return null;
  }
  const scaled = ((currentMarkMicro - openMarkMicro) * 10_000n * 100n) / openMarkMicro;
  return Number(scaled) / 100;
}

export function extractMarketMarkMicro(arena: SvmArena, m: DecodedMarketState): bigint {
  if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    const raw = (m.markPriceQ64 * 1_000_000n) >> 64n;
    return raw > 0n ? raw : 0n;
  }
  return resolveLiveMarketMarkMicro(arena, m);
}

export interface FundingObservation {
  cum: bigint;
  ts: bigint;
  hourlyBps: number | null;
}

export interface SessionOpenRecord {
  openMarkMicro: bigint;
  startTsMs: number;
}

export interface JitoRateTrackerState {
  lastTsS: bigint;
  lastRateQ64: bigint;
  lastAccrualTsS: bigint;
  lastAccrualRateQ64: bigint;
  observationCount: number;
  apyBps: number | null;
  source: JitoSolApySource;
}

export interface LpFeeObservationState {
  firstTsS: bigint;
  firstAccQ64: bigint;
  lastTsS: bigint;
  lastAccQ64: bigint;
  lastBledPairs: bigint;
  cumFeeOnlyQ64: bigint;
  observationCount: number;
  lpFeeApyBps: number | null;
}

const SECONDS_PER_YEAR_BIG = 31_536_000n;

export class MarketSessionTracker {
  readonly fundingByMarket = new Map<number, FundingObservation>();
  readonly sessionByMarket = new Map<number, SessionOpenRecord>();
  readonly lpFeeByMarket = new Map<number, LpFeeObservationState>();
  readonly sessionVolumeByMarket = new Map<number, bigint>();
  readonly sparklineByMarket = new Map<number, number[]>();
  readonly change24hBpsByMarket = new Map<number, number | null>();
  readonly oracleSourceByMarket = new Map<number, OracleSourceKind>();
  jitoRateState: JitoRateTrackerState | null = null;
  liveSeamTsMs: number | undefined = undefined;
  liveSeamSlot: number | undefined = undefined;

  observeJitoRate(tsS: bigint, rateQ64: bigint): JitoApyObservationResult {
    if (rateQ64 <= 0n) {
      return {
        jitosolApyBps: this.jitoRateState?.apyBps ?? null,
        jitosolApySource: this.jitoRateState?.source ?? "warming",
        observationCount: this.jitoRateState?.observationCount ?? 0,
      };
    }
    const prev = this.jitoRateState;
    if (!prev) {
      this.jitoRateState = {
        lastTsS: tsS,
        lastRateQ64: rateQ64,
        lastAccrualTsS: tsS,
        lastAccrualRateQ64: rateQ64,
        observationCount: 1,
        apyBps: null,
        source: "warming",
      };
      return { jitosolApyBps: null, jitosolApySource: "warming", observationCount: 1 };
    }
    if (tsS > prev.lastTsS) {
      const nextCount = prev.observationCount + 1;
      if (rateQ64 > prev.lastRateQ64) {
        const baseTsS = prev.source === "onchain-accrual" ? prev.lastAccrualTsS : prev.lastTsS;
        const baseRateQ64 = prev.source === "onchain-accrual" ? prev.lastAccrualRateQ64 : prev.lastRateQ64;
        const dtS = tsS - baseTsS;
        const delta = rateQ64 - baseRateQ64;
        const den = baseRateQ64 * dtS;
        const num = delta * SECONDS_PER_YEAR_BIG * 10_000n;
        const half = den >> 1n;
        const apyBps = Number((num + half) / den);
        this.jitoRateState = {
          lastTsS: tsS,
          lastRateQ64: rateQ64,
          lastAccrualTsS: tsS,
          lastAccrualRateQ64: rateQ64,
          observationCount: nextCount,
          apyBps,
          source: "onchain-accrual",
        };
      } else if (rateQ64 === prev.lastRateQ64 && prev.source === "onchain-accrual") {
        // Real Solana stake-pool exchange rate accrues at epoch boundaries (~48h);
        // flat intra-epoch ticks preserve the observed onchain-accrual APY rather than wiping to fixture-no-accrual.
        this.jitoRateState = {
          ...prev,
          lastTsS: tsS,
          observationCount: nextCount,
        };
      } else {
        this.jitoRateState = {
          lastTsS: tsS,
          lastRateQ64: rateQ64,
          lastAccrualTsS: tsS,
          lastAccrualRateQ64: rateQ64,
          observationCount: nextCount,
          apyBps: null,
          source: "fixture-no-accrual",
        };
      }
    }
    const cur = this.jitoRateState ?? prev;
    return {
      jitosolApyBps: cur.apyBps,
      jitosolApySource: cur.source,
      observationCount: cur.observationCount,
    };
  }

  observeLpFeeIndex(
    marketId: number,
    tsS: bigint,
    accUsdcPerShareQ64: bigint,
    ammBledUsdcMicro = 0n,
    ammTotalLpShares = 0n
  ): number | null {
    const bledPairs = ammBledUsdcMicro > 0n ? ammBledUsdcMicro / 1_000_000n : 0n;
    const prev = this.lpFeeByMarket.get(marketId);
    if (!prev) {
      this.lpFeeByMarket.set(marketId, {
        firstTsS: tsS,
        firstAccQ64: accUsdcPerShareQ64,
        lastTsS: tsS,
        lastAccQ64: accUsdcPerShareQ64,
        lastBledPairs: bledPairs,
        cumFeeOnlyQ64: 0n,
        observationCount: 1,
        lpFeeApyBps: null,
      });
      return null;
    }
    if (tsS > prev.lastTsS) {
      prev.observationCount += 1;
      const stepDeltaAcc = accUsdcPerShareQ64 > prev.lastAccQ64 ? accUsdcPerShareQ64 - prev.lastAccQ64 : 0n;
      const stepDeltaBledPairs = bledPairs > prev.lastBledPairs ? bledPairs - prev.lastBledPairs : 0n;
      // Subtract returned LP principal decay (`pm_amm.rs:624`) so ONLY honest earned swap fees count toward APY!
      const stepBledPerShareQ64 =
        ammTotalLpShares > 0n && stepDeltaBledPairs > 0n
          ? (stepDeltaBledPairs * ONE_Q64) / ammTotalLpShares
          : 0n;
      const stepFeeOnlyQ64 =
        stepDeltaAcc > stepBledPerShareQ64 + 1_000n ? stepDeltaAcc - stepBledPerShareQ64 : 0n;
      prev.cumFeeOnlyQ64 += stepFeeOnlyQ64;
      prev.lastTsS = tsS;
      prev.lastAccQ64 = accUsdcPerShareQ64;
      prev.lastBledPairs = bledPairs;
      if (prev.observationCount >= 2 && tsS > prev.firstTsS && prev.cumFeeOnlyQ64 > 0n) {
        const dtS = tsS - prev.firstTsS;
        const den = ONE_Q64 * dtS;
        const num = prev.cumFeeOnlyQ64 * SECONDS_PER_YEAR_BIG * 10_000n;
        const half = den >> 1n;
        const rawBps = Number((num + half) / den);
        prev.lpFeeApyBps = Math.min(50_000, Math.max(1, rawBps));
      } else {
        prev.lpFeeApyBps = null;
      }
    }
    return prev.lpFeeApyBps;
  }

  addSessionVolume(marketId: number, notionalMicroUsdc: bigint): void {
    if (notionalMicroUsdc <= 0n) return;
    this.sessionVolumeByMarket.set(
      marketId,
      (this.sessionVolumeByMarket.get(marketId) ?? 0n) + notionalMicroUsdc
    );
  }

  getSessionVolume(marketId: number): bigint {
    return this.sessionVolumeByMarket.get(marketId) ?? 0n;
  }

  setMarketSeriesStats(
    marketId: number,
    sparkline: number[],
    change24hBps: number | null,
    oracleSource?: OracleSourceKind
  ): void {
    this.sparklineByMarket.set(marketId, sparkline);
    this.change24hBpsByMarket.set(marketId, change24hBps);
    if (oracleSource !== undefined) {
      this.oracleSourceByMarket.set(marketId, oracleSource);
    }
  }

  setLiveSeam(tsMs: number, slot: number): void {
    this.liveSeamTsMs = tsMs;
    this.liveSeamSlot = slot;
  }

  observeMarket(
    arena: SvmArena,
    m: DecodedMarketState,
    nowMs = Date.now()
  ): {
    fundingRateHourlyBps: number | null;
    premiumBps: number;
    sessionOpenMarkMicro: string;
    sessionChangeBps: number | null;
    sessionStartTsMs: number;
    lpFeeApyBps: number | null;
  } {
    const currentMarkMicro = extractMarketMarkMicro(arena, m);
    let session = this.sessionByMarket.get(m.marketId);
    if (!session) {
      if (currentMarkMicro > 0n) {
        session = { openMarkMicro: currentMarkMicro, startTsMs: nowMs };
        this.sessionByMarket.set(m.marketId, session);
      }
    } else if (session.openMarkMicro <= 0n && currentMarkMicro > 0n) {
      session = { openMarkMicro: currentMarkMicro, startTsMs: nowMs };
      this.sessionByMarket.set(m.marketId, session);
    }
    const openMarkMicro = session?.openMarkMicro ?? 0n;
    const sessionStartTsMs = session?.startTsMs ?? nowMs;
    const sessionChangeBps = computeSessionChangeBps(openMarkMicro, currentMarkMicro);
    const premiumBps = computePremiumBps(m);

    let fundingRateHourlyBps: number | null = null;
    if (m.instrumentKind === INSTRUMENT_LINEAR_PERP && !m.isContingentPerp) {
      const prev = this.fundingByMarket.get(m.marketId);
      if (!prev) {
        this.fundingByMarket.set(m.marketId, {
          cum: m.cumFundingLongQ64,
          ts: m.lastFundingTsS,
          hourlyBps: null,
        });
      } else if (m.lastFundingTsS > prev.ts) {
        const nextHourly = computeCoreFundingHourlyBps(
          prev.cum,
          prev.ts,
          m.cumFundingLongQ64,
          m.lastFundingTsS,
          currentMarkMicro,
          m.lotSizeMicroUsdc
        );
        this.fundingByMarket.set(m.marketId, {
          cum: m.cumFundingLongQ64,
          ts: m.lastFundingTsS,
          hourlyBps: nextHourly,
        });
        fundingRateHourlyBps = nextHourly;
      } else {
        fundingRateHourlyBps = prev.hourlyBps;
      }
    }

    let lpFeeApyBps: number | null = null;
    if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && m.ammTotalLpShares > 0n) {
      const obsTsS =
        m.lastLazerTsUs > 0n
          ? m.lastLazerTsUs / 1_000_000n
          : BigInt(Math.floor(nowMs / 1_000));
      lpFeeApyBps = this.observeLpFeeIndex(
        m.marketId,
        obsTsS,
        m.accUsdcPerShareQ64,
        m.ammBledUsdcMicro,
        m.ammTotalLpShares
      );
    }

    return {
      fundingRateHourlyBps,
      premiumBps,
      sessionOpenMarkMicro: openMarkMicro.toString(),
      sessionChangeBps,
      sessionStartTsMs,
      lpFeeApyBps,
    };
  }
}

const TRACKER_BY_ARENA = new WeakMap<SvmArena, MarketSessionTracker>();

export function getOrCreateMarketSessionTracker(arena: SvmArena): MarketSessionTracker {
  let tracker = TRACKER_BY_ARENA.get(arena);
  if (!tracker) {
    tracker = new MarketSessionTracker();
    TRACKER_BY_ARENA.set(arena, tracker);
  }
  return tracker;
}

function buildSuperWeaponTelemetry(
  arena: SvmArena,
  m: DecodedMarketState,
  slabGate5: DecodedSlabGate5Meta | null,
  arenaNowTsS?: number,
  globalConfigBytes: Uint8Array = GLOBAL_CONFIG_BYTES_CACHED
): {
  orPmAmm?: MarketOrPmAmmDto;
  anomalyCooldown: MarketAnomalyCooldownDto;
  simplex?: MarketSimplexDto;
  microSlab?: MarketMicroSlabDto;
  fundingRate?: MarketFundingRateDto;
  printJitoYield?: MarketPrintJitoYieldDto;
} {
  const tracker = getOrCreateMarketSessionTracker(arena);
  const rawGlobalForJito = arena.readSmallIntoScratch(
    globalConfigBytes,
    GLOBAL_CONFIG_SIZE
  );
  const printJitoYield =
    rawGlobalForJito && rawGlobalForJito.byteLength >= GLOBAL_CONFIG_SIZE
      ? (() => {
          const g = decodeGlobalConfig(rawGlobalForJito);
          const obsTsS =
            g.lastOracleSyncTsS > 0n
              ? g.lastOracleSyncTsS
              : BigInt(arenaNowTsS ?? Math.floor(Date.now() / 1_000));
          const jitoObs = tracker.observeJitoRate(obsTsS, g.jitosolExchangeRateQ64);
          return computePrintJitoYield(g.jitosolExchangeRateQ64, m.baseMakerRebateBps, jitoObs);
        })()
      : undefined;

  const orPmAmm: MarketOrPmAmmDto | undefined =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && (m.ammL0Q64 > 0n || m.orFlags !== 0)
      ? {
          enabled: m.orEnabled,
          asymFeeEnabled: m.orAsymFeeEnabled,
          rvEwmaEnabled: m.orRvEwmaEnabled,
          orFlags: m.orFlags,
          zOffsetQ64: m.orZOffsetQ64.toString(),
          sigmaBps: m.orSigmaBps,
          rebalFeeBps: m.orRebalFeeBps,
          skewSlopeBps: m.orSkewSlopeBps,
          rvLastSpotMicro: m.orRvLastSpotMicro.toString(),
          rvLastTsS: m.orRvLastTsS,
        }
      : undefined;

  const anomalyCooldown: MarketAnomalyCooldownDto = (() => {
    const lastSyncS = Number(m.lastLazerTsUs / 1_000_000n);
    const wallS = Math.floor(Date.now() / 1000);
    const refNowS =
      arenaNowTsS !== undefined && arenaNowTsS > 0
        ? arenaNowTsS
        : Math.abs(wallS - lastSyncS) <= 86_400
          ? wallS
          : lastSyncS;
    const elapsed = refNowS > lastSyncS ? refNowS - lastSyncS : 0;
    const liveCooldownRemS =
      m.anomalyCooldownRemS > 0 ? Math.max(0, m.anomalyCooldownRemS - elapsed) : 0;
    return {
      anchorPxMicro: m.anomalyAnchorPxMicro.toString(),
      anchorAgeS: m.anomalyAnchorAgeS,
      cooldownRemS: m.anomalyCooldownRemS,
      liveCooldownRemS,
    };
  })();

  const simplex: MarketSimplexDto | undefined = m.isSimplexMarket
    ? {
        groupId: m.simplexGroupId,
        nOutcomes: m.simplexNOutcomes,
        outcomeIdx: m.simplexOutcomeIdx,
        anchorMktId: m.simplexAnchorMktId,
        flags: m.simplexFlags,
        resolvedNoMask: m.simplexResolvedNoMask,
        winnerIdx: m.simplexWinnerIdx,
        netCompleteSetsLots: m.simplexNetCompleteSetsLots.toString(),
        initMask: m.simplexInitMask,
        settledSpotMicro: m.simplexSettledSpotMicro.toString(),
        emergencyVoid: m.simplexEmergencyVoid,
        upperStrikeMicroUsdc: m.upperStrikeMicroUsdc.toString(),
      }
    : undefined;

  const microSlab: MarketMicroSlabDto | undefined =
    m.isMicroSlab && slabGate5
      ? {
          isolated: m.isMicroSlabIsolated,
          graduated: m.isMicroSlabGraduated,
          windDown: m.isMicroSlabWindDown,
          flags: slabGate5.microSlab.flags,
          modeFlags: m.microSlabModeFlags,
          creatorMarginKeyPrefix: `0x${slabGate5.microSlab.creatorMarginKeyPrefix.toString(16)}`,
          bondMicroUsdc: slabGate5.microSlab.bondMicroUsdc.toString(),
          creatorFeeAccruedMicro: slabGate5.microSlab.creatorFeeAccruedMicro.toString(),
          cumRealFeesMicro: slabGate5.microSlab.cumRealFeesMicro.toString(),
          isoPoolMicro: slabGate5.microSlab.isoPoolMicro.toString(),
          uncoveredLossMicro: slabGate5.microSlab.uncoveredLossMicro.toString(),
          gradLastCkptTsS: slabGate5.microSlab.gradLastCkptTsS,
          minDepthKusd: slabGate5.microSlab.minDepthKusd,
          gradCkptCount: slabGate5.microSlab.gradCkptCount,
          gradMinCkpts: MICRO_GRAD_MIN_CKPTS,
          gradMinRealFeesMicro: MICRO_GRAD_MIN_REAL_FEES_MICRO.toString(),
          microCreatedTsS: slabGate5.microSlab.microCreatedTsS,
          emergencyVoided: m.isEmergencyVoided || slabGate5.microSlab.isEmergencyVoided,
        }
      : undefined;

  // Strictly gated to `eqOp === 5` (`m.isFundingRateEmaEquation`) — NEVER read `slabGate5.fundingEma` on source slabs!
  const fundingRate: MarketFundingRateDto | undefined =
    m.isFundingRateEmaEquation && slabGate5
      ? (() => {
          const emaQ64 = slabGate5.fundingEma.emaQ64;
          const emaAprBps = Number((emaQ64 * 10_000n) >> 64n);
          const markMicro = m.markPriceQ64 >> 64n;
          const impliedAprBps =
            m.fundingUnit100PctMicroUsdc > 0n
              ? Number(((markMicro - m.fundingParMicroUsdc) * 10_000n) / m.fundingUnit100PctMicroUsdc)
              : emaAprBps;
          return {
            sourceMarketId: m.fundingSourceMarketId,
            parUsd: m.fundingParUsd,
            parMicroUsdc: m.fundingParMicroUsdc.toString(),
            unit100PctMicroUsdc: m.fundingUnit100PctMicroUsdc.toString(),
            scaleExp: m.eqScaleExp,
            emaQ64: emaQ64.toString(),
            emaAprBps,
            impliedAprBps,
            dGateMicroUsdc: m.fundingDGateMicroUsdc.toString(),
            lastTsS: Number(slabGate5.fundingEma.lastTsS),
            initialized: slabGate5.fundingEma.initialized,
            sampleCount: slabGate5.fundingEma.sampleCount,
          };
        })()
      : undefined;

  return {
    orPmAmm,
    anomalyCooldown,
    simplex,
    microSlab,
    fundingRate,
    printJitoYield,
  };
}

export function refreshMakerIndexFromArena(arena: SvmArena, makerIndex: MakerPrefixIndex): void {
  const marginPks = arena.listAccountsByDisc(0x0147_524d_4452_454dn);
  for (const pkBytes of marginPks) {
    const raw = arena.readSmallIntoScratch(pkBytes, MARGIN_ACCOUNT_SIZE);
    if (raw) {
      makerIndex.upsertMarginAccount(pubkeyToBase58(pkBytes), raw);
    }
  }
}

function formatUsdCompact(micro: bigint): string {
  const num = Number(micro) / 1_000_000;
  if (!Number.isFinite(num)) return "$0";
  return num >= 100 ? `$${Math.round(num).toLocaleString("en-US")}` : `$${Number(num.toFixed(4))}`;
}

function deriveResolutionSummary(meta: GenesisMarketMeta, m: DecodedMarketState): string {
  if (meta.resolutionSummary && meta.resolutionSummary.length > 0) {
    return meta.resolutionSummary;
  }
  if (m.isFundingRateEmaEquation) {
    return `Tracks 8h-EMA annualized funding rate of Market #${m.fundingSourceMarketId} around $${m.fundingParUsd} par.`;
  }
  if (m.isSimplexMarket) {
    const nOut = m.simplexNOutcomes || 3;
    const feed = formatFeedLabel(m.pythLazerFeedId);
    const kLo = m.parametricStrikeQ64 >> 64n;
    if (m.comparisonOp === COMPARE_IN_RANGE && m.upperStrikeMicroUsdc > 0n) {
      return `Mutually exclusive ${nOut}-outcome range bucket: settles YES ($1.00) if ${feed}/USD is in [${formatUsdCompact(kLo)}, ${formatUsdCompact(m.upperStrikeMicroUsdc)}) at expiry.`;
    }
    if (m.comparisonOp === COMPARE_STRICTLY_LESS && kLo > 0n) {
      return `Mutually exclusive ${nOut}-outcome range bucket: settles YES ($1.00) if ${feed}/USD < ${formatUsdCompact(kLo)} at expiry.`;
    }
    if (m.comparisonOp === COMPARE_GREATER_OR_EQUAL && kLo > 0n) {
      return `Mutually exclusive ${nOut}-outcome range bucket: settles YES ($1.00) if ${feed}/USD ≥ ${formatUsdCompact(kLo)} at expiry.`;
    }
    return `Mutually exclusive ${nOut}-outcome range cluster (Group #${m.simplexGroupId}); exactly one bucket settles $1.00, others $0.00.`;
  }
  if (m.isEquationMarket) {
    return `Composable equation perpetual settling continuously to ${formatEquationFormula(m)}.`;
  }
  if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && m.parametricStrikeQ64 > 0n) {
    const strikeStr = formatUsdCompact(m.parametricStrikeQ64 >> 64n);
    const opSym =
      m.comparisonOp === COMPARE_LESS_OR_EQUAL
        ? "≤"
        : m.comparisonOp === COMPARE_STRICTLY_LESS
          ? "<"
          : "≥";
    return `Settles YES ($1.00) if Pyth Lazer ${formatFeedLabel(m.pythLazerFeedId)}/USD ${opSym} ${strikeStr} at expiry; otherwise NO ($0.00).`;
  }
  if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
    return meta.resolutionSpec?.question
      ? `${meta.resolutionSpec.question} — 3-of-5 Switchboard TEE enclave quorum.`
      : "Binary outcome settling to $1.00 (YES) or $0.00 (NO) via 3-of-5 Switchboard TEE quorum.";
  }
  if (m.isMicroSlab) {
    return `Permissionless isolated community perpetual ($500 creator bond, USDC-only margin, ${formatFeedLabel(m.pythLazerFeedId)}/USD).`;
  }
  return `Continuous linear perpetual funded hourly against Pyth Lazer ${formatFeedLabel(m.pythLazerFeedId)}/USD.`;
}

function deriveLinkedMarketId(meta: GenesisMarketMeta, m: DecodedMarketState): number | null {
  if (meta.linkedMarketId !== undefined) {
    return meta.linkedMarketId;
  }
  if (m.isFundingRateEmaEquation && m.fundingSourceMarketId > 0) {
    return m.fundingSourceMarketId;
  }
  if (m.isProbWeightedEquation && m.eqLinkedEventMktId > 0) {
    return m.eqLinkedEventMktId;
  }
  if (m.isContingentPerp && m.contingentEventMarketId > 0) {
    return m.contingentEventMarketId;
  }
  if (m.isSimplexMarket && m.simplexAnchorMktId > 0 && m.simplexAnchorMktId !== m.marketId) {
    return m.simplexAnchorMktId;
  }
  if (m.marketId === 1) return 3;
  if (m.marketId === 3) return 1;
  return null;
}

export function buildMarketDto(
  arena: SvmArena,
  meta: GenesisMarketMeta,
  conservationOk: boolean,
  includeRaw = false,
  arenaNowTsS?: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): MarketSummaryExtendedDto | null {
  const raw = arena.readAccount(meta.marketBytes);
  if (!raw || raw.byteLength < MARKET_STATE_SIZE) return null;
  const m = decodeMarketState(raw);
  const nowS = Math.max(Number(m.lastLazerTsUs / 1_000_000n), 1_700_000_000);
  const sample =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && m.ammLEffQ64 > 0n
      ? arena.samplePmAmmCurve(meta.marketBytes, BigInt(nowS))
      : null;
  const rawSlabForGate5 =
    m.isMicroSlab || m.isFundingRateEmaEquation
      ? arena.readSlabIntoScratch(meta.slabBytes)
      : null;
  const slabGate5 =
    rawSlabForGate5 && rawSlabForGate5.byteLength >= 240
      ? decodeSlabHeaderGate5(rawSlabForGate5)
      : null;
  const globalCfgBytes = programId.equals(MERIDIAN_PROGRAM_ID)
    ? GLOBAL_CONFIG_BYTES_CACHED
    : deriveGlobalConfigPda(programId)[0].toBytes();
  const sw = buildSuperWeaponTelemetry(arena, m, slabGate5, arenaNowTsS, globalCfgBytes);
  const tracker = getOrCreateMarketSessionTracker(arena);
  const liveMetrics = tracker.observeMarket(
    arena,
    m,
    arenaNowTsS !== undefined && arenaNowTsS > 0 ? arenaNowTsS * 1_000 : Date.now()
  );

  const effectiveTotalVaultUsdcMicro =
    m.isMicroSlab && slabGate5
      ? (() => {
          const netWithSlab =
            m.netVaultUsdcMicro +
            slabGate5.microSlab.bondMicroUsdc +
            slabGate5.microSlab.creatorFeeAccruedMicro -
            slabGate5.microSlab.uncoveredLossMicro;
          return netWithSlab > 0n ? netWithSlab : 0n;
        })()
      : m.totalVaultUsdcMicro;

  const trackedChange24h = tracker.change24hBpsByMarket.get(m.marketId);
  const change24hBps =
    trackedChange24h !== undefined ? trackedChange24h : liveMetrics.sessionChangeBps;
  const sessionVolumeMicroUsdc = tracker.getSessionVolume(m.marketId).toString();
  const sparkline = tracker.sparklineByMarket.get(m.marketId);
  const oracleSource: OracleSourceKind =
    tracker.oracleSourceByMarket.get(m.marketId) ?? meta.oracleSource ?? "svm-local";

  const dto: MarketSummaryExtendedDto = {
    marketId: m.marketId,
    pubkey: meta.marketPubkey.toBase58(),
    slabPubkey: meta.slabPubkey.toBase58(),
    usdcVaultPubkey: meta.vaultPubkey.toBase58(),
    symbol: meta.symbol,
    title: meta.title,
    resolutionSummary: deriveResolutionSummary(meta, m),
    instrumentKind: m.instrumentKind as 0 | 1 | 2,
    riskGroupId: m.riskGroupId,
    marketStatus: m.marketStatus,
    resolutionKind: m.resolutionKind,
    markPriceQ64: m.markPriceQ64.toString(),
    indexPriceQ64: m.indexPriceQ64.toString(),
    parametricStrikeQ64: m.parametricStrikeQ64.toString(),
    expiryTsS: Number(m.expiryTsS),
    ammScoreZQ64: m.ammScoreZQ64.toString(),
    ammLEffQ64: m.ammLEffQ64.toString(),
    ammL0Q64: m.ammL0Q64.toString(),
    ammYesReserveQ64: m.ammYesReserveQ64.toString(),
    ammNoReserveQ64: m.ammNoReserveQ64.toString(),
    ammBledUsdcMicro: m.ammBledUsdcMicro.toString(),
    ammTotalLpShares: m.ammTotalLpShares.toString(),
    ammDynamicFeeBps: sample ? sample.ammDynFeeBps : m.ammFBaseBps,
    dEffMicroUsdc: m.dEffMicroUsdc.toString(),
    openInterestLots: m.openInterestLots.toString(),
    oiWindowStartLots: m.oiWindowStartLots.toString(),
    vwapPrice300sBps: m.vwapPrice300sBps,
    dcrState: m.dcrState,
    teeAttestationMask: m.teeAttestationMask,
    proposedOutcomeBps: m.proposedOutcomeBps,
    resolvedOutcomeBps: m.resolvedOutcomeBps,
    fastTrackUnlockTsS: Number(m.fastTrackUnlockTsS),
    proposerBondMicroUsdc: m.proposerBondMicroUsdc.toString(),
    challengerBondMicroUsdc: m.challengerBondMicroUsdc.toString(),
    resolutionSpecHashHex: m.resolutionSpecHashHex,
    comparisonOp: m.comparisonOp,
    vaultConservationOk: conservationOk,
    totalVaultUsdcMicro: effectiveTotalVaultUsdcMicro.toString(),
    tickSizeMicroUsdc: m.tickSizeMicroUsdc || (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 100 : 1_000_000),
    impliedVolBps: m.impliedVolBps,
    isContingentPerp: m.isContingentPerp,
    contingentEventMarketId: m.contingentEventMarketId,
    contingentTriggerOutcome: m.contingentTriggerOutcome,
    contingentTargetPerpMarketId: m.contingentTargetPerpMarketId,
    orPmAmm: sw.orPmAmm,
    cashbackPoolMicroUsdc: m.cashbackPoolMicroUsdc.toString(),
    anomalyCooldown: sw.anomalyCooldown,
    equation: m.isEquationMarket
      ? {
          eqOp: m.eqOp,
          feedBId: m.eqFeedBId,
          linkedEventMktId: m.eqLinkedEventMktId,
          spreadBiasUsd: m.eqSpreadBiasUsd,
          scaleExp: m.eqScaleExp,
          formula: formatEquationFormula(m),
        }
      : undefined,
    simplex: sw.simplex,
    microSlab: sw.microSlab,
    fundingRate: sw.fundingRate,
    printJitoYield: sw.printJitoYield,
    fundingRateHourlyBps: liveMetrics.fundingRateHourlyBps,
    premiumBps: liveMetrics.premiumBps,
    sessionOpenMarkMicro: liveMetrics.sessionOpenMarkMicro,
    sessionChangeBps: liveMetrics.sessionChangeBps,
    sessionStartTsMs: liveMetrics.sessionStartTsMs,
    change24hBps,
    sessionVolumeMicroUsdc,
    sparkline,
    oracleSource,
    oracleConfBps: m.oracleConfBps,
    linkedMarketId: deriveLinkedMarketId(meta, m),
    lpFeeApyBps: liveMetrics.lpFeeApyBps,
    slug: meta.slug,
    category: meta.category,
    isCommunity: meta.isCommunity ?? (m.marketId >= 0x8000 || m.isMicroSlab),
    creatorPubkey: meta.creatorPubkey,
    clusterHeading: meta.clusterHeading,
    outcomeLabel: meta.outcomeLabel,
    upperStrikeMicroUsdc: m.isSimplexMarket ? m.upperStrikeMicroUsdc.toString() : undefined,
    simplexInitMask: m.isSimplexMarket ? m.simplexInitMask : undefined,
    simplexSettledSpotMicro: m.isSimplexMarket ? m.simplexSettledSpotMicro.toString() : undefined,
    microCreatedTsS: slabGate5 && m.isMicroSlab ? slabGate5.microSlab.microCreatedTsS : undefined,
    emergencyVoided:
      m.isEmergencyVoided ||
      m.simplexEmergencyVoid ||
      Boolean(slabGate5 && m.isMicroSlab && slabGate5.microSlab.isEmergencyVoided),
    pythLazerFeedId: m.pythLazerFeedId,
    lastLazerTsUs: m.lastLazerTsUs.toString(),
    imageUrl: meta.imageUrl,
    imageSha256: meta.imageSha256,
    imageAttribution: meta.imageAttribution,
  };
  if (includeRaw) {
    dto.rawMarketBase64 = Buffer.from(raw).toString("base64");
  }
  return dto;
}

const MAX_EQ_MARK_MICRO_USDC = 100_000_000_000_000n;

export function resolveLiveMarketMarkMicro(
  arena: SvmArena,
  m: DecodedMarketState,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): bigint {
  if (m.isProbWeightedEquation) {
    const [evPda] = deriveMarketPda(m.eqLinkedEventMktId, programId);
    const rawEv = arena.readAccount(evPda.toBytes());
    if (rawEv && rawEv.byteLength >= MARKET_STATE_SIZE) {
      const ev = decodeMarketState(rawEv);
      if (ev.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        const sA = m.indexPriceQ64 >> 64n;
        if (sA > 0n) {
          const floor = BigInt(Math.max(1, m.tickSizeMicroUsdc || 1));
          const pLiveQ64 =
            ev.marketStatus === 4
              ? (BigInt(ev.resolvedOutcomeBps) << 64n) / 10_000n
              : ev.markPriceQ64 < 0n
                ? 0n
                : ev.markPriceQ64 > ONE_Q64
                  ? ONE_Q64
                  : ev.markPriceQ64;
          if (pLiveQ64 === 0n) return floor;
          const q = (sA * pLiveQ64 + (1n << 63n)) >> 64n;
          if (q <= MAX_EQ_MARK_MICRO_USDC) {
            return q < floor ? floor : q;
          }
        }
      }
    }
  }
  return m.markPriceQ64 >> 64n;
}

export function buildUnifiedBookSnapshot(
  arena: SvmArena,
  meta: GenesisMarketMeta,
  makerIndex: MakerPrefixIndex,
  conservationReport: ConservationReport,
  depth = 50,
  frameType: "snapshot" | "delta" = "snapshot",
  includeRaw = false,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): {
  book: UnifiedBookSnapshotFrame;
  decodedMarket: DecodedMarketState;
  rawMarket?: Uint8Array;
  rawSlab?: Uint8Array;
  restingOrders: ReturnType<typeof decodeSlabL2Book>["restingOrders"];
} | null {
  const rawMarket = includeRaw
    ? arena.readAccount(meta.marketBytes)
    : arena.readSmallIntoScratch(meta.marketBytes, MARKET_STATE_SIZE);
  const rawSlab = includeRaw
    ? arena.readAccount(meta.slabBytes)
    : arena.readSlabIntoScratch(meta.slabBytes);
  if (!rawMarket || !rawSlab || rawSlab.byteLength < ORDERBOOK_SLAB_SIZE) return null;

  const m = decodeMarketState(rawMarket);
  const slabTickSize = new DataView(rawSlab.buffer, rawSlab.byteOffset, 96).getUint32(0x5c, true);
  const tickUnit =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      ? m.tickSizeMicroUsdc || 100
      : Math.max(1, slabTickSize, m.tickSizeMicroUsdc || 1_000_000);
  const liveMarkMicro =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 0n : resolveLiveMarketMarkMicro(arena, m, programId);
  const liveMarkTick =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
      ? Number((m.markPriceQ64 * 10_000n) >> 64n)
      : liveMarkMicro > 0n
        ? Math.max(1, Number(liveMarkMicro / BigInt(tickUnit)))
        : 0;
  const slabDecoded = decodeSlabL2Book(rawSlab, makerIndex, depth, liveMarkTick > 0 ? liveMarkTick : undefined);
  const nowS = Math.max(Number(m.lastLazerTsUs / 1_000_000n), 1_700_000_000);
  const curve =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && m.ammLEffQ64 > 0n
      ? arena.samplePmAmmCurve(meta.marketBytes, BigInt(nowS))
      : null;

  const bidBuckets = new Map<
    number,
    { direct: bigint; synNo: bigint; pegged: bigint; amm: bigint }
  >();
  const askBuckets = new Map<
    number,
    { direct: bigint; synNo: bigint; pegged: bigint; amm: bigint }
  >();

  for (const lvl of slabDecoded.bids) {
    bidBuckets.set(lvl.priceTick, {
      direct: lvl.clobDirectLots,
      synNo: lvl.clobSyntheticNoLots,
      pegged: lvl.oraclePeggedLots,
      amm: 0n,
    });
  }
  for (const lvl of slabDecoded.asks) {
    askBuckets.set(lvl.priceTick, {
      direct: lvl.clobDirectLots,
      synNo: lvl.clobSyntheticNoLots,
      pegged: lvl.oraclePeggedLots,
      amm: 0n,
    });
  }

  if (curve) {
    // Merge non-zero continuous pm-AMM curve buckets onto discrete 100-bps grid
    for (let b = 0; b < 100; b++) {
      const askLots = curve.askBucketLots[b];
      if (askLots > 0n) {
        const askTick = Math.min(9_999, (b + 1) * 100);
        const existing = askBuckets.get(askTick);
        if (existing) {
          existing.amm += askLots;
        } else {
          askBuckets.set(askTick, { direct: 0n, synNo: 0n, pegged: 0n, amm: askLots });
        }
      }
      const bidLots = curve.bidBucketLots[b];
      if (bidLots > 0n) {
        const bidTick = Math.max(1, b * 100);
        const existing = bidBuckets.get(bidTick);
        if (existing) {
          existing.amm += bidLots;
        } else {
          bidBuckets.set(bidTick, { direct: 0n, synNo: 0n, pegged: 0n, amm: bidLots });
        }
      }
    }
  }

  let cumBid = 0n;
  const bids: HybridBookLevelDto[] = Array.from(bidBuckets.entries())
    .sort((a, b) => b[0] - a[0])
    .slice(0, depth)
    .map(([priceBps, q]) => {
      cumBid += q.direct + q.synNo + q.pegged + q.amm;
      return {
        priceBps,
        clobDirectLots: q.direct.toString(),
        clobSyntheticNoLots: q.synNo.toString(),
        oraclePeggedLots: q.pegged.toString(),
        pmAmmCurveLots: q.amm.toString(),
        cumulativeTotalLots: cumBid.toString(),
      };
    });

  let cumAsk = 0n;
  const asks: HybridBookLevelDto[] = Array.from(askBuckets.entries())
    .sort((a, b) => a[0] - b[0])
    .slice(0, depth)
    .map(([priceBps, q]) => {
      cumAsk += q.direct + q.synNo + q.pegged + q.amm;
      return {
        priceBps,
        clobDirectLots: q.direct.toString(),
        clobSyntheticNoLots: q.synNo.toString(),
        oraclePeggedLots: q.pegged.toString(),
        pmAmmCurveLots: q.amm.toString(),
        cumulativeTotalLots: cumAsk.toString(),
      };
    });

  const slabGate5 =
    (m.isMicroSlab || m.isFundingRateEmaEquation) && rawSlab.byteLength >= 240
      ? decodeSlabHeaderGate5(rawSlab)
      : null;
  const globalCfgBytes = programId.equals(MERIDIAN_PROGRAM_ID)
    ? GLOBAL_CONFIG_BYTES_CACHED
    : deriveGlobalConfigPda(programId)[0].toBytes();
  const sw = buildSuperWeaponTelemetry(arena, m, slabGate5, undefined, globalCfgBytes);
  const tracker = getOrCreateMarketSessionTracker(arena);
  const liveMetrics = tracker.observeMarket(arena, m);

  return {
    book: {
      topic: `book:${m.marketId}`,
      type: frameType,
      slot: conservationReport.slot,
      seqNo: slabDecoded.orderSeqNo.toString(),
      marketId: m.marketId,
      instrumentKind: m.instrumentKind as 0 | 1 | 2,
      markPriceQ64: m.markPriceQ64.toString(),
      indexPriceQ64: m.indexPriceQ64.toString(),
      ammScoreZQ64: m.ammScoreZQ64.toString(),
      ammLEffQ64: m.ammLEffQ64.toString(),
      ammDynamicFeeBps: curve ? curve.ammDynFeeBps : m.ammFBaseBps,
      dEffMicroUsdc: m.dEffMicroUsdc.toString(),
      openInterestLots: m.openInterestLots.toString(),
      vaultConservationOk: conservationReport.conservationOk,
      tickSizeMicroUsdc: m.tickSizeMicroUsdc || (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 100 : 1_000_000),
      oraclePegCount: slabDecoded.oraclePegCount,
      vrfBatchSeq: slabDecoded.vrfBatchSeq.toString(),
      rpiOrderCount: slabDecoded.rpiOrderCount,
      orPmAmm: sw.orPmAmm,
      anomalyCooldown: sw.anomalyCooldown,
      simplex: sw.simplex,
      microSlab: sw.microSlab,
      fundingRate: sw.fundingRate,
      printJitoYield: sw.printJitoYield,
      fundingRateHourlyBps: liveMetrics.fundingRateHourlyBps,
      premiumBps: liveMetrics.premiumBps,
      sessionOpenMarkMicro: liveMetrics.sessionOpenMarkMicro,
      sessionChangeBps: liveMetrics.sessionChangeBps,
      sessionStartTsMs: liveMetrics.sessionStartTsMs,
      liveSeamTsMs: tracker.liveSeamTsMs,
      liveSeamSlot: tracker.liveSeamSlot,
      rpiCashbackPoolMicroUsdc: m.cashbackPoolMicroUsdc.toString(),
      bids,
      asks,
      topBidMakerMargins: slabDecoded.topBidMakerMargins,
      topAskMakerMargins: slabDecoded.topAskMakerMargins,
    },
    decodedMarket: m,
    rawMarket: includeRaw ? rawMarket : undefined,
    rawSlab: includeRaw ? rawSlab : undefined,
    restingOrders: slabDecoded.restingOrders,
  };
}

export function buildProbabilityCone(
  arena: SvmArena,
  meta: GenesisMarketMeta,
  slot: number,
  steps = 24
): ProbabilityConeFrame | null {
  const rawMarket = arena.readAccount(meta.marketBytes);
  if (!rawMarket || rawMarket.byteLength < MARKET_STATE_SIZE) return null;
  const m = decodeMarketState(rawMarket);
  const nowS = Math.max(Number(m.lastLazerTsUs / 1_000_000n), 1_700_000_000);
  const expiryS = Number(m.expiryTsS) > nowS ? Number(m.expiryTsS) : nowS + 86_400;
  const tauRemS = Math.max(60, expiryS - nowS);

  const curve =
    m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && m.ammLEffQ64 > 0n
      ? arena.samplePmAmmCurve(meta.marketBytes, BigInt(nowS))
      : null;
  const currentProbBps = curve
    ? curve.ammProbBps
    : Number(((m.markPriceQ64 * 10_000n) / ONE_Q64).valueOf()).valueOf() || 5_000;

  const points: ProbabilityConePointDto[] = [];
  const clampedSteps = Math.max(4, Math.min(48, steps));
  for (let i = 1; i <= clampedSteps; i++) {
    const horizonS = Math.floor((tauRemS * i) / (clampedSteps + 1));
    const c = arena.probConePoints(m.ammScoreZQ64, BigInt(tauRemS), BigInt(horizonS));
    const remRatioBps = Math.round(Math.sqrt((tauRemS - horizonS) / tauRemS) * 10_000);
    points.push({
      tsS: nowS + horizonS,
      medianBps: c.medianBps,
      upper1SigmaBps: c.upper1SigmaBps,
      lower1SigmaBps: c.lower1SigmaBps,
      upper2SigmaBps: c.upper2SigmaBps,
      lower2SigmaBps: c.lower2SigmaBps,
      projectedLEffRatioBps: remRatioBps,
    });
  }

  return {
    topic: `cone:${m.marketId}`,
    slot,
    marketId: m.marketId,
    expiryTsS: expiryS,
    tauEffSec: tauRemS,
    currentProbBps,
    ammAskEffBps: curve ? curve.ammAskEffBps : Math.min(9_999, currentProbBps + 15),
    ammBidEffBps: curve ? curve.ammBidEffBps : Math.max(1, currentProbBps - 15),
    bledMergedUsdcMicro: m.ammBledUsdcMicro.toString(),
    points,
  };
}

export function buildSpanTelemetry(
  arena: SvmArena,
  globalPubkeyBytes: Uint8Array,
  marginPubkeyBytes: Uint8Array,
  slot: number
): {
  marginPubkey: string;
  owner: string;
  usdcBalanceMicro: string;
  solLamports: string;
  jitosolLamports: string;
  lockedOrderUsdcMicro: string;
  decodedMargin: ReturnType<typeof decodeMarginAccount>;
  span: SpanTelemetryDto;
  rawMargin: Uint8Array;
} | null {
  const rawGlobal = arena.readAccount(globalPubkeyBytes);
  const rawMargin = arena.readAccount(marginPubkeyBytes);
  if (!rawGlobal || !rawMargin || rawMargin.byteLength < MARGIN_ACCOUNT_SIZE) return null;

  const g = decodeGlobalConfig(rawGlobal);
  const m = decodeMarginAccount(rawMargin, marginPubkeyBytes);
  const nowTsS = g.lastOracleSyncTsS > 0n ? g.lastOracleSyncTsS : 1_700_000_000n;
  const evalRep = arena.evalSpanHealth(globalPubkeyBytes, marginPubkeyBytes, nowTsS);
  if (!evalRep) return null;

  const marginPubkeyStr = pubkeyToBase58(marginPubkeyBytes);
  const healthInitQ64 = (BigInt(evalRep.healthInitBps) * ONE_Q64) / 10_000n;
  const healthMaintQ64 = (BigInt(evalRep.healthMaintBps) * ONE_Q64) / 10_000n;
  const jitoObs = getOrCreateMarketSessionTracker(arena).observeJitoRate(
    nowTsS,
    g.jitosolExchangeRateQ64
  );
  const jitosolApyBps = jitoObs.jitosolApyBps;
  const jitosolApySource = jitoObs.jitosolApySource;

  const baseLabels = ["-5.0%", "-2.5%", "0.0%", "+2.5%", "+5.0%"];
  const groups: SpanGroupTelemetryDto[] = [];
  for (let grp = 0; grp < 3; grp++) {
    const worstIdx = evalRep.groupWorstNodeIdx[grp];
    let worstLabel = baseLabels[worstIdx] ?? (worstIdx % 2 === 1 ? "K_e- Cliff" : "K_e+ Cliff");
    if (worstIdx >= 5) {
      const spotUsd = Number(evalRep.scenarioNodeSpotsMicro[grp][worstIdx] ?? 0n) / 1_000_000;
      worstLabel = `${worstIdx % 2 === 1 ? "K_e-" : "K_e+"} ($${spotUsd.toFixed(2)} Cliff)`;
    }
    let maxInitMult = 10_000;
    let maxMaintMult = 10_000;
    for (const p of m.perpPositions) {
      if (p.riskGroupId === grp) {
        if (p.oiMultInitBps > maxInitMult) maxInitMult = p.oiMultInitBps;
        if (p.oiMultMaintBps > maxMaintMult) maxMaintMult = p.oiMultMaintBps;
      }
    }
    groups.push({
      riskGroupId: grp,
      spotPriceQ64: g.groupSpotPriceQ64[grp].toString(),
      worstNodeLabel: worstLabel,
      scenarioPnlNodesMicro: evalRep.scenarioPnlNodesMicro[grp].map((x) => x.toString()),
      scenarioNodeSpotsMicro: evalRep.scenarioNodeSpotsMicro[grp].map((x) => x.toString()),
      oiMultiplierInitBps: maxInitMult,
      oiMultiplierMaintBps: maxMaintMult,
      groupLossMaintMicro: evalRep.groupMaintReqs[grp].toString(),
    });
  }

  return {
    marginPubkey: marginPubkeyStr,
    owner: m.owner,
    usdcBalanceMicro: m.usdcBalanceMicro.toString(),
    solLamports: m.solLamports.toString(),
    jitosolLamports: m.jitosolLamports.toString(),
    lockedOrderUsdcMicro: m.lockedOrderUsdcMicro.toString(),
    decodedMargin: m,
    rawMargin,
    span: {
      marginPubkey: marginPubkeyStr,
      owner: m.owner,
      slot,
      weightedCollateralInitMicro: evalRep.weightedCollInitMicro.toString(),
      weightedCollateralMaintMicro: evalRep.weightedCollMaintMicro.toString(),
      jitosolApyBps,
      jitosolApySource,
      unrealizedPnlMicro: evalRep.unrealizedPnlMicro.toString(),
      totalInitReqMicro: evalRep.totalInitReqMicro.toString(),
      totalMaintReqMicro: evalRep.totalMaintReqMicro.toString(),
      healthInitQ64: healthInitQ64.toString(),
      healthMaintQ64: healthMaintQ64.toString(),
      groups,
    },
  };
}

export function buildDcrExplorer(arena: SvmArena, genesis: GenesisContext, meta: GenesisMarketMeta) {
  const rawGlobal = arena.readAccount(genesis.globalConfigBytes);
  const rawMarket = arena.readAccount(meta.marketBytes);
  if (!rawGlobal || !rawMarket) return null;
  const g = decodeGlobalConfig(rawGlobal);
  const m = decodeMarketState(rawMarket);
  const specHex = Buffer.from(meta.resolutionSpecHash).toString("hex");
  const spec = meta.resolutionSpec ?? null;
  const sources = spec?.sources && spec.sources.length > 0
    ? spec.sources
    : spec?.sourceUrl
      ? [spec.sourceUrl]
      : [];
  const verdictProtocol = spec
    ? {
        version: spec.version,
        resolverPanel:
          spec.resolverPanel ??
          (m.resolutionKind === RESOLUTION_NON_PARAMETRIC_DCR
            ? "verdict-tdx-nras-v1"
            : "pyth-lazer-v1"),
        sources,
        cutoffUtcIso:
          spec.cutoffUtcIso ??
          (spec.cutoffTsS > 0 ? new Date(spec.cutoffTsS * 1000).toISOString() : null),
        yesCriteria: spec.yesCriteria ?? spec.thresholdBpsOrValue ?? null,
        noCriteria: spec.noCriteria ?? null,
        tooEarlyRule:
          spec.tooEarlyRule ??
          "First-class TOO_EARLY: if the event window has not concluded per source snapshots, defer to next round without resolving NO.",
        ambiguousRule:
          spec.ambiguousRule ??
          "First-class AMBIGUOUS: if fewer than 2 independent authoritative sources agree or rules conflict, escalate to MERIDIAN Human Council (0x23).",
        rulesHashHex: spec.rulesHashHex ?? null,
        promptTemplateHashHex: spec.promptTemplateHashHex ?? null,
        clusterType:
          spec.clusterType ??
          (m.isSimplexMarket
            ? m.resolutionKind === RESOLUTION_NON_PARAMETRIC_DCR
              ? "categorical_simplex"
              : "range_simplex"
            : "binary"),
        candidateIndex: spec.candidateIndex ?? (m.isSimplexMarket ? m.simplexOutcomeIdx : null),
        candidateCount: spec.candidateCount ?? (m.isSimplexMarket ? m.simplexNOutcomes : null),
        candidateLabel: spec.candidateLabel ?? meta.outcomeLabel ?? null,
        allCandidates: spec.allCandidates ?? null,
      }
    : null;

  return {
    marketId: m.marketId,
    symbol: meta.symbol,
    title: meta.title,
    marketPubkey: meta.marketPubkey.toBase58(),
    resolutionKind: m.resolutionKind,
    dcrState: m.dcrState,
    marketStatus: m.marketStatus,
    teeQuorumThreshold: g.teeQuorumThreshold,
    teeAttestationMask: m.teeAttestationMask,
    teeAttestationCount: m.teeAttestationMask.toString(2).replace(/0/g, "").length,
    teeEnclaveSigners: g.teeEnclaveSigners,
    resolutionSpec: spec,
    resolutionSpecCanonicalJson: meta.resolutionSpecCanonicalJson ?? null,
    verdictProtocol,
    simplexCluster: m.isSimplexMarket
      ? {
          groupId: m.simplexGroupId,
          nOutcomes: m.simplexNOutcomes,
          outcomeIdx: m.simplexOutcomeIdx,
          anchorMarketId: m.simplexAnchorMktId,
          winnerIdx: m.simplexWinnerIdx,
          resolvedNoMask: m.simplexResolvedNoMask,
          emergencyVoid: m.simplexEmergencyVoid,
        }
      : null,
    expectedSpecHashHex: specHex,
    onChainSpecHashHex: m.resolutionSpecHashHex,
    hashVerified: specHex === m.resolutionSpecHashHex,
    dcrProposer: m.dcrProposer,
    dcrChallenger: m.dcrChallenger,
    dcrEvidenceHashHex: m.dcrEvidenceHashHex,
    proposerBondMicroUsdc: m.proposerBondMicroUsdc.toString(),
    challengerBondMicroUsdc: m.challengerBondMicroUsdc.toString(),
    fastTrackUnlockTsS: Number(m.fastTrackUnlockTsS),
    proposedOutcomeBps: m.proposedOutcomeBps,
    resolvedOutcomeBps: m.resolvedOutcomeBps,
    vwapPrice300sBps: m.vwapPrice300sBps,
    openInterestLots: m.openInterestLots.toString(),
    oiWindowStartLots: m.oiWindowStartLots.toString(),
  };
}

export function buildVaultsSummary(
  arena: SvmArena,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
) {
  const [mlpPk] = deriveLiquidityVaultPda(0, 0, programId);
  const [tailPk] = deriveLiquidityVaultPda(1, 0, programId);
  const vaults = [
    { name: "BackstopMLP", pubkey: mlpPk },
    { name: "JuniorTailVault", pubkey: tailPk },
  ];
  const out = [];
  for (const item of vaults) {
    const raw = arena.readAccount(item.pubkey.toBytes());
    if (!raw) continue;
    const v = decodeLiquidityVault(raw);
    out.push({
      name: item.name,
      pubkey: item.pubkey.toBase58(),
      vaultKind: v.vaultKind,
      usdcTokenVault: v.usdcTokenVault,
      totalEquityMicroUsdc: v.totalEquityMicroUsdc.toString(),
      lockedExposureMicroUsdc: v.lockedExposureMicroUsdc.toString(),
      totalLpShares: v.totalLpShares.toString(),
      maxSingleMarketCapBps: v.maxSingleMarketCapBps,
      maxGroupCapBps: v.maxGroupCapBps,
      maxUtilizationBps: v.maxUtilizationBps,
      cooldownSeconds: v.cooldownSeconds,
      marketExposureMicroUsdc: v.marketExposureMicroUsdc.map((x) => x.toString()),
      groupExposureMicroUsdc: v.groupExposureMicroUsdc.map((x) => x.toString()),
    });
  }
  return out;
}

export function listAllMarginPubkeys(arena: SvmArena): Uint8Array[] {
  return arena.listAccountsByDisc(DISC_MARGIN_ACCOUNT);
}
