import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  EQ_OP_FUNDING_RATE_EMA,
  MICRO_FLAG_BOND_SLASHED,
  MICRO_FLAG_GRADUATED,
  MICRO_FLAG_ISOLATED,
  decodeMarketState,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import {
  MICRO_ACTION_CHECKPOINT,
  MICRO_ACTION_GRADUATE,
  MICRO_ACTION_ISO_DELEVERAGE,
  MeridianOpcode,
  buildLiquidatePartialSpanInstruction,
  buildManageMicroSlabInstruction,
} from "@meridian/sdk/instructions";
import { MeridianClient } from "@meridian/sdk/client";
import {
  DISC_MARKET_STATE,
  MARKET_STATE_SIZE,
  deriveMarginAccountPda,
  deriveMarketStatePda,
} from "@meridian/sdk/pda";
import {
  SpanLiquidator,
  evaluateMarginAccountSpanHealth,
  type SpanGlobalConfigInput,
  type SpanMarginAccountInput,
} from "../src/liquidator/span-liquidator";
import { planMicroSlabGraduationOrCheckpoint } from "../src/index";
import { KeeperGatewayTransport, type DecodedMarketBundle } from "../src/transport/gateway";
import type { KeeperMeshConfig } from "../src/config";

const ONE_Q64 = 1n << 64n;

function makeBaseMarket(overrides: Partial<MarketStateAccount> = {}): MarketStateAccount {
  const buf = new Uint8Array(MARKET_STATE_SIZE);
  new DataView(buf.buffer).setBigUint64(0, DISC_MARKET_STATE, true);
  const base = decodeMarketState(buf);
  return {
    ...base,
    marketId: 1,
    instrumentKind: 0,
    riskGroupId: 0,
    resolutionKind: 0,
    marketStatus: 1,
    pythLazerFeedId: 6,
    baseTakerFeeBps: 5,
    baseMakerRebateBps: -1,
    lotSizeMicroUsdc: 1_000_000n,
    tickSizeMicroUsdc: 10_000,
    indexPriceQ64: 185_000_000n * ONE_Q64,
    markPriceQ64: 185_000_000n * ONE_Q64,
    emaPrice300sQ64: 185_000_000n * ONE_Q64,
    dEffMicroUsdc: 100_000_000_000n,
    dRawLastMicroUsdc: 100_000_000_000n,
    dEffLastTsS: 1_700_000_000n,
    lastLazerTsUs: 1_700_000_000_000_000n,
    ...overrides,
  };
}

const BASE_GLOBAL: SpanGlobalConfigInput = {
  groupSpotPriceMicro: [185_000_000n, 90_000_000_000n, 10_000_000n],
  groupMaintRadiusBps: [500, 500, 500],
  groupInitRadiusBps: [1000, 1000, 1000],
  jitoRateBps: 11_000,
  solMaintWeightBps: 9_000,
  solInitWeightBps: 8_500,
  jitosolMaintWeightBps: 8_800,
  jitosolInitWeightBps: 8_200,
};

describe("Gate 5 Keeper-Mesh Parity: #6B Funding Perp & #7 Micro-Slab", () => {
  test("EQ_OP_FUNDING_RATE_EMA = 5 applies exact DV01 par-floor 25% IM / 15% MM margin", () => {
    const fundMkt = makeBaseMarket({
      marketId: 40,
      riskGroupId: 0,
      markPriceQ64: 120_000_000n * ONE_Q64,
      indexPriceQ64: 100_000_000_000n * ONE_Q64,
      isEquationMarket: true,
      eqOp: EQ_OP_FUNDING_RATE_EMA,
      eqFeedBId: 100, // par = $100
      eqLinkedEventMktId: 1,
      eqScaleExp: 0,
      isFundingRateEmaEquation: true,
      fundingParUsd: 100,
      fundingParMicroUsdc: 100_000_000n,
      fundingUnit100PctMicroUsdc: 100_000_000n,
      fundingSourceMarketId: 1,
      fundingDGateMicroUsdc: 100_000_000_000n,
    });

    const margin: SpanMarginAccountInput = {
      marginPubkey: Keypair.generate().publicKey.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: 1_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 40,
          riskGroupId: 0,
          baseLots: -10n, // short 10 lots @ $120 mark (par=$100 -> ref=$120)
          quoteEntryMicroUsdc: 1_200_000_000n,
          cachedMarkPriceMicroUsdc: 120_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };

    const mmEval = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      margin,
      1_700_000_010n,
      true,
      undefined,
      new Map([[40, fundMkt]]),
    );
    const imEval = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      margin,
      1_700_000_010n,
      false,
      undefined,
      new Map([[40, fundMkt]]),
    );
    // 10 lots * $120 * 15% MM = $180; 10 lots * $120 * 25% IM = $300
    expect(mmEval.totalMaintReqMicro).toBe(180_000_000n);
    expect(imEval.totalMaintReqMicro).toBe(300_000_000n);
  });

  test("Micro-Slab 0x20 liquidation plan sets isMicroSlab=true and omits BackstopMlpVault", () => {
    const microMkt = makeBaseMarket({
      marketId: 0x8001,
      riskGroupId: 2,
      markPriceQ64: 6_000_000n * ONE_Q64,
      indexPriceQ64: 6_000_000n * ONE_Q64,
      microSlabModeFlags: MICRO_FLAG_ISOLATED,
      isMicroSlab: true,
      isMicroSlabIsolated: true,
    });

    const liqMarginPk = Keypair.generate().publicKey;
    const victimMargin: SpanMarginAccountInput = {
      marginPubkey: Keypair.generate().publicKey.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: 500_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 0x8001,
          riskGroupId: 2,
          baseLots: 200n,
          quoteEntryMicroUsdc: -2_000_000_000n, // bought 200 @ $10, now $6 -> -$800 uPnL on $500 equity
          cachedMarkPriceMicroUsdc: 6_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };

    const liquidator = new SpanLiquidator();
    const plans = liquidator.planUnderwaterLiquidations(
      BASE_GLOBAL,
      [victimMargin],
      1_700_000_010n,
      new Map([[2, 0x8001]]),
      undefined,
      new Map([[0x8001, microMkt]]),
    );
    expect(plans.length).toBe(1);
    expect(plans[0]!.targetMarketId).toBe(0x8001);
    expect(plans[0]!.isMicroSlab).toBe(true);
    expect(plans[0]!.needsJuniorTailVault).toBe(false);

    // Wire instruction omits BackstopMlpVault so extraMarkets start at index 6!
    const extraPk = deriveMarketStatePda(1).address;
    const ix = buildLiquidatePartialSpanInstruction(
      {
        liquidator: Keypair.generate().publicKey,
        globalConfig: Keypair.generate().publicKey,
        marketState: deriveMarketStatePda(0x8001).address,
        orderbookSlab: Keypair.generate().publicKey,
        liquidateeMargin: new PublicKey(victimMargin.marginPubkey),
        liquidatorMargin: liqMarginPk,
        backstopMlpVault: undefined,
        extraMarkets: [extraPk],
      },
      { targetGroup: 2, maxLots: plans[0]!.maxLots },
    );
    expect(ix.keys.length).toBe(7);
    expect(ix.keys[6]!.pubkey.toBase58()).toBe(extraPk.toBase58());
    expect(ix.keys[6]!.isWritable).toBe(false);
  });

  test("planMicroSlabGraduationOrCheckpoint plans 0x47 CHECKPOINT (3) and GRADUATE (0)", () => {
    const nowTsS = 1_700_005_000n;
    const ckptState = makeBaseMarket({
      marketId: 0x8001,
      riskGroupId: 2,
      dEffLastTsS: nowTsS - 30n,
      microSlabModeFlags: MICRO_FLAG_ISOLATED,
      isMicroSlab: true,
      isMicroSlabIsolated: true,
    });
    const gradState = makeBaseMarket({
      marketId: 0x8002,
      riskGroupId: 2,
      lastLazerTsUs: (nowTsS - 10n) * 1_000_000n,
      dEffLastTsS: nowTsS - 10n,
      microSlabModeFlags: MICRO_FLAG_ISOLATED,
      isMicroSlab: true,
      isMicroSlabIsolated: true,
    });

    const bundles = [
      {
        dto: {
          marketId: 0x8001,
          microSlab: {
            isolated: true,
            graduated: false,
            windDown: false,
            bondMicroUsdc: "500000000",
            creatorFeeAccruedMicro: "1000000",
            cumRealFeesMicro: "5000000",
            isoPoolMicro: "0",
            uncoveredLossMicro: "0",
            gradCkptCount: 12,
            gradMinCkpts: 73,
            gradLastCkptTsS: Number(nowTsS - 4_000n),
            minDepthKusd: 85,
            flags: MICRO_FLAG_ISOLATED,
          },
        },
        state: ckptState,
      },
      {
        dto: {
          marketId: 0x8002,
          microSlab: {
            isolated: true,
            graduated: false,
            windDown: false,
            bondMicroUsdc: "500000000",
            creatorFeeAccruedMicro: "500000000",
            cumRealFeesMicro: "2600000000",
            isoPoolMicro: "0",
            uncoveredLossMicro: "0",
            gradCkptCount: 73,
            gradMinCkpts: 73,
            gradLastCkptTsS: Number(nowTsS - 100n),
            minDepthKusd: 120,
            flags: MICRO_FLAG_ISOLATED,
          },
        },
        state: gradState,
      },
    ] as unknown as DecodedMarketBundle[];

    const actions = planMicroSlabGraduationOrCheckpoint(bundles, nowTsS);
    expect(actions.length).toBe(2);
    expect(actions[0]!.marketId).toBe(0x8001);
    expect(actions[0]!.action).toBe(MICRO_ACTION_CHECKPOINT);
    expect(actions[1]!.marketId).toBe(0x8002);
    expect(actions[1]!.action).toBe(MICRO_ACTION_GRADUATE);

    const ckptIx = buildManageMicroSlabInstruction(
      {
        signer: Keypair.generate().publicKey,
        globalConfig: Keypair.generate().publicKey,
        marketState: deriveMarketStatePda(0x8001).address,
        orderbookSlab: Keypair.generate().publicKey,
      },
      { action: MICRO_ACTION_CHECKPOINT, amountMicroUsdc: 0n },
    );
    expect(ckptIx.data.length).toBe(17);
    expect(ckptIx.data[0]).toBe(MeridianOpcode.ManageMicroSlab);
    expect(ckptIx.data[1]).toBe(MICRO_ACTION_CHECKPOINT);
  });

  test("Graduated Micro-Slab retains 20% IM / 10% MM floor, subtracts pending funding, clamps paper profit, and rejects BOND_SLASHED graduation", () => {
    const nowTsS = 1_700_005_000n;
    const gradMkt = makeBaseMarket({
      marketId: 0x8003,
      riskGroupId: 2,
      markPriceQ64: 12_000_000n * ONE_Q64, // $12
      indexPriceQ64: 12_000_000n * ONE_Q64,
      cumFundingLongQ64: 500_000n * ONE_Q64, // $0.50/lot owed by longs
      microSlabModeFlags: MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED,
      isMicroSlab: true,
      isMicroSlabIsolated: false,
      isMicroSlabGraduated: true,
    });

    // 1. Graduated micro-slab long 100 lots @ $10 entry -> +$200 gross uPnL, -$50 pending funding = +$150 net (clamped to $0 paper profit!)
    //    AND standalone req MUST be 20% IM ($240) / 10% MM ($120), NOT 5% ($60)!
    const marginProfit: SpanMarginAccountInput = {
      marginPubkey: Keypair.generate().publicKey.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: 500_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          isContingentSlot: true,
          marketId: 0x8003,
          riskGroupId: 2,
          baseLots: 100n,
          quoteEntryMicroUsdc: -1_000_000_000n,
          cachedMarkPriceMicroUsdc: 12_000_000n,
          lastCumFundingQ64: 0n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const mmGrad = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      marginProfit,
      nowTsS,
      true,
      undefined,
      new Map([[0x8003, gradMkt]]),
    );
    const imGrad = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      marginProfit,
      nowTsS,
      false,
      undefined,
      new Map([[0x8003, gradMkt]]),
    );
    expect(mmGrad.totalMaintReqMicro).toBe(120_000_000n); // 100 * $12 * 10%
    expect(imGrad.totalMaintReqMicro).toBe(240_000_000n); // 100 * $12 * 20%
    expect(mmGrad.equityMicro).toBe(500_000_000n); // Paper profit excluded!

    // 2. Underwater micro-slab long with pending funding: losing -$200 uPnL AND -$50 pending funding -> equity = $500 - $250 = $250
    const marginLoss: SpanMarginAccountInput = {
      ...marginProfit,
      perpPositions: [
        {
          ...marginProfit.perpPositions[0]!,
          quoteEntryMicroUsdc: -1_400_000_000n, // bought @ $14, now $12 -> -$200 uPnL - $50 funding = -$250
        },
      ],
    };
    const mmLoss = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      marginLoss,
      nowTsS,
      true,
      undefined,
      new Map([[0x8003, gradMkt]]),
    );
    expect(mmLoss.equityMicro).toBe(250_000_000n); // Proves pending funding was subtracted on micro-slab even with isContingentSlot=true!

    // 3. planMicroSlabGraduationOrCheckpoint rejects GRADUATE when BOND_SLASHED or stale oracle or anomaly cooldown
    const slashedBundle = {
      dto: {
        marketId: 0x8004,
        microSlab: {
          isolated: true,
          graduated: false,
          windDown: false,
          bondMicroUsdc: "200000000",
          creatorFeeAccruedMicro: "0",
          cumRealFeesMicro: "3000000000",
          isoPoolMicro: "0",
          uncoveredLossMicro: "0",
          gradCkptCount: 73,
          gradMinCkpts: 73,
          gradLastCkptTsS: Number(nowTsS - 100n),
          minDepthKusd: 100,
          flags: MICRO_FLAG_ISOLATED | MICRO_FLAG_BOND_SLASHED,
        },
      },
      state: makeBaseMarket({
        marketId: 0x8004,
        riskGroupId: 2,
        lastLazerTsUs: nowTsS * 1_000_000n,
        dEffLastTsS: nowTsS - 10n,
        microSlabModeFlags: MICRO_FLAG_ISOLATED,
        isMicroSlab: true,
        isMicroSlabIsolated: true,
      }),
    } as unknown as DecodedMarketBundle;
    expect(planMicroSlabGraduationOrCheckpoint([slashedBundle], nowTsS)).toEqual([]);
  });

  test("Gate 5c Surgical Seal: P1-4 micro-slab anomaly cooldown, P1-6 per-market liquidator subaccount & 0x47 Action 5, P1-7 MM < IM (init=1000, maint=850)", async () => {
    const nowTsS = 1_700_000_010n;

    // 1. `[G5-P1-7]`: `#6B` EQ_OP_FUNDING_RATE_EMA = 5 with init=1000, maint=850 proves MM ($204) < IM ($300)!
    const highMaintGlobal: SpanGlobalConfigInput = {
      ...BASE_GLOBAL,
      groupMaintRadiusBps: [850, 500, 500],
      groupInitRadiusBps: [1_000, 1_000, 1_000],
    };
    const fundMkt = makeBaseMarket({
      marketId: 40,
      riskGroupId: 0,
      markPriceQ64: 120_000_000n * ONE_Q64,
      indexPriceQ64: 100_000_000_000n * ONE_Q64,
      isEquationMarket: true,
      eqOp: EQ_OP_FUNDING_RATE_EMA,
      eqFeedBId: 100,
      eqLinkedEventMktId: 1,
      eqScaleExp: 0,
      isFundingRateEmaEquation: true,
      fundingParUsd: 100,
      fundingParMicroUsdc: 100_000_000n,
      fundingUnit100PctMicroUsdc: 100_000_000n,
      fundingSourceMarketId: 1,
    });
    const fundMargin: SpanMarginAccountInput = {
      marginPubkey: Keypair.generate().publicKey.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: 1_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 40,
          riskGroupId: 0,
          baseLots: -10n,
          quoteEntryMicroUsdc: 1_200_000_000n,
          cachedMarkPriceMicroUsdc: 120_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const mm850 = evaluateMarginAccountSpanHealth(
      highMaintGlobal,
      fundMargin,
      nowTsS,
      true,
      undefined,
      new Map([[40, fundMkt]]),
    );
    const im1000 = evaluateMarginAccountSpanHealth(
      highMaintGlobal,
      fundMargin,
      nowTsS,
      false,
      undefined,
      new Map([[40, fundMkt]]),
    );
    expect(mm850.totalMaintReqMicro).toBe(204_000_000n);
    expect(im1000.totalMaintReqMicro).toBe(300_000_000n);
    expect(mm850.totalMaintReqMicro < im1000.totalMaintReqMicro).toBe(true);

    // 2. `[G5-P1-4]`: Winning micro-slab trader during active 600s anomaly cooldown is NEVER double-deducted!
    const coolingMicroMkt = makeBaseMarket({
      marketId: 0x8010,
      riskGroupId: 2,
      markPriceQ64: 200_000_000n * ONE_Q64,
      indexPriceQ64: 200_000_000n * ONE_Q64,
      lastLazerTsUs: 1_700_000_000_000_000n,
      anomalyCooldownRemS: 600,
      microSlabModeFlags: MICRO_FLAG_ISOLATED,
      isMicroSlab: true,
      isMicroSlabIsolated: true,
    });
    const winningMicro: SpanMarginAccountInput = {
      marginPubkey: Keypair.generate().publicKey.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: 1_000_000_000n,
      solLamports: 0n,
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 0x8010,
          riskGroupId: 2,
          baseLots: 100n,
          quoteEntryMicroUsdc: -10_000_000_000n, // +$10,000 uPnL at $200 mark!
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const imMicroCool = evaluateMarginAccountSpanHealth(
      BASE_GLOBAL,
      winningMicro,
      nowTsS,
      false,
      undefined,
      new Map([[0x8010, coolingMicroMkt]]),
    );
    expect(imMicroCool.unwarmedAnomalyProfitMicro).toBe(0n);
    expect(imMicroCool.equityMicro).toBe(1_000_000_000n);

    // 3. `[G5-P1-6]`: Pre-grad micro-slab `0x20` liquidation MUST use dedicated per-market subaccount
    //    `deriveMarginAccountPda(liquidatorOwner, marketId)` (NEVER shared Core `liquidatorMarginPubkey`),
    //    while graduated micro-slab reuses shared Core `liquidatorMarginPubkey`; AND `submitMicroSlabIsoDeleverage`
    //    emits exact 17B `0x47 Action 5` instruction!
    const liqOwner = Keypair.generate();
    const keeperAuth = Keypair.generate();
    const sharedCoreLiqMargin = deriveMarginAccountPda(liqOwner.publicKey, 0).address;
    const expectedIsoLiqMargin = deriveMarginAccountPda(liqOwner.publicKey, 0x8010).address;
    const sentIxs: Array<{ accounts: string[]; dataHex: string }> = [];

    const mockClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:0",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/margin/")) {
          return new Response(JSON.stringify({ perpPositions: [], outcomePositions: [] }), {
            status: 200,
          });
        }
        if (url.endsWith("/api/tx")) {
          const body = JSON.parse(String(init?.body)) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }>; dataHex: string }>;
          };
          const ix0 = body.instructions[0]!;
          sentIxs.push({
            accounts: ix0.accounts.map((a) => a.pubkey),
            dataHex: ix0.dataHex,
          });
          return new Response(JSON.stringify({ ok: true, slot: 77, signature: "g5c-keeper-sig" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });

    const transport = new KeeperGatewayTransport(
      { gatewayUrl: "http://127.0.0.1:0" } as KeeperMeshConfig,
      mockClient,
    );
    transport.setKeeperAuthority(keeperAuth.publicKey);
    transport.setLiquidatorAccount(liqOwner.publicKey, sharedCoreLiqMargin);
    transport.setRpcSigners([liqOwner, keeperAuth]);

    const victimPk = Keypair.generate().publicKey;
    const profitPk = Keypair.generate().publicKey;

    // Pre-grad isolated micro-slab plan -> dedicated subaccount PDA (index 5 in 0x20 accounts!)
    await transport.submitPartialLiquidation({
      action: "span-partial",
      liquidateeMarginPubkey: victimPk.toBase58(),
      targetGroup: 2,
      targetMarketId: 0x8010,
      healthBeforeBps: 5_000,
      sliceBps: 5_000,
      maxLots: 10n,
      ixData: new Uint8Array([0x20]),
      isMicroSlab: true,
      isMicroSlabIsolated: true,
    });
    expect(sentIxs[0]!.accounts[5]).toBe(expectedIsoLiqMargin.toBase58());
    expect(sentIxs[0]!.accounts[5]).not.toBe(sharedCoreLiqMargin.toBase58());

    // Graduated micro-slab plan -> shared Core liquidatorMarginPubkey
    await transport.submitPartialLiquidation({
      action: "span-partial",
      liquidateeMarginPubkey: victimPk.toBase58(),
      targetGroup: 2,
      targetMarketId: 0x8010,
      healthBeforeBps: 5_000,
      sliceBps: 5_000,
      maxLots: 10n,
      ixData: new Uint8Array([0x20]),
      isMicroSlab: true,
      isMicroSlabIsolated: false,
    });
    expect(sentIxs[1]!.accounts[5]).toBe(sharedCoreLiqMargin.toBase58());

    // `submitMicroSlabIsoDeleverage` -> 0x47 Action 5 (`17 B` wire, primary=underwater, victim=profitable)
    await transport.submitMicroSlabIsoDeleverage({
      marketId: 0x8010,
      underwaterMargin: victimPk,
      victimMargin: profitPk,
      maxCloseLots: 25n,
    });
    expect(sentIxs[2]!.dataHex.length).toBe(34); // 17 bytes
    expect(Number.parseInt(sentIxs[2]!.dataHex.slice(0, 2), 16)).toBe(MeridianOpcode.ManageMicroSlab);
    expect(Number.parseInt(sentIxs[2]!.dataHex.slice(2, 4), 16)).toBe(MICRO_ACTION_ISO_DELEVERAGE);
    expect(sentIxs[2]!.accounts[4]).toBe(victimPk.toBase58());
    expect(sentIxs[2]!.accounts[5]).toBe(profitPk.toBase58());

    // 4. `[G5-P1-5]` + `[G5-P1-6]`: `submitSimplexRebalance` MUST auto-resolve active graduated micro-slab
    //    `extraMarkets` on shared Core `liquidatorMarginPubkey` (excluding Simplex leg markets) so Loop E is never locked out!
    const gradMicroPda = deriveMarketStatePda(0x8010, mockClient.programId).address;
    const simplexClient = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:0",
      fetchFn: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/margin/")) {
          return new Response(
            JSON.stringify({
              perpPositions: [
                { marketId: 0x8010, baseLots: "5", lockedBidLots: "0", lockedAskLots: "0" },
              ],
              outcomePositions: [
                { marketId: 60, yesLots: "2", noLots: "0", lockedOrderLots: "0" },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.endsWith("/api/tx")) {
          const body = JSON.parse(String(init?.body)) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }>; dataHex: string }>;
          };
          const ix0 = body.instructions[0]!;
          sentIxs.push({
            accounts: ix0.accounts.map((a) => a.pubkey),
            dataHex: ix0.dataHex,
          });
          return new Response(JSON.stringify({ ok: true, slot: 78, signature: "g5c-sx-sig" }), {
            status: 200,
          });
        }
        return new Response("{}", { status: 404 });
      }) as typeof fetch,
    });
    const sxTransport = new KeeperGatewayTransport(
      { gatewayUrl: "http://127.0.0.1:0" } as KeeperMeshConfig,
      simplexClient,
    );
    sxTransport.setKeeperAuthority(keeperAuth.publicKey);
    sxTransport.setLiquidatorAccount(liqOwner.publicKey, sharedCoreLiqMargin);
    sxTransport.setRpcSigners([liqOwner, keeperAuth]);
    await sxTransport.submitSimplexRebalance({
      simplexGroupId: 7,
      nOutcomes: 2,
      anchorMarketId: 60,
      marketIds: [60, 61],
      direction: "MINT_SELL",
      qLots: 10n,
      expectedSurplusMicroUsdc: 500_000n,
      minSurplusMicroUsdc: 100_000n,
      sumProbBps: 11_000,
      ixData: new Uint8Array(21),
    });
    // Accounts: [0:keeper, 1:global, 2:keeperMargin, 3:mkt60, 4:mkt61, 5:gradMicro(0x8010)] (mkt60 deduped!)
    expect(sentIxs[3]!.accounts.length).toBe(6);
    expect(sentIxs[3]!.accounts[5]).toBe(gradMicroPda.toBase58());

    // 5. `[G5-P1-6]`: `deficit-sweep` on a healthy SOL-backed account holding a GRADUATED micro-slab
    //    MUST set `isMicroSlab: true, isMicroSlabIsolated: false` so it routes to shared Core `liquidatorMarginPubkey`!
    const gradMicroMkt = makeBaseMarket({
      marketId: 0x8010,
      riskGroupId: 2,
      markPriceQ64: 200_000_000n * ONE_Q64,
      indexPriceQ64: 200_000_000n * ONE_Q64,
      microSlabModeFlags: MICRO_FLAG_ISOLATED | MICRO_FLAG_GRADUATED,
      isMicroSlab: true,
      isMicroSlabIsolated: false,
      isMicroSlabGraduated: true,
    });
    const deficitGradAccount: SpanMarginAccountInput = {
      marginPubkey: victimPk.toBase58(),
      ownerPubkey: Keypair.generate().publicKey.toBase58(),
      usdcBalanceMicro: -10_000_000n, // -$10 realized USDC deficit
      solLamports: 10_000_000_000n, // 10 SOL (~$2,000 collateral -> healthy!)
      jitosolLamports: 0n,
      perpPositions: [
        {
          isActive: true,
          marketId: 0x8010,
          riskGroupId: 2,
          baseLots: 1n,
          quoteEntryMicroUsdc: -200_000_000n,
          cachedMarkPriceMicroUsdc: 200_000_000n,
          oiMultInitBps: 10_000,
          oiMultMaintBps: 10_000,
        },
      ],
      outcomePositions: [],
    };
    const sweepLiq = new SpanLiquidator();
    const sweepPlans = sweepLiq.planUnderwaterLiquidations(
      BASE_GLOBAL,
      [deficitGradAccount],
      nowTsS,
      new Map([[0, 1], [1, 2], [2, 0x8010]]),
      new Map([[0x8010, 200_000_000n]]),
      new Map([[0x8010, gradMicroMkt]]),
    );
    expect(sweepPlans.length).toBe(1);
    expect(sweepPlans[0]!.action).toBe("deficit-sweep");
    expect(sweepPlans[0]!.isMicroSlab).toBe(true);
    expect(sweepPlans[0]!.isMicroSlabIsolated).toBe(false);
    expect(transport.resolveLiquidatorMarginPubkey(sweepPlans[0]!).toBase58()).toBe(
      sharedCoreLiqMargin.toBase58(),
    );
  });
});
