import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  MeridianV8Opcode,
  PROGRAM_ID,
  PROGRAM_ID_STR,
  deriveCompactSlabPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
} from "@meridian/sdk";
import {
  buildCreateMarketPlan,
  createDefaultDraft,
} from "../src/components/create/createPresets";
import {
  buildBatchUpdateMarketTxIx,
  buildCloseAccountRentTxIx,
  buildFinalizeDcrTxIx,
  buildLaunchMicroSlabTxIx,
  buildManageHyperSimplexLiquidityTxIx,
  buildRedeemHyperSimplexTxIx,
  createTxBuildContext,
} from "../src/engine/txBuilders";
import { CreateMarketStudio } from "../src/components/create/CreateMarketStudio";
import { PredictEventPage } from "../src/components/predict/PredictEventPage";
import { DepthRailProvider } from "../src/hooks/useDepthRail";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import type { GatewayApiClient } from "../src/engine/apiClient";

describe("Deep Audit Terminal Regressions (P1-5, P1-7)", () => {
  test("P1-7: createPresets.ts formula perp forwards exact parametricStrikeMicroUsdc for sub-$1 marks", () => {
    const base = createDefaultDraft("perps", [], 1_750_000_000);
    // SOL / BTC with scaleExp = 0 => valueUsd < $1 (~$0.002) -> triggers `needsFormulaMicroOverride`!
    const plan = buildCreateMarketPlan({
      draft: {
        ...base,
        marketType: "formula_perp",
        formulaOp: "ratio",
        formulaFeedAId: 6, // SOL
        formulaFeedBId: 1, // BTC
        formulaScaleExp: 0,
      },
      allocatedMarketIds: [0x8050],
      creatorPubkey: Keypair.generate().publicKey,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: [],
    });
    expect(plan.legs[0]!.parametricStrikeMicroUsdc).toBeGreaterThan(0n);
    expect(plan.legs[0]!.parametricStrikeMicroUsdc).toBeLessThan(1_000_000n);
  });

  test("P1-7 & P1-5: txBuilders fixes — subaccountId on 0x41, resolveExtraMarketPdas cross-subaccount, compact slab 0x23/0x07 routing, 0x34 LP, 0x49 globalConfig, 0x09 authorityAccount", () => {
    const owner = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const insuranceVault = Keypair.generate().publicKey;

    const stubMarkets: ExtendedMarketDto[] = [
      {
        marketId: 10,
        symbol: "SOL-PERP",
        instrumentKind: 1,
        riskGroupId: 0,
        resolutionKind: 2,
        marketStatus: 1,
        markPriceQ64: "0",
        indexPriceQ64: "0",
        openInterestLots: "0",
        expiryTsS: "0",
        ammLiquidityQ64: "0",
      } as unknown as ExtendedMarketDto,
      {
        marketId: 20,
        symbol: "BTC-PERP",
        instrumentKind: 1,
        riskGroupId: 1,
        resolutionKind: 2,
        marketStatus: 1,
        markPriceQ64: "0",
        indexPriceQ64: "0",
        openInterestLots: "0",
        expiryTsS: "0",
        ammLiquidityQ64: "0",
      } as unknown as ExtendedMarketDto,
    ];

    const ctx = createTxBuildContext({
      programIdStr: PROGRAM_ID_STR,
      traderPk: owner,
      subaccountId: 0,
      markets: stubMarkets,
      activeMarketId: 10,
      margin: {
        subaccountId: 0,
        perpPositions: [
          { marketId: 20, baseLots: "5", lockedBidLots: "0", lockedAskLots: "0" },
        ],
        outcomePositions: [],
      } as unknown as Parameters<typeof createTxBuildContext>[0]["margin"],
      allMargins: [],
      api: {} as unknown as GatewayApiClient,
      toWireTick: async () => 5000,
      ensureBaseGlobalTick: async () => 0,
    });

    // 1. `resolveExtraMarketPdas` with `subaccountIdOverride = 2` (NOT present in allMargins, margin is sub 0 holding mkt 20)
    //    MUST NOT prioritize sub 0's position (mkt 20) — at limit=1 it picks catalog mkt 10 instead of sub 0's mkt 20!
    const extrasSub0 = ctx.resolveExtraMarketPdas([], 1, 0);
    const extrasSub2 = ctx.resolveExtraMarketPdas([], 1, 2);
    const { address: mkt10 } = deriveMarketStatePda(10);
    const { address: mkt20 } = deriveMarketStatePda(20);
    expect(extrasSub0[0]!.equals(mkt20)).toBe(true);
    expect(extrasSub2[0]!.equals(mkt10)).toBe(true);

    // 2. `buildBatchUpdateMarketTxIx` honors explicit `subaccountId = 2` (NOT hardcoded 0!)
    const { address: expectedSub2 } = deriveMarginAccountPda(owner, 2);
    const batchIx = buildBatchUpdateMarketTxIx(ctx, {
      marketId: 1,
      subaccountId: 2,
      cancels: [],
      posts: [],
    });
    expect(batchIx.keys[4]!.pubkey.equals(expectedSub2)).toBe(true);

    // 3. `buildFinalizeDcrTxIx` with `isCompactSlab = true` routes to `insuranceVault` + `deriveCompactSlabPda`
    const { address: expectedCompactSlab } = deriveCompactSlabPda(777);
    const finCompactIx = buildFinalizeDcrTxIx(ctx, 777, undefined, {
      mode: 0,
      isCompactSlab: true,
      insuranceVaultStr: insuranceVault.toBase58(),
    });
    expect(finCompactIx.keys.some((k) => k.pubkey.equals(expectedCompactSlab))).toBe(true);
    expect(finCompactIx.keys.some((k) => k.pubkey.equals(insuranceVault))).toBe(true);

    // Non-compact micro defaults to standard `deriveOrderbookSlabPda`
    const { address: expectedStdSlab } = deriveOrderbookSlabPda(777);
    const finStdIx = buildFinalizeDcrTxIx(ctx, 777, undefined, {
      mode: 0,
      isCompactSlab: false,
      includeOrderbookSlab: true,
    });
    expect(finStdIx.keys.some((k) => k.pubkey.equals(expectedStdSlab))).toBe(true);

    // 4. `buildLaunchMicroSlabTxIx` routes standalone binary to 1-tx `0x07 CompactBinarySlab`
    //    and safely falls back to DCR (`resolutionKind = 2`) with non-zero SHA-256 spec hash when Pyth params are absent!
    const compactLaunchIx = buildLaunchMicroSlabTxIx(
      ctx,
      {
        marketId: 0x8090,
        symbol: "SOL-200-YES",
        pythLazerFeedId: 6,
        initMarkPriceUsd: 0.5,
        takerFeeBps: 15,
        makerRebateBps: 0,
        bondMicroUsdc: 100_000_000n,
        isBinaryStandalone: true,
        instrumentKind: 0,
        riskGroupId: 0,
        resolutionKind: 0,
        comparisonOp: 0,
        initMarkProbBps: 5_000,
        expiryTsS: BigInt(Math.floor(Date.now() / 1000) + 86_400),
        parametricStrikeMicroUsdc: 200_000_000n,
        resolutionSpecHash: new Uint8Array(32).fill(0x11),
      },
      0
    );
    expect(compactLaunchIx.data[0]).toBe(MeridianV8Opcode.InitCompactBinaryMarket);
    expect(compactLaunchIx.data[1 + 3]).toBe(1); // valid Pyth feed + strike -> Pyth (1)

    const compactDcrFallbackIx = buildLaunchMicroSlabTxIx(
      ctx,
      {
        marketId: 0x8091,
        symbol: "COMMUNITY-YES",
        pythLazerFeedId: 0,
        initMarkPriceUsd: 0.5,
        takerFeeBps: 15,
        makerRebateBps: 0,
        bondMicroUsdc: 0n,
        isBinaryStandalone: true,
        instrumentKind: 1,
      },
      0
    );
    expect(compactDcrFallbackIx.data[0]).toBe(MeridianV8Opcode.InitCompactBinaryMarket);
    expect(compactDcrFallbackIx.data[1 + 3]).toBe(2); // DCR fallback (never 6029-reverting Pyth with 0 feed/strike!)
    expect(compactDcrFallbackIx.data.subarray(1 + 64, 1 + 96).some((b) => b !== 0)).toBe(true);

    // 5. `buildManageHyperSimplexLiquidityTxIx` (`0x34`), `buildRedeemHyperSimplexTxIx` (`0x49` + globalConfig),
    //    `buildCloseAccountRentTxIx` (`0x09` + authorityAccount)
    const lpIx = buildManageHyperSimplexLiquidityTxIx(ctx, {
      eventId: 42,
      subaccountId: 0,
      isDeposit: true,
      shareAmount: 500_000_000n,
    });
    expect(lpIx.data[0]).toBe(MeridianV8Opcode.ManageHyperSimplexLiquidity);

    const redeemIx = buildRedeemHyperSimplexTxIx(ctx, 42, 0);
    expect(redeemIx.data[0]).toBe(MeridianV8Opcode.RedeemHyperSimplexPosition);
    expect(redeemIx.keys.length).toBeGreaterThanOrEqual(5);

    const closeIx = buildCloseAccountRentTxIx(ctx, {
      targetPda: new PublicKey(expectedCompactSlab),
      companionPda: new PublicKey(mkt10),
      authorityAccount: globalConfig,
      targetKind: 1,
      outcomeIdx: 0,
      marketId: 777,
      eventId: 0,
    });
    expect(closeIx.keys[4]!.pubkey.equals(globalConfig)).toBe(true);
  });

  test("P1-7 & NEW-P1-3: CreateMarketStudio SSR renders Hyper-Simplex 0x06 & Compact Binary 0x07 1-tx launch panel seeded >= 0x8001", () => {
    const studioProps = {
      open: true,
      onClose: () => {},
      markets: [],
      margin: null,
      connectedPubkey: Keypair.generate().publicKey.toBase58(),
      onLaunchMicroSlab: async () => {},
      onGetNextMarketId: async () => ({
        ok: true,
        startMarketId: 0x8042,
        count: 1,
        marketIds: [0x8042],
        simplexGroupId: 0x8042,
      }),
      onInitHyperSimplexMarket: async () => {},
      onInitCompactBinaryMarket: async () => {},
    };
    const html = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/create" },
        React.createElement(CreateMarketStudio, studioProps)
      )
    );
    expect(html).toContain("Multi-Outcome Market");
    expect(html).toContain("Binary Range");

    const deskHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/create" },
        React.createElement(
          DepthRailProvider,
          { value: "desk" },
          React.createElement(CreateMarketStudio, studioProps)
        )
      )
    );
    expect(deskHtml).toContain("Hyper-Simplex");
    expect(deskHtml).toContain("Compact Binary");
    // NEW-P1-3: Default 1-tx ID MUST be >= 0x8001 (32769), NOT 3601!
    expect(deskHtml).toContain('value="32769"');
    expect(deskHtml).not.toContain('value="3601"');
  });

  test("NEW-P2-5: PredictEventPage renders Sell YES / Sell NO (0x48) buttons & Max Slippage control alongside Buy YES / Buy NO", () => {
    const stubEvent = {
      marketId: 0x8010,
      symbol: "FED-CUT-YES",
      title: "Fed Rate Cut?",
      instrumentKind: 1, // INSTRUMENT_BINARY_OUTCOME
      riskGroupId: 0,
      resolutionKind: 2,
      marketStatus: 1,
      markPriceQ64: String((5_000n << 64n) / 10_000n),
      indexPriceQ64: String((5_000n << 64n) / 10_000n),
      openInterestLots: "0",
      expiryTsS: String(Math.floor(Date.now() / 1000) + 86_400),
      ammLiquidityQ64: "0",
      markProbabilityBps: 5_000,
    } as unknown as ExtendedMarketDto;

    const props = {
      slug: "fed-cut-yes",
      markets: [stubEvent],
      margin: null,
      dcr: null,
      juniorTailVault: null,
      activityEvents: [],
      recentFills: [],
      walletConnected: true,
      submitting: false,
      rebalancingSimplex: false,
      onSelectMarket: () => {},
      onSubmitOrder: async () => {},
      onSubmitAtomicPair: async () => {},
      onSubmitRange: async () => {},
      onRequestSimulate: async () => {},
      onRebalanceSimplex: async () => {},
      hyperMarkets: [
        {
          eventId: 7777,
          nOutcomes: 4,
          marketStatus: 1,
          resolutionKind: 2,
          takerFeeBps: 20,
          cachedProbBps: [2_500, 2_500, 2_500, 2_500],
          poolYesMicro: ["50000000", "50000000", "50000000", "50000000"],
          eliminatedMask: "0",
          bMicroQ64: String(50_000_000n << 64n),
          totalVolumeMicroUsdc: "0",
          expiryTsS: String(Math.floor(Date.now() / 1000) + 86_400),
        },
      ],
      onExecuteHyperSimplexTrade: async () => {},
      onRedeemHyperSimplex: async () => {},
      onManageHyperSimplexLp: async () => {},
    };

    const html = renderToStaticMarkup(
      React.createElement(Router, { ssrPath: "/predict/fed-cut-yes" }, React.createElement(PredictEventPage, props))
    );
    expect(html).toContain('data-testid="hyper-buy-yes-btn"');
    expect(html).toContain('data-testid="hyper-buy-no-btn"');
    expect(html).toContain('data-testid="hyper-sell-yes-btn"');
    expect(html).toContain('data-testid="hyper-sell-no-btn"');
    expect(html).toContain("Sell Yes");
    expect(html).toContain("Sell No");
    expect(html).not.toContain("0x48");
    expect(html).toContain("Max Slippage (bps)");

    const xrayHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict/fed-cut-yes" },
        React.createElement(PredictEventPage, { ...props, xrayMode: true })
      )
    );
    expect(xrayHtml).toContain("Sell YES (0x48)");
    expect(xrayHtml).toContain("Sell NO (0x48)");
    expect(xrayHtml).toContain("Max Slippage (bps)");
  });
});
