import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import type { ExtendedMarketDto } from "../src/engine/apiTypes";
import {
  getStage3GenesisSnapshot,
  getStage3PledgeableAssets,
  getStage3StructuredSnapshot,
  getStage3TranchesSnapshot,
  requestStage3RfqQuote,
  resetStage3OfflineStore,
  submitStage3Action,
} from "../src/engine/stage3Client";
import {
  buildObserveAutocallOrBreakerIxs,
  deriveUserTokenPda,
  uiBuildTrancheVaultIx,
} from "../src/engine/stage3TxBuilders";
import { createInitialOfflineStore, simulateOfflineRfqQuote } from "../src/engine/stage3Fixtures";
import {
  FairGenesisArena,
} from "../src/components/launch/FairGenesisArena";
import { FairLaunchIndexPage } from "../src/components/launch/FairLaunchIndexPage";
import { GraduationHud } from "../src/components/launch/GraduationHud";
import { LiveFairLaunchesStrip } from "../src/components/launch/LiveFairLaunchesStrip";
import {
  GENESIS_PHASE_ABORTED,
  GENESIS_PHASE_P1_CHALLENGE,
  GENESIS_PHASE_P1_OPEN,
  GENESIS_PHASE_P2_CCA,
  GENESIS_PHASE_SETTLED,
  computeCancelPenaltyBps,
  computeGraduationBackstopCapMicro,
  computeProfitOnlyEarlySellPreview,
  computeUnrevealedCommittedCount,
  createInitialFairGenesisFixtures,
  isVrfHazardActive,
  fromStage3ReceiptDto,
  type GenesisBidReceiptView,
} from "../src/components/launch/launchData";
import { PerpsPage } from "../src/components/perps/PerpsPage";
import { PredictFeedPage } from "../src/components/predict/PredictFeedPage";
import { AppHeader } from "../src/components/shell/AppHeader";
import {
  EarnSpace,
  computeCrashWaterfallImpact,
  computeInstantExitHaircutBps,
  createInitialSafetyVaultFixtures,
  type TrancheVaultView,
} from "../src/components/spaces/EarnSpace";
import { PayoffOutcomeScrubber } from "../src/components/structured/PayoffOutcomeScrubber";
import { StructuredNoteTicket } from "../src/components/structured/StructuredNoteTicket";
import { StructuredPage } from "../src/components/structured/StructuredPage";
import {
  PHASE1_CATALOG_PREVIEW,
  computeStructuredOutcomes,
  computeStructuredPayoffCurve,
  evalStructuredPayoutUsd,
} from "../src/components/structured/structuredCatalog";
import { defaultTimeForPath } from "../src/hooks/useThemeWorld";
import { DepthRailProvider } from "../src/hooks/useDepthRail";

const ROOT = join(import.meta.dir, "..");
const SRC_DIR = join(ROOT, "src");
const Q64 = 1n << 64n;

function walkFiles(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

const samplePerpMarket: ExtendedMarketDto = {
  marketId: 1,
  pubkey: "MktSolPerp1111111111111111111111111111111111",
  slabPubkey: "SlabSolPerp111111111111111111111111111111111",
  usdcVaultPubkey: "VaultSol111111111111111111111111111111111111",
  symbol: "SOL-PERP",
  title: "Solana Perpetual",
  instrumentKind: 0,
  riskGroupId: 0,
  marketStatus: 1,
  resolutionKind: 0,
  markPriceQ64: (178_400_000n * Q64).toString(),
  indexPriceQ64: (178_350_000n * Q64).toString(),
  parametricStrikeQ64: "0",
  expiryTsS: 0,
  ammScoreZQ64: "0",
  ammLEffQ64: "0",
  ammL0Q64: "0",
  ammDynamicFeeBps: 5,
  dEffMicroUsdc: "500000000000",
  openInterestLots: "4200",
  vaultConservationOk: true,
  totalVaultUsdcMicro: "1000000000000",
  change24hBps: 145,
  sessionVolumeMicroUsdc: "1250000000000",
  linkedMarketId: 3,
};

const sampleBinaryMarket: ExtendedMarketDto = {
  ...samplePerpMarket,
  marketId: 3,
  symbol: "SOL-CLOSE-24H",
  title: "Will SOL close above $180 today?",
  instrumentKind: 1,
  markPriceQ64: ((5240n * Q64) / 10_000n).toString(),
  expiryTsS: Math.floor(Date.now() / 1000) + 86_400,
  linkedMarketId: 1,
};

describe("Stage 3 UX: /structured Catalog, Payoff Scrubber, Net-Risk Discount & CollateralExt", () => {
  beforeEach(() => {
    resetStage3OfflineStore();
  });

  test("renders goal tabs, 3 live flagships, 11 Phase-1 previews, Net-Risk Discount Receipt, and X-Ray telemetry", () => {
    expect(PHASE1_CATALOG_PREVIEW.length).toBe(11);

    const html = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/structured" },
        React.createElement(StructuredPage, {
          xrayMode: false,
        })
      )
    );
    expect(html).toContain("Structured Yield &amp; Protected Notes");
    expect(html).toContain("All (14)");
    expect(html).toContain("Delta-Neutral");
    expect(html).toContain("Protected");
    expect(html).toContain("Covered");
    expect(html).toContain("Pro-Custom");
    expect(html).toContain("Auto-Basis Dollar");
    expect(html).toContain("SOL Autocallable Yield");
    expect(html).toContain("SOL Covered Call");
    expect(html).toContain("Internal Risk Netting");
    expect(html).toContain("100% RISK CANCELLED INSIDE VAULT");
    expect(html).toContain("You save immediately");
    expect(html).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const xrayHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/structured/sol-autocallable" },
        React.createElement(StructuredPage, {
          slug: "sol-autocallable",
          xrayMode: true,
        })
      )
    );
    expect(xrayHtml).toContain("SOL-AUTOCALL-30D");
    expect(xrayHtml).toContain("NET-RISK EXECUTION PROOF (0x82)");
    expect(xrayHtml).toContain("OptionSeriesState");
    expect(xrayHtml).toContain("Q64.64");
  });

  test("PayoffOutcomeScrubber & min(MakerRFQ, OP-AMM) quote selection compute genuine outcomes and savings", async () => {
    const store = createInitialOfflineStore();
    const mbasis = store.structured.series[0]!;
    const autocall = store.structured.series[1]!;
    const coveredCall = store.structured.series[2]!;

    // Payoff curve & scenario checks across templates
    const curve = computeStructuredPayoffCurve(autocall, 10_000, 20);
    expect(curve.length).toBe(21);
    const spotRef = Number(autocall.spotRefMicro) / 1_000_000;
    const crashPayout = evalStructuredPayoutUsd(autocall, 10_000, spotRef * 0.55);
    const rallyPayout = evalStructuredPayoutUsd(autocall, 10_000, spotRef * 1.15);
    expect(crashPayout).toBeLessThan(10_000);
    expect(rallyPayout).toBeGreaterThan(10_000);

    const outcomes = computeStructuredOutcomes(autocall, 10_000, spotRef);
    expect(outcomes.length).toBe(3);
    expect(evalStructuredPayoutUsd(mbasis, 10_000, spotRef * 0.6)).toBeGreaterThan(10_000);
    expect(evalStructuredPayoutUsd(coveredCall, 10_000, spotRef * 1.4)).toBeGreaterThan(10_000);

    // min(MakerRFQ, OP-AMM) quote selection
    const quote = await requestStage3RfqQuote(
      {
        seriesId: mbasis.seriesId,
        seriesPubkey: mbasis.pubkey,
        side: 0,
        shares: "100000000000",
      },
      { preferOffline: true }
    );
    expect(quote.winningSource).toBe("MAKER_RFQ");
    expect(BigInt(quote.winningSpreadMicro) <= BigInt(quote.opAmmSpreadMicro)).toBe(true);
    expect(BigInt(quote.savingsMicro)).toBeGreaterThan(0n);

    // Redeem quote falls back cleanly to <= OP-AMM
    const redeemQuote = simulateOfflineRfqQuote({
      series: mbasis,
      side: 1,
      sharesRaw: "100000000000",
    });
    expect(BigInt(redeemQuote.winningSpreadMicro) <= BigInt(redeemQuote.opAmmSpreadMicro)).toBe(true);

    const scrubberHtml = renderToStaticMarkup(
      React.createElement(PayoffOutcomeScrubber, {
        series: autocall,
        pool: store.structured.pools[0]!,
        depositUsd: 10_000,
        xrayMode: true,
      })
    );
    expect(scrubberHtml).toContain("<svg");
    expect(scrubberHtml).toContain("SOL Price at Expiry");

    const ticketHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series: mbasis,
        receipt: store.structured.receipts[0] ?? null,
        usdcBalanceMicro: 100_000_000_000n,
        depositUsd: 10_000,
        onChangeDepositUsd: () => {},
        rfqQuote: quote,
        submitting: false,
        xrayMode: true,
        onSubmitAction: async () => ({
          ok: true,
          opcodeHex: "0x82",
          signature: "SimSig",
          slot: 1,
          cuEstimate: 145_000,
          driftMicro: "0",
          source: "offline-sim",
          summary: "Minted",
        }),
      })
    );
    expect(ticketHtml).toContain("Maker RFQ");
    expect(ticketHtml).toContain("OP-AMM");
    expect(ticketHtml).toContain("0x82");

    // 1-Click CollateralExt pledge (0x4B) mutates active vs pledged balances cleanly
    const mintRes = await submitStage3Action(
      {
        kind: "mintStructuredNote",
        seriesId: mbasis.seriesId,
        amountRaw: "5000000000",
        rfqQuote: quote,
      },
      { preferOffline: true }
    );
    expect(mintRes.ok).toBe(true);
    expect(mintRes.opcodeHex).toBe("0x82");

    const pledgeRes = await submitStage3Action(
      {
        kind: "pledgeCollateralExt",
        sourceKind: 2,
        seriesId: mbasis.seriesId,
        amountRaw: "2000000000",
      },
      { preferOffline: true }
    );
    expect(pledgeRes.ok).toBe(true);
    expect(pledgeRes.opcodeHex).toBe("0x4B");
    const assets = getStage3PledgeableAssets();
    const pledgedItem = assets.find((a) => a.id === `series-${mbasis.seriesId}`);
    expect(BigInt(pledgedItem?.pledgedRaw ?? "0")).toBeGreaterThanOrEqual(2_000_000_000n);
  });
});

describe("Stage 3 UX: /launch & /launch/:id Fair-Genesis Arena, Graduation HUD & Live Strip", () => {
  test("quadratic cancel penalty, unrevealed count, early-sell profit-only skim, and graduation cap formulas match Rust", () => {
    // Quadratic cancel penalty: 50 bps at start -> 500 bps at wMinSlot, closed thereafter
    expect(computeCancelPenaltyBps(100, 100, 250)).toEqual({ penaltyBps: 50, closed: false });
    const mid = computeCancelPenaltyBps(175, 100, 250);
    expect(mid.closed).toBe(false);
    expect(mid.penaltyBps).toBe(163); // 50 + 450 * 0.25 = 162.5 -> 163
    expect(computeCancelPenaltyBps(250, 100, 250)).toEqual({ penaltyBps: 500, closed: true });

    // Unrevealed committed count
    expect(computeUnrevealedCommittedCount(42, 2, 0)).toBe(40);
    expect(computeUnrevealedCommittedCount(42, 6, 36)).toBe(0);

    // Profit-only early-sell skim: 0% stop-loss, 20% [1.0x..1.5x], 65% >1.5x
    const stopLoss = computeProfitOnlyEarlySellPreview({
      lotsToSell: 1_000_000n,
      spotPriceMicro: 900_000n,
      entryPriceMicro: 1_000_000n,
    });
    expect(stopLoss.isStopLoss).toBe(true);
    expect(stopLoss.profitSkimMicro).toBe(0n);

    const tier1 = computeProfitOnlyEarlySellPreview({
      lotsToSell: 1_000_000n,
      spotPriceMicro: 1_300_000n,
      entryPriceMicro: 1_000_000n,
      p2FeeBps: 0,
    });
    expect(tier1.isStopLoss).toBe(false);
    expect(tier1.profitSkimMicro).toBe(60_000n); // 20% of 0.30 profit = 0.06

    const tier2 = computeProfitOnlyEarlySellPreview({
      lotsToSell: 1_000_000n,
      spotPriceMicro: 2_000_000n,
      entryPriceMicro: 1_000_000n,
      p2FeeBps: 0,
    });
    // 20% of 0.50 (=0.10) + 65% of 0.50 (=0.325) = 0.425
    expect(tier2.profitSkimMicro).toBe(425_000n);

    // Graduation Backstop Cap = 0.80 * (Burned Fees + Locked Bond)
    expect(computeGraduationBackstopCapMicro(2_500_000_000n, 5_000_000_000n)).toBe(6_000_000_000n);
  });

  test("FairLaunchIndexPage, FairGenesisArena (all 5 phases + X-Ray), GraduationHud, and LiveFairLaunchesStrip render cleanly", () => {
    const { auctions, receipts } = createInitialFairGenesisFixtures();
    const p1Auction = auctions[0]!;
    expect(isVrfHazardActive(p1Auction)).toBe(true);

    const indexHtml = renderToStaticMarkup(
      React.createElement(FairLaunchIndexPage, {
        xrayMode: true,
        initialAuctions: auctions,
      })
    );
    expect(indexHtml).toContain("Fair-Genesis Anti-Bundle Launches");
    expect(indexHtml).toContain("SOL2-PERP");
    expect(indexHtml).toContain("RANDOM CLOSE LIVE");
    expect(indexHtml).toContain("Backstop Cap:");
    expect(indexHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // Phase 1 VRF Hazard + 0x89/0x8A
    const p1Html = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-sol2-perp",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P1_OPEN,
      })
    );
    expect(p1Html).toContain("RANDOM CLOSE LIVE (60s–108s)");
    expect(p1Html).toContain("Slot-0 Sniper Advantage: 0.00%");
    expect(p1Html).toContain("0% Phase-1 Fee");
    expect(p1Html).toContain("p = 1/12 per slot");
    expect(p1Html).toContain("commit_chain_hash");
    expect(p1Html).toContain("sum_tree_root");
    expect(p1Html).toContain("root_bid_count == bid_count (42 == 42)");
    expect(p1Html).toContain("Live Cancel Fee:");

    // Phase 1 Challenge (50-slot TEE Omission 0x8C gated to X-Ray; hidden in Simple)
    const simpleChallengeHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-sol2-perp",
        xrayMode: false,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P1_CHALLENGE,
      })
    );
    expect(simpleChallengeHtml).not.toContain("0x8C");

    const challengeHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-sol2-perp",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P1_CHALLENGE,
      })
    );
    expect(challengeHtml).toContain("50-Slot TEE Challenge (0x8C)");

    // Phase 2 20-Epoch CCA (Simple summary + X-Ray E20 bars)
    const ccaSimpleHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-jup-range",
        xrayMode: false,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P2_CCA,
      })
    );
    expect(ccaSimpleHtml).toContain("Uniform Clearing Ladder");
    expect(ccaSimpleHtml).toContain("12/20 Epochs");

    const ccaHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-jup-range",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_P2_CCA,
      })
    );
    expect(ccaHtml).toContain("Uniform Clearing Ladder");
    expect(ccaHtml).toContain("E20");

    // Phase 4 Settled: unrevealed 0x8D(0xFE), 0x90 ClaimTeeBond, 0x8E/0x8F in X-Ray mode
    const settledHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-mbasis-v2",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_SETTLED,
      })
    );
    expect(settledHtml).toContain("Dispose 3 Unrevealed (0x8D · 0xFE)");
    expect(settledHtml).toContain("Claim TEE Bond (0x90)");
    expect(settledHtml).toContain("Sell Early (0x8E)");
    expect(settledHtml).toContain("Claim Vested SPL (0x8F)");

    // Phase 5 Aborted: 100% quorum-unmet refund in X-Ray mode
    const abortedHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        auctionId: "fg-sol2-perp",
        xrayMode: true,
        initialAuctions: auctions,
        initialReceipts: receipts,
        initialPhaseOverride: GENESIS_PHASE_ABORTED,
      })
    );
    expect(abortedHtml).toContain("Claim 100% Quorum-Unmet Refund (0x8D · 0xFF)");

    // 4-Gate Graduation HUD standalone
    const hudHtml = renderToStaticMarkup(
      React.createElement(GraduationHud, {
        graduation: p1Auction.graduation,
        xrayMode: true,
      })
    );
    expect(hudHtml).toContain("1. Fee Reserve");
    expect(hudHtml).toContain("2. 73h Active Depth");
    expect(hudHtml).toContain("3. 10+ Unique Traders");
    expect(hudHtml).toContain("4. 30d Creator Bond");
    expect(hudHtml).toContain("0.80 \u00D7 (Burned Fees + Locked Bond)");

    // LiveFairLaunchesStrip mounted on PredictFeedPage & PerpsPage
    const stripHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(LiveFairLaunchesStrip, { world: "predict", auctions })
      )
    );
    expect(stripHtml).toContain("Live Fair Launches");
    expect(stripHtml).toContain("Anti-Sniper Protected");

    const deskStripHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(
          DepthRailProvider,
          { value: "desk" },
          React.createElement(LiveFairLaunchesStrip, { world: "predict", auctions })
        )
      )
    );
    expect(deskStripHtml).toContain("Live Fair Launches");
    expect(deskStripHtml).toContain("0.00% Sniper Edge");

    const predictHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/predict" },
        React.createElement(PredictFeedPage, {
          markets: [samplePerpMarket, sampleBinaryMarket],
          activityEvents: [],
          walletConnected: false,
          submitting: false,
          rebalancingSimplex: false,
          onConfirmQuickBet: async () => {},
          onRebalanceSimplex: async () => {},
        })
      )
    );
    expect(predictHtml).toContain("Live Fair Launches");

    const perpsHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/perps/sol-perp" },
        React.createElement(PerpsPage, {
          symbolSlug: "sol-perp",
          activeMarket: samplePerpMarket,
          markets: [samplePerpMarket, sampleBinaryMarket],
          margin: null,
          rawMarketBytes: null,
          rawSlabBytes: null,
          baseGlobalTick: 0,
          ownOrders: [],
          fills: [],
          walletConnected: false,
          submitting: false,
          side: "BUY",
          onChangeSide: () => {},
          priceInput: "178.40",
          onChangePriceInput: () => {},
          onSelectMarket: () => {},
          onSelectBookPrice: () => {},
          onCancelOrder: async () => {},
          onReduceOrderQty: async () => {},
          onSubmitSingle: async () => {},
          onSubmitAtomicPair: async () => {},
        })
      )
    );
    expect(perpsHtml).toContain("Live Fair Launches");
  });
});

describe("Stage 3 UX: /earn Multi-Tranche Safety Vaults, Crash Simulator, mTAIL Consent & 72h Queue", () => {
  test("computes instant-exit haircuts and Queue-Protection (>25%) thresholds accurately", () => {
    const baseVault: TrancheVaultView = createInitialSafetyVaultFixtures().vaults[1]!; // mLP
    const normalQueue = computeInstantExitHaircutBps(baseVault);
    expect(normalQueue.queueProtectionActive).toBe(false);
    expect(normalQueue.haircutBps).toBe(25);

    const runVault: TrancheVaultView = {
      ...baseVault,
      queuedSharesTotal: "4300000000000", // 50% queued
      inStressMode: true,
    };
    const runQueue = computeInstantExitHaircutBps(runVault);
    expect(runQueue.queueProtectionActive).toBe(true);
    expect(runQueue.effectiveEpochCapBps).toBe(500);
    expect(runQueue.haircutBps).toBeGreaterThan(normalQueue.haircutBps);
  });

  test("renders 3-column Risk Ladder, SITG buffer, 3 crash scenarios, mTAIL consent gate, 72h tickets, mBASIS breaker, and X-Ray", () => {
    const solCrash = computeCrashWaterfallImpact("sol_crash");
    expect(solCrash.subline).toContain("SITG: -15.14%");
    expect(solCrash.subline).toContain("mUSD-Senior: 0.00% ($0.00 loss)");
    expect(solCrash.comparisonStrip).toContain("HLP -5.20%");

    const jellyAttack = computeCrashWaterfallImpact("jelly_attack");
    expect(jellyAttack.headline).toContain("Sybil-Invariant Anomaly Wall Triggered");
    expect(jellyAttack.subline).toContain("Attacker Loss: -$190,000");

    const safetyFixtures = createInitialSafetyVaultFixtures();
    const safetyHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [samplePerpMarket, sampleBinaryMarket],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: safetyFixtures.vaults,
        initialCrashScenario: "sol_crash",
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );

    expect(safetyHtml).toContain("4-Layer MTUVE Safety Ladder");
    expect(safetyHtml).toContain("mUSD-Senior");
    expect(safetyHtml).toContain("mLP");
    expect(safetyHtml).toContain("mTAIL");
    expect(safetyHtml).toContain("Layer 1 · First-Loss");
    expect(safetyHtml).toContain("Layer 0 · Protocol Buffer");
    expect(safetyHtml).toContain("SOL -50% Crash (10m)");
    expect(safetyHtml).toContain("JELLY +400% Attack");
    expect(safetyHtml).toContain("Deposit mUSD-Senior");
    expect(safetyHtml).toContain("Deposit mLP");
    expect(safetyHtml).toContain("Deposit mTAIL");
    // Exit Notice Queue & mBASIS-SOL 8h breaker (0x83)
    expect(safetyHtml).toContain("Withdraw Notice Queue");
    expect(safetyHtml).toContain("Claim Settled USDC (0x35)");
    expect(safetyHtml).toContain("8h Streak &amp; 16h Circuit Breaker");
    expect(safetyHtml).toContain("Observe 8h Funding Interval (0x83)");
    // X-Ray MarketRiskLedger & CorrelationClusterState
    expect(safetyHtml).toContain("MarketRiskLedger (0x0C / 0x25)");
    expect(safetyHtml).toContain("CorrelationClusterState (0x0C / 0x25)");
    expect(safetyHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
  });
});

describe("Stage 3 UX: Shell Navigation, Themes, Shortcuts & L9 Static Hygiene", () => {
  test("AppHeader includes Structured & X-Ray toggle; AppRoutes mounts /structured, /launch, /launch/:id, /earn defaultTab='safety'; theme & shortcut rules hold", () => {
    expect(defaultTimeForPath("/structured")).toBe("midnight");
    expect(defaultTimeForPath("/launch/101")).toBe("midnight");
    expect(defaultTimeForPath("/earn")).toBe("midnight");
    expect(defaultTimeForPath("/perps/sol-perp")).toBe("midnight");

    const headerHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: "/structured" },
        React.createElement(AppHeader, {
          session: {
            mode: "external-wallet",
            pubkey: null,
            pubkeyStr: "",
            label: "Connect Wallet",
            subaccountId: 0,
            isRpcMode: true,
          },
          externalWallets: [],
          faucetBusy: false,
          health: {
            ok: true,
            slot: 1204,
            rssBytes: 0,
            rssMb: 0,
            activeMarkets: 11,
            conservationDriftMicro: "0",
            vaultConservationOk: true,
            uptimeSec: 10,
          },
          wsConnected: true,
          effectiveTime: "noon",
          themeOverride: "auto",
          signalMode: "observatory",
          onToggleTime: () => {},
          onChangeThemeOverride: () => {},
          onChangeSignalMode: () => {},
          xrayMode: true,
          onToggleXray: () => {},
          onOpenDeposit: () => {},
          onOpenPalette: () => {},
          onOpenInspector: () => {},
          onDetectExternalWallets: async () => [],
          onConnectExternalWallet: async () => {},
        })
      )
    );
    expect(headerHtml).toContain("Structured");
    expect(headerHtml).toContain("X-Ray");
    expect(headerHtml).toContain("Predict");
    expect(headerHtml).toContain("Perps");
    expect(headerHtml).toContain("Earn");
    expect(headerHtml).toContain("Portfolio");
    expect(headerHtml).toContain("Proofs");

    const shortcutsSrc = readFileSync(join(SRC_DIR, "hooks", "useGlobalShortcuts.ts"), "utf8");
    expect(shortcutsSrc).toContain('e.key === "/"');
    expect(shortcutsSrc).toContain('e.key === "~"');

    const routesSrc = readFileSync(join(SRC_DIR, "components", "shell", "AppRoutes.tsx"), "utf8");
    expect(routesSrc).toContain('path="/structured"');
    expect(routesSrc).toContain('path="/launch"');
    expect(routesSrc).toContain('path="/launch/:id"');
    expect(routesSrc).toContain('defaultTab="safety"');

    const tokensCss = readFileSync(join(SRC_DIR, "styles", "tokens.css"), "utf8");
    expect(tokensCss).toContain('[data-time="noon"]');
    expect(tokensCss).toContain('[data-time="midnight"]');
    expect(tokensCss).toContain("#F5F6F4");
    expect(tokensCss).toContain("#111214");
  });

  test("All Stage 3 files pass L9 zero-hex, zero-any, zero-pulsing-CSS, zero-inline-style, and zero-raw-unicode checks", () => {
    const allStage3Files = [
      ...walkFiles(join(SRC_DIR, "components", "launch"), [".ts", ".tsx"]),
      ...walkFiles(join(SRC_DIR, "components", "structured"), [".ts", ".tsx"]),
      join(SRC_DIR, "styles", "launch.css"),
      join(SRC_DIR, "styles", "structured.css"),
      join(SRC_DIR, "styles", "spaces.css"),
      join(SRC_DIR, "components", "spaces", "EarnSpace.tsx"),
      join(SRC_DIR, "components", "predict", "PredictFeedPage.tsx"),
      join(SRC_DIR, "components", "perps", "PerpsPage.tsx"),
      join(SRC_DIR, "engine", "stage3Types.ts"),
      join(SRC_DIR, "engine", "stage3Client.ts"),
      join(SRC_DIR, "engine", "stage3Fixtures.ts"),
    ];

    const hexRe = /#[0-9a-fA-F]{3,8}\b/;
    const anyRe = /:\s*any\b|\bas\s+any\b/;
    const bannedCssRe =
      /@keyframes\s+pulse|pulse-dot|animation-iteration-count\s*:\s*infinite|box-shadow\s*:\s*0\s+0\s+\d+px|backdrop-filter\s*:\s*blur/i;
    const hardcodeRe = /\$200\b|\$196\b|8\.5%/;
    const inlineColorFontRe = /style=\{\{[^}]*\b(?:color|fontFamily)\b/;

    for (const file of allStage3Files) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const content = readFileSync(file, "utf8");
      expect({ rel, hasHex: hexRe.test(content) }).toEqual({ rel, hasHex: false });
      expect({ rel, hasDemoHardcode: hardcodeRe.test(content) }).toEqual({
        rel,
        hasDemoHardcode: false,
      });
      if (file.endsWith(".css")) {
        expect({ rel, hasBannedCss: bannedCssRe.test(content) }).toEqual({
          rel,
          hasBannedCss: false,
        });
      }
      if (file.endsWith(".ts") || file.endsWith(".tsx")) {
        expect({ rel, hasAny: anyRe.test(content) }).toEqual({ rel, hasAny: false });
      }
      if (file.endsWith(".tsx")) {
        expect({ rel, hasInlineStyle: inlineColorFontRe.test(content) }).toEqual({
          rel,
          hasInlineStyle: false,
        });
      }
    }

    // Ensure launch.css & structured.css are never imported in main.tsx
    const mainTsx = readFileSync(join(SRC_DIR, "main.tsx"), "utf8");
    expect(mainTsx).not.toContain("launch.css");
    expect(mainTsx).not.toContain("structured.css");
  });

  test("stage3Client normalizes live services/indexer-api decoder DTOs across tranches, structured, rfq, and genesis", async () => {
    resetStage3OfflineStore();
    const mockFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith("/api/tranches")) {
        return new Response(
          JSON.stringify({
            vaults: [
              {
                pubkey: "TrancheVault3Pk",
                trancheKind: 3,
                kindName: "mUSD-Senior",
                usdcTokenVault: "VaultUsdc3",
                receiptMint: "Mint3",
                noticeSec: 86_400,
                epochSec: 43_200,
                maxEpochOutflowBps: 1_500,
                baseExitFeeBps: 0,
                utilKinkBps: 8_500,
                maxUtilHaircutBps: 120,
                queueKinkBps: 2_500,
                maxQueueHaircutBps: 350,
                endogenousGroupIvBps: 6_800,
                inStressMode: false,
                allowDeposit: true,
                totalShares: "50000000000",
                queuedSharesTotal: "1000000000",
                sitgPermanentSeedShares: "0",
                realizedEquityMicro: "52500000000",
                unrealizedPnlInvMicro: "0",
                pendingLossReserveMicro: "0",
                lockedExposureMicro: "10500000000",
                instantCancelableClobCashMicro: "40000000000",
                shareEpoch: 3,
                nextTicketId: 9,
                sitgBasisReserveMicro: "0",
                seniorLoanToMlpMicro: "0",
                seniorBasisNotionalMicro: "0",
                cumYieldRoutedMicro: "1000000000",
                cumLossesAbsorbedMicro: "0",
                cumExitHaircutsMicro: "0",
                cumEpochSettledMicro: "0",
                cumDustSweptShares: "0",
                totalTicketsActive: 1,
                navPerShareMicro: "1050000",
              },
            ],
            tickets: [
              {
                pubkey: "Ticket9Pk",
                trancheVault: "TrancheVault3Pk",
                owner: "OwnerPk",
                shares: "1000000000",
                ticketId: 9,
                requestedTsS: 1_760_000_000,
                earliestSettleTsS: 1_760_086_400,
                shareEpochAtReq: 3,
                trancheKind: 3,
                status: 0,
                flags: 0,
                appliedHaircutBps: 0,
              },
            ],
            clusters: [
              {
                pubkey: "Cluster0Pk",
                clusterId: 0,
                windowStartTsS: 1_760_000_000,
                lastUpdateTsS: 1_760_010_000,
                sitgClusterLoss24hMicro: "0",
                mTailClusterLoss24hMicro: "0",
                mLpClusterLoss24hMicro: "0",
                clusterOiNotionalMicro: "1000000000",
                maxClusterOiMicro: "50000000000",
                clusterBackstopDrawnMicro: "0",
                maxClusterLossOverrideBps: 1_500,
                endogenousGroupIvBps: 6_500,
                activeMarketCount: 3,
                flags: 0,
              },
            ],
            riskLedgers: [
              {
                pubkey: "Ledger1Pk",
                marketId: 1,
                clusterId: 0,
                dEffMicro: "25000000000",
                aggBadDebt10mMicro: "0",
                sitgLoss24hMicro: "0",
                mTailLoss24hMicro: "0",
                mLpLoss24hMicro: "0",
                feeResLoss24hMicro: "0",
                adlExtinguishedTotalMicro: "0",
                gradNetBurnedFeesMicro: "0",
                gradActiveBondMicro: "0",
                inAnomalyCooldown: false,
                anomalyCooldownUntilTsS: 0,
                marketTier: 2,
                flags: 1,
              },
            ],
            tsMs: 1_760_010_000_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/api/structured/series")) {
        const Q64_STR = (1n << 64n).toString();
        return new Response(
          JSON.stringify({
            pools: [
              {
                pubkey: "Pool0Pk",
                poolId: 0,
                riskGroupId: 0,
                isPaused: false,
                minDigitalCliffTauMin: 30,
                sviAQ64: (BigInt(1) << 60n).toString(),
                sviBQ64: (BigInt(1) << 61n).toString(),
                sviRhoQ64: (-BigInt(1) << 62n).toString(),
                sviMQ64: "0",
                sviSigmaQ64: Q64_STR,
                eMlpMicro: "1510000000000",
                lastSpotMicro: "182000000",
                lastUpdateTsS: 1_760_010_000,
                rfqReplayNonceEpoch: "7",
              },
            ],
            series: [
              {
                pubkey: "Series1Pk",
                seriesId: "1",
                creator: "CreatorPk",
                receiptMint: "SeriesMint1Pk",
                marginAccount: "SeriesMargin1Pk",
                usdcVault: "SeriesVault1Pk",
                navPerShareMicro: "1035000",
                totalSharesMinted: "1000000000",
                totalPrincipalUsdcMicro: "1035000000",
                reserveBufferUsdcMicro: "50000000",
                unvestedDiscountPoolMicro: "12000000",
                cliffVestEndTsS: 1_760_100_000,
                expiryTsS: 1_767_776_000,
                nextObsTsS: 1_760_038_800,
                strikePriceMicro: "182000000",
                barrierKiMicro: "0",
                couponBps: 1_250,
                earlyExitFeeBps: 10,
                templateKind: 0,
                seriesType: 1,
                status: 1,
                obsIndex: 2,
                obsCount: 12,
                negFundingStreak8h: 0,
                legs: [
                  {
                    marketId: 1,
                    legKind: 1,
                    flags: 0,
                    baseSpreadBps: 2,
                    advSelBps: 8,
                    qtyPerShareE6: "-5000",
                    strikeMicro: "0",
                    tauDaysE4: 900_000,
                    extHedgeFloorBps: 1,
                    survivalWeightBps: 10_000,
                  },
                ],
                settledSpotMicro: "0",
                settledPayoutPerShareMicro: "0",
                pythLazerFeedId: 6,
                riskGroupId: 0,
                knockInTriggered: false,
                circuitBreakerTripped: false,
                accruedSpreadUsdcMicro: "2500000",
                seriesMarginActive: true,
                seriesMarginBalanceMicro: "250000000",
              },
            ],
            receipts: [
              {
                pubkey: "Receipt1Pk",
                series: "Series1Pk",
                owner: "OwnerPk",
                seriesId: "1",
                sharesMinted: "1000000000",
                sharesActive: "1000000000",
                sharesPledgedMargin: "0",
                entryUsdcMicro: "1035000000",
                entryNavMicro: "1035000",
                opammDiscountSavedMicro: "1200000",
                noticeShares: "0",
                noticeUnlockTsS: 0,
                mintedTsS: 1_760_000_000,
                couponsClaimedMicro: "0",
                redeemedUsdcMicro: "0",
                lastExecPriceMicro: "1035000",
                execSource: 1,
                flags: 0,
              },
            ],
            tsMs: 1_760_010_000_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/api/rfq/quote")) {
        return new Response(
          JSON.stringify({
            makerPubkey: "MakerPk",
            seriesPubkey: "Series1Pk",
            side: 0,
            shares: "10000000000",
            quoteSpreadMicro: "8500000",
            opAmmSpreadMicro: "11000000",
            winningSpreadMicro: "8500000",
            winningSource: "MAKER_RFQ",
            expiryTsS: 1_760_010_020,
            nonce: "8",
            messageHex: "4d45",
            signatureHex: "ab12",
            ed25519VerifyIx: { programId: "Ed25519SigVerify111111111111111111111111111", keys: [], dataBase64: "AA==" },
            expiresAtMs: 1_760_010_020_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      if (url.endsWith("/api/genesis/auctions")) {
        return new Response(
          JSON.stringify({
            auctions: [
              {
                pubkey: "Auction1Pk",
                auctionId: "1",
                creator: "CreatorPk",
                targetMintOrMarket: "LaunchMint1Pk",
                usdcVault: "UsdcV1",
                tokenVault: "TokV1",
                sumTreeRootHex: "aa",
                commitChainHashHex: "bb",
                totalSupplyLots: "1000000000",
                p1SupplyLots: "250000000",
                p2SupplyLots: "750000000",
                allocatedSupplyLots: "0",
                anchorFloorPriceMicro: "1000000",
                p1ClearingPriceMicro: "0",
                lastClearingPriceMicro: "1000000",
                organicQuorumMicro: "100000000",
                totalEscrowedUsdcMicro: "500000000",
                totalClearedUsdcMicro: "0",
                polUsdcMicro: "0",
                polTokenLots: "0",
                maxBidUsdcMicro: "20000000000",
                antiSpamFeeMicro: "50000",
                teeBondMicro: "50000000",
                startSlot: "100",
                wMinSlot: "250",
                wMaxSlot: "370",
                p1CloseSlot: "0",
                challengeEndSlot: "0",
                p2EndSlot: "770",
                vestEndSlot: "870",
                minSlotDelay: "2",
                rootTotalEscrowMicro: "500000000",
                bidCount: 1,
                rootBidCount: 1,
                revealedCount: 0,
                cancelledCount: 0,
                p1ClearedLots: "0",
                p2RevealEndSlot: "820",
                p1FeeBps: 0,
                p2FeeBps: 50,
                skimTier1Bps: 2_000,
                skimTier2Bps: 6_500,
                phase: 1,
                targetKind: 0,
                currentP2Epoch: 0,
                teeSlashed: false,
                p1QuorumMet: true,
                bucketTickPricesMicro: ["1000000"],
                epochClearingPrices: new Array(20).fill("0"),
                epochAllocatedLots: new Array(20).fill("0"),
                epochRaisedUsdc: new Array(20).fill("0"),
              },
            ],
            receipts: [
              {
                pubkey: "Bid0Pk",
                bidder: "TraderPk",
                bidCommitHex: "cc",
                auctionId: "1",
                escrowUsdcMicro: "500000000",
                allocatedLots: "0",
                entryPriceMicro: "0",
                refundUsdcMicro: "0",
                commitSlot: "110",
                bidSeq: 0,
                bucketIdx: 0,
                status: 0,
                phaseFilled: 0,
              },
            ],
            tsMs: 1_760_010_000_000,
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as typeof fetch;

    const opts = { baseUrl: "http://127.0.0.1:4000", fetchFn: mockFetch };
    const tranches = await getStage3TranchesSnapshot(opts);
    expect(tranches.source).toBe("gateway");
    expect(tranches.vaults[0]?.kind).toBe(3);
    expect(tranches.vaults[0]?.name).toBe("mUSD-Senior");
    expect(tranches.vaults[0]?.utilizationBps).toBe(2_000);
    expect(tranches.tickets[0]?.estPayoutMicro).toBe("1050000000");

    const structured = await getStage3StructuredSnapshot(opts);
    expect(structured.source).toBe("gateway");
    expect(structured.series[0]?.seriesId).toBe(1);
    expect(structured.series[0]?.institutionalName).toBe("mBASIS-SOL");
    expect(structured.series[0]?.legs[0]?.legKindLabel).toBe("PERP");
    expect(structured.receipts[0]?.seriesPubkey).toBe("Series1Pk");

    const rfq = await requestStage3RfqQuote(
      { seriesId: 1, seriesPubkey: "Series1Pk", side: 0, shares: "10000000000" },
      opts
    );
    expect(rfq.source).toBe("gateway");
    expect(rfq.winningSource).toBe("MAKER_RFQ");
    expect(BigInt(rfq.legByLegSpreadMicro)).toBeGreaterThan(BigInt(rfq.winningSpreadMicro));
    expect(BigInt(rfq.savingsMicro)).toBeGreaterThan(0n);

    const genesis = await getStage3GenesisSnapshot(opts);
    expect(genesis.source).toBe("gateway");
    expect(genesis.auctions[0]?.auctionId).toBe(1);
    expect(genesis.auctions[0]?.unrevealedCommittedCount).toBe(1);
    expect(genesis.auctions[0]?.graduationGates.requiredUniqueTraders).toBe(10);
    expect(genesis.receipts[0]?.auctionId).toBe(1);
    resetStage3OfflineStore();
  });

  test("Stage 3 Iteration 2 regressions: all 6 defects resolved (tx builders, FairGenesis buttons, Sweep Dust/0x83/useStage3State args, xrayMode on /launch, maxPriceMicro preserved)", async () => {
    resetStage3OfflineStore();

    // Defect 1: uiBuildTrancheVaultIx supports subOp=0..3 and deriveUserTokenPda vs canonical ATA, and submitStage3Action never silently falls back to offline-sim when gatewayUrl is configured
    const { Keypair } = await import("@solana/web3.js");
    const userPk = Keypair.generate().publicKey;
    const usdcMint = Keypair.generate().publicKey;
    const [pdaAta] = [deriveUserTokenPda(userPk, usdcMint).address];
    const sweepIx = uiBuildTrancheVaultIx({
      user: userPk,
      trancheKind: 3,
      subOp: 3,
      usdcMint,
      amountOrShares: 100n,
      ticketId: 9,
      useMeridianUserPda: true,
    });
    expect(sweepIx.data[0]).toBe(0x35);
    expect(sweepIx.data[1]).toBe(3);
    expect(sweepIx.keys[7]!.pubkey.equals(pdaAta)).toBe(true);

    const errFetch = (async () => new Response(JSON.stringify({ error: "Gateway unavailable" }), { status: 503 })) as unknown as typeof fetch;
    const failedGw = await submitStage3Action(
      { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000" },
      { baseUrl: "http://127.0.0.1:4999", fetchFn: errFetch }
    );
    expect(failedGw.ok).toBe(false);
    expect(failedGw.source).toBe("gateway");

    // Defect 2: Fair-Genesis offline + wired action kinds (`0x8D*0xFF`, `0x8C`, `0x8D*0xFE`, `0x90`, `0x8D`)
    const abortRes = await submitStage3Action({ kind: "abortRefundGenesisBid", auctionId: 101, bidSeq: 1 });
    expect(abortRes.ok).toBe(true);
    expect(abortRes.opcodeHex).toBe("0x8D");
    const chalRes = await submitStage3Action({ kind: "challengeTeeSettlement", auctionId: 101, bidSeq: 1, challengeMode: 1 });
    expect(chalRes.ok).toBe(true);
    expect(chalRes.opcodeHex).toBe("0x8C");
    const dispRes = await submitStage3Action({ kind: "disposeUnrevealedGenesisBids", auctionId: 103 });
    expect(dispRes.ok).toBe(true);
    const bondRes = await submitStage3Action({ kind: "claimTeeBond", auctionId: 103 });
    expect(bondRes.ok).toBe(true);
    expect(bondRes.opcodeHex).toBe("0x90");

    // Defect 3: Sweep Dust (subOp=3) & 0x83 Basis Breaker action kinds + ZERO zero-arg useStage3State() calls anywhere in apps/terminal/src
    const sweepRes = await submitStage3Action({
      kind: "executeTrancheWithdraw",
      trancheKind: 3,
      ticketId: 1,
      subOp: 3,
      amountRaw: "500",
    });
    expect(sweepRes.ok).toBe(true);
    expect(sweepRes.summary).toContain("Swept");

    const breaker1 = await submitStage3Action({
      kind: "observeAutocallOrBreaker",
      seriesId: 1,
      fundingAprBps: -5500,
    });
    expect(breaker1.ok).toBe(true);
    expect(breaker1.opcodeHex).toBe("0x83");

    const tsFiles = walkFiles(SRC_DIR, [".ts", ".tsx"]);
    const zeroArgCalls: string[] = [];
    for (const file of tsFiles) {
      const content = readFileSync(file, "utf8");
      if (/useStage3State\s*\(\s*\)/.test(content)) {
        zeroArgCalls.push(relative(ROOT, file));
      }
    }
    expect(zeroArgCalls).toEqual([]);

    // Defect 5: AppRoutes forwards xrayMode on /launch and /launch/:id
    const appRoutesSrc = readFileSync(join(SRC_DIR, "components", "shell", "AppRoutes.tsx"), "utf8");
    expect(appRoutesSrc).toMatch(/<FairLaunchIndexPage[\s\S]*xrayMode=\{ws\.xrayMode\}/);
    expect(appRoutesSrc).toMatch(/<FairGenesisArena[\s\S]*xrayMode=\{ws\.xrayMode\}/);

    // Defect 6: fromStage3ReceiptDto preserves maxPriceMicro distinct from entryPriceMicro & currentPriceMicro
    const receiptView: GenesisBidReceiptView = fromStage3ReceiptDto({
      pubkey: "BidPk",
      auctionId: 1,
      bidder: "TraderPk",
      bidCommitHex: "aa",
      escrowUsdcMicro: "500000000",
      allocatedLots: "100000000",
      entryPriceMicro: "1100000",
      maxPriceMicro: "2000000",
      refundUsdcMicro: "0",
      commitSlot: 100,
      bidSeq: 0,
      bucketIdx: 4,
      status: 2,
      phaseFilled: 1,
      currentPriceMicro: "1250000",
    });
    expect(receiptView.maxPriceMicro).toBe("2000000");
    expect(receiptView.entryPriceMicro).toBe("1100000");

    // Live richDemo SVM end-to-end test for submitStage3Action + uiBuildTrancheVaultIx (`source: "gateway"`, `driftMicro: "0"`)
    const { startIndexerServer } = await import("../../../services/indexer-api/src/server");
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      const gwOpts = { baseUrl };

      const preTranches = await getStage3TranchesSnapshot(gwOpts);
      const preStructured = await getStage3StructuredSnapshot(gwOpts);
      const preGenesis = await getStage3GenesisSnapshot(gwOpts);

      const demoCfgRes = await fetch(`${baseUrl}/api/demo-accounts`);
      const demoCfg = (await demoCfgRes.json()) as { demoTraderPubkey: string; usdcMint: string };
      const { PublicKey: SolPk } = await import("@solana/web3.js");
      const depositIx = uiBuildTrancheVaultIx({
        user: new SolPk(demoCfg.demoTraderPubkey),
        trancheKind: 3,
        subOp: 0,
        usdcMint: new SolPk(demoCfg.usdcMint),
        amountOrShares: 500_000_000n,
        ticketId: 0,
        useMeridianUserPda: true,
      });
      const txRes = await fetch(`${baseUrl}/api/tx`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          instructions: [
            {
              programId: depositIx.programId.toBase58(),
              accounts: depositIx.keys.map((k) => ({
                pubkey: k.pubkey.toBase58(),
                isSigner: k.isSigner,
                isWritable: k.isWritable,
              })),
              dataBase64: Buffer.from(depositIx.data).toString("base64"),
            },
          ],
          signers: [demoCfg.demoTraderPubkey],
          demoSignAs: "demoTrader",
          aceOrdered: true,
        }),
      });
      expect(txRes.status).toBe(200);
      const txJson = (await txRes.json()) as { ok: boolean; conservationDriftMicro: string };
      expect(txJson.ok).toBe(true);
      expect(txJson.conservationDriftMicro).toBe("0");

      const mintRes = await submitStage3Action(
        { kind: "mintStructuredNote", seriesId: 1, amountRaw: "10000000" },
        gwOpts
      );
      expect(mintRes.ok).toBe(true);
      expect(mintRes.source).toBe("gateway");
      expect(mintRes.driftMicro).toBe("0");
      const postStructured = await getStage3StructuredSnapshot(gwOpts);
      expect(BigInt(postStructured.series.find((s) => s.seriesId === 1)!.totalSharesMinted)).toBeGreaterThan(
        BigInt(preStructured.series.find((s) => s.seriesId === 1)!.totalSharesMinted)
      );

      const reqWdRes = await submitStage3Action(
        { kind: "requestTrancheWithdraw", trancheKind: 3, amountRaw: "25000000" },
        gwOpts
      );
      expect(reqWdRes.ok).toBe(true);
      expect(reqWdRes.source).toBe("gateway");
      expect(reqWdRes.driftMicro).toBe("0");
      const postTranches = await getStage3TranchesSnapshot(gwOpts);
      expect(postTranches.tickets.length).toBeGreaterThan(preTranches.tickets.length);

      const obsRes = await submitStage3Action(
        { kind: "observeAutocallOrBreaker", seriesId: 1, fundingAprBps: -5500 },
        gwOpts
      );
      expect(obsRes.ok).toBe(true);
      expect(obsRes.source).toBe("gateway");
      expect(obsRes.driftMicro).toBe("0");

      const commitRes = await submitStage3Action(
        {
          kind: "commitGenesisBid",
          auctionId: 1,
          amountRaw: "50000000",
          maxPriceMicro: "1500000",
          saltHex: "11".repeat(32),
        },
        gwOpts
      );
      expect(commitRes.ok).toBe(true);
      expect(commitRes.source).toBe("gateway");
      expect(commitRes.driftMicro).toBe("0");
      const postGenesis = await getStage3GenesisSnapshot(gwOpts);
      expect(postGenesis.auctions.find((a) => a.auctionId === 1)!.bidCount).toBe(
        preGenesis.auctions.find((a) => a.auctionId === 1)!.bidCount + 1
      );

      const invalidRes = await submitStage3Action(
        { kind: "cancelGenesisBid", auctionId: 1, bidSeq: 99999 },
        gwOpts
      );
      expect(invalidRes.ok).toBe(false);
      expect(invalidRes.source).toBe("gateway");
    } finally {
      rt.stop();
    }

    resetStage3OfflineStore();
  });

  test("Stage 4 polish regressions: ticket status 0/1/2 badges & Sweep Dust status, positive-APR 0x83 accounts, unhydrated requestTrancheWithdraw/commitGenesisBid", async () => {
    resetStage3OfflineStore();

    // 1A. EarnSpace renders distinct status labels & button disabled states for status 0 (Pending) vs 1 (Settled) vs 2 (Swept)
    const nowS = Math.floor(Date.now() / 1000);
    const earnHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: false,
        defaultTab: "safety",
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
        withdrawTickets: [
          {
            ticketId: 101,
            trancheKind: 3,
            trancheName: "mUSD-Senior",
            shares: "100000000",
            estUsdcMicro: "100000000",
            requestedTsS: nowS - 300_000,
            earliestSettleTsS: nowS - 1_000,
            status: 0,
            appliedHaircutBps: 0,
          },
          {
            ticketId: 102,
            trancheKind: 3,
            trancheName: "mUSD-Senior",
            shares: "50000000",
            estUsdcMicro: "50000000",
            requestedTsS: nowS - 400_000,
            earliestSettleTsS: nowS - 10_000,
            status: 1,
            appliedHaircutBps: 0,
          },
          {
            ticketId: 103,
            trancheKind: 2,
            trancheName: "mLP",
            shares: "1000",
            estUsdcMicro: "1000",
            requestedTsS: nowS - 900_000,
            earliestSettleTsS: nowS - 500_000,
            status: 2,
            appliedHaircutBps: 0,
          },
        ],
      })
    );
    expect(earnHtml).toContain("Matured — Ready to Claim (0% haircut)");
    expect(earnHtml).toContain("Settled — Claimed");
    expect(earnHtml).toContain("Swept Dust / Stale");
    // Only ticket #101 (status 0) has enabled Claim & Sweep buttons; #102 (status 1) & #103 (status 2) are disabled.
    const claimBtnMatches = earnHtml.match(/<button[^>]*>Claim Settled USDC(?: \(0x35\))?<\/button>/g) ?? [];
    expect(claimBtnMatches.length).toBe(3);
    expect(claimBtnMatches[0]).not.toContain("disabled");
    expect(claimBtnMatches[1]).toContain("disabled");
    expect(claimBtnMatches[2]).toContain("disabled");
    const sweepBtnMatches = earnHtml.match(/<button[^>]*>Sweep Dust<\/button>/g) ?? [];
    expect(sweepBtnMatches.length).toBe(3);
    expect(sweepBtnMatches[0]).not.toContain("disabled");
    expect(sweepBtnMatches[1]).toContain("disabled");
    expect(sweepBtnMatches[2]).toContain("disabled");

    // 1B. Offline Sweep Dust (`subOp: 3`) transitions ticket status to `2` (`TICKET_STATUS_SWEPT_STALE_OR_DUST`), while `subOp: 2` sets `1`.
    await submitStage3Action({ kind: "requestTrancheWithdraw", trancheKind: 3, amountRaw: "10000000" });
    const preOffline = await getStage3TranchesSnapshot({ preferOffline: true });
    const latestId = preOffline.tickets[0]!.ticketId;
    const offlineSweep = await submitStage3Action({
      kind: "executeTrancheWithdraw",
      trancheKind: 3,
      ticketId: latestId,
      subOp: 3,
      amountRaw: "10000000",
    });
    expect(offlineSweep.ok).toBe(true);
    const postOffline = await getStage3TranchesSnapshot({ preferOffline: true });
    expect(postOffline.tickets.find((t) => t.ticketId === latestId)?.status).toBe(2);

    // 2. Positive-APR mBASIS-SOL `buildObserveAutocallOrBreakerIxs` includes `[seriesMargin, seriesVault, ..., crankUsdcAta, tokenProg]`
    const { Keypair } = await import("@solana/web3.js");
    const crankPk = Keypair.generate().publicKey;
    const usdcMintPk = Keypair.generate().publicKey;
    const insVaultPk = Keypair.generate().publicKey;
    const posIxs = buildObserveAutocallOrBreakerIxs({
      crank: crankPk,
      seriesId: 1,
      action: 1,
      fundingAprBps: 1140n,
      usdcMint: usdcMintPk,
      useMeridianUserPda: true,
      insuranceVault: insVaultPk,
      includeUnwindAccounts: true,
    });
    expect(posIxs.length).toBe(1);
    const obsIx = posIxs[0]!;
    expect(obsIx.keys.length).toBe(10); // 4 base + [seriesMargin, seriesVault, insuranceVault, clearingProg, tokenProg, crankUsdcAta]
    const expectedCrankAta = deriveUserTokenPda(crankPk, usdcMintPk).address;
    expect(obsIx.keys[9]!.pubkey.equals(expectedCrankAta)).toBe(true);
    expect(obsIx.keys[9]!.isWritable).toBe(true);

    // 3. Unhydrated `submitStage3Action` (freshly reset offline store) hydrates on-demand before building `requestTrancheWithdraw` & `commitGenesisBid`
    const { startIndexerServer } = await import("../../../services/indexer-api/src/server");
    const rt = startIndexerServer({ port: 0, richDemo: true });
    try {
      const baseUrl = `http://127.0.0.1:${rt.server.port}`;
      resetStage3OfflineStore();
      const unhydratedWd = await submitStage3Action(
        { kind: "requestTrancheWithdraw", trancheKind: 3, amountRaw: "10000000" },
        { baseUrl }
      );
      expect(unhydratedWd.ok).toBe(true);
      expect(unhydratedWd.source).toBe("gateway");
      expect(unhydratedWd.driftMicro).toBe("0");

      resetStage3OfflineStore();
      const unhydratedBid = await submitStage3Action(
        {
          kind: "commitGenesisBid",
          auctionId: 1,
          amountRaw: "50000000",
          maxPriceMicro: "1500000",
          saltHex: "22".repeat(32),
        },
        { baseUrl }
      );
      expect(unhydratedBid.ok).toBe(true);
      expect(unhydratedBid.source).toBe("gateway");
      expect(unhydratedBid.driftMicro).toBe("0");
    } finally {
      rt.stop();
    }

    resetStage3OfflineStore();
  });
});
