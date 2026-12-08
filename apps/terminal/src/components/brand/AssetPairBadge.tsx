import React from "react";

export const KNOWN_TOKEN_SLUGS = new Set<string>([
  "sol",
  "usdc",
  "btc",
  "eth",
  "jup",
  "jitosol",
  "wif",
  "bonk",
  "pyth",
  "hype",
  "ondo",
  "ray",
  "orca",
  "drift",
  "jto",
  "pengu",
  "popcat",
  "merd",
]);

export type KnownTokenSlug =
  | "sol"
  | "usdc"
  | "btc"
  | "eth"
  | "jup"
  | "jitosol"
  | "wif"
  | "bonk"
  | "pyth"
  | "hype"
  | "ondo"
  | "ray"
  | "orca"
  | "drift"
  | "jto"
  | "pengu"
  | "popcat"
  | "merd";

export function toKnownTokenSlug(raw: string | undefined): KnownTokenSlug | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  return KNOWN_TOKEN_SLUGS.has(clean) ? (clean as KnownTokenSlug) : undefined;
}

export interface AssetPairBadgeProps {
  /** Primary asset slug (e.g. "jup", "sol", "usdc", "jitosol", "merd") */
  primary: KnownTokenSlug;
  /** Optional secondary paired asset slug (e.g. "usdc", "sol", "btc") */
  secondary?: KnownTokenSlug;
  size?: 40 | 48 | 52;
  className?: string;
}

function renderAssetVisual(slug: KnownTokenSlug, px: number): React.ReactNode {
  if (slug === "merd") {
    return (
      <svg viewBox="0 0 32 32" width={px} height={px} className="asset-coin-img" aria-hidden="true">
        <circle cx="16" cy="16" r="14" fill="var(--fg-1)" />
        <circle cx="16" cy="16" r="9" fill="none" stroke="var(--surface-2)" strokeWidth="2.2" />
        <line x1="16" y1="6" x2="16" y2="26" stroke="var(--zenith)" strokeWidth="2.2" strokeLinecap="round" />
      </svg>
    );
  }
  return (
    <img
      src={`/tokens/${slug}.svg`}
      alt=""
      width={px}
      height={px}
      className="asset-coin-img"
      decoding="async"
    />
  );
}

/**
 * Resolve the canonical real asset token pair for any Fair-Genesis Launch symbol.
 */
export function resolveLaunchAssetPair(
  symbol: string,
  targetKind: number
): { primary: KnownTokenSlug; secondary: KnownTokenSlug } {
  const u = symbol.toUpperCase();
  if (u.startsWith("JUP")) return { primary: "jup", secondary: "usdc" };
  if (u.startsWith("MERD")) return { primary: "merd", secondary: "usdc" };
  if (u.startsWith("MBASIS")) return { primary: "jitosol", secondary: "sol" };
  if (u.startsWith("SOL")) return { primary: "sol", secondary: "usdc" };
  if (u.startsWith("BTC")) return { primary: "btc", secondary: "usdc" };
  if (u.startsWith("ETH")) return { primary: "eth", secondary: "usdc" };
  if (u.startsWith("WIF")) return { primary: "wif", secondary: "usdc" };
  if (u.startsWith("BONK")) return { primary: "bonk", secondary: "usdc" };
  if (u.startsWith("PYTH")) return { primary: "pyth", secondary: "usdc" };
  if (u.startsWith("HYPE")) return { primary: "hype", secondary: "usdc" };
  if (u.startsWith("ONDO")) return { primary: "ondo", secondary: "usdc" };
  if (targetKind === 0) return { primary: "merd", secondary: "usdc" };
  if (targetKind === 3) return { primary: "jitosol", secondary: "sol" };
  return { primary: "sol", secondary: "usdc" };
}

/**
 * Crisp overlapping real-asset token medallion for Launch & Earn asset-backed markets.
 * Uses real MIT-licensed token SVGs from `/tokens/*.svg` — zero AI clipart.
 */
export const AssetPairBadge: React.FC<AssetPairBadgeProps> = ({
  primary,
  secondary,
  size = 48,
  className = "",
}) => {
  const iconPx = size === 40 ? 24 : size === 52 ? 32 : 28;
  const subPx = size === 40 ? 18 : size === 52 ? 22 : 20;

  if (!secondary) {
    return (
      <span className={`asset-badge asset-badge-s${size} ${className}`.trim()} aria-hidden="true">
        <span className="asset-coin asset-coin-single">{renderAssetVisual(primary, iconPx)}</span>
      </span>
    );
  }

  return (
    <span className={`asset-badge asset-badge-s${size} is-pair ${className}`.trim()} aria-hidden="true">
      <span className="asset-coin asset-coin-primary">{renderAssetVisual(primary, iconPx)}</span>
      <span className="asset-coin asset-coin-secondary">{renderAssetVisual(secondary, subPx)}</span>
    </span>
  );
};
