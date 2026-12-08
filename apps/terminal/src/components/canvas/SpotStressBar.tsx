import React, { useCallback, useEffect, useRef, useState } from "react";
import { Pin, X } from "lucide-react";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type * as SdkSpanMod from "../../engine/sdkSpan";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { normalCdfDisplay, telemetryStore } from "../../engine/telemetryStore";
import {
  EM_DASH,
  MINUS,
  formatHealthMultiple,
  formatUsd,
  q64MicroToUsd,
} from "../../utils/numFormat";

export interface SpotStressBarProps {
  market: ExtendedMarketDto | null;
  allMarkets?: readonly ExtendedMarketDto[];
  margin?: ExtendedMarginResponse | null;
  onScrubChange?: (shockBps: number | null) => void;
  onScrubRelease?: (shockBps: number) => Promise<void> | void;
  onClose?: () => void;
  baseSpotUsd?: number;
}

const MAX_STRESS_BPS = 3_000; // -30% .. +30%
const SNAP_DURATION_MS = 120;
const TICK_STOPS: ReadonlyArray<{ bps: number; label: string; toneClass: string; posClass: string }> = [
  { bps: -3_000, label: `${MINUS}30%`, toneClass: "tone-nadir", posClass: "is-tick-0" },
  { bps: -1_000, label: `${MINUS}10%`, toneClass: "tone-muted", posClass: "is-tick-33" },
  { bps: 0, label: "0%", toneClass: "tone-muted", posClass: "is-tick-50" },
  { bps: 1_000, label: "+10%", toneClass: "tone-muted", posClass: "is-tick-67" },
  { bps: 3_000, label: "+30%", toneClass: "tone-zenith", posClass: "is-tick-100" },
];

export function extractAssetName(symbol?: string | null): string {
  if (!symbol) return "spot";
  const cleaned = symbol.trim().toUpperCase();
  const match = cleaned.match(/^([A-Z0-9]+)/);
  if (match && match[1]) {
    return match[1];
  }
  return "spot";
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

function resolveLinkedBinaryMarket(
  market: ExtendedMarketDto | null,
  allMarkets: readonly ExtendedMarketDto[]
): ExtendedMarketDto | null {
  if (!market) return null;
  if (market.instrumentKind === 1) return market;
  if (market.linkedMarketId != null) {
    const linked = allMarkets.find(
      (m) => m.marketId === market.linkedMarketId && m.instrumentKind === 1
    );
    if (linked) return linked;
  }
  const sameGroupParametric = allMarkets.find(
    (m) =>
      m.instrumentKind === 1 &&
      m.riskGroupId === market.riskGroupId &&
      BigInt(m.parametricStrikeQ64 || "0") > 0n
  );
  return sameGroupParametric ?? null;
}

/**
 * Sleek opt-in collapsible 44px Spot Stress Bar (`-30%` to `+30%`).
 * - Pure ref + direct DOM updates while dragging (60fps, ZERO React re-renders).
 * - Computes live shocked underlying price, linked binary probability shift `P(YES)`,
 *   cross-margined portfolio PnL, and Cross-Margin Health synced to `PerpsMarketBar`.
 * - Supports `Pin` lock toggle, keyboard control, and critically damped 120ms snap-back.
 */
export const SpotStressBar: React.FC<SpotStressBarProps> = ({
  market,
  allMarkets = [],
  margin = null,
  onScrubChange,
  onScrubRelease,
  onClose,
  baseSpotUsd,
}) => {
  const [pinned, setPinned] = useState<boolean>(false);

  const trackRef = useRef<HTMLDivElement | null>(null);
  const sliderRef = useRef<HTMLDivElement | null>(null);
  const fillRef = useRef<HTMLDivElement | null>(null);
  const thumbRef = useRef<HTMLDivElement | null>(null);
  const chipRef = useRef<HTMLDivElement | null>(null);
  const readoutProbRef = useRef<HTMLSpanElement | null>(null);
  const readoutPnlRef = useRef<HTMLSpanElement | null>(null);
  const readoutHealthRef = useRef<HTMLSpanElement | null>(null);
  const stressNoteRef = useRef<HTMLSpanElement | null>(null);

  const shockBpsRef = useRef<number>(0);
  const pinnedRef = useRef<boolean>(false);
  const draggingRef = useRef<boolean>(false);
  const snapRafRef = useRef<number | null>(null);
  const syncingExternalRef = useRef<boolean>(false);
  const syncingHealthRef = useRef<boolean>(false);
  const scoreFnRef = useRef<typeof SdkSpanMod.computeOrOracleScoreZQ64 | null>(null);

  pinnedRef.current = pinned;

  const propsRef = useRef({
    market,
    allMarkets,
    margin,
    onScrubChange,
    onScrubRelease,
    baseSpotUsd,
  });
  propsRef.current = {
    market,
    allMarkets,
    margin,
    onScrubChange,
    onScrubRelease,
    baseSpotUsd,
  };

  useEffect(() => {
    void import("../../engine/sdkSpan").then((m) => {
      scoreFnRef.current = m.computeOrOracleScoreZQ64;
    });
  }, []);

  const cancelSnap = useCallback(() => {
    if (snapRafRef.current !== null) {
      cancelAnimationFrame(snapRafRef.current);
      snapRafRef.current = null;
    }
  }, []);

  const getBaseSpot = useCallback((): number => {
    const { market: curMkt, baseSpotUsd: overrideSpot } = propsRef.current;
    if (overrideSpot !== undefined && Number.isFinite(overrideSpot) && overrideSpot > 0) {
      return overrideSpot;
    }
    const snap = telemetryStore.getMarketSnapshot(curMkt?.marketId);
    if (snap) {
      if (snap.indexDisplay > 0) return snap.indexDisplay;
      if (snap.instrumentKind !== 1 && snap.markDisplay > 0) return snap.markDisplay;
    }
    if (curMkt) {
      const idx = q64MicroToUsd(BigInt(curMkt.indexPriceQ64 || "0"));
      if (idx > 0) return idx;
      if (curMkt.instrumentKind !== 1) {
        const mk = q64MicroToUsd(BigInt(curMkt.markPriceQ64 || "0"));
        if (mk > 0) return mk;
      }
    }
    return 0;
  }, []);

  const paintBarDom = useCallback(
    (shockBps: number, showChip: boolean) => {
      const clamped = Math.max(-MAX_STRESS_BPS, Math.min(MAX_STRESS_BPS, Math.round(shockBps)));
      const norm = (clamped + MAX_STRESS_BPS) / (2 * MAX_STRESS_BPS);
      const pct = norm * 100;

      const baseSpot = getBaseSpot();
      const shockedSpot = baseSpot * (1 + clamped / 10_000);
      const sign = clamped > 0 ? "+" : clamped < 0 ? MINUS : "";
      const shockPctStr = `${sign}${(Math.abs(clamped) / 100).toFixed(clamped % 100 === 0 ? 0 : 1)}%`;

      if (sliderRef.current) {
        sliderRef.current.setAttribute("aria-valuenow", String(Math.round(clamped / 100)));
        sliderRef.current.setAttribute("aria-valuetext", shockPctStr);
      }
      if (thumbRef.current) {
        thumbRef.current.style.left = `${pct.toFixed(2)}%`;
      }
      if (fillRef.current) {
        if (clamped >= 0) {
          fillRef.current.style.left = "50%";
          fillRef.current.style.width = `${(pct - 50).toFixed(2)}%`;
          fillRef.current.style.backgroundColor = "var(--zenith)";
        } else {
          fillRef.current.style.left = `${pct.toFixed(2)}%`;
          fillRef.current.style.width = `${(50 - pct).toFixed(2)}%`;
          fillRef.current.style.backgroundColor = "var(--nadir)";
        }
      }

      if (chipRef.current) {
        const active = showChip || clamped !== 0;
        chipRef.current.style.opacity = active ? "1" : "0";
        chipRef.current.style.left = `${Math.max(10, Math.min(90, pct)).toFixed(2)}%`;
        const spotStr =
          baseSpot > 0
            ? `$${shockedSpot.toLocaleString("en-US", {
                minimumFractionDigits: baseSpot >= 1000 ? 0 : 2,
                maximumFractionDigits: baseSpot >= 1000 ? 0 : 2,
              })}`
            : "Spot";
        chipRef.current.textContent = `${spotStr} \u00B7 ${shockPctStr}`;
      }

      const { market: curMkt, allMarkets: mkts, margin: curMargin } = propsRef.current;
      const nowSec = BigInt(Math.floor(Date.now() / 1000));

      // 1. Linked event probability shift P(YES)
      const linkedBin = resolveLinkedBinaryMarket(curMkt, mkts);
      let hasProbReadout = false;
      if (readoutProbRef.current) {
        if (linkedBin) {
          hasProbReadout = true;
          const snapBin = telemetryStore.getMarketSnapshot(linkedBin.marketId);
          const baseProb =
            snapBin && snapBin.markDisplay > 0
              ? snapBin.markDisplay
              : q64ToDisplayNumber(BigInt(linkedBin.markPriceQ64 || "0"), 10_000n);
          let nextProb = baseProb;
          if (clamped !== 0) {
            const strikeMicro = BigInt(linkedBin.parametricStrikeQ64 || "0") >> 64n;
            const zOff = linkedBin.orPmAmm?.zOffsetQ64
              ? q64ToDisplayNumber(BigInt(linkedBin.orPmAmm.zOffsetQ64), 10_000n)
              : 0;
            if (strikeMicro > 0n && shockedSpot > 0 && scoreFnRef.current) {
              const tauRem = BigInt(Math.max(60, (linkedBin.expiryTsS || 0) - Number(nowSec)));
              const sigmaBps = linkedBin.orPmAmm?.sigmaBps || linkedBin.impliedVolBps || 8_000;
              const zQ64 = scoreFnRef.current(
                BigInt(Math.max(1, Math.round(shockedSpot * 1_000_000))),
                strikeMicro,
                linkedBin.comparisonOp ?? 0,
                sigmaBps,
                tauRem
              );
              nextProb = Math.max(
                0.01,
                Math.min(0.99, normalCdfDisplay(q64ToDisplayNumber(zQ64, 10_000n) + zOff))
              );
            } else {
              const baseZ =
                snapBin?.ammScoreZ ??
                q64ToDisplayNumber(BigInt(linkedBin.ammScoreZQ64 || "0"), 10_000n);
              nextProb = Math.max(
                0.01,
                Math.min(0.99, normalCdfDisplay(baseZ + (clamped / MAX_STRESS_BPS) * 1.25))
              );
            }
          }
          const basePct = Math.round(baseProb * 100);
          const nextPct = Math.round(nextProb * 100);
          readoutProbRef.current.textContent =
            clamped !== 0 ? `P(YES) ${basePct}%\u2192${nextPct}%` : `P(YES) ${basePct}%`;
          readoutProbRef.current.className =
            clamped === 0
              ? "num num-cond tone-secondary"
              : nextPct >= basePct
                ? "num num-cond tone-zenith"
                : "num num-cond tone-nadir";
        } else {
          readoutProbRef.current.textContent = "";
        }
      }

      // 2. Simulated cross-margin PnL across active risk group
      let pnlUsd = 0;
      if (curMargin && curMkt && baseSpot > 0 && clamped !== 0) {
        const groupId = curMkt.riskGroupId;
        for (const p of curMargin.perpPositions ?? []) {
          if (p.riskGroupId !== groupId) continue;
          const lots = Number(p.baseLots || "0");
          if (lots === 0) continue;
          const cached = q64MicroToUsd(BigInt(p.cachedMarkPriceQ64 || "0"));
          const px0 = cached > 0 ? cached : baseSpot;
          const px1 = px0 * (1 + clamped / 10_000);
          pnlUsd += lots * (px1 - px0);
        }
        for (const o of curMargin.outcomePositions ?? []) {
          if (o.riskGroupId !== groupId) continue;
          const yLots = Number(o.yesLots || "0");
          const nLots = Number(o.noLots || "0");
          if (yLots === 0 && nLots === 0) continue;
          const oMkt = mkts.find((m) => m.marketId === o.marketId);
          const curP = (o.cachedMarkProbBps || 5_000) / 10_000;
          let nextP = curP;
          const strikeMicro = oMkt ? BigInt(oMkt.parametricStrikeQ64 || "0") >> 64n : 0n;
          if (strikeMicro > 0n && oMkt && scoreFnRef.current) {
            const tauRem = BigInt(
              Math.max(60, (oMkt.expiryTsS || o.expiryTsS || 0) - Number(nowSec))
            );
            const sigmaBps = oMkt.orPmAmm?.sigmaBps || oMkt.impliedVolBps || 8_000;
            const zQ64 = scoreFnRef.current(
              BigInt(Math.max(1, Math.round(shockedSpot * 1_000_000))),
              strikeMicro,
              oMkt.comparisonOp ?? 0,
              sigmaBps,
              tauRem
            );
            const zOff = oMkt.orPmAmm?.zOffsetQ64
              ? q64ToDisplayNumber(BigInt(oMkt.orPmAmm.zOffsetQ64), 10_000n)
              : 0;
            nextP = normalCdfDisplay(q64ToDisplayNumber(zQ64, 10_000n) + zOff);
          }
          if (o.leverageMode === 1) {
            const floorP = (o.collarFloorBps || 0) / 10_000;
            pnlUsd += yLots * (Math.max(0, nextP - floorP) - Math.max(0, curP - floorP));
          } else {
            pnlUsd += yLots * (nextP - curP) + nLots * (curP - nextP);
          }
        }
      }

      // 3. Simulated Maintenance Health synced to MarketBar
      const baseHealthBps = curMargin?.span?.healthMaintQ64
        ? Math.round(
            q64ToDisplayNumber(BigInt(curMargin.span.healthMaintQ64), 10_000n) * 10_000
          )
        : null;
      const baseStr = formatHealthMultiple(baseHealthBps);
      let hasHealthReadout = false;

      if (readoutHealthRef.current) {
        if (clamped !== 0 && baseHealthBps !== null) {
          hasHealthReadout = true;
          const hasMatchingSdkHealth =
            telemetryStore.lastHealthShockBps === clamped && telemetryStore.lastHealthText.length > 0;
          let simStr = hasMatchingSdkHealth ? telemetryStore.lastHealthText : "";
          let sev: "normal" | "caution" | "danger" = hasMatchingSdkHealth
            ? telemetryStore.lastHealthSeverity
            : "normal";

          if (!hasMatchingSdkHealth) {
            const maintReqMicro = Number(curMargin?.span?.totalMaintReqMicro ?? "0");
            const collatMicro = Number(curMargin?.span?.weightedCollateralMaintMicro ?? "0");
            const upnlMicro = Number(curMargin?.span?.unrealizedPnlMicro ?? "0");
            if (maintReqMicro > 0) {
              const eqMicro = collatMicro + upnlMicro + pnlUsd * 1_000_000;
              const estBps = Math.round((eqMicro / maintReqMicro) * 10_000);
              simStr = formatHealthMultiple(estBps);
              sev = estBps < 11_500 ? "danger" : estBps < 15_000 ? "caution" : "normal";
            } else {
              simStr = baseStr;
            }
            syncingHealthRef.current = true;
            telemetryStore.setScrubHealthDom(clamped, simStr, sev);
            syncingHealthRef.current = false;
          }
          readoutHealthRef.current.textContent = `Health ${baseStr}\u2192${simStr}`;
          readoutHealthRef.current.className =
            sev === "danger"
              ? "num num-cond tone-nadir"
              : sev === "caution"
                ? "num num-cond tone-warn"
                : "num num-cond tone-secondary";
        } else {
          if (baseHealthBps !== null && baseHealthBps < 999_900) {
            hasHealthReadout = true;
            readoutHealthRef.current.textContent = `Health ${baseStr}`;
            readoutHealthRef.current.className = "num num-cond tone-muted";
          } else {
            readoutHealthRef.current.textContent = "";
          }
          if (clamped === 0 && telemetryStore.lastHealthShockBps !== null) {
            const baseSev =
              baseHealthBps !== null && baseHealthBps < 11_500
                ? "danger"
                : baseHealthBps !== null && baseHealthBps < 15_000
                  ? "caution"
                  : "normal";
            syncingHealthRef.current = true;
            telemetryStore.setScrubHealthDom(
              null,
              baseStr === EM_DASH ? "Warming" : baseStr,
              baseSev
            );
            syncingHealthRef.current = false;
          }
        }
      }

      if (readoutPnlRef.current) {
        if (clamped !== 0) {
          const pnlStr = formatUsd(BigInt(Math.round(pnlUsd * 1_000_000)), true, 0);
          readoutPnlRef.current.textContent = `PnL ${pnlStr}`;
          readoutPnlRef.current.className =
            pnlUsd > 0.5
              ? "num num-cond tone-zenith"
              : pnlUsd < -0.5
                ? "num num-cond tone-nadir"
                : "num num-cond tone-secondary";
        } else if (!hasProbReadout && !hasHealthReadout) {
          readoutPnlRef.current.textContent = "Drag to stress-test";
          readoutPnlRef.current.className = "label-meta";
        } else {
          readoutPnlRef.current.textContent = "";
          readoutPnlRef.current.className = "label-meta";
        }
      }
    },
    [getBaseSpot]
  );

  useEffect(() => {
    telemetryStore.registerFastDomRefs({
      stressReadoutEl: stressNoteRef.current,
      stressChipEl: chipRef.current,
    });
    paintBarDom(telemetryStore.scrubShockBps ?? 0, false);

    const unsubScrub = telemetryStore.registerScrubListener((extShock) => {
      if (syncingExternalRef.current) return;
      const next = extShock ?? 0;
      shockBpsRef.current = Math.max(-MAX_STRESS_BPS, Math.min(MAX_STRESS_BPS, next));
      paintBarDom(shockBpsRef.current, next !== 0);
    });

    const unsubHealth = telemetryStore.registerHealthListener(() => {
      if (syncingHealthRef.current) return;
      if (shockBpsRef.current !== 0) {
        paintBarDom(shockBpsRef.current, true);
      }
    });

    return () => {
      unsubScrub();
      unsubHealth();
      cancelSnap();
      if (shockBpsRef.current !== 0 || telemetryStore.scrubShockBps !== null) {
        shockBpsRef.current = 0;
        telemetryStore.setScrubShockBps(null);
        propsRef.current.onScrubChange?.(null);
      }
      if (telemetryStore.lastHealthShockBps !== null) {
        const curMargin = propsRef.current.margin;
        const baseHealthBps = curMargin?.span?.healthMaintQ64
          ? Math.round(
              q64ToDisplayNumber(BigInt(curMargin.span.healthMaintQ64), 10_000n) * 10_000
            )
          : null;
        const raw = formatHealthMultiple(baseHealthBps);
        const sev =
          baseHealthBps !== null && baseHealthBps < 11_500
            ? "danger"
            : baseHealthBps !== null && baseHealthBps < 15_000
              ? "caution"
              : "normal";
        telemetryStore.setScrubHealthDom(null, raw === EM_DASH ? "Warming" : raw, sev);
      }
      telemetryStore.registerFastDomRefs({
        stressReadoutEl: null,
        stressChipEl: null,
      });
    };
  }, [paintBarDom, cancelSnap]);

  useEffect(() => {
    paintBarDom(shockBpsRef.current, pinnedRef.current || shockBpsRef.current !== 0);
  }, [market?.marketId, margin?.slot, paintBarDom]);

  const applyShock = useCallback(
    (nextBps: number, showChip: boolean) => {
      const clamped = Math.max(-MAX_STRESS_BPS, Math.min(MAX_STRESS_BPS, Math.round(nextBps)));
      shockBpsRef.current = clamped;
      syncingExternalRef.current = true;
      telemetryStore.setScrubShockBps(clamped === 0 ? null : clamped);
      syncingExternalRef.current = false;
      propsRef.current.onScrubChange?.(clamped === 0 ? null : clamped);
      paintBarDom(clamped, showChip);
    },
    [paintBarDom]
  );

  const startSnapBack = useCallback(() => {
    cancelSnap();
    const fromBps = shockBpsRef.current;
    if (fromBps === 0 || prefersReducedMotion()) {
      applyShock(0, false);
      return;
    }
    const startMs = performance.now();
    const step = (now: number) => {
      const elapsed = now - startMs;
      if (elapsed >= SNAP_DURATION_MS) {
        snapRafRef.current = null;
        applyShock(0, false);
        return;
      }
      const u = elapsed / SNAP_DURATION_MS;
      const omega = 6.5;
      const decay = (1 + omega * u) * Math.exp(-omega * u);
      applyShock(Math.round(fromBps * decay), true);
      snapRafRef.current = requestAnimationFrame(step);
    };
    snapRafRef.current = requestAnimationFrame(step);
  }, [applyShock, cancelSnap]);

  const pointerToShockBps = useCallback((clientX: number): number => {
    const track = trackRef.current;
    if (!track) return 0;
    const rect = track.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    const raw = (frac * 2 - 1) * MAX_STRESS_BPS;
    if (Math.abs(raw) < 40) return 0;
    return Math.round(raw / 50) * 50;
  }, []);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const target = sliderRef.current;
      if (!target) return;
      cancelSnap();
      draggingRef.current = true;
      target.setPointerCapture(e.pointerId);
      applyShock(pointerToShockBps(e.clientX), true);
    },
    [applyShock, cancelSnap, pointerToShockBps]
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      applyShock(pointerToShockBps(e.clientX), true);
    },
    [applyShock, pointerToShockBps]
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      draggingRef.current = false;
      const target = sliderRef.current;
      if (target && target.hasPointerCapture(e.pointerId)) {
        target.releasePointerCapture(e.pointerId);
      }
      const finalShock = shockBpsRef.current;
      const releaseFn = propsRef.current.onScrubRelease;
      if (finalShock !== 0 && releaseFn) {
        void Promise.race([
          Promise.resolve(releaseFn(finalShock)),
          new Promise<void>((resolve) => setTimeout(resolve, 150)),
        ]).finally(() => {
          if (!draggingRef.current && !pinnedRef.current) {
            startSnapBack();
          } else if (pinnedRef.current) {
            paintBarDom(shockBpsRef.current, true);
          }
        });
      } else if (!pinnedRef.current) {
        startSnapBack();
      }
    },
    [paintBarDom, startSnapBack]
  );

  const handleDoubleClick = useCallback(() => {
    setPinned(false);
    pinnedRef.current = false;
    startSnapBack();
  }, [startSnapBack]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      const step = e.shiftKey ? 500 : 100;
      const cur = shockBpsRef.current;
      if (e.key === "ArrowRight" || e.key === "ArrowUp") {
        e.preventDefault();
        cancelSnap();
        const next = Math.min(MAX_STRESS_BPS, cur + step);
        applyShock(next, true);
        void propsRef.current.onScrubRelease?.(next);
      } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
        e.preventDefault();
        cancelSnap();
        const next = Math.max(-MAX_STRESS_BPS, cur - step);
        applyShock(next, true);
        void propsRef.current.onScrubRelease?.(next);
      } else if (e.key === "Home") {
        e.preventDefault();
        cancelSnap();
        applyShock(-MAX_STRESS_BPS, true);
        void propsRef.current.onScrubRelease?.(-MAX_STRESS_BPS);
      } else if (e.key === "End") {
        e.preventDefault();
        cancelSnap();
        applyShock(MAX_STRESS_BPS, true);
        void propsRef.current.onScrubRelease?.(MAX_STRESS_BPS);
      } else if (e.key === "Escape" || e.key === "0") {
        e.preventDefault();
        setPinned(false);
        pinnedRef.current = false;
        startSnapBack();
      }
    },
    [applyShock, cancelSnap, startSnapBack]
  );

  const togglePin = useCallback(() => {
    setPinned((prev) => {
      const next = !prev;
      pinnedRef.current = next;
      if (!next && shockBpsRef.current !== 0) {
        startSnapBack();
      }
      return next;
    });
  }, [startSnapBack]);

  const handleClose = useCallback(() => {
    setPinned(false);
    pinnedRef.current = false;
    applyShock(0, false);
    onClose?.();
  }, [applyShock, onClose]);

  const assetName = extractAssetName(market?.symbol);

  return (
    <div className="perps-stress-bar" role="region" aria-label={`Simulate ${assetName} spot stress`}>
      <span className="perps-stress-label">Simulate {assetName}</span>

      <div
        ref={sliderRef}
        role="slider"
        tabIndex={0}
        className="perps-stress-slider"
        aria-label={`Simulate ${assetName} spot move percent`}
        aria-valuemin={-30}
        aria-valuemax={30}
        aria-valuenow={Math.round(shockBpsRef.current / 100)}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        onDoubleClick={handleDoubleClick}
        onKeyDown={handleKeyDown}
      >
        <div ref={chipRef} className="perps-stress-chip num" aria-hidden="true" />

        <div ref={trackRef} className="perps-stress-track">
          <div className="perps-stress-zero-tick" />
          <div ref={fillRef} className="perps-stress-fill" />
          <div ref={thumbRef} className="perps-stress-thumb" />
        </div>

        <div className="perps-stress-ticks" aria-hidden="true">
          {TICK_STOPS.map((t) => {
            const leftPct = ((t.bps + MAX_STRESS_BPS) / (2 * MAX_STRESS_BPS)) * 100;
            const alignClass =
              leftPct === 0
                ? "is-start"
                : leftPct === 100
                  ? "is-end"
                  : "is-center";
            return (
              <span
                key={t.bps}
                className={`perps-stress-tick num num-cond ${t.toneClass} ${alignClass} ${t.posClass}`}
              >
                {t.label}
              </span>
            );
          })}
        </div>
      </div>

      <div className="perps-stress-readout">
        <span ref={readoutProbRef} className="num num-cond tone-secondary" />
        <span ref={readoutPnlRef} className="label-meta" />
        <span ref={readoutHealthRef} className="num num-cond tone-muted" />
        <span ref={stressNoteRef} className="label-meta" />
      </div>

      <div className="perps-stress-actions">
        <button
          type="button"
          className={`btn btn-sm ${pinned ? "perps-stress-pin-active" : "btn-ghost"}`}
          aria-pressed={pinned}
          title={pinned ? "Unpin simulated scenario" : "Pin simulated scenario on release"}
          onClick={togglePin}
        >
          <Pin size={14} aria-hidden="true" />
          <span>{pinned ? "Pinned" : "Pin"}</span>
        </button>

        {onClose && (
          <button
            type="button"
            className="btn btn-sm btn-ghost perps-stress-close"
            aria-label="Hide Stress Sim bar"
            title="Hide Stress Sim bar"
            onClick={handleClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
};
