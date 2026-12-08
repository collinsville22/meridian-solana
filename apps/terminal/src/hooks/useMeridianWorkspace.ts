import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { PublicKey, TransactionInstruction } from "@solana/web3.js";
import type {
  ChaosRunResultDto,
  ChaosScenarioDto,
  HyperSimplexMarketDto,
  HyperSimplexPositionDto,
  MarginSubaccountEntryDto,
  NextMarketIdResponse,
  OptionSeriesTelemetryDto,
  ProbabilityConeFrame,
  RegisterMarketMetadataRequest,
  RegisterMarketMetadataResponse,
  SimulateTxResponse,
  TradeFillDto,
  UnifiedBookSnapshotFrame,
  UserLpPositionDto,
  UserRestingOrderDto,
  WsMarginPayload,
} from "@meridian/sdk/api-types";
import type {
  BatchProgressEvent,
  DeployPermissionlessMarketParams,
  DeployPermissionlessMarketResult,
} from "@meridian/sdk/client";
import type {
  GlobalConfigAccount,
  MarginAccountData,
  MarketStateAccount,
} from "@meridian/sdk/codecs";
const INSTRUMENT_BINARY_OUTCOME = 1;
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type * as SdkSpanMod from "../engine/sdkSpan";
import {
  getBundledDevnetDeployment,
  resolveNetworkConfig,
  solscanTxUrl,
  type NetworkMode,
} from "../config/networks";
import type {
  ActivityEventDto,
  AtRiskAccountDto,
  CandleDto,
  DcrExplorerDto,
  DemoAccountsDto,
  ExtendedHealthDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
  TxReceiptItem,
  VaultSummaryDto,
} from "../engine/apiTypes";
import {
  GatewayApiClient,
  WalletSessionManager,
  normalizeActivityFrameData,
  parseGatewayWsFrame,
  type ExternalWalletChoice,
  type WalletSessionSnapshot,
} from "../engine/gatewayApi";
import {
  createOfflineDevnetProofs,
  createOfflineWorkspaceSnapshot,
  generateOfflineBookAndCandles,
  OFFLINE_CHAOS_SCENARIOS,
  recomputeOfflineMargin,
  runOfflineChaosScenario,
  type MeridianExtrasSnapshot,
  type OfflineCollateralPledgeSummary,
  type OfflineHyperPositionSummary,
  type OfflineOptionPositionSummary,
  type OfflineWatcherStatus,
  type OfflineWorkspaceSnapshot,
} from "../engine/offlineWorkspaceFixtures";
import {
  normalCdfDisplay,
  telemetryStore,
  type CanvasBookLevel,
  type CanvasCandle,
  type CanvasConePoint,
  type FillTapeEntry,
} from "../engine/telemetryStore";
import type { RangeStripSubmitPayload, TxBuildContext } from "../engine/txBuilders";
import {
  applySyntheticLeg,
  makeFallbackGlobalConfig,
  makeMarginFromDto,
  type AtomicPairSubmitPayload,
  type OrderDraftPayload,
  type SingleOrderSubmitPayload,
  type SyntheticLeg,
} from "../components/composer/composerHelpers";
import { notifyTxError, notifyTxReceipt } from "../components/shell/ProtocolToaster";
import type { CreateMarketType } from "../components/create/createPresets";
import { formatHealthMultiple, q64MicroToUsd } from "../utils/numFormat";
import { useDepthRail } from "./useDepthRail";

export type InspectorTab = "market" | "risk" | "resolution" | "receipts" | "activity" | "xray";
export type CreateStudioTab = "predict" | "perps" | "all";

export interface LaunchMicroSlabPayload {
  marketId: number;
  pythLazerFeedId: number;
  initMarkPriceUsd: number;
  takerFeeBps: number;
  /** Positive rebate bps entered by user; encoded strictly as `-Math.abs(r)` on wire. */
  makerRebateBps: number;
  bondMicroUsdc: bigint;
  tickSizeMicroUsdc?: number;
  /** `[P1-7]`: Route standalone binary launches straight to 1-tx `0x07 CompactBinarySlab` (~0.075 SOL). */
  isBinaryStandalone?: boolean;
  instrumentKind?: number;
  riskGroupId?: number;
  resolutionKind?: number;
  comparisonOp?: number;
  initMarkProbBps?: number;
  expiryTsS?: bigint;
  parametricStrikeMicroUsdc?: bigint;
  upperStrikeMicroUsdc?: bigint;
  resolutionSpecHash?: Uint8Array;
}

export interface HyperSimplexMarketSummary {
  pubkey: string;
  eventId: number;
  creator: string;
  nOutcomes: number;
  winnerIdx: number;
  marketStatus: number;
  resolutionKind: number;
  dcrState: number;
  takerFeeBps: number;
  lpFeeShareBps: number;
  bMicroQ64: string;
  eliminatedMask: string;
  totalMintedMicroSets: string;
  totalLpShares: string;
  totalVolumeMicroUsdc: string;
  expiryTsS: number;
  poolYesMicro: string[];
  cachedProbBps: number[];
}

export interface InitHyperSimplexUiPayload {
  eventId: number;
  nOutcomes: number;
  resolutionKind: number;
  riskGroupId?: number;
  pythLazerFeedId?: number;
  takerFeeBps?: number;
  lpFeeShareBps?: number;
  expiryTsS: bigint;
  initialBMicro: bigint;
  initialSubsidyMicro: bigint;
  creatorBondMicro?: bigint;
  strikes?: ReadonlyArray<{ loMicro: bigint; hiMicro: bigint }>;
  resolutionSpecHash?: Uint8Array;
}

export interface InitCompactBinaryUiPayload {
  marketId: number;
  resolutionKind: number;
  riskGroupId?: number;
  comparisonOp?: number;
  pythLazerFeedId?: number;
  baseTakerFeeBps?: number;
  baseMakerRebateBps?: number;
  initMarkProbBps?: number;
  expiryTsS: bigint;
  parametricStrikeMicroUsdc?: bigint;
  upperStrikeMicroUsdc?: bigint;
  bondMicroUsdc?: bigint;
  resolutionSpecHash?: Uint8Array;
}

export interface HyperSimplexTradeUiPayload {
  eventId: number;
  outcomeIdx: number;
  side: 0 | 1;
  isNo: 0 | 1;
  qtyMicro: bigint;
  limitUsdcMicro?: bigint;
  maxSlippageBps?: number;
}

export interface HyperSimplexLpUiPayload {
  eventId: number;
  isDeposit: boolean;
  shareAmount: bigint;
}

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeBaseGlobalTickFromSlab(rawSlab: Uint8Array | null): number {
  if (!rawSlab || rawSlab.byteLength < 0x38) return 0;
  const view = new DataView(rawSlab.buffer, rawSlab.byteOffset, rawSlab.byteLength);
  return Number(view.getBigInt64(0x30, true));
}

function mapBookLevels(
  levels: UnifiedBookSnapshotFrame["bids"],
  isBinary: boolean,
  tickSizeMicroUsdc: number
): CanvasBookLevel[] {
  const tickUnit = tickSizeMicroUsdc > 0 ? tickSizeMicroUsdc : isBinary ? 100 : 10_000;
  return levels.map((lvl) => {
    const clobDirectLots = Number(lvl.clobDirectLots);
    const clobSyntheticNoLots = Number(lvl.clobSyntheticNoLots);
    const oraclePeggedLots = Number(lvl.oraclePeggedLots);
    const pmAmmCurveLots = Number(lvl.pmAmmCurveLots);
    return {
      priceTick: lvl.priceBps,
      priceDisplay: isBinary ? lvl.priceBps / 10_000 : (lvl.priceBps * tickUnit) / 1_000_000,
      clobDirectLots,
      clobSyntheticNoLots,
      oraclePeggedLots,
      pmAmmCurveLots,
      totalLots: clobDirectLots + clobSyntheticNoLots + oraclePeggedLots + pmAmmCurveLots,
      cumulativeLots: Number(lvl.cumulativeTotalLots),
    };
  });
}

function mapConePoints(cone?: ProbabilityConeFrame): CanvasConePoint[] {
  if (!cone) return [];
  return cone.points.map((pt) => ({
    tsS: pt.tsS,
    medianProb: pt.medianBps / 10_000,
    upper1Sigma: pt.upper1SigmaBps / 10_000,
    lower1Sigma: pt.lower1SigmaBps / 10_000,
    upper2Sigma: pt.upper2SigmaBps / 10_000,
    lower2Sigma: pt.lower2SigmaBps / 10_000,
    lEffRatio: pt.projectedLEffRatioBps / 10_000,
  }));
}

export function mapGatewayCandlesToCanvas(
  candles: readonly CandleDto[] | undefined
): CanvasCandle[] {
  if (!candles || candles.length === 0) return [];
  return candles
    .filter((c) => Number.isFinite(c.close) && c.close > 0 && Number.isFinite(c.tsMs) && c.tsMs > 0)
    .map((c) => ({
      tsS: Math.floor(c.tsMs / 1000),
      open: c.open > 0 ? c.open : c.close,
      high: Math.max(c.high, c.open, c.close),
      low: Math.min(c.low > 0 ? c.low : c.close, c.open > 0 ? c.open : c.close, c.close),
      close: c.close,
      volume: Number.isFinite(c.volumeLots) && c.volumeLots > 0 ? c.volumeLots : 0,
      ema: c.close,
      source: c.source,
    }));
}

export function buildFillTapeEntry(
  t: TradeFillDto,
  ownMarginPubkey?: string | null,
  occurrenceIdx = 0
): FillTapeEntry {
  const isPerp = t.outcome === "PERP";
  const priceDisplay = isPerp
    ? Number(BigInt(t.priceMicro || "0")) / 1_000_000
    : t.priceBps / 10_000;
  const lots = Number(t.lots || "0");
  const baseId = `${t.marketId}-${t.slot}-${t.tsMs}-${t.side}-${t.priceBps}-${t.priceMicro}-${t.lots}`;
  return {
    id: occurrenceIdx > 0 ? `${baseId}#${occurrenceIdx}` : baseId,
    tsMs: t.tsMs,
    slot: t.slot,
    marketId: t.marketId,
    side: t.side === "buy" ? "BUY" : "SELL",
    outcome: t.outcome,
    routeTag: t.matchKind,
    priceDisplay,
    lots,
    usdcNotional: priceDisplay * lots,
    cuUsed: 0,
    isRpi: Boolean((t as { isRpi?: boolean }).isRpi),
    isOwn: Boolean(ownMarginPubkey && (t.maker === ownMarginPubkey || t.taker === ownMarginPubkey)),
    maker: t.maker,
    taker: t.taker,
  };
}

export function mapTradeFillsToTape(
  trades: readonly TradeFillDto[] | undefined,
  ownMarginPubkey?: string | null
): FillTapeEntry[] {
  if (!trades || trades.length === 0) return [];
  const counts = new Map<string, number>();
  return trades.map((t) => {
    const key = `${t.marketId}-${t.slot}-${t.tsMs}-${t.side}-${t.priceBps}-${t.priceMicro}-${t.lots}`;
    const occ = counts.get(key) ?? 0;
    counts.set(key, occ + 1);
    return buildFillTapeEntry(t, ownMarginPubkey, occ);
  });
}

function mergeActivityBuffer(
  prev: readonly ActivityEventDto[],
  incoming: readonly ActivityEventDto[],
  cap = 100
): ActivityEventDto[] {
  if (incoming.length === 0) return prev as ActivityEventDto[];
  const bySeq = new Map<number, ActivityEventDto>();
  for (const e of prev) bySeq.set(e.seq, e);
  for (const e of incoming) bySeq.set(e.seq, e);
  return Array.from(bySeq.values())
    .sort((a, b) => b.seq - a.seq || b.tsMs - a.tsMs)
    .slice(0, cap);
}

function defaultPriceStringForMarket(m: ExtendedMarketDto, isNo: boolean): string {
  const isBinary = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const q = BigInt(m.markPriceQ64 || "0");
  if (isBinary) {
    const prob = q64ToDisplayNumber(q, 10_000n);
    const eff = isNo ? Math.max(0.01, Math.min(0.99, 1 - prob)) : prob;
    return (eff * 100).toFixed(2);
  }
  const usd = q64MicroToUsd(q);
  const tick = m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0 ? m.tickSizeMicroUsdc : 10_000;
  const dec = tick >= 1_000_000 ? 0 : tick >= 100_000 ? 1 : 2;
  return usd.toFixed(dec);
}

export function useMeridianWorkspace() {
  const networkMode: NetworkMode = "devnet";
  const networkConfig = useMemo(() => resolveNetworkConfig("devnet"), []);

  const api = useMemo(
    () => new GatewayApiClient({ baseUrl: networkConfig.gatewayUrl }),
    [networkConfig.gatewayUrl]
  );
  const sessionMgrRef = useRef<WalletSessionManager | null>(null);
  if (!sessionMgrRef.current) {
    sessionMgrRef.current = new WalletSessionManager(api);
  }

  const lastGatewayRef = useRef<string>(networkConfig.gatewayUrl);
  const txInFlightRef = useRef<boolean>(false);
  useEffect(() => {
    if (lastGatewayRef.current !== networkConfig.gatewayUrl) {
      lastGatewayRef.current = networkConfig.gatewayUrl;
      sessionMgrRef.current = new WalletSessionManager(api);
    }
    sessionMgrRef.current?.configureRpc({
      rpcUrl: networkConfig.rpcUrl,
      lookupTableAddress: networkConfig.lookupTableAddress,
    });
    const unsub = sessionMgrRef.current?.onSessionChange((nextSnap) => {
      setSession(nextSnap);
      setActiveSubaccountId(nextSnap.subaccountId);
    });
    // Silently reconnect previously trusted Devnet browser wallet (Phantom/Solflare/Backpack) on reload
    if (typeof window !== "undefined" && !sessionMgrRef.current?.getSnapshot().pubkeyStr) {
      try {
        const savedBrand = window.localStorage.getItem("meridian_last_wallet_brand") as
          | "phantom"
          | "backpack"
          | "solflare"
          | null;
        if (savedBrand === "phantom" || savedBrand === "backpack" || savedBrand === "solflare") {
          void sessionMgrRef.current
            ?.connectExternalWallet(savedBrand, { onlyIfTrusted: true })
            .then((snap) => {
              setSession(snap);
              setActiveSubaccountId(snap.subaccountId);
            })
            .catch(() => {
              // Wallet locked or not trusted yet — stay cleanly disconnected
            });
        }
      } catch {
        // ignore storage errors
      }
    }
    return () => {
      unsub?.();
    };
  }, [api, networkConfig.gatewayUrl, networkConfig.rpcUrl, networkConfig.lookupTableAddress]);

  // Shell & UI Disclosure State (routing is 100% URL-driven via wouter)
  const depthRail = useDepthRail();
  const [localXrayMode, setLocalXrayMode] = useState<boolean>(false);
  const xrayMode = depthRail.hasProvider ? depthRail.xrayMode : localXrayMode;
  const [isOfflineFallback, setIsOfflineFallback] = useState<boolean>(false);
  const offlineFallbackRef = useRef<boolean>(false);
  const hasLoadedLiveCatalogRef = useRef<boolean>(false);
  const offlineSnapshotRef = useRef<OfflineWorkspaceSnapshot | null>(null);
  const simSlotRef = useRef<number>(342_819_541);
  const simSeqRef = useRef<number>(10);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("activity");
  const [paletteOpen, setPaletteOpen] = useState<boolean>(false);
  const [collateralOpen, setCollateralOpen] = useState<boolean>(false);
  const [payoffOpen, setPayoffOpen] = useState<boolean>(false);
  const [pairToggleSeq, setPairToggleSeq] = useState<number>(0);
  const [preferredPartnerId, setPreferredPartnerId] = useState<number | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);

  // V3 Activity, Proofs, RPI & At-Risk Monitor State
  const [createStudioOpen, setCreateStudioOpen] = useState<boolean>(false);
  const [createStudioInitialTab, setCreateStudioInitialTab] = useState<CreateStudioTab>("predict");
  const [createStudioInitialType, setCreateStudioInitialType] = useState<CreateMarketType | null>(null);
  const [activityEvents, setActivityEvents] = useState<ActivityEventDto[]>([]);
  const [proofsPassedCount, setProofsPassedCount] = useState<number | null>(null);
  const [proofsTotalCount, setProofsTotalCount] = useState<number>(7);
  const [rpiOrderCountByMarket, setRpiOrderCountByMarket] = useState<Record<number, number>>({});
  const [atRiskAccounts, setAtRiskAccounts] = useState<AtRiskAccountDto[]>([]);
  const [crossMarginStats, setCrossMarginStats] = useState<{
    togetherMicro: bigint | null;
    separateMicro: bigint | null;
    savedMicro: bigint;
  }>({ togetherMicro: null, separateMicro: null, savedMicro: 0n });

  // Trading ticket & book state
  const [markets, setMarkets] = useState<ExtendedMarketDto[]>([]);
  const [decodedMarkets, setDecodedMarkets] = useState<MarketStateAccount[]>([]);
  const [globalConfig, setGlobalConfig] = useState<GlobalConfigAccount | null>(null);
  const [activeMarketId, setActiveMarketIdState] = useState<number>(1);
  const [side, setSide] = useState<"BUY" | "SELL">("BUY");
  const [priceInput, setPriceInput] = useState<string>("");
  const [rpiOrderCount, setRpiOrderCount] = useState<number>(0);

  // Account, margin, orders, LP, vaults, health (health starts `null` until `/api/health` responds!)
  const [demoAccounts, setDemoAccounts] = useState<DemoAccountsDto | null>(null);
  const programIdStr = networkConfig.programId;
  const [session, setSession] = useState<WalletSessionSnapshot>(() =>
    sessionMgrRef.current!.getSnapshot()
  );
  const [externalWallets, setExternalWallets] = useState<ExternalWalletChoice[]>([]);
  const [lastFaucetSolscanUrl, setLastFaucetSolscanUrl] = useState<string | null>(null);
  const [subaccounts, setSubaccounts] = useState<MarginSubaccountEntryDto[]>([]);
  const [activeSubaccountId, setActiveSubaccountIdState] = useState<number>(0);
  const [margin, setMargin] = useState<ExtendedMarginResponse | null>(null);
  const [decodedMargin, setDecodedMargin] = useState<MarginAccountData | null>(null);
  const [ownOrders, setOwnOrders] = useState<UserRestingOrderDto[]>([]);
  const [lpPositions, setLpPositions] = useState<UserLpPositionDto[]>([]);
  const [fills, setFills] = useState<TradeFillDto[]>([]);
  const [dcr, setDcr] = useState<DcrExplorerDto | null>(null);
  const [vaults, setVaults] = useState<VaultSummaryDto[]>([]);
  const [hyperMarkets, setHyperMarkets] = useState<HyperSimplexMarketSummary[]>([]);
  const [extrasState, setExtrasState] = useState<MeridianExtrasSnapshot>(() =>
    createOfflineWorkspaceSnapshot().extras
  );
  const [health, setHealth] = useState<ExtendedHealthDto | null>(null);
  const [wsConnected, setWsConnected] = useState<boolean>(false);
  const [receipts, setReceipts] = useState<TxReceiptItem[]>([]);

  const [simPreview, setSimPreview] = useState<SimulateTxResponse | null>(null);
  const [scrubShockBps, setScrubShockBps] = useState<number | null>(null);
  const [scrubHealthBps, setScrubHealthBps] = useState<number | null>(null);

  const [submitting, setSubmitting] = useState<boolean>(false);
  const [pendingSlot, setPendingSlot] = useState<number | null>(null);
  const [rebalancingSimplex, setRebalancingSimplex] = useState<boolean>(false);
  const [faucetBusy, setFaucetBusy] = useState<boolean>(false);

  const [rawMarketBytes, setRawMarketBytes] = useState<Uint8Array | null>(null);
  const [rawSlabBytes, setRawSlabBytes] = useState<Uint8Array | null>(null);
  const [baseGlobalTick, setBaseGlobalTick] = useState<number>(0);
  const baseGlobalTickByMarketRef = useRef<Map<number, number>>(new Map());
  const marketsRef = useRef<ExtendedMarketDto[]>(markets);
  marketsRef.current = markets;
  const marginRef = useRef<ExtendedMarginResponse | null>(margin);
  marginRef.current = margin;
  const decodedMarginRef = useRef<MarginAccountData | null>(decodedMargin);
  decodedMarginRef.current = decodedMargin;
  const allMarginsBySubRef = useRef<Map<number, ExtendedMarginResponse>>(new Map());
  if (margin) {
    const subKey = margin.subaccountId ?? activeSubaccountId;
    allMarginsBySubRef.current.set(subKey, margin);
  }
  const activeMarketIdRef = useRef<number>(activeMarketId);
  activeMarketIdRef.current = activeMarketId;
  const sideRef = useRef<"BUY" | "SELL">(side);
  sideRef.current = side;
  const atRiskAccountsRef = useRef<AtRiskAccountDto[]>(atRiskAccounts);
  atRiskAccountsRef.current = atRiskAccounts;
  const activeSubaccountRef = useRef<number>(activeSubaccountId);
  activeSubaccountRef.current = activeSubaccountId;
  const simReqSeqRef = useRef<number>(0);
  const scrubSimSeqRef = useRef<number>(0);
  const scrubShockRef = useRef<number | null>(null);
  const sdkSpanRef = useRef<typeof SdkSpanMod | null>(null);
  const getSdkSpan = useCallback(async () => {
    if (!sdkSpanRef.current) {
      sdkSpanRef.current = await import("../engine/sdkSpan");
    }
    return sdkSpanRef.current;
  }, []);

  const activeMarket = useMemo(
    () => markets.find((m) => m.marketId === activeMarketId) ?? markets[0] ?? null,
    [markets, activeMarketId]
  );

  const juniorTailVault = useMemo(
    () => vaults.find((v) => v.vaultKind === 1) ?? null,
    [vaults]
  );

  useEffect(() => {
    telemetryStore.start();
    return () => telemetryStore.stop();
  }, []);

  const toggleXrayMode = useCallback(() => {
    if (depthRail.hasProvider) {
      depthRail.setXrayMode(!depthRail.xrayMode);
      return;
    }
    setLocalXrayMode((prev) => !prev);
  }, [depthRail]);
  const openInspector = useCallback((tab?: InspectorTab) => {
    if (tab) setInspectorTab(tab);
    setInspectorOpen(true);
  }, []);
  const openCreateStudio = useCallback(
    (tab: CreateStudioTab = "predict", presetType?: CreateMarketType) => {
      setCreateStudioInitialTab(tab);
      setCreateStudioInitialType(presetType ?? null);
      setCreateStudioOpen(true);
    },
    []
  );
  const closeCreateStudio = useCallback(() => {
    setCreateStudioOpen(false);
    setCreateStudioInitialType(null);
  }, []);

  const pushReceipt = useCallback((item: TxReceiptItem) => {
    setReceipts((prev) => [item, ...prev].slice(0, 24));
  }, []);

  const setActiveMarketId = useCallback((marketId: number) => {
    if (activeMarketIdRef.current === marketId) {
      telemetryStore.setActiveMarket(marketId);
      return;
    }
    activeMarketIdRef.current = marketId;
    setActiveMarketIdState(marketId);
    setPreferredPartnerId(null);
    setSimPreview(null);
    setScrubShockBps(null);
    setScrubHealthBps(null);
    telemetryStore.setActiveMarket(marketId);
    const target = marketsRef.current.find((m) => m.marketId === marketId);
    if (target) {
      setPriceInput(defaultPriceStringForMarket(target, false));
    }
  }, []);

  const setActiveSubaccountId = useCallback((subId: number) => {
    const clean = Math.max(0, Math.min(0xffff, Math.floor(subId)));
    activeSubaccountRef.current = clean;
    setActiveSubaccountIdState(clean);
    sessionMgrRef.current?.setSubaccountId(clean);
    setSession(sessionMgrRef.current!.getSnapshot());
    setSimPreview(null);
  }, []);

  useEffect(() => {
    let alive = true;
    void sessionMgrRef.current
      ?.detectExternalWallets()
      .then((found) => {
        if (alive) setExternalWallets(found);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const refreshUserState = useCallback(
    async (ownerPkStr: string, subId: number) => {
      if (!ownerPkStr || offlineFallbackRef.current) return;
      try {
        const [marginsRes, activeMarginRes, ordersRes, lpRes] = await Promise.all([
          api.getMargins(ownerPkStr).catch(() => null),
          api.getMargin(ownerPkStr, { subaccountId: subId, includeRaw: true }).catch(() => null),
          api.getUserOrders(ownerPkStr).catch(() => null),
          api.getUserLp(ownerPkStr).catch(() => null),
        ]);
        if (marginsRes) {
          const subs = marginsRes.subaccounts ?? [];
          setSubaccounts(subs);
          // `[P1-7]`: Hydrate ALL active subaccount margins into `allMarginsBySubRef` so
          // cross-subaccount cancels, reprices, and withdrawals always resolve exact `extraMarkets`!
          const otherSubIds = subs
            .map((s) => s.subaccountId)
            .filter((id) => typeof id === "number" && id !== subId);
          if (otherSubIds.length > 0) {
            void Promise.all(
              otherSubIds.map((otherSub) =>
                api
                  .getMargin(ownerPkStr, { subaccountId: otherSub, includeRaw: false })
                  .catch(() => null)
              )
            ).then((others) => {
              for (const m of others) {
                if (m && typeof m.subaccountId === "number") {
                  allMarginsBySubRef.current.set(m.subaccountId, m);
                }
              }
            });
          }
        }
        if (activeMarginRes) {
          setMargin(activeMarginRes);
          if (activeMarginRes.rawMarginBase64) {
            try {
              const sdk = await getSdkSpan();
              setDecodedMargin(sdk.decodeMarginAccount(decodeBase64(activeMarginRes.rawMarginBase64)));
            } catch {
              setDecodedMargin(null);
            }
          } else {
            setDecodedMargin(null);
          }
        } else {
          setMargin(null);
          setDecodedMargin(null);
        }
        if (ordersRes) {
          setOwnOrders(ordersRes.orders ?? []);
          telemetryStore.setOwnOrders(ordersRes.orders ?? []);
        }
        if (lpRes) setLpPositions(lpRes.positions ?? []);
      } catch {
        // Retry on next poll
      }
    },
    [api]
  );

  const hydrateOfflineFallback = useCallback(
    (ownerOverride?: string | null) => {
      const ownerPk = ownerOverride ?? sessionMgrRef.current?.getSnapshot().pubkeyStr ?? null;
      const snap = offlineSnapshotRef.current ?? createOfflineWorkspaceSnapshot(ownerPk);
      offlineSnapshotRef.current = snap;
      const alreadyOffline = offlineFallbackRef.current;
      offlineFallbackRef.current = true;
      setIsOfflineFallback(true);
      setHealth((prev) => (alreadyOffline && prev ? prev : snap.health));
      setDemoAccounts(snap.demoAccounts);
      setMarkets((prev) => (prev.length > 0 && alreadyOffline ? prev : snap.markets));
      setVaults((prev) => (prev.length > 0 && alreadyOffline ? prev : snap.vaults));
      setHyperMarkets((prev) =>
        prev.length > 0 && alreadyOffline
          ? prev
          : (snap.extras.hyperMarkets as unknown as HyperSimplexMarketSummary[])
      );
      if (!alreadyOffline) {
        setExtrasState(snap.extras);
      }
      setMargin((prev) => prev ?? snap.margin);
      setDecodedMargin((prev) => prev ?? makeMarginFromDto(null, snap.margin, snap.markets));
      setActivityEvents((prev) => (prev.length > 0 ? prev : snap.activityEvents));
      setReceipts((prev) => (prev.length > 0 ? prev : snap.receipts));
      setProofsPassedCount(snap.extras.offlineDevnetProofs.passedCount);
      setProofsTotalCount(snap.extras.offlineDevnetProofs.totalCount);

      for (const m of snap.markets) {
        if (!telemetryStore.getMarketSnapshot(m.marketId)) {
          const gen = generateOfflineBookAndCandles(m);
          telemetryStore.upsertMarketTelemetry(gen.snapshot);
        }
      }

      const activeMkt =
        snap.markets.find((m) => m.marketId === activeMarketIdRef.current) ?? snap.markets[0];
      if (activeMkt) {
        if (activeMkt.marketId !== activeMarketIdRef.current) {
          activeMarketIdRef.current = activeMkt.marketId;
          setActiveMarketIdState(activeMkt.marketId);
          telemetryStore.setActiveMarket(activeMkt.marketId);
        }
        const gen = generateOfflineBookAndCandles(activeMkt);
        telemetryStore.upsertMarketTelemetry(gen.snapshot);
        setFills((prev) => (prev.length > 0 ? prev : gen.bookResponse.recentTrades ?? []));
        setRpiOrderCount(gen.bookResponse.book.rpiOrderCount ?? 4);
        setDcr(
          (prev) =>
            prev ??
            snap.dcrMarkets.find((d) => d.marketId === activeMkt.marketId) ??
            snap.dcrMarkets[0] ??
            null
        );
        setPriceInput((prev) => (prev ? prev : defaultPriceStringForMarket(activeMkt, false)));
      }
    },
    []
  );

  const refreshCatalog = useCallback(async () => {
    try {
      const [hRes, mRes] = await Promise.all([
        api.getHealth({ timeoutMs: 4_500 }),
        api.getMarkets({ includeRaw: true, timeoutMs: 4_500 }),
      ]);
      if (!mRes || mRes.length === 0) {
        if (!hasLoadedLiveCatalogRef.current) {
          hydrateOfflineFallback();
        }
        return;
      }
      hasLoadedLiveCatalogRef.current = true;
      const wasOffline = offlineFallbackRef.current;
      offlineFallbackRef.current = false;
      setIsOfflineFallback(false);
      // Never leak offline-fixture margin ($28,450) when live Devnet connects without a wallet!
      if (!sessionMgrRef.current?.getSnapshot().pubkeyStr) {
        setMargin(null);
        setDecodedMargin(null);
      }
      const [vRes, dRes, actRes, hmRes, chaosRes] = await Promise.all([
        api.getVaults({ timeoutMs: 4_000 }).catch(() => null),
        api.getDemoAccounts().catch(() => null),
        api.getActivity(80).catch(() => null),
        api.getHyperMarkets({ timeoutMs: 4_000 }).catch(() => null),
        api.getChaosScenarios({ timeoutMs: 3_000 }).catch(() => null),
      ]);
      setHealth(hRes);
      setMarkets(mRes);
      if (vRes) setVaults(vRes);
      if (hmRes !== null) {
        setHyperMarkets(hmRes as unknown as HyperSimplexMarketSummary[]);
      }
      setExtrasState((prev) => ({
        ...prev,
        isOfflineFallback: false,
        // Clear offline fixture positions/options/pledges/chaos once live Devnet connects!
        hyperMarkets: hmRes !== null ? hmRes : [],
        hyperPositions: wasOffline || prev.isOfflineFallback ? [] : prev.hyperPositions,
        hyperPositionDtos: wasOffline || prev.isOfflineFallback ? [] : prev.hyperPositionDtos,
        optionSeries: wasOffline || prev.isOfflineFallback ? [] : prev.optionSeries,
        optionPositions: wasOffline || prev.isOfflineFallback ? [] : prev.optionPositions,
        collateralPledges: wasOffline || prev.isOfflineFallback ? [] : prev.collateralPledges,
        chaosResultsById: wasOffline || prev.isOfflineFallback ? {} : prev.chaosResultsById,
        chaosScenarios:
          chaosRes && Array.isArray(chaosRes.scenarios) && chaosRes.scenarios.length > 0
            ? chaosRes.scenarios
            : prev.chaosScenarios,
        watcherStatus: {
          ...prev.watcherStatus,
          mode: "live-gateway",
          slot: hRes.slot,
          lastSweepTsMs: Date.now(),
          driftMicro: hRes.conservationDriftMicro,
          status: hRes.vaultConservationOk ? "healthy" : "degraded",
          monitoredMarkets: mRes.length,
        },
      }));
      if (dRes) setDemoAccounts(dRes);
      if (actRes && actRes.length > 0) {
        setActivityEvents((prev) => mergeActivityBuffer(prev, actRes, 100));
      }

      // Monitor non-self indexed accounts for permissionless 0x20 / 0x24 At-Risk panel (never self!)
      if (dRes) {
        const selfMarginPk = marginRef.current?.marginPubkey ?? "";
        const candidatePubkeys = [dRes.mmMarginPubkey, dRes.demoMarginPubkey].filter(
          (pk): pk is string => Boolean(pk && pk !== selfMarginPk)
        );
        if (candidatePubkeys.length > 0) {
          void Promise.all(
            candidatePubkeys.map((pk) => api.getMargin(pk).catch(() => null))
          ).then((results) => {
            const atRisk: AtRiskAccountDto[] = [];
            for (const r of results) {
              if (!r || r.marginPubkey === marginRef.current?.marginPubkey) continue;
              const healthBps = Math.round(
                q64ToDisplayNumber(BigInt(r.span.healthMaintQ64 || "0"), 10_000n) * 10_000
              );
              const breachedCollars = r.outcomePositions
                .filter((o) => {
                  if (o.leverageMode !== 1 || BigInt(o.yesLots || "0") <= 0n) return false;
                  const mkt = mRes.find((mk) => mk.marketId === o.marketId);
                  const markBps = mkt
                    ? Math.round(q64ToDisplayNumber(BigInt(mkt.markPriceQ64 || "0"), 10_000n) * 10_000)
                    : o.cachedMarkProbBps;
                  return markBps <= o.collarFloorBps + o.collarLiqBufferBps;
                })
                .map((o) => {
                  const mkt = mRes.find((mk) => mk.marketId === o.marketId);
                  return {
                    marketId: o.marketId,
                    symbol: mkt?.symbol ?? `#${o.marketId}`,
                    slotIndex: o.slotIndex,
                    lots: o.yesLots,
                    floorBps: o.collarFloorBps,
                    markProbBps: mkt
                      ? Math.round(q64ToDisplayNumber(BigInt(mkt.markPriceQ64 || "0"), 10_000n) * 10_000)
                      : o.cachedMarkProbBps,
                  };
                });
              if ((healthBps > 0 && healthBps < 12_500) || breachedCollars.length > 0) {
                atRisk.push({
                  marginPubkey: r.marginPubkey,
                  owner: r.owner,
                  healthMaintBps: healthBps,
                  equityMicroUsdc: r.span.weightedCollateralMaintMicro,
                  maintReqMicroUsdc: r.span.totalMaintReqMicro,
                  breachedCollars,
                });
              }
            }
            setAtRiskAccounts(atRisk);
          });
        }
      }

      const sdk = await getSdkSpan();
      const decodedList: MarketStateAccount[] = [];
      for (const m of mRes) {
        if (m.rawMarketBase64) {
          try {
            decodedList.push(sdk.decodeMarketState(decodeBase64(m.rawMarketBase64)));
          } catch {
            // Skip malformed
          }
        }
      }
      if (decodedList.length > 0) setDecodedMarkets(decodedList);

      if (dRes?.globalConfigPubkey) {
        api
          .getRawAccount(dRes.globalConfigPubkey)
          .then((raw) => {
            if (raw.base64) {
              try {
                setGlobalConfig(sdk.decodeGlobalConfig(decodeBase64(raw.base64)));
              } catch {
                // Keep fallback
              }
            }
          })
          .catch(() => {});
      }

      if (mRes.length > 0) {
        const cur = mRes.find((m) => m.marketId === activeMarketIdRef.current) ?? mRes[0]!;
        if (cur.marketId !== activeMarketIdRef.current) {
          activeMarketIdRef.current = cur.marketId;
          setActiveMarketIdState(cur.marketId);
          telemetryStore.setActiveMarket(cur.marketId);
        }
        setPriceInput((prev) => (prev ? prev : defaultPriceStringForMarket(cur, false)));
      }
    } catch {
      // Never wipe already-loaded live Devnet markets on a single transient poll hiccup
      if (!hasLoadedLiveCatalogRef.current) {
        hydrateOfflineFallback();
      }
    }
  }, [api, hydrateOfflineFallback]);

  const loadMarketDetail = useCallback(
    async (marketId: number, resetPrice: boolean) => {
      if (offlineFallbackRef.current) {
        const offlineMkt =
          marketsRef.current.find((m) => m.marketId === marketId) ??
          offlineSnapshotRef.current?.markets.find((m) => m.marketId === marketId);
        if (offlineMkt) {
          const gen = generateOfflineBookAndCandles(offlineMkt);
          telemetryStore.upsertMarketTelemetry(gen.snapshot);
          if (activeMarketIdRef.current === marketId) {
            setRpiOrderCount(gen.bookResponse.book.rpiOrderCount ?? 4);
            setFills(gen.bookResponse.recentTrades ?? []);
            setDcr(
              offlineSnapshotRef.current?.dcrMarkets.find((d) => d.marketId === marketId) ?? null
            );
            if (resetPrice) {
              setPriceInput(defaultPriceStringForMarket(offlineMkt, false));
            }
          }
        }
        return;
      }
      try {
        const [bookResp, dcrResp] = await Promise.all([
          api.getMarketBook(marketId, { depth: 50, includeRaw: true }),
          api.getMarketDcr(marketId).catch(() => null),
        ]);
        const m = bookResp.market;
        const isBinary = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
        const mktTick =
          m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0
            ? m.tickSizeMicroUsdc
            : isBinary
              ? 100
              : 10_000;

        if (bookResp.rawSlabBase64) {
          const slab = decodeBase64(bookResp.rawSlabBase64);
          const bgt = decodeBaseGlobalTickFromSlab(slab);
          baseGlobalTickByMarketRef.current.set(marketId, bgt);
          if (activeMarketIdRef.current === marketId) {
            setRawSlabBytes(slab);
            setBaseGlobalTick(bgt);
          }
        }
        if (bookResp.rawMarketBase64 && activeMarketIdRef.current === marketId) {
          setRawMarketBytes(decodeBase64(bookResp.rawMarketBase64));
        }

        const nextRpiCount =
          bookResp.book.rpiOrderCount ??
          (bookResp.restingOrders
            ? bookResp.restingOrders.filter((o) => Boolean(o.isRpi)).length
            : 0);
        setRpiOrderCountByMarket((prev) =>
          prev[m.marketId] === nextRpiCount ? prev : { ...prev, [m.marketId]: nextRpiCount }
        );
        if (activeMarketIdRef.current === marketId) {
          setRpiOrderCount(nextRpiCount);
          setFills(bookResp.recentTrades ?? []);
          setDcr(dcrResp);
        }

        const markDisplay = isBinary
          ? q64ToDisplayNumber(BigInt(m.markPriceQ64), 10_000n)
          : q64MicroToUsd(BigInt(m.markPriceQ64));
        const indexDisplay = q64MicroToUsd(BigInt(m.indexPriceQ64));
        const strikeDisplay =
          BigInt(m.parametricStrikeQ64 || "0") > 0n
            ? q64MicroToUsd(BigInt(m.parametricStrikeQ64))
            : 0;
        const scoreZ = q64ToDisplayNumber(BigInt(m.ammScoreZQ64), 10_000n);
        const l0 = Math.max(1, q64ToDisplayNumber(BigInt(m.ammL0Q64), 100n));
        const lEff = q64ToDisplayNumber(BigInt(m.ammLEffQ64), 100n);
        const phiProb = isBinary ? normalCdfDisplay(scoreZ) : 0.5;
        const dEffUsd = Number(BigInt(m.dEffMicroUsdc || "0")) / 1e6;
        const oiLots = Number(BigInt(m.openInterestLots || "0"));
        const mappedCandles = mapGatewayCandlesToCanvas(bookResp.candles);
        const mappedFills = mapTradeFillsToTape(
          bookResp.recentTrades,
          marginRef.current?.marginPubkey
        );
        telemetryStore.upsertMarketTelemetry({
          marketId: m.marketId,
          symbol: m.symbol,
          instrumentKind: m.instrumentKind,
          riskGroupId: m.riskGroupId,
          resolutionKind: m.resolutionKind as 0 | 1 | 2,
          markDisplay,
          indexDisplay,
          emaDisplay: markDisplay,
          strikeDisplay,
          ammScoreZ: scoreZ,
          ammPhiProb: phiProb,
          ammLEffRatio: isBinary ? Math.min(1, lEff / l0) : 1,
          ammDynamicFeeBps: m.ammDynamicFeeBps,
          dEffUsd,
          openInterestLots: oiLots,
          oiCeilingLots: Math.floor((dEffUsd * 2.5) / Math.max(1, isBinary ? 1 : markDisplay)),
          expiryTsS: m.expiryTsS,
          nowTsS: Math.floor(Date.now() / 1000),
          slot: bookResp.book.slot,
          wsLatencyMs: 2,
          vaultConservationOk: m.vaultConservationOk,
          vaultDriftMicro: 0,
          jitosolApyPct:
            m.printJitoYield?.jitosolApyBps !== null && m.printJitoYield?.jitosolApyBps !== undefined
              ? m.printJitoYield.jitosolApyBps / 100
              : 0,
          bids: mapBookLevels(bookResp.book.bids, isBinary, mktTick),
          asks: mapBookLevels(bookResp.book.asks, isBinary, mktTick),
          candles: mappedCandles,
          basisSpotSeries: [],
          conePoints: mapConePoints(bookResp.cone),
          fills: mappedFills,
          tickSizeMicroUsdc: mktTick,
          rpiOrderCount: nextRpiCount,
          orPmAmm: m.orPmAmm,
          simplex: m.simplex,
          fundingRate: m.fundingRate,
          equation: m.equation,
          sessionStartTsMs: m.sessionStartTsMs,
          liveSeamTsMs: bookResp.liveSeamTsMs ?? bookResp.book.liveSeamTsMs,
          liveSeamSlot: bookResp.liveSeamSlot ?? bookResp.book.liveSeamSlot,
          sparkline: m.sparkline,
          oracleSource: m.oracleSource,
          sessionVolumeUsd: m.sessionVolumeMicroUsdc
            ? Number(BigInt(m.sessionVolumeMicroUsdc)) / 1e6
            : undefined,
          sessionChangeBps: m.sessionChangeBps,
          change24hBps: m.change24hBps,
          linkedMarketId: m.linkedMarketId,
        });

        if (resetPrice && activeMarketIdRef.current === marketId) {
          const bestAsk = bookResp.book.asks[0]?.priceBps;
          const bestBid = bookResp.book.bids[0]?.priceBps;
          if (isBinary) {
            const c = bestAsk !== undefined ? bestAsk / 100 : markDisplay * 100;
            setPriceInput(Math.max(1, Math.min(99, c)).toFixed(2));
          } else {
            const refTick = sideRef.current === "SELL" ? (bestBid ?? bestAsk) : (bestAsk ?? bestBid);
            const usd = refTick !== undefined ? (refTick * mktTick) / 1_000_000 : markDisplay;
            const dec = mktTick >= 1_000_000 ? 0 : mktTick >= 100_000 ? 1 : 2;
            setPriceInput(usd.toFixed(dec));
          }
        }
      } catch {
        const offlineMkt =
          marketsRef.current.find((m) => m.marketId === marketId) ??
          offlineSnapshotRef.current?.markets.find((m) => m.marketId === marketId);
        if (offlineMkt) {
          const gen = generateOfflineBookAndCandles(offlineMkt);
          telemetryStore.upsertMarketTelemetry(gen.snapshot);
          if (activeMarketIdRef.current === marketId) {
            setRpiOrderCount(gen.bookResponse.book.rpiOrderCount ?? 4);
            setFills(gen.bookResponse.recentTrades ?? []);
            setDcr(
              offlineSnapshotRef.current?.dcrMarkets.find((d) => d.marketId === marketId) ?? null
            );
          }
        }
      }
    },
    [api]
  );

  useEffect(() => {
    void refreshCatalog();
    const timer = setInterval(() => {
      void refreshCatalog();
      const pk = sessionMgrRef.current?.getSnapshot().pubkeyStr;
      if (pk) void refreshUserState(pk, activeSubaccountRef.current);
    }, 5_000);
    return () => clearInterval(timer);
  }, [refreshCatalog, refreshUserState]);

  useEffect(() => {
    telemetryStore.setActiveMarket(activeMarketId);
    void loadMarketDetail(activeMarketId, true);
  }, [activeMarketId, loadMarketDetail]);

  // P1-9: Lightweight batched background `/book` prefetch for non-active Predict & Perp markets
  // so `/predict` feed cards show live bid/ask quotes and `/earn` shows live RPI counts without visiting each market.
  const marketIdsKey = useMemo(
    () => markets.map((m) => m.marketId).sort((a, b) => a - b).join(","),
    [markets]
  );

  useEffect(() => {
    if (!marketIdsKey) return;
    let alive = true;
    const BATCH_SIZE = 4;
    const FRESH_TTL_MS = 8_000;
    const TICK_MS = 8_000;
    let inFlight = false;

    const prefetchStaleBooks = async () => {
      if (!alive || inFlight || offlineFallbackRef.current) return;
      inFlight = true;
      try {
        const now = Date.now();
        const activeId = activeMarketIdRef.current;
        const candidates = marketsRef.current
          .filter(
            (m) =>
              m.marketId !== activeId &&
              now - telemetryStore.getLastBookFetchMs(m.marketId) >= FRESH_TTL_MS
          )
          .sort((a, b) => {
            const aNever = telemetryStore.getLastBookFetchMs(a.marketId) === 0 ? 0 : 1;
            const bNever = telemetryStore.getLastBookFetchMs(b.marketId) === 0 ? 0 : 1;
            if (aNever !== bNever) return aNever - bNever;
            // Prioritize Predict binaries first so `/predict` feed quotes hydrate immediately
            const aBin = a.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 0 : 1;
            const bBin = b.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? 0 : 1;
            return aBin - bBin;
          });

        for (let i = 0; i < candidates.length; i += BATCH_SIZE) {
          if (!alive) return;
          const batch = candidates.slice(i, i + BATCH_SIZE);
          const settled = await Promise.allSettled(
            batch.map((m) => api.getMarketBook(m.marketId, { depth: 8, includeRaw: false }))
          );
          if (!alive) return;

          const rpiUpdates: Record<number, number> = {};
          let hasRpiUpdate = false;
          for (const res of settled) {
            if (res.status !== "fulfilled") continue;
            const bookResp = res.value;
            const m = bookResp.market;
            const isBinary = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
            const mktTick =
              m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0
                ? m.tickSizeMicroUsdc
                : isBinary
                  ? 100
                  : 10_000;
            const markDisplay = isBinary
              ? q64ToDisplayNumber(BigInt(m.markPriceQ64), 10_000n)
              : q64MicroToUsd(BigInt(m.markPriceQ64));
            const indexDisplay = q64MicroToUsd(BigInt(m.indexPriceQ64));
            const rpiCount =
              bookResp.book.rpiOrderCount ??
              (bookResp.restingOrders
                ? bookResp.restingOrders.filter((o) => Boolean(o.isRpi)).length
                : 0);
            telemetryStore.setBook(m.marketId, {
              bids: mapBookLevels(bookResp.book.bids, isBinary, mktTick),
              asks: mapBookLevels(bookResp.book.asks, isBinary, mktTick),
              slot: bookResp.book.slot,
              markDisplay,
              indexDisplay,
              tickSizeMicroUsdc: mktTick,
              rpiOrderCount: rpiCount,
              symbol: m.symbol,
              instrumentKind: m.instrumentKind,
              riskGroupId: m.riskGroupId,
              resolutionKind: m.resolutionKind as 0 | 1 | 2,
              dEffUsd: Number(BigInt(m.dEffMicroUsdc || "0")) / 1e6,
              openInterestLots: Number(BigInt(m.openInterestLots || "0")),
              ammDynamicFeeBps: m.ammDynamicFeeBps,
              vaultConservationOk: m.vaultConservationOk,
            });
            rpiUpdates[m.marketId] = rpiCount;
            hasRpiUpdate = true;
          }

          if (hasRpiUpdate) {
            setRpiOrderCountByMarket((prev) => {
              let changed = false;
              for (const [idStr, count] of Object.entries(rpiUpdates)) {
                if (prev[Number(idStr)] !== count) {
                  changed = true;
                  break;
                }
              }
              return changed ? { ...prev, ...rpiUpdates } : prev;
            });
          }
        }
      } finally {
        inFlight = false;
      }
    };

    void prefetchStaleBooks();
    const timer = setInterval(() => {
      void prefetchStaleBooks();
    }, TICK_MS);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [api, marketIdsKey]);

  useEffect(() => {
    if (session.pubkeyStr) void refreshUserState(session.pubkeyStr, activeSubaccountId);
  }, [session.pubkeyStr, activeSubaccountId, refreshUserState]);

  // Derive exact margin PDA when switching to a newly created subaccount (> 0) before margin hydrates
  const [derivedMarginPubkey, setDerivedMarginPubkey] = useState<string | null>(null);
  useEffect(() => {
    if (margin?.marginPubkey || !session.pubkey || activeSubaccountId <= 0) {
      setDerivedMarginPubkey(null);
      return;
    }
    let alive = true;
    const ownerPk = session.pubkey;
    void Promise.all([import("@meridian/sdk/pda"), import("@solana/web3.js")])
      .then(([{ deriveMarginAccountPda }, { PublicKey }]) => {
        if (!alive) return;
        const pda = deriveMarginAccountPda(
          ownerPk,
          activeSubaccountId,
          new PublicKey(programIdStr)
        ).address.toBase58();
        setDerivedMarginPubkey(pda);
      })
      .catch(() => {
        if (alive) setDerivedMarginPubkey(null);
      });
    return () => {
      alive = false;
    };
  }, [margin?.marginPubkey, session.pubkey, activeSubaccountId, programIdStr]);

  // Live WS subscription -> Plane 1 telemetryStore (0 React re-renders per tick)
  useEffect(() => {
    let ws: WebSocket | null = null;
    let alive = true;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pingTimer: ReturnType<typeof setInterval> | null = null;
    let lastPingSent = 0;
    let measuredLatencyMs = 2;

    const marginTopicKey =
      margin?.marginPubkey ||
      (activeSubaccountId > 0 ? derivedMarginPubkey : null) ||
      session.pubkeyStr ||
      null;

    const connect = () => {
      if (!alive) return;
      if (offlineFallbackRef.current) {
        reconnectTimer = setTimeout(connect, 15_000);
        return;
      }
      try {
        ws = new WebSocket(api.wsUrl);
      } catch {
        reconnectTimer = setTimeout(connect, 2_500);
        return;
      }

      ws.addEventListener("open", () => {
        if (!alive || !ws) return;
        setWsConnected(true);
        const topics: string[] = [
          `book:${activeMarketId}`,
          `cone:${activeMarketId}`,
          `trades:${activeMarketId}`,
          `dcr:${activeMarketId}`,
          "oracle:lazer",
          "markets",
          "activity",
        ];
        if (marginTopicKey) topics.push(`margin:${marginTopicKey}`);
        ws.send(JSON.stringify({ op: "subscribe", topics }));

        pingTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            lastPingSent = performance.now();
            ws.send(JSON.stringify({ op: "ping", ts: Date.now() }));
          }
        }, 3_000);
      });

      ws.addEventListener("message", (evt) => {
        try {
          const frame = parseGatewayWsFrame(String(evt.data));
          if (!frame) return;
          if (frame.type === "pong") {
            if (lastPingSent > 0) measuredLatencyMs = Math.max(0.5, performance.now() - lastPingSent);
            if (frame.slot !== undefined) {
              telemetryStore.updateBookAndTop(activeMarketIdRef.current, {
                slot: frame.slot,
                wsLatencyMs: measuredLatencyMs,
              });
            }
            return;
          }
          if (frame.type === "activity" && frame.data !== undefined) {
            const incoming = normalizeActivityFrameData(frame.data);
            if (incoming.length > 0) {
              setActivityEvents((prev) => mergeActivityBuffer(prev, incoming, 100));
            }
            return;
          }
          if (frame.type === "book" && frame.data) {
            const book = frame.data as UnifiedBookSnapshotFrame;
            const isBinary = book.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
            const markDisplay = isBinary
              ? q64ToDisplayNumber(BigInt(book.markPriceQ64), 10_000n)
              : q64MicroToUsd(BigInt(book.markPriceQ64));
            const indexDisplay = q64MicroToUsd(BigInt(book.indexPriceQ64));
            const scoreZ = q64ToDisplayNumber(BigInt(book.ammScoreZQ64), 10_000n);
            const phiProb = isBinary ? normalCdfDisplay(scoreZ) : 0.5;
            const dEffUsd = Number(BigInt(book.dEffMicroUsdc || "0")) / 1e6;
            const oiLots = Number(BigInt(book.openInterestLots || "0"));
            const tickUnit = book.tickSizeMicroUsdc ?? (isBinary ? 100 : 10_000);
            if (book.rpiOrderCount !== undefined) {
              if (book.marketId === activeMarketIdRef.current) {
                setRpiOrderCount(book.rpiOrderCount);
              }
              setRpiOrderCountByMarket((prev) =>
                prev[book.marketId] === book.rpiOrderCount
                  ? prev
                  : { ...prev, [book.marketId]: book.rpiOrderCount! }
              );
            }
            telemetryStore.updateBookAndTop(book.marketId, {
              slot: book.slot,
              wsLatencyMs: measuredLatencyMs,
              markDisplay,
              indexDisplay,
              emaDisplay: markDisplay,
              ammScoreZ: scoreZ,
              ammPhiProb: phiProb,
              ammDynamicFeeBps: book.ammDynamicFeeBps,
              dEffUsd,
              openInterestLots: oiLots,
              oiCeilingLots: Math.floor((dEffUsd * 2.5) / Math.max(1, isBinary ? 1 : markDisplay)),
              vaultConservationOk: book.vaultConservationOk,
              bids: mapBookLevels(book.bids, isBinary, tickUnit),
              asks: mapBookLevels(book.asks, isBinary, tickUnit),
              nowTsS: Math.floor(Date.now() / 1000),
              tickSizeMicroUsdc: tickUnit,
              rpiOrderCount: book.rpiOrderCount,
              orPmAmm: book.orPmAmm,
              simplex: book.simplex,
              fundingRate: book.fundingRate,
              liveSeamTsMs: book.liveSeamTsMs,
              liveSeamSlot: book.liveSeamSlot,
            });
          } else if (frame.type === "cone" && frame.data) {
            const cone = frame.data as ProbabilityConeFrame;
            telemetryStore.updateBookAndTop(cone.marketId, {
              slot: cone.slot,
              conePoints: mapConePoints(cone),
            });
          } else if (frame.type === "trade" && frame.data) {
            const t = frame.data as TradeFillDto;
            const entry = buildFillTapeEntry(t, marginRef.current?.marginPubkey);
            if (t.marketId === activeMarketIdRef.current) {
              setFills((prev) => {
                const already = prev.some(
                  (p) =>
                    p.slot === t.slot &&
                    p.tsMs === t.tsMs &&
                    p.lots === t.lots &&
                    p.priceMicro === t.priceMicro &&
                    p.priceBps === t.priceBps
                );
                return already ? prev : [t, ...prev].slice(0, 60);
              });
            }
            telemetryStore.pushFill(t.marketId, entry);
          } else if (frame.type === "markets" && Array.isArray(frame.data)) {
            setMarkets(frame.data as ExtendedMarketDto[]);
          } else if (frame.type === "dcr" && frame.data) {
            setDcr(frame.data as DcrExplorerDto);
          } else if (frame.type === "margin" && frame.data) {
            const mp = frame.data as WsMarginPayload;
            if (mp.subaccountId === activeSubaccountRef.current) {
              setMargin((prev) => ({
                marginPubkey: mp.marginPubkey,
                owner: mp.owner,
                slot: mp.slot,
                usdcBalanceMicro: mp.usdcBalanceMicro,
                solLamports: mp.solLamports,
                jitosolLamports: mp.jitosolLamports,
                lockedOrderUsdcMicro: mp.lockedOrderUsdcMicro,
                openOrderCount: mp.openOrderCount,
                anomalyProfitMask: mp.anomalyProfitMask,
                perpPositions: (mp.perpPositions ?? []).map((p, idx) => ({
                  slotIndex: p.slotIndex ?? idx,
                  marketId: p.marketId,
                  riskGroupId: p.riskGroupId ?? 0,
                  baseLots: p.baseLots,
                  quoteEntryMicroUsdc: p.quoteEntryMicroUsdc ?? "0",
                  entryMarkQ64: p.entryMarkQ64 ?? "0",
                  cachedMarkPriceQ64: p.cachedMarkPriceQ64 ?? "0",
                  lockedBidLots: p.lockedBidLots ?? "0",
                  lockedAskLots: p.lockedAskLots ?? "0",
                  realizedPnlMicro: p.realizedPnlMicro ?? "0",
                  isContingentSlot: p.isContingentSlot,
                  isAnomalyProfitSlot: p.isAnomalyProfitSlot,
                  oiMultInitBps: p.oiMultInitBps ?? 10_000,
                  oiMultMaintBps: p.oiMultMaintBps ?? 10_000,
                })),
                outcomePositions: (mp.outcomePositions ?? []).map((o, idx) => ({
                  slotIndex: o.slotIndex ?? idx,
                  marketId: o.marketId,
                  riskGroupId: o.riskGroupId ?? 0,
                  yesLots: o.yesLots,
                  noLots: o.noLots,
                  lockedOrderLots: o.lockedOrderLots ?? "0",
                  leverageMode: o.leverageMode ?? 0,
                  collarFloorBps: o.collarFloorBps ?? 0,
                  collarLiqBufferBps: o.collarLiqBufferBps ?? 0,
                  trancheTraderCollateralMicro: o.trancheTraderCollateralMicro ?? "0",
                  trancheTailDebtMicro: o.trancheTailDebtMicro ?? "0",
                  cachedMarkProbBps: o.cachedMarkProbBps ?? 5_000,
                  expiryTsS: o.expiryTsS ?? 0,
                })),
                span: mp.span,
                rawMarginBase64: prev?.rawMarginBase64,
              }));
            }
          }
        } catch {
          // Ignore malformed frame
        }
      });

      ws.addEventListener("close", () => {
        setWsConnected(false);
        if (pingTimer) clearInterval(pingTimer);
        if (alive) reconnectTimer = setTimeout(connect, 2_000);
      });
    };

    connect();
    return () => {
      alive = false;
      if (pingTimer) clearInterval(pingTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      try {
        ws?.close();
      } catch {
        // Ignore close race
      }
    };
  }, [api.wsUrl, activeMarketId, session.pubkeyStr, margin?.marginPubkey, activeSubaccountId, derivedMarginPubkey]);

  const ensureBaseGlobalTick = useCallback(
    async (marketId: number): Promise<number> => {
      const cached = baseGlobalTickByMarketRef.current.get(marketId);
      if (cached !== undefined) return cached;
      const book = await api.getMarketBook(marketId, { depth: 1, includeRaw: true });
      if (book.rawSlabBase64) {
        const bgt = decodeBaseGlobalTickFromSlab(decodeBase64(book.rawSlabBase64));
        baseGlobalTickByMarketRef.current.set(marketId, bgt);
        return bgt;
      }
      // P0-10 fix: never silently default Perp baseGlobalTick to 0 on API failure (would corrupt order price ticks!)
      const mkt = marketsRef.current.find((m) => m.marketId === marketId);
      if (mkt && mkt.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        return 0;
      }
      throw new Error(
        `Unable to load live orderbook baseGlobalTick for market #${marketId}; refusing to submit corrupted price tick.`
      );
    },
    [api]
  );

  const toWireTick = useCallback(
    async (m: ExtendedMarketDto, priceValue: number): Promise<number> => {
      if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        return Math.max(1, Math.min(9_999, Math.round(priceValue)));
      }
      const tickUnit = m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0 ? m.tickSizeMicroUsdc : 10_000;
      const bgt = await ensureBaseGlobalTick(m.marketId);
      return Math.max(0, Math.min(9_983, Math.round((priceValue * 1_000_000) / tickUnit) - bgt));
    },
    [ensureBaseGlobalTick]
  );

  const loadTx = useCallback(async (targetMarketId?: number) => {
    const snap = sessionMgrRef.current!.getSnapshot();
    if (!snap.pubkey) {
      throw new Error("Connect Phantom, Backpack, or Solflare to sign Solana Devnet transactions.");
    }
    const tx = await import("../engine/txBuilders");
    const ctx: TxBuildContext = tx.createTxBuildContext({
      programIdStr,
      traderPk: snap.pubkey,
      subaccountId: snap.subaccountId,
      juniorTailVaultStr: demoAccounts?.juniorTailVault,
      usdcMintStr:
        globalConfig?.usdcMint ||
        demoAccounts?.usdcMint ||
        getBundledDevnetDeployment()?.usdcMint ||
        null,
      markets: marketsRef.current,
      activeMarketId: targetMarketId ?? activeMarketIdRef.current,
      margin: marginRef.current,
      allMargins: Array.from(allMarginsBySubRef.current.values()),
      api,
      toWireTick,
      ensureBaseGlobalTick,
    });
    return { tx, ctx, snap };
  }, [programIdStr, demoAccounts?.juniorTailVault, demoAccounts?.usdcMint, globalConfig?.usdcMint, api, toWireTick, ensureBaseGlobalTick]);

  const execInstructions = useCallback(
    async (
      ixs: readonly TransactionInstruction[],
      meta: { opcode: number; opcodeHex: string; label: string },
      refreshMarketId?: number
    ): Promise<boolean> => {
      setSubmitting(true);
      setPendingSlot(health?.slot ?? null);
      const byteLen = ixs.reduce((acc, ix) => acc + ix.data.length, 0);
      const aceTier = (meta.opcode & 0xff) >> 4;
      try {
        const res = await sessionMgrRef.current!.sendInstructions(ixs, { aceOrdered: true });
        const decodedErr =
          !res.ok && res.errorCode
            ? (await import("../engine/txBuilders")).decodeMeridianError(res.errorCode)
            : null;
        const errMsg = !res.ok
          ? res.errorMessage ?? decodedErr?.description ?? res.errorName ?? `Error ${res.errorCode ?? ""}`
          : undefined;
        const driftMicro = res.conservationDriftMicro ?? "0";
        const sig = res.signature || "";
        const txExplorerUrl = sig ? solscanTxUrl(sig) : undefined;
        pushReceipt({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          tsMs: Date.now(),
          opcodeHex: meta.opcodeHex,
          label: meta.label,
          ok: res.ok,
          slot: res.slot,
          signature: sig,
          solscanUrl: txExplorerUrl,
          driftMicro,
          byteLen,
          computeUnits: res.computeUnits,
          aceTier,
          errorMsg: errMsg,
        });
        if (res.ok) {
          notifyTxReceipt({
            title: meta.label,
            opcode: meta.opcodeHex,
            cu: res.computeUnits,
            slot: res.slot,
            driftMicro,
            signature: sig,
            solscanUrl: txExplorerUrl,
            ok: true,
          });
        } else {
          notifyTxError({
            title: meta.label,
            opcode: meta.opcodeHex,
            cu: res.computeUnits,
            slot: res.slot,
            driftMicro,
            signature: sig,
            solscanUrl: txExplorerUrl,
            errorMsg: errMsg,
          });
        }
        setStatusNotice(!res.ok && errMsg ? errMsg : null);
        const pkStr = sessionMgrRef.current!.getSnapshot().pubkeyStr;
        const refreshJobs: Promise<unknown>[] = [
          loadMarketDetail(activeMarketIdRef.current, false),
          refreshCatalog(),
          pkStr ? refreshUserState(pkStr, activeSubaccountRef.current) : Promise.resolve(),
        ];
        if (refreshMarketId !== undefined && refreshMarketId !== activeMarketIdRef.current) {
          refreshJobs.push(loadMarketDetail(refreshMarketId, false));
        }
        await Promise.all(refreshJobs);
        return res.ok;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const slot = health?.slot ?? 0;
        const driftMicro = health?.conservationDriftMicro ?? "0";
        pushReceipt({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          tsMs: Date.now(),
          opcodeHex: meta.opcodeHex,
          label: meta.label,
          ok: false,
          slot,
          signature: "",
          driftMicro,
          byteLen,
          aceTier,
          errorMsg: msg,
        });
        notifyTxError({
          title: meta.label,
          opcode: meta.opcodeHex,
          slot,
          driftMicro,
          signature: "",
          errorMsg: msg,
        });
        setStatusNotice(msg);
        return false;
      } finally {
        setSubmitting(false);
        setPendingSlot(null);
      }
    },
    [health?.slot, health?.conservationDriftMicro, pushReceipt, loadMarketDetail, refreshCatalog, refreshUserState]
  );

  const handleClearSimPreview = useCallback(() => {
    simReqSeqRef.current += 1;
    setSimPreview(null);
  }, []);

  const handleRequestSimulate = useCallback(
    (_draft: OrderDraftPayload | RangeStripSubmitPayload, _targetMarketId?: number) => {
      // Devnet-only mode: real-time pre-trade SPAN health is evaluated locally via `@meridian/sdk`
      // without invoking local FFI `simArena`.
    },
    []
  );

  const executeOfflineSimTx = useCallback(
    (opcode: number, opcodeHex: string, label: string, targetMarketId?: number): boolean => {
      simSlotRef.current += 1;
      simSeqRef.current += 1;
      const slot = simSlotRef.current;
      const seq = simSeqRef.current;
      const sig = `SIM${opcodeHex.slice(2).toUpperCase()}${slot.toString(36).toUpperCase()}${seq.toString(36).toUpperCase()}`;
      const aceTier = (opcode & 0xff) >> 4;
      const cuEstimate = 42_000 + ((opcode * 1_317) % 38_000);
      const mktId = targetMarketId ?? activeMarketIdRef.current;
      const mkt = marketsRef.current.find((m) => m.marketId === mktId);

      pushReceipt({
        id: `sim-${Date.now()}-${seq}`,
        tsMs: Date.now(),
        opcodeHex,
        label,
        ok: true,
        slot,
        signature: sig,
        driftMicro: "0",
        byteLen: 96,
        computeUnits: cuEstimate,
        aceTier,
      });

      setActivityEvents((prev) =>
        mergeActivityBuffer(
          prev,
          [
            {
              seq,
              tsMs: Date.now(),
              slot,
              marketId: mktId,
              marketSymbol: mkt?.symbol ?? `#${mktId}`,
              opcodeHex,
              actionName: label.split(" ")[0] ?? "SimTx",
              signerRole: "user",
              summary: `${label} · 0 micro-USDC drift (offline sim)`,
              cuEstimate,
              driftMicroUsdc: "0",
            },
          ],
          100
        )
      );

      setHealth((prev) => (prev ? { ...prev, slot } : prev));
      setExtrasState((prev) => ({
        ...prev,
        watcherStatus: {
          ...prev.watcherStatus,
          slot,
          lastSweepTsMs: Date.now(),
        },
      }));

      notifyTxReceipt({
        title: label,
        opcode: opcodeHex,
        cu: cuEstimate,
        slot,
        driftMicro: "0",
        signature: sig,
        ok: true,
      });
      setStatusNotice(`${label} · Simulated (0 drift, slot ${slot})`);
      return true;
    },
    [pushReceipt]
  );

  const runTx = useCallback(
    async (
      opcode: number,
      opcodeHex: string,
      label: string,
      build: (
        tx: typeof import("../engine/txBuilders"),
        ctx: TxBuildContext,
        subaccountId: number
      ) => Promise<TransactionInstruction[]> | TransactionInstruction[],
      targetMarketId?: number
    ): Promise<boolean> => {
      if (txInFlightRef.current) {
        return false;
      }
      if (offlineFallbackRef.current) {
        return executeOfflineSimTx(opcode, opcodeHex, label, targetMarketId);
      }
      txInFlightRef.current = true;
      try {
        const { tx, ctx, snap } = await loadTx(targetMarketId);
        const ixs = await build(tx, ctx, snap.subaccountId);
        return ixs.length > 0
          ? await execInstructions(ixs, { opcode, opcodeHex, label }, targetMarketId)
          : false;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        notifyTxError({
          title: label,
          opcode: opcodeHex,
          slot: health?.slot ?? 0,
          driftMicro: health?.conservationDriftMicro ?? "0",
          signature: "",
          errorMsg: msg,
        });
        setStatusNotice(msg);
        return false;
      } finally {
        txInFlightRef.current = false;
      }
    },
    [loadTx, execInstructions, executeOfflineSimTx, health?.slot, health?.conservationDriftMicro]
  );

  const applyOfflineUsdcDelta = useCallback((usdcDeltaMicro: bigint) => {
    const prevMargin = marginRef.current;
    if (!prevMargin) return;
    const curUsdc = BigInt(prevMargin.usdcBalanceMicro || "0");
    const nextUsdc = curUsdc + usdcDeltaMicro > 0n ? curUsdc + usdcDeltaMicro : 0n;
    const updated: ExtendedMarginResponse = {
      ...prevMargin,
      slot: simSlotRef.current,
      usdcBalanceMicro: nextUsdc.toString(),
    };
    const { margin: recomputed, decodedMargin: nextDecoded } = recomputeOfflineMargin(
      updated,
      marketsRef.current
    );
    marginRef.current = recomputed;
    decodedMarginRef.current = nextDecoded;
    setMargin(recomputed);
    setDecodedMargin(nextDecoded);
  }, []);

  const applyOfflineSyntheticLegs = useCallback((legs: readonly SyntheticLeg[]) => {
    const prevMargin = marginRef.current;
    const curMarkets = marketsRef.current;
    if (!prevMargin || legs.length === 0) return;

    let nextDecoded = makeMarginFromDto(decodedMarginRef.current, prevMargin, curMarkets);
    nextDecoded = {
      ...nextDecoded,
      usdcBalanceMicro: BigInt(prevMargin.usdcBalanceMicro || "0"),
      solLamports: BigInt(prevMargin.solLamports || "0"),
      jitosolLamports: BigInt(prevMargin.jitosolLamports || "0"),
    };
    for (const leg of legs) {
      nextDecoded = applySyntheticLeg(nextDecoded, leg);
    }

    const updatedMarketById = new Map<number, ExtendedMarketDto>();
    const newFills: TradeFillDto[] = [];
    const nowMs = Date.now();
    const slot = simSlotRef.current;

    for (const leg of legs) {
      const m = updatedMarketById.get(leg.market.marketId) ?? leg.market;
      const isBin = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
      const prevOi = BigInt(m.openInterestLots || "0");
      const nextOi = (prevOi + leg.lots).toString();
      let nextMarkQ64 = m.markPriceQ64;
      let priceBps = 5_000;
      let priceMicroNum = 1_000_000;

      if (isBin) {
        const curProbBps = Math.max(
          100,
          Math.min(9_900, Math.round(q64ToDisplayNumber(BigInt(m.markPriceQ64 || "0"), 10_000n) * 10_000))
        );
        const stepBps = Math.max(20, Math.min(250, Number(leg.lots) / 2));
        const bullish = (leg.side === "BUY" && !leg.isNo) || (leg.side === "SELL" && leg.isNo);
        const nextProbBps = Math.max(
          100,
          Math.min(9_900, Math.round(curProbBps + (bullish ? stepBps : -stepBps)))
        );
        priceBps = leg.isNo ? 10_000 - nextProbBps : nextProbBps;
        priceMicroNum = nextProbBps * 100;
        nextMarkQ64 = ((BigInt(nextProbBps) * (1n << 64n)) / 10_000n).toString();
      } else {
        const markMicro = BigInt(m.markPriceQ64 || "0") >> 64n;
        priceMicroNum = Number(markMicro > 0n ? markMicro : 1_000_000n);
        priceBps = priceMicroNum;
      }

      const notionalMicro = BigInt(Math.round(priceMicroNum)) * leg.lots;
      const nextVol = (BigInt(m.sessionVolumeMicroUsdc || "0") + notionalMicro).toString();
      const updatedMkt: ExtendedMarketDto = {
        ...m,
        markPriceQ64: nextMarkQ64,
        openInterestLots: nextOi,
        sessionVolumeMicroUsdc: nextVol,
      };
      updatedMarketById.set(m.marketId, updatedMkt);

      const fill: TradeFillDto = {
        slot,
        tsMs: nowMs,
        marketId: m.marketId,
        side: leg.side === "BUY" ? "buy" : "sell",
        outcome: isBin ? (leg.isNo ? "NO" : "YES") : "PERP",
        matchKind: isBin ? (leg.isNo ? "DIRECT_NO" : "DIRECT_YES") : "PERP",
        priceBps,
        priceMicro: String(Math.round(priceMicroNum)),
        lots: leg.lots.toString(),
        maker: prevMargin.marginPubkey,
        taker: prevMargin.marginPubkey,
        isRpi: false,
      };
      newFills.push(fill);
      telemetryStore.pushFill(m.marketId, buildFillTapeEntry(fill, prevMargin.marginPubkey));
      telemetryStore.upsertMarketTelemetry(generateOfflineBookAndCandles(updatedMkt).snapshot);
    }

    const nextMarkets = curMarkets.map((m) => updatedMarketById.get(m.marketId) ?? m);
    marketsRef.current = nextMarkets;
    setMarkets(nextMarkets);

    const activeNewFills = newFills.filter((f) => f.marketId === activeMarketIdRef.current);
    if (activeNewFills.length > 0) {
      setFills((prev) => [...activeNewFills, ...prev].slice(0, 60));
    }

    const nextDto: ExtendedMarginResponse = {
      ...prevMargin,
      slot,
      usdcBalanceMicro: (nextDecoded.usdcBalanceMicro > 0n ? nextDecoded.usdcBalanceMicro : 0n).toString(),
      perpPositions: nextDecoded.perpPositions
        .filter((p) => p.isActive && p.baseLots !== 0n)
        .map((p, idx) => ({
          slotIndex: idx,
          marketId: p.marketId,
          riskGroupId: p.riskGroupId,
          baseLots: p.baseLots.toString(),
          quoteEntryMicroUsdc: p.quoteEntryMicroUsdc.toString(),
          entryMarkQ64: p.entryMarkQ64.toString(),
          cachedMarkPriceQ64: p.cachedMarkPriceQ64.toString(),
          lockedBidLots: p.lockedBidLots.toString(),
          lockedAskLots: p.lockedAskLots.toString(),
          realizedPnlMicro: p.realizedPnlMicro.toString(),
          isContingentSlot: p.isContingentSlot,
          isAnomalyProfitSlot: p.isAnomalyProfitSlot,
          oiMultInitBps: p.oiMultInitBps,
          oiMultMaintBps: p.oiMultMaintBps,
        })),
      outcomePositions: nextDecoded.outcomePositions
        .filter((o) => o.isActive && (o.yesLots > 0n || o.noLots > 0n))
        .map((o, idx) => ({
          slotIndex: idx,
          marketId: o.marketId,
          riskGroupId: o.riskGroupId,
          yesLots: o.yesLots.toString(),
          noLots: o.noLots.toString(),
          lockedOrderLots: o.lockedOrderLots.toString(),
          leverageMode: o.leverageMode,
          collarFloorBps: o.collarFloorBps,
          collarLiqBufferBps: o.collarLiqBufferBps,
          trancheTraderCollateralMicro: o.trancheTraderCollateralMicro.toString(),
          trancheTailDebtMicro: o.trancheTailDebtMicro.toString(),
          cachedMarkProbBps: o.cachedMarkProbBps,
          expiryTsS: Number(o.expiryTsS),
        })),
    };

    const { margin: recomputed, decodedMargin: finalDecoded } = recomputeOfflineMargin(
      nextDto,
      nextMarkets
    );
    marginRef.current = recomputed;
    decodedMarginRef.current = finalDecoded;
    setMargin(recomputed);
    setDecodedMargin(finalDecoded);
  }, []);

  const handleSubmitSingle = useCallback(
    async (payload: SingleOrderSubmitPayload, targetMarketId?: number) => {
      const effectiveMarketId = targetMarketId ?? activeMarketIdRef.current;
      const m = marketsRef.current.find((x) => x.marketId === effectiveMarketId);
      if (!m) return;
      const opcode = payload.mode === "collar" ? 0x32 : payload.mode === "limit" || payload.mode === "pegged" ? 0x30 : 0x40;
      const hex = opcode === 0x32 ? "0x32" : opcode === 0x30 ? "0x30" : "0x40";
      const label =
        payload.mode === "collar"
          ? `Collar ${payload.lots} ${m.symbol}`
          : `${payload.side === "BUY" ? "Buy" : "Sell"} ${payload.lots} ${m.symbol}`;
      const ok = await runTx(
        opcode,
        hex,
        label,
        (tx, ctx) => tx.buildDraftInstructions(ctx, payload, effectiveMarketId),
        effectiveMarketId
      );
      if (ok && offlineFallbackRef.current) {
        applyOfflineSyntheticLegs([
          {
            market: m,
            side: payload.side,
            isNo: payload.isNo,
            lots: payload.lots,
            isCollar: payload.mode === "collar",
            collarFloorBps: payload.floorBps,
          },
        ]);
      }
    },
    [runTx, applyOfflineSyntheticLegs]
  );

  const handleSubmitRange = useCallback(
    async (payload: RangeStripSubmitPayload) => {
      const isSingleBucket =
        payload.mode === "simplex-buckets" && payload.lowerMarketId === payload.upperMarketId;
      const ok = await runTx(
        0x40,
        isSingleBucket ? "0x40" : "2x 0x40",
        `Range ${payload.lots} lots`,
        (tx, ctx) => tx.buildRangeStripBatchTx(ctx, payload)
      );
      if (ok && offlineFallbackRef.current) {
        const lowMkt = marketsRef.current.find((x) => x.marketId === payload.lowerMarketId);
        const highMkt = marketsRef.current.find((x) => x.marketId === payload.upperMarketId);
        const lowStrike = BigInt(lowMkt?.parametricStrikeQ64 || "0");
        const highStrike = BigInt(highMkt?.parametricStrikeQ64 || "0");
        const effectiveMode =
          payload.mode ?? (lowStrike === 0n || highStrike === 0n ? "simplex-buckets" : "threshold");
        const legs: SyntheticLeg[] = [];
        if (lowMkt) {
          legs.push({ market: lowMkt, side: "BUY", isNo: false, lots: payload.lots });
        }
        if (highMkt && highMkt.marketId !== payload.lowerMarketId) {
          legs.push({
            market: highMkt,
            side: "BUY",
            isNo: effectiveMode !== "simplex-buckets",
            lots: payload.lots,
          });
        }
        if (legs.length > 0) applyOfflineSyntheticLegs(legs);
      }
    },
    [runTx, applyOfflineSyntheticLegs]
  );

  const handleSubmitAtomicPair = useCallback(
    async (payload: AtomicPairSubmitPayload) => {
      const mA = marketsRef.current.find((m) => m.marketId === payload.marketAId);
      const mB = marketsRef.current.find((m) => m.marketId === payload.marketBId);
      const ok = await runTx(
        0x46,
        "0x46",
        `Pair ${mA?.symbol ?? payload.marketAId} + ${mB?.symbol ?? payload.marketBId}`,
        (tx, ctx) => tx.buildDraftInstructions(ctx, payload)
      );
      if (ok && offlineFallbackRef.current) {
        const legs: SyntheticLeg[] = [];
        if (mA) {
          legs.push({
            market: mA,
            side: payload.sideA,
            isNo: payload.isNoA,
            lots: payload.bundles * BigInt(Math.max(1, payload.ratioA)),
          });
        }
        if (mB) {
          legs.push({
            market: mB,
            side: payload.sideB,
            isNo: payload.isNoB,
            lots: payload.bundles * BigInt(Math.max(1, payload.ratioB)),
          });
        }
        if (legs.length > 0) applyOfflineSyntheticLegs(legs);
      }
    },
    [runTx, applyOfflineSyntheticLegs]
  );

  const handleCancelOrder = useCallback(
    async (order: UserRestingOrderDto) => {
      await runTx(0x10, "0x10", `Cancel ${order.ticker}`, (tx, ctx) => [tx.buildCancelOrderTxIx(ctx, order)]);
    },
    [runTx]
  );

  const handleReduceOrderQty = useCallback(
    async (order: UserRestingOrderDto, newQtyLots: bigint) => {
      if (newQtyLots <= 0n || newQtyLots >= BigInt(order.qtyLots)) return;
      await runTx(0x12, "0x12", `Reduce ${order.ticker} to ${newQtyLots}`, (tx, ctx) => [
        tx.buildReduceOrderTxIx(ctx, order, newQtyLots),
      ]);
    },
    [runTx]
  );

  const handleRepriceOrder = useCallback(
    async (order: UserRestingOrderDto, newTickIdx: number) => {
      await runTx(0x30, "0x10+0x30", `Move order ${order.ticker}`, (tx, ctx) =>
        tx.buildRepriceOrderTxIxs(ctx, order, newTickIdx)
      );
    },
    [runTx]
  );

  const handleSubmitCollateral = useCallback(
    async (isDeposit: boolean, assetId: 0 | 1 | 2, rawAmount: bigint, subaccountId?: number) => {
      const targetSubId = Math.max(
        0,
        Math.min(0xffff, Math.floor(subaccountId ?? activeSubaccountRef.current))
      );
      const label = `${isDeposit ? "Deposit" : "Withdraw"} ${assetId === 0 ? "USDC" : assetId === 1 ? "SOL" : "JitoSOL"}`;
      const ok = await runTx(0x42, "0x42", label, async (tx, ctx) =>
        tx.buildCollateralWithCustodyTxIxs({
          ctx,
          api,
          networkMode: "devnet",
          globalConfig,
          demoAccounts,
          subaccountId: targetSubId,
          isDeposit,
          assetId,
          rawAmount,
        })
      );
      if (!ok) throw new Error("Collateral transfer rejected by Solana Devnet.");
      if (offlineFallbackRef.current && marginRef.current) {
        const prev = marginRef.current;
        const sign = isDeposit ? 1n : -1n;
        const nextUsdc =
          assetId === 0
            ? (BigInt(prev.usdcBalanceMicro) + sign * rawAmount > 0n
                ? BigInt(prev.usdcBalanceMicro) + sign * rawAmount
                : 0n
              ).toString()
            : prev.usdcBalanceMicro;
        const nextSol =
          assetId === 1
            ? (BigInt(prev.solLamports) + sign * rawAmount > 0n
                ? BigInt(prev.solLamports) + sign * rawAmount
                : 0n
              ).toString()
            : prev.solLamports;
        const nextJito =
          assetId === 2
            ? (BigInt(prev.jitosolLamports) + sign * rawAmount > 0n
                ? BigInt(prev.jitosolLamports) + sign * rawAmount
                : 0n
              ).toString()
            : prev.jitosolLamports;
        const { margin: recomputed, decodedMargin: nextDecoded } = recomputeOfflineMargin(
          {
            ...prev,
            usdcBalanceMicro: nextUsdc,
            solLamports: nextSol,
            jitosolLamports: nextJito,
          },
          marketsRef.current
        );
        marginRef.current = recomputed;
        decodedMarginRef.current = nextDecoded;
        setMargin(recomputed);
        setDecodedMargin(nextDecoded);
      }
      if (targetSubId !== activeSubaccountRef.current) {
        setActiveSubaccountId(targetSubId);
        const pkStr = sessionMgrRef.current?.getSnapshot().pubkeyStr;
        if (pkStr) {
          await refreshUserState(pkStr, targetSubId);
        }
      }
    },
    [runTx, demoAccounts, api, globalConfig, setActiveSubaccountId, refreshUserState]
  );

  const handleRebalanceSimplex = useCallback(
    async (groupId: number, clusterMarkets: ExtendedMarketDto[]) => {
      if (clusterMarkets.length < 2) return;
      setRebalancingSimplex(true);
      try {
        await runTx(0x45, "0x45", `Rebalance cluster #${groupId}`, (tx, ctx) => [
          tx.buildSimplexRebalanceTxIx(ctx, groupId, clusterMarkets),
        ]);
      } finally {
        setRebalancingSimplex(false);
      }
    },
    [runTx]
  );

  const handleLaunchMicroSlab = useCallback(
    async (payload: LaunchMicroSlabPayload) => {
      const ok = await runTx(
        0x01,
        "0x01",
        `Launch isolated market #${payload.marketId}`,
        (tx, ctx, subId) => [tx.buildLaunchMicroSlabTxIx(ctx, payload, subId)],
        payload.marketId
      );
      if (ok && offlineFallbackRef.current) {
        const isBin = Boolean(payload.isBinaryStandalone || payload.instrumentKind === 1);
        const q64 = 1n << 64n;
        const markQ = isBin
          ? ((BigInt(payload.initMarkProbBps ?? 5_000) * q64) / 10_000n).toString()
          : (BigInt(Math.max(1, Math.round(payload.initMarkPriceUsd * 1_000_000))) * q64).toString();
        const created: ExtendedMarketDto = {
          marketId: payload.marketId,
          pubkey: `${payload.marketId}SIMMKT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          slabPubkey: `${payload.marketId}SIMSLB9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          usdcVaultPubkey: `${payload.marketId}SIMVLT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          symbol: isBin ? `BIN-${payload.marketId}` : `MICRO-${payload.marketId}`,
          title: isBin
            ? `Isolated Binary #${payload.marketId}`
            : `Isolated Micro-Perp #${payload.marketId}`,
          instrumentKind: isBin ? 1 : 0,
          riskGroupId: payload.riskGroupId ?? 1,
          marketStatus: 1,
          resolutionKind: payload.resolutionKind ?? (isBin ? 1 : 0),
          comparisonOp: payload.comparisonOp ?? 1,
          markPriceQ64: markQ,
          indexPriceQ64: (BigInt(Math.max(1, Math.round(payload.initMarkPriceUsd * 1_000_000))) * q64).toString(),
          parametricStrikeQ64: ((payload.parametricStrikeMicroUsdc ?? 0n) * q64).toString(),
          expiryTsS: Number(payload.expiryTsS ?? BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400)),
          ammScoreZQ64: "0",
          ammLEffQ64: (150_000n * q64).toString(),
          ammL0Q64: (150_000n * q64).toString(),
          ammDynamicFeeBps: payload.takerFeeBps,
          dEffMicroUsdc: "15000000000",
          openInterestLots: "0",
          vaultConservationOk: true,
          totalVaultUsdcMicro: "15000000000",
          tickSizeMicroUsdc: payload.tickSizeMicroUsdc ?? (isBin ? 1_000 : 10_000),
          isCommunity: true,
          category: "Community",
        };
        setMarkets((prev) =>
          prev.some((m) => m.marketId === created.marketId) ? prev : [...prev, created]
        );
        telemetryStore.upsertMarketTelemetry(generateOfflineBookAndCandles(created).snapshot);
      }
      if (ok) {
        setActiveMarketId(payload.marketId);
      }
      return ok;
    },
    [runTx, setActiveMarketId]
  );

  const handleGetNextMarketId = useCallback(
    async (count = 1): Promise<NextMarketIdResponse> => {
      if (offlineFallbackRef.current) {
        const maxId = marketsRef.current.reduce((mx, m) => Math.max(mx, m.marketId), 100);
        const startMarketId = maxId + 1;
        const marketIds = Array.from({ length: count }, (_, idx) => startMarketId + idx);
        return {
          ok: true,
          startMarketId,
          count,
          marketIds,
          simplexGroupId: startMarketId,
        };
      }
      return api.getNextMarketId(count);
    },
    [api]
  );

  const handleRegisterMarketMetadata = useCallback(
    async (req: RegisterMarketMetadataRequest): Promise<RegisterMarketMetadataResponse> => {
      if (offlineFallbackRef.current) {
        return {
          ok: true,
          marketId: req.metadata.marketId,
          slug: req.metadata.symbol.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
          sha256Hex: "offline00000000000000000000000000000000000000000000000000000000",
          hashVerifiedOnChain: true,
        };
      }
      return api.registerMarketMetadata(req);
    },
    [api]
  );

  const handleGetWalletSolLamports = useCallback(async (): Promise<bigint> => {
    if (offlineFallbackRef.current) {
      return BigInt(marginRef.current?.solLamports ?? "18500000000");
    }
    if (!sessionMgrRef.current) return 0n;
    return sessionMgrRef.current.getWalletSolLamports();
  }, []);

  const handleCreateMarket = useCallback(
    async (
      params: Omit<DeployPermissionlessMarketParams, "creator">,
      onProgress?: (evt: BatchProgressEvent) => void
    ): Promise<DeployPermissionlessMarketResult> => {
      if (offlineFallbackRef.current) {
        const firstLeg = params.legs[0];
        const nextId =
          firstLeg?.marketId ??
          marketsRef.current.reduce((mx, m) => Math.max(mx, m.marketId), 100) + 1;
        onProgress?.({
          phase: "complete",
          step: params.legs.length,
          total: params.legs.length,
          label: "Simulated offline deployment",
        });
        const simSig = `SIMCREATE${nextId}`;
        const createdList: ExtendedMarketDto[] = params.legs.map((leg, idx) => {
          const mid = leg.marketId ?? nextId + idx;
          const isBin = leg.instrumentKind === 1;
          const q64 = 1n << 64n;
          const markQ = isBin
            ? ((BigInt(leg.initMarkProbOrPriceBps || 5_000) * q64) / 10_000n).toString()
            : (BigInt(leg.initMarkProbOrPriceBps || 100_000_000) * q64).toString();
          return {
            marketId: mid,
            pubkey: `${mid}SIMMKT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
            slabPubkey: `${mid}SIMSLB9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
            usdcVaultPubkey: `${mid}SIMVLT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
            symbol: `MKT-${mid}`,
            title: `Custom Market #${mid}`,
            instrumentKind: isBin ? 1 : 0,
            riskGroupId: leg.riskGroupId ?? 1,
            marketStatus: 1,
            resolutionKind: leg.resolutionKind ?? (isBin ? 1 : 0),
            comparisonOp: leg.comparisonOp ?? 1,
            markPriceQ64: markQ,
            indexPriceQ64: (100_000_000n * q64).toString(),
            parametricStrikeQ64: ((leg.parametricStrikeMicroUsdc ?? 0n) * q64).toString(),
            expiryTsS: Number(leg.expiryTsS || BigInt(Math.floor(Date.now() / 1000) + 7 * 86_400)),
            ammScoreZQ64: "0",
            ammLEffQ64: (150_000n * q64).toString(),
            ammL0Q64: (150_000n * q64).toString(),
            ammDynamicFeeBps: leg.baseTakerFeeBps ?? 20,
            dEffMicroUsdc: (leg.initDEffMicroUsdc ?? 25_000_000_000n).toString(),
            openInterestLots: "0",
            vaultConservationOk: true,
            totalVaultUsdcMicro: (leg.initDEffMicroUsdc ?? 25_000_000_000n).toString(),
            tickSizeMicroUsdc: leg.tickSizeMicroUsdc ?? (isBin ? 1_000 : 10_000),
            isCommunity: true,
            category: "Community",
          };
        });
        setMarkets((prev) => [...prev, ...createdList]);
        for (const cm of createdList) {
          telemetryStore.upsertMarketTelemetry(generateOfflineBookAndCandles(cm).snapshot);
        }
        executeOfflineSimTx(0x01, "0x01", `Create market #${nextId}`, nextId);
        return {
          ok: true,
          marketIds: createdList.map((m) => m.marketId),
          signatures: [simSig],
          stepsExecuted: createdList.length,
          resumedFromPartial: false,
          errorMessage: undefined,
        };
      }
      if (!sessionMgrRef.current) {
        throw new Error("Wallet session not initialized.");
      }
      setSubmitting(true);
      try {
        const res = await sessionMgrRef.current.deployPermissionlessMarket(params, {
          programId: programIdStr,
          onProgress,
        });
        const lastSig = res.signatures[res.signatures.length - 1] ?? "";
        pushReceipt({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          tsMs: Date.now(),
          opcodeHex: "0x01",
          label: `Create market #${res.marketIds[0] ?? ""}`,
          ok: res.ok,
          slot: health?.slot ?? 0,
          signature: lastSig,
          solscanUrl: lastSig ? solscanTxUrl(lastSig) : undefined,
          driftMicro: "0",
          byteLen: 113 * Math.max(1, res.marketIds.length),
          errorMsg: res.errorMessage,
        });
        if (res.ok && lastSig) {
          notifyTxReceipt({
            title: `Created market #${res.marketIds[0] ?? ""}`,
            opcode: "0x01",
            slot: health?.slot ?? 0,
            driftMicro: "0",
            signature: lastSig,
            solscanUrl: solscanTxUrl(lastSig),
            ok: true,
          });
        }
        return res;
      } finally {
        setSubmitting(false);
      }
    },
    [programIdStr, health?.slot, pushReceipt]
  );

  const handleCreateMarketComplete = useCallback(
    async (marketIds: readonly number[]) => {
      const primaryId = marketIds[0];
      const pkStr = sessionMgrRef.current?.getSnapshot().pubkeyStr;
      await Promise.all([
        refreshCatalog(),
        pkStr ? refreshUserState(pkStr, activeSubaccountRef.current) : Promise.resolve(),
      ]);
      if (primaryId !== undefined) {
        setActiveMarketId(primaryId);
      }
    },
    [refreshCatalog, refreshUserState, setActiveMarketId]
  );

  const handleManageMicroSlab = useCallback(
    async (
      marketId: number,
      action: ManageMicroSlabArgs["action"],
      opts?: {
        amountMicroUsdc?: bigint;
        primaryMargin?: PublicKey | string;
        victimMargin?: PublicKey | string;
        sourceMarketId?: number;
        anchorMarketId?: number;
        linkedEventMarketId?: number;
      }
    ) => {
      const names = [
        "Upgrade to Core",
        "Claim fees",
        "Reclaim bond",
        "Checkpoint",
        "Settle isolated PnL",
        "Deleverage",
        "Top up bond",
        "Emergency void",
        "Release funding slot",
      ];
      let resolvedPrimary = opts?.primaryMargin;
      let resolvedVictim = opts?.victimMargin;

      if (action === 5 && (!resolvedPrimary || !resolvedVictim)) {
        const [buyMakers, sellMakers] = await Promise.all([
          api.resolveMakers(marketId, "buy", 8).catch(() => null),
          api.resolveMakers(marketId, "sell", 8).catch(() => null),
        ]);
        const candidateMakerMargins = Array.from(
          new Set([
            ...(buyMakers?.makerMarginPubkeys ?? []),
            ...(sellMakers?.makerMarginPubkeys ?? []),
          ])
        );
        if (resolvedPrimary && !resolvedVictim) {
          const pStr =
            typeof resolvedPrimary === "string" ? resolvedPrimary : resolvedPrimary.toBase58();
          const opp = candidateMakerMargins.find((pk) => pk && pk !== pStr);
          if (opp) resolvedVictim = opp;
        } else {
          const { resolveIsoDeleveragePair } = await import("../engine/microSlabActions");
          const pair = resolveIsoDeleveragePair({
            marketId,
            atRiskAccounts: atRiskAccountsRef.current,
            callerMarginPubkey: marginRef.current?.marginPubkey ?? null,
            candidateMakerMargins,
          });
          if (pair) {
            resolvedPrimary = resolvedPrimary ?? pair.primaryMargin;
            resolvedVictim = resolvedVictim ?? pair.victimMargin;
          }
        }
      }

      if (action === 5) {
        const pStr =
          typeof resolvedPrimary === "string" ? resolvedPrimary : resolvedPrimary?.toBase58();
        const vStr =
          typeof resolvedVictim === "string" ? resolvedVictim : resolvedVictim?.toBase58();
        if (!pStr || !vStr || pStr === vStr) {
          setStatusNotice(
            `Auto-deleverage skipped for market #${marketId}: no underwater primary margin and eligible opposite-side counterparty found.`
          );
          return;
        }
      }

      await runTx(0x47, "0x47", `${names[action] ?? "Manage"} #${marketId}`, (tx, ctx) => [
        tx.buildManageMicroSlabTxIx(ctx, marketId, action, {
          amountMicroUsdc: opts?.amountMicroUsdc,
          primaryMargin: resolvedPrimary,
          victimMargin: resolvedVictim,
          sourceMarketId: opts?.sourceMarketId,
          anchorMarketId: opts?.anchorMarketId,
          linkedEventMarketId: opts?.linkedEventMarketId,
        }),
      ]);
    },
    [api, runTx]
  );

  const handleProvidePmAmmLp = useCallback(
    async (marketId: number, isDeposit: boolean, shareAmount: bigint) => {
      await runTx(0x31, "0x31", `${isDeposit ? "Add" : "Remove"} LP #${marketId}`, (tx, ctx) => [
        tx.buildPmAmmLpTxIx(ctx, marketId, isDeposit, shareAmount),
      ]);
    },
    [runTx]
  );

  const handleFundVault = useCallback(
    async (vault: VaultSummaryDto, depositAmountMicroUsdc: bigint) => {
      await runTx(0x05, "0x05", `Fund ${vault.name}`, (tx, ctx) => [
        tx.buildFundVaultAutoTxIx({ ctx, vault, depositAmountMicroUsdc, globalConfig, demoAccounts }),
      ]);
    },
    [runTx, globalConfig, demoAccounts]
  );

  const handleChallengeDcr = useCallback(
    async (marketId: number, counterOutcomeBps: 0 | 5000 | 10000) => {
      await runTx(0x22, "0x22", `Challenge resolution #${marketId}`, (tx, ctx) => [
        tx.buildChallengeDcrTxIx(ctx, marketId, counterOutcomeBps),
      ]);
    },
    [runTx]
  );

  const handleFinalizeDcr = useCallback(
    async (marketId: number, simplexAnchorId?: number) => {
      await runTx(0x23, "0x23", `Finalize resolution #${marketId}`, (tx, ctx) => [
        tx.buildFinalizeDcrTxIx(ctx, marketId, simplexAnchorId),
      ]);
    },
    [runTx]
  );

  const handleLiquidateCollarStop = useCallback(
    async (marketId: number, liquidateeMarginStr: string, outcomeSlotIdx: number, maxLots: bigint) => {
      await runTx(0x24, "0x24", `Collar stop check #${marketId}`, (tx, ctx) => [
        tx.buildLiquidateCollarStopTxIx(ctx, marketId, liquidateeMarginStr, outcomeSlotIdx, maxLots),
      ]);
    },
    [runTx]
  );

  const handleRedeemOutcome = useCallback(
    async (marketId: number) => {
      await runTx(0x43, "0x43", `Redeem outcome #${marketId}`, (tx, ctx) => [
        tx.buildRedeemOutcomeTxIx(ctx, marketId),
      ]);
    },
    [runTx]
  );

  const handleSettleContingentPerp = useCallback(
    async (
      contingentMarketId: number | string,
      eventMarketId?: number,
      targetPerpMarketId?: number
    ) => {
      const numId =
        typeof contingentMarketId === "number"
          ? contingentMarketId
          : Number(String(contingentMarketId).replace(/\D+/g, "")) ||
            marketsRef.current.find((m) => m.symbol === String(contingentMarketId))?.marketId ||
            15;
      const mkt = marketsRef.current.find((m) => m.marketId === numId);
      const resolvedEventId = eventMarketId ?? mkt?.contingentEventMarketId ?? 5;
      const resolvedTargetId = targetPerpMarketId ?? mkt?.contingentTargetPerpMarketId ?? 1;
      await runTx(0x44, "0x44", `Settle contingent #${numId}`, (tx, ctx) => [
        tx.buildSettleContingentPerpTxIx(ctx, numId, resolvedEventId, resolvedTargetId),
      ]);
    },
    [runTx]
  );

  const handleDisconnectWallet = useCallback(async () => {
    try {
      const snap = await sessionMgrRef.current!.disconnectExternalWallet();
      setSession(snap);
      setActiveSubaccountIdState(0);
      setSubaccounts([]);
      allMarginsBySubRef.current.clear();
      setMargin(null);
      setDecodedMargin(null);
      setOwnOrders([]);
      telemetryStore.setOwnOrders([]);
      setLpPositions([]);
      setSimPreview(null);
      setLastFaucetSolscanUrl(null);
      setStatusNotice("Wallet disconnected.");
    } catch (err) {
      setStatusNotice(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const handleDetectExternalWallets = useCallback(async () => {
    try {
      const found = await sessionMgrRef.current!.detectExternalWallets();
      setExternalWallets(found);
      return found;
    } catch {
      return [];
    }
  }, []);

  const handleConnectExternalWallet = useCallback(
    async (brandId?: "phantom" | "backpack" | "solflare") => {
      const label = brandId
        ? brandId.charAt(0).toUpperCase() + brandId.slice(1)
        : "Solana wallet";
      try {
        const snap = await sessionMgrRef.current!.connectExternalWallet(brandId);
        setSession(snap);
        setActiveSubaccountIdState(0);
        const pk = snap.pubkeyStr ?? "";
        const shortPk = pk.length > 10 ? `${pk.slice(0, 4)}\u2026${pk.slice(-4)}` : pk;
        setStatusNotice(`Connected ${snap.brandName ?? label} (${shortPk}) on Solana Devnet.`);
        void refreshUserState(snap.pubkeyStr, 0).catch(() => {});
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error("[MERIDIAN Wallet] connect failed:", err);
        setStatusNotice(`Error connecting ${label}: ${msg}`);
      }
    },
    [refreshUserState]
  );

  const handleFaucetTopUp = useCallback(async () => {
    const pkStr = sessionMgrRef.current!.getSnapshot().pubkeyStr;
    if (!pkStr) {
      setStatusNotice("Connect Phantom, Backpack, or Solflare before minting Devnet test tokens.");
      return;
    }
    setFaucetBusy(true);
    try {
      const res = await api.requestFaucet({ owner: pkStr });
      const explorerUrl = res.solscanUrl ?? (res.signature ? solscanTxUrl(res.signature) : undefined);
      setLastFaucetSolscanUrl(explorerUrl ?? null);
      if (res.signature) {
        notifyTxReceipt({
          title: "Devnet Faucet Minted",
          opcode: "SPL Mint",
          slot: health?.slot ?? 0,
          driftMicro: "0",
          signature: res.signature,
          solscanUrl: explorerUrl,
          ok: true,
        });
      } else {
        setStatusNotice("Minted 10,000 Devnet Test USDC + 2 Test JitoSOL to your wallet.");
      }
      await refreshUserState(pkStr, activeSubaccountRef.current);
    } catch (err) {
      setStatusNotice(`Failed to mint Devnet tokens: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setFaucetBusy(false);
    }
  }, [api, health?.slot, refreshUserState]);

  const lastJsScrubHealthBpsRef = useRef<number | null>(null);

  const syncBaseHealthDom = useCallback(() => {
    const baseBps = marginRef.current?.span?.healthMaintQ64
      ? Math.round(q64ToDisplayNumber(BigInt(marginRef.current.span.healthMaintQ64), 10_000n) * 10_000)
      : null;
    const sev =
      baseBps !== null && baseBps < 11_500
        ? "danger"
        : baseBps !== null && baseBps < 15_000
          ? "caution"
          : "normal";
    telemetryStore.setScrubHealthDom(null, formatHealthMultiple(baseBps), sev);
  }, []);

  const handleScrubChange = useCallback(
    (shockBps: number | null) => {
      // Pure ref + direct DOM path: ZERO React re-renders during 60fps pointermove / snap-back!
      scrubShockRef.current = shockBps === 0 ? null : shockBps;
      if (shockBps === null || shockBps === 0) {
        scrubSimSeqRef.current += 1;
        lastJsScrubHealthBpsRef.current = null;
        syncBaseHealthDom();
        return;
      }
      if (!decodedMargin || !activeMarket) return;
      const baseCfg = globalConfig ?? makeFallbackGlobalConfig(marketsRef.current);
      const grp = activeMarket.riskGroupId;
      if (grp < 0 || grp >= 3) return;
      const spots: [bigint, bigint, bigint] = [...baseCfg.groupSpotPriceQ64];
      const mult = BigInt(Math.max(1_000, 10_000 + shockBps));
      spots[grp] = (spots[grp] * mult) / 10_000n;
      const sdk = sdkSpanRef.current;
      if (!sdk) {
        void getSdkSpan();
        return;
      }
      const res = sdk.evaluateMarginAccountSpanHealth(
        { ...baseCfg, groupSpotPriceQ64: spots },
        decodedMargin,
        BigInt(Math.floor(Date.now() / 1000)),
        true,
        decodedMarkets
      );
      const bps = Number(res.healthBps);
      lastJsScrubHealthBpsRef.current = bps;
      const sev = bps < 11_500 ? "danger" : bps < 15_000 ? "caution" : "normal";
      telemetryStore.setScrubHealthDom(shockBps, formatHealthMultiple(bps), sev);
    },
    [decodedMargin, activeMarket, globalConfig, decodedMarkets, getSdkSpan, syncBaseHealthDom]
  );

  const handleScrubRelease = useCallback(async (_shockBps: number): Promise<void> => {
    // Devnet-only mode: real-time SPAN stress scrubbing runs directly on decoded on-chain state.
    scrubSimSeqRef.current += 1;
  }, []);

  const handleSelectBookPrice = useCallback(
    (priceDisplay: number, nextSide: "BUY" | "SELL") => {
      setSide(nextSide);
      const m = marketsRef.current.find((x) => x.marketId === activeMarketIdRef.current);
      if (m?.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        setPriceInput((priceDisplay * 100).toFixed(2));
      } else {
        const tick = m?.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0 ? m.tickSizeMicroUsdc : 10_000;
        const dec = tick >= 1_000_000 ? 0 : tick >= 100_000 ? 1 : 2;
        setPriceInput(priceDisplay.toFixed(dec));
      }
    },
    []
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inInput =
        target !== null &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable);

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
        return;
      }
      if (e.key === "Escape") {
        if (paletteOpen) {
          e.preventDefault();
          setPaletteOpen(false);
        } else if (collateralOpen) {
          e.preventDefault();
          setCollateralOpen(false);
        } else if (inspectorOpen) {
          e.preventDefault();
          setInspectorOpen(false);
        }
        return;
      }
      if (inInput || e.metaKey || e.ctrlKey || e.altKey) return;
      if (typeof document !== "undefined" && document.querySelector('[role="dialog"]') !== null) {
        return;
      }
      if (e.key === "~" || (e.key === "`" && e.shiftKey)) {
        e.preventDefault();
        toggleXrayMode();
        return;
      }
      const lower = e.key.toLowerCase();
      if (lower === "b") {
        e.preventDefault();
        setSide("BUY");
      } else if (lower === "s") {
        e.preventDefault();
        setSide("SELL");
      } else if (lower === "h") {
        e.preventDefault();
        setPreferredPartnerId(null);
        setPairToggleSeq((n) => n + 1);
      } else if (lower === "p") {
        e.preventDefault();
        setPayoffOpen((prev) => !prev);
      } else if (lower === "i") {
        e.preventDefault();
        setInspectorOpen((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [paletteOpen, collateralOpen, inspectorOpen]);

  // Live Portfolio Cross-Margin Together vs Separately via real SDK SPAN (zero hardcoded figures)
  useEffect(() => {
    if (!decodedMargin || !margin) {
      setCrossMarginStats({ togetherMicro: null, separateMicro: null, savedMicro: 0n });
      return;
    }
    let alive = true;
    void getSdkSpan().then((sdk) => {
      if (!alive) return;
      const cfg = globalConfig ?? makeFallbackGlobalConfig(marketsRef.current);
      const nowTsS = BigInt(Math.floor(Date.now() / 1000));
      const together = BigInt(margin.span.totalInitReqMicro || "0");
      const activePerps = decodedMargin.perpPositions.filter((p) => p.isActive && p.baseLots !== 0n);
      const activeOutcomes = decodedMargin.outcomePositions.filter(
        (o) => o.isActive && (o.yesLots > 0n || o.noLots > 0n)
      );
      if (activePerps.length + activeOutcomes.length < 2) {
        setCrossMarginStats({ togetherMicro: together, separateMicro: together, savedMicro: 0n });
        return;
      }
      const emptyBase: MarginAccountData = {
        ...decodedMargin,
        lockedOrderUsdcMicro: 0n,
        perpPositions: [],
        outcomePositions: [],
      };
      const togetherSdk = sdk.evaluateMarginAccountSpanHealth(
        cfg,
        decodedMargin,
        nowTsS,
        false,
        decodedMarkets
      ).totalMarginReqMicro;
      let separateSum = decodedMargin.lockedOrderUsdcMicro;
      for (const p of activePerps) {
        const solo = sdk.evaluateMarginAccountSpanHealth(
          cfg,
          { ...emptyBase, perpPositions: [p] },
          nowTsS,
          false,
          decodedMarkets
        );
        separateSum += solo.totalMarginReqMicro;
      }
      for (const o of activeOutcomes) {
        const solo = sdk.evaluateMarginAccountSpanHealth(
          cfg,
          { ...emptyBase, outcomePositions: [o] },
          nowTsS,
          false,
          decodedMarkets
        );
        separateSum += solo.totalMarginReqMicro;
      }
      const sdkSaved = separateSum > togetherSdk ? separateSum - togetherSdk : 0n;
      const effectiveSeparate = separateSum >= together ? separateSum : together + sdkSaved;
      const saved = effectiveSeparate > together ? effectiveSeparate - together : 0n;
      setCrossMarginStats({
        togetherMicro: together,
        separateMicro: effectiveSeparate,
        savedMicro: saved,
      });
    });
    return () => {
      alive = false;
    };
  }, [decodedMargin, margin, globalConfig, decodedMarkets, getSdkSpan]);

  const positionMarketIds = useMemo(() => {
    const ids = new Set<number>();
    if (!margin) return ids;
    for (const p of margin.perpPositions) {
      if (BigInt(p.baseLots || "0") !== 0n) ids.add(p.marketId);
    }
    for (const o of margin.outcomePositions) {
      if (BigInt(o.yesLots || "0") > 0n || BigInt(o.noLots || "0") > 0n) ids.add(o.marketId);
    }
    return ids;
  }, [margin]);

  const estLiqPriceMicro = useMemo(() => {
    if (!margin || !activeMarket || activeMarket.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
      return null;
    }
    const pos = margin.perpPositions.find(
      (p) => p.marketId === activeMarket.marketId && BigInt(p.baseLots || "0") !== 0n
    );
    if (!pos) return null;
    const baseLots = BigInt(pos.baseLots);
    const absLots = baseLots < 0n ? -baseLots : baseLots;
    if (absLots <= 0n) return null;
    const markMicro = BigInt(activeMarket.markPriceQ64 || "0") >> 64n;
    if (markMicro <= 0n) return null;
    const eqMaint = BigInt(margin.span.weightedCollateralMaintMicro || "0") +
      BigInt(margin.span.unrealizedPnlMicro || "0");
    const reqMaint = BigInt(margin.span.totalMaintReqMicro || "0");
    const bufferMicro = eqMaint - reqMaint;
    if (bufferMicro <= 0n) return markMicro;
    const decodedMkt = decodedMarkets.find((m) => m.marketId === activeMarket.marketId);
    const lotSizeMicro = decodedMkt && decodedMkt.lotSizeMicroUsdc > 0n ? decodedMkt.lotSizeMicroUsdc : 1_000_000n;
    const denom = absLots * lotSizeMicro;
    const deltaPerUnit = (bufferMicro * 1_000_000n) / denom;
    if (baseLots > 0n) {
      return markMicro > deltaPerUnit ? markMicro - deltaPerUnit : 0n;
    }
    return markMicro + deltaPerUnit;
  }, [margin, activeMarket, decodedMarkets]);

  const handleCancelLevels = useCallback(
    async (cancelSide: "BUY" | "SELL", maxTickIdx?: number) => {
      const mId = activeMarketIdRef.current;
      await runTx(0x11, "0x11", `Clear ${cancelSide === "BUY" ? "bids" : "asks"} #${mId}`, async (tx, ctx, subId) => [
        await tx.buildCancelUpToTickTxIx(ctx, {
          marketId: mId,
          side: cancelSide,
          maxTickIdx,
          subaccountId: subId,
        }),
      ]);
    },
    [runTx]
  );

  const handleReplaceQuotes = useCallback(async () => {
    if (ownOrders.length === 0) return;
    const activeMktOrders = ownOrders.filter((o) => o.marketId === activeMarketIdRef.current);
    const targetMktId =
      activeMktOrders.length > 0 ? activeMarketIdRef.current : ownOrders[0]!.marketId;
    const mktOrders = ownOrders.filter((o) => o.marketId === targetMktId);
    if (mktOrders.length === 0) return;
    const preferredSub = activeSubaccountRef.current;
    await runTx(0x41, "0x41", `Replace ${mktOrders.length} quotes #${targetMktId}`, async (tx, ctx) => {
      const ix = await tx.buildReplaceQuotesBatchTxIx(ctx, mktOrders, targetMktId, preferredSub);
      return ix ? [ix] : [];
    });
  }, [ownOrders, runTx]);

  const handlePartialLiquidate = useCallback(
    async (liquidateeMarginPubkey: string) => {
      if (!liquidateeMarginPubkey || liquidateeMarginPubkey === marginRef.current?.marginPubkey) {
        setStatusNotice("Cannot self-liquidate your active margin account.");
        return;
      }
      let targetMarketId = activeMarketIdRef.current;
      let targetGroup: number | undefined;
      try {
        const targetMargin = await api.getMargin(liquidateeMarginPubkey);
        const worstGroup = [...(targetMargin.span?.groups ?? [])].sort((a, b) => {
          const la = BigInt(a.groupLossMaintMicro || "0");
          const lb = BigInt(b.groupLossMaintMicro || "0");
          return lb > la ? 1 : lb < la ? -1 : 0;
        })[0];
        const openPerps = (targetMargin.perpPositions ?? []).filter(
          (p) => BigInt(p.baseLots || "0") !== 0n
        );
        const matchedPerp =
          (worstGroup
            ? openPerps.find((p) => p.riskGroupId === worstGroup.riskGroupId)
            : undefined) ?? openPerps[0];
        if (matchedPerp) {
          targetMarketId = matchedPerp.marketId;
          targetGroup = matchedPerp.riskGroupId;
        } else if (worstGroup) {
          targetGroup = worstGroup.riskGroupId;
        }
      } catch {
        // Fallback to active market when target margin lookup is unavailable
      }
      await runTx(0x20, "0x20", `Partial liq ${liquidateeMarginPubkey.slice(0, 6)}`, (tx, ctx) => [
        tx.buildLiquidatePartialSpanTxIx(ctx, {
          marketId: targetMarketId,
          targetGroup,
          liquidateeMarginStr: liquidateeMarginPubkey,
          backstopMlpVaultStr: demoAccounts?.backstopMlpVault,
        }),
      ]);
    },
    [api, runTx, demoAccounts?.backstopMlpVault]
  );

  const handleInitHyperSimplexMarket = useCallback(
    async (payload: InitHyperSimplexUiPayload) => {
      const effectiveRiskGroupId = payload.riskGroupId ?? 0;
      const ok = await runTx(
        0x06,
        "0x06",
        `Launch Hyper-Simplex #${payload.eventId} (${payload.nOutcomes} outcomes)`,
        (tx, ctx, subId) => [
          tx.buildInitHyperSimplexTxIx(ctx, {
            eventId: payload.eventId,
            pythLazerFeedId: payload.pythLazerFeedId ?? 0,
            nOutcomes: payload.nOutcomes,
            resolutionKind: payload.resolutionKind,
            riskGroupId: effectiveRiskGroupId,
            takerFeeBps: payload.takerFeeBps ?? 15,
            lpFeeShareBps: payload.lpFeeShareBps ?? 7_000,
            expiryTsS: payload.expiryTsS,
            initialBMicro: payload.initialBMicro,
            initialSubsidyMicro: payload.initialSubsidyMicro,
            creatorBondMicro: payload.creatorBondMicro ?? 0n,
            creatorSubaccountId: subId,
            flags: 0,
            resolutionSpecHash:
              payload.resolutionSpecHash ??
              tx.hashSha256(
                new TextEncoder().encode(`meridian:hyper:${payload.eventId}:${payload.expiryTsS.toString()}`)
              ),
            strikes: payload.strikes?.map((s) => [s.loMicro, s.hiMicro] as const),
            subaccountId: subId,
          }),
        ]
      );
      if (ok && offlineFallbackRef.current) {
        const n = Math.max(2, Math.min(64, payload.nOutcomes));
        const baseProb = Math.floor(10_000 / n);
        const probs = Array.from({ length: n }, (_, idx) =>
          idx === 0 ? baseProb + (10_000 - baseProb * n) : baseProb
        );
        const owner = sessionMgrRef.current?.getSnapshot().pubkeyStr || "7mV8pQ2rK5wY9zL4eJ3dH6tK1sV5uM8rP2nC4bX9fG3aZ";
        const newHm: HyperSimplexMarketDto = {
          pubkey: `HYP${payload.eventId}9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          eventId: payload.eventId,
          creator: owner,
          nOutcomes: n,
          winnerIdx: 255,
          winningOutcome: 255,
          marketStatus: 1,
          status: 1,
          resolutionKind: payload.resolutionKind,
          dcrState: 0,
          riskGroupId: effectiveRiskGroupId,
          takerFeeBps: payload.takerFeeBps ?? 15,
          lpFeeShareBps: payload.lpFeeShareBps ?? 7_000,
          bMicroQ64: (payload.initialBMicro * (1n << 64n)).toString(),
          lmsrB: (payload.initialBMicro * (1n << 64n)).toString(),
          eliminatedMask: "0",
          promotedClobMask: "0",
          totalMintedMicroSets: payload.initialSubsidyMicro.toString(),
          totalLpShares: payload.initialSubsidyMicro.toString(),
          totalVolumeMicroUsdc: "0",
          expiryTsS: Number(payload.expiryTsS),
          createdTsS: Math.floor(Date.now() / 1000),
          poolYesMicro: probs.map((p) => String(p * 1_000)),
          cachedProbBps: probs,
          outcomeVolumeMicro: Array(n).fill("0"),
          title: `Hyper-Simplex Event #${payload.eventId}`,
          slug: `hyper-${payload.eventId}`,
          outcomeLabels: Array.from({ length: n }, (_, i) => `Outcome ${i + 1}`),
        };
        setHyperMarkets((prev) =>
          prev.some((h) => h.eventId === newHm.eventId)
            ? prev
            : [...prev, newHm as unknown as HyperSimplexMarketSummary]
        );
        setExtrasState((prev) => ({
          ...prev,
          hyperMarkets: prev.hyperMarkets.some((h) => h.eventId === newHm.eventId)
            ? prev.hyperMarkets
            : [...prev.hyperMarkets, newHm],
        }));
      }
    },
    [runTx]
  );

  const handleInitCompactBinaryMarket = useCallback(
    async (payload: InitCompactBinaryUiPayload) => {
      const effectiveRiskGroupId = payload.riskGroupId ?? 0;
      const ok = await runTx(
        0x07,
        "0x07",
        `Launch Compact Binary #${payload.marketId} (1-tx)`,
        (tx, ctx, subId) => [
          tx.buildInitCompactBinaryTxIx(ctx, {
            marketId: payload.marketId,
            riskGroupId: effectiveRiskGroupId,
            resolutionKind: payload.resolutionKind,
            comparisonOp: payload.comparisonOp ?? 0,
            outcomeIdx: 0,
            hyperEventId: 0,
            pythLazerFeedId: payload.pythLazerFeedId ?? 0,
            baseTakerFeeBps: payload.baseTakerFeeBps ?? 15,
            baseMakerRebateBps: payload.baseMakerRebateBps ?? 0,
            initMarkProbBps: payload.initMarkProbBps ?? 5_000,
            creatorSubaccountId: subId,
            expiryTsS: payload.expiryTsS,
            parametricStrikeMicroUsdc: payload.parametricStrikeMicroUsdc ?? 0n,
            upperStrikeMicroUsdc: payload.upperStrikeMicroUsdc ?? 0n,
            bondMicroUsdc: payload.bondMicroUsdc ?? 0n,
            ammInitialLLots: 0n,
            resolutionSpecHash:
              payload.resolutionSpecHash ??
              tx.hashSha256(
                new TextEncoder().encode(
                  `meridian:compact:${payload.marketId}:${payload.expiryTsS.toString()}`
                )
              ),
            subaccountId: subId,
          }),
        ]
      );
      if (ok && offlineFallbackRef.current) {
        const q64 = 1n << 64n;
        const probBps = BigInt(payload.initMarkProbBps ?? 5_000);
        const created: ExtendedMarketDto = {
          marketId: payload.marketId,
          pubkey: `${payload.marketId}SIMBIN9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          slabPubkey: `${payload.marketId}SIMSLB9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          usdcVaultPubkey: `${payload.marketId}SIMVLT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
          symbol: `BIN-${payload.marketId}`,
          title: `Compact Binary #${payload.marketId}`,
          instrumentKind: 1,
          riskGroupId: effectiveRiskGroupId,
          marketStatus: 1,
          resolutionKind: payload.resolutionKind,
          comparisonOp: payload.comparisonOp ?? 0,
          markPriceQ64: ((probBps * q64) / 10_000n).toString(),
          indexPriceQ64: (184_580_000n * q64).toString(),
          parametricStrikeQ64: ((payload.parametricStrikeMicroUsdc ?? 0n) * q64).toString(),
          expiryTsS: Number(payload.expiryTsS),
          ammScoreZQ64: "0",
          ammLEffQ64: (150_000n * q64).toString(),
          ammL0Q64: (150_000n * q64).toString(),
          ammDynamicFeeBps: payload.baseTakerFeeBps ?? 15,
          dEffMicroUsdc: "12000000000",
          openInterestLots: "0",
          vaultConservationOk: true,
          totalVaultUsdcMicro: "12000000000",
          tickSizeMicroUsdc: 1_000,
          isCommunity: true,
          category: "Community",
        };
        setMarkets((prev) =>
          prev.some((m) => m.marketId === created.marketId) ? prev : [...prev, created]
        );
        telemetryStore.upsertMarketTelemetry(generateOfflineBookAndCandles(created).snapshot);
      }
    },
    [runTx]
  );

  const rebuildOfflineHyperSummaries = useCallback(
    (
      nextHyperMarkets: readonly HyperSimplexMarketDto[],
      nextDtos: readonly HyperSimplexPositionDto[],
      prevSummaries: readonly OfflineHyperPositionSummary[]
    ): OfflineHyperPositionSummary[] => {
      const summaries: OfflineHyperPositionSummary[] = [];
      for (const dto of nextDtos) {
        const hm = nextHyperMarkets.find((h) => h.eventId === dto.eventId);
        if (!hm) continue;
        const elimMask = BigInt(hm.eliminatedMask || "0");
        for (let idx = 0; idx < hm.nOutcomes; idx += 1) {
          const sharesMicro = BigInt(dto.yesMicro[idx] || "0");
          if (sharesMicro <= 0n) continue;
          const prevEntry = prevSummaries.find(
            (s) => s.eventId === hm.eventId && s.outcomeIdx === idx
          );
          const shares = Number(sharesMicro) / 1_000_000;
          const isElim = (elimMask & (1n << BigInt(idx))) !== 0n;
          const markCents = isElim ? 0 : (hm.cachedProbBps[idx] ?? 0) / 100;
          const avgCostCents = prevEntry?.avgCostCents ?? markCents;
          summaries.push({
            eventId: hm.eventId,
            title: hm.title ?? `Multi-Outcome #${hm.eventId}`,
            outcomeIdx: idx,
            outcomeLabel: hm.outcomeLabels?.[idx] ?? `Outcome #${idx + 1}`,
            shares,
            avgCostCents,
            markCents,
            unrealizedPnlUsd: Number((((markCents - avgCostCents) * shares) / 100).toFixed(2)),
          });
        }
      }
      return summaries;
    },
    []
  );

  const handleExecuteHyperSimplexTrade = useCallback(
    async (payload: HyperSimplexTradeUiPayload) => {
      const actionLbl = `${payload.side === 1 ? "Buy" : "Sell"} ${payload.isNo === 1 ? "NO" : "YES"}_${payload.outcomeIdx}`;
      const ok = await runTx(0x48, "0x48", `Hyper #${payload.eventId} ${actionLbl}`, (tx, ctx, subId) => [
        tx.buildExecuteHyperSimplexTradeTxIx(ctx, {
          eventId: payload.eventId,
          outcomeIdx: payload.outcomeIdx,
          side: payload.side,
          isNo: payload.isNo,
          qtyMicro: payload.qtyMicro,
          limitUsdcMicro: payload.limitUsdcMicro ?? 0n,
          maxSlippageBps: payload.maxSlippageBps ?? 500,
          subaccountId: subId,
        }),
      ]);
      if (ok && offlineFallbackRef.current) {
        let computedUsdcDelta = 0n;
        setExtrasState((prev) => {
          const hm = prev.hyperMarkets.find((h) => h.eventId === payload.eventId);
          if (!hm || payload.outcomeIdx < 0 || payload.outcomeIdx >= hm.nOutcomes) {
            return prev;
          }
          const elimMask = BigInt(hm.eliminatedMask || "0");
          if ((elimMask & (1n << BigInt(payload.outcomeIdx))) !== 0n) {
            return prev;
          }

          const probBps = Math.max(
            10,
            Math.min(9_990, hm.cachedProbBps[payload.outcomeIdx] ?? Math.floor(10_000 / hm.nOutcomes))
          );
          const effPriceBps = payload.isNo === 1 ? 10_000 - probBps : probBps;
          const grossMicro = (payload.qtyMicro * BigInt(effPriceBps)) / 10_000n;
          const feeMicro = (grossMicro * BigInt(hm.takerFeeBps ?? 20)) / 10_000n;
          computedUsdcDelta =
            payload.side === 1
              ? -(grossMicro + feeMicro)
              : grossMicro > feeMicro
                ? grossMicro - feeMicro
                : 0n;

          const poolTotal =
            hm.poolYesMicro.reduce((acc, v) => acc + BigInt(v || "0"), 0n) || 1_000_000_000n;
          const impactBps = Math.max(
            15,
            Math.min(800, Math.round(Number((payload.qtyMicro * 2_500n) / poolTotal)))
          );
          const bullishYes = (payload.side === 1) !== (payload.isNo === 1);
          const rawProbs = hm.cachedProbBps.map((p, i) => {
            if ((elimMask & (1n << BigInt(i))) !== 0n) return 0;
            if (i === payload.outcomeIdx) {
              return Math.max(10, Math.min(9_900, p + (bullishYes ? impactBps : -impactBps)));
            }
            return Math.max(10, p);
          });
          const probSum = rawProbs.reduce((a, b) => a + b, 0);
          const nextProbs =
            probSum > 0
              ? (() => {
                  const scaled = rawProbs.map((p) =>
                    p === 0 ? 0 : Math.max(1, Math.floor((p * 10_000) / probSum))
                  );
                  const firstActive = scaled.findIndex((p) => p > 0);
                  const rem = 10_000 - scaled.reduce((a, b) => a + b, 0);
                  if (firstActive >= 0 && rem !== 0) scaled[firstActive] += rem;
                  return scaled;
                })()
              : rawProbs;

          const nextPoolTotal =
            payload.side === 1
              ? poolTotal + grossMicro
              : poolTotal > grossMicro
                ? poolTotal - grossMicro
                : poolTotal;
          const nextPoolYes = nextProbs.map((p) =>
            ((nextPoolTotal * BigInt(p)) / 10_000n).toString()
          );
          const baseOutcomeVol = hm.outcomeVolumeMicro ?? Array(hm.nOutcomes).fill("0");
          const nextOutcomeVol = baseOutcomeVol.map((v, i) =>
            i === payload.outcomeIdx ? (BigInt(v || "0") + grossMicro).toString() : v
          );
          const nextHm: HyperSimplexMarketDto = {
            ...hm,
            cachedProbBps: nextProbs,
            poolYesMicro: nextPoolYes,
            outcomeVolumeMicro: nextOutcomeVol,
            totalVolumeMicroUsdc: (BigInt(hm.totalVolumeMicroUsdc || "0") + grossMicro).toString(),
            totalMintedMicroSets:
              payload.side === 1
                ? (BigInt(hm.totalMintedMicroSets || "0") + payload.qtyMicro).toString()
                : hm.totalMintedMicroSets,
          };
          const nextHyperMarkets = prev.hyperMarkets.map((h) =>
            h.eventId === hm.eventId ? nextHm : h
          );
          setHyperMarkets(nextHyperMarkets as unknown as HyperSimplexMarketSummary[]);

          const ownerPk =
            marginRef.current?.owner ??
            sessionMgrRef.current?.getSnapshot().pubkeyStr ??
            "7mV8pQ2rK5wY9zL4eJ3dH6tK1sV5uM8rP2nC4bX9fG3aZ";
          const existingPos = prev.hyperPositionDtos.find((p) => p.eventId === hm.eventId);
          const baseYes = existingPos
            ? [...existingPos.yesMicro]
            : Array.from({ length: hm.nOutcomes }, () => "0");
          while (baseYes.length < hm.nOutcomes) baseYes.push("0");

          if (payload.isNo === 0) {
            const cur = BigInt(baseYes[payload.outcomeIdx] || "0");
            baseYes[payload.outcomeIdx] = (
              payload.side === 1
                ? cur + payload.qtyMicro
                : cur > payload.qtyMicro
                  ? cur - payload.qtyMicro
                  : 0n
            ).toString();
          } else {
            for (let j = 0; j < hm.nOutcomes; j += 1) {
              if (j === payload.outcomeIdx || (elimMask & (1n << BigInt(j))) !== 0n) continue;
              const cur = BigInt(baseYes[j] || "0");
              baseYes[j] = (
                payload.side === 1
                  ? cur + payload.qtyMicro
                  : cur > payload.qtyMicro
                    ? cur - payload.qtyMicro
                    : 0n
              ).toString();
            }
          }

          let nextActiveMask = 0n;
          for (let i = 0; i < hm.nOutcomes; i += 1) {
            if (BigInt(baseYes[i] || "0") > 0n) nextActiveMask |= 1n << BigInt(i);
          }

          const updatedDto: HyperSimplexPositionDto = existingPos
            ? {
                ...existingPos,
                yesMicro: baseYes,
                activeMask: nextActiveMask.toString(),
              }
            : {
                pubkey: `HYPPOS${hm.eventId}9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1`,
                eventId: hm.eventId,
                owner: ownerPk,
                subaccountId: activeSubaccountRef.current,
                lpShares: "0",
                activeMask: nextActiveMask.toString(),
                lockedBidUsdcMicro: "0",
                openOrderCount: 0,
                yesMicro: baseYes,
                lockedYesMicro: Array(hm.nOutcomes).fill("0"),
              };
          const nextDtos = existingPos
            ? prev.hyperPositionDtos.map((p) => (p.eventId === hm.eventId ? updatedDto : p))
            : [...prev.hyperPositionDtos, updatedDto];
          const nextSummaries = rebuildOfflineHyperSummaries(
            nextHyperMarkets,
            nextDtos,
            prev.hyperPositions
          );
          return {
            ...prev,
            hyperMarkets: nextHyperMarkets,
            hyperPositionDtos: nextDtos,
            hyperPositions: nextSummaries,
          };
        });
        if (computedUsdcDelta !== 0n) {
          applyOfflineUsdcDelta(computedUsdcDelta);
        }
      }
    },
    [runTx, applyOfflineUsdcDelta, rebuildOfflineHyperSummaries]
  );

  const handleRedeemHyperSimplex = useCallback(
    async (eventId: number) => {
      const ok = await runTx(0x49, "0x49", `Redeem Hyper #${eventId}`, (tx, ctx, subId) => [
        tx.buildRedeemHyperSimplexTxIx(ctx, eventId, subId),
      ]);
      if (ok && offlineFallbackRef.current) {
        let payoutMicro = 0n;
        setExtrasState((prev) => {
          const hm = prev.hyperMarkets.find((h) => h.eventId === eventId);
          const pos = prev.hyperPositionDtos.find((p) => p.eventId === eventId);
          if (!hm || !pos) return prev;
          const elimMask = BigInt(hm.eliminatedMask || "0");
          const nextYes = [...pos.yesMicro];
          let mergedSets = 0n;

          if (hm.marketStatus === 4 && hm.winnerIdx < hm.nOutcomes) {
            payoutMicro = BigInt(nextYes[hm.winnerIdx] || "0");
            for (let i = 0; i < nextYes.length; i += 1) nextYes[i] = "0";
          } else if (hm.marketStatus === 4 && hm.winnerIdx === 255) {
            for (let i = 0; i < hm.nOutcomes; i += 1) {
              const q = BigInt(nextYes[i] || "0");
              payoutMicro += (q * BigInt(hm.cachedProbBps[i] ?? 0)) / 10_000n;
              nextYes[i] = "0";
            }
          } else {
            let minActive: bigint | null = null;
            for (let i = 0; i < hm.nOutcomes; i += 1) {
              if ((elimMask & (1n << BigInt(i))) !== 0n) {
                nextYes[i] = "0";
                continue;
              }
              const q = BigInt(nextYes[i] || "0");
              minActive = minActive === null ? q : q < minActive ? q : minActive;
            }
            if (minActive !== null && minActive > 0n) {
              mergedSets = minActive;
              payoutMicro = minActive;
              for (let i = 0; i < hm.nOutcomes; i += 1) {
                if ((elimMask & (1n << BigInt(i))) !== 0n) continue;
                const q = BigInt(nextYes[i] || "0");
                nextYes[i] = (q > minActive ? q - minActive : 0n).toString();
              }
            }
          }

          let nextActiveMask = 0n;
          for (let i = 0; i < hm.nOutcomes; i += 1) {
            if (BigInt(nextYes[i] || "0") > 0n) nextActiveMask |= 1n << BigInt(i);
          }
          const nextDtos = prev.hyperPositionDtos.map((p) =>
            p.eventId === eventId
              ? { ...p, yesMicro: nextYes, activeMask: nextActiveMask.toString() }
              : p
          );
          const nextHyperMarkets = prev.hyperMarkets.map((h) => {
            if (h.eventId !== eventId || mergedSets <= 0n) return h;
            const prevMinted = BigInt(h.totalMintedMicroSets || "0");
            return {
              ...h,
              totalMintedMicroSets: (prevMinted > mergedSets ? prevMinted - mergedSets : 0n).toString(),
            };
          });
          setHyperMarkets(nextHyperMarkets as unknown as HyperSimplexMarketSummary[]);
          const nextSummaries = rebuildOfflineHyperSummaries(
            nextHyperMarkets,
            nextDtos,
            prev.hyperPositions
          );
          return {
            ...prev,
            hyperMarkets: nextHyperMarkets,
            hyperPositionDtos: nextDtos,
            hyperPositions: nextSummaries,
          };
        });
        if (payoutMicro > 0n) {
          applyOfflineUsdcDelta(payoutMicro);
        }
      }
    },
    [runTx, applyOfflineUsdcDelta, rebuildOfflineHyperSummaries]
  );

  const handleManageHyperSimplexLp = useCallback(
    async (payload: HyperSimplexLpUiPayload) => {
      const ok = await runTx(
        0x34,
        "0x34",
        `${payload.isDeposit ? "Deposit" : "Withdraw"} Hyper LP #${payload.eventId}`,
        (tx, ctx, subId) => [
          tx.buildManageHyperSimplexLiquidityTxIx(ctx, {
            eventId: payload.eventId,
            isDeposit: payload.isDeposit,
            shareAmount: payload.shareAmount,
            subaccountId: subId,
          }),
        ]
      );
      if (ok && offlineFallbackRef.current) {
        let usdcDelta = 0n;
        setExtrasState((prev) => {
          const hm = prev.hyperMarkets.find((h) => h.eventId === payload.eventId);
          if (!hm) return prev;
          const existingPos = prev.hyperPositionDtos.find((p) => p.eventId === hm.eventId);
          const curUserLp = BigInt(existingPos?.lpShares || "0");
          const deltaShares = payload.isDeposit
            ? payload.shareAmount
            : payload.shareAmount <= curUserLp
              ? payload.shareAmount
              : curUserLp;
          if (deltaShares <= 0n) return prev;

          usdcDelta = payload.isDeposit ? -deltaShares : deltaShares;
          const curPoolLp = BigInt(hm.totalLpShares || "0");
          const nextPoolLp = payload.isDeposit
            ? curPoolLp + deltaShares
            : curPoolLp > deltaShares
              ? curPoolLp - deltaShares
              : 0n;
          const nextPoolYes = hm.poolYesMicro.map((raw, i) => {
            const cur = BigInt(raw || "0");
            const sharePart = (deltaShares * BigInt(hm.cachedProbBps[i] ?? 0)) / 10_000n;
            return (
              payload.isDeposit ? cur + sharePart : cur > sharePart ? cur - sharePart : 0n
            ).toString();
          });
          const nextHyperMarkets = prev.hyperMarkets.map((h) =>
            h.eventId === hm.eventId
              ? {
                  ...h,
                  totalLpShares: nextPoolLp.toString(),
                  poolYesMicro: nextPoolYes,
                }
              : h
          );
          setHyperMarkets(nextHyperMarkets as unknown as HyperSimplexMarketSummary[]);

          const ownerPk =
            marginRef.current?.owner ??
            sessionMgrRef.current?.getSnapshot().pubkeyStr ??
            "7mV8pQ2rK5wY9zL4eJ3dH6tK1sV5uM8rP2nC4bX9fG3aZ";
          const nextUserLp = (
            payload.isDeposit ? curUserLp + deltaShares : curUserLp - deltaShares
          ).toString();
          const nextDtos = existingPos
            ? prev.hyperPositionDtos.map((p) =>
                p.eventId === hm.eventId ? { ...p, lpShares: nextUserLp } : p
              )
            : [
                ...prev.hyperPositionDtos,
                {
                  pubkey: `HYPPOS${hm.eventId}9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1`,
                  eventId: hm.eventId,
                  owner: ownerPk,
                  subaccountId: activeSubaccountRef.current,
                  lpShares: nextUserLp,
                  activeMask: "0",
                  lockedBidUsdcMicro: "0",
                  openOrderCount: 0,
                  yesMicro: Array(hm.nOutcomes).fill("0"),
                  lockedYesMicro: Array(hm.nOutcomes).fill("0"),
                },
              ];
          return {
            ...prev,
            hyperMarkets: nextHyperMarkets,
            hyperPositionDtos: nextDtos,
          };
        });
        if (usdcDelta !== 0n) {
          applyOfflineUsdcDelta(usdcDelta);
        }
      }
    },
    [runTx, applyOfflineUsdcDelta]
  );

  const handleArmAtomicHedge = useCallback((linkedMarketId: number) => {
    setPreferredPartnerId(linkedMarketId);
    setPairToggleSeq((n) => n + 1);
  }, []);

  const runChaosScenario = useCallback(
    async (scenarioId: string): Promise<ChaosRunResultDto> => {
      if (!offlineFallbackRef.current) {
        const res = await api.runChaosScenario(scenarioId);
        if (res.result) {
          setExtrasState((prev) => ({
            ...prev,
            chaosResultsById: {
              ...prev.chaosResultsById,
              [scenarioId]: res.result!,
            },
          }));
          return res.result;
        }
        throw new Error(`Live gateway chaos scenario "${scenarioId}" did not return a result.`);
      }
      const simResult = runOfflineChaosScenario(scenarioId);
      setExtrasState((prev) => ({
        ...prev,
        chaosResultsById: {
          ...prev.chaosResultsById,
          [scenarioId]: simResult,
        },
      }));
      executeOfflineSimTx(0x19, simResult.opcodesExecuted[0] ?? "0x19", `Chaos: ${simResult.category}`);
      return simResult;
    },
    [api, executeOfflineSimTx]
  );

  const tradeOrSettleOptionSeries = useCallback(
    async (args: {
      seriesId: number;
      side: "buy" | "sell" | "settle";
      sizeLots: number;
    }): Promise<{ ok: boolean; message: string }> => {
      const subOp = args.side === "settle" ? 2 : 0;
      const isLong = args.side !== "sell";
      const notionalMicro = BigInt(Math.max(1, Math.round(args.sizeLots * 1_000_000)));
      const label =
        args.side === "settle"
          ? `Settle Option Series #${args.seriesId}`
          : `${args.side === "buy" ? "Buy" : "Sell"} ${args.sizeLots}x Option #${args.seriesId}`;
      const ok = await runTx(0x4c, "0x4C", label, (tx, ctx) => [
        tx.buildTradeOrSettleOptionSeriesTxIx(ctx, {
          seriesId: args.seriesId,
          subOp,
          isLong,
          notionalDeltaMicro: notionalMicro,
        }),
      ]);
      if (ok && offlineFallbackRef.current) {
        setExtrasState((prev) => ({
          ...prev,
          optionPositions: prev.optionPositions.map((p) => {
            if (p.seriesId !== args.seriesId) return p;
            if (args.side === "settle") return { ...p, qtyContracts: 0, unrealizedPnlUsd: 0 };
            const delta = args.side === "buy" ? args.sizeLots : -args.sizeLots;
            return { ...p, qtyContracts: Math.max(0, p.qtyContracts + delta) };
          }),
        }));
      }
      return {
        ok,
        message: ok ? `${label} executed` : `Failed to ${label}`,
      };
    },
    [runTx]
  );

  const markOrExpireOptionSeries = useCallback(
    async (args: {
      seriesId: number;
      spotUsd?: number;
    }): Promise<{ ok: boolean; message: string }> => {
      const label = `Mark Option Series #${args.seriesId}`;
      const spotQ64 =
        args.spotUsd !== undefined && Number.isFinite(args.spotUsd) && args.spotUsd > 0
          ? BigInt(Math.round(args.spotUsd * 1_000_000)) << 64n
          : 0n;
      const ok = await runTx(0x15, "0x15", label, (tx, ctx) => [
        tx.buildMarkOrExpireOptionSeriesTxIx(ctx, {
          seriesId: args.seriesId,
          action: 0,
          lazerSpotQ64Override: spotQ64,
        }),
      ]);
      if (ok && offlineFallbackRef.current && args.spotUsd !== undefined && args.spotUsd > 0) {
        const nextSpotMicro = String(Math.round(args.spotUsd * 1_000_000));
        setExtrasState((prev) => ({
          ...prev,
          optionSeries: prev.optionSeries.map((s) =>
            s.seriesId === args.seriesId ? { ...s, spotRefMicro: nextSpotMicro } : s
          ),
        }));
      }
      return {
        ok,
        message: ok ? `${label} synced` : `Failed to ${label}`,
      };
    },
    [runTx]
  );

  const resolveOrEliminateHyperSimplex = useCallback(
    async (args: {
      eventId?: number;
      marketId?: string | number;
      mode: number;
      outcomeIdx?: number;
      winningOutcomeIdx?: number;
    }): Promise<{ ok: boolean; message: string }> => {
      const eventId =
        typeof args.eventId === "number"
          ? args.eventId
          : typeof args.marketId === "number"
            ? args.marketId
            : Number(String(args.marketId ?? "").replace(/\D+/g, "")) || 1;
      const mode = Math.max(0, Math.min(5, Math.floor(args.mode))) as 0 | 1 | 2 | 3 | 4 | 5;
      const targetIdx = args.winningOutcomeIdx ?? args.outcomeIdx ?? 0;
      const modeNames: Record<number, string> = {
        0: "Pyth Resolve",
        1: "DCR Fast-Track",
        2: "Challenge",
        3: "Council Finalize",
        4: "Eliminate Outcome",
        5: "Emergency Void",
      };
      const label = `${modeNames[mode] ?? "Resolve"} Hyper #${eventId}`;
      const ok = await runTx(0x08, "0x08", label, (tx, ctx) => [
        tx.buildResolveOrEliminateHyperSimplexTxIx(ctx, {
          eventId,
          action: mode,
          mode,
          outcomeIdx: targetIdx,
        }),
      ]);
      if (ok && offlineFallbackRef.current) {
        const updateHm = (hm: HyperSimplexMarketDto): HyperSimplexMarketDto => {
          if (hm.eventId !== eventId) return hm;
          if (mode === 4) {
            if (targetIdx < 0 || targetIdx >= hm.nOutcomes) return hm;
            const nextMask = BigInt(hm.eliminatedMask || "0") | (1n << BigInt(targetIdx));
            const rawProbs = hm.cachedProbBps.map((p, i) =>
              (nextMask & (1n << BigInt(i))) !== 0n ? 0 : p
            );
            const sum = rawProbs.reduce((a, b) => a + b, 0);
            const nextProbs =
              sum > 0
                ? (() => {
                    const scaled = rawProbs.map((p) =>
                      p === 0 ? 0 : Math.floor((p * 10_000) / sum)
                    );
                    const firstActive = scaled.findIndex((p) => p > 0);
                    const rem = 10_000 - scaled.reduce((a, b) => a + b, 0);
                    if (firstActive >= 0 && rem !== 0) scaled[firstActive] += rem;
                    return scaled;
                  })()
                : rawProbs;
            return { ...hm, eliminatedMask: nextMask.toString(), cachedProbBps: nextProbs };
          }
          if (mode === 5) {
            return {
              ...hm,
              winnerIdx: 255,
              winningOutcome: 255,
              marketStatus: 4,
              status: 4,
              dcrState: 3,
            };
          }
          if (mode === 0 || mode === 3) {
            const win =
              targetIdx >= 0 && targetIdx < hm.nOutcomes ? targetIdx : 0;
            return {
              ...hm,
              winnerIdx: win,
              winningOutcome: win,
              marketStatus: 4,
              status: 4,
              dcrState: 3,
            };
          }
          if (mode === 1) {
            const win =
              targetIdx >= 0 && targetIdx < hm.nOutcomes ? targetIdx : 0;
            return { ...hm, winnerIdx: win, winningOutcome: win, dcrState: 1 };
          }
          return { ...hm, marketStatus: 3, status: 3, dcrState: 2 };
        };
        setExtrasState((prev) => {
          const nextHyperMarkets = prev.hyperMarkets.map(updateHm);
          setHyperMarkets(nextHyperMarkets as unknown as HyperSimplexMarketSummary[]);
          return {
            ...prev,
            hyperMarkets: nextHyperMarkets,
            hyperPositions: rebuildOfflineHyperSummaries(
              nextHyperMarkets,
              prev.hyperPositionDtos,
              prev.hyperPositions
            ),
          };
        });
      }
      return {
        ok,
        message: ok ? `${label} executed` : `Failed to ${label}`,
      };
    },
    [runTx, rebuildOfflineHyperSummaries]
  );

  const settleContingentPerp = useCallback(
    async (marketId: string | number): Promise<{ ok: boolean; message: string }> => {
      const numId =
        typeof marketId === "number"
          ? marketId
          : Number(String(marketId).replace(/\D+/g, "")) ||
            marketsRef.current.find((m) => m.symbol === String(marketId))?.marketId ||
            15;
      const mkt = marketsRef.current.find((m) => m.marketId === numId);
      const ok = await runTx(0x44, "0x44", `Settle contingent #${numId}`, (tx, ctx) => [
        tx.buildSettleContingentPerpTxIx(
          ctx,
          numId,
          mkt?.contingentEventMarketId ?? 5,
          mkt?.contingentTargetPerpMarketId ?? 1
        ),
      ]);
      return {
        ok,
        message: ok ? `Settled contingent perp #${numId}` : `Failed to settle contingent perp #${numId}`,
      };
    },
    [runTx]
  );

  const handleProofsSummary = useCallback((passed: number, total: number) => {
    setProofsPassedCount(passed);
    setProofsTotalCount(total);
  }, []);

  return {
    isOfflineFallback,
    extras: extrasState,
    hyperPositions: extrasState.hyperPositions,
    hyperPositionDtos: extrasState.hyperPositionDtos,
    optionSeries: extrasState.optionSeries,
    optionPositions: extrasState.optionPositions,
    collateralPledges: extrasState.collateralPledges,
    chaosScenarios: extrasState.chaosScenarios,
    chaosResultsById: extrasState.chaosResultsById,
    runChaosScenario,
    tradeOrSettleOptionSeries,
    markOrExpireOptionSeries,
    resolveOrEliminateHyperSimplex,
    settleContingentPerp,
    offlineDevnetProofs: extrasState.offlineDevnetProofs,
    watcherStatus: extrasState.watcherStatus,
    networkMode,
    networkConfig,
    programId: programIdStr,
    gatewayUrl: networkConfig.gatewayUrl,
    xrayMode,
    toggleXrayMode,
    inspectorOpen,
    setInspectorOpen,
    inspectorTab,
    setInspectorTab,
    openInspector,
    paletteOpen,
    setPaletteOpen,
    collateralOpen,
    setCollateralOpen,
    createStudioOpen,
    createStudioInitialTab,
    createStudioInitialType,
    openCreateStudio,
    closeCreateStudio,
    payoffOpen,
    togglePayoff: () => setPayoffOpen((prev) => !prev),
    pairToggleSeq,
    preferredPartnerId,
    statusNotice,
    clearStatusNotice: () => setStatusNotice(null),
    markets,
    decodedMarkets,
    globalConfig,
    demoAccounts,
    activeMarket,
    activeMarketId,
    setActiveMarketId,
    positionMarketIds,
    rawMarketBytes,
    rawSlabBytes,
    baseGlobalTick,
    rpiOrderCount,
    rpiOrderCountByMarket,
    side,
    setSide,
    priceInput,
    setPriceInput,
    simPreview,
    handleClearSimPreview,
    handleRequestSimulate,
    handleSelectBookPrice,
    scrubShockBps,
    scrubHealthBps,
    handleScrubChange,
    handleScrubRelease,
    session,
    walletSigner: sessionMgrRef.current?.getWalletSigner() ?? null,
    externalWallets,
    lastFaucetSolscanUrl,
    subaccounts,
    activeSubaccountId,
    setActiveSubaccountId,
    margin,
    decodedMargin,
    crossMarginTogetherMicro: crossMarginStats.togetherMicro,
    crossMarginSeparateMicro: crossMarginStats.separateMicro,
    crossMarginSavedMicro: crossMarginStats.savedMicro,
    estLiqPriceMicro,
    atRiskAccounts,
    ownOrders,
    lpPositions,
    fills,
    dcr,
    vaults,
    hyperMarkets,
    juniorTailVault,
    health,
    wsConnected,
    receipts,
    activityEvents,
    proofsPassedCount,
    proofsTotalCount,
    submitting,
    pendingSlot,
    rebalancingSimplex,
    faucetBusy,
    handleDisconnectWallet,
    handleDetectExternalWallets,
    handleConnectExternalWallet,
    handleFaucetTopUp,
    handleSubmitSingle,
    handleSubmitOrder: handleSubmitSingle,
    handleSubmitRange,
    handleSubmitAtomicPair,
    handleCancelOrder,
    handleCancelLevels,
    handleReduceOrderQty,
    handleRepriceOrder,
    handleReplaceQuotes,
    handleSubmitCollateral,
    handleRebalanceSimplex,
    handleLaunchMicroSlab,
    handleGetNextMarketId,
    handleRegisterMarketMetadata,
    handleGetWalletSolLamports,
    handleCreateMarket,
    handleCreateMarketComplete,
    handleManageMicroSlab,
    handleProvidePmAmmLp,
    handleFundVault,
    handleChallengeDcr,
    handleFinalizeDcr,
    handleLiquidateCollarStop,
    handlePartialLiquidate,
    handleRedeemOutcome,
    handleSettleContingentPerp,
    handleInitHyperSimplexMarket,
    handleInitCompactBinaryMarket,
    handleExecuteHyperSimplexTrade,
    handleRedeemHyperSimplex,
    handleManageHyperSimplexLp,
    handleArmAtomicHedge,
    handleProofsSummary,
  };
}

export type MeridianWorkspace = ReturnType<typeof useMeridianWorkspace>;

export interface MeridianExtrasContextValue extends MeridianExtrasSnapshot {
  runChaosScenario: (scenarioId: string) => Promise<ChaosRunResultDto>;
  tradeOrSettleOptionSeries: (args: {
    seriesId: number;
    side: "buy" | "sell" | "settle";
    sizeLots: number;
  }) => Promise<{ ok: boolean; message: string }>;
  markOrExpireOptionSeries: (args: {
    seriesId: number;
    spotUsd?: number;
  }) => Promise<{ ok: boolean; message: string }>;
  resolveOrEliminateHyperSimplex: (args: {
    eventId?: number;
    marketId?: string | number;
    mode: number;
    outcomeIdx?: number;
    winningOutcomeIdx?: number;
  }) => Promise<{ ok: boolean; message: string }>;
  settleContingentPerp: (marketId: string | number) => Promise<{ ok: boolean; message: string }>;
}

const DEFAULT_EXTRAS_SNAPSHOT = createOfflineWorkspaceSnapshot().extras;

const MeridianExtrasContext = createContext<MeridianExtrasContextValue>({
  ...DEFAULT_EXTRAS_SNAPSHOT,
  runChaosScenario: async (scenarioId: string) => runOfflineChaosScenario(scenarioId),
  tradeOrSettleOptionSeries: async (args) => ({
    ok: true,
    message: `Option Series #${args.seriesId} ${args.side} simulated`,
  }),
  markOrExpireOptionSeries: async (args) => ({
    ok: true,
    message: `Option Series #${args.seriesId} marked`,
  }),
  resolveOrEliminateHyperSimplex: async (args) => ({
    ok: true,
    message: `Hyper-Simplex #${args.eventId ?? args.marketId ?? 1} action ${args.mode} simulated`,
  }),
  settleContingentPerp: async (marketId) => ({
    ok: true,
    message: `Contingent Perp #${marketId} settled`,
  }),
});

export interface MeridianExtrasProviderProps {
  value: MeridianExtrasContextValue;
  children: React.ReactNode;
}

export const MeridianExtrasProvider: React.FC<MeridianExtrasProviderProps> = ({
  value,
  children,
}) => React.createElement(MeridianExtrasContext.Provider, { value }, children);

export function useMeridianExtras(): MeridianExtrasContextValue {
  return useContext(MeridianExtrasContext);
}

export type {
  ChaosRunResultDto,
  ChaosScenarioDto,
  HyperSimplexMarketDto,
  HyperSimplexPositionDto,
  MeridianExtrasSnapshot,
  OfflineCollateralPledgeSummary,
  OfflineHyperPositionSummary,
  OfflineOptionPositionSummary,
  OfflineWatcherStatus,
  OptionSeriesTelemetryDto,
};
