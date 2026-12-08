import {
  encodeBatchUpdateMarketIx as sdkEncodeBatchUpdateMarketIx,
  getAcePriorityTier,
  type CancelOrderArgs,
  type ExecuteHybridTradeArgs,
  type PlaceMakerOrderArgs,
} from "@meridian/sdk/instructions";
import { ORDER_FLAG_POST_ONLY } from "@meridian/sdk/codecs";

/**
 * ACE Priority Tier Batch Sequencer (`Tier 0 -> Tier 1 -> Tier 2 -> Tier 3 -> Tier 4`).
 *
 * Enforces `Constitutional Rule L3.1` by sorting operations strictly by `(opcode >> 4)`:
 *   Tier 0 (`0x00..0x03`): Oracle Sync & Admin
 *   Tier 1 (`0x10..0x12`): Maker Cancels
 *   Tier 2 (`0x20..0x23`): Liquidations & DCR
 *   Tier 3 (`0x30..0x32`): Maker PostOnly / pm-AMM LP / Tranched Collar
 *   Tier 4 (`0x40..0x43`): Aggressive Takers & Collateral
 */
export const enum AceTier {
  OracleSync = 0,
  MakerCancel = 1,
  LiquidationAndDcr = 2,
  MakerPost = 3,
  AggressiveTaker = 4,
}

export const ACE_TIER_LABELS: Record<AceTier, string> = {
  [AceTier.OracleSync]: "Tier 0: OracleSync (0x00..0x03)",
  [AceTier.MakerCancel]: "Tier 1: MakerCancel (0x10..0x12)",
  [AceTier.LiquidationAndDcr]: "Tier 2: Liquidation/DCR (0x20..0x23)",
  [AceTier.MakerPost]: "Tier 3: MakerPost/LP/Collar (0x30..0x32)",
  [AceTier.AggressiveTaker]: "Tier 4: Taker/Batch/Collateral (0x40..0x43)",
};

export function getAceTier(opcode: number): AceTier {
  const tier = getAcePriorityTier(opcode);
  if (tier > 4) {
    throw new RangeError(`Invalid Meridian opcode 0x${opcode.toString(16)}: tier=${tier}`);
  }
  return tier as AceTier;
}

export interface AceQueuedOperation<TAccount = string> {
  readonly id: string;
  readonly opcode: number;
  readonly marketId: number;
  readonly programId?: TAccount;
  readonly ixData: Uint8Array;
  readonly accounts: readonly {
    readonly pubkey: TAccount;
    readonly isSigner: boolean;
    readonly isWritable: boolean;
  }[];
  readonly preInstructions?: readonly {
    readonly programId: TAccount;
    readonly ixData: Uint8Array;
    readonly accounts: readonly {
      readonly pubkey: TAccount;
      readonly isSigner: boolean;
      readonly isWritable: boolean;
    }[];
  }[];
  readonly label?: string;
}

export interface SequencedOperation<TAccount = string> extends AceQueuedOperation<TAccount> {
  readonly tier: AceTier;
  readonly seq: number;
  readonly enqueuedAtMs: number;
}

export type BatchCancelOp = CancelOrderArgs;
export type BatchPostOp = PlaceMakerOrderArgs;
export type BatchTakeOp = ExecuteHybridTradeArgs;

export interface AceFlushReceipt {
  readonly executedCount: number;
  readonly orderedOpcodes: readonly number[];
  readonly orderedTiers: readonly AceTier[];
  readonly countsByTier: Readonly<Record<AceTier, number>>;
  readonly makerCancelsStrictlyBeforeTakers: boolean;
  readonly durationMs: number;
}

/**
 * Deterministic comparator ordering by ACE priority tier `(opcode >> 4)` ascending,
 * breaking intra-tier ties by FIFO enqueue `seq`.
 */
export function compareAcePriority<TAccount>(
  a: SequencedOperation<TAccount>,
  b: SequencedOperation<TAccount>,
): number {
  if (a.tier !== b.tier) {
    return a.tier - b.tier;
  }
  return a.seq - b.seq;
}

/**
 * Pack an atomic `BatchUpdateMarket` (`0x41`) instruction enforcing `ORDER_FLAG_POST_ONLY`
 * on Phase 2 posts using `@meridian/sdk`.
 */
export function encodeBatchUpdateMarketIx(
  cancels: readonly BatchCancelOp[],
  posts: readonly BatchPostOp[],
  takes: readonly BatchTakeOp[],
): Uint8Array {
  if (cancels.length > 255 || posts.length > 255 || takes.length > 255) {
    throw new RangeError("BatchUpdateMarket supports at most 255 operations per phase");
  }
  return sdkEncodeBatchUpdateMarketIx({
    cancels,
    posts: posts.map((p) => ({ ...p, flags: p.flags | ORDER_FLAG_POST_ONLY })),
    takes,
  });
}

/**
 * In-memory ACE Priority Batch Sequencer.
 * Buffers mixed concurrent intents (oracle cranks, maker cancels, liquidations, posts, HFT takers)
 * and flushes them in provably strict `(opcode >> 4)` order.
 */
export class AceBatchSequencer<TAccount = string> {
  private queue: SequencedOperation<TAccount>[] = [];
  private nextSeq = 0;
  public totalBatchesFlushed = 0;
  public totalOperationsSequenced = 0;

  enqueue(op: AceQueuedOperation<TAccount>, nowMs = Date.now()): SequencedOperation<TAccount> {
    if (op.ixData.length === 0) {
      throw new Error(`Operation ${op.id} has empty ixData`);
    }
    const wireOpcode = op.ixData[0]!;
    if (wireOpcode !== op.opcode) {
      throw new Error(
        `Operation ${op.id} opcode mismatch: declared 0x${op.opcode.toString(16)} vs wire 0x${wireOpcode.toString(16)}`,
      );
    }
    const item: SequencedOperation<TAccount> = {
      ...op,
      tier: getAceTier(op.opcode),
      seq: this.nextSeq++,
      enqueuedAtMs: nowMs,
    };
    this.queue.push(item);
    return item;
  }

  size(): number {
    return this.queue.length;
  }

  peekSorted(): readonly SequencedOperation<TAccount>[] {
    return [...this.queue].sort(compareAcePriority);
  }

  drainSorted(): SequencedOperation<TAccount>[] {
    if (this.queue.length === 0) return [];
    const batch = this.queue;
    this.queue = [];
    batch.sort(compareAcePriority);
    return batch;
  }

  async flush(
    submitSorted: (batch: readonly SequencedOperation<TAccount>[]) => Promise<void>,
  ): Promise<AceFlushReceipt> {
    const t0 = performance.now();
    const sorted = this.drainSorted();
    if (sorted.length > 0) {
      await submitSorted(sorted);
    }

    const countsByTier: Record<AceTier, number> = {
      [AceTier.OracleSync]: 0,
      [AceTier.MakerCancel]: 0,
      [AceTier.LiquidationAndDcr]: 0,
      [AceTier.MakerPost]: 0,
      [AceTier.AggressiveTaker]: 0,
    };

    let seenTaker = false;
    let cancelBeforeTaker = true;
    for (const op of sorted) {
      countsByTier[op.tier] += 1;
      if (op.tier === AceTier.AggressiveTaker) {
        seenTaker = true;
      } else if (op.tier === AceTier.MakerCancel && seenTaker) {
        cancelBeforeTaker = false;
      }
    }

    this.totalBatchesFlushed += 1;
    this.totalOperationsSequenced += sorted.length;

    return {
      executedCount: sorted.length,
      orderedOpcodes: sorted.map((o) => o.opcode),
      orderedTiers: sorted.map((o) => o.tier),
      countsByTier,
      makerCancelsStrictlyBeforeTakers: cancelBeforeTaker,
      durationMs: performance.now() - t0,
    };
  }
}
