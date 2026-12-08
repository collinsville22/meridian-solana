import { describe, expect, test } from "bun:test";
import {
  CANDLE_TIMEFRAME_SPECS,
  aggregateCandleTicksToTimeframe,
  candleBucketStartMs,
  normalizeCandleTimeframe,
  sanitizeCandlesStrict,
  startIndexerServer,
  type CandleTimeframeKey,
} from "../src/server";
import type { CandleTickDto } from "../src/projector";

const ALL_TFS: readonly CandleTimeframeKey[] = ["1m", "5m", "15m", "1h", "4h", "1d", "1w"];

function assertStrictCandles(candles: readonly CandleTickDto[]): void {
  expect(candles.length).toBeGreaterThanOrEqual(2);
  for (let i = 0; i < candles.length; i += 1) {
    const b = candles[i]!;
    expect(Number.isFinite(b.tsMs)).toBe(true);
    expect(b.tsMs).toBeGreaterThan(0);
    expect(b.open).toBeGreaterThan(0);
    expect(b.high).toBeGreaterThan(0);
    expect(b.low).toBeGreaterThan(0);
    expect(b.close).toBeGreaterThan(0);
    expect(b.low).toBeLessThanOrEqual(b.open);
    expect(b.low).toBeLessThanOrEqual(b.close);
    expect(b.high).toBeGreaterThanOrEqual(b.open);
    expect(b.high).toBeGreaterThanOrEqual(b.close);
    expect(b.volumeLots).toBeGreaterThanOrEqual(0);
    if (i > 0) {
      expect(b.tsMs).toBeGreaterThan(candles[i - 1]!.tsMs);
    }
  }
}

describe("V7.5 Multi-Interval Real OHLCV Candle Endpoint", () => {
  test("maps all 7 timeframes to exact Gate.io intervals, limits, and TTL tiers", () => {
    expect(normalizeCandleTimeframe("1m")).toBe("1m");
    expect(normalizeCandleTimeframe("5m")).toBe("5m");
    expect(normalizeCandleTimeframe("15m")).toBe("15m");
    expect(normalizeCandleTimeframe("1h")).toBe("1h");
    expect(normalizeCandleTimeframe("4h")).toBe("4h");
    expect(normalizeCandleTimeframe("1D")).toBe("1d");
    expect(normalizeCandleTimeframe("1W")).toBe("1w");
    expect(normalizeCandleTimeframe("2h")).toBeNull();
    expect(normalizeCandleTimeframe("")).toBeNull();

    expect(CANDLE_TIMEFRAME_SPECS["1m"]).toMatchObject({ gateInterval: "1m", limit: 300, ttlMs: 30_000 });
    expect(CANDLE_TIMEFRAME_SPECS["5m"]).toMatchObject({ gateInterval: "5m", limit: 288, ttlMs: 30_000 });
    expect(CANDLE_TIMEFRAME_SPECS["15m"]).toMatchObject({ gateInterval: "15m", limit: 288, ttlMs: 120_000 });
    expect(CANDLE_TIMEFRAME_SPECS["1h"]).toMatchObject({ gateInterval: "1h", limit: 336, ttlMs: 120_000 });
    expect(CANDLE_TIMEFRAME_SPECS["4h"]).toMatchObject({ gateInterval: "4h", limit: 360, ttlMs: 600_000 });
    expect(CANDLE_TIMEFRAME_SPECS["1d"]).toMatchObject({ gateInterval: "1d", limit: 365, ttlMs: 600_000 });
    expect(CANDLE_TIMEFRAME_SPECS["1w"]).toMatchObject({ gateInterval: "7d", limit: 156, ttlMs: 600_000 });
  });

  test("sanitizeCandlesStrict repairs inverted OHLC, deduplicates timestamps, and sorts strictly ascending", () => {
    const raw: CandleTickDto[] = [
      { tsMs: 3_000, slot: 1, open: 100, high: 95, low: 105, close: 102, volumeLots: -5 },
      { tsMs: 1_000, slot: 0, open: 90, high: 92, low: 88, close: 91, volumeLots: 12 },
      { tsMs: 1_000, slot: 2, open: 91, high: 94, low: 89, close: 93, volumeLots: 20 },
      { tsMs: 2_000, slot: 0, open: -1, high: 10, low: 5, close: 7, volumeLots: 1 },
      { tsMs: 0, slot: 0, open: 10, high: 12, low: 9, close: 11, volumeLots: 1 },
    ];
    const clean = sanitizeCandlesStrict(raw);
    expect(clean.length).toBe(2);
    expect(clean[0]!.tsMs).toBe(1_000);
    expect(clean[0]!.open).toBe(90);
    expect(clean[0]!.high).toBe(94);
    expect(clean[0]!.low).toBe(88);
    expect(clean[0]!.close).toBe(93);
    expect(clean[0]!.volumeLots).toBe(20);
    expect(clean[1]!.tsMs).toBe(3_000);
    expect(clean[1]!.high).toBe(105);
    expect(clean[1]!.low).toBe(95);
    expect(clean[1]!.volumeLots).toBe(0);
    assertStrictCandles(clean);

    // Weekly alignment hits Monday 00:00 UTC (`ts % 604800 === 345600`)
    const monMs = candleBucketStartMs(1_795_478_400_000, "1w");
    expect((monMs / 1_000) % 604_800).toBe(345_600);

    // Aggregate 1h bars into 4h
    const hourly: CandleTickDto[] = Array.from({ length: 8 }, (_, i) => ({
      tsMs: (1_700_006_400 + i * 3_600) * 1_000,
      slot: 0,
      open: 100 + i,
      high: 102 + i,
      low: 99 + i,
      close: 101 + i,
      volumeLots: 10,
      source: "pyth-benchmarks",
    }));
    const agg4h = aggregateCandleTicksToTimeframe(hourly, "4h");
    expect(agg4h.length).toBe(2);
    assertStrictCandles(agg4h);
  });

  test("serves all 7 timeframes with Gate.io mapping, TTL caching, singleflight coalescing, Formula Perps derivation, and live SVM mark seam", async () => {
    const gateHits: Array<{ pair: string; interval: string; limit: string }> = [];
    const mockGate = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const u = new URL(req.url);
        const pair = u.searchParams.get("currency_pair") ?? "";
        const interval = u.searchParams.get("interval") ?? "5m";
        const limitStr = u.searchParams.get("limit") ?? "288";
        gateHits.push({ pair, interval, limit: limitStr });
        await Bun.sleep(25); // allow concurrent singleflight coalescing verification

        const stepByIv: Record<string, number> = {
          "1m": 60,
          "5m": 300,
          "15m": 900,
          "1h": 3_600,
          "4h": 14_400,
          "1d": 86_400,
          "7d": 604_800,
        };
        const step = stepByIv[interval] ?? 300;
        const count = Math.min(400, Number(limitStr) || 50);
        const basePrice = pair === "ETH_USDT" ? 3_200 : pair === "BTC_USDT" ? 94_000 : 180;
        const nowS = Math.floor(Date.now() / 1_000);
        const alignedNow =
          interval === "7d"
            ? Math.floor((nowS - 345_600) / 604_800) * 604_800 + 345_600
            : Math.floor(nowS / step) * step;

        const rows: string[][] = [];
        for (let i = 0; i < count; i += 1) {
          const ts = alignedNow - (count - 1 - i) * step;
          const o = basePrice * (0.96 + (0.04 * i) / Math.max(1, count));
          const c = o * (1 + (i % 2 === 0 ? 0.004 : -0.003));
          const h = Math.max(o, c) * 1.003;
          const l = Math.min(o, c) * 0.997;
          // Gate.io tuple: [ts_sec, quote_vol, close, high, low, open, base_vol, is_closed]
          rows.push([
            String(ts),
            String((120 + i) * c),
            c.toFixed(4),
            h.toFixed(4),
            l.toFixed(4),
            o.toFixed(4),
            String(120 + i),
            "true",
          ]);
        }
        return new Response(JSON.stringify(rows), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    const rt = startIndexerServer({
      port: 0,
      richDemo: true,
      bootSolSpotUsd: 185,
      bootEthSpotUsd: 3_200,
      gateioBaseUrl: `http://127.0.0.1:${mockGate.port}`,
    });

    try {
      const base = `http://127.0.0.1:${rt.server.port}`;

      // 1. All 7 timeframes on SOL-PERP (#1) via both /api and /v1 routes
      for (const tf of ALL_TFS) {
        const res = await fetch(`${base}/api/markets/1/candles?tf=${tf}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          marketId: number;
          timeframe: string;
          interval: string;
          count: number;
          candles: CandleTickDto[];
        };
        expect(body.marketId).toBe(1);
        expect(body.timeframe).toBe(tf);
        expect(body.interval).toBe(CANDLE_TIMEFRAME_SPECS[tf].gateInterval);
        expect(body.count).toBe(body.candles.length);
        expect(body.candles.length).toBeGreaterThanOrEqual(CANDLE_TIMEFRAME_SPECS[tf].limit);
        assertStrictCandles(body.candles);
        // Rightmost candle close must match live Devnet/arena mark ($185)
        expect(body.candles[body.candles.length - 1]!.close).toBeCloseTo(185, 2);
      }

      // Verify exact Gate.io intervals & limits requested for SOL_USDT
      for (const tf of ALL_TFS) {
        const spec = CANDLE_TIMEFRAME_SPECS[tf];
        expect(
          gateHits.some(
            (h) => h.pair === "SOL_USDT" && h.interval === spec.gateInterval && h.limit === String(spec.limit)
          )
        ).toBe(true);
      }

      // 2. TTL cache hit: repeated call to /v1/markets/1/candles?tf=1w must NOT re-hit Gate.io
      const hitsBeforeCacheCheck = gateHits.length;
      const cachedResp = await fetch(`${base}/v1/markets/1/candles?tf=1W`);
      expect(cachedResp.status).toBe(200);
      expect(gateHits.length).toBe(hitsBeforeCacheCheck);

      // 3. Singleflight coalescing: 5 parallel requests for BTC-PERP (#2) 4h hit Gate.io exactly ONCE
      const hitsBeforeSf = gateHits.length;
      const sfResults = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${base}/api/markets/2/candles?tf=4h`).then((r) => r.json() as Promise<{ count: number }>)
        )
      );
      expect(gateHits.length - hitsBeforeSf).toBe(1);
      for (const r of sfResults) {
        expect(r.count).toBeGreaterThanOrEqual(360);
      }

      // 4. Formula Perps: #9 SOL/ETH×1000 ratio & #10 SOL×P(FOMC) product on 1d
      const ratioResp = (await (await fetch(`${base}/api/markets/9/candles?tf=1d`)).json()) as {
        candles: CandleTickDto[];
      };
      expect(ratioResp.candles.length).toBeGreaterThanOrEqual(365);
      assertStrictCandles(ratioResp.candles);
      // 180 / 3200 * 1000 ~= 56.25
      expect(ratioResp.candles[0]!.open).toBeGreaterThan(40);
      expect(ratioResp.candles[0]!.open).toBeLessThan(80);

      const pwResp = (await (await fetch(`${base}/api/markets/10/candles?tf=4h`)).json()) as {
        candles: CandleTickDto[];
      };
      expect(pwResp.candles.length).toBeGreaterThanOrEqual(360);
      assertStrictCandles(pwResp.candles);
      // SOL (~180) * P(FOMC) (~0.5..0.8) -> between 40 and 160
      expect(pwResp.candles[0]!.open).toBeGreaterThan(40);
      expect(pwResp.candles[0]!.open).toBeLessThan(170);

      // 5. Invalid timeframe returns HTTP 400
      const badRes = await fetch(`${base}/api/markets/1/candles?tf=3h`);
      expect(badRes.status).toBe(400);
    } finally {
      rt.stop();
      mockGate.stop(true);
    }
  });

  test("falls back cleanly to CoinGecko OHLC when Gate.io returns HTTP 500", async () => {
    const mockFailingGate = Bun.serve({
      port: 0,
      fetch: () => new Response("upstream error", { status: 500 }),
    });
    const cgHits: string[] = [];
    const mockCg = Bun.serve({
      port: 0,
      fetch: (req) => {
        cgHits.push(req.url);
        const nowMs = Date.now();
        const rows = Array.from({ length: 48 }, (_, i) => {
          const tsMs = nowMs - (48 - i) * 3_600_000;
          const o = 175 + i * 0.2;
          return [tsMs, o, o + 1.5, o - 1.2, o + 0.4];
        });
        return new Response(JSON.stringify(rows), {
          headers: { "content-type": "application/json" },
        });
      },
    });

    const rt = startIndexerServer({
      port: 0,
      richDemo: true,
      bootSolSpotUsd: 185,
      gateioBaseUrl: `http://127.0.0.1:${mockFailingGate.port}`,
      coingeckoBaseUrl: `http://127.0.0.1:${mockCg.port}`,
    });

    try {
      const res = await fetch(`http://127.0.0.1:${rt.server.port}/api/markets/1/candles?tf=1d`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { candles: CandleTickDto[] };
      expect(cgHits.length).toBe(1);
      expect(cgHits[0]).toContain("days=365");
      expect(body.candles.length).toBeGreaterThanOrEqual(48);
      assertStrictCandles(body.candles);
      expect(body.candles[body.candles.length - 1]!.close).toBeCloseTo(185, 2);
    } finally {
      rt.stop();
      mockFailingGate.stop(true);
      mockCg.stop(true);
    }
  });

  test("live Gate.io v4 API delivers real multi-month candlesticks across all 7 timeframes (1m..1w)", async () => {
    if (process.env.MERIDIAN_OFFLINE === "1") return;
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const base = `http://127.0.0.1:${rt.server.port}`;
      const counts: Record<string, number> = {};
      for (const tf of ALL_TFS) {
        const res = await fetch(`${base}/api/markets/1/candles?tf=${tf}`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as { candles: CandleTickDto[] };
        counts[tf] = body.candles.length;
        expect(body.candles.length).toBeGreaterThanOrEqual(Math.min(100, CANDLE_TIMEFRAME_SPECS[tf].limit));
        assertStrictCandles(body.candles);
      }
      expect(counts["1d"]!).toBeGreaterThanOrEqual(300);
      expect(counts["1w"]!).toBeGreaterThanOrEqual(100);
    } finally {
      rt.stop();
    }
  }, 30_000);
});
