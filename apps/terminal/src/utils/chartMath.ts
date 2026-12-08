import type { UserRestingOrderDto } from "@meridian/sdk/api-types";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../engine/apiTypes";
import {
  enforceCandleInvariants,
  normalCdfDisplay,
  type CanvasCandle,
} from "../engine/telemetryStore";
import { q64MicroToUsd } from "./numFormat";

export type TimeframeKey = "1m" | "5m" | "15m" | "1h" | "4h" | "1d" | "1w";

export const TIMEFRAME_KEYS: readonly TimeframeKey[] = [
  "1m",
  "5m",
  "15m",
  "1h",
  "4h",
  "1d",
  "1w",
];

export const TIMEFRAME_LABELS: Readonly<Record<TimeframeKey, string>> = {
  "1m": "1m",
  "5m": "5m",
  "15m": "15m",
  "1h": "1h",
  "4h": "4h",
  "1d": "1D",
  "1w": "1W",
};

export interface RepriceDraft {
  order: UserRestingOrderDto;
  fromPriceMicro: bigint;
  toPriceMicro: bigint;
  newTickIdx: number;
}

export interface ProvenanceInfo {
  label: string;
  isSimulated: boolean;
  isStitched: boolean;
}

export const TIMEFRAME_SECONDS: Readonly<Record<TimeframeKey, number>> = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3_600,
  "4h": 14_400,
  "1d": 86_400,
  "1w": 604_800,
};

export function isIntradayTimeframe(tf: TimeframeKey): boolean {
  return tf !== "1d" && tf !== "1w";
}

export function timeframeBucketStartSec(tsS: number, timeframe: TimeframeKey): number {
  const bucketSec = TIMEFRAME_SECONDS[timeframe];
  if (timeframe === "1w") {
    // Align weekly candles to Monday 00:00 UTC (matches Gate.io 7d candles)
    const weekOffsetSec = 345_600;
    return Math.floor((tsS - weekOffsetSec) / bucketSec) * bucketSec + weekOffsetSec;
  }
  return Math.floor(tsS / bucketSec) * bucketSec;
}

/**
 * Pure price-snapping helper for safe draft order repricing (`[0x10, 0x30]`).
 * - Binary markets snap to `tickUnit` (micro-USDC) and emit canonical bps (`100..9900`) for `newTickIdx`.
 * - Perp markets snap to `tickUnit` and emit global tick index (`snappedMicro / tickUnit`).
 * Returns `null` when snapped price equals the order's current price (no-op drag).
 */
export function snapRepriceOrder(
  order: UserRestingOrderDto,
  targetValDisplay: number,
  tickUnit: number,
  isBinary: boolean
): RepriceDraft | null {
  if (!Number.isFinite(targetValDisplay) || targetValDisplay <= 0) {
    return null;
  }
  const clampedVal = isBinary
    ? Math.max(0.01, Math.min(0.99, targetValDisplay))
    : Math.max(0.01, targetValDisplay);
  const rawMicro = BigInt(Math.round(clampedVal * 1_000_000));
  const tickB = BigInt(Math.max(1, tickUnit));
  const snappedSteps = Math.max(1, Number((rawMicro + tickB / 2n) / tickB));
  let snappedMicro = BigInt(snappedSteps) * tickB;
  let newTickIdx: number;

  if (isBinary) {
    // Binary resting ticks are always canonical bps (1 bps = 100 micro-USDC), clamped to [100, 9900] bps
    const bps = Math.max(100, Math.min(9_900, Number(snappedMicro / 100n)));
    newTickIdx = bps;
    snappedMicro = BigInt(bps) * 100n;
  } else {
    newTickIdx = snappedSteps;
  }

  const fromPriceMicro = BigInt(order.priceMicroUsdc);
  if (snappedMicro === fromPriceMicro) {
    return null;
  }

  return {
    order,
    fromPriceMicro,
    toPriceMicro: snappedMicro,
    newTickIdx,
  };
}

/**
 * Pure client-side OHLCV timeframe aggregator preserving strict OHLC invariants,
 * strictly ascending timestamps (safe for `lightweight-charts`), and candle source
 * provenance (`pyth-benchmarks` / `meridian-svm` / `simulated-offline`).
 */
export function aggregateCandles(
  candles: readonly CanvasCandle[],
  timeframe: TimeframeKey
): CanvasCandle[] {
  if (candles.length === 0) return [];

  let sortedNeeded = false;
  for (let i = 1; i < candles.length; i += 1) {
    if (candles[i]!.tsS < candles[i - 1]!.tsS) {
      sortedNeeded = true;
      break;
    }
  }
  const ordered = sortedNeeded ? [...candles].sort((a, b) => a.tsS - b.tsS) : candles;

  const out: CanvasCandle[] = [];
  let prevBucketTs = -1;
  for (const raw of ordered) {
    const c = enforceCandleInvariants(raw);
    if (c.close <= 0 || !Number.isFinite(c.tsS) || c.tsS <= 0) continue;
    const bTs = timeframeBucketStartSec(c.tsS, timeframe);
    const prev = out[out.length - 1];
    // Never merge a live SVM candle into a historical simulated/pyth bucket across the seam,
    // while keeping all subsequent live ticks in the same timeframe bucket aggregated together.
    const crossSeam =
      prev !== undefined &&
      prev.source !== c.source &&
      (c.source === "meridian-svm" || prev.source === "meridian-svm");
    if (prev && prevBucketTs === bTs && !crossSeam) {
      prev.high = Math.max(prev.high, c.high, prev.open, c.close);
      prev.low = Math.min(prev.low, c.low, prev.open, c.close);
      prev.close = c.close;
      prev.volume += c.volume;
      prev.ema = c.ema;
    } else {
      const displayTs = prev && bTs <= prev.tsS ? Math.max(c.tsS, prev.tsS + 1) : bTs;
      out.push({
        tsS: displayTs,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
        volume: c.volume,
        ema: c.ema,
        source: c.source,
      });
      prevBucketTs = bTs;
    }
  }

  if (timeframe === "1m" && out.length < 2 && ordered.length >= 2) {
    const strict: CanvasCandle[] = [];
    for (const raw of ordered) {
      const c = enforceCandleInvariants(raw);
      if (c.close <= 0 || !Number.isFinite(c.tsS) || c.tsS <= 0) continue;
      const prev = strict[strict.length - 1];
      if (prev && c.tsS <= prev.tsS) {
        strict.push({ ...c, tsS: prev.tsS + 1 });
      } else {
        strict.push(c);
      }
    }
    return strict;
  }

  return out;
}

/**
 * Derive honest candle provenance badge text from the live candle array.
 */
export function resolveProvenanceInfo(
  candles: readonly CanvasCandle[],
  slot: number,
  liveSeamSlot?: number
): ProvenanceInfo {
  if (candles.length < 2) {
    const s = liveSeamSlot ?? slot;
    return {
      label: `Live from slot ${s.toLocaleString("en-US")} \u00B7 collecting ticks`,
      isSimulated: false,
      isStitched: false,
    };
  }
  let hasPyth = false;
  let hasLive = false;
  let hasSimulated = false;
  for (const c of candles) {
    if (c.source === "pyth-benchmarks") hasPyth = true;
    else if (c.source === "simulated-offline") hasSimulated = true;
    else if (c.source === "meridian-svm") hasLive = true;
  }
  if (hasPyth && hasLive) {
    return { label: "Pyth Benchmarks \u00B7 Live SVM", isSimulated: false, isStitched: true };
  }
  if (hasPyth) {
    return { label: "Pyth Benchmarks", isSimulated: false, isStitched: false };
  }
  if (hasSimulated) {
    return { label: "Simulated (offline)", isSimulated: true, isStitched: hasLive };
  }
  return { label: "Meridian SVM \u00B7 Live", isSimulated: false, isStitched: false };
}

export type ScoreZFn = (
  spotMicro: bigint,
  strikeMicro: bigint,
  comparisonOp: number,
  sigmaBps: number,
  tauRemS: bigint
) => bigint;

/**
 * Evaluate net cross-margined portfolio PnL (USD) across same-group perpetual and
 * binary outcome positions at a hypothetical underlying spot price.
 */
export function computePortfolioPnlAtSpot(params: {
  spotUsd: number;
  baseSpotUsd: number;
  activeMarket: ExtendedMarketDto | null;
  allMarkets: readonly ExtendedMarketDto[];
  margin: ExtendedMarginResponse | null;
  scoreFn?: ScoreZFn | null;
  nowTsS?: number;
}): { pnlUsd: number; strikesUsd: number[]; hasGroupPositions: boolean } {
  const {
    spotUsd,
    baseSpotUsd,
    activeMarket,
    allMarkets,
    margin,
    scoreFn = null,
    nowTsS = Math.floor(Date.now() / 1000),
  } = params;

  if (!margin || !activeMarket || !Number.isFinite(baseSpotUsd) || baseSpotUsd <= 0) {
    return { pnlUsd: 0, strikesUsd: [], hasGroupPositions: false };
  }

  const groupId = activeMarket.riskGroupId;
  let pnlUsd = 0;
  let hasGroupPositions = false;
  const strikesUsd: number[] = [];

  for (const p of margin.perpPositions ?? []) {
    if (p.riskGroupId !== groupId) continue;
    const lots = Number(p.baseLots || "0");
    if (lots === 0) continue;
    hasGroupPositions = true;
    const cachedMark = q64MicroToUsd(BigInt(p.cachedMarkPriceQ64 || "0"));
    const mktMark = cachedMark > 0 ? cachedMark : baseSpotUsd;
    const scaledPx = mktMark * (spotUsd / baseSpotUsd);
    pnlUsd += lots * (scaledPx - mktMark);
  }

  for (const o of margin.outcomePositions ?? []) {
    if (o.riskGroupId !== groupId) continue;
    const yesLots = Number(o.yesLots || "0");
    const noLots = Number(o.noLots || "0");
    if (yesLots === 0 && noLots === 0) continue;
    hasGroupPositions = true;
    const oMkt = allMarkets.find((m) => m.marketId === o.marketId);
    const strikeMicro = oMkt ? BigInt(oMkt.parametricStrikeQ64 || "0") >> 64n : 0n;
    const strikeUsd = Number(strikeMicro) / 1_000_000;
    if (strikeUsd > 0 && !strikesUsd.includes(strikeUsd)) {
      strikesUsd.push(strikeUsd);
    }
    const curProb = (o.cachedMarkProbBps || 5_000) / 10_000;
    let shockedProb = curProb;
    if (strikeMicro > 0n && oMkt && scoreFn) {
      const tauRem = BigInt(Math.max(60, (oMkt.expiryTsS || o.expiryTsS || 0) - nowTsS));
      const sigmaBps = oMkt.orPmAmm?.sigmaBps || oMkt.impliedVolBps || 8_000;
      const zQ64 = scoreFn(
        BigInt(Math.max(1, Math.round(spotUsd * 1_000_000))),
        strikeMicro,
        oMkt.comparisonOp ?? 0,
        sigmaBps,
        tauRem
      );
      const zOff = oMkt.orPmAmm?.zOffsetQ64
        ? q64ToDisplayNumber(BigInt(oMkt.orPmAmm.zOffsetQ64), 10_000n)
        : 0;
      shockedProb = normalCdfDisplay(q64ToDisplayNumber(zQ64, 10_000n) + zOff);
    } else if (strikeUsd > 0) {
      // Smooth local log-moneyness fallback before async SDK math loads (respects comparisonOp)
      const sigma = ((oMkt?.orPmAmm?.sigmaBps || oMkt?.impliedVolBps || 8_000) / 10_000) * 0.12;
      const zRaw = Math.log(Math.max(0.01, spotUsd) / strikeUsd) / Math.max(0.05, sigma);
      const zApprox = (oMkt?.comparisonOp ?? 0) === 1 ? -zRaw : zRaw;
      shockedProb = normalCdfDisplay(zApprox);
    }

    if (o.leverageMode === 1) {
      const floorP = (o.collarFloorBps || 0) / 10_000;
      pnlUsd += yesLots * (Math.max(0, shockedProb - floorP) - Math.max(0, curProb - floorP));
    } else {
      pnlUsd += yesLots * (shockedProb - curProb) + noLots * (curProb - shockedProb);
    }
  }

  return { pnlUsd, strikesUsd, hasGroupPositions };
}

/**
 * Format compact volume or lot counts (`1.2M`, `14.5K`, `820`).
 */
export function formatCompactVol(v: number): string {
  if (!Number.isFinite(v) || v < 0) return "0";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return Math.round(v).toLocaleString("en-US");
}

let rgbaProbeCtx: CanvasRenderingContext2D | null = null;
const rgbaCache = new Map<string, [number, number, number]>();

/**
 * Convert an sRGB `rgb(...)` / `rgba(...)` or CSS color token to `rgba(r, g, b, alpha)`
 * without any hex literals.
 */
export function toRgba(cssColor: string, alpha: number): string {
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  const cached = rgbaCache.get(cssColor);
  if (cached) {
    return `rgba(${cached[0]}, ${cached[1]}, ${cached[2]}, ${clampedAlpha})`;
  }
  const rgbMatch = cssColor.match(/^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (rgbMatch) {
    const tuple: [number, number, number] = [
      Number(rgbMatch[1]),
      Number(rgbMatch[2]),
      Number(rgbMatch[3]),
    ];
    rgbaCache.set(cssColor, tuple);
    return `rgba(${tuple[0]}, ${tuple[1]}, ${tuple[2]}, ${clampedAlpha})`;
  }
  if (typeof document !== "undefined") {
    if (!rgbaProbeCtx) {
      const c = document.createElement("canvas");
      c.width = 1;
      c.height = 1;
      rgbaProbeCtx = c.getContext("2d", { willReadFrequently: true });
    }
    if (rgbaProbeCtx) {
      rgbaProbeCtx.clearRect(0, 0, 1, 1);
      rgbaProbeCtx.fillStyle = cssColor;
      rgbaProbeCtx.fillRect(0, 0, 1, 1);
      const data = rgbaProbeCtx.getImageData(0, 0, 1, 1).data;
      const tuple: [number, number, number] = [data[0] ?? 160, data[1] ?? 180, data[2] ?? 200];
      rgbaCache.set(cssColor, tuple);
      return `rgba(${tuple[0]}, ${tuple[1]}, ${tuple[2]}, ${clampedAlpha})`;
    }
  }
  return cssColor;
}

export function clearRgbaCache(): void {
  rgbaCache.clear();
}
