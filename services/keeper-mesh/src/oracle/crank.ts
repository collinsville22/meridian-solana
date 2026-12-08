import {
  encodePythLazerMessage,
  encodeSyncPythLazerAndJitoIx,
  type PythLazerFeedInput,
} from "@meridian/sdk/instructions";
import {
  buildEd25519SigVerifyData,
  buildSingleSysvarInstructions,
  signEd25519,
  type Ed25519Keypair,
} from "../crypto/ed25519";
import type { NormalizedPriceFeed } from "./hermes";

export type LazerFeedWireEntry = PythLazerFeedInput;

export interface SignedLazerPackage {
  readonly timestampUs: bigint;
  readonly feeds: readonly LazerFeedWireEntry[];
  readonly lazerMessage: Uint8Array;
  readonly signature: Uint8Array;
  readonly ed25519IxData: Uint8Array;
  readonly sysvarInstructionsData: Uint8Array;
  readonly syncIxData: Uint8Array;
}

export interface OracleCrankDecision {
  readonly shouldPush: boolean;
  readonly reason: "initial" | "price-delta" | "slot-heartbeat" | "forced" | "skip";
  readonly maxDeltaBps: number;
}

/** Encode Pyth Lazer binary payload (`magic = 0x97a627c9`) via `@meridian/sdk`. */
export function encodePythLazerPayload(
  timestampUs: bigint,
  feeds: readonly LazerFeedWireEntry[],
  channel = 1,
): Uint8Array {
  for (const f of feeds) {
    if (f.priceMicroUsdc <= 0n) {
      throw new RangeError(`Feed ${f.feedId} price must be > 0`);
    }
    if (f.confBps < 0 || f.confBps > 500) {
      throw new RangeError(`Feed ${f.feedId} confBps=${f.confBps} exceeds 500 bps cap`);
    }
  }
  return encodePythLazerMessage({ timestampUs, channel, feeds });
}

/** Encode `SyncPythLazerAndJito` (`0x02`) instruction bytes via `@meridian/sdk`. */
export function encodeSyncPythLazerIx(feedCount: number, ed25519IxIdx = 0): Uint8Array {
  if (feedCount < 1 || feedCount > 16) {
    throw new RangeError(`feedCount must be 1..16, got ${feedCount}`);
  }
  return encodeSyncPythLazerAndJitoIx({ feedCount, ed25519IxIdx });
}

/**
 * Stateful Pyth Lazer / Hermes Oracle Crank builder (`0x02 SyncPythLazerAndJito`).
 * Enforces monotonic microsecond timestamps and slot/bps push gating.
 */
export class OracleCrankEngine {
  private signer: Ed25519Keypair;
  private readonly thresholdBps: number;
  private readonly maxSlotGapMs: number;
  private readonly lastPushedPrices: Map<number, bigint> = new Map();
  private lastPushAtMs = 0;
  private lastTimestampUs = 0n;
  private anchoredBaseArenaUs: bigint | null = null;
  private anchoredBaseWallMs: number | null = null;
  public totalUpdatesBuilt = 0;

  constructor(
    signer: Ed25519Keypair,
    thresholdBps = 5,
    maxSlotGapMs = 400,
  ) {
    this.signer = signer;
    this.thresholdBps = thresholdBps;
    this.maxSlotGapMs = maxSlotGapMs;
  }

  setSigner(signer: Ed25519Keypair): void {
    this.signer = signer;
  }

  getSigner(): Ed25519Keypair {
    return this.signer;
  }

  getSignerPublicKey(): Uint8Array {
    return this.signer.publicKeyBytes;
  }

  /**
   * Ensure strictly monotonic microsecond timestamps above any observed on-chain `last_lazer_ts_us`.
   * If `minOnChainTsUs` is anchored in Genesis simulation time (>1 day behind wall clock), smoothly
   * advance relative to `minOnChainTsUs` so 24h/7d markets do not prematurely expire in 1 tick.
   */
  reserveMonotonicTimestampUs(
    publishTimeSec: number,
    minOnChainTsUs = 0n,
    nowMs = Date.now(),
  ): bigint {
    const wallUs = BigInt(Math.max(publishTimeSec * 1000, nowMs)) * 1000n;
    const oneDayUs = 86_400_000_000n;
    let candidate: bigint;

    if (minOnChainTsUs > 0n && wallUs - minOnChainTsUs > oneDayUs) {
      if (this.anchoredBaseArenaUs === null || this.anchoredBaseWallMs === null) {
        this.anchoredBaseArenaUs = minOnChainTsUs;
        this.anchoredBaseWallMs = nowMs;
      }
      const elapsedMs = Math.max(1, nowMs - this.anchoredBaseWallMs);
      candidate = this.anchoredBaseArenaUs + BigInt(elapsedMs) * 1000n;
    } else {
      candidate = wallUs;
    }

    if (candidate <= this.lastTimestampUs) {
      candidate = this.lastTimestampUs + 1_000n;
    }
    if (candidate <= minOnChainTsUs) {
      candidate = minOnChainTsUs + 1_000n;
    }
    this.lastTimestampUs = candidate;
    return candidate;
  }

  evaluatePushTrigger(
    feeds: readonly NormalizedPriceFeed[],
    nowMs = Date.now(),
    force = false,
  ): OracleCrankDecision {
    if (feeds.length === 0) {
      return { shouldPush: false, reason: "skip", maxDeltaBps: 0 };
    }
    if (force) {
      return { shouldPush: true, reason: "forced", maxDeltaBps: 0 };
    }
    if (this.lastPushAtMs === 0) {
      return { shouldPush: true, reason: "initial", maxDeltaBps: 0 };
    }

    let maxDeltaBps = 0;
    for (const f of feeds) {
      const prev = this.lastPushedPrices.get(f.lazerFeedId);
      if (prev === undefined || prev <= 0n) {
        return { shouldPush: true, reason: "initial", maxDeltaBps: 0 };
      }
      const diff = f.priceMicroUsdc >= prev ? f.priceMicroUsdc - prev : prev - f.priceMicroUsdc;
      const deltaBps = Number((diff * 10_000n) / prev);
      if (deltaBps > maxDeltaBps) {
        maxDeltaBps = deltaBps;
      }
    }

    if (maxDeltaBps >= this.thresholdBps) {
      return { shouldPush: true, reason: "price-delta", maxDeltaBps };
    }
    if (nowMs - this.lastPushAtMs >= this.maxSlotGapMs) {
      return { shouldPush: true, reason: "slot-heartbeat", maxDeltaBps };
    }
    return { shouldPush: false, reason: "skip", maxDeltaBps };
  }

  /** Sign and package a Pyth Lazer update for `0x02 SyncPythLazerAndJito`. */
  buildSignedSyncPackage(
    feeds: readonly NormalizedPriceFeed[],
    minOnChainTsUs = 0n,
    nowMs = Date.now(),
  ): SignedLazerPackage {
    const maxPublishSec = feeds.reduce(
      (acc, f) => (f.publishTimeSec > acc ? f.publishTimeSec : acc),
      0,
    );
    const timestampUs = this.reserveMonotonicTimestampUs(maxPublishSec, minOnChainTsUs, nowMs);

    const wireFeeds: LazerFeedWireEntry[] = feeds.map((f) => ({
      feedId: f.lazerFeedId,
      priceMicroUsdc: f.priceMicroUsdc,
      confBps: f.confBps,
    }));

    const lazerMessage = encodePythLazerPayload(timestampUs, wireFeeds);
    const signature = signEd25519(lazerMessage, this.signer.secretKey32);
    const ed25519IxData = buildEd25519SigVerifyData([
      {
        publicKey: this.signer.publicKeyBytes,
        signature,
        message: lazerMessage,
      },
    ]);
    const sysvarInstructionsData = buildSingleSysvarInstructions(ed25519IxData);
    const syncIxData = encodeSyncPythLazerIx(wireFeeds.length, 0);

    for (const f of feeds) {
      this.lastPushedPrices.set(f.lazerFeedId, f.priceMicroUsdc);
    }
    this.lastPushAtMs = nowMs;
    this.totalUpdatesBuilt += 1;

    return {
      timestampUs,
      feeds: wireFeeds,
      lazerMessage,
      signature,
      ed25519IxData,
      sysvarInstructionsData,
      syncIxData,
    };
  }
}
