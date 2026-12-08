import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_STRICTLY_LESS,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_RESOLVED,
  MICRO_EMERGENCY_VOID_DCR_GRACE_S,
  MICRO_EMERGENCY_VOID_PYTH_GRACE_S,
  MICRO_FUNDING_VOLUNTARY_LOCK_S,
  MICRO_MIN_BOND_BINARY_MICRO_USDC,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  SLAB_ALLOC_TX_COUNT,
} from "@meridian/sdk/codecs";
import { encodeInitMarketAndSlabIx } from "@meridian/sdk/instructions";
import {
  deriveGlobalConfigPda,
  deriveLiquidityVaultPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
} from "@meridian/sdk/pda";
import {
  buildCreateMarketPlan,
  computeCreationCosts,
  computeFormulaPreview,
  computePmAmmInitSeedMicroUsdc,
  createDefaultDraft,
  getEligibleFundingSourcePerps,
  getEligibleProbWeightedEvents,
  validateCreateMarketDraft,
  validateSimplexBoundaries,
} from "../src/components/create/createPresets";
import { PredictFeedPage } from "../src/components/predict/PredictFeedPage";
import { PredictEventPage } from "../src/components/predict/PredictEventPage";
import { PerpsOrderTicket } from "../src/components/perps/PerpsOrderTicket";
import { PortfolioSpace } from "../src/components/spaces/PortfolioSpace";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import {
  base58First8LeU64,
  classifyCommunityMarketType,
  resolveMicroSlabActions,
} from "../src/engine/microSlabActions";
import {
  buildManageMicroSlabTxIx,
  buildSettleParametricTxIx,
  type TxBuildContext,
} from "../src/engine/txBuilders";
import {
  marketToRoute,
  marketToSlug,
  resolvePerpsSlug,
  resolvePredictSlug,
} from "../src/utils/routes";

const PROGRAM_ID = new PublicKey("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
const Q64 = 1n << 64n;
const NOW_S = 1_760_000_000;

function makeMarket(overrides: Partial<ExtendedMarketDto> = {}): ExtendedMarketDto {
  const id = overrides.marketId ?? 1;
  return {
    marketId: id,
    pubkey: deriveMarketStatePda(id, PROGRAM_ID).address.toBase58(),
    slabPubkey: deriveOrderbookSlabPda(id, PROGRAM_ID).address.toBase58(),
    usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    instrumentKind: INSTRUMENT_LINEAR_PERP,
    riskGroupId: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
    resolutionKind: 0,
    markPriceQ64: (185_000_000n * Q64).toString(),
    indexPriceQ64: (185_000_000n * Q64).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: 0,
    ammScoreZQ64: "0",
    ammLEffQ64: "0",
    ammL0Q64: "0",
    ammDynamicFeeBps: 10,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "0",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    tickSizeMicroUsdc: 10_000,
    ...overrides,
  };
}

function makeMicroSlab(overrides: Partial<NonNullable<ExtendedMarketDto["microSlab"]>> = {}) {
  return {
    isolated: true,
    graduated: false,
    windDown: false,
    flags: 1,
    modeFlags: 1,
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
    gradMinRealFeesMicro: "2500000000",
    ...overrides,
  };
}

function makeTxCtx(markets: readonly ExtendedMarketDto[], activeMarketId = 1): TxBuildContext {
  const trader = Keypair.generate().publicKey;
  return {
    programId: PROGRAM_ID,
    trader,
    marginPda: deriveMarginAccountPda(trader, 0, PROGRAM_ID).address,
    globalConfigPda: deriveGlobalConfigPda(PROGRAM_ID).address,
    juniorTailVaultPda: deriveLiquidityVaultPda(1, 0, PROGRAM_ID).address,
    markets,
    activeMarketId,
    toWireTick: async () => 1000,
    ensureBaseGlobalTick: async () => 18_000,
    resolveMakers: async () => [],
    resolveExtraMarketPdas: () => [],
  };
}

describe("V6.2 CreateMarketStudio presets, Simplex validation, bond costs & metadata hashes", () => {
  const creator = Keypair.generate().publicKey.toBase58();
  const baseCatalog: ExtendedMarketDto[] = [
    makeMarket({ marketId: 1, symbol: "SOL-PERP", pythLazerFeedId: 6 }),
    makeMarket({
      marketId: 2,
      symbol: "BTC-PERP",
      riskGroupId: 1,
      pythLazerFeedId: 1,
      markPriceQ64: (95_000_000_000n * Q64).toString(),
      indexPriceQ64: (95_000_000_000n * Q64).toString(),
    }),
    makeMarket({
      marketId: 4,
      symbol: "FOMC-CUT",
      title: "Will the Fed cut rates?",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      markPriceQ64: ((6_000n * Q64) / 10_000n).toString(),
      ammTotalLpShares: "5000",
      expiryTsS: NOW_S + 86_400 * 10,
    }),
    makeMarket({
      marketId: 8,
      symbol: "SOL-FUND-SWAP",
      fundingRate: {
        sourceMarketId: 1,
        parUsd: 100,
        parMicroUsdc: "100000000",
        unit100PctMicroUsdc: "100000000",
        scaleExp: 0,
        emaQ64: "0",
        emaAprBps: 1000,
        impliedAprBps: 1200,
        dGateMicroUsdc: "50000000000",
        lastTsS: NOW_S,
        initialized: true,
        sampleCount: 10,
      },
    }),
  ];

  test("Simplex partition validation builds 2..6 contiguous disjoint brackets and rejects invalid splits", () => {
    expect(validateSimplexBoundaries([]).ok).toBe(false);
    expect(validateSimplexBoundaries([180, 180]).ok).toBe(false);
    expect(validateSimplexBoundaries([220, 180]).ok).toBe(false);
    expect(validateSimplexBoundaries([10, 20, 30, 40, 50, 60]).ok).toBe(false);

    const res3 = validateSimplexBoundaries([180, 210]);
    expect(res3.ok).toBe(true);
    expect(res3.brackets).toHaveLength(3);
    expect(res3.brackets[0]!.comparisonOp).toBe(COMPARE_STRICTLY_LESS);
    expect(res3.brackets[0]!.lowerStrikeMicro).toBe(180_000_000n);
    expect(res3.brackets[0]!.upperStrikeMicro).toBeUndefined();
    expect(res3.brackets[1]!.comparisonOp).toBe(COMPARE_IN_RANGE);
    expect(res3.brackets[1]!.lowerStrikeMicro).toBe(180_000_000n);
    expect(res3.brackets[1]!.upperStrikeMicro).toBe(210_000_000n);
    expect(res3.brackets[2]!.comparisonOp).toBe(COMPARE_GREATER_OR_EQUAL);
    expect(res3.brackets[2]!.lowerStrikeMicro).toBe(210_000_000n);
    expect(res3.brackets[2]!.upperStrikeMicro).toBeUndefined();

    const res6 = validateSimplexBoundaries([100, 140, 180, 220, 260]);
    expect(res6.ok).toBe(true);
    expect(res6.brackets).toHaveLength(6);
  });

  test("Bond & rent cost breakdown matches V6.2 tiers ($100 / $250 / $500), exact optimalReservesQ64 seed, and step counts", () => {
    const dBin = createDefaultDraft("predict", baseCatalog, NOW_S);
    dBin.marketType = "binary_pyth";
    dBin.binaryLpSeedUsd = 100;
    const cBin = computeCreationCosts(dBin);
    const expectedBinSeed = computePmAmmInitSeedMicroUsdc(100n, 5_000);
    expect(cBin.bondMicroUsdc).toBe(MICRO_MIN_BOND_BINARY_MICRO_USDC);
    expect(cBin.lpSeedTotalMicroUsdc).toBe(expectedBinSeed);
    expect(cBin.totalUsdcMicro).toBe(MICRO_MIN_BOND_BINARY_MICRO_USDC + expectedBinSeed);
    expect(cBin.setupSteps).toBe(SLAB_ALLOC_TX_COUNT);

    // [FE-P0-3] For N=6 ranges (initProbBps=1667), optimalReservesQ64 ceil(max(x0,y0)) > L (~1.08x L)!
    const dRange = createDefaultDraft("predict", baseCatalog, NOW_S);
    dRange.marketType = "range_simplex";
    dRange.rangeBoundariesUsd = [100, 140, 180, 220, 260]; // 6 buckets
    dRange.rangeLpSeedPerBucketUsd = 100;
    const cRange = computeCreationCosts(dRange);
    const expectedPerBucket = computePmAmmInitSeedMicroUsdc(100n, Math.round(10_000 / 6));
    expect(expectedPerBucket).toBeGreaterThan(100_000_000n);
    expect(cRange.legCount).toBe(6);
    expect(cRange.bondMicroUsdc).toBe(MICRO_MIN_BOND_SIMPLEX_MICRO_USDC);
    expect(cRange.lpSeedTotalMicroUsdc).toBe(expectedPerBucket * 6n);
    expect(cRange.setupSteps).toBe(SLAB_ALLOC_TX_COUNT * 6);

    const dPerp = createDefaultDraft("perps", baseCatalog, NOW_S);
    expect(computeCreationCosts(dPerp).bondMicroUsdc).toBe(MICRO_MIN_BOND_MICRO_USDC);

    // [FE-P0-2] Expiry bounds match Rust [now + 900s, now + 365d] via [now + 960s, now + 364d]
    const dTooSoon = createDefaultDraft("predict", baseCatalog, NOW_S);
    dTooSoon.binaryExpiryTsS = NOW_S + 800;
    expect(validateCreateMarketDraft(dTooSoon, baseCatalog, NOW_S)).toContain("16 minutes");
    const dTooFar = createDefaultDraft("predict", baseCatalog, NOW_S);
    dTooFar.binaryExpiryTsS = NOW_S + 366 * 86_400;
    expect(validateCreateMarketDraft(dTooFar, baseCatalog, NOW_S)).toContain("364 days");
  });

  test("Eligible Funding Swap sources exclude occupied SOL-PERP (#1) and include BTC-PERP (#2)", () => {
    const eligibleSources = getEligibleFundingSourcePerps(baseCatalog);
    expect(eligibleSources.map((m) => m.marketId)).toEqual([2]);
    const eligibleEvents = getEligibleProbWeightedEvents(baseCatalog);
    expect(eligibleEvents.map((m) => m.marketId)).toEqual([4]);
  });

  test("buildCreateMarketPlan produces exact V6.2 0x01 wire payloads (113B/119B/121B) + SHA-256 hashes for all 6 types", () => {
    // Type 1: Crypto Price Bet (113 B)
    const d1 = createDefaultDraft("predict", baseCatalog, NOW_S);
    d1.marketType = "binary_pyth";
    d1.binaryFeedId = 6;
    d1.binaryStrikeUsd = 225;
    d1.binaryDirection = "above";
    d1.binaryLpSeedUsd = 100;
    expect(validateCreateMarketDraft(d1, baseCatalog, NOW_S)).toBeNull();
    const p1 = buildCreateMarketPlan({
      draft: d1,
      allocatedMarketIds: [0x8010],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p1.legs).toHaveLength(1);
    expect(p1.legs[0]!.riskGroupId).toBe(255); // [FE-P0-1]
    expect(p1.metadataHashesHex[0]).toMatch(/^[0-9a-f]{64}$/);
    expect(p1.targetRoute.startsWith("/predict/")).toBe(true);
    const wire1 = encodeInitMarketAndSlabIx({ ...p1.legs[0]!, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
    expect(wire1.byteLength).toBe(113);

    // Type 2: Multi-Range Bet (119 B per leg, anchor $250 bond, children $0 bond)
    const d2 = createDefaultDraft("predict", baseCatalog, NOW_S);
    d2.marketType = "range_simplex";
    d2.rangeBoundariesUsd = [180, 210];
    expect(validateCreateMarketDraft(d2, baseCatalog, NOW_S)).toBeNull();
    const p2 = buildCreateMarketPlan({
      draft: d2,
      allocatedMarketIds: [0x8020, 0x8021, 0x8022],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p2.legs).toHaveLength(3);
    expect(p2.legs.every((l) => l.riskGroupId === 255)).toBe(true); // [FE-P0-1]
    expect(p2.legs[0]!.microSlab.bondMicroUsdc).toBe(MICRO_MIN_BOND_SIMPLEX_MICRO_USDC);
    expect(p2.legs[1]!.microSlab.bondMicroUsdc).toBe(0n);
    expect(p2.legs[1]!.microSlab.upperStrikeMicroUsdc).toBe(210_000_000n);
    expect(p2.legs[2]!.microSlab.bondMicroUsdc).toBe(0n);
    for (const leg of p2.legs) {
      const wire = encodeInitMarketAndSlabIx({ ...leg, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
      expect(wire.byteLength).toBe(119);
    }

    // Type 3: Community Perp (113 B)
    const d3 = createDefaultDraft("perps", baseCatalog, NOW_S);
    d3.marketType = "community_perp";
    d3.perpFeedId = 2;
    d3.perpInitPriceUsd = 3200;
    expect(validateCreateMarketDraft(d3, baseCatalog, NOW_S)).toBeNull();
    const p3 = buildCreateMarketPlan({
      draft: d3,
      allocatedMarketIds: [0x8030],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p3.targetRoute.startsWith("/perps/")).toBe(true);
    const wire3 = encodeInitMarketAndSlabIx({ ...p3.legs[0]!, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
    expect(wire3.byteLength).toBe(113);

    // Type 4: Formula Perp — Ratio & Prob-Weighted (121 B)
    const d4 = createDefaultDraft("perps", baseCatalog, NOW_S);
    d4.marketType = "formula_perp";
    d4.formulaOp = "prob_weighted";
    d4.formulaFeedAId = 6;
    d4.formulaLinkedEventId = 4;
    expect(validateCreateMarketDraft(d4, baseCatalog, NOW_S)).toBeNull();
    const p4 = buildCreateMarketPlan({
      draft: d4,
      allocatedMarketIds: [0x8040],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p4.legs[0]!.equation?.eqOp).toBe(EQ_OP_PROB_WEIGHTED);
    expect(p4.legs[0]!.linkedEventMarketId).toBe(4);
    const wire4 = encodeInitMarketAndSlabIx({ ...p4.legs[0]!, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
    expect(wire4.byteLength).toBe(121);

    const previewRatio = computeFormulaPreview({
      op: "ratio",
      feedAId: 6,
      feedBId: 2,
      spotA: 185,
      spotB: 3200,
      spreadBiasUsd: 0,
      scaleExp: 3,
    });
    expect(previewRatio.eqOp).toBe(EQ_OP_RATIO);
    expect(previewRatio.valueUsd).toBeCloseTo((185 / 3200) * 1000, 3);

    // Type 5: Funding Rate Swap (121 B)
    const d5 = createDefaultDraft("perps", baseCatalog, NOW_S);
    d5.marketType = "funding_swap";
    d5.fundingSourceMarketId = 2;
    expect(validateCreateMarketDraft(d5, baseCatalog, NOW_S)).toBeNull();
    const p5 = buildCreateMarketPlan({
      draft: d5,
      allocatedMarketIds: [0x8050],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p5.legs[0]!.equation?.eqOp).toBe(EQ_OP_FUNDING_RATE_EMA);
    expect(p5.legs[0]!.equation?.scaleExp).toBe(0);
    expect(p5.legs[0]!.sourceMarketId).toBe(2);
    const wire5 = encodeInitMarketAndSlabIx({ ...p5.legs[0]!, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
    expect(wire5.byteLength).toBe(121);

    // [FE-P1-1] Low parUsd (< $100) auto-selects scaleExp = -1 so par_micro >= unit_micro on-chain
    const d5Low = { ...d5, fundingParUsd: 50 };
    const p5Low = buildCreateMarketPlan({
      draft: d5Low,
      allocatedMarketIds: [0x8051],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p5Low.legs[0]!.equation?.scaleExp).toBe(-1);

    // Type 6: Community Event DCR (113 B)
    const d6 = createDefaultDraft("predict", baseCatalog, NOW_S);
    d6.marketType = "community_event";
    d6.eventTitle = "Will ETH spot ETF staking be approved by Q4?";
    d6.eventSourceUrl = "https://www.sec.gov/rules";
    expect(validateCreateMarketDraft(d6, baseCatalog, NOW_S)).toBeNull();
    const p6 = buildCreateMarketPlan({
      draft: d6,
      allocatedMarketIds: [0x8060],
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: baseCatalog,
      nowTsS: NOW_S,
    });
    expect(p6.legs[0]!.resolutionKind).toBe(RESOLUTION_NON_PARAMETRIC_DCR);
    expect(p6.metadataRecords[0]!.resolutionSpec?.sourceUrl).toBe("https://www.sec.gov/rules");
    const wire6 = encodeInitMarketAndSlabIx({ ...p6.legs[0]!, bump: 255, vaultBump: 254, slabBump: 253, initDEffMicroUsdc: 0n });
    expect(wire6.byteLength).toBe(113);
  });
});

describe("V6.2 Routes slug priority, 0x47 Actions 2/7/8, 0x03 Simplex anchor & UI SSR guards", () => {
  test("marketToSlug / resolvePredictSlug / resolvePerpsSlug prefer market.slug first", () => {
    const customPredict = makeMarket({
      marketId: 0x8010,
      symbol: "SOL-ABOVE-250",
      slug: "will-sol-hit-250-december",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    });
    const customPerp = makeMarket({
      marketId: 0x8030,
      symbol: "HYPE-PERP",
      slug: "hype-community-perp",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
    });
    expect(marketToSlug(customPredict)).toBe("will-sol-hit-250-december");
    expect(marketToRoute(customPredict)).toBe("/predict/will-sol-hit-250-december");
    expect(resolvePredictSlug("will-sol-hit-250-december", [customPredict])?.marketId).toBe(0x8010);
    expect(marketToSlug(customPerp)).toBe("hype-community-perp");
    expect(resolvePerpsSlug("hype-community-perp", [customPerp])?.marketId).toBe(0x8030);
  });

  test("0x47 Actions 2 (+24h lock & sourceSlab), 7 (Emergency Void), 8 (Release Funding Slot) & 0x03 anchorMarket", () => {
    const creatorMarginPk = Keypair.generate().publicKey.toBase58();
    const creatorPrefixHex = `0x${base58First8LeU64(creatorMarginPk)!.toString(16)}`;

    // Pyth binary past 48h grace -> Action 7 Emergency Void
    const stalePythChild = makeMarket({
      marketId: 0x8021,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      expiryTsS: NOW_S - MICRO_EMERGENCY_VOID_PYTH_GRACE_S - 10,
      simplex: {
        groupId: 0x8020,
        nOutcomes: 3,
        outcomeIdx: 1,
        anchorMktId: 0x8020,
        flags: 1,
        resolvedNoMask: 0,
        winnerIdx: 0xff,
        netCompleteSetsLots: "0",
      },
      microSlab: makeMicroSlab({ creatorMarginKeyPrefix: creatorPrefixHex }),
    });
    const voidActions = resolveMicroSlabActions({
      market: stalePythChild,
      callerMarginPubkey: creatorMarginPk,
      nowTsS: NOW_S,
    });
    const act7 = voidActions.find((a) => a.action === 7);
    expect(act7).toBeDefined();
    expect(act7!.anchorMarketId).toBe(0x8020);

    // DCR event past 7d grace -> Action 7 Emergency Void
    const staleDcr = makeMarket({
      marketId: 0x8060,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      expiryTsS: NOW_S - MICRO_EMERGENCY_VOID_DCR_GRACE_S - 10,
      microSlab: makeMicroSlab({ creatorMarginKeyPrefix: creatorPrefixHex }),
    });
    expect(
      resolveMicroSlabActions({ market: staleDcr, callerMarginPubkey: creatorMarginPk, nowTsS: NOW_S })
        .some((a) => a.action === 7)
    ).toBe(true);
    expect(classifyCommunityMarketType(staleDcr)).toBe("Community Event");

    // Funding Swap inside 24h lock -> Action 2 disabledReason + sourceMarketId; in wind-down -> Action 8
    const fundingSwap = makeMarket({
      marketId: 0x8050,
      symbol: "BTC-FUND-SWAP",
      fundingRate: {
        sourceMarketId: 2,
        parUsd: 100,
        parMicroUsdc: "100000000",
        unit100PctMicroUsdc: "100000000",
        scaleExp: 0,
        emaQ64: "0",
        emaAprBps: 0,
        impliedAprBps: 0,
        dGateMicroUsdc: "50000000000",
        lastTsS: NOW_S,
        initialized: false,
        sampleCount: 0,
      },
      microSlab: makeMicroSlab({
        creatorMarginKeyPrefix: creatorPrefixHex,
        windDown: true,
        microCreatedTsS: NOW_S - Math.floor(MICRO_FUNDING_VOLUNTARY_LOCK_S / 2),
      }),
    });
    const swapActions = resolveMicroSlabActions({
      market: fundingSwap,
      callerMarginPubkey: creatorMarginPk,
      nowTsS: NOW_S,
    });
    const act2 = swapActions.find((a) => a.action === 2);
    const act8 = swapActions.find((a) => a.action === 8);
    expect(act2?.disabledReason).toContain("24h lock");
    expect(act2?.sourceMarketId).toBe(2);
    expect(act8?.sourceMarketId).toBe(2);

    // Tx builders wire sourceSlab (Actions 2 & 8), anchorMarket (Action 7 & 0x03)
    const ctx = makeTxCtx([stalePythChild, fundingSwap], 0x8050);
    const ix2 = buildManageMicroSlabTxIx(ctx, 0x8050, 2);
    const expectedSrcSlab = deriveOrderbookSlabPda(2, PROGRAM_ID).address;
    expect(ix2.keys[5]?.pubkey.equals(expectedSrcSlab)).toBe(true);

    const ix8 = buildManageMicroSlabTxIx(ctx, 0x8050, 8);
    expect(ix8.data[1]).toBe(8);
    expect(ix8.keys[4]?.pubkey.equals(expectedSrcSlab)).toBe(true);

    const ix7 = buildManageMicroSlabTxIx(ctx, 0x8021, 7);
    const expectedAnchor = deriveMarketStatePda(0x8020, PROGRAM_ID).address;
    expect(ix7.keys[4]?.pubkey.equals(expectedAnchor)).toBe(true);

    const ix03 = buildSettleParametricTxIx(ctx, 0x8021, 0);
    expect(ix03.keys.some((k) => k.pubkey.equals(expectedAnchor) && k.isWritable)).toBe(true);
  });

  test("UI SSR: PredictFeedPage scope/incomplete-cluster, PredictEventPage sandbox/Boost/Pyth-sync, PerpsOrderTicket Oracle-Peg guard, PortfolioSpace all 6 types", () => {
    const creatorPk = Keypair.generate().publicKey.toBase58();
    const creatorPrefixHex = `0x${base58First8LeU64(creatorPk)!.toString(16)}`;
    const incompleteAnchor = makeMarket({
      marketId: 0x8070,
      symbol: "ETH-R1",
      title: "ETH Range: < $3,000",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      expiryTsS: NOW_S + 86_400,
      simplexInitMask: 0b001,
      simplex: {
        groupId: 0x8070,
        nOutcomes: 3,
        outcomeIdx: 0,
        anchorMktId: 0x8070,
        flags: 1,
        resolvedNoMask: 0,
        winnerIdx: 0xff,
        netCompleteSetsLots: "0",
        initMask: 0b001,
      },
      microSlab: makeMicroSlab({ creatorMarginKeyPrefix: creatorPrefixHex }),
    });
    const incompleteLeg2 = makeMarket({
      ...incompleteAnchor,
      marketId: 0x8071,
      symbol: "ETH-R2",
      title: "ETH Range: $3,000 - $3,500",
      simplex: { ...incompleteAnchor.simplex!, outcomeIdx: 1 },
    });
    const syncingCommunityBin = makeMarket({
      marketId: 0x8080,
      symbol: "SOL-ABOVE-250",
      slug: "sol-above-250",
      title: "Will SOL finish at or above $250?",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      lastLazerTsUs: "0",
      expiryTsS: NOW_S + 86_400,
      microSlab: makeMicroSlab({ bondMicroUsdc: "100000000", creatorMarginKeyPrefix: creatorPrefixHex }),
    });

    // Public viewer does NOT see incomplete Simplex cluster; creator DOES see "Resume Setup"
    const publicFeedHtml = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: [incompleteAnchor, incompleteLeg2, syncingCommunityBin],
        activityEvents: [],
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
        onOpenCreateMarket: () => {},
      })
    );
    expect(publicFeedHtml).toContain("Create Market");
    expect(publicFeedHtml).toContain("Verified");
    expect(publicFeedHtml).toContain("Community");
    expect(publicFeedHtml).not.toContain("Resume Setup");

    const creatorFeedHtml = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: [incompleteAnchor, incompleteLeg2, syncingCommunityBin],
        activityEvents: [],
        walletConnected: true,
        walletPubkeyStr: creatorPk,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
        onOpenCreateMarket: () => {},
      })
    );
    expect(creatorFeedHtml).toContain("Resume Setup");

    // PredictEventPage shows USDC-Only Isolated banner, Syncing live Pyth feed, and disables Boost
    const eventHtml = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: "sol-above-250",
        markets: [syncingCommunityBin],
        margin: null,
        dcr: null,
        juniorTailVault: null,
        activityEvents: [],
        walletConnected: true,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(eventHtml).toContain("USDC-Only Isolated");
    expect(eventHtml).toContain("Syncing live Pyth feed");
    expect(eventHtml).toContain("Boost is only available on Verified markets");

    // PerpsOrderTicket hides Oracle Peg on permissionless Outcomes (RT-P0-1)
    const ticketHtml = renderToStaticMarkup(
      React.createElement(PerpsOrderTicket, {
        market: syncingCommunityBin,
        allMarkets: [syncingCommunityBin],
        margin: null,
        rawMarketBytes: null,
        rawSlabBytes: null,
        baseGlobalTick: 0,
        walletConnected: true,
        submitting: false,
        side: "BUY",
        onChangeSide: () => {},
        priceInput: "0.50",
        onChangePriceInput: () => {},
        onSubmitSingle: async () => {},
        onSubmitAtomicPair: async () => {},
      })
    );
    expect(ticketHtml).not.toContain("Oracle Peg");

    // PortfolioSpace displays community binary/resolved market types in #micro
    const resolvedBin = makeMarket({
      ...syncingCommunityBin,
      marketStatus: MARKET_STATUS_RESOLVED,
    });
    const portfolioHtml = renderToStaticMarkup(
      React.createElement(PortfolioSpace, {
        markets: [resolvedBin],
        decodedMarkets: [],
        globalConfig: null,
        subaccounts: [],
        activeSubaccountId: 0,
        margin: null,
        decodedMargin: null,
        lpPositions: [],
        submitting: false,
        xrayMode: false,
        defaultTab: "settlements",
        onChangeSubaccount: () => {},
        onOpenCollateral: () => {},
        onManageMicroSlab: async () => {},
        onChallengeDcr: async () => {},
        onFinalizeDcr: async () => {},
        onLiquidateCollarStop: async () => {},
        onRedeemOutcome: async () => {},
        onSettleContingentPerp: async () => {},
      })
    );
    expect(portfolioHtml).toContain("Price Bet");
    expect(portfolioHtml).toContain("SOL-ABOVE-250");
  });
});
