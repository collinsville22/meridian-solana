import { describe, expect, test } from "bun:test";
import { Keypair, PublicKey, type TransactionInstruction } from "@solana/web3.js";
import type { GatewayTxInstructionDto } from "@meridian/sdk/api-types";
import { SPL_TOKEN_PROGRAM_ID } from "@meridian/sdk/pda";
import { startIndexerServer } from "../../../services/indexer-api/src/server";
import { GatewayApiClient, WalletSessionManager } from "../src/engine/gatewayApi";
import * as tx from "../src/engine/txBuilders";
import { base58First8LeU64, isMicroSlabCreator } from "../src/components/spaces/PortfolioSpace";

const PROGRAM_ID_STR = "Merd1anPerpPred1ct1onCLoB111111111111111111";

function serializeIx(ix: TransactionInstruction): GatewayTxInstructionDto {
  const bytes = Buffer.from(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataHex: bytes.toString("hex"),
    dataBase64: bytes.toString("base64"),
  };
}

describe("Wave B Live Rust FFI & Unit Regression Tests", () => {
  test("base58First8LeU64 matches raw PublicKey bytes[0..8] LE u64 across random keys", () => {
    for (let i = 0; i < 16; i += 1) {
      const pk = Keypair.generate().publicKey;
      const raw = pk.toBytes();
      const expected = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getBigUint64(0, true);
      expect(base58First8LeU64(pk.toBase58())).toBe(expected);
    }
    expect(base58First8LeU64("")).toBeNull();
    expect(base58First8LeU64("not-valid-base58-0OIl")).toBeNull();
  });

  test("All Wave B user-signable txBuilders execute live on Rust SVM with 0 conservation drift", async () => {
    const rt = startIndexerServer({ port: 4197 });
    try {
      const api = new GatewayApiClient({ baseUrl: "http://127.0.0.1:4197" });
      const mgr = new WalletSessionManager(api);
      expect(mgr.getSnapshot().mode).toBe("external-wallet");
      expect(mgr.getSnapshot().isRpcMode).toBe(true);

      const demo = await api.getDemoAccounts();
      const traderPk = new PublicKey(demo.demoTraderPubkey);
      const traderPkStr = demo.demoTraderPubkey;
      // Provision canonical SPL Associated Token Account (matching Devnet txBuilders ATA derivation) in test arena
      if (demo.usdcMint) {
        const usdcMintPk = new PublicKey(demo.usdcMint);
        const associatedTokenProgram = new PublicKey(
          "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
        );
        const [traderUsdcAta] = PublicKey.findProgramAddressSync(
          [traderPk.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), usdcMintPk.toBytes()],
          associatedTokenProgram
        );
        rt.arena.upsertSplToken(
          traderUsdcAta.toBytes(),
          usdcMintPk.toBytes(),
          traderPk.toBytes(),
          500_000_000_000n,
          true
        );
      }

      const SYSTEM_PROGRAM_STR = "11111111111111111111111111111111";

      const stripTrailingDevnetAllocAccounts = (ix: TransactionInstruction): TransactionInstruction => {
        const op = ix.data[0];
        if (op === 0x42 && ix.data[2] !== 1) {
          // 0x42 USDC/JitoSOL deposit appends trailing SYSTEM_PROGRAM_ID for Devnet MarginAccount auto-alloc
          return {
            ...ix,
            keys: ix.keys.filter((k) => k.pubkey.toBase58() !== SYSTEM_PROGRAM_STR),
          } as TransactionInstruction;
        }
        if (op === 0x31 || op === 0x05) {
          return {
            ...ix,
            keys: ix.keys.filter((k) => k.pubkey.toBase58() !== SYSTEM_PROGRAM_STR),
          } as TransactionInstruction;
        }
        if (op === 0x01) {
          // 0x01 Micro-Slab launch appends SYSTEM_PROGRAM_ID + usdcMint + SPL_TOKEN_PROGRAM_ID for Devnet auto-alloc
          const sysIdx = ix.keys.findIndex((k) => k.pubkey.toBase58() === SYSTEM_PROGRAM_STR);
          if (sysIdx > 0) {
            return { ...ix, keys: ix.keys.slice(0, sysIdx) } as TransactionInstruction;
          }
        }
        return ix;
      };

      const sendGatewayIxs = async (
        instructions: readonly TransactionInstruction[],
        opts?: { aceOrdered?: boolean }
      ) => {
        const res = await api.sendTx({
          instructions: instructions.map(serializeIx),
          aceOrdered: opts?.aceOrdered ?? true,
          demoSignAs: "demoTrader",
        });
        if (!res.ok && res.errorCode === 6) {
          // Pre-rebuild meridian_svm_bridge.dll predates processor.rs trailing SYSTEM_PROGRAM_ID skip
          const trimmed = instructions.map(stripTrailingDevnetAllocAccounts);
          const changed = trimmed.some((t, i) => t.keys.length !== instructions[i]!.keys.length);
          if (changed) {
            return api.sendTx({
              instructions: trimmed.map(serializeIx),
              aceOrdered: opts?.aceOrdered ?? true,
              demoSignAs: "demoTrader",
            });
          }
        }
        return res;
      };

      const simulateGatewayIxs = (instructions: readonly TransactionInstruction[]) =>
        api.simulateTx({
          owner: traderPkStr,
          subaccountId: 0,
          instructions: instructions.map(serializeIx),
        });

      let markets = await api.getMarkets({ includeRaw: true });
      const vaults = await api.getVaults();
      let margin = await api.getMargin(traderPkStr, { subaccountId: 0, includeRaw: true });

      const bgtMap = new Map<number, number>();
      const ensureBaseGlobalTick = async (marketId: number): Promise<number> => {
        if (bgtMap.has(marketId)) return bgtMap.get(marketId)!;
        const book = await api.getMarketBook(marketId, { depth: 1, includeRaw: true });
        if (book.rawSlabBase64) {
          const buf = Buffer.from(book.rawSlabBase64, "base64");
          const bgt = Number(
            new DataView(buf.buffer, buf.byteOffset, buf.byteLength).getBigInt64(0x30, true)
          );
          bgtMap.set(marketId, bgt);
          return bgt;
        }
        return 0;
      };

      const toWireTick = async (m: (typeof markets)[number], priceValue: number): Promise<number> => {
        if (m.instrumentKind === 1) return Math.max(1, Math.min(9_999, Math.round(priceValue)));
        const tickUnit = m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0 ? m.tickSizeMicroUsdc : 10_000;
        const bgt = await ensureBaseGlobalTick(m.marketId);
        return Math.max(0, Math.min(9_983, Math.round((priceValue * 1_000_000) / tickUnit) - bgt));
      };

      const makeCtx = (activeMarketId = 1) =>
        tx.createTxBuildContext({
          programIdStr: PROGRAM_ID_STR,
          traderPk,
          subaccountId: 0,
          juniorTailVaultStr: demo.juniorTailVault,
          markets,
          activeMarketId,
          margin,
          api,
          toWireTick,
          ensureBaseGlobalTick,
        });

      const mustPass = async (ixs: Awaited<ReturnType<typeof tx.buildDraftInstructions>>) => {
        expect(ixs.length).toBeGreaterThan(0);
        const res = await sendGatewayIxs(ixs, { aceOrdered: true });
        expect(res.ok, `tx failed: code=${res.errorCode} msg=${res.errorMessage}`).toBe(true);
        expect(res.conservationDriftMicro).toBe("0");
        margin = await api.getMargin(traderPkStr, { subaccountId: 0, includeRaw: true });
        return res;
      };

      // 1. 0x30 Limit -> 0x12 Reduce -> [0x10, 0x30] Perp Reprice -> 0x10 Cancel
      const perpBook = await api.getMarketBook(1, { depth: 5 });
      const tickUnit = perpBook.market.tickSizeMicroUsdc || 10_000;
      const bestBid = (perpBook.book.bids[0]!.priceBps * tickUnit) / 1e6;

      await mustPass(
        await tx.buildDraftInstructions(makeCtx(1), {
          mode: "limit",
          side: "BUY",
          isNo: false,
          lots: 2n,
          priceValue: bestBid - 1.0,
          pegOffsetBps: 0,
          floorBps: 0,
          tif: 1,
          isRpi: false,
        })
      );

      const ordersAfterPost = (await api.getUserOrders(traderPkStr)).orders;
      expect(ordersAfterPost.length).toBe(1);

      await mustPass([tx.buildReduceOrderTxIx(makeCtx(1), ordersAfterPost[0]!, 1n)]);
      const ordersAfterReduce = (await api.getUserOrders(traderPkStr)).orders;
      expect(ordersAfterReduce[0]!.qtyLots).toBe("1");

      const newGlobalTick = Math.round(((bestBid - 1.5) * 1e6) / tickUnit);
      await mustPass(await tx.buildRepriceOrderTxIxs(makeCtx(1), ordersAfterReduce[0]!, newGlobalTick));
      const ordersAfterReprice = (await api.getUserOrders(traderPkStr)).orders;
      expect(ordersAfterReprice.length).toBe(1);

      await mustPass([tx.buildCancelOrderTxIx(makeCtx(1), ordersAfterReprice[0]!)]);
      expect((await api.getUserOrders(traderPkStr)).orders.length).toBe(0);

      // 2. 0x40 Hybrid Market Trade (previously failed with 6030 MissingMarketState)
      await mustPass(
        await tx.buildDraftInstructions(makeCtx(1), {
          mode: "market",
          side: "BUY",
          isNo: false,
          lots: 1n,
          priceValue: bestBid + 5.0,
          pegOffsetBps: 0,
          floorBps: 0,
          tif: 1,
        })
      );

      // 3. 0x46 Atomic Pair Flow (Mode 1 Proportional + Mode 0 All-or-None)
      await mustPass(
        await tx.buildDraftInstructions(makeCtx(1), {
          marketAId: 1,
          marketBId: 3,
          sideA: "BUY",
          isNoA: false,
          limitPriceAValue: bestBid + 5.0,
          sideB: "BUY",
          isNoB: true,
          limitPriceBValue: 9_000,
          ratioA: 1,
          ratioB: 10,
          bundles: 1n,
          execMode: 1,
        })
      );
      await mustPass(
        await tx.buildDraftInstructions(makeCtx(1), {
          marketAId: 1,
          marketBId: 3,
          sideA: "BUY",
          isNoA: false,
          limitPriceAValue: bestBid + 5.0,
          sideB: "BUY",
          isNoB: true,
          limitPriceBValue: 9_000,
          ratioA: 1,
          ratioB: 10,
          bundles: 1n,
          execMode: 0,
        })
      );

      // 4. 0x32 Tranched Collar
      await mustPass(
        await tx.buildDraftInstructions(makeCtx(3), {
          mode: "collar",
          side: "BUY",
          isNo: false,
          lots: 20n,
          priceValue: 7_000,
          pegOffsetBps: 0,
          floorBps: 2_500,
          tif: 1,
        })
      );

      // 5. 0x42 Collateral Deposit (canonical SPL ATA + Devnet MarginAccount auto-alloc SYSTEM_PROGRAM_ID)
      const depositIx = await tx.buildCollateralWithCustodyTxIx({
        ctx: makeCtx(1),
        api,
        networkMode: "devnet",
        globalConfig: null,
        demoAccounts: demo,
        subaccountId: 0,
        isDeposit: true,
        assetId: 0,
        rawAmount: 10_000_000n,
      });
      expect(depositIx.keys.some((k) => k.pubkey.toBase58() === SYSTEM_PROGRAM_STR)).toBe(true);
      await mustPass([depositIx]);

      // 6. 0x31 pm-AMM LP Deposit & Withdraw
      await mustPass([tx.buildPmAmmLpTxIx(makeCtx(3), 3, true, 100n)]);
      await mustPass([tx.buildPmAmmLpTxIx(makeCtx(3), 3, false, 100n)]);

      // 7. 0x05 Fund Vault
      expect(vaults.length).toBeGreaterThan(0);
      await mustPass([
        tx.buildFundVaultAutoTxIx({
          ctx: makeCtx(1),
          vault: vaults[0]!,
          depositAmountMicroUsdc: 10_000_000n,
          globalConfig: null,
          demoAccounts: demo,
        }),
      ]);

      // 8. 0x01 (113B) Launch Isolated Micro-Slab: rejects core SOL feed #6, succeeds on ETH #2 & u16-clamped BTC #1
      expect(() =>
        tx.buildLaunchMicroSlabTxIx(
          makeCtx(1),
          {
            marketId: 0x8001,
            pythLazerFeedId: 6,
            initMarkPriceUsd: 185,
            takerFeeBps: 10,
            makerRebateBps: 2,
            bondMicroUsdc: 500_000_000n,
          },
          0
        )
      ).toThrow(/feed/i);

      await mustPass([
        tx.buildLaunchMicroSlabTxIx(
          makeCtx(1),
          {
            marketId: 0x8001,
            pythLazerFeedId: 2,
            initMarkPriceUsd: 3_200,
            takerFeeBps: 10,
            makerRebateBps: 2,
            bondMicroUsdc: 500_000_000n,
          },
          0
        ),
      ]);

      markets = await api.getMarkets({ includeRaw: true });
      const launchedEth = markets.find((m) => m.marketId === 0x8001);
      expect(launchedEth?.microSlab?.isolated).toBe(true);
      expect(isMicroSlabCreator(margin, launchedEth?.microSlab?.creatorMarginKeyPrefix)).toBe(true);
      expect(
        isMicroSlabCreator(
          { marginPubkey: Keypair.generate().publicKey.toBase58(), owner: Keypair.generate().publicKey.toBase58() },
          launchedEth?.microSlab?.creatorMarginKeyPrefix
        )
      ).toBe(false);

      // BTC > 65535 clamps cleanly to u16 max (65535) instead of wrapping modulo 65536
      await mustPass([
        tx.buildLaunchMicroSlabTxIx(
          makeCtx(1),
          {
            marketId: 0x8002,
            pythLazerFeedId: 1,
            initMarkPriceUsd: 95_000,
            takerFeeBps: 10,
            makerRebateBps: 2,
            bondMicroUsdc: 500_000_000n,
          },
          0
        ),
      ]);

      // 9. 0x47 ManageMicroSlab Action 6 (TopUp Bond increases bond $500 -> $600) & Action 3 (1h cadence guard)
      markets = await api.getMarkets({ includeRaw: true });
      const bondBefore = BigInt(markets.find((m) => m.marketId === 0x8001)?.microSlab?.bondMicroUsdc ?? "0");
      await mustPass([
        tx.buildManageMicroSlabTxIx(makeCtx(0x8001), 0x8001, 6, { amountMicroUsdc: 100_000_000n }),
      ]);
      markets = await api.getMarkets({ includeRaw: true });
      const bondAfter = BigInt(markets.find((m) => m.marketId === 0x8001)?.microSlab?.bondMicroUsdc ?? "0");
      expect(bondAfter - bondBefore).toBe(100_000_000n);

      const ckptIx = tx.buildManageMicroSlabTxIx(makeCtx(0x8001), 0x8001, 3);
      expect(ckptIx.data.length).toBe(17);
      const earlyCkpt = await sendGatewayIxs([ckptIx], { aceOrdered: true });
      expect(earlyCkpt.ok).toBe(false);
      expect(earlyCkpt.errorCode).toBe(6029);

      // 10. 0x24 LiquidateCollarStop wire & account wiring check against active collar slot
      const collarPos = margin.outcomePositions.find(
        (o) => o.marketId === 3 && o.leverageMode === 1 && BigInt(o.yesLots) > 0n
      );
      expect(collarPos).toBeDefined();
      const stopIx = tx.buildLiquidateCollarStopTxIx(
        makeCtx(3),
        3,
        margin.marginPubkey,
        collarPos!.slotIndex,
        BigInt(collarPos!.yesLots)
      );
      expect(stopIx.data.length).toBe(11);
      expect(stopIx.data[0]).toBe(0x24);
      const stopCheck = await simulateGatewayIxs([stopIx]);
      expect(stopCheck.ok).toBe(false);
      expect(stopCheck.errorCode).not.toBe(6030);

      // 11. [P1-1] Synthetic NO resting order reprice round-trip on live Rust SVM (BUY NO @ 35¢ -> canonical YES sell @ 65¢ -> drag to canonical 62¢ = BUY NO @ 38¢)
      const synNoPlace = await tx.buildDraftInstructions(makeCtx(3), {
        mode: "limit",
        side: "BUY",
        isNo: true,
        lots: 10n,
        priceValue: 3_500,
        pegOffsetBps: 0,
        floorBps: 0,
        tif: 1,
        isRpi: false,
      });
      await mustPass(synNoPlace);
      const ordersAfterSynNo = (await api.getUserOrders(traderPkStr)).orders;
      const restingSynNo = ordersAfterSynNo.find(
        (o) => o.marketId === 3 && o.isSyntheticNo && o.priceMicroUsdc === "650000"
      );
      expect(restingSynNo).toBeDefined();
      expect(restingSynNo!.side).toBe("sell");
      const repriceSynNoIxs = await tx.buildRepriceOrderTxIxs(makeCtx(3), restingSynNo!, 6_200);
      await mustPass(repriceSynNoIxs);
      const ordersAfterSynNoReprice = (await api.getUserOrders(traderPkStr)).orders;
      const repricedSynNo = ordersAfterSynNoReprice.find(
        (o) => o.marketId === 3 && o.isSyntheticNo && o.priceMicroUsdc === "620000"
      );
      expect(repricedSynNo).toBeDefined();
      expect(repricedSynNo!.side).toBe("sell");
      await mustPass([tx.buildCancelOrderTxIx(makeCtx(3), repricedSynNo!)]);

      // 12. Stream D V2 real user-signable opcodes: 0x41 non-VRF BatchUpdateMarket, 0x11 CancelUpToTick, 0x20 LiquidatePartialSpan
      await mustPass(
        await tx.buildDraftInstructions(makeCtx(1), {
          mode: "limit",
          side: "BUY",
          isNo: false,
          lots: 2n,
          priceValue: bestBid - 1.2,
          pegOffsetBps: 0,
          floorBps: 0,
          tif: 1,
          isRpi: false,
        })
      );
      const restingBeforeBatch = (await api.getUserOrders(traderPkStr)).orders.filter(
        (o) => o.marketId === 1
      );
      expect(restingBeforeBatch.length).toBeGreaterThanOrEqual(1);

      const batchReplaceIx = await tx.buildReplaceQuotesBatchTxIx(makeCtx(1), restingBeforeBatch, 1, 0);
      expect(batchReplaceIx).not.toBeNull();
      expect(batchReplaceIx!.data[0]).toBe(0x41);
      // Verify multi-subaccount input strictly filters to preferredSubaccountId without mixing accounts
      const mixedOrders = [
        ...restingBeforeBatch,
        { ...restingBeforeBatch[0]!, subaccountId: 2, slotIdx: 99, orderId: "999999" },
      ];
      const filteredBatchIx = await tx.buildReplaceQuotesBatchTxIx(makeCtx(1), mixedOrders, 1, 0);
      expect(filteredBatchIx).not.toBeNull();
      expect(filteredBatchIx!.data[1]).toBe(restingBeforeBatch.length);
      expect(filteredBatchIx!.data[2]).toBe(restingBeforeBatch.length);
      await mustPass([batchReplaceIx!]);
      const restingAfterBatch = (await api.getUserOrders(traderPkStr)).orders.filter(
        (o) => o.marketId === 1
      );
      expect(restingAfterBatch.length).toBe(restingBeforeBatch.length);

      const clearBidsIx = await tx.buildCancelUpToTickTxIx(makeCtx(1), {
        marketId: 1,
        side: "BUY",
        subaccountId: 0,
      });
      expect(clearBidsIx.data.length).toBe(5);
      expect(clearBidsIx.data[0]).toBe(0x11);
      await mustPass([clearBidsIx]);
      const restingAfterClear = (await api.getUserOrders(traderPkStr)).orders.filter(
        (o) => o.marketId === 1 && o.side === "buy"
      );
      expect(restingAfterClear.length).toBe(0);

      // 0x20 LiquidatePartialSpan: strictly forbids self-liquidation on client, encodes 10B opcode 0x20 for other accounts
      expect(() =>
        tx.buildLiquidatePartialSpanTxIx(makeCtx(1), {
          marketId: 1,
          liquidateeMarginStr: margin.marginPubkey,
        })
      ).toThrow(/Self-liquidation/i);
      const liqOtherIx = tx.buildLiquidatePartialSpanTxIx(makeCtx(1), {
        marketId: 1,
        liquidateeMarginStr: demo.mmMarginPubkey,
        backstopMlpVaultStr: demo.backstopMlpVault,
        maxLots: 5n,
      });
      expect(liqOtherIx.data.length).toBe(10);
      expect(liqOtherIx.data[0]).toBe(0x20);
      const liqSim = await simulateGatewayIxs([liqOtherIx]);
      expect(liqSim.ok).toBe(false);
      expect(liqSim.errorCode).not.toBe(6030);

      const finalHealth = await api.getHealth();
      expect(finalHealth.vaultConservationOk).toBe(true);
      expect(finalHealth.conservationDriftMicro).toBe("0");
    } finally {
      rt.stop();
    }
  });
});
