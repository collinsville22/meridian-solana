import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  EQ_OP_RATIO,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_RESOLVED,
  MICRO_FLAG_BOND_RECLAIMED,
  MICRO_FLAG_BOND_SLASHED,
  MICRO_GRAD_MIN_CKPTS,
  MICRO_GRAD_MIN_REAL_FEES_MICRO,
  RESOLUTION_PARAMETRIC_PYTH,
} from "@meridian/sdk/codecs";
import { deriveMarketStatePda, deriveOrderbookSlabPda } from "@meridian/sdk/pda";
import { Router } from "wouter";
import {
  EventEmblem,
  buildMarketIdenticon,
} from "../src/components/brand/EventEmblem";
import { CreateMarketStudio } from "../src/components/create/CreateMarketStudio";
import { PerpsAccountDock } from "../src/components/perps/PerpsAccountDock";
import {
  perpsMarketBadgeLabel,
  perpsMarketCategory,
} from "../src/components/perps/PerpsMarketSelector";
import { LivePredictionTape } from "../src/components/predict/LivePredictionTape";
import type { ActivityEventDto, ExtendedMarketDto } from "../src/engine/apiTypes";
import {
  computeGraduationProgress,
  resolveMicroSlabActions,
} from "../src/engine/microSlabActions";
import { isPerpsNoiseActivity, isSlotSyncHeartbeat } from "../src/utils/activityFilter";
import {
  SUPPORTED_TOKEN_ICONS,
  isMacroMarket,
  isValidMarketMediaPath,
  resolveMarketMediaUrl,
  resolveMarketTokenIcons,
} from "../src/utils/marketMedia";

const PROGRAM_ID = new PublicKey("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
const Q64 = 1n << 64n;
const NOW_S = 1_760_000_000;
const NOW_MS = NOW_S * 1000;
const HEX_64 = "a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90";

function makeMarket(overrides: Partial<ExtendedMarketDto> = {}): ExtendedMarketDto {
  const id = overrides.marketId ?? 1;
  return {
    marketId: id,
    pubkey: deriveMarketStatePda(id, PROGRAM_ID).address.toBase58(),
    slabPubkey: deriveOrderbookSlabPda(id, PROGRAM_ID).address.toBase58(),
    usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    instrumentKind: INSTRUMENT_LINEAR_PERP,
    riskGroupId: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
    resolutionKind: 0,
    pythLazerFeedId: 6,
    markPriceQ64: (185_000_000n * Q64).toString(),
    indexPriceQ64: (185_000_000n * Q64).toString(),
    parametricStrikeQ64: "0",
    expiryTsS: 0,
    ammScoreZQ64: "0",
    ammLEffQ64: "0",
    ammL0Q64: "0",
    ammDynamicFeeBps: 10,
    dEffMicroUsdc: "100000000000",
    openInterestLots: "250",
    vaultConservationOk: true,
    totalVaultUsdcMicro: "100000000000",
    tickSizeMicroUsdc: 10_000,
    ...overrides,
  };
}

function makeMicroSlab(
  overrides: Partial<NonNullable<ExtendedMarketDto["microSlab"]>> = {}
): NonNullable<ExtendedMarketDto["microSlab"]> {
  return {
    isolated: true,
    graduated: false,
    windDown: false,
    flags: 1,
    modeFlags: 1,
    creatorMarginKeyPrefix: "0x1",
    bondMicroUsdc: "500000000",
    creatorFeeAccruedMicro: "0",
    cumRealFeesMicro: "0",
    isoPoolMicro: "250000000",
    uncoveredLossMicro: "0",
    gradLastCkptTsS: NOW_S - 1800,
    minDepthKusd: 50,
    gradCkptCount: 0,
    gradMinCkpts: Number(MICRO_GRAD_MIN_CKPTS),
    gradMinRealFeesMicro: MICRO_GRAD_MIN_REAL_FEES_MICRO.toString(),
    ...overrides,
  };
}

describe("V7.4 Graduation Progress (1-to-1 Parity with 0x47 Action 0)", () => {
  test("binary markets are rejected from graduation 1-to-1 with resolveMicroSlabActions", () => {
    const binaryMarket = makeMarket({
      marketId: 32770,
      symbol: "SOL-BINARY",
      title: "Will SOL close above $200?",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      microSlab: makeMicroSlab({
        gradCkptCount: 73,
        gradMinCkpts: 73,
        cumRealFeesMicro: "3000000000",
      }),
    });

    const prog = computeGraduationProgress(binaryMarket);
    const actions = resolveMicroSlabActions({ market: binaryMarket, nowTsS: NOW_S });

    expect(prog.eligibleForGraduation).toBe(false);
    expect(prog.readyToGraduate).toBe(false);
    expect(prog.overallPct).toBe(0);
    expect(prog.blockedReason).toBe("Binary/range market");
    expect(actions.some((a) => a.action === 0)).toBe(false);
  });

  test("isolated perp partial progress stays <100% and withholds Action 0", () => {
    const partialPerp = makeMarket({
      marketId: 32769,
      symbol: "MEME-PERP",
      title: "Meme Perpetual",
      pythLazerFeedId: 0,
      microSlab: makeMicroSlab({
        gradCkptCount: 36,
        gradMinCkpts: 72,
        cumRealFeesMicro: "1250000000",
        gradMinRealFeesMicro: "2500000000",
      }),
    });

    const prog = computeGraduationProgress(partialPerp);
    const actions = resolveMicroSlabActions({ market: partialPerp, nowTsS: NOW_S });

    expect(prog.eligibleForGraduation).toBe(true);
    expect(prog.checkpointPct).toBe(50);
    expect(prog.feePct).toBe(50);
    expect(prog.overallPct).toBe(50);
    expect(prog.readyToGraduate).toBe(false);
    expect(prog.blockedReason).toContain("Needs");
    expect(actions.some((a) => a.action === 0)).toBe(false);

    // Even if one gate is 100% and the other is 99%, overallPct clamps to <= 99%
    const almostPerp = makeMarket({
      marketId: 32771,
      symbol: "WIF-PERP",
      microSlab: makeMicroSlab({
        gradCkptCount: 72,
        gradMinCkpts: 72,
        cumRealFeesMicro: "2490000000",
        gradMinRealFeesMicro: "2500000000",
      }),
    });
    const almostProg = computeGraduationProgress(almostPerp);
    expect(almostProg.overallPct).toBeLessThanOrEqual(99);
    expect(almostProg.readyToGraduate).toBe(false);
  });

  test("isolated perp meeting both thresholds reaches 100%, readyToGraduate=true, and unlocks Action 0", () => {
    const readyPerp = makeMarket({
      marketId: 32769,
      symbol: "MEME-PERP",
      title: "Meme Perpetual",
      pythLazerFeedId: 0,
      microSlab: makeMicroSlab({
        gradCkptCount: 73,
        gradMinCkpts: 73,
        cumRealFeesMicro: "2500000000",
        gradMinRealFeesMicro: "2500000000",
      }),
    });

    const prog = computeGraduationProgress(readyPerp);
    const actions = resolveMicroSlabActions({ market: readyPerp, nowTsS: NOW_S });

    expect(prog.eligibleForGraduation).toBe(true);
    expect(prog.checkpointPct).toBe(100);
    expect(prog.feePct).toBe(100);
    expect(prog.overallPct).toBe(100);
    expect(prog.readyToGraduate).toBe(true);
    expect(prog.blockedReason).toBeNull();
    expect(actions.some((a) => a.action === 0)).toBe(true);
  });

  test("bad debt, wind-down, cooldown, slashed/reclaimed bond, and paused status block graduation 1-to-1", () => {
    const baseReady = makeMicroSlab({
      gradCkptCount: 73,
      gradMinCkpts: 73,
      cumRealFeesMicro: "3000000000",
      gradMinRealFeesMicro: "2500000000",
    });

    const cases: Array<{ name: string; market: ExtendedMarketDto; reasonRe: RegExp }> = [
      {
        name: "bad debt",
        market: makeMarket({
          marketId: 32772,
          microSlab: { ...baseReady, uncoveredLossMicro: "50000000" },
        }),
        reasonRe: /Uncovered loss/i,
      },
      {
        name: "wind-down",
        market: makeMarket({
          marketId: 32773,
          microSlab: { ...baseReady, windDown: true },
        }),
        reasonRe: /Wind-down/i,
      },
      {
        name: "cooldown",
        market: makeMarket({
          marketId: 32774,
          microSlab: baseReady,
          anomalyCooldown: {
            active: true,
            liveCooldownRemS: 45,
            cooldownUntilTsS: NOW_S + 45,
          },
        }),
        reasonRe: /Cooldown 45s/i,
      },
      {
        name: "bond slashed",
        market: makeMarket({
          marketId: 32775,
          microSlab: { ...baseReady, flags: 1 | MICRO_FLAG_BOND_SLASHED },
        }),
        reasonRe: /Bond slashed/i,
      },
      {
        name: "bond reclaimed",
        market: makeMarket({
          marketId: 32776,
          microSlab: { ...baseReady, flags: 1 | MICRO_FLAG_BOND_RECLAIMED },
        }),
        reasonRe: /Bond reclaimed/i,
      },
      {
        name: "non-active market",
        market: makeMarket({
          marketId: 32777,
          marketStatus: MARKET_STATUS_RESOLVED,
          microSlab: baseReady,
        }),
        reasonRe: /Not Active/i,
      },
    ];

    for (const tc of cases) {
      const prog = computeGraduationProgress(tc.market);
      const actions = resolveMicroSlabActions({ market: tc.market, nowTsS: NOW_S });
      expect(prog.eligibleForGraduation).toBe(true);
      expect(prog.readyToGraduate).toBe(false);
      expect(prog.blockedReason).toMatch(tc.reasonRe);
      expect(actions.some((a) => a.action === 0)).toBe(false);
    }
  });

  test("legacy fixture missing microSlab fields produces zero NaN values", () => {
    const legacyMarket = makeMarket({
      marketId: 32778,
      symbol: "LEGACY-PERP",
      microSlab: {
        isolated: true,
        graduated: false,
        windDown: false,
        checkpointsPassed: 18,
        checkpointsRequired: 72,
      } as unknown as ExtendedMarketDto["microSlab"],
    });

    const prog = computeGraduationProgress(legacyMarket);
    expect(Number.isNaN(prog.checkpointPct)).toBe(false);
    expect(Number.isNaN(prog.feePct)).toBe(false);
    expect(Number.isNaN(prog.overallPct)).toBe(false);
    expect(Number.isNaN(prog.ckptCurrent)).toBe(false);
    expect(Number.isNaN(prog.ckptRequired)).toBe(false);
    expect(Number.isNaN(prog.feesCurrentUsd)).toBe(false);
    expect(Number.isNaN(prog.feesRequiredUsd)).toBe(false);
    expect(prog.eligibleForGraduation).toBe(true);
    expect(prog.ckptCurrent).toBe(18);
    expect(prog.ckptRequired).toBe(72);
    expect(prog.checkpointPct).toBe(25);
    expect(prog.feePct).toBe(0);
    expect(prog.overallPct).toBe(13);
    expect(prog.readyToGraduate).toBe(false);
  });
});

describe("V7.4 PerpsAccountDock Market Pulse & PerpsMarketSelector Graduation Pills", () => {
  const solPerp = makeMarket({
    marketId: 1,
    symbol: "SOL-PERP",
    title: "Solana Perpetual",
    pythLazerFeedId: 6,
    change24hBps: 425,
    fundingRateHourlyBps: 1.5,
    openInterestLots: "4200",
  });
  const ratioPerp = makeMarket({
    marketId: 9,
    symbol: "SOL/ETH\u00D71000",
    title: "SOL/ETH Ratio x1000",
    pythLazerFeedId: 6,
    change24hBps: -610,
    openInterestLots: "1850",
    equation: {
      eqOp: EQ_OP_RATIO,
      feedBId: 2,
      linkedEventMktId: 0,
      spreadBiasUsd: 0,
      scaleExp: 3,
      formula: "(SOL / ETH) * 1000",
    },
  });
  const readyCommunityPerp = makeMarket({
    marketId: 32769,
    symbol: "MEME-PERP",
    title: "Meme Perpetual",
    pythLazerFeedId: 0,
    change24hBps: 120,
    microSlab: makeMicroSlab({
      gradCkptCount: 73,
      gradMinCkpts: 73,
      cumRealFeesMicro: "2600000000",
      gradMinRealFeesMicro: "2500000000",
      bondMicroUsdc: "500000000",
      isoPoolMicro: "400000000",
    }),
  });
  const partialCommunityPerp = makeMarket({
    marketId: 32780,
    symbol: "WIF-PERP",
    title: "dogwifhat Community Perp",
    pythLazerFeedId: 8,
    microSlab: makeMicroSlab({
      gradCkptCount: 36,
      gradMinCkpts: 72,
      cumRealFeesMicro: "1250000000",
      gradMinRealFeesMicro: "2500000000",
      bondMicroUsdc: "500000000",
      isoPoolMicro: "150000000",
    }),
  });
  const blockedWindDownPerp = makeMarket({
    marketId: 32781,
    symbol: "BONK-PERP",
    title: "BONK Wind-Down Perp",
    pythLazerFeedId: 11,
    microSlab: makeMicroSlab({
      windDown: true,
      gradCkptCount: 50,
      gradMinCkpts: 72,
      cumRealFeesMicro: "1500000000",
      gradMinRealFeesMicro: "2500000000",
    }),
  });

  const markets = [solPerp, ratioPerp, readyCommunityPerp, partialCommunityPerp, blockedWindDownPerp];

  const baseDockProps = {
    markets,
    margin: null,
    ownOrders: [],
    fills: [
      {
        marketId: 1,
        slot: 459_100_000,
        tsMs: NOW_MS,
        side: "buy" as const,
        outcome: "PERP" as const,
        priceMicro: "185250000",
        priceBps: 0,
        lots: "15",
        matchKind: "CLOB" as const,
      },
    ],
    activityEvents: [
      {
        seq: 1,
        tsMs: NOW_MS - 10_000,
        slot: 459_099_900,
        opcodeHex: "0x02",
        actionName: "DevnetMarketUpdate",
        marketId: 1,
        summary: "Live Devnet state update (slot 459099900)",
        driftMicroUsdc: "0",
      },
      {
        seq: 2,
        tsMs: NOW_MS - 5_000,
        slot: 459_099_950,
        opcodeHex: "0x41",
        actionName: "BatchReplaceQuotes",
        marketId: 1,
        summary: "Requoted 8 levels",
        driftMicroUsdc: "0",
      },
      {
        seq: 3,
        tsMs: NOW_MS - 2_000,
        slot: 459_099_990,
        opcodeHex: "0x01",
        actionName: "InitMarketAndSlab",
        marketId: 32780,
        summary: "Initialized WIF-PERP",
        driftMicroUsdc: "0",
      },
    ] satisfies ActivityEventDto[],
    submitting: false,
    onSelectMarket: () => {},
    onCancelOrder: async () => {},
    onReduceOrderQty: async () => {},
    onManageMicroSlab: async () => {},
    onOpenCreateMarket: () => {},
  };

  test("PerpsAccountDock renders 5th Market Pulse tab across graduating, tape, and movers views", () => {
    // 1. Graduating Soon
    const gradHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        ...baseDockProps,
        defaultTab: "pulse",
        defaultPulseView: "graduating",
      })
    );
    expect(gradHtml).toContain("Market Pulse");
    expect(gradHtml).toContain("Graduating Soon");
    expect(gradHtml).toContain("Live Perps Tape");
    expect(gradHtml).toContain("Funding &amp; Movers");
    expect(gradHtml).toContain("MEME-PERP");
    expect(gradHtml).toContain("WIF-PERP");
    expect(gradHtml).toContain("BONK-PERP");
    expect(gradHtml).toContain("Ready");
    expect(gradHtml).toContain("Upgrade to Core");
    expect(gradHtml).toContain("Wind-Down");
    expect(gradHtml).toContain("Checkpoints 73/73");
    expect(gradHtml).toContain("50%");

    // 2. Live Perps Tape (non-X-Ray filters 0x02/0x41 noise, preserves fills & 0x01 launch)
    const tapeHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        ...baseDockProps,
        defaultTab: "pulse",
        defaultPulseView: "tape",
        xrayMode: false,
      })
    );
    expect(tapeHtml).toContain("SOL-PERP");
    expect(tapeHtml).toContain("New perp listed");
    expect(tapeHtml).not.toContain("Live Devnet state update");
    expect(tapeHtml).not.toContain("Requoted 8 levels");

    // Live Perps Tape in X-Ray mode reveals slot sync + requotes + Slot/Drift columns
    const tapeXrayHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        ...baseDockProps,
        defaultTab: "pulse",
        defaultPulseView: "tape",
        xrayMode: true,
      })
    );
    expect(tapeXrayHtml).toContain("Live Devnet state update");
    expect(tapeXrayHtml).toContain("Requoted 8 levels");
    expect(tapeXrayHtml).toContain("0x02");
    expect(tapeXrayHtml).toContain("Drift");

    // 3. Funding & Movers (shows dual-token SOL/ETH×1000 emblem + sorted by |24h Δ|)
    const moversHtml = renderToStaticMarkup(
      React.createElement(PerpsAccountDock, {
        ...baseDockProps,
        defaultTab: "pulse",
        defaultPulseView: "movers",
      })
    );
    expect(moversHtml).toContain("SOL/ETH\u00D71000");
    expect(moversHtml).toContain('data-emblem="token-pair"');
    expect(moversHtml).toContain('data-tokens="sol-eth"');
    expect(moversHtml).toContain("/tokens/sol.svg");
    expect(moversHtml).toContain("/tokens/eth.svg");
    // -6.10% (SOL/ETH×1000) sorts ahead of +4.25% (SOL-PERP)
    expect(moversHtml.indexOf("SOL/ETH")).toBeLessThan(moversHtml.indexOf("SOL-PERP"));
  });

  test("PerpsMarketSelector graduation pills contract matches Ready and X% -> Core", () => {
    expect(perpsMarketCategory(readyCommunityPerp)).toBe("community");
    expect(perpsMarketBadgeLabel(readyCommunityPerp)).toBe("Community");
    expect(computeGraduationProgress(readyCommunityPerp).readyToGraduate).toBe(true);
    expect(computeGraduationProgress(partialCommunityPerp).overallPct).toBe(50);

    const selectorSrc = readFileSync(
      join(import.meta.dir, "..", "src", "components", "perps", "PerpsMarketSelector.tsx"),
      "utf8"
    );
    expect(selectorSrc).toContain("computeGraduationProgress");
    expect(selectorSrc).toContain("perps-grad-pill");
    expect(selectorSrc).toContain('? "Ready"');
    expect(selectorSrc).toContain("\\u2192 Core");
  });
});

describe("V7.4 LivePredictionTape Heartbeat Filtering", () => {
  const solBinary = makeMarket({
    marketId: 32770,
    symbol: "SOL>=200",
    title: "Will SOL close above $200?",
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
    pythLazerFeedId: 6,
  });

  const syncEvent1: ActivityEventDto = {
    seq: 101,
    tsMs: NOW_MS - 3_000,
    slot: 459_100_100,
    opcodeHex: "0x02",
    actionName: "DevnetMarketUpdate",
    marketId: 32770,
    summary: "Live Devnet state update (slot 459100100)",
    driftMicroUsdc: "0",
  };
  const syncEvent2: ActivityEventDto = {
    seq: 102,
    tsMs: NOW_MS - 2_000,
    slot: 459_100_105,
    opcodeHex: "0x02",
    actionName: "SyncPythLazerAndJito",
    marketId: 32770,
    summary: "Pyth Lazer heartbeat",
    driftMicroUsdc: "0",
  };
  const launchEvent: ActivityEventDto = {
    seq: 103,
    tsMs: NOW_MS - 1_000,
    slot: 459_100_110,
    opcodeHex: "0x01",
    actionName: "InitMarketAndSlab",
    marketId: 32770,
    summary: "Initialized SOL>=200 slab",
    driftMicroUsdc: "0",
  };

  test("isSlotSyncHeartbeat & isPerpsNoiseActivity classify heartbeats vs launches accurately", () => {
    expect(isSlotSyncHeartbeat(syncEvent1)).toBe(true);
    expect(isSlotSyncHeartbeat(syncEvent2)).toBe(true);
    expect(
      isSlotSyncHeartbeat({
        opcodeHex: "0x00",
        actionName: "DevnetRpcSync",
        summary: "Sync",
      })
    ).toBe(true);
    expect(
      isSlotSyncHeartbeat({
        opcodeHex: "0x00",
        actionName: "Custom",
        summary: "Live Devnet state update at slot 123",
      })
    ).toBe(true);
    expect(isSlotSyncHeartbeat(launchEvent)).toBe(false);
    expect(
      isSlotSyncHeartbeat({
        opcodeHex: "0x01",
        actionName: "DevnetMarketDiscovered",
        summary: "Discovered #32770",
      })
    ).toBe(false);
    expect(
      isPerpsNoiseActivity({
        opcodeHex: "0x41",
        actionName: "BatchReplaceQuotes",
        summary: "Requote",
      })
    ).toBe(true);
    expect(isPerpsNoiseActivity(launchEvent)).toBe(false);
  });

  test("hides slot sync heartbeats by default with toggle, preserves 0x01 launch & empty copy, reveals on defaultShowSlotSyncs or xrayMode", () => {
    // Only heartbeats -> preserves exact empty copy + toggle button
    const emptyOnlySyncsHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: [solBinary],
        activityEvents: [syncEvent1, syncEvent2],
      })
    );
    expect(emptyOnlySyncsHtml).toContain("Waiting for live prediction trades\u2026");
    expect(emptyOnlySyncsHtml).toContain("(2 Devnet slot syncs hidden)");
    expect(emptyOnlySyncsHtml).toContain("Show slot syncs (2)");
    expect(emptyOnlySyncsHtml).not.toContain("Live Devnet state update");

    // Heartbeats + 0x01 launch -> hides syncs, preserves 0x01 as "New market listed"
    const mixedHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: [solBinary],
        activityEvents: [syncEvent1, syncEvent2, launchEvent],
      })
    );
    expect(mixedHtml).toContain("New market listed");
    expect(mixedHtml).toContain("Launch");
    expect(mixedHtml).toContain("Show slot syncs (2)");
    expect(mixedHtml).not.toContain("Live Devnet state update");

    // defaultShowSlotSyncs=true -> reveals heartbeats with "Slot Sync" badge
    const shownHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: [solBinary],
        activityEvents: [syncEvent1, syncEvent2, launchEvent],
        defaultShowSlotSyncs: true,
      })
    );
    expect(shownHtml).toContain("Live Devnet state update");
    expect(shownHtml).toContain("Slot Sync");
    expect(shownHtml).toContain('aria-pressed="true"');

    // xrayMode=true -> reveals heartbeats with raw 0x02/0x01 & Slot/Drift columns
    const xrayHtml = renderToStaticMarkup(
      React.createElement(LivePredictionTape, {
        markets: [solBinary],
        activityEvents: [syncEvent1, launchEvent],
        xrayMode: true,
      })
    );
    expect(xrayHtml).toContain("Live Devnet state update");
    expect(xrayHtml).toContain("0x02");
    expect(xrayHtml).toContain("0x01");
    expect(xrayHtml).toContain("Drift");
    expect(xrayHtml).not.toContain("Show slot syncs");
  });
});

describe("V7.4 4-Tier EventEmblem, marketMedia Security & 42 Token SVG Audit", () => {
  test("resolves #32770 Pyth SOL, dual SOL/ETHx1000, FOMC-CUT25 macro, Tier 1 safe vs rejected URLs, and Tier 4 zero-hex identicon", () => {
    // Tier 2B: #32770 Pyth SOL -> /tokens/sol.svg
    const m32770 = makeMarket({
      marketId: 32770,
      symbol: "MKT-32770",
      title: "Custom binary market on SOL feed",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      pythLazerFeedId: 6,
    });
    expect(resolveMarketTokenIcons(m32770)).toEqual(["sol"]);
    const htmlSol = renderToStaticMarkup(React.createElement(EventEmblem, { market: m32770, size: 40 }));
    expect(htmlSol).toContain('data-emblem="token"');
    expect(htmlSol).toContain('data-token="sol"');
    expect(htmlSol).toContain('src="/tokens/sol.svg"');

    // Tier 2A: SOL/ETH×1000 -> dual sol.svg + eth.svg
    const solEth = makeMarket({
      marketId: 9,
      symbol: "SOL/ETH\u00D71000",
      title: "SOL/ETH Ratio",
      pythLazerFeedId: 6,
      equation: {
        eqOp: EQ_OP_RATIO,
        feedBId: 2,
        linkedEventMktId: 0,
        spreadBiasUsd: 0,
        scaleExp: 3,
      },
    });
    expect(resolveMarketTokenIcons(solEth)).toEqual(["sol", "eth"]);
    const htmlDual = renderToStaticMarkup(React.createElement(EventEmblem, { market: solEth, size: 40 }));
    expect(htmlDual).toContain('data-emblem="token-pair"');
    expect(htmlDual).toContain('data-tokens="sol-eth"');
    expect(htmlDual).toContain('src="/tokens/sol.svg"');
    expect(htmlDual).toContain('src="/tokens/eth.svg"');

    // Semantic Macro: FOMC-CUT25 -> macro
    const fomc = makeMarket({
      marketId: 4,
      symbol: "FOMC-CUT25",
      title: "Will the Federal Reserve cut rates by 25 bps?",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      pythLazerFeedId: 0,
    });
    expect(isMacroMarket(fomc)).toBe(true);
    expect(resolveMarketTokenIcons(fomc)).toEqual([]);
    const htmlMacro = renderToStaticMarkup(React.createElement(EventEmblem, { market: fomc, size: 40 }));
    expect(htmlMacro).toContain('data-emblem="macro"');

    // Tier 1: Valid /api/markets/media/<64hex>.(webp|png|jpg) accepted
    const validPath = `/api/markets/media/${HEX_64}.webp`;
    expect(isValidMarketMediaPath(validPath)).toBe(true);
    expect(isValidMarketMediaPath(`/api/markets/media/${HEX_64}.png`)).toBe(true);
    expect(isValidMarketMediaPath(`/api/markets/media/${HEX_64}.jpg`)).toBe(true);
    expect(resolveMarketMediaUrl(validPath, "http://127.0.0.1:4000")).toBe(
      `http://127.0.0.1:4000${validPath}`
    );

    const htmlPhoto = renderToStaticMarkup(
      React.createElement(EventEmblem, {
        market: { ...fomc, imageUrl: validPath },
        gatewayUrl: "http://127.0.0.1:4000",
        size: 40,
      })
    );
    expect(htmlPhoto).toContain('data-emblem="photo"');
    expect(htmlPhoto).toContain(`src="http://127.0.0.1:4000${validPath}"`);

    // Tier 1 Security: Malicious / external / SVG / traversal URLs strictly rejected
    const badUrls = [
      "https://evil.example/payload.webp",
      "http://169.254.169.254/latest/meta-data",
      "javascript:alert(1)",
      "data:image/svg+xml,<svg onload=alert(1)>",
      `/api/markets/media/${HEX_64}.svg`,
      `/api/markets/media/../${HEX_64}.webp`,
      "/api/markets/media/not-a-64-hex-hash.webp",
    ];
    for (const bad of badUrls) {
      expect(isValidMarketMediaPath(bad)).toBe(false);
      expect(resolveMarketMediaUrl(bad, "http://127.0.0.1:4000")).toBeNull();
      const htmlBad = renderToStaticMarkup(
        React.createElement(EventEmblem, {
          market: { ...fomc, imageUrl: bad },
          gatewayUrl: "http://127.0.0.1:4000",
          size: 40,
        })
      );
      expect(htmlBad).not.toContain('data-emblem="photo"');
      expect(htmlBad).not.toContain(bad);
    }

    // Tier 4: Deterministic 5x5 symmetric SVG identicon with ZERO #HEX color literals
    const idA = buildMarketIdenticon("custom-unknown-event-seed");
    const idB = buildMarketIdenticon("custom-unknown-event-seed");
    expect(idA).toEqual(idB);
    expect(idA.cells.length).toBeGreaterThanOrEqual(6);
    for (const cell of idA.cells) {
      const mirror = idA.cells.find((c) => c.row === cell.row && c.col === 4 - cell.col);
      expect(mirror).toBeDefined();
    }

    const unknownEvent = makeMarket({
      marketId: 32999,
      symbol: "STARSHIP-ORBIT",
      title: "Will Starship complete orbital refuel?",
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      pythLazerFeedId: 0,
    });
    const htmlIdenticon = renderToStaticMarkup(
      React.createElement(EventEmblem, { market: unknownEvent, size: 40 })
    );
    expect(htmlIdenticon).toContain('data-emblem="identicon"');
    expect(htmlIdenticon).toContain("<svg");
    expect(htmlIdenticon).toContain("<rect");
    expect(htmlIdenticon).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });

  test("CreateMarketStudio Step 1 renders Market Image uploader & live EventEmblem preview cleanly in SSR", () => {
    const html = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(CreateMarketStudio, {
          open: true,
          initialTab: "predict",
          markets: [makeMarket({ marketId: 1 })],
          margin: null,
          walletPubkeyStr: Keypair.generate().publicKey.toBase58(),
          subaccountId: 0,
          programId: PROGRAM_ID.toBase58(),
          gatewayUrl: "http://127.0.0.1:4000",
          onClose: () => {},
          onOpenDeposit: () => {},
          onGetNextMarketId: async () => ({ ok: true, nextMarketId: 32790, marketIds: [32790], reservedCount: 1 }),
          onGetWalletSolLamports: async () => 5_000_000_000n,
          onDeployPermissionlessMarket: async () => ({ ok: true, marketIds: [32790], signatures: [] }),
          onRegisterMarketMetadata: async () => ({ ok: true, marketId: 32790, metadataHashHex: HEX_64 }),
          onDeploymentComplete: async () => {},
        })
      )
    );
    expect(html).toContain("Market Image (Optional)");
    expect(html).toContain("Upload Image");
    expect(html).toContain("Search Free Image");
    expect(html).toContain('accept="image/png,image/jpeg,image/webp"');
    expect(html).toContain("event-emblem event-emblem-40");
    expect(html).toContain("/tokens/sol.svg");
  });

  test("all 42 static token SVGs exist in public/tokens/ and contain ZERO script/event/XSS payloads", () => {
    const tokensDir = join(import.meta.dir, "..", "public", "tokens");
    const svgFiles = readdirSync(tokensDir).filter((f) => f.endsWith(".svg"));

    expect(SUPPORTED_TOKEN_ICONS.size).toBe(42);
    expect(svgFiles.length).toBe(42);

    const dangerousPattern = /<script\b|foreignObject\b|\bon[a-z]+\s*=|javascript\s*:/i;
    for (const sym of SUPPORTED_TOKEN_ICONS) {
      const filePath = join(tokensDir, `${sym}.svg`);
      const content = readFileSync(filePath, "utf8");
      expect(content.length).toBeGreaterThan(20);
      expect(content.toLowerCase()).toContain("<svg");
      expect(content).not.toMatch(dangerousPattern);
    }
  });
});
