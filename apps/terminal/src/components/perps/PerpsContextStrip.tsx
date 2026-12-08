import React, { useEffect, useMemo, useState } from "react";
import { AlertTriangle, ArrowRight, ShieldCheck } from "lucide-react";
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import type { ExtendedMarginResponse, ExtendedMarketDto } from "../../engine/apiTypes";
import {
  classifyCommunityMarketType,
  resolveMicroSlabActions,
  type AtRiskAccountDto,
  type MicroSlabActionSpec,
} from "../../engine/microSlabActions";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import { formatUsd, safeBigInt } from "../../utils/numFormat";

export interface PerpsContextStripProps {
  market: ExtendedMarketDto | null;
  allMarkets?: readonly ExtendedMarketDto[];
  margin: ExtendedMarginResponse | null;
  atRiskAccounts?: readonly AtRiskAccountDto[];
  submitting?: boolean;
  xrayMode?: boolean;
  onSettleContingentPerp?: (
    marketId: number | string,
    eventMarketId?: number,
    targetPerpMarketId?: number
  ) => Promise<void> | void;
  onManageMicroSlab?: (
    marketId: number,
    action: ManageMicroSlabArgs["action"],
    opts?: {
      amountMicroUsdc?: bigint;
      primaryMargin?: string;
      victimMargin?: string;
      sourceMarketId?: number;
      anchorMarketId?: number;
      linkedEventMarketId?: number;
    }
  ) => Promise<void> | void;
}

export function formatCooldownMmSs(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const mm = String(Math.floor(clamped / 60)).padStart(2, "0");
  const ss = String(clamped % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function formatCompactFeeUsd(micro: bigint): string {
  const usd = Number(micro) / 1_000_000;
  if (!Number.isFinite(usd) || usd <= 0) return "$0";
  if (usd >= 1_000_000) return `$${(usd / 1_000_000).toFixed(1)}M`;
  if (usd >= 1_000) {
    const k = usd / 1_000;
    return `$${Number.isInteger(k) ? k.toFixed(0) : k.toFixed(1)}k`;
  }
  return `$${usd.toFixed(0)}`;
}

/**
 * MERIDIAN V4.5 sleek 36px single-row Perps Context Strip rendered directly beneath `PerpsMarketBar`
 * ONLY when `market.microSlab?.isolated` is true OR `liveCooldownRemS > 0`.
 * - `#7` Micro-Slab: Bond status · Graduation X/72h · Fees $X/$2.5k + `[Checkpoint]` + `[Manage ->]`
 * - `#4` Jump-CVaR: High-contrast `Anomaly cooldown MM:SS · IM ×1.35` badge
 */
export const PerpsContextStrip: React.FC<PerpsContextStripProps> = ({
  market,
  allMarkets = [],
  margin,
  atRiskAccounts = [],
  submitting = false,
  xrayMode = false,
  onSettleContingentPerp,
  onManageMicroSlab,
}) => {
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const isDesk = depthRail.hasProvider ? depthRail.isDesk || depthRail.isXray : true;
  const isXray = depthRail.hasProvider ? depthRail.isXray : xrayMode;
  const baseCooldownRemS = Math.max(0, Math.floor(market?.anomalyCooldown?.liveCooldownRemS ?? 0));
  const [liveCooldownRemS, setLiveCooldownRemS] = useState<number>(baseCooldownRemS);
  const [confirmArmed, setConfirmArmed] = useState<boolean>(false);
  const [contingentStatus, setContingentStatus] = useState<string | null>(null);
  const [settlingContingent, setSettlingContingent] = useState<boolean>(false);

  useEffect(() => {
    setLiveCooldownRemS(baseCooldownRemS);
  }, [baseCooldownRemS, market?.marketId]);

  useEffect(() => {
    setConfirmArmed(false);
    setContingentStatus(null);
  }, [market?.marketId]);

  useEffect(() => {
    if (liveCooldownRemS <= 0) return;
    const id = setInterval(() => {
      setLiveCooldownRemS((prev) => (prev > 0 ? prev - 1 : 0));
    }, 1000);
    return () => clearInterval(id);
  }, [liveCooldownRemS > 0]);

  const micro = market?.microSlab;
  const isIsolated = Boolean(micro?.isolated);
  const isContingent = Boolean(market?.isContingentPerp);

  const primaryAction = useMemo<MicroSlabActionSpec | null>(() => {
    if (!market || !micro?.isolated) return null;
    const ownPerp = margin?.perpPositions.find((p) => p.marketId === market.marketId);
    const actions = resolveMicroSlabActions({
      market,
      callerPubkey: margin?.owner ?? null,
      callerMarginPubkey: margin?.marginPubkey ?? null,
      atRiskAccounts,
      callerRealizedPnlMicro: ownPerp?.realizedPnlMicro ?? null,
      xrayMode,
    });
    return (
      actions.find((a) => a.action === 8) ??
      actions.find((a) => a.action === 0) ??
      actions.find((a) => a.action === 3) ??
      actions.find((a) => a.action === 2) ??
      actions[0] ??
      null
    );
  }, [market, micro?.isolated, margin, atRiskAccounts, xrayMode]);

  if (!market || (!isIsolated && !isContingent && liveCooldownRemS <= 0)) {
    return null;
  }

  const triggerEventMarket =
    isContingent && market.contingentEventMarketId
      ? allMarkets.find((m) => m.marketId === market.contingentEventMarketId)
      : undefined;
  const targetPerpMarket =
    isContingent && market.contingentTargetPerpMarketId
      ? allMarkets.find((m) => m.marketId === market.contingentTargetPerpMarketId)
      : undefined;
  const triggerOutcomeLabel = market.contingentTriggerOutcome === 1 ? "YES" : "NO";

  const handleSettleContingent = async () => {
    if (!market || settlingContingent || submitting) return;
    setSettlingContingent(true);
    setContingentStatus(null);
    try {
      if (onSettleContingentPerp) {
        await onSettleContingentPerp(
          market.marketId,
          market.contingentEventMarketId,
          market.contingentTargetPerpMarketId
        );
        setContingentStatus(
          isXray
            ? `0x44 SettleContingentPerp dispatched for #${market.marketId}`
            : `Settled contingent perp ${market.symbol}`
        );
      } else {
        const res = await extras.settleContingentPerp(market.marketId);
        setContingentStatus(res.message);
      }
    } catch (err) {
      setContingentStatus(err instanceof Error ? err.message : String(err));
    } finally {
      setSettlingContingent(false);
    }
  };

  const bondUsdText = micro
    ? formatUsd(safeBigInt(micro.bondMicroUsdc, 500_000_000n), false, 0)
    : "$500";
  const minCkpts = micro?.gradMinCkpts && micro.gradMinCkpts > 0 ? micro.gradMinCkpts : 73;
  const ckptCount = micro?.gradCkptCount ?? 0;
  const cumFeesMicro = safeBigInt(micro?.cumRealFeesMicro, 0n);
  const minFeesMicro = safeBigInt(micro?.gradMinRealFeesMicro, 2_500_000_000n);
  const depthUsd = safeBigInt(micro?.isoPoolMicro, 0n);
  const minDepthKusd = micro?.minDepthKusd && micro.minDepthKusd > 0 ? micro.minDepthKusd : 50;
  const marketKindLabel = classifyCommunityMarketType(market);

  const handleActionClick = () => {
    if (!primaryAction || primaryAction.disabledReason || !onManageMicroSlab || submitting) return;
    if (primaryAction.requiresConfirm && !confirmArmed) {
      setConfirmArmed(true);
      return;
    }
    setConfirmArmed(false);
    void onManageMicroSlab(market.marketId, primaryAction.action, {
      amountMicroUsdc: primaryAction.amountMicroUsdc,
      primaryMargin: primaryAction.primaryMargin,
      victimMargin: primaryAction.victimMargin,
      sourceMarketId: primaryAction.sourceMarketId,
      anchorMarketId: primaryAction.anchorMarketId,
      linkedEventMarketId: primaryAction.linkedEventMarketId,
    });
  };

  return (
    <div
      className="perps-context-strip"
      role="region"
      aria-label="Market lifecycle and risk context"
    >
      <div className="perps-context-group">
        {isIsolated && micro && (
          <>
            <span className="perps-context-pill">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>
                {micro.graduated
                  ? `${marketKindLabel} \u00B7 Upgraded`
                  : `${marketKindLabel} \u00B7 ${bondUsdText} Bond Isolated`}
              </span>
            </span>
            <span className="perps-context-sep" aria-hidden="true">
              {"\u00B7"}
            </span>
            <span className="perps-context-stat num num-cond">
              Core Upgrade <strong>{`${ckptCount}/${minCkpts}`}</strong>
            </span>
            {isDesk && (
              <>
                <span className="perps-context-sep" aria-hidden="true">
                  {"\u00B7"}
                </span>
                <span className="perps-context-stat num num-cond">
                  Burned Fees{" "}
                  <strong>
                    {`${formatCompactFeeUsd(cumFeesMicro)}/${formatCompactFeeUsd(minFeesMicro)}`}
                  </strong>
                </span>
                <span className="perps-context-sep" aria-hidden="true">
                  {"\u00B7"}
                </span>
                <span className="perps-context-stat num num-cond">
                  Depth <strong>{`${formatCompactFeeUsd(depthUsd)}/$${minDepthKusd}k`}</strong>
                </span>
                <span className="perps-context-sep" aria-hidden="true">
                  {"\u00B7"}
                </span>
                <span className="perps-context-stat num num-cond">
                  Bond <strong>30d</strong>
                </span>
              </>
            )}
            {isXray && (
              <>
                <span className="perps-context-sep" aria-hidden="true">
                  {"\u00B7"}
                </span>
                <span className="perps-context-stat mono">
                  {`0x47 ManageMicroSlab · MicroSlabInitExt 16B · prefix=${micro.creatorMarginKeyPrefix}`}
                </span>
              </>
            )}
          </>
        )}

        {isContingent && (
          <>
            <span className="perps-context-pill">
              <ShieldCheck size={13} aria-hidden="true" />
              <span>Contingent Perp</span>
            </span>
            <span className="perps-context-sep" aria-hidden="true">
              {"\u00B7"}
            </span>
            <span className="perps-context-stat">
              {`Activates if ${
                triggerEventMarket?.symbol ?? `Event #${market.contingentEventMarketId ?? 0}`
              } resolves ${triggerOutcomeLabel} \u2192 ${
                targetPerpMarket?.symbol ?? `Perp #${market.contingentTargetPerpMarketId ?? 1}`
              }`}
            </span>
            {isXray && (
              <>
                <span className="perps-context-sep" aria-hidden="true">
                  {"\u00B7"}
                </span>
                <span className="perps-context-stat mono">
                  {`0x44 SettleContingentPerp · event=#${market.contingentEventMarketId ?? 0} -> target=#${market.contingentTargetPerpMarketId ?? 1}`}
                </span>
              </>
            )}
            {contingentStatus && (
              <span className="perps-context-stat" role="status">
                {contingentStatus}
              </span>
            )}
          </>
        )}

        {liveCooldownRemS > 0 && (
          <span
            className="perps-context-pill is-cooldown num num-cond"
            role="status"
            aria-label={`Volatility Cooldown ${formatCooldownMmSs(liveCooldownRemS)}, 1.35x margin`}
          >
            <AlertTriangle size={13} aria-hidden="true" />
            <span>{`Volatility Cooldown ${formatCooldownMmSs(liveCooldownRemS)} \u00B7 1.35\u00D7 Margin`}</span>
          </span>
        )}
      </div>

      {(isIsolated || isContingent) && (
        <div className="perps-context-actions">
          {isContingent && (
            <button
              type="button"
              className="perps-context-btn"
              disabled={submitting || settlingContingent}
              onClick={() => void handleSettleContingent()}
            >
              {settlingContingent
                ? "Settling..."
                : isXray
                  ? "Settle Contingent Perp (0x44)"
                  : "Settle Contingent Perp"}
            </button>
          )}
          {primaryAction && onManageMicroSlab && (
            <button
              type="button"
              className={`perps-context-btn ${
                primaryAction.requiresConfirm || confirmArmed ? "is-warn" : ""
              }`}
              disabled={submitting || Boolean(primaryAction.disabledReason)}
              aria-label={
                confirmArmed
                  ? `Confirm ${primaryAction.label} for ${market.symbol}`
                  : `${primaryAction.label} for ${market.symbol}`
              }
              title={primaryAction.disabledReason ?? primaryAction.warnNote ?? primaryAction.description}
              onClick={handleActionClick}
            >
              {confirmArmed
                ? `Confirm ${primaryAction.action === 3 ? "Reset Check" : primaryAction.label}`
                : primaryAction.action === 3 && !primaryAction.requiresConfirm
                  ? "Log Hourly Check"
                  : primaryAction.label}
            </button>
          )}
          {isIsolated && (
            <a
              href="/portfolio#micro"
              className="perps-context-link"
              aria-label={`Manage ${market.symbol} community micro-slab in Portfolio`}
              onClick={(e) => {
                if (typeof window !== "undefined") {
                  e.preventDefault();
                  window.history.pushState(null, "", "/portfolio#micro");
                  window.dispatchEvent(new PopStateEvent("popstate"));
                }
              }}
            >
              <span>Manage</span>
              <ArrowRight size={13} aria-hidden="true" />
            </a>
          )}
        </div>
      )}
    </div>
  );
};
