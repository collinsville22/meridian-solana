import { describe, expect, test } from "bun:test";
import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_LESS_OR_EQUAL,
  COMPARE_STRICTLY_LESS,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  SIMPLEX_FLAG_ENABLED,
  decodeMarketState,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import { DISC_MARKET_STATE, MARKET_STATE_SIZE } from "@meridian/sdk/pda";
import { ONE_Q64 } from "@meridian/sdk/q64";
import {
  ALL_FEED_SPECS,
  FEED_SPEC_BY_LAZER_ID,
  ParametricSettler,
  PythOracleProvider,
  deriveSeededKeypair,
  planSimplexRebalances,
} from "../src/index";

function makeSimplexMarket(overrides: Partial<MarketStateAccount>): MarketStateAccount {
  const raw = new Uint8Array(MARKET_STATE_SIZE);
  new DataView(raw.buffer).setBigUint64(0x00, DISC_MARKET_STATE, true);
  const base = decodeMarketState(raw);
  return {
    ...base,
    marketId: 0x8020,
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    riskGroupId: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
    resolutionKind: 1,
    pythLazerFeedId: 6,
    lotSizeMicroUsdc: 1_000_000n,
    lastLazerTsUs: 1_760_000_000_000_000n,
    expiryTsS: 1_800_000_000n,
    markPriceQ64: (ONE_Q64 * 4_000n) / 10_000n,
    parametricStrikeQ64: 200_000_000n << 64n,
    ammYesReserveQ64: 500n * ONE_Q64,
    ammNoReserveQ64: 500n * ONE_Q64,
    ammL0Q64: 500n * ONE_Q64,
    ammLEffQ64: 500n * ONE_Q64,
    ammTotalLpShares: 500n,
    vaultMintedPairsLots: 1_000n,
    comparisonOp: COMPARE_STRICTLY_LESS,
    tickSizeMicroUsdc: 100,
    microSlabModeFlags: 1,
    isMicroSlab: true,
    isMicroSlabIsolated: true,
    isMicroSlabGraduated: false,
    isMicroSlabWindDown: false,
    isEmergencyVoided: false,
    simplexGroupId: 0x8020,
    simplexNOutcomes: 3,
    simplexOutcomeIdx: 0,
    simplexAnchorMktId: 0x8020,
    simplexFlags: SIMPLEX_FLAG_ENABLED,
    simplexResolvedNoMask: 0,
    simplexWinnerIdx: 0xff,
    simplexNetCompleteSetsLots: 0n,
    isSimplexMarket: true,
    simplexEmergencyVoid: false,
    simplexInitMask: 0b0111,
    upperStrikeMicroUsdc: 0n,
    simplexLastBoundaryMicro: 0n,
    simplexSettledSpotMicro: 0n,
    simplexCreatorPrefix: 0n,
    ...overrides,
  };
}

describe("MERIDIAN V6.2 Keeper Mesh — Dynamic Feeds, 4 Comparison Ops & Permissionless Simplex Guards", () => {
  test("ALL_FEED_SPECS exposes 33 verified Crypto, Equity, FX & Commodity feeds & fetchLatestForFeedIds queries ONLY active on-chain feeds", async () => {
    expect(ALL_FEED_SPECS.length).toBe(33);
    expect(FEED_SPEC_BY_LAZER_ID.get(15)?.symbol).toBe("HYPE/USD");
    expect(FEED_SPEC_BY_LAZER_ID.get(7)?.symbol).toBe("JUP/USD");
    expect(FEED_SPEC_BY_LAZER_ID.get(1314)?.symbol).toBe("NVDA/USD");
    expect(FEED_SPEC_BY_LAZER_ID.get(327)?.symbol).toBe("EUR/USD");
    expect(FEED_SPEC_BY_LAZER_ID.get(346)?.symbol).toBe("XAU/USD");
    expect(FEED_SPEC_BY_LAZER_ID.get(657)?.symbol).toBe("WTI/USD");

    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      requestedUrls.push(url);
      const nowS = Math.floor(Date.now() / 1_000);
      return new Response(
        JSON.stringify({
          parsed: [
            {
              id: FEED_SPEC_BY_LAZER_ID.get(6)!.hermesId,
              price: { price: "20000000000", conf: "10000000", expo: -8, publish_time: nowS },
            },
            {
              id: FEED_SPEC_BY_LAZER_ID.get(1)!.hermesId,
              price: { price: "9500000000000", conf: "500000000", expo: -8, publish_time: nowS },
            },
            {
              id: FEED_SPEC_BY_LAZER_ID.get(2)!.hermesId,
              price: { price: "320000000000", conf: "100000000", expo: -8, publish_time: nowS },
            },
            {
              id: FEED_SPEC_BY_LAZER_ID.get(15)!.hermesId,
              price: { price: "2500000000", conf: "5000000", expo: -8, publish_time: nowS },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    const provider = new PythOracleProvider({ mode: "hermes", fetchImpl: mockFetch });
    const feeds = await provider.fetchLatestForFeedIds([6, 15]);
    expect(requestedUrls.length).toBe(1);
    expect(requestedUrls[0]!).toContain(FEED_SPEC_BY_LAZER_ID.get(15)!.hermesId);
    // Unused feed (#10 DOGE) MUST NOT be queried
    expect(requestedUrls[0]!).not.toContain(FEED_SPEC_BY_LAZER_ID.get(10)!.hermesId);
    const hype = feeds.find((f) => f.lazerFeedId === 15);
    expect(hype?.priceMicroUsdc).toBe(25_000_000n);
  });

  test("ParametricSettler.predictOutcomeBps handles all 4 V6.2 comparison ops (>=, <=, [K_lo, K_hi), <)", () => {
    const settler = new ParametricSettler(deriveSeededKeypair(0x77));
    const kLo = 200_000_000n << 64n;
    const kHi = 250_000_000n;

    // 0: >=
    expect(settler.predictOutcomeBps(200_000_000n, kLo, COMPARE_GREATER_OR_EQUAL)).toBe(10_000);
    expect(settler.predictOutcomeBps(199_999_999n, kLo, COMPARE_GREATER_OR_EQUAL)).toBe(0);

    // 1: <=
    expect(settler.predictOutcomeBps(200_000_000n, kLo, COMPARE_LESS_OR_EQUAL)).toBe(10_000);
    expect(settler.predictOutcomeBps(200_000_001n, kLo, COMPARE_LESS_OR_EQUAL)).toBe(0);

    // 2: COMPARE_IN_RANGE [K_lo, K_hi) — left-closed, right-open (zero gap/overlap on boundaries!)
    expect(settler.predictOutcomeBps(199_999_999n, kLo, COMPARE_IN_RANGE, kHi)).toBe(0);
    expect(settler.predictOutcomeBps(200_000_000n, kLo, COMPARE_IN_RANGE, kHi)).toBe(10_000);
    expect(settler.predictOutcomeBps(249_999_999n, kLo, COMPARE_IN_RANGE, kHi)).toBe(10_000);
    expect(settler.predictOutcomeBps(250_000_000n, kLo, COMPARE_IN_RANGE, kHi)).toBe(0);

    // 3: COMPARE_STRICTLY_LESS (<)
    expect(settler.predictOutcomeBps(199_999_999n, kLo, COMPARE_STRICTLY_LESS)).toBe(10_000);
    expect(settler.predictOutcomeBps(200_000_000n, kLo, COMPARE_STRICTLY_LESS)).toBe(0);
  });

  test("planSimplexRebalances skips incomplete simplexInitMask, unsynced lastLazerTsUs===0, and emergencyVoid clusters", () => {
    const skewedProb = (ONE_Q64 * 4_500n) / 10_000n; // sum = 135% -> strong arb!
    const mkCluster = (anchorOverrides: Partial<MarketStateAccount> = {}) => [
      makeSimplexMarket({
        marketId: 0x8020,
        simplexOutcomeIdx: 0,
        markPriceQ64: skewedProb,
        ...anchorOverrides,
      }),
      makeSimplexMarket({
        marketId: 0x8021,
        simplexOutcomeIdx: 1,
        markPriceQ64: skewedProb,
        lastLazerTsUs: anchorOverrides.lastLazerTsUs ?? 1_760_000_000_000_000n,
      }),
      makeSimplexMarket({
        marketId: 0x8022,
        simplexOutcomeIdx: 2,
        markPriceQ64: skewedProb,
        lastLazerTsUs: anchorOverrides.lastLazerTsUs ?? 1_760_000_000_000_000n,
      }),
    ];

    // 1. Incomplete initMask (only 2 of 3 buckets initialized) -> MUST skip!
    expect(planSimplexRebalances(mkCluster({ simplexInitMask: 0b0011 })).length).toBe(0);

    // 2. Unsynced oracle (`lastLazerTsUs === 0n`) -> MUST skip!
    expect(planSimplexRebalances(mkCluster({ lastLazerTsUs: 0n })).length).toBe(0);

    // 3. Emergency voided -> MUST skip!
    expect(planSimplexRebalances(mkCluster({ simplexEmergencyVoid: true })).length).toBe(0);

    // 4. Complete initMask (0b0111) + synced + active -> plans 0x45 rebalance!
    const plans = planSimplexRebalances(mkCluster({ simplexInitMask: 0b0111 }));
    expect(plans.length).toBe(1);
    expect(plans[0]!.simplexGroupId).toBe(0x8020);
    expect(plans[0]!.direction).toBe("MINT_SELL");
  });
});
