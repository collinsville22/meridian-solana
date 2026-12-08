import React from "react";

export interface MeridianLogoProps {
  /** Mark height/width in px (default 24). */
  size?: number;
  /** Whether to render the outlined MERIDIAN wordmark beside the Transit Lune mark. */
  showWordmark?: boolean;
  className?: string;
}

/**
 * Outlined "MERIDIAN" wordmark paths extracted from Mona Sans Variable
 * (wdth=125, wght=560, +0.18em tracking, viewBox 0 0 91.95 10.21).
 */
const MERIDIAN_WORDMARK_PATH =
  "M0 10.21V0H2.9L4.99 5.68L5.94 8.18H6.05L6.99 5.68L9.07 0H11.98V10.21H10.19V5.65L10.24 1.69H10.12L9.05 4.63L6.86 10.21H5.11L2.95 4.71L1.86 1.69H1.74L1.8 5.67V10.21Z " +
  "M16.16 10.21V0H24.6V1.53H17.57L18.07 1.04V9.16L17.57 8.67H24.62V10.21ZM17.64 5.74V4.31H23.92V5.74Z " +
  "M28.28 10.21V0H34.38Q35.08 0 35.63 0.12Q36.17 0.25 36.58 0.49Q36.99 0.73 37.26 1.07Q37.53 1.41 37.67 1.84Q37.8 2.27 37.8 2.79Q37.8 3.76 37.31 4.41Q36.82 5.07 35.94 5.32V5.41Q36.5 5.49 36.85 5.74Q37.21 5.99 37.38 6.39Q37.56 6.79 37.56 7.37V9.16Q37.56 9.44 37.58 9.68Q37.6 9.93 37.69 10.21H35.75Q35.68 9.98 35.66 9.72Q35.64 9.46 35.64 9.16V7.67Q35.64 7.14 35.49 6.81Q35.34 6.48 34.97 6.33Q34.59 6.17 33.91 6.17H30.01V4.77H33.8Q34.95 4.77 35.41 4.3Q35.86 3.82 35.86 3.07Q35.86 2.64 35.72 2.33Q35.57 2.03 35.3 1.84Q35.02 1.65 34.64 1.56Q34.27 1.48 33.8 1.48H30.19V10.21Z " +
  "M41.61 10.21V0H43.52V10.21Z " +
  "M47.7 10.21V0H52.44Q54.17 0 55.35 0.63Q56.54 1.27 57.15 2.42Q57.76 3.56 57.76 5.11Q57.76 6.32 57.39 7.27Q57.02 8.23 56.33 8.88Q55.63 9.53 54.65 9.87Q53.67 10.21 52.45 10.21ZM49.6 8.69H52.11Q53.05 8.69 53.75 8.45Q54.45 8.2 54.91 7.73Q55.37 7.25 55.6 6.58Q55.83 5.91 55.83 5.07Q55.83 3.85 55.36 3.06Q54.9 2.28 54.07 1.89Q53.23 1.5 52.11 1.5H49.6Z " +
  "M61.45 10.21V0H63.36V10.21Z " +
  "M66.77 10.21 71.33 0H73.81L78.38 10.21H76.31L73.17 2.77L72.6 1.41H72.53L71.97 2.8L68.83 10.21ZM69.63 7.95 70.19 6.51H74.95L75.49 7.95Z " +
  "M81.79 10.21V0H84.13L90.04 7.76H90.13L90.06 4.52V0H91.95V10.21H89.64L83.75 2.49H83.64L83.71 5.61V10.21Z";

/**
 * MERIDIAN V3.5 "Transit Lune" logomark (locked viewBox 0 0 32 32)
 * paired with the outlined SVG "MERIDIAN" wordmark.
 */
export const MeridianLogo: React.FC<MeridianLogoProps> = ({
  size = 24,
  showWordmark = true,
  className = "",
}) => {
  return (
    <span className={`brand-lockup ${className}`.trim()}>
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 32 32"
        width={size}
        height={size}
        fill="none"
        role={showWordmark ? undefined : "img"}
        aria-label={showWordmark ? undefined : "Meridian"}
        aria-hidden={showWordmark ? true : undefined}
      >
        <circle cx="16" cy="16" r="11" stroke="var(--fg-1)" strokeWidth="1.5" />
        <path d="M16 5 A11 11 0 0 1 16 27 A2.6 11 0 0 1 16 5 Z" fill="var(--noon)" />
        <line x1="16" y1="4" x2="16" y2="28" stroke="var(--surface-0)" strokeWidth="1.5" />
        <line
          x1="16"
          y1="0.75"
          x2="16"
          y2="3.25"
          stroke="var(--fg-1)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <line
          x1="16"
          y1="28.75"
          x2="16"
          y2="31.25"
          stroke="var(--fg-1)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
      {showWordmark && (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox="0 0 91.95 10.21"
          className="brand-wordmark"
          role="img"
          aria-label="MERIDIAN"
        >
          <path d={MERIDIAN_WORDMARK_PATH} fill="currentColor" fillRule="nonzero" />
        </svg>
      )}
    </span>
  );
};
