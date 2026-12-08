import React, { useEffect, useMemo, useRef, useState } from "react";
import "./createStudio.css";
import "../../styles/create.css";
import * as Dialog from "@radix-ui/react-dialog";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  Wallet,
  X,
} from "lucide-react";
import { Link, useLocation, useSearch } from "wouter";
import type {
  CommunityMarketMetadataV1,
  NextMarketIdResponse,
  RegisterMarketMetadataRequest,
  RegisterMarketMetadataResponse,
} from "@meridian/sdk/api-types";
import type {
  BatchProgressEvent,
  DeployPermissionlessMarketParams,
  DeployPermissionlessMarketResult,
} from "@meridian/sdk/client";
import { computeMetadataHashHex } from "@meridian/sdk/client";
import { PYTH_FEED_CATALOG, getPythFeedById } from "@meridian/sdk/codecs";
import { hashSha256 } from "@meridian/sdk/instructions";
import { VERDICT_PROMPT_TEMPLATE_HASH_HEX, verdictSha256Hex } from "@meridian/sdk/verdict";
import { PublicKey } from "@solana/web3.js";
import { getBundledDevnetDeployment, resolveNetworkConfig, solscanTxUrl } from "../../config/networks";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { useDepthRail } from "../../hooks/useDepthRail";
import {
  useMeridianExtras,
  type InitCompactBinaryUiPayload,
  type InitHyperSimplexUiPayload,
} from "../../hooks/useMeridianWorkspace";
import type { GenesisTargetKind, StructuredTemplateKind } from "../../engine/stage3Types";
import {
  GatewayApiClient,
  type MarketMediaUploadResponse,
  type WikimediaSearchItemDto,
  type WikimediaSearchResponse,
} from "../../engine/gatewayApi";
import { processMarketImage } from "../../utils/imageProcessor";
import { formatBpsPct, formatUsd, safeBigInt } from "../../utils/numFormat";
import { AssetPairBadge } from "../brand/AssetPairBadge";
import { EventEmblem, type EventEmblemMarketLike } from "../brand/EventEmblem";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { SpectralRangeBar, type SpectralRangeSegment } from "../visuals/SpectralRangeBar";
import {
  LaunchAssetDirectory,
  type DirectoryLaunchIntent,
  type LaunchDirectoryAsset,
} from "./LaunchAssetDirectory";
import {
  CREATE_MARKET_CARDS,
  FAIR_GENESIS_MAX_VRF_SLOTS,
  FAIR_GENESIS_MIN_VRF_SLOTS,
  GENESIS_TARGET_KIND_OPTIONS,
  MULTI_CHOICE_EVENT_TEMPLATES,
  STRUCTURED_CREATE_TEMPLATES,
  attachOptionalMarketMedia,
  buildCreateMarketPlan,
  buildHyperSimplexDraftPlan,
  collectEventSourceUrls,
  computeCreationCosts,
  computeFormulaPreview,
  createDefaultDraft,
  getEligibleFundingSourcePerps,
  getEligibleProbWeightedEvents,
  getPermissionlessPerpFeeds,
  lintCommunityEventDraft,
  resolveFeedSpotUsd,
  resolvePythFeedInfo,
  validateCategoricalCandidates,
  validateCreateMarketDraft,
  validateFairGenesisDraft,
  validateSimplexBoundaries,
  validateStructuredSeriesDraft,
  type CommunityEventMode,
  type CreateMarketDraft,
  type CreateMarketType,
  type CreateStudioTab,
  type CreateStudioWorld,
  type DynamicPythFeedInfo,
  type FormulaOpKey,
  type StructuredLegDraft,
} from "./createPresets";

export type CreateWorldFilter = "all" | "predict" | "perps";

export interface CreateMarketStudioProps {
  open: boolean;
  standalone?: boolean;
  initialTab?: CreateWorldFilter;
  initialType?: CreateMarketType | null;
  markets: readonly ExtendedMarketDto[];
  margin: ExtendedMarginResponse | null;
  walletPubkeyStr: string;
  subaccountId: number;
  programId: string;
  usdcMintStr?: string | null;
  gatewayUrl?: string;
  xrayMode?: boolean;
  onClose: () => void;
  onOpenDeposit: () => void;
  onGetNextMarketId: (count: number) => Promise<NextMarketIdResponse>;
  onGetWalletSolLamports: () => Promise<bigint>;
  onDeployPermissionlessMarket: (
    params: Omit<DeployPermissionlessMarketParams, "creator">,
    onProgress: (evt: BatchProgressEvent) => void
  ) => Promise<DeployPermissionlessMarketResult>;
  onRegisterMarketMetadata: (
    req: RegisterMarketMetadataRequest
  ) => Promise<RegisterMarketMetadataResponse>;
  onUploadMarketMedia?: (blob: Blob, mimeType?: string) => Promise<MarketMediaUploadResponse>;
  onSearchWikimediaMedia?: (query: string, limit?: number) => Promise<WikimediaSearchResponse>;
  onImportWikimediaMedia?: (url: string, attribution?: string) => Promise<MarketMediaUploadResponse>;
  onInitHyperSimplexMarket?: (payload: InitHyperSimplexUiPayload) => Promise<void>;
  onInitCompactBinaryMarket?: (payload: InitCompactBinaryUiPayload) => Promise<void>;
  onDeploymentComplete: (marketIds: readonly number[]) => Promise<void>;
}

const WORLD_FILTER_OPTIONS: readonly SegmentedOption<CreateWorldFilter>[] = [
  { value: "all", label: "All" },
  { value: "predict", label: "Predict" },
  { value: "perps", label: "Perps" },
];

function resolveInitialWorldFilter(
  initialTab: CreateWorldFilter,
  initialType?: CreateMarketType | null
): CreateWorldFilter {
  if (initialType) {
    const card = CREATE_MARKET_CARDS.find((c) => c.id === initialType);
    if (card && initialTab !== "all" && card.world !== initialTab) {
      return card.world;
    }
  }
  return initialTab;
}

function buildInitialDraft(
  initialTab: CreateWorldFilter,
  initialType: CreateMarketType | null | undefined,
  markets: readonly ExtendedMarketDto[]
): CreateMarketDraft {
  const cardWorld = initialType
    ? CREATE_MARKET_CARDS.find((c) => c.id === initialType)?.world
    : undefined;
  const worldForDraft: CreateStudioWorld =
    cardWorld ?? (initialTab === "perps" ? "perps" : "predict");
  const base = createDefaultDraft(worldForDraft, markets);
  return initialType ? { ...base, marketType: initialType } : base;
}

const DOT_CLASSES = [
  "cluster-dot-o1",
  "cluster-dot-o2",
  "cluster-dot-o3",
  "cluster-dot-o4",
  "cluster-dot-o5",
  "cluster-dot-o6",
  "cluster-dot-o7",
  "cluster-dot-o8",
] as const;

function toDatetimeLocalValue(tsS: number): string {
  const d = new Date(tsS * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDatetimeLocalTsS(raw: string, fallback: number): number {
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : fallback;
}

function formatSol(lamports: bigint): string {
  return `${(Number(lamports) / 1e9).toFixed(3)} SOL`;
}

const STUDIO_TAB_OPTIONS: ReadonlyArray<{
  readonly id: CreateStudioTab;
  readonly simpleLabel: string;
  readonly label: string;
  readonly deskBadge: string;
  readonly xrayBadge: string;
}> = [
  { id: "binary", simpleLabel: "Binary Range", label: "Binary Market", deskBadge: "Binary", xrayBadge: "0x01 / 0x07" },
  { id: "hyper_simplex", simpleLabel: "Multi-Outcome Market", label: "Hyper-Simplex (2–64)", deskBadge: "2–64 Outcomes", xrayBadge: "0x06" },
  { id: "perps", simpleLabel: "Perp & Equation", label: "Perp & Equation", deskBadge: "Eq 1..5", xrayBadge: "EQ_OP 1..5" },
  { id: "structured", simpleLabel: "Structured Note", label: "Structured Note", deskBadge: "14 Templates", xrayBadge: "0x81" },
  { id: "fair_genesis", simpleLabel: "Fair-Genesis", label: "Fair-Genesis", deskBadge: "Uniform Launch", xrayBadge: "0x88" },
];

function resolveInitialStudioTab(
  initialTab: CreateWorldFilter,
  initialType?: CreateMarketType | null
): CreateStudioTab {
  if (initialType === "range_simplex") return "hyper_simplex";
  if (
    initialType === "community_perp" ||
    initialType === "formula_perp" ||
    initialType === "funding_swap"
  ) {
    return "perps";
  }
  if (initialTab === "perps") return "perps";
  return "binary";
}

export const CreateMarketStudio: React.FC<CreateMarketStudioProps> = ({
  open,
  standalone,
  initialTab = "all",
  initialType = null,
  markets,
  margin,
  walletPubkeyStr,
  subaccountId,
  programId,
  usdcMintStr,
  gatewayUrl,
  xrayMode = false,
  onClose,
  onOpenDeposit,
  onGetNextMarketId,
  onGetWalletSolLamports,
  onDeployPermissionlessMarket,
  onRegisterMarketMetadata,
  onUploadMarketMedia,
  onSearchWikimediaMedia,
  onImportWikimediaMedia,
  onInitHyperSimplexMarket,
  onInitCompactBinaryMarket,
  onDeploymentComplete,
}) => {
  const [location, setLocation] = useLocation();
  const searchString = useSearch();
  const isStandalone = standalone ?? location.startsWith("/create");
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const effectiveXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : effectiveXray;
  const isSimple = depthRail.hasProvider ? depthRail.isSimple : !effectiveXray;
  const formPanelRef = useRef<HTMLDivElement | null>(null);
  const directoryRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const resolvedGatewayUrl = gatewayUrl ?? resolveNetworkConfig("devnet").gatewayUrl;
  const fallbackMediaApi = useMemo(
    () => new GatewayApiClient({ baseUrl: resolvedGatewayUrl }),
    [resolvedGatewayUrl]
  );

  const [selectedDirAsset, setSelectedDirAsset] = useState<LaunchDirectoryAsset | null>(null);
  const [dynamicFeeds, setDynamicFeeds] = useState<DynamicPythFeedInfo[]>([]);
  const [structAdvancedOpen, setStructAdvancedOpen] = useState<boolean>(false);
  const [genesisAdvancedOpen, setGenesisAdvancedOpen] = useState<boolean>(false);
  const [studioTab, setStudioTab] = useState<CreateStudioTab>(() => {
    if (isStandalone && searchString) {
      const params = new URLSearchParams(searchString);
      const qTab = (params.get("tab") ?? "").toLowerCase();
      if (qTab === "launch" || qTab === "fair_genesis") return "fair_genesis";
      if (qTab === "structured") return "structured";
      if (qTab === "hyper" || qTab === "hyper_simplex") return "hyper_simplex";
      if (qTab === "perps") return "perps";
      if (qTab === "predict" || qTab === "binary") return "binary";
    }
    return resolveInitialStudioTab(initialTab, initialType);
  });
  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [worldFilter, setWorldFilter] = useState<CreateWorldFilter>(() =>
    resolveInitialWorldFilter(initialTab, initialType)
  );
  const [safeguardsOpen, setSafeguardsOpen] = useState<boolean>(false);
  const [draft, setDraft] = useState<CreateMarketDraft>(() =>
    buildInitialDraft(initialTab, initialType, markets)
  );
  const [walletSolLamports, setWalletSolLamports] = useState<bigint | null>(null);
  const [loadingSol, setLoadingSol] = useState(false);

  // V7.4 Optional Market Image Upload & Wikimedia Commons Picker state
  const [uploadingImage, setUploadingImage] = useState(false);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const [wikiOpen, setWikiOpen] = useState(false);
  const [wikiQuery, setWikiQuery] = useState("");
  const [wikiSearching, setWikiSearching] = useState(false);
  const [wikiResults, setWikiResults] = useState<WikimediaSearchItemDto[]>([]);
  const [wikiSearchedOnce, setWikiSearchedOnce] = useState(false);
  const [wikiImportingUrl, setWikiImportingUrl] = useState<string | null>(null);

  // Step 3 live deployment state
  const [deploying, setDeploying] = useState(false);
  const [allocatedIds, setAllocatedIds] = useState<number[] | null>(null);
  const [progress, setProgress] = useState<BatchProgressEvent | null>(null);
  const [txLinks, setTxLinks] = useState<Array<{ label: string; signature: string }>>([]);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [completedRoute, setCompletedRoute] = useState<string | null>(null);
  const [metaWarning, setMetaWarning] = useState<string | null>(null);
  const [resumedBanner, setResumedBanner] = useState<boolean>(false);

  // `[P1-7 / NEW-P1-3]` 1-tx Hyper-Simplex (0x06, 2–64 outcomes) & CompactBinarySlab (0x07) interactive studio controls
  const [oneTxMode, setOneTxMode] = useState<"hyper" | "compact">("hyper");
  const [oneTxId, setOneTxId] = useState<number>(0x8001);
  const [oneTxOutcomes, setOneTxOutcomes] = useState<number>(8);
  const [hyperBracketMode, setHyperBracketMode] = useState<"outcomes" | "splits">("outcomes");
  const [hyperTabExplicit, setHyperTabExplicit] = useState<boolean>(false);
  const [hyperOutcomeLabels, setHyperOutcomeLabels] = useState<string[]>([
    "Outcome 1",
    "Outcome 2",
    "Outcome 3",
    "Outcome 4",
    "Outcome 5",
    "Outcome 6",
    "Outcome 7",
    "Outcome 8",
  ]);
  const [hyperLpFeeBps, setHyperLpFeeBps] = useState<number>(7000);
  const [hyperResolutionKind, setHyperResolutionKind] = useState<number>(2);
  const [hyperTitle, setHyperTitle] = useState<string>("Multi-Outcome Community Market");
  const [oneTxBMicroUsd, setOneTxBMicroUsd] = useState<number>(100);
  const [oneTxExpiryHours, setOneTxExpiryHours] = useState<number>(48);
  const [oneTxBusy, setOneTxBusy] = useState<boolean>(false);
  const [oneTxStatus, setOneTxStatus] = useState<string | null>(null);

  // Tab 4: Structured Note Series (0x81 CreateStructuredSeries — 14 templates, 0..=6 legs)
  const [structSeriesId, setStructSeriesId] = useState<number>(101);
  const [structTemplateKind, setStructTemplateKind] = useState<StructuredTemplateKind>(0);
  const [structSeriesType, setStructSeriesType] = useState<number>(0);
  const [structRiskGroupId, setStructRiskGroupId] = useState<number>(1);
  const [structObsCount, setStructObsCount] = useState<number>(4);
  const [structExpiryDays, setStructExpiryDays] = useState<number>(90);
  const [structStrikeUsd, setStructStrikeUsd] = useState<number>(165);
  const [structBarrierUsd, setStructBarrierUsd] = useState<number>(132);
  const [structCouponBps, setStructCouponBps] = useState<number>(1480);
  const [structSeedUsdc, setStructSeedUsdc] = useState<number>(5000);
  const [structLegs, setStructLegs] = useState<StructuredLegDraft[]>(() =>
    STRUCTURED_CREATE_TEMPLATES[0]!.defaultLegs.map((leg, i) => ({
      ...leg,
      id: `leg-${i}`,
    }))
  );
  const [structBusy, setStructBusy] = useState<boolean>(false);
  const [structReceipt, setStructReceipt] = useState<{ sig: string; mode: string } | null>(null);
  const [structError, setStructError] = useState<string | null>(null);

  // Tab 5: Fair-Genesis Launch (0x88 MFG-ABE — 4 targetKinds, VRF 150..270 slot window)
  const [genesisAuctionId, setGenesisAuctionId] = useState<number>(501);
  const [genesisTargetKind, setGenesisTargetKind] = useState<GenesisTargetKind>(0);
  const [genesisSupplyLots, setGenesisSupplyLots] = useState<number>(1_000_000);
  const [genesisAnchorFloorUsd, setGenesisAnchorFloorUsd] = useState<number>(1.25);
  const [genesisQuorumUsdc, setGenesisQuorumUsdc] = useState<number>(25_000);
  const [genesisMaxBidUsdc, setGenesisMaxBidUsdc] = useState<number>(2_500);
  const [genesisMinSlotDelay, setGenesisMinSlotDelay] = useState<number>(180);
  const [genesisVestSlots, setGenesisVestSlots] = useState<number>(21_600);
  const [genesisTeeBondUsdc, setGenesisTeeBondUsdc] = useState<number>(500);
  const [genesisLaunchMintStr, setGenesisLaunchMintStr] = useState<string>("");
  const [genesisTargetMintOrMarketStr, setGenesisTargetMintOrMarketStr] = useState<string>("");
  const [genesisBusy, setGenesisBusy] = useState<boolean>(false);
  const [genesisReceipt, setGenesisReceipt] = useState<{ sig: string; mode: string } | null>(null);
  const [genesisError, setGenesisError] = useState<string | null>(null);

  const syncHyperOutcomeCount = (nextCount: number) => {
    const clamped = Math.max(2, Math.min(64, Math.floor(nextCount) || 2));
    setOneTxOutcomes(clamped);
    setHyperOutcomeLabels((prev) => {
      if (prev.length === clamped) return prev;
      if (prev.length > clamped) return prev.slice(0, clamped);
      const next = [...prev];
      for (let i = prev.length; i < clamped; i += 1) {
        next.push(`Outcome ${i + 1}`);
      }
      return next;
    });
  };

  useEffect(() => {
    if (!open) return;
    let alive = true;
    void onGetNextMarketId(1)
      .then((res) => {
        if (alive && Number.isFinite(res?.startMarketId)) {
          setOneTxId(Math.max(0x8001, Math.floor(res.startMarketId)));
        }
      })
      .catch(() => {
        // Keep >= 0x8001 fallback when gateway next-id is unavailable
      });
    return () => {
      alive = false;
    };
  }, [open, onGetNextMarketId]);

  useEffect(() => {
    if (open) {
      let nextTab = resolveInitialStudioTab(initialTab, initialType);
      let nextType: CreateMarketType | null = initialType;
      if (isStandalone && searchString) {
        const params = new URLSearchParams(searchString);
        const qTab = (params.get("tab") ?? "").toLowerCase();
        const qType = (params.get("type") ?? "").toLowerCase();
        if (qTab === "launch" || qTab === "fair_genesis") nextTab = "fair_genesis";
        else if (qTab === "structured") nextTab = "structured";
        else if (qTab === "hyper" || qTab === "hyper_simplex") nextTab = "hyper_simplex";
        else if (qTab === "perps") nextTab = "perps";
        else if (qTab === "predict" || qTab === "binary") nextTab = "binary";
        if (
          qType === "binary_pyth" ||
          qType === "range_simplex" ||
          qType === "community_perp" ||
          qType === "formula_perp" ||
          qType === "funding_swap" ||
          qType === "community_event"
        ) {
          nextType = qType;
          if (qType === "range_simplex") nextTab = "hyper_simplex";
          else if (qType === "community_perp" || qType === "formula_perp" || qType === "funding_swap") {
            nextTab = "perps";
          } else {
            nextTab = "binary";
          }
        }
      }
      setStudioTab(nextTab);
      setStep(1);
      setWorldFilter(
        nextTab === "perps" ? "perps" : resolveInitialWorldFilter(initialTab, nextType)
      );
      setSafeguardsOpen(false);
      setDraft(
        nextTab === "perps" && !nextType
          ? buildInitialDraft("perps", "community_perp", markets)
          : buildInitialDraft(initialTab, nextType, markets)
      );
      setUploadingImage(false);
      setMediaError(null);
      setWikiOpen(false);
      setWikiQuery("");
      setWikiSearching(false);
      setWikiResults([]);
      setWikiSearchedOnce(false);
      setWikiImportingUrl(null);
      setAllocatedIds(null);
      setProgress(null);
      setTxLinks([]);
      setDeployError(null);
      setCompletedRoute(null);
      setMetaWarning(null);
      setResumedBanner(false);
      if (initialType && formPanelRef.current && typeof formPanelRef.current.scrollIntoView === "function") {
        formPanelRef.current.scrollIntoView({ block: "nearest" });
      }
    }
  }, [open, initialTab, initialType, isStandalone, searchString]);

  useEffect(() => {
    if (!open || step !== 2 || !walletPubkeyStr) return;
    let alive = true;
    setLoadingSol(true);
    void onGetWalletSolLamports()
      .then((lamports) => {
        if (alive) setWalletSolLamports(lamports);
      })
      .catch(() => {
        if (alive) setWalletSolLamports(null);
      })
      .finally(() => {
        if (alive) setLoadingSol(false);
      });
    return () => {
      alive = false;
    };
  }, [open, step, walletPubkeyStr, onGetWalletSolLamports]);

  const perpFeeds = useMemo(() => {
    const base = getPermissionlessPerpFeeds();
    const seen = new Set(base.map((f) => f.feedId));
    const extrasList = dynamicFeeds
      .filter((f) => f.feedId !== 6 && !seen.has(f.feedId))
      .map((f) => ({
        feedId: f.feedId,
        symbol: f.symbol,
        baseAsset: f.baseAsset,
        label: f.label,
        fallbackSpotUsd: f.fallbackSpotUsd ?? 100,
        defaultTickSizeMicroUsdc: 10_000,
        isCoreCollateralFeed: false,
      }));
    return [...extrasList, ...base];
  }, [dynamicFeeds]);
  const allSelectablePythFeeds = useMemo(() => {
    const seen = new Set(PYTH_FEED_CATALOG.map((f) => f.feedId));
    const extrasList = dynamicFeeds
      .filter((f) => !seen.has(f.feedId))
      .map((f) => ({
        feedId: f.feedId,
        symbol: f.symbol,
        baseAsset: f.baseAsset,
        label: f.label,
        fallbackSpotUsd: f.fallbackSpotUsd ?? 100,
        defaultTickSizeMicroUsdc: 10_000,
        isCoreCollateralFeed: false,
      }));
    return [...extrasList, ...PYTH_FEED_CATALOG];
  }, [dynamicFeeds]);
  const eligibleProbEvents = useMemo(() => getEligibleProbWeightedEvents(markets), [markets]);
  const eligibleFundingPerps = useMemo(() => getEligibleFundingSourcePerps(markets), [markets]);

  const orderedCards = useMemo(() => {
    const primaryWorld: CreateStudioWorld = initialTab === "perps" ? "perps" : "predict";
    const first = CREATE_MARKET_CARDS.filter((c) => c.world === primaryWorld);
    const second = CREATE_MARKET_CARDS.filter((c) => c.world !== primaryWorld);
    const all = [...first, ...second];
    if (isStandalone && studioTab === "binary") {
      return all.filter((c) => c.id === "binary_pyth" || c.id === "community_event");
    }
    if (isStandalone && studioTab === "perps") {
      return all.filter((c) => c.world === "perps");
    }
    if (worldFilter === "all") return all;
    return all.filter((c) => c.world === worldFilter);
  }, [initialTab, worldFilter, isStandalone, studioTab]);

  const costs = useMemo(() => computeCreationCosts(draft), [draft]);
  const validationError = useMemo(() => validateCreateMarketDraft(draft, markets), [draft, markets]);
  const simplexPreview = useMemo(
    () => validateSimplexBoundaries(draft.rangeBoundariesUsd),
    [draft.rangeBoundariesUsd]
  );
  const categoricalPreview = useMemo(
    () => validateCategoricalCandidates(draft.eventCandidates),
    [draft.eventCandidates]
  );
  const eventLintReport = useMemo(
    () => (draft.marketType === "community_event" ? lintCommunityEventDraft(draft) : null),
    [draft]
  );
  const eventRulesHashPreview = useMemo(
    () =>
      draft.marketType === "community_event" && draft.eventYesNoCriteria.trim().length > 0
        ? verdictSha256Hex(draft.eventYesNoCriteria.trim())
        : null,
    [draft.marketType, draft.eventYesNoCriteria]
  );

  const formulaPreview = useMemo(() => {
    const spotA = resolveFeedSpotUsd(draft.formulaFeedAId, markets, dynamicFeeds);
    const spotB = resolveFeedSpotUsd(draft.formulaFeedBId, markets, dynamicFeeds);
    const evt = markets.find((m) => m.marketId === draft.formulaLinkedEventId);
    const eventProb = evt
      ? Math.max(0.05, Math.min(0.95, Number((safeBigInt(evt.markPriceQ64, 0n) * 10_000n) >> 64n) / 10_000))
      : 0.5;
    return computeFormulaPreview({
      op: draft.formulaOp,
      feedAId: draft.formulaFeedAId,
      feedBId: draft.formulaFeedBId,
      spotA,
      spotB,
      eventProb,
      eventLabel: evt?.symbol,
      spreadBiasUsd: draft.formulaSpreadBiasUsd,
      scaleExp: draft.formulaScaleExp,
    });
  }, [
    draft.formulaOp,
    draft.formulaFeedAId,
    draft.formulaFeedBId,
    draft.formulaLinkedEventId,
    draft.formulaSpreadBiasUsd,
    draft.formulaScaleExp,
    markets,
  ]);

  // Live SHA-256 commitment preview for Community Event (DCR — Single Yes/No or Multi-Choice Simplex)
  const dcrHashPreview = useMemo(() => {
    if (draft.marketType !== "community_event") return null;
    const sources = collectEventSourceUrls(draft);
    const rulesText = draft.eventYesNoCriteria.trim();
    const isMulti = draft.eventMode === "multi_choice";
    const previewMeta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
      {
        version: "MeridianMarketMetaV1",
        marketId: allocatedIds?.[0] ?? 32768,
        marketPubkey: walletPubkeyStr || "pending",
        symbol: "PREVIEW",
        title: draft.eventTitle.trim() || "Untitled event",
        question: draft.eventTitle.trim() || "Untitled event",
        slug: "preview",
        category: draft.eventCategory.trim() || "Macro",
        clusterHeading: isMulti ? draft.eventTitle.trim() || "Untitled event" : undefined,
        outcomeLabel: isMulti ? draft.eventCandidates[0]?.label.trim() || "Outcome 1" : undefined,
        resolutionSummary: rulesText,
        resolutionSpec: {
          version: "ResolutionSpecV2",
          marketId: allocatedIds?.[0] ?? 32768,
          symbol: "PREVIEW",
          question: draft.eventTitle.trim() || "Untitled event",
          sourceUrl: sources[0] ?? draft.eventSourceUrl.trim(),
          sources,
          selector: draft.eventSelector.trim() || "Official publication",
          cutoffTsS: draft.eventCutoffTsS,
          cutoffUtcIso: new Date(draft.eventCutoffTsS * 1000).toISOString(),
          comparisonOp: isMulti ? "DCR_CATEGORICAL_SIMPLEX" : "DCR_BINARY",
          thresholdBpsOrValue: rulesText,
          yesCriteria: rulesText,
          tooEarlyRule: draft.eventTooEarlyRule.trim(),
          ambiguousRule: draft.eventAmbiguousRule.trim(),
          voidCondition: draft.eventVoidCondition.trim(),
          quorumRule:
            "Verdict Multi-Model TEE Panel (Intel TDX + NVIDIA NRAS) -> MERIDIAN 3/5 (5/5 upset) DCR Quorum",
          rulesHashHex: verdictSha256Hex(rulesText),
          promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
          resolverPanel: "verdict-tdx-nras-v1",
          clusterType: isMulti ? "categorical_simplex" : "binary",
          candidateIndex: isMulti ? 0 : undefined,
          candidateCount: isMulti ? draft.eventCandidates.length : undefined,
          candidateLabel: isMulti ? draft.eventCandidates[0]?.label.trim() : undefined,
          allCandidates: isMulti ? draft.eventCandidates.map((c) => c.label.trim()) : undefined,
        },
        creatorPubkey: walletPubkeyStr || "pending",
        createdAtTsS: Math.floor(Date.now() / 1000),
      },
      draft
    );
    return computeMetadataHashHex(previewMeta);
  }, [draft, allocatedIds, walletPubkeyStr]);

  // Live 40x40 emblem preview reflecting Tier 1 custom image, Tier 2 token(s), semantic mark, or Tier 4 identicon
  const previewEmblemMarket = useMemo<EventEmblemMarketLike>(() => {
    const media = {
      imageUrl: draft.imageUrl,
      imageSha256: draft.imageSha256,
      imageAttribution: draft.imageAttribution,
    };
    if (draft.marketType === "binary_pyth") {
      const feed = resolvePythFeedInfo(draft.binaryFeedId, dynamicFeeds);
      return {
        symbol: `${feed?.baseAsset ?? "ASSET"}-BINARY`,
        title: feed?.label ?? "Crypto Price Bet",
        instrumentKind: 1,
        pythLazerFeedId: draft.binaryFeedId,
        ...media,
      };
    }
    if (draft.marketType === "range_simplex") {
      const feed = resolvePythFeedInfo(draft.rangeFeedId, dynamicFeeds);
      return {
        symbol: `${feed?.baseAsset ?? "ASSET"}-RANGE`,
        title: feed?.label ?? "Multi-Range Bet",
        instrumentKind: 1,
        pythLazerFeedId: draft.rangeFeedId,
        simplex: {
          groupId: 0,
          nOutcomes: Math.max(2, draft.rangeBoundariesUsd.length + 1),
          outcomeIdx: 0,
          anchorMktId: 0,
          flags: 0,
          resolvedNoMask: 0,
          winnerIdx: 0,
          netCompleteSetsLots: "0",
        },
        ...media,
      };
    }
    if (draft.marketType === "community_perp") {
      const feed = resolvePythFeedInfo(draft.perpFeedId, dynamicFeeds);
      return {
        symbol: `${feed?.baseAsset ?? "ASSET"}-PERP`,
        title: feed?.label ?? "Community Perpetual",
        instrumentKind: 0,
        pythLazerFeedId: draft.perpFeedId,
        ...media,
      };
    }
    if (draft.marketType === "formula_perp") {
      return {
        symbol: formulaPreview.symbol,
        title: `Formula Perp: ${formulaPreview.expression}`,
        instrumentKind: 0,
        pythLazerFeedId: draft.formulaFeedAId,
        equation: {
          eqOp: formulaPreview.eqOp,
          feedBId: draft.formulaOp === "prob_weighted" ? 0 : draft.formulaFeedBId,
          linkedEventMktId: draft.formulaLinkedEventId,
          spreadBiasUsd: draft.formulaSpreadBiasUsd,
          scaleExp: draft.formulaScaleExp,
        },
        ...media,
      };
    }
    if (draft.marketType === "funding_swap") {
      const srcPerp = eligibleFundingPerps.find((m) => m.marketId === draft.fundingSourceMarketId);
      return {
        symbol: srcPerp?.symbol ?? "FUND-SWAP",
        title: srcPerp?.title ?? "Funding Rate Swap",
        instrumentKind: 0,
        pythLazerFeedId: srcPerp?.pythLazerFeedId,
        ...media,
      };
    }
    const cleanTitle = draft.eventTitle.trim();
    return {
      symbol: cleanTitle ? cleanTitle.slice(0, 14).toUpperCase() : "EVENT",
      title: cleanTitle || "Community Event",
      category: draft.eventCategory,
      instrumentKind: 1,
      ...media,
    };
  }, [draft, formulaPreview, eligibleFundingPerps]);

  const handleUploadFile = async (file: File) => {
    setMediaError(null);
    setUploadingImage(true);
    try {
      const processed = await processMarketImage(file);
      const res = onUploadMarketMedia
        ? await onUploadMarketMedia(processed.blob, processed.mimeType)
        : await fallbackMediaApi.uploadMarketMedia(processed.blob, processed.mimeType);
      if (!res.ok || !res.url || !res.sha256) {
        throw new Error(res.error || "Image upload rejected by gateway.");
      }
      setDraft((prev) => ({
        ...prev,
        imageUrl: res.url,
        imageSha256: res.sha256,
        imageAttribution: undefined,
      }));
      setWikiOpen(false);
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : "Could not upload image.");
    } finally {
      setUploadingImage(false);
    }
  };

  const handleWikimediaSearch = async (queryOverride?: string) => {
    const q = (queryOverride ?? wikiQuery).trim();
    if (q.length < 2) {
      setMediaError("Enter at least 2 characters to search Wikimedia Commons.");
      return;
    }
    setMediaError(null);
    setWikiSearching(true);
    try {
      const res = onSearchWikimediaMedia
        ? await onSearchWikimediaMedia(q, 8)
        : await fallbackMediaApi.searchWikimediaMedia(q, 8);
      if (!res.ok && res.error) {
        throw new Error(res.error);
      }
      setWikiResults(res.items);
      setWikiSearchedOnce(true);
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : "Wikimedia search unavailable.");
      setWikiResults([]);
    } finally {
      setWikiSearching(false);
    }
  };

  const handleImportWikimedia = async (item: WikimediaSearchItemDto) => {
    const targetUrl = item.thumbUrl || item.sourceUrl;
    if (!targetUrl) return;
    setMediaError(null);
    setWikiImportingUrl(targetUrl);
    try {
      const res = onImportWikimediaMedia
        ? await onImportWikimediaMedia(targetUrl, item.attribution)
        : await fallbackMediaApi.importWikimediaMedia(targetUrl, item.attribution);
      if (!res.ok || !res.url || !res.sha256) {
        throw new Error(res.error || "Could not import Wikimedia image.");
      }
      const cleanAttrib = (res.attribution || item.attribution || "").trim();
      setDraft((prev) => ({
        ...prev,
        imageUrl: res.url,
        imageSha256: res.sha256,
        imageAttribution: cleanAttrib.length > 0 ? cleanAttrib : undefined,
      }));
      setWikiOpen(false);
    } catch (err) {
      setMediaError(err instanceof Error ? err.message : "Could not import Wikimedia image.");
    } finally {
      setWikiImportingUrl(null);
    }
  };

  const clearCustomImage = () => {
    setMediaError(null);
    setDraft((prev) => ({
      ...prev,
      imageUrl: undefined,
      imageSha256: undefined,
      imageAttribution: undefined,
    }));
  };

  const marginUsdcMicro = safeBigInt(margin?.usdcBalanceMicro, 0n);
  const usdcShortfallMicro =
    costs.totalUsdcMicro > marginUsdcMicro ? costs.totalUsdcMicro - marginUsdcMicro : 0n;
  const solShort =
    walletSolLamports !== null && walletSolLamports < costs.totalSolLamports;

  const selectType = (marketType: CreateMarketType) => {
    setDraft((prev) => ({ ...prev, marketType }));
    setAllocatedIds(null);
    setDeployError(null);
  };

  const handleWorldFilterChange = (nextFilter: CreateWorldFilter) => {
    setWorldFilter(nextFilter);
    if (nextFilter !== "all") {
      const currentCard = CREATE_MARKET_CARDS.find((c) => c.id === draft.marketType);
      if (!currentCard || currentCard.world !== nextFilter) {
        const firstInWorld = CREATE_MARKET_CARDS.find((c) => c.world === nextFilter);
        if (firstInWorld) {
          selectType(firstInWorld.id);
        }
      }
    }
  };

  const runDeploy = async (reuseExistingIds: boolean, forceOfflineSim = false) => {
    if (!walletPubkeyStr && !extras.isOfflineFallback && !forceOfflineSim) {
      setDeployError("Connect a Solana Devnet wallet (Phantom, Solflare, or Backpack) to deploy a market on-chain.");
      return;
    }
    const shouldSimulateOffline = forceOfflineSim || extras.isOfflineFallback;
    if (shouldSimulateOffline) {
      setStep(3);
      setDeploying(true);
      setDeployError(null);
      setMetaWarning(null);
      setCompletedRoute(null);
      const simCreator = walletPubkeyStr || "11111111111111111111111111111111";
      const simIds =
        reuseExistingIds && allocatedIds
          ? allocatedIds
          : Array.from({ length: costs.legCount }, (_, i) => 0x8100 + i);
      setAllocatedIds(simIds);
      const programPk = new PublicKey(programId);
      const plan = buildCreateMarketPlan({
        draft,
        allocatedMarketIds: simIds,
        creatorPubkey: simCreator,
        subaccountId,
        programId: programPk,
        markets,
        dynamicFeeds,
      });
      const simSig = `SIM01${simIds[0] ?? 0}${verdictSha256Hex(plan.canonicalJsonPreview).slice(0, 16)}`;
      setProgress({
        phase: "complete",
        step: costs.setupSteps,
        total: costs.setupSteps,
        label: `Simulated ${plan.legs.length} market leg(s) in deterministic offline engine`,
        signature: simSig,
      });
      setTxLinks([{ label: "Offline Simulator (0x01 InitMarket)", signature: simSig }]);
      setCompletedRoute(plan.targetRoute);
      setDeploying(false);
      return;
    }

    setStep(3);
    setDeploying(true);
    setDeployError(null);
    setMetaWarning(null);
    setCompletedRoute(null);

    try {
      let targetIds = reuseExistingIds && allocatedIds ? allocatedIds : null;
      if (!targetIds) {
        setProgress({
          phase: "preflight",
          step: 0,
          total: costs.setupSteps,
          label: `Reserving ${costs.legCount} market ID${costs.legCount > 1 ? "s" : ""} on Devnet`,
        });
        const nextRes = await onGetNextMarketId(costs.legCount);
        if (!nextRes.ok || nextRes.marketIds.length < costs.legCount) {
          throw new Error("Could not reserve contiguous market IDs from gateway.");
        }
        targetIds = nextRes.marketIds.slice(0, costs.legCount);
        setAllocatedIds(targetIds);
      }

      const programPk = new PublicKey(programId);
      const plan = buildCreateMarketPlan({
        draft,
        allocatedMarketIds: targetIds,
        creatorPubkey: walletPubkeyStr,
        subaccountId,
        programId: programPk,
        markets,
        dynamicFeeds,
      });

      const resolvedMint = usdcMintStr ?? getBundledDevnetDeployment()?.usdcMint ?? null;
      const usdcMintPk = resolvedMint ? new PublicKey(resolvedMint) : undefined;

      const deployRes = await onDeployPermissionlessMarket(
        {
          usdcMint: usdcMintPk,
          legs: plan.legs,
        },
        (evt) => {
          setProgress(evt);
          if (evt.signature) {
            setTxLinks((prev) => {
              if (prev.some((x) => x.signature === evt.signature)) return prev;
              return [
                ...prev,
                {
                  label: evt.label ?? `Step ${evt.step}/${evt.total}`,
                  signature: evt.signature!,
                },
              ];
            });
          }
        }
      );

      if (deployRes.resumedFromPartial) {
        setResumedBanner(true);
      }
      if (!deployRes.ok) {
        setDeployError(
          deployRes.errorMessage ??
            "Setup paused mid-allocation. Click Resume Setup to finish with zero extra SOL rent."
        );
        return;
      }

      // Register canonical metadata for every leg once on-chain init finishes
      let metaFailures = 0;
      for (const metadata of plan.metadataRecords) {
        try {
          const metaRes = await onRegisterMarketMetadata({
            metadata,
            creatorSubaccountId: subaccountId,
          });
          if (!metaRes.ok) metaFailures += 1;
        } catch {
          metaFailures += 1;
        }
      }
      if (metaFailures > 0) {
        setMetaWarning(
          "Market deployed on-chain, but metadata indexing is still syncing. Refresh shortly if the title has not updated."
        );
      }

      await onDeploymentComplete(deployRes.marketIds);
      setCompletedRoute(plan.targetRoute);
    } catch (err) {
      setDeployError(
        err instanceof Error
          ? err.message
          : "Deployment failed — check wallet approval, USDC bond balance, and Devnet SOL."
      );
    } finally {
      setDeploying(false);
    }
  };

  const progressPct = useMemo(() => {
    if (completedRoute) return 100;
    if (!progress || progress.total <= 0) return 0;
    return Math.max(4, Math.min(99, Math.round((progress.step / progress.total) * 100)));
  }, [progress, completedRoute]);

  const activeCard =
    CREATE_MARKET_CARDS.find((c) => c.id === draft.marketType) ?? CREATE_MARKET_CARDS[0]!;

  const hyperSimplexPreview = useMemo(
    () =>
      buildHyperSimplexDraftPlan({
        eventId: oneTxId,
        title: hyperTitle || "Hyper-Simplex Market",
        outcomes: hyperOutcomeLabels,
        expiryTsS: Math.floor(Date.now() / 1000) + oneTxExpiryHours * 3600,
        initialBMicro: BigInt(Math.max(1, Math.round(oneTxBMicroUsd))) * 1_000_000n,
        resolutionKind: hyperResolutionKind,
      }),
    [oneTxId, hyperTitle, hyperOutcomeLabels, oneTxExpiryHours, oneTxBMicroUsd, hyperResolutionKind]
  );

  const selectedStructTemplate = useMemo(
    () =>
      STRUCTURED_CREATE_TEMPLATES.find((t) => t.kind === structTemplateKind) ??
      STRUCTURED_CREATE_TEMPLATES[0]!,
    [structTemplateKind]
  );

  const structValidationErr = useMemo(
    () =>
      validateStructuredSeriesDraft({
        seriesId: structSeriesId,
        seedUsdc: structSeedUsdc,
        strikeUsd: structStrikeUsd,
        legsCount: structLegs.length,
      }),
    [structSeriesId, structSeedUsdc, structStrikeUsd, structLegs.length]
  );

  const genesisValidationErr = useMemo(
    () =>
      validateFairGenesisDraft({
        auctionId: genesisAuctionId,
        totalSupplyLots: genesisSupplyLots,
        anchorFloorUsd: genesisAnchorFloorUsd,
        organicQuorumUsdc: genesisQuorumUsdc,
        maxBidUsdc: genesisMaxBidUsdc,
        minSlotDelay: genesisMinSlotDelay,
      }),
    [
      genesisAuctionId,
      genesisSupplyLots,
      genesisAnchorFloorUsd,
      genesisQuorumUsdc,
      genesisMaxBidUsdc,
      genesisMinSlotDelay,
    ]
  );

  const selectStudioTab = (nextTab: CreateStudioTab) => {
    setStudioTab(nextTab);
    setStep(1);
    setDeployError(null);
    if (nextTab === "binary") {
      setWorldFilter("predict");
      if (draft.marketType !== "binary_pyth" && draft.marketType !== "community_event") {
        selectType("binary_pyth");
      }
    } else if (nextTab === "hyper_simplex") {
      setWorldFilter("predict");
      setOneTxMode("hyper");
      setHyperBracketMode("outcomes");
      setHyperTabExplicit(true);
      selectType("range_simplex");
    } else if (nextTab === "perps") {
      setWorldFilter("perps");
      if (
        draft.marketType !== "community_perp" &&
        draft.marketType !== "formula_perp" &&
        draft.marketType !== "funding_swap"
      ) {
        selectType("formula_perp");
      }
    }
  };

  const launchOneTxMarket = async () => {
    setOneTxBusy(true);
    setOneTxStatus(null);
    try {
      const expiryTsS = BigInt(Math.floor(Date.now() / 1000) + oneTxExpiryHours * 3600);
      const specSeed = `meridian:1tx:${oneTxMode}:${oneTxId}:${expiryTsS.toString()}:${hyperTitle || draft.eventTitle || "community"}`;
      const resolutionSpecHash = hashSha256(new TextEncoder().encode(specSeed));

      if (oneTxMode === "hyper") {
        const n = Math.max(2, Math.min(64, Math.floor(oneTxOutcomes)));
        const bMicro = BigInt(Math.max(1, Math.round(oneTxBMicroUsd))) * 1_000_000n;
        const minSubMicro = BigInt(Math.ceil(oneTxBMicroUsd * Math.log(n) * 1_000_000)) + 1_000_000n;
        if (onInitHyperSimplexMarket) {
          await onInitHyperSimplexMarket({
            eventId: oneTxId,
            nOutcomes: n,
            resolutionKind: hyperResolutionKind,
            expiryTsS,
            initialBMicro: bMicro,
            initialSubsidyMicro: minSubMicro,
            creatorBondMicro: 0n,
            resolutionSpecHash,
          });
          setOneTxStatus(
            effectiveXray
              ? `Launched Hyper-Simplex #${oneTxId} (${n} outcomes, 0x06)`
              : `Launched Multi-Outcome Market #${oneTxId} (${n} outcomes)`
          );
        } else {
          const simSig = `SIM06${oneTxId}N${n}`;
          setOneTxStatus(
            effectiveXray
              ? `Offline Sim Receipt ${simSig} · Hyper-Simplex #${oneTxId} (${n} outcomes, LP fee ${hyperLpFeeBps} bps)`
              : `Simulated Multi-Outcome Market #${oneTxId} (${n} outcomes)`
          );
        }
        setOneTxId((prev) => prev + 1);
      } else {
        const safeMarketId = Math.min(65535, Math.max(0x8000, oneTxId));
        if (onInitCompactBinaryMarket) {
          await onInitCompactBinaryMarket({
            marketId: safeMarketId,
            resolutionKind: 2,
            expiryTsS,
            initMarkProbBps: 5_000,
            bondMicroUsdc: 0n,
            resolutionSpecHash,
          });
          setOneTxStatus(
            effectiveXray
              ? `Launched Compact Binary #${safeMarketId} (1-tx, 0x07)`
              : `Launched Binary Range #${safeMarketId}`
          );
        } else {
          const simSig = `SIM07${safeMarketId}`;
          setOneTxStatus(
            effectiveXray
              ? `Offline Sim Receipt ${simSig} · Compact Binary #${safeMarketId} (1-tx, 0x07)`
              : `Simulated Binary Range #${safeMarketId}`
          );
        }
        setOneTxId((prev) => Math.min(65535, Math.max(0x8000, prev) + 1));
      }
    } catch (err) {
      setOneTxStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setOneTxBusy(false);
    }
  };

  const launchStructuredSeries = async () => {
    if (structValidationErr) {
      setStructError(structValidationErr);
      return;
    }
    setStructBusy(true);
    setStructError(null);
    setStructReceipt(null);
    try {
      const { buildCreateStructuredSeriesIx } = await import("../../engine/stage3TxBuilders");
      const nowS = Math.floor(Date.now() / 1000);
      const expiryTsS = BigInt(nowS + structExpiryDays * 86_400);
      const cliffVestS = BigInt(nowS + Math.min(structExpiryDays, 7) * 86_400);
      const resolvedMint = usdcMintStr ?? getBundledDevnetDeployment()?.usdcMint ?? "11111111111111111111111111111111";
      const creatorPk = new PublicKey(walletPubkeyStr || "11111111111111111111111111111111");
      const usdcMintPk = new PublicKey(resolvedMint);
      const ix = buildCreateStructuredSeriesIx({
        creator: creatorPk,
        seriesId: structSeriesId,
        templateKind: structTemplateKind,
        seriesType: structSeriesType,
        riskGroupId: structRiskGroupId,
        obsCount: structObsCount,
        expiryTsS,
        cliffVestS,
        strikePriceMicro: BigInt(Math.round(structStrikeUsd * 1_000_000)),
        barrierKiMicro: BigInt(Math.round(structBarrierUsd * 1_000_000)),
        couponBps: structCouponBps,
        pythLazerFeedId: 2,
        seedUsdcMicro: BigInt(Math.round(structSeedUsdc * 1_000_000)),
        legs: structLegs.map((leg) => ({
          marketId: leg.marketId,
          legKind: leg.legKind,
          qtyPerShareE6: leg.qtyPerShareE6,
          strikeMicro: leg.strikeMicro,
          tauDaysE4: leg.tauDaysE4,
          baseSpreadBps: leg.baseSpreadBps,
        })),
        usdcMint: usdcMintPk,
        insuranceVault: creatorPk,
        clearingProgramId: new PublicKey(programId),
      });

      const maybeWin =
        typeof window !== "undefined"
          ? (window as unknown as {
              solana?: { signAndSendTransaction?: (tx: unknown) => Promise<{ signature?: string }> };
            })
          : null;
      if (walletPubkeyStr && !extras.isOfflineFallback && maybeWin?.solana?.signAndSendTransaction) {
        try {
          const { Connection, Transaction } = await import("@solana/web3.js");
          const rpcUrl = resolveNetworkConfig("devnet").rpcUrl;
          const connection = new Connection(rpcUrl, "confirmed");
          const latest = await connection.getLatestBlockhash("confirmed");
          const tx = new Transaction({
            feePayer: creatorPk,
            recentBlockhash: latest.blockhash,
          }).add(ix);
          const sent = await maybeWin.solana.signAndSendTransaction(tx);
          if (sent?.signature) {
            setStructReceipt({ sig: sent.signature, mode: "live" });
          } else {
            const simSig = `SIM81S${structSeriesId}T${structTemplateKind}L${structLegs.length}`;
            setStructReceipt({ sig: simSig, mode: "offline-sim" });
          }
        } catch {
          const simSig = `SIM81S${structSeriesId}T${structTemplateKind}L${structLegs.length}`;
          setStructReceipt({ sig: simSig, mode: "offline-sim" });
        }
      } else {
        const simSig = `SIM81S${structSeriesId}T${structTemplateKind}L${structLegs.length}`;
        setStructReceipt({ sig: simSig, mode: "offline-sim" });
      }
      setStructSeriesId((prev) => prev + 1);
    } catch (err) {
      setStructError(err instanceof Error ? err.message : String(err));
    } finally {
      setStructBusy(false);
    }
  };

  const launchFairGenesisAuction = async () => {
    if (genesisValidationErr) {
      setGenesisError(genesisValidationErr);
      return;
    }
    setGenesisBusy(true);
    setGenesisError(null);
    setGenesisReceipt(null);
    try {
      const { buildInitFairGenesisAuctionIx } = await import("../../engine/stage3TxBuilders");
      const resolvedMint = usdcMintStr ?? getBundledDevnetDeployment()?.usdcMint ?? "11111111111111111111111111111111";
      const creatorPk = new PublicKey(walletPubkeyStr || "11111111111111111111111111111111");
      const usdcMintPk = new PublicKey(resolvedMint);
      const launchMintPk = genesisLaunchMintStr.trim()
        ? new PublicKey(genesisLaunchMintStr.trim())
        : usdcMintPk;
      const targetPk = genesisTargetMintOrMarketStr.trim()
        ? new PublicKey(genesisTargetMintOrMarketStr.trim())
        : creatorPk;
      const ix = buildInitFairGenesisAuctionIx({
        creator: creatorPk,
        auctionId: genesisAuctionId,
        targetKind: genesisTargetKind,
        totalSupplyLots: BigInt(Math.round(genesisSupplyLots)),
        anchorFloorPriceMicro: BigInt(Math.round(genesisAnchorFloorUsd * 1_000_000)),
        organicQuorumMicro: BigInt(Math.round(genesisQuorumUsdc * 1_000_000)),
        maxBidUsdcMicro: BigInt(Math.round(genesisMaxBidUsdc * 1_000_000)),
        minSlotDelay: BigInt(Math.max(FAIR_GENESIS_MIN_VRF_SLOTS, Math.min(FAIR_GENESIS_MAX_VRF_SLOTS, genesisMinSlotDelay))),
        vestSlots: BigInt(Math.max(0, Math.round(genesisVestSlots))),
        teeBondMicro: BigInt(Math.max(0, Math.round(genesisTeeBondUsdc * 1_000_000))),
        targetMintOrMarket: targetPk,
        launchMint: launchMintPk,
        usdcMint: usdcMintPk,
        clearingProgramId: new PublicKey(programId),
      });

      const maybeWin =
        typeof window !== "undefined"
          ? (window as unknown as {
              solana?: { signAndSendTransaction?: (tx: unknown) => Promise<{ signature?: string }> };
            })
          : null;

      if (walletPubkeyStr && !extras.isOfflineFallback && maybeWin?.solana?.signAndSendTransaction) {
        try {
          const { Connection, Transaction } = await import("@solana/web3.js");
          const rpcUrl = resolveNetworkConfig("devnet").rpcUrl;
          const connection = new Connection(rpcUrl, "confirmed");
          const latest = await connection.getLatestBlockhash("confirmed");
          const tx = new Transaction({
            feePayer: creatorPk,
            recentBlockhash: latest.blockhash,
          }).add(ix);
          const sent = await maybeWin.solana.signAndSendTransaction(tx);
          if (sent?.signature) {
            setGenesisReceipt({ sig: sent.signature, mode: "live" });
            await onDeploymentComplete([]);
          } else {
            const simSig = `SIM88A${genesisAuctionId}K${genesisTargetKind}VRF${genesisMinSlotDelay}`;
            setGenesisReceipt({ sig: simSig, mode: "offline-sim" });
            await onDeploymentComplete([]);
          }
        } catch {
          const simSig = `SIM88A${genesisAuctionId}K${genesisTargetKind}VRF${genesisMinSlotDelay}`;
          setGenesisReceipt({ sig: simSig, mode: "offline-sim" });
        }
      } else {
        const simSig = `SIM88A${genesisAuctionId}K${genesisTargetKind}VRF${genesisMinSlotDelay}`;
        setGenesisReceipt({ sig: simSig, mode: "offline-sim" });
        try {
          await onDeploymentComplete([]);
        } catch {
          // Offline fixture renders do not require gateway refresh
        }
      }
      setGenesisAuctionId((prev) => prev + 1);
    } catch (err) {
      setGenesisError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenesisBusy(false);
    }
  };

  const handleSelectDirectoryAsset = (
    asset: LaunchDirectoryAsset,
    intent: DirectoryLaunchIntent
  ) => {
    setSelectedDirAsset(asset);
    setAllocatedIds(null);
    setDeployError(null);
    if (asset.pythCatalogFeedId && !getPythFeedById(asset.pythCatalogFeedId)) {
      const feedId = asset.pythCatalogFeedId;
      setDynamicFeeds((prev) => {
        if (prev.some((f) => f.feedId === feedId)) return prev;
        return [
          {
            feedId,
            symbol: `${asset.symbol}/USD`,
            baseAsset: asset.symbol,
            label: `${asset.symbol} · ${asset.name} (Feed ${feedId})`,
            assetType: asset.category,
            fallbackSpotUsd: asset.refPriceUsd,
          },
          ...prev,
        ];
      });
    }
    if (intent === "perp") {
      setStudioTab("perps");
      setWorldFilter("perps");
      setStep(1);
      setDraft((prev) => ({
        ...prev,
        marketType: "community_perp",
        perpFeedId: asset.pythCatalogFeedId ?? prev.perpFeedId,
        perpInitPriceUsd: Math.max(0.0001, Number(asset.refPriceUsd.toPrecision(4))),
      }));
    } else if (intent === "fair_genesis") {
      setStudioTab("fair_genesis");
      setGenesisTargetKind(asset.category === "solana" ? 1 : 0);
      setGenesisAnchorFloorUsd(Math.max(0.01, Number(asset.refPriceUsd.toPrecision(4))));
    } else {
      setStudioTab("binary");
      setWorldFilter("predict");
      setStep(1);
      if (asset.pythCatalogFeedId) {
        setDraft((prev) => ({
          ...prev,
          marketType: "binary_pyth",
          binaryFeedId: asset.pythCatalogFeedId!,
          binaryStrikeUsd: Math.max(0.0001, Number((asset.refPriceUsd * 1.05).toPrecision(4))),
          binaryDirection: "above",
        }));
      } else {
        setDraft((prev) => ({
          ...prev,
          marketType: "community_event",
          eventMode: "single",
          eventTitle: asset.suggestedQuestion,
          eventCategory: asset.category === "events" ? "Macro" : "Markets",
          eventSourceUrl: asset.sourceUrl,
          eventSecondarySourceUrl: "https://www.pyth.network/price-feeds",
          eventYesNoCriteria: `Resolves YES if ${asset.symbol} (${asset.name}) satisfies the stated condition according to ${asset.oracleSource} and official closing data by cutoff UTC; otherwise NO.`,
        }));
      }
    }
    if (formPanelRef.current && typeof formPanelRef.current.scrollIntoView === "function") {
      formPanelRef.current.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };

  if (!open && !isStandalone) return null;

  const activeStudioTabMeta =
    STUDIO_TAB_OPTIONS.find((t) => t.id === studioTab) ?? STUDIO_TAB_OPTIONS[0];
  const previewTitle =
    studioTab === "structured"
      ? selectedStructTemplate.name
      : studioTab === "fair_genesis"
        ? `${selectedDirAsset ? `${selectedDirAsset.symbol} ` : ""}Fair-Genesis Auction ${genesisAuctionId}`
        : studioTab === "hyper_simplex"
          ? hyperTitle || "Multi-Outcome Market"
          : selectedDirAsset && draft.marketType === "community_perp"
            ? `${selectedDirAsset.symbol}-PERP`
            : previewEmblemMarket.title || previewEmblemMarket.symbol;
  const previewOracleLabel =
    studioTab === "fair_genesis"
      ? "Blind Uniform Clearing"
      : studioTab === "structured"
        ? "OP-AMM · Pyth Lazer"
        : studioTab === "hyper_simplex" && hyperResolutionKind === 2
          ? isSimple
            ? "Community Outcome Panel"
            : "DCR Community Panel"
          : draft.marketType === "community_event"
            ? "Outcome Panel"
            : selectedDirAsset?.oracleSource ?? "Pyth Lazer Feed";
  const previewCostText =
    studioTab === "structured"
      ? `$${structSeedUsdc.toLocaleString("en-US")} USDC seed`
      : studioTab === "fair_genesis"
        ? `$${genesisQuorumUsdc.toLocaleString("en-US")} quorum · $${genesisTeeBondUsdc} bond`
        : studioTab === "hyper_simplex"
          ? `${oneTxOutcomes} outcomes · ~0.03 SOL rent`
          : `${formatUsd(costs.totalUsdcMicro)} USDC · ${formatSol(costs.totalSolLamports)}`;

  const studioInner = (
    <>
      {/* Header (Modal keeps compact dialog header; Standalone gets Earn/Structured unboxed header above) */}
      {!isStandalone && (
        <div className="create-studio-head">
          <div>
            <Dialog.Title className="create-studio-title">Create Market Studio</Dialog.Title>
            <Dialog.Description id="create-studio-desc" className="label-meta">
              Launch prediction markets, 2–64 outcome Hyper-Simplex slabs, formula perps, structured note series, or Fair-Genesis auctions.
            </Dialog.Description>
          </div>
          <div className="create-head-actions">
            {effectiveXray && (
              <span className="pillar-pill" data-pillar="perps">
                {`Depth: X-Ray · ${extras.isOfflineFallback || !walletPubkeyStr ? "Offline Sim" : "Devnet"}`}
              </span>
            )}
            <Dialog.Close asChild>
              <button
                type="button"
                className="btn btn-icon btn-ghost"
                aria-label="Close Create Market Studio"
                disabled={deploying}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </Dialog.Close>
          </div>
        </div>
      )}

      {/* 5 Creation Studio Tabs (Rendered inside Dialog for modal mode; rendered unboxed on canvas for standalone /create) */}
      {!isStandalone && (
        <div className="create-studio-tabs-bar" role="tablist" aria-label="Creation studio categories" data-testid="create-studio-tabs">
          {STUDIO_TAB_OPTIONS.map((t) => {
            const active = studioTab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`create-studio-tab-btn ${active ? "is-active" : ""}`}
                onClick={() => selectStudioTab(t.id)}
              >
                <span>{isSimple ? t.simpleLabel : t.label}</span>
                {effectiveXray ? (
                  <span className="label-meta num">{t.xrayBadge}</span>
                ) : isDesk ? (
                  <span className="label-meta num">{t.deskBadge}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      )}

      {isStandalone && selectedDirAsset && (
        <div className="create-dir-loaded-bar">
          <div className="create-dir-loaded-left">
            {selectedDirAsset.tokenIconKey ? (
              <AssetPairBadge
                primary={selectedDirAsset.tokenIconKey}
                secondary={selectedDirAsset.quoteIconKey}
                size={40}
              />
            ) : (
              <span className="create-dir-mini-tag">{selectedDirAsset.symbol}</span>
            )}
            <span>
              {`Pre-filled from Asset Directory: ${selectedDirAsset.name} (${selectedDirAsset.symbol}) · ${selectedDirAsset.oracleSource}`}
            </span>
          </div>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => setSelectedDirAsset(null)}
          >
            Clear
          </button>
        </div>
      )}

      {/* 3-Step Indicator (for Market & Perp wizard tabs) */}
      {(studioTab === "binary" || studioTab === "hyper_simplex" || studioTab === "perps") && (
        <div className="create-studio-steps" aria-label="Creation progress">
          <span className={`create-step-pill ${step === 1 ? "is-active" : "is-done"}`}>
            1. Pick &amp; Configure
          </span>
          <span className="create-step-sep" aria-hidden="true">{"\u203A"}</span>
          <span
            className={`create-step-pill ${
              step === 2 ? "is-active" : step > 2 ? "is-done" : ""
            }`}
          >
            2. Cost, Bond &amp; Rent
          </span>
          <span className="create-step-sep" aria-hidden="true">{"\u203A"}</span>
          <span className={`create-step-pill ${step === 3 ? "is-active" : ""}`}>
            3. Launch
          </span>
        </div>
      )}

      {/* Body */}
      <div className="create-studio-body">
        {studioTab === "structured" && (
          <div className="create-form-panel" data-testid="create-structured-panel">
            <div className="create-field-head">
              <span className="create-section-label">
                {isSimple ? "Choose a Structured Strategy" : "Structured Note Series Templates (14 Strategies)"}
              </span>
              <span className="label-meta num">
                {effectiveXray
                  ? "0x81 CreateStructuredSeries · 65 + legs*32 B"
                  : isSimple
                    ? `${STRUCTURED_CREATE_TEMPLATES.length} strategies`
                    : selectedStructTemplate.code}
              </span>
            </div>
            <div className="create-template-grid" role="radiogroup" aria-label="Structured note template">
              {STRUCTURED_CREATE_TEMPLATES.map((tpl) => {
                const active = tpl.kind === structTemplateKind;
                return (
                  <button
                    key={tpl.kind}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    className={`create-template-btn ${active ? "is-active" : ""}`}
                    onClick={() => {
                      setStructTemplateKind(tpl.kind);
                      setStructSeriesType(tpl.defaultSeriesType);
                      setStructStrikeUsd(tpl.defaultStrikeUsd);
                      setStructBarrierUsd(tpl.defaultBarrierUsd);
                      setStructCouponBps(tpl.defaultCouponBps);
                      setStructObsCount(tpl.defaultObsCount);
                      setStructExpiryDays(tpl.defaultDays);
                      setStructLegs(
                        tpl.defaultLegs.map((leg, i) => ({
                          ...leg,
                          id: `leg-${tpl.kind}-${i}`,
                        }))
                      );
                    }}
                  >
                    <div className="create-template-card-head">
                      <span className="create-section-label">{tpl.name}</span>
                      <span className="create-template-apy-tag num">
                        {tpl.defaultCouponBps > 0
                          ? `${(tpl.defaultCouponBps / 100).toFixed(1)}% APR`
                          : "Upside Cap"}
                      </span>
                    </div>
                    <span className="label-meta">{tpl.summary}</span>
                  </button>
                );
              })}
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>Initial Vault Seed</span>
                  <span className="label-meta">Min $100 USDC</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={100}
                    step={100}
                    aria-label="Structured vault seed USDC"
                    value={structSeedUsdc}
                    onChange={(e) => setStructSeedUsdc(Math.max(100, Number(e.target.value) || 100))}
                  />
                  <span className="input-suffix">USDC</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Target Coupon" : "Coupon APR (bps)"}</span>
                  <span className="label-meta num">{`${(structCouponBps / 100).toFixed(2)}% APR`}</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={0}
                    max={25000}
                    aria-label="Structured coupon bps"
                    value={structCouponBps}
                    onChange={(e) => setStructCouponBps(Math.max(0, Number(e.target.value) || 0))}
                  />
                  <span className="input-suffix">bps</span>
                </div>
              </div>
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>Strike Price</span>
                  <span className="label-meta">Reference USD</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={1}
                    step="any"
                    aria-label="Structured strike price"
                    value={structStrikeUsd}
                    onChange={(e) => setStructStrikeUsd(Number(e.target.value) || 1)}
                  />
                  <span className="input-suffix">USD</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Downside Barrier" : "Knock-In / Barrier (USD)"}</span>
                  <span className="label-meta">Protection floor</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={0}
                    step="any"
                    aria-label="Structured knock-in barrier price"
                    value={structBarrierUsd}
                    onChange={(e) => setStructBarrierUsd(Math.max(0, Number(e.target.value) || 0))}
                  />
                  <span className="input-suffix">USD</span>
                </div>
              </div>
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Maturity Length" : "Maturity (Days)"}</span>
                  <span className="label-meta">1–365 days</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={1}
                    max={365}
                    aria-label="Maturity days"
                    value={structExpiryDays}
                    onChange={(e) => setStructExpiryDays(Math.max(1, Math.min(365, Number(e.target.value) || 30)))}
                  />
                  <span className="input-suffix">days</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Coupon Checkpoints" : "Observations"}</span>
                  <span className="label-meta">Oracle fixings</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={1}
                    max={255}
                    aria-label="Observation count"
                    value={structObsCount}
                    onChange={(e) => setStructObsCount(Math.max(1, Math.min(255, Number(e.target.value) || 1)))}
                  />
                  <span className="input-suffix">checks</span>
                </div>
              </div>
            </div>

            <div className="create-safeguards-disclosure">
              <button
                type="button"
                className="create-safeguards-toggle"
                aria-expanded={structAdvancedOpen || isDesk}
                onClick={() => setStructAdvancedOpen((prev) => !prev)}
              >
                <span>{`Customize Strategy Legs & Series ID (${structLegs.length}/6 legs)`}</span>
                <span className="create-safeguards-toggle-meta num">
                  <span>{`Series ${structSeriesId}`}</span>
                  {structAdvancedOpen || isDesk ? (
                    <ChevronUp size={14} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={14} aria-hidden="true" />
                  )}
                </span>
              </button>

              <div className="v7-collapse" data-open={structAdvancedOpen || isDesk ? "true" : "false"}>
                <div className="v7-collapse-inner">
                  <div className="create-safeguards-body">
                    <div className="create-field">
                      <div className="create-field-head">
                        <span>Series ID</span>
                        <span className="label-meta">On-chain registry index</span>
                      </div>
                      <div className="input-box">
                        <input
                          type="number"
                          min={1}
                          aria-label="Structured series ID"
                          value={structSeriesId}
                          onChange={(e) => setStructSeriesId(Math.max(1, Number(e.target.value) || 1))}
                        />
                      </div>
                    </div>

                    <div className="create-field">
                      <div className="create-field-head">
                        <span>{`Composition Legs (${structLegs.length}/6)`}</span>
                        <button
                          type="button"
                          className="btn btn-sm btn-ghost"
                          disabled={structLegs.length >= 6}
                          onClick={() =>
                            setStructLegs((prev) => [
                              ...prev,
                              {
                                id: `leg-${Date.now()}`,
                                marketId: 1,
                                legKind: 2,
                                qtyPerShareE6: 500_000,
                                strikeMicro: Math.round(structStrikeUsd * 1_000_000),
                                tauDaysE4: structExpiryDays * 10_000,
                                baseSpreadBps: 20,
                              },
                            ])
                          }
                        >
                          <Plus size={12} aria-hidden="true" />
                          <span>Add Leg</span>
                        </button>
                      </div>
                      <div className="create-legs-list">
                        {structLegs.map((leg, idx) => (
                          <div key={leg.id} className="create-leg-row">
                            <div className="input-box">
                              <input
                                type="number"
                                min={0}
                                aria-label={`Leg ${idx + 1} market ID`}
                                value={leg.marketId}
                                onChange={(e) => {
                                  const v = Math.max(0, Number(e.target.value) || 0);
                                  setStructLegs((prev) => prev.map((l, i) => (i === idx ? { ...l, marketId: v } : l)));
                                }}
                              />
                            </div>
                            <div className="input-box">
                              <select
                                aria-label={`Leg ${idx + 1} kind`}
                                value={leg.legKind}
                                onChange={(e) => {
                                  const v = Number(e.target.value);
                                  setStructLegs((prev) => prev.map((l, i) => (i === idx ? { ...l, legKind: v } : l)));
                                }}
                              >
                                <option value={0}>Spot Hedge</option>
                                <option value={1}>Linear Perp</option>
                                <option value={2}>Call Option</option>
                                <option value={3}>Put Option</option>
                                <option value={4}>Fund Swap</option>
                                <option value={5}>Credit DCR</option>
                              </select>
                            </div>
                            <div className="input-box">
                              <input
                                type="number"
                                step="any"
                                aria-label={`Leg ${idx + 1} qty per share`}
                                value={leg.qtyPerShareE6 / 1_000_000}
                                onChange={(e) => {
                                  const v = Math.round((Number(e.target.value) || 0) * 1_000_000);
                                  setStructLegs((prev) => prev.map((l, i) => (i === idx ? { ...l, qtyPerShareE6: v } : l)));
                                }}
                              />
                              <span className="input-suffix">x</span>
                            </div>
                            <div className="input-box">
                              <input
                                type="number"
                                step="any"
                                aria-label={`Leg ${idx + 1} strike USD`}
                                value={leg.strikeMicro / 1_000_000}
                                onChange={(e) => {
                                  const v = Math.round((Number(e.target.value) || 0) * 1_000_000);
                                  setStructLegs((prev) => prev.map((l, i) => (i === idx ? { ...l, strikeMicro: v } : l)));
                                }}
                              />
                              <span className="input-suffix">$</span>
                            </div>
                            <div className="input-box">
                              <input
                                type="number"
                                min={1}
                                aria-label={`Leg ${idx + 1} spread bps`}
                                value={leg.baseSpreadBps}
                                onChange={(e) => {
                                  const v = Math.max(0, Number(e.target.value) || 0);
                                  setStructLegs((prev) => prev.map((l, i) => (i === idx ? { ...l, baseSpreadBps: v } : l)));
                                }}
                              />
                              <span className="input-suffix">bp</span>
                            </div>
                            <button
                              type="button"
                              className="btn btn-icon btn-ghost"
                              aria-label={`Remove leg ${idx + 1}`}
                              onClick={() => setStructLegs((prev) => prev.filter((_, i) => i !== idx))}
                            >
                              <Trash2 size={14} aria-hidden="true" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {effectiveXray && (
              <div className="create-xray-box mono">
                {`0x81 CreateStructuredSeries · size=${65 + structLegs.length * 32} B · templateKind=${structTemplateKind} · riskGroup=${structRiskGroupId}`}
              </div>
            )}
            {structError && (
              <div className="create-alert" role="alert">
                <span>{structError}</span>
              </div>
            )}
            {structReceipt && (
              <div className="create-preview-strip">
                <span className="create-complete-msg">
                  <CheckCircle2 size={18} className="tone-zenith" aria-hidden="true" />
                  <span>{`Structured Series #${structSeriesId - 1} ready (${structReceipt.mode}: ${structReceipt.sig})`}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  onClick={() => {
                    setLocation("/structured");
                    if (!isStandalone) onClose();
                  }}
                >
                  <span>Open Structured Desk</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}

        {studioTab === "fair_genesis" && (
          <div className="create-form-panel" data-testid="create-genesis-panel">
            <div className="create-field-head">
              <span className="create-section-label">
                {effectiveXray
                  ? "Fair-Genesis Launch Auction (MFG-ABE)"
                  : isSimple
                    ? "Fair Launch Batch Auction"
                    : "Fair-Genesis Launch Auction"}
              </span>
              <span className="label-meta num">
                {effectiveXray ? "0x88 InitFairGenesisAuction · 105 B · 176 B VRF" : "Uniform Clearing · Anti-Sniper"}
              </span>
            </div>

            <div className="create-field">
              <div className="create-field-head">
                <span>Launch Target Kind</span>
              </div>
              <div className="create-template-grid" role="radiogroup" aria-label="Fair Genesis target kind">
                {GENESIS_TARGET_KIND_OPTIONS.map((opt) => {
                  const active = opt.targetKind === genesisTargetKind;
                  return (
                    <button
                      key={opt.targetKind}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`create-template-btn ${active ? "is-active" : ""}`}
                      onClick={() => setGenesisTargetKind(opt.targetKind)}
                    >
                      <span className="create-section-label">{opt.label}</span>
                      <span className="label-meta">{opt.description}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Opening Floor Price" : "Anchor Floor Price"}</span>
                  <span className="label-meta">Minimum clearing price</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={0.01}
                    step="any"
                    aria-label="Anchor floor price USD"
                    value={genesisAnchorFloorUsd}
                    onChange={(e) => setGenesisAnchorFloorUsd(Math.max(0.01, Number(e.target.value) || 0.01))}
                  />
                  <span className="input-suffix">USD</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Total Token Supply" : "Total Supply Lots"}</span>
                  <span className="label-meta">Auction allocation</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={1}
                    aria-label="Total supply lots"
                    value={genesisSupplyLots}
                    onChange={(e) => setGenesisSupplyLots(Math.max(1, Number(e.target.value) || 1))}
                  />
                  <span className="input-suffix">lots</span>
                </div>
              </div>
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Funding Quorum" : "Organic Quorum"}</span>
                  <span className="label-meta">Min $1,000 USDC</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={1000}
                    step={500}
                    aria-label="Organic quorum USDC"
                    value={genesisQuorumUsdc}
                    onChange={(e) => setGenesisQuorumUsdc(Math.max(1000, Number(e.target.value) || 1000))}
                  />
                  <span className="input-suffix">USDC</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>Max Bid Per Wallet</span>
                  <span className="label-meta">Anti-whale cap</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={50}
                    step={50}
                    aria-label="Max bid per wallet USDC"
                    value={genesisMaxBidUsdc}
                    onChange={(e) => setGenesisMaxBidUsdc(Math.max(50, Number(e.target.value) || 50))}
                  />
                  <span className="input-suffix">USDC</span>
                </div>
              </div>
            </div>

            <div className="create-field">
              <div className="create-field-head">
                <span>
                  {effectiveXray
                    ? "VRF Commit-Reveal Window (150–270 slots)"
                    : isSimple
                      ? "Anti-Sniper Commit Window (60–108s)"
                      : "Anti-Sniper Commit Window (150–270 slots)"}
                </span>
                <span className="label-meta num">
                  {isSimple
                    ? `~${Math.round(genesisMinSlotDelay * 0.4)}s sealed close`
                    : `${genesisMinSlotDelay} slots (~${Math.round(genesisMinSlotDelay * 0.4)}s)`}
                </span>
              </div>
              <div className="create-vrf-row">
                <input
                  type="range"
                  className="create-vrf-slider"
                  aria-label="VRF slot delay slider"
                  min={FAIR_GENESIS_MIN_VRF_SLOTS}
                  max={FAIR_GENESIS_MAX_VRF_SLOTS}
                  value={genesisMinSlotDelay}
                  onChange={(e) => setGenesisMinSlotDelay(Number(e.target.value))}
                />
                {isSimple ? (
                  <span className="create-vrf-badge num">{`~${Math.round(genesisMinSlotDelay * 0.4)}s`}</span>
                ) : (
                  <div className="input-box create-onetx-input-id">
                    <input
                      type="number"
                      min={FAIR_GENESIS_MIN_VRF_SLOTS}
                      max={FAIR_GENESIS_MAX_VRF_SLOTS}
                      aria-label="VRF slot delay input"
                      value={genesisMinSlotDelay}
                      onChange={(e) =>
                        setGenesisMinSlotDelay(
                          Math.max(
                            FAIR_GENESIS_MIN_VRF_SLOTS,
                            Math.min(FAIR_GENESIS_MAX_VRF_SLOTS, Number(e.target.value) || FAIR_GENESIS_MIN_VRF_SLOTS)
                          )
                        )
                      }
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="create-field-row">
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Gradual Unlock Duration" : "Linear Vesting Slots"}</span>
                  <span className="label-meta num">
                    {`~${(Math.max(1, Math.round((genesisVestSlots * 0.4) / 60)) / 60).toFixed(1)}h`}
                  </span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={0}
                    aria-label={isSimple ? "Gradual unlock duration" : "Vesting slots"}
                    value={genesisVestSlots}
                    onChange={(e) => setGenesisVestSlots(Math.max(0, Number(e.target.value) || 0))}
                  />
                  <span className="input-suffix">slots</span>
                </div>
              </div>
              <div className="create-field">
                <div className="create-field-head">
                  <span>{isSimple ? "Creator Security Bond" : "TEE Liveness Bond"}</span>
                  <span className="label-meta">Refundable</span>
                </div>
                <div className="input-box">
                  <input
                    type="number"
                    min={0}
                    step={100}
                    aria-label={isSimple ? "Security bond USDC" : "TEE bond USDC"}
                    value={genesisTeeBondUsdc}
                    onChange={(e) => setGenesisTeeBondUsdc(Math.max(0, Number(e.target.value) || 0))}
                  />
                  <span className="input-suffix">USDC</span>
                </div>
              </div>
            </div>

            <div className="create-safeguards-disclosure">
              <button
                type="button"
                className="create-safeguards-toggle"
                aria-expanded={genesisAdvancedOpen || isDesk}
                onClick={() => setGenesisAdvancedOpen((prev) => !prev)}
              >
                <span>Advanced Auction Settings</span>
                <span className="create-safeguards-toggle-meta num">
                  <span>{`Auction ${genesisAuctionId}`}</span>
                  {genesisAdvancedOpen || isDesk ? (
                    <ChevronUp size={14} aria-hidden="true" />
                  ) : (
                    <ChevronDown size={14} aria-hidden="true" />
                  )}
                </span>
              </button>
              <div className="v7-collapse" data-open={genesisAdvancedOpen || isDesk ? "true" : "false"}>
                <div className="v7-collapse-inner">
                  <div className="create-safeguards-body">
                    <div className="create-field">
                      <div className="create-field-head">
                        <span>Auction ID</span>
                        <span className="label-meta">On-chain Fair-Genesis index</span>
                      </div>
                      <div className="input-box">
                        <input
                          type="number"
                          min={1}
                          aria-label="Fair Genesis auction ID"
                          value={genesisAuctionId}
                          onChange={(e) => setGenesisAuctionId(Math.max(1, Number(e.target.value) || 1))}
                        />
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            {effectiveXray && (
              <div className="create-xray-box mono">
                {`0x88 InitFairGenesisAuction · 105 B · targetKind=${genesisTargetKind} · minSlotDelay=${genesisMinSlotDelay} · VRF payload=176 B`}
              </div>
            )}
            {genesisError && (
              <div className="create-alert" role="alert">
                <span>{genesisError}</span>
              </div>
            )}
            {genesisReceipt && (
              <div className="create-preview-strip">
                <span className="create-complete-msg">
                  <CheckCircle2 size={18} className="tone-zenith" aria-hidden="true" />
                  <span>{`Fair-Genesis Auction #${genesisAuctionId - 1} active (${genesisReceipt.mode}: ${genesisReceipt.sig})`}</span>
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  onClick={() => {
                    setLocation("/launch");
                    if (!isStandalone) onClose();
                  }}
                >
                  <span>Open Fair-Genesis Desk</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}

        {(studioTab === "binary" || studioTab === "hyper_simplex" || studioTab === "perps") && step === 1 && (
          <>
            {!(studioTab === "hyper_simplex" && (isStandalone || (hyperBracketMode === "outcomes" && hyperTabExplicit))) && (
              <div className="create-filter-bar">
                <span className="create-section-label">
                  {studioTab === "perps" ? "Select perpetual format" : "Select instrument"}
                </span>
                {studioTab === "hyper_simplex" && !isStandalone && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setHyperBracketMode("outcomes")}
                  >
                    Back to 2–64 Outcomes
                  </button>
                )}
                {!isStandalone && (
                  <SegmentedControl
                    variant="pills"
                    size="sm"
                    ariaLabel="Filter market types"
                    options={WORLD_FILTER_OPTIONS}
                    value={worldFilter}
                    onChange={handleWorldFilterChange}
                  />
                )}
              </div>
            )}

            {studioTab === "hyper_simplex" && isStandalone && hyperBracketMode === "splits" && (
              <div className="create-hyper-toolbar">
                <span className="create-section-label">Price Range Brackets (2–6 contiguous ranges)</span>
                <div className="create-seg-row" role="group" aria-label="Multi-outcome mode">
                  <button
                    type="button"
                    className="create-seg-btn"
                    onClick={() => setHyperBracketMode("outcomes")}
                  >
                    2–64 Outcomes
                  </button>
                  <button
                    type="button"
                    className="create-seg-btn is-active"
                    onClick={() => {
                      setHyperBracketMode("splits");
                      selectType("range_simplex");
                    }}
                  >
                    Price Splits
                  </button>
                </div>
              </div>
            )}

            {studioTab === "hyper_simplex" && hyperBracketMode === "outcomes" && (
              <div className="create-form-panel" data-testid="create-hypersimplex-builder">
                <div className="create-hyper-toolbar">
                  <span className="create-section-label">
                    {effectiveXray
                      ? "Hyper-Simplex 2–64 Outcome Builder (1-Tx 0x06)"
                      : isSimple
                        ? "Multi-Outcome Market Builder (2–64 outcomes)"
                        : "Hyper-Simplex 2–64 Outcome Builder"}
                  </span>
                  <div className="create-seg-row" role="group" aria-label="Multi-outcome mode">
                    <button
                      type="button"
                      className="create-seg-btn is-active"
                      onClick={() => setHyperBracketMode("outcomes")}
                    >
                      2–64 Outcomes
                    </button>
                    <button
                      type="button"
                      className="create-seg-btn"
                      onClick={() => {
                        setHyperBracketMode("splits");
                        selectType("range_simplex");
                      }}
                    >
                      Price Splits
                    </button>
                  </div>
                </div>

                <div className="create-hyper-toolbar">
                  <span className="label-meta">Number of outcomes</span>
                  <div className="create-hyper-count-row" role="group" aria-label="Preset outcome counts">
                    {[4, 8, 16, 32, 64].map((presetN) => (
                      <button
                        key={presetN}
                        type="button"
                        className={`create-pill-chip num ${oneTxOutcomes === presetN ? "is-active" : ""}`}
                        onClick={() => syncHyperOutcomeCount(presetN)}
                      >
                        {`${presetN}`}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="create-field-row">
                  <div className="create-field">
                    <div className="create-field-head">
                      <span>Market Question</span>
                      <span className="label-meta">One winner pays $1.00</span>
                    </div>
                    <div className="input-box">
                      <input
                        type="text"
                        aria-label="Hyper-Simplex question"
                        value={hyperTitle}
                        onChange={(e) => setHyperTitle(e.target.value)}
                      />
                    </div>
                  </div>
                  <div className="create-field">
                    <div className="create-field-head">
                      <span>{isSimple ? "LP Fee Share & Resolution" : "LP Fee Share (bps) / Resolution"}</span>
                      <span className="label-meta num">{`${(hyperLpFeeBps / 100).toFixed(0)}% to LPs`}</span>
                    </div>
                    <div className="create-split-row">
                      <div className="input-box create-split-input">
                        <input
                          type="number"
                          min={0}
                          max={10000}
                          step={250}
                          aria-label="Hyper-Simplex LP fee share bps"
                          value={hyperLpFeeBps}
                          onChange={(e) => setHyperLpFeeBps(Math.max(0, Math.min(10000, Number(e.target.value) || 0)))}
                        />
                        <span className="input-suffix">bps</span>
                      </div>
                      <div className="input-box create-split-input">
                        <select
                          aria-label="Hyper-Simplex resolution kind"
                          value={hyperResolutionKind}
                          onChange={(e) => setHyperResolutionKind(Number(e.target.value))}
                        >
                          <option value={2}>{isSimple ? "Community Panel" : "DCR Community"}</option>
                          <option value={0}>{isSimple ? "Pyth Oracle" : "Pyth Feed"}</option>
                        </select>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="create-outcomes-grid" aria-label="Hyper-Simplex outcomes list">
                  {hyperOutcomeLabels.map((lbl, idx) => (
                    <div key={idx} className="create-outcome-item">
                      <div className="input-box create-split-input">
                        <span
                          className={`cluster-dot ${DOT_CLASSES[idx % DOT_CLASSES.length]}`}
                          aria-hidden="true"
                        />
                        <input
                          type="text"
                          aria-label={`Outcome ${idx + 1} label`}
                          value={lbl}
                          onChange={(e) => {
                            const nextVal = e.target.value;
                            setHyperOutcomeLabels((prev) =>
                              prev.map((item, i) => (i === idx ? nextVal : item))
                            );
                          }}
                        />
                      </div>
                      {hyperOutcomeLabels.length > 2 && (
                        <button
                          type="button"
                          className="btn btn-icon btn-ghost"
                          aria-label={`Remove outcome ${idx + 1}`}
                          onClick={() => {
                            const next = hyperOutcomeLabels.filter((_, i) => i !== idx);
                            setHyperOutcomeLabels(next);
                            setOneTxOutcomes(next.length);
                          }}
                        >
                          <Trash2 size={14} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>

                <div className="create-field-head">
                  <span className="label-meta num">
                    {hyperSimplexPreview.ok
                      ? effectiveXray
                        ? `Min LMSR subsidy: ${formatUsd(hyperSimplexPreview.minSubsidyMicro)} · ~0.0294 SOL (4,096 B slab)`
                        : `Initial liquidity subsidy: ${formatUsd(hyperSimplexPreview.minSubsidyMicro)} · ~0.0294 SOL`
                      : hyperSimplexPreview.error}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    disabled={hyperOutcomeLabels.length >= 64}
                    onClick={() => syncHyperOutcomeCount(hyperOutcomeLabels.length + 1)}
                  >
                    <Plus size={12} aria-hidden="true" />
                    <span>Add Outcome</span>
                  </button>
                </div>
                {oneTxStatus && <div className="create-onetx-status">{oneTxStatus}</div>}
              </div>
            )}

            {!(studioTab === "hyper_simplex" && (isStandalone || (hyperBracketMode === "outcomes" && hyperTabExplicit))) && (
              <>
                <div
                  className={`create-type-grid${isStandalone && orderedCards.length === 2 ? " is-two-col" : ""}`}
                  role="radiogroup"
                  aria-label="Market type"
                >
                  {orderedCards.map((card) => {
                    const selected = draft.marketType === card.id;
                    return (
                      <button
                        key={card.id}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        className={`create-type-card ${selected ? "is-selected" : ""}`}
                        onClick={() => selectType(card.id)}
                      >
                        <div className="create-type-card-head">
                          <span className="create-type-card-title">{card.title}</span>
                          <span className="create-bond-pill num">{card.badge}</span>
                        </div>
                        <span className="create-type-card-sub">{card.subtitle}</span>
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {!(studioTab === "hyper_simplex" && hyperBracketMode === "outcomes") && (
              <>
                {/* Type-Specific Configuration Form */}
                <div ref={formPanelRef} className="create-form-panel">
                  {draft.marketType === "binary_pyth" && (
                    <>
                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Asset (Pyth Feed)</span>
                            {isStandalone ? (
                              <button
                                type="button"
                                className="create-link-inline num"
                                onClick={() => directoryRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                              >
                                {`Spot ~${formatUsd(BigInt(Math.round(resolveFeedSpotUsd(draft.binaryFeedId, markets, dynamicFeeds) * 1_000_000)), false, 2)} · 4,108 feeds ↓`}
                              </button>
                            ) : (
                              <span className="label-meta num">
                                {`Spot ~${formatUsd(BigInt(Math.round(resolveFeedSpotUsd(draft.binaryFeedId, markets, dynamicFeeds) * 1_000_000)), false, 2)}`}
                              </span>
                            )}
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Crypto asset price feed"
                              value={draft.binaryFeedId}
                              onChange={(e) => {
                                const feedId = Number(e.target.value);
                                const spot = resolveFeedSpotUsd(feedId, markets, dynamicFeeds);
                                setDraft((prev) => ({
                                  ...prev,
                                  binaryFeedId: feedId,
                                  binaryStrikeUsd: Math.max(1, Math.round(spot * 1.1)),
                                }));
                              }}
                            >
                              {allSelectablePythFeeds.map((f) => (
                                <option key={f.feedId} value={f.feedId}>
                                  {f.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Target Strike Price</span>
                            <span className="label-meta">USD</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="number"
                              min={0.0001}
                              step="any"
                              aria-label="Target strike price in USD"
                              value={draft.binaryStrikeUsd}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  binaryStrikeUsd: Number(e.target.value),
                                }))
                              }
                            />
                            <span className="input-suffix">USD</span>
                          </div>
                        </div>
                      </div>

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Wins YES If Price Is</span>
                          </div>
                          <div className="create-seg-row" role="group" aria-label="Strike direction">
                            <button
                              type="button"
                              className={`create-seg-btn ${draft.binaryDirection === "above" ? "is-active" : ""}`}
                              onClick={() =>
                                setDraft((prev) => ({ ...prev, binaryDirection: "above" }))
                              }
                            >
                              Above or Equal (&ge;)
                            </button>
                            <button
                              type="button"
                              className={`create-seg-btn ${draft.binaryDirection === "below" ? "is-active" : ""}`}
                              onClick={() =>
                                setDraft((prev) => ({ ...prev, binaryDirection: "below" }))
                              }
                            >
                              Below (&lt;)
                            </button>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Expiry Date &amp; Time</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="datetime-local"
                              aria-label="Expiry date and time"
                              value={toDatetimeLocalValue(draft.binaryExpiryTsS)}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  binaryExpiryTsS: parseDatetimeLocalTsS(
                                    e.target.value,
                                    prev.binaryExpiryTsS
                                  ),
                                }))
                              }
                            />
                          </div>
                        </div>
                      </div>

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Optional Initial AMM Pool Seed</span>
                          <span className="label-meta">$0 (orderbook only) or $50+</span>
                        </div>
                        <div className="input-box">
                          <input
                            type="number"
                            min={0}
                            step={50}
                            aria-label="Initial AMM pool seed in USDC"
                            value={draft.binaryLpSeedUsd}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                binaryLpSeedUsd: Math.max(0, Number(e.target.value) || 0),
                              }))
                            }
                          />
                          <span className="input-suffix">USDC</span>
                        </div>
                      </div>

                      {(() => {
                        const feedMeta = resolvePythFeedInfo(draft.binaryFeedId, dynamicFeeds);
                        const spotUsd = resolveFeedSpotUsd(draft.binaryFeedId, markets, dynamicFeeds);
                        const strike = Number.isFinite(draft.binaryStrikeUsd) ? draft.binaryStrikeUsd : spotUsd;
                        const deltaPct = spotUsd > 0 ? ((strike - spotUsd) / spotUsd) * 100 : 0;
                        const impliedFill = Math.max(12, Math.min(88, Math.round(50 - deltaPct * 1.4)));
                        return (
                          <div className="create-live-preview" aria-label="Live binary bet preview">
                            <div className="create-live-preview-head">
                              <span className="create-section-label">Live binary preview</span>
                              <span className="cad-tag num">
                                {`${feedMeta?.symbol ?? "ASSET"} ${draft.binaryDirection === "above" ? "\u2265" : "<"} $${strike.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}
                              </span>
                            </div>
                            <progress
                              className={`create-binary-progress ${draft.binaryDirection === "below" ? "is-below" : ""}`}
                              max={100}
                              value={impliedFill}
                              aria-label="Implied strike probability fill"
                            />
                            <div className="create-binary-stats num">
                              <span>{`Spot $${spotUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}</span>
                              <span>{`Strike ${deltaPct >= 0 ? "+" : "\u2212"}${Math.abs(deltaPct).toFixed(1)}% vs spot`}</span>
                              <span>{draft.binaryLpSeedUsd > 0 ? `AMM Seed $${draft.binaryLpSeedUsd}` : "Orderbook only"}</span>
                            </div>
                          </div>
                        );
                      })()}
                    </>
                  )}

                  {draft.marketType === "range_simplex" && (studioTab !== "hyper_simplex" || hyperBracketMode === "splits") && (
                    <>
                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Asset (Pyth Feed)</span>
                            <span className="label-meta num">
                              {`${draft.rangeBoundariesUsd.length + 1} contiguous brackets`}
                            </span>
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Range asset price feed"
                              value={draft.rangeFeedId}
                              onChange={(e) => {
                                const feedId = Number(e.target.value);
                                const spot = resolveFeedSpotUsd(feedId, markets);
                                const lo = Math.max(1, Math.round(spot * 0.9));
                                const hi = Math.max(lo + 2, Math.round(spot * 1.1));
                                setDraft((prev) => ({
                                  ...prev,
                                  rangeFeedId: feedId,
                                  rangeBoundariesUsd: [lo, hi],
                                }));
                              }}
                            >
                              {allSelectablePythFeeds.map((f) => (
                                <option key={f.feedId} value={f.feedId}>
                                  {f.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Expiry Date &amp; Time</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="datetime-local"
                              aria-label="Range expiry date and time"
                              value={toDatetimeLocalValue(draft.rangeExpiryTsS)}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  rangeExpiryTsS: parseDatetimeLocalTsS(
                                    e.target.value,
                                    prev.rangeExpiryTsS
                                  ),
                                }))
                              }
                            />
                          </div>
                        </div>
                      </div>

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Price Split Points (2 to 6 Ranges)</span>
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={draft.rangeBoundariesUsd.length >= 5}
                            onClick={() =>
                              setDraft((prev) => {
                                const last =
                                  prev.rangeBoundariesUsd[prev.rangeBoundariesUsd.length - 1] ?? 100;
                                const stepUsd = Math.max(5, Math.round(last * 0.15));
                                return {
                                  ...prev,
                                  rangeBoundariesUsd: [...prev.rangeBoundariesUsd, last + stepUsd],
                                };
                              })
                            }
                          >
                            <Plus size={12} aria-hidden="true" />
                            <span>Add Split</span>
                          </button>
                        </div>

                        <div className="create-brackets-list">
                          {draft.rangeBoundariesUsd.map((val, idx) => (
                            <div
                              key={idx}
                              className="create-split-row"
                            >
                              <div className="input-box create-split-input">
                                <span className="label-meta">{`Split #${idx + 1}`}</span>
                                <input
                                  type="number"
                                  min={0.0001}
                                  step="any"
                                  aria-label={`Range split price ${idx + 1}`}
                                  value={val}
                                  onChange={(e) => {
                                    const next = [...draft.rangeBoundariesUsd];
                                    next[idx] = Number(e.target.value);
                                    setDraft((prev) => ({ ...prev, rangeBoundariesUsd: next }));
                                  }}
                                />
                                <span className="input-suffix">USD</span>
                              </div>
                              {draft.rangeBoundariesUsd.length > 1 && (
                                <button
                                  type="button"
                                  className="btn btn-icon btn-ghost"
                                  aria-label={`Remove split ${idx + 1}`}
                                  onClick={() =>
                                    setDraft((prev) => ({
                                      ...prev,
                                      rangeBoundariesUsd: prev.rangeBoundariesUsd.filter(
                                        (_, i) => i !== idx
                                      ),
                                    }))
                                  }
                                >
                                  <Trash2 size={14} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          ))}
                        </div>

                        {simplexPreview.ok && (() => {
                          const equalProb = 1 / Math.max(1, simplexPreview.brackets.length);
                          const previewSegments: SpectralRangeSegment[] = simplexPreview.brackets.map((b, i) => ({
                            id: String(b.idx),
                            label: b.label,
                            probability: equalProb,
                            liquidityUsd: draft.rangeLpSeedPerBucketUsd > 0 ? draft.rangeLpSeedPerBucketUsd : undefined,
                            colorIndex: i,
                          }));
                          return (
                            <div className="create-live-preview" aria-label="Live multi-range spectral preview">
                              <div className="create-live-preview-head">
                                <span className="create-section-label">Simplex range preview</span>
                                <span className="label-meta num">
                                  {`${simplexPreview.brackets.length} disjoint buckets \u00B7 Equal initial odds`}
                                </span>
                              </div>
                              <SpectralRangeBar
                                segments={previewSegments}
                                sumProbability={1}
                                xrayMode={effectiveXray}
                              />
                              <div className="create-bracket-pills" aria-label="Resulting price brackets">
                                {simplexPreview.brackets.map((b, i) => (
                                  <span key={b.idx} className="create-bracket-chip num">
                                    <span
                                      className={`cluster-dot ${DOT_CLASSES[i % DOT_CLASSES.length]}`}
                                      aria-hidden="true"
                                    />
                                    <span>{b.label}</span>
                                  </span>
                                ))}
                              </div>
                            </div>
                          );
                        })()}
                      </div>

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Optional Initial AMM Seed (Per Bracket)</span>
                          <span className="label-meta">$0 or $50+ per bucket</span>
                        </div>
                        <div className="input-box">
                          <input
                            type="number"
                            min={0}
                            step={50}
                            aria-label="Initial AMM pool seed per bucket"
                            value={draft.rangeLpSeedPerBucketUsd}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                rangeLpSeedPerBucketUsd: Math.max(0, Number(e.target.value) || 0),
                              }))
                            }
                          />
                          <span className="input-suffix">USDC / BUCKET</span>
                        </div>
                      </div>
                    </>
                  )}

                  {draft.marketType === "community_perp" && (
                    <>
                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Oracle Price Feed</span>
                            {isStandalone ? (
                              <button
                                type="button"
                                className="create-link-inline"
                                onClick={() => directoryRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })}
                              >
                                Search 4,108 Pyth feeds ↓
                              </button>
                            ) : (
                              <span className="label-meta">Core SOL feed reserved</span>
                            )}
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Perpetual oracle feed"
                              value={draft.perpFeedId}
                              onChange={(e) => {
                                const feedId = Number(e.target.value);
                                const spot = Math.max(1, Math.round(resolveFeedSpotUsd(feedId, markets, dynamicFeeds)));
                                setDraft((prev) => ({
                                  ...prev,
                                  perpFeedId: feedId,
                                  perpInitPriceUsd: spot,
                                }));
                              }}
                            >
                              {perpFeeds.map((f) => (
                                <option key={f.feedId} value={f.feedId}>
                                  {f.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Starting Reference Price</span>
                            <span className="label-meta">Auto-filled from spot</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="number"
                              min={1}
                              max={65535}
                              step={1}
                              aria-label="Starting reference price USD"
                              value={draft.perpInitPriceUsd}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  perpInitPriceUsd: Math.round(Number(e.target.value) || 0),
                                }))
                              }
                            />
                            <span className="input-suffix">USD</span>
                          </div>
                        </div>
                      </div>

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Taker Fee</span>
                            <span className="label-meta num">
                              {`${(draft.perpTakerFeeBps / 100).toFixed(2)}% (0.05%–1.00%)`}
                            </span>
                          </div>
                          <div className="input-box">
                            <input
                              type="number"
                              min={5}
                              max={100}
                              step={1}
                              aria-label="Taker fee in basis points"
                              value={draft.perpTakerFeeBps}
                              onChange={(e) => {
                                const nextTaker = Math.max(5, Math.min(100, Math.round(Number(e.target.value) || 5)));
                                setDraft((prev) => ({
                                  ...prev,
                                  perpTakerFeeBps: nextTaker,
                                  perpMakerRebateBps: Math.min(
                                    prev.perpMakerRebateBps,
                                    Math.floor(nextTaker / 2)
                                  ),
                                }));
                              }}
                            />
                            <span className="input-suffix">BPS</span>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Maker Rebate</span>
                            <span className="label-meta num">
                              {`Max ${Math.floor(draft.perpTakerFeeBps / 2)} bps`}
                            </span>
                          </div>
                          <div className="input-box">
                            <input
                              type="number"
                              min={0}
                              max={Math.floor(draft.perpTakerFeeBps / 2)}
                              step={1}
                              aria-label="Maker rebate in basis points"
                              value={draft.perpMakerRebateBps}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  perpMakerRebateBps: Math.max(0, Math.round(Number(e.target.value) || 0)),
                                }))
                              }
                            />
                            <span className="input-suffix">BPS</span>
                          </div>
                        </div>
                      </div>
                    </>
                  )}

                  {draft.marketType === "formula_perp" && (
                    <>
                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Formula Type</span>
                        </div>
                        <div className="create-seg-row" role="group" aria-label="Formula operator">
                          {(
                            [
                              { id: "ratio", label: "Ratio (A \u00F7 B)" },
                              { id: "spread", label: "Spread (A \u2212 B)" },
                              { id: "product", label: "Product (A \u00D7 B)" },
                              { id: "prob_weighted", label: "Asset \u00D7 Event Odds" },
                            ] as ReadonlyArray<{ id: FormulaOpKey; label: string }>
                          ).map((item) => (
                            <button
                              key={item.id}
                              type="button"
                              className={`create-seg-btn ${draft.formulaOp === item.id ? "is-active" : ""}`}
                              onClick={() =>
                                setDraft((prev) => ({
                                  ...prev,
                                  formulaOp: item.id,
                                  formulaScaleExp: item.id === "ratio" ? 3 : 0,
                                }))
                              }
                            >
                              {item.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Asset A</span>
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Formula Asset A"
                              value={draft.formulaFeedAId}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  formulaFeedAId: Number(e.target.value),
                                }))
                              }
                            >
                              {PYTH_FEED_CATALOG.map((f) => (
                                <option key={f.feedId} value={f.feedId}>
                                  {f.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>

                        {draft.formulaOp === "prob_weighted" ? (
                          <div className="create-field">
                            <div className="create-field-head">
                              <span>Linked Prediction Event</span>
                              <span className="label-meta">Requires active LP pool</span>
                            </div>
                            <div className="input-box">
                              <select
                                aria-label="Linked binary prediction market"
                                value={draft.formulaLinkedEventId}
                                onChange={(e) =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    formulaLinkedEventId: Number(e.target.value),
                                  }))
                                }
                              >
                                {eligibleProbEvents.length === 0 ? (
                                  <option value={0}>No eligible LP-seeded event found</option>
                                ) : (
                                  eligibleProbEvents.map((m) => (
                                    <option key={m.marketId} value={m.marketId}>
                                      {m.title || m.symbol}
                                    </option>
                                  ))
                                )}
                              </select>
                            </div>
                          </div>
                        ) : (
                          <div className="create-field">
                            <div className="create-field-head">
                              <span>Asset B</span>
                            </div>
                            <div className="input-box">
                              <select
                                aria-label="Formula Asset B"
                                value={draft.formulaFeedBId}
                                onChange={(e) =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    formulaFeedBId: Number(e.target.value),
                                  }))
                                }
                              >
                                {PYTH_FEED_CATALOG.map((f) => (
                                  <option key={f.feedId} value={f.feedId}>
                                    {f.label}
                                  </option>
                                ))}
                              </select>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Scale Multiplier</span>
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Formula scale multiplier"
                              value={draft.formulaScaleExp}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  formulaScaleExp: Number(e.target.value),
                                }))
                              }
                            >
                              <option value={-2}>0.01x</option>
                              <option value={-1}>0.1x</option>
                              <option value={0}>1x</option>
                              <option value={1}>10x</option>
                              <option value={2}>100x</option>
                              <option value={3}>1,000x</option>
                            </select>
                          </div>
                        </div>

                        {draft.formulaOp === "spread" && (
                          <div className="create-field">
                            <div className="create-field-head">
                              <span>Positive Spread Bias</span>
                              <span className="label-meta">Keeps index &gt; $0</span>
                            </div>
                            <div className="input-box">
                              <input
                                type="number"
                                min={0}
                                max={65535}
                                step={10}
                                aria-label="Spread offset bias in USD"
                                value={draft.formulaSpreadBiasUsd}
                                onChange={(e) =>
                                  setDraft((prev) => ({
                                    ...prev,
                                    formulaSpreadBiasUsd: Math.max(0, Math.round(Number(e.target.value) || 0)),
                                  }))
                                }
                              />
                              <span className="input-suffix">USD</span>
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="create-preview-strip">
                        <div>
                          <span className="label-meta">Live Formula Preview</span>
                          <div className="create-preview-title">{formulaPreview.expression}</div>
                        </div>
                        <span className="num create-preview-value">
                          {`$${formulaPreview.valueUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}
                        </span>
                      </div>
                    </>
                  )}

                  {draft.marketType === "funding_swap" && (
                    <>
                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Parent Perpetual Market</span>
                            <span className="label-meta">Core / Upgraded without swap</span>
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Eligible parent perpetual market"
                              value={draft.fundingSourceMarketId}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  fundingSourceMarketId: Number(e.target.value),
                                }))
                              }
                            >
                              {eligibleFundingPerps.length === 0 ? (
                                <option value={0}>All eligible perps already have a Funding Swap</option>
                              ) : (
                                eligibleFundingPerps.map((m) => (
                                  <option key={m.marketId} value={m.marketId}>
                                    {`${m.symbol} (${m.title})`}
                                  </option>
                                ))
                              )}
                            </select>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Par Index Value</span>
                            <span className="label-meta">Standard $100 par</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="number"
                              value={100}
                              readOnly
                              aria-label="Funding swap par USD"
                            />
                            <span className="input-suffix">USD PAR</span>
                          </div>
                        </div>
                      </div>
                      {(() => {
                        const srcPerp = eligibleFundingPerps.find(
                          (m) => m.marketId === draft.fundingSourceMarketId
                        );
                        const emaAprBps = srcPerp?.fundingRate?.emaAprBps ?? 0;
                        const impliedAprBps = srcPerp?.fundingRate?.impliedAprBps ?? 0;
                        return (
                          <div className="create-live-preview" aria-label="Live funding rate swap preview">
                            <div className="create-live-preview-head">
                              <span className="create-section-label">Funding rate swap preview</span>
                              <span className="cad-tag num">
                                {srcPerp ? `${srcPerp.symbol} \u00B7 PAR $100` : "PAR $100"}
                              </span>
                            </div>
                            <div className="create-funding-cad-grid">
                              <div className="create-funding-cad-cell">
                                <span className="label-meta">Fixed APR (Entry Par)</span>
                                <span className="create-funding-cad-val num">
                                  {impliedAprBps !== 0
                                    ? formatBpsPct(impliedAprBps, true, 1)
                                    : "+0.0% ($100.00)"}
                                </span>
                              </div>
                              <div className="create-funding-cad-cell">
                                <span className="label-meta">Avg APR (Oracle EMA)</span>
                                <span className="create-funding-cad-val num">
                                  {emaAprBps !== 0
                                    ? formatBpsPct(emaAprBps, true, 1)
                                    : "Live on init"}
                                </span>
                              </div>
                            </div>
                            <p className="label-meta create-note-flush">
                              Price of $100 corresponds to 0% APR; +10% funding APR trades at $110. Creator bond unlocks after 24h if closed voluntarily.
                            </p>
                          </div>
                        );
                      })()}
                    </>
                  )}

                  {draft.marketType === "community_event" && (
                    <>
                      {/* V7.6 Event Format Toggle: Single Yes/No vs Multi-Choice (2–8 Mutually Exclusive Candidates) */}
                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Event Format</span>
                          <span className="label-meta">
                            {draft.eventMode === "multi_choice"
                              ? `${draft.eventCandidates.length} mutually exclusive outcomes · \u03A3p = 100% · single $500 bond`
                              : "1 binary Yes/No market · $500 bond"}
                          </span>
                        </div>
                        <div className="create-seg-row" role="group" aria-label="Event format">
                          {(
                            [
                              { id: "single", label: "Single Yes / No" },
                              { id: "multi_choice", label: "Multi-Choice (2\u20138 Outcomes)" },
                            ] as ReadonlyArray<{ id: CommunityEventMode; label: string }>
                          ).map((opt) => (
                            <button
                              key={opt.id}
                              type="button"
                              className={`create-seg-btn ${draft.eventMode === opt.id ? "is-active" : ""}`}
                              aria-pressed={draft.eventMode === opt.id}
                              onClick={() => {
                                setAllocatedIds(null);
                                setDraft((prev) => ({
                                  ...prev,
                                  eventMode: opt.id,
                                  eventVoidCondition:
                                    opt.id === "multi_choice"
                                      ? "Emergency Void (0x47:7) after +7 days if cancelled or unresolved (1/N pro-rata refund across all outcomes)."
                                      : "Emergency Void (0x47:7) after +7 days if cancelled or unresolved (50/50 refund).",
                                }));
                              }}
                            >
                              {opt.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      {draft.eventMode === "multi_choice" && (
                        <div className="create-template-row" role="group" aria-label="Multi-choice starter templates">
                          <span className="label-meta">Quick template:</span>
                          {MULTI_CHOICE_EVENT_TEMPLATES.map((tpl) => (
                            <button
                              key={tpl.id}
                              type="button"
                              className="chip chip-btn"
                              onClick={() => {
                                setAllocatedIds(null);
                                setDraft((prev) => ({
                                  ...prev,
                                  eventCategory: tpl.category,
                                  eventTitle: tpl.title,
                                  eventSourceUrl: tpl.primarySource,
                                  eventSecondarySourceUrl: tpl.secondarySource,
                                  eventYesNoCriteria: tpl.criteria,
                                  eventCandidates: tpl.candidates.map((c) => ({ ...c })),
                                }));
                              }}
                            >
                              {tpl.label}
                            </button>
                          ))}
                        </div>
                      )}

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>Question / Event Title</span>
                          <span className="label-meta">
                            {draft.eventMode === "multi_choice"
                              ? "Exactly one outcome wins $1.00"
                              : "Clear Yes/No outcome"}
                          </span>
                        </div>
                        <div className="input-box">
                          <input
                            type="text"
                            maxLength={120}
                            aria-label="Event question"
                            placeholder={
                              draft.eventMode === "multi_choice"
                                ? "Who will win the 2026 UEFA Champions League Final?"
                                : "Will the US Federal Reserve cut rates by >= 25 bps at its next meeting?"
                            }
                            value={draft.eventTitle}
                            onChange={(e) =>
                              setDraft((prev) => ({ ...prev, eventTitle: e.target.value }))
                            }
                          />
                        </div>
                      </div>

                      {draft.eventMode === "multi_choice" && (
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Named Outcomes / Candidates (2 to 8)</span>
                            <div className="create-inline-actions">
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                onClick={() => {
                                  const n = draft.eventCandidates.length;
                                  const base = Math.floor(100 / n);
                                  const rem = 100 - base * n;
                                  setDraft((prev) => ({
                                    ...prev,
                                    eventCandidates: prev.eventCandidates.map((c, idx) => ({
                                      ...c,
                                      initProbPct: base + (idx < rem ? 1 : 0),
                                    })),
                                  }));
                                }}
                              >
                                Equalize %
                              </button>
                              {draft.eventCandidates.length < 8 && (
                                <button
                                  type="button"
                                  className="btn btn-xs"
                                  onClick={() => {
                                    setAllocatedIds(null);
                                    setDraft((prev) => {
                                      const nextCount = prev.eventCandidates.length + 1;
                                      const base = Math.floor(100 / nextCount);
                                      const rem = 100 - base * nextCount;
                                      const next = [
                                        ...prev.eventCandidates,
                                        { label: `Outcome ${nextCount}`, initProbPct: base },
                                      ].map((c, idx) => ({
                                        ...c,
                                        initProbPct: base + (idx < rem ? 1 : 0),
                                      }));
                                      return { ...prev, eventCandidates: next };
                                    });
                                  }}
                                >
                                  <Plus size={12} aria-hidden="true" />
                                  <span>Add Outcome</span>
                                </button>
                              )}
                            </div>
                          </div>

                          <div className="create-candidates-list">
                            {draft.eventCandidates.map((cand, idx) => (
                              <div key={`cand-${idx}`} className="create-candidate-row">
                                <span
                                  className={`cluster-dot ${DOT_CLASSES[idx % DOT_CLASSES.length]}`}
                                  aria-hidden="true"
                                />
                                <div className="input-box create-candidate-name">
                                  <input
                                    type="text"
                                    maxLength={64}
                                    aria-label={`Outcome ${idx + 1} name`}
                                    placeholder={`Candidate ${idx + 1} (e.g. Real Madrid)`}
                                    value={cand.label}
                                    onChange={(e) => {
                                      const val = e.target.value;
                                      setDraft((prev) => ({
                                        ...prev,
                                        eventCandidates: prev.eventCandidates.map((c, i) =>
                                          i === idx ? { ...c, label: val } : c
                                        ),
                                      }));
                                    }}
                                  />
                                </div>
                                <div className="input-box create-candidate-pct">
                                  <input
                                    type="number"
                                    min={2}
                                    max={96}
                                    step={1}
                                    aria-label={`Outcome ${idx + 1} starting probability percent`}
                                    value={cand.initProbPct}
                                    onChange={(e) => {
                                      const v = Math.max(0, Math.min(96, Number(e.target.value) || 0));
                                      setDraft((prev) => ({
                                        ...prev,
                                        eventCandidates: prev.eventCandidates.map((c, i) =>
                                          i === idx ? { ...c, initProbPct: v } : c
                                        ),
                                      }));
                                    }}
                                  />
                                  <span className="input-suffix">%</span>
                                </div>
                                {draft.eventCandidates.length > 2 && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-ghost"
                                    aria-label={`Remove outcome ${idx + 1}`}
                                    onClick={() => {
                                      setAllocatedIds(null);
                                      setDraft((prev) => {
                                        const kept = prev.eventCandidates.filter((_, i) => i !== idx);
                                        const base = Math.floor(100 / kept.length);
                                        const rem = 100 - base * kept.length;
                                        return {
                                          ...prev,
                                          eventCandidates: kept.map((c, i) => ({
                                            ...c,
                                            initProbPct: base + (i < rem ? 1 : 0),
                                          })),
                                        };
                                      });
                                    }}
                                  >
                                    <Trash2 size={13} aria-hidden="true" />
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>

                          {categoricalPreview.ok && (() => {
                            const previewSegments: SpectralRangeSegment[] =
                              categoricalPreview.normalized.map((c, i) => ({
                                id: String(c.idx),
                                label: c.label,
                                probability: c.initProbBps / 10_000,
                                colorIndex: i,
                              }));
                            return (
                              <div className="create-live-preview" aria-label="Live multi-choice probability partition">
                                <div className="create-live-preview-head">
                                  <span className="create-section-label">Multi-choice simplex preview</span>
                                  <span className="cad-tag num">
                                    {`${categoricalPreview.normalized.length} OUTCOMES \u00B7 \u03A3 100%`}
                                  </span>
                                </div>
                                <SpectralRangeBar
                                  segments={previewSegments}
                                  sumProbability={1}
                                  xrayMode={effectiveXray}
                                />
                              </div>
                            );
                          })()}
                        </div>
                      )}

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Category</span>
                          </div>
                          <div className="input-box">
                            <select
                              aria-label="Event category"
                              value={draft.eventCategory}
                              onChange={(e) =>
                                setDraft((prev) => ({ ...prev, eventCategory: e.target.value }))
                              }
                            >
                              <option value="Sports">Sports</option>
                              <option value="Macro">Macro</option>
                              <option value="Crypto">Crypto</option>
                              <option value="Markets">Markets</option>
                              <option value="Politics">Politics</option>
                            </select>
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Resolution Cutoff (UTC)</span>
                            <span className="label-meta mono">
                              {new Date(draft.eventCutoffTsS * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC"}
                            </span>
                          </div>
                          <div className="input-box">
                            <input
                              type="datetime-local"
                              aria-label="Resolution cutoff date and time"
                              value={toDatetimeLocalValue(draft.eventCutoffTsS)}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  eventCutoffTsS: parseDatetimeLocalTsS(
                                    e.target.value,
                                    prev.eventCutoffTsS
                                  ),
                                }))
                              }
                            />
                          </div>
                        </div>
                      </div>

                      <div className="create-field-row">
                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Primary Source URL (Authoritative)</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="url"
                              aria-label="Resolution source URL"
                              placeholder="https://www.uefa.com/uefachampionsleague/"
                              value={draft.eventSourceUrl}
                              onChange={(e) =>
                                setDraft((prev) => ({ ...prev, eventSourceUrl: e.target.value }))
                              }
                            />
                          </div>
                        </div>

                        <div className="create-field">
                          <div className="create-field-head">
                            <span>Secondary Source URL</span>
                            <span className="label-meta">2-source check</span>
                          </div>
                          <div className="input-box">
                            <input
                              type="url"
                              aria-label="Secondary independent resolution source URL"
                              placeholder="https://www.espn.com/soccer/..."
                              value={draft.eventSecondarySourceUrl}
                              onChange={(e) =>
                                setDraft((prev) => ({
                                  ...prev,
                                  eventSecondarySourceUrl: e.target.value,
                                }))
                              }
                            />
                          </div>
                        </div>
                      </div>

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>
                            {draft.eventMode === "multi_choice"
                              ? "Winner & Mutual-Exclusivity Rules"
                              : "Yes / No Criteria"}
                          </span>
                          <span className="label-meta">
                            {draft.eventMode === "multi_choice"
                              ? "Exact criteria for the 1 winning outcome"
                              : "Objective, source-verifiable criteria"}
                          </span>
                        </div>
                        <textarea
                          className="create-textarea"
                          aria-label="Yes and No resolution criteria"
                          value={draft.eventYesNoCriteria}
                          onChange={(e) =>
                            setDraft((prev) => ({ ...prev, eventYesNoCriteria: e.target.value }))
                          }
                        />
                      </div>

                      {/* V7.6 Live Verdict Rule Linter Strip (Zero-LLM Deterministic Ambiguity Check) */}
                      {eventLintReport && (
                        <div
                          className={`create-verdict-lint ${
                            eventLintReport.highCount > 0
                              ? "is-error"
                              : eventLintReport.medCount > 0
                                ? "is-warn"
                                : "is-pass"
                          }`}
                          role="status"
                          aria-label="Verdict resolution rule quality check"
                        >
                          <div className="create-verdict-lint-head">
                            <span className="create-verdict-lint-title">
                              <ShieldCheck size={14} aria-hidden="true" />
                              <span>
                                {eventLintReport.highCount > 0
                                  ? `Verdict Spec Check: ${eventLintReport.highCount} blocker${eventLintReport.highCount > 1 ? "s" : ""}`
                                  : eventLintReport.medCount > 0
                                    ? `Verdict Spec Check: ${eventLintReport.medCount} suggestion${eventLintReport.medCount > 1 ? "s" : ""}`
                                    : "Verdict Spec Check: Airtight (0 flags)"}
                              </span>
                            </span>
                            <span className="cad-tag num">{`${eventLintReport.score}/100`}</span>
                          </div>
                          {eventLintReport.flags.length > 0 && (
                            <ul className="create-verdict-lint-list">
                              {eventLintReport.flags.slice(0, 4).map((f) => (
                                <li key={f.id}>
                                  <strong>{f.severity === "high" ? "Blocker:" : "Note:"}</strong>{" "}
                                  {f.description}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}

                      <div className="create-field">
                        <div className="create-field-head">
                          <span>
                            {draft.eventMode === "multi_choice"
                              ? "Optional Initial AMM Pool Seed (Per Outcome)"
                              : "Optional Initial AMM Pool Seed"}
                          </span>
                          <span className="label-meta">
                            {draft.eventMode === "multi_choice" ? "$0 or $50+ per outcome" : "$0 or $50+"}
                          </span>
                        </div>
                        <div className="input-box">
                          <input
                            type="number"
                            min={0}
                            step={50}
                            aria-label="Community event initial AMM seed"
                            value={draft.eventLpSeedUsd}
                            onChange={(e) =>
                              setDraft((prev) => ({
                                ...prev,
                                eventLpSeedUsd: Math.max(0, Number(e.target.value) || 0),
                              }))
                            }
                          />
                          <span className="input-suffix">
                            {draft.eventMode === "multi_choice" ? "USDC / OUTCOME" : "USDC"}
                          </span>
                        </div>
                      </div>

                      <div className="create-safeguards-disclosure">
                        <button
                          type="button"
                          className="create-safeguards-toggle"
                          aria-expanded={safeguardsOpen}
                          onClick={() => setSafeguardsOpen((prev) => !prev)}
                        >
                          <span>Verdict TEE Safeguards &amp; Hashes</span>
                          <span className="create-safeguards-toggle-meta mono">
                            <span>
                              {dcrHashPreview ? `SHA-256 ${dcrHashPreview.slice(0, 8)}\u2026` : "Valid"}
                            </span>
                            {safeguardsOpen ? (
                              <ChevronUp size={14} aria-hidden="true" />
                            ) : (
                              <ChevronDown size={14} aria-hidden="true" />
                            )}
                          </span>
                        </button>

                        <div className="v7-collapse" data-open={safeguardsOpen ? "true" : "false"}>
                          <div className="v7-collapse-inner">
                            <div className="create-safeguards-body">
                              <div className="create-field">
                                <div className="create-field-head">
                                  <span>TOO_EARLY Handling (Postponed / Unfinished)</span>
                                </div>
                                <textarea
                                  className="create-textarea"
                                  aria-label="TOO_EARLY handling rule"
                                  value={draft.eventTooEarlyRule}
                                  onChange={(e) =>
                                    setDraft((prev) => ({
                                      ...prev,
                                      eventTooEarlyRule: e.target.value,
                                    }))
                                  }
                                />
                              </div>

                              <div className="create-field">
                                <div className="create-field-head">
                                  <span>
                                    {effectiveXray
                                      ? "AMBIGUOUS / Human Council Escalation (0x23)"
                                      : "Unclear Result / Human Council Review"}
                                  </span>
                                </div>
                                <textarea
                                  className="create-textarea"
                                  aria-label="AMBIGUOUS escalation rule"
                                  value={draft.eventAmbiguousRule}
                                  onChange={(e) =>
                                    setDraft((prev) => ({
                                      ...prev,
                                      eventAmbiguousRule: e.target.value,
                                    }))
                                  }
                                />
                              </div>

                              <div className="create-field">
                                <div className="create-field-head">
                                  <span>Void / Refund Safeguard (7d Emergency Void)</span>
                                </div>
                                <textarea
                                  className="create-textarea"
                                  aria-label="Void condition"
                                  value={draft.eventVoidCondition}
                                  onChange={(e) =>
                                    setDraft((prev) => ({ ...prev, eventVoidCondition: e.target.value }))
                                  }
                                />
                              </div>

                              {eventRulesHashPreview && (
                                <div className="create-field">
                                  <div className="create-field-head">
                                    <span>Verdict Pinned Hashes (rules_hash &amp; prompt_template_hash)</span>
                                    <span className="label-meta">TDX + NRAS Bound</span>
                                  </div>
                                  <div className="create-hash-box">
                                    {`rules_hash:  ${eventRulesHashPreview}\nprompt_hash: ${VERDICT_PROMPT_TEMPLATE_HASH_HEX}`}
                                  </div>
                                </div>
                              )}

                              {dcrHashPreview && (
                                <div className="create-field">
                                  <div className="create-field-head">
                                    <span>On-Chain Commitment Hash (SHA-256)</span>
                                    <span className="label-meta">Locked immutably at creation</span>
                                  </div>
                                  <div className="create-hash-box">{dcrHashPreview}</div>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}

                {/* V7.4 Optional Market Image Upload & Wikimedia Commons Picker */}
                <div className="create-media-card" aria-label="Market image">
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp"
                    className="sr-only"
                    aria-label="Upload market image file"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) {
                        void handleUploadFile(file);
                      }
                    }}
                  />
                  <div className="create-media-row">
                    <div className="create-media-preview">
                      <EventEmblem
                        size={40}
                        market={previewEmblemMarket}
                        gatewayUrl={resolvedGatewayUrl}
                      />
                      <div className="create-media-copy">
                        <span className="create-media-title">Market Image (Optional)</span>
                        <span className="label-meta">
                          {draft.imageUrl
                            ? draft.imageAttribution
                              ? "Wikimedia image imported and hashed"
                              : "Custom 256\u00D7256 photo uploaded"
                            : "Automatic icon preview \u00B7 Upload or search free images"}
                        </span>
                      </div>
                    </div>

                    <div className="create-media-actions">
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        disabled={uploadingImage || wikiImportingUrl !== null}
                        onClick={() => fileInputRef.current?.click()}
                      >
                        <Upload size={13} aria-hidden="true" />
                        <span>{uploadingImage ? "Uploading\u2026" : "Upload Image"}</span>
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        aria-expanded={wikiOpen}
                        disabled={uploadingImage}
                        onClick={() => {
                          setMediaError(null);
                          setWikiOpen((prev) => !prev);
                        }}
                      >
                        <Search size={13} aria-hidden="true" />
                        <span>Search Free Image</span>
                      </button>
                      {draft.imageUrl && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          aria-label="Remove custom market image"
                          onClick={clearCustomImage}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                          <span>Clear</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {draft.imageAttribution && (
                    <div className="create-media-attrib label-meta">
                      {`Attribution: ${draft.imageAttribution}`}
                    </div>
                  )}

                  <div className="v7-collapse" data-open={wikiOpen ? "true" : "false"}>
                    <div className="v7-collapse-inner">
                      <div className="create-wiki-tray">
                        <div className="create-wiki-search-row">
                          <div className="input-box create-wiki-search-box">
                            <Search size={14} aria-hidden="true" />
                            <input
                              type="search"
                              aria-label="Search Wikimedia Commons images"
                              placeholder="Search Wikimedia Commons (e.g. Federal Reserve, Solana, Rocket)…"
                              value={wikiQuery}
                              onChange={(e) => setWikiQuery(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  void handleWikimediaSearch();
                                }
                              }}
                            />
                          </div>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={wikiSearching || wikiQuery.trim().length < 2}
                            onClick={() => void handleWikimediaSearch()}
                          >
                            <span>{wikiSearching ? "Searching\u2026" : "Search"}</span>
                          </button>
                        </div>

                        {wikiResults.length > 0 && (
                          <div className="create-wiki-grid" role="list" aria-label="Wikimedia Commons results">
                            {wikiResults.map((item) => {
                              const targetUrl = item.thumbUrl || item.sourceUrl;
                              const isImporting = wikiImportingUrl === targetUrl;
                              return (
                                <button
                                  key={targetUrl}
                                  type="button"
                                  role="listitem"
                                  className="create-wiki-item"
                                  disabled={wikiImportingUrl !== null}
                                  title={item.attribution || item.title}
                                  onClick={() => void handleImportWikimedia(item)}
                                >
                                  <img
                                    className="create-wiki-thumb"
                                    src={item.thumbUrl}
                                    alt={item.title}
                                    loading="lazy"
                                    decoding="async"
                                    referrerPolicy="no-referrer"
                                  />
                                  <span className="create-wiki-meta">
                                    <span className="create-wiki-caption">
                                      {isImporting ? "Importing\u2026" : item.license}
                                    </span>
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {wikiSearchedOnce && !wikiSearching && wikiResults.length === 0 && !mediaError && (
                          <span className="label-meta">
                            No CC0 / CC-BY / Public Domain images matched that query.
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {mediaError && (
                    <div className="create-alert" role="alert">
                      <span>{mediaError}</span>
                    </div>
                  )}
                </div>

                {validationError && (
                  <div className="create-alert" role="alert">
                    <span>{validationError}</span>
                  </div>
                )}
              </>
            )}

            {step === 2 && (
              <>
                <div className="create-preview-strip">
                  <div>
                    <span className="label-meta">Selected Market Type</span>
                    <div className="create-preview-title">
                      {`${activeCard.title}${
                        costs.legCount > 1
                          ? draft.marketType === "community_event"
                            ? ` (${costs.legCount} mutually exclusive outcomes)`
                            : ` (${costs.legCount} contiguous ranges)`
                          : ""
                      }`}
                    </div>
                  </div>
                  <span className="chip num">
                    {`1 wallet approval \u00B7 ${costs.setupSteps} Devnet setup steps (~${costs.estimatedSeconds}s)`}
                  </span>
                </div>

                <div className="create-review-grid">
                  <div className="create-review-card">
                    <span className="label-caps">Margin USDC Required</span>
                    <div className="create-review-kv">
                      <span>Creator Bond (reclaimable)</span>
                      <span className="num">{formatUsd(costs.bondMicroUsdc, false, 0)}</span>
                    </div>
                    {costs.lpSeedTotalMicroUsdc > 0n && (
                      <div className="create-review-kv">
                        <span>Initial AMM Pool Seed</span>
                        <span className="num">{formatUsd(costs.lpSeedTotalMicroUsdc, false, 0)}</span>
                      </div>
                    )}
                    <div className="create-review-kv is-total">
                      <span>Total Needed in Margin</span>
                      <span className="num">{formatUsd(costs.totalUsdcMicro, false, 0)}</span>
                    </div>
                    <div className="create-review-kv">
                      <span className="label-meta">Your Margin USDC Balance</span>
                      <span className={`num ${usdcShortfallMicro > 0n ? "tone-nadir" : "tone-zenith"}`}>
                        {formatUsd(marginUsdcMicro)}
                      </span>
                    </div>
                    {usdcShortfallMicro > 0n && (
                      <button
                        type="button"
                        className="btn btn-sm btn-noon"
                        onClick={onOpenDeposit}
                      >
                        <Wallet size={14} aria-hidden="true" />
                        <span>{`Deposit ${formatUsd(usdcShortfallMicro, false, 0)} USDC`}</span>
                      </button>
                    )}
                  </div>

                  <div className="create-review-card">
                    <span className="label-caps">Solana Account Rent (Devnet SOL)</span>
                    <div className="create-review-kv">
                      <span>{`Orderbook & Market Rent (${costs.legCount}\u00D7)`}</span>
                      <span className="num">{`~${formatSol(costs.rentLamports)}`}</span>
                    </div>
                    <div className="create-review-kv">
                      <span>Transaction Fee Buffer</span>
                      <span className="num">{`~${formatSol(costs.txFeeBufferLamports)}`}</span>
                    </div>
                    <div className="create-review-kv is-total">
                      <span>Total Wallet SOL Needed</span>
                      <span className="num">{`~${formatSol(costs.totalSolLamports)}`}</span>
                    </div>
                    <div className="create-review-kv">
                      <span className="label-meta">Connected Wallet SOL</span>
                      <span className={`num ${solShort ? "tone-nadir" : "tone-zenith"}`}>
                        {loadingSol
                          ? "Checking\u2026"
                          : walletSolLamports !== null
                            ? formatSol(walletSolLamports)
                            : "Connect wallet"}
                      </span>
                    </div>
                  </div>
                </div>

                <div className="create-firewall-note">
                  <ShieldCheck size={16} aria-hidden="true" />
                  <span>Starts isolated (USDC-only) so it can never risk other markets.</span>
                </div>

                {!walletPubkeyStr && (
                  <div className="create-alert" role="alert">
                    <span>Connect Phantom, Backpack, or Solflare before launching on Devnet.</span>
                  </div>
                )}

                {solShort && (
                  <div className="create-alert" role="alert">
                    <span>
                      Your wallet needs more Devnet SOL to pay Solana account rent before deploying.
                    </span>
                  </div>
                )}
              </>
            )}

            {step === 3 && (
              <>
                <div className="create-form-panel">
                  <div className="create-field-head">
                    <span>
                      {completedRoute
                        ? "Market live on Solana Devnet"
                        : deployError
                          ? "Setup interrupted"
                          : progress?.label ?? "Preparing transactions\u2026"}
                    </span>
                    <span className="num">
                      {completedRoute
                        ? `${costs.setupSteps}/${costs.setupSteps}`
                        : progress
                          ? `${progress.step}/${progress.total}`
                          : `0/${costs.setupSteps}`}
                    </span>
                  </div>
                  <progress
                    className="create-progress-bar"
                    max={100}
                    value={progressPct}
                    aria-label="Deployment progress"
                  />
                  {resumedBanner && (
                    <span className="label-meta tone-zenith">
                      Resumed from existing on-chain orderbook allocation with 0 extra SOL rent.
                    </span>
                  )}
                  {effectiveXray && allocatedIds && (
                    <span className="label-meta mono">
                      {`Allocated marketIds=[${allocatedIds.join(", ")}] \u00B7 subaccount=#${subaccountId}`}
                    </span>
                  )}
                </div>

                {txLinks.length > 0 && (
                  <div className="create-sig-list" aria-label="Solana Devnet transaction receipts">
                    {txLinks.map((tx, idx) => (
                      <div key={tx.signature} className="create-sig-row">
                        <span className="label-meta">{`${idx + 1}. ${tx.label}`}</span>
                        <a
                          href={solscanTxUrl(tx.signature)}
                          target="_blank"
                          rel="noreferrer"
                          className="create-sig-link"
                        >
                          <span>{`${tx.signature.slice(0, 8)}\u2026${tx.signature.slice(-6)}`}</span>
                          <ExternalLink size={12} aria-hidden="true" />
                        </a>
                      </div>
                    ))}
                  </div>
                )}

                {deployError && (
                  <div className="create-alert" role="alert">
                    <span className="create-alert-inner">
                      <AlertTriangle size={15} aria-hidden="true" />
                      <span>{deployError}</span>
                    </span>
                    {allocatedIds && (
                      <button
                        type="button"
                        className="btn btn-sm btn-noon"
                        disabled={deploying}
                        onClick={() => void runDeploy(true)}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        <span>Resume Setup (0 extra SOL rent)</span>
                      </button>
                    )}
                  </div>
                )}

                {metaWarning && (
                  <div className="create-firewall-note">{metaWarning}</div>
                )}

                {completedRoute && (
                  <div className="create-preview-strip">
                    <span className="create-complete-msg">
                      <CheckCircle2 size={18} className="tone-zenith" aria-hidden="true" />
                      <span>Your new market is initialized and ready to trade.</span>
                    </span>
                    <button
                      type="button"
                      className="btn btn-noon"
                      onClick={() => {
                        setLocation(completedRoute);
                        onClose();
                      }}
                    >
                      <span>Open Market</span>
                      <ArrowRight size={15} aria-hidden="true" />
                    </button>
                  </div>
                )}
              </>
            )}
          </div>

          {/* Footer */}
          {isDesk && (studioTab === "binary" || studioTab === "perps") && step === 1 && (onInitHyperSimplexMarket || onInitCompactBinaryMarket) && (
            <section
              className="create-onetx-panel"
              data-testid="create-onetx-panel"
            >
              <div className="create-onetx-head">
                <strong className="create-onetx-title">
                  {effectiveXray
                    ? "1-Tx Atomic Launch (Hyper-Simplex 0x06 / Compact Binary 0x07)"
                    : isSimple
                      ? "Quick Launch: Multi-Outcome Market or Binary Range"
                      : "1-Tx Atomic Launch (Hyper-Simplex / Compact Binary)"}
                </strong>
                <div className="create-onetx-modes">
                  <button
                    type="button"
                    data-testid="onetx-mode-hyper"
                    className={`btn btn-sm ${oneTxMode === "hyper" ? "btn-noon" : "btn-ghost"}`}
                    onClick={() => setOneTxMode("hyper")}
                  >
                    {effectiveXray
                      ? "Hyper-Simplex 2–64 (0x06)"
                      : isSimple
                        ? "Multi-Outcome Market"
                        : "Hyper-Simplex 2–64"}
                  </button>
                  <button
                    type="button"
                    data-testid="onetx-mode-compact"
                    className={`btn btn-sm ${oneTxMode === "compact" ? "btn-noon" : "btn-ghost"}`}
                    onClick={() => setOneTxMode("compact")}
                  >
                    {effectiveXray
                      ? "Compact Binary (0x07)"
                      : isSimple
                        ? "Binary Range"
                        : "Compact Binary"}
                  </button>
                </div>
              </div>
              <div className="create-onetx-controls">
                <label className="create-onetx-field">
                  {oneTxMode === "hyper" ? "Event ID" : "Market ID"}{" "}
                  <input
                    type="number"
                    className="create-onetx-input-id num"
                    min={oneTxMode === "hyper" ? 1 : 0x8000}
                    max={oneTxMode === "hyper" ? 999999 : 65535}
                    value={oneTxId}
                    onChange={(e) => {
                      const floorId = oneTxMode === "hyper" ? 1 : 0x8000;
                      setOneTxId(Math.max(floorId, Number(e.target.value) || floorId));
                    }}
                  />
                </label>
                {oneTxMode === "hyper" && (
                  <>
                    <label className="create-onetx-field">
                      Outcomes (2–64){" "}
                      <input
                        type="number"
                        className="create-onetx-input-sm num"
                        min={2}
                        max={64}
                        value={oneTxOutcomes}
                        onChange={(e) => syncHyperOutcomeCount(Number(e.target.value) || 2)}
                      />
                    </label>
                    <label className="create-onetx-field">
                      {effectiveXray ? "LMSR b ($)" : "Liquidity Depth ($)"}{" "}
                      <input
                        type="number"
                        className="create-onetx-input-sm num"
                        min={1}
                        value={oneTxBMicroUsd}
                        onChange={(e) => setOneTxBMicroUsd(Math.max(1, Number(e.target.value) || 10))}
                      />
                    </label>
                  </>
                )}
                <label className="create-onetx-field">
                  Expiry (hrs){" "}
                  <input
                    type="number"
                    className="create-onetx-input-sm num"
                    min={2}
                    max={8759}
                    value={oneTxExpiryHours}
                    onChange={(e) =>
                      setOneTxExpiryHours(Math.min(8759, Math.max(2, Number(e.target.value) || 24)))
                    }
                  />
                </label>
                <button
                  type="button"
                  data-testid="onetx-launch-btn"
                  className="btn btn-sm btn-noon"
                  disabled={oneTxBusy}
                  onClick={() => void launchOneTxMarket()}
                >
                  {oneTxBusy
                    ? "Launching..."
                    : oneTxMode === "hyper"
                      ? effectiveXray
                        ? "Launch Hyper-Simplex (0x06)"
                        : isSimple
                          ? "Launch Multi-Outcome Market"
                          : "Launch Hyper-Simplex"
                      : effectiveXray
                        ? "Launch Compact Binary (0x07)"
                        : isSimple
                          ? "Launch Binary Range"
                          : "Launch Compact Binary"}
                </button>
              </div>
              {oneTxStatus && <div className="create-onetx-status">{oneTxStatus}</div>}
            </section>
          )}
          <div className="create-studio-foot">
            {studioTab === "structured" ? (
              <>
                <span className="label-meta">
                  {`Structured Series · ${selectedStructTemplate.name} · ${structLegs.length} legs`}
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  data-testid="create-structured-submit"
                  disabled={structBusy || Boolean(structValidationErr)}
                  onClick={() => void launchStructuredSeries()}
                >
                  <span>
                    {structBusy
                      ? "Creating Series..."
                      : walletPubkeyStr && !extras.isOfflineFallback
                        ? effectiveXray
                          ? "Create Structured Series (0x81)"
                          : "Create Structured Series"
                        : effectiveXray
                          ? "Simulate Structured Series (0x81)"
                          : "Simulate Structured Series"}
                  </span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </>
            ) : studioTab === "fair_genesis" ? (
              <>
                <span className="label-meta">
                  {effectiveXray
                    ? `Fair-Genesis (MFG-ABE) · Target #${genesisTargetKind} · VRF ${genesisMinSlotDelay} slots`
                    : isSimple
                      ? "Fair Launch · Anti-sniper batch auction"
                      : `Fair-Genesis · Batch Auction (${genesisMinSlotDelay} slots)`}
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  data-testid="create-genesis-submit"
                  disabled={genesisBusy || Boolean(genesisValidationErr)}
                  onClick={() => void launchFairGenesisAuction()}
                >
                  <span>
                    {genesisBusy
                      ? "Initializing Auction..."
                      : walletPubkeyStr && !extras.isOfflineFallback
                        ? effectiveXray
                          ? "Launch Fair-Genesis Auction (0x88)"
                          : "Launch Fair Launch Auction"
                        : effectiveXray
                          ? "Simulate Fair-Genesis Auction (0x88)"
                          : "Simulate Fair Launch Auction"}
                  </span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </>
            ) : studioTab === "hyper_simplex" && hyperBracketMode === "outcomes" && step === 1 ? (
              <>
                <span className="label-meta">
                  {effectiveXray
                    ? `Hyper-Simplex · ${hyperOutcomeLabels.length} outcomes · 0x06`
                    : isSimple
                      ? `Multi-Outcome Market · ${hyperOutcomeLabels.length} outcomes`
                      : `Hyper-Simplex · ${hyperOutcomeLabels.length} outcomes`}
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  data-testid="onetx-launch-btn"
                  disabled={oneTxBusy || !hyperSimplexPreview.ok}
                  onClick={() => void launchOneTxMarket()}
                >
                  <span>
                    {oneTxBusy
                      ? "Launching..."
                      : effectiveXray
                        ? "Launch Hyper-Simplex (0x06)"
                        : isSimple
                          ? "Launch Multi-Outcome Market"
                          : "Launch Hyper-Simplex"}
                  </span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </>
            ) : step === 1 ? (
              <>
                <span className="label-meta">
                  {`${activeCard.title} \u00B7 ${activeCard.badge}`}
                </span>
                <button
                  type="button"
                  className="btn btn-noon"
                  disabled={Boolean(validationError)}
                  onClick={() => setStep(2)}
                >
                  <span>Review Cost &amp; Rent</span>
                  <ArrowRight size={15} aria-hidden="true" />
                </button>
              </>
            ) : step === 2 ? (
              <>
                <button type="button" className="btn btn-ghost" onClick={() => setStep(1)}>
                  <ArrowLeft size={15} aria-hidden="true" />
                  <span>Back</span>
                </button>
                <div className="create-inline-actions">
                  {(!walletPubkeyStr || extras.isOfflineFallback) && (
                    <button
                      type="button"
                      className="btn btn-noon"
                      disabled={Boolean(validationError)}
                      onClick={() => void runDeploy(false, true)}
                    >
                      <span>Simulate Offline Launch</span>
                      <ArrowRight size={15} aria-hidden="true" />
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-noon"
                    disabled={!walletPubkeyStr || usdcShortfallMicro > 0n || solShort || Boolean(validationError)}
                    onClick={() => void runDeploy(false, false)}
                  >
                    <span>Approve &amp; Launch on Devnet</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={deploying}
                  onClick={() => (completedRoute ? onClose() : setStep(2))}
                >
                  {completedRoute ? "Close" : "Back to Review"}
                </button>
                {completedRoute && (
                  <button
                    type="button"
                    className="btn btn-noon"
                    onClick={() => {
                      setLocation(completedRoute);
                      if (!isStandalone) onClose();
                    }}
                  >
                    <span>Open Market</span>
                    <ArrowRight size={15} aria-hidden="true" />
                  </button>
                )}
              </>
            )}
          </div>
    </>
  );

  if (isStandalone) {
    const activeFeedMeta = resolvePythFeedInfo(
      draft.marketType === "community_perp" ? draft.perpFeedId : draft.binaryFeedId,
      dynamicFeeds
    );
    const previewSubHeadline =
      studioTab === "binary" && draft.marketType === "binary_pyth"
        ? `Resolves YES if ${activeFeedMeta?.baseAsset ?? "Asset"} finishes ${draft.binaryDirection === "above" ? "at or above" : "below"} $${draft.binaryStrikeUsd}`
        : studioTab === "binary" && draft.marketType === "community_event"
          ? draft.eventTitle.trim() || "Custom real-world Yes/No or Multi-Choice market settled by TEE Outcome Panel."
          : studioTab === "hyper_simplex"
            ? `${hyperOutcomeLabels.length} mutually exclusive outcomes · $1.00 USDC per winning share`
            : studioTab === "perps"
              ? draft.marketType === "formula_perp"
                ? `Live formula index ${formulaPreview.expression} · isolated perpetual margin`
                : draft.marketType === "funding_swap"
                  ? `Fixed vs. floating funding rate APR anchored at $100 par`
                  : `Isolated perpetual · Pyth Lazer live mark & cross-margin hedge ready`
              : studioTab === "structured"
                ? `${selectedStructTemplate.summary}`
                : `Blind uniform clearing · 0% stop-loss exit tax · $${genesisAnchorFloorUsd} opening floor`;

    const checkBullet1 =
      studioTab === "fair_genesis"
        ? "Uniform clearing price · zero front-running"
        : studioTab === "structured"
          ? "Classic SPL receipt token · Jupiter compatible"
          : "Refundable bond after settlement";
    const checkBullet2 =
      studioTab === "fair_genesis"
        ? "0% stop-loss exit tax during commit window"
        : studioTab === "hyper_simplex" && hyperResolutionKind === 2
          ? "TEE Outcome Panel + 7-day safeguard"
          : draft.marketType === "community_event"
            ? "TEE Outcome Panel + 7-day safeguard"
            : "Verified Pyth Lazer on-chain oracle";
    const equalOutcomePct = `${(100 / Math.max(2, hyperOutcomeLabels.length)).toFixed(1)}%`;

    return (
      <main className="create-studio-page" aria-label="Create Market Studio">
        {/* Unboxed Editorial Header Floating Directly on Canvas (Predict & Earn Exact Philosophy) */}
        <header className="create-editorial-header">
          <div className="create-crumb-row">
            <Link href="/launch" className="create-back-link">
              <ArrowLeft size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>All Fair Launches</span>
            </Link>
            <div className="create-crumb-links">
              <Link href="/predict" className="create-crumb-jump">
                <span>Predict</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </Link>
              <Link href="/perps/sol-perp" className="create-crumb-jump">
                <span>Perps</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </Link>
              <Link href="/structured" className="create-crumb-jump">
                <span>Structured</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </Link>
              <Link href="/earn" className="create-crumb-jump">
                <span>Earn</span>
                <ArrowUpRight size={12} aria-hidden="true" />
              </Link>
              {effectiveXray && (
                <span className="pillar-pill" data-pillar="perps">
                  {`Depth: X-Ray · ${extras.isOfflineFallback || !walletPubkeyStr ? "Offline Sim" : "Devnet"}`}
                </span>
              )}
            </div>
          </div>

          <div className="create-title-row">
            {selectedDirAsset?.iconUrl ? (
              <span className="create-hero-remote-logo">
                <img
                  src={selectedDirAsset.iconUrl}
                  alt=""
                  width={34}
                  height={34}
                  decoding="async"
                  referrerPolicy="no-referrer"
                />
              </span>
            ) : (
              <AssetPairBadge
                primary={selectedDirAsset?.tokenIconKey ?? "sol"}
                secondary={selectedDirAsset?.quoteIconKey ?? "usdc"}
                size={48}
              />
            )}
            <div className="create-title-block">
              <h1 className="create-hero-title">Create Market Studio</h1>
              <p id="create-studio-desc" className="create-hero-sub">
                Launch across 4,108 live Pyth Lazer feeds — Solana tokens, global equities, Forex, metals, multi-outcome predictions, or Fair-Genesis auctions.
              </p>
            </div>
          </div>

          <PlainGuideRail
            triggerLabel="How permissionless launching works"
            headline="Anyone can launch a live market on Meridian with isolated risk, 3,285+ verified Pyth Lazer feeds, and refundable creator bonds."
            steps={[
              {
                label: "Pick an asset or question",
                body: "Search 3,285+ verified Pyth Lazer feeds (Stocks, Crypto, FX, Metals, Oil, Rates) below, or write your own event.",
              },
              {
                label: "Shape your market",
                body: "Choose Binary, Multi-Outcome (2–64), Perp/Formula, Structured Note, or Fair-Genesis anti-sniper launch.",
              },
              {
                label: "Go live on Solana",
                body: "Review exact bond & rent upfront, then deploy directly on-chain with instant liquidity and trading.",
              },
            ]}
          />

          {/* Unboxed Full-Width Underline Mode Tabs Directly on Canvas (Matches /earn Tab Bar) */}
          <div className="create-canvas-tabs-bar" role="tablist" aria-label="Creation studio categories" data-testid="create-studio-tabs">
            {STUDIO_TAB_OPTIONS.map((t) => {
              const active = studioTab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  className={`create-studio-tab-btn ${active ? "is-active" : ""}`}
                  onClick={() => selectStudioTab(t.id)}
                >
                  <span>{isSimple ? t.simpleLabel : t.label}</span>
                  {effectiveXray ? (
                    <span className="label-meta num">{t.xrayBadge}</span>
                  ) : isDesk ? (
                    <span className="label-meta num">{t.deskBadge}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        </header>

        {/* Even 2-Column Cockpit: Left Sculptural Builder & Right Sticky Live Market Card start at 0px diff */}
        <div className="create-standalone-grid">
          <div className="create-studio-card">{studioInner}</div>

          <aside className="create-preview-rail" aria-label="Live market card preview">
            <section className="create-preview-card create-live-card-stage">
              <div className="create-preview-head">
                <span className="create-live-kicker">Live Market Preview</span>
                <span className="create-preview-mode-pill">
                  {isSimple ? activeStudioTabMeta.simpleLabel : activeStudioTabMeta.label}
                </span>
              </div>

              {/* Authentic Context-Aware Card Mockup */}
              <div className="create-live-card-mockup">
                <div className="create-preview-identity">
                  {selectedDirAsset?.iconUrl ? (
                    <span className="create-dir-remote-icon">
                      <img
                        src={selectedDirAsset.iconUrl}
                        alt=""
                        width={28}
                        height={28}
                        decoding="async"
                        referrerPolicy="no-referrer"
                      />
                    </span>
                  ) : selectedDirAsset?.tokenIconKey ? (
                    <AssetPairBadge
                      primary={selectedDirAsset.tokenIconKey}
                      secondary={selectedDirAsset.quoteIconKey}
                      size={40}
                    />
                  ) : (
                    <EventEmblem market={previewEmblemMarket} size={40} gatewayUrl={resolvedGatewayUrl} />
                  )}
                  <div className="create-preview-identity-text">
                    <div className="create-preview-name">{previewTitle}</div>
                    <div className="label-meta">{previewOracleLabel}</div>
                  </div>
                </div>

                <p className="create-live-sub-copy">{previewSubHeadline}</p>

                {studioTab === "binary" && (
                  <>
                    <div className="create-live-ratio-bar" aria-hidden="true">
                      <span className="create-live-ratio-yes" />
                    </div>
                    <div className="create-live-split-pills" aria-hidden="true">
                      <span className="create-live-yes-pill num">Yes 50¢</span>
                      <span className="create-live-no-pill num">No 50¢</span>
                    </div>
                  </>
                )}

                {studioTab === "hyper_simplex" && (
                  <>
                    <div className="create-live-spectrum-bar" aria-hidden="true">
                      <span className="create-live-spectrum-seg is-o1" />
                      <span className="create-live-spectrum-seg is-o2" />
                      <span className="create-live-spectrum-seg is-o3" />
                      <span className="create-live-spectrum-seg is-o4" />
                    </div>
                    <div className="create-live-outcome-list" aria-hidden="true">
                      {hyperOutcomeLabels.slice(0, 3).map((lbl, i) => (
                        <div key={i} className="create-live-outcome-row">
                          <span className="create-live-outcome-name">
                            <span className={`cluster-dot ${DOT_CLASSES[i % DOT_CLASSES.length]}`} />
                            <span>{lbl || `Outcome ${i + 1}`}</span>
                          </span>
                          <span className="num label-meta">{equalOutcomePct}</span>
                        </div>
                      ))}
                      {hyperOutcomeLabels.length > 3 && (
                        <span className="label-meta">{`+${hyperOutcomeLabels.length - 3} more outcomes`}</span>
                      )}
                    </div>
                  </>
                )}

                {studioTab === "perps" && (
                  <div className="create-live-split-pills" aria-hidden="true">
                    <span className="create-live-yes-pill">Long Perp</span>
                    <span className="create-live-no-pill">Short Perp</span>
                  </div>
                )}

                {studioTab === "structured" && (
                  <div className="create-live-split-pills" aria-hidden="true">
                    <span className="create-live-yes-pill">Mint Note</span>
                    <span className="create-live-neutral-pill num">
                      {structCouponBps > 0 ? `${(structCouponBps / 100).toFixed(1)}% APR` : "Protected Cap"}
                    </span>
                  </div>
                )}

                {studioTab === "fair_genesis" && (
                  <div className="create-live-split-pills" aria-hidden="true">
                    <span className="create-live-yes-pill">Commit Bid</span>
                    <span className="create-live-neutral-pill">0% Stop-Loss</span>
                  </div>
                )}
              </div>

              <div className="create-preview-kv-list">
                <div className="create-preview-kv">
                  <span className="label-meta">Launch Cost</span>
                  <span className="num">{previewCostText}</span>
                </div>
                <div className="create-preview-kv">
                  <span className="label-meta">Settlement</span>
                  <span>USDC · Isolated Margin</span>
                </div>
                <div className="create-preview-kv">
                  <span className="label-meta">Oracle</span>
                  <span>{previewOracleLabel}</span>
                </div>
              </div>

              <div className="create-preview-checklist">
                <div className="create-check-item">
                  <CheckCircle2 size={14} className="tone-zenith" aria-hidden="true" />
                  <span>{checkBullet1}</span>
                </div>
                <div className="create-check-item">
                  <CheckCircle2 size={14} className="tone-zenith" aria-hidden="true" />
                  <span>{checkBullet2}</span>
                </div>
              </div>

              <button
                type="button"
                className="btn btn-sm btn-ghost create-dir-jump-btn"
                onClick={() => {
                  directoryRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
                }}
              >
                <Sparkles size={14} aria-hidden="true" />
                <span>Search 4,108 Pyth Feeds &amp; Directory</span>
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </section>
          </aside>
        </div>

        {/* Multi-Asset Launch Directory (4,108 Pyth Lazer Feeds + Tokens.xyz + Jupiter v2) */}
        <div ref={directoryRef}>
          <LaunchAssetDirectory
            selectedAssetId={selectedDirAsset?.id ?? null}
            gatewayUrl={resolvedGatewayUrl}
            onSelectAsset={handleSelectDirectoryAsset}
          />
        </div>
      </main>
    );
  }

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next && !deploying) onClose();
      }}
    >
      {typeof document === "undefined" ? (
        <>
          <Dialog.Overlay className="create-studio-overlay" />
          <Dialog.Content className="create-studio-dialog" aria-describedby="create-studio-desc">
            {studioInner}
          </Dialog.Content>
        </>
      ) : (
        <Dialog.Portal>
          <Dialog.Overlay className="create-studio-overlay" />
          <Dialog.Content className="create-studio-dialog" aria-describedby="create-studio-desc">
            {studioInner}
          </Dialog.Content>
        </Dialog.Portal>
      )}
    </Dialog.Root>
  );
};
