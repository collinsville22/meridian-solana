import type {
  GlobalConfigAccount,
  MarginAccountData,
  OutcomePositionSlotData,
  PerpPositionSlotData,
} from "@meridian/sdk/codecs";
import { ONE_Q64, q64ToBpsFloor } from "@meridian/sdk/q64";
import type {
  ExtendedMarginResponse,
  ExtendedMarketDto,
  GatewayPrintJitoYieldDto,
} from "../../engine/apiTypes";

const INSTRUMENT_BINARY_OUTCOME = 1;
const LEVERAGE_MODE_SPOT_1X = 0;
const LEVERAGE_MODE_TRANCHED_COLLAR = 1;
const EMPTY_BYTES_32 = new Uint8Array(32);

export type ComposerMode =
  | "market"
  | "limit"
  | "pegged"
  | "spot_1x"
  | "collar"
  | "range"
  | "pair";

export interface SingleOrderSubmitPayload {
  mode: "market" | "limit" | "pegged" | "spot_1x" | "collar";
  side: "BUY" | "SELL";
  isNo: boolean;
  lots: bigint;
  /** Canonical bps (1..9999) for binary outcomes or USD price for perps (used as limit cap for pegged) */
  priceValue: number;
  /** Signed oracle offset in ticks/bps for Pegged 0x30 */
  pegOffsetBps: number;
  /** Collar floor price in bps (only for mode === "collar") */
  floorBps: number;
  tif: number;
  /** Optional Retail Price Improvement flag for Post-Only Limit orders (`0x30`) */
  isRpi?: boolean;
}

export interface RangeSubmitPayload {
  lowerMarketId: number;
  upperMarketId: number;
  lots: bigint;
  lowerLimitYesBps: number;
  upperLimitNoBps: number;
}

export interface AtomicPairSubmitPayload {
  marketAId: number;
  marketBId: number;
  sideA: "BUY" | "SELL";
  isNoA: boolean;
  limitPriceAValue: number;
  sideB: "BUY" | "SELL";
  isNoB: boolean;
  limitPriceBValue: number;
  ratioA: number;
  ratioB: number;
  bundles: bigint;
  execMode: AtomicPairExecMode;
}

export type OrderDraftPayload =
  | SingleOrderSubmitPayload
  | AtomicPairSubmitPayload
  | RangeSubmitPayload;

export interface SyntheticLeg {
  market: ExtendedMarketDto;
  side: "BUY" | "SELL";
  isNo: boolean;
  lots: bigint;
  isCollar?: boolean;
  collarFloorBps?: number;
}

export const PAIR_MODE_EXACT_FOK = 0 as const;
export const PAIR_MODE_PROPORTIONAL_FLOW = 1 as const;
export type AtomicPairExecMode = typeof PAIR_MODE_PROPORTIONAL_FLOW | typeof PAIR_MODE_EXACT_FOK;

export interface AtomicPairDraftState {
  partnerMarketId: number;
  sideB: "BUY" | "SELL";
  isNoB: boolean;
  ratioA: number;
  ratioB: number;
  execMode: AtomicPairExecMode;
}

export interface AtomicPairGuardResult {
  allowed: boolean;
  reason: string | null;
  maxMakersPerTx: 6;
  maxExtraMarkets: 4;
}

export function isPreGradIsolatedMicroSlab(market: ExtendedMarketDto | null | undefined): boolean {
  return Boolean(market?.microSlab?.isolated && !market?.microSlab?.graduated);
}

export function validateAtomicPairGuard(params: {
  marketA: ExtendedMarketDto | null;
  marketB: ExtendedMarketDto | null;
  makerCount?: number;
  extraMarketCount?: number;
}): AtomicPairGuardResult {
  const { marketA, marketB, makerCount = 0, extraMarketCount = 0 } = params;
  if (!marketA || !marketB) {
    return { allowed: false, reason: "Select a partner market to pair atomically.", maxMakersPerTx: 6, maxExtraMarkets: 4 };
  }
  if (marketA.marketId === marketB.marketId) {
    return { allowed: false, reason: "Partner market must differ from primary market.", maxMakersPerTx: 6, maxExtraMarkets: 4 };
  }
  if (isPreGradIsolatedMicroSlab(marketA) || isPreGradIsolatedMicroSlab(marketB)) {
    return { allowed: false, reason: "Isolated pre-graduation markets cannot pair until graduated.", maxMakersPerTx: 6, maxExtraMarkets: 4 };
  }
  if (makerCount > 6) {
    return { allowed: false, reason: "Too many counterparty makers (limit 6).", maxMakersPerTx: 6, maxExtraMarkets: 4 };
  }
  if (extraMarketCount > 4) {
    return { allowed: false, reason: "Too many active cross-margin markets for atomic pair (limit 4 extra).", maxMakersPerTx: 6, maxExtraMarkets: 4 };
  }
  return { allowed: true, reason: null, maxMakersPerTx: 6, maxExtraMarkets: 4 };
}

export function pickSuggestedPartners(
  primary: ExtendedMarketDto | null,
  allMarkets: readonly ExtendedMarketDto[]
): ExtendedMarketDto[] {
  if (!primary) return [];
  const primaryIsBin = primary.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  return allMarkets
    .filter((m) => m.marketId !== primary.marketId && !isPreGradIsolatedMicroSlab(m))
    .sort((a, b) => {
      const score = (m: ExtendedMarketDto): number => {
        let s = 0;
        const mIsBin = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
        if (m.riskGroupId === primary.riskGroupId) s += 20;
        if (m.riskGroupId === primary.riskGroupId && mIsBin !== primaryIsBin) s += 30;
        if (primary.simplex && m.simplex && primary.simplex.groupId === m.simplex.groupId) s += 25;
        return s;
      };
      return score(b) - score(a);
    });
}

export function getCollarFloorBounds(entryPriceBps: number): {
  p0: number;
  minFloorBps: number;
  maxFloorBps: number;
} {
  const p0 = Math.max(800, Math.min(9_500, Math.round(entryPriceBps)));
  const minFloorBps = Math.max(100, Math.round(p0 * 0.5));
  const maxFloorBps = Math.max(minFloorBps, Math.min(p0 - 250, Math.round(p0 * 0.9)));
  return { p0, minFloorBps, maxFloorBps };
}

export function clampCollarFloorBps(entryPriceBps: number, floorBps: number): number {
  const { minFloorBps, maxFloorBps } = getCollarFloorBounds(entryPriceBps);
  return Math.max(minFloorBps, Math.min(maxFloorBps, Math.round(floorBps)));
}

export interface BinaryPayoutQuote {
  avgPriceBps: number;
  shares: bigint;
  spendMicro: bigint;
  feeMicro: bigint;
  toWinMicro: bigint;
  profitMicro: bigint;
  returnPct: number;
}

/**
 * Derive Polymarket-grade binary payout strictly from live share price (no hardcoded values):
 * `shares = floor((spend - fee) / avgPrice)`, `toWin = shares * $1`, `returnPct = (toWin - spend) / spend`.
 */
export function computeBinaryPayout(params: {
  spendMicro: bigint;
  priceBps: number;
  feeBps?: number;
}): BinaryPayoutQuote {
  const avgPriceBps = Math.max(100, Math.min(9_900, Math.round(params.priceBps)));
  const spendMicro = params.spendMicro > 0n ? params.spendMicro : 0n;
  const feeBps = Math.max(0, Math.min(500, Math.round(params.feeBps ?? 0)));
  const feeMicro = (spendMicro * BigInt(feeBps)) / 10_000n;
  const netSpend = spendMicro > feeMicro ? spendMicro - feeMicro : 0n;
  const priceMicro = BigInt(avgPriceBps) * 100n;
  const shares = priceMicro > 0n ? netSpend / priceMicro : 0n;
  const toWinMicro = shares * 1_000_000n;
  const profitMicro = toWinMicro > spendMicro ? toWinMicro - spendMicro : 0n;
  const returnPct =
    spendMicro > 0n ? Number(((toWinMicro - spendMicro) * 10_000n) / spendMicro) / 100 : 0;
  return {
    avgPriceBps,
    shares,
    spendMicro,
    feeMicro,
    toWinMicro,
    profitMicro,
    returnPct,
  };
}

/**
 * Derive binary payout when sized in shares/lots:
 * `grossSpend = lots * avgPrice`, `fee = grossSpend * feeBps / 10_000`, `spend = grossSpend + fee`,
 * `toWin = lots * $1`, `returnPct = (toWin - spend) / spend` (equals `(100 - p) / p` when `feeBps = 0`).
 */
export function computeBinaryPayoutFromLots(params: {
  lots: bigint;
  priceBps: number;
  feeBps?: number;
}): BinaryPayoutQuote {
  const avgPriceBps = Math.max(100, Math.min(9_900, Math.round(params.priceBps)));
  const shares = params.lots > 0n ? params.lots : 0n;
  const feeBps = Math.max(0, Math.min(500, Math.round(params.feeBps ?? 0)));
  const grossSpendMicro = shares * BigInt(avgPriceBps) * 100n;
  const feeMicro = (grossSpendMicro * BigInt(feeBps)) / 10_000n;
  const spendMicro = grossSpendMicro + feeMicro;
  const toWinMicro = shares * 1_000_000n;
  const profitMicro = toWinMicro > spendMicro ? toWinMicro - spendMicro : 0n;
  const returnPct =
    spendMicro > 0n ? Number(((toWinMicro - spendMicro) * 10_000n) / spendMicro) / 100 : 0;
  return {
    avgPriceBps,
    shares,
    spendMicro,
    feeMicro,
    toWinMicro,
    profitMicro,
    returnPct,
  };
}

export interface JitoCollateralStripInfo {
  source: "onchain-accrual" | "fixture-no-accrual" | "warming";
  text: string;
  apyText: string | null;
  rateDisplay: string;
}

/**
 * Honest JitoSOL collateral readout switched strictly on `jitosolApySource`:
 * - `"fixture-no-accrual"` -> `1 JitoSOL = 1.1850 SOL · On-chain rate`
 * - `"warming"` -> `Syncing · N obs` (or `Syncing` when `N === 0`)
 * - `"onchain-accrual"` -> live observed APY with `APY` chip
 */
export function formatJitoSolCollateralStrip(
  printJitoYield: GatewayPrintJitoYieldDto | null | undefined,
  fallbackRateBps = 11_850,
  spanFallback?: {
    jitosolApyBps?: number | null;
    jitosolApySource?: "onchain-accrual" | "fixture-no-accrual" | "warming";
  } | null
): JitoCollateralStripInfo {
  const rateBps =
    printJitoYield && printJitoYield.jitosolExchangeRateBps > 0
      ? printJitoYield.jitosolExchangeRateBps
      : fallbackRateBps;
  const rateDisplay = (rateBps / 10_000).toFixed(4);
  const source = printJitoYield?.jitosolApySource ?? spanFallback?.jitosolApySource ?? "warming";
  const apyBps =
    printJitoYield?.jitosolApyBps !== undefined && printJitoYield?.jitosolApyBps !== null
      ? printJitoYield.jitosolApyBps
      : spanFallback?.jitosolApyBps ?? null;

  if (source === "fixture-no-accrual") {
    return {
      source,
      text: `1 JitoSOL = ${rateDisplay} SOL \u00B7 On-chain rate`,
      apyText: null,
      rateDisplay,
    };
  }

  if (source === "onchain-accrual" && apyBps !== null && Number.isFinite(apyBps)) {
    const apyPct = (apyBps / 100).toFixed(2);
    return {
      source,
      text: `JitoSOL ${apyPct}%`,
      apyText: `${apyPct}%`,
      rateDisplay,
    };
  }

  const obs = Math.max(0, Math.floor(printJitoYield?.observationCount ?? 0));
  return {
    source: "warming",
    text: obs > 0 ? `Syncing \u00B7 ${obs} obs` : "Syncing",
    apyText: null,
    rateDisplay,
  };
}

/**
 * Pure Perp IOC slippage guard preserving Perp Short IOC floor (`<= mark * 0.98`)
 * and Perp Long IOC ceiling (`>= mark * 1.02`).
 */
export function resolvePerpMarketSlippagePrice(
  side: "BUY" | "SELL",
  entryPriceValue: number,
  markDisplay: number
): number {
  if (!Number.isFinite(markDisplay) || markDisplay <= 0) {
    return Math.max(0.01, entryPriceValue);
  }
  if (side === "BUY") {
    return Math.max(entryPriceValue, markDisplay * 1.02);
  }
  return Math.max(0.01, Math.min(entryPriceValue, markDisplay * 0.98));
}

export function makeFallbackGlobalConfig(
  allMarkets: readonly ExtendedMarketDto[]
): GlobalConfigAccount {
  const spots: [bigint, bigint, bigint] = [
    185_000_000n << 64n,
    95_000_000_000n << 64n,
    3_200_000_000n << 64n,
  ];
  const spotLocked: [boolean, boolean, boolean] = [false, false, false];
  let jitoRate = (118n * ONE_Q64) / 100n;
  for (const m of allMarkets) {
    if (m.riskGroupId >= 0 && m.riskGroupId < 3) {
      const idxQ = BigInt(m.indexPriceQ64 || "0");
      const isCorePerp =
        m.instrumentKind === 0 && !m.equation && !m.fundingRate && !m.isContingentPerp;
      const isParametricBin =
        m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && BigInt(m.parametricStrikeQ64 || "0") > 0n;
      if (isCorePerp && idxQ > 0n) {
        spots[m.riskGroupId] = idxQ;
        spotLocked[m.riskGroupId] = true;
      } else if (isParametricBin && !spotLocked[m.riskGroupId] && idxQ > 1_000_000n << 64n) {
        spots[m.riskGroupId] = idxQ;
      }
    }
    if (m.printJitoYield?.jitosolExchangeRateQ64) {
      const jr = BigInt(m.printJitoYield.jitosolExchangeRateQ64);
      if (jr > ONE_Q64) jitoRate = jr;
    }
  }
  return {
    discriminator: 0n,
    adminAuthority: "",
    adminAuthorityBytes: EMPTY_BYTES_32,
    usdcMint: "",
    jitosolMint: "",
    jitoStakePool: "",
    insuranceVault: "",
    pythLazerStorage: "",
    jitosolExchangeRateQ64: jitoRate,
    groupSpotPriceQ64: spots,
    groupMaintRadiusBps: [600, 500, 600],
    groupInitRadiusBps: [1_000, 800, 1_000],
    solLazerFeedId: 6,
    lastOracleSyncTsS: BigInt(Math.floor(Date.now() / 1000)),
    teeEnclaveSigners: ["", "", "", "", ""],
    teeEnclaveSignerBytes: [
      EMPTY_BYTES_32,
      EMPTY_BYTES_32,
      EMPTY_BYTES_32,
      EMPTY_BYTES_32,
      EMPTY_BYTES_32,
    ],
    dcrCouncilMerkleRoot: EMPTY_BYTES_32,
    totalMarketsCreated: BigInt(allMarkets.length),
    solMaintWeightBps: 8_500,
    solInitWeightBps: 8_000,
    jitosolMaintWeightBps: 8_500,
    jitosolInitWeightBps: 8_000,
    globalPauseFlags: 0,
    isDollarFloatScale: false,
    bamAceTierFlags: 0,
    teeQuorumThreshold: 3,
    bump: 0,
    groupImpliedVolBps: [8_000, 6_000, 7_500],
  };
}

export function makeEmptyMarginData(
  source: MarginAccountData | null | undefined,
  dto: ExtendedMarginResponse | null
): MarginAccountData {
  if (source) {
    return {
      ...source,
      activePerpMask: 0,
      activeOutcomeMask: 0,
      lockedOrderUsdcMicro: 0n,
      perpPositions: [],
      outcomePositions: [],
    };
  }
  return {
    discriminator: 0n,
    owner: dto?.owner ?? "",
    ownerBytes: EMPTY_BYTES_32,
    delegate: "",
    delegateBytes: EMPTY_BYTES_32,
    usdcBalanceMicro: dto ? BigInt(dto.usdcBalanceMicro) : 0n,
    solLamports: dto ? BigInt(dto.solLamports) : 0n,
    jitosolLamports: dto ? BigInt(dto.jitosolLamports) : 0n,
    lockedOrderUsdcMicro: 0n,
    lastHealthSlot: BigInt(dto?.slot ?? 0),
    hasActiveCollateralExt: false,
    collateralExtCachedValueMicro: 0n,
    subaccountId: 0,
    activePerpMask: 0,
    activeOutcomeMask: 0,
    accountFlags: 0,
    perpSlotAnomalyProfitMask: 0,
    bump: 0,
    openOrderCount: 0,
    padHeader: 0n,
    perpPositions: [],
    outcomePositions: [],
  };
}

export function makeMarginFromDto(
  source: MarginAccountData | null | undefined,
  dto: ExtendedMarginResponse | null,
  allMarkets: readonly ExtendedMarketDto[]
): MarginAccountData {
  if (source) {
    return {
      ...source,
      perpPositions: source.perpPositions.map((p) => ({ ...p })),
      outcomePositions: source.outcomePositions.map((o) => ({ ...o })),
    };
  }
  const base = makeEmptyMarginData(null, dto);
  if (!dto) return base;
  base.lockedOrderUsdcMicro = BigInt(dto.lockedOrderUsdcMicro || "0");
  base.openOrderCount = dto.openOrderCount || 0;
  base.perpPositions = dto.perpPositions.map((p) => ({
    slotIdx: p.slotIndex,
    baseLots: BigInt(p.baseLots),
    quoteEntryMicroUsdc: BigInt(p.quoteEntryMicroUsdc),
    lastCumFundingQ64: 0n,
    entryMarkQ64: BigInt(p.entryMarkQ64),
    lockedBidLots: BigInt(p.lockedBidLots),
    lockedAskLots: BigInt(p.lockedAskLots),
    realizedPnlMicro: BigInt(p.realizedPnlMicro),
    cachedMarkPriceQ64: BigInt(p.cachedMarkPriceQ64),
    marketId: p.marketId,
    riskGroupId: p.riskGroupId,
    isActive: BigInt(p.baseLots) !== 0n || BigInt(p.lockedBidLots) > 0n || BigInt(p.lockedAskLots) > 0n,
    isContingentSlot: Boolean(p.isContingentSlot),
    isAnomalyProfitSlot: Boolean(p.isAnomalyProfitSlot),
    oiMultInitBps: p.oiMultInitBps || 10_000,
    oiMultMaintBps: p.oiMultMaintBps || 10_000,
  }));
  base.outcomePositions = dto.outcomePositions.map((o) => {
    const mkt = allMarkets.find((m) => m.marketId === o.marketId);
    return {
      slotIdx: o.slotIndex,
      yesLots: BigInt(o.yesLots),
      noLots: BigInt(o.noLots),
      parametricStrikeQ64: mkt ? BigInt(mkt.parametricStrikeQ64) : 0n,
      lastCumTailFundingQ64: 0n,
      trancheTraderCollateralMicro: BigInt(o.trancheTraderCollateralMicro),
      trancheTailDebtMicro: BigInt(o.trancheTailDebtMicro),
      expiryTsS: BigInt(o.expiryTsS || mkt?.expiryTsS || 0),
      lockedOrderLots: BigInt(o.lockedOrderLots),
      marketId: o.marketId,
      collarFloorBps: o.collarFloorBps,
      collarLiqBufferBps: o.collarLiqBufferBps,
      cachedMarkProbBps: o.cachedMarkProbBps,
      cachedScoreZBps: 0,
      cachedPhiZBps: o.cachedMarkProbBps,
      riskGroupId: o.riskGroupId,
      leverageMode: o.leverageMode,
      comparisonOp: mkt?.comparisonOp ?? 0,
      isActive: BigInt(o.yesLots) > 0n || BigInt(o.noLots) > 0n,
    };
  });
  return base;
}

export function applySyntheticLeg(margin: MarginAccountData, leg: SyntheticLeg): MarginAccountData {
  const next: MarginAccountData = {
    ...margin,
    perpPositions: margin.perpPositions.map((p) => ({ ...p })),
    outcomePositions: margin.outcomePositions.map((o) => ({ ...o })),
  };
  if (leg.lots <= 0n) return next;

  const isBin = leg.market.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const markQ64 = BigInt(leg.market.markPriceQ64 || "0");

  if (!isBin) {
    const signedLots = leg.side === "BUY" ? leg.lots : -leg.lots;
    const markMicro = markQ64 > 0n ? markQ64 >> 64n : 1_000_000n;
    const existing = next.perpPositions.find((p) => p.isActive && p.marketId === leg.market.marketId);
    if (existing) {
      existing.baseLots += signedLots;
      existing.quoteEntryMicroUsdc -= signedLots * markMicro;
    } else {
      const slot: PerpPositionSlotData = {
        slotIdx: next.perpPositions.length,
        baseLots: signedLots,
        quoteEntryMicroUsdc: -signedLots * markMicro,
        lastCumFundingQ64: 0n,
        entryMarkQ64: markQ64,
        lockedBidLots: 0n,
        lockedAskLots: 0n,
        realizedPnlMicro: 0n,
        cachedMarkPriceQ64: markQ64,
        marketId: leg.market.marketId,
        riskGroupId: leg.market.riskGroupId,
        isActive: true,
        isContingentSlot: Boolean(leg.market.isContingentPerp),
        isAnomalyProfitSlot: false,
        oiMultInitBps: 10_000,
        oiMultMaintBps: 10_000,
      };
      next.perpPositions.push(slot);
    }
    return next;
  }

  // Binary outcome leg (handles BUY YES, BUY NO, SELL YES, SELL NO, and Tranched Collar)
  const markProbBps = Math.max(100, Math.min(9_900, q64ToBpsFloor(markQ64) || 5_000));
  const yesPriceMicro = BigInt(markProbBps) * 100n;
  const noPriceMicro = BigInt(10_000 - markProbBps) * 100n;

  const existing = next.outcomePositions.find(
    (o) =>
      o.isActive &&
      o.marketId === leg.market.marketId &&
      (leg.isCollar ? o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR : o.leverageMode === LEVERAGE_MODE_SPOT_1X)
  );

  if (leg.isCollar) {
    const floorBps = clampCollarFloorBps(
      markProbBps,
      leg.collarFloorBps ?? Math.round(markProbBps * 0.8)
    );
    const traderColl = leg.lots * BigInt(Math.max(100, markProbBps - floorBps)) * 100n;
    const tailDebt = leg.lots * BigInt(floorBps) * 100n;
    next.usdcBalanceMicro -= traderColl;
    if (existing) {
      existing.yesLots += leg.lots;
      existing.trancheTraderCollateralMicro += traderColl;
      existing.trancheTailDebtMicro += tailDebt;
    } else {
      next.outcomePositions.push({
        slotIdx: next.outcomePositions.length,
        yesLots: leg.lots,
        noLots: 0n,
        parametricStrikeQ64: BigInt(leg.market.parametricStrikeQ64 || "0"),
        lastCumTailFundingQ64: 0n,
        trancheTraderCollateralMicro: traderColl,
        trancheTailDebtMicro: tailDebt,
        expiryTsS: BigInt(leg.market.expiryTsS || Math.floor(Date.now() / 1000) + 86_400),
        lockedOrderLots: 0n,
        marketId: leg.market.marketId,
        collarFloorBps: floorBps,
        collarLiqBufferBps: 200,
        cachedMarkProbBps: markProbBps,
        cachedScoreZBps: 0,
        cachedPhiZBps: markProbBps,
        riskGroupId: leg.market.riskGroupId,
        leverageMode: LEVERAGE_MODE_TRANCHED_COLLAR,
        comparisonOp: leg.market.comparisonOp ?? 0,
        isActive: true,
      });
    }
    return next;
  }

  let addYes = 0n;
  let addNo = 0n;
  if (leg.side === "BUY" && !leg.isNo) {
    addYes = leg.lots;
    next.usdcBalanceMicro -= leg.lots * yesPriceMicro;
  } else if (leg.side === "BUY" && leg.isNo) {
    addNo = leg.lots;
    next.usdcBalanceMicro -= leg.lots * noPriceMicro;
  } else if (leg.side === "SELL" && !leg.isNo) {
    const closable = existing && existing.yesLots > 0n ? (existing.yesLots < leg.lots ? existing.yesLots : leg.lots) : 0n;
    if (existing && closable > 0n) {
      existing.yesLots -= closable;
      next.usdcBalanceMicro += closable * yesPriceMicro;
    }
    const rem = leg.lots - closable;
    if (rem > 0n) {
      addNo = rem;
      next.usdcBalanceMicro -= rem * noPriceMicro;
    }
  } else {
    const closable = existing && existing.noLots > 0n ? (existing.noLots < leg.lots ? existing.noLots : leg.lots) : 0n;
    if (existing && closable > 0n) {
      existing.noLots -= closable;
      next.usdcBalanceMicro += closable * noPriceMicro;
    }
    const rem = leg.lots - closable;
    if (rem > 0n) {
      addYes = rem;
      next.usdcBalanceMicro -= rem * yesPriceMicro;
    }
  }

  if (existing) {
    existing.yesLots += addYes;
    existing.noLots += addNo;
    existing.isActive = existing.yesLots > 0n || existing.noLots > 0n;
  } else if (addYes > 0n || addNo > 0n) {
    const slot: OutcomePositionSlotData = {
      slotIdx: next.outcomePositions.length,
      yesLots: addYes,
      noLots: addNo,
      parametricStrikeQ64: BigInt(leg.market.parametricStrikeQ64 || "0"),
      lastCumTailFundingQ64: 0n,
      trancheTraderCollateralMicro: 0n,
      trancheTailDebtMicro: 0n,
      expiryTsS: BigInt(leg.market.expiryTsS || Math.floor(Date.now() / 1000) + 86_400),
      lockedOrderLots: 0n,
      marketId: leg.market.marketId,
      collarFloorBps: 0,
      collarLiqBufferBps: 200,
      cachedMarkProbBps: markProbBps,
      cachedScoreZBps: 0,
      cachedPhiZBps: markProbBps,
      riskGroupId: leg.market.riskGroupId,
      leverageMode: LEVERAGE_MODE_SPOT_1X,
      comparisonOp: leg.market.comparisonOp ?? 0,
      isActive: true,
    };
    next.outcomePositions.push(slot);
  }
  return next;
}
