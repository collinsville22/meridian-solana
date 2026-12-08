import React, { useMemo } from "react";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
const INSTRUMENT_BINARY_OUTCOME = 1;
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { EM_DASH, formatLots, formatUsd, q64MicroToUsd } from "../../utils/numFormat";
import {
  SpanStressCurveSvg,
  buildCrossMarginPreviewNodes,
} from "../spaces/SpanStressCurveSvg";

export const PAIR_MODE_EXACT_FOK = 0 as const;
export const PAIR_MODE_PROPORTIONAL_FLOW = 1 as const;
export type AtomicPairExecMode = typeof PAIR_MODE_PROPORTIONAL_FLOW | typeof PAIR_MODE_EXACT_FOK;

export interface AtomicPairDraftState {
  partnerMarketId: number;
  sideB: "BUY" | "SELL";
  isNoB: boolean;
  ratioA: number;
  ratioB: number;
  execMode: AtomicPairExecMode;
}

export interface AtomicPairGuardResult {
  allowed: boolean;
  reason: string | null;
  maxMakersPerTx: 6;
  maxExtraMarkets: 4;
}

/**
 * Binding pre-grad micro-slab isolation check (spec 104 / 123):
 * Isolated pre-graduation micro-slabs CANNOT participate in atomic 2-leg pair flows,
 * while graduated micro-slabs (`isolated && graduated`) ARE allowed!
 */
export function isPreGradIsolatedMicroSlab(market: ExtendedMarketDto | null | undefined): boolean {
  return Boolean(market?.microSlab?.isolated && !market?.microSlab?.graduated);
}

/**
 * Enforce account & isolation guard for Atomic Pair Flow (`0x46`):
 * - Distinct markets (`marketA !== marketB`)
 * - Neither market is a pre-graduation isolated micro-slab (`isolated && !graduated`)
 * - Account bounds: `<= 6` maker margins, `<= 4` extra markets
 */
export function validateAtomicPairGuard(params: {
  marketA: ExtendedMarketDto | null;
  marketB: ExtendedMarketDto | null;
  makerCount?: number;
  extraMarketCount?: number;
}): AtomicPairGuardResult {
  const { marketA, marketB, makerCount = 0, extraMarketCount = 0 } = params;
  if (!marketA || !marketB) {
    return {
      allowed: false,
      reason: "Select a partner market to pair atomically.",
      maxMakersPerTx: 6,
      maxExtraMarkets: 4,
    };
  }
  if (marketA.marketId === marketB.marketId) {
    return {
      allowed: false,
      reason: "Partner market must differ from primary market.",
      maxMakersPerTx: 6,
      maxExtraMarkets: 4,
    };
  }
  if (isPreGradIsolatedMicroSlab(marketA) || isPreGradIsolatedMicroSlab(marketB)) {
    return {
      allowed: false,
      reason: "Isolated pre-graduation markets cannot pair until graduated.",
      maxMakersPerTx: 6,
      maxExtraMarkets: 4,
    };
  }
  if (makerCount > 6) {
    return {
      allowed: false,
      reason: "Too many counterparty makers (limit 6).",
      maxMakersPerTx: 6,
      maxExtraMarkets: 4,
    };
  }
  if (extraMarketCount > 4) {
    return {
      allowed: false,
      reason: "Too many active cross-margin markets for atomic pair (limit 4 extra).",
      maxMakersPerTx: 6,
      maxExtraMarkets: 4,
    };
  }
  return {
    allowed: true,
    reason: null,
    maxMakersPerTx: 6,
    maxExtraMarkets: 4,
  };
}

/**
 * Rank and auto-suggest partner markets for Leg B:
 * - Same-group hedge partner first (Perp <-> Binary in same riskGroupId)
 * - Same Simplex cluster siblings next
 * - All other eligible (non-pre-grad isolated) markets
 */
export function pickSuggestedPartners(
  primary: ExtendedMarketDto | null,
  allMarkets: readonly ExtendedMarketDto[]
): ExtendedMarketDto[] {
  if (!primary) return [];
  const primaryIsBin = primary.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  return allMarkets
    .filter((m) => m.marketId !== primary.marketId && !isPreGradIsolatedMicroSlab(m))
    .sort((a, b) => {
      const score = (m: ExtendedMarketDto): number => {
        let s = 0;
        const mIsBin = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
        if (m.riskGroupId === primary.riskGroupId) s += 20;
        if (m.riskGroupId === primary.riskGroupId && mIsBin !== primaryIsBin) s += 30;
        if (primary.simplex && m.simplex && primary.simplex.groupId === m.simplex.groupId) s += 25;
        return s;
      };
      return score(b) - score(a);
    });
}

export interface AtomicPairLegBProps {
  primaryMarket: ExtendedMarketDto;
  allMarkets: readonly ExtendedMarketDto[];
  draft: AtomicPairDraftState;
  onChange: (next: AtomicPairDraftState) => void;
  onClose: () => void;
  primarySide?: "BUY" | "SELL";
  primaryIsNo?: boolean;
  bundles?: bigint;
  togetherMicro?: bigint | null;
  separatelyMicro?: bigint | null;
  savedMicro?: bigint | null;
  extraMarketCount?: number;
  xrayMode?: boolean;
}

/**
 * Inline Leg B panel inside the 320px TradeComposer for Atomic 2-Leg Pair/Hedge execution (`0x46`).
 */
export const AtomicPairLegB: React.FC<AtomicPairLegBProps> = ({
  primaryMarket,
  allMarkets,
  draft,
  onChange,
  onClose,
  primarySide = "BUY",
  primaryIsNo = false,
  bundles = 1n,
  togetherMicro = null,
  separatelyMicro = null,
  savedMicro = null,
  extraMarketCount = 0,
  xrayMode = false,
}) => {
  const depthRail = useDepthRail();
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : true;
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const candidates = useMemo(
    () => pickSuggestedPartners(primaryMarket, allMarkets),
    [primaryMarket, allMarkets]
  );

  const partner = useMemo(
    () =>
      allMarkets.find((m) => m.marketId === draft.partnerMarketId) ??
      candidates[0] ??
      null,
    [allMarkets, candidates, draft.partnerMarketId]
  );

  const guard = useMemo(
    () =>
      validateAtomicPairGuard({
        marketA: primaryMarket,
        marketB: partner,
        extraMarketCount,
      }),
    [primaryMarket, partner, extraMarketCount]
  );

  const partnerIsBin = partner?.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const partnerMarkLabel = useMemo(() => {
    if (!partner) return EM_DASH;
    const q = BigInt(partner.markPriceQ64);
    if (partnerIsBin) {
      return `${(q64ToDisplayNumber(q, 10_000n) * 100).toFixed(1)}\u00A2`;
    }
    const usd = q64MicroToUsd(q);
    return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }, [partner, partnerIsBin]);

  const primaryIsBin = primaryMarket.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
  const legASideLabel = primaryIsBin
    ? `${primarySide === "BUY" ? "Buy" : "Sell"} ${primaryIsNo ? "No" : "Yes"}`
    : primarySide === "BUY"
      ? "Long"
      : "Short";
  const legBSideLabel = partnerIsBin
    ? `${draft.sideB === "BUY" ? "Buy" : "Sell"} ${draft.isNoB ? "No" : "Yes"}`
    : draft.sideB === "BUY"
      ? "Long"
      : "Short";
  const legALots = bundles * BigInt(draft.ratioA);
  const legBLots = bundles * BigInt(draft.ratioB);

  return (
    <div className="pair-leg-b" aria-label="Paired hedge second leg">
      <div className="kv-row">
        <span className="pane-heading">Paired Hedge</span>
        <button type="button" className="btn btn-xs btn-ghost" onClick={onClose}>
          Close
        </button>
      </div>

      <div className="pair-leg-card" aria-label="Paired legs summary">
        <div className="pair-leg-row">
          <span className="pair-leg-sym">{primaryMarket.symbol}</span>
          <span className={`pair-leg-side ${primarySide === "BUY" ? "tone-zenith" : "tone-nadir"}`}>
            {legASideLabel}
          </span>
          <span className="pair-leg-qty num">{formatLots(legALots)}</span>
        </div>
        {partner && (
          <div className="pair-leg-row">
            <span className="pair-leg-sym">{partner.symbol}</span>
            <span
              className={`pair-leg-side ${draft.sideB === "BUY" ? "tone-zenith" : "tone-nadir"}`}
            >
              {legBSideLabel}
            </span>
            <span className="pair-leg-qty num">{formatLots(legBLots)}</span>
          </div>
        )}
      </div>

      {isDesk && partner && (
        <div className="perps-cad-wrap">
          <SpanStressCurveSvg
            compact
            nodes={buildCrossMarginPreviewNodes({
              separateUsd:
                separatelyMicro !== null ? Number(separatelyMicro) / 1_000_000 : 0,
              togetherUsd:
                togetherMicro !== null ? Number(togetherMicro) / 1_000_000 : 0,
              savedUsd:
                savedMicro !== null ? Number(savedMicro) / 1_000_000 : 0,
              legALabel: primaryMarket.symbol,
              legBLabel: partner.symbol,
            })}
            initialMarginMicro={togetherMicro}
            maintMarginMicro={togetherMicro !== null ? (togetherMicro * 65n) / 100n : null}
            crossMarginSavedMicro={savedMicro}
            groupLabel={`${primaryMarket.symbol} + ${partner.symbol}`}
          />
        </div>
      )}

      {togetherMicro !== null && separatelyMicro !== null && (
        <div
          className={`pair-margin-summary ${
            savedMicro && savedMicro > 0n ? "has-savings" : ""
          }`.trim()}
        >
          <div className="pair-margin-primary num num-cond">
            <span>{`Combined margin ${formatUsd(togetherMicro)}`}</span>
            <span>
              {savedMicro && savedMicro > 0n
                ? `Saves ${formatUsd(savedMicro)}`
                : `Separately ${formatUsd(separatelyMicro)}`}
            </span>
          </div>
          <div className="pair-margin-sub">Both legs fill together or neither</div>
        </div>
      )}

      <div className="field">
        <div className="field-head">
          <span>Partner market</span>
          <span className="num">{partnerMarkLabel}</span>
        </div>
        <div className="input-box">
          <select
            aria-label="Partner market"
            value={partner?.marketId ?? ""}
            onChange={(e) => {
              const id = Number(e.target.value);
              const nextMkt = allMarkets.find((m) => m.marketId === id);
              onChange({
                ...draft,
                partnerMarketId: id,
                isNoB: nextMkt?.instrumentKind === INSTRUMENT_BINARY_OUTCOME ? draft.isNoB : false,
              });
            }}
          >
            {candidates.map((m) => (
              <option key={m.marketId} value={m.marketId}>
                {m.symbol}
                {m.riskGroupId === primaryMarket.riskGroupId ? " · same group" : ""}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="seg-row">
        <button
          type="button"
          className={`seg-btn ${draft.sideB === "BUY" ? "is-up" : ""}`}
          onClick={() => onChange({ ...draft, sideB: "BUY" })}
        >
          Buy
        </button>
        <button
          type="button"
          className={`seg-btn ${draft.sideB === "SELL" ? "is-down" : ""}`}
          onClick={() => onChange({ ...draft, sideB: "SELL" })}
        >
          Sell
        </button>
      </div>

      {partnerIsBin && (
        <div className="seg-row">
          <button
            type="button"
            className={`seg-btn ${!draft.isNoB ? "is-up" : ""}`}
            onClick={() => onChange({ ...draft, isNoB: false })}
          >
            YES
          </button>
          <button
            type="button"
            className={`seg-btn ${draft.isNoB ? "is-down" : ""}`}
            onClick={() => onChange({ ...draft, isNoB: true })}
          >
            NO
          </button>
        </div>
      )}

      <div className="field">
        <div className="field-head">
          <span>Leg ratio (A : B)</span>
          <span className="num">
            {draft.ratioA} : {draft.ratioB}
          </span>
        </div>
        <div className="seg-row">
          <div className="input-box">
            <input
              type="number"
              min={1}
              max={1000}
              aria-label="Leg A ratio"
              value={draft.ratioA}
              onChange={(e) =>
                onChange({
                  ...draft,
                  ratioA: Math.max(1, Math.min(1000, Math.floor(Number(e.target.value) || 1))),
                })
              }
            />
            <span className="input-suffix">A</span>
          </div>
          <div className="input-box">
            <input
              type="number"
              min={1}
              max={1000}
              aria-label="Leg B ratio"
              value={draft.ratioB}
              onChange={(e) =>
                onChange({
                  ...draft,
                  ratioB: Math.max(1, Math.min(1000, Math.floor(Number(e.target.value) || 1))),
                })
              }
            />
            <span className="input-suffix">B</span>
          </div>
        </div>
      </div>

      <div className="field">
        <div className="field-head">
          <span>Fill rule</span>
        </div>
        <div className="seg-row">
          <button
            type="button"
            className={`seg-btn ${draft.execMode === PAIR_MODE_PROPORTIONAL_FLOW ? "is-signal" : ""}`}
            onClick={() => onChange({ ...draft, execMode: PAIR_MODE_PROPORTIONAL_FLOW })}
          >
            Proportional
          </button>
          <button
            type="button"
            className={`seg-btn ${draft.execMode === PAIR_MODE_EXACT_FOK ? "is-signal" : ""}`}
            onClick={() => onChange({ ...draft, execMode: PAIR_MODE_EXACT_FOK })}
          >
            All-or-None
          </button>
        </div>
      </div>

      {!guard.allowed && guard.reason && (
        <div className="alert-line" role="alert">
          {guard.reason}
        </div>
      )}

      {isXray && (
        <div className="xray-block">
          op=0x46 AtomicPairFlow (43 B) · mode={draft.execMode} · makers&lt;=6 · extra&lt;=4 · MarginAccount 1,280 B
        </div>
      )}
    </div>
  );
};
