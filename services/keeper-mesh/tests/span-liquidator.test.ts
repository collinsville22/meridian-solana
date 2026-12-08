import { describe, expect, test } from "bun:test";
import {
  evaluateMarginAccountSpanHealth,
  solveGroupPartialLiquidationSliceBps,
  SpanLiquidator,
  type SpanGlobalConfigInput,
  type SpanMarginAccountInput,
} from "../src/liquidator/span-liquidator";

describe("Group-Proportional 9-Node {K-, K+} SPAN Partial Liquidator (0x20)", () => {
  const baseGlobal: SpanGlobalConfigInput = {
    groupSpotPriceMicro: [200_000_000n, 95_000_000_000n, 3_500_000_000n],
    groupMaintRadiusBps: [500, 400, 450],
    groupInitRadiusBps: [1_000, 800, 900],
    jitoRateBps: 11_850,
    solMaintWeightBps: 9_250,
    solInitWeightBps: 8_500,
    jitosolMaintWeightBps: 9_000,
    jitosolInitWeightBps: 8_000,
  };

  test("detects underwater account (<10000 bps) via MinHeap and plans proportional 0x20 close restoring >= 1.05", () => {
    const healthyAccount: SpanMarginAccountInput = {
      marginPubkey: "HealthyMargin111",
      ownerPubkey: "HealthyOwner111",
      usdcBalanceMicro: 5_000_000_000n, // $5,000 USDC
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 0,
          riskGroupId: 0,
          baseLots: 50n, // $10,000 notional -> $500 maint req
          quoteEntryMicroUsdc: -10_000_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };

    // Underwater account: $300 USDC + 100 SOL-PERP long entered at $206, current spot $200 (-$600 uPnL, $1000 maint req -> equity < req!).
    // Wait: let's match e2e_program_and_cu_suite: usdc=$1000, baseLots=100, entry=-$20600, spot=$200 -> equity = 1000 + (20000 - 20600) = $400, maintReq = 100 * 200 * 5% = $1000 => health = 4000 bps (< 10000 bps!).
    const underwaterAccount: SpanMarginAccountInput = {
      marginPubkey: "UnderwaterMargin222",
      ownerPubkey: "UnderwaterOwner222",
      usdcBalanceMicro: 1_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 0,
          riskGroupId: 0,
          baseLots: 100n,
          quoteEntryMicroUsdc: -20_600_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };

    const evalUnder = evaluateMarginAccountSpanHealth(
      baseGlobal,
      underwaterAccount,
      1_700_000_100n,
      true,
    );
    expect(evalUnder.healthMaintBps).toBe(4_000);
    expect(evalUnder.equityMicro).toBe(400_000_000n);
    expect(evalUnder.totalMaintReqMicro).toBe(1_000_000_000n);

    const liquidator = new SpanLiquidator();
    const plans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [healthyAccount, underwaterAccount],
      1_700_000_100n,
    );

    expect(plans.length).toBe(1);
    const plan = plans[0]!;
    expect(plan.liquidateeMarginPubkey).toBe("UnderwaterMargin222");
    expect(plan.targetGroup).toBe(0);
    expect(plan.healthBeforeBps).toBe(4_000);
    expect(plan.sliceBps).toBeGreaterThan(6_000);
    expect(plan.ixData.length).toBe(10);
    expect(plan.ixData[0]).toBe(0x20);
    expect(plan.ixData[1]).toBe(0);

    // Simulate post-liquidation state after closing `closeLots` and verify health >= 10_500 bps (1.05)
    const closeLots = ((100n * BigInt(plan.sliceBps) + 9_999n) / 10_000n);
    const closedQuote = (-20_600_000_000n * closeLots) / 100n;
    const realizedPnl = closeLots * 200_000_000n + closedQuote;
    const liqFee = (closeLots * 200_000_000n * 50n) / 10_000n;

    const postAccount: SpanMarginAccountInput = {
      ...underwaterAccount,
      usdcBalanceMicro: underwaterAccount.usdcBalanceMicro + realizedPnl - liqFee,
      perpPositions: [
        {
          ...underwaterAccount.perpPositions[0]!,
          baseLots: 100n - closeLots,
          quoteEntryMicroUsdc: -20_600_000_000n - closedQuote,
        },
      ],
    };
    const postEval = evaluateMarginAccountSpanHealth(
      baseGlobal,
      postAccount,
      1_700_000_100n,
      true,
    );
    expect(postEval.healthMaintBps).toBeGreaterThanOrEqual(10_500);
  });

  test("injects {K-, K+} pin-risk discontinuity cliff nodes when parametric binary strike falls in stress band and protects debt-free 1x holders ([P0-05])", () => {
    // 1. `[P0-05]`: Debt-free 1x holder ($450 USDC + 1,000 paid NO shares @ 5000 bps = $950 equity vs $500 cliff req) MUST NEVER be liquidated!
    const debtFree1xAccount: SpanMarginAccountInput = {
      marginPubkey: "DebtFree1xMargin",
      ownerPubkey: "DebtFree1xOwner",
      usdcBalanceMicro: 450_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [],
      outcomePositions: [
        {
          isActive: true,
          marketId: 2,
          riskGroupId: 0,
          yesLots: 0n,
          noLots: 1_000n,
          strikePriceMicroUsdc: 202_000_000n,
          cachedMarkProbBps: 5_000,
          cachedPhiZBps: 3_989,
          expiryTsS: 1_700_000_200n,
          comparisonOp: 0,
          isTranchedCollar: false,
          remainingTraderCollMicro: 0n,
        },
      ],
    };
    const ev1x = evaluateMarginAccountSpanHealth(baseGlobal, debtFree1xAccount, 1_700_000_100n, true);
    expect(ev1x.equityMicro).toBe(950_000_000n);
    expect(ev1x.totalMaintReqMicro).toBe(500_000_000n);
    expect(ev1x.healthMaintBps).toBe(19_000);
    const liqCheck1x = new SpanLiquidator().planUnderwaterLiquidations(
      baseGlobal,
      [debtFree1xAccount],
      1_700_000_100n,
    );
    expect(liqCheck1x.length).toBe(0);

    // 2. Cross-margined Perp + Binary portfolio near strike $202:
    // SOL spot = $200, stress radius = 500 bps ($190..$210), binary strike = $202 -> {201.999999, 202.000001} injected!
    // Short 10 SOL-PERP @ $200 + 1,000 NO binary @ 5000 bps with -$50 realized USDC deficit ($450 total equity < $532.51 cliff + perp + basis req)!
    const cliffAccount: SpanMarginAccountInput = {
      marginPubkey: "CliffMargin333",
      ownerPubkey: "CliffOwner333",
      usdcBalanceMicro: -50_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 1,
          riskGroupId: 0,
          baseLots: -10n,
          quoteEntryMicroUsdc: 2_000_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [
        {
          isActive: true,
          marketId: 2,
          riskGroupId: 0,
          yesLots: 0n,
          noLots: 1_000n, // netYesLots = -1000 -> loses $500 at K+ ($202.000001) + $100 perp loss at $210
          strikePriceMicroUsdc: 202_000_000n,
          cachedMarkProbBps: 5_000,
          cachedPhiZBps: 3_989,
          expiryTsS: 1_700_000_200n, // < 300s to expiry -> kappa_pin = 0
          comparisonOp: 0,
          isTranchedCollar: false,
          remainingTraderCollMicro: 0n,
        },
      ],
    };

    const ev = evaluateMarginAccountSpanHealth(baseGlobal, cliffAccount, 1_700_000_100n, true);
    // Worst loss at +5% ($210 > $202 strike): $500 binary cliff loss + $100 short perp loss + $12.50 basis floor = $612.50 > $450 equity!
    expect(ev.totalMaintReqMicro).toBe(612_500_000n);
    expect(ev.healthMaintBps).toBeLessThan(10_000);

    const slice = solveGroupPartialLiquidationSliceBps({
      equityMicro: ev.equityMicro,
      totalMaintReqMicro: ev.totalMaintReqMicro,
      targetGroupMaintMicro: ev.groupMaintReqsMicro[0],
      targetGroupNotionalMicro: 2_000_000_000n,
    });
    expect(slice).toBeGreaterThan(0);
    expect(slice).toBeLessThanOrEqual(10_000);

    // 3. `[P0-2]`: Out-of-band `$250` strike when SOL = `$200` (`5%` band `[$190, $210]`) grants `$0` excess margin!
    const outOfBandAccount: SpanMarginAccountInput = {
      marginPubkey: "OobMargin444",
      ownerPubkey: "OobOwner444",
      usdcBalanceMicro: 200_000_000n, // $200 cash
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 1,
          riskGroupId: 0,
          baseLots: 50n, // $10,000 perp -> $500 maint req
          quoteEntryMicroUsdc: -10_000_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [
        {
          isActive: true,
          marketId: 3,
          riskGroupId: 0,
          yesLots: 0n,
          noLots: 1_000n, // $500 paid NO mark on out-of-band $250 strike -> $500 corner loss ($0 free margin!)
          strikePriceMicroUsdc: 250_000_000n,
          cachedMarkProbBps: 5_000,
          cachedPhiZBps: 3_989,
          expiryTsS: 1_700_086_400n,
          comparisonOp: 0,
          isTranchedCollar: false,
          remainingTraderCollMicro: 0n,
        },
      ],
    };
    const evOob = evaluateMarginAccountSpanHealth(baseGlobal, outOfBandAccount, 1_700_000_100n, true);
    expect(evOob.equityMicro).toBe(700_000_000n);
    expect(evOob.totalMaintReqMicro).toBe(1_000_000_000n); // $500 perp + $500 out-of-band corner loss!
    expect(evOob.healthMaintBps).toBe(7_000);

    // 4. `[P0-2]` Multi-group starvation guard: when Group 0 holds pure 1x outcomes ($5,800 req)
    // and Group 1 holds an underwater BTC-PERP ($3,800 req), `SpanLiquidator` MUST target Group 1!
    const multiGroupAccount: SpanMarginAccountInput = {
      marginPubkey: "MultiGroupMargin555",
      ownerPubkey: "MultiGroupOwner555",
      usdcBalanceMicro: 1_500_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 2,
          riskGroupId: 1, // BTC-PERP in Group 1 ($95k * 4% = $3,800 maint req)
          baseLots: 1n,
          quoteEntryMicroUsdc: -95_000_000_000n,
          cachedMarkPriceMicroUsdc: 95_000_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [
        {
          isActive: true,
          marketId: 3,
          riskGroupId: 0, // Pure 1x outcome in Group 0 ($5,800 corner req > $3,800!)
          yesLots: 0n,
          noLots: 10_000n,
          strikePriceMicroUsdc: 250_000_000n,
          cachedMarkProbBps: 4_200,
          cachedPhiZBps: 3_900,
          expiryTsS: 1_700_086_400n,
          comparisonOp: 0,
          isTranchedCollar: true,
          remainingTraderCollMicro: 5_800_000_000n,
          collarFloorBps: 0,
        },
      ],
    };
    const multiPlans = new SpanLiquidator().planUnderwaterLiquidations(
      baseGlobal,
      [multiGroupAccount],
      1_700_000_100n,
    );
    expect(multiPlans.length).toBe(1);
    expect(multiPlans[0]!.targetGroup).toBe(1);
    expect(multiPlans[0]!.targetMarketId).toBe(2);
  });

  test("Gate 2.6 regressions: [P0-5] collar senior upside cap, [P1-3] collar stop-liquidation, and [P1-5] healthy negative-USDC 0bps deficit conversion", () => {
    const liquidator = new SpanLiquidator();

    // 1. `[P0-5]` + `[P1-3]`: Collar senior upside cap in SPAN & Collar Stop-Liquidation when `markProbBps <= driftedLiqBps`
    const collarStopAcct: SpanMarginAccountInput = {
      marginPubkey: "CollarStop666",
      ownerPubkey: "CollarStopOwner666",
      usdcBalanceMicro: 50_000_000_000n, // $50,000 USDC (overall SPAN health >> 1.0x!)
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [],
      outcomePositions: [
        {
          isActive: true,
          marketId: 3,
          riskGroupId: 0,
          yesLots: 100n,
          noLots: 0n,
          strikePriceMicroUsdc: 200_000_000n,
          cachedMarkProbBps: 4_100, // <= floor 4050 + buffer 100 = 4150 -> stop-liq eligible!
          cachedPhiZBps: 3_900,
          expiryTsS: 1_700_086_400n,
          comparisonOp: 0,
          isTranchedCollar: true,
          collarFloorBps: 4_050,
          collarLiqBufferBps: 100,
          remainingTraderCollMicro: 500_000n,
        },
      ],
    };
    const collarPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [collarStopAcct],
      1_700_000_100n,
    );
    expect(collarPlans.length).toBe(1);
    expect(collarPlans[0]!.targetMarketId).toBe(3);
    expect(collarPlans[0]!.action).toBe("collar-stop");
    expect(collarPlans[0]!.ixData[0]).toBe(0x24); // Dedicated 0x24 LiquidateCollarStop
    expect(collarPlans[0]!.ixData.length).toBe(11);

    // 2. `[P1-5]` & Kill-Shot #2: Healthy 100% JitoSOL / SOL Negative-USDC account (`usdcBalanceMicro < 0` with `health >= 1.0x`)
    // triggers `0 bps`-penalty Spot Collateral Deficit Conversion!
    const negUsdcSolAcct: SpanMarginAccountInput = {
      marginPubkey: "NegUsdcSol777",
      ownerPubkey: "NegUsdcSolOwner777",
      usdcBalanceMicro: -500_000_000n, // -$500 realized Perp/funding or 100% JitoSOL Binary deficit
      solLamports: 20_000_000_000n, // 20 SOL ($4,000 spot -> $3,700 maint collateral >> $500 deficit!)
      jitosolLamports: 0n,
      perpPositions: [],
      outcomePositions: [],
    };
    const evNeg = evaluateMarginAccountSpanHealth(baseGlobal, negUsdcSolAcct, 1_700_000_100n, true);
    expect(evNeg.healthMaintBps).toBeGreaterThan(10_000);

    const deficitPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [negUsdcSolAcct],
      1_700_000_100n,
      new Map([[0, 1]]),
      new Map([[1, 200_000_000n]]),
    );
    expect(deficitPlans.length).toBe(1);
    expect(deficitPlans[0]!.action).toBe("deficit-sweep");
    expect(deficitPlans[0]!.liquidateeMarginPubkey).toBe("NegUsdcSol777");
    expect(deficitPlans[0]!.targetMarketId).toBe(1);

    // 3. Kill-Shot #2: Endogenous pm-AMM implied vol dynamically scales Perp SPAN maint requirement upward!
    const perpTestAcct: SpanMarginAccountInput = {
      marginPubkey: "VolTest888",
      ownerPubkey: "VolOwner888",
      usdcBalanceMicro: 1_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 1,
          riskGroupId: 0,
          baseLots: 50n,
          quoteEntryMicroUsdc: -10_000_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const evBaseVol = evaluateMarginAccountSpanHealth(baseGlobal, perpTestAcct, 1_700_000_100n, true);
    const evHighVol = evaluateMarginAccountSpanHealth(
      { ...baseGlobal, groupImpliedVolBps: [25_000, 0, 0] }, // 250% implied vol from pm-AMM
      perpTestAcct,
      1_700_000_100n,
      true,
    );
    expect(evHighVol.totalMaintReqMicro).toBeGreaterThan(evBaseVol.totalMaintReqMicro);
  });

  test("[G3.5-P2-2] SpanLiquidator pre-filters healthy resting JitoSOL bids, expired collars, and unconfirmed 300s VWAP", async () => {
    const {
      INSTRUMENT_BINARY_OUTCOME,
      MARKET_STATUS_ACTIVE,
    } = await import("@meridian/sdk/codecs");
    const { ONE_Q64 } = await import("@meridian/sdk/q64");
    const liquidator = new SpanLiquidator();
    const nowTsS = 1_700_000_100n;

    // 1. Healthy 100% JitoSOL account with resting Binary bid (`usdc = -150M, locked = +150M -> realizedCash = 0`)
    //    MUST NOT emit `deficit-sweep` or `span-partial`!
    const restingJitoBidAcct: SpanMarginAccountInput = {
      marginPubkey: "HealthyJitoBid901",
      ownerPubkey: "HealthyJitoBidOwner901",
      usdcBalanceMicro: -150_000_000n,
      lockedOrderUsdcMicro: 150_000_000n,
      solLamports: 0n,
      jitosolLamports: 5_000_000_000n, // 5 JitoSOL ($1,180)
      perpPositions: [],
      outcomePositions: [],
    };
    const restPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [restingJitoBidAcct],
      nowTsS,
      new Map([[0, 1]]),
    );
    expect(restPlans.length).toBe(0);

    // Helper minimal Binary MarketStateAccount for Collar stop-liquidation pre-filter checks
    const makeBinMkt = (opts: {
      markProbBps: number;
      expiryTsS: bigint;
      vwapPrice300sBps: number;
    }) =>
      ({
        marketId: 3,
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        marketStatus: MARKET_STATUS_ACTIVE,
        markPriceQ64: (BigInt(opts.markProbBps) * ONE_Q64) / 10_000n,
        expiryTsS: opts.expiryTsS,
        vwapPrice300sBps: opts.vwapPrice300sBps,
        cumTailFundingQ64: 0n,
        isContingentPerp: false,
      }) as unknown as import("@meridian/sdk/codecs").MarketStateAccount;

    const collarAcct: SpanMarginAccountInput = {
      marginPubkey: "CollarPreFilter902",
      ownerPubkey: "CollarPreFilterOwner902",
      usdcBalanceMicro: 50_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [],
      outcomePositions: [
        {
          isActive: true,
          marketId: 3,
          riskGroupId: 0,
          yesLots: 100n,
          noLots: 0n,
          strikePriceMicroUsdc: 200_000_000n,
          cachedMarkProbBps: 4_100,
          cachedPhiZBps: 3_900,
          expiryTsS: nowTsS + 3_600n,
          comparisonOp: 0,
          isTranchedCollar: true,
          collarFloorBps: 4_050,
          collarLiqBufferBps: 100, // driftedLiqBps = 4_150
          trancheTailDebtMicro: 40_500_000n,
          lastCumTailFundingQ64: 0n,
          remainingTraderCollMicro: 500_000n,
        },
      ],
    };

    // 2. Expired Collar (`nowTsS >= expiryTsS`) MUST NOT emit `collar-stop` (0x24)!
    const expiredMkt = makeBinMkt({
      markProbBps: 4_100,
      expiryTsS: nowTsS - 10n,
      vwapPrice300sBps: 4_100,
    });
    const expiredPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [collarAcct],
      nowTsS,
      new Map([[0, 1]]),
      undefined,
      new Map([[3, expiredMkt]]),
    );
    expect(expiredPlans.length).toBe(0);

    // 3. Unconfirmed 300s VWAP (`vwapPrice300sBps = 4_500 > driftedLiqBps = 4_150`) MUST NOT emit `collar-stop`!
    const unconfirmedVwapMkt = makeBinMkt({
      markProbBps: 4_100,
      expiryTsS: nowTsS + 3_600n,
      vwapPrice300sBps: 4_500,
    });
    const unconfirmedPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [collarAcct],
      nowTsS,
      new Map([[0, 1]]),
      undefined,
      new Map([[3, unconfirmedVwapMkt]]),
    );
    expect(unconfirmedPlans.length).toBe(0);

    // 4. Confirmed 300s VWAP (`vwapPrice300sBps = 4_120 <= 4_150`) & pre-expiry DOES emit `collar-stop`!
    const confirmedVwapMkt = makeBinMkt({
      markProbBps: 4_100,
      expiryTsS: nowTsS + 3_600n,
      vwapPrice300sBps: 4_120,
    });
    const confirmedPlans = liquidator.planUnderwaterLiquidations(
      baseGlobal,
      [collarAcct],
      nowTsS,
      new Map([[0, 1]]),
      undefined,
      new Map([[3, confirmedVwapMkt]]),
    );
    expect(confirmedPlans.length).toBe(1);
    expect(confirmedPlans[0]!.action).toBe("collar-stop");
  });

  test("[G3.6-P2-3] KeeperMeshService Loop D3 triggers 0x44 SettleContingentPerp for closed pre-resolution Contingent Perp slots", async () => {
    const { PublicKey } = await import("@solana/web3.js");
    const {
      INSTRUMENT_BINARY_OUTCOME,
      INSTRUMENT_LINEAR_PERP,
      MARKET_STATUS_ACTIVE,
      MARKET_STATUS_RESOLVED,
    } = await import("@meridian/sdk/codecs");
    const { ONE_Q64 } = await import("@meridian/sdk/q64");
    const { KeeperMeshService, loadKeeperConfigFromEnv } = await import("../src/index");

    const settledCalls: Array<{
      contingentMarketId: number;
      eventMarketId: number;
      targetPerpMarketId: number;
      traderMarginPubkey: string;
    }> = [];

    const eventMktState = {
      marketId: 4,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 0,
      marketStatus: MARKET_STATUS_RESOLVED,
      resolutionKind: 2,
      pythLazerFeedId: 0,
      expiryTsS: 1_700_086_400n,
      lastLazerTsUs: 1_700_000_100_000_000n,
      markPriceQ64: ONE_Q64,
      indexPriceQ64: ONE_Q64,
      parametricStrikeQ64: 0n,
      comparisonOp: 0,
      dcrState: 3,
      fastTrackUnlockTsS: 0n,
      resolvedOutcomeBps: 10_000,
      isContingentPerp: false,
      contingentEventMarketId: 0,
      contingentTriggerOutcome: 0,
      contingentTargetPerpMarketId: 0,
    };
    const contingentMktState = {
      marketId: 8,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      marketStatus: MARKET_STATUS_ACTIVE,
      resolutionKind: 0,
      pythLazerFeedId: 6,
      expiryTsS: 0n,
      lastLazerTsUs: 1_700_000_100_000_000n,
      markPriceQ64: 200_000_000n << 64n,
      indexPriceQ64: 200_000_000n << 64n,
      parametricStrikeQ64: 0n,
      comparisonOp: 0,
      dcrState: 0,
      fastTrackUnlockTsS: 0n,
      resolvedOutcomeBps: 0,
      isContingentPerp: true,
      contingentEventMarketId: 4,
      contingentTriggerOutcome: 1,
      contingentTargetPerpMarketId: 1,
    };

    const closedEscrowMargin = {
      marginPubkey: "ClosedEscrowTrader111",
      data: {
        owner: "OwnerClosed111",
        usdcBalanceMicro: 1_000_000_000n,
        lockedOrderUsdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        accountFlags: 1,
        perpPositions: [
          {
            slotIdx: 0,
            marketId: 8,
            riskGroupId: 0,
            isActive: true,
            isContingentSlot: true,
            baseLots: 0n, // Closed pre-resolution!
            quoteEntryMicroUsdc: 0n,
            realizedPnlMicro: -25_000_000n, // Non-zero escrowed PnL -> MUST trigger 0x44!
            cachedMarkPriceQ64: 200_000_000n << 64n,
            lastCumFundingQ64: 0n,
            entryMarkQ64: 0n,
            lockedBidLots: 0n,
            lockedAskLots: 0n,
            oiMultInitBps: 10_000,
            oiMultMaintBps: 10_000,
          },
        ],
        outcomePositions: [],
      },
    };
    const restingOrderOnlyMargin = {
      marginPubkey: "RestingOrderTrader333",
      data: {
        owner: "OwnerResting333",
        usdcBalanceMicro: 1_000_000_000n,
        lockedOrderUsdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        accountFlags: 1,
        perpPositions: [
          {
            slotIdx: 0,
            marketId: 8,
            riskGroupId: 0,
            isActive: true,
            isContingentSlot: true,
            baseLots: 0n,
            quoteEntryMicroUsdc: 0n,
            realizedPnlMicro: 0n,
            cachedMarkPriceQ64: 200_000_000n << 64n,
            lastCumFundingQ64: 0n,
            entryMarkQ64: 0n,
            lockedBidLots: 5n, // Resting order on resolved contingent slab -> MUST trigger 0x44!
            lockedAskLots: 0n,
            oiMultInitBps: 10_000,
            oiMultMaintBps: 10_000,
          },
        ],
        outcomePositions: [],
      },
    };
    const emptyFlatMargin = {
      marginPubkey: "EmptyFlatTrader222",
      data: {
        owner: "OwnerFlat222",
        usdcBalanceMicro: 1_000_000_000n,
        lockedOrderUsdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        accountFlags: 1,
        perpPositions: [
          {
            slotIdx: 0,
            marketId: 8,
            riskGroupId: 0,
            isActive: true,
            isContingentSlot: true,
            baseLots: 0n,
            quoteEntryMicroUsdc: 0n,
            realizedPnlMicro: 0n, // Zero PnL & zero baseLots -> MUST NOT trigger 0x44!
            cachedMarkPriceQ64: 200_000_000n << 64n,
            lastCumFundingQ64: 0n,
            entryMarkQ64: 0n,
            lockedBidLots: 0n,
            lockedAskLots: 0n,
            oiMultInitBps: 10_000,
            oiMultMaintBps: 10_000,
          },
        ],
        outcomePositions: [],
      },
    };

    const marketBundles = [
      { dto: { marketId: 4 }, state: eventMktState, pubkey: PublicKey.default },
      { dto: { marketId: 8 }, state: contingentMktState, pubkey: PublicKey.default },
    ];

    const mockTransport = {
      bootstrap: async () => {},
      getBootstrappedLazerKeypair: () => null,
      getBootstrappedTeeEnclaves: () => null,
      fetchMarketsWithRawState: async () => marketBundles,
      fetchGlobalConfig: async () => ({
        groupSpotPriceQ64: [200_000_000n << 64n, 95_000_000_000n << 64n, 3_200_000_000n << 64n],
        groupMaintRadiusBps: [500, 400, 450],
        groupInitRadiusBps: [1000, 800, 900],
        jitosolExchangeRateQ64: ONE_Q64,
        solMaintWeightBps: 9250,
        solInitWeightBps: 8500,
        jitosolMaintWeightBps: 9000,
        jitosolInitWeightBps: 8000,
        groupImpliedVolBps: [0, 0, 0],
        lastOracleSyncTsS: 1_700_000_100n,
      }),
      discoverMakersAcrossMarkets: async () => {},
      submitLazerSync: async () => ({ ok: true, slot: 41 }),
      fetchTrackedMarginAccounts: async () => [closedEscrowMargin, restingOrderOnlyMargin, emptyFlatMargin],
      submitContingentPerpSettle: async (params: {
        contingentMarketId: number;
        eventMarketId: number;
        targetPerpMarketId: number;
        traderMarginPubkey: string;
      }) => {
        settledCalls.push(params);
        return { ok: true, slot: 42 };
      },
    } as unknown as import("../src/transport/gateway").KeeperGatewayTransport;

    const cfg = {
      ...loadKeeperConfigFromEnv({}),
      oracleMode: "gbm" as const,
      enableAutoLiquidation: false,
      enableAutoParametricSettle: false,
      enableAutoDcrRelay: false,
    };
    const svc = new KeeperMeshService(cfg, mockTransport);
    const report = await svc.tickOnce({ forceOracle: false, nowMs: Date.now() });
    expect(report.errors).toEqual([]);
    expect(settledCalls.length).toBe(2);
    expect(settledCalls[0]).toEqual({
      contingentMarketId: 8,
      eventMarketId: 4,
      targetPerpMarketId: 1,
      traderMarginPubkey: "ClosedEscrowTrader111",
    });
    expect(settledCalls[1]).toEqual({
      contingentMarketId: 8,
      eventMarketId: 4,
      targetPerpMarketId: 1,
      traderMarginPubkey: "RestingOrderTrader333",
    });
  });

  test("[G3.8d-P2-1] PROB_WEIGHTED anomaly cooldown IM & 0x20 groupNotionalMicro slice sizing use live resolvePerpMarkMicro", async () => {
    const {
      EQ_OP_PROB_WEIGHTED,
      INSTRUMENT_BINARY_OUTCOME,
      INSTRUMENT_LINEAR_PERP,
      MARKET_STATUS_ACTIVE,
      ONE_Q64,
    } = await import("@meridian/sdk");

    const nowTsS = 1_700_000_000n;
    const evMkt = {
      marketId: 80,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      marketStatus: MARKET_STATUS_ACTIVE,
      markPriceQ64: (ONE_Q64 * 8_000n) / 10_000n, // 80%
      indexPriceQ64: 0n,
      expiryTsS: nowTsS + 86_400n,
      resolvedOutcomeBps: 0,
      cumFundingLongQ64: 0n,
      cumFundingShortQ64: 0n,
      cumTailFundingQ64: 0n,
      impliedVolBps: 0,
      tickSizeMicroUsdc: 10_000,
      isContingentPerp: false,
      contingentEventMarketId: 0,
      contingentTriggerOutcome: 0,
      isEquationMarket: false,
      isProbWeightedEquation: false,
      eqOp: 0,
      eqLinkedEventMktId: 0,
      eqScaleExp: 0,
      lastLazerTsUs: nowTsS * 1_000_000n,
      anomalyCooldownRemS: 0,
      dEffMicroUsdc: 50_000_000_000n,
      parametricStrikeQ64: 0n,
      ammLEffQ64: 0n,
      expiryPrintFrozen: false,
    } as unknown as import("@meridian/sdk").MarketStateAccount;

    // PROB_WEIGHTED Perp: index=$200, stale mark=$100, linked P(Event #80)=80% -> live mark=$160!
    // Anomaly cooldown = 300s (half of 600s) active right now!
    const pwMkt = {
      ...evMkt,
      marketId: 85,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      markPriceQ64: 100_000_000n << 64n, // stale $100
      indexPriceQ64: 200_000_000n << 64n, // $200 SOL
      expiryTsS: 0n,
      isEquationMarket: true,
      isProbWeightedEquation: true,
      eqOp: EQ_OP_PROB_WEIGHTED,
      eqLinkedEventMktId: 80,
      anomalyCooldownRemS: 300,
    } as unknown as import("@meridian/sdk").MarketStateAccount;

    const marketsById = new Map([
      [80, evMkt],
      [85, pwMkt],
    ]);

    // 1. IM anomaly cooldown deduction: +100 lots entered @ $120 -> live uPnL at $160 is +$4,000,
    //    so 300/600s unwarmed anomaly deduction MUST be exact $2,000 (NOT $0 from stale $100 mark!).
    const profAcct: SpanMarginAccountInput = {
      marginPubkey: "ProfMarginPW1",
      ownerPubkey: "ProfOwnerPW1",
      usdcBalanceMicro: 20_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 85,
          riskGroupId: 0,
          baseLots: 100n,
          quoteEntryMicroUsdc: -12_000_000_000n, // $120/lot
          cachedMarkPriceMicroUsdc: 100_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const imEval = evaluateMarginAccountSpanHealth(
      baseGlobal,
      profAcct,
      nowTsS,
      false,
      undefined,
      marketsById,
    );
    expect(imEval.unwarmedAnomalyProfitMicro).toBe(2_000_000_000n);
    expect(imEval.unrealizedPnlMicro).toBe(2_000_000_000n); // $4,000 live uPnL - $2,000 unwarmed!

    // 2. Liquidation slice sizing: Victim +100 LONG @ $170 with $2,000 margin -> live equity=$1,000,
    //    maint req=$16,000, live groupNotionalMicro=$16,000 (NOT stale $10,000!).
    const victimAcct: SpanMarginAccountInput = {
      marginPubkey: "VictimMarginPW1",
      ownerPubkey: "VictimOwnerPW1",
      usdcBalanceMicro: 2_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 85,
          riskGroupId: 0,
          baseLots: 100n,
          quoteEntryMicroUsdc: -17_000_000_000n, // $170/lot
          cachedMarkPriceMicroUsdc: 100_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const liq = new SpanLiquidator();
    const plans = liq.planUnderwaterLiquidations(
      baseGlobal,
      [victimAcct],
      nowTsS,
      new Map([[0, 85]]),
      new Map([[85, 100_000_000n]]), // stale cached mark map should NOT override live PROB_WEIGHTED mark!
      marketsById,
    );
    expect(plans.length).toBe(1);
    const expectedSliceBps = solveGroupPartialLiquidationSliceBps({
      equityMicro: 1_000_000_000n,
      totalMaintReqMicro: 16_000_000_000n,
      targetGroupMaintMicro: 16_000_000_000n,
      targetGroupNotionalMicro: 16_000_000_000n, // exact live $160 * 100 lots!
      liqFeeBps: 50,
    });
    expect(plans[0]!.sliceBps).toBe(expectedSliceBps);
    expect(plans[0]!.extraMarketIds).toContain(80);
  });
});
