import React from "react";

export type LuneGlyphSize = 20 | 28 | 44;

export interface LuneGlyphProps {
  /** Event probability in [0, 1]. */
  p: number;
  /** Render diameter in px (20, 28, or 44). */
  size?: LuneGlyphSize;
  className?: string;
}

const GLOBE_R = 11;
const CENTER = 16;

/**
 * Compute the spherical lune SVG path on a 32x32 grid (r=11 @ 16,16):
 * rx = r * |1 - 2*p|, sweep = p < 0.5 ? 0 : 1.
 */
export function buildLunePath(p: number): {
  clamped: number;
  mode: "empty" | "full" | "arc";
  d: string;
} {
  const clamped = Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 0;
  if (clamped <= 0.005) {
    return { clamped, mode: "empty", d: "" };
  }
  if (clamped >= 0.995) {
    return { clamped, mode: "full", d: "" };
  }
  const rx = Math.max(0.01, Number((GLOBE_R * Math.abs(1 - 2 * clamped)).toFixed(3)));
  const sweep = clamped < 0.5 ? 0 : 1;
  const topY = CENTER - GLOBE_R;
  const botY = CENTER + GLOBE_R;
  const d = `M${CENTER} ${topY} A${GLOBE_R} ${GLOBE_R} 0 0 1 ${CENTER} ${botY} A${rx} ${GLOBE_R} 0 0 ${sweep} ${CENTER} ${topY} Z`;
  return { clamped, mode: "arc", d };
}

/**
 * MERIDIAN spherical Lune probability glyph.
 * Morphs like a moon phase of probability beside every Predict odds readout.
 */
export const LuneGlyph: React.FC<LuneGlyphProps> = ({ p, size = 28, className = "" }) => {
  const { clamped, mode, d } = buildLunePath(p);
  const pctLabel = Number.isFinite(p) ? `${Math.round(clamped * 100)}% chance` : "Probability warming";
  const strokeWidth = size === 20 ? 1.75 : 1.5;

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 32 32"
      width={size}
      height={size}
      fill="none"
      role="img"
      aria-label={pctLabel}
      className={`lune-glyph ${className}`.trim()}
    >
      <circle
        cx={CENTER}
        cy={CENTER}
        r={GLOBE_R}
        fill="var(--surface-3)"
      />
      {mode === "full" ? (
        <circle
          cx={CENTER}
          cy={CENTER}
          r={GLOBE_R}
          fill="var(--zenith)"
          className="lune-glyph-fill"
        />
      ) : mode === "arc" ? (
        <path d={d} fill="var(--zenith)" className="lune-glyph-fill" />
      ) : null}
      <circle
        cx={CENTER}
        cy={CENTER}
        r={GLOBE_R}
        stroke="var(--fg-1)"
        strokeWidth={strokeWidth}
      />
    </svg>
  );
};
