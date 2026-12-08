import React, { useMemo, useState } from "react";
import "../../styles/launch.css";
import { ArrowRight, ArrowUpRight, Plus, Search } from "lucide-react";
import { Link, Router, useRouter } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { useStage3State } from "../../engine/stage3Client";
import type { Stage3WalletSigner } from "../../engine/stage3Types";
import { useDepthRail, type DisclosureDepth } from "../../hooks/useDepthRail";
import { formatCompactUsd, formatUsd, q64MicroToUsd, safeBigInt } from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute } from "../../utils/routes";
import { EventEmblem } from "../brand/EventEmblem";
import { AssetPairBadge, resolveLaunchAssetPair } from "../brand/AssetPairBadge";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { GraduationHud } from "./GraduationHud";
import {
  ALL_GENESIS_PHASES,
  GENESIS_PHASE_P1_CHALLENGE,
  GENESIS_PHASE_P1_OPEN,
  GENESIS_PHASE_P2_CCA,
  GENESIS_PHASE_SETTLED,
  formatPhaseLabel,
  formatAuctionSubtitle,
  formatSlotsCountdown,
  formatTargetKindLabel,
  fromStage3GenesisDto,
  getLaunchAssetKindKey,
  isVrfHazardActive,
  parseBigIntSafe,
  type GenesisAuctionView,
} from "./launchData";

function formatIndexSpotShort(usd: number): string {
  if (!(usd > 0) || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export interface FairLaunchIndexPageProps {
  markets?: readonly ExtendedMarketDto[];
  onSelectMarket?: (marketId: number) => void;
  xrayMode?: boolean;
  ownerPubkey?: string;
  gatewayUrl?: string;
  walletSigner?: Stage3WalletSigner | null;
  initialAuctions?: readonly GenesisAuctionView[];
}

type LaunchFilter = "all" | "sealed" | "cca" | "settled";
type AssetKindFilter = "all" | "0" | "1" | "2" | "3";

const SIMPLE_FILTER_OPTIONS: readonly SegmentedOption<LaunchFilter>[] = [
  { value: "all", label: "All Launches" },
  { value: "sealed", label: "Open for Bids" },
  { value: "cca", label: "Price Discovery" },
  { value: "settled", label: "Live & Graduated" },
];

const DESK_FILTER_OPTIONS: readonly SegmentedOption<LaunchFilter>[] = [
  { value: "all", label: "All Launches" },
  { value: "sealed", label: "Act 1 · Sealed" },
  { value: "cca", label: "Act 2 · CCA" },
  { value: "settled", label: "Act 3 · Vesting" },
];

const ASSET_KIND_OPTIONS: readonly SegmentedOption<AssetKindFilter>[] = [
  { value: "all", label: "All 4 Assets" },
  { value: "0", label: "Spot Token" },
  { value: "1", label: "Perpetual" },
  { value: "2", label: "Prediction Market" },
  { value: "3", label: "Structured Note" },
];

export const FairLaunchIndexPage: React.FC<FairLaunchIndexPageProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/launch">
        <FairLaunchIndexPageInner {...props} />
      </Router>
    );
  }
  return <FairLaunchIndexPageInner {...props} />;
};

const FairLaunchIndexPageInner: React.FC<FairLaunchIndexPageProps> = ({
  markets = [],
  onSelectMarket,
  xrayMode = false,
  ownerPubkey,
  gatewayUrl,
  walletSigner,
  initialAuctions,
}) => {
  const depthRail = useDepthRail();
  const depth: DisclosureDepth = depthRail.hasProvider
    ? depthRail.depth
    : xrayMode
      ? "xray"
      : "simple";
  const isDesk = depth === "desk" || depth === "xray";
  const isXray = depth === "xray";

  const availablePerps = useMemo(() => {
    const perps = markets.filter((m) => isPerpsMarket(m));
    return [...perps].sort((a, b) => {
      const rank = (sym: string) => {
        const u = sym.toUpperCase();
        if (u === "SOL-PERP") return 0;
        if (u === "BTC-PERP") return 1;
        if (u.includes("ETH")) return 2;
        if (u === "MEME-PERP") return 3;
        return 10;
      };
      return rank(a.symbol) - rank(b.symbol) || a.marketId - b.marketId;
    });
  }, [markets]);
  const [selectedPerpMarketId, setSelectedPerpMarketId] = useState<number | null>(null);
  const connectedPerp = useMemo(() => {
    if (selectedPerpMarketId !== null) {
      const matched = availablePerps.find((m) => m.marketId === selectedPerpMarketId);
      if (matched) return matched;
    }
    return (
      availablePerps.find((m) => m.symbol.toUpperCase() === "SOL-PERP") ??
      availablePerps[0] ??
      null
    );
  }, [availablePerps, selectedPerpMarketId]);
  const connectedPerpChangeBps = connectedPerp?.change24hBps ?? 0;

  const stage3 = useStage3State(ownerPubkey, gatewayUrl, walletSigner);
  const auctions: readonly GenesisAuctionView[] = useMemo(
    () =>
      initialAuctions
        ? initialAuctions
        : stage3.genesis.auctions.map(fromStage3GenesisDto),
    [initialAuctions, stage3.genesis.auctions]
  );
  const [filter, setFilter] = useState<LaunchFilter>("all");
  const [assetKindFilter, setAssetKindFilter] = useState<AssetKindFilter>("all");
  const [query, setQuery] = useState("");

  const visibleAuctions = useMemo(() => {
    const q = query.trim().toLowerCase();
    return auctions.filter((a) => {
      if (filter === "sealed" && a.phase > GENESIS_PHASE_P1_CHALLENGE) return false;
      if (filter === "cca" && a.phase !== GENESIS_PHASE_P2_CCA) return false;
      if (filter === "settled" && a.phase < GENESIS_PHASE_SETTLED) return false;
      if (assetKindFilter !== "all" && String(a.targetKind) !== assetKindFilter) return false;
      if (q.length > 0) {
        return `${a.symbol} ${a.title} ${a.subtitle}`.toLowerCase().includes(q);
      }
      return true;
    });
  }, [auctions, filter, assetKindFilter, query]);

  const featured = visibleAuctions[0] ?? auctions[0];

  return (
    <main className="launch-page" aria-label="Fair-Genesis Launch Directory">
      {availablePerps.length > 0 && connectedPerp && (
        <div className="launch-crumb-row">
          <div className="launch-perp-picker-group">
            <div className="input-box launch-asset-select-box">
              <EventEmblem
                market={connectedPerp}
                kind={connectedPerp.symbol.toUpperCase().startsWith("SOL") ? "sol" : undefined}
                size={28}
                gatewayUrl={gatewayUrl}
              />
              <select
                aria-label="Choose connected perpetual market"
                value={connectedPerp.marketId}
                onChange={(e) => {
                  const id = Number(e.target.value);
                  if (Number.isFinite(id)) setSelectedPerpMarketId(id);
                }}
              >
                {availablePerps.map((m) => {
                  const px = q64MicroToUsd(safeBigInt(m.markPriceQ64, 0n));
                  return (
                    <option key={m.marketId} value={m.marketId}>
                      {m.symbol} {px > 0 ? `\u00B7 ${formatIndexSpotShort(px)}` : ""}
                    </option>
                  );
                })}
              </select>
            </div>
            <Link
              href={marketToRoute(connectedPerp)}
              className="launch-back-link"
              onClick={() => onSelectMarket?.(connectedPerp.marketId)}
            >
              <span
                className={`num ${
                  connectedPerpChangeBps >= 0 ? "tone-zenith" : "tone-nadir"
                }`}
              >
                {connectedPerpChangeBps >= 0 ? "+" : ""}
                {(connectedPerpChangeBps / 100).toFixed(2)}%
              </span>
              <span>Perps</span>
              <ArrowUpRight size={13} aria-hidden="true" />
            </Link>
          </div>

          <div className="launch-crumb-actions">
            <span className="chip">
              {isDesk ? "Slot-0 Sniper Advantage: 0.00%" : "Anti-Sniper Protected"}
            </span>
            <Link href="/create?tab=launch" className="btn btn-noon launch-create-btn">
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              <span>Create Market</span>
            </Link>
          </div>
        </div>
      )}

      <header className="space-hero">
        <div className="space-hero-copy">
          <h1 className="space-title">Fair-Genesis Anti-Bundle Launches</h1>
          <p className="space-subtitle">
            {isDesk
              ? "Sealed blind price discovery, random close window, 20-epoch uniform clearing, and 0% exit tax on stop-losses."
              : "Blind price discovery, random closing window, fair uniform clearing, and 0% exit tax on stop-losses."}
          </p>
          <PlainGuideRail
            triggerLabel="How Fair-Genesis prevents sniping"
            headline="Launch Spot tokens, Perpetuals, Prediction markets, and Structured Notes with zero sniper advantage."
            steps={[
              {
                label: "Blind bids beat bots",
                body: "Everyone submits USDC with a private max price. Nobody can bundle slot-0 buys ahead of retail.",
              },
              {
                label: "One fair price for all",
                body: "After a random close window, every filled wallet settles at the exact same uniform clearing price.",
              },
              {
                label: "Graduate to core liquidity",
                body: "Perp and Spot launches pass 4 transparent on-chain gates before unlocking Meridian's unified margin engine.",
              },
            ]}
          />
        </div>

        {availablePerps.length === 0 && (
          <div className="space-hero-actions">
            <span className="chip">
              {isDesk ? "Slot-0 Sniper Advantage: 0.00%" : "Anti-Sniper Protected"}
            </span>
            <Link href="/create?tab=launch" className="btn btn-noon launch-create-btn">
              <Plus size={15} strokeWidth={2} aria-hidden="true" />
              <span>Create Market</span>
            </Link>
          </div>
        )}
      </header>

      <div className="space-tab-bar">
        <SegmentedControl
          options={isDesk ? DESK_FILTER_OPTIONS : SIMPLE_FILTER_OPTIONS}
          value={filter}
          onChange={setFilter}
          ariaLabel="Filter Fair-Genesis launches"
          variant="tabs"
        />

        <div className="input-box">
          <Search size={15} strokeWidth={1.75} aria-hidden="true" />
          <input
            type="search"
            aria-label="Search fair launches"
            placeholder="Search symbol or title..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
      </div>

      <div className="launch-asset-filter-row">
        <div
          className="launch-kind-pills"
          role="group"
          aria-label="Filter Fair-Genesis launches by asset type"
        >
          {ASSET_KIND_OPTIONS.map((opt) => {
            const active = assetKindFilter === opt.value;
            const kindKey =
              opt.value === "0"
                ? "spot"
                : opt.value === "1"
                  ? "perp"
                  : opt.value === "2"
                    ? "predict"
                    : opt.value === "3"
                      ? "structured"
                      : "all";
            return (
              <button
                key={opt.value}
                type="button"
                className={`launch-kind-filter-btn ${active ? "is-active" : ""}`}
                data-kind={kindKey}
                aria-pressed={active}
                onClick={() => setAssetKindFilter(opt.value)}
              >
                {kindKey !== "all" && (
                  <span className="launch-kind-dot" data-kind={kindKey} aria-hidden="true" />
                )}
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
        <span className="space-meta num">
          {visibleAuctions.length}/{auctions.length} launches {"\u00B7"} 4 Asset Kinds {"\u00B7"} 7 Phases
        </span>
      </div>

      {/* Production Curated Launchpad 2-Column Card Grid */}
      <section className="launch-card-grid" aria-label="Active Fair-Genesis Auctions">
        {visibleAuctions.map((a) => {
          const hazard = isVrfHazardActive(a);
          const escrowed = parseBigIntSafe(a.totalEscrowedUsdcMicro);
          const quorum = parseBigIntSafe(a.organicQuorumMicro, 1n);
          const quorumPct = Math.min(
            100,
            Math.round((Number(escrowed) / Math.max(1, Number(quorum))) * 100)
          );
          const targetSlot =
            a.phase === GENESIS_PHASE_P1_OPEN
              ? a.wMaxSlot
              : a.phase === GENESIS_PHASE_P2_CCA
                ? a.p2EndSlot
                : a.vestEndSlot;
          const kindKey = getLaunchAssetKindKey(a.targetKind);
          const assetPair = resolveLaunchAssetPair(a.symbol, a.targetKind);
          const statusTone = hazard
            ? "warn"
            : a.phase >= GENESIS_PHASE_SETTLED
              ? "zenith"
              : a.phase === GENESIS_PHASE_P1_OPEN
                ? "zenith"
                : "neutral";

          return (
            <article key={a.id} className="launch-pad-card">
              <div className="launch-pad-card-top">
                <AssetPairBadge primary={assetPair.primary} secondary={assetPair.secondary} size={52} />

                <div className="launch-pad-card-head">
                  <div className="launch-pad-badges">
                    <span className="launch-kind-badge" data-kind={kindKey}>
                      <span className="launch-kind-dot" data-kind={kindKey} aria-hidden="true" />
                      <span>{formatTargetKindLabel(a.targetKind)}</span>
                    </span>
                    <span className={`launch-status-pill is-${statusTone}`}>
                      <span className="launch-status-dot" aria-hidden="true" />
                      <span>
                        {hazard
                          ? isDesk
                            ? "RANDOM CLOSE LIVE"
                            : "Closing Live"
                          : formatPhaseLabel(a.phase, isDesk)}
                      </span>
                    </span>
                  </div>

                  <div className="launch-pad-title-row">
                    <h2 className="launch-pad-title">{a.title}</h2>
                    <span className="launch-pad-ticker num">{a.symbol}</span>
                  </div>
                  <p className="launch-pad-sub">{formatAuctionSubtitle(a, isDesk)}</p>
                </div>
              </div>

              <div className="launch-pad-metrics num">
                <div className="launch-pad-stat">
                  <span className="launch-pad-stat-k">Escrowed</span>
                  <span className="launch-pad-stat-v">{formatCompactUsd(escrowed, "$0")}</span>
                </div>
                <div className="launch-pad-stat">
                  <span className="launch-pad-stat-k">Est. Clear</span>
                  <span className="launch-pad-stat-v tone-zenith">
                    {formatUsd(parseBigIntSafe(a.lastClearingPriceMicro), false, 3)}
                  </span>
                </div>
                <div className="launch-pad-stat">
                  <span className="launch-pad-stat-k">{isDesk ? "Window" : "Sealed Bids"}</span>
                  <span className="launch-pad-stat-v">
                    {isDesk
                      ? formatSlotsCountdown(targetSlot, a.currentSlot)
                      : a.bidCount.toLocaleString("en-US")}
                  </span>
                </div>
              </div>

              <div className="launch-pad-bonding">
                <div className="launch-pad-bonding-head num">
                  <span className={quorumPct >= 100 ? "tone-zenith" : ""}>
                    {quorumPct}% funded
                  </span>
                  <span className="space-meta">
                    Goal {formatUsd(quorum, false, 0)}
                    {isDesk &&
                      ` \u00B7 POL ${formatCompactUsd(parseBigIntSafe(a.polUsdcMicro), "$0")}`}
                  </span>
                </div>
                <div
                  className="meter-track"
                  role="meter"
                  aria-label={`Quorum ${quorumPct}%`}
                  aria-valuenow={quorumPct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <svg
                    className="meter-svg"
                    viewBox="0 0 100 4"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <rect
                      x="0"
                      y="0"
                      width={Math.max(4, quorumPct)}
                      height="4"
                      rx="0"
                      className={quorumPct >= 100 ? "meter-rect-zenith" : "meter-rect-ink"}
                    />
                  </svg>
                </div>
                {isDesk && (
                  <span className="space-meta num">
                    VRF {a.vrfPayloadSizeBytes ?? 176}B Seal (150..270 slots) {"\u00B7"} Below-Floor{" "}
                    {formatCompactUsd(parseBigIntSafe(a.belowFloorEscrowMicro), "$0")}
                  </span>
                )}
              </div>

              {isXray && (
                <div className="xray-block">
                  id={a.auctionId} {"\u00B7"} op=0x88..0x90 {"\u00B7"} phase={a.phase} {"\u00B7"}{" "}
                  bids={a.bidCount} (root={a.rootBidCount}) {"\u00B7"} POL=
                  {formatCompactUsd(parseBigIntSafe(a.polUsdcMicro), "$0")}
                </div>
              )}

              <div className="launch-pad-footer">
                <span className="space-meta">0% Stop-Loss {"\u00B7"} Uniform Clearing</span>
                <Link
                  href={`/launch/${encodeURIComponent(a.id)}`}
                  className="launch-card-enter-btn"
                >
                  <span>Enter Arena</span>
                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </article>
          );
        })}
      </section>

      {isDesk && (
        <section className="launch-phases-overview" aria-label="MFG-ABE 7-Phase Lifecycle">
          <div className="launch-panel-head">
            <h2 className="launch-panel-title">MFG-ABE 7-Phase Protocol Lifecycle (0..=6)</h2>
            <span className="space-meta">
              Progressive POL skim: 20% [1.0x..1.5x] · 65% &gt;1.5x · 0% stop-loss
            </span>
          </div>
          <div className="hairline-list">
            {ALL_GENESIS_PHASES.map((p) => (
              <div key={p.phase} className="hairline-row launch-phase-row">
                <span className="pane-heading num">
                  Phase {p.phase} · {p.label}
                </span>
                <span className="space-meta">{p.summary}</span>
                {isXray && <span className="mono label-meta">{p.opcode}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

      {featured && <GraduationHud graduation={featured.graduation} xrayMode={xrayMode} />}
    </main>
  );
};

export default FairLaunchIndexPage;
