import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import type * as SdkSpanMod from "../../engine/sdkSpan";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { telemetryStore } from "../../engine/telemetryStore";
import { computePortfolioPnlAtSpot, type ScoreZFn } from "../../utils/chartMath";
import { MINUS, formatUsd, q64MicroToUsd } from "../../utils/numFormat";

export interface PayoffGhostOverlayProps {
  market: ExtendedMarketDto | null;
  allMarkets: readonly ExtendedMarketDto[];
  margin: ExtendedMarginResponse | null;
  height?: number;
}

const SHOCK_SAMPLES = 48;
const MAX_SHOCK = 0.3;

/**
 * Extracted SVG Cross-Margin Portfolio Payoff View (`~140 LOC`).
 * Visualizes combined Perp + Event binary PnL across -30% to +30% underlying spot moves,
 * highlighting strike cliffs (`{K-, K+}`) and live Stress Sim scrub position.
 */
export const PayoffGhostOverlay: React.FC<PayoffGhostOverlayProps> = ({
  market,
  allMarkets,
  margin,
  height = 500,
}) => {
  const clipUid = useId().replace(/:/g, "");
  const stageRef = useRef<HTMLDivElement | null>(null);
  const posClipId = `perps-payoff-pos-${clipUid}`;
  const negClipId = `perps-payoff-neg-${clipUid}`;

  useEffect(() => {
    if (stageRef.current && height !== 500) {
      stageRef.current.style.height = `${height}px`;
    }
  }, [height]);
  const [scoreFn, setScoreFn] = useState<ScoreZFn | null>(null);
  const [scrubShockBps, setScrubShockBps] = useState<number | null>(
    telemetryStore.scrubShockBps
  );
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    void import("../../engine/sdkSpan").then((m: typeof SdkSpanMod) => {
      if (alive) setScoreFn(() => m.computeOrOracleScoreZQ64);
    });
    const unsub = telemetryStore.registerScrubListener((bps) => {
      setScrubShockBps(bps);
    });
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  const baseSpotUsd = useMemo(() => {
    const snap = telemetryStore.getMarketSnapshot(market?.marketId);
    if (snap?.indexDisplay && snap.indexDisplay > 0) return snap.indexDisplay;
    if (snap?.markDisplay && snap.markDisplay > 0) return snap.markDisplay;
    if (market) {
      const idx = q64MicroToUsd(BigInt(market.indexPriceQ64 || "0"));
      if (idx > 0) return idx;
      const mk = q64MicroToUsd(BigInt(market.markPriceQ64 || "0"));
      if (mk > 0) return mk;
    }
    return 0;
  }, [market]);

  const model = useMemo(() => {
    if (!market || baseSpotUsd <= 0) {
      return { points: [], maxAbsPnl: 1, strikesUsd: [] as number[], hasGroupPositions: false };
    }
    const points: Array<{ shock: number; spot: number; pnlUsd: number }> = [];
    let maxAbsPnl = 1;
    let strikesUsd: number[] = [];
    let hasGroupPositions = false;

    for (let i = 0; i <= SHOCK_SAMPLES; i += 1) {
      const shock = -MAX_SHOCK + (i / SHOCK_SAMPLES) * (2 * MAX_SHOCK);
      const spot = baseSpotUsd * (1 + shock);
      const res = computePortfolioPnlAtSpot({
        spotUsd: spot,
        baseSpotUsd,
        activeMarket: market,
        allMarkets,
        margin,
        scoreFn,
      });
      if (i === 0) {
        strikesUsd = res.strikesUsd;
        hasGroupPositions = res.hasGroupPositions;
      }
      if (Math.abs(res.pnlUsd) > maxAbsPnl) maxAbsPnl = Math.abs(res.pnlUsd);
      points.push({ shock, spot, pnlUsd: res.pnlUsd });
    }
    return { points, maxAbsPnl: maxAbsPnl * 1.15, strikesUsd, hasGroupPositions };
  }, [market, allMarkets, margin, baseSpotUsd, scoreFn]);

  const vbW = 760;
  const vbH = 440;
  const padL = 64;
  const padR = 24;
  const padT = 32;
  const padB = 42;
  const plotW = vbW - padL - padR;
  const plotH = vbH - padT - padB;
  const zeroY = padT + plotH / 2;

  const mapX = (shock: number): number => padL + ((shock + MAX_SHOCK) / (2 * MAX_SHOCK)) * plotW;
  const mapY = (pnlUsd: number): number => zeroY - (pnlUsd / model.maxAbsPnl) * (plotH / 2 - 6);

  const linePath = useMemo(() => {
    if (model.points.length === 0) return "";
    return model.points
      .map((pt, idx) => `${idx === 0 ? "M" : "L"}${mapX(pt.shock).toFixed(1)},${mapY(pt.pnlUsd).toFixed(1)}`)
      .join(" ");
  }, [model.points, model.maxAbsPnl]);

  const activePoint = useMemo(() => {
    if (model.points.length === 0) return null;
    if (hoverIdx !== null && model.points[hoverIdx]) return model.points[hoverIdx]!;
    if (scrubShockBps !== null) {
      const targetShock = scrubShockBps / 10_000;
      const idx = Math.max(
        0,
        Math.min(
          model.points.length - 1,
          Math.round(((targetShock + MAX_SHOCK) / (2 * MAX_SHOCK)) * SHOCK_SAMPLES)
        )
      );
      return model.points[idx] ?? null;
    }
    return model.points[Math.floor(model.points.length / 2)] ?? null;
  }, [model.points, hoverIdx, scrubShockBps]);

  const activeShockPct = activePoint ? activePoint.shock * 100 : 0;
  const activePnlMicro = activePoint ? BigInt(Math.round(activePoint.pnlUsd * 1_000_000)) : 0n;

  return (
    <div ref={stageRef} className="perps-payoff-stage" aria-label="Portfolio P&L curve">
      <div className="perps-payoff-header">
        <div className="perps-payoff-summary">
          <span className="label-meta">Portfolio P&amp;L</span>
          {activePoint && (
            <span className="num perps-payoff-readout">
              <span>
                Spot ${activePoint.spot.toLocaleString("en-US", { maximumFractionDigits: 2 })} (
                {activeShockPct >= 0 ? "+" : MINUS}
                {Math.abs(activeShockPct).toFixed(1)}%)
              </span>
              <span className="tone-muted">{"\u00B7"}</span>
              <span className={activePnlMicro > 0n ? "tone-zenith" : activePnlMicro < 0n ? "tone-nadir" : "tone-secondary"}>
                Net {formatUsd(activePnlMicro, true, 0)}
              </span>
            </span>
          )}
        </div>
        {!model.hasGroupPositions && (
          <span className="label-meta">Open a position to see your P&amp;L curve</span>
        )}
      </div>

      <svg
        viewBox={`0 0 ${vbW} ${vbH}`}
        className="perps-payoff-svg"
        role="img"
        aria-label="Cross-margined portfolio PnL versus underlying spot move"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * vbW;
          const frac = Math.max(0, Math.min(1, (relX - padL) / plotW));
          setHoverIdx(Math.round(frac * SHOCK_SAMPLES));
        }}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <clipPath id={posClipId}>
            <rect x={padL} y={padT} width={plotW} height={plotH / 2} />
          </clipPath>
          <clipPath id={negClipId}>
            <rect x={padL} y={zeroY} width={plotW} height={plotH / 2} />
          </clipPath>
        </defs>

        {/* Horizontal grid & zero PnL baseline */}
        {[-1, -0.5, 0, 0.5, 1].map((mult) => {
          const val = mult * model.maxAbsPnl;
          const y = mapY(val);
          return (
            <g key={mult}>
              <line
                x1={padL}
                y1={y}
                x2={padL + plotW}
                y2={y}
                stroke={mult === 0 ? "var(--line-2)" : "var(--line-1)"}
                strokeWidth={1}
              />
              <text x={padL - 8} y={y + 4} textAnchor="end" className="perps-payoff-axis-text">
                {formatUsd(BigInt(Math.round(val * 1_000_000)), mult !== 0, 0)}
              </text>
            </g>
          );
        })}

        {/* Current spot 0% vertical transit meridian */}
        <line
          x1={mapX(0)}
          y1={padT}
          x2={mapX(0)}
          y2={padT + plotH}
          stroke="var(--noon-focus)"
          strokeDasharray="4 4"
          strokeWidth={1}
        />

        {/* Binary strike cliff vertical markers */}
        {model.strikesUsd.map((strike) => {
          const shock = baseSpotUsd > 0 ? strike / baseSpotUsd - 1 : 0;
          if (shock < -MAX_SHOCK || shock > MAX_SHOCK) return null;
          const sx = mapX(shock);
          const nearRight = sx > padL + plotW - 115;
          return (
            <g key={strike}>
              <line x1={sx} y1={padT} x2={sx} y2={padT + plotH} stroke="var(--o2)" strokeDasharray="3 3" strokeWidth={1} />
              <text
                x={nearRight ? sx - 4 : sx + 4}
                y={padT + 14}
                textAnchor={nearRight ? "end" : "start"}
                className="perps-payoff-strike-text"
              >
                {`Event Target $${strike.toFixed(0)}`}
              </text>
            </g>
          );
        })}

        {/* Positive & negative split curve strokes */}
        {linePath && (
          <>
            <path d={linePath} fill="none" stroke="var(--zenith)" strokeWidth={2.25} clipPath={`url(#${posClipId})`} />
            <path d={linePath} fill="none" stroke="var(--nadir)" strokeWidth={2.25} clipPath={`url(#${negClipId})`} />
          </>
        )}

        {/* Active hover/scrub transit marker */}
        {activePoint && (
          <g>
            <line
              x1={mapX(activePoint.shock)}
              y1={padT}
              x2={mapX(activePoint.shock)}
              y2={padT + plotH}
              stroke="var(--noon-focus)"
              strokeWidth={1}
            />
            <circle
              cx={mapX(activePoint.shock)}
              cy={mapY(activePoint.pnlUsd)}
              r={5}
              fill={activePoint.pnlUsd >= 0 ? "var(--zenith)" : "var(--nadir)"}
              stroke="var(--surface-1)"
              strokeWidth={2}
            />
          </g>
        )}

        {/* Bottom shock axis ticks */}
        {[-0.3, -0.15, 0, 0.15, 0.3].map((sh) => (
          <text key={sh} x={mapX(sh)} y={padT + plotH + 22} textAnchor="middle" className="perps-payoff-axis-text">
            {sh === 0 ? "Spot 0%" : `${sh > 0 ? "+" : MINUS}${Math.round(Math.abs(sh) * 100)}%`}
          </text>
        ))}
      </svg>
    </div>
  );
};
