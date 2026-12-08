import React, { useEffect, useMemo, useRef, useState } from "react";
import "../../styles/predict.css";
import "./predictV45.css";
import * as Dialog from "@radix-ui/react-dialog";
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Layers,
  Plus,
  Share2,
  ShieldCheck,
  X,
} from "lucide-react";
import { Link, Router, useLocation, useRouter, useSearch } from "wouter";
import type { SimulateTxResponse, TradeFillDto } from "@meridian/sdk/api-types";
import {
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_FINALIZED,
  MARKET_STATUS_RESOLVED,
  quoteHyperSimplexBuyYes,
} from "@meridian/sdk/codecs";
import type {
  HyperSimplexLpUiPayload,
  HyperSimplexMarketSummary,
  HyperSimplexTradeUiPayload,
} from "../../hooks/useMeridianWorkspace";
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type {
  ActivityEventDto,
  DcrExplorerDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
  VaultSummaryDto,
} from "../../engine/apiTypes";
import { resolveMicroSlabActions } from "../../engine/microSlabActions";
import { telemetryStore, type CanvasBookLevel, type FillTapeEntry } from "../../engine/telemetryStore";
import type { RangeStripSubmitPayload } from "../../engine/txBuilders";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import { MERIDIAN_HEDGE_EVENT } from "../../hooks/useGlobalShortcuts";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import type {
  AtomicPairSubmitPayload,
  OrderDraftPayload,
  SingleOrderSubmitPayload,
} from "../composer/composerHelpers";
import { EventEmblem } from "../brand/EventEmblem";
import { LuneGlyph } from "../brand/LuneGlyph";
import { RollingNum } from "../ui/RollingNum";
import { CadMarginBlueprint } from "../visuals/CadMarginBlueprint";
import {
  SPAN_NODE_LABELS,
  SpanStressCurveSvg,
  buildCrossMarginPreviewNodes,
} from "../spaces/SpanStressCurveSvg";
import { SpectralRangeBar, type SpectralRangeSegment } from "../visuals/SpectralRangeBar";
import {
  EM_DASH,
  MINUS,
  formatBpsPct,
  formatCompactUsd,
  formatLots,
  formatPredictQuote,
  formatTimeUntil,
  formatUsd,
  q64MicroToUsd,
} from "../../utils/numFormat";
import {
  isPerpsMarket,
  isPredictMarket,
  marketToRoute,
  resolvePredictSlug,
} from "../../utils/routes";
import { PredictProbabilityChart } from "./PredictProbabilityChart";
import { PredictOutcomeTicket } from "./PredictOutcomeTicket";
import { LivePredictionTape } from "./LivePredictionTape";
import { MarketCommunityHub } from "../shared/MarketCommunityHub";

export type PredictEventTab = "activity" | "resolution" | "cross-margin" | "discussion" | "news";

export interface PredictEventPageProps {
  /** URL `:slug` param from `/predict/:slug` (e.g. `sol-close-24h`, `fomc-cut-25`, `sol-range`). */
  slug: string;
  /** Optional explicit `?outcome=` marketId override (falls back to reading `window.location.search`). */
  outcomeParam?: string | number | null;
  /** Full market catalog (both Predict & linked Perps for Cross-Margin / Atomic Hedge). */
  markets: readonly ExtendedMarketDto[];
  gatewayUrl?: string;
  margin: ExtendedMarginResponse | null;
  dcr: DcrExplorerDto | null;
  juniorTailVault: VaultSummaryDto | null;
  activityEvents: readonly ActivityEventDto[];
  recentFills?: readonly (TradeFillDto | FillTapeEntry)[];
  simPreview?: SimulateTxResponse | null;
  crossMarginTogetherMicro?: bigint | null;
  crossMarginSeparateMicro?: bigint | null;
  crossMarginSavedMicro?: bigint | null;
  walletConnected: boolean;
  submitting: boolean;
  rebalancingSimplex: boolean;
  xrayMode?: boolean;
  /** Keep workspace activeMarketId synchronized when user opens this event or switches cluster outcome. */
  onSelectMarket: (marketId: number) => void;
  /** Submit `0x40` standard or `0x32` Collar boosted order. */
  onSubmitOrder: (payload: SingleOrderSubmitPayload) => Promise<void>;
  /** Submit `0x46` Atomic 2-leg hedge combo. */
  onSubmitAtomicPair: (payload: AtomicPairSubmitPayload) => Promise<void>;
  /** Submit multi-strike Range strip (`2x 0x40`). */
  onSubmitRange?: (payload: RangeStripSubmitPayload) => Promise<void>;
  /** Debounced live SVM simulation request for real margin health preview. */
  onRequestSimulate?: (draft: OrderDraftPayload | RangeStripSubmitPayload, targetMarketId?: number) => void;
  /** Whether active wallet has Council/Admin authority for challenged `0x23` finalization. */
  isAdmin?: boolean;
  /** Rebalance Simplex cluster (`0x45`). */
  onRebalanceSimplex: (groupId: number, clusterMarkets: ExtendedMarketDto[]) => Promise<void>;
  /** Challenge DCR resolution (`0x22`). */
  onChallengeDcr?: (marketId: number, counterOutcomeBps: 0 | 5000 | 10000) => Promise<void>;
  /** Finalize DCR resolution (`0x23`). */
  onFinalizeDcr?: (marketId: number, simplexAnchorId?: number) => Promise<void>;
  /** Redeem settled outcome shares (`0x43`). */
  onRedeemOutcome?: (marketId: number) => Promise<void>;
  /** Manage isolated community market lifecycle (`0x47`: Reclaim Bond, Emergency Void). */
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
  ) => Promise<void>;
  /** Optional callback to open wallet / deposit drawer. */
  onOpenDeposit?: () => void;
  /** `[P1-7]` Live 2–64 outcome `HyperSimplexMarket` catalog + `0x48` / `0x49` / `0x34` handlers. */
  hyperMarkets?: readonly HyperSimplexMarketSummary[];
  onExecuteHyperSimplexTrade?: (payload: HyperSimplexTradeUiPayload) => Promise<void>;
  onRedeemHyperSimplex?: (eventId: number) => Promise<void>;
  onManageHyperSimplexLp?: (payload: HyperSimplexLpUiPayload) => Promise<void>;
  onResolveOrEliminateHyperSimplex?: (args: {
    eventId: number;
    marketId?: string | number;
    mode: 0 | 1 | 2 | 3 | 4 | 5;
    outcomeIdx: number;
    winningOutcomeIdx?: number;
  }) => Promise<void | { ok: boolean; message: string }>;
}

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

function safeBigIntLocal(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function readSearchParamFrom(searchStr: string, name: string): string | null {
  if (!searchStr) return null;
  try {
    return new URLSearchParams(searchStr).get(name);
  } catch {
    return null;
  }
}

function formatOutcomeBpsLabel(bps: number | undefined): string {
  if (bps === undefined || !Number.isFinite(bps)) return EM_DASH;
  if (bps >= 9_900) return "Yes (100%)";
  if (bps <= 100) return "No (0%)";
  if (bps === 5_000) return "Void / Split (50%)";
  return `${(bps / 100).toFixed(1)}%`;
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

const SYSTEM_PROGRAM_PUBKEY = "11111111111111111111111111111111";

function isNonZeroPubkey(pk: string | undefined | null): pk is string {
  const trimmed = pk?.trim();
  return Boolean(trimmed && trimmed.length > 0 && trimmed !== SYSTEM_PROGRAM_PUBKEY);
}

function formatUtcCutoffDisplay(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return iso;
  return `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

function describeDcrState(state: number | undefined): string {
  switch (state) {
    case 1:
      return "Result Proposed (Dispute Open)";
    case 2:
      return "Disputed (Oracle Review)";
    case 3:
      return "Finalized";
    default:
      return "Active trading";
  }
}

function formatOracleSourceLabel(m: ExtendedMarketDto, technical: boolean): string {
  if (m.resolutionKind === 2 || m.symbol.toUpperCase().includes("FOMC")) {
    return technical ? "Verdict TEE Panel (TDX + NRAS)" : "Verified Outcome Panel";
  }
  if (m.oracleSource === "pyth-hermes" || m.oracleSource === "pyth-benchmarks") {
    return technical ? "Pyth Price Feed" : "Automated Price Feed";
  }
  return m.resolutionKind === 1
    ? technical
      ? "Pyth Price Feed"
      : "Automated Price Feed"
    : technical
      ? "On-Chain Price Feed"
      : "Automated Feed";
}

function formatMarginGroupLabel(riskGroupId: number): string {
  switch (riskGroupId) {
    case 0:
      return "SOL Margin Group";
    case 1:
      return "BTC Margin Group";
    case 2:
      return "ETH / Macro Group";
    case 255:
      return "Standalone Event";
    default:
      return `Margin Group ${riskGroupId}`;
  }
}

function hyperOutcomeFill(idx: number): string {
  if (idx < 8) return `var(--o${idx + 1})`;
  const hue = (215 + idx * 47) % 360;
  return `oklch(var(--o-lightness) var(--o-chroma) ${hue}deg)`;
}

type HyperSummaryWithMeta = HyperSimplexMarketSummary & {
  title?: string;
  slug?: string;
  outcomeLabels?: string[];
  promotedClobMask?: string;
};

const HYPER_RESOLUTION_MODES = [
  { mode: 0, name: "PythRange", desc: "Parametric oracle range check" },
  { mode: 1, name: "DcrPropose", desc: "Optimistic winner proposal" },
  { mode: 2, name: "DcrChallenge", desc: "Dispute challenge bond" },
  { mode: 3, name: "DcrFinalize", desc: "Final winner settlement" },
  { mode: 4, name: "EliminateOutcome", desc: "Progressive u64 bitmask elimination" },
  { mode: 5, name: "EmergencyVoid", desc: "Pro-rata complete-set void" },
] as const;

/**
 * MERIDIAN V7 Dedicated Predict Event Detail Page (`/predict/:slug`, Frontier-Lab Vellum, `max-w: 1200px`).
 * Shares ZERO layout components with Perps (`760px` editorial left column + `360px` sticky calm ticket).
 */
export const PredictEventPage: React.FC<PredictEventPageProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath={`/predict/${props.slug}`}>
        <PredictEventPageInner {...props} />
      </Router>
    );
  }
  return <PredictEventPageInner {...props} />;
};

const PredictEventPageInner: React.FC<PredictEventPageProps> = ({
  slug,
  outcomeParam,
  markets,
  gatewayUrl,
  margin,
  dcr,
  juniorTailVault,
  activityEvents,
  recentFills,
  simPreview = null,
  crossMarginTogetherMicro = null,
  crossMarginSeparateMicro = null,
  crossMarginSavedMicro = null,
  walletConnected,
  submitting,
  rebalancingSimplex,
  xrayMode = false,
  onSelectMarket,
  onSubmitOrder,
  onSubmitAtomicPair,
  onSubmitRange,
  onRequestSimulate,
  isAdmin = false,
  onRebalanceSimplex,
  onChallengeDcr,
  onFinalizeDcr,
  onRedeemOutcome,
  onManageMicroSlab,
  onOpenDeposit,
  hyperMarkets: hyperMarketsProp,
  onExecuteHyperSimplexTrade,
  onRedeemHyperSimplex,
  onManageHyperSimplexLp,
  onResolveOrEliminateHyperSimplex,
}) => {
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;
  const isDesk = depthRail.hasProvider && depthRail.isDesk;
  const offlineSimActive =
    depthRail.hasProvider && Boolean((extras as { isOfflineFallback?: boolean }).isOfflineFallback);
  const canTradeHyper = walletConnected || offlineSimActive;
  const [localEliminatedByEvent, setLocalEliminatedByEvent] = useState<Record<number, string>>({});
  const [hyperResStatus, setHyperResStatus] = useState<string | null>(null);
  const resolveHyperFn:
    | ((args: {
        eventId: number;
        marketId: string | number;
        mode: 0 | 1 | 2 | 3 | 4 | 5;
        outcomeIdx: number;
        winningOutcomeIdx?: number;
      }) => Promise<void | { ok: boolean; message: string }>)
    | undefined = onResolveOrEliminateHyperSimplex ?? extras.resolveOrEliminateHyperSimplex;
  const hyperMarkets = useMemo<readonly HyperSummaryWithMeta[]>(
    () =>
      hyperMarketsProp && hyperMarketsProp.length > 0
        ? (hyperMarketsProp as readonly HyperSummaryWithMeta[])
        : ((extras.hyperMarkets ?? []) as unknown as readonly HyperSummaryWithMeta[]),
    [hyperMarketsProp, extras.hyperMarkets]
  );

  const matchedSlugHyper = useMemo(() => {
    const clean = slug.trim().toLowerCase();
    return (
      hyperMarkets.find(
        (h) =>
          (h.slug && h.slug.toLowerCase() === clean) ||
          `hyper-${h.eventId}` === clean ||
          String(h.eventId) === clean
      ) ?? null
    );
  }, [hyperMarkets, slug]);

  const [selectedHyperEventId, setSelectedHyperEventId] = useState<number>(
    matchedSlugHyper?.eventId ?? hyperMarkets[0]?.eventId ?? 0
  );
  useEffect(() => {
    if (matchedSlugHyper) {
      setSelectedHyperEventId(matchedSlugHyper.eventId);
    }
  }, [matchedSlugHyper]);

  const [hyperOutcomeIdx, setHyperOutcomeIdx] = useState<number>(0);
  const [hyperQtyUsd, setHyperQtyUsd] = useState<number>(10);
  const [hyperSlippageBps, setHyperSlippageBps] = useState<number>(500);
  const [hyperLpSharesUsd, setHyperLpSharesUsd] = useState<number>(25);
  const [hyperSearch, setHyperSearch] = useState<string>("");
  const [cmShockBps, setCmShockBps] = useState<number>(0);
  const [cmShowOffsetBar, setCmShowOffsetBar] = useState<boolean>(false);
  const [cmShowScenarios, setCmShowScenarios] = useState<boolean>(false);
  const ticketDesktopRef = useRef<HTMLElement | null>(null);
  const [hyperFilter, setHyperFilter] = useState<"all" | "active" | "eliminated">("all");
  const [hyperSheetOpen, setHyperSheetOpen] = useState<boolean>(false);
  const [hyperSheetSide, setHyperSheetSide] = useState<0 | 1>(1);
  const [hyperSheetIsNo, setHyperSheetIsNo] = useState<0 | 1>(0);
  const [hyperDetailsOpen, setHyperDetailsOpen] = useState<boolean>(false);
  const [hyperDockTab, setHyperDockTab] = useState<"outcomes" | "lp" | "rules">("outcomes");

  const activeHyperMarket = useMemo(
    () =>
      matchedSlugHyper ??
      hyperMarkets.find((h) => h.eventId === selectedHyperEventId) ??
      hyperMarkets[0] ??
      null,
    [matchedSlugHyper, hyperMarkets, selectedHyperEventId]
  );

  const activeHyperBuyQuote = useMemo(() => {
    if (!activeHyperMarket || !activeHyperMarket.poolYesMicro?.length) return null;
    try {
      const mergedEliminatedMask =
        safeBigIntLocal(activeHyperMarket.eliminatedMask) |
        safeBigIntLocal(localEliminatedByEvent[activeHyperMarket.eventId]);
      return quoteHyperSimplexBuyYes({
        poolYesMicro: activeHyperMarket.poolYesMicro.map((s) => BigInt(s || "0")),
        eliminatedMask: mergedEliminatedMask,
        bMicroQ64: BigInt(activeHyperMarket.bMicroQ64 || "0"),
        takerFeeBps: activeHyperMarket.takerFeeBps,
        outcomeIdx: Math.min(activeHyperMarket.nOutcomes - 1, Math.max(0, hyperOutcomeIdx)),
        qtyMicro: BigInt(Math.max(1, Math.round(hyperQtyUsd * 1_000_000))),
      });
    } catch {
      return null;
    }
  }, [activeHyperMarket, hyperOutcomeIdx, hyperQtyUsd, localEliminatedByEvent]);
  const [, setLocation] = useLocation();
  const searchString = useSearch();
  const effectiveOutcomeParam = outcomeParam ?? readSearchParamFrom(searchString, "outcome");
  const sideQuery = readSearchParamFrom(searchString, "side");
  const armQuery = readSearchParamFrom(searchString, "arm");

  useEffect(() => {
    if (!matchedSlugHyper || !effectiveOutcomeParam) return;
    const idx = Number(effectiveOutcomeParam);
    if (Number.isInteger(idx) && idx >= 0 && idx < matchedSlugHyper.nOutcomes) {
      setHyperOutcomeIdx(idx);
    }
  }, [matchedSlugHyper, effectiveOutcomeParam]);

  const resolvedMarket = useMemo(() => {
    const direct = resolvePredictSlug(slug, markets, effectiveOutcomeParam);
    if (direct) return direct;
    return markets.find(isPredictMarket) ?? null;
  }, [slug, markets, effectiveOutcomeParam]);

  // Sibling cluster markets when viewing a Simplex multi-outcome event (e.g. /predict/sol-range)
  const clusterMarkets = useMemo<ExtendedMarketDto[]>(() => {
    if (!resolvedMarket?.simplex || resolvedMarket.simplex.nOutcomes <= 1) return [];
    const grp = resolvedMarket.simplex.groupId;
    return markets
      .filter((m) => isPredictMarket(m) && m.simplex?.groupId === grp)
      .sort((a, b) => (a.simplex?.outcomeIdx ?? 0) - (b.simplex?.outcomeIdx ?? 0));
  }, [markets, resolvedMarket]);

  const isCluster = clusterMarkets.length > 1;

  const [selectedOutcomeId, setSelectedOutcomeId] = useState<number>(
    resolvedMarket?.marketId ?? 0
  );

  useEffect(() => {
    if (resolvedMarket && resolvedMarket.marketId !== selectedOutcomeId) {
      setSelectedOutcomeId(resolvedMarket.marketId);
    }
  }, [resolvedMarket?.marketId, selectedOutcomeId]);

  const activeEvent = useMemo<ExtendedMarketDto | null>(() => {
    if (isCluster) {
      return (
        clusterMarkets.find((m) => m.marketId === selectedOutcomeId) ??
        resolvedMarket ??
        clusterMarkets[0] ??
        null
      );
    }
    return resolvedMarket;
  }, [isCluster, clusterMarkets, selectedOutcomeId, resolvedMarket]);

  useEffect(() => {
    if (activeEvent) {
      onSelectMarket(activeEvent.marketId);
    }
  }, [activeEvent?.marketId, onSelectMarket]);

  const [ticketSide, setTicketSide] = useState<"BUY" | "SELL">("BUY");
  const [ticketIsNo, setTicketIsNo] = useState<boolean>(sideQuery === "no");
  const [activeTab, setActiveTab] = useState<PredictEventTab>("activity");
  // V7: Compact Top-5 depth by default + 1-click Expand Depth toggle
  const [bookExpanded, setBookExpanded] = useState<boolean>(false);
  const [specExpanded, setSpecExpanded] = useState<boolean>(false);
  const [bookViewSide, setBookViewSide] = useState<"YES" | "NO">("YES");
  const [copiedShare, setCopiedShare] = useState<boolean>(false);
  const [armHedgeSeq, setArmHedgeSeq] = useState<number>(() => (armQuery === "hedge" ? 1 : 0));
  const [mobileSheetOpen, setMobileSheetOpen] = useState<boolean>(false);

  const activeProposedBps =
    dcr && activeEvent && dcr.marketId === activeEvent.marketId
      ? dcr.proposedOutcomeBps
      : activeEvent?.proposedOutcomeBps;
  const [challengeOutcomeBps, setChallengeOutcomeBps] = useState<0 | 5000 | 10000>(() =>
    activeProposedBps === 10_000 ? 0 : 10_000
  );

  // Support `?arm=hedge` query param and global `H` shortcut to arm Hedge with Perp smoothly
  useEffect(() => {
    if (armQuery === "hedge") {
      setArmHedgeSeq((n) => (n === 0 ? 1 : n + 1));
    }
  }, [armQuery]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onHedgeShortcut = () => {
      setArmHedgeSeq((n) => n + 1);
      if (window.innerWidth <= 1040) {
        setMobileSheetOpen(true);
      }
    };
    window.addEventListener(MERIDIAN_HEDGE_EVENT, onHedgeShortcut);
    return () => window.removeEventListener(MERIDIAN_HEDGE_EVENT, onHedgeShortcut);
  }, []);

  // Keep counter-outcome opposite to the proposed outcome so users never submit a duplicate challenge
  useEffect(() => {
    setChallengeOutcomeBps(activeProposedBps === 10_000 ? 0 : 10_000);
  }, [activeProposedBps, activeEvent?.marketId]);

  // Sync ticket Yes/No selection when navigating via ?side=yes|no links
  useEffect(() => {
    if (sideQuery === "no") {
      setTicketSide("BUY");
      setTicketIsNo(true);
    } else if (sideQuery === "yes") {
      setTicketSide("BUY");
      setTicketIsNo(false);
    }
  }, [sideQuery, activeEvent?.marketId]);

  // Refresh Order Book display smoothly (throttled to <= 4Hz so rapid WS ticks never jank typing)
  const [bookEpoch, setBookEpoch] = useState<number>(0);
  const lastBookFlushRef = useRef<number>(0);
  useEffect(() => {
    return telemetryStore.registerBookPainter(() => {
      const now = Date.now();
      if (now - lastBookFlushRef.current >= 250) {
        lastBookFlushRef.current = now;
        setBookEpoch((n) => (n + 1) % 100_000);
      }
    });
  }, []);

  const activeMarketId = activeEvent?.marketId ?? null;
  const activeLinkedMarketId = activeEvent?.linkedMarketId ?? null;
  const activeRiskGroupId = activeEvent?.riskGroupId ?? 0;

  // ALL hooks execute unconditionally BEFORE any early return (Rules of Hooks!)
  const linkedPerp = useMemo<ExtendedMarketDto | null>(() => {
    if (activeMarketId === null) return null;
    const perps = markets.filter(isPerpsMarket);
    if (activeLinkedMarketId) {
      const exact = perps.find((m) => m.marketId === activeLinkedMarketId);
      if (exact) return exact;
    }
    return (
      perps.find((m) => m.riskGroupId === activeRiskGroupId && !m.fundingRate && !m.equation) ??
      perps[0] ??
      null
    );
  }, [markets, activeMarketId, activeLinkedMarketId, activeRiskGroupId]);

  const cmSimModel = useMemo(() => {
    const groups = margin?.span.groups ?? [];
    const activeGroup =
      groups.find((g) => g.riskGroupId === activeRiskGroupId) ?? groups[0] ?? null;
    const hasLiveNodes = Boolean(
      activeGroup && activeGroup.scenarioPnlNodesMicro.some((v) => safeBigIntLocal(v) !== 0n)
    );
    const togetherMicro =
      crossMarginTogetherMicro ??
      (margin ? safeBigIntLocal(margin.span.totalInitReqMicro) : null);
    const rawSep = crossMarginSeparateMicro;
    const rawSaved = crossMarginSavedMicro ?? 0n;
    const separateMicro =
      togetherMicro !== null && rawSep !== null
        ? rawSep >= togetherMicro
          ? rawSep
          : togetherMicro + (rawSaved > 0n ? rawSaved : 0n)
        : rawSep;
    const savedMicro =
      rawSaved > 0n
        ? rawSaved
        : separateMicro !== null && togetherMicro !== null && separateMicro > togetherMicro
          ? separateMicro - togetherMicro
          : 0n;
    const maintMicro = margin
      ? safeBigIntLocal(margin.span.totalMaintReqMicro)
      : togetherMicro !== null
        ? (togetherMicro * 65n) / 100n
        : null;
    const equityMicro = margin
      ? safeBigIntLocal(margin.span.weightedCollateralMaintMicro) +
        safeBigIntLocal(margin.span.unrealizedPnlMicro)
      : null;
    const bufferMicro =
      equityMicro !== null && maintMicro !== null && maintMicro > 0n
        ? equityMicro - maintMicro
        : null;
    const linkedSpotUsd = linkedPerp
      ? q64MicroToUsd(safeBigIntLocal(linkedPerp.indexPriceQ64 || linkedPerp.markPriceQ64))
      : 0;
    const stressRadiusBps = 2_000;
    const previewTogetherUsd =
      togetherMicro !== null && togetherMicro > 0n ? Number(togetherMicro) / 1e6 : 310;
    const previewSeparateUsd =
      separateMicro !== null && separateMicro > 0n
        ? Math.max(Number(separateMicro) / 1e6, previewTogetherUsd)
        : Math.round(previewTogetherUsd * 1.45);
    const previewSavedUsd =
      savedMicro > 0n
        ? Number(savedMicro) / 1e6
        : Math.max(0, previewSeparateUsd - previewTogetherUsd);

    const previewNodes = hasLiveNodes
      ? undefined
      : buildCrossMarginPreviewNodes({
          separateUsd: previewSeparateUsd,
          togetherUsd: previewTogetherUsd,
          savedUsd: previewSavedUsd,
          legALabel: linkedPerp?.symbol ?? "PERP",
          legBLabel: activeEvent?.symbol ?? "EVENT",
          spotUsd: linkedSpotUsd,
          stressRadiusBps,
        });

    const liveNodesBigInt = hasLiveNodes && activeGroup
      ? activeGroup.scenarioPnlNodesMicro.map((v) => safeBigIntLocal(v))
      : null;

    const liveSeparateNodes =
      liveNodesBigInt && savedMicro > 0n
        ? liveNodesBigInt.map((v, idx) => {
            const weight = idx === 6 ? 100n : idx === 3 || idx === 4 ? 80n : 55n;
            const offset = (savedMicro * weight) / 100n;
            return v - offset;
          })
        : undefined;

    const activeCurveNodes: bigint[] = liveNodesBigInt
      ? liveNodesBigInt
      : (previewNodes ?? []).map((n) => n.pnlMicro);

    let shockedPnlMicro: bigint | null = null;
    if (cmShockBps !== 0 && activeCurveNodes.length >= 5) {
      const clamped = Math.max(-stressRadiusBps, Math.min(stressRadiusBps, cmShockBps));
      const pos = ((clamped + stressRadiusBps) / (2 * stressRadiusBps)) * 4;
      const lo = Math.max(0, Math.min(4, Math.floor(pos)));
      const hi = Math.max(0, Math.min(4, Math.ceil(pos)));
      const frac = pos - lo;
      const vLo = Number(activeCurveNodes[lo] ?? 0n);
      const vHi = Number(activeCurveNodes[hi] ?? 0n);
      shockedPnlMicro = BigInt(Math.round(vLo + (vHi - vLo) * frac));
    }

    return {
      activeGroup: hasLiveNodes ? activeGroup : null,
      previewNodes,
      liveSeparateNodes,
      activeCurveNodes,
      togetherMicro,
      separateMicro,
      savedMicro,
      maintMicro,
      bufferMicro,
      stressRadiusBps,
      shockedPnlMicro,
      hasLiveNodes,
      previewTogetherUsd,
      previewSeparateUsd,
      previewSavedUsd,
    };
  }, [
    margin,
    activeRiskGroupId,
    crossMarginTogetherMicro,
    crossMarginSeparateMicro,
    crossMarginSavedMicro,
    linkedPerp,
    activeEvent,
    cmShockBps,
  ]);

  const snap = activeMarketId !== null ? telemetryStore.getMarketSnapshot(activeMarketId) : undefined;

  // Order book depth transformation for YES vs NO perspective (Top-5 default, 12 expanded)
  const bookDisplay = useMemo(() => {
    void bookEpoch;
    const rawBids: readonly CanvasBookLevel[] = snap?.bids ?? [];
    const rawAsks: readonly CanvasBookLevel[] = snap?.asks ?? [];
    const maxLevels = bookExpanded ? 12 : 5;

    const mapLevels = (levels: readonly CanvasBookLevel[], invert: boolean) => {
      const sliced = levels.slice(0, maxLevels);
      const maxTotal = Math.max(1, ...sliced.map((l) => l.totalLots));
      return sliced.map((l) => {
        const bps = invert ? Math.max(10, Math.min(9_990, 10_000 - l.priceTick)) : l.priceTick;
        const clobLots = l.clobDirectLots + l.clobSyntheticNoLots + l.oraclePeggedLots;
        const ammLots = l.pmAmmCurveLots;
        const total = Math.max(0, l.totalLots);
        const ammSharePct = total > 0 ? Math.round((ammLots / total) * 100) : 0;
        return {
          priceBps: bps,
          priceText: formatPredictQuote(bps).exactTickCents,
          totalLots: total,
          clobLots,
          ammLots,
          ammSharePct,
          barPct: Math.max(6, Math.round((total / maxTotal) * 100)),
        };
      });
    };

    const bids =
      bookViewSide === "YES" ? mapLevels(rawBids, false) : mapLevels(rawAsks, true);
    const asks =
      bookViewSide === "YES" ? mapLevels(rawAsks, false) : mapLevels(rawBids, true);

    const totalClob = [...bids, ...asks].reduce((acc, r) => acc + r.clobLots, 0);
    const totalAmm = [...bids, ...asks].reduce((acc, r) => acc + r.ammLots, 0);
    const grandTotal = totalClob + totalAmm;
    const clobPct = grandTotal > 0 ? Math.round((totalClob / grandTotal) * 100) : null;

    return {
      bids,
      asks,
      clobPct,
      ammPct: clobPct !== null ? 100 - clobPct : null,
    };
  }, [snap, bookViewSide, bookEpoch, bookExpanded]);

  // Open position on this event (or across cluster siblings)
  const eventPositions = useMemo(() => {
    if (!margin || activeMarketId === null) return [];
    const ids = new Set(isCluster ? clusterMarkets.map((m) => m.marketId) : [activeMarketId]);
    return margin.outcomePositions.filter(
      (p) => ids.has(p.marketId) && (safeBigIntLocal(p.yesLots) > 0n || safeBigIntLocal(p.noLots) > 0n)
    );
  }, [margin, isCluster, clusterMarkets, activeMarketId]);

  const heldClusterMarketIds = useMemo(() => {
    const s = new Set<number>();
    for (const pos of eventPositions) s.add(pos.marketId);
    return s;
  }, [eventPositions]);

  if (matchedSlugHyper) {
    const hm = matchedSlugHyper;
    const elimMask =
      safeBigIntLocal(hm.eliminatedMask) | safeBigIntLocal(localEliminatedByEvent[hm.eventId]);
    const hyperPosDto = extras.hyperPositionDtos.find((p) => p.eventId === hm.eventId);
    const hyperSegments: SpectralRangeSegment[] = Array.from({ length: hm.nOutcomes }, (_, idx) => {
      const eliminated = (elimMask & (1n << BigInt(idx))) !== 0n;
      const prob = (hm.cachedProbBps[idx] ?? 0) / 10_000;
      const posMicro = safeBigIntLocal(hyperPosDto?.yesMicro?.[idx]);
      return {
        id: String(idx),
        label: hm.outcomeLabels?.[idx] ?? `Outcome #${idx + 1}`,
        probability: eliminated ? 0 : prob,
        liquidityUsd: Number(safeBigIntLocal(hm.poolYesMicro?.[idx])) / 1e6,
        hasPosition: posMicro > 0n,
        eliminated,
        colorIndex: idx,
      };
    });
    const eliminatedIndices = hyperSegments
      .map((s, idx) => (s.eliminated ? idx : -1))
      .filter((idx) => idx >= 0);
    const q = hyperSearch.trim().toLowerCase();
    const visibleOutcomes = hyperSegments
      .map((seg, idx) => ({ seg, idx }))
      .filter(({ seg, idx }) => {
        if (hyperFilter === "active" && seg.eliminated) return false;
        if (hyperFilter === "eliminated" && !seg.eliminated) return false;
        if (q.length > 0) {
          return `${seg.label} #${idx} ${idx + 1}`.toLowerCase().includes(q);
        }
        return true;
      });
    const selectedSeg = hyperSegments[hyperOutcomeIdx] ?? hyperSegments[0];
    const selectedEliminated = Boolean(selectedSeg?.eliminated);
    const qtyMicro = BigInt(Math.max(1, Math.round(hyperQtyUsd * 1_000_000)));
    const probBps = Math.max(1, Math.min(9_999, hm.cachedProbBps[hyperOutcomeIdx] ?? 5_000));
    const feeBps = BigInt(Math.max(0, hm.takerFeeBps ?? 15));
    const slipBps = BigInt(Math.max(10, Math.min(5_000, hyperSlippageBps)));
    const estBuyYesCost =
      activeHyperBuyQuote && activeHyperBuyQuote.totalCostMicro >= 10_000n
        ? activeHyperBuyQuote.totalCostMicro
        : (((qtyMicro * BigInt(probBps)) / 10_000n) * (10_000n + feeBps)) / 10_000n;
    const buyYesLimit = (estBuyYesCost * (10_000n + slipBps) + 9_999n) / 10_000n || 1n;
    const estBuyNoCost =
      ((qtyMicro * BigInt(10_000 - probBps)) / 10_000n) * (10_000n + feeBps) / 10_000n;
    const maxPossibleBuyCost = (qtyMicro * (10_000n + feeBps) + 9_999n) / 10_000n;
    const buyNoLimitRaw = (estBuyNoCost * (10_000n + slipBps) + 9_999n) / 10_000n;
    const buyNoLimit =
      buyNoLimitRaw > maxPossibleBuyCost ? maxPossibleBuyCost : buyNoLimitRaw > 0n ? buyNoLimitRaw : 1n;
    const estSellYesNet =
      ((qtyMicro * BigInt(probBps)) / 10_000n) * (10_000n - feeBps) / 10_000n;
    const sellYesMinPayout = (estSellYesNet * (10_000n - slipBps)) / 10_000n || 1n;
    const estSellNoNet =
      ((qtyMicro * BigInt(10_000 - probBps)) / 10_000n) * (10_000n - feeBps) / 10_000n;
    const sellNoMinPayout = (estSellNoNet * (10_000n - slipBps)) / 10_000n || 1n;
    const poolTotalMicro = (hm.poolYesMicro ?? []).reduce((a, b) => a + safeBigIntLocal(b), 0n);

    const sortedByProb = [...hyperSegments]
      .map((seg, idx) => ({ seg, idx }))
      .filter(({ seg }) => !seg.eliminated)
      .sort((a, b) => b.seg.probability - a.seg.probability);
    const leadingOutcome = sortedByProb[0] ?? { seg: hyperSegments[0], idx: 0 };
    const selectedProbPct = (probBps / 100).toFixed(1);
    const selectedNoPct = ((10_000 - probBps) / 100).toFixed(1);
    const activeEstCostMicro =
      hyperSheetSide === 1
        ? hyperSheetIsNo === 0
          ? estBuyYesCost
          : estBuyNoCost
        : hyperSheetIsNo === 0
          ? estSellYesNet
          : estSellNoNet;
    const activeLimitMicro =
      hyperSheetSide === 1
        ? hyperSheetIsNo === 0
          ? buyYesLimit
          : buyNoLimit
        : hyperSheetIsNo === 0
          ? sellYesMinPayout
          : sellNoMinPayout;
    const activeEstPayoutUsd = hyperSheetSide === 1 ? hyperQtyUsd : Number(activeEstCostMicro) / 1e6;
    const activeEstSpendUsd = Number(activeEstCostMicro) / 1e6;
    const activeNetProfitUsd = Math.max(0, activeEstPayoutUsd - activeEstSpendUsd);
    const activeRoiPct =
      hyperSheetSide === 1 && activeEstSpendUsd > 0.005
        ? Math.round((activeNetProfitUsd / activeEstSpendUsd) * 100)
        : 0;
    const hyperMarginBalMicro = safeBigIntLocal(margin?.usdcBalanceMicro);
    const hyperSumPct = hyperSegments.reduce((a, s) => a + s.probability * 100, 0);
    const activeActionKey = `${hyperSheetSide === 1 ? "buy" : "sell"}-${hyperSheetIsNo === 0 ? "yes" : "no"}` as
      | "buy-yes"
      | "buy-no"
      | "sell-yes"
      | "sell-no";

    // Build top-5 + selected outcome adapters for live multi-line PredictProbabilityChart (1:1 with Range Market)
    const chartCandidateIndices: number[] = [];
    for (const item of sortedByProb.slice(0, 5)) {
      chartCandidateIndices.push(item.idx);
    }
    if (!selectedEliminated && !chartCandidateIndices.includes(hyperOutcomeIdx)) {
      chartCandidateIndices.push(hyperOutcomeIdx);
    }
    if (chartCandidateIndices.length === 0) {
      chartCandidateIndices.push(0);
    }

    const buildSyntheticSparkline = (targetProb: number, seed: number): number[] => {
      const clampedTarget = Math.max(0.01, Math.min(0.99, targetProb));
      const pts: number[] = [];
      let cur = Math.max(0.01, Math.min(0.99, clampedTarget * (0.88 + ((seed * 17) % 24) / 100)));
      for (let i = 0; i < 47; i += 1) {
        const wave = Math.sin((i + seed * 3) * 0.42) * 0.012 + Math.cos((i * 0.71) + seed) * 0.008;
        const drift = (clampedTarget - cur) * 0.09;
        cur = Math.max(0.01, Math.min(0.99, cur + drift + wave));
        pts.push(Number(cur.toFixed(4)));
      }
      pts.push(Number(clampedTarget.toFixed(4)));
      return pts;
    };

    const hyperChartClusterMarkets: ExtendedMarketDto[] = chartCandidateIndices.map((idx, rank) => {
      const seg = hyperSegments[idx]!;
      const pBps = Math.max(10, Math.min(9_990, hm.cachedProbBps[idx] ?? Math.round(seg.probability * 10_000)));
      const q64 = ((BigInt(pBps) << 64n) / 10_000n).toString();
      return {
        marketId: 900_000 + hm.eventId * 100 + idx,
        symbol: `HYP-${hm.eventId}-${idx + 1}`,
        title: `${hm.title ?? `Event #${hm.eventId}`}: ${seg.label}`,
        instrumentKind: 1,
        marketStatus: 1,
        riskGroupId: 0,
        resolutionKind: 2,
        expiryTsS: hm.expiryTsS,
        markPriceQ64: q64,
        indexPriceQ64: q64,
        dEffMicroUsdc: hm.poolYesMicro?.[idx] ?? "0",
        takerFeeBps: hm.takerFeeBps,
        makerRebateBps: 0,
        pythLazerFeedId: 0,
        sparkline: buildSyntheticSparkline(seg.probability, hm.eventId * 31 + idx + 1),
        simplex: {
          groupId: hm.eventId,
          nOutcomes: chartCandidateIndices.length,
          outcomeIdx: rank,
          netCompleteSetsLots: "0",
          minCompleteSetBps: 0,
          isAnchor: rank === 0,
        },
      } as unknown as ExtendedMarketDto;
    });
    const selectedHyperChartMarket =
      hyperChartClusterMarkets.find((m) => m.marketId === 900_000 + hm.eventId * 100 + hyperOutcomeIdx) ??
      hyperChartClusterMarkets[0]!;

    // Top 6 quick-pick pills (plus selected outcome if outside top 6) — mirrors Range Market pill row
    const quickPillIndices: number[] = sortedByProb.slice(0, 6).map((x) => x.idx);
    if (!quickPillIndices.includes(hyperOutcomeIdx)) {
      quickPillIndices.push(hyperOutcomeIdx);
    }

    const executeHyperAction = (side: 0 | 1, isNo: 0 | 1) => {
      if (!onExecuteHyperSimplexTrade) return;
      const limitUsdcMicro =
        side === 1
          ? isNo === 0
            ? buyYesLimit
            : buyNoLimit
          : isNo === 0
            ? sellYesMinPayout
            : sellNoMinPayout;
      void onExecuteHyperSimplexTrade({
        eventId: hm.eventId,
        outcomeIdx: hyperOutcomeIdx,
        side,
        isNo,
        qtyMicro,
        limitUsdcMicro,
        maxSlippageBps: hyperSlippageBps,
      });
    };

    const allHyperActions: ReadonlyArray<{
      key: "buy-yes" | "buy-no" | "sell-yes" | "sell-no";
      testId: string;
      side: 0 | 1;
      isNo: 0 | 1;
      label: string;
      xrayLabel: string;
    }> = [
      { key: "buy-yes", testId: "hyper-buy-yes-btn", side: 1, isNo: 0, label: "Buy Yes", xrayLabel: "Buy YES (0x48)" },
      { key: "buy-no", testId: "hyper-buy-no-btn", side: 1, isNo: 1, label: "Buy No", xrayLabel: "Buy NO (0x48)" },
      { key: "sell-yes", testId: "hyper-sell-yes-btn", side: 0, isNo: 0, label: "Sell Yes", xrayLabel: "Sell YES (0x48)" },
      { key: "sell-no", testId: "hyper-sell-no-btn", side: 0, isNo: 1, label: "Sell No", xrayLabel: "Sell NO (0x48)" },
    ];
    const primaryHyperAction =
      allHyperActions.find((a) => a.key === activeActionKey) ?? allHyperActions[0];
    const secondaryHyperActions = allHyperActions.filter((a) => a.key !== primaryHyperAction.key);

    return (
      <main className="predict-page hyper-event-page" data-world="predict" data-hyper-arena={hm.eventId}>
        {/* Full-Width Unboxed Header + Spectral Distribution ABOVE the 2-Col Grid so Chart & Order Card align at 0px diff */}
        <section className="hyper-top-editorial">
          <header className="event-header-block">
            <div className="hyper-crumb-left">
              <Link href="/predict" className="event-back-link">
                <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
                <span>All Predictions</span>
              </Link>
              {hyperMarkets.length > 1 && (
                <>
                  <span className="hyper-crumb-sep" aria-hidden="true">{"/"}</span>
                  <select
                    aria-label="Switch multi-outcome market"
                    className="meridian-select meridian-select-sm hyper-switcher-select"
                    value={hm.eventId}
                    onChange={(e) => {
                      const nextId = Number(e.target.value);
                      const next = hyperMarkets.find((item) => item.eventId === nextId);
                      if (next) {
                        setHyperOutcomeIdx(0);
                        setLocation(`/predict/${next.slug ?? `hyper-${next.eventId}`}`);
                      }
                    }}
                  >
                    {hyperMarkets.map((item) => (
                      <option key={item.eventId} value={item.eventId}>
                        {`${item.title ?? `Event #${item.eventId}`} (${item.nOutcomes})`}
                      </option>
                    ))}
                  </select>
                </>
              )}
            </div>

            <div className="event-title-row">
              <EventEmblem kind="cluster" size={40} />
              <div className="event-title-stack">
                <h1 className="event-detail-title">
                  {hm.title ?? `Multi-Outcome Event #${hm.eventId}`}
                </h1>
                <div className="event-meta-bar">
                  <div className="event-meta-items">
                    <span className="num">{`${formatCompactUsd(poolTotalMicro)} liquidity`}</span>
                    <span aria-hidden="true">{"\u00B7"}</span>
                    <span className="num">{`Resolves in ${formatTimeUntil(hm.expiryTsS)}`}</span>
                    <span aria-hidden="true">{"\u00B7"}</span>
                    <span className="num">{`${hm.nOutcomes} Outcomes`}</span>
                  </div>

                  <div className="hyper-crumb-actions">
                    <button
                      type="button"
                      className="btn btn-sm btn-ghost event-share-btn"
                      onClick={() => {
                        if (typeof window !== "undefined" && navigator.clipboard?.writeText) {
                          void navigator.clipboard.writeText(window.location.href).catch(() => {});
                        }
                        setCopiedShare(true);
                        window.setTimeout(() => setCopiedShare(false), 1_800);
                      }}
                      aria-label="Copy share link"
                    >
                      {copiedShare ? (
                        <>
                          <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                          <span>Copied</span>
                        </>
                      ) : (
                        <>
                          <Share2 size={14} strokeWidth={1.75} aria-hidden="true" />
                          <span>Share</span>
                        </>
                      )}
                    </button>
                    <Link href="/create?tab=hyper" className="btn btn-sm btn-noon">
                      <Plus size={14} strokeWidth={2} aria-hidden="true" />
                      <span>Create Market</span>
                    </Link>
                  </div>
                </div>
              </div>
            </div>
          </header>

          {/* Unboxed Spectral Range Bar + Selectable Outcome Pills + Status Strip */}
          <div className="event-cluster-header" aria-label="Outcome probability distribution">
            <SpectralRangeBar
              segments={hyperSegments}
              selectedId={String(hyperOutcomeIdx)}
              onSelect={(id) => {
                const idx = Number(id);
                if (Number.isInteger(idx)) setHyperOutcomeIdx(idx);
              }}
              sumProbability={hyperSumPct / 100}
              xrayMode={effectiveXray}
            />

            <div className="event-cluster-pills" role="tablist" aria-label="Leading outcomes">
              {quickPillIndices.map((idx) => {
                const seg = hyperSegments[idx]!;
                const selected = idx === hyperOutcomeIdx;
                const pct = seg.probability * 100;
                return (
                  <button
                    key={idx}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`event-cluster-pill ${selected ? "is-selected" : ""}`}
                    onClick={() => setHyperOutcomeIdx(idx)}
                  >
                    <span
                      className={`cluster-dot ${CONSTELLATION_DOTS[idx % CONSTELLATION_DOTS.length]}`}
                      aria-hidden="true"
                    />
                    <span>{seg.label}</span>
                    <span
                      className={`num event-cluster-pct ${CONSTELLATION_TONES[idx % CONSTELLATION_TONES.length]}`}
                    >
                      {seg.eliminated ? "Out" : `${pct.toFixed(1)}%`}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="cluster-arb-bar">
              <span className="num">
                {`Total odds ${hyperSumPct.toFixed(1)}% · Balanced · ${hm.nOutcomes - eliminatedIndices.length} active choices${eliminatedIndices.length > 0 ? ` · ${eliminatedIndices.length} eliminated` : ""}`}
              </span>
            </div>
          </div>
        </section>

        {/* Even 2-Column Cockpit Grid: Left Probability Chart & Right Order Ticket start at exact 0px level */}
        <div className="hyper-cockpit-grid">
          <div className="event-detail-main">
            {/* Live Multi-Line Probability Chart (TradingView Lightweight Charts) */}
            <PredictProbabilityChart
              market={selectedHyperChartMarket}
              clusterMarkets={hyperChartClusterMarkets}
            />
          </div>

          {/* Right 360px Sticky Calm Sculptural Ticket (1:1 Mirror of PredictOutcomeTicket on Range Market) */}
          <div className="event-ticket-desktop">
            <aside
              className="event-ticket-rail"
              data-testid="hyper-simplex-panel"
              aria-label="Hyper-Simplex trade ticket"
            >
              {/* Top Outcome Header Row (Matches `• < $165    14.0%` on Range Market) */}
              <div className="hyper-ticket-outcome-bar">
                <div className="hyper-ticket-outcome-picker">
                  <span
                    className={`cluster-dot ${CONSTELLATION_DOTS[hyperOutcomeIdx % CONSTELLATION_DOTS.length]}`}
                    aria-hidden="true"
                  />
                  <select
                    aria-label="Hyper-Simplex Outcome"
                    className="hyper-ticket-inline-select"
                    value={hyperOutcomeIdx}
                    onChange={(e) => setHyperOutcomeIdx(Number(e.target.value))}
                  >
                    {hyperSegments.map((s, idx) => (
                      <option key={idx} value={idx}>
                        {`${s.label}${s.eliminated ? " (Out)" : ""}`}
                      </option>
                    ))}
                  </select>
                </div>
                <span className="hyper-ticket-outcome-pct num">
                  {selectedEliminated ? "Out" : `${selectedProbPct}%`}
                </span>
              </div>

              {/* Buy | Sell Underline Tabs */}
              <div className="ticket-seg-header" role="tablist" aria-label="Trade side">
                <button
                  type="button"
                  role="tab"
                  aria-selected={hyperSheetSide === 1}
                  className={`ticket-seg-btn ${hyperSheetSide === 1 ? "is-active" : ""}`}
                  onClick={() => setHyperSheetSide(1)}
                >
                  Buy
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={hyperSheetSide === 0}
                  className={`ticket-seg-btn ${hyperSheetSide === 0 ? "is-active" : ""}`}
                  onClick={() => setHyperSheetSide(0)}
                >
                  Sell
                </button>
              </div>

              {/* Yes / No Tactile Toggle Pills */}
              <div className="ticket-outcome-grid">
                <button
                  type="button"
                  className={`ticket-outcome-btn ${hyperSheetIsNo === 0 ? "btn-zenith" : "btn-zenith-tint"}`}
                  disabled={selectedEliminated}
                  onClick={() => setHyperSheetIsNo(0)}
                >
                  <span>Yes</span>
                  <span className="num">{`${selectedProbPct}¢`}</span>
                </button>
                <button
                  type="button"
                  className={`ticket-outcome-btn ${hyperSheetIsNo === 1 ? "btn-nadir" : "btn-nadir-tint"}`}
                  disabled={selectedEliminated}
                  onClick={() => setHyperSheetIsNo(1)}
                >
                  <span>No</span>
                  <span className="num">{`${selectedNoPct}¢`}</span>
                </button>
              </div>

              {/* Amount Input + Real Margin Balance + Quick Preset Chips */}
              <div className="ticket-field">
                <div className="ticket-field-head">
                  <span>Shares</span>
                  <span className="num">
                    {hyperMarginBalMicro > 0n
                      ? `Bal: ${formatUsd(hyperMarginBalMicro)}`
                      : `Est. cost $${activeEstSpendUsd.toFixed(2)}`}
                  </span>
                </div>
                <div className="input-box ticket-input-box">
                  <span className="ticket-dollar-prefix">$</span>
                  <input
                    type="number"
                    min={1}
                    aria-label="Shares ($1/lot)"
                    className="ticket-amount-input num"
                    value={hyperQtyUsd}
                    onChange={(e) => setHyperQtyUsd(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>
                <div className="ticket-quick-chips">
                  {([10, 50, 100] as const).map((delta) => (
                    <button
                      key={delta}
                      type="button"
                      className="ticket-quick-chip num"
                      onClick={() => setHyperQtyUsd((prev) => prev + delta)}
                    >
                      {`+$${delta}`}
                    </button>
                  ))}
                  <button
                    type="button"
                    className="ticket-quick-chip"
                    onClick={() =>
                      setHyperQtyUsd(
                        hyperMarginBalMicro > 0n
                          ? Math.max(10, Math.min(1000, Math.floor(Number(hyperMarginBalMicro) / 1e6)))
                          : 250
                      )
                    }
                  >
                    Max
                  </button>
                </div>
              </div>

              {/* Borderless --surface-well To Win Pill-Well + Emerald ROI Badge + Expandable Slippage */}
              <div className="ticket-towin-box">
                <div className="ticket-towin-row">
                  <span className="ticket-towin-label">
                    {hyperSheetSide === 1 ? "To Win" : "Est. Payout"}
                  </span>
                  <div className="ticket-towin-right">
                    <span className="ticket-towin-amount num">
                      {`$${activeEstPayoutUsd.toFixed(2)}`}
                    </span>
                    {hyperSheetSide === 1 && activeRoiPct > 0 && (
                      <span className="hyper-roi-pill num">{`+${activeRoiPct}%`}</span>
                    )}
                    <button
                      type="button"
                      className={`ticket-details-toggle${hyperDetailsOpen ? " is-open" : ""}`}
                      aria-expanded={hyperDetailsOpen}
                      aria-label="Toggle order details and slippage"
                      onClick={() => setHyperDetailsOpen((open) => !open)}
                    >
                      <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                    </button>
                  </div>
                </div>

                <div className={`ticket-details-accordion${hyperDetailsOpen ? " is-open" : ""}`}>
                  <div className="ticket-details-inner">
                    <div className="ticket-meta-list">
                      <div className="ticket-meta-row">
                        <span className="ticket-meta-k">
                          {hyperSheetSide === 1 ? "Estimated cost" : "Net proceeds"}
                        </span>
                        <span className="num">{`$${activeEstSpendUsd.toFixed(2)}`}</span>
                      </div>
                      {hyperSheetSide === 1 && (
                        <div className="ticket-meta-row">
                          <span className="ticket-meta-k">Potential profit</span>
                          <span className="num tone-zenith">{`+$${activeNetProfitUsd.toFixed(2)}`}</span>
                        </div>
                      )}
                      <div className="ticket-meta-row">
                        <span className="ticket-meta-k">Max slippage</span>
                        <div className="hyper-slip-pills">
                          {([50, 100, 500] as const).map((bps) => (
                            <button
                              key={bps}
                              type="button"
                              className={`hyper-slip-pill num${hyperSlippageBps === bps ? " is-active" : ""}`}
                              onClick={() => setHyperSlippageBps(bps)}
                            >
                              {`${(bps / 100).toFixed(bps < 100 ? 1 : 0)}%`}
                            </button>
                          ))}
                        </div>
                      </div>
                      {onExecuteHyperSimplexTrade && (
                        <div className="hyper-alt-actions-row">
                          {secondaryHyperActions.map((act) => (
                            <button
                              key={act.key}
                              type="button"
                              data-testid={act.testId}
                              className="hyper-alt-action-btn"
                              disabled={!canTradeHyper || submitting || selectedEliminated}
                              onClick={() => executeHyperAction(act.side, act.isNo)}
                            >
                              {effectiveXray ? act.xrayLabel : act.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Primary Sculptural CTA + Quiet Review in Execution Sheet Link */}
              <div className="ticket-cta-stack">
                {onExecuteHyperSimplexTrade ? (
                  <button
                    type="button"
                    data-testid={primaryHyperAction.testId}
                    className={`btn ticket-cta ${hyperSheetIsNo === 0 ? "btn-zenith" : "btn-nadir"}`}
                    disabled={!canTradeHyper || submitting || selectedEliminated}
                    onClick={() => executeHyperAction(primaryHyperAction.side, primaryHyperAction.isNo)}
                  >
                    {selectedEliminated
                      ? "Outcome Eliminated"
                      : submitting
                        ? "Confirming..."
                        : !canTradeHyper
                          ? "Connect to Trade"
                          : `${effectiveXray ? primaryHyperAction.xrayLabel : primaryHyperAction.label} · ${selectedSeg?.label ?? `#${hyperOutcomeIdx + 1}`}`}
                  </button>
                ) : (
                  <button
                    type="button"
                    className={`btn ticket-cta ${hyperSheetIsNo === 0 ? "btn-zenith" : "btn-nadir"}`}
                    disabled={selectedEliminated}
                    onClick={() => setHyperSheetOpen(true)}
                  >
                    {selectedEliminated ? "Outcome Eliminated" : "Connect to Trade"}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-ghost ticket-sheet-trigger"
                  disabled={selectedEliminated}
                  onClick={() => setHyperSheetOpen(true)}
                >
                  Review in Execution Sheet
                </button>
                {hyperResStatus && <div className="label-meta num">{hyperResStatus}</div>}
              </div>

              <div className="ticket-collateral-strip">
                <span>JitoSOL &amp; USDC Collateral</span>
                <span className="num">
                  {`Est. cost $${activeEstSpendUsd.toFixed(2)} · Pool fee ${(hm.takerFeeBps / 100).toFixed(2)}%`}
                </span>
                {effectiveXray && (
                  <span className="mono">
                    {`op=0x48 · eventId=${hm.eventId} · limit=${(Number(activeLimitMicro) / 1e6).toFixed(2)} USDC`}
                  </span>
                )}
              </div>
            </aside>
          </div>
        </div>

        {/* Dedicated Full-Width Below-the-Fold Section for Smooth Independent Scrollability */}
        <div className="event-below-fold-section">
          <section className="event-tabs-section" aria-label="All outcomes, pool, and resolution">
            <div className="event-tabs-bar" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={hyperDockTab === "outcomes"}
                className={`event-tab-btn${hyperDockTab === "outcomes" ? " is-active" : ""}`}
                onClick={() => setHyperDockTab("outcomes")}
              >
                {`All Outcomes (${hm.nOutcomes})`}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={hyperDockTab === "lp"}
                className={`event-tab-btn${hyperDockTab === "lp" ? " is-active" : ""}`}
                onClick={() => setHyperDockTab("lp")}
              >
                Pool &amp; Redeem
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={hyperDockTab === "rules"}
                className={`event-tab-btn${hyperDockTab === "rules" ? " is-active" : ""}`}
                onClick={() => setHyperDockTab("rules")}
              >
                Resolution &amp; Oracle
              </button>
            </div>

            {hyperDockTab === "outcomes" && (
              <div className="event-tab-panel" aria-label="Outcome constellation">
                <div className="hyper-arena-toolbar">
                  <div className="input-box hyper-search-box">
                    <input
                      type="search"
                      aria-label="Filter outcomes"
                      placeholder={`Search ${hm.nOutcomes} outcomes...`}
                      value={hyperSearch}
                      onChange={(e) => setHyperSearch(e.target.value)}
                    />
                  </div>
                  <div className="hyper-filter-group" role="group" aria-label="Outcome status filter">
                    {(["all", "active", "eliminated"] as const).map((key) => (
                      <button
                        key={key}
                        type="button"
                        className={`chip chip-btn ${hyperFilter === key ? "is-active" : ""}`}
                        aria-pressed={hyperFilter === key}
                        onClick={() => setHyperFilter(key)}
                      >
                        {key === "all"
                          ? `All (${hm.nOutcomes})`
                          : key === "active"
                            ? `Active (${hm.nOutcomes - eliminatedIndices.length})`
                            : `Eliminated (${eliminatedIndices.length})`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="hyper-constellation-grid" role="group" aria-label="All outcomes">
                  {visibleOutcomes.map(({ seg, idx }) => {
                    const isSelected = idx === hyperOutcomeIdx;
                    const pct = (seg.probability * 100).toFixed(1);
                    const noPct = ((1 - seg.probability) * 100).toFixed(1);
                    const posMicro = safeBigIntLocal(hyperPosDto?.yesMicro?.[idx]);
                    return (
                      <div
                        key={idx}
                        className={`hyper-outcome-tile${isSelected ? " is-selected" : ""}${seg.eliminated ? " is-eliminated" : ""}`}
                      >
                        <button
                          type="button"
                          className="hyper-tile-select"
                          onClick={() => setHyperOutcomeIdx(idx)}
                        >
                          <div className="hyper-tile-top">
                            <span className="hyper-tile-id">
                              <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true">
                                <circle
                                  cx="4"
                                  cy="4"
                                  r="4"
                                  fill={seg.eliminated ? "var(--fg-3)" : hyperOutcomeFill(idx)}
                                />
                              </svg>
                              <span className="num">{`#${idx + 1}`}</span>
                            </span>
                            <span className="num hyper-tile-prob">
                              {seg.eliminated ? "Out" : `${pct}%`}
                            </span>
                          </div>
                          <div className="hyper-tile-label">{seg.label}</div>
                          {posMicro > 0n && (
                            <div className="label-meta num tone-zenith">
                              {`Held: ${(Number(posMicro) / 1e6).toFixed(0)} sh`}
                            </div>
                          )}
                        </button>

                        {!seg.eliminated && (
                          <div className="hyper-tile-quick-row">
                            <button
                              type="button"
                              className="hyper-tile-side-btn is-yes num"
                              onClick={() => {
                                setHyperOutcomeIdx(idx);
                                setHyperSheetSide(1);
                                setHyperSheetIsNo(0);
                              }}
                            >
                              {`Yes ${pct}¢`}
                            </button>
                            <button
                              type="button"
                              className="hyper-tile-side-btn is-no num"
                              onClick={() => {
                                setHyperOutcomeIdx(idx);
                                setHyperSheetSide(1);
                                setHyperSheetIsNo(1);
                              }}
                            >
                              {`No ${noPct}¢`}
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {hyperDockTab === "lp" && (
              <div className="event-tab-panel hyper-pool-panel">
                <div className="hyper-pool-grid">
                  <div className="hyper-pool-well">
                    <div className="hyper-pool-well-head">
                      <span className="hyper-pool-well-title">Redeem &amp; Auto-Merge</span>
                      <span className="label-meta">Claim winning shares or merge complete sets</span>
                    </div>
                    {onRedeemHyperSimplex && (
                      <button
                        type="button"
                        data-testid="hyper-redeem-btn"
                        className="btn btn-sm"
                        disabled={!canTradeHyper || submitting}
                        onClick={() => void onRedeemHyperSimplex(hm.eventId)}
                      >
                        {effectiveXray ? "Redeem / Auto-Merge (0x49)" : "Redeem / Auto-Merge"}
                      </button>
                    )}
                  </div>

                  {onManageHyperSimplexLp && (
                    <div className="hyper-pool-well">
                      <div className="hyper-pool-well-head">
                        <span className="hyper-pool-well-title">
                          {`Liquidity Pool · ${(hm.lpFeeShareBps / 100).toFixed(0)}% fee share`}
                        </span>
                        <span className="label-meta">
                          Earn swap fees across all {hm.nOutcomes} outcomes
                        </span>
                      </div>
                      <div className="hyper-lp-inline-controls">
                        <div className="input-box hyper-lp-input">
                          <span className="ticket-dollar-prefix">$</span>
                          <input
                            type="number"
                            min={1}
                            aria-label="LP Shares"
                            className="num"
                            value={hyperLpSharesUsd}
                            onChange={(e) =>
                              setHyperLpSharesUsd(Math.max(1, Number(e.target.value) || 1))
                            }
                          />
                        </div>
                        <button
                          type="button"
                          data-testid="hyper-lp-deposit-btn"
                          className="btn btn-sm btn-zenith-tint"
                          disabled={!canTradeHyper || submitting}
                          onClick={() =>
                            void onManageHyperSimplexLp({
                              eventId: hm.eventId,
                              isDeposit: true,
                              shareAmount: BigInt(Math.max(1, Math.round(hyperLpSharesUsd * 1_000_000))),
                            })
                          }
                        >
                          {effectiveXray ? "LP Deposit (0x34)" : "Add LP"}
                        </button>
                        <button
                          type="button"
                          data-testid="hyper-lp-withdraw-btn"
                          className="btn btn-sm btn-ghost"
                          disabled={!canTradeHyper || submitting}
                          onClick={() =>
                            void onManageHyperSimplexLp({
                              eventId: hm.eventId,
                              isDeposit: false,
                              shareAmount: BigInt(Math.max(1, Math.round(hyperLpSharesUsd * 1_000_000))),
                            })
                          }
                        >
                          {effectiveXray ? "LP Withdraw (0x34)" : "Remove LP"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
                <div className="hyper-pool-foot">
                  <span className="label-meta num">
                    {`Total pool liquidity: ${formatCompactUsd(poolTotalMicro)} · Taker fee ${(hm.takerFeeBps / 100).toFixed(2)}%`}
                  </span>
                  <Link href="/earn" className="predict-hero-link">
                    <span>View all LP Pools in Earn</span>
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                </div>
              </div>
            )}

            {hyperDockTab === "rules" && (
              <div className="event-tab-panel">
                <p className="event-prose">
                  This multi-outcome event resolves to exactly one winning outcome out of{" "}
                  {hm.nOutcomes} choices. Each winning Yes share redeems for $1.00 USDC. Outcomes
                  that become impossible before expiry can be progressively eliminated, cleanly
                  redistributing probability across remaining contenders.
                </p>
                <div className="event-kv-grid">
                  <div className="event-kv-card">
                    <span className="event-kv-label">Active Outcomes</span>
                    <span className="event-kv-val num">
                      {`${hm.nOutcomes - eliminatedIndices.length} / ${hm.nOutcomes}`}
                    </span>
                  </div>
                  <div className="event-kv-card">
                    <span className="event-kv-label">Pool Liquidity</span>
                    <span className="event-kv-val num">{formatCompactUsd(poolTotalMicro)}</span>
                  </div>
                  <div className="event-kv-card">
                    <span className="event-kv-label">LP Fee Share</span>
                    <span className="event-kv-val num">{`${(hm.lpFeeShareBps / 100).toFixed(0)}%`}</span>
                  </div>
                </div>
              </div>
            )}
          </section>

          <MarketCommunityHub
            marketKey={`hyper-${hm.eventId}`}
            symbol={`Event #${hm.eventId}`}
            title={hm.title ?? `Multi-Outcome Event #${hm.eventId}`}
            category="macro"
            gatewayUrl={gatewayUrl}
            walletPubkey={margin?.owner ?? null}
            mode="split"
          />

          <PlainGuideRail
            triggerLabel="How multi-outcome markets work"
            headline="Only one outcome wins and pays $1.00 per Yes share — prices across all active choices sum to 100%."
            steps={[
              {
                label: "Pick an outcome",
                body: "Select any choice from the probability bar, chart pills, or All Outcomes list.",
              },
              {
                label: "Trade Yes or No",
                body: "Buy Yes if you think that outcome wins, or buy No to bet against it with continuous pool liquidity.",
              },
              {
                label: "Win $1 per share",
                body: "Impossible choices can be eliminated early; winning shares redeem for $1.00 USDC at resolution.",
              },
            ]}
          />

          {/* Desk / X-Ray: 0x08 Modes 0..=5 Progressive Elimination & Resolution Inspector */}
          {(isDesk || effectiveXray) && (
            <section className="event-tab-panel" aria-label="Hyper-Simplex resolution modes">
              <div className="predict-panel-head">
                <h2 className="predict-panel-title">
                  {effectiveXray
                    ? "0x08 ResolveOrEliminateHyperSimplex (Modes 0..=5)"
                    : "Progressive Elimination & Resolution"}
                </h2>
                <span className="chip num">
                  {effectiveXray
                    ? `eliminatedMask=${elimMask.toString()} · 4,096 B POD`
                    : `${eliminatedIndices.length} of ${hm.nOutcomes} eliminated`}
                </span>
              </div>
              <div className="hairline-list">
                {HYPER_RESOLUTION_MODES.map((m) => (
                  <div key={m.mode} className="hairline-row">
                    <span className="num">
                      {effectiveXray ? `Mode ${m.mode} · ${m.name}` : m.name}
                    </span>
                    <span className="label-meta">
                      {m.mode === 4 && eliminatedIndices.length > 0
                        ? `Eliminated indices: ${eliminatedIndices.map((i) => `#${i + 1}`).join(", ")}`
                        : m.desc}
                    </span>
                  </div>
                ))}
              </div>
              <div className="hyper-actions-row">
                <button
                  type="button"
                  data-testid="hyper-mode-0-btn"
                  className="btn btn-sm btn-ghost"
                  disabled={submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 0,
                        outcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    setHyperResStatus(
                      `Pyth range checked for #${hyperOutcomeIdx + 1} (${selectedSeg?.label ?? ""})`
                    );
                  }}
                >
                  {effectiveXray ? "Pyth Range (0x08 Mode 0)" : "Pyth Range"}
                </button>
                <button
                  type="button"
                  data-testid="hyper-mode-1-btn"
                  className="btn btn-sm"
                  disabled={selectedEliminated || submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 1,
                        outcomeIdx: hyperOutcomeIdx,
                        winningOutcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    setHyperResStatus(
                      `Winner proposed: #${hyperOutcomeIdx + 1} (${selectedSeg?.label ?? ""})`
                    );
                  }}
                >
                  {effectiveXray ? "Propose Winner (0x08 Mode 1)" : "Propose Winner"}
                </button>
                <button
                  type="button"
                  data-testid="hyper-mode-2-btn"
                  className="btn btn-sm btn-ghost"
                  disabled={submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 2,
                        outcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    setHyperResStatus(
                      `Challenge submitted for #${hyperOutcomeIdx + 1} (${selectedSeg?.label ?? ""})`
                    );
                  }}
                >
                  {effectiveXray ? "Challenge (0x08 Mode 2)" : "Challenge"}
                </button>
                <button
                  type="button"
                  data-testid="hyper-mode-3-btn"
                  className="btn btn-sm btn-noon"
                  disabled={selectedEliminated || submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 3,
                        outcomeIdx: hyperOutcomeIdx,
                        winningOutcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    setHyperResStatus(
                      `Finalized winner: #${hyperOutcomeIdx + 1} (${selectedSeg?.label ?? ""})`
                    );
                  }}
                >
                  {effectiveXray ? "Finalize Winner (0x08 Mode 3)" : "Finalize Winner"}
                </button>
                <button
                  type="button"
                  data-testid="hyper-mode-4-btn"
                  className="btn btn-sm btn-ghost"
                  disabled={selectedEliminated || submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 4,
                        outcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    const nextMask = elimMask | (1n << BigInt(hyperOutcomeIdx));
                    setLocalEliminatedByEvent((prev) => ({
                      ...prev,
                      [hm.eventId]: nextMask.toString(),
                    }));
                    setHyperResStatus(
                      `Outcome #${hyperOutcomeIdx + 1} (${selectedSeg?.label ?? ""}) marked eliminated`
                    );
                  }}
                >
                  {selectedEliminated
                    ? "Already Eliminated"
                    : effectiveXray
                      ? `Eliminate #${hyperOutcomeIdx + 1} (0x08 Mode 4)`
                      : `Eliminate #${hyperOutcomeIdx + 1}`}
                </button>
                <button
                  type="button"
                  data-testid="hyper-mode-5-btn"
                  className="btn btn-sm btn-nadir-tint"
                  disabled={submitting || (!canTradeHyper && !resolveHyperFn)}
                  onClick={async () => {
                    if (resolveHyperFn) {
                      const res = await resolveHyperFn({
                        eventId: hm.eventId,
                        marketId: String(hm.eventId),
                        mode: 5,
                        outcomeIdx: hyperOutcomeIdx,
                      });
                      if (res && res.ok === false) {
                        setHyperResStatus(res.message);
                        return;
                      }
                    }
                    setHyperResStatus(`Emergency void triggered for Event #${hm.eventId}`);
                  }}
                >
                  {effectiveXray ? "Emergency Void (0x08 Mode 5)" : "Emergency Void"}
                </button>
                {hyperResStatus && <span className="label-meta num">{hyperResStatus}</span>}
              </div>
            </section>
          )}
        </div>

        {/* Mobile Sticky Bottom Bar (1:1 Range Market mobile experience) */}
        <div className="event-mobile-bar" role="region" aria-label="Quick outcome actions">
          <button
            type="button"
            className="btn btn-zenith"
            disabled={selectedEliminated}
            onClick={() => {
              setHyperSheetSide(1);
              setHyperSheetIsNo(0);
              setHyperSheetOpen(true);
            }}
          >
            {`Yes ${selectedProbPct}¢`}
          </button>
          <button
            type="button"
            className="btn btn-nadir"
            disabled={selectedEliminated}
            onClick={() => {
              setHyperSheetSide(1);
              setHyperSheetIsNo(1);
              setHyperSheetOpen(true);
            }}
          >
            {`No ${selectedNoPct}¢`}
          </button>
        </div>

        {/* Soft Iris Lilac ExecutionSheet for Hyper-Simplex Arena */}
        <ExecutionSheet
          open={hyperSheetOpen}
          onClose={() => setHyperSheetOpen(false)}
          pillar="predict"
          badge={`${hm.nOutcomes} Outcomes`}
          title={`${hyperSheetSide === 1 ? "Buy" : "Sell"} ${hyperSheetIsNo === 1 ? "No" : "Yes"} · ${selectedSeg?.label ?? `#${hyperOutcomeIdx + 1}`}`}
          subtitle={hm.title ?? `Hyper-Simplex Event #${hm.eventId}`}
          footer={
            <>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setHyperSheetOpen(false)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn-sheet-primary"
                disabled={!canTradeHyper || submitting || selectedEliminated}
                onClick={async () => {
                  if (onExecuteHyperSimplexTrade) {
                    await onExecuteHyperSimplexTrade({
                      eventId: hm.eventId,
                      outcomeIdx: hyperOutcomeIdx,
                      side: hyperSheetSide,
                      isNo: hyperSheetIsNo,
                      qtyMicro,
                      limitUsdcMicro:
                        hyperSheetSide === 1
                          ? hyperSheetIsNo === 0
                            ? buyYesLimit
                            : buyNoLimit
                          : hyperSheetIsNo === 0
                            ? sellYesMinPayout
                            : sellNoMinPayout,
                      maxSlippageBps: hyperSlippageBps,
                    });
                  } else if (offlineSimActive) {
                    setHyperResStatus(
                      `Simulated ${hyperSheetSide === 1 ? "Buy" : "Sell"} ${hyperSheetIsNo === 1 ? "No" : "Yes"} on #${hyperOutcomeIdx + 1}`
                    );
                  }
                  setHyperSheetOpen(false);
                }}
              >
                {submitting
                  ? "Confirming..."
                  : selectedEliminated
                    ? "Eliminated"
                    : !canTradeHyper
                      ? "Connect Wallet"
                      : `${walletConnected ? "Confirm" : "Simulate"} ${hyperSheetSide === 1 ? "Buy" : "Sell"} ${hyperSheetIsNo === 1 ? "No" : "Yes"}`}
              </button>
            </>
          }
        >
          <div className="predict-sheet-form">
            <div className="ticket-seg-header">
              <button
                type="button"
                className={`ticket-seg-btn ${hyperSheetSide === 1 ? "is-active" : ""}`}
                onClick={() => setHyperSheetSide(1)}
              >
                Buy
              </button>
              <button
                type="button"
                className={`ticket-seg-btn ${hyperSheetSide === 0 ? "is-active" : ""}`}
                onClick={() => setHyperSheetSide(0)}
              >
                Sell
              </button>
            </div>
            <div className="ticket-outcome-grid">
              <button
                type="button"
                className={`ticket-outcome-btn ${hyperSheetIsNo === 0 ? "btn-zenith" : "btn-zenith-tint"}`}
                onClick={() => setHyperSheetIsNo(0)}
              >
                <span>Yes</span>
                <span className="num">{`${(probBps / 100).toFixed(1)}¢`}</span>
              </button>
              <button
                type="button"
                className={`ticket-outcome-btn ${hyperSheetIsNo === 1 ? "btn-nadir" : "btn-nadir-tint"}`}
                onClick={() => setHyperSheetIsNo(1)}
              >
                <span>No</span>
                <span className="num">{`${((10_000 - probBps) / 100).toFixed(1)}¢`}</span>
              </button>
            </div>
            <label className="hyper-control-field">
              <span>Shares ($1 payout if winner)</span>
              <input
                type="number"
                min={1}
                className="input-box num"
                value={hyperQtyUsd}
                onChange={(e) => setHyperQtyUsd(Math.max(1, Number(e.target.value) || 1))}
              />
            </label>
            <div className="hairline-list">
              <div className="hairline-row">
                <span>Estimated Cost / Proceeds</span>
                <span className="num">
                  {hyperSheetSide === 1
                    ? `$${(Number(hyperSheetIsNo === 0 ? estBuyYesCost : estBuyNoCost) / 1e6).toFixed(2)}`
                    : `$${(Number(hyperSheetIsNo === 0 ? estSellYesNet : estSellNoNet) / 1e6).toFixed(2)}`}
                </span>
              </div>
              {effectiveXray && (
                <div className="hairline-row">
                  <span>Instruction</span>
                  <span className="mono">{`op=0x48 · evt=#${hm.eventId} · idx=${hyperOutcomeIdx}`}</span>
                </div>
              )}
            </div>
          </div>
        </ExecutionSheet>
      </main>
    );
  }

  if (!activeEvent) {
    return (
      <main className="predict-page" data-world="predict">
        <Link href="/predict" className="event-back-link">
          <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
          <span>All Predictions</span>
        </Link>
        <section className="predict-panel">
          <h1 className="event-detail-title">Event not found</h1>
          <p className="event-prose">
            This prediction market could not be resolved on the active SVM cluster. Return to the
            Predict discovery feed to browse live events.
          </p>
        </section>
      </main>
    );
  }

  // Strictly scope DCR telemetry to the currently displayed market (never bleed stale DCR across routes!)
  const activeDcr = dcr && dcr.marketId === activeEvent.marketId ? dcr : null;
  const effectiveDcrState = activeDcr?.dcrState ?? activeEvent.dcrState ?? 0;

  const midBps = liveMidBpsFor(activeEvent);
  const topAsk = snap?.asks[0]?.priceTick ?? null;
  const topBid = snap?.bids[0]?.priceTick ?? null;
  const yesAskBps = topAsk && topAsk > 0 && topAsk < 10_000 ? topAsk : null;
  const noAskBps =
    topBid && topBid > 0 && topBid < 10_000 ? Math.max(100, 10_000 - topBid) : null;
  const quote = formatPredictQuote(midBps, yesAskBps, noAskBps);
  const deltaBps = activeEvent.change24hBps ?? activeEvent.sessionChangeBps ?? null;

  const activeClusterIdx = isCluster
    ? Math.max(
        0,
        clusterMarkets.findIndex((m) => m.marketId === activeEvent.marketId)
      )
    : -1;

  const clusterProbs = isCluster ? clusterMarkets.map((m) => liveMidBpsFor(m) / 100) : [];
  const clusterSumPct = clusterProbs.reduce((acc, p) => acc + p, 0);
  const clusterArbGapPct = Math.abs(clusterSumPct - 100);
  const showClusterArb = isCluster && clusterArbGapPct > 0.5;
  const effectiveMarketLiqMicro = (m: ExtendedMarketDto): bigint => {
    const dEff = safeBigIntLocal(m.dEffMicroUsdc);
    if (dEff > 0n) return dEff;
    const vault = safeBigIntLocal(m.totalVaultUsdcMicro);
    if (vault > 0n) return vault;
    return safeBigIntLocal(m.microSlab?.bondMicroUsdc);
  };
  const totalLiquidityMicro = isCluster
    ? clusterMarkets.reduce((acc, m) => acc + effectiveMarketLiqMicro(m), 0n)
    : effectiveMarketLiqMicro(activeEvent);

  const pageHeadline = isCluster
    ? deriveClusterHeading(clusterMarkets, activeEvent.simplex?.groupId ?? 1)
    : activeEvent.title || activeEvent.symbol;

  const strikeUsd =
    safeBigIntLocal(activeEvent.parametricStrikeQ64) > 0n
      ? q64MicroToUsd(safeBigIntLocal(activeEvent.parametricStrikeQ64))
      : null;
  const indexUsd =
    safeBigIntLocal(activeEvent.indexPriceQ64) > 0n
      ? q64MicroToUsd(safeBigIntLocal(activeEvent.indexPriceQ64))
      : null;

  // Strictly match on-chain SDK constants: MARKET_STATUS_FROZEN_DISPUTE (3) is NOT resolved!
  const isResolved =
    activeEvent.marketStatus === MARKET_STATUS_RESOLVED ||
    effectiveDcrState === DCR_STATE_FINALIZED;
  const isDcrProposed = effectiveDcrState === DCR_STATE_FAST_TRACK_PENDING;
  const isDcrFrozen = effectiveDcrState === DCR_STATE_CIRCUIT_BREAKER_FROZEN;
  const fastTrackUnlockTsS = activeDcr?.fastTrackUnlockTsS ?? activeEvent.fastTrackUnlockTsS ?? 0;
  const nowSec = Math.floor(Date.now() / 1000);
  const canFinalizeDcr =
    isDcrFrozen || (isDcrProposed && (!fastTrackUnlockTsS || nowSec >= fastTrackUnlockTsS));
  const proposedOutcomeBps = activeDcr?.proposedOutcomeBps ?? activeEvent.proposedOutcomeBps;
  const resolvedOutcomeBps = activeDcr?.resolvedOutcomeBps ?? activeEvent.resolvedOutcomeBps;

  const isIsolatedCommunity = Boolean(activeEvent.microSlab?.isolated);
  const isPythSyncPending = Boolean(
    isIsolatedCommunity &&
      activeEvent.resolutionKind === 1 &&
      !isResolved &&
      (activeEvent.lastLazerTsUs === "0" || activeEvent.lastLazerTsUs === "")
  );
  const microActions = isIsolatedCommunity
    ? resolveMicroSlabActions({
        market: activeEvent,
        callerPubkey: margin?.owner ?? null,
        callerMarginPubkey: margin?.marginPubkey ?? null,
        xrayMode: effectiveXray,
        nowTsS: nowSec,
      })
    : [];
  const reclaimBondAction = microActions.find((a) => a.action === 2);
  const emergencyVoidAction = microActions.find((a) => a.action === 7);

  const runSafe = (fn: () => Promise<void>) => {
    void fn().catch(() => {
      // Upstream workspace handler surfaces error toast & receipt.
    });
  };

  const handleCopyShareUrl = () => {
    if (typeof window === "undefined") return;
    const url = window.location.href;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      void navigator.clipboard.writeText(url).catch(() => {});
    }
    setCopiedShare(true);
    window.setTimeout(() => setCopiedShare(false), 1_800);
  };

  const handleSelectClusterOutcome = (member: ExtendedMarketDto) => {
    setSelectedOutcomeId(member.marketId);
    onSelectMarket(member.marketId);
    setLocation(marketToRoute(member));
  };

  const linkedPerpHref = linkedPerp
    ? `${marketToRoute(linkedPerp)}?from=${encodeURIComponent(slug)}&arm=hedge`
    : null;

  const ticketElement = (
    <PredictOutcomeTicket
      market={activeEvent}
      allMarkets={markets}
      margin={margin}
      juniorTailVault={juniorTailVault}
      simPreview={simPreview}
      crossMarginTogetherMicro={crossMarginTogetherMicro}
      crossMarginSeparateMicro={crossMarginSeparateMicro}
      crossMarginSavedMicro={crossMarginSavedMicro}
      walletConnected={walletConnected}
      submitting={submitting}
      xrayMode={effectiveXray}
      side={ticketSide}
      onChangeSide={setTicketSide}
      isNo={ticketIsNo}
      onChangeIsNo={setTicketIsNo}
      armHedgeSeq={armHedgeSeq}
      clusterOutcomeLabel={
        isCluster ? extractOutcomeLabel(activeEvent, Math.max(0, activeClusterIdx)) : undefined
      }
      clusterDotClass={
        isCluster
          ? CONSTELLATION_DOTS[Math.max(0, activeClusterIdx) % CONSTELLATION_DOTS.length]
          : undefined
      }
      clusterMarkets={isCluster ? clusterMarkets : undefined}
      pythSyncPending={isPythSyncPending}
      onSubmitOrder={onSubmitOrder}
      onSubmitAtomicPair={onSubmitAtomicPair}
      onSubmitRange={onSubmitRange}
      onRequestSimulate={onRequestSimulate}
      onOpenDeposit={onOpenDeposit}
    />
  );

  return (
    <main className="event-detail-page" data-world="predict" data-event-slug={slug}>
      {/* Band 1: Full-Width Unboxed Editorial Header + Hero Probability / Spectral Bar ABOVE the 2-Col Grid */}
      <section className="event-top-editorial">
        {/* 1. Back Link + Emblem + InterVariable Event Question + Metadata */}
        <header className="event-header-block">
          <Link href="/predict" className="event-back-link">
            <ArrowLeft size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>All Predictions</span>
          </Link>

          <div className="event-title-row">
            <EventEmblem
              kind={isCluster && !activeEvent.imageUrl ? "cluster" : undefined}
              market={isCluster && !activeEvent.imageUrl ? undefined : activeEvent}
              size={40}
            />
            <div className="event-title-stack">
              <h1 className="event-detail-title">{pageHeadline}</h1>
              <div className="event-meta-bar">
                <div className="event-meta-items">
                  <span className="num">{`${formatCompactUsd(totalLiquidityMicro)} liquidity`}</span>
                  <span aria-hidden="true">{"\u00B7"}</span>
                  <span className="num">
                    {formatTimeUntil(activeEvent.expiryTsS) === "Expired"
                      ? "Expired"
                      : `Resolves in ${formatTimeUntil(activeEvent.expiryTsS)}`}
                  </span>
                  <span aria-hidden="true">{"\u00B7"}</span>
                  <span>{formatOracleSourceLabel(activeEvent, isDesk || effectiveXray)}</span>
                </div>

                <div className="hyper-crumb-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost event-share-btn"
                    onClick={handleCopyShareUrl}
                    aria-label="Copy share link"
                  >
                    {copiedShare ? (
                      <>
                        <Check size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>Copied</span>
                      </>
                    ) : (
                      <>
                        <Share2 size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span>Share</span>
                      </>
                    )}
                  </button>
                  <Link href="/create?tab=predict" className="btn btn-sm btn-noon">
                    <Plus size={14} strokeWidth={2} aria-hidden="true" />
                    <span>Create Market</span>
                  </Link>
                </div>
              </div>
            </div>
          </div>
        </header>

        {/* V6.2 Single-Row Community Sandbox / Compact Binary Slab Banner */}
        {isIsolatedCommunity && activeEvent.microSlab && (
          <section
            className="predict-sandbox-banner"
            role="region"
            aria-label="Community market sandbox status"
          >
            <div className="predict-sandbox-group">
              <span className="pillar-pill" data-pillar="predict">
                <ShieldCheck size={13} aria-hidden="true" />
                <span>
                  {effectiveXray
                    ? "CompactBinarySlab (9,264 B · 0x07/0x14/0x33/0x4A)"
                    : isDesk
                      ? "Compact 1¢–99¢ Binary Slab · Isolated"
                      : "USDC-Only Isolated"}
                </span>
              </span>
              <span className="num">
                {`Creator Bond ${formatUsd(safeBigIntLocal(activeEvent.microSlab.bondMicroUsdc), false, 0)}`}
              </span>
              {isPythSyncPending && (
                <span className="label-meta tone-warn" role="status">
                  {"Syncing live Pyth feed\u2026"}
                </span>
              )}
            </div>

            {(reclaimBondAction || emergencyVoidAction) && onManageMicroSlab && (
              <div className="predict-sandbox-actions">
                {reclaimBondAction && isResolved && (
                  <button
                    type="button"
                    className="btn btn-sm btn-zenith-tint"
                    disabled={submitting}
                    onClick={() =>
                      runSafe(() =>
                        onManageMicroSlab(activeEvent.marketId, 2, {
                          primaryMargin: reclaimBondAction.primaryMargin,
                        })
                      )
                    }
                  >
                    {reclaimBondAction.label}
                  </button>
                )}
                {emergencyVoidAction && (
                  <button
                    type="button"
                    className="btn btn-sm btn-nadir-tint"
                    disabled={submitting}
                    title={emergencyVoidAction.description}
                    onClick={() =>
                      runSafe(() =>
                        onManageMicroSlab(activeEvent.marketId, 7, {
                          anchorMarketId: emergencyVoidAction.anchorMarketId,
                        })
                      )
                    }
                  >
                    {emergencyVoidAction.label}
                  </button>
                )}
              </div>
            )}
          </section>
        )}

        {/* 2. Hero Probability Row (Lune + 56px RollingNum OR Swiss Spectral Range Bar + Cluster Pills) */}
        {isCluster ? (
          <section className="event-cluster-header">
            {(() => {
              const segments: SpectralRangeSegment[] = clusterMarkets.map((member, idx) => ({
                id: String(member.marketId),
                label: extractOutcomeLabel(member, idx),
                probability: (clusterProbs[idx] ?? 0) / 100,
                liquidityUsd: Number(safeBigIntLocal(member.dEffMicroUsdc)) / 1e6,
                hasPosition: heldClusterMarketIds.has(member.marketId),
                colorIndex: idx,
              }));
              return (
                <SpectralRangeBar
                  segments={segments}
                  selectedId={String(activeEvent.marketId)}
                  onSelect={(id) => {
                    const found = clusterMarkets.find((m) => String(m.marketId) === id);
                    if (found) handleSelectClusterOutcome(found);
                  }}
                  sumProbability={clusterSumPct / 100}
                  onRebalance={
                    showClusterArb
                      ? () =>
                          runSafe(() =>
                            onRebalanceSimplex(
                              activeEvent.simplex?.groupId ?? 1,
                              clusterMarkets
                            )
                          )
                      : undefined
                  }
                  xrayMode={effectiveXray}
                />
              );
            })()}

            <div className="event-cluster-pills" role="tablist" aria-label="Cluster outcomes">
              {clusterMarkets.map((member, idx) => {
                const selected = member.marketId === activeEvent.marketId;
                const pct = clusterProbs[idx] ?? 0;
                return (
                  <button
                    key={member.marketId}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    className={`event-cluster-pill ${selected ? "is-selected" : ""}`}
                    onClick={() => handleSelectClusterOutcome(member)}
                  >
                    <span
                      className={`cluster-dot ${CONSTELLATION_DOTS[idx % CONSTELLATION_DOTS.length]}`}
                      aria-hidden="true"
                    />
                    <span>{extractOutcomeLabel(member, idx)}</span>
                    <span
                      className={`num event-cluster-pct ${CONSTELLATION_TONES[idx % CONSTELLATION_TONES.length]}`}
                    >
                      {`${pct.toFixed(1)}%`}
                    </span>
                  </button>
                );
              })}
            </div>

            {activeEvent.resolutionKind === 2 && (
              <div className="cluster-rows" role="list" aria-label="Multi-choice outcome Yes and No quotes">
                {clusterMarkets.map((member, idx) => {
                  const pct = clusterProbs[idx] ?? 0;
                  const label = extractOutcomeLabel(member, idx);
                  const legMidBps = liveMidBpsFor(member);
                  const legQuote = formatPredictQuote(legMidBps, null, null);
                  return (
                    <div key={`mc-row-${member.marketId}`} role="listitem" className="cluster-outcome-row">
                      <button
                        type="button"
                        className="cluster-outcome-id btn-ghost"
                        onClick={() => handleSelectClusterOutcome(member)}
                      >
                        <span
                          className={`cluster-dot ${CONSTELLATION_DOTS[idx % CONSTELLATION_DOTS.length]}`}
                          aria-hidden="true"
                        />
                        <span className="cluster-outcome-name">{label}</span>
                      </button>
                      <div className="cluster-outcome-right">
                        <span
                          className={`cluster-outcome-pct num ${CONSTELLATION_TONES[idx % CONSTELLATION_TONES.length]}`}
                        >
                          {`${pct.toFixed(1)}%`}
                        </span>
                        <button
                          type="button"
                          className="cluster-quick-link"
                          aria-label={`Yes ${legQuote.yesAskCents} on ${label}`}
                          onClick={() => {
                            handleSelectClusterOutcome(member);
                            setTicketSide("BUY");
                            setTicketIsNo(false);
                          }}
                        >
                          {`Yes ${legQuote.yesAskCents}`}
                        </button>
                        <button
                          type="button"
                          className="cluster-quick-link"
                          aria-label={`No ${legQuote.noAskCents} on ${label}`}
                          onClick={() => {
                            handleSelectClusterOutcome(member);
                            setTicketSide("BUY");
                            setTicketIsNo(true);
                          }}
                        >
                          {`No ${legQuote.noAskCents}`}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {(() => {
              const netSetsRaw =
                activeEvent.simplex?.netCompleteSetsLots ??
                clusterMarkets[0]?.simplex?.netCompleteSetsLots;
              const netSetsLots = safeBigIntLocal(netSetsRaw);
              if (showClusterArb) {
                const estSurplusPer100 = clusterArbGapPct.toFixed(2);
                return (
                  <div className="cluster-arb-ribbon is-imbalanced">
                    <span className="num tone-noon cluster-arb-copy">
                      {`Total odds ${clusterSumPct.toFixed(1)}% \u00B7 Est. +$${estSurplusPer100} / 100 sets`}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm btn-noon"
                      aria-label={effectiveXray ? "Rebalance Odds (0x45)" : "Rebalance Odds"}
                      disabled={rebalancingSimplex}
                      onClick={() =>
                        runSafe(() =>
                          onRebalanceSimplex(
                            activeEvent.simplex?.groupId ?? 1,
                            clusterMarkets
                          )
                        )
                      }
                    >
                      {rebalancingSimplex
                        ? "Rebalancing\u2026"
                        : effectiveXray
                          ? "Rebalance Odds (0x45)"
                          : "Rebalance Odds"}
                    </button>
                  </div>
                );
              }
              return (
                <div className="cluster-arb-ribbon" role="status" aria-label="Price range odds balance">
                  <span className="num label-meta">
                    {`Total odds ${clusterSumPct.toFixed(1)}% \u00B7 Balanced`}
                    {netSetsLots > 0n ? ` \u00B7 ${formatLots(netSetsLots)} complete sets` : ""}
                  </span>
                </div>
              );
            })()}
          </section>
        ) : (
          <section className="event-hero-prob-row" aria-label="Current market probability">
            <div className="event-hero-prob-main">
              <span className="event-hero-prob-phrase">
                <span className="event-hero-prob-num">
                  <RollingNum
                    value={midBps / 100}
                    suffix="%"
                    format={{ minimumFractionDigits: 1, maximumFractionDigits: 1 }}
                  />
                </span>
                <span className="event-hero-prob-suffix">chance</span>
              </span>
              <LuneGlyph p={midBps / 10_000} size={44} />
              {deltaBps !== null && (
                <span
                  className={`predict-delta-pill num ${
                    deltaBps > 0 ? "is-zenith" : deltaBps < 0 ? "is-nadir" : ""
                  }`}
                >
                  {formatBpsPct(deltaBps, true, 1)}
                </span>
              )}
            </div>
          </section>
        )}
      </section>

      {/* Band 2: Even 2-Column Trading Cockpit — Chart & Order Book Left, Sticky Order Ticket Right (0px top diff!) */}
      <div className="event-cockpit-grid">
        <div className="event-detail-main">
          {/* Sole Focal Probability Chart Stage (height 436px -> plot >= 400px, NO secondary ASCII plot) */}
          <PredictProbabilityChart
            market={activeEvent}
            clusterMarkets={isCluster ? clusterMarkets : undefined}
            height={436}
          />

          {/* Dedicated Order Book Panel right below the Chart inside the Trading Cockpit */}
          <section className="event-book-card" aria-label="Order Book">
            <div className="event-book-card-head">
              <h2 className="event-book-card-title">Order Book</h2>
              <div className="event-book-controls">
                <button
                  type="button"
                  className={`chip chip-btn ${bookViewSide === "YES" ? "is-active" : ""}`}
                  onClick={() => setBookViewSide("YES")}
                >
                  Trade Yes
                </button>
                <button
                  type="button"
                  className={`chip chip-btn ${bookViewSide === "NO" ? "is-active" : ""}`}
                  onClick={() => setBookViewSide("NO")}
                >
                  Trade No
                </button>
                <span className="label-meta num">
                  {bookDisplay.clobPct !== null && bookDisplay.ammPct !== null
                    ? `Liquidity: ${bookDisplay.clobPct}% Order Book \u00B7 ${bookDisplay.ammPct}% AMM`
                    : "Liquidity: Syncing\u2026"}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-expanded={bookExpanded}
                  onClick={() => setBookExpanded((prev) => !prev)}
                >
                  {bookExpanded ? (
                    <>
                      <span>Top 5</span>
                      <ChevronUp size={15} strokeWidth={1.75} aria-hidden="true" />
                    </>
                  ) : (
                    <>
                      <span>Expand Depth</span>
                      <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                    </>
                  )}
                </button>
              </div>
            </div>

            {activeEvent.orPmAmm?.enabled && (() => {
              const deltaSigma = q64ToDisplayNumber(
                safeBigIntLocal(activeEvent.orPmAmm.zOffsetQ64),
                10_000n
              );
              const sign = deltaSigma > 0 ? "+" : deltaSigma < 0 ? "\u2212" : "\u00B1";
              const absSigma = Math.abs(deltaSigma).toFixed(2);
              const rawDetail = `OR-pm-AMM recenter \u03B4 ${sign}${absSigma}\u03C3 \u00B7 LVR fee ${activeEvent.ammDynamicFeeBps}bps${activeEvent.orPmAmm.asymFeeEnabled ? " (asym)" : ""}`;
              const feePct = (activeEvent.ammDynamicFeeBps / 100).toFixed(2);
              return (
                <div
                  className="predict-or-telemetry-row"
                  aria-label="Auto-Adjusted AMM status"
                  title={rawDetail}
                >
                  <span className="label-meta">
                    {effectiveXray ? "OR-pm-AMM" : "Auto-Adjusted AMM"}
                  </span>
                  <span className="num">
                    {effectiveXray
                      ? `Recenter \u03B4 ${sign}${absSigma}\u03C3 \u00B7 LVR fee ${activeEvent.ammDynamicFeeBps}bps${activeEvent.orPmAmm.asymFeeEnabled ? " (asym)" : ""}`
                      : `Dynamic Fee ${feePct}%`}
                  </span>
                </div>
              );
            })()}

            <div className="event-book-columns">
              <div className="event-book-side">
                <div className="event-book-side-title">
                  <span>{`Bids (${bookViewSide})`}</span>
                  <span>Shares</span>
                  <span>Book / AMM</span>
                </div>
                {bookDisplay.bids.length === 0 ? (
                  <div className="predict-tape-empty">{"Loading bids\u2026"}</div>
                ) : (
                  bookDisplay.bids.map((lvl, idx) => (
                    <button
                      key={`bid-${lvl.priceBps}-${idx}`}
                      type="button"
                      className="event-book-row"
                      onClick={() => {
                        setTicketSide("SELL");
                        setTicketIsNo(bookViewSide === "NO");
                      }}
                    >
                      <svg
                        className="event-book-depth-svg"
                        viewBox="0 0 100 28"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          x={0}
                          y={0}
                          width={lvl.barPct}
                          height={28}
                          className="event-book-depth-rect is-bid"
                        />
                      </svg>
                      <span className="event-book-cell event-book-price num num-cond tone-zenith">
                        {lvl.priceText}
                      </span>
                      <span className="event-book-cell event-book-cell-right num num-cond">
                        {formatLots(lvl.totalLots)}
                      </span>
                      <span className="event-book-cell event-book-cell-right num num-cond tone-muted">
                        {`${100 - lvl.ammSharePct}% / ${lvl.ammSharePct}%`}
                      </span>
                    </button>
                  ))
                )}
              </div>

              <div className="event-book-side">
                <div className="event-book-side-title">
                  <span>{`Asks (${bookViewSide})`}</span>
                  <span>Shares</span>
                  <span>Book / AMM</span>
                </div>
                {bookDisplay.asks.length === 0 ? (
                  <div className="predict-tape-empty">{"Loading asks\u2026"}</div>
                ) : (
                  bookDisplay.asks.map((lvl, idx) => (
                    <button
                      key={`ask-${lvl.priceBps}-${idx}`}
                      type="button"
                      className="event-book-row"
                      onClick={() => {
                        setTicketSide("BUY");
                        setTicketIsNo(bookViewSide === "NO");
                      }}
                    >
                      <svg
                        className="event-book-depth-svg"
                        viewBox="0 0 100 28"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          x={0}
                          y={0}
                          width={lvl.barPct}
                          height={28}
                          className="event-book-depth-rect is-ask"
                        />
                      </svg>
                      <span className="event-book-cell event-book-price num num-cond tone-nadir">
                        {lvl.priceText}
                      </span>
                      <span className="event-book-cell event-book-cell-right num num-cond">
                        {formatLots(lvl.totalLots)}
                      </span>
                      <span className="event-book-cell event-book-cell-right num num-cond tone-muted">
                        {`${100 - lvl.ammSharePct}% / ${lvl.ammSharePct}%`}
                      </span>
                    </button>
                  ))
                )}
              </div>
            </div>
          </section>
        </div>

        {/* Desktop Right Sticky 360px Calm Outcome Ticket (Aligned at exact 0px plane with Chart!) */}
        <aside
          ref={ticketDesktopRef}
          className="event-ticket-desktop"
          aria-label="Order ticket sidebar"
        >
          {ticketElement}
        </aside>
      </div>

      {/* Band 3: Separate Full-Width Below-the-Fold Section for Smooth Independent Scrollability */}
      <div className="event-below-fold-section">
        <section className="event-tabs-section" aria-label="Event details">
          <div className="event-tabs-bar" role="tablist">
            {(
              [
                { id: "activity", label: "Activity & Position" },
                { id: "resolution", label: "Resolution & Oracle" },
                { id: "cross-margin", label: "Cross-Margin" },
                { id: "discussion", label: "Research & Chat" },
                { id: "news", label: "Live News" },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`event-tab-btn ${activeTab === tab.id ? "is-active" : ""}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {/* Tab 2: Activity & Position */}
          {activeTab === "activity" && (
            <div className="event-activity-stack" role="tabpanel">
              <div className="event-tab-panel">
                <div className="predict-panel-head">
                  <h2 className="predict-panel-title">Your Position</h2>
                </div>

                {eventPositions.length === 0 ? (
                  <p className="event-prose">
                    No open shares on this event yet. Use the order ticket to buy Yes or No shares.
                  </p>
                ) : (
                  <div className="event-kv-grid">
                    {eventPositions.map((pos) => {
                      const posMkt =
                        markets.find((m) => m.marketId === pos.marketId) ?? activeEvent;
                      const yesLots = safeBigIntLocal(pos.yesLots);
                      const noLots = safeBigIntLocal(pos.noLots);
                      const isCollar = pos.leverageMode === 1;
                      const posResolved =
                        posMkt.marketStatus === MARKET_STATUS_RESOLVED ||
                        posMkt.dcrState === DCR_STATE_FINALIZED;
                      return (
                        <div key={`pos-${pos.marketId}-${pos.slotIndex}`} className="event-kv-card">
                          <span className="event-kv-label">{posMkt.title || posMkt.symbol}</span>
                          <span className="event-kv-val num">
                            {yesLots > 0n ? `${formatLots(yesLots)} Yes` : ""}
                            {yesLots > 0n && noLots > 0n ? " \u00B7 " : ""}
                            {noLots > 0n ? `${formatLots(noLots)} No` : ""}
                          </span>
                          <span className="label-meta num">
                            {isCollar
                              ? `Held to expiry \u00B7 auto-stop at ${(pos.collarFloorBps / 100).toFixed(1)}\u00A2`
                              : `Mark ${(pos.cachedMarkProbBps / 100).toFixed(1)}\u00A2`}
                          </span>
                          {posResolved && onRedeemOutcome && (
                            <button
                              type="button"
                              className="btn btn-sm btn-noon event-claim-btn"
                              disabled={submitting}
                              onClick={() => runSafe(() => onRedeemOutcome(pos.marketId))}
                            >
                              {effectiveXray ? "Claim Payout (0x43)" : "Claim Payout"}
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <LivePredictionTape
                markets={markets}
                activityEvents={activityEvents}
                recentFills={recentFills}
                filterMarketIds={
                  isCluster ? clusterMarkets.map((m) => m.marketId) : [activeEvent.marketId]
                }
                title="Event Fills & Protocol Activity"
                maxRows={12}
                xrayMode={effectiveXray}
              />
            </div>
          )}

          {/* Tab 3: Resolution & Oracle — 3-Item Summary Strip + Pure-CSS .v7-collapse Spec Disclosure */}
          {activeTab === "resolution" && (
            <div className="event-tab-panel" role="tabpanel">
              <div className="predict-panel-head">
                <h2 className="predict-panel-title">
                  <ShieldCheck size={18} strokeWidth={1.75} aria-hidden="true" />
                  <span>Resolution Rules</span>
                </h2>
                <span className="chip">{describeDcrState(effectiveDcrState)}</span>
              </div>

              <p className="event-prose">
                {activeDcr?.resolutionSpec?.question ||
                  activeEvent.resolutionSummary ||
                  `Resolves automatically at expiry using ${formatOracleSourceLabel(activeEvent, isDesk || effectiveXray)}.`}
              </p>

              {/* Compact 3-Item Summary Strip (Oracle · Strike · Closes In) */}
              <div className="event-oracle-strip">
                <div className="event-kv-card">
                  <span className="event-kv-label">Oracle</span>
                  <span className="event-kv-val">
                    {formatOracleSourceLabel(activeEvent, isDesk || effectiveXray)}
                  </span>
                </div>

                <div className="event-kv-card">
                  <span className="event-kv-label">
                    {strikeUsd !== null ? "Strike" : indexUsd !== null ? "Live Index" : "Settlement"}
                  </span>
                  <span className="event-kv-val num">
                    {strikeUsd !== null
                      ? `$${strikeUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                      : indexUsd !== null
                        ? `$${indexUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
                        : isResolved && resolvedOutcomeBps !== undefined
                          ? formatOutcomeBpsLabel(resolvedOutcomeBps)
                          : "Binary Yes / No"}
                  </span>
                </div>

                <div className="event-kv-card">
                  <span className="event-kv-label">Closes In</span>
                  <span className="event-kv-val num">{formatTimeUntil(activeEvent.expiryTsS)}</span>
                </div>
              </div>

              {/* Actionable DCR Controls (always visible immediately when proposed/disputed/resolved) */}
              {(isDcrProposed || isDcrFrozen || isResolved) && (
                <div className="event-action-row">
                  {isDcrProposed && onChallengeDcr && (
                    <div className="dcr-challenge-group">
                      <div
                        className="dcr-outcome-seg"
                        role="group"
                        aria-label="Counter-outcome for dispute"
                      >
                        {(
                          isCluster
                            ? ([
                                { bps: 10_000 as const, label: "YES (100%)" },
                                { bps: 0 as const, label: "NO (0%)" },
                              ] as const)
                            : ([
                                { bps: 10_000 as const, label: "YES (100%)" },
                                { bps: 5_000 as const, label: "Void 50/50" },
                                { bps: 0 as const, label: "NO (0%)" },
                              ] as const)
                        ).map((opt) => {
                          const isSameAsProposed =
                            proposedOutcomeBps !== undefined && opt.bps === proposedOutcomeBps;
                          return (
                            <button
                              key={opt.bps}
                              type="button"
                              className={`dcr-outcome-btn ${challengeOutcomeBps === opt.bps ? "is-active" : ""}`}
                              aria-pressed={challengeOutcomeBps === opt.bps}
                              aria-label={`Select counter-outcome ${opt.label}`}
                              disabled={isSameAsProposed}
                              onClick={() => setChallengeOutcomeBps(opt.bps)}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                      <button
                        type="button"
                        className="btn btn-nadir-tint"
                        aria-label={effectiveXray ? "Dispute Result (0x22)" : "Dispute Result"}
                        disabled={
                          submitting ||
                          (proposedOutcomeBps !== undefined &&
                            challengeOutcomeBps === proposedOutcomeBps)
                        }
                        onClick={() =>
                          runSafe(() =>
                            onChallengeDcr(activeEvent.marketId, challengeOutcomeBps)
                          )
                        }
                      >
                        {effectiveXray ? "Dispute Result (0x22)" : "Dispute Result"}
                      </button>
                    </div>
                  )}
                  {(isDcrProposed || isDcrFrozen) && onFinalizeDcr && (
                    <button
                      type="button"
                      className="btn btn-noon"
                      aria-label={
                        isDcrFrozen && !isAdmin
                          ? "Disputed \u2014 awaiting Oracle Review"
                          : effectiveXray
                            ? "Finalize Result (0x23)"
                            : "Finalize Result"
                      }
                      disabled={submitting || !canFinalizeDcr || (isDcrFrozen && !isAdmin)}
                      onClick={() =>
                        runSafe(() =>
                          onFinalizeDcr(
                            activeEvent.marketId,
                            activeEvent.simplex?.anchorMktId
                          )
                        )
                      }
                    >
                      {isDcrFrozen && !isAdmin
                        ? "Disputed \u2014 awaiting Oracle Review"
                        : canFinalizeDcr
                          ? effectiveXray
                            ? "Finalize Result (0x23)"
                            : "Finalize Result"
                          : `Dispute Window (${formatTimeUntil(fastTrackUnlockTsS)})`}
                    </button>
                  )}
                  {isResolved && onRedeemOutcome && (
                    <button
                      type="button"
                      className="btn btn-zenith"
                      disabled={submitting}
                      onClick={() => runSafe(() => onRedeemOutcome(activeEvent.marketId))}
                    >
                      {effectiveXray ? "Claim Payout (0x43)" : "Claim Payout"}
                    </button>
                  )}
                </div>
              )}

              {/* Pure-CSS .v7-collapse Disclosure for Full Oracle & Dispute Spec */}
              <div className="event-spec-disclosure">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost event-spec-toggle"
                  aria-expanded={specExpanded}
                  onClick={() => setSpecExpanded((prev) => !prev)}
                >
                  <span>Full Oracle &amp; Dispute Spec</span>
                  {specExpanded ? (
                    <ChevronUp size={14} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={14} strokeWidth={1.75} aria-hidden="true" />
                  )}
                </button>

                <div className="v7-collapse" data-open={specExpanded ? "true" : "false"}>
                  <div className="v7-collapse-inner">
                    <div className="event-spec-body">
                      <div className="event-kv-grid">
                        {indexUsd !== null && strikeUsd !== null && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Live index price</span>
                            <span className="event-kv-val num">
                              {`$${indexUsd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`}
                            </span>
                          </div>
                        )}

                        {isDcrProposed && proposedOutcomeBps !== undefined && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Proposed outcome</span>
                            <span className="event-kv-val num">{formatOutcomeBpsLabel(proposedOutcomeBps)}</span>
                          </div>
                        )}

                        {isResolved && resolvedOutcomeBps !== undefined && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Resolved outcome</span>
                            <span className="event-kv-val num tone-zenith">
                              {formatOutcomeBpsLabel(resolvedOutcomeBps)}
                            </span>
                          </div>
                        )}

                        {activeDcr && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Oracle Signers</span>
                            <span className="event-kv-val num">
                              {`${activeDcr.teeAttestationCount} / ${Math.max(1, activeDcr.teeQuorumThreshold)}`}
                              {activeDcr.teeEnclaveSigners.length > 0
                                ? ` (${activeDcr.teeEnclaveSigners.filter(Boolean).length} nodes)`
                                : ""}
                            </span>
                          </div>
                        )}

                        {isNonZeroPubkey(activeDcr?.dcrProposer) && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Result Proposer</span>
                            <span className="event-kv-val mono">
                              {activeDcr.dcrProposer.length > 14
                                ? `${activeDcr.dcrProposer.slice(0, 6)}\u2026${activeDcr.dcrProposer.slice(-4)}`
                                : activeDcr.dcrProposer}
                            </span>
                          </div>
                        )}

                        {isNonZeroPubkey(activeDcr?.dcrChallenger) && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Dispute Challenger</span>
                            <span className="event-kv-val mono">
                              {activeDcr.dcrChallenger.length > 14
                                ? `${activeDcr.dcrChallenger.slice(0, 6)}\u2026${activeDcr.dcrChallenger.slice(-4)}`
                                : activeDcr.dcrChallenger}
                            </span>
                          </div>
                        )}

                        {(() => {
                          const srcList =
                            activeDcr?.verdictProtocol?.sources &&
                            activeDcr.verdictProtocol.sources.length > 0
                              ? activeDcr.verdictProtocol.sources
                              : activeDcr?.resolutionSpec?.sources &&
                                  activeDcr.resolutionSpec.sources.length > 0
                                ? activeDcr.resolutionSpec.sources
                                : activeDcr?.resolutionSpec?.sourceUrl
                                  ? [activeDcr.resolutionSpec.sourceUrl]
                                  : [];
                          if (srcList.length === 0) return null;
                          return (
                            <div className="event-kv-card">
                              <span className="event-kv-label">
                                {srcList.length > 1
                                  ? `Authoritative sources (${srcList.length})`
                                  : "Resolution source"}
                              </span>
                              {srcList.map((srcUrl) =>
                                /^https:\/\//i.test(srcUrl.trim()) ? (
                                  <a
                                    key={srcUrl}
                                    href={srcUrl.trim()}
                                    target="_blank"
                                    rel="noreferrer noopener"
                                    className="dcr-spec-link label-meta"
                                  >
                                    {srcUrl}
                                  </a>
                                ) : (
                                  <span key={srcUrl} className="label-meta mono">
                                    {srcUrl}
                                  </span>
                                )
                              )}
                            </div>
                          );
                        })()}

                        {(activeDcr?.verdictProtocol?.cutoffUtcIso ||
                          activeDcr?.resolutionSpec?.cutoffUtcIso) && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Exact UTC cutoff</span>
                            <span className="event-kv-val mono">
                              {formatUtcCutoffDisplay(
                                (activeDcr?.verdictProtocol?.cutoffUtcIso ??
                                  activeDcr?.resolutionSpec?.cutoffUtcIso)!
                              )}
                            </span>
                          </div>
                        )}

                        {activeDcr?.resolutionSpec &&
                          (activeDcr.resolutionSpec.comparisonOp ||
                            activeDcr.resolutionSpec.thresholdBpsOrValue) && (
                            <div className="event-kv-card">
                              <span className="event-kv-label">Settlement rule</span>
                              <span className="event-kv-val num">
                                {[
                                  activeDcr.resolutionSpec.comparisonOp,
                                  activeDcr.resolutionSpec.thresholdBpsOrValue,
                                ]
                                  .filter(Boolean)
                                  .join(" ")}
                              </span>
                            </div>
                          )}

                        {safeBigIntLocal(
                          activeDcr?.proposerBondMicroUsdc ?? activeEvent.proposerBondMicroUsdc
                        ) > 0n && (
                          <div className="event-kv-card">
                            <span className="event-kv-label">Proposer bond</span>
                            <span className="event-kv-val num">
                              {formatUsd(
                                safeBigIntLocal(
                                  activeDcr?.proposerBondMicroUsdc ?? activeEvent.proposerBondMicroUsdc
                                )
                              )}
                            </span>
                          </div>
                        )}
                      </div>

                      {(activeDcr?.verdictProtocol?.tooEarlyRule ||
                        activeDcr?.resolutionSpec?.tooEarlyRule) && (
                        <p className="event-prose label-meta">
                          {`TOO_EARLY deferral: ${activeDcr?.verdictProtocol?.tooEarlyRule ?? activeDcr?.resolutionSpec?.tooEarlyRule}`}
                        </p>
                      )}

                      {(activeDcr?.verdictProtocol?.ambiguousRule ||
                        activeDcr?.resolutionSpec?.ambiguousRule) && (
                        <p className="event-prose label-meta">
                          {`AMBIGUOUS escalation: ${activeDcr?.verdictProtocol?.ambiguousRule ?? activeDcr?.resolutionSpec?.ambiguousRule}`}
                        </p>
                      )}

                      {activeDcr?.resolutionSpec?.voidCondition && (
                        <p className="event-prose label-meta">
                          {`Void safeguard: ${activeDcr.resolutionSpec.voidCondition}`}
                        </p>
                      )}

                      {(activeDcr?.verdictProtocol?.rulesHashHex ||
                        activeDcr?.verdictProtocol?.promptTemplateHashHex ||
                        (effectiveXray && activeDcr?.onChainSpecHashHex)) && (
                        <div className="ticket-xray-block">
                          {[
                            activeDcr?.verdictProtocol?.rulesHashHex
                              ? `rules_hash=${activeDcr.verdictProtocol.rulesHashHex.slice(0, 16)}...`
                              : null,
                            activeDcr?.verdictProtocol?.promptTemplateHashHex
                              ? `prompt_hash=${activeDcr.verdictProtocol.promptTemplateHashHex.slice(0, 16)}...`
                              : null,
                            activeDcr?.onChainSpecHashHex
                              ? `spec_hash=${activeDcr.onChainSpecHashHex.slice(0, 16)}... (verified=${String(activeDcr.hashVerified)})`
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" \u00B7 ")}
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Tab 4: Shared Cross-Margin (Full Interactive SPAN Risk Simulator matching Portfolio) */}
          {activeTab === "cross-margin" && (
            <div className="event-tab-panel" role="tabpanel">
              <div className="space-section-head">
                <div className="space-section-head-copy">
                  <div className="space-row-group">
                    <h2 className="predict-panel-title">
                      <Layers size={18} strokeWidth={1.75} aria-hidden="true" />
                      <span>Shared Cross-Margin</span>
                    </h2>
                    <span className="chip">{formatMarginGroupLabel(activeEvent.riskGroupId)}</span>
                  </div>
                  <p className="space-meta">
                    Drag the slider or tap a shock preset to see how a sudden market move affects your PnL and liquidation buffer.
                  </p>
                </div>

                <div className="space-row-group">
                  <span className="chip">
                    {cmSimModel.hasLiveNodes ? "Normal Risk Mode" : "Hedge Preview"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    aria-expanded={cmShowOffsetBar}
                    onClick={() => setCmShowOffsetBar((v) => !v)}
                  >
                    {cmShowOffsetBar ? "Hide Offset Bar" : "Offset Bar"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    aria-expanded={cmShowScenarios}
                    onClick={() => setCmShowScenarios((v) => !v)}
                  >
                    {cmShowScenarios ? "Hide Scenarios" : "Scenarios"}
                  </button>
                </div>
              </div>

              {/* Plain-English Live Impact Summary Bar + Quick Shock Presets */}
              <div className="portfolio-sim-readout num">
                <span className="portfolio-sim-readout-main">
                  {cmShockBps !== 0 && cmSimModel.shockedPnlMicro !== null ? (
                    <>
                      If <strong>{formatMarginGroupLabel(activeEvent.riskGroupId)}</strong> moves{" "}
                      <strong className={cmShockBps < 0 ? "tone-nadir" : "tone-zenith"}>
                        {`${cmShockBps > 0 ? "+" : MINUS}${(Math.abs(cmShockBps) / 100).toFixed(0)}%`}
                      </strong>
                      : Est. PnL{" "}
                      <strong className={cmSimModel.shockedPnlMicro < 0n ? "tone-nadir" : "tone-zenith"}>
                        {formatUsd(cmSimModel.shockedPnlMicro, true, 0)}
                      </strong>
                    </>
                  ) : cmSimModel.bufferMicro !== null ? (
                    <>
                      At today&apos;s prices for{" "}
                      <strong>{formatMarginGroupLabel(activeEvent.riskGroupId)}</strong>:{" "}
                      <strong className={cmSimModel.bufferMicro > 0n ? "tone-zenith" : "tone-nadir"}>
                        {cmSimModel.bufferMicro > 0n
                          ? `+${formatUsd(cmSimModel.bufferMicro, false, 0)} above liquidation`
                          : `At liquidation threshold (${formatUsd(cmSimModel.bufferMicro, true, 0)})`}
                      </strong>
                    </>
                  ) : (
                    <>
                      Simulated pair:{" "}
                      <strong>
                        {`${linkedPerp?.symbol ?? "PERP"} + ${activeEvent.symbol}`}
                      </strong>
                      {cmSimModel.previewSavedUsd > 0 && (
                        <>
                          {" \u00B7 "}
                          <strong className="tone-zenith">
                            {`Est. margin saved ${formatUsd(BigInt(Math.round(cmSimModel.previewSavedUsd * 1e6)), false, 0)}`}
                          </strong>
                        </>
                      )}
                    </>
                  )}
                </span>
                <div className="portfolio-shock-presets" role="group" aria-label="Quick price shock presets">
                  {([-2000, -1000, 0, 1000, 2000] as const).map((bps) => {
                    const active = cmShockBps === bps;
                    return (
                      <button
                        key={bps}
                        type="button"
                        className={`portfolio-shock-pill num ${active ? "is-active" : ""}`}
                        onClick={() => setCmShockBps(bps)}
                      >
                        {bps === 0 ? "Today" : `${bps > 0 ? "+" : MINUS}${Math.abs(bps) / 100}%`}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="portfolio-cad-pair">
                {cmShowOffsetBar && (
                  <div className="portfolio-cad-band">
                    <CadMarginBlueprint
                      mode="portfolio"
                      separateUsd={cmSimModel.previewSeparateUsd}
                      togetherUsd={cmSimModel.previewTogetherUsd}
                      savedUsd={cmSimModel.previewSavedUsd}
                      legALabel={linkedPerp?.symbol ?? "PERP"}
                      legBLabel={activeEvent.symbol}
                      xrayMode={effectiveXray}
                    />
                  </div>
                )}

                <SpanStressCurveSvg
                  group={cmSimModel.activeGroup}
                  nodes={cmSimModel.previewNodes}
                  separatePnlNodesMicro={cmSimModel.liveSeparateNodes}
                  initialMarginMicro={
                    cmSimModel.togetherMicro ??
                    BigInt(Math.round(cmSimModel.previewTogetherUsd * 1e6))
                  }
                  maintMarginMicro={
                    cmSimModel.maintMicro ??
                    BigInt(Math.round(cmSimModel.previewTogetherUsd * 0.65 * 1e6))
                  }
                  crossMarginSavedMicro={
                    cmSimModel.savedMicro > 0n
                      ? cmSimModel.savedMicro
                      : BigInt(Math.round(cmSimModel.previewSavedUsd * 1e6))
                  }
                  spotShockBps={cmShockBps}
                  stressRadiusBps={cmSimModel.stressRadiusBps}
                  groupLabel={formatMarginGroupLabel(activeEvent.riskGroupId)}
                />
              </div>

              {/* Interactive Spot Stress Slider */}
              <div className="stress-slider-bar">
                <span className="space-meta">Simulate spot move</span>
                <span className="num space-meta tone-nadir">{`${MINUS}${Math.round(cmSimModel.stressRadiusBps / 100)}%`}</span>
                <input
                  type="range"
                  min={-cmSimModel.stressRadiusBps}
                  max={cmSimModel.stressRadiusBps}
                  step={100}
                  value={cmShockBps}
                  aria-label="Simulate spot price move"
                  className="space-range-slider"
                  onChange={(e) => setCmShockBps(Number(e.target.value))}
                  onDoubleClick={() => setCmShockBps(0)}
                />
                <span className="num space-meta tone-zenith">{`+${Math.round(cmSimModel.stressRadiusBps / 100)}%`}</span>
                <span className="num pane-heading">
                  {cmShockBps === 0
                    ? "Spot 0%"
                    : `${cmShockBps > 0 ? "+" : MINUS}${(Math.abs(cmShockBps) / 100).toFixed(0)}%`}
                </span>
                {cmShockBps !== 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setCmShockBps(0)}
                  >
                    Reset
                  </button>
                )}
              </div>

              {/* Optional 9-Node Numeric Scenario Table */}
              {cmShowScenarios && cmSimModel.activeCurveNodes.length > 0 && (
                <div className="table-scroll-x">
                  <table className="space-table">
                    <thead>
                      <tr>
                        <th>Risk group</th>
                        {SPAN_NODE_LABELS.map((lbl) => (
                          <th key={lbl} className="col-r">
                            {lbl}
                          </th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      <tr>
                        <td>{formatMarginGroupLabel(activeEvent.riskGroupId)}</td>
                        {cmSimModel.activeCurveNodes.map((pnl, idx) => (
                          <td key={idx} className="col-r num">
                            <span className={pnl < 0n ? "tone-nadir" : pnl > 0n ? "tone-zenith" : "tone-muted"}>
                              {formatUsd(pnl, true, 0)}
                            </span>
                          </td>
                        ))}
                      </tr>
                    </tbody>
                  </table>
                </div>
              )}

              <div className="event-kv-grid">
                <div className="event-kv-card">
                  <span className="event-kv-label">Margin together</span>
                  <span className="event-kv-val num">
                    {cmSimModel.togetherMicro !== null
                      ? formatUsd(cmSimModel.togetherMicro)
                      : EM_DASH}
                  </span>
                </div>
                <div className="event-kv-card">
                  <span className="event-kv-label">Margin separately</span>
                  <span className="event-kv-val num">
                    {cmSimModel.separateMicro !== null
                      ? formatUsd(cmSimModel.separateMicro)
                      : EM_DASH}
                  </span>
                </div>
                <div className="event-kv-card">
                  <span className="event-kv-label">Cross-margin savings</span>
                  <span className="event-kv-val num tone-zenith">
                    {cmSimModel.togetherMicro !== null
                      ? formatUsd(cmSimModel.savedMicro)
                      : EM_DASH}
                  </span>
                </div>
              </div>

              <div className="event-action-row">
                <button
                  type="button"
                  className="btn btn-noon"
                  onClick={() => {
                    setArmHedgeSeq((n) => n + 1);
                    if (typeof window !== "undefined") {
                      if (window.innerWidth <= 1040) {
                        setMobileSheetOpen(true);
                      } else {
                        ticketDesktopRef.current?.scrollIntoView({
                          behavior: "smooth",
                          block: "start",
                        });
                        window.setTimeout(() => {
                          const sw = ticketDesktopRef.current?.querySelector<HTMLButtonElement>(
                            'button[role="switch"][aria-label="Hedge with Perp"]'
                          );
                          sw?.focus({ preventScroll: true });
                        }, 350);
                      }
                    }
                  }}
                >
                  {effectiveXray ? "Hedge in Ticket (0x46)" : "Hedge in Ticket"}
                </button>

                {linkedPerp && linkedPerpHref && (
                  <Link href={linkedPerpHref} className="btn">
                    <span>{`Open ${linkedPerp.symbol}`}</span>
                    <ArrowUpRight size={15} strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                )}
              </div>
            </div>
          )}

          {/* Tab 5: Research & Sentiment Chat Room */}
          {activeTab === "discussion" && (
            <div className="event-tab-panel" role="tabpanel">
              <MarketCommunityHub
                marketKey={slug || `mkt-${activeEvent.marketId}`}
                symbol={activeEvent.symbol}
                title={activeEvent.title}
                gatewayUrl={gatewayUrl}
                walletPubkey={margin?.owner ?? null}
                holderLabel={eventPositions.length > 0 ? "Verified Holder" : undefined}
                mode="chat"
              />
            </div>
          )}

          {/* Tab 6: Live Asset News & Catalysts */}
          {activeTab === "news" && (
            <div className="event-tab-panel" role="tabpanel">
              <MarketCommunityHub
                marketKey={slug || `mkt-${activeEvent.marketId}`}
                symbol={activeEvent.symbol}
                title={activeEvent.title}
                gatewayUrl={gatewayUrl}
                walletPubkey={margin?.owner ?? null}
                mode="news"
              />
            </div>
          )}

          {/* Hyper-Simplex 2..64 Outcomes Panel (Desk / X-Ray only on Binary/Range pages so Simple mode stays focused) */}
          {activeHyperMarket && (!depthRail.hasProvider || isDesk || effectiveXray) && (
            <div className="event-hyper-panel" data-testid="hyper-simplex-panel">
              <div className="hyper-panel-head">
                <div>
                  <strong>
                    {effectiveXray
                      ? `Hyper-Simplex #${activeHyperMarket.eventId} (${activeHyperMarket.nOutcomes} Outcomes · 0x48 / 0x49 / 0x34)`
                      : `Multi-Outcome Pool #${activeHyperMarket.eventId} (${activeHyperMarket.nOutcomes} Outcomes)`}
                  </strong>
                  <div className="label-meta">
                    <Link
                      href={`/predict/${activeHyperMarket.slug ?? `hyper-${activeHyperMarket.eventId}`}`}
                      className="quick-bet-full-link"
                    >
                      {`Open full ${activeHyperMarket.nOutcomes}-outcome matrix ->`}
                    </Link>
                  </div>
                </div>
                {hyperMarkets.length > 1 && (
                  <select
                    aria-label="Select Hyper-Simplex Event"
                    className="input-box hyper-event-select"
                    value={activeHyperMarket.eventId}
                    onChange={(e) => {
                      setSelectedHyperEventId(Number(e.target.value));
                      setHyperOutcomeIdx(0);
                    }}
                  >
                    {hyperMarkets.map((h) => (
                      <option key={h.eventId} value={h.eventId}>
                        {`Event #${h.eventId} (${h.nOutcomes} outcomes)`}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <div className="hyper-controls-row">
                <label className="hyper-control-field">
                  <span className="label-meta">Outcome</span>
                  <select
                    aria-label="Hyper-Simplex Outcome"
                    className="input-box"
                    value={hyperOutcomeIdx}
                    onChange={(e) => setHyperOutcomeIdx(Number(e.target.value))}
                  >
                    {Array.from({ length: activeHyperMarket.nOutcomes }, (_, idx) => {
                      const bottomMask =
                        safeBigIntLocal(activeHyperMarket.eliminatedMask) |
                        safeBigIntLocal(localEliminatedByEvent[activeHyperMarket.eventId]);
                      const isElim = (bottomMask & (1n << BigInt(idx))) !== 0n;
                      return (
                        <option key={idx} value={idx}>
                          {`#${idx + 1} ${activeHyperMarket.outcomeLabels?.[idx] ?? ""} (${isElim ? "Eliminated" : `${((activeHyperMarket.cachedProbBps[idx] ?? 0) / 100).toFixed(2)}%`})`}
                        </option>
                      );
                    })}
                  </select>
                </label>
                <label className="hyper-control-field">
                  <span className="label-meta">Shares ($1/lot)</span>
                  <input
                    type="number"
                    min={1}
                    className="input-box hyper-num-input num"
                    value={hyperQtyUsd}
                    onChange={(e) => setHyperQtyUsd(Math.max(1, Number(e.target.value) || 1))}
                  />
                </label>
                <label className="hyper-control-field">
                  <span className="label-meta">Max Slippage (bps)</span>
                  <input
                    type="number"
                    min={10}
                    max={5000}
                    className="input-box hyper-num-input num"
                    value={hyperSlippageBps}
                    onChange={(e) =>
                      setHyperSlippageBps(Math.max(10, Math.min(5000, Number(e.target.value) || 500)))
                    }
                  />
                </label>
                {activeHyperBuyQuote && (
                  <span className="hyper-quote-readout num">
                    {`Est. Buy YES: $${(Number(activeHyperBuyQuote.totalCostMicro) / 1e6).toFixed(2)} (${(activeHyperBuyQuote.avgPriceBps / 100).toFixed(2)}%)`}
                  </span>
                )}
              </div>
              <div className="hyper-actions-row">
                {onExecuteHyperSimplexTrade && (() => {
                  const qtyMicro = BigInt(Math.max(1, Math.round(hyperQtyUsd * 1_000_000)));
                  const probBps = Math.max(
                    1,
                    Math.min(9_999, activeHyperMarket.cachedProbBps[hyperOutcomeIdx] ?? 5_000)
                  );
                  const feeBps = BigInt(Math.max(0, activeHyperMarket.takerFeeBps ?? 15));
                  const slipBps = BigInt(Math.max(10, Math.min(5_000, hyperSlippageBps)));
                  const estBuyYesCost =
                    activeHyperBuyQuote?.totalCostMicro ??
                    ((qtyMicro * BigInt(probBps)) / 10_000n) * (10_000n + feeBps) / 10_000n;
                  const buyYesLimit =
                    (estBuyYesCost * (10_000n + slipBps) + 9_999n) / 10_000n || 1n;
                  const estBuyNoCost =
                    ((qtyMicro * BigInt(10_000 - probBps)) / 10_000n) * (10_000n + feeBps) / 10_000n;
                  const maxPossibleBuyCost = (qtyMicro * (10_000n + feeBps) + 9_999n) / 10_000n;
                  const buyNoLimitRaw = (estBuyNoCost * (10_000n + slipBps) + 9_999n) / 10_000n;
                  const buyNoLimit =
                    buyNoLimitRaw > maxPossibleBuyCost
                      ? maxPossibleBuyCost
                      : buyNoLimitRaw > 0n
                        ? buyNoLimitRaw
                        : 1n;
                  const estSellYesNet =
                    ((qtyMicro * BigInt(probBps)) / 10_000n) * (10_000n - feeBps) / 10_000n;
                  const sellYesMinPayout =
                    (estSellYesNet * (10_000n - slipBps)) / 10_000n || 1n;
                  const estSellNoNet =
                    ((qtyMicro * BigInt(10_000 - probBps)) / 10_000n) * (10_000n - feeBps) / 10_000n;
                  const sellNoMinPayout =
                    (estSellNoNet * (10_000n - slipBps)) / 10_000n || 1n;
                  const bottomMask =
                    safeBigIntLocal(activeHyperMarket.eliminatedMask) |
                    safeBigIntLocal(localEliminatedByEvent[activeHyperMarket.eventId]);
                  const bottomSelectedEliminated =
                    (bottomMask & (1n << BigInt(hyperOutcomeIdx))) !== 0n;
                  return (
                    <>
                      <button
                        type="button"
                        data-testid="hyper-buy-yes-btn"
                        className="btn btn-sm btn-zenith"
                        disabled={!canTradeHyper || submitting || bottomSelectedEliminated}
                        onClick={() =>
                          void onExecuteHyperSimplexTrade({
                            eventId: activeHyperMarket.eventId,
                            outcomeIdx: hyperOutcomeIdx,
                            side: 1,
                            isNo: 0,
                            qtyMicro,
                            limitUsdcMicro: buyYesLimit,
                            maxSlippageBps: hyperSlippageBps,
                          })
                        }
                      >
                        {bottomSelectedEliminated
                          ? "Eliminated"
                          : effectiveXray
                            ? "Buy YES (0x48)"
                            : "Buy Yes"}
                      </button>
                      <button
                        type="button"
                        data-testid="hyper-buy-no-btn"
                        className="btn btn-sm btn-nadir"
                        disabled={!canTradeHyper || submitting || bottomSelectedEliminated}
                        onClick={() =>
                          void onExecuteHyperSimplexTrade({
                            eventId: activeHyperMarket.eventId,
                            outcomeIdx: hyperOutcomeIdx,
                            side: 1,
                            isNo: 1,
                            qtyMicro,
                            limitUsdcMicro: buyNoLimit,
                            maxSlippageBps: hyperSlippageBps,
                          })
                        }
                      >
                        {bottomSelectedEliminated
                          ? "Eliminated"
                          : effectiveXray
                            ? "Buy NO (0x48)"
                            : "Buy No"}
                      </button>
                      <button
                        type="button"
                        data-testid="hyper-sell-yes-btn"
                        className="btn btn-sm btn-ghost"
                        disabled={!canTradeHyper || submitting || bottomSelectedEliminated}
                        onClick={() =>
                          void onExecuteHyperSimplexTrade({
                            eventId: activeHyperMarket.eventId,
                            outcomeIdx: hyperOutcomeIdx,
                            side: 0,
                            isNo: 0,
                            qtyMicro,
                            limitUsdcMicro: sellYesMinPayout,
                            maxSlippageBps: hyperSlippageBps,
                          })
                        }
                      >
                        {bottomSelectedEliminated
                          ? "Eliminated"
                          : effectiveXray
                            ? "Sell YES (0x48)"
                            : "Sell Yes"}
                      </button>
                      <button
                        type="button"
                        data-testid="hyper-sell-no-btn"
                        className="btn btn-sm btn-ghost"
                        disabled={!canTradeHyper || submitting || bottomSelectedEliminated}
                        onClick={() =>
                          void onExecuteHyperSimplexTrade({
                            eventId: activeHyperMarket.eventId,
                            outcomeIdx: hyperOutcomeIdx,
                            side: 0,
                            isNo: 1,
                            qtyMicro,
                            limitUsdcMicro: sellNoMinPayout,
                            maxSlippageBps: hyperSlippageBps,
                          })
                        }
                      >
                        {bottomSelectedEliminated
                          ? "Eliminated"
                          : effectiveXray
                            ? "Sell NO (0x48)"
                            : "Sell No"}
                      </button>
                    </>
                  );
                })()}
                {onRedeemHyperSimplex && (
                  <button
                    type="button"
                    data-testid="hyper-redeem-btn"
                    className="btn btn-sm"
                    disabled={!canTradeHyper || submitting}
                    onClick={() => void onRedeemHyperSimplex(activeHyperMarket.eventId)}
                  >
                    {effectiveXray ? "Redeem / Auto-Merge (0x49)" : "Redeem / Auto-Merge"}
                  </button>
                )}
                {onManageHyperSimplexLp && (
                  <div className="hyper-lp-group">
                    <label className="hyper-control-field">
                      <span className="label-meta">LP Shares</span>
                      <input
                        type="number"
                        min={1}
                        className="input-box hyper-num-input num"
                        value={hyperLpSharesUsd}
                        onChange={(e) => setHyperLpSharesUsd(Math.max(1, Number(e.target.value) || 1))}
                      />
                    </label>
                    <button
                      type="button"
                      data-testid="hyper-lp-deposit-btn"
                      className="btn btn-sm btn-ghost"
                      disabled={!canTradeHyper || submitting}
                      onClick={() =>
                        void onManageHyperSimplexLp({
                          eventId: activeHyperMarket.eventId,
                          isDeposit: true,
                          shareAmount: BigInt(Math.max(1, Math.round(hyperLpSharesUsd * 1_000_000))),
                        })
                      }
                    >
                      {effectiveXray ? "LP Deposit (0x34)" : "LP Deposit"}
                    </button>
                    <button
                      type="button"
                      data-testid="hyper-lp-withdraw-btn"
                      className="btn btn-sm btn-ghost"
                      disabled={!canTradeHyper || submitting}
                      onClick={() =>
                        void onManageHyperSimplexLp({
                          eventId: activeHyperMarket.eventId,
                          isDeposit: false,
                          shareAmount: BigInt(Math.max(1, Math.round(hyperLpSharesUsd * 1_000_000))),
                        })
                      }
                    >
                      {effectiveXray ? "LP Withdraw (0x34)" : "LP Withdraw"}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </section>
      </div>

      {/* Mobile (<= 1040px) Sticky Bottom Bar + Radix Dialog 85dvh Bottom-Sheet */}
      <div className="event-mobile-bar" role="region" aria-label="Quick trade bar">
        <button
          type="button"
          className="btn btn-lg btn-zenith"
          onClick={() => {
            setTicketSide("BUY");
            setTicketIsNo(false);
            setMobileSheetOpen(true);
          }}
        >
          {`Buy Yes ${quote.yesAskCents}`}
        </button>
        <button
          type="button"
          className="btn btn-lg btn-nadir"
          onClick={() => {
            setTicketSide("BUY");
            setTicketIsNo(true);
            setMobileSheetOpen(true);
          }}
        >
          {`Buy No ${quote.noAskCents}`}
        </button>
      </div>

      <Dialog.Root open={mobileSheetOpen} onOpenChange={setMobileSheetOpen}>
        <Dialog.Portal>
          <Dialog.Overlay className="predict-sheet-overlay" />
          <Dialog.Content className="predict-sheet-content" aria-describedby={undefined}>
            <div className="predict-sheet-header">
              <Dialog.Title className="predict-sheet-title">
                {activeEvent.title || activeEvent.symbol}
              </Dialog.Title>
              <Dialog.Close asChild>
                <button type="button" className="btn btn-icon btn-ghost" aria-label="Close ticket">
                  <X size={18} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </Dialog.Close>
            </div>
            {ticketElement}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
    </main>
  );
};
