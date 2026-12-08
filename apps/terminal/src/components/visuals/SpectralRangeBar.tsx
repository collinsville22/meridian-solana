import type { JSX, KeyboardEvent } from "react";

export interface SpectralRangeSegment {
  id: string;
  label: string;
  probability: number; // 0..1
  liquidityUsd?: number;
  deltaPct?: number; // optional momentum shift
  hasPosition?: boolean; // shows Signal Vermilion target ring
  eliminated?: boolean; // muted eliminated state for 0x08 mode 4
  colorIndex?: number; // 0..63 mapped to --o1..--o8 + OKLCH step
}

export interface SpectralRangeBarProps {
  segments: readonly SpectralRangeSegment[];
  selectedId?: string;
  onSelect?: (id: string) => void;
  sumProbability?: number; // defaults to sum of segments
  onRebalance?: () => void;
  xrayMode?: boolean;
  compact?: boolean; // true on feed cards, false on detail/studio
  className?: string;
}

const OUTCOME_VARS: readonly string[] = [
  "var(--o1)",
  "var(--o2)",
  "var(--o3)",
  "var(--o4)",
  "var(--o5)",
  "var(--o6)",
  "var(--o7)",
  "var(--o8)",
];

function outcomeColor(seg: SpectralRangeSegment, idx: number): string {
  const raw = seg.colorIndex !== undefined ? seg.colorIndex : idx;
  const intIdx = Math.max(0, Math.trunc(raw));
  if (intIdx < 8) {
    return OUTCOME_VARS[intIdx] ?? "var(--o1)";
  }
  const hue = (215 + intIdx * 47) % 360;
  return `oklch(var(--o-lightness) var(--o-chroma) ${hue}deg)`;
}

function formatCompactLiquidity(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return "";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd)}`;
}

/**
 * Artifact 2 — Simplex Multi-Outcome Spectral Range Bar.
 * Pure inline SVG (`0ms` CPU), `--o1..--o8` ONLY (never `zenith`/`nadir`),
 * 20 crisp `1px` vertical Swiss `5%` ticks, floating orbital markers,
 * Vermilion target ring for `hasPosition`, and right-edge conservation stamp.
 */
export function SpectralRangeBar({
  segments,
  selectedId,
  onSelect,
  sumProbability,
  onRebalance,
  xrayMode = false,
  compact = false,
  className,
}: SpectralRangeBarProps): JSX.Element {
  const safeSegs = segments.map((seg) => ({
    ...seg,
    prob: Number.isFinite(seg.probability) ? Math.max(0, seg.probability) : 0,
  }));

  const computedSum = safeSegs.reduce((acc, s) => acc + s.prob, 0);
  const sum =
    sumProbability !== undefined && Number.isFinite(sumProbability)
      ? Math.max(0, sumProbability)
      : computedSum;
  const sumPct = (sum * 100).toFixed(1);
  const isImbalanced = Math.abs(sum - 1) > 0.005;

  const viewW = 600;
  const padX = 6;
  const trackW = viewW - padX * 2;
  const viewH = compact ? 52 : 70;
  const orbY = compact ? 13 : 16;
  const barY = compact ? 24 : 30;
  const barH = compact ? 14 : 18;
  const tickTop = barY + barH + 3;

  const segCount = Math.max(1, safeSegs.length);
  const normDenom = computedSum > 0.0001 ? computedSum : 1;
  const gapPx = segCount <= 1 ? 0 : segCount > 24 ? 1 : 2;
  const usableW = Math.max(10, trackW - gapPx * Math.max(0, segCount - 1));
  const minSegW = safeSegs.length === 0 ? 0 : Math.min(segCount > 16 ? 2 : 4, usableW / segCount);
  const flexW = Math.max(0, usableW - minSegW * safeSegs.length);

  let cursor = padX;
  const laidOut = safeSegs.map((seg, idx) => {
    const share = computedSum > 0.0001 ? seg.prob / normDenom : 1 / segCount;
    const w = Math.max(1, minSegW + share * flexW);
    const x = cursor;
    cursor += w + gapPx;
    return {
      seg,
      idx,
      x,
      w,
      midX: x + w * 0.5,
      color: outcomeColor(seg, idx),
    };
  });

  // For >16 outcomes, show orbital stems/markers for top 8 probabilities + selected + held positions
  const topMarkerIds = new Set<string>();
  if (safeSegs.length <= 16) {
    for (const seg of safeSegs) topMarkerIds.add(seg.id);
  } else {
    const ranked = [...safeSegs]
      .filter((s) => !s.eliminated)
      .sort((a, b) => b.prob - a.prob)
      .slice(0, 8);
    for (const s of ranked) topMarkerIds.add(s.id);
    for (const s of safeSegs) {
      if (s.id === selectedId || s.hasPosition) topMarkerIds.add(s.id);
    }
  }

  const handleSegmentKey = (e: KeyboardEvent<SVGGElement>, id: string) => {
    if (!onSelect) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(id);
    }
  };

  const stampLabel = xrayMode
    ? `{Σp = ${sumPct}%}`
    : isImbalanced && onRebalance
      ? `Total ${sumPct}% · Rebalance →`
      : `Total ${sumPct}%`;

  const rootClass = className ? `v7-spectral-bar ${className}` : "v7-spectral-bar";

  return (
    <div className={rootClass}>
      <div className="v7-spectral-head">
        <span className="label-caps">
          {xrayMode ? "SIMPLEX SPECTRUM" : `${safeSegs.length} OUTCOMES`}
        </span>
        {isImbalanced && onRebalance && !xrayMode ? (
          <button type="button" className="v7-spectral-stamp-btn" onClick={onRebalance}>
            {stampLabel}
          </button>
        ) : (
          <span className="v7-spectral-stamp num">{stampLabel}</span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${viewW} ${viewH}`}
        className="v7-visual-svg"
        role={onSelect ? "group" : "img"}
        aria-label={`Outcome probability distribution totaling ${sumPct}% across ${safeSegs.length} outcomes`}
      >
        {/* Subtle recessed track */}
        <rect
          x={padX}
          y={barY}
          width={trackW}
          height={barH}
          rx={3}
          fill="var(--surface-well)"
          stroke="var(--line-1)"
          strokeWidth={1}
        />

        {/* 20 crisp 1px vertical Swiss 5% ticks (0..100%) */}
        {Array.from({ length: 21 }, (_, tickIdx) => {
          const tx = Math.round(padX + (tickIdx / 20) * trackW) + 0.5;
          const isMajor = tickIdx % 5 === 0;
          const tickH = isMajor ? 8 : 4;
          return (
            <line
              key={tickIdx}
              x1={tx}
              y1={tickTop}
              x2={tx}
              y2={tickTop + tickH}
              stroke={isMajor ? "var(--line-2)" : "var(--line-1)"}
              strokeWidth={1}
            />
          );
        })}

        {/* Segments + Floating Orbital Markers + Vermilion Target Ring */}
        {laidOut.map(({ seg, x, w, midX, color }) => {
          const isSelected = selectedId === seg.id;
          const pctText = `${(seg.prob * 100).toFixed(1)}%`;
          const showOrbital = topMarkerIds.has(seg.id);
          return (
            <g
              key={seg.id}
              className={onSelect ? "v7-spectral-seg is-interactive" : "v7-spectral-seg"}
              role={onSelect ? "button" : undefined}
              tabIndex={onSelect ? 0 : undefined}
              aria-label={`${seg.label}: ${pctText}${seg.eliminated ? ", eliminated" : ""}${seg.hasPosition ? ", position held" : ""}`}
              aria-pressed={onSelect ? isSelected : undefined}
              onClick={onSelect ? () => onSelect(seg.id) : undefined}
              onKeyDown={(e) => handleSegmentKey(e, seg.id)}
            >
              {showOrbital && (
                <>
                  {/* Stem from orbital marker to segment */}
                  <line
                    x1={midX}
                    y1={orbY + 5}
                    x2={midX}
                    y2={barY}
                    stroke={isSelected ? "var(--fg-1)" : "var(--line-2)"}
                    strokeWidth={1}
                  />

                  {/* Signal Vermilion target ring when user holds a position */}
                  {seg.hasPosition && (
                    <circle
                      cx={midX}
                      cy={orbY}
                      r={7.5}
                      fill="none"
                      stroke="var(--noon)"
                      strokeWidth={1.75}
                    />
                  )}

                  {/* Floating orbital marker */}
                  <circle
                    cx={midX}
                    cy={orbY}
                    r={isSelected ? 4.5 : 3.5}
                    fill={seg.eliminated ? "var(--fg-3)" : color}
                    fillOpacity={seg.eliminated ? 0.35 : 1}
                    stroke={isSelected ? "var(--fg-1)" : "var(--surface-2)"}
                    strokeWidth={1.5}
                  />
                </>
              )}

              {/* Segment bar */}
              <rect
                x={x}
                y={barY}
                width={w}
                height={barH}
                rx={w >= 5 ? 2.5 : 1}
                fill={seg.eliminated ? "var(--line-2)" : color}
                fillOpacity={seg.eliminated ? 0.35 : selectedId && !isSelected ? 0.55 : 0.92}
                stroke={isSelected ? "var(--fg-1)" : "none"}
                strokeWidth={isSelected ? 1.5 : 0}
              />
            </g>
          );
        })}
      </svg>

      {!compact && (
        <div className="v7-spectral-legend">
          {(laidOut.length > 16
            ? laidOut.filter(
                (item, i) => i < 12 || item.seg.id === selectedId || item.seg.hasPosition
              )
            : laidOut
          ).map(({ seg, color }) => {
            const isSelected = selectedId === seg.id;
            const pctText = `${(seg.prob * 100).toFixed(1)}%`;
            const liqText = formatCompactLiquidity(seg.liquidityUsd);
            const deltaText =
              seg.deltaPct !== undefined && Number.isFinite(seg.deltaPct) && seg.deltaPct !== 0
                ? `${seg.deltaPct > 0 ? "+" : "−"}${Math.abs(seg.deltaPct).toFixed(1)}%`
                : null;
            return (
              <button
                key={seg.id}
                type="button"
                className="v7-spectral-item"
                data-selected={isSelected ? "true" : "false"}
                data-eliminated={seg.eliminated ? "true" : "false"}
                onClick={onSelect ? () => onSelect(seg.id) : undefined}
              >
                <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                  <circle cx="5" cy="5" r="4" fill={seg.eliminated ? "var(--fg-3)" : color} />
                  {seg.hasPosition && (
                    <circle cx="5" cy="5" r="4.5" fill="none" stroke="var(--noon)" strokeWidth="1" />
                  )}
                </svg>
                <span>{seg.label}</span>
                <span className="num">{seg.eliminated ? "Out" : pctText}</span>
                {deltaText && <span className="label-meta num">{deltaText}</span>}
                {liqText && <span className="label-meta num">{liqText}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
