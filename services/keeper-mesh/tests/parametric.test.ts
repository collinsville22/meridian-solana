import { describe, expect, test } from "bun:test";
import { PYTH_LAZER_MAGIC } from "../src/config";
import { deriveSeededKeypair, parseAndVerifyEd25519IxData } from "../src/crypto/ed25519";
import { ParametricSettler, RESOLUTION_PARAMETRIC_PYTH } from "../src/dcr/parametric";

describe("Autonomous Parametric Market Settler (<100ms, 0x03)", () => {
  test("detects expired parametric market and generates Ed25519 0xFFFF + 0x03 SettleParametricMarket", () => {
    const lazerKey = deriveSeededKeypair(0x77, 0);
    const settler = new ParametricSettler(lazerKey);

    const strike200 = 200_000_000n << 64n;
    const market = {
      marketId: 3,
      marketPubkey: "ParametricSol200Market",
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      marketStatus: 1,
      pythLazerFeedId: 6,
      expiryTsS: 1_700_086_400n,
      lastLazerTsUs: 1_700_086_395_000_000n,
      parametricStrikeQ64: strike200,
      comparisonOp: 0, // SOL >= $200
    };

    expect(settler.isMarketEligible(market, 1_700_086_399n)).toBe(false);
    expect(settler.isMarketEligible(market, 1_700_086_400n)).toBe(true);

    const t0 = performance.now();
    const pkg = settler.buildSettlePackage(market, 204_500_000n, 10, 1_700_086_401n);
    const elapsedMs = performance.now() - t0;

    expect(elapsedMs).toBeLessThan(100);
    expect(pkg.predictedOutcomeBps).toBe(10_000);
    expect(pkg.timestampUs).toBeGreaterThanOrEqual(market.expiryTsS * 1_000_000n);
    expect(pkg.timestampUs).toBeGreaterThan(market.lastLazerTsUs);
    expect(pkg.settleIxData).toEqual(new Uint8Array([0x03, 0x00]));

    const verified = parseAndVerifyEd25519IxData(pkg.ed25519IxData);
    expect(verified.length).toBe(1);
    expect(verified[0]!.valid).toBe(true);
    expect(verified[0]!.signatureInstructionIndex).toBe(0xffff);
    const view = new DataView(verified[0]!.message.buffer, verified[0]!.message.byteOffset);
    expect(view.getUint32(0, true)).toBe(PYTH_LAZER_MAGIC);

    // Once marked settled, should no longer be eligible
    settler.markSettled(3);
    expect(settler.isMarketEligible(market, 1_700_086_405n)).toBe(false);

    // `[P1-2]` Gate 2.6: Unfrozen market waits during `(expiry+300, expiry+900]` for historical expiry print,
    // and unlocks deterministic live Lazer fallback at ANY `clock_ts_s > expiry_ts_s + 900` (no 7,200s brick ceiling!)
    const settler2 = new ParametricSettler(lazerKey);
    const unfrozenMkt = { ...market, marketId: 9, expiryPrintFrozen: false };
    expect(settler2.isMarketEligible(unfrozenMkt, 1_700_086_400n + 250n)).toBe(true);
    expect(settler2.isMarketEligible(unfrozenMkt, 1_700_086_400n + 600n)).toBe(false);
    expect(settler2.isMarketEligible(unfrozenMkt, 1_700_086_400n + 901n)).toBe(true);
    expect(settler2.isMarketEligible(unfrozenMkt, 1_700_086_400n + 100_000n)).toBe(true);

    const frozenMkt = { ...market, marketId: 10, expiryPrintFrozen: true };
    expect(settler2.isMarketEligible(frozenMkt, 1_700_086_400n + 600n)).toBe(true);
  });
});
