import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PublicKey } from "./solana_lite";
import { getKernelProgramIdBytes } from "./ffi";

// Canonical MERIDIAN Program ID (32 bytes matching programs/meridian-program/src/lib.rs)
export const MERIDIAN_PROGRAM_ID_BYTES = getKernelProgramIdBytes();
export const MERIDIAN_PROGRAM_ID = new PublicKey(MERIDIAN_PROGRAM_ID_BYTES);

// Canonical MERIDIAN Structured Notes & Fair-Genesis Program ID (`MerdStruc1111111111111111111111111111111111`)
export const MERIDIAN_STRUCTURED_PROGRAM_ID = new PublicKey("MerdStruc1111111111111111111111111111111111");
export const MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES = MERIDIAN_STRUCTURED_PROGRAM_ID.toBytes();

// Deployed Solana Devnet Program IDs (`[For P2-3]` fallback when env + `deployments/devnet.json` are absent)
export const DEVNET_CLEARING_PROGRAM_ID = new PublicKey("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
export const DEVNET_STRUCTURED_PROGRAM_ID = new PublicKey("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");

export const SYSTEM_PROGRAM_ID = new PublicKey("11111111111111111111111111111111");
export const SPL_TOKEN_PROGRAM_ID = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const ASSOCIATED_TOKEN_PROGRAM_ID = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
export const ED25519_PROGRAM_ID = new PublicKey("Ed25519SigVerify111111111111111111111111111");
export const SYSVAR_INSTRUCTIONS_ID = new PublicKey("Sysvar1nstructions1111111111111111111111111");
export const SYSVAR_CLOCK_PUBKEY = new PublicKey("SysvarC1ock11111111111111111111111111111111");
export const PYTH_LAZER_STORAGE_ID = new PublicKey("3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL");
export const BPF_LOADER_UPGRADEABLE_ID = new PublicKey("BPFLoaderUpgradeab1e11111111111111111111111");
export const ADDRESS_LOOKUP_TABLE_PROGRAM_ID = new PublicKey("AddressLookupTab1e1111111111111111111111111");

export const SEED_GLOBAL_CONFIG = Buffer.from("meridian_global_config");
export const SEED_MARKET_STATE = Buffer.from("meridian_market");
export const SEED_MARKET_VAULT = Buffer.from("meridian_market_vault");
export const SEED_SLAB = Buffer.from("meridian_slab");
export const SEED_MARGIN = Buffer.from("meridian_margin");
export const SEED_VAULT_POOL = Buffer.from("meridian_vault_pool");
export const SEED_LP_POS = Buffer.from("meridian_lp_pos");
export const SEED_SOL_VAULT = Buffer.from("meridian_sol_vault");
export const SEED_JITOSOL_VAULT = Buffer.from("meridian_jitosol_vault");
export const SEED_USER_TOKEN_ATA = Buffer.from("meridian_user_ata");
export const SEED_LAZER_STORAGE = Buffer.from("meridian_lazer_storage");
export const SEED_JITO_RATE = Buffer.from("meridian_jito_rate");

// Stage 2 (`MERIDIAN_PROGRAM_ID`) PDA seeds
export const SEED_OPTION_SERIES = Buffer.from("meridian_opt_series");
export const SEED_COLLATERAL_EXT = Buffer.from("meridian_coll_ext");
export const SEED_COLLATERAL_VAULT = Buffer.from("meridian_coll_vault");
export const SEED_MARKET_RISK_LEDGER = Buffer.from("meridian_risk_ledger");
export const SEED_CORRELATION_CLUSTER = Buffer.from("meridian_corr_cluster");
export const SEED_TRANCHE_VAULT = Buffer.from("meridian_tranche_vlt");
export const SEED_TRANCHE_TOKEN_VAULT = Buffer.from("meridian_tranche_usdc");
export const SEED_TRANCHE_RECEIPT_MINT = Buffer.from("meridian_tranche_mint");
export const SEED_TRANCHE_QUEUE_ESCROW = Buffer.from("meridian_tranche_q_esc");
export const SEED_WITHDRAW_TICKET = Buffer.from("meridian_wd_ticket");

// Stage 3 Structured Notes & Fair-Genesis (`MERIDIAN_STRUCTURED_PROGRAM_ID`) PDA seeds
export const SEED_OP_AMM_POOL = Buffer.from("meridian_op_amm_pool");
export const SEED_NOTE_SERIES = Buffer.from("meridian_note_series");
export const SEED_SERIES_AUTH = Buffer.from("meridian_series_auth");
export const SEED_SERIES_RECEIPT_MINT = Buffer.from("meridian_series_receipt_mint");
export const SEED_SERIES_USDC_VAULT = Buffer.from("meridian_series_usdc_vault");
export const SEED_NOTE_RECEIPT = Buffer.from("meridian_note_receipt");
export const SEED_SERIES_POOL = Buffer.from("meridian_series_pool");
export const SEED_FAIR_GENESIS = Buffer.from("meridian_fair_genesis");
export const SEED_AUCTION_AUTH = Buffer.from("meridian_auction_auth");
export const SEED_GENESIS_USDC_VAULT = Buffer.from("meridian_genesis_usdc_vault");
export const SEED_GENESIS_TOKEN_VAULT = Buffer.from("meridian_genesis_token_vault");
export const SEED_GENESIS_BID = Buffer.from("meridian_genesis_bid");

export interface DevnetManifestMarket {
  marketId: number;
  symbol: string;
  title?: string;
  category?: string;
  resolutionSummary?: string;
  marketPda: string;
  slabPda: string;
  vaultPda: string;
}

export interface DevnetManifest {
  programId: string;
  structuredProgramId?: string;
  rpcUrl: string;
  deployedAtUtc?: string;
  soSha256?: string;
  soBytes?: number;
  deploySignature?: string;
  solscanProgramUrl?: string;
  solscanTxUrl?: string;
  lookupTableAddress?: string;
  solscanAltUrl?: string;
  usdcMint?: string;
  jitosolMint?: string;
  insuranceVault?: string;
  solVault?: string;
  jitosolVault?: string;
  lazerStorage?: string;
  jitoRateAccount?: string;
  backstopMlpVault?: string;
  juniorTailVault?: string;
  adminPubkey?: string;
  bootstrapTxs?: Array<{ label: string; signature: string; solscanUrl: string }>;
  markets?: DevnetManifestMarket[];
}

export function repairMojibake(s: string): string {
  return s
    .replace(/\u00C3\u0097|\u00C3\u2014/g, "\u00D7")
    .replace(/\u00E2\u2030\u00A5/g, "\u2265")
    .replace(/\u00E2\u2030\u00A4/g, "\u2264")
    .replace(/\u00C2\u00B5/g, "\u00B5")
    .replace(/\u00C3\u00B7/g, "\u00F7");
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
        if (Array.isArray(parsed.markets)) {
          for (const m of parsed.markets) {
            if (typeof m.symbol === "string") m.symbol = repairMojibake(m.symbol);
            if (typeof m.title === "string") m.title = repairMojibake(m.title);
            if (typeof m.category === "string") m.category = repairMojibake(m.category);
            if (typeof m.resolutionSummary === "string") {
              m.resolutionSummary = repairMojibake(m.resolutionSummary);
            }
          }
        }
        if (Array.isArray(parsed.bootstrapTxs)) {
          for (const tx of parsed.bootstrapTxs) {
            if (typeof tx.label === "string") tx.label = repairMojibake(tx.label);
          }
        }
        return parsed;
      }
    } catch {
      // ignore unreadable manifest candidate
    }
  }
  return null;
}

export function isDevnetEnvActive(): boolean {
  return Boolean(process.env.SOLANA_RPC_URL || process.env.MERIDIAN_DEVNET === "1");
}

/**
 * Dynamically resolve the active MERIDIAN Program ID:
 * - In Devnet mode (`SOLANA_RPC_URL` / `MERIDIAN_DEVNET=1` or `forceDevnet === true`), resolves from
 *   explicit override -> `MERIDIAN_PROGRAM_ID` env -> `deployments/devnet.json` -> `DEVNET_CLEARING_PROGRAM_ID` (`6MG9Lp...`).
 * - In unit tests where `SOLANA_RPC_URL` is unset, falls back strictly to `MERIDIAN_PROGRAM_ID` (`Merd1an...`).
 */
export function resolveActiveProgramId(opts?: {
  programId?: PublicKey | string;
  forceDevnet?: boolean;
  manifest?: DevnetManifest | null;
}): PublicKey {
  if (opts?.programId) {
    return opts.programId instanceof PublicKey ? opts.programId : new PublicKey(opts.programId);
  }
  if (opts?.forceDevnet || isDevnetEnvActive()) {
    const envPid = process.env.MERIDIAN_PROGRAM_ID?.trim();
    if (envPid) {
      return new PublicKey(envPid);
    }
    const manifest = opts?.manifest !== undefined ? opts.manifest : loadDevnetManifest();
    if (manifest?.programId) {
      return new PublicKey(manifest.programId);
    }
    return DEVNET_CLEARING_PROGRAM_ID;
  }
  return MERIDIAN_PROGRAM_ID;
}

/**
 * Dynamically resolve the active MERIDIAN Structured Notes & Fair-Genesis Program ID (`[For P2-3]`):
 * Priority: `opts?.structuredProgramId` -> `process.env.MERIDIAN_STRUCTURED_PROGRAM_ID` ->
 * (when `forceDevnet || isDevnetEnvActive()`: `manifest?.structuredProgramId` -> `DEVNET_STRUCTURED_PROGRAM_ID`) ->
 * `MERIDIAN_STRUCTURED_PROGRAM_ID`.
 */
export function resolveActiveStructuredProgramId(opts?: {
  structuredProgramId?: string | PublicKey;
  forceDevnet?: boolean;
  manifest?: DevnetManifest | null;
}): PublicKey {
  if (opts?.structuredProgramId) {
    return opts.structuredProgramId instanceof PublicKey
      ? opts.structuredProgramId
      : new PublicKey(opts.structuredProgramId);
  }
  const envPid = process.env.MERIDIAN_STRUCTURED_PROGRAM_ID?.trim();
  if (envPid) {
    return new PublicKey(envPid);
  }
  if (opts?.forceDevnet || isDevnetEnvActive()) {
    const manifest = opts?.manifest !== undefined ? opts.manifest : loadDevnetManifest();
    if (manifest?.structuredProgramId) {
      return new PublicKey(manifest.structuredProgramId);
    }
    return DEVNET_STRUCTURED_PROGRAM_ID;
  }
  return MERIDIAN_STRUCTURED_PROGRAM_ID;
}

export function u16Le(v: number): Buffer {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(v, 0);
  return b;
}

export function u32Le(v: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(v >>> 0, 0);
  return b;
}

export function u64Le(v: number | bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(v), 0);
  return b;
}

export function deriveGlobalConfigPda(programId: PublicKey = MERIDIAN_PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_GLOBAL_CONFIG], programId);
}

export function deriveMarketPda(
  marketId: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_MARKET_STATE, u16Le(marketId)], programId);
}

export function deriveMarketVaultPda(
  marketId: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_MARKET_VAULT, u16Le(marketId)], programId);
}

export function deriveSlabPda(
  marketId: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_SLAB, u16Le(marketId)], programId);
}

export function deriveMarginPda(
  owner: PublicKey,
  subaccountId = 0,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_MARGIN, owner.toBytes(), u16Le(subaccountId)],
    programId
  );
}

export function deriveLiquidityVaultPda(
  vaultKind: number,
  marketId = 0,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_VAULT_POOL, Uint8Array.of(vaultKind), u16Le(marketId)],
    programId
  );
}

export function deriveLpPositionPda(
  vaultOrMarket: PublicKey,
  owner: PublicKey,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_LP_POS, vaultOrMarket.toBytes(), owner.toBytes()],
    programId
  );
}

export function deriveSolVaultPda(programId: PublicKey = MERIDIAN_PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_SOL_VAULT], programId);
}

export function deriveJitoSolVaultPda(programId: PublicKey = MERIDIAN_PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_JITOSOL_VAULT], programId);
}

export function deriveLazerStoragePda(programId: PublicKey = MERIDIAN_PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_LAZER_STORAGE], programId);
}

export function deriveJitoRatePda(programId: PublicKey = MERIDIAN_PROGRAM_ID): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_JITO_RATE], programId);
}

export function deriveUserTokenPda(
  owner: PublicKey,
  mint: PublicKey,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_USER_TOKEN_ATA, owner.toBytes(), mint.toBytes()],
    programId
  );
}

export function deriveAssociatedTokenAddress(
  owner: PublicKey,
  mint: PublicKey,
  tokenProgramId: PublicKey = SPL_TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [owner.toBytes(), tokenProgramId.toBytes(), mint.toBytes()],
    associatedTokenProgramId
  );
}

export function pubkeyPrefixU64(pubkeyBytes: Uint8Array): bigint {
  const view = new DataView(pubkeyBytes.buffer, pubkeyBytes.byteOffset, 8);
  return view.getBigUint64(0, true);
}

export function parsePubkeyBytes(input: string): Uint8Array {
  return new PublicKey(input).toBytes();
}

export function pubkeyToBase58(bytes: Uint8Array): string {
  return new PublicKey(bytes).toBase58();
}

// ============================================================================
// Stage 2 PDA Derivations (`MERIDIAN_PROGRAM_ID`)
// ============================================================================

export function deriveOptionSeriesPda(
  seriesId: number | bigint,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_OPTION_SERIES, u64Le(seriesId)], programId);
}

export function deriveCollateralExtPda(
  marginAccount: PublicKey,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_COLLATERAL_EXT, marginAccount.toBytes()], programId);
}

export function deriveCollateralVaultPda(
  receiptMint: PublicKey,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_COLLATERAL_VAULT, receiptMint.toBytes()], programId);
}

export function deriveMarketRiskLedgerPda(
  marketId: number | bigint,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_MARKET_RISK_LEDGER, u64Le(marketId)], programId);
}

export function deriveCorrelationClusterPda(
  clusterId: number | bigint,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_CORRELATION_CLUSTER, u64Le(clusterId)], programId);
}

export function deriveTrancheVaultPda(
  trancheKind: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_TRANCHE_VAULT, Uint8Array.of(trancheKind)], programId);
}

export function deriveTrancheUsdcVaultPda(
  trancheKind: number,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_TRANCHE_TOKEN_VAULT, Uint8Array.of(trancheKind)], programId);
}

export function deriveTrancheReceiptMintPda(
  trancheKind: number,
  programIdOrEpoch: PublicKey | bigint | number = MERIDIAN_PROGRAM_ID,
  shareEpochOrProgramId: bigint | number | PublicKey = 0n
): [PublicKey, number] {
  const pid =
    programIdOrEpoch instanceof PublicKey
      ? programIdOrEpoch
      : shareEpochOrProgramId instanceof PublicKey
        ? shareEpochOrProgramId
        : MERIDIAN_PROGRAM_ID;
  const epoch =
    typeof programIdOrEpoch === "bigint" || typeof programIdOrEpoch === "number"
      ? BigInt(programIdOrEpoch)
      : typeof shareEpochOrProgramId === "bigint" || typeof shareEpochOrProgramId === "number"
        ? BigInt(shareEpochOrProgramId)
        : 0n;
  const seeds =
    epoch === 0n
      ? [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind)]
      : [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind), u64Le(epoch)];
  return PublicKey.findProgramAddressSync(seeds, pid);
}

export function deriveTrancheQueueEscrowPda(
  trancheKind: number,
  programIdOrEpoch: PublicKey | bigint | number = MERIDIAN_PROGRAM_ID,
  shareEpochOrProgramId: bigint | number | PublicKey = 0n
): [PublicKey, number] {
  const pid =
    programIdOrEpoch instanceof PublicKey
      ? programIdOrEpoch
      : shareEpochOrProgramId instanceof PublicKey
        ? shareEpochOrProgramId
        : MERIDIAN_PROGRAM_ID;
  const epoch =
    typeof programIdOrEpoch === "bigint" || typeof programIdOrEpoch === "number"
      ? BigInt(programIdOrEpoch)
      : typeof shareEpochOrProgramId === "bigint" || typeof shareEpochOrProgramId === "number"
        ? BigInt(shareEpochOrProgramId)
        : 0n;
  const seeds =
    epoch === 0n
      ? [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind)]
      : [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind), u64Le(epoch)];
  return PublicKey.findProgramAddressSync(seeds, pid);
}

export function deriveWithdrawTicketPda(
  trancheVault: PublicKey,
  owner: PublicKey,
  ticketId: number | bigint,
  programId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_WITHDRAW_TICKET, trancheVault.toBytes(), owner.toBytes(), u64Le(ticketId)],
    programId
  );
}

// ============================================================================
// Stage 3 Structured Notes & Fair-Genesis PDAs (`MERIDIAN_STRUCTURED_PROGRAM_ID`)
// ============================================================================

export function deriveOpAmmPoolPda(
  poolId: number,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_OP_AMM_POOL, u16Le(poolId)], programId);
}

export function deriveStructuredSeriesPda(
  seriesId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_NOTE_SERIES, u64Le(seriesId)], programId);
}

export function deriveSeriesAuthPda(
  seriesId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_SERIES_AUTH, u64Le(seriesId)], programId);
}

export function deriveSeriesReceiptMintPda(
  seriesId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_SERIES_RECEIPT_MINT, u64Le(seriesId)], programId);
}

export function deriveSeriesUsdcVaultPda(
  seriesId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_SERIES_USDC_VAULT, u64Le(seriesId)], programId);
}

export function deriveSeriesMarginPda(
  seriesId: number | bigint,
  structuredProgramId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID,
  clearingProgramId: PublicKey = MERIDIAN_PROGRAM_ID
): [PublicKey, number] {
  const [authPda] = deriveSeriesAuthPda(seriesId, structuredProgramId);
  return deriveMarginPda(authPda, 0, clearingProgramId);
}

export function deriveNoteReceiptPda(
  seriesPubkey: PublicKey,
  owner: PublicKey,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_NOTE_RECEIPT, seriesPubkey.toBytes(), owner.toBytes()],
    programId
  );
}

export function deriveSeriesPoolBindingPda(
  seriesPubkey: PublicKey | Uint8Array,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  const seriesBytes =
    seriesPubkey instanceof PublicKey ? seriesPubkey.toBytes() : seriesPubkey;
  return PublicKey.findProgramAddressSync([SEED_SERIES_POOL, seriesBytes], programId);
}

export function deriveFairGenesisPda(
  auctionId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_FAIR_GENESIS, u64Le(auctionId)], programId);
}

export function deriveAuctionAuthPda(
  auctionId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_AUCTION_AUTH, u64Le(auctionId)], programId);
}

export function deriveGenesisUsdcVaultPda(
  auctionId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_GENESIS_USDC_VAULT, u64Le(auctionId)], programId);
}

export function deriveGenesisTokenVaultPda(
  auctionId: number | bigint,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_GENESIS_TOKEN_VAULT, u64Le(auctionId)], programId);
}

export function deriveGenesisBidPda(
  auctionPubkey: PublicKey,
  bidder: PublicKey,
  bidSeq: number,
  programId: PublicKey = MERIDIAN_STRUCTURED_PROGRAM_ID
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_GENESIS_BID, auctionPubkey.toBytes(), bidder.toBytes(), u32Le(bidSeq)],
    programId
  );
}
