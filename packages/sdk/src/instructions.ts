/**
 * Packed zero-Borsh wire instruction encoders for all 18 ACE-tiered MERIDIAN opcodes (`0x00..0x43`),
 * `122-byte` `DcrAttestationMessage`, `PythLazer` binary payload codec, `Ed25519SigVerify` `0xFFFF`
 * precompile instruction builder, and `@solana/web3.js` `TransactionInstruction` builders.
 *
 * Byte-for-byte parity with `crates/meridian-core/src/payloads.rs` and
 * `programs/meridian-program/src/processor.rs`.
 */

import { type AccountMeta, PublicKey, TransactionInstruction } from "@solana/web3.js";
import { ed25519 } from "@noble/curves/ed25519";
import { sha256 } from "@noble/hashes/sha256";
import {
  BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS,
  BAM_VALID_FLAGS_MASK,
  COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION,
  COMPARE_IN_RANGE,
  FinalizeEpoch,
  GOV_ACTION_SET_BAM_ACE_CONFIG,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  MICRO_ACTION_EMERGENCY_VOID,
  MICRO_ACTION_RELEASE_FUNDING_CHILD,
  NO_ED25519_IX,
  RFQ_DOMAIN_PREFIX,
  SELF_INSTRUCTION_INDEX,
  Stage2Opcode,
  StructuredOpcode,
  TRANCHE_ADMIN_SET_TVL_CAP,
  TRANCHE_SUBOP_DEPOSIT,
  TRANCHE_SUBOP_REQUEST_WITHDRAW,
  TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
  TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
  WATERFALL_SUBOP_ABSORB_BAD_DEBT,
} from "./constants.js";
export { SELF_INSTRUCTION_INDEX } from "./constants.js";
import {
  ED25519_PROGRAM_ID,
  PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  SPL_TOKEN_PROGRAM_ID,
  STRUCTURED_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  deriveLiquidityVaultPda,
  pubkeyToBytes,
} from "./pda.js";
import {
  type StructuredLegDescData,
  encodeStructuredLegDesc,
  encodeStructuredRfqQuoteMsg,
} from "./codecs.js";
import { writeAlignedI128 } from "./q64.js";

// ============================================================================
// OPCODES & ACE PRIORITY TIERS (`opcode >> 4`)
// ============================================================================

export const MeridianOpcode = {
  // Tier 0 (0x00..0x0F): Admin & Sub-Second Oracle Sync
  InitGlobalConfig: 0x00,
  InitMarketAndSlab: 0x01,
  SyncPythLazerAndJito: 0x02,
  SettleParametricMarket: 0x03,
  InitOrFundLiquidityVault: 0x05,

  // Tier 1 (0x10..0x1F): Maker Cancels & Risk Reductions
  CancelOrder: 0x10,
  CancelUpToTick: 0x11,
  ReduceOrderQty: 0x12,

  // Tier 2 (0x20..0x2F): Partial Liquidations, Collar Stops & 4-Tier DCR Resolution
  LiquidatePartialSpan: 0x20,
  SubmitDcrFastTrack: 0x21,
  ChallengeDcrProposal: 0x22,
  FinalizeDcrResolution: 0x23,
  LiquidateCollarStop: 0x24,

  // Tier 3 (0x30..0x3F): Maker Post-Only, pm-AMM LP & Tranched Collar Entry
  PlaceMakerOrder: 0x30,
  ProvidePmAmmLiquidity: 0x31,
  OpenTranchedCollar: 0x32,

  // Tier 4 (0x40..0x4F): Aggressive Hybrid Taker Trades, Batch Cranks, Collateral, Contingent, Simplex Arb, AtomicPairFlow & ManageMicroSlab
  ExecuteHybridTrade: 0x40,
  BatchUpdateMarket: 0x41,
  DepositOrWithdrawMargin: 0x42,
  RedeemResolvedOutcome: 0x43,
  SettleContingentPerp: 0x44,
  ConvertNegRiskSimplex: 0x45,
  AtomicPairFlow: 0x46,
  ManageMicroSlab: 0x47,
} as const;

/** Phase 1 / 2 / 3 Extension Opcodes (Hyper-Simplex, CompactBinarySlab, Governance Timelock, Orphan Sweep, Rent Reclamation). */
export const MeridianV8Opcode = {
  UpdateGlobalConfig: 0x04,
  InitHyperSimplexMarket: 0x06,
  InitCompactBinaryMarket: 0x07,
  ResolveOrEliminateHyperSimplex: 0x08,
  CloseAccountRent: 0x09,
  SweepEvictedOrphans: 0x13,
  CancelCompactSlabOrder: 0x14,
  PlaceCompactSlabOrder: 0x33,
  ManageHyperSimplexLiquidity: 0x34,
  ExecuteHyperSimplexTrade: 0x48,
  RedeemHyperSimplexPosition: 0x49,
  ExecuteCompactSlabTrade: 0x4a,
} as const;

export const MeridianAllOpcode = {
  ...MeridianOpcode,
  ...MeridianV8Opcode,
  ...Stage2Opcode,
  ...StructuredOpcode,
} as const;

/** Gate 5 Invention #6A: Execution modes for Opcode `0x46` (`AtomicPairFlow`). */
export const PAIR_MODE_EXACT_FOK = 0;
export const PAIR_MODE_PROPORTIONAL_FLOW = 1;
export const PAIR_MODE_BILATERAL_FLOW_CROSS = 2;

/** Gate 5 Invention #6A: Bitflags for Opcode `0x46` (`AtomicPairFlow`). */
export const PAIR_FLAG_ENFORCE_NET_LIMIT = 1 << 0;
export const PAIR_FLAG_STOP_ON_MISSING_MAKER = 1 << 1;
export const PAIR_VALID_FLAGS_MASK =
  PAIR_FLAG_ENFORCE_NET_LIMIT | PAIR_FLAG_STOP_ON_MISSING_MAKER;

/** Gate 5 Invention #7 + V6.2: Action discriminators for Opcode `0x47` (`ManageMicroSlab`). */
export const MICRO_ACTION_GRADUATE = 0;
export const MICRO_ACTION_CLAIM_CREATOR_FEES = 1;
export const MICRO_ACTION_RECLAIM_BOND = 2;
export const MICRO_ACTION_CHECKPOINT = 3;
export const MICRO_ACTION_SETTLE_ISOLATED_PNL = 4;
export const MICRO_ACTION_ISO_DELEVERAGE = 5;
export const MICRO_ACTION_TOPUP_BOND = 6;
export { MICRO_ACTION_EMERGENCY_VOID, MICRO_ACTION_RELEASE_FUNDING_CHILD };

export type MeridianOpcodeValue = (typeof MeridianOpcode)[keyof typeof MeridianOpcode];

export function getAcePriorityTier(opcode: number): number {
  return (opcode & 0xff) >> 4;
}

// ============================================================================
// DCR 122-BYTE ATTESTATION & ED25519 `0xFFFF` PRECOMPILE
// ============================================================================

export const DCR_ATTESTATION_DOMAIN = "MERIDIAN_DCR_V1\0";
export const DCR_ATTESTATION_MSG_LEN = 122;
export const RPI_VRF_DOMAIN = "MERIDIAN_RPI_V1\0";
export const RPI_VRF_MSG_LEN = 64;
export const PYTH_LAZER_MAGIC = 0x97a6_27c9;

export interface RpiVrfAttestationPayload {
  marketPubkey: PublicKey | Uint8Array | string; // 32 B
  slot: bigint; // u64 LE
  vrfBatchSeq: bigint; // u64 LE
}

/**
 * Encode the exact 64-byte TEE-VRF Ed25519 message for `0x41 BatchUpdateMarket` (`Invention #3A/#3B`):
 *   `b"MERIDIAN_RPI_V1\0"` (16 B) || `market_pk` (32 B) || `slot_u64_le` (8 B) || `vrf_batch_seq_u64_le` (8 B)
 */
export function encodeRpiVrfAttestationMessage(p: RpiVrfAttestationPayload): Uint8Array {
  const mktBytes = pubkeyToBytes(p.marketPubkey);
  if (mktBytes.length !== 32) {
    throw new Error("marketPubkey must be 32 bytes");
  }
  const buf = new Uint8Array(RPI_VRF_MSG_LEN);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < 16; i += 1) {
    buf[i] = RPI_VRF_DOMAIN.charCodeAt(i);
  }
  buf.set(mktBytes, 16);
  view.setBigUint64(48, p.slot, true);
  view.setBigUint64(56, p.vrfBatchSeq, true);
  return buf;
}

export function decodeRpiVrfAttestationMessage(bytes: Uint8Array): {
  marketPubkey: Uint8Array;
  slot: bigint;
  vrfBatchSeq: bigint;
} {
  if (bytes.byteLength !== RPI_VRF_MSG_LEN) {
    throw new Error(`RpiVrfAttestationMessage must be 64 bytes, got ${bytes.byteLength}`);
  }
  for (let i = 0; i < 16; i += 1) {
    if (bytes[i] !== RPI_VRF_DOMAIN.charCodeAt(i)) {
      throw new Error("Invalid RPI VRF attestation domain prefix");
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    marketPubkey: bytes.slice(16, 48),
    slot: view.getBigUint64(48, true),
    vrfBatchSeq: view.getBigUint64(56, true),
  };
}

export interface DcrAttestationPayload {
  marketPubkey: Uint8Array; // 32 B
  resolutionSpecHash: Uint8Array; // 32 B
  evidenceHash: Uint8Array; // 32 B
  attestationTsS: bigint; // i64
  outcomeBps: 0 | 5000 | 10000;
}

export function encodeDcrAttestationMessage(p: DcrAttestationPayload): Uint8Array {
  if (p.marketPubkey.length !== 32) throw new Error("marketPubkey must be 32 bytes");
  if (p.resolutionSpecHash.length !== 32) throw new Error("resolutionSpecHash must be 32 bytes");
  if (p.evidenceHash.length !== 32) throw new Error("evidenceHash must be 32 bytes");
  if (p.outcomeBps !== 0 && p.outcomeBps !== 5000 && p.outcomeBps !== 10000) {
    throw new Error(`Invalid DCR outcomeBps: ${p.outcomeBps}`);
  }

  const buf = new Uint8Array(DCR_ATTESTATION_MSG_LEN);
  const view = new DataView(buf.buffer);
  for (let i = 0; i < 16; i += 1) {
    buf[i] = DCR_ATTESTATION_DOMAIN.charCodeAt(i);
  }
  buf.set(p.marketPubkey, 0x10);
  buf.set(p.resolutionSpecHash, 0x30);
  buf.set(p.evidenceHash, 0x50);
  view.setBigInt64(0x70, p.attestationTsS, true);
  view.setUint16(0x78, p.outcomeBps, true);
  return buf;
}

export function decodeDcrAttestationMessage(bytes: Uint8Array): DcrAttestationPayload {
  if (bytes.byteLength !== DCR_ATTESTATION_MSG_LEN) {
    throw new Error(`DcrAttestationMessage must be 122 bytes, got ${bytes.byteLength}`);
  }
  for (let i = 0; i < 16; i += 1) {
    if (bytes[i] !== DCR_ATTESTATION_DOMAIN.charCodeAt(i)) {
      throw new Error("Invalid DCR attestation domain prefix");
    }
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const outcomeRaw = view.getUint16(0x78, true);
  if (outcomeRaw !== 0 && outcomeRaw !== 5000 && outcomeRaw !== 10000) {
    throw new Error(`Invalid DCR outcomeBps: ${outcomeRaw}`);
  }
  return {
    marketPubkey: bytes.slice(0x10, 0x30),
    resolutionSpecHash: bytes.slice(0x30, 0x50),
    evidenceHash: bytes.slice(0x50, 0x70),
    attestationTsS: view.getBigInt64(0x70, true),
    outcomeBps: outcomeRaw,
  };
}

export interface Ed25519SigEntry {
  publicKey: Uint8Array; // 32 B
  signature: Uint8Array; // 64 B
  message: Uint8Array;
}

/**
 * Build raw instruction data for Solana's native `Ed25519SigVerify111111111111111111111111111`
 * precompile enforcing `0xFFFF` (`SELF_INSTRUCTION_INDEX`) on all three index fields
 * (`signatureInstructionIndex`, `publicKeyInstructionIndex`, `messageInstructionIndex`).
 * Matches `programs/meridian-program/src/ed25519.rs`.
 */
export function buildEd25519SigVerifyIxData(entries: readonly Ed25519SigEntry[]): Uint8Array {
  if (entries.length === 0 || entries.length > 8) {
    throw new Error(`Ed25519SigVerify supports 1..=8 entries, got ${entries.length}`);
  }
  const n = entries.length;
  const headersLen = 2 + n * 14;
  let totalPayloadLen = 0;
  for (const e of entries) {
    if (e.publicKey.length !== 32) throw new Error("Ed25519 publicKey must be 32 bytes");
    if (e.signature.length !== 64) throw new Error("Ed25519 signature must be 64 bytes");
    totalPayloadLen += 32 + 64 + e.message.length;
  }

  const out = new Uint8Array(headersLen + totalPayloadLen);
  const view = new DataView(out.buffer);
  out[0] = n;
  out[1] = 0;

  let cursor = headersLen;
  for (let i = 0; i < n; i += 1) {
    const entry = entries[i]!;
    const pkOffset = cursor;
    out.set(entry.publicKey, pkOffset);
    cursor += 32;

    const sigOffset = cursor;
    out.set(entry.signature, sigOffset);
    cursor += 64;

    const msgOffset = cursor;
    out.set(entry.message, msgOffset);
    cursor += entry.message.length;

    const hPos = 2 + i * 14;
    view.setUint16(hPos + 0, sigOffset, true);
    view.setUint16(hPos + 2, SELF_INSTRUCTION_INDEX, true);
    view.setUint16(hPos + 4, pkOffset, true);
    view.setUint16(hPos + 6, SELF_INSTRUCTION_INDEX, true);
    view.setUint16(hPos + 8, msgOffset, true);
    view.setUint16(hPos + 10, entry.message.length, true);
    view.setUint16(hPos + 12, SELF_INSTRUCTION_INDEX, true);
  }
  return out;
}

function toMeta(pubkey: PublicKey, isSigner: boolean, isWritable: boolean): AccountMeta {
  return { pubkey, isSigner, isWritable };
}

function toIxBuffer(bytes: Uint8Array): Buffer {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return bytes as unknown as Buffer;
}

export function buildEd25519SigVerifyInstruction(
  entries: readonly Ed25519SigEntry[]
): TransactionInstruction {
  return new TransactionInstruction({
    programId: ED25519_PROGRAM_ID,
    keys: [],
    data: toIxBuffer(buildEd25519SigVerifyIxData(entries)),
  });
}

interface NativeCryptoModule {
  createPrivateKey(key: { key: Uint8Array; format: "der"; type: "pkcs8" }): object;
  createPublicKey(key: object): { export(opts: { format: "der"; type: "spki" }): Uint8Array };
  sign(algorithm: null, data: Uint8Array, key: object): Uint8Array;
  createHash(algorithm: "sha256"): { update(data: Uint8Array): { digest(): Uint8Array } };
}

const ED25519_PKCS8_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

const NATIVE_CRYPTO: NativeCryptoModule | null = (() => {
  try {
    const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } })
      .process;
    const mod = proc?.getBuiltinModule?.("node:crypto") as NativeCryptoModule | undefined;
    return mod && typeof mod.sign === "function" ? mod : null;
  } catch {
    return null;
  }
})();

export function signEd25519(
  message: Uint8Array,
  secretKey32: Uint8Array
): { publicKey: Uint8Array; signature: Uint8Array } {
  const seed = secretKey32.length === 64 ? secretKey32.subarray(0, 32) : secretKey32;
  if (NATIVE_CRYPTO) {
    const pkcs8 = new Uint8Array(48);
    pkcs8.set(ED25519_PKCS8_PREFIX, 0);
    pkcs8.set(seed, 16);
    const privObj = NATIVE_CRYPTO.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
    const publicKey =
      secretKey32.length === 64
        ? secretKey32.slice(32, 64)
        : new Uint8Array(
            NATIVE_CRYPTO.createPublicKey(privObj).export({ format: "der", type: "spki" }).slice(-32)
          );
    const signature = new Uint8Array(NATIVE_CRYPTO.sign(null, message, privObj));
    return { publicKey, signature };
  }
  const publicKey =
    secretKey32.length === 64 ? secretKey32.slice(32, 64) : ed25519.getPublicKey(seed);
  const signature = ed25519.sign(message, seed);
  return { publicKey, signature };
}

export function verifyEd25519(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array
): boolean {
  return ed25519.verify(signature, message, publicKey);
}

export function hashSha256(bytes: Uint8Array): Uint8Array {
  if (NATIVE_CRYPTO) {
    return new Uint8Array(NATIVE_CRYPTO.createHash("sha256").update(bytes).digest());
  }
  return sha256(bytes);
}

/**
 * Encode a Pyth Lazer binary message (`magic = 0x97a627c9`, `14 + 14 * feeds.length` bytes).
 * Matches `programs/meridian-program/src/ed25519.rs::verify_pyth_lazer_ed25519`.
 */
export interface PythLazerFeedInput {
  feedId: number;
  priceMicroUsdc: bigint;
  confBps: number;
}

export function encodePythLazerMessage(params: {
  timestampUs: bigint;
  channel?: number;
  feeds: readonly PythLazerFeedInput[];
}): Uint8Array {
  const feeds = params.feeds;
  if (feeds.length === 0 || feeds.length > 16) {
    throw new Error(`Pyth Lazer feeds count must be 1..=16, got ${feeds.length}`);
  }
  const out = new Uint8Array(14 + feeds.length * 14);
  const view = new DataView(out.buffer);
  view.setUint32(0, PYTH_LAZER_MAGIC, true);
  view.setBigUint64(4, params.timestampUs, true);
  out[12] = params.channel ?? 1;
  out[13] = feeds.length;
  for (let i = 0; i < feeds.length; i += 1) {
    const f = feeds[i]!;
    const pos = 14 + i * 14;
    view.setUint32(pos + 0, f.feedId, true);
    view.setBigUint64(pos + 4, f.priceMicroUsdc, true);
    view.setUint16(pos + 12, f.confBps, true);
  }
  return out;
}

// ============================================================================
// WIRE PAYLOAD ENCODERS FOR ALL 18 OPCODES (`0x00..0x43`)
// ============================================================================

export interface InitGlobalConfigArgs {
  usdcMint: PublicKey | Uint8Array | string;
  jitosolMint: PublicKey | Uint8Array | string;
  jitoStakePool: PublicKey | Uint8Array | string;
  insuranceVault: PublicKey | Uint8Array | string;
  pythLazerStorage: PublicKey | Uint8Array | string;
  dcrCouncilMerkleRoot: Uint8Array; // 32 B
  groupSpotMicroUsdc: [bigint, bigint, bigint];
  groupMaintRadiusBps: [number, number, number];
  groupInitRadiusBps: [number, number, number];
  solLazerFeedId: number;
  solMaintWeightBps: number;
  solInitWeightBps: number;
  jitosolMaintWeightBps: number;
  jitosolInitWeightBps: number;
  teeQuorumThreshold: number;
  bump: number;
  /** Optional 5 TEE enclave signer pubkeys appended at bytes 249..409 */
  teeEnclaveSigners?: ReadonlyArray<PublicKey | Uint8Array | string>;
}

/** Opcode 0x00: InitGlobalConfig (`249 B` or `409 B` with 5 inline TEE signers) */
export function encodeInitGlobalConfigIx(args: InitGlobalConfigArgs): Uint8Array {
  const hasTee = args.teeEnclaveSigners !== undefined && args.teeEnclaveSigners.length === 5;
  const out = new Uint8Array(hasTee ? 1 + 248 + 160 : 1 + 248);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.InitGlobalConfig;

  const p = 1;
  out.set(pubkeyToBytes(args.usdcMint), p + 0);
  out.set(pubkeyToBytes(args.jitosolMint), p + 32);
  out.set(pubkeyToBytes(args.jitoStakePool), p + 64);
  out.set(pubkeyToBytes(args.insuranceVault), p + 96);
  out.set(pubkeyToBytes(args.pythLazerStorage), p + 128);
  if (args.dcrCouncilMerkleRoot.length !== 32) {
    throw new Error("dcrCouncilMerkleRoot must be 32 bytes");
  }
  out.set(args.dcrCouncilMerkleRoot, p + 160);

  for (let i = 0; i < 3; i += 1) {
    view.setBigUint64(p + 192 + i * 8, args.groupSpotMicroUsdc[i]!, true);
    view.setUint16(p + 216 + i * 2, args.groupMaintRadiusBps[i]!, true);
    view.setUint16(p + 222 + i * 2, args.groupInitRadiusBps[i]!, true);
  }
  view.setUint32(p + 228, args.solLazerFeedId, true);
  view.setUint16(p + 232, args.solMaintWeightBps, true);
  view.setUint16(p + 234, args.solInitWeightBps, true);
  view.setUint16(p + 236, args.jitosolMaintWeightBps, true);
  view.setUint16(p + 238, args.jitosolInitWeightBps, true);
  out[p + 240] = args.teeQuorumThreshold;
  out[p + 241] = args.bump;

  if (hasTee && args.teeEnclaveSigners) {
    for (let i = 0; i < 5; i += 1) {
      out.set(pubkeyToBytes(args.teeEnclaveSigners[i]!), p + 248 + i * 32);
    }
  }
  return out;
}

export interface ContingentPerpInitExt {
  eventMarketId: number;
  /** `1 = YES` (`resolved_outcome_bps === 10_000`), `2 = NO` (`resolved_outcome_bps === 0`; `5_000` Void5050 voids both) */
  triggerOutcome: 1 | 2;
  targetPerpMarketId: number;
}

/** Optional 6-byte `Simplex-pm-AMM` extension appended to `0x01` (`103 bytes` wire length) */
export interface SimplexMarketInitExt {
  simplexGroupId: number;
  simplexNOutcomes: number;
  simplexOutcomeIdx: number;
  simplexAnchorMarketId: number;
}

/** Optional 8-byte Rational Market Equation extension appended to `0x01` (`105 B` or `110 B` with contingent) */
export interface MarketEquationInitExt {
  feedBId: number;
  eqOp: number;
  /** Linked Binary event market ID (`EQ_OP_PROB_WEIGHTED`), source perp market ID (`EQ_OP_FUNDING_RATE_EMA`), or spread bias in whole USD (`EQ_OP_SPREAD`) */
  linkedEventMktId: number;
  scaleExp: number;
}

/** Optional 16-byte Permissionless Isolated Micro-Slab extension appended to `0x01` (`113 B` / `119 B` / `121 B` wire, Gate 5 `#7` + V6.2) */
export interface MicroSlabInitExt {
  bondMicroUsdc: bigint;
  creatorSubaccountId?: number;
  /**
   * V6.2 Type 3 (`Simplex + Micro` with `comparisonOp === COMPARE_IN_RANGE (2)`):
   * Exclusive upper strike `K_hi` in micro-USDC (`u48 LE`, max `$281M`) packed into `_pad[0..6]`.
   * Must be omitted or `0n` for all other market types.
   */
  upperStrikeMicroUsdc?: bigint;
}

export interface InitMarketAndSlabArgs {
  marketId: number;
  instrumentKind: number;
  riskGroupId: number;
  resolutionKind: number;
  comparisonOp: number;
  bump: number;
  vaultBump: number;
  slabBump: number;
  /** Optional sub-cent/cent tick size in micro-USDC (encoded in `_pad0` 24-bit LE, e.g. `10_000` for `$0.01`) */
  tickSizeMicroUsdc?: number;
  pythLazerFeedId: number;
  baseTakerFeeBps: number;
  baseMakerRebateBps: number;
  ammFBaseBps: number;
  initMarkProbOrPriceBps: number;
  lotSizeMicroUsdc: bigint;
  expiryTsS: bigint;
  parametricStrikeMicroUsdc: bigint;
  ammInitialLLots: bigint;
  initDEffMicroUsdc: bigint;
  resolutionSpecHash: Uint8Array; // 32 B
  /** Optional 5-byte Kill-Shot #1 Event-Contingent Perpetual extension (`102 B`, or `110 B` with equation; banned with microSlab) */
  contingent?: ContingentPerpInitExt;
  /** Optional 6-byte Invention #2 Simplex-pm-AMM extension (`103 B`, or `119 B` with microSlab) */
  simplex?: SimplexMarketInitExt;
  /** Optional 8-byte Invention #5/#6B Rational Market Equation extension (`105 B`, `110 B` with contingent, or `121 B` with microSlab) */
  equation?: MarketEquationInitExt;
  /** Optional 16-byte Gate 5 #7 + V6.2 Permissionless Micro-Slab extension (`113 B` Types 1/2/6, `119 B` Type 3 Simplex, `121 B` Types 4/5) */
  microSlab?: MicroSlabInitExt;
}

/**
 * Opcode 0x01: InitMarketAndSlab supporting all 8 canonical V6.2 wire lengths:
 * - `97 B` (standard)
 * - `102 B` (+ 5 B `ContingentPerpInitExt`)
 * - `103 B` (+ 6 B `SimplexMarketInitExt`)
 * - `105 B` (+ 8 B `MarketEquationInitExt`, incl. `eqOp === 5` Funding-Rate Perp)
 * - `110 B` (+ 5 B `ContingentPerpInitExt` + 8 B `MarketEquationInitExt`)
 * - `113 B` (+ 16 B `MicroSlabInitExt` — Types 1 Perp, 2 Pyth Binary, 6 Community DCR)
 * - `119 B` (+ 6 B `SimplexMarketInitExt` + 16 B `MicroSlabInitExt` — Type 3 Permissionless Simplex Ranges)
 * - `121 B` (+ 8 B `MarketEquationInitExt` + 16 B `MicroSlabInitExt` — Types 4 Formula Perp & 5 Funding Swap)
 */
export function encodeInitMarketAndSlabIx(args: InitMarketAndSlabArgs): Uint8Array {
  if (args.resolutionSpecHash.length !== 32) {
    throw new Error("resolutionSpecHash must be 32 bytes");
  }
  const hasCont = Boolean(args.contingent);
  const hasSimp = Boolean(args.simplex);
  const hasEq = Boolean(args.equation);
  const hasMicro = Boolean(args.microSlab);
  if (hasSimp && (hasCont || hasEq)) {
    throw new Error(
      "SimplexMarketInitExt cannot be combined with ContingentPerpInitExt or MarketEquationInitExt"
    );
  }
  if (hasMicro && hasCont) {
    throw new Error("MicroSlabInitExt cannot be combined with ContingentPerpInitExt");
  }
  if (hasCont && args.equation?.eqOp === 5) {
    throw new Error(
      "EQ_OP_FUNDING_RATE_EMA (eqOp === 5) cannot be combined with ContingentPerpInitExt"
    );
  }
  const upperStrike = args.microSlab?.upperStrikeMicroUsdc ?? 0n;
  if (upperStrike < 0n || upperStrike > 0xffff_ffff_ffffn) {
    throw new Error(`upperStrikeMicroUsdc out of u48 range: ${upperStrike}`);
  }
  if (upperStrike > 0n && !(hasMicro && hasSimp && args.comparisonOp === COMPARE_IN_RANGE)) {
    throw new Error(
      "MicroSlabInitExt.upperStrikeMicroUsdc is only allowed for Simplex + MicroSlab with COMPARE_IN_RANGE (2)"
    );
  }
  const totalLen = 97 + (hasCont ? 5 : 0) + (hasSimp ? 6 : 0) + (hasEq ? 8 : 0) + (hasMicro ? 16 : 0);
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.InitMarketAndSlab;
  const p = 1;
  view.setUint16(p + 0, args.marketId, true);
  out[p + 2] = args.instrumentKind;
  out[p + 3] = args.riskGroupId;
  out[p + 4] = args.resolutionKind;
  out[p + 5] = args.comparisonOp;
  out[p + 6] = args.bump;
  out[p + 7] = args.vaultBump;
  out[p + 8] = args.slabBump;
  const tickUnit = Math.max(0, Math.floor(args.tickSizeMicroUsdc ?? 0));
  out[p + 9] = tickUnit & 0xff;
  out[p + 10] = (tickUnit >>> 8) & 0xff;
  out[p + 11] = (tickUnit >>> 16) & 0xff;
  view.setUint32(p + 12, args.pythLazerFeedId, true);
  view.setUint16(p + 16, args.baseTakerFeeBps, true);
  view.setInt16(p + 18, args.baseMakerRebateBps, true);
  view.setUint16(p + 20, args.ammFBaseBps, true);
  view.setUint16(p + 22, args.initMarkProbOrPriceBps, true);
  view.setBigUint64(p + 24, args.lotSizeMicroUsdc, true);
  view.setBigInt64(p + 32, args.expiryTsS, true);
  view.setBigUint64(p + 40, args.parametricStrikeMicroUsdc, true);
  view.setBigUint64(p + 48, args.ammInitialLLots, true);
  view.setBigUint64(p + 56, args.initDEffMicroUsdc, true);
  out.set(args.resolutionSpecHash, p + 64);

  let extOff = 97;
  if (args.contingent) {
    view.setUint16(extOff, args.contingent.eventMarketId, true);
    out[extOff + 2] = args.contingent.triggerOutcome;
    view.setUint16(extOff + 3, args.contingent.targetPerpMarketId, true);
    extOff += 5;
  }
  if (args.simplex) {
    view.setUint16(extOff, args.simplex.simplexGroupId, true);
    out[extOff + 2] = args.simplex.simplexNOutcomes & 0xff;
    out[extOff + 3] = args.simplex.simplexOutcomeIdx & 0xff;
    view.setUint16(extOff + 4, args.simplex.simplexAnchorMarketId, true);
    extOff += 6;
  }
  if (args.equation) {
    view.setUint32(extOff, args.equation.feedBId, true);
    out[extOff + 4] = args.equation.eqOp & 0xff;
    view.setUint16(extOff + 5, args.equation.linkedEventMktId, true);
    view.setInt8(extOff + 7, args.equation.scaleExp);
    extOff += 8;
  }
  if (args.microSlab) {
    view.setBigUint64(extOff, args.microSlab.bondMicroUsdc, true);
    view.setUint16(extOff + 8, (args.microSlab.creatorSubaccountId ?? 0) & 0xffff, true);
    // bytes [extOff + 10 .. extOff + 16]: u48 LE upperStrikeMicroUsdc (0 for all non-range types)
    if (upperStrike > 0n) {
      let rem = upperStrike;
      for (let i = 0; i < 6; i += 1) {
        out[extOff + 10 + i] = Number(rem & 0xffn);
        rem >>= 8n;
      }
    }
  }
  return out;
}

/** Opcode 0x02: SyncPythLazerAndJito (`3 bytes` exact) */
export function encodeSyncPythLazerAndJitoIx(args: {
  feedCount: number;
  ed25519IxIdx: number;
}): Uint8Array {
  return Uint8Array.of(
    MeridianOpcode.SyncPythLazerAndJito,
    args.feedCount & 0xff,
    args.ed25519IxIdx & 0xff
  );
}

/** Opcode 0x03: SettleParametricMarket (`2 bytes` exact) */
export function encodeSettleParametricMarketIx(args: {
  ed25519IxIdx: number;
}): Uint8Array {
  return Uint8Array.of(MeridianOpcode.SettleParametricMarket, args.ed25519IxIdx & 0xff);
}

export interface InitOrFundLiquidityVaultArgs {
  vaultKind: number;
  bump: number;
  marketId: number;
  maxSingleMarketCapBps: number;
  maxGroupCapBps: number;
  maxUtilizationBps: number;
  depositAmountMicroUsdc: bigint;
}

/** Opcode 0x05: InitOrFundLiquidityVault (`21 bytes` exact, `[P0-6]`) */
export function encodeInitOrFundLiquidityVaultIx(
  args: InitOrFundLiquidityVaultArgs
): Uint8Array {
  const out = new Uint8Array(21);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.InitOrFundLiquidityVault;
  const p = 1;
  out[p + 0] = args.vaultKind & 0xff;
  out[p + 1] = args.bump & 0xff;
  view.setUint16(p + 2, args.marketId, true);
  view.setUint16(p + 4, args.maxSingleMarketCapBps, true);
  view.setUint16(p + 6, args.maxGroupCapBps, true);
  view.setUint16(p + 8, args.maxUtilizationBps, true);
  out[p + 10] = 0;
  out[p + 11] = 0;
  view.setBigUint64(p + 12, args.depositAmountMicroUsdc, true);
  return out;
}

export interface CancelOrderArgs {
  orderSlotIdx: number;
  orderId: bigint;
}

function writeCancelOrderPayload(view: DataView, offset: number, args: CancelOrderArgs): void {
  view.setUint16(offset, args.orderSlotIdx, true);
  view.setBigUint64(offset + 2, args.orderId, true);
}

/** Opcode 0x10: CancelOrder (`11 bytes` exact) */
export function encodeCancelOrderIx(args: CancelOrderArgs): Uint8Array {
  const out = new Uint8Array(11);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.CancelOrder;
  writeCancelOrderPayload(view, 1, args);
  return out;
}

/** Opcode 0x11: CancelUpToTick (`5 bytes` exact) */
export function encodeCancelUpToTickIx(args: {
  isBid: 0 | 1;
  limitTickBps: number;
  maxCancels: number;
}): Uint8Array {
  const out = new Uint8Array(5);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.CancelUpToTick;
  out[1] = args.isBid;
  view.setUint16(2, args.limitTickBps, true);
  out[4] = args.maxCancels & 0xff;
  return out;
}

/** Opcode 0x12: ReduceOrderQty (`11 bytes` exact) */
export function encodeReduceOrderQtyIx(args: {
  orderSlotIdx: number;
  newQtyLots: bigint;
}): Uint8Array {
  const out = new Uint8Array(11);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ReduceOrderQty;
  view.setUint16(1, args.orderSlotIdx, true);
  view.setBigUint64(3, args.newQtyLots, true);
  return out;
}

/** Opcode 0x20: LiquidatePartialSpan (`10 bytes` exact) */
export function encodeLiquidatePartialSpanIx(args: {
  targetGroup: number;
  maxLots: bigint;
}): Uint8Array {
  const out = new Uint8Array(10);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.LiquidatePartialSpan;
  out[1] = args.targetGroup & 0xff;
  view.setBigUint64(2, args.maxLots, true);
  return out;
}

/** Opcode 0x21: SubmitDcrFastTrack (`36 bytes` exact) */
export function encodeSubmitDcrFastTrackIx(args: {
  outcomeBps: 0 | 5000 | 10000;
  ed25519IxIdx: number;
  evidenceHash: Uint8Array; // 32 B
}): Uint8Array {
  if (args.evidenceHash.length !== 32) {
    throw new Error("evidenceHash must be 32 bytes");
  }
  const out = new Uint8Array(36);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.SubmitDcrFastTrack;
  view.setUint16(1, args.outcomeBps, true);
  out[3] = args.ed25519IxIdx & 0xff;
  out.set(args.evidenceHash, 4);
  return out;
}

/** Opcode 0x22: ChallengeDcrProposal (`3 bytes` exact) */
export function encodeChallengeDcrProposalIx(args: {
  counterOutcomeBps: 0 | 5000 | 10000;
}): Uint8Array {
  const out = new Uint8Array(3);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ChallengeDcrProposal;
  view.setUint16(1, args.counterOutcomeBps, true);
  return out;
}

/** Opcode 0x23: FinalizeDcrResolution (`3 bytes`, or `4 + 32 * proof.length` with Council Merkle proof `[P1-7]`) */
export function encodeFinalizeDcrResolutionIx(args: {
  mode: number;
  ed25519IxIdx: number;
  councilMerkleProof?: readonly Uint8Array[];
}): Uint8Array {
  const proof = args.councilMerkleProof;
  if (proof === undefined) {
    return Uint8Array.of(
      MeridianOpcode.FinalizeDcrResolution,
      args.mode & 0xff,
      args.ed25519IxIdx & 0xff
    );
  }
  if (proof.length > 8) {
    throw new Error(`Council Merkle proof depth exceeds max 8: ${proof.length}`);
  }
  const out = new Uint8Array(4 + proof.length * 32);
  out[0] = MeridianOpcode.FinalizeDcrResolution;
  out[1] = args.mode & 0xff;
  out[2] = args.ed25519IxIdx & 0xff;
  out[3] = proof.length & 0xff;
  for (let i = 0; i < proof.length; i += 1) {
    const sib = proof[i]!;
    if (sib.length !== 32) {
      throw new Error("Each councilMerkleProof sibling must be 32 bytes");
    }
    out.set(sib, 4 + i * 32);
  }
  return out;
}

export interface PlaceMakerOrderArgs {
  side: 0 | 1;
  isNo: 0 | 1;
  priceBps: number;
  qtyLots: bigint;
  clientId: bigint;
  flags: number;
  pegOrTtl: number;
}

function writePlaceMakerPayload(view: DataView, offset: number, args: PlaceMakerOrderArgs): void {
  view.setUint8(offset + 0, args.side);
  view.setUint8(offset + 1, args.isNo);
  view.setUint16(offset + 2, args.priceBps, true);
  view.setBigUint64(offset + 4, args.qtyLots, true);
  view.setBigUint64(offset + 12, args.clientId, true);
  view.setUint8(offset + 20, args.flags);
  view.setInt8(offset + 21, args.pegOrTtl);
}

/** Opcode 0x30: PlaceMakerOrder (`23 bytes` exact) */
export function encodePlaceMakerOrderIx(args: PlaceMakerOrderArgs): Uint8Array {
  const out = new Uint8Array(23);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.PlaceMakerOrder;
  writePlaceMakerPayload(view, 1, args);
  return out;
}

/** Opcode 0x31: ProvidePmAmmLiquidity (`10 bytes` exact) */
export function encodeProvidePmAmmLiquidityIx(args: {
  isDeposit: 0 | 1;
  shareAmount: bigint;
}): Uint8Array {
  const out = new Uint8Array(10);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ProvidePmAmmLiquidity;
  out[1] = args.isDeposit;
  view.setBigUint64(2, args.shareAmount, true);
  return out;
}

/** Opcode 0x32: OpenTranchedCollar (`13 bytes` exact) */
export function encodeOpenTranchedCollarIx(args: {
  lots: bigint;
  floorBps: number;
  limitPriceBps: number;
}): Uint8Array {
  const out = new Uint8Array(13);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.OpenTranchedCollar;
  view.setBigUint64(1, args.lots, true);
  view.setUint16(9, args.floorBps, true);
  view.setUint16(11, args.limitPriceBps, true);
  return out;
}

export interface ExecuteHybridTradeArgs {
  side: 0 | 1;
  isNo: 0 | 1;
  limitPriceBps: number;
  maxLots: bigint;
  tif: number;
  /** Optional `0..=15` taker slot index for `0x41` DFBA multi-trader clearing (encoded in `tif >> 4`) */
  batchTakerSlot?: number;
}

function writeHybridTradePayload(
  view: DataView,
  offset: number,
  args: ExecuteHybridTradeArgs
): void {
  view.setUint8(offset + 0, args.side);
  view.setUint8(offset + 1, args.isNo);
  view.setUint16(offset + 2, args.limitPriceBps, true);
  view.setBigUint64(offset + 4, args.maxLots, true);
  const packedTif =
    args.batchTakerSlot !== undefined
      ? ((args.batchTakerSlot & 0x0f) << 4) | (args.tif & 0x0f)
      : args.tif & 0xff;
  view.setUint8(offset + 12, packedTif);
}

/** Opcode 0x24: LiquidateCollarStop (`11 bytes` exact, Kill-Shot #4) */
export function encodeLiquidateCollarStopIx(args: {
  outcomeSlotIdx: number;
  maxLots: bigint;
}): Uint8Array {
  const out = new Uint8Array(11);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.LiquidateCollarStop;
  out[1] = args.outcomeSlotIdx & 0xff;
  out[2] = 0;
  view.setBigUint64(3, args.maxLots, true);
  return out;
}

/** Opcode 0x44: SettleContingentPerp (`3 bytes` exact, Kill-Shot #1) */
export function encodeSettleContingentPerpIx(args: {
  contingentMarketId: number;
}): Uint8Array {
  const out = new Uint8Array(3);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.SettleContingentPerp;
  view.setUint16(1, args.contingentMarketId, true);
  return out;
}

/** Opcode 0x40: ExecuteHybridTrade (`14 bytes` exact) */
export function encodeExecuteHybridTradeIx(args: ExecuteHybridTradeArgs): Uint8Array {
  const out = new Uint8Array(14);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ExecuteHybridTrade;
  writeHybridTradePayload(view, 1, args);
  return out;
}

/** Opcode 0x45: ConvertNegRiskSimplex (`20 bytes` exact, Invention #2) */
export interface ConvertNegRiskSimplexArgs {
  simplexGroupId: number;
  nOutcomes: number;
  maxQLots: bigint;
  minSurplusMicroUsdc: bigint;
}

export function encodeConvertNegRiskSimplexIx(args: ConvertNegRiskSimplexArgs): Uint8Array {
  const out = new Uint8Array(20);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ConvertNegRiskSimplex;
  view.setUint16(1, args.simplexGroupId, true);
  out[3] = args.nOutcomes & 0xff;
  view.setBigUint64(4, args.maxQLots, true);
  view.setBigUint64(12, args.minSurplusMicroUsdc, true);
  return out;
}

/** Opcode 0x41: BatchUpdateMarket (`4 + 10*nCancels + 22*nPosts + 13*nTakes [+ 1 if vrfIxIdx]` bytes) */
export function encodeBatchUpdateMarketIx(args: {
  cancels?: readonly CancelOrderArgs[];
  posts?: readonly PlaceMakerOrderArgs[];
  takes?: readonly ExecuteHybridTradeArgs[];
  /** Optional 1-byte trailing Ed25519 VRF instruction index enabling TEE-VRF RPI matching + cashback */
  vrfIxIdx?: number;
}): Uint8Array {
  const cancels = args.cancels ?? [];
  const posts = args.posts ?? [];
  const takes = args.takes ?? [];
  const hasVrf = args.vrfIxIdx !== undefined;
  const len = 4 + cancels.length * 10 + posts.length * 22 + takes.length * 13 + (hasVrf ? 1 : 0);
  const out = new Uint8Array(len);
  const view = new DataView(out.buffer);

  out[0] = MeridianOpcode.BatchUpdateMarket;
  out[1] = cancels.length & 0xff;
  out[2] = posts.length & 0xff;
  out[3] = takes.length & 0xff;

  let off = 4;
  for (const c of cancels) {
    writeCancelOrderPayload(view, off, c);
    off += 10;
  }
  for (const p of posts) {
    writePlaceMakerPayload(view, off, p);
    off += 22;
  }
  for (const t of takes) {
    writeHybridTradePayload(view, off, t);
    off += 13;
  }
  if (hasVrf) {
    out[off] = args.vrfIxIdx! & 0xff;
  }
  return out;
}

/** Opcode 0x42: DepositOrWithdrawMargin (`11 bytes`, or `13 bytes` with optional `subaccountId`) */
export function encodeDepositOrWithdrawMarginIx(args: {
  isDeposit: 0 | 1;
  assetId: 0 | 1 | 2;
  amount: bigint;
  subaccountId?: number;
}): Uint8Array {
  const hasSub = args.subaccountId !== undefined && args.subaccountId !== 0;
  const out = new Uint8Array(hasSub ? 13 : 11);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.DepositOrWithdrawMargin;
  out[1] = args.isDeposit;
  out[2] = args.assetId;
  view.setBigUint64(3, args.amount, true);
  if (hasSub) {
    view.setUint16(11, args.subaccountId!, true);
  }
  return out;
}

/** Opcode 0x43: RedeemResolvedOutcome (`3 bytes` exact) */
export function encodeRedeemResolvedOutcomeIx(args: { marketId: number }): Uint8Array {
  const out = new Uint8Array(3);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.RedeemResolvedOutcome;
  view.setUint16(1, args.marketId, true);
  return out;
}

/** Opcode 0x46: `AtomicPairFlow` (`42 B` payload -> `43 B` wire exact, Gate 5 Invention #6A) */
export interface AtomicPairFlowArgs {
  /** `0 = EXACT_FOK`, `1 = PROPORTIONAL_FLOW`, `2 = BILATERAL_FLOW_CROSS` */
  mode: 0 | 1 | 2;
  /** Bitmask: `PAIR_FLAG_ENFORCE_NET_LIMIT (1)` | `PAIR_FLAG_STOP_ON_MISSING_MAKER (2)` */
  flags?: number;
  sideA: 0 | 1;
  isNoA: 0 | 1;
  limitPriceABps: number;
  sideB: 0 | 1;
  isNoB: 0 | 1;
  limitPriceBBps: number;
  ratioA: number;
  ratioB: number;
  minBundles: bigint;
  maxBundles: bigint;
  /** Signed micro-USDC per bundle (must be `0n` when `PAIR_FLAG_ENFORCE_NET_LIMIT` is unset) */
  maxNetDebitPerBundleMicro?: bigint;
}

/** Opcode 0x46: `AtomicPairFlow` (`43 bytes` exact = `1 + 42 B`) */
export function encodeAtomicPairFlowIx(args: AtomicPairFlowArgs): Uint8Array {
  const out = new Uint8Array(43);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.AtomicPairFlow;
  const p = 1;
  out[p + 0x00] = args.mode & 0xff;
  out[p + 0x01] = (args.flags ?? 0) & 0xff;
  out[p + 0x02] = args.sideA & 0xff;
  out[p + 0x03] = args.isNoA & 0xff;
  view.setUint16(p + 0x04, args.limitPriceABps, true);
  out[p + 0x06] = args.sideB & 0xff;
  out[p + 0x07] = args.isNoB & 0xff;
  view.setUint16(p + 0x08, args.limitPriceBBps, true);
  view.setUint32(p + 0x0a, args.ratioA >>> 0, true);
  view.setUint32(p + 0x0e, args.ratioB >>> 0, true);
  view.setBigUint64(p + 0x12, args.minBundles, true);
  view.setBigUint64(p + 0x1a, args.maxBundles, true);
  view.setBigInt64(p + 0x22, args.maxNetDebitPerBundleMicro ?? 0n, true);
  return out;
}

/** Opcode 0x47: `ManageMicroSlab` (`16 B` payload -> `17 B` wire exact, Gate 5 `#7` + V6.2 Actions `0..=8`) */
export interface ManageMicroSlabArgs {
  /** `0=GRADUATE, 1=CLAIM_CREATOR_FEES, 2=RECLAIM_BOND, 3=CHECKPOINT, 4=SETTLE_ISOLATED_PNL, 5=ISO_DELEVERAGE, 6=TOPUP_BOND, 7=EMERGENCY_VOID, 8=RELEASE_FUNDING_CHILD` */
  action: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  amountMicroUsdc?: bigint;
}

/** Opcode 0x47: `ManageMicroSlab` (`17 bytes` exact = `1 + 16 B`) */
export function encodeManageMicroSlabIx(args: ManageMicroSlabArgs): Uint8Array {
  const out = new Uint8Array(17);
  const view = new DataView(out.buffer);
  out[0] = MeridianOpcode.ManageMicroSlab;
  out[1] = args.action & 0xff;
  // bytes [2..9] remain zero-initialized _pad[7]
  view.setBigUint64(9, args.amountMicroUsdc ?? 0n, true);
  return out;
}

// ============================================================================
// `@solana/web3.js` TRANSACTION INSTRUCTION BUILDERS (`processor.rs` parity)
// ============================================================================

export function buildInitGlobalConfigInstruction(
  accounts: {
    admin: PublicKey;
    globalConfig: PublicKey;
    systemProgram?: PublicKey;
  },
  args: InitGlobalConfigArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  return new TransactionInstruction({
    programId,
    keys: [
      toMeta(accounts.admin, true, true),
      toMeta(accounts.globalConfig, false, true),
      toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
    ],
    data: toIxBuffer(encodeInitGlobalConfigIx(args)),
  });
}

export function buildInitMarketAndSlabInstruction(
  accounts: {
    /** Admin authority (standard / equation / simplex) OR permissionless creator signer (`microSlab`) */
    admin: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    usdcVault: PublicKey;
    pythPullPriceAccount?: PublicKey;
    /** Optional linked Binary event `MarketState` for `EQ_OP_PROB_WEIGHTED` equation markets */
    linkedEventMarket?: PublicKey;
    /** Gate 5 `#6B` + V6.2 Type 5: Read-only source perp `MarketState` for `eqOp === 5` funding-rate perps */
    sourceMarket?: PublicKey;
    /** Gate 5 `#6B` + V6.2 Type 5: Writable source perp `OrderbookSlab` for `eqOp === 5` child claim */
    sourceSlab?: PublicKey;
    /** Gate 5 `#7` + V6.2: Writable creator `MarginAccount` (`accounts[5]`) for permissionless micro-slab init */
    creatorMargin?: PublicKey;
    /** V6.2 Types 2/3/6: Writable creator `LpPosition` PDA (mandatory iff `ammInitialLLots > 0n`) */
    creatorLpPosition?: PublicKey;
    /** V6.2 Type 3 (`Simplex` child `outcomeIdx > 0`): Writable Anchor `MarketState` (`accounts[6]`) */
    anchorMarket?: PublicKey;
    /** Gate 5 `#7` + V6.2: Optional trailing read-only `MarketState`s for creator IM health check */
    extraMarkets?: readonly PublicKey[];
    adminUsdcToken?: PublicKey;
    insuranceVault?: PublicKey;
    tokenProgram?: PublicKey;
    /** Optional Devnet SBF auto-init helper accounts appended cleanly as trailing accounts when provided */
    systemProgram?: PublicKey;
    usdcMint?: PublicKey;
  },
  args: InitMarketAndSlabArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys = [
    toMeta(accounts.admin, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.usdcVault, false, true),
  ];
  let tokenProgramPushed = false;
  if (args.microSlab) {
    if (!accounts.creatorMargin) {
      throw new Error("Permissionless MicroSlab 0x01 requires accounts.creatorMargin at index 5");
    }
    keys.push(toMeta(accounts.creatorMargin, false, true));
    const pinnedKeys = new Set<string>([accounts.marketState.toBase58()]);
    // V6.2 Type-specific `[6..]` BEFORE optional `ExtraMarkets[R]` & init helpers (`#213`):
    if (args.simplex) {
      if (args.simplex.simplexOutcomeIdx > 0) {
        if (!accounts.anchorMarket) {
          throw new Error(
            "Permissionless Simplex child 0x01 (outcomeIdx > 0) requires accounts.anchorMarket [W] at index 6"
          );
        }
        keys.push(toMeta(accounts.anchorMarket, false, true));
        pinnedKeys.add(accounts.anchorMarket.toBase58());
      }
      if (args.ammInitialLLots > 0n) {
        if (!accounts.creatorLpPosition) {
          throw new Error(
            "Seeded permissionless Simplex 0x01 (ammInitialLLots > 0) requires accounts.creatorLpPosition [W]"
          );
        }
        keys.push(toMeta(accounts.creatorLpPosition, false, true));
      }
    } else if (args.equation && args.equation.eqOp === 5) {
      const srcMkt = accounts.sourceMarket ?? accounts.linkedEventMarket;
      if (!srcMkt || !accounts.sourceSlab) {
        throw new Error(
          "Permissionless Funding-Rate Swap 0x01 (eqOp === 5) requires accounts.sourceMarket [R] at [6] and accounts.sourceSlab [W] at [7]"
        );
      }
      keys.push(toMeta(srcMkt, false, false), toMeta(accounts.sourceSlab, false, true));
      pinnedKeys.add(srcMkt.toBase58());
    } else if (args.equation && args.equation.eqOp === 4) {
      if (!accounts.linkedEventMarket) {
        throw new Error(
          "Permissionless PROB_WEIGHTED Formula Perp 0x01 (eqOp === 4) requires accounts.linkedEventMarket [R] at [6]"
        );
      }
      keys.push(toMeta(accounts.linkedEventMarket, false, false));
      pinnedKeys.add(accounts.linkedEventMarket.toBase58());
    } else if (args.instrumentKind === 1 && args.ammInitialLLots > 0n) {
      if (!accounts.creatorLpPosition) {
        throw new Error(
          "Seeded permissionless Binary/DCR 0x01 (ammInitialLLots > 0) requires accounts.creatorLpPosition [W] at [6]"
        );
      }
      keys.push(toMeta(accounts.creatorLpPosition, false, true));
    }
    for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
      const b58 = em.toBase58();
      if (!pinnedKeys.has(b58)) {
        pinnedKeys.add(b58);
        keys.push(toMeta(em, false, false));
      }
    }
  } else if (args.equation && args.equation.eqOp === 5) {
    const srcMkt = accounts.sourceMarket ?? accounts.linkedEventMarket;
    if (!srcMkt || !accounts.sourceSlab) {
      throw new Error(
        "Funding-rate perp 0x01 (eqOp === 5) requires accounts.sourceMarket [5] and accounts.sourceSlab [6]"
      );
    }
    keys.push(toMeta(srcMkt, false, false), toMeta(accounts.sourceSlab, false, true));
    if (accounts.adminUsdcToken && accounts.insuranceVault) {
      keys.push(
        toMeta(accounts.adminUsdcToken, false, true),
        toMeta(accounts.insuranceVault, false, true),
        toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
      );
      tokenProgramPushed = true;
    }
  } else {
    if (accounts.pythPullPriceAccount) {
      keys.push(toMeta(accounts.pythPullPriceAccount, false, false));
    }
    if (accounts.linkedEventMarket) {
      keys.push(toMeta(accounts.linkedEventMarket, false, false));
    }
    if (accounts.adminUsdcToken && accounts.insuranceVault) {
      keys.push(
        toMeta(accounts.adminUsdcToken, false, true),
        toMeta(accounts.insuranceVault, false, true),
        toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
      );
      tokenProgramPushed = true;
    }
  }
  if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  if (accounts.usdcMint) {
    keys.push(toMeta(accounts.usdcMint, false, false));
  }
  if (accounts.tokenProgram && !tokenProgramPushed) {
    keys.push(toMeta(accounts.tokenProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitMarketAndSlabIx(args)),
  });
}

export function buildInitOrFundLiquidityVaultInstruction(
  accounts: {
    adminOrFunder: PublicKey;
    globalConfig: PublicKey;
    liquidityVault: PublicKey;
    funderUsdcToken?: PublicKey;
    insuranceVault?: PublicKey;
    tokenProgram?: PublicKey;
    /** Optional SystemProgram appended as trailing account for Devnet SBF PDA auto-allocation */
    systemProgram?: PublicKey;
  },
  args: InitOrFundLiquidityVaultArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.adminOrFunder, true, Boolean(accounts.systemProgram)),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.liquidityVault, false, true),
  ];
  if (accounts.funderUsdcToken && accounts.insuranceVault) {
    keys.push(
      toMeta(accounts.funderUsdcToken, false, true),
      toMeta(accounts.insuranceVault, false, true),
      toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
    );
  }
  if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitOrFundLiquidityVaultIx(args)),
  });
}

export function buildSyncPythLazerAndJitoInstruction(
  accounts: {
    keeper: PublicKey;
    globalConfig: PublicKey;
    sysvarInstructions?: PublicKey;
    lazerStorage?: PublicKey;
    jitoStakePool: PublicKey;
    marketUpdates: ReadonlyArray<{ marketState: PublicKey; orderbookSlab?: PublicKey }>;
    /** Optional trailing read-only `MarketState` accounts (e.g. linked Binary event markets for `EQ_OP_PROB_WEIGHTED`) */
    extraMarkets?: readonly PublicKey[];
  },
  args: { feedCount: number; ed25519IxIdx: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.keeper, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false),
    toMeta(accounts.lazerStorage ?? PYTH_LAZER_STORAGE_ID, false, false),
    toMeta(accounts.jitoStakePool, false, false),
  ];
  const seenMarkets = new Set<string>();
  for (const m of accounts.marketUpdates) {
    seenMarkets.add(m.marketState.toBase58());
    keys.push(toMeta(m.marketState, false, true));
    if (m.orderbookSlab) {
      keys.push(toMeta(m.orderbookSlab, false, true));
    }
  }
  for (const em of accounts.extraMarkets ?? []) {
    const k = em.toBase58();
    if (!seenMarkets.has(k)) {
      seenMarkets.add(k);
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeSyncPythLazerAndJitoIx(args)),
  });
}

export function buildSettleParametricMarketInstruction(
  accounts: {
    keeper: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    sysvarInstructions?: PublicKey;
    lazerStorage?: PublicKey;
    /** Writable Simplex anchor `MarketState` (`accounts[5]`, required when `simplex.enabled && outcomeIdx > 0`, `[G3.8c-P1-1]` + V6.2). */
    simplexAnchorMarket?: PublicKey;
    /** Alias for `simplexAnchorMarket`. */
    anchorMarket?: PublicKey;
  },
  args: { ed25519IxIdx: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.keeper, true, false),
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false),
    toMeta(accounts.lazerStorage ?? PYTH_LAZER_STORAGE_ID, false, false),
  ];
  const anchorPk = accounts.simplexAnchorMarket ?? accounts.anchorMarket;
  if (anchorPk && !anchorPk.equals(accounts.marketState)) {
    keys.push(toMeta(anchorPk, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeSettleParametricMarketIx(args)),
  });
}

export function buildCancelOrderInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    marginAccount: PublicKey;
    globalConfig?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: CancelOrderArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, false));
  }
  const seenCancelExtra = new Set<string>([accounts.marketState.toBase58()]);
  if (accounts.globalConfig) {
    seenCancelExtra.add(accounts.globalConfig.toBase58());
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    const keyStr = em.toBase58();
    if (!seenCancelExtra.has(keyStr)) {
      seenCancelExtra.add(keyStr);
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCancelOrderIx(args)),
  });
}

export function buildCancelUpToTickInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    marginAccount: PublicKey;
    globalConfig?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: { isBid: 0 | 1; limitTickBps: number; maxCancels: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, false));
  }
  const seenCutExtra = new Set<string>([accounts.marketState.toBase58()]);
  if (accounts.globalConfig) {
    seenCutExtra.add(accounts.globalConfig.toBase58());
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    const keyStr = em.toBase58();
    if (!seenCutExtra.has(keyStr)) {
      seenCutExtra.add(keyStr);
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCancelUpToTickIx(args)),
  });
}

export function buildReduceOrderQtyInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    marginAccount: PublicKey;
    globalConfig?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: { orderSlotIdx: number; newQtyLots: bigint },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, false));
  }
  const seenRedExtra = new Set<string>([accounts.marketState.toBase58()]);
  if (accounts.globalConfig) {
    seenRedExtra.add(accounts.globalConfig.toBase58());
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    const keyStr = em.toBase58();
    if (!seenRedExtra.has(keyStr)) {
      seenRedExtra.add(keyStr);
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeReduceOrderQtyIx(args)),
  });
}

export function buildLiquidatePartialSpanInstruction(
  accounts: {
    liquidator: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    liquidateeMargin: PublicKey;
    liquidatorMargin: PublicKey;
    /** Omit for Gate 5 `#7` Micro-Slab `0x20` layout (NO MLP vault; trailing `extraMarkets` start at index `6`!). */
    backstopMlpVault?: PublicKey;
    juniorTailVault?: PublicKey;
    extraMarkets?: readonly PublicKey[];
    /** Trailing Stage 2 `[CollateralExt(W), sourceState(R), ...]` accounts for pledged collateral evaluation/sync. */
    collateralExtAccounts?: readonly PublicKey[];
  },
  args: { targetGroup: number; maxLots: bigint },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys = [
    toMeta(accounts.liquidator, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.liquidateeMargin, false, true),
    toMeta(accounts.liquidatorMargin, false, true),
  ];
  if (accounts.backstopMlpVault) {
    keys.push(toMeta(accounts.backstopMlpVault, false, true));
    if (accounts.juniorTailVault) {
      keys.push(toMeta(accounts.juniorTailVault, false, true));
    }
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  const collList = accounts.collateralExtAccounts ?? [];
  for (let i = 0; i < collList.length; i += 1) {
    keys.push(toMeta(collList[i]!, false, i % 2 === 0));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeLiquidatePartialSpanIx(args)),
  });
}

export function buildSubmitDcrFastTrackInstruction(
  accounts: {
    proposer: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    proposerMarginOrUsdc: PublicKey;
    marketUsdcVault: PublicKey;
    sysvarInstructions?: PublicKey;
    tokenProgram?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: { outcomeBps: 0 | 5000 | 10000; ed25519IxIdx: number; evidenceHash: Uint8Array },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys = [
    toMeta(accounts.proposer, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.proposerMarginOrUsdc, false, true),
    toMeta(accounts.marketUsdcVault, false, true),
    toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false),
  ];
  if (accounts.tokenProgram) {
    keys.push(toMeta(accounts.tokenProgram, false, false));
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeSubmitDcrFastTrackIx(args)),
  });
}

export function buildChallengeDcrProposalInstruction(
  accounts: {
    challenger: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    challengerMarginOrUsdc: PublicKey;
    marketUsdcVault: PublicKey;
    tokenProgram?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: { counterOutcomeBps: 0 | 5000 | 10000 },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys = [
    toMeta(accounts.challenger, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.challengerMarginOrUsdc, false, true),
    toMeta(accounts.marketUsdcVault, false, true),
  ];
  if (accounts.tokenProgram) {
    keys.push(toMeta(accounts.tokenProgram, false, false));
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeChallengeDcrProposalIx(args)),
  });
}

export function buildFinalizeDcrResolutionInstruction(
  accounts: {
    caller: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    marketUsdcVault: PublicKey;
    winnerMarginOrUsdc: PublicKey;
    insuranceVault?: PublicKey;
    sysvarInstructions?: PublicKey;
    tokenProgram?: PublicKey;
    /** Writable Simplex anchor `MarketState` (required when `simplex.enabled && outcomeIdx > 0`, `[G3.8c-P1-1]`). */
    simplexAnchorMarket?: PublicKey;
    /** Optional writable `OrderbookSlab` for isolated micro-slab markets. */
    orderbookSlab?: PublicKey;
  },
  args: { mode: number; ed25519IxIdx: number; councilMerkleProof?: readonly Uint8Array[] },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys = [
    toMeta(accounts.caller, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.marketUsdcVault, false, true),
    toMeta(accounts.winnerMarginOrUsdc, false, true),
  ];
  if (accounts.insuranceVault && accounts.sysvarInstructions && accounts.tokenProgram) {
    keys.push(
      toMeta(accounts.insuranceVault, false, true),
      toMeta(accounts.sysvarInstructions, false, false),
      toMeta(accounts.tokenProgram, false, false)
    );
  } else if (accounts.sysvarInstructions) {
    keys.push(toMeta(accounts.sysvarInstructions, false, false));
  }
  if (accounts.simplexAnchorMarket && !accounts.simplexAnchorMarket.equals(accounts.marketState)) {
    keys.push(toMeta(accounts.simplexAnchorMarket, false, true));
  }
  if (accounts.orderbookSlab) {
    keys.push(toMeta(accounts.orderbookSlab, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeFinalizeDcrResolutionIx(args)),
  });
}

export function buildPlaceMakerOrderInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    marginAccount: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: PlaceMakerOrderArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, false),
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodePlaceMakerOrderIx(args)),
  });
}

export function buildProvidePmAmmLiquidityInstruction(
  accounts: {
    lpOwner: PublicKey;
    marketState: PublicKey;
    marginAccount: PublicKey;
    lpPosition: PublicKey;
    globalConfig?: PublicKey;
    extraMarkets?: readonly PublicKey[];
    /** Optional SystemProgram appended as trailing account for Devnet SBF LpPosition PDA auto-allocation */
    systemProgram?: PublicKey;
  },
  args: { isDeposit: 0 | 1; shareAmount: bigint },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.lpOwner, true, Boolean(accounts.systemProgram)),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.marginAccount, false, true),
    toMeta(accounts.lpPosition, false, true),
  ];
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, true));
    for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
      if (!em.equals(accounts.marketState)) {
        keys.push(toMeta(em, false, false));
      }
    }
  }
  if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeProvidePmAmmLiquidityIx(args)),
  });
}

export function buildOpenTranchedCollarInstruction(
  accounts: {
    trader: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    traderMargin: PublicKey;
    juniorTailVault: PublicKey;
    makerMargins?: readonly PublicKey[];
    extraMarkets?: readonly PublicKey[];
  },
  args: { lots: bigint; floorBps: number; limitPriceBps: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.trader, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.traderMargin, false, true),
    toMeta(accounts.juniorTailVault, false, true),
  ];
  for (const m of (accounts.makerMargins ?? []).slice(0, 16)) {
    if (!m.equals(accounts.traderMargin)) {
      keys.push(toMeta(m, false, true));
    }
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeOpenTranchedCollarIx(args)),
  });
}

export function buildExecuteHybridTradeInstruction(
  accounts: {
    takerOrDelegate: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    takerMargin: PublicKey;
    makerMargins?: readonly PublicKey[];
    extraMarkets?: readonly PublicKey[];
  },
  args: ExecuteHybridTradeArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.takerOrDelegate, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.takerMargin, false, true),
  ];
  const makers = accounts.makerMargins ?? [];
  for (const m of makers.slice(0, 16)) {
    if (!m.equals(accounts.takerMargin)) {
      keys.push(toMeta(m, false, true));
    }
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeExecuteHybridTradeIx(args)),
  });
}

export function buildBatchUpdateMarketInstruction(
  accounts: {
    submitter: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    primaryMargin: PublicKey;
    makerMargins?: readonly PublicKey[];
    extraMarkets?: readonly PublicKey[];
    /** Optional `SysvarInstructions` account required when `args.vrfIxIdx !== undefined` */
    sysvarInstructions?: PublicKey;
    /** Optional additional co-signer pubkeys authorizing extra `makerMargins` taker slots or TEE VRF */
    coSigners?: readonly PublicKey[];
  },
  args: {
    cancels?: readonly CancelOrderArgs[];
    posts?: readonly PlaceMakerOrderArgs[];
    takes?: readonly ExecuteHybridTradeArgs[];
    vrfIxIdx?: number;
  },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.submitter, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
    toMeta(accounts.primaryMargin, false, true),
  ];
  for (const m of (accounts.makerMargins ?? []).slice(0, 16)) {
    if (!m.equals(accounts.primaryMargin)) {
      keys.push(toMeta(m, false, true));
    }
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  if (args.vrfIxIdx !== undefined || accounts.sysvarInstructions) {
    keys.push(toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false));
  }
  for (const cs of accounts.coSigners ?? []) {
    if (!cs.equals(accounts.submitter)) {
      keys.push(toMeta(cs, true, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeBatchUpdateMarketIx(args)),
  });
}

export const buildBatchUpdateMarketIx = buildBatchUpdateMarketInstruction;

export function buildDepositOrWithdrawMarginInstruction(
  accounts: {
    owner: PublicKey;
    globalConfig: PublicKey;
    marginAccount: PublicKey;
    userTokenAccount?: PublicKey;
    vaultTokenAccount?: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    extraMarkets?: readonly PublicKey[];
    /** Trailing Stage 2 `[CollateralExt(W), sourceState(R)]` accounts when `MarginAccount` has active pledge. */
    collateralExtAccounts?: readonly PublicKey[];
  },
  args: { isDeposit: 0 | 1; assetId: 0 | 1 | 2; amount: bigint; subaccountId?: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const isSolWithCustody =
    args.assetId === 1 && Boolean(accounts.userTokenAccount && accounts.vaultTokenAccount);
  const hasTrailingSystemProgram =
    Boolean(accounts.systemProgram) && !isSolWithCustody;
  const ownerWritable =
    isSolWithCustody || Boolean(hasTrailingSystemProgram && args.isDeposit === 1);
  const keys: AccountMeta[] = [
    toMeta(accounts.owner, true, ownerWritable),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.userTokenAccount && accounts.vaultTokenAccount) {
    keys.push(
      toMeta(accounts.userTokenAccount, args.assetId === 1, true),
      toMeta(accounts.vaultTokenAccount, false, true)
    );
    if (args.assetId === 1) {
      keys.push(toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false));
    } else {
      keys.push(toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false));
    }
    for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
      keys.push(toMeta(em, false, false));
    }
  } else {
    for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
      keys.push(toMeta(em, false, false));
    }
  }
  const collList = accounts.collateralExtAccounts ?? [];
  for (let i = 0; i < collList.length; i += 1) {
    keys.push(toMeta(collList[i]!, false, i % 2 === 0));
  }
  if (hasTrailingSystemProgram && accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeDepositOrWithdrawMarginIx(args)),
  });
}

export function buildRedeemResolvedOutcomeInstruction(
  accounts: {
    owner: PublicKey;
    marketState: PublicKey;
    marginAccount: PublicKey;
    juniorTailVault?: PublicKey;
    globalConfig?: PublicKey;
  },
  args: { marketId: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.owner, true, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.juniorTailVault) {
    keys.push(toMeta(accounts.juniorTailVault, false, true));
  }
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeRedeemResolvedOutcomeIx(args)),
  });
}

/** Opcode 0x24: LiquidateCollarStop (`Kill-Shot #4`) */
export function buildLiquidateCollarStopInstruction(
  accounts: {
    keeper: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    liquidateeMargin: PublicKey;
    keeperMargin: PublicKey;
    juniorTailVault: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: { outcomeSlotIdx: number; maxLots: bigint },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.keeper, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.liquidateeMargin, false, true),
    toMeta(accounts.keeperMargin, false, true),
    toMeta(accounts.juniorTailVault, false, true),
  ];
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    if (!em.equals(accounts.marketState)) {
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeLiquidateCollarStopIx(args)),
  });
}

/** Opcode 0x44: SettleContingentPerp (`Kill-Shot #1`) */
export function buildSettleContingentPerpInstruction(
  accounts: {
    caller: PublicKey;
    contingentMarketState: PublicKey;
    eventMarketState: PublicKey;
    traderMargin: PublicKey;
    targetPerpMarketState?: PublicKey;
    contingentOrderbookSlab?: PublicKey;
    globalConfig?: PublicKey;
  },
  args: { contingentMarketId: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.caller, true, false),
    toMeta(accounts.contingentMarketState, false, true),
    toMeta(accounts.eventMarketState, false, false),
    toMeta(accounts.traderMargin, false, true),
  ];
  if (accounts.targetPerpMarketState) {
    keys.push(toMeta(accounts.targetPerpMarketState, false, true));
  }
  if (accounts.contingentOrderbookSlab) {
    keys.push(toMeta(accounts.contingentOrderbookSlab, false, true));
  }
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeSettleContingentPerpIx(args)),
  });
}

/**
 * Opcode 0x45: `ConvertNegRiskSimplex` (`Invention #2` — Exact Complete-Set Simplex-pm-AMM Rebalancer)
 * Accounts: `[keeper_signer, global_config, keeper_margin, market_0..market_{N-1}, ...optional extraMarkets[R]]` (`N in 2..=8`).
 */
export function buildConvertNegRiskSimplexInstruction(
  accounts: {
    keeper: PublicKey;
    globalConfig: PublicKey;
    keeperMargin: PublicKey;
    marketStates: readonly PublicKey[];
    /** Optional trailing read-only `MarketState` accounts (`[G5-P1-5]`) proving graduated micro-slab status. */
    extraMarkets?: readonly PublicKey[];
  },
  args: ConvertNegRiskSimplexArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  if (accounts.marketStates.length < 2 || accounts.marketStates.length > 8) {
    throw new Error(
      `ConvertNegRiskSimplex requires 2..=8 marketStates, got ${accounts.marketStates.length}`
    );
  }
  const keys: AccountMeta[] = [
    toMeta(accounts.keeper, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.keeperMargin, false, true),
  ];
  const seenMkts = new Set<string>();
  for (const m of accounts.marketStates) {
    seenMkts.add(m.toBase58());
    keys.push(toMeta(m, false, true));
  }
  let extraAdded = 0;
  for (const em of accounts.extraMarkets ?? []) {
    if (extraAdded >= 12) break;
    const b58 = em.toBase58();
    if (!seenMkts.has(b58)) {
      seenMkts.add(b58);
      keys.push(toMeta(em, false, false));
      extraAdded += 1;
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeConvertNegRiskSimplexIx(args)),
  });
}

export const buildConvertNegRiskSimplexIx = buildConvertNegRiskSimplexInstruction;

/**
 * Opcode 0x46: `AtomicPairFlow` (`Gate 5 Invention #6A`, `43 B` wire = `1 + 42 B`).
 * Accounts: `[0: TakerOrDelegate[S], 1: GlobalConfig[W], 2: MarketA[W], 3: SlabA[W],
 *            4: MarketB[W], 5: SlabB[W], 6: TakerMargin[W],
 *            7..: MakerMargins[W] (<=6) | ExtraMarkets[R] (<=4) | optional Mode-2 CounterpartySigner[S]]`.
 */
export function buildAtomicPairFlowInstruction(
  accounts: {
    takerOrDelegate: PublicKey;
    globalConfig: PublicKey;
    marketA: PublicKey;
    slabA: PublicKey;
    marketB: PublicKey;
    slabB: PublicKey;
    takerMargin: PublicKey;
    makerMargins?: readonly PublicKey[];
    extraMarkets?: readonly PublicKey[];
    /** Optional co-signer pubkey for Mode 2 (`PAIR_MODE_BILATERAL_FLOW_CROSS`) */
    counterpartySigner?: PublicKey;
  },
  args: AtomicPairFlowArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.takerOrDelegate, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketA, false, true),
    toMeta(accounts.slabA, false, true),
    toMeta(accounts.marketB, false, true),
    toMeta(accounts.slabB, false, true),
    toMeta(accounts.takerMargin, false, true),
  ];
  const seenMakers = new Set<string>([accounts.takerMargin.toBase58()]);
  let addedMakers = 0;
  for (const m of accounts.makerMargins ?? []) {
    if (addedMakers >= 6) break;
    const b58 = m.toBase58();
    if (!seenMakers.has(b58)) {
      seenMakers.add(b58);
      keys.push(toMeta(m, false, true));
      addedMakers += 1;
    }
  }
  const seenExtra = new Set<string>([
    accounts.marketA.toBase58(),
    accounts.marketB.toBase58(),
  ]);
  let addedExtra = 0;
  for (const em of accounts.extraMarkets ?? []) {
    if (addedExtra >= 8) break;
    const b58 = em.toBase58();
    if (!seenExtra.has(b58)) {
      seenExtra.add(b58);
      keys.push(toMeta(em, false, false));
      addedExtra += 1;
    }
  }
  if (accounts.counterpartySigner && !accounts.counterpartySigner.equals(accounts.takerOrDelegate)) {
    keys.push(toMeta(accounts.counterpartySigner, true, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeAtomicPairFlowIx(args)),
  });
}

export const buildAtomicPairFlowIx = buildAtomicPairFlowInstruction;

/**
 * Opcode 0x47: `ManageMicroSlab` (`Gate 5 #7` + V6.2, `17 B` wire = `1 + 16 B`, Actions `0..=8`).
 * Accounts (`#218 §6`):
 * - Base `[0..3]`: `[0] Signer[S], [1] GlobalConfig[W], [2] MarketState[W], [3] OrderbookSlab[W]`
 * - Action 2 (`RECLAIM_BOND`): `[4] primaryMargin[W]`, optional `[5] sourceSlab[W]` (pre-grad Type 5 Funding Swap)
 * - Action 7 (`EMERGENCY_VOID`): optional `anchorMarket[W]` (Simplex child legs `idx > 0`), optional `primaryMargin[W]` / `victimMargin[W]` (margin custody), optional `splVoidRefundAccounts` (`[marketUsdcVault[W], tokenProgram[R], proposerUsdcAta?[W], challengerUsdcAta?[W]]` for SPL vault custody)
 * - Action 8 (`RELEASE_FUNDING_CHILD`): `[4] sourceSlab[W]`
 * - Actions 0/1/3/4/5/6: optional `primaryMargin[W]`, `victimMargin[W]` (Action 5), `linkedEventMarket[R]` (Action 0), `extraMarkets[R]`
 */
export function buildManageMicroSlabInstruction(
  accounts: {
    signer: PublicKey;
    globalConfig: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    /** Optional creator/trader/underwater `MarginAccount` (Actions 1, 2, 4, 5, 6, 7 margin-custody) */
    primaryMargin?: PublicKey;
    /** Optional opposite-side profitable `MarginAccount` for Action 5 (`MICRO_ACTION_ISO_DELEVERAGE`) or challenger margin refund on Action 7 */
    victimMargin?: PublicKey;
    /** V6.2 Type 5 Funding Swap writable `SourceSlab` (`[5]` on Action 2, `[4]` on Action 8) */
    sourceSlab?: PublicKey;
    /** V6.2 Type 3 Simplex writable `AnchorMarketState` (`[4]` on Action 7 for child legs `idx > 0`) */
    anchorMarket?: PublicKey;
    /** Optional SPL vault DCR bond refund accounts for Action 7 (`MICRO_ACTION_EMERGENCY_VOID`) when `bond_in_margin == 2` (`BOND_CUSTODY_SPL_VAULT`). */
    splVoidRefundAccounts?: {
      marketUsdcVault: PublicKey;
      tokenProgram?: PublicKey;
      proposerUsdcAta?: PublicKey;
      challengerUsdcAta?: PublicKey;
    };
    /** V6.2 Type 4 `PROB_WEIGHTED` read-only `LinkedEventMarket` for Action 0 graduation verification */
    linkedEventMarket?: PublicKey;
    extraMarkets?: readonly PublicKey[];
  },
  args: ManageMicroSlabArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.signer, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
  ];

  if (args.action === MICRO_ACTION_RELEASE_FUNDING_CHILD) {
    if (!accounts.sourceSlab) {
      throw new Error(
        "ManageMicroSlab Action 8 (RELEASE_FUNDING_CHILD) requires accounts.sourceSlab [W] at index 4"
      );
    }
    keys.push(toMeta(accounts.sourceSlab, false, true));
    return new TransactionInstruction({
      programId,
      keys,
      data: toIxBuffer(encodeManageMicroSlabIx(args)),
    });
  }

  if (args.action === MICRO_ACTION_EMERGENCY_VOID) {
    if (accounts.anchorMarket && !accounts.anchorMarket.equals(accounts.marketState)) {
      keys.push(toMeta(accounts.anchorMarket, false, true));
    }
    // P1-6 fix: include optional proposer/challenger margin PDAs for DCR bond refunds on emergency void
    if (accounts.primaryMargin) {
      keys.push(toMeta(accounts.primaryMargin, false, true));
    }
    if (accounts.victimMargin && (!accounts.primaryMargin || !accounts.victimMargin.equals(accounts.primaryMargin))) {
      keys.push(toMeta(accounts.victimMargin, false, true));
    }
    // Adv P1-6 / For P1-1: append SPL vault bond refund accounts when `bond_in_margin == BOND_CUSTODY_SPL_VAULT (2)`
    if (accounts.splVoidRefundAccounts) {
      const spl = accounts.splVoidRefundAccounts;
      keys.push(
        toMeta(spl.marketUsdcVault, false, true),
        toMeta(spl.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
      );
      if (spl.proposerUsdcAta) {
        keys.push(toMeta(spl.proposerUsdcAta, false, true));
      }
      if (
        spl.challengerUsdcAta &&
        (!spl.proposerUsdcAta || !spl.challengerUsdcAta.equals(spl.proposerUsdcAta))
      ) {
        keys.push(toMeta(spl.challengerUsdcAta, false, true));
      }
    }
    return new TransactionInstruction({
      programId,
      keys,
      data: toIxBuffer(encodeManageMicroSlabIx(args)),
    });
  }

  if (accounts.primaryMargin) {
    keys.push(toMeta(accounts.primaryMargin, false, true));
  }
  if (args.action === MICRO_ACTION_RECLAIM_BOND && accounts.sourceSlab) {
    keys.push(toMeta(accounts.sourceSlab, false, true));
  }
  if (accounts.victimMargin) {
    if (accounts.primaryMargin && accounts.victimMargin.equals(accounts.primaryMargin)) {
      throw new Error("ManageMicroSlab victimMargin must not alias primaryMargin");
    }
    keys.push(toMeta(accounts.victimMargin, false, true));
  }
  const seenExtra = new Set<string>([accounts.marketState.toBase58()]);
  if (accounts.linkedEventMarket && !seenExtra.has(accounts.linkedEventMarket.toBase58())) {
    seenExtra.add(accounts.linkedEventMarket.toBase58());
    keys.push(toMeta(accounts.linkedEventMarket, false, false));
  }
  for (const em of (accounts.extraMarkets ?? []).slice(0, 12)) {
    const b58 = em.toBase58();
    if (!seenExtra.has(b58)) {
      seenExtra.add(b58);
      keys.push(toMeta(em, false, false));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeManageMicroSlabIx(args)),
  });
}

export const buildManageMicroSlabIx = buildManageMicroSlabInstruction;

// ============================================================================
// PHASE 1 / 2 / 3 WIRE ENCODERS & BUILDERS (`0x04`, `0x05+Ext`, `0x06..0x09`,
// `0x13..0x14`, `0x33..0x34`, `0x48..0x4A`, & `MERIDIAN_RPI_V2`)
// ============================================================================

export const RPI_VRF_V2_DOMAIN = "MERIDIAN_RPI_V2\0";
export const RPI_VRF_V2_MSG_LEN = 96;

/**
 * Phase 3 (`P1-1`): Encode the 96-byte V2 TEE-VRF Ed25519 attestation binding `sha256(batchPayload)`:
 * `b"MERIDIAN_RPI_V2\0"` (16 B) || `market_pk` (32 B) || `slot_u64_le` (8 B) || `vrf_batch_seq_u64_le` (8 B) || `payload_hash` (32 B)
 */
export function encodeRpiVrfAttestationMessageV2(p: {
  marketPubkey: PublicKey | Uint8Array | string;
  slot: bigint;
  vrfBatchSeq: bigint;
  batchPayload: Uint8Array;
}): Uint8Array {
  const mktBytes = pubkeyToBytes(p.marketPubkey);
  if (mktBytes.length !== 32) throw new Error("marketPubkey must be 32 bytes");
  const out = new Uint8Array(RPI_VRF_V2_MSG_LEN);
  const view = new DataView(out.buffer);
  out.set(new TextEncoder().encode(RPI_VRF_V2_DOMAIN), 0);
  out.set(mktBytes, 16);
  view.setBigUint64(48, p.slot, true);
  view.setBigUint64(56, p.vrfBatchSeq, true);
  out.set(sha256(p.batchPayload), 64);
  return out;
}

export interface UpdateGlobalConfigArgs {
  action: number;
  slotIdx?: number;
  u8Arg?: number;
  timelockBump?: number;
  amountOrDelay?: bigint;
  pubkeyArg?: PublicKey | Uint8Array | string;
  /** Semantic alias for `u8Arg` when `action === GOV_ACTION_SET_BAM_ACE_CONFIG (10)`. */
  bamAceTierFlags?: number;
  /** Semantic alias for `slotIdx` when `action === GOV_ACTION_SET_BAM_ACE_CONFIG (10)` (`0..=10`). */
  bamAceMakerRebateBoostBps?: number;
  /** Semantic alias for `amountOrDelay` when `action === GOV_ACTION_SET_BAM_ACE_CONFIG (10)` (`u16` in thousands of lamports). */
  bamAceMinTipLamportsK?: number;
}

export function encodeUpdateGlobalConfigIx(args: UpdateGlobalConfigArgs): Uint8Array {
  let slotIdx = args.slotIdx ?? 0;
  let u8Arg = args.u8Arg ?? 0;
  let amountOrDelay = args.amountOrDelay ?? 0n;

  if (args.action === GOV_ACTION_SET_BAM_ACE_CONFIG) {
    slotIdx = args.slotIdx ?? args.bamAceMakerRebateBoostBps ?? 0;
    u8Arg = args.u8Arg ?? args.bamAceTierFlags ?? 0;
    amountOrDelay =
      args.amountOrDelay ??
      (args.bamAceMinTipLamportsK !== undefined ? BigInt(args.bamAceMinTipLamportsK) : 0n);
    if ((u8Arg & ~BAM_VALID_FLAGS_MASK) !== 0) {
      throw new Error(`Invalid BAM/ACE tier flags: 0x${u8Arg.toString(16)}`);
    }
    if (slotIdx < 0 || slotIdx > BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS) {
      throw new Error(
        `BAM/ACE makerRebateBoostBps must be 0..=${BAM_ACE_MAX_MAKER_REBATE_BOOST_BPS}, got ${slotIdx}`
      );
    }
    if (amountOrDelay < 0n || amountOrDelay > 0xffffn) {
      throw new Error(`BAM/ACE minTipLamportsK out of u16 range: ${amountOrDelay}`);
    }
  }

  const out = new Uint8Array(1 + 48);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.UpdateGlobalConfig;
  out[1] = args.action & 0xff;
  out[2] = slotIdx & 0xff;
  out[3] = u8Arg & 0xff;
  out[4] = (args.timelockBump ?? 0) & 0xff;
  view.setBigUint64(1 + 8, amountOrDelay, true);
  if (args.pubkeyArg) {
    out.set(pubkeyToBytes(args.pubkeyArg), 1 + 16);
  }
  return out;
}

export interface SetBamAceConfigArgs {
  tierFlags: number;
  makerRebateBoostBps: number;
  minTipLamportsK: number;
  timelockBump?: number;
}

/** Encode `0x04 UpdateGlobalConfig` (`GOV_ACTION_SET_BAM_ACE_CONFIG = 10`, `49 B` exact). */
export function encodeSetBamAceConfigIx(args: SetBamAceConfigArgs): Uint8Array {
  return encodeUpdateGlobalConfigIx({
    action: GOV_ACTION_SET_BAM_ACE_CONFIG,
    slotIdx: args.makerRebateBoostBps,
    u8Arg: args.tierFlags,
    timelockBump: args.timelockBump,
    amountOrDelay: BigInt(args.minTipLamportsK),
  });
}

export function buildSetBamAceConfigInstruction(
  accounts: {
    admin: PublicKey;
    globalConfig: PublicKey;
    governanceTimelock: PublicKey;
    systemProgram?: PublicKey;
  },
  args: SetBamAceConfigArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  return buildUpdateGlobalConfigInstruction(
    {
      caller: accounts.admin,
      globalConfig: accounts.globalConfig,
      governanceTimelock: accounts.governanceTimelock,
      systemProgram: accounts.systemProgram,
    },
    {
      action: GOV_ACTION_SET_BAM_ACE_CONFIG,
      slotIdx: args.makerRebateBoostBps,
      u8Arg: args.tierFlags,
      timelockBump: args.timelockBump,
      amountOrDelay: BigInt(args.minTipLamportsK),
    },
    programId
  );
}

export function buildUpdateGlobalConfigInstruction(
  accounts: {
    caller: PublicKey;
    globalConfig: PublicKey;
    governanceTimelock: PublicKey;
    marketOrHyperMarket?: PublicKey;
    vaultUsdc?: PublicKey;
    destUsdc?: PublicKey;
    tokenProgram?: PublicKey;
    orderbookSlab?: PublicKey;
    systemProgram?: PublicKey;
  },
  args: UpdateGlobalConfigArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.caller, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.governanceTimelock, false, true),
  ];
  if (accounts.marketOrHyperMarket) keys.push(toMeta(accounts.marketOrHyperMarket, false, true));
  if (accounts.vaultUsdc) keys.push(toMeta(accounts.vaultUsdc, false, true));
  if (accounts.destUsdc) keys.push(toMeta(accounts.destUsdc, false, true));
  if (accounts.tokenProgram) keys.push(toMeta(accounts.tokenProgram, false, false));
  if (accounts.orderbookSlab) keys.push(toMeta(accounts.orderbookSlab, false, true));
  if (accounts.systemProgram) keys.push(toMeta(accounts.systemProgram, false, false));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeUpdateGlobalConfigIx(args)),
  });
}

/**
 * Phase 2 (`P0-3`): Margin-backed LP deposit or withdrawal (`0x05 + VaultWithdrawExt`) on `BackstopMlpVault` / `JuniorTailVault`.
 */
export function buildVaultLpDepositOrWithdrawInstruction(
  accounts: {
    lpAuthority: PublicKey;
    globalConfig: PublicKey;
    liquidityVault: PublicKey;
    lpMargin: PublicKey;
    lpPosition: PublicKey;
    systemProgram?: PublicKey;
  },
  args: {
    vaultKind: number;
    marketId: number;
    depositAmountMicroUsdc: bigint;
    isWithdraw: boolean;
    bump?: number;
    maxSingleMarketCapBps?: number;
    maxGroupCapBps?: number;
    maxUtilizationBps?: number;
  },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const resolvedBump =
    args.bump ?? deriveLiquidityVaultPda(args.vaultKind, args.marketId, programId).bump;
  const base = encodeInitOrFundLiquidityVaultIx({
    vaultKind: args.vaultKind,
    marketId: args.marketId,
    bump: resolvedBump,
    maxSingleMarketCapBps: args.maxSingleMarketCapBps ?? 200,
    maxGroupCapBps: args.maxGroupCapBps ?? 1500,
    maxUtilizationBps: args.maxUtilizationBps ?? 7500,
    depositAmountMicroUsdc: args.depositAmountMicroUsdc,
  });
  const out = new Uint8Array(base.length + 8);
  out.set(base, 0);
  out[base.length] = args.isWithdraw ? 1 : 0;
  const keys: AccountMeta[] = [
    toMeta(accounts.lpAuthority, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.liquidityVault, false, true),
    toMeta(accounts.lpMargin, false, true),
    toMeta(accounts.lpPosition, false, true),
  ];
  if (accounts.systemProgram) keys.push(toMeta(accounts.systemProgram, false, false));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(out),
  });
}

export interface InitHyperSimplexArgs {
  eventId: number;
  pythLazerFeedId?: number;
  nOutcomes: number;
  resolutionKind: number;
  riskGroupId?: number;
  bump: number;
  takerFeeBps?: number;
  lpFeeShareBps?: number;
  expiryTsS: bigint;
  initialBMicro: bigint;
  initialSubsidyMicro: bigint;
  creatorBondMicro: bigint;
  creatorSubaccountId?: number;
  flags?: number;
  resolutionSpecHash: Uint8Array;
  /** Optional `[strikeLoMicro, strikeHiMicro]` range pairs for `RESOLUTION_PARAMETRIC_PYTH` */
  strikes?: ReadonlyArray<readonly [bigint, bigint]>;
}

export function encodeInitHyperSimplexMarketIx(args: InitHyperSimplexArgs): Uint8Array {
  if (args.resolutionSpecHash.length !== 32) {
    throw new Error("resolutionSpecHash must be 32 bytes");
  }
  const strikes = args.strikes ?? [];
  const out = new Uint8Array(1 + 88 + strikes.length * 16);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.InitHyperSimplexMarket;
  view.setUint32(1 + 0, args.eventId >>> 0, true);
  view.setUint32(1 + 4, (args.pythLazerFeedId ?? 0) >>> 0, true);
  out[1 + 8] = args.nOutcomes & 0xff;
  out[1 + 9] = args.resolutionKind & 0xff;
  out[1 + 10] = (args.riskGroupId ?? 0) & 0xff;
  out[1 + 11] = args.bump & 0xff;
  view.setUint16(1 + 12, args.takerFeeBps ?? 15, true);
  view.setUint16(1 + 14, args.lpFeeShareBps ?? 5_000, true);
  view.setBigInt64(1 + 16, args.expiryTsS, true);
  view.setBigUint64(1 + 24, args.initialBMicro, true);
  view.setBigUint64(1 + 32, args.initialSubsidyMicro, true);
  view.setBigUint64(1 + 40, args.creatorBondMicro, true);
  view.setUint16(1 + 48, args.creatorSubaccountId ?? 0, true);
  out[1 + 50] = (args.flags ?? 0) & 0xff;
  out.set(args.resolutionSpecHash, 1 + 56);
  for (let i = 0; i < strikes.length; i += 1) {
    const off = 1 + 88 + i * 16;
    view.setBigUint64(off, strikes[i]![0], true);
    view.setBigUint64(off + 8, strikes[i]![1], true);
  }
  return out;
}

export function buildInitHyperSimplexMarketInstruction(
  accounts: {
    creator: PublicKey;
    globalConfig: PublicKey;
    hyperMarket: PublicKey;
    creatorMargin: PublicKey;
    creatorHyperPos: PublicKey;
    systemProgram?: PublicKey;
  },
  args: InitHyperSimplexArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.creator, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.hyperMarket, false, true),
    toMeta(accounts.creatorMargin, false, true),
    toMeta(accounts.creatorHyperPos, false, true),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitHyperSimplexMarketIx(args)),
  });
}

export interface InitCompactBinaryArgs {
  marketId: number;
  riskGroupId?: number;
  resolutionKind: number;
  comparisonOp?: number;
  marketBump: number;
  slabBump: number;
  outcomeIdx?: number;
  hyperEventId?: number;
  pythLazerFeedId?: number;
  baseTakerFeeBps?: number;
  baseMakerRebateBps?: number;
  initMarkProbBps?: number;
  creatorSubaccountId?: number;
  expiryTsS: bigint;
  parametricStrikeMicroUsdc?: bigint;
  upperStrikeMicroUsdc?: bigint;
  bondMicroUsdc: bigint;
  ammInitialLLots?: bigint;
  resolutionSpecHash: Uint8Array;
}

export function encodeInitCompactBinaryMarketIx(args: InitCompactBinaryArgs): Uint8Array {
  if (args.resolutionSpecHash.length !== 32) {
    throw new Error("resolutionSpecHash must be 32 bytes");
  }
  const out = new Uint8Array(1 + 96);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.InitCompactBinaryMarket;
  view.setUint16(1 + 0, args.marketId, true);
  out[1 + 2] = (args.riskGroupId ?? 0) & 0xff;
  out[1 + 3] = args.resolutionKind & 0xff;
  out[1 + 4] = (args.comparisonOp ?? 0) & 0xff;
  out[1 + 5] = args.marketBump & 0xff;
  out[1 + 6] = args.slabBump & 0xff;
  out[1 + 7] = (args.outcomeIdx ?? 0) & 0xff;
  view.setUint32(1 + 8, (args.hyperEventId ?? 0) >>> 0, true);
  view.setUint32(1 + 12, (args.pythLazerFeedId ?? 0) >>> 0, true);
  view.setUint16(1 + 16, args.baseTakerFeeBps ?? 10, true);
  view.setInt16(1 + 18, args.baseMakerRebateBps ?? 0, true);
  view.setUint16(1 + 20, args.initMarkProbBps ?? 5_000, true);
  view.setUint16(1 + 22, args.creatorSubaccountId ?? 0, true);
  view.setBigInt64(1 + 24, args.expiryTsS, true);
  view.setBigUint64(1 + 32, args.parametricStrikeMicroUsdc ?? 0n, true);
  view.setBigUint64(1 + 40, args.upperStrikeMicroUsdc ?? 0n, true);
  view.setBigUint64(1 + 48, args.bondMicroUsdc, true);
  view.setBigUint64(1 + 56, args.ammInitialLLots ?? 0n, true);
  out.set(args.resolutionSpecHash, 1 + 64);
  return out;
}

export function buildInitCompactBinaryMarketInstruction(
  accounts: {
    creatorOrPayer: PublicKey;
    globalConfig: PublicKey;
    marketOrHyperMarket: PublicKey;
    compactSlab: PublicKey;
    creatorMargin?: PublicKey;
    systemProgram?: PublicKey;
  },
  args: InitCompactBinaryArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const isPromoted = (args.hyperEventId ?? 0) !== 0;
  const keys: AccountMeta[] = [
    toMeta(accounts.creatorOrPayer, true, true),
    toMeta(accounts.globalConfig, false, !isPromoted),
    toMeta(accounts.marketOrHyperMarket, false, true),
    toMeta(accounts.compactSlab, false, true),
  ];
  if (!isPromoted) {
    if (!accounts.creatorMargin) {
      throw new Error("Standalone InitCompactBinaryMarket requires creatorMargin");
    }
    keys.push(toMeta(accounts.creatorMargin, false, true));
  }
  keys.push(toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitCompactBinaryMarketIx(args)),
  });
}

export interface ResolveHyperSimplexArgs {
  action: number;
  outcomeIdx?: number;
  ed25519IxIdx?: number;
  mode?: number;
  spotOrExtra?: bigint;
  evidenceHash?: Uint8Array;
  councilMerkleProof?: readonly Uint8Array[];
}

export function encodeResolveHyperSimplexIx(args: ResolveHyperSimplexArgs): Uint8Array {
  const hasProof = args.councilMerkleProof !== undefined;
  const proof = args.councilMerkleProof ?? [];
  if (proof.length > 8) {
    throw new Error(`councilMerkleProof depth ${proof.length} exceeds max 8`);
  }
  const proofBytes = hasProof ? 1 + proof.length * 32 : 0;
  const out = new Uint8Array(1 + 48 + proofBytes);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.ResolveOrEliminateHyperSimplex;
  out[1 + 0] = args.action & 0xff;
  out[1 + 1] = (args.outcomeIdx ?? 0) & 0xff;
  out[1 + 2] = (args.ed25519IxIdx ?? 0) & 0xff;
  out[1 + 3] = (args.mode ?? 0) & 0xff;
  view.setBigUint64(1 + 8, args.spotOrExtra ?? 0n, true);
  if (args.evidenceHash) {
    if (args.evidenceHash.length !== 32) throw new Error("evidenceHash must be 32 bytes");
    out.set(args.evidenceHash, 1 + 16);
  }
  if (hasProof) {
    out[1 + 48] = proof.length & 0xff;
    for (let i = 0; i < proof.length; i += 1) {
      if (proof[i]!.length !== 32) {
        throw new Error(`councilMerkleProof[${i}] must be 32 bytes`);
      }
      out.set(proof[i]!, 1 + 49 + i * 32);
    }
  }
  return out;
}

export function buildResolveHyperSimplexInstruction(
  accounts: {
    caller: PublicKey;
    globalConfig: PublicKey;
    hyperMarket: PublicKey;
    sysvarInstructions?: PublicKey;
    pythLazerStorage?: PublicKey;
    actorMargin?: PublicKey;
    otherMargin?: PublicKey;
  },
  args: ResolveHyperSimplexArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.caller, true, false),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.hyperMarket, false, true),
  ];
  if (accounts.sysvarInstructions) keys.push(toMeta(accounts.sysvarInstructions, false, false));
  if (accounts.pythLazerStorage) keys.push(toMeta(accounts.pythLazerStorage, false, false));
  if (accounts.actorMargin) keys.push(toMeta(accounts.actorMargin, false, true));
  if (accounts.otherMargin) keys.push(toMeta(accounts.otherMargin, false, true));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeResolveHyperSimplexIx(args)),
  });
}

export interface CloseAccountRentArgs {
  targetKind: number;
  outcomeIdx?: number;
  marketId?: number;
  eventId?: number;
}

export function encodeCloseAccountRentIx(args: CloseAccountRentArgs): Uint8Array {
  const out = new Uint8Array(1 + 8);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.CloseAccountRent;
  out[1 + 0] = args.targetKind & 0xff;
  out[1 + 1] = (args.outcomeIdx ?? 0) & 0xff;
  view.setUint16(1 + 2, args.marketId ?? 0, true);
  view.setUint32(1 + 4, (args.eventId ?? 0) >>> 0, true);
  return out;
}

export function buildCloseAccountRentInstruction(
  accounts: {
    authorityOrPayer: PublicKey;
    recipient: PublicKey;
    targetPda: PublicKey;
    companionPda?: PublicKey;
    companionWritable?: boolean;
    /** Optional `accounts[4]` authority proof (`GlobalConfig` for admin or `CreatorMargin` for micro creator, `[P1-4]`). */
    authorityAccount?: PublicKey;
  },
  args: CloseAccountRentArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.authorityOrPayer, true, true),
    toMeta(accounts.recipient, false, true),
    toMeta(accounts.targetPda, false, true),
  ];
  if (accounts.companionPda) {
    keys.push(toMeta(accounts.companionPda, false, Boolean(accounts.companionWritable)));
  }
  if (accounts.authorityAccount) {
    keys.push(toMeta(accounts.authorityAccount, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCloseAccountRentIx(args)),
  });
}

export function encodeSweepEvictedOrphansIx(maxSweeps = 32): Uint8Array {
  const out = new Uint8Array(1 + 4);
  out[0] = MeridianV8Opcode.SweepEvictedOrphans;
  out[1] = maxSweeps & 0xff;
  return out;
}

export function buildSweepEvictedOrphansInstruction(
  accounts: {
    keeper: PublicKey;
    marketState: PublicKey;
    orderbookSlab: PublicKey;
    ownerMargins: readonly PublicKey[];
    globalConfig?: PublicKey;
  },
  maxSweeps = 32,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.keeper, true, false),
    toMeta(accounts.marketState, false, true),
    toMeta(accounts.orderbookSlab, false, true),
  ];
  for (const m of accounts.ownerMargins.slice(0, 16)) {
    keys.push(toMeta(m, false, true));
  }
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeSweepEvictedOrphansIx(maxSweeps)),
  });
}

export function encodeCancelCompactSlabOrderIx(args: {
  orderSlotIdx: number;
  orderId: bigint;
}): Uint8Array {
  const out = new Uint8Array(1 + 10);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.CancelCompactSlabOrder;
  view.setUint16(1 + 0, args.orderSlotIdx, true);
  view.setBigUint64(1 + 2, args.orderId, true);
  return out;
}

export function buildCancelCompactSlabOrderInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    marketOrHyperMarket: PublicKey;
    compactSlab: PublicKey;
    marginAccount: PublicKey;
    hyperPosition?: PublicKey;
    globalConfig?: PublicKey;
  },
  args: { orderSlotIdx: number; orderId: bigint },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, false),
    toMeta(accounts.marketOrHyperMarket, false, true),
    toMeta(accounts.compactSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.hyperPosition) keys.push(toMeta(accounts.hyperPosition, false, true));
  if (accounts.globalConfig) keys.push(toMeta(accounts.globalConfig, false, true));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCancelCompactSlabOrderIx(args)),
  });
}

export interface PlaceCompactOrderArgs {
  side: 0 | 1;
  isNo: 0 | 1;
  priceCents: number;
  flags?: number;
  qtyLots: bigint;
  clientId?: bigint;
}

export function encodePlaceCompactSlabOrderIx(args: PlaceCompactOrderArgs): Uint8Array {
  const out = new Uint8Array(1 + 20);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.PlaceCompactSlabOrder;
  out[1 + 0] = args.side & 1;
  out[1 + 1] = args.isNo & 1;
  out[1 + 2] = args.priceCents & 0xff;
  out[1 + 3] = (args.flags ?? 0) & 0xff;
  view.setBigUint64(1 + 4, args.qtyLots, true);
  view.setBigUint64(1 + 12, args.clientId ?? 0n, true);
  return out;
}

export function buildPlaceCompactSlabOrderInstruction(
  accounts: {
    traderOrDelegate: PublicKey;
    globalConfig: PublicKey;
    marketOrHyperMarket: PublicKey;
    compactSlab: PublicKey;
    marginAccount: PublicKey;
    hyperPosition?: PublicKey;
    systemProgram?: PublicKey;
  },
  args: PlaceCompactOrderArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.traderOrDelegate, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketOrHyperMarket, false, true),
    toMeta(accounts.compactSlab, false, true),
    toMeta(accounts.marginAccount, false, true),
  ];
  if (accounts.hyperPosition) {
    keys.push(toMeta(accounts.hyperPosition, false, true));
    keys.push(toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false));
  } else if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodePlaceCompactSlabOrderIx(args)),
  });
}

export interface HyperSimplexLpArgs {
  isDeposit: 0 | 1;
  posBump: number;
  subaccountId?: number;
  shareAmount: bigint;
}

export function encodeManageHyperSimplexLiquidityIx(args: HyperSimplexLpArgs): Uint8Array {
  const out = new Uint8Array(1 + 16);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.ManageHyperSimplexLiquidity;
  out[1 + 0] = args.isDeposit & 1;
  out[1 + 1] = args.posBump & 0xff;
  view.setUint16(1 + 2, args.subaccountId ?? 0, true);
  view.setBigUint64(1 + 8, args.shareAmount, true);
  return out;
}

export function buildManageHyperSimplexLiquidityInstruction(
  accounts: {
    lp: PublicKey;
    globalConfig: PublicKey;
    hyperMarket: PublicKey;
    lpMargin: PublicKey;
    lpHyperPos: PublicKey;
    systemProgram?: PublicKey;
  },
  args: HyperSimplexLpArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.lp, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.hyperMarket, false, true),
    toMeta(accounts.lpMargin, false, true),
    toMeta(accounts.lpHyperPos, false, true),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeManageHyperSimplexLiquidityIx(args)),
  });
}

export interface HyperSimplexTradeArgs {
  outcomeIdx: number;
  side: 0 | 1;
  isNo: 0 | 1;
  posBump: number;
  subaccountId?: number;
  maxSlippageBps?: number;
  qtyMicro: bigint;
  limitUsdcMicro?: bigint;
}

export function encodeExecuteHyperSimplexTradeIx(args: HyperSimplexTradeArgs): Uint8Array {
  const out = new Uint8Array(1 + 24);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.ExecuteHyperSimplexTrade;
  out[1 + 0] = args.outcomeIdx & 0xff;
  out[1 + 1] = args.side & 1;
  out[1 + 2] = args.isNo & 1;
  out[1 + 3] = args.posBump & 0xff;
  view.setUint16(1 + 4, args.subaccountId ?? 0, true);
  view.setUint16(1 + 6, args.maxSlippageBps ?? 500, true);
  view.setBigUint64(1 + 8, args.qtyMicro, true);
  view.setBigUint64(1 + 16, args.limitUsdcMicro ?? 0n, true);
  return out;
}

export function buildExecuteHyperSimplexTradeInstruction(
  accounts: {
    trader: PublicKey;
    globalConfig: PublicKey;
    hyperMarket: PublicKey;
    traderMargin: PublicKey;
    traderHyperPos: PublicKey;
    systemProgram?: PublicKey;
  },
  args: HyperSimplexTradeArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.trader, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.hyperMarket, false, true),
    toMeta(accounts.traderMargin, false, true),
    toMeta(accounts.traderHyperPos, false, true),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeExecuteHyperSimplexTradeIx(args)),
  });
}

export function encodeRedeemHyperSimplexPositionIx(args: {
  eventId: number;
  subaccountId?: number;
}): Uint8Array {
  const out = new Uint8Array(1 + 8);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.RedeemHyperSimplexPosition;
  view.setUint32(1 + 0, args.eventId >>> 0, true);
  view.setUint16(1 + 4, args.subaccountId ?? 0, true);
  return out;
}

export function buildRedeemHyperSimplexPositionInstruction(
  accounts: {
    trader: PublicKey;
    hyperMarket: PublicKey;
    traderMargin: PublicKey;
    traderHyperPos: PublicKey;
    globalConfig?: PublicKey;
  },
  args: { eventId: number; subaccountId?: number },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.trader, true, false),
    toMeta(accounts.hyperMarket, false, true),
    toMeta(accounts.traderMargin, false, true),
    toMeta(accounts.traderHyperPos, false, true),
  ];
  if (accounts.globalConfig) keys.push(toMeta(accounts.globalConfig, false, true));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeRedeemHyperSimplexPositionIx(args)),
  });
}

export interface CompactSlabTradeArgs {
  side: 0 | 1;
  isNo: 0 | 1;
  limitPriceCents: number;
  tif?: number;
  maxLots: bigint;
}

export function encodeExecuteCompactSlabTradeIx(args: CompactSlabTradeArgs): Uint8Array {
  const out = new Uint8Array(1 + 12);
  const view = new DataView(out.buffer);
  out[0] = MeridianV8Opcode.ExecuteCompactSlabTrade;
  out[1 + 0] = args.side & 1;
  out[1 + 1] = args.isNo & 1;
  out[1 + 2] = args.limitPriceCents & 0xff;
  out[1 + 3] = (args.tif ?? 0) & 0xff;
  view.setBigUint64(1 + 4, args.maxLots, true);
  return out;
}

export function buildExecuteCompactSlabTradeInstruction(
  accounts: {
    taker: PublicKey;
    globalConfig: PublicKey;
    marketOrHyperMarket: PublicKey;
    compactSlab: PublicKey;
    takerMargin: PublicKey;
    takerHyperPos?: PublicKey;
    /** Standalone: `makerMargins`; Promoted Hyper-Simplex: interleaved `[makerMargin0, makerPos0, ...]` */
    makerAccounts?: readonly PublicKey[];
    systemProgram?: PublicKey;
  },
  args: CompactSlabTradeArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.taker, true, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.marketOrHyperMarket, false, true),
    toMeta(accounts.compactSlab, false, true),
    toMeta(accounts.takerMargin, false, true),
  ];
  if (accounts.takerHyperPos) keys.push(toMeta(accounts.takerHyperPos, false, true));
  for (const ma of accounts.makerAccounts ?? []) {
    keys.push(toMeta(ma, false, true));
  }
  if (accounts.takerHyperPos) {
    keys.push(toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeExecuteCompactSlabTradeIx(args)),
  });
}

// ============================================================================
// STAGE 2 CLEARINGHOUSE INSTRUCTIONS (`0x0A`, `0x0B`, `0x0C`, `0x15`, `0x25`, `0x35`, `0x4B`, `0x4C`)
// ============================================================================

export interface InitOptionSeriesArgs {
  seriesId: bigint;
  underlyingMarketId: bigint;
  clusterId: bigint;
  expiryTsS: bigint;
  notionalUnitMicro: bigint;
  maxSeriesOiMicro: bigint;
  pythFeedId: Uint8Array;
  authorizedCpiProgram: PublicKey | Uint8Array | string;
  authorizedCpiAuthority: PublicKey | Uint8Array | string;
  spotRefQ64: bigint;
  strikeQ64: bigint;
  barrierQ64: bigint;
  rQ64: bigint;
  qQ64: bigint;
  dtObsQ64: bigint;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  optionStyle: number;
  isCall: 0 | 1 | boolean;
  flags?: number;
  bump?: number;
}

/** Encode `0x0A InitOptionSeries` (`1 + 328 = 329 B`). */
export function encodeInitOptionSeriesIx(args: InitOptionSeriesArgs): Uint8Array {
  if (args.pythFeedId.length !== 32) {
    throw new Error(`pythFeedId must be 32 bytes, got ${args.pythFeedId.length}`);
  }
  const out = new Uint8Array(1 + 328);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.InitOptionSeries;
  view.setBigUint64(1 + 0x00, args.seriesId, true);
  view.setBigUint64(1 + 0x08, args.underlyingMarketId, true);
  view.setBigUint64(1 + 0x10, args.clusterId, true);
  view.setBigInt64(1 + 0x18, args.expiryTsS, true);
  view.setBigUint64(1 + 0x20, args.notionalUnitMicro, true);
  view.setBigUint64(1 + 0x28, args.maxSeriesOiMicro, true);
  out.set(args.pythFeedId, 1 + 0x30);
  out.set(pubkeyToBytes(args.authorizedCpiProgram), 1 + 0x50);
  out.set(pubkeyToBytes(args.authorizedCpiAuthority), 1 + 0x70);
  writeAlignedI128(view, 1 + 0x90, args.spotRefQ64);
  writeAlignedI128(view, 1 + 0xa0, args.strikeQ64);
  writeAlignedI128(view, 1 + 0xb0, args.barrierQ64);
  writeAlignedI128(view, 1 + 0xc0, args.rQ64);
  writeAlignedI128(view, 1 + 0xd0, args.qQ64);
  writeAlignedI128(view, 1 + 0xe0, args.dtObsQ64);
  writeAlignedI128(view, 1 + 0xf0, args.sviAQ64);
  writeAlignedI128(view, 1 + 0x100, args.sviBQ64);
  writeAlignedI128(view, 1 + 0x110, args.sviRhoQ64);
  writeAlignedI128(view, 1 + 0x120, args.sviMQ64);
  writeAlignedI128(view, 1 + 0x130, args.sviSigmaQ64);
  out[1 + 0x140] = args.optionStyle & 0xff;
  out[1 + 0x141] = args.isCall ? 1 : 0;
  out[1 + 0x142] = (args.flags ?? 0) & 0xff;
  out[1 + 0x143] = (args.bump ?? 0) & 0xff;
  return out;
}

export function buildInitOptionSeriesInstruction(
  accounts: {
    globalConfig: PublicKey;
    authority: PublicKey;
    optionSeries: PublicKey;
    marketState: PublicKey;
    systemProgram?: PublicKey;
  },
  args: InitOptionSeriesArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.authority, true, true),
    toMeta(accounts.optionSeries, false, true),
    toMeta(accounts.marketState, false, false),
  ];
  if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitOptionSeriesIx(args)),
  });
}

export interface InitTrancheVaultArgs {
  trancheKind: number;
  bump?: number;
  tokenVaultBump?: number;
  receiptMintBump?: number;
  queueEscrowBump?: number;
  allowDeposit?: 0 | 1 | boolean;
  initialSeedUsdcMicro: bigint;
  authorizedCpiProgram: PublicKey | Uint8Array | string;
  authorizedCpiAuthority: PublicKey | Uint8Array | string;
  overrideNoticeSec?: number;
  overrideEpochSec?: number;
}

/** Encode `0x0B InitTrancheVault` (`1 + 88 = 89 B`). */
export function encodeInitTrancheVaultIx(args: InitTrancheVaultArgs): Uint8Array {
  const out = new Uint8Array(1 + 88);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.InitTrancheVault;
  out[1 + 0x00] = args.trancheKind & 0xff;
  out[1 + 0x01] = (args.bump ?? 0) & 0xff;
  out[1 + 0x02] = (args.tokenVaultBump ?? 0) & 0xff;
  out[1 + 0x03] = (args.receiptMintBump ?? 0) & 0xff;
  out[1 + 0x04] = (args.queueEscrowBump ?? 0) & 0xff;
  out[1 + 0x05] = args.allowDeposit === undefined ? 1 : args.allowDeposit ? 1 : 0;
  view.setBigUint64(1 + 0x08, args.initialSeedUsdcMicro, true);
  out.set(pubkeyToBytes(args.authorizedCpiProgram), 1 + 0x10);
  out.set(pubkeyToBytes(args.authorizedCpiAuthority), 1 + 0x30);
  view.setUint32(1 + 0x50, (args.overrideNoticeSec ?? 0) >>> 0, true);
  view.setUint32(1 + 0x54, (args.overrideEpochSec ?? 0) >>> 0, true);
  return out;
}

export function buildInitTrancheVaultInstruction(
  accounts: {
    globalConfig: PublicKey;
    adminAuthority: PublicKey;
    trancheVault: PublicKey;
    usdcMint: PublicKey;
    trancheUsdcVault: PublicKey;
    receiptMint?: PublicKey;
    queueEscrow?: PublicKey;
    adminUsdcAta?: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    adminReceiptAta?: PublicKey;
  },
  args: InitTrancheVaultArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.adminAuthority, true, true),
    toMeta(accounts.trancheVault, false, true),
    toMeta(accounts.usdcMint, false, false),
    toMeta(accounts.trancheUsdcVault, false, true),
  ];
  if (accounts.receiptMint) keys.push(toMeta(accounts.receiptMint, false, true));
  if (accounts.queueEscrow) keys.push(toMeta(accounts.queueEscrow, false, true));
  if (accounts.adminUsdcAta) keys.push(toMeta(accounts.adminUsdcAta, false, true));
  keys.push(toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false));
  keys.push(toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false));
  if (accounts.adminReceiptAta) keys.push(toMeta(accounts.adminReceiptAta, false, true));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitTrancheVaultIx(args)),
  });
}

export interface InitRiskLedgerOrClusterArgs {
  subOp: number;
  marketTier?: number;
  bump?: number;
  flags?: number;
  maxClusterLossOverrideBps?: number;
  endogenousGroupIvBps?: number;
  marketId?: bigint;
  clusterId: bigint;
  dEffMicro?: bigint;
  maxClusterOiMicro?: bigint;
  gradBurnedFeesDeltaMicro?: bigint;
  gradActiveBondMicro?: bigint;
}

/** Encode `0x0C InitRiskLedgerOrCluster` (`1 + 120 = 121 B`). */
export function encodeInitRiskLedgerOrClusterIx(args: InitRiskLedgerOrClusterArgs): Uint8Array {
  const out = new Uint8Array(1 + 120);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.InitRiskLedgerOrCluster;
  out[1 + 0x00] = args.subOp & 0xff;
  out[1 + 0x01] = (args.marketTier ?? 0) & 0xff;
  out[1 + 0x02] = (args.bump ?? 0) & 0xff;
  out[1 + 0x03] = (args.flags ?? 0) & 0xff;
  view.setUint16(1 + 0x04, args.maxClusterLossOverrideBps ?? 0, true);
  view.setUint16(1 + 0x06, args.endogenousGroupIvBps ?? 0, true);
  view.setBigUint64(1 + 0x08, args.marketId ?? 0n, true);
  view.setBigUint64(1 + 0x10, args.clusterId, true);
  view.setBigUint64(1 + 0x18, args.dEffMicro ?? 0n, true);
  view.setBigUint64(1 + 0x20, args.maxClusterOiMicro ?? 0n, true);
  view.setBigUint64(1 + 0x28, args.gradBurnedFeesDeltaMicro ?? 0n, true);
  view.setBigUint64(1 + 0x30, args.gradActiveBondMicro ?? 0n, true);
  return out;
}

export function buildInitRiskLedgerOrClusterInstruction(
  accounts: {
    globalConfig: PublicKey;
    authority: PublicKey;
    primaryPda: PublicKey;
    riskLedger?: PublicKey;
    correlationCluster?: PublicKey;
    systemProgram?: PublicKey;
  },
  args: InitRiskLedgerOrClusterArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.authority, true, true),
    toMeta(accounts.primaryPda, false, args.subOp !== 0),
  ];
  if (accounts.riskLedger) keys.push(toMeta(accounts.riskLedger, false, true));
  if (accounts.correlationCluster) keys.push(toMeta(accounts.correlationCluster, false, true));
  if (accounts.systemProgram) keys.push(toMeta(accounts.systemProgram, false, false));
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitRiskLedgerOrClusterIx(args)),
  });
}

export interface MarkOrExpireOptionSeriesArgs {
  action: number;
  feedIndex?: number;
  lazerSpotQ64Override?: bigint;
  sviAQ64?: bigint;
  sviBQ64?: bigint;
  sviRhoQ64?: bigint;
  sviMQ64?: bigint;
  sviSigmaQ64?: bigint;
  rQ64?: bigint;
  qQ64?: bigint;
  dtObsQ64?: bigint;
}

/** Encode `0x15 MarkOrExpireOptionSeries` (`1 + 152 = 153 B`). */
export function encodeMarkOrExpireOptionSeriesIx(args: MarkOrExpireOptionSeriesArgs): Uint8Array {
  const out = new Uint8Array(1 + 152);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.MarkOrExpireOptionSeries;
  out[1 + 0x00] = args.action & 0xff;
  out[1 + 0x01] = (args.feedIndex ?? 0) & 0xff;
  writeAlignedI128(view, 1 + 0x08, args.lazerSpotQ64Override ?? 0n);
  writeAlignedI128(view, 1 + 0x18, args.sviAQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x28, args.sviBQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x38, args.sviRhoQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x48, args.sviMQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x58, args.sviSigmaQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x68, args.rQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x78, args.qQ64 ?? 0n);
  writeAlignedI128(view, 1 + 0x88, args.dtObsQ64 ?? 0n);
  return out;
}

export function buildMarkOrExpireOptionSeriesInstruction(
  accounts: {
    globalConfig: PublicKey;
    caller: PublicKey;
    optionSeries: PublicKey;
    sysvarInstructions?: PublicKey;
    lazerStorage?: PublicKey;
  },
  args: MarkOrExpireOptionSeriesArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.caller, true, false),
    toMeta(accounts.optionSeries, false, true),
  ];
  if (accounts.sysvarInstructions) {
    keys.push(toMeta(accounts.sysvarInstructions, false, false));
  }
  if (accounts.lazerStorage) {
    keys.push(toMeta(accounts.lazerStorage, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeMarkOrExpireOptionSeriesIx(args)),
  });
}

export interface ExecuteSafetyWaterfallArgs {
  subOp: number;
  trancheMask?: number;
  marketId?: bigint;
  clusterId?: bigint;
  amountMicro?: bigint;
  basisPnlMicro?: bigint;
  feeReserveAvailableMicro?: bigint;
  isBlueChipOverride?: 0 | 1 | boolean;
  stressModeFlag?: 0 | 1 | boolean;
}

/** Encode `0x25 ExecuteSafetyWaterfall` (`1 + 64 = 65 B`). */
export function encodeExecuteSafetyWaterfallIx(args: ExecuteSafetyWaterfallArgs): Uint8Array {
  const out = new Uint8Array(1 + 64);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.ExecuteSafetyWaterfall;
  out[1 + 0x00] = args.subOp & 0xff;
  out[1 + 0x01] = (args.trancheMask ?? 0) & 0xff;
  view.setBigUint64(1 + 0x08, args.marketId ?? 0n, true);
  view.setBigUint64(1 + 0x10, args.clusterId ?? 0n, true);
  view.setBigUint64(1 + 0x18, args.amountMicro ?? 0n, true);
  view.setBigInt64(1 + 0x20, args.basisPnlMicro ?? 0n, true);
  view.setBigUint64(1 + 0x28, args.feeReserveAvailableMicro ?? 0n, true);
  out[1 + 0x30] = args.isBlueChipOverride ? 1 : 0;
  out[1 + 0x31] = args.stressModeFlag ? 1 : 0;
  return out;
}

export function buildExecuteSafetyWaterfallInstruction(
  accounts: {
    globalConfig: PublicKey;
    authority: PublicKey;
    writableAccounts: readonly PublicKey[];
    readonlyAccounts?: readonly PublicKey[];
    /** Override whether `globalConfig` is marked writable (defaults to `true` on `0x25:0` `ABSORB_BAD_DEBT`). */
    globalConfigWritable?: boolean;
  },
  args: ExecuteSafetyWaterfallArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const globalConfigWritable =
    accounts.globalConfigWritable ?? args.subOp === WATERFALL_SUBOP_ABSORB_BAD_DEBT;
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, globalConfigWritable),
    toMeta(accounts.authority, true, false),
    ...accounts.writableAccounts.map((k) => toMeta(k, false, true)),
    ...(accounts.readonlyAccounts ?? []).map((k) => toMeta(k, false, false)),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeExecuteSafetyWaterfallIx(args)),
  });
}

export interface ManageTrancheVaultArgs {
  subOp: number;
  trancheKind: number;
  bump?: number;
  /** Optional `queue_escrow_ata` PDA bump (`args._pad[0]` at payload byte `0x03`, used by `0x35:6` `ROTATE_EPOCH_MINT`). */
  queueEscrowBump?: number;
  amountOrShares?: bigint;
  ticketId?: bigint;
  minSharesOrAssetsOut?: bigint;
  extraU64?: bigint;
}

/** Encode `0x35 ManageTrancheVault` (`1 + 40 = 41 B`). */
export function encodeManageTrancheVaultIx(args: ManageTrancheVaultArgs): Uint8Array {
  const out = new Uint8Array(1 + 40);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.ManageTrancheVault;
  out[1 + 0x00] = args.subOp & 0xff;
  out[1 + 0x01] = args.trancheKind & 0xff;
  out[1 + 0x02] = (args.bump ?? 0) & 0xff;
  out[1 + 0x03] = (args.queueEscrowBump ?? 0) & 0xff;
  view.setBigUint64(1 + 0x08, args.amountOrShares ?? 0n, true);
  view.setBigUint64(1 + 0x10, args.ticketId ?? 0n, true);
  view.setBigUint64(1 + 0x18, args.minSharesOrAssetsOut ?? 0n, true);
  view.setBigUint64(1 + 0x20, args.extraU64 ?? 0n, true);
  return out;
}

export function buildManageTrancheVaultInstruction(
  accounts: {
    globalConfig: PublicKey;
    caller: PublicKey;
    trancheVault: PublicKey;
    /** Sub-op specific accounts starting at index `[3]` (writable by default unless noted in `readonlyAccounts`). */
    subAccounts?: readonly PublicKey[];
    readonlyAccounts?: readonly PublicKey[];
    /** Override whether `caller` is marked writable (defaults to `true` on `0x35:0/1/6`). */
    callerWritable?: boolean;
  },
  args: ManageTrancheVaultArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const callerWritable =
    accounts.callerWritable ??
    (args.subOp === TRANCHE_SUBOP_DEPOSIT ||
      args.subOp === TRANCHE_SUBOP_REQUEST_WITHDRAW ||
      args.subOp === TRANCHE_SUBOP_ROTATE_EPOCH_MINT);
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.caller, true, callerWritable),
    toMeta(accounts.trancheVault, false, true),
    ...(accounts.subAccounts ?? []).map((k) => toMeta(k, false, true)),
    ...(accounts.readonlyAccounts ?? []).map((k) => toMeta(k, false, false)),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeManageTrancheVaultIx(args)),
  });
}

/**
 * Convenience builder for `0x35:5` (`TRANCHE_SUBOP_UPDATE_GATE_AND_IV`) with
 * `ticketId = TRANCHE_ADMIN_SET_TVL_CAP (3n)` setting `TrancheVaultState.deposit_tvl_cap_micro` (`0n` = uncapped).
 */
export function buildSetTrancheTvlCapInstruction(
  accounts: {
    globalConfig: PublicKey;
    adminAuthority: PublicKey;
    trancheVault: PublicKey;
  },
  args: {
    trancheKind: number;
    depositTvlCapMicro: bigint;
  },
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  return buildManageTrancheVaultInstruction(
    {
      globalConfig: accounts.globalConfig,
      caller: accounts.adminAuthority,
      trancheVault: accounts.trancheVault,
    },
    {
      subOp: TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
      trancheKind: args.trancheKind,
      amountOrShares: args.depositTvlCapMicro,
      ticketId: BigInt(TRANCHE_ADMIN_SET_TVL_CAP),
    },
    programId
  );
}

export interface ManageCollateralExtArgs {
  subOp: number;
  sourceKind: number;
  bump?: number;
  vaultBump?: number;
  haircutBpsHint?: number;
  amount: bigint;
  seizeDeficitMicro?: bigint;
}

/** Encode `0x4B ManageCollateralExt` (`1 + 32 = 33 B`). */
export function encodeManageCollateralExtIx(args: ManageCollateralExtArgs): Uint8Array {
  const out = new Uint8Array(1 + 32);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.ManageCollateralExt;
  out[1 + 0x00] = args.subOp & 0xff;
  out[1 + 0x01] = args.sourceKind & 0xff;
  out[1 + 0x02] = (args.bump ?? 0) & 0xff;
  out[1 + 0x03] = (args.vaultBump ?? 0) & 0xff;
  view.setUint16(1 + 0x04, args.haircutBpsHint ?? 0, true);
  view.setBigUint64(1 + 0x08, args.amount, true);
  view.setBigUint64(1 + 0x10, args.seizeDeficitMicro ?? 0n, true);
  return out;
}

export function buildManageCollateralExtInstruction(
  accounts: {
    globalConfig: PublicKey;
    signer: PublicKey;
    marginAccount: PublicKey;
    collateralExt: PublicKey;
    receiptMint: PublicKey;
    sourceState: PublicKey;
    userOrDestReceiptAta?: PublicKey;
    vaultReceiptAta?: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    /** Optional liquidator `MarginAccount` PDA (marked writable) for `0x4B:3` `SEIZE_ON_LIQUIDATION`. */
    liquidatorMarginAccount?: PublicKey;
    /** Override whether `globalConfig` is marked writable (defaults to `true` on `0x4B:3` `SEIZE_ON_LIQUIDATION`). */
    globalConfigWritable?: boolean;
    extraMarkets?: readonly PublicKey[];
  },
  args: ManageCollateralExtArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const globalConfigWritable =
    accounts.globalConfigWritable ?? args.subOp === COLL_EXT_SUBOP_SEIZE_ON_LIQUIDATION;
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, globalConfigWritable),
    toMeta(accounts.signer, true, args.subOp === 0),
    toMeta(accounts.marginAccount, false, true),
    toMeta(accounts.collateralExt, false, true),
    toMeta(accounts.receiptMint, false, false),
    toMeta(accounts.sourceState, false, false),
  ];
  if (accounts.userOrDestReceiptAta && accounts.vaultReceiptAta) {
    keys.push(
      toMeta(accounts.userOrDestReceiptAta, false, true),
      toMeta(accounts.vaultReceiptAta, false, true),
      toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
    );
  }
  if (accounts.systemProgram) {
    keys.push(toMeta(accounts.systemProgram, false, false));
  }
  if (accounts.liquidatorMarginAccount) {
    keys.push(toMeta(accounts.liquidatorMarginAccount, false, true));
  }
  for (const em of accounts.extraMarkets ?? []) {
    keys.push(toMeta(em, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeManageCollateralExtIx(args)),
  });
}

export interface TradeOrSettleOptionSeriesArgs {
  subOp: number;
  isLong?: 0 | 1 | boolean;
  notionalDeltaMicro?: bigint;
  payoutMicroOverride?: bigint;
}

/** Encode `0x4C TradeOrSettleOptionSeries` (`1 + 32 = 33 B`). */
export function encodeTradeOrSettleOptionSeriesIx(args: TradeOrSettleOptionSeriesArgs): Uint8Array {
  const out = new Uint8Array(1 + 32);
  const view = new DataView(out.buffer);
  out[0] = Stage2Opcode.TradeOrSettleOptionSeries;
  out[1 + 0x00] = args.subOp & 0xff;
  out[1 + 0x01] = args.isLong ? 1 : 0;
  view.setBigUint64(1 + 0x08, args.notionalDeltaMicro ?? 0n, true);
  view.setBigUint64(1 + 0x10, args.payoutMicroOverride ?? 0n, true);
  return out;
}

export function buildTradeOrSettleOptionSeriesInstruction(
  accounts: {
    globalConfig: PublicKey;
    authority: PublicKey;
    optionSeries: PublicKey;
    marketRiskLedger: PublicKey;
    correlationCluster: PublicKey;
  },
  args: TradeOrSettleOptionSeriesArgs,
  programId: PublicKey = PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.authority, true, false),
    toMeta(accounts.optionSeries, false, true),
    toMeta(accounts.marketRiskLedger, false, false),
    toMeta(accounts.correlationCluster, false, true),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeTradeOrSettleOptionSeriesIx(args)),
  });
}

// ============================================================================
// MERIDIAN-STRUCTURED INSTRUCTIONS (`0x80..=0x86`, `0x88..=0x90`, `0x87` UNMAPPED)
// ============================================================================

export interface InitOpAmmPoolArgs {
  poolId: number;
  riskGroupId: number;
  bump?: number;
  minDigitalCliffTauMin: number;
  eMlpMicro: bigint;
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  rfRateQ64: bigint;
  qYieldQ64: bigint;
  /** Optional trailing 8-byte `OpAmmPoolTvlCapExt` (`max_pool_tvl_cap_micro`, `0n` = uncapped -> `137 B` wire). */
  maxPoolTvlCapMicro?: bigint;
}

/** Encode `0x80 InitOpAmmPool` (`129 B` base, or `137 B` with optional `OpAmmPoolTvlCapExt`). */
export function encodeInitOpAmmPoolIx(args: InitOpAmmPoolArgs): Uint8Array {
  const hasCapExt = args.maxPoolTvlCapMicro !== undefined;
  const out = new Uint8Array(hasCapExt ? 1 + 128 + 8 : 1 + 128);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.InitOpAmmPool;
  view.setUint16(1 + 0x00, args.poolId, true);
  out[1 + 0x02] = args.riskGroupId & 0xff;
  out[1 + 0x03] = (args.bump ?? 0) & 0xff;
  out[1 + 0x04] = args.minDigitalCliffTauMin & 0xff;
  view.setBigUint64(1 + 0x08, args.eMlpMicro, true);
  writeAlignedI128(view, 1 + 0x10, args.sviAQ64);
  writeAlignedI128(view, 1 + 0x20, args.sviBQ64);
  writeAlignedI128(view, 1 + 0x30, args.sviRhoQ64);
  writeAlignedI128(view, 1 + 0x40, args.sviMQ64);
  writeAlignedI128(view, 1 + 0x50, args.sviSigmaQ64);
  writeAlignedI128(view, 1 + 0x60, args.rfRateQ64);
  writeAlignedI128(view, 1 + 0x70, args.qYieldQ64);
  if (hasCapExt) {
    view.setBigUint64(1 + 0x80, args.maxPoolTvlCapMicro!, true);
  }
  return out;
}

export function buildInitOpAmmPoolInstruction(
  accounts: {
    admin: PublicKey;
    opAmmPool: PublicKey;
    mlpVault: PublicKey;
    systemProgram?: PublicKey;
    globalConfig: PublicKey;
  },
  args: InitOpAmmPoolArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.admin, true, true),
    toMeta(accounts.opAmmPool, false, true),
    toMeta(accounts.mlpVault, false, false),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
    toMeta(accounts.globalConfig, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitOpAmmPoolIx(args)),
  });
}

export interface CreateStructuredSeriesArgs {
  seriesId: bigint;
  templateKind: number;
  seriesType: number;
  riskGroupId: number;
  bump?: number;
  authBump?: number;
  mintBump?: number;
  obsCount: number;
  expiryTsS: bigint;
  cliffVestS: bigint;
  strikePriceMicro: bigint;
  barrierKiMicro: bigint;
  couponBps: number;
  pythLazerFeedId: number;
  seedUsdcMicro: bigint;
  legs?: readonly StructuredLegDescData[];
}

/** Encode `0x81 CreateStructuredSeries` (`1 + 64 + legs.length * 32 B`; `0` legs = canonical template). */
export function encodeCreateStructuredSeriesIx(args: CreateStructuredSeriesArgs): Uint8Array {
  const legs = args.legs ?? [];
  if (legs.length > 6) {
    throw new Error(`Structured series supports 0..=6 legs, got ${legs.length}`);
  }
  const out = new Uint8Array(1 + 64 + legs.length * 32);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.CreateStructuredSeries;
  view.setBigUint64(1 + 0x00, args.seriesId, true);
  out[1 + 0x08] = args.templateKind & 0xff;
  out[1 + 0x09] = args.seriesType & 0xff;
  out[1 + 0x0a] = legs.length & 0xff;
  out[1 + 0x0b] = args.riskGroupId & 0xff;
  out[1 + 0x0c] = (args.bump ?? 0) & 0xff;
  out[1 + 0x0d] = (args.authBump ?? 0) & 0xff;
  out[1 + 0x0e] = (args.mintBump ?? 0) & 0xff;
  out[1 + 0x0f] = args.obsCount & 0xff;
  view.setBigInt64(1 + 0x10, args.expiryTsS, true);
  view.setBigInt64(1 + 0x18, args.cliffVestS, true);
  view.setBigUint64(1 + 0x20, args.strikePriceMicro, true);
  view.setBigUint64(1 + 0x28, args.barrierKiMicro, true);
  view.setUint32(1 + 0x30, args.couponBps >>> 0, true);
  view.setUint32(1 + 0x34, args.pythLazerFeedId >>> 0, true);
  view.setBigUint64(1 + 0x38, args.seedUsdcMicro, true);
  for (let i = 0; i < legs.length; i += 1) {
    out.set(encodeStructuredLegDesc(legs[i]!), 1 + 64 + i * 32);
  }
  return out;
}

export function buildCreateStructuredSeriesInstruction(
  accounts: {
    creator: PublicKey;
    seriesPda: PublicKey;
    seriesAuthPda: PublicKey;
    receiptMint: PublicKey;
    seriesUsdcVault: PublicKey;
    creatorUsdcAta: PublicKey;
    globalConfig: PublicKey;
    insuranceVault: PublicKey;
    seriesMarginPda: PublicKey;
    clearingProgram?: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    spotCollateralVault?: PublicKey;
    usdcMint?: PublicKey;
  },
  args: CreateStructuredSeriesArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.creator, true, true),
    toMeta(accounts.seriesPda, false, true),
    toMeta(accounts.seriesAuthPda, false, true),
    toMeta(accounts.receiptMint, false, true),
    toMeta(accounts.seriesUsdcVault, false, true),
    toMeta(accounts.creatorUsdcAta, false, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.insuranceVault, false, true),
    toMeta(accounts.seriesMarginPda, false, true),
    toMeta(accounts.clearingProgram ?? PROGRAM_ID, false, false),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  if (accounts.spotCollateralVault) {
    keys.push(toMeta(accounts.spotCollateralVault, false, false));
  }
  if (accounts.usdcMint) {
    keys.push(toMeta(accounts.usdcMint, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCreateStructuredSeriesIx(args)),
  });
}

export interface MintStructuredNoteArgs {
  sharesToMint: bigint;
  maxTotalDebitMicro: bigint;
  lazerEd25519Ix?: number;
  rfqEd25519Ix?: number;
  useRfq?: 0 | 1 | boolean;
  receiptBump?: number;
  rfqNonce?: bigint;
  rfqExpiryTsS?: bigint;
  rfqQuoteSpreadMicro?: bigint;
}

/** Encode `0x82 MintStructuredNote` (`1 + 48 = 49 B`). */
export function encodeMintStructuredNoteIx(args: MintStructuredNoteArgs): Uint8Array {
  const out = new Uint8Array(1 + 48);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.MintStructuredNote;
  view.setBigUint64(1 + 0x00, args.sharesToMint, true);
  view.setBigUint64(1 + 0x08, args.maxTotalDebitMicro, true);
  out[1 + 0x10] = (args.lazerEd25519Ix ?? NO_ED25519_IX) & 0xff;
  out[1 + 0x11] = (args.rfqEd25519Ix ?? NO_ED25519_IX) & 0xff;
  out[1 + 0x12] = args.useRfq ? 1 : 0;
  out[1 + 0x13] = (args.receiptBump ?? 0) & 0xff;
  view.setBigUint64(1 + 0x18, args.rfqNonce ?? 0n, true);
  view.setBigInt64(1 + 0x20, args.rfqExpiryTsS ?? 0n, true);
  view.setBigUint64(1 + 0x28, args.rfqQuoteSpreadMicro ?? 0n, true);
  return out;
}

export function buildMintStructuredNoteInstruction(
  accounts: {
    user: PublicKey;
    userUsdcAta: PublicKey;
    userReceiptAta: PublicKey;
    noteReceiptPda: PublicKey;
    seriesPda: PublicKey;
    seriesAuthPda: PublicKey;
    receiptMint: PublicKey;
    seriesUsdcVault: PublicKey;
    opAmmPool: PublicKey;
    seriesMarginPda: PublicKey;
    globalConfig: PublicKey;
    insuranceVault: PublicKey;
    lazerStorage: PublicKey;
    sysvarInstructions?: PublicKey;
    clearingProgram?: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    /** Optional trailing writable `SeriesPoolBinding` PDA pinning series-level OP-AMM pool & TVL cap tracking. */
    seriesPoolBinding?: PublicKey;
  },
  args: MintStructuredNoteArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.user, true, true),
    toMeta(accounts.userUsdcAta, false, true),
    toMeta(accounts.userReceiptAta, false, true),
    toMeta(accounts.noteReceiptPda, false, true),
    toMeta(accounts.seriesPda, false, true),
    toMeta(accounts.seriesAuthPda, false, true),
    toMeta(accounts.receiptMint, false, true),
    toMeta(accounts.seriesUsdcVault, false, true),
    toMeta(accounts.opAmmPool, false, true),
    toMeta(accounts.seriesMarginPda, false, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.insuranceVault, false, true),
    toMeta(accounts.lazerStorage, false, false),
    toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false),
    toMeta(accounts.clearingProgram ?? PROGRAM_ID, false, false),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  if (accounts.seriesPoolBinding) {
    keys.push(toMeta(accounts.seriesPoolBinding, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeMintStructuredNoteIx(args)),
  });
}

export interface ObserveAutocallOrBreakerArgs {
  lazerEd25519Ix?: number;
  action: 0 | 1 | 2 | 3 | 4;
  fundingAprBps?: bigint;
}

/** Encode `0x83 ObserveAutocallOrBreaker` (`1 + 16 = 17 B`). */
export function encodeObserveAutocallOrBreakerIx(args: ObserveAutocallOrBreakerArgs): Uint8Array {
  const out = new Uint8Array(1 + 16);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.ObserveAutocallOrBreaker;
  out[1 + 0x00] = (args.lazerEd25519Ix ?? NO_ED25519_IX) & 0xff;
  out[1 + 0x01] = args.action & 0xff;
  view.setBigInt64(1 + 0x08, args.fundingAprBps ?? 0n, true);
  return out;
}

export function buildObserveAutocallOrBreakerInstruction(
  accounts: {
    crank: PublicKey;
    seriesPda: PublicKey;
    seriesAuthPda: PublicKey;
    globalConfig: PublicKey;
    lazerStorage?: PublicKey;
    sysvarInstructions?: PublicKey;
    unwindAccounts?: {
      seriesMarginPda: PublicKey;
      seriesUsdcVault: PublicKey;
      insuranceVault: PublicKey;
      clearingProgram?: PublicKey;
      tokenProgram?: PublicKey;
    };
    seriesUsdcVault?: PublicKey;
    payerAta?: PublicKey;
    tokenProgram?: PublicKey;
  },
  args: ObserveAutocallOrBreakerArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.crank, true, false),
    toMeta(accounts.seriesPda, false, true),
    toMeta(accounts.seriesAuthPda, false, false),
    toMeta(accounts.globalConfig, false, false),
  ];
  if (accounts.lazerStorage) keys.push(toMeta(accounts.lazerStorage, false, false));
  if (accounts.sysvarInstructions) keys.push(toMeta(accounts.sysvarInstructions, false, false));
  if (accounts.unwindAccounts) {
    keys.push(
      toMeta(accounts.unwindAccounts.seriesMarginPda, false, true),
      toMeta(accounts.unwindAccounts.seriesUsdcVault, false, true),
      toMeta(accounts.unwindAccounts.insuranceVault, false, true),
      toMeta(accounts.unwindAccounts.clearingProgram ?? PROGRAM_ID, false, false),
      toMeta(accounts.unwindAccounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
    );
    if (accounts.payerAta) {
      keys.push(toMeta(accounts.payerAta, false, true));
    }
  } else if (accounts.seriesUsdcVault) {
    keys.push(toMeta(accounts.seriesUsdcVault, false, true));
    if (accounts.payerAta) {
      keys.push(
        toMeta(accounts.payerAta, false, true),
        toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false)
      );
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeObserveAutocallOrBreakerIx(args)),
  });
}

/** Encode `0x84 RequestNoteExitNotice` (`1 + 8 = 9 B`). */
export function encodeRequestNoteExitNoticeIx(shares: bigint): Uint8Array {
  const out = new Uint8Array(1 + 8);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.RequestNoteExitNotice;
  view.setBigUint64(1, shares, true);
  return out;
}

export function buildRequestNoteExitNoticeInstruction(
  accounts: {
    owner: PublicKey;
    seriesPda: PublicKey;
    noteReceiptPda: PublicKey;
    userReceiptAta: PublicKey;
  },
  shares: bigint,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.owner, true, false),
    toMeta(accounts.seriesPda, false, false),
    toMeta(accounts.noteReceiptPda, false, true),
    toMeta(accounts.userReceiptAta, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeRequestNoteExitNoticeIx(shares)),
  });
}

export interface RedeemStructuredNoteArgs {
  shares: bigint;
  instantExit?: 0 | 1 | boolean;
  lazerEd25519Ix?: number;
}

/** Encode `0x85 RedeemStructuredNote` (`1 + 16 = 17 B`). */
export function encodeRedeemStructuredNoteIx(args: RedeemStructuredNoteArgs): Uint8Array {
  const out = new Uint8Array(1 + 16);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.RedeemStructuredNote;
  view.setBigUint64(1 + 0x00, args.shares, true);
  out[1 + 0x08] = args.instantExit ? 1 : 0;
  out[1 + 0x09] = (args.lazerEd25519Ix ?? NO_ED25519_IX) & 0xff;
  return out;
}

export function buildRedeemStructuredNoteInstruction(
  accounts: {
    user: PublicKey;
    userUsdcAta: PublicKey;
    userReceiptAta: PublicKey;
    noteReceiptPda: PublicKey;
    seriesPda: PublicKey;
    seriesAuthPda: PublicKey;
    receiptMint: PublicKey;
    seriesUsdcVault: PublicKey;
    seriesMarginPda: PublicKey;
    globalConfig: PublicKey;
    insuranceVault: PublicKey;
    clearingProgram?: PublicKey;
    tokenProgram?: PublicKey;
    lazerStorage?: PublicKey;
    sysvarInstructions?: PublicKey;
    /** Optional trailing writable `OpAmmPoolState` PDA to release live TVL cap headroom upon redemption. */
    opAmmPool?: PublicKey;
    /** Optional trailing writable `SeriesPoolBinding` PDA releasing series-level OP-AMM TVL cap accounting. */
    seriesPoolBinding?: PublicKey;
  },
  args: RedeemStructuredNoteArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.user, true, true),
    toMeta(accounts.userUsdcAta, false, true),
    toMeta(accounts.userReceiptAta, false, true),
    toMeta(accounts.noteReceiptPda, false, true),
    toMeta(accounts.seriesPda, false, true),
    toMeta(accounts.seriesAuthPda, false, false),
    toMeta(accounts.receiptMint, false, true),
    toMeta(accounts.seriesUsdcVault, false, true),
    toMeta(accounts.seriesMarginPda, false, true),
    toMeta(accounts.globalConfig, false, true),
    toMeta(accounts.insuranceVault, false, true),
    toMeta(accounts.clearingProgram ?? PROGRAM_ID, false, false),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  const hasLazerIx =
    args.lazerEd25519Ix !== undefined && args.lazerEd25519Ix !== NO_ED25519_IX;
  if (accounts.lazerStorage || hasLazerIx) {
    keys.push(
      toMeta(accounts.lazerStorage ?? PYTH_LAZER_STORAGE_ID, false, false),
      toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false)
    );
  }
  if (accounts.opAmmPool) {
    keys.push(toMeta(accounts.opAmmPool, false, true));
  }
  if (accounts.seriesPoolBinding) {
    keys.push(toMeta(accounts.seriesPoolBinding, false, true));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeRedeemStructuredNoteIx(args)),
  });
}

export interface UpdateOpAmmPoolArgs {
  sviAQ64: bigint;
  sviBQ64: bigint;
  sviRhoQ64: bigint;
  sviMQ64: bigint;
  sviSigmaQ64: bigint;
  rfRateQ64: bigint;
  qYieldQ64: bigint;
  eMlpMicro: bigint;
  isPaused: 0 | 1 | boolean;
  minDigitalCliffTauMin: number;
  /** Optional trailing 8-byte `OpAmmPoolTvlCapExt` (`max_pool_tvl_cap_micro`, `137 B` wire). */
  maxPoolTvlCapMicro?: bigint;
  /** Optional second trailing 8-byte sync word (`active_underwritten_principal_micro`, `145 B` wire). */
  activeUnderwrittenPrincipalMicro?: bigint;
}

/** Encode `0x86 UpdateOpAmmPool` (`129 B` base, `137 B` with TVL cap ext, `145 B` with cap + active principal sync). */
export function encodeUpdateOpAmmPoolIx(args: UpdateOpAmmPoolArgs): Uint8Array {
  const hasPrincipalSync = args.activeUnderwrittenPrincipalMicro !== undefined;
  const hasCapExt = hasPrincipalSync || args.maxPoolTvlCapMicro !== undefined;
  const len = hasPrincipalSync ? 1 + 128 + 16 : hasCapExt ? 1 + 128 + 8 : 1 + 128;
  const out = new Uint8Array(len);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.UpdateOpAmmPool;
  writeAlignedI128(view, 1 + 0x00, args.sviAQ64);
  writeAlignedI128(view, 1 + 0x10, args.sviBQ64);
  writeAlignedI128(view, 1 + 0x20, args.sviRhoQ64);
  writeAlignedI128(view, 1 + 0x30, args.sviMQ64);
  writeAlignedI128(view, 1 + 0x40, args.sviSigmaQ64);
  writeAlignedI128(view, 1 + 0x50, args.rfRateQ64);
  writeAlignedI128(view, 1 + 0x60, args.qYieldQ64);
  view.setBigUint64(1 + 0x70, args.eMlpMicro, true);
  out[1 + 0x78] = args.isPaused ? 1 : 0;
  out[1 + 0x79] = args.minDigitalCliffTauMin & 0xff;
  if (hasCapExt) {
    view.setBigUint64(1 + 0x80, args.maxPoolTvlCapMicro ?? 0n, true);
  }
  if (hasPrincipalSync) {
    view.setBigUint64(1 + 0x88, args.activeUnderwrittenPrincipalMicro!, true);
  }
  return out;
}

export function buildUpdateOpAmmPoolInstruction(
  accounts: {
    authority: PublicKey;
    opAmmPool: PublicKey;
    /** Optional read-only `GlobalConfig` PDA (`accounts[2]`) allowing rotated `global.admin_authority` to sync `pool.authority`. */
    globalConfig?: PublicKey;
  },
  args: UpdateOpAmmPoolArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.authority, true, false),
    toMeta(accounts.opAmmPool, false, true),
  ];
  if (accounts.globalConfig) {
    keys.push(toMeta(accounts.globalConfig, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeUpdateOpAmmPoolIx(args)),
  });
}

export interface InitFairGenesisAuctionArgs {
  auctionId: bigint;
  targetKind: number;
  bump?: number;
  authBump?: number;
  totalSupplyLots: bigint;
  anchorFloorPriceMicro: bigint;
  organicQuorumMicro: bigint;
  maxBidUsdcMicro: bigint;
  minSlotDelay: bigint;
  vestSlots: bigint;
  teeBondMicro: bigint;
  targetMintOrMarket: PublicKey | Uint8Array | string;
}

/** Encode `0x88 InitFairGenesisAuction` (`1 + 104 = 105 B`). */
export function encodeInitFairGenesisAuctionIx(args: InitFairGenesisAuctionArgs): Uint8Array {
  const out = new Uint8Array(1 + 104);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.InitFairGenesisAuction;
  view.setBigUint64(1 + 0x00, args.auctionId, true);
  out[1 + 0x08] = args.targetKind & 0xff;
  out[1 + 0x09] = (args.bump ?? 0) & 0xff;
  out[1 + 0x0a] = (args.authBump ?? 0) & 0xff;
  view.setBigUint64(1 + 0x10, args.totalSupplyLots, true);
  view.setBigUint64(1 + 0x18, args.anchorFloorPriceMicro, true);
  view.setBigUint64(1 + 0x20, args.organicQuorumMicro, true);
  view.setBigUint64(1 + 0x28, args.maxBidUsdcMicro, true);
  view.setBigUint64(1 + 0x30, args.minSlotDelay, true);
  view.setBigUint64(1 + 0x38, args.vestSlots, true);
  view.setBigUint64(1 + 0x40, args.teeBondMicro, true);
  out.set(pubkeyToBytes(args.targetMintOrMarket), 1 + 0x48);
  return out;
}

export function buildInitFairGenesisAuctionInstruction(
  accounts: {
    creator: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    usdcVault: PublicKey;
    tokenVault: PublicKey;
    creatorTokenAta: PublicKey;
    creatorUsdcAta: PublicKey;
    launchMint: PublicKey;
    usdcMint: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
    globalConfig: PublicKey;
  },
  args: InitFairGenesisAuctionArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.creator, true, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenVault, false, true),
    toMeta(accounts.creatorTokenAta, false, true),
    toMeta(accounts.creatorUsdcAta, false, true),
    toMeta(accounts.launchMint, false, false),
    toMeta(accounts.usdcMint, false, false),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
    toMeta(accounts.globalConfig, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeInitFairGenesisAuctionIx(args)),
  });
}

export interface CommitGenesisBidArgs {
  bidSeq: number;
  receiptBump?: number;
  escrowUsdcMicro: bigint;
  bidCommit: Uint8Array;
}

/** Encode `0x89 CommitGenesisBid` (`1 + 48 = 49 B`). */
export function encodeCommitGenesisBidIx(args: CommitGenesisBidArgs): Uint8Array {
  if (args.bidCommit.length !== 32) {
    throw new Error(`bidCommit must be 32 bytes, got ${args.bidCommit.length}`);
  }
  const out = new Uint8Array(1 + 48);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.CommitGenesisBid;
  view.setUint32(1 + 0x00, args.bidSeq >>> 0, true);
  out[1 + 0x04] = (args.receiptBump ?? 0) & 0xff;
  view.setBigUint64(1 + 0x08, args.escrowUsdcMicro, true);
  out.set(args.bidCommit, 1 + 0x10);
  return out;
}

export function buildCommitGenesisBidInstruction(
  accounts: {
    bidder: PublicKey;
    bidderUsdcAta: PublicKey;
    auctionPda: PublicKey;
    bidReceiptPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
    systemProgram?: PublicKey;
  },
  args: CommitGenesisBidArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.bidder, true, true),
    toMeta(accounts.bidderUsdcAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.bidReceiptPda, false, true),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
    toMeta(accounts.systemProgram ?? SYSTEM_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCommitGenesisBidIx(args)),
  });
}

/** Encode `0x8A CancelGenesisBid` (`1 + 4 = 5 B`). */
export function encodeCancelGenesisBidIx(bidSeq: number): Uint8Array {
  const out = new Uint8Array(1 + 4);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.CancelGenesisBid;
  view.setUint32(1, bidSeq >>> 0, true);
  return out;
}

export function buildCancelGenesisBidInstruction(
  accounts: {
    bidder: PublicKey;
    bidderUsdcAta: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    bidReceiptPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
  },
  bidSeq: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.bidder, true, true),
    toMeta(accounts.bidderUsdcAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.bidReceiptPda, false, true),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeCancelGenesisBidIx(bidSeq)),
  });
}

export interface FinalizeP1BucketEntryArgs {
  bucketIdx: number;
  amountUsdcMicro: bigint;
}

export interface FinalizeP1VrfCloseArgs {
  sumTreeRoot: Uint8Array;
  rootTotalEscrowMicro: bigint;
  vrfCloseSlot: bigint;
  rootBidCount: number;
  ed25519Ix?: number;
  belowFloorEscrowMicro?: bigint;
  buckets: readonly FinalizeP1BucketEntryArgs[];
}

/** Encode `0x8B FinalizeP1VrfClose` (`1 + 64 + buckets.length * 16 B`). */
export function encodeFinalizeP1VrfCloseIx(args: FinalizeP1VrfCloseArgs): Uint8Array {
  if (args.sumTreeRoot.length !== 32) {
    throw new Error(`sumTreeRoot must be 32 bytes, got ${args.sumTreeRoot.length}`);
  }
  const out = new Uint8Array(1 + 64 + args.buckets.length * 16);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.FinalizeP1VrfClose;
  out.set(args.sumTreeRoot, 1 + 0x00);
  view.setBigUint64(1 + 0x20, args.rootTotalEscrowMicro, true);
  view.setBigUint64(1 + 0x28, args.vrfCloseSlot, true);
  view.setUint32(1 + 0x30, args.rootBidCount >>> 0, true);
  out[1 + 0x34] = (args.ed25519Ix ?? NO_ED25519_IX) & 0xff;
  out[1 + 0x35] = args.buckets.length & 0xff;
  view.setBigUint64(1 + 0x38, args.belowFloorEscrowMicro ?? 0n, true);
  for (let i = 0; i < args.buckets.length; i += 1) {
    const base = 1 + 64 + i * 16;
    out[base] = args.buckets[i]!.bucketIdx & 0xff;
    view.setBigUint64(base + 8, args.buckets[i]!.amountUsdcMicro, true);
  }
  return out;
}

export function buildFinalizeP1VrfCloseInstruction(
  accounts: {
    relayer: PublicKey;
    auctionPda: PublicKey;
    globalConfig: PublicKey;
    sysvarInstructions?: PublicKey;
    clearingProgram?: PublicKey;
  },
  args: FinalizeP1VrfCloseArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.relayer, true, false),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.globalConfig, false, false),
    toMeta(accounts.sysvarInstructions ?? SYSVAR_INSTRUCTIONS_ID, false, false),
  ];
  if (accounts.clearingProgram) {
    keys.push(toMeta(accounts.clearingProgram, false, false));
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeFinalizeP1VrfCloseIx(args)),
  });
}

export interface SumTreeSiblingArgs {
  hash: Uint8Array;
  count: number;
  sumUsdcMicro: bigint;
}

export interface ChallengeTeeSettlementArgs {
  bidSeq: number;
  claimedBucketIdx: number;
  /** `0` = global mismatch, `1` = leaf omission/substitution, `2` = mis-bucketing reveal, `3` = phantom/cancelled leaf */
  mode: 0 | 1 | 2 | 3;
  /** `0` = empty/dummy leaf, `1` = active leaf (defaults to `1` when `mode === 2`, else `0`) */
  claimedLeafCount?: number;
  claimedEscrowMicro: bigint;
  leafIndex: number;
  siblings?: readonly SumTreeSiblingArgs[];
  /** Mode 1 optional 32-byte claimed bid commit (or raw leaf hash when `claimedLeafCount !== 1`) */
  claimedCommit32?: Uint8Array;
  /** Mode 1 optional 32-byte claimed bidder pubkey (appended after `claimedCommit32`) */
  claimedBidder32?: Uint8Array;
  /** Mode 1 optional `u32 LE` claimed bid_seq (appended after `claimedBidder32`) */
  claimedBidSeq?: number;
  /** Mode 2 reveal preimage (`ChallengeMisbucketReveal`: 8 B `maxPriceMicro` + 32 B `salt`) */
  misbucketReveal?: {
    maxPriceMicro: bigint;
    salt: Uint8Array;
  };
  /** Mode 3 (or Mode 2 / Mode 1 raw-leaf) 32-byte raw leaf hash */
  rawLeafHash32?: Uint8Array;
}

/**
 * Encode `0x8C ChallengeTeeSettlement` (`1 + 24 + siblings.length * 48 + mode-specific trailing bytes`).
 * Matches `crates/meridian-structured-core/src/payloads.rs::ChallengeTeeArgs` & `genesis_handlers.rs:765-825`.
 */
export function encodeChallengeTeeSettlementIx(args: ChallengeTeeSettlementArgs): Uint8Array {
  const siblings = args.siblings ?? [];
  const sibsEnd = 1 + 24 + siblings.length * 48;

  let trailingLen = 0;
  if (args.mode === 2) {
    if (args.misbucketReveal) {
      if (args.misbucketReveal.salt.length !== 32) {
        throw new Error(`misbucketReveal.salt must be 32 bytes, got ${args.misbucketReveal.salt.length}`);
      }
      trailingLen = 40;
      if (args.rawLeafHash32) {
        if (args.rawLeafHash32.length !== 32) {
          throw new Error(`rawLeafHash32 must be 32 bytes, got ${args.rawLeafHash32.length}`);
        }
        trailingLen = 72;
      }
    }
  } else if (args.mode === 3) {
    const raw32 = args.rawLeafHash32 ?? args.claimedCommit32;
    if (raw32) {
      if (raw32.length !== 32) {
        throw new Error(`rawLeafHash32 must be 32 bytes, got ${raw32.length}`);
      }
      trailingLen = 32;
    }
  } else {
    const first32 = args.claimedCommit32 ?? args.rawLeafHash32;
    if (first32 && first32.length !== 32) {
      throw new Error(`claimedCommit32 must be 32 bytes, got ${first32.length}`);
    }
    if (args.claimedBidder32 && args.claimedBidder32.length !== 32) {
      throw new Error(`claimedBidder32 must be 32 bytes, got ${args.claimedBidder32.length}`);
    }
    if (args.claimedBidSeq !== undefined) {
      trailingLen = 68;
    } else if (args.claimedBidder32) {
      trailingLen = 64;
    } else if (first32) {
      trailingLen = 32;
    }
  }

  const out = new Uint8Array(sibsEnd + trailingLen);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.ChallengeTeeSettlement;
  view.setUint32(1 + 0x00, args.bidSeq >>> 0, true);
  out[1 + 0x04] = args.claimedBucketIdx & 0xff;
  out[1 + 0x05] = siblings.length & 0xff;
  out[1 + 0x06] = args.mode & 0xff;
  out[1 + 0x07] = (args.claimedLeafCount ?? (args.mode === 2 ? 1 : 0)) & 0xff;
  view.setBigUint64(1 + 0x08, args.claimedEscrowMicro, true);
  view.setUint32(1 + 0x10, args.leafIndex >>> 0, true);
  for (let i = 0; i < siblings.length; i += 1) {
    const s = siblings[i]!;
    if (s.hash.length !== 32) throw new Error(`sibling[${i}].hash must be 32 bytes`);
    const base = 1 + 24 + i * 48;
    out.set(s.hash, base);
    view.setUint32(base + 32, s.count >>> 0, true);
    view.setBigUint64(base + 40, s.sumUsdcMicro, true);
  }

  if (args.mode === 2 && args.misbucketReveal) {
    view.setBigUint64(sibsEnd, args.misbucketReveal.maxPriceMicro, true);
    out.set(args.misbucketReveal.salt, sibsEnd + 8);
    if (args.rawLeafHash32) {
      out.set(args.rawLeafHash32, sibsEnd + 40);
    }
  } else if (args.mode === 3) {
    const raw32 = args.rawLeafHash32 ?? args.claimedCommit32;
    if (raw32) {
      out.set(raw32, sibsEnd);
    }
  } else if (trailingLen > 0) {
    const first32 = args.claimedCommit32 ?? args.rawLeafHash32;
    if (first32) {
      out.set(first32, sibsEnd);
    }
    if (args.claimedBidder32) {
      out.set(args.claimedBidder32, sibsEnd + 32);
    }
    if (args.claimedBidSeq !== undefined) {
      view.setUint32(sibsEnd + 64, args.claimedBidSeq >>> 0, true);
    }
  }
  return out;
}

export function buildChallengeTeeSettlementInstruction(
  accounts: {
    challenger: PublicKey;
    challengerUsdcAta: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    bidReceiptPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
  },
  args: ChallengeTeeSettlementArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.challenger, true, true),
    toMeta(accounts.challengerUsdcAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.bidReceiptPda, false, false),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeChallengeTeeSettlementIx(args)),
  });
}

export interface RevealBidItemArgs {
  bidSeq: number;
  maxPriceMicro: bigint;
  salt: Uint8Array;
}

export interface RevealAndClearGenesisBatchArgs {
  finalizeEpoch: number;
  items: readonly RevealBidItemArgs[];
}

/** Encode `0x8D RevealAndClearGenesisBatch` (`1 + 8 + items.length * 48 B`). */
export function encodeRevealAndClearGenesisBatchIx(
  args: RevealAndClearGenesisBatchArgs
): Uint8Array {
  const out = new Uint8Array(1 + 8 + args.items.length * 48);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.RevealAndClearGenesisBatch;
  view.setUint16(1 + 0x00, args.items.length & 0xffff, true);
  out[1 + 0x02] = args.finalizeEpoch & 0xff;
  for (let i = 0; i < args.items.length; i += 1) {
    const item = args.items[i]!;
    if (item.salt.length !== 32) throw new Error(`item[${i}].salt must be 32 bytes`);
    const base = 1 + 8 + i * 48;
    view.setUint32(base, item.bidSeq >>> 0, true);
    view.setBigUint64(base + 8, item.maxPriceMicro, true);
    out.set(item.salt, base + 16);
  }
  return out;
}

export function buildRevealAndClearGenesisBatchInstruction(
  accounts: {
    caller: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
    /** Optional writable caller USDC ATA at `keys[5]` for `FinalizeEpoch.TeeOfflineSlash (5)` with `items.length === 0`. */
    callerUsdcAta?: PublicKey;
    /** Ordered pairs `[GenesisBidReceipt[W], bidderUsdcAta[W]]` matching `args.items`. */
    bidAccountPairs?: readonly { bidReceiptPda: PublicKey; bidderUsdcAta: PublicKey }[];
  },
  args: RevealAndClearGenesisBatchArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.caller, true, false),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  if (
    args.finalizeEpoch === FinalizeEpoch.TeeOfflineSlash &&
    args.items.length === 0 &&
    accounts.callerUsdcAta
  ) {
    keys.push(toMeta(accounts.callerUsdcAta, false, true));
  } else {
    for (const pair of accounts.bidAccountPairs ?? []) {
      keys.push(toMeta(pair.bidReceiptPda, false, true), toMeta(pair.bidderUsdcAta, false, true));
    }
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeRevealAndClearGenesisBatchIx(args)),
  });
}

/** Convenience wrapper for `0x8D(0xFE)` sweeping unrevealed bids in Settled phase. */
export function buildDisposeUnrevealedSettledBatchInstruction(
  accounts: {
    caller: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
    bidAccountPairs: readonly { bidReceiptPda: PublicKey; bidderUsdcAta: PublicKey }[];
  },
  items: readonly RevealBidItemArgs[],
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  return buildRevealAndClearGenesisBatchInstruction(
    accounts,
    { finalizeEpoch: FinalizeEpoch.DisposeUnrevealedSettled, items },
    programId
  );
}

export interface EarlySellGenesisAllocationArgs {
  bidSeq: number;
  lotsToSell: bigint;
  minUsdcOutMicro?: bigint;
}

/** Encode `0x8E EarlySellGenesisAllocation` (`1 + 24 = 25 B`). */
export function encodeEarlySellGenesisAllocationIx(
  args: EarlySellGenesisAllocationArgs
): Uint8Array {
  const out = new Uint8Array(1 + 24);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.EarlySellGenesisAllocation;
  view.setUint32(1 + 0x00, args.bidSeq >>> 0, true);
  view.setBigUint64(1 + 0x08, args.lotsToSell, true);
  view.setBigUint64(1 + 0x10, args.minUsdcOutMicro ?? 0n, true);
  return out;
}

export function buildEarlySellGenesisAllocationInstruction(
  accounts: {
    bidder: PublicKey;
    bidderUsdcAta: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    bidReceiptPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
  },
  args: EarlySellGenesisAllocationArgs,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.bidder, true, true),
    toMeta(accounts.bidderUsdcAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.bidReceiptPda, false, true),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeEarlySellGenesisAllocationIx(args)),
  });
}

/** Encode `0x8F ClaimVestedGenesisTokens` (`1 + 4 = 5 B`). */
export function encodeClaimVestedGenesisTokensIx(bidSeq: number): Uint8Array {
  const out = new Uint8Array(1 + 4);
  const view = new DataView(out.buffer);
  out[0] = StructuredOpcode.ClaimVestedGenesisTokens;
  view.setUint32(1, bidSeq >>> 0, true);
  return out;
}

export function buildClaimVestedGenesisTokensInstruction(
  accounts: {
    bidder: PublicKey;
    bidderTokenAta: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    bidReceiptPda: PublicKey;
    tokenVault: PublicKey;
    tokenProgram?: PublicKey;
  },
  bidSeq: number,
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.bidder, true, true),
    toMeta(accounts.bidderTokenAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.bidReceiptPda, false, true),
    toMeta(accounts.tokenVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeClaimVestedGenesisTokensIx(bidSeq)),
  });
}

/** Encode `0x90 ClaimTeeBond` (`1 B` exact). */
export function encodeClaimTeeBondIx(): Uint8Array {
  return Uint8Array.of(StructuredOpcode.ClaimTeeBond);
}

export function buildClaimTeeBondInstruction(
  accounts: {
    creator: PublicKey;
    creatorUsdcAta: PublicKey;
    auctionPda: PublicKey;
    auctionAuthPda: PublicKey;
    usdcVault: PublicKey;
    tokenProgram?: PublicKey;
    /** Optional creator launch-token reclaim pair on `GENESIS_PHASE_ABORTED` (`[tokenVault(W), creatorTokenAta(W)]`) */
    tokenReclaimAccounts?: {
      tokenVault: PublicKey;
      creatorTokenAta: PublicKey;
    };
    /** Optional protocol treasury sweep pair on `GENESIS_PHASE_ABORTED` (`[globalConfig(R), insuranceVault(W)]`) */
    protocolTreasuryAccounts?: {
      globalConfig: PublicKey;
      insuranceVault: PublicKey;
    };
  },
  programId: PublicKey = STRUCTURED_PROGRAM_ID
): TransactionInstruction {
  const keys: AccountMeta[] = [
    toMeta(accounts.creator, true, false),
    toMeta(accounts.creatorUsdcAta, false, true),
    toMeta(accounts.auctionPda, false, true),
    toMeta(accounts.auctionAuthPda, false, false),
    toMeta(accounts.usdcVault, false, true),
    toMeta(accounts.tokenProgram ?? SPL_TOKEN_PROGRAM_ID, false, false),
  ];
  if (accounts.tokenReclaimAccounts) {
    keys.push(
      toMeta(accounts.tokenReclaimAccounts.tokenVault, false, true),
      toMeta(accounts.tokenReclaimAccounts.creatorTokenAta, false, true)
    );
  }
  if (accounts.protocolTreasuryAccounts) {
    keys.push(
      toMeta(accounts.protocolTreasuryAccounts.globalConfig, false, false),
      toMeta(accounts.protocolTreasuryAccounts.insuranceVault, false, true)
    );
  }
  return new TransactionInstruction({
    programId,
    keys,
    data: toIxBuffer(encodeClaimTeeBondIx()),
  });
}

// ============================================================================
// BILATERAL MAKER RFQ QUOTE (`184 B`) SIGNING & `0xFFFF` ED25519 PRECOMPILE
// ============================================================================

const rfqTextEncoder = new TextEncoder();

export function buildStructuredRfqQuoteMsg(params: {
  seriesPubkey: PublicKey | Uint8Array | string;
  makerPubkey: PublicKey | Uint8Array | string;
  takerPubkey?: PublicKey | Uint8Array | string;
  side: 0 | 1;
  shares: bigint;
  quoteSpreadMicro: bigint;
  expiryTsS: bigint;
  nonce: bigint;
  programId?: PublicKey | Uint8Array | string;
}): Uint8Array {
  return encodeStructuredRfqQuoteMsg({
    domain: rfqTextEncoder.encode(RFQ_DOMAIN_PREFIX),
    programId: params.programId
      ? pubkeyToBytes(params.programId)
      : MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
    seriesPubkey: pubkeyToBytes(params.seriesPubkey),
    makerPubkey: pubkeyToBytes(params.makerPubkey),
    takerPubkey: params.takerPubkey ? pubkeyToBytes(params.takerPubkey) : new Uint8Array(32),
    side: params.side,
    shares: params.shares,
    quoteSpreadMicro: params.quoteSpreadMicro,
    expiryTsS: params.expiryTsS,
    nonce: params.nonce,
  });
}

export function signStructuredRfqQuote(
  message: Uint8Array,
  makerSecretKey32Or64: Uint8Array
): { signature: Uint8Array; publicKey: Uint8Array; message: Uint8Array } {
  if (message.length !== 184) {
    throw new Error(`StructuredRfqQuoteMsg must be 184 bytes, got ${message.length}`);
  }
  const secret32 =
    makerSecretKey32Or64.length === 64
      ? makerSecretKey32Or64.subarray(0, 32)
      : makerSecretKey32Or64;
  if (secret32.length !== 32) {
    throw new Error(`Expected 32-byte or 64-byte Ed25519 secret key, got ${makerSecretKey32Or64.length}`);
  }
  const publicKey = ed25519.getPublicKey(secret32);
  const signature = ed25519.sign(message, secret32);
  return { signature, publicKey, message };
}

export function buildRfqEd25519VerifyIx(params: {
  makerPubkey: PublicKey | Uint8Array | string;
  signature: Uint8Array;
  message: Uint8Array;
}): TransactionInstruction {
  if (params.message.length !== 184) {
    throw new Error(`StructuredRfqQuoteMsg must be 184 bytes, got ${params.message.length}`);
  }
  const data = buildEd25519SigVerifyIxData([
    {
      publicKey: pubkeyToBytes(params.makerPubkey),
      signature: params.signature,
      message: params.message,
    },
  ]);
  return new TransactionInstruction({
    programId: ED25519_PROGRAM_ID,
    keys: [],
    data: toIxBuffer(data),
  });
}
