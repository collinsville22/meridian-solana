import React, { Suspense, lazy, useEffect, useMemo, useState } from "react";
import "../../styles/spaces.css";
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import type { UserLpPositionDto } from "@meridian/sdk/api-types";
import { INSTRUMENT_BINARY_OUTCOME, MARKET_STATUS_RESOLVED } from "@meridian/sdk/codecs";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import {
  BROWSER_NAV_RISK_PRESETS,
  computeKaminoMarginfiBorrowPreview,
  computeNavOracleHaircutPreview,
  previewJupiterFourSurfaceRoute,
  type BrowserDefiAssetKind,
  type JupiterSurfaceId,
} from "@meridian/defi-adapters/browser-math";
import type { ExtendedMarketDto, VaultSummaryDto } from "../../engine/apiTypes";
import { fetchProtocolPhase2Status, useStage3State } from "../../engine/stage3Client";
import { createInitialPhase2Status } from "../../engine/stage3Fixtures";
import {
  SENIOR_LOAN_TO_CLOB_CASH_CAP_BPS,
  SENIOR_MLP_CREDIT_CAP_BPS,
  SENIOR_TBILL_EMA_THRESHOLD_BPS,
  SITG_BASIS_RESERVE_TARGET_BPS,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  type CollateralExtPledgeItem,
  type CorrelationClusterDto,
  type MarketRiskLedgerDto,
  type ProtocolPhase2StatusDto,
  type Stage3WalletSigner,
  type TrancheVaultDto,
  type WithdrawNoticeTicketDto,
} from "../../engine/stage3Types";
import { useDepthRail } from "../../hooks/useDepthRail";
import {
  useMeridianExtras,
  type HyperSimplexLpUiPayload,
  type HyperSimplexMarketSummary,
} from "../../hooks/useMeridianWorkspace";
import {
  formatBpsPct,
  formatCompactUsd,
  formatLots,
  formatUsd,
  parseDecimalToBigInt,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute, marketToSlug } from "../../utils/routes";
import { AssetPairBadge, type KnownTokenSlug } from "../brand/AssetPairBadge";
import { EventEmblem } from "../brand/EventEmblem";
import { LuneGlyph } from "../brand/LuneGlyph";
import { MeridianProductMark } from "../brand/MeridianProductMark";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { Num } from "../ui/Num";

export type EarnTab = "safety" | "pools" | "cashback" | "backstop";
export type CrashScenarioMode = "normal" | "sol_crash" | "jelly_attack";
export type TrancheKind = 0 | 1 | 2 | 3;

export interface TrancheVaultView {
  trancheKind: TrancheKind;
  name: string;
  headline: string;
  estApyLabel: string;
  crashLossLabel: string;
  noticeLabel: string;
  description: string;
  noticeSec: number;
  epochSec: number;
  maxEpochOutflowBps: number;
  baseExitFeeBps: number;
  utilKinkBps: number;
  maxUtilHaircutBps: number;
  queueKinkBps: number;
  maxQueueHaircutBps: number;
  ivCatalystAddonBps?: number;
  stressAddonBps?: number;
  inStressMode: boolean;
  allowDeposit: boolean;
  totalShares: string;
  queuedSharesTotal: string;
  realizedEquityMicro: string;
  lockedExposureMicro: string;
  sitgBasisReserveMicro: string;
  seniorLoanToMlpMicro: string;
  seniorBasisNotionalMicro: string;
  cumYieldRoutedMicro: string;
  cumLossesAbsorbedMicro: string;
  cumDustSweptShares: string;
  endogenousGroupIvBps: number;
  shareEpoch?: number;
  activeMintEpoch?: number;
  epochRotationPending?: boolean;
  flags?: number;
  isSeniorTbillMode?: boolean;
  seniorBasisEmaAprBps?: number;
  seniorMlpCreditLineBps?: number;
  seniorClobCashRatioBps?: number;
  seniorLoanToClobCashBps?: number;
  mlpClobCashToEquityBps?: number;
  sitgBasisReserveRatioBps?: number;
  instantCancelableClobCashMicro?: string;
  depositTvlCapMicro?: string;
  capInvalid?: boolean;
  pubkey?: string;
  receiptMint?: string;
}

export interface WithdrawNoticeTicketView {
  ticketId: number;
  trancheKind: TrancheKind;
  trancheName: string;
  shares: string;
  estUsdcMicro: string;
  requestedTsS: number;
  earliestSettleTsS: number;
  status: 0 | 1 | 2;
  appliedHaircutBps: number;
}

export interface MarketRiskLedgerView {
  marketId: number;
  symbol: string;
  clusterId: number;
  dEffMicro: string;
  aggBadDebt10mMicro: string;
  sitgLoss24hMicro: string;
  mTailLoss24hMicro: string;
  mLpLoss24hMicro: string;
  adlExtinguishedTotalMicro: string;
  marketTier: 0 | 1 | 2;
  inAnomalyCooldown: boolean;
  anomalyCooldownUntilTsS?: number;
}

export interface CorrelationClusterView {
  clusterId: number;
  label: string;
  clusterOiNotionalMicro: string;
  maxClusterOiMicro: string;
  endogenousGroupIvBps: number;
  activeMarketCount: number;
  flags: number;
}

export interface BasisBreakerView {
  seriesSymbol: string;
  fundingAprBps: number;
  negFundingStreak8h: number;
  circuitBreakerTripped: boolean;
  sitgBasisReserveMicro: string;
}

const LazyPerpsCandleChart = lazy(async () => {
  await import("../../styles/perps.css");
  const mod = await import("../perps/PerpsCandleChart");
  return { default: mod.PerpsCandleChart };
});

function extractEarnPerpTicker(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (upper.startsWith("SOL/") || upper.startsWith("SOL×") || upper.startsWith("SOL-FUND")) {
    return "SOL";
  }
  return upper.split(/[-/×]/)[0] || "SOL";
}

function formatEarnSpotShort(usd: number): string {
  if (!(usd > 0) || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export interface EarnSpaceProps {
  markets: readonly ExtendedMarketDto[];
  hyperMarkets?: readonly HyperSimplexMarketSummary[];
  lpPositions: readonly UserLpPositionDto[];
  vaults: readonly VaultSummaryDto[];
  submitting: boolean;
  xrayMode: boolean;
  rpiOrderCountByMarket?: Readonly<Record<number, number>>;
  onProvidePmAmmLp: (marketId: number, isDeposit: boolean, shares: bigint) => Promise<void>;
  onManageHyperSimplexLp?: (payload: HyperSimplexLpUiPayload) => Promise<void>;
  onFundVault: (vault: VaultSummaryDto, depositMicroUsdc: bigint) => Promise<void>;
  onJumpToMarket?: (marketId: number) => void;
  onOpenProofs?: (scenarioId?: string) => void;
  defaultTab?: EarnTab;
  ownerPubkey?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  trancheVaults?: readonly TrancheVaultView[];
  withdrawTickets?: readonly WithdrawNoticeTicketView[];
  riskLedgers?: readonly MarketRiskLedgerView[];
  correlationClusters?: readonly CorrelationClusterView[];
  basisBreaker?: BasisBreakerView;
  initialCrashScenario?: CrashScenarioMode;
  initialPhase2Status?: ProtocolPhase2StatusDto;
  onManageTrancheVault?: (
    subOp: 0 | 1 | 2 | 3,
    trancheKind: TrancheKind,
    amountOrShares: bigint,
    ticketId?: number
  ) => Promise<void>;
}

const EARN_TABS: readonly SegmentedOption<EarnTab>[] = [
  { value: "safety", label: "Safety Vaults" },
  { value: "pools", label: "Prediction LP Pools" },
  { value: "cashback", label: "Retail Cashback (RPI)" },
  { value: "backstop", label: "Protocol Backstop" },
];

const CRASH_SIM_OPTIONS: readonly SegmentedOption<CrashScenarioMode>[] = [
  { value: "normal", label: "Normal Market" },
  { value: "sol_crash", label: "SOL -50% Crash (10m)" },
  { value: "jelly_attack", label: "JELLY +400% Attack" },
];

const POOL_SCOPE_OPTIONS: readonly SegmentedOption<PoolScope>[] = [
  { value: "all", label: "All" },
  { value: "verified", label: "Verified" },
  { value: "community", label: "Community" },
];

const JUPITER_SURFACE_OPTIONS: ReadonlyArray<{
  id: JupiterSurfaceId;
  label: string;
  xrayLabel: string;
  depthUsd: number;
  feeBps: number;
}> = [
  {
    id: "COMPACT_BINARY_SLAB",
    label: "Compact Binary Pool",
    xrayLabel: "CompactBinarySlab (0x4A)",
    depthUsd: 240_000,
    feeBps: 22,
  },
  {
    id: "ORDERBOOK_SLAB",
    label: "Orderbook Pool",
    xrayLabel: "OrderbookSlab (0x40)",
    depthUsd: 1_250_000,
    feeBps: 6,
  },
  {
    id: "HYPER_SIMPLEX_MARKET",
    label: "Multi-Outcome Pool",
    xrayLabel: "HyperSimplex 2..64 (0x48)",
    depthUsd: 520_000,
    feeBps: 24,
  },
  {
    id: "STRUCTURED_SERIES",
    label: "Structured Pool",
    xrayLabel: "StructuredSeries OP-AMM (0x82)",
    depthUsd: 1_850_000,
    feeBps: 12,
  },
];

type PoolScope = "all" | "verified" | "community";

const LEFF_GAUGE_TICKS = [24, 48, 72, 96, 120, 144, 168, 192, 216] as const;

function parseBigIntSafe(raw: string | undefined | null, fallback = 0n): bigint {
  if (!raw) return fallback;
  try {
    return BigInt(raw);
  } catch {
    return fallback;
  }
}

function computeLEffRatioPct(m: ExtendedMarketDto): number {
  const lEff = parseBigIntSafe(m.ammLEffQ64, 0n);
  const l0 = parseBigIntSafe(m.ammL0Q64, 0n);
  if (l0 <= 0n) return 100;
  const ratio = Number((lEff * 10_000n) / l0) / 100;
  return Math.max(0, Math.min(100, ratio));
}

function formatTimeRemaining(expiryTsS: number): string {
  if (!Number.isFinite(expiryTsS) || expiryTsS <= 0) return "No expiry";
  const diff = expiryTsS - Math.floor(Date.now() / 1000);
  if (diff <= 0) return "Expired";
  const days = Math.floor(diff / 86_400);
  const hours = Math.floor((diff % 86_400) / 3_600);
  if (days > 0) return `${days}d ${hours}h left`;
  const mins = Math.floor((diff % 3_600) / 60);
  return hours > 0 ? `${hours}h ${mins}m left` : `${Math.max(1, mins)}m left`;
}

export function resolveLpWithdrawShares(
  inputStr: string,
  ownShares: bigint
): {
  parsed: bigint | null;
  isInvalidInput: boolean;
  exceedsOwn: boolean;
  canWithdraw: boolean;
  withdrawAmount: bigint;
} {
  const trimmed = inputStr.trim();
  const parsed = parseDecimalToBigInt(inputStr, 0);
  const isInvalidInput = trimmed.length > 0 && parsed === null;
  const positiveOwn = ownShares > 0n ? ownShares : 0n;
  const exceedsOwn = positiveOwn > 0n && parsed !== null && parsed > positiveOwn;
  const canWithdraw =
    positiveOwn > 0n && parsed !== null && parsed > 0n && parsed <= positiveOwn;
  return {
    parsed,
    isInvalidInput,
    exceedsOwn,
    canWithdraw,
    withdrawAmount: canWithdraw && parsed !== null ? parsed : 0n,
  };
}

export function resolveVaultExposureMarketLabel(
  slotIdx: number,
  markets: readonly ExtendedMarketDto[]
): string {
  const coreMarkets = markets.filter((m) => m.marketId < 0x8000);
  const exact = coreMarkets.find((m) => m.marketId === slotIdx);
  if (exact) return exact.symbol;
  const modMatch = coreMarkets.find((m) => m.marketId % 32 === slotIdx);
  if (modMatch) return modMatch.symbol;
  return `Market slot #${slotIdx}`;
}

export function defaultTrancheExitAddons(kind: TrancheKind): {
  ivCatalystAddonBps: number;
  stressAddonBps: number;
} {
  if (kind === 1) return { ivCatalystAddonBps: 1_500, stressAddonBps: 1_500 };
  if (kind === 2) return { ivCatalystAddonBps: 1_000, stressAddonBps: 1_000 };
  if (kind === 3) return { ivCatalystAddonBps: 200, stressAddonBps: 0 };
  return { ivCatalystAddonBps: 0, stressAddonBps: 0 };
}

export const CLUSTER_FLAG_ANOMALY_HALT = 1 << 1;

export function isAnyAnomalyCooldownActive(
  crashScenario: CrashScenarioMode,
  riskLedgers: readonly MarketRiskLedgerView[],
  clusters: readonly CorrelationClusterView[],
  nowSec: number = Math.floor(Date.now() / 1000)
): boolean {
  if (crashScenario === "jelly_attack") return true;
  if (clusters.some((c) => (c.flags & CLUSTER_FLAG_ANOMALY_HALT) !== 0)) return true;
  return riskLedgers.some(
    (l) =>
      l.inAnomalyCooldown &&
      typeof l.anomalyCooldownUntilTsS === "number" &&
      l.anomalyCooldownUntilTsS > 0 &&
      nowSec < l.anomalyCooldownUntilTsS
  );
}

export function computeInstantExitHaircutBps(vault: TrancheVaultView): {
  haircutBps: number;
  queueRatioPct: number;
  queueProtectionActive: boolean;
  effectiveEpochCapBps: number;
} {
  const totalShares = parseBigIntSafe(vault.totalShares, 1n);
  const queuedShares = parseBigIntSafe(vault.queuedSharesTotal, 0n);
  const equity = parseBigIntSafe(vault.realizedEquityMicro, 1n);
  const locked = parseBigIntSafe(vault.lockedExposureMicro, 0n);
  const utilBps = equity > 0n ? Number((locked * 10_000n) / equity) : 0;
  const queueBps = totalShares > 0n ? Number((queuedShares * 10_000n) / totalShares) : 0;
  const queueRatioPct = Math.min(100, queueBps / 100);
  const highIvActive = vault.endogenousGroupIvBps > 12_000;
  const queueProtectionActive = queueRatioPct > 25 || highIvActive;

  const utilExcess =
    utilBps > vault.utilKinkBps
      ? Math.min(1, (utilBps - vault.utilKinkBps) / Math.max(1, 10_000 - vault.utilKinkBps))
      : 0;
  const queueExcess =
    queueBps > vault.queueKinkBps
      ? Math.min(1, (queueBps - vault.queueKinkBps) / Math.max(1, 10_000 - vault.queueKinkBps))
      : 0;
  const defaultAddons = defaultTrancheExitAddons(vault.trancheKind);
  const ivPenaltyBps = highIvActive
    ? (vault.ivCatalystAddonBps ?? defaultAddons.ivCatalystAddonBps)
    : 0;
  const stressPenaltyBps = vault.inStressMode
    ? (vault.stressAddonBps ?? defaultAddons.stressAddonBps)
    : 0;
  const haircutBps = Math.min(
    9_500,
    Math.round(
      vault.baseExitFeeBps +
        utilExcess * utilExcess * vault.maxUtilHaircutBps +
        queueExcess * queueExcess * vault.maxQueueHaircutBps +
        ivPenaltyBps +
        stressPenaltyBps
    )
  );
  const effectiveEpochCapBps = queueProtectionActive
    ? Math.max(100, Math.floor(vault.maxEpochOutflowBps / 2))
    : vault.maxEpochOutflowBps;
  return {
    haircutBps,
    queueRatioPct,
    queueProtectionActive,
    effectiveEpochCapBps,
  };
}

export interface CrashWaterfallImpact {
  headline: string;
  subline: string;
  sitgImpact: string;
  seniorImpact: string;
  mlpImpact: string;
  mtailImpact: string;
  adlWallLabel: string;
  comparisonStrip: string;
}

export function computeCrashWaterfallImpact(mode: CrashScenarioMode): CrashWaterfallImpact {
  if (mode === "sol_crash") {
    return {
      headline: "SOL -50% Crash (10m) Waterfall: SITG & mTAIL absorb first — mUSD-Senior loses $0.00",
      subline:
        "SITG: -15.14% -> mTAIL: -6.79% -> mLP: -2.77% -> ADL Wall: $1.16M -> mUSD-Senior: 0.00% ($0.00 loss)",
      sitgImpact: "-15.14% (Absorbs first)",
      seniorImpact: "0.00% ($0.00 loss)",
      mlpImpact: "-2.77% principal",
      mtailImpact: "-6.79% first-loss cushion",
      adlWallLabel: "ADL Wall: $1.16M extinguished",
      comparisonStrip: "Same crash: HLP -5.20% · JLP -32.75%",
    };
  }
  if (mode === "jelly_attack") {
    return {
      headline: "JELLY +400% Attack: Sybil-Invariant Anomaly Wall Triggered",
      subline: "mLP: $0.00 · mUSD-Senior: $0.00 · mTAIL: $0.00 · Attacker Loss: -$190,000",
      sitgImpact: "0.00% (Wall held)",
      seniorImpact: "$0.00 loss (0.00%)",
      mlpImpact: "$0.00 loss",
      mtailImpact: "$0.00 loss",
      adlWallLabel: "Sybil-Invariant Anomaly Wall Triggered · Attacker Loss: -$190,000",
      comparisonStrip: "Anomaly cooldown isolated illiquid market before vault drawdown.",
    };
  }
  return {
    headline: "Normal Market: Real-Yield Fee & Spread Routing Active",
    subline: "55% Perp fees + 62% Structured Note spreads flow continuously across the Risk Ladder.",
    sitgImpact: "0.00% (+5.0% TVL Buffer)",
    seniorImpact: "+8.3% APY ($0.00 crash loss)",
    mlpImpact: `+${(1850 / 100).toFixed(1)}% Est. APY`,
    mtailImpact: "+29.3% Bull/Chop APY",
    adlWallLabel: "Standby ($0 bad debt)",
    comparisonStrip: "Normal mode: 10% epoch outflow cap every 12h with 0% haircut at maturity.",
  };
}

export function createInitialSafetyVaultFixtures(): {
  vaults: TrancheVaultView[];
  tickets: WithdrawNoticeTicketView[];
  riskLedgers: MarketRiskLedgerView[];
  clusters: CorrelationClusterView[];
  basisBreaker: BasisBreakerView;
} {
  const nowS = Math.floor(Date.now() / 1000);
  const vaults: TrancheVaultView[] = [
    {
      trancheKind: 3,
      name: "mUSD-Senior",
      headline: "Protected Dollar Yield",
      estApyLabel: "8.3% Est. APY",
      crashLossLabel: "0.00% Crash Loss",
      noticeLabel: "24h Exit Notice",
      description: "Senior yield tranche shielded by SITG, mTAIL, mLP, and the ADL Wall.",
      noticeSec: 86_400,
      epochSec: 43_200,
      maxEpochOutflowBps: 1_000,
      baseExitFeeBps: 10,
      utilKinkBps: 8_000,
      maxUtilHaircutBps: 250,
      queueKinkBps: 2_500,
      maxQueueHaircutBps: 450,
      ivCatalystAddonBps: 200,
      stressAddonBps: 0,
      inStressMode: false,
      allowDeposit: true,
      totalShares: "12400000000000",
      queuedSharesTotal: "620000000000",
      realizedEquityMicro: "12400000000000",
      lockedExposureMicro: "2100000000000",
      sitgBasisReserveMicro: "1500000000000",
      seniorLoanToMlpMicro: "1850000000000",
      seniorBasisNotionalMicro: "3400000000000",
      cumYieldRoutedMicro: "412000000000",
      cumLossesAbsorbedMicro: "0",
      cumDustSweptShares: "420000",
      endogenousGroupIvBps: 4_800,
      shareEpoch: 14,
      activeMintEpoch: 14,
      epochRotationPending: false,
      flags: 0,
      isSeniorTbillMode: false,
      seniorBasisEmaAprBps: 685,
      seniorMlpCreditLineBps: 1_290,
      depositTvlCapMicro: "25000000000000",
      pubkey: "TRCH3SENR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      receiptMint: "MINT3SENR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1r",
    },
    {
      trancheKind: 2,
      name: "mLP",
      headline: "Active Market Maker",
      estApyLabel: `${(1850 / 100).toFixed(1)}% Est. APY`,
      crashLossLabel: "Delta-Hedged (<=5%)",
      noticeLabel: "72h Exit Notice",
      description: "Earns 55% Perp fees and 62% Structured Note spreads across unified CLOB & AMM.",
      noticeSec: 259_200,
      epochSec: 43_200,
      maxEpochOutflowBps: 1_000,
      baseExitFeeBps: 25,
      utilKinkBps: 7_500,
      maxUtilHaircutBps: 350,
      queueKinkBps: 2_500,
      maxQueueHaircutBps: 610,
      ivCatalystAddonBps: 1_000,
      stressAddonBps: 1_000,
      inStressMode: false,
      allowDeposit: true,
      totalShares: "8600000000000",
      queuedSharesTotal: "722400000000",
      realizedEquityMicro: "8600000000000",
      lockedExposureMicro: "3200000000000",
      sitgBasisReserveMicro: "1500000000000",
      seniorLoanToMlpMicro: "1850000000000",
      seniorBasisNotionalMicro: "0",
      cumYieldRoutedMicro: "695000000000",
      cumLossesAbsorbedMicro: "42000000000",
      cumDustSweptShares: "980000",
      endogenousGroupIvBps: 5_200,
      shareEpoch: 14,
      activeMintEpoch: 14,
      epochRotationPending: false,
      flags: 0,
      instantCancelableClobCashMicro: "7587000000000",
      seniorClobCashRatioBps: 41_011,
      seniorLoanToClobCashBps: 2_438,
      mlpClobCashToEquityBps: 8_822,
      depositTvlCapMicro: "15000000000000",
      pubkey: "TRCH2MLP02m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      receiptMint: "MINT2MLP02m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1r",
    },
    {
      trancheKind: 1,
      name: "mTAIL",
      headline: "First-Loss Crash Insurance",
      estApyLabel: "29.3% Bull/Chop APY",
      crashLossLabel: "First-Loss Cushion",
      noticeLabel: "7d Exit Notice",
      description: "Absorbs tail losses ahead of mLP and mUSD-Senior in exchange for tail yield.",
      noticeSec: 604_800,
      epochSec: 43_200,
      maxEpochOutflowBps: 1_000,
      baseExitFeeBps: 40,
      utilKinkBps: 7_000,
      maxUtilHaircutBps: 400,
      queueKinkBps: 2_500,
      maxQueueHaircutBps: 800,
      ivCatalystAddonBps: 1_500,
      stressAddonBps: 1_500,
      inStressMode: false,
      allowDeposit: true,
      totalShares: "3100000000000",
      queuedSharesTotal: "930000000000",
      realizedEquityMicro: "3100000000000",
      lockedExposureMicro: "1800000000000",
      sitgBasisReserveMicro: "1500000000000",
      seniorLoanToMlpMicro: "0",
      seniorBasisNotionalMicro: "0",
      cumYieldRoutedMicro: "518000000000",
      cumLossesAbsorbedMicro: "145000000000",
      cumDustSweptShares: "310000",
      endogenousGroupIvBps: 6_400,
      shareEpoch: 15,
      activeMintEpoch: 14,
      epochRotationPending: true,
      flags: 0,
      depositTvlCapMicro: "5000000000000",
      pubkey: "TRCH1TAIL2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      receiptMint: "MINT1TAIL2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1r",
    },
    {
      trancheKind: 0,
      name: "SITG",
      headline: "Protocol Skin-in-the-Game",
      estApyLabel: "Protocol Buffer",
      crashLossLabel: "Absorbs Layer 0 First",
      noticeLabel: "Non-Withdrawable",
      description: "Protocol-owned non-depositable capital (70% co-first-loss + 30% Basis Reserve).",
      noticeSec: 0,
      epochSec: 43_200,
      maxEpochOutflowBps: 0,
      baseExitFeeBps: 0,
      utilKinkBps: 10_000,
      maxUtilHaircutBps: 0,
      queueKinkBps: 10_000,
      maxQueueHaircutBps: 0,
      ivCatalystAddonBps: 0,
      stressAddonBps: 0,
      inStressMode: false,
      allowDeposit: false,
      totalShares: "5000000000000",
      queuedSharesTotal: "0",
      realizedEquityMicro: "5000000000000",
      lockedExposureMicro: "0",
      sitgBasisReserveMicro: "1500000000000",
      seniorLoanToMlpMicro: "0",
      seniorBasisNotionalMicro: "0",
      cumYieldRoutedMicro: "0",
      cumLossesAbsorbedMicro: "310000000000",
      cumDustSweptShares: "0",
      endogenousGroupIvBps: 4_800,
      shareEpoch: 14,
      activeMintEpoch: 14,
      epochRotationPending: false,
      flags: 0,
      sitgBasisReserveRatioBps: 3_000,
      depositTvlCapMicro: "0",
      pubkey: "TRCH0SITG2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
    },
  ];

  const tickets: WithdrawNoticeTicketView[] = [
    {
      ticketId: 401,
      trancheKind: 2,
      trancheName: "mLP",
      shares: "2500000000",
      estUsdcMicro: "2500000000",
      requestedTsS: nowS - 172_800,
      earliestSettleTsS: nowS + 86_400,
      status: 0,
      appliedHaircutBps: 0,
    },
    {
      ticketId: 398,
      trancheKind: 3,
      trancheName: "mUSD-Senior",
      shares: "1000000000",
      estUsdcMicro: "1000000000",
      requestedTsS: nowS - 90_000,
      earliestSettleTsS: nowS - 3_600,
      status: 1,
      appliedHaircutBps: 0,
    },
  ];

  const riskLedgers: MarketRiskLedgerView[] = [
    {
      marketId: 1,
      symbol: "SOL-PERP",
      clusterId: 0,
      dEffMicro: "1850000000000",
      aggBadDebt10mMicro: "0",
      sitgLoss24hMicro: "0",
      mTailLoss24hMicro: "0",
      mLpLoss24hMicro: "0",
      adlExtinguishedTotalMicro: "0",
      marketTier: 2,
      inAnomalyCooldown: false,
    },
    {
      marketId: 32_769,
      symbol: "MEME-PERP",
      clusterId: 2,
      dEffMicro: "42000000000",
      aggBadDebt10mMicro: "1800000000",
      sitgLoss24hMicro: "1200000000",
      mTailLoss24hMicro: "600000000",
      mLpLoss24hMicro: "0",
      adlExtinguishedTotalMicro: "0",
      marketTier: 1,
      inAnomalyCooldown: false,
    },
  ];

  const clusters: CorrelationClusterView[] = [
    {
      clusterId: 0,
      label: "Core Solana Majors",
      clusterOiNotionalMicro: "4200000000000",
      maxClusterOiMicro: "10000000000000",
      endogenousGroupIvBps: 4_800,
      activeMarketCount: 4,
      flags: 0,
    },
    {
      clusterId: 2,
      label: "High-Beta Community Cluster",
      clusterOiNotionalMicro: "180000000000",
      maxClusterOiMicro: "400000000000",
      endogenousGroupIvBps: 6_400,
      activeMarketCount: 3,
      flags: 0,
    },
  ];

  const basisBreaker: BasisBreakerView = {
    seriesSymbol: "mBASIS-SOL",
    fundingAprBps: 1_140,
    negFundingStreak8h: 0,
    circuitBreakerTripped: false,
    sitgBasisReserveMicro: "1500000000000",
  };

  return { vaults, tickets, riskLedgers, clusters, basisBreaker };
}

function isCommunityPool(m: ExtendedMarketDto): boolean {
  return Boolean(m.isCommunity || m.marketId >= 0x8000 || m.microSlab?.isolated);
}

function isIncompleteCommunitySimplex(
  m: ExtendedMarketDto,
  allMarkets: readonly ExtendedMarketDto[]
): boolean {
  const nOut = m.simplex?.nOutcomes ?? 0;
  if (!isCommunityPool(m) || !m.simplex || nOut < 2) return false;
  const anchorId = m.simplex.anchorMktId || m.marketId;
  const anchor = allMarkets.find((x) => x.marketId === anchorId) ?? m;
  const fullMask = (1 << nOut) - 1;
  return typeof anchor.simplexInitMask === "number" && anchor.simplexInitMask !== fullMask;
}

const MeterSvg: React.FC<{
  pct: number;
  tone: "zenith" | "warn" | "nadir" | "ink";
  capPct?: number;
  small?: boolean;
}> = ({ pct, tone, capPct, small = false }) => {
  const clamped = Math.max(0, Math.min(100, pct));
  const fillColor =
    tone === "zenith"
      ? "var(--zenith)"
      : tone === "warn"
        ? "var(--warn)"
        : tone === "nadir"
          ? "var(--nadir)"
          : "var(--fg-1)";
  return (
    <svg
      className={small ? "meter-svg meter-svg-sm" : "meter-svg"}
      viewBox="0 0 100 6"
      preserveAspectRatio="none"
      aria-hidden="true"
    >
      <rect x="0" y="0" width={clamped} height="6" rx="0" fill={fillColor} />
      {capPct !== undefined && capPct > 0 && capPct < 100 && (
        <rect x={Math.min(99, capPct)} y="0" width="1.5" height="6" fill="var(--fg-2)" />
      )}
    </svg>
  );
};

export const EarnSpace: React.FC<EarnSpaceProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/earn">
        <EarnSpaceInner {...props} />
      </Router>
    );
  }
  return <EarnSpaceInner {...props} />;
};

const EarnSpaceInner: React.FC<EarnSpaceProps> = ({
  markets,
  hyperMarkets: hyperMarketsProp,
  lpPositions,
  vaults,
  submitting,
  xrayMode,
  rpiOrderCountByMarket = {},
  onProvidePmAmmLp,
  onManageHyperSimplexLp,
  onFundVault,
  onJumpToMarket,
  onOpenProofs,
  defaultTab = "pools",
  ownerPubkey,
  gatewayUrl,
  walletSigner,
  trancheVaults: trancheVaultsProp,
  withdrawTickets: withdrawTicketsProp,
  riskLedgers: riskLedgersProp,
  correlationClusters: clustersProp,
  basisBreaker: basisBreakerProp,
  initialCrashScenario = "normal",
  initialPhase2Status,
  onManageTrancheVault,
}) => {
  const [, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const effectiveXray = xrayMode || depthRail.isXray;
  const showDesk = depthRail.isDesk || effectiveXray;
  const extras = useMeridianExtras();

  const [activeTab, setActiveTab] = useState<EarnTab>(defaultTab);
  const [selectedPerpMarketId, setSelectedPerpMarketId] = useState<number | null>(null);
  const [earnChartView, setEarnChartView] = useState<"simulator" | "live">("simulator");
  const [poolScope, setPoolScope] = useState<PoolScope>("all");
  const [openPoolIds, setOpenPoolIds] = useState<Record<number, boolean>>({});
  const [openHyperIds, setOpenHyperIds] = useState<Record<number, boolean>>({});
  const [hyperShareInputs, setHyperShareInputs] = useState<Record<number, string>>({});
  const [openVaultIds, setOpenVaultIds] = useState<Record<string, boolean>>({});
  const [showAllCashback, setShowAllCashback] = useState<boolean>(false);
  const [shareInputs, setShareInputs] = useState<Record<number, string>>({});
  const [vaultInputs, setVaultInputs] = useState<Record<string, string>>({});

  // Stage 3 Safety Vaults state
  const stage3 = useStage3State(ownerPubkey, gatewayUrl, walletSigner);
  const [safetyFixtures, setSafetyFixtures] = useState(() => createInitialSafetyVaultFixtures());
  const [crashScenario, setCrashScenario] = useState<CrashScenarioMode>(initialCrashScenario);
  const [mtailConsentChecked, setMtailConsentChecked] = useState(false);
  const [safetyActionNotice, setSafetyActionNotice] = useState<string | null>(null);
  const [phase2Status, setPhase2Status] = useState<ProtocolPhase2StatusDto>(() =>
    initialPhase2Status ?? createInitialPhase2Status()
  );

  // Signal Emerald ExecutionSheet state (Vault 0x35 or CollateralExt 0x4B)
  const [activeSheetTranche, setActiveSheetTranche] = useState<TrancheKind | null>(null);
  const [sheetVaultMode, setSheetVaultMode] = useState<"deposit" | "notice" | "settle">("deposit");
  const [sheetAmountStr, setSheetAmountStr] = useState<string>("1000");

  const [collateralSheetOpen, setCollateralSheetOpen] = useState<boolean>(false);
  const [extSubOp, setExtSubOp] = useState<"pledge" | "unpledge" | "refresh" | "seize">("pledge");
  const [selectedExtId, setSelectedExtId] = useState<string>("");
  const [extAmountStr, setExtAmountStr] = useState<string>("500");
  const [seizeTargetMargin, setSeizeTargetMargin] = useState<string>("");
  const [seizeDeficitStr, setSeizeDeficitStr] = useState<string>("250");
  const [extSheetBusy, setExtSheetBusy] = useState<boolean>(false);
  const [extSheetMessage, setExtSheetMessage] = useState<string | null>(null);
  const [mutatedPledgeSymbols, setMutatedPledgeSymbols] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  // DeFi Composability Simulator state (@meridian/defi-adapters/browser-math)
  const [jupSurface, setJupSurface] = useState<JupiterSurfaceId>("STRUCTURED_SERIES");
  const [jupAmountStr, setJupAmountStr] = useState<string>("2500");
  const [borrowProtocol, setBorrowProtocol] = useState<"Kamino" | "Marginfi">("Kamino");
  const [borrowAssetKind, setBorrowAssetKind] = useState<BrowserDefiAssetKind>("mUSD-Senior");
  const [borrowSharesStr, setBorrowSharesStr] = useState<string>("10000");
  const [existingDebtStr, setExistingDebtStr] = useState<string>("4500");
  const [proposedBorrowStr, setProposedBorrowStr] = useState<string>("1500");
  const [simStressMode, setSimStressMode] = useState<boolean>(false);

  // Perps-consistent inline Safety Vault Ticket & bottom dock state
  const [selectedVaultKind, setSelectedVaultKind] = useState<TrancheKind>(3);
  const [inlineVaultMode, setInlineVaultMode] = useState<"deposit" | "notice">("deposit");
  const [inlineVaultAmountStr, setInlineVaultAmountStr] = useState<string>("1000");
  const [ticketDetailsOpen, setTicketDetailsOpen] = useState<boolean>(false);
  const [safetyDockTab, setSafetyDockTab] = useState<"queue" | "collateral" | "defi">("queue");

  useEffect(() => {
    if (typeof window === "undefined") return;
    let alive = true;
    void fetchProtocolPhase2Status({ baseUrl: gatewayUrl }).then((st) => {
      if (alive) setPhase2Status(st);
    });
    return () => {
      alive = false;
    };
  }, [gatewayUrl]);

  const stage3VaultViews = useMemo<TrancheVaultView[]>(() => {
    const mapVault = (dto: TrancheVaultDto): TrancheVaultView => {
      const base = safetyFixtures.vaults.find((v) => v.trancheKind === dto.kind);
      const defaultAddons = defaultTrancheExitAddons(dto.kind);
      const noticeSec = dto.noticeSec || base?.noticeSec || 0;
      const noticeLabel =
        dto.kind === 0
          ? "Non-Withdrawable"
          : noticeSec >= 604_800
            ? "7d Exit Notice"
            : noticeSec >= 259_200
              ? "72h Exit Notice"
              : "24h Exit Notice";
      return {
        trancheKind: dto.kind,
        name: dto.name,
        headline:
          base?.headline ??
          (dto.kind === 3
            ? "Protected Dollar Yield"
            : dto.kind === 2
              ? "Active Market Maker"
              : dto.kind === 1
                ? "First-Loss Crash Insurance"
                : "Protocol Skin-in-the-Game"),
        estApyLabel:
          dto.kind === 0
            ? "Protocol Buffer"
            : `${(dto.estApyBps / 100).toFixed(1)}% ${dto.kind === 1 ? "Bull/Chop APY" : "Est. APY"}`,
        crashLossLabel: base?.crashLossLabel ?? "Protected",
        noticeLabel,
        description: dto.subtitle || base?.description || "",
        noticeSec,
        epochSec: dto.epochSec,
        maxEpochOutflowBps: dto.maxEpochOutflowBps,
        baseExitFeeBps: dto.baseExitFeeBps,
        utilKinkBps: dto.utilKinkBps,
        maxUtilHaircutBps: dto.maxUtilHaircutBps,
        queueKinkBps: dto.queueKinkBps,
        maxQueueHaircutBps: dto.maxQueueHaircutBps,
        ivCatalystAddonBps:
          dto.ivCatalystAddonBps ?? base?.ivCatalystAddonBps ?? defaultAddons.ivCatalystAddonBps,
        stressAddonBps:
          dto.stressAddonBps ?? base?.stressAddonBps ?? defaultAddons.stressAddonBps,
        inStressMode: dto.inStressMode,
        allowDeposit: dto.allowDeposit,
        totalShares: dto.totalShares,
        queuedSharesTotal: dto.queuedSharesTotal,
        realizedEquityMicro: dto.realizedEquityMicro,
        lockedExposureMicro: dto.lockedExposureMicro,
        sitgBasisReserveMicro: dto.sitgBasisReserveMicro || base?.sitgBasisReserveMicro || "1500000000000",
        seniorLoanToMlpMicro: dto.seniorLoanToMlpMicro,
        seniorBasisNotionalMicro: dto.seniorBasisNotionalMicro,
        cumYieldRoutedMicro: dto.cumYieldRoutedMicro,
        cumLossesAbsorbedMicro: dto.cumLossesAbsorbedMicro,
        cumDustSweptShares: dto.cumDustSweptShares,
        endogenousGroupIvBps: dto.endogenousGroupIvBps,
        shareEpoch: dto.shareEpoch,
        activeMintEpoch: dto.activeMintEpoch ?? dto.shareEpoch,
        epochRotationPending:
          dto.epochRotationPending ??
          (dto.activeMintEpoch !== undefined && dto.shareEpoch !== dto.activeMintEpoch),
        flags: dto.flags ?? 0,
        isSeniorTbillMode:
          dto.isSeniorTbillMode ?? ((dto.flags ?? 0) & TRANCHE_FLAG_SENIOR_TBILL_MODE) !== 0,
        seniorBasisEmaAprBps: dto.seniorBasisEmaAprBps ?? base?.seniorBasisEmaAprBps,
        seniorMlpCreditLineBps: dto.seniorMlpCreditLineBps ?? base?.seniorMlpCreditLineBps,
        seniorClobCashRatioBps: dto.seniorClobCashRatioBps ?? base?.seniorClobCashRatioBps,
        seniorLoanToClobCashBps: dto.seniorLoanToClobCashBps ?? base?.seniorLoanToClobCashBps,
        mlpClobCashToEquityBps: dto.mlpClobCashToEquityBps ?? base?.mlpClobCashToEquityBps,
        sitgBasisReserveRatioBps: dto.sitgBasisReserveRatioBps ?? base?.sitgBasisReserveRatioBps,
        instantCancelableClobCashMicro:
          dto.instantCancelableClobCashMicro || base?.instantCancelableClobCashMicro,
        depositTvlCapMicro: dto.capInvalid
          ? undefined
          : (dto.depositTvlCapMicro ?? base?.depositTvlCapMicro ?? "0"),
        capInvalid: dto.capInvalid,
        pubkey: dto.pubkey || base?.pubkey,
        receiptMint: dto.receiptMint || base?.receiptMint,
      };
    };
    if (stage3.tranches.vaults.length === 0) {
      return safetyFixtures.vaults;
    }
    const mappedByKind = new Map<number, TrancheVaultView>();
    for (const dto of stage3.tranches.vaults) {
      mappedByKind.set(dto.kind, mapVault(dto));
    }
    return safetyFixtures.vaults.map((base) => mappedByKind.get(base.trancheKind) ?? base);
  }, [stage3.tranches.vaults, safetyFixtures.vaults]);

  const stage3TicketViews = useMemo<WithdrawNoticeTicketView[]>(() => {
    const mapTicket = (dto: WithdrawNoticeTicketDto): WithdrawNoticeTicketView => ({
      ticketId: dto.ticketId,
      trancheKind: dto.trancheKind,
      trancheName:
        dto.trancheKind === 3
          ? "mUSD-Senior"
          : dto.trancheKind === 2
            ? "mLP"
            : dto.trancheKind === 1
              ? "mTAIL"
              : "SITG",
      shares: dto.shares,
      estUsdcMicro: dto.estPayoutMicro,
      requestedTsS: dto.requestedTsS,
      earliestSettleTsS: dto.earliestSettleTsS,
      status: dto.status,
      appliedHaircutBps: dto.appliedHaircutBps,
    });
    if (stage3.source === "gateway" || !extras.isOfflineFallback) {
      return stage3.tranches.tickets.map(mapTicket);
    }
    return stage3.tranches.tickets.length > 0
      ? stage3.tranches.tickets.map(mapTicket)
      : safetyFixtures.tickets;
  }, [extras.isOfflineFallback, stage3.source, stage3.tranches.tickets, safetyFixtures.tickets]);

  const stage3RiskLedgerViews = useMemo<MarketRiskLedgerView[]>(() => {
    const mapLedger = (dto: MarketRiskLedgerDto): MarketRiskLedgerView => ({
      marketId: dto.marketId,
      symbol: dto.symbol,
      clusterId: dto.clusterId,
      dEffMicro: dto.dEffMicro,
      aggBadDebt10mMicro: dto.aggBadDebt10mMicro,
      sitgLoss24hMicro: dto.sitgLoss24hMicro,
      mTailLoss24hMicro: dto.mTailLoss24hMicro,
      mLpLoss24hMicro: dto.mLpLoss24hMicro,
      adlExtinguishedTotalMicro: dto.adlExtinguishedTotalMicro,
      marketTier: dto.marketTier,
      inAnomalyCooldown: dto.inAnomalyCooldown,
      anomalyCooldownUntilTsS: dto.anomalyCooldownUntilTsS,
    });
    return stage3.tranches.riskLedgers.length > 0
      ? stage3.tranches.riskLedgers.map(mapLedger)
      : safetyFixtures.riskLedgers;
  }, [stage3.tranches.riskLedgers, safetyFixtures.riskLedgers]);

  const stage3ClusterViews = useMemo<CorrelationClusterView[]>(() => {
    const mapCluster = (dto: CorrelationClusterDto): CorrelationClusterView => ({
      clusterId: dto.clusterId,
      label: dto.name,
      clusterOiNotionalMicro: dto.clusterOiNotionalMicro,
      maxClusterOiMicro: dto.maxClusterOiMicro,
      endogenousGroupIvBps: dto.endogenousGroupIvBps,
      activeMarketCount: dto.activeMarketCount,
      flags: (dto.frozen ? 1 : 0) | (dto.anomalyHalt ? 2 : 0),
    });
    return stage3.tranches.clusters.length > 0
      ? stage3.tranches.clusters.map(mapCluster)
      : safetyFixtures.clusters;
  }, [stage3.tranches.clusters, safetyFixtures.clusters]);

  const activeTrancheVaults = trancheVaultsProp ?? stage3VaultViews;
  const activeTickets = withdrawTicketsProp ?? stage3TicketViews;
  const activeRiskLedgers = riskLedgersProp ?? stage3RiskLedgerViews;
  const activeClusters = clustersProp ?? stage3ClusterViews;

  const basisSeries = useMemo(
    () =>
      stage3.structured.series.find(
        (s) =>
          s.templateKind === 0 ||
          s.seriesType === 1 ||
          s.slug.includes("mbasis") ||
          s.institutionalName.includes("mBASIS")
      ),
    [stage3.structured.series]
  );

  const activeBasisBreaker = useMemo(() => {
    if (basisBreakerProp) return basisBreakerProp;
    if (stage3.source === "gateway" && basisSeries) {
      return {
        seriesSymbol: basisSeries.institutionalName || "mBASIS-SOL",
        fundingAprBps:
          basisSeries.negFundingStreak8h > 0 ? -5_500 : safetyFixtures.basisBreaker.fundingAprBps,
        negFundingStreak8h: basisSeries.negFundingStreak8h,
        circuitBreakerTripped: basisSeries.circuitBreakerTripped,
        sitgBasisReserveMicro:
          basisSeries.reserveBufferUsdcMicro || safetyFixtures.basisBreaker.sitgBasisReserveMicro,
      };
    }
    return safetyFixtures.basisBreaker;
  }, [basisBreakerProp, stage3.source, basisSeries, safetyFixtures.basisBreaker]);

  // 4-Layer MTUVE Ladder ordered strictly SITG -> mTAIL -> mLP -> mUSD-Senior
  const mtUveLadder = useMemo(() => {
    const order: TrancheKind[] = [0, 1, 2, 3];
    return order
      .map((kind) => activeTrancheVaults.find((v) => v.trancheKind === kind))
      .filter((v): v is TrancheVaultView => Boolean(v));
  }, [activeTrancheVaults]);

  const seniorVaultForCovenant = useMemo(
    () => activeTrancheVaults.find((v) => v.trancheKind === 3),
    [activeTrancheVaults]
  );

  const sitgVault = useMemo(
    () => activeTrancheVaults.find((v) => v.trancheKind === 0) ?? safetyFixtures.vaults[3]!,
    [activeTrancheVaults, safetyFixtures.vaults]
  );

  const crashImpact = useMemo(() => computeCrashWaterfallImpact(crashScenario), [crashScenario]);
  const anyAnomalyCooldown = useMemo(
    () => isAnyAnomalyCooldownActive(crashScenario, activeRiskLedgers, activeClusters),
    [crashScenario, activeRiskLedgers, activeClusters]
  );

  const sitgBasisRatioBps = useMemo(() => {
    if (sitgVault.sitgBasisReserveRatioBps !== undefined) return sitgVault.sitgBasisReserveRatioBps;
    const eq = parseBigIntSafe(sitgVault.realizedEquityMicro, 1n);
    const res = parseBigIntSafe(sitgVault.sitgBasisReserveMicro, 0n);
    return eq > 0n ? Math.round(Number((res * 10_000n) / eq)) : SITG_BASIS_RESERVE_TARGET_BPS;
  }, [sitgVault]);

  // Signal Emerald Sheet derived state
  const sheetVault = useMemo(
    () =>
      activeSheetTranche !== null
        ? activeTrancheVaults.find((v) => v.trancheKind === activeSheetTranche) ?? null
        : null,
    [activeSheetTranche, activeTrancheVaults]
  );

  const sheetParsedAmount = useMemo(
    () => parseDecimalToBigInt(sheetAmountStr, 6),
    [sheetAmountStr]
  );

  const sheetPendingTickets = useMemo(() => {
    if (!sheetVault) return [];
    return activeTickets.filter((t) => t.trancheKind === sheetVault.trancheKind && t.status === 0);
  }, [sheetVault, activeTickets]);

  const pledgeableAssets = stage3.pledgeableAssets;
  const activeExtAsset = useMemo<CollateralExtPledgeItem | null>(
    () =>
      pledgeableAssets.find((a) => a.id === selectedExtId) ??
      pledgeableAssets.find(
        (a) => BigInt(a.balanceRaw || "0") > 0n || BigInt(a.pledgedRaw || "0") > 0n
      ) ??
      pledgeableAssets[0] ??
      null,
    [pledgeableAssets, selectedExtId]
  );

  const unifiedCollateralPledges = useMemo(() => {
    const bySymbol = new Map<
      string,
      {
        receiptToken: string;
        depositedMicro: string;
        haircutBps: number;
        ltvBps: number;
        collateralCreditMicro: string;
        healthNote: string;
      }
    >();
    for (const cp of extras.collateralPledges) {
      bySymbol.set(cp.receiptToken, { ...cp });
    }
    for (const item of pledgeableAssets) {
      const pledgedRaw = parseBigIntSafe(item.pledgedRaw);
      const pledgedValMicro = parseBigIntSafe(item.pledgedValueMicro);
      const existing = bySymbol.get(item.symbol);
      if (pledgedRaw > 0n || mutatedPledgeSymbols.has(item.symbol)) {
        const navMicro = parseBigIntSafe(item.navPerUnitMicro || "1000000");
        const grossMicro = (pledgedRaw * navMicro) / 10n ** BigInt(item.decimals);
        const ltvBps = Math.max(0, 10_000 - item.haircutBps);
        bySymbol.set(item.symbol, {
          receiptToken: item.symbol,
          depositedMicro: grossMicro.toString(),
          haircutBps: item.haircutBps,
          ltvBps,
          collateralCreditMicro: pledgedValMicro.toString(),
          healthNote:
            pledgedRaw > 0n
              ? existing?.healthNote ?? `${item.sourceLabel} · Active Pledge`
              : "Unpledged in Cross-Margin",
        });
      }
    }
    return Array.from(bySymbol.values());
  }, [extras.collateralPledges, pledgeableAssets, mutatedPledgeSymbols]);

  const extParsedAmount = useMemo(
    () => parseDecimalToBigInt(extAmountStr, activeExtAsset?.decimals ?? 6),
    [extAmountStr, activeExtAsset?.decimals]
  );

  const extMaxRaw = useMemo(() => {
    if (!activeExtAsset) return 0n;
    return BigInt(
      extSubOp === "pledge" ? activeExtAsset.balanceRaw || "0" : activeExtAsset.pledgedRaw || "0"
    );
  }, [activeExtAsset, extSubOp]);

  const extExceeds =
    (extSubOp === "pledge" || extSubOp === "unpledge") &&
    extParsedAmount !== null &&
    extParsedAmount > 0n &&
    extParsedAmount > extMaxRaw;

  // DeFi Composability live previews
  const jupPreview = useMemo(() => {
    const spec =
      JUPITER_SURFACE_OPTIONS.find((s) => s.id === jupSurface) ?? JUPITER_SURFACE_OPTIONS[3]!;
    const amtMicro = parseDecimalToBigInt(jupAmountStr, 6) ?? 0n;
    return previewJupiterFourSurfaceRoute({
      surface: spec.id,
      amountInMicro: amtMicro,
      refUnitPriceMicro: spec.id === "COMPACT_BINARY_SLAB" ? 542_000n : 1_012_500n,
      surfaceDepthMicro: BigInt(spec.depthUsd) * 1_000_000n,
      feeBps: spec.feeBps,
      slippageBps: 50,
    });
  }, [jupSurface, jupAmountStr]);

  const navOraclePreview = useMemo(() => {
    const sharesAtomic = parseDecimalToBigInt(borrowSharesStr, 6) ?? 0n;
    const navMap: Record<BrowserDefiAssetKind, bigint> = {
      "mUSD-Senior": 1_012_500n,
      mLP: 1_028_000n,
      "mBASIS-SOL": 1_042_000n,
      ETN: 1_005_000n,
      mTAIL: 1_035_000n,
    };
    return computeNavOracleHaircutPreview({
      assetKind: borrowAssetKind,
      sharesAtomic,
      navPerShareMicro: navMap[borrowAssetKind],
      inStressMode: simStressMode,
    });
  }, [borrowAssetKind, borrowSharesStr, simStressMode]);

  const borrowPreview = useMemo(() => {
    const sharesAtomic = parseDecimalToBigInt(borrowSharesStr, 6) ?? 0n;
    const existingDebtMicro = parseDecimalToBigInt(existingDebtStr, 6) ?? 0n;
    const proposedBorrowMicro = parseDecimalToBigInt(proposedBorrowStr, 6) ?? 0n;
    return computeKaminoMarginfiBorrowPreview({
      protocol: borrowProtocol,
      collaterals: [
        {
          assetKind: borrowAssetKind,
          sharesAtomic,
          navPerShareMicro: navOraclePreview.conservativePriceMicro > 0n ? navOraclePreview.conservativePriceMicro : 1_012_500n,
          inStressMode: simStressMode,
        },
      ],
      existingDebtMicro,
      proposedBorrowMicro,
    });
  }, [borrowProtocol, borrowAssetKind, borrowSharesStr, existingDebtStr, proposedBorrowStr, simStressMode, navOraclePreview]);

  const openVaultSheet = (
    kind: TrancheKind,
    mode: "deposit" | "notice" | "settle" = "deposit",
    presetAmountStr?: string
  ) => {
    setSelectedVaultKind(kind);
    setActiveSheetTranche(kind);
    setSheetVaultMode(mode);
    setSheetAmountStr(
      presetAmountStr && Number(presetAmountStr) > 0
        ? presetAmountStr
        : mode === "deposit"
          ? kind === 1
            ? "500"
            : "1000"
          : "250"
    );
  };

  const handleSheetDeposit = async (vault: TrancheVaultView) => {
    if (!sheetParsedAmount || sheetParsedAmount <= 0n) return;
    if (vault.trancheKind === 1 && !mtailConsentChecked) return;
    if (vault.capInvalid) {
      setSafetyActionNotice(
        `${vault.name} progressive TVL cap telemetry is malformed; deposits paused fail-closed.`
      );
      return;
    }
    const capMicro = parseBigIntSafe(vault.depositTvlCapMicro);
    const tvlMicro = parseBigIntSafe(vault.realizedEquityMicro);
    if (capMicro > 0n && tvlMicro + sheetParsedAmount > capMicro) {
      setSafetyActionNotice(
        `${vault.name} progressive TVL cap reached (${formatCompactUsd(tvlMicro, "$0")} / ${formatCompactUsd(capMicro, "$0")} cap).`
      );
      return;
    }
    if (onManageTrancheVault) {
      await onManageTrancheVault(0, vault.trancheKind, sheetParsedAmount);
      setSafetyActionNotice(`Deposited ${formatUsd(sheetParsedAmount)} USDC into ${vault.name}.`);
      setActiveSheetTranche(null);
      return;
    }
    const res = await stage3.submitAction({
      kind: "depositTrancheVault",
      trancheKind: vault.trancheKind,
      amountRaw: sheetParsedAmount.toString(),
    });
    setSafetyActionNotice(
      res.ok ? `Deposited ${formatUsd(sheetParsedAmount)} USDC into ${vault.name}.` : res.errorMsg ?? res.summary
    );
    if (res.ok) setActiveSheetTranche(null);
  };

  const handleSheetNotice = async (vault: TrancheVaultView) => {
    if (!sheetParsedAmount || sheetParsedAmount <= 0n) return;
    const nextTicketId = activeTickets.reduce((maxId, t) => Math.max(maxId, t.ticketId), 400) + 1;
    if (onManageTrancheVault) {
      await onManageTrancheVault(1, vault.trancheKind, sheetParsedAmount, nextTicketId);
      setSafetyActionNotice(
        `Opened ${vault.noticeLabel} ticket #${nextTicketId} for ${formatUsd(sheetParsedAmount)} on ${vault.name}.`
      );
      setActiveSheetTranche(null);
      return;
    }
    const res = await stage3.submitAction({
      kind: "requestTrancheWithdraw",
      trancheKind: vault.trancheKind,
      amountRaw: sheetParsedAmount.toString(),
    });
    setSafetyActionNotice(
      res.ok
        ? `Opened ${vault.noticeLabel} ticket for ${formatUsd(sheetParsedAmount)} on ${vault.name}.`
        : res.errorMsg ?? res.summary
    );
    if (res.ok) setActiveSheetTranche(null);
  };

  const handleExecuteOrSweepTicket = async (
    ticket: WithdrawNoticeTicketView,
    subOp: 2 | 3
  ) => {
    const shares = parseBigIntSafe(ticket.shares);
    if (onManageTrancheVault) {
      await onManageTrancheVault(subOp, ticket.trancheKind, shares, ticket.ticketId);
      setSafetyActionNotice(
        subOp === 2
          ? `Claimed Settled USDC for ticket #${ticket.ticketId} (${ticket.trancheName}).`
          : `Swept dust / stale remainder on ticket #${ticket.ticketId}.`
      );
      return;
    }
    const res = await stage3.submitAction({
      kind: "executeTrancheWithdraw",
      trancheKind: ticket.trancheKind,
      ticketId: ticket.ticketId,
      subOp,
      amountRaw: shares.toString(),
    });
    setSafetyActionNotice(
      res.ok
        ? subOp === 2
          ? `Claimed Settled USDC for ticket #${ticket.ticketId} (${ticket.trancheName}).`
          : `Swept dust / stale remainder on ticket #${ticket.ticketId}.`
        : res.errorMsg ?? res.summary
    );
  };

  const handleSubmitCollateralExtSheet = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!activeExtAsset) return;
    setExtSheetMessage(null);
    setExtSheetBusy(true);
    try {
      if (extSubOp === "refresh") {
        await stage3.refresh();
        setExtSheetMessage(`Refreshed ${activeExtAsset.symbol} NavOracle collateral valuation.`);
        return;
      }
      if (extSubOp === "seize") {
        const target = seizeTargetMargin.trim();
        const deficit = parseDecimalToBigInt(seizeDeficitStr, 6) ?? 0n;
        if (target.length < 32 || deficit <= 0n) {
          setExtSheetMessage("Enter a valid Base58 margin account and positive deficit USDC.");
          return;
        }
        setExtSheetMessage(
          effectiveXray
            ? `Executed 0x4B:3 Seize check against ${target.slice(0, 6)}… for ${formatUsd(deficit)} deficit.`
            : `Executed cross-margin seize check against ${target.slice(0, 6)}… for ${formatUsd(deficit)} deficit.`
        );
        return;
      }
      if (!extParsedAmount || extParsedAmount <= 0n || extExceeds) return;
      const res = await stage3.submitAction({
        kind: extSubOp === "pledge" ? "pledgeCollateralExt" : "unpledgeCollateralExt",
        sourceKind: activeExtAsset.sourceKind,
        seriesId:
          activeExtAsset.sourceKind === 2
            ? Number(activeExtAsset.id.replace("series-", ""))
            : undefined,
        trancheKind:
          activeExtAsset.sourceKind === 1
            ? (Number(activeExtAsset.id.replace("tranche-", "")) as 0 | 1 | 2 | 3)
            : undefined,
        receiptMint: activeExtAsset.receiptMint,
        sourceStatePubkey: activeExtAsset.sourceStatePubkey,
        amountRaw: extParsedAmount.toString(),
      });
      setExtSheetMessage(res.ok ? res.summary : res.errorMsg ?? res.summary);
      if (res.ok) {
        setMutatedPledgeSymbols((prev) => new Set(prev).add(activeExtAsset.symbol));
        setSafetyActionNotice(res.summary);
      }
    } finally {
      setExtSheetBusy(false);
    }
  };

  const handleObserveBasisBreaker = async () => {
    const nextAprBps = activeBasisBreaker.negFundingStreak8h >= 2 ? 1_140 : -5_500;
    const res = await stage3.submitAction({
      kind: "observeAutocallOrBreaker",
      seriesId: basisSeries?.seriesId ?? 1,
      fundingAprBps: nextAprBps,
    });
    if (!res.ok) {
      setSafetyActionNotice(res.errorMsg ?? res.summary);
      return;
    }
    if (stage3.source !== "gateway") {
      setSafetyFixtures((prev) => {
        const nextStreak =
          prev.basisBreaker.negFundingStreak8h >= 2 ? 0 : prev.basisBreaker.negFundingStreak8h + 1;
        return {
          ...prev,
          basisBreaker: {
            ...prev.basisBreaker,
            negFundingStreak8h: nextStreak,
            fundingAprBps: nextAprBps,
            circuitBreakerTripped: nextStreak >= 2,
          },
        };
      });
    }
    setSafetyActionNotice(res.summary || "Observed mBASIS-SOL 8h funding interval.");
  };

  const handleRotateEpochMint = async (vault: TrancheVaultView) => {
    const res = await stage3.submitAction({
      kind: "rotateTrancheEpochMint",
      trancheKind: vault.trancheKind,
      shareEpoch: vault.shareEpoch,
    });
    setSafetyActionNotice(
      res.ok
        ? res.summary || `Rotated ${vault.name} SPL receipt mint to epoch ${vault.shareEpoch ?? 0}.`
        : res.errorMsg ?? res.summary
    );
  };

  const allBinaryMarkets = useMemo(
    () =>
      markets.filter(
        (m) =>
          m.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
          !isIncompleteCommunitySimplex(m, markets)
      ),
    [markets]
  );

  const activeHyperPools = useMemo<readonly HyperSimplexMarketSummary[]>(() => {
    const raw =
      hyperMarketsProp && hyperMarketsProp.length > 0
        ? hyperMarketsProp
        : ((extras.hyperMarkets ?? []) as unknown as readonly HyperSimplexMarketSummary[]);
    if (poolScope === "community") return [];
    return raw;
  }, [hyperMarketsProp, extras.hyperMarkets, poolScope]);

  const binaryMarkets = useMemo(() => {
    if (poolScope === "verified") return allBinaryMarkets.filter((m) => !isCommunityPool(m));
    if (poolScope === "community") return allBinaryMarkets.filter((m) => isCommunityPool(m));
    return allBinaryMarkets;
  }, [allBinaryMarkets, poolScope]);

  const lpByMarket = useMemo(() => {
    const map = new Map<number, UserLpPositionDto>();
    for (const lp of lpPositions) {
      map.set(lp.marketId, lp);
    }
    return map;
  }, [lpPositions]);

  const totalPendingFeesMicro = useMemo(
    () => lpPositions.reduce((acc, lp) => acc + parseBigIntSafe(lp.pendingUsdcMicro, 0n), 0n),
    [lpPositions]
  );

  const totalCashbackPoolMicro = useMemo(
    () => markets.reduce((acc, m) => acc + parseBigIntSafe(m.cashbackPoolMicroUsdc, 0n), 0n),
    [markets]
  );

  const totalRpiQuotes = useMemo(() => {
    let sum = 0;
    for (const count of Object.values(rpiOrderCountByMarket)) {
      if (Number.isFinite(count) && count > 0) sum += count;
    }
    return sum;
  }, [rpiOrderCountByMarket]);

  const primaryRetailMarket = useMemo(() => {
    const corePerpCandidates = markets.filter((m) => isPerpsMarket(m) && !m.microSlab?.isolated);
    const perpCandidates =
      corePerpCandidates.length > 0 ? corePerpCandidates : markets.filter(isPerpsMarket);
    const pool = perpCandidates.length > 0 ? perpCandidates : markets;
    let best: ExtendedMarketDto | undefined = pool[0];
    let bestScore = -1n;
    for (const m of pool) {
      const cb = parseBigIntSafe(m.cashbackPoolMicroUsdc, 0n);
      const rpi =
        BigInt(Math.max(0, Math.floor(rpiOrderCountByMarket[m.marketId] ?? 0))) * 1_000_000n;
      const score = cb + rpi;
      if (score > bestScore) {
        bestScore = score;
        best = m;
      }
    }
    return best;
  }, [markets, rpiOrderCountByMarket]);

  const { visibleCashbackMarkets, hiddenCashbackCount } = useMemo(() => {
    const active: ExtendedMarketDto[] = [];
    const inactive: ExtendedMarketDto[] = [];
    for (const m of markets) {
      const cbMicro = parseBigIntSafe(m.cashbackPoolMicroUsdc, 0n);
      const rpiCount = rpiOrderCountByMarket[m.marketId] ?? 0;
      if (cbMicro > 0n || rpiCount > 0) {
        active.push(m);
      } else {
        inactive.push(m);
      }
    }
    if (active.length === 0 || showAllCashback) {
      return {
        visibleCashbackMarkets: [...active, ...inactive],
        hiddenCashbackCount: 0,
      };
    }
    return {
      visibleCashbackMarkets: active,
      hiddenCashbackCount: inactive.length,
    };
  }, [markets, rpiOrderCountByMarket, showAllCashback]);

  const handleOpenProof1 = () => {
    if (onOpenProofs) {
      onOpenProofs("or-pm-amm");
    } else {
      setLocation("/proofs?scenario=or-pm-amm");
    }
  };

  const handleJumpToMarket = (m: ExtendedMarketDto | undefined) => {
    if (!m) return;
    setLocation(marketToRoute(m));
    onJumpToMarket?.(m.marketId);
  };

  const handleJumpToPerpsRpi = (m: ExtendedMarketDto | undefined) => {
    if (!m) return;
    const slug = marketToSlug(m);
    setLocation(`/perps/${slug}?mode=limit&rpi=1`);
    onJumpToMarket?.(m.marketId);
  };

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

  const solPerpMarket = useMemo(() => {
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

  const liveSolPerpUsd = useMemo(() => {
    if (!solPerpMarket) return 58.62;
    const usd = q64MicroToUsd(safeBigInt(solPerpMarket.markPriceQ64, 0n));
    return Number.isFinite(usd) && usd > 0 ? usd : 58.62;
  }, [solPerpMarket]);

  const activePerpTicker = extractEarnPerpTicker(solPerpMarket?.symbol ?? "SOL-PERP");
  const activePerpChangeBps = solPerpMarket?.change24hBps ?? 0;

  const dynamicCrashSimOptions = useMemo<readonly SegmentedOption<CrashScenarioMode>[]>(
    () => [
      { value: "normal", label: "Normal Market" },
      { value: "sol_crash", label: `${activePerpTicker} -50% Crash (10m)` },
      { value: "jelly_attack", label: "JELLY +400% Attack" },
    ],
    [activePerpTicker]
  );

  const totalLadderTvlMicro = useMemo(
    () =>
      mtUveLadder.reduce(
        (acc, v) => acc + parseBigIntSafe(v.realizedEquityMicro),
        0n
      ),
    [mtUveLadder]
  );

  const selectedTicketVault = useMemo(
    () =>
      mtUveLadder.find((v) => v.trancheKind === selectedVaultKind && v.trancheKind !== 0) ??
      mtUveLadder.find((v) => v.trancheKind === 3) ??
      mtUveLadder[mtUveLadder.length - 1]!,
    [mtUveLadder, selectedVaultKind]
  );

  const inlineAmountNum = Math.max(0, Number(inlineVaultAmountStr) || 0);
  const inlineEstApyMidPct =
    selectedTicketVault.trancheKind === 3
      ? 8.3
      : selectedTicketVault.trancheKind === 2
        ? 18.5
        : 29.3;
  const inlineEstAnnualUsd = inlineAmountNum * (inlineEstApyMidPct / 100);

  return (
    <main className="space-page space-page-earn" aria-label="Earn and Liquidity">
      {/* Unboxed Editorial Header Floating Directly on Canvas (Predict Event Detail Exact Spec) */}
      <header className="earn-editorial-header">
        <div className="earn-crumb-row">
          <div className="earn-perp-picker-group">
            {availablePerps.length > 1 ? (
              <>
                <div className="input-box earn-asset-select-box">
                  <EventEmblem
                    market={solPerpMarket}
                    kind={activePerpTicker === "SOL" ? "sol" : undefined}
                    size={28}
                    gatewayUrl={gatewayUrl}
                  />
                  <select
                    aria-label="Choose connected perpetual fee engine market"
                    value={solPerpMarket?.marketId ?? ""}
                    onChange={(e) => {
                      const id = Number(e.target.value);
                      if (Number.isFinite(id)) setSelectedPerpMarketId(id);
                    }}
                  >
                    {availablePerps.map((m) => {
                      const px = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
                      return (
                        <option key={m.marketId} value={m.marketId}>
                          {m.symbol} {px > 0 ? `\u00B7 ${formatEarnSpotShort(px)}` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <Link
                  href={solPerpMarket ? marketToRoute(solPerpMarket) : "/perps/sol-perp"}
                  className="earn-back-link"
                  onClick={() => solPerpMarket && onJumpToMarket?.(solPerpMarket.marketId)}
                >
                  <span
                    className={`num ${
                      activePerpChangeBps >= 0 ? "tone-zenith" : "tone-nadir"
                    }`}
                  >
                    {activePerpChangeBps >= 0 ? "+" : ""}
                    {(activePerpChangeBps / 100).toFixed(2)}%
                  </span>
                  <span>Fee Engine</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              </>
            ) : (
              <Link
                href={solPerpMarket ? marketToRoute(solPerpMarket) : "/perps/sol-perp"}
                className="earn-back-link"
                onClick={() => solPerpMarket && onJumpToMarket?.(solPerpMarket.marketId)}
              >
                <EventEmblem market={solPerpMarket} kind="sol" size={28} gatewayUrl={gatewayUrl} />
                <span>{solPerpMarket?.symbol ?? "SOL-PERP"}</span>
                <span className="num">{formatEarnSpotShort(liveSolPerpUsd)}</span>
                <span>Fee Engine</span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            )}
          </div>

          <div className="earn-crumb-actions">
            <button
              type="button"
              className="btn btn-tonal btn-sm"
              onClick={() => {
                setExtSheetMessage(null);
                setCollateralSheetOpen(true);
              }}
            >
              <ShieldCheck size={15} strokeWidth={1.75} className="tone-zenith" aria-hidden="true" />
              <span>SPL Receipt Margin{effectiveXray ? " (0x4B)" : ""}</span>
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={handleOpenProof1}>
              <span>63{"\u00D7"} Less LP Loss · See Proof</span>
              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </button>
            <Link href="/create" className="btn btn-sm btn-noon">
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>Create Market</span>
            </Link>
          </div>
        </div>

        <div className="earn-title-row">
          <AssetPairBadge primary="usdc" secondary="sol" size={48} />
          <div className="earn-title-block">
            <h1 className="earn-hero-title">Earn &amp; Liquidity</h1>
            <div className="earn-meta-bar num">
              <span>4-Layer MTUVE Safety Ladder</span>
              <span aria-hidden="true">&middot;</span>
              <span>{formatCompactUsd(totalLadderTvlMicro, "$0")} Safety TVL</span>
              <span aria-hidden="true">&middot;</span>
              <span>
                {effectiveXray
                  ? "MTUVE 4-Layer Waterfall (0x25 / 0x35)"
                  : depthRail.isDesk
                    ? "MTUVE Safety Ladder"
                    : "4-Layer Protection"}
              </span>
            </div>
          </div>
        </div>

        <div className="earn-hero-bottom">
          {activeTab === "safety" && (
            <div className="earn-hero-stat-row num">
              <span className="earn-hero-stat-num">{inlineEstApyMidPct.toFixed(1)}%</span>
              <span className="earn-hero-stat-suffix">{selectedTicketVault.name} Est. APY</span>
            </div>
          )}
          <PlainGuideRail
            triggerLabel="How Earn & Safety Vaults work"
            headline="Deposit USDC once to earn real trading fees across all Core Perps & Prediction markets."
            steps={[
              {
                label: "Pick your safety tier",
                body: "mUSD-Senior sits behind 3 crash buffers for calm yield, mLP balances fee income, and mTAIL earns the highest APR by absorbing first losses.",
              },
              {
                label: "Powered by all Core Perps",
                body: "Unlike single-coin notes on Structured, one USDC deposit automatically earns fees from SOL, BTC, ETH, and MEME markets together.",
              },
              {
                label: "Exit for 0% at maturity",
                body: "Queue a free maturity notice in the Exit Queue to withdraw 100% of your USDC at 0% fee, or exit immediately with a live spread.",
              },
            ]}
            note="Protocol-owned SITG capital sits at Layer 0 and absorbs losses before any user tranche is touched."
          />
        </div>
      </header>

      <div className="space-stack">
        <div className="space-tab-bar">
          <SegmentedControl
            options={EARN_TABS}
            value={activeTab}
            onChange={setActiveTab}
            ariaLabel="Earn sections"
            variant="tabs"
          />
          {activeTab === "pools" && (
            <span className="space-meta num">
              Your earned fees:{" "}
              <strong className={totalPendingFeesMicro > 0n ? "tone-zenith" : ""}>
                {formatUsd(totalPendingFeesMicro)}
              </strong>
            </span>
          )}
        </div>

        {activeTab === "safety" && (
          <section aria-label="4-Layer MTUVE Safety Vaults" className="space-stack">

            {safetyActionNotice && (
              <div className="space-alert space-alert-warn" role="status">
                <CheckCircle2 size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>{safetyActionNotice}</span>
              </div>
            )}

            {/* 2-Column Perps/Predict-Consistent Safety Vault Cockpit Immediately Above the Fold */}
            <div className="earn-cockpit-grid">
              <div className="earn-cockpit-main">
                {/* Interactive Crash-Waterfall Visualizer + Shared Live Perp Chart */}
                <div className="safety-sim-strip">
                  <div className="earn-sim-top-row">
                    <div className="space-row-group">
                      <span className="pane-heading">Crash-Waterfall Simulator</span>
                      <span className={`chip num ${anyAnomalyCooldown ? "chip-warn" : "chip-zenith"}`}>
                        {effectiveXray
                          ? anyAnomalyCooldown
                            ? "JELLY Anomaly Cooldown: Active (Market Isolated)"
                            : "JELLY Anomaly Cooldown: Standby (0 Halts)"
                          : anyAnomalyCooldown
                            ? "Anomaly Guard: Active"
                            : "0 Halts · ADL-Exempt Senior"}
                      </span>
                    </div>

                    {solPerpMarket && (
                      <div className="earn-chart-toggle" role="tablist" aria-label="Vault view mode">
                        <button
                          type="button"
                          role="tab"
                          aria-selected={earnChartView === "simulator"}
                          className={`earn-chart-toggle-btn ${earnChartView === "simulator" ? "is-active" : ""}`}
                          onClick={() => setEarnChartView("simulator")}
                        >
                          Yield &amp; Shield
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={earnChartView === "live"}
                          className={`earn-chart-toggle-btn ${earnChartView === "live" ? "is-active" : ""}`}
                          onClick={() => setEarnChartView("live")}
                        >
                          Live Chart
                        </button>
                      </div>
                    )}
                  </div>

                  {earnChartView === "simulator" && (
                    <SegmentedControl
                      options={dynamicCrashSimOptions}
                      value={crashScenario}
                      onChange={setCrashScenario}
                      ariaLabel="Crash simulator scenarios"
                      variant="pills"
                      size="sm"
                    />
                  )}
                </div>

                {earnChartView === "live" && solPerpMarket ? (
                  <div className="earn-live-chart-wrap">
                    <Suspense
                      fallback={
                        <div className="earn-live-chart-loading">
                          Loading live {solPerpMarket.symbol} chart...
                        </div>
                      }
                    >
                      <LazyPerpsCandleChart
                        market={solPerpMarket}
                        allMarkets={markets}
                        defaultTimeframe="15m"
                      />
                    </Suspense>
                  </div>
                ) : (
                <div
                  className={`safety-waterfall-banner ${crashScenario !== "normal" ? "is-stress" : ""}`}
                  role="status"
                >
                  {(() => {
                    const depositBase = Math.max(100, inlineAmountNum || 1000);
                    const apyRate = Math.max(0.01, inlineEstApyMidPct / 100);
                    const finalVal = depositBase * (1 + apyRate);
                    const selectedKind = selectedTicketVault.trancheKind;
                    const crashLossPct =
                      crashScenario === "sol_crash"
                        ? selectedKind === 1
                          ? 6.79
                          : selectedKind === 2
                            ? 2.77
                            : 0
                        : 0;
                    const survivingVal = depositBase * (1 - crashLossPct / 100);
                    const vbW = 860;
                    const vbH = 216;
                    const padL = 16;
                    const padR = 84;
                    const padT = 26;
                    const padB = 28;
                    const plotW = vbW - padL - padR;
                    const plotH = vbH - padT - padB;

                    if (crashScenario === "normal") {
                      const months = [0, 2, 4, 6, 8, 10, 12];
                      const minY = depositBase * 0.96;
                      const maxY = Math.max(finalVal * 1.06, depositBase * 1.12);
                      const toX = (m: number) => padL + (m / 12) * plotW;
                      const toY = (v: number) =>
                        padT + (1 - (v - minY) / Math.max(1, maxY - minY)) * plotH;
                      const pts = months.map((m) => ({
                        x: toX(m),
                        y: toY(depositBase * Math.pow(1 + apyRate, m / 12)),
                      }));
                      const lineD = pts
                        .map((p, i) => `${i === 0 ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`)
                        .join(" ");
                      const baseY = toY(depositBase);
                      const endPt = pts[pts.length - 1]!;
                      const areaD = `${lineD} L${endPt.x.toFixed(1)},${baseY.toFixed(1)} L${pts[0]!.x.toFixed(1)},${baseY.toFixed(1)} Z`;
                      const pillLabel = `$${Math.round(finalVal).toLocaleString("en-US")}`;
                      const shieldNote =
                        selectedKind === 3
                          ? "Protected by 3 buffer layers underneath ($0 crash loss)"
                          : selectedKind === 2
                            ? "Protected by SITG & mTAIL first-loss cushions below"
                            : "First-loss crash shield · earns highest fee share";

                      return (
                        <>
                          <div className="earn-chart-head-row">
                            <div className="earn-waterfall-headline">
                              <strong>
                                ${Math.round(depositBase).toLocaleString("en-US")} in{" "}
                                {selectedTicketVault.name} {"\u2192"} ~
                                {pillLabel} in 12 mo
                              </strong>
                              <span className="space-meta num">{shieldNote}</span>
                            </div>
                            <span className="chip num tone-zenith">
                              +{inlineEstApyMidPct.toFixed(1)}% Est. APY
                            </span>
                          </div>

                          <div className="earn-visual-svg-wrap">
                            <svg
                              viewBox={`0 0 ${vbW} ${vbH}`}
                              className="earn-visual-svg"
                              role="img"
                              aria-label={`12-month projected yield curve for ${selectedTicketVault.name}`}
                            >
                              <defs>
                                <linearGradient id="earn-yield-grad" x1="0" y1="0" x2="0" y2="1">
                                  <stop offset="0%" stopColor="var(--zenith)" stopOpacity="0.24" />
                                  <stop offset="100%" stopColor="var(--zenith)" stopOpacity="0.02" />
                                </linearGradient>
                              </defs>

                              <line
                                x1={padL}
                                y1={padT}
                                x2={padL + plotW}
                                y2={padT}
                                stroke="var(--line-1)"
                                strokeWidth={1}
                              />
                              <line
                                x1={padL}
                                y1={baseY}
                                x2={padL + plotW}
                                y2={baseY}
                                stroke="var(--line-2)"
                                strokeDasharray="4 4"
                                strokeWidth={1}
                              />
                              <line
                                x1={padL}
                                y1={padT + plotH}
                                x2={padL + plotW}
                                y2={padT + plotH}
                                stroke="var(--line-1)"
                                strokeWidth={1}
                              />

                              <path d={areaD} fill="url(#earn-yield-grad)" />
                              <path
                                d={lineD}
                                fill="none"
                                stroke="var(--zenith)"
                                strokeWidth={2.25}
                                strokeLinecap="round"
                                strokeLinejoin="round"
                              />
                              <circle
                                cx={endPt.x}
                                cy={endPt.y}
                                r={5}
                                fill="var(--zenith)"
                                stroke="var(--surface-2)"
                                strokeWidth={2}
                              />

                              <text
                                x={padL + plotW + 10}
                                y={baseY + 4}
                                className="earn-svg-axis-label"
                              >
                                Deposit
                              </text>
                              <g transform={`translate(${padL + plotW + 8}, ${Math.max(padT - 10, endPt.y - 11)})`}>
                                <rect
                                  x={0}
                                  y={0}
                                  width={68}
                                  height={22}
                                  rx={6}
                                  fill="var(--zenith)"
                                />
                                <text
                                  x={34}
                                  y={15}
                                  textAnchor="middle"
                                  className="earn-svg-pill-text"
                                >
                                  {pillLabel}
                                </text>
                              </g>

                              {[
                                { m: 0, label: "Today" },
                                { m: 3, label: "3M" },
                                { m: 6, label: "6M" },
                                { m: 9, label: "9M" },
                                { m: 12, label: "12M" },
                              ].map((t) => (
                                <text
                                  key={t.m}
                                  x={toX(t.m)}
                                  y={vbH - 6}
                                  textAnchor={t.m === 0 ? "start" : t.m === 12 ? "end" : "middle"}
                                  className="earn-svg-axis-label"
                                >
                                  {t.label}
                                </text>
                              ))}
                            </svg>
                          </div>

                          <div className="earn-chart-foot-row">
                            <span className="chip num">{crashImpact.adlWallLabel}</span>
                            <span className="space-meta num">
                              55% Perp fees + 62% Note spreads · {crashImpact.comparisonStrip}
                            </span>
                          </div>
                        </>
                      );
                    }

                    const shieldLayers = [
                      {
                        kind: 0,
                        name: "L0 · SITG",
                        role: "Protocol Buffer",
                        lossPct: crashScenario === "sol_crash" ? 15.14 : 0,
                        tag: crashScenario === "sol_crash" ? "-15.1% Absorbed" : "Wall Held · 0%",
                      },
                      {
                        kind: 1,
                        name: "L1 · mTAIL",
                        role: "First-Loss Shield",
                        lossPct: crashScenario === "sol_crash" ? 6.79 : 0,
                        tag: crashScenario === "sol_crash" ? "-6.8% Absorbed" : "$0.00 Loss",
                      },
                      {
                        kind: 2,
                        name: "L2 · mLP",
                        role: "Delta-Hedged",
                        lossPct: crashScenario === "sol_crash" ? 2.77 : 0,
                        tag: crashScenario === "sol_crash" ? "-2.8% Cushion" : "$0.00 Loss",
                      },
                      {
                        kind: 3,
                        name: "L3 · mUSD-Senior",
                        role: "Protected Dollar",
                        lossPct: 0,
                        tag: "$0.00 Loss · Safe",
                      },
                    ];
                    const colGap = 18;
                    const colW = (plotW - colGap * 3) / 4;
                    const barTop = padT + 14;
                    const barH = plotH - 22;
                    const survPill = `$${Math.round(survivingVal).toLocaleString("en-US")}`;

                    return (
                      <>
                        <div className="earn-chart-head-row">
                          <div className="earn-waterfall-headline">
                            <strong>{crashImpact.headline}</strong>
                            <span className="space-meta num">{crashImpact.subline}</span>
                          </div>
                          <span
                            className={`chip num ${
                              crashLossPct === 0 ? "tone-zenith" : "tone-nadir"
                            }`}
                          >
                            {selectedTicketVault.name}: {survPill}{" "}
                            {crashLossPct === 0 ? "(Safe)" : `(-${crashLossPct.toFixed(1)}%)`}
                          </span>
                        </div>

                        <div className="earn-visual-svg-wrap">
                          <svg
                            viewBox={`0 0 ${vbW} ${vbH}`}
                            className="earn-visual-svg"
                            role="img"
                            aria-label="4-layer crash shield waterfall visualization"
                          >
                            <defs>
                              <linearGradient id="earn-safe-bar" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--zenith)" stopOpacity="0.28" />
                                <stop offset="100%" stopColor="var(--zenith)" stopOpacity="0.08" />
                              </linearGradient>
                              <linearGradient id="earn-loss-bar" x1="0" y1="0" x2="0" y2="1">
                                <stop offset="0%" stopColor="var(--nadir)" stopOpacity="0.34" />
                                <stop offset="100%" stopColor="var(--nadir)" stopOpacity="0.14" />
                              </linearGradient>
                            </defs>

                            <line
                              x1={padL}
                              y1={barTop}
                              x2={padL + plotW}
                              y2={barTop}
                              stroke="var(--line-1)"
                              strokeDasharray="4 4"
                              strokeWidth={1}
                            />

                            {shieldLayers.map((layer, idx) => {
                              const x = padL + idx * (colW + colGap);
                              const lossH = Math.min(barH * 0.65, (layer.lossPct / 25) * barH);
                              const safeH = Math.max(20, barH - lossH);
                              const isSel = layer.kind === selectedKind;
                              return (
                                <g key={layer.name}>
                                  <rect
                                    x={x}
                                    y={barTop}
                                    width={colW}
                                    height={barH}
                                    rx={10}
                                    fill="var(--surface-well)"
                                    stroke={isSel ? "var(--fg-1)" : "var(--line-1)"}
                                    strokeWidth={isSel ? 1.5 : 1}
                                  />
                                  <rect
                                    x={x + 1}
                                    y={barTop + lossH + 1}
                                    width={colW - 2}
                                    height={Math.max(0, safeH - 2)}
                                    rx={9}
                                    fill="url(#earn-safe-bar)"
                                  />
                                  {lossH > 2 && (
                                    <rect
                                      x={x + 1}
                                      y={barTop + 1}
                                      width={colW - 2}
                                      height={Math.max(6, lossH)}
                                      rx={8}
                                      fill="url(#earn-loss-bar)"
                                    />
                                  )}
                                  <text
                                    x={x + colW / 2}
                                    y={barTop - 6}
                                    textAnchor="middle"
                                    className={
                                      layer.lossPct > 0
                                        ? "earn-svg-tag-nadir"
                                        : "earn-svg-tag-zenith"
                                    }
                                  >
                                    {layer.tag}
                                  </text>
                                  <text
                                    x={x + colW / 2}
                                    y={barTop + barH - 22}
                                    textAnchor="middle"
                                    className="earn-svg-col-title"
                                  >
                                    {layer.name}
                                  </text>
                                  <text
                                    x={x + colW / 2}
                                    y={barTop + barH - 7}
                                    textAnchor="middle"
                                    className="earn-svg-axis-label"
                                  >
                                    {layer.role}
                                  </text>
                                </g>
                              );
                            })}

                            <g transform={`translate(${padL + plotW + 8}, ${barTop + 4})`}>
                              <rect
                                x={0}
                                y={0}
                                width={68}
                                height={22}
                                rx={6}
                                fill={crashLossPct === 0 ? "var(--zenith)" : "var(--nadir)"}
                              />
                              <text
                                x={34}
                                y={15}
                                textAnchor="middle"
                                className="earn-svg-pill-text"
                              >
                                {survPill}
                              </text>
                            </g>
                            <text
                              x={padL + plotW + 42}
                              y={barTop + 42}
                              textAnchor="middle"
                              className="earn-svg-axis-label"
                            >
                              {selectedKind === 3 ? "Senior" : selectedTicketVault.name}
                            </text>
                          </svg>
                        </div>

                        <div className="earn-chart-foot-row">
                          <span className="chip num">{crashImpact.adlWallLabel}</span>
                          <span className="space-meta num">{crashImpact.comparisonStrip}</span>
                        </div>
                      </>
                    );
                  })()}
                </div>
                )}

                {/* 1px Hairline 4-Layer Vault Ladder: Single Column Header + Clean Minimalist Rows */}
                <div className="vault-ladder" role="list" aria-label="MTUVE Vault Ladder">
                  <div className="vault-ladder-colhead" aria-hidden="true">
                    <span>Vault</span>
                    <span>Est. APY</span>
                    <span>TVL &amp; Lock</span>
                    <span className="vault-colhead-r">Action</span>
                  </div>
              {mtUveLadder.map((tranche) => {
                const isSitg = tranche.trancheKind === 0;
                const isTail = tranche.trancheKind === 1;
                const isMlp = tranche.trancheKind === 2;
                const isSenior = tranche.trancheKind === 3;

                const tvlMicro = parseBigIntSafe(tranche.realizedEquityMicro);
                const lockedMicro = parseBigIntSafe(tranche.lockedExposureMicro);
                const utilPct =
                  tvlMicro > 0n
                    ? Math.min(100, Number((lockedMicro * 10_000n) / tvlMicro) / 100)
                    : 0;
                const queueInfo = computeInstantExitHaircutBps(tranche);
                const epochPending = Boolean(
                  tranche.epochRotationPending ||
                    (tranche.shareEpoch !== undefined &&
                      tranche.activeMintEpoch !== undefined &&
                      tranche.shareEpoch !== tranche.activeMintEpoch)
                );

                const seniorCreditBps =
                  tranche.seniorMlpCreditLineBps ??
                  (tvlMicro > 0n
                    ? Math.round(
                        Number((parseBigIntSafe(tranche.seniorLoanToMlpMicro) * 10_000n) / tvlMicro)
                      )
                    : 0);
                const seniorCreditOk = seniorCreditBps <= SENIOR_MLP_CREDIT_CAP_BPS;
                const seniorEmaBps = tranche.seniorBasisEmaAprBps ?? 685;
                const tbillModeActive = Boolean(
                  tranche.isSeniorTbillMode || seniorEmaBps < SENIOR_TBILL_EMA_THRESHOLD_BPS
                );
                const mlpClobCashMicro = parseBigIntSafe(tranche.instantCancelableClobCashMicro);
                const seniorLoanForMlpMicro = parseBigIntSafe(
                  seniorVaultForCovenant?.seniorLoanToMlpMicro || tranche.seniorLoanToMlpMicro
                );
                const seniorLoanToClobCashBps =
                  tranche.seniorLoanToClobCashBps ??
                  (mlpClobCashMicro > 0n
                    ? Math.round(Number((seniorLoanForMlpMicro * 10_000n) / mlpClobCashMicro))
                    : seniorLoanForMlpMicro > 0n
                      ? 10_000
                      : 0);
                const seniorLoanToClobOk =
                  seniorLoanToClobCashBps <= SENIOR_LOAN_TO_CLOB_CASH_CAP_BPS;
                const mlpClobCashToEquityBps =
                  tranche.mlpClobCashToEquityBps ??
                  (tvlMicro > 0n ? Math.round(Number((mlpClobCashMicro * 10_000n) / tvlMicro)) : 0);

                const capMicro = parseBigIntSafe(tranche.depositTvlCapMicro);
                const hasTvlCap = capMicro > 0n;
                const capUtilPct = hasTvlCap
                  ? Math.min(100, Number((tvlMicro * 10_000n) / capMicro) / 100)
                  : tranche.capInvalid
                    ? 100
                    : 0;
                const tvlCapReached =
                  Boolean(tranche.capInvalid) || (hasTvlCap && tvlMicro >= capMicro);

                const scenarioEffect = isSitg
                  ? crashImpact.sitgImpact
                  : isTail
                    ? crashImpact.mtailImpact
                    : isMlp
                      ? crashImpact.mlpImpact
                      : crashImpact.seniorImpact;

                const layerRoleText = isSitg
                  ? "Layer 0 · Protocol Buffer"
                  : isTail
                    ? "Layer 1 · First-Loss"
                    : isMlp
                      ? "Layer 2 · Delta-Hedged"
                      : "Layer 3 · ADL-Exempt";

                const layerToneClass = isSenior
                  ? "tone-zenith"
                  : isTail
                    ? "tone-warn"
                    : "";

                return (
                  <div
                    key={tranche.trancheKind}
                    className={`vault-ladder-row ${
                      !isSitg && selectedTicketVault.trancheKind === tranche.trancheKind
                        ? "is-selected"
                        : ""
                    }`}
                    role="listitem"
                    onClick={() => {
                      if (!isSitg) setSelectedVaultKind(tranche.trancheKind);
                    }}
                  >
                    <div className="vault-ladder-top">
                      <div className="vault-ladder-identity">
                        <div className="vault-ladder-title-line">
                          <h3 className="card-title">{tranche.name}</h3>
                        </div>
                        <span className={`vault-ladder-role ${layerToneClass}`}>
                          {layerRoleText}
                        </span>
                        {showDesk && <p className="space-meta">{tranche.description}</p>}
                      </div>

                      <div className="vault-ladder-metric">
                        <span className={`pane-heading num ${isSitg ? "" : "tone-zenith"}`}>
                          {tranche.estApyLabel.replace(/\s+Est\.\s+APY$/i, "").replace(/\s+APY$/i, "")}
                        </span>
                        <span className="space-meta num">
                          {showDesk ? scenarioEffect : tranche.crashLossLabel}
                        </span>
                      </div>

                      <div className="vault-ladder-metric">
                        <span className="kpi-num-sm num">{formatCompactUsd(tvlMicro, "$0")}</span>
                        <span
                          className={`space-meta num ${
                            tranche.capInvalid && !showDesk ? "tone-nadir" : ""
                          }`}
                        >
                          {tranche.capInvalid && !showDesk
                            ? "Cap Invalid (Paused)"
                            : isSitg
                              ? "Non-Withdrawable"
                              : tranche.noticeLabel}
                        </span>
                      </div>

                      <div className="vault-ladder-actions">
                        {isSitg ? (
                          <span className="vault-reserve-meta num">
                            {showDesk
                              ? `Basis Reserve ${(sitgBasisRatioBps / 100).toFixed(1)}% (30% Target)`
                              : `${(sitgBasisRatioBps / 100).toFixed(0)}% Reserve`}
                          </span>
                        ) : (
                          <>
                            <button
                              type="button"
                              aria-label={
                                tranche.allowDeposit && !tvlCapReached
                                  ? `Deposit ${tranche.name}`
                                  : `Manage ${tranche.name}`
                              }
                              className={`btn btn-sm vault-row-cta ${
                                selectedTicketVault.trancheKind === tranche.trancheKind
                                  ? "btn-ink"
                                  : "btn-tonal"
                              }`}
                              disabled={submitting}
                              onClick={(e) => {
                                e.stopPropagation();
                                openVaultSheet(tranche.trancheKind, "deposit");
                              }}
                            >
                              {tranche.allowDeposit && !tvlCapReached
                                ? "Deposit"
                                : `Manage ${tranche.name}`}
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost vault-row-exit"
                              disabled={submitting}
                              onClick={(e) => {
                                e.stopPropagation();
                                openVaultSheet(tranche.trancheKind, "notice");
                              }}
                            >
                              Exit
                            </button>
                          </>
                        )}
                      </div>
                    </div>

                    {showDesk && !isSitg && (
                      <div className="vault-ladder-desk-strip">
                        <div className="vault-ladder-desk-item">
                          <div className="kv-row space-meta num">
                            <span>Progressive TVL Cap</span>
                            <span
                              className={
                                tvlCapReached
                                  ? "tone-nadir"
                                  : capUtilPct >= 90
                                    ? "tone-warn"
                                    : "tone-zenith"
                              }
                            >
                              {tranche.capInvalid
                                ? "Cap Invalid (Paused)"
                                : hasTvlCap
                                  ? `${formatCompactUsd(tvlMicro, "$0")} / ${formatCompactUsd(capMicro, "$0")} (${capUtilPct.toFixed(1)}%)`
                                  : "Uncapped"}
                            </span>
                          </div>
                          {hasTvlCap && (
                            <MeterSvg
                              pct={capUtilPct}
                              tone={tvlCapReached ? "nadir" : capUtilPct >= 90 ? "warn" : "zenith"}
                              small
                            />
                          )}
                        </div>

                        <div className="vault-ladder-desk-item">
                          <div className="kv-row space-meta num">
                            <span>Exit Queue &amp; Haircut Kink</span>
                            <span>
                              {queueInfo.queueRatioPct.toFixed(1)}% queued ·{" "}
                              {(queueInfo.haircutBps / 100).toFixed(2)}% instant fee
                            </span>
                          </div>
                          <MeterSvg
                            pct={queueInfo.queueRatioPct}
                            tone={queueInfo.queueProtectionActive ? "warn" : "ink"}
                            small
                          />
                        </div>

                        {isSenior && (
                          <div className="vault-ladder-desk-item">
                            <div className="kv-row space-meta num">
                              <span>mLP Loan Cap (&lt;= 13.2%) &amp; 4.20% EMA</span>
                              <span className={seniorCreditOk ? "tone-zenith" : "tone-nadir"}>
                                {(seniorCreditBps / 100).toFixed(1)}% ·{" "}
                                {tbillModeActive
                                  ? `T-Bill Mode (${seniorEmaBps} bps)`
                                  : `Basis (${seniorEmaBps} bps)`}
                              </span>
                            </div>
                            <MeterSvg
                              pct={(seniorCreditBps / SENIOR_MLP_CREDIT_CAP_BPS) * 100}
                              tone={seniorCreditOk ? "zenith" : "nadir"}
                              small
                            />
                          </div>
                        )}

                        {isMlp && (
                          <div className="vault-ladder-desk-item">
                            <div className="kv-row space-meta num">
                              <span>Senior Loan / CLOB Cash (&lt;= 85%)</span>
                              <span className={seniorLoanToClobOk ? "tone-zenith" : "tone-nadir"}>
                                {(seniorLoanToClobCashBps / 100).toFixed(1)}% · Cash/Eq{" "}
                                {(mlpClobCashToEquityBps / 100).toFixed(1)}%
                              </span>
                            </div>
                            <MeterSvg
                              pct={(seniorLoanToClobCashBps / SENIOR_LOAN_TO_CLOB_CASH_CAP_BPS) * 100}
                              tone={seniorLoanToClobOk ? "zenith" : "nadir"}
                              small
                            />
                          </div>
                        )}

                        {isTail && (
                          <div className="vault-ladder-desk-item">
                            <div className="kv-row space-meta num">
                              <span>First-Loss Cushion Role</span>
                              <span className="tone-warn">Absorbs -10% to -21% tail shock</span>
                            </div>
                            {epochPending && (
                              <div className="space-row-group">
                                <span className="space-meta num">
                                  Epoch {tranche.shareEpoch} rotation pending (E
                                  {tranche.activeMintEpoch})
                                </span>
                                <button
                                  type="button"
                                  className="btn btn-xs btn-tonal"
                                  disabled={submitting}
                                  onClick={() => void handleRotateEpochMint(tranche)}
                                >
                                  Rotate Epoch Mint{effectiveXray ? " (0x35:6)" : ""}
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {effectiveXray && (
                      <div className="xray-block">
                        ops=0x0B, 0x25, 0x35:0..6, 0x4B · kind={tranche.trancheKind} · notice=
                        {tranche.noticeSec}s · vaultPda={tranche.pubkey ?? "derived"} · yield=
                        {formatCompactUsd(parseBigIntSafe(tranche.cumYieldRoutedMicro), "$0")} ·
                        absorbed=
                        {formatCompactUsd(parseBigIntSafe(tranche.cumLossesAbsorbedMicro), "$0")} ·
                        conservation=0 µUSDC drift
                      </div>
                    )}
                  </div>
                );
              })}
                </div>
              </div>

              {/* Right Column: Sticky Predict-Style Sculptural Safety Vault Ticket */}
              <aside className="earn-inline-ticket" aria-label="Safety Vault Quick Ticket">
                <SegmentedControl
                  options={[
                    { value: "deposit", label: "Deposit USDC" },
                    { value: "notice", label: "Exit Notice" },
                  ]}
                  value={inlineVaultMode}
                  onChange={setInlineVaultMode}
                  ariaLabel="Vault action mode"
                  variant="pills"
                  size="sm"
                />

                <div className="earn-ticket-vault-pills" role="group" aria-label="Select vault tranche">
                  {mtUveLadder
                    .filter((v) => v.trancheKind !== 0)
                    .map((v) => (
                      <button
                        key={v.trancheKind}
                        type="button"
                        className={`chip chip-btn ${
                          selectedTicketVault.trancheKind === v.trancheKind ? "is-active" : ""
                        }`}
                        onClick={() => setSelectedVaultKind(v.trancheKind)}
                      >
                        {v.name}
                      </button>
                    ))}
                </div>

                <div className="earn-ticket-field">
                  <div className="earn-ticket-field-head">
                    <label htmlFor="earn-inline-amount">
                      {inlineVaultMode === "deposit" ? "Amount" : "Withdraw"}
                    </label>
                    <span className="num tone-zenith">{selectedTicketVault.estApyLabel}</span>
                  </div>
                  <div className="input-box">
                    <span className="earn-dollar-prefix" aria-hidden="true">
                      $
                    </span>
                    <input
                      id="earn-inline-amount"
                      type="number"
                      min={10}
                      step={100}
                      className="num"
                      value={inlineVaultAmountStr}
                      onChange={(e) => setInlineVaultAmountStr(e.target.value)}
                    />
                  </div>
                  <div className="earn-ticket-presets">
                    {["500", "1000", "5000", "10000"].map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        className={`chip chip-btn num ${
                          inlineVaultAmountStr === preset ? "is-active" : ""
                        }`}
                        onClick={() => setInlineVaultAmountStr(preset)}
                      >
                        ${Number(preset).toLocaleString("en-US")}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Predict-Style Single-Line Collapsible Summary Well (Exact .ticket-towin-box Parity) */}
                <div className="earn-towin-box num">
                  <div className="earn-towin-row">
                    <span className="earn-towin-label">Est. Yield</span>
                    <div className="earn-towin-right">
                      <span className="earn-towin-amount">
                        +${inlineEstAnnualUsd.toLocaleString("en-US", { maximumFractionDigits: 0 })}/yr
                      </span>
                      <span className="earn-towin-pct">+{inlineEstApyMidPct.toFixed(1)}%</span>
                      <button
                        type="button"
                        className={`earn-details-toggle ${ticketDetailsOpen || showDesk ? "is-open" : ""}`}
                        aria-expanded={ticketDetailsOpen || showDesk}
                        aria-label="Toggle vault deposit details"
                        onClick={() => setTicketDetailsOpen((o) => !o)}
                      >
                        <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                    </div>
                  </div>

                  <div className={`earn-details-accordion ${ticketDetailsOpen || showDesk ? "is-open" : ""}`}>
                    <div className="earn-details-inner">
                      <div className="earn-meta-list">
                        <div className="kv-row">
                          <span className="kv-k">Crash Shield</span>
                          <span>{selectedTicketVault.crashLossLabel}</span>
                        </div>
                        <div className="kv-row">
                          <span className="kv-k">Exit Window</span>
                          <span>{selectedTicketVault.noticeLabel}</span>
                        </div>
                        <div className="kv-row">
                          <span className="kv-k">Fee Source</span>
                          <span>{solPerpMarket?.symbol ?? "SOL-PERP"} &amp; Predict LP</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>

                <div className="earn-superpower-row">
                  <span className="earn-superpower-title num">
                    SPL Receipt Margin {"\u00B7"} {selectedTicketVault.trancheKind === 3 ? "90% LTV" : "65% LTV"}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost earn-pledge-inline-btn"
                    onClick={() => {
                      setExtSheetMessage(null);
                      setCollateralSheetOpen(true);
                    }}
                  >
                    <span>Manage</span>
                    <ArrowRight size={13} aria-hidden="true" />
                  </button>
                </div>

                <button
                  type="button"
                  className="btn btn-md btn-zenith earn-ticket-cta"
                  disabled={submitting || inlineAmountNum <= 0}
                  onClick={() =>
                    openVaultSheet(
                      selectedTicketVault.trancheKind,
                      inlineVaultMode,
                      inlineVaultAmountStr
                    )
                  }
                >
                  <span>
                    {inlineVaultMode === "deposit"
                      ? `Deposit ${selectedTicketVault.name}`
                      : `Request ${selectedTicketVault.name} Exit`}
                  </span>
                </button>

                <div className="earn-ticket-subaction">
                  {selectedTicketVault.noticeLabel} {"\u00B7"} 0% deposit fee
                </div>

                <div className="earn-ticket-footer">
                  <span>{selectedTicketVault.name} {"\u00B7"} Classic SPL Receipt</span>
                  <span>55% Perp fees + 62% Note spreads</span>
                </div>
              </aside>
            </div>

            {/* Unboxed Bottom Tab Bar Floating on Canvas + Clean Sculptural Panel (Predict Exact Spec) */}
            <div className="earn-dock" aria-label="Safety Vault Operations Dock">
              <div className="earn-dock-bar">
                <SegmentedControl
                  variant="tabs"
                  size="sm"
                  ariaLabel="Safety vault dock tabs"
                  options={
                    effectiveXray
                      ? [
                          { value: "queue" as const, label: `Exit Queue (${activeTickets.length})` },
                          { value: "collateral" as const, label: "SPL Margin Collateral" },
                          { value: "defi" as const, label: "DeFi Simulator (X-Ray)" },
                        ]
                      : [
                          { value: "queue" as const, label: `Exit Queue (${activeTickets.length})` },
                          { value: "collateral" as const, label: "SPL Margin Collateral" },
                        ]
                  }
                  value={safetyDockTab}
                  onChange={setSafetyDockTab}
                />
              </div>

              <div className="earn-dock-panel">

            {/* Inline 0x4B CollateralExt Pledge Health Strip */}
            {(safetyDockTab === "collateral" || effectiveXray) && (
            <section className="collateral-ext-strip" aria-label="SPL Receipt Collateral Health">
              <div className="space-section-head">
                <div className="space-section-head-copy">
                  <h3 className="space-section-title">
                    SPL Receipt Collateral Health{effectiveXray ? " (0x4B CollateralExt)" : ""}
                  </h3>
                </div>
                <button
                  type="button"
                  className="btn btn-tonal"
                  onClick={() => {
                    setExtSheetMessage(null);
                    setCollateralSheetOpen(true);
                  }}
                >
                  Manage Pledge{effectiveXray ? " (0x4B)" : ""}
                </button>
              </div>

              <div className="table-scroll-x">
                <table className="space-table">
                  <thead>
                    <tr>
                      <th>Receipt Asset</th>
                      <th className="col-r">Pledged</th>
                      <th className="col-r">NavOracle LTV</th>
                      <th className="col-r">Margin Credit</th>
                      <th className="col-r">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {unifiedCollateralPledges.map((pledge) => (
                      <tr key={pledge.receiptToken}>
                        <td className="space-table-market-title">{pledge.receiptToken}</td>
                        <td className="col-r">
                          <Num value={formatUsd(parseBigIntSafe(pledge.depositedMicro))} condensed />
                        </td>
                        <td className="col-r">
                          <Num value={`${(pledge.ltvBps / 100).toFixed(0)}% LTV`} condensed />
                        </td>
                        <td className="col-r">
                          <Num
                            value={formatUsd(parseBigIntSafe(pledge.collateralCreditMicro))}
                            tone="up"
                            condensed
                          />
                        </td>
                        <td className="col-r space-meta">{pledge.healthNote}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
            )}

            {/* Interactive DeFi Composability Simulator (X-Ray Only — off-chain adapter math) */}
            {effectiveXray && (
            <section className="defi-sim-shell" aria-label="DeFi Composability Simulator">
              <div className="space-section-head">
                <div className="space-section-head-copy">
                  <h3 className="space-section-title">
                    {effectiveXray
                      ? "DeFi Composability Simulator"
                      : "Borrow & Route with Vault Receipts"}
                  </h3>
                  <p className="space-meta">
                    {effectiveXray
                      ? "Kamino / Marginfi Borrow LTV: mUSD-Senior 85% · mBASIS-SOL 80% · mLP 60% · Jupiter 4-Surface Router"
                      : "Preview borrowing USDC against your vaulted SPL receipts on Kamino/Marginfi or pledge them directly as MERIDIAN margin."}
                  </p>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ink"
                  onClick={() => {
                    setExtSheetMessage(null);
                    setCollateralSheetOpen(true);
                  }}
                >
                  <span>Manage SPL Margin{effectiveXray ? " (0x4B)" : ""}</span>
                  <ArrowRight size={14} aria-hidden="true" />
                </button>
              </div>

              <div className="defi-sim-grid">
                {/* Jupiter 4-Surface Router */}
                <div className="defi-sim-col">
                  <div className="kv-row">
                    <span className="pane-heading">Jupiter 4-Surface Router</span>
                    <span className="space-meta num">Slippage 0.50%</span>
                  </div>

                  <div className="collateral-field">
                    <label className="space-meta" htmlFor="jup-surface-select">
                      Liquidity Surface
                    </label>
                    <div className="input-box">
                      <select
                        id="jup-surface-select"
                        value={jupSurface}
                        onChange={(e) => setJupSurface(e.target.value as JupiterSurfaceId)}
                      >
                        {JUPITER_SURFACE_OPTIONS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {effectiveXray ? opt.xrayLabel : opt.label}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <div className="collateral-field">
                    <label className="space-meta" htmlFor="jup-amount-input">
                      Route Size (USDC)
                    </label>
                    <div className="input-box">
                      <input
                        id="jup-amount-input"
                        type="text"
                        inputMode="decimal"
                        value={jupAmountStr}
                        onChange={(e) => setJupAmountStr(e.target.value)}
                      />
                      <span className="input-suffix">USDC</span>
                    </div>
                  </div>

                  <div className="defi-sim-metrics">
                    <div>
                      <div className="space-meta">Price Impact</div>
                      <Num
                        value={`${(jupPreview.priceImpactBps / 100).toFixed(2)}%`}
                        tone={jupPreview.priceImpactBps > 100 ? "down" : "up"}
                      />
                    </div>
                    <div>
                      <div className="space-meta">Net Output</div>
                      <Num value={`${(Number(jupPreview.netOutMicro) / 1_000_000).toFixed(2)} shares`} />
                    </div>
                    <div>
                      <div className="space-meta">Routing Fee</div>
                      <Num value={formatUsd(jupPreview.feeMicro)} />
                    </div>
                    <div>
                      <div className="space-meta">Min Out (0.5% Slip)</div>
                      <Num value={`${(Number(jupPreview.minOutMicro) / 1_000_000).toFixed(2)} shares`} />
                    </div>
                  </div>
                </div>

                {/* Kamino / Marginfi Borrow Headroom */}
                <div className="defi-sim-col">
                  <div className="kv-row">
                    <span className="pane-heading">Kamino / Marginfi Borrow Headroom</span>
                    <div className="space-seg-group" role="tablist" aria-label="Money market">
                      {(["Kamino", "Marginfi"] as const).map((proto) => (
                        <button
                          key={proto}
                          type="button"
                          role="tab"
                          aria-selected={borrowProtocol === proto}
                          className={`space-seg-btn ${borrowProtocol === proto ? "is-active" : ""}`}
                          onClick={() => setBorrowProtocol(proto)}
                        >
                          {proto}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="space-grid-2">
                    <div className="collateral-field">
                      <label className="space-meta" htmlFor="borrow-asset-select">
                        Receipt Collateral
                      </label>
                      <div className="input-box">
                        <select
                          id="borrow-asset-select"
                          value={borrowAssetKind}
                          onChange={(e) => setBorrowAssetKind(e.target.value as BrowserDefiAssetKind)}
                        >
                          <option value="mUSD-Senior">mUSD-Senior (85% LTV)</option>
                          <option value="mBASIS-SOL">mBASIS-SOL (80% LTV)</option>
                          <option value="mLP">mLP (60% LTV)</option>
                          <option value="ETN">ETN (55% LTV)</option>
                        </select>
                      </div>
                    </div>

                    <div className="collateral-field">
                      <label className="space-meta" htmlFor="borrow-shares-input">
                        Collateral Shares
                      </label>
                      <div className="input-box">
                        <input
                          id="borrow-shares-input"
                          type="text"
                          inputMode="decimal"
                          value={borrowSharesStr}
                          onChange={(e) => setBorrowSharesStr(e.target.value)}
                        />
                        <span className="input-suffix">SPL</span>
                      </div>
                    </div>
                  </div>

                  <div className="space-grid-2">
                    <div className="collateral-field">
                      <label className="space-meta" htmlFor="existing-debt-input">
                        Existing Debt
                      </label>
                      <div className="input-box">
                        <input
                          id="existing-debt-input"
                          type="text"
                          inputMode="decimal"
                          value={existingDebtStr}
                          onChange={(e) => setExistingDebtStr(e.target.value)}
                        />
                        <span className="input-suffix">USDC</span>
                      </div>
                    </div>

                    <div className="collateral-field">
                      <label className="space-meta" htmlFor="proposed-borrow-input">
                        New Borrow
                      </label>
                      <div className="input-box">
                        <input
                          id="proposed-borrow-input"
                          type="text"
                          inputMode="decimal"
                          value={proposedBorrowStr}
                          onChange={(e) => setProposedBorrowStr(e.target.value)}
                        />
                        <span className="input-suffix">USDC</span>
                      </div>
                    </div>
                  </div>

                  <label className="safety-consent-row">
                    <input
                      type="checkbox"
                      checked={simStressMode}
                      onChange={(e) => setSimStressMode(e.target.checked)}
                    />
                    <span>Simulate -5% Stress Haircut Tightening (inStressMode)</span>
                  </label>

                  <div className="defi-sim-metrics">
                    <div>
                      <div className="space-meta">Max Borrow Capacity</div>
                      <Num value={formatUsd(borrowPreview.maxBorrowCapacityMicro)} />
                    </div>
                    <div>
                      <div className="space-meta">Remaining Headroom</div>
                      <Num
                        value={formatUsd(borrowPreview.remainingBorrowHeadroomMicro)}
                        tone={borrowPreview.isBorrowAllowed ? "up" : "down"}
                      />
                    </div>
                    <div>
                      <div className="space-meta">Projected LTV</div>
                      <Num value={`${(borrowPreview.projectedLtvBps / 100).toFixed(1)}%`} />
                    </div>
                    <div>
                      <div className="space-meta">Health Factor</div>
                      <Num
                        value={
                          borrowPreview.healthFactorBps >= 999_000
                            ? ">99x"
                            : `${(borrowPreview.healthFactorBps / 10_000).toFixed(2)}x`
                        }
                        tone={borrowPreview.isBorrowAllowed ? "up" : "down"}
                      />
                    </div>
                  </div>
                  <div className="space-meta num">
                    NavOracle Conservative NAV {formatUsd(navOraclePreview.conservativePriceMicro)} ·{" "}
                    {effectiveXray ? "0x4B Internal Margin Credit" : "Internal Margin Credit"}{" "}
                    {formatUsd(navOraclePreview.maxInternalMarginCreditMicro)} (
                    {(navOraclePreview.collateralExtLtvBps / 100).toFixed(0)}% LTV)
                  </div>
                </div>
              </div>
            </section>
            )}

            {/* Exit Notice Queue & mBASIS-SOL 8h Breaker (Flat Hairline Split — Zero Box-in-Box) */}
            {(safetyDockTab === "queue" || effectiveXray) && (
            <div className="earn-dock-split">
              <section className="earn-dock-col" aria-label="Withdraw Notice Queue">
                <div className="earn-dock-col-head">
                  <div>
                    <h3 className="earn-dock-col-title">Withdraw Notice Queue</h3>
                    <p className="space-meta">
                      Mature tickets claim at 0% haircut{effectiveXray ? " via 0x35:2" : ""}.
                    </p>
                  </div>
                  <span className="chip num">{activeTickets.length} tickets</span>
                </div>

                <div className="earn-ticket-queue-list">
                  {activeTickets.map((ticket) => {
                    const nowS = Math.floor(Date.now() / 1000);
                    const remS = Math.max(0, ticket.earliestSettleTsS - nowS);
                    const remHrs = Math.floor(remS / 3_600);
                    const remMins = Math.floor((remS % 3_600) / 60);
                    const isPending = ticket.status === 0;
                    const ready = isPending && remS === 0;
                    return (
                      <div key={ticket.ticketId} className="earn-queue-row">
                        <div className="earn-queue-copy">
                          <div className="earn-queue-title num">
                            #{ticket.ticketId} {"\u00B7"} {ticket.trancheName} {"\u00B7"}{" "}
                            {formatUsd(parseBigIntSafe(ticket.estUsdcMicro))}
                          </div>
                          <div className="space-meta num">
                            <Clock size={12} strokeWidth={1.75} aria-hidden="true" />{" "}
                            {ticket.status === 2
                              ? "Swept Dust / Stale"
                              : ticket.status === 1
                                ? "Settled — Claimed"
                                : ready
                                  ? "Matured — Ready to Claim (0% haircut)"
                                  : `Settles in ${remHrs}h ${remMins}m · 10% every 12h`}
                          </div>
                        </div>

                        <div className="earn-queue-actions">
                          <button
                            type="button"
                            className={`btn btn-sm vault-row-cta ${isPending ? "btn-ink" : "btn-tonal"}`}
                            disabled={submitting || !isPending}
                            onClick={() => void handleExecuteOrSweepTicket(ticket, 2)}
                          >
                            {effectiveXray ? "Claim Settled USDC (0x35)" : "Claim Settled USDC"}
                          </button>
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost vault-row-exit"
                            disabled={submitting || !isPending}
                            onClick={() => void handleExecuteOrSweepTicket(ticket, 3)}
                          >
                            Sweep Dust
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              <section className="earn-dock-col earn-dock-col-ruled" aria-label="mBASIS-SOL Funding Circuit Breaker">
                <div className="earn-dock-col-head">
                  <div>
                    <h3 className="earn-dock-col-title">8h Streak &amp; 16h Circuit Breaker</h3>
                    <p className="space-meta">
                      Auto-protects mBASIS-SOL if perpetual funding turns negative.
                    </p>
                  </div>
                  <span
                    className={`earn-breaker-status num ${
                      activeBasisBreaker.circuitBreakerTripped ? "is-tripped" : "is-ok"
                    }`}
                  >
                    <span className="earn-status-dot" aria-hidden="true" />
                    <span>
                      {activeBasisBreaker.circuitBreakerTripped
                        ? "16h Breaker Tripped"
                        : "Funding Positive"}
                    </span>
                  </span>
                </div>

                <div className="earn-breaker-well kv-list">
                  <div className="kv-row">
                    <span className="kv-k">Current 8h Funding APR</span>
                    <span className="num earn-breaker-val tone-zenith">
                      {formatBpsPct(activeBasisBreaker.fundingAprBps, true, 2)}
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-k">Negative Funding Streak (8h)</span>
                    <span className="num earn-breaker-val">
                      {activeBasisBreaker.negFundingStreak8h} / 2 intervals (16h unwind trigger)
                    </span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-k">SITG Basis Reserve Coverage</span>
                    <span className="num earn-breaker-val">
                      {formatUsd(parseBigIntSafe(activeBasisBreaker.sitgBasisReserveMicro), false, 0)}
                    </span>
                  </div>
                </div>

                {showDesk && (
                  <button type="button" className="btn btn-sm btn-tonal earn-breaker-btn" onClick={handleObserveBasisBreaker}>
                    <Activity size={14} strokeWidth={1.75} aria-hidden="true" />
                    <span>Observe 8h Funding Interval{effectiveXray ? " (0x83)" : ""}</span>
                  </button>
                )}
              </section>
            </div>
            )}
              </div>
            </div>

            {effectiveXray && (
              <div className="space-grid-2" aria-label="Safety Vault X-Ray Risk Telemetry">
                <div className="xray-block">
                  <div>
                    <strong>MarketRiskLedger (0x0C / 0x25)</strong>
                  </div>
                  {activeRiskLedgers.map((l) => (
                    <div key={l.marketId}>
                      mkt={l.symbol} (id={l.marketId}) · tier={l.marketTier} · d_eff=
                      {formatCompactUsd(parseBigIntSafe(l.dEffMicro), "$0")} · sitg24h=
                      {formatUsd(parseBigIntSafe(l.sitgLoss24hMicro), false, 0)} · mtail24h=
                      {formatUsd(parseBigIntSafe(l.mTailLoss24hMicro), false, 0)} · adl=
                      {formatUsd(parseBigIntSafe(l.adlExtinguishedTotalMicro), false, 0)}
                    </div>
                  ))}
                </div>

                <div className="xray-block">
                  <div>
                    <strong>CorrelationClusterState (0x0C / 0x25)</strong>
                  </div>
                  {activeClusters.map((c) => (
                    <div key={c.clusterId}>
                      cluster=#{c.clusterId} ({c.label}) · oi=
                      {formatCompactUsd(parseBigIntSafe(c.clusterOiNotionalMicro), "$0")}/
                      {formatCompactUsd(parseBigIntSafe(c.maxClusterOiMicro), "$0")} · iv=
                      {(c.endogenousGroupIvBps / 100).toFixed(1)}% · mkts={c.activeMarketCount} ·
                      flags={c.flags}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        )}

        {/* TAB 1: Prediction LP Pools (0x31 ProvidePmAmmLiquidity) */}
        {activeTab === "pools" && (
          <section aria-label="Prediction LP Pools" className="kv-list">
            <div className="space-section-head">
              <div className="space-section-head-copy">
                <h2 className="space-section-title">Prediction LP Pools</h2>
                <p className="space-meta">
                  Deposit into event pools to earn trading fees. Pools auto-adjust with live prices
                  to protect LPs.
                </p>
              </div>
              <SegmentedControl
                options={POOL_SCOPE_OPTIONS}
                value={poolScope}
                onChange={setPoolScope}
                ariaLabel="Filter prediction LP pools"
                variant="pills"
                size="sm"
              />
            </div>

            {binaryMarkets.length === 0 ? (
              <div className="space-cell space-meta">
                No active binary prediction pools available yet.
              </div>
            ) : (
              <div className="earn-lp-grid">
                {binaryMarkets.map((m) => {
                  const lp = lpByMarket.get(m.marketId);
                  const ownShares = lp ? parseBigIntSafe(lp.ammShares, 0n) : 0n;
                  const pendingFeesMicro = lp ? parseBigIntSafe(lp.pendingUsdcMicro, 0n) : 0n;
                  const markQ64 = parseBigIntSafe(m.markPriceQ64, 0n);
                  const isProbWarming =
                    markQ64 <= 0n && m.marketStatus !== MARKET_STATUS_RESOLVED;
                  const prob = isProbWarming ? Number.NaN : q64ToDisplayNumber(markQ64, 10_000n);
                  const probPct = Number.isFinite(prob) ? prob * 100 : null;
                  const lEffPct = computeLEffRatioPct(m);
                  const shareStr = shareInputs[m.marketId] ?? "250";
                  const lpState = resolveLpWithdrawShares(shareStr, ownShares);
                  const parsedShares = lpState.parsed ?? 0n;
                  const hasObservedApy =
                    m.lpFeeApyBps !== null &&
                    m.lpFeeApyBps !== undefined &&
                    Number.isFinite(m.lpFeeApyBps);
                  const isCommunity = isCommunityPool(m);
                  const isResolved = m.marketStatus === MARKET_STATUS_RESOLVED;
                  const isVoided = Boolean(m.microSlab?.emergencyVoided || m.microSlab?.windDown);
                  const isAwaitingOracleSync =
                    isCommunity &&
                    m.resolutionKind === 1 &&
                    parseBigIntSafe(m.lastLazerTsUs, 0n) === 0n;
                  const depositBlockedReason = isVoided
                    ? "Pool Voided"
                    : isResolved
                      ? "Market Resolved"
                      : isAwaitingOracleSync
                        ? "Syncing Oracle…"
                        : null;
                  const isDrawerOpen = Boolean(openPoolIds[m.marketId]);
                  const gaugeFillW = Math.max(2, Math.round((lEffPct / 100) * 240));

                  return (
                    <article key={m.marketId} className="lp-card earn-l9-card">
                      <div className="lp-card-head">
                        <div className="lp-card-identity">
                          <EventEmblem market={m} size={40} />
                          <div>
                            <div className="earn-card-badge-row">
                              <span
                                className={`earn-class-badge ${isCommunity ? "is-community" : "is-core"}`}
                                title={
                                  isCommunity
                                    ? "Isolated permissionless pool: cash-only USDC, 80% swap fees to LPs, zero exposure to protocol insurance vaults."
                                    : "Verified Core prediction pool backed by Meridian continuous pm-AMM."
                                }
                              >
                                <span className="earn-class-dot" aria-hidden="true" />
                                <span>{isCommunity ? "Community · USDC-only" : "Core Verified"}</span>
                              </span>
                              <div className="earn-pool-meta-right">
                                <span className="label-meta num">{formatTimeRemaining(m.expiryTsS)}</span>
                                <button
                                  type="button"
                                  className="earn-pool-jump-btn"
                                  onClick={() => handleJumpToMarket(m)}
                                >
                                  <span>Market</span>
                                  <ArrowUpRight size={12} aria-hidden="true" />
                                </button>
                              </div>
                            </div>
                            <h3 className="earn-l9-card-title">{m.title || m.symbol}</h3>
                            <div className="lp-card-odds num">
                              <LuneGlyph p={prob} size={28} />
                              <span>
                                {probPct !== null
                                  ? `${probPct.toFixed(1)}% Yes`
                                  : "Probability warming"}{" "}
                                · {m.symbol} · Fee {formatBpsPct(m.ammDynamicFeeBps, false, 2)}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>

                      <div className="space-well-grid-3">
                        <div>
                          <div className="space-meta">Pool liquidity</div>
                          <Num value={formatUsd(parseBigIntSafe(m.dEffMicroUsdc), false, 0)} />
                        </div>
                        <div>
                          <div className="space-meta">Fee APY</div>
                          {hasObservedApy ? (
                            <div className="space-row-group">
                              <Num value={`${(m.lpFeeApyBps! / 100).toFixed(2)}%`} />
                              <span className="label-meta">APY</span>
                            </div>
                          ) : (
                            <span className="space-meta">Tracking fees…</span>
                          )}
                        </div>
                        <div>
                          <div className="space-meta">Your earned fees</div>
                          <Num
                            value={formatUsd(pendingFeesMicro)}
                            tone={pendingFeesMicro > 0n ? "up" : "secondary"}
                          />
                        </div>
                      </div>

                      <div className="earn-leff-wrap">
                        <div className="kv-row space-meta num">
                          <span>{effectiveXray ? "L_eff(t) LP Risk Reduction" : "LP Risk Reduction"}</span>
                          <span>{lEffPct.toFixed(0)}% active</span>
                        </div>
                        <svg
                          className="earn-leff-svg"
                          viewBox="0 0 240 12"
                          preserveAspectRatio="none"
                          role="img"
                          aria-label={`LP risk reduction ${lEffPct.toFixed(0)} percent active`}
                        >
                          <rect x="0" y="3" width="240" height="6" rx="3" fill="var(--surface-3)" />
                          <rect x="0" y="3" width={gaugeFillW} height="6" rx="3" fill="var(--fg-1)" />
                          {LEFF_GAUGE_TICKS.map((tx) => (
                            <line
                              key={tx}
                              x1={tx}
                              y1="1"
                              x2={tx}
                              y2="11"
                              stroke="var(--surface-2)"
                              strokeWidth="1"
                            />
                          ))}
                        </svg>
                      </div>

                      {ownShares > 0n && lp && (
                        <div className="kv-row">
                          <span className="space-meta">Your LP position</span>
                          <span className="num space-meta">
                            {formatLots(ownShares)} shares ({(lp.shareOfPoolBps / 100).toFixed(2)}%
                            of pool)
                          </span>
                        </div>
                      )}

                      <div className="lp-card-controls">
                        <button
                          type="button"
                          className={`btn earn-drawer-trigger ${isDrawerOpen ? "btn-tonal" : "btn-ink"}`}
                          aria-expanded={isDrawerOpen}
                          onClick={() =>
                            setOpenPoolIds((prev) => ({
                              ...prev,
                              [m.marketId]: !prev[m.marketId],
                            }))
                          }
                        >
                          <span>{isDrawerOpen ? "Close Liquidity Drawer" : "Manage Liquidity"}</span>
                          {isDrawerOpen ? (
                            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                          )}
                        </button>

                        <div className="v7-collapse" data-open={isDrawerOpen ? "true" : "false"}>
                          <div>
                            <div className="earn-drawer-inner">
                              <div className="input-box">
                                <input
                                  type="text"
                                  inputMode="numeric"
                                  aria-label={`LP shares for ${m.symbol}`}
                                  value={shareStr}
                                  onChange={(e) =>
                                    setShareInputs((prev) => ({
                                      ...prev,
                                      [m.marketId]: e.target.value,
                                    }))
                                  }
                                />
                                {ownShares > 0n && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-ghost num"
                                    onClick={() =>
                                      setShareInputs((prev) => ({
                                        ...prev,
                                        [m.marketId]: ownShares.toString(),
                                      }))
                                    }
                                  >
                                    Max
                                  </button>
                                )}
                                <span className="input-suffix">SHARES</span>
                              </div>

                              {lpState.isInvalidInput && (
                                <div className="space-alert" role="alert">
                                  <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                                  <span>Enter a whole non-negative number of shares.</span>
                                </div>
                              )}

                              {lpState.exceedsOwn && (
                                <div className="space-meta num">
                                  Enter up to {formatLots(ownShares)} shares (or click Max) to
                                  withdraw.
                                </div>
                              )}

                              <div className="lp-preset-row">
                                {(["100", "250", "1000"] as const).map((preset) => (
                                  <button
                                    key={preset}
                                    type="button"
                                    className={`lp-preset-chip num ${
                                      shareStr.trim() === preset ? "is-active" : ""
                                    }`}
                                    onClick={() =>
                                      setShareInputs((prev) => ({
                                        ...prev,
                                        [m.marketId]: preset,
                                      }))
                                    }
                                  >
                                    {preset} shares
                                  </button>
                                ))}
                              </div>

                              <div
                                className={`lp-action-row ${ownShares > 0n ? "has-withdraw" : ""}`}
                              >
                                <button
                                  type="button"
                                  className="btn btn-ink"
                                  disabled={
                                    submitting ||
                                    parsedShares <= 0n ||
                                    depositBlockedReason !== null
                                  }
                                  title={depositBlockedReason ?? undefined}
                                  onClick={() => void onProvidePmAmmLp(m.marketId, true, parsedShares)}
                                >
                                  {depositBlockedReason
                                    ? depositBlockedReason
                                    : effectiveXray
                                      ? "Add Liquidity (0x31)"
                                      : "Add Liquidity"}
                                </button>
                                {ownShares > 0n && (
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={submitting || !lpState.canWithdraw}
                                    onClick={() =>
                                      lpState.canWithdraw &&
                                      void onProvidePmAmmLp(
                                        m.marketId,
                                        false,
                                        lpState.withdrawAmount
                                      )
                                    }
                                  >
                                    {effectiveXray ? "Withdraw LP (0x31)" : "Withdraw Liquidity"}
                                  </button>
                                )}
                              </div>

                              {effectiveXray && (
                                <div className="xray-block">
                                  op=0x31 · mkt={m.marketId} · totalLpShares=
                                  {m.ammTotalLpShares ?? "0"} · lEffRatio={lEffPct.toFixed(1)}%
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            {/* Multi-Outcome Hyper-Simplex Prediction LP Pools (2–64 Outcomes · 0x5A) */}
            {activeHyperPools.length > 0 && (
              <div className="earn-hyper-pools-block">
                <div className="space-section-head">
                  <div className="space-section-head-copy">
                    <h3 className="pane-heading">Multi-Outcome Prediction Pools (Hyper-Simplex)</h3>
                    <p className="space-meta">
                      Provide single-deposit USDC liquidity across 2–64 outcome categorical prediction markets.
                    </p>
                  </div>
                  <span className="label-meta num">{activeHyperPools.length} multi-outcome pools</span>
                </div>

                <div className="earn-lp-grid">
                  {activeHyperPools.map((h) => {
                    const isOpen = Boolean(openHyperIds[h.eventId]);
                    const shareInput = hyperShareInputs[h.eventId] ?? "250";
                    const parsedShares = parseDecimalToBigInt(shareInput, 0) ?? 0n;
                    const volMicro = parseBigIntSafe(h.totalVolumeMicroUsdc);
                    const totalLp = parseBigIntSafe(h.totalLpShares);
                    const title =
                      (h as unknown as { title?: string }).title ||
                      `Multi-Outcome Event #${h.eventId}`;
                    const slug =
                      (h as unknown as { slug?: string }).slug || `hyper-${h.eventId}`;
                    const lpSharePct = ((h.lpFeeShareBps || 8_000) / 100).toFixed(0);
                    return (
                      <article key={`hyper-lp-${h.eventId}`} className="lp-card earn-l9-card">
                        <div className="lp-card-head">
                          <div className="lp-card-identity">
                            <MeridianProductMark variant="predict" size={40} />
                            <div>
                              <div className="earn-card-badge-row">
                                <span className="earn-class-badge is-protocol">
                                  <span className="earn-class-dot" aria-hidden="true" />
                                  <span>{h.nOutcomes} Outcomes · LMSR</span>
                                </span>
                                <div className="earn-pool-meta-right">
                                  <span className="label-meta num">
                                    {formatTimeRemaining(h.expiryTsS)}
                                  </span>
                                  <Link
                                    href={`/predict/${encodeURIComponent(slug)}`}
                                    className="earn-pool-jump-btn"
                                  >
                                    <span>Event</span>
                                    <ArrowUpRight size={12} aria-hidden="true" />
                                  </Link>
                                </div>
                              </div>
                              <h3 className="earn-l9-card-title">{title}</h3>
                              <div className="lp-card-odds num">
                                <span>
                                  Taker Fee {formatBpsPct(h.takerFeeBps, false, 2)} · {lpSharePct}% to LPs
                                </span>
                              </div>
                            </div>
                          </div>
                        </div>

                        <div className="space-well-grid-3">
                          <div>
                            <div className="space-meta">Volume</div>
                            <Num value={formatUsd(volMicro, false, 0)} />
                          </div>
                          <div>
                            <div className="space-meta">Total LP Shares</div>
                            <Num
                              value={formatLots(
                                totalLp >= 1_000_000n ? totalLp / 1_000_000n : totalLp
                              )}
                            />
                          </div>
                          <div>
                            <div className="space-meta">LP Fee Split</div>
                            <Num value={`${lpSharePct}%`} tone="up" />
                          </div>
                        </div>

                        <div className="lp-card-controls">
                          <button
                            type="button"
                            className={`btn earn-drawer-trigger ${isOpen ? "btn-tonal" : "btn-ink"}`}
                            aria-expanded={isOpen}
                            onClick={() =>
                              setOpenHyperIds((prev) => ({
                                ...prev,
                                [h.eventId]: !prev[h.eventId],
                              }))
                            }
                          >
                            <span>{isOpen ? "Close Liquidity Drawer" : "Manage Liquidity"}</span>
                            {isOpen ? (
                              <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                            ) : (
                              <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                            )}
                          </button>

                          <div className="v7-collapse" data-open={isOpen ? "true" : "false"}>
                            <div>
                              <div className="earn-drawer-inner">
                                <div className="input-box">
                                  <input
                                    type="text"
                                    inputMode="numeric"
                                    aria-label={`Hyper-Simplex LP shares for ${title}`}
                                    value={shareInput}
                                    onChange={(e) =>
                                      setHyperShareInputs((prev) => ({
                                        ...prev,
                                        [h.eventId]: e.target.value,
                                      }))
                                    }
                                  />
                                  <span className="input-suffix">SHARES</span>
                                </div>
                                <div className="lp-action-row has-withdraw">
                                  <button
                                    type="button"
                                    className="btn btn-ink"
                                    disabled={submitting || parsedShares <= 0n || !onManageHyperSimplexLp}
                                    onClick={() =>
                                      onManageHyperSimplexLp &&
                                      void onManageHyperSimplexLp({
                                        eventId: h.eventId,
                                        isDeposit: true,
                                        shareAmount: parsedShares,
                                      })
                                    }
                                  >
                                    {effectiveXray ? "Add LP (0x5A)" : "Add Liquidity"}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn"
                                    disabled={submitting || parsedShares <= 0n || !onManageHyperSimplexLp}
                                    onClick={() =>
                                      onManageHyperSimplexLp &&
                                      void onManageHyperSimplexLp({
                                        eventId: h.eventId,
                                        isDeposit: false,
                                        shareAmount: parsedShares,
                                      })
                                    }
                                  >
                                    {effectiveXray ? "Withdraw (0x5A)" : "Withdraw LP"}
                                  </button>
                                </div>
                              </div>
                            </div>
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </div>
            )}
          </section>
        )}

        {/* TAB 2: Retail Cashback (RPI) */}
        {activeTab === "cashback" && (
          <section className="space-section earn-cashback-stage" aria-label="Retail fee cashback">
            <div className="space-section-head">
              <div className="space-section-head-copy">
                <div className="earn-card-badge-row">
                  <span className="earn-class-badge is-core">
                    <span className="earn-class-dot" aria-hidden="true" />
                    <span>RPI Protected Flow</span>
                  </span>
                </div>
                <h2 className="space-section-title">Retail Fee Cashback</h2>
                <p className="space-meta">
                  Retail limit orders are protected from sniping bots and earn automatic trading
                  fee cashback.
                </p>
              </div>

              <button
                type="button"
                className="btn btn-zenith earn-cashback-cta"
                aria-label="Open Perps to trade protected limit orders"
                disabled={!primaryRetailMarket}
                onClick={() => handleJumpToPerpsRpi(primaryRetailMarket)}
              >
                <span>Trade Protected Limits</span>
                <ArrowRight size={15} strokeWidth={1.75} aria-hidden="true" />
              </button>
            </div>

            <div className="space-grid-3">
              <div className="space-well">
                <div className="space-meta">Cashback Pool</div>
                <div className="kpi-num-sm tone-zenith">{formatUsd(totalCashbackPoolMicro)}</div>
              </div>
              <div className="space-well">
                <div className="space-meta">Protected Retail Orders</div>
                <div className="kpi-num-sm">{totalRpiQuotes}</div>
              </div>
              <div className="space-well">
                <div className="space-meta">Active Markets</div>
                <div className="kpi-num-sm">{markets.length}</div>
              </div>
            </div>

            <div className="table-scroll-x">
              <table className="space-table">
                <thead>
                  <tr>
                    <th>Market</th>
                    <th className="col-r">Cashback Pool</th>
                    <th className="col-r">Protected Quotes</th>
                    <th className="col-r">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleCashbackMarkets.map((m) => {
                    const cbMicro = parseBigIntSafe(m.cashbackPoolMicroUsdc, 0n);
                    const rpiCount = rpiOrderCountByMarket[m.marketId] ?? 0;
                    return (
                      <tr
                        key={`rpi-${m.marketId}`}
                        className="space-table-row-clickable"
                        onClick={() => handleJumpToMarket(m)}
                      >
                        <td>
                          <span className="space-table-market-cell">
                            <EventEmblem market={m} size={28} />
                            <span className="space-table-market-text">
                              <span className="space-table-market-title">{m.symbol}</span>
                              <span className="space-meta">{m.title}</span>
                            </span>
                          </span>
                        </td>
                        <td className="col-r">
                          <Num
                            value={formatUsd(cbMicro)}
                            tone={cbMicro > 0n ? "up" : "secondary"}
                            condensed
                          />
                        </td>
                        <td className="col-r">
                          <Num
                            value={rpiCount > 0 ? `${rpiCount} resting` : "Standby"}
                            tone={rpiCount > 0 ? "up" : "muted"}
                            condensed
                          />
                        </td>
                        <td className="col-r">
                          <button
                            type="button"
                            className="btn btn-sm btn-ghost"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleJumpToMarket(m);
                            }}
                          >
                            <span>Trade</span>
                            <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {(hiddenCashbackCount > 0 || showAllCashback) && (
              <div className="space-row-group">
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setShowAllCashback((v) => !v)}
                >
                  {showAllCashback
                    ? "Show active markets only"
                    : `Show all markets (+${hiddenCashbackCount} standby)`}
                </button>
              </div>
            )}
          </section>
        )}

        {/* TAB 3: Protocol Backstop (0x05 — Protocol-Owned, Non-Withdrawable) */}
        {activeTab === "backstop" && (
          <section aria-label="Protocol insurance vaults" className="kv-list earn-backstop-stage">
            <div className="earn-backstop-head">
              <div className="earn-backstop-meta">
                <h2 className="space-section-title">Protocol Insurance Vaults</h2>
                <span className="earn-class-badge is-protocol">
                  <span className="earn-class-dot" aria-hidden="true" />
                  <span>Protocol-Owned · Non-Withdrawable · 0% APY</span>
                </span>
              </div>
              <p className="space-meta">
                Protocol-owned insurance pools that cover bad debt and boosted price floors.
                Verified Core markets only — never exposed to isolated Community markets.
              </p>
            </div>

            {vaults.length === 0 ? (
              <div className="space-cell space-meta">Protocol insurance vaults syncing.</div>
            ) : (
              <div className="space-grid-2">
                {vaults.map((v, vIdx) => {
                  const eq = parseBigIntSafe(v.totalEquityMicroUsdc);
                  const locked = parseBigIntSafe(v.lockedExposureMicroUsdc);
                  const utilPct = eq > 0n ? Number((locked * 10_000n) / eq) / 100 : 0;
                  const maxUtilPct = v.maxUtilizationBps / 100;
                  const utilRatio = maxUtilPct > 0 ? Math.min(100, (utilPct / maxUtilPct) * 100) : 0;
                  const utilTone: "nadir" | "warn" | "ink" =
                    utilRatio >= 80 ? "nadir" : utilRatio >= 50 ? "warn" : "ink";

                  const amtStr = vaultInputs[v.pubkey] ?? "1000";
                  const parsedAmt = parseDecimalToBigInt(amtStr, 6);
                  const isContributeOpen = Boolean(openVaultIds[v.pubkey]);

                  const activeExposures = v.marketExposureMicroUsdc
                    .map((raw, idx) => ({
                      idx,
                      label: resolveVaultExposureMarketLabel(idx, markets),
                      micro: parseBigIntSafe(raw, 0n),
                    }))
                    .filter((e) => e.micro > 0n);

                  return (
                    <article key={v.pubkey} className="vault-card earn-l9-card">
                      <div className="lp-card-head">
                        <div className="lp-card-identity">
                          {(() => {
                            const vaultPairs: readonly [KnownTokenSlug, KnownTokenSlug][] = [
                              ["usdc", "sol"],
                              ["sol", "btc"],
                              ["usdc", "jitosol"],
                              ["usdc", "eth"],
                            ];
                            const [p, s] = vaultPairs[vIdx % vaultPairs.length]!;
                            return <AssetPairBadge primary={p} secondary={s} size={48} />;
                          })()}
                          <div>
                            <div className="earn-card-badge-row">
                              <span className="earn-class-badge is-protocol">
                                <span className="earn-class-dot" aria-hidden="true" />
                                <span>Core Markets Only · 0% APY</span>
                              </span>
                            </div>
                            <h3 className="earn-l9-card-title">{v.name}</h3>
                          </div>
                        </div>
                      </div>

                      <div className="earn-vault-stat-tray num">
                        <div>
                          <div className="space-meta">Total Equity</div>
                          <div className="earn-vault-stat-val">{formatUsd(eq, false, 0)}</div>
                        </div>
                        <div>
                          <div className="space-meta">Locked Exposure</div>
                          <div className="earn-vault-stat-val">{formatUsd(locked, false, 0)}</div>
                        </div>
                      </div>

                      <div className="kv-list">
                        <div className="kv-row space-meta num">
                          <span>Vault Usage</span>
                          <span>
                            {utilPct.toFixed(1)}% / {maxUtilPct.toFixed(0)}% cap
                          </span>
                        </div>
                        <MeterSvg pct={utilPct} tone={utilTone} capPct={maxUtilPct} />
                        <div className="space-meta num">
                          Single-market cap {(v.maxSingleMarketCapBps / 100).toFixed(0)}% · Group
                          cap {(v.maxGroupCapBps / 100).toFixed(0)}%
                        </div>
                      </div>

                      <div className="space-well kv-list">
                        <div className="space-meta">Active Market Exposure</div>
                        {activeExposures.length === 0 ? (
                          <div className="space-meta num">
                            All tracked markets currently at $0 locked exposure.
                          </div>
                        ) : (
                          activeExposures.map((exp) => (
                            <div className="kv-row" key={exp.idx}>
                              <span>{exp.label}</span>
                              <Num value={formatUsd(exp.micro, false, 0)} />
                            </div>
                          ))
                        )}
                      </div>

                      <div className="lp-card-controls">
                        <button
                          type="button"
                          className="btn btn-tonal earn-drawer-trigger"
                          aria-expanded={isContributeOpen}
                          onClick={() =>
                            setOpenVaultIds((prev) => ({
                              ...prev,
                              [v.pubkey]: !prev[v.pubkey],
                            }))
                          }
                        >
                          <span>{isContributeOpen ? "Close Contribution" : "Contribute"}</span>
                          {isContributeOpen ? (
                            <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                          ) : (
                            <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                          )}
                        </button>

                        <div
                          className="v7-collapse"
                          data-open={isContributeOpen ? "true" : "false"}
                        >
                          <div>
                            <div className="earn-drawer-inner">
                              <div className="vault-fund-row">
                                <div className="input-box">
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    aria-label={`Fund ${v.name} amount in USDC`}
                                    value={amtStr}
                                    onChange={(e) =>
                                      setVaultInputs((prev) => ({
                                        ...prev,
                                        [v.pubkey]: e.target.value,
                                      }))
                                    }
                                  />
                                  <span className="input-suffix">USDC</span>
                                </div>
                                <button
                                  type="button"
                                  className="btn"
                                  disabled={submitting || !parsedAmt || parsedAmt <= 0n}
                                  onClick={() => parsedAmt && void onFundVault(v, parsedAmt)}
                                >
                                  {effectiveXray ? "Fund Vault (0x05)" : "Fund Vault"}
                                </button>
                              </div>
                              {amtStr.trim().length > 0 && parsedAmt === null && (
                                <div className="space-alert" role="alert">
                                  <AlertTriangle size={14} strokeWidth={1.75} aria-hidden="true" />
                                  <span>
                                    Enter a valid non-negative USDC amount (max 6 decimals).
                                  </span>
                                </div>
                              )}
                              {effectiveXray && (
                                <div className="xray-block">
                                  op=0x05 · kind={v.vaultKind} · cooldown={v.cooldownSeconds}s
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </section>
        )}
      </div>

      {/* Signal Emerald Execution Sheet for 0x35 Vault Deposit / Notice / Settle */}
      <ExecutionSheet
        open={sheetVault !== null}
        onClose={() => setActiveSheetTranche(null)}
        pillar="earn"
        badge={sheetVault?.estApyLabel}
        title={sheetVault ? `Manage ${sheetVault.name}` : "Safety Vault"}
        subtitle={
          sheetVault
            ? `${sheetVault.headline} · ${sheetVault.noticeLabel}. Deposit USDC or queue a zero-haircut maturity exit.`
            : undefined
        }
        footer={
          sheetVault ? (
            <>
              <button
                type="button"
                className="sheet-btn-secondary"
                onClick={() => setActiveSheetTranche(null)}
              >
                Cancel
              </button>
              {sheetVaultMode !== "settle" && (
                <button
                  type="button"
                  className="btn-sheet-primary"
                  disabled={
                    submitting ||
                    !sheetParsedAmount ||
                    sheetParsedAmount <= 0n ||
                    (sheetVaultMode === "deposit" &&
                      (!sheetVault.allowDeposit ||
                        Boolean(sheetVault.capInvalid) ||
                        (sheetVault.trancheKind === 1 && !mtailConsentChecked)))
                  }
                  onClick={() => {
                    if (sheetVaultMode === "deposit") {
                      void handleSheetDeposit(sheetVault);
                    } else {
                      void handleSheetNotice(sheetVault);
                    }
                  }}
                >
                  {submitting
                    ? "Submitting..."
                    : sheetVaultMode === "deposit"
                      ? `Deposit ${sheetAmountStr || "0"} USDC`
                      : `Request ${sheetVault.noticeLabel}`}
                </button>
              )}
            </>
          ) : undefined
        }
      >
        {sheetVault && (
          <div className="sheet-earn-form">
            <div className="sheet-earn-seg" role="tablist" aria-label="Vault operation">
              <button
                type="button"
                role="tab"
                aria-selected={sheetVaultMode === "deposit"}
                className={`sheet-earn-seg-btn ${sheetVaultMode === "deposit" ? "is-active" : ""}`}
                onClick={() => setSheetVaultMode("deposit")}
              >
                Deposit{effectiveXray ? " (0x35:0)" : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sheetVaultMode === "notice"}
                className={`sheet-earn-seg-btn ${sheetVaultMode === "notice" ? "is-active" : ""}`}
                onClick={() => setSheetVaultMode("notice")}
              >
                Exit Notice{effectiveXray ? " (0x35:1)" : ""}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={sheetVaultMode === "settle"}
                className={`sheet-earn-seg-btn ${sheetVaultMode === "settle" ? "is-active" : ""}`}
                onClick={() => setSheetVaultMode("settle")}
              >
                Settle ({sheetPendingTickets.length})
              </button>
            </div>

            {sheetVaultMode === "settle" ? (
              <div className="sheet-earn-well">
                {sheetPendingTickets.length === 0 ? (
                  <div>No pending WithdrawNoticeTickets for {sheetVault.name}.</div>
                ) : (
                  sheetPendingTickets.map((t) => (
                    <div key={t.ticketId} className="kv-row">
                      <span className="num">
                        Ticket #{t.ticketId} · {formatUsd(parseBigIntSafe(t.estUsdcMicro))}
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm btn-ink"
                        disabled={submitting}
                        onClick={() => void handleExecuteOrSweepTicket(t, 2)}
                      >
                        Settle Withdraw{effectiveXray ? " (0x35:2)" : ""}
                      </button>
                    </div>
                  ))
                )}
              </div>
            ) : (
              <>
                {sheetVaultMode === "deposit" &&
                  (sheetVault.capInvalid || !sheetVault.allowDeposit) && (
                    <div className="sheet-earn-notice" role="alert">
                      {sheetVault.capInvalid
                        ? `Deposits into ${sheetVault.name} are paused: progressive TVL cap or utilization validation tripped fail-closed guard.`
                        : `Deposits into ${sheetVault.name} are currently paused at the progressive TVL cap.`}
                    </div>
                  )}

                {sheetVaultMode === "deposit" && sheetVault.trancheKind === 1 && (
                  <label className="sheet-earn-consent">
                    <input
                      type="checkbox"
                      checked={mtailConsentChecked}
                      onChange={(e) => setMtailConsentChecked(e.target.checked)}
                    />
                    <span>
                      I acknowledge mTAIL is first-loss crash insurance and absorbs -10% to -21%
                      during severe market crashes ahead of mLP and mUSD-Senior.
                    </span>
                  </label>
                )}

                <div className="sheet-earn-input">
                  <input
                    type="text"
                    inputMode="decimal"
                    aria-label={`${sheetVaultMode === "deposit" ? "Deposit USDC" : "Withdraw shares"} for ${sheetVault.name}`}
                    value={sheetAmountStr}
                    onChange={(e) => setSheetAmountStr(e.target.value)}
                    placeholder="0.00"
                  />
                  <span className="num">
                    {sheetVaultMode === "deposit" ? "USDC" : "SHARES"}
                  </span>
                </div>

                <div className="sheet-earn-well">
                  <div className="kv-row">
                    <span className="kv-k">Estimated Yield</span>
                    <span className="num">{sheetVault.estApyLabel}</span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-k">Maturity Exit Window</span>
                    <span className="num">{sheetVault.noticeLabel} (0% fee)</span>
                  </div>
                  <div className="kv-row">
                    <span className="kv-k">Instant Exit Haircut Preview</span>
                    <span className="num">
                      {(computeInstantExitHaircutBps(sheetVault).haircutBps / 100).toFixed(2)}%
                    </span>
                  </div>
                </div>
              </>
            )}

            {effectiveXray && (
              <div className="sheet-earn-well mono">
                op=0x35 · tranche={sheetVault.trancheKind} · vault={sheetVault.pubkey ?? "derived"} ·
                epoch={sheetVault.shareEpoch ?? 0} · drift=0 µUSDC
              </div>
            )}
          </div>
        )}
      </ExecutionSheet>

      {/* Signal Emerald Execution Sheet for 0x4B CollateralExt (Pledge / Unpledge / Refresh / Seize) */}
      <ExecutionSheet
        open={collateralSheetOpen}
        onClose={() => setCollateralSheetOpen(false)}
        pillar="earn"
        badge="Classic SPL"
        title="SPL Receipt Collateral"
        subtitle="Pledge, unpledge, refresh NavOracle haircuts, or inspect seizure rules for vault and structured note receipts."
        footer={
          <>
            <button
              type="button"
              className="sheet-btn-secondary"
              onClick={() => setCollateralSheetOpen(false)}
            >
              Close
            </button>
            <button
              type="submit"
              form="earn-collateral-ext-form"
              className="btn-sheet-primary"
              disabled={
                extSheetBusy ||
                stage3.submitting ||
                !activeExtAsset ||
                ((extSubOp === "pledge" || extSubOp === "unpledge") &&
                  (!extParsedAmount || extParsedAmount <= 0n || extExceeds))
              }
            >
              {extSheetBusy || stage3.submitting
                ? "Processing..."
                : extSubOp === "pledge"
                  ? "Pledge Receipt"
                  : extSubOp === "unpledge"
                    ? "Unpledge Receipt"
                    : extSubOp === "refresh"
                      ? "Refresh Valuation"
                      : "Execute Seize"}
            </button>
          </>
        }
      >
        <form
          id="earn-collateral-ext-form"
          className="sheet-earn-form"
          onSubmit={(e) => void handleSubmitCollateralExtSheet(e)}
        >
          <div className="sheet-earn-seg" role="tablist" aria-label="CollateralExt operation">
            {(
              [
                { id: "pledge", label: "Pledge" },
                { id: "unpledge", label: "Unpledge" },
                { id: "refresh", label: "Refresh" },
                { id: "seize", label: "Seize" },
              ] as const
            ).map((op) => (
              <button
                key={op.id}
                type="button"
                role="tab"
                aria-selected={extSubOp === op.id}
                className={`sheet-earn-seg-btn ${extSubOp === op.id ? "is-active" : ""}`}
                onClick={() => {
                  setExtSubOp(op.id);
                  setExtSheetMessage(null);
                }}
              >
                {op.label}
              </button>
            ))}
          </div>

          <div className="sheet-earn-input">
            <select
              aria-label="Receipt token"
              value={activeExtAsset?.id ?? ""}
              onChange={(e) => setSelectedExtId(e.target.value)}
            >
              {pledgeableAssets.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.symbol} (${item.sourceLabel})`}
                </option>
              ))}
            </select>
          </div>

          {(extSubOp === "pledge" || extSubOp === "unpledge") && (
            <div className="sheet-earn-input">
              <input
                type="text"
                inputMode="decimal"
                aria-label="Receipt amount"
                value={extAmountStr}
                onChange={(e) => setExtAmountStr(e.target.value)}
                placeholder="0.00"
              />
              <span className="num">{activeExtAsset?.symbol ?? "SPL"}</span>
            </div>
          )}

          {extSubOp === "seize" && (
            <>
              <div className="sheet-earn-input">
                <input
                  type="text"
                  aria-label="Target margin account"
                  value={seizeTargetMargin}
                  onChange={(e) => setSeizeTargetMargin(e.target.value)}
                  placeholder="Base58 liquidatee margin PDA..."
                />
              </div>
              <div className="sheet-earn-input">
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="Deficit USDC"
                  value={seizeDeficitStr}
                  onChange={(e) => setSeizeDeficitStr(e.target.value)}
                  placeholder="250"
                />
                <span className="num">USDC</span>
              </div>
            </>
          )}

          {activeExtAsset && (
            <div className="sheet-earn-well">
              <div className="kv-row">
                <span className="kv-k">Wallet Balance</span>
                <span className="num">
                  {(Number(activeExtAsset.balanceRaw) / 10 ** activeExtAsset.decimals).toFixed(2)}{" "}
                  {activeExtAsset.symbol}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Pledged Collateral</span>
                <span className="num">
                  {(Number(activeExtAsset.pledgedRaw) / 10 ** activeExtAsset.decimals).toFixed(2)}{" "}
                  {activeExtAsset.symbol} ({formatUsd(BigInt(activeExtAsset.pledgedValueMicro))})
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Collateral LTV / Haircut</span>
                <span className="num">
                  {((10_000 - activeExtAsset.haircutBps) / 100).toFixed(0)}% LTV (
                  {(activeExtAsset.haircutBps / 100).toFixed(0)}% haircut)
                </span>
              </div>
            </div>
          )}

          {extExceeds && (
            <div className="sheet-earn-notice" role="alert">
              Amount exceeds available {extSubOp === "pledge" ? "wallet" : "pledged"} balance.
            </div>
          )}

          {extSheetMessage && (
            <div className="sheet-earn-notice" role="status">
              {extSheetMessage}
            </div>
          )}

          {effectiveXray && activeExtAsset && (
            <div className="sheet-earn-well mono">
              op=0x4B:{extSubOp === "pledge" ? 0 : extSubOp === "unpledge" ? 1 : extSubOp === "refresh" ? 2 : 3}{" "}
              · mint={activeExtAsset.receiptMint.slice(0, 10)}… · sourceKind=
              {activeExtAsset.sourceKind}
            </div>
          )}
        </form>
      </ExecutionSheet>
    </main>
  );
};
