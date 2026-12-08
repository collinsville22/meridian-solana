import type { ExtendedMarketDto } from "../engine/apiTypes";

export type MarketRouteLike = Pick<
  ExtendedMarketDto,
  "marketId" | "symbol" | "instrumentKind" | "simplex" | "fundingRate" | "equation" | "microSlab" | "slug"
>;

const INSTRUMENT_BINARY_OUTCOME = 1;

/** Reboot-stable canonical lowercase kebab slugs for Predict markets. */
const PREDICT_CANONICAL_SLUGS: Readonly<Record<number, string>> = {
  3: "sol-close-24h",
  4: "fomc-cut-25",
  5: "sol-range",
  6: "sol-range",
  7: "sol-range",
};

/** Reboot-stable canonical lowercase kebab slugs for Perps-side instruments. */
const PERPS_CANONICAL_SLUGS: Readonly<Record<number, string>> = {
  1: "sol-perp",
  2: "btc-perp",
  8: "sol-fund-swap",
  9: "sol-eth-1000",
  10: "sol-x-p-fomc",
  32769: "meme-perp",
};

/**
 * Convert any market symbol into a URL-safe lowercase kebab slug,
 * escaping `/` and `×` cleanly.
 */
export function toKebabSlug(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/\u00D7/g, "-x-")
    .replace(/[/*]/g, "-")
    .replace(/>=/g, "-ge-")
    .replace(/<=/g, "-le-")
    .replace(/[^a-zA-Z0-9]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .toLowerCase();
  return normalized || "market";
}

/**
 * True for binary prediction events and multi-outcome Simplex cluster members.
 * Excludes Perps, Funding Swaps, Equations, and Isolated Perp Micro-Slabs.
 */
export function isPredictMarket(m: MarketRouteLike): boolean {
  if (m.fundingRate || m.equation) return false;
  return m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
}

const JUNK_PREDICT_TITLE_RE =
  /^(?:Community Event #\d+|Multi-Choice Event Outcome \d+\/\d+)$/i;
const JUNK_CORE_SYMBOL_RE = /^(?:SOL-60-11|EVENT-12)$/i;

/**
 * Filter out meaningless, untitled, resolved, or expired Devnet stress-test prediction markets
 * so consumer surfaces (/predict, Landing) only display clean, active, meaningful markets.
 */
export function isCuratedPredictMarket(
  m: MarketRouteLike & {
    readonly title?: string | null;
    readonly marketStatus?: number;
    readonly expiryTsS?: number;
  }
): boolean {
  if (!isPredictMarket(m)) return false;
  if (m.marketStatus !== undefined && m.marketStatus !== 1) return false;
  if (JUNK_CORE_SYMBOL_RE.test(m.symbol)) return false;
  const title = (m.title ?? "").trim();
  if (JUNK_PREDICT_TITLE_RE.test(title)) return false;
  if (m.marketId >= 0x8000) {
    const hasSlug = typeof m.slug === "string" && m.slug.trim().length > 0;
    if (!hasSlug) return false;
    if (typeof m.expiryTsS === "number" && m.expiryTsS > 0 && m.expiryTsS * 1000 < Date.now()) {
      return false;
    }
  }
  return true;
}

/**
 * Filter out expired or untitled placeholder Hyper-Simplex stress slabs
 * (e.g. generic Multi-Outcome stress events with numbered Outcome labels).
 */
export function isCuratedHyperMarket(hm: {
  readonly eventId: number;
  readonly title?: string | null;
  readonly outcomeLabels?: readonly string[] | null;
  readonly expiryTsS?: number;
}): boolean {
  if (typeof hm.expiryTsS === "number" && hm.expiryTsS > 0 && hm.expiryTsS * 1000 < Date.now()) {
    return false;
  }
  const title = (hm.title ?? "").trim();
  const hasRealTitle = title.length > 0 && !/^Multi-Outcome Event #\d+/i.test(title);
  const labels = hm.outcomeLabels ?? [];
  const hasRealLabels =
    labels.length > 0 && labels.some((l) => !/^Outcome\s*#?\d+$/i.test(l.trim()));
  return hasRealTitle || hasRealLabels;
}

/**
 * True for Perps-side instruments (Perps, Funding Swaps, Equations, Community Perp Micro-Slabs).
 */
export function isPerpsMarket(m: MarketRouteLike): boolean {
  return !isPredictMarket(m);
}

/**
 * Return the reboot-stable lowercase kebab slug for any market.
 * Prefers `market.slug` when present (V6.2 community metadata), then canonical ID slugs, then kebab symbol.
 */
export function marketToSlug(m: MarketRouteLike): string {
  const explicitSlug = typeof m.slug === "string" ? m.slug.trim().toLowerCase() : "";
  if (explicitSlug) {
    return toKebabSlug(explicitSlug);
  }

  if (isPredictMarket(m)) {
    if (m.simplex && m.simplex.groupId === 1) {
      return "sol-range";
    }
    const canonical = PREDICT_CANONICAL_SLUGS[m.marketId];
    if (canonical) return canonical;
    if (m.simplex && m.simplex.nOutcomes > 1) {
      return `cluster-${m.simplex.groupId}`;
    }
    return toKebabSlug(m.symbol);
  }

  const canonicalPerp = PERPS_CANONICAL_SLUGS[m.marketId];
  if (canonicalPerp) return canonicalPerp;
  return toKebabSlug(m.symbol);
}

/**
 * Return the canonical URL route for any market:
 * - Predict binary: `/predict/sol-close-24h`
 * - Predict Simplex member: `/predict/sol-range?outcome=5`
 * - Perp-side: `/perps/sol-perp`
 */
export function marketToRoute(m: MarketRouteLike): string {
  const slug = marketToSlug(m);
  if (isPredictMarket(m)) {
    if (m.simplex && m.simplex.nOutcomes > 1) {
      return `/predict/${slug}?outcome=${m.marketId}`;
    }
    return `/predict/${slug}`;
  }
  return `/perps/${slug}`;
}

function safeDecodeSlug(raw: string): string {
  const input = raw || "";
  try {
    return decodeURIComponent(input).trim().toLowerCase();
  } catch {
    return input.trim().toLowerCase();
  }
}

/**
 * Resolve a `/predict/:slug` route (plus optional `?outcome=` query param) to a live market DTO.
 */
export function resolvePredictSlug<T extends MarketRouteLike>(
  slug: string,
  markets: readonly T[],
  outcomeParam?: string | number | null
): T | undefined {
  const clean = safeDecodeSlug(slug);
  if (!clean) return undefined;

  const predictMarkets = markets.filter(isPredictMarket);
  const matchingByExplicitSlug = predictMarkets.filter(
    (m) => typeof m.slug === "string" && m.slug.trim().length > 0 && toKebabSlug(m.slug) === clean
  );
  const matchingByCanonical = predictMarkets.filter((m) => marketToSlug(m) === clean);
  const coreMatch = matchingByCanonical.filter((m) => m.marketId < 0x8000);
  const matchingBySlug =
    coreMatch.length > 0
      ? coreMatch
      : matchingByExplicitSlug.length > 0
        ? matchingByExplicitSlug
        : matchingByCanonical;

  if (matchingBySlug.length > 0) {
    if (outcomeParam !== null && outcomeParam !== undefined && String(outcomeParam).trim() !== "") {
      const parsedId = Number(outcomeParam);
      if (Number.isInteger(parsedId)) {
        const exact = matchingBySlug.find((m) => m.marketId === parsedId);
        if (exact) return exact;
      }
    }
    const anchor = matchingBySlug.find(
      (m) => m.simplex && m.simplex.anchorMktId === m.marketId
    );
    return anchor ?? matchingBySlug[0];
  }

  // Fallback: match numeric marketId or kebab-encoded symbol
  const asNum = Number(clean);
  if (Number.isInteger(asNum)) {
    const byId = predictMarkets.find((m) => m.marketId === asNum);
    if (byId) return byId;
  }

  return predictMarkets.find(
    (m) => toKebabSlug(m.symbol) === clean || m.symbol.toLowerCase() === clean
  );
}

/**
 * Resolve a `/perps/:symbol` route slug to a live Perp-side market DTO.
 */
export function resolvePerpsSlug<T extends MarketRouteLike>(
  slug: string,
  markets: readonly T[]
): T | undefined {
  const clean = safeDecodeSlug(slug);
  if (!clean) return undefined;

  const perpsMarkets = markets.filter(isPerpsMarket);
  const coreDirect = perpsMarkets.find((m) => m.marketId < 0x8000 && marketToSlug(m) === clean);
  if (coreDirect) return coreDirect;

  const explicitDirect = perpsMarkets.find(
    (m) => typeof m.slug === "string" && m.slug.trim().length > 0 && toKebabSlug(m.slug) === clean
  );
  if (explicitDirect) return explicitDirect;

  const direct = perpsMarkets.find((m) => marketToSlug(m) === clean);
  if (direct) return direct;

  const asNum = Number(clean);
  if (Number.isInteger(asNum)) {
    const byId = perpsMarkets.find((m) => m.marketId === asNum);
    if (byId) return byId;
  }

  return perpsMarkets.find(
    (m) => toKebabSlug(m.symbol) === clean || m.symbol.toLowerCase() === clean
  );
}
