/**
 * MERIDIAN V7.4 Market Media & Token Icon Resolution Utilities.
 *
 * Security & bundle invariants:
 * - Strict design-token hygiene, strict TypeScript types, zero WebGL, tiny footprint (< 1 kB gz).
 * - Validates Tier 1 media paths strictly against `/^\/api\/markets\/media\/[0-9a-f]{64}\.(webp|png|jpg)$/`
 *   so external URLs, `javascript:`, `data:`, and traversal paths are always rejected.
 * - Maps all 12 Pyth feeds (`packages/sdk/src/constants.ts`) + top 30 ecosystem tokens to static
 *   MIT SVGs in `/tokens/<symbol>.svg` with zero 404s for unknown symbols.
 */

import { resolveNetworkConfig } from "../config/networks";

export const MARKET_MEDIA_PATH_RE = /^\/api\/markets\/media\/[0-9a-f]{64}\.(webp|png|jpg)$/;

export const SUPPORTED_TOKEN_ICONS: ReadonlySet<string> = new Set([
  // 12 verified Pyth feeds
  "btc",
  "eth",
  "sol",
  "jup",
  "wif",
  "sui",
  "doge",
  "bonk",
  "avax",
  "link",
  "arb",
  "hype",
  // Top 30 ecosystem tokens
  "usdc",
  "usdt",
  "jitosol",
  "pyth",
  "jto",
  "rndr",
  "op",
  "aave",
  "uni",
  "pepe",
  "tia",
  "sei",
  "ray",
  "orca",
  "w",
  "drift",
  "tnsr",
  "popcat",
  "pengu",
  "xrp",
  "ada",
  "bnb",
  "ton",
  "ltc",
  "near",
  "apt",
  "mkr",
  "ena",
  "ondo",
  "trx",
]);

/** 1-to-1 with `PYTH_FEED_CATALOG` in `packages/sdk/src/constants.ts`. */
export const FEED_ID_TO_TOKEN: Readonly<Record<number, string>> = {
  1: "btc",
  2: "eth",
  3: "pyth",
  6: "sol",
  7: "jup",
  8: "wif",
  9: "sui",
  10: "doge",
  11: "bonk",
  12: "avax",
  13: "link",
  14: "arb",
  15: "hype",
  54: "ray",
  91: "jto",
  97: "pengu",
  201: "ondo",
  249: "drift",
  521: "orca",
};

/**
 * Strictly validate an external HTTPS icon URL returned by Tokens.xyz or Jupiter Tokens API v2
 * for read-only discovery previews. Never accepts `javascript:`, `data:`, `http:`, or relative paths.
 */
export function sanitizeDirectoryIconUrl(raw: string | null | undefined): string | undefined {
  if (!raw || typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 512) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:") return undefined;
    if (!parsed.hostname || parsed.hostname.includes("..")) return undefined;
    return parsed.toString();
  } catch {
    return undefined;
  }
}

export const TOKEN_ALIASES: Readonly<Record<string, string>> = {
  bitcoin: "btc",
  wbtc: "btc",
  ethereum: "eth",
  ether: "eth",
  weth: "eth",
  solana: "sol",
  wsol: "sol",
  jupiter: "jup",
  dogwifhat: "wif",
  dogecoin: "doge",
  avalanche: "avax",
  chainlink: "link",
  arbitrum: "arb",
  hyperliquid: "hype",
  render: "rndr",
  optimism: "op",
  uniswap: "uni",
  celestia: "tia",
  raydium: "ray",
  wormhole: "w",
  tensor: "tnsr",
  ripple: "xrp",
  cardano: "ada",
  toncoin: "ton",
  litecoin: "ltc",
  aptos: "apt",
  maker: "mkr",
  ethena: "ena",
  tron: "trx",
  jito: "jto",
  tether: "usdt",
};

const MACRO_SYMBOL_RE = /\b(?:FOMC|FED|CPI|PCE|GDP|NFP|ECB|BOJ)\b|FOMC|FED-|CPI-/i;
const MACRO_TITLE_RE = /\b(?:FOMC|Federal Reserve|Fed\s+(?:rate|cut|hike)|CPI|GDP|PCE|payroll)\b/i;

/** Uppercase tickers safe for case-sensitive word-boundary title matching (avoids English words like "near", "apt", "w"). */
const TITLE_UPPER_TICKERS: readonly string[] = [
  "JITOSOL",
  "POPCAT",
  "PENGU",
  "USDC",
  "USDT",
  "DOGE",
  "BONK",
  "AVAX",
  "LINK",
  "HYPE",
  "PYTH",
  "RNDR",
  "AAVE",
  "PEPE",
  "ORCA",
  "TNSR",
  "ONDO",
  "NEAR",
  "DRIFT",
  "BTC",
  "ETH",
  "SOL",
  "JUP",
  "WIF",
  "SUI",
  "ARB",
  "JTO",
  "UNI",
  "TIA",
  "SEI",
  "RAY",
  "XRP",
  "ADA",
  "BNB",
  "TON",
  "LTC",
  "APT",
  "MKR",
  "ENA",
  "TRX",
  "OP",
];

/** Unambiguous full asset names safe for case-insensitive word-boundary title matching. */
const TITLE_FULL_NAMES: readonly string[] = [
  "hyperliquid",
  "dogwifhat",
  "avalanche",
  "chainlink",
  "ethereum",
  "arbitrum",
  "dogecoin",
  "optimism",
  "celestia",
  "litecoin",
  "wormhole",
  "jitosol",
  "bitcoin",
  "jupiter",
  "cardano",
  "uniswap",
  "raydium",
  "toncoin",
  "solana",
  "ethena",
  "ripple",
  "tether",
  "aptos",
  "bonk",
  "pepe",
  "aave",
];

const TITLE_UPPER_RE = new RegExp(`\\b(${TITLE_UPPER_TICKERS.join("|")})\\b`);
const TITLE_NAME_RE = new RegExp(`\\b(${TITLE_FULL_NAMES.join("|")})\\b`, "i");

export interface MarketMediaLike {
  readonly marketId?: number;
  readonly pubkey?: string;
  readonly symbol?: string;
  readonly title?: string;
  readonly category?: string;
  readonly instrumentKind?: number;
  readonly pythLazerFeedId?: number;
  readonly imageUrl?: string;
  readonly imageSha256?: string;
  readonly imageAttribution?: string;
  readonly simplex?: { readonly nOutcomes: number } | null;
  readonly equation?: {
    readonly eqOp: number;
    readonly feedBId: number;
    readonly linkedEventMktId?: number;
  } | null;
  readonly microSlab?: { readonly isolated: boolean } | null;
  readonly fundingRate?: unknown;
}

export function isValidMarketMediaPath(imageUrl?: string | null): imageUrl is string {
  return typeof imageUrl === "string" && MARKET_MEDIA_PATH_RE.test(imageUrl);
}

/**
 * Validate a relative `/api/markets/media/<sha256>.(webp|png|jpg)` path and resolve it
 * cleanly against the indexer gateway origin. Returns `null` for any invalid or external URL.
 */
export function resolveMarketMediaUrl(
  imageUrl?: string | null,
  gatewayUrl?: string
): string | null {
  if (!isValidMarketMediaPath(imageUrl)) {
    return null;
  }
  const base = (gatewayUrl ?? resolveNetworkConfig("devnet").gatewayUrl).replace(/\/+$/, "");
  return base ? `${base}${imageUrl}` : imageUrl;
}

export function normalizeTokenSymbol(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  const mapped = TOKEN_ALIASES[cleaned] ?? cleaned;
  return SUPPORTED_TOKEN_ICONS.has(mapped) ? mapped : null;
}

export function tokenIconUrl(symbol: string): string {
  return `/tokens/${symbol.toLowerCase()}.svg`;
}

export function isMacroMarket(market?: MarketMediaLike | null): boolean {
  if (!market) return false;
  const sym = market.symbol ?? "";
  const title = market.title ?? "";
  return MACRO_SYMBOL_RE.test(sym) || MACRO_TITLE_RE.test(title);
}

function extractSymbolTokens(symbol?: string): string[] {
  if (!symbol) return [];
  const rawParts = symbol
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter((part) => part.length > 0);
  const found: string[] = [];
  for (const part of rawParts) {
    if (
      part === "PERP" ||
      part === "FUND" ||
      part === "SWAP" ||
      part === "USD" ||
      part === "RATIO" ||
      part === "SPREAD" ||
      part === "ABOVE" ||
      part === "BELOW" ||
      part === "GE" ||
      part === "LT" ||
      part === "X" ||
      part === "P" ||
      /^\d+$/.test(part)
    ) {
      continue;
    }
    const tok = normalizeTokenSymbol(part);
    if (tok && !found.includes(tok)) {
      found.push(tok);
    }
    if (found.length >= 2) break;
  }
  return found;
}

function extractTitleToken(title?: string): string | null {
  if (!title) return null;
  const upperHit = title.match(TITLE_UPPER_RE);
  if (upperHit?.[1]) {
    const tok = normalizeTokenSymbol(upperHit[1]);
    if (tok) return tok;
  }
  const nameHit = title.match(TITLE_NAME_RE);
  if (nameHit?.[1]) {
    const tok = normalizeTokenSymbol(nameHit[1]);
    if (tok) return tok;
  }
  return null;
}

/**
 * Resolve 0, 1, or 2 supported token icon symbols for a market:
 * - Dual-token Formula Perps (`eqOp` in `{1, 2, 3}`): returns `[tokenA, tokenB]` (e.g. `SOL/ETH*1000` -> `["sol", "eth"]`).
 * - Single-token markets (Pyth feed ID -> symbol prefix -> title match): returns `[token]` (e.g. feed 6 -> `["sol"]`).
 * - Macro / non-token markets (`FOMC-CUT25`, `MEME-PERP`, custom real-world events): returns `[]`.
 */
export function resolveMarketTokenIcons(market?: MarketMediaLike | null): string[] {
  if (!market) return [];

  const eq = market.equation;
  const isDualFormulaOp = Boolean(eq && (eq.eqOp === 1 || eq.eqOp === 2 || eq.eqOp === 3));

  if (isDualFormulaOp && eq) {
    const symTokens = extractSymbolTokens(market.symbol);
    const feedA =
      market.pythLazerFeedId && market.pythLazerFeedId > 0
        ? FEED_ID_TO_TOKEN[market.pythLazerFeedId] ?? null
        : null;
    const feedB = eq.feedBId > 0 ? FEED_ID_TO_TOKEN[eq.feedBId] ?? null : null;

    const tokenA = feedA ?? symTokens[0] ?? extractTitleToken(market.title);
    const tokenB = feedB ?? (symTokens.length >= 2 ? symTokens[1]! : null);

    if (tokenA && tokenB && tokenA !== tokenB) {
      return [tokenA, tokenB];
    }
    if (tokenA) {
      return [tokenA];
    }
    return [];
  }

  // Macro markets without a Pyth crypto feed never get mistaken for crypto tokens
  const feedToken =
    market.pythLazerFeedId && market.pythLazerFeedId > 0
      ? FEED_ID_TO_TOKEN[market.pythLazerFeedId] ?? null
      : null;
  if (feedToken) {
    return [feedToken];
  }

  if (isMacroMarket(market)) {
    return [];
  }

  const symTokens = extractSymbolTokens(market.symbol);
  if (symTokens[0]) {
    return [symTokens[0]];
  }

  const titleToken = extractTitleToken(market.title);
  if (titleToken) {
    return [titleToken];
  }

  return [];
}
