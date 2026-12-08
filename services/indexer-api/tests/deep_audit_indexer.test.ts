import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  COMPACT_SLAB_SIZE,
  DISC_COMPACT_SLAB,
  MARKET_STATE_SIZE,
  ORDER_FLAG_ACTIVE,
  MakerPrefixIndex,
  decodeCompactSlabL2Book,
  decodeMarketState,
  decodeSlabL2Book,
} from "../src/decoders";
import { SolanaProgramSync } from "../src/rpc_sync";
import {
  ED25519_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveGlobalConfigPda,
  deriveMarginPda,
  deriveMarketPda,
  deriveSlabPda,
} from "../src/pda";
import { Keypair, PublicKey } from "../src/solana_lite";
import { buildEd25519IxData, signEd25519WithSeed } from "../src/genesis";
import { computeGatewayTxDigest, startIndexerServer } from "../src/server";
import type { SvmArena } from "../src/ffi";

function sha256U8(input: string): Uint8Array {
  return Uint8Array.from(createHash("sha256").update(input).digest());
}

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

describe("Deep Audit Indexer Regressions (P1-8)", () => {
  test("P1-8: decodeCompactSlabL2Book & decodeSlabL2Book decode DISC_COMPACT_SLAB (9,264 B) orderbook levels accurately", () => {
    const buf = new Uint8Array(COMPACT_SLAB_SIZE);
    const dv = new DataView(buf.buffer);
    dv.setBigUint64(0x000, DISC_COMPACT_SLAB, true);
    dv.setUint16(0x048, 777, true); // market_id
    dv.setUint16(0x04a, 2, true); // active_order_count
    dv.setUint16(0x04c, 2, true); // bump_alloc_watermark
    dv.setUint16(0x04e, 0xffff, true); // free_list_head
    // bid_bitmap[0] @ 0x0F0: bit 45 (45c bid); ask_bitmap[0] @ 0x100: bit 52 (52c ask)
    dv.setBigUint64(0x0f0, 1n << 45n, true);
    dv.setBigUint64(0x100, 1n << 52n, true);
    // Compact ticks table @ 0x110 (8 B per tick): head_slot @ +0
    const TICKS_OFF = 0x110;
    const ORDERS_OFF = 0x430;
    for (let t = 0; t < 100; t += 1) {
      dv.setUint16(TICKS_OFF + t * 8, 0xffff, true);
      dv.setUint16(TICKS_OFF + t * 8 + 2, 0xffff, true);
    }
    dv.setUint16(TICKS_OFF + 45 * 8, 0, true); // tick 45c -> slot 0
    dv.setUint16(TICKS_OFF + 52 * 8, 1, true); // tick 52c -> slot 1
    // orders[0] @ 0x430 (32 B/slot): bid 45c, 25 lots, active
    const o0 = ORDERS_OFF;
    dv.setBigUint64(o0 + 0x00, 25n, true);
    dv.setBigUint64(o0 + 0x08, 1001n, true);
    dv.setBigUint64(o0 + 0x10, 0x1234n, true);
    dv.setUint16(o0 + 0x18, 4500, true);
    dv.setUint16(o0 + 0x1a, 0xffff, true);
    dv.setUint16(o0 + 0x1c, 0xffff, true);
    dv.setUint8(o0 + 0x1e, ORDER_FLAG_ACTIVE | 0x02);
    // orders[1] @ 0x450: ask 52c, 40 lots, active
    const o1 = ORDERS_OFF + 32;
    dv.setBigUint64(o1 + 0x00, 40n, true);
    dv.setBigUint64(o1 + 0x08, 1002n, true);
    dv.setBigUint64(o1 + 0x10, 0x5678n, true);
    dv.setUint16(o1 + 0x18, 5200, true);
    dv.setUint16(o1 + 0x1a, 0xffff, true);
    dv.setUint16(o1 + 0x1c, 0xffff, true);
    dv.setUint8(o1 + 0x1e, ORDER_FLAG_ACTIVE);

    const direct = decodeCompactSlabL2Book(buf, new MakerPrefixIndex(), 20);
    expect(direct.bids.length).toBe(1);
    expect(direct.bids[0]!.priceTick).toBe(4500);
    expect(direct.bids[0]!.clobDirectLots).toBe(25n);
    expect(direct.asks.length).toBe(1);
    expect(direct.asks[0]!.priceTick).toBe(5200);
    expect(direct.asks[0]!.clobDirectLots).toBe(40n);

    // Unified `decodeSlabL2Book` must auto-dispatch `DISC_COMPACT_SLAB` cleanly
    const viaUnified = decodeSlabL2Book(buf, new MakerPrefixIndex(), 20);
    expect(viaUnified.bids[0]!.priceTick).toBe(4500);
    expect(viaUnified.asks[0]!.priceTick).toBe(5200);
  });

  test("P1-8: SolanaProgramSync uses dataSize-filtered getProgramAccounts & prunes closed accounts", async () => {
    const upserted = new Map<string, Uint8Array>();
    const removed: string[] = [];
    const mockArena = {
      upsertAccount(pk: Uint8Array, _owner: Uint8Array, _lamports: bigint, _s: boolean, _e: boolean, data: Uint8Array) {
        upserted.set(Buffer.from(pk).toString("hex"), data);
      },
      removeAccount(pk: Uint8Array) {
        const hex = Buffer.from(pk).toString("hex");
        upserted.delete(hex);
        removed.push(hex);
      },
      setClock() {},
    } as unknown as SvmArena;

    const acctKey = Keypair.generate().publicKey;
    const seenFilters: unknown[] = [];
    let pass = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method: string;
        params?: unknown[];
      };
      if (body.method === "getSlot") {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 12345 }), {
          status: 200,
        });
      }
      if (body.method === "getProgramAccounts") {
        const cfg = (body.params?.[1] ?? {}) as { filters?: unknown[] };
        seenFilters.push(cfg.filters);
        const sizeFilter = (cfg.filters?.[0] as { dataSize?: number } | undefined)?.dataSize;
        // Pass 1: return 1 account (size 1024)
        // Pass 2: transient HTTP 429 failure on size 1024 -> MUST NOT prune live account!
        // Pass 3: full success with 0 accounts -> closed PDA MUST be pruned!
        if (pass === 2 && sizeFilter === 1024) {
          return new Response("Too Many Requests", { status: 429 });
        }
        if (pass === 1 && sizeFilter === 1024) {
          return new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: [
                {
                  pubkey: acctKey.toBase58(),
                  account: {
                    data: [Buffer.alloc(1024).toString("base64"), "base64"],
                    lamports: 5_000_000,
                    owner: MERIDIAN_PROGRAM_ID.toBase58(),
                    executable: false,
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: null }), { status: 200 });
    }) as typeof fetch;

    try {
      const sync = new SolanaProgramSync({
        rpcUrl: "http://127.0.0.1:8899",
        arena: mockArena,
      });

      pass = 1;
      await sync.bootstrapSnapshot();
      // Every single getProgramAccounts call MUST carry an explicit `dataSize` filter (NEVER unfiltered!)
      expect(seenFilters.length).toBeGreaterThanOrEqual(8);
      for (const flt of seenFilters) {
        expect(Array.isArray(flt)).toBe(true);
        expect((flt as Array<{ dataSize?: number }>)[0]?.dataSize).toBeGreaterThan(0);
      }
      expect(upserted.size).toBe(1);

      // Pass 2 (Round-2): transient 429 on `dataSize: 1024` MUST NOT mass-prune live accounts!
      pass = 2;
      await sync.bootstrapSnapshot();
      expect(upserted.size).toBe(1);
      expect(removed.length).toBe(0);

      // Pass 3: full success with account gone -> closed PDA MUST be pruned from arena!
      pass = 3;
      await sync.bootstrapSnapshot();
      expect(upserted.size).toBe(0);
      expect(removed.length).toBe(1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("P1-8: POST /api/chaos/run returns 403 in production mode without valid MERIDIAN_CHAOS_TOKEN", async () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevToken = process.env.MERIDIAN_CHAOS_TOKEN;
    process.env.NODE_ENV = "production";
    process.env.MERIDIAN_CHAOS_TOKEN = "audit-secret-token";

    const rt = startIndexerServer({ port: 0, richDemo: false });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      // Missing token -> 403 Forbidden
      const unauthRes = await fetch(`${baseUrl}/api/chaos/run`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ scenarioId: "conservation-audit" }),
      });
      expect(unauthRes.status).toBe(403);

      // Wrong token -> 403 Forbidden
      const wrongRes = await fetch(`${baseUrl}/api/chaos/run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-meridian-chaos-token": "wrong-token",
        },
        body: JSON.stringify({ scenarioId: "conservation-audit" }),
      });
      expect(wrongRes.status).toBe(403);

      // Valid token -> 200 OK
      const okRes = await fetch(`${baseUrl}/api/chaos/run`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-meridian-chaos-token": "audit-secret-token",
        },
        body: JSON.stringify({ scenarioId: "conservation-audit" }),
      });
      expect(okRes.status).toBe(200);
    } finally {
      rt.stop();
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevToken === undefined) delete process.env.MERIDIAN_CHAOS_TOKEN;
      else process.env.MERIDIAN_CHAOS_TOKEN = prevToken;
    }
  });

  test("Round-3 E2E (svm-bridge): NEW-P1-3 1-tx 0x06/0x07 non-admin launch & NEW-P1-6 cashback sweep conservation", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: false });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;

      // 1. NEW-P1-3: Non-admin creator launches BOTH 1-tx Hyper-Simplex (0x06) AND 1-tx Compact Binary (0x07)
      //    using exact CreateMarketStudio defaults (`resolutionKind: 2`, non-zero `resolutionSpecHash`,
      //    `marketId >= 0x8001` from `/api/markets/next-id`) against real `svm-bridge`!
      const userKp = Keypair.generate();
      const faucetRes = await fetch(`${baseUrl}/api/faucet`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          owner: userKp.publicKey.toBase58(),
          usdcAmountMicro: "5000000000", // $5,000
          solLamports: "0",
        }),
      });
      expect(faucetRes.status).toBe(200);
      const faucetJson = (await faucetRes.json()) as { ok: boolean; userUsdcAccount: string };
      expect(faucetJson.ok).toBe(true);
      const nextIdRes = (await (await fetch(`${baseUrl}/api/markets/next-id?count=2`)).json()) as {
        ok: boolean;
        startMarketId: number;
        marketIds: number[];
      };
      expect(nextIdRes.ok).toBe(true);
      expect(nextIdRes.startMarketId).toBeGreaterThanOrEqual(0x8001);

      const sendSignedTx = async (
        instructions: Array<{
          programId: string;
          accounts: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
          dataHex: string;
        }>,
        signers: Keypair[],
        nonce: string
      ) => {
        const digest = computeGatewayTxDigest(instructions, { aceOrdered: false, nonce });
        const signatures = signers.map((kp) => ({
          pubkey: kp.publicKey.toBase58(),
          signatureHex: toHex(signEd25519WithSeed(kp.secretKey.subarray(0, 32), digest)),
        }));
        const res = await fetch(`${baseUrl}/api/tx`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ instructions, nonce, signatures }),
        });
        return (await res.json()) as { ok: boolean; error?: string; errorCode?: number; errorMessage?: string };
      };

      const [globalPda] = deriveGlobalConfigPda();
      const [userMargin] = deriveMarginPda(userKp.publicKey, 0);
      // Deposit $5,000 into user's MarginAccount via `0x42`
      const depData = new Uint8Array(11);
      depData[0] = 0x42;
      depData[1] = 1; // is_deposit
      depData[2] = 0; // ASSET_USDC
      new DataView(depData.buffer).setBigUint64(3, 5_000_000_000n, true);
      const jDep = await sendSignedTx(
        [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: userMargin.toBase58(), isSigner: false, isWritable: true },
              { pubkey: faucetJson.userUsdcAccount, isSigner: false, isWritable: true },
              { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ],
            dataHex: toHex(depData),
          },
        ],
        [userKp],
        "r3-dep-1"
      );
      expect(jDep).toMatchObject({ ok: true });
      const expiryTsS = BigInt(Math.floor(Date.now() / 1000) + 48 * 3600);

      // 1a. NEW-P1-3: 1-tx Hyper-Simplex (0x06, 4 outcomes, DCR, 1 + 88 = 89 bytes)
      const hyperEventId = nextIdRes.marketIds[0]!;
      const evLe = Buffer.alloc(4);
      evLe.writeUInt32LE(hyperEventId, 0);
      const subLe = Buffer.alloc(2);
      subLe.writeUInt16LE(0, 0);
      const [hmPda, hmBump] = PublicKey.findProgramAddressSync(
        [Buffer.from("meridian_hyper_mkt"), evLe],
        MERIDIAN_PROGRAM_ID
      );
      const [hpPda] = PublicKey.findProgramAddressSync(
        [Buffer.from("meridian_hyper_pos"), evLe, userKp.publicKey.toBytes(), subLe],
        MERIDIAN_PROGRAM_ID
      );
      const bUsd = 50;
      const minSubMicro = BigInt(Math.ceil(bUsd * Math.log(4) * 1_000_000)) + 1_000_000n;
      const ix06Data = new Uint8Array(1 + 88);
      const v06 = new DataView(ix06Data.buffer);
      ix06Data[0] = 0x06;
      v06.setUint32(1 + 0, hyperEventId, true);
      v06.setUint32(1 + 4, 0, true); // pyth_lazer_feed_id
      ix06Data[1 + 8] = 4; // n_outcomes
      ix06Data[1 + 9] = 2; // RESOLUTION_NON_PARAMETRIC_DCR
      ix06Data[1 + 10] = 0; // risk_group_id
      ix06Data[1 + 11] = hmBump;
      v06.setUint16(1 + 12, 15, true); // taker_fee_bps
      v06.setUint16(1 + 14, 7_000, true); // lp_fee_share_bps
      v06.setBigInt64(1 + 16, expiryTsS, true);
      v06.setBigUint64(1 + 24, BigInt(bUsd) * 1_000_000n, true);
      v06.setBigUint64(1 + 32, minSubMicro, true);
      v06.setBigUint64(1 + 40, 0n, true); // creator_bond_micro
      v06.setUint16(1 + 48, 0, true); // creator_subaccount_id
      ix06Data[1 + 50] = 0; // flags
      ix06Data.set(sha256U8(`meridian:1tx:hyper:${hyperEventId}`), 1 + 56);

      const j06 = await sendSignedTx(
        [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: hmPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: userMargin.toBase58(), isSigner: false, isWritable: true },
              { pubkey: hpPda.toBase58(), isSigner: false, isWritable: true },
            ],
            dataHex: toHex(ix06Data),
          },
        ],
        [userKp],
        "r3-0x06-1"
      );
      expect(j06).toMatchObject({ ok: true });

      // 1b. NEW-P1-3: 1-tx Compact Binary (0x07 Mode A, DCR, marketId >= 0x8001)
      const compactMarketId = nextIdRes.marketIds[1]!;
      const mIdLe = Buffer.alloc(2);
      mIdLe.writeUInt16LE(compactMarketId, 0);
      const [cmPda, cmBump] = deriveMarketPda(compactMarketId);
      const [csPda, csBump] = PublicKey.findProgramAddressSync(
        [Buffer.from("meridian_compact_slab"), mIdLe],
        MERIDIAN_PROGRAM_ID
      );
      const ix07Data = new Uint8Array(1 + 96);
      const v07 = new DataView(ix07Data.buffer);
      ix07Data[0] = 0x07;
      v07.setUint16(1 + 0, compactMarketId, true);
      ix07Data[1 + 2] = 0; // risk_group_id
      ix07Data[1 + 3] = 2; // RESOLUTION_NON_PARAMETRIC_DCR
      ix07Data[1 + 4] = 0; // comparison_op
      ix07Data[1 + 5] = cmBump;
      ix07Data[1 + 6] = csBump;
      ix07Data[1 + 7] = 0; // outcome_idx
      v07.setUint32(1 + 8, 0, true); // hyper_event_id == 0 (Mode A)
      v07.setUint32(1 + 12, 0, true); // pyth_lazer_feed_id
      v07.setUint16(1 + 16, 15, true); // base_taker_fee_bps
      v07.setInt16(1 + 18, 0, true); // base_maker_rebate_bps
      v07.setUint16(1 + 20, 5_000, true); // init_mark_prob_bps
      v07.setUint16(1 + 22, 0, true); // creator_subaccount_id
      v07.setBigInt64(1 + 24, expiryTsS, true);
      v07.setBigUint64(1 + 32, 0n, true);
      v07.setBigUint64(1 + 40, 0n, true);
      v07.setBigUint64(1 + 48, 0n, true);
      v07.setBigUint64(1 + 56, 0n, true);
      ix07Data.set(sha256U8(`meridian:1tx:compact:${compactMarketId}`), 1 + 64);

      const j07 = await sendSignedTx(
        [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: cmPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: csPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: userMargin.toBase58(), isSigner: false, isWritable: true },
            ],
            dataHex: toHex(ix07Data),
          },
        ],
        [userKp],
        "r3-0x07-1"
      );
      expect(j07).toMatchObject({ ok: true });
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(0n);

      // 2. NEW-P1-1: Real V2 VRF `0x41 BatchUpdateMarket` (3-of-5 TEE quorum, hashing payload[..base_len]
      //    excluding opcode + trailing vrfIxIdx, with ONLY tee0 as top-level tx co-signer!) against live `svm-bridge`!
      const [mkt1Pk0] = deriveMarketPda(1);
      const [slab1Pk] = deriveSlabPda(1);
      const m1SlabPreVrf = rt.arena.readAccount(slab1Pk.toBytes())!;
      const m1SlabDv = new DataView(m1SlabPreVrf.buffer, m1SlabPreVrf.byteOffset);
      const vrfSeqPre = m1SlabDv.getBigUint64(0x80, true);
      const baseGlobalTick = Number(m1SlabDv.getBigInt64(0x30, true));
      const m1Decoded = decodeMarketState(rt.arena.readSmallIntoScratch(mkt1Pk0.toBytes(), MARKET_STATE_SIZE)!);
      const markTick = Math.max(1, Number((m1Decoded.markPriceQ64 >> 64n) / BigInt(m1Decoded.tickSizeMicroUsdc || 10_000)));
      const bidPhys = Math.max(1, markTick - 50 - baseGlobalTick);
      // opcode(1) + BatchUpdateHeader(3: n_cancels=0, n_posts=1, n_takes=0) + PlaceMakerArgs(22) + vrfIxIdx(1) = 27 B
      const ix41Data = new Uint8Array(1 + 3 + 22 + 1);
      const v41 = new DataView(ix41Data.buffer);
      ix41Data[0] = 0x41;
      ix41Data[1] = 0; // n_cancels
      ix41Data[2] = 1; // n_posts
      ix41Data[3] = 0; // n_takes
      ix41Data[4] = 1;
      ix41Data[5] = 0;
      v41.setUint16(6, bidPhys, true);
      v41.setBigUint64(8, 1n, true);
      v41.setBigUint64(16, 90_001n, true);
      ix41Data[24] = 0x04; // ORDER_FLAG_POST_ONLY
      ix41Data[25] = 0;
      ix41Data[26] = 0; // trailing vrfIxIdx = 0
      const teeQuorum = rt.genesis.teeEnclaveKeypairs.slice(0, 3);
      rt.arena.upsertAccount(
        teeQuorum[0]!.publicKey.toBytes(),
        new Uint8Array(32),
        1_000_000n,
        true,
        false,
        new Uint8Array(0)
      );

      // 2a. Negative check: OLD buggy hash including trailing `vrfIxIdx` MUST fail with 6019!
      const buggyVrfMsg = new Uint8Array(96);
      buggyVrfMsg.set(new TextEncoder().encode("MERIDIAN_RPI_V2\0"), 0);
      buggyVrfMsg.set(mkt1Pk0.toBytes(), 16);
      const buggyView = new DataView(buggyVrfMsg.buffer);
      buggyView.setBigUint64(48, 0n, true);
      buggyView.setBigUint64(56, vrfSeqPre, true);
      buggyVrfMsg.set(Uint8Array.from(createHash("sha256").update(ix41Data.subarray(1)).digest()), 64);
      const buggyEdIx = buildEd25519IxData(
        teeQuorum.map((kp) => kp.publicKey.toBytes()),
        teeQuorum.map((kp) => signEd25519WithSeed(kp.secretKey.subarray(0, 32), buggyVrfMsg)),
        buggyVrfMsg
      );
      const jVrfBad = await sendSignedTx(
        [
          { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], dataHex: toHex(buggyEdIx) },
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: false },
              { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: mkt1Pk0.toBase58(), isSigner: false, isWritable: true },
              { pubkey: slab1Pk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: userMargin.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
              { pubkey: teeQuorum[0]!.publicKey.toBase58(), isSigner: true, isWritable: false },
            ],
            dataHex: toHex(ix41Data),
          },
        ],
        [userKp, teeQuorum[0]!],
        "r3-vrf-bad"
      );
      expect(jVrfBad.ok).toBe(false);
      expect(jVrfBad.errorCode).toBe(6019);

      // 2b. Fixed NEW-P1-1 hash (`subarray(1, length - 1)`) + single `tee0` co-signer MUST succeed!
      const batchPayload = ix41Data.subarray(1, ix41Data.length - 1);
      const vrfMsg = new Uint8Array(96);
      vrfMsg.set(new TextEncoder().encode("MERIDIAN_RPI_V2\0"), 0);
      vrfMsg.set(mkt1Pk0.toBytes(), 16);
      const vrfView = new DataView(vrfMsg.buffer);
      vrfView.setBigUint64(48, 0n, true); // host read_clock_slot(0) == 0
      vrfView.setBigUint64(56, vrfSeqPre, true);
      vrfMsg.set(Uint8Array.from(createHash("sha256").update(batchPayload).digest()), 64);
      const edIxData = buildEd25519IxData(
        teeQuorum.map((kp) => kp.publicKey.toBytes()),
        teeQuorum.map((kp) => signEd25519WithSeed(kp.secretKey.subarray(0, 32), vrfMsg)),
        vrfMsg
      );
      const vrfIxs = [
        { programId: ED25519_PROGRAM_ID.toBase58(), accounts: [], dataHex: toHex(edIxData) },
        {
          programId: MERIDIAN_PROGRAM_ID.toBase58(),
          accounts: [
            { pubkey: userKp.publicKey.toBase58(), isSigner: true, isWritable: false },
            { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
            { pubkey: mkt1Pk0.toBase58(), isSigner: false, isWritable: true },
            { pubkey: slab1Pk.toBase58(), isSigner: false, isWritable: true },
            { pubkey: userMargin.toBase58(), isSigner: false, isWritable: true },
            { pubkey: SYSVAR_INSTRUCTIONS_ID.toBase58(), isSigner: false, isWritable: false },
            // ONLY tee0 as top-level tx co-signer (NOT tee1 or tee2!)
            { pubkey: teeQuorum[0]!.publicKey.toBase58(), isSigner: true, isWritable: false },
          ],
          dataHex: toHex(ix41Data),
        },
      ];
      const jVrf = await sendSignedTx(vrfIxs, [userKp, teeQuorum[0]!], "r3-vrf-1");
      expect(jVrf).toMatchObject({ ok: true });
      const vrfSeqPost = new DataView(
        rt.arena.readAccount(slab1Pk.toBytes())!.buffer
      ).getBigUint64(0x80, true);
      expect(vrfSeqPost).toBe(vrfSeqPre + 1n);

      // 3. NEW-P1-6: Sweep resolved Perp market's protocol_fee + cashback_pool_micro_usdc via `0x04`
      //    and verify `svm-bridge` conservation drift stays unchanged (exact cashback subtraction)!
      const [mkt1Pk] = deriveMarketPda(1);
      const mkt1Raw = rt.arena.readSmallIntoScratch(mkt1Pk.toBytes(), MARKET_STATE_SIZE);
      expect(mkt1Raw).not.toBeNull();
      const mkt1Copy = new Uint8Array(mkt1Raw!);
      const mv = new DataView(mkt1Copy.buffer);
      mv.setUint8(0x00c, 4); // MARKET_STATUS_RESOLVED
      const cashbackOff = 0x2b8 + 36 * 8;
      const prevCb = mv.getBigUint64(cashbackOff, true);
      mv.setBigUint64(cashbackOff, prevCb + 2_500_000n, true);
      rt.arena.upsertAccount(mkt1Pk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 7_500_000n, false, true, mkt1Copy);
      const driftBeforeSweep = rt.arena.verifyConservation().driftMicroUsdc;

      const [tlPda, tlBump] = PublicKey.findProgramAddressSync(
        [Buffer.from("meridian_gov_timelock")],
        MERIDIAN_PROGRAM_ID
      );
      const ix04Data = new Uint8Array(1 + 48);
      ix04Data[0] = 0x04;
      ix04Data[1 + 0] = 7; // GOV_ACTION_SWEEP_PROTOCOL_FEES
      ix04Data[1 + 3] = tlBump;
      const j04 = await sendSignedTx(
        [
          {
            programId: MERIDIAN_PROGRAM_ID.toBase58(),
            accounts: [
              { pubkey: rt.genesis.adminKeypair.publicKey.toBase58(), isSigner: true, isWritable: true },
              { pubkey: globalPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: tlPda.toBase58(), isSigner: false, isWritable: true },
              { pubkey: mkt1Pk.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.insuranceVault.toBase58(), isSigner: false, isWritable: true },
              { pubkey: rt.genesis.adminUsdcAccount.toBase58(), isSigner: false, isWritable: true },
              { pubkey: SPL_TOKEN_PROGRAM_ID.toBase58(), isSigner: false, isWritable: false },
            ],
            dataHex: toHex(ix04Data),
          },
        ],
        [rt.genesis.adminKeypair],
        "r3-0x04-1"
      );
      expect(j04).toMatchObject({ ok: true });
      const afterSweep = rt.arena.readSmallIntoScratch(mkt1Pk.toBytes(), MARKET_STATE_SIZE)!;
      expect(new DataView(afterSweep.buffer).getBigUint64(cashbackOff, true)).toBe(0n);
      // Verify `0x04` cashback sweep produced ZERO additional conservation drift!
      expect(rt.arena.verifyConservation().driftMicroUsdc).toBe(driftBeforeSweep);
    } finally {
      rt.stop();
    }
  });
});
