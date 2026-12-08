import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TradeFillDto, UserRestingOrderDto } from "@meridian/sdk/api-types";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../src/engine/apiTypes";
import type { CanvasBookLevel, CanvasCandle } from "../src/engine/telemetryStore";
import {
  TIMEFRAME_KEYS,
  TIMEFRAME_LABELS,
  TIMEFRAME_SECONDS,
  aggregateCandles,
  computePortfolioPnlAtSpot,
  isIntradayTimeframe,
  resolveProvenanceInfo,
  snapRepriceOrder,
} from "../src/utils/chartMath";
import { getMarketCandles } from "../src/engine/gatewayApi";
import { SpotStressBar, extractAssetName } from "../src/components/canvas/SpotStressBar";
import {
  BOOK_LEVELS_PER_SIDE,
  OrderBookDom,
  TRADES_VISIBLE_ROWS,
} from "../src/components/perps/OrderBookDom";
import { PerpsAccountDock } from "../src/components/perps/PerpsAccountDock";
import {
  CANDLE_SCALE_MARGINS,
  PerpsCandleChart,
  TIME_SCALE_RIGHT_OFFSET,
  VOLUME_BAR_ALPHA,
  VOLUME_SCALE_MARGINS,
  buildSeriesData,
  chartGridColor,
  computeInitialLogicalRange,
  liveMarkPriceLineOptions,
  mergeLiveTicksOntoTimeframeBars,
  shouldFitInitialRange,
  transitCrosshairOptions,
} from "../src/components/perps/PerpsCandleChart";
import { PerpsMarketBar } from "../src/components/perps/PerpsMarketBar";
import {
  perpsMarketBadgeLabel,
  perpsMarketCategory,
} from "../src/components/perps/PerpsMarketSelector";
import {
  PerpsOrderTicket,
  resolvePerpMarketSlippagePrice,
} from "../src/components/perps/PerpsOrderTicket";
import { PerpsPage } from "../src/components/perps/PerpsPage";
import { InteractiveOrderLinePrimitive } from "../src/components/perps/InteractiveOrderLinePrimitive";
import { readCanvasTheme } from "../src/utils/canvasTheme";

const ROOT = join(import.meta.dir, "..");
const Q64 = 1n << 64n;

function makeMarket(overrides: Partial<ExtendedMarketDto>): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: "MktPk1",
    slabPubkey: "SlabPk1",
    usdcVaultPubkey: "VaultPk1",
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    instrumentKind: 0,
    riskGroupId: 0,
    marketStatus: 1,
    resolutionKind: 0,
    markPriceQ64: (184_500_000n * Q64).toString(),
    indexPriceQ64: (184_400_000n * Q64).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: 0,
    ammScoreZQ64: "0",
    ammLEffQ64: "0",
    ammL0Q64: "0",
    ammDynamicFeeBps: 5,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "4200",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    tickSizeMicroUsdc: 10_000,
    sessionVolumeMicroUsdc: "125000000000",
    change24hBps: 315,
    fundingRateHourlyBps: 2,
    linkedMarketId: 3,
    ...overrides,
  };
}

function makeAllMarkets(): ExtendedMarketDto[] {
  return [
    makeMarket({ marketId: 1, symbol: "SOL-PERP", title: "Solana Perpetual" }),
    makeMarket({
      marketId: 2,
      symbol: "BTC-PERP",
      title: "Bitcoin Perpetual",
      riskGroupId: 1,
      markPriceQ64: (94_250_000_000n * Q64).toString(),
      indexPriceQ64: (94_200_000_000n * Q64).toString(),
      tickSizeMicroUsdc: 1_000_000,
      linkedMarketId: null,
    }),
    makeMarket({
      marketId: 3,
      symbol: "SOL>210-24H",
      title: "Will SOL close above $210 in 24h?",
      instrumentKind: 1,
      riskGroupId: 0,
      markPriceQ64: ((48n * Q64) / 100n).toString(),
      parametricStrikeQ64: (210_000_000n * Q64).toString(),
      expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
      linkedMarketId: 1,
    }),
    makeMarket({
      marketId: 8,
      symbol: "SOL-FUND-SWAP",
      title: "SOL Funding Rate Swap",
      fundingRate: {
        initialized: true,
        parUsd: 100,
        unit100PctMicroUsdc: "100000000",
        emaAprBps: 1_240,
        impliedAprBps: 1_480,
        underlyingMarketId: 1,
      },
      linkedMarketId: null,
    }),
    makeMarket({
      marketId: 9,
      symbol: "SOL\u00F7ETH\u00D71000",
      title: "SOL/ETH Ratio Equation",
      equation: {
        eqOp: 2,
        formula: "SOL / ETH \u00D7 1000",
        legAFeedId: 6,
        legBFeedId: 2,
        scaleMicro: "1000000000",
      },
      linkedMarketId: null,
    }),
    makeMarket({
      marketId: 10,
      symbol: "SOL\u00D7P(FOMC)",
      title: "SOL Conditional FOMC Equation",
      equation: {
        eqOp: 4,
        formula: "SOL \u00D7 P(FOMC Cut)",
        legAFeedId: 6,
        legBFeedId: 4,
        scaleMicro: "1000000",
      },
      linkedMarketId: null,
    }),
    makeMarket({
      marketId: 32769,
      symbol: "MEME-PERP",
      title: "Community MEME Perpetual",
      microSlab: {
        isolated: true,
        graduated: false,
        bondMicroUsdc: "500000000",
        checkpointsPassed: 12,
        checkpointsRequired: 73,
      },
      linkedMarketId: null,
    }),
  ];
}

function makeMargin(overrides: Partial<ExtendedMarginResponse> = {}): ExtendedMarginResponse {
  return {
    marginPubkey: "MarginPk1",
    owner: "OwnerPk1",
    slot: 14_250,
    usdcBalanceMicro: "5000000000",
    solLamports: "10000000000",
    jitosolLamports: "5000000000",
    lockedOrderUsdcMicro: "250000000",
    openOrderCount: 2,
    perpPositions: [
      {
        slotIndex: 0,
        marketId: 1,
        riskGroupId: 0,
        baseLots: "10",
        quoteEntryMicroUsdc: "-1800000000",
        entryMarkQ64: (180_000_000n * Q64).toString(),
        cachedMarkPriceQ64: (184_500_000n * Q64).toString(),
        lockedBidLots: "0",
        lockedAskLots: "0",
        realizedPnlMicro: "0",
        oiMultInitBps: 10_000,
        oiMultMaintBps: 10_000,
      },
    ],
    outcomePositions: [
      {
        slotIndex: 0,
        marketId: 3,
        riskGroupId: 0,
        yesLots: "0",
        noLots: "250",
        lockedOrderLots: "0",
        leverageMode: 0,
        collarFloorBps: 0,
        collarLiqBufferBps: 200,
        trancheTraderCollateralMicro: "0",
        trancheTailDebtMicro: "0",
        cachedMarkProbBps: 4_800,
        expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
      },
    ],
    span: {
      weightedCollateralInitMicro: "7200000000",
      weightedCollateralMaintMicro: "7500000000",
      unrealizedPnlMicro: "45000000",
      totalInitReqMicro: "1335000000",
      totalMaintReqMicro: "1170000000",
      healthInitQ64: ((542n * Q64) / 100n).toString(),
      healthMaintQ64: ((641n * Q64) / 100n).toString(),
      worstScenarioIdx: 0,
      isLiquidatable: false,
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
    },
    ...overrides,
  };
}

function makeOrder(overrides: Partial<UserRestingOrderDto> = {}): UserRestingOrderDto {
  return {
    marketId: 1,
    ticker: "SOL-PERP",
    orderId: "101",
    slotIdx: 0,
    side: "buy",
    priceTick: 18400,
    priceMicroUsdc: "184000000",
    qtyLots: "25",
    clientOrderId: "1",
    isOraclePegged: false,
    isSyntheticNo: false,
    isRpi: false,
    ...overrides,
  };
}

function makeBookLevels(basePrice: number, step: number, count: number, dir: 1 | -1): CanvasBookLevel[] {
  let cum = 0;
  return Array.from({ length: count }, (_, i) => {
    const px = Number((basePrice + dir * step * (i + 1)).toFixed(2));
    const lots = 10 + i * 5;
    cum += lots;
    return {
      priceTick: Math.round(px * 100),
      priceDisplay: px,
      clobDirectLots: lots,
      clobSyntheticNoLots: 0,
      oraclePeggedLots: 0,
      pmAmmCurveLots: 0,
      totalLots: lots,
      cumulativeLots: cum,
    };
  });
}

function makeFills(count: number): TradeFillDto[] {
  const now = Date.now();
  return Array.from({ length: count }, (_, i) => ({
    slot: 14_200 + i,
    tsMs: now - i * 2_000,
    marketId: 1,
    side: i % 2 === 0 ? "buy" : "sell",
    outcome: "PERP",
    priceBps: 0,
    priceMicro: String(184_000_000 + (i % 5) * 10_000),
    lots: i === 0 ? "200" : "12",
    matchKind: "PERP",
    maker: "MakerPk",
    taker: "TakerPk",
  }));
}

describe("Stream V3-C: chartMath.ts pure logic", () => {
  test("snapRepriceOrder snaps perp ticks, clamps binary bps, and returns null on no-op", () => {
    const perpOrder = makeOrder({ priceMicroUsdc: "184000000" });
    const draft = snapRepriceOrder(perpOrder, 185.246, 10_000, false);
    expect(draft).not.toBeNull();
    expect(draft?.toPriceMicro).toBe(185_250_000n);
    expect(draft?.newTickIdx).toBe(18_525);

    // No-op drag to identical tick returns null
    expect(snapRepriceOrder(perpOrder, 184.001, 10_000, false)).toBeNull();
    expect(snapRepriceOrder(perpOrder, Number.NaN, 10_000, false)).toBeNull();

    // Binary clamps cleanly into [100, 9900] bps
    const binOrder = makeOrder({ marketId: 3, priceMicroUsdc: "480000" });
    const binDraft = snapRepriceOrder(binOrder, 0.999, 100, true);
    expect(binDraft?.newTickIdx).toBe(9_900);
    expect(binDraft?.toPriceMicro).toBe(990_000n);
  });

  test("aggregateCandles preserves OHLC invariants, strictly ascending time, and live SVM seam", () => {
    const raw: CanvasCandle[] = [
      { tsS: 1_700_000_100, open: 180, high: 182, low: 179, close: 181, volume: 10, ema: 180.5, source: "pyth-benchmarks" },
      { tsS: 1_700_000_160, open: 181, high: 185, low: 180, close: 184, volume: 15, ema: 182, source: "pyth-benchmarks" },
      { tsS: 1_700_000_200, open: 184, high: 186, low: 183, close: 185, volume: 7, ema: 183, source: "meridian-svm" },
      { tsS: 1_700_000_240, open: 185, high: 187, low: 184, close: 186, volume: 9, ema: 184, source: "meridian-svm" },
    ];

    const agg5m = aggregateCandles(raw, "5m");
    // Must split historical pyth-benchmarks and live meridian-svm across the seam!
    expect(agg5m.length).toBe(2);
    expect(agg5m[0]!.source).toBe("pyth-benchmarks");
    expect(agg5m[0]!.open).toBe(180);
    expect(agg5m[0]!.high).toBe(185);
    expect(agg5m[0]!.low).toBe(179);
    expect(agg5m[0]!.close).toBe(184);
    expect(agg5m[0]!.volume).toBe(25);

    expect(agg5m[1]!.source).toBe("meridian-svm");
    expect(agg5m[1]!.tsS).toBeGreaterThan(agg5m[0]!.tsS);
    expect(agg5m[1]!.volume).toBe(16);
    expect(agg5m[1]!.high).toBe(187);
  });

  test("V7.5 supports all 7 institutional timeframes (1m..1W), aggregates 4h/1d/1w, merges live ticks, and renders all 7 switcher buttons", async () => {
    expect(TIMEFRAME_KEYS).toEqual(["1m", "5m", "15m", "1h", "4h", "1d", "1w"]);
    expect(TIMEFRAME_LABELS).toEqual({
      "1m": "1m",
      "5m": "5m",
      "15m": "15m",
      "1h": "1h",
      "4h": "4h",
      "1d": "1D",
      "1w": "1W",
    });
    expect(TIMEFRAME_SECONDS).toEqual({
      "1m": 60,
      "5m": 300,
      "15m": 900,
      "1h": 3_600,
      "4h": 14_400,
      "1d": 86_400,
      "1w": 604_800,
    });
    expect(isIntradayTimeframe("1m")).toBe(true);
    expect(isIntradayTimeframe("4h")).toBe(true);
    expect(isIntradayTimeframe("1d")).toBe(false);
    expect(isIntradayTimeframe("1w")).toBe(false);

    // 14 full days of hourly bars starting on Monday 00:00 UTC (`1701648000` -> Mon Dec 4 2023 00:00 UTC)
    const startMon = 1_701_648_000;
    const hourlyBars: CanvasCandle[] = Array.from({ length: 14 * 24 }, (_, i) => ({
      tsS: startMon + i * 3_600,
      open: 100 + i * 0.1,
      high: 102 + i * 0.1,
      low: 98 + i * 0.1,
      close: 100.5 + i * 0.1,
      volume: 10,
      ema: 100.5 + i * 0.1,
      source: "pyth-benchmarks",
    }));

    const agg4h = aggregateCandles(hourlyBars, "4h");
    const agg1d = aggregateCandles(hourlyBars, "1d");
    const agg1w = aggregateCandles(hourlyBars, "1w");
    expect(agg4h.length).toBe(14 * 6);
    expect(agg1d.length).toBe(14);
    expect(agg1w.length).toBe(2);
    expect(agg1w[0]!.tsS).toBe(startMon);
    expect(agg1w[1]!.tsS).toBe(startMon + 604_800);
    for (const series of [agg4h, agg1d, agg1w]) {
      for (let i = 0; i < series.length; i += 1) {
        const b = series[i]!;
        expect(b.low).toBeLessThanOrEqual(b.open);
        expect(b.low).toBeLessThanOrEqual(b.close);
        expect(b.high).toBeGreaterThanOrEqual(b.open);
        expect(b.high).toBeGreaterThanOrEqual(b.close);
        if (i > 0) expect(b.tsS).toBeGreaterThan(series[i - 1]!.tsS);
      }
    }

    // Live Devnet WS tick merges into active 1d candle and rolls into next day bucket cleanly
    const mergedSameDay = mergeLiveTicksOntoTimeframeBars(
      agg1d,
      [
        {
          tsS: agg1d[agg1d.length - 1]!.tsS + 1_800,
          open: 140,
          high: 145,
          low: 139,
          close: 144,
          volume: 5,
          ema: 144,
          source: "meridian-svm",
        },
      ],
      144,
      agg1d[agg1d.length - 1]!.tsS + 1_800,
      "1d"
    );
    expect(mergedSameDay.length).toBe(agg1d.length);
    expect(mergedSameDay[mergedSameDay.length - 1]!.close).toBe(144);
    expect(mergedSameDay[mergedSameDay.length - 1]!.high).toBeGreaterThanOrEqual(145);

    const mergedNextDay = mergeLiveTicksOntoTimeframeBars(
      agg1d,
      [],
      150,
      agg1d[agg1d.length - 1]!.tsS + 86_400 + 60,
      "1d"
    );
    expect(mergedNextDay.length).toBe(agg1d.length + 1);
    expect(mergedNextDay[mergedNextDay.length - 1]!.close).toBe(150);

    // getMarketCandles parses live API response and falls back to aggregateCandles on error
    const mockFetch = (async () =>
      new Response(
        JSON.stringify({
          marketId: 1,
          timeframe: "1w",
          candles: [
            { tsMs: startMon * 1_000, slot: 0, open: 100, high: 120, low: 95, close: 115, volumeLots: 500, source: "pyth-benchmarks" },
            { tsMs: (startMon + 604_800) * 1_000, slot: 1, open: 115, high: 130, low: 110, close: 128, volumeLots: 600, source: "meridian-svm" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      )) as unknown as typeof fetch;
    const fetched = await getMarketCandles(1, "1w", { baseUrl: "http://127.0.0.1:4000", fetchFn: mockFetch });
    expect(fetched.length).toBe(2);
    expect(fetched[0]!.tsS).toBe(startMon);
    expect(fetched[1]!.close).toBe(128);

    const failingFetch = (async () => new Response("err", { status: 503 })) as unknown as typeof fetch;
    const fallbackBars = await getMarketCandles(1, "1d", {
      baseUrl: "http://127.0.0.1:4000",
      fetchFn: failingFetch,
      fallbackCandles: hourlyBars,
    });
    expect(fallbackBars.length).toBe(14);

    // PerpsCandleChart SSR renders all 7 timeframe buttons with 15m active by default
    const all = makeAllMarkets();
    const ssrHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
      })
    );
    expect(ssrHtml).toContain("perps-tf-group");
    for (const label of ["1m", "5m", "15m", "1h", "4h", "1D", "1W"]) {
      expect(ssrHtml).toContain(`>${label}</button>`);
    }
    expect(ssrHtml).toContain('aria-pressed="true" class="perps-seg-btn num is-active">15m</button>');
  });

  test("resolveProvenanceInfo accurately labels Pyth, Simulated, Live SVM, and <2 tick warming", () => {
    expect(resolveProvenanceInfo([], 900).label).toContain("Live from slot 900");
    const pythLive = resolveProvenanceInfo(
      [
        { tsS: 100, open: 10, high: 11, low: 9, close: 10, volume: 1, ema: 10, source: "pyth-benchmarks" },
        { tsS: 160, open: 10, high: 12, low: 10, close: 11, volume: 1, ema: 11, source: "meridian-svm" },
      ],
      900
    );
    expect(pythLive.label).toBe("Pyth Benchmarks \u00B7 Live SVM");
    expect(pythLive.isStitched).toBe(true);
    expect(pythLive.isSimulated).toBe(false);

    const sim = resolveProvenanceInfo(
      [
        { tsS: 100, open: 10, high: 11, low: 9, close: 10, volume: 1, ema: 10, source: "simulated-offline" },
        { tsS: 160, open: 10, high: 12, low: 10, close: 11, volume: 1, ema: 11, source: "simulated-offline" },
      ],
      900
    );
    expect(sim.label).toBe("Simulated (offline)");
    expect(sim.isSimulated).toBe(true);
  });

  test("computePortfolioPnlAtSpot evaluates perp + linked binary strike cliff", () => {
    const markets = makeAllMarkets();
    const margin = makeMargin();
    const res = computePortfolioPnlAtSpot({
      spotUsd: 215,
      baseSpotUsd: 184.5,
      activeMarket: markets[0]!,
      allMarkets: markets,
      margin,
    });
    expect(res.hasGroupPositions).toBe(true);
    expect(res.strikesUsd).toContain(210);
    // Long 10 SOL-PERP gains ~$305, short binary NO loses some, net remains positive
    expect(res.pnlUsd).toBeGreaterThan(100);

    // Below-strike binary (`comparisonOp === 1`) probability moves DOWN as spot rises above strike
    const belowMarkets = [
      markets[0]!,
      makeMarket({
        marketId: 11,
        symbol: "SOL<180",
        instrumentKind: 1,
        riskGroupId: 0,
        comparisonOp: 1,
        markPriceQ64: ((50n * Q64) / 100n).toString(),
        parametricStrikeQ64: (180_000_000n * Q64).toString(),
      }),
    ];
    const belowMargin = makeMargin({
      perpPositions: [],
      outcomePositions: [
        {
          slotIndex: 0,
          marketId: 11,
          riskGroupId: 0,
          yesLots: "100",
          noLots: "0",
          lockedOrderLots: "0",
          leverageMode: 0,
          collarFloorBps: 0,
          collarLiqBufferBps: 200,
          trancheTraderCollateralMicro: "0",
          trancheTailDebtMicro: "0",
          cachedMarkProbBps: 5_000,
          expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
        },
      ],
    });
    const spotUp = computePortfolioPnlAtSpot({
      spotUsd: 215,
      baseSpotUsd: 184.5,
      activeMarket: belowMarkets[0]!,
      allMarkets: belowMarkets,
      margin: belowMargin,
    });
    const spotDown = computePortfolioPnlAtSpot({
      spotUsd: 150,
      baseSpotUsd: 184.5,
      activeMarket: belowMarkets[0]!,
      allMarkets: belowMarkets,
      margin: belowMargin,
    });
    expect(spotUp.pnlUsd).toBeLessThan(0);
    expect(spotDown.pnlUsd).toBeGreaterThan(0);
  });
});

describe("Stream V3-C: PerpsMarketBar & PerpsMarketSelector", () => {
  test("classifies all 6 Perp-side instruments cleanly", () => {
    const all = makeAllMarkets();
    expect(perpsMarketCategory(all.find((m) => m.marketId === 1)!)).toBe("perps");
    expect(perpsMarketCategory(all.find((m) => m.marketId === 2)!)).toBe("perps");
    expect(perpsMarketCategory(all.find((m) => m.marketId === 8)!)).toBe("funding");
    expect(perpsMarketCategory(all.find((m) => m.marketId === 9)!)).toBe("equations");
    expect(perpsMarketCategory(all.find((m) => m.marketId === 10)!)).toBe("equations");
    expect(perpsMarketCategory(all.find((m) => m.marketId === 32769)!)).toBe("community");
    expect(perpsMarketBadgeLabel(all.find((m) => m.marketId === 8)!)).toBe("Funding Swap");
    expect(perpsMarketBadgeLabel(all.find((m) => m.marketId === 9)!)).toBe("Formula Perp");
  });

  test("PerpsMarketBar renders 64px bar with EventEmblem, RollingNum, stats, Hedge Event, and zero em-dash/infinity", () => {
    const all = makeAllMarkets();
    const html = renderToStaticMarkup(
      React.createElement(PerpsMarketBar, {
        market: all[0]!,
        markets: all,
        margin: makeMargin(),
        estLiqPriceMicro: 142_500_000n,
        onSelectMarket: () => {},
        onArmAtomicHedge: () => {},
      })
    );
    expect(html).toContain("SOL-PERP");
    expect(html).toContain("event-emblem-40");
    expect(html).toContain("perps-hero-price num-wide");
    expect(html).toContain("$184.50");
    expect(html).toContain("+3.15%");
    expect(html).toContain("Session Vol");
    expect(html).toContain("Open Interest");
    expect(html).toContain("Funding / 1h");
    expect(html).toContain("Margin Safety");
    expect(html).toContain("Liq $142.50");
    expect(html).toContain("6.41\u00D7");
    expect(html).toContain("Hedge Event");
    expect(html).not.toContain("\u2014");
    expect(html).not.toContain("\u221E");
  });

  test("PerpsMarketBar renders Avg Funding on Funding Swap and Syncing instead of em-dash when empty", () => {
    const all = makeAllMarkets();
    const swap = all.find((m) => m.marketId === 8)!;
    const html = renderToStaticMarkup(
      React.createElement(PerpsMarketBar, {
        market: swap,
        markets: all,
        margin: null,
        onSelectMarket: () => {},
      })
    );
    expect(html).toContain("Avg Funding");
    expect(html).toContain("+12.4%");
    expect(html).toContain("Syncing");
    expect(html).not.toContain("\u2014");
    expect(html).not.toContain("\u221E");
  });
});

describe("Stream V3-C: OrderBookDom (Quantized 9+9 22px rows)", () => {
  test("renders exact 9 ask rows + 9 bid rows, Retail Shield pill, own-order marker, and Clear Levels", () => {
    const m = makeMarket({});
    const html = renderToStaticMarkup(
      React.createElement(OrderBookDom, {
        market: m,
        rpiOrderCount: 3,
        ownOrders: [makeOrder({ side: "buy", priceMicroUsdc: "184400000" })],
        bids: makeBookLevels(184.5, 0.1, 6, -1),
        asks: makeBookLevels(184.5, 0.1, 12, 1),
        onSelectPrice: () => {},
        onCancelLevels: async () => {},
      })
    );

    const askMatches = html.match(/class="perps-book-row[^"]*"/g) ?? [];
    expect(askMatches.length).toBe(BOOK_LEVELS_PER_SIDE * 2);
    expect(html).toContain("Retail Shield");
    expect(html).toContain("perps-own-tick");
    // Own-order tick must be direct child of row (before SVG depth bar), never clipped inside overflow:hidden book-cell
    expect(html).toContain('<span class="perps-own-tick" aria-label="Your resting bid"></span><svg class="perps-depth-bar is-bid"');
    expect(html).toContain("Cancel All");
    expect(html).toContain("Spread $0.20");
    expect(html).toContain("Total Depth");
  });

  test("Trades tab renders 18 whole rows and Whale badge", () => {
    const m = makeMarket({});
    const html = renderToStaticMarkup(
      React.createElement(OrderBookDom, {
        market: m,
        fills: makeFills(30),
        defaultTab: "trades",
        onSelectPrice: () => {},
      })
    );
    const tradeRows = html.match(/class="perps-trade-row"/g) ?? [];
    expect(tradeRows.length).toBe(TRADES_VISIBLE_ROWS);
    expect(html).toContain("Whale");
  });
});

describe("Stream V3-C: PerpsOrderTicket", () => {
  test("omits binary Protected stub tab, collapses Risk accordion by default, and displays Maintenance Health", () => {
    const all = makeAllMarkets();
    const html = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "184.50",
        onChangePriceInput: () => {},
        estLiqPriceMicro: 142_500_000n,
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );

    // Strictly NO binary Protected (0x32) stub tab on Perps!
    expect(html).not.toContain(">Protected<");
    expect(html).not.toContain("Zero-Liquidation Protected Collar");
    expect(html).toContain(">Order<");
    expect(html).toContain(">2-Leg Hedge<");
    expect(html).toContain(">Market<");
    expect(html).toContain(">Limit<");
    expect(html).toContain(">Oracle Peg<");

    // Collapsed Risk Accordion by default with Maintenance Health parity (6.41x)
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain("Safety 6.41\u00D7");
    expect(html).not.toContain("Cross-margin offset");

    // Honest JitoSOL collateral readout
    expect(html).toContain("On-chain rate");
    expect(html).toContain("Long SOL-PERP");
  });

  test("expanded Risk accordion shows Margin Safety & Est. Liq Price; 2-Leg Hedge renders 0x46 Leg B", () => {
    const all = makeAllMarkets();
    const expandedHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "SELL",
        onChangeSide: () => {},
        priceInput: "184.50",
        onChangePriceInput: () => {},
        estLiqPriceMicro: 225_000_000n,
        simPreview: { ok: false, errorMessage: "Insufficient free margin" },
        defaultRiskOpen: true,
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(expandedHtml).toContain('aria-expanded="true"');
    expect(expandedHtml).toContain("Margin Safety");
    expect(expandedHtml).toContain("Est. Liq Price");
    expect(expandedHtml).toContain("$225.00");
    expect(expandedHtml).toContain("Preview rejected: Insufficient free margin");

    const hedgeHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "184.50",
        onChangePriceInput: () => {},
        defaultTab: "hedge",
        xrayMode: true,
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(hedgeHtml).toContain("Paired Hedge");
    expect(hedgeHtml).toContain("Place 2-Leg Hedge");
    expect(hedgeHtml).toContain("0x46 AtomicPairFlow");
  });

  test("resolvePerpMarketSlippagePrice enforces exact Perp Short IOC floor and Long cap", () => {
    // Short floor <= mark * 0.98
    expect(resolvePerpMarketSlippagePrice("SELL", 184.5, 184.5)).toBeCloseTo(184.5 * 0.98, 4);
    expect(resolvePerpMarketSlippagePrice("SELL", 170, 184.5)).toBe(170);
    // Long cap >= mark * 1.02
    expect(resolvePerpMarketSlippagePrice("BUY", 184.5, 184.5)).toBeCloseTo(184.5 * 1.02, 4);
    expect(resolvePerpMarketSlippagePrice("BUY", 195, 184.5)).toBe(195);
  });

  test("Market mode isolates IOC ±2% slippage preview from stale hidden Limit priceInput", () => {
    const all = makeAllMarkets();
    // Stale Limit priceInput = 160.00 must NOT corrupt Market Short IOC floor (−2% of $184.50 = $180.81)
    const shortHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "SELL",
        onChangeSide: () => {},
        priceInput: "160.00",
        onChangePriceInput: () => {},
        defaultSubMode: "market",
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(shortHtml).toContain("$180.81");
    expect(shortHtml).not.toContain("$160.00");

    // Stale Limit priceInput = 250.00 must NOT corrupt Market Long IOC cap (+2% of $184.50 = $188.19)
    const longHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "250.00",
        onChangePriceInput: () => {},
        defaultSubMode: "market",
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(longHtml).toContain("$188.19");
    expect(longHtml).not.toContain("$250.00");
  });
});

describe("Stream V3-C: PerpsAccountDock, PerpsCandleChart & SpotStressBar", () => {
  test("PerpsAccountDock renders Positions, Open Orders, 45+ Trade History rows, Balances & Cross-Margin pill", () => {
    const all = makeAllMarkets();
    const margin = makeMargin();
    const orders = [makeOrder()];
    const fills50 = makeFills(50);

    const posHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin,
        ownOrders: orders,
        fills: fills50,
        submitting: false,
        crossMarginTogetherMicro: 1_335_000_000n,
        crossMarginSeparateMicro: 1_974_000_000n,
        onSelectMarket: () => {},
        onClosePosition: async () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
      })
    );
    expect(posHtml).toContain("Margin together");
    expect(posHtml).toContain("$1,335");
    expect(posHtml).toContain("$1,974");
    expect(posHtml).toContain("Saved");
    expect(posHtml).toContain("$639");
    expect(posHtml).toContain("Close");

    const ordersHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin,
        ownOrders: orders,
        fills: fills50,
        submitting: false,
        defaultTab: "orders",
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
        onReplaceQuotes: async () => {},
      })
    );
    expect(ordersHtml).toContain("Refresh Orders");
    expect(ordersHtml).toContain("Reduce quantity for SOL-PERP");
    expect(ordersHtml).toContain("Cancel");

    const historyHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin,
        ownOrders: orders,
        fills: fills50,
        submitting: false,
        defaultTab: "history",
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
      })
    );
    const bodyRows = historyHtml.match(/<tbody>([\s\S]*?)<\/tbody>/)?.[1]?.match(/<tr/g) ?? [];
    expect(bodyRows.length).toBe(50);

    const balancesHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin,
        ownOrders: orders,
        fills: fills50,
        submitting: false,
        defaultTab: "balances",
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
        onOpenCollateral: () => {},
      })
    );
    expect(balancesHtml).toContain("USDC");
    expect(balancesHtml).toContain("SOL");
    expect(balancesHtml).toContain("JitoSOL");
    expect(balancesHtml).toContain("Deposit / Withdraw");
  });

  test("PerpsCandleChart renders 500px plot, OFF-by-default Stress Sim, Payoff SVG, and Depth view", () => {
    const all = makeAllMarkets();
    const defaultHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
      })
    );
    expect(defaultHtml).toContain('class="perps-lwc-host"');
    expect(defaultHtml).toContain("Price Sim");
    expect(defaultHtml).not.toContain('role="slider"'); // SpotStressBar OFF by default

    const stressOpenHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        defaultStressOpen: true,
      })
    );
    expect(stressOpenHtml).toContain('role="slider"');
    expect(stressOpenHtml).toContain('aria-valuemin="-30"');
    expect(stressOpenHtml).toContain('aria-valuemax="30"');

    const payoffHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        defaultView: "payoff",
      })
    );
    expect(payoffHtml).toContain("Portfolio P&amp;L");
    expect(payoffHtml).toContain("<svg");

    expect(extractAssetName("SOL-PERP")).toBe("SOL");
    const stressStandalone = renderToStaticMarkup(
      React.createElement(SpotStressBar, { market: all[0]!, allMarkets: all, margin: makeMargin() })
    );
    expect(stressStandalone).toContain("Simulate SOL");
  });

  test("PerpsPage full SSR render composes all institutional cockpit panels", () => {
    const all = makeAllMarkets();
    const html = renderToStaticMarkup(
      React.createElement(PerpsPage, {
        symbolSlug: "sol-perp",
        activeMarket: all[0]!,
        markets: all,
        margin: makeMargin(),
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        ownOrders: [makeOrder()],
        fills: makeFills(20),
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "184.50",
        onChangePriceInput: () => {},
        onSelectMarket: () => {},
        onSelectBookPrice: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );

    expect(html).toContain("perps-page");
    expect(html).toContain("perps-market-bar");
    expect(html).toContain("perps-chart-stage");
    expect(html).toContain("perps-book-panel");
    expect(html).toContain("perps-ticket-panel");
    expect(html).toContain("perps-account-dock");
    expect(html).toContain("perps-mobile-bar");
  });
});

describe("Stream V3-C: Strict Code Hygiene & Token Laws", () => {
  const OWNED_FILES = [
    "src/styles/perps.css",
    "src/utils/chartMath.ts",
    "src/components/canvas/SpotStressBar.tsx",
    "src/components/perps/InteractiveOrderLinePrimitive.ts",
    "src/components/perps/DepthChartCanvas.tsx",
    "src/components/perps/PayoffGhostOverlay.tsx",
    "src/components/perps/PerpsCandleChart.tsx",
    "src/components/perps/PerpsMarketSelector.tsx",
    "src/components/perps/PerpsMarketBar.tsx",
    "src/components/perps/OrderBookDom.tsx",
    "src/components/perps/PerpsOrderTicket.tsx",
    "src/components/perps/PerpsAccountDock.tsx",
    "src/components/perps/PerpsPage.tsx",
  ];

  test("ZERO hex literals, ZERO backdrop-filter blur, ZERO any, ZERO 100vh/overflow:hidden traps, ZERO banned hardcoded literals", () => {
    const hexColorRe = /#[0-9a-fA-F]{3,8}\b/g;
    const anyRe = /(?::\s*any\b|\bas\s+any\b)/;

    for (const rel of OWNED_FILES) {
      const content = readFileSync(join(ROOT, rel), "utf8");
      const hexMatches = content.match(hexColorRe) ?? [];
      expect(hexMatches, `Found hex literal(s) in ${rel}: ${hexMatches.join(", ")}`).toEqual([]);
      expect(content.includes("backdrop-filter"), `Found backdrop-filter in ${rel}`).toBe(false);
      expect(anyRe.test(content), `Found explicit any in ${rel}`).toBe(false);
      expect(content.includes('"$200"'), `Found hardcoded $200 in ${rel}`).toBe(false);
      expect(content.includes('"$196"'), `Found hardcoded $196 in ${rel}`).toBe(false);
      expect(content.includes('"8.5%"'), `Found hardcoded 8.5% in ${rel}`).toBe(false);
    }

    const perpsCss = readFileSync(join(ROOT, "src/styles/perps.css"), "utf8");
    expect(perpsCss.includes("100vh")).toBe(false);
    // Regression guards for fixed layout/contrast/clipping bugs
    expect(perpsCss).not.toContain("left: -10px");
    expect(perpsCss).toContain(".perps-ticket-body .input-box select");
    const barStatsBlock = perpsCss.match(/\.perps-bar-stats\s*\{[^}]*\}/)?.[0] ?? "";
    expect(barStatsBlock).not.toContain("overflow-x: auto");
  });

  test("InteractiveOrderLinePrimitive uses WCAG-safe onFill on liquidation badge and hit-tests resting orders", () => {
    const noonTheme = {
      ...readCanvasTheme(),
      time: "noon" as const,
      warn: "rgb(148, 99, 0)",
      onFill: "rgb(255, 255, 255)",
      onNoon: "rgb(20, 18, 26)",
    };
    const ord = makeOrder({ orderId: "555", priceMicroUsdc: "184000000" });
    const prim = new InteractiveOrderLinePrimitive(noonTheme, {
      marketId: 1,
      tickUnit: 10_000,
      ownOrders: [ord],
      estLiqPriceUsd: 142.5,
    });
    // Attach a minimal mock series mapping price -> Y coordinate
    const mockSeries = {
      priceToCoordinate: (px: number) => Math.round(500 - px * 2),
      coordinateToPrice: (y: number) => (500 - y) / 2,
    };
    prim.attached({
      series: mockSeries as unknown as Parameters<InteractiveOrderLinePrimitive["attached"]>[0]["series"],
      chart: {} as Parameters<InteractiveOrderLinePrimitive["attached"]>[0]["chart"],
      requestUpdate: () => {},
    });

    const axisViews = prim.priceAxisViews();
    const liqView = axisViews.find((v) => v.text().startsWith("Liq "));
    expect(liqView).toBeDefined();
    expect(liqView?.textColor()).toBe("rgb(255, 255, 255)");

    // Resting order at $184 -> Y = 500 - 368 = 132
    expect(prim.hitTestOrder(134, 10)?.orderId).toBe("555");
    expect(prim.hitTestOrder(160, 10)).toBeNull();
    expect(prim.hitTest(50, 132)?.cursorStyle).toBe("ns-resize");
    expect(prim.coordinateToPrice(132)).toBeCloseTo(184, 4);
  });

  test("PerpsAccountDock falls back to quoteEntryMicroUsdc when entryMarkQ64 is 0 and disables 1-lot reduce input", () => {
    const all = makeAllMarkets();
    const zeroEntryMargin = makeMargin({
      perpPositions: [
        {
          slotIndex: 0,
          marketId: 1,
          riskGroupId: 0,
          baseLots: "10",
          quoteEntryMicroUsdc: "-1820000000",
          entryMarkQ64: "0",
          cachedMarkPriceQ64: (184_500_000n * Q64).toString(),
          lockedBidLots: "0",
          lockedAskLots: "0",
          realizedPnlMicro: "0",
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
    });
    const posHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin: zeroEntryMargin,
        ownOrders: [],
        fills: [],
        submitting: false,
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
      })
    );
    expect(posHtml).toContain("$182.00");
    expect(posHtml).toContain("+$25.00");

    const oneLotOrdersHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: all,
        margin: zeroEntryMargin,
        ownOrders: [makeOrder({ qtyLots: "1" })],
        fills: [],
        submitting: false,
        defaultTab: "orders",
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
      })
    );
    expect(oneLotOrdersHtml).toContain('disabled=""');
  });

  test("V3.5 Midnight luminance ladder, de-cluttered Order Ticket, Chart craft, and typography contracts", () => {
    const perpsCss = readFileSync(join(ROOT, "src/styles/perps.css"), "utf8");
    const marketBarSrc = readFileSync(join(ROOT, "src/components/perps/PerpsMarketBar.tsx"), "utf8");
    const chartSrc = readFileSync(join(ROOT, "src/components/perps/PerpsCandleChart.tsx"), "utf8");

    const cssBlock = (selectorRe: RegExp): string => perpsCss.match(selectorRe)?.[0] ?? "";

    // Zero legacy Mona Sans wdth references or tnum feature-settings
    expect(marketBarSrc).not.toMatch(/Mona\s+Sans|wdth/i);
    expect(perpsCss).not.toMatch(/font-variation-settings\s*:[^;]*"wdth"/i);
    expect(perpsCss).not.toMatch(/font-feature-settings\s*:[^;]*"tnum"/i);

    // Order Ticket V3.5 card elevation & 3-tier non-stacked control hierarchy
    const ticketPanel = cssBlock(/\.perps-ticket-panel\s*\{[^}]*\}/);
    expect(ticketPanel).toContain("background-color: var(--surface-2)");
    expect(ticketPanel).toContain("box-shadow: var(--elev-ticket)");
    expect(ticketPanel).toContain("border-radius: var(--r-panel)");
    expect(ticketPanel).toContain("padding: 16px 18px");

    const ticketTabs = cssBlock(/\.perps-ticket-tabs\s*\{[^}]*\}/);
    expect(ticketTabs).toContain("border-bottom: 1px solid var(--line-1)");
    expect(ticketTabs).toContain("background-color: transparent");
    const ticketTab = cssBlock(/\.perps-ticket-tab\s*\{[^}]*\}/);
    expect(ticketTab).toContain("font-weight: 500");

    const sideToggle = cssBlock(/\.perps-side-toggle\s*\{[^}]*\}/);
    expect(sideToggle).toContain("background-color: var(--surface-0)");
    expect(sideToggle).toContain("padding: 3px");
    expect(sideToggle).toContain("border-radius: var(--r-ctrl)");
    const sideBtn = cssBlock(/\.perps-side-btn\s*\{[^}]*\}/);
    expect(sideBtn).toContain("height: var(--h-tab)");
    const sideZenith = cssBlock(/\.perps-side-btn\.is-zenith\s*\{[^}]*\}/);
    const sideNadir = cssBlock(/\.perps-side-btn\.is-nadir\s*\{[^}]*\}/);
    expect(sideZenith).toContain("box-shadow: var(--elev-cta)");
    expect(sideNadir).toContain("box-shadow: var(--elev-cta)");

    const submodeRow = cssBlock(/\.perps-submode-row\s*\{[^}]*\}/);
    expect(submodeRow).toContain("display: flex");
    expect(submodeRow).toContain("gap: 16px");
    expect(submodeRow).toContain("padding: 2px 0");
    expect(submodeRow).toContain("border-bottom: 0");
    expect(submodeRow).toContain("background-color: transparent");
    const submodeBtn = cssBlock(/\.perps-submode-btn\s*\{[^}]*\}/);
    expect(submodeBtn).toContain("font-size: 13px");
    expect(submodeBtn).toContain("font-weight: 500");

    // Max 1 bordered layer inside ticket: borderless slippage, well input, borderless presets & risk strip, --elev-cta
    const slippageStrip = cssBlock(/\.perps-slippage-strip\s*\{[^}]*\}/);
    expect(slippageStrip).toContain("border: 0");
    expect(slippageStrip).toContain("padding: 2px 0");
    expect(slippageStrip).toContain("background-color: transparent");

    const ticketInput = cssBlock(/\.perps-ticket-body \.input-box\s*\{[^}]*\}/);
    expect(ticketInput).toContain("height: var(--h-lg)");
    expect(ticketInput).toContain("background-color: var(--surface-well)");
    expect(ticketInput).toContain("border: 1px solid var(--line-2)");
    expect(ticketInput).toContain("box-shadow: var(--elev-input)");

    const presetBtn = cssBlock(/\.perps-preset-btn\s*\{[^}]*\}/);
    expect(presetBtn).toContain("border: 0");
    expect(presetBtn).toContain("background-color: var(--surface-well)");

    const riskAccordion = cssBlock(/\.perps-risk-accordion\s*\{[^}]*\}/);
    expect(riskAccordion).toContain("border: 0");
    expect(riskAccordion).toContain("background-color: var(--surface-well)");
    const riskTrigger = cssBlock(/\.perps-risk-trigger\s*\{[^}]*\}/);
    expect(riskTrigger).toContain("padding: 10px 12px");
    const riskBody = cssBlock(/\.perps-risk-body\s*\{[^}]*\}/);
    expect(riskBody).toContain("border-top: 0");

    const submitBtn = cssBlock(/\.perps-submit-btn\s*\{[^}]*\}/);
    expect(submitBtn).toContain("box-shadow: var(--elev-cta)");

    // Chart V3.5 craft: volume overlay 0.28 alpha, margins, rightOffset 8, left logical buffer, borderless toolbar
    expect(VOLUME_BAR_ALPHA).toBe(0.28);
    expect(VOLUME_SCALE_MARGINS).toEqual({ top: 0.84, bottom: 0 });
    expect(CANDLE_SCALE_MARGINS).toEqual({ top: 0.1, bottom: 0.2 });
    expect(TIME_SCALE_RIGHT_OFFSET).toBe(8);
    expect(chartSrc).toContain("withColorAlpha");
    expect(chartSrc).toContain("borderVisible: false");

    const midnightTheme = readCanvasTheme();
    const { candles, volumes } = buildSeriesData(
      [
        { tsS: 1_700_000_000, open: 180, high: 184, low: 179, close: 183, volume: 120, ema: 181, source: "meridian-svm" },
        { tsS: 1_700_000_060, open: 183, high: 184, low: 180, close: 181, volume: 95, ema: 181, source: "meridian-svm" },
      ],
      midnightTheme
    );
    expect(candles.length).toBe(2);
    expect(volumes[0]!.color).toContain("0.280");
    expect(volumes[1]!.color).toContain("0.280");
    expect(volumes[0]!.color).not.toBe(volumes[1]!.color);

    const smallRange = computeInitialLogicalRange(1);
    const mediumRange = computeInitialLogicalRange(50);
    const largeRange = computeInitialLogicalRange(200);
    expect(smallRange.from).toBeLessThanOrEqual(-2.5);
    expect(smallRange.to).toBeGreaterThanOrEqual(9);
    expect(mediumRange.from).toBeLessThanOrEqual(-3);
    expect(mediumRange.to).toBe(57);
    expect(largeRange.from).toBeLessThanOrEqual(-12);
    expect(largeRange.to).toBe(207);

    // Empty-snapshot mount & warming->backfill range-fitting state transitions
    expect(shouldFitInitialRange(0, 0)).toBe(false);
    expect(shouldFitInitialRange(0, 90)).toBe(true);
    expect(shouldFitInitialRange(90, 91)).toBe(false);
    expect(shouldFitInitialRange(90, 90)).toBe(false);
    expect(shouldFitInitialRange(1, 90)).toBe(true);
    expect(shouldFitInitialRange(2, 5)).toBe(true);
    expect(shouldFitInitialRange(5, 90)).toBe(false);

    expect(chartGridColor(midnightTheme)).toContain("0.045");
    expect(chartGridColor({ ...midnightTheme, time: "noon" })).toContain("0.450");

    const toolbarLeft = cssBlock(/\.perps-toolbar-left\s*\{[^}]*\}/);
    expect(toolbarLeft).toContain("flex-shrink: 0");
    const stressToggle = cssBlock(/\.perps-stress-toggle\s*\{[^}]*\}/);
    expect(stressToggle).toContain("white-space: nowrap");
    const jitoChip = cssBlock(/\.perps-jito-inline \.chip\s*\{[^}]*\}/);
    expect(jitoChip).toContain("border: 0");
    const dockHead = cssBlock(/\.perps-dock-head\s*\{[^}]*\}/);
    expect(dockHead).toContain("align-items: stretch");

    const segGroup = cssBlock(/\.perps-seg-group\s*\{[^}]*\}/);
    expect(segGroup).toContain("border: 0");
    expect(segGroup).toContain("background-color: transparent");
    const segBtn = cssBlock(/\.perps-seg-btn\s*\{[^}]*\}/);
    expect(segBtn).toContain("font-weight: 500");
    const toolbarSep = cssBlock(/\.perps-toolbar-sep\s*\{[^}]*\}/);
    expect(toolbarSep).toContain("width: 1px");
    expect(toolbarSep).toContain("height: 16px");
    expect(toolbarSep).toContain("background-color: var(--line-2)");

    const chartHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: makeAllMarkets()[0]!,
        allMarkets: makeAllMarkets(),
        margin: makeMargin(),
      })
    );
    expect(chartHtml).toContain("perps-toolbar-sep");

    // Market Bar, Order Book & Account Dock V3.5 typography & elevation
    const marketBarCss = cssBlock(/\.perps-market-bar\s*\{[^}]*\}/);
    expect(marketBarCss).toContain("box-shadow: var(--elev-card)");
    const heroPriceCss = cssBlock(/\.perps-hero-price,\s*\.perps-hero-price\.num-wide\s*\{[^}]*\}/);
    expect(heroPriceCss).toContain("font-size: 26px");
    expect(heroPriceCss).toContain("line-height: 30px");
    expect(heroPriceCss).toContain("font-weight: 620");
    expect(heroPriceCss).toContain("letter-spacing: -0.03em");
    expect(heroPriceCss).toContain("font-variant-numeric: tabular-nums");

    const barHtml = renderToStaticMarkup(
      React.createElement(PerpsMarketBar, {
        market: makeAllMarkets()[0]!,
        markets: makeAllMarkets(),
        margin: makeMargin(),
        onSelectMarket: () => {},
      })
    );
    expect(barHtml).toContain("perps-selector-trigger-sym ticker");

    const bookPanelCss = cssBlock(/\.perps-book-panel\s*\{[^}]*\}/);
    expect(bookPanelCss).toContain("height: 544px");
    expect(bookPanelCss).toContain("box-shadow: var(--elev-card)");
    const bookRowCss = cssBlock(/\.perps-book-row\s*\{[^}]*\}/);
    expect(bookRowCss).toContain("font-family: var(--font-sans)");
    expect(bookRowCss).toContain("font-size: 13px");
    expect(bookRowCss).toContain("line-height: 22px");
    expect(bookRowCss).toContain("font-variant-numeric: tabular-nums");
    const bookTabCss = cssBlock(/\.perps-book-tab\s*\{[^}]*\}/);
    expect(bookTabCss).toContain("font-weight: 500");

    const dockCss = cssBlock(/\.perps-account-dock\s*\{[^}]*\}/);
    expect(dockCss).toContain("box-shadow: var(--elev-card)");
    const dockTabCss = cssBlock(/\.perps-dock-tab\s*\{[^}]*\}/);
    expect(dockTabCss).toContain("font-weight: 500");
    expect(dockTabCss).toContain("border-radius: 0");
  });

  test("V4 Concept B pixel-match: pill Hedge Event, hardware iOS Stress Sim switch, Solar Noon price pill, centered spread band, and pill risk capsule", () => {
    const perpsCss = readFileSync(join(ROOT, "src/styles/perps.css"), "utf8");
    const cssBlock = (selectorRe: RegExp): string => perpsCss.match(selectorRe)?.[0] ?? "";

    // 1. Market Bar pill-shaped Hedge Event ->
    const hedgeLinkCss = cssBlock(/\.perps-hedge-link\s*\{[^}]*\}/);
    expect(hedgeLinkCss).toContain("border-radius: var(--r-chip)");
    expect(hedgeLinkCss).toContain("padding: 0 14px");
    expect(hedgeLinkCss).toContain("color-mix(in oklab, var(--noon) 42%, transparent)");
    expect(hedgeLinkCss).toContain("color: var(--noon-ink)");

    // 2. Hardware iOS Stress Sim switch + Solar Noon live mark price pill & transit crosshair
    const all = makeAllMarkets();
    const chartOffHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
      })
    );
    expect(chartOffHtml).toContain('role="switch"');
    expect(chartOffHtml).toContain('aria-checked="false"');
    expect(chartOffHtml).toContain('aria-label="Price Sim"');
    expect(chartOffHtml).toContain("perps-switch-track");
    expect(chartOffHtml).toContain("perps-switch-thumb");

    const chartOnHtml = renderToStaticMarkup(
      React.createElement(PerpsCandleChart, {
        market: all[0]!,
        allMarkets: all,
        margin: makeMargin(),
        defaultStressOpen: true,
      })
    );
    expect(chartOnHtml).toContain('role="switch"');
    expect(chartOnHtml).toContain('aria-checked="true"');

    const midnightTheme = readCanvasTheme();
    const noonTheme = {
      ...midnightTheme,
      time: "noon" as const,
      noonFocus: "rgb(184, 67, 15)",
      onFill: "rgb(255, 255, 255)",
      onNoon: "rgb(20, 18, 26)",
    };

    const midnightLine = liveMarkPriceLineOptions(midnightTheme);
    expect(midnightLine.axisLabelVisible).toBe(true);
    expect(midnightLine.axisLabelColor).toBe(midnightTheme.noon);
    expect(midnightLine.axisLabelTextColor).toBe(midnightTheme.onNoon);

    const noonLine = liveMarkPriceLineOptions(noonTheme);
    expect(noonLine.axisLabelVisible).toBe(true);
    expect(noonLine.axisLabelColor).toBe(noonTheme.noonFocus);
    expect(noonLine.axisLabelTextColor).toBe(noonTheme.onFill);

    const midnightCrosshair = transitCrosshairOptions(midnightTheme);
    expect(midnightCrosshair.vertLine.color).toBe(midnightTheme.noonFocus);
    expect(midnightCrosshair.vertLine.width).toBe(1);
    // WCAG AA guard: Midnight time-axis label must use surface3 (14.3:1 white-on-indigo), never noon (2.84:1)
    expect(midnightCrosshair.vertLine.labelBackgroundColor).toBe(midnightTheme.surface3);
    const noonCrosshair = transitCrosshairOptions(noonTheme);
    expect(noonCrosshair.vertLine.color).toBe(noonTheme.noonFocus);
    expect(noonCrosshair.vertLine.labelBackgroundColor).toBe(noonTheme.noonFocus);

    // Responsive & focus-ring regression guards
    const riskAccCss = cssBlock(/\.perps-risk-accordion\s*\{[^}]*\}/);
    expect(riskAccCss).toContain("overflow: visible");
    expect(perpsCss).toContain(".perps-market-bar .btn.perps-hedge-link");
    expect(perpsCss).toContain(".perps-formula-chip + .perps-provenance-pill");
    const mobileBlock = perpsCss.slice(perpsCss.indexOf("@media (max-width: 640px)"));
    expect(mobileBlock).toContain(".perps-toolbar-left");
    expect(mobileBlock).toContain("flex-wrap: wrap");

    // 3. Order Book centered 40px spread band & warming edge case
    const spreadCss = cssBlock(/\.perps-book-spread\s*\{[^}]*\}/);
    expect(spreadCss).toContain("height: 40px");
    expect(spreadCss).toContain("justify-content: center");
    expect(spreadCss).toContain("gap: 10px");
    expect(spreadCss).toContain("background-color: var(--surface-2)");
    expect(spreadCss).toContain("border-top: 1px solid var(--line-1)");
    expect(spreadCss).toContain("border-bottom: 1px solid var(--line-1)");

    const warmingBookHtml = renderToStaticMarkup(
      React.createElement(OrderBookDom, {
        market: makeMarket({ markPriceQ64: "0" }),
        bids: [],
        asks: [],
        onSelectPrice: () => {},
      })
    );
    expect(warmingBookHtml).toContain("perps-spread-sep");
    expect(warmingBookHtml).toContain("Loading spread\u2026");

    // 4. Order Ticket pill-shaped collapsed Risk Summary capsule & sculpted Long/Short buttons
    const sideBtnCss = cssBlock(/\.perps-side-btn\s*\{[^}]*\}/);
    expect(sideBtnCss).toContain("border-radius: var(--r-ctrl-sm)");

    const collapsedRiskCss = cssBlock(/\.perps-risk-toggle\[aria-expanded="false"\]\s*\{[^}]*\}/);
    expect(collapsedRiskCss).toContain("border-radius: var(--r-ctrl)");
    expect(collapsedRiskCss).toContain("border: 1px solid var(--line-2)");
    expect(collapsedRiskCss).toContain("background-color: var(--surface-well)");
    expect(collapsedRiskCss).toContain("justify-content: space-between");

    const collapsedTicketHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: all[0]!,
        allMarkets: all,
        margin: null,
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "184.50",
        onChangePriceInput: () => {},
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(collapsedTicketHtml).toContain("perps-risk-accordion is-collapsed");
    expect(collapsedTicketHtml).toContain("perps-risk-trigger perps-risk-toggle");
    expect(collapsedTicketHtml).toContain("Margin &amp; Risk Details");
  });
});
