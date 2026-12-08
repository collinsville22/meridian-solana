#!/usr/bin/env bun
/**
 * Project MERIDIAN — Idempotent Solana Devnet MM Test-USDC Top-Up Script
 * (`scripts/fund-devnet-mm.ts`)
 *
 * Ensures the Market-Maker wallet (`F7A9afnQbtcV3C7oUmAy15m43SQQEpXXtzBWnnY4nfdh` or override)
 * has initialized, deeply funded Devnet MarginAccounts across:
 *   - Subaccount 0 (`SOL-PERP`, `BTC-PERP`, `SOL-FUND-SWAP`, `SOL-200-24H`, `FOMC-CUT25`)
 *   - Subaccount 1 (`SOL/ETH×1000`, `SOL×P(FOMC)`, Range Simplex `#5/#6/#7`)
 *   - Subaccount 2 (overflow core / equation reserve)
 *   - Every isolated Micro-Slab subaccount (`marketId >= 0x8000`, e.g. `32769` for `MEME-PERP`)
 *
 * 100% Idempotent:
 *   - Reads `deployments/devnet.json` (`programId`, `rpcUrl`, `markets`) and live on-chain
 *     `GlobalConfig` PDA (`usdcMint`, `insuranceVault`).
 *   - Skips any subaccount whose `usdcBalanceMicro + lockedOrderUsdcMicro >= targetMicro`.
 *   - For any missing or underfunded subaccount, creates the MM USDC ATA idempotently,
 *     mints ONLY the exact Test USDC deficit via SPL `MintTo`, and executes `0x42 DepositOrWithdrawMargin`
 *     with trailing `SystemProgram` so uninitialized MarginAccounts auto-allocate on-chain.
 *
 * Usage:
 *   bun run scripts/fund-devnet-mm.ts --dry-run
 *   bun run scripts/fund-devnet-mm.ts
 *   bun run scripts/fund-devnet-mm.ts --target-usd 250000 --sub0-target-usd 500000
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "../packages/sdk/node_modules/@solana/web3.js";
import {
  DISC_GLOBAL_CONFIG,
  DISC_MARGIN_ACCOUNT,
  GLOBAL_CONFIG_SIZE,
  MARGIN_ACCOUNT_SIZE,
  PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  buildDepositOrWithdrawMarginInstruction,
  decodeMarginAccount,
  deriveGlobalConfigPda,
  deriveMarginAccountPda,
} from "../packages/sdk/src/index.ts";

const ROOT_DIR = resolve(import.meta.dir, "..");
const DEFAULT_DEPLOYMENTS_PATH = resolve(ROOT_DIR, "deployments", "devnet.json");
const DEFAULT_RPC_URL = "https://api.devnet.solana.com";
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

interface DevnetManifest {
  programId?: string;
  rpcUrl?: string;
  usdcMint?: string;
  insuranceVault?: string;
  markets?: Array<{ marketId: number; symbol: string }>;
}

interface CliArgs {
  dryRun: boolean;
  keypairPath?: string;
  mmKeypairPath?: string;
  rpcUrl?: string;
  deploymentsPath: string;
  targetUsd: number;
  sub0TargetUsd: number;
  explicitSubaccounts?: number[];
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    dryRun: false,
    deploymentsPath: DEFAULT_DEPLOYMENTS_PATH,
    targetUsd: 250_000,
    sub0TargetUsd: 500_000,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--dry-run") {
      out.dryRun = true;
    } else if (tok === "--keypair" && argv[i + 1]) {
      out.keypairPath = argv[++i];
    } else if (tok === "--mm-keypair" && argv[i + 1]) {
      out.mmKeypairPath = argv[++i];
    } else if (tok === "--rpc-url" && argv[i + 1]) {
      out.rpcUrl = argv[++i];
    } else if (tok === "--deployments" && argv[i + 1]) {
      out.deploymentsPath = resolve(argv[++i]!);
    } else if (tok === "--target-usd" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.targetUsd = n;
    } else if (tok === "--sub0-target-usd" && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n > 0) out.sub0TargetUsd = n;
    } else if (tok === "--subaccounts" && argv[i + 1]) {
      out.explicitSubaccounts = argv[++i]!
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff);
    }
  }
  return out;
}

function tryLoadJsonKeypair(path: string): Keypair | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 64) {
      return Keypair.fromSecretKey(Uint8Array.from(parsed as number[]));
    }
    if (Array.isArray(parsed) && parsed.length === 32) {
      return Keypair.fromSeed(Uint8Array.from(parsed as number[]));
    }
  } catch {
    // ignore missing or invalid file (readFileSync directly checks local keypair path)
  }
  return null;
}

function resolveKeypair(explicitPath: string | undefined, envNames: string[]): { kp: Keypair; source: string } {
  const candidates: Array<{ path: string; label: string }> = [];
  if (explicitPath) candidates.push({ path: explicitPath, label: explicitPath });
  for (const name of envNames) {
    const val = process.env[name]?.trim();
    if (val) candidates.push({ path: val, label: `$${name} (${val})` });
  }
  candidates.push(
    { path: "", label: "WSL localhost ~/.config/solana/id.json" },
    { path: "", label: "WSL ~/.config/solana/id.json" },
    { path: join(homedir(), ".config", "solana", "id.json"), label: "~/.config/solana/id.json" }
  );

  for (const c of candidates) {
    const kp = tryLoadJsonKeypair(c.path);
    if (kp) return { kp, source: c.label };
  }
  throw new Error(
    "Could not locate Devnet mint authority keypair. Set DEVNET_MINT_AUTHORITY_KEYPAIR or pass --keypair <path>."
  );
}

function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

function buildCreateAtaIdempotentIx(
  payer: PublicKey,
  ata: PublicKey,
  owner: PublicKey,
  mint: PublicKey
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ASSOCIATED_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: payer, isSigner: true, isWritable: true },
      { pubkey: ata, isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: false, isWritable: false },
      { pubkey: mint, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: Buffer.from([1]), // CreateIdempotent
  });
}

function buildSplMintToIx(
  mint: PublicKey,
  destination: PublicKey,
  authority: PublicKey,
  amount: bigint
): TransactionInstruction {
  const data = Buffer.alloc(9);
  data[0] = 7; // TokenInstruction::MintTo
  data.writeBigUInt64LE(amount, 1);
  return new TransactionInstruction({
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: mint, isSigner: false, isWritable: true },
      { pubkey: destination, isSigner: false, isWritable: true },
      { pubkey: authority, isSigner: true, isWritable: false },
    ],
    data,
  });
}

function readU64Le(data: Uint8Array, offset: number): bigint {
  if (data.byteLength < offset + 8) return 0n;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

async function withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable =
        attempt < maxAttempts &&
        (msg.includes("429") ||
          msg.includes("Too Many Requests") ||
          msg.includes("Blockhash not found") ||
          msg.includes("block height exceeded") ||
          msg.includes("ECONNRESET") ||
          msg.includes("fetch failed"));
      if (!retryable) throw err;
      const delayMs = 800 * Math.pow(2, attempt - 1);
      console.log(`  [RETRY ${attempt}/${maxAttempts}] ${label}: ${msg.slice(0, 120)} (waiting ${delayMs}ms)`);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function sendTx(params: {
  connection: Connection;
  payer: Keypair;
  extraSigners?: Keypair[];
  instructions: TransactionInstruction[];
  computeUnits?: number;
  label: string;
}): Promise<string> {
  return withRetry(async () => {
    const { blockhash, lastValidBlockHeight } = await params.connection.getLatestBlockhash("confirmed");
    const ixs: TransactionInstruction[] = [];
    if (params.computeUnits) {
      ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: params.computeUnits }));
    }
    ixs.push(...params.instructions);
    const msg = new TransactionMessage({
      payerKey: params.payer.publicKey,
      recentBlockhash: blockhash,
      instructions: ixs,
    }).compileToV0Message();
    const tx = new VersionedTransaction(msg);
    const signers = [params.payer];
    for (const s of params.extraSigners ?? []) {
      if (!signers.some((existing) => existing.publicKey.equals(s.publicKey))) {
        signers.push(s);
      }
    }
    tx.sign(signers);
    const sig = await params.connection.sendTransaction(tx, { skipPreflight: false, maxRetries: 3 });
    await params.connection.confirmTransaction(
      { signature: sig, blockhash, lastValidBlockHeight },
      "confirmed"
    );
    return sig;
  }, params.label);
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest: DevnetManifest = existsSync(args.deploymentsPath)
    ? (JSON.parse(readFileSync(args.deploymentsPath, "utf8").replace(/^\uFEFF/, "")) as DevnetManifest)
    : {};

  const programId = new PublicKey(manifest.programId ?? PROGRAM_ID.toBase58());
  const rpcUrl = args.rpcUrl ?? process.env.SOLANA_RPC_URL ?? manifest.rpcUrl ?? DEFAULT_RPC_URL;
  const { kp: mintAuthority, source: mintSource } = resolveKeypair(args.keypairPath, [
    "DEVNET_MINT_AUTHORITY_KEYPAIR",
    "SOLANA_KEYPAIR_PATH",
  ]);
  const mmResolved = args.mmKeypairPath || process.env.DEVNET_MM_KEYPAIR
    ? resolveKeypair(args.mmKeypairPath, ["DEVNET_MM_KEYPAIR"])
    : { kp: mintAuthority, source: `${mintSource} (same as mint authority)` };
  const mmOwner = mmResolved.kp;

  // Determine target subaccounts: 0, 1, 2 + every isolated Micro-Slab (`marketId >= 0x8000`)
  const subaccountSet = new Set<number>(args.explicitSubaccounts ?? [0, 1, 2]);
  if (!args.explicitSubaccounts) {
    for (const m of manifest.markets ?? []) {
      if (m.marketId >= 0x8000) {
        subaccountSet.add(m.marketId & 0xffff);
      }
    }
  }
  const targetSubaccounts = Array.from(subaccountSet).sort((a, b) => a - b);

  console.log("========================================================================");
  console.log("  PROJECT MERIDIAN — IDEMPOTENT DEVNET MM TEST-USDC TOP-UP");
  console.log("========================================================================");
  console.log(`  Mode           : ${args.dryRun ? "DRY-RUN" : "LIVE SOLANA DEVNET"}`);
  console.log(`  Program ID     : ${programId.toBase58()}`);
  console.log(`  RPC URL        : ${rpcUrl}`);
  console.log(`  Mint Authority : ${mintAuthority.publicKey.toBase58()} (${mintSource})`);
  console.log(`  MM Owner       : ${mmOwner.publicKey.toBase58()}`);
  console.log(
    `  Targets        : sub0=$${args.sub0TargetUsd.toLocaleString()} | other subs=$${args.targetUsd.toLocaleString()} | subaccounts=[${targetSubaccounts.join(", ")}]`
  );

  const connection = new Connection(rpcUrl, "confirmed");
  const globalCfg = deriveGlobalConfigPda(programId);
  const gcInfo = await withRetry(
    () => connection.getAccountInfo(globalCfg.address, "confirmed"),
    "getGlobalConfig"
  );
  if (
    !gcInfo ||
    !gcInfo.owner.equals(programId) ||
    gcInfo.data.byteLength < GLOBAL_CONFIG_SIZE ||
    readU64Le(gcInfo.data, 0) !== DISC_GLOBAL_CONFIG
  ) {
    throw new Error(`GlobalConfig PDA ${globalCfg.address.toBase58()} not initialized on-chain!`);
  }

  // GlobalConfig layout: [40..72] usdc_mint, [136..168] insurance_vault
  const usdcMint = new PublicKey(gcInfo.data.subarray(40, 72));
  const insuranceVault = new PublicKey(gcInfo.data.subarray(136, 168));
  const mmUsdcAta = deriveAssociatedTokenAddress(mmOwner.publicKey, usdcMint);

  console.log(`  Test USDC Mint : ${usdcMint.toBase58()}`);
  console.log(`  InsuranceVault : ${insuranceVault.toBase58()}`);
  console.log(`  MM USDC ATA    : ${mmUsdcAta.toBase58()}`);
  console.log("");

  // Single batched RPC fetch for MM USDC ATA + all target MarginAccount PDAs
  const marginPdas = targetSubaccounts.map((subId) => ({
    subId,
    pda: deriveMarginAccountPda(mmOwner.publicKey, subId, programId).address,
    targetMicro: BigInt(Math.round((subId === 0 ? args.sub0TargetUsd : args.targetUsd) * 1_000_000)),
  }));

  const fetchedInfos = await withRetry(
    () => connection.getMultipleAccountsInfo([mmUsdcAta, ...marginPdas.map((m) => m.pda)], "confirmed"),
    "getMultipleAccountsInfo(initial)"
  );
  const ataInfo = fetchedInfos[0];
  let ataBalMicro = ataInfo && ataInfo.data.byteLength >= 72 ? readU64Le(ataInfo.data, 64) : 0n;
  let ataExists = ataInfo !== null;
  console.log(
    `  [ATA] exists=${ataExists} balance=$${(Number(ataBalMicro) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })}`
  );

  const actions: Array<{
    subId: number;
    pda: PublicKey;
    exists: boolean;
    currentTotalMicro: bigint;
    targetMicro: bigint;
    deltaMicro: bigint;
  }> = [];

  for (let i = 0; i < marginPdas.length; i += 1) {
    const entry = marginPdas[i]!;
    const info = fetchedInfos[i + 1];
    const exists =
      info !== null &&
      info.owner.equals(programId) &&
      info.data.byteLength >= MARGIN_ACCOUNT_SIZE &&
      readU64Le(info.data, 0) === DISC_MARGIN_ACCOUNT;
    let currentFreeMicro = 0n;
    let currentLockedMicro = 0n;
    if (exists && info) {
      const dec = decodeMarginAccount(info.data);
      currentFreeMicro = dec.usdcBalanceMicro;
      currentLockedMicro = dec.lockedOrderUsdcMicro;
    }
    const currentTotalMicro = currentFreeMicro + currentLockedMicro;
    const deltaMicro = entry.targetMicro > currentTotalMicro ? entry.targetMicro - currentTotalMicro : 0n;
    console.log(
      `  [SUB ${String(entry.subId).padEnd(5)}] ${entry.pda.toBase58()} | init=${exists ? "YES" : "NO "} | free=$${(Number(currentFreeMicro) / 1e6).toFixed(2)} | locked=$${(Number(currentLockedMicro) / 1e6).toFixed(2)} | target=$${(Number(entry.targetMicro) / 1e6).toFixed(2)} | delta=+$${(Number(deltaMicro) / 1e6).toFixed(2)}`
    );
    if (!exists || deltaMicro > 0n) {
      actions.push({
        subId: entry.subId,
        pda: entry.pda,
        exists,
        currentTotalMicro,
        targetMicro: entry.targetMicro,
        deltaMicro: deltaMicro > 0n ? deltaMicro : 1_000_000n,
      });
    }
  }

  if (actions.length === 0) {
    console.log("\n[fund-devnet-mm] ALL target subaccounts already at or above target Test USDC! Nothing to do.");
    return;
  }

  const totalNeededMicro = actions.reduce((acc, a) => acc + a.deltaMicro, 0n);
  const mintDeficitMicro = totalNeededMicro > ataBalMicro ? totalNeededMicro - ataBalMicro : 0n;
  console.log(
    `\n  [PLAN] ${actions.length} subaccount(s) to fund | totalDeposit=$${(Number(totalNeededMicro) / 1e6).toLocaleString()} | mintDeficit=$${(Number(mintDeficitMicro) / 1e6).toLocaleString()}`
  );

  if (args.dryRun) {
    console.log("[fund-devnet-mm] DRY-RUN complete (0 transactions submitted).");
    return;
  }

  // Step 1: Ensure ATA exists + mint exact deficit to MM USDC ATA in one tx
  if (!ataExists || mintDeficitMicro > 0n) {
    const setupIxs: TransactionInstruction[] = [];
    if (!ataExists) {
      setupIxs.push(buildCreateAtaIdempotentIx(mintAuthority.publicKey, mmUsdcAta, mmOwner.publicKey, usdcMint));
    }
    if (mintDeficitMicro > 0n) {
      setupIxs.push(buildSplMintToIx(usdcMint, mmUsdcAta, mintAuthority.publicKey, mintDeficitMicro));
    }
    const mintSig = await sendTx({
      connection,
      payer: mintAuthority,
      instructions: setupIxs,
      computeUnits: 120_000,
      label: "CreateAtaAndMintTestUsdc",
    });
    ataExists = true;
    ataBalMicro += mintDeficitMicro;
    console.log(
      `  [TX OK] Mint +$${(Number(mintDeficitMicro) / 1e6).toLocaleString()} Test USDC -> https://solscan.io/tx/${mintSig}?cluster=devnet`
    );
    await new Promise((r) => setTimeout(r, 350));
  }

  // Step 2: Execute 0x42 DepositOrWithdrawMargin for each subaccount (with trailing SystemProgram for auto-alloc)
  for (const act of actions) {
    const baseDepIx = buildDepositOrWithdrawMarginInstruction(
      {
        owner: mmOwner.publicKey,
        globalConfig: globalCfg.address,
        marginAccount: act.pda,
        userTokenAccount: mmUsdcAta,
        vaultTokenAccount: insuranceVault,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      },
      {
        isDeposit: 1,
        assetId: 0,
        amount: act.deltaMicro,
        subaccountId: act.subId,
      },
      programId
    );
    const depIx = new TransactionInstruction({
      programId: baseDepIx.programId,
      keys: [
        ...baseDepIx.keys.map((k, idx) => (idx === 0 ? { ...k, isWritable: true } : k)),
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: baseDepIx.data,
    });

    const sig = await sendTx({
      connection,
      payer: mmOwner,
      extraSigners: mmOwner.publicKey.equals(mintAuthority.publicKey) ? [] : [mintAuthority],
      instructions: [depIx],
      computeUnits: 200_000,
      label: `0x42 Deposit sub=${act.subId}`,
    });
    console.log(
      `  [TX OK] 0x42 Deposit sub=${act.subId} (+$${(Number(act.deltaMicro) / 1e6).toLocaleString()} USDC) -> https://solscan.io/tx/${sig}?cluster=devnet`
    );
    await new Promise((r) => setTimeout(r, 350));
  }

  // Step 3: Post-funding verification readback
  console.log("\n=== POST-FUNDING VERIFICATION ===");
  const postInfos = await withRetry(
    () => connection.getMultipleAccountsInfo(marginPdas.map((m) => m.pda), "confirmed"),
    "getMultipleAccountsInfo(post)"
  );
  for (let i = 0; i < marginPdas.length; i += 1) {
    const entry = marginPdas[i]!;
    const info = postInfos[i];
    if (!info || info.data.byteLength < MARGIN_ACCOUNT_SIZE) {
      throw new Error(`Post-funding verification failed: sub=${entry.subId} still uninitialized!`);
    }
    const dec = decodeMarginAccount(info.data);
    console.log(
      `  [VERIFIED] sub=${String(entry.subId).padEnd(5)} ${entry.pda.toBase58()} | free=$${(Number(dec.usdcBalanceMicro) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })} | locked=$${(Number(dec.lockedOrderUsdcMicro) / 1e6).toLocaleString("en-US", { minimumFractionDigits: 2 })}`
    );
  }
  console.log("\n[fund-devnet-mm] SUCCESS — all MM subaccounts funded and verified on Solana Devnet!");
}

main().catch((err) => {
  console.error("[fund-devnet-mm] FATAL:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
