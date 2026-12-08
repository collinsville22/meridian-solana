import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import "./predictV45.css";
import {
  AreaSeries,
  ColorType,
  CrosshairMode,
  LineSeries,
  LineStyle,
  LineType,
  TickMarkType,
  createChart,
  type AutoscaleInfo,
  type IChartApi,
  type ISeriesApi,
  type LineData,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import {
  telemetryStore,
  type CanvasBookLevel,
  type CanvasCandle,
  type SessionTick,
} from "../../engine/telemetryStore";
import {
  observeCanvasThemeChanges,
  readCanvasTheme,
  type CanvasTheme,
} from "../../utils/canvasTheme";
import { ProbabilityConePrimitive, withColorAlpha } from "./ProbabilityConePrimitive";

export type PredictTimeframe = "1H" | "6H" | "1D" | "ALL";

export interface PredictProbabilityChartProps {
  /** Primary active Predict market (binary or active outcome inside a Simplex cluster). */
  market: ExtendedMarketDto;
  /** Optional sorted sibling markets when viewing a multi-outcome Simplex cluster. */
  clusterMarkets?: readonly ExtendedMarketDto[];
  /** Optional controlled height (strictly clamped >= 400px, defaults to 420px). */
  height?: number;
}

const TIMEFRAME_WINDOWS_SEC: Readonly<Record<PredictTimeframe, number | null>> = {
  "1H": 3_600,
  "6H": 21_600,
  "1D": 86_400,
  ALL: null,
};

const TIMEFRAMES: readonly PredictTimeframe[] = ["1H", "6H", "1D", "ALL"];

const CONSTELLATION_DOT_CLASSES = [
  "cluster-dot-o1",
  "cluster-dot-o2",
  "cluster-dot-o3",
] as const;

function safeBigIntLocal(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function marketProbPct(m: ExtendedMarketDto): number {
  const snap = telemetryStore.getMarketSnapshot(m.marketId);
  if (snap && Number.isFinite(snap.markDisplay) && snap.markDisplay > 0) {
    const raw = snap.markDisplay <= 1.05 ? snap.markDisplay * 100 : snap.markDisplay;
    return Math.max(0.1, Math.min(99.9, raw));
  }
  const p = q64ToDisplayNumber(safeBigIntLocal(m.markPriceQ64), 10_000n) * 100;
  return Number.isFinite(p) && p > 0 ? Math.max(0.1, Math.min(99.9, p)) : 50;
}

function extractOutcomeShortLabel(m: ExtendedMarketDto, idx: number): string {
  const rawTitle = (m.title || "").trim();
  const colonIdx = rawTitle.indexOf(":");
  if (colonIdx > 0 && colonIdx < rawTitle.length - 2) {
    return rawTitle.slice(colonIdx + 1).trim();
  }
  const dashIdx = rawTitle.indexOf(" \u2014 ");
  if (dashIdx > 0 && dashIdx < rawTitle.length - 3) {
    return rawTitle.slice(dashIdx + 3).trim();
  }
  return m.symbol || `Outcome ${idx + 1}`;
}

/**
 * Auto-frame probability Y-axis strictly within `[0, 100]` using:
 * `[max(0, min - max(4, 0.35 * span)), min(100, max + max(4, 0.35 * span))]`
 * so calm probabilities never collapse into a dead flat line.
 */
export function computeAutoFramedProbabilityRange(
  minVal: number,
  maxVal: number
): { minValue: number; maxValue: number } {
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal)) {
    return { minValue: 0, maxValue: 100 };
  }
  const lo = Math.min(minVal, maxVal);
  const hi = Math.max(minVal, maxVal);
  const span = Math.max(0, hi - lo);
  const pad = Math.max(4, 0.35 * span);
  return {
    minValue: Math.max(0, Number((lo - pad).toFixed(2))),
    maxValue: Math.min(100, Number((hi + pad).toFixed(2))),
  };
}

function normalizeProbPointValue(raw: number): number {
  if (!Number.isFinite(raw)) return 50;
  const pct = raw <= 1.05 ? raw * 100 : raw;
  return Math.max(0.1, Math.min(99.9, Number(pct.toFixed(2))));
}

function dedupeAscendingPoints(points: LineData<Time>[]): LineData<Time>[] {
  points.sort((a, b) => Number(a.time) - Number(b.time));
  const out: LineData<Time>[] = [];
  for (const pt of points) {
    const prev = out[out.length - 1];
    if (prev && Number(prev.time) === Number(pt.time)) {
      prev.value = pt.value;
    } else {
      out.push(pt);
    }
  }
  return out;
}

function buildSeriesDataForMarket(
  market: ExtendedMarketDto,
  timeframe: PredictTimeframe
): LineData<Time>[] {
  const snap = telemetryStore.getMarketSnapshot(market.marketId);
  const nowSec = Math.floor(Date.now() / 1000);
  const windowSec = TIMEFRAME_WINDOWS_SEC[timeframe];
  const cutoffSec = windowSec !== null ? nowSec - windowSec : 0;

  const rawPoints: LineData<Time>[] = [];

  const candles: readonly CanvasCandle[] = snap?.candles ?? [];
  if (candles.length > 0) {
    for (const c of candles) {
      if (!Number.isFinite(c.tsS) || c.tsS <= 0 || !Number.isFinite(c.close) || c.close <= 0) {
        continue;
      }
      rawPoints.push({
        time: Math.floor(c.tsS) as UTCTimestamp,
        value: normalizeProbPointValue(c.close),
      });
    }
  }

  const ticks: readonly SessionTick[] = snap?.sessionTicks ?? [];
  if (ticks.length > 0 && rawPoints.length < 3) {
    for (const t of ticks) {
      if (!Number.isFinite(t.tsMs) || t.tsMs <= 0 || !Number.isFinite(t.mark) || t.mark <= 0) {
        continue;
      }
      rawPoints.push({
        time: Math.floor(t.tsMs / 1000) as UTCTimestamp,
        value: normalizeProbPointValue(t.mark),
      });
    }
  }

  if (rawPoints.length < 2) {
    const spark = snap?.sparkline ?? market.sparkline ?? [];
    const currentPct = marketProbPct(market);
    if (spark.length >= 2) {
      const spanSec = windowSec ?? 21_600;
      const stepSec = Math.max(60, Math.floor(spanSec / (spark.length - 1)));
      const startSec = nowSec - stepSec * (spark.length - 1);
      for (let i = 0; i < spark.length; i += 1) {
        const isLast = i === spark.length - 1;
        rawPoints.push({
          time: (startSec + i * stepSec) as UTCTimestamp,
          value: isLast ? Number(currentPct.toFixed(2)) : normalizeProbPointValue(spark[i]!),
        });
      }
    } else {
      rawPoints.push(
        { time: (nowSec - 1_800) as UTCTimestamp, value: currentPct },
        { time: nowSec as UTCTimestamp, value: currentPct }
      );
    }
  }

  const sorted = dedupeAscendingPoints(rawPoints);
  if (cutoffSec <= 0) {
    return sorted;
  }

  const inWindow = sorted.filter((pt) => Number(pt.time) >= cutoffSec);
  if (inWindow.length >= 2) {
    return inWindow;
  }
  return sorted.slice(Math.max(0, sorted.length - 24));
}

function getConstellationColor(theme: CanvasTheme, idx: number): string {
  if (idx === 0) return theme.o1;
  if (idx === 1) return theme.o2;
  if (idx === 2) return theme.o3;
  return theme.o4;
}

export function formatProbabilityAxisLabel(price: number): string {
  if (!Number.isFinite(price) || price < -0.01 || price > 100.01) return "";
  const clamped = Math.max(0, Math.min(100, price));
  const rounded = Math.round(clamped);
  if (Math.abs(clamped - rounded) < 0.05) {
    return `${rounded}%`;
  }
  return `${clamped.toFixed(1)}%`;
}

export function formatChartTickMark(
  time: Time,
  tickMarkType: TickMarkType,
  locale: string
): string | null {
  if (typeof time !== "number" || !Number.isFinite(time)) return null;
  const dt = new Date(time * 1000);
  const loc = locale || "en-US";
  if (tickMarkType === TickMarkType.Year) {
    return dt.toLocaleDateString(loc, { year: "numeric", timeZone: "UTC" });
  }
  if (tickMarkType === TickMarkType.Month) {
    return dt.toLocaleDateString(loc, { month: "short", timeZone: "UTC" });
  }
  if (tickMarkType === TickMarkType.Time || tickMarkType === TickMarkType.TimeWithSeconds) {
    return dt.toLocaleTimeString(loc, {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
      timeZone: "UTC",
    });
  }
  return dt.toLocaleDateString(loc, {
    month: "short",
    day: "2-digit",
    timeZone: "UTC",
  });
}

export function getQuietHorzGridColor(theme: CanvasTheme): string {
  if (theme.time === "midnight") {
    return withColorAlpha(theme.line1, 0.06);
  }
  return withColorAlpha(theme.line2, 0.36);
}

function getChartBackgroundColor(theme: CanvasTheme): string {
  return theme.time === "noon" ? theme.surface2 : theme.surface1;
}

/**
 * MERIDIAN V3 Predict Probability Chart (`height >= 420px`) powered by `lightweight-charts@^5.3.0`.
 * - Single binary: `AreaSeries` in `--zenith` with auto-framed Y-axis.
 * - Multi-outcome Cluster: 3 Constellation `LineSeries` (`--o1`, `--o2`, `--o3` dashed) with direct end labels.
 * - Optional OFF-by-default `Prob Cone` (`ProbabilityConePrimitive`) and `Transit` expiry meridian.
 */
export const PredictProbabilityChart: React.FC<PredictProbabilityChartProps> = ({
  market,
  clusterMarkets,
  height = 436,
}) => {
  const safeHeight = Math.max(428, Math.round(height));
  const isCluster = Boolean(clusterMarkets && clusterMarkets.length > 1);

  const orderedCluster = useMemo(() => {
    if (!clusterMarkets || clusterMarkets.length <= 1) return [];
    return [...clusterMarkets].sort(
      (a, b) => (a.simplex?.outcomeIdx ?? 0) - (b.simplex?.outcomeIdx ?? 0)
    );
  }, [clusterMarkets]);

  // Stable key so switching active outcome within the same cluster updates styles/cone without tearing down the chart
  const chartScopeKey = isCluster
    ? `cluster-${orderedCluster.map((m) => m.marketId).join(",")}`
    : `binary-${market.marketId}`;

  const activeClusterIdx = useMemo(() => {
    if (!isCluster) return 0;
    const idx = orderedCluster.findIndex((m) => m.marketId === market.marketId);
    return idx >= 0 ? idx : 0;
  }, [isCluster, orderedCluster, market.marketId]);

  const [timeframe, setTimeframe] = useState<PredictTimeframe>("1D");
  const [showCone, setShowCone] = useState<boolean>(false);
  const [showTransit, setShowTransit] = useState<boolean>(false);
  const [showDepth, setShowDepth] = useState<boolean>(false);
  const [depthEpoch, setDepthEpoch] = useState<number>(0);
  const lastDepthFlushRef = useRef<number>(0);
  const probConeId = useId();

  const hostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const binarySeriesRef = useRef<ISeriesApi<"Area", Time> | null>(null);
  const clusterSeriesRef = useRef<Array<{ marketId: number; series: ISeriesApi<"Line", Time> }>>([]);
  const primitiveRef = useRef<ProbabilityConePrimitive | null>(null);

  const timeframeRef = useRef<PredictTimeframe>(timeframe);
  timeframeRef.current = timeframe;
  const showConeRef = useRef<boolean>(showCone);
  showConeRef.current = showCone;
  const showTransitRef = useRef<boolean>(showTransit);
  showTransitRef.current = showTransit;

  const marketRef = useRef<ExtendedMarketDto>(market);
  marketRef.current = market;
  const clusterRef = useRef<readonly ExtendedMarketDto[]>(orderedCluster);
  clusterRef.current = orderedCluster;
  const activeClusterIdxRef = useRef<number>(activeClusterIdx);
  activeClusterIdxRef.current = activeClusterIdx;
  const lastFittedTfRef = useRef<PredictTimeframe>(timeframe);
  const lastFittedConeRef = useRef<boolean>(showCone);

  // Mount Lightweight Chart & subscribe to live telemetry + Noon/Midnight theme changes
  useEffect(() => {
    const container = hostRef.current;
    if (
      !container ||
      typeof window === "undefined" ||
      typeof container.getBoundingClientRect !== "function" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }

    const initialTheme = readCanvasTheme();
    const initialWidth = Math.max(300, Math.floor(container.clientWidth || 720));

    const chart = createChart(container, {
      width: initialWidth,
      height: safeHeight,
      layout: {
        attributionLogo: true,
        background: { type: ColorType.Solid, color: getChartBackgroundColor(initialTheme) },
        textColor: initialTheme.fg3,
        fontFamily: initialTheme.fontSans,
        fontSize: 12,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: getQuietHorzGridColor(initialTheme), style: LineStyle.Dotted },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: {
          color: initialTheme.noonFocus,
          width: 1,
          style: LineStyle.Solid,
          labelBackgroundColor:
            initialTheme.time === "midnight" ? initialTheme.surface3 : initialTheme.noonFocus,
        },
        horzLine: {
          color: initialTheme.line2,
          width: 1,
          style: LineStyle.Dashed,
          labelBackgroundColor: initialTheme.surfaceWell,
        },
      },
      rightPriceScale: {
        borderVisible: false,
        ticksVisible: false,
        entireTextOnly: true,
        scaleMargins: { top: 0.18, bottom: 0.14 },
      },
      timeScale: {
        borderVisible: false,
        ticksVisible: false,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: showConeRef.current ? 18 : 2,
        tickMarkFormatter: formatChartTickMark,
      },
      handleScroll: { mouseWheel: true, pressedMouseMove: true, horzTouchDrag: true, vertTouchDrag: false },
      handleScale: { axisPressedMouseMove: true, mouseWheel: true, pinch: true },
    });

    chartRef.current = chart;
    binarySeriesRef.current = null;
    clusterSeriesRef.current = [];

    const autoscaleProvider = (
      original: () => AutoscaleInfo | null
    ): AutoscaleInfo | null => {
      const base = original();
      if (!base || !base.priceRange) {
        return { priceRange: { minValue: 0, maxValue: 100 } };
      }
      const framed = computeAutoFramedProbabilityRange(
        base.priceRange.minValue,
        base.priceRange.maxValue
      );
      return {
        ...base,
        priceRange: framed,
      };
    };

    const percentPriceFormat = {
      type: "custom" as const,
      minMove: 0.1,
      formatter: formatProbabilityAxisLabel,
    };

    let primaryAttachTarget: ISeriesApi<"Area", Time> | ISeriesApi<"Line", Time> | null = null;

    if (isCluster) {
      const list = clusterRef.current;
      const created: Array<{ marketId: number; series: ISeriesApi<"Line", Time> }> = [];
      list.forEach((m, idx) => {
        const lineColor = getConstellationColor(initialTheme, idx);
        const s = chart.addSeries(LineSeries, {
          color: lineColor,
          lineWidth: m.marketId === marketRef.current.marketId ? 3 : 2,
          lineStyle: idx === 2 ? LineStyle.Dashed : LineStyle.Solid,
          priceLineVisible: false,
          lastValueVisible: true,
          title: extractOutcomeShortLabel(m, idx),
          priceFormat: percentPriceFormat,
          autoscaleInfoProvider: autoscaleProvider,
        });
        created.push({ marketId: m.marketId, series: s });
        if (idx === 0) primaryAttachTarget = s;
      });
      clusterSeriesRef.current = created;
    } else {
      const s = chart.addSeries(AreaSeries, {
        lineColor: initialTheme.zenith,
        topColor: withColorAlpha(initialTheme.zenith, 0.22),
        bottomColor: withColorAlpha(initialTheme.zenith, 0.0),
        lineWidth: 2,
        lineType: LineType.Curved,
        crosshairMarkerVisible: true,
        crosshairMarkerRadius: 4,
        priceLineVisible: false,
        lastValueVisible: true,
        priceFormat: percentPriceFormat,
        autoscaleInfoProvider: autoscaleProvider,
      });
      binarySeriesRef.current = s;
      primaryAttachTarget = s;
    }

    const snap = telemetryStore.getMarketSnapshot(marketRef.current.marketId);
    const initProbPct = marketProbPct(marketRef.current);
    const primitive = new ProbabilityConePrimitive({
      showCone: showConeRef.current,
      showTransit: showTransitRef.current,
      conePoints: snap?.conePoints ?? [],
      lastTimeSec: Math.floor(Date.now() / 1000),
      lastProbPct: initProbPct,
      scoreZ: snap?.ammScoreZ ?? q64ToDisplayNumber(safeBigIntLocal(marketRef.current.ammScoreZQ64), 10_000n),
      impliedVolBps: marketRef.current.orPmAmm?.sigmaBps ?? marketRef.current.impliedVolBps ?? 6_500,
      expiryTsS: marketRef.current.expiryTsS,
      isCluster,
      clusterOutcomeIdx: activeClusterIdxRef.current,
      theme: initialTheme,
    });
    primitiveRef.current = primitive;
    if (primaryAttachTarget) {
      primaryAttachTarget.attachPrimitive(primitive);
    }

    const syncSeriesData = (fit = false) => {
      const tf = timeframeRef.current;
      const curMarket = marketRef.current;
      if (isCluster) {
        const list = clusterRef.current;
        let lastTs = Math.floor(Date.now() / 1000);
        let lastVal = marketProbPct(curMarket);
        for (const entry of clusterSeriesRef.current) {
          const item = list.find((m) => m.marketId === entry.marketId);
          if (!item) continue;
          const pts = buildSeriesDataForMarket(item, tf);
          entry.series.setData(pts);
          if (item.marketId === curMarket.marketId && pts.length > 0) {
            const tail = pts[pts.length - 1]!;
            lastTs = Number(tail.time);
            lastVal = tail.value;
          }
        }
        const curSnap = telemetryStore.getMarketSnapshot(curMarket.marketId);
        primitive.setState({
          showCone: showConeRef.current,
          showTransit: showTransitRef.current,
          conePoints: curSnap?.conePoints ?? [],
          lastTimeSec: lastTs,
          lastProbPct: lastVal,
          scoreZ: curSnap?.ammScoreZ ?? q64ToDisplayNumber(safeBigIntLocal(curMarket.ammScoreZQ64), 10_000n),
          impliedVolBps: curMarket.orPmAmm?.sigmaBps ?? curMarket.impliedVolBps ?? 6_500,
          expiryTsS: curMarket.expiryTsS,
          isCluster: true,
          clusterOutcomeIdx: activeClusterIdxRef.current,
        });
      } else if (binarySeriesRef.current) {
        const pts = buildSeriesDataForMarket(curMarket, tf);
        binarySeriesRef.current.setData(pts);
        const tail = pts[pts.length - 1];
        const curSnap = telemetryStore.getMarketSnapshot(curMarket.marketId);
        primitive.setState({
          showCone: showConeRef.current,
          showTransit: showTransitRef.current,
          conePoints: curSnap?.conePoints ?? [],
          lastTimeSec: tail ? Number(tail.time) : Math.floor(Date.now() / 1000),
          lastProbPct: tail ? tail.value : marketProbPct(curMarket),
          scoreZ: curSnap?.ammScoreZ ?? q64ToDisplayNumber(safeBigIntLocal(curMarket.ammScoreZQ64), 10_000n),
          impliedVolBps: curMarket.orPmAmm?.sigmaBps ?? curMarket.impliedVolBps ?? 6_500,
          expiryTsS: curMarket.expiryTsS,
          isCluster: false,
        });
      }
      if (fit) {
        chart.timeScale().fitContent();
      }
    };

    const applyTheme = (t: CanvasTheme) => {
      chart.applyOptions({
        layout: {
          attributionLogo: true,
          background: { type: ColorType.Solid, color: getChartBackgroundColor(t) },
          textColor: t.fg3,
          fontFamily: t.fontSans,
        },
        grid: {
          vertLines: { visible: false },
          horzLines: { color: getQuietHorzGridColor(t), style: LineStyle.Dotted },
        },
        crosshair: {
          vertLine: {
            color: t.noonFocus,
            labelBackgroundColor: t.time === "midnight" ? t.surface3 : t.noonFocus,
          },
          horzLine: {
            color: t.line2,
            labelBackgroundColor: t.surfaceWell,
          },
        },
        rightPriceScale: { borderVisible: false, ticksVisible: false, entireTextOnly: true },
        timeScale: { borderVisible: false, ticksVisible: false },
      });

      if (binarySeriesRef.current) {
        binarySeriesRef.current.applyOptions({
          lineColor: t.zenith,
          topColor: withColorAlpha(t.zenith, 0.22),
          bottomColor: withColorAlpha(t.zenith, 0.0),
        });
      }
      clusterSeriesRef.current.forEach((entry, idx) => {
        entry.series.applyOptions({
          color: getConstellationColor(t, idx),
        });
      });
      primitive.setState({ theme: t });
    };

    syncSeriesData(true);
    lastFittedTfRef.current = timeframeRef.current;
    lastFittedConeRef.current = showConeRef.current;

    const unsubPainter = telemetryStore.registerChartPainter(() => {
      syncSeriesData(false);
    });
    const unsubStoreTheme = telemetryStore.registerThemeListener(() => {
      applyTheme(readCanvasTheme());
    });
    const unsubDomTheme = observeCanvasThemeChanges((t) => {
      applyTheme(t);
    });

    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver((entries) => {
            const rect = entries[0]?.contentRect;
            if (rect && rect.width > 0) {
              chart.applyOptions({ width: Math.floor(rect.width), height: safeHeight });
            }
          })
        : null;
    ro?.observe(container);

    return () => {
      ro?.disconnect();
      unsubPainter();
      unsubStoreTheme();
      unsubDomTheme();
      primitiveRef.current = null;
      binarySeriesRef.current = null;
      clusterSeriesRef.current = [];
      chart.remove();
      chartRef.current = null;
    };
  }, [chartScopeKey, isCluster, safeHeight]);

  // React to timeframe / cone / transit / cluster-selection changes smoothly without tearing down the chart or hijacking user zoom on 2s polls
  useEffect(() => {
    const chart = chartRef.current;
    const primitive = primitiveRef.current;
    if (!chart || !primitive) return;

    chart.timeScale().applyOptions({
      rightOffset: showCone ? 18 : 2,
    });

    if (isCluster) {
      let lastTs = Math.floor(Date.now() / 1000);
      let lastVal = marketProbPct(market);
      for (const entry of clusterSeriesRef.current) {
        const item = orderedCluster.find((m) => m.marketId === entry.marketId);
        if (!item) continue;
        entry.series.applyOptions({
          lineWidth: item.marketId === market.marketId ? 3 : 2,
        });
        const pts = buildSeriesDataForMarket(item, timeframe);
        entry.series.setData(pts);
        if (item.marketId === market.marketId && pts.length > 0) {
          lastTs = Number(pts[pts.length - 1]!.time);
          lastVal = pts[pts.length - 1]!.value;
        }
      }
      const snap = telemetryStore.getMarketSnapshot(market.marketId);
      primitive.setState({
        showCone,
        showTransit,
        conePoints: snap?.conePoints ?? [],
        lastTimeSec: lastTs,
        lastProbPct: lastVal,
        scoreZ: snap?.ammScoreZ ?? q64ToDisplayNumber(safeBigIntLocal(market.ammScoreZQ64), 10_000n),
        impliedVolBps: market.orPmAmm?.sigmaBps ?? market.impliedVolBps ?? 6_500,
        expiryTsS: market.expiryTsS,
        isCluster: true,
        clusterOutcomeIdx: activeClusterIdx,
      });
    } else if (binarySeriesRef.current) {
      const pts = buildSeriesDataForMarket(market, timeframe);
      binarySeriesRef.current.setData(pts);
      const tail = pts[pts.length - 1];
      const snap = telemetryStore.getMarketSnapshot(market.marketId);
      primitive.setState({
        showCone,
        showTransit,
        conePoints: snap?.conePoints ?? [],
        lastTimeSec: tail ? Number(tail.time) : Math.floor(Date.now() / 1000),
        lastProbPct: tail ? tail.value : marketProbPct(market),
        scoreZ: snap?.ammScoreZ ?? q64ToDisplayNumber(safeBigIntLocal(market.ammScoreZQ64), 10_000n),
        impliedVolBps: market.orPmAmm?.sigmaBps ?? market.impliedVolBps ?? 6_500,
        expiryTsS: market.expiryTsS,
        isCluster: false,
      });
    }

    if (lastFittedTfRef.current !== timeframe || lastFittedConeRef.current !== showCone) {
      lastFittedTfRef.current = timeframe;
      lastFittedConeRef.current = showCone;
      chart.timeScale().fitContent();
    }
  }, [timeframe, showCone, showTransit, market, orderedCluster, isCluster, activeClusterIdx]);

  // Refresh live book depth view smoothly while Depth toggle is active
  useEffect(() => {
    if (!showDepth) return;
    return telemetryStore.registerBookPainter(() => {
      const now = Date.now();
      if (now - lastDepthFlushRef.current >= 250) {
        lastDepthFlushRef.current = now;
        setDepthEpoch((n) => (n + 1) % 100_000);
      }
    });
  }, [showDepth]);

  const depthBars = useMemo(() => {
    void depthEpoch;
    if (!showDepth) return null;
    const snap = telemetryStore.getMarketSnapshot(market.marketId);
    const bids: readonly CanvasBookLevel[] = (snap?.bids ?? []).slice(0, 10).reverse();
    const asks: readonly CanvasBookLevel[] = (snap?.asks ?? []).slice(0, 10);
    const combined = [
      ...bids.map((lvl) => ({
        side: "bid" as const,
        tickBps: lvl.priceTick,
        clobLots: Math.max(0, lvl.clobDirectLots + lvl.clobSyntheticNoLots + lvl.oraclePeggedLots),
        ammLots: Math.max(0, lvl.pmAmmCurveLots),
      })),
      ...asks.map((lvl) => ({
        side: "ask" as const,
        tickBps: lvl.priceTick,
        clobLots: Math.max(0, lvl.clobDirectLots + lvl.clobSyntheticNoLots + lvl.oraclePeggedLots),
        ammLots: Math.max(0, lvl.pmAmmCurveLots),
      })),
    ];
    const maxLots = Math.max(1, ...combined.map((b) => b.clobLots + b.ammLots));
    const totalClob = combined.reduce((s, b) => s + b.clobLots, 0);
    const totalAmm = combined.reduce((s, b) => s + b.ammLots, 0);
    const grand = totalClob + totalAmm;
    return {
      bars: combined,
      bidCount: bids.length,
      maxLots,
      clobPct: grand > 0 ? Math.round((totalClob / grand) * 100) : 0,
      ammPct: grand > 0 ? Math.round((totalAmm / grand) * 100) : 0,
      midPct: marketProbPct(market),
    };
  }, [showDepth, depthEpoch, market]);

  return (
    <section className="event-chart-stage" aria-label="Probability history chart">
      <div className="event-chart-toolbar">
        {isCluster ? (
          <div className="event-chart-legend">
            {orderedCluster.map((item, idx) => (
              <span key={item.marketId} className="event-chart-legend-item">
                <span
                  className={`cluster-dot ${CONSTELLATION_DOT_CLASSES[idx % CONSTELLATION_DOT_CLASSES.length]}`}
                  aria-hidden="true"
                />
                <span>{extractOutcomeShortLabel(item, idx)}</span>
                <span className="num">{marketProbPct(item).toFixed(1)}%</span>
              </span>
            ))}
          </div>
        ) : (
          <div className="event-chart-tf-group" role="group" aria-label="Chart timeframe">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                className={`event-chart-tf-btn ${timeframe === tf ? "is-active" : ""}`}
                aria-pressed={timeframe === tf}
                onClick={() => setTimeframe(tf)}
              >
                {tf}
              </button>
            ))}
          </div>
        )}

        <div className="event-chart-controls">
          {isCluster && (
            <div className="event-chart-tf-group" role="group" aria-label="Chart timeframe">
              {TIMEFRAMES.map((tf) => (
                <button
                  key={tf}
                  type="button"
                  className={`event-chart-tf-btn ${timeframe === tf ? "is-active" : ""}`}
                  aria-pressed={timeframe === tf}
                  onClick={() => setTimeframe(tf)}
                >
                  {tf}
                </button>
              ))}
            </div>
          )}

          <div className="event-chart-switch-wrap">
            <label
              htmlFor={probConeId}
              className="event-chart-switch-label"
              title={"\u00B11\u03C3 / \u00B12\u03C3 probability cone"}
            >
              Forecast
            </label>
            <button
              id={probConeId}
              type="button"
              role="switch"
              aria-checked={showCone}
              aria-label="Forecast"
              title={"\u00B11\u03C3 / \u00B12\u03C3 probability cone"}
              className={`ticket-switch-btn event-chart-switch-btn ${showCone ? "is-on" : ""}`}
              onClick={() => setShowCone((prev) => !prev)}
            >
              <span className="ticket-switch-thumb" aria-hidden="true" />
            </button>
          </div>

          <button
            type="button"
            className={`chip chip-btn ${showDepth ? "is-active" : ""}`}
            aria-pressed={showDepth}
            aria-label="Toggle Order Book versus AMM Pool liquidity depth chart"
            onClick={() => setShowDepth((prev) => !prev)}
          >
            Depth
          </button>

          <button
            type="button"
            className={`chip chip-btn ${showTransit ? "is-active" : ""}`}
            aria-pressed={showTransit}
            onClick={() => setShowTransit((prev) => !prev)}
          >
            Expiry
          </button>
        </div>
      </div>

      <div
        ref={hostRef}
        className={`event-chart-canvas-host v7-chart-h-${safeHeight}${showDepth ? " is-hidden" : ""}`}
        data-chart-mode={isCluster ? "constellation-cluster" : "binary-area"}
      />

      {showDepth && (
        <div
          className={`predict-depth-view v7-chart-h-${safeHeight}`}
          data-chart-mode="hybrid-depth"
        >
          <div className="predict-depth-legend">
            <div className="predict-depth-legend-items" aria-label="Liquidity source legend">
              <span className="predict-depth-legend-item">
                <span className="predict-depth-swatch is-clob" aria-hidden="true" />
                <span>{`Order Book (${depthBars?.clobPct ?? 0}%)`}</span>
              </span>
              <span className="predict-depth-legend-item">
                <span className="predict-depth-swatch is-amm" aria-hidden="true" />
                <span>{`AMM Pool (${depthBars?.ammPct ?? 0}%)`}</span>
              </span>
            </div>
            <span className="label-meta num">
              {`Mid ${(depthBars?.midPct ?? marketProbPct(market)).toFixed(1)}\u00A2 \u00B7 Bid / Ask ticks`}
            </span>
          </div>

          {!depthBars || depthBars.bars.length === 0 ? (
            <div className="predict-depth-empty">
              {"Loading liquidity depth\u2026"}
            </div>
          ) : (
            <svg
              className="predict-depth-svg"
              viewBox="0 0 680 340"
              role="img"
              aria-label={`Order Book versus AMM Pool liquidity depth across ${depthBars.bars.length} price ticks`}
            >
              {[0.25, 0.5, 0.75, 1].map((frac) => {
                const y = 24 + (1 - frac) * 268;
                return (
                  <line
                    key={frac}
                    x1="44"
                    y1={y}
                    x2="664"
                    y2={y}
                    stroke="var(--line-1)"
                    strokeWidth="1"
                    strokeDasharray="2 4"
                  />
                );
              })}

              {depthBars.bars.map((bar, idx) => {
                const count = depthBars.bars.length;
                const plotW = 612;
                const step = plotW / Math.max(1, count);
                const barW = Math.max(8, Math.min(26, step * 0.68));
                const x = 48 + idx * step + (step - barW) / 2;
                const baseLine = 292;
                const maxH = 264;
                const clobH = Math.round((bar.clobLots / depthBars.maxLots) * maxH);
                const ammH = Math.round((bar.ammLots / depthBars.maxLots) * maxH);
                const showTickLabel =
                  count <= 10 || idx === 0 || idx === count - 1 || idx % 2 === 0;
                return (
                  <g key={`${bar.side}-${bar.tickBps}-${idx}`}>
                    {clobH > 0 && (
                      <rect
                        x={x}
                        y={baseLine - clobH}
                        width={barW}
                        height={clobH}
                        rx="3"
                        fill="var(--o1)"
                        fillOpacity="0.86"
                      />
                    )}
                    {ammH > 0 && (
                      <rect
                        x={x}
                        y={baseLine - clobH - ammH}
                        width={barW}
                        height={ammH}
                        rx="3"
                        fill="var(--o2)"
                        fillOpacity="0.82"
                      />
                    )}
                    {showTickLabel && (
                      <text
                        x={x + barW / 2}
                        y="314"
                        textAnchor="middle"
                        fontSize="12"
                        fill="var(--fg-3)"
                      >
                        {`${(bar.tickBps / 100).toFixed(0)}\u00A2`}
                      </text>
                    )}
                  </g>
                );
              })}

              {depthBars.bidCount > 0 && depthBars.bidCount < depthBars.bars.length && (
                <line
                  x1={48 + depthBars.bidCount * (612 / depthBars.bars.length)}
                  y1="18"
                  x2={48 + depthBars.bidCount * (612 / depthBars.bars.length)}
                  y2="296"
                  stroke="var(--noon-focus)"
                  strokeWidth="1.5"
                  strokeDasharray="4 3"
                />
              )}

              <text x="48" y="334" fontSize="12" fill="var(--zenith)">
                Bids
              </text>
              <text x="660" y="334" textAnchor="end" fontSize="12" fill="var(--nadir)">
                Asks
              </text>
            </svg>
          )}
        </div>
      )}
    </section>
  );
};
