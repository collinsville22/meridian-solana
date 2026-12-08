import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { ActivityEventDto } from "@meridian/sdk/api-types";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../src/engine/apiTypes";
import { AppHeader } from "../src/components/shell/AppHeader";
import { CoachTour } from "../src/components/shell/CoachTour";
import { CommandPalette } from "../src/components/shell/CommandPalette";
import { DocumentFooter } from "../src/components/shell/DocumentFooter";
import { InspectorDrawer } from "../src/components/shell/InspectorDrawer";
import { PerpsAccountDock } from "../src/components/perps/PerpsAccountDock";
import {
  resolveLegacyTradeRedirect,
  resolveLegacyTradeTarget,
  resolveRouteMarketId,
} from "../src/hooks/useRouteMarketSync";
import { readCanvasTheme, readTokens } from "../src/utils/canvasTheme";
import {
  MINUS,
  formatBinaryProbPct,
  formatClockHms,
  formatCompactNumber,
  formatCompactUsd,
  formatHealthMultiple,
  formatTimeUntil,
  formatWarmingLabel,
  safeBigInt,
} from "../src/utils/numFormat";
import { isPerpsMarket, isPredictMarket, marketToRoute } from "../src/utils/routes";

const ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(ROOT, "src");
const LEGACY_FONTS_DIR = join(ROOT, "public", "fonts");

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe("L9 CI Gate: Zero-Slop Static Assertions (V3)", () => {
  const allSrcFiles = walkFiles(SRC_DIR, [".ts", ".tsx", ".css"]);
  const tsFiles = allSrcFiles.filter((f) => f.endsWith(".ts") || f.endsWith(".tsx"));
  const tsxFiles = allSrcFiles.filter((f) => f.endsWith(".tsx"));
  const cssFiles = allSrcFiles.filter((f) => f.endsWith(".css"));

  test("Zero Google Fonts CDN links in index.html and src/**", () => {
    const cdnRe = /fonts\.googleapis\.com|fonts\.gstatic\.com/i;
    const html = readFileSync(join(ROOT, "index.html"), "utf8");
    expect(cdnRe.test(html)).toBe(false);
    for (const file of allSrcFiles) {
      const text = readFileSync(file, "utf8");
      expect(cdnRe.test(text)).toBe(false);
    }
  });

  test("Zero hex color literals (#RGB..#RRGGBBAA) outside src/styles/tokens.css", () => {
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const offenders: string[] = [];
    for (const file of allSrcFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (rel === "src/styles/tokens.css") continue;
      const text = readFileSync(file, "utf8");
      if (hexRe.test(text)) {
        offenders.push(`${rel}: ${text.match(hexRe)?.[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero hardcoded demo price or APY literals ($200, $196, 8.5%) in src/**", () => {
    const hardcodedRe = /\$200\b|\$196\b|8\.5%/;
    const offenders: string[] = [];
    for (const file of allSrcFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      const m = text.match(hardcodedRe);
      if (m) {
        offenders.push(`${rel}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero hardcoded demo keypair seeds anywhere in src/**", () => {
    const secretRe = /DEMO_TRADER_KEYPAIR|DEMO_KEEPER_KEYPAIR|DEMO_DESK_KEYPAIR|MERIDIAN_GENESIS_V1/;
    const offenders: string[] = [];
    for (const file of allSrcFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (secretRe.test(readFileSync(file, "utf8"))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero banned Depth-1 copy strings across src/**", () => {
    const bannedPatterns = [
      "JUDGE CHAOS COCKPIT",
      "Super-Weapon",
      "Kill-Shot",
      "0 μUSDC Drift Verified",
      "100% JitoSOL Margin",
      "DEMO INSTITUTIONAL DESK",
      "alpha:false",
      "0-CU",
      "i8 from Lazer",
      "O(1) Slab Ring",
      "Collateral (0x42)",
      "OPCODE 0x32",
    ];
    const offenders: string[] = [];
    for (const file of allSrcFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      for (const banned of bannedPatterns) {
        if (text.includes(banned)) {
          offenders.push(`${rel} contains "${banned}"`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero `: any` or `as any` in src/**/*.{ts,tsx}", () => {
    const anyRe = /:\s*any\b|\bas\s+any\b/;
    const offenders: string[] = [];
    for (const file of tsFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (anyRe.test(readFileSync(file, "utf8"))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero inline style={{}} anywhere in src/**/*.tsx", () => {
    const inlineStyleRe = /style=\{\{/;
    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (inlineStyleRe.test(readFileSync(file, "utf8"))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero .kicker-brace classes anywhere in src/**/*.{ts,tsx,css}", () => {
    const offenders: string[] = [];
    for (const file of [...tsFiles, ...tsxFiles, ...cssFiles]) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (/kicker-brace/.test(readFileSync(file, "utf8"))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero pulsing dots, infinite animations, neon glows, or backdrop-filter blur in CSS", () => {
    const glowRe =
      /@keyframes\s+pulse|pulse-dot|animation-iteration-count\s*:\s*infinite|box-shadow\s*:\s*0\s+0\s+\d+px|backdrop-filter\s*:\s*blur/i;
    const offenders: string[] = [];
    for (const file of cssFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const m = readFileSync(file, "utf8").match(glowRe);
      if (m) {
        offenders.push(`${rel}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero height: 100vh + overflow: hidden traps on html, body, #root, or .app-shell", () => {
    const offenders: string[] = [];
    const blockRe = /(?:^|,|\s)(?:html|body|#root|\.app-shell)(?:\s*,|\s*\{)[^}]*\}/gm;
    for (const file of cssFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const css = readFileSync(file, "utf8");
      for (const m of css.matchAll(blockRe)) {
        const block = m[0];
        if (/height\s*:\s*100(?:d?vh|%)/i.test(block) && /overflow(?:-y)?\s*:\s*hidden/i.test(block)) {
          offenders.push(rel);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  test("App.tsx is strictly under 220 lines", () => {
    const appText = readFileSync(join(SRC_DIR, "App.tsx"), "utf8");
    const lineCount = appText.split(/\r?\n/).length;
    expect(lineCount).toBeLessThan(220);
  });

  test("solanaWallet.ts is never statically imported (lazy dynamic import only)", () => {
    const staticImportRe = /^\s*import\s+(?!type\b)[\s\S]*?from\s+["'][^"']*solanaWallet["']/m;
    const offenders: string[] = [];
    for (const file of tsFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      if (staticImportRe.test(readFileSync(file, "utf8"))) {
        offenders.push(rel);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("Zero raw \\uXXXX unicode escape sequences in JSX text nodes", () => {
    const stripStringsAndComments = (src: string): string =>
      src
        .replace(
          /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`/g,
          ""
        )
        .replace(/\/(?![/*])(?:\\.|\[(?:\\.|[^\]\\\r\n])*\]|[^/\\\r\n])+\/[gimsuy]*/g, "");
    const rawUnicodeRe = /\\u[0-9a-fA-F]{4}/;
    const offenders: string[] = [];
    for (const file of tsxFiles) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const stripped = stripStringsAndComments(readFileSync(file, "utf8"));
      const m = stripped.match(rawUnicodeRe);
      if (m) {
        offenders.push(`${rel}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  test("All 9 legacy V1 components and all 10 legacy V2 monoliths have been deleted", () => {
    const deletedFiles = [
      // Legacy V1 (9)
      "src/components/SuperWeaponsStrip.tsx",
      "src/components/PriceConeCanvas.tsx",
      "src/components/UnifiedDepthCanvas.tsx",
      "src/components/ExecutionTicket.tsx",
      "src/components/PositionsTab.tsx",
      "src/components/SpanSimulatorTab.tsx",
      "src/components/DcrVaultExplorerTab.tsx",
      "src/components/ChaosCockpit.tsx",
      "src/components/CollateralModal.tsx",
      // Legacy V2 monoliths (10)
      "src/styles/terminal.css",
      "src/components/canvas/MeridianCanvas.tsx",
      "src/components/canvas/LiquidityLadderCanvas.tsx",
      "src/components/shell/MarketStrip.tsx",
      "src/components/shell/HeroMarketBar.tsx",
      "src/components/shell/InstrumentHeader.tsx",
      "src/components/shell/StatusFooter.tsx",
      "src/components/shell/BottomLedger.tsx",
      "src/components/spaces/MarketsSpace.tsx",
      "src/components/composer/TradeComposer.tsx",
    ];
    for (const rel of deletedFiles) {
      expect(existsSync(join(ROOT, rel))).toBe(false);
    }
  });
});

describe("V3 Design System, Shell SSR, Route Sync & Formatting Contracts", () => {
  test("canvasTheme exposes full Noon & Midnight V3 tokens + aliases with zero hex literals", () => {
    const t = readCanvasTheme();
    expect(readTokens).toBe(readCanvasTheme);
    const requiredKeys = [
      "bg0",
      "bg1",
      "bg2",
      "bg3",
      "bg4",
      "bg5",
      "yes",
      "no",
      "gold",
      "ice",
      "ice2",
      "yesFill",
      "noFill",
      "goldFill",
      "onFill",
      "yesTint",
      "noTint",
      "goldTint",
      "iceTint",
      "lineSubtle",
      "lineMid",
      "surface0",
      "surface3",
      "up",
      "down",
      "signal",
    ] as const;
    for (const key of requiredKeys) {
      expect(typeof t[key]).toBe("string");
      expect(t[key].length).toBeGreaterThan(0);
      expect(/#[0-9a-fA-F]{3,8}\b/.test(t[key])).toBe(false);
    }
  });

  test("numFormat: never renders raw infinity, handles edge cases, warming labels, and compact notation", () => {
    expect(formatHealthMultiple(999_000n)).toBe(">99\u00D7");
    expect(formatHealthMultiple(1_000_000)).toBe(">99\u00D7");
    expect(formatHealthMultiple(Number.POSITIVE_INFINITY)).toBe(">99\u00D7");
    expect(formatHealthMultiple(35_000)).toBe("3.50\u00D7");
    expect(formatHealthMultiple(-5_000)).toBe(`${MINUS}0.50\u00D7`);
    expect(formatHealthMultiple(-1)).toBe("0.00\u00D7");
    expect(formatHealthMultiple(-1n)).toBe("0.00\u00D7");
    expect(formatHealthMultiple(1_000_000n)).not.toContain("\u221E");

    expect(formatWarmingLabel(0)).toBe("Syncing");
    expect(formatWarmingLabel(3)).toBe("Syncing \u00B7 3 obs");
    expect(formatCompactUsd(1_250_000_000_000n)).toBe("$1.25M");
    expect(formatCompactUsd(500_000n)).toBe("$0.50");
    expect(formatCompactUsd(0n)).toBe("Syncing");
    expect(formatCompactNumber(124_500)).toBe("124.5K");
    expect(formatBinaryProbPct(5_240, 1)).toBe("52.4%");
    expect(formatBinaryProbPct(5_240, 0)).toBe("52%");
    expect(formatTimeUntil(0)).toBe("Syncing");
    expect(formatClockHms(Number.NaN)).toBe("Syncing");
    expect(formatClockHms(0)).toBe("Syncing");
    expect(safeBigInt("42")).toBe(42n);
    expect(safeBigInt("bad", 7n)).toBe(7n);
    expect(safeBigInt("")).toBe(0n);
  });

  test("V3 Shell components render cleanly without raw infinity, raw unicode escapes, or crashes on warming data", () => {
    const Q64 = 1n << 64n;
    const perpMkt: ExtendedMarketDto = {
      marketId: 1,
      pubkey: "Mkt1",
      slabPubkey: "Slab1",
      usdcVaultPubkey: "Vault1",
      symbol: "SOL-PERP",
      title: "Solana Perpetual",
      instrumentKind: 0,
      riskGroupId: 0,
      marketStatus: 1,
      resolutionKind: 0,
      markPriceQ64: (182_450_000n * Q64).toString(),
      indexPriceQ64: (182_400_000n * Q64).toString(),
      parametricStrikeQ64: "0",
      expiryTsS: 0,
      ammScoreZQ64: "0",
      ammLEffQ64: "0",
      ammL0Q64: "0",
      ammDynamicFeeBps: 5,
      dEffMicroUsdc: "500000000000",
      openInterestLots: "4200",
      vaultConservationOk: true,
      totalVaultUsdcMicro: "1000000000000",
      change24hBps: 145,
      sessionVolumeMicroUsdc: "1250000000000",
      linkedMarketId: 3,
    };
    const binMkt: ExtendedMarketDto = {
      ...perpMkt,
      marketId: 3,
      symbol: "SOL-GE-K",
      title: "Will SOL close above strike?",
      instrumentKind: 1,
      markPriceQ64: ((5240n * Q64) / 10_000n).toString(),
      expiryTsS: Math.floor(Date.now() / 1000) + 86_400 * 3,
      linkedMarketId: 1,
      change24hBps: null,
      sessionChangeBps: 120,
    };
    const warmingBinMkt: ExtendedMarketDto = {
      ...binMkt,
      marketId: 99,
      symbol: "WARM-EVT",
      markPriceQ64: "0",
      sessionVolumeMicroUsdc: "0",
      openInterestLots: "0",
      expiryTsS: 0,
    };
    const margin: ExtendedMarginResponse = {
      marginPubkey: "Margin1",
      owner: "Owner1",
      slot: 1204,
      usdcBalanceMicro: "100000000000",
      solLamports: "0",
      jitosolLamports: "0",
      lockedOrderUsdcMicro: "0",
      openOrderCount: 0,
      perpPositions: [
        {
          slotIndex: 0,
          marketId: 1,
          riskGroupId: 0,
          baseLots: "25",
          quoteEntryMicroUsdc: "0",
          entryMarkQ64: (180_000_000n * Q64).toString(),
          cachedMarkPriceQ64: (182_450_000n * Q64).toString(),
          lockedBidLots: "0",
          lockedAskLots: "0",
          realizedPnlMicro: "0",
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
      span: {
        marginPubkey: "Margin1",
        owner: "Owner1",
        slot: 1204,
        weightedCollateralInitMicro: "100000000000",
        weightedCollateralMaintMicro: "100000000000",
        jitosolApyBps: null,
        unrealizedPnlMicro: "61250000",
        totalInitReqMicro: "178000000",
        totalMaintReqMicro: "120000000",
        healthInitQ64: (100n * Q64).toString(),
        healthMaintQ64: (100n * Q64).toString(),
        groups: [
          {
            riskGroupId: 0,
            spotPriceQ64: (182_450_000n * Q64).toString(),
            worstNodeLabel: "-5.0%",
            scenarioPnlNodesMicro: ["0", "0", "0", "0", "0", "0", "0", "0", "0"],
            oiMultiplierInitBps: 10_000,
            oiMultiplierMaintBps: 10_000,
            groupLossMaintMicro: "0",
          },
        ],
      },
    };
    const activity: ActivityEventDto[] = [
      {
        seq: 1,
        tsMs: Date.now(),
        slot: 1204,
        marketId: 1,
        marketSymbol: "SOL-PERP",
        opcodeHex: "0x41",
        actionName: "BatchRequote",
        signerRole: "mm",
        summary: "Market maker requoted 14 levels",
        cuEstimate: 42_000,
        driftMicroUsdc: "0",
      },
    ];

    const headerHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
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
            slot: 1204,
            rssBytes: 0,
            rssMb: 0,
            activeMarkets: 11,
            conservationDriftMicro: "0",
            vaultConservationOk: true,
            uptimeSec: 10,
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
      )
    );
    expect(headerHtml).toContain("MERIDIAN");
    expect(headerHtml).toContain("Predict");
    expect(headerHtml).toContain("Perps");
    expect(headerHtml).toContain("Portfolio");
    expect(headerHtml).toContain("Earn");
    expect(headerHtml).toContain("Proofs");

    const tourHtml = renderToStaticMarkup(React.createElement(CoachTour, {}));
    expect(tourHtml).toContain("coach-tour-popover");
    expect(tourHtml).toContain("Prediction Markets");

    const dockHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        markets: [perpMkt, binMkt],
        margin,
        ownOrders: [],
        fills: [],
        submitting: false,
        crossMarginTogetherMicro: 178_000_000n,
        crossMarginSeparateMicro: 420_000_000n,
        onSelectMarket: () => {},
        onCancelOrder: async () => {},
        onReduceOrderQty: async () => {},
      })
    );
    expect(dockHtml).toContain("Margin together");
    expect(dockHtml).toContain("Separately");
    expect(dockHtml).toContain("$242");

    const footerHtml = renderToStaticMarkup(
      React.createElement(DocumentFooter, {
        health: {
          ok: true,
          slot: 1204,
          rssBytes: 0,
          rssMb: 0,
          activeMarkets: 11,
          conservationDriftMicro: "0",
          vaultConservationOk: true,
          uptimeSec: 10,
        },
        wsConnected: true,
        networkConfig: {
          mode: "devnet",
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
        activityEvents: activity,
        proofsPassedCount: 7,
        proofsTotalCount: 7,
        xrayMode: false,
        onOpenActivity: () => {},
      })
    );
    expect(footerHtml).not.toContain("\\u00B7");
    expect(footerHtml).toContain("100% Backed \u00B7 $0 diff");
    expect(footerHtml).toContain("Devnet Proofs (7/7)");
    expect(footerHtml).toContain("Charts by TradingView");
    expect(footerHtml).toContain("Market maker requoted 14 levels");

    const inspectorRiskHtml = renderToStaticMarkup(
      React.createElement(InspectorDrawer, {
        open: true,
        tab: "risk",
        onChangeTab: () => {},
        onClose: () => {},
        market: perpMkt,
        margin,
        dcr: null,
        receipts: [],
        activityEvents: activity,
        xrayMode: false,
        onToggleXray: () => {},
      })
    );
    for (const lbl of ["\u2212Max", "\u2212Half", "+Half", "+Max", "Target 1\u2212", "Target 1+", "Target 2\u2212", "Target 2+"]) {
      expect(inspectorRiskHtml).toContain(lbl);
    }

    const paletteHtml = renderToStaticMarkup(
      React.createElement(CommandPalette, {
        open: true,
        onClose: () => {},
        markets: [perpMkt, binMkt, warmingBinMkt],
        activeMarketId: 1,
        xrayMode: false,
        onSelectMarket: () => {},
        onOpenDeposit: () => {},
        onOpenInspector: () => {},
        onToggleXray: () => {},
        onFaucetTopUp: async () => {},
      })
    );
    expect(paletteHtml).toContain("Search all 3 markets");
    expect(paletteHtml).toContain("Syncing");

    // Verify wouter route sync & legacy /trade/:symbol redirect helpers (including Simplex ?outcome=)
    const simplex5: ExtendedMarketDto = {
      ...binMkt,
      marketId: 5,
      symbol: "SOL-LT-180",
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
    };
    const simplex6: ExtendedMarketDto = {
      ...simplex5,
      marketId: 6,
      symbol: "SOL-180-200",
      simplex: { ...simplex5.simplex!, outcomeIdx: 1 },
    };
    const allMkts = [perpMkt, binMkt, simplex5, simplex6];
    expect(isPerpsMarket(perpMkt)).toBe(true);
    expect(isPredictMarket(binMkt)).toBe(true);
    expect(marketToRoute(perpMkt)).toBe("/perps/sol-perp");
    expect(marketToRoute(binMkt)).toBe("/predict/sol-close-24h");
    expect(marketToRoute(simplex6)).toBe("/predict/sol-range?outcome=6");
    expect(resolveRouteMarketId("/predict/sol-close-24h", "", allMkts)).toBe(3);
    expect(resolveRouteMarketId("/predict/sol-range", "?outcome=6", allMkts)).toBe(6);
    expect(resolveRouteMarketId("/predict/sol-range", "", allMkts)).toBe(5);
    expect(resolveRouteMarketId("/perps/sol-perp", "", allMkts)).toBe(1);
    expect(resolveRouteMarketId("/portfolio", "", allMkts)).toBeNull();
    expect(resolveRouteMarketId("/predict/unknown-slug", "", allMkts)).toBeNull();
    expect(resolveLegacyTradeRedirect("sol-perp", allMkts)).toBe("/perps/sol-perp");
    expect(resolveLegacyTradeRedirect("sol-close-24h", allMkts)).toBe("/predict/sol-close-24h");
    expect(resolveLegacyTradeRedirect(undefined, allMkts)).toBe("/perps/sol-perp");
    expect(resolveLegacyTradeRedirect("unknown-symbol", allMkts)).toBe("/perps/sol-perp");

    // Cold-load /trade/:symbol must resolve canonical slugs immediately and wait for non-canonical symbols
    expect(resolveLegacyTradeTarget("sol-close-24h", [], false)).toBe("/predict/sol-close-24h");
    expect(resolveLegacyTradeTarget("btc-perp", [], false)).toBe("/perps/btc-perp");
    expect(resolveLegacyTradeTarget("6", [], false)).toBe("/predict/sol-range?outcome=6");
    expect(resolveLegacyTradeTarget("SOL-GE-K", [], false)).toBeNull();
    expect(resolveLegacyTradeTarget("SOL-GE-K", allMkts, true)).toBe("/predict/sol-close-24h");
    expect(resolveLegacyTradeTarget("unknown-symbol", [], true)).toBe("/perps/sol-perp");

    // Shared composer utility classes must live globally in base.css (always loaded in index.css)
    const baseCss = readFileSync(join(SRC_DIR, "styles", "base.css"), "utf8");
    for (const cls of [".btn-xs", ".chip-ice", ".input-suffix", ".xray-block"]) {
      expect(baseCss).toContain(cls);
    }

    // index.html pre-paint script boots "/" in Noon Vellum unless meridian:theme-override is set
    const indexHtml = readFileSync(join(ROOT, "index.html"), "utf8");
    expect(indexHtml).toContain("meridian:theme-override");
    expect(indexHtml).not.toContain("meridian:last-world");
  });

  test("buildDraftInstructions honors explicit targetMarketId override over stale activeMarketId", async () => {
    const { Keypair } = await import("@solana/web3.js");
    const { deriveMarketStatePda } = await import("@meridian/sdk/pda");
    const { createTxBuildContext, buildDraftInstructions } = await import("../src/engine/txBuilders");
    const { GatewayApiClient } = await import("../src/engine/gatewayApi");
    const { notifyTxError } = await import("../src/components/shell/ProtocolToaster");

    const programIdStr = "Merd1anPerpPred1ct1onCLoB111111111111111111";
    const trader = Keypair.generate().publicKey;
    const Q64 = 1n << 64n;
    const mkt1: ExtendedMarketDto = {
      marketId: 1,
      pubkey: "Mkt1",
      slabPubkey: "Slab1",
      usdcVaultPubkey: "Vault1",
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
      openInterestLots: "100",
      vaultConservationOk: true,
      totalVaultUsdcMicro: "100000000000",
    };
    const mkt3: ExtendedMarketDto = {
      ...mkt1,
      marketId: 3,
      symbol: "SOL-GE-K",
      title: "SOL close above strike",
      instrumentKind: 1,
      markPriceQ64: ((5200n * Q64) / 10_000n).toString(),
    };
    const stubApi = {
      resolveMakers: async () => ({ makerMarginPubkeys: [] }),
    } as unknown as InstanceType<typeof GatewayApiClient>;

    // Context thinks activeMarketId = 1 (SOL-PERP), but Quick-Bet explicitly passes targetMarketId = 3
    const ctx = createTxBuildContext({
      programIdStr,
      traderPk: trader,
      subaccountId: 0,
      markets: [mkt1, mkt3],
      activeMarketId: 1,
      margin: null,
      api: stubApi,
      toWireTick: async (_m, px) => Math.round(px),
      ensureBaseGlobalTick: async () => 0,
    });

    const ixs = await buildDraftInstructions(
      ctx,
      {
        mode: "market",
        side: "BUY",
        isNo: false,
        lots: 10n,
        priceValue: 5_200,
        pegOffsetBps: 0,
        floorBps: 0,
        tif: 1,
      },
      3
    );
    expect(ixs.length).toBe(1);
    const expectedMkt3Pda = deriveMarketStatePda(3, ctx.programId).address;
    // Account index 2 in ExecuteHybridTrade (0x40) is marketState
    expect(ixs[0]!.keys[2]!.pubkey.equals(expectedMkt3Pda)).toBe(true);
    expect(ixs[0]!.data[0]).toBe(0x40);

    // Smoke-check notifyTxError helper
    const toastId = notifyTxError({
      title: "Test reject",
      opcode: "0x40",
      slot: 1204,
      driftMicro: "0",
      signature: "",
      errorMsg: "Insufficient margin",
    });
    expect(toastId).toBeDefined();
  });
});

describe("L9 CI Gate: Measured Bun.build Bundle & Self-Hosted Fontsource Budgets (DESIGN.md)", () => {
  test("Zero legacy Atkinson/Martian Mono/Newsreader fonts in public/fonts; self-hosted InterVariable, JetBrains Mono, and Meridian Math present", () => {
    if (existsSync(LEGACY_FONTS_DIR)) {
      const legacyFontFiles = readdirSync(LEGACY_FONTS_DIR).filter((f) =>
        /atkinson|martian|newsreader/i.test(f)
      );
      expect(legacyFontFiles).toEqual([]);
    }
    expect(existsSync(join(ROOT, "node_modules", "inter-ui", "inter-variable-latin.css"))).toBe(true);
    expect(
      existsSync(join(ROOT, "node_modules", "@fontsource-variable", "jetbrains-mono", "wght.css"))
    ).toBe(true);
    expect(existsSync(join(ROOT, "src", "assets", "fonts", "meridian-math.woff2"))).toBe(true);
    const fontsCss = readFileSync(join(SRC_DIR, "styles", "fonts.css"), "utf8");
    expect(fontsCss).toContain("meridian-math.woff2");
    expect(fontsCss).not.toContain("Newsreader");
  });

  test("Bun.build entry JS <= 65,000 B gz, entry CSS <= 14,000 B gz, and lazy code-splitting preserved", async () => {
    const outDir = mkdtempSync(join(tmpdir(), "meridian-bundle-gate-"));
    try {
      const jsBuild = await Bun.build({
        entrypoints: [join(SRC_DIR, "main.tsx")],
        outdir: outDir,
        target: "browser",
        splitting: true,
        minify: true,
      });
      expect(jsBuild.success).toBe(true);
      const jsEntry = jsBuild.outputs.find(
        (o) => o.kind === "entry-point" && o.path.endsWith("main.js")
      );
      expect(jsEntry).toBeDefined();
      const jsChunks = jsBuild.outputs.filter(
        (o) => o.kind === "chunk" && o.path.endsWith(".js")
      );
      expect(jsChunks.length).toBeGreaterThanOrEqual(5);

      const entryJsBuf = readFileSync(jsEntry!.path);
      const entryJsText = entryJsBuf.toString("utf8");
      // lightweight-charts MUST NOT be eagerly bundled into entry JS
      expect(entryJsText).not.toContain("createChart");
      const entryJsGz = gzipSync(entryJsBuf).length;
      expect(entryJsGz).toBeLessThanOrEqual(65_000);

      // Measure entry CSS rules (tokens + base + shell + fonts @font-face declarations without base64 woff2 payloads)
      const cssDir = join(outDir, "css");
      const cssEntryPath = join(outDir, "entry.css");
      const normalize = (p: string) => p.replace(/\\/g, "/");
      writeFileSync(
        cssEntryPath,
        [
          `@import "${normalize(join(SRC_DIR, "styles", "tokens.css"))}";`,
          `@import "${normalize(join(SRC_DIR, "styles", "base.css"))}";`,
          `@import "${normalize(join(SRC_DIR, "styles", "shell.css"))}";`,
        ].join("\n"),
        "utf8"
      );
      const cssBuild = await Bun.build({
        entrypoints: [cssEntryPath],
        outdir: cssDir,
        minify: true,
      });
      expect(cssBuild.success).toBe(true);
      const cssOut = cssBuild.outputs.find((o) => o.path.endsWith(".css"));
      expect(cssOut).toBeDefined();
      const entryCssGz = gzipSync(readFileSync(cssOut!.path)).length;
      expect(entryCssGz).toBeLessThanOrEqual(14_000);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  }, 30_000);
});
