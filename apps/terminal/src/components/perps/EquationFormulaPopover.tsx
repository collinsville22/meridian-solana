import React, { useMemo } from "react";
import * as Popover from "@radix-ui/react-popover";
import { ArrowUpRight } from "lucide-react";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { telemetryStore } from "../../engine/telemetryStore";
import { decimalsFromTick, q64MicroToUsd, safeBigInt } from "../../utils/numFormat";
import { isPredictMarket, marketToRoute } from "../../utils/routes";

export interface EquationFormulaPopoverProps {
  market: ExtendedMarketDto;
  markets: readonly ExtendedMarketDto[];
  onNavigatePredict?: (route: string, linkedMarketId: number) => void;
  className?: string;
}

const FEED_LABELS: Readonly<Record<number, string>> = {
  1: "BTC",
  2: "ETH",
  6: "SOL",
  9: "SUI",
  12: "AVAX",
};

const SUPERSCRIPT_DIGITS: Readonly<Record<string, string>> = {
  "0": "\u2070",
  "1": "\u00B9",
  "2": "\u00B2",
  "3": "\u00B3",
  "4": "\u2074",
  "5": "\u2075",
  "6": "\u2076",
  "7": "\u2077",
  "8": "\u2078",
  "9": "\u2079",
  "-": "\u207B",
};

function formatPow10(exp: number): string {
  const digits = String(Math.trunc(exp))
    .split("")
    .map((ch) => SUPERSCRIPT_DIGITS[ch] ?? ch)
    .join("");
  return `10${digits}`;
}

function fmtUsdVal(v: number, dec?: number): string {
  if (!Number.isFinite(v) || v <= 0) return "Syncing";
  const d = dec !== undefined ? dec : v >= 1_000 ? 0 : v >= 100 ? 1 : 2;
  return `$${v.toLocaleString("en-US", {
    minimumFractionDigits: d,
    maximumFractionDigits: d,
  })}`;
}

function humanEventName(evMkt: ExtendedMarketDto | undefined): string {
  if (!evMkt) return "Event Odds";
  const hay = `${evMkt.symbol} ${evMkt.title ?? ""}`;
  if (/fomc|fed\s*cut|rate\s*cut/i.test(hay)) return "Fed Cut Odds";
  return `${evMkt.symbol} Odds`;
}

function formatScaleReadable(exp: number): string {
  if (exp === 3) return "1000";
  if (exp === 2) return "100";
  if (exp === 1) return "10";
  return formatPow10(exp);
}

/**
 * Format an Equation perp formula into plain, human-readable notation
 * (e.g. `SOL × Fed Cut Odds`, `SOL ÷ ETH × 1000`) resolving any `MKT#N` IDs via `markets`.
 */
export function formatHumanFormula(
  market: ExtendedMarketDto,
  markets: readonly ExtendedMarketDto[]
): string {
  const eq = market.equation;
  if (!eq || eq.eqOp < 1 || eq.eqOp > 4) {
    return market.equation?.formula ?? market.symbol;
  }

  const legAMkt =
    markets.find(
      (m) =>
        m.instrumentKind === 0 &&
        !m.equation &&
        !m.fundingRate &&
        !m.microSlab?.isolated &&
        m.riskGroupId === market.riskGroupId
    ) ?? markets.find((m) => m.symbol.toUpperCase().startsWith("SOL-PERP"));
  const legALabel = legAMkt
    ? legAMkt.symbol.replace(/-PERP$/i, "")
    : market.riskGroupId === 1
      ? "BTC"
      : "SOL";

  const scaleExp = eq.scaleExp ?? 0;
  const scaleSuffix = scaleExp !== 0 ? ` \u00D7 ${formatScaleReadable(scaleExp)}` : "";

  if (eq.eqOp === 4) {
    const evId = eq.linkedEventMktId || market.linkedMarketId || 0;
    const evMkt =
      markets.find((m) => m.marketId === evId) ??
      markets.find((m) => isPredictMarket(m) && m.riskGroupId === market.riskGroupId);
    return `${legALabel} \u00D7 ${humanEventName(evMkt)}${scaleSuffix}`;
  }

  if (eq.formula && !/MKT#\d+/i.test(eq.formula)) {
    return eq.formula
      .replace(/\s*\*\s*/g, " \u00D7 ")
      .replace(/\s*\/\s*/g, " \u00F7 ");
  }

  const feedBName = FEED_LABELS[eq.feedBId] ?? `Feed ${eq.feedBId}`;
  const opSym = eq.eqOp === 1 ? "\u00F7" : eq.eqOp === 2 ? "\u2212" : "\u00D7";
  return `${legALabel} ${opSym} ${feedBName}${scaleSuffix}`;
}

function liveMarketUsd(m: ExtendedMarketDto | undefined): number {
  if (!m) return 0;
  const snap = telemetryStore.getMarketSnapshot(m.marketId);
  if (snap?.indexDisplay && snap.indexDisplay > 0) return snap.indexDisplay;
  if (snap?.markDisplay && snap.markDisplay > 0) return snap.markDisplay;
  const idx = q64MicroToUsd(safeBigInt(m.indexPriceQ64, 0n));
  if (idx > 0) return idx;
  return q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
}

function liveEventProb(m: ExtendedMarketDto | undefined): number {
  if (!m) return 0;
  const snap = telemetryStore.getMarketSnapshot(m.marketId);
  if (snap?.ammPhiProb && snap.ammPhiProb > 0) return snap.ammPhiProb;
  const p = q64ToDisplayNumber(safeBigInt(m.markPriceQ64, 0n), 10_000n);
  return Number.isFinite(p) && p > 0 ? Math.max(0, Math.min(1, p)) : 0;
}

/**
 * Clean Radix Popover wrapping the Equation formula chip (`#9 SOL÷ETH×1000`, `#10 SOL×P(FOMC)`),
 * computing live component leg prices from `markets` / `telemetryStore`.
 */
export const EquationFormulaPopover: React.FC<EquationFormulaPopoverProps> = ({
  market,
  markets,
  onNavigatePredict,
  className = "",
}) => {
  const eq = market.equation;

  const breakdown = useMemo(() => {
    if (!eq || eq.eqOp < 1 || eq.eqOp > 4) return null;

    const snap = telemetryStore.getMarketSnapshot(market.marketId);
    const compositeUsd =
      snap?.markDisplay && snap.markDisplay > 0
        ? snap.markDisplay
        : q64MicroToUsd(safeBigInt(market.markPriceQ64, 0n));
    const tickUnit =
      market.tickSizeMicroUsdc && market.tickSizeMicroUsdc > 0 ? market.tickSizeMicroUsdc : 10_000;
    const compDec = decimalsFromTick(tickUnit, false);

    // Leg A: primary spot perp in the same risk group (e.g. SOL-PERP for group 0)
    const legAMkt =
      markets.find(
        (m) =>
          m.instrumentKind === 0 &&
          !m.equation &&
          !m.fundingRate &&
          !m.microSlab?.isolated &&
          m.riskGroupId === market.riskGroupId
      ) ??
      markets.find((m) => m.symbol.toUpperCase().startsWith("SOL-PERP"));
    const legALabel = legAMkt
      ? legAMkt.symbol.replace(/-PERP$/i, "")
      : market.riskGroupId === 1
        ? "BTC"
        : "SOL";
    const legAUsd = liveMarketUsd(legAMkt);

    const scaleExp = eq.scaleExp ?? 0;
    const scaleFactor = Math.pow(10, scaleExp);
    const scaleSuffix = scaleExp !== 0 ? ` \u00D7 ${formatPow10(scaleExp)}` : "";

    if (eq.eqOp === 4) {
      // Probability-Weighted Perp (e.g. SOL × Fed Cut Odds)
      const evId = eq.linkedEventMktId || market.linkedMarketId || 0;
      const evMkt =
        markets.find((m) => m.marketId === evId) ??
        markets.find((m) => isPredictMarket(m) && m.riskGroupId === market.riskGroupId);
      const prob = liveEventProb(evMkt);
      const probPct = prob > 0 ? `${(prob * 100).toFixed(1)}%` : "Syncing";
      const evHuman = humanEventName(evMkt);
      const resultVal =
        compositeUsd > 0
          ? compositeUsd
          : legAUsd > 0 && prob > 0
            ? legAUsd * prob * scaleFactor
            : 0;
      return {
        opName: "Event-Weighted Formula",
        formulaText: formatHumanFormula(market, markets),
        expression: `${legALabel} ${fmtUsdVal(legAUsd, 1)} \u00D7 ${evHuman} ${probPct}${scaleSuffix} = ${fmtUsdVal(resultVal, compDec)}`,
        legALabel,
        legAValue: fmtUsdVal(legAUsd, 2),
        legBLabel: evHuman,
        legBValue: probPct,
        legBMarket: evMkt ?? null,
        compositeValue: fmtUsdVal(resultVal, compDec),
        scaleLabel: scaleExp !== 0 ? formatScaleReadable(scaleExp) : null,
      };
    }

    const feedBName = FEED_LABELS[eq.feedBId] ?? `Feed ${eq.feedBId}`;
    const legBMkt = markets.find(
      (m) =>
        m.instrumentKind === 0 &&
        !m.equation &&
        !m.fundingRate &&
        m.symbol.toUpperCase().startsWith(feedBName)
    );
    let legBUsd = liveMarketUsd(legBMkt);
    if (legBUsd <= 0 && legAUsd > 0 && compositeUsd > 0) {
      if (eq.eqOp === 1) {
        legBUsd = (legAUsd * scaleFactor) / compositeUsd;
      } else if (eq.eqOp === 2) {
        legBUsd = legAUsd + (eq.spreadBiasUsd ?? 0) - compositeUsd;
      } else if (eq.eqOp === 3) {
        legBUsd = compositeUsd / (legAUsd * scaleFactor);
      }
    }

    const opSym = eq.eqOp === 1 ? "\u00F7" : eq.eqOp === 2 ? "\u2212" : "\u00D7";
    const opName =
      eq.eqOp === 1 ? "Ratio Formula" : eq.eqOp === 2 ? "Spread Formula" : "Product Formula";
    const resultStr =
      compositeUsd > 0
        ? compositeUsd.toLocaleString("en-US", {
            minimumFractionDigits: compDec,
            maximumFractionDigits: compDec,
          })
        : "Syncing";
    const biasSuffix =
      eq.eqOp === 2 && eq.spreadBiasUsd ? ` + $${eq.spreadBiasUsd}` : "";

    return {
      opName,
      formulaText: formatHumanFormula(market, markets),
      expression: `${legALabel} ${fmtUsdVal(legAUsd, 1)} ${opSym} ${feedBName} ${fmtUsdVal(legBUsd, 0)}${scaleSuffix}${biasSuffix} = ${resultStr}`,
      legALabel,
      legAValue: fmtUsdVal(legAUsd, 2),
      legBLabel: feedBName,
      legBValue: fmtUsdVal(legBUsd, 2),
      legBMarket: legBMkt ?? null,
      compositeValue: eq.eqOp === 1 ? resultStr : fmtUsdVal(compositeUsd, compDec),
      scaleLabel: scaleExp !== 0 ? formatScaleReadable(scaleExp) : null,
    };
  }, [eq, market, markets]);

  if (!breakdown) return null;

  const legBRoute =
    breakdown.legBMarket && isPredictMarket(breakdown.legBMarket)
      ? marketToRoute(breakdown.legBMarket)
      : null;

  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={`perps-formula-trigger ${className}`.trim()}
          aria-label={`Inspect live equation legs for ${breakdown.formulaText}`}
          title="Click to inspect live component leg prices"
        >
          {breakdown.formulaText}
        </button>
      </Popover.Trigger>

      <Popover.Portal>
        <Popover.Content
          className="formula-popover"
          align="start"
          sideOffset={8}
          collisionPadding={12}
        >
          <div className="formula-popover-head">
            <span className="formula-popover-title">{breakdown.opName}</span>
            <span className="chip mono">{breakdown.formulaText}</span>
          </div>

          <div className="formula-popover-eq num">{breakdown.expression}</div>

          <div className="formula-popover-rows">
            <div className="formula-popover-row">
              <span className="label-meta">Input 1 ({breakdown.legALabel})</span>
              <span className="num">{breakdown.legAValue}</span>
            </div>
            <div className="formula-popover-row">
              <span className="label-meta">Input 2 ({breakdown.legBLabel})</span>
              <span className="num">{breakdown.legBValue}</span>
            </div>
            {breakdown.scaleLabel && (
              <div className="formula-popover-row">
                <span className="label-meta">Scale factor</span>
                <span className="num">{`\u00D7 ${breakdown.scaleLabel}`}</span>
              </div>
            )}
            <div className="formula-popover-row">
              <span className="label-meta">Index Price</span>
              <span className="num">{breakdown.compositeValue}</span>
            </div>
          </div>

          {legBRoute && breakdown.legBMarket && onNavigatePredict && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              aria-label={`Open linked event ${breakdown.legBMarket.symbol}`}
              onClick={() => onNavigatePredict(legBRoute, breakdown.legBMarket!.marketId)}
            >
              <span>{`Open ${breakdown.legBMarket.symbol}`}</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </button>
          )}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
};
