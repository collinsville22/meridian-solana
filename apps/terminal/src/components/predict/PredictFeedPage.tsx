import React, { useId, useMemo, useState } from "react";
import "../../styles/predict.css";
import { ArrowRight, Plus, Search } from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import type { TradeFillDto } from "@meridian/sdk/api-types";
import { quoteHyperSimplexBuyYes } from "@meridian/sdk/codecs";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ActivityEventDto, ExtendedMarketDto } from "../../engine/apiTypes";
import { isMicroSlabCreator } from "../../engine/microSlabActions";
import { telemetryStore, type FillTapeEntry } from "../../engine/telemetryStore";
import { useDepthRail } from "../../hooks/useDepthRail";
import {
  useMeridianExtras,
  type HyperSimplexMarketSummary,
  type HyperSimplexTradeUiPayload,
} from "../../hooks/useMeridianWorkspace";
import type { SingleOrderSubmitPayload } from "../composer/composerHelpers";
import { EventEmblem } from "../brand/EventEmblem";
import { LuneGlyph } from "../brand/LuneGlyph";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { RollingNum } from "../ui/RollingNum";
import { AsciiProbabilityField } from "../visuals/AsciiProbabilityField";
import { SpectralRangeBar, type SpectralRangeSegment } from "../visuals/SpectralRangeBar";
import {
  EM_DASH,
  formatBpsPct,
  formatCompactUsd,
  formatPredictQuote,
  formatTimeUntil,
  formatUsd,
  parseDecimalToBigInt,
  safeBigInt,
} from "../../utils/numFormat";
import {
  isCuratedHyperMarket,
  isCuratedPredictMarket,
  marketToRoute,
} from "../../utils/routes";
import { QuickBetTray } from "./QuickBetTray";
import { LivePredictionTape } from "./LivePredictionTape";
import { LiveFairLaunchesStrip } from "../launch/LiveFairLaunchesStrip";

export type PredictSortKey = "featured" | "ending" | "liquidity";
export type PredictCategoryKey = "all" | "culture" | "crypto" | "macro" | "ranges" | "multi" | "markets";
export type PredictScopeKey = "all" | "verified" | "community";
type PulseTabKey = "tape" | "movers" | "soon";

export interface PredictFeedPageProps {
  /** Full market catalog (filtered strictly to Predict binary/cluster markets internally). */
  markets: readonly ExtendedMarketDto[];
  /** Optional 2..64 outcome Hyper-Simplex markets (also read from `useMeridianExtras()`). */
  hyperMarkets?: readonly HyperSimplexMarketSummary[];
  /** Real-time activity stream for `LivePredictionTape`. */
  activityEvents: readonly ActivityEventDto[];
  /** Optional recent fills for `LivePredictionTape`. */
  recentFills?: readonly (TradeFillDto | FillTapeEntry)[];
  walletConnected: boolean;
  walletPubkeyStr?: string;
  gatewayUrl?: string;
  callerMarginPubkey?: string;
  submitting: boolean;
  rebalancingSimplex: boolean;
  xrayMode?: boolean;
  /** Execute a confirmed two-step Quick-Bet (`0x40`) for the given marketId. */
  onConfirmQuickBet: (marketId: number, payload: SingleOrderSubmitPayload) => Promise<void>;
  /** Execute Hyper-Simplex LMSR trade (`0x48`). */
  onExecuteHyperSimplexTrade?: (payload: HyperSimplexTradeUiPayload) => Promise<void>;
  /** Execute Simplex Cluster rebalance (`0x45`). */
  onRebalanceSimplex: (groupId: number, clusterMarkets: ExtendedMarketDto[]) => Promise<void>;
  /** Open the lazy-loaded Create Market Studio (defaults to Predict tab). */
  onOpenCreateMarket?: () => void;
}

type BaseCategoryKey = "culture" | "crypto" | "macro" | "markets";

type HyperSimplexWithMeta = HyperSimplexMarketSummary & {
  title?: string;
  slug?: string;
  outcomeLabels?: string[];
};

type FeedCardItem =
  | {
      kind: "binary";
      id: string;
      market: ExtendedMarketDto;
      category: BaseCategoryKey;
      isCommunity: boolean;
      liquidityMicro: bigint;
      expiryTsS: number;
    }
  | {
      kind: "cluster";
      id: string;
      groupId: number;
      items: ExtendedMarketDto[];
      heading: string;
      category: BaseCategoryKey;
      isCommunity: boolean;
      incompleteCluster: boolean;
      liquidityMicro: bigint;
      expiryTsS: number;
    }
  | {
      kind: "hyper";
      id: string;
      hyper: HyperSimplexWithMeta;
      heading: string;
      category: BaseCategoryKey;
      isCommunity: boolean;
      liquidityMicro: bigint;
      expiryTsS: number;
    };

const CATEGORY_LABELS: Readonly<Record<PredictCategoryKey, string>> = {
  all: "All",
  culture: "Culture & Viral",
  crypto: "Crypto",
  macro: "Macro",
  ranges: "Ranges",
  multi: "Multi-Outcome",
  markets: "Markets",
};

const VIRAL_CULTURE_SLUGS = new Set([
  "elon-musk-vs-openai-settle",
  "solana-dex-beat-eth-7d",
  "solana-protocol-launch-l2",
  "btc-etf-outdraw-gold-etf",
]);

const SCOPE_OPTIONS: readonly SegmentedOption<PredictScopeKey>[] = [
  { value: "all", label: "All" },
  { value: "verified", label: "Verified" },
  { value: "community", label: "Community" },
];

const SORT_OPTIONS: readonly SegmentedOption<PredictSortKey>[] = [
  { value: "featured", label: "Featured" },
  { value: "ending", label: "Ending Soon" },
  { value: "liquidity", label: "Liquidity" },
];

const PULSE_TABS: readonly SegmentedOption<PulseTabKey>[] = [
  { value: "tape", label: "Live Prediction Tape" },
  { value: "movers", label: "Biggest Movers (24h)" },
  { value: "soon", label: "Resolving Soon" },
];

const CONSTELLATION_DOTS = [
  "cluster-dot-o1",
  "cluster-dot-o2",
  "cluster-dot-o3",
  "cluster-dot-o4",
  "cluster-dot-o5",
  "cluster-dot-o6",
  "cluster-dot-o7",
  "cluster-dot-o8",
] as const;

const CONSTELLATION_TONES = [
  "tone-o1",
  "tone-o2",
  "tone-o3",
  "tone-o4",
  "tone-o5",
  "tone-o6",
  "tone-o7",
  "tone-o8",
] as const;

function hyperOutcomeFillColor(idx: number): string {
  if (idx < 8) return `var(--o${idx + 1})`;
  const hue = (215 + idx * 47) % 360;
  return `oklch(var(--o-lightness) var(--o-chroma) ${hue}deg)`;
}

function hyperToRoute(hm: HyperSimplexMarketSummary & { slug?: string }): string {
  return `/predict/${hm.slug ? hm.slug : `hyper-${hm.eventId}`}`;
}

function classifyHyperCategory(hm: HyperSimplexMarketSummary & { title?: string }): BaseCategoryKey {
  const hay = (hm.title ?? "").toUpperCase();
  if (hay.includes("FOMC") || hay.includes("FED") || hay.includes("CPI") || hay.includes("RATE")) {
    return "macro";
  }
  if (hay.includes("SOL") || hay.includes("BTC") || hay.includes("ETH") || hay.includes("CRYPTO")) {
    return "crypto";
  }
  return "markets";
}

function safeBigIntLocal(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function liveMidBpsFor(m: ExtendedMarketDto): number {
  const snap = telemetryStore.getMarketSnapshot(m.marketId);
  if (snap && Number.isFinite(snap.markDisplay) && snap.markDisplay > 0) {
    const bps = snap.markDisplay <= 1.05 ? snap.markDisplay * 10_000 : snap.markDisplay * 100;
    return Math.max(0, Math.min(10_000, Math.round(bps)));
  }
  const p = q64ToDisplayNumber(safeBigIntLocal(m.markPriceQ64), 10_000n) * 10_000;
  return Number.isFinite(p) && p > 0 ? Math.max(0, Math.min(10_000, Math.round(p))) : 5_000;
}

function bestBookAsksFor(marketId: number): { yesAskBps: number | null; noAskBps: number | null } {
  const snap = telemetryStore.getMarketSnapshot(marketId);
  if (!snap) return { yesAskBps: null, noAskBps: null };
  const topAsk = snap.asks[0];
  const topBid = snap.bids[0];
  return {
    yesAskBps: topAsk && topAsk.priceTick > 0 && topAsk.priceTick < 10_000 ? topAsk.priceTick : null,
    noAskBps:
      topBid && topBid.priceTick > 0 && topBid.priceTick < 10_000
        ? Math.max(100, Math.min(9_900, 10_000 - topBid.priceTick))
        : null,
  };
}

function classifyMarketCategory(m: ExtendedMarketDto): BaseCategoryKey {
  if (
    (m.category ?? "").toLowerCase() === "culture" ||
    (m.slug && VIRAL_CULTURE_SLUGS.has(m.slug.toLowerCase()))
  ) {
    return "culture";
  }
  const hay = `${m.symbol} ${m.title}`.toUpperCase();
  if (hay.includes("FOMC") || hay.includes("FED") || hay.includes("CPI") || hay.includes("RATE")) {
    return "macro";
  }
  if (
    hay.includes("SOL") ||
    hay.includes("BTC") ||
    hay.includes("ETH") ||
    hay.includes("CRYPTO")
  ) {
    return "crypto";
  }
  return "markets";
}

function formatOracleLabel(m: ExtendedMarketDto, technical: boolean): string {
  if (m.resolutionKind === 2 || m.symbol.toUpperCase().includes("FOMC")) {
    return technical ? "Verdict TEE Panel" : "Outcome Panel";
  }
  if (m.oracleSource === "pyth-hermes" || m.oracleSource === "pyth-benchmarks") {
    return technical ? "Pyth" : "Price Oracle";
  }
  return m.resolutionKind === 1
    ? technical
      ? "Pyth"
      : "Price Oracle"
    : technical
      ? "On-Chain Oracle"
      : "Automated Feed";
}

function extractOutcomeLabel(item: ExtendedMarketDto, idx: number): string {
  if (item.outcomeLabel && item.outcomeLabel.trim().length > 0) {
    return item.outcomeLabel.trim();
  }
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

function deriveClusterHeading(items: readonly ExtendedMarketDto[], groupId: number): string {
  const explicitHeading = items.find((m) => m.clusterHeading && m.clusterHeading.trim().length > 0)?.clusterHeading;
  if (explicitHeading) return explicitHeading.trim();
  const firstTitle = (items[0]?.title || "").trim();
  const colonIdx = firstTitle.indexOf(":");
  if (colonIdx > 2) return firstTitle.slice(0, colonIdx).trim();
  const dashIdx = firstTitle.indexOf(" \u2014 ");
  if (dashIdx > 2) return firstTitle.slice(0, dashIdx).trim();
  const prefixes = items
    .map((m) => (m.symbol || "").split(/[-<>]/)[0]?.trim())
    .filter((s): s is string => Boolean(s));
  if (prefixes.length > 0 && prefixes.every((p) => p === prefixes[0])) {
    return `${prefixes[0]} Settlement Range`;
  }
  return `Range Cluster ${groupId}`;
}

function appendQueryParam(href: string, key: string, value: string): string {
  const sep = href.includes("?") ? "&" : "?";
  return `${href}${sep}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

/**
 * Critic P1 Thin-Inventory Dynamic Category Pills:
 * Always includes `"all"`, plus ONLY categories with `count >= 2`.
 * NEVER returns or renders numeric counts inside pills.
 */
export function deriveDynamicPredictCategories(
  items: readonly Pick<FeedCardItem, "category">[]
): Array<{ id: PredictCategoryKey; label: string }> {
  const counts = new Map<BaseCategoryKey, number>();
  for (const item of items) {
    counts.set(item.category, (counts.get(item.category) ?? 0) + 1);
  }
  const pills: Array<{ id: PredictCategoryKey; label: string }> = [
    { id: "all", label: CATEGORY_LABELS.all },
  ];
  const order: Array<BaseCategoryKey> = ["culture", "crypto", "macro", "markets"];
  for (const key of order) {
    if ((counts.get(key) ?? 0) >= 2) {
      pills.push({ id: key, label: CATEGORY_LABELS[key] });
    }
  }
  return pills;
}

function liveSparklineFor(m: ExtendedMarketDto): readonly number[] | undefined {
  const snap = telemetryStore.getMarketSnapshot(m.marketId);
  if (snap?.sparkline && snap.sparkline.length >= 2) {
    return snap.sparkline;
  }
  return m.sparkline;
}

function normalizeProbUnit(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  const pct = v <= 1.05 ? v * 100 : v;
  return Math.max(0.1, Math.min(99.9, pct));
}

function buildSmoothCurvePaths(
  values: readonly number[] | undefined,
  fallbackProb: number,
  width: number,
  height: number,
  padX: number,
  padTop: number,
  padBottom: number
): { linePath: string; areaPath: string } {
  const rawSrc =
    values && values.length >= 2
      ? values.map(normalizeProbUnit)
      : [normalizeProbUnit(fallbackProb), normalizeProbUnit(fallbackProb)];

  let min = rawSrc[0]!;
  let max = rawSrc[0]!;
  for (const v of rawSrc) {
    if (v < min) min = v;
    if (v > max) max = v;
  }

  const span = max - min;
  const plotW = Math.max(1, width - padX * 2);
  const plotH = Math.max(1, height - padTop - padBottom);
  const clampY = (y: number) => Math.max(padTop, Math.min(height - padBottom, y));

  const pts = rawSrc.map((v, i) => {
    const x = padX + (i / Math.max(1, rawSrc.length - 1)) * plotW;
    const norm = span > 1e-6 ? (v - min) / span : 0.5;
    const y = padTop + (1 - norm) * plotH;
    return { x, y };
  });

  let linePath = `M${pts[0]!.x.toFixed(1)} ${pts[0]!.y.toFixed(1)}`;
  if (pts.length === 2) {
    linePath += ` L${pts[1]!.x.toFixed(1)} ${pts[1]!.y.toFixed(1)}`;
  } else {
    const tension = 0.22;
    for (let i = 0; i < pts.length - 1; i += 1) {
      const p0 = pts[Math.max(0, i - 1)]!;
      const p1 = pts[i]!;
      const p2 = pts[i + 1]!;
      const p3 = pts[Math.min(pts.length - 1, i + 2)]!;
      const cp1x = p1.x + (p2.x - p0.x) * tension;
      const cp1y = clampY(p1.y + (p2.y - p0.y) * tension);
      const cp2x = p2.x - (p3.x - p1.x) * tension;
      const cp2y = clampY(p2.y - (p3.y - p1.y) * tension);
      linePath += ` C${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
  }

  const first = pts[0]!;
  const last = pts[pts.length - 1]!;
  const areaPath = `${linePath} L${last.x.toFixed(1)} ${height.toFixed(1)} L${first.x.toFixed(1)} ${height.toFixed(1)} Z`;

  return { linePath, areaPath };
}

const BinarySparklineSvg: React.FC<{
  values?: readonly number[];
  deltaBps?: number | null;
  fallbackProb: number;
}> = ({ values, deltaBps, fallbackProb }) => {
  const gradId = useId();
  const { linePath, areaPath } = useMemo(
    () => buildSmoothCurvePaths(values, fallbackProb, 120, 52, 2, 6, 6),
    [values, fallbackProb]
  );

  const falling = deltaBps !== null && deltaBps !== undefined && deltaBps < 0;
  const stroke = falling ? "var(--nadir)" : "var(--zenith)";

  return (
    <svg
      className="predict-card-sparkline"
      width="120"
      height="52"
      viewBox="0 0 120 52"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={stroke} stopOpacity="0.16" />
          <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
        </linearGradient>
      </defs>
      <path d={areaPath} fill={`url(#${gradId})`} />
      <path
        d={linePath}
        fill="none"
        stroke={stroke}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
};

function computeAmmLiquidityRatio(m: ExtendedMarketDto): number {
  const l0 = q64ToDisplayNumber(safeBigIntLocal(m.ammL0Q64), 100n);
  const lEff = q64ToDisplayNumber(safeBigIntLocal(m.ammLEffQ64), 100n);
  if (l0 > 0 && lEff > 0) {
    return Math.max(0.15, Math.min(1, lEff / l0));
  }
  const dEffUsd = Number(safeBigIntLocal(m.dEffMicroUsdc)) / 1e6;
  return Math.max(0.25, Math.min(1, dEffUsd / 50_000));
}

function effectiveLiquidityMicro(m: ExtendedMarketDto): bigint {
  const dEff = safeBigIntLocal(m.dEffMicroUsdc);
  if (dEff > 0n) return dEff;
  const vault = safeBigIntLocal(m.totalVaultUsdcMicro);
  if (vault > 0n) return vault;
  const bond = safeBigIntLocal(m.microSlab?.bondMicroUsdc);
  if (bond > 0n) return bond;
  return 0n;
}

function formatResolveCaption(expiryTsS: number | undefined | null): string {
  if (!expiryTsS || !Number.isFinite(expiryTsS)) return "Open";
  const label = formatTimeUntil(expiryTsS);
  if (label === "Expired") return "Expired";
  return `Resolves in ${label}`;
}

/**
 * V7.2 Smart Contested-Liquidity Hero Selection:
 * Prefer non-expired standalone binary markets with live mid probability in [1000, 9000] bps (10%..90%),
 * sorted by highest effective liquidity (tie-breaking on marketId === 3 first, then lowest marketId).
 * If no market is in [1000, 9000], fall back to marketId === 3 or highest liquidity.
 */
export function selectFeaturedHeroMarket(
  predictMarkets: readonly ExtendedMarketDto[]
): ExtendedMarketDto | null {
  const standalones = predictMarkets.filter((m) => !(m.simplex && m.simplex.nOutcomes > 1));
  if (standalones.length === 0) return null;

  const nowMs = Date.now();
  const nonExpired = standalones.filter(
    (m) => !m.expiryTsS || m.expiryTsS <= 0 || m.expiryTsS * 1000 > nowMs
  );
  const activePool = nonExpired.length > 0 ? nonExpired : standalones;

  const contested = activePool.filter((m) => {
    const midBps = liveMidBpsFor(m);
    return midBps >= 1_000 && midBps <= 9_000;
  });

  if (contested.length > 0) {
    return (
      [...contested].sort((a, b) => {
        const da = effectiveLiquidityMicro(a);
        const db = effectiveLiquidityMicro(b);
        if (db !== da) return db > da ? 1 : -1;
        if (a.marketId === 3 && b.marketId !== 3) return -1;
        if (b.marketId === 3 && a.marketId !== 3) return 1;
        return a.marketId - b.marketId;
      })[0] ?? null
    );
  }

  const mkt3 = activePool.find((m) => m.marketId === 3);
  if (mkt3) return mkt3;

  return (
    [...activePool].sort((a, b) => {
      const da = effectiveLiquidityMicro(a);
      const db = effectiveLiquidityMicro(b);
      if (db !== da) return db > da ? 1 : -1;
      return a.marketId - b.marketId;
    })[0] ?? null
  );
}

/**
 * MERIDIAN V7 Predict Discovery Feed (`/predict`, Frontier-Lab Vellum, `max-w: 1280px`).
 * Strictly scoped to Binary & Multi-Outcome Cluster markets (ZERO Perps leakage).
 */
export const PredictFeedPage: React.FC<PredictFeedPageProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <PredictFeedPageInner {...props} />
      </Router>
    );
  }
  return <PredictFeedPageInner {...props} />;
};

const PredictFeedPageInner: React.FC<PredictFeedPageProps> = ({
  markets,
  hyperMarkets: hyperMarketsProp,
  activityEvents,
  recentFills,
  walletConnected,
  walletPubkeyStr,
  gatewayUrl,
  callerMarginPubkey,
  submitting,
  rebalancingSimplex,
  xrayMode = false,
  onConfirmQuickBet,
  onExecuteHyperSimplexTrade,
  onRebalanceSimplex,
  onOpenCreateMarket,
}) => {
  const [, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;
  const isDesk = depthRail.hasProvider && depthRail.isDesk;
  const offlineSimActive =
    depthRail.hasProvider && Boolean((extras as { isOfflineFallback?: boolean }).isOfflineFallback);
  const canTrade = walletConnected || offlineSimActive;
  const hyperMarkets = useMemo<readonly HyperSimplexWithMeta[]>(() => {
    const raw =
      hyperMarketsProp && hyperMarketsProp.length > 0
        ? (hyperMarketsProp as readonly HyperSimplexWithMeta[])
        : ((extras.hyperMarkets ?? []) as unknown as readonly HyperSimplexWithMeta[]);
    return raw.filter((hm) => isCuratedHyperMarket(hm));
  }, [hyperMarketsProp, extras.hyperMarkets]);

  const [searchQuery, setSearchQuery] = useState<string>("");
  const [category, setCategory] = useState<PredictCategoryKey>(() => {
    if (typeof window === "undefined") return "all";
    const raw = new URLSearchParams(window.location.search).get("cat")?.toLowerCase();
    if (
      raw === "culture" ||
      raw === "crypto" ||
      raw === "macro" ||
      raw === "ranges" ||
      raw === "multi" ||
      raw === "markets"
    ) {
      return raw;
    }
    return "all";
  });
  const [scope, setScope] = useState<PredictScopeKey>("all");
  const [sortBy, setSortBy] = useState<PredictSortKey>("featured");
  const [pulseTab, setPulseTab] = useState<PulseTabKey>("tape");
  const [quickBetTarget, setQuickBetTarget] = useState<{
    scope: "hero" | "card";
    marketId: number;
    isNo: boolean;
  } | null>(null);

  // Soft Iris Lilac ExecutionSheet state for Hyper-Simplex & binary sheet trades
  const [sheetHyper, setSheetHyper] = useState<{
    market: HyperSimplexMarketSummary & { title?: string; slug?: string; outcomeLabels?: string[] };
    outcomeIdx: number;
    isNo: 0 | 1;
  } | null>(null);
  const [sheetAmountStr, setSheetAmountStr] = useState<string>("25");
  const [sheetSubmitting, setSheetSubmitting] = useState<boolean>(false);

  // Strict World Discipline: ONLY active, curated Predict-world markets (hides expired/untitled stress slabs)
  const predictMarkets = useMemo(
    () => markets.filter((m) => isCuratedPredictMarket(m)),
    [markets]
  );

  // Build unified feed items (standalone binaries + grouped Simplex clusters)
  const allFeedItems = useMemo<FeedCardItem[]>(() => {
    const items: FeedCardItem[] = [];
    const clustersByGroup = new Map<number, ExtendedMarketDto[]>();

    for (const m of predictMarkets) {
      if (m.simplex && m.simplex.nOutcomes > 1) {
        const list = clustersByGroup.get(m.simplex.groupId) ?? [];
        list.push(m);
        clustersByGroup.set(m.simplex.groupId, list);
      } else {
        items.push({
          kind: "binary",
          id: `bin-${m.marketId}`,
          market: m,
          category: classifyMarketCategory(m),
          isCommunity: Boolean(m.microSlab?.isolated || m.isCommunity),
          liquidityMicro: effectiveLiquidityMicro(m),
          expiryTsS: m.expiryTsS || 0,
        });
      }
    }

    for (const [groupId, groupMembers] of clustersByGroup.entries()) {
      const sortedMembers = [...groupMembers].sort(
        (a, b) => (a.simplex?.outcomeIdx ?? 0) - (b.simplex?.outcomeIdx ?? 0)
      );
      const anchor =
        sortedMembers.find((m) => m.simplex && m.simplex.anchorMktId === m.marketId) ??
        sortedMembers[0]!;
      const nOutcomes = anchor.simplex?.nOutcomes ?? sortedMembers.length;
      const fullMask = (1 << nOutcomes) - 1;
      const initMask = anchor.simplex?.initMask ?? anchor.simplexInitMask;
      const isCommunity = sortedMembers.some((m) => Boolean(m.microSlab?.isolated || m.isCommunity));
      const incompleteCluster =
        initMask !== undefined && initMask > 0 && (initMask & fullMask) !== fullMask;
      if (incompleteCluster) {
        const isCreator =
          (Boolean(walletPubkeyStr) && anchor.creatorPubkey === walletPubkeyStr) ||
          isMicroSlabCreator(
            callerMarginPubkey,
            walletPubkeyStr,
            anchor.microSlab?.creatorMarginKeyPrefix
          );
        if (!isCreator) continue;
      }

      const totalLiq = sortedMembers.reduce(
        (acc, m) => acc + safeBigIntLocal(m.dEffMicroUsdc),
        0n
      );
      const minExpiry = sortedMembers.reduce((min, m) => {
        if (!m.expiryTsS) return min;
        return min === 0 ? m.expiryTsS : Math.min(min, m.expiryTsS);
      }, 0);
      items.push({
        kind: "cluster",
        id: `cluster-${groupId}`,
        groupId,
        items: sortedMembers,
        heading: deriveClusterHeading(sortedMembers, groupId),
        category: classifyMarketCategory(sortedMembers[0]!),
        isCommunity,
        incompleteCluster,
        liquidityMicro: totalLiq,
        expiryTsS: minExpiry,
      });
    }

    // Merge 2..64 outcome Hyper-Simplex markets into /predict discovery feed
    for (const hm of hyperMarkets) {
      const poolSumMicro = (hm.poolYesMicro ?? []).reduce(
        (acc, v) => acc + safeBigIntLocal(v),
        0n
      );
      const totalLiq =
        poolSumMicro > 0n ? poolSumMicro : safeBigIntLocal(hm.totalMintedMicroSets);
      items.push({
        kind: "hyper",
        id: `hyper-${hm.eventId}`,
        hyper: hm,
        heading: hm.title ?? `Multi-Outcome Event #${hm.eventId} (${hm.nOutcomes} Outcomes)`,
        category: classifyHyperCategory(hm),
        isCommunity: false,
        liquidityMicro: totalLiq,
        expiryTsS: hm.expiryTsS || 0,
      });
    }

    return items;
  }, [predictMarkets, hyperMarkets, walletPubkeyStr, callerMarginPubkey]);

  // Dynamic category pills (zero counts) + Ranges / Multi-Outcome pills when present
  const categoryPills = useMemo(() => {
    const base = deriveDynamicPredictCategories(allFeedItems);
    const hasRanges = allFeedItems.some((item) => item.kind === "cluster");
    const hasMulti = allFeedItems.some((item) => item.kind === "hyper");
    const next = [...base];
    const marketsIdx = next.findIndex((p) => p.id === "markets");
    let insertAt = marketsIdx >= 0 ? marketsIdx : next.length;
    if (hasRanges) {
      next.splice(insertAt, 0, { id: "ranges" as const, label: CATEGORY_LABELS.ranges });
      insertAt += 1;
    }
    if (hasMulti) {
      next.splice(insertAt, 0, { id: "multi" as const, label: CATEGORY_LABELS.multi });
    }
    return next;
  }, [allFeedItems]);

  const effectiveCategory: PredictCategoryKey = categoryPills.some((p) => p.id === category)
    ? category
    : "all";

  // Featured Hero Spotlight: V7.2 smart contested-liquidity selection
  const heroMarket = useMemo<ExtendedMarketDto | null>(
    () => selectFeaturedHeroMarket(predictMarkets),
    [predictMarkets]
  );

  const visibleItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = allFeedItems.filter((item) => {
      if (scope === "verified" && item.isCommunity) return false;
      if (scope === "community" && !item.isCommunity) return false;
      if (effectiveCategory === "ranges") {
        if (item.kind !== "cluster") return false;
      } else if (effectiveCategory === "multi") {
        if (item.kind !== "hyper") return false;
      } else if (effectiveCategory !== "all" && item.category !== effectiveCategory) {
        return false;
      }
      if (q.length > 0) {
        if (item.kind === "binary") {
          const hay = `${item.market.symbol} ${item.market.title} ${item.market.resolutionSummary ?? ""}`.toLowerCase();
          return hay.includes(q);
        }
        if (item.kind === "hyper") {
          const labels = (item.hyper.outcomeLabels ?? []).join(" ");
          const hay = `${item.heading} ${labels} hyper-${item.hyper.eventId}`.toLowerCase();
          return hay.includes(q);
        }
        const hay = `${item.heading} ${item.items.map((m) => `${m.symbol} ${m.title}`).join(" ")}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    });

    const sorted = [...filtered];
    if (sortBy === "featured") {
      const rankOf = (item: FeedCardItem): number => {
        if (item.kind === "binary") {
          if (item.market.slug && VIRAL_CULTURE_SLUGS.has(item.market.slug.toLowerCase())) return 0;
          if (!item.isCommunity) return 1;
          if (item.market.slug && item.market.resolutionSummary) return 2;
          return 3;
        }
        if (item.kind === "cluster" || item.kind === "hyper") return 1;
        return 2;
      };
      sorted.sort((a, b) => rankOf(a) - rankOf(b));
    } else if (sortBy === "ending") {
      sorted.sort((a, b) => {
        const ea = a.expiryTsS > 0 ? a.expiryTsS : Number.MAX_SAFE_INTEGER;
        const eb = b.expiryTsS > 0 ? b.expiryTsS : Number.MAX_SAFE_INTEGER;
        return ea - eb;
      });
    } else if (sortBy === "liquidity") {
      sorted.sort((a, b) =>
        b.liquidityMicro > a.liquidityMicro ? 1 : b.liquidityMicro < a.liquidityMicro ? -1 : 0
      );
    }
    return sorted;
  }, [allFeedItems, scope, effectiveCategory, searchQuery, sortBy]);

  // Consolidated Market Pulse datasets
  const resolvingSoon = useMemo(() => {
    return [...allFeedItems]
      .filter((i) => i.expiryTsS > 0)
      .sort((a, b) => a.expiryTsS - b.expiryTsS)
      .slice(0, 6);
  }, [allFeedItems]);

  const biggestMovers = useMemo(() => {
    return [...predictMarkets]
      .sort((a, b) => {
        const ra = a.change24hBps ?? a.sessionChangeBps ?? null;
        const rb = b.change24hBps ?? b.sessionChangeBps ?? null;
        if (ra === null && rb === null) return a.marketId - b.marketId;
        if (ra === null) return 1;
        if (rb === null) return -1;
        return Math.abs(rb) - Math.abs(ra) || a.marketId - b.marketId;
      })
      .slice(0, 6);
  }, [predictMarkets]);

  const toggleQuickBet = (targetScope: "hero" | "card", marketId: number, isNo: boolean) => {
    setQuickBetTarget((prev) => {
      if (prev && prev.scope === targetScope && prev.marketId === marketId && prev.isNo === isNo) {
        return null;
      }
      return { scope: targetScope, marketId, isNo };
    });
  };

  const handleRebalance = async (groupId: number, clusterItems: ExtendedMarketDto[]) => {
    try {
      await onRebalanceSimplex(groupId, clusterItems);
    } catch {
      // Upstream workspace handler surfaces error toast.
    }
  };

  const showHero = Boolean(
    heroMarket && searchQuery.trim() === "" && effectiveCategory === "all" && scope !== "community"
  );

  // Dedup featured hero out of the card grid so the hero event NEVER appears twice
  const gridItems = useMemo(() => {
    if (!showHero || !heroMarket) return visibleItems;
    return visibleItems.filter(
      (item) => !(item.kind === "binary" && item.market.marketId === heroMarket.marketId)
    );
  }, [visibleItems, showHero, heroMarket]);

  return (
    <main className="predict-page" data-world="predict">
      {/* 1. Editorial Header & Filter Bar (zero eyebrow kickers) */}
      <header className="predict-header">
        <div className="predict-header-top">
          <div className="predict-opener-wrap">
            <h1 className="predict-opener">Prediction Markets</h1>
            <p className="predict-opener-sub">
              Bet Yes or No on live crypto, macro, and 2 to 64 outcome events with deep liquidity and automatic payouts.
            </p>
          </div>

          <div className="predict-header-controls">
            <div className="input-box predict-search-box">
              <Search size={16} strokeWidth={1.75} className="predict-search-icon" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search prediction events"
                placeholder="Search events..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            {onOpenCreateMarket && (
              <button
                type="button"
                className="btn btn-noon predict-create-btn"
                onClick={onOpenCreateMarket}
              >
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
                <span>Create Market</span>
              </button>
            )}
          </div>
        </div>

        <div className="cad-rule" aria-hidden="true" />

        <div className="predict-filter-bar">
          <div className="predict-category-pills" role="group" aria-label="Event categories">
            {categoryPills.map((pill) => (
              <button
                key={pill.id}
                type="button"
                className={`chip chip-btn ${effectiveCategory === pill.id ? "is-active" : ""}`}
                aria-pressed={effectiveCategory === pill.id}
                onClick={() => setCategory(pill.id)}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div className="predict-filter-right">
            <SegmentedControl
              variant="pills"
              size="sm"
              ariaLabel="Market verification scope"
              className="predict-scope-control"
              options={SCOPE_OPTIONS}
              value={scope}
              onChange={setScope}
            />

            <SegmentedControl
              variant="pills"
              size="sm"
              ariaLabel="Sort events"
              className="predict-sort-control"
              options={SORT_OPTIONS}
              value={sortBy}
              onChange={setSortBy}
            />
          </div>
        </div>
      </header>

      <LiveFairLaunchesStrip
        world="predict"
        xrayMode={effectiveXray}
        ownerPubkey={walletPubkeyStr}
        gatewayUrl={gatewayUrl}
      />

      {/* 2. Asymmetric 60 / 40 Featured Event Hero with Living ASCII Probability Field */}
      {showHero && heroMarket && (() => {
        const midBps = liveMidBpsFor(heroMarket);
        const { yesAskBps, noAskBps } = bestBookAsksFor(heroMarket.marketId);
        const quote = formatPredictQuote(midBps, yesAskBps, noAskBps);
        const deltaBps = heroMarket.change24hBps ?? heroMarket.sessionChangeBps ?? null;
        const heroTrayOpen =
          quickBetTarget?.scope === "hero" && quickBetTarget.marketId === heroMarket.marketId;
        const heroYesActive = heroTrayOpen && !quickBetTarget?.isNo;
        const heroNoActive = heroTrayOpen && Boolean(quickBetTarget?.isNo);
        const heroHref = marketToRoute(heroMarket);
        const heroSparkline = liveSparklineFor(heroMarket);
        const heroLiqMicro = effectiveLiquidityMicro(heroMarket);
        const heroDirection =
          deltaBps === null || deltaBps === 0 ? "flat" : deltaBps > 0 ? "up" : "down";

        return (
          <section
            className="predict-hero"
            aria-label="Featured prediction spotlight"
            data-hero-market-id={heroMarket.marketId}
          >
            <div className="predict-hero-left">
              <div className="predict-hero-top">
                <div className="predict-hero-kicker">
                  <EventEmblem market={heroMarket} size={40} />
                  <span className="predict-cat-pill">
                    {CATEGORY_LABELS[classifyMarketCategory(heroMarket)]}
                  </span>
                  <span className="predict-hero-meta">
                    {deltaBps !== null && (
                      <>
                        <span
                          className={`num ${
                            deltaBps > 0 ? "tone-zenith" : deltaBps < 0 ? "tone-nadir" : ""
                          }`}
                        >
                          {`${formatBpsPct(deltaBps, true, 1)} 24h`}
                        </span>
                        <span aria-hidden="true">{"\u00B7"}</span>
                      </>
                    )}
                    <span className="num">
                      {`${formatCompactUsd(heroLiqMicro)} liquidity`}
                    </span>
                    <span aria-hidden="true">{"\u00B7"}</span>
                    <span className="num">{formatResolveCaption(heroMarket.expiryTsS)}</span>
                    <span aria-hidden="true">{"\u00B7"}</span>
                    <span>{formatOracleLabel(heroMarket, isDesk || effectiveXray)}</span>
                  </span>
                </div>

                <h2 className="predict-hero-title">
                  <Link href={heroHref}>{heroMarket.title || heroMarket.symbol}</Link>
                </h2>
              </div>

              <div className="predict-hero-field">
                <AsciiProbabilityField
                  sparkline={heroSparkline && heroSparkline.length > 0 ? heroSparkline : [midBps / 10_000]}
                  probability={midBps / 10_000}
                  liquidityRatio={computeAmmLiquidityRatio(heroMarket)}
                  liquidityUsd={Number(heroLiqMicro) / 1e6}
                  direction={heroDirection}
                  label={`${heroMarket.title || heroMarket.symbol} probability field`}
                  height={144}
                />
              </div>
            </div>

            <div className="predict-hero-right">
              <div className="predict-hero-odds-block">
                <div className="predict-hero-odds-figure">
                  <LuneGlyph p={midBps / 10_000} size={44} />
                  <div className="predict-hero-odds-stack">
                    <div className="predict-hero-odds-value">
                      <RollingNum
                        value={midBps / 100}
                        suffix="%"
                        format={{ maximumFractionDigits: 0 }}
                      />
                    </div>
                    <div className="predict-hero-odds-label">chance</div>
                  </div>
                </div>
              </div>

              <div className="predict-hero-trade-stack">
                <div className="predict-hero-actions">
                  <button
                    type="button"
                    className={`btn predict-split-btn ${
                      heroYesActive ? "btn-zenith" : "predict-split-yes"
                    }`}
                    aria-expanded={heroYesActive}
                    onClick={() => toggleQuickBet("hero", heroMarket.marketId, false)}
                  >
                    <span>Yes</span>{" "}
                    <span className="num">{quote.yesAskCents}</span>
                  </button>
                  <button
                    type="button"
                    className={`btn predict-split-btn ${
                      heroNoActive ? "btn-nadir" : "predict-split-no"
                    }`}
                    aria-expanded={heroNoActive}
                    onClick={() => toggleQuickBet("hero", heroMarket.marketId, true)}
                  >
                    <span>No</span>{" "}
                    <span className="num">{quote.noAskCents}</span>
                  </button>
                </div>

                <QuickBetTray
                  market={heroMarket}
                  open={heroTrayOpen}
                  isNo={Boolean(quickBetTarget?.isNo)}
                  midBps={midBps}
                  bestYesAskBps={yesAskBps}
                  bestNoAskBps={noAskBps}
                  walletConnected={walletConnected}
                  submitting={submitting}
                  xrayMode={effectiveXray}
                  onClose={() => setQuickBetTarget(null)}
                  onConfirmQuickBet={onConfirmQuickBet}
                />
              </div>

              <Link href={heroHref} className="predict-hero-link">
                <span>View full event</span>
                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </Link>
            </div>
          </section>
        );
      })()}

      {/* 3. Equal-Height Event Grid */}
      {(gridItems.length > 0 || !showHero) && (
        <section aria-label="Active prediction events">
          {gridItems.length === 0 ? (
            <div className="predict-panel">
              <div className="predict-tape-empty">
                {predictMarkets.length === 0 ? (
                  "Loading live prediction markets\u2026"
                ) : (
                  <div className="predict-empty-stack">
                    <span>No prediction events match your filter.</span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        setSearchQuery("");
                        setCategory("all");
                        setScope("all");
                      }}
                    >
                      Clear filter
                    </button>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="predict-feed-grid">
              {gridItems.map((item) => {
                if (item.kind === "binary") {
                  const m = item.market;
                  const midBps = liveMidBpsFor(m);
                  const yesPct = Math.max(0, Math.min(100, midBps / 100));
                  const { yesAskBps, noAskBps } = bestBookAsksFor(m.marketId);
                  const quote = formatPredictQuote(midBps, yesAskBps, noAskBps);
                  const deltaBps = m.change24hBps ?? m.sessionChangeBps ?? null;
                  const trayOpen =
                    quickBetTarget?.scope === "card" && quickBetTarget.marketId === m.marketId;
                  const cardYesActive = trayOpen && !quickBetTarget?.isNo;
                  const cardNoActive = trayOpen && Boolean(quickBetTarget?.isNo);
                  const eventHref = marketToRoute(m);
                  const sparkValues = liveSparklineFor(m);
                  const edgeLabel = m.linkedMarketId
                    ? "Cross-margin w/ Perps"
                    : !item.isCommunity && midBps >= 800 && midBps <= 9_500
                      ? "Boost 2\u00D7\u201310\u00D7"
                      : null;

                  return (
                    <article key={item.id} className="predict-card" data-market-id={m.marketId}>
                      <div className="predict-card-body">
                        <div className="predict-card-head">
                          <EventEmblem market={m} size={40} />
                          <div className="predict-card-head-text">
                            <div className="predict-card-kicker-row">
                              <span className="pillar-pill" data-pillar="predict">
                                {CATEGORY_LABELS[item.category]}
                              </span>
                              {item.isCommunity && (
                                <span className="label-meta">
                                  {effectiveXray
                                    ? "Compact Slab (0x07/0x4A)"
                                    : isDesk
                                      ? "1¢–99¢ Isolated Slab"
                                      : "Community"}
                                </span>
                              )}
                              {deltaBps !== null && (
                                <span
                                  className={`num label-meta ${
                                    deltaBps > 0 ? "tone-zenith" : deltaBps < 0 ? "tone-nadir" : ""
                                  }`}
                                >
                                  {formatBpsPct(deltaBps, true, 1)}
                                </span>
                              )}
                            </div>
                            <h2 className="predict-card-title">
                              <Link href={eventHref} className="predict-card-title-link">
                                {m.title || m.symbol}
                              </Link>
                            </h2>
                          </div>
                        </div>

                        <div className="predict-card-signal">
                          <div className="predict-card-odds-row">
                            <div className="predict-card-odds">
                              <LuneGlyph p={midBps / 10_000} size={28} />
                              <div className="predict-card-odds-text">
                                <span className="predict-card-odds-num num">{quote.cardChancePct}</span>
                                <span className="predict-card-odds-unit">chance</span>
                              </div>
                            </div>

                            <BinarySparklineSvg
                              values={sparkValues}
                              deltaBps={deltaBps}
                              fallbackProb={midBps / 10_000}
                            />
                          </div>

                          <div className="predict-ratio-bar" aria-hidden="true">
                            <svg
                              className="predict-ratio-svg"
                              viewBox="0 0 100 4"
                              preserveAspectRatio="none"
                            >
                              <rect x="0" y="0" width="100" height="4" rx="2" className="predict-ratio-no-rect" />
                              <rect
                                x="0"
                                y="0"
                                width={Math.max(2, yesPct)}
                                height="4"
                                rx="2"
                                className="predict-ratio-yes-rect"
                              />
                            </svg>
                          </div>
                        </div>

                        <div className="predict-card-actions">
                          <button
                            type="button"
                            className={`btn predict-split-btn ${
                              cardYesActive ? "btn-zenith" : "predict-split-yes"
                            }`}
                            aria-expanded={cardYesActive}
                            onClick={() => toggleQuickBet("card", m.marketId, false)}
                          >
                            <span>Yes</span>{" "}
                            <span className="num">{quote.yesAskCents}</span>
                          </button>
                          <button
                            type="button"
                            className={`btn predict-split-btn ${
                              cardNoActive ? "btn-nadir" : "predict-split-no"
                            }`}
                            aria-expanded={cardNoActive}
                            onClick={() => toggleQuickBet("card", m.marketId, true)}
                          >
                            <span>No</span>{" "}
                            <span className="num">{quote.noAskCents}</span>
                          </button>
                        </div>

                        <QuickBetTray
                          market={m}
                          open={trayOpen}
                          isNo={Boolean(quickBetTarget?.isNo)}
                          midBps={midBps}
                          bestYesAskBps={yesAskBps}
                          bestNoAskBps={noAskBps}
                          walletConnected={walletConnected}
                          submitting={submitting}
                          xrayMode={effectiveXray}
                          onClose={() => setQuickBetTarget(null)}
                          onConfirmQuickBet={onConfirmQuickBet}
                        />
                      </div>

                      <footer className="predict-card-footer">
                        <span className="num">
                          {`${formatCompactUsd(effectiveLiquidityMicro(m))} liquidity \u00B7 ${formatTimeUntil(m.expiryTsS)}`}
                        </span>
                        <span className="predict-card-footer-right">
                          {edgeLabel ? (
                            <span className="predict-card-edge-tag">{edgeLabel}</span>
                          ) : (
                            <span>{formatOracleLabel(m, isDesk || effectiveXray)}</span>
                          )}
                        </span>
                      </footer>
                    </article>
                  );
                }

                // Hyper-Simplex 2..64 Outcome Market Card (constellation colors ONLY + Soft Iris Lilac ExecutionSheet)
                if (item.kind === "hyper") {
                  const hm = item.hyper;
                  const elimMask = safeBigInt(hm.eliminatedMask, 0n);
                  const hyperHref = hyperToRoute(hm);
                  const hyperSegments: SpectralRangeSegment[] = Array.from(
                    { length: hm.nOutcomes },
                    (_, idx) => {
                      const eliminated = (elimMask & (1n << BigInt(idx))) !== 0n;
                      const prob = (hm.cachedProbBps[idx] ?? 0) / 10_000;
                      const liqUsd = Number(safeBigIntLocal(hm.poolYesMicro?.[idx])) / 1e6;
                      return {
                        id: `${hm.eventId}-${idx}`,
                        label: hm.outcomeLabels?.[idx] ?? `Outcome #${idx + 1}`,
                        probability: eliminated ? 0 : prob,
                        liquidityUsd: liqUsd,
                        eliminated,
                        colorIndex: idx,
                      };
                    }
                  );
                  const eliminatedCount = hyperSegments.filter((s) => s.eliminated).length;
                  const sumProb = hyperSegments.reduce((acc, s) => acc + s.probability, 0);

                  return (
                    <article
                      key={item.id}
                      className="predict-card predict-card-cluster"
                      data-hyper-event={hm.eventId}
                    >
                      <div className="predict-card-body">
                        <div className="predict-card-head">
                          <EventEmblem kind="cluster" size={40} />
                          <div className="predict-card-head-text">
                            <div className="predict-card-kicker-row">
                              <span className="pillar-pill" data-pillar="predict">
                                {`${hm.nOutcomes} Outcomes`}
                              </span>
                              <span className="label-meta num">
                                {effectiveXray
                                  ? `0x48/0x49 · 4,096 B POD`
                                  : eliminatedCount > 0
                                    ? `${hm.nOutcomes - eliminatedCount} active · ${eliminatedCount} out`
                                    : `${hm.nOutcomes} outcomes live`}
                              </span>
                            </div>
                            <h2 className="predict-card-title">
                              <Link href={hyperHref} className="predict-card-title-link">
                                {item.heading}
                              </Link>
                            </h2>
                          </div>
                        </div>

                        <SpectralRangeBar
                          segments={hyperSegments}
                          sumProbability={sumProb}
                          onSelect={(segId) => {
                            const idx = Number(segId.split("-")[1] ?? 0);
                            if (hyperSegments[idx]?.eliminated) return;
                            setSheetHyper({ market: hm, outcomeIdx: idx, isNo: 0 });
                          }}
                          xrayMode={effectiveXray}
                          compact
                        />

                        {/* Full outcome list (no .slice(0,5) cap; scrollable for 12..64 outcomes) */}
                        <div className="cluster-rows cluster-rows-scroll">
                          {hyperSegments.map((seg, idx) => {
                            const pct = seg.probability * 100;
                            const yesC = Math.max(1, Math.min(99, Math.round(pct)));
                            return (
                              <div
                                key={seg.id}
                                className={`cluster-outcome-row${seg.eliminated ? " is-eliminated" : ""}`}
                              >
                                <Link href={`${hyperHref}?outcome=${idx}`} className="cluster-outcome-id">
                                  <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" className="cluster-dot-svg">
                                    <circle
                                      cx="4"
                                      cy="4"
                                      r="4"
                                      fill={seg.eliminated ? "var(--fg-3)" : hyperOutcomeFillColor(idx)}
                                    />
                                  </svg>
                                  <span className="cluster-outcome-name">{seg.label}</span>
                                </Link>
                                <div className="cluster-outcome-right">
                                  <span className="cluster-outcome-pct num">
                                    {seg.eliminated ? "Out" : `${pct.toFixed(1)}%`}
                                  </span>
                                  {!seg.eliminated && (
                                    <>
                                      <button
                                        type="button"
                                        className="cluster-quick-link"
                                        aria-label={`Yes ${yesC}¢ on ${seg.label}`}
                                        onClick={() => setSheetHyper({ market: hm, outcomeIdx: idx, isNo: 0 })}
                                      >
                                        {`Yes ${yesC}¢`}
                                      </button>
                                      <button
                                        type="button"
                                        className="cluster-quick-link"
                                        aria-label={`No ${100 - yesC}¢ on ${seg.label}`}
                                        onClick={() => setSheetHyper({ market: hm, outcomeIdx: idx, isNo: 1 })}
                                      >
                                        {`No ${100 - yesC}¢`}
                                      </button>
                                    </>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      <footer className="predict-card-footer">
                        <span className="num">
                          {`${formatCompactUsd(item.liquidityMicro)} liquidity \u00B7 ${formatTimeUntil(hm.expiryTsS)}`}
                        </span>
                        <span className="predict-card-footer-right">
                          <Link href={hyperHref} className="quick-bet-full-link">
                            <span>{`Open all ${hm.nOutcomes}`}</span>
                            <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                          </Link>
                        </span>
                      </footer>
                    </article>
                  );
                }

                // Multi-Outcome Range Cluster Card (STRICTLY Constellation --o1..--o8; ZERO Zenith/Nadir!)
                const probs = item.items.map((m) => liveMidBpsFor(m) / 100);
                const sumPct = probs.reduce((acc, p) => acc + p, 0);
                const arbGapPct = Math.abs(sumPct - 100);
                const showArbRibbon = arbGapPct > 0.5;
                const clusterHref = marketToRoute(item.items[0]!);
                const hasLinkedPerp = item.items.some((m) => Boolean(m.linkedMarketId));
                const spectralSegments: SpectralRangeSegment[] = item.items.map((member, idx) => ({
                  id: String(member.marketId),
                  label: extractOutcomeLabel(member, idx),
                  probability: (probs[idx] ?? 0) / 100,
                  liquidityUsd: Number(safeBigIntLocal(member.dEffMicroUsdc)) / 1e6,
                  colorIndex: idx,
                }));

                const clusterAnchor = item.items[0]!;
                const isCategoricalCluster = clusterAnchor.resolutionKind === 2;

                return (
                  <article
                    key={item.id}
                    className="predict-card predict-card-cluster"
                    data-cluster-group={item.groupId}
                  >
                    <div className="predict-card-body">
                      <div className="predict-card-head">
                        <EventEmblem
                          kind={clusterAnchor.imageUrl ? undefined : "cluster"}
                          market={clusterAnchor.imageUrl ? clusterAnchor : undefined}
                          size={40}
                        />
                        <div className="predict-card-head-text">
                          <div className="predict-card-kicker-row">
                            <span className="pillar-pill" data-pillar="predict">
                              {isCategoricalCluster ? "Multi-Choice" : "Price Range"}
                            </span>
                            {item.isCommunity && (
                              <span className="label-meta">Community</span>
                            )}
                            {item.incompleteCluster && (
                              <span className="label-meta tone-warn">Resume Setup</span>
                            )}
                          </div>
                          <h2 className="predict-card-title">
                            <Link href={clusterHref} className="predict-card-title-link">
                              {item.heading}
                            </Link>
                          </h2>
                        </div>
                      </div>

                      {/* V7 Swiss Spectral Range Bar (--o1..--o8 ONLY, ZERO Zenith/Nadir) */}
                      <SpectralRangeBar
                        segments={spectralSegments}
                        sumProbability={sumPct / 100}
                        onSelect={(id) => {
                          const target = item.items.find((m) => String(m.marketId) === id);
                          if (target) setLocation(marketToRoute(target));
                        }}
                        onRebalance={
                          showArbRibbon
                            ? () => void handleRebalance(item.groupId, item.items)
                            : undefined
                        }
                        xrayMode={effectiveXray}
                        compact
                      />

                      {/* Full Hairline-Separated Constellation Rows (zero truncation) */}
                      <div className="cluster-rows cluster-rows-scroll">
                        {item.items.map((member, idx) => {
                          const pct = probs[idx] ?? 0;
                          const label = extractOutcomeLabel(member, idx);
                          const memberRoute = marketToRoute(member);
                          return (
                            <div key={member.marketId} className="cluster-outcome-row">
                              <Link href={memberRoute} className="cluster-outcome-id">
                                <span
                                  className={`cluster-dot ${CONSTELLATION_DOTS[idx % CONSTELLATION_DOTS.length]}`}
                                  aria-hidden="true"
                                />
                                <span className="cluster-outcome-name">{label}</span>
                              </Link>
                              <div className="cluster-outcome-right">
                                <span
                                  className={`cluster-outcome-pct num ${CONSTELLATION_TONES[idx % CONSTELLATION_TONES.length]}`}
                                >
                                  {`${Math.round(pct)}%`}
                                </span>
                                <Link
                                  href={appendQueryParam(memberRoute, "side", "yes")}
                                  className="cluster-quick-link"
                                  aria-label={`Yes on ${label}`}
                                >
                                  Yes
                                </Link>
                                <Link
                                  href={appendQueryParam(memberRoute, "side", "no")}
                                  className="cluster-quick-link"
                                  aria-label={`No on ${label}`}
                                >
                                  No
                                </Link>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {showArbRibbon ? (
                      <footer className="cluster-arb-footer">
                        <span className="num tone-noon cluster-arb-copy">
                          {`Odds sum ${sumPct.toFixed(1)}% \u00B7 ${arbGapPct.toFixed(1)}% arb`}
                        </span>
                        <button
                          type="button"
                          className="btn btn-sm btn-noon cluster-arb-btn"
                          aria-label={effectiveXray ? "Rebalance Odds (0x45)" : "Rebalance Odds"}
                          disabled={rebalancingSimplex}
                          onClick={() => void handleRebalance(item.groupId, item.items)}
                        >
                          {rebalancingSimplex ? "Rebalancing\u2026" : "Rebalance"}
                        </button>
                      </footer>
                    ) : (
                      <footer className="predict-card-footer">
                        <span className="num">
                          {`${formatCompactUsd(item.liquidityMicro)} liquidity \u00B7 ${item.items.length} outcomes`}
                        </span>
                        <span className="predict-card-footer-right">
                          {hasLinkedPerp ? (
                            <span className="predict-card-edge-tag">Cross-margin w/ Perps</span>
                          ) : (
                            <span className="num">{`Total ${sumPct.toFixed(1)}%`}</span>
                          )}
                        </span>
                      </footer>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* 4. Consolidated Single Tabbed Market Pulse Panel (zero eyebrow kickers) */}
      <section className="predict-panel predict-pulse-panel" aria-label="Market Pulse">
        <div className="predict-pulse-head">
          <div className="predict-pulse-title-group">
            <h2 className="predict-panel-title">Market Pulse</h2>
          </div>

          <SegmentedControl
            variant="tabs"
            size="sm"
            ariaLabel="Market Pulse views"
            options={PULSE_TABS}
            value={pulseTab}
            onChange={setPulseTab}
          />
        </div>

        <div className="cad-rule" aria-hidden="true" />

        {pulseTab === "tape" && (
          <div className="predict-pulse-body">
            <LivePredictionTape
              markets={markets}
              activityEvents={activityEvents}
              recentFills={recentFills}
              xrayMode={effectiveXray}
            />
          </div>
        )}

        {pulseTab === "movers" && (
          <div className="predict-rail-list">
            {biggestMovers.length === 0 ? (
              <div className="predict-tape-empty">{"Tracking 24h price moves\u2026"}</div>
            ) : (
              biggestMovers.map((m) => {
                const deltaBps = m.change24hBps ?? m.sessionChangeBps ?? null;
                const midBps = liveMidBpsFor(m);
                const href = marketToRoute(m);

                return (
                  <Link key={`mover-${m.marketId}`} href={href} className="predict-rail-row">
                    <div className="predict-rail-main">
                      <EventEmblem market={m} size={28} />
                      <div className="predict-rail-text">
                        <span className="predict-rail-title">{m.title || m.symbol}</span>
                        <span className="predict-rail-sub num">
                          {`${formatCompactUsd(safeBigIntLocal(m.dEffMicroUsdc))} liquidity`}
                        </span>
                      </div>
                    </div>
                    <div className="predict-rail-metric">
                      <span
                        className={`num predict-rail-strong ${
                          deltaBps !== null && deltaBps > 0
                            ? "tone-zenith"
                            : deltaBps !== null && deltaBps < 0
                              ? "tone-nadir"
                              : "tone-muted"
                        }`}
                      >
                        {formatBpsPct(deltaBps, true, 1)}
                      </span>
                      <span className="predict-rail-sub num">
                        {`${Math.round(midBps / 100)}% chance`}
                      </span>
                    </div>
                  </Link>
                );
              })
            )}
          </div>
        )}

        {pulseTab === "soon" && (
          <div className="predict-rail-list">
            {resolvingSoon.length === 0 ? (
              <div className="predict-tape-empty">No timed prediction markets active yet.</div>
            ) : (
              resolvingSoon.map((item) => {
                const targetMarket =
                  item.kind === "binary" ? item.market : item.kind === "cluster" ? item.items[0]! : null;
                const href =
                  item.kind === "hyper"
                    ? hyperToRoute(item.hyper)
                    : targetMarket
                      ? marketToRoute(targetMarket)
                      : "/predict";
                const title =
                  item.kind === "binary" ? item.market.title || item.market.symbol : item.heading;
                const midBps = targetMarket ? liveMidBpsFor(targetMarket) : 5_000;

                return (
                  <Link key={`soon-${item.id}`} href={href} className="predict-rail-row">
                    <div className="predict-rail-main">
                      <EventEmblem
                        kind={item.kind === "binary" ? undefined : "cluster"}
                        market={item.kind === "binary" ? item.market : undefined}
                        size={28}
                      />
                      <div className="predict-rail-text">
                        <span className="predict-rail-title">{title}</span>
                        <span className="predict-rail-sub num">
                          {`${formatCompactUsd(item.liquidityMicro)} liquidity`}
                        </span>
                      </div>
                    </div>
                    <div className="predict-rail-metric">
                      <span className="num predict-rail-strong">
                        {formatTimeUntil(item.expiryTsS)}
                      </span>
                      <span className="predict-rail-sub num">
                        {item.kind === "hyper"
                          ? `${item.hyper.nOutcomes} outcomes`
                          : item.kind === "cluster"
                            ? `${item.items.length} buckets`
                            : `${Math.round(midBps / 100)}% chance`}
                      </span>
                    </div>
                  </Link>
                );
              })
            )}
          </div>
        )}
      </section>

      {/* Soft Iris Lilac Tactile ExecutionSheet for Hyper-Simplex Outcomes */}
      {sheetHyper && (() => {
        const hm = sheetHyper.market;
        const outcomeLabel = hm.outcomeLabels?.[sheetHyper.outcomeIdx] ?? `Outcome #${sheetHyper.outcomeIdx + 1}`;
        const spendMicro = parseDecimalToBigInt(sheetAmountStr, 6) ?? 0n;
        const probBps = Math.max(100, Math.min(9_900, hm.cachedProbBps[sheetHyper.outcomeIdx] ?? 5_000));
        const effProbBps = sheetHyper.isNo === 1 ? 10_000 - probBps : probBps;
        const estSharesMicro =
          spendMicro > 0n ? (spendMicro * 10_000n) / BigInt(effProbBps) : 0n;
        let lmsrQuoteCostMicro = spendMicro;
        try {
          if (hm.poolYesMicro?.length && estSharesMicro > 0n) {
            const q = quoteHyperSimplexBuyYes({
              poolYesMicro: hm.poolYesMicro.map((s) => BigInt(s || "0")),
              eliminatedMask: BigInt(hm.eliminatedMask || "0"),
              bMicroQ64: BigInt(hm.bMicroQ64 || "0"),
              takerFeeBps: hm.takerFeeBps,
              outcomeIdx: sheetHyper.outcomeIdx,
              qtyMicro: estSharesMicro,
            });
            if (sheetHyper.isNo === 0) lmsrQuoteCostMicro = q.totalCostMicro;
          }
        } catch {
          // keep linear approximation
        }
        const canRun = canTrade && !submitting && !sheetSubmitting && estSharesMicro > 0n;
        return (
          <ExecutionSheet
            open={true}
            onClose={() => setSheetHyper(null)}
            pillar="predict"
            badge={`${hm.nOutcomes} Outcomes`}
            title={`Buy ${sheetHyper.isNo === 1 ? "No" : "Yes"} · ${outcomeLabel}`}
            subtitle={hm.title ?? `Hyper-Simplex Event #${hm.eventId}`}
            footer={
              <>
                <Link href={hyperToRoute(hm)} className="quick-bet-full-link">
                  <span>Open Full Matrix</span>
                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  className="btn-sheet-primary"
                  disabled={!canRun}
                  onClick={async () => {
                    if (!onExecuteHyperSimplexTrade) {
                      setLocation(`${hyperToRoute(hm)}?outcome=${sheetHyper.outcomeIdx}`);
                      setSheetHyper(null);
                      return;
                    }
                    setSheetSubmitting(true);
                    try {
                      await onExecuteHyperSimplexTrade({
                        eventId: hm.eventId,
                        outcomeIdx: sheetHyper.outcomeIdx,
                        side: 1,
                        isNo: sheetHyper.isNo,
                        qtyMicro: estSharesMicro,
                        limitUsdcMicro: (lmsrQuoteCostMicro * 10_500n) / 10_000n || 1n,
                        maxSlippageBps: 500,
                      });
                      setSheetHyper(null);
                    } finally {
                      setSheetSubmitting(false);
                    }
                  }}
                >
                  {sheetSubmitting || submitting
                    ? "Confirming..."
                    : !canTrade
                      ? "Connect Wallet"
                      : onExecuteHyperSimplexTrade
                        ? `${walletConnected ? "Confirm" : "Simulate"} Buy ${sheetHyper.isNo === 1 ? "No" : "Yes"}`
                        : "Trade in Arena →"}
                </button>
              </>
            }
          >
            <div className="predict-sheet-form">
              <div className="ticket-outcome-grid">
                <button
                  type="button"
                  aria-pressed={sheetHyper.isNo === 0}
                  className={`ticket-outcome-btn ${sheetHyper.isNo === 0 ? "btn-zenith" : "btn-zenith-tint"}`}
                  onClick={() => setSheetHyper((p) => (p ? { ...p, isNo: 0 } : p))}
                >
                  <span>Yes</span>
                  <span className="num">{`${(probBps / 100).toFixed(1)}¢`}</span>
                </button>
                <button
                  type="button"
                  aria-pressed={sheetHyper.isNo === 1}
                  className={`ticket-outcome-btn ${sheetHyper.isNo === 1 ? "btn-nadir" : "btn-nadir-tint"}`}
                  onClick={() => setSheetHyper((p) => (p ? { ...p, isNo: 1 } : p))}
                >
                  <span>No</span>
                  <span className="num">{`${((10_000 - probBps) / 100).toFixed(1)}¢`}</span>
                </button>
              </div>
              <div className="input-box">
                <span className="ticket-dollar-prefix">$</span>
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="Order amount in USDC"
                  className="num"
                  value={sheetAmountStr}
                  onChange={(e) => setSheetAmountStr(e.target.value)}
                />
              </div>
              <div className="hairline-list">
                <div className="hairline-row">
                  <span>Estimated Shares</span>
                  <span className="num">{`${(Number(estSharesMicro) / 1e6).toFixed(2)} shares`}</span>
                </div>
                <div className="hairline-row">
                  <span>Max Payout if Winner</span>
                  <span className="num">{estSharesMicro > 0n ? formatUsd(estSharesMicro) : EM_DASH}</span>
                </div>
                {(isDesk || effectiveXray) && (
                  <div className="hairline-row">
                    <span>{effectiveXray ? "LMSR Instruction" : "LMSR Liquidity"}</span>
                    <span className="mono">
                      {effectiveXray
                        ? `op=0x48 · evt=#${hm.eventId} · idx=${sheetHyper.outcomeIdx}`
                        : `Fee ${(hm.takerFeeBps / 100).toFixed(2)}% · ${hm.nOutcomes} outcomes`}
                    </span>
                  </div>
                )}
              </div>
            </div>
          </ExecutionSheet>
        );
      })()}
    </main>
  );
};
