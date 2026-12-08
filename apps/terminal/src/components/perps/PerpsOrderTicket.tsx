import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { ChevronDown, ShieldCheck, X } from "lucide-react";
import type { SimulateTxResponse } from "@meridian/sdk/api-types";
import type {
  GlobalConfigAccount,
  MarginAccountData,
  MarketStateAccount,
} from "@meridian/sdk/codecs";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type * as SdkSpanMod from "../../engine/sdkSpan";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import {
  aprPctToParUsd,
  computeFundingSwapMetrics,
  parUsdToAprPct,
} from "../../engine/fundingSwapMath";
import { telemetryStore } from "../../engine/telemetryStore";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  MINUS,
  decimalsFromTick,
  formatHealthMultiple,
  formatLots,
  formatPrice,
  formatUsd,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { formatCooldownMmSs } from "./PerpsContextStrip";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { Num } from "../ui/Num";
import { AtomicPairLegB } from "../composer/AtomicPairLegB";
import {
  SpanStressCurveSvg,
  buildCrossMarginPreviewNodes,
} from "../spaces/SpanStressCurveSvg";
import {
  PAIR_MODE_PROPORTIONAL_FLOW,
  applySyntheticLeg,
  formatJitoSolCollateralStrip,
  makeEmptyMarginData,
  makeFallbackGlobalConfig,
  makeMarginFromDto,
  pickSuggestedPartners,
  resolvePerpMarketSlippagePrice,
  validateAtomicPairGuard,
  type AtomicPairDraftState,
  type AtomicPairSubmitPayload,
  type SingleOrderSubmitPayload,
  type SyntheticLeg,
} from "../composer/composerHelpers";

export { resolvePerpMarketSlippagePrice };

const INSTRUMENT_BINARY_OUTCOME = 1;
const TIF_IMMEDIATE_OR_CANCEL = 1;
const HOLD_CONFIRM_MS = 600;

export type PerpsTicketTab = "order" | "hedge";
export type PerpsOrderSubMode = "market" | "limit" | "pegged";

export interface PerpsOrderTicketProps {
  market: ExtendedMarketDto | null;
  allMarkets: readonly ExtendedMarketDto[];
  decodedMarkets?: readonly MarketStateAccount[];
  globalConfig?: GlobalConfigAccount | null;
  margin: ExtendedMarginResponse | null;
  decodedMargin?: MarginAccountData | null;
  rawMarketBytes: Uint8Array | null;
  rawSlabBytes: Uint8Array | null;
  baseGlobalTick: number;
  walletConnected: boolean;
  submitting: boolean;
  pendingSlot?: number | null;
  side: "BUY" | "SELL";
  onChangeSide: (side: "BUY" | "SELL") => void;
  priceInput: string;
  onChangePriceInput: (val: string) => void;
  simPreview?: SimulateTxResponse | null;
  onClearSimPreview?: () => void;
  onRequestSimulate?: (draft: SingleOrderSubmitPayload | AtomicPairSubmitPayload) => void;
  pairToggleSeq?: number;
  preferredPartnerId?: number | null;
  /** Incremented whenever the user clicks a price row in OrderBookDom to focus Limit entry. */
  bookSelectSeq?: number;
  estLiqPriceMicro?: bigint | null;
  onSubmitSingle: (payload: SingleOrderSubmitPayload) => Promise<void>;
  onSubmitAtomicPair: (payload: AtomicPairSubmitPayload) => Promise<void>;
  onOpenCollateral?: () => void;
  xrayMode?: boolean;
  defaultTab?: PerpsTicketTab;
  defaultSubMode?: PerpsOrderSubMode;
  defaultRiskOpen?: boolean;
  /** Optional URL deep-link sub-mode override (e.g. `?mode=limit` / `?mode=pegged`). */
  initialSubMode?: PerpsOrderSubMode;
  /** Optional URL deep-link RPI toggle override (e.g. `?rpi=1`). */
  initialRpi?: boolean;
  /** Optional URL deep-link `?arm=hedge` pre-arming the 2-Leg Hedge tab. */
  initialArmHedge?: boolean;
}

/**
 * MERIDIAN V3.5 Sticky Institutional Perps Order Ticket (`344px` at 1440 / `320px` at 1280).
 * - Strictly NO binary `Protected (0x32)` stub tab on Perps.
 * - Three-tier control hierarchy (ZERO stacked pill rails):
 *   1. Clean underline tabs: `Order | Atomic Hedge` (`0x46` Perp + Event 2-Leg Combo)
 *   2. Single recessed `--surface-0` trough: `Long | Short` (`--h-tab` sculpted tactile buttons)
 *   3. Borderless text tabs: `Market · Limit · Pegged`
 * - Collapsible borderless `--surface-well` `Cross-Margin & SPAN Risk` accordion (COLLAPSED by default)
 *   keeping total height `<= 550px` (Market) / `<= 584px` (Limit) above the fold at 1280×800!
 * - Preserves 100% of V2 SPAN math, `healthMaintQ64` parity, Perp Short IOC slippage floor,
 *   stable `draftSimKey` debounce, honest JitoSOL readout, and Radix 85dvh mobile bottom-sheet.
 */
export const PerpsOrderTicket: React.FC<PerpsOrderTicketProps> = ({
  market,
  allMarkets,
  decodedMarkets = [],
  globalConfig = null,
  margin,
  decodedMargin = null,
  rawMarketBytes,
  rawSlabBytes,
  baseGlobalTick,
  walletConnected,
  submitting,
  pendingSlot = null,
  side,
  onChangeSide,
  priceInput,
  onChangePriceInput,
  simPreview = null,
  onClearSimPreview,
  onRequestSimulate,
  pairToggleSeq = 0,
  preferredPartnerId = null,
  bookSelectSeq = 0,
  estLiqPriceMicro = null,
  onSubmitSingle,
  onSubmitAtomicPair,
  onOpenCollateral,
  xrayMode = false,
  defaultTab = "order",
  defaultSubMode = "market",
  defaultRiskOpen = false,
  initialSubMode,
  initialRpi,
  initialArmHedge,
}) => {
  const [sdkSpan, setSdkSpan] = useState<typeof SdkSpanMod | null>(null);
  useEffect(() => {
    let alive = true;
    void import("../../engine/sdkSpan").then((mod) => {
      if (alive) setSdkSpan(mod);
    });
    return () => {
      alive = false;
    };
  }, []);

  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const isOfflineMode = Boolean(extras.isOfflineFallback);
  const accountReady = walletConnected || isOfflineMode;
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : isXray;

  const [tab, setTab] = useState<PerpsTicketTab>(initialArmHedge ? "hedge" : defaultTab);
  const [subMode, setSubMode] = useState<PerpsOrderSubMode>(initialSubMode ?? defaultSubMode);
  const [riskOpen, setRiskOpen] = useState<boolean>(defaultRiskOpen);
  const [mobileSheetOpen, setMobileSheetOpen] = useState<boolean>(false);
  const [confirmSheetOpen, setConfirmSheetOpen] = useState<boolean>(false);

  const [lotsInput, setLotsInput] = useState<string>("5");
  const [leverageSliderX, setLeverageSliderX] = useState<number>(2);
  const [pegOffsetBps, setPegOffsetBps] = useState<number>(2);
  const [isRpi, setIsRpi] = useState<boolean>(Boolean(initialRpi));

  const oraclePegDisabled = Boolean(
    market?.microSlab && market.instrumentKind === INSTRUMENT_BINARY_OUTCOME
  );

  // Sync URL deep-link `?arm=hedge` into ticket tab
  useEffect(() => {
    if (initialArmHedge) {
      setTab("hedge");
    }
  }, [initialArmHedge]);

  // Sync URL deep-link params (`?mode=limit|pegged`, `?rpi=1`) into ticket controls
  useEffect(() => {
    if (initialSubMode) {
      setTab("order");
      setSubMode(initialSubMode === "pegged" && oraclePegDisabled ? "limit" : initialSubMode);
    }
  }, [initialSubMode, oraclePegDisabled]);

  useEffect(() => {
    if (oraclePegDisabled && subMode === "pegged") {
      setSubMode("limit");
    }
  }, [oraclePegDisabled, subMode]);

  useEffect(() => {
    if (initialRpi !== undefined) {
      setIsRpi(initialRpi);
    }
  }, [initialRpi]);

  // Live ticking anomaly cooldown mirrored inside Cross-Margin accordion
  const baseCooldownRemS = Math.max(0, Math.floor(market?.anomalyCooldown?.liveCooldownRemS ?? 0));
  const [liveCooldownRemS, setLiveCooldownRemS] = useState<number>(baseCooldownRemS);
  useEffect(() => {
    setLiveCooldownRemS(baseCooldownRemS);
  }, [baseCooldownRemS, market?.marketId]);
  useEffect(() => {
    if (liveCooldownRemS <= 0) return;
    const id = setInterval(() => {
      setLiveCooldownRemS((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [liveCooldownRemS > 0]);

  const suggestedPartners = useMemo(
    () => pickSuggestedPartners(market, allMarkets),
    [market, allMarkets]
  );
  const [pairDraft, setPairDraft] = useState<AtomicPairDraftState>({
    partnerMarketId: 0,
    sideB: "BUY",
    isNoB: false,
    ratioA: 1,
    ratioB: 10,
    execMode: PAIR_MODE_PROPORTIONAL_FLOW,
  });

  // External shortcut `H` or MarketBar "Hedge Event" arms Atomic Hedge tab
  const lastPairSeqRef = useRef<number>(pairToggleSeq);
  useEffect(() => {
    if (pairToggleSeq === lastPairSeqRef.current) return;
    lastPairSeqRef.current = pairToggleSeq;
    const validPreferred =
      preferredPartnerId !== null && preferredPartnerId !== market?.marketId
        ? preferredPartnerId
        : null;
    setTab((prev) => (validPreferred ? "hedge" : prev === "hedge" ? "order" : "hedge"));
    if (validPreferred) {
      setPairDraft((prev) => ({ ...prev, partnerMarketId: validPreferred }));
    }
  }, [pairToggleSeq, preferredPartnerId, market?.marketId]);

  // Clicking a price in OrderBookDom switches Market -> Limit so the clicked price is immediately visible
  const lastBookSelectSeqRef = useRef<number>(bookSelectSeq);
  useEffect(() => {
    if (bookSelectSeq === lastBookSelectSeqRef.current) return;
    lastBookSelectSeqRef.current = bookSelectSeq;
    setTab("order");
    setSubMode((prev) => (prev === "market" ? "limit" : prev));
  }, [bookSelectSeq]);

  useEffect(() => {
    if (!market) return;
    const first = suggestedPartners[0];
    if (first && (pairDraft.partnerMarketId === 0 || pairDraft.partnerMarketId === market.marketId)) {
      setPairDraft((prev) => ({
        ...prev,
        partnerMarketId: first.marketId,
        sideB: side === "BUY" ? "SELL" : "BUY",
        isNoB: false,
      }));
    }
  }, [market, suggestedPartners, pairDraft.partnerMarketId, side]);

  // 600ms Hold-to-confirm state when post-trade health < 1.35x
  const [holdPct, setHoldPct] = useState<number>(0);
  const holdTimerRef = useRef<number | null>(null);
  const holdStartRef = useRef<number>(0);

  const numericLots = useMemo(() => {
    const n = Math.floor(Number(lotsInput));
    return Number.isFinite(n) && n > 0 ? BigInt(n) : 0n;
  }, [lotsInput]);

  const isFundingSwap = Boolean(market?.fundingRate);
  const fundingParUsd =
    market?.fundingRate?.parUsd && market.fundingRate.parUsd > 0 ? market.fundingRate.parUsd : 100;
  const fundingAprUnitUsd =
    market?.fundingRate?.unit100PctMicroUsdc && Number(market.fundingRate.unit100PctMicroUsdc) > 0
      ? Number(market.fundingRate.unit100PctMicroUsdc) / 1_000_000
      : 100;

  const markDisplay = useMemo(() => {
    if (!market) return 0;
    const q = BigInt(market.markPriceQ64 || "0");
    return q64MicroToUsd(q);
  }, [market]);

  const indexDisplay = useMemo(() => {
    if (!market) return 0;
    const snap = telemetryStore.getMarketSnapshot(market.marketId);
    if (snap?.indexDisplay && snap.indexDisplay > 0) return snap.indexDisplay;
    const idx = q64MicroToUsd(safeBigInt(market.indexPriceQ64, 0n));
    return idx > 0 ? idx : markDisplay;
  }, [market, markDisplay]);

  const tickUnit =
    market?.tickSizeMicroUsdc && market.tickSizeMicroUsdc > 0
      ? market.tickSizeMicroUsdc
      : markDisplay >= 10_000
        ? 1_000_000
        : 10_000;
  const priceDecimals = decimalsFromTick(tickUnit, false);

  // Funding Rate Swap APR % editor state synced to par-referenced USD `priceInput`
  const [aprInput, setAprInput] = useState<string>(() => {
    if (!isFundingSwap) return "";
    const usd = Number(priceInput);
    const baseUsd = Number.isFinite(usd) && usd > 0 ? usd : markDisplay || fundingParUsd;
    return parUsdToAprPct(baseUsd, fundingParUsd, fundingAprUnitUsd).toFixed(2);
  });
  const aprEditedByUserRef = useRef<boolean>(false);

  useEffect(() => {
    if (!isFundingSwap) return;
    if (aprEditedByUserRef.current) {
      aprEditedByUserRef.current = false;
      return;
    }
    const usd = Number(priceInput);
    const baseUsd = Number.isFinite(usd) && usd > 0 ? usd : markDisplay || fundingParUsd;
    setAprInput(parUsdToAprPct(baseUsd, fundingParUsd, fundingAprUnitUsd).toFixed(2));
  }, [isFundingSwap, market?.marketId, priceInput, markDisplay, fundingParUsd, fundingAprUnitUsd]);

  const aprInputValid = useMemo(() => {
    if (!isFundingSwap || tab !== "order" || subMode === "market") return true;
    const trimmed = aprInput.trim();
    if (trimmed === "") return false;
    return Number.isFinite(Number(trimmed));
  }, [isFundingSwap, tab, subMode, aprInput]);

  const entryPriceValue = useMemo(() => {
    if (isFundingSwap && tab === "order" && subMode !== "market") {
      if (!aprInputValid) return 0;
      const parsedApr = Number(aprInput);
      return Math.max(0.01, aprPctToParUsd(parsedApr, fundingParUsd, fundingAprUnitUsd));
    }
    const raw = Number(priceInput);
    return Number.isFinite(raw) && raw > 0 ? raw : markDisplay;
  }, [isFundingSwap, tab, subMode, aprInputValid, aprInput, fundingParUsd, fundingAprUnitUsd, priceInput, markDisplay]);

  const tickUsd = tickUnit / 1_000_000;
  const peggedEffectiveUsd = useMemo(() => {
    if (indexDisplay <= 0) return 0;
    return Math.max(tickUsd, indexDisplay + pegOffsetBps * tickUsd);
  }, [indexDisplay, pegOffsetBps, tickUsd]);

  const protectiveMarketPrice = useMemo(
    () =>
      resolvePerpMarketSlippagePrice(
        side,
        tab === "order" && subMode === "market" ? markDisplay : entryPriceValue,
        markDisplay
      ),
    [side, tab, subMode, entryPriceValue, markDisplay]
  );

  const partnerMarket = useMemo(
    () =>
      allMarkets.find((m) => m.marketId === pairDraft.partnerMarketId) ??
      suggestedPartners[0] ??
      null,
    [allMarkets, pairDraft.partnerMarketId, suggestedPartners]
  );

  const extraMarketsCount = useMemo(() => {
    if (!margin || !market) return 0;
    const ids = new Set<number>();
    for (const p of margin.perpPositions) if (BigInt(p.baseLots) !== 0n) ids.add(p.marketId);
    for (const o of margin.outcomePositions) {
      if (BigInt(o.yesLots) > 0n || BigInt(o.noLots) > 0n) ids.add(o.marketId);
    }
    ids.delete(market.marketId);
    if (partnerMarket) ids.delete(partnerMarket.marketId);
    return ids.size;
  }, [margin, market, partnerMarket]);

  const pairGuard = useMemo(
    () =>
      validateAtomicPairGuard({
        marketA: market,
        marketB: partnerMarket,
        extraMarketCount: extraMarketsCount,
      }),
    [market, partnerMarket, extraMarketsCount]
  );

  // Client-side hybrid sweep preview for Perp Market orders
  const sweepPreview = useMemo(() => {
    if (
      !sdkSpan ||
      !market ||
      !rawMarketBytes ||
      !rawSlabBytes ||
      numericLots <= 0n ||
      tab !== "order" ||
      subMode !== "market"
    ) {
      return null;
    }
    try {
      const decoded = sdkSpan.decodeMarketState(rawMarketBytes);
      const limitBps = Math.max(
        0,
        Math.min(9_983, Math.round((protectiveMarketPrice * 1_000_000) / tickUnit) - baseGlobalTick)
      );
      return sdkSpan.simulateHybridSweep({
        market: decoded,
        slabBytes: rawSlabBytes,
        side: side === "BUY" ? "buy" : "sell",
        isNo: false,
        limitPriceBps: limitBps,
        maxLots: numericLots,
        nowTsS: BigInt(Math.floor(Date.now() / 1000)),
      });
    } catch {
      return null;
    }
  }, [
    sdkSpan,
    market,
    rawMarketBytes,
    rawSlabBytes,
    numericLots,
    tab,
    subMode,
    protectiveMarketPrice,
    tickUnit,
    baseGlobalTick,
    side,
  ]);

  // Exact V2 SPAN Cross-Margin & Maintenance Health (`healthMaintQ64` parity)
  const spanCompare = useMemo(() => {
    if (!market || numericLots <= 0n) return null;

    // Fallback SSR / pre-async-SDK readout from live `margin.span` so summary never flickers empty
    if (!sdkSpan) {
      if (!margin?.span) return null;
      const baseMaintBps = Math.round(
        q64ToDisplayNumber(BigInt(margin.span.healthMaintQ64 || "0"), 10_000n) * 10_000
      );
      const togetherMicro =
        simPreview?.ok && simPreview.postSpan
          ? BigInt(simPreview.postSpan.totalInitReqMicro)
          : BigInt(margin.span.totalInitReqMicro || "0");
      const postBps =
        simPreview?.ok && simPreview.postSpan
          ? Math.round(
              q64ToDisplayNumber(BigInt(simPreview.postSpan.healthMaintQ64 || "0"), 10_000n) *
                10_000
            )
          : baseMaintBps;
      return {
        togetherMicro,
        separatelyMicro: togetherMicro,
        savedMicro: 0n,
        preHealthBps: baseMaintBps,
        postHealthBps: postBps,
        kernelVerified: Boolean(simPreview?.ok && simPreview.postSpan),
      };
    }

    const effGlobal = globalConfig ?? makeFallbackGlobalConfig(allMarkets);
    const nowTsS = BigInt(Math.floor(Date.now() / 1000));
    const curMargin = makeMarginFromDto(decodedMargin, margin, allMarkets);
    const emptyMargin = makeEmptyMarginData(decodedMargin, margin);

    const legs: SyntheticLeg[] = [];
    if (tab === "hedge" && partnerMarket) {
      legs.push({
        market,
        side,
        isNo: false,
        lots: numericLots * BigInt(pairDraft.ratioA),
      });
      legs.push({
        market: partnerMarket,
        side: pairDraft.sideB,
        isNo: partnerMarket.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? pairDraft.isNoB : false,
        lots: numericLots * BigInt(pairDraft.ratioB),
      });
    } else {
      legs.push({ market, side, isNo: false, lots: numericLots });
    }

    const baseEval = sdkSpan.evaluateMarginAccountSpanHealth(
      effGlobal,
      curMargin,
      nowTsS,
      false,
      decodedMarkets
    );
    const maintBaseEval = sdkSpan.evaluateMarginAccountSpanHealth(
      effGlobal,
      curMargin,
      nowTsS,
      true,
      decodedMarkets
    );

    // True portfolio Separately standalone sum (matches Account Dock & V2 TradeComposer)
    let existingStandaloneSum = 0n;
    for (const p of curMargin.perpPositions) {
      if (p.baseLots === 0n) continue;
      const iso: MarginAccountData = { ...emptyMargin, perpPositions: [p], outcomePositions: [] };
      const ev = sdkSpan.evaluateMarginAccountSpanHealth(effGlobal, iso, nowTsS, false, decodedMarkets);
      existingStandaloneSum += ev.totalMarginReqMicro;
    }
    for (const o of curMargin.outcomePositions) {
      if (o.yesLots === 0n && o.noLots === 0n) continue;
      const iso: MarginAccountData = { ...emptyMargin, perpPositions: [], outcomePositions: [o] };
      const ev = sdkSpan.evaluateMarginAccountSpanHealth(effGlobal, iso, nowTsS, false, decodedMarkets);
      existingStandaloneSum += ev.totalMarginReqMicro;
    }
    if (existingStandaloneSum < baseEval.totalMarginReqMicro) {
      existingStandaloneSum = baseEval.totalMarginReqMicro;
    }

    let combinedMargin = curMargin;
    let standaloneLegsSum = 0n;
    for (const leg of legs) {
      combinedMargin = applySyntheticLeg(combinedMargin, leg);
      const onlyLeg = applySyntheticLeg(emptyMargin, leg);
      const legEval = sdkSpan.evaluateMarginAccountSpanHealth(
        effGlobal,
        onlyLeg,
        nowTsS,
        false,
        decodedMarkets
      );
      standaloneLegsSum += legEval.totalMarginReqMicro;
    }

    const combinedEval = sdkSpan.evaluateMarginAccountSpanHealth(
      effGlobal,
      combinedMargin,
      nowTsS,
      false,
      decodedMarkets
    );
    const maintCombinedEval = sdkSpan.evaluateMarginAccountSpanHealth(
      effGlobal,
      combinedMargin,
      nowTsS,
      true,
      decodedMarkets
    );

    const togetherMicro =
      simPreview?.ok && simPreview.postSpan
        ? BigInt(simPreview.postSpan.totalInitReqMicro)
        : combinedEval.totalMarginReqMicro;
    const rawSeparatelyMicro = existingStandaloneSum + standaloneLegsSum;
    const separatelyMicro =
      rawSeparatelyMicro >= togetherMicro ? rawSeparatelyMicro : togetherMicro;
    const savedMicro = separatelyMicro > togetherMicro ? separatelyMicro - togetherMicro : 0n;

    const preHealthBps =
      simPreview?.ok && simPreview.preSpan
        ? Math.round(q64ToDisplayNumber(BigInt(simPreview.preSpan.healthMaintQ64), 10_000n) * 10_000)
        : Number(maintBaseEval.healthBps);
    const postHealthBps =
      simPreview?.ok && simPreview.postSpan
        ? Math.round(q64ToDisplayNumber(BigInt(simPreview.postSpan.healthMaintQ64), 10_000n) * 10_000)
        : Number(maintCombinedEval.healthBps);

    return {
      togetherMicro,
      separatelyMicro,
      savedMicro,
      preHealthBps,
      postHealthBps,
      kernelVerified: Boolean(simPreview?.ok && simPreview.postSpan),
    };
  }, [
    sdkSpan,
    market,
    numericLots,
    globalConfig,
    allMarkets,
    decodedMargin,
    margin,
    decodedMarkets,
    tab,
    partnerMarket,
    side,
    pairDraft,
    simPreview,
  ]);

  // Honest JitoSOL collateral readout switched strictly on `jitosolApySource`
  const jitoStrip = useMemo(() => {
    const rateFromCfg =
      globalConfig && globalConfig.jitosolExchangeRateQ64 > 0n
        ? Math.round(q64ToDisplayNumber(globalConfig.jitosolExchangeRateQ64, 10_000n) * 10_000)
        : 11_850;
    return formatJitoSolCollateralStrip(market?.printJitoYield, rateFromCfg, margin?.span);
  }, [market?.printJitoYield, globalConfig, margin?.span]);

  const buildDraftPayload = useCallback(():
    | SingleOrderSubmitPayload
    | AtomicPairSubmitPayload
    | null => {
    if (!market || numericLots <= 0n) return null;

    if (tab === "hedge") {
      if (!partnerMarket || !pairGuard.allowed) return null;
      const partnerIsBin = partnerMarket.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
      const partnerQ = BigInt(partnerMarket.markPriceQ64 || "0");
      let partnerLimit: number;
      if (partnerIsBin) {
        const yesBps = Math.max(
          100,
          Math.min(9_900, Math.round(q64ToDisplayNumber(partnerQ, 10_000n) * 10_000))
        );
        const sideBaseBps = pairDraft.isNoB ? 10_000 - yesBps : yesBps;
        const slipped = pairDraft.sideB === "BUY" ? sideBaseBps + 300 : sideBaseBps - 300;
        partnerLimit = Math.max(100, Math.min(9_900, slipped));
      } else {
        const markUsd = q64MicroToUsd(partnerQ);
        partnerLimit = markUsd * (pairDraft.sideB === "BUY" ? 1.03 : 0.97);
      }
      return {
        marketAId: market.marketId,
        marketBId: partnerMarket.marketId,
        sideA: side,
        isNoA: false,
        limitPriceAValue: protectiveMarketPrice,
        sideB: pairDraft.sideB,
        isNoB: partnerIsBin ? pairDraft.isNoB : false,
        limitPriceBValue: partnerLimit,
        ratioA: pairDraft.ratioA,
        ratioB: pairDraft.ratioB,
        bundles: numericLots,
        execMode: pairDraft.execMode,
      };
    }

    if (!aprInputValid) return null;

    const effectivePriceValue =
      subMode === "market" ? protectiveMarketPrice : entryPriceValue;

    return {
      mode: subMode,
      side,
      isNo: false,
      lots: numericLots,
      priceValue: effectivePriceValue,
      pegOffsetBps,
      floorBps: 0,
      tif: TIF_IMMEDIATE_OR_CANCEL,
      isRpi: subMode === "limit" || subMode === "pegged" ? isRpi : false,
    };
  }, [
    market,
    numericLots,
    tab,
    partnerMarket,
    pairGuard.allowed,
    pairDraft,
    side,
    protectiveMarketPrice,
    subMode,
    aprInputValid,
    entryPriceValue,
    pegOffsetBps,
    isRpi,
  ]);

  const draftPayload = useMemo(() => buildDraftPayload(), [buildDraftPayload]);
  const draftPayloadRef = useRef(draftPayload);
  draftPayloadRef.current = draftPayload;

  // Stable scalar key preventing WS refreshes from flickering `simPreview`
  const draftSimKey = useMemo(() => {
    if (!draftPayload || !market) return "";
    return `${market.marketId}:${JSON.stringify(draftPayload, (_k, v) =>
      typeof v === "bigint" ? v.toString() : typeof v === "number" ? Number(v.toFixed(4)) : v
    )}`;
  }, [draftPayload, market?.marketId]);

  useEffect(() => {
    onClearSimPreview?.();
    if (!onRequestSimulate || !draftSimKey) return;
    const timer = setTimeout(() => {
      const latest = draftPayloadRef.current;
      if (latest) onRequestSimulate(latest);
    }, 240);
    return () => clearTimeout(timer);
  }, [onClearSimPreview, onRequestSimulate, draftSimKey]);

  const requiresHold = useMemo(() => {
    if (spanCompare && spanCompare.postHealthBps < 13_500 && spanCompare.togetherMicro > 0n) {
      return true;
    }
    return false;
  }, [spanCompare]);

  const executeOrder = useCallback(async () => {
    const payload = buildDraftPayload();
    if (!payload || submitting) return;
    if ("marketBId" in payload) {
      await onSubmitAtomicPair(payload);
    } else {
      await onSubmitSingle(payload);
    }
    setConfirmSheetOpen(false);
    setMobileSheetOpen(false);
  }, [buildDraftPayload, submitting, onSubmitAtomicPair, onSubmitSingle]);

  const cancelHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      cancelAnimationFrame(holdTimerRef.current);
      holdTimerRef.current = null;
    }
    setHoldPct(0);
  }, []);

  const beginHold = useCallback(() => {
    if (!requiresHold || submitting) return;
    cancelHold();
    holdStartRef.current = performance.now();
    const step = () => {
      const elapsed = performance.now() - holdStartRef.current;
      const pct = Math.min(100, (elapsed / HOLD_CONFIRM_MS) * 100);
      setHoldPct(pct);
      if (elapsed >= HOLD_CONFIRM_MS) {
        holdTimerRef.current = null;
        setHoldPct(0);
        void executeOrder();
      } else {
        holdTimerRef.current = requestAnimationFrame(step);
      }
    };
    holdTimerRef.current = requestAnimationFrame(step);
  }, [requiresHold, submitting, cancelHold, executeOrder]);

  useEffect(() => cancelHold, [cancelHold]);

  const usdcBalanceMicro = margin ? BigInt(margin.usdcBalanceMicro || "0") : 0n;

  const applyUsdPreset = useCallback(
    (usdTarget: number) => {
      const refPx = Math.max(0.01, subMode === "market" ? markDisplay || entryPriceValue : entryPriceValue);
      const lots = Math.max(1, Math.floor(usdTarget / refPx));
      setLotsInput(String(lots));
    },
    [subMode, markDisplay, entryPriceValue]
  );

  const applyMaxPreset = useCallback(() => {
    const weightedInit = margin?.span?.weightedCollateralInitMicro
      ? BigInt(margin.span.weightedCollateralInitMicro)
      : usdcBalanceMicro;
    const usedInit = margin?.span?.totalInitReqMicro
      ? BigInt(margin.span.totalInitReqMicro)
      : 0n;
    const freeCollateralMicro = weightedInit > usedInit ? weightedInit - usedInit : usdcBalanceMicro;
    const availUsd = Math.max(0, Number(freeCollateralMicro) / 1_000_000);
    if (availUsd <= 0) {
      setLotsInput("1");
      return;
    }
    const targetUsd = availUsd * Math.max(1, leverageSliderX) * 0.5;
    applyUsdPreset(targetUsd);
  }, [
    margin?.span?.weightedCollateralInitMicro,
    margin?.span?.totalInitReqMicro,
    usdcBalanceMicro,
    leverageSliderX,
    applyUsdPreset,
  ]);

  const applyLeverageSize = useCallback(
    (levX: number) => {
      setLeverageSliderX(levX);
      const refPx = subMode === "market" ? markDisplay || entryPriceValue : entryPriceValue;
      if (refPx <= 0) return;
      const equityUsd = Math.max(
        100,
        Number(
          margin?.span?.weightedCollateralInitMicro
            ? BigInt(margin.span.weightedCollateralInitMicro)
            : usdcBalanceMicro
        ) / 1_000_000
      );
      const targetNotional = equityUsd * levX * 0.25;
      const lots = Math.max(1, Math.round(targetNotional / refPx));
      setLotsInput(String(lots));
    },
    [subMode, markDisplay, entryPriceValue, margin?.span?.weightedCollateralInitMicro, usdcBalanceMicro]
  );

  const notionalMicro = useMemo(() => {
    if (!market || numericLots <= 0n) return 0n;
    const px = subMode === "market" ? markDisplay || entryPriceValue : entryPriceValue;
    return BigInt(Math.round(Number(numericLots) * Math.max(0, px) * 1_000_000));
  }, [market, numericLots, subMode, markDisplay, entryPriceValue]);

  const fundingMetrics = useMemo(() => {
    if (!isFundingSwap || !market?.fundingRate) return null;
    const markMicro = Math.round(markDisplay * 1_000_000);
    const parNotionalUsd = Number(numericLots) * fundingParUsd;
    const dGateUsd = Number(market.fundingRate.dGateMicroUsdc || "0") / 1_000_000;
    const sourceMarket = allMarkets.find(
      (m) => m.marketId === market.fundingRate?.sourceMarketId
    );
    const sourceSnap = sourceMarket
      ? telemetryStore.getMarketSnapshot(sourceMarket.marketId)
      : undefined;
    const sourceDepthUsd =
      sourceSnap?.dEffUsd && sourceSnap.dEffUsd > 0
        ? sourceSnap.dEffUsd
        : sourceMarket?.dEffMicroUsdc
          ? Number(sourceMarket.dEffMicroUsdc) / 1_000_000
          : dGateUsd;
    return computeFundingSwapMetrics({
      markPriceMicro: markMicro,
      emaAprBps: market.fundingRate.emaAprBps,
      notionalUsd: parNotionalUsd,
      depthUsd: sourceDepthUsd,
      depthGateUsd: dGateUsd > 0 ? dGateUsd : 100_000,
      parUsd: fundingParUsd,
      aprUnitUsd: fundingAprUnitUsd,
    });
  }, [
    isFundingSwap,
    market?.fundingRate,
    markDisplay,
    numericLots,
    allMarkets,
    fundingParUsd,
    fundingAprUnitUsd,
  ]);

  const canSubmit =
    Boolean(market) &&
    accountReady &&
    !submitting &&
    numericLots > 0n &&
    aprInputValid &&
    (tab !== "hedge" || pairGuard.allowed);

  const actionLabel = useMemo(() => {
    if (submitting) {
      return pendingSlot ? `Sending \u00B7 slot ${pendingSlot}` : "Sending...";
    }
    if (!accountReady) return "Connect account";
    const offlinePrefix = !walletConnected && isOfflineMode ? "Simulate " : "";
    if (tab === "hedge") {
      return requiresHold ? "Hold to place 2-Leg Hedge" : `${offlinePrefix}Place 2-Leg Hedge`;
    }
    const prefix = requiresHold ? "Hold to " : offlinePrefix;
    if (isFundingSwap) {
      const swapSide = side === "BUY" ? "Pay Fixed" : "Receive Fixed";
      return !walletConnected && isOfflineMode
        ? `${prefix}${swapSide}`
        : `${prefix}${swapSide} \u00B7 ${formatUsd(notionalMicro, false, 0)}`;
    }
    const perpSide = side === "BUY" ? "Long" : "Short";
    const sym = market?.symbol ?? "PERP";
    return !walletConnected && isOfflineMode
      ? `${prefix}${perpSide} ${sym}`
      : `${prefix}${perpSide} ${sym} \u00B7 ${formatUsd(notionalMicro)}`;
  }, [
    submitting,
    pendingSlot,
    accountReady,
    walletConnected,
    isOfflineMode,
    tab,
    requiresHold,
    isFundingSwap,
    side,
    market?.symbol,
    notionalMicro,
  ]);

  const activeOpcodeXray = useMemo(() => {
    if (tab === "hedge") return "0x46 AtomicPairFlow (43 B)";
    if (subMode === "limit" || subMode === "pegged") return "0x30 PlaceMakerOrder (23 B)";
    return "0x40 ExecuteHybridTrade (14 B)";
  }, [tab, subMode]);

  const isPairMode = tab === "hedge";
  const riskHealthStr = useMemo(() => {
    if (!spanCompare) return "";
    return spanCompare.preHealthBps !== spanCompare.postHealthBps
      ? `${formatHealthMultiple(spanCompare.preHealthBps)} \u2192 ${formatHealthMultiple(
          spanCompare.postHealthBps
        )}`
      : formatHealthMultiple(spanCompare.postHealthBps);
  }, [spanCompare]);

  const riskSummaryLine = useMemo(() => {
    if (isPairMode || !spanCompare) return "Margin & Risk Details";
    if (spanCompare.savedMicro > 0n) {
      return `Saves ${formatUsd(spanCompare.savedMicro, false, 0)} \u00B7 Safety ${riskHealthStr}`;
    }
    return `Margin ${formatUsd(spanCompare.togetherMicro, false, 0)} \u00B7 Safety ${riskHealthStr}`;
  }, [isPairMode, spanCompare, riskHealthStr]);

  const renderTicketBody = () => (
    <div className="perps-ticket-body">
      {/* Two Top Tabs: Order | 2-Leg Hedge */}
      <div className="perps-ticket-tabs" role="tablist" aria-label="Perps ticket mode">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "order"}
          className={`perps-ticket-tab ${tab === "order" ? "is-active" : ""}`}
          onClick={() => setTab("order")}
        >
          Order
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "hedge"}
          className={`perps-ticket-tab ${tab === "hedge" ? "is-noon" : ""}`}
          onClick={() => setTab("hedge")}
        >
          2-Leg Hedge
        </button>
      </div>

      {/* 44px Long / Short (or Pay Fixed / Receive Fixed for Funding Swaps) Side Toggle */}
      <div className="perps-side-toggle" role="group" aria-label="Position direction">
        <button
          type="button"
          className={`perps-side-btn ${side === "BUY" ? "is-zenith" : ""}`}
          aria-pressed={side === "BUY"}
          aria-label={isFundingSwap ? "Pay Fixed APR" : "Long"}
          onClick={() => onChangeSide("BUY")}
        >
          {isFundingSwap ? "Pay Fixed" : "Long"}
        </button>
        <button
          type="button"
          className={`perps-side-btn ${side === "SELL" ? "is-nadir" : ""}`}
          aria-pressed={side === "SELL"}
          aria-label={isFundingSwap ? "Receive Fixed APR" : "Short"}
          onClick={() => onChangeSide("SELL")}
        >
          {isFundingSwap ? "Receive Fixed" : "Short"}
        </button>
      </div>

      {/* Sub-mode Switch on Order Tab: Market · Limit (· Oracle Peg when allowed on-chain) */}
      {tab === "order" && (
        <div className="perps-submode-row" role="tablist" aria-label="Order execution type">
          {(oraclePegDisabled
            ? (["market", "limit"] as const)
            : (["market", "limit", "pegged"] as const)
          ).map((m) => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={subMode === m}
              className={`perps-submode-btn ${subMode === m ? "is-active" : ""}`}
              onClick={() => setSubMode(m)}
            >
              {m === "market" ? "Market" : m === "limit" ? "Limit" : "Oracle Peg"}
            </button>
          ))}
        </div>
      )}

      {/* Market Protective Slippage Preview OR Limit/Oracle Peg Price (or APR %) Input */}
      {tab === "order" && subMode === "market" ? (
        <div className="perps-slippage-strip">
          <span className="label-meta">
            {side === "BUY" ? "Max Slippage (+2%)" : "Max Slippage (\u22122%)"}
          </span>
          <span className="num num-cond tone-secondary">
            {protectiveMarketPrice > 0
              ? isFundingSwap
                ? `${parUsdToAprPct(protectiveMarketPrice, fundingParUsd, fundingAprUnitUsd).toFixed(1)}% APR`
                : formatPrice(BigInt(Math.round(protectiveMarketPrice * 1_000_000)), tickUnit, false)
              : "Syncing"}
          </span>
        </div>
      ) : (
        <div className="perps-field">
          <div className="perps-field-head">
            <span>
              {isFundingSwap
                ? subMode === "pegged"
                  ? side === "BUY"
                    ? "Max Rate (APR)"
                    : "Min Rate (APR)"
                  : "Fixed rate (APR)"
                : subMode === "pegged"
                  ? side === "BUY"
                    ? "Max Price"
                    : "Min Price"
                  : "Limit price"}
            </span>
            <button
              type="button"
              className="perps-inline-link num num-cond"
              aria-label="Fill mark rate"
              onClick={() => {
                if (markDisplay > 0) {
                  if (isFundingSwap) {
                    const markApr = parUsdToAprPct(markDisplay, fundingParUsd, fundingAprUnitUsd);
                    setAprInput(markApr.toFixed(2));
                    onChangePriceInput(
                      aprPctToParUsd(markApr, fundingParUsd, fundingAprUnitUsd).toFixed(priceDecimals)
                    );
                  } else {
                    onChangePriceInput(markDisplay.toFixed(priceDecimals));
                  }
                }
              }}
            >
              Mark{" "}
              {markDisplay > 0
                ? isFundingSwap
                  ? `${parUsdToAprPct(markDisplay, fundingParUsd, fundingAprUnitUsd).toFixed(1)}%`
                  : formatPrice(BigInt(Math.round(markDisplay * 1_000_000)), tickUnit, false)
                : "Syncing"}
            </button>
          </div>
          <div className="input-box">
            {isFundingSwap ? (
              <>
                <input
                  type="number"
                  className="num"
                  step="0.1"
                  aria-label={
                    subMode === "pegged"
                      ? side === "BUY"
                        ? "Max rate APR percent"
                        : "Min rate APR percent"
                      : "Fixed rate APR percent"
                  }
                  value={aprInput}
                  onChange={(e) => {
                    const nextStr = e.target.value;
                    aprEditedByUserRef.current = true;
                    setAprInput(nextStr);
                    const parsed = Number(nextStr);
                    if (nextStr.trim() === "") {
                      onChangePriceInput("");
                    } else if (Number.isFinite(parsed)) {
                      const parUsdVal = Math.max(
                        0.01,
                        aprPctToParUsd(parsed, fundingParUsd, fundingAprUnitUsd)
                      );
                      onChangePriceInput(parUsdVal.toFixed(priceDecimals));
                    }
                  }}
                  placeholder="0.00"
                />
                <span className="perps-input-suffix">APR %</span>
              </>
            ) : (
              <>
                <input
                  type="number"
                  className="num"
                  step={String(Math.pow(10, -priceDecimals))}
                  aria-label={
                    subMode === "pegged"
                      ? side === "BUY"
                        ? "Max Price"
                        : "Min Price"
                      : "Limit price"
                  }
                  value={priceInput}
                  onChange={(e) => onChangePriceInput(e.target.value)}
                  placeholder={markDisplay > 0 ? markDisplay.toFixed(priceDecimals) : "0.00"}
                />
                <span className="perps-input-suffix">USDC</span>
              </>
            )}
          </div>
        </div>
      )}

      {/* Funding Rate Swap 2-Cell CAD Readout (Fixed APR | Avg APR) */}
      {tab === "order" && isFundingSwap && fundingMetrics && (
        <div className="perps-funding-cad" aria-label="Funding rate swap metrics">
          <div className="perps-funding-cad-grid">
            <div className="perps-funding-cad-cell">
              <span className="label-meta">Fixed APR</span>
              <span className="perps-funding-cad-val num num-cond">
                {`${fundingMetrics.impliedAprPct >= 0 ? "+" : MINUS}${Math.abs(
                  fundingMetrics.impliedAprPct
                ).toFixed(1)}%`}
              </span>
            </div>
            <div className="perps-funding-cad-cell">
              <span className="label-meta">Avg APR</span>
              <span className="perps-funding-cad-val num num-cond tone-secondary">
                {`${fundingMetrics.emaAprPct >= 0 ? "+" : MINUS}${Math.abs(
                  fundingMetrics.emaAprPct
                ).toFixed(1)}%`}
              </span>
            </div>
          </div>
          <div className="perps-funding-cad-foot">
            <span className="num num-cond">
              {`\u00B1$${(fundingMetrics.dv01UsdPerBp * 100).toFixed(2)} per 1%`}
            </span>
            <span
              className={`perps-funding-gate ${fundingMetrics.depthGateMet ? "is-ok" : ""}`}
              title={`Oracle liquidity threshold $${Math.round(fundingMetrics.depthGateUsd).toLocaleString("en-US")}`}
            >
              {fundingMetrics.depthGateMet ? "Oracle Liquidity OK" : "Low Oracle Liquidity"}
            </span>
          </div>
        </div>
      )}

      {/* Oracle Peg Offset + Live Effective Price Preview */}
      {tab === "order" && subMode === "pegged" && (
        <div className="perps-field">
          <div className="perps-field-head">
            <span>Oracle offset</span>
            <span className="num num-cond">
              {pegOffsetBps >= 0 ? `+${pegOffsetBps}` : pegOffsetBps} ticks
            </span>
          </div>
          <div className="input-box">
            <input
              type="number"
              className="num"
              min={-120}
              max={120}
              step={1}
              aria-label="Oracle offset ticks"
              value={pegOffsetBps}
              onChange={(e) =>
                setPegOffsetBps(
                  Math.max(-120, Math.min(120, Math.trunc(Number(e.target.value) || 0)))
                )
              }
            />
            <span className="perps-input-suffix">TICKS</span>
          </div>
          <div className="perps-pegged-preview num num-cond" aria-live="polite">
            <span>
              {peggedEffectiveUsd > 0
                ? isFundingSwap
                  ? `Effective: ${parUsdToAprPct(
                      peggedEffectiveUsd,
                      fundingParUsd,
                      fundingAprUnitUsd
                    ).toFixed(2)}% APR`
                  : `Effective: ${formatPrice(
                      BigInt(Math.round(peggedEffectiveUsd * 1_000_000)),
                      tickUnit,
                      false
                    )}`
                : "Effective: Syncing"}
            </span>
            <span className="tone-muted">
              {`(index ${pegOffsetBps >= 0 ? "+" : MINUS} ${Math.abs(pegOffsetBps)} \u00D7 $${tickUsd.toFixed(
                priceDecimals
              )})`}
            </span>
          </div>
        </div>
      )}

      {/* Retail-Only Quote Toggle on Limit AND Oracle Peg */}
      {tab === "order" && (subMode === "limit" || subMode === "pegged") && (
        <div className="perps-rpi-row">
          <span className="perps-rpi-label">
            <ShieldCheck size={14} className="tone-o1" aria-hidden="true" />
            <span>Retail-Only Quote (Post-Only)</span>
          </span>
          <button
            type="button"
            className={`btn btn-xs ${isRpi ? "perps-rpi-on" : "btn-ghost"}`}
            aria-pressed={isRpi}
            aria-label="Toggle Retail-Only Quote (Post-Only)"
            onClick={() => setIsRpi((prev) => !prev)}
          >
            {isRpi ? "Enabled" : "Off"}
          </button>
        </div>
      )}

      {/* 44px Size / Bundles Input + Quick Presets */}
      <div className="perps-field">
        <div className="perps-field-head">
          <span>{tab === "hedge" ? "Bundles" : "Size"}</span>
          <span className="num num-cond tone-secondary">
            {tab === "hedge" && partnerMarket
              ? `${formatLots(numericLots * BigInt(pairDraft.ratioA))} + ${formatLots(
                  numericLots * BigInt(pairDraft.ratioB)
                )}`
              : market
                ? formatUsd(notionalMicro)
                : "Syncing"}
          </span>
        </div>
        <div className="input-box">
          <input
            type="number"
            className="num"
            min={1}
            step={1}
            aria-label={tab === "hedge" ? "Bundles" : "Size in contracts"}
            value={lotsInput}
            onChange={(e) => setLotsInput(e.target.value)}
          />
          <span className="perps-input-suffix">{tab === "hedge" ? "PAIR" : "CONT"}</span>
        </div>
        {tab === "order" && (
          <div className="perps-presets-row" role="group" aria-label="USD size presets">
            {([25, 100, 500] as const).map((usd) => (
              <button
                key={usd}
                type="button"
                className="perps-preset-btn num"
                onClick={() => applyUsdPreset(usd)}
              >
                {`$${usd}`}
              </button>
            ))}
            <button type="button" className="perps-preset-btn" onClick={applyMaxPreset}>
              Max
            </button>
          </div>
        )}
      </div>

      {/* 1x–10x Leverage Sizing Slider on Order Tab */}
      {tab === "order" && (
        <div className="perps-field">
          <div className="perps-field-head">
            <span>Target leverage</span>
            <span className="num tone-noon">{`${leverageSliderX}\u00D7`}</span>
          </div>
          <input
            type="range"
            className="perps-range-slider"
            aria-label="Target leverage"
            min={1}
            max={10}
            step={1}
            value={leverageSliderX}
            onChange={(e) => applyLeverageSize(Number(e.target.value))}
          />
        </div>
      )}

      {/* Atomic Hedge 2-Leg Combo Panel (0x46) */}
      {tab === "hedge" && market && (
        <AtomicPairLegB
          primaryMarket={market}
          allMarkets={allMarkets}
          draft={pairDraft}
          onChange={setPairDraft}
          onClose={() => setTab("order")}
          primarySide={side}
          primaryIsNo={false}
          bundles={numericLots}
          togetherMicro={spanCompare?.togetherMicro ?? null}
          separatelyMicro={spanCompare?.separatelyMicro ?? null}
          savedMicro={spanCompare?.savedMicro ?? null}
          extraMarketCount={extraMarketsCount}
          xrayMode={isXray}
        />
      )}

      {/* Collapsible Cross-Margin & SPAN Risk Accordion (COLLAPSED pill capsule by default!) */}
      <div className={`perps-risk-accordion ${riskOpen ? "is-open" : "is-collapsed"}`}>
        <button
          type="button"
          className="perps-risk-trigger perps-risk-toggle"
          aria-expanded={riskOpen}
          onClick={() => setRiskOpen((prev) => !prev)}
        >
          <span className="perps-risk-summary-wrap">
            {!isPairMode && spanCompare && spanCompare.savedMicro > 0n ? (
              <>
                <span className="perps-risk-save-tag num num-cond">
                  {`Saves ${formatUsd(spanCompare.savedMicro, false, 0)}`}
                </span>
                <span className="perps-risk-summary num num-cond">
                  {`\u00B7 Safety ${riskHealthStr}`}
                </span>
              </>
            ) : (
              <span className="perps-risk-summary num num-cond">{riskSummaryLine}</span>
            )}
          </span>
          <ChevronDown
            size={15}
            className={`perps-risk-caret ${riskOpen ? "is-open" : ""}`}
            aria-hidden="true"
          />
        </button>

        {riskOpen && (
          <div className="perps-risk-body" aria-label="Cross-margin and SPAN risk details">
            {spanCompare ? (
              <>
                <div className="perps-cad-wrap">
                  <SpanStressCurveSvg
                    compact
                    nodes={buildCrossMarginPreviewNodes({
                      separateUsd: Number(spanCompare.separatelyMicro) / 1_000_000,
                      togetherUsd: Number(spanCompare.togetherMicro) / 1_000_000,
                      savedUsd: Number(spanCompare.savedMicro) / 1_000_000,
                      legALabel: market?.symbol ?? "PERP",
                      legBLabel: "Portfolio Offset",
                    })}
                    initialMarginMicro={spanCompare.togetherMicro}
                    maintMarginMicro={(spanCompare.togetherMicro * 65n) / 100n}
                    crossMarginSavedMicro={spanCompare.savedMicro}
                    groupLabel={`${market?.symbol ?? "PERP"} Risk Curve`}
                  />
                </div>
                <div className="perps-kv-row">
                  <span className="label-meta">Margin together</span>
                  <Num value={formatUsd(spanCompare.togetherMicro)} condensed />
                </div>
                <div className="perps-kv-row">
                  <span className="label-meta">Separately</span>
                  <Num value={formatUsd(spanCompare.separatelyMicro)} tone="muted" condensed />
                </div>
                {spanCompare.savedMicro > 0n && (
                  <div className="perps-kv-row">
                    <span className="label-meta">Cross-margin offset</span>
                    <Num
                      value={`Saves ${formatUsd(spanCompare.savedMicro)}`}
                      tone="up"
                      condensed
                    />
                  </div>
                )}
                <div className="perps-kv-row">
                  <span className="label-meta">Margin Safety</span>
                  <Num
                    value={
                      spanCompare.preHealthBps !== spanCompare.postHealthBps
                        ? `${formatHealthMultiple(spanCompare.preHealthBps)} \u2192 ${formatHealthMultiple(
                            spanCompare.postHealthBps
                          )}`
                        : formatHealthMultiple(spanCompare.postHealthBps)
                    }
                    tone={spanCompare.postHealthBps < 13_500 ? "down" : "up"}
                    condensed
                  />
                </div>
              </>
            ) : (
              <div className="perps-kv-row">
                <span className="label-meta">Margin preview</span>
                <span className="label-meta">Syncing</span>
              </div>
            )}

            {estLiqPriceMicro !== null && estLiqPriceMicro > 0n && (
              <div className="perps-kv-row">
                <span className="label-meta">Est. Liq Price</span>
                <Num value={formatPrice(estLiqPriceMicro, tickUnit, false)} tone="down" condensed />
              </div>
            )}

            {liveCooldownRemS > 0 && (
              <div className="perps-kv-row">
                <span className="label-meta">Volatility Cooldown</span>
                <Num
                  value={`1.35\u00D7 Margin \u00B7 ${formatCooldownMmSs(liveCooldownRemS)}`}
                  className="tone-warn"
                  condensed
                />
              </div>
            )}

            {sweepPreview && tab === "order" && subMode === "market" && (
              <>
                <div className="perps-kv-row">
                  <span className="label-meta">Estimated fill</span>
                  <Num value={`${formatLots(sweepPreview.totalFilledLots)} Contracts`} condensed />
                </div>
                <div className="perps-kv-row">
                  <span className="label-meta">Est. fee</span>
                  <Num value={formatUsd(sweepPreview.estimatedFeeMicro)} tone="secondary" condensed />
                </div>
              </>
            )}
          </div>
        )}
      </div>

      {/* Kernel Dry-Run Simulation Rejection Notice */}
      {simPreview && !simPreview.ok && simPreview.errorMessage && (
        <div className="perps-alert-line" role="alert">
          {`Preview rejected: ${simPreview.errorMessage}`}
        </div>
      )}

      {/* 48px Primary CTA */}
      <button
        type="button"
        className={`btn btn-lg perps-submit-btn ${
          tab === "hedge" ? "btn-noon" : side === "BUY" ? "btn-zenith" : "btn-nadir"
        }`}
        disabled={!canSubmit}
        onClick={() => {
          if (!requiresHold) {
            setConfirmSheetOpen(true);
          }
        }}
        onPointerDown={() => {
          if (requiresHold) beginHold();
        }}
        onPointerUp={cancelHold}
        onPointerLeave={cancelHold}
        onPointerCancel={cancelHold}
        onKeyDown={(e) => {
          if (requiresHold && (e.key === "Enter" || e.key === " ") && !e.repeat) {
            e.preventDefault();
            beginHold();
          }
        }}
        onKeyUp={(e) => {
          if (requiresHold && (e.key === "Enter" || e.key === " ")) {
            cancelHold();
          }
        }}
      >
        {requiresHold && holdPct > 0 && (
          <progress
            className="perps-hold-progress"
            max={100}
            value={Math.round(holdPct)}
            aria-hidden="true"
          />
        )}
        <span className="perps-submit-label">{actionLabel}</span>
      </button>

      {/* Account Available + Honest JitoSOL Collateral Readout */}
      <div className="perps-account-strip">
        <button
          type="button"
          className="perps-inline-link num num-cond"
          onClick={onOpenCollateral}
        >
          {walletConnected ? `Available ${formatUsd(usdcBalanceMicro)}` : "Deposit / Faucet"}
        </button>
        {jitoStrip.source === "onchain-accrual" && jitoStrip.apyText ? (
          <span className="perps-jito-inline">
            <span className="num num-cond">{jitoStrip.apyText}</span>
            <span className="chip">JitoSOL APY</span>
          </span>
        ) : (
          <span className="label-meta perps-account-jito" title={jitoStrip.text}>
            {jitoStrip.text}
          </span>
        )}
      </div>

      {/* Depth-3 X-Ray Telemetry */}
      {isXray && (
        <div className="perps-xray-block mono">
          {activeOpcodeXray}
          {spanCompare?.kernelVerified ? " \u00B7 simArena verified" : " \u00B7 SDK SPAN preview"}
        </div>
      )}
    </div>
  );

  return (
    <>
      {/* Desktop Sticky Ticket (<= 550px Market / <= 584px Limit at 1280x800) */}
      <aside className="perps-ticket-panel" aria-label="Perpetual order ticket">
        {renderTicketBody()}
      </aside>

      {/* Mobile <= 1024px Sticky Bottom Long/Short Bar + Radix 85dvh Bottom-Sheet */}
      <div className="perps-mobile-bar" role="group" aria-label="Quick mobile trade">
        <button
          type="button"
          className="btn btn-lg btn-zenith"
          onClick={() => {
            onChangeSide("BUY");
            setTab("order");
            setMobileSheetOpen(true);
          }}
        >
          {isFundingSwap ? "Pay Fixed" : `Long ${market?.symbol ?? ""}`}
        </button>
        <button
          type="button"
          className="btn btn-lg btn-nadir"
          onClick={() => {
            onChangeSide("SELL");
            setTab("order");
            setMobileSheetOpen(true);
          }}
        >
          {isFundingSwap ? "Receive Fixed" : `Short ${market?.symbol ?? ""}`}
        </button>
      </div>

      <Dialog.Root open={mobileSheetOpen} onOpenChange={setMobileSheetOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="perps-sheet-overlay" />
          <Dialog.Content
            className="perps-sheet-content"
            aria-label="Order ticket drawer"
            aria-describedby={undefined}
          >
            <div className="perps-sheet-head">
              <Dialog.Title className="perps-sheet-title">
                {market?.symbol ?? "Order Ticket"}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="btn btn-icon btn-ghost" aria-label="Close ticket">
                  <X size={16} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            <div className="perps-sheet-scroll">{renderTicketBody()}</div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Cobalt Pulse Execution Sheet Confirmation (Perps & 0x46 Atomic Pairs) */}
      <ExecutionSheet
        open={confirmSheetOpen}
        onClose={() => setConfirmSheetOpen(false)}
        pillar="perps"
        badge={
          isXray
            ? tab === "hedge"
              ? "0x46 AtomicPairFlow"
              : activeOpcodeXray
            : tab === "hedge"
              ? "Atomic 2-Leg Hedge"
              : isFundingSwap
                ? "Funding Rate Swap"
                : market?.symbol ?? "Perp Order"
        }
        title={
          tab === "hedge"
            ? `Pair ${market?.symbol ?? "Perp"} + ${partnerMarket?.symbol ?? "Event"}`
            : `${side === "BUY" ? (isFundingSwap ? "Pay Fixed" : "Long") : isFundingSwap ? "Receive Fixed" : "Short"} ${market?.symbol ?? "PERP"}`
        }
        subtitle={
          tab === "hedge"
            ? "Both legs execute atomically in one cross-margined transaction so partial hedge risk never remains open."
            : subMode === "market"
              ? "Immediate execution against unified orderbook and AMM liquidity with ±2% slippage protection."
              : subMode === "pegged"
                ? "Post-only maker quote that tracks the live Pyth Lazer index price automatically."
                : "Resting limit order on the zero-copy Solana orderbook."
        }
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost perps-sheet-cancel"
              onClick={() => setConfirmSheetOpen(false)}
              disabled={submitting}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn-sheet-primary"
              disabled={!canSubmit || submitting}
              onClick={() => void executeOrder()}
            >
              {submitting ? "Executing..." : `Confirm ${actionLabel}`}
            </button>
          </>
        }
      >
        <div className="perps-sheet-ledger">
          <div className="perps-sheet-kv">
            <span>Size</span>
            <span className="num">
              {tab === "hedge" && partnerMarket
                ? `${formatLots(numericLots * BigInt(pairDraft.ratioA))} ${market?.symbol} + ${formatLots(numericLots * BigInt(pairDraft.ratioB))} ${partnerMarket.symbol}`
                : `${formatLots(numericLots)} Contracts · ${formatUsd(notionalMicro)}`}
            </span>
          </div>
          <div className="perps-sheet-kv">
            <span>{subMode === "market" ? "Protective Price" : "Limit / Peg Price"}</span>
            <span className="num">
              {subMode === "market"
                ? formatPrice(BigInt(Math.round(protectiveMarketPrice * 1_000_000)), tickUnit, false)
                : subMode === "pegged"
                  ? formatPrice(BigInt(Math.round(peggedEffectiveUsd * 1_000_000)), tickUnit, false)
                  : formatPrice(BigInt(Math.round(entryPriceValue * 1_000_000)), tickUnit, false)}
            </span>
          </div>
          {spanCompare && (
            <>
              <div className="perps-sheet-kv">
                <span>Margin Required (Cross-Margin)</span>
                <span className="num">
                  {formatUsd(spanCompare.togetherMicro)}
                  {spanCompare.savedMicro > 0n ? ` (Saves ${formatUsd(spanCompare.savedMicro)})` : ""}
                </span>
              </div>
              <div className="perps-sheet-kv">
                <span>Post-Trade Safety</span>
                <span className="num">{riskHealthStr}</span>
              </div>
            </>
          )}
          {isDesk && sweepPreview && tab === "order" && subMode === "market" && (
            <div className="perps-sheet-kv">
              <span>Estimated Fill / Fee</span>
              <span className="num">
                {`${formatLots(sweepPreview.totalFilledLots)} lots · ${formatUsd(sweepPreview.estimatedFeeMicro)}`}
              </span>
            </div>
          )}
          {isXray && market && (
            <div className="perps-sheet-xray mono">
              {`${activeOpcodeXray} · MarketState 1,024 B · MarginAccount 1,280 B · PDA ${market.pubkey.slice(0, 12)}…`}
            </div>
          )}
        </div>
      </ExecutionSheet>
    </>
  );
};
