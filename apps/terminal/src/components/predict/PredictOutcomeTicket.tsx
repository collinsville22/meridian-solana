import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import "./predictV45.css";
import { ChevronDown } from "lucide-react";
import type { SimulateTxResponse } from "@meridian/sdk/api-types";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type {
  ExtendedMarginResponse,
  ExtendedMarketDto,
  VaultSummaryDto,
} from "../../engine/apiTypes";
import { computeRangeStripQuote } from "../../engine/sdkSpan";
import { telemetryStore } from "../../engine/telemetryStore";
import type { RangeStripMode, RangeStripSubmitPayload } from "../../engine/txBuilders";
import { useDepthRail } from "../../hooks/useDepthRail";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import {
  EM_DASH,
  formatHealthMultiple,
  formatLots,
  formatPredictQuote,
  formatUsd,
  parseDecimalToBigInt,
  q64MicroToUsd,
} from "../../utils/numFormat";
import { RollingNum } from "../ui/RollingNum";
import {
  SpanStressCurveSvg,
  buildCrossMarginPreviewNodes,
} from "../spaces/SpanStressCurveSvg";
import {
  CollarDecompositionBar,
  evaluateLiveCollarMetrics,
} from "../composer/CollarDecompositionBar";
import { AtomicPairLegB } from "../composer/AtomicPairLegB";
import {
  PAIR_MODE_PROPORTIONAL_FLOW,
  clampCollarFloorBps,
  computeBinaryPayout,
  formatJitoSolCollateralStrip,
  getCollarFloorBounds,
  pickSuggestedPartners,
  validateAtomicPairGuard,
  type AtomicPairDraftState,
  type AtomicPairSubmitPayload,
  type OrderDraftPayload,
  type SingleOrderSubmitPayload,
} from "../composer/composerHelpers";

const INSTRUMENT_BINARY_OUTCOME = 1;
const TIF_IMMEDIATE_OR_CANCEL = 1;
const QUICK_AMOUNTS = [10, 50, 100] as const;

export interface PredictOutcomeTicketProps {
  market: ExtendedMarketDto;
  allMarkets: readonly ExtendedMarketDto[];
  margin: ExtendedMarginResponse | null;
  juniorTailVault: VaultSummaryDto | null;
  simPreview?: SimulateTxResponse | null;
  crossMarginTogetherMicro?: bigint | null;
  crossMarginSeparateMicro?: bigint | null;
  crossMarginSavedMicro?: bigint | null;
  walletConnected: boolean;
  submitting: boolean;
  xrayMode?: boolean;
  /** Controlled or initial side (`BUY` | `SELL`). */
  side?: "BUY" | "SELL";
  onChangeSide?: (side: "BUY" | "SELL") => void;
  /** Controlled or initial outcome (`false` = Yes, `true` = No). */
  isNo?: boolean;
  onChangeIsNo?: (isNo: boolean) => void;
  /** Optional external signal to switch on the Hedge with Perp (`0x46`) toggle. */
  armHedgeSeq?: number;
  /** Optional cluster outcome label + Constellation dot class (e.g. `cluster-dot-o1`). */
  clusterOutcomeLabel?: string;
  clusterDotClass?: string;
  /** Optional sibling cluster markets (enables the 3rd `Range` strip tab when `length >= 2`). */
  clusterMarkets?: readonly ExtendedMarketDto[];
  /** True when a newly created permissionless Pyth market has not yet received its first Lazer sync (`lastLazerTsUs === 0`). */
  pythSyncPending?: boolean;
  /** Submit standard `0x40` or boosted `0x32` Collar order. */
  onSubmitOrder: (payload: SingleOrderSubmitPayload) => Promise<void>;
  /** Submit atomic 2-leg hedge (`0x46`). */
  onSubmitAtomicPair: (payload: AtomicPairSubmitPayload) => Promise<void>;
  /** Submit multi-strike Range strip (`2x 0x40`). */
  onSubmitRange?: (payload: RangeStripSubmitPayload) => Promise<void>;
  /** Debounced live SVM simulation request for real margin health preview. */
  onRequestSimulate?: (draft: OrderDraftPayload | RangeStripSubmitPayload, targetMarketId?: number) => void;
  /** Optional callback to open wallet / deposit drawer when disconnected. */
  onOpenDeposit?: () => void;
}

function extractShortClusterLabel(item: ExtendedMarketDto, idx: number): string {
  const rawTitle = (item.title || "").trim();
  const colonIdx = rawTitle.indexOf(":");
  if (colonIdx > 0 && colonIdx < rawTitle.length - 2) {
    return rawTitle.slice(colonIdx + 1).trim();
  }
  const dashIdx = rawTitle.indexOf(" \u2014 ");
  if (dashIdx > 0 && dashIdx < rawTitle.length - 3) {
    return rawTitle.slice(dashIdx + 3).trim();
  }
  return item.symbol || `Outcome ${idx + 1}`;
}

function safeBigIntLocal(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function liveMarketMidBps(market: ExtendedMarketDto): number {
  const snap = telemetryStore.getMarketSnapshot(market.marketId);
  if (snap && Number.isFinite(snap.markDisplay) && snap.markDisplay > 0) {
    const p = snap.markDisplay <= 1.05 ? snap.markDisplay * 10_000 : snap.markDisplay * 100;
    return Math.max(100, Math.min(9_900, Math.round(p)));
  }
  const p = q64ToDisplayNumber(safeBigIntLocal(market.markPriceQ64), 10_000n) * 10_000;
  return Number.isFinite(p) && p > 0 ? Math.max(100, Math.min(9_900, Math.round(p))) : 5_000;
}

function bestBookQuotesFromStore(marketId: number): {
  yesAskBps: number | null;
  yesBidBps: number | null;
  noAskBps: number | null;
  noBidBps: number | null;
} {
  const snap = telemetryStore.getMarketSnapshot(marketId);
  if (!snap) {
    return { yesAskBps: null, yesBidBps: null, noAskBps: null, noBidBps: null };
  }
  const topAsk = snap.asks[0];
  const topBid = snap.bids[0];
  const yesAskBps =
    topAsk && topAsk.priceTick > 0 && topAsk.priceTick < 10_000 ? topAsk.priceTick : null;
  const yesBidBps =
    topBid && topBid.priceTick > 0 && topBid.priceTick < 10_000 ? topBid.priceTick : null;
  const noAskBps =
    yesBidBps !== null ? Math.max(100, Math.min(9_900, 10_000 - yesBidBps)) : null;
  const noBidBps =
    yesAskBps !== null ? Math.max(100, Math.min(9_900, 10_000 - yesAskBps)) : null;
  return { yesAskBps, yesBidBps, noAskBps, noBidBps };
}

function formatCtaUsd(micro: bigint): string {
  if (micro <= 0n) return "$0";
  const decimals = micro % 1_000_000n === 0n ? 0 : 2;
  return formatUsd(micro, false, decimals);
}

/**
 * Calm `$`-first Polymarket-beating Predict Outcome Ticket (`360px` sticky rail + Mobile Radix bottom-sheet).
 * Default state shows Buy/Sell, Yes/No cents, `$` input, `+$10/+$50/+$100/Max`, rolling `To Win`,
 * and two calm OFF-by-default MERIDIAN superpower switches (`Zero-Liq Boost 0x32`, `Hedge with Perp 0x46`).
 */
export const PredictOutcomeTicket: React.FC<PredictOutcomeTicketProps> = ({
  market,
  allMarkets,
  margin,
  juniorTailVault,
  simPreview = null,
  crossMarginTogetherMicro = null,
  crossMarginSeparateMicro = null,
  crossMarginSavedMicro = null,
  walletConnected,
  submitting,
  xrayMode = false,
  side: controlledSide,
  onChangeSide,
  isNo: controlledIsNo,
  onChangeIsNo,
  armHedgeSeq = 0,
  clusterOutcomeLabel,
  clusterDotClass,
  clusterMarkets,
  pythSyncPending = false,
  onSubmitOrder,
  onSubmitAtomicPair,
  onSubmitRange,
  onRequestSimulate,
  onOpenDeposit,
}) => {
  const depthRail = useDepthRail();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;
  const isDesk = depthRail.hasProvider && depthRail.isDesk;
  const [confirmSheetOpen, setConfirmSheetOpen] = useState<boolean>(false);

  const amountInputId = useId();
  const detailsId = useId();
  const boostSwitchId = useId();
  const hedgeSwitchId = useId();
  const rangeLowSelectId = useId();
  const rangeHighSelectId = useId();
  const [internalSide, setInternalSide] = useState<"BUY" | "SELL">("BUY");
  const [internalIsNo, setInternalIsNo] = useState<boolean>(false);
  const [rangeTabActive, setRangeTabActive] = useState<boolean>(false);
  const side = controlledSide ?? internalSide;
  const isNo = controlledIsNo ?? internalIsNo;

  const hasRangeCluster = Boolean(clusterMarkets && clusterMarkets.length >= 2);
  const isRangeMode = hasRangeCluster && rangeTabActive;

  const [rangeLowId, setRangeLowId] = useState<number>(
    () => clusterMarkets?.[0]?.marketId ?? market.marketId
  );
  const [rangeHighId, setRangeHighId] = useState<number>(
    () => clusterMarkets?.[clusterMarkets.length - 1]?.marketId ?? market.marketId
  );

  useEffect(() => {
    if (!clusterMarkets || clusterMarkets.length < 2) {
      setRangeTabActive(false);
      return;
    }
    const ids = new Set(clusterMarkets.map((m) => m.marketId));
    if (!ids.has(rangeLowId) || !ids.has(rangeHighId) || rangeLowId === rangeHighId) {
      setRangeLowId(clusterMarkets[0]!.marketId);
      setRangeHighId(clusterMarkets[clusterMarkets.length - 1]!.marketId);
    }
  }, [clusterMarkets, rangeLowId, rangeHighId]);

  const setSide = (next: "BUY" | "SELL") => {
    if (onChangeSide) onChangeSide(next);
    else setInternalSide(next);
  };
  const setIsNo = (next: boolean) => {
    if (onChangeIsNo) onChangeIsNo(next);
    else setInternalIsNo(next);
  };

  const [amountStr, setAmountStr] = useState<string>("100");
  const [boostOn, setBoostOn] = useState<boolean>(false);
  // If mounted fresh with armHedgeSeq > 0 (e.g. mobile sheet opened via Cross-Margin "Arm Hedge"), open armed!
  const [hedgeOn, setHedgeOn] = useState<boolean>(armHedgeSeq > 0);
  const [detailsOpen, setDetailsOpen] = useState<boolean>(false);

  const midBps = liveMarketMidBps(market);
  const { yesAskBps, yesBidBps, noAskBps, noBidBps } = bestBookQuotesFromStore(market.marketId);
  const displayYesBps = side === "BUY" ? yesAskBps : yesBidBps;
  const displayNoBps = side === "BUY" ? noAskBps : noBidBps;
  const quote = useMemo(
    () => formatPredictQuote(midBps, displayYesBps, displayNoBps),
    [midBps, displayYesBps, displayNoBps]
  );

  const execYesBuyBps = yesAskBps ?? midBps;
  const execYesBps = side === "BUY" ? execYesBuyBps : (yesBidBps ?? midBps);
  const execNoBps =
    side === "BUY"
      ? (noAskBps ?? Math.max(100, 10_000 - midBps))
      : (noBidBps ?? Math.max(100, 10_000 - midBps));
  const activePriceBps = isNo ? execNoBps : execYesBps;

  const isCommunityMicroSlab = Boolean(market.microSlab);
  const collarEligible = !isCommunityMicroSlab && execYesBuyBps >= 800 && execYesBuyBps <= 9_500;
  const collarBounds = useMemo(() => getCollarFloorBounds(execYesBuyBps), [execYesBuyBps]);

  const [collarFloorBps, setCollarFloorBps] = useState<number>(() =>
    clampCollarFloorBps(execYesBuyBps, Math.round(execYesBuyBps * 0.72))
  );

  useEffect(() => {
    setCollarFloorBps((prev) => clampCollarFloorBps(execYesBuyBps, prev));
    if (!collarEligible) {
      setBoostOn(false);
    }
  }, [market.marketId, execYesBuyBps, collarEligible]);

  const suggestedPartners = useMemo(
    () => pickSuggestedPartners(market, allMarkets),
    [market, allMarkets]
  );

  const defaultPartnerId = useMemo(() => {
    if (market.linkedMarketId) {
      const found = suggestedPartners.find((m) => m.marketId === market.linkedMarketId);
      if (found) return found.marketId;
    }
    const perpPartner = suggestedPartners.find(
      (m) => m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME
    );
    return perpPartner?.marketId ?? suggestedPartners[0]?.marketId ?? 0;
  }, [market.linkedMarketId, suggestedPartners]);

  const [pairDraft, setPairDraft] = useState<AtomicPairDraftState>(() => ({
    partnerMarketId: defaultPartnerId,
    sideB: "SELL",
    isNoB: false,
    ratioA: 10,
    ratioB: 1,
    execMode: PAIR_MODE_PROPORTIONAL_FLOW,
  }));

  useEffect(() => {
    if (defaultPartnerId > 0) {
      setPairDraft((prev) => ({
        ...prev,
        partnerMarketId:
          suggestedPartners.some((m) => m.marketId === prev.partnerMarketId)
            ? prev.partnerMarketId
            : defaultPartnerId,
      }));
    }
  }, [defaultPartnerId, suggestedPartners]);

  // Allow Cross-Margin tab to arm Hedge with Perp smoothly across both desktop and mobile mounts
  const lastArmSeqRef = useRef<number>(armHedgeSeq);
  useEffect(() => {
    if (armHedgeSeq > lastArmSeqRef.current) {
      lastArmSeqRef.current = armHedgeSeq;
      setBoostOn(false);
      setHedgeOn(true);
    }
  }, [armHedgeSeq]);

  const outcomePosition = useMemo(() => {
    if (!margin) return null;
    return margin.outcomePositions.find((p) => p.marketId === market.marketId) ?? null;
  }, [margin, market.marketId]);

  const heldYesLots = safeBigIntLocal(outcomePosition?.yesLots);
  const heldNoLots = safeBigIntLocal(outcomePosition?.noLots);
  const heldSideLots = isNo ? heldNoLots : heldYesLots;

  const availableUsdcMicro = safeBigIntLocal(margin?.usdcBalanceMicro);
  const spendMicro = useMemo(() => parseDecimalToBigInt(amountStr, 6) ?? 0n, [amountStr]);
  const feeBps = Math.max(0, Math.min(500, market.ammDynamicFeeBps ?? 0));

  const clampedFloorBps = useMemo(
    () => clampCollarFloorBps(execYesBuyBps, collarFloorBps),
    [execYesBuyBps, collarFloorBps]
  );

  // Standard 1x binary BUY quote
  const baseBuyPayout = useMemo(
    () =>
      computeBinaryPayout({
        spendMicro,
        priceBps: activePriceBps,
        feeBps,
      }),
    [spendMicro, activePriceBps, feeBps]
  );

  // Accurate SELL share & net-proceeds quote (no premature fee haircut before dividing by bid price)
  const sellQuote = useMemo(() => {
    const priceMicro = BigInt(Math.max(100, Math.min(9_900, activePriceBps))) * 100n;
    const rawShares = spendMicro > 0n && priceMicro > 0n ? spendMicro / priceMicro : 0n;
    const grossMicro = rawShares * priceMicro;
    const feeMicro = (grossMicro * BigInt(feeBps)) / 10_000n;
    const netProceedsMicro = grossMicro > feeMicro ? grossMicro - feeMicro : 0n;
    return {
      shares: rawShares,
      feeMicro,
      netProceedsMicro,
    };
  }, [spendMicro, activePriceBps, feeBps]);

  // Boosted 0x32 Tranched Collar quote (Buy Yes with capped downside at clampedFloorBps)
  const boostedShares = useMemo(() => {
    if (!boostOn || !collarEligible || spendMicro <= 0n) return 0n;
    const perLotTraderMicro = BigInt(Math.max(100, collarBounds.p0 - clampedFloorBps)) * 100n;
    const feeMicro = (spendMicro * BigInt(feeBps)) / 10_000n;
    const netSpend = spendMicro > feeMicro ? spendMicro - feeMicro : 0n;
    return perLotTraderMicro > 0n ? netSpend / perLotTraderMicro : 0n;
  }, [boostOn, collarEligible, spendMicro, collarBounds.p0, clampedFloorBps, feeBps]);

  const collarMetrics = useMemo(() => {
    if (!boostOn || !collarEligible) return null;
    return evaluateLiveCollarMetrics({
      market,
      juniorTailVault,
      lots: boostedShares > 0n ? boostedShares : 1n,
      entryPriceBps: collarBounds.p0,
      floorBps: clampedFloorBps,
    });
  }, [boostOn, collarEligible, market, juniorTailVault, boostedShares, collarBounds.p0, clampedFloorBps]);

  const rangeSelection = useMemo(() => {
    if (!hasRangeCluster || !clusterMarkets || clusterMarkets.length < 2) return null;
    const lowMkt =
      clusterMarkets.find((m) => m.marketId === rangeLowId) ?? clusterMarkets[0]!;
    const highMkt =
      clusterMarkets.find((m) => m.marketId === rangeHighId && m.marketId !== lowMkt.marketId) ??
      clusterMarkets.find((m) => m.marketId !== lowMkt.marketId) ??
      clusterMarkets[clusterMarkets.length - 1]!;
    const yesLowBps = liveMarketMidBps(lowMkt);
    const yesHighBps = liveMarketMidBps(highMkt);
    const rawLowStrikeQ64 = safeBigIntLocal(lowMkt.parametricStrikeQ64);
    const rawHighStrikeQ64 = safeBigIntLocal(highMkt.parametricStrikeQ64);
    const mode: RangeStripMode =
      rawLowStrikeQ64 === 0n || rawHighStrikeQ64 === 0n ? "simplex-buckets" : "threshold";
    const lowFeeBps = Math.max(0, Math.min(500, lowMkt.ammDynamicFeeBps ?? 0));
    const highFeeBps = Math.max(0, Math.min(500, highMkt.ammDynamicFeeBps ?? 0));
    const isNonParametricGroup = lowMkt.riskGroupId === 255 || highMkt.riskGroupId === 255;

    if (mode === "simplex-buckets") {
      const sameBucket = lowMkt.marketId === highMkt.marketId;
      const combinedProbBps = sameBucket
        ? yesLowBps
        : Math.max(100, Math.min(9_900, yesLowBps + yesHighBps));
      const effectiveFeeBps = sameBucket
        ? lowFeeBps
        : Math.round(
            (yesLowBps * lowFeeBps + yesHighBps * highFeeBps) /
              Math.max(1, yesLowBps + yesHighBps)
          );
      const feeMicro = (spendMicro * BigInt(effectiveFeeBps)) / 10_000n;
      const netSpendMicro = spendMicro > feeMicro ? spendMicro - feeMicro : 0n;
      const perLotCostMicro = BigInt(combinedProbBps) * 100n;
      const lots =
        netSpendMicro > 0n && perLotCostMicro > 0n ? netSpendMicro / perLotCostMicro : 0n;
      const toWinMicro = lots > 0n ? lots * 1_000_000n : 0n;
      const profitMicro = toWinMicro > spendMicro ? toWinMicro - spendMicro : 0n;
      return {
        mode,
        lowMkt,
        highMkt,
        yesLowBps,
        yesHighBps,
        lots,
        combinedProbBps,
        effectiveFeeBps,
        feeMicro,
        frechetMarginSavingBps: 0,
        toWinMicro,
        profitMicro,
      };
    }

    const lowStrikeMicro = rawLowStrikeQ64 >> 64n;
    const rawHighMicro = rawHighStrikeQ64 >> 64n;
    const highStrikeMicro =
      rawHighMicro > lowStrikeMicro ? rawHighMicro : lowStrikeMicro + 20_000_000n;
    const effectiveProbBps = Math.max(
      100,
      Math.min(
        9_900,
        yesLowBps > yesHighBps
          ? yesLowBps - yesHighBps
          : Math.min(9_900, Math.round((yesLowBps + (10_000 - yesHighBps)) / 2))
      )
    );
    const noHighBps = Math.max(100, 10_000 - yesHighBps);
    const effectiveFeeBps = Math.round(
      (yesLowBps * lowFeeBps + noHighBps * highFeeBps) / Math.max(1, yesLowBps + noHighBps)
    );
    const feeMicro = (spendMicro * BigInt(effectiveFeeBps)) / 10_000n;
    const netSpendMicro = spendMicro > feeMicro ? spendMicro - feeMicro : 0n;
    const perLotCostMicro = BigInt(effectiveProbBps) * 100n;
    const lots =
      netSpendMicro > 0n && perLotCostMicro > 0n ? netSpendMicro / perLotCostMicro : 0n;
    const quoteObj = computeRangeStripQuote({
      lots: lots > 0n ? lots : 1n,
      lowStrikeMicro,
      highStrikeMicro,
      yesLowProbBps: yesLowBps,
      yesHighProbBps: yesHighBps,
      expiryTsS: BigInt(
        lowMkt.expiryTsS || market.expiryTsS || Math.floor(Date.now() / 1000) + 86_400
      ),
    });
    const combinedProbBps =
      quoteObj.impliedRangeProbBps > 0 ? quoteObj.impliedRangeProbBps : effectiveProbBps;
    const toWinMicro = lots > 0n ? lots * 1_000_000n : 0n;
    const profitMicro = toWinMicro > spendMicro ? toWinMicro - spendMicro : 0n;
    return {
      mode,
      lowMkt,
      highMkt,
      yesLowBps,
      yesHighBps,
      lots,
      combinedProbBps,
      effectiveFeeBps,
      feeMicro,
      frechetMarginSavingBps: isNonParametricGroup ? 0 : quoteObj.frechetMarginSavingBps,
      toWinMicro,
      profitMicro,
    };
  }, [hasRangeCluster, clusterMarkets, rangeLowId, rangeHighId, spendMicro, market.expiryTsS]);

  const activeShares = isRangeMode
    ? (rangeSelection?.lots ?? 0n)
    : boostOn
      ? boostedShares
      : side === "BUY"
        ? baseBuyPayout.shares
        : sellQuote.shares;
  const activeFeeBps = isRangeMode ? (rangeSelection?.effectiveFeeBps ?? feeBps) : feeBps;
  const activeFeeMicro = isRangeMode
    ? (rangeSelection?.feeMicro ?? 0n)
    : side === "BUY"
      ? baseBuyPayout.feeMicro
      : sellQuote.feeMicro;
  const activeToWinMicro = isRangeMode
    ? (rangeSelection?.toWinMicro ?? 0n)
    : boostOn
      ? boostedShares * 1_000_000n
      : side === "BUY"
        ? baseBuyPayout.toWinMicro
        : sellQuote.netProceedsMicro;
  const activeReturnPct = useMemo(() => {
    if ((!isRangeMode && side === "SELL") || spendMicro <= 0n || activeToWinMicro <= spendMicro) return 0;
    return Number(((activeToWinMicro - spendMicro) * 10_000n) / spendMicro) / 100;
  }, [isRangeMode, side, spendMicro, activeToWinMicro]);

  const toWinUsdNumber = Number(activeToWinMicro) / 1_000_000;

  // Live Health Impact readout (before -> projected after)
  const currentHealthBps = useMemo(() => {
    if (!margin?.span?.healthMaintQ64) return null;
    return Math.round(q64ToDisplayNumber(safeBigIntLocal(margin.span.healthMaintQ64), 10_000n) * 10_000);
  }, [margin]);

  const projectedHealthBps = useMemo(() => {
    if (simPreview?.ok && simPreview.postSpan?.healthMaintQ64) {
      return Math.round(
        q64ToDisplayNumber(safeBigIntLocal(simPreview.postSpan.healthMaintQ64), 10_000n) * 10_000
      );
    }
    if (currentHealthBps === null || !margin?.span) return null;
    const maintEq = safeBigIntLocal(margin.span.weightedCollateralMaintMicro);
    const maintReq = safeBigIntLocal(margin.span.totalMaintReqMicro);
    const incrementalReq =
      isRangeMode || side === "BUY" ? (spendMicro * (boostOn ? 3_500n : 2_000n)) / 10_000n : 0n;
    const nextReq = maintReq + incrementalReq;
    if (nextReq <= 0n) return currentHealthBps;
    const estBps = Number((maintEq * 10_000n) / nextReq);
    return Number.isFinite(estBps) ? Math.min(999_000, Math.max(0, estBps)) : currentHealthBps;
  }, [simPreview, currentHealthBps, margin, isRangeMode, side, spendMicro, boostOn]);

  // Atomic Hedge partner & guard validation
  const hedgePartner = useMemo(
    () =>
      allMarkets.find((m) => m.marketId === pairDraft.partnerMarketId) ??
      suggestedPartners[0] ??
      null,
    [allMarkets, pairDraft.partnerMarketId, suggestedPartners]
  );

  const hedgeGuard = useMemo(
    () =>
      validateAtomicPairGuard({
        marketA: market,
        marketB: hedgePartner,
      }),
    [market, hedgePartner]
  );

  const pairBundles = useMemo(() => {
    const ratioA = BigInt(Math.max(1, pairDraft.ratioA));
    if (activeShares <= 0n) return 1n;
    const b = activeShares / ratioA;
    return b > 0n ? b : 1n;
  }, [activeShares, pairDraft.ratioA]);

  // Honest JitoSOL collateral readout (ZERO fake APYs!)
  const jitoStrip = useMemo(
    () => formatJitoSolCollateralStrip(market.printJitoYield, 11_850, margin?.span),
    [market.printJitoYield, margin?.span]
  );

  const handleAddAmount = (deltaUsd: number) => {
    const cur = parseDecimalToBigInt(amountStr, 6) ?? 0n;
    const next = Number(cur) / 1_000_000 + deltaUsd;
    setAmountStr(Number.isInteger(next) ? String(next) : next.toFixed(2));
  };

  const handleSetMax = () => {
    if (!isRangeMode && side === "SELL") {
      const proceedsMicro = heldSideLots * BigInt(activePriceBps) * 100n;
      if (proceedsMicro > 0n) {
        setAmountStr((Number(proceedsMicro) / 1_000_000).toFixed(2));
      }
      return;
    }
    if (availableUsdcMicro > 0n) {
      const usd = Number(availableUsdcMicro) / 1_000_000;
      setAmountStr(usd >= 100 ? Math.floor(usd).toString() : usd.toFixed(2));
    }
  };

  const toggleBoost = () => {
    if (!collarEligible) return;
    setBoostOn((prev) => {
      const next = !prev;
      if (next) {
        setHedgeOn(false);
        setSide("BUY");
        setIsNo(false);
      }
      return next;
    });
  };

  const toggleHedge = () => {
    setHedgeOn((prev) => {
      const next = !prev;
      if (next) {
        setBoostOn(false);
      }
      return next;
    });
  };

  const canSubmit = useMemo(() => {
    if (!walletConnected || submitting || pythSyncPending) return false;
    if (isRangeMode) {
      return Boolean(
        onSubmitRange &&
          rangeSelection &&
          rangeSelection.lots > 0n &&
          (rangeSelection.mode === "simplex-buckets" ||
            rangeSelection.lowMkt.marketId !== rangeSelection.highMkt.marketId)
      );
    }
    if (hedgeOn) {
      return hedgeGuard.allowed && Boolean(hedgePartner) && pairBundles > 0n;
    }
    return activeShares > 0n;
  }, [
    walletConnected,
    submitting,
    pythSyncPending,
    isRangeMode,
    onSubmitRange,
    rangeSelection,
    hedgeOn,
    hedgeGuard.allowed,
    hedgePartner,
    pairBundles,
    activeShares,
  ]);

  // P0-8: Debounced live Rust SVM simulation (~250ms) so simPreview reflects real on-chain margin health
  useEffect(() => {
    if (!onRequestSimulate || !walletConnected || submitting) return;
    let draft: OrderDraftPayload | RangeStripSubmitPayload | null = null;
    if (isRangeMode && rangeSelection && rangeSelection.lots > 0n) {
      const upperYesLimit = Math.max(100, Math.min(9_900, rangeSelection.yesHighBps + 200));
      draft = {
        mode: rangeSelection.mode,
        lowerMarketId: rangeSelection.lowMkt.marketId,
        upperMarketId: rangeSelection.highMkt.marketId,
        lots: rangeSelection.lots,
        lowerLimitYesBps: Math.max(100, Math.min(9_900, rangeSelection.yesLowBps + 200)),
        upperLimitYesBps: upperYesLimit,
        upperLimitNoBps:
          rangeSelection.mode === "simplex-buckets"
            ? upperYesLimit
            : Math.max(100, Math.min(9_900, 10_000 - rangeSelection.yesHighBps + 200)),
      };
    } else if (hedgeOn && hedgePartner && hedgeGuard.allowed && pairBundles > 0n) {
      const limitA =
        side === "BUY"
          ? Math.max(100, Math.min(9_900, activePriceBps + 200))
          : Math.max(100, Math.min(9_900, activePriceBps - 200));
      const partnerIsBin = hedgePartner.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
      let limitB: number;
      if (partnerIsBin) {
        const pMid = liveMarketMidBps(hedgePartner);
        const eff = pairDraft.isNoB ? 10_000 - pMid : pMid;
        limitB =
          pairDraft.sideB === "BUY"
            ? Math.max(100, Math.min(9_900, eff + 200))
            : Math.max(100, Math.min(9_900, eff - 200));
      } else {
        const markUsd = q64MicroToUsd(safeBigIntLocal(hedgePartner.markPriceQ64));
        limitB = pairDraft.sideB === "BUY" ? markUsd * 1.02 : Math.max(0.01, markUsd * 0.98);
      }
      draft = {
        marketAId: market.marketId,
        marketBId: hedgePartner.marketId,
        sideA: side,
        isNoA: isNo,
        limitPriceAValue: limitA,
        sideB: pairDraft.sideB,
        isNoB: partnerIsBin ? pairDraft.isNoB : false,
        limitPriceBValue: limitB,
        ratioA: pairDraft.ratioA,
        ratioB: pairDraft.ratioB,
        bundles: pairBundles,
        execMode: pairDraft.execMode,
      };
    } else if (boostOn && collarEligible && boostedShares > 0n) {
      draft = {
        mode: "collar",
        side: "BUY",
        isNo: false,
        lots: boostedShares,
        priceValue: Math.max(100, Math.min(9_900, collarBounds.p0 + 150)),
        pegOffsetBps: 0,
        floorBps: clampedFloorBps,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      };
    } else if (activeShares > 0n) {
      const limitBps =
        side === "BUY"
          ? Math.max(100, Math.min(9_900, activePriceBps + 200))
          : Math.max(100, Math.min(9_900, activePriceBps - 200));
      draft = {
        mode: "market",
        side,
        isNo,
        lots: activeShares,
        priceValue: limitBps,
        pegOffsetBps: 0,
        floorBps: 0,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      };
    }
    if (!draft) return;
    const payload = draft;
    const timer = setTimeout(() => {
      onRequestSimulate(payload, market.marketId);
    }, 250);
    return () => clearTimeout(timer);
  }, [
    onRequestSimulate,
    walletConnected,
    submitting,
    isRangeMode,
    rangeSelection,
    hedgeOn,
    hedgePartner,
    hedgeGuard.allowed,
    pairBundles,
    pairDraft,
    boostOn,
    collarEligible,
    boostedShares,
    collarBounds.p0,
    clampedFloorBps,
    activeShares,
    activePriceBps,
    side,
    isNo,
    market.marketId,
  ]);

  const handleSubmit = async () => {
    if (!walletConnected) {
      onOpenDeposit?.();
      return;
    }
    if (!canSubmit) return;

    try {
      if (isRangeMode && rangeSelection && onSubmitRange) {
        const upperYesLimit = Math.max(100, Math.min(9_900, rangeSelection.yesHighBps + 200));
        await onSubmitRange({
          mode: rangeSelection.mode,
          lowerMarketId: rangeSelection.lowMkt.marketId,
          upperMarketId: rangeSelection.highMkt.marketId,
          lots: rangeSelection.lots,
          lowerLimitYesBps: Math.max(100, Math.min(9_900, rangeSelection.yesLowBps + 200)),
          upperLimitYesBps: upperYesLimit,
          upperLimitNoBps:
            rangeSelection.mode === "simplex-buckets"
              ? upperYesLimit
              : Math.max(100, Math.min(9_900, 10_000 - rangeSelection.yesHighBps + 200)),
        });
        return;
      }

      if (hedgeOn && hedgePartner) {
        const limitA =
          side === "BUY"
            ? Math.max(100, Math.min(9_900, activePriceBps + 200))
            : Math.max(100, Math.min(9_900, activePriceBps - 200));

        const partnerIsBin = hedgePartner.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
        let limitB: number;
        if (partnerIsBin) {
          const pMid = liveMarketMidBps(hedgePartner);
          const eff = pairDraft.isNoB ? 10_000 - pMid : pMid;
          limitB =
            pairDraft.sideB === "BUY"
              ? Math.max(100, Math.min(9_900, eff + 200))
              : Math.max(100, Math.min(9_900, eff - 200));
        } else {
          const markUsd = q64MicroToUsd(safeBigIntLocal(hedgePartner.markPriceQ64));
          limitB = pairDraft.sideB === "BUY" ? markUsd * 1.02 : Math.max(0.01, markUsd * 0.98);
        }

        const pairPayload: AtomicPairSubmitPayload = {
          marketAId: market.marketId,
          marketBId: hedgePartner.marketId,
          sideA: side,
          isNoA: isNo,
          limitPriceAValue: limitA,
          sideB: pairDraft.sideB,
          isNoB: partnerIsBin ? pairDraft.isNoB : false,
          limitPriceBValue: limitB,
          ratioA: pairDraft.ratioA,
          ratioB: pairDraft.ratioB,
          bundles: pairBundles,
          execMode: pairDraft.execMode,
        };
        await onSubmitAtomicPair(pairPayload);
        return;
      }

      if (boostOn && collarEligible) {
        await onSubmitOrder({
          mode: "collar",
          side: "BUY",
          isNo: false,
          lots: boostedShares,
          priceValue: Math.max(100, Math.min(9_900, collarBounds.p0 + 150)),
          pegOffsetBps: 0,
          floorBps: clampedFloorBps,
          tif: TIF_IMMEDIATE_OR_CANCEL,
        });
        return;
      }

      const limitBps =
        side === "BUY"
          ? Math.max(100, Math.min(9_900, activePriceBps + 200))
          : Math.max(100, Math.min(9_900, activePriceBps - 200));

      await onSubmitOrder({
        mode: "market",
        side,
        isNo,
        lots: activeShares,
        priceValue: limitBps,
        pegOffsetBps: 0,
        floorBps: 0,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      });
    } catch {
      // Upstream workspace handler surfaces error toast & receipt.
    }
  };

  const sideLabel = isNo ? "No" : "Yes";
  const spendFormatted = formatCtaUsd(spendMicro);
  const toWinFormatted = activeToWinMicro > 0n ? formatCtaUsd(activeToWinMicro) : EM_DASH;

  const primaryCtaLabel = useMemo(() => {
    if (submitting) return "Confirming\u2026";
    if (pythSyncPending) return "Syncing live Pyth feed\u2026";
    if (!walletConnected) return "Connect to Trade";
    if (isRangeMode && rangeSelection) {
      return `Buy Price Range \u00B7 ${spendFormatted} \u2192 Win ${toWinFormatted}`;
    }
    if (hedgeOn && hedgePartner) {
      return `Trade Hedge \u00B7 ${spendFormatted}`;
    }
    if (boostOn && collarMetrics) {
      return `Buy Boosted Yes (${collarMetrics.leverageX.toFixed(1)}\u00D7) \u00B7 ${spendFormatted}`;
    }
    if (side === "SELL") {
      return `Sell ${sideLabel} \u00B7 ${formatLots(activeShares)} shares`;
    }
    return `Buy ${sideLabel} \u00B7 ${spendFormatted} \u2192 Win ${toWinFormatted}`;
  }, [
    submitting,
    pythSyncPending,
    walletConnected,
    isRangeMode,
    rangeSelection,
    hedgeOn,
    hedgePartner,
    boostOn,
    collarMetrics,
    side,
    sideLabel,
    spendFormatted,
    toWinFormatted,
    activeShares,
  ]);

  const ctaToneClass =
    isRangeMode || hedgeOn
      ? "btn-noon"
      : isNo
        ? "btn-nadir"
        : "btn-zenith";

  const isCompactBinarySlab = Boolean(market.microSlab?.isolated);
  const activeOpcode = isRangeMode
    ? "2x 0x40"
    : hedgeOn
      ? "0x46"
      : boostOn
        ? "0x32"
        : isCompactBinarySlab
          ? "0x4A"
          : "0x40";

  const xraySummary = useMemo(() => {
    const parts = [
      `op=${activeOpcode}`,
      `mkt=#${market.marketId}`,
      `${side} ${sideLabel.toUpperCase()}`,
      `lots=${activeShares.toString()}`,
      `px=${activePriceBps}bps`,
    ];
    if (boostOn) {
      parts.push(`floor=${clampedFloorBps}bps`);
    }
    if (hedgeOn && hedgePartner) {
      parts.push(`legB=#${hedgePartner.marketId}`);
    }
    return parts.join(" \u00B7 ");
  }, [
    activeOpcode,
    market.marketId,
    side,
    sideLabel,
    activeShares,
    activePriceBps,
    boostOn,
    clampedFloorBps,
    hedgeOn,
    hedgePartner,
  ]);

  return (
    <div className="event-ticket-rail" aria-label="Prediction outcome order ticket">
      {clusterOutcomeLabel && (
        <div className="quick-bet-head">
          <span className="quick-bet-side-title">
            {clusterDotClass && <span className={`cluster-dot ${clusterDotClass}`} aria-hidden="true" />}
            <span>{clusterOutcomeLabel}</span>
          </span>
          <span className="label-meta num">{quote.heroChancePct}</span>
        </div>
      )}

      {/* 1. Buy | Sell (| Range for Simplex Clusters) Segmented Header */}
      <div
        className={`ticket-seg-header ${hasRangeCluster ? "is-3col" : ""}`}
        role="tablist"
        aria-label="Order side"
      >
        <button
          type="button"
          role="tab"
          aria-selected={!isRangeMode && side === "BUY"}
          className={`ticket-seg-btn ${!isRangeMode && side === "BUY" ? "is-active" : ""}`}
          onClick={() => {
            setRangeTabActive(false);
            setSide("BUY");
          }}
        >
          Buy
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={!isRangeMode && side === "SELL"}
          className={`ticket-seg-btn ${!isRangeMode && side === "SELL" ? "is-active" : ""}`}
          onClick={() => {
            setRangeTabActive(false);
            setSide("SELL");
            setBoostOn(false);
          }}
        >
          Sell
        </button>
        {hasRangeCluster && (
          <button
            type="button"
            role="tab"
            aria-selected={isRangeMode}
            aria-label="Range strip order"
            className={`ticket-seg-btn ${isRangeMode ? "is-active" : ""}`}
            onClick={() => {
              setRangeTabActive(true);
              setBoostOn(false);
              setHedgeOn(false);
            }}
          >
            Range
          </button>
        )}
      </div>

      {/* 2. Tactile Yes / No Side Selector OR Compact Range Outcome Pickers */}
      {isRangeMode && clusterMarkets && rangeSelection ? (
        <div className="ticket-range-pickers" aria-label="Price range outcomes">
          <div className="ticket-range-picker-field">
            <label htmlFor={rangeLowSelectId} className="ticket-range-picker-label">
              Lower bound
            </label>
            <div className="input-box ticket-range-select-box">
              <select
                id={rangeLowSelectId}
                aria-label="Lower bound outcome"
                value={rangeSelection.lowMkt.marketId}
                onChange={(e) => {
                  const nextLow = Number(e.target.value);
                  setRangeLowId(nextLow);
                  if (nextLow === rangeHighId) {
                    const alt = clusterMarkets.find((m) => m.marketId !== nextLow);
                    if (alt) setRangeHighId(alt.marketId);
                  }
                }}
              >
                {clusterMarkets.map((m, idx) => (
                  <option key={m.marketId} value={m.marketId}>
                    {`${extractShortClusterLabel(m, idx)} (${(liveMarketMidBps(m) / 100).toFixed(0)}%)`}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="ticket-range-picker-field">
            <label htmlFor={rangeHighSelectId} className="ticket-range-picker-label">
              Upper bound
            </label>
            <div className="input-box ticket-range-select-box">
              <select
                id={rangeHighSelectId}
                aria-label="Upper bound outcome"
                value={rangeSelection.highMkt.marketId}
                onChange={(e) => {
                  const nextHigh = Number(e.target.value);
                  setRangeHighId(nextHigh);
                  if (nextHigh === rangeLowId) {
                    const alt = clusterMarkets.find((m) => m.marketId !== nextHigh);
                    if (alt) setRangeLowId(alt.marketId);
                  }
                }}
              >
                {clusterMarkets.map((m, idx) => (
                  <option key={m.marketId} value={m.marketId}>
                    {`${extractShortClusterLabel(m, idx)} (${(liveMarketMidBps(m) / 100).toFixed(0)}%)`}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      ) : (
        <div className="ticket-outcome-grid">
          <button
            type="button"
            aria-pressed={!isNo}
            className={`ticket-outcome-btn ${!isNo ? "btn-zenith" : "btn-zenith-tint"}`}
            onClick={() => setIsNo(false)}
          >
            <span>Yes</span>
            <span className="num">{quote.yesAskCents}</span>
          </button>
          <button
            type="button"
            aria-pressed={isNo}
            className={`ticket-outcome-btn ${isNo ? "btn-nadir" : "btn-nadir-tint"}`}
            onClick={() => {
              setIsNo(true);
              setBoostOn(false);
            }}
          >
            <span>No</span>
            <span className="num">{quote.noAskCents}</span>
          </button>
        </div>
      )}

      {/* 3. $-First Amount Input (44px) + Quick Chips */}
      <div className="ticket-field">
        <div className="ticket-field-head">
          <label htmlFor={amountInputId}>Amount</label>
          <span className="num label-meta">
            {!walletConnected
              ? "Connect wallet"
              : !isRangeMode && side === "SELL"
                ? `Held: ${formatLots(heldSideLots)} ${sideLabel}`
                : `Bal: ${formatUsd(availableUsdcMicro)}`}
          </span>
        </div>

        <div className="input-box ticket-input-box">
          <span className="ticket-dollar-prefix">$</span>
          <input
            id={amountInputId}
            type="text"
            inputMode="decimal"
            className="ticket-amount-input num"
            value={amountStr}
            onChange={(e) => setAmountStr(e.target.value)}
            placeholder="0"
          />
        </div>

        <div className="ticket-quick-chips">
          {QUICK_AMOUNTS.map((amt) => (
            <button
              key={amt}
              type="button"
              className="ticket-quick-chip num"
              onClick={() => handleAddAmount(amt)}
            >
              {`+$${amt}`}
            </button>
          ))}
          <button
            type="button"
            className="ticket-quick-chip"
            onClick={handleSetMax}
          >
            Max
          </button>
        </div>
      </div>

      {/* 4. Compact Single-Line To Win Pill-Well (expandable optional details) */}
      <div className="ticket-towin-box">
        <div className="ticket-towin-row">
          <span className="ticket-towin-label">
            {isRangeMode
              ? `To Win (${((rangeSelection?.combinedProbBps ?? 0) / 100).toFixed(1)}% prob)`
              : side === "BUY"
                ? "To Win"
                : "Est. Proceeds"}
          </span>
          <div className="ticket-towin-right">
            <span className="ticket-towin-amount">
              <RollingNum
                value={activeToWinMicro > 0n ? toWinUsdNumber : null}
                prefix="$"
                format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                fallback={EM_DASH}
              />
            </span>
            {(isRangeMode || side === "BUY") && activeReturnPct > 0 && (
              <span className="predict-delta-pill is-zenith num">
                {`+${activeReturnPct >= 10 ? activeReturnPct.toFixed(0) : activeReturnPct.toFixed(1)}%`}
              </span>
            )}
            <button
              type="button"
              className={`ticket-details-toggle ${detailsOpen ? "is-open" : ""}`}
              aria-expanded={detailsOpen}
              aria-controls={detailsId}
              aria-label="Toggle order details"
              onClick={() => setDetailsOpen((prev) => !prev)}
            >
              <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>
        </div>

        <div
          id={detailsId}
          className={`ticket-details-accordion ${detailsOpen ? "is-open" : ""}`}
          aria-hidden={!detailsOpen}
        >
          <div className="ticket-details-inner">
            <div className="ticket-meta-list">
              {isRangeMode && rangeSelection ? (
                <>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Range chance</span>
                    <span className="num">{`${(rangeSelection.combinedProbBps / 100).toFixed(1)}%`}</span>
                  </div>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Shares</span>
                    <span className="num">
                      {rangeSelection.lots > 0n ? formatLots(rangeSelection.lots) : EM_DASH}
                    </span>
                  </div>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Est. fee</span>
                    <span className="num tone-secondary">
                      {spendMicro > 0n
                        ? `${formatUsd(activeFeeMicro)} (${(activeFeeBps / 100).toFixed(2)}%)`
                        : EM_DASH}
                    </span>
                  </div>
                  {rangeSelection.frechetMarginSavingBps > 0 && (
                    <div className="ticket-meta-row">
                      <span className="ticket-meta-k">Cross-margin discount</span>
                      <span className="num tone-zenith">
                        {`${(rangeSelection.frechetMarginSavingBps / 100).toFixed(1)}% saved`}
                      </span>
                    </div>
                  )}
                </>
              ) : (
                <>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Avg price</span>
                    <span className="num">{`${(activePriceBps / 100).toFixed(2)}\u00A2`}</span>
                  </div>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Shares</span>
                    <span className="num">{activeShares > 0n ? formatLots(activeShares) : EM_DASH}</span>
                  </div>
                  <div className="ticket-meta-row">
                    <span className="ticket-meta-k">Est. fee</span>
                    <span className="num tone-secondary">
                      {spendMicro > 0n
                        ? `${formatUsd(activeFeeMicro)} (${(activeFeeBps / 100).toFixed(2)}%)`
                        : EM_DASH}
                    </span>
                  </div>
                </>
              )}
              <div className="ticket-meta-row">
                <span className="ticket-meta-k">
                  {effectiveXray && simPreview?.ok && simPreview.postSpan?.healthMaintQ64
                    ? "Safety impact (SVM)"
                    : "Safety impact"}
                </span>
                <span className="num">
                  {currentHealthBps !== null && projectedHealthBps !== null
                    ? `${formatHealthMultiple(currentHealthBps)} \u2192 ${formatHealthMultiple(projectedHealthBps)}`
                    : currentHealthBps !== null
                      ? formatHealthMultiple(currentHealthBps)
                      : EM_DASH}
                </span>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 5. Two Calm Opt-In MERIDIAN Superpower Switches w/ Live Teaser Telemetry (strictly OFF by default!) */}
      {!isRangeMode && (() => {
        const floorCentsLabel = (clampedFloorBps / 100).toFixed(0);
        const estSeparateUsd =
          crossMarginSeparateMicro !== null && crossMarginSeparateMicro > 0n
            ? Number(crossMarginSeparateMicro) / 1e6
            : Math.max(25, Number(spendMicro) / 1e6 * 1.45);
        const estTogetherUsd =
          crossMarginTogetherMicro !== null && crossMarginTogetherMicro > 0n
            ? Number(crossMarginTogetherMicro) / 1e6
            : Math.max(15, estSeparateUsd * 0.62);
        const estSavedUsd =
          crossMarginSavedMicro !== null && crossMarginSavedMicro > 0n
            ? Number(crossMarginSavedMicro) / 1e6
            : Math.max(0, estSeparateUsd - estTogetherUsd);
        const estSavedRounded = Math.round(estSavedUsd);

        return (
          <div className="ticket-superpowers">
            <div className="ticket-switch-row">
              <div className="ticket-switch-copy">
                <label htmlFor={boostSwitchId} className="ticket-switch-title">
                  {collarEligible
                    ? `Boost 2\u00D7\u201310\u00D7 \u00B7 Floor ${floorCentsLabel}\u00A2`
                    : "Boost 2\u00D7\u201310\u00D7 (No Liquidation)"}
                </label>
                {isCommunityMicroSlab ? (
                  <span className="ticket-switch-desc">
                    Boost is only available on Verified markets
                  </span>
                ) : !collarEligible ? (
                  <span className="ticket-switch-desc">
                    {"Available when Yes price is between 8\u00A2 and 95\u00A2"}
                  </span>
                ) : null}
              </div>
              <button
                id={boostSwitchId}
                type="button"
                role="switch"
                aria-checked={boostOn}
                aria-label="Boost 2x to 10x (No Liquidation)"
                title={
                  isCommunityMicroSlab
                    ? "Boost is only available on Verified markets"
                    : undefined
                }
                disabled={!collarEligible}
                className={`ticket-switch-btn ${boostOn ? "is-on" : ""}`}
                onClick={toggleBoost}
              >
                <span className="ticket-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            {boostOn && collarEligible && (
              <div className="ticket-superpower-drawer">
                <CollarDecompositionBar
                  market={market}
                  juniorTailVault={juniorTailVault}
                  lots={boostedShares > 0n ? boostedShares : 1n}
                  entryPriceBps={collarBounds.p0}
                  floorBps={clampedFloorBps}
                  onChangeFloorBps={setCollarFloorBps}
                  xrayMode={effectiveXray}
                />
              </div>
            )}

            <div className="ticket-switch-row">
              <div className="ticket-switch-copy">
                <label htmlFor={hedgeSwitchId} className="ticket-switch-title">
                  {hedgePartner
                    ? estSavedRounded > 0
                      ? `Hedge w/ ${hedgePartner.symbol} \u00B7 Saves ~$${estSavedRounded}`
                      : `Hedge w/ ${hedgePartner.symbol}`
                    : "Hedge with Perp"}
                </label>
              </div>
              <button
                id={hedgeSwitchId}
                type="button"
                role="switch"
                aria-checked={hedgeOn}
                aria-label="Hedge with Perp"
                className={`ticket-switch-btn ${hedgeOn ? "is-on" : ""}`}
                onClick={toggleHedge}
              >
                <span className="ticket-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            {hedgeOn && (
              <div className="ticket-superpower-drawer">
                <SpanStressCurveSvg
                  compact
                  nodes={buildCrossMarginPreviewNodes({
                    separateUsd: estSeparateUsd,
                    togetherUsd: estTogetherUsd,
                    savedUsd: estSavedUsd,
                    legALabel: hedgePartner?.symbol ?? "PERP",
                    legBLabel: market.symbol,
                  })}
                  initialMarginMicro={BigInt(Math.round(Math.max(1, estTogetherUsd) * 1_000_000))}
                  maintMarginMicro={BigInt(Math.round(Math.max(1, estTogetherUsd) * 650_000))}
                  crossMarginSavedMicro={BigInt(Math.round(Math.max(0, estSavedUsd) * 1_000_000))}
                  groupLabel={`${hedgePartner?.symbol ?? "PERP"} + ${market.symbol}`}
                />
                <AtomicPairLegB
                  primaryMarket={market}
                  allMarkets={allMarkets}
                  draft={pairDraft}
                  onChange={setPairDraft}
                  onClose={() => setHedgeOn(false)}
                  primarySide={side}
                  primaryIsNo={isNo}
                  bundles={pairBundles}
                  togetherMicro={crossMarginTogetherMicro}
                  separatelyMicro={crossMarginSeparateMicro}
                  savedMicro={crossMarginSavedMicro}
                  xrayMode={effectiveXray}
                />
              </div>
            )}
          </div>
        );
      })()}

      {/* 6. Full-Width 48px Primary CTA + Soft Iris Lilac ExecutionSheet Preview */}
      <div className="ticket-cta-stack">
        <button
          type="button"
          className={`btn btn-lg ticket-cta ${ctaToneClass}`}
          disabled={walletConnected && !canSubmit}
          onClick={() => void handleSubmit()}
        >
          {primaryCtaLabel}
        </button>
        <button
          type="button"
          className="btn btn-sm btn-ghost ticket-sheet-trigger"
          onClick={() => setConfirmSheetOpen(true)}
        >
          Review in Execution Sheet
        </button>
      </div>

      {/* 7. Honest JitoSOL Collateral Readout (ZERO fake APYs) */}
      <div className="ticket-collateral-strip">
        <span>JitoSOL Collateral</span>
        <span className="num">{jitoStrip.text}</span>
      </div>

      {/* 8. Desk & X-Ray Opcode Telemetry */}
      {isDesk && !effectiveXray && (
        <div className="ticket-desk-row label-meta num">
          <span>{isCompactBinarySlab ? "Compact Slab 1¢–99¢" : "Hybrid CLOB + pm-AMM"}</span>
          <span>{`Fee ${(activeFeeBps / 100).toFixed(2)}%`}</span>
        </div>
      )}

      {effectiveXray && (
        <div className="ticket-xray-block">
          {xraySummary}
          {isCompactBinarySlab ? " · 9,264 B CompactBinarySlab (0x07/0x14/0x33/0x4A)" : ""}
        </div>
      )}

      <ExecutionSheet
        open={confirmSheetOpen}
        onClose={() => setConfirmSheetOpen(false)}
        pillar="predict"
        badge={isCompactBinarySlab ? "Compact Binary" : "Prediction"}
        title={market.title || market.symbol}
        subtitle={`Review ${side === "BUY" ? "Buy" : "Sell"} ${sideLabel} order before submitting on-chain.`}
        footer={
          <>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => setConfirmSheetOpen(false)}
            >
              Back
            </button>
            <button
              type="button"
              className="btn-sheet-primary"
              disabled={walletConnected && !canSubmit}
              onClick={async () => {
                await handleSubmit();
                setConfirmSheetOpen(false);
              }}
            >
              {primaryCtaLabel}
            </button>
          </>
        }
      >
        <div className="hairline-list">
          <div className="hairline-row">
            <span>Side</span>
            <span className="num">{`${side} ${sideLabel}`}</span>
          </div>
          <div className="hairline-row">
            <span>Amount</span>
            <span className="num">{spendFormatted}</span>
          </div>
          <div className="hairline-row">
            <span>Estimated Shares</span>
            <span className="num">{activeShares > 0n ? formatLots(activeShares) : EM_DASH}</span>
          </div>
          <div className="hairline-row">
            <span>{side === "BUY" ? "Max Payout" : "Est. Proceeds"}</span>
            <span className="num">{toWinFormatted}</span>
          </div>
          {(isDesk || effectiveXray) && (
            <div className="hairline-row">
              <span>{effectiveXray ? "Instruction" : "Routing"}</span>
              <span className="mono">
                {effectiveXray
                  ? xraySummary
                  : `${isRangeMode ? "Range Strip" : hedgeOn ? "Cross-Margin Hedge" : boostOn ? "No-Liq Boost" : "Hybrid CLOB + pm-AMM"} · Fee ${(activeFeeBps / 100).toFixed(2)}%`}
              </span>
            </div>
          )}
        </div>
      </ExecutionSheet>
    </div>
  );
};
