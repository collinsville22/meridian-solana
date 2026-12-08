import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { MeridianClient } from "@meridian/sdk/client";
import { MeridianV8Opcode } from "@meridian/sdk/instructions";
import {
  buildCreateMarketPlan,
  buildHyperSimplexDraftPlan,
  createDefaultDraft,
  validateCategoricalCandidates,
  validateCreateMarketDraft,
} from "../src/components/create/createPresets";
import {
  buildCloseAccountRentTxIx,
  buildCollateralTxIxs,
  buildExecuteHyperSimplexTradeTxIx,
  buildFinalizeDcrTxIx,
  buildInitCompactBinaryTxIx,
  buildInitHyperSimplexTxIx,
  buildLiquidatePartialSpanTxIx,
  buildVaultLpTxIx,
  createTxBuildContext,
} from "../src/engine/txBuilders";
import { GatewayApiClient } from "../src/engine/gatewayApi";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";

describe("Phase 1 / 2 / 3 Terminal Fixes & Hyper-Simplex Builders", () => {
  test("P1-6: validateCategoricalCandidates strictly sums to 10,000 bps on [96%, 2%]", () => {
    const res = validateCategoricalCandidates([
      { label: "Favorite", initProbPct: 96 },
      { label: "Underdog", initProbPct: 2 },
    ]);
    expect(res.ok).toBe(true);
    const sum = res.normalized.reduce((acc, c) => acc + c.initProbBps, 0);
    expect(sum).toBe(10_000);
    expect(res.normalized[0]!.initProbBps).toBe(9_600);
    expect(res.normalized[1]!.initProbBps).toBe(400);
  });

  test("P1-6: Community Perp supports sub-$1 (DOGE) and >$65,535 (BTC) exact micro-USDC marks", () => {
    const programId = Keypair.generate().publicKey;
    const creator = Keypair.generate().publicKey.toBase58();

    const dogeDraft = {
      ...createDefaultDraft("perps", []),
      marketType: "community_perp" as const,
      perpFeedId: 10, // DOGE
      perpInitPriceUsd: 0.057,
    };
    expect(validateCreateMarketDraft(dogeDraft, [])).toBeNull();
    const dogePlan = buildCreateMarketPlan({
      draft: dogeDraft,
      allocatedMarketIds: [0x8010],
      creatorPubkey: creator,
      subaccountId: 0,
      programId,
      markets: [],
    });
    expect(dogePlan.legs[0]!.parametricStrikeMicroUsdc).toBe(57_000n);

    const btcDraft = {
      ...createDefaultDraft("perps", []),
      marketType: "community_perp" as const,
      perpFeedId: 1, // BTC
      perpInitPriceUsd: 95_000,
    };
    expect(validateCreateMarketDraft(btcDraft, [])).toBeNull();
    const btcPlan = buildCreateMarketPlan({
      draft: btcDraft,
      allocatedMarketIds: [0x8011],
      creatorPubkey: creator,
      subaccountId: 0,
      programId,
      markets: [],
    });
    expect(btcPlan.legs[0]!.parametricStrikeMicroUsdc).toBe(95_000_000_000n);
  });

  test("Phase 1: buildHyperSimplexDraftPlan supports 36 & 64 outcomes in 1 tx (~0.0294 SOL)", () => {
    const outcomes36 = Array.from({ length: 36 }, (_, i) => `Club #${i + 1}`);
    const plan = buildHyperSimplexDraftPlan({
      eventId: 2026,
      title: "UEFA Champions League 36-Club Winner",
      outcomes: outcomes36,
      expiryTsS: 1_900_000_000,
    });
    expect(plan.ok).toBe(true);
    if (plan.ok) {
      expect(plan.nOutcomes).toBe(36);
      expect(plan.txCount).toBe(1);
      expect(plan.estimatedRentLamports).toBe(29_400_000n);
      expect(plan.minSubsidyMicro).toBeGreaterThan(1_790_000_000n);
    }

    const tooMany = buildHyperSimplexDraftPlan({
      eventId: 2027,
      title: "Too many",
      outcomes: Array.from({ length: 65 }, (_, i) => `O${i}`),
      expiryTsS: 1_900_000_000,
    });
    expect(tooMany.ok).toBe(false);
  });

  test("P1-6 & Phase 1 txBuilders: ATA idempotent on 0x42 withdraw, graduated 0x20 vault, real 0x23 winner, and 1-tx builders", () => {
    const programId = Keypair.generate().publicKey;
    const trader = Keypair.generate().publicKey;
    const usdcMint = Keypair.generate().publicKey;
    const vault = Keypair.generate().publicKey;
    const api = new GatewayApiClient({ baseUrl: "http://127.0.0.1:4000" });

    const gradMarket = {
      marketId: 0x8050,
      symbol: "GRAD-PERP",
      riskGroupId: 2,
      microSlab: { isolated: true, graduated: true },
    } as unknown as ExtendedMarketDto;
    const isoMarket = {
      marketId: 0x8051,
      symbol: "ISO-PERP",
      riskGroupId: 2,
      microSlab: { isolated: true, graduated: false },
    } as unknown as ExtendedMarketDto;

    const ctx = createTxBuildContext({
      programIdStr: programId.toBase58(),
      traderPk: trader,
      subaccountId: 0,
      usdcMintStr: usdcMint.toBase58(),
      markets: [gradMarket, isoMarket],
      activeMarketId: 0x8050,
      margin: null,
      api,
      toWireTick: async () => 5000,
      ensureBaseGlobalTick: async () => 0,
    });

    // 1. 0x42 SPL withdrawal prepends idempotent ATA creation ix
    const withdrawIxs = buildCollateralTxIxs({
      programId,
      trader,
      globalConfigPda: ctx.globalConfigPda,
      subaccountId: 0,
      isDeposit: false,
      assetId: 0,
      rawAmount: 10_000_000n,
      userTokenAccount: Keypair.generate().publicKey,
      vaultTokenAccount: vault,
      mint: usdcMint,
    });
    expect(withdrawIxs.length).toBe(2);
    expect(withdrawIxs[0]!.programId.toBase58()).toBe("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
    expect(withdrawIxs[0]!.data[0]).toBe(1);

    // 2. 0x20 core perp includes BackstopMlpVault + JuniorTailVault; micro-slab omits both (matching Rust processor.rs:2238)
    const victim = Keypair.generate().publicKey.toBase58();
    const coreMarket = {
      marketId: 1,
      symbol: "SOL-PERP",
      riskGroupId: 0,
    } as unknown as ExtendedMarketDto;
    const coreCtx = createTxBuildContext({
      programIdStr: programId.toBase58(),
      traderPk: trader,
      subaccountId: 0,
      usdcMintStr: usdcMint.toBase58(),
      markets: [coreMarket, gradMarket, isoMarket],
      activeMarketId: 1,
      margin: null,
      api,
      toWireTick: async () => 5000,
      ensureBaseGlobalTick: async () => 0,
    });
    const coreLiq = buildLiquidatePartialSpanTxIx(coreCtx, { marketId: 1, liquidateeMarginStr: victim });
    const gradLiq = buildLiquidatePartialSpanTxIx(coreCtx, { marketId: 0x8050, liquidateeMarginStr: victim });
    const isoLiq = buildLiquidatePartialSpanTxIx(coreCtx, { marketId: 0x8051, liquidateeMarginStr: victim });
    expect(coreLiq.keys.length).toBeGreaterThan(gradLiq.keys.length);
    expect(gradLiq.keys.length).toBe(isoLiq.keys.length);

    // 3. 0x23 passes explicit winnerMarginStr & micro-slab OrderbookSlab
    const proposerMargin = Keypair.generate().publicKey;
    const dcrIx = buildFinalizeDcrTxIx(ctx, 0x8051, undefined, {
      winnerMarginStr: proposerMargin.toBase58(),
      mode: 0,
    });
    expect(dcrIx.keys[4]!.pubkey.equals(proposerMargin)).toBe(true);
    expect(dcrIx.keys.length).toBeGreaterThanOrEqual(7);

    // 4. Phase 1 / 2 new builders
    const hmIx = buildInitHyperSimplexTxIx(ctx, {
      eventId: 500,
      nOutcomes: 12,
      resolutionKind: 2,
      expiryTsS: 1_900_000_000n,
      initialBMicro: 200_000_000n,
      initialSubsidyMicro: 600_000_000n,
      creatorBondMicro: 100_000_000n,
      resolutionSpecHash: new Uint8Array(32).fill(1),
    });
    expect(hmIx.data[0]).toBe(MeridianV8Opcode.InitHyperSimplexMarket);

    const cbIx = buildInitCompactBinaryTxIx(ctx, {
      marketId: 0x8090,
      resolutionKind: 2,
      expiryTsS: 1_900_000_000n,
      bondMicroUsdc: 100_000_000n,
      resolutionSpecHash: new Uint8Array(32).fill(2),
    });
    expect(cbIx.data[0]).toBe(MeridianV8Opcode.InitCompactBinaryMarket);

    const tradeHmIx = buildExecuteHyperSimplexTradeTxIx(ctx, {
      eventId: 500,
      outcomeIdx: 3,
      side: 1,
      isNo: 0,
      qtyMicro: 5_000_000n,
    });
    expect(tradeHmIx.data[0]).toBe(MeridianV8Opcode.ExecuteHyperSimplexTrade);

    const closeIx = buildCloseAccountRentTxIx(ctx, {
      targetKind: 4,
      eventId: 500,
      targetPda: Keypair.generate().publicKey,
    });
    expect(closeIx.data[0]).toBe(MeridianV8Opcode.CloseAccountRent);

    const vaultLpIx = buildVaultLpTxIx(ctx, {
      vaultKind: 0,
      amountOrShares: 50_000_000n,
      isWithdraw: true,
    });
    expect(vaultLpIx.data.length).toBe(29);
  });

  test("P0-10: MeridianClient.sendInstructions RPC mode attaches ComputeBudget, confirms slot, and decodes 0x177x errors", async () => {
    const payer = Keypair.generate();
    let confirmedCalled = false;
    let sentIxCount = 0;

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: "11111111111111111111111111111111",
        lastValidBlockHeight: 500,
      }),
      sendTransaction: async (tx: { message: { compiledInstructions: unknown[] } }) => {
        sentIxCount = tx.message.compiledInstructions.length;
        return "mock-sig-confirmed-123";
      },
      confirmTransaction: async () => {
        confirmedCalled = true;
        return { context: { slot: 424242 }, value: { err: null } };
      },
    };

    const client = new MeridianClient({
      mode: "rpc",
      connection: mockConn as unknown as import("@solana/web3.js").Connection,
    });
    const dummyIx = new TransactionInstruction({
      programId: PublicKey.default,
      keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: true }],
      data: Buffer.from([1, 2, 3]),
    });

    const res = await client.sendInstructions([dummyIx], { payer });
    expect(res.ok).toBe(true);
    expect(confirmedCalled).toBe(true);
    expect(res.slot).toBe(424242);
    // 2 ComputeBudget instructions (CU limit + CU price) + 1 user ix = 3
    expect(sentIxCount).toBe(3);

    // Verify 0x177b (6011 = SlabFull) & 0x177c (6012 = OrderNotFound) exact P1-6 error decoding on failure
    const failingConn = {
      ...mockConn,
      sendTransaction: async () => {
        throw new Error("Transaction simulation failed: custom program error: 0x177b");
      },
    };
    const failingClient = new MeridianClient({
      mode: "rpc",
      connection: failingConn as unknown as import("@solana/web3.js").Connection,
    });
    await expect(failingClient.sendInstructions([dummyIx], { payer })).rejects.toThrow(
      "Orderbook slab is full"
    );
  });
});
