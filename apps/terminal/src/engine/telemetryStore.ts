/**
 * Plane 1 Hot Mutable Telemetry Ring Store & rAF Dirty-Bit Scheduler.
 *
 * Designed for 60fps canvas updates with zero React re-renders on WebSocket ticks:
 * - Pre-allocated mutable arrays & dirty flags consumed by a single master requestAnimationFrame loop.
 * - Preserves & ingests historical candles (`pyth-benchmarks` / `simulated-offline`) seamlessly
 *   stitched into live `meridian-svm` bars with strict OHLC invariants.
 * - Interactive spot-scrub, SpotStressBar direct-DOM refs, collar floor draft, order reprice,
 *   and CVD theme-change hooks.
 */

import type {
  CandleSource,
  GatewayEquationDto,
  GatewayFundingRateDto,
  GatewayOrPmAmmDto,
  GatewaySimplexDto,
  OracleSourceKind,
  UserRestingOrderDto,
} from "@meridian/sdk/api-types";

export type { CandleSource, OracleSourceKind };

export interface CanvasCandle {
  tsS: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  ema: number;
  source?: CandleSource;
}

export interface SessionTick {
  tsMs: number;
  mark: number;
  index: number;
  prob: number;
}

export interface CanvasBookLevel {
  priceTick: number;
  priceDisplay: number;
  clobDirectLots: number;
  clobSyntheticNoLots: number;
  oraclePeggedLots: number;
  pmAmmCurveLots: number;
  totalLots: number;
  cumulativeLots: number;
}

export interface CanvasConePoint {
  tsS: number;
  medianProb: number;
  upper1Sigma: number;
  lower1Sigma: number;
  upper2Sigma: number;
  lower2Sigma: number;
  lEffRatio: number;
}

export interface FillTapeEntry {
  id: string;
  tsMs: number;
  slot: number;
  marketId: number;
  side: "BUY" | "SELL";
  outcome: "YES" | "NO" | "PERP";
  routeTag: "DIRECT_YES" | "DIRECT_NO" | "MINT" | "MERGE" | "PM_AMM" | "TAIL_LIQ" | "PERP" | "COLLAR";
  priceDisplay: number;
  lots: number;
  usdcNotional: number;
  cuUsed: number;
  isRpi?: boolean;
  isOwn?: boolean;
  maker?: string;
  taker?: string;
}

export interface FastDomRefs {
  markPriceEl: HTMLElement | null;
  indexPriceEl: HTMLElement | null;
  probOrFundingEl: HTMLElement | null;
  lEffEl: HTMLElement | null;
  slotEl: HTMLElement | null;
  latencyEl: HTMLElement | null;
  vaultDriftEl: HTMLElement | null;
  spreadEl: HTMLElement | null;
  scrubHealthLabelEl?: HTMLElement | null;
  scrubHealthValueEl?: HTMLElement | null;
  stressReadoutEl?: HTMLElement | null;
  stressChipEl?: HTMLElement | null;
}

export interface MarketTelemetrySnapshot {
  marketId: number;
  symbol: string;
  instrumentKind: 0 | 1 | 2;
  riskGroupId: number;
  resolutionKind: 0 | 1 | 2;
  markDisplay: number;
  indexDisplay: number;
  emaDisplay: number;
  strikeDisplay: number;
  ammScoreZ: number;
  ammPhiProb: number;
  ammLEffRatio: number;
  ammDynamicFeeBps: number;
  dEffUsd: number;
  openInterestLots: number;
  oiCeilingLots: number;
  expiryTsS: number;
  nowTsS: number;
  slot: number;
  wsLatencyMs: number;
  vaultConservationOk: boolean;
  vaultDriftMicro: number;
  jitosolApyPct: number;
  bids: CanvasBookLevel[];
  asks: CanvasBookLevel[];
  candles: CanvasCandle[];
  basisSpotSeries: Array<{ tsS: number; spot: number; prob: number }>;
  conePoints: CanvasConePoint[];
  fills: FillTapeEntry[];
  /** Honest native-cadence live ticks observed since session start */
  sessionTicks?: SessionTick[];
  sessionStartTsMs?: number;
  liveSeamTsMs?: number;
  liveSeamSlot?: number;
  sparkline?: number[];
  oracleSource?: OracleSourceKind;
  sessionVolumeUsd?: number;
  sessionChangeBps?: number | null;
  change24hBps?: number | null;
  linkedMarketId?: number | null;
  tickSizeMicroUsdc?: number;
  rpiOrderCount?: number;
  ammYesReserve?: number;
  ammNoReserve?: number;
  orPmAmm?: GatewayOrPmAmmDto;
  simplex?: GatewaySimplexDto;
  fundingRate?: GatewayFundingRateDto;
  equation?: GatewayEquationDto;
}

const MAX_SESSION_TICKS = 600;
const MAX_CANDLES = 600;
const MAX_FILLS = 128;
const LIVE_BUCKET_SEC = 5;

function isHistoricalSource(source?: CandleSource): boolean {
  return source === "pyth-benchmarks" || source === "simulated-offline";
}

/**
 * Strictly enforce OHLC invariants (`low <= min(open, close) <= max(open, close) <= high`)
 * and non-negative finite volume on any candle bar.
 */
export function enforceCandleInvariants(raw: CanvasCandle): CanvasCandle {
  const close = Number.isFinite(raw.close) && raw.close > 0 ? raw.close : 0;
  const open = Number.isFinite(raw.open) && raw.open > 0 ? raw.open : close;
  const hiBase = Number.isFinite(raw.high) && raw.high > 0 ? raw.high : Math.max(open, close);
  const loBase = Number.isFinite(raw.low) && raw.low > 0 ? raw.low : Math.min(open, close);
  const high = Math.max(hiBase, loBase, open, close);
  const low = Math.min(loBase, hiBase, open, close);
  const volume = Number.isFinite(raw.volume) && raw.volume > 0 ? raw.volume : 0;
  const ema = Number.isFinite(raw.ema) && raw.ema > 0 ? raw.ema : close;
  return {
    tsS: Math.floor(raw.tsS),
    open,
    high,
    low,
    close,
    volume,
    ema,
    source: raw.source,
  };
}

function dedupeSortedCandles(sorted: readonly CanvasCandle[]): CanvasCandle[] {
  const out: CanvasCandle[] = [];
  for (const c of sorted) {
    const prev = out[out.length - 1];
    if (prev && prev.tsS === c.tsS && isHistoricalSource(prev.source) === isHistoricalSource(c.source)) {
      prev.high = Math.max(prev.high, c.high, prev.open, c.close);
      prev.low = Math.min(prev.low, c.low, prev.open, c.close);
      prev.close = c.close;
      prev.volume = Math.max(prev.volume, c.volume);
      prev.ema = c.ema;
      if (c.source) prev.source = c.source;
    } else {
      out.push({ ...c });
    }
  }
  return out;
}

function mergeCandlesPreservingLive(
  prev: readonly CanvasCandle[] | undefined,
  incoming: readonly CanvasCandle[]
): CanvasCandle[] {
  if (incoming.length === 0) {
    return prev ? prev.map(enforceCandleInvariants) : [];
  }
  const normalizedIncoming = dedupeSortedCandles(
    incoming
      .filter((c) => Number.isFinite(c.tsS) && c.tsS > 0 && Number.isFinite(c.close) && c.close > 0)
      .map(enforceCandleInvariants)
      .sort((a, b) => a.tsS - b.tsS)
  );

  if (normalizedIncoming.length === 0) {
    return prev ? prev.map(enforceCandleInvariants) : [];
  }

  const incomingHasHistorical = normalizedIncoming.some((c) => isHistoricalSource(c.source));
  const firstIncomingTs = normalizedIncoming[0]!.tsS;
  const lastIncomingTs = normalizedIncoming[normalizedIncoming.length - 1]!.tsS;

  const combined: CanvasCandle[] = [];

  // If incoming contains only live bars, preserve earlier historical bars from prev.
  // If incoming supplies historical bars (e.g. Pyth backfill upgrading simulated-offline), incoming replaces old historical bars.
  if (prev && prev.length > 0 && !incomingHasHistorical) {
    for (const p of prev) {
      if (p.tsS < firstIncomingTs && p.close > 0) {
        combined.push(enforceCandleInvariants(p));
      }
    }
  }

  for (const c of normalizedIncoming) {
    combined.push(c);
  }

  // Preserve any newer live SVM bars accumulated in prev since the REST snapshot was generated
  // (skip stale offline/seed outliers diverging >25% from the freshly fetched live seam)
  const lastIncomingClose = normalizedIncoming[normalizedIncoming.length - 1]!.close;
  if (prev && prev.length > 0) {
    for (const p of prev) {
      if (
        !isHistoricalSource(p.source) &&
        p.source !== "simulated-offline" &&
        p.tsS > lastIncomingTs &&
        p.close > 0 &&
        (!(lastIncomingClose > 0) || Math.abs(p.close - lastIncomingClose) / lastIncomingClose < 0.25)
      ) {
        combined.push(enforceCandleInvariants(p));
      }
    }
  }

  const deduped = dedupeSortedCandles(combined.sort((a, b) => a.tsS - b.tsS));
  if (deduped.length > MAX_CANDLES) {
    return deduped.slice(deduped.length - MAX_CANDLES);
  }
  return deduped;
}

function mergeFillsPreservingRecent(
  prev: readonly FillTapeEntry[] | undefined,
  incoming: readonly FillTapeEntry[]
): FillTapeEntry[] {
  if (incoming.length === 0) {
    return prev ? [...prev] : [];
  }
  const seen = new Set<string>();
  const out: FillTapeEntry[] = [];
  for (const f of incoming) {
    if (!seen.has(f.id)) {
      seen.add(f.id);
      out.push(f);
    }
  }
  if (prev) {
    for (const f of prev) {
      if (!seen.has(f.id)) {
        seen.add(f.id);
        out.push(f);
      }
    }
  }
  out.sort((a, b) => b.tsMs - a.tsMs || b.slot - a.slot);
  if (out.length > MAX_FILLS) {
    out.length = MAX_FILLS;
  }
  return out;
}

export class TelemetryRingStore {
  public activeMarketId = 1;
  public chartViewMode: "main" | "basis" = "main";
  public bookDisplayPerspective: "YES" | "NO" = "YES";
  public dirtyChart = true;
  public dirtyBook = true;
  public dirtyDomFast = true;

  /** Interactive Meridian Canvas, SpotStressBar & Composer shared state (zero React churn at 60fps) */
  public scrubShockBps: number | null = null;
  public lastHealthShockBps: number | null = null;
  public lastHealthText = "";
  public lastHealthSeverity: "normal" | "caution" | "danger" = "normal";
  public collarFloorDraftBps: number | null = null;
  public limitDraftPrice: number | null = null;
  public ownOrders: UserRestingOrderDto[] = [];
  public themeEpoch = 0;

  private markets = new Map<number, MarketTelemetrySnapshot>();
  private bookFetchedAtMs = new Map<number, number>();
  private domRefs: FastDomRefs = {
    markPriceEl: null,
    indexPriceEl: null,
    probOrFundingEl: null,
    lEffEl: null,
    slotEl: null,
    latencyEl: null,
    vaultDriftEl: null,
    spreadEl: null,
    scrubHealthLabelEl: null,
    scrubHealthValueEl: null,
    stressReadoutEl: null,
    stressChipEl: null,
  };

  private rafId: number | null = null;
  private chartPainters = new Set<() => void>();
  private bookPainters = new Set<() => void>();
  private themeListeners = new Set<() => void>();
  private scrubListeners = new Set<(shockBps: number | null) => void>();
  private fillListeners = new Set<(marketId: number) => void>();
  private healthDomListeners = new Set<() => void>();

  public registerFastDomRefs(refs: Partial<FastDomRefs>): void {
    Object.assign(this.domRefs, refs);
    this.dirtyDomFast = true;
  }

  /** Direct DOM health update during 60fps Spot-Scrub (ZERO React re-renders). */
  public setScrubHealthDom(
    shockBps: number | null,
    text: string,
    severity: "normal" | "caution" | "danger"
  ): void {
    this.lastHealthShockBps = shockBps === 0 ? null : shockBps;
    this.lastHealthText = text;
    this.lastHealthSeverity = severity;
    if (this.domRefs.scrubHealthLabelEl) {
      this.domRefs.scrubHealthLabelEl.textContent = shockBps ? "Health (sim)" : "Account Health";
    }
    if (this.domRefs.scrubHealthValueEl) {
      this.domRefs.scrubHealthValueEl.textContent =
        severity === "caution" ? `\u25B2 ${text}` : text;
      this.domRefs.scrubHealthValueEl.className =
        severity === "danger"
          ? "num tone-no"
          : severity === "caution"
            ? "num tone-gold"
            : text === "Warming" || text === "\u2014"
              ? "num tone-muted"
              : "num tone-yes";
    }
    for (const listener of this.healthDomListeners) {
      listener();
    }
  }

  /** Direct DOM readout update for docked SpotStressBar (ZERO React re-renders). */
  public setStressReadoutDom(text: string, chipText?: string): void {
    if (this.domRefs.stressReadoutEl) {
      this.domRefs.stressReadoutEl.textContent = text;
    }
    if (chipText !== undefined && this.domRefs.stressChipEl) {
      this.domRefs.stressChipEl.textContent = chipText;
    }
  }

  public registerChartPainter(fn: () => void): () => void {
    this.chartPainters.add(fn);
    this.ensureRaf();
    return () => {
      this.chartPainters.delete(fn);
    };
  }

  public registerBookPainter(fn: () => void): () => void {
    this.bookPainters.add(fn);
    this.ensureRaf();
    return () => {
      this.bookPainters.delete(fn);
    };
  }

  public registerThemeListener(fn: () => void): () => void {
    this.themeListeners.add(fn);
    return () => {
      this.themeListeners.delete(fn);
    };
  }

  public registerScrubListener(fn: (shockBps: number | null) => void): () => void {
    this.scrubListeners.add(fn);
    return () => {
      this.scrubListeners.delete(fn);
    };
  }

  public registerFillListener(fn: (marketId: number) => void): () => void {
    this.fillListeners.add(fn);
    return () => {
      this.fillListeners.delete(fn);
    };
  }

  public registerHealthListener(fn: () => void): () => void {
    this.healthDomListeners.add(fn);
    return () => {
      this.healthDomListeners.delete(fn);
    };
  }

  public notifyThemeChanged(): void {
    this.themeEpoch += 1;
    this.dirtyChart = true;
    this.dirtyBook = true;
    for (const listener of this.themeListeners) {
      listener();
    }
  }

  public bumpThemeEpoch(): void {
    this.notifyThemeChanged();
  }

  public setActiveMarket(marketId: number): void {
    this.activeMarketId = marketId;
    this.dirtyChart = true;
    this.dirtyBook = true;
    this.dirtyDomFast = true;
    for (const listener of this.fillListeners) {
      listener(marketId);
    }
  }

  public setChartViewMode(mode: "main" | "basis"): void {
    this.chartViewMode = mode;
    this.dirtyChart = true;
  }

  public setBookPerspective(perspective: "YES" | "NO"): void {
    this.bookDisplayPerspective = perspective;
    this.dirtyBook = true;
  }

  public setScrubShockBps(shockBps: number | null): void {
    const normalized = shockBps === 0 ? null : shockBps;
    this.scrubShockBps = normalized;
    this.dirtyChart = true;
    for (const listener of this.scrubListeners) {
      listener(normalized);
    }
  }

  public getLastBookFetchMs(marketId: number): number {
    return this.bookFetchedAtMs.get(marketId) ?? 0;
  }

  public setBook(
    marketId: number,
    data: {
      bids: CanvasBookLevel[];
      asks: CanvasBookLevel[];
      slot?: number;
      markDisplay?: number;
      indexDisplay?: number;
      tickSizeMicroUsdc?: number;
      rpiOrderCount?: number;
      symbol?: string;
      instrumentKind?: 0 | 1 | 2;
      riskGroupId?: number;
      resolutionKind?: 0 | 1 | 2;
      dEffUsd?: number;
      openInterestLots?: number;
      ammDynamicFeeBps?: number;
      vaultConservationOk?: boolean;
    }
  ): void {
    const nowMs = Date.now();
    const nowTsS = Math.floor(nowMs / 1000);
    this.bookFetchedAtMs.set(marketId, nowMs);
    if (this.markets.has(marketId)) {
      this.updateBookAndTop(marketId, {
        bids: data.bids,
        asks: data.asks,
        slot: data.slot,
        markDisplay: data.markDisplay,
        indexDisplay: data.indexDisplay,
        tickSizeMicroUsdc: data.tickSizeMicroUsdc,
        rpiOrderCount: data.rpiOrderCount,
        dEffUsd: data.dEffUsd,
        openInterestLots: data.openInterestLots,
        ammDynamicFeeBps: data.ammDynamicFeeBps,
        vaultConservationOk: data.vaultConservationOk,
        nowTsS,
      });
      return;
    }
    const markDisplay = data.markDisplay ?? 0;
    const isBinary = (data.instrumentKind ?? 0) === 1;
    const dEffUsd = data.dEffUsd ?? 0;
    this.upsertMarketTelemetry({
      marketId,
      symbol: data.symbol ?? `#${marketId}`,
      instrumentKind: data.instrumentKind ?? 0,
      riskGroupId: data.riskGroupId ?? 0,
      resolutionKind: data.resolutionKind ?? 0,
      markDisplay,
      indexDisplay: data.indexDisplay ?? markDisplay,
      emaDisplay: markDisplay,
      strikeDisplay: 0,
      ammScoreZ: 0,
      ammPhiProb: isBinary ? markDisplay : 0.5,
      ammLEffRatio: 1,
      ammDynamicFeeBps: data.ammDynamicFeeBps ?? 0,
      dEffUsd,
      openInterestLots: data.openInterestLots ?? 0,
      oiCeilingLots: Math.floor((dEffUsd * 2.5) / Math.max(1, isBinary ? 1 : markDisplay || 1)),
      expiryTsS: 0,
      nowTsS,
      slot: data.slot ?? 0,
      wsLatencyMs: 0,
      vaultConservationOk: data.vaultConservationOk ?? true,
      vaultDriftMicro: 0,
      jitosolApyPct: 0,
      bids: data.bids,
      asks: data.asks,
      candles: [],
      basisSpotSeries: [],
      conePoints: [],
      fills: [],
      tickSizeMicroUsdc: data.tickSizeMicroUsdc,
      rpiOrderCount: data.rpiOrderCount,
    });
  }

  public setCollarFloorDraftBps(floorBps: number | null): void {
    this.collarFloorDraftBps = floorBps;
    this.dirtyChart = true;
  }

  public setLimitDraftPrice(price: number | null): void {
    this.limitDraftPrice = price;
    this.dirtyChart = true;
  }

  public setOwnOrders(orders: UserRestingOrderDto[]): void {
    this.ownOrders = orders;
    this.dirtyChart = true;
    this.dirtyBook = true;
  }

  public getMarketSnapshot(marketId = this.activeMarketId): MarketTelemetrySnapshot | undefined {
    return this.markets.get(marketId);
  }

  public upsertMarketTelemetry(snapshot: MarketTelemetrySnapshot): void {
    const prev = this.markets.get(snapshot.marketId);
    const nowMs = Date.now();
    const sessionStartTsMs = snapshot.sessionStartTsMs ?? prev?.sessionStartTsMs ?? nowMs;
    const sessionTicks = snapshot.sessionTicks
      ? [...snapshot.sessionTicks]
      : prev?.sessionTicks
        ? [...prev.sessionTicks]
        : [];
    if (sessionTicks.length === 0 && snapshot.markDisplay > 0) {
      sessionTicks.push({
        tsMs: nowMs,
        mark: snapshot.markDisplay,
        index: snapshot.indexDisplay,
        prob: snapshot.ammPhiProb,
      });
    }

    const candles = mergeCandlesPreservingLive(prev?.candles, snapshot.candles);
    const fills = mergeFillsPreservingRecent(prev?.fills, snapshot.fills);
    const basisSpotSeries =
      snapshot.basisSpotSeries.length > 0
        ? [...snapshot.basisSpotSeries]
        : prev?.basisSpotSeries
          ? [...prev.basisSpotSeries]
          : [];
    const conePoints =
      snapshot.conePoints.length > 0
        ? [...snapshot.conePoints]
        : prev?.conePoints
          ? [...prev.conePoints]
          : [];

    const merged: MarketTelemetrySnapshot = {
      ...snapshot,
      candles,
      fills,
      basisSpotSeries,
      conePoints,
      sessionStartTsMs,
      sessionTicks,
      liveSeamTsMs: snapshot.liveSeamTsMs ?? prev?.liveSeamTsMs,
      liveSeamSlot: snapshot.liveSeamSlot ?? prev?.liveSeamSlot,
      sparkline:
        snapshot.sparkline && snapshot.sparkline.length > 0
          ? [...snapshot.sparkline]
          : prev?.sparkline,
      oracleSource: snapshot.oracleSource ?? prev?.oracleSource,
      sessionVolumeUsd: snapshot.sessionVolumeUsd ?? prev?.sessionVolumeUsd,
      sessionChangeBps:
        snapshot.sessionChangeBps !== undefined ? snapshot.sessionChangeBps : prev?.sessionChangeBps,
      change24hBps:
        snapshot.change24hBps !== undefined ? snapshot.change24hBps : prev?.change24hBps,
      linkedMarketId:
        snapshot.linkedMarketId !== undefined ? snapshot.linkedMarketId : prev?.linkedMarketId,
    };
    this.markets.set(snapshot.marketId, merged);
    this.bookFetchedAtMs.set(snapshot.marketId, nowMs);

    if (snapshot.marketId === this.activeMarketId) {
      this.dirtyChart = true;
      this.dirtyBook = true;
      this.dirtyDomFast = true;
      if (fills.length > 0) {
        for (const listener of this.fillListeners) {
          listener(snapshot.marketId);
        }
      }
    }
  }

  public updateBookAndTop(
    marketId: number,
    patch: Partial<
      Pick<
        MarketTelemetrySnapshot,
        | "slot"
        | "wsLatencyMs"
        | "markDisplay"
        | "indexDisplay"
        | "emaDisplay"
        | "ammScoreZ"
        | "ammPhiProb"
        | "ammLEffRatio"
        | "ammDynamicFeeBps"
        | "dEffUsd"
        | "openInterestLots"
        | "oiCeilingLots"
        | "vaultConservationOk"
        | "vaultDriftMicro"
        | "bids"
        | "asks"
        | "conePoints"
        | "nowTsS"
        | "tickSizeMicroUsdc"
        | "rpiOrderCount"
        | "ammYesReserve"
        | "ammNoReserve"
        | "orPmAmm"
        | "simplex"
        | "fundingRate"
        | "equation"
        | "liveSeamTsMs"
        | "liveSeamSlot"
        | "sparkline"
        | "oracleSource"
        | "candles"
        | "fills"
      >
    >
  ): void {
    const cur = this.markets.get(marketId);
    if (!cur) return;

    const { candles: patchCandles, fills: patchFills, ...restPatch } = patch;
    Object.assign(cur, restPatch);
    if (patch.bids !== undefined || patch.asks !== undefined) {
      this.bookFetchedAtMs.set(marketId, Date.now());
    }

    if (patchCandles && patchCandles.length > 0) {
      cur.candles = mergeCandlesPreservingLive(cur.candles, patchCandles);
    }
    if (patchFills && patchFills.length > 0) {
      cur.fills = mergeFillsPreservingRecent(cur.fills, patchFills);
      for (const listener of this.fillListeners) {
        listener(marketId);
      }
    }

    if (patch.markDisplay !== undefined && Number.isFinite(patch.markDisplay) && patch.markDisplay > 0) {
      const px = patch.markDisplay;
      const nowMs = Date.now();
      if (!cur.sessionStartTsMs) {
        cur.sessionStartTsMs = nowMs;
      }
      if (!cur.sessionTicks) {
        cur.sessionTicks = [];
      }
      const ticks = cur.sessionTicks;
      const lastTick = ticks[ticks.length - 1];
      const nextIndex = patch.indexDisplay ?? cur.indexDisplay;
      const nextProb = patch.ammPhiProb ?? cur.ammPhiProb;

      // Record native-cadence live observation (coalesce identical within 250ms)
      if (
        !lastTick ||
        nowMs - lastTick.tsMs >= 250 ||
        lastTick.mark !== px ||
        lastTick.index !== nextIndex
      ) {
        ticks.push({
          tsMs: nowMs,
          mark: px,
          index: nextIndex,
          prob: nextProb,
        });
        if (ticks.length > MAX_SESSION_TICKS) {
          ticks.shift();
        }
      }

      // Append live tick into the latest live candle respecting strict OHLC invariants.
      // Never mutate historical `pyth-benchmarks` or `simulated-offline` bars, and never
      // spawn runaway future bars when `bucketS <= last.tsS` on an active live candle!
      const nowS = patch.nowTsS ?? Math.floor(nowMs / 1000);
      const bucketS = Math.floor(nowS / LIVE_BUCKET_SEC) * LIVE_BUCKET_SEC;
      const candles = cur.candles;
      const last = candles[candles.length - 1];
      const lastIsHistorical = isHistoricalSource(last?.source);

      if (last && !lastIsHistorical && bucketS <= last.tsS) {
        last.close = px;
        last.high = Math.max(last.high, last.open, px);
        last.low = Math.min(last.low, last.open, px);
        last.ema = patch.emaDisplay ?? last.ema;
        last.source = last.source ?? "meridian-svm";
      } else {
        if (lastIsHistorical && cur.liveSeamTsMs === undefined) {
          cur.liveSeamTsMs = nowMs;
          cur.liveSeamSlot = cur.slot;
        }
        const openVal = last && last.close > 0 ? last.close : px;
        const nextTsS = last ? Math.max(bucketS, last.tsS + 1) : bucketS;
        candles.push(
          enforceCandleInvariants({
            tsS: nextTsS,
            open: openVal,
            high: Math.max(openVal, px),
            low: Math.min(openVal, px),
            close: px,
            volume: 0,
            ema: patch.emaDisplay ?? px,
            source: "meridian-svm",
          })
        );
        if (candles.length > MAX_CANDLES) {
          candles.shift();
        }
      }

      if (
        cur.basisSpotSeries.length === 0 ||
        cur.basisSpotSeries[cur.basisSpotSeries.length - 1]!.tsS !== bucketS
      ) {
        cur.basisSpotSeries.push({
          tsS: bucketS,
          spot: nextIndex,
          prob: cur.ammPhiProb,
        });
        if (cur.basisSpotSeries.length > MAX_CANDLES) cur.basisSpotSeries.shift();
      } else {
        const bLast = cur.basisSpotSeries[cur.basisSpotSeries.length - 1]!;
        bLast.spot = nextIndex;
        bLast.prob = cur.ammPhiProb;
      }
    }

    if (marketId === this.activeMarketId) {
      this.dirtyChart = true;
      this.dirtyBook = true;
      this.dirtyDomFast = true;
    }
  }

  public pushFill(marketId: number, fill: FillTapeEntry): void {
    const cur = this.markets.get(marketId);
    if (!cur) return;

    const existingIdx = cur.fills.findIndex((f) => f.id === fill.id);
    if (existingIdx !== -1) {
      return;
    }
    cur.fills.unshift(fill);
    if (cur.fills.length > MAX_FILLS) {
      cur.fills.length = MAX_FILLS;
    }

    const px = fill.priceDisplay;
    const fillTsS = Math.floor(fill.tsMs / 1000);
    const bucketS = Math.floor(fillTsS / LIVE_BUCKET_SEC) * LIVE_BUCKET_SEC;
    const lastCandle = cur.candles[cur.candles.length - 1];
    const lastIsHistorical = isHistoricalSource(lastCandle?.source);
    const isStaleBackfill =
      lastCandle !== undefined && fillTsS < lastCandle.tsS - LIVE_BUCKET_SEC;

    if (!isStaleBackfill) {
      if (lastCandle && !lastIsHistorical && bucketS <= lastCandle.tsS) {
        lastCandle.volume += Math.max(0, fill.lots);
        if (Number.isFinite(px) && px > 0) {
          lastCandle.close = px;
          lastCandle.high = Math.max(lastCandle.high, lastCandle.open, px);
          lastCandle.low = Math.min(lastCandle.low, lastCandle.open, px);
        }
      } else if (Number.isFinite(px) && px > 0) {
        if (lastIsHistorical && cur.liveSeamTsMs === undefined) {
          cur.liveSeamTsMs = fill.tsMs;
          cur.liveSeamSlot = fill.slot;
        }
        const openVal = lastCandle && lastCandle.close > 0 ? lastCandle.close : px;
        const nextTsS = lastCandle ? Math.max(bucketS, lastCandle.tsS + 1) : bucketS;
        cur.candles.push(
          enforceCandleInvariants({
            tsS: nextTsS,
            open: openVal,
            high: Math.max(openVal, px),
            low: Math.min(openVal, px),
            close: px,
            volume: Math.max(0, fill.lots),
            ema: cur.emaDisplay > 0 ? cur.emaDisplay : px,
            source: "meridian-svm",
          })
        );
        if (cur.candles.length > MAX_CANDLES) {
          cur.candles.shift();
        }
      } else if (lastCandle) {
        lastCandle.volume += Math.max(0, fill.lots);
      }
    }

    if (marketId === this.activeMarketId) {
      this.dirtyChart = true;
      this.dirtyBook = true;
    }
    for (const listener of this.fillListeners) {
      listener(marketId);
    }
  }

  public start(): void {
    this.ensureRaf();
  }

  public stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  public reset(): void {
    this.stop();
    this.activeMarketId = 1;
    this.chartViewMode = "main";
    this.bookDisplayPerspective = "YES";
    this.dirtyChart = true;
    this.dirtyBook = true;
    this.dirtyDomFast = true;
    this.scrubShockBps = null;
    this.lastHealthShockBps = null;
    this.lastHealthText = "";
    this.lastHealthSeverity = "normal";
    this.collarFloorDraftBps = null;
    this.limitDraftPrice = null;
    this.ownOrders = [];
    this.themeEpoch = 0;
    this.markets.clear();
    this.bookFetchedAtMs.clear();
  }

  private ensureRaf(): void {
    if (this.rafId !== null || typeof requestAnimationFrame !== "function") return;
    const tick = () => {
      if (this.dirtyDomFast) {
        this.dirtyDomFast = false;
        this.flushFastDom();
      }
      if (this.dirtyChart) {
        this.dirtyChart = false;
        for (const paint of this.chartPainters) {
          paint();
        }
      }
      if (this.dirtyBook) {
        this.dirtyBook = false;
        for (const paint of this.bookPainters) {
          paint();
        }
      }
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  private flushFastDom(): void {
    const snap = this.markets.get(this.activeMarketId);
    if (!snap) return;

    const isBinary = snap.instrumentKind === 1;
    if (this.domRefs.markPriceEl) {
      this.domRefs.markPriceEl.textContent = isBinary
        ? `${(snap.markDisplay * 100).toFixed(2)}\u00A2`
        : `$${snap.markDisplay.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    }
    if (this.domRefs.indexPriceEl) {
      this.domRefs.indexPriceEl.textContent = `$${snap.indexDisplay.toLocaleString("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
    }
    if (this.domRefs.probOrFundingEl) {
      this.domRefs.probOrFundingEl.textContent = isBinary
        ? `${(snap.ammPhiProb * 100).toFixed(2)}%`
        : `OI ${snap.openInterestLots.toLocaleString("en-US")}`;
    }
    if (this.domRefs.lEffEl) {
      this.domRefs.lEffEl.textContent = isBinary
        ? `${(snap.ammLEffRatio * 100).toFixed(1)}% depth`
        : `${((snap.openInterestLots / Math.max(snap.oiCeilingLots, 1)) * 100).toFixed(1)}% cap`;
    }
    if (this.domRefs.slotEl) {
      this.domRefs.slotEl.textContent = `Slot ${snap.slot.toLocaleString("en-US")}`;
    }
    if (this.domRefs.latencyEl) {
      this.domRefs.latencyEl.textContent = `${snap.wsLatencyMs.toFixed(0)}ms`;
    }
    if (this.domRefs.vaultDriftEl) {
      this.domRefs.vaultDriftEl.textContent = snap.vaultConservationOk
        ? `Balanced · slot ${snap.slot}`
        : `Drift ${snap.vaultDriftMicro}`;
    }
    if (this.domRefs.spreadEl) {
      const bestBid = snap.bids[0]?.priceDisplay ?? 0;
      const bestAsk = snap.asks[0]?.priceDisplay ?? 0;
      if (bestBid > 0 && bestAsk > 0) {
        const sp = Math.max(0, bestAsk - bestBid);
        this.domRefs.spreadEl.textContent = isBinary
          ? `${(sp * 100).toFixed(2)}\u00A2`
          : `$${sp.toFixed(2)}`;
      } else {
        this.domRefs.spreadEl.textContent = "\u2014";
      }
    }
  }
}

export const telemetryStore = new TelemetryRingStore();

/**
 * Pure local standard normal CDF Phi(z) used solely for smooth 2D canvas pixel projection
 * between discrete Q64.64 points supplied by @meridian/sdk & indexer-api.
 */
export function normalCdfDisplay(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804014327 * Math.exp(-0.5 * z * z);
  const p =
    d *
    t *
    (0.31938153 +
      t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}
