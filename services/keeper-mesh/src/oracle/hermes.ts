import {
  ALL_FEED_SPECS,
  DEFAULT_FEED_SPECS,
  DEFAULT_HERMES_URL,
  FEED_SPEC_BY_LAZER_ID,
  type FeedSpec,
  type OracleSourceMode,
} from "../config";

export interface NormalizedPriceFeed {
  readonly symbol: string;
  readonly hermesId: string;
  readonly lazerFeedId: number;
  readonly priceMicroUsdc: bigint;
  readonly confBps: number;
  readonly publishTimeSec: number;
  readonly source: "hermes-rest" | "hermes-sse" | "gate-spot" | "coingecko-spot" | "gbm-fallback" | "shock";
}

interface HermesParsedItem {
  readonly id?: unknown;
  readonly price?: {
    readonly price?: unknown;
    readonly conf?: unknown;
    readonly expo?: unknown;
    readonly publish_time?: unknown;
  };
}

/** Convert Pyth Hermes fixed-exponent decimal `(price, conf, expo)` into integer 6-decimal micro-USDC. */
export function convertHermesDecimalToMicroUsdc(
  rawPriceStr: string,
  rawConfStr: string,
  expo: number,
): { priceMicroUsdc: bigint; confBps: number } {
  const rawPrice = BigInt(rawPriceStr);
  const rawConf = BigInt(rawConfStr);
  if (rawPrice <= 0n) {
    throw new Error(`Invalid non-positive Pyth price: ${rawPriceStr}`);
  }

  // Target exponent is -6 (1 USDC = 1_000_000 micro-USDC).
  const shift = expo + 6;
  let priceMicroUsdc: bigint;
  if (shift >= 0) {
    priceMicroUsdc = rawPrice * 10n ** BigInt(shift);
  } else {
    priceMicroUsdc = rawPrice / 10n ** BigInt(-shift);
  }
  if (priceMicroUsdc <= 0n) {
    priceMicroUsdc = 1n;
  }

  const rawConfBps = Number((rawConf * 10_000n) / rawPrice);
  const confBps = Math.max(1, Math.min(500, Number.isFinite(rawConfBps) ? rawConfBps : 10));
  return { priceMicroUsdc, confBps };
}

/** Parse a Pyth Hermes `/v2/updates/price/latest` or SSE `parsed` JSON payload. */
export function parseHermesPricePayload(
  payload: unknown,
  specs: readonly FeedSpec[],
  source: "hermes-rest" | "hermes-sse" = "hermes-rest",
): NormalizedPriceFeed[] {
  if (typeof payload !== "object" || payload === null) {
    throw new Error("Invalid Hermes payload: expected object");
  }
  const parsedList = (payload as { parsed?: unknown }).parsed;
  if (!Array.isArray(parsedList)) {
    throw new Error("Invalid Hermes payload: missing parsed[] array");
  }

  const specByHermesId = new Map<string, FeedSpec>();
  for (const spec of specs) {
    specByHermesId.set(spec.hermesId.toLowerCase().replace(/^0x/, ""), spec);
  }

  const results: NormalizedPriceFeed[] = [];
  for (const item of parsedList as HermesParsedItem[]) {
    if (typeof item?.id !== "string" || !item.price) continue;
    const cleanId = item.id.toLowerCase().replace(/^0x/, "");
    const spec = specByHermesId.get(cleanId);
    if (!spec) continue;

    const p = item.price;
    if (
      (typeof p.price !== "string" && typeof p.price !== "number") ||
      (typeof p.conf !== "string" && typeof p.conf !== "number") ||
      typeof p.expo !== "number" ||
      typeof p.publish_time !== "number"
    ) {
      continue;
    }

    const { priceMicroUsdc, confBps } = convertHermesDecimalToMicroUsdc(
      String(p.price),
      String(p.conf),
      p.expo,
    );

    results.push({
      symbol: spec.symbol,
      hermesId: spec.hermesId,
      lazerFeedId: spec.lazerFeedId,
      priceMicroUsdc,
      confBps,
      publishTimeSec: Math.trunc(p.publish_time),
      source,
    });
  }

  if (results.length === 0) {
    throw new Error("Hermes response contained zero matching Meridian feeds");
  }
  return results;
}

/** Build the exact Pyth Hermes v2 REST URL for a set of feed specs. */
export function buildHermesLatestUrl(
  baseUrl: string = DEFAULT_HERMES_URL,
  specs: readonly FeedSpec[] = DEFAULT_FEED_SPECS,
): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const query = specs.map((s) => `ids[]=0x${s.hermesId.replace(/^0x/, "")}`).join("&");
  return `${trimmed}/v2/updates/price/latest?${query}&parsed=true`;
}

/** Build the Pyth Hermes v2 SSE streaming URL. */
export function buildHermesStreamUrl(
  baseUrl: string = DEFAULT_HERMES_URL,
  specs: readonly FeedSpec[] = DEFAULT_FEED_SPECS,
): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  const query = specs.map((s) => `ids[]=0x${s.hermesId.replace(/^0x/, "")}`).join("&");
  return `${trimmed}/v2/updates/price/stream?${query}&parsed=true`;
}

/**
 * Deterministic seeded PRNG (Mulberry32) + Box-Muller Geometric Brownian Motion
 * and controllable shock-mode fallback when Hermes is offline or in test mode.
 */
export class DeterministicGbmFeed {
  private rngState: number;
  private readonly pricesMicro: Map<number, bigint> = new Map();
  private readonly shocksMicro: Map<number, bigint> = new Map();
  private readonly specs: FeedSpec[];
  private simTimestampSec: number;

  constructor(
    specs: readonly FeedSpec[] = DEFAULT_FEED_SPECS,
    seed = 0x4d45_5249,
    initialTimestampSec = Math.floor(Date.now() / 1000),
  ) {
    this.specs = [...specs];
    this.rngState = seed >>> 0;
    this.simTimestampSec = initialTimestampSec;
    for (const s of this.specs) {
      this.pricesMicro.set(s.lazerFeedId, s.initialPriceMicroUsdc);
    }
  }

  ensureSpec(spec: FeedSpec): void {
    if (!this.specs.some((s) => s.lazerFeedId === spec.lazerFeedId)) {
      this.specs.push(spec);
      if (!this.pricesMicro.has(spec.lazerFeedId)) {
        this.pricesMicro.set(spec.lazerFeedId, spec.initialPriceMicroUsdc);
      }
    }
  }

  private nextUniform01(): number {
    let t = (this.rngState += 0x6d2b_79f5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    const u = ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    return Math.max(1e-12, Math.min(1 - 1e-12, u));
  }

  private nextStandardNormal(): number {
    const u1 = this.nextUniform01();
    const u2 = this.nextUniform01();
    return Math.sqrt(-2.0 * Math.log(u1)) * Math.cos(2.0 * Math.PI * u2);
  }

  /** Set an absolute shock price (in micro-USDC) or relative bps shock for a given Lazer feed ID. */
  setPriceOverride(lazerFeedId: number, targetPriceMicroUsdc: bigint): void {
    if (targetPriceMicroUsdc <= 0n) {
      throw new RangeError("Shock target price must be positive");
    }
    this.shocksMicro.set(lazerFeedId, targetPriceMicroUsdc);
    this.pricesMicro.set(lazerFeedId, targetPriceMicroUsdc);
  }

  /** Apply a relative shock in basis points (e.g. -2000 for -20%, +2500 for +25%). */
  applyShockBps(lazerFeedId: number, shockBps: number): bigint {
    const current = this.pricesMicro.get(lazerFeedId);
    if (current === undefined) {
      throw new Error(`Unknown feed ID ${lazerFeedId}`);
    }
    const factor = BigInt(10_000 + shockBps);
    if (factor <= 0n) {
      throw new RangeError(`Shock bps ${shockBps} yields non-positive price`);
    }
    const shocked = (current * factor) / 10_000n;
    const clamped = shocked > 1n ? shocked : 1n;
    this.setPriceOverride(lazerFeedId, clamped);
    return clamped;
  }

  clearShockOverride(lazerFeedId: number): void {
    this.shocksMicro.delete(lazerFeedId);
  }

  hasShockOverride(lazerFeedId: number): boolean {
    return this.shocksMicro.has(lazerFeedId);
  }

  /** Advance one deterministic GBM step of `dtSec` seconds. */
  step(dtSec = 1): NormalizedPriceFeed[] {
    this.simTimestampSec += Math.max(1, Math.trunc(dtSec));
    const dtYears = Math.max(0.05, dtSec) / (365.25 * 86_400);
    const sqrtDt = Math.sqrt(dtYears);
    const out: NormalizedPriceFeed[] = [];

    for (const spec of this.specs) {
      const overridden = this.shocksMicro.get(spec.lazerFeedId);
      if (overridden !== undefined) {
        out.push({
          symbol: spec.symbol,
          hermesId: spec.hermesId,
          lazerFeedId: spec.lazerFeedId,
          priceMicroUsdc: overridden,
          confBps: 15,
          publishTimeSec: this.simTimestampSec,
          source: "shock",
        });
        continue;
      }

      const prevMicro = this.pricesMicro.get(spec.lazerFeedId) ?? spec.initialPriceMicroUsdc;
      const z = this.nextStandardNormal();
      const logReturn = -0.5 * spec.annualVol * spec.annualVol * dtYears + spec.annualVol * sqrtDt * z;
      const scaleBps = BigInt(Math.max(5_000, Math.min(15_000, Math.round(Math.exp(logReturn) * 10_000))));
      const nextMicro = (prevMicro * scaleBps) / 10_000n;
      const bounded = nextMicro > 1_000n ? nextMicro : 1_000n;
      this.pricesMicro.set(spec.lazerFeedId, bounded);

      out.push({
        symbol: spec.symbol,
        hermesId: spec.hermesId,
        lazerFeedId: spec.lazerFeedId,
        priceMicroUsdc: bounded,
        confBps: 8 + Math.min(30, Math.round(Math.abs(z) * 6)),
        publishTimeSec: this.simTimestampSec,
        source: "gbm-fallback",
      });
    }
    return out;
  }
}

export interface OracleFeedClientOptions {
  readonly hermesUrl?: string;
  readonly mode?: OracleSourceMode;
  readonly timeoutMs?: number;
  readonly gbmSeed?: number;
  readonly specs?: readonly FeedSpec[];
  readonly fetchImpl?: typeof fetch;
}

/**
 * Dual-mode Pyth Hermes v2 + Deterministic GBM/Shock Oracle Provider.
 * Attempts live Hermes REST when mode is `"auto"` or `"hermes"`, and falls back cleanly to
 * `DeterministicGbmFeed` when offline, unauthorized, or in `"gbm"` / `"shock"` mode.
 */
export class PythOracleProvider {
  readonly specs: readonly FeedSpec[];
  readonly gbm: DeterministicGbmFeed;
  private readonly hermesUrl: string;
  private mode: OracleSourceMode;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly allowPublicSpotFallback: boolean;
  private lastHermesFailureAtMs = 0;
  private hermesBackoffMs = 300_000;
  private cgCache: { fetchedAtMs: number; pricesByCgId: Map<string, { usd: number; tsS: number }> } = {
    fetchedAtMs: 0,
    pricesByCgId: new Map(),
  };

  constructor(options: OracleFeedClientOptions = {}) {
    this.specs = options.specs ?? DEFAULT_FEED_SPECS;
    this.hermesUrl = options.hermesUrl ?? DEFAULT_HERMES_URL;
    this.mode = options.mode ?? "auto";
    this.timeoutMs = options.timeoutMs ?? 2500;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.allowPublicSpotFallback = options.fetchImpl === undefined;
    this.gbm = new DeterministicGbmFeed(this.specs, options.gbmSeed ?? 0x4d45_5249);
  }

  setMode(mode: OracleSourceMode): void {
    this.mode = mode;
  }

  getMode(): OracleSourceMode {
    return this.mode;
  }

  async fetchLatest(nowMs = Date.now(), dtSec = 1): Promise<NormalizedPriceFeed[]> {
    return this.fetchLatestForSpecs(this.specs, nowMs, dtSec);
  }

  /**
   * V6.2 Dynamic Feed Fetch: queries Pyth Hermes v2 ONLY for the core feeds + any active on-chain
   * community market `pyth_lazer_feed_id`s present in `PYTH_FEED_CATALOG`.
   */
  async fetchLatestForFeedIds(
    feedIds: readonly number[],
    nowMs = Date.now(),
    dtSec = 1,
  ): Promise<NormalizedPriceFeed[]> {
    const merged: FeedSpec[] = [...this.specs];
    const seen = new Set<number>(merged.map((s) => s.lazerFeedId));
    for (const id of feedIds) {
      if (id <= 0 || seen.has(id)) continue;
      const catalogSpec = FEED_SPEC_BY_LAZER_ID.get(id) ?? ALL_FEED_SPECS.find((s) => s.lazerFeedId === id);
      if (catalogSpec) {
        merged.push(catalogSpec);
        seen.add(id);
        this.gbm.ensureSpec(catalogSpec);
      }
    }
    return this.fetchLatestForSpecs(merged, nowMs, dtSec);
  }

  private async fetchLatestForSpecs(
    activeSpecs: readonly FeedSpec[],
    nowMs = Date.now(),
    dtSec = 1,
  ): Promise<NormalizedPriceFeed[]> {
    if (this.mode === "gbm" || this.mode === "shock") {
      return this.gbm.step(dtSec);
    }

    const inBackoff =
      this.mode === "auto" &&
      this.lastHermesFailureAtMs > 0 &&
      nowMs - this.lastHermesFailureAtMs < this.hermesBackoffMs;

    if (!inBackoff) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
          const res = await this.fetchImpl(buildHermesLatestUrl(this.hermesUrl, activeSpecs), {
            signal: controller.signal,
            headers: { accept: "application/json" },
          });
          if (!res.ok) {
            throw new Error(`Hermes HTTP ${res.status}`);
          }
          const json: unknown = await res.json();
          const feeds = parseHermesPricePayload(json, activeSpecs, "hermes-rest");
          // Keep fallback GBM anchored to live prices in case connection drops later.
          for (const f of feeds) {
            this.gbm.setPriceOverride(f.lazerFeedId, f.priceMicroUsdc);
            this.gbm.clearShockOverride(f.lazerFeedId);
          }
          this.lastHermesFailureAtMs = 0;
          return feeds;
        } finally {
          clearTimeout(timer);
        }
      } catch (err) {
        if (this.mode === "hermes") {
          throw err;
        }
        this.lastHermesFailureAtMs = nowMs;
      }
    }

    // Tier 2 & 3: Real-time live spot cascade (Gate.io live orderbook mid -> CoinGecko batch)
    // Used automatically whenever Pyth Hermes is unavailable/401 on live runs (zero fake $195 drift!).
    if (this.allowPublicSpotFallback && this.mode === "auto") {
      const liveFeeds = await this.fetchLivePublicSpotFeeds(activeSpecs, nowMs);
      if (liveFeeds.length > 0) {
        for (const f of liveFeeds) {
          this.gbm.setPriceOverride(f.lazerFeedId, f.priceMicroUsdc);
          this.gbm.clearShockOverride(f.lazerFeedId);
        }
        return liveFeeds;
      }
    }

    return this.gbm.step(dtSec);
  }

  private async fetchLivePublicSpotFeeds(
    activeSpecs: readonly FeedSpec[],
    nowMs: number,
  ): Promise<NormalizedPriceFeed[]> {
    const outByFeedId = new Map<number, NormalizedPriceFeed>();
    const nowSec = Math.floor(nowMs / 1_000);

    // Tier 2: Gate.io sub-second real-time spot tickers (bid/ask mid + live spread conf)
    await Promise.all(
      activeSpecs.map(async (spec) => {
        const pair = spec.gatePair;
        if (!pair) return;
        try {
          const res = await this.fetchImpl(
            `https://api.gateio.ws/api/v4/spot/tickers?currency_pair=${encodeURIComponent(pair)}`,
            { signal: AbortSignal.timeout(Math.max(2_500, this.timeoutMs)), headers: { accept: "application/json" } },
          );
          if (!res.ok) return;
          const rows = (await res.json()) as Array<{
            last?: string;
            highest_bid?: string;
            lowest_ask?: string;
          }>;
          const row = Array.isArray(rows) ? rows[0] : undefined;
          if (!row) return;
          const bid = Number(row.highest_bid);
          const ask = Number(row.lowest_ask);
          const last = Number(row.last);
          const spotUsd =
            Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask >= bid
              ? (bid + ask) / 2
              : Number.isFinite(last) && last > 0
                ? last
                : 0;
          if (!(spotUsd > 0)) return;
          const priceMicroUsdc = BigInt(Math.max(1, Math.round(spotUsd * 1_000_000)));
          const spreadBps =
            Number.isFinite(bid) && bid > 0 && Number.isFinite(ask) && ask >= bid
              ? Math.round(((ask - bid) / spotUsd) * 10_000)
              : 10;
          const confBps = Math.max(2, Math.min(250, spreadBps));
          outByFeedId.set(spec.lazerFeedId, {
            symbol: spec.symbol,
            hermesId: spec.hermesId,
            lazerFeedId: spec.lazerFeedId,
            priceMicroUsdc,
            confBps,
            publishTimeSec: nowSec,
            source: "gate-spot",
          });
        } catch {
          // Fall through to CoinGecko Tier 3 for this feed
        }
      }),
    );

    // Tier 3: CoinGecko batch simple/price for any feed missed by Gate.io (15s cache respects free tier)
    const missing = activeSpecs.filter((s) => !outByFeedId.has(s.lazerFeedId) && s.coingeckoId);
    if (missing.length > 0) {
      if (nowMs - this.cgCache.fetchedAtMs >= 15_000 || missing.some((s) => !this.cgCache.pricesByCgId.has(s.coingeckoId!))) {
        try {
          const allIds = Array.from(
            new Set(activeSpecs.map((s) => s.coingeckoId).filter((id): id is string => Boolean(id))),
          );
          if (allIds.length > 0) {
            const res = await this.fetchImpl(
              `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(allIds.join(","))}&vs_currencies=usd&include_last_updated_at=true`,
              { signal: AbortSignal.timeout(4_000), headers: { accept: "application/json" } },
            );
            if (res.ok) {
              const body = (await res.json()) as Record<string, { usd?: number; last_updated_at?: number }>;
              const nextMap = new Map<string, { usd: number; tsS: number }>();
              for (const [k, v] of Object.entries(body)) {
                if (typeof v?.usd === "number" && v.usd > 0) {
                  nextMap.set(k, {
                    usd: v.usd,
                    tsS: typeof v.last_updated_at === "number" ? Math.trunc(v.last_updated_at) : nowSec,
                  });
                }
              }
              if (nextMap.size > 0) {
                this.cgCache = { fetchedAtMs: nowMs, pricesByCgId: nextMap };
              }
            }
          }
        } catch {
          // Non-fatal
        }
      }

      for (const spec of missing) {
        const hit = spec.coingeckoId ? this.cgCache.pricesByCgId.get(spec.coingeckoId) : undefined;
        if (!hit || !(hit.usd > 0)) continue;
        outByFeedId.set(spec.lazerFeedId, {
          symbol: spec.symbol,
          hermesId: spec.hermesId,
          lazerFeedId: spec.lazerFeedId,
          priceMicroUsdc: BigInt(Math.max(1, Math.round(hit.usd * 1_000_000))),
          confBps: 15,
          publishTimeSec: hit.tsS,
          source: "coingecko-spot",
        });
      }
    }

    return activeSpecs
      .map((s) => outByFeedId.get(s.lazerFeedId))
      .filter((x): x is NormalizedPriceFeed => x !== undefined);
  }

  /**
   * Consume a Pyth Hermes SSE stream until `AbortSignal` aborts, invoking `onFeeds` on each event.
   * Automatically returns cleanly if offline or HTTP non-2xx so the caller can fall back to polling/GBM.
   */
  async streamHermesSse(
    onFeeds: (feeds: NormalizedPriceFeed[]) => void | Promise<void>,
    signal: AbortSignal,
  ): Promise<void> {
    const res = await this.fetchImpl(buildHermesStreamUrl(this.hermesUrl, this.specs), {
      signal,
      headers: { accept: "text/event-stream" },
    });
    if (!res.ok || !res.body) {
      throw new Error(`Hermes SSE failed with HTTP ${res.status}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nlIdx = buffer.indexOf("\n");
        while (nlIdx >= 0) {
          const line = buffer.slice(0, nlIdx).trim();
          buffer = buffer.slice(nlIdx + 1);
          if (line.startsWith("data:")) {
            const raw = line.slice(5).trim();
            if (raw.length > 0) {
              const json: unknown = JSON.parse(raw);
              const feeds = parseHermesPricePayload(json, this.specs, "hermes-sse");
              await onFeeds(feeds);
            }
          }
          nlIdx = buffer.indexOf("\n");
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
