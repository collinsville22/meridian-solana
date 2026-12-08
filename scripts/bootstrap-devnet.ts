#!/usr/bin/env bun
/**
 * Project MERIDIAN — Full 11-Market Live Solana Devnet Bootstrap Script
 * (`scripts/bootstrap-devnet.ts`)
 *
 * 100% Idempotent, checkpointed bootstrap targeting `meridian_program.so` on Solana Devnet:
 *   Step 1: Create real Devnet Test USDC (6 dec) & Test JitoSOL (9 dec) SPL Mints,
 *           InsuranceVault SPL Token Account (owned by GlobalConfig PDA), mint 500k USDC +
 *           100 JitoSOL to payer ATAs, and fund SolVault PDA with 0.05 SOL.
 *   Step 2: Execute `0x00 InitGlobalConfig` with trailing Devnet PDA auto-allocation helpers
 *           (`LazerStorage` 32B, `JitoRate` 8B, `JitoSolVault` 165B SPL Token Account).
 *   Step 3: Execute `0x05 InitOrFundLiquidityVault` for `BackstopMlpVault` ($50k USDC) and
 *           `JuniorTailVault` ($25k USDC) with `SystemProgram` auto-allocation.
 *   Step 4: Execute `0x01 InitMarketAndSlab` across ALL 11 live markets (`#1..#10` + `#32769`)
 *           with incremental 10,240B SBF `realloc` growth (`131,072B` slabs), `0x42` payer
 *           margin deposit ($2,000 USDC) before `#32769 MEME-PERP` ($500 bond), and live
 *           Pyth Hermes spot-derived dynamic strikes & Range Simplex brackets.
 *   Step 5: Extend canonical Address Lookup Table (`ALT`) with all 11 markets + core vaults/PDAs.
 *   Step 6: Sign real Ed25519 Pyth Lazer updates with `payer` (stored in `LazerStorage`) and
 *           submit `0x02 SyncPythLazerAndJito` across all 11 markets so live Devnet oracle
 *           timestamps are immediately fresh.
 *   Step 7: Persist complete public manifest (ZERO private keys!) to `deployments/devnet.json`.
 *
 * Usage:
 *   bun run scripts/bootstrap-devnet.ts --dry-run
 *   bun run scripts/bootstrap-devnet.ts --keypair ~/.config/solana/id.json
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import {
  AddressLookupTableAccount,
  AddressLookupTableProgram,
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
  DISC_LIQUIDITY_VAULT,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_RATIO,
  GLOBAL_CONFIG_SIZE,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  LIQUIDITY_VAULT_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  PROGRAM_ID,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  RESOLUTION_PERPETUAL,
  SPL_TOKEN_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  buildDepositOrWithdrawMarginInstruction,
  buildEd25519SigVerifyInstruction,
  buildInitGlobalConfigInstruction,
  buildInitMarketAndSlabInstruction,
  buildInitOrFundLiquidityVaultInstruction,
  buildSyncPythLazerAndJitoInstruction,
  deriveGlobalConfigPda,
  deriveJitoSolVaultPda,
  deriveLiquidityVaultPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveMarketUsdcVaultPda,
  deriveOrderbookSlabPda,
  deriveSolVaultPda,
  encodePythLazerMessage,
  hashSha256,
  signEd25519,
  type MarketEquationInitExt,
  type MicroSlabInitExt,
  type SimplexMarketInitExt,
} from "../packages/sdk/src/index.ts";

const ROOT_DIR = resolve(import.meta.dir, "..");
const DEFAULT_DEPLOYMENTS_PATH = resolve(ROOT_DIR, "deployments", "devnet.json");
const DEFAULT_RPC_URL = "https://api.devnet.solana.com";
const TEXT_ENCODER = new TextEncoder();

// Canonical SPL Token & ATA constants (zero external @solana/spl-token dependency)
const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SPL_MINT_SIZE = 82;
const SPL_TOKEN_ACCOUNT_SIZE = 165;
const SOL_VAULT_SEED_LAMPORTS = 50_000_000; // 0.05 SOL
const TARGET_PAYER_USDC_MICRO = 500_000_000_000n; // 500,000 Test USDC (6 decimals)
const TARGET_PAYER_JITOSOL_LAMPORTS = 100_000_000_000n; // 100 Test JitoSOL (9 decimals)
const BACKSTOP_MLP_SEED_MICRO = 50_000_000_000n; // $50,000 Test USDC
const JUNIOR_TAIL_SEED_MICRO = 25_000_000_000n; // $25,000 Test USDC
const PAYER_MARGIN_DEPOSIT_MICRO = 2_000_000_000n; // $2,000 Test USDC (>= $500 Micro-Slab bond)
const MICRO_SLAB_MIN_BOND_MICRO = 500_000_000n; // $500 bond (`#32769 MEME-PERP`)
const REALLOC_STEP_BYTES = 10_240;

// Devnet bootstrap PDA seeds matching `programs/meridian-program/src/processor.rs`
const SEED_DEVNET_LAZER_STORAGE = TEXT_ENCODER.encode("meridian_lazer_storage");
const SEED_DEVNET_JITO_RATE = TEXT_ENCODER.encode("meridian_jito_rate");

// Pyth Hermes v2 feed IDs (SOL, BTC, ETH)
const HERMES_SOL_ID = "ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d";
const HERMES_BTC_ID = "e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43";
const HERMES_ETH_ID = "ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace";
const HERMES_LATEST_URL = `https://hermes.pyth.network/v2/updates/price/latest?ids[]=${HERMES_SOL_ID}&ids[]=${HERMES_BTC_ID}&ids[]=${HERMES_ETH_ID}`;

interface DevnetMarketManifestEntry {
  marketId: number;
  symbol: string;
  marketPda: string;
  slabPda: string;
  vaultPda: string;
  solscanMarketUrl?: string;
}

interface DevnetManifest {
  programId: string;
  rpcUrl: string;
  deployedAtUtc?: string;
  soSha256?: string;
  soBytes?: number;
  deploySignature?: string;
  solscanProgramUrl?: string;
  solscanTxUrl?: string;
  lookupTableAddress?: string;
  solscanAltUrl?: string;
  globalConfigPda?: string;
  solscanGlobalConfigUrl?: string;
  usdcMint?: string;
  solscanUsdcMintUrl?: string;
  jitosolMint?: string;
  solscanJitosolMintUrl?: string;
  insuranceVault?: string;
  solVault?: string;
  jitosolVault?: string;
  lazerStorage?: string;
  jitoRateAccount?: string;
  backstopMlpVault?: string;
  juniorTailVault?: string;
  adminPubkey?: string;
  bootSpotUsd?: { sol: number; btc: number; eth: number; source: "pyth-hermes" | "fallback" };
  bootstrapTxs?: Array<{ label: string; signature: string; solscanUrl: string }>;
  markets?: DevnetMarketManifestEntry[];
}

interface CliArgs {
  dryRun: boolean;
  altOnly: boolean;
  skipPythSync: boolean;
  offline: boolean;
  programId?: string;
  rpcUrl?: string;
  keypairPath?: string;
  deploymentsPath: string;
}

interface LiveSpotPrices {
  solUsd: number;
  btcUsd: number;
  ethUsd: number;
  source: "pyth-hermes" | "fallback";
}

interface BootstrapMarketDef {
  marketId: number;
  symbol: string;
  instrumentKind: number;
  riskGroupId: number;
  resolutionKind: number;
  tickSizeMicroUsdc?: number;
  pythLazerFeedId: number;
  baseTakerFeeBps: number;
  baseMakerRebateBps: number;
  ammFBaseBps: number;
  initMarkProbOrPriceBps: number;
  expiryOffsetSec: bigint;
  parametricStrikeMicroUsdc: bigint;
  ammInitialLLots: bigint;
  initDEffMicroUsdc: bigint;
  simplex?: SimplexMarketInitExt;
  equation?: MarketEquationInitExt;
  microSlab?: MicroSlabInitExt;
  sourceMarketId?: number;
  linkedEventMarketId?: number;
}

function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {
    dryRun: false,
    altOnly: false,
    skipPythSync: false,
    offline: false,
    deploymentsPath: DEFAULT_DEPLOYMENTS_PATH,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i]!;
    if (tok === "--dry-run") {
      out.dryRun = true;
    } else if (tok === "--alt-only") {
      out.altOnly = true;
    } else if (tok === "--skip-pyth-sync") {
      out.skipPythSync = true;
    } else if (tok === "--offline") {
      out.offline = true;
    } else if (tok === "--program-id" && argv[i + 1]) {
      out.programId = argv[++i];
    } else if (tok === "--rpc-url" && argv[i + 1]) {
      out.rpcUrl = argv[++i];
    } else if (tok === "--keypair" && argv[i + 1]) {
      out.keypairPath = argv[++i];
    } else if (tok === "--deployments" && argv[i + 1]) {
      out.deploymentsPath = resolve(argv[++i]!);
    }
  }
  return out;
}

function detKeypair(label: string): Keypair {
  return Keypair.fromSeed(hashSha256(TEXT_ENCODER.encode(`MERIDIAN_DEVNET_BOOTSTRAP_V1:${label}`)));
}

function solscanAccount(pubkey: PublicKey | string): string {
  const s = typeof pubkey === "string" ? pubkey : pubkey.toBase58();
  return `https://solscan.io/account/${s}?cluster=devnet`;
}

function solscanTx(signature: string): string {
  return `https://solscan.io/tx/${signature}?cluster=devnet`;
}

function deriveDevnetLazerStoragePda(programId: PublicKey): { address: PublicKey; bump: number } {
  const [address, bump] = PublicKey.findProgramAddressSync([SEED_DEVNET_LAZER_STORAGE], programId);
  return { address, bump };
}

function deriveDevnetJitoRatePda(programId: PublicKey): { address: PublicKey; bump: number } {
  const [address, bump] = PublicKey.findProgramAddressSync([SEED_DEVNET_JITO_RATE], programId);
  return { address, bump };
}

function deriveAssociatedTokenAddress(owner: PublicKey, mint: PublicKey): PublicKey {
  const [ata] = PublicKey.findProgramAddressSync(
    [owner.toBytes(), SPL_TOKEN_PROGRAM_ID.toBytes(), mint.toBytes()],
    ASSOCIATED_TOKEN_PROGRAM_ID
  );
  return ata;
}

/** Raw SPL Token `InitializeMint2` (opcode `20`, 67 bytes, no SysvarRent required). */
function buildSplInitializeMint2Ix(
  mint: PublicKey,
  decimals: number,
  mintAuthority: PublicKey,
  freezeAuthority: PublicKey | null = null
): TransactionInstruction {
  const data = Buffer.alloc(67);
  data[0] = 20; // TokenInstruction::InitializeMint2
  data[1] = decimals & 0xff;
  mintAuthority.toBuffer().copy(data, 2);
  if (freezeAuthority) {
    data[34] = 1;
    freezeAuthority.toBuffer().copy(data, 35);
  } else {
    data[34] = 0;
  }
  return new TransactionInstruction({
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [{ pubkey: mint, isSigner: false, isWritable: true }],
    data,
  });
}

/** Raw SPL Token `InitializeAccount3` (opcode `18`, 33 bytes, no SysvarRent required). */
function buildSplInitializeAccount3Ix(
  account: PublicKey,
  mint: PublicKey,
  owner: PublicKey
): TransactionInstruction {
  const data = Buffer.alloc(33);
  data[0] = 18; // TokenInstruction::InitializeAccount3
  owner.toBuffer().copy(data, 1);
  return new TransactionInstruction({
    programId: SPL_TOKEN_PROGRAM_ID,
    keys: [
      { pubkey: account, isSigner: false, isWritable: true },
      { pubkey: mint, isSigner: false, isWritable: false },
    ],
    data,
  });
}

/** Raw SPL Token `MintTo` (opcode `7`, 9 bytes). */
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

/** Raw Associated Token Account `CreateIdempotent` (opcode `1`, 1 byte). */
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
    data: Buffer.from([1]), // AssociatedTokenAccountInstruction::CreateIdempotent
  });
}

function readU64Le(data: Uint8Array, offset: number): bigint {
  if (data.byteLength < offset + 8) return 0n;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(offset, true);
}

function readI64Le(data: Uint8Array, offset: number): bigint {
  if (data.byteLength < offset + 8) return 0n;
  return new DataView(data.buffer, data.byteOffset, data.byteLength).getBigInt64(offset, true);
}

function loadManifest(path: string): Partial<DevnetManifest> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) as Partial<DevnetManifest>;
  } catch {
    return {};
  }
}

function loadPayerKeypair(keypairPath: string | undefined, dryRun: boolean): Keypair {
  if (keypairPath) {
    const raw = JSON.parse(readFileSync(keypairPath, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  const envPath = process.env.SOLANA_KEYPAIR_PATH;
  if (envPath && existsSync(envPath)) {
    const raw = JSON.parse(readFileSync(envPath, "utf8")) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  if (dryRun) {
    return detKeypair("DRY_RUN_PAYER");
  }
  throw new Error(
    "Live Devnet bootstrap requires --keypair <path-to-id.json> or SOLANA_KEYPAIR_PATH (never commit keypairs!)"
  );
}

async function fetchLivePythHermesSpot(offline: boolean): Promise<LiveSpotPrices> {
  const fallback: LiveSpotPrices = {
    solUsd: 196,
    btcUsd: 95_000,
    ethUsd: 3_200,
    source: "fallback",
  };
  if (offline) return fallback;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 3_000);
  try {
    const resp = await fetch(HERMES_LATEST_URL, { signal: ctrl.signal });
    if (!resp.ok) return fallback;
    const json = (await resp.json()) as {
      parsed?: Array<{ id?: string; price?: { price?: string; expo?: number } }>;
    };
    const byId = new Map<string, number>();
    for (const item of json.parsed ?? []) {
      const id = (item.id ?? "").replace(/^0x/i, "").toLowerCase();
      const rawPrice = Number(item.price?.price ?? "0");
      const expo = Number(item.price?.expo ?? 0);
      if (Number.isFinite(rawPrice) && rawPrice > 0 && Number.isFinite(expo)) {
        byId.set(id, rawPrice * Math.pow(10, expo));
      }
    }
    const solUsd = byId.get(HERMES_SOL_ID);
    const btcUsd = byId.get(HERMES_BTC_ID);
    const ethUsd = byId.get(HERMES_ETH_ID);
    if (
      solUsd && solUsd > 1 && solUsd < 100_000 &&
      btcUsd && btcUsd > 1_000 && btcUsd < 10_000_000 &&
      ethUsd && ethUsd > 50 && ethUsd < 1_000_000
    ) {
      return {
        solUsd: Number(solUsd.toFixed(2)),
        btcUsd: Number(btcUsd.toFixed(2)),
        ethUsd: Number(ethUsd.toFixed(2)),
        source: "pyth-hermes",
      };
    }
    return fallback;
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exact 11-Market MERIDIAN V2 Catalog (`#1..#10` + `#32769`), matching `services/indexer-api/src/genesis.ts`:
 *  - #1 SOL-PERP, #2 BTC-PERP
 *  - #3 SOL-<strike>-24H (Parametric Pyth OR-pm-AMM)
 *  - #4 FOMC-CUT25 (Non-Parametric 4-Tier DCR)
 *  - #5 SOL-LT<low>, #6 SOL-<low>-<high>, #7 SOL-GE<high> (3-Outcome Range Simplex Cluster)
 *  - #8 SOL-FUND-SWAP (Boros-native Funding-Rate EMA Swap linked to #1)
 *  - #9 SOL/ETH×1000 (Rational Equation Perp: feed A=SOL #6, feed B=ETH #2, scaleExp=3)
 *  - #10 SOL×P(FOMC) (Probability-Weighted Equation Perp linked to #4)
 *  - #32769 MEME-PERP (0x8001 Permissionless $500-Bond Isolated Micro-Slab, feed #9)
 */
function buildBootstrapMarketDefs(spot: LiveSpotPrices): {
  markets: BootstrapMarketDef[];
  dynamicSolStrikeUsd: number;
  simplexLowUsd: number;
  simplexHighUsd: number;
} {
  const dynamicSolStrikeUsd = Math.max(20, Math.round((spot.solUsd * 1.02) / 5) * 5);
  const simplexLowUsd = Math.max(10, Math.round((spot.solUsd * 0.925) / 5) * 5);
  const simplexHighUsd = Math.max(simplexLowUsd + 10, Math.round((spot.solUsd * 1.075) / 5) * 5);
  const solInitIntUsd = Math.max(1, Math.round(spot.solUsd));
  const ratioInitUsd = Math.max(10, Math.round((spot.solUsd / spot.ethUsd) * 1_000));
  const probWeightedInitUsd = Math.max(10, Math.round(spot.solUsd * 0.64));

  const markets: BootstrapMarketDef[] = [
    {
      marketId: 1,
      symbol: "SOL-PERP",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: solInitIntUsd,
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 500_000_000_000n,
    },
    {
      marketId: 2,
      symbol: "BTC-PERP",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 1,
      resolutionKind: RESOLUTION_PERPETUAL,
      pythLazerFeedId: 1,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: 50_000, // immediately synced to live BTC spot in Step 6
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 1_000_000_000_000n,
    },
    {
      marketId: 3,
      symbol: `SOL-${dynamicSolStrikeUsd}-24H`,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 12,
      initMarkProbOrPriceBps: 4_800,
      expiryOffsetSec: 85n * 86_400n,
      parametricStrikeMicroUsdc: BigInt(dynamicSolStrikeUsd) * 1_000_000n,
      ammInitialLLots: 25_000n,
      initDEffMicroUsdc: 250_000_000_000n,
    },
    {
      marketId: 4,
      symbol: "FOMC-CUT25",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      pythLazerFeedId: 99,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 6_400,
      expiryOffsetSec: 7n * 86_400n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 50_000n,
      initDEffMicroUsdc: 400_000_000_000n,
    },
    // 3-Outcome Dynamic SOL Range Simplex Cluster (#5, #6, #7; ΣP = 106% -> live 0x45 arb)
    {
      marketId: 5,
      symbol: `SOL-LT${simplexLowUsd}`,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      pythLazerFeedId: 120,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 3_300,
      expiryOffsetSec: 30n * 86_400n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 10_000n,
      initDEffMicroUsdc: 50_000_000_000n,
      simplex: {
        simplexGroupId: 1,
        simplexNOutcomes: 3,
        simplexOutcomeIdx: 0,
        simplexAnchorMarketId: 5,
      },
    },
    {
      marketId: 6,
      symbol: `SOL-${simplexLowUsd}-${simplexHighUsd}`,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      pythLazerFeedId: 121,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 4_000,
      expiryOffsetSec: 30n * 86_400n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 10_000n,
      initDEffMicroUsdc: 50_000_000_000n,
      simplex: {
        simplexGroupId: 1,
        simplexNOutcomes: 3,
        simplexOutcomeIdx: 1,
        simplexAnchorMarketId: 5,
      },
    },
    {
      marketId: 7,
      symbol: `SOL-GE${simplexHighUsd}`,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      pythLazerFeedId: 122,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 10,
      initMarkProbOrPriceBps: 3_300,
      expiryOffsetSec: 30n * 86_400n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 10_000n,
      initDEffMicroUsdc: 50_000_000_000n,
      simplex: {
        simplexGroupId: 1,
        simplexNOutcomes: 3,
        simplexOutcomeIdx: 2,
        simplexAnchorMarketId: 5,
      },
    },
    // #8 SOL-FUND-SWAP (Boros-native Funding-Rate EMA Perp linked to #1 SOL-PERP)
    {
      marketId: 8,
      symbol: "SOL-FUND-SWAP",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 5,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: 100,
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 100_000_000_000n,
      equation: {
        feedBId: 0,
        eqOp: EQ_OP_FUNDING_RATE_EMA,
        linkedEventMktId: 1,
        scaleExp: 0,
      },
      sourceMarketId: 1,
    },
    // #9 SOL/ETH×1000 (Rational Equation Perp: feed A = SOL #6, feed B = ETH #2)
    {
      marketId: 9,
      symbol: "SOL/ETH×1000",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: ratioInitUsd,
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 100_000_000_000n,
      equation: {
        feedBId: 2,
        eqOp: EQ_OP_RATIO,
        linkedEventMktId: 0,
        scaleExp: 3,
      },
    },
    // #10 SOL×P(FOMC) (Probability-Weighted Equation Perp linked to #4 FOMC-CUT25)
    {
      marketId: 10,
      symbol: "SOL×P(FOMC)",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 0,
      resolutionKind: RESOLUTION_PERPETUAL,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 6,
      baseTakerFeeBps: 4,
      baseMakerRebateBps: -1,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: probWeightedInitUsd,
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 100_000_000_000n,
      equation: {
        feedBId: 0,
        eqOp: EQ_OP_PROB_WEIGHTED,
        linkedEventMktId: 4,
        scaleExp: 0,
      },
      linkedEventMarketId: 4,
    },
    // #32769 (0x8001) MEME-PERP (Permissionless $500-Bond Isolated Micro-Slab, feed #9)
    {
      marketId: 0x8001,
      symbol: "MEME-PERP",
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 9,
      baseTakerFeeBps: 20,
      baseMakerRebateBps: -5,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: 4,
      expiryOffsetSec: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      initDEffMicroUsdc: 0n,
      microSlab: {
        bondMicroUsdc: MICRO_SLAB_MIN_BOND_MICRO,
        creatorSubaccountId: 0,
      },
    },
  ];

  return { markets, dynamicSolStrikeUsd, simplexLowUsd, simplexHighUsd };
}

/**
 * Append SBF auto-allocation helper accounts (`SystemProgram`, `UsdcMint`, `TokenProgram`)
 * to `0x01 InitMarketAndSlab` in the exact positions required by `processor.rs:1032-1202`:
 *  - When `ammInitialLLots > 0`: `[5..8]` already hold `[adminUsdcToken, insuranceVault, TokenProgram]`,
 *    so append `[SystemProgram, UsdcMint]` (TokenProgram is already present at index 7!).
 *  - For `#8` (`eqOp === 5`), `#10` (`eqOp === 4`), `#32769` (`microSlab`), and standard `ammInitialLLots === 0`:
 *    append `[SystemProgram, UsdcMint, TokenProgram]` (keeping `SystemProgram` FIRST so `UsdcMint` never
 *    aliases `accounts[5]`/`accounts[7]` SPL seed checks!).
 */
function appendInitMarketAutoAllocHelpers(
  ix: TransactionInstruction,
  usdcMint: PublicKey,
  hasSplSeedAccounts: boolean
): TransactionInstruction {
  const keys = [...ix.keys];
  const hasKey = (pk: PublicKey) => keys.some((k) => k.pubkey.equals(pk));
  if (!hasKey(SystemProgram.programId)) {
    keys.push({ pubkey: SystemProgram.programId, isSigner: false, isWritable: false });
  }
  if (!hasKey(usdcMint)) {
    keys.push({ pubkey: usdcMint, isSigner: false, isWritable: false });
  }
  if (!hasSplSeedAccounts && !hasKey(SPL_TOKEN_PROGRAM_ID)) {
    keys.push({ pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false });
  }
  return new TransactionInstruction({
    programId: ix.programId,
    keys,
    data: ix.data,
  });
}

async function sendV0WithAlt(params: {
  connection: Connection;
  payer: Keypair;
  extraSigners?: Keypair[];
  instructions: TransactionInstruction[];
  lookupTables?: AddressLookupTableAccount[];
  computeUnits?: number;
  priorityFeeMicroLamports?: number;
}): Promise<string> {
  const maxAttempts = 3;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const { blockhash, lastValidBlockHeight } = await params.connection.getLatestBlockhash("confirmed");
      const ixs: TransactionInstruction[] = [];
      if (params.computeUnits) {
        ixs.push(ComputeBudgetProgram.setComputeUnitLimit({ units: params.computeUnits }));
      }
      if (params.priorityFeeMicroLamports) {
        ixs.push(
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: params.priorityFeeMicroLamports })
        );
      }
      ixs.push(...params.instructions);
      const msg = new TransactionMessage({
        payerKey: params.payer.publicKey,
        recentBlockhash: blockhash,
        instructions: ixs,
      }).compileToV0Message(params.lookupTables ?? []);
      const tx = new VersionedTransaction(msg);
      tx.sign([params.payer, ...(params.extraSigners ?? [])]);
      const sig = await params.connection.sendTransaction(tx, { skipPreflight: false, maxRetries: 3 });
      await params.connection.confirmTransaction(
        { signature: sig, blockhash, lastValidBlockHeight },
        "confirmed"
      );
      return sig;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const retryable =
        attempt < maxAttempts &&
        (msg.includes("Blockhash not found") ||
          msg.includes("block height exceeded") ||
          msg.includes("429") ||
          msg.includes("Too Many Requests") ||
          msg.includes("ECONNRESET") ||
          msg.includes("fetch failed"));
      if (!retryable) throw err;
      await new Promise((r) => setTimeout(r, 1_000 * attempt));
    }
  }
  throw lastErr;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const manifest = loadManifest(args.deploymentsPath);

  const programId = new PublicKey(args.programId ?? manifest.programId ?? PROGRAM_ID.toBase58());
  const rpcUrl = args.rpcUrl ?? manifest.rpcUrl ?? DEFAULT_RPC_URL;
  const payer = loadPayerKeypair(args.keypairPath, args.dryRun);
  const spot = await fetchLivePythHermesSpot(args.offline);

  console.log("========================================================================");
  console.log("  PROJECT MERIDIAN — FULL 11-MARKET SOLANA DEVNET BOOTSTRAP");
  console.log("========================================================================");
  console.log(`  Mode           : ${args.dryRun ? "DRY-RUN (0 SOL spent)" : "LIVE DEVNET"}`);
  console.log(`  Program ID     : ${programId.toBase58()}`);
  console.log(`  RPC URL        : ${rpcUrl}`);
  console.log(`  Authority      : ${payer.publicKey.toBase58()}`);
  console.log(
    `  Boot Spot USD  : SOL=$${spot.solUsd} | BTC=$${spot.btcUsd} | ETH=$${spot.ethUsd} (${spot.source})`
  );

  // 1. Derive all canonical protocol PDAs
  const globalCfg = deriveGlobalConfigPda(programId);
  const solVault = deriveSolVaultPda(programId);
  const jitoSolVault = deriveJitoSolVaultPda(programId);
  const lazerStorage = deriveDevnetLazerStoragePda(programId);
  const jitoRate = deriveDevnetJitoRatePda(programId);
  const backstopMlpVault = deriveLiquidityVaultPda(0, 0, programId);
  const juniorTailVault = deriveLiquidityVaultPda(1, 0, programId);
  const payerMargin = deriveMarginAccountPda(payer.publicKey, 0, programId);
  const teeEnclaves = [0, 1, 2, 3, 4].map((i) => detKeypair(`TEE_ENCLAVE_${i}`).publicKey);

  const { markets: marketDefs, dynamicSolStrikeUsd, simplexLowUsd, simplexHighUsd } =
    buildBootstrapMarketDefs(spot);
  const derivedMarkets = marketDefs.map((def) => ({
    def,
    market: deriveMarketStatePda(def.marketId, programId),
    slab: deriveOrderbookSlabPda(def.marketId, programId),
    vault: deriveMarketUsdcVaultPda(def.marketId, programId),
  }));
  const marketById = new Map(derivedMarkets.map((m) => [m.def.marketId, m]));

  // Resolve placeholder / existing mint & vault pubkeys for dry-run validation
  let usdcMint: PublicKey = new PublicKey(
    process.env.DEVNET_USDC_MINT ??
      manifest.usdcMint ??
      detKeypair("DEVNET_USDC_MINT_PREVIEW").publicKey.toBase58()
  );
  let jitosolMint: PublicKey = new PublicKey(
    process.env.DEVNET_JITOSOL_MINT ??
      manifest.jitosolMint ??
      detKeypair("DEVNET_JITOSOL_MINT_PREVIEW").publicKey.toBase58()
  );
  let insuranceVault: PublicKey = new PublicKey(
    process.env.DEVNET_INSURANCE_VAULT ??
      manifest.insuranceVault ??
      detKeypair("DEVNET_INSURANCE_VAULT_PREVIEW").publicKey.toBase58()
  );

  const buildAllInstructions = (params: {
    usdcMintPk: PublicKey;
    jitosolMintPk: PublicKey;
    insuranceVaultPk: PublicKey;
    nowSec: bigint;
  }) => {
    const payerUsdcAta = deriveAssociatedTokenAddress(payer.publicKey, params.usdcMintPk);
    const payerJitosolAta = deriveAssociatedTokenAddress(payer.publicKey, params.jitosolMintPk);

    // 0x00 InitGlobalConfig with trailing SBF auto-allocation helpers
    const baseGlobalIx = buildInitGlobalConfigInstruction(
      {
        admin: payer.publicKey,
        globalConfig: globalCfg.address,
        systemProgram: SystemProgram.programId,
      },
      {
        usdcMint: params.usdcMintPk,
        jitosolMint: params.jitosolMintPk,
        jitoStakePool: jitoRate.address,
        insuranceVault: params.insuranceVaultPk,
        pythLazerStorage: lazerStorage.address,
        dcrCouncilMerkleRoot: hashSha256(TEXT_ENCODER.encode("MERIDIAN_DEVNET_COUNCIL_V1")),
        groupSpotMicroUsdc: [
          BigInt(Math.round(spot.solUsd * 1_000_000)),
          BigInt(Math.round(spot.btcUsd * 1_000_000)),
          BigInt(Math.round(spot.ethUsd * 1_000_000)),
        ],
        groupMaintRadiusBps: [250, 250, 250],
        groupInitRadiusBps: [500, 500, 500],
        solLazerFeedId: 6,
        solMaintWeightBps: 9_250,
        solInitWeightBps: 8_500,
        jitosolMaintWeightBps: 9_000,
        jitosolInitWeightBps: 8_000,
        teeQuorumThreshold: 3,
        bump: globalCfg.bump,
        teeEnclaveSigners: teeEnclaves,
      },
      programId
    );
    const initGlobalIx = new TransactionInstruction({
      programId: baseGlobalIx.programId,
      keys: [
        ...baseGlobalIx.keys,
        { pubkey: lazerStorage.address, isSigner: false, isWritable: true },
        { pubkey: jitoRate.address, isSigner: false, isWritable: true },
        { pubkey: jitoSolVault.address, isSigner: false, isWritable: true },
        { pubkey: params.jitosolMintPk, isSigner: false, isWritable: false },
        { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: baseGlobalIx.data,
    });

    // 0x05 Liquidity Vaults (BackstopMlpVault $50k + JuniorTailVault $25k) with SystemProgram auto-alloc
    const buildVaultIx = (
      vaultPda: { address: PublicKey; bump: number },
      vaultKind: 0 | 1,
      maxSingleBps: number,
      maxGroupBps: number,
      depositMicro: bigint
    ) => {
      const ix = buildInitOrFundLiquidityVaultInstruction(
        {
          adminOrFunder: payer.publicKey,
          globalConfig: globalCfg.address,
          liquidityVault: vaultPda.address,
          funderUsdcToken: payerUsdcAta,
          insuranceVault: params.insuranceVaultPk,
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
        },
        {
          vaultKind,
          bump: vaultPda.bump,
          marketId: 0,
          maxSingleMarketCapBps: maxSingleBps,
          maxGroupCapBps: maxGroupBps,
          maxUtilizationBps: 8_000,
          depositAmountMicroUsdc: depositMicro,
        },
        programId
      );
      // Mark adminOrFunder writable + append SystemProgram for SBF ensure_pda_allocated
      const keys = ix.keys.map((k, idx) => (idx === 0 ? { ...k, isWritable: true } : k));
      keys.push({ pubkey: SystemProgram.programId, isSigner: false, isWritable: false });
      return new TransactionInstruction({ programId: ix.programId, keys, data: ix.data });
    };
    const initBackstopMlpIx = buildVaultIx(backstopMlpVault, 0, 200, 600, BACKSTOP_MLP_SEED_MICRO);
    const initJuniorTailIx = buildVaultIx(juniorTailVault, 1, 300, 900, JUNIOR_TAIL_SEED_MICRO);

    // 0x42 Deposit $2,000 Test USDC into payer MarginAccount (subaccount 0) with SystemProgram auto-alloc
    const baseDepositIx = buildDepositOrWithdrawMarginInstruction(
      {
        owner: payer.publicKey,
        globalConfig: globalCfg.address,
        marginAccount: payerMargin.address,
        userTokenAccount: payerUsdcAta,
        vaultTokenAccount: params.insuranceVaultPk,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      },
      {
        isDeposit: 1,
        assetId: 0,
        amount: PAYER_MARGIN_DEPOSIT_MICRO,
        subaccountId: 0,
      },
      programId
    );
    const depositPayerMarginIx = new TransactionInstruction({
      programId: baseDepositIx.programId,
      keys: [
        ...baseDepositIx.keys.map((k, idx) => (idx === 0 ? { ...k, isWritable: true } : k)),
        { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
      ],
      data: baseDepositIx.data,
    });

    // 0x01 All 11 Markets with SBF incremental realloc + MarketState + UsdcVault auto-allocation helpers
    const initMarketIxs = derivedMarkets.map(({ def, market, slab, vault }) => {
      const hasSplSeed = def.ammInitialLLots > 0n;
      const srcMkt = def.sourceMarketId !== undefined ? marketById.get(def.sourceMarketId) : undefined;
      const linkedEvt =
        def.linkedEventMarketId !== undefined ? marketById.get(def.linkedEventMarketId) : undefined;

      const baseIx = buildInitMarketAndSlabInstruction(
        {
          admin: payer.publicKey,
          globalConfig: globalCfg.address,
          marketState: market.address,
          orderbookSlab: slab.address,
          usdcVault: vault.address,
          sourceMarket: srcMkt?.market.address,
          sourceSlab: srcMkt?.slab.address,
          linkedEventMarket: linkedEvt?.market.address,
          creatorMargin: def.microSlab ? payerMargin.address : undefined,
          adminUsdcToken: hasSplSeed ? payerUsdcAta : undefined,
          insuranceVault: hasSplSeed ? params.insuranceVaultPk : undefined,
          tokenProgram: hasSplSeed ? SPL_TOKEN_PROGRAM_ID : undefined,
        },
        {
          marketId: def.marketId,
          instrumentKind: def.instrumentKind,
          riskGroupId: def.riskGroupId,
          resolutionKind: def.resolutionKind,
          comparisonOp: 0,
          bump: market.bump,
          vaultBump: vault.bump,
          slabBump: slab.bump,
          tickSizeMicroUsdc: def.tickSizeMicroUsdc,
          pythLazerFeedId: def.pythLazerFeedId,
          baseTakerFeeBps: def.baseTakerFeeBps,
          baseMakerRebateBps: def.baseMakerRebateBps,
          ammFBaseBps: def.ammFBaseBps,
          initMarkProbOrPriceBps: def.initMarkProbOrPriceBps,
          lotSizeMicroUsdc: 1_000_000n,
          expiryTsS: def.expiryOffsetSec > 0n ? params.nowSec + def.expiryOffsetSec : 0n,
          parametricStrikeMicroUsdc: def.parametricStrikeMicroUsdc,
          ammInitialLLots: def.ammInitialLLots,
          initDEffMicroUsdc: def.initDEffMicroUsdc,
          resolutionSpecHash: hashSha256(
            TEXT_ENCODER.encode(`MERIDIAN_DEVNET_SPEC_${def.marketId}_${def.symbol}`)
          ),
          simplex: def.simplex,
          equation: def.equation,
          microSlab: def.microSlab,
        },
        programId
      );
      const ix = appendInitMarketAutoAllocHelpers(baseIx, params.usdcMintPk, hasSplSeed);
      return { def, market, slab, vault, ix };
    });

    // 0x02 SyncPythLazerAndJito (2 compact v0+ALT batches covering ALL 11 markets, signed by `payer`!)
    // Note: `ed25519IxIdx = 1` when `ComputeBudgetProgram.setComputeUnitLimit` is prepended at index 0.
    const buildLazerSyncBatch = (batch: {
      label: string;
      marketIds: number[];
      extraMarketIds?: number[];
      feeds: Array<{ feedId: number; priceMicroUsdc: bigint; confBps: number }>;
      tsSec: bigint;
      ed25519IxIdx: number;
    }) => {
      const lazerMsg = encodePythLazerMessage({
        timestampUs: batch.tsSec * 1_000_000n,
        feeds: batch.feeds,
      });
      const lazerSig = signEd25519(lazerMsg, payer.secretKey.subarray(0, 32));
      const ed25519Ix = buildEd25519SigVerifyInstruction([
        { publicKey: lazerSig.publicKey, signature: lazerSig.signature, message: lazerMsg },
      ]);
      const syncIx = buildSyncPythLazerAndJitoInstruction(
        {
          keeper: payer.publicKey,
          globalConfig: globalCfg.address,
          lazerStorage: lazerStorage.address,
          jitoStakePool: jitoRate.address,
          marketUpdates: batch.marketIds.map((id) => {
            const m = marketById.get(id)!;
            return { marketState: m.market.address, orderbookSlab: m.slab.address };
          }),
          extraMarkets: (batch.extraMarketIds ?? []).map((id) => marketById.get(id)!.market.address),
        },
        { feedCount: batch.marketIds.length, ed25519IxIdx: batch.ed25519IxIdx },
        programId
      );
      return { label: batch.label, ed25519Ix, syncIx };
    };

    const solMicro = BigInt(Math.round(spot.solUsd * 1_000_000));
    const btcMicro = BigInt(Math.round(spot.btcUsd * 1_000_000));
    const ethMicro = BigInt(Math.round(spot.ethUsd * 1_000_000));
    const syncBatch1 = buildLazerSyncBatch({
      label: "0x02 SyncPythLazerAndJito (Batch 1: #1,#2,#3,#4,#8,#9)",
      marketIds: [1, 2, 3, 4, 8, 9],
      feeds: [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
        { feedId: 1, priceMicroUsdc: btcMicro, confBps: 6 },
        { feedId: 2, priceMicroUsdc: ethMicro, confBps: 8 },
        { feedId: 99, priceMicroUsdc: 640_000n, confBps: 5 },
      ],
      tsSec: params.nowSec,
      ed25519IxIdx: 1, // index 0 = ComputeBudgetProgram.setComputeUnitLimit
    });
    const syncBatch2 = buildLazerSyncBatch({
      label: "0x02 SyncPythLazerAndJito (Batch 2: #5,#6,#7,#10,#32769)",
      marketIds: [5, 6, 7, 10, 0x8001],
      extraMarketIds: [4],
      feeds: [
        { feedId: 6, priceMicroUsdc: solMicro, confBps: 8 },
        { feedId: 9, priceMicroUsdc: 4_000_000n, confBps: 15 },
        { feedId: 120, priceMicroUsdc: 330_000n, confBps: 5 },
        { feedId: 121, priceMicroUsdc: 400_000n, confBps: 5 },
        { feedId: 122, priceMicroUsdc: 330_000n, confBps: 5 },
      ],
      tsSec: params.nowSec,
      ed25519IxIdx: 1, // index 0 = ComputeBudgetProgram.setComputeUnitLimit
    });

    const altAddresses: PublicKey[] = [
      programId,
      globalCfg.address,
      params.usdcMintPk,
      params.jitosolMintPk,
      params.insuranceVaultPk,
      solVault.address,
      jitoSolVault.address,
      lazerStorage.address,
      jitoRate.address,
      backstopMlpVault.address,
      juniorTailVault.address,
      SYSVAR_INSTRUCTIONS_ID,
      SPL_TOKEN_PROGRAM_ID,
      SystemProgram.programId,
    ];
    for (const m of derivedMarkets) {
      altAddresses.push(m.market.address, m.slab.address, m.vault.address);
    }

    return {
      payerUsdcAta,
      payerJitosolAta,
      initGlobalIx,
      initBackstopMlpIx,
      initJuniorTailIx,
      depositPayerMarginIx,
      initMarketIxs,
      syncBatches: [syncBatch1, syncBatch2],
      altAddresses,
    };
  };

  // Dry-run compile & MTU check
  const nowSecInit = BigInt(Math.floor(Date.now() / 1000));
  const preview = buildAllInstructions({
    usdcMintPk: usdcMint,
    jitosolMintPk: jitosolMint,
    insuranceVaultPk: insuranceVault,
    nowSec: nowSecInit,
  });

  const [createAltIx, derivedAltPubkey] = AddressLookupTableProgram.createLookupTable({
    authority: payer.publicKey,
    payer: payer.publicKey,
    recentSlot: 1,
  });
  const mockAlt = new AddressLookupTableAccount({
    key: derivedAltPubkey,
    state: {
      deactivationSlot: BigInt("18446744073709551615"),
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: payer.publicKey,
      addresses: preview.altAddresses,
    },
  });
  const dummyBlockhash = detKeypair("DUMMY_BLOCKHASH").publicKey.toBase58();
  const compileSize = (ixs: TransactionInstruction[], useAlt = true): number => {
    const v0 = new VersionedTransaction(
      new TransactionMessage({
        payerKey: payer.publicKey,
        recentBlockhash: dummyBlockhash,
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }), ...ixs],
      }).compileToV0Message(useAlt ? [mockAlt] : [])
    );
    v0.sign([payer]);
    const len = v0.serialize().byteLength;
    if (len > 1_232) {
      throw new Error(`v0 transaction exceeded 1,232B Solana MTU: ${len}B`);
    }
    return len;
  };

  const globalTxBytes = compileSize([preview.initGlobalIx], false);
  const mlpTxBytes = compileSize([preview.initBackstopMlpIx], false);
  const tailTxBytes = compileSize([preview.initJuniorTailIx], false);
  const marginTxBytes = compileSize([preview.depositPayerMarginIx], false);
  const sync1Bytes = compileSize([preview.syncBatches[0]!.ed25519Ix, preview.syncBatches[0]!.syncIx], true);
  const sync2Bytes = compileSize([preview.syncBatches[1]!.ed25519Ix, preview.syncBatches[1]!.syncIx], true);
  for (const m of preview.initMarketIxs) {
    compileSize([m.ix], false);
  }

  console.log("");
  console.log("  Derived Core PDAs:");
  console.log(`    GlobalConfig     : ${globalCfg.address.toBase58()} (bump=${globalCfg.bump}, ${GLOBAL_CONFIG_SIZE}B)`);
  console.log(`    LazerStorage     : ${lazerStorage.address.toBase58()} (bump=${lazerStorage.bump}, 32B)`);
  console.log(`    JitoRateAccount  : ${jitoRate.address.toBase58()} (bump=${jitoRate.bump}, 8B)`);
  console.log(`    SolVault         : ${solVault.address.toBase58()} (bump=${solVault.bump})`);
  console.log(`    JitoSolVault     : ${jitoSolVault.address.toBase58()} (bump=${jitoSolVault.bump}, 165B SPL)`);
  console.log(`    BackstopMlpVault : ${backstopMlpVault.address.toBase58()} (bump=${backstopMlpVault.bump}, ${LIQUIDITY_VAULT_SIZE}B)`);
  console.log(`    JuniorTailVault  : ${juniorTailVault.address.toBase58()} (bump=${juniorTailVault.bump}, ${LIQUIDITY_VAULT_SIZE}B)`);
  console.log(`    PayerMargin(0)   : ${payerMargin.address.toBase58()} (bump=${payerMargin.bump}, ${MARGIN_ACCOUNT_SIZE}B)`);
  console.log(`    ALT Address Pool : ${preview.altAddresses.length} accounts (createIx=${createAltIx.data.byteLength}B)`);
  console.log(
    `    Dynamic Strikes  : Binary K=$${dynamicSolStrikeUsd} | Range Simplex <$${simplexLowUsd} / $${simplexLowUsd}-$${simplexHighUsd} / >=$${simplexHighUsd}`
  );
  console.log("");
  console.log("  Bootstrap Instructions Validated (all <= 1,232B Solana MTU):");
  console.log(
    `    [0x00] InitGlobalConfig : ${preview.initGlobalIx.data.byteLength}B payload, ${preview.initGlobalIx.keys.length} accts, ${globalTxBytes}B v0 tx`
  );
  console.log(
    `    [0x05] BackstopMlpVault : ${preview.initBackstopMlpIx.data.byteLength}B payload, ${preview.initBackstopMlpIx.keys.length} accts, ${mlpTxBytes}B v0 tx ($50,000 USDC)`
  );
  console.log(
    `    [0x05] JuniorTailVault  : ${preview.initJuniorTailIx.data.byteLength}B payload, ${preview.initJuniorTailIx.keys.length} accts, ${tailTxBytes}B v0 tx ($25,000 USDC)`
  );
  console.log(
    `    [0x42] PayerMargin Dep  : ${preview.depositPayerMarginIx.data.byteLength}B payload, ${preview.depositPayerMarginIx.keys.length} accts, ${marginTxBytes}B v0 tx ($2,000 USDC)`
  );
  for (const { def, ix } of preview.initMarketIxs) {
    console.log(
      `    [0x01] #${String(def.marketId).padStart(5, " ")} ${def.symbol.padEnd(14)} : ${ix.data.byteLength}B payload, ${ix.keys.length} accts (${MARKET_STATE_SIZE}B mkt + ${ORDERBOOK_SLAB_SIZE}B slab)`
    );
  }
  console.log(`    [0x02] Sync Batch 1     : ${sync1Bytes}B / 1,232B MTU (#1,#2,#3,#4,#8,#9)`);
  console.log(`    [0x02] Sync Batch 2     : ${sync2Bytes}B / 1,232B MTU (#5,#6,#7,#10,#32769)`);

  if (args.dryRun) {
    console.log("");
    console.log(
      "[bootstrap-devnet] DRY-RUN PASSED — all 11 markets, core PDAs, 0x00/0x05/0x42/0x01/0x02 payloads, and v0+ALT MTUs verified!"
    );
    return;
  }

  // ============================================================================
  // LIVE DEVNET EXECUTION (100% IDEMPOTENT & CHECKPOINTED AFTER EVERY STEP)
  // ============================================================================
  const connection = new Connection(rpcUrl, "confirmed");
  const payerBalLamports = await connection.getBalance(payer.publicKey, "confirmed");
  console.log("");
  console.log(
    `  [RPC] Connected! Payer balance = ${(payerBalLamports / 1e9).toFixed(4)} SOL`
  );

  const bootstrapTxs: Array<{ label: string; signature: string; solscanUrl: string }> = [
    ...(manifest.bootstrapTxs ?? []),
  ];
  let activeAltAddress: PublicKey | null =
    manifest.programId === programId.toBase58() && manifest.lookupTableAddress
      ? new PublicKey(manifest.lookupTableAddress)
      : null;

  const saveManifestCheckpoint = (): DevnetManifest => {
    const updated: DevnetManifest = {
      ...manifest,
      programId: programId.toBase58(),
      rpcUrl,
      solscanProgramUrl: manifest.solscanProgramUrl ?? solscanAccount(programId),
      lookupTableAddress: activeAltAddress?.toBase58() ?? manifest.lookupTableAddress,
      solscanAltUrl: activeAltAddress
        ? solscanAccount(activeAltAddress)
        : manifest.solscanAltUrl,
      globalConfigPda: globalCfg.address.toBase58(),
      solscanGlobalConfigUrl: solscanAccount(globalCfg.address),
      usdcMint: usdcMint.toBase58(),
      solscanUsdcMintUrl: solscanAccount(usdcMint),
      jitosolMint: jitosolMint.toBase58(),
      solscanJitosolMintUrl: solscanAccount(jitosolMint),
      insuranceVault: insuranceVault.toBase58(),
      solVault: solVault.address.toBase58(),
      jitosolVault: jitoSolVault.address.toBase58(),
      lazerStorage: lazerStorage.address.toBase58(),
      jitoRateAccount: jitoRate.address.toBase58(),
      backstopMlpVault: backstopMlpVault.address.toBase58(),
      juniorTailVault: juniorTailVault.address.toBase58(),
      adminPubkey: payer.publicKey.toBase58(),
      bootSpotUsd: {
        sol: spot.solUsd,
        btc: spot.btcUsd,
        eth: spot.ethUsd,
        source: spot.source,
      },
      bootstrapTxs,
      markets: derivedMarkets.map((m) => ({
        marketId: m.def.marketId,
        symbol: m.def.symbol,
        marketPda: m.market.address.toBase58(),
        slabPda: m.slab.address.toBase58(),
        vaultPda: m.vault.address.toBase58(),
        solscanMarketUrl: solscanAccount(m.market.address),
      })),
    };
    mkdirSync(dirname(args.deploymentsPath), { recursive: true });
    writeFileSync(args.deploymentsPath, JSON.stringify(updated, null, 2) + "\n", "utf8");
    return updated;
  };

  const recordTx = (label: string, signature: string) => {
    bootstrapTxs.push({ label, signature, solscanUrl: solscanTx(signature) });
    console.log(`  [TX OK] ${label} -> ${signature}`);
  };

  // Check if GlobalConfig already exists on-chain first (if so, respect its recorded mints/vaults!)
  const existingGlobalInfo = await connection.getAccountInfo(globalCfg.address, "confirmed");
  const globalAlreadyInit =
    existingGlobalInfo !== null &&
    existingGlobalInfo.owner.equals(programId) &&
    existingGlobalInfo.data.byteLength === GLOBAL_CONFIG_SIZE &&
    readU64Le(existingGlobalInfo.data, 0) === DISC_GLOBAL_CONFIG;

  if (globalAlreadyInit && existingGlobalInfo) {
    // GlobalConfig layout: [0..8] disc, [8..40] admin, [40..72] usdc_mint, [72..104] jitosol_mint,
    // [104..136] jito_stake_pool, [136..168] insurance_vault
    usdcMint = new PublicKey(existingGlobalInfo.data.subarray(40, 72));
    jitosolMint = new PublicKey(existingGlobalInfo.data.subarray(72, 104));
    insuranceVault = new PublicKey(existingGlobalInfo.data.subarray(136, 168));
    console.log(
      `  [STEP 1/2] Detected live GlobalConfig on-chain; reusing USDC=${usdcMint.toBase58()}, JitoSOL=${jitosolMint.toBase58()}, InsuranceVault=${insuranceVault.toBase58()}`
    );
  }

  // ============================================================================
  // STEP 1 — SPL MINTS, INSURANCE VAULT, PAYER ATAs & SOL VAULT (IDEMPOTENT)
  // ============================================================================
  if (!args.altOnly) {
    console.log("");
    console.log("[STEP 1] Ensuring Devnet SPL Mints, InsuranceVault, Payer ATAs & SolVault...");
    const mintRent = await connection.getMinimumBalanceForRentExemption(SPL_MINT_SIZE);
    const tokenAcctRent = await connection.getMinimumBalanceForRentExemption(SPL_TOKEN_ACCOUNT_SIZE);

    // 1a. Test USDC Mint (6 decimals)
    const usdcMintCand = process.env.DEVNET_USDC_MINT ?? manifest.usdcMint;
    const usdcMintInfo =
      globalAlreadyInit || usdcMintCand
        ? await connection.getAccountInfo(usdcMint, "confirmed")
        : null;
    if (usdcMintInfo && usdcMintInfo.owner.equals(SPL_TOKEN_PROGRAM_ID) && usdcMintInfo.data.byteLength >= SPL_MINT_SIZE) {
      console.log(`  [SKIP] Test USDC Mint exists on-chain: ${usdcMint.toBase58()}`);
    } else {
      const kp = Keypair.generate();
      usdcMint = kp.publicKey;
      const sig = await sendV0WithAlt({
        connection,
        payer,
        extraSigners: [kp],
        instructions: [
          SystemProgram.createAccount({
            fromPubkey: payer.publicKey,
            newAccountPubkey: usdcMint,
            lamports: mintRent,
            space: SPL_MINT_SIZE,
            programId: SPL_TOKEN_PROGRAM_ID,
          }),
          buildSplInitializeMint2Ix(usdcMint, 6, payer.publicKey, null),
        ],
        computeUnits: 100_000,
      });
      recordTx(`CreateTestUsdcMint (${usdcMint.toBase58()})`, sig);
      saveManifestCheckpoint();
    }

    // 1b. Test JitoSOL Mint (9 decimals)
    const jitoMintCand = process.env.DEVNET_JITOSOL_MINT ?? manifest.jitosolMint;
    const jitoMintInfo =
      globalAlreadyInit || jitoMintCand
        ? await connection.getAccountInfo(jitosolMint, "confirmed")
        : null;
    if (jitoMintInfo && jitoMintInfo.owner.equals(SPL_TOKEN_PROGRAM_ID) && jitoMintInfo.data.byteLength >= SPL_MINT_SIZE) {
      console.log(`  [SKIP] Test JitoSOL Mint exists on-chain: ${jitosolMint.toBase58()}`);
    } else {
      const kp = Keypair.generate();
      jitosolMint = kp.publicKey;
      const sig = await sendV0WithAlt({
        connection,
        payer,
        extraSigners: [kp],
        instructions: [
          SystemProgram.createAccount({
            fromPubkey: payer.publicKey,
            newAccountPubkey: jitosolMint,
            lamports: mintRent,
            space: SPL_MINT_SIZE,
            programId: SPL_TOKEN_PROGRAM_ID,
          }),
          buildSplInitializeMint2Ix(jitosolMint, 9, payer.publicKey, null),
        ],
        computeUnits: 100_000,
      });
      recordTx(`CreateTestJitoSolMint (${jitosolMint.toBase58()})`, sig);
      saveManifestCheckpoint();
    }

    // 1c. InsuranceVault SPL Token Account (mint = Test USDC, owner = GlobalConfig PDA)
    const insVaultCand = process.env.DEVNET_INSURANCE_VAULT ?? manifest.insuranceVault;
    const insVaultInfo =
      globalAlreadyInit || insVaultCand
        ? await connection.getAccountInfo(insuranceVault, "confirmed")
        : null;
    const insVaultMatchesMint =
      insVaultInfo !== null &&
      insVaultInfo.owner.equals(SPL_TOKEN_PROGRAM_ID) &&
      insVaultInfo.data.byteLength >= SPL_TOKEN_ACCOUNT_SIZE &&
      new PublicKey(insVaultInfo.data.subarray(0, 32)).equals(usdcMint) &&
      new PublicKey(insVaultInfo.data.subarray(32, 64)).equals(globalCfg.address);

    if (insVaultMatchesMint) {
      console.log(`  [SKIP] InsuranceVault exists on-chain: ${insuranceVault.toBase58()}`);
    } else {
      const kp = Keypair.generate();
      insuranceVault = kp.publicKey;
      const sig = await sendV0WithAlt({
        connection,
        payer,
        extraSigners: [kp],
        instructions: [
          SystemProgram.createAccount({
            fromPubkey: payer.publicKey,
            newAccountPubkey: insuranceVault,
            lamports: tokenAcctRent,
            space: SPL_TOKEN_ACCOUNT_SIZE,
            programId: SPL_TOKEN_PROGRAM_ID,
          }),
          buildSplInitializeAccount3Ix(insuranceVault, usdcMint, globalCfg.address),
        ],
        computeUnits: 100_000,
      });
      recordTx(`CreateInsuranceVault (${insuranceVault.toBase58()})`, sig);
      saveManifestCheckpoint();
    }

    // 1d. Ensure Payer ATAs + Mint 500,000 Test USDC & 100 Test JitoSOL (idempotent top-up)
    const payerUsdcAta = deriveAssociatedTokenAddress(payer.publicKey, usdcMint);
    const payerJitosolAta = deriveAssociatedTokenAddress(payer.publicKey, jitosolMint);
    const [usdcAtaInfo, jitoAtaInfo] = await connection.getMultipleAccountsInfo(
      [payerUsdcAta, payerJitosolAta],
      "confirmed"
    );
    const curUsdcBal = usdcAtaInfo ? readU64Le(usdcAtaInfo.data, 64) : 0n;
    const curJitoBal = jitoAtaInfo ? readU64Le(jitoAtaInfo.data, 64) : 0n;

    const mintIxs: TransactionInstruction[] = [];
    if (!usdcAtaInfo) {
      mintIxs.push(buildCreateAtaIdempotentIx(payer.publicKey, payerUsdcAta, payer.publicKey, usdcMint));
    }
    if (curUsdcBal < TARGET_PAYER_USDC_MICRO) {
      const delta = TARGET_PAYER_USDC_MICRO - curUsdcBal;
      mintIxs.push(buildSplMintToIx(usdcMint, payerUsdcAta, payer.publicKey, delta));
    }
    if (!jitoAtaInfo) {
      mintIxs.push(buildCreateAtaIdempotentIx(payer.publicKey, payerJitosolAta, payer.publicKey, jitosolMint));
    }
    if (curJitoBal < TARGET_PAYER_JITOSOL_LAMPORTS) {
      const delta = TARGET_PAYER_JITOSOL_LAMPORTS - curJitoBal;
      mintIxs.push(buildSplMintToIx(jitosolMint, payerJitosolAta, payer.publicKey, delta));
    }
    if (mintIxs.length > 0) {
      const sig = await sendV0WithAlt({
        connection,
        payer,
        instructions: mintIxs,
        computeUnits: 150_000,
      });
      recordTx("MintInitialDevnetUsdcAndJitoSol", sig);
      saveManifestCheckpoint();
    } else {
      console.log(
        `  [SKIP] Payer ATAs already funded (USDC=${Number(curUsdcBal) / 1e6}, JitoSOL=${Number(curJitoBal) / 1e9})`
      );
    }

    // 1e. Fund SolVault PDA (`[b"meridian_sol_vault"]`) with 0.05 SOL rent-exempt cushion
    const solVaultLamports = await connection.getBalance(solVault.address, "confirmed");
    if (solVaultLamports < SOL_VAULT_SEED_LAMPORTS) {
      const delta = SOL_VAULT_SEED_LAMPORTS - solVaultLamports;
      const sig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [
          SystemProgram.transfer({
            fromPubkey: payer.publicKey,
            toPubkey: solVault.address,
            lamports: delta,
          }),
        ],
        computeUnits: 50_000,
      });
      recordTx(`FundSolVault (+${(delta / 1e9).toFixed(4)} SOL)`, sig);
      saveManifestCheckpoint();
    } else {
      console.log(
        `  [SKIP] SolVault already funded (${(solVaultLamports / 1e9).toFixed(4)} SOL at ${solVault.address.toBase58()})`
      );
    }
  }

  // Rebuild all live instructions using the finalized on-chain mints & InsuranceVault
  const liveNowSec = BigInt(Math.floor(Date.now() / 1000));
  const live = buildAllInstructions({
    usdcMintPk: usdcMint,
    jitosolMintPk: jitosolMint,
    insuranceVaultPk: insuranceVault,
    nowSec: liveNowSec,
  });

  // ============================================================================
  // STEP 2 — 0x00 InitGlobalConfig (auto-allocates GlobalConfig + LazerStorage + JitoRate + JitoSolVault)
  // ============================================================================
  if (!args.altOnly) {
    console.log("");
    console.log("[STEP 2] 0x00 InitGlobalConfig (+ LazerStorage, JitoRate, JitoSolVault PDAs)...");
    if (globalAlreadyInit) {
      console.log(`  [SKIP] GlobalConfig already initialized at ${globalCfg.address.toBase58()}`);
    } else {
      const gSig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [live.initGlobalIx],
        computeUnits: 300_000,
      });
      recordTx("0x00 InitGlobalConfig (+Lazer/JitoRate/JitoSolVault)", gSig);
      saveManifestCheckpoint();
    }
  }

  // ============================================================================
  // STEP 3 — 0x05 Liquidity Vaults (BackstopMlpVault $50k + JuniorTailVault $25k)
  // ============================================================================
  if (!args.altOnly) {
    console.log("");
    console.log("[STEP 3] 0x05 InitOrFundLiquidityVault (BackstopMlpVault + JuniorTailVault)...");
    const [mlpInfo, tailInfo] = await connection.getMultipleAccountsInfo(
      [backstopMlpVault.address, juniorTailVault.address],
      "confirmed"
    );
    const mlpReady =
      mlpInfo !== null &&
      mlpInfo.owner.equals(programId) &&
      mlpInfo.data.byteLength === LIQUIDITY_VAULT_SIZE &&
      readU64Le(mlpInfo.data, 0) === DISC_LIQUIDITY_VAULT;
    const tailReady =
      tailInfo !== null &&
      tailInfo.owner.equals(programId) &&
      tailInfo.data.byteLength === LIQUIDITY_VAULT_SIZE &&
      readU64Le(tailInfo.data, 0) === DISC_LIQUIDITY_VAULT;

    if (mlpReady) {
      console.log(`  [SKIP] BackstopMlpVault already initialized at ${backstopMlpVault.address.toBase58()}`);
    } else {
      const sig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [live.initBackstopMlpIx],
        computeUnits: 250_000,
      });
      recordTx("0x05 InitOrFundLiquidityVault (BackstopMlpVault $50k)", sig);
      saveManifestCheckpoint();
    }

    if (tailReady) {
      console.log(`  [SKIP] JuniorTailVault already initialized at ${juniorTailVault.address.toBase58()}`);
    } else {
      const sig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [live.initJuniorTailIx],
        computeUnits: 250_000,
      });
      recordTx("0x05 InitOrFundLiquidityVault (JuniorTailVault $25k)", sig);
      saveManifestCheckpoint();
    }
  }

  // ============================================================================
  // STEP 4 — 0x01 ALL 11 LIVE MARKETS (#1..#10 + 0x42 Payer Margin + #32769 MEME-PERP)
  // ============================================================================
  let initializedMarketCount = 0;
  if (!args.altOnly) {
    console.log("");
    console.log("[STEP 4] 0x01 Initializing ALL 11 Live Markets (#1..#10 + #32769 MEME-PERP)...");

    for (const entry of live.initMarketIxs) {
      const { def, market, slab, ix } = entry;

      // Before #32769 MEME-PERP (permissionless $500-bond Micro-Slab), ensure payer's MarginAccount
      // (subaccount 0) is allocated and funded with >= $500 Test USDC via 0x42!
      if (def.microSlab) {
        const marginInfo = await connection.getAccountInfo(payerMargin.address, "confirmed");
        const marginInit =
          marginInfo !== null &&
          marginInfo.owner.equals(programId) &&
          marginInfo.data.byteLength === MARGIN_ACCOUNT_SIZE &&
          readU64Le(marginInfo.data, 0) === DISC_MARGIN_ACCOUNT;
        // MarginAccount layout: [0..8] disc, [8..40] owner, [40..72] delegate, [72..80] usdc_balance_micro (i64)
        const marginUsdcMicro = marginInit && marginInfo ? readI64Le(marginInfo.data, 72) : 0n;
        if (marginInit && marginUsdcMicro >= MICRO_SLAB_MIN_BOND_MICRO) {
          console.log(
            `  [SKIP] 0x42 Payer MarginAccount already funded ($${(Number(marginUsdcMicro) / 1e6).toFixed(2)} USDC)`
          );
        } else {
          const depSig = await sendV0WithAlt({
            connection,
            payer,
            instructions: [live.depositPayerMarginIx],
            computeUnits: 250_000,
          });
          recordTx("0x42 DepositPayerMargin ($2,000 USDC for Micro-Slab bond)", depSig);
          saveManifestCheckpoint();
        }
      }

      const [mInfo, sInfo] = await connection.getMultipleAccountsInfo(
        [market.address, slab.address],
        "confirmed"
      );
      const mAlreadyInit =
        mInfo !== null &&
        mInfo.owner.equals(programId) &&
        mInfo.data.byteLength === MARKET_STATE_SIZE &&
        readU64Le(mInfo.data, 0) === DISC_MARKET_STATE;

      if (mAlreadyInit) {
        console.log(`  [SKIP] 0x01 Market #${def.marketId} (${def.symbol}) already initialized`);
        initializedMarketCount += 1;
        continue;
      }

      let curSlabLen = sInfo && sInfo.owner.equals(programId) ? sInfo.data.byteLength : 0;
      const totalSteps =
        curSlabLen < ORDERBOOK_SLAB_SIZE
          ? Math.ceil((ORDERBOOK_SLAB_SIZE - curSlabLen) / REALLOC_STEP_BYTES)
          : 1;
      console.log(
        `  [INIT] Market #${def.marketId} (${def.symbol}) — slab=${curSlabLen}/${ORDERBOOK_SLAB_SIZE}B (${totalSteps} step${totalSteps === 1 ? "" : "s"})`
      );

      let step = 0;
      const maxSteps = 16;
      let lastSig = "";
      while (step < maxSteps) {
        step += 1;
        lastSig = await sendV0WithAlt({
          connection,
          payer,
          instructions: [ix],
          computeUnits: 400_000,
        });
        const [postM, postS] = await connection.getMultipleAccountsInfo(
          [market.address, slab.address],
          "confirmed"
        );
        curSlabLen = postS && postS.owner.equals(programId) ? postS.data.byteLength : 0;
        const postInit =
          postM !== null &&
          postM.owner.equals(programId) &&
          postM.data.byteLength === MARKET_STATE_SIZE &&
          readU64Le(postM.data, 0) === DISC_MARKET_STATE;
        if (postInit) {
          break;
        }
        if (step % 4 === 0 || curSlabLen >= ORDERBOOK_SLAB_SIZE) {
          console.log(
            `         #${def.marketId} (${def.symbol}) realloc step ${step}: slab=${curSlabLen}/${ORDERBOOK_SLAB_SIZE}B`
          );
        }
      }

      const finalMInfo = await connection.getAccountInfo(market.address, "confirmed");
      if (
        !finalMInfo ||
        !finalMInfo.owner.equals(programId) ||
        finalMInfo.data.byteLength !== MARKET_STATE_SIZE ||
        readU64Le(finalMInfo.data, 0) !== DISC_MARKET_STATE
      ) {
        throw new Error(
          `Market #${def.marketId} (${def.symbol}) did not finish initialization after ${step} steps (slab=${curSlabLen}B)`
        );
      }

      recordTx(`0x01 InitMarket #${def.marketId} (${def.symbol}) [${step} steps]`, lastSig);
      saveManifestCheckpoint();
      initializedMarketCount += 1;
    }
  }

  // ============================================================================
  // STEP 5 — EXTEND CANONICAL ADDRESS LOOKUP TABLE (ALT)
  // ============================================================================
  console.log("");
  console.log("[STEP 5] Syncing Canonical Address Lookup Table (ALT)...");
  let existingAltKeys = new Set<string>();
  let loadedExistingAlt: AddressLookupTableAccount | null = null;
  if (activeAltAddress) {
    try {
      const resp = await connection.getAddressLookupTable(activeAltAddress);
      if (resp.value) {
        loadedExistingAlt = resp.value;
        existingAltKeys = new Set(resp.value.state.addresses.map((k) => k.toBase58()));
        console.log(
          `  [ALT] Reusing existing on-chain ALT: ${activeAltAddress.toBase58()} (${existingAltKeys.size} keys)`
        );
      }
    } catch {
      loadedExistingAlt = null;
    }
  }

  let extendedOnThisRun = false;
  if (!loadedExistingAlt) {
    const recentSlot = await connection.getSlot("finalized");
    const [liveCreateAltIx, createdAlt] = AddressLookupTableProgram.createLookupTable({
      authority: payer.publicKey,
      payer: payer.publicKey,
      recentSlot,
    });
    activeAltAddress = createdAlt;
    const createAltSig = await sendV0WithAlt({
      connection,
      payer,
      instructions: [liveCreateAltIx],
    });
    recordTx("CreateAddressLookupTable", createAltSig);
    saveManifestCheckpoint();
  }

  // Deduplicate desired ALT keys
  const uniqueAltKeys: PublicKey[] = [];
  const seenDesired = new Set<string>();
  for (const k of live.altAddresses) {
    const s = k.toBase58();
    if (!seenDesired.has(s)) {
      seenDesired.add(s);
      uniqueAltKeys.push(k);
    }
  }

  const missingAltKeys = uniqueAltKeys.filter((k) => !existingAltKeys.has(k.toBase58()));
  if (missingAltKeys.length === 0) {
    console.log(`  [SKIP] ALT already contains all ${uniqueAltKeys.length} canonical protocol addresses`);
  } else {
    for (let off = 0; off < missingAltKeys.length; off += 20) {
      const chunk = missingAltKeys.slice(off, off + 20);
      const extendIx = AddressLookupTableProgram.extendLookupTable({
        payer: payer.publicKey,
        authority: payer.publicKey,
        lookupTable: activeAltAddress!,
        addresses: chunk,
      });
      const extSig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [extendIx],
      });
      recordTx(`ExtendALT[${off}..${off + chunk.length - 1}]`, extSig);
      extendedOnThisRun = true;
    }
    saveManifestCheckpoint();
  }

  // Wait for Solana's mandatory 1-slot ALT warmup (`currentSlot > lastExtendedSlot`)
  let liveAlts: AddressLookupTableAccount[] = [];
  if (activeAltAddress) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const altResp = await connection.getAddressLookupTable(activeAltAddress);
      const currentSlot = await connection.getSlot("confirmed");
      if (altResp.value) {
        liveAlts = [altResp.value];
        if (!extendedOnThisRun || currentSlot > altResp.value.state.lastExtendedSlot) {
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 600));
    }
  }

  if (args.altOnly) {
    const updated = saveManifestCheckpoint();
    console.log("");
    console.log(`[bootstrap-devnet] ALT-ONLY COMPLETE! Updated ${args.deploymentsPath}`);
    console.log(`  ALT Address : ${updated.lookupTableAddress}`);
    console.log(`  Solscan ALT : ${updated.solscanAltUrl}`);
    return;
  }

  // ============================================================================
  // STEP 6 — INITIAL 0x02 SyncPythLazerAndJito (REAL ED25519 SIGNED BY `payer`)
  // ============================================================================
  if (!args.skipPythSync && initializedMarketCount === derivedMarkets.length) {
    console.log("");
    console.log("[STEP 6] 0x02 SyncPythLazerAndJito (fresh Ed25519 oracle timestamps across all 11 markets)...");
    // Re-sign right before submission so Clock freshness (<= 300s) is exact!
    const freshSync = buildAllInstructions({
      usdcMintPk: usdcMint,
      jitosolMintPk: jitosolMint,
      insuranceVaultPk: insuranceVault,
      nowSec: BigInt(Math.floor(Date.now() / 1000)),
    });
    for (const batch of freshSync.syncBatches) {
      const sig = await sendV0WithAlt({
        connection,
        payer,
        instructions: [batch.ed25519Ix, batch.syncIx],
        lookupTables: liveAlts,
        computeUnits: 400_000,
      });
      recordTx(batch.label, sig);
      saveManifestCheckpoint();
    }
  }

  // ============================================================================
  // STEP 7 — FINAL MANIFEST SUMMARY (ZERO PRIVATE KEYS)
  // ============================================================================
  const finalManifest = saveManifestCheckpoint();
  console.log("");
  console.log("========================================================================");
  console.log("  [bootstrap-devnet] LIVE SOLANA DEVNET BOOTSTRAP COMPLETE!");
  console.log("========================================================================");
  console.log(`  Manifest         : ${args.deploymentsPath}`);
  console.log(`  Program ID       : ${finalManifest.programId}`);
  console.log(`  Solscan Program  : ${finalManifest.solscanProgramUrl}`);
  console.log(`  GlobalConfig PDA : ${finalManifest.globalConfigPda}`);
  console.log(`  Test USDC Mint   : ${finalManifest.usdcMint}`);
  console.log(`  Test JitoSOL Mint: ${finalManifest.jitosolMint}`);
  console.log(`  ALT Address      : ${finalManifest.lookupTableAddress}`);
  console.log(`  Solscan ALT      : ${finalManifest.solscanAltUrl}`);
  console.log(`  Markets Live     : ${finalManifest.markets?.length ?? 0} / 11`);
}

main().catch((err) => {
  console.error("[bootstrap-devnet] ERROR:", err instanceof Error ? err.message : err);
  process.exit(1);
});
