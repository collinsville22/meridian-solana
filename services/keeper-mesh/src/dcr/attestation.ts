import {
  DCR_ATTESTATION_DOMAIN,
  DCR_ATTESTATION_MSG_LEN,
  decodeDcrAttestationMessage,
  encodeChallengeDcrProposalIx,
  encodeDcrAttestationMessage,
  encodeFinalizeDcrResolutionIx,
  encodeSubmitDcrFastTrackIx,
  hashSha256,
  type DcrAttestationPayload,
} from "@meridian/sdk/instructions";
import { shouldTriggerDcrCircuitBreaker } from "@meridian/sdk/math";

export { DCR_ATTESTATION_DOMAIN, DCR_ATTESTATION_MSG_LEN };
export type DcrOutcomeBps = 0 | 5000 | 10000;
export type { DcrAttestationPayload };

export interface ResolutionSpecV1 {
  readonly version: 1 | "ResolutionSpecV1" | "ResolutionSpecV2";
  readonly marketSlug?: string;
  readonly symbol?: string;
  readonly sourceUrl: string;
  readonly sources?: readonly string[];
  readonly jsonPathOrSelector?: string;
  readonly selector?: string;
  readonly yesPredicate?: string;
  readonly cutoffTsS: number;
  readonly cutoffUtcIso?: string;
  readonly rulesHashHex?: string;
  readonly promptTemplateHashHex?: string;
  readonly resolverPanel?: string;
  readonly clusterType?: string;
  readonly allCandidates?: readonly string[];
  readonly [key: string]: unknown;
}

export interface CircuitBreakerEvaluation {
  readonly triggerFreeze: boolean;
  readonly condA: boolean;
  readonly condB: boolean;
  readonly deltaPDivBps: number;
  readonly oiSurgeBps: number;
}

const textEncoder = new TextEncoder();

/** Recursively sort object keys to produce deterministic canonical JSON for SHA-256 hashing. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/** Compute SHA-256 digest of arbitrary bytes or UTF-8 string (`32 bytes`) via `@meridian/sdk`. */
export function sha256Bytes(data: Uint8Array | string): Uint8Array {
  const raw = typeof data === "string" ? textEncoder.encode(data) : data;
  return hashSha256(raw);
}

/** Compute immutable `MarketState.resolution_spec_hash` from a `ResolutionSpecV1` object. */
export function computeResolutionSpecHash(spec: ResolutionSpecV1): Uint8Array {
  return sha256Bytes(canonicalJson(spec));
}

export function isValidDcrOutcomeBps(bps: number): bps is DcrOutcomeBps {
  return bps === 0 || bps === 5000 || bps === 10000;
}

/**
 * Serialize the exact `122-byte` (`0x7A`) `DcrAttestationMessage` via `@meridian/sdk`.
 */
export function serializeDcrAttestationMessage(p: DcrAttestationPayload): Uint8Array {
  return encodeDcrAttestationMessage(p);
}

/** Decode and strictly validate a `122-byte` `DcrAttestationMessage` via `@meridian/sdk`. */
export function deserializeDcrAttestationMessage(buf: Uint8Array): DcrAttestationPayload {
  return decodeDcrAttestationMessage(buf);
}

/**
 * Evaluate the exact two-factor DCR circuit-breaker predicate (`crates/meridian-core/src/oracle.rs`)
 * using `@meridian/sdk/math::shouldTriggerDcrCircuitBreaker`.
 */
export function evaluateDcrCircuitBreaker(params: {
  readonly proposedOutcomeBps: number;
  readonly vwap300sBps: number;
  readonly currentOiLots: bigint;
  readonly windowStartOiLots: bigint;
  readonly teeQuorumCount: number;
}): CircuitBreakerEvaluation {
  const triggerFreeze = shouldTriggerDcrCircuitBreaker(params);
  const prop = BigInt(params.proposedOutcomeBps);
  const vwap = BigInt(params.vwap300sBps);
  const deltaPDiv = prop >= vwap ? prop - vwap : vwap - prop;

  const oiSurgeLots =
    params.currentOiLots > params.windowStartOiLots
      ? params.currentOiLots - params.windowStartOiLots
      : 0n;
  const baseOi = params.windowStartOiLots > 1_000n ? params.windowStartOiLots : 1_000n;

  const condA = deltaPDiv > 6_500n && oiSurgeLots * 10_000n > baseOi * 2_500n;
  const condB = deltaPDiv > 7_500n && params.teeQuorumCount < 5;
  const oiSurgeBps = Number((oiSurgeLots * 10_000n) / baseOi);

  return {
    triggerFreeze,
    condA,
    condB,
    deltaPDivBps: Number(deltaPDiv),
    oiSurgeBps,
  };
}

/** Encode `SubmitDcrFastTrack` (`0x21`, 36 bytes exact) via `@meridian/sdk`. */
export function encodeSubmitDcrFastTrackIxBytes(args: {
  readonly outcomeBps: DcrOutcomeBps;
  readonly ed25519IxIdx: number;
  readonly evidenceHash: Uint8Array;
}): Uint8Array {
  return encodeSubmitDcrFastTrackIx(args);
}

/** Encode `ChallengeDcrProposal` (`0x22`, 3 bytes exact) via `@meridian/sdk`. */
export function encodeChallengeDcrProposalIxBytes(counterOutcomeBps: DcrOutcomeBps): Uint8Array {
  return encodeChallengeDcrProposalIx({ counterOutcomeBps });
}

/** Encode `FinalizeDcrResolution` (`0x23`, 3 bytes exact) via `@meridian/sdk`. */
export function encodeFinalizeDcrResolutionIxBytes(
  mode: 0 | 1 | 2,
  ed25519IxIdx = 0,
): Uint8Array {
  return encodeFinalizeDcrResolutionIx({ mode, ed25519IxIdx });
}
