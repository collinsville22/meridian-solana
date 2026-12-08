import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Router } from "wouter";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  COMPARE_GREATER_OR_EQUAL,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  MICRO_MIN_BOND_MICRO_USDC,
  RESOLUTION_NON_PARAMETRIC_DCR,
  SLAB_ALLOC_TX_COUNT,
} from "@meridian/sdk/codecs";
import { encodeInitMarketAndSlabIx } from "@meridian/sdk/instructions";
import { deriveMarketStatePda, deriveOrderbookSlabPda } from "@meridian/sdk/pda";
import { VERDICT_PROMPT_TEMPLATE_HASH_HEX } from "@meridian/sdk/verdict";
import {
  MULTI_CHOICE_EVENT_TEMPLATES,
  buildCreateMarketPlan,
  computeCreationCosts,
  computePmAmmInitSeedMicroUsdc,
  createDefaultDraft,
  lintCommunityEventDraft,
  validateCategoricalCandidates,
  validateCreateMarketDraft,
} from "../src/components/create/createPresets";
import { PredictEventPage } from "../src/components/predict/PredictEventPage";
import { PredictFeedPage } from "../src/components/predict/PredictFeedPage";
import type { DcrExplorerDto, ExtendedMarketDto } from "../src/engine/apiTypes";
import { classifyCommunityMarketType } from "../src/engine/microSlabActions";
import { DepthRailProvider } from "../src/hooks/useDepthRail";

const PROGRAM_ID = new PublicKey("6MG9LpT68pfPiTFymK6jpk7qdjikvHesoYuCUh2TxtZG");
const Q64 = 1n << 64n;
const NOW_S = 1_760_000_000;

function makeCategoricalClusterMarkets(anchorId = 0x8400): ExtendedMarketDto[] {
  const teams = [
    { label: "Real Madrid", bps: 2_400 },
    { label: "Arsenal", bps: 1_900 },
    { label: "Barcelona", bps: 1_800 },
    { label: "PSG", bps: 1_600 },
    { label: "Bayern Munich", bps: 1_300 },
    { label: "Other / Field", bps: 1_000 },
  ];
  return teams.map((t, idx) => {
    const mId = anchorId + idx;
    return {
      marketId: mId,
      pubkey: deriveMarketStatePda(mId, PROGRAM_ID).address.toBase58(),
      slabPubkey: deriveOrderbookSlabPda(mId, PROGRAM_ID).address.toBase58(),
      usdcVaultPubkey: Keypair.generate().publicKey.toBase58(),
      symbol: `UCL-O${idx + 1}-${anchorId}`,
      title: `Who will win the 2026 UEFA Champions League Final?: ${t.label}`,
      slug: `ucl-2026-${anchorId}`,
      category: "Sports",
      isCommunity: true,
      clusterHeading: "Who will win the 2026 UEFA Champions League Final?",
      outcomeLabel: t.label,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      marketStatus: MARKET_STATUS_ACTIVE,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      markPriceQ64: ((BigInt(t.bps) * Q64) / 10_000n).toString(),
      indexPriceQ64: ((BigInt(t.bps) * Q64) / 10_000n).toString(),
      parametricStrikeQ64: "0",
      expiryTsS: NOW_S + 86_400 * 30,
      ammScoreZQ64: "0",
      ammLEffQ64: (200n * Q64).toString(),
      ammL0Q64: (200n * Q64).toString(),
      ammDynamicFeeBps: 30,
      dEffMicroUsdc: "25000000000",
      openInterestLots: "250",
      vaultConservationOk: true,
      totalVaultUsdcMicro: "25000000000",
      simplex: {
        groupId: anchorId,
        nOutcomes: teams.length,
        outcomeIdx: idx,
        anchorMktId: anchorId,
        flags: 1,
        resolvedNoMask: 0,
        winnerIdx: 255,
        netCompleteSetsLots: "0",
        initMask: (1 << teams.length) - 1,
      },
      microSlab: {
        isolated: true,
        graduated: false,
        windDown: false,
        flags: 1,
        modeFlags: 1,
        creatorMarginKeyPrefix: "0x1",
        bondMicroUsdc: idx === 0 ? "500000000" : "0",
        creatorFeeAccruedMicro: "0",
        cumRealFeesMicro: "0",
        isoPoolMicro: "0",
        uncoveredLossMicro: "0",
        gradLastCkptTsS: 0,
        minDepthKusd: 0,
        gradCkptCount: 0,
        gradMinCkpts: 73,
        gradMinRealFeesMicro: "2500000000",
      },
    };
  });
}

describe("MERIDIAN V7.6 — Multi-Choice Categorical Real-World Events & Verdict TEE Resolution UI", () => {
  const creator = Keypair.generate().publicKey.toBase58();

  test("validateCategoricalCandidates enforces 2..8 unique outcomes and exact 10,000 bps normalization", () => {
    expect(validateCategoricalCandidates([{ label: "Only One", initProbPct: 100 }]).ok).toBe(false);
    expect(
      validateCategoricalCandidates([
        { label: "Arsenal", initProbPct: 50 },
        { label: "arsenal", initProbPct: 50 },
      ]).ok
    ).toBe(false);
    expect(
      validateCategoricalCandidates(
        Array.from({ length: 9 }, (_, i) => ({ label: `Team ${i + 1}`, initProbPct: 11 }))
      ).ok
    ).toBe(false);

    const ok = validateCategoricalCandidates(MULTI_CHOICE_EVENT_TEMPLATES[0]!.candidates);
    expect(ok.ok).toBe(true);
    expect(ok.normalized).toHaveLength(6);
    const sumBps = ok.normalized.reduce((acc, c) => acc + c.initProbBps, 0);
    expect(sumBps).toBe(10_000);
  });

  test("buildCreateMarketPlan builds 6x 119B Simplex DCR wire legs ($500 anchor / $0 children) + Verdict V2 metadata", () => {
    const tpl = MULTI_CHOICE_EVENT_TEMPLATES[0]!;
    const draft = createDefaultDraft("predict", [], NOW_S);
    draft.marketType = "community_event";
    draft.eventMode = "multi_choice";
    draft.eventCategory = tpl.category;
    draft.eventTitle = tpl.title;
    draft.eventSourceUrl = tpl.primarySource;
    draft.eventSecondarySourceUrl = tpl.secondarySource;
    draft.eventYesNoCriteria = tpl.criteria;
    draft.eventCandidates = tpl.candidates.map((c) => ({ ...c }));
    draft.eventLpSeedUsd = 100;

    expect(validateCreateMarketDraft(draft, [], NOW_S)).toBeNull();
    const lint = lintCommunityEventDraft(draft);
    expect(lint.passed).toBe(true);
    expect(lint.score).toBe(100);

    const costs = computeCreationCosts(draft);
    expect(costs.legCount).toBe(6);
    expect(costs.bondMicroUsdc).toBe(MICRO_MIN_BOND_MICRO_USDC);
    expect(costs.setupSteps).toBe(SLAB_ALLOC_TX_COUNT * 6);
    const expectedSeedSum = validateCategoricalCandidates(draft.eventCandidates).normalized.reduce(
      (acc, c) => acc + computePmAmmInitSeedMicroUsdc(100n, c.initProbBps),
      0n
    );
    expect(costs.lpSeedTotalMicroUsdc).toBe(expectedSeedSum);

    const ids = [0x8400, 0x8401, 0x8402, 0x8403, 0x8404, 0x8405];
    const plan = buildCreateMarketPlan({
      draft,
      allocatedMarketIds: ids,
      creatorPubkey: creator,
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: [],
      nowTsS: NOW_S,
    });

    expect(plan.legs).toHaveLength(6);
    expect(plan.metadataRecords).toHaveLength(6);
    expect(plan.targetRoute).toContain(`?outcome=${0x8400}`);

    let probSum = 0;
    for (let i = 0; i < 6; i += 1) {
      const leg = plan.legs[i]!;
      const meta = plan.metadataRecords[i]!;
      expect(leg.marketId).toBe(ids[i]!);
      expect(leg.instrumentKind).toBe(INSTRUMENT_BINARY_OUTCOME);
      expect(leg.resolutionKind).toBe(RESOLUTION_NON_PARAMETRIC_DCR);
      expect(leg.comparisonOp).toBe(COMPARE_GREATER_OR_EQUAL);
      expect(leg.riskGroupId).toBe(255);
      expect(leg.pythLazerFeedId).toBe(0);
      expect(leg.parametricStrikeMicroUsdc).toBe(0n);
      expect(leg.simplex).toEqual({
        simplexGroupId: 0x8400,
        simplexNOutcomes: 6,
        simplexOutcomeIdx: i,
        simplexAnchorMarketId: 0x8400,
      });
      expect(leg.microSlab.bondMicroUsdc).toBe(i === 0 ? MICRO_MIN_BOND_MICRO_USDC : 0n);
      probSum += leg.initMarkProbOrPriceBps;

      const wire = encodeInitMarketAndSlabIx({
        ...leg,
        bump: 254,
        vaultBump: 253,
        slabBump: 252,
        initDEffMicroUsdc: 0n,
      });
      expect(wire.byteLength).toBe(119);

      expect(meta.resolutionSpec?.version).toBe("ResolutionSpecV2");
      expect(meta.resolutionSpec?.resolverPanel).toBe("verdict-tdx-nras-v1");
      expect(meta.resolutionSpec?.clusterType).toBe("categorical_simplex");
      expect(meta.resolutionSpec?.sources).toEqual([tpl.primarySource, tpl.secondarySource]);
      expect(meta.resolutionSpec?.promptTemplateHashHex).toBe(VERDICT_PROMPT_TEMPLATE_HASH_HEX);
      expect(meta.resolutionSpec?.allCandidates).toHaveLength(6);
    }
    expect(probSum).toBe(10_000);
  });

  test("validateCreateMarketDraft blocks subjective or self-referential specs via Verdict linter", () => {
    const bad = createDefaultDraft("predict", [], NOW_S);
    bad.marketType = "community_event";
    bad.eventTitle = "Will Acme Corp achieve a significant victory soon?";
    bad.eventSourceUrl = "https://www.reuters.com/business/";
    bad.eventYesNoCriteria =
      "Resolves YES if Acme Corp delivers a significant material outcome according to community vote.";
    const err = validateCreateMarketDraft(bad, [], NOW_S);
    expect(err).not.toBeNull();
    expect(err!).toContain("Resolution rule check");

    // IP literal source URL MUST be rejected upfront by BOTH validator and live Verdict linter
    const ipBad = createDefaultDraft("predict", [], NOW_S);
    ipBad.marketType = "community_event";
    ipBad.eventTitle = "Will UEFA announce the 2026 host stadium before June?";
    ipBad.eventSourceUrl = "https://127.0.0.1/uefa";
    ipBad.eventYesNoCriteria =
      "Resolves YES if UEFA publishes the official 2026 host stadium announcement by cutoff UTC.";
    expect(validateCreateMarketDraft(ipBad, [], NOW_S)).toContain("public https://");
    const ipLint = lintCommunityEventDraft(ipBad);
    expect(ipLint.passed).toBe(false);
    expect(ipLint.flags.some((f) => f.id === "invalid_source_url" && f.severity === "high")).toBe(true);

    // Invalid secondary source URL MUST also trigger invalid_source_url blocker in live Verdict linter
    const secBad = createDefaultDraft("predict", [], NOW_S);
    secBad.marketType = "community_event";
    secBad.eventTitle = "Will UEFA announce the 2026 host stadium before June?";
    secBad.eventSourceUrl = "https://www.uefa.com/uefachampionsleague/";
    secBad.eventSecondarySourceUrl = "http://localhost:8080/fake";
    secBad.eventYesNoCriteria =
      "Resolves YES if UEFA publishes the official 2026 host stadium announcement by cutoff UTC.";
    const secLint = lintCommunityEventDraft(secBad);
    expect(secLint.passed).toBe(false);
    expect(secLint.flags.some((f) => f.id === "invalid_source_url" && f.severity === "high")).toBe(true);

    // Whitespace-variant duplicate candidates MUST be rejected
    const dupWs = validateCategoricalCandidates([
      { label: "Real Madrid", initProbPct: 50 },
      { label: "Real  Madrid", initProbPct: 50 },
    ]);
    expect(dupWs.ok).toBe(false);

    // Long event title (118 chars) + long candidate (60 chars) + long rules (420 chars) MUST stay within metadata_store.ts limits!
    const longDraft = createDefaultDraft("predict", [], NOW_S);
    longDraft.marketType = "community_event";
    longDraft.eventMode = "multi_choice";
    longDraft.eventTitle =
      "Which European football club will officially win the 2026 UEFA Champions League Final tournament in Budapest?";
    longDraft.eventSourceUrl = "https://www.uefa.com/uefachampionsleague/";
    longDraft.eventSecondarySourceUrl = "https://www.espn.com/soccer/";
    longDraft.eventYesNoCriteria =
      "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com and ESPN by cutoff UTC. " +
      "If extra time or penalties occur, the official match winner awarded the trophy by UEFA determines the sole winning candidate. " +
      "All other candidates resolve NO. Uncertified or postponed matches defer via TOO_EARLY; conflicting reports escalate via AMBIGUOUS to Human Council.";
    longDraft.eventCandidates = [
      { label: "Real Madrid Club de Futbol (2026 Official First Team Squad)", initProbPct: 50 },
      { label: "Arsenal Football Club London (2026 Official First Team)", initProbPct: 50 },
    ];
    expect(validateCreateMarketDraft(longDraft, [], NOW_S)).toBeNull();
    const longPlan = buildCreateMarketPlan({
      draft: longDraft,
      allocatedMarketIds: [0x8500, 0x8501],
      creatorPubkey: PublicKey.default.toBase58(),
      subaccountId: 0,
      programId: PROGRAM_ID,
      markets: [],
      nowTsS: NOW_S,
    });
    for (const m of longPlan.metadataRecords) {
      expect(m.title.length).toBeLessThanOrEqual(140);
      expect((m.question ?? "").length).toBeLessThanOrEqual(280);
      expect((m.resolutionSummary ?? "").length).toBeLessThanOrEqual(320);
      expect((m.clusterHeading ?? "").length).toBeLessThanOrEqual(140);
    }
  });

  test("PredictFeedPage, PredictEventPage & classifyCommunityMarketType render Multi-Choice Categorical Event with Verdict TEE Panel", () => {
    const cluster = makeCategoricalClusterMarkets();
    expect(classifyCommunityMarketType(cluster[0]!)).toBe("Multi-Choice Event");

    const feedHtml = renderToStaticMarkup(
      React.createElement(PredictFeedPage, {
        markets: cluster,
        activityEvents: [],
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        onConfirmQuickBet: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(feedHtml).toContain("Multi-Choice");
    expect(feedHtml).toContain("Real Madrid");
    expect(feedHtml).toContain("Bayern Munich");
    expect(feedHtml).toContain("Other / Field");

    const dcr: DcrExplorerDto = {
      marketId: cluster[0]!.marketId,
      symbol: cluster[0]!.symbol,
      title: cluster[0]!.title,
      marketPubkey: cluster[0]!.pubkey,
      resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
      dcrState: 1, // FastTrackPending (to verify Simplex omits Void 50/50 challenge button!)
      marketStatus: MARKET_STATUS_ACTIVE,
      teeQuorumThreshold: 3,
      teeAttestationMask: 0b111,
      teeAttestationCount: 3,
      teeEnclaveSigners: ["Enclave1", "Enclave2", "Enclave3"],
      resolutionSpec: {
        version: "ResolutionSpecV2",
        marketId: cluster[0]!.marketId,
        symbol: cluster[0]!.symbol,
        question: cluster[0]!.title,
        sourceUrl: "https://www.uefa.com/uefachampionsleague/",
        sources: [
          "https://www.uefa.com/uefachampionsleague/",
          "https://www.espn.com/soccer/league/_/name/uefa.champions",
        ],
        selector: "Certified winner === Real Madrid",
        cutoffTsS: cluster[0]!.expiryTsS,
        cutoffUtcIso: "2026-06-05T23:59:00.000Z",
        comparisonOp: "DCR_CATEGORICAL_SIMPLEX",
        thresholdBpsOrValue: "Official winner confirmed by UEFA.com and ESPN.",
        tooEarlyRule: "Defer next round on TOO_EARLY.",
        ambiguousRule: "Escalate to Human Council on AMBIGUOUS.",
        voidCondition: "Emergency Void 1/N after 7d.",
        quorumRule: "Verdict TDX + NRAS -> MERIDIAN 3/5 TEE Quorum",
        rulesHashHex: "a".repeat(64),
        promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
        resolverPanel: "verdict-tdx-nras-v1",
        clusterType: "categorical_simplex",
      },
      resolutionSpecCanonicalJson: null,
      expectedSpecHashHex: "b".repeat(64),
      onChainSpecHashHex: "b".repeat(64),
      hashVerified: true,
      dcrProposer: "Proposer111111111111111111111111111111111",
      dcrChallenger: "",
      dcrEvidenceHashHex: "c".repeat(64),
      proposerBondMicroUsdc: "500000000",
      challengerBondMicroUsdc: "0",
      fastTrackUnlockTsS: NOW_S + 900,
      proposedOutcomeBps: 10_000,
      resolvedOutcomeBps: 0,
      vwapPrice300sBps: 2_400,
      openInterestLots: "250",
      oiWindowStartLots: "250",
    };

    const eventProps = {
      slug: cluster[0]!.slug!,
      markets: cluster,
      margin: null,
      dcr,
      juniorTailVault: null,
      activityEvents: [],
      walletConnected: false,
      submitting: false,
      rebalancingSimplex: false,
      onSelectMarket: () => {},
      onSubmitOrder: async () => {},
      onSubmitAtomicPair: async () => {},
      onRebalanceSimplex: async () => {},
      onChallengeDcr: async () => {},
    };
    const eventHtml = renderToStaticMarkup(
      React.createElement(PredictEventPage, eventProps)
    );
    expect(eventHtml).toContain("Verified Outcome Panel");
    expect(eventHtml).not.toContain("Verdict TEE Panel");

    const deskEventHtml = renderToStaticMarkup(
      React.createElement(
        Router,
        { ssrPath: `/predict/${cluster[0]!.slug!}` },
        React.createElement(
          DepthRailProvider,
          { value: "desk" },
          React.createElement(PredictEventPage, eventProps)
        )
      )
    );
    expect(deskEventHtml).toContain("Verdict TEE Panel (TDX + NRAS)");
    expect(eventHtml).toContain("Real Madrid");
    expect(eventHtml).toContain("Bayern Munich");
    expect(eventHtml).toMatch(/Yes \d+¢ on Real Madrid/);
    expect(eventHtml).toMatch(/No \d+¢ on Arsenal/);
    expect(eventHtml).not.toContain("Void 50/50");

    // Verify default SystemProgram zero pubkey ("111111...1111") and zero bond are hidden when Active (dcrState=0)
    const activeDcrHtml = renderToStaticMarkup(
      React.createElement(PredictEventPage, {
        slug: cluster[0]!.slug!,
        markets: cluster,
        margin: null,
        dcr: {
          ...dcr,
          dcrState: 0,
          dcrProposer: "11111111111111111111111111111111",
          dcrChallenger: "11111111111111111111111111111111",
          proposerBondMicroUsdc: "0",
          challengerBondMicroUsdc: "0",
        },
        juniorTailVault: null,
        activityEvents: [],
        walletConnected: false,
        submitting: false,
        rebalancingSimplex: false,
        onSelectMarket: () => {},
        onSubmitOrder: async () => {},
        onSubmitAtomicPair: async () => {},
        onRebalanceSimplex: async () => {},
      })
    );
    expect(activeDcrHtml).not.toContain("111111\u20261111");
    expect(activeDcrHtml).not.toContain("Result Proposer");
    expect(activeDcrHtml).not.toContain("Dispute Challenger");
  });
});
