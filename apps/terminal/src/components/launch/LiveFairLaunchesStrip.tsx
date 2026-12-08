import React from "react";
import "../../styles/launch.css";
import { ArrowRight, Flame, Plus } from "lucide-react";
import { Link, Router, useRouter } from "wouter";
import { useStage3State } from "../../engine/stage3Client";
import type { Stage3WalletSigner } from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { formatCompactUsd } from "../../utils/numFormat";
import {
  GENESIS_PHASE_P1_OPEN,
  GENESIS_PHASE_P2_CCA,
  formatPhaseLabel,
  formatSlotsCountdown,
  fromStage3GenesisDto,
  isVrfHazardActive,
  parseBigIntSafe,
  type GenesisAuctionView,
} from "./launchData";

function resolveStripTokenIcon(symbol: string): string | null {
  const u = symbol.toUpperCase();
  if (u.startsWith("JUP")) return "/tokens/jup.svg";
  if (u.startsWith("SOL")) return "/tokens/sol.svg";
  if (u.startsWith("MBASIS") || u.includes("JITO")) return "/tokens/jitosol.svg";
  if (u.startsWith("BTC")) return "/tokens/btc.svg";
  if (u.startsWith("ETH")) return "/tokens/eth.svg";
  return null;
}

export interface LiveFairLaunchesStripProps {
  world?: "predict" | "perps";
  xrayMode?: boolean;
  ownerPubkey?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  auctions?: readonly GenesisAuctionView[];
}

export const LiveFairLaunchesStrip: React.FC<LiveFairLaunchesStripProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath={props.world === "perps" ? "/perps/sol-perp" : "/predict"}>
        <LiveFairLaunchesStripInner {...props} />
      </Router>
    );
  }
  return <LiveFairLaunchesStripInner {...props} />;
};

const LiveFairLaunchesStripInner: React.FC<LiveFairLaunchesStripProps> = ({
  world = "predict",
  xrayMode = false,
  ownerPubkey,
  gatewayUrl,
  walletSigner,
  auctions: auctionsProp,
}) => {
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const stage3 = useStage3State(ownerPubkey, gatewayUrl, walletSigner);
  // Never display offline fixture auctions ("JUP-PERP $18.4K") as live launches when connected to live Devnet!
  if (!auctionsProp && stage3.genesis.source !== "gateway") {
    return null;
  }
  const auctions: readonly GenesisAuctionView[] =
    auctionsProp ?? stage3.genesis.auctions.map(fromStage3GenesisDto);

  const activeLaunches = auctions.filter(
    (a) =>
      a.phase === GENESIS_PHASE_P1_OPEN ||
      a.phase === GENESIS_PHASE_P2_CCA ||
      a.phase === 2 ||
      a.phase === 4
  );

  if (activeLaunches.length === 0) {
    return null;
  }

  return (
    <section
      className="fair-strip"
      aria-label="Live Fair Launches"
      data-world={world}
    >
      <div className="fair-strip-left">
        <span className="fair-strip-heading">
          <Flame size={14} strokeWidth={1.8} aria-hidden="true" />
          <span>Live Fair Launches</span>
        </span>

        <div className="fair-strip-items">
          {activeLaunches.slice(0, 3).map((a) => {
            const hazard = isVrfHazardActive(a);
            const escrowed = parseBigIntSafe(a.totalEscrowedUsdcMicro);
            const quorum = parseBigIntSafe(a.organicQuorumMicro, 1n);
            const pct = Math.min(100, Math.round((Number(escrowed) / Math.max(1, Number(quorum))) * 100));
            const targetSlot =
              a.phase === GENESIS_PHASE_P1_OPEN ? a.wMaxSlot : a.p2EndSlot;
            const iconSrc = resolveStripTokenIcon(a.symbol);
            const dotTone = hazard ? "is-warn" : pct >= 100 ? "is-zenith" : "is-neutral";

            return (
              <Link
                key={a.id}
                href={`/launch/${encodeURIComponent(a.id)}`}
                className="fair-strip-pill"
              >
                {iconSrc && (
                  <img
                    src={iconSrc}
                    alt=""
                    width={18}
                    height={18}
                    className="fair-strip-icon"
                    decoding="async"
                  />
                )}
                <span className="fair-strip-sym">{a.symbol}</span>
                <span className={`fair-strip-state ${dotTone}`}>
                  <span className="fair-strip-dot" aria-hidden="true" />
                  <span>
                    {hazard
                      ? isDesk
                        ? "VRF Close Live"
                        : "Closing Live"
                      : formatPhaseLabel(a.phase, isDesk)}
                  </span>
                </span>
                <span className="fair-strip-meta num">
                  {formatCompactUsd(escrowed, "$0")} · {pct}%
                  {isDesk ? ` · ${formatSlotsCountdown(targetSlot, a.currentSlot)}` : ""}
                </span>
                {isXray && <span className="mono fair-strip-meta">#{a.auctionId}</span>}
              </Link>
            );
          })}
        </div>
      </div>

      <div className="fair-strip-actions">
        <span className="fair-strip-meta">
          {isDesk ? "0.00% Sniper Edge" : "Anti-Sniper Protected"}
        </span>
        <Link href="/create?tab=launch" className="fair-strip-create-link">
          <Plus size={13} strokeWidth={2} aria-hidden="true" />
          <span>Create</span>
        </Link>
        <Link href="/launch" className="btn btn-sm btn-ghost">
          <span>All Launches</span>
          <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
        </Link>
      </div>
    </section>
  );
};

export default LiveFairLaunchesStrip;
