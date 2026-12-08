import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import { MeridianLogo } from "../src/components/brand/MeridianLogo";
import { LuneGlyph, buildLunePath } from "../src/components/brand/LuneGlyph";
import { EventEmblem, resolveEventEmblemKind } from "../src/components/brand/EventEmblem";
import { RollingNum } from "../src/components/ui/RollingNum";
import { AppHeader } from "../src/components/shell/AppHeader";
import { DocumentFooter } from "../src/components/shell/DocumentFooter";
import { CommandPalette } from "../src/components/shell/CommandPalette";
import { ProtocolToaster, notifyTxReceipt } from "../src/components/shell/ProtocolToaster";
import { defaultTimeForPath } from "../src/hooks/useThemeWorld";
import { DepthRailProvider } from "../src/hooks/useDepthRail";
import { normalizeCanvasColor, readCanvasTheme } from "../src/utils/canvasTheme";
import { EM_DASH, formatPredictQuote } from "../src/utils/numFormat";
import {
  isPerpsMarket,
  isPredictMarket,
  marketToRoute,
  marketToSlug,
  resolvePerpsSlug,
  resolvePredictSlug,
  toKebabSlug,
} from "../src/utils/routes";

const ROOT = join(import.meta.dir, "..");
const Q64 = 1n << 64n;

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
    ammLEffQ64: "0",
    ammL0Q64: "0",
    ammDynamicFeeBps: 5,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "1000",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    ...overrides,
  };
}

describe("Stream V3-A: Brand Assets, Lune Math & Event Emblems", () => {
  test("MeridianLogo renders locked Transit Lune SVG + optional outlined MERIDIAN SVG wordmark", () => {
    const withWordmark = renderToStaticMarkup(React.createElement(MeridianLogo, { size: 24, showWordmark: true }));
    expect(withWordmark).toContain('viewBox="0 0 32 32"');
    expect(withWordmark).toContain("M16 5 A11 11 0 0 1 16 27 A2.6 11 0 0 1 16 5 Z");
    expect(withWordmark).toContain('viewBox="0 0 91.95 10.21"');
    expect(withWordmark).toContain('fill-rule="nonzero"');
    expect(withWordmark).toContain("MERIDIAN");

    const markOnly = renderToStaticMarkup(React.createElement(MeridianLogo, { size: 32, showWordmark: false }));
    expect(markOnly).not.toContain("MERIDIAN");
    expect(markOnly).not.toContain('viewBox="0 0 91.95 10.21"');
    expect(markOnly).toContain('aria-label="Meridian"');
  });

  test("LuneGlyph enforces exact spherical lune formula and edge boundaries", () => {
    expect(buildLunePath(0).mode).toBe("empty");
    expect(buildLunePath(-0.4).mode).toBe("empty");
    expect(buildLunePath(Number.NaN).mode).toBe("empty");
    expect(buildLunePath(1).mode).toBe("full");
    expect(buildLunePath(1.4).mode).toBe("full");

    const q25 = buildLunePath(0.25);
    expect(q25.mode).toBe("arc");
    expect(q25.d).toContain("A5.5 11 0 0 0 16 5 Z");

    const q50 = buildLunePath(0.5);
    expect(q50.mode).toBe("arc");
    expect(q50.d).toContain("A0.01 11 0 0 1 16 5 Z");

    const q618 = buildLunePath(0.618);
    expect(q618.mode).toBe("arc");
    expect(q618.d).toContain("A2.596 11 0 0 1 16 5 Z");

    const html = renderToStaticMarkup(React.createElement(LuneGlyph, { p: 0.48, size: 28 }));
    expect(html).toContain('role="img"');
    expect(html).toContain('aria-label="48% chance"');
    expect(html).toContain('width="28"');
  });

  test("EventEmblem resolves asset and geometric marks accurately", () => {
    expect(resolveEventEmblemKind(makeMarket({ symbol: "SOL-PERP" }))).toBe("sol");
    expect(resolveEventEmblemKind(makeMarket({ symbol: "BTC-PERP" }))).toBe("btc");
    expect(resolveEventEmblemKind(makeMarket({ symbol: "ETH-PERP" }))).toBe("eth");
    expect(resolveEventEmblemKind(makeMarket({ symbol: "MEME-PERP" }))).toBe("meme");
    expect(resolveEventEmblemKind(makeMarket({ symbol: "FOMC-CUT-25", title: "FOMC 25bps cut" }))).toBe("macro");
    expect(
      resolveEventEmblemKind(
        makeMarket({
          symbol: "SOL-180-200",
          instrumentKind: 1,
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
        })
      )
    ).toBe("cluster");
    expect(
      resolveEventEmblemKind(
        makeMarket({
          symbol: "SOL/ETH*1000",
          equation: { eqOp: 1, feedBId: 2, linkedEventMktId: 0, spreadBiasUsd: 0, scaleExp: 0 },
        })
      )
    ).toBe("equation");
    expect(
      resolveEventEmblemKind(
        makeMarket({
          symbol: "NEW-PERP",
          microSlab: {
            isolated: true,
            graduated: false,
            windDown: false,
            flags: 1,
            modeFlags: 0,
            creatorMarginKeyPrefix: "0x1",
            bondMicroUsdc: "500000000",
            creatorFeeAccruedMicro: "0",
            cumRealFeesMicro: "0",
            isoPoolMicro: "0",
            uncoveredLossMicro: "0",
            gradLastCkptTsS: 0,
            minDepthKusd: 50,
            gradCkptCount: 0,
            gradMinCkpts: 73,
            gradMinRealFeesMicro: "0",
          },
        })
      )
    ).toBe("micro");

    const html40 = renderToStaticMarkup(React.createElement(EventEmblem, { kind: "cluster", size: 40 }));
    expect(html40).toContain("event-emblem-40");
    expect(html40).toContain("var(--o1)");
    expect(html40).toContain("var(--o2)");
    expect(html40).toContain("var(--o3)");

    const solHtml = renderToStaticMarkup(React.createElement(EventEmblem, { kind: "sol", size: 40 }));
    expect(solHtml).toContain("M5.8 5.2H20.4L17.6 8.3H3L5.8 5.2Z");
    expect(solHtml).toContain("M3 10.45H17.6L20.4 13.55H5.8L3 10.45Z");
    expect(solHtml).toContain("M5.8 15.7H20.4L17.6 18.8H3L5.8 15.7Z");
  });

  test("RollingNum degrades cleanly in SSR and handles non-finite values", () => {
    const html = renderToStaticMarkup(
      React.createElement(RollingNum, {
        value: 185.42,
        prefix: "$",
        format: { minimumFractionDigits: 2, maximumFractionDigits: 2 },
      })
    );
    expect(html).toContain("$185.42");

    const fallbackHtml = renderToStaticMarkup(
      React.createElement(RollingNum, { value: null, fallback: "Warming" })
    );
    expect(fallbackHtml).toContain("Warming");
  });
});

describe("Stream V3-A: Canonical Slugs, Routes, Predict Quote & Theme Tokens", () => {
  const markets: ExtendedMarketDto[] = [
    makeMarket({ marketId: 1, symbol: "SOL-PERP", instrumentKind: 0 }),
    makeMarket({ marketId: 2, symbol: "BTC-PERP", instrumentKind: 0 }),
    makeMarket({ marketId: 3, symbol: "SOL>=200", instrumentKind: 1 }),
    makeMarket({ marketId: 4, symbol: "FOMC-CUT", instrumentKind: 1 }),
    makeMarket({
      marketId: 5,
      symbol: "SOL<180",
      instrumentKind: 1,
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
      instrumentKind: 1,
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
      instrumentKind: 1,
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
      instrumentKind: 0,
      equation: { eqOp: 1, feedBId: 2, linkedEventMktId: 0, spreadBiasUsd: 0, scaleExp: 0 },
    }),
    makeMarket({
      marketId: 10,
      symbol: "SOL\u00D7P(FOMC)",
      instrumentKind: 0,
      equation: { eqOp: 2, feedBId: 0, linkedEventMktId: 4, spreadBiasUsd: 0, scaleExp: 0 },
    }),
    makeMarket({ marketId: 32769, symbol: "MEME-PERP", instrumentKind: 0 }),
  ];

  test("routes.ts partitions 5 Predict vs 6 Perps markets and maps reboot-stable slugs", () => {
    const predict = markets.filter(isPredictMarket);
    const perps = markets.filter(isPerpsMarket);
    expect(predict.map((m) => m.marketId)).toEqual([3, 4, 5, 6, 7]);
    expect(perps.map((m) => m.marketId)).toEqual([1, 2, 8, 9, 10, 32769]);

    expect(marketToRoute(markets[2]!)).toBe("/predict/sol-close-24h");
    expect(marketToRoute(markets[3]!)).toBe("/predict/fomc-cut-25");
    expect(marketToRoute(markets[4]!)).toBe("/predict/sol-range?outcome=5");
    expect(marketToRoute(markets[5]!)).toBe("/predict/sol-range?outcome=6");
    expect(marketToRoute(markets[6]!)).toBe("/predict/sol-range?outcome=7");

    expect(marketToRoute(markets[0]!)).toBe("/perps/sol-perp");
    expect(marketToRoute(markets[1]!)).toBe("/perps/btc-perp");
    expect(marketToRoute(markets[7]!)).toBe("/perps/sol-fund-swap");
    expect(marketToRoute(markets[8]!)).toBe("/perps/sol-eth-1000");
    expect(marketToRoute(markets[9]!)).toBe("/perps/sol-x-p-fomc");
    expect(marketToRoute(markets[10]!)).toBe("/perps/meme-perp");

    expect(resolvePredictSlug("sol-close-24h", markets)?.marketId).toBe(3);
    expect(resolvePredictSlug("fomc-cut-25", markets)?.marketId).toBe(4);
    expect(resolvePredictSlug("sol-range", markets)?.marketId).toBe(5);
    expect(resolvePredictSlug("sol-range", markets, "7")?.marketId).toBe(7);
    expect(resolvePerpsSlug("sol-x-p-fomc", markets)?.marketId).toBe(10);
    expect(resolvePerpsSlug("meme-perp", markets)?.marketId).toBe(32769);

    expect(toKebabSlug("SOL/ETH\u00D71000")).toBe("sol-eth-x-1000");
    expect(marketToSlug(makeMarket({ marketId: 99, symbol: "FOO/BAR\u00D72", instrumentKind: 0 }))).toBe(
      "foo-bar-x-2"
    );

    // Malformed percent-encoded slugs must never throw URIError
    expect(resolvePredictSlug("%E0%A4%A", markets)).toBeUndefined();
    expect(resolvePerpsSlug("%", markets)).toBeUndefined();
  });

  test("formatPredictQuote formats canonical card, hero, matching-precision ask cents, exact tick, and warming states", () => {
    expect(formatPredictQuote(4820, 4850, 5200)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "48.2%",
      yesAskCents: "48.5\u00A2",
      noAskCents: "52.0\u00A2",
      exactTickCents: "48.20\u00A2",
    });

    expect(formatPredictQuote(4770, 4770, 5230)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "47.7%",
      yesAskCents: "47.7\u00A2",
      noAskCents: "52.3\u00A2",
      exactTickCents: "47.70\u00A2",
    });

    expect(formatPredictQuote(4810, 4810, 5190)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "48.1%",
      yesAskCents: "48\u00A2",
      noAskCents: "52\u00A2",
      exactTickCents: "48.10\u00A2",
    });

    // Asymmetric input (48c vs 52.5c) must promote BOTH sides to 1dp
    expect(formatPredictQuote(4800, 4800, 5250)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "48.0%",
      yesAskCents: "48.0\u00A2",
      noAskCents: "52.5\u00A2",
      exactTickCents: "48.00\u00A2",
    });

    // Exact 0.15c (15 bps) threshold boundary
    expect(formatPredictQuote(4815, 4815, 5185)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "48.1%",
      yesAskCents: "48\u00A2",
      noAskCents: "52\u00A2",
      exactTickCents: "48.15\u00A2",
    });
    expect(formatPredictQuote(4816, 4816, 5184)).toEqual({
      cardChancePct: "48%",
      heroChancePct: "48.2%",
      yesAskCents: "48.2\u00A2",
      noAskCents: "51.8\u00A2",
      exactTickCents: "48.16\u00A2",
    });

    // Extreme bounds & invalid inputs
    expect(formatPredictQuote(0)).toEqual({
      cardChancePct: "0%",
      heroChancePct: "0.0%",
      yesAskCents: "0\u00A2",
      noAskCents: "100\u00A2",
      exactTickCents: "0.00\u00A2",
    });
    expect(formatPredictQuote(10_000)).toEqual({
      cardChancePct: "100%",
      heroChancePct: "100.0%",
      yesAskCents: "100\u00A2",
      noAskCents: "0\u00A2",
      exactTickCents: "100.00\u00A2",
    });
    expect(formatPredictQuote(-5).cardChancePct).toBe("Syncing");
    expect(formatPredictQuote(Number.NaN).yesAskCents).toBe(EM_DASH);

    expect(formatPredictQuote(5000)).toEqual({
      cardChancePct: "50%",
      heroChancePct: "50.0%",
      yesAskCents: "50\u00A2",
      noAskCents: "50\u00A2",
      exactTickCents: "50.00\u00A2",
    });

    expect(formatPredictQuote(null)).toEqual({
      cardChancePct: "Syncing",
      heroChancePct: "Syncing",
      yesAskCents: EM_DASH,
      noAskCents: EM_DASH,
      exactTickCents: EM_DASH,
    });
  });

  test("defaultTimeForPath assigns Midnight across all MERIDIAN v2 routes by default (Obsidian)", () => {
    expect(defaultTimeForPath("/")).toBe("midnight");
    expect(defaultTimeForPath("/perps/sol-perp")).toBe("midnight");
    expect(defaultTimeForPath("/perps")).toBe("midnight");
    expect(defaultTimeForPath("/perps-info")).toBe("midnight");
    expect(defaultTimeForPath("/predict")).toBe("midnight");
    expect(defaultTimeForPath("/predict/sol-close-24h")).toBe("midnight");
    expect(defaultTimeForPath("/portfolio")).toBe("midnight");
    expect(defaultTimeForPath("/earn")).toBe("midnight");
    expect(defaultTimeForPath("/proofs")).toBe("midnight");
  });

  test("normalizeCanvasColor passes through rgb/rgba and never leaks raw color-mix without DOM", () => {
    expect(normalizeCanvasColor("rgba(59, 227, 176, 0.14)", "rgb(0, 0, 0)")).toBe(
      "rgba(59, 227, 176, 0.14)"
    );
    expect(
      normalizeCanvasColor("color-mix(in oklab, #056B50 8%, #FFFFFF)", "rgba(5, 107, 80, 0.08)")
    ).toBe("rgba(5, 107, 80, 0.08)");
  });

  test("canvasTheme exposes full V3.5 Noon & Midnight token surface with zero hex literals", () => {
    const t = readCanvasTheme();
    const v3Keys = [
      "surface0",
      "surface1",
      "surface2",
      "surfaceWell",
      "surface3",
      "surface4",
      "fg1",
      "fg2",
      "fg3",
      "zenith",
      "nadir",
      "noon",
      "noonInk",
      "noonFocus",
      "o1",
      "o2",
      "o3",
      "warn",
      "fontSans",
      "fontSerif",
      "fontMono",
    ] as const;
    for (const k of v3Keys) {
      expect(typeof t[k]).toBe("string");
      expect(t[k].length).toBeGreaterThan(0);
      expect(/#[0-9a-fA-F]{3,8}\b/.test(t[k])).toBe(false);
    }
    expect(t.fontSans).toContain("InterVariable");
    expect(t.fontSans).toContain('"Meridian Math"');
    expect(t.fontSerif).toContain("Newsreader Variable");
    expect(t.fontSerif).toContain('"Meridian Math"');
    expect(t.fontMono).toContain("JetBrains Mono Variable");
    expect(t.fontMono).toContain('"Meridian Math"');
  });
});

describe("Stream V3-A: Global Shell Components & Static Hygiene", () => {
  test("AppHeader, DocumentFooter, CommandPalette, and ProtocolToaster render cleanly", () => {
    const headerHtml = renderToStaticMarkup(
      React.createElement(AppHeader, {
        session: {
          mode: "external-wallet",
          pubkey: null,
          pubkeyStr: "",
          label: "Connect Wallet",
          subaccountId: 0,
          isRpcMode: true,
        },
        externalWallets: [],
        faucetBusy: false,
        health: {
          ok: true,
          slot: 541,
          rssBytes: 0,
          rssMb: 0,
          activeMarkets: 11,
          conservationDriftMicro: "0",
          vaultConservationOk: true,
          uptimeSec: 12,
        },
        wsConnected: true,
        effectiveTime: "noon",
        themeOverride: "auto",
        signalMode: "observatory",
        onToggleTime: () => {},
        onChangeThemeOverride: () => {},
        onChangeSignalMode: () => {},
        xrayMode: false,
        onToggleXray: () => {},
        onOpenDeposit: () => {},
        onOpenPalette: () => {},
        onOpenInspector: () => {},
        onDetectExternalWallets: async () => [],
        onConnectExternalWallet: async () => {},
      })
    );
    expect(headerHtml).toContain("MERIDIAN");
    expect(headerHtml).toContain("Predict");
    expect(headerHtml).toContain("Perps");
    expect(headerHtml).toContain("Portfolio");
    expect(headerHtml).toContain("Earn");
    expect(headerHtml).toContain("Proofs");
    expect(headerHtml).toContain("Live");
    expect(headerHtml).toContain("Solana Devnet \u00B7 Live Ledger");
    expect(headerHtml).not.toContain("Slot 541");
    expect(headerHtml).toContain("Connect Wallet");
    expect(headerHtml).toContain("Deposit");

    const deskHeaderHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(
          DepthRailProvider,
          { value: "desk" },
          React.createElement(AppHeader, {
            session: {
              mode: "external-wallet",
              pubkey: null,
              pubkeyStr: "",
              label: "Connect Wallet",
              subaccountId: 0,
              isRpcMode: true,
            },
            externalWallets: [],
            faucetBusy: false,
            health: {
              ok: true,
              rpcMode: "direct-rpc",
              programId: "G4k",
              slot: 541,
              vaultConservationOk: true,
              conservationDriftMicro: "0",
              marketsCount: 6,
            },
            wsConnected: true,
            defaultPerpSlug: "sol-perp",
            timeWorld: "noon",
            themeOverride: "auto",
            signalMode: "observatory",
            onToggleTime: () => {},
            onChangeThemeOverride: () => {},
            onChangeSignalMode: () => {},
            xrayMode: false,
            onToggleXray: () => {},
            onOpenDeposit: () => {},
            onOpenPalette: () => {},
            onOpenInspector: () => {},
            onDetectExternalWallets: async () => [],
            onConnectExternalWallet: async () => {},
          })
        )
      )
    );
    expect(deskHeaderHtml).toContain("Solana Devnet \u00B7 Slot 541");

    const landingHeaderHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/" },
        React.createElement(AppHeader, {
          session: {
            mode: "external-wallet",
            pubkey: null,
            pubkeyStr: "",
            label: "Connect Wallet",
            subaccountId: 0,
            isRpcMode: true,
          },
          externalWallets: [],
          faucetBusy: false,
          health: null,
          wsConnected: true,
          effectiveTime: "noon",
          themeOverride: "auto",
          signalMode: "observatory",
          onToggleTime: () => {},
          onChangeThemeOverride: () => {},
          onChangeSignalMode: () => {},
          xrayMode: false,
          onToggleXray: () => {},
          onOpenDeposit: () => {},
          onOpenPalette: () => {},
          onOpenInspector: () => {},
          onDetectExternalWallets: async () => [],
          onConnectExternalWallet: async () => {},
        })
      )
    );
    expect(landingHeaderHtml).toMatch(/<a[^>]*class="app-header-brand"[^>]*href="\/"|<a[^>]*href="\/"[^>]*class="app-header-brand"/);
    expect(landingHeaderHtml).toContain('aria-label="Meridian Home"');
    const primaryNavMatch = landingHeaderHtml.match(/<nav[^>]*aria-label="Primary navigation"[^>]*>([\s\S]*?)<\/nav>/);
    expect(primaryNavMatch).not.toBeNull();
    expect(primaryNavMatch![1]).not.toContain('data-active="true"');
    expect(primaryNavMatch![1]).not.toContain('aria-current="page"');

    const footerProps = {
      health: {
        ok: true,
        slot: 541,
        rssBytes: 0,
        rssMb: 0,
        activeMarkets: 11,
        conservationDriftMicro: "0",
        vaultConservationOk: true,
        uptimeSec: 12,
      },
      wsConnected: true,
      networkConfig: {
        mode: "devnet" as const,
        label: "Solana Devnet",
        shortLabel: "Devnet",
        gatewayUrl: "http://localhost:4000",
        rpcUrl: "https://api.devnet.solana.com",
        programId: "6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG",
        lookupTableAddress: "L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL",
        solscanProgramUrl:
          "https://solscan.io/account/6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG?cluster=devnet",
        solscanAltUrl:
          "https://solscan.io/account/L8pH2bkU1wgJzxyk6CQADsL4figpyvKiBp7mXAwHpbL?cluster=devnet",
        devnetDeployed: true,
      },
      proofsPassedCount: 7,
      proofsTotalCount: 7,
    };
    const footerHtml = renderToStaticMarkup(
      React.createElement(Router, { ssrPath: "/predict" }, React.createElement(DocumentFooter, footerProps))
    );
    expect(footerHtml).toContain("Solana Devnet");
    expect(footerHtml).toContain("Live Ledger");
    expect(footerHtml).not.toContain("Slot 541");
    expect(footerHtml).toContain("100% Backed \u00B7 $0 diff");
    expect(footerHtml).toContain("Devnet Proofs (7/7)");
    expect(footerHtml).toContain("Charts by TradingView");

    const deskFooterHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(DepthRailProvider, { value: "desk" }, React.createElement(DocumentFooter, footerProps))
      )
    );
    expect(deskFooterHtml).toContain("Slot 541");

    const paletteHtml = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        onClose: () => {},
        markets: [
          makeMarket({ marketId: 1, symbol: "SOL-PERP", instrumentKind: 0 }),
          makeMarket({
            marketId: 3,
            symbol: "SOL>=200",
            title: "Will SOL close above $200?",
            instrumentKind: 1,
            markPriceQ64: ((4800n * Q64) / 10_000n).toString(),
          }),
        ],
        activeMarketId: 1,
        xrayMode: false,
        onOpenDeposit: () => {},
        onOpenInspector: () => {},
        onToggleXray: () => {},
        onFaucetTopUp: async () => {},
      })
    );
    expect(paletteHtml).toContain("Prediction Events");
    expect(paletteHtml).toContain("Perpetuals &amp; Swaps");
    expect(paletteHtml).toContain("Actions &amp; Solana Devnet");
    expect(paletteHtml).toContain("Devnet Verification");
    expect(paletteHtml).toContain("Proofs");

    const toasterHtml = renderToStaticMarkup(React.createElement(ProtocolToaster, { time: "noon" }));
    expect(typeof toasterHtml).toBe("string");
    expect(typeof notifyTxReceipt).toBe("function");
  });

  test("Old public/fonts deleted, DESIGN.md InterVariable + JetBrains Mono + meridian-math.woff2 present, every --font-* stack includes Meridian Math, index.html valid", () => {
    expect(existsSync(join(ROOT, "public", "fonts"))).toBe(false);
    expect(existsSync(join(ROOT, "node_modules", "inter-ui", "inter-variable-latin.css"))).toBe(true);
    expect(
      existsSync(join(ROOT, "node_modules", "@fontsource-variable", "jetbrains-mono", "wght.css"))
    ).toBe(true);
    expect(existsSync(join(ROOT, "src", "assets", "fonts", "meridian-math.woff2"))).toBe(true);

    const tokensCss = readFileSync(join(ROOT, "src", "styles", "tokens.css"), "utf8");
    const fontDecls = [...tokensCss.matchAll(/^\s*(--font-[a-z-]+)\s*:\s*([^;]+);/gm)];
    expect(fontDecls.length).toBeGreaterThanOrEqual(3);
    for (const [, name, value] of fontDecls) {
      const families = value!.split(",").map((s) => s.trim());
      expect(families[1], `${name} must place "Meridian Math" 2nd before generic fallback`).toBe(
        '"Meridian Math"'
      );
    }

    const html = readFileSync(join(ROOT, "index.html"), "utf8");
    expect(html).toContain("MERIDIAN — Unified Prediction Markets &amp; Perpetuals");
    expect(html).toContain("meridian:theme-override");
    expect(html).toContain("root.dataset.time");
    expect(html).not.toMatch(/fonts\.googleapis\.com|fonts\.gstatic\.com/i);
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    for (const cssFile of ["fonts.css", "tokens.css", "base.css", "shell.css", "predict.css", "perps.css", "spaces.css", "landing.css"]) {
      const css = readFileSync(join(ROOT, "src", "styles", cssFile), "utf8");
      expect(css, `${cssFile} must not use backdrop-filter`).not.toMatch(/backdrop-filter\s*:/i);
      expect(css, `${cssFile} must not use Mona wdth font-variation-settings`).not.toMatch(
        /font-variation-settings\s*:[^;]*"wdth"/i
      );
      expect(css, `${cssFile} must use font-variant-numeric instead of font-feature-settings "tnum"`).not.toMatch(
        /font-feature-settings\s*:[^;]*"tnum"/i
      );
    }
    const predictCss = readFileSync(join(ROOT, "src", "styles", "predict.css"), "utf8");
    expect(predictCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*no-preference\)\s*\{\s*\.predict-card:hover\s*\{\s*transform:\s*translateY\(-1px\);/m);
    const numFormatTs = readFileSync(join(ROOT, "src", "utils", "numFormat.ts"), "utf8");
    expect(numFormatTs).not.toContain("\u2011");
  });
});
