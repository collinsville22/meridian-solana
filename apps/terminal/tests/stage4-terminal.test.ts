import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PublicKey } from "@solana/web3.js";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  FairGenesisArena,
  GENESIS_PENDING_PREIMAGE_STORAGE_KEY,
  GENESIS_PREIMAGE_STORAGE_KEY,
  computeClaimable0x90State,
  generateGenesisSaltHex,
  loadPendingGenesisPreimages,
  loadStoredGenesisPreimages,
  persistGenesisPreimage,
  stagePendingGenesisPreimage,
} from "../src/components/launch/FairGenesisArena";
import { FairLaunchIndexPage } from "../src/components/launch/FairLaunchIndexPage";
import {
  computeLivePolEarlySellQuote,
  createInitialFairGenesisFixtures,
} from "../src/components/launch/launchData";
import { CollateralDrawer } from "../src/components/composer/CollateralDrawer";
import {
  CLUSTER_FLAG_ANOMALY_HALT,
  EarnSpace,
  computeInstantExitHaircutBps,
  createInitialSafetyVaultFixtures,
  isAnyAnomalyCooldownActive,
} from "../src/components/spaces/EarnSpace";
import { ProofsSpace } from "../src/components/spaces/ProofsSpace";
import { DepthRailProvider } from "../src/hooks/useDepthRail";
import {
  DEVNET_STRUCTURED_PROGRAM_ID,
  resolveNetworkConfig,
} from "../src/config/networks";
import {
  StructuredPage,
  buildStructuredRfqQuoteRequest,
  selectActiveStructuredPool,
} from "../src/components/structured/StructuredPage";
import {
  StructuredNoteTicket,
  computeTightMintMaxDebitMicro,
  isUsableMakerRfqQuote,
} from "../src/components/structured/StructuredNoteTicket";
import {
  PHASE1_CATALOG_PREVIEW,
  STRUCTURED_GOAL_TABS,
  computeStructuredOutcomes,
  computeStructuredPayoffCurve,
  evalStructuredPayoutUsd,
} from "../src/components/structured/structuredCatalog";
import {
  fetchProtocolPhase2Status,
  getStage3GenesisSnapshot,
  getStage3PledgeableAssets,
  getStage3StructuredSnapshot,
  getStage3TranchesSnapshot,
  requestStage3RfqQuote,
  resetStage3OfflineStore,
  submitStage3Action,
} from "../src/engine/stage3Client";
import {
  createInitialGenesisAuctions,
  createInitialOpAmmPools,
  createInitialStructuredSeries,
  createInitialTrancheVaults,
} from "../src/engine/stage3Fixtures";
import {
  buildChallengeTeeSettlementIx,
  buildClaimTeeBondIx,
  buildEarlySellGenesisIx,
  buildFinalizeP1VrfCloseIxs,
  buildInitFairGenesisAuctionIx,
  buildInitOpAmmPoolIx,
  buildManageCollateralExtIx,
  buildManageTrancheVaultIx,
  buildMintStructuredNoteIxs,
  buildObserveAutocallOrBreakerIxs,
  buildRedeemStructuredNoteIx,
  buildRevealAndClearGenesisBatchIx,
  buildSetTrancheTvlCapIx,
  buildUpdateOpAmmPoolIx,
  deriveFairGenesisPda,
  deriveOpAmmPoolPda,
  deriveSeriesPoolBindingPda,
  deriveStructuredSeriesPda,
  deriveTrancheQueueEscrowPda,
  deriveTrancheReceiptMintPda,
  deriveTrancheVaultPda,
  encodeOpAmmPoolTvlCapExt,
  executeStage3ActionViaGateway,
} from "../src/engine/stage3TxBuilders";
import {
  BAM_FLAG_ENABLED,
  BAM_FLAG_PRIORITY_REBATE,
  COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS,
  COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS,
  GENESIS_VRF_PAYLOAD_SIZE_BYTES,
  TEMPLATE_BASIS_TRADE,
  TEMPLATE_CLN,
  TEMPLATE_DCI,
  TEMPLATE_DELTA_NEUTRAL_YIELD,
  TEMPLATE_ETN,
  TEMPLATE_LEVERAGED_BOOSTER,
  TEMPLATE_PPN,
  TEMPLATE_RANGE_ACCRUAL,
  TEMPLATE_REVERSE_CONVERTIBLE,
  TEMPLATE_SHARK_FIN,
  TEMPLATE_SOL_AUTOCALLABLE,
  TEMPLATE_SOL_COVERED_CALL,
  TRANCHE_ADMIN_SET_TVL_CAP,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_MLP,
  TRANCHE_MTAIL,
  TRANCHE_MUSD_SENIOR,
  TRANCHE_SITG,
} from "../src/engine/stage3Types";

const TERMINAL_SRC = resolve(import.meta.dir, "../src");

const DUMMY_PK_A = new PublicKey("11111111111111111111111111111111");
const DUMMY_PK_B = new PublicKey("So11111111111111111111111111111111111111112");
const DUMMY_PK_C = new PublicKey("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
const DUMMY_PK_D = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");

describe("Stage 4 Terminal: All 14 Structured Products (Templates 0..=13)", () => {
  test("fixtures & catalog expose all 14 distinct templates (0..=13) with <= 6 legs each", () => {
    const series = createInitialStructuredSeries();
    expect(series.length).toBe(14);
    const kinds = new Set(series.map((s) => s.templateKind));
    expect(kinds.size).toBe(14);
    for (let k = 0; k <= 13; k += 1) {
      expect(kinds.has(k as never)).toBe(true);
    }
    for (const s of series) {
      expect(s.legs.length).toBeGreaterThanOrEqual(2);
      expect(s.legs.length).toBeLessThanOrEqual(6);
    }
    expect(PHASE1_CATALOG_PREVIEW.length).toBe(11);
    expect(STRUCTURED_GOAL_TABS.some((t) => t.value === "pro-custom")).toBe(true);
  });

  test("payoff curves span -60%..+100% with accurate template-specific economics", () => {
    const series = createInitialStructuredSeries();
    const deposit = 10_000;

    for (const s of series) {
      const curve = computeStructuredPayoffCurve(s, deposit, 64);
      expect(curve[0]!.shockPct).toBeCloseTo(-60, 4);
      expect(curve[curve.length - 1]!.shockPct).toBeCloseTo(100, 4);
      for (const pt of curve) {
        expect(Number.isFinite(pt.payoutUsd)).toBe(true);
        expect(pt.payoutUsd).toBeGreaterThan(0);
      }
      const spot = Number(s.spotRefMicro) / 1_000_000;
      const cards = computeStructuredOutcomes(s, deposit, spot);
      expect(cards.length).toBe(3);
      expect(cards.filter((c) => c.isActive).length).toBe(1);
    }

    // PPN guarantees >= 100% principal floor even at -60% crash
    const ppn = series.find((s) => s.templateKind === TEMPLATE_PPN)!;
    const spotRef = Number(ppn.spotRefMicro) / 1_000_000;
    expect(evalStructuredPayoutUsd(ppn, deposit, spotRef * 0.4)).toBeGreaterThanOrEqual(deposit);

    // Shark-Fin: peak just below KO exceeds flat KO rebate above KO
    const sharkFin = series.find((s) => s.templateKind === TEMPLATE_SHARK_FIN)!;
    const ko = Number(sharkFin.knockOutBarrierMicro) / 1_000_000;
    expect(evalStructuredPayoutUsd(sharkFin, deposit, ko * 0.98)).toBeGreaterThan(
      evalStructuredPayoutUsd(sharkFin, deposit, ko * 1.15)
    );

    // Leveraged Booster: collar protects downside below KI floor
    const booster = series.find((s) => s.templateKind === TEMPLATE_LEVERAGED_BOOSTER)!;
    expect(evalStructuredPayoutUsd(booster, deposit, spotRef * 0.4)).toBeCloseTo(
      evalStructuredPayoutUsd(booster, deposit, spotRef * 0.6),
      2
    );

    // Equation ETN (SOL^2): +100% spot shock yields ~4x quadratic payout
    const etn = series.find((s) => s.templateKind === TEMPLATE_ETN)!;
    expect(evalStructuredPayoutUsd(etn, deposit, spotRef * 2.0)).toBeCloseTo(deposit * 4, 0);
  });

  test("StructuredPage SSR renders all 14 templates, barriers, and OP-AMM vs Maker RFQ savings", () => {
    resetStage3OfflineStore();
    const html = renderToStaticMarkup(
      React.createElement(StructuredPage, { slug: "shark-fin-sol", xrayMode: true })
    );
    expect(html).toContain("All 14 Templates Live");
    expect(html).toContain("SHARK-FIN-SOL");
    expect(html).toContain("KO Barrier $225");
    expect(html).toContain("Active");
    expect(html).toContain("60% to +100%");
    expect(html).toContain("Best Execution: min(MakerRFQ, OP-AMM)");
    expect(html).toContain("FIXED-YIELD-90D");
    expect(html).toContain("DN-CONDOR-SOL");
    expect(html).toContain("PPN-SOL-100");
    expect(html).toContain("CLN-MERIDIAN");
    expect(html).toContain("EQ-SOL2-ETN");
  });
});

describe("Stage 4 Terminal: Universal 4-Asset Fair-Genesis Launchpad (MFG-ABE)", () => {
  test("fixtures cover all 4 Rust target_kind values (0..=3) with Stage 2/4 telemetry", () => {
    const engineAuctions = createInitialGenesisAuctions();
    const viewFixtures = createInitialFairGenesisFixtures().auctions;

    for (const list of [engineAuctions, viewFixtures]) {
      const kinds = new Set(list.map((a) => a.targetKind));
      expect(kinds.has(0)).toBe(true); // Spot
      expect(kinds.has(1)).toBe(true); // Perp
      expect(kinds.has(2)).toBe(true); // Prediction
      expect(kinds.has(3)).toBe(true); // Structured Note
      for (const a of list) {
        expect(a.vrfPayloadSizeBytes).toBe(GENESIS_VRF_PAYLOAD_SIZE_BYTES);
        expect(a.belowFloorEscrowMicro).toBeDefined();
        expect(a.polReserveLots).toBeDefined();
      }
    }
  });

  test("FairLaunchIndexPage & FairGenesisArena SSR render 4-asset filters, 5-step stepper & demand curve", () => {
    resetStage3OfflineStore();
    const indexHtml = renderToStaticMarkup(
      React.createElement(FairLaunchIndexPage, { xrayMode: true })
    );
    expect(indexHtml).toContain("All 4 Assets");
    expect(indexHtml).toContain("Spot Token");
    expect(indexHtml).toContain("Perpetual");
    expect(indexHtml).toContain("Prediction Market");
    expect(indexHtml).toContain("Structured Note");
    expect(indexHtml).toContain("VRF 176B Seal");
    expect(indexHtml).toContain("Below-Floor");

    const arenaHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, { auctionId: "fg-sol2-perp", xrayMode: true })
    );
    expect(arenaHtml).toContain("1. P1 Blind Seal");
    expect(arenaHtml).toContain("2. VRF Close (176B)");
    expect(arenaHtml).toContain("3. Fraud Challenge");
    expect(arenaHtml).toContain("4. P2 CCA Epochs");
    expect(arenaHtml).toContain("5. Graduation / POL");
    expect(arenaHtml).toContain("Clearing Price &amp; Bucket Demand Curve");
    expect(arenaHtml).toContain("Below-Floor Escrow");
    expect(arenaHtml).toContain("POL Reserve Lots");
    expect(arenaHtml).toContain("vrf_bytes=176");
  });

  test("Stage 1–3 on-chain ABI builders match exact account counts, epoch PDAs & payload sizes", () => {
    // Epoch-aware PDA derivation: epoch 0 (2-seed) != epoch 15 (3-seed)
    const mintE0 = deriveTrancheReceiptMintPda(TRANCHE_MTAIL, undefined, 0n);
    const mintE15 = deriveTrancheReceiptMintPda(TRANCHE_MTAIL, undefined, 15n);
    expect(mintE0.address.toBase58()).not.toBe(mintE15.address.toBase58());

    const escE0 = deriveTrancheQueueEscrowPda(TRANCHE_MTAIL, undefined, 0n);
    const escE15 = deriveTrancheQueueEscrowPda(TRANCHE_MTAIL, undefined, 15n);
    expect(escE0.address.toBase58()).not.toBe(escE15.address.toBase58());

    // 0x35:0 deposit & 0x35:6 epoch rotation
    const depIx = buildManageTrancheVaultIx({
      user: DUMMY_PK_A,
      trancheKind: TRANCHE_MUSD_SENIOR,
      subOp: 0,
      usdcMint: DUMMY_PK_C,
      amountOrShares: 1_000_000n,
      ticketId: 0n,
      shareEpoch: 14n,
    });
    expect(depIx.keys[1]!.isWritable).toBe(true);
    expect(depIx.data[0]).toBe(0x35);
    expect(depIx.data[1]).toBe(0);

    const rotIx = buildManageTrancheVaultIx({
      user: DUMMY_PK_A,
      trancheKind: TRANCHE_MTAIL,
      subOp: 6,
      usdcMint: DUMMY_PK_C,
      amountOrShares: 0n,
      ticketId: 0n,
      shareEpoch: 15n,
    });
    expect(rotIx.keys.length).toBe(7);
    expect(rotIx.keys[1]!.isWritable).toBe(true);
    expect(rotIx.data[0]).toBe(0x35);
    expect(rotIx.data[1]).toBe(6);
    expect(rotIx.data[3]).toBe(mintE15.bump);
    expect(rotIx.data[4]).toBe(escE15.bump);

    // 0x80 InitOpAmmPool: 5 accounts with [4] globalConfig
    const poolIx = buildInitOpAmmPoolIx({
      admin: DUMMY_PK_A,
      poolId: 1,
      riskGroupId: 0,
      minDigitalCliffTauMin: 15,
      eMlpMicro: 14_850_000_000_000n,
      sviAQ64: 1000n,
      sviBQ64: 2000n,
      sviRhoQ64: -500n,
      sviMQ64: 0n,
      sviSigmaQ64: 1500n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
    });
    expect(poolIx.keys.length).toBe(5);
    expect(poolIx.data[0]).toBe(0x80);

    // 0x88 InitFairGenesisAuction: 12 accounts with [11] globalConfig
    const initGenIx = buildInitFairGenesisAuctionIx({
      creator: DUMMY_PK_A,
      auctionId: 105,
      targetKind: 0,
      totalSupplyLots: 1_000_000n,
      anchorFloorPriceMicro: 1_000_000n,
      organicQuorumMicro: 22_000_000_000n,
      maxBidUsdcMicro: 25_000_000_000n,
      minSlotDelay: 150n,
      vestSlots: 2_160n,
      teeBondMicro: 25_000_000_000n,
      targetMintOrMarket: DUMMY_PK_B,
      launchMint: DUMMY_PK_B,
      usdcMint: DUMMY_PK_C,
    });
    expect(initGenIx.keys.length).toBe(12);
    expect(initGenIx.data[0]).toBe(0x88);

    // 0x8B FinalizeP1VrfClose encodes belowFloorEscrowMicro at byte 57
    const vrfIxs = buildFinalizeP1VrfCloseIxs({
      relayer: DUMMY_PK_A,
      auctionId: 101,
      sumTreeRoot: new Uint8Array(32).fill(0x33),
      rootTotalEscrowMicro: 18_450_000_000n,
      vrfCloseSlot: 318_192n,
      rootBidCount: 42,
      belowFloorEscrowMicro: 840_000_000n,
      buckets: [{ bucketIdx: 4, amountUsdcMicro: 1_200_000_000n }],
    });
    const vrfIx = vrfIxs[0]!;
    expect(vrfIx.data[0]).toBe(0x8b);
    const dv8b = new DataView(vrfIx.data.buffer, vrfIx.data.byteOffset, vrfIx.data.byteLength);
    expect(dv8b.getBigUint64(57, true)).toBe(840_000_000n);

    // 0x8C ChallengeTeeSettlement supports modes 0..=3
    for (const mode of [0, 1, 2, 3] as const) {
      const chIx = buildChallengeTeeSettlementIx({
        challenger: DUMMY_PK_A,
        auctionId: 101,
        bidder: DUMMY_PK_B,
        bidSeq: 1,
        usdcMint: DUMMY_PK_C,
        mode,
        claimedBucketIdx: 4,
        claimedEscrowMicro: 1_000_000_000n,
        claimedLeafCount: 42,
        leafIndex: 0,
      });
      expect(chIx.data[0]).toBe(0x8c);
      expect(chIx.data[7]).toBe(mode);
    }

    // 0x8E EarlySellGenesisAllocation: exactly 25B with minUsdcOutMicro at bytes 17..25
    const sellIx = buildEarlySellGenesisIx({
      bidder: DUMMY_PK_A,
      auctionId: 103,
      bidSeq: 22,
      usdcMint: DUMMY_PK_C,
      lotsToSell: 500_000_000n,
      minUsdcOutMicro: 625_000_000n,
    });
    expect(sellIx.data.length).toBe(25);
    expect(sellIx.data[0]).toBe(0x8e);
    const dv8e = new DataView(sellIx.data.buffer, sellIx.data.byteOffset, sellIx.data.byteLength);
    expect(dv8e.getBigUint64(17, true)).toBe(625_000_000n);

    // 0x85 RedeemStructuredNote appends optional Pyth Lazer accounts
    const baseRedeem = buildRedeemStructuredNoteIx({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      shares: 100_000_000n,
      instantExit: true,
    });
    const lazerRedeem = buildRedeemStructuredNoteIx({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      shares: 100_000_000n,
      instantExit: false,
      lazerEd25519Ix: 0,
      lazerStorage: DUMMY_PK_B,
      sysvarInstructions: DUMMY_PK_C,
    });
    expect(lazerRedeem.keys.length).toBe(baseRedeem.keys.length + 2);
  });
});

describe("Stage 4 Terminal: 4-Tranche Unified Safety Vaults (MTUVE)", () => {
  test("EarnSpace Safety Vaults renders all 4 tranches, covenants, ADL wall, mTAIL first-loss, T-bill mode & JELLY cooldown", () => {
    resetStage3OfflineStore();
    const noop = async () => {};
    const html = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        onProvidePmAmmLp: noop,
        onFundVault: noop,
      })
    );

    // 4-tranche MTUVE presence & covenants
    expect(html).toContain("4-Layer MTUVE Safety Ladder");
    expect(html).toContain("Basis Reserve 30.0% (30% Target)");
    expect(html).toContain("Layer 3 · ADL-Exempt");
    expect(html).toContain("mLP Loan Cap (&lt;= 13.2%) &amp; 4.20% EMA");
    expect(html).toContain("12.9% · Basis (685 bps)");
    expect(html).toContain("Senior Loan / CLOB Cash (&lt;= 85%)");
    expect(html).toContain("24.4% · Cash/Eq 88.2%");
    expect(html).toContain("First-Loss Cushion Role");
    expect(html).toContain("Epoch 15 rotation pending (E14)");
    expect(html).toContain("Rotate Epoch Mint (0x35:6)");
    expect(html).toContain("JELLY Anomaly Cooldown: Standby (0 Halts)");

    // T-Bill Safe-Haven Mode active + JELLY Anomaly Cooldown active (visible in Desk/X-Ray)
    const customFixtures = createInitialSafetyVaultFixtures();
    customFixtures.vaults[0] = {
      ...customFixtures.vaults[0]!,
      flags: TRANCHE_FLAG_SENIOR_TBILL_MODE,
      isSeniorTbillMode: true,
      seniorBasisEmaAprBps: 310,
    };
    const tbillHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: customFixtures.vaults,
        initialCrashScenario: "jelly_attack",
        onProvidePmAmmLp: noop,
        onFundVault: noop,
      })
    );
    expect(tbillHtml).toContain("T-Bill Mode (310 bps)");
    expect(tbillHtml).toContain("JELLY Anomaly Cooldown: Active (Market Isolated)");
  });

  test("offline rotateTrancheEpochMint (0x35:6) clears epochRotationPending", async () => {
    resetStage3OfflineStore();
    const initial = createInitialTrancheVaults().find((v) => v.kind === TRANCHE_MTAIL)!;
    expect(initial.epochRotationPending).toBe(true);
    expect(initial.shareEpoch).toBe(15);
    expect(initial.activeMintEpoch).toBe(14);

    const res = await submitStage3Action(
      { kind: "rotateTrancheEpochMint", trancheKind: TRANCHE_MTAIL, shareEpoch: 15 },
      { preferOffline: true }
    );
    expect(res.ok).toBe(true);
    expect(res.opcodeHex).toBe("0x35");
  });
});

describe("Stage 4 Bundle Budget & Lazy Code-Splitting Isolation", () => {
  test("entry shell files never statically import Stage 3/4 views, fixtures, tx builders, or heavy CSS", () => {
    const entryFiles = [
      "main.tsx",
      "App.tsx",
      "components/shell/AppRoutes.tsx",
      "components/shell/AppModals.tsx",
      "components/shell/AppHeader.tsx",
      "components/shell/DocumentFooter.tsx",
    ];
    const forbiddenStaticPatterns = [
      /from\s+["'][^"']*stage3Fixtures["']/,
      /from\s+["'][^"']*stage3TxBuilders["']/,
      /from\s+["'][^"']*stage3Client["']/,
      /from\s+["'][^"']*StructuredPage["']/,
      /from\s+["'][^"']*FairLaunchIndexPage["']/,
      /from\s+["'][^"']*FairGenesisArena["']/,
      /from\s+["'][^"']*EarnSpace["']/,
      /import\s+["'][^"']*structured\.css["']/,
      /import\s+["'][^"']*launch\.css["']/,
      /import\s+["'][^"']*spaces\.css["']/,
    ];

    for (const rel of entryFiles) {
      const content = readFileSync(resolve(TERMINAL_SRC, rel), "utf8");
      for (const re of forbiddenStaticPatterns) {
        expect(re.test(content)).toBe(false);
      }
    }

    // Verify AppRoutes uses React.lazy for all Stage 4 routes
    const appRoutes = readFileSync(resolve(TERMINAL_SRC, "components/shell/AppRoutes.tsx"), "utf8");
    expect(appRoutes).toMatch(/lazy\(\(\)\s*=>\s*import\("\.\.\/structured\/StructuredPage"\)/);
    expect(appRoutes).toMatch(/lazy\(\(\)\s*=>\s*import\("\.\.\/launch\/FairLaunchIndexPage"\)/);
    expect(appRoutes).toMatch(/lazy\(\(\)\s*=>\s*import\("\.\.\/launch\/FairGenesisArena"\)/);
    expect(appRoutes).toMatch(/lazy\(\(\)\s*=>\s*import\("\.\.\/spaces\/EarnSpace"\)/);
  });
});

const makeMockSnapshots = () => ({
  tranches: {
    vaults: createInitialTrancheVaults(),
    tickets: [],
    clusters: [],
    riskLedgers: [],
    tsMs: Date.now(),
    source: "gateway" as const,
  },
  structured: {
    pools: [
      {
        pubkey: DUMMY_PK_B.toBase58(),
        poolId: 7,
        riskGroupId: 2,
        isPaused: false,
        minDigitalCliffTauMin: 30,
        eMlpMicro: "14850000000000",
        sviA: 0.04,
        sviB: 0.15,
        sviRho: -0.25,
        sviM: 0,
        sviSigma: 0.2,
        g0DeltaUsd: 0,
        g0GammaUsd: 0,
        g0VegaUsd: 0,
        g0FundingUsd: 0,
        g0JumpUsd: 0,
        sigmaSpotBps: 7500,
        sigmaVolBps: 6000,
        sigmaFundingBps: 2500,
        lambdaDeltaBps: 400,
        lambdaGammaBps: 150,
        lambdaVegaBps: 650,
        lambdaFundingBps: 400,
        lambdaJumpBps: 1400,
        kappaTailBps: 140,
        kappaPinE5: 40,
        kappaCliffBaseBps: 150,
        lockupFactorBps: 6500,
        totalNotionalUnderwrittenMicro: "0",
        totalSpreadEarnedMicro: "0",
        totalUserDiscountMicro: "0",
        lastSpotMicro: "178400000",
        lastUpdateTsS: 1764430000,
        rfqReplayNonceEpoch: "1",
      },
    ],
    series: createInitialStructuredSeries(),
    receipts: [],
    tsMs: Date.now(),
    source: "gateway" as const,
  },
  genesis: {
    auctions: createInitialGenesisAuctions(),
    receipts: [],
    tsMs: Date.now(),
    source: "gateway" as const,
  },
});

describe("Stage 4 Audit Fixes: P0 / P1 / P2 End-to-End Verification", () => {
  const CUSTOM_CLEARING_ID = new PublicKey("C1ear1ngCustomDevnet11111111111111111111111");
  const CUSTOM_STRUCTURED_ID = new PublicKey("StrucCustomDevnet11111111111111111111111111");

  test("[P0-1] 0x4B haircutBpsHint defaults to 0; Senior/Notes use 10% haircut (90% LTV) & mLP/mTAIL use 35% haircut (65% LTV)", () => {
    const ix = buildManageCollateralExtIx({
      signer: DUMMY_PK_A,
      subaccountId: 0,
      subOp: 0,
      sourceKind: 2,
      receiptMint: DUMMY_PK_B,
      sourceState: DUMMY_PK_C,
      amountRaw: 1_000_000_000n,
    });
    const dv = new DataView(ix.data.buffer, ix.data.byteOffset, ix.data.byteLength);
    expect(dv.getUint16(5, true)).toBe(0);

    resetStage3OfflineStore();
    const assets = getStage3PledgeableAssets();
    const noteAsset = assets.find((a) => a.sourceKind === 2)!;
    const seniorAsset = assets.find((a) => a.id === `tranche-${TRANCHE_MUSD_SENIOR}`)!;
    const mlpAsset = assets.find((a) => a.id === `tranche-${TRANCHE_MLP}`)!;
    const mtailAsset = assets.find((a) => a.id === `tranche-${TRANCHE_MTAIL}`)!;

    expect(noteAsset.haircutBps).toBe(COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS); // 1_000 -> 90% LTV
    expect(seniorAsset.haircutBps).toBe(COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS);
    expect(mlpAsset.haircutBps).toBe(COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS); // 3_500 -> 65% LTV
    expect(mtailAsset.haircutBps).toBe(COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS);

    // 5,000 mUSD-Senior @ $1.04 = $5,200 gross * 90% LTV = $4,680 (4_680_000_000 micro)
    expect(BigInt(seniorAsset.maxValueMicro)).toBe(4_680_000_000n);
    // 3,500 mLP @ $1.09 = $3,815 gross * 65% LTV = $2,479.75 (2_479_750_000 micro)
    expect(BigInt(mlpAsset.maxValueMicro)).toBe(2_479_750_000n);

    // CollateralDrawer and StructuredNoteTicket render accurate LTV & haircut
    const drawerHtml = renderToStaticMarkup(
      React.createElement(CollateralDrawer, {
        open: true,
        onClose: () => {},
        usdcMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        subaccountId: 0,
        submitting: false,
        onSubmitCollateral: async () => {},
        stage3Assets: [seniorAsset, mlpAsset],
      })
    );
    expect(drawerHtml).toContain("SPL Vaults &amp; Notes");

    const series0 = createInitialStructuredSeries()[0]!;
    const ticketHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series: series0,
        receipt: {
          pubkey: DUMMY_PK_A.toBase58(),
          seriesPubkey: series0.pubkey,
          seriesId: series0.seriesId,
          owner: DUMMY_PK_A.toBase58(),
          sharesMinted: "1000000000",
          sharesActive: "1000000000",
          sharesPledgedMargin: "0",
          entryUsdcMicro: "1024800000",
          entryNavMicro: "1024800",
          opammDiscountSavedMicro: "0",
          noticeShares: "0",
          noticeUnlockTsS: 0,
          mintedTsS: 0,
          couponsClaimedMicro: "0",
          redeemedUsdcMicro: "0",
          lastExecPriceMicro: "1024800",
          execSource: 0,
          flags: 0,
        },
        usdcBalanceMicro: 10_000_000_000n,
        depositUsd: 1000,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        submitting: false,
        xrayMode: true,
        onSubmitAction: async () => ({
          ok: true,
          opcodeHex: "0x82",
          signature: "sig",
          slot: 1,
          cuEstimate: 1,
          driftMicro: "0",
          source: "offline-sim",
          summary: "ok",
        }),
      })
    );
    expect(ticketHtml).toContain("pledge SPL receipt at 90% LTV");
  });

  test("[Adv P0-2] Fair-Genesis 0x89 requires persisted 64-hex saltHex & renders Backup Receipt card", async () => {
    const salt = generateGenesisSaltHex();
    expect(salt).toMatch(/^[0-9a-f]{64}$/);

    const arenaHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, { auctionId: "fg-sol2-perp", xrayMode: true })
    );
    expect(arenaHtml).toContain("Sealed Bid Preimage Backup Receipt");

    const snaps = makeMockSnapshots();
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const rejected = await executeStage3ActionViaGateway({
      req: {
        kind: "commitGenesisBid",
        auctionId: 101,
        bidSeq: 0,
        amountRaw: "50000000",
        maxPriceMicro: "1000000",
      },
      opcodeHex: "0x89",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.errorMsg).toContain("saltHex");
  });

  test("[P0-3 / Adv P1-7 / P2-1] Devnet program IDs threaded, poolId resolved by riskGroupId, and 0x82 rejects missing Lazer", async () => {
    expect(() =>
      buildMintStructuredNoteIxs({
        user: DUMMY_PK_A,
        seriesId: 1,
        usdcMint: DUMMY_PK_C,
        insuranceVault: DUMMY_PK_D,
        sharesToMint: 1_000_000n,
        maxTotalDebitMicro: 1_100_000n,
      })
    ).toThrow(/Pyth Lazer/i);

    const snaps = makeMockSnapshots();
    snaps.structured.series[0] = { ...snaps.structured.series[0]!, riskGroupId: 2 };
    const postedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            programId: CUSTOM_CLEARING_ID.toBase58(),
            structuredProgramId: CUSTOM_STRUCTURED_ID.toBase58(),
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        postedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 99 }), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 404 });
    };

    const res = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000", maxTotalDebitMicro: "1050000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(res.ok).toBe(true);
    const ixs = postedBodies[0]!.instructions as Array<{
      programId: string;
      accounts: Array<{ pubkey: string }>;
    }>;
    expect(ixs.length).toBe(2);
    expect(ixs[1]!.programId).toBe(CUSTOM_STRUCTURED_ID.toBase58());
    const expectedPoolPda = deriveOpAmmPoolPda(7, CUSTOM_STRUCTURED_ID).address.toBase58();
    expect(ixs[1]!.accounts[8]!.pubkey).toBe(expectedPoolPda);
    expect(ixs[1]!.accounts[14]!.pubkey).toBe(CUSTOM_CLEARING_ID.toBase58());

    // Devnet missing Lazer fails cleanly instead of pointing lazerIxIdx at 0x82
    const devnetFailFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: true,
            programId: CUSTOM_CLEARING_ID.toBase58(),
            structuredProgramId: CUSTOM_STRUCTURED_ID.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ error: "lazer offline" }), { status: 503 });
    };
    const devnetRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: devnetFailFetch,
      timeoutMs: 2_000,
      walletSigner: { publicKey: DUMMY_PK_A },
      ...snaps,
    });
    expect(devnetRes.ok).toBe(false);
    expect(devnetRes.errorMsg).toContain("lazer offline");
  });

  test("[P1-4 / Adv P2-3(1)] 0x4B subaccountId, extraMarkets (Pledge & Unpledge), array /api/markets & subOp=3 seize accounts", async () => {
    const seizeIx = buildManageCollateralExtIx({
      signer: DUMMY_PK_A,
      subaccountId: 0,
      subOp: 3,
      sourceKind: 2,
      receiptMint: DUMMY_PK_B,
      sourceState: DUMMY_PK_C,
      amountRaw: 500_000n,
      liquidateeMarginAccount: DUMMY_PK_D,
      liquidatorMarginAccount: DUMMY_PK_B,
      extraMarkets: [DUMMY_PK_C],
    });
    expect(seizeIx.keys[0]!.isWritable).toBe(true); // globalConfig writable on subOp === 3
    expect(seizeIx.keys[2]!.pubkey.equals(DUMMY_PK_D)).toBe(true); // liquidateeMarginAccount
    expect(seizeIx.keys[9]!.pubkey.equals(DUMMY_PK_B)).toBe(true); // liquidatorMarginAccount
    expect(seizeIx.keys[9]!.isWritable).toBe(true);
    expect(seizeIx.keys[10]!.pubkey.equals(DUMMY_PK_C)).toBe(true); // extraMarket

    const pledgeIx = buildManageCollateralExtIx({
      signer: DUMMY_PK_A,
      subaccountId: 2,
      subOp: 0,
      sourceKind: 2,
      receiptMint: DUMMY_PK_B,
      sourceState: DUMMY_PK_C,
      amountRaw: 500_000n,
      extraMarkets: [DUMMY_PK_D],
    });
    expect(pledgeIx.keys[0]!.isWritable).toBe(false);
    expect(pledgeIx.keys[10]!.pubkey.equals(DUMMY_PK_D)).toBe(true); // extraMarket appended on Pledge too!

    const snaps = makeMockSnapshots();
    let seenMarginPath = "";
    let postedIxs: Array<{ accounts: Array<{ pubkey: string }> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/margin/")) {
        seenMarginPath = url;
        // Notice: no `isActive` property, matching live `/api/margin` DTO!
        return new Response(
          JSON.stringify({ perpPositions: [{ marketId: 1 }], outcomePositions: [] }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/markets")) {
        // Direct array response (non-wrapped)
        return new Response(JSON.stringify([{ marketId: 1, marketPubkey: DUMMY_PK_B.toBase58() }]), {
          status: 200,
        });
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        postedIxs = body.instructions;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 12 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const res = await executeStage3ActionViaGateway({
      req: {
        kind: "unpledgeCollateralExt",
        subaccountId: 3,
        sourceKind: 2,
        receiptMint: DUMMY_PK_C.toBase58(),
        sourceStatePubkey: DUMMY_PK_D.toBase58(),
        amountRaw: "1000000",
      },
      opcodeHex: "0x4B",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(res.ok).toBe(true);
    expect(seenMarginPath).toContain("subaccountId=3");
    expect(postedIxs[0]!.accounts.some((a) => a.pubkey === DUMMY_PK_B.toBase58())).toBe(true);
  });

  test("[P1-5 / CR P1-4, P1-5] 0x85 active ETN/fixed Lazer & 0x83 action codes, unwind accounts & crank action forwarding", async () => {
    // 0x83 action 2 (Shark-Fin KO) & action 4 (Maturity) include [lazerStorage, SYSVAR_INSTRUCTIONS]
    for (const action of [0, 2, 4] as const) {
      const ixs = buildObserveAutocallOrBreakerIxs({
        crank: DUMMY_PK_A,
        seriesId: 8,
        action,
      });
      expect(ixs[0]!.keys.length).toBe(6); // 4 base + lazerStorage + sysvar
    }
    // 0x83 action 3 (CLN DCR) with lazerEd25519IxIdx=0 includes SYSVAR_INSTRUCTIONS
    const dcrIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 10,
      action: 3,
      lazerEd25519IxIdx: 0,
    });
    expect(dcrIxs[0]!.keys.length).toBe(5);
    // 0x83 action 1 (mBASIS breaker) negative funding with includeUnwindAccounts=true has 4+5=9 accounts (no 6th payerAta)
    const negBasisIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 1,
      action: 1,
      fundingAprBps: -5_500n,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      includeUnwindAccounts: true,
    });
    expect(negBasisIxs[0]!.keys.length).toBe(9);

    // Gateway 0x85 active ETN prepends Lazer Ed25519 ix and appends lazerStorage + sysvar
    const snaps = makeMockSnapshots();
    let lastTxIxs: Array<{ accounts: Array<{ pubkey: string }>; dataBase64: string }> = [];
    let lastCrankBody: Record<string, unknown> | null = null;
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/stage3/action")) {
        lastCrankBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(JSON.stringify({ ok: true, signature: "crank", slot: 5 }), { status: 200 });
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }>; dataBase64: string }>;
        };
        lastTxIxs = body.instructions;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 6 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    // Series 11 is active TEMPLATE_ETN (10)
    const redeemRes = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 11, amountRaw: "1000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(redeemRes.ok).toBe(true);
    expect(lastTxIxs.length).toBe(2); // Lazer verify + 0x85
    expect(lastTxIxs[1]!.accounts.length).toBe(15); // 13 base + lazerStorage + sysvar

    // Crank path forwards actionCode
    const crankRes = await executeStage3ActionViaGateway({
      req: { kind: "observeAutocallOrBreaker", seriesId: 8, actionCode: 2 },
      opcodeHex: "0x83",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(crankRes.ok).toBe(true);
    expect(lastCrankBody?.action).toBe(2);
  });

  test("[Adv P1-8 / P2-2 / P2-3(3)] Tight 0x82 maxTotalDebitMicro, live POL 0x8E quote, 0x90 aborted accounts & 0x8D Phase 3 default=4", async () => {
    const tightDebit = computeTightMintMaxDebitMicro({
      parsedUsdcMicro: 10_000_000_000n,
      estSharesMicro: 9_758_001_561n,
      navPerShareMicro: 1_024_800n,
      winningSpreadMicro: 11_100_000n,
    });
    expect(tightDebit).toBeGreaterThan(10_011_100_000n);
    expect(tightDebit).toBeLessThan(10_200_000_000n); // ~1% buffer, NOT 2x!

    // Live POL early-sell quote uses exact constant-product reserves (matches genesis.rs)
    const livePolQuote = computeLivePolEarlySellQuote({
      lotsToSell: 1_000n,
      entryPriceMicro: 1_000_000n,
      polUsdcMicro: 42_000_000_000n,
      polTokenLots: 30_434n,
      p2FeeBps: 50,
      skimTier1Bps: 2_000,
      skimTier2Bps: 6_500,
    });
    expect(livePolQuote.isStopLoss).toBe(false);
    expect(livePolQuote.grossUsdcMicro).toBe(1_329_452_184n);
    expect(livePolQuote.profitSkimMicro).toBe(65_890_437n);
    expect(livePolQuote.netPayoutMicro).toBe(1_263_561_747n);

    // 0x90 aborted auction supports token reclaim + protocol POL sweep accounts
    const abortedClaimIx = buildClaimTeeBondIx({
      creator: DUMMY_PK_A,
      auctionId: 105,
      usdcMint: DUMMY_PK_C,
      launchMint: DUMMY_PK_B,
      insuranceVault: DUMMY_PK_D,
      includeAbortedTokenReclaim: true,
      includeProtocolPolSweep: true,
      structuredProgramId: CUSTOM_STRUCTURED_ID,
      clearingProgramId: CUSTOM_CLEARING_ID,
    });
    expect(abortedClaimIx.keys.length).toBe(10); // 6 base + [tokenVault, creatorTokenAta] + [globalConfig, insuranceVault]
    expect(abortedClaimIx.programId.equals(CUSTOM_STRUCTURED_ID)).toBe(true);
    expect(
      abortedClaimIx.keys[2]!.pubkey.equals(deriveFairGenesisPda(105, CUSTOM_STRUCTURED_ID).address)
    ).toBe(true);

    // 0x8D Phase 3 (P2_CCA) defaults finalizeEpoch to 4 (reveal-only) and honors explicit override
    const snaps = makeMockSnapshots();
    snaps.genesis.auctions[0] = { ...snaps.genesis.auctions[0]!, phase: 3 };
    const seenFinalizeBytes: number[] = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ dataBase64: string }>;
        };
        const raw = Buffer.from(body.instructions[0]!.dataBase64, "base64");
        seenFinalizeBytes.push(raw[3]!);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 10 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const defRev = await executeStage3ActionViaGateway({
      req: {
        kind: "revealGenesisBid",
        auctionId: 101,
        bidSeq: 0,
        maxPriceMicro: "1000000",
        saltHex: "aa".repeat(32),
      },
      opcodeHex: "0x8D",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(defRev.ok).toBe(true);
    expect(seenFinalizeBytes[0]).toBe(4);

    const expRev = await executeStage3ActionViaGateway({
      req: {
        kind: "revealGenesisBid",
        auctionId: 101,
        bidSeq: 0,
        maxPriceMicro: "1000000",
        saltHex: "aa".repeat(32),
        finalizeEpoch: 3,
      },
      opcodeHex: "0x8D",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(expRev.ok).toBe(true);
    expect(seenFinalizeBytes[1]).toBe(3);
  });

  test("[CR P1-6 / P2-1, P2-2, P2-3, P2-7, P2-8] mLP 85% covenant, Shark-Fin/CLN/Booster/Autocall math & quadratic IV haircut", async () => {
    // 1. mLP 85% covenant breach when seniorLoan > 85% of mLP CLOB cash
    const fixtures = createInitialSafetyVaultFixtures();
    fixtures.vaults[0] = { ...fixtures.vaults[0]!, seniorLoanToMlpMicro: "7000000000000" };
    fixtures.vaults[1] = {
      ...fixtures.vaults[1]!,
      instantCancelableClobCashMicro: "7587000000000",
      seniorLoanToClobCashBps: undefined,
    };
    const breachHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: fixtures.vaults,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(breachHtml).toContain("92.3% · Cash/Eq");
    expect(breachHtml).toContain("tone-nadir");

    // 2. Snapshot normalization: cross-vault seniorLoanToClobCashBps + Shark-Fin KO mapping + isExtinguished fallback
    const snapFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/api/tranches")) {
        return new Response(
          JSON.stringify({
            vaults: [
              { kind: 3, realizedEquityMicro: "20000000000000", seniorLoanToMlpMicro: "4000000000000" },
              {
                kind: 2,
                realizedEquityMicro: "10000000000000",
                instantCancelableClobCashMicro: "8000000000000",
                seniorLoanToMlpMicro: "0",
              },
            ],
            tickets: [],
            clusters: [],
            riskLedgers: [],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/structured/series")) {
        return new Response(
          JSON.stringify({
            pools: [],
            series: [
              {
                seriesId: 8,
                templateKind: TEMPLATE_SHARK_FIN,
                barrierKiMicro: "225000000",
                legs: [{ index: 0, legKind: 2, flags: 32, isExtinguished: true }],
              },
            ],
            receipts: [],
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const trSnap = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: snapFetch });
    const mlpDto = trSnap.vaults.find((v) => v.kind === TRANCHE_MLP)!;
    expect(mlpDto.seniorLoanToClobCashBps).toBe(5_000); // 4M / 8M = 50%
    expect(mlpDto.mlpClobCashToEquityBps).toBe(8_000); // 8M / 10M = 80%

    const stSnap = await getStage3StructuredSnapshot({ baseUrl: "http://mock.local", fetchFn: snapFetch });
    const sfDto = stSnap.series[0]!;
    expect(sfDto.knockOutBarrierMicro).toBe("225000000");
    expect(sfDto.barrierKiMicro).toBe("0");
    expect(sfDto.legs[0]!.extinguished).toBe(true);

    // 3. Fixtures alignment (Templates 3, 7, 9)
    const allSeries = createInitialStructuredSeries();
    const basisDirect = allSeries.find((s) => s.templateKind === TEMPLATE_BASIS_TRADE)!;
    expect(basisDirect.seriesType).toBe(0);
    const sharkFin = allSeries.find((s) => s.templateKind === TEMPLATE_SHARK_FIN)!;
    expect(sharkFin.barrierKiMicro).toBe("225000000");
    expect(sharkFin.knockOutBarrierMicro).toBe("225000000");
    const cln = allSeries.find((s) => s.templateKind === TEMPLATE_CLN)!;
    expect(BigInt(cln.legs[1]!.strikeMicro) & 0xffffn).toBe(2_000n);

    // 4. Exact payoff formulas aligned with templates.rs
    const deposit = 10_000;
    const spotRef = Number(sharkFin.spotRefMicro) / 1_000_000;
    // Shark-Fin: exact 1.00 floor at/below strike, 1 + couponFrac at/above KO
    expect(evalStructuredPayoutUsd(sharkFin, deposit, 160)).toBeCloseTo(deposit, 2);
    expect(evalStructuredPayoutUsd(sharkFin, deposit, 240)).toBeCloseTo(deposit * 1.064, 2);
    // Booster: 2x downside as well as 2x upside within [145, 215]
    const booster = allSeries.find((s) => s.templateKind === TEMPLATE_LEVERAGED_BOOSTER)!;
    const downSpot = 160; // within [145, 215]
    expect(evalStructuredPayoutUsd(booster, deposit, downSpot)).toBeCloseTo(
      deposit * (1 + (2 * (downSpot - spotRef)) / spotRef),
      2
    );
    // CLN: unpacks 2_000 bps (20% recovery), 0 coupon on default
    expect(evalStructuredPayoutUsd(cln, deposit, spotRef * 0.4)).toBeCloseTo(deposit * 0.2, 2);
    // Autocallable: 1 + 2*couponFrac at/above strike, 1 + couponFrac mid, deposit*ratio at/below KI
    const autocall = allSeries.find((s) => s.templateKind === TEMPLATE_SOL_AUTOCALLABLE)!;
    const acCouponFrac = autocall.couponBps / 10_000;
    expect(evalStructuredPayoutUsd(autocall, deposit, 190)).toBeCloseTo(
      deposit * (1 + 2 * acCouponFrac),
      2
    );
    expect(evalStructuredPayoutUsd(autocall, deposit, 150)).toBeCloseTo(
      deposit * (1 + acCouponFrac),
      2
    );
    expect(evalStructuredPayoutUsd(autocall, deposit, 100)).toBeCloseTo(
      deposit * (100 / spotRef),
      2
    );

    // 5. Quadratic instant-exit haircut + flat on-chain IV catalyst step add-on & epoch-cap halving above 12_000 bps IV
    const quadVault = {
      ...createInitialSafetyVaultFixtures().vaults[1]!,
      baseExitFeeBps: 25,
      utilKinkBps: 7_500,
      maxUtilHaircutBps: 400,
      queueKinkBps: 2_500,
      maxQueueHaircutBps: 800,
      ivCatalystAddonBps: 1_000,
      stressAddonBps: 1_000,
      realizedEquityMicro: "10000000000000",
      lockedExposureMicro: "8750000000000", // 87.5% util -> utilExcess = 0.5 -> 0.25 * 400 = 100 bps (quadratic!)
      totalShares: "10000000000000",
      queuedSharesTotal: "1000000000000", // 10% queued (below 25% kink)
      endogenousGroupIvBps: 14_500, // > 12_000 -> flat +1_000 bps mLP IV catalyst add-on & halves epoch cap!
      inStressMode: false,
      maxEpochOutflowBps: 1_000,
    };
    const quadOut = computeInstantExitHaircutBps(quadVault);
    expect(quadOut.haircutBps).toBe(25 + 100 + 1_000);
    expect(quadOut.queueProtectionActive).toBe(true);
    expect(quadOut.effectiveEpochCapBps).toBe(500);

    resetStage3OfflineStore();
  });

  test("[Round-2 Fix 1 · For P1-1] 0x35:2/3 ALWAYS derive receiptMint & queueEscrow from vault.activeMintEpoch (never ticketEpoch)", async () => {
    const activeMint = deriveTrancheReceiptMintPda(TRANCHE_MTAIL, undefined, 14n).address;
    const activeEscrow = deriveTrancheQueueEscrowPda(TRANCHE_MTAIL, undefined, 14n).address;
    const staleTicketMint = deriveTrancheReceiptMintPda(TRANCHE_MTAIL, undefined, 11n).address;
    expect(activeMint.toBase58()).not.toBe(staleTicketMint.toBase58());

    for (const subOp of [2, 3] as const) {
      const ix = buildManageTrancheVaultIx({
        user: DUMMY_PK_A,
        trancheKind: TRANCHE_MTAIL,
        subOp,
        usdcMint: DUMMY_PK_C,
        amountOrShares: 1_000_000n,
        ticketId: 7n,
        shareEpoch: 14n,
        ticketShareEpoch: 11n, // stale ticket epoch must NOT override activeMintEpoch!
      });
      // Accounts for 0x35:2/3: [0] global, [1] user, [2] vault, [3] ticket, [4] queueEscrow, [5] receiptMint, ...
      expect(ix.keys[4]!.pubkey.equals(activeEscrow)).toBe(true);
      expect(ix.keys[5]!.pubkey.equals(activeMint)).toBe(true);
    }

    // Gateway caller also uses vault.activeMintEpoch (14) even when ticket.shareEpochAtReq === 11
    const snaps = makeMockSnapshots();
    snaps.tranches.tickets = [
      {
        ticketId: 7,
        pubkey: DUMMY_PK_B.toBase58(),
        trancheVault: DUMMY_PK_B.toBase58(),
        trancheKind: TRANCHE_MTAIL,
        owner: DUMMY_PK_A.toBase58(),
        shares: "1000000",
        requestedTsS: 1,
        earliestSettleTsS: 2,
        shareEpochAtReq: 11,
        status: 0,
        flags: 0,
        appliedHaircutBps: 0,
        estPayoutMicro: "1000000",
      },
    ];
    let postedAccounts: Array<{ pubkey: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        postedAccounts = body.instructions[0]!.accounts;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 21 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const res = await executeStage3ActionViaGateway({
      req: { kind: "executeTrancheWithdraw", trancheKind: TRANCHE_MTAIL, ticketId: 7, subOp: 3, amountRaw: "1000000" },
      opcodeHex: "0x35",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(res.ok).toBe(true);
    expect(postedAccounts[4]!.pubkey).toBe(activeEscrow.toBase58());
    expect(postedAccounts[5]!.pubkey).toBe(activeMint.toBase58());
  });

  test("[Round-2 Fix 2 · CR P1-2] 0x90 ClaimTeeBond gates aborted token reclaim on supply/allocation/targetKind/creator while keeping POL sweep", async () => {
    const runClaim = async (
      auctionPatch: Partial<ReturnType<typeof createInitialGenesisAuctions>[number]>,
      signerPk = DUMMY_PK_A.toBase58()
    ) => {
      const snaps = makeMockSnapshots();
      snaps.genesis.auctions[0] = {
        ...snaps.genesis.auctions[0]!,
        auctionId: 201,
        phase: 5, // GENESIS_PHASE_ABORTED
        creator: DUMMY_PK_A.toBase58(),
        targetKind: 0,
        targetMintOrMarket: DUMMY_PK_B.toBase58(),
        totalSupplyLots: "1000000",
        allocatedSupplyLots: "0",
        ...auctionPatch,
      };
      let keyCount = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/demo-accounts")) {
          return new Response(
            JSON.stringify({
              isDevnet: false,
              demoTraderPubkey: signerPk,
              usdcMint: DUMMY_PK_C.toBase58(),
              insuranceVault: DUMMY_PK_D.toBase58(),
            }),
            { status: 200 }
          );
        }
        if (url.endsWith("/api/tx")) {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
          };
          keyCount = body.instructions[0]!.accounts.length;
          return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 31 }), { status: 200 });
        }
        return new Response("{}", { status: 404 });
      };
      const res = await executeStage3ActionViaGateway({
        req: { kind: "claimTeeBond", auctionId: 201 },
        opcodeHex: "0x90",
        baseUrl: "http://mock.local",
        fetchImpl: mockFetch,
        timeoutMs: 2_000,
        walletSigner: {
          publicKey: new PublicKey(signerPk),
          signMessage: async () => new Uint8Array(64),
        },
        ...snaps,
      });
      expect(res.ok).toBe(true);
      return keyCount;
    };

    // Eligible aborted Spot auction by creator -> 6 base + 2 token reclaim + 2 POL sweep = 10 keys
    expect(await runClaim({})).toBe(10);
    // Already reclaimed (totalSupplyLots == 0) -> omits token reclaim, keeps POL sweep = 8 keys
    expect(await runClaim({ totalSupplyLots: "0" })).toBe(8);
    // Non-zero allocatedSupplyLots -> omits token reclaim, keeps POL sweep = 8 keys
    expect(await runClaim({ allocatedSupplyLots: "500" })).toBe(8);
    // Non-Spot targetKind (Perp = 1) without explicit receiptMint -> omits token reclaim = 8 keys
    expect(await runClaim({ targetKind: 1 })).toBe(8);
    // Non-creator caller sweeping POL -> omits token reclaim, keeps POL sweep = 8 keys
    expect(await runClaim({}, DUMMY_PK_B.toBase58())).toBe(8);
  });

  test("[Round-2 Fix 3 · CR P2-3 / Adv P1-2] Exact on-chain flat IV catalyst & stress add-ons across all 4 tranches", async () => {
    const snapFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          vaults: [
            { kind: TRANCHE_SITG, realizedEquityMicro: "5000000000000" },
            { kind: TRANCHE_MTAIL, realizedEquityMicro: "5000000000000" },
            { kind: TRANCHE_MLP, realizedEquityMicro: "10000000000000" },
            { kind: TRANCHE_MUSD_SENIOR, realizedEquityMicro: "20000000000000" },
          ],
          tickets: [],
          clusters: [],
          riskLedgers: [],
        }),
        { status: 200 }
      );
    const snap = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: snapFetch });
    const byKind = (k: number) => snap.vaults.find((v) => v.kind === k)!;
    expect(byKind(TRANCHE_SITG).ivCatalystAddonBps).toBe(0);
    expect(byKind(TRANCHE_SITG).stressAddonBps).toBe(0);
    expect(byKind(TRANCHE_MTAIL).ivCatalystAddonBps).toBe(1_500);
    expect(byKind(TRANCHE_MTAIL).stressAddonBps).toBe(1_500);
    expect(byKind(TRANCHE_MLP).ivCatalystAddonBps).toBe(1_000);
    expect(byKind(TRANCHE_MLP).stressAddonBps).toBe(1_000);
    expect(byKind(TRANCHE_MUSD_SENIOR).ivCatalystAddonBps).toBe(200);
    expect(byKind(TRANCHE_MUSD_SENIOR).stressAddonBps).toBe(0);

    // Flat step add-on: IV=12_500 and IV=24_000 produce the EXACT same ivPenaltyBps (no linear ramp!)
    const baseTail = {
      ...createInitialSafetyVaultFixtures().vaults[2]!,
      baseExitFeeBps: 100,
      lockedExposureMicro: "0",
      queuedSharesTotal: "0",
      inStressMode: true,
    };
    const lowSpike = computeInstantExitHaircutBps({ ...baseTail, endogenousGroupIvBps: 12_500 });
    const highSpike = computeInstantExitHaircutBps({ ...baseTail, endogenousGroupIvBps: 24_000 });
    expect(lowSpike.haircutBps).toBe(100 + 1_500 + 1_500);
    expect(highSpike.haircutBps).toBe(lowSpike.haircutBps);

    // mUSD-Senior: +200 IV catalyst, 0 stress add-on
    const baseSenior = {
      ...createInitialSafetyVaultFixtures().vaults[0]!,
      baseExitFeeBps: 10,
      lockedExposureMicro: "0",
      queuedSharesTotal: "0",
      inStressMode: true,
      endogenousGroupIvBps: 15_000,
    };
    expect(computeInstantExitHaircutBps(baseSenior).haircutBps).toBe(10 + 200 + 0);
  });

  test("[Round-2 Fix 4 · Adv P1-3] Expired or mismatched rfqQuote falls back cleanly to OP-AMM on 0x82", () => {
    const seriesPdaStr = deriveStructuredSeriesPda(1).address.toBase58();
    const nowMs = Date.now();
    const makeRfq = (overrides: Partial<Parameters<typeof buildMintStructuredNoteIxs>[0]["rfqQuote"] & object> = {}) => ({
      makerPubkey: DUMMY_PK_B.toBase58(),
      seriesPubkey: seriesPdaStr,
      side: 0 as const,
      shares: "1000000",
      quoteSpreadMicro: "15000",
      opAmmSpreadMicro: "20000",
      legByLegSpreadMicro: "40000",
      winningSpreadMicro: "15000",
      savingsMicro: "25000",
      savingsPct: 62,
      winningSource: "MAKER_RFQ" as const,
      expiryTsS: Math.floor((nowMs + 30_000) / 1000),
      nonce: "42",
      messageHex: "aa",
      signatureHex: "bb",
      ed25519VerifyIx: {
        programId: "Ed25519SigVerify111111111111111111111111111",
        keys: [],
        dataBase64: "AA==",
      },
      expiresAtMs: nowMs + 30_000,
      source: "gateway" as const,
      ...overrides,
    });
    const lazerVerifyIx = {
      programId: "Ed25519SigVerify111111111111111111111111111",
      keys: [],
      dataBase64: "AQ==",
    };

    const validRfq = makeRfq();
    expect(isUsableMakerRfqQuote(validRfq, seriesPdaStr, "1000000", nowMs)).toBe(true);
    const validIxs = buildMintStructuredNoteIxs({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      sharesToMint: 1_000_000n,
      maxTotalDebitMicro: 1_100_000n,
      lazerVerifyIx,
      rfqQuote: validRfq,
    });
    expect(validIxs.length).toBe(3); // Lazer + RFQ Ed25519 + 0x82
    expect(validIxs[2]!.data[18]).toBe(1); // rfqIxIdx
    expect(validIxs[2]!.data[19]).toBe(1); // useRfq = 1

    // Expired (within 2s buffer), wrong shares, and wrong seriesPubkey MUST all fall back to OP-AMM
    for (const badRfq of [
      makeRfq({ expiresAtMs: nowMs + 500 }),
      makeRfq({ shares: "999999" }),
      makeRfq({ seriesPubkey: DUMMY_PK_B.toBase58() }),
      makeRfq({ winningSource: "OP_AMM" }),
    ]) {
      expect(isUsableMakerRfqQuote(badRfq, seriesPdaStr, "1000000", nowMs)).toBe(false);
      const fallbackIxs = buildMintStructuredNoteIxs({
        user: DUMMY_PK_A,
        seriesId: 1,
        usdcMint: DUMMY_PK_C,
        insuranceVault: DUMMY_PK_D,
        sharesToMint: 1_000_000n,
        maxTotalDebitMicro: 1_100_000n,
        lazerVerifyIx,
        rfqQuote: badRfq,
      });
      expect(fallbackIxs.length).toBe(2); // Lazer + 0x82 only (NO RFQ Ed25519 ix!)
      expect(fallbackIxs[1]!.data[18]).toBe(0xff);
      expect(fallbackIxs[1]!.data[19]).toBe(0);
    }

    // Verify StructuredPage clears stale quote immediately & cleans up auto-refresh timer
    const pageSrc = readFileSync(resolve(TERMINAL_SRC, "components/structured/StructuredPage.tsx"), "utf8");
    expect(pageSrc).toContain("setRfqQuote(null);");
    expect(pageSrc).toContain("clearTimeout(refreshTimer)");
  });

  test("[Round-2 Fix 5 · Adv P1-4] Fair-Genesis reveal salt staging never overwrites confirmed (auctionId, bidSeq) salt", () => {
    const memStorage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStorage.set(k, v);
        },
        removeItem: (k: string) => {
          memStorage.delete(k);
        },
      },
    };
    try {
      const salt1 = "11".repeat(32);
      const salt2 = "22".repeat(32);
      persistGenesisPreimage({
        auctionId: 101,
        bidSeq: 4,
        maxPriceMicro: "1250000",
        escrowMicro: "500000000",
        saltHex: salt1,
        createdAtMs: 1_000,
      });
      // Staging a new attempt (e.g. before wallet popup / rejected tx) MUST NOT touch confirmed key!
      stagePendingGenesisPreimage({
        auctionId: 101,
        bidSeq: 4,
        maxPriceMicro: "1250000",
        escrowMicro: "500000000",
        saltHex: salt2,
        createdAtMs: 2_000,
      });
      const confirmedBefore = loadStoredGenesisPreimages();
      expect(confirmedBefore.length).toBe(1);
      expect(confirmedBefore[0]!.saltHex).toBe(salt1);
      expect(loadPendingGenesisPreimages()[0]!.saltHex).toBe(salt2);
      expect(memStorage.has(GENESIS_PREIMAGE_STORAGE_KEY)).toBe(true);
      expect(memStorage.has(GENESIS_PENDING_PREIMAGE_STORAGE_KEY)).toBe(true);

      // Even if a colliding bidSeq is later confirmed, prior salt1 is ARCHIVED (never deleted!)
      const afterPromote = persistGenesisPreimage({
        auctionId: 101,
        bidSeq: 4,
        maxPriceMicro: "1250000",
        escrowMicro: "500000000",
        saltHex: salt2,
        createdAtMs: 3_000,
      });
      expect(afterPromote.length).toBe(2);
      expect(afterPromote[0]!.saltHex).toBe(salt2);
      expect(afterPromote[0]!.status).toBe("confirmed");
      expect(afterPromote[1]!.saltHex).toBe(salt1);
      expect(afterPromote[1]!.status).toBe("archived");
      expect(loadPendingGenesisPreimages().length).toBe(0);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = prevWindow;
      }
    }
  });

  test("[Round-2 Fix 6 · For P1-3] 1:1 Rust templates.rs payoff parity across templates 2, 4, 5, 6, 10, 11, 13", () => {
    const allSeries = createInitialStructuredSeries();
    const deposit = 10_000;

    // Template 2 (SOL Covered Call): PAR * min(S_T, K) / S_0 (no phantom extra coupon!)
    const cc = allSeries.find((s) => s.templateKind === TEMPLATE_SOL_COVERED_CALL)!;
    const ccSpotRef = Number(cc.spotRefMicro) / 1_000_000;
    const ccStrike = Number(cc.strikePriceMicro) / 1_000_000;
    expect(evalStructuredPayoutUsd(cc, deposit, ccStrike + 50)).toBeCloseTo(
      deposit * (ccStrike / ccSpotRef),
      2
    );
    expect(evalStructuredPayoutUsd(cc, deposit, 120)).toBeCloseTo(deposit * (120 / ccSpotRef), 2);

    // Template 4 (Reverse Convertible): honors barrierKi / knockInTriggered gate
    const rc = allSeries.find((s) => s.templateKind === TEMPLATE_REVERSE_CONVERTIBLE)!;
    const rcWithKi = { ...rc, strikePriceMicro: "170000000", barrierKiMicro: "130000000", knockInTriggered: false };
    const rcCoupon = rcWithKi.couponBps / 10_000;
    // Between KI ($130) and Strike ($170) without knock-in -> full par + coupon!
    expect(evalStructuredPayoutUsd(rcWithKi, deposit, 150)).toBeCloseTo(deposit * (1 + rcCoupon), 2);
    // Same spot ($150) WITH knockInTriggered === true -> put assigned at S/K + coupon!
    expect(evalStructuredPayoutUsd({ ...rcWithKi, knockInTriggered: true }, deposit, 150)).toBeCloseTo(
      deposit * (150 / 170 + rcCoupon),
      2
    );
    // Below KI ($120) -> put assigned at S/K + coupon!
    expect(evalStructuredPayoutUsd(rcWithKi, deposit, 120)).toBeCloseTo(
      deposit * (120 / 170 + rcCoupon),
      2
    );

    // Template 5 (PPN): legs[1..2] strikes ($180..$230) and |legs[1].qtyPerShareE6|/1e6 (0.005555)
    const ppn = allSeries.find((s) => s.templateKind === TEMPLATE_PPN)!;
    expect(evalStructuredPayoutUsd(ppn, deposit, 250)).toBeCloseTo(
      deposit * (1 + 0.005555 * (230 - 180)),
      2
    );
    expect(evalStructuredPayoutUsd(ppn, deposit, 150)).toBeCloseTo(deposit, 2);

    // Template 6 (DCI): Buy-Low Put vs Sell-High Call
    const dciPut = allSeries.find((s) => s.templateKind === TEMPLATE_DCI)!;
    const dciCoupon = dciPut.couponBps / 10_000;
    expect(evalStructuredPayoutUsd(dciPut, deposit, 180)).toBeCloseTo(deposit * (1 + dciCoupon), 2);
    expect(evalStructuredPayoutUsd(dciPut, deposit, 130)).toBeCloseTo(
      deposit * (130 / 162 + dciCoupon),
      2
    );
    const dciCall = {
      ...dciPut,
      strikePriceMicro: "200000000",
      legs: [dciPut.legs[0]!, { ...dciPut.legs[1]!, flags: 0, isPut: false }],
    };
    const dciSpotRef = Number(dciCall.spotRefMicro) / 1_000_000;
    expect(evalStructuredPayoutUsd(dciCall, deposit, 230)).toBeCloseTo(
      deposit * (200 / dciSpotRef + dciCoupon),
      2
    );
    expect(evalStructuredPayoutUsd(dciCall, deposit, 150)).toBeCloseTo(
      deposit * (150 / dciSpotRef + dciCoupon),
      2
    );

    // Template 10 (ETN): unfloored (S/S0)^2 when legs[1].marketId === 9, linear S/S0 otherwise
    const etnQuad = allSeries.find((s) => s.templateKind === TEMPLATE_ETN)!;
    const etnSpotRef = Number(etnQuad.spotRefMicro) / 1_000_000;
    expect(etnQuad.legs[1]!.marketId).toBe(9);
    // Deep crash (0.1x) -> 0.01x (NO artificial 0.08 floor!)
    expect(evalStructuredPayoutUsd(etnQuad, deposit, etnSpotRef * 0.1)).toBeCloseTo(deposit * 0.01, 2);
    const etnLinear = { ...etnQuad, legs: [etnQuad.legs[0]!, { ...etnQuad.legs[1]!, marketId: 10 }] };
    expect(evalStructuredPayoutUsd(etnLinear, deposit, etnSpotRef * 2.0)).toBeCloseTo(deposit * 2.0, 2);

    // Template 11 (Range Accrual): exact PAR outside corridor (no phantom baseFloor), PAR*(1+couponFrac) inside
    const rangeAcc = allSeries.find((s) => s.templateKind === TEMPLATE_RANGE_ACCRUAL)!;
    expect(evalStructuredPayoutUsd(rangeAcc, deposit, 120)).toBeCloseTo(deposit, 2);
    expect(evalStructuredPayoutUsd(rangeAcc, deposit, 250)).toBeCloseTo(deposit, 2);
    expect(evalStructuredPayoutUsd(rangeAcc, deposit, 180)).toBeCloseTo(
      deposit * (1 + rangeAcc.couponBps / 10_000),
      2
    );

    // Template 13 (Delta-Neutral Iron Condor): legs[2..3] Call wing & legs[4..5] Put wing
    const condor = allSeries.find((s) => s.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD)!;
    expect(condor.legs[2]!.isPut).toBe(false);
    expect(condor.legs[3]!.isPut).toBe(false);
    expect(condor.legs[4]!.isPut).toBe(true);
    expect(condor.legs[5]!.isPut).toBe(true);
    const condorCoupon = condor.couponBps / 10_000;
    // Inside [152, 205]: zero wing loss
    expect(evalStructuredPayoutUsd(condor, deposit, 180)).toBeCloseTo(deposit * (1 + condorCoupon), 2);
    // Above long call $225: bounded upper wing loss = 0.002802 * (225 - 205)
    expect(evalStructuredPayoutUsd(condor, deposit, 250)).toBeCloseTo(
      deposit * (1 + condorCoupon - 0.002802 * 20),
      2
    );
    // Below long put $130: bounded lower wing loss = 0.002802 * (152 - 130)
    expect(evalStructuredPayoutUsd(condor, deposit, 100)).toBeCloseTo(
      deposit * (1 + condorCoupon - 0.002802 * 22),
      2
    );
  });

  test("[Round-2 Fix 7 · For P2-2 / P2-3 / Adv P2-5] Anomaly cooldown expiry + cluster bit 2 halt & seniorClobCashRatioBps separation", async () => {
    const baseLedger = createInitialSafetyVaultFixtures().riskLedgers[0]!;
    const baseCluster = createInitialSafetyVaultFixtures().clusters[0]!;
    const nowSec = 1_765_000_000;

    // Expired ledger cooldown -> NOT active
    expect(
      isAnyAnomalyCooldownActive(
        "normal",
        [{ ...baseLedger, inAnomalyCooldown: true, anomalyCooldownUntilTsS: nowSec - 10 }],
        [{ ...baseCluster, flags: 0 }],
        nowSec
      )
    ).toBe(false);
    // Active ledger cooldown -> active
    expect(
      isAnyAnomalyCooldownActive(
        "normal",
        [{ ...baseLedger, inAnomalyCooldown: true, anomalyCooldownUntilTsS: nowSec + 300 }],
        [{ ...baseCluster, flags: 0 }],
        nowSec
      )
    ).toBe(true);
    // Cluster bit 0 (frozen = 1) alone does NOT trigger anomaly halt
    expect(
      isAnyAnomalyCooldownActive("normal", [baseLedger], [{ ...baseCluster, flags: 1 }], nowSec)
    ).toBe(false);
    // Cluster bit 1 (CLUSTER_FLAG_ANOMALY_HALT = 2) DOES trigger anomaly halt
    expect(CLUSTER_FLAG_ANOMALY_HALT).toBe(2);
    expect(
      isAnyAnomalyCooldownActive(
        "normal",
        [baseLedger],
        [{ ...baseCluster, flags: CLUSTER_FLAG_ANOMALY_HALT }],
        nowSec
      )
    ).toBe(true);

    // seniorClobCashRatioBps (mlpClobCash / seniorLoan) strictly separated from mlpClobCashToEquityBps (mlpClobCash / mlpEquity)
    const sepFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          vaults: [
            { kind: TRANCHE_MUSD_SENIOR, realizedEquityMicro: "20000000000000", seniorLoanToMlpMicro: "2000000000000" },
            { kind: TRANCHE_MLP, realizedEquityMicro: "10000000000000", instantCancelableClobCashMicro: "7500000000000", seniorLoanToMlpMicro: "0" },
          ],
          tickets: [],
          clusters: [],
          riskLedgers: [],
        }),
        { status: 200 }
      );
    const snap = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: sepFetch });
    const mlp = snap.vaults.find((v) => v.kind === TRANCHE_MLP)!;
    expect(mlp.mlpClobCashToEquityBps).toBe(7_500); // 7.5M / 10M = 75%
    expect(mlp.seniorClobCashRatioBps).toBe(37_500); // 7.5M / 2M = 375%
    expect(mlp.seniorLoanToClobCashBps).toBe(2_666); // floor(2M * 10_000 / 7.5M) = 2666 bps
  });

  test("[Round-2 Fix 8 · Adv P2-6 / P2-7] Multi-group active pool selection & 0x4B non-SOL structured oracle market", async () => {
    // 1. Multi-group pool selection skips paused pool and rejects when no active matching-group pool exists
    const snaps = makeMockSnapshots();
    snaps.structured.series[0] = { ...snaps.structured.series[0]!, riskGroupId: 1 };
    const pausedGroup1 = { ...snaps.structured.pools[0]!, poolId: 11, riskGroupId: 1, isPaused: true };
    const activeGroup1 = { ...snaps.structured.pools[0]!, poolId: 12, riskGroupId: 1, isPaused: false };
    const activeGroup2 = { ...snaps.structured.pools[0]!, poolId: 13, riskGroupId: 2, isPaused: false };

    let chosenPoolPk = "";
    const poolFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        chosenPoolPk = body.instructions[1]!.accounts[8]!.pubkey;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 41 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    // Skips paused poolId=11 and wrong-group poolId=13, picks active poolId=12
    snaps.structured.pools = [pausedGroup1, activeGroup2, activeGroup1];
    const okPoolRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000", maxTotalDebitMicro: "1050000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: poolFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(okPoolRes.ok).toBe(true);
    expect(chosenPoolPk).toBe(deriveOpAmmPoolPda(12).address.toBase58());

    // Only paused/wrong-group pools -> fails cleanly with actionable error
    snaps.structured.pools = [pausedGroup1, activeGroup2];
    const failPoolRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000", maxTotalDebitMicro: "1050000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: poolFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(failPoolRes.ok).toBe(false);
    expect(failPoolRes.errorMsg).toContain("riskGroupId=1");

    // 2. 0x4B appends matching active linear perp oracle market for BTC structured note even with 0 open perp positions
    const btcSeries = {
      ...snaps.structured.series[0]!,
      seriesId: 99,
      pubkey: DUMMY_PK_D.toBase58(),
      receiptMint: DUMMY_PK_C.toBase58(),
      pythLazerFeedId: 1, // BTC feed
      riskGroupId: 1,
    };
    snaps.structured.series = [btcSeries];
    const btcOracleMarketPk = new PublicKey("SysvarC1ock11111111111111111111111111111111").toBase58();
    let pledgeAccounts: Array<{ pubkey: string }> = [];
    const oracleFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/margin/")) {
        return new Response(JSON.stringify({ perpPositions: [], outcomePositions: [] }), { status: 200 });
      }
      if (url.endsWith("/api/markets")) {
        return new Response(
          JSON.stringify([
            { marketId: 1, marketPubkey: DUMMY_PK_B.toBase58(), pythLazerFeedId: 6, riskGroupId: 0, instrumentKind: 0, marketStatus: 1 },
            { marketId: 2, marketPubkey: btcOracleMarketPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1 },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        pledgeAccounts = body.instructions[0]!.accounts;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 42 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const btcPledgeRes = await executeStage3ActionViaGateway({
      req: {
        kind: "pledgeCollateralExt",
        subaccountId: 0,
        sourceKind: 2,
        seriesId: 99,
        receiptMint: DUMMY_PK_C.toBase58(),
        sourceStatePubkey: DUMMY_PK_D.toBase58(),
        amountRaw: "1000000",
      },
      opcodeHex: "0x4B",
      baseUrl: "http://mock.local",
      fetchImpl: oracleFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(btcPledgeRes.ok).toBe(true);
    expect(pledgeAccounts.some((a) => a.pubkey === btcOracleMarketPk)).toBe(true);
  });
});

describe("Stage 4 Round-3 Final Polish: Protocol Parity & Safety Invariants", () => {
  test("[Round-3 Fix 1 · CR P2 / Adv P1-2 / For P1-1] 0x4B oracle selector strictly requires active canonical linear perp", async () => {
    const snaps = makeMockSnapshots();
    const btcSeries = {
      ...snaps.structured.series[0]!,
      seriesId: 199,
      pubkey: DUMMY_PK_D.toBase58(),
      receiptMint: DUMMY_PK_C.toBase58(),
      pythLazerFeedId: 1,
      riskGroupId: 1,
    };
    snaps.structured.series = [btcSeries];
    const initPk = new PublicKey("11111111111111111111111111111112").toBase58();
    const eqPk = new PublicKey("11111111111111111111111111111113").toBase58();
    const microPk = new PublicKey("11111111111111111111111111111114").toBase58();
    const highIdPk = new PublicKey("11111111111111111111111111111115").toBase58();
    const contingentPk = new PublicKey("11111111111111111111111111111116").toBase58();
    const communityPk = new PublicKey("11111111111111111111111111111117").toBase58();
    const canonicalPk = new PublicKey("SysvarC1ock11111111111111111111111111111111").toBase58();

    let pledgeAccounts: Array<{ pubkey: string }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/margin/")) {
        return new Response(JSON.stringify({ perpPositions: [], outcomePositions: [] }), { status: 200 });
      }
      if (url.endsWith("/api/markets")) {
        return new Response(
          JSON.stringify([
            // Must reject status=0 (INIT)
            { marketId: 10, marketPubkey: initPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 0 },
            // Must reject equation market
            { marketId: 11, marketPubkey: eqPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1, equation: { eqOp: 2 } },
            // Must reject micro-slab (isolated / graduated / modeFlags)
            { marketId: 12, marketPubkey: microPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1, microSlab: { isolated: true } },
            // Must reject marketId >= 0x8000
            { marketId: 0x8001, marketPubkey: highIdPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1 },
            // Must reject contingent perp
            { marketId: 13, marketPubkey: contingentPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1, isContingentPerp: true },
            // Must reject community market
            { marketId: 14, marketPubkey: communityPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1, isCommunity: true },
            // Only valid canonical active linear perp
            { marketId: 15, marketPubkey: canonicalPk, pythLazerFeedId: 1, riskGroupId: 1, instrumentKind: 0, marketStatus: 1 },
          ]),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        pledgeAccounts = body.instructions[0]!.accounts;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 51 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const res = await executeStage3ActionViaGateway({
      req: {
        kind: "pledgeCollateralExt",
        subaccountId: 0,
        sourceKind: 2,
        seriesId: 199,
        receiptMint: DUMMY_PK_C.toBase58(),
        sourceStatePubkey: DUMMY_PK_D.toBase58(),
        amountRaw: "1000000",
      },
      opcodeHex: "0x4B",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(res.ok).toBe(true);
    const pks = pledgeAccounts.map((a) => a.pubkey);
    expect(pks).toContain(canonicalPk);
    for (const rejectedPk of [initPk, eqPk, microPk, highIdPk, contingentPk, communityPk]) {
      expect(pks).not.toContain(rejectedPk);
    }
  });

  test("[Round-3 Fix 2 · For P1-2 / Adv P2-2] 0x82 & StructuredPage require funded (eMlpMicro > 0) riskGroupId pool", async () => {
    const snaps = makeMockSnapshots();
    snaps.structured.series[0] = { ...snaps.structured.series[0]!, riskGroupId: 2 };
    const unfundedGroup2 = { ...snaps.structured.pools[0]!, poolId: 21, riskGroupId: 2, isPaused: false, eMlpMicro: "0" };
    const fundedGroup2 = { ...snaps.structured.pools[0]!, poolId: 22, riskGroupId: 2, isPaused: false, eMlpMicro: "5000000000" };
    let chosenPoolPk = "";
    const poolFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string }> }>;
        };
        chosenPoolPk = body.instructions[1]!.accounts[8]!.pubkey;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 52 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    // Skips unfunded eMlpMicro === "0" poolId=21 and picks funded poolId=22
    snaps.structured.pools = [unfundedGroup2, fundedGroup2];
    const okRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000", maxTotalDebitMicro: "1050000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: poolFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(okRes.ok).toBe(true);
    expect(chosenPoolPk).toBe(deriveOpAmmPoolPda(22).address.toBase58());

    // Only unfunded pool in matching riskGroupId -> fails cleanly
    snaps.structured.pools = [unfundedGroup2];
    const failRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000", maxTotalDebitMicro: "1050000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: poolFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(failRes.ok).toBe(false);
    expect(failRes.errorMsg).toContain("riskGroupId=2");

    // Verify StructuredPage selects matching riskGroupId funded pool (never wrong-group pools[0])
    const pageSrc = readFileSync(resolve(TERMINAL_SRC, "components/structured/StructuredPage.tsx"), "utf8");
    expect(pageSrc).toContain("p.riskGroupId === activeSeries.riskGroupId");
    expect(pageSrc).not.toContain("const activePool = stage3.structured.pools[0]");
  });

  test("[Round-3 Fix 3 · Adv P1-1] Offline-sim RFQ quote is strictly blocked on real 0x82 & live gateway UI", async () => {
    const seriesPdaStr = deriveStructuredSeriesPda(1).address.toBase58();
    const nowMs = Date.now();
    const offlineSimRfq = {
      makerPubkey: DUMMY_PK_B.toBase58(),
      seriesPubkey: seriesPdaStr,
      side: 0 as const,
      shares: "1000000",
      quoteSpreadMicro: "15000",
      opAmmSpreadMicro: "20000",
      legByLegSpreadMicro: "40000",
      winningSpreadMicro: "15000",
      savingsMicro: "25000",
      savingsPct: 62,
      winningSource: "MAKER_RFQ" as const,
      expiryTsS: Math.floor((nowMs + 30_000) / 1000),
      nonce: "77",
      messageHex: "aa",
      signatureHex: "bb",
      ed25519VerifyIx: {
        programId: "Ed25519SigVerify111111111111111111111111111",
        keys: [],
        dataBase64: "AA==",
      },
      expiresAtMs: nowMs + 30_000,
      source: "offline-sim" as const,
    };
    const lazerVerifyIx = {
      programId: "Ed25519SigVerify111111111111111111111111111",
      keys: [],
      dataBase64: "AQ==",
    };

    // 1. buildMintStructuredNoteIxs MUST NEVER serialize offline-sim quote into real 0x82
    const ixs = buildMintStructuredNoteIxs({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      sharesToMint: 1_000_000n,
      maxTotalDebitMicro: 1_100_000n,
      lazerVerifyIx,
      rfqQuote: offlineSimRfq,
    });
    expect(ixs.length).toBe(2); // Lazer + 0x82 only, NO dummy RFQ Ed25519 ix
    expect(ixs[1]!.data[18]).toBe(0xff);
    expect(ixs[1]!.data[19]).toBe(0);

    // 2. isUsableMakerRfqQuote rejects offline-sim when isLiveGateway=true, accepts offline when false
    expect(isUsableMakerRfqQuote(offlineSimRfq, seriesPdaStr, "1000000", nowMs, true)).toBe(false);
    expect(isUsableMakerRfqQuote(offlineSimRfq, seriesPdaStr, "1000000", nowMs, false)).toBe(true);

    // 3. requestStage3RfqQuote returns OP_AMM winningSource when gateway is live and /api/rfq/quote fails
    resetStage3OfflineStore();
    const gwSeries = createInitialStructuredSeries();
    const gwFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/structured/series")) {
        return new Response(JSON.stringify({ series: gwSeries, pools: [], receipts: [] }), { status: 200 });
      }
      if (url.endsWith("/api/rfq/quote")) {
        return new Response("RFQ maker down", { status: 503 });
      }
      return new Response("{}", { status: 404 });
    };
    const liveSnap = await getStage3StructuredSnapshot({ baseUrl: "http://mock.local", fetchFn: gwFetch });
    expect(liveSnap.source).toBe("gateway");
    const fallbackQuote = await requestStage3RfqQuote(
      { seriesId: gwSeries[0]!.seriesId, seriesPubkey: gwSeries[0]!.pubkey, side: 0, shares: "1000000000" },
      { baseUrl: "http://mock.local", fetchFn: gwFetch }
    );
    expect(fallbackQuote.source).toBe("offline-sim");
    expect(fallbackQuote.winningSource).toBe("OP_AMM");
    expect(fallbackQuote.winningSpreadMicro).toBe(fallbackQuote.opAmmSpreadMicro);
    resetStage3OfflineStore();
  });

  test("[Round-3 Fix 4 · For P1-3] 0x83 OBSERVE_ACTION_MBASIS_BREAKER attaches payerAta whenever fundingAprBps > -375n", () => {
    // fundingAprBps = -374n (> -375n -> net positive JitoSOL basis carry) MUST attach seriesVault, crankUsdcAta, SPL_TOKEN_PROGRAM_ID
    const posCarryIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 1,
      action: 1,
      fundingAprBps: -374n,
      usdcMint: DUMMY_PK_C,
    });
    expect(posCarryIxs.length).toBe(1);
    expect(posCarryIxs[0]!.keys.length).toBe(7);

    // fundingAprBps = 0n (> -375n) MUST also attach crankUsdcAta
    const zeroFundIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 1,
      action: 1,
      fundingAprBps: 0n,
      usdcMint: DUMMY_PK_C,
    });
    expect(zeroFundIxs[0]!.keys.length).toBe(7);

    // fundingAprBps = -375n (<= -375n -> net carry <= 0) MUST NOT attach crankUsdcAta
    const boundaryIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 1,
      action: 1,
      fundingAprBps: -375n,
      usdcMint: DUMMY_PK_C,
    });
    expect(boundaryIxs[0]!.keys.length).toBe(4);

    // fundingAprBps = -500n (<= -375n) MUST NOT attach crankUsdcAta
    const negCarryIxs = buildObserveAutocallOrBreakerIxs({
      crank: DUMMY_PK_A,
      seriesId: 1,
      action: 1,
      fundingAprBps: -500n,
      usdcMint: DUMMY_PK_C,
    });
    expect(negCarryIxs[0]!.keys.length).toBe(4);
  });

  test("[Round-3 Fix 5 · Adv P1-3 / For P1-4] Pending preimages render, 0x90 unblocked for treasury/aborted, offline bidSeq 0-indexed & retry refresh", async () => {
    // 1. Pending preimage renders inside FairGenesisArena Sealed Bid Preimage Backup Receipt card
    const memStorage = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = {
      localStorage: {
        getItem: (k: string) => memStorage.get(k) ?? null,
        setItem: (k: string, v: string) => {
          memStorage.set(k, v);
        },
      },
    };
    try {
      const fixture = createInitialFairGenesisFixtures().auctions[0]!;
      stagePendingGenesisPreimage({
        auctionId: fixture.auctionId,
        bidSeq: 7,
        maxPriceMicro: "250000",
        escrowMicro: "500000000",
        saltHex: "ab".repeat(32),
        createdAtMs: 1_700_000_000_000,
      });
      const pendingHtml = renderToStaticMarkup(
        React.createElement(FairGenesisArena, {
          initialAuctions: [fixture],
          initialReceipts: [],
          xrayMode: true,
        })
      );
      expect(pendingHtml).toContain("(Pending)");
      expect(pendingHtml).toContain("Bid #7");
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }

    // 2. Unified 0x90 ClaimTeeBond eligibility when teeBondMicro === "0"
    const baseFixture = createInitialFairGenesisFixtures().auctions[0]!;
    const settledTreasuryOnly = {
      ...baseFixture,
      phase: 4 as const,
      teeBondMicro: "0",
      teeSlashed: 0,
      treasuryUsdcMicro: "45000000000",
    };
    const treasuryState = computeClaimable0x90State(settledTreasuryOnly);
    expect(treasuryState.canClaimBond).toBe(false);
    expect(treasuryState.canClaimTreasury).toBe(true);
    expect(treasuryState.hasClaimable0x90).toBe(true);
    const treasuryHtml = renderToStaticMarkup(
      React.createElement(FairGenesisArena, {
        initialAuctions: [settledTreasuryOnly],
        initialReceipts: [],
        xrayMode: true,
      })
    );
    expect(treasuryHtml).toContain("Claim Treasury (0x90)");
    expect(treasuryHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>Claim Treasury \(0x90\)/);

    const abortedSupplyReclaim = {
      ...baseFixture,
      phase: 5 as const,
      teeBondMicro: "0",
      teeSlashed: 1,
      treasuryUsdcMicro: "0",
      allocatedSupplyLots: "0",
      totalSupplyLots: "1000000000",
      polUsdcMicro: "0",
      totalEscrowedUsdcMicro: "500000000",
    };
    expect(computeClaimable0x90State(abortedSupplyReclaim).canReclaimAborted).toBe(true);
    expect(computeClaimable0x90State(abortedSupplyReclaim).hasClaimable0x90).toBe(true);

    const abortedPolOnlyNoEscrow = {
      ...abortedSupplyReclaim,
      totalSupplyLots: "0",
      polUsdcMicro: "250000000",
      totalEscrowedUsdcMicro: "0",
    };
    expect(computeClaimable0x90State(abortedPolOnlyNoEscrow).canReclaimAborted).toBe(true);

    const abortedPolWithEscrowBlocked = {
      ...abortedPolOnlyNoEscrow,
      totalEscrowedUsdcMicro: "1000000",
    };
    expect(computeClaimable0x90State(abortedPolWithEscrowBlocked).hasClaimable0x90).toBe(false);

    // 3. Offline-sim commitGenesisBid uses 0-indexed bidSeq === prevBidCount (targetAuction.bidCount - 1)
    resetStage3OfflineStore();
    const initialGenesis = await getStage3GenesisSnapshot({ preferOffline: true });
    const a0 = initialGenesis.auctions[0]!;
    const prevBidCount = a0.bidCount;
    const commitRes = await submitStage3Action(
      { kind: "commitGenesisBid", auctionId: a0.auctionId, amountRaw: "500000000" },
      { preferOffline: true }
    );
    expect(commitRes.ok).toBe(true);
    expect(commitRes.summary).toContain(`#${prevBidCount}`);
    const afterGenesis = await getStage3GenesisSnapshot({ preferOffline: true });
    expect(afterGenesis.auctions[0]!.bidCount).toBe(prevBidCount + 1);
    expect(afterGenesis.receipts[0]!.bidSeq).toBe(prevBidCount);

    // 4. Failed live commitGenesisBid refreshes /api/genesis/auctions for retry bidCount sync
    let genesisFetchCount = 0;
    const retryFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/genesis/auctions")) {
        genesisFetchCount += 1;
        return new Response(
          JSON.stringify({ auctions: createInitialGenesisAuctions(), receipts: [] }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(JSON.stringify({ error: "stale seq" }), { status: 500 });
      }
      return new Response("{}", { status: 404 });
    };
    await getStage3GenesisSnapshot({ baseUrl: "http://mock.local", fetchFn: retryFetch });
    const beforeFailFetches = genesisFetchCount;
    const failedCommit = await submitStage3Action(
      {
        kind: "commitGenesisBid",
        auctionId: 101,
        bidSeq: 0,
        amountRaw: "500000000",
        maxPriceMicro: "250000",
        saltHex: "11".repeat(32),
      },
      { baseUrl: "http://mock.local", fetchFn: retryFetch }
    );
    expect(failedCommit.ok).toBe(false);
    expect(genesisFetchCount).toBeGreaterThan(beforeFailFetches);
    resetStage3OfflineStore();

    // Verify FairGenesisArena refreshes fresh bidCount before 0x89 commit
    const arenaSrc = readFileSync(resolve(TERMINAL_SRC, "components/launch/FairGenesisArena.tsx"), "utf8");
    expect(arenaSrc).toContain("getStage3GenesisSnapshot");
  });

  test("[Round-3 Fix 6 · Adv P2-1 / For P2-5] Strict anomalyCooldownUntilTsS > 0, mLP 41_011 fixture, seniorLoan=0 -> 10_000 & exact quadratic exit haircut fallback", async () => {
    const fixtures = createInitialSafetyVaultFixtures();
    const baseLedger = fixtures.riskLedgers[0]!;
    const baseCluster = fixtures.clusters[0]!;
    const nowSec = 1_765_000_000;

    // Strict Rust parity: anomalyCooldownUntilTsS === 0 is NEVER active even if inAnomalyCooldown is true
    expect(
      isAnyAnomalyCooldownActive(
        "normal",
        [{ ...baseLedger, inAnomalyCooldown: true, anomalyCooldownUntilTsS: 0 }],
        [{ ...baseCluster, flags: 0 }],
        nowSec
      )
    ).toBe(false);

    // mLP fixture seniorClobCashRatioBps === 41_011 (7,587,000 / 1,850,000 * 10,000)
    const mlpFixture = fixtures.vaults.find((v) => v.trancheKind === TRANCHE_MLP)!;
    expect(mlpFixture.seniorClobCashRatioBps).toBe(41_011);

    // stage3Client: seniorLoan === 0 -> seniorClobCashRatioBps === 10_000; quadratic effectiveExitHaircutBps fallback
    const trancheFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          vaults: [
            { kind: TRANCHE_MUSD_SENIOR, realizedEquityMicro: "20000000000000", seniorLoanToMlpMicro: "0" },
            {
              kind: TRANCHE_MLP,
              realizedEquityMicro: "10000000000000",
              lockedExposureMicro: "9000000000000", // utilBps = 9_000 (kink 7_500 -> excess 1_500 / 2_500 = 0.6 -> 0.36 * 300 = 108)
              totalShares: "10000000000000",
              queuedSharesTotal: "5000000000000", // queueBps = 5_000 (kink 2_500 -> excess 2_500 / 7_500 = 1/3 -> 1/9 * 635 = 70)
              instantCancelableClobCashMicro: "7500000000000",
              seniorLoanToMlpMicro: "0",
              baseExitFeeBps: 10,
              utilKinkBps: 7_500,
              maxUtilHaircutBps: 300,
              queueKinkBps: 2_500,
              maxQueueHaircutBps: 635,
              ivCatalystAddonBps: 1_000,
              stressAddonBps: 1_000,
              endogenousGroupIvBps: 13_500, // > 12_000 -> +1_000
              inStressMode: true, // +1_000
            },
          ],
          tickets: [],
          clusters: [],
          riskLedgers: [],
        }),
        { status: 200 }
      );
    const snap = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: trancheFetch });
    const mlp = snap.vaults.find((v) => v.kind === TRANCHE_MLP)!;
    const senior = snap.vaults.find((v) => v.kind === TRANCHE_MUSD_SENIOR)!;
    expect(mlp.seniorClobCashRatioBps).toBe(10_000);
    expect(senior.seniorClobCashRatioBps).toBe(10_000);
    // Exact Rust formula: 10 + floor(1500^2 * 300 / 2500^2 = 108) + floor(2500^2 * 635 / 7500^2 = 70) + 1000 + 1000 = 2188
    expect(mlp.effectiveExitHaircutBps).toBe(2_188);
    resetStage3OfflineStore();
  });
});

describe("Phase 2 Terminal: Progressive TVL Caps, OP-AMM Cap Ext, DeFi Composability & Watcher Readiness", () => {
  test("buildSetTrancheTvlCapIx (0x35:5, ticketId=3n), 0x85 trailing opAmmPool, and 0x80/0x86 OpAmmPoolTvlCapExt match exact Rust ABI", async () => {
    // 1. 0x35:5 SetTrancheTvlCap (41 B exact, 3 accounts, ticket_id = 3n)
    const capMicro = 25_000_000_000_000n;
    const capIx = buildSetTrancheTvlCapIx({
      admin: DUMMY_PK_A,
      trancheKind: TRANCHE_MUSD_SENIOR,
      depositTvlCapMicro: capMicro,
    });
    expect(capIx.data.length).toBe(41);
    expect(capIx.data[0]).toBe(0x35);
    expect(capIx.data[1]).toBe(5);
    expect(capIx.data[2]).toBe(TRANCHE_MUSD_SENIOR);
    const expectedVault = deriveTrancheVaultPda(TRANCHE_MUSD_SENIOR);
    expect(capIx.data[3]).toBe(expectedVault.bump);
    const dvCap = new DataView(capIx.data.buffer, capIx.data.byteOffset, capIx.data.byteLength);
    expect(dvCap.getBigUint64(9, true)).toBe(capMicro);
    expect(dvCap.getBigUint64(17, true)).toBe(TRANCHE_ADMIN_SET_TVL_CAP);
    expect(capIx.keys.length).toBe(3);
    expect(capIx.keys[0]!.isWritable).toBe(false);
    expect(capIx.keys[1]!.isSigner).toBe(true);
    expect(capIx.keys[1]!.isWritable).toBe(false);
    expect(capIx.keys[2]!.pubkey.equals(expectedVault.address)).toBe(true);
    expect(capIx.keys[2]!.isWritable).toBe(true);

    // 2. encodeOpAmmPoolTvlCapExt + 0x80 InitOpAmmPool (129 B vs 137 B) + 0x86 UpdateOpAmmPool (129 / 137 / 145 B)
    const ext8 = encodeOpAmmPoolTvlCapExt(20_000_000_000_000n);
    expect(ext8.length).toBe(8);
    expect(new DataView(ext8.buffer).getBigUint64(0, true)).toBe(20_000_000_000_000n);

    const ext16 = encodeOpAmmPoolTvlCapExt(20_000_000_000_000n, 12_840_000_000_000n);
    expect(ext16.length).toBe(16);
    expect(new DataView(ext16.buffer).getBigUint64(0, true)).toBe(20_000_000_000_000n);
    expect(new DataView(ext16.buffer).getBigUint64(8, true)).toBe(12_840_000_000_000n);

    const initPoolWithCap = buildInitOpAmmPoolIx({
      admin: DUMMY_PK_A,
      poolId: 1,
      riskGroupId: 0,
      minDigitalCliffTauMin: 30,
      eMlpMicro: 14_850_000_000_000n,
      sviAQ64: 1000n,
      sviBQ64: 2000n,
      sviRhoQ64: -500n,
      sviMQ64: 0n,
      sviSigmaQ64: 1500n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
      maxPoolTvlCapMicro: 20_000_000_000_000n,
    });
    expect(initPoolWithCap.data.length).toBe(137);
    expect(
      new DataView(
        initPoolWithCap.data.buffer,
        initPoolWithCap.data.byteOffset,
        initPoolWithCap.data.byteLength
      ).getBigUint64(129, true)
    ).toBe(20_000_000_000_000n);

    const baseUpdatePool = buildUpdateOpAmmPoolIx({
      authority: DUMMY_PK_A,
      poolId: 1,
      sviAQ64: 1000n,
      sviBQ64: 2000n,
      sviRhoQ64: -500n,
      sviMQ64: 0n,
      sviSigmaQ64: 1500n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
      eMlpMicro: 14_850_000_000_000n,
      isPaused: false,
      minDigitalCliffTauMin: 30,
    });
    expect(baseUpdatePool.data.length).toBe(129);

    const updatePoolWithCapAndSync = buildUpdateOpAmmPoolIx({
      authority: DUMMY_PK_A,
      poolId: 1,
      sviAQ64: 1000n,
      sviBQ64: 2000n,
      sviRhoQ64: -500n,
      sviMQ64: 0n,
      sviSigmaQ64: 1500n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
      eMlpMicro: 14_850_000_000_000n,
      isPaused: false,
      minDigitalCliffTauMin: 30,
      maxPoolTvlCapMicro: 25_000_000_000_000n,
      activeUnderwrittenPrincipalMicro: 10_000_000_000_000n,
    });
    expect(updatePoolWithCapAndSync.data.length).toBe(145);
    const dv86 = new DataView(
      updatePoolWithCapAndSync.data.buffer,
      updatePoolWithCapAndSync.data.byteOffset,
      updatePoolWithCapAndSync.data.byteLength
    );
    expect(dv86.getBigUint64(129, true)).toBe(25_000_000_000_000n);
    expect(dv86.getBigUint64(137, true)).toBe(10_000_000_000_000n);

    // 3. 0x85 RedeemStructuredNote optional trailing writable opAmmPool (backward-compatible)
    const poolPda = deriveOpAmmPoolPda(1).address;
    const redeemNoPool = buildRedeemStructuredNoteIx({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      shares: 500_000_000n,
      instantExit: true,
    });
    const redeemWithPool = buildRedeemStructuredNoteIx({
      user: DUMMY_PK_A,
      seriesId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      shares: 500_000_000n,
      instantExit: true,
      opAmmPool: poolPda,
    });
    expect(redeemNoPool.keys.length).toBe(13);
    expect(redeemWithPool.keys.length).toBe(14);
    expect(redeemWithPool.keys[13]!.pubkey.equals(poolPda)).toBe(true);
    expect(redeemWithPool.keys[13]!.isWritable).toBe(true);

    // 4. executeStage3ActionViaGateway redeemStructuredNote threads matching active opAmmPool PDA
    const snaps = makeMockSnapshots();
    snaps.structured.series[0] = { ...snaps.structured.series[0]!, riskGroupId: 2 };
    const postedBodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        postedBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true, signature: "sig85", slot: 120 }), {
          status: 200,
        });
      }
      return new Response("{}", { status: 404 });
    };
    const gwRes = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "100000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: mockFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(gwRes.ok).toBe(true);
    const sentIx = (
      postedBodies[0]!.instructions as Array<{
        accounts: Array<{ pubkey: string; isWritable: boolean }>;
      }>
    )[0]!;
    const expectedMatchedPool = deriveOpAmmPoolPda(7).address.toBase58();
    const trailingAcct = sentIx.accounts[sentIx.accounts.length - 1]!;
    expect(trailingAcct.pubkey).toBe(expectedMatchedPool);
    expect(trailingAcct.isWritable).toBe(true);
  });

  test("stage3Client normalizes progressive TVL caps, fetches Phase 2 status with graceful fallback, and enforces offline caps", async () => {
    resetStage3OfflineStore();
    const pools = createInitialOpAmmPools();
    expect(pools[0]!.maxPoolTvlCapMicro).toBe("20000000000000");
    expect(pools[0]!.activeUnderwrittenPrincipalMicro).toBe("12840000000000");

    const vaults = createInitialTrancheVaults();
    expect(vaults.find((v) => v.kind === TRANCHE_MUSD_SENIOR)!.depositTvlCapMicro).toBe("25000000000000");
    expect(vaults.find((v) => v.kind === TRANCHE_MLP)!.depositTvlCapMicro).toBe("15000000000000");
    expect(vaults.find((v) => v.kind === TRANCHE_MTAIL)!.depositTvlCapMicro).toBe("5000000000000");

    // Offline deposit rejected when exceeding progressive TVL cap (mUSD-Senior $24.8M + $500K > $25M cap)
    const capFail = await submitStage3Action(
      { kind: "depositTrancheVault", trancheKind: TRANCHE_MUSD_SENIOR, amountRaw: "500000000000" },
      { preferOffline: true }
    );
    expect(capFail.ok).toBe(false);
    expect(capFail.errorMsg).toContain("progressive TVL cap");

    // Offline redeemStructuredNote releases OP-AMM pool activeUnderwrittenPrincipalMicro headroom
    const beforePool = (await getStage3StructuredSnapshot({ preferOffline: true })).pools[0]!;
    const beforeActive = BigInt(beforePool.activeUnderwrittenPrincipalMicro ?? "0");
    const redeemRes = await submitStage3Action(
      { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "500000000", instantExit: true },
      { preferOffline: true }
    );
    expect(redeemRes.ok).toBe(true);
    const afterPool = (await getStage3StructuredSnapshot({ preferOffline: true })).pools[0]!;
    expect(BigInt(afterPool.activeUnderwrittenPrincipalMicro ?? "0")).toBeLessThan(beforeActive);

    // Gateway normalization for depositTvlCapMicro, maxPoolTvlCapMicro, activeUnderwrittenPrincipalMicro
    const normFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tranches")) {
        return new Response(
          JSON.stringify({
            vaults: [
              {
                kind: TRANCHE_MUSD_SENIOR,
                realizedEquityMicro: "12400000000000",
                depositTvlCapMicro: "25000000000000",
              },
            ],
            tickets: [],
            clusters: [],
            riskLedgers: [],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/structured/series")) {
        return new Response(
          JSON.stringify({
            pools: [
              {
                poolId: 1,
                riskGroupId: 0,
                eMlpMicro: "14850000000000",
                maxPoolTvlCapMicro: "20000000000000",
                activeUnderwrittenPrincipalMicro: "9500000000000",
              },
            ],
            series: [{ seriesId: 1, templateKind: 0, riskGroupId: 0, status: 1 }],
            receipts: [],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/protocol-config")) {
        return new Response(
          JSON.stringify({
            dollarFloatScaleEnabled: true,
            bamAce: {
              enabled: true,
              tierFlags: BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE,
              makerRebateBoostBps: 6,
              minTipLamportsK: 15,
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/defi/nav-feeds")) {
        return new Response(
          JSON.stringify({
            feeds: [
              {
                symbol: "mUSD-Senior",
                mint: DUMMY_PK_C.toBase58(),
                sourceState: DUMMY_PK_A.toBase58(),
                sourceKind: "tranche-vault",
                navPerShareMicro: "1042000",
                maxLtvBps: 8_500,
                protocols: ["Jupiter", "Kamino", "Marginfi"],
                classicSpl: true,
                stale: false,
                updatedTsS: 1_764_430_000,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/watcher/status")) {
        return new Response(
          JSON.stringify({
            active: true,
            monitoredAuctions: 6,
            pendingChallenges: 0,
            slashedBondsCount: 1,
            bountyShareBps: 5_000,
            lastCheckTsS: 1_764_430_000,
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const trSnap = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: normFetch });
    expect(trSnap.vaults[0]!.depositTvlCapMicro).toBe("25000000000000");

    const stSnap = await getStage3StructuredSnapshot({ baseUrl: "http://mock.local", fetchFn: normFetch });
    expect(stSnap.pools[0]!.maxPoolTvlCapMicro).toBe("20000000000000");
    expect(stSnap.pools[0]!.activeUnderwrittenPrincipalMicro).toBe("9500000000000");

    const liveP2 = await fetchProtocolPhase2Status({ baseUrl: "http://mock.local", fetchFn: normFetch });
    expect(liveP2.source).toBe("gateway");
    expect(liveP2.dollarFloatScaleEnabled).toBe(true);
    expect(liveP2.floatCeilingUsd).toBe("$4.295B");
    expect(liveP2.bamAce.makerRebateBoostBps).toBe(6);
    expect(liveP2.defiNavFeeds[0]!.maxLtvBps).toBe(8_500);
    expect(liveP2.watcher.monitoredAuctions).toBe(6);
    expect(liveP2.watcher.bountyShareBps).toBe(5_000);

    const offlineP2 = await fetchProtocolPhase2Status({ preferOffline: true });
    expect(offlineP2.source).toBe("offline-sim");
    expect(offlineP2.floatCeilingUsd).toBe("$4.295B");
    expect(offlineP2.defiNavFeeds.length).toBe(3);

    resetStage3OfflineStore();
  });

  test("EarnSpace, StructuredPage & ProofsSpace SSR surface Phase 2 TVL caps, DeFi composability, and watcher readiness with zero-slop isolation", () => {
    resetStage3OfflineStore();
    const noop = async () => {};

    // 1. EarnSpace SSR: Progressive TVL Cap meters ($12.40M / $25.00M cap · 49.6%) + Cap Reached warning + DeFi Composability strip
    const safetyFixtures = createInitialSafetyVaultFixtures();
    const earnHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: safetyFixtures.vaults,
        onProvidePmAmmLp: noop,
        onFundVault: noop,
      })
    );
    expect(earnHtml).toContain("Progressive TVL Cap");
    expect(earnHtml).toContain("$12.40M / $25.00M (49.6%)");
    expect(earnHtml).toContain("DeFi Composability Simulator");
    expect(earnHtml).toContain("mUSD-Senior 85%");
    expect(earnHtml).toContain("mBASIS-SOL 80%");
    expect(earnHtml).toContain("mLP 60%");
    expect(earnHtml).toContain("Jupiter 4-Surface Router");
    expect(earnHtml).toContain("Kamino / Marginfi Borrow Headroom");
    expect(earnHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // Verify cap-reached state switches CTA to Manage mUSD-Senior and flags Progressive TVL Cap in X-Ray
    const cappedVaults = safetyFixtures.vaults.map((v) =>
      v.trancheKind === TRANCHE_MUSD_SENIOR
        ? { ...v, realizedEquityMicro: "25000000000000", depositTvlCapMicro: "25000000000000" }
        : v
    );
    const cappedHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: cappedVaults,
        onProvidePmAmmLp: noop,
        onFundVault: noop,
      })
    );
    expect(cappedHtml).toContain("Manage mUSD-Senior");
    expect(cappedHtml).toContain("$25.00M / $25.00M (100.0%)");

    // 2. StructuredPage SSR: OP-AMM Pool TVL Cap headroom pill + Classic SPL DeFi eligibility for mBASIS-SOL & ETN
    const mbasisHtml = renderToStaticMarkup(
      React.createElement(StructuredPage, { slug: "mbasis-sol", xrayMode: true })
    );
    expect(mbasisHtml).toContain("Pool Cap: $12.84M / $20.00M ($7.16M headroom)");
    expect(mbasisHtml).toContain("mBASIS-SOL · 80% LTV");

    const etnHtml = renderToStaticMarkup(
      React.createElement(StructuredPage, { slug: "eq-sol2-etn", xrayMode: true })
    );
    expect(etnHtml).toContain("ETN Classic SPL Eligible");
    expect(etnHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // 3. ProofsSpace SSR: Phase 2 scale, DeFi adapters & Automated Security Monitor (Simple hides TEE & 0x, Desk shows TEE watcher, X-Ray discloses 0x8C/0x35:5/0x04)
    const proofsSimpleHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
      })
    );
    expect(proofsSimpleHtml).toContain("Phase 2 scale, DeFi adapters &amp; Automated Security Monitor");
    const phase2SimpleSlice = proofsSimpleHtml.slice(
      proofsSimpleHtml.indexOf("Phase 2 scale, DeFi adapters")
    );
    expect(phase2SimpleSlice.match(/\b0x[0-9a-fA-F]{2,}\b/g)).toBeNull();
    expect(phase2SimpleSlice).not.toMatch(/\bTEE\b/);

    const proofsDeskHtml = renderToStaticMarkup(
      React.createElement(
        DepthRailProvider,
        { value: "desk" },
        React.createElement(ProofsSpace, {
          gatewayUrl: "http://mock.local",
          markets: [],
          xrayMode: false,
        })
      )
    );
    expect(proofsDeskHtml).toContain("Phase 2 scale, DeFi adapters &amp; TEE watcher");

    const proofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: true,
      })
    );
    expect(proofsHtml).toContain("Phase 2 scale, DeFi adapters &amp; TEE watcher (0x8C)");
    expect(proofsHtml).toContain("Progressive TVL Caps");
    expect(proofsHtml).toContain("0x35:5 / 0x80");
    expect(proofsHtml).toContain("$4.295B Dollar Float Scale");
    expect(proofsHtml).toContain("0x04:8");
    expect(proofsHtml).toContain("Jito BAM ACE Tiering");
    expect(proofsHtml).toContain("0x04:10");
    expect(proofsHtml).toContain("Classic SPL DeFi Adapters (Jupiter / Kamino / Marginfi)");
    expect(proofsHtml).toContain("Decentralized TEE-Slash Watcher (50% Bounty)");
    expect(proofsHtml).toContain("0x8C");
    expect(proofsHtml.replace(/Slot #[0-9,]+/g, "")).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    // 4. Entry shell bundle isolation: ProofsSpace, EarnSpace & StructuredPage remain strictly React.lazy
    const appRoutes = readFileSync(resolve(TERMINAL_SRC, "components/shell/AppRoutes.tsx"), "utf8");
    expect(appRoutes).toMatch(/lazy\(\(\)\s*=>\s*import\("\.\.\/spaces\/ProofsSpace"\)/);
    const entryFiles = [
      "main.tsx",
      "App.tsx",
      "components/shell/AppRoutes.tsx",
      "components/shell/AppModals.tsx",
      "components/shell/AppHeader.tsx",
      "components/shell/DocumentFooter.tsx",
    ];
    for (const rel of entryFiles) {
      const content = readFileSync(resolve(TERMINAL_SRC, rel), "utf8");
      expect(/from\s+["'][^"']*ProofsSpace["']/.test(content)).toBe(false);
    }
  });

  test("[Phase 2 Round-1 · CR P1-1 / Adv P1-5 / For P1-2 / CR P2-2] fetchProtocolPhase2Status hydrates live nested schemas & StructuredNoteTicket enforces OP-AMM pool cap", async () => {
    // 1. Real live indexer nested schemas for /api/protocol-config, /api/defi/nav-feeds, /api/watcher/status
    const liveNestedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/protocol-config")) {
        return new Response(
          JSON.stringify({
            isDollarFloatScale: false,
            floatScaleCapUsd: 42_949_672.95,
            bamAceConfig: {
              enabled: true,
              tierFlags: BAM_FLAG_ENABLED | BAM_FLAG_PRIORITY_REBATE,
              makerRebateBoostBps: 7,
              minTipLamportsK: 25,
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/defi/nav-feeds")) {
        return new Response(
          JSON.stringify({
            activeStructuredProgramId: DUMMY_PK_A.toBase58(),
            slot: 99_123,
            tsMs: 1_800_000_000_000,
            tranches: [
              {
                trancheKind: 0,
                kindName: "SITG",
                vaultPubkey: DUMMY_PK_A.toBase58(),
                receiptMint: DUMMY_PK_B.toBase58(),
                navPerShareMicro: "1000000",
                conservativeCollateralPriceMicro: "0",
                recommendedLtvBps: 0,
                kaminoLtvBps: 0,
                epochRotationPending: false,
                inStressMode: false,
              },
              {
                trancheKind: 1,
                kindName: "mTAIL",
                vaultPubkey: DUMMY_PK_B.toBase58(),
                receiptMint: DUMMY_PK_C.toBase58(),
                navPerShareMicro: "920000",
                conservativeCollateralPriceMicro: "0",
                recommendedLtvBps: 0,
                kaminoLtvBps: 0,
                epochRotationPending: true,
                inStressMode: false,
              },
              {
                trancheKind: 3,
                kindName: "mUSD-Senior",
                vaultPubkey: DUMMY_PK_C.toBase58(),
                receiptMint: DUMMY_PK_D.toBase58(),
                navPerShareMicro: "1060000",
                conservativeCollateralPriceMicro: "1050000",
                recommendedLtvBps: 9_000,
                kaminoLtvBps: 8_500,
                epochRotationPending: false,
                inStressMode: false,
              },
            ],
            structuredNotes: [
              {
                seriesId: "101",
                seriesPubkey: DUMMY_PK_A.toBase58(),
                receiptMint: DUMMY_PK_B.toBase58(),
                templateKind: 0,
                templateName: "mBASIS-SOL",
                navPerShareMicro: "1045000",
                conservativeCollateralPriceMicro: "1045000",
                recommendedLtvBps: 9_000,
                kaminoLtvBps: 8_000,
                circuitBreakerTripped: false,
              },
              {
                seriesId: "103",
                seriesPubkey: DUMMY_PK_D.toBase58(),
                receiptMint: DUMMY_PK_C.toBase58(),
                templateKind: 1,
                templateName: "SOL-AUTOCALL",
                navPerShareMicro: "980000",
                conservativeCollateralPriceMicro: "0",
                recommendedLtvBps: 0,
                kaminoLtvBps: 0,
                circuitBreakerTripped: true,
              },
            ],
            opAmmPools: [
              {
                poolId: 1,
                poolPubkey: DUMMY_PK_A.toBase58(),
                riskGroupId: 0,
                isPaused: false,
                maxPoolTvlCapMicro: "20000000000000",
                activeUnderwrittenPrincipalMicro: "12840000000000",
                tvlCapUtilizationBps: 6_420,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/watcher/status")) {
        return new Response(
          JSON.stringify({
            slot: 99_123,
            nowTsS: 1_800_000_555,
            tsMs: 1_800_000_555_000,
            healthy: false,
            actionRequiredCount: 6,
            genesis: {
              totalAuctions: 7,
              challengeWindowActiveCount: 2,
              teeSlashedCount: 3,
            },
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };

    const hydrated = await fetchProtocolPhase2Status({
      baseUrl: "http://mock.local",
      fetchFn: liveNestedFetch,
    });
    expect(hydrated.source).toBe("gateway");
    expect(hydrated.dollarFloatScaleEnabled).toBe(false);
    expect(hydrated.floatCeilingUsd).toBe("$42.95M");
    expect(hydrated.bamAce.enabled).toBe(true);
    expect(hydrated.bamAce.makerRebateBoostBps).toBe(7);
    expect(hydrated.bamAce.minTipLamportsK).toBe(25);

    // SITG excluded; 2 non-SITG tranches + 2 structured notes hydrated directly (never offline fixtures)
    expect(hydrated.defiNavFeeds.map((f) => f.symbol)).toEqual([
      "mTAIL",
      "mUSD-Senior",
      "mBASIS-SOL",
      "SOL-AUTOCALL",
    ]);
    const tailFeed = hydrated.defiNavFeeds[0]!;
    const seniorFeed = hydrated.defiNavFeeds[1]!;
    const mbasisFeed = hydrated.defiNavFeeds[2]!;
    const trippedFeed = hydrated.defiNavFeeds[3]!;

    expect(tailFeed.sourceKind).toBe("tranche-vault");
    expect(tailFeed.navPerShareMicro).toBe("0"); // preserves conservative fail-closed "0"
    expect(tailFeed.maxLtvBps).toBe(0);
    expect(tailFeed.stale).toBe(true);

    expect(seniorFeed.sourceKind).toBe("tranche-vault");
    expect(seniorFeed.mint).toBe(DUMMY_PK_D.toBase58());
    expect(seniorFeed.sourceState).toBe(DUMMY_PK_C.toBase58());
    expect(seniorFeed.navPerShareMicro).toBe("1050000");
    expect(seniorFeed.maxLtvBps).toBe(8_500);
    expect(seniorFeed.stale).toBe(false);

    expect(mbasisFeed.sourceKind).toBe("structured-series");
    expect(mbasisFeed.mint).toBe(DUMMY_PK_B.toBase58());
    expect(mbasisFeed.sourceState).toBe(DUMMY_PK_A.toBase58());
    expect(mbasisFeed.navPerShareMicro).toBe("1045000");
    expect(mbasisFeed.maxLtvBps).toBe(8_000);
    expect(mbasisFeed.stale).toBe(false);

    expect(trippedFeed.sourceKind).toBe("structured-series");
    expect(trippedFeed.navPerShareMicro).toBe("0");
    expect(trippedFeed.maxLtvBps).toBe(0);
    expect(trippedFeed.stale).toBe(true);

    // Live nested /api/watcher/status hydration (online & active, but unhealthy with 6 actions due)
    expect(hydrated.endpoints).toEqual({
      protocolConfigOk: true,
      defiNavFeedsOk: true,
      watcherStatusOk: true,
    });
    expect(hydrated.watcher.online).toBe(true);
    expect(hydrated.watcher.active).toBe(true);
    expect(hydrated.watcher.healthy).toBe(false);
    expect(hydrated.watcher.actionRequiredCount).toBe(6);
    expect(hydrated.watcher.monitoredAuctions).toBe(7); // from genesis.totalAuctions
    expect(hydrated.watcher.pendingChallenges).toBe(2); // from genesis.challengeWindowActiveCount
    expect(hydrated.watcher.slashedBondsCount).toBe(3); // from genesis.teeSlashedCount
    expect(hydrated.watcher.lastCheckTsS).toBe(1_800_000_555); // from nowTsS

    // 2. StructuredNoteTicket disables Mint (0x82) CTA & renders warning when pool cap reached or headroom exceeded
    const series = createInitialStructuredSeries()[0]!;
    const noopSubmit = async () => ({
      ok: true,
      opcodeHex: "0x82",
      signature: "sig",
      slot: 1,
      cuEstimate: 0,
      driftMicro: "0",
      source: "offline-sim" as const,
      summary: "ok",
    });

    const reachedHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series,
        receipt: null,
        usdcBalanceMicro: 100_000_000_000n,
        depositUsd: 10_000,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 20_000_000_000_000n,
          activeMicro: 20_000_000_000_000n,
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: noopSubmit,
      })
    );
    expect(reachedHtml).toContain("OP-AMM pool TVL cap reached");
    expect(reachedHtml).toMatch(/<button[^>]*class="btn btn-lg btn-noon structured-mint-cta"[^>]*disabled=""/);
    expect(reachedHtml).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);

    const exceedHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series,
        receipt: null,
        usdcBalanceMicro: 100_000_000_000n,
        depositUsd: 10_000,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 20_000_000_000_000n,
          activeMicro: 19_995_000_000_000n,
          headroomMicro: 5_000_000_000n, // $5,000 headroom < $10,000 deposit
          utilPct: 99.97,
          reached: false,
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: noopSubmit,
      })
    );
    expect(exceedHtml).toContain("Exceeds remaining OP-AMM pool cap headroom");
    expect(exceedHtml).toMatch(/<button[^>]*class="btn btn-lg btn-noon structured-mint-cta"[^>]*disabled=""/);

    const okHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series,
        receipt: null,
        usdcBalanceMicro: 100_000_000_000n,
        depositUsd: 2_000,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 20_000_000_000_000n,
          activeMicro: 19_995_000_000_000n,
          headroomMicro: 5_000_000_000n, // $5,000 headroom >= $2,000 deposit
          utilPct: 99.97,
          reached: false,
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: noopSubmit,
      })
    );
    expect(okHtml).not.toContain("Exceeds remaining OP-AMM pool cap headroom");
    expect(okHtml).not.toContain("OP-AMM pool TVL cap reached");
    expect(okHtml).not.toMatch(/<button[^>]*class="btn btn-lg btn-noon structured-mint-cta"[^>]*disabled=""/);
  });

  test("[Phase 2 Round-2 · For P1-1/P1-2/P2-1/P2-2/P2-3 · Adv P1-8/P1-9/P2-3] Bound pools, SeriesPoolBinding, 0x8D/0x86/0x8C, strict caps, owner isolation & live Proofs/Earn tones", async () => {
    resetStage3OfflineStore();

    // 1. [Adv P1-8] getStage3PledgeableAssets filters by ownerPubkey & never leaks cross-user receipts
    const baseSnaps = makeMockSnapshots();
    const multiOwnerStructured = {
      ...baseSnaps.structured,
      receipts: [
        {
          pubkey: DUMMY_PK_A.toBase58(),
          seriesPubkey: baseSnaps.structured.series[0]!.pubkey,
          seriesId: 1,
          owner: DUMMY_PK_A.toBase58(),
          sharesMinted: "500000000",
          sharesActive: "500000000",
          sharesPledgedMargin: "0",
          entryUsdcMicro: "500000000",
          entryNavMicro: "1000000",
          opammDiscountSavedMicro: "0",
          noticeShares: "0",
          noticeUnlockTsS: 0,
          mintedTsS: 1,
          couponsClaimedMicro: "0",
          redeemedUsdcMicro: "0",
          lastExecPriceMicro: "1000000",
          execSource: 0 as const,
          flags: 0,
        },
        {
          pubkey: DUMMY_PK_B.toBase58(),
          seriesPubkey: baseSnaps.structured.series[0]!.pubkey,
          seriesId: 1,
          owner: DUMMY_PK_B.toBase58(),
          sharesMinted: "999000000",
          sharesActive: "999000000",
          sharesPledgedMargin: "0",
          entryUsdcMicro: "999000000",
          entryNavMicro: "1000000",
          opammDiscountSavedMicro: "0",
          noticeShares: "0",
          noticeUnlockTsS: 0,
          mintedTsS: 1,
          couponsClaimedMicro: "0",
          redeemedUsdcMicro: "0",
          lastExecPriceMicro: "1000000",
          execSource: 0 as const,
          flags: 0,
        },
      ],
    };
    const ownerBAssets = getStage3PledgeableAssets(
      baseSnaps.tranches,
      multiOwnerStructured,
      DUMMY_PK_B.toBase58()
    );
    expect(ownerBAssets.find((a) => a.id === "series-1")!.balanceRaw).toBe("999000000");
    const unknownOwnerAssets = getStage3PledgeableAssets(
      baseSnaps.tranches,
      multiOwnerStructured,
      DUMMY_PK_C.toBase58()
    );
    expect(unknownOwnerAssets.find((a) => a.id === "series-1")!.balanceRaw).toBe("0");
    const noOwnerMultiAssets = getStage3PledgeableAssets(baseSnaps.tranches, multiOwnerStructured);
    expect(noOwnerMultiAssets.find((a) => a.id === "series-1")!.balanceRaw).toBe("0");

    // 2. [Adv P2-3] Malformed cap strings fail closed (capInvalid=true) instead of becoming "0" (uncapped)
    const malformedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/tranches")) {
        return new Response(
          JSON.stringify({
            vaults: [
              { kind: TRANCHE_MUSD_SENIOR, realizedEquityMicro: "1000000", depositTvlCapMicro: "NaN" },
            ],
            tickets: [],
            clusters: [],
            riskLedgers: [],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/structured/series")) {
        return new Response(
          JSON.stringify({
            pools: [
              {
                poolId: 3,
                riskGroupId: 0,
                eMlpMicro: "1000000000000",
                maxPoolTvlCapMicro: "bad",
                activeUnderwrittenPrincipalMicro: "100",
              },
            ],
            series: [
              {
                seriesId: 1,
                templateKind: 0,
                riskGroupId: 0,
                status: 1,
                earlyExitFeeBps: 10 | 0x8000 | 0x4000,
              },
            ],
            receipts: [
              {
                pubkey: DUMMY_PK_A.toBase58(),
                seriesId: 1,
                owner: DUMMY_PK_A.toBase58(),
                boundPoolFlags: 3,
                boundPoolId: 9,
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };
    const badTr = await getStage3TranchesSnapshot({ baseUrl: "http://mock.local", fetchFn: malformedFetch });
    expect(badTr.vaults[0]!.capInvalid).toBe(true);
    expect(badTr.vaults[0]!.depositTvlCapMicro).toBeUndefined();

    const badSt = await getStage3StructuredSnapshot({ baseUrl: "http://mock.local", fetchFn: malformedFetch });
    expect(badSt.pools[0]!.capInvalid).toBe(true);
    expect(badSt.pools[0]!.maxPoolTvlCapMicro).toBeUndefined();
    expect(badSt.series[0]!.earlyExitFeeBps).toBe(10);
    expect(badSt.series[0]!.seriesPoolBound).toBe(true);
    expect(badSt.series[0]!.seriesPoolCapTracked).toBe(true);
    expect(badSt.receipts[0]!.boundPoolFlags).toBe(3);
    expect(badSt.receipts[0]!.boundPoolId).toBe(9);

    // 3. [For P2-2 / Adv P1-9] Partial gateway failure NEVER merges green offline watcher/feeds into source="gateway"
    const partialFailFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/protocol-config")) {
        return new Response(JSON.stringify({ isDollarFloatScale: true }), { status: 200 });
      }
      return new Response("error", { status: 503 });
    };
    const partialStatus = await fetchProtocolPhase2Status({
      baseUrl: "http://mock.local",
      fetchFn: partialFailFetch,
    });
    expect(partialStatus.source).toBe("gateway");
    expect(partialStatus.endpoints).toEqual({
      protocolConfigOk: true,
      defiNavFeedsOk: false,
      watcherStatusOk: false,
    });
    expect(partialStatus.defiNavFeeds).toEqual([]);
    expect(partialStatus.watcher.online).toBe(false);
    expect(partialStatus.watcher.active).toBe(false);
    expect(partialStatus.watcher.healthy).toBe(false);

    // 4. [For P1-2, P2-1, P2-3] 0x8D callerUsdcAta, 0x86 globalConfig, 0x8C mode-1 guard
    const slashIx = buildRevealAndClearGenesisBatchIx({
      caller: DUMMY_PK_A,
      auctionId: 101,
      finalizeEpoch: 5,
      usdcMint: DUMMY_PK_C,
      callerUsdcAta: DUMMY_PK_D,
      items: [],
    });
    expect(slashIx.keys.length).toBe(6);
    expect(slashIx.keys[5]!.pubkey.equals(DUMMY_PK_D)).toBe(true);
    expect(slashIx.keys[5]!.isWritable).toBe(true);

    const updPoolIx = buildUpdateOpAmmPoolIx({
      authority: DUMMY_PK_A,
      poolId: 4,
      sviAQ64: 0n,
      sviBQ64: 0n,
      sviRhoQ64: 0n,
      sviMQ64: 0n,
      sviSigmaQ64: 0n,
      rfRateQ64: 0n,
      qYieldQ64: 0n,
      eMlpMicro: 1_000_000_000n,
      isPaused: false,
      minDigitalCliffTauMin: 30,
      globalConfig: DUMMY_PK_B,
    });
    expect(updPoolIx.keys.length).toBe(3);
    expect(updPoolIx.keys[2]!.pubkey.equals(DUMMY_PK_B)).toBe(true);
    expect(updPoolIx.keys[2]!.isWritable).toBe(false);

    const mode0ChallengeIx = buildChallengeTeeSettlementIx({
      challenger: DUMMY_PK_A,
      auctionId: 101,
      bidder: DUMMY_PK_B,
      bidSeq: 0,
      claimedBucketIdx: 0,
      mode: 0,
      claimedEscrowMicro: 1_000_000n,
      leafIndex: 0,
      usdcMint: DUMMY_PK_C,
      claimedBidSeq: 99, // MUST NOT append 68B Mode-1 tail when mode === 0!
    });
    expect(mode0ChallengeIx.data.length).toBe(25);

    const mode1ChallengeIx = buildChallengeTeeSettlementIx({
      challenger: DUMMY_PK_A,
      auctionId: 101,
      bidder: DUMMY_PK_B,
      bidSeq: 0,
      claimedBucketIdx: 0,
      mode: 1,
      claimedEscrowMicro: 1_000_000n,
      leafIndex: 0,
      usdcMint: DUMMY_PK_C,
      claimedBidSeq: 99,
    });
    expect(mode1ChallengeIx.data.length).toBe(25 + 68);

    // 5. [For P1-1 / CR P1-3 / Adv P1-8 / Adv P2-3] 0x82 headroom preference + SeriesPoolBinding & 0x85 bound paused pool + SeriesPoolBinding
    const txLog: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }>; dataBase64: string }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }>; dataBase64: string }>;
        };
        txLog.push(body.instructions[body.instructions.length - 1]!);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 77 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const snaps = makeMockSnapshots();
    const series1Pda = deriveStructuredSeriesPda(1).address;
    const expectedSpb = deriveSeriesPoolBindingPda(series1Pda).address.toBase58();
    snaps.structured.pools = [
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 11,
        riskGroupId: 0,
        isPaused: false,
        eMlpMicro: "10000000000000",
        maxPoolTvlCapMicro: "1000000000",
        activeUnderwrittenPrincipalMicro: "999999000", // only 1,000 micro headroom -> skip!
      },
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 12,
        riskGroupId: 0,
        isPaused: false,
        eMlpMicro: "10000000000000",
        maxPoolTvlCapMicro: "5000000000000",
        activeUnderwrittenPrincipalMicro: "1000000000", // ample headroom -> select pool 12!
      },
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 13,
        riskGroupId: 0,
        isPaused: true, // paused bound pool for signer receipt on 0x85!
        eMlpMicro: "10000000000000",
      },
    ];
    snaps.structured.series[0] = {
      ...snaps.structured.series[0]!,
      seriesId: 1,
      riskGroupId: 0,
      totalSharesMinted: "0",
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
    };
    snaps.structured.receipts = [
      {
        pubkey: DUMMY_PK_A.toBase58(),
        seriesPubkey: series1Pda.toBase58(),
        seriesId: 1,
        owner: DUMMY_PK_A.toBase58(),
        sharesMinted: "1000000",
        sharesActive: "1000000",
        sharesPledgedMargin: "0",
        entryUsdcMicro: "1000000",
        entryNavMicro: "1000000",
        opammDiscountSavedMicro: "0",
        noticeShares: "0",
        noticeUnlockTsS: 0,
        mintedTsS: 1,
        couponsClaimedMicro: "0",
        redeemedUsdcMicro: "0",
        lastExecPriceMicro: "1000000",
        execSource: 0,
        flags: 0,
        boundPoolFlags: 1,
        boundPoolId: 13,
      },
    ];

    // 0x82 picks pool 12 (with headroom) and appends writable SeriesPoolBinding at keys[17]
    const mintRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(mintRes.ok).toBe(true);
    const mintIx = txLog[0]!;
    expect(mintIx.accounts[8]!.pubkey).toBe(deriveOpAmmPoolPda(12).address.toBase58());
    expect(mintIx.accounts.length).toBe(18);
    expect(mintIx.accounts[17]!.pubkey).toBe(expectedSpb);
    expect(mintIx.accounts[17]!.isWritable).toBe(true);

    // 0x85 unconditionally routes to paused bound pool 13 + appends writable SeriesPoolBinding
    const redeemRes = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "500000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(redeemRes.ok).toBe(true);
    const redeemIx = txLog[1]!;
    expect(redeemIx.accounts[redeemIx.accounts.length - 2]!.pubkey).toBe(
      deriveOpAmmPoolPda(13).address.toBase58()
    );
    expect(redeemIx.accounts[redeemIx.accounts.length - 1]!.pubkey).toBe(expectedSpb);
    expect(redeemIx.accounts[redeemIx.accounts.length - 1]!.isWritable).toBe(true);

    // 0x8D TeeOfflineSlash (finalizeEpoch=5, items=[]) appends callerUsdcAta at keys[5]
    const offlineSlashRes = await executeStage3ActionViaGateway({
      req: { kind: "revealGenesisBid", auctionId: 101, finalizeEpoch: 5 },
      opcodeHex: "0x8D",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(offlineSlashRes.ok).toBe(true);
    expect(txLog[2]!.accounts.length).toBe(6);
    expect(txLog[2]!.accounts[5]!.isWritable).toBe(true);

    // 6. [Adv P1-8] StructuredNoteTicket disables CTA when poolUnavailableReason is set
    const pausedTicketHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series: createInitialStructuredSeries()[0]!,
        receipt: null,
        usdcBalanceMicro: 100_000_000_000n,
        depositUsd: 1_000,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 0n,
          activeMicro: 0n,
          headroomMicro: 0n,
          utilPct: 100,
          reached: true,
          poolUnavailableReason: "Pool paused",
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: async () => ({
          ok: true,
          opcodeHex: "0x82",
          signature: "sig",
          slot: 1,
          cuEstimate: 0,
          driftMicro: "0",
          source: "offline-sim",
          summary: "ok",
        }),
      })
    );
    expect(pausedTicketHtml).toContain("Pool paused");
    expect(pausedTicketHtml).toMatch(
      /<button[^>]*class="btn btn-lg btn-noon structured-mint-cta"[^>]*disabled=""/
    );

    // 7. [Adv P1-9] ProofsSpace computes readyPillarsCount dynamically across offline sim & gateway degraded/healthy states
    const simReadyProofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
      })
    );
    expect(simReadyProofsHtml).toContain("5 / 5 Pillars Ready (Sim)");

    const offlineProofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
        initialPhase2Status: {
          ...partialStatus,
          endpoints: { protocolConfigOk: false, defiNavFeedsOk: false, watcherStatusOk: false },
          defiNavFeeds: [],
          watcher: {
            ...partialStatus.watcher,
            online: false,
            healthy: false,
          },
        },
      })
    );
    expect(offlineProofsHtml).toContain("0 / 5 Pillars Ready");
    expect(offlineProofsHtml).toContain("chip chip-nadir num");
    expect(offlineProofsHtml).not.toContain("5 / 5 Pillars Ready");

    const degradedProofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
        initialPhase2Status: {
          ...partialStatus,
          endpoints: { protocolConfigOk: true, defiNavFeedsOk: true, watcherStatusOk: true },
          defiNavFeeds: [
            {
              symbol: "mBASIS-SOL",
              mint: DUMMY_PK_A.toBase58(),
              sourceState: DUMMY_PK_B.toBase58(),
              sourceKind: "structured-series",
              navPerShareMicro: "0",
              maxLtvBps: 0,
              protocols: ["Jupiter", "Kamino", "Marginfi"],
              classicSpl: true,
              stale: true,
              updatedTsS: 1_800_000_000,
            },
          ],
          watcher: {
            active: true,
            online: true,
            healthy: false,
            actionRequiredCount: 2,
            monitoredAuctions: 4,
            pendingChallenges: 0,
            slashedBondsCount: 0,
            bountyShareBps: 5_000,
            lastCheckTsS: 1_800_000_000,
          },
        },
      })
    );
    expect(degradedProofsHtml).toContain("3 / 5 Pillars Ready");
    expect(degradedProofsHtml).toContain("1 Stale");
    expect(degradedProofsHtml).toContain("Action Due");
    expect(degradedProofsHtml).toContain("tone-nadir");

    const healthyProofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
        initialPhase2Status: {
          ...partialStatus,
          endpoints: { protocolConfigOk: true, defiNavFeedsOk: true, watcherStatusOk: true },
          defiNavFeeds: [
            {
              symbol: "mUSD-Senior",
              mint: DUMMY_PK_A.toBase58(),
              sourceState: DUMMY_PK_B.toBase58(),
              sourceKind: "tranche-vault",
              navPerShareMicro: "1050000",
              maxLtvBps: 8_500,
              protocols: ["Jupiter", "Kamino", "Marginfi"],
              classicSpl: true,
              stale: false,
              updatedTsS: 1_800_000_000,
            },
          ],
          watcher: {
            active: true,
            online: true,
            healthy: true,
            actionRequiredCount: 0,
            monitoredAuctions: 4,
            pendingChallenges: 0,
            slashedBondsCount: 0,
            bountyShareBps: 5_000,
            lastCheckTsS: 1_800_000_000,
          },
        },
      })
    );
    expect(healthyProofsHtml).toContain("5 / 5 Pillars Ready");
    expect(healthyProofsHtml).toContain("chip chip-zenith num");

    const staleProofsHtml = renderToStaticMarkup(
      React.createElement(ProofsSpace, {
        gatewayUrl: "http://mock.local",
        markets: [],
        xrayMode: false,
        initialPhase2Status: {
          ...partialStatus,
          endpoints: { protocolConfigOk: true, defiNavFeedsOk: true, watcherStatusOk: true },
          defiNavFeeds: [
            {
              symbol: "mBASIS-SOL",
              mint: DUMMY_PK_A.toBase58(),
              sourceState: DUMMY_PK_B.toBase58(),
              sourceKind: "structured-series",
              navPerShareMicro: "0",
              maxLtvBps: 0,
              protocols: ["Jupiter", "Kamino", "Marginfi"],
              classicSpl: true,
              stale: true,
              updatedTsS: 1_800_000_000,
            },
          ],
        },
      })
    );
    expect(staleProofsHtml).toContain("1 Stale");
    expect(staleProofsHtml).toContain("tone-nadir");

    resetStage3OfflineStore();
  });

  test("[Phase 2 Round-3 · P2-IT3] StructuredPage headroom/bound-pool pinning, EarnSpace capInvalid banner, 0x82/0x85 boundPoolId routing & DEVNET_STRUCTURED_PROGRAM_ID", async () => {
    resetStage3OfflineStore();

    // 1. [For P2-4a] DEVNET_STRUCTURED_PROGRAM_ID & resolveNetworkConfig resolution order
    expect(DEVNET_STRUCTURED_PROGRAM_ID).toBe("6GDnutEu4XdPEkxkMtbCcCqzs8mNQ27iDWXkJk8uasSq");
    const defaultNet = resolveNetworkConfig("devnet", { env: {}, deployment: null });
    expect(defaultNet.structuredProgramId).toBe(DEVNET_STRUCTURED_PROGRAM_ID);
    const depNet = resolveNetworkConfig("devnet", {
      env: {},
      deployment: { structuredProgramId: DUMMY_PK_B.toBase58() },
    });
    expect(depNet.structuredProgramId).toBe(DUMMY_PK_B.toBase58());
    const envNet = resolveNetworkConfig("devnet", {
      env: { VITE_DEVNET_STRUCTURED_PROGRAM_ID: DUMMY_PK_C.toBase58() },
      deployment: { structuredProgramId: DUMMY_PK_B.toBase58() },
    });
    expect(envNet.structuredProgramId).toBe(DUMMY_PK_C.toBase58());

    // 2. [Adv P2-1 / CR P1-2] StructuredPage picks Pool 1 with headroom when Pool 0 is at 100% cap,
    //    and pins strictly to series.boundPoolId when actively bound
    const basePool = createInitialOpAmmPools()[0]!;
    const pool0AtCap = {
      ...basePool,
      poolId: 0,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "5000000000000",
      activeUnderwrittenPrincipalMicro: "5000000000000", // 100% full
    };
    const pool1Headroom = {
      ...basePool,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "5000000000000",
      activeUnderwrittenPrincipalMicro: "1000000000000", // 20% util -> $4M headroom
    };
    const unboundSeries = {
      ...createInitialStructuredSeries()[0]!,
      riskGroupId: 0,
      seriesPoolBound: false,
      totalSharesMinted: "0",
    };
    const pickedUnbound = selectActiveStructuredPool([pool0AtCap, pool1Headroom], unboundSeries);
    expect(pickedUnbound.activePool?.poolId).toBe(1);
    expect(pickedUnbound.activePoolCapInfo?.reached).toBe(false);
    expect(pickedUnbound.activePoolCapInfo?.headroomMicro).toBe(4_000_000_000_000n);

    // Actively bound to Pool 0 -> MUST pin strictly to Pool 0 (reached=true) instead of switching to Pool 1!
    const boundSeries = {
      ...unboundSeries,
      seriesPoolBound: true,
      boundPoolId: 0,
      totalSharesMinted: "500000000",
      bindingActivePrincipalMicro: "500000000",
    };
    const pickedBound = selectActiveStructuredPool([pool0AtCap, pool1Headroom], boundSeries);
    expect(pickedBound.activePool?.poolId).toBe(0);
    expect(pickedBound.activePoolCapInfo?.reached).toBe(true);

    // 3. [CR P2-2 / Adv P2-1] EarnSpace renders explicit fail-closed warning when tranche.capInvalid === true
    const invalidCapVaults = createInitialSafetyVaultFixtures().vaults.map((v) =>
      v.trancheKind === TRANCHE_MTAIL
        ? { ...v, depositTvlCapMicro: undefined, capInvalid: true }
        : v
    );
    const invalidCapEarnHtml = renderToStaticMarkup(
      React.createElement(EarnSpace, {
        markets: [],
        lpPositions: [],
        vaults: [],
        submitting: false,
        xrayMode: true,
        defaultTab: "safety",
        trancheVaults: invalidCapVaults,
        onProvidePmAmmLp: async () => {},
        onFundVault: async () => {},
      })
    );
    expect(invalidCapEarnHtml).toContain("Cap Invalid (Paused)");
    expect(invalidCapEarnHtml).toContain("Manage mTAIL");

    // 4. [CR/Adv/For P1-2] normalizeStructuredSnapshot propagates boundPoolId & bindingActivePrincipalMicro,
    //    0x82 pins strictly to series.boundPoolId, and 0x85 routes secondary SPL holder (zero receipt!) to series.boundPoolId
    const snapFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          pools: [pool0AtCap, pool1Headroom],
          series: [
            {
              seriesId: 1,
              templateKind: 0,
              riskGroupId: 0,
              status: 1,
              seriesPoolBound: true,
              seriesPoolCapTracked: true,
              boundPoolId: 0,
              bindingActivePrincipalMicro: "250000000",
            },
          ],
          receipts: [],
        }),
        { status: 200 }
      );
    const normSnap = await getStage3StructuredSnapshot({ baseUrl: "http://mock.local", fetchFn: snapFetch });
    expect(normSnap.series[0]!.boundPoolId).toBe(0);
    expect(normSnap.series[0]!.bindingActivePrincipalMicro).toBe("250000000");

    const txLog: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }>;
        };
        txLog.push(body.instructions[body.instructions.length - 1]!);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 88 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const snaps = makeMockSnapshots();
    const pausedPool9 = {
      ...basePool,
      poolId: 9,
      riskGroupId: 0,
      isPaused: true,
      eMlpMicro: "10000000000000",
    };
    const activePool10 = {
      ...basePool,
      poolId: 10,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "5000000000000",
      activeUnderwrittenPrincipalMicro: "1000000000",
    };
    snaps.structured.pools = [activePool10, pausedPool9];
    snaps.structured.receipts = []; // Secondary Classic SPL holder with ZERO NoteReceiptAccount!
    snaps.structured.series[0] = {
      ...snaps.structured.series[0]!,
      seriesId: 1,
      riskGroupId: 0,
      totalSharesMinted: "500000000",
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      boundPoolId: 9,
      bindingActivePrincipalMicro: "500000000",
    };

    // 0x82 MUST reject because bound pool #9 is paused (MUST NOT switch to activePool10!)
    const pausedBoundMint = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(pausedBoundMint.ok).toBe(false);
    expect(pausedBoundMint.summary).toContain("Bound OP-AMM pool #9 is paused");
    expect(pausedBoundMint.errorMsg).toContain("bound pool #9");
    expect(txLog.length).toBe(0);

    // 0x85 MUST still route secondary SPL holder (zero receipt!) to paused bound pool #9 + SeriesPoolBinding
    const secondaryRedeem = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "250000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(secondaryRedeem.ok).toBe(true);
    expect(txLog.length).toBe(1);
    const redeemIx = txLog[0]!;
    expect(redeemIx.accounts[redeemIx.accounts.length - 2]!.pubkey).toBe(
      deriveOpAmmPoolPda(9).address.toBase58()
    );
    expect(redeemIx.accounts[redeemIx.accounts.length - 1]!.pubkey).toBe(
      deriveSeriesPoolBindingPda(deriveStructuredSeriesPda(1).address).address.toBase58()
    );

    // When bound pool #10 is active with headroom, 0x82 pins strictly to #10 even if #0 has more headroom
    snaps.structured.pools = [pool1Headroom, activePool10];
    snaps.structured.series[0] = {
      ...snaps.structured.series[0]!,
      boundPoolId: 10,
    };
    const pinnedMint = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps,
    });
    expect(pinnedMint.ok).toBe(true);
    expect(txLog[1]!.accounts[8]!.pubkey).toBe(deriveOpAmmPoolPda(10).address.toBase58());

    resetStage3OfflineStore();
  });

  test("[Phase 2 Round-4 · P2-IT4] Fail-closed missing boundPoolId, non-empty uncapped series capped-pool exclusion & cap-tracked 0x85 ambiguous/missing pool guard", async () => {
    resetStage3OfflineStore();
    const basePool = createInitialOpAmmPools()[0]!;
    const cappedPool0 = {
      ...basePool,
      poolId: 0,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "5000000000000",
      activeUnderwrittenPrincipalMicro: "1000000000000",
    };
    const uncappedPool1 = {
      ...basePool,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "0",
      activeUnderwrittenPrincipalMicro: "0",
    };
    const cappedPool2 = {
      ...basePool,
      poolId: 2,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "8000000000000",
      activeUnderwrittenPrincipalMicro: "1000000000000",
    };

    const txLog: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }>;
        };
        txLog.push(body.instructions[body.instructions.length - 1]!);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 91 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    // 1. Active seriesPoolBound missing boundPoolId -> fails closed in BOTH selectActiveStructuredPool & mintStructuredNote
    const missingBoundSeries = {
      ...createInitialStructuredSeries()[0]!,
      seriesId: 1,
      riskGroupId: 0,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      boundPoolId: undefined,
      totalSharesMinted: "500000000",
      bindingActivePrincipalMicro: undefined,
    };
    const selMissingBound = selectActiveStructuredPool([cappedPool0, uncappedPool1], missingBoundSeries);
    expect(selMissingBound.activePool).toBeNull();
    expect(selMissingBound.activePoolCapInfo?.poolUnavailableReason).toBe(
      "Bound OP-AMM pool telemetry unavailable"
    );

    const snaps1 = makeMockSnapshots();
    snaps1.structured.pools = [cappedPool0, uncappedPool1];
    snaps1.structured.series[0] = missingBoundSeries;
    const mintMissingBound = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps1,
    });
    expect(mintMissingBound.ok).toBe(false);
    expect(mintMissingBound.summary).toContain("Bound OP-AMM pool telemetry unavailable");
    expect(txLog.length).toBe(0);

    // Also catches activeBindingPrincipal > 0n when totalSharesMinted is "0"
    const selMissingBoundByPrincipal = selectActiveStructuredPool([cappedPool0], {
      ...missingBoundSeries,
      totalSharesMinted: "0",
      bindingActivePrincipalMicro: "100000000",
    });
    expect(selMissingBoundByPrincipal.activePool).toBeNull();
    expect(selMissingBoundByPrincipal.activePoolCapInfo?.poolUnavailableReason).toBe(
      "Bound OP-AMM pool telemetry unavailable"
    );

    // 2. Non-empty uncapped series (totalSharesMinted > 0 && !seriesPoolCapTracked)
    //    MUST skip capped Pool 0 for uncapped Pool 1, and fail closed if only capped Pool 0 exists!
    const activeUncappedSeries = {
      ...createInitialStructuredSeries()[0]!,
      seriesId: 1,
      riskGroupId: 0,
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      totalSharesMinted: "750000000",
    };
    const selSkipsCapped = selectActiveStructuredPool([cappedPool0, uncappedPool1], activeUncappedSeries);
    expect(selSkipsCapped.activePool?.poolId).toBe(1);
    expect(selSkipsCapped.activePoolCapInfo).toBeNull();

    const selOnlyCapped = selectActiveStructuredPool([cappedPool0, cappedPool2], activeUncappedSeries);
    expect(selOnlyCapped.activePool).toBeNull();
    expect(selOnlyCapped.activePoolCapInfo?.poolUnavailableReason).toBe(
      "Uncapped OP-AMM pool required for active uncapped series"
    );

    const snaps2 = makeMockSnapshots();
    snaps2.structured.pools = [cappedPool0, uncappedPool1];
    snaps2.structured.series[0] = activeUncappedSeries;
    const mintSkipsCapped = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps2,
    });
    expect(mintSkipsCapped.ok).toBe(true);
    expect(txLog.length).toBe(1);
    expect(txLog[0]!.accounts[8]!.pubkey).toBe(deriveOpAmmPoolPda(1).address.toBase58());

    snaps2.structured.pools = [cappedPool0, cappedPool2];
    const mintOnlyCapped = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps2,
    });
    expect(mintOnlyCapped.ok).toBe(false);
    expect(mintOnlyCapped.summary).toContain("No uncapped OP-AMM pool available");
    expect(txLog.length).toBe(1);

    // 3. Cap-tracked 0x85 redeemStructuredNote fails closed when boundPoolId & signerReceipt are absent
    //    and 0 OR 2+ pools exist in riskGroupId (succeeds only when unambiguous single pool exists)
    const capTrackedNoBindingSeries = {
      ...createInitialStructuredSeries()[0]!,
      seriesId: 1,
      riskGroupId: 0,
      seriesPoolBound: false,
      seriesPoolCapTracked: true,
      boundPoolId: undefined,
      totalSharesMinted: "500000000",
    };

    // 3a. 0 pools in riskGroupId -> fail closed
    const snaps3 = makeMockSnapshots();
    snaps3.structured.pools = [{ ...cappedPool0, riskGroupId: 2 }];
    snaps3.structured.receipts = [];
    snaps3.structured.series[0] = capTrackedNoBindingSeries;
    const redeemZeroPools = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "100000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps3,
    });
    expect(redeemZeroPools.ok).toBe(false);
    expect(redeemZeroPools.summary).toContain("Bound OP-AMM pool telemetry unavailable");
    expect(txLog.length).toBe(1);

    // 3b. 2+ pools in riskGroupId (ambiguous) -> fail closed
    snaps3.structured.pools = [cappedPool0, cappedPool2];
    const redeemAmbiguousPools = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "100000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps3,
    });
    expect(redeemAmbiguousPools.ok).toBe(false);
    expect(redeemAmbiguousPools.summary).toContain("Bound OP-AMM pool telemetry unavailable");
    expect(txLog.length).toBe(1);

    // 3c. Exactly 1 pool in riskGroupId -> unambiguously resolves to that pool
    snaps3.structured.pools = [cappedPool2];
    const redeemSinglePool = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "100000000", instantExit: true },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snaps3,
    });
    expect(redeemSinglePool.ok).toBe(true);
    expect(txLog.length).toBe(2);
    const singleRedeemIx = txLog[1]!;
    expect(singleRedeemIx.accounts[singleRedeemIx.accounts.length - 2]!.pubkey).toBe(
      deriveOpAmmPoolPda(2).address.toBase58()
    );

    resetStage3OfflineStore();
  });

  test("[Phase 2 Round-5 · P2-IT5] Retroactively capped bound pool & empty pools[] fail closed on 0x82 and StructuredPage", async () => {
    resetStage3OfflineStore();
    const basePool = createInitialOpAmmPools()[0]!;
    const retroCappedPool3 = {
      ...basePool,
      poolId: 3,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "2000000000",
      activeUnderwrittenPrincipalMicro: "500000000",
    };
    const uncappedPool1 = {
      ...basePool,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "0",
      activeUnderwrittenPrincipalMicro: "0",
    };

    const boundUncappedSeries = {
      ...createInitialStructuredSeries()[0]!,
      seriesId: 1,
      riskGroupId: 0,
      seriesPoolBound: true,
      seriesPoolCapTracked: false,
      boundPoolId: 3,
      totalSharesMinted: "1000000000",
      bindingActivePrincipalMicro: "1000000000",
    };

    // 1. `[CR P2-1 / For P1-2 / Adv P1-4]` selectActiveStructuredPool fails closed on retroactively capped bound Pool #3
    const selRetroCapped = selectActiveStructuredPool(
      [retroCappedPool3, uncappedPool1],
      boundUncappedSeries
    );
    expect(selRetroCapped.activePool?.poolId).toBe(3);
    expect(selRetroCapped.activePoolCapInfo?.reached).toBe(true);
    expect(selRetroCapped.activePoolCapInfo?.headroomMicro).toBe(0n);
    expect(selRetroCapped.activePoolCapInfo?.capMicro).toBe(2_000_000_000n);
    expect(selRetroCapped.activePoolCapInfo?.poolUnavailableReason).toBe(
      "Uncapped OP-AMM pool required for active uncapped series"
    );

    const txLog: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          instructions: Array<{ accounts: Array<{ pubkey: string; isWritable: boolean }> }>;
        };
        txLog.push(body.instructions[body.instructions.length - 1]!);
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 95 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    // 2. `[CR P2-1 / For P1-1 / Adv P1-4]` mintStructuredNote fails closed on retroactively capped bound Pool #3
    const snapsRetro = makeMockSnapshots();
    snapsRetro.structured.pools = [retroCappedPool3, uncappedPool1];
    snapsRetro.structured.series[0] = boundUncappedSeries;
    const mintRetroRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsRetro,
    });
    expect(mintRetroRes.ok).toBe(false);
    expect(mintRetroRes.summary).toContain(
      "Bound OP-AMM pool #3 was retroactively capped while uncapped shares remain active"
    );
    expect(mintRetroRes.errorMsg).toContain("bound pool #3");
    expect(txLog.length).toBe(0);

    // 3. `[CR P2-1 / For P1-1]` mintStructuredNote with empty pools: [] fails closed (never falls open to poolId = 0)
    const snapsEmpty = makeMockSnapshots();
    snapsEmpty.structured.pools = [];
    snapsEmpty.structured.series[0] = {
      ...createInitialStructuredSeries()[0]!,
      seriesId: 1,
      riskGroupId: 0,
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      totalSharesMinted: "0",
    };
    const mintEmptyRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsEmpty,
    });
    expect(mintEmptyRes.ok).toBe(false);
    expect(mintEmptyRes.summary).toContain("No active funded OP-AMM pool available for risk group 0");
    expect(txLog.length).toBe(0);

    // Also verify empty pools: [] on active uncapped unbound series fails closed with uncapped message
    snapsEmpty.structured.series[0] = {
      ...snapsEmpty.structured.series[0]!,
      totalSharesMinted: "1000000000",
    };
    const mintEmptyUncappedRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsEmpty,
    });
    expect(mintEmptyUncappedRes.ok).toBe(false);
    expect(mintEmptyUncappedRes.summary).toContain("No uncapped OP-AMM pool available");
    expect(txLog.length).toBe(0);

    resetStage3OfflineStore();
  });

  test("[Phase 2 Round-6 · P2-IT6] RfqQuoteRequest forwards poolId, StructuredPage skips /api/rfq/quote on unavailable pool & unbound all-capped-full mint fails closed pre-sign", async () => {
    resetStage3OfflineStore();
    const baseSeries = createInitialStructuredSeries()[0]!;
    const basePool = createInitialOpAmmPools()[0]!;

    // 1. requestStage3RfqQuote forwards `poolId` in POST /api/rfq/quote JSON body
    const rfqBodies: Array<Record<string, unknown>> = [];
    const rfqFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/rfq/quote")) {
        rfqBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response(
          JSON.stringify({
            makerPubkey: DUMMY_PK_A.toBase58(),
            seriesPubkey: baseSeries.pubkey,
            side: 0,
            shares: "100000000",
            quoteSpreadMicro: "120000",
            opAmmSpreadMicro: "180000",
            winningSpreadMicro: "120000",
            winningSource: "MAKER_RFQ",
            expiryTsS: Math.floor(Date.now() / 1000) + 30,
            nonce: "7",
            messageHex: "00",
            signatureHex: "00",
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
            expiresAtMs: Date.now() + 30_000,
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };
    const quoteRes = await requestStage3RfqQuote(
      {
        seriesId: baseSeries.seriesId,
        seriesPubkey: baseSeries.pubkey,
        poolId: 4,
        side: 0,
        shares: "100000000",
        takerPubkey: DUMMY_PK_A.toBase58(),
      },
      { baseUrl: "http://mock.local", fetchFn: rfqFetch }
    );
    expect(rfqBodies.length).toBe(1);
    expect(rfqBodies[0]!.poolId).toBe(4);
    expect(quoteRes.source).toBe("gateway");

    // 2. StructuredPage RFQ request builder skips `/api/rfq/quote` on null or unavailable pool and forwards `poolId` when available
    expect(buildStructuredRfqQuoteRequest(baseSeries, null, null, 1_000)).toBeNull();
    expect(
      buildStructuredRfqQuoteRequest(
        baseSeries,
        { poolId: 3 },
        { poolUnavailableReason: "Uncapped OP-AMM pool required for active uncapped series" },
        1_000
      )
    ).toBeNull();
    const validReq = buildStructuredRfqQuoteRequest(
      baseSeries,
      { poolId: 3 },
      { poolUnavailableReason: undefined },
      1_000,
      DUMMY_PK_A.toBase58()
    );
    expect(validReq).not.toBeNull();
    expect(validReq!.poolId).toBe(3);

    // Verify StructuredPage.tsx useEffect guards on `!activePool || Boolean(activePoolCapInfo?.poolUnavailableReason)` and passes `poolId: activePool.poolId`
    const structuredPageSrc = readFileSync(
      resolve(TERMINAL_SRC, "components/structured/StructuredPage.tsx"),
      "utf8"
    );
    expect(structuredPageSrc).toContain(
      "if (!activePool || Boolean(activePoolCapInfo?.poolUnavailableReason))"
    );
    expect(structuredPageSrc).toContain("poolId: activePool.poolId");
    expect(structuredPageSrc).toContain("activePool?.poolId");
    expect(structuredPageSrc).toContain("activePoolCapInfo?.poolUnavailableReason");

    // 3. Unbound all-capped-full `mintStructuredNote` fails closed pre-sign (never falls back to candidatePools[0])
    const fullPool0 = {
      ...basePool,
      poolId: 0,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "1000000000",
      activeUnderwrittenPrincipalMicro: "950000000", // only 50M headroom < 100M estPrincipal
    };
    const fullPool1 = {
      ...basePool,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "2000000000",
      activeUnderwrittenPrincipalMicro: "1980000000", // only 20M headroom < 100M estPrincipal
    };
    let txCalls = 0;
    const gwFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        txCalls += 1;
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 99 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const snapsFull = makeMockSnapshots();
    snapsFull.structured.pools = [fullPool0, fullPool1];
    snapsFull.structured.series[0] = {
      ...baseSeries,
      seriesId: 1,
      riskGroupId: 0,
      navPerShareMicro: "1000000",
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      totalSharesMinted: "0",
    };
    const mintAllFullRes = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "100000000" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsFull,
    });
    expect(mintAllFullRes.ok).toBe(false);
    expect(mintAllFullRes.summary).toContain("exceeded TVL cap");
    expect(txCalls).toBe(0);

    resetStage3OfflineStore();
  });

  test("[Phase 2 Round-7 · P2-IT7] selectActiveStructuredPool spillover, ceiling estPrincipal 1-share cap check, and side/poolId/nonce RFQ fallback to OP-AMM", async () => {
    resetStage3OfflineStore();
    const baseSeries = createInitialStructuredSeries()[0]!;
    const basePool = createInitialOpAmmPools()[0]!;
    const seriesPdaStr = deriveStructuredSeriesPda(baseSeries.seriesId).address.toBase58();

    // 1. selectActiveStructuredPool sorts ascending by poolId and spills over from partially-full Pool #0 ($1k headroom)
    //    to Pool #1 ($100k headroom) at $5k deposit, while staying on Pool #0 at $500 deposit!
    const partialPool0 = {
      ...basePool,
      poolId: 0,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      rfqReplayNonceEpoch: "10",
      maxPoolTvlCapMicro: "10000000000", // $10k cap
      activeUnderwrittenPrincipalMicro: "9000000000", // $9k active -> $1k headroom
    };
    const amplePool1 = {
      ...basePool,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      rfqReplayNonceEpoch: "20",
      maxPoolTvlCapMicro: "100000000000", // $100k cap
      activeUnderwrittenPrincipalMicro: "0", // $100k headroom
    };
    const unboundSeries = {
      ...baseSeries,
      seriesId: 1,
      pubkey: seriesPdaStr,
      riskGroupId: 0,
      navPerShareMicro: "900000", // discounted $0.90/share
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      totalSharesMinted: "0",
    };

    // Unsorted input [pool1, pool0]: $500 fits Pool #0 -> selects lowest poolId (Pool #0)
    const selSmall = selectActiveStructuredPool(
      [amplePool1, partialPool0],
      unboundSeries,
      500_000_000n
    );
    expect(selSmall.activePool?.poolId).toBe(0);

    // $5k exceeds Pool #0's $1k headroom -> spills over cleanly to Pool #1!
    const selSpillover = selectActiveStructuredPool(
      [amplePool1, partialPool0],
      unboundSeries,
      5_000_000_000n
    );
    expect(selSpillover.activePool?.poolId).toBe(1);
    expect(selSpillover.activePoolCapInfo?.headroomMicro).toBe(100_000_000_000n);

    // 2. requestStage3RfqQuote normalizes `poolId` from gateway response (and falls back to req.poolId)
    const rfqNormFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/rfq/quote")) {
        return new Response(
          JSON.stringify({
            makerPubkey: DUMMY_PK_A.toBase58(),
            seriesPubkey: seriesPdaStr,
            poolId: 7,
            side: 0,
            shares: "1000000",
            quoteSpreadMicro: "10000",
            opAmmSpreadMicro: "20000",
            winningSpreadMicro: "10000",
            winningSource: "MAKER_RFQ",
            expiryTsS: Math.floor(Date.now() / 1000) + 30,
            nonce: "42",
            messageHex: "aa",
            signatureHex: "bb",
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AA==",
            },
            expiresAtMs: Date.now() + 30_000,
          }),
          { status: 200 }
        );
      }
      return new Response("{}", { status: 404 });
    };
    const normQuote = await requestStage3RfqQuote(
      { seriesId: 1, seriesPubkey: seriesPdaStr, poolId: 1, side: 0, shares: "1000000" },
      { baseUrl: "http://mock.local", fetchFn: rfqNormFetch }
    );
    expect(normQuote.poolId).toBe(7);

    // 3. Ceiling estPrincipal rejects 1-share discounted-note mint on 100%-full pool (both unbound & bound)
    const fullPool0 = {
      ...partialPool0,
      maxPoolTvlCapMicro: "10000000000",
      activeUnderwrittenPrincipalMicro: "10000000000", // 100% full
    };
    const submittedTxs: Array<{ instructions: Array<{ dataBase64: string; accounts: Array<{ pubkey: string }> }> }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(
          JSON.stringify({
            ed25519VerifyIx: {
              programId: "Ed25519SigVerify111111111111111111111111111",
              keys: [],
              dataBase64: "AQ==",
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/tx")) {
        submittedTxs.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            instructions: Array<{ dataBase64: string; accounts: Array<{ pubkey: string }> }>;
          }
        );
        return new Response(JSON.stringify({ ok: true, signature: "sig", slot: 107 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };

    const snapsFullUnbound = makeMockSnapshots();
    snapsFullUnbound.structured.pools = [fullPool0];
    snapsFullUnbound.structured.series[0] = unboundSeries;
    const oneShareUnbound = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsFullUnbound,
    });
    expect(oneShareUnbound.ok).toBe(false);
    expect(oneShareUnbound.summary).toContain("exceeded TVL cap");
    expect(submittedTxs.length).toBe(0);

    const snapsFullBound = makeMockSnapshots();
    snapsFullBound.structured.pools = [fullPool0];
    snapsFullBound.structured.series[0] = {
      ...unboundSeries,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      boundPoolId: 0,
      totalSharesMinted: "1000000000",
      bindingActivePrincipalMicro: "900000000",
    };
    const oneShareBound = await executeStage3ActionViaGateway({
      req: { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1" },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsFullBound,
    });
    expect(oneShareBound.ok).toBe(false);
    expect(oneShareBound.summary).toContain("TVL cap exceeded");
    expect(submittedTxs.length).toBe(0);

    // 4. isUsableMakerRfqQuote & buildMintStructuredNoteIxs & mintStructuredNote reject/drop side:1, cross-pool poolId, and consumed/out-of-window nonces cleanly to OP-AMM
    const nowMs = Date.now();
    const baseValidRfq = {
      makerPubkey: DUMMY_PK_B.toBase58(),
      seriesPubkey: seriesPdaStr,
      poolId: 1,
      side: 0 as 0 | 1,
      shares: "5000000000",
      quoteSpreadMicro: "15000",
      opAmmSpreadMicro: "25000",
      legByLegSpreadMicro: "45000",
      winningSpreadMicro: "15000",
      savingsMicro: "30000",
      savingsPct: 67,
      winningSource: "MAKER_RFQ" as const,
      expiryTsS: Math.floor((nowMs + 30_000) / 1000),
      nonce: "21",
      messageHex: "aa",
      signatureHex: "bb",
      ed25519VerifyIx: {
        programId: "Ed25519SigVerify111111111111111111111111111",
        keys: [],
        dataBase64: "AA==",
      },
      expiresAtMs: nowMs + 30_000,
      source: "gateway" as const,
    };

    // Valid quote accepted
    expect(isUsableMakerRfqQuote(baseValidRfq, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(true);
    // side: 1 rejected
    expect(isUsableMakerRfqQuote({ ...baseValidRfq, side: 1 }, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(false);
    // cross-pool poolId !== expectedPoolId rejected
    expect(isUsableMakerRfqQuote({ ...baseValidRfq, poolId: 0 }, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(false);
    // consumed nonce (nonce <= epoch) rejected
    expect(isUsableMakerRfqQuote({ ...baseValidRfq, nonce: "20" }, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(false);
    expect(isUsableMakerRfqQuote({ ...baseValidRfq, nonce: "19" }, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(false);
    // out-of-window nonce (> epoch + 1_000_000) rejected
    expect(isUsableMakerRfqQuote({ ...baseValidRfq, nonce: "1000021" }, seriesPdaStr, "5000000000", nowMs, true, 1, "20")).toBe(false);

    // Direct buildMintStructuredNoteIxs drops side:1 and cross-pool poolId cleanly to OP-AMM
    const lazerVerifyIx = {
      programId: "Ed25519SigVerify111111111111111111111111111",
      keys: [],
      dataBase64: "AQ==",
    };
    const side1Ixs = buildMintStructuredNoteIxs({
      user: DUMMY_PK_A,
      seriesId: 1,
      poolId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      sharesToMint: 5_000_000_000n,
      maxTotalDebitMicro: 5_500_000_000n,
      lazerVerifyIx,
      rfqQuote: { ...baseValidRfq, side: 1 },
    });
    expect(side1Ixs.length).toBe(2);
    expect(side1Ixs[1]!.data[18]).toBe(0xff);
    expect(side1Ixs[1]!.data[19]).toBe(0);

    const crossPoolIxs = buildMintStructuredNoteIxs({
      user: DUMMY_PK_A,
      seriesId: 1,
      poolId: 1,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      sharesToMint: 5_000_000_000n,
      maxTotalDebitMicro: 5_500_000_000n,
      lazerVerifyIx,
      rfqQuote: { ...baseValidRfq, poolId: 0 },
    });
    expect(crossPoolIxs.length).toBe(2);
    expect(crossPoolIxs[1]!.data[18]).toBe(0xff);
    expect(crossPoolIxs[1]!.data[19]).toBe(0);

    // executeStage3ActionViaGateway: spillover to Pool #1 + stale/mismatched RFQ drops cleanly to OP-AMM; valid RFQ executes with Ed25519 ix
    const snapsSpill = makeMockSnapshots();
    snapsSpill.structured.pools = [amplePool1, partialPool0]; // unsorted
    snapsSpill.structured.series[0] = { ...unboundSeries, navPerShareMicro: "1000000" };

    // 4a. Stale consumed nonce (20 <= Pool #1 epoch 20) drops to OP-AMM (2 ixs)
    const staleNonceRes = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 1,
        amountRaw: "5000000000",
        rfqQuote: { ...baseValidRfq, nonce: "20" },
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsSpill,
    });
    expect(staleNonceRes.ok).toBe(true);
    expect(submittedTxs[0]!.instructions.length).toBe(2);
    expect(submittedTxs[0]!.instructions[1]!.accounts[8]!.pubkey).toBe(
      deriveOpAmmPoolPda(1).address.toBase58()
    );
    const staleMintBytes = Buffer.from(submittedTxs[0]!.instructions[1]!.dataBase64, "base64");
    expect(staleMintBytes[18]).toBe(0xff);
    expect(staleMintBytes[19]).toBe(0);

    // 4b. Cross-pool quote (rfq.poolId=0 while mint spills to poolId=1) drops to OP-AMM (2 ixs)
    const crossPoolRes = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 0, // Pool #0 lacks $5k headroom -> spills to Pool #1!
        amountRaw: "5000000000",
        rfqQuote: { ...baseValidRfq, poolId: 0, nonce: "21" },
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsSpill,
    });
    expect(crossPoolRes.ok).toBe(true);
    expect(submittedTxs[1]!.instructions.length).toBe(2);
    expect(submittedTxs[1]!.instructions[1]!.accounts[8]!.pubkey).toBe(
      deriveOpAmmPoolPda(1).address.toBase58()
    );

    // 4c. side: 1 redeem quote passed to mint drops to OP-AMM (2 ixs)
    const side1Res = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 1,
        amountRaw: "5000000000",
        rfqQuote: { ...baseValidRfq, side: 1 },
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsSpill,
    });
    expect(side1Res.ok).toBe(true);
    expect(submittedTxs[2]!.instructions.length).toBe(2);

    // 4d. Valid side:0, poolId:1, nonce:21 (> epoch 20) attaches RFQ Ed25519 ix (3 ixs, useRfq=1)
    const validRfqRes = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 1,
        amountRaw: "5000000000",
        rfqQuote: baseValidRfq,
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsSpill,
    });
    expect(validRfqRes.ok).toBe(true);
    expect(submittedTxs[3]!.instructions.length).toBe(3);
    const validMintBytes = Buffer.from(submittedTxs[3]!.instructions[2]!.dataBase64, "base64");
    expect(validMintBytes[18]).toBe(1);
    expect(validMintBytes[19]).toBe(1);

    // 5. Verify StructuredPage.tsx refreshes RFQ on `activePool?.rfqReplayNonceEpoch` and threads pool props to StructuredNoteTicket
    const structuredPageSrc = readFileSync(
      resolve(TERMINAL_SRC, "components/structured/StructuredPage.tsx"),
      "utf8"
    );
    expect(structuredPageSrc).toContain("activePool?.rfqReplayNonceEpoch");
    expect(structuredPageSrc).toContain("activePoolId={activePool?.poolId}");
    expect(structuredPageSrc).toContain("activePoolNonceEpoch={activePool?.rfqReplayNonceEpoch}");

    resetStage3OfflineStore();
  });

  test("[Round-8 · For P2-1/P2-2, Adv P2-1/P2-2] MAX_VALID_RFQ_NONCE fallback, req.useRfq=false, poolId<=0xffff, offline mint parity & exact-headroom premium ticket", async () => {
    const U64_MAX = 0xffff_ffff_ffff_ffffn;
    const MAX_VALID_RFQ_NONCE = U64_MAX - 1n;
    const seriesPdaStr = deriveStructuredSeriesPda(1).address.toBase58();
    const nowMs = Date.now();
    const baseValidRfq = {
      makerPubkey: DUMMY_PK_B.toBase58(),
      seriesPubkey: seriesPdaStr,
      poolId: 1,
      side: 0 as 0 | 1,
      shares: "1000000",
      quoteSpreadMicro: "15000",
      opAmmSpreadMicro: "25000",
      legByLegSpreadMicro: "45000",
      winningSpreadMicro: "15000",
      savingsMicro: "30000",
      savingsPct: 67,
      winningSource: "MAKER_RFQ" as const,
      expiryTsS: Math.floor((nowMs + 30_000) / 1000),
      nonce: "42",
      messageHex: "aa",
      signatureHex: "bb",
      ed25519VerifyIx: {
        programId: "Ed25519SigVerify111111111111111111111111111",
        keys: [],
        dataBase64: "AA==",
      },
      expiresAtMs: nowMs + 30_000,
      source: "gateway" as const,
    };
    const lazerVerifyIx = {
      programId: "Ed25519SigVerify111111111111111111111111111",
      keys: [],
      dataBase64: "AQ==",
    };

    // 1. MAX_VALID_RFQ_NONCE: u64::MAX, u64::MAX+1, 0, and malformed nonces rejected with and without poolNonceEpoch,
    //    and buildMintStructuredNoteIxs falls back cleanly to OP-AMM (never wraps/throws).
    for (const badNonce of ["0", "-1", U64_MAX.toString(), (U64_MAX + 1n).toString(), "not-a-bigint"]) {
      expect(isUsableMakerRfqQuote({ ...baseValidRfq, nonce: badNonce }, seriesPdaStr, "1000000", nowMs, true, 1)).toBe(false);
      expect(
        isUsableMakerRfqQuote({ ...baseValidRfq, nonce: badNonce }, seriesPdaStr, "1000000", nowMs, true, 1, (U64_MAX - 2n).toString())
      ).toBe(false);
      const fallbackIxs = buildMintStructuredNoteIxs({
        user: DUMMY_PK_A,
        seriesId: 1,
        poolId: 1,
        usdcMint: DUMMY_PK_C,
        insuranceVault: DUMMY_PK_D,
        sharesToMint: 1_000_000n,
        maxTotalDebitMicro: 1_100_000n,
        lazerVerifyIx,
        rfqQuote: { ...baseValidRfq, nonce: badNonce },
      });
      expect(fallbackIxs.length).toBe(2);
      expect(fallbackIxs[1]!.data[18]).toBe(0xff);
      expect(fallbackIxs[1]!.data[19]).toBe(0);
    }
    // Exact MAX_VALID_RFQ_NONCE with epoch = MAX_VALID_RFQ_NONCE - 1 succeeds
    expect(
      isUsableMakerRfqQuote(
        { ...baseValidRfq, nonce: MAX_VALID_RFQ_NONCE.toString() },
        seriesPdaStr,
        "1000000",
        nowMs,
        true,
        1,
        (MAX_VALID_RFQ_NONCE - 1n).toString()
      )
    ).toBe(true);
    // Negative poolNonceEpoch rejected
    expect(isUsableMakerRfqQuote(baseValidRfq, seriesPdaStr, "1000000", nowMs, true, 1, "-5")).toBe(false);

    // 2. executeStage3ActionViaGateway respects req.useRfq === false AND clamps nonce <= MAX_VALID_RFQ_NONCE
    const submittedTxs: Array<{ instructions: Array<{ accounts?: Array<{ pubkey: string }>; dataBase64: string }> }> = [];
    const gwFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/demo-accounts")) {
        return new Response(
          JSON.stringify({
            isDevnet: false,
            demoTraderPubkey: DUMMY_PK_A.toBase58(),
            usdcMint: DUMMY_PK_C.toBase58(),
            insuranceVault: DUMMY_PK_D.toBase58(),
          }),
          { status: 200 }
        );
      }
      if (url.includes("/api/lazer/attestation")) {
        return new Response(JSON.stringify({ ed25519VerifyIx: lazerVerifyIx }), { status: 200 });
      }
      if (url.endsWith("/api/tx")) {
        submittedTxs.push(
          JSON.parse(String(init?.body ?? "{}")) as {
            instructions: Array<{ accounts?: Array<{ pubkey: string }>; dataBase64: string }>;
          }
        );
        return new Response(JSON.stringify({ ok: true, signature: "sig-r8", slot: 88 }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    };
    const snapsR8 = makeMockSnapshots();
    snapsR8.structured.series[0] = {
      ...snapsR8.structured.series[0]!,
      seriesId: 1,
      riskGroupId: 0,
      totalSharesMinted: "0",
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      navPerShareMicro: "1000000",
    };
    snapsR8.structured.pools = [
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 1,
        riskGroupId: 0,
        isPaused: false,
        eMlpMicro: "10000000000000",
        maxPoolTvlCapMicro: "0",
        activeUnderwrittenPrincipalMicro: "0",
        rfqReplayNonceEpoch: "20",
      },
    ];

    const optOutRes = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 1,
        amountRaw: "1000000",
        useRfq: false,
        rfqQuote: baseValidRfq,
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsR8,
    });
    expect(optOutRes.ok).toBe(true);
    expect(submittedTxs[0]!.instructions.length).toBe(2);
    const optOutBytes = Buffer.from(submittedTxs[0]!.instructions[1]!.dataBase64, "base64");
    expect(optOutBytes[18]).toBe(0xff);
    expect(optOutBytes[19]).toBe(0);

    // Near u64::MAX epoch: nonce = u64::MAX must drop cleanly to OP-AMM (clamped at MAX_VALID_RFQ_NONCE)
    snapsR8.structured.pools[0] = {
      ...snapsR8.structured.pools[0]!,
      rfqReplayNonceEpoch: (U64_MAX - 2n).toString(),
    };
    const u64MaxNonceRes = await executeStage3ActionViaGateway({
      req: {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 1,
        amountRaw: "1000000",
        rfqQuote: { ...baseValidRfq, nonce: U64_MAX.toString() },
      },
      opcodeHex: "0x82",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      ...snapsR8,
    });
    expect(u64MaxNonceRes.ok).toBe(true);
    expect(submittedTxs[1]!.instructions.length).toBe(2);

    // 3. normalizeRfqQuote bounds rawPoolId <= 0xffff (falls back to req.poolId)
    const badPoolIdFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          makerPubkey: DUMMY_PK_B.toBase58(),
          seriesPubkey: seriesPdaStr,
          poolId: 0x10000,
          side: 0,
          shares: "1000000",
          quoteSpreadMicro: "15000",
          opAmmSpreadMicro: "25000",
          winningSpreadMicro: "15000",
          winningSource: "MAKER_RFQ",
          expiryTsS: Math.floor((nowMs + 30_000) / 1000),
          nonce: "42",
          messageHex: "aa",
          signatureHex: "bb",
          ed25519VerifyIx: baseValidRfq.ed25519VerifyIx,
          expiresAtMs: nowMs + 30_000,
        }),
        { status: 200 }
      );
    const normRfq = await requestStage3RfqQuote(
      { seriesId: 1, seriesPubkey: seriesPdaStr, poolId: 7, side: 0, shares: "1000000" },
      { baseUrl: "http://mock.local", fetchFn: badPoolIdFetch }
    );
    // Corrupt raw.poolId (0x10000) MUST NOT launder into req.poolId (7) or wildcard MAKER_RFQ!
    expect(normRfq.poolId).toBeUndefined();
    expect(normRfq.winningSource).toBe("OP_AMM");
    expect(normRfq.winningSpreadMicro).toBe("25000");

    // Out-of-range req.poolId (70000) when raw.poolId is omitted must also never propagate
    const noPoolIdFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          makerPubkey: DUMMY_PK_B.toBase58(),
          seriesPubkey: seriesPdaStr,
          side: 0,
          shares: "1000000",
          quoteSpreadMicro: "15000",
          opAmmSpreadMicro: "25000",
          winningSpreadMicro: "15000",
          winningSource: "MAKER_RFQ",
          expiryTsS: Math.floor((nowMs + 30_000) / 1000),
          nonce: "42",
          messageHex: "aa",
          signatureHex: "bb",
          ed25519VerifyIx: baseValidRfq.ed25519VerifyIx,
          expiresAtMs: nowMs + 30_000,
        }),
        { status: 200 }
      );
    const badReqPoolRfq = await requestStage3RfqQuote(
      { seriesId: 1, seriesPubkey: seriesPdaStr, poolId: 70000, side: 0, shares: "1000000" },
      { baseUrl: "http://mock.local", fetchFn: noPoolIdFetch }
    );
    expect(badReqPoolRfq.poolId).toBeUndefined();

    // Out-of-range poolId in deriveOpAmmPoolPda & buildMintStructuredNoteIxs throws RangeError instead of wrapping u16
    for (const invalidPoolId of [0x10000, -1, 1.5, Number.NaN]) {
      expect(() => deriveOpAmmPoolPda(invalidPoolId)).toThrow(RangeError);
      expect(() =>
        buildMintStructuredNoteIxs({
          user: DUMMY_PK_A,
          usdcMint: DUMMY_PK_C,
          insuranceVault: DUMMY_PK_D,
          seriesId: 1,
          poolId: invalidPoolId,
          sharesToMint: 1_000_000n,
          maxTotalDebitMicro: 2_000_000n,
          lazerVerifyIx: {
            programId: "Ed25519SigVerify111111111111111111111111111",
            keys: [],
            dataBase64: "AA==",
          },
        })
      ).toThrow(RangeError);
    }
    // Boundary u16 poolId 0xffff succeeds cleanly with valid lazerVerifyIx
    const maxPoolMintIxs = buildMintStructuredNoteIxs({
      user: DUMMY_PK_A,
      usdcMint: DUMMY_PK_C,
      insuranceVault: DUMMY_PK_D,
      seriesId: 1,
      poolId: 0xffff,
      sharesToMint: 1_000_000n,
      maxTotalDebitMicro: 2_000_000n,
      lazerVerifyIx: {
        programId: "Ed25519SigVerify111111111111111111111111111",
        keys: [],
        dataBase64: "AA==",
      },
    });
    expect(maxPoolMintIxs.length).toBeGreaterThanOrEqual(2);

    // normalizeStructuredSnapshot rejects out-of-range/null/non-decimal poolId & boundPoolId (fail-closed, zero Pool #0 aliasing)
    const corruptBoundSnapFetch = (async () =>
      new Response(
        JSON.stringify({
          pools: [
            { poolId: null, riskGroupId: 0, eMlpMicro: "10000000000000" },
            { pool_id: "70000", riskGroupId: 0, eMlpMicro: "10000000000000" },
            { poolId: "+1", riskGroupId: 0, eMlpMicro: "10000000000000" },
            { poolId: "0x10", riskGroupId: 0, eMlpMicro: "10000000000000" },
            { poolId: 0x10000, riskGroupId: 0, eMlpMicro: "10000000000000" },
            { poolId: 0, riskGroupId: 0, eMlpMicro: "10000000000000" },
          ],
          series: [
            {
              seriesId: 1,
              riskGroupId: 0,
              seriesPoolBound: true,
              seriesPoolCapTracked: true,
              boundPoolId: 0x10000,
            },
            {
              seriesId: 2,
              riskGroupId: 0,
              seriesPoolBound: true,
              seriesPoolCapTracked: true,
              boundPoolId: null,
              bound_pool_id: 5,
            },
          ],
          receipts: [
            {
              seriesId: 1,
              owner: DUMMY_PK_A.toBase58(),
              boundPoolFlags: 1,
              boundPoolId: "70000",
            },
            {
              seriesId: 2,
              owner: DUMMY_PK_A.toBase58(),
              boundPoolFlags: 1,
              boundPoolId: null,
              bound_pool_id: 5,
            },
          ],
          tsMs: Date.now(),
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )) as unknown as typeof fetch;
    const corruptBoundSnap = await getStage3StructuredSnapshot({
      baseUrl: "http://mock.local",
      fetchFn: corruptBoundSnapFetch,
    });
    for (let i = 0; i < 5; i += 1) {
      expect(corruptBoundSnap.pools[i]?.poolId).toBe(-1);
      expect(corruptBoundSnap.pools[i]?.capInvalid).toBe(true);
    }
    expect(corruptBoundSnap.pools[5]?.poolId).toBe(0);
    expect(corruptBoundSnap.pools[5]?.capInvalid).toBeUndefined();
    // Corrupt leading rows never shadow legitimate bound Pool #0
    const boundPool0Series = {
      ...corruptBoundSnap.series[0]!,
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      boundPoolId: 0,
    };
    const boundPool0Selection = selectActiveStructuredPool(corruptBoundSnap.pools, boundPool0Series);
    expect(boundPool0Selection.activePool?.poolId).toBe(0);
    expect(boundPool0Selection.activePool?.capInvalid).toBeUndefined();
    expect(corruptBoundSnap.series[0]?.boundPoolId).toBeUndefined();
    expect(corruptBoundSnap.series[1]?.boundPoolId).toBeUndefined();
    expect(corruptBoundSnap.receipts[0]?.boundPoolId).toBeUndefined();
    expect(corruptBoundSnap.receipts[1]?.boundPoolId).toBeUndefined();

    // 0x85 redeemStructuredNote skips invalid-poolId rows for unbound/uncapped series and fails closed for cap-tracked series missing boundPoolId
    const txCountBeforeRedeem = submittedTxs.length;
    const unboundCorruptRedeem = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "1000000" },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      tranches: snapsR8.tranches,
      genesis: snapsR8.genesis,
      structured: {
        pools: [
          { ...corruptBoundSnap.pools[0]!, poolId: -1, capInvalid: true },
          { ...corruptBoundSnap.pools[5]!, poolId: 1, riskGroupId: 0, capInvalid: undefined },
        ],
        series: [
          {
            ...corruptBoundSnap.series[0]!,
            seriesId: 1,
            seriesType: 1,
            status: 6,
            seriesPoolBound: false,
            seriesPoolCapTracked: false,
            boundPoolId: undefined,
          },
        ],
        receipts: [],
        tsMs: Date.now(),
        source: "live-svm",
      },
    });
    expect(unboundCorruptRedeem.ok).toBe(true);
    expect(submittedTxs.length).toBe(txCountBeforeRedeem + 1);
    const redeemIxAccounts = submittedTxs[txCountBeforeRedeem]!.instructions[0]!.accounts!;
    expect(redeemIxAccounts[redeemIxAccounts.length - 1]!.pubkey).toBe(
      deriveOpAmmPoolPda(1).address.toBase58()
    );

    // Unbound/uncapped 0x85 with pool-bound signer receipt missing boundPoolId omits trailing opAmmPool (avoids on-chain cross-pool revert)
    const unresolvedBoundReceiptRedeem = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "1000000" },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      tranches: snapsR8.tranches,
      genesis: snapsR8.genesis,
      structured: {
        pools: [
          { ...corruptBoundSnap.pools[5]!, poolId: 0, riskGroupId: 0, capInvalid: undefined },
          { ...corruptBoundSnap.pools[5]!, poolId: 5, riskGroupId: 0, capInvalid: undefined },
        ],
        series: [
          {
            ...corruptBoundSnap.series[0]!,
            seriesId: 1,
            seriesType: 1,
            status: 6,
            seriesPoolBound: false,
            seriesPoolCapTracked: false,
            boundPoolId: undefined,
          },
        ],
        receipts: [corruptBoundSnap.receipts[0]!],
        tsMs: Date.now(),
        source: "live-svm",
      },
    });
    expect(unresolvedBoundReceiptRedeem.ok).toBe(true);
    expect(submittedTxs.length).toBe(txCountBeforeRedeem + 2);
    const unresolvedRedeemAccounts = submittedTxs[txCountBeforeRedeem + 1]!.instructions[0]!.accounts!;
    expect(unresolvedRedeemAccounts.length).toBe(13);
    expect(
      unresolvedRedeemAccounts.some(
        (a) =>
          a.pubkey === deriveOpAmmPoolPda(0).address.toBase58() ||
          a.pubkey === deriveOpAmmPoolPda(5).address.toBase58()
      )
    ).toBe(false);

    const capTrackedCorruptOnlyRedeem = await executeStage3ActionViaGateway({
      req: { kind: "redeemStructuredNote", seriesId: 1, amountRaw: "1000000" },
      opcodeHex: "0x85",
      baseUrl: "http://mock.local",
      fetchImpl: gwFetch,
      timeoutMs: 2_000,
      tranches: snapsR8.tranches,
      genesis: snapsR8.genesis,
      structured: {
        pools: [{ ...corruptBoundSnap.pools[0]!, poolId: -1, capInvalid: true }],
        series: [
          {
            ...corruptBoundSnap.series[0]!,
            seriesId: 1,
            seriesType: 1,
            status: 6,
            seriesPoolBound: false,
            seriesPoolCapTracked: true,
            boundPoolId: undefined,
          },
        ],
        receipts: [],
        tsMs: Date.now(),
        source: "live-svm",
      },
    });
    expect(capTrackedCorruptOnlyRedeem.ok).toBe(false);
    expect(capTrackedCorruptOnlyRedeem.summary).toContain("Bound OP-AMM pool telemetry unavailable");
    expect(submittedTxs.length).toBe(txCountBeforeRedeem + 2);

    // 4. Offline applyOfflineAction: 1-share ceiling rejection, req.poolId spillover & paused fail-closed
    resetStage3OfflineStore();
    const offlineSnap = await getStage3StructuredSnapshot({ preferOffline: true });
    // 4a. 1-share ceiling rejection on 100%-full bound capped pool with discounted NAV (< 1.00 USDC)
    offlineSnap.series[0] = {
      ...offlineSnap.series[0]!,
      seriesId: 1,
      riskGroupId: 0,
      navPerShareMicro: "900000",
      totalSharesMinted: "1000000",
      seriesPoolBound: true,
      seriesPoolCapTracked: true,
      boundPoolId: 1,
    };
    offlineSnap.pools[0] = {
      ...offlineSnap.pools[0]!,
      poolId: 1,
      riskGroupId: 0,
      isPaused: false,
      eMlpMicro: "10000000000000",
      maxPoolTvlCapMicro: "20000000000000",
      activeUnderwrittenPrincipalMicro: "20000000000000",
    };
    const oneShareOfflineFail = await submitStage3Action(
      { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1" },
      { preferOffline: true }
    );
    expect(oneShareOfflineFail.ok).toBe(false);
    expect(oneShareOfflineFail.summary).toContain("TVL cap exceeded");

    // 4b. Unbound series with req.poolId=0 lacking headroom spills over to Pool #1
    offlineSnap.series[0] = {
      ...offlineSnap.series[0]!,
      totalSharesMinted: "0",
      bindingActivePrincipalMicro: "0",
      seriesPoolBound: false,
      seriesPoolCapTracked: false,
      boundPoolId: undefined,
      navPerShareMicro: "1000000",
    };
    offlineSnap.pools = [
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 0,
        riskGroupId: 0,
        isPaused: false,
        eMlpMicro: "10000000000000",
        maxPoolTvlCapMicro: "10000000",
        activeUnderwrittenPrincipalMicro: "9500000", // only 500k headroom
      },
      {
        ...createInitialOpAmmPools()[0]!,
        poolId: 1,
        riskGroupId: 0,
        isPaused: false,
        eMlpMicro: "10000000000000",
        maxPoolTvlCapMicro: "50000000",
        activeUnderwrittenPrincipalMicro: "0", // ample headroom
      },
    ];
    const spillOfflineOk = await submitStage3Action(
      {
        kind: "mintStructuredNote",
        seriesId: 1,
        poolId: 0,
        amountRaw: "2000000",
        useRfq: false,
        rfqQuote: { ...baseValidRfq, poolId: 1, winningSource: "MAKER_RFQ", savingsMicro: "50000" },
      },
      { preferOffline: true }
    );
    expect(spillOfflineOk.ok).toBe(true);
    expect(spillOfflineOk.summary).toContain("via OP-AMM");
    const afterSpillSnap = await getStage3StructuredSnapshot({ preferOffline: true });
    expect(afterSpillSnap.pools.find((p) => p.poolId === 0)!.activeUnderwrittenPrincipalMicro).toBe("9500000");
    expect(afterSpillSnap.pools.find((p) => p.poolId === 1)!.activeUnderwrittenPrincipalMicro).toBe("2000000");
    expect(afterSpillSnap.receipts.find((r) => r.seriesId === 1)!.execSource).toBe(0);

    // 4c. Paused pool fail-closed (no unpaused pools for riskGroupId)
    afterSpillSnap.pools = afterSpillSnap.pools.map((p) => ({ ...p, isPaused: true }));
    const pausedOfflineFail = await submitStage3Action(
      { kind: "mintStructuredNote", seriesId: 1, amountRaw: "1000000" },
      { preferOffline: true }
    );
    expect(pausedOfflineFail.ok).toBe(false);
    expect(pausedOfflineFail.summary).toContain("paused");

    // 5. StructuredNoteTicket exact-headroom premium-note mint enabled (estPrincipalMicro vs parsedUsdcMicro)
    const premiumSeries = {
      ...createInitialStructuredSeries()[0]!,
      navPerShareMicro: "1500000", // $1.50/share: $10 deposit -> 6.666666 shares -> estPrincipalMicro = 9_999_999 (<= 9_999_999 headroom!)
    };
    const exactHeadroomHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series: premiumSeries,
        seriesSource: "gateway",
        receipt: null,
        usdcBalanceMicro: 100_000_000n,
        depositUsd: 10,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 100_000_000n,
          activeMicro: 90_000_001n,
          headroomMicro: 9_999_999n,
          utilPct: 90,
          reached: false,
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: async () => ({
          ok: true,
          opcodeHex: "0x82",
          signature: "sig",
          slot: 1,
          cuEstimate: 0,
          driftMicro: "0",
          source: "gateway",
          summary: "ok",
        }),
      })
    );
    expect(exactHeadroomHtml).not.toContain("Exceeds remaining OP-AMM pool cap headroom");
    expect(exactHeadroomHtml).not.toMatch(/structured-mint-cta"[^>]*disabled/);

    const tightExceededHtml = renderToStaticMarkup(
      React.createElement(StructuredNoteTicket, {
        series: premiumSeries,
        seriesSource: "gateway",
        receipt: null,
        usdcBalanceMicro: 100_000_000n,
        depositUsd: 10,
        onChangeDepositUsd: () => {},
        rfqQuote: null,
        poolCapInfo: {
          capMicro: 100_000_000n,
          activeMicro: 90_000_002n,
          headroomMicro: 9_999_998n,
          utilPct: 90,
          reached: false,
        },
        submitting: false,
        xrayMode: false,
        onSubmitAction: async () => ({
          ok: true,
          opcodeHex: "0x82",
          signature: "sig",
          slot: 1,
          cuEstimate: 0,
          driftMicro: "0",
          source: "gateway",
          summary: "ok",
        }),
      })
    );
    expect(tightExceededHtml).toContain("Exceeds remaining OP-AMM pool cap headroom");
    expect(tightExceededHtml).toMatch(/structured-mint-cta"[^>]*disabled/);

    resetStage3OfflineStore();
  });
});
