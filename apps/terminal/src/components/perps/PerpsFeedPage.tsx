import React, { useEffect, useMemo, useState } from "react";
import "../../styles/predict.css";
import { ArrowRight, ArrowUpRight, Plus, Search } from "lucide-react";
import { Link } from "wouter";
import type { ExtendedMarketDto } from "../../engine/apiTypes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { EventEmblem } from "../brand/EventEmblem";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { LiveFairLaunchesStrip } from "../launch/LiveFairLaunchesStrip";
import { AsciiProbabilityField } from "../visuals/AsciiProbabilityField";
import {
  formatBpsPct,
  formatCompactUsd,
  formatPrice,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute } from "../../utils/routes";

export type PerpsCategoryKey =
  | "all"
  | "crypto"
  | "formula"
  | "funding"
  | "equities"
  | "fx_metals";

export type PerpsScopeKey = "all" | "live" | "launchable";
export type PerpsSortKey = "featured" | "movers" | "oi";

export interface PerpsFeedPageProps {
  readonly markets: readonly ExtendedMarketDto[];
  readonly walletPubkeyStr?: string;
  readonly gatewayUrl?: string;
  readonly xrayMode?: boolean;
  readonly onSelectMarket?: (marketId: number) => void;
  readonly onOpenCreateMarket?: () => void;
}

interface LaunchablePythPerpItem {
  readonly feedId: number;
  readonly symbol: string;
  readonly baseAsset: string;
  readonly name: string;
  readonly assetType: string;
  readonly priceUsd: number | null;
  readonly priceKind?: "usd" | "fx" | "yield";
}

const CATEGORY_TABS: ReadonlyArray<{ id: PerpsCategoryKey; label: string }> = [
  { id: "all", label: "All" },
  { id: "crypto", label: "Crypto" },
  { id: "formula", label: "Formula & Event" },
  { id: "funding", label: "Funding Swaps" },
  { id: "equities", label: "Stocks & ETFs" },
  { id: "fx_metals", label: "FX & Metals" },
];

const SCOPE_OPTIONS: readonly SegmentedOption<PerpsScopeKey>[] = [
  { value: "all", label: "All" },
  { value: "live", label: "Live On-Chain" },
  { value: "launchable", label: "3,285+ Pyth" },
];

const SORT_OPTIONS: readonly SegmentedOption<PerpsSortKey>[] = [
  { value: "featured", label: "Featured" },
  { value: "movers", label: "24h Movers" },
  { value: "oi", label: "Open Interest" },
];

function classifyPerpCategory(m: ExtendedMarketDto): PerpsCategoryKey {
  if (m.fundingRate) return "funding";
  if (m.equation || m.isContingentPerp) return "formula";
  const sym = m.symbol.toUpperCase();
  if (sym.includes("NVDA") || sym.includes("TSLA") || sym.includes("AAPL") || sym.includes("SPY")) {
    return "equities";
  }
  if (sym.includes("EUR") || sym.includes("JPY") || sym.includes("XAU") || sym.includes("WTI")) {
    return "fx_metals";
  }
  return "crypto";
}

function perpCategoryLabel(cat: PerpsCategoryKey): string {
  switch (cat) {
    case "crypto":
      return "Crypto Perp";
    case "formula":
      return "Formula / Event";
    case "funding":
      return "Funding Swap";
    case "equities":
      return "US Equity";
    case "fx_metals":
      return "FX & Metals";
    default:
      return "Perpetual";
  }
}

function formatPerpMarkDisplay(m: ExtendedMarketDto): string {
  if (m.fundingRate) {
    return `${formatBpsPct(m.fundingRate.impliedAprBps, true, 1)} APR`;
  }
  const q = safeBigInt(m.markPriceQ64, 0n);
  const usd = q64MicroToUsd(q);
  if (!(usd > 0)) return "Syncing";
  return formatPrice(BigInt(Math.round(usd * 1_000_000)), m.tickSizeMicroUsdc ?? 10_000, false);
}

function formatLaunchablePrice(item: LaunchablePythPerpItem): string {
  const px = item.priceUsd;
  if (px === null || !Number.isFinite(px) || px <= 0) return "Pyth Live";
  if (item.priceKind === "yield") return `${px.toFixed(2)}%`;
  if (item.priceKind === "fx" || item.assetType === "fx") {
    return px >= 50 ? px.toFixed(2) : px.toFixed(4);
  }
  if (px >= 1000) return `$${px.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (px >= 1) return `$${px.toFixed(2)}`;
  return `$${px.toPrecision(3)}`;
}

function resolveLaunchableLogo(item: LaunchablePythPerpItem): string | undefined {
  const base = item.baseAsset.split("/")[0]!.replace(/[^A-Z0-9]/g, "").toUpperCase();
  if (item.assetType === "equity" && /^[A-Z]{1,6}$/.test(base)) {
    return `https://assets.parqet.com/logos/symbol/${base}?format=png`;
  }
  if (item.assetType === "fx") {
    const parts = item.baseAsset.toUpperCase().split("/");
    const ccy = parts[0] === "USD" && parts[1] ? parts[1] : parts[0];
    const map: Record<string, string> = {
      EUR: "eu", GBP: "gb", JPY: "jp", CHF: "ch", AUD: "au", CAD: "ca", NZD: "nz",
      MXN: "mx", SGD: "sg", HKD: "hk", BRL: "br", ZAR: "za", CLP: "cl", COP: "co", IDR: "id",
    };
    const iso = ccy ? map[ccy.slice(0, 3)] : undefined;
    if (iso) return `https://flagcdn.com/w80/${iso}.png`;
  }
  if (item.assetType === "metal" || item.assetType === "commodity") {
    if (base.includes("GOLD") || base.includes("XAU")) return "https://assets.parqet.com/logos/symbol/GLD?format=png";
    if (base.includes("SILVER") || base.includes("XAG")) return "https://assets.parqet.com/logos/symbol/SLV?format=png";
    if (base.includes("BRENT")) return "https://assets.parqet.com/logos/symbol/BNO?format=png";
    if (base.includes("WTI") || base.includes("OIL")) return "https://assets.parqet.com/logos/symbol/USO?format=png";
    if (base.includes("COPPER") || base.includes("XCU")) return "https://assets.parqet.com/logos/symbol/CPER?format=png";
    if (base.includes("NATGAS")) return "https://assets.parqet.com/logos/symbol/BOIL?format=png";
    return "https://assets.parqet.com/logos/symbol/DBC?format=png";
  }
  if (item.assetType === "crypto" && /^[A-Z0-9]{2,8}$/.test(base)) {
    return `https://icon.gateimg.com/images/coin_icon/64/${base.toLowerCase()}.png`;
  }
  return undefined;
}

function normalizeSparkline01(series: readonly number[] | undefined): number[] {
  if (!series || series.length < 2) return [0.46, 0.49, 0.52, 0.51, 0.56, 0.58];
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min;
  if (!(span > 0)) return series.map(() => 0.5);
  return series.map((v) => 0.15 + ((v - min) / span) * 0.7);
}

export const PerpsFeedPage: React.FC<PerpsFeedPageProps> = ({
  markets,
  walletPubkeyStr,
  gatewayUrl = "",
  xrayMode = false,
  onSelectMarket,
  onOpenCreateMarket,
}) => {
  const depthRail = useDepthRail();
  const effectiveXray = depthRail.hasProvider ? depthRail.xrayMode : xrayMode;

  const [category, setCategory] = useState<PerpsCategoryKey>("all");
  const [scope, setScope] = useState<PerpsScopeKey>("all");
  const [sortBy, setSortBy] = useState<PerpsSortKey>("featured");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [launchableFeeds, setLaunchableFeeds] = useState<readonly LaunchablePythPerpItem[]>([]);

  const apiBase = (gatewayUrl ?? "").replace(/\/+$/, "");

  const livePerps = useMemo(() => {
    return markets.filter(isPerpsMarket).sort((a, b) => {
      const rank = (m: ExtendedMarketDto) => {
        const u = m.symbol.toUpperCase();
        if (u === "SOL-PERP") return 0;
        if (u === "BTC-PERP") return 1;
        if (u === "ETH-PERP") return 2;
        if (m.equation) return 4;
        if (m.fundingRate) return 5;
        return 8;
      };
      return rank(a) - rank(b) || a.marketId - b.marketId;
    });
  }, [markets]);

  // Fetch live Pyth Lazer global perp candidates (stocks, FX, metals, crypto) for discovery
  useEffect(() => {
    if (typeof window === "undefined") return;
    const q = searchQuery.trim();
    const assetTypeParam =
      q.length > 0
        ? "all"
        : category === "equities"
          ? "equity"
          : category === "fx_metals"
            ? "commodities"
            : "equity";
    let alive = true;
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const endpoint = apiBase
            ? `${apiBase}/api/directory/pyth-lazer?q=${encodeURIComponent(q)}&asset_type=${encodeURIComponent(assetTypeParam)}&limit=12`
            : `/api/directory/pyth-lazer?q=${encodeURIComponent(q)}&asset_type=${encodeURIComponent(assetTypeParam)}&limit=12`;
          const res = await fetch(endpoint);
          if (!res.ok || !alive) return;
          const json = (await res.json()) as { ok?: boolean; items?: LaunchablePythPerpItem[] };
          if (json.ok && Array.isArray(json.items) && alive) {
            setLaunchableFeeds(json.items);
          }
        } catch {
          // Offline safe
        }
      })();
    }, q.length > 0 ? 220 : 0);
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [apiBase, category, searchQuery]);

  const heroPerp = useMemo(() => {
    return (
      livePerps.find((m) => m.symbol.toUpperCase() === "SOL-PERP") ?? livePerps[0] ?? null
    );
  }, [livePerps]);

  const visibleLivePerps = useMemo(() => {
    if (scope === "launchable") return [];
    const q = searchQuery.trim().toLowerCase();
    const filtered = livePerps.filter((m) => {
      if (category !== "all" && classifyPerpCategory(m) !== category) return false;
      if (q.length > 0) {
        return `${m.symbol} ${m.title}`.toLowerCase().includes(q);
      }
      return true;
    });
    const sorted = [...filtered];
    if (sortBy === "movers") {
      sorted.sort(
        (a, b) =>
          Math.abs(b.change24hBps ?? 0) - Math.abs(a.change24hBps ?? 0) ||
          a.marketId - b.marketId
      );
    } else if (sortBy === "oi") {
      sorted.sort((a, b) => {
        const oa = safeBigInt(a.openInterestLots, 0n);
        const ob = safeBigInt(b.openInterestLots, 0n);
        return ob > oa ? 1 : ob < oa ? -1 : a.marketId - b.marketId;
      });
    }
    return sorted;
  }, [livePerps, scope, category, searchQuery, sortBy]);

  const showHero = Boolean(
    heroPerp && searchQuery.trim() === "" && category === "all" && scope !== "launchable"
  );

  const gridLivePerps = useMemo(() => {
    if (!showHero || !heroPerp) return visibleLivePerps;
    return visibleLivePerps.filter((m) => m.marketId !== heroPerp.marketId);
  }, [visibleLivePerps, showHero, heroPerp]);

  const showLaunchableSection =
    scope !== "live" &&
    (scope === "launchable" ||
      category === "equities" ||
      category === "fx_metals" ||
      category === "all" ||
      searchQuery.trim().length > 0);

  return (
    <main className="predict-page" data-world="predict">
      {/* 1. Editorial Header & Filter Bar (1:1 Predict Philosophy) */}
      <header className="predict-header">
        <div className="predict-header-top">
          <div className="predict-opener-wrap">
            <h1 className="predict-opener">Perpetual Markets</h1>
            <p className="predict-opener-sub">
              Trade on-chain perpetuals, ratio formulas, event-linked perps, and funding swaps — cross-margined with predictions and backed by yield-bearing JitoSOL.
            </p>
          </div>

          <div className="predict-header-controls">
            <div className="input-box predict-search-box">
              <Search size={16} strokeWidth={1.75} className="predict-search-icon" aria-hidden="true" />
              <input
                type="search"
                aria-label="Search perpetual markets and Pyth Lazer feeds"
                placeholder="Search SOL, BTC, NVDA, Brent, EUR/USD..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>

            {onOpenCreateMarket && (
              <button
                type="button"
                className="btn btn-noon predict-create-btn"
                onClick={onOpenCreateMarket}
              >
                <Plus size={15} strokeWidth={2} aria-hidden="true" />
                <span>Create Perp</span>
              </button>
            )}
          </div>
        </div>

        <div className="cad-rule" aria-hidden="true" />

        <div className="predict-filter-bar">
          <div className="predict-category-pills" role="group" aria-label="Perpetual categories">
            {CATEGORY_TABS.map((pill) => (
              <button
                key={pill.id}
                type="button"
                className={`chip chip-btn ${category === pill.id ? "is-active" : ""}`}
                aria-pressed={category === pill.id}
                onClick={() => setCategory(pill.id)}
              >
                {pill.label}
              </button>
            ))}
          </div>

          <div className="predict-filter-right">
            <SegmentedControl
              variant="pills"
              size="sm"
              ariaLabel="Perpetuals listing scope"
              className="predict-scope-control"
              options={SCOPE_OPTIONS}
              value={scope}
              onChange={setScope}
            />

            <SegmentedControl
              variant="pills"
              size="sm"
              ariaLabel="Sort perpetuals"
              className="predict-sort-control"
              options={SORT_OPTIONS}
              value={sortBy}
              onChange={setSortBy}
            />
          </div>
        </div>
      </header>

      <LiveFairLaunchesStrip
        world="perps"
        xrayMode={effectiveXray}
        ownerPubkey={walletPubkeyStr}
        gatewayUrl={gatewayUrl}
      />

      {/* 2. Asymmetric 60 / 40 Featured Perp Hero Spotlight (Exact Predict Hero Blueprint) */}
      {showHero && heroPerp && (() => {
        const markLabel = formatPerpMarkDisplay(heroPerp);
        const deltaBps = heroPerp.change24hBps ?? heroPerp.sessionChangeBps ?? null;
        const heroHref = marketToRoute(heroPerp);
        const normSpark = normalizeSparkline01(heroPerp.sparkline);
        const oiLots = safeBigInt(heroPerp.openInterestLots, 0n);
        const markUsd = q64MicroToUsd(safeBigInt(heroPerp.markPriceQ64, 0n));
        const oiNotionalMicro = BigInt(Math.round(Number(oiLots) * Math.max(0, markUsd) * 1_000_000));
        const direction =
          deltaBps === null || deltaBps === 0 ? "flat" : deltaBps > 0 ? "up" : "down";

        return (
          <section className="predict-hero" aria-label="Featured perpetual spotlight">
            <div className="predict-hero-left">
              <div className="predict-hero-top">
                <div className="predict-hero-kicker">
                  <EventEmblem market={heroPerp} size={40} gatewayUrl={gatewayUrl} />
                  <span className="predict-cat-pill">Flagship Perpetual</span>
                  <span className="predict-hero-meta">
                    {deltaBps !== null && (
                      <>
                        <span
                          className={`num ${
                            deltaBps > 0 ? "tone-zenith" : deltaBps < 0 ? "tone-nadir" : ""
                          }`}
                        >
                          {`${formatBpsPct(deltaBps, true, 1)} 24h`}
                        </span>
                        <span aria-hidden="true">{"\u00B7"}</span>
                      </>
                    )}
                    <span className="num">
                      {oiNotionalMicro > 0n
                        ? `${formatCompactUsd(oiNotionalMicro)} open interest`
                        : "On-chain CLOB depth"}
                    </span>
                    <span aria-hidden="true">{"\u00B7"}</span>
                    <span>1-Click Prediction Hedge · Up to 50% Margin Offset</span>
                  </span>
                </div>

                <h2 className="predict-hero-title">
                  <Link
                    href={heroHref}
                    onClick={() => onSelectMarket?.(heroPerp.marketId)}
                  >
                    {`${heroPerp.symbol} — ${heroPerp.title || "Solana Perpetual"}`}
                  </Link>
                </h2>
              </div>

              <div className="predict-hero-field">
                <AsciiProbabilityField
                  sparkline={normSpark}
                  probability={normSpark[normSpark.length - 1] ?? 0.55}
                  liquidityRatio={0.78}
                  liquidityUsd={Math.max(0, Number(oiNotionalMicro) / 1e6)}
                  direction={direction}
                  leftStampLabel="24H PRICE · LIVE PYTH"
                  rightStampLabel={`[${heroPerp.symbol} · ${markLabel}]`}
                  label={`${heroPerp.symbol} live price contour`}
                  height={144}
                />
              </div>
            </div>

            <div className="predict-hero-right">
              <div className="predict-hero-odds-block">
                <div className="predict-hero-odds-figure">
                  <div className="predict-hero-odds-stack">
                    <div className="predict-hero-odds-value num">{markLabel}</div>
                    <span className="predict-hero-odds-caption">
                      {deltaBps !== null
                        ? `${formatBpsPct(deltaBps, true, 2)} in 24h · JitoSOL & USDC margin`
                        : "Live Pyth Lazer mark · JitoSOL & USDC margin"}
                    </span>
                  </div>
                </div>
              </div>

              <div className="predict-hero-actions">
                <Link
                  href={`${heroHref}?side=buy`}
                  className="btn btn-lg btn-zenith-tint predict-yn-btn"
                  onClick={() => onSelectMarket?.(heroPerp.marketId)}
                >
                  <span>Long</span>
                  <span className="num">{markLabel}</span>
                </Link>
                <Link
                  href={`${heroHref}?side=sell`}
                  className="btn btn-lg btn-nadir-tint predict-yn-btn"
                  onClick={() => onSelectMarket?.(heroPerp.marketId)}
                >
                  <span>Short</span>
                  <span className="num">{markLabel}</span>
                </Link>
              </div>

              <Link
                href={heroHref}
                className="predict-hero-link"
                onClick={() => onSelectMarket?.(heroPerp.marketId)}
              >
                <span>Open full trading cockpit</span>
                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
              </Link>
            </div>
          </section>
        );
      })()}

      {/* 3. Live On-Chain Perpetuals Grid (Exact Predict Card Grammar) */}
      {gridLivePerps.length > 0 && (
        <section className="predict-feed-grid" aria-label="Live perpetual markets">
          {gridLivePerps.map((m) => {
            const cat = classifyPerpCategory(m);
            const markLabel = formatPerpMarkDisplay(m);
            const deltaBps = m.change24hBps ?? m.sessionChangeBps ?? null;
            const href = marketToRoute(m);
            const oiLots = safeBigInt(m.openInterestLots, 0n);

            return (
              <article key={m.marketId} className="predict-card">
                <div className="predict-card-top">
                  <div className="predict-card-id">
                    <EventEmblem market={m} size={40} gatewayUrl={gatewayUrl} />
                    <span className="predict-cat-pill">{perpCategoryLabel(cat)}</span>
                  </div>
                  {deltaBps !== null && (
                    <span
                      className={`num predict-card-delta ${
                        deltaBps > 0 ? "tone-zenith" : deltaBps < 0 ? "tone-nadir" : "tone-muted"
                      }`}
                    >
                      {formatBpsPct(deltaBps, true, 1)}
                    </span>
                  )}
                </div>

                <h3 className="predict-card-title">
                  <Link href={href} onClick={() => onSelectMarket?.(m.marketId)}>
                    {m.symbol}
                  </Link>
                </h3>
                <p className="label-meta">{m.title || "Cross-margined perpetual contract"}</p>

                <div className="predict-card-odds">
                  <span className="predict-card-odds-num num">{markLabel}</span>
                  <span className="label-meta num">
                    {oiLots > 0n
                      ? `${oiLots.toLocaleString("en-US")} OI · Cross-Margin`
                      : "Pyth Lazer · Cross-Margin"}
                  </span>
                </div>

                <div className="predict-card-actions">
                  <Link
                    href={`${href}?side=buy`}
                    className="btn btn-sm btn-zenith-tint predict-yn-btn"
                    onClick={() => onSelectMarket?.(m.marketId)}
                  >
                    <span>Long</span>
                  </Link>
                  <Link
                    href={`${href}?side=sell`}
                    className="btn btn-sm btn-nadir-tint predict-yn-btn"
                    onClick={() => onSelectMarket?.(m.marketId)}
                  >
                    <span>Short</span>
                  </Link>
                </div>
              </article>
            );
          })}
        </section>
      )}

      {/* 4. Launchable Global Pyth Lazer Perps (Stocks, FX, Metals, Commodities) */}
      {showLaunchableSection && launchableFeeds.length > 0 && (
        <section className="event-tab-panel" aria-label="Launchable Pyth Lazer perpetuals">
          <div className="predict-panel-head">
            <div>
              <h2 className="predict-panel-title">
                <span>Launchable Global Perpetuals (3,285+ Pyth Lazer Feeds)</span>
              </h2>
              <p className="label-meta">
                Every Pyth Lazer stock, ETF, FX pair, metal, and commodity launches permissionlessly with instant multi-timeframe OHLCV charts and live news.
              </p>
            </div>
            <Link href="/create?tab=perps" className="btn btn-sm btn-noon">
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>Browse all 3,285+</span>
            </Link>
          </div>

          <div className="predict-feed-grid">
            {launchableFeeds.slice(0, 9).map((item) => {
              const logo = resolveLaunchableLogo(item);
              const pxText = formatLaunchablePrice(item);
              return (
                <article key={`lp-${item.feedId}`} className="predict-card">
                  <div className="predict-card-top">
                    <div className="predict-card-id">
                      {logo ? (
                        <img
                          src={logo}
                          alt=""
                          width={32}
                          height={32}
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="perps-feed-logo"
                        />
                      ) : (
                        <span className="predict-cat-pill">{item.baseAsset.slice(0, 4)}</span>
                      )}
                      <span className="predict-cat-pill">
                        {item.assetType.replace(/-/g, " ")}
                      </span>
                    </div>
                    <span className="label-meta num">{`Feed ${item.feedId}`}</span>
                  </div>

                  <h3 className="predict-card-title">
                    <Link href={`/create?tab=perps&type=community_perp&feed=${item.feedId}`}>
                      {`${item.baseAsset}-PERP`}
                    </Link>
                  </h3>
                  <p className="label-meta">{item.name}</p>

                  <div className="predict-card-odds">
                    <span className="predict-card-odds-num num">{pxText}</span>
                    <span className="label-meta">Instant Chart &amp; News</span>
                  </div>

                  <div className="predict-card-actions">
                    <Link
                      href={`/create?tab=perps&type=community_perp&feed=${item.feedId}`}
                      className="btn btn-sm btn-noon predict-yn-btn"
                    >
                      <span>Launch Perp</span>
                      <ArrowUpRight size={13} strokeWidth={2} aria-hidden="true" />
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </main>
  );
};
