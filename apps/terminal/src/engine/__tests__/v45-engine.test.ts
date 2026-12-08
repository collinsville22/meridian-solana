import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  MARKET_STATUS_ACTIVE,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_POST_ONLY,
  ORDER_FLAG_RPI,
} from "@meridian/sdk/codecs";
import type { TradeFillDto, UserRestingOrderDto } from "@meridian/sdk/api-types";
import {
  deriveGlobalConfigPda,
  deriveLiquidityVaultPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
} from "@meridian/sdk/pda";
import type { AtRiskAccountDto, ExtendedMarketDto } from "../apiTypes";
import {
  DEFAULT_FUNDING_DEPTH_GATE_USD,
  aprPctToParUsd,
  computeFundingSwapMetrics,
  parUsdToAprPct,
} from "../fundingSwapMath";
import {
  resolveIsoDeleveragePair,
  resolveMicroSlabActions,
} from "../microSlabActions";
import { TelemetryRingStore } from "../telemetryStore";
import {
  buildLiquidatePartialSpanTxIx,
  buildManageMicroSlabTxIx,
  buildRangeStripBatchTx,
  buildReplaceQuotesBatchTxIx,
  buildRepriceOrderTxIxs,
  type TxBuildContext,
} from "../txBuilders";
import { buildFillTapeEntry } from "../../hooks/useMeridianWorkspace";

const PROGRAM_ID = new PublicKey("Merd111111111111111111111111111111111111111");

function makeStubMarket(overrides: Partial<ExtendedMarketDto> = {}): ExtendedMarketDto {
  return {
    marketId: 1,
    pubkey: deriveMarketStatePda(overrides.marketId ?? 1, PROGRAM_ID).address.toBase58(),
    slabPubkey: Keypair.generate().publicKey.toBase58(),
    usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
    symbol: "SOL-PERP",
    title: "SOL Perpetual",
    instrumentKind: 0,
    riskGroupId: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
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
    tickSizeMicroUsdc: 10_000,
    ...overrides,
  };
}

function makeTxCtx(markets: readonly ExtendedMarketDto[], activeMarketId = 1): TxBuildContext {
  const trader = Keypair.generate().publicKey;
  const marginPda = deriveMarginAccountPda(trader, 0, PROGRAM_ID).address;
  const globalConfigPda = deriveGlobalConfigPda(PROGRAM_ID).address;
  const juniorTailVaultPda = deriveLiquidityVaultPda(1, 0, PROGRAM_ID).address;
  return {
    programId: PROGRAM_ID,
    trader,
    marginPda,
    globalConfigPda,
    juniorTailVaultPda,
    markets,
    activeMarketId,
    toWireTick: async () => 1000,
    ensureBaseGlobalTick: async () => 18_000,
    resolveMakers: async () => [],
    resolveExtraMarketPdas: () => [],
  };
}

describe("P0-1: Pegged order preservation in buildRepriceOrderTxIxs & buildReplaceQuotesBatchTxIx", () => {
  const peggedOrder: UserRestingOrderDto & { pegOrTtl: number } = {
    subaccountId: 0,
    marginPubkey: Keypair.generate().publicKey.toBase58(),
    marketId: 1,
    ticker: "SOL-PERP",
    orderId: "42",
    slotIdx: 7,
    side: "buy",
    tickIdx: 18_500,
    priceMicroUsdc: "185000000",
    qtyLots: "10",
    flags: ORDER_FLAG_POST_ONLY | ORDER_FLAG_ORACLE_PEGGED | ORDER_FLAG_RPI,
    isSyntheticNo: false,
    isOraclePegged: true,
    isRpi: true,
    pegOrTtl: -15,
  };

  test("buildRepriceOrderTxIxs preserves ORDER_FLAG_ORACLE_PEGGED and signed pegOrTtl", async () => {
    const ctx = makeTxCtx([makeStubMarket({ marketId: 1 })], 1);
    const ixs = await buildRepriceOrderTxIxs(ctx, peggedOrder, 18_520);
    expect(ixs).toHaveLength(2);

    const postIx = ixs[1]!;
    // PlaceMakerOrder (0x30): byte 0 = opcode, offset 1 + 20 = flags (byte 21), offset 1 + 21 = pegOrTtl i8 (byte 22)
    expect(postIx.data[0]).toBe(0x30);
    const view = new DataView(postIx.data.buffer, postIx.data.byteOffset, postIx.data.byteLength);
    const flags = view.getUint8(21);
    const pegOrTtl = view.getInt8(22);

    expect(flags & ORDER_FLAG_POST_ONLY).toBe(ORDER_FLAG_POST_ONLY);
    expect(flags & ORDER_FLAG_ORACLE_PEGGED).toBe(ORDER_FLAG_ORACLE_PEGGED);
    expect(flags & ORDER_FLAG_RPI).toBe(ORDER_FLAG_RPI);
    expect(pegOrTtl).toBe(-15);
  });

  test("buildReplaceQuotesBatchTxIx preserves ORDER_FLAG_ORACLE_PEGGED and signed pegOrTtl", async () => {
    const ctx = makeTxCtx([makeStubMarket({ marketId: 1 })], 1);
    const batchIx = await buildReplaceQuotesBatchTxIx(ctx, [peggedOrder], 1, 0);
    expect(batchIx).not.toBeNull();

    // BatchUpdateMarket (0x41): 4-byte header [0x41, nCancels=1, nPosts=1, nTakes=0],
    // 10 bytes cancel, then 22 bytes post (flags at +20, pegOrTtl at +21).
    const data = batchIx!.data;
    expect(data[0]).toBe(0x41);
    expect(data[1]).toBe(1);
    expect(data[2]).toBe(1);
    const postOffset = 4 + 10;
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const flags = view.getUint8(postOffset + 20);
    const pegOrTtl = view.getInt8(postOffset + 21);

    expect(flags & ORDER_FLAG_POST_ONLY).toBe(ORDER_FLAG_POST_ONLY);
    expect(flags & ORDER_FLAG_ORACLE_PEGGED).toBe(ORDER_FLAG_ORACLE_PEGGED);
    expect(flags & ORDER_FLAG_RPI).toBe(ORDER_FLAG_RPI);
    expect(pegOrTtl).toBe(-15);
  });
});

describe("P0-4: buildLiquidatePartialSpanTxIx micro-slab account layout (isolated AND graduated)", () => {
  const baseMicroSlab = {
    isolated: true,
    graduated: false,
    windDown: false,
    flags: 0,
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
    gradMinRealFeesMicro: "2500000000",
  };

  test("omits backstopMlpVault and juniorTailVault for pre-graduation isolated micro-slab", () => {
    const mkt = makeStubMarket({
      marketId: 0x8001,
      riskGroupId: 2,
      microSlab: { ...baseMicroSlab, isolated: true, graduated: false },
    });
    const ctx = makeTxCtx([mkt], 0x8001);
    const liquidatee = Keypair.generate().publicKey.toBase58();
    const backstop = deriveLiquidityVaultPda(0, 0, PROGRAM_ID).address;

    const ix = buildLiquidatePartialSpanTxIx(ctx, {
      marketId: 0x8001,
      liquidateeMarginStr: liquidatee,
      backstopMlpVaultStr: backstop.toBase58(),
    });
    const keyStrs = ix.keys.map((k) => k.pubkey.toBase58());
    expect(ix.keys).toHaveLength(6);
    expect(keyStrs).not.toContain(backstop.toBase58());
    expect(keyStrs).not.toContain(ctx.juniorTailVaultPda.toBase58());
  });

  test("omits backstopMlpVault and juniorTailVault for graduated micro-slab (isolated=false, graduated=true)", () => {
    const mkt = makeStubMarket({
      marketId: 0x8002,
      riskGroupId: 2,
      microSlab: { ...baseMicroSlab, isolated: false, graduated: true },
    });
    const ctx = makeTxCtx([mkt], 0x8002);
    const liquidatee = Keypair.generate().publicKey.toBase58();
    const backstop = deriveLiquidityVaultPda(0, 0, PROGRAM_ID).address;

    const ix = buildLiquidatePartialSpanTxIx(ctx, {
      marketId: 0x8002,
      liquidateeMarginStr: liquidatee,
      backstopMlpVaultStr: backstop.toBase58(),
    });
    const keyStrs = ix.keys.map((k) => k.pubkey.toBase58());
    expect(ix.keys).toHaveLength(6);
    expect(keyStrs).not.toContain(backstop.toBase58());
    expect(keyStrs).not.toContain(ctx.juniorTailVaultPda.toBase58());
  });

  test("includes backstopMlpVault and juniorTailVault for standard core perp", () => {
    const mkt = makeStubMarket({ marketId: 1, riskGroupId: 0 });
    const ctx = makeTxCtx([mkt], 1);
    const liquidatee = Keypair.generate().publicKey.toBase58();
    const backstop = deriveLiquidityVaultPda(0, 0, PROGRAM_ID).address;

    const ix = buildLiquidatePartialSpanTxIx(ctx, {
      marketId: 1,
      liquidateeMarginStr: liquidatee,
      backstopMlpVaultStr: backstop.toBase58(),
    });
    const keyStrs = ix.keys.map((k) => k.pubkey.toBase58());
    expect(ix.keys).toHaveLength(8);
    expect(keyStrs).toContain(backstop.toBase58());
    expect(keyStrs).toContain(ctx.juniorTailVaultPda.toBase58());
  });
});

describe("P0-6: Micro-Slab ISO_DELEVERAGE pair resolution & 0x47:5 tx builder", () => {
  const underwaterPk = Keypair.generate().publicKey.toBase58();
  const makerPk = Keypair.generate().publicKey.toBase58();
  const callerPk = Keypair.generate().publicKey.toBase58();

  const underwaterAcct: AtRiskAccountDto = {
    marginPubkey: underwaterPk,
    owner: Keypair.generate().publicKey.toBase58(),
    healthMaintBps: 8_200,
    equityMicroUsdc: "40000000",
    maintReqMicroUsdc: "50000000",
  };

  const healthyAcct: AtRiskAccountDto = {
    marginPubkey: Keypair.generate().publicKey.toBase58(),
    owner: Keypair.generate().publicKey.toBase58(),
    healthMaintBps: 11_500,
    equityMicroUsdc: "115000000",
    maintReqMicroUsdc: "100000000",
  };

  const windDownMarket = makeStubMarket({
    marketId: 0x8003,
    microSlab: {
      isolated: true,
      graduated: false,
      windDown: true,
      flags: 0,
      modeFlags: 0,
      creatorMarginKeyPrefix: "0x1",
      bondMicroUsdc: "500000000",
      creatorFeeAccruedMicro: "0",
      cumRealFeesMicro: "0",
      isoPoolMicro: "0",
      uncoveredLossMicro: "25000000",
      gradLastCkptTsS: 0,
      minDepthKusd: 50,
      gradCkptCount: 0,
      gradMinCkpts: 73,
      gradMinRealFeesMicro: "2500000000",
    },
  });

  test("resolveIsoDeleveragePair returns null when no underwater account or no distinct opposite maker exists", () => {
    expect(
      resolveIsoDeleveragePair({
        marketId: 0x8003,
        atRiskAccounts: [healthyAcct],
        candidateMakerMargins: [makerPk],
      })
    ).toBeNull();

    expect(
      resolveIsoDeleveragePair({
        marketId: 0x8003,
        atRiskAccounts: [underwaterAcct],
        candidateMakerMargins: [],
      })
    ).toBeNull();

    // Rejects aliasing primary === victim
    expect(
      resolveIsoDeleveragePair({
        marketId: 0x8003,
        atRiskAccounts: [underwaterAcct],
        candidateMakerMargins: [underwaterPk],
      })
    ).toBeNull();
  });

  test("resolveMicroSlabActions hides action 5 when no valid pair exists, and emits it with both margins when valid", () => {
    const actionsNoPair = resolveMicroSlabActions({
      market: windDownMarket,
      callerMarginPubkey: callerPk,
      atRiskAccounts: [underwaterAcct],
      candidateMakerMargins: [],
    });
    expect(actionsNoPair.some((a) => a.action === 5)).toBe(false);

    const actionsWithPair = resolveMicroSlabActions({
      market: windDownMarket,
      callerMarginPubkey: callerPk,
      atRiskAccounts: [healthyAcct, underwaterAcct],
      candidateMakerMargins: [underwaterPk, makerPk],
    });
    const deleverage = actionsWithPair.find((a) => a.action === 5);
    expect(deleverage).toBeDefined();
    expect(deleverage!.tone).toBe("danger");
    expect(deleverage!.primaryMargin).toBe(underwaterPk);
    expect(deleverage!.victimMargin).toBe(makerPk);
  });

  test("buildManageMicroSlabTxIx passes both primaryMargin and victimMargin for action 5 and rejects missing victim", () => {
    const ctx = makeTxCtx([windDownMarket], 0x8003);

    expect(() =>
      buildManageMicroSlabTxIx(ctx, 0x8003, 5, { primaryMargin: underwaterPk })
    ).toThrow();

    const ix = buildManageMicroSlabTxIx(ctx, 0x8003, 5, {
      primaryMargin: underwaterPk,
      victimMargin: makerPk,
    });
    expect(ix.data[0]).toBe(0x47);
    expect(ix.data[1]).toBe(5);
    expect(ix.keys[4]?.pubkey.toBase58()).toBe(underwaterPk);
    expect(ix.keys[5]?.pubkey.toBase58()).toBe(makerPk);
  });
});

describe("B1: fundingSwapMath par USD <-> APR % round-trip and metrics", () => {
  test("aprPctToParUsd and parUsdToAprPct round-trip across positive, zero, and negative APRs", () => {
    for (const apr of [-50, -12.5, 0, 8.75, 25, 140]) {
      const price = aprPctToParUsd(apr);
      expect(parUsdToAprPct(price)).toBeCloseTo(apr, 9);
    }
    expect(aprPctToParUsd(0)).toBe(100);
    expect(aprPctToParUsd(15)).toBe(115);
    expect(aprPctToParUsd(-10)).toBe(90);
    // Custom parUsd & aprUnitUsd
    expect(aprPctToParUsd(20, 200, 50)).toBe(210);
    expect(parUsdToAprPct(210, 200, 50)).toBeCloseTo(20, 9);
  });

  test("computeFundingSwapMetrics computes implied APR, spreadBps, DV01, and depth gate accurately", () => {
    const m = computeFundingSwapMetrics({
      markPriceMicro: 112_500_000, // $112.50 => +12.50% implied APR (1250 bps)
      emaAprBps: 1_000, // +10.00% EMA APR
      notionalUsd: 10_000,
      depthUsd: 75_000,
    });
    expect(m.impliedAprPct).toBeCloseTo(12.5, 9);
    expect(m.emaAprPct).toBeCloseTo(10.0, 9);
    expect(m.spreadBps).toBe(250);
    expect(m.dv01UsdPerBp).toBeCloseTo(1.0, 9);
    expect(m.depthGateUsd).toBe(DEFAULT_FUNDING_DEPTH_GATE_USD);
    expect(m.depthGateMet).toBe(true);

    const belowGate = computeFundingSwapMetrics({
      markPriceMicro: 95_000_000, // $95.00 => -5.00% implied APR (-500 bps)
      emaAprBps: 200, // +2.00% EMA APR
      notionalUsd: 25_000,
      depthUsd: 12_000,
      depthGateUsd: 50_000,
    });
    expect(belowGate.impliedAprPct).toBeCloseTo(-5.0, 9);
    expect(belowGate.spreadBps).toBe(-700);
    expect(belowGate.dv01UsdPerBp).toBeCloseTo(2.5, 9);
    expect(belowGate.depthGateMet).toBe(false);
  });
});

describe("P0-9 & P1-9: isRpi trade propagation and TelemetryRingStore.setBook", () => {
  test("buildFillTapeEntry propagates isRpi boolean from TradeFillDto", () => {
    const rpiTrade = {
      slot: 100,
      tsMs: 1_700_000_000_000,
      marketId: 1,
      side: "buy",
      outcome: "PERP",
      matchKind: "PERP",
      priceBps: 18500,
      priceMicro: "185000000",
      lots: "5",
      isRpi: true,
    } as TradeFillDto & { isRpi: boolean };

    const normalTrade: TradeFillDto = {
      slot: 101,
      tsMs: 1_700_000_001_000,
      marketId: 1,
      side: "sell",
      outcome: "PERP",
      matchKind: "PERP",
      priceBps: 18500,
      priceMicro: "185000000",
      lots: "3",
    };

    expect(buildFillTapeEntry(rpiTrade).isRpi).toBe(true);
    expect(buildFillTapeEntry(normalTrade).isRpi).toBe(false);
  });

  test("TelemetryRingStore.setBook populates non-active market snapshots and freshness timestamps", () => {
    const store = new TelemetryRingStore();
    expect(store.getLastBookFetchMs(3)).toBe(0);
    store.setBook(3, {
      symbol: "SOL-CLOSE-200",
      instrumentKind: 1,
      markDisplay: 0.62,
      rpiOrderCount: 4,
      bids: [
        {
          priceTick: 6100,
          priceDisplay: 0.61,
          clobDirectLots: 100,
          clobSyntheticNoLots: 0,
          oraclePeggedLots: 0,
          pmAmmCurveLots: 0,
          totalLots: 100,
          cumulativeLots: 100,
        },
      ],
      asks: [
        {
          priceTick: 6300,
          priceDisplay: 0.63,
          clobDirectLots: 100,
          clobSyntheticNoLots: 0,
          oraclePeggedLots: 0,
          pmAmmCurveLots: 0,
          totalLots: 100,
          cumulativeLots: 100,
        },
      ],
    });
    const snap = store.getMarketSnapshot(3);
    expect(snap).toBeDefined();
    expect(snap!.bids[0]?.priceTick).toBe(6100);
    expect(snap!.asks[0]?.priceTick).toBe(6300);
    expect(snap!.rpiOrderCount).toBe(4);
    expect(store.getLastBookFetchMs(3)).toBeGreaterThan(0);

    store.reset();
    expect(store.getMarketSnapshot(3)).toBe(undefined);
    expect(store.getLastBookFetchMs(3)).toBe(0);
    expect(store.activeMarketId).toBe(1);
  });
});

describe("V5: buildRangeStripBatchTx simplex-buckets vs threshold modes", () => {
  test("simplex-buckets mode (explicit or parametricStrikeQ64 === '0') submits BUY YES (side=1, isNo=0) on both lower and upper legs", async () => {
    const lowMkt = makeStubMarket({
      marketId: 5,
      instrumentKind: 1,
      symbol: "SOL-180-200",
      parametricStrikeQ64: "0",
    });
    const highMkt = makeStubMarket({
      marketId: 6,
      instrumentKind: 1,
      symbol: "SOL-200-220",
      parametricStrikeQ64: "0",
    });
    const ctx = makeTxCtx([lowMkt, highMkt], 5);

    for (const mode of ["simplex-buckets", undefined] as const) {
      const ixs = await buildRangeStripBatchTx(ctx, {
        lowerMarketId: 5,
        upperMarketId: 6,
        lowerLimitYesBps: 4_200,
        upperLimitNoBps: 5_800,
        upperLimitYesBps: 3_600,
        lots: 10n,
        mode,
      });
      expect(ixs).toHaveLength(2);

      const leg1 = ixs[0]!;
      const leg2 = ixs[1]!;
      const v1 = new DataView(leg1.data.buffer, leg1.data.byteOffset, leg1.data.byteLength);
      const v2 = new DataView(leg2.data.buffer, leg2.data.byteOffset, leg2.data.byteLength);

      // Lower bucket: BUY YES (opcode 0x40, side=1, isNo=0)
      expect(leg1.keys[2]?.pubkey.toBase58()).toBe(lowMkt.pubkey);
      expect(leg1.data[0]).toBe(0x40);
      expect(leg1.data[1]).toBe(1);
      expect(leg1.data[2]).toBe(0);
      expect(v1.getUint16(3, true)).toBe(4_200);
      expect(v1.getBigUint64(5, true)).toBe(10n);

      // Upper bucket: BUY YES (opcode 0x40, side=1, isNo=0 — NOT BUY NO!)
      expect(leg2.keys[2]?.pubkey.toBase58()).toBe(highMkt.pubkey);
      expect(leg2.data[0]).toBe(0x40);
      expect(leg2.data[1]).toBe(1);
      expect(leg2.data[2]).toBe(0);
      expect(v2.getUint16(3, true)).toBe(3_600);
      expect(v2.getBigUint64(5, true)).toBe(10n);
    }
  });

  test("threshold mode (explicit or parametricStrikeQ64 > 0n) submits BUY YES on lower and BUY NO on upper", async () => {
    const lowMkt = makeStubMarket({
      marketId: 11,
      instrumentKind: 1,
      symbol: "SOL>=180",
      parametricStrikeQ64: (180_000_000n << 64n).toString(),
    });
    const highMkt = makeStubMarket({
      marketId: 12,
      instrumentKind: 1,
      symbol: "SOL>=200",
      parametricStrikeQ64: (200_000_000n << 64n).toString(),
    });
    const ctx = makeTxCtx([lowMkt, highMkt], 11);

    for (const mode of ["threshold", undefined] as const) {
      const ixs = await buildRangeStripBatchTx(ctx, {
        lowerMarketId: 11,
        upperMarketId: 12,
        lowerLimitYesBps: 6_100,
        upperLimitNoBps: 6_400,
        lots: 15n,
        mode,
      });
      expect(ixs).toHaveLength(2);

      const leg1 = ixs[0]!;
      const leg2 = ixs[1]!;
      const v1 = new DataView(leg1.data.buffer, leg1.data.byteOffset, leg1.data.byteLength);
      const v2 = new DataView(leg2.data.buffer, leg2.data.byteOffset, leg2.data.byteLength);

      // Lower strike: BUY YES (side=1, isNo=0)
      expect(leg1.keys[2]?.pubkey.toBase58()).toBe(lowMkt.pubkey);
      expect(leg1.data[0]).toBe(0x40);
      expect(leg1.data[1]).toBe(1);
      expect(leg1.data[2]).toBe(0);
      expect(v1.getUint16(3, true)).toBe(6_100);
      expect(v1.getBigUint64(5, true)).toBe(15n);

      // Upper strike: BUY NO (side=1, isNo=1)
      expect(leg2.keys[2]?.pubkey.toBase58()).toBe(highMkt.pubkey);
      expect(leg2.data[0]).toBe(0x40);
      expect(leg2.data[1]).toBe(1);
      expect(leg2.data[2]).toBe(1);
      expect(v2.getUint16(3, true)).toBe(6_400);
      expect(v2.getBigUint64(5, true)).toBe(15n);
    }
  });
});
