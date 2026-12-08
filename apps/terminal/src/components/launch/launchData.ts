import type {
  FairGenesisAuctionDto,
  GenesisBidReceiptDto,
} from "../../engine/stage3Types";

export type GenesisPhaseCode = 0 | 1 | 2 | 3 | 4 | 5 | 6;
export type GenesisTargetKind = 0 | 1 | 2 | 3;
export type GenesisBidStatus = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export const GENESIS_PHASE_INIT = 0 as const;
export const GENESIS_PHASE_P1_OPEN = 1 as const;
export const GENESIS_PHASE_P1_CHALLENGE = 2 as const;
export const GENESIS_PHASE_P2_CCA = 3 as const;
export const GENESIS_PHASE_SETTLED = 4 as const;
export const GENESIS_PHASE_ABORTED = 5 as const;
export const GENESIS_PHASE_TEE_FALLBACK_REVEAL = 6 as const;

export const BID_STATUS_COMMITTED = 0 as const;
export const BID_STATUS_REVEALED = 1 as const;
export const BID_STATUS_CUSTODY_LOCKED = 2 as const;
export const BID_STATUS_EARLY_EXITED_POL = 3 as const;
export const BID_STATUS_CLAIMED = 4 as const;
export const BID_STATUS_CANCELLED = 5 as const;
export const BID_STATUS_REFUNDED = 6 as const;

export interface GenesisAuctionView {
  id: string;
  pubkey: string;
  auctionId: number;
  symbol: string;
  title: string;
  subtitle: string;
  simpleSubtitle?: string;
  targetKind: GenesisTargetKind;
  targetMintOrMarket: string;
  phase: GenesisPhaseCode;
  currentSlot: number;
  startSlot: number;
  wMinSlot: number;
  wMaxSlot: number;
  p1CloseSlot: number;
  challengeEndSlot: number;
  p2EndSlot: number;
  p2RevealEndSlot: number;
  vestEndSlot: number;
  currentP2Epoch: number;
  totalSupplyLots: string;
  p1SupplyLots: string;
  p2SupplyLots: string;
  allocatedSupplyLots: string;
  anchorFloorPriceMicro: string;
  p1ClearingPriceMicro: string;
  lastClearingPriceMicro: string;
  organicQuorumMicro: string;
  totalEscrowedUsdcMicro: string;
  totalClearedUsdcMicro: string;
  polUsdcMicro: string;
  polTokenLots: string;
  maxBidUsdcMicro: string;
  antiSpamFeeMicro: string;
  teeBondMicro: string;
  teeSlashed: number;
  p1FeeBps: number;
  p2FeeBps: number;
  skimTier1Bps: number;
  skimTier2Bps: number;
  bidCount: number;
  rootBidCount: number;
  revealedCount: number;
  cancelledCount: number;
  p1QuorumMet: boolean;
  rootTotalEscrowMicro: string;
  sumTreeRootHex: string;
  commitChainHashHex: string;
  epochClearingPricesMicro: readonly string[];
  epochAllocatedLots: readonly string[];
  epochRaisedUsdcMicro: readonly string[];
  /** Stage 2/4 MFG-ABE telemetry */
  p1EndBidSeq?: number;
  p1RevealEndSlot?: number;
  p2ClearingLocked?: boolean;
  p2RevealedPendingSettle?: number;
  polReserveLots?: string;
  treasuryUsdcMicro?: string;
  belowFloorEscrowMicro?: string;
  vrfPayloadSizeBytes?: number;
  priceHistogramUsdc?: readonly string[];
  graduation: GraduationTelemetryView;
}

export interface GenesisBidReceiptView {
  pubkey: string;
  auctionId: number;
  bidSeq: number;
  bidder: string;
  bidCommitHex: string;
  escrowUsdcMicro: string;
  maxPriceMicro: string;
  allocatedLots: string;
  entryPriceMicro: string;
  refundUsdcMicro: string;
  commitSlot: number;
  bucketIdx: number;
  status: GenesisBidStatus;
  phaseFilled: number;
}

export interface GraduationTelemetryView {
  marketId: number;
  clusterId: number;
  symbol: string;
  dEffMicroUsdc: string;
  dEffTargetMicroUsdc: string;
  burnedFeesMicroUsdc: string;
  burnedFeesTargetMicroUsdc: string;
  lockedBondMicroUsdc: string;
  lockedBondTargetMicroUsdc: string;
  activeHours: number;
  targetActiveHours: number;
  uniqueTraders: number;
  targetUniqueTraders: number;
  mlpDepthMicroUsdc: string;
  mtailDepthMicroUsdc: string;
  clusterOiNotionalMicro: string;
  maxClusterOiMicro: string;
  marketTier: 0 | 1 | 2;
}

export interface EarlySellPreview {
  grossUsdcMicro: bigint;
  feeUsdcMicro: bigint;
  profitSkimMicro: bigint;
  netPayoutMicro: bigint;
  isStopLoss: boolean;
  appliedTierLabel: string;
}

export function parseBigIntSafe(raw: string | bigint | number | undefined | null, fallback = 0n): bigint {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number") return Number.isFinite(raw) ? BigInt(Math.trunc(raw)) : fallback;
  try {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? BigInt(trimmed) : fallback;
  } catch {
    return fallback;
  }
}

export function computeUnrevealedCommittedCount(
  bidCount: number,
  cancelledCount: number,
  revealedCount: number
): number {
  return Math.max(0, bidCount - cancelledCount - revealedCount);
}

/**
 * Quadratic anti-spoof cancel penalty in [50..=500 bps] (`0.5% -> 5.0%`),
 * matching `crates/meridian-structured-core/src/genesis.rs::compute_cancel_penalty_bps`.
 */
export function computeCancelPenaltyBps(
  currentSlot: number,
  startSlot: number,
  wMinSlot: number
): { penaltyBps: number; closed: boolean } {
  if (currentSlot >= wMinSlot) {
    return { penaltyBps: 500, closed: true };
  }
  const elapsed = Math.max(0, currentSlot - startSlot);
  const window = Math.max(1, wMinSlot - startSlot);
  const t = Math.min(1, elapsed / window);
  const penaltyBps = Math.round(50 + 450 * t * t);
  return { penaltyBps: Math.max(50, Math.min(500, penaltyBps)), closed: false };
}

/**
 * Progressive profit-only anti-flip skim (`20%` on `[1.0x..1.5x]`, `65%` `> 1.5x`, `0%` on stop-losses),
 * matching `crates/meridian-structured-core/src/genesis.rs::compute_profit_only_skim_micro`.
 */
export function computeProfitOnlyEarlySellPreview(params: {
  lotsToSell: bigint;
  spotPriceMicro: bigint;
  entryPriceMicro: bigint;
  p2FeeBps?: number;
  skimTier1Bps?: number;
  skimTier2Bps?: number;
}): EarlySellPreview {
  const {
    lotsToSell,
    spotPriceMicro,
    entryPriceMicro,
    p2FeeBps = 50,
    skimTier1Bps = 2_000,
    skimTier2Bps = 6_500,
  } = params;

  if (lotsToSell <= 0n || spotPriceMicro <= 0n) {
    return {
      grossUsdcMicro: 0n,
      feeUsdcMicro: 0n,
      profitSkimMicro: 0n,
      netPayoutMicro: 0n,
      isStopLoss: true,
      appliedTierLabel: "0% Stop-Loss Protection",
    };
  }

  const rawOut = (lotsToSell * spotPriceMicro) / 1_000_000n;
  const feeUsdcMicro = (rawOut * BigInt(p2FeeBps) + 9_999n) / 10_000n;
  const grossUsdcMicro = rawOut > feeUsdcMicro ? rawOut - feeUsdcMicro : 0n;
  const costBasisMicro = (lotsToSell * entryPriceMicro) / 1_000_000n;

  if (grossUsdcMicro <= costBasisMicro || costBasisMicro <= 0n) {
    return {
      grossUsdcMicro,
      feeUsdcMicro,
      profitSkimMicro: 0n,
      netPayoutMicro: grossUsdcMicro,
      isStopLoss: true,
      appliedTierLabel: "0% Exit Tax — Stop-losses are ALWAYS free on MERIDIAN.",
    };
  }

  const tier1Cap = (costBasisMicro * 15_000n) / 10_000n;
  const tier1Profit = (grossUsdcMicro < tier1Cap ? grossUsdcMicro : tier1Cap) - costBasisMicro;
  const tier2Profit = grossUsdcMicro > tier1Cap ? grossUsdcMicro - tier1Cap : 0n;
  const skim1 = (tier1Profit * BigInt(skimTier1Bps) + 9_999n) / 10_000n;
  const skim2 = (tier2Profit * BigInt(skimTier2Bps) + 9_999n) / 10_000n;
  const rawSkim = skim1 + skim2;
  const maxSkim = grossUsdcMicro - costBasisMicro;
  const profitSkimMicro = rawSkim > maxSkim ? maxSkim : rawSkim;
  const netPayoutMicro = grossUsdcMicro > profitSkimMicro ? grossUsdcMicro - profitSkimMicro : 0n;

  const appliedTierLabel =
    tier2Profit > 0n
      ? "20% on 1.0x–1.5x gain + 65% above 1.5x -> 100% routed to POL"
      : "20% on 1.0x–1.5x gain -> 100% routed to POL";

  return {
    grossUsdcMicro,
    feeUsdcMicro,
    profitSkimMicro,
    netPayoutMicro,
    isStopLoss: false,
    appliedTierLabel,
  };
}

/**
 * Live constant-product POL early-sell quote matching `execute_pol_early_sell_with_min_out`
 * in `crates/meridian-structured-core/src/genesis.rs`.
 * Strictly computed from `lotsToSell` and on-chain `(polUsdcMicro, polTokenLots)` reserves,
 * completely independent of any hypothetical UI price-multiplier slider.
 */
export function computeLivePolEarlySellQuote(params: {
  lotsToSell: bigint;
  entryPriceMicro: bigint;
  polUsdcMicro: bigint;
  polTokenLots: bigint;
  p2FeeBps?: number;
  skimTier1Bps?: number;
  skimTier2Bps?: number;
  fixtureScaledLots?: boolean;
}): EarlySellPreview {
  const {
    lotsToSell,
    entryPriceMicro,
    polUsdcMicro,
    polTokenLots,
    p2FeeBps = 50,
    skimTier1Bps = 2_000,
    skimTier2Bps = 6_500,
    fixtureScaledLots = false,
  } = params;

  if (lotsToSell <= 0n || polUsdcMicro <= 0n || polTokenLots <= 0n) {
    return {
      grossUsdcMicro: 0n,
      feeUsdcMicro: 0n,
      profitSkimMicro: 0n,
      netPayoutMicro: 0n,
      isStopLoss: true,
      appliedTierLabel: "0% Stop-Loss Protection",
    };
  }

  const newT = polTokenLots + lotsToSell;
  // Round newU UP so invariant k = u * t never decreases (matches Rust mul_div_u128_ceil).
  const newU = (polUsdcMicro * polTokenLots + newT - 1n) / newT;
  const rawOut = polUsdcMicro > newU ? polUsdcMicro - newU : 0n;
  const feeUsdcMicro = (rawOut * BigInt(p2FeeBps) + 9_999n) / 10_000n;
  const grossUsdcMicro = rawOut > feeUsdcMicro ? rawOut - feeUsdcMicro : 0n;

  const rawCostBasis = lotsToSell * entryPriceMicro;
  const costBasisMicro = fixtureScaledLots ? rawCostBasis / 1_000_000n : rawCostBasis;

  if (grossUsdcMicro <= costBasisMicro || costBasisMicro <= 0n) {
    return {
      grossUsdcMicro,
      feeUsdcMicro,
      profitSkimMicro: 0n,
      netPayoutMicro: grossUsdcMicro,
      isStopLoss: true,
      appliedTierLabel: "0% Exit Tax — Stop-losses are ALWAYS free on MERIDIAN.",
    };
  }

  const tier1Cap = (costBasisMicro * 15_000n) / 10_000n;
  const tier1Profit = (grossUsdcMicro < tier1Cap ? grossUsdcMicro : tier1Cap) - costBasisMicro;
  const tier2Profit = grossUsdcMicro > tier1Cap ? grossUsdcMicro - tier1Cap : 0n;
  const skim1 = (tier1Profit * BigInt(skimTier1Bps) + 9_999n) / 10_000n;
  const skim2 = (tier2Profit * BigInt(skimTier2Bps) + 9_999n) / 10_000n;
  const rawSkim = skim1 + skim2;
  const maxSkim = grossUsdcMicro - costBasisMicro;
  const profitSkimMicro = rawSkim > maxSkim ? maxSkim : rawSkim;
  const netPayoutMicro = grossUsdcMicro > profitSkimMicro ? grossUsdcMicro - profitSkimMicro : 0n;

  const appliedTierLabel =
    tier2Profit > 0n
      ? "20% on 1.0x–1.5x gain + 65% above 1.5x -> 100% routed to POL"
      : "20% on 1.0x–1.5x gain -> 100% routed to POL";

  return {
    grossUsdcMicro,
    feeUsdcMicro,
    profitSkimMicro,
    netPayoutMicro,
    isStopLoss: false,
    appliedTierLabel,
  };
}

/**
 * 4-Gate Graduation Backstop Cap formula: `0.80 * (Burned Fees + Locked Bond)`.
 */
export function computeGraduationBackstopCapMicro(
  burnedFeesMicro: bigint,
  lockedBondMicro: bigint
): bigint {
  return ((burnedFeesMicro + lockedBondMicro) * 8_000n) / 10_000n;
}

export function isVrfHazardActive(auction: GenesisAuctionView): boolean {
  return (
    auction.phase === GENESIS_PHASE_P1_OPEN &&
    auction.currentSlot >= auction.wMinSlot &&
    auction.currentSlot <= auction.wMaxSlot
  );
}

export function formatPhaseLabel(phase: GenesisPhaseCode, isDesk = true): string {
  if (!isDesk) {
    switch (phase) {
      case GENESIS_PHASE_INIT:
        return "Opening Soon";
      case GENESIS_PHASE_P1_OPEN:
        return "Open for Bids";
      case GENESIS_PHASE_P1_CHALLENGE:
        return "Safety Check";
      case GENESIS_PHASE_P2_CCA:
        return "Price Discovery";
      case GENESIS_PHASE_SETTLED:
        return "Live & Graduated";
      case GENESIS_PHASE_ABORTED:
        return "Refund Available";
      case GENESIS_PHASE_TEE_FALLBACK_REVEAL:
        return "Safety Check";
    }
  }
  switch (phase) {
    case GENESIS_PHASE_INIT:
      return "Initializing";
    case GENESIS_PHASE_P1_OPEN:
      return "Act 1 · Sealed Window";
    case GENESIS_PHASE_P1_CHALLENGE:
      return "Act 1 · TEE Challenge (50 slots)";
    case GENESIS_PHASE_P2_CCA:
      return "Act 2 · 20-Epoch CCA";
    case GENESIS_PHASE_SETTLED:
      return "Act 3 · Protected Unlock";
    case GENESIS_PHASE_ABORTED:
      return "Aborted · 100% Refund";
    case GENESIS_PHASE_TEE_FALLBACK_REVEAL:
      return "TEE Fallback Reveal";
  }
}

export function formatTargetKindLabel(kind: GenesisTargetKind): string {
  switch (kind) {
    case 0:
      return "Spot Token";
    case 1:
      return "Perpetual";
    case 2:
      return "Prediction Market";
    case 3:
      return "Structured Note";
  }
}

export interface GenesisPhaseMeta {
  readonly phase: GenesisPhaseCode;
  readonly label: string;
  readonly summary: string;
  readonly opcode: string;
}

export const ALL_GENESIS_PHASES: readonly GenesisPhaseMeta[] = [
  { phase: 0, label: "Initializing", summary: "Auction PDA & TEE bond locked", opcode: "0x88" },
  { phase: 1, label: "Sealed Window", summary: "Blind SHA-256 bids & 150..270 slot VRF jitter", opcode: "0x89 / 0x8A / 0x8B" },
  { phase: 2, label: "TEE Challenge", summary: "50-slot omission challenge & slash bounty", opcode: "0x8C" },
  { phase: 3, label: "20-Epoch CCA", summary: "Reveal & uniform clearing epochs", opcode: "0x8D" },
  { phase: 4, label: "Settled & Vesting", summary: "Profit-Only POL early exit or vested claim", opcode: "0x8E / 0x8F / 0x90" },
  { phase: 5, label: "Aborted Refund", summary: "100% quorum-unmet escrow refund", opcode: "0x8D / 0x90" },
  { phase: 6, label: "TEE Fallback Reveal", summary: "Fallback TEE reveal & clearing", opcode: "0x8C / 0x8D" },
];

export function formatAuctionSubtitle(
  auction: Pick<GenesisAuctionView, "subtitle" | "simpleSubtitle">,
  isDesk: boolean
): string {
  if (isDesk) return auction.subtitle;
  if (auction.simpleSubtitle) return auction.simpleSubtitle;
  return auction.subtitle
    .replace(/\b20-Epoch CCA\b/gi, "Uniform")
    .replace(/\b50-slot TEE omission challenge\b/gi, "Safety verification")
    .replace(/\b176B VRF seal\b/gi, "Sealed close")
    .replace(/\b(?:VRF|TEE|CCA)\b/gi, "Fair Launch");
}

export function formatSlotsCountdown(
  targetSlot: number,
  currentSlot: number,
  isDesk = true
): string {
  const rem = Math.max(0, targetSlot - currentSlot);
  if (rem === 0) return isDesk ? "0 slots (Reached)" : "Reached";
  const approxSec = Math.round(rem * 0.4);
  if (approxSec >= 3_600) {
    const h = Math.floor(approxSec / 3_600);
    const m = Math.floor((approxSec % 3_600) / 60);
    return isDesk ? `${rem} slots (~${h}h ${m}m)` : `~${h}h ${m}m`;
  }
  if (approxSec >= 60) {
    const m = Math.floor(approxSec / 60);
    const s = approxSec % 60;
    return isDesk ? `${rem} slots (~${m}m ${s}s)` : `~${m}m ${s}s`;
  }
  return isDesk ? `${rem} slots (~${approxSec}s)` : `~${approxSec}s`;
}

export function computeDeterministicCommitHex(
  auctionId: number,
  bidSeq: number,
  escrowMicro: bigint,
  maxPriceMicro: bigint
): string {
  const seed = `${auctionId}:${bidSeq}:${escrowMicro.toString()}:${maxPriceMicro.toString()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < seed.length; i += 1) {
    const c = seed.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return (
    h1.toString(16).padStart(8, "0") +
    h2.toString(16).padStart(8, "0") +
    (h1 ^ h2).toString(16).padStart(8, "0") +
    ((h1 + h2) >>> 0).toString(16).padStart(8, "0")
  ).padEnd(64, "a");
}

function makeDemoEpochs(
  floorMicro: number,
  clearedCount: number,
  peakMult: number
): { prices: string[]; lots: string[]; raised: string[] } {
  const prices: string[] = [];
  const lots: string[] = [];
  const raised: string[] = [];
  for (let i = 0; i < 20; i += 1) {
    if (i < clearedCount) {
      const progress = (i + 1) / 20;
      const px = Math.round(floorMicro * (1 + (peakMult - 1) * (0.35 + 0.65 * progress)));
      const epochLots = 40_000_000_000; // 40,000 lots (1e6)
      const epochUsd = Math.round((epochLots / 1_000_000) * px);
      prices.push(String(px));
      lots.push(String(epochLots));
      raised.push(String(epochUsd));
    } else {
      prices.push("0");
      lots.push("0");
      raised.push("0");
    }
  }
  return { prices, lots, raised };
}

export function createInitialFairGenesisFixtures(): {
  auctions: GenesisAuctionView[];
  receipts: GenesisBidReceiptView[];
} {
  const eSolSq = makeDemoEpochs(1_000_000, 0, 1.32);
  const eJupCca = makeDemoEpochs(500_000, 12, 1.48);
  const eSettled = makeDemoEpochs(1_000_000, 20, 1.38);

  const auctions: GenesisAuctionView[] = [
    {
      id: "fg-sol2-perp",
      pubkey: "FGA1111111111111111111111111111111111111111",
      auctionId: 101,
      symbol: "SOL2-PERP",
      title: "SOL² Volatility Equation Perp",
      subtitle: "Fair-Genesis sealed launch for permissionless quadratic SOL² perpetual",
      simpleSubtitle: "Fair Launch sealed bidding for permissionless SOL² perpetual",
      targetKind: 1,
      targetMintOrMarket: "MktEqSolSq111111111111111111111111111111111",
      phase: GENESIS_PHASE_P1_OPEN,
      currentSlot: 318_162,
      startSlot: 318_000,
      wMinSlot: 318_150,
      wMaxSlot: 318_270,
      p1CloseSlot: 0,
      challengeEndSlot: 318_320,
      p2EndSlot: 318_720,
      p2RevealEndSlot: 318_820,
      vestEndSlot: 320_980,
      currentP2Epoch: 0,
      totalSupplyLots: "1000000000000",
      p1SupplyLots: "200000000000",
      p2SupplyLots: "800000000000",
      allocatedSupplyLots: "0",
      anchorFloorPriceMicro: "1000000",
      p1ClearingPriceMicro: "0",
      lastClearingPriceMicro: "1000000",
      organicQuorumMicro: "22000000000",
      totalEscrowedUsdcMicro: "18450000000",
      totalClearedUsdcMicro: "0",
      polUsdcMicro: "2500000000",
      polTokenLots: "250000000000",
      maxBidUsdcMicro: "25000000000",
      antiSpamFeeMicro: "50000",
      teeBondMicro: "25000000000",
      teeSlashed: 0,
      p1FeeBps: 0,
      p2FeeBps: 50,
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
      bidCount: 42,
      rootBidCount: 42,
      revealedCount: 0,
      cancelledCount: 2,
      p1QuorumMet: false,
      rootTotalEscrowMicro: "18450000000",
      sumTreeRootHex: "8f3c21a9e0147b55c28d9311aa6e4091f8c27b65d0319aa4e51288cc0192b40e",
      commitChainHashHex: "4c92a7118be304f61a7e9980cc12b403f7a81c229055de41b00891f2a773c109",
      epochClearingPricesMicro: eSolSq.prices,
      epochAllocatedLots: eSolSq.lots,
      epochRaisedUsdcMicro: eSolSq.raised,
      p1EndBidSeq: 42,
      p1RevealEndSlot: 318_390,
      p2ClearingLocked: false,
      p2RevealedPendingSettle: 0,
      polReserveLots: "250000000000",
      treasuryUsdcMicro: "1250000000",
      belowFloorEscrowMicro: "840000000",
      vrfPayloadSizeBytes: 176,
      priceHistogramUsdc: [
        "1200000000", "1850000000", "2400000000", "3100000000",
        "2850000000", "2200000000", "1900000000", "1450000000",
        "950000000", "550000000",
      ],
      graduation: {
        marketId: 32_770,
        clusterId: 2,
        symbol: "SOL2-PERP",
        dEffMicroUsdc: "18450000000",
        dEffTargetMicroUsdc: "25000000000",
        burnedFeesMicroUsdc: "1840000000",
        burnedFeesTargetMicroUsdc: "2500000000",
        lockedBondMicroUsdc: "5000000000",
        lockedBondTargetMicroUsdc: "5000000000",
        activeHours: 54,
        targetActiveHours: 73,
        uniqueTraders: 14,
        targetUniqueTraders: 10,
        mlpDepthMicroUsdc: "42000000000",
        mtailDepthMicroUsdc: "16500000000",
        clusterOiNotionalMicro: "180000000000",
        maxClusterOiMicro: "400000000000",
        marketTier: 0,
      },
    },
    {
      id: "fg-jup-range",
      pubkey: "FGA2222222222222222222222222222222222222222",
      auctionId: 102,
      symbol: "JUP-CCA-R2",
      title: "JUP 16-Outcome Range Launch",
      subtitle: "20-Epoch CCA uniform clearing & retail rollover in progress",
      simpleSubtitle: "Uniform price discovery & retail rollover in progress",
      targetKind: 2,
      targetMintOrMarket: "MktHypJup1111111111111111111111111111111111",
      phase: GENESIS_PHASE_P2_CCA,
      currentSlot: 318_510,
      startSlot: 318_000,
      wMinSlot: 318_150,
      wMaxSlot: 318_270,
      p1CloseSlot: 318_214,
      challengeEndSlot: 318_264,
      p2EndSlot: 318_714,
      p2RevealEndSlot: 318_814,
      vestEndSlot: 320_974,
      currentP2Epoch: 12,
      totalSupplyLots: "1000000000000",
      p1SupplyLots: "220000000000",
      p2SupplyLots: "780000000000",
      allocatedSupplyLots: "680000000000",
      anchorFloorPriceMicro: "500000",
      p1ClearingPriceMicro: "615000",
      lastClearingPriceMicro: "692000",
      organicQuorumMicro: "22000000000",
      totalEscrowedUsdcMicro: "64200000000",
      totalClearedUsdcMicro: "41800000000",
      polUsdcMicro: "14600000000",
      polTokenLots: "210000000000",
      maxBidUsdcMicro: "25000000000",
      antiSpamFeeMicro: "50000",
      teeBondMicro: "25000000000",
      teeSlashed: 0,
      p1FeeBps: 0,
      p2FeeBps: 50,
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
      bidCount: 118,
      rootBidCount: 118,
      revealedCount: 96,
      cancelledCount: 4,
      p1QuorumMet: true,
      rootTotalEscrowMicro: "64200000000",
      sumTreeRootHex: "1e82ab019f44d0921849ca55129ff80172bc3a9488110e5c22719a44b3c012ef",
      commitChainHashHex: "90a4fe12bc778401e2349188aa0499bc1028374655ab9900cdef1234567890ab",
      epochClearingPricesMicro: eJupCca.prices,
      epochAllocatedLots: eJupCca.lots,
      epochRaisedUsdcMicro: eJupCca.raised,
      p1EndBidSeq: 64,
      p1RevealEndSlot: 318_334,
      p2ClearingLocked: false,
      p2RevealedPendingSettle: 18,
      polReserveLots: "210000000000",
      treasuryUsdcMicro: "3200000000",
      belowFloorEscrowMicro: "1920000000",
      vrfPayloadSizeBytes: 176,
      priceHistogramUsdc: [
        "3200000000", "5100000000", "7400000000", "9800000000",
        "11200000000", "9400000000", "7200000000", "5100000000",
        "3400000000", "2400000000",
      ],
      graduation: {
        marketId: 32_771,
        clusterId: 3,
        symbol: "JUP-CCA-R2",
        dEffMicroUsdc: "41800000000",
        dEffTargetMicroUsdc: "25000000000",
        burnedFeesMicroUsdc: "2940000000",
        burnedFeesTargetMicroUsdc: "2500000000",
        lockedBondMicroUsdc: "7500000000",
        lockedBondTargetMicroUsdc: "5000000000",
        activeHours: 76,
        targetActiveHours: 73,
        uniqueTraders: 38,
        targetUniqueTraders: 10,
        mlpDepthMicroUsdc: "88000000000",
        mtailDepthMicroUsdc: "26000000000",
        clusterOiNotionalMicro: "220000000000",
        maxClusterOiMicro: "350000000000",
        marketTier: 1,
      },
    },
    {
      id: "fg-mbasis-v2",
      pubkey: "FGA3333333333333333333333333333333333333333",
      auctionId: 103,
      symbol: "mBASIS-PRIME",
      title: "mBASIS Prime Genesis Allocation",
      subtitle: "Settled uniform price · Vault-custodied vesting & profit-only POL exit live",
      simpleSubtitle: "Settled uniform price · Protected vesting & flexible early exit live",
      targetKind: 3,
      targetMintOrMarket: "MktMbasisPrime11111111111111111111111111111",
      phase: GENESIS_PHASE_SETTLED,
      currentSlot: 319_450,
      startSlot: 318_000,
      wMinSlot: 318_150,
      wMaxSlot: 318_270,
      p1CloseSlot: 318_198,
      challengeEndSlot: 318_248,
      p2EndSlot: 318_698,
      p2RevealEndSlot: 318_798,
      vestEndSlot: 320_958,
      currentP2Epoch: 20,
      totalSupplyLots: "1000000000000",
      p1SupplyLots: "250000000000",
      p2SupplyLots: "750000000000",
      allocatedSupplyLots: "1000000000000",
      anchorFloorPriceMicro: "1000000",
      p1ClearingPriceMicro: "1120000",
      lastClearingPriceMicro: "1380000",
      organicQuorumMicro: "22000000000",
      totalEscrowedUsdcMicro: "118500000000",
      totalClearedUsdcMicro: "108400000000",
      polUsdcMicro: "42000000000",
      polTokenLots: "30400000000",
      maxBidUsdcMicro: "50000000000",
      antiSpamFeeMicro: "50000",
      teeBondMicro: "25000000000",
      teeSlashed: 0,
      p1FeeBps: 0,
      p2FeeBps: 50,
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
      bidCount: 164,
      rootBidCount: 164,
      revealedCount: 155,
      cancelledCount: 6,
      p1QuorumMet: true,
      rootTotalEscrowMicro: "118500000000",
      sumTreeRootHex: "77bc4501aa99c10288ef32109844cc71002399ab4411223344556677889900aa",
      commitChainHashHex: "bb22110099887766554433221100ffeeddccbbaa99887766554433221100aabb",
      epochClearingPricesMicro: eSettled.prices,
      epochAllocatedLots: eSettled.lots,
      epochRaisedUsdcMicro: eSettled.raised,
      p1EndBidSeq: 82,
      p1RevealEndSlot: 318_318,
      p2ClearingLocked: true,
      p2RevealedPendingSettle: 0,
      polReserveLots: "30400000000",
      treasuryUsdcMicro: "6400000000",
      belowFloorEscrowMicro: "0",
      vrfPayloadSizeBytes: 176,
      priceHistogramUsdc: [
        "5400000000", "8200000000", "11800000000", "16500000000",
        "19200000000", "17400000000", "14600000000", "11800000000",
        "8400000000", "5200000000",
      ],
      graduation: {
        marketId: 32_772,
        clusterId: 1,
        symbol: "mBASIS-PRIME",
        dEffMicroUsdc: "108400000000",
        dEffTargetMicroUsdc: "25000000000",
        burnedFeesMicroUsdc: "4620000000",
        burnedFeesTargetMicroUsdc: "2500000000",
        lockedBondMicroUsdc: "10000000000",
        lockedBondTargetMicroUsdc: "5000000000",
        activeHours: 96,
        targetActiveHours: 73,
        uniqueTraders: 64,
        targetUniqueTraders: 10,
        mlpDepthMicroUsdc: "145000000000",
        mtailDepthMicroUsdc: "48000000000",
        clusterOiNotionalMicro: "310000000000",
        maxClusterOiMicro: "600000000000",
        marketTier: 1,
      },
    },
    {
      id: "fg-merd-spot",
      pubkey: "FGA4444444444444444444444444444444444444444",
      auctionId: 104,
      symbol: "MERD-SPOT",
      title: "MERD Spot Token Fair-Genesis",
      subtitle: "50-slot TEE omission challenge live · 176B VRF seal finalized with 0 omissions",
      simpleSubtitle: "Safety verification live · Sealed close finalized with zero omissions",
      targetKind: 0,
      targetMintOrMarket: "MktSpotMerd11111111111111111111111111111111",
      phase: GENESIS_PHASE_P1_CHALLENGE,
      currentSlot: 318_212,
      startSlot: 318_000,
      wMinSlot: 318_150,
      wMaxSlot: 318_270,
      p1CloseSlot: 318_192,
      challengeEndSlot: 318_242,
      p2EndSlot: 318_692,
      p2RevealEndSlot: 318_792,
      vestEndSlot: 320_952,
      currentP2Epoch: 0,
      totalSupplyLots: "1000000000000",
      p1SupplyLots: "250000000000",
      p2SupplyLots: "750000000000",
      allocatedSupplyLots: "250000000000",
      anchorFloorPriceMicro: "250000",
      p1ClearingPriceMicro: "315000",
      lastClearingPriceMicro: "315000",
      organicQuorumMicro: "22000000000",
      totalEscrowedUsdcMicro: "34800000000",
      totalClearedUsdcMicro: "26100000000",
      polUsdcMicro: "8400000000",
      polTokenLots: "180000000000",
      maxBidUsdcMicro: "25000000000",
      antiSpamFeeMicro: "50000",
      teeBondMicro: "25000000000",
      teeSlashed: 0,
      p1FeeBps: 0,
      p2FeeBps: 50,
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
      bidCount: 86,
      rootBidCount: 86,
      revealedCount: 0,
      cancelledCount: 3,
      p1QuorumMet: true,
      rootTotalEscrowMicro: "34800000000",
      sumTreeRootHex: "55aa2190bcde4412f9801122cc3344556677889900aabbccddeeff1122334455",
      commitChainHashHex: "9182736455aabbccddeeff00112233445566778899aabbccddeeff0011223344",
      epochClearingPricesMicro: eSolSq.prices,
      epochAllocatedLots: eSolSq.lots,
      epochRaisedUsdcMicro: eSolSq.raised,
      p1EndBidSeq: 86,
      p1RevealEndSlot: 318_312,
      p2ClearingLocked: false,
      p2RevealedPendingSettle: 0,
      polReserveLots: "180000000000",
      treasuryUsdcMicro: "2100000000",
      belowFloorEscrowMicro: "1650000000",
      vrfPayloadSizeBytes: 176,
      priceHistogramUsdc: [
        "1800000000", "2900000000", "4400000000", "6200000000",
        "6800000000", "5100000000", "3400000000", "2100000000",
        "1300000000", "800000000",
      ],
      graduation: {
        marketId: 32_773,
        clusterId: 0,
        symbol: "MERD-SPOT",
        dEffMicroUsdc: "34800000000",
        dEffTargetMicroUsdc: "25000000000",
        burnedFeesMicroUsdc: "2650000000",
        burnedFeesTargetMicroUsdc: "2500000000",
        lockedBondMicroUsdc: "6500000000",
        lockedBondTargetMicroUsdc: "5000000000",
        activeHours: 74,
        targetActiveHours: 73,
        uniqueTraders: 48,
        targetUniqueTraders: 10,
        mlpDepthMicroUsdc: "64000000000",
        mtailDepthMicroUsdc: "22000000000",
        clusterOiNotionalMicro: "145000000000",
        maxClusterOiMicro: "350000000000",
        marketTier: 1,
      },
    },
  ];

  const receipts: GenesisBidReceiptView[] = [
    {
      pubkey: "GBR1010111111111111111111111111111111111111",
      auctionId: 101,
      bidSeq: 1,
      bidder: "YourWallet1111111111111111111111111111111",
      bidCommitHex: computeDeterministicCommitHex(101, 1, 1_000_000_000n, 1_250_000n),
      escrowUsdcMicro: "1000000000",
      maxPriceMicro: "1250000",
      allocatedLots: "0",
      entryPriceMicro: "0",
      refundUsdcMicro: "0",
      commitSlot: 318_042,
      bucketIdx: 9,
      status: BID_STATUS_COMMITTED,
      phaseFilled: 0,
    },
    {
      pubkey: "GBR1020111111111111111111111111111111111111",
      auctionId: 102,
      bidSeq: 14,
      bidder: "YourWallet1111111111111111111111111111111",
      bidCommitHex: computeDeterministicCommitHex(102, 14, 2_500_000_000n, 700_000n),
      escrowUsdcMicro: "2500000000",
      maxPriceMicro: "700000",
      allocatedLots: "1850000000",
      entryPriceMicro: "615000",
      refundUsdcMicro: "0",
      commitSlot: 318_088,
      bucketIdx: 14,
      status: BID_STATUS_CUSTODY_LOCKED,
      phaseFilled: 1,
    },
    {
      pubkey: "GBR1030111111111111111111111111111111111111",
      auctionId: 103,
      bidSeq: 22,
      bidder: "YourWallet1111111111111111111111111111111",
      bidCommitHex: computeDeterministicCommitHex(103, 22, 5_000_000_000n, 1_500_000n),
      escrowUsdcMicro: "0",
      maxPriceMicro: "1500000",
      allocatedLots: "3623188405",
      entryPriceMicro: "1380000",
      refundUsdcMicro: "0",
      commitSlot: 318_055,
      bucketIdx: 16,
      status: BID_STATUS_CUSTODY_LOCKED,
      phaseFilled: 2,
    },
  ];

  return { auctions, receipts };
}

export function fromStage3GenesisDto(dto: FairGenesisAuctionDto): GenesisAuctionView {
  return {
    id: dto.slug || String(dto.auctionId),
    pubkey: dto.pubkey,
    auctionId: dto.auctionId,
    symbol: dto.symbol,
    title: dto.title,
    subtitle: `${dto.targetKindLabel} Fair-Genesis · Uniform clearing & vault custody`,
    simpleSubtitle: `${dto.targetKindLabel} Fair Launch · Uniform clearing & protected custody`,
    targetKind: dto.targetKind,
    targetMintOrMarket: dto.targetMintOrMarket,
    phase: dto.phase,
    currentSlot: dto.currentSlot,
    startSlot: dto.startSlot,
    wMinSlot: dto.wMinSlot,
    wMaxSlot: dto.wMaxSlot,
    p1CloseSlot: dto.p1CloseSlot,
    challengeEndSlot: dto.challengeEndSlot,
    p2EndSlot: dto.p2EndSlot,
    p2RevealEndSlot: dto.p2RevealEndSlot,
    vestEndSlot: dto.vestEndSlot,
    currentP2Epoch: dto.currentP2Epoch,
    totalSupplyLots: dto.totalSupplyLots,
    p1SupplyLots: dto.p1SupplyLots,
    p2SupplyLots: dto.p2SupplyLots,
    allocatedSupplyLots: dto.allocatedSupplyLots,
    anchorFloorPriceMicro: dto.anchorFloorPriceMicro,
    p1ClearingPriceMicro: dto.p1ClearingPriceMicro,
    lastClearingPriceMicro: dto.lastClearingPriceMicro,
    organicQuorumMicro: dto.organicQuorumMicro,
    totalEscrowedUsdcMicro: dto.totalEscrowedUsdcMicro,
    totalClearedUsdcMicro: dto.totalClearedUsdcMicro,
    polUsdcMicro: dto.polUsdcMicro,
    polTokenLots: dto.polTokenLots,
    maxBidUsdcMicro: dto.maxBidUsdcMicro,
    antiSpamFeeMicro: dto.antiSpamFeeMicro,
    teeBondMicro: dto.teeBondMicro,
    teeSlashed: dto.teeSlashed ? 1 : 0,
    p1FeeBps: dto.p1FeeBps,
    p2FeeBps: dto.p2FeeBps,
    skimTier1Bps: dto.skimTier1Bps,
    skimTier2Bps: dto.skimTier2Bps,
    bidCount: dto.bidCount,
    rootBidCount: dto.rootBidCount,
    revealedCount: dto.revealedCount,
    cancelledCount: dto.cancelledCount,
    p1QuorumMet: dto.p1QuorumMet,
    rootTotalEscrowMicro: dto.rootTotalEscrowMicro,
    sumTreeRootHex: dto.sumTreeRootHex,
    commitChainHashHex: dto.commitChainHashHex,
    epochClearingPricesMicro: dto.epochClearingPrices,
    epochAllocatedLots: dto.epochAllocatedLots,
    epochRaisedUsdcMicro: dto.epochRaisedUsdc,
    p1EndBidSeq: dto.p1EndBidSeq,
    p1RevealEndSlot: dto.p1RevealEndSlot,
    p2ClearingLocked: dto.p2ClearingLocked,
    p2RevealedPendingSettle: dto.p2RevealedPendingSettle,
    polReserveLots: dto.polReserveLots ?? dto.polTokenLots,
    treasuryUsdcMicro: dto.treasuryUsdcMicro,
    belowFloorEscrowMicro: dto.belowFloorEscrowMicro,
    vrfPayloadSizeBytes: dto.vrfPayloadSizeBytes ?? 176,
    priceHistogramUsdc: dto.priceHistogramUsdc,
    graduation: {
      marketId: dto.auctionId,
      clusterId: 0,
      symbol: dto.symbol,
      dEffMicroUsdc: dto.totalClearedUsdcMicro !== "0" ? dto.totalClearedUsdcMicro : dto.totalEscrowedUsdcMicro,
      dEffTargetMicroUsdc: "25000000000",
      burnedFeesMicroUsdc: dto.graduationGates.feeReserveMicro,
      burnedFeesTargetMicroUsdc: "400000000",
      lockedBondMicroUsdc: dto.teeBondMicro,
      lockedBondTargetMicroUsdc: "500000000",
      activeHours: dto.graduationGates.activeDepthHours,
      targetActiveHours: dto.graduationGates.requiredDepthHours,
      uniqueTraders: dto.graduationGates.uniqueTraders,
      targetUniqueTraders: dto.graduationGates.requiredUniqueTraders,
      mlpDepthMicroUsdc: "14850000000000",
      mtailDepthMicroUsdc: "5420000000000",
      clusterOiNotionalMicro: "11840000000000",
      maxClusterOiMicro: "45000000000000",
      marketTier: dto.graduationGates.activeDepthHours >= dto.graduationGates.requiredDepthHours ? 1 : 0,
    },
  };
}

export function fromStage3ReceiptDto(dto: GenesisBidReceiptDto): GenesisBidReceiptView {
  const preservedMax =
    dto.maxPriceMicro && dto.maxPriceMicro !== "0"
      ? dto.maxPriceMicro
      : dto.entryPriceMicro && dto.entryPriceMicro !== "0"
        ? dto.entryPriceMicro
        : dto.currentPriceMicro || "265000";
  return {
    pubkey: dto.pubkey,
    auctionId: dto.auctionId,
    bidSeq: dto.bidSeq,
    bidder: dto.bidder,
    bidCommitHex: dto.bidCommitHex,
    escrowUsdcMicro: dto.escrowUsdcMicro,
    maxPriceMicro: preservedMax,
    allocatedLots: dto.allocatedLots,
    entryPriceMicro: dto.entryPriceMicro,
    refundUsdcMicro: dto.refundUsdcMicro,
    commitSlot: dto.commitSlot,
    bucketIdx: dto.bucketIdx,
    status: dto.status,
    phaseFilled: dto.phaseFilled,
  };
}

export async function fetchGenesisSnapshotWithFallback(): Promise<{
  auctions: GenesisAuctionView[];
  receipts: GenesisBidReceiptView[];
  liveGateway: boolean;
}> {
  const fallback = createInitialFairGenesisFixtures();
  if (typeof fetch !== "function" || typeof window === "undefined") {
    return { ...fallback, liveGateway: false };
  }
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 1_500);
    const res = await fetch("/api/genesis/auctions", { signal: controller.signal });
    window.clearTimeout(timer);
    if (!res.ok) return { ...fallback, liveGateway: false };
    const data = (await res.json()) as {
      auctions?: GenesisAuctionView[];
      receipts?: GenesisBidReceiptView[];
    };
    if (Array.isArray(data.auctions) && data.auctions.length > 0) {
      return {
        auctions: data.auctions,
        receipts: Array.isArray(data.receipts) ? data.receipts : fallback.receipts,
        liveGateway: true,
      };
    }
    return { ...fallback, liveGateway: false };
  } catch {
    return { ...fallback, liveGateway: false };
  }
}

export type LaunchAssetKindKey = "spot" | "perp" | "predict" | "structured";

export function getLaunchAssetKindKey(targetKind: number): LaunchAssetKindKey {
  if (targetKind === 0) return "spot";
  if (targetKind === 1) return "perp";
  if (targetKind === 2) return "predict";
  return "structured";
}

export function getLaunchArtworkSrc(
  auction: Pick<GenesisAuctionView, "id" | "symbol" | "targetKind">
): string {
  const key = `${auction.id} ${auction.symbol}`.toLowerCase();
  if (key.includes("jup")) return "/launches/jup-perp.jpg";
  if (key.includes("merd")) return "/launches/merd-spot.jpg";
  if (key.includes("etf") || key.includes("simp")) return "/launches/sol-etf.jpg";
  if (key.includes("basis") || key.includes("gen")) return "/launches/mbasis-gen.jpg";
  if (auction.targetKind === 0) return "/launches/merd-spot.jpg";
  if (auction.targetKind === 1) return "/launches/jup-perp.jpg";
  if (auction.targetKind === 2) return "/launches/sol-etf.jpg";
  return "/launches/mbasis-gen.jpg";
}
