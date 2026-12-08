import { describe, expect, test } from "bun:test";
import {
  VERDICT_DEFAULT_PANEL_MODELS,
  VERDICT_PROMPT_TEMPLATE_HASH_HEX,
  VERDICT_REQUIRED_SEED,
  VERDICT_SYSTEM_PROMPT_V1,
  buildVerdictEvidenceBundle,
  buildVerdictHeader,
  buildVerdictRequestPayload,
  evaluateCategoricalClusterVerdict,
  evaluateHardwareTrustLabel,
  evaluateVerdictPanelDecision,
  lintResolutionRules,
  parseVerdictModelResponse,
  validateVerdictRequestAllowlist,
  verdictSha256Hex,
  type VerdictHardwareAttestation,
  type VerdictModelVoteInput,
} from "../src/verdict.js";

function makeVerifiedAttestation(
  overrides: Partial<VerdictHardwareAttestation> = {}
): VerdictHardwareAttestation {
  return {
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
    ...overrides,
  };
}

function makeModelResponse(
  outcome: string,
  extra?: { finishReason?: string; fenced?: boolean; extraProse?: string }
): string {
  const inner = JSON.stringify({
    outcome,
    quotes: ["Official UEFA final report: Real Madrid won 2-1."],
    reasoning: "Both UEFA.com and ESPN confirm Real Madrid won the final.",
    confidence: 0.99,
  });
  const content = extra?.fenced
    ? `\`\`\`json\n${inner}\n\`\`\``
    : extra?.extraProse
      ? `${extra.extraProse} ${inner}`
      : inner;
  return JSON.stringify({
    choices: [
      {
        finish_reason: extra?.finishReason ?? "stop",
        message: { role: "assistant", content },
      },
    ],
  });
}

describe("V7.6 Verdict Rule Linter (12 deterministic heuristics)", () => {
  test("passes clean multi-source categorical sports spec with score 100 and 0 flags", () => {
    const rep = lintResolutionRules({
      question: "Who will win the 2026 UEFA Champions League Final?",
      rules:
        "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com and ESPN by 2026-06-05T23:59:00Z UTC. All other clubs resolve NO.",
      sources: [
        "https://www.uefa.com/uefachampionsleague/",
        "https://www.espn.com/soccer/league/_/name/uefa.champions",
      ],
      cutoffUtcIso: "2026-06-05T23:59:00Z",
      candidates: ["Real Madrid", "Arsenal", "PSG", "Bayern Munich", "Other / Field"],
    });
    expect(rep.passed).toBe(true);
    expect(rep.flagged).toBe(false);
    expect(rep.score).toBe(100);
    expect(rep.flags).toEqual([]);
  });

  test("flags subjective qualifiers, missing sources, self-referential rules, short text, and duplicate candidates", () => {
    const rep = lintResolutionRules({
      question: "Will team win soon?",
      rules: "Significant win per community vote",
      sources: [],
      candidates: ["Arsenal", "arsenal"],
    });
    expect(rep.passed).toBe(false);
    const ids = rep.flags.map((f) => f.id);
    expect(ids).toContain("missing_source");
    expect(ids).toContain("subjective_qualifier");
    expect(ids).toContain("self_referential");
    expect(ids).toContain("empty_or_short");
    expect(ids).toContain("vague_time_window");
    expect(ids).toContain("duplicate_or_empty_candidates");
  });

  test("warns with medium severity when only a single authoritative source domain is supplied", () => {
    const rep = lintResolutionRules({
      question: "Will the Fed cut rates by >= 25 bps?",
      rules:
        "Resolves YES if the official Federal Reserve FOMC statement announces a target range reduction of at least 25 bps by 2026-12-20T23:59:00Z UTC.",
      sources: [
        "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
        "https://federalreserve.gov/newsevents/pressreleases.htm",
      ],
      cutoffUtcIso: "2026-12-20T23:59:00Z",
    });
    expect(rep.passed).toBe(true); // medium warning does not hard-block
    expect(rep.flags.map((f) => f.id)).toEqual(["single_source_only"]);
  });
});

describe("V7.6 Verdict Request Allowlist, Strict Parser & Hardware Trust Labels", () => {
  const rules = "Resolves YES if Real Madrid wins the 2026 UEFA Champions League Final per UEFA.com and ESPN.";
  const bundle = buildVerdictEvidenceBundle({
    question: "Will Real Madrid win the 2026 UEFA Champions League?",
    rules,
    marketEndUtcIso: "2026-06-05T23:59:00Z",
    candidates: ["Real Madrid", "Arsenal", "Other"],
    sourceSnapshots: [
      {
        url: "https://www.uefa.com/uefachampionsleague/match/final",
        fetchedAtIso: "2026-06-01T22:15:00Z",
        sha256Hex: verdictSha256Hex("UEFA Final: Real Madrid 2-1 Arsenal"),
        text: "UEFA Final: Real Madrid 2-1 Arsenal",
      },
      {
        url: "https://www.espn.com/soccer/report/_/gameId/999",
        fetchedAtIso: "2026-06-01T22:16:00Z",
        sha256Hex: verdictSha256Hex("ESPN Report: Real Madrid beats Arsenal 2-1 to lift trophy"),
        text: "ESPN Report: Real Madrid beats Arsenal 2-1 to lift trophy",
      },
    ],
  });

  test("re-derives VERDICT/1 header byte-for-byte and blocks request steering params (logit_bias, max_tokens)", () => {
    const built = buildVerdictRequestPayload({
      model: VERDICT_DEFAULT_PANEL_MODELS[0],
      marketId: 32800,
      round: 1,
      rules,
      evidenceCanonicalJson: bundle.canonicalJson,
    });
    expect(built.promptTemplateHashHex).toBe(VERDICT_PROMPT_TEMPLATE_HASH_HEX);
    expect(built.headerLine).toBe(
      buildVerdictHeader({
        marketId: 32800,
        round: 1,
        rulesHashHex: verdictSha256Hex(rules),
        promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
        evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      })
    );
    expect(
      validateVerdictRequestAllowlist({
        requestRaw: built.requestRaw,
        expectedModel: VERDICT_DEFAULT_PANEL_MODELS[0],
        marketId: 32800,
        round: 1,
        expectedRulesHashHex: built.rulesHashHex,
        expectedPromptTemplateHashHex: built.promptTemplateHashHex,
        expectedEvidenceBundleHashHex: built.evidenceBundleHashHex,
      })
    ).toEqual({ ok: true });

    // Smuggling logit_bias or max_tokens MUST be rejected!
    const parsed = JSON.parse(built.requestRaw) as Record<string, unknown>;
    const steered = JSON.stringify({ ...parsed, logit_bias: { "123": 100 } });
    expect(
      validateVerdictRequestAllowlist({
        requestRaw: steered,
        expectedModel: VERDICT_DEFAULT_PANEL_MODELS[0],
        marketId: 32800,
        round: 1,
        expectedRulesHashHex: built.rulesHashHex,
        expectedPromptTemplateHashHex: built.promptTemplateHashHex,
        expectedEvidenceBundleHashHex: built.evidenceBundleHashHex,
      }).ok
    ).toBe(false);

    const wrongSeed = JSON.stringify({ ...parsed, seed: VERDICT_REQUIRED_SEED + 1 });
    expect(
      validateVerdictRequestAllowlist({
        requestRaw: wrongSeed,
        expectedModel: VERDICT_DEFAULT_PANEL_MODELS[0],
        marketId: 32800,
        round: 1,
        expectedRulesHashHex: built.rulesHashHex,
        expectedPromptTemplateHashHex: built.promptTemplateHashHex,
        expectedEvidenceBundleHashHex: built.evidenceBundleHashHex,
      }).ok
    ).toBe(false);
  });

  test("strictly parses raw JSON or single ```json fence and rejects prose or length-truncated responses", () => {
    expect(parseVerdictModelResponse(makeModelResponse("YES"))?.outcome).toBe("YES");
    expect(parseVerdictModelResponse(makeModelResponse("TOO_EARLY", { fenced: true }))?.outcome).toBe(
      "TOO_EARLY"
    );
    expect(parseVerdictModelResponse(makeModelResponse("YES", { extraProse: "Sure:" }))).toBeNull();
    expect(parseVerdictModelResponse(makeModelResponse("YES", { finishReason: "length" }))).toBeNull();
    expect(parseVerdictModelResponse(makeModelResponse("MAYBE"))).toBeNull();
  });

  test("evaluates 3-tier hardware trust labels honestly", () => {
    expect(evaluateHardwareTrustLabel(makeVerifiedAttestation())).toBe("hardware_verified");
    expect(
      evaluateHardwareTrustLabel(makeVerifiedAttestation({ tdDebugDisabled: false }))
    ).toBe("signature_valid_hw_pending");
    expect(
      evaluateHardwareTrustLabel(makeVerifiedAttestation({ nrasSecbootEnabled: false }))
    ).toBe("signature_valid_hw_pending");
    expect(
      evaluateHardwareTrustLabel(makeVerifiedAttestation({ tcbStatus: "OutOfDate" }))
    ).toBe("signature_valid_hw_pending");
    expect(
      evaluateHardwareTrustLabel(makeVerifiedAttestation({ signatureValid: false }))
    ).toBe("unverified");
  });

  test("panel handles YES consensus, TOO_EARLY deferral, single-source AMBIGUOUS escalation, and categorical 1-of-N winner", () => {
    const buildVotes = (outcomes: readonly [string, string, string]): VerdictModelVoteInput[] =>
      VERDICT_DEFAULT_PANEL_MODELS.map((model, i) => ({
        model,
        requestRaw: buildVerdictRequestPayload({
          model,
          marketId: 32800,
          round: 1,
          rules,
          evidenceCanonicalJson: bundle.canonicalJson,
          systemPrompt: VERDICT_SYSTEM_PROMPT_V1,
        }).requestRaw,
        responseRaw: makeModelResponse(outcomes[i]!),
        attestation: makeVerifiedAttestation(),
      }));

    // 1. Unanimous YES with 2 independent sources -> propose_dcr (10_000 bps)
    const yesDec = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: bundle.independentDomains,
      votes: buildVotes(["YES", "YES", "YES"]),
    });
    expect(yesDec.decision).toBe("YES");
    expect(yesDec.action).toBe("propose_dcr");
    expect(yesDec.outcomeBps).toBe(10_000);
    expect(yesDec.canSubmitDcrFastTrack).toBe(true);

    // 2. TOO_EARLY -> defer_next_round (round 2), ZERO DCR submission!
    const earlyDec = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: bundle.independentDomains,
      votes: buildVotes(["TOO_EARLY", "TOO_EARLY", "NO"]),
    });
    expect(earlyDec.decision).toBe("TOO_EARLY");
    expect(earlyDec.action).toBe("defer_next_round");
    expect(earlyDec.nextRound).toBe(2);
    expect(earlyDec.canSubmitDcrFastTrack).toBe(false);

    // 3. Single source domain ONLY -> forced AMBIGUOUS escalation even if models say YES!
    const singleSrcDec = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: ["uefa.com"],
      votes: buildVotes(["YES", "YES", "YES"]),
    });
    expect(singleSrcDec.decision).toBe("AMBIGUOUS");
    expect(singleSrcDec.action).toBe("escalate_human_council");
    expect(singleSrcDec.canSubmitDcrFastTrack).toBe(false);

    // 4. Categorical Simplex cluster consistency: exact 1 winner -> winner ordered FIRST
    const noDec = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: bundle.independentDomains,
      votes: buildVotes(["NO", "NO", "NO"]),
    });
    const clusterOk = evaluateCategoricalClusterVerdict([
      { marketId: 32800, candidateIdx: 0, candidateLabel: "Arsenal", panelDecision: noDec },
      { marketId: 32801, candidateIdx: 1, candidateLabel: "Real Madrid", panelDecision: yesDec },
      { marketId: 32802, candidateIdx: 2, candidateLabel: "Other / Field", panelDecision: noDec },
    ]);
    expect(clusterOk.decision).toBe("SETTLE_WINNER");
    expect(clusterOk.winnerIdx).toBe(1);
    expect(clusterOk.orderedSettlements[0]?.marketId).toBe(32801);
    expect(clusterOk.orderedSettlements[0]?.outcomeBps).toBe(10_000);
    expect(clusterOk.orderedSettlements.slice(1).every((s) => s.outcomeBps === 0)).toBe(true);

    // 5. Double-YES contradiction MUST escalate to Human Council (0 invented winners!)
    const doubleYes = evaluateCategoricalClusterVerdict([
      { marketId: 32800, candidateIdx: 0, candidateLabel: "Arsenal", panelDecision: yesDec },
      { marketId: 32801, candidateIdx: 1, candidateLabel: "Real Madrid", panelDecision: yesDec },
    ]);
    expect(doubleYes.decision).toBe("AMBIGUOUS");
    expect(doubleYes.action).toBe("escalate_human_council");

    // 6. Adversarial checks: subdomain spoofing, NaN quorum bypass, extra response keys, forged sha256, non-contiguous indices
    const spoofedSubdomains = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: ["en.uefa.com", "stats.uefa.com"],
      votes: buildVotes(["YES", "YES", "YES"]),
    });
    expect(spoofedSubdomains.independentSourceDomains).toEqual(["uefa.com"]);
    expect(spoofedSubdomains.decision).toBe("AMBIGUOUS");
    expect(spoofedSubdomains.canSubmitDcrFastTrack).toBe(false);

    const nanBypass = evaluateVerdictPanelDecision({
      marketId: 32800,
      round: 1,
      rulesHashHex: verdictSha256Hex(rules),
      evidenceBundleHashHex: bundle.evidenceBundleHashHex,
      independentSourceDomains: ["uefa.com"],
      votes: [],
      minPanelQuorum: Number.NaN,
      minIndependentSources: Number.NaN,
    });
    expect(nanBypass.decision).toBe("AMBIGUOUS");
    expect(nanBypass.canSubmitDcrFastTrack).toBe(false);

    const nonContiguous = evaluateCategoricalClusterVerdict([
      { marketId: 32800, candidateIdx: 0, candidateLabel: "Arsenal", panelDecision: yesDec },
      { marketId: 32805, candidateIdx: 5, candidateLabel: "Real Madrid", panelDecision: noDec },
    ]);
    expect(nonContiguous.decision).toBe("AMBIGUOUS");

    const dupMarketId = evaluateCategoricalClusterVerdict([
      { marketId: 32800, candidateIdx: 0, candidateLabel: "Arsenal", panelDecision: yesDec },
      { marketId: 32800, candidateIdx: 1, candidateLabel: "Real Madrid", panelDecision: noDec },
    ]);
    expect(dupMarketId.decision).toBe("AMBIGUOUS");
  });

  test("blocks subdomain spoofing, IP/localhost URLs, forged snapshot sha256, extra JSON keys, and out-of-range confidence", () => {
    // Subdomain spoofing in linter collapses to 1 registrable domain
    const subLint = lintResolutionRules({
      question: "Who will win the 2026 UEFA Champions League Final?",
      rules:
        "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com by 2026-06-05T23:59:00Z UTC.",
      sources: ["https://en.uefa.com/match", "https://stats.uefa.com/match"],
      cutoffUtcIso: "2026-06-05T23:59:00Z",
    });
    expect(subLint.flags.map((f) => f.id)).toContain("single_source_only");

    // IP literal & http:// blocked as high severity
    const ipLint = lintResolutionRules({
      question: "Who will win the 2026 UEFA Champions League Final?",
      rules:
        "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com by 2026-06-05T23:59:00Z UTC.",
      sources: ["https://127.0.0.1/match", "http://uefa.com/match"],
      cutoffUtcIso: "2026-06-05T23:59:00Z",
    });
    expect(ipLint.passed).toBe(false);
    expect(ipLint.flags.map((f) => f.id)).toContain("invalid_source_url");

    // Multi-part public suffix (bbc.co.uk vs reuters.com) stays distinct while news.bbc.co.uk == sport.bbc.co.uk
    const ukBundle = buildVerdictEvidenceBundle({
      question: "Test UK domains",
      rules,
      marketEndUtcIso: "2026-06-05T23:59:00Z",
      sourceSnapshots: [
        { url: "https://news.bbc.co.uk/sport", fetchedAtIso: "2026-06-01T22:00:00Z", sha256Hex: "", text: "A" },
        { url: "https://sport.bbc.co.uk/football", fetchedAtIso: "2026-06-01T22:00:00Z", sha256Hex: "", text: "B" },
      ],
    });
    expect(ukBundle.independentDomains).toEqual(["bbc.co.uk"]);

    // Forged snapshot sha256 MUST throw
    expect(() =>
      buildVerdictEvidenceBundle({
        question: "Forged digest",
        rules,
        marketEndUtcIso: "2026-06-05T23:59:00Z",
        sourceSnapshots: [
          {
            url: "https://www.uefa.com/final",
            fetchedAtIso: "2026-06-01T22:00:00Z",
            sha256Hex: "0".repeat(64),
            text: "Real text does not match zero hash",
          },
        ],
      })
    ).toThrow(/sha256Hex mismatch/);

    // Extra keys & out-of-range confidence MUST be rejected by strict parser
    const wrap = (inner: unknown) =>
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: JSON.stringify(inner) } }],
      });
    expect(
      parseVerdictModelResponse(wrap({ outcome: "YES", quotes: [], reasoning: "ok", confidence: 0.9, extra: 1 }))
    ).toBeNull();
    expect(
      parseVerdictModelResponse(wrap({ outcome: "YES", quotes: [], reasoning: "ok", confidence: 1.5 }))
    ).toBeNull();
    expect(
      parseVerdictModelResponse(wrap({ outcome: "YES", quotes: [], reasoning: "ok", confidence: -0.1 }))
    ).toBeNull();
    expect(
      parseVerdictModelResponse(wrap({ outcome: "YES", quotes: [123], reasoning: "ok", confidence: 0.5 }))
    ).toBeNull();
  });
});
