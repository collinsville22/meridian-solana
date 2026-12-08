import React, { useEffect, useMemo, useState } from "react";
import { ArrowRight, X } from "lucide-react";
import { Link, Router, useRouter } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { computeBinaryPayout, type SingleOrderSubmitPayload } from "../composer/composerHelpers";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  MINUS,
  formatLots,
  formatPredictQuote,
  formatUsd,
  parseDecimalToBigInt,
} from "../../utils/numFormat";
import { marketToRoute } from "../../utils/routes";

export interface QuickBetTrayProps {
  market: ExtendedMarketDto;
  open: boolean;
  isNo: boolean;
  /** Live midpoint probability in bps [0..10000]. */
  midBps: number;
  /** Best executable ask in bps for Yes / No (optional, falls back to midpoint). */
  bestYesAskBps?: number | null;
  bestNoAskBps?: number | null;
  walletConnected: boolean;
  submitting: boolean;
  xrayMode?: boolean;
  onClose: () => void;
  onConfirmQuickBet: (marketId: number, payload: SingleOrderSubmitPayload) => Promise<void>;
}

const TIF_IMMEDIATE_OR_CANCEL = 1;
const QUICK_AMOUNTS = [10, 50, 100] as const;

/**
 * Two-Step Inline Quick-Bet Tray (pure CSS `grid-template-rows: 0fr -> 1fr`, NO 1-click fills).
 * Shows `$` input, `+$10 / +$50 / +$100`, live `To Win` + `Est. fee`, explicit `Confirm Buy Yes/No` (`0x40`),
 * and `Full Event ->` link.
 */
export const QuickBetTray: React.FC<QuickBetTrayProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <QuickBetTrayInner {...props} />
      </Router>
    );
  }
  return <QuickBetTrayInner {...props} />;
};

const QuickBetTrayInner: React.FC<QuickBetTrayProps> = ({
  market,
  open,
  isNo,
  midBps,
  bestYesAskBps = null,
  bestNoAskBps = null,
  walletConnected,
  submitting,
  xrayMode = false,
  onClose,
  onConfirmQuickBet,
}) => {
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;
  const isDesk = depthRail.hasProvider && depthRail.isDesk;
  const offlineSimActive =
    depthRail.hasProvider && Boolean((extras as { isOfflineFallback?: boolean }).isOfflineFallback);
  const canTrade = walletConnected || offlineSimActive;
  const [amountStr, setAmountStr] = useState<string>("25");
  // Preserve last active side during the 240ms close transition so the closing tray never flickers.
  const [renderedIsNo, setRenderedIsNo] = useState<boolean>(isNo);
  useEffect(() => {
    if (open) {
      setRenderedIsNo(isNo);
    }
  }, [open, isNo]);
  const effectiveIsNo = open ? isNo : renderedIsNo;

  const quote = useMemo(
    () => formatPredictQuote(midBps, bestYesAskBps, bestNoAskBps),
    [midBps, bestYesAskBps, bestNoAskBps]
  );

  const execPriceBps = useMemo(() => {
    const raw = effectiveIsNo
      ? bestNoAskBps && bestNoAskBps > 0 && bestNoAskBps < 10_000
        ? bestNoAskBps
        : Math.max(100, Math.min(9_900, 10_000 - midBps))
      : bestYesAskBps && bestYesAskBps > 0 && bestYesAskBps < 10_000
        ? bestYesAskBps
        : Math.max(100, Math.min(9_900, midBps));
    return Math.max(100, Math.min(9_900, Math.round(raw)));
  }, [effectiveIsNo, midBps, bestYesAskBps, bestNoAskBps]);

  const spendMicro = useMemo(() => parseDecimalToBigInt(amountStr, 6) ?? 0n, [amountStr]);
  const feeBps = Math.max(0, Math.min(500, market.ammDynamicFeeBps ?? 0));

  const payout = useMemo(
    () =>
      computeBinaryPayout({
        spendMicro,
        priceBps: execPriceBps,
        feeBps,
      }),
    [spendMicro, execPriceBps, feeBps]
  );

  const addDelta = (deltaUsd: number) => {
    const curMicro = parseDecimalToBigInt(amountStr, 6) ?? 0n;
    const nextUsd = Number(curMicro) / 1_000_000 + deltaUsd;
    setAmountStr(Number.isInteger(nextUsd) ? String(nextUsd) : nextUsd.toFixed(2));
  };

  const canConfirm = canTrade && !submitting && payout.shares > 0n;
  const sideLabel = effectiveIsNo ? "No" : "Yes";
  const priceLabel = effectiveIsNo ? quote.noAskCents : quote.yesAskCents;
  const eventHref = marketToRoute(market);

  const returnLabel = useMemo(() => {
    const absFixed = Math.abs(payout.returnPct).toFixed(1);
    if (payout.returnPct < 0) return `${MINUS}${absFixed}%`;
    return `+${absFixed}%`;
  }, [payout.returnPct]);

  const handleConfirm = async () => {
    if (!canConfirm) return;
    // Allow modest slippage cap (+200 bps, clamped to 9900) for IOC Hybrid CLOB+AMM execution (0x40)
    const limitBps = Math.max(100, Math.min(9_900, execPriceBps + 200));
    try {
      await onConfirmQuickBet(market.marketId, {
        mode: "market",
        side: "BUY",
        isNo: effectiveIsNo,
        lots: payout.shares,
        priceValue: limitBps,
        pegOffsetBps: 0,
        floorBps: 0,
        tif: TIF_IMMEDIATE_OR_CANCEL,
      });
    } catch {
      // Upstream workspace handler surfaces error toast & receipt.
    }
  };

  const isCompactSlab = Boolean(market.microSlab?.isolated);
  const execOpcode = isCompactSlab ? "0x4A" : "0x40";
  const xraySummary = [
    `op=${execOpcode}`,
    `mkt=${market.marketId}`,
    `side=BUY ${sideLabel.toUpperCase()}`,
    `lots=${payout.shares.toString()}`,
    `lim=${Math.min(9_900, execPriceBps + 200)}bps`,
  ].join(" \u00B7 ");

  return (
    <div
      className={`quick-bet-accordion ${open ? "is-open" : ""}`}
      aria-hidden={!open}
      data-testid={`quick-bet-tray-${market.marketId}`}
    >
      <div className="quick-bet-accordion-inner">
        <div
          className="quick-bet-tray"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="quick-bet-head">
            <span className="quick-bet-side-title">
              <span className={`dot ${effectiveIsNo ? "dot-nadir" : "dot-zenith"}`} aria-hidden="true" />
              <span>{`Buy ${sideLabel}`}</span>
              <span className="num tone-muted">{priceLabel}</span>
            </span>
            <button
              type="button"
              className="btn btn-icon btn-ghost"
              aria-label="Close quick bet"
              tabIndex={open ? 0 : -1}
              onClick={onClose}
            >
              <X size={16} strokeWidth={1.75} aria-hidden="true" />
            </button>
          </div>

          <div className="input-box quick-bet-input">
            <span className="ticket-dollar-prefix">$</span>
            <input
              type="text"
              inputMode="decimal"
              className="num"
              aria-label={`Order amount in USD for ${market.symbol}`}
              tabIndex={open ? 0 : -1}
              value={amountStr}
              onChange={(e) => setAmountStr(e.target.value)}
              placeholder="25"
            />
          </div>

          <div className="quick-bet-chips">
            {QUICK_AMOUNTS.map((amt) => (
              <button
                key={amt}
                type="button"
                className="quick-bet-chip num"
                tabIndex={open ? 0 : -1}
                onClick={() => addDelta(amt)}
              >
                {`+$${amt}`}
              </button>
            ))}
          </div>

          <div className="quick-bet-summary">
            <div className="quick-bet-kv">
              <span className="quick-bet-kv-k">To Win</span>
              <span className="num tone-zenith quick-bet-towin">
                {payout.toWinMicro > 0n
                  ? `${formatUsd(payout.toWinMicro)} (${returnLabel})`
                  : EM_DASH}
              </span>
            </div>
            <div className="quick-bet-kv">
              <span className="quick-bet-kv-k">Est. fee</span>
              <span className="num tone-secondary">
                {spendMicro > 0n ? `${formatUsd(payout.feeMicro)} (${(feeBps / 100).toFixed(2)}%)` : EM_DASH}
              </span>
            </div>
            <div className="quick-bet-kv">
              <span className="quick-bet-kv-k">Shares</span>
              <span className="num tone-secondary">
                {payout.shares > 0n ? formatLots(payout.shares) : EM_DASH}
              </span>
            </div>
          </div>

          <div className="quick-bet-footer-row">
            <button
              type="button"
              className={`btn quick-bet-confirm ${effectiveIsNo ? "btn-nadir" : "btn-zenith"}`}
              disabled={!canConfirm}
              tabIndex={open ? 0 : -1}
              onClick={() => void handleConfirm()}
            >
              {submitting
                ? "Submitting..."
                : !canTrade
                  ? "Connect to Trade"
                  : walletConnected
                    ? `Confirm Buy ${sideLabel}`
                    : `Simulate Buy ${sideLabel}`}
            </button>
            <Link
              href={eventHref}
              className="quick-bet-full-link"
              tabIndex={open ? 0 : -1}
            >
              <span>Full Event</span>
              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
            </Link>
          </div>

          {isDesk && !effectiveXray && (
            <div className="ticket-desk-row label-meta num">
              <span>{`Limit ${(Math.min(9_900, execPriceBps + 200) / 100).toFixed(1)}¢`}</span>
              <span>{isCompactSlab ? "Compact 1¢–99¢ slab" : "Hybrid CLOB + pm-AMM"}</span>
            </div>
          )}

          {effectiveXray && (
            <div className="ticket-xray-block">
              {xraySummary}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
