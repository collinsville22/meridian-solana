import { describe, expect, test } from "bun:test";
import { PublicKey } from "@solana/web3.js";
import {
  EQ_OP_NONE,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_RESOLVED,
  ORDER_FLAG_POST_ONLY,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  RESOLUTION_PERPETUAL,
  SIMPLEX_FLAG_ACTIVE,
  SIMPLEX_FLAG_WINNER_LOCKED,
  TIF_IMMEDIATE_OR_CANCEL,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import { normalPpfQ64, optimalReservesQ64 } from "@meridian/sdk/math";
import { deriveMarginAccountPda } from "@meridian/sdk/pda";
import { bpsToQ64, ONE_Q64 } from "@meridian/sdk/q64";
import { startIndexerServer } from "../../indexer-api/src/server";
import { DEFAULT_FEED_SPECS, PYTH_LAZER_FEED_IDS } from "../src/config";
import { deriveArenaGenesisSolanaKeypair, startKeeperMesh } from "../src/index";
import {
  evaluateMarginAccountSpanHealth,
  type SpanGlobalConfigInput,
  type SpanMarginAccountInput,
} from "../src/liquidator/span-liquidator";
import { SimplexArbRebalancer } from "../src/simplex/simplex-arb";

function makeSimplexMarket(opts: {
  marketId: number;
  groupId: number;
  nOutcomes: number;
  outcomeIdx: number;
  anchorMktId: number;
  probBps: number;
  lLots?: bigint;
  flags?: number;
}): MarketStateAccount {
  const pQ64 = bpsToQ64(opts.probBps);
  const zQ64 = normalPpfQ64(pQ64);
  const lQ64 = (opts.lLots ?? 10_000n) << 64n;
  const { xQ64, yQ64 } = optimalReservesQ64(zQ64, lQ64);
  return {
    marketId: opts.marketId,
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    riskGroupId: 255,
    marketStatus: MARKET_STATUS_ACTIVE,
    resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
    dcrState: 0,
    orEnabled: false,
    orZOffsetQ64: 0n,
    expiryTsS: 0n,
    markPriceQ64: pQ64,
    indexPriceQ64: pQ64,
    ammYesReserveQ64: xQ64,
    ammNoReserveQ64: yQ64,
    ammL0Q64: lQ64,
    ammLEffQ64: lQ64,
    ammScoreZQ64: zQ64,
    vaultMintedPairsLots: 20_000n,
    isSimplexMarket: true,
    simplexGroupId: opts.groupId,
    simplexNOutcomes: opts.nOutcomes,
    simplexOutcomeIdx: opts.outcomeIdx,
    simplexAnchorMktId: opts.anchorMktId,
    simplexFlags: opts.flags ?? SIMPLEX_FLAG_ACTIVE,
    simplexResolvedNoMask: 0,
    simplexWinnerIdx: 0xff,
    simplexNetCompleteSetsLots: 0n,
  } as unknown as MarketStateAccount;
}

describe("Gate 3.8 Keeper Mesh: Simplex Arb 0x45, Jump-CVaR & IM-only Anomaly Cooldown", () => {
  test("DEFAULT_FEED_SPECS includes SOL, BTC, and ETH feeds for Rational Market Equations", () => {
    const ids = DEFAULT_FEED_SPECS.map((s) => s.lazerFeedId);
    expect(ids).toContain(PYTH_LAZER_FEED_IDS.SOL_USD);
    expect(ids).toContain(PYTH_LAZER_FEED_IDS.BTC_USD);
    expect(ids).toContain(PYTH_LAZER_FEED_IDS.ETH_USD);
  });

  test("SimplexArbRebalancer plans 0x45 MINT_SELL (>100%), BUY_MERGE (<100%), and skips equilibrium/locked", () => {
    const arb = new SimplexArbRebalancer({ minSurplusMicroUsdc: 10n });

    // 1. Overpriced cluster: 3 x 40% = 120% -> MINT_SELL
    const overPriced = [0, 1, 2].map((idx) =>
      makeSimplexMarket({
        marketId: 20 + idx,
        groupId: 1,
        nOutcomes: 3,
        outcomeIdx: idx,
        anchorMktId: 20,
        probBps: 4_000,
      }),
    );
    const overPlans = arb.plan(overPriced);
    expect(overPlans.length).toBe(1);
    expect(overPlans[0]!.direction).toBe("MINT_SELL");
    expect(overPlans[0]!.sumProbBps).toBeGreaterThanOrEqual(11_995);
    expect(overPlans[0]!.sumProbBps).toBeLessThanOrEqual(12_000);
    expect(overPlans[0]!.qLots).toBeGreaterThan(0n);
    expect(overPlans[0]!.expectedSurplusMicroUsdc).toBeGreaterThan(0n);
    expect(overPlans[0]!.ixData.length).toBe(20);
    expect(overPlans[0]!.ixData[0]).toBe(0x45);

    // 2. Underpriced cluster: 3 x 25% = 75% -> BUY_MERGE
    const underPriced = [0, 1, 2].map((idx) =>
      makeSimplexMarket({
        marketId: 30 + idx,
        groupId: 2,
        nOutcomes: 3,
        outcomeIdx: idx,
        anchorMktId: 30,
        probBps: 2_500,
      }),
    );
    const underPlans = arb.plan(underPriced);
    expect(underPlans.length).toBe(1);
    expect(underPlans[0]!.direction).toBe("BUY_MERGE");
    expect(underPlans[0]!.sumProbBps).toBeGreaterThanOrEqual(7_495);
    expect(underPlans[0]!.sumProbBps).toBeLessThanOrEqual(7_500);
    expect(underPlans[0]!.qLots).toBeGreaterThan(0n);
    expect(underPlans[0]!.expectedSurplusMicroUsdc).toBeGreaterThan(0n);

    // 3. Equilibrium (3333 + 3333 + 3334 = 10000) & Winner-locked skipped
    const eqCluster = [3_333, 3_333, 3_334].map((p, idx) =>
      makeSimplexMarket({
        marketId: 40 + idx,
        groupId: 3,
        nOutcomes: 3,
        outcomeIdx: idx,
        anchorMktId: 40,
        probBps: p,
      }),
    );
    expect(arb.plan(eqCluster).length).toBe(0);

    const lockedCluster = [0, 1].map((idx) =>
      makeSimplexMarket({
        marketId: 50 + idx,
        groupId: 4,
        nOutcomes: 2,
        outcomeIdx: idx,
        anchorMktId: 50,
        probBps: 7_000,
        flags: SIMPLEX_FLAG_ACTIVE | SIMPLEX_FLAG_WINNER_LOCKED,
      }),
    );
    expect(arb.plan(lockedCluster).length).toBe(0);
  });

  test("SpanLiquidator enforces Jump-CVaR stress radius and IM-only Anomaly Cooldown deduction", () => {
    const nowTsS = 1_700_010_000n;
    const global: SpanGlobalConfigInput = {
      groupSpotPriceMicro: [200_000_000n, 95_000_000_000n, 3_200_000_000n],
      groupMaintRadiusBps: [250, 250, 250],
      groupInitRadiusBps: [500, 500, 500],
      jitoRateBps: 11_850,
      solMaintWeightBps: 9_250,
      solInitWeightBps: 8_500,
      jitosolMaintWeightBps: 9_000,
      jitosolInitWeightBps: 8_000,
      groupImpliedVolBps: [0, 0, 0],
      solLazerFeedId: 6,
    };

    const perpMkt = {
      marketId: 1,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      marketStatus: MARKET_STATUS_ACTIVE,
      resolutionKind: RESOLUTION_PERPETUAL,
      pythLazerFeedId: 6,
      markPriceQ64: 200_000_000n << 64n,
      indexPriceQ64: 200_000_000n << 64n,
      cumFundingLongQ64: 0n,
      cumFundingShortQ64: 0n,
      lastLazerTsUs: nowTsS * 1_000_000n,
      anomalyCooldownRemS: 300, // 50% of 600s cooldown remaining
      isContingentPerp: false,
      isEquationMarket: false,
      eqOp: EQ_OP_NONE,
    } as unknown as MarketStateAccount;

    // Deep parametric OTM binary market pricing jump tail (SOL <= $160 at 12% prob -> 20% downside jump!)
    const jumpTailBinary = {
      marketId: 3,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 0,
      marketStatus: MARKET_STATUS_ACTIVE,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      pythLazerFeedId: 6,
      comparisonOp: 1, // LTE ($160)
      markPriceQ64: bpsToQ64(1_200),
      indexPriceQ64: 200_000_000n << 64n,
      parametricStrikeQ64: 160_000_000n << 64n,
      ammLEffQ64: 25_000n * ONE_Q64,
      dEffMicroUsdc: 100_000_000_000n, // >= $50k full Jump-CVaR weight
      expiryTsS: nowTsS + 86_400n,
      impliedVolBps: 8_000,
      isContingentPerp: false,
      isEquationMarket: false,
      eqOp: EQ_OP_NONE,
    } as unknown as MarketStateAccount;

    const margin: SpanMarginAccountInput = {
      marginPubkey: "MarginAnomalyTest1111111111111111111111111",
      ownerPubkey: "OwnerAnomalyTest11111111111111111111111111",
      usdcBalanceMicro: 5_000_000_000n, // $5,000
      solLamports: 0n,
      jitosolLamports: 0n,
      anomalyProfitMask: 1 << 0,
      perpPositions: [
        {
          isActive: true,
          marketId: 1,
          riskGroupId: 0,
          baseLots: 100n, // Long 100 SOL @ $180 entry -> +$2,000 unrealized profit at $200 mark
          quoteEntryMicroUsdc: -18_000_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
          lastCumFundingQ64: 0n,
          realizedPnlMicro: 0n,
          isAnomalyProfitSlot: true,
        },
      ],
      outcomePositions: [],
    };

    const marketsWithoutJump = new Map<number, MarketStateAccount>([[1, perpMkt]]);
    const marketsWithJump = new Map<number, MarketStateAccount>([
      [1, perpMkt],
      [3, jumpTailBinary],
    ]);

    // 1. `[G3.8c-P0-3]`: Jump-CVaR strictly elevates Initial Margin (`!isMaintenance`),
    //    and NEVER spikes Maintenance Margin (`isMaintenance === true`, prevents flash-swap grief-liquidation)!
    const imNoJump = evaluateMarginAccountSpanHealth(global, margin, nowTsS, false, undefined, marketsWithoutJump);
    const imWithJump = evaluateMarginAccountSpanHealth(global, margin, nowTsS, false, undefined, marketsWithJump);
    expect(imWithJump.totalMaintReqMicro).toBeGreaterThan(imNoJump.totalMaintReqMicro);

    const mmNoJump = evaluateMarginAccountSpanHealth(global, margin, nowTsS, true, undefined, marketsWithoutJump);
    const mmWithJump = evaluateMarginAccountSpanHealth(global, margin, nowTsS, true, undefined, marketsWithJump);
    expect(mmWithJump.totalMaintReqMicro).toBe(mmNoJump.totalMaintReqMicro);

    // 2. Anomaly Cooldown deducts 50% of +$2,000 = $1,000 on IM (`!isMaintenance`), and ZERO on MM (`isMaintenance`)!
    expect(imWithJump.unwarmedAnomalyProfitMicro).toBe(1_000_000_000n);
    expect(mmWithJump.unwarmedAnomalyProfitMicro).toBe(0n);
    expect(mmWithJump.equityMicro - imWithJump.equityMicro).toBe(1_000_000_000n);

    // 3. `[G3.8c-P1-3c]`: PROB_WEIGHTED live mark + isEquationMarket checked BEFORE contingentUnresolved!
    const contEqMkt: MarketStateAccount = {
      ...perpMkt,
      marketId: 4,
      tickSizeMicroUsdc: 1_000_000,
      indexPriceQ64: 200_000_000n << 64n,
      markPriceQ64: 100_000_000n << 64n, // stale pre-0x02 mark
      isContingentPerp: true,
      contingentEventMarketId: 3,
      contingentTriggerOutcome: 1,
      isEquationMarket: true,
      eqOp: EQ_OP_PROB_WEIGHTED,
      eqLinkedEventMktId: 3,
      eqScaleExp: 2, // already baked into indexPriceQ64!
    };
    const evForEq: MarketStateAccount = {
      ...jumpTailBinary,
      marketId: 3,
      markPriceQ64: bpsToQ64(8_000), // live 80% -> $200 * 0.80 = $160
    };
    const marginEq: SpanMarginAccountInput = {
      ...margin,
      usdcBalanceMicro: 5_000_000_000n,
      perpPositions: [
        {
          isActive: true,
          marketId: 4,
          riskGroupId: 0,
          baseLots: 10n,
          quoteEntryMicroUsdc: -1_000_000_000n,
          cachedMarkPriceMicroUsdc: 100_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
          isContingentSlot: true,
        },
      ],
    };
    const eqRes = evaluateMarginAccountSpanHealth(
      global,
      marginEq,
      nowTsS,
      true,
      new Map([[4, 100_000_000n]]),
      new Map<number, MarketStateAccount>([
        [3, evForEq],
        [4, contEqMkt],
      ]),
    );
    // Long PROB_WEIGHTED standalone binary-corner req = 10 * $160 = $1,600 (NOT contingent 2.5% * $100 = $25!)
    expect(eqRes.totalMaintReqMicro).toBe(1_600_000_000n);
  });

  test("Live HTTP + Rust FFI E2E: Keeper Loop A (Equation RATIO + PROB_WEIGHTED) & Loop E (0x45 Simplex Arb) + SDK auto extraMarkets at 0 drift", async () => {
    const indexer = startIndexerServer({ port: 0 });
    const gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;

    try {
      const handle = await startKeeperMesh({
        gatewayUrl,
        oracleMode: "gbm",
        tickMs: 5_000,
        runInitialTick: false,
        enableAutoLiquidation: false,
        enableAutoParametricSettle: false,
        enableAutoDcrRelay: false,
        enableAutoSimplexArb: true,
      });

      try {
        const svc = handle.service;
        await svc.ensureBootstrapped();
        const client = svc.transport.client;
        const adminKp = deriveArenaGenesisSolanaKeypair("ADMIN_AUTHORITY");
        const demoKp = deriveArenaGenesisSolanaKeypair("DEMO_INSTITUTIONAL_TRADER");
        const demoAccounts = await svc.transport.fetchJson<{
          usdcMint: string;
          insuranceVault: string;
        }>("/api/demo-accounts");
        const usdcMint = new PublicKey(demoAccounts.usdcMint);
        const insuranceVault = new PublicKey(demoAccounts.insuranceVault);
        const adminUsdcToken = new PublicKey(indexer.genesis.adminUsdcAccount.toBytes());
        const nowS = BigInt(Math.floor(Date.now() / 1000));

        // 1. Dynamically create a 3-outcome Simplex NegRisk cluster (Markets 20, 21, 22; Group 7)
        //    initialized at 40% + 40% + 40% = 120% so Loop E immediately detects MINT_SELL arb!
        for (let idx = 0; idx < 3; idx++) {
          const res = await client.initMarketAndSlab(
            {
              admin: adminKp.publicKey,
              marketId: 20 + idx,
              instrumentKind: INSTRUMENT_BINARY_OUTCOME,
              riskGroupId: 255,
              resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
              comparisonOp: 0,
              pythLazerFeedId: 0,
              baseTakerFeeBps: 5,
              baseMakerRebateBps: -1,
              ammFBaseBps: 10,
              initMarkProbOrPriceBps: 4_000,
              lotSizeMicroUsdc: 1_000_000n,
              expiryTsS: nowS + 7n * 86_400n,
              parametricStrikeMicroUsdc: 0n,
              ammInitialLLots: 5_000n,
              initDEffMicroUsdc: 100_000_000_000n,
              resolutionSpecHash: new Uint8Array(32).fill(0x20 + idx),
              simplex: {
                simplexGroupId: 7,
                simplexNOutcomes: 3,
                simplexOutcomeIdx: idx,
                simplexAnchorMarketId: 20,
              },
              adminUsdcToken,
              insuranceVault,
            },
            { signers: [adminKp], aceOrdered: false },
          );
          if (!res.ok) throw new Error(`Simplex init #${20 + idx} failed: ${JSON.stringify(res)}`);
          expect(res.ok).toBe(true);
        }

        // 2. Dynamically create TWO Rational Market Equation Perps:
        //    - Market 25: SOL / ETH * 10^3 (`EQ_OP_RATIO`, feedA=6, feedB=2)
        //    - Market 26: SOL * P(Mkt 3) (`EQ_OP_PROB_WEIGHTED`, feedA=6, linkedEvent=3)
        const eqRatioRes = await client.initMarketAndSlab(
          {
            admin: adminKp.publicKey,
            marketId: 25,
            instrumentKind: INSTRUMENT_LINEAR_PERP,
            riskGroupId: 0,
            resolutionKind: RESOLUTION_PERPETUAL,
            comparisonOp: 0,
            tickSizeMicroUsdc: 10_000,
            pythLazerFeedId: PYTH_LAZER_FEED_IDS.SOL_USD,
            baseTakerFeeBps: 4,
            baseMakerRebateBps: -1,
            ammFBaseBps: 0,
            initMarkProbOrPriceBps: 58,
            lotSizeMicroUsdc: 1_000_000n,
            expiryTsS: 0n,
            parametricStrikeMicroUsdc: 0n,
            ammInitialLLots: 0n,
            initDEffMicroUsdc: 200_000_000_000n,
            resolutionSpecHash: new Uint8Array(32).fill(0x25),
            equation: {
              feedBId: PYTH_LAZER_FEED_IDS.ETH_USD,
              eqOp: EQ_OP_RATIO,
              linkedEventMktId: 0,
              scaleExp: 3,
            },
          },
          { signers: [adminKp], aceOrdered: false },
        );
        expect(eqRatioRes.ok).toBe(true);

        const eqProbRes = await client.initMarketAndSlab(
          {
            admin: adminKp.publicKey,
            marketId: 26,
            instrumentKind: INSTRUMENT_LINEAR_PERP,
            riskGroupId: 0,
            resolutionKind: RESOLUTION_PERPETUAL,
            comparisonOp: 0,
            tickSizeMicroUsdc: 10_000,
            pythLazerFeedId: PYTH_LAZER_FEED_IDS.SOL_USD,
            baseTakerFeeBps: 4,
            baseMakerRebateBps: -1,
            ammFBaseBps: 0,
            initMarkProbOrPriceBps: 78,
            lotSizeMicroUsdc: 1_000_000n,
            expiryTsS: 0n,
            parametricStrikeMicroUsdc: 0n,
            ammInitialLLots: 0n,
            initDEffMicroUsdc: 200_000_000_000n,
            resolutionSpecHash: new Uint8Array(32).fill(0x26),
            equation: {
              feedBId: 0,
              eqOp: EQ_OP_PROB_WEIGHTED,
              linkedEventMktId: 3,
              scaleExp: 0,
            },
            linkedEventMarketId: 3,
          },
          { signers: [adminKp], aceOrdered: false },
        );
        expect(eqProbRes.ok).toBe(true);

        // 3. Run KeeperMesh tickOnce():
        //    - Loop A pushes deduplicated multi-feed 0x02 (SOL+BTC+ETH) syncing Market 3 BEFORE Market 26!
        //    - Loop E detects Simplex Group #7 (120% != 100%) and executes 0x45 ConvertNegRiskSimplex!
        svc.oracleProvider.gbm.setPriceOverride(PYTH_LAZER_FEED_IDS.SOL_USD, 185_000_000n);
        svc.oracleProvider.gbm.setPriceOverride(PYTH_LAZER_FEED_IDS.BTC_USD, 95_000_000_000n);
        svc.oracleProvider.gbm.setPriceOverride(PYTH_LAZER_FEED_IDS.ETH_USD, 3_200_000_000n);
        svc.oracleProvider.setMode("shock");

        const report = await handle.tickOnce({ forceOracle: true });
        expect(report.errors).toEqual([]);
        expect(report.oraclePushed).toBe(true);
        expect(report.simplexRebalancesExecuted).toBe(1);
        expect(report.simplexPlans.length).toBe(1);
        expect(report.simplexPlans[0]!.simplexGroupId).toBe(7);

        // Verify Equation marks & Simplex convergence on-chain
        const bundles = await svc.transport.fetchMarketsWithRawState();
        const m20 = bundles.find((b) => b.state.marketId === 20)!.state;
        const m21 = bundles.find((b) => b.state.marketId === 21)!.state;
        const m22 = bundles.find((b) => b.state.marketId === 22)!.state;
        expect(m20.simplexNetCompleteSetsLots).toBeGreaterThan(0n);
        const postSumProbBps =
          Number((m20.markPriceQ64 * 10_000n) >> 64n) +
          Number((m21.markPriceQ64 * 10_000n) >> 64n) +
          Number((m22.markPriceQ64 * 10_000n) >> 64n);
        expect(Math.abs(postSumProbBps - 10_000)).toBeLessThan(100);

        const m25 = bundles.find((b) => b.state.marketId === 25)!.state;
        const m26 = bundles.find((b) => b.state.marketId === 26)!.state;
        // SOL ($185) / ETH ($3200) * 10^3 ~= $57.8125 (57_812_500 micro-USDC)
        const m25MarkMicro = m25.markPriceQ64 >> 64n;
        expect(m25MarkMicro).toBeGreaterThan(50_000_000n);
        expect(m25MarkMicro).toBeLessThan(65_000_000n);
        // SOL ($185) * P(Mkt 3 ~= 0.42) ~= $77.70 (77_700_000 micro-USDC)
        const m26MarkMicro = m26.markPriceQ64 >> 64n;
        expect(m26MarkMicro).toBeGreaterThan(65_000_000n);
        expect(m26MarkMicro).toBeLessThan(90_000_000n);

        // 4. Verify SDK `placeMakerOrder` on PROB_WEIGHTED Equation Perp (Mkt 26) succeeds
        //    WITHOUT manually passing `extraMarkets` (auto-resolves linked event Mkt 3!).
        const m26Book = await client.getMarketBook(26, { includeRaw: true });
        const m26BaseTick = Number(
          new DataView(
            Buffer.from(m26Book.rawSlabBase64!, "base64").buffer,
            Buffer.from(m26Book.rawSlabBase64!, "base64").byteOffset,
          ).getBigInt64(0x30, true),
        );
        const m26MarkTick = Math.round(Number(m26MarkMicro) / 10_000);
        const placeRes = await client.placeMakerOrder(
          {
            trader: demoKp.publicKey,
            marketId: 26,
            order: {
              side: 1,
              isNo: 0,
              priceBps: Math.max(10, m26MarkTick - m26BaseTick - 5),
              qtyLots: 2n,
              clientId: 26_001n,
              flags: ORDER_FLAG_POST_ONLY,
              pegOrTtl: 0,
            },
          },
          { signers: [demoKp], aceOrdered: true },
        );
        expect(placeRes.ok).toBe(true);

        // 5. [G3.8c-P1-1] Non-anchor Simplex leg (#21, outcomeIdx=1, anchor=#20) full DCR lifecycle
        //    (0x21 Propose -> 0x22 Challenge -> 0x23 Finalize mode=1) through live Rust kernel,
        //    proving `submitDcrFinalize` auto-attaches writable `simplexAnchorMarket` PDA #20!
        const propRes = await handle.proposeDcrOutcome({
          marketId: 21,
          outcomeBps: 10_000,
          evidenceBody: JSON.stringify({ test: "gate38c-simplex-leg1-winner" }),
          signerIndices: [0, 1, 2],
        });
        if (!propRes.ok) {
          throw new Error(`0x21 proposeDcrOutcome #21 failed: ${JSON.stringify(propRes)}`);
        }
        expect(propRes.ok).toBe(true);

        const demoMarginPk = deriveMarginAccountPda(demoKp.publicKey, 0).address;
        const chalRes = await handle.challengeDcrProposal({
          marketId: 21,
          counterOutcomeBps: 0,
          challengerPubkey: demoKp.publicKey,
          challengerMarginOrUsdc: demoMarginPk,
        });
        if (!chalRes.ok) {
          throw new Error(`0x22 challengeDcrProposal #21 failed: ${JSON.stringify(chalRes)}`);
        }
        expect(chalRes.ok).toBe(true);

        // Finalize via mode=1 (upholding Proposer) WITHOUT explicitly passing `simplexAnchorMarketId`:
        // `submitDcrFinalize` must auto-resolve anchor #20 and attach it writable so `0x23` locks winnerIdx=1!
        const finRes = await handle.finalizeDcrResolution({
          marketId: 21,
          mode: 1,
        });
        if (!finRes.ok) {
          throw new Error(`0x23 finalizeDcrResolution #21 failed: ${JSON.stringify(finRes)}`);
        }
        expect(finRes.ok).toBe(true);

        // Verify anchor #20 recorded winnerIdx = 1 cleanly!
        const postFinBundles = await svc.transport.fetchMarketsWithRawState();
        const m20Post = postFinBundles.find((b) => b.state.marketId === 20)!.state;
        const m21Post = postFinBundles.find((b) => b.state.marketId === 21)!.state;
        expect(m21Post.marketStatus).toBe(MARKET_STATUS_RESOLVED);
        expect(m21Post.resolvedOutcomeBps).toBe(10_000);
        expect(m20Post.simplexWinnerIdx).toBe(1);

        // 5b. [G3.8c-P1-1] Live E2E `0x03 SettleParametricMarket` on a NON-ANCHOR PARAMETRIC Simplex leg
        //     (#28, outcomeIdx=1, anchor=#27, resolutionKind=1) through `submitParametricSettle`!
        const paramExpiryTs = nowS + 86_400n;
        for (const [mId, outcomeIdx, strikeMicro] of [
          [27, 0, 220_000_000n],
          [28, 1, 150_000_000n],
        ] as const) {
          const resInitP = await client.initMarketAndSlab(
            {
              admin: adminKp.publicKey,
              marketId: mId,
              instrumentKind: INSTRUMENT_BINARY_OUTCOME,
              riskGroupId: 0,
              resolutionKind: 1, // RESOLUTION_PARAMETRIC_PYTH
              comparisonOp: 0, // GTE
              pythLazerFeedId: 6, // SOL
              baseTakerFeeBps: 5,
              baseMakerRebateBps: -1,
              ammFBaseBps: 15,
              initMarkProbOrPriceBps: 5_000,
              lotSizeMicroUsdc: 1_000_000n,
              expiryTsS: paramExpiryTs,
              parametricStrikeMicroUsdc: strikeMicro,
              ammInitialLLots: 500n,
              initDEffMicroUsdc: 50_000_000_000n,
              resolutionSpecHash: new Uint8Array(32).fill(0x28),
              simplex: {
                simplexGroupId: 8,
                simplexNOutcomes: 2,
                simplexOutcomeIdx: outcomeIdx,
                simplexAnchorMarketId: 27,
              },
              adminUsdcToken,
              insuranceVault,
            },
            { signers: [adminKp], aceOrdered: false },
          );
          if (!resInitP.ok) {
            throw new Error(`0x01 parametric simplex #${mId} failed: ${JSON.stringify(resInitP)}`);
          }
        }
        const preParamBundles = await svc.transport.fetchMarketsWithRawState();
        const m28Bundle = preParamBundles.find((b) => b.state.marketId === 28)!;
        expect(m28Bundle.state.isSimplexMarket).toBe(true);
        expect(m28Bundle.state.simplexOutcomeIdx).toBe(1);
        expect(m28Bundle.state.simplexAnchorMktId).toBe(27);

        // Pass snapshot WITHOUT `simplex` populated to prove `submitParametricSettle` auto-detects & attaches
        // writable `simplexAnchorMarket` PDA #27 at `accounts[5]`!
        const lazerSigner = svc.transport.getBootstrappedLazerKeypair()!;
        const settle28Res = await svc.transport.submitParametricSettle(
          {
            marketId: 28,
            marketPubkey: m28Bundle.pubkey.toBase58(),
            resolutionKind: 1,
            marketStatus: m28Bundle.state.marketStatus,
            pythLazerFeedId: 6,
            expiryTsS: paramExpiryTs,
            lastLazerTsUs: m28Bundle.state.lastLazerTsUs,
            parametricStrikeQ64: m28Bundle.state.parametricStrikeQ64,
            comparisonOp: 0,
          },
          185_000_000n, // $185 >= $150 strike -> resolves YES (10_000 bps) & locks winnerIdx=1 on anchor #27!
          10,
          paramExpiryTs * 1_000_000n,
          lazerSigner,
        );
        if (!settle28Res.ok) {
          throw new Error(`0x03 parametric simplex #28 failed: ${JSON.stringify(settle28Res)}`);
        }
        expect(settle28Res.ok).toBe(true);
        const postParamBundles = await svc.transport.fetchMarketsWithRawState();
        const m27Post = postParamBundles.find((b) => b.state.marketId === 27)!.state;
        const m28Post = postParamBundles.find((b) => b.state.marketId === 28)!.state;
        expect(m28Post.marketStatus).toBe(MARKET_STATUS_RESOLVED);
        expect(m28Post.resolvedOutcomeBps).toBe(10_000);
        expect(m27Post.simplexWinnerIdx).toBe(1);

        // 6. Verify 0 micro-USDC vault conservation drift across all dynamic Gate 3.8 markets!
        const health = await svc.transport.fetchHealth();
        expect(health.vaultConservationOk).toBe(true);
        expect(health.conservationDriftMicro).toBe("0");

        // Keep unused import guard satisfied
        expect(TIF_IMMEDIATE_OR_CANCEL).toBe(1);
      } finally {
        await handle.stop();
      }
    } finally {
      indexer.stop();
    }
  });
});
