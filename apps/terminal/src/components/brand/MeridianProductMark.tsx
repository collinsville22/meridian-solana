import React from "react";

export type MeridianMarkVariant =
  | "delta-neutral"
  | "protected"
  | "covered"
  | "pro-custom"
  | "perp"
  | "spot"
  | "predict"
  | "vault";

export interface MeridianProductMarkProps {
  variant: MeridianMarkVariant;
  size?: 40 | 48 | 52 | 60;
  className?: string;
}

/**
 * Architectural Swiss vector sigil system for Meridian instruments.
 * 100% bound to tokens.css variables so every mark adapts seamlessly
 * between Noon (Gallery Stone) and Midnight (Tactile Obsidian) themes.
 */
export const MeridianProductMark: React.FC<MeridianProductMarkProps> = ({
  variant,
  size = 48,
  className = "",
}) => {
  return (
    <span
      className={`meridian-mark meridian-mark-s${size} ${className}`.trim()}
      data-variant={variant}
      aria-hidden="true"
    >
      <svg viewBox="0 0 48 48" width={size} height={size} className="meridian-mark-svg">
        {/* Subtle architectural registration hairline grid */}
        <line x1="24" y1="6" x2="24" y2="42" stroke="var(--line-1)" strokeWidth="0.75" />
        <line x1="6" y1="24" x2="42" y2="24" stroke="var(--line-1)" strokeWidth="0.75" />

        {variant === "delta-neutral" && (
          <>
            <circle cx="19" cy="24" r="9.5" fill="none" stroke="var(--fg-1)" strokeWidth="2.1" />
            <circle cx="29" cy="24" r="9.5" fill="none" stroke="var(--zenith)" strokeWidth="2.1" />
            <line x1="12" y1="24" x2="36" y2="24" stroke="var(--fg-1)" strokeWidth="1.4" strokeDasharray="2 2.5" />
            <circle cx="24" cy="24" r="2.6" fill="var(--zenith)" />
          </>
        )}

        {variant === "protected" && (
          <>
            {/* Stepped payoff floor shield + upside slope */}
            <path
              d="M10 31 L22 31 L34 15 L38 15"
              fill="none"
              stroke="var(--zenith)"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <line x1="10" y1="35.5" x2="38" y2="35.5" stroke="var(--o3)" strokeWidth="1.8" strokeLinecap="round" />
            <circle cx="22" cy="31" r="2.5" fill="var(--fg-1)" />
            <circle cx="34" cy="15" r="2.8" fill="var(--zenith)" />
          </>
        )}

        {variant === "covered" && (
          <>
            {/* Ascending yield ramp meeting calibrated cap bar */}
            <line x1="10" y1="15" x2="38" y2="15" stroke="var(--o1)" strokeWidth="1.6" strokeDasharray="3 2.5" />
            <path
              d="M10 35 L25 18 L38 18"
              fill="none"
              stroke="var(--fg-1)"
              strokeWidth="2.4"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="25" cy="18" r="2.8" fill="var(--o1)" />
            <rect x="33" y="16" width="5" height="4" rx="1.5" fill="var(--zenith)" />
          </>
        )}

        {variant === "pro-custom" && (
          <>
            {/* Swiss precision reticle & calibrated node matrix */}
            <circle cx="24" cy="24" r="12.5" fill="none" stroke="var(--fg-1)" strokeWidth="1.9" />
            <circle cx="24" cy="24" r="5.5" fill="none" stroke="var(--warn)" strokeWidth="2.1" />
            <line x1="24" y1="8.5" x2="24" y2="14" stroke="var(--fg-1)" strokeWidth="1.8" strokeLinecap="round" />
            <line x1="24" y1="34" x2="24" y2="39.5" stroke="var(--fg-1)" strokeWidth="1.8" strokeLinecap="round" />
            <line x1="8.5" y1="24" x2="14" y2="24" stroke="var(--fg-1)" strokeWidth="1.8" strokeLinecap="round" />
            <line x1="34" y1="24" x2="39.5" y2="24" stroke="var(--fg-1)" strokeWidth="1.8" strokeLinecap="round" />
            <circle cx="24" cy="24" r="2" fill="var(--warn)" />
          </>
        )}

        {variant === "perp" && (
          <>
            {/* Uniform clearing horizon + twin orderbook chevrons */}
            <path
              d="M14 19 L24 11 L34 19"
              fill="none"
              stroke="var(--o1)"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <line x1="10" y1="24" x2="38" y2="24" stroke="var(--zenith)" strokeWidth="2.4" strokeLinecap="round" />
            <path
              d="M14 29 L24 37 L34 29"
              fill="none"
              stroke="var(--fg-1)"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
            <circle cx="24" cy="24" r="2.6" fill="var(--fg-1)" />
          </>
        )}

        {variant === "spot" && (
          <>
            {/* Meridian disc + diagonal meridian needle */}
            <circle cx="24" cy="24" r="12" fill="none" stroke="var(--fg-1)" strokeWidth="2.1" />
            <path
              d="M15 33 L33 15"
              fill="none"
              stroke="var(--warn)"
              strokeWidth="2.4"
              strokeLinecap="round"
            />
            <circle cx="33" cy="15" r="2.8" fill="var(--zenith)" />
            <circle cx="15" cy="33" r="2.2" fill="var(--fg-1)" />
          </>
        )}

        {variant === "predict" && (
          <>
            {/* Dual-hemisphere probability balance */}
            <path
              d="M24 11 A13 13 0 0 1 24 37 Z"
              fill="var(--o3)"
              fillOpacity="0.22"
              stroke="var(--o3)"
              strokeWidth="2"
            />
            <path
              d="M24 11 A13 13 0 0 0 24 37"
              fill="none"
              stroke="var(--fg-1)"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <circle cx="24" cy="18" r="2.4" fill="var(--zenith)" />
            <circle cx="24" cy="30" r="2.2" fill="var(--fg-1)" />
          </>
        )}

        {variant === "vault" && (
          <>
            {/* 4-tier cascading safety shield waterfall */}
            <rect x="11" y="11" width="26" height="4.5" rx="2.2" fill="var(--zenith)" />
            <rect x="13.5" y="18.5" width="21" height="4.5" rx="2.2" fill="var(--o1)" />
            <rect x="16" y="26" width="16" height="4.5" rx="2.2" fill="var(--fg-1)" />
            <rect x="19" y="33.5" width="10" height="4" rx="2" fill="var(--warn)" />
          </>
        )}
      </svg>
    </span>
  );
};
