import type {
  CommunityMarketMetadataV1,
  CommunityResolutionSpecV1,
} from "@meridian/sdk/api-types";
import {
  computeMetadataHashBytes,
  computeMetadataHashHex,
  canonicalizeCommunityMetadata,
  type PermissionlessMarketLegSpec,
} from "@meridian/sdk/client";
import {
  COMPARE_GREATER_OR_EQUAL,
  COMPARE_IN_RANGE,
  COMPARE_STRICTLY_LESS,
  EQ_OP_FUNDING_RATE_EMA,
  EQ_OP_PROB_WEIGHTED,
  EQ_OP_PRODUCT,
  EQ_OP_RATIO,
  EQ_OP_SPREAD,
  ESTIMATED_LP_POS_RENT_LAMPORTS,
  ESTIMATED_MARKET_RENT_LAMPORTS,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MICRO_MAX_STRIKE_MICRO_USDC,
  MICRO_MIN_BOND_BINARY_MICRO_USDC,
  MICRO_MIN_BOND_MICRO_USDC,
  MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
  PYTH_FEED_CATALOG,
  RESOLUTION_NON_PARAMETRIC_DCR,
  RESOLUTION_PARAMETRIC_PYTH,
  RESOLUTION_PERPETUAL,
  SLAB_ALLOC_TX_COUNT,
  getPythFeedById,
} from "@meridian/sdk/codecs";
import type { PythFeedCatalogEntry } from "@meridian/sdk/constants";
import { normalPpfQ64, optimalReservesQ64 } from "@meridian/sdk/math";
import { bpsToQ64 } from "@meridian/sdk/q64";
import { deriveMarketStatePda } from "@meridian/sdk/pda";
import {
  VERDICT_PROMPT_TEMPLATE_HASH_HEX,
  extractUrlDomain,
  lintResolutionRules,
  verdictSha256Hex,
  type VerdictLintReport,
} from "@meridian/sdk/verdict";
import type { PublicKey } from "@solana/web3.js";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import type { GenesisTargetKind, StructuredTemplateKind } from "../../engine/stage3Types";
import {
  GENESIS_TARGET_PERP,
  GENESIS_TARGET_PREDICTION,
  GENESIS_TARGET_SPOT,
  GENESIS_TARGET_STRUCTURED_NOTE,
  TEMPLATE_BASIS_TRADE,
  TEMPLATE_CLN,
  TEMPLATE_DCI,
  TEMPLATE_DELTA_NEUTRAL_YIELD,
  TEMPLATE_ETN,
  TEMPLATE_FIXED_YIELD,
  TEMPLATE_LEVERAGED_BOOSTER,
  TEMPLATE_MBASIS_SOL,
  TEMPLATE_PPN,
  TEMPLATE_RANGE_ACCRUAL,
  TEMPLATE_REVERSE_CONVERTIBLE,
  TEMPLATE_SHARK_FIN,
  TEMPLATE_SOL_AUTOCALLABLE,
  TEMPLATE_SOL_COVERED_CALL,
} from "../../engine/stage3Types";
import { q64MicroToUsd, safeBigInt } from "../../utils/numFormat";
import { toKebabSlug } from "../../utils/routes";

export type CreateMarketType =
  | "binary_pyth"
  | "range_simplex"
  | "community_perp"
  | "formula_perp"
  | "funding_swap"
  | "community_event";

export type CreateStudioTab =
  | "binary"
  | "hyper_simplex"
  | "perps"
  | "structured"
  | "fair_genesis";

export type CreateStudioWorld = "predict" | "perps";
export type FormulaOpKey = "ratio" | "spread" | "product" | "prob_weighted";

export interface CreateMarketCardMeta {
  readonly id: CreateMarketType;
  readonly world: CreateStudioWorld;
  readonly title: string;
  readonly subtitle: string;
  readonly bondUsd: number;
  readonly bondMicroUsdc: bigint;
  readonly badge: string;
}

export const CREATE_MARKET_CARDS: readonly CreateMarketCardMeta[] = [
  {
    id: "binary_pyth",
    world: "predict",
    title: "Crypto Price Bet",
    subtitle: "Yes/No bet on whether an asset finishes above or below a target price.",
    bondUsd: 100,
    bondMicroUsdc: MICRO_MIN_BOND_BINARY_MICRO_USDC,
    badge: "$100 Bond",
  },
  {
    id: "range_simplex",
    world: "predict",
    title: "Multi-Range Bet",
    subtitle: "2 to 64 outcomes where exactly one outcome wins at expiry.",
    bondUsd: 250,
    bondMicroUsdc: MICRO_MIN_BOND_SIMPLEX_MICRO_USDC,
    badge: "$250 Bond",
  },
  {
    id: "community_event",
    world: "predict",
    title: "Community Event",
    subtitle: "Single Yes/No or Multi-Choice (2\u20138 outcomes) real-world event with Verdict-grade resolution rules.",
    bondUsd: 500,
    bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
    badge: "$500 Bond",
  },
  {
    id: "community_perp",
    world: "perps",
    title: "Community Perp",
    subtitle: "Isolated perpetual contract tracking any verified Pyth price feed.",
    bondUsd: 500,
    bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
    badge: "$500 Bond",
  },
  {
    id: "formula_perp",
    world: "perps",
    title: "Formula Perp",
    subtitle: "Trade a live ratio (A / B), spread (A - B), product (A * B), or Asset * Odds.",
    bondUsd: 500,
    bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
    badge: "$500 Bond",
  },
  {
    id: "funding_swap",
    world: "perps",
    title: "Funding Rate Swap",
    subtitle: "Trade fixed vs. floating funding APR on any eligible core or upgraded perp.",
    bondUsd: 500,
    bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
    badge: "$500 Bond",
  },
] as const;

export type CommunityEventMode = "single" | "multi_choice";

export interface CategoricalCandidateDraft {
  label: string;
  initProbPct: number;
}

export interface MultiChoiceEventTemplate {
  readonly id: string;
  readonly label: string;
  readonly category: string;
  readonly title: string;
  readonly primarySource: string;
  readonly secondarySource: string;
  readonly criteria: string;
  readonly candidates: readonly CategoricalCandidateDraft[];
}

export const MULTI_CHOICE_EVENT_TEMPLATES: readonly MultiChoiceEventTemplate[] = [
  {
    id: "champions_league",
    label: "Champions League (6 teams)",
    category: "Sports",
    title: "Who will win the 2026 UEFA Champions League Final?",
    primarySource: "https://www.uefa.com/uefachampionsleague/",
    secondarySource: "https://www.espn.com/soccer/league/_/name/uefa.champions",
    criteria:
      "Resolves YES for the single club officially crowned winner of the 2026 UEFA Champions League Final according to UEFA.com and ESPN by cutoff UTC. All other candidates resolve NO.",
    candidates: [
      { label: "Real Madrid", initProbPct: 24 },
      { label: "Arsenal", initProbPct: 19 },
      { label: "Barcelona", initProbPct: 18 },
      { label: "PSG", initProbPct: 16 },
      { label: "Bayern Munich", initProbPct: 13 },
      { label: "Other / Field", initProbPct: 10 },
    ],
  },
  {
    id: "four_way_race",
    label: "4-Way Race / Award",
    category: "Markets",
    title: "Which team will finish #1 in the 2026 Championship?",
    primarySource: "https://www.reuters.com/sports/",
    secondarySource: "https://apnews.com/sports",
    criteria:
      "Resolves YES for the single officially certified winner reported by Reuters and AP News by cutoff UTC. All other outcomes resolve NO.",
    candidates: [
      { label: "Contender A", initProbPct: 35 },
      { label: "Contender B", initProbPct: 30 },
      { label: "Contender C", initProbPct: 20 },
      { label: "Other / Field", initProbPct: 15 },
    ],
  },
] as const;

export const DEFAULT_VERDICT_TOO_EARLY_RULE =
  "First-class TOO_EARLY: if the event has not concluded or official results are uncertified at cutoff UTC, the TEE AI panel defers to the next round without resolving NO.";

export const DEFAULT_VERDICT_AMBIGUOUS_RULE =
  "First-class AMBIGUOUS: if fewer than 2 independent authoritative sources agree or sources conflict, escalate to MERIDIAN Human Council (0x23) with zero invented answers.";

export interface CreateMarketDraft {
  marketType: CreateMarketType;
  // Type 1: Crypto Price Bet
  binaryFeedId: number;
  binaryStrikeUsd: number;
  binaryDirection: "above" | "below";
  binaryExpiryTsS: number;
  binaryLpSeedUsd: number;
  // Type 2: Multi-Range Bet (2..6 brackets = 1..5 cut points)
  rangeFeedId: number;
  rangeBoundariesUsd: number[];
  rangeExpiryTsS: number;
  rangeLpSeedPerBucketUsd: number;
  // Type 3: Community Perp
  perpFeedId: number;
  perpInitPriceUsd: number;
  perpTakerFeeBps: number;
  perpMakerRebateBps: number;
  // Type 4: Formula Perp
  formulaOp: FormulaOpKey;
  formulaFeedAId: number;
  formulaFeedBId: number;
  formulaSpreadBiasUsd: number;
  formulaScaleExp: number;
  formulaLinkedEventId: number;
  formulaTakerFeeBps: number;
  formulaMakerRebateBps: number;
  // Type 5: Funding Rate Swap
  fundingSourceMarketId: number;
  fundingParUsd: number;
  // Type 6: Community Event (DCR — Single Yes/No OR Multi-Choice 2..8 Categorical Simplex)
  eventMode: CommunityEventMode;
  eventCandidates: CategoricalCandidateDraft[];
  eventTitle: string;
  eventCategory: string;
  eventSourceUrl: string;
  eventSecondarySourceUrl: string;
  eventSelector: string;
  eventYesNoCriteria: string;
  eventTooEarlyRule: string;
  eventAmbiguousRule: string;
  eventVoidCondition: string;
  eventCutoffTsS: number;
  eventLpSeedUsd: number;
  // Optional V7.4 Market Image (strictly undefined when absent to preserve SHA-256)
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
}

export type CommunityMarketMetadataWithMedia = CommunityMarketMetadataV1 & {
  imageUrl?: string;
  imageSha256?: string;
  imageAttribution?: string;
};

/**
 * Attach optional V7.4 market media fields strictly when defined and non-empty.
 * Never defaults omitted fields to `""` or `null` so existing markets preserve byte-identical SHA-256.
 */
export function attachOptionalMarketMedia(
  meta: CommunityMarketMetadataV1,
  draft: Pick<CreateMarketDraft, "imageUrl" | "imageSha256" | "imageAttribution">
): CommunityMarketMetadataWithMedia {
  const out: CommunityMarketMetadataWithMedia = { ...meta };
  if (typeof draft.imageUrl === "string" && draft.imageUrl.length > 0) {
    out.imageUrl = draft.imageUrl;
  }
  if (typeof draft.imageSha256 === "string" && draft.imageSha256.length > 0) {
    out.imageSha256 = draft.imageSha256;
  }
  if (typeof draft.imageAttribution === "string" && draft.imageAttribution.trim().length > 0) {
    out.imageAttribution = draft.imageAttribution.trim();
  }
  return out;
}

export interface CreationCostBreakdown {
  readonly legCount: number;
  readonly bondMicroUsdc: bigint;
  readonly lpSeedTotalMicroUsdc: bigint;
  readonly totalUsdcMicro: bigint;
  readonly rentLamports: bigint;
  readonly txFeeBufferLamports: bigint;
  readonly totalSolLamports: bigint;
  readonly setupSteps: number;
  readonly estimatedSeconds: number;
}

export interface SimplexBracketSpec {
  readonly idx: number;
  readonly label: string;
  readonly comparisonOp: number;
  readonly lowerStrikeMicro: bigint;
  readonly upperStrikeMicro: bigint | undefined;
}

export interface CreateMarketBuildResult {
  readonly legs: PermissionlessMarketLegSpec[];
  readonly metadataRecords: CommunityMarketMetadataV1[];
  readonly metadataHashesHex: string[];
  readonly canonicalJsonPreview: string;
  readonly targetRoute: string;
  readonly world: CreateStudioWorld;
}

export interface DynamicPythFeedInfo {
  readonly feedId: number;
  readonly symbol: string;
  readonly baseAsset: string;
  readonly label: string;
  readonly assetType?: string;
  readonly fallbackSpotUsd?: number;
}

export type ResolvedPythFeedInfo = Pick<
  PythFeedCatalogEntry,
  | "feedId"
  | "symbol"
  | "baseAsset"
  | "label"
  | "fallbackSpotUsd"
  | "defaultTickSizeMicroUsdc"
  | "isCoreCollateralFeed"
>;

export function isValidPythLazerFeedId(feedId: number): boolean {
  return Number.isInteger(feedId) && feedId > 0 && feedId <= 65_535;
}

export function resolvePythFeedInfo(
  feedId: number,
  dynamicFeeds?: readonly DynamicPythFeedInfo[]
): ResolvedPythFeedInfo | null {
  const staticEntry = getPythFeedById(feedId);
  if (staticEntry) return staticEntry;
  const dyn = dynamicFeeds?.find((f) => f.feedId === feedId);
  if (dyn) {
    return {
      feedId: dyn.feedId,
      symbol: dyn.symbol,
      baseAsset: dyn.baseAsset,
      label: dyn.label,
      fallbackSpotUsd: dyn.fallbackSpotUsd ?? 100,
      defaultTickSizeMicroUsdc: 10_000,
      isCoreCollateralFeed: false,
    };
  }
  if (!isValidPythLazerFeedId(feedId)) return null;
  return {
    feedId,
    symbol: `PYTH-${feedId}/USD`,
    baseAsset: `FEED${feedId}`,
    label: `Pyth Lazer Feed ${feedId}`,
    fallbackSpotUsd: 100,
    defaultTickSizeMicroUsdc: 10_000,
    isCoreCollateralFeed: false,
  };
}

export function getPermissionlessPerpFeeds(): readonly PythFeedCatalogEntry[] {
  return PYTH_FEED_CATALOG.filter((f) => !f.isCoreCollateralFeed);
}

/**
 * Resolve the best available live spot USD for a catalog or dynamic Pyth feed from active indexed markets,
 * falling back to `PYTH_FEED_CATALOG` or caller-provided dynamic spot when no live perp exists yet.
 */
export function resolveFeedSpotUsd(
  feedId: number,
  markets: readonly ExtendedMarketDto[],
  dynamicFeeds?: readonly DynamicPythFeedInfo[]
): number {
  const feed = resolvePythFeedInfo(feedId, dynamicFeeds);
  for (const m of markets) {
    if (m.instrumentKind !== INSTRUMENT_LINEAR_PERP || m.fundingRate || m.equation) continue;
    const matchesFeed =
      m.pythLazerFeedId === feedId ||
      (feed && m.symbol.toUpperCase().startsWith(`${feed.baseAsset}-`));
    if (!matchesFeed) continue;
    const idxUsd = q64MicroToUsd(safeBigInt(m.indexPriceQ64, 0n));
    if (Number.isFinite(idxUsd) && idxUsd > 0) return idxUsd;
    const markUsd = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
    if (Number.isFinite(markUsd) && markUsd > 0) return markUsd;
  }
  return feed?.fallbackSpotUsd ?? 100;
}

export function getEligibleProbWeightedEvents(
  markets: readonly ExtendedMarketDto[]
): ExtendedMarketDto[] {
  return markets.filter(
    (m) =>
      m.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
      m.marketStatus === 1 &&
      !m.fundingRate &&
      !m.equation &&
      (safeBigInt(m.ammTotalLpShares, 0n) > 0n || safeBigInt(m.ammL0Q64, 0n) > 0n)
  );
}

export function getEligibleFundingSourcePerps(
  markets: readonly ExtendedMarketDto[]
): ExtendedMarketDto[] {
  const occupiedSources = new Set<number>();
  for (const m of markets) {
    if ((m.fundingRate || m.equation?.eqOp === EQ_OP_FUNDING_RATE_EMA) && !m.microSlab?.windDown) {
      const src = m.fundingRate?.sourceMarketId ?? m.equation?.linkedEventMktId;
      if (src !== undefined && src > 0) occupiedSources.add(src);
    }
  }
  return markets.filter(
    (m) =>
      m.instrumentKind === INSTRUMENT_LINEAR_PERP &&
      m.marketStatus === 1 &&
      !m.fundingRate &&
      !m.equation &&
      (!m.microSlab?.isolated || m.microSlab.graduated) &&
      !occupiedSources.has(m.marketId)
  );
}

export function formatStrikeUsdLabel(usd: number): string {
  if (!Number.isFinite(usd)) return "$0";
  if (usd >= 1000) {
    return `$${usd.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  }
  if (usd >= 1) {
    return `$${usd.toLocaleString("en-US", { maximumFractionDigits: Number.isInteger(usd) ? 0 : 2 })}`;
  }
  return `$${usd.toFixed(4)}`;
}

/**
 * Validate `1..=5` cut points and return `2..=6` contiguous disjoint brackets
 * (`< K1`, `K1..K2`, ..., `>= Kn`).
 */
export function validateSimplexBoundaries(boundariesUsd: readonly number[]): {
  ok: boolean;
  error?: string;
  brackets: SimplexBracketSpec[];
} {
  if (boundariesUsd.length < 1 || boundariesUsd.length > 5) {
    return {
      ok: false,
      error: "Multi-Range markets require between 2 and 6 contiguous brackets (1 to 5 split prices).",
      brackets: [],
    };
  }
  const micros: bigint[] = [];
  for (let i = 0; i < boundariesUsd.length; i += 1) {
    const val = boundariesUsd[i]!;
    if (!Number.isFinite(val) || val <= 0) {
      return { ok: false, error: `Split price #${i + 1} must be greater than $0.`, brackets: [] };
    }
    const m = BigInt(Math.round(val * 1_000_000));
    if (m <= 0n || m >= MICRO_MAX_STRIKE_MICRO_USDC) {
      return { ok: false, error: `Split price #${i + 1} is out of valid range.`, brackets: [] };
    }
    if (i > 0 && m <= micros[i - 1]!) {
      return {
        ok: false,
        error: "Split prices must be strictly increasing from lowest to highest.",
        brackets: [],
      };
    }
    micros.push(m);
  }

  const n = micros.length + 1;
  const brackets: SimplexBracketSpec[] = [];
  for (let i = 0; i < n; i += 1) {
    if (i === 0) {
      brackets.push({
        idx: 0,
        label: `< ${formatStrikeUsdLabel(boundariesUsd[0]!)}`,
        comparisonOp: COMPARE_STRICTLY_LESS,
        lowerStrikeMicro: micros[0]!,
        upperStrikeMicro: undefined,
      });
    } else if (i === n - 1) {
      brackets.push({
        idx: i,
        label: `\u2265 ${formatStrikeUsdLabel(boundariesUsd[n - 2]!)}`,
        comparisonOp: COMPARE_GREATER_OR_EQUAL,
        lowerStrikeMicro: micros[n - 2]!,
        upperStrikeMicro: undefined,
      });
    } else {
      brackets.push({
        idx: i,
        label: `${formatStrikeUsdLabel(boundariesUsd[i - 1]!)} \u2013 ${formatStrikeUsdLabel(boundariesUsd[i]!)}`,
        comparisonOp: COMPARE_IN_RANGE,
        lowerStrikeMicro: micros[i - 1]!,
        upperStrikeMicro: micros[i]!,
      });
    }
  }
  return { ok: true, brackets };
}

export function computeFormulaPreview(params: {
  op: FormulaOpKey;
  feedAId: number;
  feedBId: number;
  spotA: number;
  spotB: number;
  eventProb?: number;
  eventLabel?: string;
  spreadBiasUsd: number;
  scaleExp: number;
}): { valueUsd: number; expression: string; symbol: string; eqOp: number } {
  const symA = getPythFeedById(params.feedAId)?.baseAsset ?? `FEED${params.feedAId}`;
  const symB = getPythFeedById(params.feedBId)?.baseAsset ?? `FEED${params.feedBId}`;
  const scale = Math.pow(10, Math.max(-2, Math.min(3, Math.trunc(params.scaleExp))));
  const scaleTag = scale === 1 ? "" : scale > 1 ? ` \u00D7 ${scale}` : ` \u00F7 ${Math.round(1 / scale)}`;

  if (params.op === "ratio") {
    const val = params.spotB > 0 ? (params.spotA / params.spotB) * scale : 1;
    return {
      valueUsd: Math.max(0.01, val),
      expression: `${symA} \u00F7 ${symB}${scaleTag}`,
      symbol: `${symA}-${symB}-RATIO`,
      eqOp: EQ_OP_RATIO,
    };
  }
  if (params.op === "spread") {
    const bias = Math.max(0, Math.round(params.spreadBiasUsd));
    const val = (params.spotA - params.spotB + bias) * scale;
    const biasText = bias > 0 ? ` + $${bias}` : "";
    return {
      valueUsd: Math.max(1, val),
      expression: `(${symA} \u2212 ${symB}${biasText})${scaleTag}`,
      symbol: `${symA}-${symB}-SPREAD`,
      eqOp: EQ_OP_SPREAD,
    };
  }
  if (params.op === "product") {
    const val = params.spotA * params.spotB * scale;
    return {
      valueUsd: Math.max(0.01, val),
      expression: `${symA} \u00D7 ${symB}${scaleTag}`,
      symbol: `${symA}-X-${symB}`,
      eqOp: EQ_OP_PRODUCT,
    };
  }
  const prob = Math.max(0.01, Math.min(0.99, params.eventProb ?? 0.5));
  const val = params.spotA * prob * scale;
  const evtShort = params.eventLabel?.trim() || "EVENT";
  return {
    valueUsd: Math.max(0.01, val),
    expression: `${symA} \u00D7 P(${evtShort})${scaleTag}`,
    symbol: `${symA}-X-${toKebabSlug(evtShort).toUpperCase().slice(0, 8)}`,
    eqOp: EQ_OP_PROB_WEIGHTED,
  };
}

/**
 * Exact on-chain pm-AMM initial LP seed USDC debit matching Rust `oracle.rs`
 * (`ceil(max(x0, y0)) * 1_000_000` micro-USDC via `optimalReservesQ64`).
 */
export function computePmAmmInitSeedMicroUsdc(lpLots: bigint, initProbBps: number): bigint {
  if (lpLots <= 0n) return 0n;
  const clampedProb = Math.max(100, Math.min(9_900, Math.round(initProbBps)));
  const zQ64 = normalPpfQ64(bpsToQ64(clampedProb));
  const { xQ64, yQ64 } = optimalReservesQ64(zQ64, lpLots << 64n);
  const maxReserveQ64 = xQ64 >= yQ64 ? xQ64 : yQ64;
  const oneQ64Minus1 = (1n << 64n) - 1n;
  const initPairsLots = (maxReserveQ64 + oneQ64Minus1) >> 64n;
  return initPairsLots * 1_000_000n;
}

export interface NormalizedCategoricalCandidate {
  readonly idx: number;
  readonly label: string;
  readonly initProbBps: number;
}

/**
 * Validate `2..=8` mutually exclusive categorical event candidates and normalize their
 * starting probabilities to exact integer basis points summing to `10_000`.
 */
export function validateCategoricalCandidates(
  candidates: readonly CategoricalCandidateDraft[]
): { ok: boolean; error?: string; normalized: NormalizedCategoricalCandidate[] } {
  if (candidates.length < 2 || candidates.length > 8) {
    return {
      ok: false,
      error: "Multi-choice events require between 2 and 8 mutually exclusive outcomes.",
      normalized: [],
    };
  }
  const seen = new Set<string>();
  let pctSum = 0;
  for (let i = 0; i < candidates.length; i += 1) {
    const c = candidates[i]!;
    const label = c.label.trim().replace(/\s+/g, " ");
    if (label.length < 2 || label.length > 64) {
      return {
        ok: false,
        error: `Outcome #${i + 1} name must be between 2 and 64 characters.`,
        normalized: [],
      };
    }
    const key = label.toLowerCase();
    if (seen.has(key)) {
      return {
        ok: false,
        error: `Duplicate outcome name "${label}". Every candidate must be unique.`,
        normalized: [],
      };
    }
    seen.add(key);
    const pct = Number(c.initProbPct);
    if (!Number.isFinite(pct) || pct < 2 || pct > 96) {
      return {
        ok: false,
        error: `Starting probability for "${label}" must be between 2% and 96%.`,
        normalized: [],
      };
    }
    pctSum += pct;
  }
  if (pctSum < 95 || pctSum > 105) {
    return {
      ok: false,
      error: `Starting probabilities sum to ${pctSum.toFixed(1)}% (must be close to 100%).`,
      normalized: [],
    };
  }

  // Proportional normalization to exact 10_000 bps sum with iterative remainder distribution
  // across all legs that still have headroom within [200, 9_600] (`P1-6`: fixes [96%, 2%] sum bug!).
  const rawBps = candidates.map((c) =>
    Math.max(200, Math.min(9_600, Math.round((Number(c.initProbPct) / pctSum) * 10_000)))
  );
  let rem = 10_000 - rawBps.reduce((acc, v) => acc + v, 0);
  let guard = 0;
  while (rem !== 0 && guard < 16) {
    guard += 1;
    const order = rawBps
      .map((val, idx) => ({ val, idx }))
      .sort((a, b) => (rem > 0 ? b.val - a.val : a.val - b.val));
    let moved = false;
    for (const { idx } of order) {
      if (rem === 0) break;
      if (rem > 0 && rawBps[idx]! < 9_600) {
        const add = Math.min(rem, 9_600 - rawBps[idx]!);
        rawBps[idx] = rawBps[idx]! + add;
        rem -= add;
        moved = true;
      } else if (rem < 0 && rawBps[idx]! > 200) {
        const sub = Math.min(-rem, rawBps[idx]! - 200);
        rawBps[idx] = rawBps[idx]! - sub;
        rem += sub;
        moved = true;
      }
    }
    if (!moved) break;
  }

  return {
    ok: true,
    normalized: candidates.map((c, idx) => ({
      idx,
      label: c.label.trim(),
      initProbBps: rawBps[idx]!,
    })),
  };
}

/**
 * Collect all non-empty resolution source URLs configured on a Community Event draft.
 */
export function collectEventSourceUrls(
  draft: Pick<CreateMarketDraft, "eventSourceUrl" | "eventSecondarySourceUrl">
): string[] {
  const out: string[] = [];
  const primary = draft.eventSourceUrl.trim();
  if (extractUrlDomain(primary) !== null) out.push(primary);
  const secondary = draft.eventSecondarySourceUrl.trim();
  if (extractUrlDomain(secondary) !== null && secondary !== primary) out.push(secondary);
  return out;
}

/**
 * Run the deterministic Verdict 12-rule pre-creation ambiguity linter against a Community Event draft.
 */
export function lintCommunityEventDraft(draft: CreateMarketDraft): VerdictLintReport {
  const rawSources: string[] = [];
  const primary = draft.eventSourceUrl.trim();
  if (primary.length > 0 && primary.toLowerCase() !== "https://") {
    rawSources.push(primary);
  }
  const secondary = draft.eventSecondarySourceUrl.trim();
  if (secondary.length > 0 && secondary.toLowerCase() !== "https://" && secondary !== primary) {
    rawSources.push(secondary);
  }
  const cutoffUtcIso =
    Number.isFinite(draft.eventCutoffTsS) && draft.eventCutoffTsS > 0
      ? new Date(draft.eventCutoffTsS * 1000).toISOString()
      : undefined;
  return lintResolutionRules({
    question: draft.eventTitle,
    rules: draft.eventYesNoCriteria,
    sources: rawSources,
    cutoffUtcIso,
    candidates:
      draft.eventMode === "multi_choice"
        ? draft.eventCandidates.map((c) => c.label)
        : undefined,
  });
}

export function computeCreationCosts(draft: CreateMarketDraft): CreationCostBreakdown {
  const isMultiChoiceEvent =
    draft.marketType === "community_event" && draft.eventMode === "multi_choice";
  const legCount =
    draft.marketType === "range_simplex"
      ? Math.max(2, Math.min(6, draft.rangeBoundariesUsd.length + 1))
      : isMultiChoiceEvent
        ? Math.max(2, Math.min(8, draft.eventCandidates.length))
        : 1;

  const bondMicroUsdc =
    draft.marketType === "binary_pyth"
      ? MICRO_MIN_BOND_BINARY_MICRO_USDC
      : draft.marketType === "range_simplex"
        ? MICRO_MIN_BOND_SIMPLEX_MICRO_USDC
        : MICRO_MIN_BOND_MICRO_USDC;

  let lpSeedPerLegLots = 0n;
  let lpSeedTotalMicroUsdc = 0n;
  if (draft.marketType === "binary_pyth") {
    lpSeedPerLegLots = draft.binaryLpSeedUsd >= 50 ? BigInt(Math.floor(draft.binaryLpSeedUsd)) : 0n;
    lpSeedTotalMicroUsdc = computePmAmmInitSeedMicroUsdc(lpSeedPerLegLots, 5_000);
  } else if (draft.marketType === "range_simplex") {
    lpSeedPerLegLots =
      draft.rangeLpSeedPerBucketUsd >= 50 ? BigInt(Math.floor(draft.rangeLpSeedPerBucketUsd)) : 0n;
    const initProbBps = Math.max(500, Math.min(9_500, Math.round(10_000 / legCount)));
    lpSeedTotalMicroUsdc = computePmAmmInitSeedMicroUsdc(lpSeedPerLegLots, initProbBps) * BigInt(legCount);
  } else if (draft.marketType === "community_event") {
    lpSeedPerLegLots = draft.eventLpSeedUsd >= 50 ? BigInt(Math.floor(draft.eventLpSeedUsd)) : 0n;
    if (isMultiChoiceEvent && lpSeedPerLegLots > 0n) {
      const check = validateCategoricalCandidates(draft.eventCandidates);
      if (check.ok) {
        for (const c of check.normalized) {
          lpSeedTotalMicroUsdc += computePmAmmInitSeedMicroUsdc(lpSeedPerLegLots, c.initProbBps);
        }
      } else {
        const eqProbBps = Math.max(500, Math.min(9_500, Math.round(10_000 / legCount)));
        lpSeedTotalMicroUsdc = computePmAmmInitSeedMicroUsdc(lpSeedPerLegLots, eqProbBps) * BigInt(legCount);
      }
    } else {
      lpSeedTotalMicroUsdc = computePmAmmInitSeedMicroUsdc(lpSeedPerLegLots, 5_000);
    }
  }

  const totalUsdcMicro = bondMicroUsdc + lpSeedTotalMicroUsdc;
  const perLegRent =
    ESTIMATED_MARKET_RENT_LAMPORTS + (lpSeedPerLegLots > 0n ? ESTIMATED_LP_POS_RENT_LAMPORTS : 0n);
  const rentLamports = perLegRent * BigInt(legCount);
  const txFeeBufferLamports = 5_000_000n * BigInt(legCount);
  const totalSolLamports = rentLamports + txFeeBufferLamports;
  const setupSteps = SLAB_ALLOC_TX_COUNT * legCount;
  const estimatedSeconds = legCount === 1 ? 12 : Math.min(60, 10 + legCount * 5);

  return {
    legCount,
    bondMicroUsdc,
    lpSeedTotalMicroUsdc,
    totalUsdcMicro,
    rentLamports,
    txFeeBufferLamports,
    totalSolLamports,
    setupSteps,
    estimatedSeconds,
  };
}

export function createDefaultDraft(
  initialTab: CreateStudioWorld,
  markets: readonly ExtendedMarketDto[],
  nowTsS = Math.floor(Date.now() / 1000)
): CreateMarketDraft {
  const defaultExpiry = nowTsS + 7 * 86_400;
  const solSpot = Math.round(resolveFeedSpotUsd(6, markets));
  const ethSpot = Math.round(resolveFeedSpotUsd(2, markets));
  const lowSplit = Math.max(10, Math.round((solSpot * 0.9) / 5) * 5);
  const highSplit = Math.max(lowSplit + 15, Math.round((solSpot * 1.1) / 5) * 5);
  const eligibleEvents = getEligibleProbWeightedEvents(markets);
  const eligibleFundingSources = getEligibleFundingSourcePerps(markets);

  return {
    marketType: initialTab === "perps" ? "community_perp" : "binary_pyth",
    binaryFeedId: 6,
    binaryStrikeUsd: Math.max(10, Math.round((solSpot * 1.1) / 5) * 5),
    binaryDirection: "above",
    binaryExpiryTsS: defaultExpiry,
    binaryLpSeedUsd: 0,
    rangeFeedId: 6,
    rangeBoundariesUsd: [lowSplit, highSplit],
    rangeExpiryTsS: defaultExpiry,
    rangeLpSeedPerBucketUsd: 0,
    perpFeedId: 2,
    perpInitPriceUsd: Math.max(1, ethSpot),
    perpTakerFeeBps: 20,
    perpMakerRebateBps: 5,
    formulaOp: "ratio",
    formulaFeedAId: 6,
    formulaFeedBId: 2,
    formulaSpreadBiasUsd: 50,
    formulaScaleExp: 3,
    formulaLinkedEventId: eligibleEvents[0]?.marketId ?? 0,
    formulaTakerFeeBps: 20,
    formulaMakerRebateBps: 5,
    fundingSourceMarketId: eligibleFundingSources[0]?.marketId ?? 0,
    fundingParUsd: 100,
    eventMode: "single",
    eventCandidates: MULTI_CHOICE_EVENT_TEMPLATES[0]!.candidates.map((c) => ({ ...c })),
    eventTitle: "",
    eventCategory: "Macro",
    eventSourceUrl: "https://",
    eventSecondarySourceUrl: "",
    eventSelector: "Official press release / published figure",
    eventYesNoCriteria: "Resolves YES if the official source confirms the outcome before cutoff UTC; otherwise NO.",
    eventTooEarlyRule: DEFAULT_VERDICT_TOO_EARLY_RULE,
    eventAmbiguousRule: DEFAULT_VERDICT_AMBIGUOUS_RULE,
    eventVoidCondition: "Emergency Void after +7 days if cancelled or unresolved (50/50 binary or 1/N pro-rata multi-choice).",
    eventCutoffTsS: nowTsS + 14 * 86_400,
    eventLpSeedUsd: 0,
  };
}

export function validateCreateMarketDraft(
  draft: CreateMarketDraft,
  markets: readonly ExtendedMarketDto[],
  nowTsS = Math.floor(Date.now() / 1000)
): string | null {
  // Match Rust `oracle.rs` `[now + 900s, now + 365d]` with 60s clock-skew margin and 1d ceiling buffer
  const minFutureExpiry = nowTsS + 960;
  const maxFutureExpiry = nowTsS + 364 * 86_400;

  if (draft.marketType === "binary_pyth") {
    if (!isValidPythLazerFeedId(draft.binaryFeedId)) return "Select a verified Pyth price feed.";
    if (!Number.isFinite(draft.binaryStrikeUsd) || draft.binaryStrikeUsd <= 0) {
      return "Enter a target strike price greater than $0.";
    }
    if (draft.binaryExpiryTsS < minFutureExpiry) {
      return "Expiry must be at least 16 minutes in the future.";
    }
    if (draft.binaryExpiryTsS > maxFutureExpiry) {
      return "Expiry must be within 364 days from now.";
    }
    if (draft.binaryLpSeedUsd > 0 && draft.binaryLpSeedUsd < 50) {
      return "Initial LP pool seed must be $0 or at least $50.";
    }
    return null;
  }

  if (draft.marketType === "range_simplex") {
    if (!isValidPythLazerFeedId(draft.rangeFeedId)) return "Select a verified Pyth price feed.";
    const check = validateSimplexBoundaries(draft.rangeBoundariesUsd);
    if (!check.ok) return check.error ?? "Invalid price range boundaries.";
    if (draft.rangeExpiryTsS < minFutureExpiry) {
      return "Expiry must be at least 16 minutes in the future.";
    }
    if (draft.rangeExpiryTsS > maxFutureExpiry) {
      return "Expiry must be within 364 days from now.";
    }
    if (draft.rangeLpSeedPerBucketUsd > 0 && draft.rangeLpSeedPerBucketUsd < 50) {
      return "Optional LP seed per bucket must be $0 or at least $50.";
    }
    return null;
  }

  if (draft.marketType === "community_perp") {
    const feed = resolvePythFeedInfo(draft.perpFeedId);
    if (!feed || feed.isCoreCollateralFeed) {
      return "Choose a non-core Pyth feed (core SOL feed is reserved for Core Perps).";
    }
    if (!Number.isFinite(draft.perpInitPriceUsd) || draft.perpInitPriceUsd <= 0 || draft.perpInitPriceUsd > 1_000_000_000) {
      return "Starting reference price must be greater than $0 and at most $1,000,000,000.";
    }
    if (draft.perpTakerFeeBps < 5 || draft.perpTakerFeeBps > 100) {
      return "Taker fee must be between 0.05% (5 bps) and 1.00% (100 bps).";
    }
    const maxRebate = Math.floor(draft.perpTakerFeeBps / 2);
    if (draft.perpMakerRebateBps < 0 || draft.perpMakerRebateBps > maxRebate) {
      return `Maker rebate cannot exceed half of the taker fee (${(maxRebate / 100).toFixed(2)}%).`;
    }
    return null;
  }

  if (draft.marketType === "formula_perp") {
    if (!isValidPythLazerFeedId(draft.formulaFeedAId)) return "Select Asset A from the Pyth catalog.";
    if (draft.formulaOp === "prob_weighted") {
      const eligible = getEligibleProbWeightedEvents(markets);
      if (!eligible.some((m) => m.marketId === draft.formulaLinkedEventId)) {
        return "Select an active binary prediction market with LP liquidity.";
      }
    } else {
      if (!isValidPythLazerFeedId(draft.formulaFeedBId)) return "Select Asset B from the Pyth catalog.";
      if (draft.formulaFeedAId === draft.formulaFeedBId && draft.formulaOp !== "product") {
        return "Asset A and Asset B must be different feeds for Ratio and Spread formulas.";
      }
    }
    if (draft.formulaTakerFeeBps < 5 || draft.formulaTakerFeeBps > 100) {
      return "Taker fee must be between 0.05% and 1.00%.";
    }
    return null;
  }

  if (draft.marketType === "funding_swap") {
    const eligible = getEligibleFundingSourcePerps(markets);
    if (!eligible.some((m) => m.marketId === draft.fundingSourceMarketId)) {
      return "Select an eligible Core or Upgraded Perp without an active Funding Swap.";
    }
    return null;
  }

  // community_event (DCR — Single Yes/No OR Multi-Choice 2..8 Categorical Simplex)
  const trimmedEventTitle = draft.eventTitle.trim();
  if (trimmedEventTitle.length < 10) {
    return draft.eventMode === "multi_choice"
      ? "Enter a clear event question (at least 10 characters, e.g. 'Who will win the Champions League?')."
      : "Enter a clear Yes/No question (at least 10 characters).";
  }
  if (trimmedEventTitle.length > 120) {
    return "Event title must be 120 characters or fewer.";
  }
  if (draft.eventMode === "multi_choice") {
    const candCheck = validateCategoricalCandidates(draft.eventCandidates);
    if (!candCheck.ok) return candCheck.error ?? "Invalid multi-choice outcomes.";
  }
  const url = draft.eventSourceUrl.trim();
  if (extractUrlDomain(url) === null || url.length > 300) {
    return "Enter a valid public https:// primary resolution source URL (<= 300 chars).";
  }
  const secUrl = draft.eventSecondarySourceUrl.trim();
  if (secUrl.length > 0 && (extractUrlDomain(secUrl) === null || secUrl.length > 300)) {
    return "Secondary resolution source must be a valid public https:// URL <= 300 chars (or leave blank).";
  }
  if (draft.eventYesNoCriteria.trim().length < 40) {
    return "Describe clear, objective resolution criteria (at least 40 characters).";
  }
  if (draft.eventVoidCondition.trim().length < 8) {
    return "Specify a clear void/refund condition.";
  }
  if (draft.eventCutoffTsS < minFutureExpiry) {
    return "Cutoff date/time must be at least 16 minutes in the future.";
  }
  if (draft.eventCutoffTsS > maxFutureExpiry) {
    return "Cutoff date/time must be within 364 days from now.";
  }
  if (draft.eventLpSeedUsd > 0 && draft.eventLpSeedUsd < 50) {
    return draft.eventMode === "multi_choice"
      ? "Optional LP pool seed per outcome must be $0 or at least $50."
      : "Initial LP pool seed must be $0 or at least $50.";
  }
  const lint = lintCommunityEventDraft(draft);
  const firstBlocker = lint.flags.find((f) => f.severity === "high");
  if (firstBlocker) {
    return `Resolution rule check: ${firstBlocker.description}`;
  }
  return null;
}

function formatShortDateTag(tsS: number): string {
  const d = new Date(tsS * 1000);
  const mon = d.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const day = d.getUTCDate();
  return `${mon} ${day}`;
}

export function buildCreateMarketPlan(params: {
  draft: CreateMarketDraft;
  allocatedMarketIds: readonly number[];
  creatorPubkey: string;
  subaccountId: number;
  programId: PublicKey;
  markets: readonly ExtendedMarketDto[];
  dynamicFeeds?: readonly DynamicPythFeedInfo[];
  nowTsS?: number;
}): CreateMarketBuildResult {
  const { draft, allocatedMarketIds, creatorPubkey, subaccountId, programId, markets, dynamicFeeds } = params;
  const nowTsS = params.nowTsS ?? Math.floor(Date.now() / 1000);
  const primaryId = allocatedMarketIds[0];
  if (!primaryId || primaryId < 0x8000) {
    throw new Error("Allocated market ID must be >= 32768.");
  }

  const legs: PermissionlessMarketLegSpec[] = [];
  const metadataRecords: CommunityMarketMetadataV1[] = [];
  const metadataHashesHex: string[] = [];

  if (draft.marketType === "binary_pyth") {
    const feed = resolvePythFeedInfo(draft.binaryFeedId, dynamicFeeds);
    if (!feed) throw new Error("Unknown Pyth feed.");
    const strikeMicro = BigInt(Math.round(draft.binaryStrikeUsd * 1_000_000));
    const isAbove = draft.binaryDirection === "above";
    const opSymbol = isAbove ? "\u2265" : "<";
    const dateTag = formatShortDateTag(draft.binaryExpiryTsS);
    const strikeLabel = formatStrikeUsdLabel(draft.binaryStrikeUsd);
    const symbol = `${feed.baseAsset}-${isAbove ? "ABOVE" : "BELOW"}-${Math.round(draft.binaryStrikeUsd)}`;
    const slug = toKebabSlug(`${feed.baseAsset}-${isAbove ? "above" : "below"}-${Math.round(draft.binaryStrikeUsd)}-${primaryId}`);
    const title = `Will ${feed.baseAsset} finish ${isAbove ? "at or above" : "below"} ${strikeLabel} by ${dateTag}?`;
    const mktPk = deriveMarketStatePda(primaryId, programId).address.toBase58();
    const resSpec: CommunityResolutionSpecV1 = {
      version: "ResolutionSpecV1",
      marketId: primaryId,
      symbol,
      question: title,
      sourceUrl: "https://hermes.pyth.network",
      selector: `pyth_feed_${feed.feedId}`,
      cutoffTsS: draft.binaryExpiryTsS,
      comparisonOp: isAbove ? ">=" : "<",
      thresholdBpsOrValue: strikeMicro.toString(),
      voidCondition: "Emergency void after 48h if Pyth feed fails to report.",
      quorumRule: "Parametric Pyth Lazer",
    };
    const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
      {
        version: "MeridianMarketMetaV1",
        marketId: primaryId,
        marketPubkey: mktPk,
        symbol,
        title,
        question: title,
        slug,
        category: "Crypto",
        resolutionSummary: `Resolves YES if ${feed.symbol} ${opSymbol} ${strikeLabel} at ${new Date(draft.binaryExpiryTsS * 1000).toUTCString()}.`,
        resolutionSpec: resSpec,
        creatorPubkey,
        createdAtTsS: nowTsS,
      },
      draft
    );
    const hashBytes = computeMetadataHashBytes(meta);
    const hashHex = computeMetadataHashHex(meta);
    const lpLots = draft.binaryLpSeedUsd >= 50 ? BigInt(Math.floor(draft.binaryLpSeedUsd)) : 0n;

    legs.push({
      marketId: primaryId,
      instrumentKind: INSTRUMENT_BINARY_OUTCOME,
      riskGroupId: 255,
      resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
      comparisonOp: isAbove ? COMPARE_GREATER_OR_EQUAL : COMPARE_STRICTLY_LESS,
      pythLazerFeedId: feed.feedId,
      baseTakerFeeBps: 10,
      baseMakerRebateBps: -2,
      ammFBaseBps: 30,
      initMarkProbOrPriceBps: 5_000,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: BigInt(draft.binaryExpiryTsS),
      parametricStrikeMicroUsdc: strikeMicro,
      ammInitialLLots: lpLots,
      resolutionSpecHash: hashBytes,
      microSlab: {
        bondMicroUsdc: MICRO_MIN_BOND_BINARY_MICRO_USDC,
        creatorSubaccountId: subaccountId,
      },
    });
    metadataRecords.push(meta);
    metadataHashesHex.push(hashHex);

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(meta),
      targetRoute: `/predict/${slug}`,
      world: "predict",
    };
  }

  if (draft.marketType === "range_simplex") {
    const feed = resolvePythFeedInfo(draft.rangeFeedId, dynamicFeeds);
    if (!feed) throw new Error("Unknown Pyth feed.");
    const parsed = validateSimplexBoundaries(draft.rangeBoundariesUsd);
    if (!parsed.ok) throw new Error(parsed.error ?? "Invalid range boundaries.");
    const n = parsed.brackets.length;
    if (allocatedMarketIds.length < n) {
      throw new Error(`Expected ${n} contiguous market IDs for Multi-Range cluster.`);
    }
    const anchorId = allocatedMarketIds[0]!;
    const dateTag = formatShortDateTag(draft.rangeExpiryTsS);
    const clusterHeading = `${feed.baseAsset} Price Range (${dateTag})`;
    const clusterSlug = toKebabSlug(`${feed.baseAsset}-range-${anchorId}`);
    const initProbBps = Math.max(500, Math.min(9_500, Math.round(10_000 / n)));
    const lpLots =
      draft.rangeLpSeedPerBucketUsd >= 50 ? BigInt(Math.floor(draft.rangeLpSeedPerBucketUsd)) : 0n;

    for (let i = 0; i < n; i += 1) {
      const bracket = parsed.brackets[i]!;
      const mId = allocatedMarketIds[i]!;
      const mktPk = deriveMarketStatePda(mId, programId).address.toBase58();
      const symbol = `${feed.baseAsset}-R${i + 1}-${anchorId}`;
      const title = `${clusterHeading}: ${bracket.label}`;
      const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
        {
          version: "MeridianMarketMetaV1",
          marketId: mId,
          marketPubkey: mktPk,
          symbol,
          title,
          question: `Will ${feed.baseAsset} settle in ${bracket.label} on ${dateTag}?`,
          slug: clusterSlug,
          category: "Crypto",
          clusterHeading,
          outcomeLabel: bracket.label,
          resolutionSummary: `Partition leg ${i + 1}/${n} (${bracket.label}) settled via Pyth ${feed.symbol}.`,
          resolutionSpec: {
            version: "ResolutionSpecV1",
            marketId: mId,
            symbol,
            question: title,
            sourceUrl: "https://hermes.pyth.network",
            selector: `pyth_feed_${feed.feedId}`,
            cutoffTsS: draft.rangeExpiryTsS,
            comparisonOp:
              bracket.comparisonOp === COMPARE_STRICTLY_LESS
                ? "<"
                : bracket.comparisonOp === COMPARE_IN_RANGE
                  ? "in_range"
                  : ">=",
            thresholdBpsOrValue: bracket.upperStrikeMicro
              ? `${bracket.lowerStrikeMicro.toString()}..${bracket.upperStrikeMicro.toString()}`
              : bracket.lowerStrikeMicro.toString(),
            voidCondition: "Emergency void after 48h if Pyth feed fails to report.",
            quorumRule: "Parametric Pyth Lazer (Simplex)",
          },
          creatorPubkey,
          createdAtTsS: nowTsS,
        },
        draft
      );
      const hashBytes = computeMetadataHashBytes(meta);
      const hashHex = computeMetadataHashHex(meta);

      legs.push({
        marketId: mId,
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        riskGroupId: 255,
        resolutionKind: RESOLUTION_PARAMETRIC_PYTH,
        comparisonOp: bracket.comparisonOp,
        pythLazerFeedId: feed.feedId,
        baseTakerFeeBps: 10,
        baseMakerRebateBps: -2,
        ammFBaseBps: 30,
        initMarkProbOrPriceBps: initProbBps,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: BigInt(draft.rangeExpiryTsS),
        parametricStrikeMicroUsdc: bracket.lowerStrikeMicro,
        ammInitialLLots: lpLots,
        resolutionSpecHash: hashBytes,
        simplex: {
          simplexGroupId: anchorId,
          simplexNOutcomes: n,
          simplexOutcomeIdx: i,
          simplexAnchorMarketId: anchorId,
        },
        microSlab: {
          bondMicroUsdc: i === 0 ? MICRO_MIN_BOND_SIMPLEX_MICRO_USDC : 0n,
          creatorSubaccountId: subaccountId,
          upperStrikeMicroUsdc: bracket.upperStrikeMicro,
        },
      });
      metadataRecords.push(meta);
      metadataHashesHex.push(hashHex);
    }

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(metadataRecords[0]!),
      targetRoute: `/predict/${clusterSlug}?outcome=${anchorId}`,
      world: "predict",
    };
  }

  if (draft.marketType === "community_perp") {
    const feed = resolvePythFeedInfo(draft.perpFeedId, dynamicFeeds);
    if (!feed || feed.isCoreCollateralFeed) {
      throw new Error("Invalid non-core Pyth feed for Community Perp.");
    }
    const taker = Math.max(5, Math.min(100, Math.round(draft.perpTakerFeeBps)));
    const rebate = -Math.min(Math.floor(taker / 2), Math.abs(Math.round(draft.perpMakerRebateBps)));
    const symbol = `${feed.baseAsset}-PERP`;
    const slug = toKebabSlug(`${feed.baseAsset}-perp-${primaryId}`);
    const title = `${feed.label} Community Perpetual`;
    const mktPk = deriveMarketStatePda(primaryId, programId).address.toBase58();
    const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
      {
        version: "MeridianMarketMetaV1",
        marketId: primaryId,
        marketPubkey: mktPk,
        symbol,
        title,
        slug,
        category: "Perps",
        resolutionSummary: `Isolated perpetual tracking live Pyth ${feed.symbol}.`,
        creatorPubkey,
        createdAtTsS: nowTsS,
      },
      draft
    );
    const hashBytes = computeMetadataHashBytes(meta);
    const hashHex = computeMetadataHashHex(meta);

    const exactMarkMicro = BigInt(Math.max(1, Math.round(draft.perpInitPriceUsd * 1_000_000)));
    const needsMicroOverride = draft.perpInitPriceUsd < 1 || draft.perpInitPriceUsd > 65_535;
    legs.push({
      marketId: primaryId,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      tickSizeMicroUsdc: feed.defaultTickSizeMicroUsdc,
      pythLazerFeedId: feed.feedId,
      baseTakerFeeBps: taker,
      baseMakerRebateBps: rebate,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: Math.max(1, Math.min(65_535, Math.round(draft.perpInitPriceUsd))),
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: needsMicroOverride ? exactMarkMicro : 0n,
      ammInitialLLots: 0n,
      resolutionSpecHash: hashBytes,
      microSlab: {
        bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
        creatorSubaccountId: subaccountId,
      },
    });
    metadataRecords.push(meta);
    metadataHashesHex.push(hashHex);

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(meta),
      targetRoute: `/perps/${slug}`,
      world: "perps",
    };
  }

  if (draft.marketType === "formula_perp") {
    const spotA = resolveFeedSpotUsd(draft.formulaFeedAId, markets);
    const spotB = resolveFeedSpotUsd(draft.formulaFeedBId, markets);
    const linkedEvt = markets.find((m) => m.marketId === draft.formulaLinkedEventId);
    const eventProb = linkedEvt
      ? Math.max(0.05, Math.min(0.95, Number(safeBigInt(linkedEvt.markPriceQ64, 0n) * 10_000n >> 64n) / 10_000))
      : 0.5;
    const preview = computeFormulaPreview({
      op: draft.formulaOp,
      feedAId: draft.formulaFeedAId,
      feedBId: draft.formulaFeedBId,
      spotA,
      spotB,
      eventProb,
      eventLabel: linkedEvt?.symbol,
      spreadBiasUsd: draft.formulaSpreadBiasUsd,
      scaleExp: draft.formulaScaleExp,
    });
    const taker = Math.max(5, Math.min(100, Math.round(draft.formulaTakerFeeBps)));
    const rebate = -Math.min(Math.floor(taker / 2), Math.abs(Math.round(draft.formulaMakerRebateBps)));
    const slug = toKebabSlug(`${preview.symbol}-${primaryId}`);
    const title = `Formula Perp: ${preview.expression}`;
    const mktPk = deriveMarketStatePda(primaryId, programId).address.toBase58();
    const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
      {
        version: "MeridianMarketMetaV1",
        marketId: primaryId,
        marketPubkey: mktPk,
        symbol: preview.symbol,
        title,
        slug,
        category: "Formula Perps",
        resolutionSummary: `Isolated Formula Perp tracking ${preview.expression}.`,
        creatorPubkey,
        createdAtTsS: nowTsS,
      },
      draft
    );
    const hashBytes = computeMetadataHashBytes(meta);
    const hashHex = computeMetadataHashHex(meta);
    const isProbWeighted = preview.eqOp === EQ_OP_PROB_WEIGHTED;
    const linkedOrBias = isProbWeighted
      ? draft.formulaLinkedEventId
      : preview.eqOp === EQ_OP_SPREAD
        ? Math.max(0, Math.min(65_535, Math.round(draft.formulaSpreadBiasUsd)))
        : 0;

    const exactFormulaMicro = BigInt(Math.max(1, Math.round(preview.valueUsd * 1_000_000)));
    const needsFormulaMicroOverride =
      !isProbWeighted && (preview.valueUsd < 1 || preview.valueUsd > 65_535);
    legs.push({
      marketId: primaryId,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: draft.formulaFeedAId,
      baseTakerFeeBps: taker,
      baseMakerRebateBps: rebate,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: Math.max(1, Math.min(65_535, Math.round(preview.valueUsd))),
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: needsFormulaMicroOverride ? exactFormulaMicro : 0n,
      ammInitialLLots: 0n,
      resolutionSpecHash: hashBytes,
      equation: {
        feedBId: isProbWeighted ? 0 : draft.formulaFeedBId,
        eqOp: preview.eqOp,
        linkedEventMktId: linkedOrBias,
        scaleExp: Math.max(-2, Math.min(3, Math.trunc(draft.formulaScaleExp))),
      },
      linkedEventMarketId: isProbWeighted ? draft.formulaLinkedEventId : undefined,
      microSlab: {
        bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
        creatorSubaccountId: subaccountId,
      },
    });
    metadataRecords.push(meta);
    metadataHashesHex.push(hashHex);

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(meta),
      targetRoute: `/perps/${slug}`,
      world: "perps",
    };
  }

  if (draft.marketType === "funding_swap") {
    const srcMkt = markets.find((m) => m.marketId === draft.fundingSourceMarketId);
    if (!srcMkt) throw new Error("Select a valid source perpetual market.");
    const parUsd = Math.max(10, Math.min(10_000, Math.round(draft.fundingParUsd || 100)));
    const fundingScaleExp = parUsd < 100 ? -1 : 0;
    const baseTag = srcMkt.symbol.replace(/-PERP$/i, "");
    const symbol = `${baseTag}-FUND-SWAP`;
    const slug = toKebabSlug(`${baseTag}-fund-swap-${primaryId}`);
    const title = `${baseTag} Funding Rate Swap`;
    const mktPk = deriveMarketStatePda(primaryId, programId).address.toBase58();
    const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
      {
        version: "MeridianMarketMetaV1",
        marketId: primaryId,
        marketPubkey: mktPk,
        symbol,
        title,
        slug,
        category: "Funding Swaps",
        resolutionSummary: `Fixed vs. floating funding rate APR swap anchored to ${srcMkt.symbol} (par $${parUsd}).`,
        creatorPubkey,
        createdAtTsS: nowTsS,
      },
      draft
    );
    const hashBytes = computeMetadataHashBytes(meta);
    const hashHex = computeMetadataHashHex(meta);

    legs.push({
      marketId: primaryId,
      instrumentKind: INSTRUMENT_LINEAR_PERP,
      riskGroupId: 2,
      resolutionKind: RESOLUTION_PERPETUAL,
      comparisonOp: 0,
      tickSizeMicroUsdc: 10_000,
      pythLazerFeedId: 0,
      baseTakerFeeBps: 10,
      baseMakerRebateBps: -2,
      ammFBaseBps: 0,
      initMarkProbOrPriceBps: parUsd,
      lotSizeMicroUsdc: 1_000_000n,
      expiryTsS: 0n,
      parametricStrikeMicroUsdc: 0n,
      ammInitialLLots: 0n,
      resolutionSpecHash: hashBytes,
      equation: {
        feedBId: parUsd,
        eqOp: EQ_OP_FUNDING_RATE_EMA,
        linkedEventMktId: srcMkt.marketId,
        scaleExp: fundingScaleExp,
      },
      sourceMarketId: srcMkt.marketId,
      microSlab: {
        bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
        creatorSubaccountId: subaccountId,
      },
    });
    metadataRecords.push(meta);
    metadataHashesHex.push(hashHex);

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(meta),
      targetRoute: `/perps/${slug}`,
      world: "perps",
    };
  }

  // Type 6: community_event (DCR — Single Yes/No OR Multi-Choice 2..8 Categorical Simplex)
  const cleanTitle = draft.eventTitle.trim().slice(0, 140);
  const slugBase = toKebabSlug(cleanTitle).slice(0, 36);
  const sources = collectEventSourceUrls(draft);
  const primarySource = sources[0] ?? draft.eventSourceUrl.trim();
  const cutoffUtcIso = new Date(draft.eventCutoffTsS * 1000).toISOString();
  const rulesText = draft.eventYesNoCriteria.trim();
  const rulesSummary = rulesText.slice(0, 320);
  const rulesHashHex = verdictSha256Hex(rulesText);
  const tooEarlyRule = draft.eventTooEarlyRule.trim() || DEFAULT_VERDICT_TOO_EARLY_RULE;
  const ambiguousRule = draft.eventAmbiguousRule.trim() || DEFAULT_VERDICT_AMBIGUOUS_RULE;
  const lpLots = draft.eventLpSeedUsd >= 50 ? BigInt(Math.floor(draft.eventLpSeedUsd)) : 0n;

  if (draft.eventMode === "multi_choice") {
    const parsedCands = validateCategoricalCandidates(draft.eventCandidates);
    if (!parsedCands.ok) {
      throw new Error(parsedCands.error ?? "Invalid multi-choice candidates.");
    }
    const n = parsedCands.normalized.length;
    if (allocatedMarketIds.length < n) {
      throw new Error(`Expected ${n} contiguous market IDs for Multi-Choice Event cluster.`);
    }
    const anchorId = allocatedMarketIds[0]!;
    const clusterSlug = `${slugBase || "event"}-${anchorId}`;
    const symPrefix = (slugBase.replace(/-/g, "").toUpperCase() || "EVENT").slice(0, 6);
    const allCandidateLabels = parsedCands.normalized.map((c) => c.label);

    for (let i = 0; i < n; i += 1) {
      const cand = parsedCands.normalized[i]!;
      const mId = allocatedMarketIds[i]!;
      const mktPk = deriveMarketStatePda(mId, programId).address.toBase58();
      const symbol = `${symPrefix}-O${i + 1}-${anchorId}`;
      const rawTitle = `${cleanTitle}: ${cand.label}`;
      const title =
        rawTitle.length <= 140
          ? rawTitle
          : `${cleanTitle.slice(0, Math.max(8, 137 - cand.label.length))}\u2026: ${cand.label}`.slice(0, 140);
      const question = `Will "${cand.label}" win: ${cleanTitle}`.slice(0, 280);
      const resSpec: CommunityResolutionSpecV1 = {
        version: "ResolutionSpecV2",
        marketId: mId,
        symbol,
        question,
        sourceUrl: primarySource,
        sources,
        selector: draft.eventSelector.trim() || `Certified winner === ${cand.label}`,
        cutoffTsS: draft.eventCutoffTsS,
        cutoffUtcIso,
        comparisonOp: "DCR_CATEGORICAL_SIMPLEX",
        thresholdBpsOrValue: rulesText,
        yesCriteria: `"${cand.label}" is officially confirmed as the sole winner per ${sources.length} authoritative source(s) by ${cutoffUtcIso}.`,
        noCriteria: `Any other candidate (${allCandidateLabels.filter((l) => l !== cand.label).join(", ")}) wins.`,
        tooEarlyRule,
        ambiguousRule,
        voidCondition: draft.eventVoidCondition.trim(),
        quorumRule:
          "Verdict Multi-Model TEE Panel (Intel TDX + NVIDIA NRAS) -> MERIDIAN 3/5 (5/5 upset) DCR Quorum + 15m Challenge + Human Council (0x23) + 7d 1/N Emergency Void",
        rulesHashHex,
        promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
        resolverPanel: "verdict-tdx-nras-v1",
        clusterType: "categorical_simplex",
        candidateIndex: i,
        candidateCount: n,
        candidateLabel: cand.label,
        allCandidates: allCandidateLabels,
      };
      const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
        {
          version: "MeridianMarketMetaV1",
          marketId: mId,
          marketPubkey: mktPk,
          symbol,
          title,
          question,
          slug: clusterSlug,
          category: draft.eventCategory.trim() || "Sports",
          clusterHeading: cleanTitle,
          outcomeLabel: cand.label.slice(0, 64),
          resolutionSummary: rulesSummary,
          resolutionSpec: resSpec,
          creatorPubkey,
          createdAtTsS: nowTsS,
        },
        draft
      );
      const hashBytes = computeMetadataHashBytes(meta);
      const hashHex = computeMetadataHashHex(meta);

      legs.push({
        marketId: mId,
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        riskGroupId: 255,
        resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
        comparisonOp: COMPARE_GREATER_OR_EQUAL,
        pythLazerFeedId: 0,
        baseTakerFeeBps: 10,
        baseMakerRebateBps: -2,
        ammFBaseBps: 30,
        initMarkProbOrPriceBps: cand.initProbBps,
        lotSizeMicroUsdc: 1_000_000n,
        expiryTsS: BigInt(draft.eventCutoffTsS),
        parametricStrikeMicroUsdc: 0n,
        ammInitialLLots: lpLots,
        resolutionSpecHash: hashBytes,
        simplex: {
          simplexGroupId: anchorId,
          simplexNOutcomes: n,
          simplexOutcomeIdx: i,
          simplexAnchorMarketId: anchorId,
        },
        microSlab: {
          bondMicroUsdc: i === 0 ? MICRO_MIN_BOND_MICRO_USDC : 0n,
          creatorSubaccountId: subaccountId,
        },
      });
      metadataRecords.push(meta);
      metadataHashesHex.push(hashHex);
    }

    return {
      legs,
      metadataRecords,
      metadataHashesHex,
      canonicalJsonPreview: canonicalizeCommunityMetadata(metadataRecords[0]!),
      targetRoute: `/predict/${clusterSlug}?outcome=${anchorId}`,
      world: "predict",
    };
  }

  // Single Yes/No Community Event (DCR + Verdict V2 spec)
  const slug = `${slugBase || "event"}-${primaryId}`;
  const symbol = `${(slugBase.replace(/-/g, "").toUpperCase() || "EVENT").slice(0, 10)}-${primaryId}`;
  const mktPk = deriveMarketStatePda(primaryId, programId).address.toBase58();
  const resSpec: CommunityResolutionSpecV1 = {
    version: "ResolutionSpecV2",
    marketId: primaryId,
    symbol,
    question: cleanTitle,
    sourceUrl: primarySource,
    sources,
    selector: draft.eventSelector.trim() || "Official publication",
    cutoffTsS: draft.eventCutoffTsS,
    cutoffUtcIso,
    comparisonOp: "DCR_BINARY",
    thresholdBpsOrValue: rulesText,
    yesCriteria: rulesText,
    tooEarlyRule,
    ambiguousRule,
    voidCondition: draft.eventVoidCondition.trim(),
    quorumRule:
      "Verdict Multi-Model TEE Panel (Intel TDX + NVIDIA NRAS) -> MERIDIAN 3/5 (5/5 upset) DCR Quorum + 15m Challenge + Human Council (0x23) + 7d Emergency Void",
    rulesHashHex,
    promptTemplateHashHex: VERDICT_PROMPT_TEMPLATE_HASH_HEX,
    resolverPanel: "verdict-tdx-nras-v1",
    clusterType: "binary",
  };
  const meta: CommunityMarketMetadataV1 = attachOptionalMarketMedia(
    {
      version: "MeridianMarketMetaV1",
      marketId: primaryId,
      marketPubkey: mktPk,
      symbol,
      title: cleanTitle,
      question: cleanTitle,
      slug,
      category: draft.eventCategory.trim() || "Macro",
      resolutionSummary: rulesSummary,
      resolutionSpec: resSpec,
      creatorPubkey,
      createdAtTsS: nowTsS,
    },
    draft
  );
  const hashBytes = computeMetadataHashBytes(meta);
  const hashHex = computeMetadataHashHex(meta);

  legs.push({
    marketId: primaryId,
    instrumentKind: INSTRUMENT_BINARY_OUTCOME,
    riskGroupId: 255,
    resolutionKind: RESOLUTION_NON_PARAMETRIC_DCR,
    comparisonOp: COMPARE_GREATER_OR_EQUAL,
    pythLazerFeedId: 0,
    baseTakerFeeBps: 10,
    baseMakerRebateBps: -2,
    ammFBaseBps: 30,
    initMarkProbOrPriceBps: 5_000,
    lotSizeMicroUsdc: 1_000_000n,
    expiryTsS: BigInt(draft.eventCutoffTsS),
    parametricStrikeMicroUsdc: 0n,
    ammInitialLLots: lpLots,
    resolutionSpecHash: hashBytes,
    microSlab: {
      bondMicroUsdc: MICRO_MIN_BOND_MICRO_USDC,
      creatorSubaccountId: subaccountId,
    },
  });
  metadataRecords.push(meta);
  metadataHashesHex.push(hashHex);

  return {
    legs,
    metadataRecords,
    metadataHashesHex,
    canonicalJsonPreview: canonicalizeCommunityMetadata(meta),
    targetRoute: `/predict/${slug}`,
    world: "predict",
  };
}

/**
 * Phase 1: Validate & estimate a 1-tx `2–64` outcome MERIDIAN Hyper-Simplex market (`0x06`, `~0.0294 SOL` rent).
 */
export function buildHyperSimplexDraftPlan(params: {
  eventId: number;
  title: string;
  outcomes: readonly string[];
  expiryTsS: number;
  initialBMicro?: bigint;
  creatorBondMicro?: bigint;
  resolutionKind?: number;
  pythLazerFeedId?: number;
  strikes?: ReadonlyArray<readonly [bigint, bigint]>;
}): {
  ok: true;
  eventId: number;
  nOutcomes: number;
  minSubsidyMicro: bigint;
  estimatedRentLamports: bigint;
  txCount: 1;
  resolutionSpecHash: Uint8Array;
} | { ok: false; error: string } {
  const cleanOutcomes = params.outcomes.map((s) => s.trim()).filter(Boolean);
  if (cleanOutcomes.length < 2 || cleanOutcomes.length > 64) {
    return { ok: false, error: "Hyper-Simplex supports between 2 and 64 mutually exclusive outcomes." };
  }
  const uniq = new Set(cleanOutcomes.map((s) => s.toLowerCase()));
  if (uniq.size !== cleanOutcomes.length) {
    return { ok: false, error: "All Hyper-Simplex outcome labels must be distinct." };
  }
  const bMicro = params.initialBMicro ?? 500_000_000n;
  const lnN = Math.log(cleanOutcomes.length);
  const minSubsidyMicro = BigInt(Math.ceil(Number(bMicro) * lnN)) + 1_000_000n;
  const specObj = {
    version: "HyperSimplexSpecV1",
    eventId: params.eventId,
    title: params.title.trim(),
    outcomes: cleanOutcomes,
    expiryTsS: params.expiryTsS,
  };
  return {
    ok: true,
    eventId: params.eventId,
    nOutcomes: cleanOutcomes.length,
    minSubsidyMicro,
    estimatedRentLamports: 29_400_000n, // ~0.0294 SOL (4,096 B exact, 1-tx!)
    txCount: 1,
    resolutionSpecHash: computeMetadataHashBytes(specObj),
  };
}

export interface StructuredLegDraft {
  id: string;
  marketId: number;
  legKind: number;
  qtyPerShareE6: number;
  strikeMicro: number;
  tauDaysE4: number;
  baseSpreadBps: number;
}

export interface StructuredTemplateOption {
  readonly kind: StructuredTemplateKind;
  readonly code: string;
  readonly name: string;
  readonly category: "delta-neutral" | "protected" | "covered" | "pro-custom";
  readonly summary: string;
  readonly defaultStrikeUsd: number;
  readonly defaultBarrierUsd: number;
  readonly defaultCouponBps: number;
  readonly defaultObsCount: number;
  readonly defaultDays: number;
  readonly defaultSeriesType: number;
  readonly defaultLegs: ReadonlyArray<Omit<StructuredLegDraft, "id">>;
}

export const STRUCTURED_CREATE_TEMPLATES: readonly StructuredTemplateOption[] = [
  {
    kind: TEMPLATE_MBASIS_SOL,
    code: "T0 · MBASIS-SOL",
    name: "Delta-Neutral Basis Vault (mBASIS)",
    category: "delta-neutral",
    summary: "1:1 SOL spot + short SOL-PERP carry with auto-funding harvest.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 132,
    defaultCouponBps: 1480,
    defaultObsCount: 4,
    defaultDays: 90,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 0, qtyPerShareE6: 1_000_000, strikeMicro: 165_000_000, tauDaysE4: 900_000, baseSpreadBps: 12 },
      { marketId: 2, legKind: 1, qtyPerShareE6: -1_000_000, strikeMicro: 165_000_000, tauDaysE4: 900_000, baseSpreadBps: 15 },
    ],
  },
  {
    kind: TEMPLATE_SOL_AUTOCALLABLE,
    code: "T1 · AUTOCALL",
    name: "Autocallable Yield Note",
    category: "pro-custom",
    summary: "Quarterly Lazer observation coupons with knock-in floor protection.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 124,
    defaultCouponBps: 2450,
    defaultObsCount: 6,
    defaultDays: 90,
    defaultSeriesType: 2,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: 1_000_000, strikeMicro: 185_000_000, tauDaysE4: 900_000, baseSpreadBps: 25 },
      { marketId: 2, legKind: 3, qtyPerShareE6: -500_000, strikeMicro: 124_000_000, tauDaysE4: 900_000, baseSpreadBps: 30 },
    ],
  },
  {
    kind: TEMPLATE_SOL_COVERED_CALL,
    code: "T2 · COVERED-CALL",
    name: "Covered Call Overwrite",
    category: "covered",
    summary: "Spot collateral overwriting systematic OTM calls for upfront option premium.",
    defaultStrikeUsd: 190,
    defaultBarrierUsd: 0,
    defaultCouponBps: 1820,
    defaultObsCount: 1,
    defaultDays: 30,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: -1_000_000, strikeMicro: 190_000_000, tauDaysE4: 300_000, baseSpreadBps: 18 },
    ],
  },
  {
    kind: TEMPLATE_BASIS_TRADE,
    code: "T3 · BASIS-TRADE",
    name: "Perp-Spot Basis Package",
    category: "delta-neutral",
    summary: "Captures persistent perp funding spread without directional spot delta.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 140,
    defaultCouponBps: 1340,
    defaultObsCount: 2,
    defaultDays: 60,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 0, qtyPerShareE6: 1_000_000, strikeMicro: 165_000_000, tauDaysE4: 600_000, baseSpreadBps: 10 },
      { marketId: 8, legKind: 4, qtyPerShareE6: 500_000, strikeMicro: 134_000_000, tauDaysE4: 600_000, baseSpreadBps: 20 },
    ],
  },
  {
    kind: TEMPLATE_REVERSE_CONVERTIBLE,
    code: "T4 · REV-CONV",
    name: "Reverse Convertible Coupon",
    category: "covered",
    summary: "High fixed coupon funded by short down-side put barrier at maturity.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 135,
    defaultCouponBps: 2900,
    defaultObsCount: 2,
    defaultDays: 45,
    defaultSeriesType: 2,
    defaultLegs: [
      { marketId: 1, legKind: 3, qtyPerShareE6: -1_000_000, strikeMicro: 135_000_000, tauDaysE4: 450_000, baseSpreadBps: 22 },
    ],
  },
  {
    kind: TEMPLATE_PPN,
    code: "T5 · PPN-100",
    name: "Principal-Protected Note (100% Floor)",
    category: "protected",
    summary: "100% USDC floor at maturity paired with call spread upside participation.",
    defaultStrikeUsd: 170,
    defaultBarrierUsd: 165,
    defaultCouponBps: 850,
    defaultObsCount: 1,
    defaultDays: 90,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: 1_000_000, strikeMicro: 170_000_000, tauDaysE4: 900_000, baseSpreadBps: 20 },
      { marketId: 1, legKind: 2, qtyPerShareE6: -1_000_000, strikeMicro: 220_000_000, tauDaysE4: 900_000, baseSpreadBps: 20 },
    ],
  },
  {
    kind: TEMPLATE_DCI,
    code: "T6 · DCI-SWAP",
    name: "Dual-Currency Investment Note",
    category: "covered",
    summary: "Target conversion price with enhanced short-dated option yield.",
    defaultStrikeUsd: 158,
    defaultBarrierUsd: 150,
    defaultCouponBps: 2680,
    defaultObsCount: 1,
    defaultDays: 14,
    defaultSeriesType: 1,
    defaultLegs: [
      { marketId: 1, legKind: 3, qtyPerShareE6: -1_000_000, strikeMicro: 158_000_000, tauDaysE4: 140_000, baseSpreadBps: 18 },
    ],
  },
  {
    kind: TEMPLATE_SHARK_FIN,
    code: "T7 · SHARK-FIN",
    name: "Shark-Fin Knock-Out Accelerator",
    category: "protected",
    summary: "100% floor inside target band with KO rebate coupon above upper barrier.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 215,
    defaultCouponBps: 640,
    defaultObsCount: 1,
    defaultDays: 60,
    defaultSeriesType: 2,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: 1_250_000, strikeMicro: 165_000_000, tauDaysE4: 600_000, baseSpreadBps: 24 },
      { marketId: 1, legKind: 1, qtyPerShareE6: 250_000, strikeMicro: 215_000_000, tauDaysE4: 600_000, baseSpreadBps: 28 },
    ],
  },
  {
    kind: TEMPLATE_LEVERAGED_BOOSTER,
    code: "T8 · BOOSTER-2X",
    name: "2x Leveraged Booster Collar",
    category: "protected",
    summary: "2x upside participation to cap with 0x32 Tranched Collar downside buffer.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 215,
    defaultCouponBps: 0,
    defaultObsCount: 1,
    defaultDays: 60,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: 2_000_000, strikeMicro: 165_000_000, tauDaysE4: 600_000, baseSpreadBps: 22 },
      { marketId: 1, legKind: 2, qtyPerShareE6: -1_000_000, strikeMicro: 215_000_000, tauDaysE4: 600_000, baseSpreadBps: 22 },
    ],
  },
  {
    kind: TEMPLATE_CLN,
    code: "T9 · CLN-DCR",
    name: "Credit-Linked Note (TEE DCR)",
    category: "pro-custom",
    summary: "Enhanced credit spread backed by 3-of-5 TEE DCR default oracle.",
    defaultStrikeUsd: 100,
    defaultBarrierUsd: 80,
    defaultCouponBps: 1950,
    defaultObsCount: 4,
    defaultDays: 90,
    defaultSeriesType: 1,
    defaultLegs: [
      { marketId: 5, legKind: 5, qtyPerShareE6: -1_000_000, strikeMicro: 80_000_000, tauDaysE4: 900_000, baseSpreadBps: 35 },
    ],
  },
  {
    kind: TEMPLATE_ETN,
    code: "T10 · ETN-INDEX",
    name: "Equation Index ETN",
    category: "pro-custom",
    summary: "Zero-decay tracked exposure to EQ_OP 1..4 synthetic ratio/spread baskets.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 0,
    defaultCouponBps: 420,
    defaultObsCount: 1,
    defaultDays: 180,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 0, qtyPerShareE6: 1_000_000, strikeMicro: 165_000_000, tauDaysE4: 1_800_000, baseSpreadBps: 10 },
    ],
  },
  {
    kind: TEMPLATE_RANGE_ACCRUAL,
    code: "T11 · RANGE-ACCRUAL",
    name: "Daily Range-Accrual Coupon",
    category: "pro-custom",
    summary: "Accrues daily coupon for every Lazer fix inside the target corridor.",
    defaultStrikeUsd: 145,
    defaultBarrierUsd: 195,
    defaultCouponBps: 2100,
    defaultObsCount: 30,
    defaultDays: 30,
    defaultSeriesType: 1,
    defaultLegs: [
      { marketId: 1, legKind: 2, qtyPerShareE6: 500_000, strikeMicro: 145_000_000, tauDaysE4: 300_000, baseSpreadBps: 25 },
      { marketId: 1, legKind: 2, qtyPerShareE6: -500_000, strikeMicro: 195_000_000, tauDaysE4: 300_000, baseSpreadBps: 25 },
    ],
  },
  {
    kind: TEMPLATE_FIXED_YIELD,
    code: "T12 · FIXED-YIELD",
    name: "Fixed-Yield Funding Lock",
    category: "delta-neutral",
    summary: "Combines spot carry with EQ_OP=5 funding swap to guarantee fixed APR.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 145,
    defaultCouponBps: 1180,
    defaultObsCount: 3,
    defaultDays: 90,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 0, qtyPerShareE6: 1_000_000, strikeMicro: 165_000_000, tauDaysE4: 900_000, baseSpreadBps: 10 },
      { marketId: 8, legKind: 4, qtyPerShareE6: 1_000_000, strikeMicro: 118_000_000, tauDaysE4: 900_000, baseSpreadBps: 15 },
    ],
  },
  {
    kind: TEMPLATE_DELTA_NEUTRAL_YIELD,
    code: "T13 · DN-CONDOR",
    name: "Delta-Neutral 6-Leg Iron Condor",
    category: "delta-neutral",
    summary: "Full 6-leg volatility + funding harvest basket with 99% delta offset.",
    defaultStrikeUsd: 165,
    defaultBarrierUsd: 195,
    defaultCouponBps: 2360,
    defaultObsCount: 4,
    defaultDays: 60,
    defaultSeriesType: 0,
    defaultLegs: [
      { marketId: 1, legKind: 0, qtyPerShareE6: 1_000_000, strikeMicro: 165_000_000, tauDaysE4: 600_000, baseSpreadBps: 12 },
      { marketId: 2, legKind: 1, qtyPerShareE6: -1_000_000, strikeMicro: 165_000_000, tauDaysE4: 600_000, baseSpreadBps: 14 },
      { marketId: 1, legKind: 2, qtyPerShareE6: -500_000, strikeMicro: 190_000_000, tauDaysE4: 600_000, baseSpreadBps: 22 },
      { marketId: 1, legKind: 2, qtyPerShareE6: 500_000, strikeMicro: 215_000_000, tauDaysE4: 600_000, baseSpreadBps: 22 },
      { marketId: 1, legKind: 3, qtyPerShareE6: -500_000, strikeMicro: 145_000_000, tauDaysE4: 600_000, baseSpreadBps: 22 },
      { marketId: 8, legKind: 4, qtyPerShareE6: 500_000, strikeMicro: 118_000_000, tauDaysE4: 600_000, baseSpreadBps: 18 },
    ],
  },
];

export interface GenesisTargetKindOption {
  readonly targetKind: GenesisTargetKind;
  readonly label: string;
  readonly shortLabel: string;
  readonly description: string;
}

export const GENESIS_TARGET_KIND_OPTIONS: readonly GenesisTargetKindOption[] = [
  {
    targetKind: GENESIS_TARGET_SPOT,
    label: "Spot Token Launch",
    shortLabel: "Spot (0)",
    description: "Anti-sniper VRF + uniform batch clearing for SPL token price discovery.",
  },
  {
    targetKind: GENESIS_TARGET_PERP,
    label: "Perp Market Launch",
    shortLabel: "Perp (1)",
    description: "Seed initial Micro-Slab LP depth & fair opening mark before book opens.",
  },
  {
    targetKind: GENESIS_TARGET_PREDICTION,
    label: "Prediction Market Seed",
    shortLabel: "Prediction (2)",
    description: "Bootstrap initial AMM liquidity shares across community prediction outcomes.",
  },
  {
    targetKind: GENESIS_TARGET_STRUCTURED_NOTE,
    label: "Structured Note Auction",
    shortLabel: "Structured (3)",
    description: "Uniform auction clearing for tranche-backed note series subscription.",
  },
];

export const FAIR_GENESIS_MIN_VRF_SLOTS = 150;
export const FAIR_GENESIS_MAX_VRF_SLOTS = 270;

export function validateStructuredSeriesDraft(params: {
  seriesId: number;
  seedUsdc: number;
  strikeUsd: number;
  legsCount: number;
}): string | null {
  if (!Number.isInteger(params.seriesId) || params.seriesId <= 0) {
    return "Series ID must be a positive integer.";
  }
  if (!Number.isFinite(params.seedUsdc) || params.seedUsdc < 100) {
    return "Minimum seed liquidity is $100 USDC.";
  }
  if (!Number.isFinite(params.strikeUsd) || params.strikeUsd <= 0) {
    return "Strike price must be greater than $0.";
  }
  if (params.legsCount < 0 || params.legsCount > 6) {
    return "Structured Note Series supports 0 to 6 underlying legs.";
  }
  return null;
}

export function validateFairGenesisDraft(params: {
  auctionId: number;
  totalSupplyLots: number;
  anchorFloorUsd: number;
  organicQuorumUsdc: number;
  maxBidUsdc: number;
  minSlotDelay: number;
}): string | null {
  if (!Number.isInteger(params.auctionId) || params.auctionId <= 0) {
    return "Auction ID must be a positive integer.";
  }
  if (!Number.isFinite(params.totalSupplyLots) || params.totalSupplyLots <= 0) {
    return "Total supply lots must be greater than 0.";
  }
  if (!Number.isFinite(params.anchorFloorUsd) || params.anchorFloorUsd <= 0) {
    return "Anchor floor price must be positive.";
  }
  if (!Number.isFinite(params.organicQuorumUsdc) || params.organicQuorumUsdc < 1_000) {
    return "Organic quorum must be at least $1,000 USDC.";
  }
  if (!Number.isFinite(params.maxBidUsdc) || params.maxBidUsdc < 50) {
    return "Max bid cap per wallet must be at least $50 USDC.";
  }
  if (
    !Number.isInteger(params.minSlotDelay) ||
    params.minSlotDelay < FAIR_GENESIS_MIN_VRF_SLOTS ||
    params.minSlotDelay > FAIR_GENESIS_MAX_VRF_SLOTS
  ) {
    return `VRF commit-reveal window must be between ${FAIR_GENESIS_MIN_VRF_SLOTS} and ${FAIR_GENESIS_MAX_VRF_SLOTS} slots.`;
  }
  return null;
}
