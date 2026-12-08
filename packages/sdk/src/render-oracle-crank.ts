#!/usr/bin/env bun
/**
 * Portable Solana Devnet 0x02 SyncPythLazerAndJito Oracle Keep-Alive Daemon for Render
 * Lives in packages/sdk/src so @solana/web3.js resolves directly from packages/sdk/node_modules.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import {
  buildEd25519SigVerifyInstruction,
  buildSyncPythLazerAndJitoInstruction,
  decodeGlobalConfig,
  deriveGlobalConfigPda,
  deriveMarketStatePda,
  deriveOrderbookSlabPda,
  encodePythLazerMessage,
  signEd25519,
} from "./index";

const RPC_URL = process.env.SOLANA_RPC_URL || "https://api.devnet.solana.com";
const GATEWAY_URL = `http://127.0.0.1:${process.env.PORT || 4000}`;
const INTERVAL_MS = Number(process.env.ORACLE_CRANK_INTERVAL_MS || 150_000);

function loadPayer(): Keypair | null {
  const raw = process.env.DEVNET_MINT_AUTHORITY_KEYPAIR?.trim();
  if (!raw) return null;
  const parsed = JSON.parse(raw) as number[];
  return Keypair.fromSecretKey(Uint8Array.from(parsed));
}

async function fetchSpotUsd(sym: string, fallback: number): Promise<number> {
  try {
    const r = await fetch(`${GATEWAY_URL}/api/directory/pyth-lazer?q=${encodeURIComponent(sym)}&limit=3`);
    const j = (await r.json()) as { items?: Array<{ symbol?: string; priceUsd?: number }> };
    const hit = j.items?.find((x) => x.symbol?.toUpperCase().includes(sym.toUpperCase()) && Number(x.priceUsd) > 0);
    if (hit && Number.isFinite(hit.priceUsd) && hit.priceUsd! > 0) return hit.priceUsd!;
  } catch {
    // fallback
  }
  return fallback;
}

async function crankOnce(payer: Keypair, programId: PublicKey, connection: Connection) {
  const globalPda = deriveGlobalConfigPda(programId).address;
  const gcInfo = await connection.getAccountInfo(globalPda, "confirmed");
  if (!gcInfo) throw new Error("GlobalConfig missing");
  const gc = decodeGlobalConfig(gcInfo.data);

  const [solUsd, btcUsd, ethUsd] = await Promise.all([
    fetchSpotUsd("SOL/USD", 62.21),
    fetchSpotUsd("BTC/USD", 47_674.4),
    fetchSpotUsd("ETH/USD", 1_486.93),
  ]);

  const nowUs = BigInt(Date.now()) * 1_000n;
  const msgBytes = encodePythLazerMessage({
    timestampUs: nowUs,
    feeds: [
      { feedId: 6, priceMicroUsdc: BigInt(Math.round(solUsd * 1e6)), confBps: 5 },
      { feedId: 1, priceMicroUsdc: BigInt(Math.round(btcUsd * 1e6)), confBps: 5 },
      { feedId: 2, priceMicroUsdc: BigInt(Math.round(ethUsd * 1e6)), confBps: 5 },
    ],
  });
  const { publicKey, signature } = signEd25519(msgBytes, payer.secretKey.subarray(0, 32));
  const ed25519Ix = buildEd25519SigVerifyInstruction([{ publicKey, signature, message: msgBytes }]);

  const marketUpdates = [1, 2, 3, 8].map((id) => ({
    marketState: deriveMarketStatePda(id, programId).address,
    orderbookSlab: deriveOrderbookSlabPda(id, programId).address,
  }));
  const syncIx = buildSyncPythLazerAndJitoInstruction(
    {
      keeper: payer.publicKey,
      globalConfig: globalPda,
      lazerStorage: new PublicKey(gc.pythLazerStorage),
      jitoStakePool: new PublicKey(gc.jitoStakePool),
      marketUpdates,
      extraMarkets: [],
    },
    { feedCount: marketUpdates.length, ed25519IxIdx: 2 },
    programId
  );

  const { blockhash } = await connection.getLatestBlockhash("confirmed");
  const msg = new TransactionMessage({
    payerKey: payer.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 900_000 }),
      ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 15_000 }),
      ed25519Ix,
      syncIx,
    ],
  }).compileToV0Message();
  const tx = new VersionedTransaction(msg);
  tx.sign([payer]);
  const sig = await connection.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  console.log(`[render-oracle-crank] 0x02 sent SOL=$${solUsd} BTC=$${btcUsd} ETH=$${ethUsd} sig=${sig}`);
}

const payer = loadPayer();
if (!payer) {
  console.log("[render-oracle-crank] DEVNET_MINT_AUTHORITY_KEYPAIR not set; oracle keep-alive disabled.");
  process.exit(0);
}

const devnet = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "..", "..", "deployments", "devnet.json"), "utf8")) as {
  programId: string;
};
const programId = new PublicKey(devnet.programId);
const connection = new Connection(RPC_URL, { commitment: "confirmed" });

console.log(`[render-oracle-crank] Active for ${payer.publicKey.toBase58()} every ${INTERVAL_MS / 1000}s`);
setTimeout(() => {
  crankOnce(payer, programId, connection).catch((e) => console.warn("[render-oracle-crank] warn:", e?.message || e));
  setInterval(() => {
    crankOnce(payer, programId, connection).catch((e) => console.warn("[render-oracle-crank] warn:", e?.message || e));
  }, INTERVAL_MS);
}, 10000);
