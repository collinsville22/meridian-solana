/**
 * Pure numeric formatting and exact decimal-to-bigint conversion utilities
 * for Project MERIDIAN V2 (`tnum zero`, Unicode minus U+2212, honest warming labels).
 */

export const MINUS = "\u2212";
export const EM_DASH = "\u2014";

/**
 * Safely parse integer string/number/bigint wire fields without throwing on empty or malformed input.
 */
export function safeBigInt(
  val: bigint | number | string | null | undefined,
  fallback = 0n
): bigint {
  if (val === null || val === undefined) return fallback;
  if (typeof val === "bigint") return val;
  if (typeof val === "number") {
    return Number.isFinite(val) ? BigInt(Math.trunc(val)) : fallback;
  }
  const trimmed = val.trim();
  if (trimmed.length === 0) return fallback;
  try {
    return BigInt(trimmed);
  } catch {
    return fallback;
  }
}

function addThousandsSeparators(intDigits: string): string {
  return intDigits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/**
 * Exact string-to-bigint fixed-point parser with zero floating-point rounding drift.
 * Accepts non-negative decimal strings like `"5000"`, `"12.5"`, `".25"`, `"1,250.05"`.
 * Returns `null` for empty, negative, malformed, or over-precision inputs.
 */
export function parseDecimalToBigInt(input: string, decimals: number): bigint | null {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 18) {
    return null;
  }
  const cleaned = input.trim().replace(/^\$/, "").replace(/,/g, "");
  if (cleaned.length === 0) return null;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(cleaned)) {
    return null;
  }
  const dotIdx = cleaned.indexOf(".");
  const rawInt = dotIdx === -1 ? cleaned : cleaned.slice(0, dotIdx);
  const rawFrac = dotIdx === -1 ? "" : cleaned.slice(dotIdx + 1);
  const trimmedFrac = rawFrac.replace(/0+$/, "");
  if (trimmedFrac.length > decimals) {
    return null;
  }
  const paddedFrac = trimmedFrac.padEnd(decimals, "0");
  const combined = `${rawInt || "0"}${paddedFrac}`;
  try {
    return BigInt(combined);
  } catch {
    return null;
  }
}

/**
 * Derive display decimal places directly from on-chain `tickSizeMicroUsdc`.
 */
export function decimalsFromTick(tickSizeMicroUsdc: number, isBinary: boolean): number {
  const tick =
    Number.isFinite(tickSizeMicroUsdc) && tickSizeMicroUsdc > 0
      ? tickSizeMicroUsdc
      : isBinary
        ? 100
        : 10_000;
  if (isBinary) {
    if (tick >= 10_000) return 0;
    if (tick >= 1_000) return 1;
    return 2;
  }
  if (tick >= 1_000_000) return 0;
  if (tick >= 100_000) return 1;
  if (tick >= 10_000) return 2;
  if (tick >= 1_000) return 3;
  if (tick >= 100) return 4;
  return 6;
}

function roundScaledBigInt(absMicro: bigint, scaleDecimals: number, displayDecimals: number): bigint {
  if (displayDecimals < scaleDecimals) {
    const drop = 10n ** BigInt(scaleDecimals - displayDecimals);
    const half = drop >> 1n;
    return ((absMicro + half) / drop) * drop;
  }
  return absMicro;
}

function formatScaledBigInt(scaled: bigint, scaleDecimals: number, displayDecimals: number): string {
  const factor = 10n ** BigInt(scaleDecimals);
  const whole = scaled / factor;
  const rem = scaled % factor;
  const wholeStr = addThousandsSeparators(whole.toString());
  if (displayDecimals <= 0) {
    return wholeStr;
  }
  const fracRaw = rem.toString().padStart(scaleDecimals, "0");
  const fracStr =
    displayDecimals <= scaleDecimals
      ? fracRaw.slice(0, displayDecimals)
      : fracRaw.padEnd(displayDecimals, "0");
  return `${wholeStr}.${fracStr}`;
}

function toMicroBigInt(val: bigint | number | null | undefined): bigint | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "bigint") return val;
  if (!Number.isFinite(val)) return null;
  return BigInt(Math.round(val));
}

/**
 * Exact micro-scaled Q64.64 -> USD display number without `Number.MAX_SAFE_INTEGER` overflow.
 */
export function q64MicroToUsd(xQ64: bigint): number {
  return Number(xQ64 >> 64n) / 1_000_000;
}

/**
 * Format a price in micro-USDC (`1_000_000 = $1.00 = 100c`) using decimals derived from `tickSizeMicroUsdc`.
 */
export function formatPrice(
  microUsdc: bigint | number | null | undefined,
  tickSizeMicroUsdc: number,
  isBinary: boolean,
  asPercent = false
): string {
  const micro = toMicroBigInt(microUsdc);
  if (micro === null) return EM_DASH;
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const dec = decimalsFromTick(tickSizeMicroUsdc, isBinary);
  const scaleDec = isBinary ? 4 : 6;
  const rounded = roundScaledBigInt(abs, scaleDec, dec);
  const sign = neg && rounded > 0n ? MINUS : "";
  const body = formatScaledBigInt(rounded, scaleDec, dec);
  if (isBinary) {
    return `${sign}${body}${asPercent ? "%" : "\u00A2"}`;
  }
  return `${sign}$${body}`;
}

/**
 * Format a USD dollar amount from micro-USDC (`6` decimals) with exact bigint arithmetic.
 */
export function formatUsd(
  microUsdc: bigint | number | null | undefined,
  signed = false,
  decimals = 2
): string {
  const micro = toMicroBigInt(microUsdc);
  if (micro === null) return EM_DASH;
  const neg = micro < 0n;
  const abs = neg ? -micro : micro;
  const rounded = roundScaledBigInt(abs, 6, decimals);
  const sign = rounded === 0n ? "" : neg ? MINUS : signed ? "+" : "";
  const body = formatScaledBigInt(rounded, 6, decimals);
  return `${sign}$${body}`;
}

/**
 * Format compact USD (e.g. `$1.2M`, `$48.5K`, `$840`) from micro-USDC; returns honest syncing label when null.
 */
export function formatCompactUsd(
  microUsdc: bigint | number | null | undefined,
  fallback = "Syncing"
): string {
  const micro = toMicroBigInt(microUsdc);
  if (micro === null || micro <= 0n) return fallback;
  const usd = Number(micro) / 1_000_000;
  if (usd >= 1_000_000_000) return `$${(usd / 1_000_000_000).toFixed(2)}B`;
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 10_000) return `$${(usd / 1_000).toFixed(1)}K`;
  if (usd >= 1_000) return `$${addThousandsSeparators(Math.round(usd).toString())}`;
  if (usd < 10) return `$${usd.toFixed(2)}`;
  return `$${usd.toFixed(0)}`;
}

/**
 * Format integer contract lots with thousands separators and Unicode minus.
 */
export function formatLots(lots: bigint | number | null | undefined, signed = false): string {
  if (lots === null || lots === undefined) return EM_DASH;
  let v: bigint;
  if (typeof lots === "bigint") {
    v = lots;
  } else {
    if (!Number.isFinite(lots)) return EM_DASH;
    v = BigInt(Math.trunc(lots));
  }
  const neg = v < 0n;
  const abs = neg ? -v : v;
  const sign = neg ? MINUS : signed && v > 0n ? "+" : "";
  return `${sign}${addThousandsSeparators(abs.toString())}`;
}

/**
 * Compact notation (`12.4K`, `1.2M`) for dense ladders above `threshold` (default 99,999).
 */
export function formatCompactNumber(val: number, threshold = 99_999): string {
  if (!Number.isFinite(val)) return "Syncing";
  const neg = val < 0;
  const abs = Math.abs(val);
  const sign = neg ? MINUS : "";
  if (abs >= 1_000_000_000) return `${sign}${(abs / 1_000_000_000).toFixed(1)}B`;
  if (abs >= 1_000_000) return `${sign}${(abs / 1_000_000).toFixed(1)}M`;
  if (abs > threshold) return `${sign}${(abs / 1_000).toFixed(1)}K`;
  return `${sign}${addThousandsSeparators(Math.round(abs).toString())}`;
}

/**
 * Format basis points (`100 bps = 1.00%`) as a percentage string.
 */
export function formatBpsPct(
  bps: number | null | undefined,
  signed = false,
  decimals = 2
): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return EM_DASH;
  }
  const absPct = Math.abs(bps) / 100;
  const fixed = absPct.toFixed(decimals);
  const isZero = Number(fixed) === 0;
  const sign = isZero ? "" : bps < 0 ? MINUS : signed ? "+" : "";
  return `${sign}${fixed}%`;
}

/**
 * Format binary event probability bps (`5240 -> "52.4%"` or `"52%"`).
 */
export function formatBinaryProbPct(probBps: number | null | undefined, decimals = 1): string {
  if (probBps === null || probBps === undefined || !Number.isFinite(probBps)) {
    return "Syncing";
  }
  const clamped = Math.max(0, Math.min(10_000, probBps));
  return `${(clamped / 100).toFixed(decimals)}%`;
}

/**
 * Honest syncing label for telemetry awaiting sufficient live observations.
 */
export function formatWarmingLabel(obsCount?: number | null, fallback = "Syncing"): string {
  if (obsCount !== null && obsCount !== undefined && Number.isFinite(obsCount) && obsCount > 0) {
    return `Syncing \u00B7 ${Math.floor(obsCount)} obs`;
  }
  return fallback;
}

/**
 * Format honest hourly Perp funding rate derived from cumulative funding deltas.
 * Strictly returns em-dash (`—`) until at least 2 live observations exist (`bps === null`).
 */
export function formatHourlyFunding(bps: number | null | undefined): string {
  if (bps === null || bps === undefined || !Number.isFinite(bps)) {
    return EM_DASH;
  }
  const absPct = Math.abs(bps) / 100;
  const fixed = absPct.toFixed(4);
  const isZero = Number(fixed) === 0;
  const sign = isZero ? "" : bps < 0 ? MINUS : "+";
  return `${sign}${fixed}%/h`;
}

/**
 * Format a fixed-point health ratio from bps into `2.45×` (never displays raw infinity;
 * `>= 99.9×` renders cleanly as `>99×`).
 */
export function formatHealthMultiple(healthBps: bigint | number | null | undefined): string {
  if (healthBps === null || healthBps === undefined) {
    return EM_DASH;
  }
  if (typeof healthBps === "bigint") {
    if (healthBps >= 999_000n) return ">99\u00D7";
    const absFixed = (Number(healthBps < 0n ? -healthBps : healthBps) / 10_000).toFixed(2);
    const isZero = Number(absFixed) === 0;
    if (healthBps < 0n && !isZero) return `${MINUS}${absFixed}\u00D7`;
    return `${absFixed}\u00D7`;
  }
  if (healthBps === Number.POSITIVE_INFINITY) {
    return ">99\u00D7";
  }
  if (!Number.isFinite(healthBps)) {
    return EM_DASH;
  }
  if (healthBps >= 999_000) return ">99\u00D7";
  const multiple = healthBps / 10_000;
  const absFixed = Math.abs(multiple).toFixed(2);
  const isZero = Number(absFixed) === 0;
  if (multiple < 0 && !isZero) return `${MINUS}${absFixed}\u00D7`;
  return `${absFixed}\u00D7`;
}

/**
 * Format countdown until expiry timestamp (seconds). Returns `"Syncing"` when unset.
 */
export function formatTimeUntil(expiryTsS: number, nowS = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(expiryTsS) || expiryTsS <= 0) return "Syncing";
  const rem = Math.max(0, expiryTsS - nowS);
  if (rem === 0) return "Expired";
  const d = Math.floor(rem / 86_400);
  const h = Math.floor((rem % 86_400) / 3_600);
  const m = Math.floor((rem % 3_600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  return `${h}h ${m}m`;
}

/**
 * Format Unix ms timestamp as `HH:MM:SS`. Returns `"Syncing"` for invalid timestamps.
 */
export function formatClockHms(tsMs: number): string {
  if (!Number.isFinite(tsMs) || tsMs <= 0) return "Syncing";
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return "Syncing";
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
}

/**
 * Split a formatted numeral against its previous value for pip-emphasis rendering:
 * unchanged leading characters stay muted (`--ink-2`), changed trailing digits step up (`--ink-1`).
 */
export function splitPipEmphasis(
  value: string,
  prev?: string | null
): { prefix: string; changed: string } {
  if (!prev || prev === value || value === EM_DASH) {
    return { prefix: "", changed: value };
  }
  let idx = 0;
  const maxLen = Math.min(value.length, prev.length);
  while (idx < maxLen && value.charCodeAt(idx) === prev.charCodeAt(idx)) {
    idx += 1;
  }
  if (idx === 0 || idx >= value.length) {
    return { prefix: "", changed: value };
  }
  return {
    prefix: value.slice(0, idx),
    changed: value.slice(idx),
  };
}

export interface PredictQuoteFormatted {
  /** Whole-percent odds for Predict feed cards, e.g. `"48%"` (or `"Warming"`). */
  cardChancePct: string;
  /** One-decimal hero probability readout, e.g. `"48.2%"` (or `"Warming"`). */
  heroChancePct: string;
  /** Actionable Yes ask in cents, e.g. `"48¢"` or `"48.5¢"`. */
  yesAskCents: string;
  /** Actionable No ask in cents, e.g. `"52¢"` or `"51.5¢"`. */
  noAskCents: string;
  /** Exact 2-decimal tick readout in cents for books & quotes, e.g. `"48.20¢"`. */
  exactTickCents: string;
}

function formatPredictAskPair(
  yesAskBps: number,
  noAskBps: number
): { yesAskCents: string; noAskCents: string } {
  const yesClamped = Math.max(0, Math.min(10_000, yesAskBps));
  const noClamped = Math.max(0, Math.min(10_000, noAskBps));
  const yesDistBps = Math.abs(yesClamped - Math.round(yesClamped / 100) * 100);
  const noDistBps = Math.abs(noClamped - Math.round(noClamped / 100) * 100);

  if (yesDistBps <= 15 && noDistBps <= 15) {
    return {
      yesAskCents: `${Math.round(yesClamped / 100)}\u00A2`,
      noAskCents: `${Math.round(noClamped / 100)}\u00A2`,
    };
  }
  return {
    yesAskCents: `${(yesClamped / 100).toFixed(1)}\u00A2`,
    noAskCents: `${(noClamped / 100).toFixed(1)}\u00A2`,
  };
}

/**
 * Canonical Predict quote formatter unifying card odds, hero odds, Yes/No buy cents,
 * and exact 0.01¢ ticks from live bps inputs.
 * Both Yes and No asks always share matching decimal precision (whole cents when both
 * are within 0.15¢ of integer, or 1 decimal place on both sides otherwise).
 */
export function formatPredictQuote(
  midBps: number | null | undefined,
  bestYesAskBps?: number | null,
  bestNoAskBps?: number | null
): PredictQuoteFormatted {
  if (midBps === null || midBps === undefined || !Number.isFinite(midBps) || midBps < 0) {
    return {
      cardChancePct: "Syncing",
      heroChancePct: "Syncing",
      yesAskCents: EM_DASH,
      noAskCents: EM_DASH,
      exactTickCents: EM_DASH,
    };
  }

  const clampedMid = Math.max(0, Math.min(10_000, midBps));
  const yesAsk =
    bestYesAskBps !== null &&
    bestYesAskBps !== undefined &&
    Number.isFinite(bestYesAskBps) &&
    bestYesAskBps > 0 &&
    bestYesAskBps <= 10_000
      ? bestYesAskBps
      : clampedMid;

  const noAsk =
    bestNoAskBps !== null &&
    bestNoAskBps !== undefined &&
    Number.isFinite(bestNoAskBps) &&
    bestNoAskBps > 0 &&
    bestNoAskBps <= 10_000
      ? bestNoAskBps
      : Math.max(0, 10_000 - clampedMid);

  const { yesAskCents, noAskCents } = formatPredictAskPair(yesAsk, noAsk);

  return {
    cardChancePct: `${Math.round(clampedMid / 100)}%`,
    heroChancePct: `${(clampedMid / 100).toFixed(1)}%`,
    yesAskCents,
    noAskCents,
    exactTickCents: `${(clampedMid / 100).toFixed(2)}\u00A2`,
  };
}
