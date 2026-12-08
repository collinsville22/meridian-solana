import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_STRICTLY_LESS,
  MARKET_STATUS_RESOLVED,
  RESOLUTION_PARAMETRIC_PYTH,
} from "@meridian/sdk/codecs";
import { encodeSettleParametricMarketIx as sdkEncodeSettleParametricIx } from "@meridian/sdk/instructions";
import {
  buildEd25519SigVerifyData,
  buildSingleSysvarInstructions,
  signEd25519,
  type Ed25519Keypair,
} from "../crypto/ed25519";
import { encodePythLazerPayload } from "../oracle/crank";

export { MARKET_STATUS_RESOLVED, RESOLUTION_PARAMETRIC_PYTH };

export interface ParametricMarketSnapshot {
  readonly marketId: number;
  readonly marketPubkey: string;
  readonly resolutionKind: number;
  readonly marketStatus: number;
  readonly pythLazerFeedId: number;
  readonly expiryTsS: bigint;
  readonly lastLazerTsUs: bigint;
  readonly parametricStrikeQ64: bigint;
  readonly comparisonOp: number; // 0 = >=, 1 = <=, 2 = [K_lo, K_hi), 3 = <
  /** V6.2 Simplex range bucket exclusive upper strike `K_hi` in micro-USDC (`comparisonOp === 2`). */
  readonly upperStrikeMicroUsdc?: bigint;
  /** V6.2 Anchor-frozen spot price for Simplex buckets (`_reserved[34]`). */
  readonly simplexSettledSpotMicro?: bigint;
  readonly expiryPrintFrozen?: boolean;
  /** Simplex group metadata (`[G3.8c-P1-1]`) for non-anchor `0x03` settlement. */
  readonly simplex?: {
    readonly enabled: boolean;
    readonly groupId: number;
    readonly nOutcomes: number;
    readonly outcomeIdx: number;
    readonly anchorMarketId: number;
  };
}

export interface ParametricSettlePackage {
  readonly marketId: number;
  readonly marketPubkey: string;
  readonly predictedOutcomeBps: 0 | 10_000;
  readonly timestampUs: bigint;
  readonly spotMicroUsdc: bigint;
  readonly ed25519IxData: Uint8Array;
  readonly sysvarInstructionsData: Uint8Array;
  readonly settleIxData: Uint8Array;
}

/** Encode `SettleParametricMarket` (`0x03`, 2 bytes exact) via `@meridian/sdk`. */
export function encodeSettleParametricMarketIx(ed25519IxIdx = 0): Uint8Array {
  return sdkEncodeSettleParametricIx({ ed25519IxIdx });
}

/**
 * Autonomous `<100ms` Parametric Expiry Settler (`0x03 SettleParametricMarket`).
 * Detects expired `RESOLUTION_PARAMETRIC_PYTH` markets and constructs signed Pyth Lazer + `0x03` settle instructions.
 */
export class ParametricSettler {
  private lazerSigner: Ed25519Keypair;
  private readonly settledMarketIds: Set<number> = new Set();
  public totalSettlementsBuilt = 0;

  constructor(lazerSigner: Ed25519Keypair) {
    this.lazerSigner = lazerSigner;
  }

  setLazerSigner(signer: Ed25519Keypair): void {
    this.lazerSigner = signer;
  }

  getLazerSigner(): Ed25519Keypair {
    return this.lazerSigner;
  }

  isMarketEligible(market: ParametricMarketSnapshot, nowTsS: bigint): boolean {
    if (this.settledMarketIds.has(market.marketId)) return false;
    if (market.resolutionKind !== RESOLUTION_PARAMETRIC_PYTH) return false;
    if (market.marketStatus === MARKET_STATUS_RESOLVED) return false;
    if (market.expiryTsS <= 0n) return false;
    if (nowTsS < market.expiryTsS) return false;
    const canonicalExpiryUs = market.expiryTsS * 1_000_000n;
    const hasFrozenExpiryPrint =
      Boolean(market.expiryPrintFrozen) || market.lastLazerTsUs === canonicalExpiryUs;
    if (hasFrozenExpiryPrint) return true;
    // `[P1-2]` + `[G3-P0-5]`: Primary settlement anchors on exact canonical `expiryTsS * 1_000_000n`;
    // outage fallback activates at ANY `nowTsS > expiry + 900n` (zero permanent-lock ceiling!)
    return nowTsS <= market.expiryTsS + 300n || nowTsS > market.expiryTsS + 900n;
  }

  markSettled(marketId: number): void {
    this.settledMarketIds.add(marketId);
  }

  predictOutcomeBps(
    spotMicroUsdc: bigint,
    parametricStrikeQ64: bigint,
    comparisonOp: number,
    upperStrikeMicroUsdc = 0n,
  ): 0 | 10_000 {
    const spotQ64 = spotMicroUsdc << 64n;
    let isYes: boolean;
    if (comparisonOp === COMPARE_GREATER_OR_EQUAL) {
      isYes = spotQ64 >= parametricStrikeQ64;
    } else if (comparisonOp === COMPARE_LESS_OR_EQUAL) {
      isYes = spotQ64 <= parametricStrikeQ64;
    } else if (comparisonOp === COMPARE_IN_RANGE) {
      isYes = spotQ64 >= parametricStrikeQ64 && spotMicroUsdc < upperStrikeMicroUsdc;
    } else if (comparisonOp === COMPARE_STRICTLY_LESS) {
      isYes = spotQ64 < parametricStrikeQ64;
    } else {
      isYes = spotQ64 <= parametricStrikeQ64;
    }
    return isYes ? 10_000 : 0;
  }

  buildSettlePackage(
    market: ParametricMarketSnapshot,
    spotMicroUsdc: bigint,
    confBps: number,
    nowTsS: bigint,
  ): ParametricSettlePackage {
    if (!this.isMarketEligible(market, nowTsS)) {
      throw new Error(`Market ${market.marketId} is not eligible for parametric settlement`);
    }
    const canonicalExpiryUs = market.expiryTsS * 1_000_000n;
    const isOutageFallback = nowTsS > market.expiryTsS + 900n && !market.expiryPrintFrozen;
    const timestampUs = isOutageFallback
      ? nowTsS * 1_000_000n > market.lastLazerTsUs
        ? nowTsS * 1_000_000n
        : market.lastLazerTsUs + 1_000n
      : canonicalExpiryUs;

    const lazerMessage = encodePythLazerPayload(timestampUs, [
      {
        feedId: market.pythLazerFeedId,
        priceMicroUsdc: spotMicroUsdc,
        confBps: Math.max(1, Math.min(500, confBps)),
      },
    ]);
    const signature = signEd25519(lazerMessage, this.lazerSigner.secretKey32);
    const ed25519IxData = buildEd25519SigVerifyData([
      {
        publicKey: this.lazerSigner.publicKeyBytes,
        signature,
        message: lazerMessage,
      },
    ]);
    const sysvarInstructionsData = buildSingleSysvarInstructions(ed25519IxData);
    const settleIxData = encodeSettleParametricMarketIx(0);
    const predictedOutcomeBps = this.predictOutcomeBps(
      spotMicroUsdc,
      market.parametricStrikeQ64,
      market.comparisonOp,
      market.upperStrikeMicroUsdc ?? 0n,
    );

    this.totalSettlementsBuilt += 1;

    return {
      marketId: market.marketId,
      marketPubkey: market.marketPubkey,
      predictedOutcomeBps,
      timestampUs,
      spotMicroUsdc,
      ed25519IxData,
      sysvarInstructionsData,
      settleIxData,
    };
  }
}
