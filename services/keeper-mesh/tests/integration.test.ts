import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_FINALIZED,
  MARKET_STATUS_RESOLVED,
  ORDER_FLAG_POST_ONLY,
  TIF_IMMEDIATE_OR_CANCEL,
  decodeMarginAccount,
  decodeMarketState,
} from "@meridian/sdk/codecs";
import {
  buildExecuteHybridTradeInstruction,
  encodeCancelOrderIx,
  encodeExecuteHybridTradeIx,
} from "@meridian/sdk/instructions";
import {
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
} from "@meridian/sdk/pda";
import { startIndexerServer, type IndexerRuntime } from "../../indexer-api/src/server";
import { PYTH_LAZER_FEED_IDS } from "../src/config";
import {
  KeeperMeshService,
  deriveArenaGenesisSolanaKeypair,
  startKeeperMesh,
  type KeeperMeshHandle,
} from "../src/index";
import { evaluateDecodedAccountSpanHealth } from "../src/liquidator/span-liquidator";

let indexer: IndexerRuntime;
let gatewayUrl: string;

describe("KeeperMesh Live Integration vs Real Rust svm-bridge Indexer", () => {
  beforeAll(() => {
    indexer = startIndexerServer({ port: 0 });
    gatewayUrl = `http://127.0.0.1:${indexer.server.port}`;
  });

  afterAll(() => {
    indexer.stop();
  });

  test("executes 0x02 Pyth Lazer sync, ACE Cancel-before-Taker batch, 0x20 SPAN partial liq, <100ms 0x03 settle & 0x21..0x23 DCR with 0 drift", async () => {
    const handle: KeeperMeshHandle = await startKeeperMesh({
      gatewayUrl,
      oracleMode: "gbm",
      tickMs: 5_000,
      runInitialTick: false,
      enableAutoLiquidation: true,
      enableAutoParametricSettle: false,
      enableAutoDcrRelay: false,
    });

    try {
      const svc: KeeperMeshService = handle.service;
      await svc.ensureBootstrapped();

      // 1. Live 0x02 SyncPythLazerAndJito -> syncs SOL-PERP & BTC-PERP + JitoSOL rate
      svc.oracleProvider.gbm.setPriceOverride(PYTH_LAZER_FEED_IDS.SOL_USD, 200_000_000n);
      svc.oracleProvider.gbm.setPriceOverride(PYTH_LAZER_FEED_IDS.BTC_USD, 95_000_000_000n);
      svc.oracleProvider.setMode("shock");

      const tick1 = await handle.tickOnce({ forceOracle: true });
      expect(tick1.errors).toEqual([]);
      expect(tick1.oraclePushed).toBe(true);
      expect(tick1.slot).toBeGreaterThan(0);

      const m1After = await svc.transport.fetchMarketsWithRawState();
      const solPerp = m1After.find((m) => m.state.marketId === 1)!;
      expect(solPerp.state.markPriceQ64 >> 64n).toBe(200_000_000n);

      // 2. ACE Priority Sequencer against live Rust kernel:
      // Place a resting YES Ask for demoTrader on Market 3 (`SOL-200-24H`), then submit an adversarial batch
      // where an aggressive Buy YES (0x40) arrives BEFORE CancelOrder (0x10).
      // ACE Sequencer MUST execute CancelOrder (Tier 1) before ExecuteHybridTrade (Tier 4)!
      const demo = await svc.transport.fetchJson<{
        demoTraderPubkey: string;
        demoMarginPubkey: string;
      }>("/api/demo-accounts");
      const demoKeypair = deriveArenaGenesisSolanaKeypair("DEMO_INSTITUTIONAL_TRADER");
      const mmKeypair = deriveArenaGenesisSolanaKeypair("MM_GENESIS_MAKER");
      const demoOwner = new PublicKey(demo.demoTraderPubkey);
      const demoMargin = new PublicKey(demo.demoMarginPubkey);
      expect(demoKeypair.publicKey.toBase58()).toBe(demoOwner.toBase58());

      const postRes = await svc.transport.client.placeMakerOrder(
        {
          trader: demoOwner,
          marketId: 3,
          order: {
            side: 1, // Buy YES
            isNo: 0,
            priceBps: 4_150,
            qtyLots: 10n,
            clientId: 9001n,
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          },
        },
        { signers: [demoKeypair] },
      );
      expect(postRes.ok).toBe(true);

      const bookResp = await svc.transport.client.getMarketBook(3);
      const restingOrders = (bookResp as unknown as {
        restingOrders: Array<{ slotIdx: number; clientOrderId: string }>;
      }).restingOrders;
      const postedOrder = restingOrders.find((o) => o.clientOrderId === "9001")!;
      expect(postedOrder).toBeDefined();

      const mmMaker = new PublicKey(
        (await svc.transport.fetchJson<{ mmMakerPubkey: string }>("/api/demo-accounts"))
          .mmMakerPubkey,
      );
      const mmMargin = new PublicKey(
        (await svc.transport.fetchJson<{ mmMarginPubkey: string }>("/api/demo-accounts"))
          .mmMarginPubkey,
      );

      // Enqueue HFT Taker (0x40) FIRST, Maker Cancel (0x10) SECOND!
      const mkt1Pda = deriveMarketStatePda(1).address.toBase58();
      const mkt2Pda = deriveMarketStatePda(2).address.toBase58();
      const mkt3Pda = deriveMarketStatePda(3).address.toBase58();
      const mkt4Pda = deriveMarketStatePda(4).address.toBase58();
      const slab3Pda = deriveOrderbookSlabPda(3).address.toBase58();
      const globalPda = svc.transport.client.globalConfigPda().toBase58();

      const { receipt, responses } = await handle.submitAceOperations(
        [
          {
            id: "adversarial-hft-taker",
            opcode: 0x40,
            marketId: 3,
            ixData: encodeExecuteHybridTradeIx({
              side: 0, // Sell YES down to 4150
              isNo: 0,
              limitPriceBps: 4_150,
              maxLots: 10n,
              tif: TIF_IMMEDIATE_OR_CANCEL,
            }),
            accounts: [
              { pubkey: mmMaker.toBase58(), isSigner: true, isWritable: false },
              { pubkey: globalPda, isSigner: false, isWritable: false },
              { pubkey: mkt3Pda, isSigner: false, isWritable: true },
              { pubkey: slab3Pda, isSigner: false, isWritable: true },
              { pubkey: mmMargin.toBase58(), isSigner: false, isWritable: true },
              { pubkey: demoMargin.toBase58(), isSigner: false, isWritable: true },
              { pubkey: mkt1Pda, isSigner: false, isWritable: false },
              { pubkey: mkt2Pda, isSigner: false, isWritable: false },
              { pubkey: mkt4Pda, isSigner: false, isWritable: false },
            ],
          },
          {
            id: "maker-protective-cancel",
            opcode: 0x10,
            marketId: 3,
            ixData: encodeCancelOrderIx({
              orderSlotIdx: postedOrder.slotIdx,
              orderId: 9001n,
            }),
            accounts: [
              { pubkey: demoOwner.toBase58(), isSigner: true, isWritable: false },
              { pubkey: mkt3Pda, isSigner: false, isWritable: true },
              { pubkey: slab3Pda, isSigner: false, isWritable: true },
              { pubkey: demoMargin.toBase58(), isSigner: false, isWritable: true },
            ],
          },
        ],
        true,
      );

      expect(receipt.makerCancelsStrictlyBeforeTakers).toBe(true);
      expect(receipt.orderedOpcodes).toEqual([0x10, 0x40]);
      expect(responses[0]!.ok).toBe(true);

      // 3. Group-Proportional SPAN Partial Liquidation (0x20 LiquidatePartialSpan):
      // Provision fresh trader with $2,100 USDC, open -100 lots SOL-PERP short (~$200 avg entry),
      // then shock SOL UP to $215 so healthMaintBps < 10_000 -> keeper-mesh executes 0x20 & restores >= 1.05!
      const liqVictim = Keypair.generate();
      const [victimMargin] = [deriveMarginAccountPda(liqVictim.publicKey, 0).address];
      svc.transport.trackMarginAccount(victimMargin.toBase58());

      const depVictimRes = await svc.transport.client.depositOrWithdrawMargin(
        {
          owner: liqVictim.publicKey,
          isDeposit: true,
          assetId: 0,
          amount: 2_600_000_000n,
        },
        { signers: [liqVictim] },
      );
      expect(depVictimRes.ok).toBe(true);

      // Place resting MM Bid @ $185.00 (< resting best_ask $185.25 at $0.01 ticks!) for 100 lots so short fill is deterministic against `mmMargin`.
      const slab1Acct = await svc.transport.fetchJson<{ base64: string }>(
        `/api/accounts/${deriveOrderbookSlabPda(1).address.toBase58()}`,
      );
      const slab1Bytes = Uint8Array.from(Buffer.from(slab1Acct.base64, "base64"));
      const baseGlobal1 = Number(
        new DataView(slab1Bytes.buffer, slab1Bytes.byteOffset).getBigInt64(0x30, true),
      );
      const bid18500Offset = 18_500 - baseGlobal1; // $185.00 at $0.01 ticks (< $185.25 resting ask)
      const mmBidRes = await svc.transport.client.placeMakerOrder(
        {
          trader: mmMaker,
          marketId: 1,
          order: {
            side: 1,
            isNo: 0,
            priceBps: bid18500Offset,
            qtyLots: 100n,
            clientId: 7771n,
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          },
        },
        { signers: [mmKeypair] },
      );
      expect(mmBidRes.ok).toBe(true);

      const sellPerpIx = buildExecuteHybridTradeInstruction(
        {
          takerOrDelegate: liqVictim.publicKey,
          globalConfig: svc.transport.client.globalConfigPda(),
          marketState: deriveMarketStatePda(1).address,
          orderbookSlab: deriveOrderbookSlabPda(1).address,
          takerMargin: victimMargin,
          makerMargins: [mmMargin],
          extraMarkets: [
            deriveMarketStatePda(2).address,
            deriveMarketStatePda(3).address,
            deriveMarketStatePda(4).address,
          ],
        },
        {
          side: 0,
          isNo: 0,
          limitPriceBps: bid18500Offset - 50, // $184.50 limit, executes at resting maker $185.00 (`[P0-02]`)
          maxLots: 100n,
          tif: TIF_IMMEDIATE_OR_CANCEL,
        },
      );
      const openPerpRes = await svc.transport.client.sendInstruction(sellPerpIx, {
        signers: [liqVictim],
      });
      expect(openPerpRes.ok).toBe(true);

      // Because genesis MM bids are 0-CU Oracle-Pegged to SOL=$200 (~$199.75/$199.00 -> ~$199.375 avg short entry),
      // shock SOL/USD to $221 ($2,600 - ~$2,162.50 loss = ~$437.50 equity < 100 * $221 * 2.5% = $552.50 maint req) -> SpanLiquidator fires 0x20!
      const shockTick = await handle.triggerPriceShock(PYTH_LAZER_FEED_IDS.SOL_USD, {
        targetPriceMicro: 221_000_000n,
      });
      expect(shockTick.errors).toEqual([]);
      expect(shockTick.oraclePushed).toBe(true);
      expect(shockTick.liquidationsExecuted).toBe(1);

      const postGlobal = await svc.transport.fetchGlobalConfig();
      const postVictimRes = await svc.transport.client.getMargin(victimMargin.toBase58(), {
        includeRaw: true,
      });
      const postVictimDecoded = decodeMarginAccount(
        Uint8Array.from(Buffer.from(postVictimRes.rawMarginBase64!, "base64")),
      );
      const postMarkets = await svc.transport.fetchMarketsWithRawState();
      const postHealth = evaluateDecodedAccountSpanHealth(
        postGlobal,
        victimMargin.toBase58(),
        postVictimDecoded,
        postGlobal.lastOracleSyncTsS,
        true,
        postMarkets.map((m) => m.state),
      );
      expect(postHealth.healthMaintBps).toBeGreaterThanOrEqual(10_500);

      // 4. Autonomous Parametric Settlement (<100ms, 0x03) on Market 3 (`SOL-200-24H`):
      const m3Bundle = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 3,
      )!;
      const tSettle0 = performance.now();
      const settlePkg = svc.parametricSettler.buildSettlePackage(
        {
          marketId: 3,
          marketPubkey: m3Bundle.pubkey.toBase58(),
          resolutionKind: m3Bundle.state.resolutionKind,
          marketStatus: m3Bundle.state.marketStatus,
          pythLazerFeedId: m3Bundle.state.pythLazerFeedId,
          expiryTsS: m3Bundle.state.expiryTsS,
          lastLazerTsUs: m3Bundle.state.lastLazerTsUs,
          parametricStrikeQ64: m3Bundle.state.parametricStrikeQ64,
          comparisonOp: m3Bundle.state.comparisonOp,
        },
        205_000_000n, // SOL = $205 >= $200 strike -> YES (10000 bps)
        10,
        m3Bundle.state.expiryTsS + 5n,
      );
      const settleRes = await svc.transport.submitParametricSettle(
        {
          marketId: 3,
          marketPubkey: m3Bundle.pubkey.toBase58(),
          resolutionKind: m3Bundle.state.resolutionKind,
          marketStatus: m3Bundle.state.marketStatus,
          pythLazerFeedId: m3Bundle.state.pythLazerFeedId,
          expiryTsS: m3Bundle.state.expiryTsS,
          lastLazerTsUs: m3Bundle.state.lastLazerTsUs,
          parametricStrikeQ64: m3Bundle.state.parametricStrikeQ64,
          comparisonOp: m3Bundle.state.comparisonOp,
        },
        205_000_000n,
        10,
        settlePkg.timestampUs,
        svc.parametricSettler.getLazerSigner(),
      );
      const settleElapsedMs = performance.now() - tSettle0;
      expect(settleRes.ok).toBe(true);
      expect(settleElapsedMs).toBeLessThan(100);

      const m3Resolved = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 3,
      )!;
      expect(m3Resolved.state.marketStatus).toBe(MARKET_STATUS_RESOLVED);
      expect(m3Resolved.state.resolvedOutcomeBps).toBe(10_000);

      // 5. 3-of-5 TEE Enclave 122B DCR Relay (0x21 -> 0x22 -> 0x23) on Market 4 (`FOMC-CUT25`):
      const dcrProposeRes = await handle.proposeDcrOutcome({
        marketId: 4,
        outcomeBps: 10_000,
        evidenceBody: JSON.stringify({ fomc: "cut_25bps", date: "2026-11-16" }),
        signerIndices: [0, 1, 2],
      });
      expect(dcrProposeRes.ok).toBe(true);

      const m4Pending = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 4,
      )!;
      expect(m4Pending.state.dcrState).toBe(DCR_STATE_FAST_TRACK_PENDING);
      expect(m4Pending.state.teeAttestationMask).toBe(0b00111);

      // Challenge (0x22) -> transitions to CircuitBreakerFrozen
      const chalRes = await handle.challengeDcrProposal({
        marketId: 4,
        counterOutcomeBps: 0,
        challengerPubkey: demoOwner,
        challengerMarginOrUsdc: demoMargin,
      });
      expect(chalRes.ok).toBe(true);

      const m4Frozen = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 4,
      )!;
      expect(m4Frozen.state.dcrState).toBe(DCR_STATE_CIRCUIT_BREAKER_FROZEN);

      // Finalize (0x23, mode=1 upholding Proposer) -> Finalized + 100% Challenger bond slashed!
      const finRes = await handle.finalizeDcrResolution({
        marketId: 4,
        mode: 1,
      });
      expect(finRes.ok).toBe(true);

      const m4Final = (await svc.transport.fetchMarketsWithRawState()).find(
        (m) => m.state.marketId === 4,
      )!;
      expect(m4Final.state.dcrState).toBe(DCR_STATE_FINALIZED);
      expect(m4Final.state.marketStatus).toBe(MARKET_STATUS_RESOLVED);
      expect(m4Final.state.resolvedOutcomeBps).toBe(10_000);

      // 6. Verify 0 micro-USDC conservation drift after full multi-opcode run!
      const health = await svc.transport.fetchHealth();
      expect(health.vaultConservationOk).toBe(true);
      expect(health.conservationDriftMicro).toBe("0");
    } finally {
      await handle.stop();
    }
  }, 25_000);
});
