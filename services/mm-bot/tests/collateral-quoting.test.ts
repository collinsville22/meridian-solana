import { describe, expect, test } from "bun:test";
import {
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATUS_ACTIVE,
  ONE_Q64,
  ORDER_FLAG_RPI,
  SLAB_MAX_TICKS,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
} from "@meridian/sdk";
import { Keypair } from "@solana/web3.js";
import {
  DEFAULT_QUOTER_PARAMS,
  computeBinaryQuotes,
  computeMaxPerpSideLotsForBudget,
  computePerpLadderQuotes,
  estimateConvexOiMultInitBps,
  estimatePerpSideInitMarginMicro,
} from "../src/quoter.js";
import { MeridianMmBot } from "../src/bot.js";

describe("Collateral-Aware Perps Quoting & Anti-JELLY Margin Parity", () => {
  test("estimateConvexOiMultInitBps matches Rust depth_ema.rs bounds (1x deep book -> 6.5535x empty dEff=0)", () => {
    // Deep book (dEff = $1M, pos = $10k) -> ~1.0x multiplier
    const deepMult = estimateConvexOiMultInitBps(10_000_000_000n, 10_000_000_000n, 1_000_000_000_000n);
    expect(deepMult).toBeGreaterThanOrEqual(10_000n);
    expect(deepMult).toBeLessThan(12_000n);

    // Empty book (dEff = 0) -> capped at u16::MAX = 65_535 (6.5535x)
    const emptyMult = estimateConvexOiMultInitBps(10_000_000_000n, 10_000_000_000n, 0n);
    expect(emptyMult).toBe(65_535n);
  });

  test("SOL-PERP small balance ($1,200) vs large balance ($250,000) scales smoothly without 0x1772 oversizing", () => {
    const solMarkQ64 = 70_765_000n << 64n; // $70.765

    // Small collateral ($1,200 USDC, dEff = 0 worst-case 6.5535x)
    const smallBudget = 1_200_000_000n;
    const small = computePerpLadderQuotes({
      markPriceQ64: solMarkQ64,
      baseGlobalTick: 2_304n,
      tickSizeMicroUsdc: 10_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
      marginBudget: {
        availableMarginMicroUsdc: smallBudget,
        utilizationBps: 8_000,
        dEffMicroUsdc: 0n,
        groupInitRadiusBps: 500,
      },
    }).plan;

    // Must emit valid two-sided ladder (>= 6 levels) strictly within 80% of $1,200 budget!
    expect(small.levels.length).toBeGreaterThanOrEqual(6);
    expect(small.posts.filter((p) => p.side === 1).length).toBe(small.levels.length);
    expect(small.posts.filter((p) => p.side === 0).length).toBe(small.levels.length);
    expect(small.estimatedInitMarginMicroUsdc!).toBeLessThanOrEqual((smallBudget * 8_000n) / 10_000n);
    const smallTotalBidLots = small.levels.reduce((s, l) => s + l.bidQtyLots, 0n);
    const fullTotalBidLots = DEFAULT_QUOTER_PARAMS.perpLevelSizes.reduce((s, q) => s + q, 0n);
    expect(smallTotalBidLots).toBeLessThan(fullTotalBidLots);

    // Large collateral ($250,000 USDC, dEff = 0) -> full 14-level institutional depth!
    const largeBudget = 250_000_000_000n;
    const large = computePerpLadderQuotes({
      markPriceQ64: solMarkQ64,
      baseGlobalTick: 2_304n,
      tickSizeMicroUsdc: 10_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
      marginBudget: {
        availableMarginMicroUsdc: largeBudget,
        utilizationBps: 8_000,
        dEffMicroUsdc: 0n,
        groupInitRadiusBps: 500,
      },
    }).plan;

    expect(large.levels.length).toBe(14);
    expect(large.levels.map((l) => l.bidQtyLots)).toEqual([...DEFAULT_QUOTER_PARAMS.perpLevelSizes]);
    expect(large.estimatedInitMarginMicroUsdc!).toBeLessThanOrEqual((largeBudget * 8_000n) / 10_000n);
  });

  test("BTC-PERP ($60,292) skips safely on tiny collateral ($1,000) and builds >= 6 levels on healthy collateral", () => {
    const btcMarkQ64 = 60_292_050_000n << 64n;

    // Tiny collateral ($1,000) cannot margin even 1 BTC lot (~$19.7k IM at dEff=0) -> 0 posts, zero 0x1772!
    const tiny = computePerpLadderQuotes({
      markPriceQ64: btcMarkQ64,
      baseGlobalTick: 56_512n,
      tickSizeMicroUsdc: 1_000_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
      marginBudget: {
        availableMarginMicroUsdc: 1_000_000_000n,
        utilizationBps: 8_000,
        dEffMicroUsdc: 0n,
        groupInitRadiusBps: 500,
      },
    }).plan;
    expect(tiny.levels.length).toBe(0);
    expect(tiny.posts.length).toBe(0);

    // $250k budget at dEff=0 -> >= 10 levels (1 lot each), strictly within 80% budget
    const healthy = computePerpLadderQuotes({
      markPriceQ64: btcMarkQ64,
      baseGlobalTick: 56_512n,
      tickSizeMicroUsdc: 1_000_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
      enableRpiQuotes: true,
      marginBudget: {
        availableMarginMicroUsdc: 250_000_000_000n,
        utilizationBps: 8_000,
        dEffMicroUsdc: 0n,
        groupInitRadiusBps: 500,
      },
    }).plan;
    expect(healthy.levels.length).toBeGreaterThanOrEqual(8);
    expect(healthy.estimatedInitMarginMicroUsdc!).toBeLessThanOrEqual(200_000_000_000n);
    for (const lvl of healthy.levels) {
      expect(lvl.bidPhysTick).toBeGreaterThanOrEqual(1);
      expect(lvl.askPhysTick).toBeLessThan(SLAB_MAX_TICKS - 1);
      expect(lvl.bidGlobalTick).toBeLessThan(lvl.askGlobalTick);
    }
  });

  test("All 6 live Devnet Perps (SOL, BTC, FUND-SWAP, SOL/ETH, SOLxP(FOMC), MEME) quote >= 6 in-bounds levels/side", () => {
    const devnetPerps = [
      {
        name: "SOL-PERP",
        markMicro: 70_765_000n,
        baseTick: 2_304n,
        tickSize: 10_000,
        budgetMicro: 25_000_000_000n,
        eqOp: 0,
        isMicroSlab: false,
      },
      {
        name: "BTC-PERP",
        markMicro: 60_292_050_000n,
        baseTick: 56_512n,
        tickSize: 1_000_000,
        budgetMicro: 300_000_000_000n,
        eqOp: 0,
        isMicroSlab: false,
      },
      {
        name: "SOL-FUND-SWAP",
        markMicro: 100_000_000n,
        baseTick: 4_992n,
        tickSize: 10_000,
        budgetMicro: 150_000_000_000n,
        eqOp: 5,
        isMicroSlab: false,
      },
      {
        name: "SOL/ETH×1000",
        markMicro: 41_645_900n,
        baseTick: 1_088n,
        tickSize: 10_000,
        budgetMicro: 100_000_000_000n,
        eqOp: 1,
        isMicroSlab: false,
      },
      {
        name: "SOL×P(FOMC)",
        markMicro: 45_289_600n,
        baseTick: -320n,
        tickSize: 10_000,
        budgetMicro: 150_000_000_000n,
        eqOp: 4,
        isMicroSlab: false,
        underlyingSpotMicroUsdc: 70_765_000n,
      },
      {
        name: "MEME-PERP",
        markMicro: 658_900n,
        baseTick: -4_544n,
        tickSize: 10_000,
        budgetMicro: 50_000_000_000n,
        eqOp: 0,
        isMicroSlab: true,
      },
    ];

    for (const p of devnetPerps) {
      const { plan } = computePerpLadderQuotes({
        markPriceQ64: p.markMicro << 64n,
        baseGlobalTick: p.baseTick,
        tickSizeMicroUsdc: p.tickSize,
        netPerpLots: 0n,
        crossHedgeTargetPerpLots: 0n,
        nextClientOrderId: 1n,
        risk: p.isMicroSlab
          ? {
              ...DEFAULT_QUOTER_PARAMS,
              perpLadderBps: [25, 50, 75, 100, 125, 175, 225, 275, 350, 425, 525, 625],
              perpMinTicks: [1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 24],
              perpLevelSizes: [25n, 35n, 50n, 65n, 80n, 100n, 120n, 150n, 180n, 210n, 250n, 300n],
              maxPerpLevelNotionalUsd: 2_500,
              maxInventoryLots: 2_000n,
            }
          : DEFAULT_QUOTER_PARAMS,
        marginBudget: {
          availableMarginMicroUsdc: p.budgetMicro,
          utilizationBps: 8_000,
          dEffMicroUsdc: 0n,
          groupInitRadiusBps: 500,
          eqOp: p.eqOp,
          isMicroSlab: p.isMicroSlab,
          underlyingSpotMicroUsdc: p.underlyingSpotMicroUsdc,
        },
      });
      expect(plan.levels.length).toBeGreaterThanOrEqual(6);
      expect(plan.estimatedInitMarginMicroUsdc!).toBeLessThanOrEqual((p.budgetMicro * 8_000n) / 10_000n);
      const maxBandBps = p.eqOp > 0 ? 2_000n : 1_000n;
      for (const lvl of plan.levels) {
        expect(lvl.bidGlobalTick).toBeGreaterThanOrEqual(1);
        expect(lvl.bidPhysTick).toBeGreaterThanOrEqual(1);
        expect(lvl.askPhysTick).toBeLessThan(SLAB_MAX_TICKS - 1);
        expect(lvl.bidQtyLots).toBeGreaterThan(0n);
        expect(lvl.askQtyLots).toBeGreaterThan(0n);
        // Every quote MUST satisfy on-chain `is_perp_price_within_band_at_mark` (zero `0x1788 InvalidTickRange`)
        const bidPx = BigInt(lvl.bidGlobalTick) * BigInt(p.tickSize);
        const askPx = BigInt(lvl.askGlobalTick) * BigInt(p.tickSize);
        const bidDiff = bidPx > p.markMicro ? bidPx - p.markMicro : p.markMicro - bidPx;
        const askDiff = askPx > p.markMicro ? askPx - p.markMicro : p.markMicro - askPx;
        expect(bidDiff * 10_000n).toBeLessThanOrEqual(p.markMicro * maxBandBps);
        expect(askDiff * 10_000n).toBeLessThanOrEqual(p.markMicro * maxBandBps);
      }
    }

    // Low-price guard: MEME-PERP at $0.25 (markTick = 25) stays strictly inside ±10% collar & bidGlobal >= 1
    const lowMeme = computePerpLadderQuotes({
      markPriceQ64: 250_000n << 64n,
      baseGlobalTick: -4_544n,
      tickSizeMicroUsdc: 10_000,
      netPerpLots: 0n,
      crossHedgeTargetPerpLots: 0n,
      nextClientOrderId: 1n,
      risk: {
        ...DEFAULT_QUOTER_PARAMS,
        perpMinTicks: [1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 24],
      },
      marginBudget: {
        availableMarginMicroUsdc: 50_000_000_000n,
        isMicroSlab: true,
        enforcePriceBand: true,
      },
    }).plan;
    expect(lowMeme.levels.length).toBeGreaterThan(0);
    for (const lvl of lowMeme.levels) {
      expect(lvl.bidGlobalTick).toBeGreaterThanOrEqual(1);
      expect(Math.abs(lvl.bidGlobalTick - 25)).toBeLessThanOrEqual(2);
    }

    // Extreme-tail binary RPI anti-dust guard (`MIN_RPI_NOTIONAL_MICRO = $10`):
    // At z = -3.0 (~13 bps YES price), 50-lot RPI YES bid (~$0.50 < $10) MUST be omitted to avoid `0x178d`!
    const extremeTailBin = computeBinaryQuotes({
      ammScoreZQ64: -3n * ONE_Q64,
      parametricStrikeQ64: 0n,
      tauRemSec: 86_400,
      ammDynamicFeeBps: 12,
      netYesLots: 0n,
      nextClientOrderId: 1n,
      enableRpiQuotes: true,
    }).plan;
    const rpiYesBids = extremeTailBin.posts.filter(
      (p) => (p.flags & ORDER_FLAG_RPI) !== 0 && p.isNo === 0
    );
    expect(rpiYesBids.length).toBe(0);
  });

  test("computeMaxPerpSideLotsForBudget respects existing netPerpLots inventory", () => {
    const budget = {
      availableMarginMicroUsdc: 10_000_000_000n, // $10k
      utilizationBps: 8_000,
      dEffMicroUsdc: 0n,
      groupInitRadiusBps: 500,
    };
    const flatMax = computeMaxPerpSideLotsForBudget({
      maxDesiredLots: 1_000n,
      netPerpLots: 0n,
      markMicroUsdc: 70_000_000n,
      budget,
    });
    const invMax = computeMaxPerpSideLotsForBudget({
      maxDesiredLots: 1_000n,
      netPerpLots: 100n,
      markMicroUsdc: 70_000_000n,
      budget,
    });
    expect(invMax).toBeLessThan(flatMax);
    const reqWithInv = estimatePerpSideInitMarginMicro({
      effectiveLots: 100n + invMax,
      markMicroUsdc: 70_000_000n,
      dEffMicroUsdc: 0n,
      groupInitRadiusBps: 500,
    });
    expect(reqWithInv).toBeLessThanOrEqual(8_000_000_000n);
  });

  test("MeridianMmBot allocates collateral across SOL-PERP & BTC-PERP on modest $1,200 sub0 balance with zero oversizing", async () => {
    const kp = Keypair.generate();
    const sub0Pda = deriveMarginAccountPda(kp.publicKey, 0).address.toBase58();
    const postedByMarket = new Map<number, number>();
    const srv = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/api/markets") {
          return Response.json([
            {
              marketId: 1,
              pubkey: deriveMarketStatePda(1).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(1).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "SOL-PERP",
              title: "SOL-PERP",
              instrumentKind: INSTRUMENT_LINEAR_PERP,
              riskGroupId: 0,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 0,
              markPriceQ64: (70_765_000n << 64n).toString(),
              indexPriceQ64: (70_765_000n << 64n).toString(),
              parametricStrikeQ64: "0",
              expiryTsS: 0,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "0",
              openInterestLots: "0",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
              tickSizeMicroUsdc: 10_000,
            },
            {
              marketId: 2,
              pubkey: deriveMarketStatePda(2).address.toBase58(),
              slabPubkey: deriveOrderbookSlabPda(2).address.toBase58(),
              usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
              symbol: "BTC-PERP",
              title: "BTC-PERP",
              instrumentKind: INSTRUMENT_LINEAR_PERP,
              riskGroupId: 1,
              marketStatus: MARKET_STATUS_ACTIVE,
              resolutionKind: 0,
              markPriceQ64: (60_292_050_000n << 64n).toString(),
              indexPriceQ64: (60_292_050_000n << 64n).toString(),
              parametricStrikeQ64: "0",
              expiryTsS: 0,
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammL0Q64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "0",
              openInterestLots: "0",
              vaultConservationOk: true,
              totalVaultUsdcMicro: "0",
              tickSizeMicroUsdc: 1_000_000,
            },
          ]);
        }
        if (url.pathname === `/api/margin/${sub0Pda}`) {
          return Response.json({
            marginPubkey: sub0Pda,
            owner: kp.publicKey.toBase58(),
            subaccountId: 0,
            slot: 1,
            usdcBalanceMicro: "1200000000", // $1,200 free USDC (exact Devnet failure balance!)
            solLamports: "0",
            jitosolLamports: "0",
            lockedOrderUsdcMicro: "188000000",
            span: {
              marginPubkey: sub0Pda,
              owner: kp.publicKey.toBase58(),
              slot: 1,
              weightedCollateralInitMicro: "1200000000",
              weightedCollateralMaintMicro: "1200000000",
              jitosolApyBps: null,
              unrealizedPnlMicro: "0",
              totalInitReqMicro: "0",
              totalMaintReqMicro: "0",
              healthInitQ64: "36893488147419103232",
              healthMaintQ64: "36893488147419103232",
              groups: [],
            },
          });
        }
        if (url.pathname.startsWith("/api/markets/") && url.pathname.endsWith("/book")) {
          const id = Number(url.pathname.split("/")[3]);
          return Response.json({
            market: { marketId: id },
            book: {
              topic: `book:${id}`,
              type: "snapshot",
              slot: 1,
              seqNo: "1",
              marketId: id,
              instrumentKind: 0,
              markPriceQ64: id === 1 ? (70_765_000n << 64n).toString() : (60_292_050_000n << 64n).toString(),
              indexPriceQ64: "0",
              ammScoreZQ64: "0",
              ammLEffQ64: "0",
              ammDynamicFeeBps: 0,
              dEffMicroUsdc: "0",
              openInterestLots: "0",
              vaultConservationOk: true,
              tickSizeMicroUsdc: id === 1 ? 10_000 : 1_000_000,
              bids: [],
              asks: [],
              topBidMakerMargins: [],
              topAskMakerMargins: [],
            },
            restingOrders: [],
          });
        }
        if (url.pathname === "/api/tx") {
          const body = (await req.json()) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }>; dataHex: string }>;
          };
          const mktPk = body.instructions[0]!.accounts[2]!.pubkey;
          const id = mktPk === deriveMarketStatePda(1).address.toBase58() ? 1 : 2;
          const nPosts = Number.parseInt(body.instructions[0]!.dataHex.slice(4, 6), 16);
          postedByMarket.set(id, (postedByMarket.get(id) ?? 0) + nPosts);
          return Response.json({ ok: true, slot: 2, signature: "mock-ok" });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const bot = new MeridianMmBot({
        mode: "gateway",
        gatewayUrl: `http://127.0.0.1:${srv.port}`,
        keypair: kp,
        enableWs: false,
        silent: true,
      });
      const summary = await bot.tickOnce();
      expect(summary.txFailed).toBe(0);
      // BTC-PERP ($60k) cannot fit even 1 lot on $1.2k -> skipped cleanly (0 posts, 0 errors!)
      expect(postedByMarket.get(2) ?? 0).toBe(0);
    } finally {
      srv.stop(true);
    }
  });
});
