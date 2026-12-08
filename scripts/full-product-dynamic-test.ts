#!/usr/bin/env bun
/**
 * Project MERIDIAN — Massive Full-Product End-to-End Dynamic Lifecycle Test
 * (`scripts/full-product-dynamic-test.ts`)
 *
 * Exercises EVERY SINGLE POINT of Project MERIDIAN from zero to full exit against our
 * freshly compiled Rust SVM kernel (`meridian_svm_bridge.dll`) + live `indexer-api` HTTP/WS Gateway:
 *   Stage 1  : Fresh Account Creation, Faucet & MarginAccount Deposit (`POST /api/faucet`, `0x42`)
 *   Stage 2  : Core Perps (`#1 SOL-PERP`) Enter -> Reduce -> Close -> Cancel (`0x30`, `0x12`, `0x40`, `0x10`)
 *   Stage 3  : DFBA Retail Batch Auction + 3-of-5 V2 VRF Cashback (`0x41`)
 *   Stage 4  : Core Binary Prediction (`#4 FOMC-CUT25`) LP -> Enter -> Exit -> LP Withdraw (`0x31`, `0x40`)
 *   Stage 5  : 36-Team MERIDIAN Hyper-Simplex Tournament (`0x06` 1-tx -> `0x34` LP -> `0x48` YES/NO ->
 *              `0x07` Mode B CLOB Promo -> `0x33`/`0x4A`/`0x14` -> `0x08` Eliminate & TEE DCR Resolve ->
 *              `0x49` Redeem -> `0x09` Full SOL Rent Reclamation)
 *   Stage 6  : 1-Tx Standalone `CompactBinarySlab` (`0x07` Mode A -> `0x33`/`0x4A`/`0x14` ->
 *              `0x21`/`0x23` DCR -> `0x43` Redeem -> `0x04` Fee Sweep -> `0x09` Full Rent Reclamation)
 *   Stage 7  : Withdrawable Safety Vault LP (`0x05` `VaultWithdrawExt` deposit -> cooldown -> withdraw)
 *   Stage 8  : Tranched Collar (`0x32`) & Atomic 2-Leg Cross-Margin Pair (`0x46`)
 *   Stage 9  : Real-World DCR Dispute & Council Finalization (`0x21` -> `0x22` -> `0x23` -> `0x43`)
 *   Stage 10 : Full User Withdrawal Back to External Wallet (`0x42` Withdraw)
 *   Stage 11 : Live Gateway REST / WebSocket Audit & Exact `0 uUSDC` Conservation Proof
 */

import { createHash } from "node:crypto";
import {
  Keypair,
  PublicKey,
  type TransactionInstruction,
} from "../packages/sdk/node_modules/@solana/web3.js";
import {
  CLOSE_TARGET_COMPACT_SLAB,
  CLOSE_TARGET_HYPER_MARKET,
  CLOSE_TARGET_HYPER_POSITION,
  HYPER_RESOLVE_DCR_FINALIZE,
  HYPER_RESOLVE_DCR_PROPOSE,
  HYPER_RESOLVE_ELIMINATE_OUTCOME,
  ORDER_FLAG_POST_ONLY,
  PROGRAM_ID,
  RESOLUTION_NON_PARAMETRIC_DCR,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  TIF_IMMEDIATE_OR_CANCEL,
  VAULT_KIND_BACKSTOP_MLP,
  buildAtomicPairFlowInstruction,
  buildCancelCompactSlabOrderInstruction,
  buildCancelOrderInstruction,
  buildChallengeDcrProposalInstruction,
  buildCloseAccountRentInstruction,
  buildDepositOrWithdrawMarginInstruction,
  buildEd25519SigVerifyInstruction,
  buildExecuteCompactSlabTradeInstruction,
  buildExecuteHybridTradeInstruction,
  buildExecuteHyperSimplexTradeInstruction,
  buildFinalizeDcrResolutionInstruction,
  buildInitCompactBinaryMarketInstruction,
  buildInitHyperSimplexMarketInstruction,
  buildManageHyperSimplexLiquidityInstruction,
  buildOpenTranchedCollarInstruction,
  buildPlaceCompactSlabOrderInstruction,
  buildPlaceMakerOrderInstruction,
  buildProvidePmAmmLiquidityInstruction,
  buildRedeemHyperSimplexPositionInstruction,
  buildRedeemResolvedOutcomeInstruction,
  buildReduceOrderQtyInstruction,
  buildResolveHyperSimplexInstruction,
  buildSubmitDcrFastTrackInstruction,
  buildSyncPythLazerAndJitoInstruction,
  buildVaultLpDepositOrWithdrawInstruction,
  decodeGlobalConfig,
  decodeHyperSimplexPosition,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeader,
  deriveCompactSlabPda,
  deriveGlobalConfigPda,
  deriveGovernanceTimelockPda,
  deriveHyperSimplexMarketPda,
  deriveHyperSimplexPositionPda,
  deriveLazerStoragePda,
  deriveLiquidityVaultPda,
  deriveLpPositionPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
  derivePromotedCompactSlabPda,
  encodeDcrAttestationMessage,
  encodePythLazerMessage,
  readOrderSlot,
  signEd25519,
} from "../packages/sdk/src/index.ts";
import { startIndexerServer, computeGatewayTxDigest } from "../services/indexer-api/src/server.ts";
import { buildEd25519IxData, signEd25519WithSeed } from "../services/indexer-api/src/genesis.ts";

const PORT = 4019;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const TEXT_ENC = new TextEncoder();

interface StageResult {
  stage: number;
  name: string;
  opcodes: string;
  txCount: number;
  ms: number;
  ok: boolean;
  detail: string;
}

const results: StageResult[] = [];
let totalTxs = 0;

function sha256(s: string | Uint8Array): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(s).digest());
}

function toHex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}

function ixToGateway(ix: TransactionInstruction) {
  return {
    programId: ix.programId.toBase58(),
    accounts: ix.keys.map((k) => ({
      pubkey: k.pubkey.toBase58(),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    dataHex: Buffer.from(ix.data).toString("hex"),
  };
}

function encodeHyperDcrMsg(
  marketPubkey: PublicKey,
  specHash: Uint8Array,
  outcomeCode: number,
  evidenceHash: Uint8Array,
  tsS: bigint
): Uint8Array {
  // Matches `ed25519.rs::verify_tee_hyper_dcr_quorum_ed25519` (122 bytes = DCR_ATTESTATION_MSG_LEN)
  const out = new Uint8Array(122);
  out.set(TEXT_ENC.encode("MERIDIAN_DCR_V1\0"), 0);
  out.set(marketPubkey.toBytes(), 16);
  out.set(specHash, 48);
  out.set(evidenceHash, 80);
  const dv = new DataView(out.buffer);
  dv.setBigInt64(112, tsS, true);
  dv.setUint16(120, outcomeCode & 0xffff, true);
  return out;
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

async function runStage(
  stage: number,
  name: string,
  opcodes: string,
  fn: () => Promise<{ txCount: number; detail: string }>
): Promise<void> {
  const t0 = performance.now();
  try {
    const out = await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ stage, name, opcodes, txCount: out.txCount, ms, ok: true, detail: out.detail });
    console.log(`  [PASS] Stage ${String(stage).padStart(2, " ")} (${ms}ms, ${out.txCount} txs) | ${name} — ${out.detail}`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    const msg = err instanceof Error ? err.message : String(err);
    results.push({ stage, name, opcodes, txCount: 0, ms, ok: false, detail: msg });
    console.error(`  [FAIL] Stage ${String(stage).padStart(2, " ")} (${ms}ms) | ${name} — ${msg}`);
    throw err;
  }
}

async function main(): Promise<void> {
  console.log("========================================================================");
  console.log("  PROJECT MERIDIAN — MASSIVE FULL-PRODUCT DYNAMIC LIFECYCLE TEST");
  console.log("  Real Compiled Rust SVM Kernel (meridian_svm_bridge.dll) + Gateway");
  console.log("========================================================================\n");

  const rt = await startIndexerServer({ port: PORT, host: "127.0.0.1" });
  const origDateNow = Date.now;
  let virtualClockOffsetMs = 0;
  Date.now = () => origDateNow() + virtualClockOffsetMs;
  let clockSlot = 100n;
  let clockTsS = BigInt(Math.floor(Date.now() / 1000));
  rt.arena.setClock(clockSlot, clockTsS);

  const globalPda = deriveGlobalConfigPda(PROGRAM_ID).address;
  const adminKp = Keypair.fromSecretKey(rt.genesis.adminKeypair.secretKey);
  const insuranceVaultPk = new PublicKey(rt.genesis.insuranceVault.toBase58());
  const usdcMintPk = new PublicKey(rt.genesis.usdcMint.toBase58());
  const teeKeypairs = rt.genesis.teeEnclaveKeypairs.map((k) => Keypair.fromSecretKey(k.secretKey));
  const teeQuorum = teeKeypairs.slice(0, 3);
  const genesisMakers = [
    new PublicKey(rt.genesis.mmMarginPubkey.toBase58()),
    ...(rt.genesis.mmSub1MarginPubkey ? [new PublicKey(rt.genesis.mmSub1MarginPubkey.toBase58())] : []),
  ];

  let nonceSeq = 1;
  async function sendIxs(
    ixs: TransactionInstruction[],
    signers: Keypair[],
    label: string
  ): Promise<void> {
    const gwIxs = ixs.map(ixToGateway);
    const nonce = `dyn-${nonceSeq++}-${label}`;
    const digest = computeGatewayTxDigest(gwIxs, { aceOrdered: false, nonce });
    const sigs = signers.map((kp) => ({
      pubkey: kp.publicKey.toBase58(),
      signatureHex: toHex(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)),
    }));
    const res = await fetch(`${BASE_URL}/api/tx`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ instructions: gwIxs, nonce, signatures: sigs }),
    });
    const json = (await res.json()) as { ok: boolean; error?: string; errorCode?: number };
    totalTxs += 1;
    if (!json.ok) {
      throw new Error(`${label} failed (code=${json.errorCode ?? "?"}): ${json.error ?? JSON.stringify(json)}`);
    }
  }

  const lazerSignerKp = Keypair.fromSecretKey(rt.genesis.lazerSignerKeypair.secretKey);
  const lazerStoragePk = new PublicKey(decodeGlobalConfig(rt.arena.readAccount(globalPda.toBytes())!).pythLazerStorage);
  const jitoStakePoolPk = new PublicKey(rt.genesis.jitoStakePool.toBase58());

  async function advanceClock(
    addSeconds: bigint,
    extraUpdates: Array<{ marketState: PublicKey; orderbookSlab?: PublicKey }> = [],
    addSlots = 10n
  ): Promise<void> {
    virtualClockOffsetMs += Number(addSeconds) * 1000;
    clockSlot += addSlots;
    clockTsS = BigInt(Math.floor(Date.now() / 1000));
    rt.arena.setClock(clockSlot, clockTsS);
    // Execute a real `0x02 SyncPythLazerAndJito` oracle crank so `global.last_oracle_sync_ts_s`
    // and any passed markets' `last_lazer_ts_us` advance cleanly!
    const mkt1 = deriveMarketStatePda(1, PROGRAM_ID).address;
    const slab1 = deriveOrderbookSlabPda(1, PROGRAM_ID).address;
    const feeds = [
      { feedId: 6, priceMicroUsdc: 185_000_000n, confBps: 5 },
      ...extraUpdates.map(() => ({ feedId: 0, priceMicroUsdc: 1_000_000n, confBps: 0 })),
    ];
    const lazerMsg = encodePythLazerMessage({
      timestampUs: clockTsS * 1_000_000n,
      feeds,
    });
    const edIx = buildEd25519SigVerifyInstruction([
      {
        publicKey: lazerSignerKp.publicKey.toBytes(),
        signature: signEd25519WithSeed(lazerSignerKp.secretKey.subarray(0, 32), lazerMsg),
        message: lazerMsg,
      },
    ]);
    const marketUpdates = [{ marketState: mkt1, orderbookSlab: slab1 }, ...extraUpdates];
    const syncIx = buildSyncPythLazerAndJitoInstruction(
      {
        keeper: adminKp.publicKey,
        globalConfig: globalPda,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        lazerStorage: lazerStoragePk,
        jitoStakePool: jitoStakePoolPk,
        marketUpdates,
      },
      { feedCount: marketUpdates.length, ed25519IxIdx: 0 }
    );
    await sendIxs([edIx, syncIx], [adminKp], "clock-sync-0x02");
  }

  function readMargin(owner: PublicKey, sub = 0) {
    const pda = deriveMarginAccountPda(owner, sub, PROGRAM_ID).address;
    const raw = rt.arena.readAccount(pda.toBytes());
    assert(raw && raw.length >= 1280, `MarginAccount missing for ${owner.toBase58()}`);
    return decodeMarginAccount(raw);
  }

  function readTokenBal(ata: PublicKey): bigint {
    const raw = rt.arena.readAccount(ata.toBytes());
    if (!raw || raw.length < 72) return 0n;
    return new DataView(raw.buffer, raw.byteOffset).getBigUint64(64, true);
  }

  function checkZeroDrift(where: string): void {
    const c = rt.arena.verifyConservation();
    assert(c.driftMicroUsdc === 0n, `Conservation drift at ${where}: ${c.driftMicroUsdc} uUSDC`);
  }

  // Fresh user accounts
  const creator = Keypair.generate();
  const alice = Keypair.generate();
  const bob = Keypair.generate();
  const charlie = Keypair.generate();
  const lpUser = Keypair.generate();
  const userUsdcAta = new Map<string, PublicKey>();

  const mPda = (kp: Keypair, sub = 0) => deriveMarginAccountPda(kp.publicKey, sub, PROGRAM_ID).address;

  try {
    // =========================================================================
    // STAGE 1: Fresh Account Creation, Faucet & MarginAccount Deposit (`0x42`)
    // =========================================================================
    await runStage(1, "Fresh Account Creation & Margin Funding", "POST /api/faucet + 0x42", async () => {
      const users: [string, Keypair, number][] = [
        ["Creator", creator, 50_000],
        ["Alice", alice, 50_000],
        ["Bob", bob, 50_000],
        ["Charlie", charlie, 50_000],
        ["LP_User", lpUser, 50_000],
      ];
      let txs = 0;
      for (const [label, kp, amountUsd] of users) {
        const fRes = await fetch(`${BASE_URL}/api/faucet`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            owner: kp.publicKey.toBase58(),
            subaccountId: 0,
            amountUsdc: amountUsd,
          }),
        });
        const fj = (await fRes.json()) as { ok: boolean; userUsdcAccount?: string; usdcAmountMicro?: string };
        assert(fj.ok && fj.userUsdcAccount, `Faucet failed for ${label}: ${JSON.stringify(fj)}`);
        const ata = new PublicKey(fj.userUsdcAccount);
        userUsdcAta.set(kp.publicKey.toBase58(), ata);
        txs += 1;

        // Deposit $50,000 USDC from newly minted SPL wallet into fresh MarginAccount (`0x42`)
        await sendIxs([
          buildDepositOrWithdrawMarginInstruction(
            {
              owner: kp.publicKey,
              globalConfig: globalPda,
              marginAccount: mPda(kp),
              userTokenAccount: ata,
              vaultTokenAccount: insuranceVaultPk,
              tokenProgram: SPL_TOKEN_PROGRAM_ID,
            },
            { isDeposit: 1, assetId: 0, amount: BigInt(amountUsd) * 1_000_000n, subaccountId: 0 }
          ),
        ], [kp], `s1-deposit-${label}`);
        txs += 1;

        // Verify GET /api/margin/:owner reflects exact funded balance
        const mRes = await fetch(`${BASE_URL}/api/margin/${kp.publicKey.toBase58()}`);
        const mj = (await mRes.json()) as { usdcBalanceMicro?: string };
        assert(BigInt(mj.usdcBalanceMicro ?? "0") === BigInt(amountUsd) * 1_000_000n, `Margin API mismatch for ${label}: ${JSON.stringify(mj)}`);
      }
      // Exercise direct 0x42 withdraw ($500) + re-deposit ($500) on Alice to verify full round-trip
      const aliceAta = userUsdcAta.get(alice.publicKey.toBase58())!;
      const aliceAtaPre = readTokenBal(aliceAta);
      const wdIx = buildDepositOrWithdrawMarginInstruction(
        {
          owner: alice.publicKey,
          globalConfig: globalPda,
          marginAccount: mPda(alice),
          userTokenAccount: aliceAta,
          vaultTokenAccount: insuranceVaultPk,
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
        },
        { isDeposit: 0, assetId: 0, amount: 500_000_000n, subaccountId: 0 }
      );
      await sendIxs([wdIx], [alice], "s1-withdraw-500");
      assert(readTokenBal(aliceAta) === aliceAtaPre + 500_000_000n, "Alice external USDC ATA did not receive $500");
      const depIx = buildDepositOrWithdrawMarginInstruction(
        {
          owner: alice.publicKey,
          globalConfig: globalPda,
          marginAccount: mPda(alice),
          userTokenAccount: aliceAta,
          vaultTokenAccount: insuranceVaultPk,
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
        },
        { isDeposit: 1, assetId: 0, amount: 500_000_000n, subaccountId: 0 }
      );
      await sendIxs([depIx], [alice], "s1-redeposit-500");
      assert(readMargin(alice.publicKey).usdcBalanceMicro === 50_000_000_000n, "Alice balance mismatch after round-trip");
      checkZeroDrift("Stage 1");
      return { txCount: txs + 2, detail: "5 fresh accounts funded ($50k each) + 0x42 withdraw/deposit round-trip, drift=0" };
    });

    // =========================================================================
    // STAGE 2: Core Perps (`#1 SOL-PERP`) Full Enter -> Modify -> Leave Round-Trip
    // =========================================================================
    await runStage(2, "Core Perps (#1 SOL-PERP) Enter -> Reduce -> Close -> Cancel", "0x30 -> 0x12 -> 0x40 -> 0x10", async () => {
      const mkt1 = deriveMarketStatePda(1, PROGRAM_ID).address;
      const slab1 = deriveOrderbookSlabPda(1, PROGRAM_ID).address;
      const m1 = decodeMarketState(rt.arena.readAccount(mkt1.toBytes())!);
      const s1Hdr = decodeSlabHeader(rt.arena.readAccount(slab1.toBytes())!);
      const tickSz = BigInt(m1.tickSizeMicroUsdc || 10_000);
      const markTick = Number((m1.markPriceQ64 >> 64n) / tickSz);
      const baseTick = Number(s1Hdr.baseGlobalTick);
      const askPhys = Math.max(10, markTick + 5 - baseTick);
      const bidPhys = Math.max(10, markTick - 5 - baseTick);

      // Bob posts resting ASK (8 lots) + resting BID (8 lots)
      await sendIxs([
        buildPlaceMakerOrderInstruction(
          { traderOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { side: 0, isNo: 0, priceBps: askPhys, qtyLots: 8n, clientId: 201n, flags: ORDER_FLAG_POST_ONLY, pegOrTtl: 0 }
        ),
      ], [bob], "s2-bob-ask");
      await sendIxs([
        buildPlaceMakerOrderInstruction(
          { traderOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { side: 1, isNo: 0, priceBps: bidPhys, qtyLots: 8n, clientId: 202n, flags: ORDER_FLAG_POST_ONLY, pegOrTtl: 0 }
        ),
      ], [bob], "s2-bob-bid");

      // Locate Bob's ASK slot and reduce 8 -> 5 lots (`0x12`)
      const slabBuf = rt.arena.readAccount(slab1.toBytes())!;
      const slabDv = new DataView(slabBuf.buffer, slabBuf.byteOffset);
      let askSlotIdx = -1;
      let askOrderId = 0n;
      let bidSlotIdx = -1;
      let bidOrderId = 0n;
      const bobPdaBytes = mPda(bob).toBytes();
      const bobPrefix = new DataView(bobPdaBytes.buffer, bobPdaBytes.byteOffset).getBigUint64(0, true);
      for (let i = 0; i < 1508; i += 1) {
        const s = readOrderSlot(slabDv, i);
        if ((s.flags & 1) !== 0 && s.ownerMarginPrefix === bobPrefix) {
          if (s.priceBps === askPhys && (s.flags & 2) === 0) { askSlotIdx = i; askOrderId = s.clientOrderId; }
          if (s.priceBps === bidPhys && (s.flags & 2) !== 0) { bidSlotIdx = i; bidOrderId = s.clientOrderId; }
        }
      }
      assert(askSlotIdx >= 0 && bidSlotIdx >= 0, "Could not locate Bob's resting orders on SOL-PERP");

      await sendIxs([
        buildReduceOrderQtyInstruction(
          { traderOrDelegate: bob.publicKey, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { orderSlotIdx: askSlotIdx, newQtyLots: 5n }
        ),
      ], [bob], "s2-bob-reduce-ask");

      // Alice ENTERS +5 SOL Long via `0x40` sweeping Bob's ask
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          {
            takerOrDelegate: alice.publicKey,
            globalConfig: globalPda,
            marketState: mkt1,
            orderbookSlab: slab1,
            takerMargin: mPda(alice),
            makerMargins: [mPda(bob)],
          },
          { side: 1, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: askPhys + 10, maxLots: 5n }
        ),
      ], [alice], "s2-alice-open-long");

      const aliceMid = readMargin(alice.publicKey);
      const posOpen = aliceMid.perpPositions.find((p) => p.marketId === 1);
      assert(posOpen && posOpen.baseLots === 5n, `Expected Alice +5 SOL perp, got ${posOpen?.baseLots}`);

      // Alice LEAVES (closes -5 SOL back to 0) sweeping Bob's bid
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          {
            takerOrDelegate: alice.publicKey,
            globalConfig: globalPda,
            marketState: mkt1,
            orderbookSlab: slab1,
            takerMargin: mPda(alice),
            makerMargins: [mPda(bob)],
          },
          { side: 0, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: Math.max(1, bidPhys - 10), maxLots: 5n }
        ),
      ], [alice], "s2-alice-close-long");

      const aliceAfter = readMargin(alice.publicKey);
      const posClosed = aliceAfter.perpPositions.find((p) => p.marketId === 1);
      assert(!posClosed || posClosed.baseLots === 0n, `Alice failed to close perp: ${posClosed?.baseLots}`);

      // Bob cancels remaining 3 lots on his bid (`0x10`)
      await sendIxs([
        buildCancelOrderInstruction(
          { traderOrDelegate: bob.publicKey, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { orderSlotIdx: bidSlotIdx, orderId: bidOrderId }
        ),
      ], [bob], "s2-bob-cancel-rest");

      checkZeroDrift("Stage 2");
      return { txCount: 6, detail: "Opened +5 SOL-PERP -> reduced ask -> closed back to 0 lots -> cancelled rest, drift=0" };
    });

    // =========================================================================
    // STAGE 3: DFBA Retail Batch Auction + 3-of-5 V2 VRF (`0x41`)
    // =========================================================================
    await runStage(3, "DFBA Retail Batch + 3-of-5 V2 VRF Cashback", "0x41 + Ed25519 V2 VRF", async () => {
      const mkt1 = deriveMarketStatePda(1, PROGRAM_ID).address;
      const slab1 = deriveOrderbookSlabPda(1, PROGRAM_ID).address;
      const m1 = decodeMarketState(rt.arena.readAccount(mkt1.toBytes())!);
      const s1Buf = rt.arena.readAccount(slab1.toBytes())!;
      const s1Dv = new DataView(s1Buf.buffer, s1Buf.byteOffset);
      const vrfSeqPre = s1Dv.getBigUint64(0x80, true);
      const baseTick = Number(s1Dv.getBigInt64(0x30, true));
      const markTick = Number((m1.markPriceQ64 >> 64n) / BigInt(m1.tickSizeMicroUsdc || 10_000));
      const bidPhys = Math.max(10, markTick - 40 - baseTick);

      rt.arena.upsertAccount(teeQuorum[0]!.publicKey.toBytes(), new Uint8Array(32), 1_000_000n, true, false, new Uint8Array(0));
      const ix41Data = new Uint8Array(1 + 3 + 22 + 1);
      const v41 = new DataView(ix41Data.buffer);
      ix41Data[0] = 0x41;
      ix41Data[1] = 0; // cancels
      ix41Data[2] = 1; // posts
      ix41Data[3] = 0; // takes
      ix41Data[4] = 1; // side=buy
      ix41Data[5] = 0;
      v41.setUint16(6, bidPhys, true);
      v41.setBigUint64(8, 2n, true);
      v41.setBigUint64(16, 301n, true);
      ix41Data[24] = ORDER_FLAG_POST_ONLY;
      ix41Data[25] = 0;
      ix41Data[26] = 0; // vrfIxIdx = 0

      const vrfMsg = new Uint8Array(96);
      vrfMsg.set(TEXT_ENC.encode("MERIDIAN_RPI_V2\0"), 0);
      vrfMsg.set(mkt1.toBytes(), 16);
      const vv = new DataView(vrfMsg.buffer);
      vv.setBigUint64(48, 0n, true); // host clock slot
      vv.setBigUint64(56, vrfSeqPre, true);
      vrfMsg.set(sha256(ix41Data.subarray(1, ix41Data.length - 1)), 64);

      const edIx = buildEd25519SigVerifyInstruction(
        teeQuorum.map((kp) => ({
          publicKey: kp.publicKey.toBytes(),
          signature: signEd25519WithSeed(kp.secretKey.subarray(0, 32), vrfMsg),
          message: vrfMsg,
        }))
      );
      const batchIx = {
        programId: PROGRAM_ID,
        keys: [
          { pubkey: alice.publicKey, isSigner: true, isWritable: false },
          { pubkey: globalPda, isSigner: false, isWritable: true },
          { pubkey: mkt1, isSigner: false, isWritable: true },
          { pubkey: slab1, isSigner: false, isWritable: true },
          { pubkey: mPda(alice), isSigner: false, isWritable: true },
          { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false },
          { pubkey: teeQuorum[0]!.publicKey, isSigner: true, isWritable: false },
        ],
        data: Buffer.from(ix41Data),
      } as TransactionInstruction;

      await sendIxs([edIx, batchIx], [alice, teeQuorum[0]!], "s3-dfba-v2-vrf");
      const vrfSeqPost = new DataView(rt.arena.readAccount(slab1.toBytes())!.buffer).getBigUint64(0x80, true);
      assert(vrfSeqPost === vrfSeqPre + 1n, `VRF sequence did not increment (${vrfSeqPre} -> ${vrfSeqPost})`);

      // Clean up Alice's resting order so she has 0 locked order funds later
      const s1After = rt.arena.readAccount(slab1.toBytes())!;
      const s1AfterDv = new DataView(s1After.buffer, s1After.byteOffset);
      const alicePdaBytes = mPda(alice).toBytes();
      const alicePrefix = new DataView(alicePdaBytes.buffer, alicePdaBytes.byteOffset).getBigUint64(0, true);
      for (let i = 0; i < 1508; i += 1) {
        const sl = readOrderSlot(s1AfterDv, i);
        if ((sl.flags & 1) !== 0 && sl.ownerMarginPrefix === alicePrefix) {
          await sendIxs([
            buildCancelOrderInstruction(
              { traderOrDelegate: alice.publicKey, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(alice) },
              { orderSlotIdx: i, orderId: sl.clientOrderId }
            ),
          ], [alice], "s3-cleanup-cancel");
        }
      }
      checkZeroDrift("Stage 3");
      return { txCount: 2, detail: `3-of-5 V2 VRF verified (vrf_seq ${vrfSeqPre} -> ${vrfSeqPost}), drift=0` };
    });

    // =========================================================================
    // STAGE 4: Core Binary Prediction (`#4 FOMC-CUT25`) LP -> Enter -> Exit -> LP Withdraw
    // =========================================================================
    await runStage(4, "Core Binary Predict (#4 FOMC-CUT25) LP + Buy/Sell Exit", "0x31 -> 0x40 -> 0x40 -> 0x31", async () => {
      const mkt4 = deriveMarketStatePda(4, PROGRAM_ID).address;
      const slab4 = deriveOrderbookSlabPda(4, PROGRAM_ID).address;
      const lpPos4 = deriveLpPositionPda(mkt4, lpUser.publicKey, PROGRAM_ID).address;

      // LP_User deposits 200 lots into OR-pm-AMM (`0x31`)
      await sendIxs([
        buildProvidePmAmmLiquidityInstruction(
          { lpOwner: lpUser.publicKey, globalConfig: globalPda, marketState: mkt4, marginAccount: mPda(lpUser), lpPosition: lpPos4 },
          { isDeposit: 1, shareAmount: 200n }
        ),
      ], [lpUser], "s4-lp-deposit");

      // Alice buys 25 YES (`0x40`)
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: alice.publicKey, globalConfig: globalPda, marketState: mkt4, orderbookSlab: slab4, takerMargin: mPda(alice), makerMargins: genesisMakers },
          { side: 1, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: 9_500, maxLots: 25n }
        ),
      ], [alice], "s4-alice-buy-yes");

      // Bob buys 25 Synthetic NO (`0x40`)
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt4, orderbookSlab: slab4, takerMargin: mPda(bob), makerMargins: genesisMakers },
          { side: 1, isNo: 1, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: 9_500, maxLots: 25n }
        ),
      ], [bob], "s4-bob-buy-no");

      // Alice SELLS her 25 YES back to exit early (`0x40`)
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: alice.publicKey, globalConfig: globalPda, marketState: mkt4, orderbookSlab: slab4, takerMargin: mPda(alice), makerMargins: genesisMakers },
          { side: 0, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: 500, maxLots: 25n }
        ),
      ], [alice], "s4-alice-sell-yes");

      // Bob SELLS his 25 NO back to exit early (`0x40`)
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt4, orderbookSlab: slab4, takerMargin: mPda(bob), makerMargins: genesisMakers },
          { side: 0, isNo: 1, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: 500, maxLots: 25n }
        ),
      ], [bob], "s4-bob-sell-no");

      // Verify both exited back to 0 lots
      const aPos = readMargin(alice.publicKey).outcomePositions.find((o) => o.marketId === 4);
      const bPos = readMargin(bob.publicKey).outcomePositions.find((o) => o.marketId === 4);
      assert(!aPos || (aPos.yesLots === 0n && aPos.noLots === 0n), "Alice still holds #4 shares");
      assert(!bPos || (bPos.yesLots === 0n && bPos.noLots === 0n), "Bob still holds #4 shares");

      // LP_User withdraws all 200 LP shares (`0x31`)
      await sendIxs([
        buildProvidePmAmmLiquidityInstruction(
          { lpOwner: lpUser.publicKey, globalConfig: globalPda, marketState: mkt4, marginAccount: mPda(lpUser), lpPosition: lpPos4 },
          { isDeposit: 0, shareAmount: 200n }
        ),
      ], [lpUser], "s4-lp-withdraw");

      checkZeroDrift("Stage 4");
      return { txCount: 6, detail: "OR-pm-AMM LP deposit -> YES & Synthetic NO trades -> full early exit -> LP withdraw, drift=0" };
    });

    // =========================================================================
    // STAGE 5: 36-Team MERIDIAN Hyper-Simplex Tournament (1-Tx Launch -> Full Close & Rent Reclaim!)
    // =========================================================================
    await runStage(5, "36-Team Hyper-Simplex Tournament (1-Tx -> Promoted CLOB -> Resolve -> Rent Reclaim)", "0x06 -> 0x34 -> 0x48 -> 0x07B -> 0x33/0x4A/0x14 -> 0x08 -> 0x49 -> 0x09", async () => {
      const eventId = 9001;
      const { address: hmPda, bump: hmBump } = deriveHyperSimplexMarketPda(eventId, PROGRAM_ID);
      const hp = (kp: Keypair) => deriveHyperSimplexPositionPda(eventId, kp.publicKey, 0, PROGRAM_ID);
      const bUsd = 100;
      const nOutcomes = 36;
      const initialBMicro = BigInt(bUsd) * 1_000_000n;
      const initialSubsidyMicro = BigInt(Math.ceil(bUsd * Math.log(nOutcomes) * 1_000_000)) + 2_000_000n;
      const expiryTsS = clockTsS + 3_600n;

      // 5a. 1-TX Creation of 36-Team Tournament (`0x06`, 4,096 B!)
      await sendIxs([
        buildInitHyperSimplexMarketInstruction(
          { creator: creator.publicKey, globalConfig: globalPda, hyperMarket: hmPda, creatorMargin: mPda(creator), creatorHyperPos: hp(creator).address },
          {
            eventId,
            nOutcomes,
            resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
            bump: hmBump,
            takerFeeBps: 15,
            lpFeeShareBps: 7_000,
            expiryTsS,
            initialBMicro,
            initialSubsidyMicro,
            creatorBondMicro: 10_000_000n,
            resolutionSpecHash: sha256("UEFA Champions League 2027 — 36 Teams Hyper-Simplex"),
          }
        ),
      ], [creator], "s5-init-36team");

      // 5b. LP_User adds zero-dilution liquidity (`0x34`)
      await sendIxs([
        buildManageHyperSimplexLiquidityInstruction(
          { lp: lpUser.publicKey, globalConfig: globalPda, hyperMarket: hmPda, lpMargin: mPda(lpUser), lpHyperPos: hp(lpUser).address },
          { isDeposit: 1, posBump: hp(lpUser).bump, shareAmount: 50_000_000n }
        ),
      ], [lpUser], "s5-lp-add");

      // 5c. Multi-user trades across 36 teams (`0x48`): Alice buys 40 YES Team #0, Bob buys 20 NO Team #5, Charlie buys 25 YES Team #12
      await sendIxs([
        buildExecuteHyperSimplexTradeInstruction(
          { trader: alice.publicKey, globalConfig: globalPda, hyperMarket: hmPda, traderMargin: mPda(alice), traderHyperPos: hp(alice).address },
          { outcomeIdx: 0, side: 1, isNo: 0, posBump: hp(alice).bump, qtyMicro: 40_000_000n }
        ),
      ], [alice], "s5-alice-buy-team0");

      await sendIxs([
        buildExecuteHyperSimplexTradeInstruction(
          { trader: bob.publicKey, globalConfig: globalPda, hyperMarket: hmPda, traderMargin: mPda(bob), traderHyperPos: hp(bob).address },
          { outcomeIdx: 5, side: 1, isNo: 1, posBump: hp(bob).bump, qtyMicro: 20_000_000n }
        ),
      ], [bob], "s5-bob-buy-no-team5");

      await sendIxs([
        buildExecuteHyperSimplexTradeInstruction(
          { trader: charlie.publicKey, globalConfig: globalPda, hyperMarket: hmPda, traderMargin: mPda(charlie), traderHyperPos: hp(charlie).address },
          { outcomeIdx: 12, side: 1, isNo: 0, posBump: hp(charlie).bump, qtyMicro: 25_000_000n }
        ),
      ], [charlie], "s5-charlie-buy-team12");

      // 5d. Promote Hot Favorite Team #0 to a `CompactBinarySlab` CLOB (`0x07` Mode B, 9,264 B)
      const { address: promoSlabPda, bump: promoSlabBump } = derivePromotedCompactSlabPda(eventId, 0, PROGRAM_ID);
      await sendIxs([
        buildInitCompactBinaryMarketInstruction(
          { creatorOrPayer: creator.publicKey, globalConfig: globalPda, marketOrHyperMarket: hmPda, compactSlab: promoSlabPda },
          {
            marketId: 0,
            resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
            marketBump: hmBump,
            slabBump: promoSlabBump,
            outcomeIdx: 0,
            hyperEventId: eventId,
            bondMicroUsdc: 0n,
            expiryTsS,
            resolutionSpecHash: sha256("promo-team0"),
          }
        ),
      ], [creator], "s5-promote-team0-clob");

      // Alice posts resting ASK for 20 lots of Team #0 @ 15c (`0x33`), Charlie sweeps 10 lots (`0x4A`), Alice cancels rest (`0x14`)
      await sendIxs([
        buildPlaceCompactSlabOrderInstruction(
          {
            traderOrDelegate: alice.publicKey,
            globalConfig: globalPda,
            marketOrHyperMarket: hmPda,
            compactSlab: promoSlabPda,
            marginAccount: mPda(alice),
            hyperPosition: hp(alice).address,
          },
          { side: 0, isNo: 0, priceCents: 15, qtyLots: 20n, clientId: 501n }
        ),
      ], [alice], "s5-alice-promo-ask");

      await sendIxs([
        buildExecuteCompactSlabTradeInstruction(
          {
            taker: charlie.publicKey,
            globalConfig: globalPda,
            marketOrHyperMarket: hmPda,
            compactSlab: promoSlabPda,
            takerMargin: mPda(charlie),
            takerHyperPos: hp(charlie).address,
            makerAccounts: [mPda(alice), hp(alice).address],
          },
          { side: 1, isNo: 0, limitPriceCents: 20, tif: TIF_IMMEDIATE_OR_CANCEL, maxLots: 10n }
        ),
      ], [charlie], "s5-charlie-sweep-promo");

      // Locate Alice's remaining 10-lot order on promoted compact slab and cancel (`0x14`)
      const pSlabBuf = rt.arena.readAccount(promoSlabPda.toBytes())!;
      const pDv = new DataView(pSlabBuf.buffer, pSlabBuf.byteOffset);
      let promoSlot = -1;
      let promoOid = 0n;
      for (let i = 0; i < 256; i += 1) {
        const off = 0x430 + i * 32;
        const fl = pSlabBuf[off + 0x1e]!;
        if ((fl & 1) !== 0) {
          promoSlot = i;
          promoOid = pDv.getBigUint64(off + 0x08, true);
          break;
        }
      }
      assert(promoSlot >= 0, "Expected remaining resting order on promoted slab");
      await sendIxs([
        buildCancelCompactSlabOrderInstruction(
          {
            traderOrDelegate: alice.publicKey,
            marketOrHyperMarket: hmPda,
            compactSlab: promoSlabPda,
            marginAccount: mPda(alice),
            hyperPosition: hp(alice).address,
            globalConfig: globalPda,
          },
          { orderSlotIdx: promoSlot, orderId: promoOid }
        ),
      ], [alice], "s5-alice-cancel-promo");

      // 5e. Mid-Tournament Elimination of Team #5 (`0x08` 3-of-5 TEE, outcomeCode = 0x8000 | 5)
      const hyperSpecHash = sha256("UEFA Champions League 2027 — 36 Teams Hyper-Simplex");
      const elimEv = sha256("team5-knocked-out");
      const elimMsg = encodeHyperDcrMsg(hmPda, hyperSpecHash, 0x8000 | 5, elimEv, clockTsS);
      const elimEdIx = buildEd25519SigVerifyInstruction(
        teeQuorum.map((kp) => ({
          publicKey: kp.publicKey.toBytes(),
          signature: signEd25519WithSeed(kp.secretKey.subarray(0, 32), elimMsg),
          message: elimMsg,
        }))
      );
      await sendIxs([
        elimEdIx,
        buildResolveHyperSimplexInstruction(
          { caller: alice.publicKey, globalConfig: globalPda, hyperMarket: hmPda, sysvarInstructions: SYSVAR_INSTRUCTIONS_ID },
          { action: HYPER_RESOLVE_ELIMINATE_OUTCOME, outcomeIdx: 5, ed25519IxIdx: 0, evidenceHash: elimEv }
        ),
      ], [alice], "s5-eliminate-team5");

      // 5f. Final Championship Resolution: Team #0 Wins (`0x08` 3-of-5 TEE Propose -> Fast-Track Finalize)
      const winEv = sha256("team0-wins-final");
      const winMsg = encodeHyperDcrMsg(hmPda, hyperSpecHash, 0, winEv, clockTsS);
      const winEdIx = buildEd25519SigVerifyInstruction(
        teeQuorum.map((kp) => ({
          publicKey: kp.publicKey.toBytes(),
          signature: signEd25519WithSeed(kp.secretKey.subarray(0, 32), winMsg),
          message: winMsg,
        }))
      );
      await sendIxs([
        winEdIx,
        buildResolveHyperSimplexInstruction(
          {
            caller: alice.publicKey,
            globalConfig: globalPda,
            hyperMarket: hmPda,
            sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
            actorMargin: mPda(alice),
          },
          { action: HYPER_RESOLVE_DCR_PROPOSE, outcomeIdx: 0, ed25519IxIdx: 0, evidenceHash: winEv }
        ),
      ], [alice], "s5-dcr-propose-team0");

      // Advance past 15-min fast-track window (1000s) and finalize (`0x08`)
      await advanceClock(1_000n);
      await sendIxs([
        buildResolveHyperSimplexInstruction(
          {
            caller: alice.publicKey,
            globalConfig: globalPda,
            hyperMarket: hmPda,
            actorMargin: mPda(alice),
          },
          { action: HYPER_RESOLVE_DCR_FINALIZE, outcomeIdx: 0 }
        ),
      ], [alice], "s5-dcr-finalize-team0");

      // 5g. All participants redeem (`0x49`) & LPs withdraw (`0x34`)!
      const lpShares = decodeHyperSimplexPosition(rt.arena.readAccount(hp(lpUser).address.toBytes())!).lpShares;
      assert(lpShares > 0n, "Expected LP_User to hold > 0 HyperSimplex LP shares");
      await sendIxs([
        buildManageHyperSimplexLiquidityInstruction(
          { lp: lpUser.publicKey, globalConfig: globalPda, hyperMarket: hmPda, lpMargin: mPda(lpUser), lpHyperPos: hp(lpUser).address },
          { isDeposit: 0, posBump: hp(lpUser).bump, shareAmount: lpShares }
        ),
      ], [lpUser], "s5-lp-withdraw-postres");

      const crShares = decodeHyperSimplexPosition(rt.arena.readAccount(hp(creator).address.toBytes())!).lpShares;
      assert(crShares > 0n, "Expected Creator to hold > 0 HyperSimplex LP shares");
      await sendIxs([
        buildManageHyperSimplexLiquidityInstruction(
          { lp: creator.publicKey, globalConfig: globalPda, hyperMarket: hmPda, lpMargin: mPda(creator), lpHyperPos: hp(creator).address },
          { isDeposit: 0, posBump: hp(creator).bump, shareAmount: crShares }
        ),
      ], [creator], "s5-creator-lp-withdraw");

      for (const [tag, kp] of [["alice", alice], ["bob", bob], ["charlie", charlie], ["lp", lpUser], ["creator", creator]] as const) {
        await sendIxs([
          buildRedeemHyperSimplexPositionInstruction(
            { trader: kp.publicKey, hyperMarket: hmPda, traderMargin: mPda(kp), traderHyperPos: hp(kp).address, globalConfig: globalPda },
            { eventId }
          ),
        ], [kp], `s5-redeem-${tag}`);
      }

      // Sweep HyperSimplex protocol fees via `0x04` so market can close cleanly
      const [tlPda, tlBump] = PublicKey.findProgramAddressSync([Buffer.from("meridian_gov_timelock")], PROGRAM_ID);
      const ix04 = new Uint8Array(1 + 48);
      ix04[0] = 0x04;
      ix04[1 + 0] = 7; // GOV_ACTION_SWEEP_PROTOCOL_FEES
      ix04[1 + 3] = tlBump;
      await sendIxs([
        {
          programId: PROGRAM_ID,
          keys: [
            { pubkey: adminKp.publicKey, isSigner: true, isWritable: true },
            { pubkey: globalPda, isSigner: false, isWritable: true },
            { pubkey: tlPda, isSigner: false, isWritable: true },
            { pubkey: hmPda, isSigner: false, isWritable: true },
            { pubkey: insuranceVaultPk, isSigner: false, isWritable: true },
            { pubkey: new PublicKey(rt.genesis.adminUsdcAccount.toBase58()), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          ],
          data: Buffer.from(ix04),
        } as TransactionInstruction,
      ], [adminKp], "s5-sweep-hyper-fees");

      // 5h. FULL SOL RENT RECLAMATION (`0x09`): Close all 5 HyperSimplexPositions + Promoted CompactSlab + HyperSimplexMarket!
      for (const [tag, kp] of [["alice", alice], ["bob", bob], ["charlie", charlie], ["lp", lpUser], ["creator", creator]] as const) {
        await sendIxs([
          buildCloseAccountRentInstruction(
            { authorityOrPayer: kp.publicKey, recipient: kp.publicKey, targetPda: hp(kp).address, companionPda: hmPda },
            { targetKind: CLOSE_TARGET_HYPER_POSITION, eventId }
          ),
        ], [kp], `s5-close-pos-${tag}`);
      }
      await sendIxs([
        buildCloseAccountRentInstruction(
          { authorityOrPayer: creator.publicKey, recipient: creator.publicKey, targetPda: promoSlabPda, companionPda: hmPda, companionWritable: true },
          { targetKind: CLOSE_TARGET_COMPACT_SLAB, outcomeIdx: 0, eventId }
        ),
      ], [creator], "s5-close-promo-slab");
      await sendIxs([
        buildCloseAccountRentInstruction(
          { authorityOrPayer: creator.publicKey, recipient: creator.publicKey, targetPda: hmPda },
          { targetKind: CLOSE_TARGET_HYPER_MARKET, eventId }
        ),
      ], [creator], "s5-close-hyper-mkt");

      const hmAfterClose = rt.arena.readAccount(hmPda.toBytes());
      assert(!hmAfterClose || new DataView(hmAfterClose.buffer, hmAfterClose.byteOffset).getBigUint64(0, true) === 0n, "HyperSimplexMarket disc not wiped on 0x09!");
      checkZeroDrift("Stage 5");
      return { txCount: 25, detail: "36-team tournament created in 1 tx -> LP -> YES/NO -> Promoted CLOB -> Eliminate -> Resolve -> Redeem -> 7 accounts rent-reclaimed via 0x09, drift=0" };
    });

    // =========================================================================
    // STAGE 6: 1-Tx Standalone `CompactBinarySlab` (`0x07` Mode A -> Trade -> Resolve -> Redeem -> Rent Reclaim)
    // =========================================================================
    await runStage(6, "1-Tx Standalone CompactBinarySlab Full Lifecycle + Rent Reclaim", "0x07A -> 0x33/0x4A/0x14 -> 0x21/0x23 -> 0x43 -> 0x04 -> 0x09", async () => {
      const mId = 0x8101;
      const { address: mP, bump: mB } = deriveMarketStatePda(mId, PROGRAM_ID);
      const { address: sP, bump: sB } = deriveCompactSlabPda(mId, PROGRAM_ID);
      const expiryTsS = clockTsS + 3_600n;

      // 6a. 1-TX Launch (`0x07` Mode A, 9,264 B — ~0.075 SOL instead of 0.925 SOL / 13 txs!)
      await sendIxs([
        buildInitCompactBinaryMarketInstruction(
          { creatorOrPayer: creator.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, creatorMargin: mPda(creator) },
          {
            marketId: mId,
            resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
            marketBump: mB,
            slabBump: sB,
            baseTakerFeeBps: 15,
            initMarkProbBps: 5_000,
            expiryTsS,
            bondMicroUsdc: 0n,
            resolutionSpecHash: sha256("standalone-compact-binary-test"),
          }
        ),
      ], [creator], "s6-init-compact");

      // 6b. Alice posts resting BID 30 YES @ 60c (`0x33`), Bob buys 20 NO @ <=45c (`0x4A`, minting 20 YES/NO pairs!), Alice cancels rest (`0x14`)
      await sendIxs([
        buildPlaceCompactSlabOrderInstruction(
          { traderOrDelegate: alice.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, marginAccount: mPda(alice) },
          { side: 1, isNo: 0, priceCents: 60, qtyLots: 30n, clientId: 601n }
        ),
      ], [alice], "s6-alice-bid");

      await sendIxs([
        buildExecuteCompactSlabTradeInstruction(
          { taker: bob.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, takerMargin: mPda(bob), makerAccounts: [mPda(alice)] },
          { side: 1, isNo: 1, limitPriceCents: 45, tif: TIF_IMMEDIATE_OR_CANCEL, maxLots: 20n }
        ),
      ], [bob], "s6-bob-sweep");

      const csBuf = rt.arena.readAccount(sP.toBytes())!;
      const csDv = new DataView(csBuf.buffer, csBuf.byteOffset);
      let cSlot = -1;
      let cOid = 0n;
      for (let i = 0; i < 256; i += 1) {
        const off = 0x430 + i * 32;
        if ((csBuf[off + 0x1e]! & 1) !== 0) { cSlot = i; cOid = csDv.getBigUint64(off + 0x08, true); break; }
      }
      assert(cSlot >= 0, "Expected remaining order on compact binary slab");
      await sendIxs([
        buildCancelCompactSlabOrderInstruction(
          { traderOrDelegate: alice.publicKey, marketOrHyperMarket: mP, compactSlab: sP, marginAccount: mPda(alice), globalConfig: globalPda },
          { orderSlotIdx: cSlot, orderId: cOid }
        ),
      ], [alice], "s6-alice-cancel");

      // 6c. Resolve via 3-of-5 TEE DCR (`0x21` -> fast-track `0x23`)
      const evHash = sha256("compact-yes-wins");
      const dcrMsg = encodeDcrAttestationMessage({
        marketPubkey: mP.toBytes(),
        resolutionSpecHash: sha256("standalone-compact-binary-test"),
        outcomeBps: 10_000,
        evidenceHash: evHash,
        attestationTsS: clockTsS,
      });
      const dcrEdIx = buildEd25519SigVerifyInstruction(
        teeQuorum.map((kp) => ({
          publicKey: kp.publicKey.toBytes(),
          signature: signEd25519WithSeed(kp.secretKey.subarray(0, 32), dcrMsg),
          message: dcrMsg,
        }))
      );
      await sendIxs([
        dcrEdIx,
        buildSubmitDcrFastTrackInstruction(
          {
            proposer: alice.publicKey,
            globalConfig: globalPda,
            marketState: mP,
            proposerMarginOrUsdc: mPda(alice),
            marketUsdcVault: insuranceVaultPk,
            sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
          },
          { outcomeBps: 10_000, ed25519IxIdx: 0, evidenceHash: evHash }
        ),
      ], [alice], "s6-dcr-propose");

      await advanceClock(1_000n, [{ marketState: mP, orderbookSlab: sP }]);
      await sendIxs([
        buildFinalizeDcrResolutionInstruction(
          {
            caller: alice.publicKey,
            globalConfig: globalPda,
            marketState: mP,
            marketUsdcVault: insuranceVaultPk,
            winnerMarginOrUsdc: mPda(alice),
            insuranceVault: insuranceVaultPk,
            orderbookSlab: sP,
          },
          { finalOutcomeBps: 10_000, councilApproveChallenge: false }
        ),
      ], [alice], "s6-dcr-finalize");

      // 6d. Winner (Alice +$20) & Loser (Bob clears) redeem (`0x43`)
      const aliceBefore = readMargin(alice.publicKey).usdcBalanceMicro;
      await sendIxs([
        buildRedeemResolvedOutcomeInstruction({ owner: alice.publicKey, globalConfig: globalPda, marketState: mP, marginAccount: mPda(alice) }, { marketId: mId }),
      ], [alice], "s6-alice-redeem");
      const aliceAfter = readMargin(alice.publicKey).usdcBalanceMicro;
      assert(aliceAfter - aliceBefore === 20_000_000n, `Expected Alice +$20.00 payout, got ${aliceAfter - aliceBefore}`);

      await sendIxs([
        buildRedeemResolvedOutcomeInstruction({ owner: bob.publicKey, globalConfig: globalPda, marketState: mP, marginAccount: mPda(bob) }, { marketId: mId }),
      ], [bob], "s6-bob-redeem");

      // 6e. Sweep protocol fees (`0x04`) & Reclaim SOL Rent (`0x09`) closing BOTH CompactBinarySlab + MarketState!
      const [tlPda, tlBump] = PublicKey.findProgramAddressSync([Buffer.from("meridian_gov_timelock")], PROGRAM_ID);
      const ix04 = new Uint8Array(1 + 48);
      ix04[0] = 0x04;
      ix04[1 + 0] = 7;
      ix04[1 + 3] = tlBump;
      await sendIxs([
        {
          programId: PROGRAM_ID,
          keys: [
            { pubkey: adminKp.publicKey, isSigner: true, isWritable: true },
            { pubkey: globalPda, isSigner: false, isWritable: true },
            { pubkey: tlPda, isSigner: false, isWritable: true },
            { pubkey: mP, isSigner: false, isWritable: true },
            { pubkey: insuranceVaultPk, isSigner: false, isWritable: true },
            { pubkey: new PublicKey(rt.genesis.adminUsdcAccount.toBase58()), isSigner: false, isWritable: true },
            { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
          ],
          data: Buffer.from(ix04),
        } as TransactionInstruction,
      ], [adminKp], "s6-sweep-fees");

      await sendIxs([
        buildCloseAccountRentInstruction(
          {
            authorityOrPayer: creator.publicKey,
            recipient: creator.publicKey,
            targetPda: sP,
            companionPda: mP,
            companionWritable: true,
            authorityAccount: mPda(creator),
          },
          { targetKind: CLOSE_TARGET_COMPACT_SLAB, marketId: mId }
        ),
      ], [creator], "s6-close-compact");

      const sAfter = rt.arena.readAccount(sP.toBytes());
      assert(!sAfter || new DataView(sAfter.buffer, sAfter.byteOffset).getBigUint64(0, true) === 0n, "CompactBinarySlab disc not wiped on 0x09");
      checkZeroDrift("Stage 6");
      return { txCount: 10, detail: "1-tx CompactBinarySlab launched -> traded -> DCR resolved -> +$20.00 redeemed -> fees swept -> both PDAs closed via 0x09, drift=0" };
    });

    // =========================================================================
    // STAGE 7: Tranched Collar (`0x32`) & Atomic 2-Leg Cross-Margin Pair (`0x46`)
    // =========================================================================
    await runStage(7, "Tranched Collar + Atomic 2-Leg Cross-Margin Pair", "0x32 + 0x46", async () => {
      const mkt1 = deriveMarketStatePda(1, PROGRAM_ID).address;
      const slab1 = deriveOrderbookSlabPda(1, PROGRAM_ID).address;
      const mkt3 = deriveMarketStatePda(3, PROGRAM_ID).address;
      const slab3 = deriveOrderbookSlabPda(3, PROGRAM_ID).address;
      const jtv = deriveLiquidityVaultPda(1, 0, PROGRAM_ID).address; // VAULT_KIND_JUNIOR_TAIL = 1

      // 7a. Alice opens Tranched Collar (`0x32`) on #3 SOL-200-24H
      await sendIxs([
        buildOpenTranchedCollarInstruction(
          { trader: alice.publicKey, globalConfig: globalPda, marketState: mkt3, orderbookSlab: slab3, traderMargin: mPda(alice), juniorTailVault: jtv, makerMargins: genesisMakers },
          { lots: 10n, floorBps: 1_500, limitPriceBps: 9_500 }
        ),
      ], [alice], "s7-open-collar");

      // 7b. Bob posts a resting ask on #1 SOL-PERP so Charlie can execute an Atomic 2-Leg Pair (`0x46`: Long SOL-PERP + Buy YES #3)
      const m1 = decodeMarketState(rt.arena.readAccount(mkt1.toBytes())!);
      const s1Hdr = decodeSlabHeader(rt.arena.readAccount(slab1.toBytes())!);
      const markTick = Number((m1.markPriceQ64 >> 64n) / BigInt(m1.tickSizeMicroUsdc || 10_000));
      const askPhys = Math.max(10, markTick + 5 - Number(s1Hdr.baseGlobalTick));
      await sendIxs([
        buildPlaceMakerOrderInstruction(
          { traderOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { side: 0, isNo: 0, priceBps: askPhys, qtyLots: 2n, clientId: 801n, flags: ORDER_FLAG_POST_ONLY, pegOrTtl: 0 }
        ),
      ], [bob], "s7-bob-perp-ask");

      await sendIxs([
        buildAtomicPairFlowInstruction(
          {
            takerOrDelegate: charlie.publicKey,
            globalConfig: globalPda,
            marketA: mkt1,
            slabA: slab1,
            marketB: mkt3,
            slabB: slab3,
            takerMargin: mPda(charlie),
            makerMargins: [mPda(bob), ...genesisMakers],
          },
          {
            mode: 0, // EXACT_FOK 2-leg sweep
            sideA: 1,
            isNoA: 0,
            limitPriceABps: askPhys + 10,
            sideB: 1,
            isNoB: 0,
            limitPriceBBps: 9_500,
            ratioA: 1,
            ratioB: 5,
            minBundles: 2n,
            maxBundles: 2n,
          }
        ),
      ], [charlie], "s7-atomic-pair");

      // Charlie closes both legs cleanly so Charlie can withdraw later
      const bidPhys = Math.max(10, markTick - 5 - Number(s1Hdr.baseGlobalTick));
      await sendIxs([
        buildPlaceMakerOrderInstruction(
          { traderOrDelegate: bob.publicKey, globalConfig: globalPda, marketState: mkt1, orderbookSlab: slab1, marginAccount: mPda(bob) },
          { side: 1, isNo: 0, priceBps: bidPhys, qtyLots: 2n, clientId: 802n, flags: ORDER_FLAG_POST_ONLY, pegOrTtl: 0 }
        ),
      ], [bob], "s7-bob-perp-bid");
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: charlie.publicKey, globalConfig: globalPda, marketState: mkt1, orderbookSlab: slab1, takerMargin: mPda(charlie), makerMargins: [mPda(bob), ...genesisMakers], extraMarkets: [mkt3] },
          { side: 0, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: Math.max(1, bidPhys - 10), maxLots: 2n }
        ),
      ], [charlie], "s7-charlie-close-perp");
      await sendIxs([
        buildExecuteHybridTradeInstruction(
          { takerOrDelegate: charlie.publicKey, globalConfig: globalPda, marketState: mkt3, orderbookSlab: slab3, takerMargin: mPda(charlie), makerMargins: genesisMakers },
          { side: 0, isNo: 0, tif: TIF_IMMEDIATE_OR_CANCEL, limitPriceBps: 500, maxLots: 10n }
        ),
      ], [charlie], "s7-charlie-close-bin");

      checkZeroDrift("Stage 7");
      return { txCount: 6, detail: "Opened Tranched Collar (0x32) + executed & closed Atomic 2-Leg Perp+Predict Pair (0x46), drift=0" };
    });

    // =========================================================================
    // STAGE 8: Real-World DCR Dispute & Council Finalization (`0x21` -> `0x22` -> `0x23` -> `0x43`)
    // =========================================================================
    await runStage(8, "Real-World DCR Challenge Freeze -> Council Slash -> Redemption", "0x07A -> 0x33/0x4A -> 0x21 -> 0x22 -> 0x23 -> 0x43", async () => {
      const mId = 0x8102;
      const { address: mP, bump: mB } = deriveMarketStatePda(mId, PROGRAM_ID);
      const { address: sP, bump: sB } = deriveCompactSlabPda(mId, PROGRAM_ID);
      await sendIxs([
        buildInitCompactBinaryMarketInstruction(
          { creatorOrPayer: creator.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, creatorMargin: mPda(creator) },
          { marketId: mId, resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR, marketBump: mB, slabBump: sB, expiryTsS: clockTsS + 3_600n, bondMicroUsdc: 0n, resolutionSpecHash: sha256("dcr-dispute-test") }
        ),
      ], [creator], "s8-init");

      await sendIxs([
        buildPlaceCompactSlabOrderInstruction(
          { traderOrDelegate: alice.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, marginAccount: mPda(alice) },
          { side: 1, isNo: 0, priceCents: 50, qtyLots: 15n, clientId: 901n }
        ),
      ], [alice], "s8-alice-bid");
      await sendIxs([
        buildExecuteCompactSlabTradeInstruction(
          { taker: bob.publicKey, globalConfig: globalPda, marketOrHyperMarket: mP, compactSlab: sP, takerMargin: mPda(bob), makerAccounts: [mPda(alice)] },
          { side: 1, isNo: 1, limitPriceCents: 55, tif: TIF_IMMEDIATE_OR_CANCEL, maxLots: 15n }
        ),
      ], [bob], "s8-bob-buy-no");

      // 3-of-5 TEE Propose YES (`0x21`, $5k bond)
      const ev = sha256("dcr-dispute-ev");
      const msg = encodeDcrAttestationMessage({
        marketPubkey: mP.toBytes(),
        resolutionSpecHash: sha256("dcr-dispute-test"),
        outcomeBps: 10_000,
        evidenceHash: ev,
        attestationTsS: clockTsS,
      });
      const edIx = buildEd25519SigVerifyInstruction(
        teeQuorum.map((kp) => ({ publicKey: kp.publicKey.toBytes(), signature: signEd25519WithSeed(kp.secretKey.subarray(0, 32), msg), message: msg }))
      );
      await sendIxs([
        edIx,
        buildSubmitDcrFastTrackInstruction(
          { proposer: alice.publicKey, globalConfig: globalPda, marketState: mP, proposerMarginOrUsdc: mPda(alice), marketUsdcVault: insuranceVaultPk, sysvarInstructions: SYSVAR_INSTRUCTIONS_ID, extraMarkets: [deriveMarketStatePda(3, PROGRAM_ID).address] },
          { outcomeBps: 10_000, ed25519IxIdx: 0, evidenceHash: ev }
        ),
      ], [alice], "s8-propose");

      // Bob Challenges (`0x22`, $10k bond -> CIRCUIT_BREAKER_FROZEN!)
      await sendIxs([
        buildChallengeDcrProposalInstruction(
          { challenger: bob.publicKey, globalConfig: globalPda, marketState: mP, challengerMarginOrUsdc: mPda(bob), marketUsdcVault: insuranceVaultPk },
          { counterOutcomeBps: 0 }
        ),
      ], [bob], "s8-challenge");

      const mFrozen = decodeMarketState(rt.arena.readAccount(mP.toBytes())!);
      assert(mFrozen.dcrState === 2, `Expected DCR_STATE_CIRCUIT_BREAKER_FROZEN (2), got ${mFrozen.dcrState}`);

      // Council adjudicates upholding Proposer (`0x23` with council Merkle proof; genesis 1-leaf root = admin)
      const councilKp = adminKp;
      await sendIxs([
        buildFinalizeDcrResolutionInstruction(
          {
            caller: councilKp.publicKey,
            globalConfig: globalPda,
            marketState: mP,
            marketUsdcVault: insuranceVaultPk,
            winnerMarginOrUsdc: mPda(alice),
            insuranceVault: insuranceVaultPk,
            orderbookSlab: sP,
          },
          { finalOutcomeBps: 10_000, councilApproveChallenge: false, councilMerkleProof: [] }
        ),
      ], [councilKp], "s8-council-finalize");

      // Alice redeems +$15.00 & Bob clears (`0x43`)
      const aPre = readMargin(alice.publicKey).usdcBalanceMicro;
      await sendIxs([
        buildRedeemResolvedOutcomeInstruction({ owner: alice.publicKey, globalConfig: globalPda, marketState: mP, marginAccount: mPda(alice) }, { marketId: mId }),
      ], [alice], "s8-alice-redeem");
      assert(readMargin(alice.publicKey).usdcBalanceMicro - aPre === 15_000_000n, "Alice +$15 payout mismatch");
      await sendIxs([
        buildRedeemResolvedOutcomeInstruction({ owner: bob.publicKey, globalConfig: globalPda, marketState: mP, marginAccount: mPda(bob) }, { marketId: mId }),
      ], [bob], "s8-bob-redeem");

      checkZeroDrift("Stage 8");
      return { txCount: 8, detail: "3-of-5 TEE Propose ($5k) -> Challenge Freeze ($10k) -> Council Finalize & Slash -> +$15.00 Redeemed, drift=0" };
    });

    // =========================================================================
    // STAGE 9: Withdrawable Safety Vault LP (`0x05` `VaultWithdrawExt`, +24h Cooldown)
    // =========================================================================
    await runStage(9, "Withdrawable Safety Vault LP (Deposit -> 24h Cooldown -> Withdraw)", "0x05 VaultWithdrawExt", async () => {
      const mlpVault = deriveLiquidityVaultPda(VAULT_KIND_BACKSTOP_MLP, 0, PROGRAM_ID).address;
      const lpPosMlp = deriveLpPositionPda(mlpVault, lpUser.publicKey, PROGRAM_ID).address;
      // Pre-allocate empty LpPosition PDA in host arena (on SBF `ensure_pda_allocated` creates it automatically)
      rt.arena.upsertAccount(lpPosMlp.toBytes(), PROGRAM_ID.toBytes(), 2_000_000n, false, true, new Uint8Array(128));
      const beforeBal = readMargin(lpUser.publicKey).usdcBalanceMicro;

      // Deposit $1,000 into BackstopMlpVault
      await sendIxs([
        buildVaultLpDepositOrWithdrawInstruction(
          { lpAuthority: lpUser.publicKey, globalConfig: globalPda, liquidityVault: mlpVault, lpMargin: mPda(lpUser), lpPosition: lpPosMlp },
          { vaultKind: VAULT_KIND_BACKSTOP_MLP, marketId: 0, depositAmountMicroUsdc: 1_000_000_000n, isWithdraw: false }
        ),
      ], [lpUser], "s9-mlp-lp-deposit");

      const lpPosRaw = rt.arena.readAccount(lpPosMlp.toBytes())!;
      const mintedShares = new DataView(lpPosRaw.buffer, lpPosRaw.byteOffset).getBigUint64(0x48, true);
      assert(mintedShares > 0n, "Expected NAV-proportional BackstopMLP LP shares > 0");

      // Advance past 24h cooldown (86,405s) and withdraw 100% of shares back to MarginAccount!
      await advanceClock(86_405n);
      await sendIxs([
        buildVaultLpDepositOrWithdrawInstruction(
          { lpAuthority: lpUser.publicKey, globalConfig: globalPda, liquidityVault: mlpVault, lpMargin: mPda(lpUser), lpPosition: lpPosMlp },
          { vaultKind: VAULT_KIND_BACKSTOP_MLP, marketId: 0, depositAmountMicroUsdc: mintedShares, isWithdraw: true }
        ),
      ], [lpUser], "s9-mlp-lp-withdraw");

      const afterBal = readMargin(lpUser.publicKey).usdcBalanceMicro;
      assert(beforeBal - afterBal <= 10n, `Unexpected Safety Vault LP round-trip loss: ${beforeBal - afterBal}`);
      checkZeroDrift("Stage 9");
      return { txCount: 2, detail: `Deposited $1,000 into BackstopMlpVault (minted ${mintedShares} shares) -> withdrew cleanly post-24h cooldown, drift=0` };
    });

    // =========================================================================
    // STAGE 10: Full User Withdrawal Back to External SPL Wallets (`0x42`)
    // =========================================================================
    await runStage(10, "Full User Exit — Withdraw Remaining USDC Back to External Wallets", "0x42 Withdraw", async () => {
      let txs = 0;
      let totalWithdrawn = 0n;
      for (const [label, kp] of [["Bob", bob], ["Charlie", charlie], ["LP_User", lpUser], ["Creator", creator]] as const) {
        const mAcc = readMargin(kp.publicKey);
        const bal = mAcc.usdcBalanceMicro;
        assert(bal > 0n, `Expected positive balance for ${label}`);
        const extraIds = new Set<number>();
        for (const p of mAcc.perpPositions) if (p.marketId > 0 && p.baseLots !== 0n) extraIds.add(p.marketId);
        for (const o of mAcc.outcomePositions) if (o.marketId > 0 && (o.yesLots > 0n || o.noLots > 0n)) extraIds.add(o.marketId);
        const extraMarkets = [...extraIds].map((id) => deriveMarketStatePda(id, PROGRAM_ID).address);
        const ata = userUsdcAta.get(kp.publicKey.toBase58())!;
        const ataBefore = readTokenBal(ata);
        await sendIxs([
          buildDepositOrWithdrawMarginInstruction(
            {
              owner: kp.publicKey,
              globalConfig: globalPda,
              marginAccount: mPda(kp),
              userTokenAccount: ata,
              vaultTokenAccount: insuranceVaultPk,
              tokenProgram: SPL_TOKEN_PROGRAM_ID,
              extraMarkets,
            },
            { isDeposit: 0, assetId: 0, amount: bal, subaccountId: 0 }
          ),
        ], [kp], `s10-withdraw-${label}`);
        assert(readMargin(kp.publicKey).usdcBalanceMicro === 0n, `${label} MarginAccount not drained to 0`);
        assert(readTokenBal(ata) === ataBefore + bal, `${label} external SPL USDC ATA mismatch`);
        totalWithdrawn += bal;
        txs += 1;
      }
      checkZeroDrift("Stage 10");
      return { txCount: txs, detail: `4 accounts withdrew 100% ($${(Number(totalWithdrawn) / 1e6).toFixed(2)} USDC) cleanly back to external SPL wallets, drift=0` };
    });

    // =========================================================================
    // STAGE 11: Gateway REST / WebSocket Audit & Global Conservation Proof
    // =========================================================================
    await runStage(11, "Live Gateway REST/WS Audit & Global Conservation Proof", "GET /api/health + WS", async () => {
      const hRes = await fetch(`${BASE_URL}/api/health`);
      const health = (await hRes.json()) as {
        status?: string;
        conservationDriftMicro?: string;
        vaultConservationOk?: boolean;
        slabIntegrityOk?: boolean;
      };
      assert(health.conservationDriftMicro === "0", `Gateway health drift != 0: ${health.conservationDriftMicro}`);
      assert(health.vaultConservationOk === true, "vaultConservationOk !== true");
      assert(health.slabIntegrityOk === true, "slabIntegrityOk !== true");

      // WebSocket live connection check
      const wsGotMsg = await new Promise<boolean>((resolveWs) => {
        const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
        const timer = setTimeout(() => { ws.close(); resolveWs(false); }, 3000);
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "subscribe", marketId: 1 }));
        };
        ws.onmessage = () => {
          clearTimeout(timer);
          ws.close();
          resolveWs(true);
        };
        ws.onerror = () => {
          clearTimeout(timer);
          resolveWs(false);
        };
      });
      assert(wsGotMsg, "WebSocket failed to deliver live market update");
      checkZeroDrift("Stage 11 FINAL");
      return { txCount: 0, detail: `GET /api/health OK (drift=0, vaultOk=true, slabOk=true) + live WebSocket verified` };
    });

    const passed = results.filter((r) => r.ok).length;
    console.log("\n========================================================================");
    console.log(`  RESULT: ${passed}/${results.length} STAGES PASSED | ${totalTxs} EXECUTED TXS | CONSERVATION DRIFT = 0 uUSDC`);
    console.log("========================================================================");
  } finally {
    rt.stop();
  }
}

main().catch((err) => {
  console.error("\nFATAL:", err);
  process.exit(1);
});
