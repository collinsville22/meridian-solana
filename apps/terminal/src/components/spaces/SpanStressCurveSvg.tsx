import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import type { SpanGroupTelemetryDto } from "@meridian/sdk/api-types";
import { MINUS, formatUsd } from "../../utils/numFormat";
import "../../styles/spaces.css";

export const SPAN_NODE_LABELS = [
  `${MINUS}Max`,
  `${MINUS}Half`,
  "Now",
  "+Half",
  "+Max",
  `Target 1${MINUS}`,
  "Target 1+",
  `Target 2${MINUS}`,
  "Target 2+",
] as const;

export interface CrossMarginPreviewCurveInput {
  readonly separateUsd: number;
  readonly togetherUsd: number;
  readonly savedUsd?: number;
  readonly legALabel?: string;
  readonly legBLabel?: string;
  readonly spotUsd?: number;
  readonly stressRadiusBps?: number;
}

/**
 * Synthesizes a 9-node SPAN cross-margin preview curve (5 continuous spot moves + 4 event-target
 * discontinuities) from real separate/together margin estimates so any surface without an open
 * position in a group renders the exact interactive Portfolio Risk Simulator curve.
 */
export function buildCrossMarginPreviewNodes(
  input: CrossMarginPreviewCurveInput
): SpanStressNodePoint[] {
  const safeTogether = Number.isFinite(input.togetherUsd) && input.togetherUsd > 0 ? input.togetherUsd : 280;
  const rawSeparate =
    Number.isFinite(input.separateUsd) && input.separateUsd >= safeTogether
      ? input.separateUsd
      : safeTogether + Math.max(0, input.savedUsd ?? safeTogether * 0.35);
  const safeSaved = Math.max(0, input.savedUsd ?? rawSeparate - safeTogether);
  const scaleUsd = Math.max(safeTogether, 100);
  const deltaUsd = Math.max(safeSaved, safeTogether * 0.12);

  // Perp + Binary hedge payoff weights across the 9 SPAN scenarios
  const legAWeights = [0.24, 0.16, 0.04, -0.34, -0.52, 0.18, -0.44, 0.14, 0.08];
  const legBWeights = [-0.08, -0.04, 0.02, 0.22, 0.44, -0.04, 0.28, 0.04, 0.06];
  const sepPenaltyWeights = [0.55, 0.48, 0.32, 0.72, 0.85, 0.62, 1.0, 0.58, 0.52];
  const radiusFrac = (input.stressRadiusBps ?? 2000) / 10_000;
  const spotMults = [
    1 - radiusFrac,
    1 - radiusFrac * 0.5,
    1,
    1 + radiusFrac * 0.5,
    1 + radiusFrac,
    1 + radiusFrac * 0.24,
    1 + radiusFrac * 0.26,
    1 + radiusFrac * 0.62,
    1 + radiusFrac * 0.64,
  ];
  const legA = input.legALabel ?? "Perp Leg";
  const legB = input.legBLabel ?? "Event Hedge";
  const baseSpotUsd = Number.isFinite(input.spotUsd) && (input.spotUsd ?? 0) > 0 ? input.spotUsd! : 0;

  return SPAN_NODE_LABELS.map((label, index) => {
    const legAPnlMicro = BigInt(Math.round(scaleUsd * legAWeights[index]! * 1_000_000));
    const legBPnlMicro = BigInt(Math.round(scaleUsd * legBWeights[index]! * 1_000_000));
    const combinedMicro = legAPnlMicro + legBPnlMicro;
    const penaltyMicro = BigInt(Math.round(deltaUsd * sepPenaltyWeights[index]! * 1_000_000));
    const separatePnlMicro = combinedMicro - penaltyMicro;
    const spotMicro =
      baseSpotUsd > 0 ? BigInt(Math.round(baseSpotUsd * spotMults[index]! * 1_000_000)) : undefined;

    return {
      index,
      label,
      pnlMicro: combinedMicro,
      separatePnlMicro,
      spotMicro,
      contributions: [
        { label: legA, pnlMicro: legAPnlMicro },
        { label: legB, pnlMicro: legBPnlMicro },
      ],
    };
  });
}

export interface SpanNodeContribution {
  label: string;
  pnlMicro: bigint;
}

export interface SpanStressNodePoint {
  index: number;
  label: string;
  pnlMicro: bigint;
  separatePnlMicro?: bigint;
  spotMicro?: bigint;
  whiskerLowMicro?: bigint;
  whiskerHighMicro?: bigint;
  contributions?: readonly SpanNodeContribution[];
}

export interface CubicBezierSegment {
  x0: number;
  y0: number;
  cx1: number;
  cy1: number;
  cx2: number;
  cy2: number;
  x1: number;
  y1: number;
}

export interface SpanStressCurveSvgProps {
  /** Raw SPAN group telemetry from `margin.span.groups` */
  group?: SpanGroupTelemetryDto | null;
  /** Optional pre-built 9 nodes (takes precedence over `group`) */
  nodes?: readonly SpanStressNodePoint[];
  /** Optional per-node "Separately" ghost curve PnLs in micro-USDC (length 9) */
  separatePnlNodesMicro?: readonly bigint[];
  /** Optional per-node per-position PnL breakdown for interactive tooltip */
  nodeContributions?: ReadonlyArray<readonly SpanNodeContribution[]>;
  /** Portfolio initial margin requirement in micro-USDC (warn dashed reference line) */
  initialMarginMicro?: bigint | null;
  /** Portfolio maintenance margin requirement in micro-USDC (nadir dotted reference line) */
  maintMarginMicro?: bigint | null;
  /** Cross-margin savings in micro-USDC (for hatched delta band & badge) */
  crossMarginSavedMicro?: bigint | null;
  /** Simulated spot shock in bps (shifts vertical Solar Noon transit rule across nodes 0..4) */
  spotShockBps?: number;
  /** Stress radius in bps (defaults to 3000 = 30%, or inferred from node spots if available) */
  stressRadiusBps?: number;
  /** Compact mode (`136px` tall) for ticket previews vs full (`296px`) for Portfolio Risk Lab */
  compact?: boolean;
  /** Optional explicit SVG height in px */
  height?: number;
  /** Accessible group title */
  groupLabel?: string;
}

/**
 * Fritsch-Carlson monotone cubic tangents (with Brodlie weighted harmonic interior slopes).
 * Strictly prevents spline overshoot between nodes: every interpolated value stays within
 * `[min(y_k, y_{k+1}), max(y_k, y_{k+1})]`.
 */
export function computeFritschCarlsonTangents(
  xs: readonly number[],
  ys: readonly number[]
): number[] {
  const n = Math.min(xs.length, ys.length);
  if (n === 0) return [];
  if (n === 1) return [0];

  const h: number[] = new Array(n - 1);
  const d: number[] = new Array(n - 1);
  for (let i = 0; i < n - 1; i += 1) {
    const dx = xs[i + 1]! - xs[i]!;
    h[i] = dx;
    d[i] = dx !== 0 ? (ys[i + 1]! - ys[i]!) / dx : 0;
  }

  const m: number[] = new Array(n).fill(0);
  m[0] = d[0]!;
  m[n - 1] = d[n - 2]!;

  for (let i = 1; i < n - 1; i += 1) {
    const dPrev = d[i - 1]!;
    const dNext = d[i]!;
    if (dPrev === 0 || dNext === 0 || (dPrev > 0 && dNext < 0) || (dPrev < 0 && dNext > 0)) {
      m[i] = 0;
    } else {
      const w1 = 2 * h[i]! + h[i - 1]!;
      const w2 = h[i]! + 2 * h[i - 1]!;
      m[i] = (w1 + w2) / (w1 / dPrev + w2 / dNext);
    }
  }

  // Fritsch-Carlson radius-3 clamping guarantees monotonicity on every segment
  for (let i = 0; i < n - 1; i += 1) {
    const dk = d[i]!;
    if (dk === 0) {
      m[i] = 0;
      m[i + 1] = 0;
      continue;
    }
    let alpha = m[i]! / dk;
    let beta = m[i + 1]! / dk;
    if (alpha < 0) {
      m[i] = 0;
      alpha = 0;
    }
    if (beta < 0) {
      m[i + 1] = 0;
      beta = 0;
    }
    const r = Math.hypot(alpha, beta);
    if (r > 3) {
      const tau = 3 / r;
      m[i] = tau * alpha * dk;
      m[i + 1] = tau * beta * dk;
    }
  }

  return m;
}

/**
 * Compute exact Fritsch-Carlson cubic Bezier segments in forward X order.
 */
export function buildMonotoneCubicSegments(
  points: ReadonlyArray<{ x: number; y: number }>
): CubicBezierSegment[] {
  if (points.length < 2) return [];
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const tangents = computeFritschCarlsonTangents(xs, ys);
  const segs: CubicBezierSegment[] = [];
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i]!;
    const p1 = points[i + 1]!;
    const h = p1.x - p0.x;
    segs.push({
      x0: p0.x,
      y0: p0.y,
      cx1: p0.x + h / 3,
      cy1: p0.y + (h / 3) * tangents[i]!,
      cx2: p1.x - h / 3,
      cy2: p1.y - (h / 3) * tangents[i + 1]!,
      x1: p1.x,
      y1: p1.y,
    });
  }
  return segs;
}

/**
 * Convert ordered 2D screen points into an SVG cubic Bezier path using
 * Fritsch-Carlson monotone cubic Hermite interpolation (zero overshoot).
 */
export function buildMonotoneCubicPath(
  points: ReadonlyArray<{ x: number; y: number }>
): string {
  if (points.length === 0) return "";
  if (points.length === 1) {
    return `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  }
  const segs = buildMonotoneCubicSegments(points);
  let d = `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
  for (const s of segs) {
    d += ` C ${s.cx1.toFixed(2)} ${s.cy1.toFixed(2)}, ${s.cx2.toFixed(2)} ${s.cy2.toFixed(2)}, ${s.x1.toFixed(2)} ${s.y1.toFixed(2)}`;
  }
  return d;
}

/**
 * Evaluate a monotone cubic Bezier spline at a target X coordinate (exact bisection on `x(t)`).
 */
export function evaluateMonotoneCubicAtX(
  segments: readonly CubicBezierSegment[],
  targetX: number
): number | null {
  if (segments.length === 0) return null;
  if (targetX <= segments[0]!.x0) return segments[0]!.y0;
  const last = segments[segments.length - 1]!;
  if (targetX >= last.x1) return last.y1;

  const seg = segments.find((s) => targetX >= s.x0 && targetX <= s.x1) ?? last;
  let lo = 0;
  let hi = 1;
  for (let iter = 0; iter < 18; iter += 1) {
    const mid = (lo + hi) * 0.5;
    const u = 1 - mid;
    const xAt =
      u * u * u * seg.x0 +
      3 * u * u * mid * seg.cx1 +
      3 * u * mid * mid * seg.cx2 +
      mid * mid * mid * seg.x1;
    if (xAt < targetX) lo = mid;
    else hi = mid;
  }
  const t = (lo + hi) * 0.5;
  const u = 1 - t;
  return (
    u * u * u * seg.y0 +
    3 * u * u * t * seg.cy1 +
    3 * u * t * t * seg.cy2 +
    t * t * t * seg.y1
  );
}

export function buildSpanNodesFromGroup(
  group?: SpanGroupTelemetryDto | null,
  separatePnlNodesMicro?: readonly bigint[],
  nodeContributions?: ReadonlyArray<readonly SpanNodeContribution[]>
): SpanStressNodePoint[] {
  const rawNodes = group?.scenarioPnlNodesMicro ?? [];
  const rawSpots = group?.scenarioNodeSpotsMicro ?? [];
  const count = Math.max(9, rawNodes.length);
  const out: SpanStressNodePoint[] = [];

  for (let i = 0; i < count; i += 1) {
    let pnl = 0n;
    try {
      if (rawNodes[i] !== undefined) pnl = BigInt(rawNodes[i]!);
    } catch {
      pnl = 0n;
    }
    let spot: bigint | undefined;
    try {
      if (rawSpots[i] !== undefined && rawSpots[i] !== "0") {
        spot = BigInt(rawSpots[i]!);
      }
    } catch {
      spot = undefined;
    }
    out.push({
      index: i,
      label: SPAN_NODE_LABELS[i] ?? `N${i}`,
      pnlMicro: pnl,
      separatePnlMicro: separatePnlNodesMicro?.[i],
      spotMicro: spot,
      contributions: nodeContributions?.[i],
    });
  }

  // Populate honest {K-, K+} pair whiskers across cliff pairs (5/6 and 7/8)
  for (const [a, b] of [
    [5, 6],
    [7, 8],
  ] as const) {
    const na = out[a];
    const nb = out[b];
    if (na && nb) {
      const lo = na.pnlMicro < nb.pnlMicro ? na.pnlMicro : nb.pnlMicro;
      const hi = na.pnlMicro > nb.pnlMicro ? na.pnlMicro : nb.pnlMicro;
      if (hi !== lo) {
        na.whiskerLowMicro = lo;
        na.whiskerHighMicro = hi;
        nb.whiskerLowMicro = lo;
        nb.whiskerHighMicro = hi;
      }
    }
  }

  return out;
}

function microToDollars(v: bigint): number {
  return Number(v) / 1_000_000;
}

function formatAxisUsd(dollars: number): string {
  const abs = Math.abs(dollars);
  const sign = dollars < -0.005 ? MINUS : dollars > 0.005 ? "+" : "";
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1)}M`;
  if (abs >= 10_000) return `${sign}$${(abs / 1_000).toFixed(0)}k`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`;
  return `${sign}$${abs.toFixed(0)}`;
}

/**
 * MERIDIAN V3 9-Node SPAN Cross-Margin Stress Curve.
 * Calibrated for BOTH Noon Vellum and Midnight Indigo-Ink via V3 CSS tokens,
 * with Fritsch-Carlson monotone cubic interpolation and >=12px SVG typography.
 */
export const SpanStressCurveSvg: React.FC<SpanStressCurveSvgProps> = ({
  group,
  nodes: nodesProp,
  separatePnlNodesMicro,
  nodeContributions,
  initialMarginMicro,
  maintMarginMicro,
  crossMarginSavedMicro,
  spotShockBps = 0,
  stressRadiusBps,
  compact = false,
  height,
  groupLabel = "Portfolio",
}) => {
  const rawUid = useId();
  const uid = rawUid.replace(/[^a-zA-Z0-9_-]/g, "");
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const [measuredWidth, setMeasuredWidth] = useState<number | null>(null);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const syncWidth = (rawW: number) => {
      const next = Math.round(rawW);
      if (next >= 220) {
        setMeasuredWidth((prev) => (prev !== null && Math.abs(prev - next) < 2 ? prev : next));
      }
    };
    syncWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        syncWidth(entry.contentRect.width);
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const svgHeight = height ?? (compact ? 136 : 296);
  const svgWidth =
    measuredWidth !== null
      ? compact
        ? Math.max(240, measuredWidth)
        : Math.max(480, measuredWidth)
      : compact
        ? 320
        : 1080;
  const pad = compact
    ? { top: 18, right: 28, bottom: 26, left: 62 }
    : { top: 38, right: 36, bottom: 36, left: 74 };
  const plotW = Math.max(40, svgWidth - pad.left - pad.right);
  const plotH = Math.max(40, svgHeight - pad.top - pad.bottom);

  const resolvedNodes = useMemo(() => {
    if (nodesProp && nodesProp.length > 0) return [...nodesProp];
    return buildSpanNodesFromGroup(group, separatePnlNodesMicro, nodeContributions);
  }, [nodesProp, group, separatePnlNodesMicro, nodeContributions]);

  const effectiveRadiusBps = useMemo(() => {
    if (stressRadiusBps !== undefined && Number.isFinite(stressRadiusBps) && stressRadiusBps >= 100) {
      return stressRadiusBps;
    }
    const s2 = resolvedNodes[2]?.spotMicro;
    const s4 = resolvedNodes[4]?.spotMicro;
    if (s2 !== undefined && s4 !== undefined && s2 > 0n && s4 > s2) {
      const inferred = Number(((s4 - s2) * 10_000n) / s2);
      if (inferred >= 100 && inferred <= 8_000) return inferred;
    }
    return 3_000;
  }, [stressRadiusBps, resolvedNodes]);

  const hasExposure = useMemo(
    () =>
      resolvedNodes.some(
        (n) =>
          n.pnlMicro !== 0n ||
          (n.separatePnlMicro !== undefined && n.separatePnlMicro !== 0n)
      ),
    [resolvedNodes]
  );

  const worstIdx = useMemo(() => {
    let idx = 0;
    let minVal = resolvedNodes[0]?.pnlMicro ?? 0n;
    for (let i = 1; i < resolvedNodes.length; i += 1) {
      if (resolvedNodes[i]!.pnlMicro < minVal) {
        minVal = resolvedNodes[i]!.pnlMicro;
        idx = i;
      }
    }
    return idx;
  }, [resolvedNodes]);

  const hasSeparateCurve = useMemo(
    () =>
      resolvedNodes.some(
        (n) => n.separatePnlMicro !== undefined && n.separatePnlMicro !== n.pnlMicro
      ),
    [resolvedNodes]
  );

  const { yScale, zeroY, initY, maintY, yTicks } = useMemo(() => {
    let minD = 0;
    let maxD = 0;
    for (const n of resolvedNodes) {
      const p = microToDollars(n.pnlMicro);
      if (p < minD) minD = p;
      if (p > maxD) maxD = p;
      if (n.separatePnlMicro !== undefined) {
        const s = microToDollars(n.separatePnlMicro);
        if (s < minD) minD = s;
        if (s > maxD) maxD = s;
      }
      if (n.whiskerLowMicro !== undefined) {
        const wl = microToDollars(n.whiskerLowMicro);
        if (wl < minD) minD = wl;
      }
      if (n.whiskerHighMicro !== undefined) {
        const wh = microToDollars(n.whiskerHighMicro);
        if (wh > maxD) maxD = wh;
      }
    }
    const initD =
      initialMarginMicro !== null && initialMarginMicro !== undefined && initialMarginMicro > 0n
        ? -microToDollars(initialMarginMicro)
        : null;
    const maintD =
      maintMarginMicro !== null && maintMarginMicro !== undefined && maintMarginMicro > 0n
        ? -microToDollars(maintMarginMicro)
        : null;

    if (initD !== null && initD < minD) minD = initD;
    if (maintD !== null && maintD < minD) minD = maintD;

    const span = Math.max(maxD - minD, 100);
    const padY = span * 0.16;
    const lo = minD - padY;
    const hi = maxD + padY;
    const toY = (val: number) => pad.top + ((hi - val) / (hi - lo)) * plotH;

    const tickCount = compact ? 3 : 5;
    const ticks: number[] = [];
    for (let i = 0; i < tickCount; i += 1) {
      ticks.push(hi - (i / (tickCount - 1)) * (hi - lo));
    }

    return {
      yScale: toY,
      zeroY: toY(0),
      initY: initD !== null ? toY(initD) : null,
      maintY: maintD !== null ? toY(maintD) : null,
      yTicks: ticks,
    };
  }, [resolvedNodes, initialMarginMicro, maintMarginMicro, pad.top, plotH, compact]);

  const points = useMemo(() => {
    const n = resolvedNodes.length;
    const cliffGap = n >= 9 ? (compact ? 12 : 24) : 0;
    const usableW = Math.max(20, plotW - cliffGap);
    return resolvedNodes.map((node, i) => {
      const baseX = pad.left + (n > 1 ? (i / (n - 1)) * usableW : usableW / 2);
      const x = i >= 5 ? baseX + cliffGap : baseX;
      const y = yScale(microToDollars(node.pnlMicro));
      const sepY =
        node.separatePnlMicro !== undefined
          ? yScale(microToDollars(node.separatePnlMicro))
          : y;
      return { node, x, y, sepY };
    });
  }, [resolvedNodes, pad.left, plotW, yScale, compact]);

  const curveSegments = useMemo(
    () => buildMonotoneCubicSegments(points.map((p) => ({ x: p.x, y: p.y }))),
    [points]
  );

  const curvePath = useMemo(() => {
    if (points.length === 0) return "";
    if (points.length === 1) return `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
    let d = `M ${points[0]!.x.toFixed(2)} ${points[0]!.y.toFixed(2)}`;
    for (const s of curveSegments) {
      d += ` C ${s.cx1.toFixed(2)} ${s.cy1.toFixed(2)}, ${s.cx2.toFixed(2)} ${s.cy2.toFixed(2)}, ${s.x1.toFixed(2)} ${s.y1.toFixed(2)}`;
    }
    return d;
  }, [points, curveSegments]);

  const areaPath = useMemo(() => {
    if (points.length < 2) return "";
    const first = points[0]!;
    const last = points[points.length - 1]!;
    return `${curvePath} L ${last.x.toFixed(2)} ${zeroY.toFixed(2)} L ${first.x.toFixed(2)} ${zeroY.toFixed(2)} Z`;
  }, [curvePath, points, zeroY]);

  const separateSegments = useMemo(() => {
    if (!hasSeparateCurve) return [];
    return buildMonotoneCubicSegments(points.map((p) => ({ x: p.x, y: p.sepY })));
  }, [hasSeparateCurve, points]);

  const separatePath = useMemo(() => {
    if (!hasSeparateCurve || points.length === 0) return "";
    if (points.length === 1) return `M ${points[0]!.x.toFixed(2)} ${points[0]!.sepY.toFixed(2)}`;
    let d = `M ${points[0]!.x.toFixed(2)} ${points[0]!.sepY.toFixed(2)}`;
    for (const s of separateSegments) {
      d += ` C ${s.cx1.toFixed(2)} ${s.cy1.toFixed(2)}, ${s.cx2.toFixed(2)} ${s.cy2.toFixed(2)}, ${s.x1.toFixed(2)} ${s.y1.toFixed(2)}`;
    }
    return d;
  }, [hasSeparateCurve, points, separateSegments]);

  const savingsBandPath = useMemo(() => {
    if (!hasSeparateCurve || points.length < 2 || separateSegments.length === 0) return "";
    const lastSeg = separateSegments[separateSegments.length - 1]!;
    let rev = `L ${lastSeg.x1.toFixed(2)} ${lastSeg.y1.toFixed(2)}`;
    for (let i = separateSegments.length - 1; i >= 0; i -= 1) {
      const s = separateSegments[i]!;
      rev += ` C ${s.cx2.toFixed(2)} ${s.cy2.toFixed(2)}, ${s.cx1.toFixed(2)} ${s.cy1.toFixed(2)}, ${s.x0.toFixed(2)} ${s.y0.toFixed(2)}`;
    }
    return `${curvePath} ${rev} Z`;
  }, [hasSeparateCurve, points, curvePath, separateSegments]);

  const spotRuleX = useMemo(() => {
    const p0 = points[0];
    const p2 = points[2];
    const p4 = points[4];
    if (!p0 || !p2 || !p4) return pad.left + plotW * 0.25;
    const radius = Math.max(100, effectiveRadiusBps);
    const frac = Math.max(-1, Math.min(1, spotShockBps / radius));
    return frac >= 0 ? p2.x + frac * (p4.x - p2.x) : p2.x + frac * (p2.x - p0.x);
  }, [points, spotShockBps, effectiveRadiusBps, pad.left, plotW]);

  const spotCurveY = useMemo(
    () => (hasExposure ? evaluateMonotoneCubicAtX(curveSegments, spotRuleX) : null),
    [hasExposure, curveSegments, spotRuleX]
  );

  const cliffSeparatorX = useMemo(() => {
    const p4 = points[4];
    const p5 = points[5];
    if (!p4 || !p5) return null;
    return (p4.x + p5.x) / 2;
  }, [points]);

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || points.length === 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * svgWidth;
    let best = 0;
    let bestDist = Infinity;
    for (let i = 0; i < points.length; i += 1) {
      const dist = Math.abs(points[i]!.x - svgX);
      if (dist < bestDist) {
        bestDist = dist;
        best = i;
      }
    }
    setHoveredIdx(best);
  };

  const handleKeyDown = (e: React.KeyboardEvent<SVGSVGElement>) => {
    if (points.length === 0) return;
    if (e.key === "ArrowRight") {
      e.preventDefault();
      setHoveredIdx((prev) => (prev === null ? 0 : Math.min(points.length - 1, prev + 1)));
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      setHoveredIdx((prev) => (prev === null ? points.length - 1 : Math.max(0, prev - 1)));
    } else if (e.key === "Home") {
      e.preventDefault();
      setHoveredIdx(0);
    } else if (e.key === "End") {
      e.preventDefault();
      setHoveredIdx(points.length - 1);
    } else if (e.key === "Escape") {
      setHoveredIdx(null);
    }
  };

  const worstPt = points[worstIdx];
  const hoveredPt = hoveredIdx !== null ? points[hoveredIdx] ?? null : null;
  const savedPositive =
    crossMarginSavedMicro !== null &&
    crossMarginSavedMicro !== undefined &&
    crossMarginSavedMicro > 0n;

  const initLabelY =
    initY !== null ? Math.max(pad.top + 14, Math.min(pad.top + plotH - 6, initY - 6)) : null;
  const maintLabelY = useMemo(() => {
    if (maintY === null) return null;
    if (initY !== null && Math.abs(maintY - initY) < 18) {
      return Math.min(pad.top + plotH - 4, maintY + 14);
    }
    return Math.max(pad.top + 14, Math.min(pad.top + plotH - 6, maintY - 6));
  }, [maintY, initY, pad.top, plotH]);

  const worstCallout = useMemo(() => {
    if (compact || !hasExposure || !worstPt) return null;
    const text = `Worst ${formatUsd(worstPt.node.pnlMicro, true, 0)} at ${worstPt.node.label}`;
    const pillW = Math.max(156, Math.ceil(text.length * 7.8) + 18);
    const minPillX = pad.left + 4;
    const maxPillX = Math.max(minPillX, pad.left + plotW - pillW - 4);
    const pillX = Math.max(minPillX, Math.min(maxPillX, worstPt.x - pillW / 2));
    const textX = pillX + pillW / 2;
    const minY = pad.top + 16;
    const maxY = pad.top + plotH - 6;
    let y = worstPt.y - 16;
    if (y < minY) {
      y = Math.min(maxY, worstPt.y + 22);
    }
    const avoidLabelY = (labelY: number) => {
      if (Math.abs(y - labelY) >= 18) return;
      if (labelY - 20 >= minY) {
        y = labelY - 20;
      } else {
        y = Math.min(maxY, labelY + 20);
      }
    };
    if (initLabelY !== null && pillX < pad.left + 210) {
      avoidLabelY(initLabelY);
    }
    if (maintLabelY !== null && pillX + pillW > pad.left + plotW - 195) {
      avoidLabelY(maintLabelY);
    }
    if (
      cliffSeparatorX !== null &&
      pillX < cliffSeparatorX + 118 &&
      pillX + pillW > cliffSeparatorX + 2 &&
      y < pad.top + 36
    ) {
      y = Math.min(maxY, pad.top + 38);
    }
    return { text, pillX, pillW, textX, y };
  }, [
    compact,
    hasExposure,
    worstPt,
    pad.left,
    pad.top,
    plotW,
    plotH,
    initLabelY,
    maintLabelY,
    cliffSeparatorX,
  ]);

  const clipAboveId = `span-above-${uid}`;
  const clipBelowId = `span-below-${uid}`;
  const hatchId = `span-hatch-${uid}`;

  const spotText =
    spotShockBps === 0
      ? "Spot"
      : `Spot ${spotShockBps > 0 ? "+" : MINUS}${(Math.abs(spotShockBps) / 100).toFixed(0)}%`;
  const spotLabelMaxX = cliffSeparatorX !== null ? cliffSeparatorX - 88 : pad.left + plotW - 92;
  const spotLabelX = Math.max(pad.left + 2, Math.min(spotLabelMaxX, spotRuleX + 6));

  return (
    <div ref={wrapRef} className={`span-curve-wrap ${compact ? "is-compact" : ""}`}>
      <svg
        viewBox={`0 0 ${svgWidth} ${svgHeight}`}
        width="100%"
        height={svgHeight}
        role="img"
        tabIndex={0}
        className="span-curve-svg"
        aria-label={`${groupLabel} 9-node cross-margin stress curve. Use left and right arrow keys to inspect nodes.`}
        onPointerMove={handlePointerMove}
        onPointerLeave={() => setHoveredIdx(null)}
        onKeyDown={handleKeyDown}
        onBlur={() => setHoveredIdx(null)}
      >
        <defs>
          <clipPath id={clipAboveId}>
            <rect
              x={pad.left}
              y={pad.top}
              width={plotW}
              height={Math.max(0, zeroY - pad.top)}
            />
          </clipPath>
          <clipPath id={clipBelowId}>
            <rect
              x={pad.left}
              y={zeroY}
              width={plotW}
              height={Math.max(0, pad.top + plotH - zeroY)}
            />
          </clipPath>
          <pattern
            id={hatchId}
            width="6"
            height="6"
            patternUnits="userSpaceOnUse"
            patternTransform="rotate(45)"
          >
            <line
              x1="0"
              y1="0"
              x2="0"
              y2="6"
              stroke="var(--o1)"
              strokeWidth="1.25"
              strokeOpacity="0.32"
            />
          </pattern>
        </defs>

        {/* Subtle plot frame using --surface-0 for crisp Noon & Midnight figure-ground separation */}
        <rect
          x={pad.left}
          y={pad.top}
          width={plotW}
          height={plotH}
          rx="4"
          fill="var(--surface-0)"
          fillOpacity="0.4"
        />

        {/* Cliff-zone backdrop for {K-, K+} nodes 5..8 */}
        {cliffSeparatorX !== null && (
          <g>
            <rect
              x={cliffSeparatorX}
              y={pad.top}
              width={Math.max(0, pad.left + plotW - cliffSeparatorX)}
              height={plotH}
              fill="var(--surface-3)"
              fillOpacity="0.45"
            />
            <line
              x1={cliffSeparatorX}
              y1={pad.top}
              x2={cliffSeparatorX}
              y2={pad.top + plotH}
              stroke="var(--line-2)"
              strokeDasharray="3 3"
              strokeWidth="1"
            />
            {!compact && (
              <g>
                <rect
                  x={cliffSeparatorX + 4}
                  y={pad.top + 3}
                  width={96}
                  height={18}
                  rx="4"
                  fill="var(--surface-2)"
                  className="span-pill-bg"
                />
                <text
                  x={cliffSeparatorX + 10}
                  y={pad.top + 16}
                  fill="var(--fg-3)"
                  fontSize="12"
                  fontFamily="var(--font-sans)"
                >
                  Event Targets
                </text>
              </g>
            )}
          </g>
        )}

        {/* Horizontal gridlines + Y-axis labels (all >= 12px) */}
        {yTicks.map((val, idx) => {
          const y = yScale(val);
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                y1={y}
                x2={pad.left + plotW}
                y2={y}
                stroke="var(--line-1)"
                strokeWidth="1"
              />
              <text
                x={pad.left - 8}
                y={y + 4}
                textAnchor="end"
                fill="var(--fg-3)"
                fontSize="12"
                fontFamily="var(--font-sans)"
              >
                {formatAxisUsd(val)}
              </text>
            </g>
          );
        })}

        {/* Zero PnL baseline */}
        <line
          x1={pad.left}
          y1={zeroY}
          x2={pad.left + plotW}
          y2={zeroY}
          stroke="var(--line-3)"
          strokeWidth="1.25"
        />

        {/* Solar Noon vertical Spot transit rule */}
        <line
          x1={spotRuleX}
          y1={pad.top}
          x2={spotRuleX}
          y2={pad.top + plotH}
          stroke="var(--noon-focus)"
          strokeWidth="1.25"
          strokeOpacity="0.9"
        />
        {!compact && (
          <text
            x={spotLabelX}
            y={pad.top - 12}
            fill="var(--noon-focus)"
            fontSize="12"
            fontWeight="600"
            fontFamily="var(--font-sans)"
          >
            {spotText}
          </text>
        )}

        {/* Initial Margin dashed reference line */}
        {initY !== null && initialMarginMicro !== null && initialMarginMicro !== undefined && (
          <line
            x1={pad.left}
            y1={initY}
            x2={pad.left + plotW}
            y2={initY}
            stroke="var(--warn)"
            strokeDasharray="6 4"
            strokeWidth="1.25"
          />
        )}

        {/* Maintenance Margin dotted reference line */}
        {maintY !== null && maintMarginMicro !== null && maintMarginMicro !== undefined && (
          <line
            x1={pad.left}
            y1={maintY}
            x2={pad.left + plotW}
            y2={maintY}
            stroke="var(--nadir)"
            strokeDasharray="2 3"
            strokeWidth="1.25"
          />
        )}

        {/* Cross-margin savings hatched delta band + Sirius dashed "Separately" ghost curve */}
        {hasSeparateCurve && savingsBandPath && (
          <path d={savingsBandPath} fill={`url(#${hatchId})`} />
        )}
        {hasSeparateCurve && separatePath && (
          <path
            d={separatePath}
            fill="none"
            stroke="var(--o1)"
            strokeDasharray="5 4"
            strokeWidth="1.5"
          />
        )}

        {/* Monotone cubic Zenith / Nadir area fills clipped strictly at zero baseline */}
        {areaPath && (
          <>
            <path
              d={areaPath}
              clipPath={`url(#${clipAboveId})`}
              fill="var(--zenith)"
              fillOpacity="0.14"
            />
            <path
              d={areaPath}
              clipPath={`url(#${clipBelowId})`}
              fill="var(--nadir)"
              fillOpacity="0.14"
            />
          </>
        )}

        {/* Main Fritsch-Carlson monotone cubic curve */}
        {curvePath && (
          <path
            d={curvePath}
            fill="none"
            stroke="var(--fg-1)"
            strokeWidth="2.25"
            strokeLinejoin="round"
            strokeLinecap="round"
          />
        )}

        {/* {K-, K+} honest discontinuity whiskers */}
        {points.map((pt) => {
          if (pt.node.whiskerLowMicro === undefined || pt.node.whiskerHighMicro === undefined) {
            return null;
          }
          const wy1 = yScale(microToDollars(pt.node.whiskerHighMicro));
          const wy2 = yScale(microToDollars(pt.node.whiskerLowMicro));
          return (
            <line
              key={`whisker-${pt.node.index}`}
              x1={pt.x}
              y1={wy1}
              x2={pt.x}
              y2={wy2}
              stroke="var(--line-3)"
              strokeWidth="2"
            />
          );
        })}

        {/* Highlighted curve intersection dot when spot stress slider is moved */}
        {spotCurveY !== null && spotShockBps !== 0 && (
          <g>
            <circle
              cx={spotRuleX}
              cy={spotCurveY}
              r={compact ? 5.5 : 8}
              fill="var(--noon-focus)"
              fillOpacity="0.22"
            />
            <circle
              cx={spotRuleX}
              cy={spotCurveY}
              r={compact ? 3 : 4}
              fill="var(--noon-focus)"
              stroke="var(--surface-1)"
              strokeWidth="1.5"
            />
          </g>
        )}

        {/* Hover vertical crosshair */}
        {hoveredPt && (
          <line
            x1={hoveredPt.x}
            y1={pad.top}
            x2={hoveredPt.x}
            y2={pad.top + plotH}
            stroke="var(--fg-3)"
            strokeDasharray="3 3"
            strokeWidth="1"
            strokeOpacity="0.65"
          />
        )}

        {/* 9 Scenario node markers */}
        {points.map((pt) => {
          const isWorst = hasExposure && pt.node.index === worstIdx;
          const isHover = hoveredIdx === pt.node.index;
          return (
            <g key={`node-${pt.node.index}`}>
              {isWorst && (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={compact ? 6.5 : 9}
                  fill="none"
                  stroke="var(--nadir)"
                  strokeWidth="2"
                />
              )}
              {isHover && (
                <circle
                  cx={pt.x}
                  cy={pt.y}
                  r={compact ? 5.5 : 7}
                  fill="none"
                  stroke="var(--noon-focus)"
                  strokeWidth="1.5"
                />
              )}
              <circle
                cx={pt.x}
                cy={pt.y}
                r={compact ? 2.5 : 3.5}
                fill={isWorst ? "var(--nadir)" : "var(--fg-1)"}
                stroke="var(--surface-1)"
                strokeWidth="1.5"
              />
            </g>
          );
        })}

        {/* Foreground reference line labels backed by --surface-2 pills on Noon (--surface-1 on Midnight) */}
        {!compact &&
          initY !== null &&
          initLabelY !== null &&
          initialMarginMicro !== null &&
          initialMarginMicro !== undefined &&
          (() => {
            const initText = `Initial margin ${formatUsd(initialMarginMicro, false, 0)}`;
            const pillW = Math.max(126, Math.ceil(initText.length * 7.2) + 14);
            return (
              <g>
                <rect
                  x={pad.left + 4}
                  y={initLabelY - 13}
                  width={pillW}
                  height={18}
                  rx="4"
                  fill="var(--surface-2)"
                  className="span-pill-bg"
                />
                <text
                  x={pad.left + 10}
                  y={initLabelY}
                  fill="var(--warn)"
                  fontSize="12"
                  fontWeight="600"
                  fontFamily="var(--font-sans)"
                >
                  {initText}
                </text>
              </g>
            );
          })()}

        {!compact &&
          maintY !== null &&
          maintLabelY !== null &&
          maintMarginMicro !== null &&
          maintMarginMicro !== undefined &&
          (() => {
            const maintText = `Liq Threshold ${formatUsd(maintMarginMicro, false, 0)}`;
            const pillW = Math.max(128, Math.ceil(maintText.length * 7.2) + 14);
            return (
              <g>
                <rect
                  x={pad.left + plotW - pillW - 2}
                  y={maintLabelY - 13}
                  width={pillW}
                  height={18}
                  rx="4"
                  fill="var(--surface-2)"
                  className="span-pill-bg"
                />
                <text
                  x={pad.left + plotW - 8}
                  y={maintLabelY}
                  textAnchor="end"
                  fill="var(--nadir)"
                  fontSize="12"
                  fontWeight="600"
                  fontFamily="var(--font-sans)"
                >
                  {maintText}
                </text>
              </g>
            );
          })()}

        {/* Worst-node callout badge backed by --surface-2 pill on Noon (--surface-1 on Midnight) */}
        {worstCallout && (
          <g>
            <rect
              x={worstCallout.pillX}
              y={worstCallout.y - 13}
              width={worstCallout.pillW}
              height={18}
              rx="4"
              fill="var(--surface-2)"
              className="span-pill-bg"
            />
            <text
              x={worstCallout.textX}
              y={worstCallout.y}
              textAnchor="middle"
              fill="var(--nadir)"
              fontSize="12"
              fontWeight="600"
              fontFamily="var(--font-sans)"
            >
              {worstCallout.text}
            </text>
          </g>
        )}

        {/* Cross-margin savings badge in top gutter (dynamic width) */}
        {!compact &&
        savedPositive &&
        crossMarginSavedMicro !== null &&
        crossMarginSavedMicro !== undefined
          ? (() => {
              const badgeText = `Cross-margin saves ${formatUsd(crossMarginSavedMicro, false, 0)}`;
              const badgeW = Math.max(196, Math.ceil(badgeText.length * 7.2) + 22);
              const badgeX = Math.max(pad.left, pad.left + plotW - badgeW - 2);
              return (
                <g>
                  <rect
                    x={badgeX}
                    y={4}
                    width={badgeW}
                    height="24"
                    rx="4"
                    fill="var(--zenith-tint)"
                    stroke="var(--zenith)"
                    strokeOpacity="0.4"
                  />
                  <text
                    x={badgeX + badgeW / 2}
                    y={20}
                    textAnchor="middle"
                    fill="var(--zenith)"
                    fontSize="12"
                    fontWeight="600"
                    fontFamily="var(--font-sans)"
                  >
                    {badgeText}
                  </text>
                </g>
              );
            })()
          : null}

        {/* X-axis node labels (all >= 12px) */}
        {points.map((pt) => {
          if (compact) {
            if (svgWidth < 380) {
              if (pt.node.index !== 0 && pt.node.index !== 2 && pt.node.index !== 4 && pt.node.index !== 6) {
                return null;
              }
            } else if (pt.node.index % 2 === 1 && pt.node.index !== 8) {
              return null;
            }
          }
          return (
            <text
              key={`xlbl-${pt.node.index}`}
              x={pt.x}
              y={svgHeight - (compact ? 4 : 10)}
              textAnchor="middle"
              fill={
                hoveredIdx === pt.node.index
                  ? "var(--fg-1)"
                  : pt.node.index >= 5
                    ? "var(--o1)"
                    : "var(--fg-3)"
              }
              fontSize="12"
              fontFamily="var(--font-sans)"
            >
              {pt.node.label}
            </text>
          );
        })}

        {/* Empty exposure notice */}
        {!hasExposure && (
          <text
            x={pad.left + plotW / 2}
            y={zeroY - 12}
            textAnchor="middle"
            fill="var(--fg-3)"
            fontSize="12"
            fontFamily="var(--font-sans)"
          >
            No active positions in this risk group
          </text>
        )}
      </svg>

      {/* Legend footer in full mode */}
      {!compact && (
        <div className="span-curve-legend">
          <div className="span-curve-legend-items">
            <span className="space-meta">
              <span className="num">{"\u2501"}</span> Combined (Cross-Margin)
            </span>
            {hasSeparateCurve && (
              <span className="space-meta tone-o1">
                <span className="num">{"\u2505"}</span> Separate Accounts
              </span>
            )}
            <span className="space-meta tone-warn">
              <span className="num">{"\u254C"}</span> Initial margin
            </span>
            <span className="space-meta tone-nadir">
              <span className="num">{"\u2508"}</span> Liq Threshold
            </span>
          </div>
          <span className="space-meta">Hover or use arrow keys to inspect scenario PnL</span>
        </div>
      )}

      {/* Interactive Node Hover / Focus Tooltip */}
      {hoveredPt && (
        <div
          role="tooltip"
          className={`span-curve-tooltip ${compact ? "is-compact" : ""} ${
            hoveredPt.x > svgWidth * 0.55 ? "is-left" : "is-right"
          }`}
        >
          <div className="span-curve-tooltip-head">
            <span className="pane-heading num">{hoveredPt.node.label}</span>
            {hoveredPt.node.spotMicro !== undefined && hoveredPt.node.spotMicro > 0n && (
              <span className="space-meta num">
                Spot {formatUsd(hoveredPt.node.spotMicro, false, 2)}
              </span>
            )}
          </div>

          <div className="kv-row">
            <span className="kv-k">Combined PnL</span>
            <span
              className={`num ${
                hoveredPt.node.pnlMicro < 0n
                  ? "tone-nadir"
                  : hoveredPt.node.pnlMicro > 0n
                    ? "tone-zenith"
                    : "tone-secondary"
              }`}
            >
              {formatUsd(hoveredPt.node.pnlMicro, true, 2)}
            </span>
          </div>

          {hoveredPt.node.separatePnlMicro !== undefined &&
            hoveredPt.node.separatePnlMicro !== hoveredPt.node.pnlMicro && (
              <div className="kv-row">
                <span className="kv-k">Separate Accounts</span>
                <span className="num tone-muted">
                  {formatUsd(hoveredPt.node.separatePnlMicro, true, 2)}
                </span>
              </div>
            )}

          {hoveredPt.node.separatePnlMicro !== undefined &&
            hoveredPt.node.pnlMicro > hoveredPt.node.separatePnlMicro && (
              <div className="kv-row">
                <span className="kv-k">Netting benefit</span>
                <span className="num tone-zenith">
                  +{formatUsd(hoveredPt.node.pnlMicro - hoveredPt.node.separatePnlMicro, false, 2)}
                </span>
              </div>
            )}

          {hoveredPt.node.contributions && hoveredPt.node.contributions.length > 0 && (
            <div className="span-curve-contrib-list">
              {hoveredPt.node.contributions.map((c, idx) => {
                const maxAbs = hoveredPt.node.contributions!.reduce((acc, item) => {
                  const a = item.pnlMicro < 0n ? -item.pnlMicro : item.pnlMicro;
                  return a > acc ? a : acc;
                }, 1n);
                const absVal = c.pnlMicro < 0n ? -c.pnlMicro : c.pnlMicro;
                const pct = Math.max(4, Math.min(100, Number((absVal * 100n) / maxAbs)));
                return (
                  <div key={`${c.label}-${idx}`} className="kv-list">
                    <div className="kv-row">
                      <span className="space-meta">{c.label}</span>
                      <span
                        className={`num ${
                          c.pnlMicro < 0n
                            ? "tone-nadir"
                            : c.pnlMicro > 0n
                              ? "tone-zenith"
                              : "tone-muted"
                        }`}
                      >
                        {formatUsd(c.pnlMicro, true, 0)}
                      </span>
                    </div>
                    <div className="span-curve-contrib-bar">
                      <svg
                        className="span-curve-contrib-svg"
                        viewBox="0 0 100 4"
                        preserveAspectRatio="none"
                        aria-hidden="true"
                      >
                        <rect
                          x="0"
                          y="0"
                          width={pct}
                          height="4"
                          rx="2"
                          fill={c.pnlMicro < 0n ? "var(--nadir)" : "var(--zenith)"}
                        />
                      </svg>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
