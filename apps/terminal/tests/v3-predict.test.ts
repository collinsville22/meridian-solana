import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TradeFillDto } from "@meridian/sdk/api-types";
import {
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  MARKET_STATUS_FROZEN_DISPUTE,
  MARKET_STATUS_RESOLVED,
} from "@meridian/sdk/codecs";
import type {
  ActivityEventDto,
  DcrExplorerDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
} from "../src/engine/apiTypes";
import { telemetryStore } from "../src/engine/telemetryStore";
import {
  PredictFeedPage,
  deriveDynamicPredictCategories,
} from "../src/components/predict/PredictFeedPage";
import { PredictEventPage } from "../src/components/predict/PredictEventPage";
import { PredictOutcomeTicket } from "../src/components/predict/PredictOutcomeTicket";
import { QuickBetTray } from "../src/components/predict/QuickBetTray";
import { LivePredictionTape } from "../src/components/predict/LivePredictionTape";
import { TickMarkType } from "lightweight-charts";
import {
  computeAutoFramedProbabilityRange,
  formatChartTickMark,
  formatProbabilityAxisLabel,
  getQuietHorzGridColor,
} from "../src/components/predict/PredictProbabilityChart";
import { readCanvasTheme } from "../src/utils/canvasTheme";
import {
  buildConeSamples,
  formatTransitBadgeLabel,
  withColorAlpha,
} from "../src/components/predict/ProbabilityConePrimitive";

const ROOT = join(import.meta.dir, "..");
const Q64 = 1n << 64n;
const FUTURE_EXPIRY = Math.floor(Date.now() / 1000) + 86_400 * 6;

function probToQ64(bps: number): string {
  return ((BigInt(bps) * Q64) / 10_000n).toString();
}

function makeMarket(overrides: Partial<ExtendedMarketDto>): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: "MktPk",
    slabPubkey: "SlabPk",
    usdcVaultPubkey: "VaultPk",
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    instrumentKind: 0,
    riskGroupId: 0,
    marketStatus: 1,
    resolutionKind: 0,
    markPriceQ64: (185_000_000n * Q64).toString(),
    indexPriceQ64: (185_000_000n * Q64).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: 0,
    ammScoreZQ64: "0",
    ammLEffQ64: (1000n * Q64).toString(),
    ammL0Q64: (1000n * Q64).toString(),
    ammDynamicFeeBps: 15,
    dEffMicroUsdc: "44400000000",
    openInterestLots: "1000",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    printJitoYield: {
      jitosolExchangeRateQ64: ((11_850n * Q64) / 10_000n).toString(),
      jitosolExchangeRateBps: 11_850,
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
      observationCount: 0,
      jitosolStakingApyBps: 0,
      baseMakerRebateBps: 2,
      effectiveRestingYieldApyBps: 0,
    },
    ...overrides,
  };
}

function buildFullCatalog(clusterSumImbalanced = false): ExtendedMarketDto[] {
  const b5 = clusterSumImbalanced ? 3_600 : 3_300;
  const b6 = clusterSumImbalanced ? 4_000 : 4_200;
  const b7 = clusterSumImbalanced ? 2_800 : 2_500;
  return [
    makeMarket({ marketId: 1, symbol: "SOL-PERP", title: "SOL Perpetual", instrumentKind: 0 }),
    makeMarket({ marketId: 2, symbol: "BTC-PERP", title: "BTC Perpetual", instrumentKind: 0, riskGroupId: 1 }),
    makeMarket({
      marketId: 3,
      symbol: "SOL>=210",
      title: "Will SOL close above strike within 24h?",
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      oracleSource: "pyth-hermes",
      markPriceQ64: probToQ64(4_770),
      parametricStrikeQ64: (210_000_000n * Q64).toString(),
      expiryTsS: FUTURE_EXPIRY - 86_400 * 5,
      dEffMicroUsdc: "26600000000",
      sessionVolumeMicroUsdc: "173000000",
      change24hBps: 320,
      linkedMarketId: 1,
      sparkline: [0.44, 0.46, 0.45, 0.47, 0.477],
    }),
    makeMarket({
      marketId: 4,
      symbol: "FOMC-CUT",
      title: "Will the Federal Reserve cut rates by 25 bps at the next FOMC meeting?",
      instrumentKind: 1,
      riskGroupId: 2,
      resolutionKind: 2,
      markPriceQ64: probToQ64(6_200),
      expiryTsS: FUTURE_EXPIRY,
      dEffMicroUsdc: "44400000000",
      sessionVolumeMicroUsdc: "92000000",
      change24hBps: -140,
      sparkline: [0.64, 0.635, 0.63, 0.625, 0.62],
    }),
    makeMarket({
      marketId: 5,
      symbol: "SOL<180",
      title: "SOL Settlement Range: Below $180",
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      markPriceQ64: probToQ64(b5),
      expiryTsS: FUTURE_EXPIRY - 86_400 * 3,
      dEffMicroUsdc: "18200000000",
      change24hBps: 110,
      linkedMarketId: 1,
      simplex: {
        groupId: 1,
        nOutcomes: 3,
        outcomeIdx: 0,
        anchorMktId: 5,
        flags: 0,
        resolvedNoMask: 0,
        winnerIdx: 0,
        netCompleteSetsLots: "0",
      },
    }),
    makeMarket({
      marketId: 6,
      symbol: "SOL-180-200",
      title: "SOL Settlement Range: $180 to $200",
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      markPriceQ64: probToQ64(b6),
      expiryTsS: FUTURE_EXPIRY - 86_400 * 3,
      dEffMicroUsdc: "22100000000",
      change24hBps: -80,
      linkedMarketId: 1,
      simplex: {
        groupId: 1,
        nOutcomes: 3,
        outcomeIdx: 1,
        anchorMktId: 5,
        flags: 0,
        resolvedNoMask: 0,
        winnerIdx: 0,
        netCompleteSetsLots: "0",
      },
    }),
    makeMarket({
      marketId: 7,
      symbol: "SOL>200",
      title: "SOL Settlement Range: Above $200",
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      markPriceQ64: probToQ64(b7),
      expiryTsS: FUTURE_EXPIRY - 86_400 * 3,
      dEffMicroUsdc: "15400000000",
      change24hBps: 240,
      linkedMarketId: 1,
      simplex: {
        groupId: 1,
        nOutcomes: 3,
        outcomeIdx: 2,
        anchorMktId: 5,
        flags: 0,
        resolvedNoMask: 0,
        winnerIdx: 0,
        netCompleteSetsLots: "0",
      },
    }),
    makeMarket({
      marketId: 8,
      symbol: "SOL-FUND-SWAP",
      title: "SOL Funding Rate Swap",
      instrumentKind: 0,
      fundingRate: {
        sourceMarketId: 1,
        parUsd: 100,
        parMicroUsdc: "100000000",
        unit100PctMicroUsdc: "100000000",
        scaleExp: 0,
        emaQ64: "0",
        emaAprBps: 0,
        impliedAprBps: 0,
        dGateMicroUsdc: "0",
        lastTsS: 0,
        initialized: false,
        sampleCount: 0,
      },
    }),
    makeMarket({
      marketId: 9,
      symbol: "SOL/ETH*1000",
      title: "SOL/ETH Ratio Equation",
      instrumentKind: 0,
      equation: { eqOp: 1, feedBId: 2, linkedEventMktId: 0, spreadBiasUsd: 0, scaleExp: 0 },
    }),
    makeMarket({
      marketId: 10,
      symbol: "SOL\u00D7P(FOMC)",
      title: "Conditional SOL x FOMC",
      instrumentKind: 0,
      equation: { eqOp: 2, feedBId: 0, linkedEventMktId: 4, spreadBiasUsd: 0, scaleExp: 0 },
    }),
    makeMarket({
      marketId: 32769,
      symbol: "MEME-PERP",
      title: "MEME Isolated Micro-Slab",
      instrumentKind: 0,
    }),
  ];
}

function makeMargin(): ExtendedMarginResponse {
  return {
    marginPubkey: "MarginPk1",
    owner: "OwnerPk1",
    slot: 541,
    usdcBalanceMicro: "2500000000",
    solLamports: "1000000000",
    jitosolLamports: "500000000",
    lockedOrderUsdcMicro: "0",
    openOrderCount: 0,
    perpPositions: [],
    outcomePositions: [
      {
        slotIndex: 0,
        marketId: 3,
        riskGroupId: 0,
        yesLots: "40",
        noLots: "0",
        lockedOrderLots: "0",
        leverageMode: 0,
        collarFloorBps: 0,
        collarLiqBufferBps: 0,
        trancheTraderCollateralMicro: "0",
        trancheTailDebtMicro: "0",
        cachedMarkProbBps: 4_770,
        expiryTsS: FUTURE_EXPIRY,
      },
    ],
    span: {
      marginPubkey: "MarginPk1",
      owner: "OwnerPk1",
      slot: 541,
      weightedCollateralInitMicro: "2500000000",
      weightedCollateralMaintMicro: "2500000000",
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
      unrealizedPnlMicro: "0",
      totalInitReqMicro: "390000000",
      totalMaintReqMicro: "390000000",
      healthInitQ64: ((64_100n * Q64) / 10_000n).toString(),
      healthMaintQ64: ((64_100n * Q64) / 10_000n).toString(),
      groups: [],
    },
  };
}

function makeActivityEvents(): ActivityEventDto[] {
  const now = Date.now();
  return [
    {
      seq: 101,
      tsMs: now - 10_000,
      slot: 541,
      marketId: 1,
      marketSymbol: "SOL-PERP",
      opcodeHex: "0x40",
      actionName: "Perp Fill",
      signerRole: "mm",
      summary: "Long 10 SOL-PERP",
      cuEstimate: 45_000,
      driftMicroUsdc: "0",
    },
    {
      seq: 102,
      tsMs: now - 5_000,
      slot: 542,
      marketId: 5,
      marketSymbol: "SOL<180",
      opcodeHex: "0x45",
      actionName: "Simplex Rebalance",
      signerRole: "keeper",
      summary: "Rebalanced cluster parity across 3 buckets",
      cuEstimate: 68_000,
      driftMicroUsdc: "0",
    },
    {
      seq: 103,
      tsMs: now - 2_000,
      slot: 543,
      marketId: 3,
      marketSymbol: "SOL>=210",
      opcodeHex: "0x40",
      actionName: "Hybrid Order",
      signerRole: "user",
      summary: "Bought 25 Yes @ 47.9\u00A2",
      cuEstimate: 52_000,
      driftMicroUsdc: "0",
    },
  ];
}

function makeRecentFills(): TradeFillDto[] {
  const now = Date.now();
  return [
    {
      slot: 540,
      tsMs: now - 15_000,
      marketId: 1,
      side: "buy",
      outcome: "PERP",
      matchKind: "PERP",
      priceBps: 0,
      priceMicro: "185000000",
      lots: "5",
    },
    {
      slot: 544,
      tsMs: now - 1_000,
      marketId: 4,
      side: "buy",
      outcome: "YES",
      matchKind: "PM_AMM",
      priceBps: 6_210,
      priceMicro: "621000",
      lots: "30",
    },
  ];
}

describe("Stream V3-B: PredictFeedPage Discovery & World Discipline", () => {
  test("renders ONLY Predict binary & grouped Simplex cluster markets with ZERO Perps leakage", () => {
    const html = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: buildFullCatalog(true),
        activityEvents: makeActivityEvents(),
        recentFills: makeRecentFills(),
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );

    // Predict markets present
    expect(html).toContain("Prediction Markets");
    expect(html).toContain("Will SOL close above strike within 24h?");
    expect(html).toContain("Will the Federal Reserve cut rates by 25 bps");
    expect(html).toContain("SOL Settlement Range");
    expect(html).toContain("Resolving Soon");
    expect(html).toContain("Biggest Movers (24h)");
    expect(html).toContain("Live Prediction Tape");

    // ZERO Perps, Funding Swaps, Equations, or Micro-Slabs leaked!
    expect(html).not.toContain("SOL-PERP");
    expect(html).not.toContain("BTC-PERP");
    expect(html).not.toContain("SOL-FUND-SWAP");
    expect(html).not.toContain("SOL/ETH*1000");
    expect(html).not.toContain("MEME-PERP");

    // Liquidity-first footers (NEVER lead with tiny $173 vol)
    expect(html).toContain("liquidity");
    expect(html).not.toContain("$173 vol");

    // Cluster arb ribbon renders when |ΣP - 100%| > 0.5%
    expect(html).toContain("Rebalance Odds");
    // ZERO raw \uXXXX escape sequences rendered in DOM
    expect(html).not.toMatch(/\\u[0-9a-fA-F]{4}/);
  });

  test("Critic P1 dynamic category pills render ONLY when count >= 2 and NEVER display numeric counts", () => {
    const pills = deriveDynamicPredictCategories([
      { category: "crypto" },
      { category: "macro" },
      { category: "crypto" },
    ]);
    expect(pills).toEqual([
      { id: "all", label: "All" },
      { id: "crypto", label: "Crypto" },
    ]);
    expect(pills.some((p) => /\d/.test(p.label))).toBe(false);

    expect(deriveDynamicPredictCategories([])).toEqual([{ id: "all", label: "All" }]);

    const html = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: buildFullCatalog(false),
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    // Pill labels must not show counts like "All (3)" or "Crypto (2)"
    expect(html).not.toMatch(/All\s*\(\d+\)/);
    expect(html).not.toMatch(/Crypto\s*\(\d+\)/);
    // Balanced cluster (ΣP = 100%) hides arb rebalance ribbon
    expect(html).not.toContain("Rebalance Odds");
  });

  test("Constellation cluster card strictly uses --o1/--o2/--o3 and NEVER Zenith/Nadir inside cluster markup", () => {
    const html = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: buildFullCatalog(false),
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );

    const clusterStart = html.indexOf('data-cluster-group="1"');
    expect(clusterStart).toBeGreaterThan(-1);
    const clusterEnd = html.indexOf("</article>", clusterStart);
    const clusterSlice = html.slice(clusterStart, clusterEnd);

    expect(clusterSlice).toContain("var(--o1)");
    expect(clusterSlice).toContain("var(--o2)");
    expect(clusterSlice).toContain("var(--o3)");
    expect(clusterSlice).toContain("cluster-dot-o1");
    expect(clusterSlice).toContain("cluster-dot-o2");
    expect(clusterSlice).toContain("cluster-dot-o3");
    expect(clusterSlice).not.toContain("zenith");
    expect(clusterSlice).not.toContain("nadir");
  });

  test("V3.5: Featured Hero deduplicates out of feed grid, renders 60/40 smooth plot + split Yes/No buttons, and handles single-market catalog", () => {
    const html = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: buildFullCatalog(false),
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );

    // V7.2 Contested-liquidity Hero selects market #4 ($44.4K contested 62% vs #3 $26.6K) with 144px AsciiProbabilityField and eyebrow-free DESIGN.md hero
    expect(html).toContain('data-hero-market-id="4"');
    expect(html).not.toContain("[01 \u00B7 FEATURED]");
    expect(html).toContain('class="v7-visual-canvas"');
    expect(html).toContain("v7-visual-h-144");
    expect(html).toContain('class="sr-only"');
    expect(html).toContain("probability field: 62.0% Yes probability");
    expect(html).toContain("View full event");

    // Featured Hero market #4 must NOT be duplicated inside .predict-feed-grid; #3 remains in grid
    const gridStart = html.indexOf('class="predict-feed-grid"');
    expect(gridStart).toBeGreaterThan(-1);
    const gridEnd = html.indexOf("</section>", gridStart);
    const gridSlice = html.slice(gridStart, gridEnd);
    expect(gridSlice).not.toContain('data-market-id="4"');
    expect(gridSlice).toContain('data-market-id="3"');
    expect(gridSlice).toContain('data-cluster-group="1"');

    // Binary card renders 52px smooth sparkline + 4px Yes/No split ratio bar + split Yes/No buttons (no redundant "Buy")
    expect(gridSlice).toContain('height="52"');
    expect(gridSlice).toContain('class="predict-ratio-bar"');
    expect(gridSlice).toContain("predict-split-btn");
    expect(gridSlice).not.toContain(">Buy Yes ");
    expect(gridSlice).not.toContain(">Buy No ");

    // Edge case: single-market catalog shows Hero without an empty-filter warning box
    const singleCatalog = [buildFullCatalog(false)[2]!];
    const singleHtml = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: singleCatalog,
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(singleHtml).toContain('data-hero-market-id="3"');
    expect(singleHtml).not.toContain("No prediction events match your filter.");
  });
});

describe("Stream V3-B: QuickBetTray Two-Step Execution", () => {
  test("renders two-step confirmation with live To Win, Est. fee, and Full Event link (NO 1-click fill)", () => {
    const mkt = buildFullCatalog()[2]!;
    const closedHtml = renderToStaticMarkup(
      React.createElement(QuickBetTray, {
        market: mkt,
        open: false,
        isNo: false,
        midBps: 4_770,
        walletConnected: true,
        submitting: false,
        onClose: () => {},
        onConfirmQuickBet: async () => {},
      })
    );
    expect(closedHtml).toContain('aria-hidden="true"');
    expect(closedHtml).not.toContain("quick-bet-accordion is-open");

    const openHtml = renderToStaticMarkup(
      React.createElement(QuickBetTray, {
        market: mkt,
        open: true,
        isNo: false,
        midBps: 4_770,
        bestYesAskBps: 4_800,
        walletConnected: true,
        submitting: false,
        xrayMode: true,
        onClose: () => {},
        onConfirmQuickBet: async () => {},
      })
    );
    expect(openHtml).toContain("quick-bet-accordion is-open");
    expect(openHtml).toContain("+$10");
    expect(openHtml).toContain("+$50");
    expect(openHtml).toContain("+$100");
    expect(openHtml).toContain("To Win");
    expect(openHtml).toContain("Est. fee");
    expect(openHtml).toContain("Confirm Buy Yes");
    expect(openHtml).toContain("/predict/sol-close-24h");
    expect(openHtml).toContain("op=0x40");

    const disconnectedNoHtml = renderToStaticMarkup(
      React.createElement(QuickBetTray, {
        market: mkt,
        open: true,
        isNo: true,
        midBps: 4_770,
        walletConnected: false,
        submitting: false,
        onClose: () => {},
        onConfirmQuickBet: async () => {},
      })
    );
    expect(disconnectedNoHtml).toContain("Buy No");
    expect(disconnectedNoHtml).toContain("Connect to Trade");
  });
});

describe("Stream V3-B: PredictEventPage & PredictOutcomeTicket", () => {
  test("renders dedicated binary event page with Lune, 420px chart stage, 4 tabs, and calm ticket", () => {
    const catalog = buildFullCatalog();
    const dcr: DcrExplorerDto = {
      marketId: 3,
      symbol: "SOL>=210",
      title: "Will SOL close above strike within 24h?",
      marketPubkey: "Mkt3",
      resolutionKind: 1,
      dcrState: 0,
      marketStatus: 1,
      teeQuorumThreshold: 2,
      teeAttestationMask: 3,
      teeAttestationCount: 2,
      teeEnclaveSigners: [],
      resolutionSpec: null,
      resolutionSpecCanonicalJson: null,
      expectedSpecHashHex: "",
      onChainSpecHashHex: "",
      hashVerified: true,
      dcrProposer: "",
      dcrChallenger: "",
      dcrEvidenceHashHex: "",
      proposerBondMicroUsdc: "500000000",
      challengerBondMicroUsdc: "0",
      fastTrackUnlockTsS: 0,
      proposedOutcomeBps: 0,
      resolvedOutcomeBps: 0,
      vwapPrice300sBps: 4_770,
      openInterestLots: "1000",
      oiWindowStartLots: "1000",
    };

    const html = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: "sol-close-24h",
        markets: catalog,
        margin: makeMargin(),
        dcr,
        juniorTailVault: null,
        activityEvents: makeActivityEvents(),
        recentFills: makeRecentFills(),
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );

    expect(html).toContain("All Predictions");
    expect(html).toContain("Will SOL close above strike within 24h?");
    expect(html).toContain("47.7%");
    expect(html).toContain("v7-chart-h-436");
    expect(html).toContain('data-chart-mode="binary-area"');
    expect(html).toContain("Forecast");
    expect(html).toContain("Expiry");
    expect(html).toContain("Order Book");
    expect(html).toContain("Activity &amp; Position");
    expect(html).toContain("Resolution &amp; Oracle");
    expect(html).toContain("Cross-Margin");
    // Ticket defaults: both superpowers strictly OFF by default
    expect(html).toContain('aria-label="Boost 2x to 10x (No Liquidation)"');
    expect(html).toContain('aria-label="Hedge with Perp"');
    expect(html).not.toContain('aria-checked="true"');
    expect(html).not.toMatch(/\\u[0-9a-fA-F]{4}/);
  });

  test("renders 3-outcome Constellation cluster event page (/predict/sol-range) cleanly", () => {
    const html = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: "sol-range",
        outcomeParam: 6,
        markets: buildFullCatalog(true),
        margin: makeMargin(),
        dcr: null,
        juniorTailVault: null,
        activityEvents: makeActivityEvents(),
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );

    expect(html).toContain("SOL Settlement Range");
    expect(html).toContain('data-chart-mode="constellation-cluster"');
    expect(html).toContain("cluster-dot-o1");
    expect(html).toContain("cluster-dot-o2");
    expect(html).toContain("cluster-dot-o3");
    expect(html).toContain("Rebalance Odds");
  });

  test("PredictEventPage handles empty catalog gracefully without throwing", () => {
    const html = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: "nonexistent-slug",
        markets: [],
        margin: null,
        dcr: null,
        juniorTailVault: null,
        activityEvents: [],
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(html).toContain("Event not found");
    expect(html).toContain("All Predictions");
  });

  test("PredictOutcomeTicket shows honest JitoSOL readout, health impact, and zero fake APY", () => {
    const catalog = buildFullCatalog();
    const html = renderToStaticMarkup(
      React.createElement(PredictOutcomeTicket, {
        market: catalog[2]!,
        allMarkets: catalog,
        margin: makeMargin(),
        juniorTailVault: null,
        walletConnected: true,
        submitting: false,
        xrayMode: true,
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );

    expect(html).toContain("To Win");
    expect(html).toContain("Avg price");
    expect(html).toContain("Est. fee");
    expect(html).toContain("Safety impact");
    expect(html).toContain("6.41\u00D7");
    expect(html).toContain("On-chain rate");
    expect(html).not.toContain("8.5%");
    expect(html).toContain("op=0x40");
  });
});

describe("Stream V3-B: LivePredictionTape & Chart Helpers", () => {
  test("LivePredictionTape strictly filters out Perps fills and renders Predict fills + activity", () => {
    const html = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: buildFullCatalog(),
        activityEvents: makeActivityEvents(),
        recentFills: makeRecentFills(),
      })
    );

    expect(html).toContain("Bought 25 Yes @ 47.9\u00A2");
    expect(html).toContain("Bought 30 Yes @ 62.1\u00A2");
    expect(html).toContain("Rebalance");
    expect(html).toContain("AMM");
    expect(html).not.toContain("SOL-PERP");
    expect(html).not.toContain("Long 10 SOL-PERP");

    const xrayTapeHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: buildFullCatalog(),
        activityEvents: makeActivityEvents(),
        recentFills: makeRecentFills(),
        xrayMode: true,
      })
    );
    expect(xrayTapeHtml).toContain("0 \u00B5USDC");

    const emptyHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: buildFullCatalog(),
        activityEvents: [],
        recentFills: [],
      })
    );
    expect(emptyHtml).toContain("Waiting for live prediction trades\u2026");
  });

  test("auto-framed Y-axis and ProbabilityConePrimitive helpers enforce [0, 100] bounds", () => {
    const tight = computeAutoFramedProbabilityRange(47, 49);
    expect(tight.minValue).toBe(43);
    expect(tight.maxValue).toBe(53);

    const lowEdge = computeAutoFramedProbabilityRange(1, 3);
    expect(lowEdge.minValue).toBe(0);
    expect(lowEdge.maxValue).toBe(7);

    const highEdge = computeAutoFramedProbabilityRange(97, 99);
    expect(highEdge.minValue).toBe(93);
    expect(highEdge.maxValue).toBe(100);

    const samples = buildConeSamples({
      conePoints: [],
      lastTimeSec: 1_700_000_000,
      lastProbPct: 48,
      scoreZ: -0.05,
      impliedVolBps: 6_500,
      expiryTsS: 1_700_086_400,
    });
    expect(samples.length).toBe(11);
    for (const s of samples) {
      expect(s.lower2Pct).toBeGreaterThanOrEqual(0);
      expect(s.upper2Pct).toBeLessThanOrEqual(100);
      expect(s.upper1Pct).toBeGreaterThanOrEqual(s.lower1Pct);
      expect(s.upper2Pct).toBeGreaterThanOrEqual(s.upper1Pct);
    }

    expect(withColorAlpha("rgb(5, 107, 80)", 0.2)).toBe("rgba(5, 107, 80, 0.200)");
    expect(withColorAlpha("rgba(47, 91, 211, 1)", 0.15)).toBe("rgba(47, 91, 211, 0.150)");
    expect(withColorAlpha("rgb(5 107 80 / 0.8)", 0.25)).toBe("rgba(5, 107, 80, 0.250)");
    // Real browsers return verbatim CSS custom property hex strings from getComputedStyle()
    const hash = String.fromCharCode(35);
    expect(withColorAlpha(`${hash}056B50`, 0.2)).toBe("rgba(5, 107, 80, 0.200)");
    expect(withColorAlpha(`${hash}2F5BD3`, 0.1)).toBe("rgba(47, 91, 211, 0.100)");
    expect(withColorAlpha(`${hash}0F8`, 0.5)).toBe("rgba(0, 255, 136, 0.500)");
    expect(formatTransitBadgeLabel(1_700_000_000, 1_699_990_000)).toMatch(/^Expires \u00B7 \d{2}:\d{2} UTC$/);
  });

  test("regression: LivePredictionTape deduplicates identical fills from props and telemetryStore and omits chip-warn", () => {
    const now = Date.now();
    const fillDto: TradeFillDto = {
      slot: 888,
      tsMs: now - 500,
      marketId: 3,
      side: "buy",
      outcome: "YES",
      matchKind: "COLLAR",
      priceBps: 4_810,
      priceMicro: "481000",
      lots: "12",
    };

    telemetryStore.upsertMarketTelemetry({
      marketId: 3,
      symbol: "SOL>=210",
      instrumentKind: 1,
      riskGroupId: 0,
      resolutionKind: 1,
      markDisplay: 0.481,
      indexDisplay: 185,
      emaDisplay: 0.481,
      strikeDisplay: 210,
      ammScoreZ: -0.05,
      ammPhiProb: 0.48,
      ammLEffRatio: 1,
      ammDynamicFeeBps: 15,
      dEffUsd: 26600,
      openInterestLots: 1000,
      oiCeilingLots: 50000,
      expiryTsS: FUTURE_EXPIRY,
      nowTsS: Math.floor(now / 1000),
      slot: 888,
      wsLatencyMs: 2,
      vaultConservationOk: true,
      vaultDriftMicro: 0,
      jitosolApyPct: 0,
      bids: [{ priceTick: 4_750, priceDisplay: 0.475, clobDirectLots: 100, clobSyntheticNoLots: 0, oraclePeggedLots: 0, pmAmmCurveLots: 50, totalLots: 150, cumulativeLots: 150 }],
      asks: [{ priceTick: 4_820, priceDisplay: 0.482, clobDirectLots: 100, clobSyntheticNoLots: 0, oraclePeggedLots: 0, pmAmmCurveLots: 50, totalLots: 150, cumulativeLots: 150 }],
      candles: [],
      basisSpotSeries: [],
      conePoints: [],
      fills: [
        {
          id: `3-888-${now - 500}-buy-4810-481000-12`,
          tsMs: now - 500,
          slot: 888,
          marketId: 3,
          side: "BUY",
          outcome: "YES",
          routeTag: "COLLAR",
          priceDisplay: 0.481,
          lots: 12,
          usdcNotional: 5.772,
          cuUsed: 0,
        },
      ],
    });

    const html = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: buildFullCatalog(),
        activityEvents: [],
        recentFills: [fillDto],
        filterMarketIds: [3],
      })
    );

    // Identical fill from both recentFills and telemetryStore must appear ONCE
    const matches = html.match(/Bought 12 Yes @ 48\.1\u00A2/g) ?? [];
    expect(matches.length).toBe(1);
    // Manifesto §4 & §9 B3: --warn / chip-warn never rendered in Predict tape
    expect(html).not.toContain("chip-warn");
  });

  test("regression: QuickBetTray formats negative return cleanly without +- and PredictOutcomeTicket handles SELL, armHedgeSeq, low-price Boost guard, and unique IDs", () => {
    const catalog = buildFullCatalog();
    const highPriceMkt = makeMarket({
      ...catalog[2]!,
      ammDynamicFeeBps: 200,
    });
    const negReturnHtml = renderToStaticMarkup(
      React.createElement(QuickBetTray, {
        market: highPriceMkt,
        open: true,
        isNo: false,
        midBps: 9_900,
        bestYesAskBps: 9_900,
        walletConnected: true,
        submitting: false,
        onClose: () => {},
        onConfirmQuickBet: async () => {},
      })
    );
    expect(negReturnHtml).not.toContain("+-");
    expect(negReturnHtml).toContain("\u2212");

    // Ticket mounted fresh with armHedgeSeq > 0 (e.g. mobile bottom-sheet opened from Cross-Margin tab) must open armed
    const armedHtml = renderToStaticMarkup(
      React.createElement(PredictOutcomeTicket, {
        market: catalog[2]!,
        allMarkets: catalog,
        margin: makeMargin(),
        juniorTailVault: null,
        armHedgeSeq: 1,
        walletConnected: true,
        submitting: false,
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(armedHtml).toContain('aria-label="Hedge with Perp"');
    expect(armedHtml).toContain('aria-checked="true"');
    expect(armedHtml).toContain("Paired Hedge");
    // Unique React useId (never hardcoded duplicate predict-ticket-amount)
    expect(armedHtml).not.toContain('id="predict-ticket-amount"');

    // SELL mode uses Yes Bid (47.50¢ from telemetryStore above, not Ask 48.20¢)
    const sellHtml = renderToStaticMarkup(
      React.createElement(PredictOutcomeTicket, {
        market: catalog[2]!,
        allMarkets: catalog,
        margin: makeMargin(),
        juniorTailVault: null,
        side: "SELL",
        isNo: false,
        walletConnected: true,
        submitting: false,
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(sellHtml).toContain("Est. Proceeds");
    expect(sellHtml).toContain("47.50\u00A2");

    // Low-price binary (< 8¢) disables Zero-Liq Boost cleanly
    const lowPriceMkt = makeMarket({
      ...catalog[3]!,
      marketId: 99,
      markPriceQ64: probToQ64(500),
    });
    const lowPriceHtml = renderToStaticMarkup(
      React.createElement(PredictOutcomeTicket, {
        market: lowPriceMkt,
        allMarkets: catalog,
        margin: makeMargin(),
        juniorTailVault: null,
        walletConnected: true,
        submitting: false,
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(lowPriceHtml).toContain("Available when Yes price is between 8\u00A2 and 95\u00A2");
  });

  test("regression: PredictEventPage distinguishes MARKET_STATUS_FROZEN_DISPUTE (3) from MARKET_STATUS_RESOLVED (4) and ignores stale DCR", () => {
    const catalog = buildFullCatalog();
    // Put market #4 in FROZEN_DISPUTE (status 3, dcrState 2) — NOT resolved!
    const frozenCatalog = catalog.map((m) =>
      m.marketId === 4
        ? { ...m, marketStatus: MARKET_STATUS_FROZEN_DISPUTE, dcrState: DCR_STATE_CIRCUIT_BREAKER_FROZEN }
        : m
    );
    // Pass a stale DCR belonging to market #3 while viewing #4
    const staleDcrForMkt3: DcrExplorerDto = {
      marketId: 3,
      symbol: "SOL>=210",
      title: "STALE_MARKET_3_SPEC",
      marketPubkey: "Mkt3",
      resolutionKind: 1,
      dcrState: 3,
      marketStatus: MARKET_STATUS_RESOLVED,
      teeQuorumThreshold: 2,
      teeAttestationMask: 3,
      teeAttestationCount: 2,
      teeEnclaveSigners: [],
      resolutionSpec: {
        version: "1",
        marketId: 3,
        symbol: "SOL>=210",
        question: "STALE_MARKET_3_QUESTION",
        sourceUrl: "",
        selector: "",
        cutoffTsS: 0,
        comparisonOp: ">=",
        thresholdBpsOrValue: "210",
        voidCondition: "STALE_VOID",
        quorumRule: "2/5",
      },
      resolutionSpecCanonicalJson: null,
      expectedSpecHashHex: "",
      onChainSpecHashHex: "deadbeef",
      hashVerified: true,
      dcrProposer: "",
      dcrChallenger: "",
      dcrEvidenceHashHex: "",
      proposerBondMicroUsdc: "500000000",
      challengerBondMicroUsdc: "0",
      fastTrackUnlockTsS: 0,
      proposedOutcomeBps: 10_000,
      resolvedOutcomeBps: 10_000,
      vwapPrice300sBps: 4_770,
      openInterestLots: "1000",
      oiWindowStartLots: "1000",
    };

    const html = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: "fomc-cut-25",
        markets: frozenCatalog,
        margin: makeMargin(),
        dcr: staleDcrForMkt3,
        juniorTailVault: null,
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
        onRedeemOutcome: async () => {},
      })
    );
    expect(html).not.toContain("STALE_MARKET_3_QUESTION");
    expect(html).not.toContain("Claim Payout");
    expect(html).toContain("Liquidity: Syncing\u2026");
  });
});

describe("Stream V3-B: Static Hygiene Gate (Zero Hex, Zero Blur, Zero Any, Zero Hardcodes)", () => {
  const OWNED_FILES = [
    "src/styles/predict.css",
    "src/components/predict/PredictFeedPage.tsx",
    "src/components/predict/PredictEventPage.tsx",
    "src/components/predict/PredictProbabilityChart.tsx",
    "src/components/predict/ProbabilityConePrimitive.ts",
    "src/components/predict/PredictOutcomeTicket.tsx",
    "src/components/predict/QuickBetTray.tsx",
    "src/components/predict/LivePredictionTape.tsx",
  ];

  test("all Stream V3-B files comply strictly with V3 hygiene rules", () => {
    const stripStringsAndComments = (src: string): string =>
      src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\r\n]*/g, "")
        .replace(/"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`/g, "")
        .replace(/\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[gimsuy]*/g, "");

    for (const rel of OWNED_FILES) {
      const content = readFileSync(join(ROOT, rel), "utf8");
      // ZERO hex color literals outside tokens.css
      expect(content).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      // ZERO backdrop-filter
      expect(content).not.toMatch(/backdrop-filter\s*:/i);
      // ZERO : any or as any
      expect(content).not.toMatch(/\bas\s+any\b|:\s*any\b/);
      // ZERO 100vh + overflow:hidden trap
      expect(content).not.toMatch(/height\s*:\s*100vh/i);
      // ZERO hardcoded "$200", "$196", "8.5%"
      expect(content).not.toContain('"$200"');
      expect(content).not.toContain('"$196"');
      expect(content).not.toContain('"8.5%"');
      // ZERO raw \uXXXX inside JSX text nodes (matching repo zero-slop CI gate!)
      if (rel.endsWith(".tsx")) {
        expect(stripStringsAndComments(content)).not.toMatch(/\\u[0-9a-fA-F]{4}/);
      }
    }
  });

  test("V3.5 & V4 Predict surface physics, typography discipline, ticket craft, medallions, centered header & chart framing contracts", () => {
    const predictCss = readFileSync(join(ROOT, "src/styles/predict.css"), "utf8");
    const shellCss = readFileSync(join(ROOT, "src/styles/shell.css"), "utf8");
    const emblemTsx = readFileSync(join(ROOT, "src/components/brand/EventEmblem.tsx"), "utf8");
    const chartTsx = readFileSync(join(ROOT, "src/components/predict/PredictProbabilityChart.tsx"), "utf8");

    // V7.2 Frontier-Lab Display Grotesque H1 (ZERO serif in predict.css!)
    const serifMatches = predictCss.match(/var\(--font-serif\)/g) ?? [];
    expect(serifMatches.length).toBe(0);
    expect(predictCss).toMatch(/\.predict-opener\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-weight:\s*660;[^}]*font-size:\s*38px;[^}]*line-height:\s*42px;[^}]*letter-spacing:\s*-0\.04em;/s);
    expect(predictCss).toMatch(/\.predict-hero-title\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-weight:\s*600;/s);
    expect(predictCss).toMatch(/\.event-detail-title\s*\{[^}]*font-family:\s*var\(--font-sans\);[^}]*font-weight:\s*600;/s);
    expect(predictCss).toMatch(/\.predict-panel-title\s*\{[^}]*font-size:\s*20px;[^}]*line-height:\s*28px;[^}]*font-weight:\s*600;/s);
    expect(predictCss).toMatch(/\.predict-card-title\s*\{[^}]*font-size:\s*17px;[^}]*line-height:\s*24px;[^}]*min-height:\s*48px;/s);

    // V7.2 Razor-sharp Swiss 2-column architectural hero, flush dashed-divider .predict-hero-right, dashed card footer & sharp cards
    expect(predictCss).toMatch(/\.predict-hero\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1\.45fr\)\s*minmax\(340px,\s*0\.95fr\);[^}]*background-color:\s*var\(--surface-2\);[^}]*border:\s*1px solid var\(--line-2\);[^}]*box-shadow:\s*none;/s);
    expect(predictCss).toMatch(/\.predict-hero-right\s*\{[^}]*margin:\s*0;[^}]*border-left:\s*1px dashed var\(--line-dash\);[^}]*border-radius:\s*0;/s);
    expect(predictCss).toMatch(/\.predict-card-footer\s*\{[^}]*border-top:\s*1px dashed var\(--line-dash\);/s);
    expect(predictCss).toMatch(/\.predict-feed-grid\s*\{[^}]*grid-template-columns:\s*repeat\(auto-fit,\s*minmax\(360px,\s*1fr\)\);/s);
    expect(predictCss).toMatch(/\.cluster-meter\s*\{[^}]*height:\s*8px;[^}]*border-radius:\s*var\(--r-bar\);/s);
    expect(predictCss).toMatch(/\.cluster-arb-footer\s*\{[^}]*background-color:\s*var\(--noon-tint\);/s);
    expect(predictCss).toMatch(/\.cluster-arb-btn\s*\{[^}]*border-radius:\s*var\(--r-chip\);/s);

    // Hyper-calm lean ticket: crisp architectural frame, sharp outcome buttons, borderless presets, compact single-line To Win well
    expect(predictCss).toMatch(/\.event-ticket-rail\s*\{[^}]*background-color:\s*var\(--surface-2\);[^}]*border:\s*1px solid var\(--line-2\);[^}]*box-shadow:\s*none;/s);
    expect(predictCss).toMatch(/\.ticket-outcome-btn\s*\{[^}]*height:\s*var\(--h-lg\);[^}]*border-radius:\s*var\(--r-chip\);/s);
    expect(predictCss).toMatch(/\.ticket-towin-box\s*\{[^}]*background-color:\s*var\(--surface-well\);[^}]*border:\s*0;/s);
    expect(predictCss).toMatch(/\.ticket-quick-chip\s*\{[^}]*border-radius:\s*var\(--r-chip\);[^}]*border:\s*0;[^}]*background-color:\s*var\(--surface-well\);/s);
    expect(predictCss).toMatch(/\.ticket-switch-row\s*\{[^}]*border-top:\s*1px solid var\(--line-1\);[^}]*background-color:\s*transparent;/s);
    expect(predictCss).toMatch(/\.cluster-outcome-row\s*\{[^}]*min-height:\s*44px;[^}]*border-top:\s*1px solid var\(--line-1\);/s);

    // V5 Zero-collision 3-column desktop header, tactile pills & bold coin/event medallions
    expect(shellCss).toMatch(/\.app-header\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto;/s);
    expect(shellCss).toMatch(/\.header-deposit-btn\s*\{[^}]*border-radius:\s*var\(--r-pill\);/s);
    expect(shellCss).toMatch(/\.live-status-pill\s*\{[^}]*background-color:\s*var\(--zenith-tint\);[^}]*color:\s*var\(--zenith-ink\);/s);
    expect(shellCss).toMatch(/\.event-emblem\.emblem-coin\s*\{[^}]*background-color:\s*var\(--surface-2\);[^}]*--sol-stop-1:/s);
    expect(emblemTsx).toContain("emblem-coin");
    expect(emblemTsx).toContain('stopColor="var(--sol-stop-1, var(--zenith))"');
    expect(emblemTsx).toContain('stopColor="var(--sol-stop-2, var(--o1))"');
    expect(emblemTsx).toContain('stopColor="var(--sol-stop-3, var(--nadir))"');
    expect(emblemTsx).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // Chart craft: no vertical gridlines, dotted horizontal lines, frameless axes, airy margins, curved area, pill TF + iOS Forecast switch
    expect(chartTsx).toContain("vertLines: { visible: false }");
    expect(chartTsx).toContain("style: LineStyle.Dotted");
    expect(chartTsx).toContain("borderVisible: false");
    expect(chartTsx).toContain("entireTextOnly: true");
    expect(chartTsx).toContain("lineType: LineType.Curved");
    expect(chartTsx).toContain("scaleMargins: { top: 0.18, bottom: 0.14 }");
    expect(chartTsx).toContain('theme.time === "noon" ? theme.surface2 : theme.surface1');
    expect(chartTsx).toContain("showCone ? 18 : 2");
    expect(chartTsx).toContain('role="switch"');
    expect(chartTsx).toContain('aria-label="Forecast"');
    expect(predictCss).toMatch(/\.event-chart-tf-group\s*\{[^}]*border-radius:\s*var\(--r-chip\);/s);
    expect(predictCss).toMatch(/\[data-time="midnight"\]\s*\.ticket-switch-thumb\s*\{[^}]*background-color:\s*var\(--fg-1\);/s);
  });

  test("V4 Concept A & C SSR verification: Prob Cone switch, compact collapsible To Win drawer, single-line superpower rows, chart formatters & full-bleed cluster arb footer", () => {
    const catalog = buildFullCatalog(true);
    const feedHtml = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: catalog,
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(feedHtml).toContain("emblem-token");
    expect(feedHtml).toContain("/tokens/sol.svg");
    expect(feedHtml).toContain("emblem-event");
    expect(feedHtml).toContain("cluster-arb-footer");
    expect(feedHtml).toContain(">Rebalance</button>");

    const ticketHtml = renderToStaticMarkup(
      React.createElement(PredictOutcomeTicket, {
        market: catalog[2]!,
        allMarkets: catalog,
        margin: makeMargin(),
        juniorTailVault: null,
        walletConnected: true,
        submitting: false,
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(ticketHtml).toContain('aria-label="Toggle order details"');
    expect(ticketHtml).toContain('aria-expanded="false"');
    expect(ticketHtml).toContain('aria-controls="');
    expect(ticketHtml).toMatch(/<label[^>]*class="ticket-switch-title"/);
    expect(ticketHtml).not.toContain("Capped max loss via protected collar floor");
    expect(ticketHtml).not.toContain("Atomic 2-leg combo with cross-margin offset");

    // Y-axis formatter hides out-of-bounds ticks (preventing duplicate 100%/0% with scaleMargins) and drops noisy .0
    expect(formatProbabilityAxisLabel(-10)).toBe("");
    expect(formatProbabilityAxisLabel(110)).toBe("");
    expect(formatProbabilityAxisLabel(0)).toBe("0%");
    expect(formatProbabilityAxisLabel(25)).toBe("25%");
    expect(formatProbabilityAxisLabel(47.7)).toBe("47.7%");
    expect(formatProbabilityAxisLabel(100)).toBe("100%");

    // Midnight horizontal gridline color must remain quiet (alpha <= 0.08, never 0.34)
    const baseTheme = readCanvasTheme();
    const midnightGrid = getQuietHorzGridColor({
      ...baseTheme,
      time: "midnight",
      line1: "rgba(160, 170, 255, 0.08)",
      line2: "rgba(160, 170, 255, 0.14)",
    });
    expect(midnightGrid).toBe("rgba(160, 170, 255, 0.060)");
    const noonGrid = getQuietHorzGridColor({
      ...baseTheme,
      time: "noon",
      line2: "rgb(210, 200, 179)",
    });
    expect(noonGrid).toBe("rgba(210, 200, 179, 0.360)");

    // UTC-deterministic tick mark formatting across Year, Month, Day, Time
    const utcTs = Math.floor(Date.UTC(2026, 10, 23, 14, 30, 0) / 1000) as Parameters<typeof formatChartTickMark>[0];
    expect(formatChartTickMark(utcTs, TickMarkType.Year, "en-US")).toBe("2026");
    expect(formatChartTickMark(utcTs, TickMarkType.Month, "en-US")).toBe("Nov");
    expect(formatChartTickMark(utcTs, TickMarkType.DayOfMonth, "en-US")).toContain("Nov");
    expect(formatChartTickMark(utcTs, TickMarkType.Time, "en-US")).toBe("14:30");
  });
});

afterAll(() => {
  telemetryStore.reset();
});
