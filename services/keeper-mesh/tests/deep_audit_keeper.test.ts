import { describe, expect, test } from "bun:test";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  VersionedTransaction,
} from "@solana/web3.js";
import { MeridianClient } from "@meridian/sdk/client";
import { DISC_GLOBAL_CONFIG, GLOBAL_CONFIG_SIZE } from "@meridian/sdk/constants";
import { ED25519_PROGRAM_ID } from "@meridian/sdk/pda";
import { loadKeeperConfigFromEnv } from "../src/config";
import { parseTeeEnclaveSecretKeys, type DcrFastTrackPackage } from "../src/dcr/relay";
import { KeeperMeshService } from "../src/index";
import type { SignedLazerPackage } from "../src/oracle/crank";
import { KeeperGatewayTransport } from "../src/transport/gateway";

describe("Deep Audit Keeper-Mesh Regressions (P1-10)", () => {
  test("P1-10: parseTeeEnclaveSecretKeys parses 5 real 64-byte Ed25519 keys (JSON & CSV hex/base64) and rejects invalid/duplicate/32-byte mainnet keys", () => {
    const kps = Array.from({ length: 5 }, () => Keypair.generate());
    const hexList = kps.map((k) => Buffer.from(k.secretKey).toString("hex"));
    const b64List = kps.map((k) => Buffer.from(k.secretKey).toString("base64"));

    // 1. JSON array of 64-byte hex keys (strict64Byte = true)
    const nodesJson = parseTeeEnclaveSecretKeys(JSON.stringify(hexList), true);
    expect(nodesJson.length).toBe(5);
    for (let i = 0; i < 5; i += 1) {
      expect(nodesJson[i]!.enclaveIndex).toBe(i);
      expect(Buffer.from(nodesJson[i]!.keypair.publicKeyBytes).equals(Buffer.from(kps[i]!.publicKey.toBytes()))).toBe(true);
    }

    // 2. Comma-separated base64 64-byte keys
    const nodesCsv = parseTeeEnclaveSecretKeys(b64List.join(","), true);
    expect(nodesCsv.length).toBe(5);
    expect(Buffer.from(nodesCsv[4]!.keypair.publicKeyBytes).equals(Buffer.from(kps[4]!.publicKey.toBytes()))).toBe(true);

    // 3. Reject fewer than 5 keys
    expect(() => parseTeeEnclaveSecretKeys(JSON.stringify(hexList.slice(0, 4)), true)).toThrow();

    // 4. Reject duplicate keys
    const dupList = [...hexList.slice(0, 4), hexList[0]!];
    expect(() => parseTeeEnclaveSecretKeys(JSON.stringify(dupList), true)).toThrow();

    // 5. Reject 32-byte seeds when `strict64Byte = true` (mainnet)
    const seed32List = kps.map((k) => Buffer.from(k.secretKey.subarray(0, 32)).toString("hex"));
    expect(() => parseTeeEnclaveSecretKeys(JSON.stringify(seed32List), true)).toThrow();
  });

  test("P1-10: KeeperMeshService wires MERIDIAN_TEE_SECRET_KEYS directly into dcrRelay enclaves and refuses mainnet without keys", () => {
    const kps = Array.from({ length: 5 }, () => Keypair.generate());
    const keysJson = JSON.stringify(kps.map((k) => Buffer.from(k.secretKey).toString("hex")));
    const cfg = loadKeeperConfigFromEnv({
      gatewayUrl: "http://127.0.0.1:18899",
      teeEnclaveSecretKeysEnv: keysJson,
    });
    const svc = new KeeperMeshService(cfg);
    const relayPubkeys = svc.dcrRelay
      .getEnclavePublicKeys()
      .map((pk) => Buffer.from(pk).toString("hex"));
    const expectedPubkeys = kps.map((k) => Buffer.from(k.publicKey.toBytes()).toString("hex"));
    expect(relayPubkeys).toEqual(expectedPubkeys);

    // Mainnet MUST refuse startup without MERIDIAN_TEE_SECRET_KEYS!
    const mainnetNoKeys = loadKeeperConfigFromEnv({
      gatewayUrl: "http://127.0.0.1:18899",
      cluster: "mainnet",
      teeEnclaveSecretKeysEnv: undefined,
    });
    expect(() => new KeeperMeshService(mainnetNoKeys)).toThrow("MERIDIAN_TEE_SECRET_KEYS");
  });

  test("R3-P1-2 (RPC mode): submitLazerSync & submitDcrFastTrack emit valid ComputeBudget (no DuplicateInstruction) and exact ed25519IxIdx", async () => {
    const keeper = Keypair.generate();
    const proposer = Keypair.generate();
    const capturedTxs: VersionedTransaction[] = [];

    const mockGlobalBuf = Buffer.alloc(GLOBAL_CONFIG_SIZE);
    mockGlobalBuf.writeBigUInt64LE(DISC_GLOBAL_CONFIG, 0);
    keeper.publicKey.toBuffer().copy(mockGlobalBuf, 8); // admin_authority

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.unique().toBase58(),
        lastValidBlockHeight: 10_000,
      }),
      getAccountInfo: async (pk: PublicKey) => {
        if (pk.equals(rpcClient.globalConfigPda())) {
          return {
            data: mockGlobalBuf,
            executable: false,
            lamports: 1_000_000,
            owner: rpcClient.programId,
            rentEpoch: 0,
          };
        }
        return null;
      },
      sendTransaction: async (tx: VersionedTransaction) => {
        capturedTxs.push(tx);
        return "mock-rpc-sig";
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    } as unknown as Connection;

    const rpcClient = new MeridianClient({
      mode: "rpc",
      connection: mockConn,
      lookupTableAddresses: [],
    });
    expect(rpcClient.ed25519PreIxIndex({ computeUnitLimit: 350_000 })).toBe(2);
    expect(rpcClient.ed25519PreIxIndex()).toBe(2);

    const cfg = loadKeeperConfigFromEnv({
      gatewayUrl: "http://127.0.0.1:18899",
      keeperMode: "rpc",
      solanaRpcUrl: "http://127.0.0.1:8899",
    });
    const transport = new KeeperGatewayTransport(cfg, rpcClient);
    transport.setRpcSigners([keeper]);
    await transport.bootstrap();

    const dummySig = new Uint8Array(64).fill(0xab);
    const dummyPub = Keypair.generate().publicKey.toBytes();
    const dummyMsg = new Uint8Array(48).fill(0xcd);
    const dummyPkg: SignedLazerPackage = {
      timestampUs: 1_750_000_000_000_000n,
      feeds: [],
      lazerMessage: dummyMsg,
      signature: dummySig,
      ed25519IxData: new Uint8Array(0),
      sysvarInstructionsData: new Uint8Array(0),
      syncIxData: new Uint8Array(0),
    };

    // 1a. submitLazerSync single-tx (<= 6 core markets)
    await transport.submitLazerSync(dummyPkg, [1, 2], false);
    // 1b. submitLazerSync chunked (> 6 core markets => 2 chunks: 6 + 2)
    await transport.submitLazerSync(dummyPkg, [1, 2, 3, 4, 5, 6, 7, 8], false);

    expect(capturedTxs.length).toBe(3);
    for (const tx of capturedTxs) {
      const staticKeys = tx.message.staticAccountKeys;
      const compiledIxs = tx.message.compiledInstructions;

      // Count SetComputeUnitLimit (ComputeBudget discriminator byte 2): MUST be EXACTLY 1 (never DuplicateInstruction!)
      const cuLimitIxs = compiledIxs.filter(
        (ix) =>
          staticKeys[ix.programIdIndex]!.equals(ComputeBudgetProgram.programId) &&
          ix.data[0] === 2,
      );
      expect(cuLimitIxs.length).toBe(1);
      const cuView = new DataView(
        cuLimitIxs[0]!.data.buffer,
        cuLimitIxs[0]!.data.byteOffset,
        cuLimitIxs[0]!.data.byteLength,
      );
      expect(cuView.getUint32(1, true)).toBe(350_000);

      // Final instruction is `0x02 SyncPythLazerAndJito`: data[2] is `ed25519IxIdx`
      const syncIx = compiledIxs[compiledIxs.length - 1]!;
      expect(syncIx.data[0]).toBe(0x02);
      const edIdx = syncIx.data[2]!;
      expect(edIdx).toBe(2);
      expect(staticKeys[compiledIxs[edIdx]!.programIdIndex]!.equals(ED25519_PROGRAM_ID)).toBe(true);
    }

    // 2. submitDcrFastTrack in RPC mode
    capturedTxs.length = 0;
    const dcrPkg: DcrFastTrackPackage = {
      marketId: 42,
      outcomeBps: 10000,
      evidenceHash: new Uint8Array(32).fill(0x55),
      attestationMessage: new Uint8Array(122),
      signerBitmask: 0x07,
      quorumCount: 3,
      escalatedToUnanimous5Of5: false,
      circuitBreaker: {
        triggerFreeze: false,
        condA: false,
        condB: false,
        deltaPDivBps: 0,
        oiSurgeBps: 0,
      },
      signatures: [
        { publicKey: dummyPub, signature: dummySig, message: dummyMsg, enclaveIndex: 0 },
        { publicKey: dummyPub, signature: dummySig, message: dummyMsg, enclaveIndex: 1 },
        { publicKey: dummyPub, signature: dummySig, message: dummyMsg, enclaveIndex: 2 },
      ],
      ed25519IxData: new Uint8Array(0),
      sysvarInstructionsData: new Uint8Array(0),
      submitFastTrackIxData: new Uint8Array(0),
    };
    transport.setRpcSigners([keeper, proposer]);
    await transport.submitDcrFastTrack(dcrPkg, proposer.publicKey, PublicKey.unique());

    expect(capturedTxs.length).toBe(1);
    const dcrTx = capturedTxs[0]!;
    const dcrStaticKeys = dcrTx.message.staticAccountKeys;
    const dcrCompiledIxs = dcrTx.message.compiledInstructions;
    // Final instruction is `0x21 SubmitDcrFastTrack`: data[3] is `ed25519IxIdx`
    const submitIx = dcrCompiledIxs[dcrCompiledIxs.length - 1]!;
    expect(submitIx.data[0]).toBe(0x21);
    const dcrEdIdx = submitIx.data[3]!;
    expect(dcrEdIdx).toBe(2);
    expect(
      dcrStaticKeys[dcrCompiledIxs[dcrEdIdx]!.programIdIndex]!.equals(ED25519_PROGRAM_ID),
    ).toBe(true);
  });
});
