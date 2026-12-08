import React, { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowUpRight, Radio, Search, Sparkles } from "lucide-react";
import { PYTH_FEED_CATALOG } from "@meridian/sdk/codecs";
import { AssetPairBadge, toKnownTokenSlug, type KnownTokenSlug } from "../brand/AssetPairBadge";
import { sanitizeDirectoryIconUrl } from "../../utils/marketMedia";

export type DirectoryAssetCategory =
  | "all"
  | "solana"
  | "rwas"
  | "stocks"
  | "forex"
  | "commodities"
  | "events";

export type DirectoryLaunchIntent = "perp" | "predict" | "fair_genesis";

export interface LaunchDirectoryAsset {
  readonly id: string;
  readonly symbol: string;
  readonly name: string;
  readonly category: Exclude<DirectoryAssetCategory, "all">;
  readonly tokenIconKey?: KnownTokenSlug;
  readonly quoteIconKey?: KnownTokenSlug;
  /** Optional sanitized external HTTPS logo URL (primary) */
  readonly iconUrl?: string;
  /** Optional ordered fallback HTTPS logo URLs if primary returns 404 */
  readonly iconUrls?: readonly string[];
  /** Canonical registry origin badge */
  readonly directorySource: "Pyth Lazer" | "Curated";
  /** Trust / variant badge (e.g. "Feed 1314 · equity", "Tier 1 · Native") */
  readonly trustLabel?: string;
  readonly oracleSource:
    | "Pyth Lazer Crypto"
    | "Pyth Lazer Equity"
    | "Pyth Lazer FX"
    | "Pyth Lazer Metals"
    | "Pyth Lazer Rates"
    | "Verdict Outcome Panel"
    | "Fair-Genesis SPL";
  readonly pythCatalogFeedId?: number;
  readonly refPriceUsd: number;
  readonly priceLabel: string;
  readonly tagline: string;
  readonly suggestedQuestion: string;
  readonly sourceUrl: string;
  readonly supportsPerp: boolean;
  readonly supportsPredict: boolean;
  readonly supportsGenesis: boolean;
}

export const LAUNCH_ASSET_DIRECTORY: readonly LaunchDirectoryAsset[] = [
  // Solana Verified (Pyth Lazer Crypto Feeds)
  {
    id: "jup",
    symbol: "JUP",
    name: "Jupiter",
    category: "solana",
    tokenIconKey: "jup",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Feed 7 · Crypto",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 7,
    refPriceUsd: 0.26,
    priceLabel: "$0.26",
    tagline: "Solana routing & perpetuals aggregator · Pyth Lazer Feed 7",
    suggestedQuestion: "Will JUP finish above $0.35 by end of month?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "wif",
    symbol: "WIF",
    name: "dogwifhat",
    category: "solana",
    tokenIconKey: "wif",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Verified · High Organic",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 8,
    refPriceUsd: 0.42,
    priceLabel: "$0.42",
    tagline: "High-beta Solana meme liquidity leader · Pyth Lazer Feed 8",
    suggestedQuestion: "Will WIF close above $0.60 this week?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "bonk",
    symbol: "BONK",
    name: "Bonk",
    category: "solana",
    tokenIconKey: "bonk",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Verified · High Organic",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 11,
    refPriceUsd: 0.000018,
    priceLabel: "$0.000018",
    tagline: "Solana community token across DeFi & apps · Pyth Lazer Feed 11",
    suggestedQuestion: "Will BONK gain more than 25% over the next 7 days?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "pyth",
    symbol: "PYTH",
    name: "Pyth Network",
    category: "solana",
    tokenIconKey: "pyth",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · Native",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 3,
    refPriceUsd: 0.16,
    priceLabel: "$0.16",
    tagline: "Sub-second real-world oracle network · Pyth Lazer Feed 3",
    suggestedQuestion: "Will PYTH trade above $0.22 before next quarter?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "jto",
    symbol: "JTO",
    name: "Jito",
    category: "solana",
    tokenIconKey: "jto",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · Native",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 91,
    refPriceUsd: 1.84,
    priceLabel: "$1.84",
    tagline: "Solana MEV & liquid staking governance · Pyth Lazer Feed 91",
    suggestedQuestion: "Will JTO finish above $2.25 this month?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "ray",
    symbol: "RAY",
    name: "Raydium",
    category: "solana",
    tokenIconKey: "ray",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · Native",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 54,
    refPriceUsd: 2.14,
    priceLabel: "$2.14",
    tagline: "Solana AMM and token launch liquidity hub · Pyth Lazer Feed 54",
    suggestedQuestion: "Will RAY close above $2.75 by Friday?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "drift",
    symbol: "DRIFT",
    name: "Drift Protocol",
    category: "solana",
    tokenIconKey: "drift",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · Native",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 249,
    refPriceUsd: 0.64,
    priceLabel: "$0.64",
    tagline: "Solana perpetuals & borrow token · Pyth Lazer Feed 249",
    suggestedQuestion: "Will DRIFT exceed $0.85 within 30 days?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "pengu",
    symbol: "PENGU",
    name: "Pudgy Penguins",
    category: "solana",
    tokenIconKey: "pengu",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Verified · High Organic",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 97,
    refPriceUsd: 0.014,
    priceLabel: "$0.014",
    tagline: "Consumer brand token on Solana · Pyth Lazer Feed 97",
    suggestedQuestion: "Will PENGU reclaim $0.020 this month?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "hype",
    symbol: "HYPE",
    name: "Hyperliquid",
    category: "solana",
    tokenIconKey: "hype",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · Majors",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 15,
    refPriceUsd: 24.5,
    priceLabel: "$24.50",
    tagline: "Perp DEX ecosystem benchmark · Pyth Lazer Feed 15",
    suggestedQuestion: "Will HYPE trade above $30 before expiry?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },

  // RWAs & LSTs (Verified Pyth Lazer RWA & LST Feeds)
  {
    id: "ondo",
    symbol: "ONDO",
    name: "Ondo Finance",
    category: "rwas",
    tokenIconKey: "ondo",
    quoteIconKey: "usdc",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · RWA",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 201,
    refPriceUsd: 0.92,
    priceLabel: "$0.92",
    tagline: "Tokenized Treasuries & RWA leader · Pyth Lazer Feed 201",
    suggestedQuestion: "Will ONDO finish above $1.20 this quarter?",
    sourceUrl: "https://www.pyth.network/price-feeds",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "jitosol",
    symbol: "JitoSOL",
    name: "Jito Staked SOL",
    category: "rwas",
    tokenIconKey: "jitosol",
    quoteIconKey: "sol",
    directorySource: "Pyth Lazer",
    trustLabel: "Tier 1 · LST",
    oracleSource: "Pyth Lazer Crypto",
    pythCatalogFeedId: 6,
    refPriceUsd: 194.2,
    priceLabel: "$194.20",
    tagline: "MEV-boosted Solana liquid staking token (LST universe)",
    suggestedQuestion: "Will JitoSOL staking APY average above 8% this month?",
    sourceUrl: "https://www.jito.network/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "usdy",
    symbol: "USDY",
    name: "Ondo US Dollar Yield",
    category: "rwas",
    iconUrl: "https://icons.llamao.fi/icons/protocols/ondo-finance?w=64&h=64",
    directorySource: "Curated",
    trustLabel: "Treasury RWA",
    oracleSource: "Fair-Genesis SPL",
    refPriceUsd: 1.09,
    priceLabel: "$1.09",
    tagline: "Tokenized US Treasury yield note on Solana",
    suggestedQuestion: "Will Solana RWA TVL exceed $500M before Q4?",
    sourceUrl: "https://ondo.finance/",
    supportsPerp: false,
    supportsPredict: true,
    supportsGenesis: true,
  },

  // US Stocks / Equities (Verified Pyth Lazer Equity Feeds)
  {
    id: "nvda",
    symbol: "NVDA",
    name: "NVIDIA Corp.",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/NVDA?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Equity · Feed 1314",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1314,
    refPriceUsd: 138.4,
    priceLabel: "$138.40",
    tagline: "AI GPU leader · Pyth Lazer Feed 1314",
    suggestedQuestion: "Will NVDA close above $150.00 on Friday's NASDAQ close?",
    sourceUrl: "https://www.nasdaq.com/market-activity/stocks/nvda",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "tsla",
    symbol: "TSLA",
    name: "Tesla Inc.",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/TSLA?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Equity · Feed 1435",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1435,
    refPriceUsd: 264.2,
    priceLabel: "$264.20",
    tagline: "High-volatility US equity · Pyth Lazer Feed 1435",
    suggestedQuestion: "Will TSLA close above $280.00 after earnings?",
    sourceUrl: "https://www.nasdaq.com/market-activity/stocks/tsla",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "aapl",
    symbol: "AAPL",
    name: "Apple Inc.",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/AAPL?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Equity · Feed 922",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 922,
    refPriceUsd: 226.5,
    priceLabel: "$226.50",
    tagline: "Mega-cap US technology · Pyth Lazer Feed 922",
    suggestedQuestion: "Will AAPL close above $235.00 by month end?",
    sourceUrl: "https://www.nasdaq.com/market-activity/stocks/aapl",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "coin",
    symbol: "COIN",
    name: "Coinbase Global",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/COIN?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Equity · Feed 1042",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1042,
    refPriceUsd: 248.0,
    priceLabel: "$248.00",
    tagline: "Crypto equity proxy · Pyth Lazer Feed 1042",
    suggestedQuestion: "Will COIN outperform BTC this month?",
    sourceUrl: "https://www.nasdaq.com/market-activity/stocks/coin",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "mstr",
    symbol: "MSTR",
    name: "MicroStrategy",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/MSTR?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Equity · Feed 1294",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1294,
    refPriceUsd: 332.0,
    priceLabel: "$332.00",
    tagline: "BTC treasury equity · Pyth Lazer Feed 1294",
    suggestedQuestion: "Will MSTR finish above $360.00 this month?",
    sourceUrl: "https://www.nasdaq.com/market-activity/stocks/mstr",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "spy",
    symbol: "SPY",
    name: "S&P 500 ETF",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/SPY?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "ETF · Feed 1398",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1398,
    refPriceUsd: 594.0,
    priceLabel: "$594.00",
    tagline: "US broad equity index · Pyth Lazer Feed 1398",
    suggestedQuestion: "Will SPY set a new all-time high this month?",
    sourceUrl: "https://www.nyse.com/quote/ARCX:SPY",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "qqq",
    symbol: "QQQ",
    name: "Invesco QQQ Trust",
    category: "stocks",
    iconUrl: "https://assets.parqet.com/logos/symbol/QQQ?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "ETF · Feed 1363",
    oracleSource: "Pyth Lazer Equity",
    pythCatalogFeedId: 1363,
    refPriceUsd: 512.0,
    priceLabel: "$512.00",
    tagline: "Nasdaq-100 index ETF · Pyth Lazer Feed 1363",
    suggestedQuestion: "Will QQQ finish above $525.00 by Friday?",
    sourceUrl: "https://www.nasdaq.com/market-activity/etf/qqq",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },

  // Forex (FX) via Verified Pyth Lazer FX Feeds
  {
    id: "eurusd",
    symbol: "EUR/USD",
    name: "Euro / US Dollar",
    category: "forex",
    iconUrl: "https://flagcdn.com/w80/eu.png",
    directorySource: "Pyth Lazer",
    trustLabel: "FX · Tier 1",
    oracleSource: "Pyth Lazer FX",
    pythCatalogFeedId: 327,
    refPriceUsd: 1.084,
    priceLabel: "1.0840",
    tagline: "World's deepest FX pair · Pyth Lazer Feed 327",
    suggestedQuestion: "Will EUR/USD finish above 1.1000 after ECB?",
    sourceUrl: "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "usdjpy",
    symbol: "USD/JPY",
    name: "US Dollar / Yen",
    category: "forex",
    iconUrl: "https://flagcdn.com/w80/jp.png",
    directorySource: "Pyth Lazer",
    trustLabel: "FX · Tier 1",
    oracleSource: "Pyth Lazer FX",
    pythCatalogFeedId: 340,
    refPriceUsd: 151.4,
    priceLabel: "151.40",
    tagline: "Macro carry & BoJ bellwether · Pyth Lazer Feed 340",
    suggestedQuestion: "Will USD/JPY drop below 148.00 this month?",
    sourceUrl: "https://www.boj.or.jp/en/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "gbpusd",
    symbol: "GBP/USD",
    name: "British Pound / USD",
    category: "forex",
    iconUrl: "https://flagcdn.com/w80/gb.png",
    directorySource: "Pyth Lazer",
    trustLabel: "FX · Tier 1",
    oracleSource: "Pyth Lazer FX",
    pythCatalogFeedId: 333,
    refPriceUsd: 1.292,
    priceLabel: "1.2920",
    tagline: "G10 cable liquidity pair · Pyth Lazer Feed 333",
    suggestedQuestion: "Will GBP/USD close above 1.3100 by Friday?",
    sourceUrl: "https://www.bankofengland.co.uk/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "usdchf",
    symbol: "USD/CHF",
    name: "US Dollar / Swiss Franc",
    category: "forex",
    iconUrl: "https://flagcdn.com/w80/ch.png",
    directorySource: "Pyth Lazer",
    trustLabel: "FX · Tier 1",
    oracleSource: "Pyth Lazer FX",
    pythCatalogFeedId: 339,
    refPriceUsd: 0.884,
    priceLabel: "0.8840",
    tagline: "Safe-haven Swiss franc pair · Pyth Lazer Feed 339",
    suggestedQuestion: "Will USD/CHF trade below 0.8700 this month?",
    sourceUrl: "https://www.snb.ch/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },

  // Commodities via Verified Pyth Lazer Metals & Energy Feeds
  {
    id: "xauusd",
    symbol: "XAU/USD",
    name: "Gold Spot (oz)",
    category: "commodities",
    iconUrl: "https://assets.parqet.com/logos/symbol/GLD?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Metals · Feed 346",
    oracleSource: "Pyth Lazer Metals",
    pythCatalogFeedId: 346,
    refPriceUsd: 2945.0,
    priceLabel: "$2,945",
    tagline: "Safe-haven gold spot · Pyth Lazer Feed 346",
    suggestedQuestion: "Will Gold (XAU/USD) break $3,100/oz this quarter?",
    sourceUrl: "https://www.lbma.org.uk/prices-and-data",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "xagusd",
    symbol: "XAG/USD",
    name: "Silver Spot (oz)",
    category: "commodities",
    iconUrl: "https://assets.parqet.com/logos/symbol/SLV?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Metals · Feed 345",
    oracleSource: "Pyth Lazer Metals",
    pythCatalogFeedId: 345,
    refPriceUsd: 33.2,
    priceLabel: "$33.20",
    tagline: "High-beta precious metal · Pyth Lazer Feed 345",
    suggestedQuestion: "Will Silver (XAG/USD) finish above $36.00?",
    sourceUrl: "https://www.lbma.org.uk/prices-and-data",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },
  {
    id: "wti",
    symbol: "WTI/USD",
    name: "WTI Crude Oil",
    category: "commodities",
    iconUrl: "https://assets.parqet.com/logos/symbol/USO?format=png",
    directorySource: "Pyth Lazer",
    trustLabel: "Energy · Feed 657",
    oracleSource: "Pyth Lazer Metals",
    pythCatalogFeedId: 657,
    refPriceUsd: 71.4,
    priceLabel: "$71.40",
    tagline: "WTI light sweet crude · Pyth Lazer Feed 657",
    suggestedQuestion: "Will WTI Crude settle above $78/bbl this month?",
    sourceUrl: "https://www.eia.gov/petroleum/",
    supportsPerp: true,
    supportsPredict: true,
    supportsGenesis: true,
  },

  // High-Signal Macro & Events
  {
    id: "fomc-cut",
    symbol: "FOMC",
    name: "Federal Reserve Rate Decision",
    category: "events",
    directorySource: "Curated",
    trustLabel: "Outcome Panel",
    oracleSource: "Verdict Outcome Panel",
    refPriceUsd: 1,
    priceLabel: "Macro Event",
    tagline: "Multi-outcome rate cut brackets (0 / 25 / 50 bps)",
    suggestedQuestion: "Will the Federal Reserve cut rates by 25 bps or more at the next FOMC meeting?",
    sourceUrl: "https://www.federalreserve.gov/monetarypolicy/fomccalendars.htm",
    supportsPerp: false,
    supportsPredict: true,
    supportsGenesis: false,
  },
  {
    id: "sol-firedancer",
    symbol: "SOL-TPS",
    name: "Solana Firedancer Mainnet Milestone",
    category: "events",
    directorySource: "Curated",
    trustLabel: "Outcome Panel",
    oracleSource: "Verdict Outcome Panel",
    refPriceUsd: 1,
    priceLabel: "Crypto Event",
    tagline: "Ecosystem upgrade & validator adoption market",
    suggestedQuestion: "Will Firedancer exceed 25% Solana mainnet stake share before Q4?",
    sourceUrl: "https://solanabeach.io/",
    supportsPerp: false,
    supportsPredict: true,
    supportsGenesis: false,
  },
  {
    id: "us-cpi",
    symbol: "US-CPI",
    name: "US Core CPI YoY Release",
    category: "events",
    directorySource: "Curated",
    trustLabel: "Outcome Panel",
    oracleSource: "Verdict Outcome Panel",
    refPriceUsd: 1,
    priceLabel: "Macro Event",
    tagline: "Monthly BLS inflation surprise market",
    suggestedQuestion: "Will next month's US Core CPI print come in below 2.9% YoY?",
    sourceUrl: "https://www.bls.gov/cpi/",
    supportsPerp: false,
    supportsPredict: true,
    supportsGenesis: false,
  },
];

interface PythLazerApiItem {
  readonly feedId?: number;
  readonly pyth_lazer_id?: number;
  readonly symbol?: string;
  readonly baseAsset?: string;
  readonly name?: string;
  readonly assetType?: string;
  readonly asset_type?: string;
  readonly description?: string;
  readonly state?: string;
  readonly priceUsd?: number | null;
  readonly priceKind?: "usd" | "fx" | "yield";
}

function formatDirectoryPrice(
  px: number,
  cat: LaunchDirectoryAsset["category"],
  priceKind?: "usd" | "fx" | "yield"
): string {
  if (!Number.isFinite(px) || px <= 0) return "Live Oracle";
  if (priceKind === "yield") return `${px.toFixed(2)}%`;
  if (priceKind === "fx" || cat === "forex") return px >= 50 ? px.toFixed(2) : px.toFixed(4);
  if (px >= 1000) return `$${px.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
  if (px >= 1) return `$${px.toFixed(2)}`;
  if (px >= 0.01) return `$${px.toFixed(4)}`;
  return `$${px.toPrecision(3)}`;
}

const PROTOCOL_ICON_SLUGS: Readonly<Record<string, string>> = {
  ONDO: "ondo-finance",
  USDY: "ondo-finance",
  OUSG: "ondo-finance",
  MSOL: "marinade-finance",
  STETH: "lido",
  WSTETH: "lido",
  USDE: "ethena",
  SUSDE: "ethena",
  JITOSOL: "jito",
  USTB: "superstate",
  USCC: "superstate",
  PAXG: "paxos",
  RETH: "rocket-pool",
  INF: "sanctum",
  XAUT: "tether",
  CBETH: "coinbase-wrapped-staked-eth",
  WBETH: "binance-staked-eth",
  WEETH: "ether.fi",
  EZETH: "renzo",
  RSETH: "kelp-dao",
  PUFETH: "puffer-finance",
  SDAI: "makerdao",
  USDS: "sky",
  SUSDS: "sky",
  FRXETH: "frax-ether",
  SFRXETH: "frax-ether",
  BSOL: "blazestake",
  JUPSOL: "jupiter-staked-sol",
  DSOL: "drift-staked-sol",
  HSOL: "helius-staked-sol",
  BNSOL: "binance-staked-sol",
  PYUSD: "paypal-usd",
  FDUSD: "first-digital-usd",
  BUIDL: "blackrock-buidl",
  BENJI: "franklin-templeton",
};

const CURRENCY_FLAG_CODES: Readonly<Record<string, string>> = {
  USD: "us", EUR: "eu", GBP: "gb", JPY: "jp", CHF: "ch", AUD: "au", CAD: "ca", NZD: "nz",
  MXN: "mx", BRL: "br", KRW: "kr", SGD: "sg", HKD: "hk", SEK: "se", NOK: "no", INR: "in",
  CNY: "cn", CNH: "cn", ZAR: "za", TRY: "tr", PLN: "pl", CLP: "cl", COP: "co", IDR: "id",
  PHP: "ph", THB: "th", MYR: "my", TWD: "tw", VND: "vn", ARS: "ar", PEN: "pe", UYU: "uy",
  CZK: "cz", HUF: "hu", DKK: "dk", ILS: "il", SAR: "sa", AED: "ae", QAR: "qa", KWD: "kw",
  NGN: "ng", EGP: "eg", KES: "ke", GHS: "gh", PKR: "pk", BDT: "bd", LKR: "lk", RUB: "ru",
  UAH: "ua", RON: "ro", BGN: "bg", ISK: "is", RSD: "rs", GEL: "ge", KZT: "kz", MAD: "ma",
  TND: "tn", BHD: "bh", OMR: "om", JOD: "jo", CRC: "cr", DOP: "do", GTQ: "gt", HNL: "hn",
  PYG: "py", BOB: "bo", AMD: "am", AZN: "az", BYN: "by", UZS: "uz", MNT: "mn", KHR: "kh",
  LAK: "la", MMK: "mm", MOP: "mo", BND: "bn", FJD: "fj", AFN: "af", ALL: "al", AOA: "ao",
  AWG: "aw", BAM: "ba", BBD: "bb", BIF: "bi", BMD: "bm", BSD: "bs", BTN: "bt", BWP: "bw",
  BZD: "bz", CDF: "cd", CUP: "cu", CVE: "cv", DJF: "dj", DZD: "dz", ERN: "er", ETB: "et",
  FKP: "fk", GIP: "gi", GMD: "gm", GNF: "gn", GYD: "gy", HTG: "ht", IQD: "iq", IRR: "ir",
  JMD: "jm", KGS: "kg", KMF: "km", KPW: "kp", KYD: "ky", LBP: "lb", LRD: "lr", LSL: "ls",
  LYD: "ly", MDL: "md", MGA: "mg", MKD: "mk", MRU: "mr", MUR: "mu", MVR: "mv", MWK: "mw",
  MZN: "mz", NAD: "na", NIO: "ni", NPR: "np", PAB: "pa", PGK: "pg", RWF: "rw", SBD: "sb",
  SCR: "sc", SDG: "sd", SHP: "sh", SLE: "sl", SLL: "sl", SOS: "so", SRD: "sr", SSP: "ss",
  STN: "st", SYP: "sy", SZL: "sz", TJS: "tj", TMT: "tm", TOP: "to", TTD: "tt", TZS: "tz",
  UGX: "ug", VES: "ve", VUV: "vu", WST: "ws", XAF: "cm", XCD: "ag", XOF: "sn", XPF: "pf",
  YER: "ye", ZMW: "zm", ZWL: "zw",
};

const COMMODITY_KEYWORD_ETFS: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["GOLD", ["GLD", "IAU"]],
  ["XAU", ["GLD", "IAU"]],
  ["SILVER", ["SLV", "SIVR"]],
  ["XAG", ["SLV", "SIVR"]],
  ["BRENT", ["BNO", "USO"]],
  ["UKOIL", ["BNO", "USO"]],
  ["WTI", ["USO", "USL"]],
  ["USOIL", ["USO", "USL"]],
  ["NATGAS", ["BOIL", "EQT"]],
  ["GASOLINE", ["UGA", "XLE"]],
  ["RBOB", ["UGA", "XLE"]],
  ["HEATING", ["UGA", "XLE"]],
  ["GAS", ["BOIL", "EQT"]],
  ["COPPER", ["CPER", "COPX"]],
  ["XCU", ["CPER", "COPX"]],
  ["PLATINUM", ["PPLT"]],
  ["XPT", ["PPLT"]],
  ["PALLADIUM", ["PALL"]],
  ["XPD", ["PALL"]],
  ["CORN", ["CORN", "DBA"]],
  ["WHEAT", ["WEAT", "DBA"]],
  ["SOY", ["SOYB", "DBA"]],
  ["SUGAR", ["CANE", "DBA"]],
  ["COFFEE", ["DBA"]],
  ["COCOA", ["DBA"]],
  ["COTTON", ["DBA"]],
  ["CATTLE", ["DBA"]],
  ["HOG", ["DBA"]],
  ["LUMBER", ["DBC"]],
  ["OAT", ["DBA"]],
  ["ORANGE", ["DBA"]],
];

function resolveDirectoryAssetLogoUrls(
  base: string,
  assetType: string,
  tokenIconKey: KnownTokenSlug | undefined
): readonly string[] {
  if (tokenIconKey) return []; // Prefer instant bundled local MIT SVG via AssetPairBadge
  const primaryToken = base.split("/")[0]!.replace(/[^A-Z0-9]/g, "").toUpperCase();
  if (!primaryToken) return [];

  const urls: string[] = [];
  const push = (raw: string) => {
    const safe = sanitizeDirectoryIconUrl(raw);
    if (safe && !urls.includes(safe)) urls.push(safe);
  };

  const llamaSlug = PROTOCOL_ICON_SLUGS[primaryToken];
  if (llamaSlug) {
    push(`https://icons.llamao.fi/icons/protocols/${llamaSlug}?w=64&h=64`);
  }

  if (assetType === "interest-rate" || assetType === "macro") {
    const prefixMap: ReadonlyArray<readonly [string, string]> = [
      ["US", "us"], ["EU", "eu"], ["DE", "de"], ["FR", "fr"], ["IT", "it"], ["ES", "es"],
      ["GB", "gb"], ["UK", "gb"], ["JP", "jp"], ["CN", "cn"], ["CA", "ca"], ["AU", "au"],
      ["CH", "ch"], ["KR", "kr"], ["IN", "in"], ["BR", "br"], ["MX", "mx"], ["SG", "sg"],
    ];
    const hit = prefixMap.find(([p]) => primaryToken.startsWith(p));
    if (hit) push(`https://flagcdn.com/w80/${hit[1]}.png`);
  }

  if (assetType === "fx") {
    const parts = base.toUpperCase().split("/");
    const ccy = parts[0] === "USD" && parts[1] ? parts[1] : parts[0];
    const flag = ccy ? CURRENCY_FLAG_CODES[ccy.slice(0, 3)] : undefined;
    if (flag) push(`https://flagcdn.com/w80/${flag}.png`);
  }

  if (assetType === "commodity" || assetType === "metal") {
    const matched = COMMODITY_KEYWORD_ETFS.find(([kw]) => primaryToken.includes(kw));
    const etfs = matched ? matched[1] : ["DBC"];
    for (const etf of etfs) {
      push(`https://assets.parqet.com/logos/symbol/${etf}?format=png`);
    }
    return urls;
  }

  if (assetType === "equity") {
    const cleanTicker = base
      .split("/")[0]!
      .split(".")[0]!
      .replace(/[^A-Z0-9-]/gi, "")
      .toUpperCase();
    if (/^[A-Z]{1,6}$/.test(cleanTicker)) {
      push(`https://images.financialmodelingprep.com/symbol/${cleanTicker}.png`);
      push(`https://assets.parqet.com/logos/symbol/${cleanTicker}?format=png`);
    }
    return urls;
  }

  if (assetType === "crypto" || assetType === "crypto-redemption-rate" || assetType === "nav" || assetType === "funding-rate" || assetType === "crypto-index") {
    if (/^[A-Z0-9]{2,10}$/.test(primaryToken)) {
      push(`https://icon.gateimg.com/images/coin_icon/64/${primaryToken.toLowerCase()}.png`);
      push(`https://assets.coincap.io/assets/icons/${primaryToken.toLowerCase()}@2x.png`);
      // Tokenized xStock / equity tickers on crypto feeds (e.g. AMZNX, NVDAX, TSLAX, SPYX)
      if (primaryToken.length >= 3 && primaryToken.length <= 6 && primaryToken.endsWith("X")) {
        const underlying = primaryToken.slice(0, -1);
        push(`https://assets.parqet.com/logos/symbol/${underlying}?format=png`);
      }
    }
  }
  return urls;
}

function mapPythAssetTypeToCategory(assetType: string): LaunchDirectoryAsset["category"] {
  const t = assetType.toLowerCase();
  if (t === "equity") return "stocks";
  if (t === "fx") return "forex";
  if (t === "commodity" || t === "metal") return "commodities";
  if (t === "crypto-redemption-rate" || t === "interest-rate" || t === "nav" || t === "macro") {
    return "rwas";
  }
  return "solana";
}

function mapPythAssetTypeToOracle(assetType: string): LaunchDirectoryAsset["oracleSource"] {
  const t = assetType.toLowerCase();
  if (t === "equity") return "Pyth Lazer Equity";
  if (t === "fx") return "Pyth Lazer FX";
  if (t === "commodity" || t === "metal") return "Pyth Lazer Metals";
  if (t === "interest-rate" || t === "funding-rate" || t === "crypto-redemption-rate") {
    return "Pyth Lazer Rates";
  }
  return "Pyth Lazer Crypto";
}

const CATEGORY_TO_PYTH_ASSET_TYPE: Partial<Record<DirectoryAssetCategory, string>> = {
  stocks: "equity",
  forex: "fx",
  commodities: "commodities",
  solana: "crypto",
  rwas: "rwas",
};

let browserPythCatalogCache: readonly PythLazerApiItem[] | null = null;

function mapPythApiItemsToDirectoryAssets(rawItems: readonly PythLazerApiItem[]): LaunchDirectoryAsset[] {
  return rawItems
    .map((item, idx): LaunchDirectoryAsset | null => {
      const feedId = Number(item.feedId ?? item.pyth_lazer_id);
      if (!Number.isInteger(feedId) || feedId <= 0 || feedId > 65535) return null;
      const rawSym = String(item.symbol ?? item.name ?? `FEED${feedId}`);
      const rawName = String(item.name ?? rawSym);
      const base = String(item.baseAsset ?? rawName)
        .replace(/\/USD$/i, "")
        .replace(/^[A-Za-z]+\./, "")
        .toUpperCase()
        .slice(0, 12);
      const aType = String(item.assetType ?? item.asset_type ?? "crypto").toLowerCase();
      const cat = mapPythAssetTypeToCategory(aType);
      const catalogHit = PYTH_FEED_CATALOG.find((c) => c.feedId === feedId);
      const livePx =
        typeof item.priceUsd === "number" && Number.isFinite(item.priceUsd) && item.priceUsd > 0
          ? item.priceUsd
          : null;
      const refPx = livePx ?? catalogHit?.fallbackSpotUsd ?? (aType === "fx" ? 1.1 : aType === "equity" ? 150 : 25);
      const knownSlug = toKnownTokenSlug(base.split("/")[0]!);
      const resolvedLogos = resolveDirectoryAssetLogoUrls(base, aType, knownSlug);
      return {
        id: `pyth-live-${feedId}-${idx}`,
        symbol: base || `FEED${feedId}`,
        name: String(item.description || rawName).slice(0, 48),
        category: cat,
        tokenIconKey: knownSlug,
        quoteIconKey: cat === "solana" ? "usdc" : undefined,
        iconUrl: resolvedLogos[0],
        iconUrls: resolvedLogos,
        directorySource: "Pyth Lazer",
        trustLabel: `Feed ${feedId} · ${aType.replace(/-/g, " ")}`,
        oracleSource: mapPythAssetTypeToOracle(aType),
        pythCatalogFeedId: feedId,
        refPriceUsd: refPx,
        priceLabel:
          livePx !== null
            ? formatDirectoryPrice(livePx, cat, item.priceKind)
            : catalogHit
              ? formatDirectoryPrice(catalogHit.fallbackSpotUsd, cat, item.priceKind)
              : "Live Oracle",
        tagline: `Verified Pyth Lazer signed feed (${rawSym}) · Instant on-chain oracle`,
        suggestedQuestion: `Will ${base} finish above $${(refPx * 1.1).toFixed(refPx >= 10 ? 0 : 2)} by expiry?`,
        sourceUrl: "https://www.pyth.network/price-feeds",
        supportsPerp: feedId !== 6,
        supportsPredict: true,
        supportsGenesis: true,
      };
    })
    .filter((x): x is LaunchDirectoryAsset => Boolean(x));
}

const CATEGORY_TABS: ReadonlyArray<{ id: DirectoryAssetCategory; label: string }> = [
  { id: "all", label: "All Ideas" },
  { id: "solana", label: "Solana" },
  { id: "stocks", label: "Stocks & ETFs" },
  { id: "rwas", label: "RWAs & LSTs" },
  { id: "forex", label: "Forex (FX)" },
  { id: "commodities", label: "Metals & Oil" },
  { id: "events", label: "Macro Events" },
];

export interface LaunchAssetDirectoryProps {
  selectedAssetId?: string | null;
  gatewayUrl?: string;
  onSelectAsset: (asset: LaunchDirectoryAsset, intent: DirectoryLaunchIntent) => void;
}

function categoryPillLabel(cat: LaunchDirectoryAsset["category"]): string {
  switch (cat) {
    case "solana":
      return "Solana";
    case "rwas":
      return "RWA / LST";
    case "stocks":
      return "Equity";
    case "forex":
      return "FX";
    case "commodities":
      return "Commodity";
    case "events":
      return "Event";
  }
}

function monogramText(symbol: string): string {
  if (symbol === "USD/JPY") return "JPY";
  if (symbol === "USD/CHF") return "CHF";
  return symbol.split("/")[0].slice(0, 4);
}

export const LaunchAssetDirectory: React.FC<LaunchAssetDirectoryProps> = ({
  selectedAssetId,
  gatewayUrl,
  onSelectAsset,
}) => {
  const [category, setCategory] = useState<DirectoryAssetCategory>("all");
  const [query, setQuery] = useState<string>("");
  const [liveTokens, setLiveTokens] = useState<LaunchDirectoryAsset[]>([]);
  const [pythTotalFeeds, setPythTotalFeeds] = useState<number>(3287);
  const [pythMatchedCount, setPythMatchedCount] = useState<number>(0);
  const [pythCountsByType, setPythCountsByType] = useState<Record<string, number>>({});
  const [pythLimit, setPythLimit] = useState<number>(18);
  const [searchingProvider, setSearchingProvider] = useState<"pyth_lazer" | null>(null);
  const [providerNotice, setProviderNotice] = useState<string | null>(null);
  const [iconAttemptById, setIconAttemptById] = useState<Readonly<Record<string, number>>>({});
  const [loadedIconUrls, setLoadedIconUrls] = useState<ReadonlySet<string>>(() => new Set());

  const apiBase = (gatewayUrl ?? "").replace(/\/+$/, "");

  const fetchPythLazerFeeds = useCallback(
    async (opts: { q: string; cat: DirectoryAssetCategory; limit: number; silent?: boolean }) => {
      if (opts.cat === "events" && !opts.q.trim()) {
        setLiveTokens([]);
        setPythMatchedCount(0);
        return;
      }
      if (!opts.silent) setSearchingProvider("pyth_lazer");
      const trimmed = opts.q.trim();
      const assetTypeParam = trimmed.length > 0 ? "all" : CATEGORY_TO_PYTH_ASSET_TYPE[opts.cat] ?? "all";
      try {
        const controller = new AbortController();
        const timer = window.setTimeout(() => controller.abort(), 10_000);
        let rawItems: PythLazerApiItem[] = [];
        let totalCount = 3287;
        let matchedCount = 0;
        let counts: Record<string, number> = {};
        const endpoint = apiBase
          ? `${apiBase}/api/directory/pyth-lazer?q=${encodeURIComponent(trimmed)}&asset_type=${encodeURIComponent(assetTypeParam)}&limit=${opts.limit}`
          : `/api/directory/pyth-lazer?q=${encodeURIComponent(trimmed)}&asset_type=${encodeURIComponent(assetTypeParam)}&limit=${opts.limit}`;
        try {
          const res = await fetch(endpoint, { signal: controller.signal });
          if (res.ok) {
            const json = (await res.json()) as {
              ok?: boolean;
              totalCount?: number;
              matchedCount?: number;
              countsByType?: Record<string, number>;
              items?: PythLazerApiItem[];
            };
            if (json.ok && Array.isArray(json.items)) {
              rawItems = json.items;
              if (typeof json.totalCount === "number" && json.totalCount > 0) totalCount = json.totalCount;
              if (typeof json.matchedCount === "number") matchedCount = json.matchedCount;
              if (json.countsByType) counts = json.countsByType;
            }
          }
        } catch {
          // Fall through to direct Pyth Lazer public catalog
        }

        if (rawItems.length === 0) {
          let allRaw = browserPythCatalogCache;
          if (!allRaw) {
            const directRes = await fetch("https://history.pyth-lazer.dourolabs.app/history/v1/symbols", {
              signal: controller.signal,
            });
            if (directRes.ok) {
              const parsed = (await directRes.json()) as PythLazerApiItem[];
              if (Array.isArray(parsed)) {
                browserPythCatalogCache = parsed;
                allRaw = parsed;
              }
            }
          }
          if (allRaw) {
            const qLower = trimmed.toLowerCase();
            const activeRows = allRaw.filter((r) => {
              const id = Number(r.pyth_lazer_id ?? r.feedId);
              if (!Number.isInteger(id) || id <= 0 || id > 65535) return false;
              const st = (r.state ?? "stable").toLowerCase();
              return st !== "deprecated" && st !== "inactive";
            });
            totalCount = activeRows.length;
            const typeCounts: Record<string, number> = {};
            for (const r of activeRows) {
              const t = (r.asset_type ?? r.assetType ?? "crypto").toLowerCase();
              typeCounts[t] = (typeCounts[t] ?? 0) + 1;
            }
            counts = typeCounts;
            const filteredRows = activeRows.filter((r) => {
              const t = (r.asset_type ?? r.assetType ?? "crypto").toLowerCase();
              if (assetTypeParam === "commodities") {
                if (t !== "commodity" && t !== "metal") return false;
              } else if (assetTypeParam === "rwas") {
                if (t !== "crypto-redemption-rate" && t !== "interest-rate" && t !== "nav" && t !== "macro") return false;
              } else if (assetTypeParam === "crypto") {
                if (t !== "crypto" && t !== "crypto-index" && t !== "funding-rate") return false;
              } else if (assetTypeParam !== "all" && t !== assetTypeParam) {
                return false;
              }
              if (!qLower) return true;
              const hay = `${r.name ?? ""} ${r.symbol ?? ""} ${r.description ?? ""} ${r.pyth_lazer_id ?? ""}`.toLowerCase();
              return hay.includes(qLower);
            });
            filteredRows.sort((a, b) => {
              const aName = (a.name ?? "").toLowerCase();
              const bName = (b.name ?? "").toLowerCase();
              const aExact = aName === qLower ? 0 : aName.startsWith(qLower) ? 1 : 2;
              const bExact = bName === qLower ? 0 : bName.startsWith(qLower) ? 1 : 2;
              return aExact - bExact;
            });
            matchedCount = filteredRows.length;
            rawItems = filteredRows.slice(0, opts.limit);
          }
        }
        window.clearTimeout(timer);
        setPythTotalFeeds(totalCount);
        setPythMatchedCount(matchedCount || rawItems.length);
        if (Object.keys(counts).length > 0) setPythCountsByType(counts);

        const mapped = mapPythApiItemsToDirectoryAssets(rawItems);
        setLiveTokens(mapped);
        if (trimmed && mapped.length === 0) {
          setProviderNotice(`No Pyth Lazer feeds matched "${trimmed}" — try AMZN, META, PLTR, JPY, or BRENT.`);
        } else if (mapped.length > 0) {
          setProviderNotice(
            trimmed
              ? `Found ${(matchedCount || mapped.length).toLocaleString("en-US")} matching Pyth Lazer feeds out of ${totalCount.toLocaleString("en-US")} active on-chain symbols.`
              : `Live Pyth Lazer directory connected · ${totalCount.toLocaleString("en-US")} active signed feeds ready to launch.`
          );
        }
      } catch {
        if (!opts.silent) {
          setProviderNotice("Showing verified local directory (Pyth Lazer live catalog offline).");
        }
      } finally {
        if (!opts.silent) setSearchingProvider(null);
      }
    },
    [apiBase]
  );

  // Auto-load live Pyth Lazer catalog on mount, category change, and debounced search typing!
  useEffect(() => {
    if (typeof window === "undefined") return;
    const delayMs = query.trim().length > 0 ? 220 : 0;
    const handle = window.setTimeout(() => {
      void fetchPythLazerFeeds({
        q: query,
        cat: category,
        limit: pythLimit,
        silent: query.trim().length === 0 && category === "all",
      });
    }, delayMs);
    return () => window.clearTimeout(handle);
  }, [query, category, pythLimit, fetchPythLazerFeeds]);

  const handleSearchPythLazer = async () => {
    setProviderNotice(null);
    await fetchPythLazerFeeds({ q: query, cat: category, limit: pythLimit, silent: false });
  };

  const combinedAssets = useMemo(() => {
    const q = query.trim().toLowerCase();
    const isSearching = q.length > 0;
    const curatedFiltered = LAUNCH_ASSET_DIRECTORY.filter((item) => {
      if (!isSearching && category !== "all" && item.category !== category) return false;
      if (isSearching) {
        return `${item.symbol} ${item.name} ${item.tagline} ${item.oracleSource} ${item.directorySource}`
          .toLowerCase()
          .includes(q);
      }
      return true;
    });
    const seenFeeds = new Set(
      curatedFiltered
        .map((c) => c.pythCatalogFeedId)
        .filter((id): id is number => typeof id === "number")
    );
    const dedupedLive = liveTokens.filter((item) => {
      if (item.pythCatalogFeedId && seenFeeds.has(item.pythCatalogFeedId)) return false;
      if (!isSearching && category !== "all" && item.category !== category) return false;
      return true;
    });

    if (isSearching) {
      return [...curatedFiltered, ...dedupedLive];
    }
    if (category === "all") {
      const featuredIds = ["jup", "jitosol", "ondo", "nvda", "tsla", "eurusd", "usdjpy", "xauusd", "fomc-cut"];
      const byId = new Map(curatedFiltered.map((item) => [item.id, item]));
      const featured = featuredIds
        .map((id) => byId.get(id))
        .filter((item): item is LaunchDirectoryAsset => Boolean(item));
      return [...featured, ...dedupedLive];
    }
    return [...curatedFiltered, ...dedupedLive];
  }, [category, query, liveTokens]);

  const tabCountLabel = (tabId: DirectoryAssetCategory): string | null => {
    if (Object.keys(pythCountsByType).length === 0) return null;
    if (tabId === "all") return pythTotalFeeds.toLocaleString("en-US");
    if (tabId === "stocks") return (pythCountsByType.equity ?? 0).toLocaleString("en-US");
    if (tabId === "solana") {
      const n = (pythCountsByType.crypto ?? 0) + (pythCountsByType["crypto-index"] ?? 0) + (pythCountsByType["funding-rate"] ?? 0);
      return n > 0 ? n.toLocaleString("en-US") : null;
    }
    if (tabId === "forex") return (pythCountsByType.fx ?? 0).toLocaleString("en-US");
    if (tabId === "commodities") {
      const n = (pythCountsByType.commodity ?? 0) + (pythCountsByType.metal ?? 0);
      return n > 0 ? n.toLocaleString("en-US") : null;
    }
    if (tabId === "rwas") {
      const n = (pythCountsByType["crypto-redemption-rate"] ?? 0) + (pythCountsByType["interest-rate"] ?? 0) + (pythCountsByType.nav ?? 0);
      return n > 0 ? n.toLocaleString("en-US") : null;
    }
    return null;
  };

  return (
    <section className="create-dir-panel" aria-label="Launch Asset Directory">
      <div className="create-dir-head">
        <div className="create-dir-title-stack">
          <div className="create-dir-title-row">
            <Sparkles size={16} strokeWidth={1.75} aria-hidden="true" />
            <h2 className="create-dir-title">What Can You Launch?</h2>
          </div>
          <p className="label-meta">
            {`Search all ${pythTotalFeeds.toLocaleString("en-US")} live Pyth Lazer signed feeds across equities, ETFs, crypto, FX, metals, energy, and sovereign rates.`}
          </p>
        </div>

        <div className="create-dir-search-row">
          <div className="input-box create-dir-search-box">
            <Search size={14} strokeWidth={1.75} aria-hidden="true" />
            <input
              type="search"
              aria-label="Search all assets: stocks, ETFs, crypto, RWAs, forex, or commodities"
              placeholder="Search all 3,285+ assets: AMZN, META, JUP, EUR/USD, Gold..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSearchPythLazer();
                }
              }}
            />
          </div>
          <button
            type="button"
            className="btn btn-sm create-dir-pyth-btn"
            disabled={searchingProvider !== null}
            onClick={() => void handleSearchPythLazer()}
          >
            <Radio size={13} aria-hidden="true" />
            <span>
              {searchingProvider === "pyth_lazer"
                ? "Loading..."
                : `Pyth ${pythTotalFeeds.toLocaleString("en-US")}`}
            </span>
          </button>
        </div>
      </div>

      <div className="create-dir-tabs" role="tablist" aria-label="Asset directory categories">
        {CATEGORY_TABS.map((tab) => {
          const liveCount = tabCountLabel(tab.id);
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={category === tab.id}
              className={`create-dir-tab${category === tab.id ? " is-active" : ""}`}
              onClick={() => {
                setCategory(tab.id);
                setPythLimit(18);
              }}
            >
              <span>{tab.label}</span>
              {liveCount && <span className="create-dir-tab-count num">{liveCount}</span>}
            </button>
          );
        })}
      </div>

      {providerNotice && <div className="label-meta">{providerNotice}</div>}

      <div className="create-dir-grid">
        {combinedAssets.slice(0, Math.max(12, pythLimit)).map((asset) => {
          const isPicked = selectedAssetId === asset.id;
          const candidateUrls =
            asset.iconUrls && asset.iconUrls.length > 0
              ? asset.iconUrls
              : asset.iconUrl
                ? [asset.iconUrl]
                : [];
          const attemptIdx = iconAttemptById[asset.id] ?? 0;
          const activeLogoUrl = candidateUrls[attemptIdx];
          const showRemoteLogo = Boolean(activeLogoUrl);
          return (
            <article
              key={asset.id}
              className={`create-dir-card${isPicked ? " is-selected" : ""}`}
            >
              <div className="create-dir-card-top">
                <div className="create-dir-asset-id">
                  {showRemoteLogo && activeLogoUrl ? (
                    <span className="create-dir-logo-stack">
                      {asset.tokenIconKey ? (
                        <AssetPairBadge
                          primary={asset.tokenIconKey}
                          secondary={asset.quoteIconKey}
                          size={40}
                        />
                      ) : (
                        <span className="create-dir-monogram" data-cat={asset.category} aria-hidden="true">
                          {monogramText(asset.symbol)}
                        </span>
                      )}
                      <span
                        className={`create-dir-remote-overlay${loadedIconUrls.has(activeLogoUrl) ? " is-loaded" : ""}`}
                      >
                        <img
                          key={activeLogoUrl}
                          src={activeLogoUrl}
                          alt=""
                          width={26}
                          height={26}
                          decoding="async"
                          referrerPolicy="no-referrer"
                          onLoad={() =>
                            setLoadedIconUrls((prev) => {
                              if (prev.has(activeLogoUrl)) return prev;
                              const next = new Set(prev);
                              next.add(activeLogoUrl);
                              return next;
                            })
                          }
                          onError={() =>
                            setIconAttemptById((prev) => ({
                              ...prev,
                              [asset.id]: (prev[asset.id] ?? 0) + 1,
                            }))
                          }
                        />
                      </span>
                    </span>
                  ) : asset.tokenIconKey ? (
                    <AssetPairBadge
                      primary={asset.tokenIconKey}
                      secondary={asset.quoteIconKey}
                      size={40}
                    />
                  ) : (
                    <span className="create-dir-monogram" data-cat={asset.category} aria-hidden="true">
                      {monogramText(asset.symbol)}
                    </span>
                  )}
                  <div className="create-dir-asset-text">
                    <div className="create-dir-asset-sym-row">
                      <span className="create-dir-sym">{asset.symbol}</span>
                      <span className="create-dir-cat-tag">{categoryPillLabel(asset.category)}</span>
                    </div>
                    <span className="create-dir-name">{asset.name}</span>
                  </div>
                </div>
                <span className="create-dir-price num">{asset.priceLabel}</span>
              </div>

              <p className="create-dir-tagline">{asset.tagline}</p>

              <div className="create-dir-card-foot">
                <span className="create-dir-oracle">
                  {asset.trustLabel
                    ? `${asset.directorySource} · ${asset.trustLabel}`
                    : asset.oracleSource}
                </span>
                <div className="create-dir-actions">
                  {asset.supportsPerp && (
                    <button
                      type="button"
                      className="create-dir-action-btn"
                      onClick={() => onSelectAsset(asset, "perp")}
                    >
                      <span>Perp</span>
                      <ArrowUpRight size={11} aria-hidden="true" />
                    </button>
                  )}
                  {asset.supportsPredict && (
                    <button
                      type="button"
                      className="create-dir-action-btn"
                      onClick={() => onSelectAsset(asset, "predict")}
                    >
                      <span>Predict</span>
                      <ArrowUpRight size={11} aria-hidden="true" />
                    </button>
                  )}
                  {asset.supportsGenesis && (
                    <button
                      type="button"
                      className="create-dir-action-btn is-accent"
                      onClick={() => onSelectAsset(asset, "fair_genesis")}
                    >
                      <span>Launch</span>
                      <ArrowUpRight size={11} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {pythMatchedCount > liveTokens.length && pythLimit < 60 && (
        <div className="create-dir-more-row">
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            disabled={searchingProvider !== null}
            onClick={() => setPythLimit((prev) => Math.min(60, prev + 18))}
          >
            {`Load more feeds (${liveTokens.length} of ${pythMatchedCount.toLocaleString("en-US")})`}
          </button>
        </div>
      )}
    </section>
  );
};
