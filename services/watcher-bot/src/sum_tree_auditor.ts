/**
 * MERIDIAN v2 — Exact Sum-Tree Augmented Merkle Tree & Histogram Auditor (`0x8C`).
 *
 * 100% byte-for-byte parity with:
 * - `crates/meridian-structured-core/src/genesis.rs`
 * - `crates/meridian-structured-core/src/payloads.rs`
 * - `crates/meridian-structured-svm/src/genesis_handlers.rs`
 * - `packages/sdk/src/instructions.ts::buildChallengeTeeSettlementInstruction`
 *
 * Detects ALL 4 on-chain slashable TEE fraud modes during the 50-slot optimistic challenge
 * window (`currentSlot < auction.challengeEndSlot` and `!auction.teeSlashed`) and builds
 * locally-verified, ready-to-sign `0x8C ChallengeTeeSettlement` instructions earning the
 * 50% TEE-slash bounty.
 */

import { createHash } from "node:crypto";
import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  BID_STATUS_CANCELLED,
  BID_STATUS_COMMITTED,
  BID_STATUS_CUSTODY_LOCKED,
  GENESIS_BID_DOMAIN,
  GENESIS_NUM_BUCKETS,
  GENESIS_TARGET_PREDICTION,
  GenesisPhase,
  STRUCTURED_PROGRAM_ID,
  SUM_LEAF_DOMAIN,
  SUM_NODE_DOMAIN,
  buildChallengeTeeSettlementInstruction,
  deriveAuctionAuthPda,
  deriveGenesisBidPda,
  pubkeyToBytes,
  u32LeBytes,
  u64LeBytes,
  type ChallengeTeeSettlementArgs,
  type FairGenesisAuctionData,
  type GenesisBidReceiptData,
  type SumTreeSiblingArgs,
} from "@meridian/sdk";

// ============================================================================
// RUST-PARITY CONSTANTS (`crates/meridian-structured-core/src/genesis.rs`)
// ============================================================================

export const BUCKET_IDX_BELOW_FLOOR = 0xff;
export const MAX_MERKLE_DEPTH = 16;
export const MAX_P1_LEAVES = 1 << MAX_MERKLE_DEPTH; // 65,536
export const DEFAULT_CHALLENGE_WINDOW_SLOTS = 50n;
export const PREDICTION_PROB_SCALE_MICRO = 1_000_000n;
export const U32_MAX = 0xffff_ffff;
export const U64_MAX = 0xffff_ffff_ffff_ffffn;

/**
 * Exact `0x8C ChallengeTeeSettlement` on-chain mode IDs (`payloads.rs:244` & `genesis.rs:1334-1559`):
 * - `0`: Global sum/count mismatch (`rootBidCount != activeBids || rootTotalEscrowMicro != totalEscrowedUsdcMicro`)
 * - `1`: Active bid leaf omission (`claimedLeafCount != 1`) or substitution/wrong-escrow/invalid-bucket
 * - `2`: Mis-bucketed bid proven via `(maxPriceMicro, salt)` commit preimage reveal (histogram tamper)
 * - `3`: Phantom (`leafIndex >= p1EndBidSeq`) or cancelled (`BID_STATUS_CANCELLED`) non-zero leaf inclusion
 */
export const CHALLENGE_MODE_GLOBAL_MISMATCH = 0 as const;
export const CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION = 1 as const;
export const CHALLENGE_MODE_MISBUCKET_REVEAL = 2 as const;
export const CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF = 3 as const;

export type TeeChallengeMode = 0 | 1 | 2 | 3;

export type TeeFraudCode =
  | "MODE0_GLOBAL_COUNT_OR_SUM_MISMATCH"
  | "MODE1_ACTIVE_BID_OMITTED_DUMMY"
  | "MODE1_ACTIVE_BID_WRONG_ESCROW"
  | "MODE1_ACTIVE_BID_SUBSTITUTED_OR_INVALID_BUCKET"
  | "MODE2_MISBUCKET_STRUCTURED_REVEAL"
  | "MODE2_MISBUCKET_RAW_LEAF_CORRUPTION"
  | "MODE3_PHANTOM_LEAF_OUT_OF_RANGE"
  | "MODE3_CANCELLED_BID_INCLUDED";

export type ChallengeWindowStatus =
  | "OPEN"
  | "EXPIRED"
  | "ALREADY_SLASHED"
  | "NOT_IN_CHALLENGE_PHASE";

const TEXT_ENCODER = new TextEncoder();
const GENESIS_BID_DOMAIN_BYTES = TEXT_ENCODER.encode(GENESIS_BID_DOMAIN);
const SUM_LEAF_DOMAIN_BYTES = TEXT_ENCODER.encode(SUM_LEAF_DOMAIN);
const SUM_NODE_DOMAIN_BYTES = TEXT_ENCODER.encode(SUM_NODE_DOMAIN);
const ZERO_HASH_32 = new Uint8Array(32);

// ============================================================================
// CRYPTOGRAPHIC HASHING & TICK-GRID PRIMITIVES (EXACT RUST PARITY)
// ============================================================================

function sha256Slices(slices: readonly Uint8Array[]): Uint8Array {
  const hash = createHash("sha256");
  for (let i = 0; i < slices.length; i += 1) {
    hash.update(slices[i]!);
  }
  const digest = hash.digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function assert32Bytes(bytes: Uint8Array, label: string): void {
  if (bytes.length !== 32) {
    throw new Error(`${label} must be 32 bytes, got ${bytes.length}`);
  }
}

/**
 * Exact mirror of Rust `canonical_sum_tree_depth(p1_bound: u32) -> usize` (`genesis.rs:58-64`).
 */
export function canonicalSumTreeDepth(p1Bound: number): number {
  const bounded = p1Bound >>> 0;
  if (bounded <= 1) return 0;
  return 32 - Math.clz32((bounded - 1) >>> 0);
}

/**
 * Exact mirror of Rust `compute_bid_commit_hash` (`genesis.rs:1142-1162`).
 */
export function computeBidCommitHash(
  auctionPubkey: PublicKey | Uint8Array | string,
  bidder: PublicKey | Uint8Array | string,
  bidSeq: number,
  maxPriceMicro: bigint,
  escrowUsdcMicro: bigint,
  salt: Uint8Array
): Uint8Array {
  const aucBytes = pubkeyToBytes(auctionPubkey);
  const bidderBytes = pubkeyToBytes(bidder);
  assert32Bytes(aucBytes, "auctionPubkey");
  assert32Bytes(bidderBytes, "bidder");
  assert32Bytes(salt, "salt");
  return sha256Slices([
    GENESIS_BID_DOMAIN_BYTES,
    aucBytes,
    bidderBytes,
    u32LeBytes(bidSeq),
    u64LeBytes(maxPriceMicro),
    u64LeBytes(escrowUsdcMicro),
    salt,
  ]);
}

/**
 * Exact mirror of Rust `advance_commit_chain_hash` (`genesis.rs:1166-1175`).
 */
export function advanceCommitChainHash(
  prevChainHash: Uint8Array,
  bidSeq: number,
  escrowUsdcMicro: bigint,
  bidCommit: Uint8Array
): Uint8Array {
  assert32Bytes(prevChainHash, "prevChainHash");
  assert32Bytes(bidCommit, "bidCommit");
  return sha256Slices([
    prevChainHash,
    u32LeBytes(bidSeq),
    u64LeBytes(escrowUsdcMicro),
    bidCommit,
  ]);
}

/**
 * Exact mirror of Rust `sum_tree_leaf_hash` (`genesis.rs:1207-1225`).
 */
export function sumTreeLeafHash(
  bidder: PublicKey | Uint8Array | string,
  bidSeq: number,
  bucketIdx: number,
  escrowUsdcMicro: bigint,
  bidCommit: Uint8Array
): Uint8Array {
  const bidderBytes = pubkeyToBytes(bidder);
  assert32Bytes(bidderBytes, "bidder");
  assert32Bytes(bidCommit, "bidCommit");
  return sha256Slices([
    SUM_LEAF_DOMAIN_BYTES,
    bidderBytes,
    u32LeBytes(bidSeq),
    Uint8Array.of(bucketIdx & 0xff),
    u64LeBytes(escrowUsdcMicro),
    bidCommit,
  ]);
}

/**
 * Exact mirror of Rust `sum_tree_node_hash` (`genesis.rs:1229-1250`).
 */
export function sumTreeNodeHash(
  leftHash: Uint8Array,
  leftCount: number,
  leftSum: bigint,
  rightHash: Uint8Array,
  rightCount: number,
  rightSum: bigint
): Uint8Array {
  assert32Bytes(leftHash, "leftHash");
  assert32Bytes(rightHash, "rightHash");
  return sha256Slices([
    SUM_NODE_DOMAIN_BYTES,
    leftHash,
    u32LeBytes(leftCount),
    u64LeBytes(leftSum),
    rightHash,
    u32LeBytes(rightCount),
    u64LeBytes(rightSum),
  ]);
}

/**
 * Exact mirror of Rust `hash_price_histogram_usdc` (`genesis.rs:196-204`).
 */
export function hashPriceHistogramUsdc(histogram: readonly bigint[]): Uint8Array {
  if (histogram.length !== GENESIS_NUM_BUCKETS) {
    throw new Error(`Expected ${GENESIS_NUM_BUCKETS} histogram buckets, got ${histogram.length}`);
  }
  const hash = createHash("sha256");
  for (let i = 0; i < GENESIS_NUM_BUCKETS; i += 1) {
    hash.update(u64LeBytes(histogram[i]!));
  }
  const digest = hash.digest();
  return new Uint8Array(digest.buffer, digest.byteOffset, digest.byteLength);
}

/**
 * Exact mirror of Rust `init_bucket_tick_grid` (`genesis.rs:209-227`).
 */
export function initBucketTickGrid(floorPriceMicro: bigint, stepBps = 250): bigint[] {
  const out = new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n);
  let px = floorPriceMicro > 1n ? floorPriceMicro : 1n;
  const numMult = 10_000n + BigInt(stepBps);
  for (let b = 0; b < GENESIS_NUM_BUCKETS; b += 1) {
    out[b] = px;
    const nextPxUnclamped = (px * numMult + 9_999n) / 10_000n;
    const nextPx = nextPxUnclamped > U64_MAX ? U64_MAX : nextPxUnclamped;
    px = nextPx <= px ? (px < U64_MAX ? px + 1n : U64_MAX) : nextPx;
  }
  return out;
}

/**
 * Exact mirror of Rust `init_bucket_tick_grid_for_target` (`genesis.rs:233-261`).
 */
export function initBucketTickGridForTarget(
  floorPriceMicro: bigint,
  stepBps: number,
  targetKind: number
): bigint[] {
  if (targetKind !== GENESIS_TARGET_PREDICTION) {
    return initBucketTickGrid(floorPriceMicro, stepBps);
  }
  const out = new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n);
  const cap = PREDICTION_PROB_SCALE_MICRO;
  let px = floorPriceMicro < 1n ? 1n : floorPriceMicro > cap ? cap : floorPriceMicro;
  const numMult = 10_000n + BigInt(stepBps);
  for (let b = 0; b < GENESIS_NUM_BUCKETS; b += 1) {
    out[b] = px;
    if (px >= cap) break;
    const nextPxRaw = (px * numMult + 9_999n) / 10_000n;
    const nextPx = nextPxRaw > cap ? cap : nextPxRaw;
    px = nextPx <= px ? (px + 1n > cap ? cap : px + 1n) : nextPx;
  }
  return out;
}

/**
 * Exact mirror of Rust `find_bucket_idx` (`genesis.rs:266-282`).
 */
export function findBucketIdx(
  tickPrices: readonly bigint[],
  maxPriceMicro: bigint
): number | null {
  if (tickPrices.length < GENESIS_NUM_BUCKETS) return null;
  if (tickPrices[0]! === 0n || maxPriceMicro < tickPrices[0]!) {
    return null;
  }
  let best = 0;
  for (let b = 0; b < GENESIS_NUM_BUCKETS; b += 1) {
    const px = tickPrices[b]!;
    if (px > 0n && px <= maxPriceMicro) {
      best = b;
    }
  }
  return best;
}

/**
 * Exact mirror of Rust `find_bucket_idx_for_target` (`genesis.rs:288-297`).
 */
export function findBucketIdxForTarget(
  tickPrices: readonly bigint[],
  maxPriceMicro: bigint,
  targetKind: number
): number | null {
  if (targetKind === GENESIS_TARGET_PREDICTION && maxPriceMicro > PREDICTION_PROB_SCALE_MICRO) {
    return null;
  }
  return findBucketIdx(tickPrices, maxPriceMicro);
}

/**
 * Exact mirror of Rust `expected_escrow_u128_for` (`genesis.rs:1375-1385`).
 */
export function expectedReceiptEscrowMicro(receipt: GenesisBidReceiptData): bigint {
  if (receipt.status === BID_STATUS_CUSTODY_LOCKED) {
    return (
      receipt.allocatedLots * receipt.entryPriceMicro +
      receipt.refundUsdcMicro +
      receipt.escrowUsdcMicro
    );
  }
  return receipt.escrowUsdcMicro;
}

/**
 * Exact mirror of Rust `verify_sum_tree_raw_leaf_inclusion` (`genesis.rs:1258-1298`).
 */
export function verifySumTreeRawLeafInclusion(params: {
  rootHash: Uint8Array;
  rootCount: number;
  rootSum: bigint;
  leafHash: Uint8Array;
  leafCount: number;
  leafSum: bigint;
  siblings: readonly SumTreeSiblingArgs[];
  leafIndex: number;
}): boolean {
  if (params.leafCount < 0 || params.leafCount > U32_MAX) return false;
  if (params.leafSum < 0n || params.leafSum > U64_MAX) return false;
  let curHash = params.leafHash;
  let curCount = params.leafCount >>> 0;
  let curSum = params.leafSum;
  let idx = params.leafIndex >>> 0;

  for (let level = 0; level < params.siblings.length; level += 1) {
    const sib = params.siblings[level]!;
    const sibCount = sib.count >>> 0;
    const sibSum = sib.sumUsdcMicro;
    if (sibSum < 0n || sibSum > U64_MAX) return false;

    if ((idx & 1) === 0) {
      curHash = sumTreeNodeHash(curHash, curCount, curSum, sib.hash, sibCount, sibSum);
    } else {
      curHash = sumTreeNodeHash(sib.hash, sibCount, sibSum, curHash, curCount, curSum);
    }

    const nextCount = curCount + sibCount;
    if (nextCount > U32_MAX) return false;
    curCount = nextCount;

    const nextSum = curSum + sibSum;
    if (nextSum > U64_MAX) return false;
    curSum = nextSum;

    idx >>>= 1;
  }

  return (
    idx === 0 &&
    bytesEqual(curHash, params.rootHash) &&
    curCount === (params.rootCount >>> 0) &&
    curSum === params.rootSum
  );
}

/**
 * Exact mirror of Rust `verify_sum_tree_inclusion` (`genesis.rs:1304-1328`).
 */
export function verifySumTreeInclusion(params: {
  rootHash: Uint8Array;
  rootCount: number;
  rootSum: bigint;
  bidder: PublicKey | Uint8Array | string;
  bidSeq: number;
  bucketIdx: number;
  escrowUsdcMicro: bigint;
  bidCommit: Uint8Array;
  siblings: readonly SumTreeSiblingArgs[];
  leafIndex: number;
}): boolean {
  const leafHash = sumTreeLeafHash(
    params.bidder,
    params.bidSeq,
    params.bucketIdx,
    params.escrowUsdcMicro,
    params.bidCommit
  );
  return verifySumTreeRawLeafInclusion({
    rootHash: params.rootHash,
    rootCount: params.rootCount,
    rootSum: params.rootSum,
    leafHash,
    leafCount: 1,
    leafSum: params.escrowUsdcMicro,
    siblings: params.siblings,
    leafIndex: params.leafIndex,
  });
}

// ============================================================================
// SUM-TREE DATA STRUCTURES & CANONICAL RECONSTRUCTION
// ============================================================================

export interface SumTreeNode {
  readonly hash: Uint8Array;
  readonly count: number;
  readonly sumUsdcMicro: bigint;
}

export interface SumTreeLeafEntry {
  readonly leafIndex: number;
  readonly hash: Uint8Array;
  readonly count: number;
  readonly sumUsdcMicro: bigint;
  /** Optional structured leaf preimage fields published by the TEE or reconstructed locally. */
  readonly structured?: {
    readonly bidderBytes: Uint8Array;
    readonly bidSeq: number;
    readonly bucketIdx: number;
    readonly bidCommit: Uint8Array;
  };
}

export interface SumTreeSnapshot {
  readonly depth: number;
  readonly capacity: number;
  readonly leaves: readonly SumTreeLeafEntry[];
  readonly levels: readonly (readonly SumTreeNode[])[];
  readonly rootHash: Uint8Array;
  readonly rootCount: number;
  readonly rootSum: bigint;
  getSiblings(leafIndex: number): SumTreeSiblingArgs[];
}

export interface KnownBidReveal {
  readonly bidSeq: number;
  readonly maxPriceMicro: bigint;
  readonly salt: Uint8Array;
}

export interface ObservedBidReceipt {
  readonly address?: PublicKey;
  readonly receipt: GenesisBidReceiptData;
  readonly reveal?: KnownBidReveal;
  /**
   * Optional original committed escrow in micro-USDC prior to cancellation (used to reconstruct
   * exact `commitChainHash` across `BID_STATUS_CANCELLED` receipts whose on-chain escrow was zeroed).
   */
  readonly originalEscrowUsdcMicro?: bigint;
}

export interface CanonicalSumTreeResult {
  readonly tree: SumTreeSnapshot;
  readonly p1Bound: number;
  readonly activeBidCount: number;
  readonly totalActiveEscrowMicro: bigint;
  readonly priceHistogramUsdc: readonly bigint[];
  readonly belowFloorEscrowMicro: bigint;
  readonly histogramHash: Uint8Array;
  readonly commitChainHash: Uint8Array;
  /**
   * `true` iff every sequence `0..p1Bound` was observed with its exact original committed escrow
   * (including any `BID_STATUS_CANCELLED` receipts via `originalEscrowUsdcMicro`). When `false`,
   * callers must NOT treat a diverging `commitChainHash` as fraud.
   */
  readonly commitChainComplete: boolean;
  readonly unrevealedActiveSeqs: readonly number[];
}

export function makeEmptyLeaf(leafIndex: number): SumTreeLeafEntry {
  return {
    leafIndex,
    hash: new Uint8Array(ZERO_HASH_32),
    count: 0,
    sumUsdcMicro: 0n,
  };
}

export function makeStructuredActiveLeaf(params: {
  leafIndex: number;
  bidderBytes: Uint8Array;
  bidSeq: number;
  bucketIdx: number;
  escrowUsdcMicro: bigint;
  bidCommit: Uint8Array;
}): SumTreeLeafEntry {
  const hash = sumTreeLeafHash(
    params.bidderBytes,
    params.bidSeq,
    params.bucketIdx,
    params.escrowUsdcMicro,
    params.bidCommit
  );
  return {
    leafIndex: params.leafIndex,
    hash,
    count: 1,
    sumUsdcMicro: params.escrowUsdcMicro,
    structured: {
      bidderBytes: new Uint8Array(params.bidderBytes),
      bidSeq: params.bidSeq,
      bucketIdx: params.bucketIdx,
      bidCommit: new Uint8Array(params.bidCommit),
    },
  };
}

/**
 * Build a complete Sum-Tree Augmented Merkle tree of exact `depth` (`2^depth` leaves),
 * padding missing indices with zeroed empty leaves `(0x00..00, count=0, sum=0)`.
 */
export function buildSumTreeFromLeaves(
  rawLeaves: readonly SumTreeLeafEntry[],
  depth: number
): SumTreeSnapshot {
  if (depth < 0 || depth > MAX_MERKLE_DEPTH) {
    throw new Error(`Sum-Tree depth ${depth} out of bounds [0..${MAX_MERKLE_DEPTH}]`);
  }
  const capacity = 1 << depth;
  const leaves: SumTreeLeafEntry[] = new Array<SumTreeLeafEntry>(capacity);
  for (let i = 0; i < capacity; i += 1) {
    leaves[i] = makeEmptyLeaf(i);
  }
  for (const leaf of rawLeaves) {
    if (leaf.leafIndex < 0 || leaf.leafIndex >= capacity) {
      throw new Error(`Leaf index ${leaf.leafIndex} out of bounds for capacity ${capacity}`);
    }
    assert32Bytes(leaf.hash, `leaf[${leaf.leafIndex}].hash`);
    leaves[leaf.leafIndex] = leaf;
  }

  const levels: SumTreeNode[][] = [];
  let currentLevel: SumTreeNode[] = leaves.map((l) => ({
    hash: l.hash,
    count: l.count,
    sumUsdcMicro: l.sumUsdcMicro,
  }));
  levels.push(currentLevel);

  for (let lvl = 0; lvl < depth; lvl += 1) {
    const nextLevel: SumTreeNode[] = new Array<SumTreeNode>(currentLevel.length >> 1);
    for (let i = 0; i < nextLevel.length; i += 1) {
      const left = currentLevel[i * 2]!;
      const right = currentLevel[i * 2 + 1]!;
      const nextCount = left.count + right.count;
      const nextSum = left.sumUsdcMicro + right.sumUsdcMicro;
      if (nextCount > U32_MAX || nextSum > U64_MAX) {
        throw new Error(`Sum-Tree overflow at level ${lvl} pair ${i}`);
      }
      nextLevel[i] = {
        hash: sumTreeNodeHash(
          left.hash,
          left.count,
          left.sumUsdcMicro,
          right.hash,
          right.count,
          right.sumUsdcMicro
        ),
        count: nextCount,
        sumUsdcMicro: nextSum,
      };
    }
    levels.push(nextLevel);
    currentLevel = nextLevel;
  }

  const root = currentLevel[0]!;
  return {
    depth,
    capacity,
    leaves,
    levels,
    rootHash: root.hash,
    rootCount: root.count,
    rootSum: root.sumUsdcMicro,
    getSiblings(leafIndex: number): SumTreeSiblingArgs[] {
      if (leafIndex < 0 || leafIndex >= capacity) {
        throw new Error(`leafIndex ${leafIndex} out of range [0..${capacity - 1}]`);
      }
      const siblings: SumTreeSiblingArgs[] = [];
      let idx = leafIndex;
      for (let lvl = 0; lvl < depth; lvl += 1) {
        const sibNode = levels[lvl]![idx ^ 1]!;
        siblings.push({
          hash: new Uint8Array(sibNode.hash),
          count: sibNode.count,
          sumUsdcMicro: sibNode.sumUsdcMicro,
        });
        idx >>>= 1;
      }
      return siblings;
    },
  };
}

/**
 * Reconstruct the canonical honest Sum-Tree, `priceHistogramUsdc[128]`, `belowFloorEscrowMicro`,
 * and `commitChainHash` from observed `0x89` `GenesisBidReceipt` accounts and known reveals.
 */
export function buildCanonicalSumTree(params: {
  auctionPda: PublicKey;
  auction: FairGenesisAuctionData;
  observedBids: readonly ObservedBidReceipt[];
}): CanonicalSumTreeResult {
  const { auctionPda, auction, observedBids } = params;
  const p1Bound = auction.p1EndBidSeq > 0 ? auction.p1EndBidSeq : auction.bidCount;
  const depth = canonicalSumTreeDepth(p1Bound);
  const bySeq = new Map<number, ObservedBidReceipt>();
  for (const item of observedBids) {
    bySeq.set(item.receipt.bidSeq, item);
  }

  const histogram = new Array<bigint>(GENESIS_NUM_BUCKETS).fill(0n);
  let belowFloorEscrowMicro = 0n;
  let activeBidCount = 0;
  let totalActiveEscrowMicro = 0n;
  const unrevealedActiveSeqs: number[] = [];
  const leaves: SumTreeLeafEntry[] = [];

  let commitChainHash: Uint8Array = new Uint8Array(32);
  let commitChainComplete = true;

  for (let seq = 0; seq < p1Bound; seq += 1) {
    const obs = bySeq.get(seq);
    if (!obs) {
      commitChainComplete = false;
      leaves.push(makeEmptyLeaf(seq));
      continue;
    }
    const r = obs.receipt;
    const origEscrow = expectedReceiptEscrowMicro(r);
    // Commit chain advances on-chain at commit time for EVERY `seq < p1Bound`, including
    // bids that are subsequently cancelled (`genesis.rs:1166`). For cancelled bids, exact
    // reconstruction requires `obs.originalEscrowUsdcMicro`; otherwise mark `commitChainComplete = false`.
    if (r.status === BID_STATUS_CANCELLED) {
      if (obs.originalEscrowUsdcMicro !== undefined) {
        commitChainHash = advanceCommitChainHash(
          commitChainHash,
          r.bidSeq,
          obs.originalEscrowUsdcMicro,
          r.bidCommit
        );
      } else {
        commitChainComplete = false;
        commitChainHash = advanceCommitChainHash(commitChainHash, r.bidSeq, origEscrow, r.bidCommit);
      }
    } else {
      const commitEscrow = obs.originalEscrowUsdcMicro ?? origEscrow;
      commitChainHash = advanceCommitChainHash(commitChainHash, r.bidSeq, commitEscrow, r.bidCommit);
    }

    const isActive =
      r.status === BID_STATUS_COMMITTED || r.status === BID_STATUS_CUSTODY_LOCKED;
    if (!isActive) {
      leaves.push(makeEmptyLeaf(seq));
      continue;
    }

    activeBidCount += 1;
    totalActiveEscrowMicro += origEscrow;

    let bucketIdx: number = BUCKET_IDX_BELOW_FLOOR;
    if (obs.reveal) {
      const expectedCommit = computeBidCommitHash(
        auctionPda,
        r.bidderBytes,
        r.bidSeq,
        obs.reveal.maxPriceMicro,
        origEscrow,
        obs.reveal.salt
      );
      if (bytesEqual(expectedCommit, r.bidCommit)) {
        const found = findBucketIdxForTarget(
          auction.bucketTickPricesMicro,
          obs.reveal.maxPriceMicro,
          auction.targetKind
        );
        bucketIdx = found === null ? BUCKET_IDX_BELOW_FLOOR : found;
        if (found === null) {
          belowFloorEscrowMicro += origEscrow;
        } else {
          histogram[found] = histogram[found]! + origEscrow;
        }
      } else {
        unrevealedActiveSeqs.push(seq);
      }
    } else if (r.bucketIdx < GENESIS_NUM_BUCKETS || r.bucketIdx === BUCKET_IDX_BELOW_FLOOR) {
      unrevealedActiveSeqs.push(seq);
      bucketIdx = r.bucketIdx;
    } else {
      unrevealedActiveSeqs.push(seq);
    }

    leaves.push(
      makeStructuredActiveLeaf({
        leafIndex: seq,
        bidderBytes: r.bidderBytes,
        bidSeq: r.bidSeq,
        bucketIdx,
        escrowUsdcMicro: origEscrow,
        bidCommit: r.bidCommit,
      })
    );
  }

  const tree = buildSumTreeFromLeaves(leaves, depth);
  const histogramHash = hashPriceHistogramUsdc(histogram);

  return {
    tree,
    p1Bound,
    activeBidCount,
    totalActiveEscrowMicro,
    priceHistogramUsdc: histogram,
    belowFloorEscrowMicro,
    histogramHash,
    commitChainHash,
    commitChainComplete,
    unrevealedActiveSeqs,
  };
}

// ============================================================================
// HISTOGRAM AUDITOR
// ============================================================================

export interface HistogramBucketDiff {
  readonly bucketIdx: number;
  readonly tickPriceMicro: bigint;
  readonly expectedUsdcMicro: bigint;
  readonly postedUsdcMicro: bigint;
}

export interface HistogramAuditReport {
  readonly isConsistent: boolean;
  readonly postedHistogramTotalMicro: bigint;
  readonly expectedHistogramTotalMicro: bigint;
  readonly postedBelowFloorMicro: bigint;
  readonly expectedBelowFloorMicro: bigint;
  readonly invalidFloorBuckets: readonly number[];
  readonly mismatchedBuckets: readonly HistogramBucketDiff[];
  readonly exceedsRootEscrow: boolean;
}

/**
 * Audit the TEE-posted `auction.priceHistogramUsdc[128]` against:
 * 1. Accounting bounds (`sum(histogram) <= rootTotalEscrowMicro`, zero demand below `anchorFloorPriceMicro`).
 * 2. Reconstructed demand from revealed active P1 bids (exact match when all active bids are known,
 *    or lower-bound / bucket-overflow check when only partial reveals are known).
 */
export function auditPriceHistogram(params: {
  auction: FairGenesisAuctionData;
  canonical: CanonicalSumTreeResult;
  postedBelowFloorMicro?: bigint;
}): HistogramAuditReport {
  const { auction, canonical } = params;
  const invalidFloorBuckets: number[] = [];
  const mismatchedBuckets: HistogramBucketDiff[] = [];

  let postedHistogramTotalMicro = 0n;
  let expectedHistogramTotalMicro = 0n;
  const allRevealed = canonical.unrevealedActiveSeqs.length === 0;

  for (let b = 0; b < GENESIS_NUM_BUCKETS; b += 1) {
    const posted = auction.priceHistogramUsdc[b] ?? 0n;
    const expected = canonical.priceHistogramUsdc[b] ?? 0n;
    const tickPx = auction.bucketTickPricesMicro[b] ?? 0n;
    postedHistogramTotalMicro += posted;
    expectedHistogramTotalMicro += expected;

    if (posted > 0n && tickPx < auction.anchorFloorPriceMicro) {
      invalidFloorBuckets.push(b);
    }

    if (allRevealed) {
      if (posted !== expected) {
        mismatchedBuckets.push({
          bucketIdx: b,
          tickPriceMicro: tickPx,
          expectedUsdcMicro: expected,
          postedUsdcMicro: posted,
        });
      }
    } else if (expected > posted) {
      // Even with partial reveals, a bucket's posted demand can NEVER be less than known valid bids in that bucket!
      mismatchedBuckets.push({
        bucketIdx: b,
        tickPriceMicro: tickPx,
        expectedUsdcMicro: expected,
        postedUsdcMicro: posted,
      });
    }
  }

  const exceedsRootEscrow = postedHistogramTotalMicro > auction.rootTotalEscrowMicro;
  const inferredPostedBelowFloor =
    params.postedBelowFloorMicro ??
    (auction.rootTotalEscrowMicro >= postedHistogramTotalMicro
      ? auction.rootTotalEscrowMicro - postedHistogramTotalMicro
      : 0n);

  const belowFloorMismatch = allRevealed
    ? inferredPostedBelowFloor !== canonical.belowFloorEscrowMicro
    : canonical.belowFloorEscrowMicro > inferredPostedBelowFloor;

  const isConsistent =
    invalidFloorBuckets.length === 0 &&
    mismatchedBuckets.length === 0 &&
    !exceedsRootEscrow &&
    !belowFloorMismatch;

  return {
    isConsistent,
    postedHistogramTotalMicro,
    expectedHistogramTotalMicro,
    postedBelowFloorMicro: inferredPostedBelowFloor,
    expectedBelowFloorMicro: canonical.belowFloorEscrowMicro,
    invalidFloorBuckets,
    mismatchedBuckets,
    exceedsRootEscrow,
  };
}

// ============================================================================
// 4-MODE FRAUD DETECTOR & READY-TO-SIGN `0x8C` BUILDER
// ============================================================================

export interface DetectedTeeFraud {
  readonly mode: TeeChallengeMode;
  readonly code: TeeFraudCode;
  readonly bidSeq: number;
  readonly leafIndex: number;
  readonly reason: string;
  readonly estimatedBountyMicro: bigint;
  readonly challengeArgs: ChallengeTeeSettlementArgs;
  readonly instruction: TransactionInstruction;
  readonly locallyVerified: true;
}

export interface AuditGenesisSettlementParams {
  readonly auctionPda: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly observedBids: readonly ObservedBidReceipt[];
  /**
   * Optional TEE-published leaf table (from DA/Indexer/TEE proof bundle) whose root matches
   * `auction.sumTreeRoot`. Required to construct Merkle sibling proofs for Modes 1, 2, and 3.
   */
  readonly teePublishedLeaves?: readonly SumTreeLeafEntry[];
  readonly currentSlot: bigint;
  readonly challenger: PublicKey;
  readonly challengerUsdcAta: PublicKey;
  readonly structuredProgramId?: PublicKey;
  readonly postedBelowFloorMicro?: bigint;
}

export interface GenesisAuditResult {
  readonly windowStatus: ChallengeWindowStatus;
  readonly slotsRemainingInWindow: bigint;
  readonly p1Bound: number;
  readonly canonicalDepth: number;
  readonly canonical: CanonicalSumTreeResult;
  readonly histogramAudit: HistogramAuditReport;
  readonly teeTreeMatchesOnChainRoot: boolean;
  readonly rootMatchesCanonical: boolean;
  readonly daWithholdingSuspected: boolean;
  readonly detectedFrauds: readonly DetectedTeeFraud[];
  /** Highest-priority locally-verified fraud challenge ready to sign & submit (`null` if honest or window closed). */
  readonly bestChallenge: DetectedTeeFraud | null;
}

function classifyChallengeWindow(
  auction: FairGenesisAuctionData,
  currentSlot: bigint
): { status: ChallengeWindowStatus; slotsRemaining: bigint } {
  if (auction.teeSlashed) {
    return { status: "ALREADY_SLASHED", slotsRemaining: 0n };
  }
  if (auction.phase !== GenesisPhase.P1Challenge) {
    return { status: "NOT_IN_CHALLENGE_PHASE", slotsRemaining: 0n };
  }
  // Exact Rust inequality (`genesis.rs:1371`): `if current_slot >= auction.challenge_end_slot { Err(ChallengeWindowExpired) }`
  if (currentSlot >= auction.challengeEndSlot) {
    return { status: "EXPIRED", slotsRemaining: 0n };
  }
  return {
    status: "OPEN",
    slotsRemaining: auction.challengeEndSlot - currentSlot,
  };
}

function resolveReceiptPda(
  auctionPda: PublicKey,
  obs: ObservedBidReceipt,
  structuredProgramId: PublicKey
): PublicKey {
  if (obs.address) return obs.address;
  return deriveGenesisBidPda(
    auctionPda,
    obs.receipt.bidderBytes,
    obs.receipt.bidSeq,
    structuredProgramId
  ).address;
}

/**
 * Audit a TEE-finalized `FairGenesisAuction` against observed `GenesisBidReceipt` accounts,
 * optional known reveal preimages, and optional TEE-published Sum-Tree leaves.
 *
 * Strictly obeys the 50-slot optimistic challenge window (`currentSlot < challengeEndSlot`)
 * and NEVER emits an instruction after expiry, when `teeSlashed === true`, or when a Merkle
 * proof fails local verification against `auction.sumTreeRoot`.
 */
export function auditFairGenesisSettlement(
  params: AuditGenesisSettlementParams
): GenesisAuditResult {
  const programId = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const { auctionPda, auction, observedBids, currentSlot, challenger, challengerUsdcAta } = params;

  const { status: windowStatus, slotsRemaining: slotsRemainingInWindow } = classifyChallengeWindow(
    auction,
    currentSlot
  );

  const p1Bound = auction.p1EndBidSeq > 0 ? auction.p1EndBidSeq : auction.bidCount;
  const canonicalDepth = canonicalSumTreeDepth(p1Bound);
  const canonical = buildCanonicalSumTree({ auctionPda, auction, observedBids });
  const histogramAudit = auditPriceHistogram({
    auction,
    canonical,
    postedBelowFloorMicro: params.postedBelowFloorMicro,
  });

  const rootMatchesCanonical =
    canonical.unrevealedActiveSeqs.length === 0 &&
    bytesEqual(canonical.tree.rootHash, auction.sumTreeRoot) &&
    canonical.tree.rootCount === auction.rootBidCount &&
    canonical.tree.rootSum === auction.rootTotalEscrowMicro;

  let teeTree: SumTreeSnapshot | null = null;
  let teeTreeMatchesOnChainRoot = false;
  if (params.teePublishedLeaves && p1Bound <= MAX_P1_LEAVES) {
    try {
      const built = buildSumTreeFromLeaves(params.teePublishedLeaves, canonicalDepth);
      if (
        bytesEqual(built.rootHash, auction.sumTreeRoot) &&
        built.rootCount === auction.rootBidCount &&
        built.rootSum === auction.rootTotalEscrowMicro
      ) {
        teeTree = built;
        teeTreeMatchesOnChainRoot = true;
      }
    } catch {
      teeTree = null;
      teeTreeMatchesOnChainRoot = false;
    }
  }

  const daWithholdingSuspected =
    windowStatus === "OPEN" &&
    !teeTreeMatchesOnChainRoot &&
    (!rootMatchesCanonical || !histogramAudit.isConsistent);

  const detectedFrauds: DetectedTeeFraud[] = [];

  // Hard gas-safety gate: never emit challenge instructions outside the live open window!
  if (windowStatus !== "OPEN") {
    return {
      windowStatus,
      slotsRemainingInWindow,
      p1Bound,
      canonicalDepth,
      canonical,
      histogramAudit,
      teeTreeMatchesOnChainRoot,
      rootMatchesCanonical,
      daWithholdingSuspected,
      detectedFrauds,
      bestChallenge: null,
    };
  }

  const auctionAuthPda = deriveAuctionAuthPda(auction.auctionId, programId).address;
  const usdcVault = new PublicKey(auction.usdcVaultBytes);
  const estimatedBountyMicro = auction.teeBondMicro / 2n;

  const bySeq = new Map<number, ObservedBidReceipt>();
  for (const obs of observedBids) {
    bySeq.set(obs.receipt.bidSeq, obs);
  }

  // -------------------------------------------------------------------------
  // MODE 0: Global Sum / Count Mismatch (`genesis.rs:1397-1399`)
  // -------------------------------------------------------------------------
  const activeBidsOnChain = Math.max(0, auction.bidCount - auction.cancelledCount);
  if (
    auction.rootBidCount !== activeBidsOnChain ||
    auction.rootTotalEscrowMicro !== auction.totalEscrowedUsdcMicro
  ) {
    // Rust `genesis_handlers.rs:746` still verifies `bid_receipt_acct` for mode 0.
    const anchorObs = observedBids[0];
    if (anchorObs) {
      const bidReceiptPda = resolveReceiptPda(auctionPda, anchorObs, programId);
      const challengeArgs: ChallengeTeeSettlementArgs = {
        bidSeq: anchorObs.receipt.bidSeq,
        claimedBucketIdx: 0,
        mode: CHALLENGE_MODE_GLOBAL_MISMATCH,
        claimedLeafCount: 0,
        claimedEscrowMicro: 0n,
        leafIndex: 0,
        siblings: [],
      };
      const instruction = buildChallengeTeeSettlementInstruction(
        {
          challenger,
          challengerUsdcAta,
          auctionPda,
          auctionAuthPda,
          bidReceiptPda,
          usdcVault,
        },
        challengeArgs,
        programId
      );
      detectedFrauds.push({
        mode: CHALLENGE_MODE_GLOBAL_MISMATCH,
        code: "MODE0_GLOBAL_COUNT_OR_SUM_MISMATCH",
        bidSeq: anchorObs.receipt.bidSeq,
        leafIndex: 0,
        reason:
          `Global root mismatch: posted (count=${auction.rootBidCount}, sum=${auction.rootTotalEscrowMicro}) ` +
          `!= on-chain active (count=${activeBidsOnChain}, sum=${auction.totalEscrowedUsdcMicro})`,
        estimatedBountyMicro,
        challengeArgs,
        instruction,
        locallyVerified: true,
      });
    }
  }

  // Modes 1, 2, 3 require a canonical-depth TEE tree matching `auction.sumTreeRoot`
  if (teeTree && p1Bound <= MAX_P1_LEAVES) {
    // -----------------------------------------------------------------------
    // MODE 1: Active Bid Omission / Escrow Mismatch / Leaf Substitution
    // (`genesis.rs:1402-1461`)
    // -----------------------------------------------------------------------
    for (let seq = 0; seq < p1Bound; seq += 1) {
      const obs = bySeq.get(seq);
      if (!obs) continue;
      const receipt = obs.receipt;
      if (
        receipt.status !== BID_STATUS_COMMITTED &&
        receipt.status !== BID_STATUS_CUSTODY_LOCKED
      ) {
        continue;
      }
      const leaf = teeTree.leaves[seq]!;
      const siblings = teeTree.getSiblings(seq);
      const expectedEscrow = expectedReceiptEscrowMicro(receipt);
      const bidReceiptPda = resolveReceiptPda(auctionPda, obs, programId);

      // Subcase 1A: Dummy / omitted leaf (`claimed_leaf_count != 1`, fits wire `u8`)
      if (leaf.count !== 1 && leaf.count >= 0 && leaf.count <= 0xff) {
        const verified = verifySumTreeRawLeafInclusion({
          rootHash: auction.sumTreeRoot,
          rootCount: auction.rootBidCount,
          rootSum: auction.rootTotalEscrowMicro,
          leafHash: leaf.hash,
          leafCount: leaf.count,
          leafSum: leaf.sumUsdcMicro,
          siblings,
          leafIndex: seq,
        });
        if (verified) {
          const challengeArgs: ChallengeTeeSettlementArgs = {
            bidSeq: receipt.bidSeq,
            claimedBucketIdx: 0,
            mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
            claimedLeafCount: leaf.count & 0xff,
            claimedEscrowMicro: leaf.sumUsdcMicro,
            leafIndex: seq,
            siblings,
            claimedCommit32: new Uint8Array(leaf.hash),
          };
          const instruction = buildChallengeTeeSettlementInstruction(
            {
              challenger,
              challengerUsdcAta,
              auctionPda,
              auctionAuthPda,
              bidReceiptPda,
              usdcVault,
            },
            challengeArgs,
            programId
          );
          detectedFrauds.push({
            mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
            code: "MODE1_ACTIVE_BID_OMITTED_DUMMY",
            bidSeq: receipt.bidSeq,
            leafIndex: seq,
            reason: `Active bid seq=${seq} omitted in TEE Sum-Tree (leaf count=${leaf.count}, sum=${leaf.sumUsdcMicro})`,
            estimatedBountyMicro,
            challengeArgs,
            instruction,
            locallyVerified: true,
          });
          continue;
        }
      }

      // Subcase 1B: `claimed_leaf_count == 1` with wrong escrow (`raw_wrong_escrow`)
      if (leaf.count === 1 && leaf.sumUsdcMicro !== expectedEscrow) {
        const verified = verifySumTreeRawLeafInclusion({
          rootHash: auction.sumTreeRoot,
          rootCount: auction.rootBidCount,
          rootSum: auction.rootTotalEscrowMicro,
          leafHash: leaf.hash,
          leafCount: 1,
          leafSum: leaf.sumUsdcMicro,
          siblings,
          leafIndex: seq,
        });
        if (verified) {
          const challengeArgs: ChallengeTeeSettlementArgs = {
            bidSeq: receipt.bidSeq,
            claimedBucketIdx: leaf.structured?.bucketIdx ?? 0,
            mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
            claimedLeafCount: 1,
            claimedEscrowMicro: leaf.sumUsdcMicro,
            leafIndex: seq,
            siblings,
            claimedCommit32: new Uint8Array(leaf.hash),
          };
          const instruction = buildChallengeTeeSettlementInstruction(
            {
              challenger,
              challengerUsdcAta,
              auctionPda,
              auctionAuthPda,
              bidReceiptPda,
              usdcVault,
            },
            challengeArgs,
            programId
          );
          detectedFrauds.push({
            mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
            code: "MODE1_ACTIVE_BID_WRONG_ESCROW",
            bidSeq: receipt.bidSeq,
            leafIndex: seq,
            reason: `Active bid seq=${seq} escrow corrupted: TEE sum=${leaf.sumUsdcMicro} != receipt=${expectedEscrow}`,
            estimatedBountyMicro,
            challengeArgs,
            instruction,
            locallyVerified: true,
          });
          continue;
        }
      }

      // Subcase 1C: `claimed_leaf_count == 1` with structured leaf substitution or invalid bucket
      if (leaf.count === 1 && leaf.structured) {
        const s = leaf.structured;
        const bucketInvalid =
          s.bucketIdx >= GENESIS_NUM_BUCKETS && s.bucketIdx !== BUCKET_IDX_BELOW_FLOOR;
        const contradicts =
          !bytesEqual(s.bidderBytes, receipt.bidderBytes) ||
          s.bidSeq !== receipt.bidSeq ||
          leaf.sumUsdcMicro !== expectedEscrow ||
          !bytesEqual(s.bidCommit, receipt.bidCommit) ||
          bucketInvalid;

        if (contradicts) {
          const verified = verifySumTreeInclusion({
            rootHash: auction.sumTreeRoot,
            rootCount: auction.rootBidCount,
            rootSum: auction.rootTotalEscrowMicro,
            bidder: s.bidderBytes,
            bidSeq: s.bidSeq,
            bucketIdx: s.bucketIdx,
            escrowUsdcMicro: leaf.sumUsdcMicro,
            bidCommit: s.bidCommit,
            siblings,
            leafIndex: seq,
          });
          if (verified) {
            const challengeArgs: ChallengeTeeSettlementArgs = {
              bidSeq: receipt.bidSeq,
              claimedBucketIdx: s.bucketIdx,
              mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
              claimedLeafCount: 1,
              claimedEscrowMicro: leaf.sumUsdcMicro,
              leafIndex: seq,
              siblings,
              claimedCommit32: new Uint8Array(s.bidCommit),
              claimedBidder32: new Uint8Array(s.bidderBytes),
              claimedBidSeq: s.bidSeq,
            };
            const instruction = buildChallengeTeeSettlementInstruction(
              {
                challenger,
                challengerUsdcAta,
                auctionPda,
                auctionAuthPda,
                bidReceiptPda,
                usdcVault,
              },
              challengeArgs,
              programId
            );
            detectedFrauds.push({
              mode: CHALLENGE_MODE_LEAF_OMISSION_OR_SUBSTITUTION,
              code: "MODE1_ACTIVE_BID_SUBSTITUTED_OR_INVALID_BUCKET",
              bidSeq: receipt.bidSeq,
              leafIndex: seq,
              reason: `Active bid seq=${seq} leaf contradicts on-chain receipt (bucketInvalid=${bucketInvalid})`,
              estimatedBountyMicro,
              challengeArgs,
              instruction,
              locallyVerified: true,
            });
          }
        }
      }
    }

    // -----------------------------------------------------------------------
    // MODE 2: Mis-Bucketing Reveal / Histogram Tamper (`genesis.rs:1462-1531`)
    // -----------------------------------------------------------------------
    for (let seq = 0; seq < p1Bound; seq += 1) {
      const obs = bySeq.get(seq);
      if (!obs || !obs.reveal) continue;
      const receipt = obs.receipt;
      if (
        receipt.status !== BID_STATUS_COMMITTED &&
        receipt.status !== BID_STATUS_CUSTODY_LOCKED
      ) {
        continue;
      }

      const expectedEscrow = expectedReceiptEscrowMicro(receipt);
      const computedCommit = computeBidCommitHash(
        auctionPda,
        receipt.bidderBytes,
        receipt.bidSeq,
        obs.reveal.maxPriceMicro,
        expectedEscrow,
        obs.reveal.salt
      );
      if (!bytesEqual(computedCommit, receipt.bidCommit)) {
        continue;
      }

      const expectedBucketIdx =
        findBucketIdxForTarget(
          auction.bucketTickPricesMicro,
          obs.reveal.maxPriceMicro,
          auction.targetKind
        ) ?? BUCKET_IDX_BELOW_FLOOR;
      const expectedLeafHash = sumTreeLeafHash(
        receipt.bidderBytes,
        receipt.bidSeq,
        expectedBucketIdx,
        expectedEscrow,
        receipt.bidCommit
      );

      const leaf = teeTree.leaves[seq]!;
      if (leaf.count !== 1 || leaf.sumUsdcMicro !== expectedEscrow) {
        continue; // Already caught by Mode 1A/1B
      }
      if (bytesEqual(leaf.hash, expectedLeafHash)) {
        continue; // Honest bucket assignment!
      }

      const siblings = teeTree.getSiblings(seq);
      const bidReceiptPda = resolveReceiptPda(auctionPda, obs, programId);

      // Subcase 2A: Structured mis-bucketing (`claimed_bucket_idx != expected_bucket_idx`)
      const claimedBucketIdx = leaf.structured?.bucketIdx;
      const structuredVerified =
        claimedBucketIdx !== undefined &&
        claimedBucketIdx !== expectedBucketIdx &&
        verifySumTreeRawLeafInclusion({
          rootHash: auction.sumTreeRoot,
          rootCount: auction.rootBidCount,
          rootSum: auction.rootTotalEscrowMicro,
          leafHash: sumTreeLeafHash(
            receipt.bidderBytes,
            receipt.bidSeq,
            claimedBucketIdx,
            expectedEscrow,
            receipt.bidCommit
          ),
          leafCount: 1,
          leafSum: expectedEscrow,
          siblings,
          leafIndex: seq,
        });

      if (structuredVerified && claimedBucketIdx !== undefined) {
        const challengeArgs: ChallengeTeeSettlementArgs = {
          bidSeq: receipt.bidSeq,
          claimedBucketIdx,
          mode: CHALLENGE_MODE_MISBUCKET_REVEAL,
          claimedLeafCount: 1,
          claimedEscrowMicro: expectedEscrow,
          leafIndex: seq,
          siblings,
          misbucketReveal: {
            maxPriceMicro: obs.reveal.maxPriceMicro,
            salt: new Uint8Array(obs.reveal.salt),
          },
        };
        const instruction = buildChallengeTeeSettlementInstruction(
          {
            challenger,
            challengerUsdcAta,
            auctionPda,
            auctionAuthPda,
            bidReceiptPda,
            usdcVault,
          },
          challengeArgs,
          programId
        );
        detectedFrauds.push({
          mode: CHALLENGE_MODE_MISBUCKET_REVEAL,
          code: "MODE2_MISBUCKET_STRUCTURED_REVEAL",
          bidSeq: receipt.bidSeq,
          leafIndex: seq,
          reason: `Bid seq=${seq} mis-bucketed by TEE: claimed bucket=${claimedBucketIdx} != expected=${expectedBucketIdx}`,
          estimatedBountyMicro,
          challengeArgs,
          instruction,
          locallyVerified: true,
        });
        continue;
      }

      // Subcase 2B: Raw leaf hash mismatch at `(count=1, sum=expectedEscrow)`
      const rawVerified = verifySumTreeRawLeafInclusion({
        rootHash: auction.sumTreeRoot,
        rootCount: auction.rootBidCount,
        rootSum: auction.rootTotalEscrowMicro,
        leafHash: leaf.hash,
        leafCount: 1,
        leafSum: expectedEscrow,
        siblings,
        leafIndex: seq,
      });
      if (rawVerified) {
        const challengeArgs: ChallengeTeeSettlementArgs = {
          bidSeq: receipt.bidSeq,
          claimedBucketIdx: expectedBucketIdx,
          mode: CHALLENGE_MODE_MISBUCKET_REVEAL,
          claimedLeafCount: 1,
          claimedEscrowMicro: expectedEscrow,
          leafIndex: seq,
          siblings,
          misbucketReveal: {
            maxPriceMicro: obs.reveal.maxPriceMicro,
            salt: new Uint8Array(obs.reveal.salt),
          },
          rawLeafHash32: new Uint8Array(leaf.hash),
        };
        const instruction = buildChallengeTeeSettlementInstruction(
          {
            challenger,
            challengerUsdcAta,
            auctionPda,
            auctionAuthPda,
            bidReceiptPda,
            usdcVault,
          },
          challengeArgs,
          programId
        );
        detectedFrauds.push({
          mode: CHALLENGE_MODE_MISBUCKET_REVEAL,
          code: "MODE2_MISBUCKET_RAW_LEAF_CORRUPTION",
          bidSeq: receipt.bidSeq,
          leafIndex: seq,
          reason: `Bid seq=${seq} has corrupted raw Sum-Tree leaf hash diverging from canonical bucket=${expectedBucketIdx}`,
          estimatedBountyMicro,
          challengeArgs,
          instruction,
          locallyVerified: true,
        });
      }
    }

    // -----------------------------------------------------------------------
    // MODE 3: Phantom Slot (`leafIndex >= p1Bound`) or Cancelled Bid Inclusion
    // (`genesis.rs:1532-1556`)
    // -----------------------------------------------------------------------
    // Case 3A: Phantom padding slots in `[p1Bound .. capacity)`
    for (let leafIdx = p1Bound; leafIdx < teeTree.capacity; leafIdx += 1) {
      const leaf = teeTree.leaves[leafIdx]!;
      if (leaf.count === 0 && leaf.sumUsdcMicro === 0n) continue;
      if (leaf.count < 0 || leaf.count > 0xff) continue;

      const siblings = teeTree.getSiblings(leafIdx);
      const verified = verifySumTreeRawLeafInclusion({
        rootHash: auction.sumTreeRoot,
        rootCount: auction.rootBidCount,
        rootSum: auction.rootTotalEscrowMicro,
        leafHash: leaf.hash,
        leafCount: leaf.count,
        leafSum: leaf.sumUsdcMicro,
        siblings,
        leafIndex: leafIdx,
      });
      if (verified) {
        const challengeArgs: ChallengeTeeSettlementArgs = {
          bidSeq: leafIdx,
          claimedBucketIdx: 0,
          mode: CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF,
          claimedLeafCount: leaf.count & 0xff,
          claimedEscrowMicro: leaf.sumUsdcMicro,
          leafIndex: leafIdx,
          siblings,
          rawLeafHash32: new Uint8Array(leaf.hash),
        };
        // Rust `genesis_handlers.rs:746`: `need_receipt = !(mode == 3 && leaf_index >= p1_bound)` -> false!
        const instruction = buildChallengeTeeSettlementInstruction(
          {
            challenger,
            challengerUsdcAta,
            auctionPda,
            auctionAuthPda,
            bidReceiptPda: auctionPda,
            usdcVault,
          },
          challengeArgs,
          programId
        );
        detectedFrauds.push({
          mode: CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF,
          code: "MODE3_PHANTOM_LEAF_OUT_OF_RANGE",
          bidSeq: leafIdx,
          leafIndex: leafIdx,
          reason: `Phantom non-zero leaf at index=${leafIdx} >= p1EndBidSeq=${p1Bound} (count=${leaf.count}, sum=${leaf.sumUsdcMicro})`,
          estimatedBountyMicro,
          challengeArgs,
          instruction,
          locallyVerified: true,
        });
      }
    }

    // Case 3B: Cancelled receipt included with non-zero count or escrow
    for (let seq = 0; seq < p1Bound; seq += 1) {
      const obs = bySeq.get(seq);
      if (!obs || obs.receipt.status !== BID_STATUS_CANCELLED) continue;
      const leaf = teeTree.leaves[seq]!;
      if (leaf.count === 0 && leaf.sumUsdcMicro === 0n) continue;
      if (leaf.count < 0 || leaf.count > 0xff) continue;

      const siblings = teeTree.getSiblings(seq);
      const verified = verifySumTreeRawLeafInclusion({
        rootHash: auction.sumTreeRoot,
        rootCount: auction.rootBidCount,
        rootSum: auction.rootTotalEscrowMicro,
        leafHash: leaf.hash,
        leafCount: leaf.count,
        leafSum: leaf.sumUsdcMicro,
        siblings,
        leafIndex: seq,
      });
      if (verified) {
        const bidReceiptPda = resolveReceiptPda(auctionPda, obs, programId);
        const challengeArgs: ChallengeTeeSettlementArgs = {
          bidSeq: obs.receipt.bidSeq,
          claimedBucketIdx: 0,
          mode: CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF,
          claimedLeafCount: leaf.count & 0xff,
          claimedEscrowMicro: leaf.sumUsdcMicro,
          leafIndex: seq,
          siblings,
          rawLeafHash32: new Uint8Array(leaf.hash),
        };
        const instruction = buildChallengeTeeSettlementInstruction(
          {
            challenger,
            challengerUsdcAta,
            auctionPda,
            auctionAuthPda,
            bidReceiptPda,
            usdcVault,
          },
          challengeArgs,
          programId
        );
        detectedFrauds.push({
          mode: CHALLENGE_MODE_PHANTOM_OR_CANCELLED_LEAF,
          code: "MODE3_CANCELLED_BID_INCLUDED",
          bidSeq: obs.receipt.bidSeq,
          leafIndex: seq,
          reason: `Cancelled bid seq=${seq} included by TEE with count=${leaf.count}, sum=${leaf.sumUsdcMicro}`,
          estimatedBountyMicro,
          challengeArgs,
          instruction,
          locallyVerified: true,
        });
      }
    }
  }

  return {
    windowStatus,
    slotsRemainingInWindow,
    p1Bound,
    canonicalDepth,
    canonical,
    histogramAudit,
    teeTreeMatchesOnChainRoot,
    rootMatchesCanonical,
    daWithholdingSuspected,
    detectedFrauds,
    bestChallenge: detectedFrauds[0] ?? null,
  };
}
