import React, { useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { Plus, Search } from "lucide-react";
import type { GlobalConfigAccount } from "@meridian/sdk/codecs";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { computeGraduationProgress } from "../../engine/microSlabActions";
import type { LaunchMicroSlabPayload } from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  formatBpsPct,
  formatCompactNumber,
  formatHourlyFunding,
  formatPrice,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket } from "../../utils/routes";
import { EventEmblem } from "../brand/EventEmblem";
import { formatHumanFormula } from "./EquationFormulaPopover";

export type PerpsSelectorCategory = "all" | "perps" | "funding" | "equations" | "community";

export interface PerpsMarketSelectorProps {
  activeMarket: ExtendedMarketDto | null;
  markets: readonly ExtendedMarketDto[];
  globalConfig?: GlobalConfigAccount | null;
  positionMarketIds?: ReadonlySet<number>;
  submitting?: boolean;
  xrayMode?: boolean;
  onSelectMarket: (marketId: number) => void;
  onOpenCreateMarket?: () => void;
  /** Legacy prop preserved for test compatibility. */
  onLaunchMicroSlab?: (payload: LaunchMicroSlabPayload) => Promise<boolean>;
  /** Popover trigger element rendered inside the 64px PerpsMarketBar. */
  trigger: React.ReactNode;
}

const CATEGORIES: ReadonlyArray<{ id: PerpsSelectorCategory; label: string }> = [
  { id: "all", label: "All" },
  { id: "perps", label: "Core Perps" },
  { id: "equations", label: "Formula Perps" },
  { id: "funding", label: "Funding Swaps" },
  { id: "community", label: "Community" },
];

const SELECTOR_GROUPS: ReadonlyArray<{
  id: Exclude<PerpsSelectorCategory, "all">;
  label: string;
}> = [
  { id: "perps", label: "Core Perps" },
  { id: "equations", label: "Formula Perps" },
  { id: "funding", label: "Funding Swaps" },
  { id: "community", label: "Community" },
];

export function perpsMarketCategory(m: ExtendedMarketDto): Exclude<PerpsSelectorCategory, "all"> {
  if (m.microSlab?.isolated) return "community";
  if (m.fundingRate) return "funding";
  if (m.equation && m.equation.eqOp >= 1 && m.equation.eqOp <= 4) return "equations";
  return "perps";
}

export function perpsMarketBadgeLabel(m: ExtendedMarketDto): string {
  if (m.fundingRate) return "Funding Swap";
  if (m.isContingentPerp) return "Contingent Perp";
  if (m.equation && m.equation.eqOp >= 1 && m.equation.eqOp <= 4) return "Formula Perp";
  if (m.microSlab?.isolated) return "Community";
  return "Perp";
}

/**
 * Hyperliquid-style `@radix-ui/react-popover` Perps Market Selector covering all
 * Perps, Funding Swaps, Formula Perps, and Community Isolated Markets, plus the
 * `+ Create Market` trigger opening the lazy-loaded CreateMarketStudio.
 */
export const PerpsMarketSelector: React.FC<PerpsMarketSelectorProps> = ({
  activeMarket,
  markets,
  globalConfig = null,
  positionMarketIds,
  onSelectMarket,
  onOpenCreateMarket,
  trigger,
}) => {
  const [open, setOpen] = useState(false);
  const [category, setCategory] = useState<PerpsSelectorCategory>("all");
  const [query, setQuery] = useState("");

  const perpMarkets = useMemo(() => markets.filter(isPerpsMarket), [markets]);

  const filteredMarkets = useMemo(() => {
    const q = query.trim().toLowerCase();
    return perpMarkets.filter((m) => {
      if (category !== "all") {
        if (category === "community") {
          if (!m.microSlab?.isolated && !m.isCommunity) return false;
        } else if (category === "funding") {
          if (!m.fundingRate) return false;
        } else if (category === "equations") {
          if (!(m.equation && m.equation.eqOp >= 1 && m.equation.eqOp <= 4)) return false;
        } else if (perpsMarketCategory(m) !== category) {
          return false;
        }
      }
      if (!q) return true;
      const formula = m.equation?.formula ?? "";
      return (
        m.symbol.toLowerCase().includes(q) ||
        (m.title ?? "").toLowerCase().includes(q) ||
        formula.toLowerCase().includes(q) ||
        perpsMarketBadgeLabel(m).toLowerCase().includes(q)
      );
    });
  }, [perpMarkets, category, query]);

  const groupedMarkets = useMemo(() => {
    const buckets = new Map<Exclude<PerpsSelectorCategory, "all">, ExtendedMarketDto[]>();
    for (const grp of SELECTOR_GROUPS) {
      buckets.set(grp.id, []);
    }
    for (const m of filteredMarkets) {
      const cat = perpsMarketCategory(m);
      buckets.get(cat)?.push(m);
    }
    return SELECTOR_GROUPS.map((grp) => ({
      id: grp.id,
      label: grp.label,
      items: buckets.get(grp.id) ?? [],
    })).filter((g) => g.items.length > 0);
  }, [filteredMarkets]);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>{trigger}</Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          className="perps-selector-popover"
          align="start"
          sideOffset={8}
          collisionPadding={12}
        >
          {/* Header: Search + Unified Create Market Studio CTA */}
          <div className="perps-selector-head">
            <div className="input-box perps-selector-search">
              <Search size={15} className="tone-muted" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search perpetual markets"
                placeholder="Search perps, funding swaps, formula perps..."
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>

            {onOpenCreateMarket && (
              <button
                type="button"
                className="btn btn-sm btn-noon perps-launch-btn"
                onClick={() => {
                  setOpen(false);
                  onOpenCreateMarket();
                }}
              >
                <Plus size={14} aria-hidden="true" />
                <span>Create Market</span>
              </button>
            )}
          </div>

          {/* Category Tabs */}
          <div className="perps-selector-tabs" role="tablist" aria-label="Perps market category">
            {CATEGORIES.map((cat) => (
              <button
                key={cat.id}
                type="button"
                role="tab"
                aria-selected={category === cat.id}
                className={`chip chip-btn ${category === cat.id ? "is-active" : ""}`}
                onClick={() => setCategory(cat.id)}
              >
                {cat.label}
              </button>
            ))}
          </div>

          {/* Column Headers */}
          <div className="perps-selector-cols" aria-hidden="true">
            <span>Instrument</span>
            <span className="col-r">Price</span>
            <span className="col-r">24h Δ</span>
            <span className="col-r">Funding / APR</span>
            <span className="col-r">Open Interest</span>
          </div>

          {/* Grouped Market List with Swiss Mono Headers */}
          <div className="perps-selector-list" role="listbox" aria-label="Perpetual instruments">
            {groupedMarkets.length === 0 ? (
              <div className="perps-selector-empty">
                <span>
                  {query.trim()
                    ? `No instruments match \u201C${query.trim()}\u201D`
                    : "No instruments in this category yet."}
                </span>
              </div>
            ) : (
              groupedMarkets.map((group) => (
                <React.Fragment key={group.id}>
                  <div className="perps-selector-group-head" role="presentation">
                    <span>{group.label}</span>
                    <span className="num">{group.items.length}</span>
                  </div>
                  {group.items.map((m) => {
                    const isActive = activeMarket?.marketId === m.marketId;
                    const hasPosition = positionMarketIds?.has(m.marketId) ?? false;
                    const markQ64 = safeBigInt(m.markPriceQ64, 0n);
                    const usd = q64MicroToUsd(markQ64);
                    const tick = m.tickSizeMicroUsdc ?? (usd >= 10_000 ? 1_000_000 : 10_000);

                    let priceStr = "Syncing";
                    if (m.fundingRate) {
                      priceStr =
                        !m.fundingRate.initialized && m.fundingRate.impliedAprBps === 0
                          ? "Syncing"
                          : formatBpsPct(m.fundingRate.impliedAprBps, true, 1);
                    } else if (Number.isFinite(usd) && usd > 0) {
                      priceStr = formatPrice(BigInt(Math.round(usd * 1_000_000)), tick, false);
                    }

                    const deltaBps =
                      m.change24hBps !== undefined && m.change24hBps !== null
                        ? m.change24hBps
                        : m.sessionChangeBps ?? null;
                    const hasDelta = deltaBps !== null && Number.isFinite(deltaBps);

                    let rateStr = "Syncing";
                    if (m.fundingRate) {
                      rateStr =
                        !m.fundingRate.initialized && m.fundingRate.emaAprBps === 0
                          ? "Syncing"
                          : formatBpsPct(m.fundingRate.emaAprBps, true, 1);
                    } else {
                      const hr = formatHourlyFunding(m.fundingRateHourlyBps);
                      rateStr = hr === EM_DASH ? "Syncing" : hr;
                    }

                    const oiNum = Number(safeBigInt(m.openInterestLots, 0n));
                    const oiStr =
                      oiNum > 0 ? `${formatCompactNumber(oiNum, 9_999)} Contracts` : "Syncing";
                    const formula =
                      m.equation && m.equation.eqOp >= 1 && m.equation.eqOp <= 4
                        ? formatHumanFormula(m, markets)
                        : null;
                    const fundingSpreadSub =
                      m.fundingRate && (m.fundingRate.initialized || m.fundingRate.impliedAprBps !== 0 || m.fundingRate.emaAprBps !== 0)
                        ? `Fixed ${formatBpsPct(m.fundingRate.impliedAprBps, true, 1)} vs Avg ${formatBpsPct(m.fundingRate.emaAprBps, true, 1)} \u00B7 Spread ${formatBpsPct(m.fundingRate.impliedAprBps - m.fundingRate.emaAprBps, true, 1)}`
                        : null;
                    const baseBadge = perpsMarketBadgeLabel(m);
                    const showExtraCommunityBadge =
                      Boolean(m.microSlab?.isolated || m.isCommunity) && baseBadge !== "Community";
                    const gradProg = m.microSlab?.isolated
                      ? computeGraduationProgress(m, globalConfig)
                      : null;

                    return (
                      <button
                        key={m.marketId}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`perps-selector-row ${isActive ? "is-active" : ""}`}
                        onClick={() => {
                          onSelectMarket(m.marketId);
                          setOpen(false);
                        }}
                      >
                        <span className="perps-selector-id">
                          <EventEmblem size={28} market={m} />
                          <span className="perps-selector-name-col">
                            <span className="perps-selector-sym-line">
                              <span className="perps-selector-sym">{m.symbol}</span>
                              <span className="perps-type-tag">{baseBadge}</span>
                              {showExtraCommunityBadge && (
                                <span className="perps-type-tag">Community</span>
                              )}
                              {gradProg?.eligibleForGraduation && (
                                <span
                                  className={`perps-grad-pill num ${gradProg.readyToGraduate ? "is-ready" : ""}`}
                                  title={
                                    gradProg.readyToGraduate
                                      ? "Ready to upgrade to Core"
                                      : gradProg.blockedReason ?? `${gradProg.overallPct}% to Core upgrade`
                                  }
                                >
                                  {gradProg.readyToGraduate
                                    ? "Ready"
                                    : `${gradProg.overallPct}% \u2192 Core`}
                                </span>
                              )}
                              {hasPosition && (
                                <span
                                  className="dot dot-noon"
                                  role="img"
                                  title="Open position"
                                  aria-label="Open position"
                                />
                              )}
                            </span>
                            {formula ? (
                              <span className="perps-selector-formula">{formula}</span>
                            ) : fundingSpreadSub ? (
                              <span className="perps-selector-apr-sub">{fundingSpreadSub}</span>
                            ) : (
                              <span className="label-meta">{m.title}</span>
                            )}
                          </span>
                        </span>

                        <span className="num num-cond col-r">{priceStr}</span>

                        <span
                          className={`num num-cond col-r ${
                            !hasDelta
                              ? "tone-muted"
                              : deltaBps >= 0
                                ? "tone-zenith"
                                : "tone-nadir"
                          }`}
                        >
                          {hasDelta ? formatBpsPct(deltaBps, true, 2) : "Syncing"}
                        </span>

                        <span className="num num-cond col-r tone-secondary">{rateStr}</span>
                        <span className="num num-cond col-r tone-secondary">{oiStr}</span>
                      </button>
                    );
                  })}
                </React.Fragment>
              ))
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
};
