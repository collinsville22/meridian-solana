import React, { useId, useMemo, useState } from "react";
import { ChevronDown, ChevronRight, Lock, Radio, ShieldAlert, ShieldCheck } from "lucide-react";
import {
  SERIES_STATUS_LABELS,
  TEMPLATE_CLN,
  TEMPLATE_MBASIS_SOL,
  TEMPLATE_SHARK_FIN,
  type OpAmmPoolDto,
  type Stage3ActionRequest,
  type Stage3ActionResult,
  type StructuredSeriesDto,
} from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { EM_DASH, MINUS, formatCompactUsd, formatTimeUntil } from "../../utils/numFormat";
import { RollingNum } from "../ui/RollingNum";
import {
  LAZER_STATUS_TRANSITIONS,
  computeStructuredOutcomes,
  computeStructuredPayoffCurve,
  evalStructuredPayoutUsd,
} from "./structuredCatalog";

export interface PayoffOutcomeScrubberProps {
  series: StructuredSeriesDto;
  pool: OpAmmPoolDto | null;
  depositUsd: number;
  xrayMode: boolean;
  hideHeader?: boolean;
  assetTicker?: string;
  chartMode?: "payoff" | "live";
  onChartModeChange?: (mode: "payoff" | "live") => void;
  liveChartSlot?: React.ReactNode;
  submitting?: boolean;
  onObserveLazer?: (req: Stage3ActionRequest) => Promise<Stage3ActionResult>;
  onOpenObserveSheet?: () => void;
}

const Q64_DIV = 2 ** 64;

function formatQ64Greek(raw: string, decimals = 3): string {
  try {
    const val = Number(BigInt(raw || "0")) / Q64_DIV;
    if (!Number.isFinite(val)) return EM_DASH;
    const sign = val < 0 ? MINUS : val > 0 ? "+" : "";
    return `${sign}${Math.abs(val).toFixed(decimals)}`;
  } catch {
    return EM_DASH;
  }
}

function truncateAddr(addr: string): string {
  if (!addr) return EM_DASH;
  if (addr.length <= 12) return addr;
  return `${addr.slice(0, 5)}\u2026${addr.slice(-5)}`;
}

export const PayoffOutcomeScrubber: React.FC<PayoffOutcomeScrubberProps> = ({
  series,
  pool,
  depositUsd,
  xrayMode,
  hideHeader = false,
  assetTicker = "SOL",
  chartMode = "payoff",
  onChartModeChange,
  liveChartSlot,
  submitting = false,
  onObserveLazer,
  onOpenObserveSheet,
}) => {
  const clipId = useId().replace(/:/g, "");
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isSimple = depth === "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const [shockPct, setShockPct] = useState<number>(0);
  const [localDetailsOpen, setLocalDetailsOpen] = useState<boolean>(false);
  const [previewStatusIdx, setPreviewStatusIdx] = useState<number>(series.status);
  const [lazerResult, setLazerResult] = useState<Stage3ActionResult | null>(null);

  const showProtocolChain = isXray || localDetailsOpen;
  const safeDeposit = Math.max(100, Number.isFinite(depositUsd) ? depositUsd : 10_000);
  const spotRefUsd = Math.max(1, Number(series.spotRefMicro || "58620000") / 1_000_000);
  const strikeUsd = Number(series.strikePriceMicro || "0") / 1_000_000;
  const barrierUsd =
    series.templateKind === TEMPLATE_SHARK_FIN
      ? 0
      : Number(series.barrierKiMicro || "0") / 1_000_000;
  const knockOutUsd =
    Number(
      series.knockOutBarrierMicro ||
        (series.templateKind === TEMPLATE_SHARK_FIN ? series.barrierKiMicro : "0") ||
        "0"
    ) / 1_000_000;
  const autocallUsd = Number(series.autocallBarrierMicro || "0") / 1_000_000;
  const statusChipLabel = SERIES_STATUS_LABELS[series.status] ?? series.statusLabel;

  const scrubbedSpotUsd = spotRefUsd * (1 + shockPct / 100);
  const scrubbedPayoutUsd = useMemo(
    () => evalStructuredPayoutUsd(series, safeDeposit, scrubbedSpotUsd),
    [series, safeDeposit, scrubbedSpotUsd]
  );
  const scrubbedPnlUsd = scrubbedPayoutUsd - safeDeposit;
  const scrubbedReturnPct = (scrubbedPnlUsd / safeDeposit) * 100;

  const curve = useMemo(
    () => computeStructuredPayoffCurve(series, safeDeposit, 64),
    [series, safeDeposit]
  );

  const outcomes = useMemo(() => {
    const base = computeStructuredOutcomes(series, safeDeposit, scrubbedSpotUsd, isXray);
    if (!assetTicker || assetTicker === "SOL") return base;
    return base.map((o) => ({
      ...o,
      conditionLabel: o.conditionLabel.replace(/\bSOL\b/g, assetTicker),
      description: o.description.replace(/\bSOL\b/g, assetTicker),
    }));
  }, [series, safeDeposit, scrubbedSpotUsd, isXray, assetTicker]);

  // SVG layout bounds (Predict TradingView right-axis layout + soft gradient area fill)
  const vbW = 860;
  const vbH = 250;
  const padL = 16;
  const padR = 78;
  const padT = 34;
  const plotB = 26;
  const plotW = vbW - padL - padR;
  const plotH = vbH - padT - plotB;

  const { minPayout, maxPayout } = useMemo(() => {
    let lo = safeDeposit * 0.9;
    let hi = safeDeposit * 1.1;
    for (const pt of curve) {
      if (pt.payoutUsd < lo) lo = pt.payoutUsd;
      if (pt.payoutUsd > hi) hi = pt.payoutUsd;
    }
    const span = Math.max(safeDeposit * 0.08, hi - lo);
    return { minPayout: lo - span * 0.14, maxPayout: hi + span * 0.14 };
  }, [curve, safeDeposit]);

  const mapX = (sPct: number): number => padL + ((sPct + 60) / 160) * plotW;
  const mapY = (payout: number): number => {
    const ratio = (payout - minPayout) / Math.max(1, maxPayout - minPayout);
    return padT + plotH - ratio * plotH;
  };

  const parY = mapY(safeDeposit);
  const polylinePath = useMemo(
    () =>
      curve
        .map(
          (pt, idx) =>
            `${idx === 0 ? "M" : "L"}${mapX(pt.shockPct).toFixed(1)},${mapY(pt.payoutUsd).toFixed(1)}`
        )
        .join(" "),
    [curve, minPayout, maxPayout]
  );

  const areaPath = useMemo(() => {
    if (!polylinePath || curve.length < 2) return "";
    const firstX = mapX(curve[0]!.shockPct).toFixed(1);
    const lastX = mapX(curve[curve.length - 1]!.shockPct).toFixed(1);
    return `${polylinePath} L${lastX},${parY.toFixed(1)} L${firstX},${parY.toFixed(1)} Z`;
  }, [polylinePath, curve, parY]);

  const activeX = mapX(shockPct);
  const activeY = mapY(scrubbedPayoutUsd);
  const barrierShockPct = barrierUsd > 0 ? ((barrierUsd / spotRefUsd) - 1) * 100 : null;
  const strikeShockPct = strikeUsd > 0 ? ((strikeUsd / spotRefUsd) - 1) * 100 : null;
  const knockOutShockPct = knockOutUsd > 0 ? ((knockOutUsd / spotRefUsd) - 1) * 100 : null;
  const autocallShockPct = autocallUsd > 0 ? ((autocallUsd / spotRefUsd) - 1) * 100 : null;

  // Deterministic collision-free placement for SVG barrier annotations above the plot band
  const placedMarkers = useMemo(() => {
    interface RawMarker {
      key: string;
      x: number;
      label: string;
      stroke: string;
      cls: string;
      prefer: "left" | "right";
    }
    const raw: RawMarker[] = [];
    if (barrierShockPct !== null && barrierShockPct >= -58 && barrierShockPct <= 98) {
      raw.push({
        key: "ki",
        x: mapX(barrierShockPct),
        label: `KI Barrier $${barrierUsd.toFixed(0)}`,
        stroke: "var(--nadir)",
        cls: "structured-svg-marker-nadir",
        prefer: "left",
      });
    }
    if (autocallShockPct !== null && autocallShockPct >= -58 && autocallShockPct <= 98) {
      raw.push({
        key: "autocall",
        x: mapX(autocallShockPct),
        label: `Autocall $${autocallUsd.toFixed(0)}`,
        stroke: "var(--zenith)",
        cls: "structured-svg-marker-zenith",
        prefer: "right",
      });
    }
    if (knockOutShockPct !== null && knockOutShockPct >= -58 && knockOutShockPct <= 98) {
      raw.push({
        key: "ko",
        x: mapX(knockOutShockPct),
        label:
          series.templateKind === TEMPLATE_SHARK_FIN
            ? `KO $${knockOutUsd.toFixed(0)}`
            : `Cap $${knockOutUsd.toFixed(0)}`,
        stroke: "var(--noon)",
        cls: "structured-svg-marker-noon",
        prefer: "right",
      });
    }
    if (
      strikeShockPct !== null &&
      strikeShockPct >= -58 &&
      strikeShockPct <= 98 &&
      series.templateKind !== TEMPLATE_MBASIS_SOL &&
      autocallShockPct === null
    ) {
      raw.push({
        key: "strike",
        x: mapX(strikeShockPct),
        label: `Cap $${strikeUsd.toFixed(0)}`,
        stroke: "var(--zenith)",
        cls: "structured-svg-marker-zenith",
        prefer: "right",
      });
    }

    raw.sort((a, b) => a.x - b.x);
    const lane0Boxes: Array<[number, number]> = [];
    const lane1Boxes: Array<[number, number]> = [];
    const overlaps = (boxes: Array<[number, number]>, box: [number, number]) =>
      boxes.some(([a, b]) => box[0] < b + 12 && box[1] > a - 12);

    const plotRight = padL + plotW;
    return raw.map((m) => {
      const estW = m.label.length * 6.8 + 8;
      const canLeft = m.x - 6 - estW >= padL;
      const canRight = m.x + 6 + estW <= plotRight;
      const trySide = (side: "left" | "right"): { tx: number; anchor: "start" | "end"; box: [number, number] } =>
        side === "left"
          ? { tx: m.x - 6, anchor: "end", box: [m.x - 6 - estW, m.x - 6] }
          : { tx: m.x + 6, anchor: "start", box: [m.x + 6, m.x + 6 + estW] };

      const primarySide: "left" | "right" =
        m.prefer === "left" ? (canLeft ? "left" : "right") : canRight ? "right" : "left";
      const altSide: "left" | "right" = primarySide === "left" ? "right" : "left";
      const altFits = altSide === "left" ? canLeft : canRight;

      const primary = trySide(primarySide);
      let chosen = primary;
      let lane = 0;

      if (overlaps(lane0Boxes, primary.box)) {
        const alt = trySide(altSide);
        if (altFits && !overlaps(lane0Boxes, alt.box)) {
          chosen = alt;
          lane = 0;
        } else {
          lane = 1;
          if (overlaps(lane1Boxes, primary.box) && altFits && !overlaps(lane1Boxes, alt.box)) {
            chosen = alt;
          }
        }
      }

      if (lane === 0) lane0Boxes.push(chosen.box);
      else lane1Boxes.push(chosen.box);

      return {
        ...m,
        tx: chosen.tx,
        ty: lane === 0 ? 14 : 27,
        anchor: chosen.anchor,
      };
    });
  }, [
    barrierShockPct,
    barrierUsd,
    autocallShockPct,
    autocallUsd,
    knockOutShockPct,
    knockOutUsd,
    strikeShockPct,
    strikeUsd,
    series.templateKind,
    padL,
    plotW,
  ]);

  const quickStops = useMemo(() => {
    const stops: Array<{ label: string; shock: number }> = [
      { label: `${MINUS}45% Crash`, shock: -45 },
    ];
    if (barrierShockPct !== null && barrierShockPct >= -58 && barrierShockPct <= 95) {
      stops.push({ label: `KI $${barrierUsd.toFixed(0)}`, shock: Math.round(barrierShockPct) });
    }
    stops.push({ label: "Spot Today", shock: 0 });
    if (knockOutShockPct !== null && knockOutShockPct >= -58 && knockOutShockPct <= 95) {
      stops.push({ label: `KO $${knockOutUsd.toFixed(0)}`, shock: Math.round(knockOutShockPct) });
    } else if (
      strikeShockPct !== null &&
      strikeShockPct >= -58 &&
      strikeShockPct <= 95 &&
      Math.abs(strikeShockPct) > 2
    ) {
      stops.push({ label: `Strike $${strikeUsd.toFixed(0)}`, shock: Math.round(strikeShockPct) });
    }
    stops.push({ label: "+60% Rally", shock: 60 });
    return stops;
  }, [barrierShockPct, barrierUsd, knockOutShockPct, knockOutUsd, strikeShockPct, strikeUsd]);

  const handleRunLazerObserve = async () => {
    if (onOpenObserveSheet) {
      onOpenObserveSheet();
      return;
    }
    if (!onObserveLazer || submitting) return;
    const res = await onObserveLazer({
      kind: "observeAutocallOrBreaker",
      seriesId: series.seriesId,
      actionCode: series.templateKind === TEMPLATE_MBASIS_SOL ? 1 : 0,
      fundingAprBps: series.templateKind === TEMPLATE_MBASIS_SOL ? -5_500 : undefined,
    });
    setLazerResult(res);
  };

  const activeTransition =
    LAZER_STATUS_TRANSITIONS[previewStatusIdx] ?? LAZER_STATUS_TRANSITIONS[series.status]!;

  return (
    <section className="structured-scrubber-panel" aria-label="Payoff outcome scrubber">
      {(!hideHeader || isDesk) && (
        <div className="structured-scrubber-head">
          <div className="structured-scrubber-title-col">
            <div className="structured-scrubber-meta-line">
              {!hideHeader && <h2 className="structured-panel-title">{series.title}</h2>}
              <span className="chip chip-zenith">
                {statusChipLabel}
              </span>
              {isDesk && (
                <span className="label-meta num">
                  {series.institutionalName}
                  {barrierUsd > 0
                    ? ` \u00B7 KI $${barrierUsd.toFixed(0)} (${series.knockInTriggered ? "Triggered" : "Armed"})`
                    : ""}
                  {knockOutUsd > 0
                    ? ` \u00B7 KO Barrier $${knockOutUsd.toFixed(0)} (${series.knockOutTriggered ? "Knocked Out" : "Live"})`
                    : ""}
                  {autocallUsd > 0
                    ? ` \u00B7 Autocall $${autocallUsd.toFixed(0)} (Obs ${series.obsIndex}/${series.obsCount})`
                    : ""}
                  {series.templateKind === TEMPLATE_CLN
                    ? ` \u00B7 DCR: ${series.dcrTriggered ? "Triggered" : "Clear"}`
                    : ""}
                </span>
              )}
            </div>
            {!hideHeader && <p className="structured-panel-sub">{series.subtitle}</p>}
          </div>
        </div>
      )}

      {/* Predict-Style Single-Row Chart Toolbar (Quick Stops / Mode Toggle Left + Inline Readout Right) */}
      <div className="structured-chart-toolbar">
        {chartMode === "payoff" ? (
          <div className="structured-quick-stops" role="group" aria-label="Expiry scenario presets">
            {quickStops.map((st) => (
              <button
                key={st.label}
                type="button"
                className={`structured-tf-btn ${shockPct === st.shock ? "is-active" : ""}`}
                onClick={() => setShockPct(st.shock)}
              >
                {st.label}
              </button>
            ))}
          </div>
        ) : (
          <div className="structured-inline-readout num">
            <span className="structured-inline-spot">
              Live {assetTicker}-PERP Market Feed
            </span>
          </div>
        )}

        <div className="structured-chart-toolbar-right">
          {chartMode === "payoff" && (
            <div className="structured-inline-readout num">
              <span className="structured-inline-spot">
                {assetTicker}{" "}
                <RollingNum
                  value={scrubbedSpotUsd}
                  prefix="$"
                  format={{
                    maximumFractionDigits: scrubbedSpotUsd >= 1000 ? 0 : scrubbedSpotUsd < 1 ? 4 : 2,
                    minimumFractionDigits: scrubbedSpotUsd >= 1000 ? 0 : 2,
                  }}
                />
                <span className="structured-readout-delta">
                  {" "}({shockPct >= 0 ? "+" : MINUS}
                  {Math.abs(shockPct)}%)
                </span>
              </span>
              <span className="structured-inline-sep" aria-hidden="true">&middot;</span>
              <span className={`structured-inline-payout ${scrubbedPnlUsd >= 0 ? "tone-zenith" : "tone-nadir"}`}>
                <RollingNum value={scrubbedPayoutUsd} prefix="$" format={{ maximumFractionDigits: 0 }} />
                <span className="structured-readout-delta">
                  {" "}({scrubbedReturnPct >= 0 ? "+" : MINUS}
                  {Math.abs(scrubbedReturnPct).toFixed(1)}%)
                </span>
              </span>
            </div>
          )}

          {onChartModeChange && (
            <div className="structured-quick-stops" role="group" aria-label="Chart view switcher">
              <button
                type="button"
                className={`structured-tf-btn ${chartMode === "payoff" ? "is-active" : ""}`}
                onClick={() => onChartModeChange("payoff")}
              >
                Payoff
              </button>
              <button
                type="button"
                className={`structured-tf-btn ${chartMode === "live" ? "is-active" : ""}`}
                onClick={() => onChartModeChange("live")}
              >
                Live Chart
              </button>
            </div>
          )}
        </div>
      </div>

      {chartMode === "live" && liveChartSlot ? (
        <div className="structured-live-chart-frame">{liveChartSlot}</div>
      ) : (
        <>
      {/* Crisp Token-Colored SVG Payoff Curve (Predict Right Y-Axis + Soft Area Gradient) */}
      <div className="structured-svg-frame">
        <svg
          viewBox={`0 0 ${vbW} ${vbH}`}
          className="structured-payoff-svg"
          role="img"
          aria-label={`Expiry payoff curve for ${series.title}`}
        >
          <defs>
            <clipPath id={`gain-${clipId}`}>
              <rect x={padL} y={padT} width={plotW} height={Math.max(0, parY - padT)} />
            </clipPath>
            <clipPath id={`loss-${clipId}`}>
              <rect x={padL} y={parY} width={plotW} height={Math.max(0, padT + plotH - parY)} />
            </clipPath>
            <linearGradient id={`gain-fill-${clipId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--zenith)" stopOpacity={0.22} />
              <stop offset="100%" stopColor="var(--zenith)" stopOpacity={0.01} />
            </linearGradient>
            <linearGradient id={`loss-fill-${clipId}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--nadir)" stopOpacity={0.02} />
              <stop offset="100%" stopColor="var(--nadir)" stopOpacity={0.18} />
            </linearGradient>
          </defs>

          {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
            const y = padT + frac * plotH;
            return (
              <line
                key={frac}
                x1={padL}
                y1={y}
                x2={padL + plotW}
                y2={y}
                stroke="var(--line-1)"
                strokeWidth={1}
              />
            );
          })}
          <line
            x1={padL}
            y1={parY}
            x2={padL + plotW}
            y2={parY}
            stroke="var(--line-2)"
            strokeDasharray="4 4"
            strokeWidth={1}
          />

          <text x={padL + plotW + 10} y={padT + 4} textAnchor="start" className="structured-svg-label">
            ${Math.round(maxPayout).toLocaleString("en-US")}
          </text>
          <text x={padL + plotW + 10} y={parY + 4} textAnchor="start" className="structured-svg-label">
            Par
          </text>
          <text x={padL + plotW + 10} y={padT + plotH + 4} textAnchor="start" className="structured-svg-label">
            ${Math.round(minPayout).toLocaleString("en-US")}
          </text>

          {placedMarkers.map((m) => (
            <g key={m.key}>
              <line
                x1={m.x}
                y1={padT}
                x2={m.x}
                y2={padT + plotH}
                stroke={m.stroke}
                strokeDasharray="3 3"
                strokeWidth={1.15}
              />
              <text x={m.tx} y={m.ty} textAnchor={m.anchor} className={m.cls}>
                {m.label}
              </text>
            </g>
          ))}

          {areaPath && (
            <>
              <path
                d={areaPath}
                fill={`url(#gain-fill-${clipId})`}
                clipPath={`url(#gain-${clipId})`}
              />
              <path
                d={areaPath}
                fill={`url(#loss-fill-${clipId})`}
                clipPath={`url(#loss-${clipId})`}
              />
            </>
          )}

          {polylinePath && (
            <>
              <path
                d={polylinePath}
                fill="none"
                stroke="var(--zenith)"
                strokeWidth={2}
                clipPath={`url(#gain-${clipId})`}
              />
              <path
                d={polylinePath}
                fill="none"
                stroke="var(--nadir)"
                strokeWidth={2}
                clipPath={`url(#loss-${clipId})`}
              />
            </>
          )}

          <line
            x1={activeX}
            y1={padT}
            x2={activeX}
            y2={padT + plotH}
            stroke="var(--line-3)"
            strokeDasharray="3 3"
            strokeWidth={1}
          />
          <circle
            cx={activeX}
            cy={activeY}
            r={4.5}
            fill={scrubbedPnlUsd >= 0 ? "var(--zenith)" : "var(--nadir)"}
            stroke="var(--surface-2)"
            strokeWidth={2}
          />

          {/* Right Y-Axis Active Payout Pill (Matches Predict 64% TradingView Axis Pill) */}
          <g transform={`translate(${padL + plotW + 6}, ${Math.max(padT + 10, Math.min(padT + plotH - 10, activeY)) - 10})`}>
            <rect
              x={0}
              y={0}
              width={66}
              height={20}
              rx={5}
              fill={scrubbedPnlUsd >= 0 ? "var(--zenith)" : "var(--nadir)"}
            />
            <text x={33} y={13.5} textAnchor="middle" className="structured-svg-axis-pill-text">
              ${Math.round(scrubbedPayoutUsd).toLocaleString("en-US")}
            </text>
          </g>

          {[-60, -30, 0, 40, 100].map((tick) => (
            <text
              key={tick}
              x={mapX(tick)}
              y={padT + plotH + 19}
              textAnchor={tick === -60 ? "start" : tick === 100 ? "end" : "middle"}
              className="structured-svg-label"
            >
              {tick === 0
                ? `$${spotRefUsd.toFixed(0)} (Today)`
                : `${tick > 0 ? "+" : MINUS}${Math.abs(tick)}%`}
            </text>
          ))}
        </svg>
      </div>

      {/* Whisper-Clean Inline Expiry Slider Directly Under Chart (Zero Heavy Container Box) */}
      <div className="structured-slider-inline">
        <label htmlFor="sol-expiry-slider" className="structured-slider-caption">
          {assetTicker} Price at Expiry ({MINUS}60% to +100%)
        </label>
        <input
          id="sol-expiry-slider"
          type="range"
          min={-60}
          max={100}
          step={1}
          value={shockPct}
          aria-label={`${assetTicker} Price at Expiry scenario percent`}
          className="structured-range-input"
          onChange={(e) => setShockPct(Number(e.target.value))}
        />
      </div>
        </>
      )}

      {/* Compact 1-Row Interactive Expiry Outcome Strip + Single Active Explanation */}
      <div
        className="structured-outcomes-shell"
        role="region"
        aria-label="Plain-English payout scenarios"
      >
        <div className="structured-outcomes-strip">
          {outcomes.map((card, idx) => {
            const idLow = card.id.toLowerCase();
            const titleLow = card.title.toLowerCase();
            const targetShock =
              idLow.includes("crash") || idLow.includes("ki") || idLow.includes("drop") || titleLow.includes("crash") || titleLow.includes("knock-in")
                ? -45
                : idLow.includes("rally") || idLow.includes("early") || idLow.includes("bull") || idLow.includes("ko") || idLow.includes("cap") || titleLow.includes("rally") || titleLow.includes("surge") || titleLow.includes("early")
                  ? 45
                  : idx === 0
                    ? -45
                    : idx === 2
                      ? 45
                      : 0;
            return (
              <button
                key={card.id}
                type="button"
                className={`structured-outcome-pill ${card.isActive ? `is-active tone-border-${card.tone}` : ""}`}
                aria-pressed={card.isActive}
                onClick={() => setShockPct(targetShock)}
              >
                <div className="structured-outcome-pill-top">
                  <span className="structured-outcome-title">{card.title}</span>
                  <span className="label-meta num">{card.conditionLabel}</span>
                </div>
                <div className="structured-outcome-pill-nums">
                  <span className="structured-outcome-payout num">
                    <RollingNum value={card.payoutUsd} prefix="$" format={{ maximumFractionDigits: 0 }} />
                  </span>
                  <span className={`num structured-outcome-ret tone-${card.tone}`}>{card.returnLabel}</span>
                </div>
              </button>
            );
          })}
        </div>
        {(() => {
          const activeCard = outcomes.find((c) => c.isActive) ?? outcomes[1] ?? outcomes[0];
          if (!activeCard) return null;
          return (
            <p className="structured-outcome-active-note">
              <strong>{activeCard.title} ({activeCard.conditionLabel}):</strong> {activeCard.description}
            </p>
          );
        })()}
      </div>

      {/* Pyth Lazer Observation & Status Transitions (0..=9) */}
      {isDesk && (
        <div
          className="structured-lazer-stepper"
          role="region"
          aria-label="Pyth Lazer observation stepper"
        >
          <div className="structured-lazer-head">
            <div className="structured-lazer-title-group">
              <Radio size={15} aria-hidden="true" />
              <div>
                <h3 className="structured-section-subhead">
                  {isXray
                    ? "Pyth Lazer Observation Stepper (0x83)"
                    : "Oracle Check & Lifecycle Transitions"}
                </h3>
                <p className="label-meta num">
                  Status {series.status}: {statusChipLabel} {"\u00B7"} Checkpoint {series.obsIndex}/
                  {series.obsCount} {"\u00B7"} Next {formatTimeUntil(series.nextObsTsS)}
                </p>
              </div>
            </div>

            {(onOpenObserveSheet || onObserveLazer) && (
              <button
                type="button"
                className="btn btn-sm"
                disabled={submitting}
                onClick={() => void handleRunLazerObserve()}
              >
                {isXray ? "Run Lazer Observe (0x83)" : "Run Oracle Check"}
              </button>
            )}
          </div>

          <div className="structured-status-track" role="tablist" aria-label="Note status transitions 0 to 9">
            {LAZER_STATUS_TRANSITIONS.map((st) => {
              const isCurrent = st.status === series.status;
              const isSelected = st.status === previewStatusIdx;
              return (
                <button
                  key={st.status}
                  type="button"
                  role="tab"
                  aria-selected={isSelected}
                  className={`structured-status-node ${isCurrent ? "is-current" : ""} ${isSelected ? "is-selected" : ""}`}
                  onClick={() => setPreviewStatusIdx(st.status)}
                >
                  <span className="num">{st.status}</span>
                  <span>{st.label}</span>
                </button>
              );
            })}
          </div>

          <div className="structured-lazer-detail">
            <span>
              <strong>
                {activeTransition.status}. {activeTransition.label}:
              </strong>{" "}
              {activeTransition.trigger}
            </span>
            {lazerResult && (
              <span className="label-meta num tone-zenith">
                {lazerResult.summary} ({lazerResult.opcodeHex})
              </span>
            )}
          </div>
        </div>
      )}

      {/* Desk & X-Ray Strategy Composition (6-Leg Greeks, OptionSeriesState, OpAmmPoolState, Isolation) */}
      {!isSimple && (
        <div className="structured-xray-shell">
          <button
            type="button"
            className="structured-xray-toggle"
            aria-expanded={showProtocolChain}
            onClick={() => setLocalDetailsOpen((prev) => !prev)}
          >
            <span className="structured-xray-toggle-left">
              {showProtocolChain ? (
                <ChevronDown size={15} aria-hidden="true" />
              ) : (
                <ChevronRight size={15} aria-hidden="true" />
              )}
              <span>
                {isXray
                  ? `Under-the-Hood Protocol Chain (${series.legs.length} Atomic Legs · series_margin_pda)`
                  : `6-Leg Strategy & Option Greeks (${series.legs.length} Legs)`}
              </span>
            </span>
            <span className="label-meta">
              {isXray ? "X-Ray (0x80..0x86)" : "Desk View"}
            </span>
          </button>

          {showProtocolChain && (
            <div className="structured-xray-body">
              <div className="hairline-list" role="list" aria-label="Structured note legs">
                {series.legs.map((leg) => (
                  <div
                    key={leg.index}
                    role="listitem"
                    className={`hairline-row structured-leg-row ${leg.extinguished ? "is-extinguished" : ""}`}
                  >
                    <div>
                      <div className="structured-leg-label">{leg.label}</div>
                      <div className="label-meta">
                        Leg {leg.index + 1} {"\u00B7"} {leg.legKindLabel}
                      </div>
                    </div>
                    <div className="structured-leg-stats num">
                      <span>{(leg.survivalWeightBps / 100).toFixed(0)}% wt</span>
                      <span className="label-meta">
                        spread {leg.baseSpreadBps + leg.advSelBps} bps {"\u00B7"} fair $
                        {(Number(leg.q64FairUsdMicro) / 1_000_000).toFixed(3)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>

              <div className="structured-xray-telemetry-grid">
                {series.optionSeries && (
                  <div className="structured-xray-section">
                    <div className="structured-xray-card-head">
                      <span>OptionSeriesState {"\u00B7"} Q64.64 Greeks</span>
                    </div>
                    <div className="hairline-list">
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Mark IV / Skew</span>
                        <span className="num">
                          {(series.optionSeries.markIvBps / 100).toFixed(1)}% /{" "}
                          {series.optionSeries.impliedSkewBps} bps
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Delta / Gamma</span>
                        <span className="num">
                          {formatQ64Greek(series.optionSeries.deltaQ64)} /{" "}
                          {formatQ64Greek(series.optionSeries.gammaQ64, 4)}
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Vega / Theta</span>
                        <span className="num">
                          {formatQ64Greek(series.optionSeries.vegaQ64)} /{" "}
                          {formatQ64Greek(series.optionSeries.thetaQ64)}
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Barrier DI Put Mark</span>
                        <span className="num">
                          ${(Number(series.optionSeries.barrierDiPutMarkMicro) / 1_000_000).toFixed(2)}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                {isXray && (
                  <div className="structured-xray-section">
                    <div className="structured-xray-card-head">
                      <Lock size={14} aria-hidden="true" />
                      <span>Custody Isolation &amp; Breaker (0x81 / 0x83)</span>
                    </div>
                    <div className="hairline-list">
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">StructuredNoteSeries</span>
                        <span className="mono">{truncateAddr(series.pubkey)}</span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">series_margin_pda</span>
                        <span className="mono">{truncateAddr(series.marginAccount)}</span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Classic SPL Mint</span>
                        <span className="mono">{truncateAddr(series.receiptMint)}</span>
                      </div>
                      {series.templateKind === 0 ? (
                        <div className="hairline-row structured-kv-row">
                          <span className="kv-k">8h Funding Breaker</span>
                          <span className={series.circuitBreakerTripped ? "tone-nadir num" : "tone-zenith num"}>
                            {series.circuitBreakerTripped ? (
                              <>
                                <ShieldAlert size={13} aria-hidden="true" /> Tripped (16h)
                              </>
                            ) : (
                              <>
                                <ShieldCheck size={13} aria-hidden="true" /> {series.negFundingStreak8h}/2 streak
                              </>
                            )}
                          </span>
                        </div>
                      ) : (
                        <div className="hairline-row structured-kv-row">
                          <span className="kv-k">Next ObserveAutocall (0x83)</span>
                          <span className="num">
                            Obs {series.obsIndex}/{series.obsCount} {"\u00B7"} {formatTimeUntil(series.nextObsTsS)}
                          </span>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {isXray && pool && (
                  <div className="structured-xray-section">
                    <div className="structured-xray-card-head">
                      <span>OpAmmPoolState {"\u00B7"} SVI (0x80 / 0x86)</span>
                    </div>
                    <div className="hairline-list">
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">SVI (a, b, rho)</span>
                        <span className="mono">
                          {pool.sviA.toFixed(3)}, {pool.sviB.toFixed(3)}, {pool.sviRho.toFixed(2)}
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">SVI (m, sigma)</span>
                        <span className="mono">
                          {pool.sviM.toFixed(3)}, {pool.sviSigma.toFixed(2)}
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Tail / Pin Penalty</span>
                        <span className="mono">
                          k_tail {pool.kappaTailBps} bps {"\u00B7"} k_pin {pool.kappaPinE5}e-5
                        </span>
                      </div>
                      <div className="hairline-row structured-kv-row">
                        <span className="kv-k">Underwritten / Saved</span>
                        <span className="mono">
                          {formatCompactUsd(BigInt(pool.totalNotionalUnderwrittenMicro))} /{" "}
                          {formatCompactUsd(BigInt(pool.totalUserDiscountMicro))}
                        </span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
