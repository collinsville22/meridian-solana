import { useCallback, useEffect, useRef, useState } from "react";
import type { JSX, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { normalizeCanvasColor, parseCssColorToRgba } from "../../utils/canvasTheme";

export interface FrontierOrbitNode {
  readonly id: string;
  readonly code: string;
  readonly value: string;
  readonly sub: string;
  readonly route: string;
  readonly marketId?: number;
  readonly tone: "o1" | "o2" | "o3" | "zenith" | "noon";
}

export interface FrontierOrbitCanvasProps {
  readonly featuredLabel: string;
  readonly featuredProb: number; // 0..1
  readonly featuredSeries: readonly number[];
  readonly simplexProbs: readonly number[];
  readonly nodes: readonly FrontierOrbitNode[];
  readonly liveSlot: number | null;
  readonly onNavigate: (route: string, marketId?: number) => void;
  readonly className?: string;
}

interface ScopedFieldPalette {
  surfaceWell: string;
  surface2: string;
  line1: string;
  line2: string;
  lineDash: string;
  fg1: string;
  fg2: string;
  fg3: string;
  zenith: string;
  noon: string;
  onNoon: string;
  fontMono: string;
}

const FALLBACK_PALETTE: ScopedFieldPalette = {
  surfaceWell: "rgb(20, 21, 25)",
  surface2: "rgb(32, 34, 40)",
  line1: "rgb(38, 40, 47)",
  line2: "rgb(53, 56, 66)",
  lineDash: "rgb(53, 56, 66)",
  fg1: "rgb(244, 245, 247)",
  fg2: "rgb(164, 167, 179)",
  fg3: "rgb(111, 115, 130)",
  zenith: "rgb(46, 229, 157)",
  noon: "rgb(255, 69, 34)",
  onNoon: "rgb(255, 255, 255)",
  fontMono: '"JetBrains Mono Variable", "Meridian Math", monospace',
};

const ASCII_RAMP = " .:-=+*#%@";
const COL_STEP = 12;
const ROW_STEP = 10;

function readScopedPalette(el: HTMLElement | null): ScopedFieldPalette {
  if (!el || typeof getComputedStyle !== "function") return FALLBACK_PALETTE;
  const s = getComputedStyle(el);
  const c = (name: string, fb: string) => {
    const raw = s.getPropertyValue(name).trim();
    return raw.length > 0 ? normalizeCanvasColor(raw, fb) : fb;
  };
  const rawMono = s.getPropertyValue("--font-mono").trim();
  return {
    surfaceWell: c("--surface-well", FALLBACK_PALETTE.surfaceWell),
    surface2: c("--surface-2", FALLBACK_PALETTE.surface2),
    line1: c("--line-1", FALLBACK_PALETTE.line1),
    line2: c("--line-2", FALLBACK_PALETTE.line2),
    lineDash: c("--line-dash", FALLBACK_PALETTE.lineDash),
    fg1: c("--fg-1", FALLBACK_PALETTE.fg1),
    fg2: c("--fg-2", FALLBACK_PALETTE.fg2),
    fg3: c("--fg-3", FALLBACK_PALETTE.fg3),
    zenith: c("--zenith", FALLBACK_PALETTE.zenith),
    noon: c("--noon", FALLBACK_PALETTE.noon),
    onNoon: c("--on-noon", FALLBACK_PALETTE.onNoon),
    fontMono: rawMono.length > 0 ? rawMono : FALLBACK_PALETTE.fontMono,
  };
}

function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
}

function withAlpha(color: string, alpha: number): string {
  const [r, g, b] = parseCssColorToRgba(color);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function buildAsciiDepthContour(
  series: readonly number[],
  featuredProb: number,
  simplexProbs: readonly number[],
  cols: number
): { heights: number[]; rawProbs: number[]; isDensityMode: boolean } {
  const heights = new Array<number>(cols);
  const rawProbs = new Array<number>(cols);
  if (cols <= 0) return { heights, rawProbs, isDensityMode: true };

  const safeP = clamp01(featuredProb);
  const validSeries = series.filter((v) => Number.isFinite(v)).map(clamp01);

  let minP = 1;
  let maxP = 0;
  for (const v of validSeries) {
    if (v < minP) minP = v;
    if (v > maxP) maxP = v;
  }
  const hasRealSeries = validSeries.length >= 2 && maxP - minP >= 0.015;

  if (hasRealSeries) {
    const span = Math.max(0.015, maxP - minP);
    const lastIdx = validSeries.length - 1;
    for (let i = 0; i < cols; i += 1) {
      const t = cols > 1 ? i / (cols - 1) : 1;
      const pos = t * lastIdx;
      const lo = Math.floor(pos);
      const hi = Math.min(lastIdx, lo + 1);
      const frac = pos - lo;
      const p = (validSeries[lo] ?? safeP) * (1 - frac) + (validSeries[hi] ?? safeP) * frac;
      rawProbs[i] = p;
      const norm = (p - minP) / span;
      heights[i] = 0.2 + norm * 0.62;
    }
    rawProbs[cols - 1] = safeP;
    return { heights, rawProbs, isDensityMode: false };
  }

  // Exact V7 OR-pm-AMM Gaussian liquidity density curve peaking at x = safeP
  const buckets = simplexProbs.length >= 2 ? simplexProbs.map(clamp01) : [0.33, 0.34, 0.33];
  const bucketMax = Math.max(0.05, ...buckets);
  for (let i = 0; i < cols; i += 1) {
    const x = cols > 1 ? i / (cols - 1) : safeP;
    const gauss = Math.exp(-0.5 * Math.pow((x - safeP) / 0.165, 2));
    const bIdx = Math.min(buckets.length - 1, Math.floor(x * buckets.length));
    const bucketWeight = (buckets[bIdx] ?? 0.33) / bucketMax;
    const combined = gauss * 0.88 + bucketWeight * 0.12;
    rawProbs[i] = x;
    heights[i] = Math.max(0.08, Math.min(0.84, 0.08 + combined * 0.76));
  }
  return { heights, rawProbs, isDensityMode: true };
}

/**
 * MERIDIAN V8.1 Hero Signature Instrument — 100% Design-System-Native to `/predict` AsciiProbabilityField.
 * Zero-GPU Canvas 2D, 0% idle CPU, dirty-driven repaints only, 0 hex literals.
 * Renders the authentic V7 Swiss 12px column hairlines, calibrated ASCII depth ramp ( .:-=+*#%@),
 * 2px Signal Vermilion OR-pm-AMM contour, solid Vermilion CAD stamp, and 5 non-truncating station tabs.
 */
export function FrontierOrbitCanvas({
  featuredLabel,
  featuredProb,
  featuredSeries,
  simplexProbs,
  nodes,
  liveSlot,
  onNavigate,
  className,
}: FrontierOrbitCanvasProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const hoverColRef = useRef<number | null>(null);
  const visibleRef = useRef<boolean>(true);
  const dirtyRef = useRef<boolean>(true);
  const lastDrawTsRef = useRef<number>(0);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);

  const propsRef = useRef({
    featuredLabel,
    featuredProb,
    featuredSeries,
    simplexProbs,
    nodes,
    liveSlot,
    focusedNodeId,
  });
  propsRef.current = {
    featuredLabel,
    featuredProb,
    featuredSeries,
    simplexProbs,
    nodes,
    liveSlot,
    focusedNodeId,
  };

  const paint = useCallback((immediate = false) => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      dirtyRef.current = true;
      return;
    }
    if (!visibleRef.current) {
      dirtyRef.current = true;
      return;
    }

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!immediate && now - lastDrawTsRef.current < 250) {
      dirtyRef.current = true;
      return;
    }
    lastDrawTsRef.current = now;
    dirtyRef.current = false;

    const cssW = Math.max(280, Math.round(container.clientWidth || 540));
    const cssH = Math.max(210, Math.round(canvas.clientHeight || 236));
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);
    const targetW = Math.floor(cssW * dpr);
    const targetH = Math.floor(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const palette = readScopedPalette(container);
    const {
      featuredLabel: featLbl,
      featuredProb: featProb,
      featuredSeries: featSeries,
      simplexProbs: simProbs,
      nodes: nodeList,
      focusedNodeId: focId,
    } = propsRef.current;

    const safeProb = clamp01(featProb);
    const activeNode = focId ? nodeList.find((n) => n.id === focId) : undefined;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Calm Tactile Obsidian / Gallery Stone contour shader backdrop
    ctx.fillStyle = palette.surfaceWell;
    ctx.fillRect(0, 0, cssW, cssH);

    const isReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const grad = ctx.createRadialGradient(
      cssW * 0.72,
      cssH * 0.28,
      8,
      cssW * 0.52,
      cssH * 0.56,
      Math.max(cssW, cssH) * 0.85
    );
    grad.addColorStop(0, withAlpha(palette.zenith, 0.08));
    grad.addColorStop(0.55, withAlpha(palette.noon, 0.04));
    grad.addColorStop(1, withAlpha(palette.surfaceWell, 0));
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, cssW, cssH);

    // Subtle topographic contour isolines (static crisp frame under reduced motion)
    ctx.save();
    ctx.strokeStyle = withAlpha(palette.line2, 0.42);
    ctx.lineWidth = 1;
    const contourLevels = isReducedMotion ? 3 : 5;
    for (let ring = 1; ring <= contourLevels; ring += 1) {
      const yOffset = (ring / (contourLevels + 1)) * (cssH - 44) + 22;
      ctx.beginPath();
      for (let x = 0; x <= cssW; x += 16) {
        const wave = Math.sin((x / Math.max(1, cssW)) * Math.PI * 2 + ring * 0.85) * 6;
        const y = yOffset + wave;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
    ctx.restore();

    // 2. Signature V7 12px vertical Swiss hairline columns (exact `/predict` AsciiProbabilityField DNA)
    const padX = 12;
    const plotTop = 30;
    const plotBot = cssH - 22;
    const plotH = Math.max(60, plotBot - plotTop);
    const plotW = Math.max(40, cssW - padX * 2);
    const cols = Math.max(16, Math.floor(plotW / COL_STEP));
    const colStep = cols > 1 ? plotW / (cols - 1) : plotW;

    ctx.strokeStyle = withAlpha(palette.line1, 0.85);
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let c = 0; c < cols; c += 1) {
      const sx = Math.floor(padX + c * colStep) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, cssH);
    }
    ctx.stroke();

    // Subtle 50% dashed reference horizon
    const midY = Math.round(plotTop + plotH * 0.5) + 0.5;
    ctx.save();
    ctx.strokeStyle = withAlpha(palette.lineDash, 0.7);
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(padX, midY);
    ctx.lineTo(cssW - padX, midY);
    ctx.stroke();
    ctx.restore();

    // 3. Calibrated ASCII density field ( .:-=+*#%@) under the live contour
    const { heights, rawProbs, isDensityMode } = buildAsciiDepthContour(
      featSeries,
      safeProb,
      simProbs,
      cols
    );

    const ridgePts: Array<{ x: number; y: number }> = [];
    ctx.font = `500 9.5px ${palette.fontMono}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    const peakCol = isDensityMode
      ? Math.min(cols - 1, Math.max(0, Math.round(safeProb * (cols - 1))))
      : cols - 1;

    for (let c = 0; c < cols; c += 1) {
      const hFrac = heights[c] ?? 0.3;
      const x = Math.round(padX + c * colStep);
      const ridgeY = Math.round(plotBot - hFrac * plotH);
      ridgePts.push({ x, y: ridgeY });

      const isHovCol = hoverColRef.current === c;
      const isNearPeak = Math.abs(c - peakCol) <= 2;

      for (let y = plotBot - 4; y >= ridgeY + 2; y -= ROW_STEP) {
        const rel = 1 - (y - ridgeY) / Math.max(1, plotBot - ridgeY);
        const charIdx = Math.max(
          1,
          Math.min(ASCII_RAMP.length - 1, Math.floor(rel * (ASCII_RAMP.length - 1)))
        );
        const glyph = ASCII_RAMP[charIdx] ?? ":";
        ctx.fillStyle = isHovCol
          ? palette.noon
          : rel > 0.78 && isNearPeak
            ? palette.noon
            : rel > 0.55
              ? palette.fg2
              : withAlpha(palette.fg3, 0.72);
        ctx.fillText(glyph, x, y);
      }
    }

    // 4. Crisp 2px Signal Vermilion OR-pm-AMM frontier curve
    if (ridgePts.length >= 2) {
      ctx.save();
      ctx.strokeStyle = palette.noon;
      ctx.lineWidth = 2;
      ctx.lineJoin = "round";
      ctx.beginPath();
      ctx.moveTo(ridgePts[0]!.x, ridgePts[0]!.y);
      for (let i = 1; i < ridgePts.length; i += 1) {
        ctx.lineTo(ridgePts[i]!.x, ridgePts[i]!.y);
      }
      ctx.stroke();

      // Active cursor or peak calibration vertical rule + pip
      const focusCol = hoverColRef.current !== null ? hoverColRef.current : peakCol;
      const pt = ridgePts[focusCol]!;
      ctx.strokeStyle = withAlpha(palette.noon, 0.85);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pt.x + 0.5, plotTop);
      ctx.lineTo(pt.x + 0.5, plotBot);
      ctx.stroke();

      ctx.fillStyle = palette.surface2;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = palette.noon;
      ctx.lineWidth = 2;
      ctx.stroke();
      ctx.restore();
    }

    // 5. Top-left & Top-right V7 CAD stamps (plain English for every crypto trader)
    ctx.font = `600 10px ${palette.fontMono}`;
    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.fillStyle = palette.fg3;
    ctx.fillText(isDensityMode ? "LIQUIDITY DEPTH · 0¢→100¢" : "24H ODDS HISTORY", 12, 10);

    let stampText = `[${(safeProb * 100).toFixed(1)}% YES · ${featLbl}]`;
    if (activeNode) {
      stampText = `[${activeNode.code} · ${activeNode.value} · OPEN →]`;
    } else if (hoverColRef.current !== null) {
      const c = hoverColRef.current;
      const pVal = (rawProbs[c] ?? safeProb) * 100;
      const dVal = Math.round((heights[c] ?? 0.5) * 100);
      stampText = isDensityMode
        ? `[AT ${Math.round(pVal)}¢ · ${dVal}% DEPTH]`
        : `[YES ${pVal.toFixed(1)}% · LIVE]`;
    }

    const stampW = Math.ceil(ctx.measureText(stampText).width) + 12;
    const stampX = Math.max(12, cssW - stampW - 10);
    ctx.fillStyle = palette.noon;
    ctx.fillRect(stampX, 7, stampW, 18);
    ctx.fillStyle = palette.onNoon;
    ctx.textAlign = "right";
    ctx.fillText(stampText, cssW - 16, 11);

    // 6. Bottom calibration axis
    ctx.fillStyle = palette.fg3;
    ctx.font = `500 9px ${palette.fontMono}`;
    ctx.textBaseline = "bottom";
    ctx.textAlign = "left";
    ctx.fillText(isDensityMode ? "0¢" : "24H AGO", 12, cssH - 6);
    ctx.textAlign = "center";
    ctx.fillText(isDensityMode ? "50¢" : "LIVE ODDS", Math.round(cssW * 0.5), cssH - 6);
    ctx.textAlign = "right";
    ctx.fillText(isDensityMode ? "100¢" : "NOW", cssW - 12, cssH - 6);

    ctx.restore();
  }, []);

  useEffect(() => {
    paint(false);
  }, [paint, featuredLabel, featuredProb, featuredSeries, simplexProbs, nodes, liveSlot]);

  useEffect(() => {
    paint(true);
  }, [paint, focusedNodeId]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    paint(true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => paint(true));
      ro.observe(container);
    }

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver((entries) => {
        const vis = entries[0]?.isIntersecting ?? true;
        visibleRef.current = vis;
        if (vis && dirtyRef.current) paint(true);
      });
      io.observe(container);
    }

    const onVis = () => {
      if (document.visibilityState === "visible" && dirtyRef.current) paint(true);
    };
    document.addEventListener("visibilitychange", onVis);

    let mo: MutationObserver | null = null;
    if (typeof MutationObserver !== "undefined" && typeof document !== "undefined") {
      mo = new MutationObserver(() => paint(true));
      mo.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-time", "data-signals", "data-cvd", "data-palette"],
      });
    }

    return () => {
      ro?.disconnect();
      io?.disconnect();
      mo?.disconnect();
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [paint]);

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const padX = 12;
      const plotW = Math.max(40, rect.width - padX * 2);
      const cols = Math.max(16, Math.floor(plotW / COL_STEP));
      const mx = e.clientX - rect.left;
      const colIdx = Math.max(0, Math.min(cols - 1, Math.round(((mx - padX) / plotW) * (cols - 1))));
      if (hoverColRef.current !== colIdx) {
        hoverColRef.current = colIdx;
        paint(true);
      }
    },
    [paint]
  );

  const handlePointerLeave = useCallback(() => {
    if (hoverColRef.current !== null) {
      hoverColRef.current = null;
      paint(true);
    }
  }, [paint]);

  const handleClick = useCallback(
    (_e: ReactMouseEvent<HTMLCanvasElement>) => {
      const target = nodes[2] ?? nodes[0];
      if (target) onNavigate(target.route, target.marketId);
    },
    [nodes, onNavigate]
  );

  return (
    <div ref={containerRef} className={className ? `landing-orbit-shell ${className}` : "landing-orbit-shell"}>
      <div className="landing-orbit-frame">
        <canvas
          ref={canvasRef}
          className="landing-orbit-canvas is-clickable"
          role="img"
          aria-label={`Live liquidity depth curve for ${featuredLabel} at ${(clamp01(featuredProb) * 100).toFixed(1)}% Yes odds`}
          onPointerMove={handlePointerMove}
          onPointerLeave={handlePointerLeave}
          onClick={handleClick}
        />
      </div>
      <div className="landing-orbit-strip" role="group" aria-label="Live Devnet markets">
        {nodes.map((node) => (
          <button
            key={node.id}
            type="button"
            className={`landing-orbit-btn${focusedNodeId === node.id ? " is-active" : ""}`}
            onMouseEnter={() => setFocusedNodeId(node.id)}
            onMouseLeave={() => setFocusedNodeId((cur) => (cur === node.id ? null : cur))}
            onFocus={() => setFocusedNodeId(node.id)}
            onBlur={() => setFocusedNodeId((cur) => (cur === node.id ? null : cur))}
            onClick={() => onNavigate(node.route, node.marketId)}
          >
            <span className="landing-orbit-btn-head">
              <span className={`landing-orbit-dot tone-dot-${node.tone}`} aria-hidden="true" />
              <span className="landing-orbit-code mono">{node.code}</span>
            </span>
            <span className="landing-orbit-val num">{node.value}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
