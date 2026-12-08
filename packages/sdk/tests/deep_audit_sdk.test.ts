import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, SystemProgram, VersionedTransaction } from "@solana/web3.js";
import {
  CLOSE_TARGET_COMPACT_SLAB,
  DISC_GLOBAL_CONFIG,
  GLOBAL_CONFIG_SIZE,
  GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
} from "../src/constants";
import { MeridianClient } from "../src/client";
import {
  MERIDIAN_ERROR_MESSAGES,
  ORDER_FLAG_POST_ONLY,
  TIF_IMMEDIATE_OR_CANCEL,
  decodeGlobalConfig,
  decodeMeridianErrorMessage,
  VAULT_KIND_BACKSTOP_MLP,
} from "../src/codecs";
import {
  RPI_VRF_V2_DOMAIN,
  RPI_VRF_V2_MSG_LEN,
  buildCloseAccountRentInstruction,
  buildExecuteCompactSlabTradeInstruction,
  buildPlaceCompactSlabOrderInstruction,
  buildVaultLpDepositOrWithdrawInstruction,
  hashSha256,
} from "../src/instructions";
import { ED25519_PROGRAM_ID, deriveLiquidityVaultPda } from "../src/pda";

describe("Deep Audit SDK Regressions (P1-4, P1-5, P1-6, P0-10)", () => {
  test("P1-6: MERIDIAN_ERROR_MESSAGES maps 1-to-1 with every error code 6000..=6030 in Rust error.rs", () => {
    const rustErrSrc = readFileSync(
      join(import.meta.dir, "../../../crates/meridian-core/src/error.rs"),
      "utf8"
    );
    const matches = [...rustErrSrc.matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*(\d+),/gm)];
    expect(matches.length).toBe(48);

    for (const [, variantName, codeStr] of matches) {
      const code = Number(codeStr);
      expect(MERIDIAN_ERROR_MESSAGES[code]).toBeDefined();
      expect(MERIDIAN_ERROR_MESSAGES[code]!.length).toBeGreaterThan(5);
      // Verify hex decoding round-trip for every single error code!
      const hex = `0x${code.toString(16)}`;
      const msg = decodeMeridianErrorMessage(new Error(`custom program error: ${hex}`));
      expect(msg).toContain(String(code));
      expect(msg).toContain(MERIDIAN_ERROR_MESSAGES[code]!);
      expect(variantName!.length).toBeGreaterThan(0);
    }

    // Spot-check previously shifted codes that broke production UX
    expect(MERIDIAN_ERROR_MESSAGES[6011]).toContain("Orderbook slab is full");
    expect(MERIDIAN_ERROR_MESSAGES[6012]).toContain("Order not found");
    expect(MERIDIAN_ERROR_MESSAGES[6013]).toContain("Unauthorized");
    expect(MERIDIAN_ERROR_MESSAGES[6022]).toContain("Position slot table is full");
    expect(MERIDIAN_ERROR_MESSAGES[6030]).toContain("MarketState");
  });

  test("P1-4: buildCloseAccountRentInstruction includes optional authorityAccount at accounts[4]", () => {
    const authority = Keypair.generate().publicKey;
    const recipient = Keypair.generate().publicKey;
    const targetPda = Keypair.generate().publicKey;
    const companionPda = Keypair.generate().publicKey;
    const authAccount = Keypair.generate().publicKey;

    const ix = buildCloseAccountRentInstruction(
      {
        authorityOrPayer: authority,
        recipient,
        targetPda,
        companionPda,
        authorityAccount: authAccount,
      },
      {
        targetKind: CLOSE_TARGET_COMPACT_SLAB,
        outcomeIdx: 0,
        marketId: 101,
        eventId: 0,
      }
    );
    expect(ix.keys.length).toBe(5);
    expect(ix.keys[4]!.pubkey.equals(authAccount)).toBe(true);
    expect(ix.keys[4]!.isSigner).toBe(false);
    expect(ix.keys[4]!.isWritable).toBe(false);
  });

  test("P1-5 & P0-10: 0x33 PlaceCompactSlabOrder & 0x4A ExecuteCompactSlabTrade set writable trader/globalConfig + SystemProgram", () => {
    const trader = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const market = Keypair.generate().publicKey;
    const compactSlab = Keypair.generate().publicKey;
    const margin = Keypair.generate().publicKey;
    const hyperPos = Keypair.generate().publicKey;

    const placeIx = buildPlaceCompactSlabOrderInstruction(
      {
        traderOrDelegate: trader,
        globalConfig,
        marketOrHyperMarket: market,
        compactSlab,
        marginAccount: margin,
        hyperPosition: hyperPos,
      },
      {
        side: 1,
        isNo: 0,
        priceCents: 55,
        flags: ORDER_FLAG_POST_ONLY,
        qtyLots: 10n,
        clientId: 1n,
      }
    );
    expect(placeIx.keys[0]!.isSigner).toBe(true);
    expect(placeIx.keys[0]!.isWritable).toBe(true);
    expect(placeIx.keys[1]!.isWritable).toBe(true);
    expect(placeIx.keys.some((k) => k.pubkey.equals(SystemProgram.programId))).toBe(true);

    const execIx = buildExecuteCompactSlabTradeInstruction(
      {
        taker: trader,
        globalConfig,
        marketOrHyperMarket: market,
        compactSlab,
        takerMargin: margin,
        takerHyperPos: hyperPos,
      },
      {
        side: 1,
        isNo: 0,
        limitPriceCents: 60,
        tif: TIF_IMMEDIATE_OR_CANCEL,
        maxLots: 5n,
      }
    );
    expect(execIx.keys[0]!.isSigner).toBe(true);
    expect(execIx.keys[0]!.isWritable).toBe(true);
    expect(execIx.keys[1]!.isWritable).toBe(true);
    expect(execIx.keys.some((k) => k.pubkey.equals(SystemProgram.programId))).toBe(true);
  });

  test("P1-5: buildVaultLpDepositOrWithdrawInstruction derives canonical LiquidityVault PDA bump", () => {
    const lpOwner = Keypair.generate().publicKey;
    const globalConfig = Keypair.generate().publicKey;
    const lpMargin = Keypair.generate().publicKey;
    const lpPosition = Keypair.generate().publicKey;
    const { address: expectedVault, bump: expectedBump } = deriveLiquidityVaultPda(
      VAULT_KIND_BACKSTOP_MLP,
      0
    );

    const ix = buildVaultLpDepositOrWithdrawInstruction(
      {
        lpAuthority: lpOwner,
        globalConfig,
        liquidityVault: expectedVault,
        lpMargin,
        lpPosition,
      },
      {
        vaultKind: VAULT_KIND_BACKSTOP_MLP,
        marketId: 0,
        isWithdraw: false,
        depositAmountMicroUsdc: 1_000_000_000n,
      }
    );
    // Opcode byte 0x05 + vaultKind @ [1] + canonical bump @ [2]
    expect(ix.data[0]).toBe(0x05);
    expect(ix.data[1]).toBe(VAULT_KIND_BACKSTOP_MLP);
    expect(ix.data[2]).toBe(expectedBump);
    expect(ix.keys[2]!.pubkey.equals(new PublicKey(expectedVault))).toBe(true);
  });

  test("Round-2 & NEW-P1-1: client.batchUpdateMarket vrfAttestation hashes base_len (excluding vrfIxIdx) & only adds primary TEE coSigner", async () => {
    const submitter = Keypair.generate();
    const tee1 = Keypair.generate();
    const tee2 = Keypair.generate();
    const tee3 = Keypair.generate();
    let capturedBody: {
      instructions?: Array<{
        programId: string;
        dataBase64?: string;
        dataHex?: string;
        accounts?: Array<{ pubkey: string; isSigner: boolean; isWritable: boolean }>;
      }>;
      signers?: string[];
      signatures?: Array<{ pubkey: string; signatureHex?: string }>;
    } = {};
    const mockFetch: typeof fetch = (async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? "{}")) as typeof capturedBody;
      return new Response(
        JSON.stringify({ ok: true, slot: 100, signature: "mock-sig" }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as typeof fetch;

    const client = new MeridianClient({
      mode: "gateway",
      gatewayUrl: "http://127.0.0.1:4000",
      fetchFn: mockFetch,
    });
    await client.batchUpdateMarket(
      {
        submitter: submitter.publicKey,
        marketId: 1,
        extraMarkets: [],
        posts: [
          {
            side: 1,
            isNo: 0,
            priceBps: 5_000,
            qtyLots: 5n,
            clientId: 7n,
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          },
        ],
        vrfAttestation: {
          teeSignerSecretKeys32: [
            tee1.secretKey.subarray(0, 32),
            tee2.secretKey.subarray(0, 32),
            tee3.secretKey.subarray(0, 32),
          ],
          slot: 100n,
          vrfBatchSeq: 1n,
        },
      },
      { payer: submitter, signers: [submitter] }
    );
    expect(capturedBody.instructions?.length).toBe(2);
    const edIx = capturedBody.instructions![0]!;
    const ix41 = capturedBody.instructions![1]!;
    expect(edIx.programId).toBe(ED25519_PROGRAM_ID.toBase58());
    const edBytes = edIx.dataHex
      ? Uint8Array.from(Buffer.from(edIx.dataHex, "hex"))
      : Uint8Array.from(Buffer.from(edIx.dataBase64!, "base64"));
    const ix41Bytes = ix41.dataHex
      ? Uint8Array.from(Buffer.from(ix41.dataHex, "hex"))
      : Uint8Array.from(Buffer.from(ix41.dataBase64!, "base64"));
    // 3 signatures in Ed25519SigVerify header
    expect(edBytes[0]).toBe(3);
    // Message sits at end of Ed25519 ix data with exact 96-byte V2 length and MERIDIAN_RPI_V2\0 domain
    const msg = edBytes.subarray(edBytes.length - RPI_VRF_V2_MSG_LEN);
    expect(new TextDecoder().decode(msg.subarray(0, 16))).toBe(RPI_VRF_V2_DOMAIN);

    // NEW-P1-1 (a): payload_hash MUST equal sha256(ix41Bytes.subarray(1, ix41Bytes.length - 1))
    // (excluding BOTH leading opcode 0x41 AND trailing vrfIxIdx byte!)
    const expectedHash = hashSha256(ix41Bytes.subarray(1, ix41Bytes.length - 1));
    const wrongHashWithVrfIdx = hashSha256(ix41Bytes.subarray(1));
    expect(Buffer.from(msg.subarray(64, 96)).toString("hex")).toBe(
      Buffer.from(expectedHash).toString("hex")
    );
    expect(Buffer.from(msg.subarray(64, 96)).toString("hex")).not.toBe(
      Buffer.from(wrongHashWithVrfIdx).toString("hex")
    );

    // NEW-P1-1 (b): ONLY tee1 (secretKeys[0]) is added as a tx co-signer; tee2 & tee3 MUST NOT be unsigned coSigners!
    const signerKeys = (ix41.accounts ?? []).filter((k) => k.isSigner).map((k) => k.pubkey);
    expect(signerKeys).toContain(submitter.publicKey.toBase58());
    expect(signerKeys).toContain(tee1.publicKey.toBase58());
    expect(signerKeys).not.toContain(tee2.publicKey.toBase58());
    expect(signerKeys).not.toContain(tee3.publicKey.toBase58());
    const sigPubkeys = (capturedBody.signatures ?? []).map((s) => s.pubkey);
    expect(sigPubkeys).toContain(tee1.publicKey.toBase58());
    expect(sigPubkeys).not.toContain(tee2.publicKey.toBase58());
  });

  test("NEW-P2-1: decodeGlobalConfig scales totalBorrowedUsdcMicro & protocolUsdcFloatMicro by 1_000_000n under GLOBAL_FLAG_FLOAT_DOLLAR_SCALE", () => {
    const raw = new Uint8Array(GLOBAL_CONFIG_SIZE);
    const view = new DataView(raw.buffer);
    view.setBigUint64(0x00, DISC_GLOBAL_CONFIG, true);
    // total_borrowed_usdc_cents = 250 units @ 0x1f5
    view.setUint32(0x1f5, 250, true);
    // protocol_usdc_float_cents = 1_234 units (lo @ 0x1f9, hi @ 0x1fe)
    view.setUint16(0x1f9, 1_234 & 0xffff, true);
    view.setUint16(0x1fe, (1_234 >>> 16) & 0xffff, true);

    // Default cent scale (0x80 clear) -> * 10_000n
    view.setUint8(0x1f0, 0);
    const centCfg = decodeGlobalConfig(raw);
    expect(centCfg.totalBorrowedUsdcMicro).toBe(250n * 10_000n);
    expect(centCfg.protocolUsdcFloatMicro).toBe(1_234n * 10_000n);

    // Dollar scale (GLOBAL_FLAG_FLOAT_DOLLAR_SCALE = 0x80 set) -> * 1_000_000n
    view.setUint8(0x1f0, GLOBAL_FLAG_FLOAT_DOLLAR_SCALE);
    const dollarCfg = decodeGlobalConfig(raw);
    expect(dollarCfg.totalBorrowedUsdcMicro).toBe(250n * 1_000_000n);
    expect(dollarCfg.protocolUsdcFloatMicro).toBe(1_234n * 1_000_000n);
  });

  test("NEW-P1-1 (RPC mode): batchUpdateMarket with vrfAttestation merges payer into signers AND adjusts vrfIxIdx past prepended ComputeBudget ixs", async () => {
    const submitter = Keypair.generate();
    const tee1 = Keypair.generate();
    const tee2 = Keypair.generate();
    const capturedTxs: VersionedTransaction[] = [];

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.unique().toBase58(),
        lastValidBlockHeight: 1_000,
      }),
      sendTransaction: async (tx: VersionedTransaction) => {
        capturedTxs.push(tx);
        return "mock-rpc-sig";
      },
    } as unknown as Connection;

    const client = new MeridianClient({
      mode: "rpc",
      connection: mockConn,
      lookupTableAddresses: [],
    });

    const baseParams = {
      submitter: submitter.publicKey,
      marketId: 1,
      extraMarkets: [] as PublicKey[],
      posts: [
        {
          side: 1 as const,
          isNo: 0 as const,
          priceBps: 5_000,
          qtyLots: 5n,
          clientId: 9n,
          flags: ORDER_FLAG_POST_ONLY,
          pegOrTtl: 0,
        },
      ],
      vrfAttestation: {
        teeSignerSecretKeys32: [tee1.secretKey.subarray(0, 32), tee2.secretKey.subarray(0, 32)],
        slot: 200n,
        vrfBatchSeq: 3n,
      },
    };

    // Case 1: Default RPC options (2 prepended ComputeBudget ixs) + ONLY `{ payer: submitter }` (no explicit `signers`)
    await client.batchUpdateMarket(baseParams, { payer: submitter });
    // Case 2: 1 prepended ComputeBudget ix (`priorityFeeMicroLamports: 0`)
    await client.batchUpdateMarket(baseParams, { payer: submitter, priorityFeeMicroLamports: 0 });
    // Case 3: 0 prepended ComputeBudget ixs
    await client.batchUpdateMarket(baseParams, {
      payer: submitter,
      computeUnitLimit: 0,
      priorityFeeMicroLamports: 0,
    });

    expect(capturedTxs.length).toBe(3);
    const expectedEdIndices = [2, 1, 0];
    for (let k = 0; k < 3; k += 1) {
      const tx = capturedTxs[k]!;
      const expectedIdx = expectedEdIndices[k]!;
      // Both `submitter` (payer) AND `tee1` MUST have non-zero signatures on the compiled VersionedTransaction!
      expect(tx.signatures.length).toBe(2);
      for (const sig of tx.signatures) {
        expect(sig.some((b) => b !== 0)).toBe(true);
      }
      const staticKeys = tx.message.staticAccountKeys;
      const compiledIxs = tx.message.compiledInstructions;
      // The `0x41` instruction sits at the end; its trailing byte `vrfIxIdx` MUST equal `expectedIdx`
      // AND `compiledIxs[expectedIdx]` MUST actually be `ED25519_PROGRAM_ID`!
      const ix41 = compiledIxs[compiledIxs.length - 1]!;
      const vrfIxIdx = ix41.data[ix41.data.length - 1]!;
      expect(vrfIxIdx).toBe(expectedIdx);
      const edProg = staticKeys[compiledIxs[vrfIxIdx]!.programIdIndex]!;
      expect(edProg.equals(ED25519_PROGRAM_ID)).toBe(true);
    }
  });

  test("R3-P3: batchUpdateMarket accepts 64-byte TEE secretKey AND walletSigner remains fee payer when co-signers are present", async () => {
    const walletKp = Keypair.generate();
    const tee1 = Keypair.generate();
    const tee2 = Keypair.generate();
    let capturedTx: VersionedTransaction | null = null;

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.unique().toBase58(),
        lastValidBlockHeight: 2_000,
      }),
      sendTransaction: async (tx: VersionedTransaction) => {
        capturedTx = tx;
        return "mock-wallet-sig";
      },
    } as unknown as Connection;

    const client = new MeridianClient({
      mode: "rpc",
      connection: mockConn,
      lookupTableAddresses: [],
    });

    const walletSigner = {
      publicKey: walletKp.publicKey,
      signTransaction: async (tx: VersionedTransaction) => {
        tx.sign([walletKp]);
        return tx;
      },
    };

    await client.batchUpdateMarket(
      {
        submitter: walletKp.publicKey,
        marketId: 1,
        extraMarkets: [],
        posts: [
          {
            side: 1,
            isNo: 0,
            priceBps: 5_000,
            qtyLots: 5n,
            clientId: 11n,
            flags: ORDER_FLAG_POST_ONLY,
            pegOrTtl: 0,
          },
        ],
        vrfAttestation: {
          // Pass full 64-byte Keypair.secretKey (not just 32-byte seed!)
          teeSignerSecretKeys32: [tee1.secretKey, tee2.secretKey],
          slot: 201n,
          vrfBatchSeq: 4n,
        },
      },
      { walletSigner }
    );

    expect(capturedTx).not.toBeNull();
    // Fee payer (`staticAccountKeys[0]`) MUST remain `walletSigner.publicKey`, NOT promoted `tee1`!
    expect(capturedTx!.message.staticAccountKeys[0]!.equals(walletKp.publicKey)).toBe(true);
    expect(capturedTx!.signatures.length).toBe(2);
    for (const sig of capturedTx!.signatures) {
      expect(sig.some((b) => b !== 0)).toBe(true);
    }
  });

  test("R3-P3 (Batch RPC): sendVersionedTransactionBatch merges payer into signers AND keeps walletSigner as fee payer with co-signers", async () => {
    const feePayer = Keypair.generate();
    const walletKp = Keypair.generate();
    const coSigner = Keypair.generate();
    const capturedTxs: VersionedTransaction[] = [];

    const mockConn = {
      getLatestBlockhash: async () => ({
        blockhash: PublicKey.unique().toBase58(),
        lastValidBlockHeight: 3_000,
      }),
      sendTransaction: async (tx: VersionedTransaction) => {
        capturedTxs.push(tx);
        return `mock-batch-sig-${capturedTxs.length}`;
      },
      confirmTransaction: async () => ({ value: { err: null } }),
    } as unknown as Connection;

    const client = new MeridianClient({
      mode: "rpc",
      connection: mockConn,
      lookupTableAddresses: [],
    });

    const makeDummyIx = (primary: PublicKey, extra: PublicKey) =>
      SystemProgram.transfer({
        fromPubkey: primary,
        toPubkey: extra,
        lamports: 1,
      });

    // Attach `coSigner` as an additional required signer on the instruction
    const ixA = makeDummyIx(feePayer.publicKey, coSigner.publicKey);
    ixA.keys[1]!.isSigner = true;

    // Case 1: `{ payer: feePayer, signers: [coSigner] }` (payer NOT repeated in `signers`)
    const res1 = await client.sendVersionedTransactionBatch(
      [{ label: "step-1", instructions: [ixA] }],
      { payer: feePayer, signers: [coSigner] }
    );
    expect(res1.ok).toBe(true);
    expect(capturedTxs.length).toBe(1);
    expect(capturedTxs[0]!.message.staticAccountKeys[0]!.equals(feePayer.publicKey)).toBe(true);
    expect(capturedTxs[0]!.signatures.length).toBe(2);
    // BOTH `feePayer` (index 0) and `coSigner` MUST have non-zero signatures!
    for (const sig of capturedTxs[0]!.signatures) {
      expect(sig.some((b) => b !== 0)).toBe(true);
    }

    // Case 2: `{ walletSigner, signers: [coSigner] }` (no `payer` — walletSigner MUST remain fee payer)
    capturedTxs.length = 0;
    const ixB = makeDummyIx(walletKp.publicKey, coSigner.publicKey);
    ixB.keys[1]!.isSigner = true;
    const walletSigner = {
      publicKey: walletKp.publicKey,
      signAllTransactions: async (txs: VersionedTransaction[]) => {
        for (const tx of txs) tx.sign([walletKp]);
        return txs;
      },
    };
    const res2 = await client.sendVersionedTransactionBatch(
      [{ label: "step-wallet", instructions: [ixB] }],
      { walletSigner, signers: [coSigner] }
    );
    expect(res2.ok).toBe(true);
    expect(capturedTxs.length).toBe(1);
    expect(capturedTxs[0]!.message.staticAccountKeys[0]!.equals(walletKp.publicKey)).toBe(true);
    expect(capturedTxs[0]!.signatures.length).toBe(2);
    for (const sig of capturedTxs[0]!.signatures) {
      expect(sig.some((b) => b !== 0)).toBe(true);
    }
  });
});
