import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, PublicKey } from "../src/solana_lite";
import { SvmArena } from "../src/ffi";
import {
  COMPACT_SLAB_SIZE,
  DISC_COMPACT_SLAB,
  DISC_HYPER_SIMPLEX_MARKET,
  DISC_MARKET_STATE,
  HYPER_SIMPLEX_MARKET_SIZE,
  MARKET_STATE_SIZE,
} from "../src/decoders";
import { CommunityMetadataStore, computeCommunityMetadataHashHex } from "../src/metadata_store";
import { SolanaProgramSync } from "../src/rpc_sync";
import { MERIDIAN_PROGRAM_ID, MERIDIAN_PROGRAM_ID_BYTES } from "../src/pda";
import { startIndexerServer } from "../src/server";

describe("Phase 1 / 2 / 3 Indexer Hardening & Hyper-Simplex Projection", () => {
  test("P0-9: listAccountsByDisc handles >512 accounts and readSmallIntoScratch reads 4KB HyperSimplex & 9.2KB CompactSlab", () => {
    const arena = new SvmArena();
    try {
      // Upsert 600 dummy MarketState accounts (exceeding legacy 512 cap)
      const mktBuf = new Uint8Array(MARKET_STATE_SIZE);
      new DataView(mktBuf.buffer).setBigUint64(0, DISC_MARKET_STATE, true);
      for (let i = 0; i < 600; i += 1) {
        const pk = new Uint8Array(32);
        new DataView(pk.buffer).setUint32(0, i + 1, true);
        arena.upsertAccount(pk, MERIDIAN_PROGRAM_ID_BYTES, 1_000_000n, false, true, mktBuf);
      }
      const listed = arena.listAccountsByDisc(DISC_MARKET_STATE);
      expect(listed.length).toBe(600);

      // Upsert 4,096 B HyperSimplexMarket and 9,264 B CompactBinarySlab
      const hmPk = Keypair.generate().publicKey.toBytes();
      const hmBuf = new Uint8Array(HYPER_SIMPLEX_MARKET_SIZE);
      new DataView(hmBuf.buffer).setBigUint64(0, DISC_HYPER_SIMPLEX_MARKET, true);
      new DataView(hmBuf.buffer).setUint32(0x148, 4242, true);
      new DataView(hmBuf.buffer).setUint8(0x156, 36);
      arena.upsertAccount(hmPk, MERIDIAN_PROGRAM_ID_BYTES, 30_000_000n, false, true, hmBuf);

      const csPk = Keypair.generate().publicKey.toBytes();
      const csBuf = new Uint8Array(COMPACT_SLAB_SIZE);
      new DataView(csBuf.buffer).setBigUint64(0, DISC_COMPACT_SLAB, true);
      arena.upsertAccount(csPk, MERIDIAN_PROGRAM_ID_BYTES, 65_000_000n, false, true, csBuf);

      const readHm = arena.readSmallIntoScratch(hmPk, HYPER_SIMPLEX_MARKET_SIZE);
      expect(readHm).not.toBeNull();
      expect(readHm!.byteLength).toBe(HYPER_SIMPLEX_MARKET_SIZE);

      const readCs = arena.readSmallIntoScratch(csPk, COMPACT_SLAB_SIZE);
      expect(readCs).not.toBeNull();
      expect(readCs!.byteLength).toBe(COMPACT_SLAB_SIZE);
    } finally {
      arena.destroy();
    }
  });

  test("P0-9: SolanaProgramSync chunks getMultipleAccounts into batches <= 100 for 150+ markets", async () => {
    const arena = new SvmArena();
    const seenBatchSizes: number[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: unknown[];
      };
      if (body.method === "getMultipleAccounts") {
        const keys = (body.params?.[0] as string[]) ?? [];
        seenBatchSizes.push(keys.length);
        if (keys.length > 100) {
          return new Response(
            JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Too many inputs provided; max 100" } }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { context: { slot: 999 }, value: keys.map(() => null) },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: 999 }), { status: 200 });
    }) as typeof fetch;

    try {
      const sync = new SolanaProgramSync({
        rpcUrl: "http://127.0.0.1:18899",
        programId: MERIDIAN_PROGRAM_ID,
        arena,
      });
      // Inject 150 distinct market vaults via private map
      const map = (sync as unknown as { marketVaultPks: Map<number, string> }).marketVaultPks;
      for (let i = 1; i <= 150; i += 1) {
        map.set(i, Keypair.generate().publicKey.toBase58());
      }
      const balances = await sync.fetchVaultBalances();
      expect(balances.slot).toBe(999);
      expect(Object.keys(balances.marketVaultUsdcByMarketId).length).toBe(150);
      expect(seenBatchSizes.length).toBe(2); // 100 + 52 (2 core vaults + 150 market vaults = 152)
      expect(seenBatchSizes.every((n) => n <= 100)).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
      arena.destroy();
    }
  });

  test("P1-7: CommunityMetadataStore.upsertAsync serializes concurrent writes atomically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-meta-async-"));
    const storePath = join(dir, "community-markets.json");
    try {
      const store = new CommunityMetadataStore(storePath);
      const writes = Array.from({ length: 12 }, (_, idx) => {
        const marketId = 0x8100 + idx;
        const meta = {
          version: "MeridianMarketMetaV1" as const,
          marketId,
          marketPubkey: Keypair.generate().publicKey.toBase58(),
          symbol: `TEST-${idx}`,
          title: `Concurrent Test Market ${idx}`,
          slug: `concurrent-test-${idx}`,
          category: "Community",
          creatorPubkey: Keypair.generate().publicKey.toBase58(),
          createdAtTsS: 1_800_000_000 + idx,
        };
        return store.upsertAsync({
          metadata: meta,
          sha256Hex: computeCommunityMetadataHashHex(meta),
          verifiedBy: "onchain_hash",
        });
      });
      const results = await Promise.all(writes);
      expect(results.every((r) => r.ok)).toBe(true);

      const reloaded = new CommunityMetadataStore(storePath);
      expect(reloaded.getAll().length).toBe(12);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Phase 1: GET /api/hyper-markets and /api/hyper-markets/:eventId serve decoded 36-outcome HyperSimplexMarket", async () => {
    const rt = startIndexerServer({ port: 0, richDemo: false, metadataStorePath: null });
    try {
      const hmPk = Keypair.generate().publicKey;
      const hmBuf = new Uint8Array(HYPER_SIMPLEX_MARKET_SIZE);
      const v = new DataView(hmBuf.buffer);
      v.setBigUint64(0x000, DISC_HYPER_SIMPLEX_MARKET, true);
      v.setBigUint64(0x0b0, 500_000_000n, true);
      v.setUint32(0x148, 2028, true);
      v.setUint8(0x156, 36);
      v.setUint8(0x158, 1); // Active
      for (let j = 0; j < 36; j += 1) {
        v.setBigUint64(0x200 + j * 8, 1_800_000_000n, true);
        v.setUint16(0x400 + j * 2, j === 0 ? 280 : 277, true);
      }
      rt.arena.upsertAccount(hmPk.toBytes(), MERIDIAN_PROGRAM_ID_BYTES, 30_000_000n, false, true, hmBuf);

      const base = `http://127.0.0.1:${rt.server.port}`;
      const listRes = await fetch(`${base}/api/hyper-markets`);
      expect(listRes.status).toBe(200);
      const list = (await listRes.json()) as Array<{ eventId: number; nOutcomes: number; pubkey: string }>;
      expect(list.length).toBe(1);
      expect(list[0]!.eventId).toBe(2028);
      expect(list[0]!.nOutcomes).toBe(36);
      expect(list[0]!.pubkey).toBe(new PublicKey(hmPk.toBytes()).toBase58());

      const detailRes = await fetch(`${base}/api/hyper-markets/2028`);
      expect(detailRes.status).toBe(200);
      const detail = (await detailRes.json()) as { market: { eventId: number; nOutcomes: number }; position: unknown };
      expect(detail.market.eventId).toBe(2028);
      expect(detail.market.nOutcomes).toBe(36);
      expect(detail.position).toBeNull();
    } finally {
      rt.stop();
    }
  });
});
