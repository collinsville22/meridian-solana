import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import { AsciiProbabilityField } from "../src/components/visuals/AsciiProbabilityField";
import { SpectralRangeBar } from "../src/components/visuals/SpectralRangeBar";
import { CadMarginBlueprint } from "../src/components/visuals/CadMarginBlueprint";
import { HalftoneSolvencySpecimen } from "../src/components/visuals/HalftoneSolvencySpecimen";
import { SegmentedControl } from "../src/components/shared/SegmentedControl";
import { ContextReturnRibbon } from "../src/components/shell/ContextReturnRibbon";
import { PredictFeedPage, selectFeaturedHeroMarket } from "../src/components/predict/PredictFeedPage";
import { LandingPage } from "../src/components/landing/LandingPage";
import { FrontierOrbitCanvas } from "../src/components/landing/FrontierOrbitCanvas";
import { CreateMarketStudio } from "../src/components/create/CreateMarketStudio";
import { DepthRailProvider } from "../src/hooks/useDepthRail";

const ROOT = join(import.meta.dir, "..");
const Q64 = 1n << 64n;

function makeMarket(overrides: Partial<ExtendedMarketDto>): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: "MktPk1111111111111111111111111111111111111",
    slabPubkey: "SlabPk111111111111111111111111111111111111",
    usdcVaultPubkey: "VaultPk11111111111111111111111111111111111",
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
    ammLEffQ64: (1_000n * Q64).toString(),
    ammL0Q64: (1_000n * Q64).toString(),
    ammDynamicFeeBps: 15,
    dEffMicroUsdc: "250000000000",
    openInterestLots: "4200",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "500000000000",
    ...overrides,
  };
}

describe("V7 Frontier Lab: tokens.css Material, Contrast, Radii & Motion Contracts", () => {
  test("tokens.css locks DESIGN.md Tactile Obsidian default, Gallery Stone, WCAG AA signal inks, radii, and motion tokens", () => {
    const css = readFileSync(join(ROOT, "src/styles/tokens.css"), "utf8");

    // Tactile Obsidian (default) & WCAG AA signal tokens
    expect(css).toContain('[data-time="midnight"]');
    expect(css).toContain("--surface-0: #111214;");
    expect(css).toContain("--on-noon: #FFFFFF;");

    // Gallery Stone light mode & WCAG AA inks
    expect(css).toContain('[data-time="noon"]');
    expect(css).toContain("--surface-0: #F5F6F4;");
    expect(css).toContain("--warn-ink: #8A5800;");
    expect(css).toContain("--noon-ink: #C82E10;");

    // DESIGN.md architectural radii & flat hairline cards
    expect(css).toContain("--r-card: 16px;");
    expect(css).toContain("--r-panel: var(--r-card);");
    expect(css).toContain("--r-ctrl: 10px;");
    expect(css).toContain("--r-chip: var(--r-pill);");
    expect(css).toContain("--r-cad-tag: 6px;");
    expect(css).toContain("--elev-card: none;");

    // Motion & spring tokens
    expect(css).toContain("--spring-tab:");
    expect(css).toContain("--dur-press: 120ms;");
    expect(css).toContain("--dur-morph: 240ms;");
    expect(css).toContain("--dur-sheet: 320ms;");
  });
});

describe("V7 Frontier Lab: 4 Generative Artifacts + SegmentedControl + ContextReturnRibbon SSR", () => {
  test("AsciiProbabilityField renders 136px canvas + accessible .sr-only summary with zero hex literals", () => {
    const html = renderToStaticMarkup(
      React.createElement(AsciiProbabilityField, {
        sparkline: [0.42, 0.46, 0.51, 0.54],
        probability: 0.54,
        liquidityRatio: 0.78,
        liquidityUsd: 42_500,
        direction: "up",
        label: "SOL close above $200 probability field",
        height: 136,
      })
    );
    expect(html).toContain('class="v7-visual-frame v7-visual-h-136"');
    expect(html).toContain('class="v7-visual-canvas"');
    expect(html).toContain('data-height="136"');
    expect(html).toContain('class="sr-only"');
    expect(html).toContain("SOL close above $200 probability field: 54.0% Yes probability, trend up, liquidity $42.5K.");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("SpectralRangeBar renders plain-English Total vs X-Ray {Σp}, uses --o1..--o8 ONLY, and never leaks zenith/nadir", () => {
    const segments = [
      { id: "low", label: "Below $180", probability: 0.30, liquidityUsd: 18_000, colorIndex: 0 },
      { id: "mid", label: "$180 to $200", probability: 0.45, liquidityUsd: 31_000, hasPosition: true, colorIndex: 1 },
      { id: "high", label: "Above $200", probability: 0.25, liquidityUsd: 15_000, colorIndex: 2 },
    ];

    const plainHtml = renderToStaticMarkup(
      React.createElement(SpectralRangeBar, {
        segments,
        selectedId: "mid",
        onSelect: () => {},
        xrayMode: false,
      })
    );
    expect(plainHtml).toContain("3 OUTCOMES");
    expect(plainHtml).toContain("Total 100.0%");
    expect(plainHtml).not.toContain("Σp");
    expect(plainHtml).toContain("var(--o1)");
    expect(plainHtml).toContain("var(--o2)");
    expect(plainHtml).toContain("var(--o3)");
    expect(plainHtml).not.toContain("zenith");
    expect(plainHtml).not.toContain("nadir");
    expect(plainHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const xrayHtml = renderToStaticMarkup(
      React.createElement(SpectralRangeBar, {
        segments,
        sumProbability: 1.032,
        onRebalance: () => {},
        xrayMode: true,
      })
    );
    expect(xrayHtml).toContain("SIMPLEX SPECTRUM");
    expect(xrayHtml).toContain("{Σp = 103.2%}");
    expect(xrayHtml).not.toContain("Total 103.2%");
    expect(xrayHtml).not.toContain("zenith");
    expect(xrayHtml).not.toContain("nadir");

    const imbalancedPlainHtml = renderToStaticMarkup(
      React.createElement(SpectralRangeBar, {
        segments,
        sumProbability: 1.032,
        onRebalance: () => {},
        xrayMode: false,
      })
    );
    expect(imbalancedPlainHtml).toContain("Total 103.2% · Rebalance →");
  });

  test("CadMarginBlueprint switches cleanly between plain-English (PERP/HEDGE) and X-Ray (LEG A/B · ATOMIC 0x46)", () => {
    const plainHedgeHtml = renderToStaticMarkup(
      React.createElement(CadMarginBlueprint, {
        mode: "hedge",
        separateUsd: 500,
        togetherUsd: 310,
        legALabel: "SOL-PERP",
        legBLabel: "SOL-CLOSE-24H",
        liqBufferLabel: "+42% buffer",
        xrayMode: false,
      })
    );
    expect(plainHedgeHtml).toContain("PERP · SOL-PERP ↔ HEDGE · SOL-CLOSE-24H");
    expect(plainHedgeHtml).toContain("1-TX HEDGE");
    expect(plainHedgeHtml).toContain("SEPARATELY");
    expect(plainHedgeHtml).toContain("TOGETHER");
    expect(plainHedgeHtml).toContain("SAVE $190 · −38%");
    expect(plainHedgeHtml).not.toContain("LEG A");
    expect(plainHedgeHtml).not.toContain("ATOMIC 0x46");
    expect(plainHedgeHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const xrayHedgeHtml = renderToStaticMarkup(
      React.createElement(CadMarginBlueprint, {
        mode: "hedge",
        separateUsd: 500,
        togetherUsd: 310,
        legALabel: "SOL-PERP",
        legBLabel: "SOL-CLOSE-24H",
        xrayMode: true,
      })
    );
    expect(xrayHedgeHtml).toContain("LEG A · SOL-PERP ↔ LEG B · SOL-CLOSE-24H");
    expect(xrayHedgeHtml).toContain("ATOMIC 0x46");
    expect(xrayHedgeHtml).toContain("UNHEDGED");
    expect(xrayHedgeHtml).toContain("NETTED");

    const xrayPortfolioHtml = renderToStaticMarkup(
      React.createElement(CadMarginBlueprint, {
        mode: "portfolio",
        separateUsd: 420,
        togetherUsd: 280,
        xrayMode: true,
      })
    );
    expect(xrayPortfolioHtml).toContain("SPAN 9-NODE");
  });

  test("HalftoneSolvencySpecimen renders plain-English ($0.00 diff) vs X-Ray (0 µUSDC) with 7 accessible sectors", () => {
    const checks = Array.from({ length: 7 }, (_, i) => ({
      id: `check-${i + 1}`,
      title: `Check ${i + 1}`,
      ok: true,
      detail: "Verified",
    }));

    const plainHtml = renderToStaticMarkup(
      React.createElement(HalftoneSolvencySpecimen, {
        checks,
        selectedId: "check-1",
        liveSlot: 459_102_844,
        vaultDiffMicroUsdc: 0n,
        xrayMode: false,
      })
    );
    expect(plainHtml).toContain("v7-bayer-wrap");
    expect(plainHtml).toContain("v7-bayer-canvas");
    expect(plainHtml).toContain("7 of 7 checks passing, $0.00 diff");
    expect(plainHtml).not.toContain("µUSDC");
    expect(plainHtml).toContain("Sector 7: Check 7");
    expect(plainHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const xrayHtml = renderToStaticMarkup(
      React.createElement(HalftoneSolvencySpecimen, {
        checks,
        vaultDiffMicroUsdc: 0n,
        xrayMode: true,
      })
    );
    expect(xrayHtml).toContain("7 of 7 checks passing, 0 µUSDC");
    expect(xrayHtml).not.toContain("$0.00 diff");
  });

  test("SegmentedControl and ContextReturnRibbon SSR cleanly across variants and query states", () => {
    const tabsHtml = renderToStaticMarkup(
      React.createElement(SegmentedControl, {
        options: [
          { value: "a", label: "Alpha", badge: 3 },
          { value: "b", label: "Beta" },
        ],
        value: "a",
        ariaLabel: "Section tabs",
        variant: "tabs",
      })
    );
    expect(tabsHtml).toContain('role="tablist"');
    expect(tabsHtml).toContain('role="tab"');
    expect(tabsHtml).toContain('data-active="true"');
    expect(tabsHtml).toContain("segmented-badge");

    const navHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(SegmentedControl, {
          options: [
            { value: "predict", label: "Predict", href: "/predict" },
            { value: "perps", label: "Perps", href: "/perps" },
          ],
          value: "predict",
          ariaLabel: "Primary navigation",
          variant: "nav",
        })
      )
    );
    expect(navHtml).toContain("<nav");
    expect(navHtml).toContain('aria-current="page"');

    const solPerp = makeMarket({ marketId: 1, symbol: "SOL-PERP", slug: "sol-perp" });
    const emptyRibbon = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict/sol-close-24h" },
        React.createElement(ContextReturnRibbon, {
          search: "",
          markets: [solPerp],
        })
      )
    );
    expect(emptyRibbon).toBe("");

    const activeRibbon = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict/sol-close-24h" },
        React.createElement(ContextReturnRibbon, {
          search: "from=sol-perp&arm=hedge",
          markets: [solPerp],
          crossMarginSavedMicro: 140_000_000n,
        })
      )
    );
    expect(activeRibbon).toContain("context-return-ribbon");
    expect(activeRibbon).toContain("Return to SOL-PERP");
    expect(activeRibbon).toContain("Cross-margin hedge armed");
    expect(activeRibbon).toContain("Saves $140");
    expect(activeRibbon).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("PredictFeedPage has zero duplicate 'All' pill in predict-category-pills and renders all 3 Market Pulse tabs", () => {
    const nowS = Math.floor(Date.now() / 1000);
    const catalog: ExtendedMarketDto[] = [
      makeMarket({
        marketId: 3,
        symbol: "SOL-CLOSE-24H",
        title: "Will SOL close above strike in 24h?",
        instrumentKind: 1,
        markPriceQ64: ((4_800n * Q64) / 10_000n).toString(),
        expiryTsS: nowS + 86_400,
      }),
      makeMarket({
        marketId: 4,
        symbol: "BTC-100K",
        title: "Will BTC trade above $100K?",
        instrumentKind: 1,
        markPriceQ64: ((6_200n * Q64) / 10_000n).toString(),
        expiryTsS: nowS + 86_400 * 3,
      }),
      makeMarket({
        marketId: 5,
        symbol: "SOL-R1",
        title: "SOL Settlement Range: Below $180",
        instrumentKind: 1,
        markPriceQ64: ((3_300n * Q64) / 10_000n).toString(),
        expiryTsS: nowS + 86_400 * 2,
        simplex: {
          groupId: 1,
          nOutcomes: 3,
          outcomeIdx: 0,
          anchorMktId: 5,
          flags: 1,
          resolvedNoMask: 0,
          winnerIdx: 0xff,
          netCompleteSetsLots: "0",
        },
      }),
    ];

    const html = renderToStaticMarkup(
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

    const pillsMatch = html.match(/<div class="predict-category-pills"[^>]*>([\s\S]*?)<\/div>/);
    expect(pillsMatch).not.toBeNull();
    const allBtnMatches = pillsMatch![1]!.match(/>All<\/button>/g) ?? [];
    expect(allBtnMatches.length).toBe(1);

    // All 3 Market Pulse tabs present
    expect(html).toContain("Live Prediction Tape");
    expect(html).toContain("Biggest Movers (24h)");
    expect(html).toContain("Resolving Soon");
  });

  test("V7.2 Contested-Liquidity Hero Selection spotlights deep contested markets over dead 1% markets with deterministic tie-breakers", () => {
    const nowS = Math.floor(Date.now() / 1000);
    const deadSol = makeMarket({
      marketId: 3,
      symbol: "SOL>=200",
      title: "Will SOL close >= $200?",
      instrumentKind: 1,
      markPriceQ64: ((100n * Q64) / 10_000n).toString(), // 1% dead odds
      dEffMicroUsdc: "1310000000", // $1,310
      expiryTsS: nowS + 86_400,
    });
    const contestedFed = makeMarket({
      marketId: 4,
      symbol: "FOMC-CUT",
      title: "Will the Fed cut >= 25 bps?",
      instrumentKind: 1,
      markPriceQ64: ((6_400n * Q64) / 10_000n).toString(), // 64% contested
      dEffMicroUsdc: "36200000000", // $36.2K
      expiryTsS: nowS + 86_400 * 14,
    });

    // Dead 1% market #3 loses to contested 64% $36.2K market #4
    expect(selectFeaturedHeroMarket([deadSol, contestedFed])?.marketId).toBe(4);

    // Equal-liquidity contested tie breaks to marketId === 3
    const tiedSol = makeMarket({
      ...deadSol,
      markPriceQ64: ((5_200n * Q64) / 10_000n).toString(),
      dEffMicroUsdc: "36200000000",
    });
    expect(selectFeaturedHeroMarket([contestedFed, tiedSol])?.marketId).toBe(3);

    // Fallback when zero markets are in [1000, 9000] bps picks marketId === 3
    const deadOther = makeMarket({
      ...contestedFed,
      markPriceQ64: ((9_800n * Q64) / 10_000n).toString(),
    });
    expect(selectFeaturedHeroMarket([deadOther, deadSol])?.marketId).toBe(3);

    // SSR verifies Hero renders market #4 with [01 · FEATURED] and 144px field, deduplicated out of grid
    const html = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: [deadSol, contestedFed],
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
        onOpenCreateMarket: () => {},
      })
    );
    expect(html).toContain('data-hero-market-id="4"');
    expect(html).not.toContain("[01 \u00B7 FEATURED]");
    expect(html).toContain("v7-visual-h-144");
    expect(html).toContain("predict-header-controls");
    expect(html).toContain("predict-create-btn");
  });

  test("V7.3 AsciiProbabilityField flat vs moving modes SSR cleanly with zero hex literals", () => {
    const flatHtml = renderToStaticMarkup(
      React.createElement(AsciiProbabilityField, {
        sparkline: [0.64, 0.64, 0.64, 0.64],
        probability: 0.64,
        liquidityRatio: 0.72,
        liquidityUsd: 36_200,
        direction: "flat",
        label: "FOMC cut probability field",
        height: 144,
      })
    );
    expect(flatHtml).toContain('class="v7-visual-frame v7-visual-h-144"');
    expect(flatHtml).toContain('class="v7-visual-canvas"');
    expect(flatHtml).toContain('data-height="144"');
    expect(flatHtml).toContain("FOMC cut probability field: 64.0% Yes probability, trend flat, liquidity $36.2K.");
    expect(flatHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const movingHtml = renderToStaticMarkup(
      React.createElement(AsciiProbabilityField, {
        sparkline: [0.41, 0.49, 0.57, 0.64],
        probability: 0.64,
        liquidityRatio: 0.85,
        liquidityUsd: 88_000,
        direction: "up",
        label: "SOL close above $200 probability field",
        height: 144,
      })
    );
    expect(movingHtml).toContain("SOL close above $200 probability field: 64.0% Yes probability, trend up, liquidity $88.0K.");
    expect(movingHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("V7.3 HalftoneSolvencySpecimen pending={true} renders honest syncing state instead of fake 7/7 OK", () => {
    const checks = Array.from({ length: 7 }, (_, i) => ({
      id: `check-${i + 1}`,
      title: `Check ${i + 1}`,
      ok: true,
      detail: "Checking",
    }));

    const pendingHtml = renderToStaticMarkup(
      React.createElement(HalftoneSolvencySpecimen, {
        checks,
        pending: true,
        vaultDiffMicroUsdc: 0n,
        xrayMode: false,
      })
    );
    expect(pendingHtml).toContain("syncing 7 checks, $0.00 diff");
    expect(pendingHtml).toContain("Sector 1: Check 1 — checking");
    expect(pendingHtml).not.toContain("7 of 7 checks passing");
    expect(pendingHtml).not.toContain("7/7 OK");
    expect(pendingHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("V7.3 LandingPage & FrontierOrbitCanvas SSR cleanly with scoped midnight hero, 5 orbital nodes, bento & 6-type factory", () => {
    const nowS = Math.floor(Date.now() / 1000);
    const catalog: ExtendedMarketDto[] = [
      makeMarket({ marketId: 1, symbol: "SOL-PERP", instrumentKind: 0 }),
      makeMarket({
        marketId: 2,
        symbol: "BTC-PERP",
        instrumentKind: 0,
        markPriceQ64: (92_000_000_000n * Q64).toString(),
      }),
      makeMarket({
        marketId: 4,
        symbol: "FOMC-CUT",
        title: "Will the Fed cut >= 25 bps?",
        instrumentKind: 1,
        markPriceQ64: ((6_400n * Q64) / 10_000n).toString(),
        dEffMicroUsdc: "36200000000",
        expiryTsS: nowS + 86_400 * 14,
      }),
    ];

    const orbitHtml = renderToStaticMarkup(
      React.createElement(FrontierOrbitCanvas, {
        featuredLabel: "FOMC-CUT",
        featuredProb: 0.64,
        featuredSeries: [0.64, 0.64],
        simplexProbs: [0.3, 0.45, 0.25],
        nodes: [
          { id: "sol-perp", code: "SOL-PERP", value: "$185.00", sub: "+2.4%", route: "/perps/sol-perp", marketId: 1, tone: "o1" },
          { id: "btc-perp", code: "BTC-PERP", value: "$92,000", sub: "+1.1%", route: "/perps/btc-perp", marketId: 2, tone: "o2" },
          { id: "fomc", code: "FOMC-CUT", value: "64.0%", sub: "Binary", route: "/predict/fomc-cut-25", marketId: 4, tone: "zenith" },
          { id: "range", code: "SOL RANGE", value: "Σ 100%", sub: "3 Buckets", route: "/predict/sol-range", tone: "o3" },
          { id: "proofs", code: "DEVNET", value: "7/7 OK", sub: "$0.00 diff", route: "/proofs", tone: "noon" },
        ],
        liveSlot: 459_102_844,
        onNavigate: () => {},
      })
    );
    expect(orbitHtml).toContain("landing-orbit-canvas");
    expect(orbitHtml).toContain("landing-orbit-strip");
    expect(orbitHtml).toContain("SOL-PERP");
    expect(orbitHtml).toContain("DEVNET");
    expect(orbitHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const landingHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/" },
        React.createElement(LandingPage, {
          markets: catalog,
          health: {
            ok: true,
            slot: 459_102_844,
            rssBytes: 0,
            rssMb: 0,
            activeMarkets: 11,
            conservationDriftMicro: "0",
            vaultConservationOk: true,
            uptimeSec: 120,
          },
          wsConnected: true,
          gatewayUrl: "http://localhost:4000",
          networkConfig: {
            mode: "devnet",
            label: "Solana Devnet",
            shortLabel: "Devnet",
            gatewayUrl: "http://localhost:4000",
            rpcUrl: "https://api.devnet.solana.com",
            programId: "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG",
            lookupTableAddress: "L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL",
            solscanProgramUrl: "https://solscan.io/account/6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG?cluster=devnet",
            solscanAltUrl: "https://solscan.io/account/L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL?cluster=devnet",
            devnetDeployed: true,
          },
          defaultPerpSlug: "sol-perp",
          proofsPassedCount: 7,
          proofsTotalCount: 7,
          crossMarginSeparateMicro: 500_000_000n,
          crossMarginTogetherMicro: 310_000_000n,
          xrayMode: false,
          onOpenCreateMarket: () => {},
          onSelectMarket: () => {},
        })
      )
    );
    expect(landingHtml).toContain('data-time="midnight"');
    expect(landingHtml).toContain("Trade any outcome.");
    expect(landingHtml).toContain("Hedge any perp.");
    expect(landingHtml).toContain("One margin.");
    expect(landingHtml).toContain("Launch Predictions");
    expect(landingHtml).toContain("Open Perps Cockpit");
    expect(landingHtml).toContain("Create Any Market");
    expect(landingHtml).toContain("landing-orbit-canvas");
    expect(landingHtml).toContain("Run 7/7 Proofs");
    expect(landingHtml).toContain("Multi-Choice (12 Outcomes)");
    expect(landingHtml).toContain("AI + Human Verified");
    expect(landingHtml).toContain(
      "Bet on real-world events, earn protected dollar yield, and trade perpetuals from one wallet balance."
    );
    expect(landingHtml).not.toContain("OR-pm-AMM");
    expect(landingHtml).not.toContain("131 KiB Zero-Copy");
    expect(landingHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("V7.3 CreateMarketStudio world scoping (predict=3, perps=3, all=6) and initialType pre-selection", () => {
    const baseProps = {
      open: true,
      markets: [
        makeMarket({ marketId: 1, symbol: "SOL-PERP", instrumentKind: 0 }),
        makeMarket({ marketId: 2, symbol: "BTC-PERP", instrumentKind: 0 }),
      ],
      margin: null,
      walletPubkeyStr: "",
      subaccountId: 0,
      programId: "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG",
      onClose: () => {},
      onOpenDeposit: () => {},
      onGetNextMarketId: async () => ({ ok: true, marketIds: [32770] }),
      onGetWalletSolLamports: async () => 1_000_000_000n,
      onDeployPermissionlessMarket: async () => ({ ok: true, marketIds: [32770], resumedFromPartial: false }),
      onRegisterMarketMetadata: async () => ({ ok: true }),
      onDeploymentComplete: async () => {},
    };

    const predictHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(CreateMarketStudio, { ...baseProps, initialTab: "predict" })
      )
    );
    expect((predictHtml.match(/class="create-type-card(?:\s|")/g) ?? []).length).toBe(3);
    expect(predictHtml).toContain("Crypto Price Bet");
    expect(predictHtml).toContain("Multi-Range Bet");
    expect(predictHtml).toContain("Community Event");
    expect(predictHtml).not.toContain("Community Perp");
    expect(predictHtml).not.toContain("Formula Perp");
    expect(predictHtml).not.toContain("Funding Rate Swap");

    const perpsHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/perps/sol-perp" },
        React.createElement(CreateMarketStudio, { ...baseProps, initialTab: "perps" })
      )
    );
    expect((perpsHtml.match(/class="create-type-card(?:\s|")/g) ?? []).length).toBe(3);
    expect(perpsHtml).toContain("Community Perp");
    expect(perpsHtml).toContain("Formula Perp");
    expect(perpsHtml).toContain("Funding Rate Swap");
    expect(perpsHtml).not.toContain("Crypto Price Bet");
    expect(perpsHtml).not.toContain("Multi-Range Bet");
    expect(perpsHtml).not.toContain("Community Event");

    const allHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/" },
        React.createElement(CreateMarketStudio, { ...baseProps, initialTab: "all" })
      )
    );
    expect((allHtml.match(/class="create-type-card(?:\s|")/g) ?? []).length).toBe(6);
    expect(allHtml).toContain("Crypto Price Bet");
    expect(allHtml).toContain("Funding Rate Swap");

    const rangePresetHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/" },
        React.createElement(CreateMarketStudio, {
          ...baseProps,
          initialTab: "predict",
          initialType: "range_simplex",
        })
      )
    );
    expect(rangePresetHtml).toMatch(/aria-checked="true"[^>]*class="create-type-card is-selected"[^>]*>[\s\S]*?Multi-Range Bet/);
    expect(rangePresetHtml).toContain('data-testid="create-hypersimplex-builder"');
    expect(rangePresetHtml).toContain("Multi-Outcome Market Builder (2\u201364 outcomes)");
    expect(rangePresetHtml).toContain("Price Splits");
    expect(rangePresetHtml).toContain("Launch Multi-Outcome Market");

    const rangePresetDeskHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/" },
        React.createElement(
          DepthRailProvider,
          { value: "desk" },
          React.createElement(CreateMarketStudio, {
            ...baseProps,
            initialTab: "predict",
            initialType: "range_simplex",
          })
        )
      )
    );
    expect(rangePresetDeskHtml).toContain("Hyper-Simplex 2\u201364 Outcome Builder");
    expect(rangePresetDeskHtml).toContain("Launch Hyper-Simplex");
  });
});

describe("V7 Frontier Lab: Zero-GPU & Static Hygiene Audit", () => {
  const v7Files = [
    "src/components/visuals/AsciiProbabilityField.tsx",
    "src/components/visuals/SpectralRangeBar.tsx",
    "src/components/visuals/CadMarginBlueprint.tsx",
    "src/components/visuals/HalftoneSolvencySpecimen.tsx",
    "src/components/shared/SegmentedControl.tsx",
    "src/components/shell/ContextReturnRibbon.tsx",
    "src/components/landing/LandingPage.tsx",
    "src/components/landing/FrontierOrbitCanvas.tsx",
    "src/styles/landing.css",
  ];

  test("Zero hex literals, zero backdrop-filter blur, zero requestAnimationFrame idle loops, and zero : any", () => {
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const blurRe = /backdrop-filter\s*:/i;
    const rafRe = /\brequestAnimationFrame\b/;
    const anyRe = /:\s*any\b|\bas\s+any\b/;

    for (const rel of v7Files) {
      const src = readFileSync(join(ROOT, rel), "utf8");
      expect(hexRe.test(src)).toBe(false);
      expect(blurRe.test(src)).toBe(false);
      expect(rafRe.test(src)).toBe(false);
      expect(anyRe.test(src)).toBe(false);
    }
  });
});
