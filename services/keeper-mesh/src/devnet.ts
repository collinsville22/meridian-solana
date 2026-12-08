import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Keypair } from "@solana/web3.js";

export interface DevnetManifest {
  programId: string;
  rpcUrl: string;
  lookupTableAddress?: string;
  lazerStorage?: string;
  jitoRateAccount?: string;
  markets?: Array<{
    marketId: number;
    symbol: string;
    marketPda: string;
    slabPda: string;
    vaultPda: string;
  }>;
}

export function loadDevnetManifest(explicitPath?: string): DevnetManifest | null {
  const candidates = [
    explicitPath,
    process.env.MERIDIAN_DEVNET_MANIFEST,
    resolve(import.meta.dir, "..", "..", "..", "deployments", "devnet.json"),
    resolve(process.cwd(), "deployments", "devnet.json"),
  ].filter((p): p is string => Boolean(p && p.length > 0));

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(raw) as DevnetManifest;
      if (parsed && typeof parsed.programId === "string" && parsed.programId.length >= 32) {
        return parsed;
      }
    } catch {
      // try next path
    }
  }
  return null;
}

export function loadDevnetKeeperKeypair(explicitPath?: string): Keypair | null {
  const candidates = [
    explicitPath,
    process.env.DEVNET_KEEPER_KEYPAIR?.trim(),
    process.env.SOLANA_KEYPAIR_PATH?.trim(),
    "",
    join(homedir(), ".config", "solana", "id.json"),
  ].filter((p): p is string => Boolean(p && p.length > 0));

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8")) as unknown;
      if (Array.isArray(parsed) && parsed.length >= 64) {
        return Keypair.fromSecretKey(Uint8Array.from(parsed as number[]));
      }
      if (Array.isArray(parsed) && parsed.length === 32) {
        return Keypair.fromSeed(Uint8Array.from(parsed as number[]));
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}
