import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  createChart,
  type CandlestickData,
  type HistogramData,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type MouseEventParams,
  type Time,
  type UTCTimestamp,
} from "lightweight-charts";
import type { UserRestingOrderDto } from "@meridian/sdk/api-types";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { getMarketCandles } from "../../engine/gatewayApi";
import { telemetryStore, type CanvasCandle } from "../../engine/telemetryStore";
import {
  observeCanvasThemeChanges,
  readCanvasTheme,
  type CanvasTheme,
} from "../../utils/canvasTheme";
import {
  TIMEFRAME_KEYS,
  TIMEFRAME_LABELS,
  aggregateCandles,
  formatCompactVol,
  isIntradayTimeframe,
  resolveProvenanceInfo,
  snapRepriceOrder,
  timeframeBucketStartSec,
  type RepriceDraft,
  type TimeframeKey,
} from "../../utils/chartMath";
import {
  MINUS,
  decimalsFromTick,
  formatBpsPct,
  formatPrice,
} from "../../utils/numFormat";
import { SpotStressBar } from "../canvas/SpotStressBar";
import { withColorAlpha } from "../predict/ProbabilityConePrimitive";
import { DepthChartCanvas } from "./DepthChartCanvas";
import { EquationFormulaPopover } from "./EquationFormulaPopover";
import { InteractiveOrderLinePrimitive } from "./InteractiveOrderLinePrimitive";
import { PayoffGhostOverlay } from "./PayoffGhostOverlay";

export type PerpsChartView = "candles" | "depth" | "payoff";

export interface PerpsCandleChartProps {
  market: ExtendedMarketDto | null;
  allMarkets?: readonly ExtendedMarketDto[];
  margin?: ExtendedMarginResponse | null;
  ownOrders?: readonly UserRestingOrderDto[];
  estLiqPriceMicro?: bigint | null;
  payoffOpen?: boolean;
  onTogglePayoff?: () => void;
  onNavigatePredict?: (route: string, linkedMarketId: number) => void;
  onScrubChange?: (shockBps: number | null) => void;
  onScrubRelease?: (shockBps: number) => Promise<void> | void;
  onRepriceOrder?: (order: UserRestingOrderDto, newTickIdx: number) => Promise<void> | void;
  defaultTimeframe?: TimeframeKey;
  defaultView?: PerpsChartView;
  defaultStressOpen?: boolean;
}

const TIMEFRAMES: readonly TimeframeKey[] = TIMEFRAME_KEYS;
const TF_CLIENT_CACHE_TTL_MS: Readonly<Record<TimeframeKey, number>> = {
  "1m": 30_000,
  "5m": 30_000,
  "15m": 120_000,
  "1h": 120_000,
  "4h": 600_000,
  "1d": 600_000,
  "1w": 600_000,
};

export function mergeLiveTicksOntoTimeframeBars(
  baseBars: readonly CanvasCandle[],
  liveCandles: readonly CanvasCandle[],
  liveMarkDisplay: number,
  liveNowTsS: number,
  timeframe: TimeframeKey
): CanvasCandle[] {
  if (baseBars.length === 0) {
    return aggregateCandles(liveCandles, timeframe);
  }
  const out = baseBars.map((b) => ({ ...b }));
  const applyTick = (tsS: number, price: number, high: number, low: number, vol: number) => {
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(tsS) || tsS <= 0) return;
    const bTs = timeframeBucketStartSec(tsS, timeframe);
    const last = out[out.length - 1]!;
    const lastBucket = timeframeBucketStartSec(last.tsS, timeframe);
    if (bTs < lastBucket) return;
    if (bTs === lastBucket) {
      last.high = Math.max(last.high, last.open, high, price);
      last.low = Math.min(last.low, last.open, low, price);
      last.close = price;
      last.volume = Math.max(last.volume, last.volume + Math.max(0, vol));
      last.ema = price;
      last.source = "meridian-svm";
    } else {
      const nextTs = bTs > last.tsS ? bTs : last.tsS + 1;
      out.push({
        tsS: nextTs,
        open: last.close,
        high: Math.max(last.close, high, price),
        low: Math.min(last.close, low, price),
        close: price,
        volume: Math.max(0, vol),
        ema: price,
        source: "meridian-svm",
      });
    }
  };

  let sawLiveTick = false;
  for (const lc of liveCandles) {
    if (lc.source !== "meridian-svm") continue;
    sawLiveTick = true;
    applyTick(lc.tsS, lc.close, lc.high, lc.low, 0);
  }
  if (!sawLiveTick && liveMarkDisplay > 0 && liveNowTsS > 0) {
    applyTick(liveNowTsS, liveMarkDisplay, liveMarkDisplay, liveMarkDisplay, 0);
  }
  return out;
}
const VIEW_TABS: ReadonlyArray<{ key: PerpsChartView; label: string }> = [
  { key: "candles", label: "Candles" },
  { key: "depth", label: "Depth" },
  { key: "payoff", label: "Payoff" },
];
const PLOT_HEIGHT_PX = 500;
export const VOLUME_BAR_ALPHA = 0.28;
export const VOLUME_SCALE_MARGINS = { top: 0.84, bottom: 0 } as const;
export const CANDLE_SCALE_MARGINS = { top: 0.1, bottom: 0.2 } as const;
export const TIME_SCALE_RIGHT_OFFSET = 8;
export const TIME_SCALE_MIN_LEFT_PAD = 3;

export function chartGridColor(theme: CanvasTheme): string {
  return theme.time === "midnight"
    ? withColorAlpha(theme.line1, 0.045)
    : withColorAlpha(theme.line1, 0.45);
}

export function liveMarkPriceLineOptions(theme: CanvasTheme): {
  color: string;
  lineWidth: 1;
  lineStyle: LineStyle;
  lineVisible: boolean;
  axisLabelVisible: boolean;
  axisLabelColor: string;
  axisLabelTextColor: string;
  title: string;
} {
  const isMidnight = theme.time === "midnight";
  return {
    color: withColorAlpha(theme.noonFocus, isMidnight ? 0.65 : 0.75),
    lineWidth: 1,
    lineStyle: LineStyle.Dashed,
    lineVisible: true,
    axisLabelVisible: true,
    axisLabelColor: isMidnight ? theme.noon : theme.noonFocus,
    axisLabelTextColor: isMidnight ? theme.onNoon : theme.onFill,
    title: "",
  };
}

export function transitCrosshairOptions(theme: CanvasTheme) {
  const isMidnight = theme.time === "midnight";
  return {
    mode: CrosshairMode.Normal,
    vertLine: {
      color: theme.noonFocus,
      width: 1 as const,
      style: LineStyle.Solid,
      // LWC v5 auto-selects white text on Solar Noon (2.84:1 fail), so use surface3 on Midnight (14.3:1) and noonFocus on Noon (5.46:1)
      labelBackgroundColor: isMidnight ? theme.surface3 : theme.noonFocus,
    },
    horzLine: {
      color: theme.line3,
      width: 1 as const,
      style: LineStyle.Dashed,
      labelBackgroundColor: theme.surface3,
    },
  };
}

export function computeInitialLogicalRange(barCount: number): { from: number; to: number } {
  const leftPad = Math.max(TIME_SCALE_MIN_LEFT_PAD, barCount * 0.06);
  return {
    from: -leftPad,
    to: Math.max(barCount - 1, 1) + TIME_SCALE_RIGHT_OFFSET,
  };
}

export function shouldFitInitialRange(prevFittedCount: number, nextBarCount: number): boolean {
  if (nextBarCount <= 0) return false;
  if (prevFittedCount <= 0) return true;
  return prevFittedCount <= 2 && nextBarCount >= 5;
}

export function buildSeriesData(
  bars: readonly CanvasCandle[],
  theme: CanvasTheme
): {
  candles: CandlestickData<Time>[];
  volumes: HistogramData<Time>[];
} {
  const candles: CandlestickData<Time>[] = [];
  const volumes: HistogramData<Time>[] = [];
  const volUp = withColorAlpha(theme.zenith, VOLUME_BAR_ALPHA);
  const volDown = withColorAlpha(theme.nadir, VOLUME_BAR_ALPHA);

  for (const bar of bars) {
    const time = bar.tsS as UTCTimestamp;
    candles.push({
      time,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      close: bar.close,
    });
    volumes.push({
      time,
      value: Math.max(0, bar.volume),
      color: bar.close >= bar.open ? volUp : volDown,
    });
  }
  return { candles, volumes };
}

/**
 * MERIDIAN V3 Perps Chart Stage (`544px` = `44px` Toolbar + `500px` TradingView Lightweight Charts v5 Plot).
 * - Midnight Indigo-Ink & Noon Vellum reactive tokens (ZERO hex literals, ZERO background watermark).
 * - 1px Solar Noon Transit Crosshair + live OHLCV legend (0 React re-renders on hover).
 * - Owned `InteractiveOrderLinePrimitive` for on-chart resting orders, liquidation line, and drag-to-reprice (`[0x10, 0x30]`).
 * - Opt-in collapsible `44px` `SpotStressBar` (OFF by default so chart owns the full 500px).
 */
export const PerpsCandleChart: React.FC<PerpsCandleChartProps> = ({
  market,
  allMarkets = [],
  margin = null,
  ownOrders = [],
  estLiqPriceMicro = null,
  payoffOpen,
  onTogglePayoff,
  onNavigatePredict,
  onScrubChange,
  onScrubRelease,
  onRepriceOrder,
  defaultTimeframe = "15m",
  defaultView = "candles",
  defaultStressOpen = false,
}) => {
  const [timeframe, setTimeframe] = useState<TimeframeKey>(defaultTimeframe);
  const [view, setView] = useState<PerpsChartView>(
    payoffOpen === true ? "payoff" : defaultView
  );
  const prevPayoffOpenRef = useRef<boolean | undefined>(payoffOpen);
  const lastPriceViewRef = useRef<Exclude<PerpsChartView, "payoff">>(
    defaultView === "depth" ? "depth" : "candles"
  );

  // Sync controlled `payoffOpen` (e.g. `P` hotkey) with local chart view
  useEffect(() => {
    if (payoffOpen === undefined) return;
    if (prevPayoffOpenRef.current === payoffOpen) return;
    prevPayoffOpenRef.current = payoffOpen;
    if (payoffOpen) {
      setView("payoff");
    } else {
      setView((curr) => (curr === "payoff" ? lastPriceViewRef.current : curr));
    }
  }, [payoffOpen]);

  const handleSelectView = useCallback(
    (nextView: PerpsChartView) => {
      if (nextView !== "payoff") {
        lastPriceViewRef.current = nextView;
      }
      const wasPayoff = view === "payoff";
      const willBePayoff = nextView === "payoff";
      setView(nextView);
      if (onTogglePayoff && wasPayoff !== willBePayoff) {
        if (payoffOpen === undefined || payoffOpen !== willBePayoff) {
          prevPayoffOpenRef.current = willBePayoff;
          onTogglePayoff();
        }
      }
    },
    [view, onTogglePayoff, payoffOpen]
  );

  const [stressOpen, setStressOpen] = useState<boolean>(defaultStressOpen);
  const [repriceDraft, setRepriceDraft] = useState<RepriceDraft | null>(null);
  const [repricing, setRepricing] = useState<boolean>(false);
  const [activeShockBps, setActiveShockBps] = useState<number | null>(telemetryStore.scrubShockBps);

  const plotHostRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const candleSeriesRef = useRef<ISeriesApi<"Candlestick", Time> | null>(null);
  const volumeSeriesRef = useRef<ISeriesApi<"Histogram", Time> | null>(null);
  const markPriceLineRef = useRef<IPriceLine | null>(null);
  const primitiveRef = useRef<InteractiveOrderLinePrimitive | null>(null);
  const themeRef = useRef<CanvasTheme>(readCanvasTheme());

  const provenanceRef = useRef<HTMLSpanElement | null>(null);
  const legendOpenRef = useRef<HTMLSpanElement | null>(null);
  const legendHighRef = useRef<HTMLSpanElement | null>(null);
  const legendLowRef = useRef<HTMLSpanElement | null>(null);
  const legendCloseRef = useRef<HTMLSpanElement | null>(null);
  const legendVolRef = useRef<HTMLSpanElement | null>(null);
  const legendDeltaRef = useRef<HTMLSpanElement | null>(null);

  const barsRef = useRef<CanvasCandle[]>([]);
  const barByTsRef = useRef<Map<number, CanvasCandle>>(new Map());
  const dragOrderRef = useRef<UserRestingOrderDto | null>(null);
  const draftRef = useRef<RepriceDraft | null>(null);
  const lastDataSigRef = useRef<string>("");
  const fittedBarCountRef = useRef<number>(0);
  const tfCacheRef = useRef<Map<string, { candles: CanvasCandle[]; fetchedAtMs: number }>>(new Map());
  const syncCandlesRef = useRef<(() => void) | null>(null);

  const tickUnit =
    market?.tickSizeMicroUsdc && market.tickSizeMicroUsdc > 0 ? market.tickSizeMicroUsdc : 10_000;
  const priceDecimals = decimalsFromTick(tickUnit, false);

  const estLiqPriceUsd = useMemo(() => {
    if (estLiqPriceMicro === null || estLiqPriceMicro <= 0n) return null;
    return Number(estLiqPriceMicro) / 1_000_000;
  }, [estLiqPriceMicro]);

  const emaMeta = useMemo(() => {
    if (!market?.fundingRate) return { emaRefUsd: null, emaLabel: null };
    if (!market.fundingRate.initialized && market.fundingRate.emaAprBps === 0) {
      return { emaRefUsd: null, emaLabel: null };
    }
    const parUsd = market.fundingRate.parUsd || 100;
    const unitUsd =
      Number(market.fundingRate.unit100PctMicroUsdc || "100000000") / 1_000_000;
    const emaRefUsd = parUsd + (market.fundingRate.emaAprBps / 10_000) * unitUsd;
    const emaLabel = `Avg ${formatBpsPct(market.fundingRate.emaAprBps, true, 1)}`;
    return { emaRefUsd, emaLabel };
  }, [market?.fundingRate]);

  const propsRef = useRef({
    market,
    timeframe,
    tickUnit,
    priceDecimals,
    ownOrders,
    estLiqPriceUsd,
    emaMeta,
  });
  propsRef.current = {
    market,
    timeframe,
    tickUnit,
    priceDecimals,
    ownOrders,
    estLiqPriceUsd,
    emaMeta,
  };

  const paintLegendBar = useCallback((bar: CanvasCandle | null, dec: number) => {
    if (!bar) return;
    const fmt = (v: number): string =>
      `$${v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
    const isUp = bar.close >= bar.open;
    const deltaPct = bar.open > 0 ? ((bar.close - bar.open) / bar.open) * 100 : 0;
    const deltaStr = `${deltaPct >= 0 ? "+" : MINUS}${Math.abs(deltaPct).toFixed(2)}%`;
    const toneClass = isUp ? "num num-cond tone-zenith" : "num num-cond tone-nadir";

    if (legendOpenRef.current) {
      legendOpenRef.current.textContent = fmt(bar.open);
      legendOpenRef.current.className = toneClass;
    }
    if (legendHighRef.current) {
      legendHighRef.current.textContent = fmt(bar.high);
      legendHighRef.current.className = toneClass;
    }
    if (legendLowRef.current) {
      legendLowRef.current.textContent = fmt(bar.low);
      legendLowRef.current.className = toneClass;
    }
    if (legendCloseRef.current) {
      legendCloseRef.current.textContent = fmt(bar.close);
      legendCloseRef.current.className = toneClass;
    }
    if (legendVolRef.current) {
      legendVolRef.current.textContent = formatCompactVol(bar.volume);
    }
    if (legendDeltaRef.current) {
      legendDeltaRef.current.textContent = deltaStr;
      legendDeltaRef.current.className = toneClass;
    }
  }, []);

  const syncPrimitiveOverlay = useCallback((shockBps: number | null) => {
    const prim = primitiveRef.current;
    if (!prim) return;
    const { market: curMkt, tickUnit: tUnit, ownOrders: orders, estLiqPriceUsd: liqUsd, emaMeta: ema } =
      propsRef.current;
    const snap = telemetryStore.getMarketSnapshot(curMkt?.marketId);
    let shockedMarkUsd: number | null = null;
    let shockLabel: string | null = null;
    if (shockBps && shockBps !== 0 && snap && snap.markDisplay > 0) {
      shockedMarkUsd = snap.markDisplay * (1 + shockBps / 10_000);
      const sign = shockBps > 0 ? "+" : MINUS;
      shockLabel = `Stress ${sign}${(Math.abs(shockBps) / 100).toFixed(1)}%`;
    }
    prim.setState({
      marketId: curMkt?.marketId ?? null,
      tickUnit: tUnit,
      ownOrders: orders,
      repriceDraft: draftRef.current,
      estLiqPriceUsd: liqUsd,
      emaRefUsd: ema.emaRefUsd,
      emaLabel: ema.emaLabel,
      shockedMarkUsd,
      shockLabel,
    });
  }, []);

  const commitReprice = useCallback(async () => {
    const draft = draftRef.current;
    if (!draft || !onRepriceOrder || repricing) return;
    setRepricing(true);
    try {
      await onRepriceOrder(draft.order, draft.newTickIdx);
      draftRef.current = null;
      setRepriceDraft(null);
      syncPrimitiveOverlay(telemetryStore.scrubShockBps);
    } finally {
      setRepricing(false);
    }
  }, [onRepriceOrder, repricing, syncPrimitiveOverlay]);

  const cancelReprice = useCallback(() => {
    draftRef.current = null;
    setRepriceDraft(null);
    syncPrimitiveOverlay(telemetryStore.scrubShockBps);
  }, [syncPrimitiveOverlay]);

  useEffect(() => {
    if (!repriceDraft) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Enter") {
        e.preventDefault();
        void commitReprice();
      } else if (e.key === "Escape") {
        e.preventDefault();
        cancelReprice();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [repriceDraft, commitReprice, cancelReprice]);

  useEffect(() => {
    telemetryStore.setOwnOrders([...ownOrders]);
  }, [ownOrders]);

  useEffect(() => {
    draftRef.current = null;
    setRepriceDraft(null);
    lastDataSigRef.current = "";
    fittedBarCountRef.current = 0;
    barsRef.current = [];
    barByTsRef.current = new Map();
    const intraday = isIntradayTimeframe(timeframe);
    if (chartRef.current && candleSeriesRef.current && volumeSeriesRef.current) {
      if (markPriceLineRef.current) {
        candleSeriesRef.current.removePriceLine(markPriceLineRef.current);
        markPriceLineRef.current = null;
      }
      candleSeriesRef.current.setData([]);
      volumeSeriesRef.current.setData([]);
      chartRef.current.applyOptions({
        timeScale: {
          timeVisible: intraday,
          secondsVisible: false,
          rightOffset: TIME_SCALE_RIGHT_OFFSET,
        },
      });
      chartRef.current.priceScale("right").applyOptions({ autoScale: true });
    }
    telemetryStore.dirtyChart = true;
    syncCandlesRef.current?.();
  }, [market?.marketId, timeframe]);

  // Fetch real multi-interval OHLCV candlesticks (`1m..1W`) with per-(marketId, tf) cache for 0ms switching
  useEffect(() => {
    const marketId = market?.marketId;
    if (marketId === undefined || view !== "candles") return;
    const cacheKey = `${marketId}:${timeframe}`;
    const existing = tfCacheRef.current.get(cacheKey);
    const nowMs = Date.now();
    if (existing && existing.candles.length > 0 && nowMs - existing.fetchedAtMs < TF_CLIENT_CACHE_TTL_MS[timeframe]) {
      telemetryStore.dirtyChart = true;
      syncCandlesRef.current?.();
      return;
    }

    const ac = new AbortController();
    let cancelled = false;
    const snap = telemetryStore.getMarketSnapshot(marketId);
    void getMarketCandles(marketId, timeframe, {
      fallbackCandles: snap?.candles,
      signal: ac.signal,
    }).then((fetched) => {
      if (cancelled || fetched.length === 0) return;
      tfCacheRef.current.set(cacheKey, { candles: fetched, fetchedAtMs: Date.now() });
      if (
        propsRef.current.market?.marketId === marketId &&
        propsRef.current.timeframe === timeframe
      ) {
        fittedBarCountRef.current = 0;
        lastDataSigRef.current = "";
        telemetryStore.dirtyChart = true;
        syncCandlesRef.current?.();
      }
    });

    return () => {
      cancelled = true;
      ac.abort();
    };
  }, [market?.marketId, timeframe, view]);

  useEffect(() => {
    const unsub = telemetryStore.registerScrubListener((bps) => {
      setActiveShockBps(bps);
      syncPrimitiveOverlay(bps);
    });
    return unsub;
  }, [syncPrimitiveOverlay]);

  // Mount & manage TradingView Lightweight Charts v5 instance when Candles view is active
  useEffect(() => {
    if (view !== "candles") return;
    const host = plotHostRef.current;
    if (!host) return;

    const initialTheme = readCanvasTheme();
    themeRef.current = initialTheme;

    const initialGridColor = chartGridColor(initialTheme);
    const chart = createChart(host, {
      width: Math.max(300, host.clientWidth || 720),
      height: PLOT_HEIGHT_PX,
      layout: {
        attributionLogo: true,
        background: { type: ColorType.Solid, color: initialTheme.surface1 },
        textColor: initialTheme.fg3,
        fontFamily: initialTheme.fontSans,
        fontSize: 12,
      },
      grid: {
        vertLines: { color: initialGridColor },
        horzLines: { color: initialGridColor },
      },
      crosshair: transitCrosshairOptions(initialTheme),
      rightPriceScale: {
        borderVisible: false,
        scaleMargins: CANDLE_SCALE_MARGINS,
      },
      timeScale: {
        borderVisible: false,
        timeVisible: isIntradayTimeframe(propsRef.current.timeframe),
        secondsVisible: false,
        rightOffset: TIME_SCALE_RIGHT_OFFSET,
      },
      handleScroll: { vertTouchDrag: false },
    });

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: initialTheme.zenith,
      downColor: initialTheme.nadir,
      wickUpColor: initialTheme.zenith,
      wickDownColor: initialTheme.nadir,
      borderVisible: false,
      lastValueVisible: false,
      priceLineVisible: false,
      priceLineColor: initialTheme.noonFocus,
      priceLineStyle: LineStyle.Dashed,
      priceLineWidth: 1,
      priceFormat: {
        type: "price",
        precision: propsRef.current.priceDecimals,
        minMove: Math.pow(10, -propsRef.current.priceDecimals),
      },
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    });
    chart.priceScale("volume").applyOptions({
      scaleMargins: VOLUME_SCALE_MARGINS,
      borderVisible: false,
    });

    const primitive = new InteractiveOrderLinePrimitive(initialTheme, {
      marketId: propsRef.current.market?.marketId ?? null,
      tickUnit: propsRef.current.tickUnit,
      ownOrders: propsRef.current.ownOrders,
      repriceDraft: draftRef.current,
      estLiqPriceUsd: propsRef.current.estLiqPriceUsd,
      emaRefUsd: propsRef.current.emaMeta.emaRefUsd,
      emaLabel: propsRef.current.emaMeta.emaLabel,
    });
    candleSeries.attachPrimitive(primitive);

    chartRef.current = chart;
    candleSeriesRef.current = candleSeries;
    volumeSeriesRef.current = volumeSeries;
    primitiveRef.current = primitive;
    lastDataSigRef.current = "";
    fittedBarCountRef.current = 0;

    const applyTheme = () => {
      const next = readCanvasTheme();
      themeRef.current = next;
      const nextGridColor = chartGridColor(next);
      chart.applyOptions({
        layout: {
          attributionLogo: true,
          background: { type: ColorType.Solid, color: next.surface1 },
          textColor: next.fg3,
          fontFamily: next.fontSans,
          fontSize: 12,
        },
        grid: {
          vertLines: { color: nextGridColor },
          horzLines: { color: nextGridColor },
        },
        crosshair: transitCrosshairOptions(next),
        rightPriceScale: { borderVisible: false },
        timeScale: {
          borderVisible: false,
          timeVisible: isIntradayTimeframe(propsRef.current.timeframe),
        },
      });
      candleSeries.applyOptions({
        upColor: next.zenith,
        downColor: next.nadir,
        wickUpColor: next.zenith,
        wickDownColor: next.nadir,
        priceLineColor: next.noonFocus,
      });
      if (markPriceLineRef.current) {
        markPriceLineRef.current.applyOptions(liveMarkPriceLineOptions(next));
      }
      primitive.setTheme(next);
      syncCandles();
    };

    const syncCandles = () => {
      const { market: curMkt, timeframe: curTf, priceDecimals: dec } = propsRef.current;
      const snap = telemetryStore.getMarketSnapshot(curMkt?.marketId);
      const cachedTf =
        curMkt !== null ? tfCacheRef.current.get(`${curMkt.marketId}:${curTf}`)?.candles : undefined;
      if (!snap && (!cachedTf || cachedTf.length === 0)) {
        if (lastDataSigRef.current !== "empty") {
          lastDataSigRef.current = "empty";
          fittedBarCountRef.current = 0;
          barsRef.current = [];
          barByTsRef.current = new Map();
          if (markPriceLineRef.current) {
            candleSeries.removePriceLine(markPriceLineRef.current);
            markPriceLineRef.current = null;
          }
          candleSeries.setData([]);
          volumeSeries.setData([]);
        }
        return;
      }

      const bars =
        cachedTf && cachedTf.length > 0
          ? mergeLiveTicksOntoTimeframeBars(
              cachedTf,
              snap?.candles ?? [],
              snap?.markDisplay ?? 0,
              snap?.nowTsS ?? 0,
              curTf
            )
          : aggregateCandles(snap?.candles ?? [], curTf);

      const prov = resolveProvenanceInfo(
        bars.length > 0 ? bars : snap?.candles ?? [],
        snap?.slot ?? 0,
        snap?.liveSeamSlot
      );
      if (provenanceRef.current && provenanceRef.current.textContent !== prov.label) {
        provenanceRef.current.textContent = prov.label;
        provenanceRef.current.className = prov.isSimulated
          ? "perps-provenance-pill num is-simulated"
          : "perps-provenance-pill num";
      }

      barsRef.current = bars;
      const map = new Map<number, CanvasCandle>();
      for (const b of bars) map.set(b.tsS, b);
      barByTsRef.current = map;

      const lastBar = bars[bars.length - 1] ?? null;
      const firstBar = bars[0] ?? null;
      const sig = `${curMkt?.marketId ?? snap?.marketId ?? 0}:${curTf}:${dec}:${bars.length}:${firstBar?.tsS ?? 0}:${lastBar?.tsS ?? 0}:${lastBar?.high ?? 0}:${lastBar?.low ?? 0}:${lastBar?.close ?? 0}:${lastBar?.volume ?? 0}:${themeRef.current.time}:${themeRef.current.signals}:${themeRef.current.isCvd}`;
      if (sig === lastDataSigRef.current) return;
      lastDataSigRef.current = sig;

      chart.applyOptions({
        timeScale: {
          timeVisible: isIntradayTimeframe(curTf),
          secondsVisible: false,
        },
      });

      candleSeries.applyOptions({
        priceFormat: {
          type: "price",
          precision: dec,
          minMove: Math.pow(10, -dec),
        },
      });

      const { candles, volumes } = buildSeriesData(bars, themeRef.current);
      candleSeries.setData(candles);
      volumeSeries.setData(volumes);

      // Only attach the custom mark price line once at least 1 candle exists so LWC can format the axis label
      const liveMarkPrice =
        candles.length > 0 && lastBar && Number.isFinite(lastBar.close) && lastBar.close > 0
          ? lastBar.close
          : null;
      if (liveMarkPrice !== null) {
        const lineOpts = liveMarkPriceLineOptions(themeRef.current);
        if (!markPriceLineRef.current) {
          markPriceLineRef.current = candleSeries.createPriceLine({
            price: liveMarkPrice,
            ...lineOpts,
          });
        } else {
          markPriceLineRef.current.applyOptions({
            price: liveMarkPrice,
            ...lineOpts,
          });
        }
      } else if (markPriceLineRef.current) {
        candleSeries.removePriceLine(markPriceLineRef.current);
        markPriceLineRef.current = null;
      }

      if (shouldFitInitialRange(fittedBarCountRef.current, candles.length)) {
        fittedBarCountRef.current = candles.length;
        chart.priceScale("right").applyOptions({ autoScale: true });
        if (candles.length >= 10) {
          chart.timeScale().fitContent();
        } else {
          chart.timeScale().setVisibleLogicalRange(computeInitialLogicalRange(candles.length));
        }
      }
      if (lastBar) {
        paintLegendBar(lastBar, dec);
      }
      syncPrimitiveOverlay(telemetryStore.scrubShockBps);
    };
    syncCandlesRef.current = syncCandles;

    const onCrosshair = (param: MouseEventParams<Time>) => {
      const dec = propsRef.current.priceDecimals;
      if (param.time !== undefined && typeof param.time === "number") {
        const bar = barByTsRef.current.get(param.time);
        if (bar) {
          paintLegendBar(bar, dec);
          return;
        }
      }
      const latest = barsRef.current[barsRef.current.length - 1] ?? null;
      paintLegendBar(latest, dec);
    };
    chart.subscribeCrosshairMove(onCrosshair);

    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      const nextW = Math.max(280, Math.floor(entry.contentRect.width));
      chart.applyOptions({ width: nextW, height: PLOT_HEIGHT_PX });
    });
    ro.observe(host);

    const unregChart = telemetryStore.registerChartPainter(syncCandles);
    const unregTheme = telemetryStore.registerThemeListener(applyTheme);
    const unobsDom = observeCanvasThemeChanges(applyTheme);

    syncCandles();
    telemetryStore.dirtyChart = true;

    return () => {
      syncCandlesRef.current = null;
      chart.unsubscribeCrosshairMove(onCrosshair);
      unregChart();
      unregTheme();
      unobsDom();
      ro.disconnect();
      if (markPriceLineRef.current) {
        candleSeries.removePriceLine(markPriceLineRef.current);
        markPriceLineRef.current = null;
      }
      candleSeries.detachPrimitive(primitive);
      chart.remove();
      chartRef.current = null;
      candleSeriesRef.current = null;
      volumeSeriesRef.current = null;
      primitiveRef.current = null;
    };
  }, [view, paintLegendBar, syncPrimitiveOverlay]);

  // Keep primitive synced when orders / liquidation / EMA change
  useEffect(() => {
    syncPrimitiveOverlay(telemetryStore.scrubShockBps);
  }, [market?.marketId, ownOrders, estLiqPriceUsd, emaMeta, repriceDraft, syncPrimitiveOverlay]);

  // Direct on-chart pointer drag-to-reprice for resting orders (`[0x10, 0x30]`)
  const handlePlotPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || view !== "candles" || !primitiveRef.current || !onRepriceOrder) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const hit = primitiveRef.current.hitTestOrder(y, 10);
    if (!hit || hit.isOraclePegged) return;
    e.preventDefault();
    e.stopPropagation();
    dragOrderRef.current = hit;
    chartRef.current?.applyOptions({ handleScroll: false, handleScale: false });
    e.currentTarget.setPointerCapture(e.pointerId);
  }, [view, onRepriceOrder]);

  const handlePlotPointerMove = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    const dragging = dragOrderRef.current;
    if (!dragging || !primitiveRef.current) return;
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    const y = e.clientY - rect.top;
    const px = primitiveRef.current.coordinateToPrice(y);
    if (px === null || px <= 0) return;
    const draft = snapRepriceOrder(dragging, px, propsRef.current.tickUnit, false);
    const prev = draftRef.current;
    draftRef.current = draft;
    if (
      prev?.newTickIdx !== draft?.newTickIdx ||
      prev?.order.orderId !== draft?.order.orderId
    ) {
      setRepriceDraft(draft);
      syncPrimitiveOverlay(telemetryStore.scrubShockBps);
    }
  }, [syncPrimitiveOverlay]);

  const handlePlotPointerUp = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOrderRef.current) return;
    dragOrderRef.current = null;
    chartRef.current?.applyOptions({ handleScroll: { vertTouchDrag: false }, handleScale: true });
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
  }, []);

  const initialSnap = telemetryStore.getMarketSnapshot(market?.marketId);
  const initialProv = initialSnap
    ? resolveProvenanceInfo(initialSnap.candles, initialSnap.slot, initialSnap.liveSeamSlot)
    : { label: "Meridian SVM \u00B7 Live", isSimulated: false, isStitched: false };

  const eqFormula =
    market?.equation && market.equation.eqOp >= 1 && market.equation.eqOp <= 4
      ? market.equation.formula ?? `Equation #${market.equation.eqOp}`
      : null;

  return (
    <section className="perps-chart-stage" aria-label="Perpetual price chart">
      {/* 44px Borderless Toolbar */}
      <div className="perps-chart-toolbar">
        <div className="perps-toolbar-left">
          <div className="perps-seg-group perps-tf-group" role="group" aria-label="Chart timeframe">
            {TIMEFRAMES.map((tf) => (
              <button
                key={tf}
                type="button"
                aria-pressed={timeframe === tf}
                className={`perps-seg-btn num ${timeframe === tf ? "is-active" : ""}`}
                onClick={() => setTimeframe(tf)}
                disabled={view !== "candles"}
              >
                {TIMEFRAME_LABELS[tf]}
              </button>
            ))}
          </div>

          <span className="perps-toolbar-sep" aria-hidden="true" />

          <div className="perps-seg-group" role="tablist" aria-label="Chart view">
            {VIEW_TABS.map((t) => (
              <button
                key={t.key}
                type="button"
                role="tab"
                aria-selected={view === t.key}
                className={`perps-seg-btn ${view === t.key ? "is-active" : ""}`}
                onClick={() => handleSelectView(t.key)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <span className="perps-toolbar-sep" aria-hidden="true" />

          <button
            type="button"
            role="switch"
            aria-checked={stressOpen}
            aria-label="Price Sim"
            className={`perps-stress-toggle ${stressOpen || activeShockBps ? "is-active" : ""}`}
            onClick={() => {
              setStressOpen((prev) => {
                const next = !prev;
                if (!next && telemetryStore.scrubShockBps !== null) {
                  telemetryStore.setScrubShockBps(null);
                  onScrubChange?.(null);
                }
                return next;
              });
            }}
          >
            <span className="perps-switch-track" aria-hidden="true">
              <span className="perps-switch-thumb" />
            </span>
            <span className="perps-switch-label">Price Sim</span>
            {activeShockBps ? (
              <span className="perps-switch-shock num">
                {activeShockBps > 0 ? "+" : MINUS}
                {(Math.abs(activeShockBps) / 100).toFixed(0)}%
              </span>
            ) : null}
          </button>
        </div>

        <div className="perps-toolbar-right">
          {eqFormula && market && (
            <EquationFormulaPopover
              market={market}
              markets={allMarkets}
              onNavigatePredict={onNavigatePredict}
              className="perps-formula-chip"
            />
          )}
          <span
            ref={provenanceRef}
            className={
              initialProv.isSimulated
                ? "perps-provenance-pill num is-simulated"
                : "perps-provenance-pill num"
            }
          >
            {initialProv.label}
          </span>
        </div>
      </div>

      {/* 500px Main Plot */}
      <div className="perps-chart-plot">
        {view === "candles" && (
          <>
            {/* Live OHLCV Hover Legend (direct DOM updates, 0 React re-renders) */}
            <div className="perps-ohlc-legend" aria-label="Candle OHLCV readout">
              <span className="perps-ohlc-item">
                <span className="label-meta">O</span>
                <span ref={legendOpenRef} className="num num-cond tone-secondary" />
              </span>
              <span className="perps-ohlc-item">
                <span className="label-meta">H</span>
                <span ref={legendHighRef} className="num num-cond tone-secondary" />
              </span>
              <span className="perps-ohlc-item">
                <span className="label-meta">L</span>
                <span ref={legendLowRef} className="num num-cond tone-secondary" />
              </span>
              <span className="perps-ohlc-item">
                <span className="label-meta">C</span>
                <span ref={legendCloseRef} className="num num-cond tone-secondary" />
              </span>
              <span className="perps-ohlc-item">
                <span className="label-meta">Vol</span>
                <span ref={legendVolRef} className="num num-cond tone-secondary" />
              </span>
              <span ref={legendDeltaRef} className="num num-cond tone-secondary" />
            </div>

            <div
              ref={plotHostRef}
              className="perps-lwc-host"
              onPointerDownCapture={handlePlotPointerDown}
              onPointerMoveCapture={handlePlotPointerMove}
              onPointerUpCapture={handlePlotPointerUp}
              onPointerCancelCapture={handlePlotPointerUp}
            />

            {repriceDraft && (
              <div className="perps-reprice-banner" role="status">
                <span className="num">
                  Reprice {formatPrice(repriceDraft.fromPriceMicro, tickUnit, false)} {"\u2192"}{" "}
                  {formatPrice(repriceDraft.toPriceMicro, tickUnit, false)}
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-noon"
                  disabled={repricing}
                  onClick={() => void commitReprice()}
                >
                  {repricing ? "Moving..." : "Confirm (Enter)"}
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  disabled={repricing}
                  onClick={cancelReprice}
                >
                  Cancel (Esc)
                </button>
              </div>
            )}
          </>
        )}

        {view === "depth" && <DepthChartCanvas market={market} height={PLOT_HEIGHT_PX} />}

        {view === "payoff" && (
          <PayoffGhostOverlay
            market={market}
            allMarkets={allMarkets}
            margin={margin}
            height={PLOT_HEIGHT_PX}
          />
        )}
      </div>

      {/* Optional Collapsible 44px SpotStressBar (OFF by default) */}
      {stressOpen && (
        <SpotStressBar
          market={market}
          allMarkets={allMarkets}
          margin={margin}
          onScrubChange={onScrubChange}
          onScrubRelease={onScrubRelease}
          onClose={() => setStressOpen(false)}
        />
      )}
    </section>
  );
};
