import React from "react";
import "../../styles/launch.css";
import { CheckCircle2, Clock } from "lucide-react";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { formatCompactUsd, formatUsd } from "../../utils/numFormat";
import {
  computeGraduationBackstopCapMicro,
  parseBigIntSafe,
  type GraduationTelemetryView,
} from "./launchData";

export interface GraduationHudProps {
  graduation: GraduationTelemetryView;
  xrayMode?: boolean;
  compact?: boolean;
}

export const GraduationHud: React.FC<GraduationHudProps> = ({
  graduation,
  xrayMode = false,
  compact = false,
}) => {
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const burnedMicro = parseBigIntSafe(graduation.burnedFeesMicroUsdc);
  const burnedTargetMicro = parseBigIntSafe(graduation.burnedFeesTargetMicroUsdc, 2_500_000_000n);
  const bondMicro = parseBigIntSafe(graduation.lockedBondMicroUsdc);
  const bondTargetMicro = parseBigIntSafe(graduation.lockedBondTargetMicroUsdc, 5_000_000_000n);
  const dEffMicro = parseBigIntSafe(graduation.dEffMicroUsdc);
  const dEffTargetMicro = parseBigIntSafe(graduation.dEffTargetMicroUsdc, 25_000_000_000n);
  const mlpDepthMicro = parseBigIntSafe(graduation.mlpDepthMicroUsdc);
  const mtailDepthMicro = parseBigIntSafe(graduation.mtailDepthMicroUsdc);
  const clusterOiMicro = parseBigIntSafe(graduation.clusterOiNotionalMicro);
  const maxClusterOiMicro = parseBigIntSafe(graduation.maxClusterOiMicro, 1n);

  const backstopCapMicro = computeGraduationBackstopCapMicro(burnedMicro, bondMicro);
  const clusterCapPct =
    maxClusterOiMicro > 0n
      ? Math.min(100, Number((clusterOiMicro * 10_000n) / maxClusterOiMicro) / 100)
      : 0;

  const gate1Passed = burnedMicro >= burnedTargetMicro;
  const gate2Passed = graduation.activeHours >= graduation.targetActiveHours;
  const gate3Passed = graduation.uniqueTraders >= graduation.targetUniqueTraders;
  const gate4Passed = bondMicro >= bondTargetMicro;
  const passedCount = [gate1Passed, gate2Passed, gate3Passed, gate4Passed].filter(Boolean).length;

  const gates = [
    {
      id: "fee-reserve",
      step: "1. Fee Reserve",
      passed: gate1Passed,
      value: `${formatCompactUsd(burnedMicro, "$0")} / ${formatCompactUsd(burnedTargetMicro)}`,
      detail: "Net burned protocol fees",
    },
    {
      id: "active-depth",
      step: `2. ${graduation.targetActiveHours}h Active Depth`,
      passed: gate2Passed,
      value: `${graduation.activeHours} / ${graduation.targetActiveHours}h`,
      detail: `d_eff ${formatCompactUsd(dEffMicro, "$0")} / ${formatCompactUsd(dEffTargetMicro)}`,
    },
    {
      id: "unique-traders",
      step: `3. ${graduation.targetUniqueTraders}+ Unique Traders`,
      passed: gate3Passed,
      value: `${graduation.uniqueTraders} / ${graduation.targetUniqueTraders} wallets`,
      detail: "Sybil-resistant participation",
    },
    {
      id: "creator-bond",
      step: "4. 30d Creator Bond",
      passed: gate4Passed,
      value: `${formatCompactUsd(bondMicro, "$0")} / ${formatCompactUsd(bondTargetMicro)}`,
      detail: "Locked anti-rug bond",
    },
  ] as const;

  return (
    <section
      className="grad-hud"
      aria-label={`Core Vault Graduation HUD for ${graduation.symbol}`}
    >
      <div className="grad-hud-head">
        <div className="grad-hud-title-line">
          <h3 className="launch-panel-title">
            {graduation.symbol} {"\u2192"} Core Vault Graduation
          </h3>
          <span className="space-meta num">
            Backstop Cap: {formatUsd(backstopCapMicro, false, 0)}
          </span>
        </div>

        <span className="pillar-pill" data-pillar="launch">
          {passedCount} / 4 Gates
        </span>
      </div>

      <div className="grad-gates-grid">
        {gates.map((gate) => (
          <div
            key={gate.id}
            className={`grad-gate-tile ${gate.passed ? "is-passed" : ""}`}
          >
            <div className="grad-gate-tile-top">
              <span className="grad-gate-step">{gate.step}</span>
              {gate.passed ? (
                <CheckCircle2 size={14} strokeWidth={2} className="tone-zenith" aria-hidden="true" />
              ) : (
                <Clock size={14} strokeWidth={1.75} className="tone-warn" aria-hidden="true" />
              )}
            </div>
            <div className="grad-gate-val num">{gate.value}</div>
            <div className="grad-gate-detail num">{gate.detail}</div>
          </div>
        ))}
      </div>

      {!compact && isDesk && (
        <div className="launch-stat-row-3">
          <div>
            <div className="space-meta">mLP / mTAIL Tranche Depth</div>
            <div className="num pane-heading">
              {formatCompactUsd(mlpDepthMicro, "$0")} {"\u00B7"} {formatCompactUsd(mtailDepthMicro, "$0")}
            </div>
          </div>
          <div>
            <div className="space-meta">Backstop Cap Formula</div>
            <div className="num pane-heading">
              0.80 {"\u00D7"} (Burned Fees + Locked Bond)
            </div>
          </div>
          <div>
            <div className="space-meta">
              Cluster #{graduation.clusterId} Cap ({clusterCapPct.toFixed(0)}%)
            </div>
            <div
              className="meter-track"
              role="meter"
              aria-label={`Cluster cap ${clusterCapPct.toFixed(0)}%`}
              aria-valuenow={Math.round(clusterCapPct)}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <svg
                className="meter-svg"
                viewBox="0 0 100 6"
                preserveAspectRatio="none"
                aria-hidden="true"
              >
                <rect
                  x="0"
                  y="0"
                  width={Math.max(4, clusterCapPct)}
                  height="6"
                  rx="3"
                  className={
                    clusterCapPct >= 80
                      ? "meter-rect-nadir"
                      : clusterCapPct >= 55
                        ? "meter-rect-warn"
                        : "meter-rect-zenith"
                  }
                />
              </svg>
            </div>
          </div>
        </div>
      )}

      {isXray && (
        <div className="xray-block">
          op=0x0C:2 SyncGraduation {"\u00B7"} mkt={graduation.marketId} {"\u00B7"} cluster=
          {graduation.clusterId} {"\u00B7"} tier={graduation.marketTier} {"\u00B7"} d_eff=
          {graduation.dEffMicroUsdc} {"\u00B7"} cluster_oi={graduation.clusterOiNotionalMicro}/
          {graduation.maxClusterOiMicro}
        </div>
      )}
    </section>
  );
};

export default GraduationHud;
