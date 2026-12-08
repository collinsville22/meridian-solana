import React, { useCallback, useEffect, useRef } from "react";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { parUsdToAprPct } from "../../engine/fundingSwapMath";
import { telemetryStore } from "../../engine/telemetryStore";
import {
  observeCanvasThemeChanges,
  readCanvasTheme,
  type CanvasTheme,
} from "../../utils/canvasTheme";
import { clearRgbaCache, formatCompactVol, toRgba } from "../../utils/chartMath";
import { MINUS, decimalsFromTick } from "../../utils/numFormat";

export interface DepthChartCanvasProps {
  market: ExtendedMarketDto | null;
  height?: number;
}

interface DepthPoint {
  px: number;
  cum: number;
  lots: number;
}

/**
 * Extracted HiDPI 2D stepped bid/ask depth curve canvas (`~215 LOC`).
 * Renders cumulative bid (`--zenith`) and ask (`--nadir`) walls with Solar Noon
 * transit hover crosshair and zero background watermarks.
 */
export const DepthChartCanvas: React.FC<DepthChartCanvasProps> = ({
  market,
  height = 500,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const sizeRef = useRef<{ w: number; h: number; dpr: number }>({ w: 720, h: height, dpr: 1 });
  const themeRef = useRef<CanvasTheme>(readCanvasTheme());
  const hoverRef = useRef<{ x: number; y: number; active: boolean }>({ x: -1, y: -1, active: false });
  const marketRef = useRef(market);
  marketRef.current = market;

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = hostRef.current;
    if (!canvas || !host) return;
    const ctx = canvas.getContext("2d", { alpha: false });
    if (!ctx) return;

    const refreshTheme = () => {
      clearRgbaCache();
      themeRef.current = readCanvasTheme();
    };
    refreshTheme();

    const syncSize = () => {
      const rect = host.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(280, Math.floor(rect.width));
      const h = Math.max(240, Math.floor(rect.height || height));
      if (sizeRef.current.w !== w || sizeRef.current.h !== h || sizeRef.current.dpr !== dpr) {
        sizeRef.current = { w, h, dpr };
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
        telemetryStore.dirtyChart = true;
      }
    };
    syncSize();

    const ro = new ResizeObserver(syncSize);
    ro.observe(host);

    const paint = () => {
      const theme = themeRef.current;
      const { w, h, dpr } = sizeRef.current;
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      ctx.fillStyle = theme.surface1;
      ctx.fillRect(0, 0, w, h);

      const curMkt = marketRef.current;
      const snap = telemetryStore.getMarketSnapshot(curMkt?.marketId);
      const padLeft = 16;
      const padRight = 74;
      const padTop = 36;
      const padBottom = 30;
      const plotW = Math.max(120, w - padLeft - padRight);
      const plotH = Math.max(120, h - padTop - padBottom);

      if (!snap || (snap.bids.length === 0 && snap.asks.length === 0)) {
        ctx.fillStyle = theme.fg3;
        ctx.font = `500 13px ${theme.fontSans}`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        const slotTxt = snap ? ` \u00B7 slot ${snap.slot.toLocaleString("en-US")}` : "";
        ctx.fillText(`Waiting for order book depth${slotTxt}`, w / 2, h / 2);
        ctx.restore();
        return;
      }

      const bids = snap.bids.slice(0, 24);
      const asks = snap.asks.slice(0, 24);
      const tickUnit = snap.tickSizeMicroUsdc ?? curMkt?.tickSizeMicroUsdc ?? 10_000;
      const dec = decimalsFromTick(tickUnit, false);
      const isFundingSwap = Boolean(curMkt?.fundingRate);
      const fundingParUsd =
        curMkt?.fundingRate?.parUsd && curMkt.fundingRate.parUsd > 0
          ? curMkt.fundingRate.parUsd
          : 100;
      const fundingAprUnitUsd =
        curMkt?.fundingRate?.unit100PctMicroUsdc &&
        Number(curMkt.fundingRate.unit100PctMicroUsdc) > 0
          ? Number(curMkt.fundingRate.unit100PctMicroUsdc) / 1_000_000
          : 100;
      const fmtPx = (px: number): string => {
        if (isFundingSwap) {
          const apr = parUsdToAprPct(px, fundingParUsd, fundingAprUnitUsd);
          return `${apr >= 0 ? "+" : MINUS}${Math.abs(apr).toFixed(2)}%`;
        }
        return `$${px.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
      };

      const bestBid = bids[0]?.priceDisplay ?? snap.markDisplay;
      const bestAsk = asks[0]?.priceDisplay ?? snap.markDisplay;
      const midPx = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : snap.markDisplay;

      let bidCum = 0;
      const bidPts: DepthPoint[] = bids
        .map((lvl) => {
          bidCum += lvl.totalLots;
          return { px: lvl.priceDisplay, cum: bidCum, lots: lvl.totalLots };
        })
        .reverse();

      let askCum = 0;
      const askPts: DepthPoint[] = asks.map((lvl) => {
        askCum += lvl.totalLots;
        return { px: lvl.priceDisplay, cum: askCum, lots: lvl.totalLots };
      });

      const maxDepth = Math.max(1, bidPts[0]?.cum ?? 0, askPts[askPts.length - 1]?.cum ?? 0);
      const minPx = bidPts[0]?.px ?? Math.max(0.01, midPx * 0.96);
      const maxPx = askPts[askPts.length - 1]?.px ?? midPx * 1.04;
      const pxSpan = Math.max(1e-6, maxPx - minPx);
      const mapX = (px: number) => padLeft + ((px - minPx) / pxSpan) * plotW;
      const mapY = (cum: number) =>
        padTop + plotH - Math.min(1, cum / (maxDepth * 1.12)) * (plotH - 8);

      // Horizontal depth grid + right rail quantity labels (12px)
      ctx.font = `450 12px ${theme.fontSans}`;
      ctx.textBaseline = "middle";
      for (let i = 0; i <= 4; i += 1) {
        const frac = i / 4;
        const y = Math.round(padTop + frac * plotH) + 0.5;
        ctx.strokeStyle = theme.line1;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
        ctx.stroke();

        const qty = maxDepth * 1.12 * (1 - frac);
        ctx.fillStyle = theme.fg3;
        ctx.textAlign = "right";
        ctx.fillText(formatCompactVol(qty), w - 10, y, padRight - 14);
      }

      // Bid stepped wall (left)
      if (bidPts.length > 0) {
        const gradBid = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
        gradBid.addColorStop(0, toRgba(theme.zenith, 0.24));
        gradBid.addColorStop(1, toRgba(theme.zenith, 0.03));

        ctx.beginPath();
        ctx.moveTo(mapX(bidPts[0]!.px), padTop + plotH);
        for (let i = 0; i < bidPts.length; i += 1) {
          const pt = bidPts[i]!;
          const x = mapX(pt.px);
          const y = mapY(pt.cum);
          if (i === 0) ctx.lineTo(x, y);
          else {
            ctx.lineTo(mapX(bidPts[i - 1]!.px), y);
            ctx.lineTo(x, y);
          }
        }
        ctx.lineTo(mapX(bidPts[bidPts.length - 1]!.px), padTop + plotH);
        ctx.closePath();
        ctx.fillStyle = gradBid;
        ctx.fill();

        ctx.strokeStyle = theme.zenith;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        for (let i = 0; i < bidPts.length; i += 1) {
          const pt = bidPts[i]!;
          const x = mapX(pt.px);
          const y = mapY(pt.cum);
          if (i === 0) ctx.moveTo(x, y);
          else {
            ctx.lineTo(mapX(bidPts[i - 1]!.px), y);
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }

      // Ask stepped wall (right)
      if (askPts.length > 0) {
        const gradAsk = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
        gradAsk.addColorStop(0, toRgba(theme.nadir, 0.24));
        gradAsk.addColorStop(1, toRgba(theme.nadir, 0.03));

        ctx.beginPath();
        ctx.moveTo(mapX(askPts[0]!.px), padTop + plotH);
        for (let i = 0; i < askPts.length; i += 1) {
          const pt = askPts[i]!;
          const x = mapX(pt.px);
          const y = mapY(pt.cum);
          if (i === 0) ctx.lineTo(x, y);
          else {
            ctx.lineTo(x, mapY(askPts[i - 1]!.cum));
            ctx.lineTo(x, y);
          }
        }
        ctx.lineTo(mapX(askPts[askPts.length - 1]!.px), padTop + plotH);
        ctx.closePath();
        ctx.fillStyle = gradAsk;
        ctx.fill();

        ctx.strokeStyle = theme.nadir;
        ctx.lineWidth = 1.75;
        ctx.beginPath();
        for (let i = 0; i < askPts.length; i += 1) {
          const pt = askPts[i]!;
          const x = mapX(pt.px);
          const y = mapY(pt.cum);
          if (i === 0) ctx.moveTo(x, y);
          else {
            ctx.lineTo(x, mapY(askPts[i - 1]!.cum));
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }

      // Mid-spread vertical line + spread pill
      const midX = Math.round(mapX(midPx)) + 0.5;
      ctx.save();
      ctx.strokeStyle = theme.line2;
      ctx.setLineDash([4, 4]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(midX, padTop);
      ctx.lineTo(midX, padTop + plotH);
      ctx.stroke();
      ctx.restore();

      const spread = bestBid > 0 && bestAsk > 0 ? Math.max(0, bestAsk - bestBid) : 0;
      const spreadBps = midPx > 0 ? (spread / midPx) * 10_000 : 0;
      const spreadLabel = isFundingSwap
        ? `Mid ${fmtPx(midPx)} \u00B7 Spread ${((spread / fundingAprUnitUsd) * 10_000).toFixed(0)} bps`
        : `Mid ${fmtPx(midPx)} \u00B7 Spread $${spread.toFixed(dec)} (${spreadBps.toFixed(1)} bps)`;
      ctx.font = `550 12px ${theme.fontSans}`;
      const chipW = Math.ceil(ctx.measureText(spreadLabel).width) + 18;
      const chipX = padLeft;
      ctx.fillStyle = theme.surface3;
      ctx.beginPath();
      ctx.roundRect(chipX, 8, Math.min(chipW, plotW), 22, 6);
      ctx.fill();
      ctx.fillStyle = theme.fg1;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(spreadLabel, chipX + 9, 19, Math.max(40, plotW - 18));

      // Bottom price ticks (12px)
      ctx.font = `450 12px ${theme.fontSans}`;
      ctx.fillStyle = theme.fg3;
      for (let i = 0; i <= 4; i += 1) {
        const frac = i / 4;
        const px = minPx + frac * pxSpan;
        const x = padLeft + frac * plotW;
        ctx.textAlign = i === 0 ? "left" : i === 4 ? "right" : "center";
        ctx.fillText(fmtPx(px), x, padTop + plotH + 16);
      }

      // Interactive Solar Noon transit crosshair on hover
      if (hoverRef.current.active) {
        const hx = hoverRef.current.x;
        const hy = hoverRef.current.y;
        if (hx >= padLeft && hx <= padLeft + plotW && hy >= padTop && hy <= padTop + plotH) {
          const hPx = minPx + ((hx - padLeft) / plotW) * pxSpan;
          const isBid = hPx <= midPx;
          const pts = isBid ? bidPts : askPts;
          let nearest = pts[0];
          let bestDist = Infinity;
          for (const p of pts) {
            const d = Math.abs(p.px - hPx);
            if (d < bestDist) {
              bestDist = d;
              nearest = p;
            }
          }

          ctx.save();
          ctx.strokeStyle = theme.noonFocus;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(Math.round(hx) + 0.5, padTop);
          ctx.lineTo(Math.round(hx) + 0.5, padTop + plotH);
          ctx.stroke();
          ctx.restore();

          if (nearest) {
            const nx = mapX(nearest.px);
            const ny = mapY(nearest.cum);
            const dotColor = isBid ? theme.zenith : theme.nadir;
            ctx.fillStyle = dotColor;
            ctx.beginPath();
            ctx.arc(nx, ny, 4, 0, Math.PI * 2);
            ctx.fill();

            ctx.fillStyle = dotColor;
            ctx.textAlign = "right";
            ctx.font = `550 12px ${theme.fontSans}`;
            const hoverMaxW = Math.max(80, plotW - chipW - 12);
            ctx.fillText(
              `${isBid ? "Bids" : "Asks"} @ ${fmtPx(nearest.px)} \u00B7 Cum ${formatCompactVol(nearest.cum)} contracts`,
              padLeft + plotW,
              19,
              hoverMaxW
            );
          }
        }
      }

      ctx.restore();
    };

    const unregChart = telemetryStore.registerChartPainter(paint);
    const unregTheme = telemetryStore.registerThemeListener(() => {
      refreshTheme();
      telemetryStore.dirtyChart = true;
    });
    const unobsDom = observeCanvasThemeChanges(() => {
      refreshTheme();
      telemetryStore.dirtyChart = true;
    });
    telemetryStore.dirtyChart = true;

    return () => {
      unregChart();
      unregTheme();
      unobsDom();
      ro.disconnect();
    };
  }, [height, market?.marketId]);

  const onPointerMove = useCallback((e: React.PointerEvent<HTMLCanvasElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    hoverRef.current = { x: e.clientX - rect.left, y: e.clientY - rect.top, active: true };
    telemetryStore.dirtyChart = true;
  }, []);

  const onPointerLeave = useCallback(() => {
    hoverRef.current.active = false;
    telemetryStore.dirtyChart = true;
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (host && height !== 500) {
      host.style.height = `${height}px`;
    }
  }, [height]);

  return (
    <div
      ref={hostRef}
      className="perps-depth-host"
      role="img"
      aria-label={`${market?.symbol ?? "Market"} cumulative order book depth chart`}
    >
      <canvas
        ref={canvasRef}
        className="perps-depth-canvas"
        onPointerMove={onPointerMove}
        onPointerLeave={onPointerLeave}
      />
    </div>
  );
};
