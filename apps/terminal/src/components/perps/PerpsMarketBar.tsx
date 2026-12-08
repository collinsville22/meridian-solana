import React, { useEffect, useMemo, useRef } from "react";
import { AlertTriangle, ArrowRight, ArrowUpRight, ChevronDown, Plus } from "lucide-react";
import type { GlobalConfigAccount } from "@meridian/sdk/codecs";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import { telemetryStore } from "../../engine/telemetryStore";
import type { InspectorTab, LaunchMicroSlabPayload } from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  decimalsFromTick,
  formatBpsPct,
  formatCompactNumber,
  formatCompactUsd,
  formatHealthMultiple,
  formatHourlyFunding,
  formatPrice,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPredictMarket, marketToRoute, marketToSlug } from "../../utils/routes";
import { EventEmblem } from "../brand/EventEmblem";
import { Num } from "../ui/Num";
import { RollingNum } from "../ui/RollingNum";
import { formatHumanFormula } from "./EquationFormulaPopover";
import { PerpsMarketSelector, perpsMarketBadgeLabel } from "./PerpsMarketSelector";

export interface PerpsMarketBarProps {
  market: ExtendedMarketDto | null;
  markets: readonly ExtendedMarketDto[];
  globalConfig?: GlobalConfigAccount | null;
  margin: ExtendedMarginResponse | null;
  positionMarketIds?: ReadonlySet<number>;
  scrubHealthBps?: number | null;
  scrubShockBps?: number | null;
  estLiqPriceMicro?: bigint | null;
  submitting?: boolean;
  xrayMode?: boolean;
  onSelectMarket: (marketId: number) => void;
  onArmAtomicHedge?: (linkedMarketId: number) => void;
  onNavigatePredict?: (route: string, linkedMarketId: number) => void;
  onOpenInspector?: (tab: InspectorTab) => void;
  onOpenCreateMarket?: (world?: "predict" | "perps" | "all") => void;
  onLaunchMicroSlab?: (payload: LaunchMicroSlabPayload) => Promise<boolean>;
}

/**
 * MERIDIAN V3.5 64px Institutional Perps Market Bar.
 * Replaces V2's truncated 40px MarketStrip + 68px HeroMarketBar with ONE sleek 64px bar:
 * - Left: Hyperliquid-style Market Selector trigger (`<EventEmblem />` + `.ticker` Symbol + Type + ChevronDown)
 * - Center-left: 26/30 `<RollingNum>` (`InterVariable` 620 `-0.03em` `tabular-nums`) mark price + 24h Δ chip
 * - Right: Session Vol · Open Interest · Funding / 1h (or EMA APR) · Account Health · Liq $X · Hedge Event →
 * - Strictly ZERO em-dashes (`—`) or raw infinity (`∞`) in stat readouts.
 */
export const PerpsMarketBar: React.FC<PerpsMarketBarProps> = ({
  market,
  markets,
  globalConfig = null,
  margin,
  positionMarketIds,
  scrubHealthBps = null,
  scrubShockBps = null,
  estLiqPriceMicro = null,
  submitting = false,
  xrayMode = false,
  onSelectMarket,
  onArmAtomicHedge,
  onNavigatePredict,
  onOpenInspector,
  onOpenCreateMarket,
  onLaunchMicroSlab,
}) => {
  const healthLabelRef = useRef<HTMLSpanElement | null>(null);
  const healthValRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    telemetryStore.registerFastDomRefs({
      scrubHealthLabelEl: healthLabelRef.current,
      scrubHealthValueEl: healthValRef.current,
    });
    return () => {
      telemetryStore.registerFastDomRefs({
        scrubHealthLabelEl: null,
        scrubHealthValueEl: null,
      });
    };
  }, []);

  const linkedEventMarket = useMemo(() => {
    if (!market) return null;
    if (market.linkedMarketId !== null && market.linkedMarketId !== undefined) {
      const exact = markets.find((m) => m.marketId === market.linkedMarketId);
      if (exact) return exact;
    }
    const reverse = markets.find(
      (m) => m.linkedMarketId === market.marketId && isPredictMarket(m)
    );
    if (reverse) return reverse;
    return (
      markets.find(
        (m) => isPredictMarket(m) && m.riskGroupId === market.riskGroupId
      ) ?? null
    );
  }, [market, markets]);

  const isFundingSwap = Boolean(market?.fundingRate);
  const markQ64 = safeBigInt(market?.markPriceQ64, 0n);
  const markUsd = q64MicroToUsd(markQ64);
  const tickUnit =
    market?.tickSizeMicroUsdc && market.tickSizeMicroUsdc > 0
      ? market.tickSizeMicroUsdc
      : markUsd >= 10_000
        ? 1_000_000
        : 10_000;
  const priceDec = decimalsFromTick(tickUnit, false);

  const heroNumeric = useMemo(() => {
    if (!market) return { val: null as number | null, prefix: "", suffix: "", decimals: 2 };
    if (market.fundingRate) {
      if (!market.fundingRate.initialized && market.fundingRate.impliedAprBps === 0) {
        return { val: null, prefix: "", suffix: "%", decimals: 1 };
      }
      const aprPct = market.fundingRate.impliedAprBps / 100;
      return {
        val: aprPct,
        prefix: aprPct > 0 ? "+" : "",
        suffix: "%",
        decimals: 1,
      };
    }
    if (!Number.isFinite(markUsd) || markUsd <= 0) {
      return { val: null, prefix: "$", suffix: "", decimals: priceDec };
    }
    return { val: markUsd, prefix: "$", suffix: "", decimals: priceDec };
  }, [market, markUsd, priceDec]);

  const has24hDelta =
    market?.change24hBps !== undefined &&
    market.change24hBps !== null &&
    Number.isFinite(market.change24hBps);
  const deltaBps = has24hDelta ? market!.change24hBps! : market?.sessionChangeBps ?? null;
  const hasDelta = deltaBps !== null && Number.isFinite(deltaBps);
  const deltaToneClass = hasDelta && deltaBps >= 0 ? "chip-zenith" : "chip-nadir";

  // Stat columns — NEVER em-dash or infinity
  const volMicro = safeBigInt(market?.sessionVolumeMicroUsdc, 0n);
  const volText = volMicro > 0n ? formatCompactUsd(volMicro, "Syncing") : "Syncing";
  const oiNum = market ? Number(safeBigInt(market.openInterestLots, 0n)) : 0;
  const oiText = oiNum > 0 ? `${formatCompactNumber(oiNum, 9_999)} Contracts` : "Syncing";

  const rateLabel = isFundingSwap ? "Avg Funding" : "Funding / 1h";
  const rateVal = useMemo(() => {
    if (!market) return "Syncing";
    if (market.fundingRate) {
      if (!market.fundingRate.initialized && market.fundingRate.emaAprBps === 0) {
        return "Syncing";
      }
      return formatBpsPct(market.fundingRate.emaAprBps, true, 1);
    }
    const raw = formatHourlyFunding(market.fundingRateHourlyBps);
    return raw === EM_DASH ? "Syncing" : raw;
  }, [market]);

  const baseHealthBps = margin?.span?.healthMaintQ64
    ? Math.round(
        q64ToDisplayNumber(safeBigInt(margin.span.healthMaintQ64, 0n), 10_000n) * 10_000
      )
    : null;
  const effHealthBps = scrubHealthBps !== null ? scrubHealthBps : baseHealthBps;
  const rawHealth = formatHealthMultiple(effHealthBps);
  const healthBaseText = rawHealth === EM_DASH ? "Syncing" : rawHealth;
  const isHealthDanger = effHealthBps !== null && effHealthBps < 11_500;
  const isHealthCaution = effHealthBps !== null && effHealthBps >= 11_500 && effHealthBps < 15_000;
  const healthDisplayText =
    healthBaseText === "Syncing"
      ? "Syncing"
      : isHealthDanger
        ? "Near Liq"
        : `${healthBaseText} safe`;

  const liqText =
    estLiqPriceMicro !== null && estLiqPriceMicro > 0n
      ? formatPrice(estLiqPriceMicro, tickUnit, false)
      : null;

  const hedgeRoute = linkedEventMarket ? marketToRoute(linkedEventMarket) : null;
  const hedgeJumpUrl = useMemo(() => {
    if (!hedgeRoute) return "/predict";
    const fromSlug = market ? marketToSlug(market) : "";
    const sep = hedgeRoute.includes("?") ? "&" : "?";
    return fromSlug
      ? `${hedgeRoute}${sep}from=${encodeURIComponent(fromSlug)}&arm=hedge`
      : `${hedgeRoute}${sep}arm=hedge`;
  }, [hedgeRoute, market]);
  const isEquationMarket = Boolean(
    market?.equation && market.equation.eqOp >= 1 && market.equation.eqOp <= 4
  );
  const humanFormulaSub = useMemo(
    () => (isEquationMarket && market ? formatHumanFormula(market, markets) : null),
    [isEquationMarket, market, markets]
  );

  const linkedEventChipLabel = useMemo(() => {
    if (!linkedEventMarket) return null;
    const snap = telemetryStore.getMarketSnapshot(linkedEventMarket.marketId);
    const isBinary = linkedEventMarket.instrumentKind === 1;
    const shortName =
      isBinary && /fomc/i.test(linkedEventMarket.symbol)
        ? "Fed Cut"
        : linkedEventMarket.symbol.length > 12
          ? `${linkedEventMarket.symbol.slice(0, 11)}\u2026`
          : linkedEventMarket.symbol;

    if (!isBinary) {
      const linkedUsd =
        snap?.markDisplay && snap.markDisplay > 0
          ? snap.markDisplay
          : q64MicroToUsd(safeBigInt(linkedEventMarket.markPriceQ64, 0n));
      if (Number.isFinite(linkedUsd) && linkedUsd > 0) {
        const dec = linkedUsd >= 100 ? 0 : 2;
        const formatted = `$${linkedUsd.toLocaleString("en-US", {
          minimumFractionDigits: dec,
          maximumFractionDigits: dec,
        })}`;
        return `${shortName} ${formatted}`;
      }
      return shortName;
    }

    const rawProb =
      snap?.ammPhiProb && snap.ammPhiProb > 0
        ? snap.ammPhiProb
        : q64ToDisplayNumber(safeBigInt(linkedEventMarket.markPriceQ64, 0n), 10_000n);
    const probPct =
      Number.isFinite(rawProb) && rawProb > 0
        ? `${Math.round(Math.max(0, Math.min(1, rawProb)) * 100)}%`
        : null;
    return probPct ? `${shortName} ${probPct}` : shortName;
  }, [linkedEventMarket]);

  const triggerButton = (
    <button
      type="button"
      className="perps-selector-trigger"
      title={`Select perpetual market (${market?.symbol ?? "loading"})`}
    >
      <EventEmblem size={40} market={market} />
      <span className="perps-selector-trigger-meta">
        <span className="perps-selector-trigger-top">
          <span className="perps-selector-trigger-sym ticker">
            {market ? market.symbol : "Loading"}
          </span>
          {market && (
            <span className="perps-type-tag">{perpsMarketBadgeLabel(market)}</span>
          )}
        </span>
        {humanFormulaSub ? (
          <span className="label-meta perps-trigger-sub">{humanFormulaSub}</span>
        ) : (
          <span className="label-meta perps-trigger-sub">{market?.title ?? "Select instrument"}</span>
        )}
      </span>
      <ChevronDown size={16} className="perps-trigger-caret" aria-hidden="true" />
    </button>
  );

  return (
    <section className="perps-market-bar" aria-label="Perpetual market bar">
      {/* Left: Market Selector Trigger + 26px InterVariable Rolling Mark Price */}
      <div className="perps-bar-left">
        <PerpsMarketSelector
          activeMarket={market}
          markets={markets}
          globalConfig={globalConfig}
          positionMarketIds={positionMarketIds}
          submitting={submitting}
          xrayMode={xrayMode}
          onSelectMarket={onSelectMarket}
          onOpenCreateMarket={onOpenCreateMarket ? () => onOpenCreateMarket("perps") : undefined}
          onLaunchMicroSlab={onLaunchMicroSlab}
          trigger={triggerButton}
        />

        <div className="perps-bar-price-block">
          <RollingNum
            value={heroNumeric.val}
            prefix={heroNumeric.prefix}
            suffix={heroNumeric.suffix}
            format={{
              minimumFractionDigits: heroNumeric.decimals,
              maximumFractionDigits: heroNumeric.decimals,
            }}
            fallback="Syncing"
            className="perps-hero-price num-wide"
          />
          {hasDelta ? (
            <span
              className={`chip ${deltaToneClass}`}
              title={has24hDelta ? "24h index change" : "Live session change"}
            >
              <span className="num">{formatBpsPct(deltaBps, true, 2)}</span>
              <span>{has24hDelta ? "24h" : "Session"}</span>
            </span>
          ) : (
            <span className="chip">Syncing</span>
          )}
        </div>
      </div>

      {/* Right: Key Telemetry Stats + Unified Split-Action Hedge Pill */}
      <div className="perps-bar-stats">
        <div className="perps-stat perps-stat-vol">
          <span className="label-meta">Session Vol</span>
          <Num
            value={volText}
            tone={volText === "Syncing" ? "muted" : "default"}
            condensed
            className="perps-stat-val"
          />
        </div>

        <div
          className="perps-stat"
          title={volText !== "Syncing" ? `24h Session Vol ${volText}` : undefined}
        >
          <span className="label-meta">Open Interest</span>
          <Num
            value={oiText}
            tone={oiText === "Syncing" ? "muted" : "default"}
            condensed
            className="perps-stat-val"
          />
        </div>

        <button
          type="button"
          className="perps-stat perps-stat-btn"
          onClick={() => onOpenInspector?.("market")}
          title="Inspect contract parameters and funding telemetry"
        >
          <span className="label-meta">{rateLabel}</span>
          <Num
            value={rateVal}
            tone={rateVal === "Syncing" ? "muted" : "secondary"}
            condensed
            className="perps-stat-val"
          />
        </button>

        <button
          type="button"
          className="perps-stat perps-stat-btn"
          onClick={() => onOpenInspector?.("risk")}
          title={"Equity \u00F7 maintenance margin. Liquidated below 1.00\u00D7."}
        >
          <span className="label-meta perps-health-label-line">
            <span ref={healthLabelRef}>
              {scrubShockBps ? "Safety (sim)" : "Margin Safety"}
            </span>
            {liqText ? <span className="num num-cond"> {"\u00B7"} Liq {liqText}</span> : null}
          </span>
          <span className="perps-stat-val perps-health-val-line">
            {(isHealthDanger || isHealthCaution) && (
              <AlertTriangle
                size={13}
                className={isHealthDanger ? "tone-nadir" : "tone-warn"}
                aria-hidden="true"
              />
            )}
            <span
              ref={healthValRef}
              className={`num ${
                healthDisplayText === "Syncing"
                  ? "tone-muted"
                  : isHealthDanger
                    ? "tone-nadir"
                    : isHealthCaution
                      ? "tone-warn"
                      : "tone-zenith"
              }`}
            >
              {healthDisplayText}
            </span>
          </span>
        </button>

        {linkedEventMarket && (
          <div className="perps-hedge-split" role="group" aria-label="Linked event hedge actions">
            <button
              type="button"
              className="perps-hedge-split-arm"
              title={`Hedge Event: arm 2-Leg Hedge with ${linkedEventMarket.symbol}`}
              onClick={() => {
                if (onArmAtomicHedge) {
                  onArmAtomicHedge(linkedEventMarket.marketId);
                } else if (onNavigatePredict) {
                  onNavigatePredict(hedgeJumpUrl, linkedEventMarket.marketId);
                }
              }}
            >
              <span className="num num-cond">
                {`Hedge ${linkedEventChipLabel ?? linkedEventMarket.symbol}`}
              </span>
              <ArrowRight size={13} aria-hidden="true" />
            </button>
            <span className="perps-hedge-split-sep" aria-hidden="true" />
            <a
              href={hedgeJumpUrl}
              className="perps-hedge-split-jump"
              aria-label={`Open linked event ${linkedEventMarket.symbol} in Predict`}
              title={`Open ${linkedEventMarket.title || linkedEventMarket.symbol} in Predict`}
              onClick={(e) => {
                if (onNavigatePredict) {
                  e.preventDefault();
                  onNavigatePredict(hedgeJumpUrl, linkedEventMarket.marketId);
                }
              }}
            >
              <ArrowUpRight size={13} aria-hidden="true" />
            </a>
          </div>
        )}

        {onOpenCreateMarket && (
          <button
            type="button"
            className="btn btn-sm btn-noon perps-create-btn"
            aria-label="Create perpetual, formula perp, or funding swap"
            title="Create perpetual, formula perp, or funding swap"
            onClick={() => onOpenCreateMarket("perps")}
          >
            <Plus size={14} strokeWidth={2} aria-hidden="true" />
            <span>Create Market</span>
          </button>
        )}
      </div>
    </section>
  );
};
