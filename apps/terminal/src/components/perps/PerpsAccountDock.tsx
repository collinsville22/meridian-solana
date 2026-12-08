import React, { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Plus, RefreshCw, Wallet, X } from "lucide-react";
import type { TradeFillDto, UserRestingOrderDto } from "@meridian/sdk/api-types";
import type { GlobalConfigAccount } from "@meridian/sdk/codecs";
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ActivityEventDto, ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { computeGraduationProgress } from "../../engine/microSlabActions";
import { telemetryStore, type FillTapeEntry } from "../../engine/telemetryStore";
import { isPerpsNoiseActivity, isSlotSyncHeartbeat } from "../../utils/activityFilter";
import {
  EM_DASH,
  formatBpsPct,
  formatClockHms,
  formatCompactNumber,
  formatCompactUsd,
  formatHourlyFunding,
  formatLots,
  formatPrice,
  formatUsd,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket } from "../../utils/routes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import { EventEmblem } from "../brand/EventEmblem";
import { MarketCommunityHub } from "../shared/MarketCommunityHub";
import { SegmentedControl } from "../shared/SegmentedControl";
import { Num } from "../ui/Num";
import { formatJitoSolCollateralStrip } from "../composer/composerHelpers";

const INSTRUMENT_BINARY_OUTCOME = 1;
const LEVERAGE_MODE_TRANCHED_COLLAR = 1;

export type AccountDockTab = "positions" | "orders" | "history" | "balances" | "pulse" | "community";
export type PerpsPulseView = "graduating" | "tape" | "movers";

export interface PerpsAccountDockProps {
  markets: readonly ExtendedMarketDto[];
  activeMarket?: ExtendedMarketDto | null;
  gatewayUrl?: string;
  ownerPubkey?: string | null;
  margin: ExtendedMarginResponse | null;
  globalConfig?: GlobalConfigAccount | null;
  ownOrders: readonly UserRestingOrderDto[];
  fills: readonly TradeFillDto[];
  activityEvents?: readonly ActivityEventDto[];
  submitting: boolean;
  xrayMode?: boolean;
  crossMarginTogetherMicro?: bigint | null;
  crossMarginSeparateMicro?: bigint | null;
  defaultTab?: AccountDockTab;
  defaultPulseView?: PerpsPulseView;
  onSelectMarket: (marketId: number) => void;
  onClosePosition?: (marketId: number, currentBaseLots: bigint) => Promise<void> | void;
  onCancelOrder: (order: UserRestingOrderDto) => Promise<void>;
  onReduceOrderQty: (order: UserRestingOrderDto, newQtyLots: bigint) => Promise<void>;
  onReplaceQuotes?: () => Promise<void>;
  onOpenCollateral?: () => void;
  onManageMicroSlab?: (
    marketId: number,
    action: ManageMicroSlabArgs["action"],
    opts?: {
      amountMicroUsdc?: bigint;
      primaryMargin?: string;
      victimMargin?: string;
      sourceMarketId?: number;
      anchorMarketId?: number;
      linkedEventMarketId?: number;
    }
  ) => Promise<void> | void;
  onOpenCreateMarket?: (world?: "predict" | "perps" | "all") => void;
  onSettleContingentPerp?: (
    marketId: number | string,
    eventMarketId?: number,
    targetPerpMarketId?: number
  ) => Promise<void> | void;
}

interface PerpsTapeRow {
  id: string;
  tsMs: number;
  slot: number;
  marketId: number;
  market: ExtendedMarketDto;
  actionText: string;
  sideLabel: string;
  tone: "up" | "down" | "neutral";
  priceText: string;
  sizeText: string;
  routeLabel: string;
  routeTone: "default" | "accent" | "danger";
  driftText: string;
}

function isFillTapeEntry(item: TradeFillDto | FillTapeEntry): item is FillTapeEntry {
  return "routeTag" in item;
}

function formatLamportsSol(lamports: bigint): string {
  const sol = Number(lamports) / 1_000_000_000;
  if (!Number.isFinite(sol) || sol <= 0) return "0.0000";
  return sol.toLocaleString("en-US", {
    minimumFractionDigits: 4,
    maximumFractionDigits: 4,
  });
}

function formatUsdShort(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) {
    const k = usd / 1_000;
    return `$${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return usd < 10 ? `$${usd.toFixed(2)}` : `$${Math.round(usd).toLocaleString("en-US")}`;
}

function perpsCompactKindTag(m: ExtendedMarketDto): string {
  if (m.fundingRate || m.equation?.eqOp === 5) return "FUNDING";
  if (m.equation && m.equation.eqOp >= 1 && m.equation.eqOp <= 4) return "FORMULA";
  return "PERP";
}

function formatDriftMicro(driftMicroUsdc: string | undefined): string {
  if (!driftMicroUsdc || driftMicroUsdc === "0") {
    return "0 \u00B5USDC";
  }
  return `${driftMicroUsdc} \u00B5USDC`;
}

function getBlockedChipLabel(
  m: ExtendedMarketDto,
  blockedReason: string | null
): string | null {
  if (!blockedReason || blockedReason.startsWith("Needs ")) return null;
  if (m.microSlab?.windDown) return "Wind-Down";
  if ((m.anomalyCooldown?.liveCooldownRemS ?? 0) > 0) return "Cooldown";
  if (safeBigInt(m.microSlab?.uncoveredLossMicro, 0n) > 0n) return "Bad Debt";
  if (blockedReason.includes("slashed")) return "Slashed";
  if (blockedReason.includes("reclaimed")) return "Reclaimed";
  return "Paused";
}

/**
 * MERIDIAN V3/V7.4 Full-Width Scrollable Perps Account Dock (`min-height: 360px`, spacious `48px` rows).
 * Tabs: `Positions` · `Open Orders` · `Trade History` · `Balances` · `Market Pulse`
 * (`Graduating Soon` · `Live Perps Tape` · `Funding & Movers`).
 */
export const PerpsAccountDock: React.FC<PerpsAccountDockProps> = ({
  markets,
  activeMarket = null,
  gatewayUrl = "",
  ownerPubkey = null,
  margin,
  globalConfig = null,
  ownOrders,
  fills,
  activityEvents = [],
  submitting,
  xrayMode: xrayModeProp = false,
  crossMarginTogetherMicro = null,
  crossMarginSeparateMicro = null,
  defaultTab = "positions",
  defaultPulseView = "graduating",
  onSelectMarket,
  onClosePosition,
  onCancelOrder,
  onReduceOrderQty,
  onReplaceQuotes,
  onOpenCollateral,
  onManageMicroSlab,
  onOpenCreateMarket,
  onSettleContingentPerp,
}) => {
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const xrayMode = depthRail.hasProvider ? depthRail.isXray : xrayModeProp;
  const [tab, setTab] = useState<AccountDockTab>(defaultTab);
  const [pulseView, setPulseView] = useState<PerpsPulseView>(defaultPulseView);
  const [tapeTick, setTapeTick] = useState(0);
  const [reduceInputs, setReduceInputs] = useState<Record<string, string>>({});

  const perpMarkets = useMemo(() => markets.filter(isPerpsMarket), [markets]);
  const perpMarketMap = useMemo(() => {
    const map = new Map<number, ExtendedMarketDto>();
    for (const m of perpMarkets) {
      map.set(m.marketId, m);
    }
    return map;
  }, [perpMarkets]);

  // 150ms-throttled fill listener ONLY while Live Perps Tape is active (0% idle CPU)
  useEffect(() => {
    if (tab !== "pulse" || pulseView !== "tape") return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = telemetryStore.registerFillListener((marketId) => {
      if (!perpMarketMap.has(marketId)) return;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        setTapeTick((n) => n + 1);
      }, 150);
    });
    return () => {
      unsubscribe();
      if (timer !== null) clearTimeout(timer);
    };
  }, [tab, pulseView, perpMarketMap]);

  const graduatingPerps = useMemo(() => {
    const rows = perpMarkets
      .map((market) => ({
        market,
        prog: computeGraduationProgress(market, globalConfig),
      }))
      .filter((item) => item.prog.eligibleForGraduation);

    rows.sort((a, b) => {
      if (a.prog.readyToGraduate !== b.prog.readyToGraduate) {
        return a.prog.readyToGraduate ? -1 : 1;
      }
      if (b.prog.overallPct !== a.prog.overallPct) {
        return b.prog.overallPct - a.prog.overallPct;
      }
      if (b.prog.checkpointPct !== a.prog.checkpointPct) {
        return b.prog.checkpointPct - a.prog.checkpointPct;
      }
      if (b.prog.feePct !== a.prog.feePct) {
        return b.prog.feePct - a.prog.feePct;
      }
      return a.market.marketId - b.market.marketId;
    });
    return rows;
  }, [perpMarkets, globalConfig]);

  const moversPerps = useMemo(() => {
    const list = perpMarkets.map((market) => {
      const deltaBps =
        market.change24hBps !== undefined && market.change24hBps !== null && Number.isFinite(market.change24hBps)
          ? market.change24hBps
          : market.sessionChangeBps !== undefined &&
              market.sessionChangeBps !== null &&
              Number.isFinite(market.sessionChangeBps)
            ? market.sessionChangeBps
            : null;
      const oiLots = safeBigInt(market.openInterestLots, 0n);
      return { market, deltaBps, oiLots };
    });

    list.sort((a, b) => {
      const aHas = a.deltaBps !== null;
      const bHas = b.deltaBps !== null;
      if (aHas !== bHas) return aHas ? -1 : 1;
      if (aHas && bHas) {
        const diff = Math.abs(b.deltaBps!) - Math.abs(a.deltaBps!);
        if (diff !== 0) return diff;
      }
      if (b.oiLots !== a.oiLots) return b.oiLots > a.oiLots ? 1 : -1;
      return a.market.marketId - b.market.marketId;
    });
    return list;
  }, [perpMarkets]);

  const livePerpsTape = useMemo<PerpsTapeRow[]>(() => {
    if (tab !== "pulse" || pulseView !== "tape") return [];
    void tapeTick;
    const collected: PerpsTapeRow[] = [];
    const seenIds = new Set<string>();

    // 1. Real Perps fills from props + telemetryStore across all perp markets
    const combinedFills: Array<TradeFillDto | FillTapeEntry> = [];
    for (const f of fills) {
      if (f.outcome === "PERP" && perpMarketMap.has(f.marketId)) {
        combinedFills.push(f);
      }
    }
    for (const m of perpMarkets) {
      const snap = telemetryStore.getMarketSnapshot(m.marketId);
      if (snap && snap.fills.length > 0) {
        for (const f of snap.fills) {
          if (f.outcome === "PERP") combinedFills.push(f);
        }
      }
    }

    for (const f of combinedFills) {
      const m = perpMarketMap.get(f.marketId);
      if (!m) continue;
      const isTapeEntry = isFillTapeEntry(f);
      const isBuy = isTapeEntry ? f.side === "BUY" : f.side === "buy";
      const sideKey = isBuy ? "buy" : "sell";
      const priceMicro = isTapeEntry
        ? BigInt(Math.max(0, Math.round(f.priceDisplay * 1_000_000)))
        : safeBigInt(f.priceMicro, 0n);
      const lotsBig = isTapeEntry
        ? BigInt(Math.max(0, Math.round(f.lots)))
        : safeBigInt(f.lots, 0n);
      const id = `fill:${f.marketId}-${f.slot}-${f.tsMs}-${sideKey}-${priceMicro.toString()}-${lotsBig.toString()}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const isRpi = isTapeEntry
        ? Boolean(f.isRpi)
        : "isRpi" in f && typeof (f as { isRpi?: boolean }).isRpi === "boolean"
          ? Boolean((f as { isRpi?: boolean }).isRpi)
          : false;
      const matchKind = isTapeEntry ? f.routeTag : f.matchKind;
      const routeLabel = isRpi
        ? xrayMode
          ? "RPI"
          : "Retail"
        : matchKind === "TAIL_LIQ"
          ? xrayMode
            ? "TAIL_LIQ"
            : "Floor Stop"
          : matchKind === "PM_AMM"
            ? "AMM"
            : xrayMode
              ? "CLOB"
              : "Book";
      const routeTone: "default" | "accent" | "danger" =
        matchKind === "TAIL_LIQ" ? "danger" : isRpi || matchKind === "PM_AMM" ? "accent" : "default";

      let priceText = "Syncing";
      if (m.fundingRate) {
        priceText =
          !m.fundingRate.initialized && m.fundingRate.impliedAprBps === 0
            ? "Syncing"
            : formatBpsPct(m.fundingRate.impliedAprBps, true, 1);
      } else if (priceMicro > 0n) {
        priceText = formatPrice(priceMicro, m.tickSizeMicroUsdc ?? 10_000, false);
      }

      collected.push({
        id,
        tsMs: f.tsMs,
        slot: f.slot,
        marketId: m.marketId,
        market: m,
        actionText: isBuy ? "Long Fill" : "Short Fill",
        sideLabel: isBuy ? "Buy" : "Sell",
        tone: isBuy ? "up" : "down",
        priceText,
        sizeText: lotsBig > 0n ? formatLots(lotsBig) : "1",
        routeLabel,
        routeTone,
        driftText: "0 \u00B5USDC",
      });
    }

    // 2. Perps protocol activity events (slot syncs & requote churn gated strictly to xrayMode)
    for (const ev of activityEvents) {
      const m = perpMarketMap.get(ev.marketId);
      if (!m) continue;
      if (!xrayMode && isPerpsNoiseActivity(ev)) continue;

      const id = `act:${ev.seq}-${ev.slot}-${ev.marketId}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const op = (ev.opcodeHex || "").trim().toLowerCase();
      const act = (ev.actionName || "").trim().toLowerCase();
      const isLaunch =
        op === "0x01" || act === "devnetmarketdiscovered" || act === "initmarketandslab";
      const isSync = isSlotSyncHeartbeat(ev);
      const summaryLower = (ev.summary || "").toLowerCase();

      const routeLabel = isLaunch
        ? xrayMode
          ? "0x01"
          : "Launch"
        : isSync
          ? xrayMode
            ? "0x02"
            : "Slot Sync"
          : op === "0x47"
            ? xrayMode
              ? "0x47"
              : "Micro-Slab"
            : op === "0x46"
              ? xrayMode
                ? "0x46"
                : "Hedge"
              : op === "0x20"
                ? xrayMode
                  ? "0x20"
                  : "Liq"
                : op === "0x40"
                  ? xrayMode
                    ? "0x40"
                    : "Trade"
                  : xrayMode
                    ? ev.opcodeHex || "TX"
                    : "Protocol";

      const routeTone: "default" | "accent" | "danger" =
        op === "0x20" ? "danger" : isLaunch || op === "0x47" || op === "0x46" ? "accent" : "default";

      const tone: "up" | "down" | "neutral" =
        op === "0x20" || summaryLower.includes("sell") || summaryLower.includes("short")
          ? "down"
          : isLaunch ||
              summaryLower.includes("buy") ||
              summaryLower.includes("long") ||
              summaryLower.includes("graduat")
            ? "up"
            : "neutral";

      collected.push({
        id,
        tsMs: ev.tsMs,
        slot: ev.slot,
        marketId: m.marketId,
        market: m,
        actionText: isLaunch && !xrayMode ? "New perp listed" : ev.summary || ev.actionName,
        sideLabel: routeLabel,
        tone,
        priceText: "On-chain",
        sizeText: "Event",
        routeLabel,
        routeTone,
        driftText: formatDriftMicro(ev.driftMicroUsdc),
      });
    }

    collected.sort((a, b) => b.tsMs - a.tsMs || b.slot - a.slot);
    return collected.slice(0, 40);
  }, [tab, pulseView, tapeTick, fills, perpMarkets, perpMarketMap, activityEvents, xrayMode]);

  const activePerps = useMemo(
    () => (margin?.perpPositions ?? []).filter((p) => safeBigInt(p.baseLots) !== 0n),
    [margin]
  );
  const activeOutcomes = useMemo(
    () =>
      (margin?.outcomePositions ?? []).filter(
        (o) => safeBigInt(o.yesLots) > 0n || safeBigInt(o.noLots) > 0n
      ),
    [margin]
  );
  const posCount = activePerps.length + activeOutcomes.length;

  const marketById = (id: number): ExtendedMarketDto | undefined =>
    markets.find((m) => m.marketId === id);

  // Live Cross-Margin pill summary computed strictly from live props / on-chain margin
  const crossMarginSummary = useMemo(() => {
    if (!margin) return null;
    const together =
      crossMarginTogetherMicro !== null
        ? crossMarginTogetherMicro
        : safeBigInt(margin.span.totalInitReqMicro);

    let separate = crossMarginSeparateMicro;
    if (separate === null && posCount >= 2) {
      let sum = 0n;
      for (const p of activePerps) {
        const m = markets.find((mk) => mk.marketId === p.marketId);
        const lots = safeBigInt(p.baseLots);
        const absLots = lots < 0n ? -lots : lots;
        const markUsd = q64MicroToUsd(safeBigInt(m?.markPriceQ64 ?? p.cachedMarkPriceQ64));
        const markMicro = BigInt(Math.max(0, Math.round(markUsd * 1_000_000)));
        const multBps = BigInt(Math.max(p.oiMultInitBps || 10_000, 10_000));
        sum += (absLots * markMicro * 1_500n * multBps) / 100_000_000n;
      }
      for (const o of activeOutcomes) {
        const m = markets.find((mk) => mk.marketId === o.marketId);
        const yesLots = safeBigInt(o.yesLots);
        const noLots = safeBigInt(o.noLots);
        if (o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR) {
          sum += safeBigInt(o.trancheTraderCollateralMicro);
        } else {
          const markProb = m
            ? q64ToDisplayNumber(safeBigInt(m.markPriceQ64), 10_000n)
            : (o.cachedMarkProbBps || 0) / 10_000;
          const markMicro = BigInt(
            Math.max(0, Math.min(1_000_000, Math.round(markProb * 1_000_000)))
          );
          sum += yesLots * markMicro + noLots * (1_000_000n - markMicro);
        }
      }
      separate = sum;
    }

    const maint = safeBigInt(margin.span.totalMaintReqMicro);
    const saved = separate !== null && separate > together ? separate - together : 0n;
    return { together, separate, saved, maint };
  }, [
    margin,
    markets,
    activePerps,
    activeOutcomes,
    posCount,
    crossMarginTogetherMicro,
    crossMarginSeparateMicro,
  ]);

  // Balances valuation derived strictly from live SOL index price & JitoSOL exchange rate
  const balancesModel = useMemo(() => {
    const usdcMicro = safeBigInt(margin?.usdcBalanceMicro, 0n);
    const lockedUsdcMicro = safeBigInt(margin?.lockedOrderUsdcMicro, 0n);
    const solLamports = safeBigInt(margin?.solLamports, 0n);
    const jitoLamports = safeBigInt(margin?.jitosolLamports, 0n);

    const solMarket = markets.find(
      (m) => m.instrumentKind === 0 && m.symbol.toUpperCase().startsWith("SOL-PERP")
    );
    const solSpotUsd =
      globalConfig && globalConfig.groupSpotPriceQ64[0] > 0n
        ? q64MicroToUsd(globalConfig.groupSpotPriceQ64[0])
        : solMarket
          ? q64MicroToUsd(safeBigInt(solMarket.indexPriceQ64 || solMarket.markPriceQ64, 0n))
          : 0;

    const jitoRate =
      globalConfig && globalConfig.jitosolExchangeRateQ64 > 0n
        ? q64ToDisplayNumber(globalConfig.jitosolExchangeRateQ64, 10_000n)
        : solMarket?.printJitoYield?.jitosolExchangeRateBps
          ? solMarket.printJitoYield.jitosolExchangeRateBps / 10_000
          : 1.185;

    const solUsdMicro =
      solSpotUsd > 0 ? BigInt(Math.round((Number(solLamports) / 1e9) * solSpotUsd * 1_000_000)) : 0n;
    const jitoUsdMicro =
      solSpotUsd > 0
        ? BigInt(Math.round((Number(jitoLamports) / 1e9) * solSpotUsd * jitoRate * 1_000_000))
        : 0n;

    const jitoStrip = formatJitoSolCollateralStrip(
      solMarket?.printJitoYield,
      Math.round(jitoRate * 10_000),
      margin?.span
    );

    const solMaintWt = globalConfig ? Math.round(globalConfig.solMaintWeightBps / 100) : 85;
    const jitoMaintWt = globalConfig ? Math.round(globalConfig.jitosolMaintWeightBps / 100) : 85;

    return {
      usdcMicro,
      lockedUsdcMicro,
      solLamports,
      jitoLamports,
      solUsdMicro,
      jitoUsdMicro,
      solMaintWt,
      jitoMaintWt,
      jitoStrip,
    };
  }, [margin, markets, globalConfig]);

  return (
    <section className="perps-account-dock" aria-label="Account positions, orders, history, and balances">
      {/* Dock Header */}
      <div className="perps-dock-head">
        <div className="perps-dock-tabs" role="tablist" aria-label="Account dock tabs">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "positions"}
            className={`perps-dock-tab ${tab === "positions" ? "is-active" : ""}`}
            onClick={() => setTab("positions")}
          >
            <span>Positions</span>
            <span className="perps-tab-badge num">{posCount}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "orders"}
            className={`perps-dock-tab ${tab === "orders" ? "is-active" : ""}`}
            onClick={() => setTab("orders")}
          >
            <span>Open Orders</span>
            <span className="perps-tab-badge num">{ownOrders.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "history"}
            className={`perps-dock-tab ${tab === "history" ? "is-active" : ""}`}
            onClick={() => setTab("history")}
          >
            <span>Trade History</span>
            <span className="perps-tab-badge num">{fills.length}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "balances"}
            className={`perps-dock-tab ${tab === "balances" ? "is-active" : ""}`}
            onClick={() => setTab("balances")}
          >
            <span>Balances</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "pulse"}
            className={`perps-dock-tab ${tab === "pulse" ? "is-active" : ""}`}
            onClick={() => setTab("pulse")}
          >
            <span>Market Pulse</span>
            {graduatingPerps.length > 0 && (
              <span className="perps-tab-badge num">{graduatingPerps.length}</span>
            )}
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={tab === "community"}
            className={`perps-dock-tab ${tab === "community" ? "is-active" : ""}`}
            onClick={() => setTab("community")}
          >
            <span>News &amp; Chat</span>
          </button>
        </div>

        <div className="perps-dock-head-right">
          {tab === "orders" && onReplaceQuotes && (
            <button
              type="button"
              className="btn btn-sm perps-replace-btn"
              disabled={submitting || ownOrders.length === 0}
              onClick={() => void onReplaceQuotes()}
              title={
                xrayMode ? "Batch replace resting quotes (0x41)" : "Refresh all resting orders"
              }
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>Refresh Orders</span>
            </button>
          )}

          {tab === "balances" && onOpenCollateral && (
            <button
              type="button"
              className="btn btn-sm btn-noon"
              onClick={onOpenCollateral}
              title={
                xrayMode ? "Deposit or withdraw collateral (0x42)" : "Deposit or withdraw collateral"
              }
            >
              <Wallet size={14} aria-hidden="true" />
              <span>Deposit / Withdraw</span>
            </button>
          )}

          {crossMarginSummary && (
            <div className="perps-cross-pill" aria-label="Cross-margin savings summary">
              {crossMarginSummary.saved > 0n && crossMarginSummary.separate !== null ? (
                <>
                  <span className="label-meta">
                    Margin together{" "}
                    <Num value={formatUsd(crossMarginSummary.together, false, 0)} condensed />
                  </span>
                  <span className="tone-muted">{"\u00B7"}</span>
                  <span className="label-meta">
                    Separately{" "}
                    <Num
                      value={formatUsd(crossMarginSummary.separate, false, 0)}
                      tone="secondary"
                      condensed
                    />
                  </span>
                  <span className="tone-muted">{"\u00B7"}</span>
                  <span className="cad-tag num">
                    Saved{" "}
                    <Num
                      value={formatUsd(crossMarginSummary.saved, false, 0)}
                      condensed
                    />
                  </span>
                </>
              ) : (
                <>
                  <span className="label-meta">
                    Init margin{" "}
                    <Num value={formatUsd(crossMarginSummary.together, false, 0)} condensed />
                  </span>
                  <span className="tone-muted">{"\u00B7"}</span>
                  <span className="label-meta">
                    Maint{" "}
                    <Num
                      value={formatUsd(crossMarginSummary.maint, false, 0)}
                      tone="secondary"
                      condensed
                    />
                  </span>
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Pulse Sub-View Segmented Control Bar */}
      {tab === "pulse" && (
        <div className="perps-pulse-subbar">
          <SegmentedControl
            variant="pills"
            size="sm"
            ariaLabel="Perps Market Pulse views"
            value={pulseView}
            onChange={setPulseView}
            options={[
              {
                value: "graduating",
                label: "Graduating Soon",
                badge: graduatingPerps.length > 0 ? graduatingPerps.length : undefined,
              },
              {
                value: "tape",
                label: "Live Perps Tape",
              },
              {
                value: "movers",
                label: "Funding & Movers",
              },
            ]}
          />

          <div className="perps-pulse-subbar-right">
            {pulseView === "graduating" && (
              <>
                <span className="perps-pulse-meta num">
                  {graduatingPerps.length > 0
                    ? `${graduatingPerps.length} isolated perp${graduatingPerps.length === 1 ? "" : "s"}`
                    : "Core pool ready"}
                </span>
                {onOpenCreateMarket && graduatingPerps.length > 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => onOpenCreateMarket("perps")}
                  >
                    <Plus size={13} aria-hidden="true" />
                    <span>Launch Perp</span>
                  </button>
                )}
              </>
            )}
            {pulseView === "tape" && (
              <span className="perps-pulse-meta num">
                {livePerpsTape.length > 0
                  ? `${livePerpsTape.length} live events`
                  : xrayMode
                    ? "X-Ray full stream"
                    : "Listening live\u2026"}
              </span>
            )}
            {pulseView === "movers" && (
              <span className="perps-pulse-meta num">
                {`${moversPerps.length} perpetual markets`}
              </span>
            )}
          </div>
        </div>
      )}

      {/* Table Body (spacious 48px rows, natural vertical flow, horizontal overflow-x auto on narrow screens) */}
      <div className="perps-dock-table-wrap">
        {tab === "positions" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Side</th>
                <th className="col-r">Size</th>
                <th className="col-r">Entry / Floor</th>
                <th className="col-r">Mark</th>
                <th className="col-r">Unrealized PnL / Backing</th>
                <th className="col-r">Actions</th>
              </tr>
            </thead>
            <tbody>
              {posCount === 0 ? (
                <tr>
                  <td colSpan={7}>
                    <div className="perps-dock-empty">
                      No open positions on this account. Submit an order in the ticket to open a cross-margined position.
                    </div>
                  </td>
                </tr>
              ) : (
                <>
                  {activePerps.map((p) => {
                    const m = marketById(p.marketId);
                    const lots = safeBigInt(p.baseLots);
                    const isLong = lots > 0n;
                    const markUsd = q64MicroToUsd(
                      safeBigInt(m?.markPriceQ64 ?? p.cachedMarkPriceQ64)
                    );
                    const markMicro = BigInt(Math.max(0, Math.round(markUsd * 1_000_000)));
                    const rawEntryMicro = safeBigInt(p.entryMarkQ64) >> 64n;
                    const quoteEntryMicro = safeBigInt(p.quoteEntryMicroUsdc, 0n);
                    const absLots = lots < 0n ? -lots : lots;
                    const entryMicro =
                      rawEntryMicro > 0n
                        ? rawEntryMicro
                        : absLots > 0n && quoteEntryMicro !== 0n
                          ? (quoteEntryMicro < 0n ? -quoteEntryMicro : quoteEntryMicro) / absLots
                          : markMicro;
                    const upnlMicro = lots * (markMicro - entryMicro);
                    const tick = m?.tickSizeMicroUsdc ?? 10_000;
                    return (
                      <tr key={`perp-${p.marketId}-${p.slotIndex}`}>
                        <td>
                          <button
                            type="button"
                            className="perps-dock-market-btn"
                            onClick={() => onSelectMarket(p.marketId)}
                          >
                            <EventEmblem size={28} market={m} />
                            <span className="perps-dock-sym ticker">
                              {m?.symbol ?? `Market #${p.marketId}`}
                            </span>
                          </button>
                        </td>
                        <td>
                          <span className={`chip ${isLong ? "chip-zenith" : "chip-nadir"}`}>
                            {isLong ? "Long" : "Short"}
                          </span>
                        </td>
                        <td className="col-r">
                          <Num value={formatLots(lots, true)} condensed />
                        </td>
                        <td className="col-r">
                          <Num value={formatPrice(entryMicro, tick, false)} condensed />
                        </td>
                        <td className="col-r">
                          <Num value={formatPrice(markMicro, tick, false)} condensed />
                        </td>
                        <td className="col-r">
                          <Num
                            value={formatUsd(upnlMicro, true)}
                            tone={upnlMicro > 0n ? "up" : upnlMicro < 0n ? "down" : "secondary"}
                            condensed
                          />
                        </td>
                        <td className="col-r">
                          <span className="perps-dock-actions">
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={() => onSelectMarket(p.marketId)}
                              title={`Jump to ${m?.symbol ?? "market"}`}
                            >
                              <span>Jump</span>
                              <ArrowUpRight size={13} aria-hidden="true" />
                            </button>
                            {m?.isContingentPerp && (
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                disabled={submitting}
                                onClick={() => {
                                  if (onSettleContingentPerp) {
                                    void onSettleContingentPerp(
                                      p.marketId,
                                      m.contingentEventMarketId,
                                      m.contingentTargetPerpMarketId
                                    );
                                  } else {
                                    void extras.settleContingentPerp(p.marketId);
                                  }
                                }}
                              >
                                {xrayMode ? "Settle Contingent Perp (0x44)" : "Settle Contingent Perp"}
                              </button>
                            )}
                            {onClosePosition && (
                              <button
                                type="button"
                                className="btn btn-sm btn-nadir-tint"
                                disabled={submitting}
                                onClick={() => void onClosePosition(p.marketId, lots)}
                              >
                                Close
                              </button>
                            )}
                          </span>
                        </td>
                      </tr>
                    );
                  })}

                  {activeOutcomes.map((o) => {
                    const m = marketById(o.marketId);
                    const yesLots = safeBigInt(o.yesLots);
                    const noLots = safeBigInt(o.noLots);
                    const isCollar = o.leverageMode === LEVERAGE_MODE_TRANCHED_COLLAR;
                    const markProb = m
                      ? q64ToDisplayNumber(safeBigInt(m.markPriceQ64), 10_000n)
                      : (o.cachedMarkProbBps || 0) / 10_000;
                    const markMicro = BigInt(
                      Math.max(0, Math.min(1_000_000, Math.round(markProb * 1_000_000)))
                    );
                    const hasBoth = yesLots > 0n && noLots > 0n;
                    const sideLabel = isCollar
                      ? "Boosted Yes"
                      : hasBoth
                        ? "Yes + No"
                        : yesLots > 0n
                          ? "Yes"
                          : "No";
                    const sizeDisplay = hasBoth
                      ? `${formatLots(yesLots)} / ${formatLots(noLots)}`
                      : formatLots(yesLots > 0n ? yesLots : noLots);
                    return (
                      <tr key={`out-${o.marketId}-${o.slotIndex}`}>
                        <td>
                          <button
                            type="button"
                            className="perps-dock-market-btn"
                            onClick={() => onSelectMarket(o.marketId)}
                          >
                            <EventEmblem size={28} market={m} />
                            <span className="perps-dock-sym ticker">
                              {m?.symbol ?? `Event #${o.marketId}`}
                            </span>
                          </button>
                        </td>
                        <td>
                          <span
                            className={`chip ${
                              isCollar || yesLots > 0n ? "chip-zenith" : "chip-nadir"
                            }`}
                          >
                            {sideLabel}
                          </span>
                        </td>
                        <td className="col-r">
                          <Num value={sizeDisplay} condensed />
                        </td>
                        <td className="col-r">
                          <Num
                            value={
                              isCollar
                                ? `Floor ${((o.collarFloorBps || 0) / 100).toFixed(1)}\u00A2`
                                : "Standard 1\u00D7"
                            }
                            tone="secondary"
                            condensed
                          />
                        </td>
                        <td className="col-r">
                          <Num value={formatPrice(markMicro, 100, true, true)} condensed />
                        </td>
                        <td className="col-r">
                          <Num
                            value={
                              isCollar
                                ? formatUsd(safeBigInt(o.trancheTraderCollateralMicro))
                                : formatUsd(
                                    yesLots * markMicro + noLots * (1_000_000n - markMicro)
                                  )
                            }
                            tone="secondary"
                            condensed
                          />
                        </td>
                        <td className="col-r">
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => onSelectMarket(o.marketId)}
                          >
                            <span>Jump</span>
                            <ArrowUpRight size={13} aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </>
              )}
            </tbody>
          </table>
        )}

        {tab === "orders" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Side</th>
                <th className="col-r">Price</th>
                <th className="col-r">{xrayMode ? "Qty (Reduce 0x12)" : "Qty"}</th>
                <th>Type</th>
                <th className="col-r">{xrayMode ? "Cancel (0x10)" : "Cancel"}</th>
              </tr>
            </thead>
            <tbody>
              {ownOrders.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <div className="perps-dock-empty">
                      No open orders. Use Limit or Oracle Peg mode in the ticket to rest a quote on the book.
                    </div>
                  </td>
                </tr>
              ) : (
                ownOrders.map((o) => {
                  const m = marketById(o.marketId);
                  const isBin = m?.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
                  const key = `${o.marketId}-${o.orderId}`;
                  const draftQty = reduceInputs[key] ?? o.qtyLots;
                  const typeLabel = o.isOraclePegged
                    ? "Oracle Peg"
                    : o.isRpi
                      ? "Retail"
                      : "Limit";
                  const isSynNo = isBin && Boolean(o.isSyntheticNo);
                  const displayIsBuy = isSynNo ? o.side !== "buy" : o.side === "buy";
                  const currentQty = safeBigInt(o.qtyLots);
                  const draftNum = Math.floor(Number(draftQty));
                  const canReduce =
                    draftQty !== o.qtyLots &&
                    Number.isFinite(draftNum) &&
                    draftNum > 0 &&
                    BigInt(draftNum) < currentQty;

                  const commitReduce = () => {
                    if (!canReduce || submitting) return;
                    void onReduceOrderQty(o, BigInt(draftNum)).finally(() => {
                      setReduceInputs((prev) => {
                        const next = { ...prev };
                        delete next[key];
                        return next;
                      });
                    });
                  };

                  const rawPriceMicro = safeBigInt(o.priceMicroUsdc);
                  const displayPriceMicro = isSynNo
                    ? 1_000_000n > rawPriceMicro
                      ? 1_000_000n - rawPriceMicro
                      : 0n
                    : rawPriceMicro;

                  return (
                    <tr key={key}>
                      <td>
                        <button
                          type="button"
                          className="perps-dock-market-btn"
                          onClick={() => onSelectMarket(o.marketId)}
                        >
                          <EventEmblem size={28} market={m} />
                          <span className="perps-dock-sym ticker">{o.ticker}</span>
                        </button>
                      </td>
                      <td>
                        <span className={`chip ${displayIsBuy ? "chip-zenith" : "chip-nadir"}`}>
                          {displayIsBuy ? "Buy" : "Sell"}
                          {isSynNo ? " No" : ""}
                        </span>
                      </td>
                      <td className="col-r">
                        <Num
                          value={formatPrice(
                            displayPriceMicro,
                            m?.tickSizeMicroUsdc ?? (isBin ? 100 : 10_000),
                            isBin
                          )}
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <span className="perps-reduce-wrap">
                          <input
                            type="number"
                            className="perps-reduce-input num"
                            aria-label={`Reduce quantity for ${o.ticker}`}
                            min={1}
                            max={Math.max(1, Number(currentQty) - 1)}
                            disabled={submitting || currentQty <= 1n}
                            title={
                              currentQty <= 1n
                                ? "Order is at minimum 1 contract \u2014 use Cancel to remove"
                                : xrayMode
                                  ? "Enter a smaller contract count and press Enter to reduce (0x12)"
                                  : "Enter a smaller contract count and press Enter to reduce"
                            }
                            value={draftQty}
                            onChange={(e) =>
                              setReduceInputs((prev) => ({ ...prev, [key]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitReduce();
                              } else if (e.key === "Escape") {
                                setReduceInputs((prev) => {
                                  const next = { ...prev };
                                  delete next[key];
                                  return next;
                                });
                              }
                            }}
                          />
                          {canReduce && (
                            <button
                              type="button"
                              className="btn btn-sm btn-noon"
                              disabled={submitting}
                              onClick={commitReduce}
                              title={
                                xrayMode
                                  ? "Reduce resting order quantity (0x12)"
                                  : "Reduce resting order quantity"
                              }
                            >
                              Set
                            </button>
                          )}
                        </span>
                      </td>
                      <td>
                        <span className={`chip ${o.isRpi ? "perps-chip-o1" : ""}`}>
                          {typeLabel}
                        </span>
                      </td>
                      <td className="col-r">
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost tone-nadir"
                          disabled={submitting}
                          aria-label={`Cancel order ${o.orderId}`}
                          onClick={() => void onCancelOrder(o)}
                        >
                          <X size={14} aria-hidden="true" />
                          <span>Cancel</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === "history" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Market</th>
                <th>Side</th>
                <th className="col-r">Price</th>
                <th className="col-r">Size</th>
                <th>Route</th>
                <th className="col-r">Slot</th>
              </tr>
            </thead>
            <tbody>
              {fills.length === 0 ? (
                <tr>
                  <td colSpan={7}>
                    <div className="perps-dock-empty">
                      No trade history recorded in this session yet.
                    </div>
                  </td>
                </tr>
              ) : (
                fills.map((f, idx) => {
                  const m = marketById(f.marketId);
                  const isBin = f.outcome !== "PERP";
                  const routeLabel =
                    f.matchKind === "PM_AMM"
                      ? "AMM"
                      : f.matchKind === "MINT"
                        ? "Mint"
                        : f.matchKind === "MERGE"
                          ? "Merge"
                          : f.matchKind === "TAIL_LIQ"
                            ? "Floor Stop"
                            : "Book";
                  return (
                    <tr key={`${f.slot}-${f.tsMs}-${idx}`}>
                      <td className="num num-cond tone-muted">{formatClockHms(f.tsMs)}</td>
                      <td className="perps-dock-sym ticker">{m?.symbol ?? `#${f.marketId}`}</td>
                      <td>
                        <span className={`chip ${f.side === "buy" ? "chip-zenith" : "chip-nadir"}`}>
                          {f.side === "buy" ? "Buy" : "Sell"}
                          {isBin ? ` ${f.outcome}` : ""}
                        </span>
                      </td>
                      <td className="col-r">
                        <Num
                          value={
                            isBin
                              ? `${(f.priceBps / 100).toFixed(1)}%`
                              : formatPrice(
                                  safeBigInt(f.priceMicro),
                                  m?.tickSizeMicroUsdc ?? 10_000,
                                  false
                                )
                          }
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <Num value={formatLots(safeBigInt(f.lots))} condensed />
                      </td>
                      <td>
                        <span
                          className={`chip ${
                            routeLabel === "AMM"
                              ? "perps-chip-o1"
                              : routeLabel === "Floor Stop"
                                ? "chip-nadir"
                                : ""
                          }`}
                        >
                          {routeLabel}
                        </span>
                      </td>
                      <td className="col-r num num-cond tone-muted">
                        {f.slot > 0 ? f.slot.toLocaleString("en-US") : "Syncing"}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === "balances" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Asset</th>
                <th className="col-r">Balance</th>
                <th className="col-r">USD Value</th>
                <th className="col-r">Collateral Weight</th>
                <th>Notes</th>
                <th className="col-r">{xrayMode ? "Transfer (0x42)" : "Transfer"}</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>
                  <span className="perps-dock-sym ticker">USDC</span>
                </td>
                <td className="col-r">
                  <Num value={formatUsd(balancesModel.usdcMicro)} condensed />
                </td>
                <td className="col-r">
                  <Num value={formatUsd(balancesModel.usdcMicro)} condensed />
                </td>
                <td className="col-r num">100%</td>
                <td className="label-meta">
                  {balancesModel.lockedUsdcMicro > 0n ? (
                    <>
                      Locked in orders:{" "}
                      <span className="num">{formatUsd(balancesModel.lockedUsdcMicro)}</span>
                    </>
                  ) : (
                    "Primary settlement collateral"
                  )}
                </td>
                <td className="col-r">
                  {onOpenCollateral && (
                    <button type="button" className="btn btn-sm" onClick={onOpenCollateral}>
                      Deposit / Withdraw
                    </button>
                  )}
                </td>
              </tr>

              <tr>
                <td>
                  <span className="perps-dock-sym ticker">SOL</span>
                </td>
                <td className="col-r">
                  <Num value={`${formatLamportsSol(balancesModel.solLamports)} SOL`} condensed />
                </td>
                <td className="col-r">
                  <Num
                    value={
                      balancesModel.solUsdMicro > 0n
                        ? formatUsd(balancesModel.solUsdMicro)
                        : "$0.00"
                    }
                    condensed
                  />
                </td>
                <td className="col-r num">{`${balancesModel.solMaintWt}%`}</td>
                <td className="label-meta">Cross-margin spot collateral</td>
                <td className="col-r">
                  {onOpenCollateral && (
                    <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenCollateral}>
                      Manage
                    </button>
                  )}
                </td>
              </tr>

              <tr>
                <td>
                  <span className="perps-dock-sym ticker">JitoSOL</span>
                </td>
                <td className="col-r">
                  <Num
                    value={`${formatLamportsSol(balancesModel.jitoLamports)} JitoSOL`}
                    condensed
                  />
                </td>
                <td className="col-r">
                  <Num
                    value={
                      balancesModel.jitoUsdMicro > 0n
                        ? formatUsd(balancesModel.jitoUsdMicro)
                        : "$0.00"
                    }
                    condensed
                  />
                </td>
                <td className="col-r num">{`${balancesModel.jitoMaintWt}%`}</td>
                <td className="label-meta">{balancesModel.jitoStrip.text}</td>
                <td className="col-r">
                  {onOpenCollateral && (
                    <button type="button" className="btn btn-sm btn-ghost" onClick={onOpenCollateral}>
                      Manage
                    </button>
                  )}
                </td>
              </tr>
            </tbody>
          </table>
        )}

        {tab === "pulse" && pulseView === "graduating" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Market</th>
                <th>Graduation</th>
                <th className="col-r">Bond / Pool</th>
                <th className="col-r">Actions</th>
              </tr>
            </thead>
            <tbody>
              {graduatingPerps.length === 0 ? (
                <tr>
                  <td colSpan={4}>
                    <div className="perps-dock-empty perps-dock-empty-stack">
                      <span>
                        No isolated community perpetuals are currently graduating to Core.
                      </span>
                      {onOpenCreateMarket && (
                        <button
                          type="button"
                          className="btn btn-sm btn-noon"
                          onClick={() => onOpenCreateMarket("perps")}
                        >
                          <Plus size={14} aria-hidden="true" />
                          <span>Launch Community Perp</span>
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                graduatingPerps.map(({ market: m, prog }) => {
                  const bondMicro = safeBigInt(m.microSlab?.bondMicroUsdc, 0n);
                  const poolMicro = safeBigInt(m.microSlab?.isoPoolMicro, 0n);
                  const uncoveredMicro = safeBigInt(m.microSlab?.uncoveredLossMicro, 0n);
                  const blockedChip = getBlockedChipLabel(m, prog.blockedReason);
                  const kindTag = perpsCompactKindTag(m);

                  return (
                    <tr key={`grad-${m.marketId}`}>
                      <td>
                        <div className="perps-grad-market-cell">
                          <button
                            type="button"
                            className="perps-dock-market-btn"
                            onClick={() => onSelectMarket(m.marketId)}
                          >
                            <EventEmblem size={28} market={m} />
                            <span className="perps-dock-sym ticker">{m.symbol}</span>
                          </button>
                          <span className="perps-type-tag">{kindTag}</span>
                          {prog.readyToGraduate ? (
                            <span className="chip chip-zenith">Ready</span>
                          ) : blockedChip ? (
                            <span
                              className="chip perps-grad-blocked-chip"
                              title={prog.blockedReason ?? undefined}
                            >
                              {blockedChip}
                            </span>
                          ) : null}
                        </div>
                      </td>
                      <td>
                        <div
                          className="perps-grad-cad"
                          title={prog.blockedReason ?? "All on-chain graduation gates satisfied"}
                        >
                          <div className="perps-grad-cad-head">
                            <span className="num num-cond">
                              {`Checkpoints ${prog.ckptCurrent}/${prog.ckptRequired} \u00B7 Fees ${formatUsdShort(prog.feesCurrentUsd)}/${formatUsdShort(prog.feesRequiredUsd)}`}
                            </span>
                            <span className="perps-grad-cad-pct num">{`${prog.overallPct}%`}</span>
                          </div>
                          <div className="perps-grad-tracks">
                            <progress
                              className={`perps-grad-progress is-ckpt ${prog.checkpointPct >= 100 ? "is-done" : ""}`}
                              max={100}
                              value={Math.max(0, Math.min(100, Math.round(prog.checkpointPct)))}
                              title={`Hourly checks: ${prog.ckptCurrent}/${prog.ckptRequired}`}
                              aria-label={`Hourly checks ${prog.ckptCurrent} of ${prog.ckptRequired}`}
                            />
                            <progress
                              className={`perps-grad-progress is-fees ${prog.feePct >= 100 ? "is-done" : ""}`}
                              max={100}
                              value={Math.max(0, Math.min(100, Math.round(prog.feePct)))}
                              title={`Real fees: ${formatUsdShort(prog.feesCurrentUsd)}/${formatUsdShort(prog.feesRequiredUsd)}`}
                              aria-label={`Burned fees ${formatUsdShort(prog.feesCurrentUsd)} of ${formatUsdShort(prog.feesRequiredUsd)}`}
                            />
                          </div>
                        </div>
                      </td>
                      <td className="col-r">
                        <div className="perps-grad-bond-cell">
                          <Num value={formatUsd(bondMicro, false, 0)} condensed />
                          {uncoveredMicro > 0n ? (
                            <span className="tone-nadir num num-cond">
                              {`Loss ${formatUsd(uncoveredMicro, false, 2)}`}
                            </span>
                          ) : (
                            <span className="label-meta num num-cond">
                              {`Pool ${poolMicro > 0n ? formatCompactUsd(poolMicro, "$0") : "$0"}`}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="col-r">
                        <span className="perps-dock-actions">
                          {prog.readyToGraduate && onManageMicroSlab && (
                            <button
                              type="button"
                              className="btn btn-sm btn-noon"
                              disabled={submitting}
                              onClick={() =>
                                void onManageMicroSlab(m.marketId, 0, {
                                  linkedEventMarketId:
                                    m.equation?.eqOp === 4
                                      ? m.equation.linkedEventMktId
                                      : undefined,
                                })
                              }
                            >
                              {xrayMode ? "Graduate (0x47:0)" : "Upgrade to Core"}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={() => onSelectMarket(m.marketId)}
                          >
                            <span>{"Trade \u2192"}</span>
                          </button>
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === "pulse" && pulseView === "tape" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Market</th>
                <th>Side / Event</th>
                <th className="col-r">Price / APR</th>
                <th className="col-r">Size</th>
                <th>Route</th>
                {xrayMode && <th className="col-r">Slot</th>}
                {xrayMode && <th className="col-r">Drift</th>}
              </tr>
            </thead>
            <tbody>
              {livePerpsTape.length === 0 ? (
                <tr>
                  <td colSpan={xrayMode ? 8 : 6}>
                    <div className="perps-dock-empty">
                      {"Waiting for live perpetual trades\u2026"}
                    </div>
                  </td>
                </tr>
              ) : (
                livePerpsTape.map((row) => (
                  <tr key={row.id}>
                    <td className="num num-cond tone-muted">{formatClockHms(row.tsMs)}</td>
                    <td>
                      <button
                        type="button"
                        className="perps-dock-market-btn"
                        onClick={() => onSelectMarket(row.marketId)}
                      >
                        <EventEmblem size={28} market={row.market} />
                        <span className="perps-dock-sym ticker">{row.market.symbol}</span>
                      </button>
                    </td>
                    <td>
                      {row.priceText === "On-chain" ? (
                        <span
                          className={
                            row.tone === "up"
                              ? "tone-zenith"
                              : row.tone === "down"
                                ? "tone-nadir"
                                : ""
                          }
                        >
                          {row.actionText}
                        </span>
                      ) : (
                        <span
                          className={`chip ${
                            row.tone === "up"
                              ? "chip-zenith"
                              : row.tone === "down"
                                ? "chip-nadir"
                                : ""
                          }`}
                        >
                          {row.sideLabel}
                        </span>
                      )}
                    </td>
                    <td className="col-r">
                      <Num
                        value={row.priceText}
                        tone={row.priceText === "Syncing" || row.priceText === "On-chain" ? "muted" : "default"}
                        condensed
                      />
                    </td>
                    <td className="col-r">
                      <Num
                        value={row.sizeText}
                        tone={row.sizeText === "Event" ? "muted" : "default"}
                        condensed
                      />
                    </td>
                    <td>
                      <span
                        className={`chip ${
                          row.routeTone === "accent"
                            ? "perps-chip-o1"
                            : row.routeTone === "danger"
                              ? "chip-nadir"
                              : ""
                        }`}
                      >
                        {row.routeLabel}
                      </span>
                    </td>
                    {xrayMode && (
                      <td className="col-r num num-cond tone-muted">
                        {row.slot > 0 ? row.slot.toLocaleString("en-US") : "Syncing"}
                      </td>
                    )}
                    {xrayMode && (
                      <td className="col-r num num-cond tone-muted">{row.driftText}</td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        )}

        {tab === "pulse" && pulseView === "movers" && (
          <table className="perps-dock-table">
            <thead>
              <tr>
                <th>Market</th>
                <th className="col-r">Mark / Implied APR</th>
                <th className="col-r">{"24h \u0394"}</th>
                <th className="col-r">Funding / 1h</th>
                <th className="col-r">Open Interest</th>
                <th className="col-r">Action</th>
              </tr>
            </thead>
            <tbody>
              {moversPerps.length === 0 ? (
                <tr>
                  <td colSpan={6}>
                    <div className="perps-dock-empty">
                      No perpetual markets available yet.
                    </div>
                  </td>
                </tr>
              ) : (
                moversPerps.map(({ market: m, deltaBps, oiLots }) => {
                  const markUsd = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
                  const tick = m.tickSizeMicroUsdc ?? (markUsd >= 10_000 ? 1_000_000 : 10_000);
                  let markText = "Syncing";
                  if (m.fundingRate) {
                    markText =
                      !m.fundingRate.initialized && m.fundingRate.impliedAprBps === 0
                        ? "Syncing"
                        : formatBpsPct(m.fundingRate.impliedAprBps, true, 1);
                  } else if (Number.isFinite(markUsd) && markUsd > 0) {
                    markText = formatPrice(BigInt(Math.round(markUsd * 1_000_000)), tick, false);
                  }

                  const hasDelta = deltaBps !== null && Number.isFinite(deltaBps);
                  const deltaText = hasDelta ? formatBpsPct(deltaBps, true, 2) : "Syncing";

                  let rateText = "Syncing";
                  if (m.fundingRate) {
                    rateText =
                      !m.fundingRate.initialized && m.fundingRate.emaAprBps === 0
                        ? "Syncing"
                        : `Avg ${formatBpsPct(m.fundingRate.emaAprBps, true, 1)}`;
                  } else {
                    const hr = formatHourlyFunding(m.fundingRateHourlyBps);
                    rateText = hr === EM_DASH ? "Syncing" : hr;
                  }

                  const oiNum = Number(oiLots);
                  const oiText =
                    Number.isFinite(oiNum) && oiNum > 0
                      ? `${formatCompactNumber(oiNum, 9_999)} Contracts`
                      : "Syncing";

                  return (
                    <tr key={`mover-${m.marketId}`}>
                      <td>
                        <div className="perps-grad-market-cell">
                          <button
                            type="button"
                            className="perps-dock-market-btn"
                            onClick={() => onSelectMarket(m.marketId)}
                          >
                            <EventEmblem size={28} market={m} />
                            <span className="perps-dock-sym ticker">{m.symbol}</span>
                          </button>
                          <span className="perps-type-tag">{perpsCompactKindTag(m)}</span>
                        </div>
                      </td>
                      <td className="col-r">
                        <Num
                          value={markText}
                          tone={markText === "Syncing" ? "muted" : "default"}
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <Num
                          value={deltaText}
                          tone={
                            !hasDelta ? "muted" : deltaBps >= 0 ? "up" : "down"
                          }
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <Num
                          value={rateText}
                          tone={rateText === "Syncing" ? "muted" : "secondary"}
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <Num
                          value={oiText}
                          tone={oiText === "Syncing" ? "muted" : "secondary"}
                          condensed
                        />
                      </td>
                      <td className="col-r">
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          onClick={() => onSelectMarket(m.marketId)}
                        >
                          <span>{"Trade \u2192"}</span>
                        </button>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        )}

        {tab === "community" && (() => {
          const targetMkt = activeMarket ?? markets[0] ?? null;
          const hasPos = Boolean(
            targetMkt && activePerps.some((p) => p.marketId === targetMkt.marketId)
          );
          return (
            <div className="perps-community-pane">
              <MarketCommunityHub
                marketKey={targetMkt ? `perp-${targetMkt.symbol.toLowerCase()}` : "perp-sol"}
                symbol={targetMkt?.symbol ?? "SOL-PERP"}
                title={targetMkt?.title ?? "SOL Perpetual"}
                gatewayUrl={gatewayUrl}
                walletPubkey={ownerPubkey ?? margin?.owner ?? null}
                holderLabel={hasPos ? "Active Position" : undefined}
                mode="split"
              />
            </div>
          );
        })()}
      </div>
    </section>
  );
};
