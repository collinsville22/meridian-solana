/**
 * Stage 3 TransactionInstruction Builders for `meridian-clearing` (`0x35`, `0x4B`)
 * and `meridian-structured` (`0x80..0x86`, `0x88..0x90`).
 *
 * Dynamically imported on tx submission only so `index-*.js` stays well under budget.
 * Strictly typed contracts, zero hex color literals, zero `any`.
 */

import { PublicKey, TransactionInstruction } from "@solana/web3.js";
import {
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveAssociatedTokenAddress,
  deriveGlobalConfigPda,
  deriveLiquidityVaultPda,
  deriveMarginAccountPda,
  deriveUserTokenPda,
  u16LeBytes,
  type DerivedPda,
} from "@meridian/sdk/pda";
import {
  MERIDIAN_CLEARING_PROGRAM_ID_STR,
  MERIDIAN_STRUCTURED_PROGRAM_ID_STR,
  TRANCHE_ADMIN_SET_TVL_CAP,
  type GenesisSnapshotResponse,
  type RfqQuoteResponse,
  type Stage3ActionRequest,
  type Stage3ActionResult,
  type Stage3WalletSigner,
  type StructuredSnapshotResponse,
  type TrancheKind,
  type TranchesSnapshotResponse,
} from "./stage3Types";

export { deriveUserTokenPda };

export const CLEARING_PROGRAM_ID = new PublicKey(MERIDIAN_CLEARING_PROGRAM_ID_STR);
export const STRUCTURED_PROGRAM_ID = new PublicKey(MERIDIAN_STRUCTURED_PROGRAM_ID_STR);

export interface SerializedVerifyIxInput {
  programId: string | PublicKey;
  keys?: ReadonlyArray<{ pubkey: string | PublicKey; isSigner: boolean; isWritable: boolean }>;
  dataBase64?: string;
  data?: Uint8Array;
}

export interface StructuredLegInput {
  marketId: number;
  legKind: number;
  flags?: number;
  baseSpreadBps?: number;
  advSelBps?: number;
  qtyPerShareE6: bigint | number;
  strikeMicro?: bigint | number;
  tauDaysE4?: number;
  extHedgeFloorBps?: number;
  survivalWeightBps?: number;
}

const enc = new TextEncoder();
const SEED_COLLATERAL_EXT = enc.encode("meridian_coll_ext");
const SEED_COLLATERAL_VAULT = enc.encode("meridian_coll_vault");
const SEED_TRANCHE_VAULT = enc.encode("meridian_tranche_vlt");
const SEED_TRANCHE_TOKEN_VAULT = enc.encode("meridian_tranche_usdc");
const SEED_TRANCHE_RECEIPT_MINT = enc.encode("meridian_tranche_mint");
const SEED_TRANCHE_QUEUE_ESCROW = enc.encode("meridian_tranche_q_esc");
const SEED_WITHDRAW_TICKET = enc.encode("meridian_wd_ticket");

const SEED_NOTE_SERIES = enc.encode("meridian_note_series");
const SEED_SERIES_AUTH = enc.encode("meridian_series_auth");
const SEED_NOTE_RECEIPT = enc.encode("meridian_note_receipt");
const SEED_OP_AMM_POOL = enc.encode("meridian_op_amm_pool");
const SEED_SERIES_POOL = enc.encode("meridian_series_pool");
const SEED_SERIES_RECEIPT_MINT = enc.encode("meridian_series_receipt_mint");
const SEED_SERIES_USDC_VAULT = enc.encode("meridian_series_usdc_vault");
const SEED_FAIR_GENESIS = enc.encode("meridian_fair_genesis");
const SEED_AUCTION_AUTH = enc.encode("meridian_auction_auth");
const SEED_GENESIS_BID = enc.encode("meridian_genesis_bid");
const MAX_VALID_RFQ_NONCE = 0xffff_ffff_ffff_fffen;
const SEED_GENESIS_USDC_VAULT = enc.encode("meridian_genesis_usdc_vault");
const SEED_GENESIS_TOKEN_VAULT = enc.encode("meridian_genesis_token_vault");

function u64LeBytes(val: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(val), true);
  return out;
}

function u32LeBytes(val: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, val >>> 0, true);
  return out;
}

function decodeBase64Bytes(b64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
  return out;
}

function asInstructionBuffer(bytes: Uint8Array): Buffer {
  return bytes as unknown as Buffer;
}

function writeAlignedI128(view: DataView, offset: number, val: bigint): void {
  const u = BigInt.asUintN(128, val);
  const lo = BigInt.asUintN(64, u);
  const hi = u >> 64n;
  view.setBigUint64(offset, lo, true);
  view.setBigUint64(offset + 8, hi, true);
}

function toVerifyTransactionIx(ix: SerializedVerifyIxInput): TransactionInstruction {
  const programId = ix.programId instanceof PublicKey ? ix.programId : new PublicKey(ix.programId);
  const dataBytes = ix.data
    ? ix.data
    : ix.dataBase64
      ? decodeBase64Bytes(ix.dataBase64)
      : new Uint8Array(0);
  return new TransactionInstruction({
    programId,
    keys: (ix.keys ?? []).map((k) => ({
      pubkey: k.pubkey instanceof PublicKey ? k.pubkey : new PublicKey(k.pubkey),
      isSigner: k.isSigner,
      isWritable: k.isWritable,
    })),
    data: asInstructionBuffer(dataBytes),
  });
}

/**
 * Resolves a user SPL token account: explicit override -> `deriveUserTokenPda` (`richDemo` SVM arena)
 * -> canonical SPL Associated Token Account (`ATokenGPvbd...`).
 */
export function resolveUserTokenAccount(params: {
  owner: PublicKey;
  mint: PublicKey;
  explicitAta?: PublicKey;
  useMeridianUserPda?: boolean;
  clearingProgramId?: PublicKey;
}): PublicKey {
  if (params.explicitAta) return params.explicitAta;
  if (params.useMeridianUserPda) {
    return deriveUserTokenPda(
      params.owner,
      params.mint,
      params.clearingProgramId ?? CLEARING_PROGRAM_ID
    ).address;
  }
  return deriveAssociatedTokenAddress(params.owner, params.mint).address;
}

export function deriveCollateralExtPda(
  marginAccount: PublicKey,
  programId: PublicKey = CLEARING_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COLLATERAL_EXT, marginAccount.toBytes()],
    programId
  );
  return { address, bump };
}

export function deriveCollateralVaultPda(
  receiptMint: PublicKey,
  programId: PublicKey = CLEARING_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_COLLATERAL_VAULT, receiptMint.toBytes()],
    programId
  );
  return { address, bump };
}

export function deriveTrancheVaultPda(
  trancheKind: TrancheKind,
  programId: PublicKey = CLEARING_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_TRANCHE_VAULT, Uint8Array.of(trancheKind)],
    programId
  );
  return { address, bump };
}

export function deriveTrancheTokenVaultPda(
  trancheKind: TrancheKind,
  programId: PublicKey = CLEARING_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_TRANCHE_TOKEN_VAULT, Uint8Array.of(trancheKind)],
    programId
  );
  return { address, bump };
}

export function deriveTrancheReceiptMintPda(
  trancheKind: TrancheKind,
  programId: PublicKey = CLEARING_PROGRAM_ID,
  shareEpoch: bigint | number = 0n
): DerivedPda {
  const epoch = BigInt(shareEpoch);
  if (epoch < 0n) {
    throw new RangeError(`shareEpoch must be >= 0, got ${epoch}`);
  }
  const seeds =
    epoch > 0n
      ? [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind), u64LeBytes(epoch)]
      : [SEED_TRANCHE_RECEIPT_MINT, Uint8Array.of(trancheKind)];
  const [address, bump] = PublicKey.findProgramAddressSync(seeds, programId);
  return { address, bump };
}

export function deriveTrancheQueueEscrowPda(
  trancheKind: TrancheKind,
  programId: PublicKey = CLEARING_PROGRAM_ID,
  shareEpoch: bigint | number = 0n
): DerivedPda {
  const epoch = BigInt(shareEpoch);
  if (epoch < 0n) {
    throw new RangeError(`shareEpoch must be >= 0, got ${epoch}`);
  }
  const seeds =
    epoch > 0n
      ? [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind), u64LeBytes(epoch)]
      : [SEED_TRANCHE_QUEUE_ESCROW, Uint8Array.of(trancheKind)];
  const [address, bump] = PublicKey.findProgramAddressSync(seeds, programId);
  return { address, bump };
}

export function deriveWithdrawTicketPda(
  vaultPda: PublicKey,
  owner: PublicKey,
  ticketId: bigint | number,
  programId: PublicKey = CLEARING_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_WITHDRAW_TICKET, vaultPda.toBytes(), owner.toBytes(), u64LeBytes(ticketId)],
    programId
  );
  return { address, bump };
}

export function deriveOpAmmPoolPda(
  poolId: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  if (!Number.isInteger(poolId) || poolId < 0 || poolId > 0xffff) {
    throw new RangeError(`Invalid poolId: must be an integer in 0..=65535, got ${poolId}`);
  }
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_OP_AMM_POOL, u16LeBytes(poolId)],
    programId
  );
  return { address, bump };
}

export function deriveSeriesPoolBindingPda(
  seriesPda: PublicKey,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_SERIES_POOL, seriesPda.toBytes()],
    programId
  );
  return { address, bump };
}

export function deriveStructuredSeriesPda(
  seriesId: bigint | number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_NOTE_SERIES, u64LeBytes(seriesId)],
    programId
  );
  return { address, bump };
}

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

export function deriveNoteReceiptPda(
  seriesPda: PublicKey,
  owner: PublicKey,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_NOTE_RECEIPT, seriesPda.toBytes(), owner.toBytes()],
    programId
  );
  return { address, bump };
}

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

export function deriveGenesisBidPda(
  auctionPda: PublicKey,
  bidder: PublicKey,
  bidSeq: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): DerivedPda {
  const [address, bump] = PublicKey.findProgramAddressSync(
    [SEED_GENESIS_BID, auctionPda.toBytes(), bidder.toBytes(), u32LeBytes(bidSeq)],
    programId
  );
  return { address, bump };
}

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

/**
 * Opcode `0x4B ManageCollateralExt`: Pledge (`0`), Unpledge (`1`), Refresh (`2`), Seize (`3`).
 */
export function buildManageCollateralExtIx(params: {
  signer: PublicKey;
  subaccountId: number;
  subOp: 0 | 1 | 2 | 3;
  sourceKind: 1 | 2;
  receiptMint: PublicKey;
  sourceState: PublicKey;
  amountRaw: bigint;
  seizeDeficitMicro?: bigint;
  haircutBpsHint?: number;
  extraMarkets?: readonly PublicKey[];
  liquidateeMarginAccount?: PublicKey;
  liquidatorMarginAccount?: PublicKey;
  userReceiptAta?: PublicKey;
  useMeridianUserPda?: boolean;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const programId = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const globalConfig = deriveGlobalConfigPda(programId).address;
  const marginAccount =
    params.subOp === 3 && params.liquidateeMarginAccount
      ? params.liquidateeMarginAccount
      : deriveMarginAccountPda(params.signer, params.subaccountId, programId).address;
  const collExt = deriveCollateralExtPda(marginAccount, programId);
  const collVault = deriveCollateralVaultPda(params.receiptMint, programId);
  const userReceiptAta = resolveUserTokenAccount({
    owner: params.signer,
    mint: params.receiptMint,
    explicitAta: params.userReceiptAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: programId,
  });

  const data = new Uint8Array(33);
  const view = new DataView(data.buffer);
  data[0] = 0x4b;
  data[1] = params.subOp;
  data[2] = params.sourceKind;
  data[3] = collExt.bump;
  data[4] = collVault.bump;
  view.setUint16(5, params.haircutBpsHint ?? 0, true);
  view.setBigUint64(9, params.amountRaw, true);
  view.setBigUint64(17, params.seizeDeficitMicro ?? 0n, true);

  const keys = [
    { pubkey: globalConfig, isSigner: false, isWritable: params.subOp === 3 },
    { pubkey: params.signer, isSigner: true, isWritable: params.subOp === 0 },
    { pubkey: marginAccount, isSigner: false, isWritable: true },
    { pubkey: collExt.address, isSigner: false, isWritable: true },
    { pubkey: params.receiptMint, isSigner: false, isWritable: false },
    { pubkey: params.sourceState, isSigner: false, isWritable: false },
    { pubkey: userReceiptAta, isSigner: false, isWritable: true },
    { pubkey: collVault.address, isSigner: false, isWritable: true },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  if (params.subOp === 0) {
    keys.push({ pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false });
  }
  if (params.subOp === 3 && params.liquidatorMarginAccount) {
    keys.push({ pubkey: params.liquidatorMarginAccount, isSigner: false, isWritable: true });
  }
  if (params.extraMarkets) {
    for (const m of params.extraMarkets) {
      keys.push({ pubkey: m, isSigner: false, isWritable: false });
    }
  }

  return new TransactionInstruction({ programId, keys, data: asInstructionBuffer(data) });
}

/**
 * Opcode `0x35 ManageTrancheVault`:
 * Deposit (`0`), RequestWithdraw (`1`), ExecuteWithdraw (`2`), Prune (`3`), RotateEpochMint (`6`).
 * Supports epoch-aware receiptMint / queueEscrow PDA derivation and explicit `callerWritable`.
 */
export function buildManageTrancheVaultIx(params: {
  user: PublicKey;
  trancheKind: TrancheKind;
  subOp: 0 | 1 | 2 | 3 | 6;
  usdcMint: PublicKey;
  amountOrShares: bigint;
  ticketId: bigint | number;
  minOut?: bigint;
  extraU64?: bigint;
  shareEpoch?: bigint | number;
  ticketShareEpoch?: bigint | number;
  callerWritable?: boolean;
  ticketOwner?: PublicKey;
  userUsdcAta?: PublicKey;
  userReceiptAta?: PublicKey;
  useMeridianUserPda?: boolean;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const programId = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const globalConfig = deriveGlobalConfigPda(programId).address;
  const vaultPda = deriveTrancheVaultPda(params.trancheKind, programId);
  const vaultUsdc = deriveTrancheTokenVaultPda(params.trancheKind, programId).address;
  const activeEpoch = BigInt(params.shareEpoch ?? 0n);
  // On-chain `tranche_execute_or_prune_withdraw` (`stage2_handlers.rs:184-203, 2460-2463`)
  // ALWAYS validates `queue_escrow_ata` and `receipt_mint` against `vault.active_mint_epoch`
  // (never `ticket.share_epoch_at_req`), while `subOp === 6` targets `vault.share_epoch`.
  const receiptMintPda = deriveTrancheReceiptMintPda(
    params.trancheKind,
    programId,
    activeEpoch
  );
  const queueEscrowPda = deriveTrancheQueueEscrowPda(
    params.trancheKind,
    programId,
    activeEpoch
  );
  const receiptMint = receiptMintPda.address;
  const queueEscrow = queueEscrowPda.address;
  const ticketOwner = params.ticketOwner ?? params.user;
  const ticketPda = deriveWithdrawTicketPda(vaultPda.address, ticketOwner, params.ticketId, programId);
  const callerWritable =
    params.callerWritable ?? (params.subOp === 0 || params.subOp === 1 || params.subOp === 6);

  const data = new Uint8Array(41);
  const view = new DataView(data.buffer);
  data[0] = 0x35;
  data[1] = params.subOp;
  data[2] = params.trancheKind;
  data[3] =
    params.subOp === 1
      ? ticketPda.bump
      : params.subOp === 6
        ? receiptMintPda.bump
        : vaultPda.bump;
  data[4] = params.subOp === 6 ? queueEscrowPda.bump : 0;
  view.setBigUint64(9, params.amountOrShares, true);
  view.setBigUint64(17, BigInt(params.ticketId), true);
  view.setBigUint64(25, params.minOut ?? 0n, true);
  view.setBigUint64(33, params.extraU64 ?? 0n, true);

  if (params.subOp === 6) {
    return new TransactionInstruction({
      programId,
      keys: [
        { pubkey: globalConfig, isSigner: false, isWritable: false },
        { pubkey: params.user, isSigner: true, isWritable: callerWritable },
        { pubkey: vaultPda.address, isSigner: false, isWritable: true },
        { pubkey: receiptMint, isSigner: false, isWritable: true },
        { pubkey: queueEscrow, isSigner: false, isWritable: true },
        { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: asInstructionBuffer(data),
    });
  }

  const userUsdcAta = resolveUserTokenAccount({
    owner: params.subOp >= 2 ? ticketOwner : params.user,
    mint: params.usdcMint,
    explicitAta: params.userUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: programId,
  });
  const userReceiptAta = resolveUserTokenAccount({
    owner: params.user,
    mint: receiptMint,
    explicitAta: params.userReceiptAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: programId,
  });

  if (params.subOp === 0) {
    return new TransactionInstruction({
      programId,
      keys: [
        { pubkey: globalConfig, isSigner: false, isWritable: false },
        { pubkey: params.user, isSigner: true, isWritable: callerWritable },
        { pubkey: vaultPda.address, isSigner: false, isWritable: true },
        { pubkey: userUsdcAta, isSigner: false, isWritable: true },
        { pubkey: vaultUsdc, isSigner: false, isWritable: true },
        { pubkey: receiptMint, isSigner: false, isWritable: true },
        { pubkey: userReceiptAta, isSigner: false, isWritable: true },
        { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: asInstructionBuffer(data),
    });
  }

  if (params.subOp === 1) {
    return new TransactionInstruction({
      programId,
      keys: [
        { pubkey: globalConfig, isSigner: false, isWritable: false },
        { pubkey: params.user, isSigner: true, isWritable: callerWritable },
        { pubkey: vaultPda.address, isSigner: false, isWritable: true },
        { pubkey: ticketPda.address, isSigner: false, isWritable: true },
        { pubkey: userReceiptAta, isSigner: false, isWritable: true },
        { pubkey: queueEscrow, isSigner: false, isWritable: true },
        { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
        { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      ],
      data: asInstructionBuffer(data),
    });
  }

  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: globalConfig, isSigner: false, isWritable: false },
      { pubkey: params.user, isSigner: true, isWritable: callerWritable },
      { pubkey: vaultPda.address, isSigner: false, isWritable: true },
      { pubkey: ticketPda.address, isSigner: false, isWritable: true },
      { pubkey: queueEscrow, isSigner: false, isWritable: true },
      { pubkey: receiptMint, isSigner: false, isWritable: true },
      { pubkey: vaultUsdc, isSigner: false, isWritable: true },
      { pubkey: userUsdcAta, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

export const uiBuildTrancheVaultIx = buildManageTrancheVaultIx;

/**
 * Opcode `0x35:5 ManageTrancheVault` (`TRANCHE_SUBOP_UPDATE_GATE_AND_IV`, `ticketId = 3n`):
 * Admin sets progressive `TrancheVaultState::deposit_tvl_cap_micro` (`0n` = uncapped).
 * Exact `1 + 40 = 41 B` wire layout matching `stage2_handlers.rs` (`TRANCHE_ADMIN_SET_TVL_CAP`).
 */
export function buildSetTrancheTvlCapIx(params: {
  admin: PublicKey;
  trancheKind: TrancheKind;
  depositTvlCapMicro: bigint;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const programId = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const globalConfig = deriveGlobalConfigPda(programId).address;
  const vaultPda = deriveTrancheVaultPda(params.trancheKind, programId);

  const data = new Uint8Array(41);
  const view = new DataView(data.buffer);
  data[0] = 0x35;
  data[1] = 5; // TRANCHE_SUBOP_UPDATE_GATE_AND_IV
  data[2] = params.trancheKind & 0xff;
  data[3] = vaultPda.bump & 0xff;
  view.setBigUint64(9, params.depositTvlCapMicro, true);
  view.setBigUint64(17, TRANCHE_ADMIN_SET_TVL_CAP, true); // ticket_id = 3n

  return new TransactionInstruction({
    programId,
    keys: [
      { pubkey: globalConfig, isSigner: false, isWritable: false },
      { pubkey: params.admin, isSigner: true, isWritable: false },
      { pubkey: vaultPda.address, isSigner: false, isWritable: true },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Encode optional trailing `OpAmmPoolTvlCapExt` (`8 B` for `maxPoolTvlCapMicro`,
 * or `16 B` for `maxPoolTvlCapMicro` + `activeUnderwrittenPrincipalMicro` on `0x86`).
 */
export function encodeOpAmmPoolTvlCapExt(
  maxPoolTvlCapMicro: bigint,
  activeUnderwrittenPrincipalMicro?: bigint
): Uint8Array {
  const hasSync = activeUnderwrittenPrincipalMicro !== undefined;
  const out = new Uint8Array(hasSync ? 16 : 8);
  const view = new DataView(out.buffer);
  view.setBigUint64(0, maxPoolTvlCapMicro, true);
  if (hasSync) {
    view.setBigUint64(8, activeUnderwrittenPrincipalMicro, true);
  }
  return out;
}

/**
 * Opcode `0x80 InitOpAmmPool` (`1 + 128 = 129 B`, or `137 B` with optional trailing `maxPoolTvlCapMicro`,
 * 5 accounts incl. `[4] globalConfig`).
 */
export function buildInitOpAmmPoolIx(params: {
  admin: PublicKey;
  poolId: number;
  riskGroupId: number;
  minDigitalCliffTauMin: number;
  eMlpMicro: bigint;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  rfRateQ64: bigint;
  qYieldQ64: bigint;
  maxPoolTvlCapMicro?: bigint;
  mlpVault?: PublicKey;
  globalConfig?: PublicKey;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const poolPda = deriveOpAmmPoolPda(params.poolId, sProg);
  const mlpVault = params.mlpVault ?? deriveLiquidityVaultPda(0, 0, cProg).address;
  const globalConfig = params.globalConfig ?? deriveGlobalConfigPda(cProg).address;

  const hasCapExt = params.maxPoolTvlCapMicro !== undefined;
  const data = new Uint8Array(hasCapExt ? 137 : 129);
  const view = new DataView(data.buffer);
  data[0] = 0x80;
  view.setUint16(1, params.poolId, true);
  data[3] = params.riskGroupId & 0xff;
  data[4] = poolPda.bump & 0xff;
  data[5] = params.minDigitalCliffTauMin & 0xff;
  view.setBigUint64(9, params.eMlpMicro, true);
  writeAlignedI128(view, 17, params.sviAQ64);
  writeAlignedI128(view, 33, params.sviBQ64);
  writeAlignedI128(view, 49, params.sviRhoQ64);
  writeAlignedI128(view, 65, params.sviMQ64);
  writeAlignedI128(view, 81, params.sviSigmaQ64);
  writeAlignedI128(view, 97, params.rfRateQ64);
  writeAlignedI128(view, 113, params.qYieldQ64);
  if (hasCapExt) {
    data.set(encodeOpAmmPoolTvlCapExt(params.maxPoolTvlCapMicro!), 129);
  }

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.admin, isSigner: true, isWritable: true },
      { pubkey: poolPda.address, isSigner: false, isWritable: true },
      { pubkey: mlpVault, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: globalConfig, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x81 CreateStructuredSeries` (`1 + 64 + legs.length * 32 B`).
 */
export function buildCreateStructuredSeriesIx(params: {
  creator: PublicKey;
  seriesId: bigint | number;
  templateKind: number;
  seriesType: number;
  riskGroupId: number;
  obsCount: number;
  expiryTsS: bigint;
  cliffVestS: bigint;
  strikePriceMicro: bigint;
  barrierKiMicro: bigint;
  couponBps: number;
  pythLazerFeedId: number;
  seedUsdcMicro: bigint;
  legs?: readonly StructuredLegInput[];
  usdcMint: PublicKey;
  insuranceVault: PublicKey;
  creatorUsdcAta?: PublicKey;
  spotCollateralVault?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const legs = params.legs ?? [];
  if (legs.length > 6) {
    throw new Error(`Structured series supports 0..=6 legs, got ${legs.length}`);
  }
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const series = deriveStructuredSeriesPda(params.seriesId, sProg);
  const seriesAuth = deriveSeriesAuthPda(params.seriesId, sProg);
  const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, sProg);
  const seriesVault = deriveSeriesUsdcVaultPda(params.seriesId, sProg).address;
  const globalConfig = deriveGlobalConfigPda(cProg).address;
  const seriesMargin = deriveMarginAccountPda(seriesAuth.address, 0, cProg).address;
  const creatorUsdcAta = resolveUserTokenAccount({
    owner: params.creator,
    mint: params.usdcMint,
    explicitAta: params.creatorUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(65 + legs.length * 32);
  const view = new DataView(data.buffer);
  data[0] = 0x81;
  view.setBigUint64(1, BigInt(params.seriesId), true);
  data[9] = params.templateKind & 0xff;
  data[10] = params.seriesType & 0xff;
  data[11] = legs.length & 0xff;
  data[12] = params.riskGroupId & 0xff;
  data[13] = series.bump & 0xff;
  data[14] = seriesAuth.bump & 0xff;
  data[15] = receiptMint.bump & 0xff;
  data[16] = params.obsCount & 0xff;
  view.setBigInt64(17, params.expiryTsS, true);
  view.setBigInt64(25, params.cliffVestS, true);
  view.setBigUint64(33, params.strikePriceMicro, true);
  view.setBigUint64(41, params.barrierKiMicro, true);
  view.setUint32(49, params.couponBps >>> 0, true);
  view.setUint32(53, params.pythLazerFeedId >>> 0, true);
  view.setBigUint64(57, params.seedUsdcMicro, true);

  for (let i = 0; i < legs.length; i += 1) {
    const leg = legs[i]!;
    const base = 65 + i * 32;
    view.setUint16(base + 0, leg.marketId, true);
    data[base + 2] = leg.legKind & 0xff;
    data[base + 3] = (leg.flags ?? 0) & 0xff;
    view.setUint16(base + 4, leg.baseSpreadBps ?? 0, true);
    view.setUint16(base + 6, leg.advSelBps ?? 0, true);
    view.setBigInt64(base + 8, BigInt(leg.qtyPerShareE6), true);
    view.setBigUint64(base + 16, BigInt(leg.strikeMicro ?? 0), true);
    view.setUint32(base + 24, (leg.tauDaysE4 ?? 0) >>> 0, true);
    view.setUint16(base + 28, leg.extHedgeFloorBps ?? 0, true);
    view.setUint16(base + 30, leg.survivalWeightBps ?? 0, true);
  }

  const keys = [
    { pubkey: params.creator, isSigner: true, isWritable: true },
    { pubkey: series.address, isSigner: false, isWritable: true },
    { pubkey: seriesAuth.address, isSigner: false, isWritable: true },
    { pubkey: receiptMint.address, isSigner: false, isWritable: true },
    { pubkey: seriesVault, isSigner: false, isWritable: true },
    { pubkey: creatorUsdcAta, isSigner: false, isWritable: true },
    { pubkey: globalConfig, isSigner: false, isWritable: true },
    { pubkey: params.insuranceVault, isSigner: false, isWritable: true },
    { pubkey: seriesMargin, isSigner: false, isWritable: true },
    { pubkey: cProg, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  if (params.spotCollateralVault) {
    keys.push({ pubkey: params.spotCollateralVault, isSigner: false, isWritable: false });
  }
  keys.push({ pubkey: params.usdcMint, isSigner: false, isWritable: false });

  return new TransactionInstruction({ programId: sProg, keys, data: asInstructionBuffer(data) });
}

/**
 * Opcode `0x82 MintStructuredNote` (prepends Lazer and Maker RFQ `Ed25519SigVerify` instructions when provided).
 */
export function buildMintStructuredNoteIxs(params: {
  user: PublicKey;
  seriesId: bigint | number;
  poolId?: number;
  usdcMint: PublicKey;
  insuranceVault: PublicKey;
  sharesToMint: bigint;
  maxTotalDebitMicro: bigint;
  lazerVerifyIx?: SerializedVerifyIxInput | null;
  lazerEd25519IxIdx?: number;
  lazerStorage?: PublicKey;
  rfqQuote?: RfqQuoteResponse | null;
  userUsdcAta?: PublicKey;
  userReceiptAta?: PublicKey;
  seriesPoolBinding?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction[] {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const seriesPda = deriveStructuredSeriesPda(params.seriesId, sProg).address;
  const seriesAuth = deriveSeriesAuthPda(params.seriesId, sProg).address;
  const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, sProg).address;
  const seriesVault = deriveSeriesUsdcVaultPda(params.seriesId, sProg).address;
  const resolvedPoolId = params.poolId === undefined ? 0 : params.poolId;
  if (!Number.isInteger(resolvedPoolId) || resolvedPoolId < 0 || resolvedPoolId > 0xffff) {
    throw new RangeError(
      `Invalid poolId: must be an integer in 0..=65535, got ${resolvedPoolId}`
    );
  }
  const opAmmPool = deriveOpAmmPoolPda(resolvedPoolId, sProg).address;
  const seriesMargin = deriveMarginAccountPda(seriesAuth, 0, cProg).address;
  const noteReceipt = deriveNoteReceiptPda(seriesPda, params.user, sProg);
  const globalConfig = deriveGlobalConfigPda(cProg).address;
  const lazerStorage = params.lazerStorage ?? PYTH_LAZER_STORAGE_ID;
  const userUsdcAta = resolveUserTokenAccount({
    owner: params.user,
    mint: params.usdcMint,
    explicitAta: params.userUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });
  const userReceiptAta = resolveUserTokenAccount({
    owner: params.user,
    mint: receiptMint,
    explicitAta: params.userReceiptAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const out: TransactionInstruction[] = [];
  let lazerIxIdx = params.lazerEd25519IxIdx ?? 0xff;
  if (params.lazerVerifyIx) {
    lazerIxIdx = out.length;
    out.push(toVerifyTransactionIx(params.lazerVerifyIx));
  }
  const rfq = params.rfqQuote;
  const rfqSeriesOk = !rfq?.seriesPubkey || rfq.seriesPubkey === seriesPda.toBase58();
  const rfqPoolOk = rfq?.poolId === undefined || rfq.poolId === resolvedPoolId;
  let rfqNonceOk = false;
  if (rfq) {
    try {
      const parsedNonce = BigInt(rfq.nonce);
      rfqNonceOk = parsedNonce >= 1n && parsedNonce <= MAX_VALID_RFQ_NONCE;
    } catch {
      rfqNonceOk = false;
    }
  }
  const useRfq = Boolean(
    rfq &&
      rfq.source !== "offline-sim" &&
      rfq.winningSource === "MAKER_RFQ" &&
      rfq.side === 0 &&
      rfqSeriesOk &&
      rfqPoolOk &&
      rfqNonceOk &&
      rfq.shares === params.sharesToMint.toString() &&
      Number.isFinite(rfq.expiresAtMs) &&
      rfq.expiresAtMs > Date.now() + 2_000
  );
  let rfqIxIdx = 0xff;
  if (useRfq && rfq) {
    rfqIxIdx = out.length;
    out.push(toVerifyTransactionIx(rfq.ed25519VerifyIx));
  }
  if (!params.lazerVerifyIx && params.lazerEd25519IxIdx === undefined) {
    throw new Error(
      "0x82 MintStructuredNote requires a Pyth Lazer Ed25519 verification instruction (lazerVerifyIx or explicit lazerEd25519IxIdx)."
    );
  }

  const data = new Uint8Array(49);
  const view = new DataView(data.buffer);
  data[0] = 0x82;
  view.setBigUint64(1, params.sharesToMint, true);
  view.setBigUint64(9, params.maxTotalDebitMicro, true);
  data[17] = lazerIxIdx & 0xff;
  data[18] = rfqIxIdx & 0xff;
  data[19] = useRfq ? 1 : 0;
  data[20] = noteReceipt.bump;
  view.setBigUint64(25, BigInt(useRfq && rfq ? rfq.nonce : "0"), true);
  view.setBigInt64(33, BigInt(useRfq && rfq ? rfq.expiryTsS : 0), true);
  view.setBigUint64(41, BigInt(useRfq && rfq ? rfq.quoteSpreadMicro : "0"), true);

  const keys = [
    { pubkey: params.user, isSigner: true, isWritable: true },
    { pubkey: userUsdcAta, isSigner: false, isWritable: true },
    { pubkey: userReceiptAta, isSigner: false, isWritable: true },
    { pubkey: noteReceipt.address, isSigner: false, isWritable: true },
    { pubkey: seriesPda, isSigner: false, isWritable: true },
    { pubkey: seriesAuth, isSigner: false, isWritable: true },
    { pubkey: receiptMint, isSigner: false, isWritable: true },
    { pubkey: seriesVault, isSigner: false, isWritable: true },
    { pubkey: opAmmPool, isSigner: false, isWritable: true },
    { pubkey: seriesMargin, isSigner: false, isWritable: true },
    { pubkey: globalConfig, isSigner: false, isWritable: true },
    { pubkey: params.insuranceVault, isSigner: false, isWritable: true },
    { pubkey: lazerStorage, isSigner: false, isWritable: false },
    { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false },
    { pubkey: cProg, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  if (params.seriesPoolBinding) {
    keys.push({ pubkey: params.seriesPoolBinding, isSigner: false, isWritable: true });
  }

  out.push(
    new TransactionInstruction({
      programId: sProg,
      keys,
      data: asInstructionBuffer(data),
    })
  );
  return out;
}

/**
 * Opcode `0x83 ObserveAutocallOrBreaker` (`1 + 16 = 17 B`, optionally prepending Lazer `Ed25519SigVerify`).
 */
export function buildObserveAutocallOrBreakerIxs(params: {
  crank: PublicKey;
  seriesId: bigint | number;
  action: 0 | 1 | 2 | 3 | 4;
  fundingAprBps?: bigint;
  usdcMint?: PublicKey;
  crankUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  insuranceVault?: PublicKey;
  includeUnwindAccounts?: boolean;
  lazerVerifyIx?: SerializedVerifyIxInput | null;
  lazerEd25519IxIdx?: number;
  lazerStorage?: PublicKey;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction[] {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const seriesPda = deriveStructuredSeriesPda(params.seriesId, sProg).address;
  const seriesAuth = deriveSeriesAuthPda(params.seriesId, sProg).address;
  const globalConfig = deriveGlobalConfigPda(cProg).address;
  const lazerStorage = params.lazerStorage ?? PYTH_LAZER_STORAGE_ID;

  const out: TransactionInstruction[] = [];
  let lazerIxIdx = params.lazerEd25519IxIdx ?? 0xff;
  if (params.lazerVerifyIx) {
    lazerIxIdx = 0;
    out.push(toVerifyTransactionIx(params.lazerVerifyIx));
  }

  const data = new Uint8Array(17);
  const view = new DataView(data.buffer);
  data[0] = 0x83;
  data[1] = lazerIxIdx & 0xff;
  data[2] = params.action & 0xff;
  view.setBigInt64(9, params.fundingAprBps ?? 0n, true);

  const keys = [
    { pubkey: params.crank, isSigner: true, isWritable: false },
    { pubkey: seriesPda, isSigner: false, isWritable: true },
    { pubkey: seriesAuth, isSigner: false, isWritable: false },
    { pubkey: globalConfig, isSigner: false, isWritable: false },
  ];
  if (
    params.action === 0 ||
    params.action === 2 ||
    params.action === 4 ||
    (params.lazerVerifyIx && params.action !== 3)
  ) {
    keys.push(
      { pubkey: lazerStorage, isSigner: false, isWritable: false },
      { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false }
    );
  } else if (params.action === 3 && lazerIxIdx !== 0xff) {
    keys.push({ pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false });
  }
  const positiveBasisCarry = params.action === 1 && (params.fundingAprBps ?? 0n) > -375n;
  const crankUsdcAta =
    positiveBasisCarry && (params.crankUsdcAta || params.usdcMint)
      ? resolveUserTokenAccount({
          owner: params.crank,
          mint: params.usdcMint ?? params.crankUsdcAta!,
          explicitAta: params.crankUsdcAta,
          useMeridianUserPda: params.useMeridianUserPda,
          clearingProgramId: cProg,
        })
      : null;

  if (params.includeUnwindAccounts && params.insuranceVault) {
    const seriesMargin = deriveMarginAccountPda(seriesAuth, 0, cProg).address;
    const seriesVault = deriveSeriesUsdcVaultPda(params.seriesId, sProg).address;
    keys.push(
      { pubkey: seriesMargin, isSigner: false, isWritable: true },
      { pubkey: seriesVault, isSigner: false, isWritable: true },
      { pubkey: params.insuranceVault, isSigner: false, isWritable: true },
      { pubkey: cProg, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }
    );
    if (crankUsdcAta) {
      keys.push({ pubkey: crankUsdcAta, isSigner: false, isWritable: true });
    }
  } else if (crankUsdcAta) {
    const seriesVault = deriveSeriesUsdcVaultPda(params.seriesId, sProg).address;
    keys.push(
      { pubkey: seriesVault, isSigner: false, isWritable: true },
      { pubkey: crankUsdcAta, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false }
    );
  }

  out.push(new TransactionInstruction({ programId: sProg, keys, data: asInstructionBuffer(data) }));
  return out;
}

export function buildObserveAutocallOrBreakerIx(
  params: Omit<Parameters<typeof buildObserveAutocallOrBreakerIxs>[0], "lazerVerifyIx">
): TransactionInstruction {
  return buildObserveAutocallOrBreakerIxs(params)[0]!;
}

/**
 * Opcode `0x84 RequestNoteExitNotice`
 */
export function buildRequestNoteExitNoticeIx(params: {
  owner: PublicKey;
  seriesId: bigint | number;
  shares: bigint;
  userReceiptAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const seriesPda = deriveStructuredSeriesPda(params.seriesId, sProg).address;
  const noteReceipt = deriveNoteReceiptPda(seriesPda, params.owner, sProg).address;
  const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, sProg).address;
  const userReceiptAta = resolveUserTokenAccount({
    owner: params.owner,
    mint: receiptMint,
    explicitAta: params.userReceiptAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(9);
  data[0] = 0x84;
  new DataView(data.buffer).setBigUint64(1, params.shares, true);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.owner, isSigner: true, isWritable: false },
      { pubkey: seriesPda, isSigner: false, isWritable: false },
      { pubkey: noteReceipt, isSigner: false, isWritable: true },
      { pubkey: userReceiptAta, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x85 RedeemStructuredNote` (`1 + 16 = 17 B`, with optional Pyth Lazer accounts at `[13..14]`
 * and optional trailing writable `opAmmPool` to release OP-AMM pool TVL cap headroom).
 */
export function buildRedeemStructuredNoteIx(params: {
  user: PublicKey;
  seriesId: bigint | number;
  usdcMint: PublicKey;
  insuranceVault: PublicKey;
  shares: bigint;
  instantExit: boolean;
  lazerEd25519Ix?: number;
  lazerStorage?: PublicKey;
  sysvarInstructions?: PublicKey;
  opAmmPool?: PublicKey;
  seriesPoolBinding?: PublicKey;
  userUsdcAta?: PublicKey;
  userReceiptAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const seriesPda = deriveStructuredSeriesPda(params.seriesId, sProg).address;
  const seriesAuth = deriveSeriesAuthPda(params.seriesId, sProg).address;
  const receiptMint = deriveSeriesReceiptMintPda(params.seriesId, sProg).address;
  const seriesVault = deriveSeriesUsdcVaultPda(params.seriesId, sProg).address;
  const seriesMargin = deriveMarginAccountPda(seriesAuth, 0, cProg).address;
  const noteReceipt = deriveNoteReceiptPda(seriesPda, params.user, sProg).address;
  const globalConfig = deriveGlobalConfigPda(cProg).address;
  const userUsdcAta = resolveUserTokenAccount({
    owner: params.user,
    mint: params.usdcMint,
    explicitAta: params.userUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });
  const userReceiptAta = resolveUserTokenAccount({
    owner: params.user,
    mint: receiptMint,
    explicitAta: params.userReceiptAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const lazerIxIdx = (params.lazerEd25519Ix ?? 0xff) & 0xff;
  const data = new Uint8Array(17);
  const view = new DataView(data.buffer);
  data[0] = 0x85;
  view.setBigUint64(1, params.shares, true);
  data[9] = params.instantExit ? 1 : 0;
  data[10] = lazerIxIdx;

  const keys = [
    { pubkey: params.user, isSigner: true, isWritable: true },
    { pubkey: userUsdcAta, isSigner: false, isWritable: true },
    { pubkey: userReceiptAta, isSigner: false, isWritable: true },
    { pubkey: noteReceipt, isSigner: false, isWritable: true },
    { pubkey: seriesPda, isSigner: false, isWritable: true },
    { pubkey: seriesAuth, isSigner: false, isWritable: false },
    { pubkey: receiptMint, isSigner: false, isWritable: true },
    { pubkey: seriesVault, isSigner: false, isWritable: true },
    { pubkey: seriesMargin, isSigner: false, isWritable: true },
    { pubkey: globalConfig, isSigner: false, isWritable: true },
    { pubkey: params.insuranceVault, isSigner: false, isWritable: true },
    { pubkey: cProg, isSigner: false, isWritable: false },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];
  if (params.lazerStorage || lazerIxIdx !== 0xff) {
    keys.push(
      { pubkey: params.lazerStorage ?? PYTH_LAZER_STORAGE_ID, isSigner: false, isWritable: false },
      { pubkey: params.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false }
    );
  }
  if (params.opAmmPool) {
    keys.push({ pubkey: params.opAmmPool, isSigner: false, isWritable: true });
  }
  if (params.seriesPoolBinding) {
    keys.push({ pubkey: params.seriesPoolBinding, isSigner: false, isWritable: true });
  }

  return new TransactionInstruction({
    programId: sProg,
    keys,
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x86 UpdateOpAmmPool` (`1 + 128 = 129 B`, `137 B` with `maxPoolTvlCapMicro`,
 * or `145 B` with `maxPoolTvlCapMicro` + `activeUnderwrittenPrincipalMicro`).
 */
export function buildUpdateOpAmmPoolIx(params: {
  authority: PublicKey;
  poolId: number;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  rfRateQ64: bigint;
  qYieldQ64: bigint;
  eMlpMicro: bigint;
  isPaused: boolean;
  minDigitalCliffTauMin: number;
  maxPoolTvlCapMicro?: bigint;
  activeUnderwrittenPrincipalMicro?: bigint;
  globalConfig?: PublicKey;
  structuredProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const opAmmPool = deriveOpAmmPoolPda(params.poolId, sProg).address;
  const hasSync = params.activeUnderwrittenPrincipalMicro !== undefined;
  const hasCap = params.maxPoolTvlCapMicro !== undefined || hasSync;
  const data = new Uint8Array(hasSync ? 145 : hasCap ? 137 : 129);
  const view = new DataView(data.buffer);
  data[0] = 0x86;
  writeAlignedI128(view, 1, params.sviAQ64);
  writeAlignedI128(view, 17, params.sviBQ64);
  writeAlignedI128(view, 33, params.sviRhoQ64);
  writeAlignedI128(view, 49, params.sviMQ64);
  writeAlignedI128(view, 65, params.sviSigmaQ64);
  writeAlignedI128(view, 81, params.rfRateQ64);
  writeAlignedI128(view, 97, params.qYieldQ64);
  view.setBigUint64(113, params.eMlpMicro, true);
  data[121] = params.isPaused ? 1 : 0;
  data[122] = params.minDigitalCliffTauMin & 0xff;
  if (hasCap) {
    data.set(
      encodeOpAmmPoolTvlCapExt(
        params.maxPoolTvlCapMicro ?? 0n,
        params.activeUnderwrittenPrincipalMicro
      ),
      129
    );
  }

  const keys = [
    { pubkey: params.authority, isSigner: true, isWritable: false },
    { pubkey: opAmmPool, isSigner: false, isWritable: true },
  ];
  if (params.globalConfig) {
    keys.push({ pubkey: params.globalConfig, isSigner: false, isWritable: false });
  }

  return new TransactionInstruction({
    programId: sProg,
    keys,
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x88 InitFairGenesisAuction` (`1 + 104 = 105 B`, 12 accounts incl. `[11] globalConfig`).
 */
export function buildInitFairGenesisAuctionIx(params: {
  creator: PublicKey;
  auctionId: bigint | number;
  targetKind: number;
  totalSupplyLots: bigint;
  anchorFloorPriceMicro: bigint;
  organicQuorumMicro: bigint;
  maxBidUsdcMicro: bigint;
  minSlotDelay: bigint;
  vestSlots: bigint;
  teeBondMicro: bigint;
  targetMintOrMarket: PublicKey;
  launchMint: PublicKey;
  usdcMint: PublicKey;
  globalConfig?: PublicKey;
  creatorTokenAta?: PublicKey;
  creatorUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auction = deriveFairGenesisPda(params.auctionId, sProg);
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg);
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const tokenVault = deriveGenesisTokenVaultPda(params.auctionId, sProg).address;
  const globalConfig = params.globalConfig ?? deriveGlobalConfigPda(cProg).address;
  const creatorTokenAta = resolveUserTokenAccount({
    owner: params.creator,
    mint: params.launchMint,
    explicitAta: params.creatorTokenAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });
  const creatorUsdcAta = resolveUserTokenAccount({
    owner: params.creator,
    mint: params.usdcMint,
    explicitAta: params.creatorUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(105);
  const view = new DataView(data.buffer);
  data[0] = 0x88;
  view.setBigUint64(1, BigInt(params.auctionId), true);
  data[9] = params.targetKind & 0xff;
  data[10] = auction.bump & 0xff;
  data[11] = auctionAuth.bump & 0xff;
  view.setBigUint64(17, params.totalSupplyLots, true);
  view.setBigUint64(25, params.anchorFloorPriceMicro, true);
  view.setBigUint64(33, params.organicQuorumMicro, true);
  view.setBigUint64(41, params.maxBidUsdcMicro, true);
  view.setBigUint64(49, params.minSlotDelay, true);
  view.setBigUint64(57, params.vestSlots, true);
  view.setBigUint64(65, params.teeBondMicro, true);
  data.set(params.targetMintOrMarket.toBytes(), 73);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.creator, isSigner: true, isWritable: true },
      { pubkey: auction.address, isSigner: false, isWritable: true },
      { pubkey: auctionAuth.address, isSigner: false, isWritable: false },
      { pubkey: usdcVault, isSigner: false, isWritable: true },
      { pubkey: tokenVault, isSigner: false, isWritable: true },
      { pubkey: creatorTokenAta, isSigner: false, isWritable: true },
      { pubkey: creatorUsdcAta, isSigner: false, isWritable: true },
      { pubkey: params.launchMint, isSigner: false, isWritable: false },
      { pubkey: params.usdcMint, isSigner: false, isWritable: false },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: globalConfig, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x89 CommitGenesisBid`
 */
export function buildCommitGenesisBidIx(params: {
  bidder: PublicKey;
  auctionId: bigint | number;
  bidSeq: number;
  usdcMint: PublicKey;
  escrowUsdcMicro: bigint;
  bidCommitBytes: Uint8Array;
  bidderUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const bidReceipt = deriveGenesisBidPda(auctionPda, params.bidder, params.bidSeq, sProg);
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const bidderUsdcAta = resolveUserTokenAccount({
    owner: params.bidder,
    mint: params.usdcMint,
    explicitAta: params.bidderUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(49);
  const view = new DataView(data.buffer);
  data[0] = 0x89;
  view.setUint32(1, params.bidSeq >>> 0, true);
  data[5] = bidReceipt.bump;
  view.setBigUint64(9, params.escrowUsdcMicro, true);
  data.set(params.bidCommitBytes.subarray(0, 32), 17);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: true },
      { pubkey: bidderUsdcAta, isSigner: false, isWritable: true },
      { pubkey: auctionPda, isSigner: false, isWritable: true },
      { pubkey: bidReceipt.address, isSigner: false, isWritable: true },
      { pubkey: usdcVault, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
      { pubkey: SYSTEM_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x8A CancelGenesisBid` (`1 + 4 = 5 B`).
 */
export function buildCancelGenesisBidIx(params: {
  bidder: PublicKey;
  auctionId: bigint | number;
  bidSeq: number;
  usdcMint: PublicKey;
  bidderUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const bidReceipt = deriveGenesisBidPda(auctionPda, params.bidder, params.bidSeq, sProg).address;
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const bidderUsdcAta = resolveUserTokenAccount({
    owner: params.bidder,
    mint: params.usdcMint,
    explicitAta: params.bidderUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(5);
  data[0] = 0x8a;
  new DataView(data.buffer).setUint32(1, params.bidSeq >>> 0, true);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: true },
      { pubkey: bidderUsdcAta, isSigner: false, isWritable: true },
      { pubkey: auctionPda, isSigner: false, isWritable: true },
      { pubkey: auctionAuth, isSigner: false, isWritable: false },
      { pubkey: bidReceipt, isSigner: false, isWritable: true },
      { pubkey: usdcVault, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x8B FinalizeP1VrfClose` (`1 + 64 + buckets.length * 16 B`).
 */
export function buildFinalizeP1VrfCloseIxs(params: {
  relayer: PublicKey;
  auctionId: bigint | number;
  sumTreeRoot: Uint8Array;
  rootTotalEscrowMicro: bigint;
  vrfCloseSlot: bigint;
  rootBidCount: number;
  belowFloorEscrowMicro?: bigint;
  buckets: ReadonlyArray<{ bucketIdx: number; amountUsdcMicro: bigint }>;
  teeVerifyIx?: SerializedVerifyIxInput | null;
  ed25519IxIdx?: number;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction[] {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const globalConfig = deriveGlobalConfigPda(cProg).address;

  const out: TransactionInstruction[] = [];
  let ed25519IxIdx = params.ed25519IxIdx ?? 0xff;
  if (params.teeVerifyIx) {
    ed25519IxIdx = 0;
    out.push(toVerifyTransactionIx(params.teeVerifyIx));
  }

  const data = new Uint8Array(65 + params.buckets.length * 16);
  const view = new DataView(data.buffer);
  data[0] = 0x8b;
  data.set(params.sumTreeRoot.subarray(0, 32), 1);
  view.setBigUint64(33, params.rootTotalEscrowMicro, true);
  view.setBigUint64(41, params.vrfCloseSlot, true);
  view.setUint32(49, params.rootBidCount >>> 0, true);
  data[53] = ed25519IxIdx & 0xff;
  data[54] = params.buckets.length & 0xff;
  view.setBigUint64(57, params.belowFloorEscrowMicro ?? 0n, true);
  for (let i = 0; i < params.buckets.length; i += 1) {
    const base = 65 + i * 16;
    data[base] = params.buckets[i]!.bucketIdx & 0xff;
    view.setBigUint64(base + 8, params.buckets[i]!.amountUsdcMicro, true);
  }

  out.push(
    new TransactionInstruction({
      programId: sProg,
      keys: [
        { pubkey: params.relayer, isSigner: true, isWritable: false },
        { pubkey: auctionPda, isSigner: false, isWritable: true },
        { pubkey: globalConfig, isSigner: false, isWritable: false },
        { pubkey: SYSVAR_INSTRUCTIONS_ID, isSigner: false, isWritable: false },
        { pubkey: cProg, isSigner: false, isWritable: false },
      ],
      data: asInstructionBuffer(data),
    })
  );
  return out;
}

/**
 * Opcode `0x8C ChallengeTeeSettlement` (`1 + 24 + siblings.length * 48 + mode trailing bytes`).
 */
export function buildChallengeTeeSettlementIx(params: {
  challenger: PublicKey;
  auctionId: bigint | number;
  bidder: PublicKey;
  bidSeq: number;
  claimedBucketIdx: number;
  mode: 0 | 1 | 2 | 3;
  claimedLeafCount?: number;
  claimedEscrowMicro: bigint;
  leafIndex: number;
  usdcMint: PublicKey;
  challengerUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  siblings?: ReadonlyArray<{ hash: Uint8Array; count: number; sumUsdcMicro: bigint }>;
  claimedCommit32?: Uint8Array;
  claimedBidder32?: Uint8Array;
  claimedBidSeq?: number;
  misbucketReveal?: { maxPriceMicro: bigint; salt: Uint8Array };
  rawLeafHash32?: Uint8Array;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const bidReceipt = deriveGenesisBidPda(auctionPda, params.bidder, params.bidSeq, sProg).address;
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const challengerUsdcAta = resolveUserTokenAccount({
    owner: params.challenger,
    mint: params.usdcMint,
    explicitAta: params.challengerUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });
  const siblings = params.siblings ?? [];
  const sibsEnd = 25 + siblings.length * 48;

  let trailingLen = 0;
  if (params.mode === 2 && params.misbucketReveal) {
    trailingLen = params.rawLeafHash32 ? 72 : 40;
  } else if (params.mode === 3 && (params.rawLeafHash32 || params.claimedCommit32)) {
    trailingLen = 32;
  } else if (params.mode === 1 && params.claimedBidSeq !== undefined) {
    trailingLen = 68;
  } else if (params.mode === 1 && params.claimedBidder32) {
    trailingLen = 64;
  } else if (params.mode === 1 && (params.claimedCommit32 || params.rawLeafHash32)) {
    trailingLen = 32;
  }

  const data = new Uint8Array(sibsEnd + trailingLen);
  const view = new DataView(data.buffer);
  data[0] = 0x8c;
  view.setUint32(1, params.bidSeq >>> 0, true);
  data[5] = params.claimedBucketIdx & 0xff;
  data[6] = siblings.length & 0xff;
  data[7] = params.mode & 0xff;
  data[8] = (params.claimedLeafCount ?? (params.mode === 2 ? 1 : 0)) & 0xff;
  view.setBigUint64(9, params.claimedEscrowMicro, true);
  view.setUint32(17, params.leafIndex >>> 0, true);
  for (let i = 0; i < siblings.length; i += 1) {
    const s = siblings[i]!;
    const base = 25 + i * 48;
    data.set(s.hash.subarray(0, 32), base);
    view.setUint32(base + 32, s.count >>> 0, true);
    view.setBigUint64(base + 40, s.sumUsdcMicro, true);
  }
  if (params.mode === 2 && params.misbucketReveal) {
    view.setBigUint64(sibsEnd, params.misbucketReveal.maxPriceMicro, true);
    data.set(params.misbucketReveal.salt.subarray(0, 32), sibsEnd + 8);
    if (params.rawLeafHash32) {
      data.set(params.rawLeafHash32.subarray(0, 32), sibsEnd + 40);
    }
  } else if (params.mode === 3) {
    const raw32 = params.rawLeafHash32 ?? params.claimedCommit32;
    if (raw32) data.set(raw32.subarray(0, 32), sibsEnd);
  } else if (params.mode === 1 && trailingLen > 0) {
    const first32 = params.claimedCommit32 ?? params.rawLeafHash32;
    if (first32) data.set(first32.subarray(0, 32), sibsEnd);
    if (params.claimedBidder32) data.set(params.claimedBidder32.subarray(0, 32), sibsEnd + 32);
    if (params.claimedBidSeq !== undefined) {
      view.setUint32(sibsEnd + 64, params.claimedBidSeq >>> 0, true);
    }
  }

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.challenger, isSigner: true, isWritable: true },
      { pubkey: challengerUsdcAta, isSigner: false, isWritable: true },
      { pubkey: auctionPda, isSigner: false, isWritable: true },
      { pubkey: auctionAuth, isSigner: false, isWritable: false },
      { pubkey: bidReceipt, isSigner: false, isWritable: false },
      { pubkey: usdcVault, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

export interface GenesisRevealItemInput {
  bidder: PublicKey;
  bidSeq: number;
  maxPriceMicro: bigint;
  salt: Uint8Array;
  bidderUsdcAta?: PublicKey;
}

/**
 * Opcode `0x8D RevealAndClearGenesisBatch` (`finalizeEpoch = 0 | 1 | 2 | 3 | 4 | 5 | 0xfe | 0xff`).
 */
export function buildRevealAndClearGenesisBatchIx(params: {
  caller: PublicKey;
  auctionId: bigint | number;
  finalizeEpoch: 0 | 1 | 2 | 3 | 4 | 5 | 0xfe | 0xff;
  usdcMint: PublicKey;
  callerUsdcAta?: PublicKey;
  items?: readonly GenesisRevealItemInput[];
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const items = params.items ?? [];

  const data = new Uint8Array(9 + items.length * 48);
  const view = new DataView(data.buffer);
  data[0] = 0x8d;
  view.setUint16(1, items.length & 0xffff, true);
  data[3] = params.finalizeEpoch & 0xff;

  const keys = [
    { pubkey: params.caller, isSigner: true, isWritable: false },
    { pubkey: auctionPda, isSigner: false, isWritable: true },
    { pubkey: auctionAuth, isSigner: false, isWritable: false },
    { pubkey: usdcVault, isSigner: false, isWritable: true },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];

  if (params.finalizeEpoch === 5 && items.length === 0 && params.callerUsdcAta) {
    keys.push({ pubkey: params.callerUsdcAta, isSigner: false, isWritable: true });
  } else {
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const base = 9 + i * 48;
      view.setUint32(base, item.bidSeq >>> 0, true);
      view.setBigUint64(base + 8, item.maxPriceMicro, true);
      data.set(item.salt.subarray(0, 32), base + 16);
      const receiptPda = deriveGenesisBidPda(auctionPda, item.bidder, item.bidSeq, sProg).address;
      const bidderUsdcAta = resolveUserTokenAccount({
        owner: item.bidder,
        mint: params.usdcMint,
        explicitAta: item.bidderUsdcAta,
        useMeridianUserPda: params.useMeridianUserPda,
        clearingProgramId: cProg,
      });
      keys.push(
        { pubkey: receiptPda, isSigner: false, isWritable: true },
        { pubkey: bidderUsdcAta, isSigner: false, isWritable: true }
      );
    }
  }

  return new TransactionInstruction({ programId: sProg, keys, data: asInstructionBuffer(data) });
}

export function buildDisposeUnrevealedGenesisIx(params: {
  caller: PublicKey;
  auctionId: bigint | number;
  usdcMint: PublicKey;
  items: readonly GenesisRevealItemInput[];
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  return buildRevealAndClearGenesisBatchIx({ ...params, finalizeEpoch: 0xfe });
}

export function buildAbortUnmetGenesisIx(params: {
  caller: PublicKey;
  auctionId: bigint | number;
  usdcMint: PublicKey;
  items: readonly GenesisRevealItemInput[];
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  return buildRevealAndClearGenesisBatchIx({ ...params, finalizeEpoch: 0xff });
}

/**
 * Opcode `0x8E EarlySellGenesisAllocation` (`1 + 24 = 25 B` with `minUsdcOutMicro` slippage guard).
 */
export function buildEarlySellGenesisIx(params: {
  bidder: PublicKey;
  auctionId: bigint | number;
  bidSeq: number;
  lotsToSell: bigint;
  minUsdcOutMicro?: bigint;
  usdcMint: PublicKey;
  bidderUsdcAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const bidReceipt = deriveGenesisBidPda(auctionPda, params.bidder, params.bidSeq, sProg).address;
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const bidderUsdcAta = resolveUserTokenAccount({
    owner: params.bidder,
    mint: params.usdcMint,
    explicitAta: params.bidderUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(25);
  const view = new DataView(data.buffer);
  data[0] = 0x8e;
  view.setUint32(1, params.bidSeq >>> 0, true);
  view.setBigUint64(9, params.lotsToSell, true);
  view.setBigUint64(17, params.minUsdcOutMicro ?? 0n, true);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: true },
      { pubkey: bidderUsdcAta, isSigner: false, isWritable: true },
      { pubkey: auctionPda, isSigner: false, isWritable: true },
      { pubkey: auctionAuth, isSigner: false, isWritable: false },
      { pubkey: bidReceipt, isSigner: false, isWritable: true },
      { pubkey: usdcVault, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x8F ClaimVestedGenesisTokens` (`1 + 4 = 5 B`).
 */
export function buildClaimVestedGenesisIx(params: {
  bidder: PublicKey;
  auctionId: bigint | number;
  bidSeq: number;
  launchMint: PublicKey;
  bidderTokenAta?: PublicKey;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const bidReceipt = deriveGenesisBidPda(auctionPda, params.bidder, params.bidSeq, sProg).address;
  const tokenVault = deriveGenesisTokenVaultPda(params.auctionId, sProg).address;
  const bidderTokenAta = resolveUserTokenAccount({
    owner: params.bidder,
    mint: params.launchMint,
    explicitAta: params.bidderTokenAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const data = new Uint8Array(5);
  data[0] = 0x8f;
  new DataView(data.buffer).setUint32(1, params.bidSeq >>> 0, true);

  return new TransactionInstruction({
    programId: sProg,
    keys: [
      { pubkey: params.bidder, isSigner: true, isWritable: true },
      { pubkey: bidderTokenAta, isSigner: false, isWritable: true },
      { pubkey: auctionPda, isSigner: false, isWritable: true },
      { pubkey: auctionAuth, isSigner: false, isWritable: false },
      { pubkey: bidReceipt, isSigner: false, isWritable: true },
      { pubkey: tokenVault, isSigner: false, isWritable: true },
      { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
    ],
    data: asInstructionBuffer(data),
  });
}

/**
 * Opcode `0x90 ClaimTeeBond` (`1 B` exact; supports optional aborted-auction token reclaim & protocol POL sweep accounts).
 */
export function buildClaimTeeBondIx(params: {
  creator: PublicKey;
  auctionId: bigint | number;
  usdcMint: PublicKey;
  creatorUsdcAta?: PublicKey;
  launchMint?: PublicKey;
  tokenVault?: PublicKey;
  creatorTokenAta?: PublicKey;
  globalConfig?: PublicKey;
  insuranceVault?: PublicKey;
  includeAbortedTokenReclaim?: boolean;
  includeProtocolPolSweep?: boolean;
  useMeridianUserPda?: boolean;
  structuredProgramId?: PublicKey;
  clearingProgramId?: PublicKey;
}): TransactionInstruction {
  const sProg = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const cProg = params.clearingProgramId ?? CLEARING_PROGRAM_ID;
  const auctionPda = deriveFairGenesisPda(params.auctionId, sProg).address;
  const auctionAuth = deriveAuctionAuthPda(params.auctionId, sProg).address;
  const usdcVault = deriveGenesisUsdcVaultPda(params.auctionId, sProg).address;
  const creatorUsdcAta = resolveUserTokenAccount({
    owner: params.creator,
    mint: params.usdcMint,
    explicitAta: params.creatorUsdcAta,
    useMeridianUserPda: params.useMeridianUserPda,
    clearingProgramId: cProg,
  });

  const keys = [
    { pubkey: params.creator, isSigner: true, isWritable: false },
    { pubkey: creatorUsdcAta, isSigner: false, isWritable: true },
    { pubkey: auctionPda, isSigner: false, isWritable: true },
    { pubkey: auctionAuth, isSigner: false, isWritable: false },
    { pubkey: usdcVault, isSigner: false, isWritable: true },
    { pubkey: SPL_TOKEN_PROGRAM_ID, isSigner: false, isWritable: false },
  ];

  const wantsTokenReclaim = Boolean(
    params.includeAbortedTokenReclaim || params.tokenVault || params.creatorTokenAta
  );
  if (wantsTokenReclaim && (params.creatorTokenAta || params.launchMint)) {
    const tokenVault = params.tokenVault ?? deriveGenesisTokenVaultPda(params.auctionId, sProg).address;
    const creatorTokenAta = resolveUserTokenAccount({
      owner: params.creator,
      mint: params.launchMint ?? params.creatorTokenAta!,
      explicitAta: params.creatorTokenAta,
      useMeridianUserPda: params.useMeridianUserPda,
      clearingProgramId: cProg,
    });
    keys.push(
      { pubkey: tokenVault, isSigner: false, isWritable: true },
      { pubkey: creatorTokenAta, isSigner: false, isWritable: true }
    );
  }

  const wantsPolSweep = Boolean(
    params.includeProtocolPolSweep || params.globalConfig || params.insuranceVault
  );
  if (wantsPolSweep && params.insuranceVault) {
    const globalConfig = params.globalConfig ?? deriveGlobalConfigPda(cProg).address;
    keys.push(
      { pubkey: globalConfig, isSigner: false, isWritable: false },
      { pubkey: params.insuranceVault, isSigner: false, isWritable: true }
    );
  }

  return new TransactionInstruction({
    programId: sProg,
    keys,
    data: asInstructionBuffer(Uint8Array.of(0x90)),
  });
}

interface DemoAccountsDto {
  isDevnet?: boolean;
  rpcUrl?: string;
  programId?: string;
  structuredProgramId?: string;
  lookupTableAddress?: string | null;
  pythLazerStorage?: string | null;
  lazerStorage?: string | null;
  demoTraderPubkey?: string | null;
  usdcMint: string;
  insuranceVault: string;
}

function encodeBase64Bytes(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) {
    bin += String.fromCharCode(bytes[i]!);
  }
  return btoa(bin);
}

function bytesToHexStr(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function parseRequiredBytes32Hex(hex: string | undefined): Uint8Array | null {
  const clean = (hex ?? "").trim().replace(/^0x/i, "");
  if (clean.length !== 64 || !/^[0-9a-fA-F]{64}$/.test(clean)) {
    return null;
  }
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i += 1) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function hexToBytes32OrZero(hex: string | undefined): Uint8Array {
  return parseRequiredBytes32Hex(hex) ?? new Uint8Array(32);
}

async function computeGenesisCommitHash(params: {
  auctionPda: PublicKey;
  bidder: PublicKey;
  bidSeq: number;
  maxPriceMicro: bigint;
  escrowMicro: bigint;
  salt: Uint8Array;
}): Promise<Uint8Array> {
  const prefix = new TextEncoder().encode("MERIDIAN_GENESIS_BID_V1\0");
  const meta = new Uint8Array(20);
  const dv = new DataView(meta.buffer);
  dv.setUint32(0, params.bidSeq >>> 0, true);
  dv.setBigUint64(4, params.maxPriceMicro, true);
  dv.setBigUint64(12, params.escrowMicro, true);
  const input = new Uint8Array(prefix.length + 32 + 32 + 20 + 32);
  let off = 0;
  input.set(prefix, off);
  off += prefix.length;
  input.set(params.auctionPda.toBytes(), off);
  off += 32;
  input.set(params.bidder.toBytes(), off);
  off += 32;
  input.set(meta, off);
  off += 20;
  input.set(params.salt.subarray(0, 32), off);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return new Uint8Array(digest);
}

function parseBigIntField(raw: string | undefined): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

export async function executeStage3ActionViaGateway(params: {
  req: Stage3ActionRequest;
  opcodeHex: string;
  baseUrl: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  walletSigner?: Stage3WalletSigner | null;
  tranches: TranchesSnapshotResponse;
  structured: StructuredSnapshotResponse;
  genesis: GenesisSnapshotResponse;
}): Promise<Stage3ActionResult> {
  const { req, opcodeHex, baseUrl, fetchImpl, walletSigner } = params;
  const fail = (summary: string, errorMsg = summary, slot = 0): Stage3ActionResult => ({
    ok: false,
    opcodeHex,
    signature: "",
    slot,
    cuEstimate: 0,
    driftMicro: "0",
    source: "gateway",
    summary,
    errorMsg,
  });

  const fetchJson = async <T>(path: string, init?: RequestInit): Promise<{ status: number; data: T | null }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), params.timeoutMs);
    try {
      const res = await fetchImpl(`${baseUrl}${path}`, {
        ...init,
        signal: controller.signal,
        headers: {
          accept: "application/json",
          ...(init?.body ? { "content-type": "application/json" } : {}),
          ...(init?.headers ?? {}),
        },
      });
      const text = await res.text();
      let parsed: T | null = null;
      if (text) {
        try {
          parsed = JSON.parse(text) as T;
        } catch {
          parsed = null;
        }
      }
      return { status: res.status, data: parsed };
    } finally {
      clearTimeout(timer);
    }
  };

  let demoCfg: DemoAccountsDto | null = null;
  try {
    const cfgRes = await fetchJson<DemoAccountsDto>("/api/demo-accounts");
    if (cfgRes.status < 200 || cfgRes.status >= 300 || !cfgRes.data?.usdcMint || !cfgRes.data?.insuranceVault) {
      return fail("Gateway /api/demo-accounts unavailable", `HTTP ${cfgRes.status} from /api/demo-accounts`);
    }
    demoCfg = cfgRes.data;
  } catch (err) {
    return fail(
      "Gateway request failed",
      err instanceof Error ? err.message : String(err)
    );
  }

  const isDevnet = Boolean(demoCfg.isDevnet);
  if (!isDevnet && !walletSigner && (req.kind === "observeAutocallOrBreaker" || req.kind === "claimTeeBond")) {
    try {
      const crankRes = await fetchJson<{
        ok?: boolean;
        slot?: number;
        signature?: string;
        conservationDriftMicro?: string;
        summary?: string;
        error?: string;
        errorMessage?: string;
      }>("/api/stage3/action", {
        method: "POST",
        body: JSON.stringify({
          kind: req.kind,
          seriesId: req.seriesId,
          auctionId: req.auctionId,
          action: req.actionCode,
          fundingAprBps: req.fundingAprBps,
        }),
      });
      const d = crankRes.data;
      if (crankRes.status < 200 || crankRes.status >= 300 || !d?.ok) {
        return fail(
          d?.errorMessage ?? d?.error ?? `Stage 3 crank HTTP ${crankRes.status}`,
          d?.errorMessage ?? d?.error ?? `Stage 3 crank HTTP ${crankRes.status}`,
          d?.slot ?? 0
        );
      }
      return {
        ok: true,
        opcodeHex,
        signature: String(d.signature ?? ""),
        slot: Number(d.slot ?? 0),
        cuEstimate: 45_000,
        driftMicro: String(d.conservationDriftMicro ?? "0"),
        source: "gateway",
        summary: String(d.summary ?? `Executed ${req.kind}`),
      };
    } catch (err) {
      return fail("Stage 3 crank request failed", err instanceof Error ? err.message : String(err));
    }
  }

  const signerStr = walletSigner?.publicKey?.toBase58() || req.ownerPubkey || demoCfg.demoTraderPubkey || "";
  if (!signerStr) {
    return fail("Wallet connection required", "Connect Phantom, Backpack, or Solflare before submitting.");
  }
  if (isDevnet && !walletSigner) {
    return fail(
      "Devnet wallet signature required",
      "Connect Phantom, Backpack, or Solflare to submit Devnet transactions."
    );
  }

  let ixs: TransactionInstruction[] = [];
  let summary = `Executed ${req.kind}`;
  try {
    const userPk = new PublicKey(signerStr);
    const usdcMintPk = new PublicKey(demoCfg.usdcMint);
    const insuranceVaultPk = new PublicKey(demoCfg.insuranceVault);
    const clearingProgramId = demoCfg.programId
      ? new PublicKey(demoCfg.programId)
      : CLEARING_PROGRAM_ID;
    const structuredProgramId = demoCfg.structuredProgramId
      ? new PublicKey(demoCfg.structuredProgramId)
      : STRUCTURED_PROGRAM_ID;
    const lazerStoragePk =
      demoCfg.pythLazerStorage || demoCfg.lazerStorage
        ? new PublicKey(demoCfg.pythLazerStorage ?? demoCfg.lazerStorage!)
        : PYTH_LAZER_STORAGE_ID;
    const useMeridianUserPda = !isDevnet;
    const amt = parseBigIntField(req.amountRaw);

    if (req.kind === "mintStructuredNote") {
      const series =
        params.structured.series.find((s) => s.seriesId === req.seriesId) ??
        params.structured.series[0];
      const seriesId = req.seriesId ?? series?.seriesId ?? 1;
      const feedId = series?.pythLazerFeedId || 6;
      const lazRes = await fetchJson<{ ed25519VerifyIx?: SerializedVerifyIxInput; error?: string }>(
        `/api/lazer/attestation?feedId=${feedId}`
      );
      if (lazRes.status < 200 || lazRes.status >= 300 || !lazRes.data?.ed25519VerifyIx) {
        return fail(
          "Pyth Lazer attestation required for 0x82 MintStructuredNote",
          lazRes.data?.error ?? `HTTP ${lazRes.status} from /api/lazer/attestation`
        );
      }
      const lazerVerifyIx = lazRes.data.ed25519VerifyIx;
      const targetRiskGroupId = series?.riskGroupId ?? 0;
      const pools = params.structured.pools;
      const activeShares = parseBigIntField(series?.totalSharesMinted);
      const activeBindingPrincipal = parseBigIntField(series?.bindingActivePrincipalMicro);
      const hasActivePosition = activeShares > 0n || activeBindingPrincipal > 0n;
      if (series?.seriesPoolBound && hasActivePosition && series.boundPoolId === undefined) {
        return fail(
          "Bound OP-AMM pool telemetry unavailable — cannot safely mint into active pool-bound series."
        );
      }
      const isActivelySeriesBound = Boolean(
        series?.seriesPoolBound &&
          series.boundPoolId !== undefined &&
          hasActivePosition
      );
      let poolId = 0;
      let matchedPool: (typeof pools)[number] | undefined;
      if (isActivelySeriesBound) {
        const navMicro = parseBigIntField(series?.navPerShareMicro || "1000000") || 1_000_000n;
        const estPrincipal = amt > 0n ? (amt * navMicro + 999_999n) / 1_000_000n : 0n;
        const boundPool = pools.find((p) => p.poolId === series!.boundPoolId);
        if (!boundPool) {
          return fail(
            `Bound OP-AMM pool #${series!.boundPoolId} is unavailable for Series #${seriesId}`,
            `Series #${seriesId} is actively bound to pool #${series!.boundPoolId}, which is missing from active pool telemetry.`
          );
        }
        if (boundPool.isPaused) {
          return fail(
            `Bound OP-AMM pool #${boundPool.poolId} is paused`,
            `Series #${seriesId} is pinned to bound pool #${boundPool.poolId} and cannot switch pools while shares remain outstanding.`
          );
        }
        if (parseBigIntField(boundPool.eMlpMicro) <= 0n) {
          return fail(
            `Bound OP-AMM pool #${boundPool.poolId} has zero mLP equity`,
            `Series #${seriesId} is pinned to unfunded bound pool #${boundPool.poolId}.`
          );
        }
        if (boundPool.capInvalid) {
          return fail(
            `Bound OP-AMM pool #${boundPool.poolId} has invalid TVL cap telemetry`,
            `Refusing to mint fail-closed while bound pool #${boundPool.poolId} cap telemetry is invalid.`
          );
        }
        const boundCap = parseBigIntField(boundPool.maxPoolTvlCapMicro);
        if (boundCap > 0n && activeShares > 0n && !series?.seriesPoolCapTracked) {
          return fail(
            `Bound OP-AMM pool #${boundPool.poolId} was retroactively capped while uncapped shares remain active`,
            `Series #${seriesId} has active uncapped shares on bound pool #${boundPool.poolId}; minting is blocked on-chain until active shares drain to 0 or the pool cap is lifted.`
          );
        }
        const boundActive = parseBigIntField(boundPool.activeUnderwrittenPrincipalMicro);
        if (boundCap > 0n && boundActive + estPrincipal > boundCap) {
          return fail(
            `Bound OP-AMM pool #${boundPool.poolId} TVL cap exceeded`,
            `Series #${seriesId} is pinned to bound pool #${boundPool.poolId}; requested principal exceeds remaining pool cap headroom.`
          );
        }
        matchedPool = boundPool;
        poolId = boundPool.poolId;
      } else {
        const navMicro = parseBigIntField(series?.navPerShareMicro || "1000000") || 1_000_000n;
        const estPrincipal = amt > 0n ? (amt * navMicro + 999_999n) / 1_000_000n : 0n;
        const requiresUncappedPool = Boolean(
          series && activeShares > 0n && !series.seriesPoolCapTracked
        );
        const candidatePools = pools
          .filter(
            (p) =>
              !p.isPaused &&
              p.riskGroupId === targetRiskGroupId &&
              parseBigIntField(p.eMlpMicro) > 0n &&
              !p.capInvalid &&
              (!requiresUncappedPool || parseBigIntField(p.maxPoolTvlCapMicro) === 0n)
          )
          .sort((a, b) => a.poolId - b.poolId);
        const hasPoolHeadroom = (p: (typeof candidatePools)[number]): boolean => {
          const cap = parseBigIntField(p.maxPoolTvlCapMicro);
          if (cap === 0n) return true;
          const active = parseBigIntField(p.activeUnderwrittenPrincipalMicro);
          return active + estPrincipal <= cap;
        };
        const requestedCandidate =
          req.poolId !== undefined
            ? candidatePools.find((p) => p.poolId === req.poolId && hasPoolHeadroom(p))
            : undefined;
        const poolWithHeadroom = requestedCandidate ?? candidatePools.find(hasPoolHeadroom);
        if (!poolWithHeadroom && candidatePools.length > 0) {
          return fail(
            `All eligible OP-AMM pools for risk group ${targetRiskGroupId} exceeded TVL cap`,
            `Requested principal exceeds remaining TVL cap headroom across all ${candidatePools.length} eligible OP-AMM pool(s) for riskGroupId=${targetRiskGroupId}.`
          );
        }
        matchedPool = poolWithHeadroom;
        if (!matchedPool) {
          if (requiresUncappedPool) {
            return fail(
              `No uncapped OP-AMM pool available for active uncapped Series #${seriesId}`,
              `Series #${seriesId} has active uncapped shares and cannot mint against capped OP-AMM pools for riskGroupId=${targetRiskGroupId}.`
            );
          }
          return fail(
            `No active funded OP-AMM pool available for risk group ${targetRiskGroupId}`,
            `All pools for riskGroupId=${targetRiskGroupId} are paused, unfunded (eMlpMicro=0), cap-invalid, or unavailable.`
          );
        }
        poolId = matchedPool.poolId;
      }
      const needsSeriesPoolBinding = Boolean(
        (matchedPool && parseBigIntField(matchedPool.maxPoolTvlCapMicro) > 0n) ||
          series?.seriesPoolBound ||
          series?.seriesPoolCapTracked
      );
      const seriesPoolBinding = needsSeriesPoolBinding
        ? deriveSeriesPoolBindingPda(
            deriveStructuredSeriesPda(seriesId, structuredProgramId).address,
            structuredProgramId
          ).address
        : undefined;
      const maxDebit =
        parseBigIntField(req.maxTotalDebitMicro) ||
        (amt > 0n ? amt * 2n : 2_000_000n);
      const matchedPoolEpoch = parseBigIntField(matchedPool?.rfqReplayNonceEpoch);
      let validatedRfqQuote = req.useRfq === false ? undefined : (req.rfqQuote ?? undefined);
      if (validatedRfqQuote) {
        let nonceValid = false;
        try {
          const rfqNonce = BigInt(validatedRfqQuote.nonce);
          const maxAllowedNonce =
            matchedPoolEpoch + 1_000_000n < MAX_VALID_RFQ_NONCE
              ? matchedPoolEpoch + 1_000_000n
              : MAX_VALID_RFQ_NONCE;
          nonceValid =
            rfqNonce >= 1n && rfqNonce > matchedPoolEpoch && rfqNonce <= maxAllowedNonce;
        } catch {
          nonceValid = false;
        }
        if (
          validatedRfqQuote.side !== 0 ||
          (validatedRfqQuote.poolId !== undefined && validatedRfqQuote.poolId !== poolId) ||
          !nonceValid
        ) {
          validatedRfqQuote = undefined;
        }
      }
      ixs = buildMintStructuredNoteIxs({
        user: userPk,
        seriesId,
        poolId,
        usdcMint: usdcMintPk,
        insuranceVault: insuranceVaultPk,
        sharesToMint: amt,
        maxTotalDebitMicro: maxDebit,
        lazerVerifyIx,
        lazerStorage: lazerStoragePk,
        rfqQuote: validatedRfqQuote,
        seriesPoolBinding,
        useMeridianUserPda,
        structuredProgramId,
        clearingProgramId,
      });
      summary = `Minted ${(Number(amt) / 1_000_000).toFixed(2)} shares on Series #${seriesId}`;
    } else if (req.kind === "requestNoteExitNotice") {
      const seriesId = req.seriesId ?? params.structured.series[0]?.seriesId ?? 1;
      ixs = [
        buildRequestNoteExitNoticeIx({
          owner: userPk,
          seriesId,
          shares: amt,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = `Requested exit notice on Series #${seriesId}`;
    } else if (req.kind === "redeemStructuredNote") {
      const series =
        params.structured.series.find((s) => s.seriesId === req.seriesId) ??
        params.structured.series[0];
      const seriesId = req.seriesId ?? series?.seriesId ?? 1;
      const needsLazerRedeem = Boolean(
        series &&
          series.status === 1 &&
          (series.templateKind === 10 || [1, 2, 4, 6, 8, 13].includes(series.templateKind))
      );
      let lazerEd25519Ix: number | undefined;
      let lazerStorage: PublicKey | undefined;
      if (needsLazerRedeem) {
        const feedId = series?.pythLazerFeedId || 6;
        const lazRes = await fetchJson<{ ed25519VerifyIx?: SerializedVerifyIxInput; error?: string }>(
          `/api/lazer/attestation?feedId=${feedId}`
        );
        if (lazRes.status < 200 || lazRes.status >= 300 || !lazRes.data?.ed25519VerifyIx) {
          return fail(
            "Pyth Lazer attestation required for active note redemption",
            lazRes.data?.error ?? `HTTP ${lazRes.status} from /api/lazer/attestation`
          );
        }
        ixs.push(toVerifyTransactionIx(lazRes.data.ed25519VerifyIx));
        lazerEd25519Ix = 0;
        lazerStorage = lazerStoragePk;
      }
      const targetRiskGroupId = series?.riskGroupId ?? 0;
      const pools = params.structured.pools;
      const matchingGroupPools = pools.filter((p) => p.riskGroupId === targetRiskGroupId);
      const validMatchingGroupPools = matchingGroupPools.filter(
        (p) => Number.isInteger(p.poolId) && p.poolId >= 0 && p.poolId <= 0xffff
      );
      const hasBoundSeriesPool = Boolean(
        series &&
          (series.seriesPoolBound || series.seriesPoolCapTracked) &&
          series.boundPoolId !== undefined
      );
      const signerReceipt = params.structured.receipts.find(
        (r) => r.seriesId === seriesId && r.owner === signerStr
      );
      const hasBoundReceiptPool = Boolean(
        !hasBoundSeriesPool &&
          signerReceipt &&
          ((signerReceipt.boundPoolFlags ?? 0) & 1) !== 0 &&
          signerReceipt.boundPoolId !== undefined
      );
      const hasUnresolvedBoundReceiptPool = Boolean(
        !hasBoundSeriesPool &&
          !series?.seriesPoolCapTracked &&
          signerReceipt &&
          ((signerReceipt.boundPoolFlags ?? 0) & 1) !== 0 &&
          signerReceipt.boundPoolId === undefined
      );
      const matchedPool =
        hasBoundSeriesPool || hasBoundReceiptPool || hasUnresolvedBoundReceiptPool
          ? undefined
          : validMatchingGroupPools.find(
              (p) => !p.isPaused && parseBigIntField(p.eMlpMicro) > 0n
            ) ?? validMatchingGroupPools[0];
      const opAmmPool = hasBoundSeriesPool
        ? deriveOpAmmPoolPda(series!.boundPoolId!, structuredProgramId).address
        : hasBoundReceiptPool
          ? deriveOpAmmPoolPda(signerReceipt!.boundPoolId!, structuredProgramId).address
          : matchedPool
            ? deriveOpAmmPoolPda(matchedPool.poolId, structuredProgramId).address
            : undefined;
      if (
        series?.seriesPoolCapTracked &&
        (!opAmmPool ||
          (!hasBoundSeriesPool && !hasBoundReceiptPool && matchingGroupPools.length !== 1))
      ) {
        return fail(
          "Bound OP-AMM pool telemetry unavailable — cannot safely redeem cap-tracked series."
        );
      }
      const needsRedeemPoolBinding = Boolean(
        series?.seriesPoolCapTracked || series?.seriesPoolBound
      );
      const seriesPoolBinding = needsRedeemPoolBinding
        ? deriveSeriesPoolBindingPda(
            deriveStructuredSeriesPda(seriesId, structuredProgramId).address,
            structuredProgramId
          ).address
        : undefined;
      ixs.push(
        buildRedeemStructuredNoteIx({
          user: userPk,
          seriesId,
          usdcMint: usdcMintPk,
          insuranceVault: insuranceVaultPk,
          shares: amt,
          instantExit: Boolean(req.instantExit),
          lazerEd25519Ix,
          lazerStorage,
          opAmmPool,
          seriesPoolBinding,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        })
      );
      summary = req.instantExit ? "Instant exit settled" : "Matured redemption settled";
    } else if (req.kind === "pledgeCollateralExt" || req.kind === "unpledgeCollateralExt") {
      const isPledge = req.kind === "pledgeCollateralExt";
      const subaccountId = req.subaccountId ?? 0;
      const sourceKind = req.sourceKind ?? 2;
      const fallbackSource =
        sourceKind === 1
          ? params.tranches.vaults.find((v) => v.receiptMint && v.kind !== 0)
          : params.structured.series[0];
      const receiptMintStr = req.receiptMint || fallbackSource?.receiptMint || "";
      const sourceStateStr = req.sourceStatePubkey || fallbackSource?.pubkey || "";
      if (!receiptMintStr || !sourceStateStr) {
        return fail("Missing CollateralExt receipt mint or source state");
      }
      let extraMarkets: PublicKey[] | undefined;
      const targetSeries =
        sourceKind === 2
          ? params.structured.series.find(
              (s) =>
                (req.seriesId !== undefined && s.seriesId === req.seriesId) ||
                s.pubkey === sourceStateStr ||
                s.receiptMint === receiptMintStr
            )
          : undefined;
      const needsOracleMarket = Boolean(targetSeries && targetSeries.pythLazerFeedId > 0);
      const marginRes = await fetchJson<{
        perpPositions?: Array<{ marketId: number }>;
        outcomePositions?: Array<{ marketId: number }>;
      }>(`/api/margin/${encodeURIComponent(signerStr)}?subaccountId=${subaccountId}`);
      const mIds = new Set<number>();
      for (const p of marginRes.data?.perpPositions ?? []) {
        if (typeof p.marketId === "number") mIds.add(p.marketId);
      }
      for (const o of marginRes.data?.outcomePositions ?? []) {
        if (typeof o.marketId === "number") mIds.add(o.marketId);
      }
      if (mIds.size > 0 || needsOracleMarket) {
        type MarketListEntry = {
          marketId: number;
          marketPubkey?: string;
          pubkey?: string;
          pythLazerFeedId?: number;
          riskGroupId?: number;
          instrumentKind?: number;
          marketStatus?: number;
          status?: number;
          equation?: { eqOp?: number } | null;
          microSlab?: { isolated?: boolean; graduated?: boolean; modeFlags?: number } | null;
          isContingentPerp?: boolean;
          isCommunity?: boolean;
        };
        const mktsRes = await fetchJson<MarketListEntry[] | { markets?: MarketListEntry[] }>(
          "/api/markets"
        );
        const marketList = Array.isArray(mktsRes.data)
          ? mktsRes.data
          : (mktsRes.data?.markets ?? []);
        const pkMap = new Map<number, string>();
        for (const m of marketList) {
          const pk = m.marketPubkey ?? m.pubkey;
          if (pk) pkMap.set(m.marketId, pk);
        }
        const seenExtraPks = new Set<string>();
        extraMarkets = [];
        for (const id of mIds) {
          const pk = pkMap.get(id);
          if (pk && !seenExtraPks.has(pk)) {
            seenExtraPks.add(pk);
            extraMarkets.push(new PublicKey(pk));
          }
        }
        if (needsOracleMarket && targetSeries) {
          const oracleMarket = marketList.find((m) => {
            const pk = m.marketPubkey ?? m.pubkey;
            if (!pk) return false;
            const isLinearPerp = m.instrumentKind === undefined || m.instrumentKind === 0;
            const statusVal = m.marketStatus ?? m.status;
            const isActive = statusVal === undefined || statusVal === 1;
            const isEquationMarket = Boolean(m.equation && (m.equation.eqOp ?? 0) !== 0);
            const isMicroSlab =
              Boolean(
                m.microSlab &&
                  (m.microSlab.isolated ||
                    m.microSlab.graduated ||
                    ((m.microSlab.modeFlags ?? 0) & 0x03) !== 0)
              ) || m.marketId >= 0x8000;
            const isContingentPerp = Boolean(m.isContingentPerp);
            const isCommunity = Boolean(m.isCommunity);
            return (
              isLinearPerp &&
              isActive &&
              !isEquationMarket &&
              !isMicroSlab &&
              !isContingentPerp &&
              !isCommunity &&
              m.pythLazerFeedId === targetSeries.pythLazerFeedId &&
              m.riskGroupId === targetSeries.riskGroupId
            );
          });
          const oraclePk = oracleMarket?.marketPubkey ?? oracleMarket?.pubkey;
          if (oraclePk && !seenExtraPks.has(oraclePk)) {
            seenExtraPks.add(oraclePk);
            extraMarkets.push(new PublicKey(oraclePk));
          }
        }
        if (extraMarkets.length === 0) {
          extraMarkets = undefined;
        }
      }
      ixs = [
        buildManageCollateralExtIx({
          signer: userPk,
          subaccountId,
          subOp: isPledge ? 0 : 1,
          sourceKind,
          receiptMint: new PublicKey(receiptMintStr),
          sourceState: new PublicKey(sourceStateStr),
          amountRaw: amt,
          extraMarkets,
          useMeridianUserPda,
          clearingProgramId,
        }),
      ];
      summary = isPledge ? "Pledged SPL receipt into Cross-Margin" : "Unpledged SPL receipt to wallet";
    } else if (
      req.kind === "depositTrancheVault" ||
      req.kind === "requestTrancheWithdraw" ||
      req.kind === "executeTrancheWithdraw" ||
      req.kind === "rotateTrancheEpochMint"
    ) {
      const trancheKind: TrancheKind = req.trancheKind ?? 3;
      let vaultsSource = params.tranches.vaults;
      let ticketsSource = params.tranches.tickets;
      if (req.kind === "requestTrancheWithdraw" && req.ticketId === undefined && params.tranches.source !== "gateway") {
        const trRes = await fetchJson<{
          vaults?: Array<{ kind?: number; trancheKind?: number; nextTicketId?: number; shareEpoch?: number; activeMintEpoch?: number }>;
          tickets?: TranchesSnapshotResponse["tickets"];
        }>("/api/tranches");
        if (trRes.status >= 200 && trRes.status < 300 && Array.isArray(trRes.data?.vaults)) {
          const freshVaults = trRes.data.vaults;
          vaultsSource = params.tranches.vaults.map((v) => {
            const match = freshVaults.find((fv) => (fv.kind ?? fv.trancheKind) === v.kind);
            return match && typeof match.nextTicketId === "number"
              ? {
                  ...v,
                  nextTicketId: match.nextTicketId,
                  shareEpoch: typeof match.shareEpoch === "number" ? match.shareEpoch : v.shareEpoch,
                  activeMintEpoch: typeof match.activeMintEpoch === "number" ? match.activeMintEpoch : v.activeMintEpoch,
                }
              : v;
          });
          if (Array.isArray(trRes.data.tickets)) {
            ticketsSource = trRes.data.tickets;
          }
        }
      }
      const vault = vaultsSource.find((v) => v.kind === trancheKind);
      const subOp: 0 | 1 | 2 | 3 | 6 =
        req.kind === "depositTrancheVault"
          ? 0
          : req.kind === "requestTrancheWithdraw"
            ? 1
            : req.kind === "rotateTrancheEpochMint" || req.subOp === 6
              ? 6
              : req.subOp === 3
                ? 3
                : 2;
      const ticketId = req.ticketId ?? vault?.nextTicketId ?? 0;
      const matchingTicket = ticketsSource.find(
        (t) => t.trancheKind === trancheKind && t.ticketId === ticketId
      );
      const ticketOwner = req.ticketOwner
        ? new PublicKey(req.ticketOwner)
        : matchingTicket?.owner
          ? new PublicKey(matchingTicket.owner)
          : userPk;
      const shareEpoch =
        req.shareEpoch ??
        (subOp === 6 ? vault?.shareEpoch ?? 0 : vault?.activeMintEpoch ?? 0);
      ixs = [
        buildManageTrancheVaultIx({
          user: userPk,
          trancheKind,
          subOp,
          usdcMint: usdcMintPk,
          amountOrShares: amt,
          ticketId,
          shareEpoch,
          ticketOwner,
          useMeridianUserPda,
          clearingProgramId,
        }),
      ];
      summary =
        subOp === 0
          ? "Deposited USDC into Safety Vault"
          : subOp === 1
            ? `Requested WithdrawNoticeTicket #${ticketId}`
            : subOp === 6
              ? `Rotated tranche receipt mint to Epoch ${shareEpoch}`
              : subOp === 3
                ? `Swept dust / stale remainder on ticket #${ticketId}`
                : `Executed WithdrawNoticeTicket #${ticketId}`;
    } else if (req.kind === "observeAutocallOrBreaker") {
      const seriesId = req.seriesId ?? params.structured.series[0]?.seriesId ?? 1;
      const series = params.structured.series.find((s) => s.seriesId === seriesId);
      const isBasis = series ? series.templateKind === 0 : true;
      const action: 0 | 1 | 2 | 3 | 4 = req.actionCode ?? (isBasis ? 1 : 0);
      const fundingAprBps = BigInt(req.fundingAprBps ?? -420);
      let lazerVerifyIx: SerializedVerifyIxInput | null = null;
      if (action === 0 || action === 2 || action === 4) {
        const lazRes = await fetchJson<{ ed25519VerifyIx?: SerializedVerifyIxInput; error?: string }>(
          `/api/lazer/attestation?feedId=${series?.pythLazerFeedId || 6}`
        );
        if (lazRes.status < 200 || lazRes.status >= 300 || !lazRes.data?.ed25519VerifyIx) {
          return fail(
            "Pyth Lazer attestation required for 0x83 observation",
            lazRes.data?.error ?? `HTTP ${lazRes.status} from /api/lazer/attestation`
          );
        }
        lazerVerifyIx = lazRes.data.ed25519VerifyIx;
      }
      ixs = buildObserveAutocallOrBreakerIxs({
        crank: userPk,
        seriesId,
        action,
        fundingAprBps,
        usdcMint: usdcMintPk,
        useMeridianUserPda,
        insuranceVault: insuranceVaultPk,
        includeUnwindAccounts: true,
        lazerVerifyIx,
        lazerStorage: lazerStoragePk,
        structuredProgramId,
        clearingProgramId,
      });
      summary = `Observed ${action === 1 ? "8h basis breaker" : action === 2 ? "Shark-Fin KO" : action === 3 ? "CLN DCR" : action === 4 ? "maturity settlement" : "autocall checkpoint"} on series #${seriesId}`;
    } else if (req.kind === "commitGenesisBid") {
      const salt = parseRequiredBytes32Hex(req.saltHex);
      if (!salt) {
        return fail(
          "Missing or invalid 32-byte reveal saltHex",
          "commitGenesisBid requires a persisted 64-hex-char saltHex so the bidder never loses their reveal preimage."
        );
      }
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      let auctionsSource = params.genesis.auctions;
      if (req.bidSeq === undefined && params.genesis.source !== "gateway") {
        const genRes = await fetchJson<{
          auctions?: Array<{ auctionId?: number; bidCount?: number; anchorFloorPriceMicro?: string }>;
        }>("/api/genesis/auctions");
        if (genRes.status >= 200 && genRes.status < 300 && Array.isArray(genRes.data?.auctions)) {
          const freshAuctions = genRes.data.auctions;
          auctionsSource = params.genesis.auctions.map((a) => {
            const match = freshAuctions.find((fa) => Number(fa.auctionId) === a.auctionId);
            return match
              ? {
                  ...a,
                  bidCount: typeof match.bidCount === "number" ? match.bidCount : a.bidCount,
                  anchorFloorPriceMicro: match.anchorFloorPriceMicro ?? a.anchorFloorPriceMicro,
                }
              : a;
          });
        }
      }
      const auction = auctionsSource.find((a) => a.auctionId === auctionId);
      const bidSeq = req.bidSeq ?? auction?.bidCount ?? 0;
      const maxPriceMicro = parseBigIntField(req.maxPriceMicro ?? auction?.anchorFloorPriceMicro ?? "1000000");
      const auctionPda = deriveFairGenesisPda(auctionId, structuredProgramId).address;
      const bidCommitBytes = await computeGenesisCommitHash({
        auctionPda,
        bidder: userPk,
        bidSeq,
        maxPriceMicro,
        escrowMicro: amt,
        salt,
      });
      ixs = [
        buildCommitGenesisBidIx({
          bidder: userPk,
          auctionId,
          bidSeq,
          usdcMint: usdcMintPk,
          escrowUsdcMicro: amt,
          bidCommitBytes,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = `Committed sealed Fair-Genesis bid #${bidSeq}`;
    } else if (req.kind === "cancelGenesisBid") {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      const bidSeq = req.bidSeq ?? 0;
      ixs = [
        buildCancelGenesisBidIx({
          bidder: userPk,
          auctionId,
          bidSeq,
          usdcMint: usdcMintPk,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = `Cancelled sealed bid #${bidSeq}`;
    } else if (req.kind === "challengeTeeSettlement") {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      const bidSeq = req.bidSeq ?? 0;
      ixs = [
        buildChallengeTeeSettlementIx({
          challenger: userPk,
          auctionId,
          bidder: new PublicKey(req.bidderPubkey ?? signerStr),
          bidSeq,
          claimedBucketIdx: req.claimedBucketIdx ?? 0,
          mode: req.challengeMode ?? 0,
          claimedEscrowMicro: parseBigIntField(req.claimedEscrowMicro ?? req.amountRaw ?? "0"),
          leafIndex: req.leafIndex ?? 0,
          usdcMint: usdcMintPk,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = `Submitted Sum-Tree challenge proof (0x8C) on auction #${auctionId}`;
    } else if (
      req.kind === "revealGenesisBid" ||
      req.kind === "disposeUnrevealedGenesisBids" ||
      req.kind === "abortRefundGenesisBid"
    ) {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      const auction = params.genesis.auctions.find((a) => a.auctionId === auctionId);
      const finalizeEpoch: 0 | 1 | 2 | 3 | 4 | 5 | 0xfe | 0xff =
        req.finalizeEpoch !== undefined
          ? req.finalizeEpoch
          : req.kind === "abortRefundGenesisBid"
            ? 0xff
            : req.kind === "disposeUnrevealedGenesisBids"
              ? 0xfe
              : auction?.phase === 2
                ? 1
                : auction?.phase === 3 || auction?.phase === 6
                  ? 4
                  : 2;
      const items: GenesisRevealItemInput[] =
        req.bidPairs && req.bidPairs.length > 0
          ? req.bidPairs.map((bp) => ({
              bidder: new PublicKey(bp.bidderPubkey),
              bidSeq: bp.bidSeq,
              maxPriceMicro: parseBigIntField(bp.maxPriceMicro ?? req.maxPriceMicro ?? "0"),
              salt: hexToBytes32OrZero(bp.saltHex ?? req.saltHex),
            }))
          : req.bidSeq !== undefined
            ? [
                {
                  bidder: new PublicKey(req.bidderPubkey ?? signerStr),
                  bidSeq: req.bidSeq,
                  maxPriceMicro: parseBigIntField(req.maxPriceMicro ?? "0"),
                  salt: hexToBytes32OrZero(req.saltHex),
                },
              ]
            : [];
      const callerUsdcAta =
        finalizeEpoch === 5 && items.length === 0
          ? resolveUserTokenAccount({
              owner: userPk,
              mint: usdcMintPk,
              useMeridianUserPda,
              clearingProgramId,
            })
          : undefined;
      ixs = [
        buildRevealAndClearGenesisBatchIx({
          caller: userPk,
          auctionId,
          finalizeEpoch,
          usdcMint: usdcMintPk,
          callerUsdcAta,
          items,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary =
        finalizeEpoch === 0xff
          ? `Claimed 100% quorum-unmet refund (0x8D·0xFF) on auction #${auctionId}`
          : finalizeEpoch === 0xfe
            ? `Disposed unrevealed bids (0x8D·0xFE) on auction #${auctionId}`
            : `Revealed & cleared Fair-Genesis batch (0x8D) on auction #${auctionId}`;
    } else if (req.kind === "earlySellGenesis") {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      ixs = [
        buildEarlySellGenesisIx({
          bidder: userPk,
          auctionId,
          bidSeq: req.bidSeq ?? 0,
          lotsToSell: amt,
          minUsdcOutMicro: parseBigIntField(req.minUsdcOutMicro),
          usdcMint: usdcMintPk,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = "Executed POL early exit";
    } else if (req.kind === "claimVestedGenesis") {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      const auction = params.genesis.auctions.find((a) => a.auctionId === auctionId);
      const launchMintStr = req.receiptMint || auction?.targetMintOrMarket || "";
      if (!launchMintStr) {
        return fail("Missing launch token mint for vesting claim");
      }
      ixs = [
        buildClaimVestedGenesisIx({
          bidder: userPk,
          auctionId,
          bidSeq: req.bidSeq ?? 0,
          launchMint: new PublicKey(launchMintStr),
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = "Claimed vested Classic SPL launch tokens";
    } else if (req.kind === "claimTeeBond") {
      const auctionId = req.auctionId ?? params.genesis.auctions[0]?.auctionId ?? 1;
      const auction = params.genesis.auctions.find((a) => a.auctionId === auctionId);
      const isAborted = auction?.phase === 5;
      const launchMintStr = req.receiptMint || auction?.targetMintOrMarket || "";
      const canReclaimTokens = Boolean(
        isAborted &&
          parseBigIntField(auction?.totalSupplyLots) > 0n &&
          parseBigIntField(auction?.allocatedSupplyLots) === 0n &&
          Boolean(req.receiptMint || auction?.targetKind === 0) &&
          launchMintStr &&
          auction?.creator === signerStr
      );
      ixs = [
        buildClaimTeeBondIx({
          creator: userPk,
          auctionId,
          usdcMint: usdcMintPk,
          launchMint: canReclaimTokens ? new PublicKey(launchMintStr) : undefined,
          globalConfig: isAborted ? deriveGlobalConfigPda(clearingProgramId).address : undefined,
          insuranceVault: isAborted ? insuranceVaultPk : undefined,
          includeAbortedTokenReclaim: canReclaimTokens,
          includeProtocolPolSweep: isAborted,
          useMeridianUserPda,
          structuredProgramId,
          clearingProgramId,
        }),
      ];
      summary = `Claimed creator TEE bond on auction #${auctionId}`;
    } else {
      return fail(`Unsupported Stage 3 action: ${String(req.kind)}`);
    }
  } catch (err) {
    return fail(
      "Failed to build Stage 3 instruction",
      err instanceof Error ? err.message : String(err)
    );
  }

  try {
    if (isDevnet && walletSigner) {
      const { MeridianClient } = await import("@meridian/sdk/client");
      const rpcClient = new MeridianClient({
        mode: "rpc",
        rpcUrl: demoCfg.rpcUrl,
        programId: demoCfg.programId ? new PublicKey(demoCfg.programId) : undefined,
        lookupTableAddresses: demoCfg.lookupTableAddress ? [new PublicKey(demoCfg.lookupTableAddress)] : [],
      });
      const resp = await rpcClient.sendInstructions(ixs, {
        walletSigner,
        aceOrdered: true,
        computeUnitLimit: 400_000,
        priorityFeeMicroLamports: 5_000,
      });
      if (!resp.ok) {
        return fail(resp.errorMessage ?? "Devnet tx failed", resp.errorMessage ?? "Devnet tx failed", resp.slot);
      }
      return {
        ok: true,
        opcodeHex,
        signature: resp.signature,
        slot: resp.slot,
        cuEstimate: resp.computeUnits ?? 120_000,
        driftMicro: resp.conservationDriftMicro ?? "0",
        source: "gateway",
        summary,
      };
    }

    const dtoIxs = ixs.map((ix) => ({
      programId: ix.programId.toBase58(),
      accounts: ix.keys.map((k) => ({
        pubkey: k.pubkey.toBase58(),
        isSigner: k.isSigner,
        isWritable: k.isWritable,
      })),
      dataBase64: encodeBase64Bytes(new Uint8Array(ix.data)),
    }));
    const signerSet = new Set<string>();
    for (const ix of ixs) {
      for (const k of ix.keys) {
        if (k.isSigner) signerSet.add(k.pubkey.toBase58());
      }
    }
    const nonce = `${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 10)}`;
    const bodyPayload: Record<string, unknown> = {
      instructions: dtoIxs,
      signers: Array.from(signerSet),
      aceOrdered: true,
      nonce,
    };

    if (walletSigner) {
      if (typeof walletSigner.signMessage !== "function") {
        return fail("Wallet signer does not support signMessage()");
      }
      const { computeGatewayTxDigest } = await import("@meridian/sdk/client");
      const digest = computeGatewayTxDigest(dtoIxs, { aceOrdered: true, nonce });
      const rawSig = await walletSigner.signMessage(digest);
      const sigBytes = rawSig instanceof Uint8Array ? rawSig : rawSig.signature;
      bodyPayload.signatures = [{ pubkey: walletSigner.publicKey.toBase58(), signatureHex: bytesToHexStr(sigBytes) }];
    } else if (demoCfg.demoTraderPubkey && signerStr === demoCfg.demoTraderPubkey) {
      bodyPayload.demoSignAs = "demoTrader";
    } else {
      return fail(
        "Wallet signature required",
        `Connect wallet signer for ${signerStr} or select demoTrader.`
      );
    }

    const txRes = await fetchJson<{
      ok?: boolean;
      slot?: number;
      signature?: string;
      computeUnits?: number;
      conservationDriftMicro?: string;
      errorCode?: number;
      errorMessage?: string;
      error?: string;
    }>("/api/tx", {
      method: "POST",
      body: JSON.stringify(bodyPayload),
    });
    const d = txRes.data;
    if (txRes.status < 200 || txRes.status >= 300 || !d?.ok) {
      const errText = d?.errorMessage ?? d?.error ?? `Gateway tx rejected (HTTP ${txRes.status})`;
      return fail(errText, errText, d?.slot ?? 0);
    }
    return {
      ok: true,
      opcodeHex,
      signature: String(d.signature ?? ""),
      slot: Number(d.slot ?? 0),
      cuEstimate: Number(d.computeUnits ?? 45_000),
      driftMicro: String(d.conservationDriftMicro ?? "0"),
      source: "gateway",
      summary,
    };
  } catch (err) {
    return fail(
      "Gateway tx submission failed",
      err instanceof Error ? err.message : String(err)
    );
  }
}
