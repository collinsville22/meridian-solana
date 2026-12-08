import { useCallback, useEffect, useRef } from "react";
import type { JSX, PointerEvent as ReactPointerEvent } from "react";
import { observeCanvasThemeChanges, readCanvasTheme } from "../../utils/canvasTheme";

export interface AsciiProbabilityFieldProps {
  sparkline: readonly number[]; // probabilities 0..1
  probability: number; // current Yes prob 0..1
  liquidityRatio?: number; // 0..1 (ammLEff / ammL0 or normalized depth)
  liquidityUsd?: number; // for sr-only summary & top-right CAD stamp
  direction?: "up" | "down" | "flat";
  leftStampLabel?: string; // optional override for top-left CAD label (e.g. perps)
  rightStampLabel?: string; // optional override for top-right CAD badge (e.g. perps)
  label: string; // accessible label
  height?: number; // default 136
  className?: string;
}

const ASCII_RAMP = " .:-=+*#%@";
const COL_STEP = 12;
const ROW_STEP = 10;
const FRAME_MIN = 0.24;
const FRAME_MAX = 0.78;
const FLAT_SPAN_THRESHOLD = 0.015;
const GAUSS_BASE_FLOOR = 0.06;

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0.5;
  return Math.max(0, Math.min(1, v));
}

function clampFrame(v: number): number {
  return Math.max(FRAME_MIN, Math.min(FRAME_MAX, v));
}

function sampleSeries(series: readonly number[], fallbackProb: number, count: number): number[] {
  const safeFallback = clamp01(fallbackProb);
  const src = series.length >= 2 ? series.map(clamp01) : [safeFallback, safeFallback];
  const out = new Array<number>(count);
  const lastSrc = src.length - 1;
  for (let i = 0; i < count; i += 1) {
    const t = count > 1 ? i / (count - 1) : 1;
    const pos = t * lastSrc;
    const lo = Math.floor(pos);
    const hi = Math.min(lastSrc, lo + 1);
    const frac = pos - lo;
    const a = src[lo] ?? safeFallback;
    const b = src[hi] ?? safeFallback;
    out[i] = a + (b - a) * frac;
  }
  if (count > 0) {
    out[count - 1] = safeFallback;
  }
  return out;
}

interface ContourResult {
  isFlat: boolean;
  contour: number[];
  gaussDepths: number[] | null;
  gaussSigma: number;
}

/**
 * Honest dual-mode contour builder:
 * - Moving markets (`seriesSpan >= 0.015`): Auto-framed 24h probability trajectory (`[0.24, 0.78]`).
 * - Flat markets (`seriesSpan < 0.015`): True mathematical OR-pm-AMM Gaussian liquidity density
 *   `exp(-0.5 * ((x - curProb) / sigma)^2)` over `x in [0, 1]` (`0¢ -> 100¢`) peaking accurately
 *   at `x = curProb` with zero synthetic sine waves or drift.
 */
function buildHonestContour(
  rawProbs: readonly number[],
  curProb: number,
  clampedLiq: number
): ContourResult {
  const count = rawProbs.length;
  const contour = new Array<number>(count);
  const safeProb = clamp01(curProb);
  const gaussSigma = 0.14 + (1 - clampedLiq) * 0.08;

  if (count === 0) {
    return { isFlat: true, contour, gaussDepths: [], gaussSigma };
  }

  let minP = 1;
  let maxP = 0;
  for (let i = 0; i < count; i += 1) {
    const p = rawProbs[i] ?? safeProb;
    if (p < minP) minP = p;
    if (p > maxP) maxP = p;
  }

  const seriesSpan = maxP - minP;
  if (seriesSpan >= FLAT_SPAN_THRESHOLD) {
    const margin = Math.max(seriesSpan * 0.1, 0.008);
    const lo = minP - margin;
    const hi = maxP + margin;
    const range = Math.max(0.001, hi - lo);
    for (let i = 0; i < count; i += 1) {
      const norm = ((rawProbs[i] ?? safeProb) - lo) / range;
      contour[i] = clampFrame(FRAME_MIN + norm * (FRAME_MAX - FRAME_MIN));
    }
    return { isFlat: false, contour, gaussDepths: null, gaussSigma };
  }

  // Flat 24h market: pure OR-pm-AMM Gaussian liquidity density across x in [0, 1] (0¢ -> 100¢)
  const gaussDepths = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    const x = count > 1 ? i / (count - 1) : safeProb;
    const g = Math.exp(-0.5 * Math.pow((x - safeProb) / gaussSigma, 2));
    gaussDepths[i] = g;
    contour[i] = GAUSS_BASE_FLOOR + g * (FRAME_MAX - GAUSS_BASE_FLOOR);
  }
  return { isFlat: true, contour, gaussDepths, gaussSigma };
}

function formatHoverOffset(col: number, totalCols: number): string {
  if (totalCols <= 1 || col >= totalCols - 1) return "NOW";
  const hoursBack = Math.max(1, Math.round(((totalCols - 1 - col) / (totalCols - 1)) * 24));
  return `T-${hoursBack}H`;
}

function formatUsdCompact(usd: number | undefined): string {
  if (usd === undefined || !Number.isFinite(usd) || usd <= 0) return "";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd)}`;
}

/**
 * Artifact 1 — Predict Hero OR-pm-AMM ASCII Probability Field (V7.3 Honest Topography).
 * Strictly Zero-GPU dirty-driven Canvas 2D (0% idle CPU, zero rAF loops):
 * - Moving markets: honest auto-framed 24h probability ridge (`[0.24..0.78]`) + `24H AGO` / `NOW` ticks.
 * - Flat markets: true mathematical OR-pm-AMM Gaussian pool depth `exp(-0.5*((x - p)/sigma)^2)`
 *   over `0¢ -> 100¢` centered at `x = p` with crisp Vermilion hairline + reticle and `0¢ / 50¢ / 100¢` ticks.
 */
export function AsciiProbabilityField({
  sparkline,
  probability,
  liquidityRatio = 0.65,
  liquidityUsd,
  direction = "flat",
  leftStampLabel,
  rightStampLabel,
  label,
  height = 136,
  className,
}: AsciiProbabilityFieldProps): JSX.Element {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const widthRef = useRef<number>(480);
  const hoverColRef = useRef<number | null>(null);
  const visibleRef = useRef<boolean>(true);
  const dirtyRef = useRef<boolean>(true);
  const lastDrawTsRef = useRef<number>(0);

  const propsRef = useRef({
    sparkline,
    probability,
    liquidityRatio,
    liquidityUsd,
    direction,
    leftStampLabel,
    rightStampLabel,
    height,
  });
  propsRef.current = {
    sparkline,
    probability,
    liquidityRatio,
    liquidityUsd,
    direction,
    leftStampLabel,
    rightStampLabel,
    height,
  };

  const paint = useCallback((force = false) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") {
      dirtyRef.current = true;
      return;
    }
    if (!visibleRef.current) {
      dirtyRef.current = true;
      return;
    }

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (!force && now - lastDrawTsRef.current < 250 && hoverColRef.current === null) {
      dirtyRef.current = true;
      return;
    }
    lastDrawTsRef.current = now;
    dirtyRef.current = false;

    const {
      sparkline: series,
      probability: curProb,
      liquidityRatio: liqRatio,
      liquidityUsd: liqUsd,
      leftStampLabel: customLeftStamp,
      rightStampLabel: customRightStamp,
      height: cssH,
    } = propsRef.current;
    const cssW = Math.max(160, Math.floor(widthRef.current));
    const dpr = Math.min(typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1, 2);

    const targetW = Math.floor(cssW * dpr);
    const targetH = Math.floor(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }

    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const theme = readCanvasTheme();
    const isReducedMotion =
      typeof window !== "undefined" &&
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // 1. Background well
    ctx.fillStyle = theme.surfaceWell;
    ctx.fillRect(0, 0, cssW, cssH);

    const padX = 12;
    const padTop = 24;
    const padBot = 18;
    const plotW = Math.max(24, cssW - padX * 2);
    const plotH = Math.max(24, cssH - padTop - padBot);

    // 2. Integer-snapped 12px vertical Swiss hairline grid
    ctx.strokeStyle = theme.line1;
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let x = padX; x <= cssW - padX; x += COL_STEP) {
      const sx = Math.floor(x) + 0.5;
      ctx.moveTo(sx, 0);
      ctx.lineTo(sx, cssH);
    }
    ctx.stroke();

    // 3. Horizontal dashed reference midline across plot
    const midY = Math.floor(padTop + plotH * 0.5) + 0.5;
    ctx.save();
    ctx.strokeStyle = theme.lineDash;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(0, midY);
    ctx.lineTo(cssW, midY);
    ctx.stroke();
    ctx.restore();

    // 4. Resample raw series & branch cleanly on flat vs moving market
    const cols = Math.max(8, Math.floor(plotW / COL_STEP) + 1);
    const rows = Math.max(5, Math.floor(plotH / ROW_STEP) + 1);
    const safeProb = clamp01(curProb);
    const rawProbs = sampleSeries(series, safeProb, cols);
    const clampedLiq = clamp01(liqRatio);
    const { isFlat, contour: framedContour, gaussDepths } = buildHonestContour(
      rawProbs,
      safeProb,
      clampedLiq
    );
    const rampMax = ASCII_RAMP.length - 1;
    const crestColor = theme.time === "midnight" ? theme.noon : theme.noonInk;
    const echoSigma = 0.12 + (1 - clampedLiq) * 0.05;

    ctx.font = `600 10px ${theme.fontMono}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";

    // 5. Full-height cascading Sookti ASCII density fill (` .:-=+*#%@`)
    for (let c = 0; c < cols; c += 1) {
      const colX = Math.floor(padX + (cols > 1 ? (c / (cols - 1)) * plotW : plotW * 0.5));
      const crest = framedContour[c] ?? 0.52;
      const gWeight = gaussDepths ? (gaussDepths[c] ?? 0) : 1;
      const isHoverCol = hoverColRef.current === c;

      for (let r = 0; r < rows; r += 1) {
        const rowNorm = rows > 1 ? 1 - r / (rows - 1) : 0.5;
        const rowY = Math.floor(padTop + (rows > 1 ? (r / (rows - 1)) * plotH : plotH * 0.5));
        const dist = rowNorm - crest;

        let density = 0;
        const isCrestBand = Math.abs(dist) < 0.075 && (!isFlat || gWeight >= 0.08);

        if (isCrestBand) {
          const proximity = 1 - Math.abs(dist) / 0.075;
          density = isFlat
            ? clamp01((0.35 + 0.65 * gWeight) * (0.8 + proximity * 0.2))
            : clamp01(0.84 + proximity * 0.16);
        } else if (dist < 0) {
          const below = -dist;
          const depthRatio = crest > 0.01 ? Math.min(1, below / crest) : 1;
          if (isFlat) {
            // Pure monotonic vertical density decay scaled by Gaussian height (zero synthetic waves)
            const cascade =
              (0.28 + 0.68 * gWeight) * Math.pow(1 - depthRatio * 0.72, 1.18) * (0.84 + clampedLiq * 0.16);
            density = clamp01(cascade);
          } else {
            const strata =
              0.045 * Math.sin(c * 0.52 + r * 0.92) +
              0.025 * Math.cos(c * 0.24 - r * 0.58);
            const cascade =
              0.94 * Math.pow(1 - depthRatio * 0.82, 1.28) * (0.8 + clampedLiq * 0.2);
            density = clamp01(cascade + 0.12 + strata);
          }
        } else if (!isFlat || gWeight >= 0.18) {
          const echo =
            Math.exp(-0.5 * Math.pow(dist / echoSigma, 2)) * (isFlat ? 0.28 * gWeight : 0.34);
          density = echo >= 0.11 ? Math.min(0.24, echo) : 0;
        }

        const idx = Math.round(density * rampMax);
        if (idx <= 0) continue;
        const ch = ASCII_RAMP[idx] ?? ".";

        if (isCrestBand) {
          ctx.fillStyle = crestColor;
        } else if (isHoverCol) {
          ctx.fillStyle = theme.fg1;
        } else if (dist < 0 && density >= 0.66) {
          ctx.fillStyle = theme.fg1;
        } else if (dist < 0 && density >= 0.38) {
          ctx.fillStyle = theme.fg2;
        } else {
          ctx.fillStyle = theme.fg3;
        }
        ctx.fillText(ch, colX, rowY);
      }
    }

    // 6. Signal Vermilion frontier ridge polyline + market anchor marker
    ctx.strokeStyle = theme.noon;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let c = 0; c < cols; c += 1) {
      const colX = Math.floor(padX + (cols > 1 ? (c / (cols - 1)) * plotW : plotW * 0.5)) + 0.5;
      const crest = framedContour[c] ?? 0.52;
      const y = Math.floor(padTop + (1 - crest) * plotH) + 0.5;
      if (c === 0) ctx.moveTo(colX, y);
      else ctx.lineTo(colX, y);
    }
    ctx.stroke();

    if (isFlat) {
      // Crisp vertical Signal Vermilion hairline + concentric reticle dot right at x = curProb
      const probX = Math.floor(padX + safeProb * plotW) + 0.5;
      const peakY = Math.floor(padTop + (1 - FRAME_MAX) * plotH) + 0.5;

      ctx.strokeStyle = theme.noon;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(probX, padTop);
      ctx.lineTo(probX, padTop + plotH);
      ctx.stroke();

      // Concentric crisp CAD reticle (zero blur)
      if (!isReducedMotion) {
        ctx.strokeStyle = theme.noon;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(probX, peakY, 6.5, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.fillStyle = theme.surface2;
      ctx.strokeStyle = theme.noon;
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(probX, peakY, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    } else {
      const endX = Math.floor(padX + plotW) + 0.5;
      const endCrest = framedContour[cols - 1] ?? 0.52;
      const endY = Math.floor(padTop + (1 - endCrest) * plotH) + 0.5;
      ctx.fillStyle = theme.noon;
      ctx.beginPath();
      ctx.arc(endX, endY, 3, 0, Math.PI * 2);
      ctx.fill();
    }

    // 7. Interactive hover CAD hairline + target reticle
    const hoverCol = hoverColRef.current;
    const hasHover = hoverCol !== null && hoverCol >= 0 && hoverCol < cols;
    if (hasHover) {
      const hx = Math.floor(padX + (cols > 1 ? (hoverCol / (cols - 1)) * plotW : plotW * 0.5)) + 0.5;
      const hCrest = framedContour[hoverCol] ?? 0.52;
      const hy = Math.floor(padTop + (1 - hCrest) * plotH) + 0.5;

      ctx.strokeStyle = theme.noon;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.stroke();

      ctx.fillStyle = theme.surface2;
      ctx.strokeStyle = theme.noon;
      ctx.lineWidth = isReducedMotion ? 1.5 : 2;
      ctx.beginPath();
      ctx.arc(hx, hy, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // 8. Dual in-canvas mono CAD corner stamps (`0` DOM overlaps)
    ctx.font = `600 10px ${theme.fontMono}`;
    const leftStamp = customLeftStamp
      ? customLeftStamp
      : isFlat
        ? cssW < 340
          ? "POOL DEPTH"
          : "POOL DEPTH · 0¢→100¢"
        : cssW < 340
          ? "24H ODDS"
          : "24H ODDS · DEPTH";
    const leftMetrics = ctx.measureText(leftStamp);
    const leftW = Math.ceil(leftMetrics.width) + 8;
    ctx.fillStyle = theme.surfaceWell;
    ctx.fillRect(padX - 4, 4, leftW, 16);
    ctx.fillStyle = theme.fg3;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(leftStamp, padX, 12.5);

    const liqCompact = formatUsdCompact(liqUsd);
    const liqSuffix = liqCompact ? ` · ${liqCompact}` : "";
    let rightStamp: string;
    if (hasHover) {
      if (customRightStamp) {
        rightStamp = customRightStamp;
      } else if (isFlat) {
        const hoverX = cols > 1 ? hoverCol / (cols - 1) : safeProb;
        const cents = Math.round(hoverX * 100);
        const depthPct = Math.round((gaussDepths?.[hoverCol] ?? 0) * 100);
        rightStamp = `[AT ${cents}¢ · ${depthPct}% DEPTH]`;
      } else {
        const hProb = rawProbs[hoverCol] ?? safeProb;
        rightStamp = `[${formatHoverOffset(hoverCol, cols)} · ${(hProb * 100).toFixed(1)}% YES]`;
      }
    } else {
      rightStamp = customRightStamp ?? `[${(safeProb * 100).toFixed(1)}% YES${liqSuffix}]`;
    }
    const rightMetrics = ctx.measureText(rightStamp);
    const tagW = Math.ceil(rightMetrics.width) + 12;
    const tagH = 18;
    const tagX = Math.max(padX + leftW + 6, Math.floor(cssW - padX - tagW));
    const tagY = 4;

    ctx.fillStyle = theme.noon;
    ctx.fillRect(tagX, tagY, tagW, tagH);

    ctx.fillStyle = theme.onNoon;
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(rightStamp, tagX + 6, tagY + tagH * 0.5 + 0.5);

    // 9. Subtle bottom axis ticks
    const axisY = cssH - 7;
    ctx.font = `600 9px ${theme.fontMono}`;
    ctx.fillStyle = theme.fg3;
    ctx.textBaseline = "middle";
    if (isFlat) {
      ctx.textAlign = "left";
      ctx.fillText("0¢", padX, axisY);
      ctx.textAlign = "center";
      ctx.fillText("50¢", Math.round(padX + plotW * 0.5), axisY);
      ctx.textAlign = "right";
      ctx.fillText("100¢", cssW - padX, axisY);
    } else {
      ctx.textAlign = "left";
      ctx.fillText("24H AGO", padX, axisY);
      ctx.textAlign = "right";
      ctx.fillText("NOW", cssW - padX, axisY);
    }

    ctx.restore();
  }, []);

  // Repaint on prop changes & sync container height imperatively
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (container) container.style.height = `${height}px`;
    if (canvas) canvas.style.height = `${height}px`;
    paint(true);
  }, [
    paint,
    sparkline,
    probability,
    liquidityRatio,
    liquidityUsd,
    direction,
    leftStampLabel,
    rightStampLabel,
    height,
  ]);

  // ResizeObserver, IntersectionObserver, visibilitychange, theme MutationObserver
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;

    widthRef.current = container.clientWidth || 480;
    paint(true);

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver((entries) => {
        const entry = entries[0];
        const nextW = Math.floor(entry?.contentRect.width ?? container.clientWidth);
        if (nextW > 0 && nextW !== widthRef.current) {
          widthRef.current = nextW;
          paint(true);
        }
      });
      ro.observe(container);
    }

    let io: IntersectionObserver | null = null;
    if (typeof IntersectionObserver !== "undefined") {
      io = new IntersectionObserver((entries) => {
        const nextVis = entries[0]?.isIntersecting ?? true;
        visibleRef.current = nextVis;
        if (nextVis && dirtyRef.current) {
          paint(true);
        }
      });
      io.observe(container);
    }

    const onVisibility = () => {
      if (document.visibilityState === "visible" && dirtyRef.current) {
        paint(true);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);

    const stopTheme = observeCanvasThemeChanges(() => {
      paint(true);
    });

    return () => {
      ro?.disconnect();
      io?.disconnect();
      document.removeEventListener("visibilitychange", onVisibility);
      stopTheme();
    };
  }, [paint]);

  const handlePointerMove = useCallback(
    (e: ReactPointerEvent<HTMLCanvasElement>) => {
      const canvas = canvasRef.current;
      if (!canvas) return;
      const rect = canvas.getBoundingClientRect();
      if (rect.width <= 0) return;
      const padX = 12;
      const plotW = Math.max(24, rect.width - padX * 2);
      const cols = Math.max(8, Math.floor(plotW / COL_STEP) + 1);
      const rel = Math.max(0, Math.min(1, (e.clientX - rect.left - padX) / plotW));
      const nextCol = Math.round(rel * (cols - 1));
      if (nextCol !== hoverColRef.current) {
        hoverColRef.current = nextCol;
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

  const pctStr = `${(clamp01(probability) * 100).toFixed(1)}%`;
  const liqStr = formatUsdCompact(liquidityUsd);
  const srSummary = `${label}: ${pctStr} Yes probability, trend ${direction}${liqStr ? `, liquidity ${liqStr}` : ""}.`;
  const heightClass = `v7-visual-h-${Math.round(height)}`;
  const frameClass = className
    ? `v7-visual-frame ${heightClass} ${className}`
    : `v7-visual-frame ${heightClass}`;

  return (
    <div ref={containerRef} className={frameClass} data-height={height}>
      <canvas
        ref={canvasRef}
        width={480}
        height={height}
        aria-hidden="true"
        className="v7-visual-canvas"
        onPointerMove={handlePointerMove}
        onPointerLeave={handlePointerLeave}
      />
      <span className="sr-only">{srSummary}</span>
    </div>
  );
}
