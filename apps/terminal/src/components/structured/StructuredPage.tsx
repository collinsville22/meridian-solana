import React, { Suspense, lazy, useEffect, useMemo, useState } from "react";
import "../../styles/structured.css";
import {
  computeKaminoMarginfiBorrowPreview,
  computeNavOracleHaircutPreview,
  previewJupiterFourSurfaceRoute,
  type BrowserDefiAssetKind,
  type JupiterSurfaceId,
} from "@meridian/defi-adapters/browser-math";
import { ArrowRight, ArrowUpRight, Layers, Plus, ShieldCheck, SlidersHorizontal } from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { useStage3State } from "../../engine/stage3Client";
import {
  DEFI_COLLATERAL_LTV_MBASIS_BPS,
  TEMPLATE_ETN,
  TEMPLATE_MBASIS_SOL,
  type OpAmmPoolDto,
  type OptionSeriesTelemetryDto,
  type RfqQuoteRequest,
  type RfqQuoteResponse,
  type Stage3WalletSigner,
  type StructuredSeriesDto,
} from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import { formatCompactUsd, formatUsd, q64MicroToUsd, safeBigInt } from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute } from "../../utils/routes";
import { EventEmblem } from "../brand/EventEmblem";
import { MeridianProductMark, type MeridianMarkVariant } from "../brand/MeridianProductMark";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import { SegmentedControl } from "../shared/SegmentedControl";
import { PayoffOutcomeScrubber } from "./PayoffOutcomeScrubber";
import { StructuredNoteTicket, type OpAmmPoolCapInfo } from "./StructuredNoteTicket";
import {
  OPTION_STYLE_LABELS,
  STRUCTURED_GOAL_TABS,
  formatStructuredSeriesSubtitle,
  type StructuredGoalFilter,
} from "./structuredCatalog";

export interface StructuredPageProps {
  slug?: string;
  markets?: readonly ExtendedMarketDto[];
  onSelectMarket?: (marketId: number) => void;
  walletPubkeyStr?: string;
  usdcBalanceMicro?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  xrayMode?: boolean;
  onOpenDeposit?: () => void;
}

const DEFAULT_LIVE_SOL_USD = 58.62;

const LazyPerpsCandleChart = lazy(async () => {
  await import("../../styles/perps.css");
  const mod = await import("../perps/PerpsCandleChart");
  return { default: mod.PerpsCandleChart };
});

function extractPerpTicker(symbol: string): string {
  const upper = symbol.trim().toUpperCase();
  if (upper.startsWith("SOL/") || upper.startsWith("SOL×") || upper.startsWith("SOL-FUND")) {
    return "SOL";
  }
  const base = upper.split(/[-/×]/)[0] || "SOL";
  return base;
}

function formatSpotPriceShort(usd: number): string {
  if (!(usd > 0) || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function retargetAssetLabel(text: string, assetTicker: string): string {
  if (!assetTicker || assetTicker === "SOL") return text;
  return text
    .replace(/\bmBASIS-SOL\b/g, `mBASIS-${assetTicker}`)
    .replace(/\bSOL\b/g, assetTicker);
}

function scaleMicroStr(raw: string | undefined, ratio: number): string {
  if (!raw) return "0";
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return raw;
  return String(Math.max(1_000, Math.round(n * ratio)));
}

function scaleSubtitleSpotPrices(subtitle: string, ratio: number): string {
  // Scale plain underlying spot/barrier references like "$180" or "$155–$210"
  // while leaving reserve/notional strings like "$1.5M" or "$0.00" untouched.
  return subtitle.replace(/\$(\d{2,4})(?![\d.,a-zA-Z])/g, (match, rawDigits: string) => {
    const val = Number(rawDigits);
    if (!Number.isFinite(val) || val < 50) return match;
    return `$${Math.max(1, Math.round(val * ratio))}`;
  });
}

function reanchorSeriesToLiveSpot(
  series: StructuredSeriesDto,
  liveSpotUsd: number,
  assetTicker: string = "SOL"
): StructuredSeriesDto {
  if (!(liveSpotUsd > 0) || !Number.isFinite(liveSpotUsd)) return series;
  const origSpotUsd = Number(series.spotRefMicro || "0") / 1_000_000;
  if (!(origSpotUsd > 0)) return series;
  const ratio = liveSpotUsd / origSpotUsd;
  const sameAsset = assetTicker === "SOL";
  if (sameAsset && Math.abs(ratio - 1) <= 0.015) return series;
  return {
    ...series,
    title: retargetAssetLabel(series.title, assetTicker),
    institutionalName: retargetAssetLabel(series.institutionalName, assetTicker),
    subtitle: retargetAssetLabel(scaleSubtitleSpotPrices(series.subtitle, ratio), assetTicker),
    spotRefMicro: String(Math.round(liveSpotUsd * 1_000_000)),
    strikePriceMicro: scaleMicroStr(series.strikePriceMicro, ratio),
    barrierKiMicro: scaleMicroStr(series.barrierKiMicro, ratio),
    knockOutBarrierMicro: series.knockOutBarrierMicro
      ? scaleMicroStr(series.knockOutBarrierMicro, ratio)
      : series.knockOutBarrierMicro,
    autocallBarrierMicro: scaleMicroStr(series.autocallBarrierMicro, ratio),
    optionSeries: series.optionSeries
      ? {
          ...series.optionSeries,
          strikeMicro: scaleMicroStr(series.optionSeries.strikeMicro, ratio),
          barrierMicro: scaleMicroStr(series.optionSeries.barrierMicro, ratio),
          spotRefMicro: String(Math.round(liveSpotUsd * 1_000_000)),
        }
      : series.optionSeries,
    legs: series.legs.map((leg) => ({
      ...leg,
      strikeMicro: scaleMicroStr(leg.strikeMicro, ratio),
    })),
  };
}

function reanchorOptionToLiveSpot(
  opt: OptionSeriesTelemetryDto,
  liveSpotUsd: number
): OptionSeriesTelemetryDto {
  if (!(liveSpotUsd > 0) || !Number.isFinite(liveSpotUsd)) return opt;
  const rawSpotUsd = Number(opt.spotRefMicro || "0") / 1_000_000;
  const rawStrikeUsd = Number(opt.strikeMicro || "0") / 1_000_000;
  const rawBarrierUsd = Number(opt.barrierMicro || "0") / 1_000_000;
  const origSpotUsd =
    rawSpotUsd > 0 && Math.abs(liveSpotUsd / rawSpotUsd - 1) > 0.015
      ? rawSpotUsd
      : rawStrikeUsd > liveSpotUsd * 1.8 || rawBarrierUsd > liveSpotUsd * 1.8
        ? 184.65
        : rawSpotUsd;
  if (!(origSpotUsd > 0)) return opt;
  const ratio = liveSpotUsd / origSpotUsd;
  if (Math.abs(ratio - 1) <= 0.015) return opt;
  const nextOpt: OptionSeriesTelemetryDto = {
    ...opt,
    spotRefMicro: String(Math.round(liveSpotUsd * 1_000_000)),
    strikeMicro: scaleMicroStr(opt.strikeMicro, ratio),
    barrierMicro: scaleMicroStr(opt.barrierMicro, ratio),
  };
  const fair = computeOptionSeriesFairMarkUsd(nextOpt, liveSpotUsd, nextOpt.markIvBps / 100);
  return {
    ...nextOpt,
    callMarkMicro: String(Math.round(fair.callUsd * 1_000_000)),
    putMarkMicro: String(Math.round(fair.putUsd * 1_000_000)),
    digitalCallMarkMicro: String(Math.round(fair.digitalCallUsd * 1_000_000)),
    barrierDiPutMarkMicro: String(Math.round(fair.barrierDiPutUsd * 1_000_000)),
  };
}

function shortProtectionTag(s: StructuredSeriesDto): string {
  if (s.goalCategory === "delta-neutral") return "Delta-Neutral";
  if (s.goalCategory === "protected") return "Protected";
  if (s.goalCategory === "covered") return "Covered";
  return "Pro-Custom";
}

function getStructuredMarkVariant(
  goalCategory: StructuredSeriesDto["goalCategory"]
): MeridianMarkVariant {
  switch (goalCategory) {
    case "delta-neutral":
      return "delta-neutral";
    case "protected":
      return "protected";
    case "covered":
      return "covered";
    case "pro-custom":
    default:
      return "pro-custom";
  }
}

function buildStructuredPlainGuide(
  series: StructuredSeriesDto,
  ticker: string
): {
  headline: string;
  steps: readonly [
    { label: string; body: string },
    { label: string; body: string },
    { label: string; body: string },
  ];
  note: string;
} {
  if (series.goalCategory === "delta-neutral") {
    return {
      headline: `${series.title} earns steady ${ticker} funding & staking yield while neutralizing price swings.`,
      steps: [
        {
          label: "Deposit USDC once",
          body: `Your USDC mints a single SPL receipt that automatically splits across spot ${ticker} and an equal short ${ticker}-PERP.`,
        },
        {
          label: "Collect funding carry",
          body: `Because long spot cancels short perp exposure, you earn perp funding payments without betting on ${ticker} going up or down.`,
        },
        {
          label: "Exit cleanly anytime",
          body: "Request a 72h exit for 0% fee, exit instantly for a tiny spread, or pledge the receipt as Perps margin.",
        },
      ],
      note: `Priced directly off the live ${ticker}-PERP market. If perp funding turns negative for 16h, the circuit breaker auto-unwinds to protect principal.`,
    };
  }
  if (series.goalCategory === "protected") {
    return {
      headline: `${series.title} pays enhanced yield while cushioning downside drops on ${ticker}.`,
      steps: [
        {
          label: "Pick your deposit",
          body: `Deposit USDC to mint a protected note linked directly to live ${ticker}-PERP price movements.`,
        },
        {
          label: "Earn inside the safe zone",
          body: `If ${ticker} stays above the floor barrier, you collect the full target APR — and autocall notes lock profit early on rallies.`,
        },
        {
          label: "Know your floor risk",
          body: `Use the chart slider below to see exact payouts at every ${ticker} price, including drops below the barrier.`,
        },
      ],
      note: `Bundling all option legs in one atomic vault saves up to 60% vs. buying individual ${ticker} options leg-by-leg.`,
    };
  }
  if (series.goalCategory === "covered") {
    return {
      headline: `${series.title} boosts ${ticker} yield by selling upside above a target cap.`,
      steps: [
        {
          label: "Deposit USDC once",
          body: `Your deposit gets bundled into ${ticker} exposure plus an automated covered option leg in a single transaction.`,
        },
        {
          label: "Earn upfront option yield",
          body: `You earn extra APR from option buyers if ${ticker} stays flat or rises steadily up to the cap price.`,
        },
        {
          label: "Trade-off to know",
          body: `Gains are capped above the target strike, and you still participate if ${ticker} falls — drag the payoff slider to inspect both.`,
        },
      ],
      note: `Connected to live ${ticker}-PERP liquidity so minting and redemption settle atomically on-chain.`,
    };
  }
  return {
    headline: `${series.title} packages a multi-leg ${ticker} strategy into one single-ticket SPL receipt.`,
    steps: [
      {
        label: "One-click multi-leg mint",
        body: `Instead of managing ${series.legs.length} separate perp and option positions manually, Meridian executes all legs atomically.`,
      },
      {
        label: "Instant margin netting",
        body: `Opposing risk legs offset inside one clearing engine, cutting spreads and required collateral immediately.`,
      },
      {
        label: "Inspect every scenario",
        body: `Slide the payoff chart from -60% to +100% or switch to Live Chart to see exact outcomes before minting.`,
      },
    ],
    note: `All structured notes share live pricing and cross-margin rails with ${ticker}-PERP.`,
  };
}

function normCdf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * ax);
  const y =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

function computeOptionSeriesFairMarkUsd(
  opt: OptionSeriesTelemetryDto,
  spotUsd: number,
  ivPct: number
): {
  callUsd: number;
  putUsd: number;
  digitalCallUsd: number;
  barrierDiPutUsd: number;
  activeMarkUsd: number;
  expiryPayoffUsd: number;
} {
  const safeSpot = Math.max(0.01, spotUsd);
  const strike = Math.max(0.01, Number(opt.strikeMicro) / 1_000_000);
  const barrier = Number(opt.barrierMicro) / 1_000_000;
  const sigma = Math.max(0.05, ivPct / 100);
  const tauYears = 30 / 365;
  const volSqrtT = sigma * Math.sqrt(tauYears);
  const d1 = (Math.log(safeSpot / strike) + 0.5 * sigma * sigma * tauYears) / volSqrtT;
  const d2 = d1 - volSqrtT;

  const callUsd = Math.max(0, safeSpot * normCdf(d1) - strike * normCdf(d2));
  const putUsd = Math.max(0, strike * normCdf(-d2) - safeSpot * normCdf(-d1));
  const digitalCallUsd = Math.max(0, Math.min(1, normCdf(d2)));
  const digitalPutUsd = Math.max(0, Math.min(1, normCdf(-d2)));

  const knockedIn = barrier > 0 ? safeSpot <= barrier : true;
  const diTouchProb =
    barrier > 0
      ? safeSpot <= barrier
        ? 1
        : Math.min(1, Math.exp((-2 * Math.pow(Math.log(safeSpot / barrier), 2)) / (sigma * sigma * tauYears)))
      : 1;
  const barrierDiPutUsd = Math.max(0, putUsd * diTouchProb);

  if (opt.optionStyle === 1) {
    const expiryPayoffUsd = (opt.isCall ? safeSpot >= strike : safeSpot <= strike) ? 1 : 0;
    return {
      callUsd,
      putUsd,
      digitalCallUsd,
      barrierDiPutUsd,
      activeMarkUsd: opt.isCall ? digitalCallUsd : digitalPutUsd,
      expiryPayoffUsd,
    };
  }
  if (opt.optionStyle === 2) {
    const intrinsic = opt.isCall ? Math.max(0, safeSpot - strike) : Math.max(0, strike - safeSpot);
    const expiryPayoffUsd = knockedIn ? intrinsic : 0;
    return {
      callUsd,
      putUsd,
      digitalCallUsd,
      barrierDiPutUsd,
      activeMarkUsd: opt.isCall ? callUsd * diTouchProb : barrierDiPutUsd,
      expiryPayoffUsd,
    };
  }
  const expiryPayoffUsd = opt.isCall ? Math.max(0, safeSpot - strike) : Math.max(0, strike - safeSpot);
  return {
    callUsd,
    putUsd,
    digitalCallUsd,
    barrierDiPutUsd,
    activeMarkUsd: opt.isCall ? callUsd : putUsd,
    expiryPayoffUsd,
  };
}

function parseMicroSafe(raw: string | undefined): bigint {
  if (!raw) return 0n;
  try {
    const val = BigInt(raw);
    return val > 0n ? val : 0n;
  } catch {
    return 0n;
  }
}

function formatSeriesApy(s: StructuredSeriesDto): string {
  if (s.apyMinBps === s.apyMaxBps) {
    return `${(s.apyMaxBps / 100).toFixed(1)}% APR`;
  }
  return `${(s.apyMinBps / 100).toFixed(1)}% - ${(s.apyMaxBps / 100).toFixed(1)}% APY`;
}

function formatSavingsPct(s: StructuredSeriesDto): number {
  if (s.legByLegBps <= 0) return 0;
  return Math.max(0, Math.round(((s.legByLegBps - s.bundledOpAmmBps) / s.legByLegBps) * 100));
}

function computeEstimatedPrincipalMicro(
  depositUsd: number,
  navPerShareMicroRaw: string | undefined
): bigint {
  if (!Number.isFinite(depositUsd) || depositUsd <= 0) return 0n;
  const navMicro = parseMicroSafe(navPerShareMicroRaw) || 1_000_000n;
  const depositMicro = BigInt(Math.max(1, Math.round(depositUsd * 1_000_000)));
  const sharesMicro = (depositMicro * 1_000_000n) / navMicro;
  if (sharesMicro <= 0n) return 0n;
  return (sharesMicro * navMicro + 999_999n) / 1_000_000n;
}

export function selectActiveStructuredPool(
  pools: readonly OpAmmPoolDto[],
  activeSeries: Pick<
    StructuredSeriesDto,
    | "riskGroupId"
    | "seriesPoolBound"
    | "seriesPoolCapTracked"
    | "boundPoolId"
    | "totalSharesMinted"
    | "bindingActivePrincipalMicro"
  >,
  estPrincipalMicro: bigint = 0n
): { activePool: OpAmmPoolDto | null; activePoolCapInfo: OpAmmPoolCapInfo | null } {
  const isFunded = (raw: string | undefined): boolean => {
    try {
      return BigInt(raw || "0") > 0n;
    } catch {
      return false;
    }
  };
  const groupPools = pools
    .filter((p) => p.riskGroupId === activeSeries.riskGroupId)
    .sort((a, b) => a.poolId - b.poolId);
  const activeShares = parseMicroSafe(activeSeries.totalSharesMinted);
  const activeBindingPrincipal = parseMicroSafe(activeSeries.bindingActivePrincipalMicro);
  const hasActivePosition = activeShares > 0n || activeBindingPrincipal > 0n;

  if (activeSeries.seriesPoolBound && hasActivePosition && activeSeries.boundPoolId === undefined) {
    return {
      activePool: null,
      activePoolCapInfo: {
        capMicro: 0n,
        activeMicro: 0n,
        headroomMicro: 0n,
        utilPct: 100,
        reached: true,
        poolUnavailableReason: "Bound OP-AMM pool telemetry unavailable",
      },
    };
  }

  const isActivelySeriesBound = Boolean(
    activeSeries.seriesPoolBound && activeSeries.boundPoolId !== undefined && hasActivePosition
  );

  const buildCapInfo = (pool: OpAmmPoolDto): OpAmmPoolCapInfo | null => {
    if (pool.capInvalid) {
      return {
        capMicro: 0n,
        activeMicro: 0n,
        headroomMicro: 0n,
        utilPct: 100,
        reached: true,
        poolUnavailableReason: "OP-AMM pool cap telemetry invalid",
      };
    }
    const capMicro = parseMicroSafe(pool.maxPoolTvlCapMicro);
    if (capMicro <= 0n) {
      return null;
    }
    const activeMicro = parseMicroSafe(pool.activeUnderwrittenPrincipalMicro);
    const headroomMicro = capMicro > activeMicro ? capMicro - activeMicro : 0n;
    const utilPct = Math.min(100, Number((activeMicro * 10_000n) / capMicro) / 100);
    return {
      capMicro,
      activeMicro,
      headroomMicro,
      utilPct,
      reached: headroomMicro === 0n,
    };
  };

  if (isActivelySeriesBound) {
    const boundPool =
      groupPools.find((p) => p.poolId === activeSeries.boundPoolId) ??
      pools.find((p) => p.poolId === activeSeries.boundPoolId) ??
      null;
    if (!boundPool) {
      return {
        activePool: null,
        activePoolCapInfo: {
          capMicro: 0n,
          activeMicro: 0n,
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
          poolUnavailableReason: `Bound OP-AMM pool #${activeSeries.boundPoolId} unavailable`,
        },
      };
    }
    if (boundPool.isPaused) {
      return {
        activePool: boundPool,
        activePoolCapInfo: {
          capMicro: 0n,
          activeMicro: 0n,
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
          poolUnavailableReason: "Pool paused",
        },
      };
    }
    if (!isFunded(boundPool.eMlpMicro)) {
      return {
        activePool: boundPool,
        activePoolCapInfo: {
          capMicro: 0n,
          activeMicro: 0n,
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
          poolUnavailableReason: "No funded OP-AMM pool",
        },
      };
    }
    const boundCapMicro = parseMicroSafe(boundPool.maxPoolTvlCapMicro);
    if (boundCapMicro > 0n && activeShares > 0n && !activeSeries.seriesPoolCapTracked) {
      return {
        activePool: boundPool,
        activePoolCapInfo: {
          capMicro: boundCapMicro,
          activeMicro: parseMicroSafe(boundPool.activeUnderwrittenPrincipalMicro),
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
          poolUnavailableReason: "Uncapped OP-AMM pool required for active uncapped series",
        },
      };
    }
    return { activePool: boundPool, activePoolCapInfo: buildCapInfo(boundPool) };
  }

  const requiresUncappedPool = activeShares > 0n && !activeSeries.seriesPoolCapTracked;
  const eligibleGroupPools = requiresUncappedPool
    ? groupPools.filter((p) => parseMicroSafe(p.maxPoolTvlCapMicro) === 0n)
    : groupPools;

  if (requiresUncappedPool && eligibleGroupPools.length === 0) {
    return {
      activePool: null,
      activePoolCapInfo: {
        capMicro: 0n,
        activeMicro: 0n,
        headroomMicro: 0n,
        utilPct: 100,
        reached: true,
        poolUnavailableReason: "Uncapped OP-AMM pool required for active uncapped series",
      },
    };
  }

  const validFundedUnpausedPools = eligibleGroupPools.filter(
    (p) => !p.isPaused && isFunded(p.eMlpMicro) && !p.capInvalid
  );
  const reqPrincipalMicro = estPrincipalMicro > 0n ? estPrincipalMicro : 0n;
  const poolWithHeadroom =
    (reqPrincipalMicro > 0n
      ? validFundedUnpausedPools.find((p) => {
          const cap = parseMicroSafe(p.maxPoolTvlCapMicro);
          if (cap === 0n) return true;
          const active = parseMicroSafe(p.activeUnderwrittenPrincipalMicro);
          return active + reqPrincipalMicro <= cap;
        })
      : undefined) ??
    validFundedUnpausedPools.find((p) => {
      const cap = parseMicroSafe(p.maxPoolTvlCapMicro);
      if (cap === 0n) return true;
      const active = parseMicroSafe(p.activeUnderwrittenPrincipalMicro);
      return active < cap;
    }) ??
    null;
  const selectedPool =
    poolWithHeadroom ??
    validFundedUnpausedPools[0] ??
    eligibleGroupPools.find((p) => !p.isPaused && isFunded(p.eMlpMicro)) ??
    null;
  const displayPool = selectedPool ?? eligibleGroupPools[0] ?? null;

  if (!selectedPool) {
    const hasPausedPool = eligibleGroupPools.some((p) => p.isPaused);
    const poolUnavailableReason = requiresUncappedPool
      ? "Uncapped OP-AMM pool required for active uncapped series"
      : hasPausedPool
        ? "Pool paused"
        : "No funded OP-AMM pool";
    return {
      activePool: requiresUncappedPool ? null : displayPool,
      activePoolCapInfo: {
        capMicro: 0n,
        activeMicro: 0n,
        headroomMicro: 0n,
        utilPct: 100,
        reached: true,
        poolUnavailableReason,
      },
    };
  }

  return { activePool: selectedPool, activePoolCapInfo: buildCapInfo(selectedPool) };
}

export function buildStructuredRfqQuoteRequest(
  activeSeries: Pick<StructuredSeriesDto, "seriesId" | "pubkey" | "navPerShareMicro">,
  activePool: Pick<OpAmmPoolDto, "poolId"> | null,
  activePoolCapInfo: Pick<OpAmmPoolCapInfo, "poolUnavailableReason"> | null,
  depositUsd: number,
  walletPubkeyStr?: string
): RfqQuoteRequest | null {
  if (!activePool || Boolean(activePoolCapInfo?.poolUnavailableReason)) {
    return null;
  }
  let navMicro = 1_000_000n;
  try {
    const parsedNav = BigInt(activeSeries.navPerShareMicro || "1000000");
    if (parsedNav > 0n) navMicro = parsedNav;
  } catch {
    navMicro = 1_000_000n;
  }
  const depositMicro = BigInt(Math.max(100, Math.round(depositUsd * 1_000_000)));
  const sharesMicro = (depositMicro * 1_000_000n) / navMicro;
  return {
    seriesId: activeSeries.seriesId,
    seriesPubkey: activeSeries.pubkey,
    poolId: activePool.poolId,
    side: 0,
    shares: sharesMicro.toString(),
    takerPubkey: walletPubkeyStr || undefined,
  };
}

export const StructuredPage: React.FC<StructuredPageProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath={props.slug ? `/structured/${props.slug}` : "/structured"}>
        <StructuredPageInner {...props} />
      </Router>
    );
  }
  return <StructuredPageInner {...props} />;
};

const StructuredPageInner: React.FC<StructuredPageProps> = ({
  slug,
  markets = [],
  onSelectMarket,
  walletPubkeyStr,
  usdcBalanceMicro,
  gatewayUrl,
  walletSigner,
  xrayMode = false,
  onOpenDeposit,
}) => {
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isSimple = depth === "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const [, setLocation] = useLocation();
  const stage3 = useStage3State(walletPubkeyStr, gatewayUrl, walletSigner);
  const extras = useMeridianExtras();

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
  const [chartMode, setChartMode] = useState<"payoff" | "live">("payoff");

  const underlyingPerp = useMemo(() => {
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

  const liveMarketSolUsd = useMemo(() => {
    if (!underlyingPerp) return null;
    const usd = q64MicroToUsd(safeBigInt(underlyingPerp.markPriceQ64, 0n));
    return Number.isFinite(usd) && usd > 0 ? usd : null;
  }, [underlyingPerp]);

  const liveSolUsd = liveMarketSolUsd ?? DEFAULT_LIVE_SOL_USD;

  const underlyingPerpChangeBps = underlyingPerp?.change24hBps ?? 0;
  const underlyingPerpRoute = underlyingPerp ? marketToRoute(underlyingPerp) : "/perps/sol-perp";
  const underlyingPerpSymbol = underlyingPerp?.symbol ?? "SOL-PERP";
  const underlyingAssetTicker = extractPerpTicker(underlyingPerpSymbol);

  const [goalFilter, setGoalFilter] = useState<StructuredGoalFilter>("all");
  const [showAllStrategies, setShowAllStrategies] = useState<boolean>(false);
  const [selectedSeriesId, setSelectedSeriesId] = useState<number>(() => {
    if (!slug) return 1;
    const norm = slug.trim().toLowerCase();
    const matched = stage3.structured.series.find(
      (s) => s.slug.toLowerCase() === norm || String(s.seriesId) === norm
    );
    return matched ? matched.seriesId : 1;
  });
  const [depositUsd, setDepositUsd] = useState<number>(10_000);
  const [rfqQuote, setRfqQuote] = useState<RfqQuoteResponse | null>(null);
  const [observeSheetSignal, setObserveSheetSignal] = useState<number>(0);

  // Interactive OptionSeriesState (0x0A, 0x15, 0x4C) local simulation & sheet state
  const [optionSeriesOverrides, setOptionSeriesOverrides] = useState<
    Record<number, OptionSeriesTelemetryDto>
  >({});
  const [optionSheetTarget, setOptionSheetTarget] = useState<OptionSeriesTelemetryDto | null>(null);
  const [optionSheetAction, setOptionSheetAction] = useState<"trade" | "mark">("trade");
  const [optionTradeSide, setOptionTradeSide] = useState<"buy" | "sell" | "settle">("buy");
  const [optionContracts, setOptionContracts] = useState<number>(10);
  const [optionSpotOverrideUsd, setOptionSpotOverrideUsd] = useState<number>(liveSolUsd);
  const [optionMarkIvPct, setOptionMarkIvPct] = useState<number>(64.0);
  const [optionSubmitting, setOptionSubmitting] = useState<boolean>(false);
  const [optionStatusNotice, setOptionStatusNotice] = useState<string | null>(null);

  // Interactive DeFi Composability simulator state
  const [defiAsset, setDefiAsset] = useState<BrowserDefiAssetKind>("mBASIS-SOL");
  const [defiProtocol, setDefiProtocol] = useState<"Kamino" | "Marginfi">("Kamino");
  const [defiSurface, setDefiSurface] = useState<JupiterSurfaceId>("STRUCTURED_SERIES");
  const [defiBorrowUsd, setDefiBorrowUsd] = useState<number>(4_000);
  const [defiNotice, setDefiNotice] = useState<string | null>(null);
  const [dockTab, setDockTab] = useState<"options" | "defi">("options");

  const allSeries = useMemo(
    () =>
      liveMarketSolUsd !== null
        ? stage3.structured.series.map((s) =>
            reanchorSeriesToLiveSpot(s, liveMarketSolUsd, underlyingAssetTicker)
          )
        : stage3.structured.series,
    [stage3.structured.series, liveMarketSolUsd, underlyingAssetTicker]
  );

  useEffect(() => {
    if (!slug) return;
    const norm = slug.trim().toLowerCase();
    const matched = allSeries.find(
      (s) => s.slug.toLowerCase() === norm || String(s.seriesId) === norm
    );
    if (matched) {
      setSelectedSeriesId(matched.seriesId);
    }
  }, [slug, allSeries]);

  const unifiedCatalogSeries = useMemo(() => {
    const sorted = [...allSeries].sort((a, b) => a.templateKind - b.templateKind);
    if (goalFilter === "all") return sorted;
    return sorted.filter((s) => s.goalCategory === goalFilter);
  }, [allSeries, goalFilter]);

  const visibleStrategyCards = useMemo(() => {
    if (goalFilter !== "all" || showAllStrategies) return unifiedCatalogSeries;
    return unifiedCatalogSeries.slice(0, 4);
  }, [unifiedCatalogSeries, goalFilter, showAllStrategies]);

  const activeSeries = useMemo(() => {
    return (
      allSeries.find((s) => s.seriesId === selectedSeriesId) ??
      unifiedCatalogSeries[0] ??
      allSeries[0]!
    );
  }, [unifiedCatalogSeries, allSeries, selectedSeriesId]);

  const displayActiveSeries = useMemo(
    () => ({
      ...activeSeries,
      subtitle: formatStructuredSeriesSubtitle(activeSeries, isDesk),
    }),
    [activeSeries, isDesk]
  );

  const estPrincipalMicro = useMemo(
    () => computeEstimatedPrincipalMicro(depositUsd, activeSeries.navPerShareMicro),
    [depositUsd, activeSeries.navPerShareMicro]
  );

  const { activePool, activePoolCapInfo } = useMemo(
    () => selectActiveStructuredPool(stage3.structured.pools, activeSeries, estPrincipalMicro),
    [stage3.structured.pools, activeSeries, estPrincipalMicro]
  );

  const activeDeFiEligible =
    activeSeries.templateKind === TEMPLATE_MBASIS_SOL || activeSeries.templateKind === TEMPLATE_ETN;

  useEffect(() => {
    if (activeSeries.templateKind === TEMPLATE_ETN) {
      setDefiAsset("ETN");
    } else if (activeSeries.templateKind === TEMPLATE_MBASIS_SOL) {
      setDefiAsset("mBASIS-SOL");
    }
  }, [activeSeries.templateKind]);

  const activeReceipt = useMemo(() => {
    const owner = walletPubkeyStr?.trim() || "";
    if (!owner) {
      return null;
    }
    return (
      stage3.structured.receipts.find(
        (r) => r.seriesId === activeSeries.seriesId && r.owner === owner
      ) ?? null
    );
  }, [stage3.structured.receipts, activeSeries.seriesId, walletPubkeyStr]);

  useEffect(() => {
    let alive = true;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    setRfqQuote(null);
    if (!activePool || Boolean(activePoolCapInfo?.poolUnavailableReason)) {
      return () => {
        alive = false;
      };
    }
    const quoteReq = buildStructuredRfqQuoteRequest(
      activeSeries,
      activePool,
      activePoolCapInfo,
      depositUsd,
      walletPubkeyStr
    );
    if (!quoteReq) {
      return () => {
        alive = false;
      };
    }
    const fetchQuote = () => {
      void stage3
        .requestRfqQuote({
          ...quoteReq,
          poolId: activePool.poolId,
        })
        .then((q) => {
          if (!alive) return;
          setRfqQuote(q);
          if (q && Number.isFinite(q.expiresAtMs) && q.expiresAtMs > Date.now() + 2_000) {
            const delayMs = Math.max(1_000, q.expiresAtMs - Date.now() - 3_000);
            refreshTimer = setTimeout(() => {
              if (alive) fetchQuote();
            }, delayMs);
          }
        });
    };
    fetchQuote();
    return () => {
      alive = false;
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
      }
    };
  }, [
    activeSeries.seriesId,
    activeSeries.pubkey,
    activeSeries.navPerShareMicro,
    activePool?.poolId,
    activePool?.rfqReplayNonceEpoch,
    activePoolCapInfo?.poolUnavailableReason,
    depositUsd,
    walletPubkeyStr,
    stage3.requestRfqQuote,
  ]);

  const parsedUsdcBalMicro = useMemo(() => {
    if (!walletPubkeyStr?.trim()) return 0n;
    try {
      const raw = BigInt(usdcBalanceMicro || "0");
      return raw > 0n ? raw : 0n;
    } catch {
      return 0n;
    }
  }, [walletPubkeyStr, usdcBalanceMicro]);

  const optionSeriesList = useMemo(() => {
    const base = extras.optionSeries;
    return base.map(
      (opt) =>
        optionSeriesOverrides[opt.seriesId] ??
        (liveMarketSolUsd !== null ? reanchorOptionToLiveSpot(opt, liveMarketSolUsd) : opt)
    );
  }, [extras.optionSeries, optionSeriesOverrides, liveMarketSolUsd]);

  const jupiterPreview = useMemo(() => {
    const amountMicro = BigInt(Math.max(100, Math.round(depositUsd * 1_000_000)));
    const depthMicro = parseMicroSafe(activePool?.eMlpMicro) || 14_850_000_000_000n;
    return previewJupiterFourSurfaceRoute({
      surface: defiSurface,
      amountInMicro: amountMicro,
      refUnitPriceMicro: parseMicroSafe(activeSeries.navPerShareMicro) || 1_024_800n,
      surfaceDepthMicro: depthMicro,
      feeBps: Math.round(activeSeries.bundledOpAmmBps * 10) || 12,
      slippageBps: 50,
    });
  }, [defiSurface, depositUsd, activePool?.eMlpMicro, activeSeries.navPerShareMicro, activeSeries.bundledOpAmmBps]);

  const navHaircutPreview = useMemo(() => {
    const sharesAtomic = BigInt(Math.max(100, Math.round(depositUsd * 1_000_000)));
    const navMicro = defiAsset === "mBASIS-SOL" ? 1_024_800n : 1_000_000n;
    return computeNavOracleHaircutPreview({
      assetKind: defiAsset,
      sharesAtomic,
      navPerShareMicro: navMicro,
    });
  }, [defiAsset, depositUsd]);

  const borrowPreview = useMemo(() => {
    const sharesAtomic = BigInt(Math.max(100, Math.round(depositUsd * 1_000_000)));
    const navMicro = defiAsset === "mBASIS-SOL" ? 1_024_800n : 1_000_000n;
    return computeKaminoMarginfiBorrowPreview({
      protocol: defiProtocol,
      collaterals: [{ assetKind: defiAsset, sharesAtomic, navPerShareMicro: navMicro }],
      existingDebtMicro: 0n,
      proposedBorrowMicro: BigInt(Math.max(0, Math.round(defiBorrowUsd * 1_000_000))),
    });
  }, [defiProtocol, defiAsset, depositUsd, defiBorrowUsd]);

  const handleSelectSeries = (s: StructuredSeriesDto) => {
    setSelectedSeriesId(s.seriesId);
    if (typeof window !== "undefined") {
      setLocation(`/structured/${s.slug}`);
    }
  };

  const handleOpenOptionSheet = (opt: OptionSeriesTelemetryDto, action: "trade" | "mark") => {
    setOptionSheetTarget(opt);
    setOptionSheetAction(action);
    setOptionTradeSide("buy");
    setOptionSpotOverrideUsd(Number(opt.spotRefMicro) / 1_000_000);
    setOptionMarkIvPct(opt.markIvBps / 100);
  };

  const optionSheetValuation = useMemo(() => {
    if (!optionSheetTarget) return null;
    const spotUsd =
      optionSheetAction === "mark"
        ? optionSpotOverrideUsd
        : Math.max(0.01, Number(optionSheetTarget.spotRefMicro) / 1_000_000);
    const ivPct =
      optionSheetAction === "mark" ? optionMarkIvPct : optionSheetTarget.markIvBps / 100;
    return computeOptionSeriesFairMarkUsd(optionSheetTarget, spotUsd, ivPct);
  }, [optionSheetTarget, optionSheetAction, optionSpotOverrideUsd, optionMarkIvPct]);

  const handleConfirmOptionSheet = async () => {
    if (!optionSheetTarget || optionSubmitting) return;
    setOptionSubmitting(true);
    try {
      if (optionSheetAction === "trade") {
        const valuation = computeOptionSeriesFairMarkUsd(
          optionSheetTarget,
          Math.max(0.01, Number(optionSheetTarget.spotRefMicro) / 1_000_000),
          optionSheetTarget.markIvBps / 100
        );
        const unitMarkMicro =
          optionSheetTarget.optionStyle === 1
            ? BigInt(optionSheetTarget.digitalCallMarkMicro)
            : optionSheetTarget.optionStyle === 2
              ? BigInt(optionSheetTarget.barrierDiPutMarkMicro || optionSheetTarget.putMarkMicro)
              : optionSheetTarget.isCall
                ? BigInt(optionSheetTarget.callMarkMicro)
                : BigInt(optionSheetTarget.putMarkMicro);
        const contracts = Math.max(1, optionContracts);
        const totalMicro =
          optionTradeSide === "settle"
            ? BigInt(Math.round(valuation.expiryPayoffUsd * 1_000_000)) * BigInt(contracts)
            : unitMarkMicro * BigInt(contracts);

        const res = extras.tradeOrSettleOptionSeries
          ? await extras.tradeOrSettleOptionSeries({
              seriesId: optionSheetTarget.seriesId,
              side: optionTradeSide,
              sizeLots: contracts,
            })
          : { ok: true, message: "Simulated offline" };

        if (!res.ok) {
          setOptionStatusNotice(res.message);
          return;
        }

        const sideLabel =
          optionTradeSide === "settle" ? "Settle" : optionTradeSide === "buy" ? "Long" : "Short";
        setOptionStatusNotice(
          isXray
            ? `0x4C Trade/Settle confirmed: ${sideLabel} ${contracts}x ${
                OPTION_STYLE_LABELS[optionSheetTarget.optionStyle]
              } Series #${optionSheetTarget.seriesId} (${formatUsd(totalMicro)} ${
                optionTradeSide === "settle" ? "payoff" : "notional"
              } · ${res.message}).`
            : `Option ${optionTradeSide === "settle" ? "settlement" : "order"} confirmed: ${sideLabel} ${contracts}x ${
                OPTION_STYLE_LABELS[optionSheetTarget.optionStyle]
              } Series #${optionSheetTarget.seriesId} (${formatUsd(totalMicro)} ${
                optionTradeSide === "settle" ? "payoff" : "notional"
              }).`
        );
      } else {
        const nextSpotMicro = String(Math.max(1_000_000, Math.round(optionSpotOverrideUsd * 1_000_000)));
        const nextIvBps = Math.max(500, Math.round(optionMarkIvPct * 100));
        const fairMarks = computeOptionSeriesFairMarkUsd(
          optionSheetTarget,
          optionSpotOverrideUsd,
          optionMarkIvPct
        );

        const res = extras.markOrExpireOptionSeries
          ? await extras.markOrExpireOptionSeries({
              seriesId: optionSheetTarget.seriesId,
              spotUsd: optionSpotOverrideUsd,
            })
          : { ok: true, message: "Simulated offline" };

        if (!res.ok) {
          setOptionStatusNotice(res.message);
          return;
        }

        setOptionSeriesOverrides((prev) => ({
          ...prev,
          [optionSheetTarget.seriesId]: {
            ...optionSheetTarget,
            spotRefMicro: nextSpotMicro,
            markIvBps: nextIvBps,
            callMarkMicro: String(Math.round(fairMarks.callUsd * 1_000_000)),
            putMarkMicro: String(Math.round(fairMarks.putUsd * 1_000_000)),
            digitalCallMarkMicro: String(Math.round(fairMarks.digitalCallUsd * 1_000_000)),
            barrierDiPutMarkMicro: String(Math.round(fairMarks.barrierDiPutUsd * 1_000_000)),
            status: optionSheetTarget.status === 1 ? 1 : 2,
          },
        }));
        setOptionStatusNotice(
          isXray
            ? `0x15 Mark/Expire updated: Series #${optionSheetTarget.seriesId} marked at $${optionSpotOverrideUsd.toFixed(
                2
              )} (${optionMarkIvPct.toFixed(1)}% IV · fair $${fairMarks.activeMarkUsd.toFixed(2)} · ${
                res.message
              }).`
            : `Option mark updated: Series #${optionSheetTarget.seriesId} marked at $${optionSpotOverrideUsd.toFixed(
                2
              )} (${optionMarkIvPct.toFixed(1)}% IV · fair $${fairMarks.activeMarkUsd.toFixed(2)}).`
        );
      }
      setOptionSheetTarget(null);
    } finally {
      setOptionSubmitting(false);
    }
  };

  const activeSavingsPct = formatSavingsPct(activeSeries);
  const activeApyDisplay = formatSeriesApy(activeSeries);
  const apyParts = activeApyDisplay.split(/\s+(?=(?:APY|APR)$)/i);
  const heroYieldNum = (apyParts[0] ?? activeApyDisplay).replace(/\s*-\s*/g, "\u2013");
  const heroYieldSuffix = apyParts[1] ?? "APY";
  const plainGuide = useMemo(
    () => buildStructuredPlainGuide(displayActiveSeries, underlyingAssetTicker),
    [displayActiveSeries, underlyingAssetTicker]
  );

  return (
    <main className="structured-page" aria-label="Structured Notes Terminal">
      {/* 1. Full-Width Unboxed Editorial Header (Matches Earn Layout So Left & Right Cards Start Even) */}
      <header className="structured-editorial-header">
        <div className="structured-crumb-row">
          <div className="structured-perp-picker-group">
            {availablePerps.length > 1 ? (
              <>
                <div className="input-box structured-asset-select-box">
                  <EventEmblem
                    market={underlyingPerp}
                    kind={underlyingAssetTicker === "SOL" ? "sol" : undefined}
                    size={28}
                    gatewayUrl={gatewayUrl}
                  />
                  <select
                    aria-label="Choose underlying perpetual market"
                    value={underlyingPerp?.marketId ?? ""}
                    onChange={(e) => {
                      const id = Number(e.target.value);
                      if (Number.isFinite(id)) setSelectedPerpMarketId(id);
                    }}
                  >
                    {availablePerps.map((m) => {
                      const px = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
                      return (
                        <option key={m.marketId} value={m.marketId}>
                          {m.symbol} {px > 0 ? `\u00B7 ${formatSpotPriceShort(px)}` : ""}
                        </option>
                      );
                    })}
                  </select>
                </div>
                <Link
                  href={underlyingPerpRoute}
                  className="structured-back-link"
                  onClick={() => underlyingPerp && onSelectMarket?.(underlyingPerp.marketId)}
                >
                  <span
                    className={`num ${
                      underlyingPerpChangeBps >= 0 ? "tone-zenith" : "tone-nadir"
                    }`}
                  >
                    {underlyingPerpChangeBps >= 0 ? "+" : ""}
                    {(underlyingPerpChangeBps / 100).toFixed(2)}%
                  </span>
                  <span>Perps</span>
                  <ArrowUpRight size={13} aria-hidden="true" />
                </Link>
              </>
            ) : (
              <Link
                href={underlyingPerpRoute}
                className="structured-back-link"
                onClick={() => underlyingPerp && onSelectMarket?.(underlyingPerp.marketId)}
              >
                <EventEmblem market={underlyingPerp} kind="sol" size={28} gatewayUrl={gatewayUrl} />
                <span>{underlyingPerpSymbol}</span>
                <span className="num">{formatSpotPriceShort(liveSolUsd)}</span>
                <span
                  className={`num ${
                    underlyingPerpChangeBps >= 0 ? "tone-zenith" : "tone-nadir"
                  }`}
                >
                  {underlyingPerpChangeBps >= 0 ? "+" : ""}
                  {(underlyingPerpChangeBps / 100).toFixed(2)}%
                </span>
                <ArrowUpRight size={13} aria-hidden="true" />
              </Link>
            )}
          </div>

          <div className="structured-crumb-actions">
            <div className="input-box structured-select-box">
              <select
                aria-label="Choose structured strategy"
                value={activeSeries.seriesId}
                onChange={(e) => {
                  const found = allSeries.find((s) => s.seriesId === Number(e.target.value));
                  if (found) handleSelectSeries(found);
                }}
              >
                {unifiedCatalogSeries.map((s) => (
                  <option key={s.seriesId} value={s.seriesId}>
                    {s.title} · {formatSeriesApy(s)}
                  </option>
                ))}
              </select>
            </div>
            <Link href="/create?tab=structured" className="btn btn-sm btn-noon">
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>Create Market</span>
            </Link>
          </div>
        </div>

        <div className="structured-title-row">
          <MeridianProductMark variant={getStructuredMarkVariant(activeSeries.goalCategory)} size={48} />
          <div className="structured-title-block">
            <span className="sr-only">Structured Yield &amp; Protected Notes</span>
            <h1 className="structured-hero-title">{displayActiveSeries.title}</h1>
            <div className="structured-meta-bar num">
              <span>{formatCompactUsd(BigInt(activeSeries.totalPrincipalUsdcMicro))} TVL</span>
              <span aria-hidden="true">&middot;</span>
              <span>{activeSavingsPct}% netting saved</span>
              <span aria-hidden="true">&middot;</span>
              <span>{stage3.source === "gateway" ? "Devnet Live" : "Offline Sim"}</span>
            </div>
            {isDesk && (
              <p className="structured-hero-subtitle">{displayActiveSeries.subtitle}</p>
            )}
          </div>
        </div>

        <div className="structured-hero-bottom">
          <div className="structured-hero-stat-row num">
            <span className="structured-hero-stat-num">{heroYieldNum}</span>
            <span className="structured-hero-stat-suffix">{heroYieldSuffix}</span>
          </div>
          <PlainGuideRail
            triggerLabel="How this strategy works"
            headline={plainGuide.headline}
            steps={plainGuide.steps}
            note={plainGuide.note}
          />
        </div>
      </header>

      {/* 2. Even 2-Column Cockpit Grid (Left Payoff Stage & Right Sticky Ticket Start at Identical Y-Level) */}
      <div className="structured-cockpit-grid">
        <div className="structured-editorial-main">
          {/* Sculptural Payoff & Shared Perps Chart Stage (--surface-2) */}
          <PayoffOutcomeScrubber
            series={displayActiveSeries}
            pool={activePool}
            depositUsd={depositUsd}
            xrayMode={xrayMode}
            hideHeader
            assetTicker={underlyingAssetTicker}
            chartMode={chartMode}
            onChartModeChange={underlyingPerp ? setChartMode : undefined}
            liveChartSlot={
              underlyingPerp ? (
                <Suspense
                  fallback={
                    <div className="structured-live-chart-loading">
                      Loading live {underlyingPerpSymbol} chart...
                    </div>
                  }
                >
                  <LazyPerpsCandleChart
                    market={underlyingPerp}
                    allMarkets={markets}
                    defaultTimeframe="15m"
                  />
                </Suspense>
              ) : undefined
            }
            submitting={stage3.submitting}
            onObserveLazer={stage3.submitAction}
            onOpenObserveSheet={() => setObserveSheetSignal((n) => n + 1)}
          />
        </div>

        {/* Right Sticky Calm Sculptural Ticket (Exact Earn Even Top-Alignment) */}
        <div className="structured-ticket-rail">
          <StructuredNoteTicket
            series={displayActiveSeries}
            seriesSource={stage3.structured.source}
            receipt={activeReceipt}
            usdcBalanceMicro={parsedUsdcBalMicro}
            depositUsd={depositUsd}
            onChangeDepositUsd={setDepositUsd}
            rfqQuote={rfqQuote}
            activePoolId={activePool?.poolId}
            activePoolNonceEpoch={activePool?.rfqReplayNonceEpoch}
            poolCapInfo={activePoolCapInfo}
            submitting={stage3.submitting}
            xrayMode={xrayMode}
            observeSheetSignal={observeSheetSignal}
            onSubmitAction={stage3.submitAction}
            onOpenDeposit={onOpenDeposit}
          />
        </div>
      </div>

      {/* 3. Balanced Lower 2-Column Band: Structured Strategies (Left 760px) Beside Option Series (Right 360px) */}
      <div className="structured-lower-grid">
        {/* 3A. Production Curated 2-Column Strategy Discovery Card Grid (Swiss Vector Marks) */}
        <section className="structured-discovery-section" aria-label="All 14 Structured Templates">
          <div className="structured-discovery-head">
            <div className="structured-discovery-title-group">
              <h2 className="space-section-title">Structured Strategies</h2>
              <span className="label-meta num">
                {unifiedCatalogSeries.length} {unifiedCatalogSeries.length === 1 ? "template" : "templates"} · {underlyingAssetTicker}
              </span>
            </div>
            <div className="structured-goal-pills" role="tablist" aria-label="Structured product goal filter">
              {STRUCTURED_GOAL_TABS.map((tab) => {
                const isActive = goalFilter === tab.value;
                return (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    className={`structured-goal-pill ${isActive ? "is-active" : ""}`}
                    onClick={() => {
                      setGoalFilter(tab.value);
                      if (tab.value !== "all") {
                        const firstMatch = allSeries.find((s) => s.goalCategory === tab.value);
                        if (firstMatch) setSelectedSeriesId(firstMatch.seriesId);
                      }
                    }}
                  >
                    {tab.value !== "all" && (
                      <span className="structured-goal-dot" data-goal={tab.value} aria-hidden="true" />
                    )}
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="structured-card-grid">
            {visibleStrategyCards.map((s) => {
              const isSelected = s.seriesId === activeSeries.seriesId;
              const savingsPct = formatSavingsPct(s);
              const shortSub = formatStructuredSeriesSubtitle(s, false);
              return (
                <button
                  key={s.seriesId}
                  type="button"
                  className={`structured-strategy-card ${isSelected ? "is-selected" : ""}`}
                  onClick={() => handleSelectSeries(s)}
                >
                  <div className="structured-card-top">
                    <MeridianProductMark variant={getStructuredMarkVariant(s.goalCategory)} size={48} />
                    <div className="structured-card-head">
                      <div className="structured-card-badges">
                        <span className="structured-goal-badge" data-goal={s.goalCategory}>
                          <span className="structured-goal-dot" data-goal={s.goalCategory} aria-hidden="true" />
                          <span>{shortProtectionTag(s)}</span>
                        </span>
                        <span className={`structured-card-status num ${isSelected ? "is-active" : ""}`}>
                          {isSelected ? (
                            <>
                              <span className="structured-active-dot" aria-hidden="true" />
                              <span>Active</span>
                            </>
                          ) : (
                            `${s.legs.length} legs`
                          )}
                        </span>
                      </div>
                      <div className="structured-card-title">{s.title}</div>
                      <p className="structured-card-sub">{shortSub}</p>
                    </div>
                  </div>

                  <div className="structured-card-stats num">
                    <div className="structured-card-stat">
                      <span className="structured-card-stat-k">Est. Yield</span>
                      <span className="structured-card-stat-v tone-zenith">{formatSeriesApy(s)}</span>
                    </div>
                    <div className="structured-card-stat">
                      <span className="structured-card-stat-k">Netting Saved</span>
                      <span className="structured-card-stat-v">{savingsPct}%</span>
                    </div>
                    <div className="structured-card-stat">
                      <span className="structured-card-stat-k">TVL</span>
                      <span className="structured-card-stat-v">
                        {formatCompactUsd(BigInt(s.totalPrincipalUsdcMicro))}
                      </span>
                    </div>
                  </div>
                </button>
              );
            })}
          </div>

          {goalFilter === "all" && unifiedCatalogSeries.length > 4 && (
            <div className="structured-discovery-foot">
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setShowAllStrategies((v) => !v)}
              >
                {showAllStrategies
                  ? "Show top 4 strategies"
                  : `Show all ${unifiedCatalogSeries.length} strategies`}
              </button>
            </div>
          )}
        </section>

        {/* 3B. Option Series & Volatility Legs Rail Directly Beside Structured Strategies */}
        <aside
          className="structured-options-rail"
          aria-label={isXray ? "OptionSeriesState Strip" : "Options Series Strip"}
        >
          <div className="structured-options-rail-head">
            <h2 className="space-section-title">
              {isXray
                ? "Option Series (OptionSeriesState · 0x0A / 0x15 / 0x4C)"
                : "Option Series & Volatility Legs"}
            </h2>
            <p className="label-meta">
              Standalone {underlyingAssetTicker} calls, puts &amp; barriers on the same underlying market.
            </p>
            {optionStatusNotice && (
              <span className="label-meta num tone-zenith" role="status">
                {optionStatusNotice}
              </span>
            )}
          </div>

          <div className="structured-options-rail-card">
            {optionSeriesList.map((opt) => {
              const styleLabel = OPTION_STYLE_LABELS[opt.optionStyle];
              const strikeUsd = (Number(opt.strikeMicro) / 1_000_000).toFixed(0);
              const barrierUsd = (Number(opt.barrierMicro) / 1_000_000).toFixed(0);
              const heldPos = extras.optionPositions.find((p) => p.seriesId === opt.seriesId);
              const markUsd =
                opt.optionStyle === 1
                  ? Number(opt.digitalCallMarkMicro) / 1_000_000
                  : opt.optionStyle === 2
                    ? Number(opt.barrierDiPutMarkMicro || opt.putMarkMicro) / 1_000_000
                    : opt.isCall
                      ? Number(opt.callMarkMicro) / 1_000_000
                      : Number(opt.putMarkMicro) / 1_000_000;
              return (
                <div key={opt.seriesId} className="structured-option-rail-row">
                  <div className="structured-option-rail-top">
                    <div className="structured-template-title-line">
                      <span className="structured-option-rail-title">
                        {underlyingAssetTicker} ${strikeUsd} {opt.isCall ? "Call" : "Put"}
                      </span>
                      <span className="structured-option-style-pill">{styleLabel}</span>
                    </div>
                    <span className="structured-option-mark num">${markUsd.toFixed(2)}</span>
                  </div>
                  <div className="structured-option-rail-foot">
                    <span className="label-meta num">
                      {heldPos && heldPos.qtyContracts > 0 ? `Pos ${heldPos.qtyContracts}x` : "0 held"}
                      {Number(opt.barrierMicro) > 0 ? ` \u00B7 Barrier $${barrierUsd}` : ""}
                      {isDesk ? ` \u00B7 IV ${(opt.markIvBps / 100).toFixed(0)}%` : ""}
                    </span>
                    <div className="structured-option-rail-actions">
                      {isDesk && (
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => handleOpenOptionSheet(opt, "mark")}
                        >
                          <SlidersHorizontal size={12} aria-hidden="true" />
                          <span>{isXray ? "Mark / Expire (0x15)" : "Mark"}</span>
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs btn-ink structured-option-trade-btn"
                        onClick={() => handleOpenOptionSheet(opt, "trade")}
                      >
                        <span>{isXray ? "Trade / Settle (0x4C)" : "Trade"}</span>
                        <ArrowRight size={12} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </aside>
      </div>

      {/* 4. X-Ray Full-Width Protocol Telemetry & DeFi Composability Dock */}
      {isXray && (
        <section className="structured-dock" aria-label="Structured Terminal Details">
          <div className="structured-dock-bar">
            <SegmentedControl
              variant="tabs"
              size="sm"
              ariaLabel="Structured terminal tabs"
              options={[
                { value: "options" as const, label: "All 14 Templates" },
                { value: "defi" as const, label: "Borrow & Route" },
              ]}
              value={dockTab}
              onChange={setDockTab}
            />
            <span className="label-meta num">
              All {allSeries.length} Templates Live ({unifiedCatalogSeries.length} shown)
              {activeDeFiEligible
                ? activeSeries.templateKind === TEMPLATE_MBASIS_SOL
                  ? ` \u00B7 mBASIS-SOL \u00B7 ${Math.round(DEFI_COLLATERAL_LTV_MBASIS_BPS / 100)}% LTV`
                  : " \u00B7 ETN Classic SPL Eligible"
                : ""}
              {activePoolCapInfo && !activePoolCapInfo.poolUnavailableReason
                ? ` \u00B7 Pool Cap: ${formatCompactUsd(activePoolCapInfo.activeMicro, "$0")} / ${formatCompactUsd(activePoolCapInfo.capMicro, "$0")} (${formatCompactUsd(activePoolCapInfo.headroomMicro, "$0")} headroom)`
                : ""}
            </span>
          </div>

          <div className="structured-dock-panel">
            <div className="structured-catalog-dock" aria-label="All 14 Structured Strategies Table">
              <div className="hairline-list">
                {unifiedCatalogSeries.map((s) => {
                  const isSelected = s.seriesId === activeSeries.seriesId;
                  const savePct = formatSavingsPct(s);
                  return (
                    <button
                      key={s.seriesId}
                      type="button"
                      className={`hairline-row structured-template-row ${isSelected ? "is-selected" : ""}`}
                      aria-pressed={isSelected}
                      onClick={() => handleSelectSeries(s)}
                    >
                      <div className="structured-template-main">
                        <div className="structured-template-title-line">
                          <span className="structured-template-title">{s.title}</span>
                          {isDesk && <span className="mono label-meta">{s.institutionalName}</span>}
                        </div>
                      </div>
                      <div className="structured-template-metrics num">
                        <div className="structured-metric-col">
                          <span className="structured-flagship-apy tone-zenith">{formatSeriesApy(s)}</span>
                        </div>
                        <div className="structured-metric-col">
                          <span>{shortProtectionTag(s)}</span>
                        </div>
                        <div className="structured-metric-col">
                          <span>{savePct}% saved · {s.legs.length}L</span>
                        </div>
                        <div className="structured-metric-col">
                          <span>{formatCompactUsd(BigInt(s.totalPrincipalUsdcMicro))}</span>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

        {isXray && (
          <div className="structured-defi-section" aria-label="DeFi Composability Preview">
            <div className="structured-section-head">
              <div>
                <h2 className="space-section-title">Borrow &amp; Route with Your SPL Receipt</h2>
                <p className="label-meta">
                  Use your minted note receipt ({activeSeries.institutionalName}) as collateral on MERIDIAN Perps or simulate borrowing USDC on {defiProtocol}.
                </p>
              </div>
              <span className="label-meta num">
                <Layers size={14} aria-hidden="true" /> {defiAsset} {"\u00B7"}{" "}
                {(navHaircutPreview.externalLtvBps / 100).toFixed(0)}% Max LTV
              </span>
            </div>

            <div className="structured-defi-grid">
              <div className="structured-defi-controls">
                <div className="structured-defi-field">
                  <label htmlFor="defi-asset-select" className="label-meta">
                    SPL Receipt Collateral
                  </label>
                  <div className="input-box">
                    <select
                      id="defi-asset-select"
                      value={defiAsset}
                      onChange={(e) => setDefiAsset(e.target.value as BrowserDefiAssetKind)}
                    >
                      <option value="mBASIS-SOL">mBASIS-SOL (80% LTV)</option>
                      <option value="ETN">ETN Classic SPL (55% LTV)</option>
                    </select>
                  </div>
                </div>

                <div className="structured-defi-field">
                  <label htmlFor="defi-surface-select" className="label-meta">
                    Jupiter 4-Surface Route
                  </label>
                  <div className="input-box">
                    <select
                      id="defi-surface-select"
                      value={defiSurface}
                      onChange={(e) => setDefiSurface(e.target.value as JupiterSurfaceId)}
                    >
                      <option value="STRUCTURED_SERIES">Structured Series (OP-AMM)</option>
                      <option value="ORDERBOOK_SLAB">Orderbook Slab</option>
                      <option value="COMPACT_BINARY_SLAB">Compact Binary Slab</option>
                      <option value="HYPER_SIMPLEX_MARKET">Hyper-Simplex Market</option>
                    </select>
                  </div>
                </div>

                <div className="structured-defi-field">
                  <label htmlFor="defi-protocol-select" className="label-meta">
                    Lending Venue
                  </label>
                  <div className="input-box">
                    <select
                      id="defi-protocol-select"
                      value={defiProtocol}
                      onChange={(e) => setDefiProtocol(e.target.value as "Kamino" | "Marginfi")}
                    >
                      <option value="Kamino">Kamino Lend</option>
                      <option value="Marginfi">Marginfi</option>
                    </select>
                  </div>
                </div>

                <div className="structured-defi-field">
                  <label htmlFor="defi-borrow-input" className="label-meta">
                    Borrow Amount (USDC)
                  </label>
                  <div className="input-box">
                    <input
                      id="defi-borrow-input"
                      type="number"
                      min={0}
                      step={250}
                      value={defiBorrowUsd}
                      onChange={(e) => setDefiBorrowUsd(Math.max(0, Number(e.target.value) || 0))}
                    />
                    <span className="input-suffix">USDC</span>
                  </div>
                </div>
              </div>

              <div className="structured-defi-right">
                <div className="hairline-list structured-defi-readout">
                  <div className="hairline-row structured-kv-row">
                    <span className="kv-k">Jupiter Net Output / Impact</span>
                    <span className="num">
                      {formatCompactUsd(jupiterPreview.netOutMicro, "$0")} est. shares {"\u00B7"}{" "}
                      {(jupiterPreview.priceImpactBps / 100).toFixed(2)}% impact
                    </span>
                  </div>
                  <div className="hairline-row structured-kv-row">
                    <span className="kv-k">{defiProtocol} Max Borrow Capacity</span>
                    <span className="num tone-zenith">
                      {formatUsd(borrowPreview.maxBorrowCapacityMicro)}
                    </span>
                  </div>
                  <div className="hairline-row structured-kv-row">
                    <span className="kv-k">Remaining Borrow Headroom</span>
                    <span className={`num ${borrowPreview.isBorrowAllowed ? "tone-zenith" : "tone-nadir"}`}>
                      {formatUsd(borrowPreview.remainingBorrowHeadroomMicro)} (
                      {(borrowPreview.projectedLtvBps / 100).toFixed(1)}% LTV)
                    </span>
                  </div>
                  {isDesk && (
                    <div className="hairline-row structured-kv-row">
                      <span className="kv-k">
                        {isXray ? "CollateralExt (0x4B) vs External Haircut" : "Margin Credit vs External"}
                      </span>
                      <span className="num">
                        {formatUsd(navHaircutPreview.maxInternalMarginCreditMicro)} internal /{" "}
                        {(navHaircutPreview.haircutBps / 100).toFixed(0)}% ext haircut
                      </span>
                    </div>
                  )}
                </div>

                <div className="structured-defi-actions">
                  <button
                    type="button"
                    className="btn btn-sm btn-ink"
                    onClick={() =>
                      setDefiNotice(
                        borrowPreview.isBorrowAllowed
                          ? `Simulated $${defiBorrowUsd.toLocaleString("en-US")} borrow on ${defiProtocol} against ${defiAsset} (${(borrowPreview.projectedLtvBps / 100).toFixed(1)}% LTV · within cap).`
                          : `Borrow exceeds ${defiProtocol} LTV cap for ${defiAsset}. Reduce borrow amount below ${formatUsd(borrowPreview.maxBorrowCapacityMicro)}.`
                      )
                    }
                  >
                    <span>Simulate {defiProtocol} Borrow</span>
                    <ArrowRight size={14} aria-hidden="true" />
                  </button>
                  <Link href={underlyingPerpRoute} className="btn btn-sm btn-ghost">
                    <span>Use as Perps Margin</span>
                    <ArrowUpRight size={14} aria-hidden="true" />
                  </Link>
                </div>

                {defiNotice && (
                  <p className="label-meta num" role="status">
                    {defiNotice}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}
          </div>
        </section>
      )}

      {/* Solar Canary ExecutionSheet for OptionSeriesState (0x4C / 0x15) */}
      <ExecutionSheet
        open={optionSheetTarget !== null}
        onClose={() => setOptionSheetTarget(null)}
        pillar="structured"
        badge={
          isXray
            ? optionSheetAction === "trade"
              ? "0x4C TradeOrSettleOptionSeries"
              : "0x15 MarkOrExpireOptionSeries"
            : "Options Workbench"
        }
        title={
          optionSheetTarget
            ? `${optionSheetAction === "trade" ? "Trade" : "Mark"} SOL $${(
                Number(optionSheetTarget.strikeMicro) / 1_000_000
              ).toFixed(0)} ${optionSheetTarget.isCall ? "Call" : "Put"}`
            : "Option Series"
        }
        subtitle={
          optionSheetTarget
            ? `${OPTION_STYLE_LABELS[optionSheetTarget.optionStyle]} ${
                isXray ? "OptionSeriesState" : "Options Series"
              } · Instant live or offline clearinghouse simulation.`
            : undefined
        }
        footer={
          <>
            <button
              type="button"
              className="btn btn-md"
              onClick={() => setOptionSheetTarget(null)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn btn-sheet-primary"
              disabled={optionSubmitting}
              onClick={() => void handleConfirmOptionSheet()}
            >
              {optionSubmitting
                ? "Submitting..."
                : optionSheetAction === "trade"
                  ? optionTradeSide === "settle"
                    ? `Settle ${optionContracts} Contracts`
                    : `Confirm ${optionTradeSide === "buy" ? "Long" : "Short"} ${optionContracts} Contracts`
                  : "Apply Mark Update"}
            </button>
          </>
        }
      >
        {optionSheetTarget && (
          <div className="sheet-structured-details">
            {optionSheetAction === "trade" ? (
              <>
                <div className="sheet-toggle-row">
                  <button
                    type="button"
                    className={`chip chip-btn ${optionTradeSide === "buy" ? "is-active" : ""}`}
                    onClick={() => setOptionTradeSide("buy")}
                  >
                    Buy / Long
                  </button>
                  <button
                    type="button"
                    className={`chip chip-btn ${optionTradeSide === "sell" ? "is-active" : ""}`}
                    onClick={() => setOptionTradeSide("sell")}
                  >
                    Sell / Short
                  </button>
                  <button
                    type="button"
                    className={`chip chip-btn ${optionTradeSide === "settle" ? "is-active" : ""}`}
                    onClick={() => setOptionTradeSide("settle")}
                  >
                    Settle Expiry
                  </button>
                </div>
                <div className="sheet-field-group">
                  <label htmlFor="option-contracts-input" className="sheet-field-label">
                    Contracts Quantity
                  </label>
                  <input
                    id="option-contracts-input"
                    type="number"
                    min={1}
                    max={1000}
                    className="sheet-input num"
                    value={optionContracts}
                    onChange={(e) => setOptionContracts(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>
                <div className="sheet-ledger">
                  <div className="sheet-ledger-row">
                    <span>Option Style</span>
                    <strong>{OPTION_STYLE_LABELS[optionSheetTarget.optionStyle]}</strong>
                  </div>
                  <div className="sheet-ledger-row">
                    <span>Current Mark IV</span>
                    <strong className="num">{(optionSheetTarget.markIvBps / 100).toFixed(1)}%</strong>
                  </div>
                  {optionSheetValuation && (
                    <div className="sheet-ledger-row">
                      <span>{optionTradeSide === "settle" ? "Spot Intrinsic Payoff" : "Fair Series Mark"}</span>
                      <strong className="num">
                        $
                        {(
                          (optionTradeSide === "settle"
                            ? optionSheetValuation.expiryPayoffUsd
                            : optionSheetValuation.activeMarkUsd) * Math.max(1, optionContracts)
                        ).toFixed(2)}
                      </strong>
                    </div>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="sheet-field-group">
                  <label htmlFor="option-spot-input" className="sheet-field-label">
                    Pyth Lazer Spot Reference (USD)
                  </label>
                  <input
                    id="option-spot-input"
                    type="number"
                    min={1}
                    step={0.5}
                    className="sheet-input num"
                    value={optionSpotOverrideUsd}
                    onChange={(e) => setOptionSpotOverrideUsd(Math.max(1, Number(e.target.value) || 1))}
                  />
                </div>
                <div className="sheet-field-group">
                  <label htmlFor="option-iv-input" className="sheet-field-label">
                    SVI Mark Implied Vol (%)
                  </label>
                  <input
                    id="option-iv-input"
                    type="number"
                    min={5}
                    max={300}
                    step={0.5}
                    className="sheet-input num"
                    value={optionMarkIvPct}
                    onChange={(e) => setOptionMarkIvPct(Math.max(5, Number(e.target.value) || 5))}
                  />
                </div>
                {optionSheetValuation && (
                  <div className="sheet-ledger">
                    <div className="sheet-ledger-row">
                      <span>Re-marked Option Fair Value</span>
                      <strong className="num">${optionSheetValuation.activeMarkUsd.toFixed(2)}</strong>
                    </div>
                    <div className="sheet-ledger-row">
                      <span>Simulated Expiry Payoff</span>
                      <strong className="num">${optionSheetValuation.expiryPayoffUsd.toFixed(2)}</strong>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </ExecutionSheet>
    </main>
  );
};

export default StructuredPage;
