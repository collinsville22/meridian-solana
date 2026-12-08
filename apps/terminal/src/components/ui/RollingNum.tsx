import React from "react";
import NumberFlow, { type Format } from "@number-flow/react";

export interface RollingNumProps {
  /** Numeric value to animate cleanly. Non-finite values render `fallback`. */
  value: number | null | undefined;
  /** Intl.NumberFormat options passed to @number-flow/react. */
  format?: Format;
  prefix?: string;
  suffix?: string;
  locales?: Intl.LocalesArgument;
  /** Fallback text rendered when `value` is null, undefined, or non-finite. */
  fallback?: string;
  /** Disable animation explicitly (also automatically respects prefers-reduced-motion). */
  animated?: boolean;
  className?: string;
}

function formatFallbackText(
  value: number,
  format?: Format,
  prefix = "",
  suffix = "",
  locales: Intl.LocalesArgument = "en-US"
): string {
  try {
    const formatted = new Intl.NumberFormat(locales, format).format(value);
    return `${prefix}${formatted}${suffix}`;
  } catch {
    return `${prefix}${value}${suffix}`;
  }
}

/**
 * Physics-backed rolling number built on `@number-flow/react` for hero odds,
 * mark prices, and payout counters. Gracefully degrades under SSR and `prefers-reduced-motion`.
 */
export const RollingNum: React.FC<RollingNumProps> = ({
  value,
  format,
  prefix = "",
  suffix = "",
  locales = "en-US",
  fallback = "\u2014",
  animated = true,
  className = "",
}) => {
  if (value === null || value === undefined || !Number.isFinite(value)) {
    return <span className={`rolling-num num ${className}`.trim()}>{fallback}</span>;
  }

  const isServer = typeof window === "undefined";
  const reducedMotion =
    !isServer &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  if (isServer || !animated || reducedMotion) {
    return (
      <span className={`rolling-num num ${className}`.trim()}>
        {formatFallbackText(value, format, prefix, suffix, locales)}
      </span>
    );
  }

  return (
    <NumberFlow
      value={value}
      format={format}
      prefix={prefix}
      suffix={suffix}
      locales={locales}
      respectMotionPreference={true}
      className={`rolling-num num ${className}`.trim()}
    />
  );
};
