import { describe, expect, test } from "bun:test";
import {
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  RESOLUTION_NON_PARAMETRIC_DCR,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import {
  VERDICT_DEFAULT_PANEL_MODELS,
  buildVerdictEvidenceBundle,
  buildVerdictRequestPayload,
  verdictSha256Hex,
  type VerdictHardwareAttestation,
  type VerdictModelVoteInput,
} from "@meridian/sdk/verdict";
import { ONE_Q64 } from "@meridian/sdk/q64";
import { VerdictTeePanelCoordinator } from "../src/dcr/verdict-panel";
import { sha256Bytes } from "../src/dcr/attestation";
import type { DcrMarketSnapshot } from "../src/dcr/relay";
import { planSimplexRebalances } from "../src/simplex/simplex-arb";

const VERIFIED_HW: VerdictHardwareAttestation = {
  signatureValid: true,
  tdxQuoteValid: true,
  tdDebugDisabled: true,
  rtmrReplayOk: true,
  measurementAllowlisted: true,
  nrasJwtValid: true,
  nrasNonceMatched: true,
  nrasDbgstatDisabled: true,
  nrasSecbootEnabled: true,
  signerMatchesAttestation: true,
  tcbStatus: "UpToDate",
};

function makeSnap(marketId: number, specCanonicalJson: string, vwapBps = 5_000): DcrMarketSnapshot {
  const pk = new Uint8Array(32).fill(marketId & 0xff);
  return {
    marketId,
    marketPubkeyStr: `Mkt${marketId}`,
    marketPubkeyBytes: pk,
    resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
    dcrState: 0,
    marketStatus: MARKET_STATUS_ACTIVE,
    expiryTsS: 1_780_000_000n,
    lastLazerTsUs: 1_780_000_100_000_000n,
    resolutionSpecHash: sha256Bytes(specCanonicalJson),
    vwapPrice300sBps: vwapBps,
    openInterestLots: 500n,
    oiWindowStartLots: 500n,
    fastTrackUnlockTsS: 0n,
    proposedOutcomeBps: 0,
  };
}

function makeVotes(
  marketId: number,
  round: number,
  rules: string,
  evidenceCanonicalJson: string,
  outcomes: readonly [string, string, string]
): VerdictModelVoteInput[] {
  return VERDICT_DEFAULT_PANEL_MODELS.map((model, idx) => ({
    model,
    requestRaw: buildVerdictRequestPayload({
      model,
      marketId,
      round,
      rules,
      evidenceCanonicalJson,
    }).requestRaw,
    responseRaw: JSON.stringify({
      choices: [
        {
          finish_reason: "stop",
          message: {
            role: "assistant",
            content: JSON.stringify({
              outcome: outcomes[idx]!,
              quotes: ["Official result confirmed."],
              reasoning: "Confirmed by 2 independent sources.",
              confidence: 0.99,
            }),
          },
        },
      ],
    }),
    attestation: VERIFIED_HW,
  }));
}

describe("V7.6 Keeper Mesh: Verdict TEE AI Panel Coordinator & Categorical Simplex DCR Arb", () => {
  const rules =
    "Resolves YES if the named club wins the 2026 UEFA Champions League Final per UEFA.com and ESPN by 2026-06-05T23:59:00Z UTC.";
  const evidence = {
    question: "Who will win the 2026 UEFA Champions League Final?",
    rules,
    marketEndUtcIso: "2026-06-05T23:59:00Z",
    candidates: ["Real Madrid", "Arsenal", "Other / Field"],
    sourceSnapshots: [
      {
        url: "https://www.uefa.com/uefachampionsleague/final",
        fetchedAtIso: "2026-06-01T22:10:00Z",
        sha256Hex: verdictSha256Hex("UEFA Final: Arsenal 2-0 Real Madrid"),
        text: "UEFA Final: Arsenal 2-0 Real Madrid",
      },
      {
        url: "https://www.espn.com/soccer/report/final",
        fetchedAtIso: "2026-06-01T22:11:00Z",
        sha256Hex: verdictSha256Hex("ESPN: Arsenal lifts UEFA Champions League trophy"),
        text: "ESPN: Arsenal lifts UEFA Champions League trophy",
      },
    ],
  };

  test("single event: TOO_EARLY defers without 0x21; upset YES triggers 5-of-5 MERIDIAN_DCR_V1 quorum with evidence hash", () => {
    const coord = new VerdictTeePanelCoordinator();
    const specJson = JSON.stringify({ version: "ResolutionSpecV2", marketId: 32900, rules });
    // VWAP at 10% (1000 bps) -> YES (10000 bps) has |10000 - 1000| = 9000 > 7500 -> escalates to 5-of-5 TEE quorum!
    const snap = makeSnap(32900, specJson, 1_000);
    const builtBundle = buildVerdictEvidenceBundle(evidence);

    const earlyRes = coord.evaluateAndBuildSingleProposal({
      market: snap,
      round: 1,
      rulesText: rules,
      specCanonicalJson: specJson,
      evidence,
      votes: makeVotes(32900, 1, rules, builtBundle.canonicalJson, [
        "TOO_EARLY",
        "TOO_EARLY",
        "TOO_EARLY",
      ]),
    });
    expect(earlyRes.status).toBe("TOO_EARLY");
    expect(earlyRes.dcrPackage).toBeNull();
    expect(earlyRes.nextRound).toBe(2);
    expect(coord.totalTooEarlyDeferrals).toBe(1);

    const yesRes = coord.evaluateAndBuildSingleProposal({
      market: snap,
      round: 2,
      rulesText: rules,
      specCanonicalJson: specJson,
      evidence,
      votes: makeVotes(32900, 2, rules, builtBundle.canonicalJson, ["YES", "YES", "YES"]),
    });
    expect(yesRes.status).toBe("PROPOSED");
    expect(yesRes.dcrPackage).not.toBeNull();
    expect(yesRes.dcrPackage!.quorumCount).toBe(5);
    expect(yesRes.dcrPackage!.escalatedToUnanimous5Of5).toBe(true);
    expect(yesRes.dcrPackage!.outcomeBps).toBe(10_000);
    expect(Buffer.from(yesRes.dcrPackage!.evidenceHash).toString("hex")).toBe(
      builtBundle.evidenceBundleHashHex
    );
  });

  test("categorical Simplex cluster: orders winner leg FIRST (10000 bps) followed by all N-1 losers (0 bps)", () => {
    const coord = new VerdictTeePanelCoordinator();
    const labels = ["Real Madrid", "Arsenal", "Other / Field"] as const;
    const builtBundle = buildVerdictEvidenceBundle(evidence);
    const candidates = labels.map((label, idx) => {
      const mId = 33000 + idx;
      const specJson = JSON.stringify({ version: "ResolutionSpecV2", marketId: mId, candidate: label });
      const outcomes: readonly [string, string, string] =
        idx === 1 ? ["YES", "YES", "YES"] : ["NO", "NO", "NO"];
      return {
        market: makeSnap(mId, specJson, 3_333),
        candidateIdx: idx,
        candidateLabel: label,
        rulesText: rules,
        specCanonicalJson: specJson,
        evidence,
        votes: makeVotes(mId, 1, rules, builtBundle.canonicalJson, outcomes),
      };
    });

    const res = coord.evaluateAndBuildClusterProposals({ round: 1, candidates });
    expect(res.status).toBe("PROPOSED_CLUSTER");
    expect(res.clusterDecision.winnerIdx).toBe(1);
    expect(res.clusterDecision.winnerLabel).toBe("Arsenal");
    expect(res.orderedPackages).toHaveLength(3);
    expect(res.orderedPackages[0]!.marketId).toBe(33001);
    expect(res.orderedPackages[0]!.outcomeBps).toBe(10_000);
    expect(res.orderedPackages[1]!.outcomeBps).toBe(0);
    expect(res.orderedPackages[2]!.outcomeBps).toBe(0);
  });

  test("planSimplexRebalances includes Categorical DCR Simplex clusters even when lastLazerTsUs is 0n", () => {
    const anchorId = 33100;
    const mk = (idx: number, probBps: number): MarketStateAccount =>
      ({
        marketId: anchorId + idx,
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        marketStatus: MARKET_STATUS_ACTIVE,
        resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
        dcrState: 0,
        orEnabled: false,
        orZOffsetQ64: 0n,
        isSimplexMarket: true,
        simplexGroupId: anchorId,
        simplexNOutcomes: 3,
        simplexOutcomeIdx: idx,
        simplexAnchorMktId: anchorId,
        simplexFlags: 1,
        simplexEmergencyVoid: false,
        isEmergencyVoided: false,
        simplexResolvedNoMask: 0,
        simplexInitMask: 0b111,
        simplexNetCompleteSetsLots: 0n,
        isMicroSlab: true,
        lastLazerTsUs: 0n,
        expiryTsS: 1_900_000_000n,
        markPriceQ64: (BigInt(probBps) * ONE_Q64) / 10_000n,
        ammYesReserveQ64: 500n * ONE_Q64,
        ammNoReserveQ64: 500n * ONE_Q64,
        ammLEffQ64: 800n * ONE_Q64,
        vaultMintedPairsLots: 1_000n,
      }) as unknown as MarketStateAccount;

    // Skewed probabilities sum to 135% (55% + 40% + 40%) -> must produce a MINT_SELL rebalance plan!
    const plans = planSimplexRebalances([mk(0, 5_500), mk(1, 4_000), mk(2, 4_000)], {
      nowTsS: 1_760_000_000n,
      minSurplusMicroUsdc: 1n,
    });
    expect(plans).toHaveLength(1);
    expect(plans[0]!.simplexGroupId).toBe(anchorId);
    expect(plans[0]!.direction).toBe("MINT_SELL");
  });

  test("escalates cleanly to AMBIGUOUS on rulesText vs evidence.rules mismatch or tampered cluster specCanonicalJson without partial proposals", () => {
    const coord = new VerdictTeePanelCoordinator();
    const builtBundle = buildVerdictEvidenceBundle(evidence);
    const specJson = JSON.stringify({ version: "ResolutionSpecV2", marketId: 33200 });
    const snap = makeSnap(33200, specJson, 5_000);

    // 1. Mismatched rulesText vs evidence.rules -> AMBIGUOUS
    const badRulesRes = coord.evaluateAndBuildSingleProposal({
      market: snap,
      round: 1,
      rulesText: "Completely different rules text than what was placed in evidence.rules!",
      specCanonicalJson: specJson,
      evidence,
      votes: makeVotes(33200, 1, rules, builtBundle.canonicalJson, ["YES", "YES", "YES"]),
    });
    expect(badRulesRes.status).toBe("AMBIGUOUS");
    expect(badRulesRes.dcrPackage).toBeNull();
    expect(coord.totalVerifiedProposals).toBe(0);

    // 2. Tampered specCanonicalJson on leg #2 of a 3-leg cluster -> clean AMBIGUOUS, 0 packages, no throw!
    const labels = ["Real Madrid", "Arsenal", "Other / Field"] as const;
    const candidates = labels.map((label, idx) => {
      const mId = 33300 + idx;
      const realSpec = JSON.stringify({ version: "ResolutionSpecV2", marketId: mId, candidate: label });
      const outcomes: readonly [string, string, string] =
        idx === 0 ? ["YES", "YES", "YES"] : ["NO", "NO", "NO"];
      return {
        market: makeSnap(mId, realSpec, 3_333),
        candidateIdx: idx,
        candidateLabel: label,
        rulesText: rules,
        specCanonicalJson: idx === 2 ? JSON.stringify({ tampered: true }) : realSpec,
        evidence,
        votes: makeVotes(mId, 1, rules, builtBundle.canonicalJson, outcomes),
      };
    });
    const clusterRes = coord.evaluateAndBuildClusterProposals({ round: 1, candidates });
    expect(clusterRes.status).toBe("AMBIGUOUS");
    expect(clusterRes.escalateToCouncil).toBe(true);
    expect(clusterRes.orderedPackages).toHaveLength(0);
    expect(coord.totalVerifiedProposals).toBe(0);
  });
});
