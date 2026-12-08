import React, { useCallback, useEffect, useMemo, useState } from "react";
import "../../styles/landing.css";
import { ArrowRight, ExternalLink, Plus, ShieldCheck } from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import { evaluateGroupSpanDetail } from "@meridian/sdk/math";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type { HybridBookLevelDto } from "@meridian/sdk/api-types";
import {
  DEVNET_LOOKUP_TABLE_ADDRESS,
  solscanAccountUrl,
  type NetworkConfig,
} from "../../config/networks";
import type { ExtendedHealthDto, ExtendedMarketDto } from "../../engine/apiTypes";
import {
  GatewayApiClient,
  type DevnetProofsResponse,
} from "../../engine/gatewayApi";
import { telemetryStore } from "../../engine/telemetryStore";
import { useDepthRail } from "../../hooks/useDepthRail";
import {
  useMeridianExtras,
  type CreateStudioTab,
  type HyperSimplexMarketSummary,
} from "../../hooks/useMeridianWorkspace";
import {
  EM_DASH,
  formatBpsPct,
  formatCompactUsd,
  formatPrice,
  formatUsd,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import {
  isCuratedHyperMarket,
  isCuratedPredictMarket,
  isPerpsMarket,
  isPredictMarket,
  marketToRoute,
} from "../../utils/routes";
import { AssetPairBadge, type KnownTokenSlug } from "../brand/AssetPairBadge";
import { EventEmblem } from "../brand/EventEmblem";
import { LuneGlyph } from "../brand/LuneGlyph";
import { MeridianProductMark, type MeridianMarkVariant } from "../brand/MeridianProductMark";
import type { CreateMarketType } from "../create/createPresets";
import {
  SPAN_NODE_LABELS,
  SpanStressCurveSvg,
  buildCrossMarginPreviewNodes,
  type SpanStressNodePoint,
} from "../spaces/SpanStressCurveSvg";
import {
  HalftoneSolvencySpecimen,
  type SolvencySpecimenCheck,
} from "../visuals/HalftoneSolvencySpecimen";
import {
  SpectralRangeBar,
  type SpectralRangeSegment,
} from "../visuals/SpectralRangeBar";
import {
  FrontierOrbitCanvas,
  type FrontierOrbitNode,
} from "./FrontierOrbitCanvas";

export interface LandingPageProps {
  readonly markets: readonly ExtendedMarketDto[];
  readonly hyperMarkets?: readonly HyperSimplexMarketSummary[];
  readonly health: ExtendedHealthDto | null;
  readonly wsConnected: boolean;
  readonly gatewayUrl: string;
  readonly networkConfig: NetworkConfig;
  readonly defaultPerpSlug: string;
  readonly proofsPassedCount: number | null;
  readonly proofsTotalCount: number;
  readonly crossMarginSeparateMicro: bigint | null;
  readonly crossMarginTogetherMicro: bigint | null;
  readonly xrayMode: boolean;
  readonly onOpenCreateMarket: (tab?: CreateStudioTab, presetType?: CreateMarketType) => void;
  readonly onSelectMarket: (marketId: number) => void;
  readonly onProofsSummary?: (passed: number, total: number) => void;
}

type PredictShowcaseMode = "categorical" | "simplex_range" | "culture";
type PerpsPreviewKey = "sol" | "ratio" | "event" | "funding";

interface LandingLiveNewsItem {
  readonly id: string;
  readonly title: string;
  readonly url: string;
  readonly publisher: string;
  readonly publishedAtMs: number;
  readonly thumbnailUrl?: string;
}

const CULTURE_VIRAL_MARKETS: ReadonlyArray<{
  readonly id: string;
  readonly symbol: string;
  readonly slug: string;
  readonly tag: string;
  readonly question: string;
  readonly yesCents: number;
  readonly source: string;
}> = [
  {
    id: "cul-ai",
    symbol: "ELON-OPENAI",
    slug: "elon-musk-vs-openai-settle",
    tag: "Tech & AI",
    question: "Will Elon Musk vs OpenAI settle out of court before Q4?",
    yesCents: 38,
    source: "Verdict 2-Source · CourtListener + Reuters",
  },
  {
    id: "cul-sol-vol",
    symbol: "SOL-DEX-7D",
    slug: "solana-dex-beat-eth-7d",
    tag: "Crypto Culture",
    question: "Will Solana DEXs beat Ethereum L1 spot volume for 7 straight days?",
    yesCents: 67,
    source: "Verdict 2-Source · DeFiLlama + Dune",
  },
  {
    id: "cul-founder",
    symbol: "SOL-TOP5-L2",
    slug: "solana-protocol-launch-l2",
    tag: "X / Twitter Bet",
    question: "Will a top-5 Solana protocol launch an L2 or appchain before year-end?",
    yesCents: 29,
    source: "Verdict 2-Source · Official X + GitHub",
  },
  {
    id: "cul-btc-gold",
    symbol: "BTC-VS-GOLD",
    slug: "btc-etf-outdraw-gold-etf",
    tag: "Macro Dare",
    question: "Will BTC spot ETFs outdraw Gold ETFs in weekly inflows this Friday?",
    yesCents: 61,
    source: "Verdict 2-Source · Farside + Bloomberg",
  },
];

const CONTENDER_FALLBACK_LABELS: readonly string[] = [
  "Jupiter (JUP)",
  "Jito (JTO)",
  "Firedancer",
  "Drift Protocol",
  "Kamino Finance",
  "Raydium",
  "Phantom",
  "Tensor",
  "Sanctum",
  "Helius",
  "Marginfi",
  "Orca",
  "Metaplex",
  "Pyth Network",
  "Wormhole",
  "Squads",
  "Backpack",
  "Pump.fun",
  "Meteora",
  "Solayer",
];

function formatLandingNewsAge(tsMs: number): string {
  const mins = Math.max(1, Math.floor((Date.now() - tsMs) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

interface PreviewBookRow {
  readonly priceLabel: string;
  readonly sizeLabel: string;
  readonly totalLabel: string;
  readonly fillPct: number;
}

const SPAN_SIZE_PRESETS: readonly number[] = [10, 25, 50, 100];

function outcomeFillColor(idx: number): string {
  if (idx < 8) return `var(--o${idx + 1})`;
  const hue = (215 + idx * 47) % 360;
  return `oklch(var(--o-lightness) var(--o-chroma) ${hue}deg)`;
}

const LANDING_CURATED_WORLDS: readonly {
  readonly id: string;
  readonly kind: "structured" | "perp" | "predict" | "spot";
  readonly markVariant?: MeridianMarkVariant;
  readonly assetPair?: readonly [KnownTokenSlug, KnownTokenSlug];
  readonly badge: string;
  readonly statusLabel: string;
  readonly title: string;
  readonly subtitle: string;
  readonly statAKey: string;
  readonly statAVal: string;
  readonly statBKey: string;
  readonly statBVal: string;
  readonly ctaLabel: string;
  readonly href: string;
}[] = [
  {
    id: "structured-yield",
    kind: "structured",
    markVariant: "delta-neutral",
    badge: "Structured Yield",
    statusLabel: "14 Templates",
    title: "Auto-Basis Dollar & Protected Notes",
    subtitle: "Single-ticket option spreads, shark-fins, and delta-neutral carry linked to live perps.",
    statAKey: "Catalog",
    statAVal: "14 Strategies",
    statBKey: "Margin Offset",
    statBVal: "Up to 60% Saved",
    ctaLabel: "Explore Structured",
    href: "/structured",
  },
  {
    id: "fair-genesis-launch",
    kind: "perp",
    assetPair: ["jup", "usdc"],
    badge: "Fair-Genesis Launch",
    statusLabel: "20 Sealed Rounds",
    title: "Anti-Bundle Uniform Launch Arena",
    subtitle: "Commit USDC across sealed uniform-price rounds with randomized close windows.",
    statAKey: "Discovery",
    statAVal: "Uniform Clear",
    statBKey: "Graduation",
    statBVal: "4 On-Chain Gates",
    ctaLabel: "Open Launch Arena",
    href: "/launch",
  },
  {
    id: "safety-vaults",
    kind: "predict",
    assetPair: ["usdc", "jitosol"],
    badge: "Safety Vaults",
    statusLabel: "4-Layer Shield",
    title: "Tranched Liquidity & Crash Waterfall",
    subtitle: "Pick protected senior USDC, balanced mLP market-making, or first-loss mTAIL yield.",
    statAKey: "Protection",
    statAVal: "4 Risk Layers",
    statBKey: "Maturity Exit",
    statBVal: "0% Haircut",
    ctaLabel: "Explore Earn",
    href: "/earn",
  },
  {
    id: "spot-genesis",
    kind: "spot",
    assetPair: ["merd", "usdc"],
    badge: "Spot Fair-Genesis",
    statusLabel: "Zero Snipers",
    title: "MERD Spot & Creator Bonding",
    subtitle: "Launch transparent spot tokens with locked creator bonds and automatic core migration.",
    statAKey: "Anti-Rug",
    statAVal: "30d Creator Bond",
    statBKey: "Custody",
    statBVal: "100% On-Chain SPL",
    ctaLabel: "Inspect Launch",
    href: "/launch/merd-spot-genesis",
  },
];

const PLAIN_PROOF_TITLES: Readonly<Record<string, string>> = {
  "executable-program": "Executable Program Verified",
  "address-lookup-table": "Fast Multi-Leg Settlement",
  "global-config": "Protocol Safety Rules",
  "markets-and-slabs": "Live Orderbook Markets",
  "spl-vault-custody": "SPL Vault Custody & Solvency",
  "pyth-jito-oracles": "Pyth & JitoSOL Price Feeds",
  "protocol-insurance-vaults": "Protocol Insurance Vaults",
};

const FALLBACK_PROOF_CHECKS: readonly SolvencySpecimenCheck[] = [
  { id: "executable-program", title: "Executable Program Verified", ok: false, detail: "Checking" },
  { id: "address-lookup-table", title: "Address Lookup Table (ALT)", ok: false, detail: "Checking" },
  { id: "global-config", title: "Protocol Safety Rules", ok: false, detail: "Checking" },
  { id: "markets-and-slabs", title: "Live Orderbook Markets", ok: false, detail: "Checking" },
  { id: "spl-vault-custody", title: "SPL Vault Custody & Solvency", ok: false, detail: "Checking" },
  { id: "pyth-jito-oracles", title: "Pyth Lazer & JitoSOL Oracles", ok: false, detail: "Checking" },
  { id: "protocol-insurance-vaults", title: "Protocol Insurance Vaults", ok: false, detail: "Checking" },
];

function marketProb01(m: ExtendedMarketDto | undefined): number {
  if (!m) return 0.5;
  const q = safeBigInt(m.markPriceQ64, 0n);
  if (q <= 0n) return 0.5;
  const p = q64ToDisplayNumber(q, 10_000n);
  return Number.isFinite(p) ? Math.max(0.01, Math.min(0.99, p)) : 0.5;
}

function marketUsdMark(m: ExtendedMarketDto | undefined): number {
  if (!m) return 0;
  const q = safeBigInt(m.markPriceQ64, 0n);
  const usd = q64MicroToUsd(q);
  return Number.isFinite(usd) && usd > 0 ? usd : 0;
}

function formatPerpMark(m: ExtendedMarketDto | undefined): string {
  const usd = marketUsdMark(m);
  if (!m || usd <= 0) return "Syncing";
  return formatPrice(
    BigInt(Math.round(usd * 1_000_000)),
    m.tickSizeMicroUsdc ?? 10_000,
    false
  );
}

function truncatePk(pk: string): string {
  if (!pk || pk.length <= 14) return pk;
  return `${pk.slice(0, 6)}\u2026${pk.slice(-4)}`;
}

function selectFeaturedBinary(markets: readonly ExtendedMarketDto[]): ExtendedMarketDto | undefined {
  const singles = markets.filter(
    (m) => isCuratedPredictMarket(m) && (!m.simplex || m.simplex.nOutcomes <= 1) && m.marketStatus === 1
  );
  if (singles.length === 0) return markets.find((m) => isPredictMarket(m));

  const nowMs = Date.now();
  const nonExpired = singles.filter(
    (m) => !m.expiryTsS || m.expiryTsS <= 0 || m.expiryTsS * 1000 > nowMs
  );
  const activePool = nonExpired.length > 0 ? nonExpired : singles;

  const contested = activePool.filter((m) => {
    const bps = Math.round(marketProb01(m) * 10_000);
    return bps >= 1_000 && bps <= 9_000;
  });
  const pool = contested.length > 0 ? contested : activePool;
  return [...pool].sort((a, b) => {
    const da = safeBigInt(a.dEffMicroUsdc, 0n) || safeBigInt(a.totalVaultUsdcMicro, 0n);
    const db = safeBigInt(b.dEffMicroUsdc, 0n) || safeBigInt(b.totalVaultUsdcMicro, 0n);
    if (db !== da) return db > da ? 1 : -1;
    if (a.marketId === 4) return -1;
    if (b.marketId === 4) return 1;
    return a.marketId - b.marketId;
  })[0];
}

function shortRangeBracketLabel(m: ExtendedMarketDto, idx: number, total: number): string {
  const colonIdx = m.title.indexOf(":");
  if (colonIdx !== -1 && colonIdx < m.title.length - 2) {
    return m.title.slice(colonIdx + 1).trim();
  }
  if (idx === 0) return "Lower";
  if (idx === total - 1) return "Upper";
  return "Middle";
}

function sanitizeSymbolDisplay(raw: string): string {
  return raw.replace(/Ã—/g, "\u00D7").replace(/â‰¥/g, "\u2265");
}

function buildBookRows(
  levels: readonly HybridBookLevelDto[],
  tickSizeMicro: number,
  isFundingSwap: boolean,
  fundingParUsd: number,
  fundingUnitUsd: number,
  reverseOrder: boolean
): PreviewBookRow[] {
  const sliced = levels.slice(0, 4);
  if (sliced.length === 0) return [];
  const parsed = sliced.map((lvl) => {
    const size =
      Number(safeBigInt(lvl.clobDirectLots, 0n)) +
      Number(safeBigInt(lvl.clobSyntheticNoLots, 0n)) +
      Number(safeBigInt(lvl.oraclePeggedLots, 0n)) +
      Number(safeBigInt(lvl.pmAmmCurveLots, 0n));
    const cum = Number(safeBigInt(lvl.cumulativeTotalLots, 0n));
    const pxMicro = BigInt(lvl.priceBps) * BigInt(Math.max(1, tickSizeMicro));
    let priceLabel: string;
    if (isFundingSwap) {
      const pxUsd = Number(pxMicro) / 1_000_000;
      const apr = ((pxUsd - fundingParUsd) / Math.max(1, fundingUnitUsd)) * 100;
      priceLabel = `${apr >= 0 ? "+" : ""}${apr.toFixed(2)}%`;
    } else {
      priceLabel = formatPrice(pxMicro, tickSizeMicro, false);
    }
    return { priceLabel, size, cum };
  });

  const maxCum = Math.max(1, ...parsed.map((p) => p.cum));
  const rows = parsed.map((p) => ({
    priceLabel: p.priceLabel,
    sizeLabel: p.size.toLocaleString("en-US"),
    totalLabel: p.cum.toLocaleString("en-US"),
    fillPct: Math.max(10, Math.min(100, Math.round((p.cum / maxCum) * 100))),
  }));
  return reverseOrder ? rows.reverse() : rows;
}

const UniverseAssetIcon: React.FC<{
  readonly sym: string;
  readonly tokenKey?: KnownTokenSlug;
  readonly logoUrls?: readonly string[];
}> = ({ sym, tokenKey, logoUrls }) => {
  const [urlIdx, setUrlIdx] = useState(0);
  if (tokenKey) {
    return (
      <img
        src={`/tokens/${tokenKey}.svg`}
        alt=""
        width={22}
        height={22}
        decoding="async"
        className="landing-universe-logo is-token"
      />
    );
  }
  const activeUrl = logoUrls?.[urlIdx];
  if (activeUrl) {
    return (
      <img
        src={activeUrl}
        alt=""
        width={22}
        height={22}
        decoding="async"
        referrerPolicy="no-referrer"
        className="landing-universe-logo"
        onError={() => setUrlIdx((i) => i + 1)}
      />
    );
  }
  return (
    <span className="landing-universe-fallback num" aria-hidden="true">
      {sym.slice(0, 2).toUpperCase()}
    </span>
  );
};

export const LandingPage: React.FC<LandingPageProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/">
        <LandingPageInner {...props} />
      </Router>
    );
  }
  return <LandingPageInner {...props} />;
};

const LandingPageInner: React.FC<LandingPageProps> = ({
  markets,
  hyperMarkets: hyperMarketsProp,
  health,
  gatewayUrl,
  networkConfig,
  defaultPerpSlug,
  proofsPassedCount,
  proofsTotalCount,
  crossMarginSeparateMicro,
  crossMarginTogetherMicro,
  xrayMode,
  onOpenCreateMarket,
  onSelectMarket,
  onProofsSummary,
}) => {
  const [, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const extras = useMeridianExtras();
  const effectiveDepth = depthRail.hasProvider ? depthRail.depth : xrayMode ? "xray" : "simple";
  const isDesk = effectiveDepth === "desk";
  const isXray = effectiveDepth === "xray";
  const hyperMarkets = useMemo(() => {
    const raw =
      hyperMarketsProp && hyperMarketsProp.length > 0
        ? hyperMarketsProp
        : ((extras.hyperMarkets ?? []) as unknown as readonly HyperSimplexMarketSummary[]);
    return raw.filter((hm) =>
      isCuratedHyperMarket(
        hm as HyperSimplexMarketSummary & { title?: string; outcomeLabels?: string[] }
      )
    );
  }, [hyperMarketsProp, extras.hyperMarkets]);

  const [spanLots, setSpanLots] = useState<number>(25);
  const [spanShockBps, setSpanShockBps] = useState<number>(0);
  const [predictMode, setPredictMode] = useState<PredictShowcaseMode>("culture");
  const [selectedHyperIdx, setSelectedHyperIdx] = useState<number>(0);
  const [selectedRangeId, setSelectedRangeId] = useState<string | undefined>(undefined);
  const [activePerpKey, setActivePerpKey] = useState<PerpsPreviewKey>("sol");
  const [liveBook, setLiveBook] = useState<{
    marketId: number;
    asks: readonly HybridBookLevelDto[];
    bids: readonly HybridBookLevelDto[];
    tickSizeMicroUsdc: number;
  } | null>(null);
  const [proofReport, setProofReport] = useState<DevnetProofsResponse | null>(null);
  const [selectedProofId, setSelectedProofId] = useState<string>("executable-program");
  const [liveNews, setLiveNews] = useState<readonly LandingLiveNewsItem[]>([]);

  // Fetch real breaking Solana & market headlines (with cover photos) for the Landing Live News card
  useEffect(() => {
    let alive = true;
    const base = (gatewayUrl ?? "").replace(/\/+$/, "");
    const endpoint = base
      ? `${base}/api/news?q=SOL-PERP&limit=3`
      : "/api/news?q=SOL-PERP&limit=3";
    void fetch(endpoint)
      .then((r) => (r.ok ? r.json() : null))
      .then((json: { ok?: boolean; items?: LandingLiveNewsItem[] } | null) => {
        if (alive && json?.ok && Array.isArray(json.items) && json.items.length > 0) {
          setLiveNews(json.items.slice(0, 3));
        }
      })
      .catch(() => {
        // Offline safe
      });
    return () => {
      alive = false;
    };
  }, [gatewayUrl]);

  // Lazy-fetch live Devnet proofs with offline fixture fallback
  useEffect(() => {
    let alive = true;
    const client = new GatewayApiClient({ baseUrl: gatewayUrl });
    void client
      .getDevnetProofs({ rpcUrl: networkConfig.rpcUrl })
      .then((res) => {
        if (!alive) return;
        setProofReport(res);
        onProofsSummary?.(res.passedCount, res.totalCount);
      })
      .catch(() => {
        if (!alive) return;
        if (extras.offlineDevnetProofs) {
          setProofReport(extras.offlineDevnetProofs);
          onProofsSummary?.(
            extras.offlineDevnetProofs.passedCount,
            extras.offlineDevnetProofs.totalCount
          );
        }
      });
    return () => {
      alive = false;
    };
  }, [gatewayUrl, networkConfig.rpcUrl, onProofsSummary, extras.offlineDevnetProofs]);

  const navigateRoute = useCallback(
    (route: string, marketId?: number) => {
      if (typeof marketId === "number") onSelectMarket(marketId);
      setLocation(route);
    },
    [onSelectMarket, setLocation]
  );

  // Live catalog slices (excluding expired/untitled stress-test junk)
  const curatedPredictMarkets = useMemo(
    () => markets.filter((m) => isCuratedPredictMarket(m)),
    [markets]
  );
  const predictCount = curatedPredictMarkets.length;
  const perpsCount = useMemo(() => markets.filter(isPerpsMarket).length, [markets]);
  const solDexViralMarket = useMemo(
    () =>
      markets.find(
        (m) =>
          m.slug === "solana-dex-beat-eth-7d" ||
          m.symbol.toUpperCase() === "SOL-DEX-7D"
      ),
    [markets]
  );
  const solDexYesCents = solDexViralMarket
    ? Math.max(1, Math.min(99, Math.round(marketProb01(solDexViralMarket) * 100)))
    : 67;

  const solPerp = useMemo(
    () =>
      markets.find((m) => m.marketId === 1) ??
      markets.find((m) => isPerpsMarket(m) && m.symbol.toUpperCase().startsWith("SOL-PERP")),
    [markets]
  );
  const btcPerp = useMemo(
    () =>
      markets.find((m) => m.marketId === 2) ??
      markets.find((m) => isPerpsMarket(m) && m.symbol.toUpperCase().startsWith("BTC-PERP")),
    [markets]
  );
  const ratioPerp = useMemo(
    () => markets.find((m) => m.marketId === 9) ?? markets.find((m) => m.equation?.eqOp === 1),
    [markets]
  );
  const eventPerp = useMemo(
    () => markets.find((m) => m.marketId === 10) ?? markets.find((m) => m.equation?.eqOp === 4),
    [markets]
  );
  const fundingSwap = useMemo(
    () => markets.find((m) => m.marketId === 8) ?? markets.find((m) => Boolean(m.fundingRate)),
    [markets]
  );
  const featuredBinary = useMemo(() => selectFeaturedBinary(markets), [markets]);
  const solBinary = useMemo(
    () =>
      markets.find((m) => m.marketId === 3) ??
      markets.find((m) => isPredictMarket(m) && m.symbol.toUpperCase().includes("SOL")),
    [markets]
  );

  // Active Perps Preview market
  const perpsPreviewMap = useMemo(
    () => ({
      sol: {
        market: solPerp,
        tab: "SOL-PERP",
        formula: isXray
          ? "Pyth Lazer SOL/USD · 131 KiB OrderbookSlab · 0x40"
          : isDesk
            ? "SOL/USD Clob + pm-AMM · 5 bps maker / 15 bps taker"
            : "Live SOL/USD price · On-chain order book",
        route: solPerp ? marketToRoute(solPerp) : `/perps/${defaultPerpSlug}`,
      },
      ratio: {
        market: ratioPerp,
        tab: "SOL/ETH×1000",
        formula: isXray
          ? "EQ_OP=1 · (SOL_PYTH ÷ ETH_PYTH) × 1000 · 0x01"
          : isDesk
            ? "Ratio equation · 2-feed Pyth staleness guard"
            : "Trade SOL performance vs. ETH",
        route: ratioPerp ? marketToRoute(ratioPerp) : "/perps/sol-eth-1000",
      },
      event: {
        market: eventPerp,
        tab: "SOL×P(FOMC)",
        formula: isXray
          ? "EQ_OP=4 · SOL_SPOT × P(FOMC_CUT) · 0x44"
          : isDesk
            ? "Probability-weighted contingent perp"
            : "SOL price tied to Fed rate-cut odds",
        route: eventPerp ? marketToRoute(eventPerp) : "/perps/sol-x-p-fomc",
      },
      funding: {
        market: fundingSwap,
        tab: "SOL-FUND-SWAP",
        formula: isXray
          ? "EQ_OP=5 · Fixed vs. 8h EMA funding · 0x49"
          : isDesk
            ? "8h funding EMA corridor swap"
            : "Lock in fixed vs. floating SOL funding rates",
        route: fundingSwap ? marketToRoute(fundingSwap) : "/perps/sol-fund-swap",
      },
    }),
    [solPerp, ratioPerp, eventPerp, fundingSwap, defaultPerpSlug, isXray, isDesk]
  );

  const activePerpEntry = perpsPreviewMap[activePerpKey];
  const activePerpMarket = activePerpEntry.market;
  const activePerpMarketId = activePerpMarket?.marketId ?? 1;

  // Fetch live Devnet orderbook for the selected Perps preview market, with offline telemetryStore fallback
  useEffect(() => {
    let alive = true;
    const client = new GatewayApiClient({ baseUrl: gatewayUrl });
    void client
      .getMarketBook(activePerpMarketId, { depth: 4 })
      .then((res) => {
        if (!alive) return;
        setLiveBook({
          marketId: activePerpMarketId,
          asks: res.book.asks ?? [],
          bids: res.book.bids ?? [],
          tickSizeMicroUsdc:
            res.book.tickSizeMicroUsdc ?? res.market.tickSizeMicroUsdc ?? 10_000,
        });
      })
      .catch(() => {
        if (!alive) return;
        const snap = telemetryStore.getMarketSnapshot(activePerpMarketId);
        if (snap && (snap.asks.length > 0 || snap.bids.length > 0)) {
          const toDto = (levels: typeof snap.asks): HybridBookLevelDto[] =>
            levels.slice(0, 4).map((l) => ({
              priceBps: l.priceTick,
              clobDirectLots: String(l.clobDirectLots),
              clobSyntheticNoLots: String(l.clobSyntheticNoLots),
              oraclePeggedLots: String(l.oraclePeggedLots),
              pmAmmCurveLots: String(l.pmAmmCurveLots),
              cumulativeTotalLots: String(l.cumulativeLots),
            }));
          setLiveBook({
            marketId: activePerpMarketId,
            asks: toDto(snap.asks),
            bids: toDto(snap.bids),
            tickSizeMicroUsdc: snap.tickSizeMicroUsdc ?? activePerpMarket?.tickSizeMicroUsdc ?? 10_000,
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [gatewayUrl, activePerpMarketId, activePerpMarket?.tickSizeMicroUsdc]);

  const isActiveFundingSwap = Boolean(activePerpMarket?.fundingRate);
  const bookForActive = liveBook && liveBook.marketId === activePerpMarketId ? liveBook : null;
  const activeTickMicro =
    bookForActive?.tickSizeMicroUsdc ?? activePerpMarket?.tickSizeMicroUsdc ?? 10_000;
  const fundingParUsd = activePerpMarket?.fundingRate?.parUsd ?? 100;
  const fundingUnitUsd =
    activePerpMarket?.fundingRate?.unit100PctMicroUsdc
      ? Number(activePerpMarket.fundingRate.unit100PctMicroUsdc) / 1_000_000
      : 100;

  const askRows = useMemo(
    () =>
      bookForActive
        ? buildBookRows(
            bookForActive.asks,
            activeTickMicro,
            isActiveFundingSwap,
            fundingParUsd,
            fundingUnitUsd,
            true
          )
        : [],
    [bookForActive, activeTickMicro, isActiveFundingSwap, fundingParUsd, fundingUnitUsd]
  );

  const bidRows = useMemo(
    () =>
      bookForActive
        ? buildBookRows(
            bookForActive.bids,
            activeTickMicro,
            isActiveFundingSwap,
            fundingParUsd,
            fundingUnitUsd,
            false
          )
        : [],
    [bookForActive, activeTickMicro, isActiveFundingSwap, fundingParUsd, fundingUnitUsd]
  );

  // Simplex range cluster (full cluster without artificial truncation)
  const simplexCluster = useMemo(() => {
    const group10 = markets.filter((m) => m.simplex && m.simplex.groupId === 10);
    const group1 = markets.filter((m) => m.simplex && m.simplex.groupId === 1);
    const fallbackAll = markets.filter((m) => m.simplex && m.simplex.nOutcomes > 1);
    const chosen =
      group10.length > 0 ? group10 : group1.length > 0 ? group1 : fallbackAll;
    return [...chosen].sort(
      (a, b) => (a.simplex?.outcomeIdx ?? 0) - (b.simplex?.outcomeIdx ?? 0)
    );
  }, [markets]);

  const simplexSegments = useMemo<readonly SpectralRangeSegment[]>(() => {
    if (simplexCluster.length === 0) {
      return [
        { id: "r0", label: "Lower Range", probability: 0.33, colorIndex: 0 },
        { id: "r1", label: "Middle Range", probability: 0.34, colorIndex: 1 },
        { id: "r2", label: "Upper Range", probability: 0.33, colorIndex: 2 },
      ];
    }
    return simplexCluster.map((m, idx) => ({
      id: String(m.marketId),
      label: shortRangeBracketLabel(m, idx, simplexCluster.length),
      probability: marketProb01(m),
      liquidityUsd: Number(safeBigInt(m.dEffMicroUsdc, 0n)) / 1e6,
      colorIndex: idx,
    }));
  }, [simplexCluster]);

  const simplexSum = useMemo(
    () => simplexSegments.reduce((acc, s) => acc + s.probability, 0),
    [simplexSegments]
  );

  const activeRangeSegment = useMemo(
    () => simplexSegments.find((s) => s.id === selectedRangeId) ?? simplexSegments[1] ?? simplexSegments[0],
    [simplexSegments, selectedRangeId]
  );

  const activeHyperMarket = useMemo(() => {
    if (hyperMarkets.length === 0) return null;
    return hyperMarkets[selectedHyperIdx] ?? hyperMarkets[0] ?? null;
  }, [hyperMarkets, selectedHyperIdx]);

  const activeHyperSegments = useMemo<readonly SpectralRangeSegment[]>(() => {
    if (!activeHyperMarket) return simplexSegments;
    const rawMask = safeBigInt(activeHyperMarket.eliminatedMask, 0n);
    const labels = (activeHyperMarket as { outcomeLabels?: string[] }).outcomeLabels;
    return Array.from({ length: activeHyperMarket.nOutcomes }, (_, idx) => {
      const eliminated = (rawMask & (1n << BigInt(idx))) !== 0n;
      const prob = (activeHyperMarket.cachedProbBps[idx] ?? 0) / 10_000;
      const liqUsd = Number(safeBigInt(activeHyperMarket.poolYesMicro[idx], 0n)) / 1e6;
      const rawLabel = labels?.[idx];
      const fallbackContender =
        CONTENDER_FALLBACK_LABELS[idx] ?? `Contender #${idx + 1}`;
      const displayLabel =
        rawLabel && !/^Outcome\s*#?\d+$/i.test(rawLabel.trim())
          ? rawLabel
          : fallbackContender;
      return {
        id: `hyp-${activeHyperMarket.eventId}-${idx}`,
        label: displayLabel,
        probability: eliminated ? 0 : prob,
        liquidityUsd: liqUsd,
        eliminated,
        colorIndex: idx,
      };
    });
  }, [activeHyperMarket, simplexSegments]);

  const activeHyperRoute = activeHyperMarket
    ? `/predict/${(activeHyperMarket as { slug?: string }).slug ?? `hyper-${activeHyperMarket.eventId}`}`
    : "/predict";

  const activeHyperSum = useMemo(
    () => activeHyperSegments.reduce((acc, s) => acc + s.probability, 0),
    [activeHyperSegments]
  );

  const [selectedHyperOutcomeId, setSelectedHyperOutcomeId] = useState<string | undefined>(undefined);
  const activeHyperOutcome = useMemo(
    () =>
      activeHyperSegments.find((s) => s.id === selectedHyperOutcomeId) ??
      activeHyperSegments.find((s) => !s.eliminated) ??
      activeHyperSegments[0],
    [activeHyperSegments, selectedHyperOutcomeId]
  );

  // Interactive 9-Node SPAN Cross-Margin Simulator
  const spanShowcase = useMemo(() => {
    const spotUsd = marketUsdMark(solPerp);
    if (spotUsd <= 0) {
      if (
        crossMarginSeparateMicro !== null &&
        crossMarginTogetherMicro !== null &&
        crossMarginSeparateMicro > 0n &&
        crossMarginSeparateMicro > crossMarginTogetherMicro
      ) {
        const separateUsd = Number(crossMarginSeparateMicro) / 1e6;
        const togetherUsd = Number(crossMarginTogetherMicro) / 1e6;
        const savedUsd = Math.max(0, separateUsd - togetherUsd);
        return {
          separateUsd,
          togetherUsd,
          legALabel: "YOUR PERPS",
          legBLabel: "YOUR PREDICT",
          liqBufferLabel: "Live account cross-margin",
          nodes: buildCrossMarginPreviewNodes({
            separateUsd,
            togetherUsd,
            savedUsd,
            legALabel: "YOUR PERPS",
            legBLabel: "YOUR PREDICT",
            stressRadiusBps: 1_200,
          }),
          initReqMicro: crossMarginTogetherMicro,
          maintReqMicro: (crossMarginTogetherMicro * 65n) / 100n,
          savedMicro: crossMarginSeparateMicro - crossMarginTogetherMicro,
        };
      }
      return {
        separateUsd: 0,
        togetherUsd: 0,
        legALabel: `${spanLots} SOL-PERP`,
        legBLabel: "SOL DOWNSIDE",
        liqBufferLabel: "Syncing live Pyth spot",
        nodes: buildCrossMarginPreviewNodes({
          separateUsd: 520,
          togetherUsd: 320,
          savedUsd: 200,
          legALabel: `${spanLots} SOL-PERP`,
          legBLabel: "SOL DOWNSIDE",
          stressRadiusBps: 1_200,
        }),
        initReqMicro: 320_000_000n,
        maintReqMicro: 208_000_000n,
        savedMicro: 200_000_000n,
      };
    }

    const spotMicro = BigInt(Math.round(spotUsd * 1_000_000));
    const binStrikeUsd = solBinary ? q64MicroToUsd(safeBigInt(solBinary.parametricStrikeQ64, 0n)) : 0;
    const binProbBps = solBinary ? Math.round(marketProb01(solBinary) * 10_000) : 5_000;
    const strikeNearSpot =
      binStrikeUsd >= spotUsd * 0.85 &&
      binStrikeUsd <= spotUsd * 1.15 &&
      binProbBps >= 1_500 &&
      binProbBps <= 8_500;

    const strikeMicro = strikeNearSpot
      ? BigInt(Math.round(binStrikeUsd * 1_000_000))
      : BigInt(Math.max(5, Math.round(spotUsd / 5) * 5)) * 1_000_000n;
    const effectiveProbBps = strikeNearSpot ? binProbBps : 5_000;
    const perpLots = BigInt(spanLots);
    const hedgeNoLots = BigInt(Math.max(25, Math.round((spotUsd * spanLots) / 10)));
    const nowTsS = BigInt(Math.floor(Date.now() / 1000));
    const expiryTsS = nowTsS + 86_400n;

    const perpLeg = { baseLots: perpLots, markPriceMicro: spotMicro, oiMultBps: 10_000 };
    const outcomeLeg = {
      yesLots: 0n,
      noLots: hedgeNoLots,
      strikePriceMicro: strikeMicro,
      markProbBps: effectiveProbBps,
      collarFloorBps: 0,
      phiZBps: 2_500,
      expiryTsS,
      comparisonOp: 0,
      isTranchedCollar: false,
      remainingTraderCollMicro: 0n,
      pythLazerFeedId: 6,
    };

    const perpOnly = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro,
      stressRadiusBps: 1_200,
      nowTsS,
      perps: [perpLeg],
      outcomes: [],
    });
    const outOnly = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro,
      stressRadiusBps: 1_200,
      nowTsS,
      perps: [],
      outcomes: [outcomeLeg],
    });
    const combined = evaluateGroupSpanDetail({
      riskGroupId: 0,
      spotMicro,
      stressRadiusBps: 1_200,
      nowTsS,
      perps: [perpLeg],
      outcomes: [outcomeLeg],
    });

    const sepUsd = Number(perpOnly.requiredMarginMicro + outOnly.requiredMarginMicro) / 1e6;
    const togUsd = Number(combined.requiredMarginMicro) / 1e6;
    const strikeStr = `$${Math.round(Number(strikeMicro) / 1e6)}`;
    const legALabel = `${spanLots} SOL-PERP`;
    const legBLabel = `SOL < ${strikeStr}`;
    const savedMicro =
      perpOnly.requiredMarginMicro + outOnly.requiredMarginMicro > combined.requiredMarginMicro
        ? perpOnly.requiredMarginMicro + outOnly.requiredMarginMicro - combined.requiredMarginMicro
        : 0n;

    const nodes: SpanStressNodePoint[] = SPAN_NODE_LABELS.map((label, idx) => {
      const combNode = combined.nodes[idx];
      const pNode = perpOnly.nodes[idx];
      const oNode = outOnly.nodes[idx];
      const pnlMicro = combNode?.pnlMicro ?? 0n;
      const pPnl = pNode?.pnlMicro ?? 0n;
      const oPnl = oNode?.pnlMicro ?? 0n;
      const sepNeg = (pPnl < 0n ? pPnl : 0n) + (oPnl < 0n ? oPnl : 0n);
      const separatePnlMicro = sepNeg < pnlMicro ? sepNeg : pnlMicro;
      return {
        index: idx,
        label,
        pnlMicro,
        separatePnlMicro,
        spotMicro: combNode?.spotMicro,
        contributions: [
          { label: legALabel, pnlMicro: pPnl },
          { label: legBLabel, pnlMicro: oPnl },
        ],
      };
    });

    return {
      separateUsd: sepUsd,
      togetherUsd: togUsd,
      legALabel,
      legBLabel,
      liqBufferLabel: isXray
        ? `Worst node ${combined.worstNodeLabel} · ±12% SPAN · 0x46`
        : isDesk
          ? `Worst node ${combined.worstNodeLabel} · ±12% SPAN`
          : "Stress-tested to ±12% price swings",
      nodes,
      initReqMicro: combined.requiredMarginMicro,
      maintReqMicro: (combined.requiredMarginMicro * 65n) / 100n,
      savedMicro,
    };
  }, [crossMarginSeparateMicro, crossMarginTogetherMicro, solPerp, solBinary, spanLots, isXray, isDesk]);

  // Proofs & solvency telemetry
  const resolvedPassed = proofReport?.passedCount ?? proofsPassedCount;
  const resolvedTotal = proofReport?.totalCount ?? proofsTotalCount;
  const proofsBadgeText =
    resolvedPassed !== null ? `${resolvedPassed}/${resolvedTotal}` : "Checking";

  const driftMicro = safeBigInt(
    proofReport?.vaultDriftMicroUsdc ?? health?.conservationDriftMicro ?? "0",
    0n
  );
  const solvencyLabel =
    health === null && proofReport === null
      ? "Syncing"
      : driftMicro === 0n
        ? "$0.00 diff"
        : `${formatUsd(driftMicro)} diff`;

  const liveSlot = proofReport?.slot ?? health?.slot ?? null;

  const specimenChecks = useMemo<readonly SolvencySpecimenCheck[]>(() => {
    if (!proofReport) return FALLBACK_PROOF_CHECKS;
    return proofReport.checks.map((c) => {
      if (isXray) {
        return {
          id: c.id,
          title: c.title,
          ok: c.passed,
          detail: c.statusLabel,
        };
      }
      const hasTechJargon = /\b(?:PDA|LUT|Slab|opcode|micro-USDC|Ki?B|KB|B)\b|0x[0-9a-f]/i.test(
        c.statusLabel
      );
      return {
        id: c.id,
        title: PLAIN_PROOF_TITLES[c.id] ?? c.title,
        ok: c.passed,
        detail: hasTechJargon ? (c.passed ? "Verified" : "Checking") : c.statusLabel,
      };
    });
  }, [proofReport, isXray]);

  const activeProofCheck = useMemo(
    () => specimenChecks.find((c) => c.id === selectedProofId) ?? specimenChecks[0],
    [specimenChecks, selectedProofId]
  );

  // 5 Live Devnet Stations for Hero Instrument
  const orbitNodes = useMemo<readonly FrontierOrbitNode[]>(() => {
    const featProbPct = featuredBinary
      ? `${(marketProb01(featuredBinary) * 100).toFixed(1)}%`
      : "Syncing";
    return [
      {
        id: "sol-perp",
        code: "SOL-PERP",
        value: formatPerpMark(solPerp),
        sub: "Perp",
        route: solPerp ? marketToRoute(solPerp) : `/perps/${defaultPerpSlug}`,
        marketId: solPerp?.marketId,
        tone: "o1",
      },
      {
        id: "btc-perp",
        code: "BTC-PERP",
        value: formatPerpMark(btcPerp),
        sub: "Perp",
        route: btcPerp ? marketToRoute(btcPerp) : "/perps/btc-perp",
        marketId: btcPerp?.marketId,
        tone: "o2",
      },
      {
        id: "featured-bin",
        code: featuredBinary ? sanitizeSymbolDisplay(featuredBinary.symbol).slice(0, 12) : "EVENT",
        value: featProbPct,
        sub: "YES",
        route: featuredBinary ? marketToRoute(featuredBinary) : "/predict",
        marketId: featuredBinary?.marketId,
        tone: "zenith",
      },
      {
        id: "sol-range",
        code: "SOL RANGE",
        value: isXray ? `Σ ${(simplexSum * 100).toFixed(0)}%` : `${simplexSegments.length} Ranges`,
        sub: "Ranges",
        route: "/predict/sol-range",
        marketId: simplexCluster[0]?.marketId,
        tone: "o3",
      },
      {
        id: "devnet-proofs",
        code: "DEVNET",
        value: resolvedPassed !== null ? `${resolvedPassed}/${resolvedTotal} OK` : "SYNC",
        sub: solvencyLabel,
        route: "/proofs",
        tone: "noon",
      },
    ];
  }, [
    solPerp,
    btcPerp,
    featuredBinary,
    defaultPerpSlug,
    isXray,
    simplexSum,
    simplexSegments.length,
    simplexCluster,
    resolvedPassed,
    resolvedTotal,
    solvencyLabel,
  ]);

  const featuredProb = marketProb01(featuredBinary);
  const featuredYesCents = Math.max(1, Math.min(99, Math.round(featuredProb * 100)));
  const featuredNoCents = 100 - featuredYesCents;
  const featuredShortTitle = featuredBinary
    ? sanitizeSymbolDisplay(featuredBinary.symbol)
    : "FOMC-CUT25";
  const featuredQuestion = featuredBinary?.title ?? "Will the Fed cut ≥ 25 bps?";
  const featuredDepth = featuredBinary
    ? formatCompactUsd(
        safeBigInt(featuredBinary.dEffMicroUsdc, 0n) ||
          safeBigInt(featuredBinary.totalVaultUsdcMicro, 0n) ||
          safeBigInt(featuredBinary.microSlab?.bondMicroUsdc, 0n),
        "Live pool"
      )
    : "Live pool";

  const activePerpMarkLabel = isActiveFundingSwap
    ? activePerpMarket?.fundingRate
      ? formatBpsPct(activePerpMarket.fundingRate.impliedAprBps, true, 1)
      : "0.0%"
    : formatPerpMark(activePerpMarket);

  const activePerpChange =
    activePerpMarket?.change24hBps !== undefined && activePerpMarket?.change24hBps !== null
      ? formatBpsPct(activePerpMarket.change24hBps, true, 1)
      : EM_DASH;

  const spanSavedUsd = Math.max(0, spanShowcase.separateUsd - spanShowcase.togetherUsd);
  const spanSavedPct =
    spanShowcase.separateUsd > 0
      ? Math.round((spanSavedUsd / spanShowcase.separateUsd) * 100)
      : 0;

  const heroPillLinks = useMemo(
    () => [
      { id: "predict", pillar: "predict", label: "Predictions", meta: `${predictCount + hyperMarkets.length} live`, href: "/predict" },
      { id: "perps", pillar: "perps", label: "Perps & Options", meta: `${perpsCount} books`, href: "/perps" },
      { id: "structured", pillar: "structured", label: "Structured Yield", meta: "14 notes", href: "/structured" },
      { id: "markets", pillar: "launch", label: "3,285+ Feeds", meta: "Stocks · FX · Oil", href: "/create" },
      { id: "genesis", pillar: "launch", label: "Fair-Genesis", meta: "Sealed VRF", href: "/launch" },
      { id: "earn", pillar: "structured", label: "Safety Vaults", meta: "4-layer shield", href: "/earn" },
    ],
    [hyperMarkets.length, perpsCount, predictCount]
  );

  const universeShowcaseAssets: ReadonlyArray<{
    readonly id: string;
    readonly sym: string;
    readonly tag: string;
    readonly tokenKey?: KnownTokenSlug;
    readonly logoUrls?: readonly string[];
    readonly href: string;
  }> = [
    { id: "u-sol", sym: "SOL", tag: "Perp · Predict", tokenKey: "sol", href: `/perps/${defaultPerpSlug}` },
    { id: "u-btc", sym: "BTC", tag: "Crypto", tokenKey: "btc", href: "/create" },
    { id: "u-eth", sym: "ETH", tag: "Crypto", tokenKey: "eth", href: "/create" },
    { id: "u-jitosol", sym: "JitoSOL", tag: "Yield Collateral", tokenKey: "jitosol", href: "/portfolio" },
    { id: "u-nvda", sym: "NVDA", tag: "US Equity", logoUrls: ["https://images.financialmodelingprep.com/symbol/NVDA.png", "https://assets.parqet.com/logos/symbol/NVDA?format=png"], href: "/create" },
    { id: "u-tsla", sym: "TSLA", tag: "US Equity", logoUrls: ["https://images.financialmodelingprep.com/symbol/TSLA.png", "https://assets.parqet.com/logos/symbol/TSLA?format=png"], href: "/create" },
    { id: "u-aapl", sym: "AAPL", tag: "US Equity", logoUrls: ["https://images.financialmodelingprep.com/symbol/AAPL.png", "https://assets.parqet.com/logos/symbol/AAPL?format=png"], href: "/create" },
    { id: "u-amzn", sym: "AMZN", tag: "US Equity", logoUrls: ["https://images.financialmodelingprep.com/symbol/AMZN.png", "https://assets.parqet.com/logos/symbol/AMZN?format=png"], href: "/create" },
    { id: "u-xau", sym: "Gold", tag: "Metals", logoUrls: ["https://images.financialmodelingprep.com/symbol/GLD.png", "https://assets.parqet.com/logos/symbol/GLD?format=png"], href: "/create" },
    { id: "u-brent", sym: "Brent Oil", tag: "Energy", logoUrls: ["https://images.financialmodelingprep.com/symbol/BNO.png", "https://assets.parqet.com/logos/symbol/BNO?format=png"], href: "/create" },
    { id: "u-eur", sym: "EUR/USD", tag: "Forex", logoUrls: ["https://flagcdn.com/w80/eu.png"], href: "/create" },
    { id: "u-jpy", sym: "USD/JPY", tag: "Forex", logoUrls: ["https://flagcdn.com/w80/jp.png"], href: "/create" },
  ];

  const launchPrimitives: ReadonlyArray<{
    readonly id: string;
    readonly worldLabel: string;
    readonly dotKind: "predict" | "perp" | "structured" | "launch";
    readonly pillar: "predict" | "perps" | "structured" | "launch";
    readonly badge: string;
    readonly title: string;
    readonly example: string;
    readonly copy: string;
    readonly href?: string;
    readonly createArgs?: readonly ["predict" | "perps" | "all", CreateMarketType?];
  }> = [
    {
      id: "lp-price",
      worldLabel: "Predict",
      dotKind: "predict",
      pillar: "predict",
      badge: "Pyth Lazer",
      title: "Price & Macro Bets",
      example: "Will NVDA close > $150?",
      copy: "Instant Yes/No binary markets across 3,285+ crypto, stock, FX & oil feeds.",
      createArgs: ["predict", "binary_pyth"],
    },
    {
      id: "lp-range",
      worldLabel: "Predict",
      dotKind: "predict",
      pillar: "predict",
      badge: "3–8 Ranges",
      title: "Price Range Brackets",
      example: "SOL Weekly Close Range",
      copy: "Pick the exact price bucket an asset settles in with linked odds summing to 100%.",
      createArgs: ["predict", "range_simplex"],
    },
    {
      id: "lp-viral",
      worldLabel: "Predict · Culture",
      dotKind: "predict",
      pillar: "predict",
      badge: "Verdict AI",
      title: "Viral, X & Research Bets",
      example: "Twitter dares, tech & macro calls",
      copy: "Turn any public thesis or headline into a market verified by 2-source AI/DCR.",
      createArgs: ["predict", "community_event"],
    },
    {
      id: "lp-multi",
      worldLabel: "Predict · LMSR",
      dotKind: "predict",
      pillar: "predict",
      badge: "2–64 Choices",
      title: "Multi-Choice Pools",
      example: "Elections, brackets & leaderboards",
      copy: "Up to 64 mutually exclusive outcomes with progressive elimination.",
      href: "/create?tab=predict",
    },
    {
      id: "lp-perp",
      worldLabel: "Perps",
      dotKind: "perp",
      pillar: "perps",
      badge: "3,285+ Feeds",
      title: "Global Asset Perps",
      example: "NVDA, Brent Oil, Gold, EUR/USD",
      copy: "Permissionless perpetual orderbooks with instant OHLCV charts & live news.",
      createArgs: ["perps", "community_perp"],
    },
    {
      id: "lp-formula",
      worldLabel: "Perps · Thesis",
      dotKind: "perp",
      pillar: "perps",
      badge: "Custom Index",
      title: "Formula & Event Perps",
      example: "SOL/ETH · SOL × P(FOMC)",
      copy: "Trade custom ratio indices or conditional perps linked to real-world events.",
      createArgs: ["perps", "formula_perp"],
    },
    {
      id: "lp-options",
      worldLabel: "Options & Yield",
      dotKind: "structured",
      pillar: "structured",
      badge: "14 Templates",
      title: "Options & Structured Notes",
      example: "European Calls · Auto-Basis Yield",
      copy: "Single-ticket option strips, shark-fins, and protected structured strategies.",
      href: "/structured",
    },
    {
      id: "lp-genesis",
      worldLabel: "Fair-Genesis",
      dotKind: "launch",
      pillar: "launch",
      badge: "Sealed VRF",
      title: "Anti-Sniper Launches",
      example: "Spot, Perps & Market Auctions",
      copy: "Sealed-bid uniform-price batch auctions with randomized close windows.",
      href: "/launch",
    },
  ];

  return (
    <main className="landing-root">
      {/* ACT I: Intent-First Hero + Calm Tactile Obsidian Contour Instrument */}
      <section className="landing-hero-band" aria-labelledby="landing-hero-heading">
        <div className="landing-container landing-hero-grid">
          <div className="landing-hero-copy">
            <div className="landing-status-row">
              <span className="cad-tag num">
                {isDesk || isXray
                  ? liveSlot
                    ? `Slot ${liveSlot.toLocaleString("en-US")}`
                    : "Slot syncing"
                  : liveSlot
                    ? "Solana Devnet"
                    : "Live Network"}
              </span>
              <Link href="/proofs" className="landing-verified-stamp">
                <span className="dot dot-zenith" aria-hidden="true" />
                <span>{`${proofsBadgeText} Verified`}</span>
              </Link>
              {isXray && (
                <span className="cad-tag mono">0x00–0x90 · 60 Opcodes</span>
              )}
            </div>

            <h1 id="landing-hero-heading" className="landing-hero-title">
              <span className="landing-hero-phrase">Trade any outcome.</span>{" "}
              <span className="landing-hero-phrase">Hedge any perp.</span>{" "}
              <span className="landing-hero-accent">One margin.</span>
            </h1>

            <p className="landing-hero-lede">
              Bet on real-world events, earn protected dollar yield, and trade perpetuals from one wallet balance. Plus options, 3,285+ global Pyth Lazer markets, live news, and trader research rooms — backed by JitoSOL.
            </p>

            {/* Quiet Swiss Hairline Category Pills */}
            <nav className="landing-pill-nav" aria-label="Explore Meridian worlds">
              {heroPillLinks.map((item) => (
                <Link key={item.id} href={item.href} className="landing-pill-chip">
                  <span className="landing-pill-dot" data-pillar={item.pillar} aria-hidden="true" />
                  <span className="landing-pill-label">{item.label}</span>
                </Link>
              ))}
            </nav>

            <div className="landing-hero-actions">
              <Link href="/predict" className="btn btn-lg btn-noon">
                <span>Launch Predictions</span>
                <ArrowRight size={16} strokeWidth={2} aria-hidden="true" />
              </Link>
              <Link href={`/perps/${defaultPerpSlug}`} className="btn btn-lg landing-secondary-cta">
                <span>Open Perps Cockpit</span>
              </Link>
              <button
                type="button"
                className="landing-text-cta"
                onClick={() => onOpenCreateMarket("all")}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>Create Any Market</span>
              </button>
            </div>

            <dl className="landing-ledger-row" aria-label="Live protocol telemetry">
              <div className="landing-ledger-item">
                <dt className="landing-ledger-dt">Asset universe</dt>
                <dd className="landing-ledger-val num">
                  3,285+ Pyth Feeds
                </dd>
              </div>
              <div className="landing-ledger-item">
                <dt className="landing-ledger-dt">Vault backing</dt>
                <dd className="landing-ledger-val num tone-zenith">
                  {driftMicro === 0n ? "100% Backed" : solvencyLabel}
                </dd>
              </div>
              <div className="landing-ledger-item">
                <dt className="landing-ledger-dt">Execution</dt>
                <dd className="landing-ledger-val num">
                  {isXray
                    ? "131 KiB Zero-Copy · 0 µUSDC Drift"
                    : isDesk
                      ? "Hybrid CLOB + LMSR + OP-AMM"
                      : "1-Tx Solana Clearing"}
                </dd>
              </div>
            </dl>
          </div>

          {/* Live Market Card housing Calm Contour Shader Instrument */}
          <div className="landing-hero-card">
            <div className="landing-hero-card-head">
              <div className="landing-hero-card-title-wrap">
                <EventEmblem market={featuredBinary ?? null} kind="macro" size={28} gatewayUrl={gatewayUrl} />
                <div className="landing-hero-card-meta">
                  <span className="landing-hero-card-tag">{`Live market · ${featuredDepth}`}</span>
                  <Link
                    href={featuredBinary ? marketToRoute(featuredBinary) : "/predict/fomc-cut-25"}
                    className="landing-hero-card-q"
                    onClick={() => featuredBinary && onSelectMarket(featuredBinary.marketId)}
                  >
                    {featuredQuestion}
                  </Link>
                </div>
              </div>
              <div className="landing-hero-card-odds">
                <LuneGlyph p={featuredProb} size={20} />
                <span className="landing-hero-card-pct num">{`${featuredYesCents}%`}</span>
                <div className="landing-hero-card-yn">
                  <Link
                    href={featuredBinary ? marketToRoute(featuredBinary) : "/predict/fomc-cut-25"}
                    className="landing-yn-pill is-yes num"
                  >
                    {`Yes ${featuredYesCents}¢`}
                  </Link>
                  <Link
                    href={featuredBinary ? marketToRoute(featuredBinary) : "/predict/fomc-cut-25"}
                    className="landing-yn-pill is-no num"
                  >
                    {`No ${featuredNoCents}¢`}
                  </Link>
                </div>
              </div>
            </div>

            <FrontierOrbitCanvas
              featuredLabel={featuredShortTitle}
              featuredProb={featuredProb}
              featuredSeries={featuredBinary?.sparkline ?? []}
              simplexProbs={simplexSegments.map((s) => s.probability)}
              nodes={orbitNodes}
              liveSlot={liveSlot}
              onNavigate={navigateRoute}
            />
          </div>
        </div>

        {/* Live Global 3,285+ Asset Medallion Ribbon */}
        <div className="landing-container landing-universe-wrap">
          <div className="landing-universe-head">
            <span className="landing-universe-kicker">
              3,285+ Live Pyth Lazer Markets · Instant Multi-Timeframe Charts · Real-Time News &amp; Thesis Chat
            </span>
            <Link href="/create" className="landing-universe-link">
              <span>Browse all 3,285+ feeds</span>
              <ArrowRight size={13} strokeWidth={2} aria-hidden="true" />
            </Link>
          </div>
          <div className="landing-universe-strip" aria-label="Supported global asset classes">
            {universeShowcaseAssets.map((asset) => (
              <Link key={asset.id} href={asset.href} className="landing-universe-pill">
                <UniverseAssetIcon sym={asset.sym} tokenKey={asset.tokenKey} logoUrls={asset.logoUrls} />
                <span className="landing-universe-sym">{asset.sym}</span>
                <span className="landing-universe-tag">{asset.tag}</span>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ACT I-B: Live Product, News & Community Thesis Showcase (Real Data — Zero Stock Wallpaper) */}
      <section className="landing-section landing-section-ruled" aria-labelledby="landing-pillars-heading">
        <div className="landing-container">
          <div className="landing-section-head">
            <div>
              <h2 id="landing-pillars-heading" className="landing-h2">
                Trade the news. Share your thesis. Hedge in one click.
              </h2>
            </div>
            <span className="label-meta">
              Live News · Thesis Chat · Perps · Options · Structured Yield
            </span>
          </div>

          <div className="landing-editorial-grid">
            {/* Card 1: Real Live Breaking News Feed (Swiss Hairline Ledger) */}
            <article className="landing-live-card">
              <div className="landing-live-card-head">
                <span className="landing-quiet-pill">Live Asset News</span>
                <span className="landing-sum-tag">3,285+ Feeds</span>
              </div>
              <div className="landing-predict-head">
                <h3 className="landing-card-h3">
                  Live market news &amp; catalysts
                </h3>
              </div>
              <div className="landing-news-preview-list">
                {(liveNews.length > 0
                  ? liveNews
                  : [
                      {
                        id: "fb-1",
                        title: "Solana ecosystem volume climbs as traders hedge perp positions with event contracts",
                        url: "/predict",
                        publisher: "Market Wire",
                        publishedAtMs: Date.now() - 25 * 60_000,
                      },
                      {
                        id: "fb-2",
                        title: "NVIDIA & US equities trade 24/7 via Pyth Lazer signed feeds on Solana",
                        url: "/create",
                        publisher: "Equities Desk",
                        publishedAtMs: Date.now() - 55 * 60_000,
                      },
                      {
                        id: "fb-3",
                        title: "Brent crude & Gold futures react to macro rate outlook ahead of FOMC",
                        url: "/perps",
                        publisher: "Macro Wire",
                        publishedAtMs: Date.now() - 90 * 60_000,
                      },
                    ]
                ).map((item) => {
                  const isExternal = item.url.startsWith("https://");
                  const inner = (
                    <>
                      <div className="landing-news-preview-copy">
                        <span className="landing-news-preview-title">{item.title}</span>
                        <span className="landing-news-preview-meta">
                          <span>{item.publisher}</span>
                          <span aria-hidden="true">{"·"}</span>
                          <span>{formatLandingNewsAge(item.publishedAtMs)}</span>
                        </span>
                      </div>
                      {item.thumbnailUrl ? (
                        <img
                          src={item.thumbnailUrl}
                          alt=""
                          width={76}
                          height={52}
                          decoding="async"
                          referrerPolicy="no-referrer"
                          className="landing-news-thumb"
                        />
                      ) : null}
                    </>
                  );
                  return isExternal ? (
                    <a
                      key={item.id}
                      href={item.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="landing-news-preview-row"
                    >
                      {inner}
                    </a>
                  ) : (
                    <Link key={item.id} href={item.url} className="landing-news-preview-row">
                      {inner}
                    </Link>
                  );
                })}
              </div>
              <div className="landing-editorial-foot">
                <span className="label-meta">Yahoo Finance · Cointelegraph · Decrypt</span>
                <Link href="/perps" className="btn btn-sm">
                  <span>Open All Perps</span>
                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </article>

            {/* Card 2: Viral Theses, Twitter Bets & Trader Chat Room (Swiss Hairline Ledger) */}
            <article className="landing-live-card">
              <div className="landing-live-card-head">
                <span className="landing-quiet-pill">Thesis Rooms</span>
                <span className="landing-sum-tag num">{`${solDexYesCents}% YES`}</span>
              </div>
              <div className="landing-predict-head">
                <h3 className="landing-card-h3">
                  Voice sentiment &amp; share research
                </h3>
              </div>
              <div className="landing-thesis-preview">
                <div className="landing-thesis-row">
                  <Link
                    href={solDexViralMarket ? marketToRoute(solDexViralMarket) : "/predict/solana-dex-beat-eth-7d"}
                    className="landing-thesis-q"
                    onClick={() => solDexViralMarket && onSelectMarket(solDexViralMarket.marketId)}
                  >
                    {solDexViralMarket?.title ??
                      "Will Solana DEXs beat Ethereum L1 spot volume for 7 straight days?"}
                  </Link>
                  <div className="landing-sentiment-bar-wrap" aria-label={`Live odds ${solDexYesCents}% YES`}>
                    <div className="landing-sentiment-labels num">
                      <span className="tone-zenith">{`Yes ${solDexYesCents}¢`}</span>
                      <span className="tone-nadir">{`No ${100 - solDexYesCents}¢`}</span>
                    </div>
                    <svg className="landing-sentiment-svg" viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
                      <rect x="0" y="0" width={solDexYesCents} height="4" fill="var(--o1)" />
                      <rect x={solDexYesCents} y="0" width={100 - solDexYesCents} height="4" fill="var(--line-2)" />
                    </svg>
                  </div>
                </div>
                <div className="landing-thesis-quote">
                  <div className="landing-thesis-quote-head">
                    <span className="landing-outcome-dot o-dot-1" aria-hidden="true" />
                    <strong>sol_basis.sol</strong>
                    <span className="label-meta">Verified Holder · Live Room</span>
                  </div>
                  <p>
                    {`Buying YES at ${solDexYesCents}¢ and pairing a small SOL-PERP short in 1 tx — cuts combined margin nearly in half.`}
                  </p>
                </div>
              </div>
              <div className="landing-editorial-foot">
                <span className="label-meta">2-source AI/DCR resolution</span>
                <Link
                  href={solDexViralMarket ? marketToRoute(solDexViralMarket) : "/predict/solana-dex-beat-eth-7d"}
                  className="btn btn-sm"
                  onClick={() => solDexViralMarket && onSelectMarket(solDexViralMarket.marketId)}
                >
                  <span>Trade &amp; Join Chat</span>
                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </article>

            {/* Card 3: Perps, Options, Structured Yield & JitoSOL Collateral (Swiss Hairline Ledger) */}
            <article className="landing-live-card">
              <div className="landing-live-card-head">
                <span className="landing-quiet-pill">One Margin</span>
                <span className="landing-sum-tag num">Up to 50% Offset</span>
              </div>
              <div className="landing-predict-head">
                <h3 className="landing-card-h3">
                  Perps, options &amp; yield collateral
                </h3>
              </div>
              <div className="landing-stack-preview">
                <div className="landing-stack-row">
                  <div className="landing-stack-left">
                    <img src="/tokens/sol.svg" alt="" width={22} height={22} className="landing-universe-logo is-token" />
                    <div>
                      <div className="landing-stack-sym">SOL-PERP + Event Hedge</div>
                      <div className="label-meta">1-tx atomic pair · 9-node SPAN offset</div>
                    </div>
                  </div>
                  <span className="landing-stack-val tone-zenith num">
                    {spanSavedPct > 0 ? `−${spanSavedPct}%` : "SPAN"}
                  </span>
                </div>
                <div className="landing-stack-row">
                  <div className="landing-stack-left">
                    <img src="/tokens/jitosol.svg" alt="" width={22} height={22} className="landing-universe-logo is-token" />
                    <div>
                      <div className="landing-stack-sym">JitoSOL Margin Collateral</div>
                      <div className="label-meta">Earns live staking yield while trading</div>
                    </div>
                  </div>
                  <span className="landing-stack-val num">Active</span>
                </div>
                <div className="landing-stack-row">
                  <div className="landing-stack-left">
                    <UniverseAssetIcon
                      sym="NV"
                      logoUrls={[
                        "https://images.financialmodelingprep.com/symbol/NVDA.png",
                        "https://assets.parqet.com/logos/symbol/NVDA?format=png",
                      ]}
                    />
                    <div>
                      <div className="landing-stack-sym">Options &amp; Structured Notes</div>
                      <div className="label-meta">European calls, digital options &amp; auto-basis</div>
                    </div>
                  </div>
                  <span className="landing-stack-val num">14 Notes</span>
                </div>
              </div>
              <div className="landing-editorial-foot">
                <span className="label-meta">
                  {isXray
                    ? "0x46 Pair · 0x4C Options · 0x82 Notes"
                    : "1-Tx Atomic Cross-Margin · JitoSOL Collateral"}
                </span>
                <Link href="/structured" className="btn btn-sm">
                  <span>Explore Yield</span>
                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                </Link>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* ACT II: Two Native Worlds Side-by-Side (Predict + Live Perps Order Book) */}
      <section className="landing-section" aria-labelledby="landing-worlds-heading">
        <div className="landing-container">
          <div className="landing-section-head">
            <div>
              <h2 id="landing-worlds-heading" className="landing-h2">
                Prediction markets and perpetuals, side by side.
              </h2>
            </div>
            <span className="label-meta">
              {hyperMarkets.length > 0
                ? `${predictCount} active predictions · ${hyperMarkets.length} multi-outcome · ${perpsCount} perps`
                : `${predictCount} active predictions · ${perpsCount} perps`}
            </span>
          </div>

          <div className="landing-worlds-grid">
            {/* LEFT: Live Multi-Outcome Hyper-Simplex (2..64) + Simplex Range */}
            <article className="landing-world-card">
              <div className="landing-world-top">
                <div className="landing-mode-switch" role="tablist" aria-label="Prediction market mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={predictMode === "culture"}
                    className={`landing-mode-tab${predictMode === "culture" ? " is-active" : ""}`}
                    onClick={() => setPredictMode("culture")}
                  >
                    Viral &amp; Culture
                  </button>
                  {activeHyperMarket ? (
                    <button
                      type="button"
                      role="tab"
                      aria-selected={predictMode === "categorical"}
                      className={`landing-mode-tab${predictMode === "categorical" ? " is-active" : ""}`}
                      onClick={() => setPredictMode("categorical")}
                    >
                      {`Multi-Choice (${activeHyperMarket.nOutcomes} Outcomes)`}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="tab"
                    aria-selected={predictMode === "simplex_range"}
                    className={`landing-mode-tab${predictMode === "simplex_range" ? " is-active" : ""}`}
                    onClick={() => setPredictMode("simplex_range")}
                  >
                    Live SOL Range
                  </button>
                </div>
                <span className="pillar-pill" data-pillar="predict">
                  {isXray ? "0x48 LMSR + TEE" : isDesk ? "LMSR + Verdict TEE" : "AI + Human Verified"}
                </span>
              </div>

              {predictMode === "culture" ? (() => {
                const liveCultureMatches = CULTURE_VIRAL_MARKETS.filter((cm) =>
                  markets.some(
                    (m) =>
                      m.slug === cm.slug ||
                      m.symbol.toUpperCase() === cm.symbol.toUpperCase()
                  )
                ).length;
                return (
                <>
                  <div className="landing-predict-head">
                    <h3 className="landing-card-h3">
                      Viral &amp; Culture Markets
                    </h3>
                    <span className="landing-sum-tag">
                      {liveCultureMatches > 0 ? `${liveCultureMatches} Live On-Chain` : `${CULTURE_VIRAL_MARKETS.length} Curated`}
                    </span>
                  </div>
                  <div className="landing-subhead-bar">
                    <span>{`${liveCultureMatches || CULTURE_VIRAL_MARKETS.length} ACTIVE EVENTS`}</span>
                    <span>Verdict 2-Source</span>
                  </div>
                  <div className="landing-outcome-list">
                    {CULTURE_VIRAL_MARKETS.map((cm, idx) => {
                      const liveMkt = markets.find(
                        (m) =>
                          m.slug === cm.slug ||
                          m.symbol.toUpperCase() === cm.symbol.toUpperCase()
                      );
                      const liveYesCents = liveMkt
                        ? Math.max(1, Math.min(99, Math.round(marketProb01(liveMkt) * 100)))
                        : cm.yesCents;
                      const href = liveMkt ? marketToRoute(liveMkt) : `/predict/${cm.slug}`;
                      return (
                        <div key={cm.id} className="landing-outcome-row landing-culture-ledger-row">
                          <div className="landing-culture-copy">
                            <span className="landing-outcome-name">
                              <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" className="landing-outcome-dot-svg">
                                <circle cx="4" cy="4" r="4" fill={outcomeFillColor(idx)} />
                              </svg>
                              <Link
                                href={href}
                                className="landing-culture-q"
                                onClick={() => liveMkt && onSelectMarket(liveMkt.marketId)}
                              >
                                {liveMkt?.title ?? cm.question}
                              </Link>
                            </span>
                            <span className="landing-culture-sub">
                              {`${cm.tag} · ${cm.source.replace("Verdict 2-Source · ", "")}${liveMkt ? " · Live On-Chain" : ""}`}
                            </span>
                          </div>
                          <span className="landing-outcome-right">
                            <span className="num landing-outcome-pct">{`${liveYesCents}%`}</span>
                            <Link
                              href={href}
                              className="landing-yn-pill is-yes num"
                              onClick={() => liveMkt && onSelectMarket(liveMkt.marketId)}
                            >
                              {`Yes ${liveYesCents}¢`}
                            </Link>
                            <Link
                              href={href}
                              className="landing-yn-pill is-no num"
                              onClick={() => liveMkt && onSelectMarket(liveMkt.marketId)}
                            >
                              {`No ${100 - liveYesCents}¢`}
                            </Link>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
                );
              })() : predictMode === "categorical" && activeHyperMarket ? (
                <>
                  <div className="landing-predict-head">
                    <h3 className="landing-card-h3">
                      {(activeHyperMarket as { title?: string }).title ??
                        `Solana Ecosystem Championship (${activeHyperMarket.nOutcomes} Contenders)`}
                    </h3>
                    {hyperMarkets.length > 1 && (
                      <div className="landing-hyper-switch">
                        {hyperMarkets.slice(0, 3).map((hm, hIdx) => (
                          <button
                            key={hm.eventId}
                            type="button"
                            className={`landing-mode-tab${selectedHyperIdx === hIdx ? " is-active" : ""}`}
                            onClick={() => {
                              setSelectedHyperIdx(hIdx);
                              setSelectedHyperOutcomeId(undefined);
                            }}
                          >
                            {`#${hm.eventId} · ${hm.nOutcomes}`}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>

                  <SpectralRangeBar
                    segments={activeHyperSegments}
                    selectedId={activeHyperOutcome?.id}
                    onSelect={setSelectedHyperOutcomeId}
                    sumProbability={activeHyperSum}
                    xrayMode={isXray}
                    compact={false}
                  />

                  <div className="landing-outcome-list landing-outcome-scroll">
                    {activeHyperSegments.map((seg, idx) => {
                      const yesC = Math.max(1, Math.min(99, Math.round(seg.probability * 100)));
                      const isSel = seg.id === activeHyperOutcome?.id;
                      return (
                        <div
                          key={seg.id}
                          className={`landing-outcome-row${isSel ? " is-selected" : ""}${seg.eliminated ? " is-eliminated" : ""}`}
                          onClick={() => setSelectedHyperOutcomeId(seg.id)}
                        >
                          <span className="landing-outcome-name">
                            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" className="landing-outcome-dot-svg">
                              <circle
                                cx="4"
                                cy="4"
                                r="4"
                                fill={seg.eliminated ? "var(--fg-3)" : outcomeFillColor(idx)}
                              />
                            </svg>
                            <span>{seg.label}</span>
                          </span>
                          <span className="landing-outcome-right">
                            <span className="num landing-outcome-pct">
                              {seg.eliminated ? "Out" : `${yesC}%`}
                            </span>
                            {!seg.eliminated && (
                              <>
                                <Link href={activeHyperRoute} className="landing-yn-pill is-yes num">
                                  {`Yes ${yesC}¢`}
                                </Link>
                                <Link href={activeHyperRoute} className="landing-yn-pill is-no num">
                                  {`No ${100 - yesC}¢`}
                                </Link>
                              </>
                            )}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              ) : (
                <>
                  <div className="landing-predict-head">
                    <h3 className="landing-card-h3">SOL Price Range</h3>
                    <span className="landing-sum-tag num">
                      {isXray ? `Σp ${(simplexSum * 100).toFixed(0)}%` : `Total ${(simplexSum * 100).toFixed(0)}%`}
                    </span>
                  </div>

                  <SpectralRangeBar
                    segments={simplexSegments}
                    selectedId={activeRangeSegment?.id}
                    onSelect={setSelectedRangeId}
                    sumProbability={simplexSum}
                    xrayMode={isXray}
                    compact={false}
                  />

                  <div className="landing-outcome-list">
                    {simplexSegments.map((seg, idx) => {
                      const yesC = Math.max(1, Math.min(99, Math.round(seg.probability * 100)));
                      const isSel = seg.id === activeRangeSegment?.id;
                      return (
                        <div
                          key={seg.id}
                          className={`landing-outcome-row${isSel ? " is-selected" : ""}`}
                          onClick={() => setSelectedRangeId(seg.id)}
                        >
                          <span className="landing-outcome-name">
                            <svg width="8" height="8" viewBox="0 0 8 8" aria-hidden="true" className="landing-outcome-dot-svg">
                              <circle cx="4" cy="4" r="4" fill={outcomeFillColor(idx)} />
                            </svg>
                            <span>{seg.label}</span>
                          </span>
                          <span className="landing-outcome-right">
                            <span className="num landing-outcome-pct">{`${yesC}%`}</span>
                            <Link href="/predict/sol-range" className="landing-yn-pill is-yes num">
                              {`Yes ${yesC}¢`}
                            </Link>
                            <Link href="/predict/sol-range" className="landing-yn-pill is-no num">
                              {`No ${100 - yesC}¢`}
                            </Link>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              <div className="landing-world-foot">
                <span className="label-meta">
                  {isXray
                    ? "HyperSimplex 4,096 B POD · Verdict 2-source lint · 0x08 modes 0..5"
                    : isDesk
                      ? "LMSR continuous curve · Complete-set parity"
                      : "2 trusted sources · Disputed events go to human review"}
                </span>
                <div className="landing-world-foot-actions">
                  <Link
                    href={
                      predictMode === "culture"
                        ? "/predict?cat=culture"
                        : predictMode === "categorical" && activeHyperMarket
                          ? activeHyperRoute
                          : "/predict"
                    }
                    className="btn btn-sm"
                  >
                    <span>
                      {predictMode === "culture" ? "Explore Culture & Viral" : "Explore Predict"}
                    </span>
                    <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                  </Link>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => onOpenCreateMarket("predict", "community_event")}
                  >
                    <Plus size={14} strokeWidth={2} aria-hidden="true" />
                    <span>Create Event</span>
                  </button>
                </div>
              </div>
            </article>

            {/* RIGHT: Unified Paper-on-Warm-Vellum Live Orderbook Cockpit Card */}
            <article className="landing-world-card landing-perps-card">
              <span className="sr-only" data-time="midnight" aria-hidden="true" />
              <div className="landing-world-top">
                <div className="landing-perps-tabs" role="tablist" aria-label="Live perpetual markets">
                  {(["sol", "ratio", "event", "funding"] as const).map((key) => {
                    const entry = perpsPreviewMap[key];
                    const active = activePerpKey === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        className={`landing-perp-tab${active ? " is-active" : ""}`}
                        onClick={() => setActivePerpKey(key)}
                      >
                        {entry.tab}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="landing-perps-header">
                <div className="landing-perps-id">
                  <EventEmblem
                    market={activePerpMarket ?? null}
                    kind={activePerpKey === "sol" ? "sol" : "equation"}
                    size={28}
                    gatewayUrl={gatewayUrl}
                  />
                  <div>
                    <div className="landing-perps-sym">{activePerpEntry.tab}</div>
                    <div className="label-meta">{activePerpEntry.formula}</div>
                  </div>
                </div>
                <div className="landing-perps-price-wrap">
                  <span className="landing-perps-mark num">{activePerpMarkLabel}</span>
                  <span
                    className={`chip num ${
                      (activePerpMarket?.change24hBps ?? 0) >= 0 ? "tone-zenith" : "tone-nadir"
                    }`}
                  >
                    {`${activePerpChange} 24h`}
                  </span>
                </div>
              </div>

              {/* Live Two-Sided Obsidian Orderbook Ladder (SVG depth bars, zero inline styles) */}
              <div className="landing-book-box" aria-label={`Live orderbook for ${activePerpEntry.tab}`}>
                <div className="landing-book-cols">
                  <span>Price</span>
                  <span>Size</span>
                  <span>Total</span>
                </div>

                {askRows.length > 0 ? (
                  <div className="landing-book-side">
                    {askRows.map((row, idx) => (
                      <div key={`a-${idx}`} className="landing-book-row is-ask num">
                        <svg
                          className="landing-book-bar-svg"
                          viewBox="0 0 100 26"
                          preserveAspectRatio="none"
                          aria-hidden="true"
                        >
                          <rect
                            x={100 - row.fillPct}
                            y={2}
                            width={row.fillPct}
                            height={22}
                            rx={2}
                            className="landing-book-bar-rect is-ask"
                          />
                        </svg>
                        <span className="landing-book-px tone-nadir">{row.priceLabel}</span>
                        <span className="landing-book-sz">{row.sizeLabel}</span>
                        <span className="landing-book-tot">{row.totalLabel}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="landing-book-empty">Syncing orderbook asks…</div>
                )}

                <div className="landing-book-mid">
                  <span className="landing-book-mid-px num">{activePerpMarkLabel}</span>
                  <span className="label-meta">
                    {isXray ? "131 KiB OrderbookSlab · 0x30/0x40" : isDesk ? "Hybrid CLOB + pm-AMM" : "Live On-Chain Order Book"}
                  </span>
                </div>

                {bidRows.length > 0 ? (
                  <div className="landing-book-side">
                    {bidRows.map((row, idx) => (
                      <div key={`b-${idx}`} className="landing-book-row is-bid num">
                        <svg
                          className="landing-book-bar-svg"
                          viewBox="0 0 100 26"
                          preserveAspectRatio="none"
                          aria-hidden="true"
                        >
                          <rect
                            x={100 - row.fillPct}
                            y={2}
                            width={row.fillPct}
                            height={22}
                            rx={2}
                            className="landing-book-bar-rect is-bid"
                          />
                        </svg>
                        <span className="landing-book-px tone-zenith">{row.priceLabel}</span>
                        <span className="landing-book-sz">{row.sizeLabel}</span>
                        <span className="landing-book-tot">{row.totalLabel}</span>
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="landing-book-empty">Syncing orderbook bids…</div>
                )}
              </div>

              <div className="landing-world-foot">
                <Link
                  href={activePerpEntry.route}
                  className="btn btn-sm btn-noon"
                  onClick={() => activePerpMarket && onSelectMarket(activePerpMarket.marketId)}
                >
                  <span>{`Trade ${activePerpEntry.tab}`}</span>
                  <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
                </Link>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => onOpenCreateMarket("perps", "formula_perp")}
                >
                  <Plus size={14} strokeWidth={2} aria-hidden="true" />
                  <span>Launch Formula</span>
                </button>
              </div>
            </article>
          </div>
        </div>
      </section>

      {/* ACT III: Interactive Shared Margin Spread */}
      <section className="landing-section landing-section-ruled" aria-labelledby="landing-span-heading">
        <div className="landing-container landing-span-grid">
          <div className="landing-span-copy">
            <h2 id="landing-span-heading" className="landing-h2">
              Hedge once. Cut margin in half.
            </h2>
            <p className="landing-short-lede">
              Pair a perp trade with a prediction hedge in one click to use up to 50% less collateral.
            </p>

            <div className="landing-span-pills" role="group" aria-label="Simulate SOL perpetual position size">
              {SPAN_SIZE_PRESETS.map((size) => (
                <button
                  key={size}
                  type="button"
                  aria-pressed={spanLots === size}
                  className={`landing-size-pill num${spanLots === size ? " is-active" : ""}`}
                  onClick={() => setSpanLots(size)}
                >
                  {`${size} SOL`}
                </button>
              ))}
            </div>

            <div className="landing-span-actions">
              <Link href={`/perps/${defaultPerpSlug}`} className="btn btn-md btn-noon">
                <span>Try 1-Click Hedge</span>
                <ArrowRight size={15} strokeWidth={2} aria-hidden="true" />
              </Link>
              <Link href="/portfolio" className="btn btn-md landing-secondary-cta">
                <span>Open Portfolio</span>
              </Link>
            </div>
          </div>

          <div className="landing-blueprint-card">
            <div className="landing-blueprint-bar">
              <span className="cad-tag">
                {isXray ? "9-Node SPAN · 0x46 Atomic Pair" : isDesk ? "9-Node SPAN Offset" : "Live Risk Simulator"}
              </span>
              <div className="portfolio-shock-presets" role="group" aria-label="Simulate SOL price move">
                {([-1200, -600, 0, 600, 1200] as const).map((bps) => (
                  <button
                    key={bps}
                    type="button"
                    className={`portfolio-shock-pill num ${spanShockBps === bps ? "is-active" : ""}`}
                    onClick={() => setSpanShockBps(bps)}
                  >
                    {bps === 0 ? "Today" : `${bps > 0 ? "+" : "−"}${Math.abs(bps) / 100}%`}
                  </button>
                ))}
              </div>
              <span className="landing-blueprint-save tone-zenith num">
                {spanSavedUsd > 0 ? `Saves $${spanSavedUsd.toFixed(2)} (−${spanSavedPct}%)` : "Syncing spot"}
              </span>
            </div>
            <SpanStressCurveSvg
              nodes={spanShowcase.nodes}
              initialMarginMicro={spanShowcase.initReqMicro}
              maintMarginMicro={spanShowcase.maintReqMicro}
              crossMarginSavedMicro={spanShowcase.savedMicro}
              spotShockBps={spanShockBps}
              stressRadiusBps={1_200}
              height={244}
              groupLabel={`${spanShowcase.legALabel} + ${spanShowcase.legBLabel}`}
            />
          </div>
        </div>
      </section>

      {/* ACT III-B: Production Curated Studio-Artwork Yield & Fair-Genesis Showcase */}
      <section className="landing-section landing-section-ruled" aria-labelledby="landing-showcase-heading">
        <div className="landing-container">
          <div className="landing-section-head">
            <div>
              <h2 id="landing-showcase-heading" className="landing-h2">
                Structured yield, safety vaults &amp; fair-genesis launches.
              </h2>
            </div>
            <Link href="/structured" className="btn btn-sm btn-zenith landing-showcase-head-cta">
              <span>Explore Structured</span>
              <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            </Link>
          </div>

          <div className="landing-artwork-grid">
            {LANDING_CURATED_WORLDS.map((item) => (
              <Link key={item.id} href={item.href} className="landing-artwork-card">
                <div className="landing-artwork-top">
                  {item.assetPair ? (
                    <AssetPairBadge primary={item.assetPair[0]} secondary={item.assetPair[1]} size={52} />
                  ) : (
                    <MeridianProductMark variant={item.markVariant ?? "delta-neutral"} size={52} />
                  )}
                  <div className="landing-artwork-head">
                    <div className="landing-artwork-badges">
                      <span className="landing-kind-badge" data-kind={item.kind}>
                        <span className="landing-kind-dot" data-kind={item.kind} aria-hidden="true" />
                        <span>{item.badge}</span>
                      </span>
                      <span className="landing-artwork-status num">{item.statusLabel}</span>
                    </div>
                    <h3 className="landing-artwork-title">{item.title}</h3>
                    <p className="landing-artwork-sub">{item.subtitle}</p>
                  </div>
                </div>

                <div className="landing-artwork-stats num">
                  <div className="landing-artwork-stat">
                    <span className="landing-artwork-stat-k">{item.statAKey}</span>
                    <span className="landing-artwork-stat-v">{item.statAVal}</span>
                  </div>
                  <div className="landing-artwork-stat">
                    <span className="landing-artwork-stat-k">{item.statBKey}</span>
                    <span className="landing-artwork-stat-v">{item.statBVal}</span>
                  </div>
                </div>

                <div className="landing-artwork-foot">
                  <span className="landing-artwork-cta">
                    <span>{item.ctaLabel}</span>
                    <ArrowRight size={14} strokeWidth={1.85} aria-hidden="true" />
                  </span>
                </div>
              </Link>
            ))}
          </div>
        </div>
      </section>

      {/* ACT IV: Complete 8-Primitive Permissionless Launch Grid */}
      <section className="landing-section landing-section-ruled" aria-labelledby="landing-factory-heading">
        <div className="landing-container">
          <div className="landing-section-head">
            <div>
              <h2 id="landing-factory-heading" className="landing-h2">
                Launch any market, option, strategy, or token on Solana.
              </h2>
            </div>
            <Link href="/create" className="btn btn-sm btn-noon">
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>Open Create Studio</span>
            </Link>
          </div>

          <div className="landing-studio-grid landing-studio-grid-4">
            {launchPrimitives.map((card) => {
              const inner = (
                <>
                  <div className="landing-studio-tile-top">
                    <span className="landing-studio-world">
                      <span
                        className="landing-kind-dot"
                        data-kind={card.dotKind}
                        aria-hidden="true"
                      />
                      <span>{card.worldLabel}</span>
                    </span>
                    <span className="pillar-pill" data-pillar={card.pillar}>
                      {card.badge}
                    </span>
                  </div>
                  <div className="landing-studio-title">{card.title}</div>
                  <div className="landing-studio-example num">{card.example}</div>
                  <div className="landing-studio-foot">
                    <span className="landing-studio-sub">{card.copy}</span>
                    <ArrowRight size={15} strokeWidth={1.75} className="landing-studio-arrow" aria-hidden="true" />
                  </div>
                </>
              );
              if (card.href) {
                return (
                  <Link key={card.id} href={card.href} className="landing-studio-tile">
                    {inner}
                  </Link>
                );
              }
              return (
                <button
                  key={card.id}
                  type="button"
                  className="landing-studio-tile"
                  onClick={() =>
                    onOpenCreateMarket(card.createArgs?.[0] ?? "all", card.createArgs?.[1])
                  }
                >
                  {inner}
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {/* ACT V: Solvency Specimen Finale */}
      <section className="landing-finale-band" aria-labelledby="landing-spec-heading">
        <div className="landing-container landing-finale-grid">
          <div className="landing-finale-specimen">
            <HalftoneSolvencySpecimen
              checks={specimenChecks}
              selectedId={selectedProofId}
              onSelectCheck={setSelectedProofId}
              liveSlot={liveSlot}
              vaultDiffMicroUsdc={driftMicro}
              xrayMode={isXray}
              pending={!proofReport}
              size={220}
            />
            <div className="landing-finale-sector">
              <span className="label-meta">Selected check</span>
              <div className="landing-solvency-title">
                {activeProofCheck?.title ?? "Executable Program Verified"}
              </div>
              <div className="landing-solvency-status">
                <span
                  className={`dot ${activeProofCheck?.ok ? "dot-zenith" : "dot-warn"}`}
                  aria-hidden="true"
                />
                <span>{activeProofCheck?.detail ?? "Checking"}</span>
              </div>
            </div>
          </div>

          <div className="landing-finale-copy">
            <h2 id="landing-spec-heading" className="landing-h2">
              Verify every vault on Solana.
            </h2>

            <dl className="landing-spec-ledger">
              <div className="landing-spec-entry">
                <dt className="landing-ledger-dt">Solana program</dt>
                <dd>
                  <a
                    href={networkConfig.solscanProgramUrl ?? solscanAccountUrl(networkConfig.programId)}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="landing-spec-link mono"
                  >
                    <span>{truncatePk(networkConfig.programId)}</span>
                    <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                  </a>
                </dd>
              </div>

              <div className="landing-spec-entry">
                <dt className="landing-ledger-dt">{isXray ? "v0 Lookup Table" : "Fast execution"}</dt>
                <dd>
                  <a
                    href={
                      networkConfig.solscanAltUrl ??
                      solscanAccountUrl(networkConfig.lookupTableAddress ?? DEVNET_LOOKUP_TABLE_ADDRESS)
                    }
                    target="_blank"
                    rel="noopener noreferrer"
                    className="landing-spec-link"
                  >
                    <span>{isXray ? "Devnet ALT · Active" : "1-Click Multi-Leg · Live"}</span>
                    <ExternalLink size={12} strokeWidth={1.75} aria-hidden="true" />
                  </a>
                </dd>
              </div>

              <div className="landing-spec-entry">
                <dt className="landing-ledger-dt">Collateral</dt>
                <dd className="landing-spec-val num">
                  {`USDC · SOL · JitoSOL · ${driftMicro === 0n ? "100% Backed" : solvencyLabel}`}
                </dd>
              </div>

              <div className="landing-spec-entry">
                <dt className="landing-ledger-dt">Order book</dt>
                <dd className="landing-spec-val num">
                  {isXray ? "131 KiB Zero-Copy · 60 Opcodes" : isDesk ? "Hybrid CLOB + Binary Markets" : "100% On-Chain"}
                </dd>
              </div>
            </dl>

            <div className="landing-finale-actions">
              <Link href="/predict" className="btn btn-lg btn-noon">
                <span>Launch Predictions</span>
                <ArrowRight size={16} strokeWidth={2} aria-hidden="true" />
              </Link>
              <Link href={`/perps/${defaultPerpSlug}`} className="btn btn-lg landing-secondary-cta">
                <span>Open Perps Cockpit</span>
              </Link>
              <Link href="/proofs" className="landing-text-cta">
                <ShieldCheck size={15} strokeWidth={1.75} aria-hidden="true" />
                <span>{`Run ${proofsBadgeText} Proofs`}</span>
              </Link>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
};
