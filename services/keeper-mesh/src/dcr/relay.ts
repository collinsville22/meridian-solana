import { Keypair } from "@solana/web3.js";
import {
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_FINALIZED,
  DCR_STATE_UNRESOLVED,
} from "@meridian/sdk/codecs";
import {
  buildEd25519SigVerifyData,
  buildSingleSysvarInstructions,
  bytesEqual,
  deriveEd25519KeypairFromSeed,
  deriveSeededKeypair,
  parseAndVerifyEd25519IxData,
  signEd25519,
  verifyEd25519,
  type Ed25519Keypair,
} from "../crypto/ed25519";
import {
  computeResolutionSpecHash,
  DCR_ATTESTATION_MSG_LEN,
  deserializeDcrAttestationMessage,
  encodeChallengeDcrProposalIxBytes,
  encodeFinalizeDcrResolutionIxBytes,
  encodeSubmitDcrFastTrackIxBytes,
  evaluateDcrCircuitBreaker,
  serializeDcrAttestationMessage,
  sha256Bytes,
  type CircuitBreakerEvaluation,
  type DcrOutcomeBps,
  type ResolutionSpecV1,
} from "./attestation";

export {
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_FINALIZED,
  DCR_STATE_UNRESOLVED,
};

export interface TeeEnclaveSignature {
  readonly enclaveIndex: number;
  readonly publicKey: Uint8Array;
  readonly signature: Uint8Array;
  readonly message: Uint8Array;
}

export interface DcrMarketSnapshot {
  readonly marketId: number;
  readonly marketPubkeyStr: string;
  readonly marketPubkeyBytes: Uint8Array;
  readonly resolutionKind: number;
  readonly dcrState: number;
  readonly marketStatus: number;
  readonly expiryTsS: bigint;
  readonly lastLazerTsUs: bigint;
  readonly resolutionSpecHash: Uint8Array;
  readonly vwapPrice300sBps: number;
  readonly openInterestLots: bigint;
  readonly oiWindowStartLots: bigint;
  readonly fastTrackUnlockTsS: bigint;
  readonly proposedOutcomeBps: number;
  /** Simplex group metadata (`[G3.8c-P1-1]`) for non-anchor `0x23` finalization. */
  readonly simplex?: {
    readonly enabled: boolean;
    readonly groupId: number;
    readonly nOutcomes: number;
    readonly outcomeIdx: number;
    readonly anchorMarketId: number;
  };
}

export interface DcrFastTrackPackage {
  readonly marketId: number;
  readonly outcomeBps: DcrOutcomeBps;
  readonly evidenceHash: Uint8Array;
  readonly attestationMessage: Uint8Array; // Exactly 122 bytes
  readonly signerBitmask: number;
  readonly quorumCount: number;
  readonly escalatedToUnanimous5Of5: boolean;
  readonly circuitBreaker: CircuitBreakerEvaluation;
  readonly signatures: readonly TeeEnclaveSignature[];
  readonly ed25519IxData: Uint8Array;
  readonly sysvarInstructionsData: Uint8Array;
  readonly submitFastTrackIxData: Uint8Array;
}

/**
 * Intel SGX/TDX TEE Enclave node holding one Ed25519 identity
 * matching `GlobalConfig.tee_enclave_signers[enclaveIndex]`.
 */
export class TeeEnclaveSignerNode {
  readonly enclaveIndex: number;
  readonly keypair: Ed25519Keypair;

  constructor(enclaveIndex: number, keypair?: Ed25519Keypair) {
    if (enclaveIndex < 0 || enclaveIndex >= 5) {
      throw new RangeError(`enclaveIndex must be in 0..4, got ${enclaveIndex}`);
    }
    this.enclaveIndex = enclaveIndex;
    this.keypair = keypair ?? deriveSeededKeypair(0xa1 + enclaveIndex, enclaveIndex);
  }

  /** Verify `ResolutionSpecV1` hash, canonicalize evidence body, and sign the 122B `DcrAttestationMessage`. */
  attestOutcome(params: {
    readonly marketPubkeyBytes: Uint8Array;
    readonly expectedSpecHash: Uint8Array;
    readonly spec?: ResolutionSpecV1;
    readonly specCanonicalJson?: string;
    readonly evidenceBody: Uint8Array | string;
    readonly attestationTsS: bigint;
    readonly outcomeBps: DcrOutcomeBps;
  }): TeeEnclaveSignature {
    if (params.specCanonicalJson !== undefined) {
      const actualHash = sha256Bytes(params.specCanonicalJson);
      if (!bytesEqual(actualHash, params.expectedSpecHash)) {
        throw new Error(
          `Enclave ${this.enclaveIndex}: canonical ResolutionSpecV1 SHA-256 mismatch vs MarketState.resolution_spec_hash`,
        );
      }
    } else if (params.spec) {
      const canonicalHash = computeResolutionSpecHash(params.spec);
      const rawJsonHash = sha256Bytes(JSON.stringify(params.spec));
      if (
        !bytesEqual(canonicalHash, params.expectedSpecHash) &&
        !bytesEqual(rawJsonHash, params.expectedSpecHash)
      ) {
        throw new Error(
          `Enclave ${this.enclaveIndex}: ResolutionSpecV1 SHA-256 mismatch vs MarketState.resolution_spec_hash`,
        );
      }
    }

    const evidenceHash = sha256Bytes(params.evidenceBody);
    const message = serializeDcrAttestationMessage({
      marketPubkey: params.marketPubkeyBytes,
      resolutionSpecHash: params.expectedSpecHash,
      evidenceHash,
      attestationTsS: params.attestationTsS,
      outcomeBps: params.outcomeBps,
    });
    if (message.length !== DCR_ATTESTATION_MSG_LEN) {
      throw new Error(`Expected 122B attestation message, got ${message.length}`);
    }

    const signature = signEd25519(message, this.keypair.secretKey32);
    return {
      enclaveIndex: this.enclaveIndex,
      publicKey: this.keypair.publicKeyBytes,
      signature,
      message,
    };
  }
}

/**
 * Parse `MERIDIAN_TEE_SECRET_KEYS` into 5 real Ed25519 `TeeEnclaveSignerNode` instances (`[P1-10]`).
 *
 * Accepts either:
 * - JSON array of 5 keys (each a 64-byte number array, 128-char hex string, or base64 64-byte secret key), OR
 * - Comma-separated list of 5 hex/base64 secret keys.
 *
 * When `strict64Byte` is true (Mainnet), strictly enforces 64-byte Solana Ed25519 secret keys
 * validated via `Keypair.fromSecretKey` and requires 5 distinct public keys!
 */
export function parseTeeEnclaveSecretKeys(
  rawEnv: string,
  strict64Byte = false,
): readonly TeeEnclaveSignerNode[] {
  const trimmed = rawEnv.trim();
  if (!trimmed) {
    throw new Error("MERIDIAN_TEE_SECRET_KEYS is empty");
  }
  let entries: unknown[];
  if (trimmed.startsWith("[")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new Error(`Invalid JSON in MERIDIAN_TEE_SECRET_KEYS: ${String(err)}`);
    }
    if (!Array.isArray(parsed)) {
      throw new Error("MERIDIAN_TEE_SECRET_KEYS JSON must be an array of 5 secret keys");
    }
    entries = parsed;
  } else {
    entries = trimmed
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  if (entries.length !== 5) {
    throw new Error(
      `MERIDIAN_TEE_SECRET_KEYS must contain exactly 5 enclave secret keys, got ${entries.length}`,
    );
  }

  const decodeOne = (entry: unknown, idx: number): Uint8Array => {
    if (Array.isArray(entry)) {
      const bytes = new Uint8Array(entry.length);
      for (let i = 0; i < entry.length; i++) {
        const v = Number(entry[i]);
        if (!Number.isInteger(v) || v < 0 || v > 255) {
          throw new Error(`MERIDIAN_TEE_SECRET_KEYS[${idx}] contains invalid byte at index ${i}`);
        }
        bytes[i] = v;
      }
      return bytes;
    }
    if (typeof entry === "string") {
      const s = entry.trim().replace(/^0x/i, "");
      if (/^[0-9a-fA-F]+$/.test(s) && s.length % 2 === 0 && (s.length === 128 || s.length === 64)) {
        const bytes = new Uint8Array(s.length / 2);
        for (let i = 0; i < bytes.length; i++) {
          bytes[i] = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16);
        }
        return bytes;
      }
      return new Uint8Array(Buffer.from(entry.trim(), "base64"));
    }
    throw new Error(`MERIDIAN_TEE_SECRET_KEYS[${idx}] must be a byte array, hex string, or base64 string`);
  };

  const seenPubkeys = new Set<string>();
  const nodes: TeeEnclaveSignerNode[] = [];
  for (let idx = 0; idx < 5; idx++) {
    const raw = decodeOne(entries[idx], idx);
    let kp: Ed25519Keypair;
    if (raw.length === 64) {
      const solKp = Keypair.fromSecretKey(raw, { skipValidation: false });
      kp = {
        publicKeyBytes: solKp.publicKey.toBytes(),
        secretKey32: new Uint8Array(raw.subarray(0, 32)),
        keypair: solKp,
      };
    } else if (!strict64Byte && raw.length === 32) {
      kp = deriveEd25519KeypairFromSeed(raw);
    } else {
      throw new Error(
        `MERIDIAN_TEE_SECRET_KEYS[${idx}] must be a valid ${strict64Byte ? "64-byte" : "64-byte (or 32-byte seed)"} Ed25519 secret key, got ${raw.length} bytes`,
      );
    }
    const pkB58 = kp.keypair.publicKey.toBase58();
    if (seenPubkeys.has(pkB58)) {
      throw new Error(`MERIDIAN_TEE_SECRET_KEYS contains duplicate enclave public key: ${pkB58}`);
    }
    seenPubkeys.add(pkB58);
    nodes.push(new TeeEnclaveSignerNode(idx, kp));
  }
  return nodes;
}

/**
 * 3-of-5 (with smart 5-of-5 upset escalation) TEE Enclave DCR Relay (`0x21..0x23`).
 */
export class DcrEnclaveRelay {
  private enclaves: readonly TeeEnclaveSignerNode[];
  readonly quorumThreshold: number;
  public totalProposalsBuilt = 0;
  public totalChallengesBuilt = 0;
  public totalFinalizationsBuilt = 0;

  constructor(enclaves?: readonly TeeEnclaveSignerNode[], quorumThreshold = 3) {
    this.enclaves =
      enclaves ??
      ([0, 1, 2, 3, 4].map((idx) => new TeeEnclaveSignerNode(idx)) as readonly TeeEnclaveSignerNode[]);
    if (this.enclaves.length !== 5) {
      throw new RangeError(`Expected 5 TEE enclave nodes, got ${this.enclaves.length}`);
    }
    this.quorumThreshold = Math.max(3, Math.min(5, quorumThreshold));
  }

  setEnclaves(enclaves: readonly TeeEnclaveSignerNode[]): void {
    if (enclaves.length !== 5) {
      throw new RangeError(`Expected 5 TEE enclave nodes, got ${enclaves.length}`);
    }
    this.enclaves = enclaves;
  }

  getEnclavePublicKeys(): Uint8Array[] {
    return this.enclaves.map((e) => e.keypair.publicKeyBytes);
  }

  /**
   * Smart Quorum Escalation (`ARCHITECTURE.md` Section 3.2):
   * If `|outcomeBps - vwap300sBps| > 7500 bps` (`Cond_B`), gather all 5-of-5 unanimous signatures
   * when available so genuine surprise events pass Fast-Track without triggering a split-quorum freeze.
   */
  selectRequiredSignerIndices(
    outcomeBps: DcrOutcomeBps,
    vwap300sBps: number,
    explicitIndices?: readonly number[],
  ): { indices: number[]; escalated: boolean } {
    const deltaDiv = Math.abs(outcomeBps - vwap300sBps);
    const escalated = deltaDiv > 7_500;
    if (explicitIndices) {
      return { indices: [...explicitIndices], escalated };
    }
    const targetCount = escalated ? 5 : this.quorumThreshold;
    const indices: number[] = [];
    for (let i = 0; i < targetCount; i++) {
      indices.push(i);
    }
    return { indices, escalated };
  }

  /**
   * Gather M-of-5 Ed25519 enclave signatures over the 122B `DcrAttestationMessage`,
   * verify distinct enclave identities and `0xFFFF` precompile encoding, evaluate the
   * two-factor `CircuitBreakerFrozen` guard, and build `0x21 SubmitDcrFastTrack`.
   */
  buildFastTrackProposal(params: {
    readonly market: DcrMarketSnapshot;
    readonly outcomeBps: DcrOutcomeBps;
    readonly evidenceBody: Uint8Array | string;
    readonly spec?: ResolutionSpecV1;
    readonly specCanonicalJson?: string;
    readonly attestationTsS?: bigint;
    readonly signerIndices?: readonly number[];
    readonly trustedEnclaveKeys?: readonly Uint8Array[];
  }): DcrFastTrackPackage {
    const { market, outcomeBps, evidenceBody } = params;
    const trustedKeys = params.trustedEnclaveKeys ?? this.getEnclavePublicKeys();
    const attestationTsS =
      params.attestationTsS ??
      (market.lastLazerTsUs > 0n ? market.lastLazerTsUs / 1_000_000n : BigInt(Math.floor(Date.now() / 1000)));

    const { indices, escalated } = this.selectRequiredSignerIndices(
      outcomeBps,
      market.vwapPrice300sBps,
      params.signerIndices,
    );

    const collected: TeeEnclaveSignature[] = [];
    let signerBitmask = 0;
    let firstMessage: Uint8Array | null = null;

    for (const idx of indices) {
      const node = this.enclaves[idx];
      if (!node) {
        throw new RangeError(`Invalid TEE enclave index ${idx}`);
      }
      const sig = node.attestOutcome({
        marketPubkeyBytes: market.marketPubkeyBytes,
        expectedSpecHash: market.resolutionSpecHash,
        spec: params.spec,
        specCanonicalJson: params.specCanonicalJson,
        evidenceBody,
        attestationTsS,
        outcomeBps,
      });

      const trustedIdx = trustedKeys.findIndex((k) => bytesEqual(k, sig.publicKey));
      if (trustedIdx < 0) {
        throw new Error(`Enclave signer ${idx} not in trusted tee_enclave_signers`);
      }
      const bit = 1 << trustedIdx;
      if ((signerBitmask & bit) !== 0) {
        throw new Error(`Duplicate TEE enclave signer replay detected at index ${trustedIdx}`);
      }
      if (!verifyEd25519(sig.message, sig.signature, sig.publicKey)) {
        throw new Error(`Ed25519 signature verification failed for enclave ${idx}`);
      }
      if (firstMessage === null) {
        firstMessage = sig.message;
      } else if (!bytesEqual(firstMessage, sig.message)) {
        throw new Error("Enclave attestation message mismatch across quorum");
      }

      signerBitmask |= bit;
      collected.push(sig);
    }

    const quorumCount = collected.length;
    if (quorumCount < this.quorumThreshold || firstMessage === null) {
      throw new Error(`Insufficient TEE quorum: got ${quorumCount}, need ${this.quorumThreshold}`);
    }

    const decoded = deserializeDcrAttestationMessage(firstMessage);
    const ed25519IxData = buildEd25519SigVerifyData(
      collected.map((c) => ({
        publicKey: c.publicKey,
        signature: c.signature,
        message: c.message,
      })),
    );
    const parsedEntries = parseAndVerifyEd25519IxData(ed25519IxData);
    if (parsedEntries.length !== quorumCount || parsedEntries.some((e) => !e.valid)) {
      throw new Error("Self-check failed for Ed25519SigVerify 0xFFFF payload");
    }

    const sysvarInstructionsData = buildSingleSysvarInstructions(ed25519IxData);
    const submitFastTrackIxData = encodeSubmitDcrFastTrackIxBytes({
      outcomeBps: decoded.outcomeBps,
      ed25519IxIdx: 0,
      evidenceHash: decoded.evidenceHash,
    });

    const circuitBreaker = evaluateDcrCircuitBreaker({
      proposedOutcomeBps: outcomeBps,
      vwap300sBps: market.vwapPrice300sBps,
      currentOiLots: market.openInterestLots,
      windowStartOiLots: market.oiWindowStartLots,
      teeQuorumCount: quorumCount,
    });

    this.totalProposalsBuilt += 1;

    return {
      marketId: market.marketId,
      outcomeBps,
      evidenceHash: decoded.evidenceHash,
      attestationMessage: firstMessage,
      signerBitmask,
      quorumCount,
      escalatedToUnanimous5Of5: escalated && quorumCount === 5,
      circuitBreaker,
      signatures: collected,
      ed25519IxData,
      sysvarInstructionsData,
      submitFastTrackIxData,
    };
  }

  buildChallengeIx(market: DcrMarketSnapshot, counterOutcomeBps: DcrOutcomeBps): Uint8Array {
    if (market.dcrState !== DCR_STATE_FAST_TRACK_PENDING) {
      throw new Error(
        `Market ${market.marketId} is not in FastTrackPending state (state=${market.dcrState})`,
      );
    }
    if (counterOutcomeBps === market.proposedOutcomeBps) {
      throw new Error("Challenge counterOutcomeBps must differ from proposedOutcomeBps");
    }
    this.totalChallengesBuilt += 1;
    return encodeChallengeDcrProposalIxBytes(counterOutcomeBps);
  }

  canFinalizeFastTrack(market: DcrMarketSnapshot, nowTsS: bigint): boolean {
    return (
      market.dcrState === DCR_STATE_FAST_TRACK_PENDING &&
      nowTsS >= market.fastTrackUnlockTsS
    );
  }

  buildFinalizeIx(mode: 0 | 1 | 2 = 0): Uint8Array {
    this.totalFinalizationsBuilt += 1;
    return encodeFinalizeDcrResolutionIxBytes(mode, 0);
  }
}
