import React, { useMemo, useState } from "react";
import { Activity } from "lucide-react";
import { Link, Router, useRouter } from "wouter";
import type { TradeFillDto } from "@meridian/sdk/api-types";
import type { ActivityEventDto, ExtendedMarketDto } from "../../engine/apiTypes";
import { telemetryStore, type FillTapeEntry } from "../../engine/telemetryStore";
import { useDepthRail } from "../../hooks/useDepthRail";
import { isSlotSyncHeartbeat } from "../../utils/activityFilter";
import { formatClockHms, formatLots } from "../../utils/numFormat";
import { isPredictMarket, marketToRoute } from "../../utils/routes";

export interface LivePredictionTapeProps {
  /** Full market catalog (strictly filtered internally via `isPredictMarket`). */
  markets: readonly ExtendedMarketDto[];
  /** Real-time protocol activity buffer from `useMeridianWorkspace`. */
  activityEvents: readonly ActivityEventDto[];
  /** Optional recent trade fills (either `TradeFillDto` or `FillTapeEntry`). */
  recentFills?: readonly (TradeFillDto | FillTapeEntry)[];
  /** Optional subset of market IDs to filter the tape (e.g. for an Event Detail page). */
  filterMarketIds?: readonly number[];
  /** Optional heading override. */
  title?: string;
  /** Maximum rows rendered (default 14). */
  maxRows?: number;
  /** X-Ray protocol telemetry toggle (shows raw route codes, Slot & Drift columns). */
  xrayMode?: boolean;
  /** Optional SSR / initial override to reveal Devnet slot sync heartbeats without X-Ray. */
  defaultShowSlotSyncs?: boolean;
}

type RouteChipKind =
  | "CLOB"
  | "AMM"
  | "RPI"
  | "SIMPLEX"
  | "HYPER"
  | "COMPACT"
  | "COLLAR"
  | "COMBO"
  | "DCR"
  | "LAUNCH"
  | "SYNC";

interface NormalizedTapeRow {
  id: string;
  tsMs: number;
  slot: number;
  marketId: number;
  eventTitle: string;
  eventHref: string;
  actionText: string;
  tone: "yes" | "no" | "neutral";
  route: RouteChipKind;
  driftText: string;
}

function isFillTapeEntry(item: TradeFillDto | FillTapeEntry): item is FillTapeEntry {
  return "routeTag" in item;
}

function classifyFillRoute(
  matchKind: string,
  isRpi?: boolean
): RouteChipKind {
  if (isRpi) return "RPI";
  if (matchKind === "PM_AMM") return "AMM";
  if (matchKind === "COLLAR" || matchKind === "TAIL_LIQ") return "COLLAR";
  return "CLOB";
}

function classifyActivityRoute(
  opcodeHex: string,
  actionName: string,
  summary: string
): RouteChipKind {
  const op = (opcodeHex || "").trim().toLowerCase();
  const act = (actionName || "").trim().toLowerCase();
  const s = (summary || "").toUpperCase();
  if (op === "0x01" || act === "devnetmarketdiscovered" || act === "initmarketandslab") {
    return "LAUNCH";
  }
  if (isSlotSyncHeartbeat({ opcodeHex, actionName, summary })) {
    return "SYNC";
  }
  if (op === "0x48" || op === "0x49" || op === "0x34" || op === "0x06" || op === "0x08" || s.includes("HYPER")) {
    return "HYPER";
  }
  if (op === "0x07" || op === "0x14" || op === "0x33" || op === "0x4a" || op === "0x46" && s.includes("MICRO")) {
    return "COMPACT";
  }
  if (op === "0x45" || s.includes("SIMPLEX")) return "SIMPLEX";
  if (op === "0x46" || s.includes("PAIR") || s.includes("COMBO")) return "COMBO";
  if (op === "0x32" || op === "0x24" || s.includes("COLLAR")) return "COLLAR";
  if (op === "0x03" || op === "0x21" || op === "0x22" || op === "0x23" || s.includes("DCR")) {
    return "DCR";
  }
  if (s.includes("RPI")) return "RPI";
  if (op === "0x31" || s.includes("AMM")) return "AMM";
  return "CLOB";
}

function formatDriftMicro(driftMicroUsdc: string | undefined): string {
  if (!driftMicroUsdc || driftMicroUsdc === "0") {
    return "0 \u00B5USDC";
  }
  return `${driftMicroUsdc} \u00B5USDC`;
}

function getRouteChipClass(_route: RouteChipKind): string {
  // Manifesto §4 & §9 B3: --warn is strictly reserved for Perps health/liquidation contexts.
  return "predict-route-pill";
}

function formatRouteLabel(route: RouteChipKind, xrayMode: boolean): string {
  if (xrayMode) {
    if (route === "LAUNCH") return "0x01";
    if (route === "SYNC") return "0x02";
    return route;
  }
  switch (route) {
    case "CLOB":
      return "Book";
    case "AMM":
      return "AMM";
    case "RPI":
      return "Retail";
    case "SIMPLEX":
      return "Rebalance";
    case "HYPER":
      return "Multi-Pool";
    case "COMPACT":
      return "Compact Slab";
    case "COLLAR":
      return "Boost";
    case "COMBO":
      return "Hedge";
    case "DCR":
      return "Oracle";
    case "LAUNCH":
      return "Launch";
    case "SYNC":
      return "Slot Sync";
  }
}

/**
 * Full-width Live Prediction Tape rendering real-time binary/Simplex fills and
 * protocol events strictly scoped to the Predict world.
 */
export const LivePredictionTape: React.FC<LivePredictionTapeProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <LivePredictionTapeInner {...props} />
      </Router>
    );
  }
  return <LivePredictionTapeInner {...props} />;
};

const LivePredictionTapeInner: React.FC<LivePredictionTapeProps> = ({
  markets,
  activityEvents,
  recentFills,
  filterMarketIds,
  title = "Live Prediction Tape",
  maxRows = 14,
  xrayMode = false,
  defaultShowSlotSyncs = false,
}) => {
  const depthRail = useDepthRail();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;
  const [showSlotSyncs, setShowSlotSyncs] = useState<boolean>(Boolean(defaultShowSlotSyncs));
  const effectiveShowSyncs = effectiveXray || showSlotSyncs;

  const predictMarkets = useMemo(() => markets.filter(isPredictMarket), [markets]);

  const predictMarketMap = useMemo(() => {
    const map = new Map<number, ExtendedMarketDto>();
    for (const m of predictMarkets) {
      map.set(m.marketId, m);
    }
    return map;
  }, [predictMarkets]);

  const allowedIds = useMemo(() => {
    if (filterMarketIds && filterMarketIds.length > 0) {
      const set = new Set<number>();
      for (const id of filterMarketIds) {
        if (predictMarketMap.has(id)) set.add(id);
      }
      return set;
    }
    return new Set<number>(predictMarketMap.keys());
  }, [filterMarketIds, predictMarketMap]);

  const { rows, hiddenSyncCount, totalSyncCount } = useMemo<{
    rows: NormalizedTapeRow[];
    hiddenSyncCount: number;
    totalSyncCount: number;
  }>(() => {
    const collected: NormalizedTapeRow[] = [];
    const seenIds = new Set<string>();
    let hiddenSyncs = 0;
    let totalSyncs = 0;

    // 1. Gather fills passed as props OR cached inside telemetryStore for allowed Predict markets
    const combinedFills: Array<TradeFillDto | FillTapeEntry> = [];
    if (recentFills && recentFills.length > 0) {
      combinedFills.push(...recentFills);
    }
    for (const marketId of allowedIds) {
      const snap = telemetryStore.getMarketSnapshot(marketId);
      if (snap && snap.fills.length > 0) {
        combinedFills.push(...snap.fills);
      }
    }

    for (const f of combinedFills) {
      if (!allowedIds.has(f.marketId)) continue;
      if (f.outcome === "PERP") continue;
      const m = predictMarketMap.get(f.marketId);
      if (!m) continue;

      let sideVerb: string;
      let sideKey: string;
      let outcomeLabel: string;
      let priceCents: number;
      let lotsNum: number;
      let route: RouteChipKind;
      let tone: "yes" | "no";

      if (isFillTapeEntry(f)) {
        sideKey = f.side === "BUY" ? "buy" : "sell";
        sideVerb = f.side === "BUY" ? "Bought" : "Sold";
        outcomeLabel = f.outcome === "NO" ? "No" : "Yes";
        priceCents = f.priceDisplay <= 1.05 ? f.priceDisplay * 100 : f.priceDisplay;
        lotsNum = f.lots;
        route = classifyFillRoute(f.routeTag, f.isRpi);
        tone = f.outcome === "NO" ? "no" : "yes";
      } else {
        const dtoIsRpi =
          "isRpi" in f && typeof (f as { isRpi?: boolean }).isRpi === "boolean"
            ? Boolean((f as { isRpi?: boolean }).isRpi)
            : false;
        sideKey = f.side === "buy" ? "buy" : "sell";
        sideVerb = f.side === "buy" ? "Bought" : "Sold";
        outcomeLabel = f.outcome === "NO" ? "No" : "Yes";
        priceCents = f.priceBps / 100;
        lotsNum = Number(f.lots || "0");
        route = classifyFillRoute(f.matchKind, dtoIsRpi);
        tone = f.outcome === "NO" ? "no" : "yes";
      }

      const normalizedBps = Math.round(Math.max(0, Math.min(100, priceCents)) * 100);
      const normalizedLots = Number.isFinite(lotsNum) ? Math.round(lotsNum) : 0;
      const id = `fill:${f.marketId}-${f.slot}-${f.tsMs}-${sideKey}-${outcomeLabel}-${normalizedBps}-${normalizedLots}`;

      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const lotsLabel = Number.isFinite(lotsNum) && lotsNum > 0 ? formatLots(lotsNum) : "1";
      const priceLabel = `${Math.max(0, Math.min(100, priceCents)).toFixed(1)}\u00A2`;

      collected.push({
        id,
        tsMs: f.tsMs,
        slot: f.slot,
        marketId: m.marketId,
        eventTitle: m.title || m.symbol,
        eventHref: marketToRoute(m),
        actionText: `${sideVerb} ${lotsLabel} ${outcomeLabel} @ ${priceLabel}`,
        tone,
        route,
        driftText: "0 \u00B5USDC",
      });
    }

    // 2. Gather real-time protocol activity events scoped to Predict markets
    for (const ev of activityEvents) {
      if (!allowedIds.has(ev.marketId)) continue;
      const m = predictMarketMap.get(ev.marketId);
      if (!m) continue;
      const id = `act:${ev.seq}-${ev.slot}-${ev.marketId}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);

      const isSync = isSlotSyncHeartbeat(ev);
      if (isSync) {
        totalSyncs += 1;
        if (!effectiveShowSyncs) {
          hiddenSyncs += 1;
          continue;
        }
      }

      const route = classifyActivityRoute(ev.opcodeHex, ev.actionName, ev.summary);
      const summaryLower = (ev.summary || "").toLowerCase();
      const tone: "yes" | "no" | "neutral" =
        route === "SIMPLEX" || route === "SYNC" || route === "LAUNCH"
          ? "neutral"
          : summaryLower.includes(" no ") || summaryLower.includes("sell")
            ? "no"
            : summaryLower.includes(" yes ") || summaryLower.includes("buy")
              ? "yes"
              : "neutral";

      const actionText =
        route === "LAUNCH" && !effectiveXray
          ? "New market listed"
          : ev.summary || ev.actionName;

      collected.push({
        id,
        tsMs: ev.tsMs,
        slot: ev.slot,
        marketId: m.marketId,
        eventTitle: m.title || m.symbol,
        eventHref: marketToRoute(m),
        actionText,
        tone,
        route,
        driftText: formatDriftMicro(ev.driftMicroUsdc),
      });
    }

    collected.sort((a, b) => b.tsMs - a.tsMs || b.slot - a.slot);
    return {
      rows: collected.slice(0, maxRows),
      hiddenSyncCount: hiddenSyncs,
      totalSyncCount: totalSyncs,
    };
  }, [allowedIds, predictMarketMap, recentFills, activityEvents, maxRows, effectiveShowSyncs, effectiveXray]);

  const showSyncToggle = !effectiveXray && (hiddenSyncCount > 0 || showSlotSyncs);

  return (
    <section className="predict-panel" aria-label={title}>
      <div className="predict-panel-head">
        <h2 className="predict-panel-title">
          <Activity size={18} strokeWidth={1.75} aria-hidden="true" />
          <span>{title}</span>
        </h2>
        <div className="predict-panel-head-right">
          {showSyncToggle && (
            <button
              type="button"
              className={`predict-sync-toggle num ${showSlotSyncs ? "is-active" : ""}`}
              aria-pressed={showSlotSyncs}
              onClick={() => setShowSlotSyncs((prev) => !prev)}
            >
              {`Show slot syncs (${totalSyncCount})`}
            </button>
          )}
          <span className="label-meta num">
            {rows.length > 0 ? `${rows.length} recent events` : "Listening live\u2026"}
          </span>
        </div>
      </div>

      {rows.length === 0 ? (
        <div className="predict-tape-empty">
          <span>{"Waiting for live prediction trades\u2026"}</span>
          {hiddenSyncCount > 0 && (
            <span className="predict-tape-hidden-note num">
              {` (${hiddenSyncCount} Devnet slot syncs hidden)`}
            </span>
          )}
        </div>
      ) : (
        <div className="predict-tape-table-wrap">
          <table className="predict-tape-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Event</th>
                <th>Trade</th>
                <th>Source</th>
                {effectiveXray && <th>Slot</th>}
                {effectiveXray && <th>Drift</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td className="num num-cond tone-muted">{formatClockHms(row.tsMs)}</td>
                  <td>
                    <Link href={row.eventHref} className="predict-tape-event-link">
                      {row.eventTitle}
                    </Link>
                  </td>
                  <td
                    className={`num num-cond ${
                      row.tone === "yes"
                        ? "tone-zenith"
                        : row.tone === "no"
                          ? "tone-nadir"
                          : ""
                    }`}
                  >
                    {row.actionText}
                  </td>
                  <td>
                    <span
                      className={getRouteChipClass(row.route)}
                      title={row.route === "RPI" ? "Retail Price Improvement fill" : undefined}
                    >
                      {formatRouteLabel(row.route, effectiveXray)}
                    </span>
                  </td>
                  {effectiveXray && (
                    <td className="num num-cond tone-secondary">
                      {`Slot ${row.slot.toLocaleString("en-US")}`}
                    </td>
                  )}
                  {effectiveXray && <td className="num num-cond tone-muted">{row.driftText}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
};
