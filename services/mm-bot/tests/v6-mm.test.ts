import { describe, expect, test } from "bun:test";
import {
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATUS_ACTIVE,
} from "@meridian/sdk";
import {
  assignMarketSubaccounts,
  isMarketQuotingReady,
  type SubaccountAssignableMarket,
} from "../src/bot.js";

describe("MERIDIAN V6.2 MM-Bot — Permissionless Quoting Guards", () => {
  test("isMarketQuotingReady & assignMarketSubaccounts gate unsynced, voided, and incomplete Simplex community markets", () => {
    const unsyncedCommunityPerp: SubaccountAssignableMarket = {
      marketId: 0x8010,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      marketStatus: MARKET_STATUS_ACTIVE,
      pythLazerFeedId: 15,
      lastLazerTsUs: "0",
      microSlab: { isolated: true, graduated: false },
    };
    const syncedCommunityPerp: SubaccountAssignableMarket = {
      ...unsyncedCommunityPerp,
      marketId: 0x8011,
      lastLazerTsUs: "1760000000000000",
    };
    const voidedCommunityPerp: SubaccountAssignableMarket = {
      ...syncedCommunityPerp,
      marketId: 0x8012,
      emergencyVoided: true,
    };
    const incompleteSimplex: SubaccountAssignableMarket = {
      marketId: 0x8020,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      marketStatus: MARKET_STATUS_ACTIVE,
      pythLazerFeedId: 6,
      lastLazerTsUs: "1760000000000000",
      microSlab: { isolated: true, graduated: false },
      simplex: { groupId: 0x8020, nOutcomes: 3, initMask: 0b0011 },
    };
    const completeSimplex: SubaccountAssignableMarket = {
      ...incompleteSimplex,
      marketId: 0x8021,
      simplex: { groupId: 0x8021, nOutcomes: 3, initMask: 0b0111 },
    };
    const corePerp: SubaccountAssignableMarket = {
      marketId: 1,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      marketStatus: MARKET_STATUS_ACTIVE,
      pythLazerFeedId: 6,
      lastLazerTsUs: "1760000000000000",
    };

    expect(isMarketQuotingReady(unsyncedCommunityPerp)).toBe(false);
    expect(isMarketQuotingReady(syncedCommunityPerp)).toBe(true);
    expect(isMarketQuotingReady(voidedCommunityPerp)).toBe(false);
    expect(isMarketQuotingReady(incompleteSimplex)).toBe(false);
    expect(isMarketQuotingReady(completeSimplex)).toBe(true);

    const assignments = assignMarketSubaccounts([
      corePerp,
      unsyncedCommunityPerp,
      syncedCommunityPerp,
      voidedCommunityPerp,
      incompleteSimplex,
    ]);
    expect(assignments.get(1)).toBe(0);
    expect(assignments.has(0x8010)).toBe(false);
    expect(assignments.get(0x8011)).toBe(0x8011);
    expect(assignments.has(0x8012)).toBe(false);
    expect(assignments.has(0x8020)).toBe(false);
  });
});
