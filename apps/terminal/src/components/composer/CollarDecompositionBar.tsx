import React, { useMemo } from "react";
import {
  computeTailHazardRateQ64,
  decomposeTranchedCollarMicro,
  normalPdfCdfQ64,
} from "@meridian/sdk/math";
import { ONE_Q64, q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ExtendedMarketDto, VaultSummaryDto } from "../../engine/apiTypes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { EM_DASH, formatUsd } from "../../utils/numFormat";
import { Num } from "../ui/Num";

export interface CollarDecompositionBarProps {
  market: ExtendedMarketDto;
  juniorTailVault: VaultSummaryDto | null;
  lots: bigint;
  entryPriceBps: number;
  floorBps: number;
  onChangeFloorBps: (floorBps: number) => void;
  xrayMode?: boolean;
}

export interface ComputedCollarMetrics {
  cTraderMicro: bigint;
  cTailMicro: bigint;
  cShortMicro: bigint;
  floorBps: number;
  liqTriggerBps: number;
  leverageX: number;
  annualizedAprPct: number;
}

/**
 * Shared 2x..10x Collar floor bounds (`L = p0 / (p0 - floor)`) used identically by
 * `CollarDecompositionBar`, `TradeComposer`, and `MeridianCanvas`.
 */
export function getCollarFloorBounds(entryPriceBps: number): {
  p0: number;
  minFloorBps: number;
  maxFloorBps: number;
} {
  const p0 = Math.max(800, Math.min(9_500, Math.round(entryPriceBps)));
  const minFloorBps = Math.max(100, Math.round(p0 * 0.5));
  const maxFloorBps = Math.max(minFloorBps, Math.min(p0 - 250, Math.round(p0 * 0.9)));
  return { p0, minFloorBps, maxFloorBps };
}

export function clampCollarFloorBps(entryPriceBps: number, floorBps: number): number {
  const { minFloorBps, maxFloorBps } = getCollarFloorBounds(entryPriceBps);
  return Math.max(minFloorBps, Math.min(maxFloorBps, Math.round(floorBps)));
}

/**
 * Compute live Collar 3-way decomposition and tail hazard funding rate from real `ammScoreZQ64`.
 */
export function evaluateLiveCollarMetrics(params: {
  market: ExtendedMarketDto;
  juniorTailVault: VaultSummaryDto | null;
  lots: bigint;
  entryPriceBps: number;
  floorBps: number;
}): ComputedCollarMetrics | null {
  const { market, juniorTailVault, lots, entryPriceBps, floorBps } = params;
  if (lots <= 0n) return null;
  const { p0 } = getCollarFloorBounds(entryPriceBps);
  const clampedFloor = clampCollarFloorBps(p0, floorBps);
  const quote = decomposeTranchedCollarMicro(lots, p0, clampedFloor, 200);
  if (!quote) return null;

  const nowSec = Math.floor(Date.now() / 1000);
  const tauRem = BigInt(Math.max(60, (market.expiryTsS || nowSec + 86_400) - nowSec));
  const scoreZ = market.ammScoreZQ64 ? BigInt(market.ammScoreZQ64) : 0n;
  const { phiQ64 } = normalPdfCdfQ64(scoreZ);

  const totalEq = juniorTailVault ? BigInt(juniorTailVault.totalEquityMicroUsdc) : 0n;
  const lockedExp = juniorTailVault ? BigInt(juniorTailVault.lockedExposureMicroUsdc) : 0n;
  const utilBps =
    totalEq > 0n ? Math.min(10_000, Number((lockedExp * 10_000n) / totalEq)) : 0;

  const hazardRateQ64 = computeTailHazardRateQ64(
    ONE_Q64 / 864_000n,
    phiQ64,
    tauRem,
    Math.max(50, p0 - quote.floorBps),
    utilBps,
    juniorTailVault?.maxUtilizationBps ?? 8_000
  );
  const annualizedAprPct = q64ToDisplayNumber(hazardRateQ64 * 31_536_000n, 10_000n) * 100;

  return {
    cTraderMicro: quote.cTraderMicro,
    cTailMicro: quote.cTailMicro,
    cShortMicro: quote.cShortMicro,
    floorBps: quote.floorBps,
    liqTriggerBps: quote.liqTriggerBps,
    leverageX: quote.leverageBps / 10_000,
    annualizedAprPct,
  };
}

/**
 * Real-time $1.00 hairline decomposition bar for Tranched Collar positions:
 * `[You | Tail Vault | Counterparty] = 100.0c` using live `ammScoreZQ64` hazard math.
 */
export const CollarDecompositionBar: React.FC<CollarDecompositionBarProps> = ({
  market,
  juniorTailVault,
  lots,
  entryPriceBps,
  floorBps,
  onChangeFloorBps,
  xrayMode = false,
}) => {
  const depthRail = useDepthRail();
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : true;
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const { p0, minFloorBps, maxFloorBps } = getCollarFloorBounds(entryPriceBps);
  const clampedFloor = clampCollarFloorBps(p0, floorBps);

  const metrics = useMemo(
    () =>
      evaluateLiveCollarMetrics({
        market,
        juniorTailVault,
        lots: lots > 0n ? lots : 1n,
        entryPriceBps: p0,
        floorBps: clampedFloor,
      }),
    [market, juniorTailVault, lots, p0, clampedFloor]
  );

  const youCents = metrics ? (p0 - metrics.floorBps) / 100 : 0;
  const tailCents = metrics ? metrics.floorBps / 100 : 0;
  const shortCents = (10_000 - p0) / 100;
  const sumCents = Math.max(1, youCents + tailCents + shortCents);
  const youW = Math.max(1, (youCents / sumCents) * 100);
  const tailW = Math.max(1, (tailCents / sumCents) * 100);
  const shortW = Math.max(0, 100 - youW - tailW);

  // Clipped payoff SVG geometry (viewBox 280 x 80): flat floor at left, capped loss between floor & entry, upside to 100c
  const svgW = 280;
  const svgH = 80;
  const padX = 10;
  const plotW = svgW - padX * 2;
  const zeroY = 48;
  const floorY = 68;
  const topY = 12;
  const xFloor = padX + (clampedFloor / 10_000) * plotW;
  const xEntry = padX + (p0 / 10_000) * plotW;
  const xRight = padX + plotW;
  const maxLossMicro = metrics && lots > 0n ? metrics.cTraderMicro : 0n;

  return (
    <div className="collar-payoff-box">
      <div className="kv-row">
        <span className="pane-heading">
          {metrics
            ? `Max loss ${formatUsd(maxLossMicro)} \u00B7 no liquidation`
            : "Protected Collar"}
        </span>
        {metrics && (
          <span className="chip chip-gold num">{`${metrics.leverageX.toFixed(1)}\u00D7`}</span>
        )}
      </div>

      {/* Crisp SVG Clipped-Payoff Visualization (all colors via CSS tokens — zero hex) */}
      <svg
        viewBox={`0 0 ${svgW} ${svgH}`}
        width="100%"
        height="76"
        role="img"
        aria-label="Protected collar clipped payoff curve"
      >
        {/* Zero PnL reference line */}
        <line
          x1={padX}
          y1={zeroY}
          x2={xRight}
          y2={zeroY}
          stroke="var(--line-2)"
          strokeWidth="1"
          strokeDasharray="3 3"
        />
        {/* Capped loss zone fill */}
        <polygon
          points={`${padX},${zeroY} ${xEntry},${zeroY} ${xFloor},${floorY} ${padX},${floorY}`}
          fill="var(--no-t16)"
        />
        {/* Upside gain zone fill */}
        <polygon
          points={`${xEntry},${zeroY} ${xRight},${zeroY} ${xRight},${topY}`}
          fill="var(--yes-t16)"
        />
        {/* Flat capped floor segment */}
        <line
          x1={padX}
          y1={floorY}
          x2={xFloor}
          y2={floorY}
          stroke="var(--no)"
          strokeWidth="2"
        />
        {/* Sloped loss segment from floor to entry */}
        <line
          x1={xFloor}
          y1={floorY}
          x2={xEntry}
          y2={zeroY}
          stroke="var(--no)"
          strokeWidth="2"
        />
        {/* Upside segment from entry to 100c */}
        <line
          x1={xEntry}
          y1={zeroY}
          x2={xRight}
          y2={topY}
          stroke="var(--yes)"
          strokeWidth="2"
        />
        {/* Floor vertical marker & gold handle */}
        <line
          x1={xFloor}
          y1={topY}
          x2={xFloor}
          y2={floorY}
          stroke="var(--gold)"
          strokeWidth="1"
          strokeDasharray="2 2"
        />
        <circle
          cx={xFloor}
          cy={floorY}
          r="4.5"
          fill="var(--gold)"
          stroke="var(--bg-2)"
          strokeWidth="1.5"
        />
        <circle
          cx={xEntry}
          cy={zeroY}
          r="3"
          fill="var(--ink-1)"
        />
      </svg>

      <div className="kv-row">
        <span className="kv-k">Price Floor (Max Loss)</span>
        <Num value={`${(clampedFloor / 100).toFixed(1)}\u00A2`} tone="signal" />
      </div>

      <input
        type="range"
        className="range-slider"
        aria-label="Collar floor price"
        min={minFloorBps}
        max={maxFloorBps}
        step={25}
        value={clampedFloor}
        onChange={(e) => onChangeFloorBps(Number(e.target.value))}
      />

      {/* Hairline $1.00 = [You | Protection Pool | Counterparty] */}
      <div className="collar-bar" aria-label="Collateral backing breakdown">
        <svg
          viewBox="0 0 100 8"
          width="100%"
          height="8"
          preserveAspectRatio="none"
          role="img"
          aria-label="Collateral backing proportions"
        >
          <rect x={0} y={0} width={youW} height={8} rx={2} fill="var(--noon)" />
          <rect x={youW} y={0} width={tailW} height={8} fill="var(--o1)" />
          <rect x={youW + tailW} y={0} width={shortW} height={8} rx={2} fill="var(--line-3)" />
        </svg>
      </div>

      {isDesk && (
        <>
          <div className="collar-legend">
            <div>
              <div className="kv-k">You</div>
              <Num value={`${youCents.toFixed(1)}\u00A2`} tone="signal" />
            </div>
            <div>
              <div className="kv-k">Protection Pool</div>
              <Num value={`${tailCents.toFixed(1)}\u00A2`} tone="secondary" />
            </div>
            <div>
              <div className="kv-k">Counterparty</div>
              <Num value={`${shortCents.toFixed(1)}\u00A2`} tone="muted" />
            </div>
          </div>

          <div className="kv-list">
            <div className="kv-row">
              <span className="kv-k">Auto-Close Price</span>
              <Num
                value={metrics ? `${(metrics.liqTriggerBps / 100).toFixed(1)}\u00A2` : EM_DASH}
                tone="down"
              />
            </div>
            <div className="kv-row">
              <span className="kv-k">Boost Fee (APR)</span>
              <Num
                value={metrics ? `${metrics.annualizedAprPct.toFixed(1)}% APR` : EM_DASH}
                tone="secondary"
              />
            </div>
            <div className="kv-row">
              <span className="kv-k">Total backing</span>
              <Num value={"100.0\u00A2"} tone="muted" />
            </div>
          </div>
        </>
      )}

      {isXray && (
        <div className="xray-block">
          op=0x32 OpenTranchedCollar · floorBps={clampedFloor} · ammScoreZ={market.ammScoreZQ64}
        </div>
      )}
    </div>
  );
};
