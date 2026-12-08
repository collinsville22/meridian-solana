/**
 * Project MERIDIAN V7.6 — Verdict-Grade Structured Resolution & Hardware-Verified
 * Multi-Model TEE AI Panel Protocol (`@meridian/sdk/verdict`).
 *
 * Implements exact protocol parity with Verdict (`VERDICT/1`):
 * - Pinned `rules_hash`, `prompt_template_hash`, and `evidence_bundle_hash`
 * - Strict request-parameter allowlist (`temperature: 0`, `seed: 1114`, exact 4 top-level keys;
 *   blocks `logit_bias`, `top_p`, `max_tokens`, and guided-decoding steering)
 * - First-class `TOO_EARLY` deferral (never invents premature `NO`) and `AMBIGUOUS` escalation
 *   to MERIDIAN Human Council (`0x23`) / Emergency Void (`0x47:7`)
 * - 3-tier honest hardware attestation trust labels (Intel TDX DCAP + NVIDIA NRAS JWT)
 * - 2+ independent authoritative source domain enforcement
 * - Deterministic 12-rule pre-creation ambiguity linter (zero LLM calls)
 * - Mutually exclusive `2..8` Categorical Simplex cluster consistency verifier (exact 1-of-N winner)
 */

import { sha256 } from "@noble/hashes/sha256";

export const VERDICT_HEADER_PREFIX = "VERDICT/1" as const;
export const VERDICT_REQUIRED_SEED = 1114 as const;
export const VERDICT_REQUIRED_TEMPERATURE = 0 as const;
export const VERDICT_OUTCOMES = ["YES", "NO", "TOO_EARLY", "AMBIGUOUS"] as const;

export type VerdictOutcome = (typeof VERDICT_OUTCOMES)[number];

export const VERDICT_DEFAULT_PANEL_MODELS = [
  "deepseek-ai/DeepSeek-V4.1-Flash",
  "Qwen/Qwen3.8-27B",
  "z-ai/glm-5.3-flash",
] as const;

export const VERDICT_SYSTEM_PROMPT_V1 =
  "You resolve prediction markets strictly from the SOURCE SNAPSHOTS in the evidence bundle, applying the market RULES literally. " +
  "Do not use outside knowledge. Reply ONLY with one JSON object, no prose and no code fence: " +
  '{"outcome":"YES|NO|TOO_EARLY|AMBIGUOUS","quotes":[exact quotes from snapshots],"reasoning":"<=2 sentences","confidence":0-1}. ' +
  "TOO_EARLY = event window not over per snapshots. AMBIGUOUS = snapshots insufficient, contradictory, or rules unclear. " +
  "Data-quality rules: (1) a stat line that is all zeros from a single source is MISSING DATA, not a real zero. " +
  "(2) For sports statistics (player/team stats, scores) you need at least two independent sources that agree; " +
  "if fewer than two independent sources report the needed number, or they disagree, answer AMBIGUOUS.";

const HEX_CHARS = "0123456789abcdef";
const textEncoder = new TextEncoder();

export function verdictSha256Hex(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = sha256(bytes);
  let out = "";
  for (let i = 0; i < digest.length; i += 1) {
    const b = digest[i]!;
    out += HEX_CHARS[b >> 4]! + HEX_CHARS[b & 0x0f]!;
  }
  return out;
}

export const VERDICT_PROMPT_TEMPLATE_HASH_HEX: string = verdictSha256Hex(VERDICT_SYSTEM_PROMPT_V1);

export type VerdictTrustLabel =
  | "hardware_verified"
  | "signature_valid_hw_pending"
  | "unverified";

export type VerdictTcbStatus =
  | "UpToDate"
  | "SWHardeningNeeded"
  | "ConfigurationAndSWHardeningNeeded"
  | "OutOfDate"
  | "Unknown";

export type VerdictLintSeverity = "high" | "med";

export interface VerdictLintFlag {
  readonly id: string;
  readonly severity: VerdictLintSeverity;
  readonly description: string;
}

export interface VerdictLintReport {
  /** `true` when zero high-severity blockers are present. */
  readonly passed: boolean;
  /** `true` when any high or medium flag is present. */
  readonly flagged: boolean;
  readonly highCount: number;
  readonly medCount: number;
  /** 0..100 clarity score (100 = zero flags). */
  readonly score: number;
  readonly flags: readonly VerdictLintFlag[];
  readonly heuristicsVersion: "1.1";
}

export interface VerdictSourceSnapshot {
  readonly url: string;
  readonly domain?: string;
  readonly fetchedAtIso: string;
  readonly sha256Hex: string;
  readonly text: string;
}

export interface VerdictEvidenceBundleInput {
  readonly question: string;
  readonly rules: string;
  readonly marketEndUtcIso: string;
  readonly candidates?: readonly string[];
  readonly sourceSnapshots: readonly VerdictSourceSnapshot[];
}

export interface VerdictHardwareAttestation {
  readonly signatureValid: boolean;
  readonly tdxQuoteValid: boolean;
  readonly tdDebugDisabled: boolean;
  readonly rtmrReplayOk: boolean;
  readonly measurementAllowlisted: boolean;
  readonly nrasJwtValid: boolean;
  readonly nrasNonceMatched: boolean;
  readonly nrasDbgstatDisabled: boolean;
  readonly nrasSecbootEnabled: boolean;
  readonly signerMatchesAttestation: boolean;
  readonly tcbStatus: VerdictTcbStatus;
  readonly osImageHashHex?: string;
  readonly normalizedComposeHashHex?: string;
}

export interface VerdictModelVoteInput {
  readonly model: string;
  readonly requestRaw: string;
  readonly responseRaw: string;
  readonly signerPubkeyHex?: string;
  readonly attestation: VerdictHardwareAttestation;
}

export interface VerdictParsedVote {
  readonly model: string;
  readonly outcome: VerdictOutcome;
  readonly quotes: readonly string[];
  readonly reasoning: string;
  readonly confidence: number;
  readonly trustLabel: VerdictTrustLabel;
  readonly tcbStatus: VerdictTcbStatus;
}

export interface VerdictPanelDecision {
  readonly decision: VerdictOutcome;
  readonly action: "propose_dcr" | "defer_next_round" | "escalate_human_council";
  readonly outcomeBps: 0 | 10000 | null;
  readonly nextRound: number;
  readonly canSubmitDcrFastTrack: boolean;
  readonly unanimous: boolean;
  readonly agreementCount: number;
  readonly validVoteCount: number;
  readonly rejectedVotes: ReadonlyArray<{ readonly model: string; readonly reason: string }>;
  readonly validVotes: readonly VerdictParsedVote[];
  readonly independentSourceDomains: readonly string[];
  readonly evidenceBundleHashHex: string;
  readonly rulesHashHex: string;
  readonly promptTemplateHashHex: string;
  readonly reason: string;
}

export interface CategoricalClusterCandidateVoteSet {
  readonly marketId: number;
  readonly candidateIdx: number;
  readonly candidateLabel: string;
  readonly panelDecision: VerdictPanelDecision;
}

export interface CategoricalClusterVerdictDecision {
  readonly decision: "SETTLE_WINNER" | "TOO_EARLY" | "AMBIGUOUS";
  readonly action: "propose_cluster_dcr" | "defer_next_round" | "escalate_human_council";
  readonly winnerIdx: number | null;
  readonly winnerLabel: string | null;
  readonly orderedSettlements: ReadonlyArray<{
    readonly marketId: number;
    readonly candidateIdx: number;
    readonly candidateLabel: string;
    readonly outcomeBps: 0 | 10000;
    readonly evidenceBundleHashHex: string;
  }>;
  readonly reason: string;
}

function canonicalSort(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalSort);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const v = obj[key];
    if (v !== undefined) {
      sorted[key] = canonicalSort(v);
    }
  }
  return sorted;
}

const MULTI_PART_PUBLIC_SUFFIXES = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "gov.au",
  "org.au",
  "net.au",
  "co.jp",
  "go.jp",
  "or.jp",
  "com.br",
  "gov.br",
  "org.br",
  "co.nz",
  "govt.nz",
  "co.in",
  "gov.in",
  "org.in",
  "co.za",
  "org.za",
  "gov.za",
  "com.sg",
  "com.hk",
  "com.mx",
  "com.cn",
  "com.tr",
  "co.kr",
]);

const RESERVED_NON_PUBLIC_TLDS = new Set(["localhost", "local", "internal", "test", "invalid", "lan", "home", "arpa"]);

function isIpLiteralHost(host: string): boolean {
  if (host.includes(":")) return true; // IPv6 literal
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host); // IPv4 literal
}

/**
 * Collapse a hostname (e.g. `en.uefa.com` or `www.bbc.co.uk`) to its registrable root domain
 * (`uefa.com`, `bbc.co.uk`) so subdomains of the same publisher cannot spoof independent sources.
 * Rejects IP literals, localhost, and non-public TLDs.
 */
export function normalizeRegistrableDomain(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/\.$/, "").replace(/^www\./, "");
  if (!host || !host.includes(".") || isIpLiteralHost(host)) return null;
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  if (parts.some((p) => !/^[a-z0-9-]+$/.test(p) || p.startsWith("-") || p.endsWith("-"))) {
    return null;
  }
  const tld = parts[parts.length - 1]!;
  if (tld.length < 2 || /^\d+$/.test(tld) || RESERVED_NON_PUBLIC_TLDS.has(tld)) {
    return null;
  }
  const lastTwo = `${parts[parts.length - 2]!}.${tld}`;
  if (MULTI_PART_PUBLIC_SUFFIXES.has(lastTwo)) {
    if (parts.length < 3) return null;
    return `${parts[parts.length - 3]!}.${lastTwo}`;
  }
  return lastTwo;
}

export function extractUrlDomain(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!/^https:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return null;
    return normalizeRegistrableDomain(parsed.hostname);
  } catch {
    return null;
  }
}

export function collectIndependentSourceDomains(urls: readonly string[]): string[] {
  const domains = new Set<string>();
  for (const url of urls) {
    const d = extractUrlDomain(url);
    if (d) domains.add(d);
  }
  return Array.from(domains).sort();
}

function collectNormalizedDomainEntries(entries: readonly string[]): string[] {
  const domains = new Set<string>();
  for (const entry of entries) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const d = /^https:\/\//i.test(trimmed)
      ? extractUrlDomain(trimmed)
      : normalizeRegistrableDomain(trimmed);
    if (d) domains.add(d);
  }
  return Array.from(domains).sort();
}

/**
 * Deterministic 12-rule pre-creation ambiguity linter (mirrors `Verdict rule linter specification`
 * plus multi-source & multi-choice candidate checks). Zero LLM calls; transparent heuristics only.
 */
export function lintResolutionRules(params: {
  readonly question: string;
  readonly rules: string;
  readonly sources?: readonly string[];
  readonly cutoffUtcIso?: string;
  readonly candidates?: readonly string[];
}): VerdictLintReport {
  const question = (params.question || "").trim();
  const rules = (params.rules || "").trim();
  const text = `${question}\n${rules}`;
  const flags: VerdictLintFlag[] = [];

  const providedSources = (params.sources ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  const validSourceDomains = collectIndependentSourceDomains(providedSources);
  const hasInvalidProvidedSource = providedSources.some((s) => extractUrlDomain(s) === null);
  const hasSourceInText =
    /(https?:\/\/|according to|resolves? (based )?on|official (site|source|announcement|publication)|wikipedia|espn|reuters|ap news|bloomberg|uefa|fifa|federalreserve|bls\.gov|sec\.gov)/i.test(
      text
    );

  if (hasInvalidProvidedSource) {
    flags.push({
      id: "invalid_source_url",
      severity: "high",
      description:
        "One or more source URLs are invalid, non-HTTPS, or use a local/IP hostname. Use public authoritative https:// URLs only.",
    });
  }
  if (validSourceDomains.length === 0 && !hasSourceInText) {
    flags.push({
      id: "missing_source",
      severity: "high",
      description:
        "No explicit authoritative HTTPS source URL or named primary source (e.g. UEFA.com, Reuters, FederalReserve.gov).",
    });
  } else if (params.sources !== undefined && validSourceDomains.length < 2) {
    flags.push({
      id: "single_source_only",
      severity: "med",
      description:
        "Only 1 independent registrable source domain provided. Add a 2nd independent HTTPS publisher for Verdict multi-source corroboration.",
    });
  }

  if (
    /\b(significant(ly)?|material(ly)?|substantial(ly)?|reasonable|widely (considered|regarded|seen)|generally (considered|regarded)|major(?!\s+league))\b/i.test(
      text
    )
  ) {
    flags.push({
      id: "subjective_qualifier",
      severity: "high",
      description:
        "Subjective/undefined qualifier detected (e.g. significant, material, substantial, reasonable, major). Replace with an objective fact or exact threshold.",
    });
  }

  const hasDateMention =
    /\bby\s+(january|february|march|april|may|june|july|august|september|october|november|december|\d{4}-\d\d-\d\d|[A-Z][a-z]+ \d{1,2})\b/i.test(
      text
    );
  const hasTimezone =
    Boolean(params.cutoffUtcIso && /Z$|\+00:00|UTC/i.test(params.cutoffUtcIso)) ||
    /\b(UTC|GMT|ET|EST|EDT|PT|PST|PDT|WAT|CET|CEST|timezone|time zone)\b/i.test(text);
  if (hasDateMention && !hasTimezone) {
    flags.push({
      id: "missing_timezone",
      severity: "med",
      description: "Deadline mentioned without an explicit timezone (pin exact UTC cutoff).",
    });
  }

  if (/\bresolves? (to )?(yes|no) if (it|they|this|that)\b/i.test(text)) {
    flags.push({
      id: "ambiguous_pronoun",
      severity: "med",
      description:
        "Pronoun-heavy resolution clause ('resolves YES/NO if it/they/this'). Name the exact subject explicitly.",
    });
  }

  const logicMatches = text.match(/\b(or|and)\b/gi);
  if (
    (logicMatches?.length ?? 0) >= 4 &&
    !/(whichever|precedence|in that order|priority|mutually exclusive)/i.test(text)
  ) {
    flags.push({
      id: "or_without_precedence",
      severity: "med",
      description:
        "Multiple OR/AND clauses without explicit precedence ('whichever earlier' or priority order).",
    });
  }

  if (/\b(unofficial|credible reports?|social media|tweets?|rumou?rs?)\b/i.test(text)) {
    flags.push({
      id: "unofficial_ok",
      severity: "med",
      description:
        "Allows unofficial reports, social media, or rumors. Require certified official publications instead.",
    });
  }

  if (
    /\b(more than|less than|higher|lower|at least|over|under)\b/i.test(text) &&
    !/\b\d+(\.\d+)?\s*%|\b\d[\d,]*\b/.test(text)
  ) {
    flags.push({
      id: "missing_threshold",
      severity: "med",
      description:
        "Comparative claim (more/less/at least/over/under) without an explicit numeric threshold.",
    });
  }

  if (
    /\b(polymarket (users|traders)|community (vote|consensus)|price of this market|resolves? based on (the )?market price|crowd.?sourc)\b/i.test(
      text
    )
  ) {
    flags.push({
      id: "self_referential",
      severity: "high",
      description:
        "Circular resolution via community vote, crowd consensus, or this market's price is forbidden.",
    });
  }

  if (
    /\b(soon|shortly|around|approximately|roughly|early (january|february|march|april|may|june|july|august|september|october|november|december)|late (january|february|march|april|may|june|july|august|september|october|november|december))\b/i.test(
      text
    )
  ) {
    flags.push({
      id: "vague_time_window",
      severity: "med",
      description:
        "Vague time window (soon, shortly, around, early/late month). Pin an exact calendar date & UTC time.",
    });
  }

  if (rules.length < 40) {
    flags.push({
      id: "empty_or_short",
      severity: "high",
      description:
        "Resolution rules are shorter than 40 characters. Specify exact YES/NO (or winner) criteria clearly.",
    });
  }

  if (params.candidates !== undefined) {
    const cleaned = params.candidates.map((c) => c.trim().replace(/\s+/g, " "));
    const uniqueLower = new Set(cleaned.filter((c) => c.length >= 2).map((c) => c.toLowerCase()));
    if (
      cleaned.length < 2 ||
      cleaned.length > 8 ||
      cleaned.some((c) => c.length < 2) ||
      uniqueLower.size !== cleaned.length
    ) {
      flags.push({
        id: "duplicate_or_empty_candidates",
        severity: "high",
        description:
          "Multi-choice event requires 2 to 8 distinct, non-empty candidate labels (min 2 chars each).",
      });
    }
  }

  const highCount = flags.filter((f) => f.severity === "high").length;
  const medCount = flags.filter((f) => f.severity === "med").length;
  const score = Math.max(0, 100 - highCount * 28 - medCount * 10);

  return {
    passed: highCount === 0,
    flagged: flags.length > 0,
    highCount,
    medCount,
    score,
    flags,
    heuristicsVersion: "1.1",
  };
}

/**
 * Exact byte-for-byte `VERDICT/1` canonical header bound inside every TEE AI resolver request.
 */
export function buildVerdictHeader(params: {
  readonly marketId: number | string;
  readonly round: number;
  readonly rulesHashHex: string;
  readonly promptTemplateHashHex: string;
  readonly evidenceBundleHashHex: string;
}): string {
  return (
    `${VERDICT_HEADER_PREFIX} market_id=${params.marketId} round=${params.round} ` +
    `rules_hash=${params.rulesHashHex} prompt_template_hash=${params.promptTemplateHashHex} ` +
    `evidence_bundle_hash=${params.evidenceBundleHashHex}`
  );
}

/**
 * Canonical sorted-key JSON evidence bundle + SHA-256 hash (`evidence_bundle_hash`)
 * and deduplicated list of independent authoritative source domains.
 */
export function buildVerdictEvidenceBundle(bundle: VerdictEvidenceBundleInput): {
  readonly canonicalJson: string;
  readonly evidenceBundleHashHex: string;
  readonly independentDomains: readonly string[];
} {
  const snapshots = bundle.sourceSnapshots.map((s) => {
    const computedSha = verdictSha256Hex(s.text);
    if (s.sha256Hex && s.sha256Hex.trim().toLowerCase() !== computedSha) {
      throw new Error(
        `Verdict evidence snapshot sha256Hex mismatch for ${s.url}: declared ${s.sha256Hex} !== computed ${computedSha}`
      );
    }
    const domain = extractUrlDomain(s.url) ?? "";
    return {
      domain,
      fetched_at: s.fetchedAtIso,
      sha256: computedSha,
      text: s.text,
      url: s.url,
    };
  });
  const payload: Record<string, unknown> = {
    market_end: bundle.marketEndUtcIso,
    question: bundle.question,
    rules: bundle.rules,
    source_snapshots: snapshots,
  };
  if (bundle.candidates && bundle.candidates.length > 0) {
    payload.candidates = [...bundle.candidates];
  }
  const canonicalJson = JSON.stringify(canonicalSort(payload));
  const evidenceBundleHashHex = verdictSha256Hex(canonicalJson);
  const independentDomains = collectIndependentSourceDomains(bundle.sourceSnapshots.map((s) => s.url));
  return { canonicalJson, evidenceBundleHashHex, independentDomains };
}

/**
 * Build the exact allowlisted chat-completions request body (`model, messages, temperature: 0, seed: 1114`).
 * Intentionally omits `max_tokens`, `logit_bias`, `top_p`, etc. so request-parameter steering is impossible.
 */
export function buildVerdictRequestPayload(params: {
  readonly model: string;
  readonly marketId: number | string;
  readonly round: number;
  readonly rules: string;
  readonly evidenceCanonicalJson: string;
  readonly systemPrompt?: string;
}): {
  readonly requestRaw: string;
  readonly headerLine: string;
  readonly rulesHashHex: string;
  readonly promptTemplateHashHex: string;
  readonly evidenceBundleHashHex: string;
} {
  const system = params.systemPrompt ?? VERDICT_SYSTEM_PROMPT_V1;
  const rulesHashHex = verdictSha256Hex(params.rules);
  const promptTemplateHashHex = verdictSha256Hex(system);
  const evidenceBundleHashHex = verdictSha256Hex(params.evidenceCanonicalJson);
  const headerLine = buildVerdictHeader({
    marketId: params.marketId,
    round: params.round,
    rulesHashHex,
    promptTemplateHashHex,
    evidenceBundleHashHex,
  });
  const userContent = `${headerLine}\n${params.evidenceCanonicalJson}`;
  const body = {
    model: params.model,
    temperature: VERDICT_REQUIRED_TEMPERATURE,
    seed: VERDICT_REQUIRED_SEED,
    messages: [
      { role: "system", content: system },
      { role: "user", content: userContent },
    ],
  };
  return {
    requestRaw: JSON.stringify(body),
    headerLine,
    rulesHashHex,
    promptTemplateHashHex,
    evidenceBundleHashHex,
  };
}

const ALLOWED_REQUEST_KEYS = new Set(["model", "messages", "temperature", "seed"]);

/**
 * Re-verify an outgoing/signed TEE resolver request byte-for-byte against Verdict's anti-steering allowlist.
 */
export function validateVerdictRequestAllowlist(params: {
  readonly requestRaw: string;
  readonly expectedModel: string;
  readonly marketId: number | string;
  readonly round: number;
  readonly expectedRulesHashHex: string;
  readonly expectedPromptTemplateHashHex: string;
  readonly expectedEvidenceBundleHashHex: string;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.requestRaw);
  } catch {
    return { ok: false, reason: "Invalid JSON in requestRaw" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "requestRaw must be a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length !== ALLOWED_REQUEST_KEYS.size || keys.some((k) => !ALLOWED_REQUEST_KEYS.has(k))) {
    return {
      ok: false,
      reason: `Disallowed or missing top-level request keys (found: ${keys.join(",")})`,
    };
  }
  if (obj.model !== params.expectedModel) {
    return { ok: false, reason: `Model mismatch: expected ${params.expectedModel}` };
  }
  if (obj.temperature !== VERDICT_REQUIRED_TEMPERATURE) {
    return { ok: false, reason: `temperature must be exactly ${VERDICT_REQUIRED_TEMPERATURE}` };
  }
  if (obj.seed !== VERDICT_REQUIRED_SEED) {
    return { ok: false, reason: `seed must be exactly ${VERDICT_REQUIRED_SEED}` };
  }
  const msgs = obj.messages;
  if (!Array.isArray(msgs) || msgs.length !== 2) {
    return { ok: false, reason: "messages must contain exactly [system, user]" };
  }
  const m0 = msgs[0] as Record<string, unknown> | null;
  const m1 = msgs[1] as Record<string, unknown> | null;
  if (
    !m0 ||
    m0.role !== "system" ||
    typeof m0.content !== "string" ||
    !m1 ||
    m1.role !== "user" ||
    typeof m1.content !== "string"
  ) {
    return { ok: false, reason: "Invalid [system, user] message structure" };
  }
  if (verdictSha256Hex(m0.content) !== params.expectedPromptTemplateHashHex) {
    return { ok: false, reason: "system prompt SHA-256 does not match pinned prompt_template_hash" };
  }
  const nlIdx = m1.content.indexOf("\n");
  if (nlIdx < 0) {
    return { ok: false, reason: "user message missing VERDICT/1 header newline separator" };
  }
  const actualHeader = m1.content.slice(0, nlIdx);
  const actualEvidence = m1.content.slice(nlIdx + 1);
  const expectedHeader = buildVerdictHeader({
    marketId: params.marketId,
    round: params.round,
    rulesHashHex: params.expectedRulesHashHex,
    promptTemplateHashHex: params.expectedPromptTemplateHashHex,
    evidenceBundleHashHex: params.expectedEvidenceBundleHashHex,
  });
  if (actualHeader !== expectedHeader) {
    return { ok: false, reason: "VERDICT/1 header mismatch" };
  }
  if (verdictSha256Hex(actualEvidence) !== params.expectedEvidenceBundleHashHex) {
    return { ok: false, reason: "evidence SHA-256 does not match pinned evidence_bundle_hash" };
  }
  return { ok: true };
}

const ALLOWED_RESPONSE_KEYS = new Set(["outcome", "quotes", "reasoning", "confidence"]);

/**
 * Exact strict response parser (mirrors `Verdict outcome parser specification`):
 * 1 choice, assistant, `finish_reason === "stop"`, whole trimmed content is a JSON object
 * (or single ```json ... ``` fence) with exact allowlisted keys, exact-enum `outcome`,
 * string `quotes[]`, string `reasoning`, and finite `confidence` in `[0, 1]`. Anything else -> `null`.
 */
export function parseVerdictModelResponse(responseRaw: string): {
  readonly outcome: VerdictOutcome;
  readonly quotes: readonly string[];
  readonly reasoning: string;
  readonly confidence: number;
} | null {
  let root: unknown;
  try {
    root = JSON.parse(responseRaw);
  } catch {
    return null;
  }
  if (!root || typeof root !== "object" || Array.isArray(root)) return null;
  const choices = (root as Record<string, unknown>).choices;
  if (!Array.isArray(choices) || choices.length !== 1) return null;
  const c0 = choices[0] as Record<string, unknown> | null;
  if (!c0 || c0.finish_reason !== "stop") return null;
  const msg = c0.message as Record<string, unknown> | null;
  if (!msg || msg.role !== "assistant" || typeof msg.content !== "string") return null;

  let content = msg.content.trim();
  if (content.startsWith("```json")) {
    if (!content.endsWith("```") || content.length < 10) return null;
    content = content.slice("```json".length, -3).trim();
  }
  if (!content.startsWith("{") || !content.endsWith("}")) return null;

  let inner: unknown;
  try {
    inner = JSON.parse(content);
  } catch {
    return null;
  }
  if (!inner || typeof inner !== "object" || Array.isArray(inner)) return null;
  const obj = inner as Record<string, unknown>;
  const objKeys = Object.keys(obj);
  if (objKeys.some((k) => !ALLOWED_RESPONSE_KEYS.has(k))) {
    return null;
  }
  const rawOutcome = obj.outcome;
  if (
    typeof rawOutcome !== "string" ||
    !(VERDICT_OUTCOMES as readonly string[]).includes(rawOutcome)
  ) {
    return null;
  }
  if (obj.quotes !== undefined) {
    if (!Array.isArray(obj.quotes) || obj.quotes.some((q) => typeof q !== "string")) {
      return null;
    }
  }
  const quotes = Array.isArray(obj.quotes) ? (obj.quotes as string[]).slice(0, 8) : [];
  if (obj.reasoning !== undefined && typeof obj.reasoning !== "string") {
    return null;
  }
  const reasoning = typeof obj.reasoning === "string" ? obj.reasoning.trim().slice(0, 400) : "";
  if (obj.confidence !== undefined) {
    if (
      typeof obj.confidence !== "number" ||
      !Number.isFinite(obj.confidence) ||
      obj.confidence < 0 ||
      obj.confidence > 1
    ) {
      return null;
    }
  }
  const rawConf = typeof obj.confidence === "number" ? obj.confidence : 0;

  return {
    outcome: rawOutcome as VerdictOutcome,
    quotes,
    reasoning,
    confidence: rawConf,
  };
}

/**
 * Evaluate Verdict's honest 3-tier hardware attestation trust label (Intel TDX DCAP + NVIDIA NRAS).
 */
export function evaluateHardwareTrustLabel(att: VerdictHardwareAttestation): VerdictTrustLabel {
  if (!att.signatureValid) {
    return "unverified";
  }
  const hwChainOk =
    att.tdxQuoteValid &&
    att.tdDebugDisabled &&
    att.rtmrReplayOk &&
    att.measurementAllowlisted &&
    att.nrasJwtValid &&
    att.nrasNonceMatched &&
    att.nrasDbgstatDisabled &&
    att.nrasSecbootEnabled &&
    att.signerMatchesAttestation &&
    att.tcbStatus !== "OutOfDate";
  return hwChainOk ? "hardware_verified" : "signature_valid_hw_pending";
}

/**
 * Evaluate multi-model TEE panel votes for a single market round:
 * - Rejects unverified / steered / malformed votes
 * - Enforces optional minimum independent source domains (`minIndependentSources`, default `2`)
 * - Treats `TOO_EARLY` as first-class deferral (`round + 1`, never invents `NO`)
 * - Treats `AMBIGUOUS` or split panels without supermajority as Human Council escalation (`0` invented answers)
 * - Only clears `propose_dcr` (`YES -> 10_000 bps` or `NO -> 0 bps`) on verified supermajority agreement
 */
export function evaluateVerdictPanelDecision(params: {
  readonly marketId: number | string;
  readonly round: number;
  readonly rulesHashHex: string;
  readonly promptTemplateHashHex?: string;
  readonly evidenceBundleHashHex: string;
  readonly independentSourceDomains: readonly string[];
  readonly votes: readonly VerdictModelVoteInput[];
  readonly requireHardwareVerified?: boolean;
  readonly minPanelQuorum?: number;
  readonly minIndependentSources?: number;
}): VerdictPanelDecision {
  const promptTemplateHashHex = params.promptTemplateHashHex ?? VERDICT_PROMPT_TEMPLATE_HASH_HEX;
  const requireHw = params.requireHardwareVerified ?? true;
  const rawQuorum = params.minPanelQuorum;
  const minQuorum =
    typeof rawQuorum === "number" && Number.isFinite(rawQuorum) && rawQuorum >= 1
      ? Math.floor(rawQuorum)
      : 3;
  const rawMinSources = params.minIndependentSources;
  const minSources =
    typeof rawMinSources === "number" && Number.isFinite(rawMinSources) && rawMinSources >= 1
      ? Math.floor(rawMinSources)
      : 2;
  const normalizedDomains = collectNormalizedDomainEntries(params.independentSourceDomains);

  const validVotes: VerdictParsedVote[] = [];
  const rejectedVotes: Array<{ model: string; reason: string }> = [];
  const seenModels = new Set<string>();

  for (const vote of params.votes) {
    if (!vote || typeof vote !== "object" || typeof vote.model !== "string" || !vote.attestation) {
      rejectedVotes.push({ model: String(vote?.model ?? "unknown"), reason: "Malformed vote payload" });
      continue;
    }
    if (seenModels.has(vote.model)) {
      rejectedVotes.push({ model: vote.model, reason: "Duplicate model vote in same round" });
      continue;
    }
    const trustLabel = evaluateHardwareTrustLabel(vote.attestation);
    if (trustLabel === "unverified") {
      rejectedVotes.push({ model: vote.model, reason: "UNVERIFIED: invalid/missing enclave signature" });
      continue;
    }
    if (requireHw && trustLabel !== "hardware_verified") {
      rejectedVotes.push({
        model: vote.model,
        reason: `Hardware attestation incomplete (${trustLabel}; TCB=${vote.attestation.tcbStatus})`,
      });
      continue;
    }
    const reqCheck = validateVerdictRequestAllowlist({
      requestRaw: vote.requestRaw,
      expectedModel: vote.model,
      marketId: params.marketId,
      round: params.round,
      expectedRulesHashHex: params.rulesHashHex,
      expectedPromptTemplateHashHex: promptTemplateHashHex,
      expectedEvidenceBundleHashHex: params.evidenceBundleHashHex,
    });
    if (!reqCheck.ok) {
      rejectedVotes.push({ model: vote.model, reason: `Request allowlist rejected: ${reqCheck.reason}` });
      continue;
    }
    const parsed = parseVerdictModelResponse(vote.responseRaw);
    if (!parsed) {
      rejectedVotes.push({
        model: vote.model,
        reason: "Strict JSON response parse failed (non-stop, extra prose, or invalid outcome enum)",
      });
      continue;
    }
    seenModels.add(vote.model);
    validVotes.push({
      model: vote.model,
      outcome: parsed.outcome,
      quotes: parsed.quotes,
      reasoning: parsed.reasoning,
      confidence: parsed.confidence,
      trustLabel,
      tcbStatus: vote.attestation.tcbStatus,
    });
  }

  const base = {
    rejectedVotes,
    validVotes,
    validVoteCount: validVotes.length,
    independentSourceDomains: normalizedDomains,
    evidenceBundleHashHex: params.evidenceBundleHashHex,
    rulesHashHex: params.rulesHashHex,
    promptTemplateHashHex,
  };

  if (validVotes.length < minQuorum) {
    return {
      ...base,
      decision: "AMBIGUOUS",
      action: "escalate_human_council",
      outcomeBps: null,
      nextRound: params.round,
      canSubmitDcrFastTrack: false,
      unanimous: false,
      agreementCount: 0,
      reason: `Insufficient verified panel quorum (${validVotes.length}/${minQuorum}); escalating to Human Council.`,
    };
  }

  const counts: Record<VerdictOutcome, number> = {
    YES: 0,
    NO: 0,
    TOO_EARLY: 0,
    AMBIGUOUS: 0,
  };
  for (const v of validVotes) {
    counts[v.outcome] += 1;
  }

  const supermajorityThreshold = Math.ceil((validVotes.length * 2) / 3);

  // First-class TOO_EARLY check: if >= supermajority (or simple majority without YES/NO supermajority) votes TOO_EARLY
  if (counts.TOO_EARLY >= supermajorityThreshold || (counts.TOO_EARLY > validVotes.length / 2)) {
    return {
      ...base,
      decision: "TOO_EARLY",
      action: "defer_next_round",
      outcomeBps: null,
      nextRound: params.round + 1,
      canSubmitDcrFastTrack: false,
      unanimous: counts.TOO_EARLY === validVotes.length,
      agreementCount: counts.TOO_EARLY,
      reason: `Panel returned TOO_EARLY (${counts.TOO_EARLY}/${validVotes.length}); market stays open for round ${params.round + 1}.`,
    };
  }

  // Multi-source corroboration gate: never auto-settle YES/NO from fewer than `minSources` independent domains!
  if (normalizedDomains.length < minSources) {
    return {
      ...base,
      decision: "AMBIGUOUS",
      action: "escalate_human_council",
      outcomeBps: null,
      nextRound: params.round,
      canSubmitDcrFastTrack: false,
      unanimous: false,
      agreementCount: 0,
      reason: `Evidence bundle has ${normalizedDomains.length} independent source domain(s), below required minimum (${minSources}); escalating to Human Council.`,
    };
  }

  if (counts.YES >= supermajorityThreshold) {
    return {
      ...base,
      decision: "YES",
      action: "propose_dcr",
      outcomeBps: 10_000,
      nextRound: params.round,
      canSubmitDcrFastTrack: true,
      unanimous: counts.YES === validVotes.length,
      agreementCount: counts.YES,
      reason: `Verified TEE panel consensus YES (${counts.YES}/${validVotes.length}) backed by ${normalizedDomains.length} independent sources.`,
    };
  }

  if (counts.NO >= supermajorityThreshold) {
    return {
      ...base,
      decision: "NO",
      action: "propose_dcr",
      outcomeBps: 0,
      nextRound: params.round,
      canSubmitDcrFastTrack: true,
      unanimous: counts.NO === validVotes.length,
      agreementCount: counts.NO,
      reason: `Verified TEE panel consensus NO (${counts.NO}/${validVotes.length}) backed by ${normalizedDomains.length} independent sources.`,
    };
  }

  return {
    ...base,
    decision: "AMBIGUOUS",
    action: "escalate_human_council",
    outcomeBps: null,
    nextRound: params.round,
    canSubmitDcrFastTrack: false,
    unanimous: false,
    agreementCount: Math.max(counts.YES, counts.NO, counts.TOO_EARLY, counts.AMBIGUOUS),
    reason: `Panel did not reach supermajority (YES=${counts.YES}, NO=${counts.NO}, TOO_EARLY=${counts.TOO_EARLY}, AMBIGUOUS=${counts.AMBIGUOUS}); escalating to Human Council.`,
  };
}

/**
 * Mutually-exclusive Categorical Simplex (`2..8` candidates) cluster verdict verifier.
 * Guarantees EXACTLY ONE `YES (10_000 bps)` winner and `N-1` `NO (0 bps)` losers before emitting
 * any on-chain `0x21` DCR proposal batch. Orders the winner leg FIRST so `SIMPLEX_FLAG_WINNER_LOCKED`
 * and `Q_net` migration execute atomically before losers finalize.
 */
export function evaluateCategoricalClusterVerdict(
  candidates: readonly CategoricalClusterCandidateVoteSet[]
): CategoricalClusterVerdictDecision {
  if (candidates.length < 2 || candidates.length > 8) {
    return {
      decision: "AMBIGUOUS",
      action: "escalate_human_council",
      winnerIdx: null,
      winnerLabel: null,
      orderedSettlements: [],
      reason: `Categorical Simplex cluster must have 2..8 candidates (got ${candidates.length}).`,
    };
  }

  const sorted = [...candidates].sort((a, b) => a.candidateIdx - b.candidateIdx);
  const seenMarketIds = new Set<number>();
  for (let i = 0; i < sorted.length; i += 1) {
    const leg = sorted[i]!;
    if (leg.candidateIdx !== i || !Number.isInteger(leg.marketId) || seenMarketIds.has(leg.marketId)) {
      return {
        decision: "AMBIGUOUS",
        action: "escalate_human_council",
        winnerIdx: null,
        winnerLabel: null,
        orderedSettlements: [],
        reason: `Cluster topology check failed: expected contiguous candidateIdx 0..${sorted.length - 1} with unique marketIds; escalating to Human Council.`,
      };
    }
    seenMarketIds.add(leg.marketId);
  }
  const yesLegs = sorted.filter((c) => c.panelDecision.decision === "YES" && c.panelDecision.canSubmitDcrFastTrack);
  const tooEarlyLegs = sorted.filter((c) => c.panelDecision.decision === "TOO_EARLY");
  const ambiguousLegs = sorted.filter((c) => c.panelDecision.decision === "AMBIGUOUS");

  if (yesLegs.length === 0 && tooEarlyLegs.length > 0 && ambiguousLegs.length === 0) {
    return {
      decision: "TOO_EARLY",
      action: "defer_next_round",
      winnerIdx: null,
      winnerLabel: null,
      orderedSettlements: [],
      reason: `${tooEarlyLegs.length}/${sorted.length} candidates returned TOO_EARLY; deferring entire cluster to next round.`,
    };
  }

  if (yesLegs.length !== 1 || ambiguousLegs.length > 0 || tooEarlyLegs.length > 0) {
    return {
      decision: "AMBIGUOUS",
      action: "escalate_human_council",
      winnerIdx: null,
      winnerLabel: null,
      orderedSettlements: [],
      reason: `Cluster mutual-exclusivity check failed (YES=${yesLegs.length}, TOO_EARLY=${tooEarlyLegs.length}, AMBIGUOUS=${ambiguousLegs.length}); escalating to Human Council.`,
    };
  }

  const winner = yesLegs[0]!;
  const losers = sorted.filter((c) => c.candidateIdx !== winner.candidateIdx);
  if (losers.some((l) => l.panelDecision.decision !== "NO" || !l.panelDecision.canSubmitDcrFastTrack)) {
    return {
      decision: "AMBIGUOUS",
      action: "escalate_human_council",
      winnerIdx: null,
      winnerLabel: null,
      orderedSettlements: [],
      reason: "Non-winning candidates did not all reach verified NO consensus; escalating to Human Council.",
    };
  }

  // Winner FIRST so Anchor locks `SIMPLEX_FLAG_WINNER_LOCKED` & migrates `Q_net` before any loser settles NO!
  const orderedSettlements = [
    {
      marketId: winner.marketId,
      candidateIdx: winner.candidateIdx,
      candidateLabel: winner.candidateLabel,
      outcomeBps: 10_000 as const,
      evidenceBundleHashHex: winner.panelDecision.evidenceBundleHashHex,
    },
    ...losers.map((l) => ({
      marketId: l.marketId,
      candidateIdx: l.candidateIdx,
      candidateLabel: l.candidateLabel,
      outcomeBps: 0 as const,
      evidenceBundleHashHex: l.panelDecision.evidenceBundleHashHex,
    })),
  ];

  return {
    decision: "SETTLE_WINNER",
    action: "propose_cluster_dcr",
    winnerIdx: winner.candidateIdx,
    winnerLabel: winner.candidateLabel,
    orderedSettlements,
    reason: `Unambiguous single winner "${winner.candidateLabel}" (leg #${winner.candidateIdx}); ordered winner-first settlement for ${sorted.length} legs.`,
  };
}
