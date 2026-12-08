import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
  UTCTimestamp,
} from "lightweight-charts";
import { normalCdfDisplay, type CanvasConePoint } from "../../engine/telemetryStore";
import type { CanvasTheme } from "../../utils/canvasTheme";

export interface ProbabilityConeOptions {
  showCone: boolean;
  showTransit: boolean;
  conePoints: readonly CanvasConePoint[];
  lastTimeSec: number;
  lastProbPct: number;
  scoreZ: number;
  impliedVolBps: number;
  expiryTsS: number;
  isCluster: boolean;
  /** Selected Constellation outcome index (0=o1, 1=o2, 2=o3) when `isCluster` is true. */
  clusterOutcomeIdx?: number;
  theme: CanvasTheme;
}

export interface ProjectedConeSample {
  tsS: number;
  medianPct: number;
  upper1Pct: number;
  lower1Pct: number;
  upper2Pct: number;
  lower2Pct: number;
}

type PaneDrawTarget = Parameters<IPrimitivePaneRenderer["draw"]>[0];

/**
 * Convert any sRGB color string returned by `readCanvasTheme()` (`rgb(r, g, b)`,
 * `rgba(r, g, b, a)`, CSS Color 4 `rgb(r g b / a)`, or CSS custom-property hex strings)
 * into an explicit `rgba(r, g, b, alpha)` string with ZERO hex literals in TS source.
 */
export function withColorAlpha(color: string, alpha: number): string {
  const clamped = Math.max(0, Math.min(1, alpha));
  const trimmed = color.trim();

  // 1. Comma- or space-separated rgb()/rgba()
  const rgbMatch = trimmed.match(
    /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)/i
  );
  if (rgbMatch) {
    const r = Math.round(Number(rgbMatch[1]));
    const g = Math.round(Number(rgbMatch[2]));
    const b = Math.round(Number(rgbMatch[3]));
    return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
  }

  // 2. CSS custom property hex strings returned verbatim by getComputedStyle() in real browsers
  if (trimmed.charCodeAt(0) === 35) {
    const digits = trimmed.slice(1);
    if (digits.length === 3 || digits.length === 4) {
      const r = parseInt(digits[0]! + digits[0]!, 16);
      const g = parseInt(digits[1]! + digits[1]!, 16);
      const b = parseInt(digits[2]! + digits[2]!, 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
      }
    } else if (digits.length === 6 || digits.length === 8) {
      const r = parseInt(digits.slice(0, 2), 16);
      const g = parseInt(digits.slice(2, 4), 16);
      const b = parseInt(digits.slice(4, 6), 16);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        return `rgba(${r}, ${g}, ${b}, ${clamped.toFixed(3)})`;
      }
    }
  }

  return trimmed;
}

function drawPillRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, radius);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/**
 * Format the dashed expiry meridian badge (`"Expires · 23:59 UTC"` or `"Expires · Nov 29"`).
 */
export function formatTransitBadgeLabel(expiryTsS: number, nowSec = Math.floor(Date.now() / 1000)): string {
  if (!Number.isFinite(expiryTsS) || expiryTsS <= 0) {
    return "Expires";
  }
  const d = new Date(expiryTsS * 1000);
  if (Number.isNaN(d.getTime())) {
    return "Expires";
  }
  const remSec = expiryTsS - nowSec;
  if (remSec > 0 && remSec < 86_400) {
    const hh = String(d.getUTCHours()).padStart(2, "0");
    const mm = String(d.getUTCMinutes()).padStart(2, "0");
    return `Expires \u00B7 ${hh}:${mm} UTC`;
  }
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const mon = months[d.getUTCMonth()] ?? "";
  return `Expires \u00B7 ${mon} ${d.getUTCDate()}`;
}

/**
 * Build `±1σ` and `±2σ` probability fan samples in `[0, 100]` percent either from live
 * gateway `ProbabilityConeFrame` points or analytically from live `ammScoreZQ64` + `impliedVolBps`.
 */
export function buildConeSamples(params: {
  conePoints: readonly CanvasConePoint[];
  lastTimeSec: number;
  lastProbPct: number;
  scoreZ: number;
  impliedVolBps: number;
  expiryTsS: number;
}): ProjectedConeSample[] {
  const { conePoints, lastTimeSec, lastProbPct, scoreZ, impliedVolBps, expiryTsS } = params;

  if (conePoints.length >= 2) {
    return conePoints
      .filter((pt) => Number.isFinite(pt.tsS) && pt.tsS > 0)
      .map((pt) => ({
        tsS: pt.tsS,
        medianPct: Math.max(0, Math.min(100, pt.medianProb * 100)),
        upper1Pct: Math.max(0, Math.min(100, pt.upper1Sigma * 100)),
        lower1Pct: Math.max(0, Math.min(100, pt.lower1Sigma * 100)),
        upper2Pct: Math.max(0, Math.min(100, pt.upper2Sigma * 100)),
        lower2Pct: Math.max(0, Math.min(100, pt.lower2Sigma * 100)),
      }));
  }

  if (!Number.isFinite(lastTimeSec) || lastTimeSec <= 0) {
    return [];
  }

  const baseProb = Math.max(1, Math.min(99, Number.isFinite(lastProbPct) ? lastProbPct : 50));
  const horizonSec =
    expiryTsS > lastTimeSec
      ? Math.min(expiryTsS - lastTimeSec, 86_400 * 7)
      : 3_600 * 6;
  const volAnnual = Math.max(0.15, Math.min(3.0, (impliedVolBps > 0 ? impliedVolBps : 6_500) / 10_000));
  const z0 = Number.isFinite(scoreZ) && Math.abs(scoreZ) < 6 ? scoreZ : 0;
  const zAnchorProb = normalCdfDisplay(z0) * 100;
  const shift = baseProb - zAnchorProb;

  const steps = 10;
  const out: ProjectedConeSample[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const frac = i / steps;
    const dtSec = Math.round(horizonSec * frac);
    const tauYears = Math.max(0, dtSec / 31_536_000);
    const sigmaStep = volAnnual * Math.sqrt(tauYears) * 2.2;
    const clampPct = (raw: number) => Math.max(0.5, Math.min(99.5, raw));
    out.push({
      tsS: lastTimeSec + dtSec,
      medianPct: baseProb,
      upper1Pct: clampPct(normalCdfDisplay(z0 + sigmaStep) * 100 + shift),
      lower1Pct: clampPct(normalCdfDisplay(z0 - sigmaStep) * 100 + shift),
      upper2Pct: clampPct(normalCdfDisplay(z0 + 2 * sigmaStep) * 100 + shift),
      lower2Pct: clampPct(normalCdfDisplay(z0 - 2 * sigmaStep) * 100 + shift),
    });
  }
  return out;
}

class ProbabilityConeRenderer implements IPrimitivePaneRenderer {
  private readonly getState: () => ProbabilityConeOptions;
  private readonly getAttached: () => SeriesAttachedParameter<Time, SeriesType> | null;

  constructor(
    getState: () => ProbabilityConeOptions,
    getAttached: () => SeriesAttachedParameter<Time, SeriesType> | null
  ) {
    this.getState = getState;
    this.getAttached = getAttached;
  }

  public draw(target: PaneDrawTarget): void {
    const attached = this.getAttached();
    const state = this.getState();
    if (!attached || (!state.showCone && !state.showTransit)) {
      return;
    }

    const { chart, series } = attached;
    const timeScale = chart.timeScale();
    const theme = state.theme;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width;
      const height = mediaSize.height;
      if (width <= 0 || height <= 0) return;

      // 1. Probability Cone (±2σ outer band, ±1σ inner band, median dashed curve)
      if (state.showCone) {
        const samples = buildConeSamples({
          conePoints: state.conePoints,
          lastTimeSec: state.lastTimeSec,
          lastProbPct: state.lastProbPct,
          scoreZ: state.scoreZ,
          impliedVolBps: state.impliedVolBps,
          expiryTsS: state.expiryTsS,
        });

        if (samples.length >= 2) {
          const rightPad = 42;
          const anchorXRaw = timeScale.timeToCoordinate(state.lastTimeSec as UTCTimestamp);
          const maxAnchorX = Math.max(24, width - rightPad - 56);
          const anchorX =
            anchorXRaw !== null && Number.isFinite(anchorXRaw)
              ? Math.max(24, Math.min(maxAnchorX, anchorXRaw))
              : Math.min(maxAnchorX, width * 0.7);
          const availRight = Math.max(40, width - rightPad - anchorX);
          const fanWidth = Math.min(availRight, Math.max(56, width * 0.26));

          const coords = samples.map((s, idx) => {
            const directX = timeScale.timeToCoordinate(s.tsS as UTCTimestamp);
            const fallbackX = anchorX + (idx / Math.max(1, samples.length - 1)) * fanWidth;
            const x =
              directX !== null &&
              Number.isFinite(directX) &&
              directX >= anchorX - 1 &&
              directX <= width - rightPad
                ? directX
                : Math.min(width - rightPad, fallbackX);
            const toY = (pct: number): number => {
              const c = series.priceToCoordinate(pct);
              if (c !== null && Number.isFinite(c)) return c;
              return height * (1 - pct / 100);
            };
            return {
              x,
              yMed: toY(s.medianPct),
              yU1: toY(s.upper1Pct),
              yL1: toY(s.lower1Pct),
              yU2: toY(s.upper2Pct),
              yL2: toY(s.lower2Pct),
            };
          });

          // Cluster charts NEVER use Zenith/Nadir (§9 B3); match active Constellation color (o1/o2/o3).
          const clusterPalette = [theme.o1, theme.o2, theme.o3];
          const coneAccent = state.isCluster
            ? clusterPalette[(state.clusterOutcomeIdx ?? 0) % clusterPalette.length]!
            : theme.zenith;

          ctx.save();
          // Outer ±2σ polygon
          ctx.beginPath();
          ctx.moveTo(coords[0]!.x, coords[0]!.yU2);
          for (let i = 1; i < coords.length; i += 1) {
            ctx.lineTo(coords[i]!.x, coords[i]!.yU2);
          }
          for (let i = coords.length - 1; i >= 0; i -= 1) {
            ctx.lineTo(coords[i]!.x, coords[i]!.yL2);
          }
          ctx.closePath();
          ctx.fillStyle = withColorAlpha(coneAccent, theme.time === "noon" ? 0.1 : 0.12);
          ctx.fill();

          // Inner ±1σ polygon
          ctx.beginPath();
          ctx.moveTo(coords[0]!.x, coords[0]!.yU1);
          for (let i = 1; i < coords.length; i += 1) {
            ctx.lineTo(coords[i]!.x, coords[i]!.yU1);
          }
          for (let i = coords.length - 1; i >= 0; i -= 1) {
            ctx.lineTo(coords[i]!.x, coords[i]!.yL1);
          }
          ctx.closePath();
          ctx.fillStyle = withColorAlpha(coneAccent, theme.time === "noon" ? 0.18 : 0.22);
          ctx.fill();

          // Median dashed guideline
          ctx.beginPath();
          ctx.setLineDash([4, 4]);
          ctx.moveTo(coords[0]!.x, coords[0]!.yMed);
          for (let i = 1; i < coords.length; i += 1) {
            ctx.lineTo(coords[i]!.x, coords[i]!.yMed);
          }
          ctx.strokeStyle = withColorAlpha(coneAccent, 0.72);
          ctx.lineWidth = 1.25;
          ctx.stroke();

          // Compact ±1σ end labels (Manifesto §5 minimum 12px)
          const end = coords[coords.length - 1]!;
          ctx.setLineDash([]);
          ctx.font = `500 12px ${theme.fontSans}`;
          ctx.fillStyle = theme.fg3;
          ctx.textBaseline = "middle";
          ctx.textAlign = "left";
          const labelX = Math.min(width - 36, end.x + 5);
          ctx.fillText("+1\u03C3", labelX, Math.max(14, Math.min(height - 14, end.yU1)));
          ctx.fillText("\u22121\u03C3", labelX, Math.max(14, Math.min(height - 14, end.yL1)));
          ctx.restore();
        }
      }

      // 2. Dashed Transit Expiry Meridian
      if (state.showTransit && state.expiryTsS > 0) {
        const directTransitX = timeScale.timeToCoordinate(state.expiryTsS as UTCTimestamp);
        const isOnScreen =
          directTransitX !== null &&
          Number.isFinite(directTransitX) &&
          directTransitX >= 12 &&
          directTransitX <= width - 12;
        const x = isOnScreen ? directTransitX : width - 16;
        const label = formatTransitBadgeLabel(state.expiryTsS);

        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([5, 4]);
        ctx.moveTo(x, 8);
        ctx.lineTo(x, height - 8);
        ctx.strokeStyle = theme.noonFocus;
        ctx.lineWidth = 1.25;
        ctx.stroke();

        ctx.setLineDash([]);
        ctx.font = `600 12px ${theme.fontSans}`;
        const metrics = ctx.measureText(label);
        const padX = 9;
        const pillW = Math.ceil(metrics.width) + padX * 2;
        const pillH = 24;
        const pillX = Math.max(8, Math.min(width - pillW - 8, x - pillW / 2));
        const pillY = 10;

        ctx.fillStyle = theme.surface2;
        ctx.strokeStyle = theme.noonFocus;
        ctx.lineWidth = 1;
        drawPillRect(ctx, pillX, pillY, pillW, pillH, 999);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = theme.noonFocus;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(label, pillX + pillW / 2, pillY + pillH / 2 + 0.5);
        ctx.restore();
      }
    });
  }
}

class ProbabilityConePaneView implements IPrimitivePaneView {
  private readonly rendererImpl: ProbabilityConeRenderer;

  constructor(renderer: ProbabilityConeRenderer) {
    this.rendererImpl = renderer;
  }

  public zOrder(): PrimitivePaneViewZOrder {
    return "top";
  }

  public renderer(): IPrimitivePaneRenderer | null {
    return this.rendererImpl;
  }
}

/**
 * Lightweight Charts v5 `ISeriesPrimitive` rendering the opt-in `±1σ / ±2σ` Probability Cone
 * and dashed Solar Noon `"Transit"` expiry meridian on Predict charts.
 */
export class ProbabilityConePrimitive implements ISeriesPrimitive<Time> {
  private attachedParam: SeriesAttachedParameter<Time, SeriesType> | null = null;
  private state: ProbabilityConeOptions;
  private readonly paneView: ProbabilityConePaneView;

  constructor(initialState: ProbabilityConeOptions) {
    this.state = initialState;
    const renderer = new ProbabilityConeRenderer(
      () => this.state,
      () => this.attachedParam
    );
    this.paneView = new ProbabilityConePaneView(renderer);
  }

  public attached(param: SeriesAttachedParameter<Time, SeriesType>): void {
    this.attachedParam = param;
  }

  public detached(): void {
    this.attachedParam = null;
  }

  public updateAllViews(): void {
    // Geometry computed directly from live timeScale/series coordinates inside draw().
  }

  public paneViews(): readonly IPrimitivePaneView[] {
    return [this.paneView];
  }

  public setState(patch: Partial<ProbabilityConeOptions>): void {
    this.state = { ...this.state, ...patch };
    this.attachedParam?.requestUpdate();
  }
}
