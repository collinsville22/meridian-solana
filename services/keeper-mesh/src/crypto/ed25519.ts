import { Keypair } from "@solana/web3.js";
import {
  SELF_INSTRUCTION_INDEX,
  buildEd25519SigVerifyIxData,
  signEd25519 as sdkSignEd25519,
  verifyEd25519 as sdkVerifyEd25519,
  type Ed25519SigEntry,
} from "@meridian/sdk/instructions";
import { ED25519_PROGRAM_ID } from "@meridian/sdk/pda";

/** Native Solana `Ed25519SigVerify111111111111111111111111111` 32-byte program ID. */
export const ED25519_PROGRAM_ID_BYTES = ED25519_PROGRAM_ID.toBytes();

export interface Ed25519Keypair {
  readonly publicKeyBytes: Uint8Array;
  readonly secretKey32: Uint8Array;
  readonly keypair: Keypair;
}

export type Ed25519VerifyEntry = Ed25519SigEntry;

export interface ParsedEd25519Entry {
  readonly signatureOffset: number;
  readonly signatureInstructionIndex: number;
  readonly publicKeyOffset: number;
  readonly publicKeyInstructionIndex: number;
  readonly messageDataOffset: number;
  readonly messageDataSize: number;
  readonly messageInstructionIndex: number;
  readonly publicKey: Uint8Array;
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
  readonly valid: boolean;
}

/** Derive a deterministic Solana Ed25519 keypair from a 32-byte seed. */
export function deriveEd25519KeypairFromSeed(seed32: Uint8Array): Ed25519Keypair {
  if (seed32.length !== 32) {
    throw new RangeError(`Expected 32-byte Ed25519 seed, got ${seed32.length}`);
  }
  const keypair = Keypair.fromSeed(seed32);
  return {
    publicKeyBytes: keypair.publicKey.toBytes(),
    secretKey32: new Uint8Array(seed32),
    keypair,
  };
}

/** Derive a deterministic Ed25519 keypair from a single tag byte + index. */
export function deriveSeededKeypair(tagByte: number, index = 0): Ed25519Keypair {
  const seed = new Uint8Array(32);
  seed.fill(tagByte & 0xff);
  seed[0] = (tagByte ^ (index * 37)) & 0xff;
  seed[31] = (index + 1) & 0xff;
  return deriveEd25519KeypairFromSeed(seed);
}

/** Generate a fresh random Ed25519 keypair. */
export function generateEd25519Keypair(): Ed25519Keypair {
  const keypair = Keypair.generate();
  return {
    publicKeyBytes: keypair.publicKey.toBytes(),
    secretKey32: new Uint8Array(keypair.secretKey.subarray(0, 32)),
    keypair,
  };
}

/** Sign arbitrary bytes with a 32-byte Ed25519 secret seed using `@meridian/sdk`. */
export function signEd25519(message: Uint8Array, secretKey32: Uint8Array): Uint8Array {
  return sdkSignEd25519(message, secretKey32).signature;
}

/** Verify a 64-byte Ed25519 signature against a 32-byte raw public key using `@meridian/sdk`. */
export function verifyEd25519(
  message: Uint8Array,
  signature64: Uint8Array,
  publicKey32: Uint8Array,
): boolean {
  if (signature64.length !== 64 || publicKey32.length !== 32) {
    return false;
  }
  if (isAllZero(publicKey32) || isAllZero(signature64)) {
    return false;
  }
  try {
    return sdkVerifyEd25519(signature64, message, publicKey32);
  } catch {
    return false;
  }
}

export function isAllZero(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0) return false;
  }
  return true;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Build an `Ed25519SigVerify111111111111111111111111111` instruction data payload via `@meridian/sdk`
 * (or custom instructionIndex for anti-malleability negative testing).
 */
export function buildEd25519SigVerifyData(
  entries: readonly Ed25519VerifyEntry[],
  instructionIndex = SELF_INSTRUCTION_INDEX,
): Uint8Array {
  if (instructionIndex === SELF_INSTRUCTION_INDEX) {
    return buildEd25519SigVerifyIxData(entries);
  }
  const out = buildEd25519SigVerifyIxData(entries);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  for (let i = 0; i < entries.length; i++) {
    const hPos = 2 + i * 14;
    view.setUint16(hPos + 2, instructionIndex, true);
    view.setUint16(hPos + 6, instructionIndex, true);
    view.setUint16(hPos + 12, instructionIndex, true);
  }
  return out;
}

/**
 * Parse and cryptographically verify every signature inside an `Ed25519SigVerify` payload,
 * enforcing `0xFFFF` self-instruction offsets on all 3 offset fields.
 */
export function parseAndVerifyEd25519IxData(ixData: Uint8Array): ParsedEd25519Entry[] {
  if (ixData.length < 2) {
    throw new Error("Invalid Ed25519SigVerify buffer: too short");
  }
  const numSigs = ixData[0]!;
  const padding = ixData[1]!;
  if (numSigs === 0 || padding !== 0) {
    throw new Error(`Invalid Ed25519SigVerify header: numSigs=${numSigs}, padding=${padding}`);
  }
  const minPayloadOffset = 2 + numSigs * 14;
  if (ixData.length < minPayloadOffset) {
    throw new Error("Invalid Ed25519SigVerify buffer: truncated header table");
  }

  const view = new DataView(ixData.buffer, ixData.byteOffset, ixData.byteLength);
  const out: ParsedEd25519Entry[] = [];

  for (let i = 0; i < numSigs; i++) {
    const h = 2 + i * 14;
    const sigOff = view.getUint16(h + 0, true);
    const sigIxIdx = view.getUint16(h + 2, true);
    const pkOff = view.getUint16(h + 4, true);
    const pkIxIdx = view.getUint16(h + 6, true);
    const msgOff = view.getUint16(h + 8, true);
    const msgSize = view.getUint16(h + 10, true);
    const msgIxIdx = view.getUint16(h + 12, true);

    if (
      sigIxIdx !== SELF_INSTRUCTION_INDEX ||
      pkIxIdx !== SELF_INSTRUCTION_INDEX ||
      msgIxIdx !== SELF_INSTRUCTION_INDEX
    ) {
      throw new Error(
        `Malleable Ed25519 instruction index at slot ${i}: sig=${sigIxIdx}, pk=${pkIxIdx}, msg=${msgIxIdx}`,
      );
    }
    if (
      sigOff < minPayloadOffset ||
      pkOff < minPayloadOffset ||
      msgOff < minPayloadOffset ||
      sigOff + 64 > ixData.length ||
      pkOff + 32 > ixData.length ||
      msgOff + msgSize > ixData.length
    ) {
      throw new Error(`Out-of-bounds Ed25519 offsets at slot ${i}`);
    }

    const signature = ixData.slice(sigOff, sigOff + 64);
    const publicKey = ixData.slice(pkOff, pkOff + 32);
    const message = ixData.slice(msgOff, msgOff + msgSize);
    const valid = verifyEd25519(message, signature, publicKey);

    out.push({
      signatureOffset: sigOff,
      signatureInstructionIndex: sigIxIdx,
      publicKeyOffset: pkOff,
      publicKeyInstructionIndex: pkIxIdx,
      messageDataOffset: msgOff,
      messageDataSize: msgSize,
      messageInstructionIndex: msgIxIdx,
      publicKey,
      signature,
      message,
      valid,
    });
  }

  return out;
}

/**
 * Serialize a single-instruction `Sysvar1nstructions` account buffer (instruction 0 = Ed25519SigVerify),
 * matching `programs/meridian-program/src/ed25519.rs::write_single_sysvar_instructions`.
 */
export function buildSingleSysvarInstructions(
  ixData: Uint8Array,
  programId32: Uint8Array = ED25519_PROGRAM_ID_BYTES,
): Uint8Array {
  if (programId32.length !== 32) {
    throw new RangeError("programId32 must be 32 bytes");
  }
  const totalLen = 42 + ixData.length;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer);
  view.setUint16(0, 1, true);
  view.setUint16(2, 4, true);
  view.setUint16(4, 0, true);
  out.set(programId32, 6);
  view.setUint16(38, ixData.length, true);
  out.set(ixData, 40);
  view.setUint16(40 + ixData.length, 1, true);
  return out;
}
