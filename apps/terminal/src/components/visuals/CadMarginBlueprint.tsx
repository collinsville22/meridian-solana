import type { JSX } from "react";

export interface CadMarginBlueprintProps {
  mode: "portfolio" | "hedge";
  separateUsd: number;
  togetherUsd: number;
  savedUsd?: number;
  savedPct?: number;
  legALabel?: string; // e.g. "SOL-PERP"
  legBLabel?: string; // e.g. "SOL CLOSE"
  liqBufferLabel?: string; // e.g. "+42% buffer"
  fundingAprLabel?: string; // optional funding badge
  xrayMode?: boolean;
  compact?: boolean;
  className?: string;
}

function formatBlueprintUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0";
  if (amount >= 1_000_000) return `$${(amount / 1_000_000).toFixed(2)}M`;
  if (amount >= 1_000) return `$${Math.round(amount).toLocaleString("en-US")}`;
  if (amount >= 100) return `$${Math.round(amount)}`;
  return Number.isInteger(amount) ? `$${amount}` : `$${amount.toFixed(2)}`;
}

/**
 * Clean Swiss Margin Offset Comparison Card.
 * Pure inline SVG (`0ms` CPU, zero CSS bundle cost, zero hex literals) matching
 * Predict/Earn's calm minimalist visual language across Portfolio, Predict, Perps, and Landing.
 */
export function CadMarginBlueprint({
  mode,
  separateUsd,
  togetherUsd,
  savedUsd,
  savedPct,
  legALabel = "SOL-PERP",
  legBLabel = "SOL CLOSE",
  liqBufferLabel,
  fundingAprLabel,
  xrayMode = false,
  compact = false,
  className,
}: CadMarginBlueprintProps): JSX.Element {
  const sep = Number.isFinite(separateUsd) && separateUsd > 0 ? separateUsd : 0;
  const tog =
    Number.isFinite(togetherUsd) && togetherUsd >= 0
      ? sep > 0
        ? Math.min(togetherUsd, sep)
        : togetherUsd
      : 0;
  const saved =
    savedUsd !== undefined && Number.isFinite(savedUsd)
      ? Math.max(0, savedUsd)
      : Math.max(0, sep - tog);
  const pct =
    savedPct !== undefined && Number.isFinite(savedPct)
      ? Math.max(0, Math.min(100, savedPct))
      : sep > 0
        ? (saved / sep) * 100
        : 0;

  const legAText = xrayMode ? `LEG A · ${legALabel}` : `PERP · ${legALabel}`;
  const legBText = xrayMode ? `LEG B · ${legBLabel}` : `HEDGE · ${legBLabel}`;
  const modeBadge = xrayMode
    ? mode === "hedge"
      ? "ATOMIC 0x46"
      : "SPAN 9-NODE"
    : mode === "hedge"
      ? "1-TX HEDGE"
      : "CROSS-MARGIN";

  const sepRowLabel = xrayMode ? "UNHEDGED" : "SEPARATELY";
  const togRowLabel = xrayMode ? "NETTED" : "TOGETHER";

  const viewW = 560;
  const hasFooterMeta = !compact && Boolean(liqBufferLabel || fundingAprLabel);
  const viewH = compact ? 116 : hasFooterMeta ? 152 : 136;
  const padX = 18;
  const barLeft = 110;
  const barMaxW = 352;
  const valX = viewW - padX;

  const sepRatio = sep > 0 ? 1 : 0.1;
  const togRatio = sep > 0 ? Math.max(0.08, Math.min(1, tog / sep)) : 0.1;
  const sepW = Math.round(barMaxW * sepRatio);
  const togW = Math.round(barMaxW * togRatio);

  const headerY = 24;
  const sepBarY = compact ? 50 : 56;
  const barH = 10;
  const togBarY = compact ? 76 : 86;
  const badgeY = compact ? 98 : 114;

  const hasSavings = saved > 0.005 && sep > 0;
  const caliperText = hasSavings
    ? `SAVE ${formatBlueprintUsd(saved)} · −${Math.round(pct)}%`
    : "0% OFFSET";
  const badgeW = Math.max(96, Math.round(modeBadge.length * 6.8 + 20));
  const pillW = Math.max(106, Math.round(caliperText.length * 6.6 + 22));
  const pillH = 22;

  const ariaSummary = `${modeBadge}: ${legAText} paired with ${legBText}. Separately ${formatBlueprintUsd(sep)}, together ${formatBlueprintUsd(tog)}, saving ${formatBlueprintUsd(saved)} (${Math.round(pct)}%).`;

  const rootClass = className ? `v7-cad-blueprint ${className}` : "v7-cad-blueprint";

  return (
    <div className={rootClass}>
      <svg
        viewBox={`0 0 ${viewW} ${viewH}`}
        className="v7-visual-svg"
        role="img"
        aria-label={ariaSummary}
      >
        {/* Clean minimalist surface card */}
        <rect
          x={0.5}
          y={0.5}
          width={viewW - 1}
          height={viewH - 1}
          rx={12}
          fill="var(--surface-well)"
          stroke="var(--line-1)"
          strokeWidth={1}
        />

        {/* Header Row: Pair Label + Calm Monochrome Pill */}
        <text
          x={padX}
          y={headerY}
          fill="var(--fg-1)"
          fontSize={12}
          fontWeight={600}
          fontFamily="var(--font-sans)"
          dominantBaseline="middle"
        >
          {`${legAText} ↔ ${legBText}`}
        </text>

        <rect
          x={valX - badgeW}
          y={headerY - 11}
          width={badgeW}
          height={22}
          rx={11}
          fill="var(--surface-2)"
          stroke="var(--line-2)"
          strokeWidth={1}
        />
        <text
          x={valX - badgeW * 0.5}
          y={headerY + 0.5}
          fill="var(--fg-2)"
          fontSize={10}
          fontWeight={600}
          fontFamily="var(--font-sans)"
          textAnchor="middle"
          dominantBaseline="middle"
        >
          {modeBadge}
        </text>

        {/* Subtle hairline divider */}
        <line
          x1={padX}
          y1={headerY + 17}
          x2={valX}
          y2={headerY + 17}
          stroke="var(--line-1)"
          strokeWidth={1}
        />

        {/* Row 1: Separately */}
        <text
          x={padX}
          y={sepBarY + barH * 0.5 + 0.5}
          fill="var(--fg-3)"
          fontSize={11}
          fontWeight={560}
          fontFamily="var(--font-sans)"
          dominantBaseline="middle"
        >
          {sepRowLabel}
        </text>
        <rect
          x={barLeft}
          y={sepBarY}
          width={barMaxW}
          height={barH}
          rx={5}
          fill="var(--surface-2)"
        />
        <rect
          x={barLeft}
          y={sepBarY}
          width={Math.max(8, sepW)}
          height={barH}
          rx={5}
          fill="var(--line-3)"
        />
        <text
          x={valX}
          y={sepBarY + barH * 0.5 + 0.5}
          fill="var(--fg-2)"
          fontSize={12.5}
          fontWeight={560}
          fontFamily="var(--font-sans)"
          textAnchor="end"
          dominantBaseline="middle"
        >
          {formatBlueprintUsd(sep)}
        </text>

        {/* Row 2: Together (Netted) */}
        <text
          x={padX}
          y={togBarY + barH * 0.5 + 0.5}
          fill="var(--fg-1)"
          fontSize={11}
          fontWeight={620}
          fontFamily="var(--font-sans)"
          dominantBaseline="middle"
        >
          {togRowLabel}
        </text>
        <rect
          x={barLeft}
          y={togBarY}
          width={barMaxW}
          height={barH}
          rx={5}
          fill="var(--surface-2)"
        />
        <rect
          x={barLeft}
          y={togBarY}
          width={Math.max(8, togW)}
          height={barH}
          rx={5}
          fill={hasSavings ? "var(--zenith)" : "var(--fg-1)"}
        />
        {hasSavings && sepW > togW + 6 && (
          <rect
            x={barLeft + togW + 3}
            y={togBarY}
            width={Math.max(4, sepW - togW - 3)}
            height={barH}
            rx={5}
            fill="var(--zenith-tint)"
          />
        )}
        <text
          x={valX}
          y={togBarY + barH * 0.5 + 0.5}
          fill="var(--fg-1)"
          fontSize={12.5}
          fontWeight={660}
          fontFamily="var(--font-sans)"
          textAnchor="end"
          dominantBaseline="middle"
        >
          {formatBlueprintUsd(tog)}
        </text>

        {/* Clean Savings / Offset Summary Pill */}
        <rect
          x={barLeft}
          y={badgeY - pillH * 0.5}
          width={pillW}
          height={pillH}
          rx={11}
          fill={hasSavings ? "var(--zenith-tint)" : "var(--surface-2)"}
          stroke={hasSavings ? "var(--zenith)" : "var(--line-1)"}
          strokeWidth={hasSavings ? 0 : 1}
        />
        <text
          x={barLeft + pillW * 0.5}
          y={badgeY + 0.5}
          fill={hasSavings ? "var(--zenith-ink, var(--zenith))" : "var(--fg-2)"}
          fontSize={10.5}
          fontWeight={620}
          fontFamily="var(--font-sans)"
          textAnchor="middle"
          dominantBaseline="middle"
        >
          {caliperText}
        </text>

        {/* Optional footer badges */}
        {hasFooterMeta && (
          <g>
            {liqBufferLabel && (
              <text
                x={padX}
                y={viewH - 12}
                fill="var(--fg-2)"
                fontSize={11}
                fontWeight={550}
                fontFamily="var(--font-sans)"
              >
                {liqBufferLabel}
              </text>
            )}
            {fundingAprLabel && (
              <text
                x={valX}
                y={viewH - 12}
                fill="var(--fg-3)"
                fontSize={11}
                fontWeight={550}
                fontFamily="var(--font-sans)"
                textAnchor="end"
              >
                {fundingAprLabel}
              </text>
            )}
          </g>
        )}
      </svg>
    </div>
  );
}
