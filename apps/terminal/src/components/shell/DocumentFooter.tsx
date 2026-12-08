import React, { useEffect, useRef, useState } from "react";
import { Activity, ExternalLink, ShieldCheck } from "lucide-react";
import { Link, Router, useRouter } from "wouter";
import type { ActivityEventDto } from "@meridian/sdk/api-types";
import { solscanAccountUrl, type NetworkConfig } from "../../config/networks";
import type { ExtendedHealthDto } from "../../engine/apiTypes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { formatClockHms } from "../../utils/numFormat";

export interface DocumentFooterProps {
  health: ExtendedHealthDto | null;
  wsConnected: boolean;
  networkConfig: NetworkConfig;
  activityEvents?: readonly ActivityEventDto[];
  proofsPassedCount?: number | null;
  proofsTotalCount?: number;
  xrayMode?: boolean;
  onOpenActivity?: () => void;
}

function truncateProgramId(pk: string): string {
  if (!pk || pk.length <= 12) return pk;
  return `${pk.slice(0, 6)}\u2026${pk.slice(-5)}`;
}

/**
 * MERIDIAN Non-Fixed 48px Document Footer at the bottom of normal document scroll.
 * Surfaces Solana Devnet badge, Solscan Program link, live Devnet slot, 100% Backed status,
 * latest rate-limited activity pill, live Devnet Proofs link, and TradingView attribution.
 */
export const DocumentFooter: React.FC<DocumentFooterProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/predict">
        <DocumentFooterInner {...props} />
      </Router>
    );
  }
  return <DocumentFooterInner {...props} />;
};

const DocumentFooterInner: React.FC<DocumentFooterProps> = ({
  health,
  wsConnected,
  networkConfig,
  activityEvents = [],
  proofsPassedCount = null,
  proofsTotalCount = 7,
  xrayMode = false,
  onOpenActivity,
}) => {
  const latestIncoming = activityEvents[0] ?? null;
  const [displayedActivity, setDisplayedActivity] = useState<ActivityEventDto | null>(
    latestIncoming
  );
  const lastUpdateMsRef = useRef<number>(latestIncoming ? Date.now() : 0);
  const displayedSeqRef = useRef<number | null>(latestIncoming?.seq ?? null);

  useEffect(() => {
    if (!latestIncoming) {
      displayedSeqRef.current = null;
      lastUpdateMsRef.current = 0;
      setDisplayedActivity(null);
      return;
    }
    if (displayedSeqRef.current === latestIncoming.seq) {
      return;
    }
    const now = Date.now();
    const elapsed = now - lastUpdateMsRef.current;
    if (displayedSeqRef.current === null || elapsed >= 2_000) {
      lastUpdateMsRef.current = now;
      displayedSeqRef.current = latestIncoming.seq;
      setDisplayedActivity(latestIncoming);
      return;
    }
    const timer = window.setTimeout(() => {
      lastUpdateMsRef.current = Date.now();
      displayedSeqRef.current = latestIncoming.seq;
      setDisplayedActivity(latestIncoming);
    }, 2_000 - elapsed);
    return () => window.clearTimeout(timer);
  }, [latestIncoming]);

  const depthRail = useDepthRail();
  const showDeskOrXray = depthRail.hasProvider
    ? depthRail.depth === "desk" || depthRail.depth === "xray"
    : xrayMode;
  const isOfflineSim = !wsConnected && health?.rpcMode === "offline-sim";
  const slotText = showDeskOrXray
    ? health
      ? `Slot ${health.slot.toLocaleString("en-US")}`
      : "Syncing\u2026"
    : isOfflineSim
      ? "Simulated"
      : health
        ? "Live Ledger"
        : "Syncing\u2026";
  const isDriftAlert =
    health !== null && (!health.vaultConservationOk || health.conservationDriftMicro !== "0");
  const conservationText =
    health === null
      ? "Vaults: Checking"
      : isDriftAlert
        ? xrayMode
          ? `Vault Alert: ${health.conservationDriftMicro} \u00B5USDC`
          : "Vault Alert"
        : xrayMode
          ? "100% Backed \u00B7 0 \u00B5USDC"
          : "100% Backed \u00B7 $0 diff";

  const proofsLabel =
    typeof proofsPassedCount === "number"
      ? `Devnet Proofs (${proofsPassedCount}/${proofsTotalCount})`
      : `Devnet Proofs (${proofsTotalCount})`;

  const programExplorerUrl =
    networkConfig.solscanProgramUrl ?? solscanAccountUrl(networkConfig.programId);

  return (
    <footer className="doc-footer">
      <div className="doc-footer-group">
        <span className="chip" title={`Solana Devnet RPC: ${networkConfig.rpcUrl}`}>
          <span
            className={`dot ${!wsConnected || isDriftAlert ? "dot-nadir" : "dot-zenith"}`}
            aria-hidden="true"
          />
          <span>Solana Devnet</span>
        </span>

        <a
          href={programExplorerUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="doc-footer-link mono"
          title={`View Meridian program ${networkConfig.programId} on Solscan (Devnet)`}
        >
          <span>{truncateProgramId(networkConfig.programId)}</span>
          <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
        </a>

        <span className="num">{slotText}</span>

        <span className={isDriftAlert ? "num tone-nadir" : "num"}>{conservationText}</span>
      </div>

      <div className="doc-footer-group">
        {displayedActivity && (
          <button
            type="button"
            className="doc-footer-activity"
            onClick={onOpenActivity}
            title="Inspect live protocol activity stream"
          >
            <Activity size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="num tone-muted">{formatClockHms(displayedActivity.tsMs)}</span>
            <span className="doc-footer-activity-text">
              {xrayMode ? `${displayedActivity.opcodeHex} \u00B7 ` : ""}
              {displayedActivity.summary}
            </span>
          </button>
        )}

        <Link href="/proofs" className="doc-footer-link">
          <ShieldCheck size={14} strokeWidth={1.75} aria-hidden="true" />
          <span className="num">{proofsLabel}</span>
        </Link>

        <a
          href="https://www.tradingview.com/"
          target="_blank"
          rel="noopener noreferrer"
          className="doc-footer-link"
        >
          <span>Charts by TradingView</span>
          <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
        </a>
      </div>
    </footer>
  );
};
