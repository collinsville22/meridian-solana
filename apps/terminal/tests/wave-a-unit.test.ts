import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateMarginAccountSpanHealth,
  type MarginAccountData,
} from "@meridian/sdk/codecs";
import { startIndexerServer } from "../../../services/indexer-api/src/server";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import { GatewayApiClient, WalletSessionManager } from "../src/engine/gatewayApi";
import { TelemetryRingStore } from "../src/engine/telemetryStore";
import { readCanvasTheme } from "../src/utils/canvasTheme";
import {
  EM_DASH,
  MINUS,
  decimalsFromTick,
  formatBpsPct,
  formatHealthMultiple,
  formatHourlyFunding,
  formatLots,
  formatPrice,
  formatUsd,
  parseDecimalToBigInt,
  q64MicroToUsd,
  splitPipEmphasis,
} from "../src/utils/numFormat";
import { snapRepriceOrder } from "../src/utils/chartMath";
import {
  isPreGradIsolatedMicroSlab,
  pickSuggestedPartners,
  validateAtomicPairGuard,
} from "../src/components/composer/AtomicPairLegB";
import {
  clampCollarFloorBps,
  evaluateLiveCollarMetrics,
} from "../src/components/composer/CollarDecompositionBar";
import {
  applySyntheticLeg,
  computeBinaryPayout,
  computeBinaryPayoutFromLots,
  formatJitoSolCollateralStrip,
  makeFallbackGlobalConfig,
} from "../src/components/composer/composerHelpers";
import {
  buildFillTapeEntry,
  mapGatewayCandlesToCanvas,
  mapTradeFillsToTape,
} from "../src/hooks/useMeridianWorkspace";
import {
  normalizeActivityFrameData,
  parseGatewayWsFrame,
} from "../src/engine/gatewayApi";

function makeStubMarket(overrides: Partial<ExtendedMarketDto>): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: "11111111111111111111111111111111",
    slabPubkey: "11111111111111111111111111111111",
    usdcVaultPubkey: "11111111111111111111111111111111",
    symbol: "SOL-PERP",
    title: "SOL Perpetual",
    instrumentKind: 0,
    riskGroupId: 0,
    marketStatus: 1,
    resolutionKind: 0,
    markPriceQ64: (185_000_000n << 64n).toString(),
    indexPriceQ64: (185_000_000n << 64n).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
    ammScoreZQ64: "0",
    ammLEffQ64: "0",
    ammL0Q64: "0",
    ammDynamicFeeBps: 10,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "1000",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    ...overrides,
  };
}

describe("Wave A: numFormat exact decimal & formatting edge cases", () => {
  test("parseDecimalToBigInt parses exact fixed-point without float drift", () => {
    expect(parseDecimalToBigInt("5000", 6)).toBe(5_000_000_000n);
    expect(parseDecimalToBigInt("1,250.05", 6)).toBe(1_250_050_000n);
    expect(parseDecimalToBigInt("$0.000001", 6)).toBe(1n);
    expect(parseDecimalToBigInt(".5", 9)).toBe(500_000_000n);
    expect(parseDecimalToBigInt("123456789012.123456", 6)).toBe(123_456_789_012_123_456n);
    expect(parseDecimalToBigInt("1.5000000000", 6)).toBe(1_500_000n);
    expect(parseDecimalToBigInt("0", 6)).toBe(0n);

    // Invalid inputs return null
    expect(parseDecimalToBigInt("", 6)).toBeNull();
    expect(parseDecimalToBigInt("   ", 6)).toBeNull();
    expect(parseDecimalToBigInt("-5", 6)).toBeNull();
    expect(parseDecimalToBigInt("1.2345678", 6)).toBeNull();
    expect(parseDecimalToBigInt("1.2.3", 6)).toBeNull();
    expect(parseDecimalToBigInt("abc", 6)).toBeNull();
  });

  test("formatPrice derives decimals from tickSizeMicroUsdc & uses Unicode minus", () => {
    expect(decimalsFromTick(10_000, false)).toBe(2);
    expect(decimalsFromTick(1_000_000, false)).toBe(0);
    expect(decimalsFromTick(100, true)).toBe(2);
    expect(decimalsFromTick(1_000, true)).toBe(1);

    expect(formatPrice(185_500_000n, 10_000, false)).toBe("$185.50");
    expect(formatPrice(95_010_000_000n, 1_000_000, false)).toBe("$95,010");
    expect(formatPrice(425_000n, 1_000, true, false)).toBe("42.5\u00A2");
    expect(formatPrice(425_000n, 100, true, true)).toBe("42.50%");
    expect(formatPrice(null, 10_000, false)).toBe(EM_DASH);
  });

  test("formatUsd, formatLots, formatBpsPct, formatHourlyFunding & splitPipEmphasis", () => {
    expect(formatUsd(-12_345_678n, true)).toBe(`${MINUS}$12.35`);
    expect(formatUsd(12_340_000n, true)).toBe("+$12.34");
    expect(formatUsd(null)).toBe(EM_DASH);

    expect(formatLots(-2500n, true)).toBe(`${MINUS}2,500`);
    expect(formatLots(2500n, true)).toBe("+2,500");

    expect(formatBpsPct(-425, true, 2)).toBe(`${MINUS}4.25%`);
    expect(formatHourlyFunding(null)).toBe(EM_DASH);
    expect(formatHourlyFunding(-12)).toBe(`${MINUS}0.1200%/h`);
    expect(formatHourlyFunding(8)).toBe("+0.0800%/h");

    expect(formatHealthMultiple(24_500)).toBe("2.45\u00D7");
    expect(formatHealthMultiple(24_500n)).toBe("2.45\u00D7");
    expect(formatHealthMultiple(1_000_000n)).toBe(">99\u00D7");
    expect(splitPipEmphasis("$185.48", "$185.42")).toEqual({
      prefix: "$185.4",
      changed: "8",
    });
    // Must never return empty changed when shorter string matches prefix of prev
    expect(splitPipEmphasis("$185.4", "$185.40")).toEqual({
      prefix: "",
      changed: "$185.4",
    });
    // Suppress negative zero on sub-display rounding
    expect(formatUsd(-1n, true, 2)).toBe("$0.00");
    expect(formatPrice(-1n, 10_000, false)).toBe("$0.00");
    expect(formatBpsPct(-0.001, true, 2)).toBe("0.00%");
    expect(formatHourlyFunding(-0.00001)).toBe("0.0000%/h");
    // Exact micro-Q64 USD conversion without MAX_SAFE_INTEGER overflow on BTC ($95,123.45)
    expect(q64MicroToUsd(95_123_456_789n << 64n)).toBeCloseTo(95_123.456789, 6);
  });
});

describe("Wave A: AtomicPairLegB pre-grad micro-slab guard & partner ranking", () => {
  const solPerp = makeStubMarket({ marketId: 1, symbol: "SOL-PERP", instrumentKind: 0, riskGroupId: 0 });
  const solBin = makeStubMarket({ marketId: 3, symbol: "SOL>=200", instrumentKind: 1, riskGroupId: 0 });
  const preGradMicro = makeStubMarket({
    marketId: 100,
    symbol: "MEME-PERP",
    instrumentKind: 0,
    riskGroupId: 2,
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
      gradMinRealFeesMicro: "100000000",
    },
  });
  const graduatedMicro = makeStubMarket({
    ...preGradMicro,
    marketId: 101,
    symbol: "GRAD-PERP",
    microSlab: {
      ...preGradMicro.microSlab!,
      isolated: true,
      graduated: true,
    },
  });

  test("blocks pre-graduation isolated micro-slabs but allows graduated micro-slabs", () => {
    expect(isPreGradIsolatedMicroSlab(preGradMicro)).toBe(true);
    expect(isPreGradIsolatedMicroSlab(graduatedMicro)).toBe(false);
    expect(isPreGradIsolatedMicroSlab(solPerp)).toBe(false);

    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: preGradMicro }).allowed).toBe(false);
    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: graduatedMicro }).allowed).toBe(true);
    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: solPerp }).allowed).toBe(false);
    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: solBin, makerCount: 7 }).allowed).toBe(false);
    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: solBin, extraMarketCount: 5 }).allowed).toBe(false);
    expect(validateAtomicPairGuard({ marketA: solPerp, marketB: solBin, makerCount: 6, extraMarketCount: 4 }).allowed).toBe(true);
  });

  test("ranks same-group hedge partner first and excludes pre-grad isolated micro-slabs", () => {
    const partners = pickSuggestedPartners(solPerp, [solPerp, preGradMicro, graduatedMicro, solBin]);
    expect(partners.map((m) => m.marketId)).toEqual([3, 101]);
  });
});

describe("Wave A: CollarDecompositionBar, canvasTheme & telemetryStore", () => {
  test("evaluateLiveCollarMetrics preserves exact $1.00 conservation and live ammScoreZQ64 hazard", () => {
    const m = makeStubMarket({
      marketId: 3,
      symbol: "SOL>=200",
      instrumentKind: 1,
      ammScoreZQ64: (-(1n << 62n)).toString(), // z = -0.25
    });
    const res = evaluateLiveCollarMetrics({
      market: m,
      juniorTailVault: null,
      lots: 50n,
      entryPriceBps: 4_200,
      floorBps: 3_360,
    });
    expect(res).not.toBeNull();
    expect(res!.cTraderMicro + res!.cTailMicro + res!.cShortMicro).toBe(50n * 1_000_000n);
    expect(res!.leverageX).toBeCloseTo(5.0, 2);
    expect(res!.annualizedAprPct).toBeGreaterThan(0);
  });

  test("readCanvasTheme returns non-hex fallback colors in non-DOM environment", () => {
    const theme = readCanvasTheme();
    for (const val of Object.values(theme)) {
      if (typeof val === "string") {
        expect(/#[0-9a-fA-F]{3,8}\b/.test(val)).toBe(false);
      }
    }
  });

  test("TelemetryRingStore tracks honest native sessionTicks and CVD theme notifications", () => {
    const store = new TelemetryRingStore();
    store.upsertMarketTelemetry({
      marketId: 1,
      symbol: "SOL-PERP",
      instrumentKind: 0,
      riskGroupId: 0,
      resolutionKind: 0,
      markDisplay: 185,
      indexDisplay: 185,
      emaDisplay: 185,
      strikeDisplay: 0,
      ammScoreZ: 0,
      ammPhiProb: 0.5,
      ammLEffRatio: 1,
      ammDynamicFeeBps: 10,
      dEffUsd: 100_000,
      openInterestLots: 100,
      oiCeilingLots: 10_000,
      expiryTsS: 0,
      nowTsS: 1_700_000_000,
      slot: 10,
      wsLatencyMs: 5,
      vaultConservationOk: true,
      vaultDriftMicro: 0,
      jitosolApyPct: 8.5,
      bids: [],
      asks: [],
      candles: [],
      basisSpotSeries: [],
      conePoints: [],
      fills: [],
    });
    expect(store.getMarketSnapshot(1)?.sessionTicks?.length).toBe(1);
    store.updateBookAndTop(1, { markDisplay: 186, indexDisplay: 186, slot: 11 });
    expect(store.getMarketSnapshot(1)?.sessionTicks?.length).toBe(2);

    let notified = 0;
    const unsub = store.registerThemeListener(() => {
      notified += 1;
    });
    store.notifyThemeChanged();
    expect(notified).toBe(1);
    expect(store.themeEpoch).toBe(1);
    unsub();
  });

  test("Zero hex literals & zero banned copy in all Wave A files outside tokens.css", () => {
    const root = join(import.meta.dir, "..");
    const waveAFiles = [
      "index.html",
      "src/styles/base.css",
      "src/styles/shell.css",
      "src/utils/numFormat.ts",
      "src/utils/canvasTheme.ts",
      "src/utils/chartMath.ts",
      "src/components/ui/Num.tsx",
      "src/engine/gatewayApi.ts",
      "src/engine/telemetryStore.ts",
      "src/components/composer/composerHelpers.ts",
      "src/components/composer/AtomicPairLegB.tsx",
      "src/components/composer/CollarDecompositionBar.tsx",
      "src/components/composer/CollateralDrawer.tsx",
      "src/components/perps/PerpsOrderTicket.tsx",
      "src/components/predict/PredictOutcomeTicket.tsx",
    ];
    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const bannedRe =
      /JUDGE CHAOS COCKPIT|Super-Weapon|Kill-Shot|0 μUSDC Drift Verified|100% JitoSOL Margin|DEMO INSTITUTIONAL DESK|alpha:false|0-CU|i8 from Lazer|O\(1\) Slab Ring|Collateral \(0x42\)|OPCODE 0x32|desynchronized|DEMO_TRADER_KEYPAIR|DEMO_KEEPER_KEYPAIR|fonts\.googleapis\.com|\$790|\$1,240/;
    const rawJsxEscapeRe = /="[^"]*\\u[0-9a-fA-F]{4}/;
    const anyTypeRe = /:\s*any\b|\bas\s+any\b/;

    for (const rel of waveAFiles) {
      const content = readFileSync(join(root, rel), "utf8");
      expect(hexRe.test(content)).toBe(false);
      expect(bannedRe.test(content)).toBe(false);
      if (rel.endsWith(".tsx")) {
        expect(rawJsxEscapeRe.test(content)).toBe(false);
      }
      if (rel.endsWith(".ts") || rel.endsWith(".tsx")) {
        expect(anyTypeRe.test(content)).toBe(false);
      }
    }
  });
});

describe("Wave A: Regression tests for SPAN math, Canvas reprice/collar, and live Gateway/SimArena", () => {
  test("makeFallbackGlobalConfig ignores SOL-FUND-SWAP par and preserves SOL-PERP spot", () => {
    const solPerp = makeStubMarket({
      marketId: 1,
      symbol: "SOL-PERP",
      instrumentKind: 0,
      riskGroupId: 0,
      indexPriceQ64: (185_000_000n << 64n).toString(),
    });
    const solFundSwap = makeStubMarket({
      marketId: 8,
      symbol: "SOL-FUND-SWAP",
      instrumentKind: 0,
      riskGroupId: 0,
      indexPriceQ64: (100_000_000n << 64n).toString(),
      fundingRate: {
        sourceMarketId: 1,
        parUsd: 100,
        parMicroUsdc: "100000000",
        unit100PctMicroUsdc: "100000000",
        scaleExp: 0,
        emaQ64: "0",
        emaAprBps: 500,
        impliedAprBps: 750,
        dGateMicroUsdc: "0",
        lastTsS: 0,
        initialized: true,
        sampleCount: 10,
      },
    });
    const cfg = makeFallbackGlobalConfig([solPerp, solFundSwap]);
    expect(cfg.groupSpotPriceQ64[0] >> 64n).toBe(185_000_000n);
  });

  test("applySyntheticLeg handles Binary SELL NO, closing existing lots, and SPAN cross-margin savings", () => {
    const nowTsS = BigInt(Math.floor(Date.now() / 1000));
    const solPerp = makeStubMarket({
      marketId: 1,
      symbol: "SOL-PERP",
      instrumentKind: 0,
      riskGroupId: 0,
      markPriceQ64: (185_000_000n << 64n).toString(),
      indexPriceQ64: (185_000_000n << 64n).toString(),
    });
    const solBin = makeStubMarket({
      marketId: 3,
      symbol: "SOL-200-24H",
      instrumentKind: 1,
      riskGroupId: 0,
      markPriceQ64: ((42n << 64n) / 100n).toString(),
      parametricStrikeQ64: (200_000_000n << 64n).toString(),
      expiryTsS: Number(nowTsS + 86_400n),
    });
    const emptyBytes = new Uint8Array(32);
    const baseMargin: MarginAccountData = {
      discriminator: 0n,
      owner: "",
      ownerBytes: emptyBytes,
      delegate: "",
      delegateBytes: emptyBytes,
      usdcBalanceMicro: 10_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      lockedOrderUsdcMicro: 0n,
      lastHealthSlot: 1n,
      subaccountId: 0,
      activePerpMask: 0,
      activeOutcomeMask: 0,
      accountFlags: 0,
      perpSlotAnomalyProfitMask: 0,
      bump: 0,
      openOrderCount: 0,
      padHeader: 0n,
      perpPositions: [],
      outcomePositions: [],
    };

    // SELL NO on empty margin must acquire synthetic YES exposure (not a no-op!)
    const afterSellNo = applySyntheticLeg(baseMargin, {
      market: solBin,
      side: "SELL",
      isNo: true,
      lots: 200n,
    });
    expect(afterSellNo.outcomePositions.length).toBe(1);
    expect(afterSellNo.outcomePositions[0]!.yesLots).toBe(200n);
    expect(afterSellNo.outcomePositions[0]!.noLots).toBe(0n);

    // SELL YES closes existing YES lots instead of double-holding YES + NO
    const afterCloseYes = applySyntheticLeg(afterSellNo, {
      market: solBin,
      side: "SELL",
      isNo: false,
      lots: 200n,
    });
    expect(afterCloseYes.outcomePositions[0]!.yesLots).toBe(0n);
    expect(afterCloseYes.outcomePositions[0]!.noLots).toBe(0n);
    expect(afterCloseYes.outcomePositions[0]!.isActive).toBe(false);

    // Real SDK SPAN cross-margin check: Short 10 SOL-PERP + Long 250 SOL>=200 YES saves margin!
    const cfg = makeFallbackGlobalConfig([solPerp, solBin]);
    const legA = applySyntheticLeg(baseMargin, {
      market: solPerp,
      side: "SELL",
      isNo: false,
      lots: 10n,
    });
    const legB = applySyntheticLeg(baseMargin, {
      market: solBin,
      side: "BUY",
      isNo: false,
      lots: 250n,
    });
    const combined = applySyntheticLeg(legA, {
      market: solBin,
      side: "BUY",
      isNo: false,
      lots: 250n,
    });
    const sepA = evaluateMarginAccountSpanHealth(cfg, legA, nowTsS, false, []).totalMarginReqMicro;
    const sepB = evaluateMarginAccountSpanHealth(cfg, legB, nowTsS, false, []).totalMarginReqMicro;
    const together = evaluateMarginAccountSpanHealth(cfg, combined, nowTsS, false, []).totalMarginReqMicro;
    expect(together).toBeLessThan(sepA + sepB);
  });

  test("snapRepriceOrder emits canonical bps ticks on Binaries and clampCollarFloorBps caps at 10x", () => {
    const order = {
      subaccountId: 0,
      marginPubkey: "11111111111111111111111111111111",
      marketId: 3,
      ticker: "SOL-200-24H",
      orderId: "1",
      slotIdx: 0,
      side: "buy" as const,
      tickIdx: 4250,
      priceMicroUsdc: "425000",
      qtyLots: "100",
      flags: 0,
      isSyntheticNo: false,
      isOraclePegged: false,
      isRpi: false,
    };
    // Binary with 0.1c tick (1000 micro-USDC): dragging to 43.0c MUST emit newTickIdx = 4300 bps (not 430!)
    const draft = snapRepriceOrder(order, 0.43, 1_000, true);
    expect(draft).not.toBeNull();
    expect(draft!.newTickIdx).toBe(4300);
    expect(draft!.toPriceMicro).toBe(430_000n);

    // No-op drag to same price returns null
    expect(snapRepriceOrder(order, 0.425, 100, true)).toBeNull();

    // Collar floor bounds strictly cap leverage at 2x..10x (p0=5000 -> [2500, 4500])
    expect(clampCollarFloorBps(5_000, 4_750)).toBe(4_500);
    expect(clampCollarFloorBps(5_000, 1_000)).toBe(2_500);
  });

  test("Live Rust FFI GatewayApiClient & Devnet WalletSessionManager Spot-Scrub simulate + faucet", async () => {
    const { Keypair, PublicKey } = await import("@solana/web3.js");
    const rt = startIndexerServer({ port: 4105 });
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      const api = new GatewayApiClient({ baseUrl: "http://localhost:4105" });
      const session = new WalletSessionManager(api);

      const initialSnap = session.getSnapshot();
      expect(initialSnap.mode).toBe("external-wallet");
      expect(initialSnap.isRpcMode).toBe(true);
      expect(initialSnap.label).toBe("Connect Wallet");
      expect(initialSnap.pubkey).toBeNull();

      const health = await api.getHealth();
      expect(health.ok).toBe(true);

      const markets = await api.getMarkets();
      expect(markets.length).toBeGreaterThanOrEqual(4);

      const vaults = await api.getVaults();
      expect(vaults.length).toBeGreaterThanOrEqual(2);

      // 1. Connect external wallet session (Phantom) to seeded account & run Spot-Scrub simulate
      const demo = await api.getDemoAccounts();
      const demoPk = new PublicKey(demo.demoTraderPubkey);
      (globalThis as { window?: unknown }).window = {
        phantom: {
          solana: {
            isPhantom: true,
            publicKey: demoPk,
            connect: async () => ({ publicKey: demoPk }),
            disconnect: async () => {},
            signTransaction: async <T,>(tx: T) => tx,
          },
        },
      };

      const detected = await session.detectExternalWallets();
      expect(detected.some((w) => w.id === "phantom")).toBe(true);

      const connectedSnap = await session.connectExternalWallet("phantom");
      expect(connectedSnap.mode).toBe("external-wallet");
      expect(connectedSnap.isRpcMode).toBe(true);
      expect(connectedSnap.pubkeyStr).toBe(demo.demoTraderPubkey);
      expect(connectedSnap.brandName).toBe("Phantom");

      const scrubSim = await session.simulateInstructions(undefined, {
        spotShockBpsByGroup: { "0": 1500 },
      });
      expect(scrubSim.ok).toBe(true);
      expect(scrubSim.errorCode).toBe(0);
      expect(scrubSim.preSpan).not.toBeNull();
      expect(scrubSim.postSpan).not.toBeNull();

      const disconnectedSnap = await session.disconnectExternalWallet();
      expect(disconnectedSnap.pubkey).toBeNull();
      expect(disconnectedSnap.label).toBe("Connect Wallet");

      // 2. Structured gateway error response on invalid empty tx (returns { ok: false }, does not throw raw HTTP text)
      const badTx = await api.sendTx({ instructions: [] });
      expect(badTx.ok).toBe(false);

      // 3. Faucet provisioning for a newly generated wallet pubkey via POST /api/faucet
      const freshPubkey = Keypair.generate().publicKey.toBase58();
      const faucet = await api.requestFaucet({ owner: freshPubkey });
      expect(faucet.ok).toBe(true);
      expect(faucet.owner).toBe(freshPubkey);

      // 4. Phase 1 user endpoints (margins, orders, lp, activity)
      const [marginsList, ordersList, lpList, activity] = await Promise.all([
        api.getMargins(demo.demoTraderPubkey),
        api.getUserOrders(demo.demoTraderPubkey),
        api.getUserLp(demo.demoTraderPubkey),
        api.getActivity(20),
      ]);
      expect(marginsList.owner).toBe(demo.demoTraderPubkey);
      expect(Array.isArray(ordersList.orders)).toBe(true);
      expect(Array.isArray(lpList.positions)).toBe(true);
      expect(Array.isArray(activity)).toBe(true);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
      rt.stop();
    }
  });
});

describe("Stream D V2: Binary payout math, Honest JitoSOL strip, Candle/Fill hydration & WS activity", () => {
  test("Binary payout math derives (100 - p) / p dynamically with zero hardcoded values", () => {
    // At 52c with 0 fee: 100 shares cost $52, win $100 -> profit $48 -> +92.30%
    const p52 = computeBinaryPayoutFromLots({ lots: 100n, priceBps: 5_200, feeBps: 0 });
    expect(p52.spendMicro).toBe(52_000_000n);
    expect(p52.toWinMicro).toBe(100_000_000n);
    expect(p52.returnPct).toBeCloseTo(((100 - 52) / 52) * 100, 1);

    // At 25c with 0 fee: return is +300%
    const p25 = computeBinaryPayoutFromLots({ lots: 40n, priceBps: 2_500, feeBps: 0 });
    expect(p25.spendMicro).toBe(10_000_000n);
    expect(p25.toWinMicro).toBe(40_000_000n);
    expect(p25.returnPct).toBeCloseTo(300, 1);

    // Spend-based calculation with 10 bps fee
    const spend = computeBinaryPayout({ spendMicro: 100_000_000n, priceBps: 5_000, feeBps: 10 });
    expect(spend.feeMicro).toBe(100_000n);
    expect(spend.shares).toBe(199n);
    expect(spend.toWinMicro).toBe(199_000_000n);
    expect(spend.returnPct).toBeCloseTo(99, 1);
  });

  test("Honest JitoSOL strip switches strictly on jitosolApySource (zero fabricated APY)", () => {
    const fixture = formatJitoSolCollateralStrip({
      jitosolExchangeRateQ64: "0",
      jitosolExchangeRateBps: 11_850,
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
      observationCount: 0,
      jitosolStakingApyBps: 0,
      baseMakerRebateBps: 0,
      effectiveRestingYieldApyBps: 0,
    });
    expect(fixture.source).toBe("fixture-no-accrual");
    expect(fixture.text).toBe("1 JitoSOL = 1.1850 SOL \u00B7 On-chain rate");
    expect(fixture.apyText).toBeNull();
    expect(fixture.text).not.toContain("8.5%");

    const warming = formatJitoSolCollateralStrip({
      jitosolExchangeRateQ64: "0",
      jitosolExchangeRateBps: 11_850,
      jitosolApyBps: null,
      jitosolApySource: "warming",
      observationCount: 4,
      jitosolStakingApyBps: 0,
      baseMakerRebateBps: 0,
      effectiveRestingYieldApyBps: 0,
    });
    expect(warming.source).toBe("warming");
    expect(warming.text).toBe("Syncing \u00B7 4 obs");
    expect(warming.apyText).toBeNull();

    const accrued = formatJitoSolCollateralStrip({
      jitosolExchangeRateQ64: "0",
      jitosolExchangeRateBps: 11_920,
      jitosolApyBps: 742,
      jitosolApySource: "onchain-accrual",
      observationCount: 12,
      jitosolStakingApyBps: 742,
      baseMakerRebateBps: 0,
      effectiveRestingYieldApyBps: 742,
    });
    expect(accrued.source).toBe("onchain-accrual");
    expect(accrued.apyText).toBe("7.42%");

    // Fallback to margin.span.jitosolApySource when market.printJitoYield is omitted
    const fromSpan = formatJitoSolCollateralStrip(undefined, 11_850, {
      jitosolApyBps: null,
      jitosolApySource: "fixture-no-accrual",
    });
    expect(fromSpan.source).toBe("fixture-no-accrual");
    expect(fromSpan.text).toBe("1 JitoSOL = 1.1850 SOL \u00B7 On-chain rate");
  });

  test("telemetryStore hydrates real Pyth/SVM candles and recentTrades without wiping", () => {
    const store = new TelemetryRingStore();
    const baseMs = Date.now() - 60 * 60_000;
    const dtoCandles = Array.from({ length: 48 }, (_, i) => ({
      tsMs: baseMs + i * 60_000,
      slot: 100 + i,
      open: 180 + i * 0.1,
      high: 181 + i * 0.1,
      low: 179.5 + i * 0.1,
      close: 180.5 + i * 0.1,
      volumeLots: 25 + i,
      source: (i < 40 ? "pyth-benchmarks" : "meridian-svm") as "pyth-benchmarks" | "meridian-svm",
    }));
    const dtoTrades = [
      {
        slot: 147,
        tsMs: Date.now() - 1000,
        marketId: 1,
        side: "buy" as const,
        outcome: "PERP" as const,
        matchKind: "PERP" as const,
        priceBps: 0,
        priceMicro: "185200000",
        lots: "12",
        maker: "MakerPk",
        taker: "MyMarginPk",
      },
    ];
    const mappedCandles = mapGatewayCandlesToCanvas(dtoCandles);
    const mappedFills = mapTradeFillsToTape(dtoTrades, "MyMarginPk");
    expect(mappedCandles.length).toBe(48);
    expect(mappedFills.length).toBe(1);
    expect(mappedFills[0]!.isOwn).toBe(true);

    store.upsertMarketTelemetry({
      marketId: 1,
      symbol: "SOL-PERP",
      instrumentKind: 0,
      riskGroupId: 0,
      resolutionKind: 0,
      markDisplay: 185.2,
      indexDisplay: 185.1,
      emaDisplay: 185.2,
      strikeDisplay: 0,
      ammScoreZ: 0,
      ammPhiProb: 0.5,
      ammLEffRatio: 1,
      ammDynamicFeeBps: 5,
      dEffUsd: 500_000,
      openInterestLots: 1000,
      oiCeilingLots: 5000,
      expiryTsS: 0,
      nowTsS: Math.floor(Date.now() / 1000),
      slot: 147,
      wsLatencyMs: 2,
      vaultConservationOk: true,
      vaultDriftMicro: 0,
      jitosolApyPct: 0,
      bids: [],
      asks: [],
      candles: mappedCandles,
      basisSpotSeries: [],
      conePoints: [],
      fills: mappedFills,
      oracleSource: "pyth-benchmarks",
      liveSeamTsMs: baseMs + 40 * 60_000,
      liveSeamSlot: 140,
    });

    const snap = store.getMarketSnapshot(1);
    expect(snap).toBeDefined();
    expect(snap!.candles.length).toBe(48);
    expect(snap!.fills.length).toBe(1);
    expect(snap!.oracleSource).toBe("pyth-benchmarks");
    expect(snap!.liveSeamSlot).toBe(140);

    // WS trade frame with the exact same trade must deduplicate cleanly (zero duplicate tape rows)
    store.pushFill(1, buildFillTapeEntry(dtoTrades[0]!, "MyMarginPk"));
    expect(store.getMarketSnapshot(1)!.fills.length).toBe(1);
    expect(store.getMarketSnapshot(1)!.fills[0]!.isOwn).toBe(true);
  });

  test("parseGatewayWsFrame & normalizeActivityFrameData handle both snapshot arrays and live single events", () => {
    const singleRaw = JSON.stringify({
      type: "activity",
      topic: "activity",
      slot: 55,
      data: {
        seq: 7,
        tsMs: 1_700_000_000_000,
        slot: 55,
        marketId: 1,
        marketSymbol: "SOL-PERP",
        opcodeHex: "0x41",
        actionName: "BatchUpdateMarket",
        signerRole: "mm",
        summary: "Market maker requoted 14 levels",
        cuEstimate: 42_000,
        driftMicroUsdc: "0",
      },
    });
    const parsedSingle = parseGatewayWsFrame(singleRaw);
    expect(parsedSingle?.type).toBe("activity");
    expect(normalizeActivityFrameData(parsedSingle?.data).length).toBe(1);

    const arrRaw = JSON.stringify({
      type: "activity",
      topic: "activity",
      data: [
        {
          seq: 8,
          tsMs: 1_700_000_001_000,
          slot: 56,
          marketId: 1,
          marketSymbol: "SOL-PERP",
          opcodeHex: "0x02",
          actionName: "SyncPythLazerAndJito",
          signerRole: "keeper",
          summary: "Oracle sync",
          cuEstimate: 18_000,
          driftMicroUsdc: "0",
        },
      ],
    });
    const parsedArr = parseGatewayWsFrame(arrRaw);
    expect(normalizeActivityFrameData(parsedArr?.data).length).toBe(1);
    expect(parseGatewayWsFrame("{bad json")).toBeNull();
  });
});
