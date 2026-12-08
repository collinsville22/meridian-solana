import React, { useEffect, useId, useState } from "react";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import {
  isMacroMarket,
  resolveMarketMediaUrl,
  resolveMarketTokenIcons,
  tokenIconUrl,
} from "../../utils/marketMedia";

export type EventEmblemKind =
  | "sol"
  | "btc"
  | "eth"
  | "meme"
  | "macro"
  | "cluster"
  | "equation"
  | "micro"
  | "generic";

export type EventEmblemMarketLike = Pick<
  ExtendedMarketDto,
  "symbol" | "title" | "instrumentKind" | "simplex" | "equation" | "microSlab" | "fundingRate"
> & {
  readonly marketId?: number;
  readonly pubkey?: string;
  readonly category?: string;
  readonly pythLazerFeedId?: number;
  readonly imageUrl?: string;
  readonly imageSha256?: string;
  readonly imageAttribution?: string;
};

export interface EventEmblemProps {
  /** Explicit emblem kind; when omitted, applies the V7.4 4-tier waterfall from `market`. */
  kind?: EventEmblemKind;
  market?: EventEmblemMarketLike | null;
  /** Outer disc diameter in px: 40 (cards/heroes) or 28 (dense rows). */
  size?: 28 | 40;
  /** Optional gateway origin override for resolving Tier 1 `/api/markets/media/...` URLs. */
  gatewayUrl?: string;
  className?: string;
}

const IDENTICON_PALETTE = [
  "var(--o1)",
  "var(--o2)",
  "var(--o3)",
  "var(--o4)",
  "var(--o5)",
  "var(--o6)",
  "var(--o7)",
  "var(--o8)",
] as const;

export interface MarketIdenticonSpec {
  readonly seed: string;
  readonly primaryFill: string;
  readonly accentFill: string;
  readonly cells: ReadonlyArray<{ readonly col: number; readonly row: number; readonly accent: boolean }>;
}

function fnv1a32(input: string, offsetBasis: number): number {
  let h = offsetBasis >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/**
 * Deterministic Tier 4 Frontier-Lab 5x5 symmetric geometric identicon seeded via two 32-bit FNV-1a hashes.
 * Uses strictly CSS design tokens (ZERO hex literals, SSR-safe).
 */
export function buildMarketIdenticon(seedInput: string): MarketIdenticonSpec {
  const seed = seedInput || "meridian";
  const h1 = fnv1a32(seed, 0x811c9dc5);
  const h2 = fnv1a32(`${seed}:v74`, 0x811c9dc5 ^ 0x9e3779b9);

  const primaryFill = IDENTICON_PALETTE[h2 & 7]!;
  const accentFill = ((h2 >>> 4) & 1) === 0 ? "var(--noon)" : "var(--fg-1)";

  const halfBits: boolean[][] = [];
  let setCount = 0;
  for (let row = 0; row < 5; row += 1) {
    const rowBits: boolean[] = [];
    for (let col = 0; col < 3; col += 1) {
      const bitIdx = row * 3 + col;
      const lit = ((h1 >>> bitIdx) & 1) === 1;
      rowBits.push(lit);
      if (lit) setCount += 1;
    }
    halfBits.push(rowBits);
  }

  // Density floor: guarantee a crisp center spine when hash has < 6 set bits
  if (setCount < 6) {
    halfBits[1]![2] = true;
    halfBits[2]![2] = true;
    halfBits[3]![2] = true;
    halfBits[2]![1] = true;
  }

  const cells: Array<{ col: number; row: number; accent: boolean }> = [];
  for (let row = 0; row < 5; row += 1) {
    for (let col = 0; col < 5; col += 1) {
      const srcCol = col <= 2 ? col : 4 - col;
      if (!halfBits[row]![srcCol]) continue;
      cells.push({ col, row, accent: col === 2 && row === 2 });
    }
  }

  return { seed, primaryFill, accentFill, cells };
}

/**
 * Resolve the canonical V3 Event Emblem kind from a market DTO.
 */
export function resolveEventEmblemKind(market?: EventEmblemMarketLike | null): EventEmblemKind {
  if (!market) return "generic";
  if (market.simplex && market.simplex.nOutcomes > 1) return "cluster";
  if (market.equation) return "equation";
  if (market.microSlab?.isolated) return "micro";

  const sym = (market.symbol || "").toUpperCase();
  const title = (market.title || "").toUpperCase();
  if (sym.includes("FOMC") || sym.includes("FED") || sym.includes("CPI") || title.includes("FOMC")) {
    return "macro";
  }
  if (sym.includes("MEME")) return "meme";
  if (sym.startsWith("BTC") || sym.includes("BTC-")) return "btc";
  if (sym.startsWith("ETH") || sym.includes("ETH-")) return "eth";
  if (sym.startsWith("SOL") || sym.includes("SOL-") || sym.includes("SOL>")) return "sol";
  return "generic";
}

function isCoinEmblemKind(kind: EventEmblemKind): boolean {
  return kind === "sol" || kind === "btc" || kind === "eth" || kind === "meme";
}

function renderIdenticonSvg(seed: string, liveSize: number): React.ReactNode {
  const spec = buildMarketIdenticon(seed);
  return (
    <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
      {spec.cells.map((cell) => (
        <rect
          key={`${cell.col}-${cell.row}`}
          x={(3.9 + cell.col * 3.4).toFixed(1)}
          y={(3.9 + cell.row * 3.4).toFixed(1)}
          width="2.6"
          height="2.6"
          rx="0.6"
          fill={cell.accent ? spec.accentFill : spec.primaryFill}
        />
      ))}
    </svg>
  );
}

function renderGlyph(kind: EventEmblemKind, liveSize: number, solGradId: string): React.ReactNode {
  switch (kind) {
    case "sol":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <defs>
            <linearGradient
              id={solGradId}
              x1="3"
              y1="5"
              x2="21"
              y2="19"
              gradientUnits="userSpaceOnUse"
            >
              <stop offset="0%" stopColor="var(--sol-stop-1, var(--zenith))" />
              <stop offset="50%" stopColor="var(--sol-stop-2, var(--o1))" />
              <stop offset="100%" stopColor="var(--sol-stop-3, var(--nadir))" />
            </linearGradient>
          </defs>
          <path d="M5.8 5.2H20.4L17.6 8.3H3L5.8 5.2Z" fill={`url(#${solGradId})`} />
          <path d="M3 10.45H17.6L20.4 13.55H5.8L3 10.45Z" fill={`url(#${solGradId})`} />
          <path d="M5.8 15.7H20.4L17.6 18.8H3L5.8 15.7Z" fill={`url(#${solGradId})`} />
        </svg>
      );

    case "btc":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <path
            d="M9.5 6H13.5C15.2 6 16.4 7 16.4 8.5C16.4 9.7 15.6 10.6 14.5 10.9C16 11.2 17 12.3 17 13.8C17 15.7 15.5 17 13.5 17H9.5V6Z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line x1="9.5" y1="11.2" x2="14.2" y2="11.2" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <line x1="11" y1="3.8" x2="11" y2="6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <line x1="13.8" y1="3.8" x2="13.8" y2="6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <line x1="11" y1="17" x2="11" y2="19.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
          <line x1="13.8" y1="17" x2="13.8" y2="19.5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      );

    case "eth":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <path d="M12 3.5L6.5 12.2L12 15.4L17.5 12.2L12 3.5Z" fill="currentColor" opacity="0.92" />
          <path d="M6.5 13.8L12 20.5L17.5 13.8L12 17L6.5 13.8Z" fill="currentColor" />
        </svg>
      );

    case "meme":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <polygon
            points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5"
            stroke="currentColor"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="3.8" fill="var(--noon)" />
        </svg>
      );

    case "macro":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <rect x="4" y="13.5" width="4.2" height="6.5" rx="1.2" fill="var(--fg-1)" />
          <rect x="9.9" y="9.5" width="4.2" height="10.5" rx="1.2" fill="var(--fg-1)" />
          <rect x="15.8" y="5" width="4.2" height="15" rx="1.2" fill="var(--fg-1)" />
          <rect x="15.8" y="5" width="4.2" height="4.2" rx="1.2" fill="var(--o2)" />
        </svg>
      );

    case "cluster":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <rect x="4.5" y="4.2" width="15" height="4.2" rx="2.1" fill="var(--o1)" />
          <rect x="2.5" y="9.9" width="19" height="4.2" rx="2.1" fill="var(--o2)" />
          <rect x="6.5" y="15.6" width="11" height="4.2" rx="2.1" fill="var(--o3)" />
        </svg>
      );

    case "equation":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <path d="M12 6.8 A6 6 0 0 1 12 17.2 A6 6 0 0 1 12 6.8 Z" fill="var(--o3)" />
          <circle cx="9" cy="12" r="6" stroke="var(--fg-1)" strokeWidth="1.9" />
          <circle cx="15" cy="12" r="6" stroke="var(--fg-1)" strokeWidth="1.9" />
        </svg>
      );

    case "micro":
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <polygon
            points="12,3 19.8,7.5 19.8,16.5 12,21 4.2,16.5 4.2,7.5"
            stroke="var(--fg-1)"
            strokeWidth="1.9"
            strokeLinejoin="round"
          />
          <circle cx="12" cy="12" r="3.6" fill="var(--o2)" />
        </svg>
      );

    case "generic":
    default:
      return (
        <svg viewBox="0 0 24 24" width={liveSize} height={liveSize} fill="none" aria-hidden="true">
          <circle cx="12" cy="12" r="8" stroke="var(--fg-1)" strokeWidth="1.8" />
          <ellipse cx="12" cy="12" rx="3.5" ry="8" stroke="var(--fg-1)" strokeWidth="1.5" />
          <circle cx="12" cy="12" r="2.4" fill="var(--o1)" />
        </svg>
      );
  }
}

/**
 * MERIDIAN V7.4 4-Tier Event Emblem:
 * - Explicit `kind` prop -> preserved V3/V4 vector marks (100% backwards-compatible).
 * - Market prop without `kind`:
 *   Tier 1: Verified uploaded/imported photo (`/api/markets/media/<sha256>.(webp|png|jpg)`).
 *   Tier 2A: Dual-token Formula medallion (`/tokens/<a>.svg` + `/tokens/<b>.svg`).
 *   Tier 2B: Single crypto token icon (`/tokens/<sym>.svg`) resolved via Pyth feed / symbol / title.
 *   Semantic Marks: Macro (`FOMC`/`Fed`/`CPI`), non-token Simplex (`cluster`), non-token formula (`equation`).
 *   Tier 4: Deterministic 5x5 symmetric Frontier-Lab geometric identicon (also `onError` fallback).
 */
export const EventEmblem: React.FC<EventEmblemProps> = ({
  kind,
  market,
  size = 40,
  gatewayUrl,
  className = "",
}) => {
  const solGradId = useId();
  const liveSize = size === 40 ? 22 : 16;
  const sizeClass = size === 40 ? "event-emblem-40" : "event-emblem-28";

  const resolvedPhotoUrl = kind ? null : resolveMarketMediaUrl(market?.imageUrl, gatewayUrl);
  const resolvedTokens = kind ? [] : resolveMarketTokenIcons(market);
  const tokenKey = resolvedTokens.join(",");

  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [resolvedPhotoUrl, tokenKey]);

  // Explicit `kind` always honors canonical vector marks
  if (kind) {
    const variantClass = isCoinEmblemKind(kind) ? "emblem-coin" : "emblem-event";
    return (
      <span
        className={`event-emblem ${sizeClass} ${variantClass} ${className}`.trim()}
        data-emblem={kind}
        aria-hidden="true"
      >
        {renderGlyph(kind, liveSize, solGradId)}
      </span>
    );
  }

  const identiconSeed =
    market?.pubkey ||
    market?.symbol ||
    (market?.marketId !== undefined ? String(market.marketId) : "meridian");

  // Automatic Tier 4 fallback whenever any Tier 1 or Tier 2 <img> fails to load
  if (imgFailed) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-identicon ${className}`.trim()}
        data-emblem="identicon"
        aria-hidden="true"
      >
        {renderIdenticonSvg(identiconSeed, liveSize)}
      </span>
    );
  }

  // Tier 1: Verified custom / Wikimedia imported market photo
  if (resolvedPhotoUrl) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-photo ${className}`.trim()}
        data-emblem="photo"
        aria-hidden="true"
      >
        <img
          className="emblem-photo-img"
          src={resolvedPhotoUrl}
          alt=""
          loading="lazy"
          decoding="async"
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  // Tier 2A: Dual-token Formula Perp medallion (`eqOp` in {1, 2, 3})
  const isDualFormula = Boolean(
    market?.equation &&
      (market.equation.eqOp === 1 || market.equation.eqOp === 2 || market.equation.eqOp === 3) &&
      resolvedTokens.length === 2
  );
  if (isDualFormula) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-token-pair ${className}`.trim()}
        data-emblem="token-pair"
        data-tokens={`${resolvedTokens[0]}-${resolvedTokens[1]}`}
        aria-hidden="true"
      >
        <span className="emblem-pair-a">
          <img
            className="emblem-token-img"
            src={tokenIconUrl(resolvedTokens[0]!)}
            alt=""
            decoding="async"
            onError={() => setImgFailed(true)}
          />
        </span>
        <span className="emblem-pair-b">
          <img
            className="emblem-token-img"
            src={tokenIconUrl(resolvedTokens[1]!)}
            alt=""
            decoding="async"
            onError={() => setImgFailed(true)}
          />
        </span>
      </span>
    );
  }

  // Tier 2B: Single crypto token icon (`/tokens/<sym>.svg`)
  if (resolvedTokens.length >= 1) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-token ${className}`.trim()}
        data-emblem="token"
        data-token={resolvedTokens[0]}
        aria-hidden="true"
      >
        <img
          className="emblem-token-img"
          src={tokenIconUrl(resolvedTokens[0]!)}
          alt=""
          decoding="async"
          onError={() => setImgFailed(true)}
        />
      </span>
    );
  }

  // Semantic Marks: Macro (FOMC/Fed/CPI), non-token Simplex cluster, non-token equation
  if (isMacroMarket(market)) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-event ${className}`.trim()}
        data-emblem="macro"
        aria-hidden="true"
      >
        {renderGlyph("macro", liveSize, solGradId)}
      </span>
    );
  }
  if (market?.simplex && market.simplex.nOutcomes > 1) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-event ${className}`.trim()}
        data-emblem="cluster"
        aria-hidden="true"
      >
        {renderGlyph("cluster", liveSize, solGradId)}
      </span>
    );
  }
  if (market?.equation) {
    return (
      <span
        className={`event-emblem ${sizeClass} emblem-event ${className}`.trim()}
        data-emblem="equation"
        aria-hidden="true"
      >
        {renderGlyph("equation", liveSize, solGradId)}
      </span>
    );
  }

  // Tier 4: Deterministic 5x5 Frontier-Lab geometric identicon
  return (
    <span
      className={`event-emblem ${sizeClass} emblem-identicon ${className}`.trim()}
      data-emblem="identicon"
      aria-hidden="true"
    >
      {renderIdenticonSvg(identiconSeed, liveSize)}
    </span>
  );
};
