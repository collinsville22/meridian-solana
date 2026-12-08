/**
 * MERIDIAN v2 — Permissionless Liveness, Fallback Reveal, MTUVE Epoch Rotation,
 * DCR Finalization / Emergency Void & Structured Note Observation Engine.
 *
 * 100% byte-for-byte parity with:
 * - `crates/meridian-structured-svm/src/genesis_handlers.rs` (`0x8D:5`, `0x8D`, `0x90`)
 * - `crates/meridian-svm/src/stage2_handlers.rs` (`0x35:3`, `0x35:6`)
 * - `crates/meridian-svm/src/processor.rs` & `crates/meridian-core/src/clearing.rs` (`0x23`, `0x47:7`)
 * - `crates/meridian-structured-svm/src/notes_handlers.rs` (`0x83:0/2/3/4`)
 * - `packages/sdk/src/instructions.ts` & `packages/sdk/src/pda.ts`
 *
 * Supports both Mainnet/default and Devnet (`devnet-ids`) program IDs with zero `any` types.
 */

import { PublicKey, type TransactionInstruction } from "@solana/web3.js";
import {
  BID_STATUS_COMMITTED,
  BID_STATUS_REVEALED,
  DCR_STATE_CIRCUIT_BREAKER_FROZEN,
  DCR_STATE_FAST_TRACK_PENDING,
  DCR_STATE_FINALIZED,
  DCR_STATE_UNRESOLVED,
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  FinalizeEpoch,
  GenesisPhase,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_RESOLVED,
  MICRO_ACTION_EMERGENCY_VOID,
  MICRO_EMERGENCY_VOID_DCR_GRACE_S,
  NO_ED25519_IX,
  NoteTemplateKind,
  PROGRAM_ID,
  PYTH_LAZER_STORAGE_ID,
  RESOLUTION_NON_PARAMETRIC_DCR,
  SERIES_STATUS_ACTIVE,
  SPL_TOKEN_PROGRAM_ID,
  STRUCTURED_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_INSTRUCTIONS_ID,
  TICKET_STATUS_QUEUED,
  TRANCHE_DUST_SWEEP_SHARES,
  TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
  TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
  TrancheKind,
  buildClaimTeeBondInstruction,
  buildFinalizeDcrResolutionInstruction,
  buildManageMicroSlabInstruction,
  buildManageTrancheVaultInstruction,
  buildObserveAutocallOrBreakerInstruction,
  buildRevealAndClearGenesisBatchInstruction,
  deriveAssociatedTokenAddress,
  deriveAuctionAuthPda,
  deriveGenesisBidPda,
  deriveGlobalConfigPda,
  deriveMarginAccountPda,
  deriveMarketStatePda,
  deriveSeriesAuthPda,
  deriveSeriesMarginPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveWithdrawTicketPda,
  type FairGenesisAuctionData,
  type GenesisBidReceiptData,
  type MarketStateAccount,
  type RevealBidItemArgs,
  type StructuredNoteSeriesData,
  type TrancheVaultStateData,
  type WithdrawNoticeTicketData,
} from "@meridian/sdk";
import {
  DEFAULT_CHALLENGE_WINDOW_SLOTS,
  bytesEqual,
  computeBidCommitHash,
  expectedReceiptEscrowMicro,
  type KnownBidReveal,
} from "./sum_tree_auditor.js";

// ============================================================================
// NETWORK & PROGRAM ID PROFILES (MAINNET / DEFAULT & DEVNET `devnet-ids`)
// ============================================================================

export const DEFAULT_CLEARING_PROGRAM_ID_STR = PROGRAM_ID.toBase58();
export const DEFAULT_STRUCTURED_PROGRAM_ID_STR = STRUCTURED_PROGRAM_ID.toBase58();

/** Re-export canonical SDK Devnet (`devnet-ids`) program IDs and MTUVE dust threshold. */
export {
  DEVNET_CLEARING_PROGRAM_ID_STR,
  DEVNET_STRUCTURED_PROGRAM_ID_STR,
  TRANCHE_DUST_SWEEP_SHARES,
};

export const DEFAULT_CLEARING_PROGRAM_ID = PROGRAM_ID;
export const DEFAULT_STRUCTURED_PROGRAM_ID = STRUCTURED_PROGRAM_ID;
export const DEVNET_CLEARING_PROGRAM_ID = new PublicKey(DEVNET_CLEARING_PROGRAM_ID_STR);
export const DEVNET_STRUCTURED_PROGRAM_ID = new PublicKey(DEVNET_STRUCTURED_PROGRAM_ID_STR);

export type MeridianNetwork = "mainnet" | "devnet";

export interface ResolvedProgramIds {
  readonly network: MeridianNetwork;
  readonly clearingProgramId: PublicKey;
  readonly structuredProgramId: PublicKey;
}

export function resolveWatcherProgramIds(
  network: MeridianNetwork = "mainnet",
  overrides?: {
    readonly clearingProgramId?: PublicKey | string;
    readonly structuredProgramId?: PublicKey | string;
  }
): ResolvedProgramIds {
  const baseClearing =
    network === "devnet" ? DEVNET_CLEARING_PROGRAM_ID : DEFAULT_CLEARING_PROGRAM_ID;
  const baseStructured =
    network === "devnet" ? DEVNET_STRUCTURED_PROGRAM_ID : DEFAULT_STRUCTURED_PROGRAM_ID;

  const clearingProgramId =
    overrides?.clearingProgramId !== undefined
      ? typeof overrides.clearingProgramId === "string"
        ? new PublicKey(overrides.clearingProgramId)
        : overrides.clearingProgramId
      : baseClearing;

  const structuredProgramId =
    overrides?.structuredProgramId !== undefined
      ? typeof overrides.structuredProgramId === "string"
        ? new PublicKey(overrides.structuredProgramId)
        : overrides.structuredProgramId
      : baseStructured;

  return {
    network,
    clearingProgramId,
    structuredProgramId,
  };
}

// ============================================================================
// ON-CHAIN LIVENESS CONSTANTS (RUST PARITY)
// ============================================================================

/** Solana serialized transaction MTU ceiling (`1,232 bytes`). */
export const SOLANA_TX_MTU_BYTES = 1_232;
/** On-chain Rust `MAX_REVEAL_BATCH` per single `0x8D` instruction (`genesis_handlers.rs:60`). */
export const MAX_REVEAL_ITEMS_PER_IX = 16;
/** Maximum fallback reveals per transaction without Address Lookup Table (`<= 16`). */
export const MAX_FALLBACK_REVEALS_NO_ALT = 16;
/** Maximum fallback reveals per transaction with Address Lookup Table (`<= 40`). */
export const MAX_FALLBACK_REVEALS_WITH_ALT = 40;
/** Exact `genesis_handlers.rs:1060-1063` offline TEE timeout grace beyond `w_max_slot`. */
export const TEE_OFFLINE_TIMEOUT_GRACE_SLOTS = DEFAULT_CHALLENGE_WINDOW_SLOTS; // 50n

/** Exact `crates/meridian-core/src/oracle.rs:49-52` DCR bond custody path tags on `MarketState::bond_in_margin`. */
export const BOND_CUSTODY_NONE = 0;
export const BOND_CUSTODY_MARGIN = 1;
export const BOND_CUSTODY_SPL_VAULT = 2;

/** Exact `crates/meridian-core/src/state.rs:135` 14-day emergency void grace for disputed/frozen DCR. */
export const DCR_EMERGENCY_VOID_FROZEN_GRACE_S = 14n * 86_400n; // 1,209,600s
/** Exact `crates/meridian-core/src/state.rs` 7-day emergency void grace for abandoned unresolved DCR. */
export const DCR_EMERGENCY_VOID_ABANDONED_GRACE_S = BigInt(MICRO_EMERGENCY_VOID_DCR_GRACE_S); // 604,800s
/** Exact `crates/meridian-structured-core/src/templates.rs` 14-day CLN emergency void grace. */
export const CLN_EMERGENCY_VOID_GRACE_S = 14n * 86_400n;

// ============================================================================
// 1. FAIR-GENESIS LIVENESS (OFFLINE TIMEOUT `0x8D:5`, FALLBACK REVEAL `0x8D`,
//    ABORTED POL SWEEP `0x90`)
// ============================================================================

export interface OfflineTeeTimeoutPlan {
  readonly kind: "GENESIS_TEE_OFFLINE_TIMEOUT";
  readonly auctionId: bigint;
  readonly auctionPda: PublicKey;
  readonly timeoutSlot: bigint;
  readonly estimatedBountyMicro: bigint;
  readonly instruction: TransactionInstruction;
}

/**
 * Evaluate whether a `FairGenesisAuction` in `GENESIS_PHASE_P1_OPEN` has exceeded the
 * offline TEE timeout (`currentSlot > wMaxSlot + 50`) and emit permissionless `0x8D (finalizeEpoch = 5)`
 * (`run_tee_offline_timeout`), appending `callerUsdcAta` at index `[5]` when `teeBondMicro > 0`
 * to claim the 50% slash bounty.
 */
export function evaluateOfflineTeeTimeout(params: {
  readonly auctionPda: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly currentSlot: bigint;
  readonly caller: PublicKey;
  readonly callerUsdcAta?: PublicKey;
  readonly structuredProgramId?: PublicKey;
}): OfflineTeeTimeoutPlan | null {
  const { auctionPda, auction, currentSlot, caller, callerUsdcAta } = params;
  const programId = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;

  if (auction.phase !== GenesisPhase.P1Open) {
    return null;
  }

  const timeoutSlot = auction.wMaxSlot + TEE_OFFLINE_TIMEOUT_GRACE_SLOTS;
  // Exact Rust inequality (`genesis_handlers.rs:1065`): `if current_slot <= timeout_slot { Err }`
  if (currentSlot <= timeoutSlot) {
    return null;
  }

  const auctionAuthPda = deriveAuctionAuthPda(auction.auctionId, programId).address;
  const usdcVault = new PublicKey(auction.usdcVaultBytes);

  const claimBounty = auction.teeBondMicro > 0n && callerUsdcAta !== undefined;
  // Exact `genesis_handlers.rs:1073-1086`: SDK builder appends writable `callerUsdcAta` at `keys[5]`
  const instruction = buildRevealAndClearGenesisBatchInstruction(
    {
      caller,
      auctionPda,
      auctionAuthPda,
      usdcVault,
      callerUsdcAta: claimBounty ? callerUsdcAta : undefined,
    },
    {
      finalizeEpoch: FinalizeEpoch.TeeOfflineSlash,
      items: [],
    },
    programId
  );

  return {
    kind: "GENESIS_TEE_OFFLINE_TIMEOUT",
    auctionId: auction.auctionId,
    auctionPda,
    timeoutSlot,
    estimatedBountyMicro: claimBounty ? auction.teeBondMicro / 2n : 0n,
    instruction,
  };
}

export interface FallbackRevealCandidate {
  readonly bidReceiptPda?: PublicKey;
  readonly bidderUsdcAta: PublicKey;
  readonly receipt: GenesisBidReceiptData;
  readonly reveal?: KnownBidReveal;
}

export interface ReadyFallbackReveal {
  readonly bidReceiptPda: PublicKey;
  readonly bidderUsdcAta: PublicKey;
  readonly item: RevealBidItemArgs;
  readonly status: number;
  readonly escrowUsdcMicro?: bigint;
  readonly bucketIdx?: number;
}

export interface FallbackRevealTxPlan {
  readonly kind: "GENESIS_FALLBACK_REVEAL_BATCH";
  readonly auctionId: bigint;
  readonly auctionPda: PublicKey;
  readonly batchIndex: number;
  readonly useAlt: boolean;
  readonly finalizeEpoch: number;
  readonly totalItems: number;
  readonly estimatedBytes: number;
  readonly bidSeqs: readonly number[];
  readonly instructions: readonly TransactionInstruction[];
}

function compactU16ByteLen(value: number): number {
  if (value < 0x80) return 1;
  if (value < 0x4000) return 2;
  return 3;
}

/**
 * Compute exact serialized Solana transaction size (bytes) for a fallback reveal transaction
 * containing one or more `0x8D` instructions (`<= 16` items per instruction).
 *
 * - `useAlt = false`: Legacy transaction carrying full 32-byte static pubkeys.
 * - `useAlt = true`: Versioned v0 transaction with 1 Address Lookup Table resolving
 *   auction accounts and `(bidReceiptPda, bidderUsdcAta)` pairs via 1-byte indices.
 */
export function estimateFallbackRevealTxBytes(params: {
  readonly auctionPda: PublicKey;
  readonly auctionAuthPda: PublicKey;
  readonly usdcVault: PublicKey;
  readonly caller: PublicKey;
  readonly structuredProgramId: PublicKey;
  readonly ixGroups: readonly (readonly ReadyFallbackReveal[])[];
  readonly useAlt: boolean;
}): number {
  const { auctionPda, auctionAuthPda, usdcVault, caller, structuredProgramId, ixGroups, useAlt } =
    params;

  let ixBytes = compactU16ByteLen(ixGroups.length);
  for (let g = 0; g < ixGroups.length; g += 1) {
    const group = ixGroups[g]!;
    const numKeys = 5 + group.length * 2;
    const dataLen = 1 + 8 + group.length * 48;
    ixBytes +=
      1 + // programId index
      compactU16ByteLen(numKeys) +
      numKeys +
      compactU16ByteLen(dataLen) +
      dataLen;
  }

  const baseStatic = new Set<string>([caller.toBase58(), structuredProgramId.toBase58()]);

  if (!useAlt) {
    const allKeys = new Set<string>(baseStatic);
    allKeys.add(auctionPda.toBase58());
    allKeys.add(auctionAuthPda.toBase58());
    allKeys.add(usdcVault.toBase58());
    allKeys.add(SPL_TOKEN_PROGRAM_ID.toBase58());
    for (const group of ixGroups) {
      for (const entry of group) {
        allKeys.add(entry.bidReceiptPda.toBase58());
        allKeys.add(entry.bidderUsdcAta.toBase58());
      }
    }
    const numKeys = allKeys.size;
    // 1 B sig_len + 64 B sig + 3 B msg header + compact(numKeys) + 32*numKeys + 32 B blockhash + ixBytes
    return 65 + 3 + compactU16ByteLen(numKeys) + numKeys * 32 + 32 + ixBytes;
  }

  // Versioned v0 with 1 ALT: static keys are caller + structuredProgramId;
  // looked-up writable keys are auctionPda, usdcVault, unique receipts & ATAs;
  // looked-up readonly keys are auctionAuthPda & SPL_TOKEN_PROGRAM_ID.
  const writableLookup = new Set<string>([auctionPda.toBase58(), usdcVault.toBase58()]);
  const readonlyLookup = new Set<string>([
    auctionAuthPda.toBase58(),
    SPL_TOKEN_PROGRAM_ID.toBase58(),
  ]);
  for (const group of ixGroups) {
    for (const entry of group) {
      const rKey = entry.bidReceiptPda.toBase58();
      const aKey = entry.bidderUsdcAta.toBase58();
      if (!baseStatic.has(rKey)) writableLookup.add(rKey);
      if (!baseStatic.has(aKey)) writableLookup.add(aKey);
    }
  }
  for (const wk of writableLookup) {
    readonlyLookup.delete(wk);
  }

  const staticCount = baseStatic.size;
  const wCount = writableLookup.size;
  const rCount = readonlyLookup.size;
  const altSectionBytes =
    1 + // 1 lookup table
    32 + // table pubkey
    compactU16ByteLen(wCount) +
    wCount +
    compactU16ByteLen(rCount) +
    rCount;

  // 65 B sig + 1 B v0 prefix + 3 B hdr + compact(static) + 32*static + 32 B blockhash + ixBytes + altSection
  return 65 + 1 + 3 + compactU16ByteLen(staticCount) + staticCount * 32 + 32 + ixBytes + altSectionBytes;
}

function splitIntoIxGroups(
  items: readonly ReadyFallbackReveal[]
): ReadyFallbackReveal[][] {
  const groups: ReadyFallbackReveal[][] = [];
  for (let i = 0; i < items.length; i += MAX_REVEAL_ITEMS_PER_IX) {
    groups.push(items.slice(i, i + MAX_REVEAL_ITEMS_PER_IX));
  }
  return groups;
}

/**
 * Plan permissionless fallback reveal / settle `0x8D` transactions when an auction has a
 * slashed TEE (`auction.teeSlashed`) or is in `GENESIS_PHASE_TEE_FALLBACK_REVEAL`.
 *
 * Strictly enforces:
 * - `min_slot_delay` (`currentSlot >= receipt.commitSlot + auction.minSlotDelay`)
 * - Local SHA-256 commit preimage verification for committed bids
 * - No duplicate `GenesisBidReceipt` accounts within a batch (`DuplicateAccountAlias`)
 * - `<= 16` items per single `0x8D` instruction (Rust `MAX_REVEAL_BATCH`)
 * - `<= 16` items per tx (No-ALT) or `<= 40` items per tx (ALT)
 * - Strictly `<= 1,232 B` Solana transaction MTU
 */
export function buildFallbackRevealBatches(params: {
  readonly auctionPda: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly candidates: readonly FallbackRevealCandidate[];
  readonly currentSlot: bigint;
  readonly caller: PublicKey;
  readonly useAlt?: boolean;
  readonly maxItemsPerTxOverride?: number;
  readonly structuredProgramId?: PublicKey;
}): FallbackRevealTxPlan[] {
  const { auctionPda, auction, candidates, currentSlot, caller } = params;
  const programId = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const useAlt = params.useAlt ?? false;

  const isFallbackEligible =
    auction.phase === GenesisPhase.TeeFallbackReveal ||
    (auction.teeSlashed && auction.phase === GenesisPhase.P2Cca);
  if (!isFallbackEligible) {
    return [];
  }

  const auctionAuthPda = deriveAuctionAuthPda(auction.auctionId, programId).address;
  const usdcVault = new PublicKey(auction.usdcVaultBytes);

  const canSettleNow = currentSlot >= auction.p2EndSlot;
  const seenReceipts = new Set<string>();
  const committedItems: ReadyFallbackReveal[] = [];
  const revealedItems: ReadyFallbackReveal[] = [];

  for (const cand of candidates) {
    const r = cand.receipt;
    if (r.auctionId !== auction.auctionId) continue;

    const receiptPda =
      cand.bidReceiptPda ??
      deriveGenesisBidPda(auctionPda, r.bidderBytes, r.bidSeq, programId).address;
    const receiptKey = receiptPda.toBase58();
    if (seenReceipts.has(receiptKey)) continue;

    if (r.status === BID_STATUS_COMMITTED) {
      if (auction.p2ClearingLocked) continue;
      if (!cand.reveal) continue;
      if (currentSlot < r.commitSlot + auction.minSlotDelay) continue;
      if (cand.reveal.salt.length !== 32) continue;

      const expectedEscrow = expectedReceiptEscrowMicro(r);
      const computedCommit = computeBidCommitHash(
        auctionPda,
        r.bidderBytes,
        r.bidSeq,
        cand.reveal.maxPriceMicro,
        expectedEscrow,
        cand.reveal.salt
      );
      if (!bytesEqual(computedCommit, r.bidCommit)) continue;

      seenReceipts.add(receiptKey);
      committedItems.push({
        bidReceiptPda: receiptPda,
        bidderUsdcAta: cand.bidderUsdcAta,
        item: {
          bidSeq: r.bidSeq,
          maxPriceMicro: cand.reveal.maxPriceMicro,
          salt: new Uint8Array(cand.reveal.salt),
        },
        status: r.status,
        escrowUsdcMicro: expectedEscrow,
      });
    } else if (r.status === BID_STATUS_REVEALED && canSettleNow) {
      // Already revealed into the global P2/Fallback histogram; zeroed salt/price accepted by Rust settle pass
      seenReceipts.add(receiptKey);
      revealedItems.push({
        bidReceiptPda: receiptPda,
        bidderUsdcAta: cand.bidderUsdcAta,
        item: {
          bidSeq: r.bidSeq,
          maxPriceMicro: r.entryPriceMicro,
          salt: new Uint8Array(32),
        },
        status: r.status,
        escrowUsdcMicro: r.escrowUsdcMicro,
        bucketIdx: r.bucketIdx,
      });
    }
  }

  const hardItemCap = useAlt ? MAX_FALLBACK_REVEALS_WITH_ALT : MAX_FALLBACK_REVEALS_NO_ALT;
  const maxItemsPerTx =
    params.maxItemsPerTxOverride !== undefined
      ? Math.max(1, Math.min(hardItemCap, Math.floor(params.maxItemsPerTxOverride)))
      : hardItemCap;

  const chunkItems = (items: readonly ReadyFallbackReveal[]): ReadyFallbackReveal[][] => {
    const chunks: ReadyFallbackReveal[][] = [];
    let cursor = 0;
    while (cursor < items.length) {
      const currentChunk: ReadyFallbackReveal[] = [];
      while (cursor < items.length && currentChunk.length < maxItemsPerTx) {
        const nextEntry = items[cursor]!;
        const tentative = [...currentChunk, nextEntry];
        const tentativeGroups = splitIntoIxGroups(tentative);
        const estBytes = estimateFallbackRevealTxBytes({
          auctionPda,
          auctionAuthPda,
          usdcVault,
          caller,
          structuredProgramId: programId,
          ixGroups: tentativeGroups,
          useAlt,
        });
        if (estBytes > SOLANA_TX_MTU_BYTES && currentChunk.length > 0) {
          break;
        }
        currentChunk.push(nextEntry);
        cursor += 1;
      }
      chunks.push(currentChunk);
    }
    return chunks;
  };

  // [Adv P1-5] Fix 1 (Early `0x8D(4)` Reveal Griefing DoS):
  // When `!auction.p2ClearingLocked`, NEVER mix `BID_STATUS_REVEALED` items alongside
  // `BID_STATUS_COMMITTED` items unless ALL remaining committed + pre-revealed items fit in a
  // single atomic instruction group AND on-chain `can_lock_after` will be true! Otherwise, run a
  // committed-only reveal pass so `genesis_handlers.rs:1515` (`has_revealed_in_batch && !p2_clearing_locked && !can_lock_after`)
  // can NEVER revert.
  const willRevealAllCommitted = committedItems.length >= auction.unrevealedCommittedCount;
  const canLockOnChain =
    canSettleNow && (willRevealAllCommitted || currentSlot >= auction.effectiveP2RevealEndSlot);

  let ready: ReadyFallbackReveal[];
  if (auction.p2ClearingLocked) {
    ready = revealedItems;
  } else {
    const combined = [...committedItems, ...revealedItems];
    const combinedFitsSingleGroup =
      canLockOnChain &&
      combined.length > 0 &&
      combined.length <= MAX_REVEAL_ITEMS_PER_IX &&
      combined.length <= maxItemsPerTx &&
      chunkItems(combined).length === 1;

    if (combinedFitsSingleGroup) {
      ready = combined;
    } else if (committedItems.length > 0) {
      if (canSettleNow && currentSlot >= auction.effectiveP2RevealEndSlot) {
        // [Adv P1-1]: Post-grace unlocked auction (`!p2ClearingLocked && currentSlot >= effectiveP2RevealEndSlot`):
        // On-chain (`genesis_handlers.rs:1510-1511, 1611-1613`), the VERY FIRST `0x8D(0)`
        // instruction locks `auction.p2_clearing_locked = 1`, which causes any 2nd `0x8D(0)`
        // instruction (in the same ALT tx OR a 2nd legacy txChunk) carrying `BID_STATUS_COMMITTED`
        // items to revert with `InvalidGenesisPhase` (`genesis_handlers.rs:1471-1474`).
        // Cap `ready` to AT MOST ONE single MTU-fitting instruction group (`<= Math.min(16, maxItemsPerTx)`
        // in strictly 1 tx chunk) so clearing locks cleanly without EVER emitting a self-reverting
        // 2nd committed group/chunk!
        const singleLockCap = Math.min(MAX_REVEAL_ITEMS_PER_IX, maxItemsPerTx);
        const singleLockChunk = chunkItems(committedItems.slice(0, singleLockCap))[0];
        ready = singleLockChunk ?? [];
      } else {
        ready = committedItems;
      }
    } else if (canLockOnChain && revealedItems.length > 0) {
      ready = revealedItems;
    } else {
      ready = [];
    }
  }

  if (ready.length === 0) {
    // [Adv P1-2]: Emit a single 0-item `0x8D(FinalizeEpoch.P2ToSettled = 2, items = [])`
    // instruction (matching `genesis_handlers.rs:1872` `allow_empty`) when all bids are
    // revealed (or the reveal window closed), zero revealed bids remain pending settlement,
    // and on-chain `totalClearedUsdcMicro` meets `organicQuorumMicro`, preventing post-
    // `Partial (0)` and P1-quorum-met deadlocks.
    const allRevealedOrWindowClosed =
      auction.unrevealedCommittedCount === 0 || currentSlot >= auction.effectiveP2RevealEndSlot;
    if (
      canSettleNow &&
      allRevealedOrWindowClosed &&
      auction.p2RevealedPendingSettle === 0 &&
      (auction.organicQuorumMicro === 0n ||
        auction.totalClearedUsdcMicro >= auction.organicQuorumMicro)
    ) {
      const ix = buildRevealAndClearGenesisBatchInstruction(
        {
          caller,
          auctionPda,
          auctionAuthPda,
          usdcVault,
          bidAccountPairs: [],
        },
        {
          finalizeEpoch: FinalizeEpoch.P2ToSettled,
          items: [],
        },
        programId
      );
      const estimatedBytes = estimateFallbackRevealTxBytes({
        auctionPda,
        auctionAuthPda,
        usdcVault,
        caller,
        structuredProgramId: programId,
        ixGroups: [[]],
        useAlt,
      });
      return [
        {
          kind: "GENESIS_FALLBACK_REVEAL_BATCH",
          auctionId: auction.auctionId,
          auctionPda,
          batchIndex: 0,
          useAlt,
          finalizeEpoch: FinalizeEpoch.P2ToSettled,
          totalItems: 0,
          estimatedBytes,
          bidSeqs: [],
          instructions: [ix],
        },
      ];
    }
    return [];
  }

  const txChunks = chunkItems(ready);

  const committedSelectedCount = ready.filter((e) => e.status === BID_STATUS_COMMITTED).length;
  const revealedSelectedCount = ready.filter((e) => e.status === BID_STATUS_REVEALED).length;
  const willRevealAllRemaining = committedSelectedCount >= auction.unrevealedCommittedCount;
  const canFinalizeSettlement =
    canSettleNow &&
    (willRevealAllRemaining || currentSlot >= auction.effectiveP2RevealEndSlot);

  // [Adv P1-5] Fix 2 (`p2RevealedPendingSettle` & Organic Quorum Guard):
  // Only emit `FinalizeEpoch.P2ToSettled (2)` on the final instruction group when:
  // 1. `canFinalizeSettlement` holds (`all bids revealed` OR `currentSlot >= effectiveP2RevealEndSlot`),
  // 2. Zero unsettled `BID_STATUS_REVEALED` bids will remain (`p2_revealed_pending_settle === 0`):
  //    - When `p2ClearingLocked`: `revealedSelectedCount >= auction.p2RevealedPendingSettle` and no
  //      pending committed bids remain;
  //    - When `!p2ClearingLocked`: if committed bids are in this pass, `totalGroups === 1` AND
  //      `revealedSelectedCount >= auction.p2RevealedPendingSettle`; if zero committed bids are in
  //      this pass (`canLockOnChain`), `revealedSelectedCount >= auction.p2RevealedPendingSettle`;
  // 3. Organic quorum is projected to be met (`projectedClearedUsdcMicro >= auction.organicQuorumMicro`),
  //    otherwise emit `Partial (0)` so bids settle cleanly without `QuorumNotMet` revert and
  //    `0x8D(0xFF)` abort can proceed.
  const totalGroups = txChunks.reduce((sum, ch) => sum + splitIntoIxGroups(ch).length, 0);
  const noUnsettledRevealedRemaining = auction.p2ClearingLocked
    ? revealedSelectedCount >= auction.p2RevealedPendingSettle &&
      (auction.unrevealedCommittedCount === 0 || currentSlot >= auction.effectiveP2RevealEndSlot)
    : committedSelectedCount > 0
      ? totalGroups === 1 && revealedSelectedCount >= auction.p2RevealedPendingSettle
      : revealedSelectedCount >= auction.p2RevealedPendingSettle;

  // [Adv P1-2] Supply-capped & pro-rata-exact organic quorum projection:
  // Mirrors `genesis_handlers.rs:1639-1774` so `FinalizeEpoch.P2ToSettled (2)` is NEVER emitted
  // when P2 supply caps, `p2StrictFillBps` / `p2MarginalFillBps` pro-rata haircuts, or an
  // unlocked/uncertain `p2ClearingPriceMicro` would leave on-chain `total_cleared_usdc_micro`
  // below `organic_quorum_micro` (`QuorumNotMet`).
  const p2ClearedLots =
    auction.allocatedSupplyLots > auction.p1ClearedLots
      ? auction.allocatedSupplyLots - auction.p1ClearedLots
      : 0n;
  const auctionableSupplyLots =
    auction.totalSupplyLots > auction.polReserveLots
      ? auction.totalSupplyLots - auction.polReserveLots
      : 0n;
  const remAuctionableLots =
    auctionableSupplyLots > auction.allocatedSupplyLots
      ? auctionableSupplyLots - auction.allocatedSupplyLots
      : 0n;
  const remP2CapLots =
    auction.p2SupplyLots > p2ClearedLots ? auction.p2SupplyLots - p2ClearedLots : 0n;
  const remainingP2Lots = remAuctionableLots < remP2CapLots ? remAuctionableLots : remP2CapLots;

  const feeBpsBig = BigInt(auction.p2FeeBps);
  const feeDenom = 10_000n + feeBpsBig;
  let quorumProjectedMet: boolean;

  if (auction.organicQuorumMicro === 0n) {
    quorumProjectedMet = true;
  } else if (auction.totalClearedUsdcMicro >= auction.organicQuorumMicro) {
    quorumProjectedMet = true;
  } else if (auction.p2ClearingLocked) {
    const p2Clear = auction.p2ClearingPriceMicro;
    let passClearableUsdcMicro = 0n;
    if (p2Clear > 0n && remainingP2Lots > 0n) {
      let remLots = remainingP2Lots;
      for (const entry of ready) {
        if (remLots <= 0n) break;
        const escrow = entry.escrowUsdcMicro ?? 0n;
        if (escrow <= 0n) continue;
        const bidPriceMicro =
          entry.bucketIdx !== undefined && entry.bucketIdx < auction.bucketTickPricesMicro.length
            ? (auction.bucketTickPricesMicro[entry.bucketIdx] ?? entry.item.maxPriceMicro)
            : entry.item.maxPriceMicro;
        const ratioBps =
          bidPriceMicro > p2Clear
            ? BigInt(auction.p2StrictFillBps)
            : bidPriceMicro === p2Clear
              ? BigInt(auction.p2MarginalFillBps)
              : 0n;
        if (ratioBps <= 0n) continue;

        const ratioBudget = (escrow * ratioBps) / 10_000n;
        const netTokenBudget = (ratioBudget * 10_000n) / feeDenom;
        let lots = netTokenBudget / p2Clear;
        if (lots > remLots) {
          lots = remLots;
        }
        let spent = lots * p2Clear;
        const p2Fee = (spent * feeBpsBig + 9_999n) / 10_000n;
        if (spent + p2Fee > escrow && lots > 0n) {
          lots -= 1n;
          spent = lots * p2Clear;
        }
        remLots -= lots;
        passClearableUsdcMicro += spent;
      }
      const maxSupplySpendMicro = remainingP2Lots * p2Clear;
      if (passClearableUsdcMicro > maxSupplySpendMicro) {
        passClearableUsdcMicro = maxSupplySpendMicro;
      }
    }
    quorumProjectedMet =
      auction.totalClearedUsdcMicro + passClearableUsdcMicro >= auction.organicQuorumMicro;
  } else {
    // [Adv P1-3]: Whenever `!auction.p2ClearingLocked` and on-chain `totalClearedUsdcMicro`
    // has not yet met `organicQuorumMicro`, unconditionally emit `FinalizeEpoch.Partial (0)`
    // so on-chain locks exact `p2_clearing_price_micro`, `p2_strict_fill_bps`,
    // `p2_marginal_fill_bps`, and `total_cleared_usdc_micro` without EVER reverting
    // `QuorumNotMet` from lot-floor truncation, gross-escrow clearing-price push-up,
    // Prediction `> $1.00` bids, or non-zero unlocked `p2ClearingPriceMicro`.
    // On the next scan once `p2ClearingLocked === true`, `[Adv P1-2]` checks exact on-chain
    // `totalClearedUsdcMicro >= organicQuorumMicro` and emits 0-item `0x8D(2)` (or lets
    // `0x8D(0xFF)` abort proceed if quorum was not met).
    quorumProjectedMet = false;
  }

  const canEmitP2ToSettled =
    canFinalizeSettlement && noUnsettledRevealedRemaining && quorumProjectedMet;

  const plans: FallbackRevealTxPlan[] = [];
  for (let txIdx = 0; txIdx < txChunks.length; txIdx += 1) {
    const chunk = txChunks[txIdx]!;
    const groups = splitIntoIxGroups(chunk);
    const isLastTx = txIdx === txChunks.length - 1;
    const baseFinalizeEpoch = !canSettleNow
      ? FinalizeEpoch.RevealOnly
      : isLastTx && canEmitP2ToSettled
        ? FinalizeEpoch.P2ToSettled
        : FinalizeEpoch.Partial;

    const instructions: TransactionInstruction[] = groups.map((group, gIdx) => {
      const isLastIxOfTx = gIdx === groups.length - 1;
      const ixFinalizeEpoch =
        !canSettleNow
          ? FinalizeEpoch.RevealOnly
          : isLastTx && isLastIxOfTx && canEmitP2ToSettled
            ? FinalizeEpoch.P2ToSettled
            : FinalizeEpoch.Partial;

      return buildRevealAndClearGenesisBatchInstruction(
        {
          caller,
          auctionPda,
          auctionAuthPda,
          usdcVault,
          bidAccountPairs: group.map((e) => ({
            bidReceiptPda: e.bidReceiptPda,
            bidderUsdcAta: e.bidderUsdcAta,
          })),
        },
        {
          finalizeEpoch: ixFinalizeEpoch,
          items: group.map((e) => e.item),
        },
        programId
      );
    });

    const estimatedBytes = estimateFallbackRevealTxBytes({
      auctionPda,
      auctionAuthPda,
      usdcVault,
      caller,
      structuredProgramId: programId,
      ixGroups: groups,
      useAlt,
    });

    plans.push({
      kind: "GENESIS_FALLBACK_REVEAL_BATCH",
      auctionId: auction.auctionId,
      auctionPda,
      batchIndex: txIdx,
      useAlt,
      finalizeEpoch: baseFinalizeEpoch,
      totalItems: chunk.length,
      estimatedBytes,
      bidSeqs: chunk.map((e) => e.item.bidSeq),
      instructions,
    });
  }

  return plans;
}

export interface AbortedPolSweepPlan {
  readonly kind: "GENESIS_ABORTED_POL_SWEEP";
  readonly auctionId: bigint;
  readonly auctionPda: PublicKey;
  readonly polUsdcMicro: bigint;
  readonly insuranceVault: PublicKey;
  readonly instruction: TransactionInstruction;
}

/**
 * Evaluate whether an aborted `FairGenesisAuction` is ready for permissionless POL treasury
 * sweep (`0x90 ClaimTeeBond` with `[globalConfig(R), insuranceVault(W)]`):
 * `phase === GENESIS_PHASE_ABORTED && allocatedSupplyLots === 0n && totalEscrowedUsdcMicro === 0n && polUsdcMicro > 0n`.
 */
export function evaluateAbortedPolSweep(params: {
  readonly auctionPda: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly caller: PublicKey;
  readonly callerUsdcAta: PublicKey;
  readonly globalConfig: PublicKey;
  readonly insuranceVault: PublicKey;
  readonly structuredProgramId?: PublicKey;
}): AbortedPolSweepPlan | null {
  const { auctionPda, auction, caller, callerUsdcAta, globalConfig, insuranceVault } = params;
  const programId = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;

  // Exact Rust predicate (`genesis_handlers.rs:2268-2271` & `2358-2363`)
  if (
    auction.phase !== GenesisPhase.Aborted ||
    auction.allocatedSupplyLots !== 0n ||
    auction.totalEscrowedUsdcMicro !== 0n ||
    auction.polUsdcMicro <= 0n
  ) {
    return null;
  }

  const auctionAuthPda = deriveAuctionAuthPda(auction.auctionId, programId).address;
  const usdcVault = new PublicKey(auction.usdcVaultBytes);

  const instruction = buildClaimTeeBondInstruction(
    {
      creator: caller,
      creatorUsdcAta: callerUsdcAta,
      auctionPda,
      auctionAuthPda,
      usdcVault,
      protocolTreasuryAccounts: {
        globalConfig,
        insuranceVault,
      },
    },
    programId
  );

  return {
    kind: "GENESIS_ABORTED_POL_SWEEP",
    auctionId: auction.auctionId,
    auctionPda,
    polUsdcMicro: auction.polUsdcMicro,
    insuranceVault,
    instruction,
  };
}

// ============================================================================
// 2. MTUVE EPOCH-ROTATION & STALE-TICKET LIVENESS (`0x35:3` & `0x35:6`)
// ============================================================================

export interface ObservedWithdrawTicket {
  readonly address?: PublicKey;
  readonly ownerUsdcAta?: PublicKey;
  readonly ticket: WithdrawNoticeTicketData;
}

export interface StaleTicketPrunePlan {
  readonly kind: "MTUVE_PRUNE_STALE_TICKET";
  readonly trancheKind: number;
  readonly trancheVaultPda: PublicKey;
  readonly ticketPda: PublicKey;
  readonly ticketId: bigint;
  readonly ticketEpoch: bigint;
  readonly vaultEpoch: bigint;
  readonly reason: "STALE_EPOCH" | "DUST_SWEEP";
  readonly instruction: TransactionInstruction;
}

export interface EpochMintRotationPlan {
  readonly kind: "MTUVE_ROTATE_EPOCH_MINT";
  readonly trancheKind: number;
  readonly trancheVaultPda: PublicKey;
  readonly targetEpoch: bigint;
  readonly previousMintEpoch: bigint;
  readonly newReceiptMint: PublicKey;
  readonly newReceiptMintBump: number;
  readonly newQueueEscrow: PublicKey;
  readonly newQueueEscrowBump: number;
  /** On-chain `0x35:6` requires `global.admin_authority` signer (`stage2_handlers.rs:2545`). */
  readonly requiresAdminSigner: true;
  readonly instruction: TransactionInstruction;
}

export interface MtuveLivenessReport {
  readonly trancheKind: number;
  readonly trancheVaultPda: PublicKey;
  readonly epochRotationPending: boolean;
  readonly staleTicketPrunes: readonly StaleTicketPrunePlan[];
  readonly epochRotation: EpochMintRotationPlan | null;
  readonly rotationBlockedReasons: readonly string[];
}

/**
 * Audit a `TrancheVaultState` PDA and its active `WithdrawNoticeTicket` accounts:
 * 1. When `shareEpoch > activeMintEpoch` (stale-epoch tickets immediately prunable per
 *    `stage2_clearing.rs:1664`) or when matured dust tickets (`<= 1_000_000` micro-shares = 1.0 share
 *    and `nowTsS >= earliestSettleTsS` per `stage2_clearing.rs:1680-1684`) exist, emits permissionless
 *    `0x35:3` (`TRANCHE_SUBOP_PRUNE_STALE_OR_DUST`) instructions.
 * 2. Once `shareEpoch > activeMintEpoch` AND `realizedEquityMicro === 0n && queuedSharesTotal === 0n &&
 *    totalTicketsActive === 0n && lockedExposureMicro === 0n && seniorLoanToMlpMicro === 0n &&
 *    seniorBasisNotionalMicro === 0n`, derives the canonical 3-seed `(receiptMint, queueEscrow)` PDAs
 *    for `vault.shareEpoch` and emits `0x35:6` (`TRANCHE_SUBOP_ROTATE_EPOCH_MINT`).
 */
export function evaluateMtuveEpochLiveness(params: {
  readonly trancheVaultPda: PublicKey;
  readonly vault: TrancheVaultStateData;
  readonly tickets: readonly ObservedWithdrawTicket[];
  readonly nowTsS: bigint;
  readonly globalConfig?: PublicKey;
  readonly caller: PublicKey;
  readonly callerUsdcAta: PublicKey;
  readonly adminAuthority?: PublicKey;
  readonly clearingProgramId?: PublicKey;
}): MtuveLivenessReport {
  const clearingProgramId = params.clearingProgramId ?? PROGRAM_ID;
  const globalConfig =
    params.globalConfig ?? deriveGlobalConfigPda(clearingProgramId).address;
  const { trancheVaultPda, vault, tickets, caller, callerUsdcAta } = params;

  const epochRotationPending =
    vault.trancheKind !== TrancheKind.Sitg &&
    vault.shareEpoch > 0n &&
    vault.shareEpoch > vault.activeMintEpoch;

  const queueEscrowAta = new PublicKey(vault.queueEscrowAtaBytes);
  const receiptMint = new PublicKey(vault.receiptMintBytes);
  const trancheUsdcVault = new PublicKey(vault.usdcTokenVaultBytes);

  const staleTicketPrunes: StaleTicketPrunePlan[] = [];

  if (vault.trancheKind !== TrancheKind.Sitg && (vault.totalTicketsActive > 0n || tickets.length > 0)) {
    for (const obs of tickets) {
      const t = obs.ticket;
      if (t.status !== TICKET_STATUS_QUEUED) continue;
      if (t.trancheKind !== vault.trancheKind) continue;

      const isStaleEpoch = t.shareEpochAtReq < vault.shareEpoch;
      const isDust =
        t.shares <= TRANCHE_DUST_SWEEP_SHARES && params.nowTsS >= t.earliestSettleTsS;
      if (!isStaleEpoch && !isDust) continue;

      const ticketPda =
        obs.address ??
        deriveWithdrawTicketPda(trancheVaultPda, t.ownerBytes, t.ticketId, clearingProgramId)
          .address;
      const ownerUsdcAta = obs.ownerUsdcAta ?? callerUsdcAta;

      // Exact account layout (`stage2_handlers.rs:2435`):
      // [0] globalConfig (R), [1] caller (S,R), [2] trancheVault (W),
      // [3] ticketPda (W), [4] queueEscrow (W), [5] receiptMint (W),
      // [6] trancheUsdcVault (W), [7] ownerUsdcAta (W), [8] SPL_TOKEN_PROGRAM_ID (R)
      const instruction = buildManageTrancheVaultInstruction(
        {
          globalConfig,
          caller,
          trancheVault: trancheVaultPda,
          callerWritable: false,
          subAccounts: [
            ticketPda,
            queueEscrowAta,
            receiptMint,
            trancheUsdcVault,
            ownerUsdcAta,
          ],
          readonlyAccounts: [SPL_TOKEN_PROGRAM_ID],
        },
        {
          subOp: TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
          trancheKind: vault.trancheKind,
          bump: t.bump,
          ticketId: t.ticketId,
          minSharesOrAssetsOut: 0n,
        },
        clearingProgramId
      );

      staleTicketPrunes.push({
        kind: "MTUVE_PRUNE_STALE_TICKET",
        trancheKind: vault.trancheKind,
        trancheVaultPda,
        ticketPda,
        ticketId: t.ticketId,
        ticketEpoch: t.shareEpochAtReq,
        vaultEpoch: vault.shareEpoch,
        reason: isStaleEpoch ? "STALE_EPOCH" : "DUST_SWEEP",
        instruction,
      });
    }
  }

  const rotationBlockedReasons: string[] = [];
  let epochRotation: EpochMintRotationPlan | null = null;

  if (epochRotationPending) {
    if (vault.realizedEquityMicro !== 0n) {
      rotationBlockedReasons.push(`realizedEquityMicro=${vault.realizedEquityMicro} != 0`);
    }
    if (vault.queuedSharesTotal !== 0n) {
      rotationBlockedReasons.push(`queuedSharesTotal=${vault.queuedSharesTotal} != 0`);
    }
    if (vault.totalTicketsActive !== 0n) {
      rotationBlockedReasons.push(`totalTicketsActive=${vault.totalTicketsActive} != 0`);
    }
    if (vault.lockedExposureMicro !== 0n) {
      rotationBlockedReasons.push(`lockedExposureMicro=${vault.lockedExposureMicro} != 0`);
    }
    if (vault.seniorLoanToMlpMicro !== 0n) {
      rotationBlockedReasons.push(`seniorLoanToMlpMicro=${vault.seniorLoanToMlpMicro} != 0`);
    }
    if (vault.seniorBasisNotionalMicro !== 0n) {
      rotationBlockedReasons.push(`seniorBasisNotionalMicro=${vault.seniorBasisNotionalMicro} != 0`);
    }

    if (rotationBlockedReasons.length === 0) {
      const derivedMint = deriveTrancheReceiptMintPda(
        vault.trancheKind,
        clearingProgramId,
        vault.shareEpoch
      );
      const derivedEscrow = deriveTrancheQueueEscrowPda(
        vault.trancheKind,
        clearingProgramId,
        vault.shareEpoch
      );
      const rotationSigner = params.adminAuthority ?? caller;

      // Exact account layout (`stage2_handlers.rs:2531-2544`):
      // [0] globalConfig (R), [1] admin (S,W), [2] trancheVault (W),
      // [3] newReceiptMint (W), [4] newQueueEscrow (W),
      // [5] SPL_TOKEN_PROGRAM_ID (R), [6] SYSTEM_PROGRAM_ID (R)
      const instruction = buildManageTrancheVaultInstruction(
        {
          globalConfig,
          caller: rotationSigner,
          trancheVault: trancheVaultPda,
          callerWritable: true,
          subAccounts: [derivedMint.address, derivedEscrow.address],
          readonlyAccounts: [SPL_TOKEN_PROGRAM_ID, SYSTEM_PROGRAM_ID],
        },
        {
          subOp: TRANCHE_SUBOP_ROTATE_EPOCH_MINT,
          trancheKind: vault.trancheKind,
          bump: derivedMint.bump,
          queueEscrowBump: derivedEscrow.bump,
        },
        clearingProgramId
      );

      epochRotation = {
        kind: "MTUVE_ROTATE_EPOCH_MINT",
        trancheKind: vault.trancheKind,
        trancheVaultPda,
        targetEpoch: vault.shareEpoch,
        previousMintEpoch: vault.activeMintEpoch,
        newReceiptMint: derivedMint.address,
        newReceiptMintBump: derivedMint.bump,
        newQueueEscrow: derivedEscrow.address,
        newQueueEscrowBump: derivedEscrow.bump,
        requiresAdminSigner: true,
        instruction,
      };
    }
  }

  return {
    trancheKind: vault.trancheKind,
    trancheVaultPda,
    epochRotationPending,
    staleTicketPrunes,
    epochRotation,
    rotationBlockedReasons,
  };
}

// ============================================================================
// 3. DCR & STRUCTURED NOTE LIVENESS (`0x23`, `0x47:7`, `0x83:0/2/3/4`)
// ============================================================================

export type DcrLivenessActionKind =
  | "DCR_FINALIZE_FAST_TRACK"
  | "DCR_EMERGENCY_VOID_TIMEOUT";

export interface DcrLivenessPlan {
  readonly kind: DcrLivenessActionKind;
  readonly marketId: number;
  readonly marketPda: PublicKey;
  readonly deadlineTsS: bigint;
  readonly reason: string;
  readonly instruction: TransactionInstruction;
}

export interface DcrMarketInput {
  readonly marketPda: PublicKey;
  readonly market: MarketStateAccount;
  readonly nowTsS: bigint;
  readonly caller: PublicKey;
  readonly globalConfig?: PublicKey;
  readonly insuranceVault?: PublicKey;
  readonly proposerMarginOrUsdc?: PublicKey;
  readonly challengerMargin?: PublicKey;
  /** Optional proposer USDC SPL ATA for SPL-vault custody (`bondInMargin === 2`) refunds on `0x23` / `0x47:7`. */
  readonly proposerUsdcAta?: PublicKey;
  /** Optional challenger USDC SPL ATA for SPL-vault custody (`bondInMargin === 2`) refunds on `0x47:7`. */
  readonly challengerUsdcAta?: PublicKey;
  /** Optional USDC mint enabling automatic ATA derivation for SPL-vault custody (`bondInMargin === 2`). */
  readonly usdcMint?: PublicKey;
  readonly simplexAnchorMarketPda?: PublicKey;
  readonly clearingProgramId?: PublicKey;
}

/**
 * Evaluate DCR liveness for a `MarketState`:
 * - **Unchallenged Fast-Track (`0x23`)**: `dcrState === DCR_STATE_FAST_TRACK_PENDING` and
 *   `nowTsS >= fastTrackUnlockTsS` -> emits permissionless `0x23 FinalizeDcrResolution (mode = 0)`.
 * - **Emergency Void Timeout (`0x47:7`)**: Non-parametric Binary DCR market past its grace window
 *   (`14d` for disputed `DCR_STATE_CIRCUIT_BREAKER_FROZEN` / pending non-child, `7d` for abandoned
 *   `DCR_STATE_UNRESOLVED` or Simplex child leg) -> emits permissionless `0x47:7` (`MICRO_ACTION_EMERGENCY_VOID`).
 */
export function evaluateMarketDcrLiveness(params: DcrMarketInput): DcrLivenessPlan | null {
  const clearingProgramId = params.clearingProgramId ?? PROGRAM_ID;
  const globalConfig =
    params.globalConfig ?? deriveGlobalConfigPda(clearingProgramId).address;
  const { marketPda, market, nowTsS, caller } = params;

  if (
    market.marketStatus === MARKET_STATUS_RESOLVED ||
    market.resolutionKind !== RESOLUTION_NON_PARAMETRIC_DCR ||
    market.dcrState === DCR_STATE_FINALIZED
  ) {
    return null;
  }

  const isSimplexChild = market.isSimplexMarket && market.simplexOutcomeIdx > 0;
  const resolvedAnchorPda =
    params.simplexAnchorMarketPda ??
    (isSimplexChild && market.simplexAnchorMktId > 0
      ? deriveMarketStatePda(market.simplexAnchorMktId, clearingProgramId).address
      : undefined);

  // Priority 1: Emergency Void timeout (`0x47:7`) when frozen dispute exceeded 14d (or unresolved exceeded 7d)
  if (market.instrumentKind === INSTRUMENT_BINARY_OUTCOME && market.expiryTsS > 0n) {
    const requiredGraceS =
      isSimplexChild || market.dcrState === DCR_STATE_UNRESOLVED
        ? DCR_EMERGENCY_VOID_ABANDONED_GRACE_S
        : DCR_EMERGENCY_VOID_FROZEN_GRACE_S;
    const voidDeadlineTsS = market.expiryTsS + requiredGraceS;

    // For frozen disputes or unresolved abandoned markets past grace (or fast-track past 14d fallback)
    const shouldVoid =
      nowTsS >= voidDeadlineTsS &&
      (market.dcrState === DCR_STATE_CIRCUIT_BREAKER_FROZEN ||
        market.dcrState === DCR_STATE_UNRESOLVED);

    if (shouldVoid) {
      const orderbookSlab = new PublicKey(market.orderbookSlab);
      const isMarginCustody = market.bondInMargin === BOND_CUSTODY_MARGIN;
      const isSplCustody = market.bondInMargin === BOND_CUSTODY_SPL_VAULT;

      const primaryMargin =
        isMarginCustody && market.proposerBondMicroUsdc > 0n
          ? params.proposerMarginOrUsdc ??
            deriveMarginAccountPda(market.dcrProposer, 0, clearingProgramId).address
          : undefined;
      const victimMargin =
        isMarginCustody && market.challengerBondMicroUsdc > 0n
          ? params.challengerMargin ??
            deriveMarginAccountPda(market.dcrChallenger, 0, clearingProgramId).address
          : undefined;

      const splVoidNeeded =
        isSplCustody &&
        (market.proposerBondMicroUsdc > 0n || market.challengerBondMicroUsdc > 0n);

      let splVoidRefundAccounts:
        | {
            marketUsdcVault: PublicKey;
            tokenProgram: PublicKey;
            proposerUsdcAta?: PublicKey;
            challengerUsdcAta?: PublicKey;
          }
        | undefined;

      if (splVoidNeeded) {
        const sameSplOwner =
          market.proposerBondMicroUsdc > 0n &&
          market.challengerBondMicroUsdc > 0n &&
          market.dcrProposer === market.dcrChallenger;

        const proposerUsdcAta =
          market.proposerBondMicroUsdc > 0n
            ? params.proposerUsdcAta ??
              params.proposerMarginOrUsdc ??
              (params.usdcMint
                ? deriveAssociatedTokenAddress(market.dcrProposer, params.usdcMint).address
                : undefined)
            : undefined;
        const challengerUsdcAta =
          market.challengerBondMicroUsdc > 0n && !sameSplOwner
            ? params.challengerUsdcAta ??
              (params.usdcMint
                ? deriveAssociatedTokenAddress(market.dcrChallenger, params.usdcMint).address
                : undefined)
            : undefined;

        if (
          (market.proposerBondMicroUsdc > 0n && !proposerUsdcAta) ||
          (market.challengerBondMicroUsdc > 0n && !sameSplOwner && !challengerUsdcAta)
        ) {
          return null;
        }

        splVoidRefundAccounts = {
          marketUsdcVault: new PublicKey(market.usdcVault),
          tokenProgram: SPL_TOKEN_PROGRAM_ID,
          proposerUsdcAta,
          challengerUsdcAta,
        };
      }

      const instruction = buildManageMicroSlabInstruction(
        {
          signer: caller,
          globalConfig,
          marketState: marketPda,
          orderbookSlab,
          anchorMarket: resolvedAnchorPda,
          primaryMargin,
          victimMargin,
          splVoidRefundAccounts,
        },
        { action: MICRO_ACTION_EMERGENCY_VOID },
        clearingProgramId
      );

      return {
        kind: "DCR_EMERGENCY_VOID_TIMEOUT",
        marketId: market.marketId,
        marketPda,
        deadlineTsS: voidDeadlineTsS,
        reason:
          market.dcrState === DCR_STATE_CIRCUIT_BREAKER_FROZEN
            ? `DCR dispute frozen past 14d emergency void timeout (expiry=${market.expiryTsS}, deadline=${voidDeadlineTsS})`
            : `DCR market unresolved past 7d abandoned emergency void timeout (expiry=${market.expiryTsS}, deadline=${voidDeadlineTsS})`,
        instruction,
      };
    }
  }

  // Priority 2: Unchallenged Fast-Track past challenge deadline (`0x23`)
  if (
    market.dcrState === DCR_STATE_FAST_TRACK_PENDING &&
    market.fastTrackUnlockTsS > 0n &&
    nowTsS >= market.fastTrackUnlockTsS
  ) {
    const marketUsdcVault = new PublicKey(market.usdcVault);
    const isSplCustody = market.bondInMargin === BOND_CUSTODY_SPL_VAULT;
    const resolvedSplProposerAta =
      params.proposerUsdcAta ??
      params.proposerMarginOrUsdc ??
      (params.usdcMint
        ? deriveAssociatedTokenAddress(market.dcrProposer, params.usdcMint).address
        : undefined);
    if (isSplCustody && (!resolvedSplProposerAta || !params.insuranceVault)) {
      return null;
    }
    const winnerMarginOrUsdc = isSplCustody
      ? resolvedSplProposerAta!
      : params.proposerMarginOrUsdc ??
        deriveMarginAccountPda(market.dcrProposer, 0, clearingProgramId).address;

    const instruction = buildFinalizeDcrResolutionInstruction(
      {
        caller,
        globalConfig,
        marketState: marketPda,
        marketUsdcVault,
        winnerMarginOrUsdc,
        insuranceVault: isSplCustody ? params.insuranceVault : undefined,
        sysvarInstructions: isSplCustody ? SYSVAR_INSTRUCTIONS_ID : undefined,
        tokenProgram: isSplCustody ? SPL_TOKEN_PROGRAM_ID : undefined,
        simplexAnchorMarket: resolvedAnchorPda,
        orderbookSlab: market.isMicroSlab ? new PublicKey(market.orderbookSlab) : undefined,
      },
      {
        mode: 0,
        ed25519IxIdx: NO_ED25519_IX,
      },
      clearingProgramId
    );

    return {
      kind: "DCR_FINALIZE_FAST_TRACK",
      marketId: market.marketId,
      marketPda,
      deadlineTsS: market.fastTrackUnlockTsS,
      reason: `DCR fast-track challenge window elapsed (unlockTsS=${market.fastTrackUnlockTsS}, nowTsS=${nowTsS})`,
      instruction,
    };
  }

  return null;
}

export type NoteLivenessActionKind =
  | "NOTE_OBSERVE_AUTOCALL_OR_RANGE"
  | "NOTE_OBSERVE_SHARK_FIN_KO"
  | "NOTE_CLN_EMERGENCY_VOID"
  | "NOTE_SETTLE_MATURITY";

export interface StructuredNoteLivenessPlan {
  readonly kind: NoteLivenessActionKind;
  readonly seriesId: bigint;
  readonly seriesPda: PublicKey;
  readonly action: 0 | 2 | 3 | 4;
  readonly requiresLazerEd25519Precompile: boolean;
  readonly requiresAdminSigner: boolean;
  readonly reason: string;
  readonly instruction: TransactionInstruction;
}

/**
 * Evaluate liveness for a `StructuredNoteSeries` (`0x83 ObserveAutocallOrBreaker`):
 * - `action = 4`: Fixed/matured series past `expiryTsS` (excluding CLN).
 * - `action = 0`: Autocallable / Range Accrual series past `nextObsTsS` before expiry.
 * - `action = 2`: Shark-Fin series when observed spot/EMA breaches `barrierKiMicro` (or observation due).
 * - `action = 3`: CLN series past 14-day post-expiry emergency void window (`lazerEd25519Ix = 0xFF`).
 */
export function evaluateStructuredNoteLiveness(params: {
  readonly seriesPda: PublicKey;
  readonly series: StructuredNoteSeriesData;
  readonly nowTsS: bigint;
  readonly caller: PublicKey;
  readonly adminAuthority?: PublicKey;
  readonly globalConfig?: PublicKey;
  readonly insuranceVault?: PublicKey;
  readonly lazerStorage?: PublicKey;
  readonly lazerEd25519Ix?: number;
  /** Optional live oracle spot/EMA price in micro-USDC for Shark-Fin KO barrier trigger detection. */
  readonly observedSpotMicro?: bigint;
  readonly clearingProgramId?: PublicKey;
  readonly structuredProgramId?: PublicKey;
}): StructuredNoteLivenessPlan | null {
  const clearingProgramId = params.clearingProgramId ?? PROGRAM_ID;
  const structuredProgramId = params.structuredProgramId ?? STRUCTURED_PROGRAM_ID;
  const globalConfig =
    params.globalConfig ?? deriveGlobalConfigPda(clearingProgramId).address;
  const lazerStorage = params.lazerStorage ?? PYTH_LAZER_STORAGE_ID;
  const { seriesPda, series, nowTsS, caller } = params;

  if (series.status !== SERIES_STATUS_ACTIVE) {
    return null;
  }

  const seriesAuthPda = deriveSeriesAuthPda(series.seriesId, structuredProgramId).address;
  const unwindAccounts = params.insuranceVault
    ? {
        seriesMarginPda: deriveSeriesMarginPda(
          series.seriesId,
          structuredProgramId,
          clearingProgramId
        ).address,
        seriesUsdcVault: new PublicKey(series.usdcVaultBytes),
        insuranceVault: params.insuranceVault,
        clearingProgram: clearingProgramId,
        tokenProgram: SPL_TOKEN_PROGRAM_ID,
      }
    : undefined;

  // Case 1: CLN 14d post-expiry permissionless emergency void (`0x83:3`, no Ed25519 needed)
  if (series.templateKind === NoteTemplateKind.Cln) {
    if (series.expiryTsS > 0n && nowTsS >= series.expiryTsS + CLN_EMERGENCY_VOID_GRACE_S) {
      const instruction = buildObserveAutocallOrBreakerInstruction(
        {
          crank: caller,
          seriesPda,
          seriesAuthPda,
          globalConfig,
          unwindAccounts,
        },
        {
          action: 3,
          lazerEd25519Ix: NO_ED25519_IX,
        },
        structuredProgramId
      );
      return {
        kind: "NOTE_CLN_EMERGENCY_VOID",
        seriesId: series.seriesId,
        seriesPda,
        action: 3,
        requiresLazerEd25519Precompile: false,
        requiresAdminSigner: false,
        reason: `CLN series past 14d post-expiry emergency void window (expiry=${series.expiryTsS}, now=${nowTsS})`,
        instruction,
      };
    }
    return null;
  }

  const lazerEd25519Ix = params.lazerEd25519Ix ?? 0;

  // Case 2: Series past `expiryTsS` -> Maturity Settlement (`0x83:4`)
  if (series.expiryTsS > 0n && nowTsS >= series.expiryTsS) {
    const requiresAdminSigner = series.templateKind === NoteTemplateKind.MbasisSol;
    const crank = requiresAdminSigner ? (params.adminAuthority ?? caller) : caller;
    const instruction = buildObserveAutocallOrBreakerInstruction(
      {
        crank,
        seriesPda,
        seriesAuthPda,
        globalConfig,
        lazerStorage,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        unwindAccounts,
      },
      {
        action: 4,
        lazerEd25519Ix,
      },
      structuredProgramId
    );
    return {
      kind: "NOTE_SETTLE_MATURITY",
      seriesId: series.seriesId,
      seriesPda,
      action: 4,
      requiresLazerEd25519Precompile: true,
      requiresAdminSigner,
      reason: `Structured note series matured (expiryTsS=${series.expiryTsS}, nowTsS=${nowTsS})`,
      instruction,
    };
  }

  // Case 3: Shark-Fin Knock-Out barrier observation (`0x83:2`)
  if (series.templateKind === NoteTemplateKind.SharkFin) {
    const barrierBreached =
      params.observedSpotMicro !== undefined &&
      series.barrierKiMicro > 0n &&
      params.observedSpotMicro >= series.barrierKiMicro;
    const obsDue = series.nextObsTsS > 0n && nowTsS >= series.nextObsTsS;
    if (barrierBreached || obsDue) {
      const instruction = buildObserveAutocallOrBreakerInstruction(
        {
          crank: caller,
          seriesPda,
          seriesAuthPda,
          globalConfig,
          lazerStorage,
          sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
          unwindAccounts,
        },
        {
          action: 2,
          lazerEd25519Ix,
        },
        structuredProgramId
      );
      return {
        kind: "NOTE_OBSERVE_SHARK_FIN_KO",
        seriesId: series.seriesId,
        seriesPda,
        action: 2,
        requiresLazerEd25519Precompile: true,
        requiresAdminSigner: false,
        reason: barrierBreached
          ? `Shark-Fin spot=${params.observedSpotMicro} >= barrierKiMicro=${series.barrierKiMicro}`
          : `Shark-Fin observation due (nextObsTsS=${series.nextObsTsS}, nowTsS=${nowTsS})`,
        instruction,
      };
    }
    return null;
  }

  // Case 4: Autocallable / Range Accrual scheduled observation (`0x83:0`)
  if (
    (series.templateKind === NoteTemplateKind.SolAutocallable ||
      series.templateKind === NoteTemplateKind.RangeAccrual) &&
    series.nextObsTsS > 0n &&
    nowTsS >= series.nextObsTsS
  ) {
    const instruction = buildObserveAutocallOrBreakerInstruction(
      {
        crank: caller,
        seriesPda,
        seriesAuthPda,
        globalConfig,
        lazerStorage,
        sysvarInstructions: SYSVAR_INSTRUCTIONS_ID,
        unwindAccounts,
      },
      {
        action: 0,
        lazerEd25519Ix,
      },
      structuredProgramId
    );
    return {
      kind: "NOTE_OBSERVE_AUTOCALL_OR_RANGE",
      seriesId: series.seriesId,
      seriesPda,
      action: 0,
      requiresLazerEd25519Precompile: true,
      requiresAdminSigner: false,
      reason: `Autocall/Range observation due (nextObsTsS=${series.nextObsTsS}, nowTsS=${nowTsS})`,
      instruction,
    };
  }

  return null;
}
