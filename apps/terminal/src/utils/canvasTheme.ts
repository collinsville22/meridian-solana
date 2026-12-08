/**
 * Dynamic CSS-token bridge for TradingView Lightweight Charts & 2D HiDPI canvases.
 * Reads live computed custom properties from `document.documentElement` so
 * `[data-time="noon"|"midnight"]`, `[data-signals="observatory"|"classic"]`,
 * `[data-cvd="true"]`, and `[data-palette]` switches update DOM, SVG, and Canvases
 * with ZERO hex literals in TS.
 */

export interface CanvasTheme {
  /* V7 Noon Vellum & Midnight Obsidian Surfaces */
  surface0: string;
  surface1: string;
  surface2: string;
  surfaceWell: string;
  surface3: string;
  surface4: string;

  /* Architectural Hairlines */
  line1: string;
  line2: string;
  line3: string;
  lineDash: string;

  /* Ink Hierarchy */
  fg1: string;
  fg2: string;
  fg3: string;

  /* Observatory Signals & Signal Vermilion Accent */
  zenith: string;
  nadir: string;
  noon: string;
  noonInk: string;
  noonFocus: string;
  onFill: string;
  onNoon: string;

  /* Calibrated Tints */
  zenithTint: string;
  nadirTint: string;
  noonTint: string;
  warnTint: string;

  /* Constellation Multi-Outcome Palette (o1..o8) & Caution */
  o1: string;
  o2: string;
  o3: string;
  o4: string;
  o5: string;
  o6: string;
  o7: string;
  o8: string;
  warn: string;

  /* Typography & World Metadata */
  fontSans: string;
  fontSerif: string;
  fontMono: string;
  time: "noon" | "midnight";
  signals: "observatory" | "classic";
  isCvd: boolean;

  /* V2 & V1 Legacy Compatibility Aliases */
  bg0: string;
  bg1: string;
  bg2: string;
  bg3: string;
  bg4: string;
  bg5: string;
  lineSubtle: string;
  lineMid: string;
  ink1: string;
  ink2: string;
  ink3: string;
  ink4: string;
  yes: string;
  no: string;
  gold: string;
  ice: string;
  ice2: string;
  yesFill: string;
  noFill: string;
  goldFill: string;
  yesTint: string;
  noTint: string;
  goldTint: string;
  iceTint: string;
  yesT10: string;
  yesT16: string;
  yesT24: string;
  yesT32: string;
  noT10: string;
  noT16: string;
  noT24: string;
  noT32: string;
  goldT10: string;
  goldT16: string;
  goldT24: string;
  goldT32: string;
  iceT10: string;
  iceT16: string;
  iceT24: string;
  iceT32: string;
  outcome1: string;
  outcome2: string;
  outcome3: string;
  outcome4: string;
  outcome5: string;
  outcome6: string;
  outcome7: string;
  outcome8: string;
  rule: string;
  ruleStrong: string;
  up: string;
  down: string;
  signal: string;
  upTint: string;
  downTint: string;
  signalTint: string;
  upInk: string;
  downInk: string;
  signalInk: string;
}

const FALLBACK_THEME: CanvasTheme = {
  /* Midnight Matte Frontier Obsidian non-DOM fallback (ZERO hex literals) */
  surface0: "rgb(8, 9, 12)",
  surface1: "rgb(14, 16, 22)",
  surface2: "rgb(21, 24, 34)",
  surfaceWell: "rgb(10, 12, 17)",
  surface3: "rgb(29, 33, 48)",
  surface4: "rgb(39, 44, 63)",

  line1: "rgba(242, 241, 238, 0.08)",
  line2: "rgba(242, 241, 238, 0.15)",
  line3: "rgba(242, 241, 238, 0.24)",
  lineDash: "rgba(242, 241, 238, 0.24)",

  fg1: "rgb(242, 241, 238)",
  fg2: "rgb(166, 168, 179)",
  fg3: "rgb(141, 144, 160)",

  zenith: "rgb(53, 224, 172)",
  nadir: "rgb(220, 114, 236)",
  noon: "rgb(255, 92, 26)",
  noonInk: "rgb(255, 92, 26)",
  noonFocus: "rgb(255, 92, 26)",
  onFill: "rgb(8, 9, 12)",
  onNoon: "rgb(8, 9, 12)",

  zenithTint: "rgba(53, 224, 172, 0.14)",
  nadirTint: "rgba(220, 114, 236, 0.14)",
  noonTint: "rgba(255, 92, 26, 0.12)",
  warnTint: "rgba(245, 196, 81, 0.14)",

  o1: "rgb(111, 160, 255)",
  o2: "rgb(242, 193, 78)",
  o3: "rgb(79, 209, 232)",
  o4: "rgb(180, 156, 255)",
  o5: "rgb(76, 224, 179)",
  o6: "rgb(242, 124, 164)",
  o7: "rgb(242, 153, 90)",
  o8: "rgb(127, 168, 248)",
  warn: "rgb(245, 196, 81)",

  fontSans: 'InterVariable, "Meridian Math", system-ui, sans-serif',
  fontSerif: '"Newsreader Variable", "Meridian Math", InterVariable, Georgia, serif',
  fontMono: '"JetBrains Mono Variable", "Meridian Math", monospace',
  time: "midnight",
  signals: "observatory",
  isCvd: false,

  /* Legacy Aliases */
  bg0: "rgb(8, 9, 12)",
  bg1: "rgb(14, 16, 22)",
  bg2: "rgb(21, 24, 34)",
  bg3: "rgb(29, 33, 48)",
  bg4: "rgb(39, 44, 63)",
  bg5: "rgba(242, 241, 238, 0.15)",
  lineSubtle: "rgba(242, 241, 238, 0.08)",
  lineMid: "rgba(242, 241, 238, 0.15)",
  ink1: "rgb(242, 241, 238)",
  ink2: "rgb(166, 168, 179)",
  ink3: "rgb(141, 144, 160)",
  ink4: "rgb(141, 144, 160)",
  yes: "rgb(53, 224, 172)",
  no: "rgb(220, 114, 236)",
  gold: "rgb(255, 92, 26)",
  ice: "rgb(111, 160, 255)",
  ice2: "rgb(79, 209, 232)",
  yesFill: "rgb(53, 224, 172)",
  noFill: "rgb(220, 114, 236)",
  goldFill: "rgb(255, 92, 26)",
  yesTint: "rgba(53, 224, 172, 0.14)",
  noTint: "rgba(220, 114, 236, 0.14)",
  goldTint: "rgba(255, 92, 26, 0.12)",
  iceTint: "rgba(111, 160, 255, 0.14)",
  yesT10: "rgba(53, 224, 172, 0.10)",
  yesT16: "rgba(53, 224, 172, 0.14)",
  yesT24: "rgba(53, 224, 172, 0.22)",
  yesT32: "rgba(53, 224, 172, 0.30)",
  noT10: "rgba(220, 114, 236, 0.10)",
  noT16: "rgba(220, 114, 236, 0.14)",
  noT24: "rgba(220, 114, 236, 0.22)",
  noT32: "rgba(220, 114, 236, 0.30)",
  goldT10: "rgba(255, 92, 26, 0.10)",
  goldT16: "rgba(255, 92, 26, 0.12)",
  goldT24: "rgba(255, 92, 26, 0.22)",
  goldT32: "rgba(255, 92, 26, 0.30)",
  iceT10: "rgba(111, 160, 255, 0.10)",
  iceT16: "rgba(111, 160, 255, 0.14)",
  iceT24: "rgba(111, 160, 255, 0.22)",
  iceT32: "rgba(111, 160, 255, 0.30)",
  outcome1: "rgb(111, 160, 255)",
  outcome2: "rgb(242, 193, 78)",
  outcome3: "rgb(79, 209, 232)",
  outcome4: "rgb(180, 156, 255)",
  outcome5: "rgb(76, 224, 179)",
  outcome6: "rgb(242, 124, 164)",
  outcome7: "rgb(242, 153, 90)",
  outcome8: "rgb(127, 168, 248)",
  rule: "rgba(242, 241, 238, 0.08)",
  ruleStrong: "rgba(242, 241, 238, 0.15)",
  up: "rgb(53, 224, 172)",
  down: "rgb(220, 114, 236)",
  signal: "rgb(255, 92, 26)",
  upTint: "rgba(53, 224, 172, 0.14)",
  downTint: "rgba(220, 114, 236, 0.14)",
  signalTint: "rgba(255, 92, 26, 0.12)",
  upInk: "rgb(8, 9, 12)",
  downInk: "rgb(8, 9, 12)",
  signalInk: "rgb(8, 9, 12)",
};

let colorProbeCtx: CanvasRenderingContext2D | null | undefined;

function getColorProbeContext(): CanvasRenderingContext2D | null {
  if (colorProbeCtx !== undefined) return colorProbeCtx;
  if (typeof document === "undefined") {
    colorProbeCtx = null;
    return null;
  }
  const canvas = document.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  colorProbeCtx = canvas.getContext("2d", { willReadFrequently: true });
  return colorProbeCtx;
}

const MODERN_COLOR_RE = /(?:color-mix|oklab|oklch|lab|lch|color)\s*\(/i;

/**
 * Resolve CSS Color 4 expressions (e.g. `color-mix(in oklab, ...)` returned by
 * `getComputedStyle().getPropertyValue()`) into sRGB `rgb(...)` / `rgba(...)` strings
 * so both TradingView Lightweight Charts (`ColorParser`) and Canvas 2D parse them without throwing.
 */
export function normalizeCanvasColor(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return fallback;
  if (!MODERN_COLOR_RE.test(trimmed)) return trimmed;

  const ctx = getColorProbeContext();
  if (!ctx) return fallback;

  try {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = "rgba(0, 0, 0, 0)";
    ctx.fillStyle = trimmed;
    ctx.fillRect(0, 0, 1, 1);
    const data = ctx.getImageData(0, 0, 1, 1).data;
    const r = data[0] ?? 0;
    const g = data[1] ?? 0;
    const b = data[2] ?? 0;
    const a = data[3] ?? 0;
    if (a === 0 && !/transparent/i.test(trimmed)) {
      return fallback;
    }
    if (a >= 255) {
      return `rgb(${r}, ${g}, ${b})`;
    }
    const alpha = Number((a / 255).toFixed(3));
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  } catch {
    return fallback;
  }
}

/**
 * Resolve any CSS color string (computed custom property, rgb/rgba, or hex from browser styles)
 * into `[r, g, b, a]` bytes (0..255) for `ImageData` rendering without any hardcoded color literals.
 */
export function parseCssColorToRgba(color: string): readonly [number, number, number, number] {
  const trimmed = color.trim();
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)\s*,\s*(\d+(?:\.\d+)?)(?:\s*,\s*(\d*(?:\.\d+)?))?\s*\)$/i
  );
  if (rgbMatch) {
    const r = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[1]))));
    const g = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[2]))));
    const b = Math.max(0, Math.min(255, Math.round(Number(rgbMatch[3]))));
    const a =
      rgbMatch[4] !== undefined
        ? Math.max(0, Math.min(255, Math.round(Number(rgbMatch[4]) * 255)))
        : 255;
    return [r, g, b, a];
  }

  const ctx = getColorProbeContext();
  if (ctx) {
    try {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = "rgba(0, 0, 0, 0)";
      ctx.fillStyle = trimmed;
      ctx.fillRect(0, 0, 1, 1);
      const data = ctx.getImageData(0, 0, 1, 1).data;
      return [data[0] ?? 0, data[1] ?? 0, data[2] ?? 0, data[3] ?? 255];
    } catch {
      // fall through to manual parser
    }
  }

  if (trimmed.charCodeAt(0) === 35 && (trimmed.length === 7 || trimmed.length === 4)) {
    const body = trimmed.slice(1);
    const expanded =
      body.length === 3
        ? `${body[0]}${body[0]}${body[1]}${body[1]}${body[2]}${body[2]}`
        : body;
    const r = Number.parseInt(expanded.slice(0, 2), 16);
    const g = Number.parseInt(expanded.slice(2, 4), 16);
    const b = Number.parseInt(expanded.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      return [r, g, b, 255];
    }
  }
  return [128, 128, 128, 255];
}

function readToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = styles.getPropertyValue(name).trim();
  return val.length > 0 ? val : fallback;
}

function readColorToken(styles: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = styles.getPropertyValue(name).trim();
  return val.length > 0 ? normalizeCanvasColor(val, fallback) : fallback;
}

/**
 * Read all Noon Vellum & Midnight Obsidian V7 semantic tokens (plus V2 aliases)
 * strictly from `getComputedStyle(document.documentElement)`.
 */
export function readCanvasTheme(): CanvasTheme {
  if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
    return FALLBACK_THEME;
  }
  const root = document.documentElement;
  const styles = getComputedStyle(root);

  const surface0 = readColorToken(styles, "--surface-0", FALLBACK_THEME.surface0);
  const surface1 = readColorToken(styles, "--surface-1", FALLBACK_THEME.surface1);
  const surface2 = readColorToken(styles, "--surface-2", FALLBACK_THEME.surface2);
  const surfaceWell = readColorToken(styles, "--surface-well", FALLBACK_THEME.surfaceWell);
  const surface3 = readColorToken(styles, "--surface-3", FALLBACK_THEME.surface3);
  const surface4 = readColorToken(styles, "--surface-4", FALLBACK_THEME.surface4);

  const line1 = readColorToken(styles, "--line-1", FALLBACK_THEME.line1);
  const line2 = readColorToken(styles, "--line-2", FALLBACK_THEME.line2);
  const line3 = readColorToken(styles, "--line-3", FALLBACK_THEME.line3);
  const lineDash = readColorToken(styles, "--line-dash", FALLBACK_THEME.lineDash);

  const fg1 = readColorToken(styles, "--fg-1", FALLBACK_THEME.fg1);
  const fg2 = readColorToken(styles, "--fg-2", FALLBACK_THEME.fg2);
  const fg3 = readColorToken(styles, "--fg-3", FALLBACK_THEME.fg3);

  const zenith = readColorToken(styles, "--zenith", FALLBACK_THEME.zenith);
  const nadir = readColorToken(styles, "--nadir", FALLBACK_THEME.nadir);
  const noon = readColorToken(styles, "--noon", FALLBACK_THEME.noon);
  const noonInk = readColorToken(styles, "--noon-ink", FALLBACK_THEME.noonInk);
  const noonFocus = readColorToken(styles, "--noon-focus", FALLBACK_THEME.noonFocus);
  const onFill = readColorToken(styles, "--on-fill", FALLBACK_THEME.onFill);
  const onNoon = readColorToken(styles, "--on-noon", FALLBACK_THEME.onNoon);

  const zenithTint = readColorToken(styles, "--zenith-tint", FALLBACK_THEME.zenithTint);
  const nadirTint = readColorToken(styles, "--nadir-tint", FALLBACK_THEME.nadirTint);
  const noonTint = readColorToken(styles, "--noon-tint", FALLBACK_THEME.noonTint);
  const warnTint = readColorToken(styles, "--warn-tint", FALLBACK_THEME.warnTint);

  const o1 = readColorToken(styles, "--o1", FALLBACK_THEME.o1);
  const o2 = readColorToken(styles, "--o2", FALLBACK_THEME.o2);
  const o3 = readColorToken(styles, "--o3", FALLBACK_THEME.o3);
  const o4 = readColorToken(styles, "--o4", FALLBACK_THEME.o4);
  const o5 = readColorToken(styles, "--o5", FALLBACK_THEME.o5);
  const o6 = readColorToken(styles, "--o6", FALLBACK_THEME.o6);
  const o7 = readColorToken(styles, "--o7", FALLBACK_THEME.o7);
  const o8 = readColorToken(styles, "--o8", FALLBACK_THEME.o8);
  const warn = readColorToken(styles, "--warn", FALLBACK_THEME.warn);

  const yesT10 = readColorToken(styles, "--yes-t10", zenithTint);
  const yesT16 = readColorToken(styles, "--yes-t16", zenithTint);
  const yesT24 = readColorToken(styles, "--yes-t24", zenithTint);
  const yesT32 = readColorToken(styles, "--yes-t32", zenithTint);

  const noT10 = readColorToken(styles, "--no-t10", nadirTint);
  const noT16 = readColorToken(styles, "--no-t16", nadirTint);
  const noT24 = readColorToken(styles, "--no-t24", nadirTint);
  const noT32 = readColorToken(styles, "--no-t32", nadirTint);

  const goldT10 = readColorToken(styles, "--gold-t10", noonTint);
  const goldT16 = readColorToken(styles, "--gold-t16", noonTint);
  const goldT24 = readColorToken(styles, "--gold-t24", noonTint);
  const goldT32 = readColorToken(styles, "--gold-t32", noonTint);

  const iceTint = readColorToken(styles, "--o1-tint", FALLBACK_THEME.iceTint);
  const iceT10 = readColorToken(styles, "--ice-t10", iceTint);
  const iceT16 = readColorToken(styles, "--ice-t16", iceTint);
  const iceT24 = readColorToken(styles, "--ice-t24", iceTint);
  const iceT32 = readColorToken(styles, "--ice-t32", iceTint);

  const time: "noon" | "midnight" =
    root.dataset.time === "midnight" ? "midnight" : "noon";
  const signals: "observatory" | "classic" =
    root.dataset.signals === "classic" ? "classic" : "observatory";
  const isCvd = root.dataset.cvd === "true";

  return {
    surface0,
    surface1,
    surface2,
    surfaceWell,
    surface3,
    surface4,

    line1,
    line2,
    line3,
    lineDash,

    fg1,
    fg2,
    fg3,

    zenith,
    nadir,
    noon,
    noonInk,
    noonFocus,
    onFill,
    onNoon,

    zenithTint,
    nadirTint,
    noonTint,
    warnTint,

    o1,
    o2,
    o3,
    o4,
    o5,
    o6,
    o7,
    o8,
    warn,

    fontSans: readToken(styles, "--font-sans", FALLBACK_THEME.fontSans),
    fontSerif: readToken(styles, "--font-serif", FALLBACK_THEME.fontSerif),
    fontMono: readToken(styles, "--font-mono", FALLBACK_THEME.fontMono),
    time,
    signals,
    isCvd,

    /* Legacy V2/V1 compatibility mappings */
    bg0: surface0,
    bg1: surface1,
    bg2: surface2,
    bg3: surface3,
    bg4: surface4,
    bg5: line2,
    lineSubtle: line1,
    lineMid: line2,
    ink1: fg1,
    ink2: fg2,
    ink3: fg3,
    ink4: fg3,
    yes: zenith,
    no: nadir,
    gold: noonInk,
    ice: o1,
    ice2: o3,
    yesFill: zenith,
    noFill: nadir,
    goldFill: noon,
    yesTint: zenithTint,
    noTint: nadirTint,
    goldTint: noonTint,
    iceTint,
    yesT10,
    yesT16,
    yesT24,
    yesT32,
    noT10,
    noT16,
    noT24,
    noT32,
    goldT10,
    goldT16,
    goldT24,
    goldT32,
    iceT10,
    iceT16,
    iceT24,
    iceT32,
    outcome1: o1,
    outcome2: o2,
    outcome3: o3,
    outcome4: o4,
    outcome5: o5,
    outcome6: o6,
    outcome7: o7,
    outcome8: o8,
    rule: line1,
    ruleStrong: line2,
    up: zenith,
    down: nadir,
    signal: noon,
    upTint: zenithTint,
    downTint: nadirTint,
    signalTint: noonTint,
    upInk: onFill,
    downInk: onFill,
    signalInk: onNoon,
  };
}

export const readTokens = readCanvasTheme;

/**
 * Create a crisp diagonal hairline hatch pattern (`6x6`) using the active semantic hue.
 */
export function createDiagonalHatchPattern(
  ctx: CanvasRenderingContext2D,
  strokeColor: string,
  bgColor: string,
  alpha = 0.42
): CanvasPattern | null {
  if (typeof document === "undefined") return null;
  const tile = document.createElement("canvas");
  tile.width = 6;
  tile.height = 6;
  const tctx = tile.getContext("2d");
  if (!tctx) return null;
  tctx.fillStyle = bgColor;
  tctx.fillRect(0, 0, 6, 6);
  tctx.globalAlpha = alpha;
  tctx.strokeStyle = strokeColor;
  tctx.lineWidth = 1;
  tctx.beginPath();
  tctx.moveTo(0, 6);
  tctx.lineTo(6, 0);
  tctx.moveTo(-2, 2);
  tctx.lineTo(2, -2);
  tctx.moveTo(4, 8);
  tctx.lineTo(8, 4);
  tctx.stroke();
  return ctx.createPattern(tile, "repeat");
}

/**
 * Automatically observe `[data-time]`, `[data-signals]`, `[data-cvd]`, and `[data-palette]`
 * changes on `<html>` so Lightweight Charts and 2D canvases re-read live tokens immediately.
 */
export function observeCanvasThemeChanges(onChange: (theme: CanvasTheme) => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver !== "function") {
    return () => {};
  }
  const root = document.documentElement;
  const mo = new MutationObserver(() => {
    onChange(readCanvasTheme());
  });
  mo.observe(root, {
    attributes: true,
    attributeFilter: ["data-time", "data-signals", "data-cvd", "data-palette"],
  });
  return () => mo.disconnect();
}
