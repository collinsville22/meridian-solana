import {
  VERDICT_PROMPT_TEMPLATE_HASH_HEX,
  buildVerdictEvidenceBundle,
  evaluateCategoricalClusterVerdict,
  evaluateVerdictPanelDecision,
  verdictSha256Hex,
  type CategoricalClusterVerdictDecision,
  type VerdictEvidenceBundleInput,
  type VerdictModelVoteInput,
  type VerdictPanelDecision,
} from "@meridian/sdk/verdict";
import { bytesEqual } from "../crypto/ed25519";
import { sha256Bytes, type ResolutionSpecV1 } from "./attestation";
import { DcrEnclaveRelay, type DcrFastTrackPackage, type DcrMarketSnapshot } from "./relay";

export interface VerdictSingleResolutionResult {
  readonly status: "PROPOSED" | "TOO_EARLY" | "AMBIGUOUS";
  readonly panelDecision: VerdictPanelDecision;
  readonly dcrPackage: DcrFastTrackPackage | null;
  readonly evidenceCanonicalJson: string;
  readonly escalateToCouncil: boolean;
  readonly nextRound: number;
}

export interface VerdictClusterCandidateInput {
  readonly market: DcrMarketSnapshot;
  readonly candidateIdx: number;
  readonly candidateLabel: string;
  readonly rulesText: string;
  readonly spec?: ResolutionSpecV1;
  readonly specCanonicalJson?: string;
  readonly evidence: VerdictEvidenceBundleInput;
  readonly votes: readonly VerdictModelVoteInput[];
}

export interface VerdictClusterResolutionResult {
  readonly status: "PROPOSED_CLUSTER" | "TOO_EARLY" | "AMBIGUOUS";
  readonly clusterDecision: CategoricalClusterVerdictDecision;
  readonly candidateDecisions: readonly VerdictPanelDecision[];
  /** Winner-first ordered 0x21 DCR Fast-Track packages (empty on TOO_EARLY / AMBIGUOUS). */
  readonly orderedPackages: readonly DcrFastTrackPackage[];
  readonly escalateToCouncil: boolean;
  readonly nextRound: number;
}

/**
 * Hardware-verified Verdict TEE AI Panel Coordinator bridging `VERDICT/1` multi-model
 * attestations (Intel TDX DCAP + NVIDIA NRAS) into MERIDIAN's `MERIDIAN_DCR_V1` 3-of-5 / 5-of-5
 * Ed25519 quorum (`0x21 SubmitDcrFastTrack`).
 */
export class VerdictTeePanelCoordinator {
  public readonly relay: DcrEnclaveRelay;
  public readonly minPanelQuorum: number;
  public readonly minIndependentSources: number;
  public readonly requireHardwareVerified: boolean;
  public totalTooEarlyDeferrals = 0;
  public totalCouncilEscalations = 0;
  public totalVerifiedProposals = 0;

  constructor(opts: {
    readonly relay?: DcrEnclaveRelay;
    readonly minPanelQuorum?: number;
    readonly minIndependentSources?: number;
    readonly requireHardwareVerified?: boolean;
  } = {}) {
    this.relay = opts.relay ?? new DcrEnclaveRelay();
    this.minPanelQuorum = opts.minPanelQuorum ?? 3;
    this.minIndependentSources = opts.minIndependentSources ?? 2;
    this.requireHardwareVerified = opts.requireHardwareVerified ?? true;
  }

  /**
   * Evaluate a single real-world event round via Verdict TEE Panel.
   * - Never emits `0x21` on `TOO_EARLY` or `AMBIGUOUS`.
   * - Verifies on-chain `MarketState.resolution_spec_hash` before any enclave signs.
   * - Commits canonical `evidence_bundle_hash` directly into the 122B `MERIDIAN_DCR_V1` message.
   */
  public evaluateAndBuildSingleProposal(params: {
    readonly market: DcrMarketSnapshot;
    readonly round: number;
    readonly rulesText: string;
    readonly spec?: ResolutionSpecV1;
    readonly specCanonicalJson?: string;
    readonly evidence: VerdictEvidenceBundleInput;
    readonly votes: readonly VerdictModelVoteInput[];
    readonly promptTemplateHashHex?: string;
    readonly attestationTsS?: bigint;
    readonly trustedEnclaveKeys?: readonly Uint8Array[];
  }): VerdictSingleResolutionResult {
    const builtBundle = buildVerdictEvidenceBundle(params.evidence);
    const rulesHashHex = verdictSha256Hex(params.rulesText);

    const makeAmbiguous = (reason: string): VerdictSingleResolutionResult => {
      this.totalCouncilEscalations += 1;
      return {
        status: "AMBIGUOUS",
        panelDecision: {
          decision: "AMBIGUOUS",
          action: "escalate_human_council",
          outcomeBps: null,
          nextRound: params.round,
          canSubmitDcrFastTrack: false,
          unanimous: false,
          agreementCount: 0,
          validVoteCount: 0,
          rejectedVotes: [],
          validVotes: [],
          independentSourceDomains: builtBundle.independentDomains,
          evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
          rulesHashHex,
          promptTemplateHashHex: params.promptTemplateHashHex ?? VERDICT_PROMPT_TEMPLATE_HASH_HEX,
          reason,
        },
        dcrPackage: null,
        evidenceCanonicalJson: builtBundle.canonicalJson,
        escalateToCouncil: true,
        nextRound: params.round,
      };
    };

    if (params.rulesText.trim() !== params.evidence.rules.trim()) {
      return makeAmbiguous("rulesText mismatch against evidence.rules; refusing to sign mismatched Verdict header");
    }
    if (params.spec?.rulesHashHex && params.spec.rulesHashHex.toLowerCase() !== rulesHashHex) {
      return makeAmbiguous("spec.rulesHashHex mismatch against SHA-256(rulesText)");
    }

    // Pre-verify canonical spec commitment against on-chain `MarketState.resolution_spec_hash`
    if (params.specCanonicalJson !== undefined) {
      const actualHash = sha256Bytes(params.specCanonicalJson);
      if (!bytesEqual(actualHash, params.market.resolutionSpecHash)) {
        return makeAmbiguous(
          "Off-chain resolution spec SHA-256 mismatch vs on-chain MarketState.resolution_spec_hash"
        );
      }
    }

    const panelDecision = evaluateVerdictPanelDecision({
      marketId: params.market.marketId,
      round: params.round,
      rulesHashHex,
      promptTemplateHashHex: params.promptTemplateHashHex ?? VERDICT_PROMPT_TEMPLATE_HASH_HEX,
      evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
      independentSourceDomains: builtBundle.independentDomains,
      votes: params.votes,
      requireHardwareVerified: this.requireHardwareVerified,
      minPanelQuorum: this.minPanelQuorum,
      minIndependentSources: this.minIndependentSources,
    });

    if (panelDecision.decision === "TOO_EARLY") {
      this.totalTooEarlyDeferrals += 1;
      return {
        status: "TOO_EARLY",
        panelDecision,
        dcrPackage: null,
        evidenceCanonicalJson: builtBundle.canonicalJson,
        escalateToCouncil: false,
        nextRound: panelDecision.nextRound,
      };
    }

    if (!panelDecision.canSubmitDcrFastTrack || panelDecision.outcomeBps === null) {
      this.totalCouncilEscalations += 1;
      return {
        status: "AMBIGUOUS",
        panelDecision,
        dcrPackage: null,
        evidenceCanonicalJson: builtBundle.canonicalJson,
        escalateToCouncil: true,
        nextRound: params.round,
      };
    }

    const dcrPackage = this.relay.buildFastTrackProposal({
      market: params.market,
      outcomeBps: panelDecision.outcomeBps,
      evidenceBody: builtBundle.canonicalJson,
      spec: params.spec,
      specCanonicalJson: params.specCanonicalJson,
      attestationTsS: params.attestationTsS,
      trustedEnclaveKeys: params.trustedEnclaveKeys,
    });
    this.totalVerifiedProposals += 1;

    return {
      status: "PROPOSED",
      panelDecision,
      dcrPackage,
      evidenceCanonicalJson: builtBundle.canonicalJson,
      escalateToCouncil: false,
      nextRound: params.round,
    };
  }

  /**
   * Evaluate an entire `2..8`-candidate Categorical Simplex cluster via Verdict TEE Panel.
   * Guarantees exact 1-of-N mutual exclusivity and emits winner-first ordered `0x21` DCR packages
   * so `SIMPLEX_FLAG_WINNER_LOCKED` & `Q_net` migration succeed atomically on-chain.
   */
  public evaluateAndBuildClusterProposals(params: {
    readonly round: number;
    readonly candidates: readonly VerdictClusterCandidateInput[];
    readonly promptTemplateHashHex?: string;
    readonly attestationTsS?: bigint;
    readonly trustedEnclaveKeys?: readonly Uint8Array[];
  }): VerdictClusterResolutionResult {
    const promptHash = params.promptTemplateHashHex ?? VERDICT_PROMPT_TEMPLATE_HASH_HEX;
    const evaluated = params.candidates.map((c) => {
      const builtBundle = buildVerdictEvidenceBundle(c.evidence);
      const rulesHashHex = verdictSha256Hex(c.rulesText);

      const failCandidate = (reason: string): VerdictPanelDecision => ({
        decision: "AMBIGUOUS",
        action: "escalate_human_council",
        outcomeBps: null,
        nextRound: params.round,
        canSubmitDcrFastTrack: false,
        unanimous: false,
        agreementCount: 0,
        validVoteCount: 0,
        rejectedVotes: [],
        validVotes: [],
        independentSourceDomains: builtBundle.independentDomains,
        evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
        rulesHashHex,
        promptTemplateHashHex: promptHash,
        reason,
      });

      if (c.rulesText.trim() !== c.evidence.rules.trim()) {
        return {
          candidate: c,
          builtBundle,
          panelDecision: failCandidate(
            `Candidate "${c.candidateLabel}" rulesText mismatch against evidence.rules`
          ),
        };
      }
      if (c.spec?.rulesHashHex && c.spec.rulesHashHex.toLowerCase() !== rulesHashHex) {
        return {
          candidate: c,
          builtBundle,
          panelDecision: failCandidate(
            `Candidate "${c.candidateLabel}" spec.rulesHashHex mismatch against SHA-256(rulesText)`
          ),
        };
      }
      if (c.specCanonicalJson !== undefined) {
        const actualHash = sha256Bytes(c.specCanonicalJson);
        if (!bytesEqual(actualHash, c.market.resolutionSpecHash)) {
          return {
            candidate: c,
            builtBundle,
            panelDecision: failCandidate(
              `Candidate "${c.candidateLabel}" off-chain spec SHA-256 mismatch vs on-chain MarketState.resolution_spec_hash`
            ),
          };
        }
      }

      const panelDecision = evaluateVerdictPanelDecision({
        marketId: c.market.marketId,
        round: params.round,
        rulesHashHex,
        promptTemplateHashHex: promptHash,
        evidenceBundleHashHex: builtBundle.evidenceBundleHashHex,
        independentSourceDomains: builtBundle.independentDomains,
        votes: c.votes,
        requireHardwareVerified: this.requireHardwareVerified,
        minPanelQuorum: this.minPanelQuorum,
        minIndependentSources: this.minIndependentSources,
      });
      return { candidate: c, builtBundle, panelDecision };
    });

    const clusterDecision = evaluateCategoricalClusterVerdict(
      evaluated.map((e) => ({
        marketId: e.candidate.market.marketId,
        candidateIdx: e.candidate.candidateIdx,
        candidateLabel: e.candidate.candidateLabel,
        panelDecision: e.panelDecision,
      }))
    );

    const candidateDecisions = evaluated.map((e) => e.panelDecision);

    if (clusterDecision.decision === "TOO_EARLY") {
      this.totalTooEarlyDeferrals += 1;
      return {
        status: "TOO_EARLY",
        clusterDecision,
        candidateDecisions,
        orderedPackages: [],
        escalateToCouncil: false,
        nextRound: params.round + 1,
      };
    }

    if (clusterDecision.decision !== "SETTLE_WINNER") {
      this.totalCouncilEscalations += 1;
      return {
        status: "AMBIGUOUS",
        clusterDecision,
        candidateDecisions,
        orderedPackages: [],
        escalateToCouncil: true,
        nextRound: params.round,
      };
    }

    const byMktId = new Map(evaluated.map((e) => [e.candidate.market.marketId, e]));
    const orderedPackages: DcrFastTrackPackage[] = [];
    for (const item of clusterDecision.orderedSettlements) {
      const entry = byMktId.get(item.marketId)!;
      const pkg = this.relay.buildFastTrackProposal({
        market: entry.candidate.market,
        outcomeBps: item.outcomeBps,
        evidenceBody: entry.builtBundle.canonicalJson,
        spec: entry.candidate.spec,
        specCanonicalJson: entry.candidate.specCanonicalJson,
        attestationTsS: params.attestationTsS,
        trustedEnclaveKeys: params.trustedEnclaveKeys,
      });
      orderedPackages.push(pkg);
      this.totalVerifiedProposals += 1;
    }

    return {
      status: "PROPOSED_CLUSTER",
      clusterDecision,
      candidateDecisions,
      orderedPackages,
      escalateToCouncil: false,
      nextRound: params.round,
    };
  }
}
