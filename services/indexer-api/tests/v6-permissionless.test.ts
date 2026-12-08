import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "../src/solana_lite";
import {
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATE_SIZE,
  MICRO_FLAG_EMERGENCY_VOIDED,
  MICRO_FLAG_ISOLATED,
  ORDERBOOK_SLAB_SIZE,
  OR_FLAG_ENABLED,
  RESOLUTION_PARAMETRIC_PYTH,
  SIMPLEX_FLAG_EMERGENCY_VOID,
  SIMPLEX_FLAG_ENABLED,
  decodeMarketState,
  decodeSlabHeaderGate5,
} from "../src/decoders";
import {
  CommunityMetadataStore,
  computeCommunityMetadataHashHex,
  type CommunityMarketMetadataV1,
} from "../src/metadata_store";
import { signEd25519WithSeed } from "../src/genesis";
import {
  deriveMarginPda,
  deriveMarketPda,
  deriveMarketVaultPda,
  deriveSlabPda,
  pubkeyPrefixU64,
} from "../src/pda";
import { startIndexerServer } from "../src/server";

describe("MERIDIAN V6.2 Indexer API — Universal Permissionless Markets", () => {
  test("[P0-A] decodeMarketState Simplex guard & decodeSlabHeaderGate5 microCreatedTsS / isEmergencyVoided", () => {
    const rawMkt = new Uint8Array(MARKET_STATE_SIZE);
    const mv = new DataView(rawMkt.buffer);
    mv.setBigUint64(0x00, DISC_MARKET_STATE, true);
    mv.setUint16(0x08, 0x8021, true);
    mv.setUint8(0x0a, INSTRUMENT_BINARY_OUTCOME);
    const R = 0x2b8;
    mv.setBigUint64(R + 31 * 8, 0b0111n, true);
    mv.setBigUint64(R + 32 * 8, 250_000_000n, true);
    mv.setBigUint64(R + 33 * 8, 250_000_000n, true);
    mv.setBigUint64(R + 34 * 8, 222_500_000n, true);
    mv.setBigUint64(R + 35 * 8, 0xabcdef1234567890n | BigInt(OR_FLAG_ENABLED), true);
    mv.setUint16(R + 39 * 8, 0x8020, true);
    mv.setUint8(R + 39 * 8 + 2, (1 << 4) | 3);
    mv.setUint16(R + 39 * 8 + 3, 0x8020, true);
    mv.setUint8(R + 39 * 8 + 5, SIMPLEX_FLAG_ENABLED | SIMPLEX_FLAG_EMERGENCY_VOID);
    mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED | MICRO_FLAG_EMERGENCY_VOIDED, true);

    const dm = decodeMarketState(rawMkt);
    expect(dm.isSimplexMarket).toBe(true);
    expect(dm.simplexEmergencyVoid).toBe(true);
    expect(dm.isEmergencyVoided).toBe(true);
    expect(dm.simplexInitMask).toBe(0b0111);
    expect(dm.upperStrikeMicroUsdc).toBe(250_000_000n);
    expect(dm.simplexSettledSpotMicro).toBe(222_500_000n);
    // [P0-A] OR-pm-AMM MUST be forced disabled on Simplex!
    expect(dm.orEnabled).toBe(false);
    expect(dm.orFlags).toBe(0);
    expect(dm.orZOffsetQ64).toBe(0n);

    const rawSlab = new Uint8Array(ORDERBOOK_SLAB_SIZE);
    const sv = new DataView(rawSlab.buffer);
    sv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
    sv.setBigUint64(0xb8, BigInt(MICRO_FLAG_ISOLATED | MICRO_FLAG_EMERGENCY_VOIDED) << 56n, true);
    sv.setBigInt64(0xd8, 1_765_000_321n, true);
    const gate5 = decodeSlabHeaderGate5(rawSlab);
    expect(gate5.microSlab.isEmergencyVoided).toBe(true);
    expect(gate5.microSlab.microCreatedTsS).toBe(1_765_000_321);
  });

  test("GET /api/markets/next-id + POST /api/markets/metadata (SHA-256 hash & creator Ed25519 signature) + disk persistence", async () => {
    const storePath = join(tmpdir(), `meridian-v6-meta-${process.pid}-${Date.now()}.json`);
    const rt = startIndexerServer({ port: 0, richDemo: false, metadataStorePath: storePath });
    const baseUrl = `http://127.0.0.1:${rt.server.port}`;

    try {
      // 1. Contiguous next-id allocator starts at 0x8001 (32769) when no community markets exist
      const next1 = (await (await fetch(`${baseUrl}/api/markets/next-id?count=1`)).json()) as {
        ok: boolean;
        startMarketId: number;
        marketIds: number[];
        simplexGroupId: number;
      };
      expect(next1.ok).toBe(true);
      expect(next1.startMarketId).toBe(0x8001);
      expect(next1.marketIds).toEqual([0x8001]);
      expect(next1.simplexGroupId).toBe(0x8001);

      // 2. Seed an on-chain community Binary market #0x8001 with committed SHA-256 `resolution_spec_hash`
      const mktIdHash = 0x8001;
      const [mktPk] = deriveMarketPda(mktIdHash, rt.programId);
      const [slabPk] = deriveSlabPda(mktIdHash, rt.programId);
      const [vaultPk] = deriveMarketVaultPda(mktIdHash, rt.programId);
      const creatorSeed = new Uint8Array(32).fill(0x42);
      const creatorKp = Keypair.fromSeed(creatorSeed);

      const metaHash: CommunityMarketMetadataV1 = {
        version: "MeridianMarketMetaV1",
        marketId: mktIdHash,
        marketPubkey: mktPk.toBase58(),
        symbol: "HYPE-50-DEC",
        title: "Will HYPE trade >= $50 by Dec 31?",
        question: "Will Pyth HYPE/USD be >= $50.00 at expiry?",
        slug: "hype-50-dec",
        category: "Crypto",
        resolutionSummary: "Pyth Lazer HYPE/USD >= $50.00 at expiry",
        creatorPubkey: creatorKp.publicKey.toBase58(),
        createdAtTsS: 1_760_000_000,
      };
      const expectedShaHex = computeCommunityMetadataHashHex(metaHash);

      const rawMkt = new Uint8Array(MARKET_STATE_SIZE);
      const mv = new DataView(rawMkt.buffer);
      mv.setBigUint64(0x00, DISC_MARKET_STATE, true);
      mv.setUint16(0x08, mktIdHash, true);
      mv.setUint8(0x0a, INSTRUMENT_BINARY_OUTCOME);
      mv.setUint8(0x0c, 1); // ACTIVE
      mv.setUint8(0x0d, RESOLUTION_PARAMETRIC_PYTH);
      rawMkt.set(slabPk.toBytes(), 0x10);
      rawMkt.set(vaultPk.toBytes(), 0x30);
      mv.setUint32(0x70, 15, true); // HYPE feed #15
      rawMkt.set(Buffer.from(expectedShaHex, "hex"), 0x210);
      mv.setUint16(0x2b2, MICRO_FLAG_ISOLATED, true);
      rt.arena.upsertAccount(mktPk.toBytes(), rt.programId.toBytes(), 10_000_000n, false, true, rawMkt);

      // 2a. Tampered title MUST be rejected with 403
      const tamperedResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: { ...metaHash, title: "TAMPERED TITLE" } }),
      });
      expect(tamperedResp.status).toBe(403);

      // 2b. Exact SHA-256 committed metadata MUST succeed & persist
      const okResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: metaHash }),
      });
      expect(okResp.status).toBe(200);
      const okJson = (await okResp.json()) as {
        ok: boolean;
        verifiedBy: string;
        sha256Hex: string;
        slug: string;
        market?: { symbol: string; isCommunity?: boolean; slug?: string; pythLazerFeedId?: number };
      };
      expect(okJson.ok).toBe(true);
      expect(okJson.verifiedBy).toBe("onchain_hash");
      expect(okJson.sha256Hex).toBe(expectedShaHex);
      expect(okJson.market?.symbol).toBe("HYPE-50-DEC");
      expect(okJson.market?.isCommunity).toBe(true);
      expect(okJson.market?.slug).toBe("hype-50-dec");
      expect(okJson.market?.pythLazerFeedId).toBe(15);

      // 2c. GET by slug returns persisted metadata
      const getBySlug = await fetch(`${baseUrl}/api/markets/hype-50-dec/metadata`);
      expect(getBySlug.status).toBe(200);

      // 2d. Next-id allocator now skips 0x8001 and returns [0x8002, 0x8003, 0x8004] for count=3
      const next3 = (await (await fetch(`${baseUrl}/api/markets/next-id?count=3`)).json()) as {
        startMarketId: number;
        marketIds: number[];
      };
      expect(next3.startMarketId).toBe(0x8002);
      expect(next3.marketIds).toEqual([0x8002, 0x8003, 0x8004]);

      // 3. Legacy zero-hash micro-slab (#0x8002): verifies creator Ed25519 signature + creatorMarginKeyPrefix
      const mktIdLegacy = 0x8002;
      const [legMktPk] = deriveMarketPda(mktIdLegacy, rt.programId);
      const [legSlabPk] = deriveSlabPda(mktIdLegacy, rt.programId);
      const [legVaultPk] = deriveMarketVaultPda(mktIdLegacy, rt.programId);
      const [creatorMarginPk] = deriveMarginPda(creatorKp.publicKey, 0, rt.programId);

      const rawLegMkt = new Uint8Array(MARKET_STATE_SIZE);
      const lmv = new DataView(rawLegMkt.buffer);
      lmv.setBigUint64(0x00, DISC_MARKET_STATE, true);
      lmv.setUint16(0x08, mktIdLegacy, true);
      lmv.setUint8(0x0a, INSTRUMENT_LINEAR_PERP);
      lmv.setUint8(0x0c, 1);
      rawLegMkt.set(legSlabPk.toBytes(), 0x10);
      rawLegMkt.set(legVaultPk.toBytes(), 0x30);
      lmv.setUint32(0x70, 7, true); // JUP feed #7
      lmv.setUint16(0x2b2, MICRO_FLAG_ISOLATED, true);
      rt.arena.upsertAccount(legMktPk.toBytes(), rt.programId.toBytes(), 10_000_000n, false, true, rawLegMkt);

      const rawLegSlab = new Uint8Array(ORDERBOOK_SLAB_SIZE);
      const lsv = new DataView(rawLegSlab.buffer);
      lsv.setBigUint64(0x00, DISC_ORDERBOOK_SLAB, true);
      lsv.setUint16(0x08, mktIdLegacy, true);
      lsv.setBigUint64(0x88, pubkeyPrefixU64(creatorMarginPk.toBytes()), true);
      lsv.setBigUint64(0xb8, BigInt(MICRO_FLAG_ISOLATED) << 56n, true);
      rt.arena.upsertAccount(legSlabPk.toBytes(), rt.programId.toBytes(), 900_000_000n, false, true, rawLegSlab);

      const metaLegacy: CommunityMarketMetadataV1 = {
        version: "MeridianMarketMetaV1",
        marketId: mktIdLegacy,
        marketPubkey: legMktPk.toBase58(),
        symbol: "JUP-PERP",
        title: "Jupiter Community Perp",
        slug: "jup-perp",
        category: "Perps",
        creatorPubkey: creatorKp.publicKey.toBase58(),
        createdAtTsS: 1_760_000_010,
      };
      const legSha = computeCommunityMetadataHashHex(metaLegacy);

      // Missing signature -> 403
      const noSigResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: metaLegacy }),
      });
      expect(noSigResp.status).toBe(403);

      // Valid creator Ed25519 signature -> 200
      const sigBytes = signEd25519WithSeed(
        creatorSeed,
        Buffer.from(`MERIDIAN_META_V1|${mktIdLegacy}|${legSha}`, "utf8")
      );
      const sigResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metadata: metaLegacy,
          signatureHex: Buffer.from(sigBytes).toString("hex"),
          creatorSubaccountId: 0,
        }),
      });
      expect(sigResp.status).toBe(200);
      const sigJson = (await sigResp.json()) as { verifiedBy: string };
      expect(sigJson.verifiedBy).toBe("creator_signature");

      // Overwrite attempt on locked zero-hash market -> 409
      const metaLegacyModified = { ...metaLegacy, title: "Modified Title" };
      const modSha = computeCommunityMetadataHashHex(metaLegacyModified);
      const modSig = signEd25519WithSeed(
        creatorSeed,
        Buffer.from(`MERIDIAN_META_V1|${mktIdLegacy}|${modSha}`, "utf8")
      );
      const overwriteResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metadata: metaLegacyModified,
          signatureHex: Buffer.from(modSig).toString("hex"),
        }),
      });
      expect(overwriteResp.status).toBe(409);

      // 4. Verify atomic persistence survives fresh CommunityMetadataStore reload
      const reloaded = new CommunityMetadataStore(storePath);
      expect(reloaded.get(mktIdHash)?.metadata.symbol).toBe("HYPE-50-DEC");
      expect(reloaded.get(mktIdLegacy)?.metadata.symbol).toBe("JUP-PERP");

      // 5. Red-Team #233 P1 Hardening:
      // 5a. Path-traversal / invalid slug MUST be rejected with 400
      const badSlugResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: { ...metaHash, marketId: 0x8003, slug: "../etc/passwd" } }),
      });
      expect(badSlugResp.status).toBe(400);

      // 5b. Oversized body (>16 KB) MUST be rejected with 413
      const hugeResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: metaHash, pad: "x".repeat(17_000) }),
      });
      expect(hugeResp.status).toBe(413);

      // 5c. Oversized canonical metadata (>8 KB via huge resolutionSpec) MUST be rejected with 400
      const hugeSpecResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          metadata: {
            ...metaHash,
            marketId: 0x8003,
            resolutionSpec: {
              version: "ResolutionSpecV1",
              marketId: 0x8003,
              symbol: "BIG",
              question: "Q",
              sourceUrl: "https://example.com",
              selector: "x".repeat(8_500),
              cutoffTsS: 1_800_000_000,
              comparisonOp: ">=",
              thresholdBpsOrValue: "1",
              voidCondition: "none",
              quorumRule: "none",
            },
          },
        }),
      });
      expect(hugeSpecResp.status).toBe(400);

      // 5d. Core-colliding slug (`sol-perp`) auto-suffixes on projection (`sol-perp-32771`) while keeping committed SHA-256!
      const mktIdCollide = 0x8003;
      const [colMktPk] = deriveMarketPda(mktIdCollide, rt.programId);
      const [colSlabPk] = deriveSlabPda(mktIdCollide, rt.programId);
      const [colVaultPk] = deriveMarketVaultPda(mktIdCollide, rt.programId);
      const metaCollide: CommunityMarketMetadataV1 = {
        version: "MeridianMarketMetaV1",
        marketId: mktIdCollide,
        marketPubkey: colMktPk.toBase58(),
        symbol: "FAKE-SOL",
        title: "Community SOL Clone",
        slug: "sol-perp",
        category: "Perps",
        creatorPubkey: creatorKp.publicKey.toBase58(),
        createdAtTsS: 1_760_000_020,
      };
      const colSha = computeCommunityMetadataHashHex(metaCollide);
      const rawColMkt = new Uint8Array(MARKET_STATE_SIZE);
      const cmv = new DataView(rawColMkt.buffer);
      cmv.setBigUint64(0x00, DISC_MARKET_STATE, true);
      cmv.setUint16(0x08, mktIdCollide, true);
      cmv.setUint8(0x0a, INSTRUMENT_LINEAR_PERP);
      cmv.setUint8(0x0c, 1);
      rawColMkt.set(colSlabPk.toBytes(), 0x10);
      rawColMkt.set(colVaultPk.toBytes(), 0x30);
      rawColMkt.set(Buffer.from(colSha, "hex"), 0x210);
      cmv.setUint16(0x2b2, MICRO_FLAG_ISOLATED, true);
      rt.arena.upsertAccount(colMktPk.toBytes(), rt.programId.toBytes(), 10_000_000n, false, true, rawColMkt);

      const colResp = await fetch(`${baseUrl}/api/markets/metadata`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ metadata: metaCollide }),
      });
      expect(colResp.status).toBe(200);
      const colJson = (await colResp.json()) as { slug: string; market?: { slug?: string } };
      expect(colJson.slug).toBe(`sol-perp-${mktIdCollide}`);
      expect(colJson.market?.slug).toBe(`sol-perp-${mktIdCollide}`);
    } finally {
      rt.stop();
      try {
        rmSync(storePath, { force: true });
      } catch {
        // ignore cleanup
      }
    }
  });
});
