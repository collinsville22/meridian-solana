import { PublicKey } from "@solana/web3.js";
import { base58 } from "@scure/base";
import {
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR,
  PROGRAM_ID_STR,
  PYTH_LAZER_PROGRAM_ID_STR,
  SEED_SERIES_POOL,
  SEED_STR_AUCTION_AUTH,
  SEED_STR_COLLATERAL_EXT,
  SEED_STR_COLLATERAL_VAULT,
  SEED_STR_CORRELATION_CLUSTER,
  SEED_STR_FAIR_GENESIS,
  SEED_STR_GENESIS_BID,
  SEED_STR_GENESIS_TOKEN_VAULT,
  SEED_STR_GENESIS_USDC_VAULT,
  SEED_STR_MARKET_RISK_LEDGER,
  SEED_STR_NOTE_RECEIPT,
  SEED_STR_OPTION_SERIES,
  SEED_STR_OP_AMM_POOL,
  SEED_STR_SERIES_AUTH,
  SEED_STR_SERIES_RECEIPT_MINT,
  SEED_STR_SERIES_USDC_VAULT,
  SEED_STR_STRUCTURED_SERIES,
  SEED_STR_TRANCHE_QUEUE_ESCROW,
  SEED_STR_TRANCHE_RECEIPT_MINT,
  SEED_STR_TRANCHE_USDC_VAULT,
  SEED_STR_TRANCHE_VAULT,
  SEED_STR_WITHDRAW_TICKET,
  SPL_TOKEN_PROGRAM_ID,
} from "./constants.js";
export {
  ACCOUNT_DISCRIMINATOR_ASCII,
  COLLATERAL_EXT_SIZE,
  COMPACT_SLAB_SIZE,
  CORRELATION_CLUSTER_SIZE,
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  DISC_COLLATERAL_EXT,
  DISC_COMPACT_SLAB,
  DISC_CORRELATION_CLUSTER,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  DISC_GLOBAL_CONFIG,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_HYPER_SIMPLEX_MARKET,
  DISC_HYPER_SIMPLEX_POSITION,
  DISC_LIQUIDITY_VAULT,
  DISC_LP_POSITION,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_RISK_LEDGER,
  DISC_MARKET_STATE,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OPTION_SERIES,
  DISC_OP_AMM_POOL_STATE,
  DISC_ORDERBOOK_SLAB,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  FAIR_GENESIS_AUCTION_SIZE,
  GENESIS_BID_RECEIPT_SIZE,
  GLOBAL_CONFIG_SIZE,
  GOVERNANCE_TIMELOCK_SIZE,
  HYPER_SIMPLEX_MARKET_SIZE,
  HYPER_SIMPLEX_POSITION_SIZE,
  LIQUIDITY_VAULT_SIZE,
  LP_POSITION_SIZE,
  MARGIN_ACCOUNT_SIZE,
  MARKET_RISK_LEDGER_SIZE,
  MARKET_STATE_SIZE,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OPTION_SERIES_SIZE,
  OP_AMM_POOL_STATE_SIZE,
  ORDERBOOK_SLAB_SIZE,
  PROGRAM_ID_DISPLAY_STR,
  PROGRAM_ID_STR,
  PYTH_LAZER_PROGRAM_ID_STR,
  SERIES_POOL_BINDING_SIZE,
  SPL_TOKEN_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID_STR,
  STRUCTURED_NOTE_SERIES_SIZE,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  base58ToBytes,
  bytesToBase58,
} from "./constants.js";

export const PROGRAM_ID = /*#__PURE__*/ new PublicKey(PROGRAM_ID_STR);
export const STRUCTURED_PROGRAM_ID = /*#__PURE__*/ new PublicKey(
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR
);
export const MERIDIAN_STRUCTURED_PROGRAM_PK = STRUCTURED_PROGRAM_ID;
export const PYTH_LAZER_PROGRAM_ID = /*#__PURE__*/ new PublicKey(PYTH_LAZER_PROGRAM_ID_STR);
export const ED25519_PROGRAM_ID = /*#__PURE__*/ new PublicKey(
  "Ed25519SigVerify111111111111111111111111111"
);
export const SYSVAR_INSTRUCTIONS_ID = /*#__PURE__*/ new PublicKey(
  "Sysvar1nstructions1111111111111111111111111"
);
export const PYTH_LAZER_STORAGE_ID = /*#__PURE__*/ new PublicKey(
  "3rdJbqfnagQ4yx9HXJViD4zc4xpiSqmFsKpPuSCQVyQL"
);
export const ASSOCIATED_TOKEN_PROGRAM_ID = /*#__PURE__*/ new PublicKey(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"
);
export const SYSTEM_PROGRAM_ID = /*#__PURE__*/ new PublicKey(
  "11111111111111111111111111111111"
);

// Canonical PDA seed prefixes (`crates/meridian-core/src/lib.rs` & `programs/meridian-program/src/processor.rs`)
const enc = /*#__PURE__*/ new TextEncoder();
export const SEED_GLOBAL_CONFIG = /*#__PURE__*/ enc.encode("meridian_global_config");
export const SEED_MARKET_STATE = /*#__PURE__*/ enc.encode("meridian_market");
export const SEED_MARKET_VAULT = /*#__PURE__*/ enc.encode("meridian_market_vault");
export const SEED_SLAB = /*#__PURE__*/ enc.encode("meridian_slab");
export const SEED_MARGIN = /*#__PURE__*/ enc.encode("meridian_margin");
export const SEED_VAULT_POOL = /*#__PURE__*/ enc.encode("meridian_vault_pool");
export const SEED_LP_POS = /*#__PURE__*/ enc.encode("meridian_lp_pos");
export const SEED_SOL_VAULT = /*#__PURE__*/ enc.encode("meridian_sol_vault");
export const SEED_JITOSOL_VAULT = /*#__PURE__*/ enc.encode("meridian_jitosol_vault");
export const SEED_USER_TOKEN_ATA = /*#__PURE__*/ enc.encode("meridian_user_ata");
export const SEED_LAZER_STORAGE = /*#__PURE__*/ enc.encode("meridian_lazer_storage");
export const SEED_JITO_RATE = /*#__PURE__*/ enc.encode("meridian_jito_rate");
export const SEED_HYPER_MARKET = /*#__PURE__*/ enc.encode("meridian_hyper_mkt");
export const SEED_HYPER_POS = /*#__PURE__*/ enc.encode("meridian_hyper_pos");
export const SEED_COMPACT_SLAB = /*#__PURE__*/ enc.encode("meridian_compact_slab");
export const SEED_GOV_TIMELOCK = /*#__PURE__*/ enc.encode("meridian_gov_timelock");

// Stage 2 Clearinghouse PDA seed prefixes (10)
export const SEED_OPTION_SERIES = /*#__PURE__*/ enc.encode(SEED_STR_OPTION_SERIES);
export const SEED_COLLATERAL_EXT = /*#__PURE__*/ enc.encode(SEED_STR_COLLATERAL_EXT);
export const SEED_COLLATERAL_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_COLLATERAL_VAULT);
export const SEED_MARKET_RISK_LEDGER = /*#__PURE__*/ enc.encode(SEED_STR_MARKET_RISK_LEDGER);
export const SEED_CORRELATION_CLUSTER = /*#__PURE__*/ enc.encode(SEED_STR_CORRELATION_CLUSTER);
export const SEED_TRANCHE_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_TRANCHE_VAULT);
export const SEED_TRANCHE_USDC_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_TRANCHE_USDC_VAULT);
export const SEED_TRANCHE_RECEIPT_MINT = /*#__PURE__*/ enc.encode(SEED_STR_TRANCHE_RECEIPT_MINT);
export const SEED_TRANCHE_QUEUE_ESCROW = /*#__PURE__*/ enc.encode(SEED_STR_TRANCHE_QUEUE_ESCROW);
export const SEED_WITHDRAW_TICKET = /*#__PURE__*/ enc.encode(SEED_STR_WITHDRAW_TICKET);

// meridian-structured PDA seed prefixes (11)
export const SEED_STRUCTURED_SERIES = /*#__PURE__*/ enc.encode(SEED_STR_STRUCTURED_SERIES);
export const SEED_SERIES_AUTH = /*#__PURE__*/ enc.encode(SEED_STR_SERIES_AUTH);
export const SEED_NOTE_RECEIPT = /*#__PURE__*/ enc.encode(SEED_STR_NOTE_RECEIPT);
export const SEED_OP_AMM_POOL = /*#__PURE__*/ enc.encode(SEED_STR_OP_AMM_POOL);
export const SEED_FAIR_GENESIS = /*#__PURE__*/ enc.encode(SEED_STR_FAIR_GENESIS);
export const SEED_AUCTION_AUTH = /*#__PURE__*/ enc.encode(SEED_STR_AUCTION_AUTH);
export const SEED_GENESIS_BID = /*#__PURE__*/ enc.encode(SEED_STR_GENESIS_BID);
export const SEED_SERIES_RECEIPT_MINT = /*#__PURE__*/ enc.encode(SEED_STR_SERIES_RECEIPT_MINT);
export const SEED_SERIES_USDC_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_SERIES_USDC_VAULT);
export const SEED_GENESIS_USDC_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_GENESIS_USDC_VAULT);
export const SEED_GENESIS_TOKEN_VAULT = /*#__PURE__*/ enc.encode(SEED_STR_GENESIS_TOKEN_VAULT);

export interface DerivedPda {
  address: PublicKey;
  bump: number;
}

export type PdaResult = DerivedPda;

export function u16LeBytes(val: number): Uint8Array {
  const out = new Uint8Array(2);
  const view = new DataView(out.buffer);
  view.setUint16(0, val, true);
  return out;
}

export function u32LeBytes(val: number): Uint8Array {
  const out = new Uint8Array(4);
  const view = new DataView(out.buffer);
  view.setUint32(0, val >>> 0, true);
  return out;
}

export function u64LeBytes(val: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, typeof val === "bigint" ? val : BigInt(val), true);
  return out;
}

export function toPublicKey(key: PublicKey | Uint8Array | string): PublicKey {
  if (key instanceof PublicKey) return key;
  return new PublicKey(key);
}

export function pubkeyToBytes(key: PublicKey | Uint8Array | string): Uint8Array {
  if (key instanceof Uint8Array) {
    if (key.length !== 32) {
      throw new Error(`Expected 32-byte pubkey, got ${key.length}`);
    }
    return key;
  }
  if (typeof key === "string") {
    return base58.decode(key);
  }
  return key.toBytes();
}

/**
 * First 8 bytes (Little-Endian u64) of a 32-byte Pubkey.
 * Matches `meridian_program::loader::pubkey_prefix_u64` and `MarginAccount::margin_key_prefix`.
 */
export function pubkeyPrefixU64(key: PublicKey | Uint8Array | string): bigint {
  const bytes = pubkeyToBytes(key);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getBigUint64(0, true);
}

export function deriveGlobalConfigPda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_GLOBAL_CONFIG],
    programId
  );
  return { address, bump };
}

export function deriveMarketStatePda(
  marketId: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_MARKET_STATE, u16LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

export function deriveMarketUsdcVaultPda(
  marketId: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_MARKET_VAULT, u16LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

export function deriveOrderbookSlabPda(
  marketId: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_SLAB, u16LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

export function deriveMarginAccountPda(
  owner: PublicKey | Uint8Array | string,
  subaccountId = 0,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const ownerBytes = pubkeyToBytes(owner);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_MARGIN, ownerBytes, u16LeBytes(subaccountId)],
    programId
  );
  return { address, bump };
}

export function deriveLiquidityVaultPda(
  vaultKind: number,
  marketId = 0,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_VAULT_POOL, Uint8Array.of(vaultKind & 0xff), u16LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

export function deriveLpPositionPda(
  vaultOrMarket: PublicKey | Uint8Array | string,
  owner: PublicKey | Uint8Array | string,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const targetBytes = pubkeyToBytes(vaultOrMarket);
  const ownerBytes = pubkeyToBytes(owner);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_LP_POS, targetBytes, ownerBytes],
    programId
  );
  return { address, bump };
}

export function deriveSolVaultPda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync([SEED_SOL_VAULT], programId);
  return { address, bump };
}

export function deriveJitoSolVaultPda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync([SEED_JITOSOL_VAULT], programId);
  return { address, bump };
}

export function deriveUserTokenPda(
  owner: PublicKey | Uint8Array | string,
  mint: PublicKey | Uint8Array | string,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const ownerBytes = pubkeyToBytes(owner);
  const mintBytes = pubkeyToBytes(mint);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_USER_TOKEN_ATA, ownerBytes, mintBytes],
    programId
  );
  return { address, bump };
}

/** Devnet Pyth Lazer Storage PDA (`[b"meridian_lazer_storage"]`, 32-byte trusted Ed25519 signer). */
export function deriveLazerStoragePda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_LAZER_STORAGE],
    programId
  );
  return { address, bump };
}

/** Devnet Jito Rate PDA (`[b"meridian_jito_rate"]`, 8-byte exchange rate bps). */
export function deriveJitoRatePda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_JITO_RATE],
    programId
  );
  return { address, bump };
}

/** Canonical Solana Associated Token Account PDA (`[owner, SPL_TOKEN_PROGRAM_ID, mint]` under `ATokenGPv...`). */
export function deriveAssociatedTokenAddress(
  owner: PublicKey | Uint8Array | string,
  mint: PublicKey | Uint8Array | string,
  tokenProgramId: PublicKey = SPL_TOKEN_PROGRAM_ID,
  associatedTokenProgramId: PublicKey = ASSOCIATED_TOKEN_PROGRAM_ID
): DerivedPda {
  const ownerBytes = pubkeyToBytes(owner);
  const mintBytes = pubkeyToBytes(mint);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [ownerBytes, tokenProgramId.toBytes(), mintBytes],
    associatedTokenProgramId
  );
  return { address, bump };
}

/** Phase 1: `HyperSimplexMarket` PDA (`[b"meridian_hyper_mkt", event_id.to_le_bytes()]`, `4,096 B`). */
export function deriveHyperSimplexMarketPda(
  eventId: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_HYPER_MARKET, u32LeBytes(eventId)],
    programId
  );
  return { address, bump };
}

/** Phase 1: `HyperSimplexPosition` PDA (`[b"meridian_hyper_pos", event_id_le, owner, subaccount_id_le]`, `1,152 B`). */
export function deriveHyperSimplexPositionPda(
  eventId: number,
  owner: PublicKey | Uint8Array | string,
  subaccountId = 0,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const ownerBytes = pubkeyToBytes(owner);
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_HYPER_POS, u32LeBytes(eventId), ownerBytes, u16LeBytes(subaccountId)],
    programId
  );
  return { address, bump };
}

/** Phase 1: Standalone `CompactBinarySlab` PDA (`[b"meridian_compact_slab", market_id_le]`, `9,264 B`). */
export function deriveCompactSlabPda(
  marketId: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COMPACT_SLAB, u16LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

/** Phase 1: Promoted Hyper-Simplex `CompactBinarySlab` PDA (`[b"meridian_compact_slab", event_id_le, [outcome_idx]]`). */
export function derivePromotedCompactSlabPda(
  eventId: number,
  outcomeIdx: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COMPACT_SLAB, u32LeBytes(eventId), Uint8Array.of(outcomeIdx & 0xff)],
    programId
  );
  return { address, bump };
}

/** Phase 3: Timelocked `GovernanceTimelock` PDA (`[b"meridian_gov_timelock"]`, `256 B`). */
export function deriveGovernanceTimelockPda(programId: PublicKey = PROGRAM_ID): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync([SEED_GOV_TIMELOCK], programId);
  return { address, bump };
}

// ============================================================================
// STAGE 2 CLEARINGHOUSE PDA DERIVATIONS (10)
// ============================================================================

/** Stage 2: `OptionSeriesState` PDA (`[b"meridian_opt_series", series_id_u64_le]`, `1,024 B`). */
export function deriveOptionSeriesPda(
  seriesId: bigint | number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_OPTION_SERIES, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

/** Stage 2: `CollateralExt` PDA (`[b"meridian_coll_ext", margin_account]`, `128 B`). */
export function deriveCollateralExtPda(
  marginAccount: PublicKey | Uint8Array | string,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COLLATERAL_EXT, pubkeyToBytes(marginAccount)],
    programId
  );
  return { address, bump };
}

/** Stage 2: `CollateralExt` SPL receipt custody vault (`[b"meridian_coll_vault", receipt_mint]`, `165 B`). */
export function deriveCollateralVaultPda(
  receiptMint: PublicKey | Uint8Array | string,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COLLATERAL_VAULT, pubkeyToBytes(receiptMint)],
    programId
  );
  return { address, bump };
}

/** Stage 2: `MarketRiskLedger` PDA (`[b"meridian_risk_ledger", market_id_u64_le]`, `128 B`). */
export function deriveMarketRiskLedgerPda(
  marketId: bigint | number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_MARKET_RISK_LEDGER, u64LeBytes(marketId)],
    programId
  );
  return { address, bump };
}

/** Stage 2: `CorrelationClusterState` PDA (`[b"meridian_corr_cluster", cluster_id_u64_le]`, `128 B`). */
export function deriveCorrelationClusterPda(
  clusterId: bigint | number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_CORRELATION_CLUSTER, u64LeBytes(clusterId)],
    programId
  );
  return { address, bump };
}

/** Stage 2: `TrancheVaultState` PDA (`[b"meridian_tranche_vlt", [tranche_kind]]`, `1,024 B`). */
export function deriveTrancheVaultPda(
  trancheKind: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_TRANCHE_VAULT, Uint8Array.of(trancheKind & 0xff)],
    programId
  );
  return { address, bump };
}

/** Stage 2: Tranche USDC SPL vault (`[b"meridian_tranche_usdc", [tranche_kind]]`, `165 B`). */
export function deriveTrancheUsdcVaultPda(
  trancheKind: number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_TRANCHE_USDC_VAULT, Uint8Array.of(trancheKind & 0xff)],
    programId
  );
  return { address, bump };
}

/**
 * Stage 2: Tranche receipt SPL mint (`82 B`).
 * - `shareEpoch === 0n`: 2-seed PDA `[b"meridian_tranche_mint", [tranche_kind]]`
 * - `shareEpoch > 0n`: 3-seed PDA `[b"meridian_tranche_mint", [tranche_kind], share_epoch_u64_le]`
 */
export function deriveTrancheReceiptMintPda(
  trancheKind: number,
  programId: PublicKey = PROGRAM_ID,
  shareEpoch: bigint = 0n
): DerivedPda {
  if (shareEpoch < 0n) {
    throw new RangeError(`shareEpoch must be >= 0, got ${shareEpoch}`);
  }
  const seeds =
    shareEpoch > 0n
      ? [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind & 0xff), u64LeBytes(shareEpoch)]
      : [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind & 0xff)];
  const [address, bump] = PublicKey.findProgramAddressSync(seeds, programId);
  return { address, bump };
}

/**
 * Stage 2: Tranche queued-withdrawal receipt escrow (`165 B`).
 * - `shareEpoch === 0n`: 2-seed PDA `[b"meridian_tranche_q_esc", [tranche_kind]]`
 * - `shareEpoch > 0n`: 3-seed PDA `[b"meridian_tranche_q_esc", [tranche_kind], share_epoch_u64_le]`
 */
export function deriveTrancheQueueEscrowPda(
  trancheKind: number,
  programId: PublicKey = PROGRAM_ID,
  shareEpoch: bigint = 0n
): DerivedPda {
  if (shareEpoch < 0n) {
    throw new RangeError(`shareEpoch must be >= 0, got ${shareEpoch}`);
  }
  const seeds =
    shareEpoch > 0n
      ? [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind & 0xff), u64LeBytes(shareEpoch)]
      : [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind & 0xff)];
  const [address, bump] = PublicKey.findProgramAddressSync(seeds, programId);
  return { address, bump };
}

/** Stage 2: `WithdrawNoticeTicket` PDA (`[b"meridian_wd_ticket", tranche_vault, owner, ticket_id_u64_le]`, `128 B`). */
export function deriveWithdrawTicketPda(
  trancheVault: PublicKey | Uint8Array | string,
  owner: PublicKey | Uint8Array | string,
  ticketId: bigint | number,
  programId: PublicKey = PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [
      SEED_WITHDRAW_TICKET,
      pubkeyToBytes(trancheVault),
      pubkeyToBytes(owner),
      u64LeBytes(ticketId),
    ],
    programId
  );
  return { address, bump };
}

// ============================================================================
// MERIDIAN-STRUCTURED PDA DERIVATIONS (12)
// ============================================================================

/** Structured: `StructuredNoteSeries` PDA (`[b"meridian_note_series", series_id_u64_le]`, `512 B`). */
export function deriveStructuredSeriesPda(
  seriesId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_STRUCTURED_SERIES, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

/** Structured: Zero-byte series signer authority PDA (`[b"meridian_series_auth", series_id_u64_le]`). */
export function deriveSeriesAuthPda(
  seriesId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_SERIES_AUTH, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

/**
 * Structured: Series clearinghouse `MarginAccount` PDA derived via `series_auth`
 * (`[b"meridian_margin", series_auth, 0u16_le]` on `clearingProgramId`).
 */
export function deriveSeriesMarginPda(
  seriesId: bigint | number,
  structuredProgramId: PublicKey = STRUCTURED_PROGRAM_ID,
  clearingProgramId: PublicKey = PROGRAM_ID
): DerivedPda {
  const seriesAuth = deriveSeriesAuthPda(seriesId, structuredProgramId).address;
  return deriveMarginAccountPda(seriesAuth, 0, clearingProgramId);
}

/** Structured: `NoteReceiptAccount` PDA (`[b"meridian_note_receipt", series, owner]`, `256 B`). */
export function deriveNoteReceiptPda(
  series: PublicKey | Uint8Array | string,
  owner: PublicKey | Uint8Array | string,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_NOTE_RECEIPT, pubkeyToBytes(series), pubkeyToBytes(owner)],
    programId
  );
  return { address, bump };
}

/** Structured: `OpAmmPoolState` PDA (`[b"meridian_op_amm_pool", pool_id_u16_le]`, `512 B`). */
export function deriveOpAmmPoolPda(
  poolId: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_OP_AMM_POOL, u16LeBytes(poolId)],
    programId
  );
  return { address, bump };
}

/** Structured: `FairGenesisAuction` PDA (`[b"meridian_fair_genesis", auction_id_u64_le]`, `8,192 B`). */
export function deriveFairGenesisPda(
  auctionId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_FAIR_GENESIS, u64LeBytes(auctionId)],
    programId
  );
  return { address, bump };
}

/** Structured: Zero-byte Fair-Genesis auction signer PDA (`[b"meridian_auction_auth", auction_id_u64_le]`). */
export function deriveAuctionAuthPda(
  auctionId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_AUCTION_AUTH, u64LeBytes(auctionId)],
    programId
  );
  return { address, bump };
}

/** Structured: `GenesisBidReceipt` PDA (`[b"meridian_genesis_bid", auction, bidder, bid_seq_u32_le]`, `128 B`). */
export function deriveGenesisBidPda(
  auction: PublicKey | Uint8Array | string,
  bidder: PublicKey | Uint8Array | string,
  bidSeq: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [
      SEED_GENESIS_BID,
      pubkeyToBytes(auction),
      pubkeyToBytes(bidder),
      u32LeBytes(bidSeq),
    ],
    programId
  );
  return { address, bump };
}

/** Structured: Series receipt SPL mint (`[b"meridian_series_receipt_mint", series_id_u64_le]`). */
export function deriveSeriesReceiptMintPda(
  seriesId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_SERIES_RECEIPT_MINT, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

/** Structured: Series USDC SPL vault (`[b"meridian_series_usdc_vault", series_id_u64_le]`). */
export function deriveSeriesUsdcVaultPda(
  seriesId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_SERIES_USDC_VAULT, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

/** Structured: Fair-Genesis USDC SPL vault (`[b"meridian_genesis_usdc_vault", auction_id_u64_le]`). */
export function deriveGenesisUsdcVaultPda(
  auctionId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_GENESIS_USDC_VAULT, u64LeBytes(auctionId)],
    programId
  );
  return { address, bump };
}

/** Structured: Fair-Genesis project token SPL vault (`[b"meridian_genesis_token_vault", auction_id_u64_le]`). */
export function deriveGenesisTokenVaultPda(
  auctionId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_GENESIS_TOKEN_VAULT, u64LeBytes(auctionId)],
    programId
  );
  return { address, bump };
}

/** Structured: `SeriesPoolBinding` PDA (`[b"meridian_series_pool", series_pda]`, `32 B`). */
export function deriveSeriesPoolBindingPda(
  seriesPda: PublicKey | Uint8Array | string,
  programId: PublicKey | string = STRUCTURED_PROGRAM_ID
): PdaResult {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [enc.encode(SEED_SERIES_POOL), pubkeyToBytes(seriesPda)],
    toPublicKey(programId)
  );
  return { address, bump };
}
