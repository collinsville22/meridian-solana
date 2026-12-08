import React, { useEffect, useMemo, useState } from "react";
import { ShieldCheck, X } from "lucide-react";
import type { TradeFillDto, UserRestingOrderDto } from "@meridian/sdk/api-types";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { parUsdToAprPct } from "../../engine/fundingSwapMath";
import {
  telemetryStore,
  type CanvasBookLevel,
  type FillTapeEntry,
} from "../../engine/telemetryStore";
import { useDepthRail } from "../../hooks/useDepthRail";
import {
  MINUS,
  decimalsFromTick,
  formatClockHms,
  formatCompactNumber,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";

export type OrderBookTab = "book" | "trades";

export interface OrderBookDomProps {
  market: ExtendedMarketDto | null;
  rpiOrderCount?: number;
  ownOrders?: readonly UserRestingOrderDto[];
  fills?: readonly TradeFillDto[];
  /** Optional explicit book levels (falls back to live `telemetryStore` snapshot). */
  bids?: readonly CanvasBookLevel[];
  asks?: readonly CanvasBookLevel[];
  defaultTab?: OrderBookTab;
  xrayMode?: boolean;
  onSelectPrice: (priceDisplay: number, side: "BUY" | "SELL") => void;
  onCancelOrder?: (order: UserRestingOrderDto) => Promise<void> | void;
  onCancelLevels?: (side: "BUY" | "SELL", maxTickIdx?: number) => Promise<void> | void;
}

export const BOOK_LEVELS_PER_SIDE = 9;
export const BOOK_ROW_HEIGHT_PX = 22;
export const TRADES_VISIBLE_ROWS = 18;
export const TRADES_ROW_HEIGHT_PX = 24;

interface NormalizedTradeRow {
  id: string;
  tsMs: number;
  side: "BUY" | "SELL";
  priceDisplay: number;
  lots: number;
  usdcNotional: number;
  isOwn: boolean;
  isRpi: boolean;
  isWhale: boolean;
}

function formatCompactUsdDepth(usd: number): string {
  if (!Number.isFinite(usd) || usd <= 0) return "Syncing";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (usd >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${Math.round(usd).toLocaleString("en-US")}`;
}

function normalizeTradeFromDto(t: TradeFillDto, idx: number): NormalizedTradeRow {
  const isPerp = t.outcome === "PERP";
  const px = isPerp ? Number(safeBigInt(t.priceMicro, 0n)) / 1_000_000 : t.priceBps / 10_000;
  const lots = Number(safeBigInt(t.lots, 0n));
  const usdcNotional = px * lots;
  return {
    id: `${t.slot}-${t.tsMs}-${t.lots}-${idx}`,
    tsMs: t.tsMs,
    side: t.side === "buy" ? "BUY" : "SELL",
    priceDisplay: px,
    lots,
    usdcNotional,
    isOwn: false,
    isRpi: Boolean((t as TradeFillDto & { isRpi?: boolean }).isRpi),
    isWhale: usdcNotional >= 25_000,
  };
}

function normalizeTradeFromStore(f: FillTapeEntry): NormalizedTradeRow {
  const usdcNotional = f.usdcNotional > 0 ? f.usdcNotional : f.priceDisplay * f.lots;
  return {
    id: f.id,
    tsMs: f.tsMs,
    side: f.side,
    priceDisplay: f.priceDisplay,
    lots: f.lots,
    usdcNotional,
    isOwn: Boolean(f.isOwn),
    isRpi: Boolean(f.isRpi),
    isWhale: usdcNotional >= 25_000,
  };
}

function matchOwnOrderAtPrice(
  orders: readonly UserRestingOrderDto[],
  priceDisplay: number,
  side: "buy" | "sell",
  tickUnit: number
): UserRestingOrderDto | undefined {
  const tol = Math.max(tickUnit / 1_000_000, 0.0001) * 0.6;
  return orders.find((o) => {
    if (o.side !== side) return false;
    const ordPx = Number(safeBigInt(o.priceMicroUsdc, 0n)) / 1_000_000;
    return Math.abs(ordPx - priceDisplay) <= tol;
  });
}

/**
 * MERIDIAN V3.5 Quantized DOM Order Book (`544px` EXACT, ZERO clipped rows!).
 * Typography: `InterVariable` `13px/22px` `tabular-nums` (unslashed zero `0`, ZERO `JetBrains Mono`).
 * Vertical arithmetic:
 * - 44px Header (clean underline `Order Book | Trades` tabs + `Retail Shield` RPI pill)
 * - 28px Column Header (`Price | Size | Total` — 12px labels)
 * - 9 Asks × 22px = 198px (`--nadir-tint` depth bars, own-order `--noon` marker)
 * - 40px Center Spread Band (Mid price + Spread $X · Y bps)
 * - 9 Bids × 22px = 198px (`--zenith-tint` depth bars, own-order `--noon` marker)
 * - 36px Footer (`Total Depth $X` + `Clear Levels` 0x11 button)
 * Total = 44 + 28 + 198 + 40 + 198 + 36 = 544px EXACT.
 *
 * Trades tab renders 18 whole 24px rows (432px) with own-fill `--noon` dot, Whale/RPI badges, and click-to-fill.
 */
export const OrderBookDom: React.FC<OrderBookDomProps> = ({
  market,
  rpiOrderCount = 0,
  ownOrders = [],
  fills = [],
  bids: propBids,
  asks: propAsks,
  defaultTab = "book",
  xrayMode = false,
  onSelectPrice,
  onCancelOrder,
  onCancelLevels,
}) => {
  const depthRail = useDepthRail();
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const [tab, setTab] = useState<OrderBookTab>(defaultTab);
  const [bookEpoch, setBookEpoch] = useState<number>(0);

  // Subscribe to live Plane 1 telemetry updates with leading + trailing 15Hz throttle (zero dropped final frames)
  useEffect(() => {
    let lastPaintMs = 0;
    let trailingTimer: ReturnType<typeof setTimeout> | null = null;

    const flushBook = () => {
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
        trailingTimer = null;
      }
      lastPaintMs = performance.now();
      setBookEpoch((n) => (n + 1) & 0xffff);
    };

    const unregBook = telemetryStore.registerBookPainter(() => {
      const now = performance.now();
      const elapsed = now - lastPaintMs;
      if (elapsed >= 66) {
        flushBook();
      } else if (trailingTimer === null) {
        trailingTimer = setTimeout(flushBook, Math.max(16, 66 - elapsed));
      }
    });
    const unregFills = telemetryStore.registerFillListener((mId) => {
      if (mId === market?.marketId) {
        flushBook();
      }
    });
    return () => {
      unregBook();
      unregFills();
      if (trailingTimer !== null) {
        clearTimeout(trailingTimer);
      }
    };
  }, [market?.marketId]);

  const snap = telemetryStore.getMarketSnapshot(market?.marketId);
  const rawBids = propBids ?? snap?.bids ?? [];
  const rawAsks = propAsks ?? snap?.asks ?? [];
  const liveRpiCount = Math.max(rpiOrderCount, snap?.rpiOrderCount ?? 0);

  const tickUnit =
    snap?.tickSizeMicroUsdc ??
    (market?.tickSizeMicroUsdc && market.tickSizeMicroUsdc > 0 ? market.tickSizeMicroUsdc : 10_000);
  const priceDec = decimalsFromTick(tickUnit, false);

  const isFundingSwap = Boolean(market?.fundingRate);
  const fundingParUsd =
    market?.fundingRate?.parUsd && market.fundingRate.parUsd > 0 ? market.fundingRate.parUsd : 100;
  const fundingAprUnitUsd =
    market?.fundingRate?.unit100PctMicroUsdc && Number(market.fundingRate.unit100PctMicroUsdc) > 0
      ? Number(market.fundingRate.unit100PctMicroUsdc) / 1_000_000
      : 100;

  const fmtPx = (px: number): string => {
    if (isFundingSwap) {
      const apr = parUsdToAprPct(px, fundingParUsd, fundingAprUnitUsd);
      return `${apr >= 0 ? "+" : MINUS}${Math.abs(apr).toFixed(2)}%`;
    }
    return `$${px.toLocaleString("en-US", {
      minimumFractionDigits: priceDec,
      maximumFractionDigits: priceDec,
    })}`;
  };

  const marketOwnOrders = useMemo(
    () => (market ? ownOrders.filter((o) => o.marketId === market.marketId) : []),
    [market, ownOrders]
  );

  // Build exactly 9 ask levels (ascending, then reversed so best ask sits right above spread)
  const { askSlots, bidSlots, maxCum, bestBid, bestAsk, totalDepthUsd } = useMemo(() => {
    let askCum = 0;
    const topAsks = rawAsks.slice(0, BOOK_LEVELS_PER_SIDE).map((lvl) => {
      askCum += lvl.totalLots;
      return { ...lvl, cumulativeLots: askCum };
    });

    let bidCum = 0;
    const topBids = rawBids.slice(0, BOOK_LEVELS_PER_SIDE).map((lvl) => {
      bidCum += lvl.totalLots;
      return { ...lvl, cumulativeLots: bidCum };
    });

    const maxC = Math.max(1, askCum, bidCum);

    let depthUsd = 0;
    for (const lvl of rawAsks) depthUsd += lvl.priceDisplay * lvl.totalLots;
    for (const lvl of rawBids) depthUsd += lvl.priceDisplay * lvl.totalLots;

    // Pad asks at the top so the best ask is always anchored directly above the spread band
    const reversedAsks = [...topAsks].reverse();
    const askPadded: Array<CanvasBookLevel | null> = [
      ...Array<null>(Math.max(0, BOOK_LEVELS_PER_SIDE - reversedAsks.length)).fill(null),
      ...reversedAsks,
    ];

    // Pad bids at the bottom so best bid is always anchored directly below the spread band
    const bidPadded: Array<CanvasBookLevel | null> = [
      ...topBids,
      ...Array<null>(Math.max(0, BOOK_LEVELS_PER_SIDE - topBids.length)).fill(null),
    ];

    return {
      askSlots: askPadded,
      bidSlots: bidPadded,
      maxCum: maxC,
      bestBid: topBids[0]?.priceDisplay ?? 0,
      bestAsk: topAsks[0]?.priceDisplay ?? 0,
      totalDepthUsd: depthUsd,
    };
  }, [rawAsks, rawBids, bookEpoch]);

  const markFallbackUsd = useMemo(() => {
    if (snap?.markDisplay && snap.markDisplay > 0) return snap.markDisplay;
    if (market?.markPriceQ64) return q64MicroToUsd(safeBigInt(market.markPriceQ64, 0n));
    return 0;
  }, [snap?.markDisplay, market?.markPriceQ64, bookEpoch]);

  const midPx = bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : markFallbackUsd;
  const spreadUsd = bestBid > 0 && bestAsk > 0 ? Math.max(0, bestAsk - bestBid) : 0;
  const spreadBps = midPx > 0 && spreadUsd > 0 ? (spreadUsd / midPx) * 10_000 : 0;

  // Normalize Trades tab rows (exact 18 whole 24px rows); depends on bookEpoch for in-place pushFill mutations
  const tradeRows = useMemo<NormalizedTradeRow[]>(() => {
    const storeFills = snap?.fills ?? [];
    if (storeFills.length > 0) {
      return storeFills.slice(0, TRADES_VISIBLE_ROWS).map(normalizeTradeFromStore);
    }
    const matchingDto = market
      ? fills.filter((f) => f.marketId === market.marketId)
      : fills;
    return matchingDto.slice(0, TRADES_VISIBLE_ROWS).map(normalizeTradeFromDto);
  }, [snap?.fills, fills, market, bookEpoch]);

  const hasOwnBids = marketOwnOrders.some((o) => o.side === "buy");
  const hasOwnAsks = marketOwnOrders.some((o) => o.side === "sell");

  const handleClearLevels = async () => {
    if (!onCancelLevels || marketOwnOrders.length === 0) return;
    if (hasOwnBids) await onCancelLevels("BUY");
    if (hasOwnAsks) await onCancelLevels("SELL");
  };

  return (
    <section className="perps-book-panel" aria-label="Order book and recent trades">
      {/* 44px Header */}
      <div className="perps-book-header">
        <div className="perps-book-tabs" role="tablist" aria-label="Order book view">
          <button
            type="button"
            role="tab"
            aria-selected={tab === "book"}
            className={`perps-book-tab ${tab === "book" ? "is-active" : ""}`}
            onClick={() => setTab("book")}
          >
            Order Book
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === "trades"}
            className={`perps-book-tab ${tab === "trades" ? "is-active" : ""}`}
            onClick={() => setTab("trades")}
          >
            Trades
          </button>
        </div>

        {liveRpiCount > 0 && (
          <span
            className="perps-rpi-pill"
            title={`${liveRpiCount} inside-spread Retail Price Improvement quote(s)`}
          >
            <ShieldCheck size={13} aria-hidden="true" />
            <span>Retail Shield</span>
          </span>
        )}
      </div>

      {/* 28px Column Header (12px labels) */}
      <div className="perps-book-colhead" aria-hidden="true">
        <span>Price</span>
        <span className="col-r">Size</span>
        <span className="col-r">{tab === "book" ? "Total" : "Time"}</span>
      </div>

      {tab === "book" ? (
        <>
          {/* 9 Asks × 22px = 198px */}
          <div
            className="perps-book-side perps-book-asks"
            role="list"
            aria-label="Ask levels"
            data-side="asks"
          >
            {askSlots.map((lvl, idx) => {
              if (!lvl) {
                return (
                  <div
                    key={`ask-empty-${idx}`}
                    className="perps-book-row is-empty"
                    role="listitem"
                    aria-hidden="true"
                  />
                );
              }
              const depthPct = Math.min(100, (lvl.cumulativeLots / maxCum) * 100);
              const ownOrd = matchOwnOrderAtPrice(
                marketOwnOrders,
                lvl.priceDisplay,
                "sell",
                tickUnit
              );
              return (
                <div
                  key={`ask-${lvl.priceTick}-${idx}`}
                  role="listitem"
                  className={`perps-book-row is-ask ${ownOrd ? "has-own" : ""}`}
                  onClick={() => onSelectPrice(lvl.priceDisplay, "BUY")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectPrice(lvl.priceDisplay, "BUY");
                    }
                  }}
                  tabIndex={0}
                  title={`Buy @ ${fmtPx(lvl.priceDisplay)} · Cum ${formatCompactNumber(lvl.cumulativeLots)} contracts${
                    lvl.oraclePeggedLots > 0
                      ? ` · ${formatCompactNumber(lvl.oraclePeggedLots)} oracle-pegged`
                      : ""
                  }`}
                >
                  {ownOrd && <span className="perps-own-tick" aria-label="Your resting ask" />}
                  <svg
                    className="perps-depth-bar is-ask"
                    viewBox="0 0 100 22"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect
                      x={Math.max(0, 100 - depthPct)}
                      y={0}
                      width={depthPct}
                      height={22}
                      className="perps-depth-rect is-ask"
                    />
                  </svg>
                  <span className="perps-book-cell perps-book-px tone-nadir">
                    <span>{fmtPx(lvl.priceDisplay)}</span>
                    {lvl.oraclePeggedLots > 0 &&
                      (isXray ? (
                        <span
                          className="peg-badge"
                          title={`${formatCompactNumber(lvl.oraclePeggedLots)} oracle-pegged contracts`}
                        >
                          PEG
                        </span>
                      ) : (
                        <span
                          className="peg-dot"
                          role="img"
                          title="Auto-tracks live oracle price"
                          aria-label="Oracle-pegged quote (auto-tracks live price)"
                        />
                      ))}
                  </span>
                  <span className="perps-book-cell col-r">
                    {formatCompactNumber(lvl.totalLots, 9_999)}
                  </span>
                  <span className="perps-book-cell col-r tone-secondary">
                    {ownOrd && onCancelOrder ? (
                      <button
                        type="button"
                        className="perps-inline-cancel"
                        aria-label={`Cancel resting ask at ${fmtPx(lvl.priceDisplay)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onCancelOrder(ownOrd);
                        }}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    ) : (
                      formatCompactNumber(lvl.cumulativeLots, 9_999)
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          {/* 40px Center Spread Band */}
          <div className="perps-book-spread" aria-label="Mid price and spread">
            <span className="perps-spread-mid num">
              {midPx > 0 ? fmtPx(midPx) : "Syncing"}
            </span>
            <span className="perps-spread-sep" aria-hidden="true">
              {"\u00B7"}
            </span>
            <span className="perps-spread-meta label-meta num num-cond">
              {bestBid > 0 && bestAsk > 0
                ? isFundingSwap
                  ? `Spread ${((spreadUsd / fundingAprUnitUsd) * 10_000).toFixed(0)} bps`
                  : `Spread $${spreadUsd.toFixed(priceDec)} \u00B7 ${spreadBps.toFixed(1)} bps`
                : "Loading spread\u2026"}
            </span>
          </div>

          {/* 9 Bids × 22px = 198px */}
          <div
            className="perps-book-side perps-book-bids"
            role="list"
            aria-label="Bid levels"
            data-side="bids"
          >
            {bidSlots.map((lvl, idx) => {
              if (!lvl) {
                return (
                  <div
                    key={`bid-empty-${idx}`}
                    className="perps-book-row is-empty"
                    role="listitem"
                    aria-hidden="true"
                  />
                );
              }
              const depthPct = Math.min(100, (lvl.cumulativeLots / maxCum) * 100);
              const ownOrd = matchOwnOrderAtPrice(
                marketOwnOrders,
                lvl.priceDisplay,
                "buy",
                tickUnit
              );
              return (
                <div
                  key={`bid-${lvl.priceTick}-${idx}`}
                  role="listitem"
                  className={`perps-book-row is-bid ${ownOrd ? "has-own" : ""}`}
                  onClick={() => onSelectPrice(lvl.priceDisplay, "SELL")}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelectPrice(lvl.priceDisplay, "SELL");
                    }
                  }}
                  tabIndex={0}
                  title={`Sell @ ${fmtPx(lvl.priceDisplay)} · Cum ${formatCompactNumber(lvl.cumulativeLots)} contracts${
                    lvl.oraclePeggedLots > 0
                      ? ` · ${formatCompactNumber(lvl.oraclePeggedLots)} oracle-pegged`
                      : ""
                  }`}
                >
                  {ownOrd && <span className="perps-own-tick" aria-label="Your resting bid" />}
                  <svg
                    className="perps-depth-bar is-bid"
                    viewBox="0 0 100 22"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect
                      x={Math.max(0, 100 - depthPct)}
                      y={0}
                      width={depthPct}
                      height={22}
                      className="perps-depth-rect is-bid"
                    />
                  </svg>
                  <span className="perps-book-cell perps-book-px tone-zenith">
                    <span>{fmtPx(lvl.priceDisplay)}</span>
                    {lvl.oraclePeggedLots > 0 &&
                      (isXray ? (
                        <span
                          className="peg-badge"
                          title={`${formatCompactNumber(lvl.oraclePeggedLots)} oracle-pegged contracts`}
                        >
                          PEG
                        </span>
                      ) : (
                        <span
                          className="peg-dot"
                          role="img"
                          title="Auto-tracks live oracle price"
                          aria-label="Oracle-pegged quote (auto-tracks live price)"
                        />
                      ))}
                  </span>
                  <span className="perps-book-cell col-r">
                    {formatCompactNumber(lvl.totalLots, 9_999)}
                  </span>
                  <span className="perps-book-cell col-r tone-secondary">
                    {ownOrd && onCancelOrder ? (
                      <button
                        type="button"
                        className="perps-inline-cancel"
                        aria-label={`Cancel resting bid at ${fmtPx(lvl.priceDisplay)}`}
                        onClick={(e) => {
                          e.stopPropagation();
                          void onCancelOrder(ownOrd);
                        }}
                      >
                        <X size={12} aria-hidden="true" />
                      </button>
                    ) : (
                      formatCompactNumber(lvl.cumulativeLots, 9_999)
                    )}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      ) : (
        /* Trades Tab: 18 whole 24px rows = 432px (zero clipping) */
        <div className="perps-trades-list" role="list" aria-label="Recent market trades">
          {tradeRows.length === 0 ? (
            <div className="perps-trades-empty label-meta">
              Waiting for live fills on {market?.symbol ?? "market"}
            </div>
          ) : (
            tradeRows.map((tr) => (
              <div
                key={tr.id}
                role="listitem"
                className="perps-trade-row"
                tabIndex={0}
                onClick={() => onSelectPrice(tr.priceDisplay, tr.side)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onSelectPrice(tr.priceDisplay, tr.side);
                  }
                }}
              >
                <span
                  className={`perps-book-cell perps-trade-px ${
                    tr.side === "BUY" ? "tone-zenith" : "tone-nadir"
                  }`}
                >
                  {tr.isOwn && <span className="dot dot-noon" aria-label="Your fill" />}
                  {fmtPx(tr.priceDisplay)}
                </span>
                <span className="perps-book-cell col-r perps-trade-qty">
                  {tr.isWhale && <span className="perps-trade-badge is-whale">Whale</span>}
                  {tr.isRpi && <span className="perps-trade-badge is-rpi">Retail</span>}
                  <span>{formatCompactNumber(tr.lots, 9_999)}</span>
                </span>
                <span className="perps-book-cell col-r tone-muted">
                  {formatClockHms(tr.tsMs)}
                </span>
              </div>
            ))
          )}
        </div>
      )}

      {/* 36px Footer */}
      <div className="perps-book-footer">
        <span className="label-meta num num-cond">
          Total Depth {formatCompactUsdDepth(totalDepthUsd)}
        </span>
        {marketOwnOrders.length > 0 && onCancelLevels && (
          <button
            type="button"
            className="perps-clear-levels-btn"
            onClick={() => void handleClearLevels()}
            title={
              isXray
                ? "Cancel all resting orders on this market (0x11)"
                : "Cancel all resting orders on this market"
            }
          >
            Cancel All
          </button>
        )}
      </div>
    </section>
  );
};
