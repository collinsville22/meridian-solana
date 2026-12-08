import React, { Suspense, lazy, useMemo, useRef, useState } from "react";
import "../../styles/launch.css";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  Lock,
  Plus,
  ShieldAlert,
  Unlock,
} from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { getStage3GenesisSnapshot, useStage3State } from "../../engine/stage3Client";
import type { Stage3WalletSigner } from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import {
  formatCompactUsd,
  formatLots,
  formatUsd,
  parseDecimalToBigInt,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute } from "../../utils/routes";
import { AssetPairBadge, resolveLaunchAssetPair } from "../brand/AssetPairBadge";
import { EventEmblem } from "../brand/EventEmblem";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import { GraduationHud } from "./GraduationHud";
import {
  BID_STATUS_CANCELLED,
  BID_STATUS_CLAIMED,
  BID_STATUS_COMMITTED,
  BID_STATUS_CUSTODY_LOCKED,
  BID_STATUS_EARLY_EXITED_POL,
  BID_STATUS_REFUNDED,
  GENESIS_PHASE_ABORTED,
  GENESIS_PHASE_INIT,
  GENESIS_PHASE_P1_CHALLENGE,
  GENESIS_PHASE_P1_OPEN,
  GENESIS_PHASE_P2_CCA,
  GENESIS_PHASE_SETTLED,
  GENESIS_PHASE_TEE_FALLBACK_REVEAL,
  computeCancelPenaltyBps,
  computeDeterministicCommitHex,
  computeLivePolEarlySellQuote,
  computeProfitOnlyEarlySellPreview,
  computeUnrevealedCommittedCount,
  formatPhaseLabel,
  formatAuctionSubtitle,
  formatSlotsCountdown,
  formatTargetKindLabel,
  fromStage3GenesisDto,
  fromStage3ReceiptDto,
  getLaunchArtworkSrc,
  isVrfHazardActive,
  parseBigIntSafe,
  type GenesisAuctionView,
  type GenesisBidReceiptView,
  type GenesisPhaseCode,
} from "./launchData";

const LazyPerpsCandleChart = lazy(async () => {
  await import("../../styles/perps.css");
  const mod = await import("../perps/PerpsCandleChart");
  return { default: mod.PerpsCandleChart };
});

function formatLaunchSpotShort(usd: number): string {
  if (!(usd > 0) || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export interface FairGenesisArenaProps {
  auctionId?: string;
  markets?: readonly ExtendedMarketDto[];
  onSelectMarket?: (marketId: number) => void;
  xrayMode?: boolean;
  ownerPubkey?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  initialAuctions?: readonly GenesisAuctionView[];
  initialReceipts?: readonly GenesisBidReceiptView[];
  /** Optional deterministic phase override for preview/testing. */
  initialPhaseOverride?: GenesisPhaseCode;
}

const COMMIT_PRESETS = ["100", "500", "1000", "5000"] as const;
export const GENESIS_PREIMAGE_STORAGE_KEY = "meridian.genesis.bidPreimages.v1";
export const GENESIS_PENDING_PREIMAGE_STORAGE_KEY = "meridian.genesis.pendingBidPreimages.v1";

export interface StoredGenesisBidPreimage {
  auctionId: number;
  bidSeq: number;
  maxPriceMicro: string;
  escrowMicro: string;
  saltHex: string;
  createdAtMs: number;
  attemptId?: string;
  status?: "pending" | "confirmed" | "archived";
}

export function generateGenesisSaltHex(): string {
  const bytes = new Uint8Array(32);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 32; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function readPreimageListFromStorage(storageKey: string): StoredGenesisBidPreimage[] {
  if (typeof window === "undefined" || !window.localStorage) return [];
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is StoredGenesisBidPreimage =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as StoredGenesisBidPreimage).auctionId === "number" &&
        typeof (item as StoredGenesisBidPreimage).bidSeq === "number" &&
        typeof (item as StoredGenesisBidPreimage).saltHex === "string"
    );
  } catch {
    return [];
  }
}

function writePreimageListToStorage(
  storageKey: string,
  entries: readonly StoredGenesisBidPreimage[]
): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(entries));
  } catch {
    // Storage unavailable (private browsing / quota): still held in component backup state.
  }
}

export function loadStoredGenesisPreimages(): StoredGenesisBidPreimage[] {
  return readPreimageListFromStorage(GENESIS_PREIMAGE_STORAGE_KEY);
}

export function loadPendingGenesisPreimages(): StoredGenesisBidPreimage[] {
  return readPreimageListFromStorage(GENESIS_PENDING_PREIMAGE_STORAGE_KEY);
}

export function stagePendingGenesisPreimage(
  entry: StoredGenesisBidPreimage
): StoredGenesisBidPreimage[] {
  const prev = loadPendingGenesisPreimages();
  const staged: StoredGenesisBidPreimage = {
    ...entry,
    attemptId: entry.attemptId ?? `${entry.createdAtMs}-${entry.saltHex.slice(0, 8)}`,
    status: "pending",
  };
  const next = [staged, ...prev.filter((p) => p.saltHex !== staged.saltHex)].slice(0, 64);
  writePreimageListToStorage(GENESIS_PENDING_PREIMAGE_STORAGE_KEY, next);
  return next;
}

export function persistGenesisPreimage(
  entry: StoredGenesisBidPreimage
): StoredGenesisBidPreimage[] {
  const prev = loadStoredGenesisPreimages();
  const alreadyPresent = prev.some(
    (p) =>
      p.auctionId === entry.auctionId &&
      p.bidSeq === entry.bidSeq &&
      p.saltHex === entry.saltHex
  );
  const confirmed: StoredGenesisBidPreimage = {
    ...entry,
    status: "confirmed",
  };
  const next = alreadyPresent
    ? prev
    : [
        confirmed,
        ...prev.map((p) =>
          p.auctionId === entry.auctionId && p.bidSeq === entry.bidSeq
            ? { ...p, status: "archived" as const }
            : p
        ),
      ].slice(0, 128);
  writePreimageListToStorage(GENESIS_PREIMAGE_STORAGE_KEY, next);
  const pending = loadPendingGenesisPreimages().filter(
    (p) => p.saltHex !== entry.saltHex && (!entry.attemptId || p.attemptId !== entry.attemptId)
  );
  writePreimageListToStorage(GENESIS_PENDING_PREIMAGE_STORAGE_KEY, pending);
  return next;
}

export function computeClaimable0x90State(
  auction: Pick<
    GenesisAuctionView,
    | "phase"
    | "teeBondMicro"
    | "teeSlashed"
    | "treasuryUsdcMicro"
    | "allocatedSupplyLots"
    | "totalSupplyLots"
    | "polUsdcMicro"
    | "totalEscrowedUsdcMicro"
  >
): {
  canClaimBond: boolean;
  canClaimTreasury: boolean;
  canReclaimAborted: boolean;
  hasClaimable0x90: boolean;
} {
  const bondMicro = parseBigIntSafe(auction.teeBondMicro);
  const treasuryMicro = parseBigIntSafe(auction.treasuryUsdcMicro);
  const allocatedSupplyLots = parseBigIntSafe(auction.allocatedSupplyLots);
  const totalSupplyLots = parseBigIntSafe(auction.totalSupplyLots);
  const polUsdcMicro = parseBigIntSafe(auction.polUsdcMicro);
  const totalEscrowedUsdcMicro = parseBigIntSafe(auction.totalEscrowedUsdcMicro);
  const canClaimBond = bondMicro > 0n && !auction.teeSlashed;
  const canClaimTreasury = auction.phase === GENESIS_PHASE_SETTLED && treasuryMicro > 0n;
  const canReclaimAborted =
    auction.phase === GENESIS_PHASE_ABORTED &&
    allocatedSupplyLots === 0n &&
    (totalSupplyLots > 0n || (polUsdcMicro > 0n && totalEscrowedUsdcMicro === 0n));
  return {
    canClaimBond,
    canClaimTreasury,
    canReclaimAborted,
    hasClaimable0x90: canClaimBond || canClaimTreasury || canReclaimAborted,
  };
}

type LaunchSheetAction =
  | { kind: "commit" }
  | { kind: "cancel"; receipt: GenesisBidReceiptView }
  | { kind: "reveal"; receipt: GenesisBidReceiptView }
  | { kind: "earlySell"; receipt: GenesisBidReceiptView }
  | { kind: "claimVested"; receipt: GenesisBidReceiptView }
  | { kind: "abortRefund"; receipt: GenesisBidReceiptView }
  | { kind: "disposeUnrevealed" }
  | { kind: "challengeTee" }
  | { kind: "claimBond" };

export const FairGenesisArena: React.FC<FairGenesisArenaProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    const path = props.auctionId ? `/launch/${props.auctionId}` : "/launch";
    return (
      <Router ssrPath={path}>
        <FairGenesisArenaInner {...props} />
      </Router>
    );
  }
  return <FairGenesisArenaInner {...props} />;
};

const FairGenesisArenaInner: React.FC<FairGenesisArenaProps> = ({
  auctionId,
  markets = [],
  onSelectMarket,
  xrayMode = false,
  ownerPubkey,
  gatewayUrl,
  walletSigner,
  initialAuctions,
  initialReceipts,
  initialPhaseOverride,
}) => {
  const [, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const availablePerps = useMemo(() => {
    const perps = markets.filter((m) => isPerpsMarket(m));
    return [...perps].sort((a, b) => {
      const rank = (sym: string) => {
        const u = sym.toUpperCase();
        if (u === "SOL-PERP") return 0;
        if (u === "BTC-PERP") return 1;
        if (u.includes("ETH")) return 2;
        if (u === "MEME-PERP") return 3;
        return 10;
      };
      return rank(a.symbol) - rank(b.symbol) || a.marketId - b.marketId;
    });
  }, [markets]);

  const [selectedPerpMarketId, setSelectedPerpMarketId] = useState<number | null>(null);
  const [arenaChartMode, setArenaChartMode] = useState<"curve" | "live">("curve");

  const connectedPerp = useMemo(() => {
    if (selectedPerpMarketId !== null) {
      const matched = availablePerps.find((m) => m.marketId === selectedPerpMarketId);
      if (matched) return matched;
    }
    return (
      availablePerps.find((m) => m.symbol.toUpperCase() === "SOL-PERP") ??
      availablePerps[0] ??
      null
    );
  }, [availablePerps, selectedPerpMarketId]);

  const connectedPerpChangeBps = connectedPerp?.change24hBps ?? 0;
  const connectedPerpRoute = connectedPerp ? marketToRoute(connectedPerp) : "/perps/sol-perp";

  const stage3 = useStage3State(ownerPubkey, gatewayUrl, walletSigner);
  const [localAuctionOverrides, setLocalAuctionOverrides] = useState<
    Record<number, GenesisAuctionView>
  >({});
  const [localReceipts, setLocalReceipts] = useState<GenesisBidReceiptView[] | null>(() =>
    initialReceipts ? [...initialReceipts] : null
  );

  const auctions = useMemo<GenesisAuctionView[]>(() => {
    const base = initialAuctions
      ? [...initialAuctions]
      : stage3.genesis.auctions.map(fromStage3GenesisDto);
    return base.map((a) => localAuctionOverrides[a.auctionId] ?? a);
  }, [initialAuctions, stage3.genesis.auctions, localAuctionOverrides]);

  const receipts = useMemo<GenesisBidReceiptView[]>(() => {
    if (localReceipts) return localReceipts;
    return stage3.genesis.receipts.map(fromStage3ReceiptDto);
  }, [localReceipts, stage3.genesis.receipts]);

  const liveGateway = stage3.source === "gateway";

  const activeAuction = useMemo(() => {
    if (auctionId) {
      const bySlug = auctions.find(
        (a) =>
          a.id === auctionId ||
          String(a.auctionId) === auctionId ||
          a.symbol.toLowerCase() === auctionId.toLowerCase()
      );
      if (bySlug) return bySlug;
    }
    return auctions[0]!;
  }, [auctions, auctionId]);

  const effectiveAuction = useMemo<GenesisAuctionView>(() => {
    if (initialPhaseOverride === undefined) return activeAuction;
    const base = { ...activeAuction, phase: initialPhaseOverride };
    if (initialPhaseOverride === GENESIS_PHASE_INIT) {
      base.currentSlot = Math.max(0, base.startSlot - 10);
    } else if (initialPhaseOverride === GENESIS_PHASE_P1_OPEN) {
      base.currentSlot = Math.max(base.wMinSlot + 12, base.currentSlot);
    } else if (initialPhaseOverride === GENESIS_PHASE_P1_CHALLENGE) {
      base.p1CloseSlot = base.wMinSlot + 24;
      base.challengeEndSlot = base.p1CloseSlot + 50;
      base.currentSlot = base.p1CloseSlot + 18;
    } else if (
      initialPhaseOverride === GENESIS_PHASE_P2_CCA ||
      initialPhaseOverride === GENESIS_PHASE_TEE_FALLBACK_REVEAL
    ) {
      base.currentSlot = base.challengeEndSlot + 140;
      base.currentP2Epoch = Math.max(8, base.currentP2Epoch);
    } else if (initialPhaseOverride === GENESIS_PHASE_SETTLED) {
      base.currentSlot = base.p2RevealEndSlot + 120;
      base.currentP2Epoch = 20;
    } else if (initialPhaseOverride === GENESIS_PHASE_ABORTED) {
      base.currentSlot = base.p2EndSlot + 10;
      base.p1QuorumMet = false;
    }
    return base;
  }, [activeAuction, initialPhaseOverride]);

  const [commitAmountStr, setCommitAmountStr] = useState("500");
  const [maxPriceMult, setMaxPriceMult] = useState<"fair" | "plus25" | "market">("plus25");
  const [bidDetailsOpen, setBidDetailsOpen] = useState(false);
  const [showCancelPreview, setShowCancelPreview] = useState(false);
  const [earlyExitSpotMultPct, setEarlyExitSpotMultPct] = useState<number>(135);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [unrevealedDisposed, setUnrevealedDisposed] = useState(false);
  const [teeBondClaimed, setTeeBondClaimed] = useState(false);
  const [savedPreimages, setSavedPreimages] = useState<StoredGenesisBidPreimage[]>(() =>
    loadStoredGenesisPreimages()
  );
  const [pendingPreimages, setPendingPreimages] = useState<StoredGenesisBidPreimage[]>(() =>
    loadPendingGenesisPreimages()
  );
  const [copiedPreimageKey, setCopiedPreimageKey] = useState<string | null>(null);
  const [sheetAction, setSheetAction] = useState<LaunchSheetAction | null>(null);
  const [teeChallengeMode, setTeeChallengeMode] = useState<0 | 1>(0);
  const commitInFlightRef = useRef(false);

  const auctionPreimages = useMemo(
    () => savedPreimages.filter((p) => p.auctionId === effectiveAuction.auctionId),
    [savedPreimages, effectiveAuction.auctionId]
  );

  const auctionPendingPreimages = useMemo(
    () => pendingPreimages.filter((p) => p.auctionId === effectiveAuction.auctionId),
    [pendingPreimages, effectiveAuction.auctionId]
  );

  const auctionReceipts = useMemo(
    () => receipts.filter((r) => r.auctionId === effectiveAuction.auctionId),
    [receipts, effectiveAuction.auctionId]
  );

  const floorMicro = parseBigIntSafe(effectiveAuction.anchorFloorPriceMicro, 1_000_000n);
  const maxPriceMicro = useMemo(() => {
    if (maxPriceMult === "fair") return floorMicro;
    if (maxPriceMult === "plus25") return (floorMicro * 12_500n) / 10_000n;
    return (floorMicro * 16_000n) / 10_000n;
  }, [floorMicro, maxPriceMult]);

  const parsedCommitMicro = parseDecimalToBigInt(commitAmountStr, 6) ?? 0n;
  const escrowedMicro = parseBigIntSafe(effectiveAuction.totalEscrowedUsdcMicro);
  const quorumMicro = parseBigIntSafe(effectiveAuction.organicQuorumMicro, 1n);
  const quorumPct = Math.min(
    100,
    Math.round((Number(escrowedMicro) / Math.max(1, Number(quorumMicro))) * 100)
  );
  const vrfHazard = isVrfHazardActive(effectiveAuction);
  const cancelInfo = computeCancelPenaltyBps(
    effectiveAuction.currentSlot,
    effectiveAuction.startSlot,
    effectiveAuction.wMinSlot
  );
  const unrevealedCount = unrevealedDisposed
    ? 0
    : computeUnrevealedCommittedCount(
        effectiveAuction.bidCount,
        effectiveAuction.cancelledCount,
        effectiveAuction.revealedCount
      );
  const rootBidParityOk = effectiveAuction.rootBidCount === effectiveAuction.bidCount;

  const entryPriceMicro = useMemo(() => {
    const lockReceipt = auctionReceipts.find((r) => parseBigIntSafe(r.entryPriceMicro) > 0n);
    if (lockReceipt) return parseBigIntSafe(lockReceipt.entryPriceMicro);
    const p1Px = parseBigIntSafe(effectiveAuction.lastClearingPriceMicro, floorMicro);
    return p1Px > 0n ? p1Px : floorMicro;
  }, [auctionReceipts, effectiveAuction.lastClearingPriceMicro, floorMicro]);

  const simulatedSpotPriceMicro =
    (entryPriceMicro * BigInt(Math.max(40, Math.min(260, earlyExitSpotMultPct)))) / 100n;

  const lockedReceipt = auctionReceipts.find(
    (r) => r.status === BID_STATUS_CUSTODY_LOCKED && parseBigIntSafe(r.allocatedLots) > 0n
  );
  const previewLots = lockedReceipt ? parseBigIntSafe(lockedReceipt.allocatedLots) : 1_000_000_000n;
  const earlySellPreview = useMemo(
    () =>
      computeProfitOnlyEarlySellPreview({
        lotsToSell: previewLots,
        spotPriceMicro: simulatedSpotPriceMicro,
        entryPriceMicro,
        p2FeeBps: effectiveAuction.p2FeeBps,
        skimTier1Bps: effectiveAuction.skimTier1Bps,
        skimTier2Bps: effectiveAuction.skimTier2Bps,
      }),
    [previewLots, simulatedSpotPriceMicro, entryPriceMicro, effectiveAuction]
  );

  const vestProgressPct = useMemo(() => {
    const start = effectiveAuction.p2EndSlot;
    const end = Math.max(start + 1, effectiveAuction.vestEndSlot);
    if (effectiveAuction.currentSlot <= start) return 0;
    if (effectiveAuction.currentSlot >= end) return 100;
    return Math.round(((effectiveAuction.currentSlot - start) / (end - start)) * 100);
  }, [effectiveAuction]);

  const updateAuction = (fn: (prev: GenesisAuctionView) => GenesisAuctionView) => {
    setLocalAuctionOverrides((prev) => ({
      ...prev,
      [effectiveAuction.auctionId]: fn(prev[effectiveAuction.auctionId] ?? activeAuction),
    }));
  };

  const handleCommitBid = async () => {
    if (
      stage3.submitting ||
      commitInFlightRef.current ||
      parsedCommitMicro <= 0n ||
      effectiveAuction.phase !== GENESIS_PHASE_P1_OPEN
    ) {
      return;
    }
    commitInFlightRef.current = true;
    try {
      let nextSeq = effectiveAuction.bidCount;
      if (liveGateway) {
        const freshGenesis = await getStage3GenesisSnapshot({
          baseUrl: gatewayUrl,
          ownerPubkey,
        });
        const freshAuction = freshGenesis.auctions.find(
          (a) => a.auctionId === effectiveAuction.auctionId
        );
        if (freshAuction) {
          nextSeq = freshAuction.bidCount;
        }
      }
      const saltHex = generateGenesisSaltHex();
      const createdAtMs = Date.now();
      const preimageEntry: StoredGenesisBidPreimage = {
        auctionId: effectiveAuction.auctionId,
        bidSeq: nextSeq,
        maxPriceMicro: maxPriceMicro.toString(),
        escrowMicro: parsedCommitMicro.toString(),
        saltHex,
        createdAtMs,
        attemptId: `${createdAtMs}-${saltHex.slice(0, 8)}`,
        status: "pending",
      };
      setPendingPreimages(stagePendingGenesisPreimage(preimageEntry));

      const res = await stage3.submitAction({
        kind: "commitGenesisBid",
        auctionId: effectiveAuction.auctionId,
        bidSeq: nextSeq,
        amountRaw: parsedCommitMicro.toString(),
        maxPriceMicro: maxPriceMicro.toString(),
        saltHex,
      });
      if (!res.ok) {
        setActionNotice(res.errorMsg ?? res.summary);
        return;
      }
      setSavedPreimages(persistGenesisPreimage({ ...preimageEntry, status: "confirmed" }));
      setPendingPreimages(loadPendingGenesisPreimages());
      if (!liveGateway || initialAuctions || initialReceipts) {
        const commitHex = computeDeterministicCommitHex(
          effectiveAuction.auctionId,
          nextSeq,
          parsedCommitMicro,
          maxPriceMicro
        );
        const newReceipt: GenesisBidReceiptView = {
          pubkey: `GBR${effectiveAuction.auctionId}${nextSeq}`.padEnd(44, "1"),
          auctionId: effectiveAuction.auctionId,
          bidSeq: nextSeq,
          bidder: ownerPubkey || "YourWallet1111111111111111111111111111111",
          bidCommitHex: commitHex,
          escrowUsdcMicro: parsedCommitMicro.toString(),
          maxPriceMicro: maxPriceMicro.toString(),
          allocatedLots: "0",
          entryPriceMicro: "0",
          refundUsdcMicro: "0",
          commitSlot: effectiveAuction.currentSlot,
          bucketIdx: maxPriceMult === "fair" ? 0 : maxPriceMult === "plus25" ? 9 : 19,
          status: BID_STATUS_COMMITTED,
          phaseFilled: 0,
        };
        setLocalReceipts((prev) => [newReceipt, ...(prev ?? receipts)]);
        updateAuction((prev) => {
          const nextEscrow = (
            parseBigIntSafe(prev.totalEscrowedUsdcMicro) + parsedCommitMicro
          ).toString();
          return {
            ...prev,
            bidCount: prev.bidCount + 1,
            rootBidCount: prev.rootBidCount + 1,
            totalEscrowedUsdcMicro: nextEscrow,
            rootTotalEscrowMicro: nextEscrow,
          };
        });
      }
      setActionNotice(
        isXray
          ? `Committed ${formatUsd(parsedCommitMicro)} blind bid (#${nextSeq}) via 0x89 CommitGenesisBid.`
          : `Sealed bid #${nextSeq} submitted (${formatUsd(parsedCommitMicro)}).`
      );
      setSheetAction(null);
    } finally {
      commitInFlightRef.current = false;
    }
  };

  const handleCancelBid = async (receipt: GenesisBidReceiptView) => {
    const escrow = parseBigIntSafe(receipt.escrowUsdcMicro);
    if (escrow <= 0n) return;
    const res = await stage3.submitAction({
      kind: "cancelGenesisBid",
      auctionId: receipt.auctionId,
      bidSeq: receipt.bidSeq,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    const penaltyBps =
      effectiveAuction.phase === GENESIS_PHASE_SETTLED ? 1_000 : cancelInfo.penaltyBps;
    const penaltyMicro = (escrow * BigInt(penaltyBps) + 9_999n) / 10_000n;
    const refundMicro = escrow - penaltyMicro;
    if (!liveGateway || initialAuctions || initialReceipts) {
      setLocalReceipts((prev) =>
        (prev ?? receipts).map((r) =>
          r.auctionId === receipt.auctionId && r.bidSeq === receipt.bidSeq
            ? {
                ...r,
                escrowUsdcMicro: "0",
                refundUsdcMicro: refundMicro.toString(),
                status:
                  effectiveAuction.phase === GENESIS_PHASE_SETTLED
                    ? BID_STATUS_REFUNDED
                    : BID_STATUS_CANCELLED,
              }
            : r
        )
      );
      updateAuction((prev) => {
        const nextEscrow = parseBigIntSafe(prev.totalEscrowedUsdcMicro) - escrow;
        return {
          ...prev,
          cancelledCount: prev.cancelledCount + 1,
          totalEscrowedUsdcMicro: (nextEscrow > 0n ? nextEscrow : 0n).toString(),
          polUsdcMicro: (parseBigIntSafe(prev.polUsdcMicro) + penaltyMicro).toString(),
        };
      });
    }
    setActionNotice(
      isXray
        ? `Cancelled bid #${receipt.bidSeq} (0x8A): refunded ${formatUsd(refundMicro)}, ${formatUsd(
            penaltyMicro
          )} routed to POL.`
        : `Bid #${receipt.bidSeq} canceled: refunded ${formatUsd(refundMicro)}, ${formatUsd(
            penaltyMicro
          )} routed to liquidity pool.`
    );
    setSheetAction(null);
  };

  const handleRevealBid = async (receipt: GenesisBidReceiptView) => {
    const stored = auctionPreimages.find((p) => p.bidSeq === receipt.bidSeq);
    const res = await stage3.submitAction({
      kind: "revealGenesisBid",
      auctionId: receipt.auctionId,
      bidSeq: receipt.bidSeq,
      bidderPubkey: receipt.bidder,
      maxPriceMicro: stored?.maxPriceMicro ?? receipt.maxPriceMicro,
      saltHex: stored?.saltHex,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (!liveGateway || initialAuctions || initialReceipts) {
      const clearPx = parseBigIntSafe(effectiveAuction.lastClearingPriceMicro, floorMicro);
      const escrow = parseBigIntSafe(receipt.escrowUsdcMicro);
      const lots = clearPx > 0n ? (escrow * 1_000_000n) / clearPx : 0n;
      setLocalReceipts((prev) =>
        (prev ?? receipts).map((r) =>
          r.auctionId === receipt.auctionId && r.bidSeq === receipt.bidSeq
            ? {
                ...r,
                status: BID_STATUS_CUSTODY_LOCKED,
                allocatedLots: lots.toString(),
                entryPriceMicro: clearPx.toString(),
              }
            : r
        )
      );
      updateAuction((prev) => ({
        ...prev,
        revealedCount: prev.revealedCount + 1,
      }));
    }
    setActionNotice(
      isXray
        ? `Revealed & cleared bid #${receipt.bidSeq} via 0x8D RevealAndClearGenesisBatch.`
        : `Batch revealed & cleared for bid #${receipt.bidSeq}.`
    );
    setSheetAction(null);
  };

  const handleChallengeTee = async () => {
    const targetReceipt = auctionReceipts[0];
    const res = await stage3.submitAction({
      kind: "challengeTeeSettlement",
      auctionId: effectiveAuction.auctionId,
      bidSeq: targetReceipt?.bidSeq ?? 0,
      bidderPubkey: targetReceipt?.bidder,
      claimedBucketIdx: targetReceipt?.bucketIdx ?? 0,
      claimedEscrowMicro: targetReceipt?.escrowUsdcMicro ?? "0",
      leafIndex: 0,
      challengeMode: teeChallengeMode,
    });
    setActionNotice(
      res.ok
        ? res.summary ||
            (isXray
              ? `Verified Sum-Tree inclusion proof (0x8C ChallengeTeeSettlement): root_bid_count == bid_count (${effectiveAuction.rootBidCount}), 0 omissions.`
              : `Settlement verified: ${effectiveAuction.rootBidCount} committed bids matched with 0 omissions.`)
        : res.errorMsg ?? res.summary
    );
    setSheetAction(null);
  };

  const handleDisposeUnrevealed = async () => {
    const unrevealedPairs = auctionReceipts
      .filter((r) => r.status === BID_STATUS_COMMITTED)
      .map((r) => ({
        bidderPubkey: r.bidder,
        bidSeq: r.bidSeq,
        maxPriceMicro: r.maxPriceMicro || r.entryPriceMicro,
      }));
    const res = await stage3.submitAction({
      kind: "disposeUnrevealedGenesisBids",
      auctionId: effectiveAuction.auctionId,
      bidPairs: unrevealedPairs,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    setUnrevealedDisposed(true);
    if (!liveGateway || initialAuctions || initialReceipts) {
      updateAuction((prev) => ({
        ...prev,
        cancelledCount: prev.bidCount - prev.revealedCount,
      }));
    }
    setActionNotice(
      res.summary ||
        (isXray
          ? "Settled unrevealed bids disposed via 0x8D (finalize_epoch = 0xFE); 10% non-reveal penalty routed to POL."
          : "Unrevealed bids settled; 10% non-reveal penalty routed to liquidity pool.")
    );
    setSheetAction(null);
  };

  const { canClaimBond, canClaimTreasury, canReclaimAborted, hasClaimable0x90 } =
    computeClaimable0x90State(effectiveAuction);

  const handleClaimTeeBond = async () => {
    if (!hasClaimable0x90) return;
    const bond = parseBigIntSafe(effectiveAuction.teeBondMicro);
    const res = await stage3.submitAction({
      kind: "claimTeeBond",
      auctionId: effectiveAuction.auctionId,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (canClaimBond) {
      setTeeBondClaimed(true);
    }
    if (!liveGateway || initialAuctions || initialReceipts) {
      updateAuction((prev) => ({
        ...prev,
        teeBondMicro: canClaimBond ? "0" : prev.teeBondMicro,
        treasuryUsdcMicro: canClaimTreasury ? "0" : prev.treasuryUsdcMicro,
        totalSupplyLots:
          canReclaimAborted && parseBigIntSafe(prev.allocatedSupplyLots) === 0n
            ? "0"
            : prev.totalSupplyLots,
        polUsdcMicro:
          canReclaimAborted && parseBigIntSafe(prev.totalEscrowedUsdcMicro) === 0n
            ? "0"
            : prev.polUsdcMicro,
      }));
    }
    const fallbackSummary = isXray
      ? canClaimBond
        ? `Unslashed TEE bond (${formatUsd(bond, false, 0)}) claimed via 0x90 ClaimTeeBond.`
        : canClaimTreasury
          ? `Settled treasury (${formatUsd(
              parseBigIntSafe(effectiveAuction.treasuryUsdcMicro),
              false,
              0
            )}) claimed via 0x90 ClaimTeeBond.`
          : "Aborted auction supply / POL reclaimed via 0x90 ClaimTeeBond."
      : canClaimBond
        ? `TEE bond (${formatUsd(bond, false, 0)}) claimed.`
        : canClaimTreasury
          ? `Settled treasury (${formatUsd(
              parseBigIntSafe(effectiveAuction.treasuryUsdcMicro),
              false,
              0
            )}) claimed.`
          : "Aborted auction supply & pool liquidity reclaimed.";
    setActionNotice(res.summary || fallbackSummary);
    setSheetAction(null);
  };

  const handleEarlySell = async (receipt: GenesisBidReceiptView) => {
    const lotsToSell = parseBigIntSafe(receipt.allocatedLots);
    const liveQuote = computeLivePolEarlySellQuote({
      lotsToSell,
      entryPriceMicro: parseBigIntSafe(receipt.entryPriceMicro, entryPriceMicro),
      polUsdcMicro: parseBigIntSafe(effectiveAuction.polUsdcMicro),
      polTokenLots: parseBigIntSafe(effectiveAuction.polTokenLots),
      p2FeeBps: effectiveAuction.p2FeeBps,
      skimTier1Bps: effectiveAuction.skimTier1Bps,
      skimTier2Bps: effectiveAuction.skimTier2Bps,
      fixtureScaledLots:
        (!liveGateway || Boolean(initialAuctions) || Boolean(initialReceipts)) &&
        parseBigIntSafe(effectiveAuction.polTokenLots) >= 1_000_000_000n,
    });
    const minOut = (liveQuote.netPayoutMicro * 9_900n) / 10_000n;
    const res = await stage3.submitAction({
      kind: "earlySellGenesis",
      auctionId: receipt.auctionId,
      bidSeq: receipt.bidSeq,
      amountRaw: receipt.allocatedLots,
      minUsdcOutMicro: minOut.toString(),
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (!liveGateway || initialAuctions || initialReceipts) {
      setLocalReceipts((prev) =>
        (prev ?? receipts).map((r) =>
          r.auctionId === receipt.auctionId && r.bidSeq === receipt.bidSeq
            ? {
                ...r,
                allocatedLots: "0",
                status: BID_STATUS_EARLY_EXITED_POL,
              }
            : r
        )
      );
      updateAuction((prev) => ({
        ...prev,
        polUsdcMicro: (
          parseBigIntSafe(prev.polUsdcMicro) +
          liveQuote.feeUsdcMicro +
          liveQuote.profitSkimMicro
        ).toString(),
      }));
    }
    setActionNotice(
      isXray
        ? `Executed 0x8E EarlySellGenesisAllocation: net ${formatUsd(liveQuote.netPayoutMicro)} USDC (${
            liveQuote.isStopLoss
              ? "0% stop-loss tax"
              : `${formatUsd(liveQuote.profitSkimMicro)} profit skim to POL`
          }).`
        : `Early sell executed: net ${formatUsd(liveQuote.netPayoutMicro)} USDC (${
            liveQuote.isStopLoss
              ? "0% stop-loss tax"
              : `${formatUsd(liveQuote.profitSkimMicro)} profit skim to pool`
          }).`
    );
    setSheetAction(null);
  };

  const handleClaimVested = async (receipt: GenesisBidReceiptView) => {
    const lots = parseBigIntSafe(receipt.allocatedLots);
    const res = await stage3.submitAction({
      kind: "claimVestedGenesis",
      auctionId: receipt.auctionId,
      bidSeq: receipt.bidSeq,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (!liveGateway || initialAuctions || initialReceipts) {
      setLocalReceipts((prev) =>
        (prev ?? receipts).map((r) =>
          r.auctionId === receipt.auctionId && r.bidSeq === receipt.bidSeq
            ? {
                ...r,
                allocatedLots: "0",
                status: BID_STATUS_CLAIMED,
              }
            : r
        )
      );
    }
    setActionNotice(
      isXray
        ? `Claimed ${formatLots(lots)} Classic SPL tokens via 0x8F ClaimVestedGenesisTokens (0% tax).`
        : `Claimed ${formatLots(lots)} vested tokens (0% exit tax).`
    );
    setSheetAction(null);
  };

  const handleAbortRefundBid = async (receipt: GenesisBidReceiptView) => {
    const res = await stage3.submitAction({
      kind: "abortRefundGenesisBid",
      auctionId: receipt.auctionId,
      bidSeq: receipt.bidSeq,
      bidderPubkey: receipt.bidder,
      maxPriceMicro: receipt.maxPriceMicro || receipt.entryPriceMicro,
    });
    if (!res.ok) {
      setActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (!liveGateway || initialAuctions || initialReceipts) {
      setLocalReceipts((prev) =>
        (prev ?? receipts).map((r) =>
          r.auctionId === receipt.auctionId && r.bidSeq === receipt.bidSeq
            ? {
                ...r,
                refundUsdcMicro: (
                  parseBigIntSafe(r.refundUsdcMicro) + parseBigIntSafe(r.escrowUsdcMicro)
                ).toString(),
                escrowUsdcMicro: "0",
                status: BID_STATUS_REFUNDED,
              }
            : r
        )
      );
    }
    setActionNotice(
      isXray
        ? `100% Quorum-Unmet Refund processed for Bid #${receipt.bidSeq} via 0x8D (0xFF).`
        : `100% refund processed for bid #${receipt.bidSeq}.`
    );
    setSheetAction(null);
  };

  const switchSimulationPhase = (phase: GenesisPhaseCode, triggerHazard = false) => {
    updateAuction((prev) => {
      if (phase === GENESIS_PHASE_INIT) {
        return { ...prev, phase, currentSlot: Math.max(0, prev.startSlot - 10) };
      }
      if (phase === GENESIS_PHASE_P1_OPEN) {
        return {
          ...prev,
          phase,
          currentSlot: triggerHazard ? prev.wMinSlot + 14 : prev.startSlot + 42,
        };
      }
      if (phase === GENESIS_PHASE_P1_CHALLENGE) {
        const p1Close = prev.wMinSlot + 18;
        return {
          ...prev,
          phase,
          p1CloseSlot: p1Close,
          challengeEndSlot: p1Close + 50,
          currentSlot: p1Close + 16,
        };
      }
      if (phase === GENESIS_PHASE_P2_CCA || phase === GENESIS_PHASE_TEE_FALLBACK_REVEAL) {
        return {
          ...prev,
          phase,
          currentSlot: prev.challengeEndSlot + 120,
          currentP2Epoch: Math.max(10, prev.currentP2Epoch),
        };
      }
      if (phase === GENESIS_PHASE_SETTLED) {
        return {
          ...prev,
          phase,
          currentSlot: prev.p2RevealEndSlot + 120,
          currentP2Epoch: 20,
        };
      }
      return {
        ...prev,
        phase,
        p1QuorumMet: false,
        currentSlot: prev.p2EndSlot + 15,
      };
    });
  };

  const act1Done = effectiveAuction.phase >= GENESIS_PHASE_P2_CCA;
  const act2Done = effectiveAuction.phase >= GENESIS_PHASE_SETTLED;
  const vrfSizeBytes = effectiveAuction.vrfPayloadSizeBytes ?? 176;
  const belowFloorMicro = parseBigIntSafe(effectiveAuction.belowFloorEscrowMicro);
  const polReserveLots = parseBigIntSafe(
    effectiveAuction.polReserveLots ?? effectiveAuction.polTokenLots
  );
  const treasuryMicro = parseBigIntSafe(effectiveAuction.treasuryUsdcMicro);

  const demandBuckets = useMemo(() => {
    const raw =
      effectiveAuction.priceHistogramUsdc && effectiveAuction.priceHistogramUsdc.length > 0
        ? effectiveAuction.priceHistogramUsdc
        : [
            "1500000000", "2400000000", "3800000000", "5100000000",
            "4600000000", "3500000000", "2400000000", "1600000000",
          ];
    let values = raw.map((v) => Math.max(0, Number(parseBigIntSafe(v)) / 1_000_000));
    if (values.length > 16) {
      const firstNz = values.findIndex((v) => v > 0);
      let lastNz = -1;
      for (let i = values.length - 1; i >= 0; i -= 1) {
        if (values[i]! > 0) {
          lastNz = i;
          break;
        }
      }
      if (firstNz >= 0 && lastNz >= firstNz) {
        const start = Math.max(0, firstNz - 1);
        const end = Math.min(values.length, Math.max(start + 8, lastNz + 2));
        values = values.slice(start, Math.min(end, start + 12));
      } else {
        values = values.slice(0, 10);
      }
    }
    const maxVal = Math.max(1, ...values);
    const floorUsd = Math.max(0.01, Number(floorMicro) / 1_000_000);
    const clearUsd = Math.max(
      floorUsd,
      Number(parseBigIntSafe(effectiveAuction.lastClearingPriceMicro, floorMicro)) / 1_000_000
    );
    const step = (floorUsd * 0.7) / Math.max(1, values.length - 1);
    const clearingIdx = Math.min(
      values.length - 1,
      Math.max(0, Math.round((clearUsd - floorUsd * 0.9) / Math.max(0.001, step)))
    );
    return { values, maxVal, floorUsd, clearUsd, clearingIdx };
  }, [effectiveAuction.priceHistogramUsdc, effectiveAuction.lastClearingPriceMicro, floorMicro]);

  const fivePhaseSteps = [
    {
      num: 1,
      label: "P1 Blind Seal",
      detail: isXray ? "0x89 · 0% Fee" : "0% Fee",
      state:
        effectiveAuction.phase > GENESIS_PHASE_P1_OPEN
          ? "is-done"
          : !vrfHazard && effectiveAuction.phase === GENESIS_PHASE_P1_OPEN
            ? "is-active"
            : "is-done",
    },
    {
      num: 2,
      label: isXray ? `VRF Close (${vrfSizeBytes}B)` : "Random Close",
      detail: isXray ? "0x8B · p=1/12" : "150..270 slots",
      state:
        effectiveAuction.phase >= GENESIS_PHASE_P1_CHALLENGE
          ? "is-done"
          : vrfHazard
            ? "is-hazard"
            : "",
    },
    {
      num: 3,
      label: "Fraud Challenge",
      detail: isXray ? "0x8C · 50 Slots" : "50-Slot Verify",
      state:
        effectiveAuction.phase >= GENESIS_PHASE_P2_CCA
          ? "is-done"
          : effectiveAuction.phase === GENESIS_PHASE_P1_CHALLENGE
            ? "is-active"
            : "",
    },
    {
      num: 4,
      label: "P2 CCA Epochs",
      detail: `${effectiveAuction.currentP2Epoch}/20 Cleared`,
      state:
        effectiveAuction.phase >= GENESIS_PHASE_SETTLED
          ? "is-done"
          : effectiveAuction.phase === GENESIS_PHASE_P2_CCA ||
              effectiveAuction.phase === GENESIS_PHASE_TEE_FALLBACK_REVEAL
            ? "is-active"
            : "",
    },
    {
      num: 5,
      label:
        effectiveAuction.phase === GENESIS_PHASE_ABORTED
          ? "Abort POL Sweep"
          : "Graduation / POL",
      detail:
        effectiveAuction.phase === GENESIS_PHASE_ABORTED
          ? isXray
            ? "0x8D · 100% Refund"
            : "100% Refund"
          : isXray
            ? "0x8E/0x8F Vesting"
            : "POL / Vesting",
      state:
        effectiveAuction.phase === GENESIS_PHASE_SETTLED ||
        effectiveAuction.phase === GENESIS_PHASE_ABORTED
          ? "is-active"
          : "",
    },
  ] as const;

  const sheetTitle = useMemo(() => {
    if (!sheetAction) return "";
    switch (sheetAction.kind) {
      case "commit":
        return `Commit Sealed Bid · ${effectiveAuction.symbol}`;
      case "cancel":
        return `Cancel Bid #${sheetAction.receipt.bidSeq}`;
      case "reveal":
        return `Reveal & Clear Bid #${sheetAction.receipt.bidSeq}`;
      case "earlySell":
        return `Early Exit to Pool Liquidity · Bid #${sheetAction.receipt.bidSeq}`;
      case "claimVested":
        return `Claim Vested SPL · Bid #${sheetAction.receipt.bidSeq}`;
      case "abortRefund":
        return `Claim Quorum-Unmet Refund · Bid #${sheetAction.receipt.bidSeq}`;
      case "disposeUnrevealed":
        return `Dispose ${unrevealedCount} Unrevealed Bids`;
      case "challengeTee":
        return `TEE Omission Challenge & Slash Bounty`;
      case "claimBond":
        return canClaimBond
          ? "Claim TEE Watcher Bond"
          : canClaimTreasury
            ? "Claim Settled Treasury"
            : "Reclaim Aborted Vaults";
    }
  }, [sheetAction, effectiveAuction.symbol, unrevealedCount, canClaimBond, canClaimTreasury]);

  const sheetBadge = useMemo(() => {
    if (!sheetAction) return undefined;
    if (!isXray) return formatTargetKindLabel(effectiveAuction.targetKind);
    switch (sheetAction.kind) {
      case "commit":
        return "0x89 CommitGenesisBid";
      case "cancel":
        return "0x8A CancelGenesisBid";
      case "reveal":
        return "0x8D RevealAndClearGenesisBatch";
      case "earlySell":
        return "0x8E EarlySellGenesisAllocation";
      case "claimVested":
        return "0x8F ClaimVestedGenesisTokens";
      case "abortRefund":
        return "0x8D (0xFF) AbortRefund";
      case "disposeUnrevealed":
        return "0x8D (0xFE) DisposeUnrevealed";
      case "challengeTee":
        return "0x8C ChallengeTeeSettlement";
      case "claimBond":
        return "0x90 ClaimTeeBond";
    }
  }, [sheetAction, isXray, effectiveAuction.targetKind]);

  const sheetExecute = () => {
    if (!sheetAction) return;
    switch (sheetAction.kind) {
      case "commit":
        void handleCommitBid();
        break;
      case "cancel":
        void handleCancelBid(sheetAction.receipt);
        break;
      case "reveal":
        void handleRevealBid(sheetAction.receipt);
        break;
      case "earlySell":
        void handleEarlySell(sheetAction.receipt);
        break;
      case "claimVested":
        void handleClaimVested(sheetAction.receipt);
        break;
      case "abortRefund":
        void handleAbortRefundBid(sheetAction.receipt);
        break;
      case "disposeUnrevealed":
        void handleDisposeUnrevealed();
        break;
      case "challengeTee":
        void handleChallengeTee();
        break;
      case "claimBond":
        void handleClaimTeeBond();
        break;
    }
  };

  return (
    <main className="launch-arena-page" aria-label={`Fair-Genesis Arena ${effectiveAuction.symbol}`}>
      <div className="launch-crumb-row">
        <div className="launch-perp-picker-group">
          <Link href="/launch" className="btn btn-sm btn-ghost">
            <ArrowLeft size={14} strokeWidth={1.75} aria-hidden="true" />
            <span>All Launches</span>
          </Link>
          {availablePerps.length > 0 && connectedPerp && (
            <>
              <div className="input-box launch-asset-select-box">
                <EventEmblem
                  market={connectedPerp}
                  kind={connectedPerp.symbol.toUpperCase().startsWith("SOL") ? "sol" : undefined}
                  size={28}
                  gatewayUrl={gatewayUrl}
                />
                <select
                  aria-label="Choose connected perpetual market"
                  value={connectedPerp.marketId}
                  onChange={(e) => {
                    const id = Number(e.target.value);
                    if (Number.isFinite(id)) setSelectedPerpMarketId(id);
                  }}
                >
                  {availablePerps.map((m) => {
                    const px = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
                    return (
                      <option key={m.marketId} value={m.marketId}>
                        {m.symbol} {px > 0 ? `\u00B7 ${formatLaunchSpotShort(px)}` : ""}
                      </option>
                    );
                  })}
                </select>
              </div>
              <Link
                href={connectedPerpRoute}
                className="launch-back-link"
                onClick={() => onSelectMarket?.(connectedPerp.marketId)}
              >
                <span
                  className={`num ${
                    connectedPerpChangeBps >= 0 ? "tone-zenith" : "tone-nadir"
                  }`}
                >
                  {connectedPerpChangeBps >= 0 ? "+" : ""}
                  {(connectedPerpChangeBps / 100).toFixed(2)}%
                </span>
                <span>Perps</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            </>
          )}
        </div>

        <div className="launch-crumb-actions">
          <div className="input-box launch-auction-select-box">
            <select
              aria-label="Switch Fair-Genesis launch"
              value={effectiveAuction.id}
              onChange={(e) => {
                const nextId = e.target.value;
                if (nextId) setLocation(`/launch/${encodeURIComponent(nextId)}`);
              }}
            >
              {auctions.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.symbol} {"\u00B7"} {formatTargetKindLabel(a.targetKind)}
                </option>
              ))}
            </select>
          </div>
          <Link href="/create?tab=launch" className="btn btn-sm btn-noon">
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            <span>Create Market</span>
          </Link>
        </div>
      </div>

      {/* Unboxed Predict & Earn-Matched Editorial Header (Compact, Zero Stacked Bloat) */}
      <header className={`launch-ribbon ${vrfHazard ? "is-vrf-hazard" : ""}`}>
        <div className="launch-title-row">
          {(() => {
            const pair = resolveLaunchAssetPair(effectiveAuction.symbol, effectiveAuction.targetKind);
            return <AssetPairBadge primary={pair.primary} secondary={pair.secondary} size={48} />;
          })()}
          <div className="launch-title-group">
            <h1 className="launch-title">{effectiveAuction.title}</h1>
            <div className="launch-header-meta num">
              <span
                className={`launch-status-pill ${
                  vrfHazard
                    ? "is-warn"
                    : effectiveAuction.phase >= GENESIS_PHASE_SETTLED ||
                        effectiveAuction.phase === GENESIS_PHASE_P1_OPEN
                      ? "is-zenith"
                      : ""
                }`}
              >
                <span className="launch-status-dot" aria-hidden="true" />
                <span>{formatPhaseLabel(effectiveAuction.phase, isDesk)}</span>
              </span>
              <span aria-hidden="true">&middot;</span>
              <span>
                {formatTargetKindLabel(effectiveAuction.targetKind)} {"\u00B7"}{" "}
                {effectiveAuction.symbol}
              </span>
              {effectiveAuction.targetKind === 1 && (
                <>
                  <span aria-hidden="true">&middot;</span>
                  <Link href="/perps/sol-perp" className="launch-inline-link">
                    <span>Perps</span>
                    <ArrowUpRight size={12} aria-hidden="true" />
                  </Link>
                </>
              )}
              {liveGateway && (
                <>
                  <span aria-hidden="true">&middot;</span>
                  <span>Gateway Live</span>
                </>
              )}
            </div>
            {isDesk && (
              <p className="launch-subtitle">
                {`${formatAuctionSubtitle(effectiveAuction, isDesk)} \u00B7 Slot-0 Sniper Advantage: 0.00%`}
              </p>
            )}
          </div>
        </div>

        <div className="launch-hero-bottom">
          <div className="launch-hero-stat-row num">
            <span className="launch-hero-stat-num">
              ${demandBuckets.clearUsd.toFixed(3)}
            </span>
            <span className="launch-hero-stat-suffix">
              Est. Clearing Price
            </span>
          </div>

          <PlainGuideRail
            triggerLabel="How this fair launch works"
            headline={`Fair-Genesis stops bots from sniping ${effectiveAuction.symbol} so every wallet gets the same entry price.`}
            steps={[
              {
                label: "Commit blind bid",
                body: "Deposit USDC and set your max price per token. Bids stay encrypted so bots cannot front-run you.",
              },
              {
                label: "Uniform clearing price",
                body: "A randomized close window ends bidding fairly. Every winning wallet pays the exact same clearing price — never higher.",
              },
              {
                label: "Graduate & trade cleanly",
                body: "Tokens vest into live orderbooks with 0% stop-loss exit tax if price ever drops below your entry.",
              },
            ]}
            note={
              effectiveAuction.targetKind === 1
                ? "Graduated perpetuals migrate directly into Meridian's unified cross-margin Perps engine after passing all 4 on-chain gates."
                : "Total pool funding is visible live while individual max bids remain encrypted until settlement."
            }
          />
        </div>

        {/* Sleek Single-Line 3-Step Breadcrumb Strip (Replaces Tall Chunky Cards) */}
        <div className="launch-step-strip" role="region" aria-label="3-Act Fair-Genesis Progress">
          <div
            className={`launch-step-pill ${
              act1Done
                ? "is-done"
                : vrfHazard
                  ? "is-hazard"
                  : effectiveAuction.phase <= GENESIS_PHASE_P1_CHALLENGE
                    ? "is-active"
                    : ""
            }`}
          >
            <span className="launch-step-dot" aria-hidden="true" />
            <span>
              {isDesk ? "1. Sealed Blind (VRF 150..270 slots)" : "1. Sealed Blind Bidding"}
            </span>
          </div>
          <span className="launch-step-sep" aria-hidden="true">&rarr;</span>
          <div
            className={`launch-step-pill ${
              act2Done
                ? "is-done"
                : effectiveAuction.phase === GENESIS_PHASE_P2_CCA ||
                    effectiveAuction.phase === GENESIS_PHASE_TEE_FALLBACK_REVEAL
                  ? "is-active"
                  : ""
            }`}
          >
            <span className="launch-step-dot" aria-hidden="true" />
            <span>{isDesk ? "2. 20-Epoch CCA Discovery" : "2. Uniform Clearing"}</span>
          </div>
          <span className="launch-step-sep" aria-hidden="true">&rarr;</span>
          <div
            className={`launch-step-pill ${
              effectiveAuction.phase === GENESIS_PHASE_SETTLED ? "is-active" : ""
            }`}
          >
            <span className="launch-step-dot" aria-hidden="true" />
            <span>{isDesk ? "3. Custody Vesting & POL" : "3. Unlock & Trade"}</span>
          </div>
        </div>

        {isDesk && (
          <ol className="launch-stepper-5" aria-label="MFG-ABE 5-Stage Phase Stepper">
            {fivePhaseSteps.map((step) => (
              <li key={step.num} className={`launch-step-node ${step.state}`}>
                <span className="launch-act-label">
                  {step.num}. {step.label}
                </span>
                <span className="space-meta num">{step.detail}</span>
              </li>
            ))}
          </ol>
        )}

        {/* Precision 4px Quorum Bar + Inline Random-Close Status (Zero Stacked Warning Box) */}
        <div className="launch-quorum-wrap">
          <div className="launch-quorum-head">
            <span className="num launch-quorum-figure">
              <strong>{formatUsd(escrowedMicro, false, 0)}</strong> /{" "}
              {formatUsd(quorumMicro, false, 0)} USDC {"\u00B7"}{" "}
              <span className="tone-zenith">{quorumPct}% funded</span>
            </span>
            {vrfHazard ? (
              <span className="launch-hazard-inline" role="status">
                <span className="launch-hazard-dot" aria-hidden="true" />
                <span>
                  RANDOM CLOSE LIVE (60s–108s)
                  {isDesk
                    ? ` \u00B7 p=1/12/slot \u00B7 ${formatSlotsCountdown(effectiveAuction.wMaxSlot, effectiveAuction.currentSlot)}`
                    : " \u2014 anti-sniper window active"}
                </span>
              </span>
            ) : (
              <span className="space-meta">
                Pool size live · individual bids encrypted until close
              </span>
            )}
          </div>
          <div
            className="meter-track launch-quorum-track"
            role="meter"
            aria-valuenow={quorumPct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <svg
              className="meter-svg"
              viewBox="0 0 100 4"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <rect
                x="0"
                y="0"
                width={Math.max(2, quorumPct)}
                height="4"
                rx="0"
                className={quorumPct >= 100 ? "meter-rect-zenith" : "meter-rect-ink"}
              />
            </svg>
          </div>
        </div>

        {isDesk && (
          <div className="kv-row">
            <div className="space-row-group">
              <span className="label-meta num">
                {isXray ? "50-Slot TEE Challenge (0x8C): " : "TEE Omission Check: "}
                {effectiveAuction.phase === GENESIS_PHASE_P1_CHALLENGE
                  ? formatSlotsCountdown(
                      effectiveAuction.challengeEndSlot,
                      effectiveAuction.currentSlot
                    )
                  : effectiveAuction.phase > GENESIS_PHASE_P1_CHALLENGE
                    ? "Cleared (0 omissions)"
                    : "Armed on P1 VRF close"}
              </span>
              <span className="space-meta num">
                P2 End: {formatSlotsCountdown(effectiveAuction.p2EndSlot, effectiveAuction.currentSlot)}{" "}
                {"\u00B7"} P2 Reveal Cutoff:{" "}
                {formatSlotsCountdown(
                  effectiveAuction.p2RevealEndSlot,
                  effectiveAuction.currentSlot
                )}
              </span>
            </div>
            <div className="space-row-group">
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_INIT)}
              >
                P0 Init
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_P1_OPEN, false)}
              >
                Act 1
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_P1_OPEN, true)}
              >
                VRF Hazard
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_P1_CHALLENGE)}
              >
                Challenge
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_P2_CCA)}
              >
                Act 2 CCA
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_SETTLED)}
              >
                Act 3 Vesting
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_ABORTED)}
              >
                Aborted
              </button>
              <button
                type="button"
                className="btn btn-xs"
                onClick={() => switchSimulationPhase(GENESIS_PHASE_TEE_FALLBACK_REVEAL)}
              >
                P6 Fallback
              </button>
            </div>
          </div>
        )}
      </header>

      {actionNotice && (
        <div className="space-alert space-alert-warn" role="status">
          <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
          <span>{actionNotice}</span>
        </div>
      )}

      {/* Main 2-Column Arena: Discovery Stage + 344px Bid/Exit Ticket */}
      <div className="launch-arena-grid">
        <div className="launch-stage-col">
          {/* Act 2: Visual Fair-Price & Demand Curve + 20-Epoch CCA Discovery Ladder */}
          <section
            className="launch-panel"
            aria-label={isDesk ? "20-Epoch CCA Price Discovery" : "Uniform Price Discovery"}
          >
            {(() => {
              const yourMaxUsd = Math.max(0.01, Number(maxPriceMicro) / 1_000_000);
              const commitUsd = Math.max(0, Number(parsedCommitMicro) / 1_000_000);
              const clearUsd = demandBuckets.clearUsd;
              const floorUsd = demandBuckets.floorUsd;
              const willFill = yourMaxUsd >= clearUsd - 0.0001;
              const estTokens = clearUsd > 0 ? Math.round(commitUsd / clearUsd) : 0;
              const tokenSym = effectiveAuction.symbol.split("-")[0] || effectiveAuction.symbol;
              const savingsPerToken = Math.max(0, yourMaxUsd - clearUsd);
              const vals = demandBuckets.values;
              const n = Math.max(2, vals.length);
              const minP = floorUsd * 0.88;
              const maxP = Math.max(floorUsd * 1.65, yourMaxUsd * 1.08, clearUsd * 1.25);
              const vbW = 860;
              const vbH = 236;
              const padL = 16;
              const padR = 84;
              const padT = 44;
              const padB = 28;
              const plotW = vbW - padL - padR;
              const plotH = vbH - padT - padB;
              const priceToX = (p: number) =>
                padL + Math.max(0, Math.min(1, (p - minP) / Math.max(0.01, maxP - minP))) * plotW;
              // Cumulative demand curve (monotone descending from floor -> ceiling, matching auction demand!)
              const cumVals: number[] = [];
              let running = 0;
              for (let i = n - 1; i >= 0; i -= 1) {
                running += vals[i] ?? 0;
                cumVals[i] = running;
              }
              const maxCum = Math.max(1, cumVals[0] ?? 1);
              const curvePts = cumVals.map((cv, i) => {
                const px = minP + (i / (n - 1)) * (maxP - minP);
                const x = padL + (i / (n - 1)) * plotW;
                const y = padT + (1 - cv / maxCum) * plotH;
                return { x, y, px, cv };
              });
              const lineD = curvePts
                .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                .join(" ");
              const baseY = padT + plotH;
              const areaD = `${lineD} L${curvePts[curvePts.length - 1]!.x.toFixed(1)},${baseY.toFixed(1)} L${curvePts[0]!.x.toFixed(1)},${baseY.toFixed(1)} Z`;
              const floorX = priceToX(floorUsd);
              const clearX = priceToX(clearUsd);
              const yourX = priceToX(yourMaxUsd);
              const clearFrac = (clearX - padL) / Math.max(1, plotW);
              const clearIdxF = clearFrac * (n - 1);
              const cLo = Math.max(0, Math.min(n - 1, Math.floor(clearIdxF)));
              const cHi = Math.max(0, Math.min(n - 1, Math.ceil(clearIdxF)));
              const cT = clearIdxF - cLo;
              const clearY =
                curvePts[cLo]!.y * (1 - cT) + curvePts[cHi]!.y * cT;

              // Deterministic 2-lane collision-free placement for Floor, Clearing & Your Max labels
              const rawMarkers = [
                {
                  id: "floor",
                  x: floorX,
                  label: `Floor $${floorUsd.toFixed(2)}`,
                  cls: "launch-demand-svg-label",
                  priority: 2,
                },
                {
                  id: "clear",
                  x: clearX,
                  label: `Clearing $${clearUsd.toFixed(3)}`,
                  cls: "launch-svg-marker-zenith",
                  priority: 0,
                },
                {
                  id: "max",
                  x: yourX,
                  label: `Your Max $${yourMaxUsd.toFixed(2)}`,
                  cls: "launch-svg-marker-ink",
                  priority: 1,
                },
              ].sort((a, b) => a.priority - b.priority);

              const laneRanges: [number, number][][] = [[], []];
              const placedMarkers = rawMarkers.map((m) => {
                const estW = m.label.length * 6.5 + 14;
                const half = estW / 2;
                const cx = Math.max(padL + half, Math.min(padL + plotW - half, m.x));
                const left = cx - half;
                const right = cx + half;
                const collides = (laneIdx: number) =>
                  laneRanges[laneIdx]!.some(([l, r]) => !(right + 6 < l || left - 6 > r));
                const lane = !collides(0) ? 0 : 1;
                laneRanges[lane]!.push([left, right]);
                return { ...m, cx, y: lane === 0 ? 15 : 32 };
              });
              const pillY = Math.max(padT - 8, Math.min(baseY - 22, clearY - 11));
              const showTopDemandLabel = pillY > padT + 14;

              return (
                <>
                  <div className="launch-panel-head">
                    <div>
                      <h2 className="launch-panel-title">
                        Uniform Clearing Ladder ({effectiveAuction.currentP2Epoch}/20 Epochs)
                      </h2>
                      <p className="space-meta num">
                        {willFill ? (
                          <>
                            <strong className="tone-zenith">Bid Fills</strong> {"\u00B7"} Your{" "}
                            ${commitUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })} gets{" "}
                            <strong>
                              ~{estTokens.toLocaleString("en-US")} {tokenSym}
                            </strong>{" "}
                            at ${clearUsd.toFixed(3)}
                            {savingsPerToken >= 0.001
                              ? ` (saves $${savingsPerToken.toFixed(3)}/token under your $${yourMaxUsd.toFixed(2)} max)`
                              : ""}
                          </>
                        ) : (
                          <>
                            <strong className="tone-warn">Below Live Clear</strong> {"\u00B7"} Your $
                            {yourMaxUsd.toFixed(2)} max is under ${clearUsd.toFixed(3)} — auto-rolls to Phase 2 at 0% fee
                          </>
                        )}
                      </p>
                    </div>
                    <div className="launch-panel-head-right">
                      {connectedPerp && (
                        <div className="launch-chart-toggle" role="tablist" aria-label="Launch chart mode">
                          <button
                            type="button"
                            role="tab"
                            aria-selected={arenaChartMode === "curve"}
                            className={`launch-chart-toggle-btn ${arenaChartMode === "curve" ? "is-active" : ""}`}
                            onClick={() => setArenaChartMode("curve")}
                          >
                            Clearing Curve
                          </button>
                          <button
                            type="button"
                            role="tab"
                            aria-selected={arenaChartMode === "live"}
                            className={`launch-chart-toggle-btn ${arenaChartMode === "live" ? "is-active" : ""}`}
                            onClick={() => setArenaChartMode("live")}
                          >
                            Live Chart
                          </button>
                        </div>
                      )}
                      <span className="pillar-pill" data-pillar="launch">
                        Last Clear: {formatUsd(parseBigIntSafe(effectiveAuction.lastClearingPriceMicro), false, 3)}
                      </span>
                    </div>
                  </div>

                  {/* Always-Visible Predict-Style Fair-Price & Demand Curve SVG or Shared Live Perp Chart */}
                  {arenaChartMode === "live" && connectedPerp ? (
                    <div className="launch-live-chart-wrap">
                      <Suspense
                        fallback={
                          <div className="launch-live-chart-loading">
                            Loading live {connectedPerp.symbol} chart...
                          </div>
                        }
                      >
                        <LazyPerpsCandleChart
                          market={connectedPerp}
                          allMarkets={markets}
                          defaultTimeframe="15m"
                        />
                      </Suspense>
                    </div>
                  ) : (
                  <div className="launch-demand-svg-frame">
                    {isDesk && (
                      <div className="kv-row space-meta num">
                        <span>Clearing Price &amp; Bucket Demand Curve</span>
                        <span>
                          Floor {formatUsd(floorMicro, false, 2)} {"\u00B7"} Clearing{" "}
                          <strong className="tone-zenith">${clearUsd.toFixed(3)}</strong>
                        </span>
                      </div>
                    )}
                    <svg
                      viewBox={`0 0 ${vbW} ${vbH}`}
                      className="launch-demand-svg"
                      role="img"
                      aria-label={`Clearing price and demand curve for ${effectiveAuction.symbol}`}
                    >
                      <defs>
                        <linearGradient id="launch-demand-grad" x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor="var(--zenith)" stopOpacity="0.24" />
                          <stop offset="100%" stopColor="var(--zenith)" stopOpacity="0.02" />
                        </linearGradient>
                      </defs>

                      <line x1={padL} y1={padT} x2={padL + plotW} y2={padT} stroke="var(--line-1)" strokeWidth={1} />
                      <line
                        x1={padL}
                        y1={padT + plotH * 0.5}
                        x2={padL + plotW}
                        y2={padT + plotH * 0.5}
                        stroke="var(--line-1)"
                        strokeDasharray="4 4"
                        strokeWidth={1}
                      />
                      <line x1={padL} y1={baseY} x2={padL + plotW} y2={baseY} stroke="var(--line-1)" strokeWidth={1} />

                      <path d={areaD} fill="url(#launch-demand-grad)" />
                      <path
                        d={lineD}
                        fill="none"
                        stroke="var(--zenith)"
                        strokeWidth={2.25}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />

                      {/* Anchor Floor line */}
                      <line
                        x1={floorX}
                        y1={padT}
                        x2={floorX}
                        y2={baseY}
                        stroke="var(--line-3)"
                        strokeDasharray="3 3"
                        strokeWidth={1}
                      />

                      {/* Live Est. Clearing Price line & dot */}
                      <line
                        x1={clearX}
                        y1={padT}
                        x2={clearX}
                        y2={baseY}
                        stroke="var(--zenith)"
                        strokeDasharray="4 3"
                        strokeWidth={1.75}
                      />
                      <circle
                        cx={clearX}
                        cy={clearY}
                        r={5}
                        fill="var(--zenith)"
                        stroke="var(--surface-2)"
                        strokeWidth={2}
                      />

                      {/* User's Interactive Max Bid Ceiling */}
                      <line
                        x1={yourX}
                        y1={padT}
                        x2={yourX}
                        y2={baseY}
                        stroke="var(--fg-1)"
                        strokeWidth={1.5}
                      />

                      {/* Deterministic 2-Lane Collision-Free Labels */}
                      {placedMarkers.map((m) => (
                        <text
                          key={m.id}
                          x={m.cx}
                          y={m.y}
                          textAnchor="middle"
                          className={m.cls}
                        >
                          {m.label}
                        </text>
                      ))}

                      {/* Right Y-Axis Active Clearing Price Pill */}
                      <g transform={`translate(${padL + plotW + 8}, ${pillY})`}>
                        <rect x={0} y={0} width={68} height={22} rx={6} fill="var(--zenith)" />
                        <text x={34} y={15} textAnchor="middle" className="launch-svg-pill-text">
                          ${clearUsd.toFixed(3)}
                        </text>
                      </g>
                      {showTopDemandLabel && (
                        <text x={padL + plotW + 10} y={padT + 8} className="launch-demand-svg-label">
                          Demand
                        </text>
                      )}
                      <text x={padL + plotW + 10} y={baseY - 2} className="launch-demand-svg-label">
                        $0
                      </text>

                      {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                        const px = minP + frac * (maxP - minP);
                        const x = padL + frac * plotW;
                        return (
                          <text
                            key={frac}
                            x={x}
                            y={vbH - 6}
                            textAnchor={frac === 0 ? "start" : frac === 1 ? "end" : "middle"}
                            className="launch-demand-svg-label"
                          >
                            ${px.toFixed(2)}
                          </text>
                        );
                      })}
                    </svg>
                  </div>
                  )}
                </>
              );
            })()}

            <div className="launch-stat-row-4">
              <div>
                <div className="space-meta">Anchor Floor</div>
                <div className="num pane-heading">{formatUsd(floorMicro, false, 2)}</div>
              </div>
              <div>
                <div className="space-meta">{isDesk ? "P1 / P2 Supply Split" : "Phase 1 / Phase 2 Split"}</div>
                <div className="num pane-heading">20% / 80%</div>
              </div>
              <div>
                <div className="space-meta">{isDesk ? "Total POL Liquidity" : "Total Pool Liquidity"}</div>
                <div className="num pane-heading tone-zenith">
                  {formatCompactUsd(parseBigIntSafe(effectiveAuction.polUsdcMicro), "$0")}
                </div>
              </div>
              <div>
                <div className="space-meta">Unrevealed Committed</div>
                <div className="num pane-heading">{unrevealedCount}</div>
              </div>
            </div>

            {isDesk && (
              <>
                <div
                  className="launch-stat-row-4"
                  role="region"
                  aria-label="MFG-ABE Escrow and POL Reserves"
                >
                  <div>
                    <div className="space-meta">Below-Floor Escrow</div>
                    <div className="num pane-heading">{formatCompactUsd(belowFloorMicro, "$0")}</div>
                  </div>
                  <div>
                    <div className="space-meta">POL Reserve Lots</div>
                    <div className="num pane-heading">{formatLots(polReserveLots)}</div>
                  </div>
                  <div>
                    <div className="space-meta">
                      {isXray ? "Treasury / VRF Seal" : "Treasury Reserve"}
                    </div>
                    <div className="num pane-heading">
                      {formatCompactUsd(treasuryMicro, "$0")}
                      {isXray ? ` \u00B7 ${vrfSizeBytes}B` : ""}
                    </div>
                  </div>
                  <div>
                    <div className="space-meta">P2 Clearing State</div>
                    <div className="num pane-heading">
                      {effectiveAuction.p2ClearingLocked
                        ? "Locked"
                        : `${effectiveAuction.p2RevealedPendingSettle ?? 0} Pending`}
                    </div>
                  </div>
                </div>

                <div className="cca-ladder" role="list" aria-label="20-Epoch CCA Clearing Prices">
                  {effectiveAuction.epochClearingPricesMicro.map((pxRaw, idx) => {
                    const px = parseBigIntSafe(pxRaw);
                    const raised = parseBigIntSafe(effectiveAuction.epochRaisedUsdcMicro[idx]);
                    const cleared = px > 0n;
                    const isCurrent =
                      effectiveAuction.phase === GENESIS_PHASE_P2_CCA &&
                      idx === effectiveAuction.currentP2Epoch;
                    const ratioPct = cleared
                      ? Math.min(
                          100,
                          Math.max(
                            18,
                            Math.round((Number(px) / Math.max(1, Number(floorMicro) * 1.6)) * 100)
                          )
                        )
                      : 8;

                    return (
                      <div
                        key={idx}
                        role="listitem"
                        className={`cca-epoch-cell ${cleared ? "is-cleared" : ""} ${
                          isCurrent ? "is-current" : ""
                        }`}
                      >
                        <div className="kv-row num">
                          <span>E{idx + 1}</span>
                          <span>{cleared ? formatUsd(px, false, 2) : "Open"}</span>
                        </div>
                        <div className="cca-bar-wrap" aria-hidden="true">
                          <svg
                            className="cca-bar-svg"
                            viewBox="0 0 24 28"
                            preserveAspectRatio="none"
                          >
                            <rect
                              x="0"
                              y={28 - (ratioPct / 100) * 28}
                              width="24"
                              height={(ratioPct / 100) * 28}
                              className="cca-bar-rect"
                            />
                          </svg>
                        </div>
                        <div className="space-meta num">
                          {raised > 0n ? formatCompactUsd(raised) : "Pending"}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* TEE Watcher Challenge & Bond Actions (0x8C / 0x8D / 0x90) */}
                <div className="kv-row">
                  <div className="space-row-group">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => setSheetAction({ kind: "challengeTee" })}
                    >
                      <ShieldAlert size={14} strokeWidth={1.75} aria-hidden="true" />
                      <span>
                        {isXray
                          ? "Challenge TEE Omission (0x8C)"
                          : "Run TEE Watcher Verification"}
                      </span>
                    </button>
                    {effectiveAuction.phase === GENESIS_PHASE_SETTLED && unrevealedCount > 0 && (
                      <button
                        type="button"
                        className="btn btn-sm btn-warn-tint"
                        onClick={() => setSheetAction({ kind: "disposeUnrevealed" })}
                      >
                        {isXray
                          ? `Dispose ${unrevealedCount} Unrevealed (0x8D · 0xFE)`
                          : `Sweep ${unrevealedCount} Unrevealed`}
                      </button>
                    )}
                  </div>

                  <div className="space-row-group">
                    <span className="space-meta num">
                      TEE Bond: {formatUsd(parseBigIntSafe(effectiveAuction.teeBondMicro), false, 0)}{" "}
                      {effectiveAuction.teeSlashed
                        ? "(Slashed)"
                        : parseBigIntSafe(effectiveAuction.teeBondMicro) === 0n || teeBondClaimed
                          ? "(Claimed)"
                          : "(Active)"}
                    </span>
                    {(effectiveAuction.phase === GENESIS_PHASE_SETTLED ||
                      effectiveAuction.phase === GENESIS_PHASE_ABORTED) && (
                      <button
                        type="button"
                        className="btn btn-sm btn-ink"
                        disabled={!hasClaimable0x90}
                        onClick={() => setSheetAction({ kind: "claimBond" })}
                      >
                        {canClaimBond
                          ? isXray
                            ? "Claim TEE Bond (0x90)"
                            : "Claim TEE Bond"
                          : canClaimTreasury
                            ? isXray
                              ? "Claim Treasury (0x90)"
                              : "Claim Treasury"
                            : canReclaimAborted
                              ? isXray
                                ? "Reclaim Aborted Vaults (0x90)"
                                : "Reclaim Aborted Vaults"
                              : isXray
                                ? "Claim TEE Bond (0x90)"
                                : "Claim TEE Bond"}
                      </button>
                    )}
                  </div>
                </div>
              </>
            )}
          </section>

          {/* Act 3: Vault-Custodied Vesting & Stop-Losses Always Free (0x8E / 0x8F) */}
          <section className="launch-panel" aria-label="Vault-Custodied Vesting and Early Exit">
            <div className="launch-panel-head">
              <div>
                <h2 className="launch-panel-title">
                  Vault-Custodied Vesting {"\u00B7"} Stop-Losses Are Always Free
                </h2>
                <p className="space-meta">
                  Early exits at a loss pay 0% tax; profitable flips route progressive skim (20% / 65%) to pool liquidity.
                </p>
              </div>
              <span className="label-meta num">
                {vestProgressPct >= 100
                  ? "Unlocked to Classic SPL"
                  : `Unlocks in ${formatSlotsCountdown(
                      effectiveAuction.vestEndSlot,
                      effectiveAuction.currentSlot,
                      isDesk
                    )}`}
              </span>
            </div>

            <div
              className="meter-track"
              role="meter"
              aria-valuenow={vestProgressPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <svg
                className="meter-svg"
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect
                  x="0"
                  y="0"
                  width={Math.max(4, vestProgressPct)}
                  height="6"
                  rx="3"
                  className="meter-rect-zenith"
                />
              </svg>
            </div>

            {isDesk && (
              <>
                <div className="stress-slider-bar">
                  <label htmlFor="early-exit-spot-slider" className="space-meta num">
                    Simulated Market Price vs Entry ({earlyExitSpotMultPct}%):{" "}
                    <strong>{formatUsd(simulatedSpotPriceMicro, false, 3)}</strong>
                  </label>
                  <input
                    id="early-exit-spot-slider"
                    type="range"
                    min={50}
                    max={220}
                    step={5}
                    value={earlyExitSpotMultPct}
                    onChange={(e) => setEarlyExitSpotMultPct(Number(e.target.value))}
                    className="space-range-slider"
                  />
                  <div className="space-row-group">
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setEarlyExitSpotMultPct(80)}
                    >
                      Stop-Loss (-20%)
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setEarlyExitSpotMultPct(130)}
                    >
                      1.3x (+20% Skim)
                    </button>
                    <button
                      type="button"
                      className="btn btn-xs"
                      onClick={() => setEarlyExitSpotMultPct(185)}
                    >
                      1.85x (+65% Skim)
                    </button>
                  </div>
                </div>

                <div
                  className={`space-alert ${earlySellPreview.isStopLoss ? "" : "space-alert-warn"}`}
                  role="status"
                >
                  {earlySellPreview.isStopLoss ? (
                    <CheckCircle2
                      size={16}
                      strokeWidth={1.75}
                      className="tone-zenith"
                      aria-hidden="true"
                    />
                  ) : (
                    <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <div>
                    <div>
                      <strong>{earlySellPreview.appliedTierLabel}</strong>
                    </div>
                    <div className="space-meta num">
                      Gross {formatUsd(earlySellPreview.grossUsdcMicro)} {"\u00B7"} Skim to POL{" "}
                      {formatUsd(earlySellPreview.profitSkimMicro)} {"\u00B7"} Net Payout{" "}
                      <strong>{formatUsd(earlySellPreview.netPayoutMicro)}</strong>
                      {!earlySellPreview.isStopLoss &&
                        ` · Wait ${formatSlotsCountdown(
                          effectiveAuction.vestEndSlot,
                          effectiveAuction.currentSlot
                        )} to unlock Classic SPL with 0% tax.`}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Active Bid / Custody Receipts (Hairline list, zero nested cages) */}
            <div className="hairline-list">
              {auctionReceipts.map((r, idx) => {
                const escrow = parseBigIntSafe(r.escrowUsdcMicro);
                const lots = parseBigIntSafe(r.allocatedLots);
                const refund = parseBigIntSafe(r.refundUsdcMicro);
                return (
                  <div key={`${r.auctionId}-${r.bidSeq}-${idx}`} className="hairline-row launch-bid-row">
                    <div>
                      <div className="pane-heading num">
                        Bid #{r.bidSeq} {"\u00B7"}{" "}
                        {r.status === BID_STATUS_COMMITTED
                          ? "Sealed Committed"
                          : r.status === BID_STATUS_CUSTODY_LOCKED
                            ? "Custody Locked (Vesting)"
                            : r.status === BID_STATUS_EARLY_EXITED_POL
                              ? "Early Exited via POL"
                              : r.status === BID_STATUS_CLAIMED
                                ? "Claimed Classic SPL"
                                : r.status === BID_STATUS_CANCELLED
                                  ? "Cancelled"
                                  : "Refunded"}
                      </div>
                      <div className="space-meta num">
                        {escrow > 0n
                          ? `${formatUsd(escrow)} escrowed`
                          : lots > 0n
                            ? `${formatLots(lots)} lots @ ${formatUsd(
                                parseBigIntSafe(r.entryPriceMicro),
                                false,
                                3
                              )}`
                            : `Refund ${formatUsd(refund)}`}
                      </div>
                    </div>

                    <div className="space-row-group">
                      {r.status === BID_STATUS_COMMITTED &&
                        (effectiveAuction.phase === GENESIS_PHASE_P2_CCA ||
                          effectiveAuction.phase === GENESIS_PHASE_TEE_FALLBACK_REVEAL) && (
                          <button
                            type="button"
                            className="btn btn-sm btn-ink"
                            onClick={() => setSheetAction({ kind: "reveal", receipt: r })}
                          >
                            {isXray ? "Reveal & Clear (0x8D)" : "Reveal & Clear"}
                          </button>
                        )}

                      {r.status === BID_STATUS_COMMITTED &&
                        (effectiveAuction.phase === GENESIS_PHASE_P1_OPEN ||
                          effectiveAuction.phase === GENESIS_PHASE_SETTLED) && (
                          <button
                            type="button"
                            className="btn btn-sm btn-warn-tint"
                            onClick={() => setSheetAction({ kind: "cancel", receipt: r })}
                          >
                            {effectiveAuction.phase === GENESIS_PHASE_SETTLED
                              ? isXray
                                ? "Refund Unrevealed (0x8A · 10% POL)"
                                : "Refund Unrevealed"
                              : isXray
                                ? `Cancel Bid (0x8A · ${(cancelInfo.penaltyBps / 100).toFixed(2)}% fee)`
                                : `Cancel Bid (${(cancelInfo.penaltyBps / 100).toFixed(2)}% fee)`}
                          </button>
                        )}

                      {r.status === BID_STATUS_CUSTODY_LOCKED && lots > 0n && (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => setSheetAction({ kind: "earlySell", receipt: r })}
                          >
                            <Unlock size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>{isXray ? "Sell Early (0x8E)" : "Sell Early"}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ink"
                            onClick={() => setSheetAction({ kind: "claimVested", receipt: r })}
                          >
                            <Lock size={14} strokeWidth={1.75} aria-hidden="true" />
                            <span>{isXray ? "Claim Vested SPL (0x8F)" : "Claim Vested SPL"}</span>
                          </button>
                        </>
                      )}

                      {effectiveAuction.phase === GENESIS_PHASE_ABORTED &&
                        r.status !== BID_STATUS_REFUNDED && (
                          <button
                            type="button"
                            className="btn btn-sm btn-zenith"
                            onClick={() => setSheetAction({ kind: "abortRefund", receipt: r })}
                          >
                            {isXray
                              ? "Claim 100% Quorum-Unmet Refund (0x8D · 0xFF)"
                              : "Claim 100% Refund"}
                          </button>
                        )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {isXray && (
            <section className="xray-block" aria-label="Fair-Genesis X-Ray Telemetry">
              <div>
                <strong>X-RAY TELEMETRY (0x88..0x90)</strong> {"\u00B7"} VRF close probability p = 1/12 per slot (
                {effectiveAuction.wMinSlot}..{effectiveAuction.wMaxSlot}) {"\u00B7"}{" "}
                <span className={rootBidParityOk ? "tone-zenith" : "tone-nadir"}>
                  root_bid_count == bid_count ({effectiveAuction.rootBidCount} =={" "}
                  {effectiveAuction.bidCount})
                </span>
              </div>
              <div>commit_chain_hash: {effectiveAuction.commitChainHashHex}</div>
              <div>sum_tree_root: {effectiveAuction.sumTreeRootHex}</div>
              <div>
                unrevealed_committed_count={unrevealedCount} {"\u00B7"} p1_end_bid_seq=
                {effectiveAuction.p1EndBidSeq ?? effectiveAuction.bidCount} {"\u00B7"} vrf_bytes=
                {vrfSizeBytes} {"\u00B7"} p2_clearing_locked=
                {String(Boolean(effectiveAuction.p2ClearingLocked))} {"\u00B7"} p1_close_slot=
                {effectiveAuction.p1CloseSlot} {"\u00B7"} p2_end_slot={effectiveAuction.p2EndSlot}{" "}
                {"\u00B7"} p2_reveal_end_slot={effectiveAuction.p2RevealEndSlot} {"\u00B7"}{" "}
                vest_end_slot={effectiveAuction.vestEndSlot}
              </div>
            </section>
          )}
        </div>

        {/* Right Column: Sticky Predict-Grade Sealed Bid Ticket */}
        <aside className="launch-ticket-col" aria-label="Sealed Bid Ticket">
          <div className="launch-panel">
            <div className="launch-ticket-head">
              <h2 className="launch-panel-title">Commit Blind Bid</h2>
              <span className="space-meta">
                {isXray ? "Sealed Commit · 0x89" : "0% Fee"}
              </span>
            </div>

            <div className="kv-list">
              <div className="kv-row">
                <label htmlFor="genesis-commit-input" className="space-meta">
                  Amount
                </label>
                <span className="space-meta num">
                  Floor {formatUsd(floorMicro, false, 2)}
                </span>
              </div>
              <div className="input-box">
                <span className="launch-dollar-prefix" aria-hidden="true">
                  $
                </span>
                <input
                  id="genesis-commit-input"
                  type="text"
                  inputMode="decimal"
                  value={commitAmountStr}
                  onChange={(e) => setCommitAmountStr(e.target.value)}
                />
              </div>
              <div className="launch-preset-grid">
                {COMMIT_PRESETS.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`lp-preset-chip num ${
                      commitAmountStr.trim() === preset ? "is-active" : ""
                    }`}
                    onClick={() => setCommitAmountStr(preset)}
                  >
                    ${preset}
                  </button>
                ))}
              </div>
            </div>

            <div className="kv-list">
              <span className="space-meta">Max price you{"\u2019"}ll pay</span>
              <div className="launch-preset-grid-3">
                <button
                  type="button"
                  className={`lp-preset-chip num ${maxPriceMult === "fair" ? "is-active" : ""}`}
                  onClick={() => setMaxPriceMult("fair")}
                >
                  Fair ({formatUsd(floorMicro, false, 2)})
                </button>
                <button
                  type="button"
                  className={`lp-preset-chip num ${maxPriceMult === "plus25" ? "is-active" : ""}`}
                  onClick={() => setMaxPriceMult("plus25")}
                >
                  +25% ({formatUsd((floorMicro * 12_500n) / 10_000n, false, 2)})
                </button>
                <button
                  type="button"
                  className={`lp-preset-chip num ${maxPriceMult === "market" ? "is-active" : ""}`}
                  onClick={() => setMaxPriceMult("market")}
                >
                  Market (+60%)
                </button>
              </div>
            </div>

            {/* Predict-Style Single-Line Collapsible Summary Well */}
            {(() => {
              const estTok =
                demandBuckets.clearUsd > 0
                  ? Math.round(Number(parsedCommitMicro) / 1_000_000 / demandBuckets.clearUsd)
                  : 0;
              const sym = effectiveAuction.symbol.split("-")[0] || effectiveAuction.symbol;
              return (
                <div className="launch-towin-box num">
                  <div className="launch-towin-row">
                    <span className="launch-towin-label">Est. Tokens</span>
                    <div className="launch-towin-right">
                      <span className="launch-towin-amount">
                        ~{estTok.toLocaleString("en-US")} {sym}
                      </span>
                      <span className="launch-towin-pct">0% fee</span>
                      <button
                        type="button"
                        className={`launch-details-toggle ${bidDetailsOpen || isDesk ? "is-open" : ""}`}
                        aria-expanded={bidDetailsOpen || isDesk}
                        aria-label="Toggle fair launch protections"
                        onClick={() => setBidDetailsOpen((o) => !o)}
                      >
                        <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  <div className={`launch-details-accordion ${bidDetailsOpen || isDesk ? "is-open" : ""}`}>
                    <div className="launch-details-inner">
                      <div className="launch-check-list">
                        <div className="launch-check-item">
                          <CheckCircle2 size={14} strokeWidth={2} className="tone-zenith" aria-hidden="true" />
                          <span>0% Phase-1 Fee</span>
                        </div>
                        <div className="launch-check-item">
                          <CheckCircle2 size={14} strokeWidth={2} className="tone-zenith" aria-hidden="true" />
                          <span>Uniform Price {"\u2014"} You never pay more than the clearing price</span>
                        </div>
                        <div className="launch-check-item">
                          <CheckCircle2 size={14} strokeWidth={2} className="tone-zenith" aria-hidden="true" />
                          <span>Outbid? 100% of your USDC auto-rolls into Phase 2 at zero extra cost</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            <button
              type="button"
              className="btn btn-lg btn-noon"
              disabled={
                stage3.submitting ||
                parsedCommitMicro <= 0n ||
                effectiveAuction.phase !== GENESIS_PHASE_P1_OPEN
              }
              onClick={() => setSheetAction({ kind: "commit" })}
            >
              {effectiveAuction.phase === GENESIS_PHASE_P1_OPEN
                ? isXray
                  ? `Commit ${formatUsd(parsedCommitMicro, false, 0)} Sealed Bid (0x89)`
                  : `Commit ${formatUsd(parsedCommitMicro, false, 0)} Bid`
                : `Sealed Window Closed (${formatPhaseLabel(effectiveAuction.phase, isDesk)})`}
            </button>

            <div className="launch-ticket-subaction">
              Encrypted until close {"\u00B7"} Same price for every wallet
            </div>

            <div className="launch-ticket-footer">
              <span>{effectiveAuction.symbol} {"\u00B7"} Uniform Clearing Auction</span>
              <span>0% Stop-Loss Exit Tax · Anti-Sniper Protected</span>
            </div>

            {isDesk && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setShowCancelPreview((v) => !v)}
                >
                  {showCancelPreview
                    ? "Hide Anti-Spoof Cancel Fee"
                    : isXray
                      ? "Preview Cancel Fee (0x8A)"
                      : "Preview Cancel Fee"}
                </button>

                {(showCancelPreview || effectiveAuction.phase === GENESIS_PHASE_P1_OPEN) && (
                  <div className="launch-cancel-tooltip">
                    <strong className="num">
                      Live Cancel Fee: {(cancelInfo.penaltyBps / 100).toFixed(2)}% (0.5% {"\u2192"}{" "}
                      5.0% quadratic curve)
                    </strong>
                    <span>
                      100% of cancel penalties route directly into permanent pool liquidity (POL) so
                      spoofers cannot game sealed discovery.
                    </span>
                  </div>
                )}

                <div
                  className="launch-cancel-tooltip"
                  role="region"
                  aria-label="Sealed Bid Preimage Backup Receipt"
                >
                  <strong className="num">Sealed Bid Preimage Backup Receipt</strong>
                  {auctionPreimages.length === 0 && auctionPendingPreimages.length === 0 ? (
                    <span className="space-meta">
                      Every blind bid generates a 32-byte reveal salt and saves your preimage locally for Phase 2 reveal.
                    </span>
                  ) : (
                    <div className="kv-list">
                      {auctionPendingPreimages.slice(0, 3).map((entry, idx) => {
                        const key = `pending:${entry.auctionId}:${entry.bidSeq}:${entry.saltHex.slice(0, 12)}`;
                        const payloadJson = JSON.stringify({
                          auctionId: entry.auctionId,
                          bidSeq: entry.bidSeq,
                          maxPriceMicro: entry.maxPriceMicro,
                          escrowMicro: entry.escrowMicro,
                          saltHex: entry.saltHex,
                        });
                        return (
                          <div key={`${key}-${idx}`} className="kv-list">
                            <div className="kv-row space-meta num">
                              <span>
                                Bid #{entry.bidSeq} (Pending) {"\u00B7"}{" "}
                                {formatUsd(parseBigIntSafe(entry.escrowMicro))} @{" "}
                                {formatUsd(parseBigIntSafe(entry.maxPriceMicro), false, 3)}
                              </span>
                              <button
                                type="button"
                                className="btn btn-xs"
                                onClick={() => {
                                  if (typeof navigator !== "undefined" && navigator.clipboard) {
                                    void navigator.clipboard.writeText(payloadJson);
                                  }
                                  setCopiedPreimageKey(key);
                                }}
                              >
                                {copiedPreimageKey === key ? "Copied Preimage" : "Copy Preimage"}
                              </button>
                            </div>
                            <code className="mono space-meta">
                              salt: {entry.saltHex.slice(0, 16)}
                              {"\u2026"}
                              {entry.saltHex.slice(-12)}
                            </code>
                          </div>
                        );
                      })}
                      {auctionPreimages.slice(0, 3).map((entry, idx) => {
                        const key = `${entry.auctionId}:${entry.bidSeq}:${entry.saltHex.slice(0, 12)}`;
                        const payloadJson = JSON.stringify({
                          auctionId: entry.auctionId,
                          bidSeq: entry.bidSeq,
                          maxPriceMicro: entry.maxPriceMicro,
                          escrowMicro: entry.escrowMicro,
                          saltHex: entry.saltHex,
                        });
                        return (
                          <div key={`${key}-${idx}`} className="kv-list">
                            <div className="kv-row space-meta num">
                              <span>
                                Bid #{entry.bidSeq}
                                {entry.status === "archived" ? " (archived)" : ""} {"\u00B7"}{" "}
                                {formatUsd(parseBigIntSafe(entry.escrowMicro))} @{" "}
                                {formatUsd(parseBigIntSafe(entry.maxPriceMicro), false, 3)}
                              </span>
                              <button
                                type="button"
                                className="btn btn-xs"
                                onClick={() => {
                                  if (typeof navigator !== "undefined" && navigator.clipboard) {
                                    void navigator.clipboard.writeText(payloadJson);
                                  }
                                  setCopiedPreimageKey(key);
                                }}
                              >
                                {copiedPreimageKey === key ? "Copied Preimage" : "Copy Preimage"}
                              </button>
                            </div>
                            <code className="mono space-meta">
                              salt: {entry.saltHex.slice(0, 16)}
                              {"\u2026"}
                              {entry.saltHex.slice(-12)}
                            </code>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </aside>
      </div>

      {/* 4-Gate Core Vault Graduation HUD */}
      <GraduationHud graduation={effectiveAuction.graduation} xrayMode={xrayMode} />

      {/* Electric Mint Cyan Tactile ExecutionSheet for 0x89..0x90 */}
      <ExecutionSheet
        open={sheetAction !== null}
        onClose={() => setSheetAction(null)}
        pillar="launch"
        badge={sheetBadge}
        title={sheetTitle}
        subtitle={`Anti-bundle Fair-Genesis (${formatTargetKindLabel(
          effectiveAuction.targetKind
        )}) · Uniform clearing & zero sniper advantage.`}
        footer={
          <>
            <button
              type="button"
              className="btn btn-md"
              onClick={() => setSheetAction(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sheet-primary"
              disabled={stage3.submitting}
              onClick={sheetExecute}
            >
              {stage3.submitting ? "Submitting..." : "Confirm & Execute"}
            </button>
          </>
        }
      >
        {sheetAction?.kind === "commit" && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Sealed Bid Escrow</span>
                <strong className="num">{formatUsd(parsedCommitMicro)} USDC</strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Max Clearing Price Cap</span>
                <strong className="num">{formatUsd(maxPriceMicro, false, 3)}</strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Phase-1 Protocol Fee</span>
                <strong className="num">0.00%</strong>
              </div>
              {isDesk && (
                <div className="sheet-ledger-row">
                  <span>VRF Random Close Window</span>
                  <strong className="num">150..270 slots</strong>
                </div>
              )}
            </div>
          </div>
        )}

        {sheetAction?.kind === "cancel" && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Escrowed USDC</span>
                <strong className="num">
                  {formatUsd(parseBigIntSafe(sheetAction.receipt.escrowUsdcMicro))}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Quadratic Anti-Spoof Fee</span>
                <strong className="num">
                  {((effectiveAuction.phase === GENESIS_PHASE_SETTLED ? 1_000 : cancelInfo.penaltyBps) / 100).toFixed(2)}%{" "}
                  {isDesk ? "(100% to POL)" : "(100% to pool)"}
                </strong>
              </div>
            </div>
          </div>
        )}

        {sheetAction?.kind === "reveal" && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Bid Sequence</span>
                <strong className="num">#{sheetAction.receipt.bidSeq}</strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Escrowed USDC</span>
                <strong className="num">
                  {formatUsd(parseBigIntSafe(sheetAction.receipt.escrowUsdcMicro))}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Clearing Price</span>
                <strong className="num">
                  {formatUsd(parseBigIntSafe(effectiveAuction.lastClearingPriceMicro, floorMicro), false, 3)}
                </strong>
              </div>
            </div>
          </div>
        )}

        {sheetAction?.kind === "earlySell" && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Locked Allocation</span>
                <strong className="num">
                  {formatLots(parseBigIntSafe(sheetAction.receipt.allocatedLots))} lots
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Profit-Only Skim Policy</span>
                <strong className="num">0% loss / 20% [1.0–1.5x] / 65% &gt;1.5x</strong>
              </div>
            </div>
          </div>
        )}

        {sheetAction?.kind === "claimVested" && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Claimable Classic SPL</span>
                <strong className="num">
                  {formatLots(parseBigIntSafe(sheetAction.receipt.allocatedLots))} lots
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Vested Exit Tax</span>
                <strong className="num">0.00%</strong>
              </div>
            </div>
          </div>
        )}

        {sheetAction?.kind === "challengeTee" && (
          <div className="sheet-structured-details">
            <div className="sheet-toggle-row">
              <button
                type="button"
                className={`chip chip-btn ${teeChallengeMode === 0 ? "is-active" : ""}`}
                onClick={() => setTeeChallengeMode(0)}
              >
                Verify Sum-Tree Inclusion
              </button>
              <button
                type="button"
                className={`chip chip-btn ${teeChallengeMode === 1 ? "is-active" : ""}`}
                onClick={() => setTeeChallengeMode(1)}
              >
                Slash Omission Bounty
              </button>
            </div>
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>TEE Watcher Bond at Stake</span>
                <strong className="num">
                  {formatUsd(parseBigIntSafe(effectiveAuction.teeBondMicro), false, 0)}
                </strong>
              </div>
              <div className="sheet-ledger-row">
                <span>Root Bid Count Parity</span>
                <strong className="num">
                  {effectiveAuction.rootBidCount} / {effectiveAuction.bidCount}
                </strong>
              </div>
            </div>
          </div>
        )}

        {(sheetAction?.kind === "abortRefund" ||
          sheetAction?.kind === "disposeUnrevealed" ||
          sheetAction?.kind === "claimBond") && (
          <div className="sheet-structured-details">
            <div className="sheet-ledger">
              <div className="sheet-ledger-row">
                <span>Auction</span>
                <strong>{effectiveAuction.title}</strong>
              </div>
              <div className="sheet-ledger-row">
                <span>TEE Bond Status</span>
                <strong className="num">
                  {formatUsd(parseBigIntSafe(effectiveAuction.teeBondMicro), false, 0)}
                </strong>
              </div>
            </div>
          </div>
        )}
      </ExecutionSheet>
    </main>
  );
};

export default FairGenesisArena;
