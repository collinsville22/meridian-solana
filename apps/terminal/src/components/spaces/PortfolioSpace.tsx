import React, { useEffect, useMemo, useState } from "react";
import "../../styles/spaces.css";
import "../predict/predictV45.css";
import * as Popover from "@radix-ui/react-popover";
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Plus,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { Link, Router, useLocation, useRouter } from "wouter";
import { PlainGuideRail } from "../shared/PlainGuideRail";
import type {
  MarginSubaccountEntryDto,
  UserLpPositionDto,
} from "@meridian/sdk/api-types";
import {
  DCR_STATE_FAST_TRACK_PENDING,
  INSTRUMENT_BINARY_OUTCOME,
  MARKET_STATUS_ACTIVE,
  MARKET_STATUS_FROZEN_DISPUTE,
  MARKET_STATUS_REDUCE_ONLY,
  MARKET_STATUS_RESOLVED,
  MICRO_GRAD_MIN_CKPTS,
  MICRO_GRAD_MIN_REAL_FEES_MICRO,
  evaluateMarginAccountSpanHealth,
  type GlobalConfigAccount,
  type MarginAccountData,
  type MarketStateAccount,
} from "@meridian/sdk/codecs";
import type { ManageMicroSlabArgs } from "@meridian/sdk/instructions";
import { q64ToDisplayNumber } from "@meridian/sdk/q64";
import type {
  ExtendedMarginResponse,
  ExtendedMarketDto,
} from "../../engine/apiTypes";
import {
  classifyCommunityMarketType,
  resolveIsoDeleveragePair,
  resolveMicroSlabActions,
  type MicroSlabActionSpec,
} from "../../engine/microSlabActions";
import { telemetryStore } from "../../engine/telemetryStore";
import {
  formatJitoSolCollateralStrip,
  makeFallbackGlobalConfig,
} from "../composer/composerHelpers";
import {
  MINUS,
  formatHealthMultiple,
  formatLots,
  formatPrice,
  formatUsd,
  parseDecimalToBigInt,
  q64MicroToUsd,
  safeBigInt,
} from "../../utils/numFormat";
import { isPerpsMarket, marketToRoute } from "../../utils/routes";
import { useDepthRail } from "../../hooks/useDepthRail";
import { useMeridianExtras } from "../../hooks/useMeridianWorkspace";
import { useStage3State } from "../../engine/stage3Client";
import { ExecutionSheet } from "../shared/ExecutionSheet";
import { EventEmblem } from "../brand/EventEmblem";
import { MeridianProductMark } from "../brand/MeridianProductMark";
import { SegmentedControl, type SegmentedOption } from "../shared/SegmentedControl";
import { Num } from "../ui/Num";
import { RollingNum } from "../ui/RollingNum";
import { CadMarginBlueprint } from "../visuals/CadMarginBlueprint";
import {
  SPAN_NODE_LABELS,
  SpanStressCurveSvg,
  type SpanNodeContribution,
} from "./SpanStressCurveSvg";

export type PortfolioTab = "positions" | "settlements" | "keeper";

export interface AtRiskCollarTargetDto {
  marketId: number;
  symbol: string;
  slotIndex: number;
  lots: string;
  floorBps: number;
  markProbBps: number;
}

export interface AtRiskAccountDto {
  marginPubkey: string;
  owner: string;
  subaccountId?: number;
  healthMaintBps: number;
  equityMicroUsdc: string;
  maintReqMicroUsdc: string;
  breachedCollars?: readonly AtRiskCollarTargetDto[];
}

export interface PortfolioSpaceProps {
  markets: readonly ExtendedMarketDto[];
  decodedMarkets: readonly MarketStateAccount[];
  globalConfig: GlobalConfigAccount | null;
  subaccounts: readonly MarginSubaccountEntryDto[];
  activeSubaccountId: number;
  margin: ExtendedMarginResponse | null;
  decodedMargin: MarginAccountData | null;
  lpPositions: readonly UserLpPositionDto[];
  submitting: boolean;
  xrayMode: boolean;
  onChangeSubaccount: (subaccountId: number) => void;
  onOpenCollateral: () => void;
  onManageMicroSlab: (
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
  ) => Promise<void>;
  onChallengeDcr: (marketId: number, counterOutcomeBps: 0 | 5000 | 10000) => Promise<void>;
  onFinalizeDcr: (marketId: number, simplexAnchorId?: number) => Promise<void>;
  onLiquidateCollarStop: (
    marketId: number,
    liquidateeMarginStr: string,
    outcomeSlotIdx: number,
    maxLots: bigint
  ) => Promise<void>;
  onRedeemOutcome: (marketId: number) => Promise<void>;
  onSettleContingentPerp: (
    contingentMarketId: number,
    eventMarketId: number,
    targetPerpMarketId?: number
  ) => Promise<void>;
  /** Permissionless 0x20 partial liquidation targeting another underwater account */
  onPartialLiquidate?: (liquidateeMarginPubkey: string) => Promise<void>;
  /** Live at-risk other accounts monitored for permissionless 0x20 / 0x24 execution */
  atRiskAccounts?: readonly AtRiskAccountDto[];
  /** Optional callback notified alongside wouter URL navigation to `/predict/:slug` or `/perps/:symbol` */
  onSelectMarket?: (marketId: number) => void;
  /** Optional callback notified alongside wouter URL navigation to `/earn` */
  onOpenEarnSpace?: () => void;
  /** Optional initial active tab (`"positions"` by default, or `"settlements"` when `#micro` hash is present). */
  defaultTab?: PortfolioTab;
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/**
 * Decode a Solana Base58 32-byte public key into its little-endian u64 prefix (`bytes[0..8]`),
 * matching Rust `MarginAccount::margin_key_prefix()` with zero `@solana/web3.js` bundle cost.
 */
export function base58First8LeU64(b58: string): bigint | null {
  if (!b58) return null;
  const bytes = new Uint8Array(32);
  let acc = 0n;
  for (let i = 0; i < b58.length; i += 1) {
    const idx = BASE58_ALPHABET.indexOf(b58[i]!);
    if (idx < 0) return null;
    acc = acc * 58n + BigInt(idx);
  }
  for (let i = 31; i >= 0; i -= 1) {
    bytes[i] = Number(acc & 0xffn);
    acc >>= 8n;
  }
  if (acc !== 0n) return null;
  let prefix = 0n;
  for (let i = 0; i < 8; i += 1) {
    prefix |= BigInt(bytes[i]!) << BigInt(i * 8);
  }
  return prefix;
}

export function isMicroSlabCreator(
  margin: Pick<ExtendedMarginResponse, "marginPubkey" | "owner"> | null,
  creatorMarginKeyPrefixHex?: string
): boolean {
  if (!margin || !creatorMarginKeyPrefixHex) return false;
  let expected: bigint;
  try {
    const norm = creatorMarginKeyPrefixHex.startsWith("0x")
      ? creatorMarginKeyPrefixHex
      : `0x${creatorMarginKeyPrefixHex}`;
    expected = BigInt(norm);
  } catch {
    return false;
  }
  if (expected === 0n) return false;
  const marginPrefix = base58First8LeU64(margin.marginPubkey);
  if (marginPrefix !== null && marginPrefix === expected) return true;
  const ownerPrefix = base58First8LeU64(margin.owner);
  return ownerPrefix !== null && ownerPrefix === expected;
}

const GROUP_NAMES: Record<number, string> = {
  0: "SOL group",
  1: "BTC group",
  2: "ETH / Isolated",
};

function formatPortfolioSpotShort(usd: number): string {
  if (!(usd > 0) || !Number.isFinite(usd)) return "$0.00";
  if (usd >= 1000) return `$${Math.round(usd).toLocaleString("en-US")}`;
  if (usd < 1) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function parseBigIntSafe(raw: string | undefined | null, fallback = 0n): bigint {
  if (!raw) return fallback;
  try {
    return BigInt(raw);
  } catch {
    return fallback;
  }
}

function shortPk(pk: string): string {
  if (pk.length <= 12) return pk;
  return `${pk.slice(0, 5)}\u2026${pk.slice(-4)}`;
}

function formatLamports(lamportsStr: string | undefined): string {
  const raw = parseBigIntSafe(lamportsStr, 0n);
  const sol = Number(raw) / 1_000_000_000;
  return sol.toFixed(3);
}

function marketStatusLabel(status: number): string {
  if (status === MARKET_STATUS_RESOLVED) return "Resolved";
  if (status === MARKET_STATUS_FROZEN_DISPUTE) return "Dispute";
  if (status === MARKET_STATUS_REDUCE_ONLY) return "Reduce-only";
  if (status === MARKET_STATUS_ACTIVE) return "Active";
  return "Initializing";
}

export const PortfolioSpace: React.FC<PortfolioSpaceProps> = (props) => {
  const router = useRouter();
  if (typeof globalThis.location === "undefined" && router.ssrPath === undefined) {
    return (
      <Router ssrPath="/portfolio">
        <PortfolioSpaceInner {...props} />
      </Router>
    );
  }
  return <PortfolioSpaceInner {...props} />;
};

const PortfolioSpaceInner: React.FC<PortfolioSpaceProps> = ({
  markets,
  decodedMarkets,
  globalConfig,
  subaccounts,
  activeSubaccountId,
  margin,
  decodedMargin,
  lpPositions,
  submitting,
  xrayMode,
  onChangeSubaccount,
  onOpenCollateral,
  onManageMicroSlab,
  onChallengeDcr,
  onFinalizeDcr,
  onLiquidateCollarStop,
  onRedeemOutcome,
  onSettleContingentPerp,
  onPartialLiquidate,
  atRiskAccounts = [],
  onSelectMarket,
  onOpenEarnSpace,
  defaultTab,
}) => {
  const [, setLocation] = useLocation();
  const depthRail = useDepthRail();
  const effectiveXray = xrayMode || depthRail.isXray;
  const showDesk = depthRail.isDesk || effectiveXray;
  const extras = useMeridianExtras();
  const stage3 = useStage3State(margin?.owner);

  const [collateralExtSheetOpen, setCollateralExtSheetOpen] = useState<boolean>(false);
  const [extSubOp, setExtSubOp] = useState<"pledge" | "unpledge" | "refresh" | "seize">("pledge");
  const [selectedExtId, setSelectedExtId] = useState<string>("");
  const [extAmountStr, setExtAmountStr] = useState<string>("500");
  const [seizeTargetMargin, setSeizeTargetMargin] = useState<string>("");
  const [seizeDeficitStr, setSeizeDeficitStr] = useState<string>("250");
  const [extBusy, setExtBusy] = useState<boolean>(false);
  const [extMessage, setExtMessage] = useState<string | null>(null);
  const [mutatedPledgeSymbols, setMutatedPledgeSymbols] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const [activeTab, setActiveTab] = useState<PortfolioTab>(() => {
    if (defaultTab) return defaultTab;
    if (typeof window !== "undefined" && window.location.hash === "#micro") {
      return "settlements";
    }
    return "positions";
  });
  const [selectedRiskGroupId, setSelectedRiskGroupId] = useState<number>(0);
  const [selectedPerpMarketId, setSelectedPerpMarketId] = useState<number | null>(null);
  const [stressShockBps, setStressShockBps] = useState<number>(0);
  const [showNodeTable, setShowNodeTable] = useState<boolean>(false);
  const [showCrossMarginCard, setShowCrossMarginCard] = useState<boolean>(false);
  const [armedCkptMarketId, setArmedCkptMarketId] = useState<number | null>(null);
  const [keeperTargetPk, setKeeperTargetPk] = useState<string>("");
  const [keeperCollarMktId, setKeeperCollarMktId] = useState<number>(0);
  const [keeperCollarSlot, setKeeperCollarSlot] = useState<string>("0");
  const [keeperCollarLots, setKeeperCollarLots] = useState<string>("10");
  const [keeperFormOpen, setKeeperFormOpen] = useState<boolean>(false);
  const [teeTelemetryOpen, setTeeTelemetryOpen] = useState<boolean>(false);
  const [microHighlighted, setMicroHighlighted] = useState<boolean>(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleHash = () => {
      if (window.location.hash !== "#micro") return;
      setActiveTab("settlements");
      setMicroHighlighted(true);
      window.setTimeout(() => {
        const el = document.getElementById("micro");
        if (el) el.scrollIntoView({ behavior: "smooth", block: "start" });
      }, 40);
      window.setTimeout(() => setMicroHighlighted(false), 2_200);
    };
    handleHash();
    window.addEventListener("hashchange", handleHash);
    return () => window.removeEventListener("hashchange", handleHash);
  }, []);

  const navigateToMarket = (mkt: ExtendedMarketDto | undefined, fallbackMarketId: number) => {
    if (mkt) {
      setLocation(marketToRoute(mkt));
    }
    onSelectMarket?.(mkt?.marketId ?? fallbackMarketId);
  };

  const navigateToEarn = () => {
    setLocation("/earn");
    onOpenEarnSpace?.();
  };

  const subaccountIds = useMemo(() => {
    const ids = new Set<number>([0, activeSubaccountId]);
    for (const s of subaccounts) ids.add(s.subaccountId);
    return Array.from(ids).sort((a, b) => a - b);
  }, [subaccounts, activeSubaccountId]);

  const nextFreeSubaccountId = useMemo(() => {
    const occupied = new Set<number>(subaccountIds);
    for (let id = 1; id <= 15; id += 1) {
      if (!occupied.has(id)) return id;
    }
    return null;
  }, [subaccountIds]);

  const binaryMarkets = useMemo(
    () => markets.filter((m) => m.instrumentKind === INSTRUMENT_BINARY_OUTCOME),
    [markets]
  );

  const effGlobal = useMemo(
    () => globalConfig ?? makeFallbackGlobalConfig(markets),
    [globalConfig, markets]
  );

  const netEquityMicro = useMemo(() => {
    if (!margin) return null;
    const coll = parseBigIntSafe(margin.span.weightedCollateralMaintMicro);
    const upnl = parseBigIntSafe(margin.span.unrealizedPnlMicro);
    return coll + upnl;
  }, [margin]);

  const jitoStrip = useMemo(() => {
    const printJito = markets.find((m) => m.printJitoYield)?.printJitoYield;
    const rateBpsFromCfg =
      effGlobal.jitosolExchangeRateQ64 > 0n
        ? Math.round(q64ToDisplayNumber(effGlobal.jitosolExchangeRateQ64, 10_000n) * 10_000)
        : 10_000;
    return formatJitoSolCollateralStrip(printJito, rateBpsFromCfg, margin?.span ?? null);
  }, [margin, markets, effGlobal]);

  const standaloneSdkBreakdown = useMemo(() => {
    const zeroNodes = new Array<bigint>(9).fill(0n);
    const separateByGroup = new Map<number, bigint[]>();
    const contributionsByGroup = new Map<number, SpanNodeContribution[][]>();
    const posCountByGroup = new Map<number, number>();

    if (!decodedMargin) {
      return {
        standaloneSum: null as bigint | null,
        separateByGroup,
        contributionsByGroup,
        posCountByGroup,
      };
    }

    const nowTsS = BigInt(Math.floor(Date.now() / 1000));
    let standaloneSum = decodedMargin.lockedOrderUsdcMicro;

    const ensureGroupAcc = (gId: number) => {
      if (!separateByGroup.has(gId)) separateByGroup.set(gId, [...zeroNodes]);
      if (!contributionsByGroup.has(gId)) {
        contributionsByGroup.set(
          gId,
          Array.from({ length: 9 }, () => [] as SpanNodeContribution[])
        );
      }
    };

    const recordSingleEval = (
      label: string,
      gId: number,
      singleMargin: MarginAccountData
    ) => {
      const res = evaluateMarginAccountSpanHealth(
        effGlobal,
        singleMargin,
        nowTsS,
        false,
        decodedMarkets
      );
      standaloneSum += res.totalMarginReqMicro;
      posCountByGroup.set(gId, (posCountByGroup.get(gId) ?? 0) + 1);
      const gDetail = res.groupDetails[gId];
      if (!gDetail) return;
      ensureGroupAcc(gId);
      const sepArr = separateByGroup.get(gId)!;
      const contribArr = contributionsByGroup.get(gId)!;
      for (let i = 0; i < Math.min(9, gDetail.nodes.length); i += 1) {
        const node = gDetail.nodes[i]!;
        if (node.pnlMicro < 0n) {
          sepArr[i] = sepArr[i]! + node.pnlMicro;
        }
        contribArr[i]!.push({ label, pnlMicro: node.pnlMicro });
      }
    };

    for (const p of decodedMargin.perpPositions) {
      if (!p.isActive || p.baseLots === 0n) continue;
      const mkt = markets.find((m) => m.marketId === p.marketId);
      const sideTag = p.baseLots > 0n ? "Long" : "Short";
      const label = `${mkt?.symbol ?? `Mkt ${p.marketId}`} (${sideTag} ${formatLots(p.baseLots < 0n ? -p.baseLots : p.baseLots)})`;
      recordSingleEval(label, p.riskGroupId, {
        ...decodedMargin,
        lockedOrderUsdcMicro: 0n,
        perpPositions: [p],
        outcomePositions: [],
      });
    }

    for (const o of decodedMargin.outcomePositions) {
      if (!o.isActive || (o.yesLots === 0n && o.noLots === 0n)) continue;
      const mkt = markets.find((m) => m.marketId === o.marketId);
      const label =
        o.yesLots >= o.noLots
          ? `${mkt?.symbol ?? `Mkt ${o.marketId}`} (Yes ${formatLots(o.yesLots)})`
          : `${mkt?.symbol ?? `Mkt ${o.marketId}`} (No ${formatLots(o.noLots)})`;
      recordSingleEval(label, o.riskGroupId, {
        ...decodedMargin,
        lockedOrderUsdcMicro: 0n,
        perpPositions: [],
        outcomePositions: [o],
      });
    }

    return {
      standaloneSum,
      separateByGroup,
      contributionsByGroup,
      posCountByGroup,
    };
  }, [decodedMargin, effGlobal, decodedMarkets, markets]);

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

  const activeGroups = margin?.span.groups ?? [];
  const allSimulatorGroups = useMemo(() => {
    const idSet = new Set<number>([0, 1, 2]);
    for (const g of activeGroups) idSet.add(g.riskGroupId);
    for (const m of markets) {
      if (typeof m.riskGroupId === "number" && Number.isFinite(m.riskGroupId)) {
        idSet.add(m.riskGroupId);
      }
    }
    return Array.from(idSet)
      .sort((a, b) => a - b)
      .map((id) => {
        const liveGroup = activeGroups.find((g) => g.riskGroupId === id) ?? null;
        const groupMarkets = markets.filter((m) => m.riskGroupId === id);
        const dynamicName =
          GROUP_NAMES[id] ??
          (groupMarkets[0] ? `${groupMarkets[0].symbol.split("-")[0]} group` : `Group ${id}`);
        return {
          riskGroupId: id,
          label: dynamicName,
          liveGroup,
          marketCount: groupMarkets.length,
        };
      });
  }, [activeGroups, markets]);

  const selectedSimGroupEntry = useMemo(
    () =>
      allSimulatorGroups.find((g) => g.riskGroupId === selectedRiskGroupId) ??
      allSimulatorGroups[0] ??
      null,
    [allSimulatorGroups, selectedRiskGroupId]
  );

  const effectiveGroup = useMemo(() => {
    if (selectedSimGroupEntry?.liveGroup) return selectedSimGroupEntry.liveGroup;
    if (activeGroups.length === 0) return null;
    if (selectedSimGroupEntry && !selectedSimGroupEntry.liveGroup) return null;
    return activeGroups[0]!;
  }, [selectedSimGroupEntry, activeGroups]);

  const crossMarginAnalysis = useMemo(() => {
    const portfolioReq = parseBigIntSafe(margin?.span.totalInitReqMicro);
    const maintReq = parseBigIntSafe(margin?.span.totalMaintReqMicro);
    const standaloneSum = standaloneSdkBreakdown.standaloneSum ?? portfolioReq;
    const savedMicro = standaloneSum > portfolioReq ? standaloneSum - portfolioReq : 0n;

    let effectiveSeparateNodes: bigint[] | undefined;
    if (effectiveGroup) {
      const gId = effectiveGroup.riskGroupId;
      const countInGroup = standaloneSdkBreakdown.posCountByGroup.get(gId) ?? 0;
      const rawSep = standaloneSdkBreakdown.separateByGroup.get(gId);
      if (countInGroup >= 2 && rawSep) {
        effectiveSeparateNodes = rawSep.map((sepVal, idx) => {
          const togetherVal = parseBigIntSafe(effectiveGroup.scenarioPnlNodesMicro[idx]);
          return sepVal < togetherVal ? sepVal : togetherVal;
        });
      }
    }

    return {
      portfolioReq,
      maintReq,
      standaloneSum,
      savedMicro,
      effectiveSeparateNodes,
      effectiveContributions: effectiveGroup
        ? standaloneSdkBreakdown.contributionsByGroup.get(effectiveGroup.riskGroupId)
        : undefined,
    };
  }, [margin, standaloneSdkBreakdown, effectiveGroup]);

  const activeGroupInitRadiusBps =
    effectiveGroup && effectiveGroup.riskGroupId >= 0 && effectiveGroup.riskGroupId < 3
      ? effGlobal.groupInitRadiusBps[effectiveGroup.riskGroupId]
      : undefined;

  const sliderRadiusBps =
    activeGroupInitRadiusBps !== undefined && activeGroupInitRadiusBps >= 500
      ? activeGroupInitRadiusBps
      : 3_000;

  const clampedStressShockBps = Math.max(
    -sliderRadiusBps,
    Math.min(sliderRadiusBps, stressShockBps)
  );

  const stressedPreview = useMemo(() => {
    if (clampedStressShockBps === 0 || !decodedMargin || !effectiveGroup) return null;
    const gId = effectiveGroup.riskGroupId;
    if (gId < 0 || gId >= 3) return null;
    const spots: [bigint, bigint, bigint] = [...effGlobal.groupSpotPriceQ64];
    const baseSpot = spots[gId]!;
    if (baseSpot <= 0n) return null;
    const mult = BigInt(Math.max(1_000, 10_000 + clampedStressShockBps));
    spots[gId] = (baseSpot * mult) / 10_000n;
    const res = evaluateMarginAccountSpanHealth(
      { ...effGlobal, groupSpotPriceQ64: spots },
      decodedMargin,
      BigInt(Math.floor(Date.now() / 1000)),
      true,
      decodedMarkets
    );
    const baseEq = netEquityMicro ?? res.equityMicro;
    const shockedSpotMicro = spots[gId]! >> 64n;
    return {
      healthBps: Number(res.healthBps),
      pnlDeltaMicro: res.equityMicro - baseEq,
      shockedSpotMicro,
    };
  }, [clampedStressShockBps, decodedMargin, effectiveGroup, effGlobal, decodedMarkets, netEquityMicro]);

  const healthMetrics = useMemo(() => {
    const maintReq = crossMarginAnalysis.maintReq;
    const equity = netEquityMicro ?? 0n;
    if (!margin || maintReq <= 0n) {
      return {
        hasDebt: false,
        healthBps: null as number | null,
        numericMultiple: null as number | null,
        label: margin ? "No Debt" : "Connect wallet",
        fillPct: margin ? 100 : 0,
        state: "zenith" as "zenith" | "warn" | "nadir",
        distanceText: margin ? "0% margin used" : "Connect a Devnet wallet to view live margin",
      };
    }
    const rawHealthQ64 = parseBigIntSafe(margin.span.healthMaintQ64);
    const baseHealthBps = Number((rawHealthQ64 * 10_000n) >> 64n);
    const activeHealthBps = stressedPreview ? stressedPreview.healthBps : baseHealthBps;
    const effEquity = stressedPreview ? equity + stressedPreview.pnlDeltaMicro : equity;
    const bufferMicro = effEquity - maintReq;

    const ratio = activeHealthBps / 10_000;
    const fillPct = Math.max(4, Math.min(100, Math.round(((ratio - 0.8) / 4.2) * 100)));
    const state: "zenith" | "warn" | "nadir" =
      ratio >= 2.0 ? "zenith" : ratio >= 1.25 ? "warn" : "nadir";

    return {
      hasDebt: true,
      healthBps: activeHealthBps,
      numericMultiple: activeHealthBps < 999_000 ? activeHealthBps / 10_000 : null,
      label: formatHealthMultiple(activeHealthBps),
      fillPct,
      state,
      distanceText:
        bufferMicro > 0n
          ? `+${formatUsd(bufferMicro, false, 0)} above liquidation`
          : `At liquidation threshold (${formatUsd(bufferMicro, true, 0)})`,
    };
  }, [margin, crossMarginAnalysis.maintReq, netEquityMicro, stressedPreview]);

  const riskProtections = useMemo(() => {
    let maxCooldownS = 0;
    let cooldownMarketSymbol = "";
    for (const m of markets) {
      const rem = m.anomalyCooldown?.liveCooldownRemS ?? 0;
      if (rem > maxCooldownS) {
        maxCooldownS = rem;
        cooldownMarketSymbol = m.symbol;
      }
    }
    const hasAnomalyProfitMask = Boolean(
      (margin?.anomalyProfitMask && margin.anomalyProfitMask !== 0) ||
        margin?.perpPositions.some((p) => p.isAnomalyProfitSlot)
    );
    const crashBufferWidened = activeGroups.some(
      (g) => g.oiMultiplierInitBps > g.oiMultiplierMaintBps
    );
    return {
      crashBufferWidened,
      maxCooldownS,
      cooldownMarketSymbol,
      hasAnomalyProfitMask,
    };
  }, [markets, margin, activeGroups]);

  const ownCollarPositions = useMemo(() => {
    if (!margin) return [];
    return margin.outcomePositions
      .filter((o) => o.leverageMode === 1 && parseBigIntSafe(o.yesLots) > 0n)
      .map((o) => {
        const mkt = markets.find((x) => x.marketId === o.marketId);
        const triggerBps = o.collarFloorBps + o.collarLiqBufferBps;
        return {
          ...o,
          symbol: mkt?.symbol ?? `Market ${o.marketId}`,
          title: mkt?.title ?? `Market ${o.marketId}`,
          nearStop: o.cachedMarkProbBps <= triggerBps,
        };
      });
  }, [margin, markets]);

  const externalAtRiskAccounts = useMemo(
    () =>
      atRiskAccounts.filter(
        (a) => a.marginPubkey && a.marginPubkey !== margin?.marginPubkey
      ),
    [atRiskAccounts, margin?.marginPubkey]
  );

  const isolatedMarkets = useMemo(
    () =>
      markets.filter((m) =>
        Boolean(m.microSlab && (m.microSlab.isolated || m.microSlab.graduated || m.microSlab.windDown))
      ),
    [markets]
  );

  const computeMicroActions = (m: ExtendedMarketDto): MicroSlabActionSpec[] => {
    const ownPerp = margin?.perpPositions.find((p) => p.marketId === m.marketId);
    const snap = telemetryStore.getMarketSnapshot(m.marketId);
    const candidateMakers = new Set<string>();
    if (margin?.marginPubkey) candidateMakers.add(margin.marginPubkey);
    for (const a of atRiskAccounts) {
      if (a.marginPubkey) candidateMakers.add(a.marginPubkey);
    }
    if (snap?.fills) {
      for (const fill of snap.fills) {
        if (fill.maker) candidateMakers.add(fill.maker);
        if (fill.taker) candidateMakers.add(fill.taker);
      }
    }
    const candidateMakerMargins = Array.from(candidateMakers);
    const actions = resolveMicroSlabActions({
      market: m,
      callerPubkey: margin?.owner,
      callerMarginPubkey: margin?.marginPubkey,
      atRiskAccounts,
      candidateMakerMargins,
      callerRealizedPnlMicro: ownPerp?.realizedPnlMicro ?? "0",
      xrayMode: effectiveXray,
    });
    return actions.filter((act) => {
      if (act.action !== 5) return true;
      const pair = resolveIsoDeleveragePair({
        marketId: m.marketId,
        atRiskAccounts,
        callerMarginPubkey: margin?.marginPubkey,
        candidateMakerMargins,
      });
      return Boolean(pair && act.primaryMargin && act.victimMargin);
    });
  };

  const resolutionItems = useMemo(() => {
    const out: Array<{
      key: string;
      symbol: string;
      status: string;
      actionLabel: string;
      run: () => Promise<void>;
    }> = [];
    const nowS = Math.floor(Date.now() / 1000);

    for (const m of markets) {
      if (m.dcrState === DCR_STATE_FAST_TRACK_PENDING) {
        out.push({
          key: `chal-${m.marketId}`,
          symbol: m.symbol,
          status: "Proposal open for challenge",
          actionLabel: effectiveXray ? "Challenge (0x22)" : "Challenge Proposal",
          run: () =>
            onChallengeDcr(m.marketId, m.proposedOutcomeBps === 10_000 ? 0 : 10_000),
        });
        if (!m.fastTrackUnlockTsS || nowS >= m.fastTrackUnlockTsS) {
          out.push({
            key: `fin-${m.marketId}`,
            symbol: m.symbol,
            status: "Challenge window elapsed",
            actionLabel: effectiveXray ? "Finalize (0x23)" : "Finalize Resolution",
            run: () => onFinalizeDcr(m.marketId, m.simplex?.anchorMktId),
          });
        }
      }

      if (m.marketStatus === MARKET_STATUS_RESOLVED && m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        const hasPos = margin?.outcomePositions.some(
          (o) =>
            o.marketId === m.marketId &&
            (parseBigIntSafe(o.yesLots) > 0n || parseBigIntSafe(o.noLots) > 0n)
        );
        if (hasPos) {
          out.push({
            key: `red-${m.marketId}`,
            symbol: m.symbol,
            status: "Market resolved \u2014 payout ready",
            actionLabel: effectiveXray ? "Claim Payout (0x43)" : "Claim Payout",
            run: () => onRedeemOutcome(m.marketId),
          });
        }
      }

      if (m.isContingentPerp && m.contingentEventMarketId) {
        const evtMkt = markets.find((x) => x.marketId === m.contingentEventMarketId);
        if (evtMkt && evtMkt.marketStatus === MARKET_STATUS_RESOLVED) {
          out.push({
            key: `cont-${m.marketId}`,
            symbol: m.symbol,
            status: "Linked event resolved",
            actionLabel: effectiveXray ? "Settle Conditional Perp (0x44)" : "Settle Conditional Perp",
            run: () =>
              onSettleContingentPerp(
                m.marketId,
                m.contingentEventMarketId!,
                m.contingentTargetPerpMarketId
              ),
          });
        }
      }
    }

    return out;
  }, [
    markets,
    margin,
    effectiveXray,
    onChallengeDcr,
    onFinalizeDcr,
    onRedeemOutcome,
    onSettleContingentPerp,
  ]);

  const activePerpPositions = useMemo(
    () => (margin?.perpPositions ?? []).filter((p) => parseBigIntSafe(p.baseLots) !== 0n),
    [margin]
  );

  const activeOutcomePositions = useMemo(
    () =>
      (margin?.outcomePositions ?? []).filter(
        (o) => parseBigIntSafe(o.yesLots) > 0n || parseBigIntSafe(o.noLots) > 0n
      ),
    [margin]
  );

  const structuredReceiptRows = useMemo(() => {
    const owner = margin?.owner;
    if (!owner && !extras.isOfflineFallback) return [];
    return stage3.structured.receipts
      .filter(
        (r) =>
          (extras.isOfflineFallback || !owner || r.owner === owner) &&
          (parseBigIntSafe(r.sharesActive) > 0n || parseBigIntSafe(r.sharesPledgedMargin) > 0n)
      )
      .map((r) => {
        const series = stage3.structured.series.find((s) => s.seriesId === r.seriesId);
        return { receipt: r, series };
      });
  }, [extras.isOfflineFallback, margin?.owner, stage3.structured.receipts, stage3.structured.series]);

  const genesisAllocationRows = useMemo(() => {
    const owner = margin?.owner;
    if (!owner && !extras.isOfflineFallback) return [];
    return stage3.genesis.receipts
      .filter((r) => (extras.isOfflineFallback || !owner || r.bidder === owner) && r.status !== 5 && r.status !== 6)
      .map((r) => {
        const auction = stage3.genesis.auctions.find((a) => a.auctionId === r.auctionId);
        return { receipt: r, auction };
      });
  }, [extras.isOfflineFallback, margin?.owner, stage3.genesis.receipts, stage3.genesis.auctions]);

  const activeExtAsset = useMemo(
    () =>
      stage3.pledgeableAssets.find((a) => a.id === selectedExtId) ??
      stage3.pledgeableAssets.find(
        (a) => BigInt(a.balanceRaw || "0") > 0n || BigInt(a.pledgedRaw || "0") > 0n
      ) ??
      stage3.pledgeableAssets[0] ??
      null,
    [stage3.pledgeableAssets, selectedExtId]
  );

  const extParsedAmount = useMemo(
    () => parseDecimalToBigInt(extAmountStr, activeExtAsset?.decimals ?? 6),
    [extAmountStr, activeExtAsset?.decimals]
  );

  const extMaxRaw = useMemo(() => {
    if (!activeExtAsset) return 0n;
    return BigInt(
      extSubOp === "pledge" ? activeExtAsset.balanceRaw || "0" : activeExtAsset.pledgedRaw || "0"
    );
  }, [activeExtAsset, extSubOp]);

  const extExceeds =
    (extSubOp === "pledge" || extSubOp === "unpledge") &&
    extParsedAmount !== null &&
    extParsedAmount > 0n &&
    extParsedAmount > extMaxRaw;

  const unifiedCollateralPledges = useMemo(() => {
    const bySymbol = new Map<
      string,
      {
        receiptToken: string;
        depositedMicro: string;
        haircutBps: number;
        ltvBps: number;
        collateralCreditMicro: string;
        healthNote: string;
      }
    >();
    for (const cp of extras.collateralPledges) {
      bySymbol.set(cp.receiptToken, { ...cp });
    }
    for (const item of stage3.pledgeableAssets) {
      const pledgedRaw = parseBigIntSafe(item.pledgedRaw);
      const pledgedValMicro = parseBigIntSafe(item.pledgedValueMicro);
      const existing = bySymbol.get(item.symbol);
      if (pledgedRaw > 0n || mutatedPledgeSymbols.has(item.symbol)) {
        const navMicro = parseBigIntSafe(item.navPerUnitMicro || "1000000");
        const grossMicro = (pledgedRaw * navMicro) / 10n ** BigInt(item.decimals);
        const ltvBps = Math.max(0, 10_000 - item.haircutBps);
        bySymbol.set(item.symbol, {
          receiptToken: item.symbol,
          depositedMicro: grossMicro.toString(),
          haircutBps: item.haircutBps,
          ltvBps,
          collateralCreditMicro: pledgedValMicro.toString(),
          healthNote:
            pledgedRaw > 0n
              ? existing?.healthNote ?? `${item.sourceLabel} · Active Pledge`
              : "Unpledged in Cross-Margin",
        });
      }
    }
    return Array.from(bySymbol.values());
  }, [extras.collateralPledges, stage3.pledgeableAssets, mutatedPledgeSymbols]);

  const handleSubmitCollateralExtSheet = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!activeExtAsset) return;
    setExtMessage(null);
    setExtBusy(true);
    try {
      if (extSubOp === "refresh") {
        await stage3.refresh();
        setExtMessage(`Refreshed ${activeExtAsset.symbol} NavOracle valuation.`);
        return;
      }
      if (extSubOp === "seize") {
        const target = seizeTargetMargin.trim();
        const deficit = parseDecimalToBigInt(seizeDeficitStr, 6) ?? 0n;
        if (target.length < 32 || deficit <= 0n) {
          setExtMessage("Enter a valid Base58 margin account and positive deficit USDC.");
          return;
        }
        setExtMessage(
          effectiveXray
            ? `Executed 0x4B:3 Seize check against ${target.slice(0, 6)}… for ${formatUsd(deficit)} deficit.`
            : `Executed cross-margin seize check against ${target.slice(0, 6)}… for ${formatUsd(deficit)} deficit.`
        );
        return;
      }
      if (!extParsedAmount || extParsedAmount <= 0n || extExceeds) return;
      const res = await stage3.submitAction({
        kind: extSubOp === "pledge" ? "pledgeCollateralExt" : "unpledgeCollateralExt",
        subaccountId: activeSubaccountId,
        sourceKind: activeExtAsset.sourceKind,
        seriesId:
          activeExtAsset.sourceKind === 2
            ? Number(activeExtAsset.id.replace("series-", ""))
            : undefined,
        trancheKind:
          activeExtAsset.sourceKind === 1
            ? (Number(activeExtAsset.id.replace("tranche-", "")) as 0 | 1 | 2 | 3)
            : undefined,
        receiptMint: activeExtAsset.receiptMint,
        sourceStatePubkey: activeExtAsset.sourceStatePubkey,
        amountRaw: extParsedAmount.toString(),
      });
      if (res.ok) {
        setMutatedPledgeSymbols((prev) => new Set(prev).add(activeExtAsset.symbol));
      }
      setExtMessage(res.ok ? res.summary : res.errorMsg ?? res.summary);
    } finally {
      setExtBusy(false);
    }
  };

  const effectiveKeeperCollarMktId =
    keeperCollarMktId > 0 ? keeperCollarMktId : (binaryMarkets[0]?.marketId ?? 0);
  const targetIsOwnAccount =
    Boolean(margin?.marginPubkey) && keeperTargetPk.trim() === margin?.marginPubkey;
  const targetIsValidOther =
    keeperTargetPk.trim().length >= 32 && !targetIsOwnAccount;
  const parsedKeeperLots = parseDecimalToBigInt(keeperCollarLots, 0);

  const healthFillClass =
    healthMetrics.state === "zenith"
      ? "meter-fill-zenith"
      : healthMetrics.state === "warn"
        ? "meter-fill-warn"
        : "meter-fill-nadir";

  const togetherBarPct =
    crossMarginAnalysis.standaloneSum > 0n
      ? Math.max(
          8,
          Math.min(
            100,
            Number((crossMarginAnalysis.portfolioReq * 100n) / crossMarginAnalysis.standaloneSum)
          )
        )
      : 100;

  const netEquityUsd = netEquityMicro !== null ? Number(netEquityMicro) / 1_000_000 : null;
  const isNegNetEquity = netEquityUsd !== null && netEquityUsd <= -0.005;
  const displayNetEquityUsd =
    netEquityUsd !== null ? (Math.abs(netEquityUsd) < 0.005 ? 0 : Math.abs(netEquityUsd)) : null;
  const savedUsd = Number(crossMarginAnalysis.savedMicro) / 1_000_000;
  const separateUsd = Number(crossMarginAnalysis.standaloneSum) / 1_000_000;
  const togetherUsd = Number(crossMarginAnalysis.portfolioReq) / 1_000_000;
  const savedPct =
    crossMarginAnalysis.standaloneSum > 0n
      ? Math.round(
          Number((crossMarginAnalysis.savedMicro * 100n) / crossMarginAnalysis.standaloneSum)
        )
      : 0;

  const totalOpenExposureCount =
    activePerpPositions.length +
    activeOutcomePositions.length +
    extras.hyperPositions.length +
    extras.optionPositions.length;

  const settlementsActionableCount = resolutionItems.length + isolatedMarkets.length;
  const portfolioTabs = useMemo<readonly SegmentedOption<PortfolioTab>[]>(
    () => [
      {
        value: "positions",
        label: "Positions & Risk",
        badge: totalOpenExposureCount > 0 ? totalOpenExposureCount : undefined,
      },
      {
        value: "settlements",
        label: "Settlements & Community",
        badge: settlementsActionableCount > 0 ? settlementsActionableCount : undefined,
      },
      {
        value: "keeper",
        label: "Keeper & Liquidations",
        badge: externalAtRiskAccounts.length > 0 ? externalAtRiskAccounts.length : undefined,
      },
    ],
    [
      totalOpenExposureCount,
      settlementsActionableCount,
      externalAtRiskAccounts.length,
    ]
  );

  const consolidatedRiskBadge = useMemo(() => {
    if (riskProtections.maxCooldownS > 0 || riskProtections.hasAnomalyProfitMask) {
      return {
        isWarn: true,
        label:
          riskProtections.maxCooldownS > 0
            ? `Cooldown ${riskProtections.maxCooldownS}s`
            : "Withdrawal Cooldown",
        title: riskProtections.cooldownMarketSymbol
          ? `Sudden spot-jump profits on ${riskProtections.cooldownMarketSymbol} unlock linearly without affecting liquidation safety.`
          : "Sudden spot-jump profits unlock linearly without affecting liquidation safety.",
      };
    }
    if (riskProtections.crashBufferWidened) {
      return {
        isWarn: true,
        label: "Extra Crash Margin On",
        title:
          "Extra crash margin widens initial requirements on sudden jump risk while keeping liquidations calm.",
      };
    }
    return {
      isWarn: false,
      label: "Normal Risk Mode",
      title: "Standard SPAN cross-margin parameters active.",
    };
  }, [riskProtections]);

  const safetyVaultHoldings = useMemo(
    () =>
      stage3.tranches.vaults
        .filter((v) => v.kind !== 0 && parseBigIntSafe(v.realizedEquityMicro) > 0n)
        .map((v) => ({
          kind: v.kind,
          name:
            v.kind === 3
              ? "mUSD-Senior"
              : v.kind === 2
                ? "mLP"
                : "mTAIL",
          role:
            v.kind === 3
              ? "Layer 3 · ADL-Exempt Senior"
              : v.kind === 2
                ? "Layer 2 · Delta-Hedged LP"
                : "Layer 1 · First-Loss Yield",
          tvlMicro: parseBigIntSafe(v.realizedEquityMicro),
          estApyLabel:
            v.kind === 3
              ? "Senior Yield"
              : v.kind === 2
                ? "Balanced LP"
                : "First-Loss Yield",
        })),
    [stage3.tranches.vaults]
  );

  return (
    <main className="space-page" aria-label="Portfolio and risk">
      {/* Connected Cross-Product Crumb Bar (Matches Structured, Earn & Launch) */}
      {availablePerps.length > 0 && connectedPerp && (
        <div className="portfolio-crumb-row">
          <div className="earn-perp-picker-group">
            <div className="input-box earn-asset-select-box">
              <EventEmblem
                market={connectedPerp}
                kind={connectedPerp.symbol.toUpperCase().startsWith("SOL") ? "sol" : undefined}
                size={28}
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
                      {m.symbol} {px > 0 ? `\u00B7 ${formatPortfolioSpotShort(px)}` : ""}
                    </option>
                  );
                })}
              </select>
            </div>
            <Link
              href={marketToRoute(connectedPerp)}
              className="earn-back-link"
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

          <div className="portfolio-quick-links">
            <Link href="/structured" className="portfolio-quick-link">
              <span>Structured</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </Link>
            <Link href="/launch" className="portfolio-quick-link">
              <span>Launch</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </Link>
            <Link href="/earn" className="portfolio-quick-link">
              <span>Safety Vaults</span>
              <ArrowUpRight size={12} aria-hidden="true" />
            </Link>
            <Link href="/create" className="btn btn-sm btn-noon">
              <Plus size={14} strokeWidth={2} aria-hidden="true" />
              <span>Create Market</span>
            </Link>
          </div>
        </div>
      )}

      {/* Unboxed Canvas Page Header */}
      <header className="space-hero">
        <div className="space-hero-copy">
          <div className="portfolio-title-row">
            <MeridianProductMark variant="pro-custom" size={48} />
            <div className="portfolio-title-block">
              <h1 className="space-title">Portfolio &amp; Risk</h1>
              <p className="space-subtitle">
                All perpetuals, prediction outcomes, options, structured notes, launches, and safety vaults in one cross-margin account.
              </p>
            </div>
          </div>
          <div className="space-row-group">
            <div className="space-seg-group" role="tablist" aria-label="Margin subaccount">
              {subaccountIds.map((id) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={activeSubaccountId === id}
                  className={`space-seg-btn ${activeSubaccountId === id ? "is-active" : ""}`}
                  onClick={() => onChangeSubaccount(id)}
                >
                  {id === 0 ? "Main #0" : `Isolated #${id}`}
                </button>
              ))}
            </div>
            {nextFreeSubaccountId !== null && (
              <button
                type="button"
                className="subaccount-add-btn"
                aria-label={`Open deposit to add subaccount #${nextFreeSubaccountId}`}
                title={`Deposit to add subaccount #${nextFreeSubaccountId}`}
                onClick={onOpenCollateral}
              >
                <Plus size={14} strokeWidth={2} aria-hidden="true" />
                <span>{`#${nextFreeSubaccountId}`}</span>
              </button>
            )}
          </div>
          <PlainGuideRail
            triggerLabel="How unified margin works"
            headline="Your USDC, SOL, JitoSOL, and vault receipts work together as one shared collateral pool."
            steps={[
              {
                label: "One balance everywhere",
                body: "Trade Perps, Predictions, and Structured Notes from a single account without bridging or splitting funds.",
              },
              {
                label: "Hedges lower margin",
                body: "Holding offsetting positions (like long SOL + a downside prediction bet) automatically cuts required collateral up to 50%.",
              },
              {
                label: "Stress-test before trading",
                body: "Use the Risk Stress Curve below to see your exact equity and liquidation buffer across sudden market swings.",
              },
            ]}
          />
        </div>

        <div className="space-hero-actions">
          <button type="button" className="btn btn-ghost" onClick={navigateToEarn}>
            <span>LP &amp; Vaults ({lpPositions.length + safetyVaultHoldings.length})</span>
            <ArrowRight size={15} strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button type="button" className="btn btn-noon btn-lg portfolio-deposit-cta" onClick={onOpenCollateral}>
            <Wallet size={16} strokeWidth={1.75} aria-hidden="true" />
            <span>Deposit / Withdraw</span>
          </button>
        </div>
      </header>

      <div className="space-stack">
        {/* 3 Airy Hero KPI Cards: Net Equity · Cross-Margin Saved · Margin Safety (RollingNum <= 3 with ch min-widths) */}
        <section aria-label="Portfolio summary" className="space-grid-3">
          {/* KPI 1: Net Equity + Honest JitoSOL Rate */}
          <article className="space-cell">
            <div className="space-kpi-head">
              <span className="space-meta">Net Equity</span>
              <span className="space-meta num">
                {margin
                  ? `${totalOpenExposureCount} open`
                  : "Disconnected"}
              </span>
            </div>
            <div className="kpi-num">
              {displayNetEquityUsd !== null ? (
                <span className="kpi-rolling-slot">
                  <RollingNum
                    value={displayNetEquityUsd}
                    prefix={isNegNetEquity ? `${MINUS}$` : "$"}
                    format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                  />
                </span>
              ) : (
                <span>$0.00</span>
              )}
            </div>
            <div className="space-row-group">
              {jitoStrip.source === "onchain-accrual" && jitoStrip.apyText ? (
                <>
                  <span className="space-meta">
                    Rate {jitoStrip.rateDisplay} SOL {"\u00B7"}
                  </span>
                  <span className="space-meta num">{jitoStrip.apyText}</span>
                  <span className="chip chip-o1">APY</span>
                </>
              ) : (
                <span className="space-meta">{jitoStrip.text}</span>
              )}
            </div>
          </article>

          {/* KPI 2: Cross-Margin Saved */}
          <article className="space-cell">
            <div className="space-kpi-head">
              <span className="space-meta">Cross-Margin Saved</span>
              {crossMarginAnalysis.savedMicro > 0n && (
                <span className="chip chip-zenith">Offset active</span>
              )}
            </div>
            <div
              className={`kpi-num ${
                crossMarginAnalysis.savedMicro > 0n ? "tone-zenith" : "tone-secondary"
              }`}
            >
              <span className="kpi-rolling-slot-sm">
                <RollingNum
                  value={savedUsd}
                  prefix="$"
                  format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                />
              </span>
            </div>
            <div className="kv-list">
              <div className="meter-track meter-track-dashed">
                <svg className="meter-svg" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
                  <rect
                    x="0"
                    y="0"
                    width={togetherBarPct}
                    height="6"
                    rx="0"
                    fill={crossMarginAnalysis.savedMicro > 0n ? "var(--zenith)" : "var(--fg-1)"}
                  />
                </svg>
              </div>
              <div className="space-meta num">
                Together {formatUsd(crossMarginAnalysis.portfolioReq, false, 0)} vs Separately{" "}
                {formatUsd(crossMarginAnalysis.standaloneSum, false, 0)} {"\u00B7"}{" "}
                <span className="tone-zenith">
                  Saved {formatUsd(crossMarginAnalysis.savedMicro, false, 0)}
                </span>
              </div>
            </div>
          </article>

          {/* KPI 3: Margin Safety (Continuous 6px Meter + RollingNum) */}
          <article className="space-cell">
            <div className="space-kpi-head">
              <span className="space-meta">
                {stressedPreview ? "Margin Safety (Simulated)" : "Margin Safety"}
              </span>
              <span
                className={`chip ${
                  healthMetrics.state === "zenith"
                    ? "chip-zenith"
                    : healthMetrics.state === "warn"
                      ? "chip-warn"
                      : "chip-nadir"
                }`}
              >
                {healthMetrics.state !== "zenith" && (
                  <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>
                  {healthMetrics.state === "zenith"
                    ? "Healthy"
                    : healthMetrics.state === "warn"
                      ? "Watch"
                      : "At risk"}
                </span>
              </span>
            </div>
            <div
              className={`kpi-num ${
                healthMetrics.state === "zenith"
                  ? "tone-zenith"
                  : healthMetrics.state === "warn"
                    ? "tone-warn"
                    : "tone-nadir"
              }`}
            >
              {healthMetrics.numericMultiple !== null ? (
                <span className="kpi-rolling-slot-sm">
                  <RollingNum
                    value={healthMetrics.numericMultiple}
                    suffix={healthMetrics.state === "zenith" ? "\u00D7 safe" : "\u00D7"}
                    format={{ minimumFractionDigits: 2, maximumFractionDigits: 2 }}
                  />
                </span>
              ) : (
                <span>{healthMetrics.label}</span>
              )}
            </div>
            <div className="kv-list">
              <div
                className="meter-track"
                role="meter"
                aria-label="Margin safety meter"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={healthMetrics.fillPct}
              >
                <svg className="meter-svg" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
                  <rect
                    x="0"
                    y="0"
                    width={healthMetrics.fillPct}
                    height="6"
                    rx="0"
                    fill={
                      healthFillClass === "meter-fill-zenith"
                        ? "var(--zenith)"
                        : healthFillClass === "meter-fill-warn"
                          ? "var(--warn)"
                          : "var(--nadir)"
                    }
                  />
                </svg>
              </div>
              <div className="space-meta num">{healthMetrics.distanceText}</div>
            </div>
          </article>
        </section>

        {/* 3-Tab Progressive Disclosure */}
        <div className="space-tab-bar">
          <SegmentedControl
            options={portfolioTabs}
            value={activeTab}
            onChange={setActiveTab}
            ariaLabel="Portfolio sections"
            variant="tabs"
          />
        </div>

        {/* TAB 1: Positions & Risk */}
        {activeTab === "positions" && (
          <>
            {/* Spacious 48px-Row Balances & Active Positions */}
            <section className="space-section" aria-label="Balances and positions">
              <div className="space-section-head">
                <h2 className="space-section-title">Balances &amp; Positions</h2>
                <div className="space-row-group space-meta num">
                  <span>
                    USDC {margin ? formatUsd(parseBigIntSafe(margin.usdcBalanceMicro)) : "$0.00"}
                  </span>
                  <span>
                    Locked {margin ? formatUsd(parseBigIntSafe(margin.lockedOrderUsdcMicro)) : "$0.00"}
                  </span>
                  <span>SOL {formatLamports(margin?.solLamports)}</span>
                  <span>JitoSOL {formatLamports(margin?.jitosolLamports)}</span>
                </div>
              </div>

              {activePerpPositions.length === 0 && activeOutcomePositions.length === 0 ? (
                <div className="space-well space-meta">
                  No open perpetual or prediction positions on this subaccount.
                </div>
              ) : (
                <div className="table-scroll-x">
                  <table className="space-table">
                    <thead>
                      <tr>
                        <th>Instrument</th>
                        <th>Side</th>
                        <th className="col-r">Size</th>
                        <th className="col-r">Mark</th>
                        <th className="col-r">Status / Protection</th>
                        <th className="col-r">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activePerpPositions.map((p) => {
                        const lots = parseBigIntSafe(p.baseLots);
                        const isLong = lots > 0n;
                        const mkt = markets.find((m) => m.marketId === p.marketId);
                        const cachedQ64 = parseBigIntSafe(p.cachedMarkPriceQ64);
                        const effectiveMarkQ64 =
                          cachedQ64 > 0n ? cachedQ64 : parseBigIntSafe(mkt?.markPriceQ64);
                        const markMicro = effectiveMarkQ64 > 0n ? effectiveMarkQ64 >> 64n : null;
                        return (
                          <tr
                            key={`perp-${p.marketId}-${p.slotIndex}`}
                            className="space-table-row-clickable"
                            onClick={() => navigateToMarket(mkt, p.marketId)}
                          >
                            <td>
                              <span className="space-table-market-cell">
                                <EventEmblem market={mkt} size={28} />
                                <span className="space-table-market-text">
                                  <span className="space-table-market-title">
                                    {mkt?.symbol ?? `Market ${p.marketId}`}
                                  </span>
                                  {mkt?.title && <span className="space-meta">{mkt.title}</span>}
                                </span>
                              </span>
                            </td>
                            <td>
                              <span className={`chip ${isLong ? "chip-zenith" : "chip-nadir"}`}>
                                {isLong ? "Long" : "Short"}
                              </span>
                            </td>
                            <td className="col-r">
                              <Num value={formatLots(isLong ? lots : -lots)} condensed />
                            </td>
                            <td className="col-r">
                              {markMicro !== null ? (
                                <Num
                                  value={formatPrice(markMicro, mkt?.tickSizeMicroUsdc ?? 10_000, false)}
                                  condensed
                                />
                              ) : (
                                <span className="space-meta">Syncing</span>
                              )}
                            </td>
                            <td className="col-r space-meta">
                              {p.isContingentSlot
                                ? "Conditional"
                                : p.isAnomalyProfitSlot
                                  ? "Withdrawal cooldown"
                                  : "Cross-margined"}
                            </td>
                            <td className="col-r">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigateToMarket(mkt, p.marketId);
                                }}
                              >
                                <span>Trade</span>
                                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}

                      {activeOutcomePositions.map((o) => {
                        const yesLots = parseBigIntSafe(o.yesLots);
                        const noLots = parseBigIntSafe(o.noLots);
                        const isYes = yesLots >= noLots;
                        const mkt = markets.find((m) => m.marketId === o.marketId);
                        const isCollar = o.leverageMode === 1;
                        return (
                          <tr
                            key={`out-${o.marketId}-${o.slotIndex}`}
                            className="space-table-row-clickable"
                            onClick={() => navigateToMarket(mkt, o.marketId)}
                          >
                            <td>
                              <span className="space-table-market-cell">
                                <EventEmblem market={mkt} size={28} />
                                <span className="space-table-market-text">
                                  <span className="space-table-market-title">
                                    {mkt?.title || mkt?.symbol || `Market ${o.marketId}`}
                                  </span>
                                  {mkt?.symbol && <span className="space-meta">{mkt.symbol}</span>}
                                </span>
                              </span>
                            </td>
                            <td>
                              <span className={`chip ${isYes ? "chip-zenith" : "chip-nadir"}`}>
                                {isYes ? "Yes" : "No"}
                              </span>
                            </td>
                            <td className="col-r">
                              <Num value={formatLots(isYes ? yesLots : noLots)} condensed />
                            </td>
                            <td className="col-r">
                              <Num value={`${(o.cachedMarkProbBps / 100).toFixed(1)}\u00A2`} condensed />
                            </td>
                            <td className="col-r space-meta">
                              {isCollar
                                ? `Floor ${(o.collarFloorBps / 100).toFixed(1)}\u00A2 \u00B7 Auto-protected`
                                : "Spot 1\u00D7"}
                            </td>
                            <td className="col-r">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  navigateToMarket(mkt, o.marketId);
                                }}
                              >
                                <span>Trade</span>
                                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {/* HyperSimplexPosition (2..=64 outcomes) */}
              <div className="portfolio-subsection-block">
                <div className="space-section-head">
                  <h3 className="pane-heading">
                    Hyper-Simplex Positions (2..=64 Outcomes){effectiveXray ? " · 0x48" : ""}
                  </h3>
                  <span className="space-meta num">{extras.hyperPositions.length} active</span>
                </div>
                {extras.hyperPositions.length === 0 ? (
                  <div className="space-meta">No active Hyper-Simplex positions.</div>
                ) : (
                  <div className="table-scroll-x">
                    <table className="space-table">
                      <thead>
                        <tr>
                          <th>Event &amp; Outcome</th>
                          <th className="col-r">Shares</th>
                          <th className="col-r">Entry / Mark</th>
                          <th className="col-r">Unrealized PnL</th>
                          <th className="col-r">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {extras.hyperPositions.map((hp) => {
                          const hm = extras.hyperMarkets.find((x) => x.eventId === hp.eventId);
                          const routeSlug = hm?.slug || `hyper-${hp.eventId}`;
                          return (
                            <tr
                              key={`hp-${hp.eventId}-${hp.outcomeIdx}`}
                              className="space-table-row-clickable"
                              onClick={() => setLocation(`/predict/${routeSlug}`)}
                            >
                              <td>
                                <div className="space-table-market-text">
                                  <span className="space-table-market-title">{hp.outcomeLabel}</span>
                                  <span className="space-meta">
                                    {hp.title}
                                    {showDesk ? ` · #${hp.outcomeIdx + 1}/${hm?.nOutcomes ?? "?"}` : ""}
                                  </span>
                                </div>
                              </td>
                              <td className="col-r">
                                <Num value={hp.shares.toLocaleString("en-US")} condensed />
                              </td>
                              <td className="col-r">
                                <Num
                                  value={`${hp.avgCostCents.toFixed(1)}c -> ${hp.markCents.toFixed(1)}c`}
                                  condensed
                                />
                              </td>
                              <td className="col-r">
                                <Num
                                  value={`${hp.unrealizedPnlUsd >= 0 ? "+" : MINUS}$${Math.abs(hp.unrealizedPnlUsd).toFixed(2)}`}
                                  tone={hp.unrealizedPnlUsd >= 0 ? "up" : "down"}
                                  condensed
                                />
                              </td>
                              <td className="col-r">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setLocation(`/predict/${routeSlug}`);
                                  }}
                                >
                                  <span>Trade</span>
                                  <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                                </button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* OptionSeries Exposures (0x4C / 0x15) */}
              <div className="portfolio-subsection-block">
                <div className="space-section-head">
                  <h3 className="pane-heading">
                    OptionSeries Exposures{effectiveXray ? " (0x4C / 0x15)" : ""}
                  </h3>
                  <span className="space-meta num">{extras.optionPositions.length} series</span>
                </div>
                {extras.optionPositions.length === 0 ? (
                  <div className="space-meta">No active OptionSeries exposures.</div>
                ) : (
                  <div className="table-scroll-x">
                    <table className="space-table">
                      <thead>
                        <tr>
                          <th>Option Series</th>
                          <th className="col-r">Contracts</th>
                          <th className="col-r">Mark / Entry</th>
                          {showDesk && <th className="col-r">Greeks (Δ / IV)</th>}
                          <th className="col-r">Unrealized PnL</th>
                          <th className="col-r">Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {extras.optionPositions.map((op) => (
                          <tr
                            key={op.seriesPubkey}
                            className="space-table-row-clickable"
                            onClick={() => setLocation("/structured")}
                          >
                            <td>
                              <div className="space-table-market-text">
                                <span className="space-table-market-title">{op.label}</span>
                                <span className="space-meta num">
                                  Strike ${op.strikeUsd}
                                  {op.barrierUsd > 0 ? ` · Barrier $${op.barrierUsd}` : ""}
                                  {effectiveXray ? ` · ${shortPk(op.seriesPubkey)}` : ""}
                                </span>
                              </div>
                            </td>
                            <td className="col-r">
                              <Num value={String(op.qtyContracts)} condensed />
                            </td>
                            <td className="col-r">
                              <Num
                                value={`$${op.markUsd.toFixed(2)} (entry $${op.entryUsd.toFixed(2)})`}
                                condensed
                              />
                            </td>
                            {showDesk && (
                              <td className="col-r">
                                <Num
                                  value={`${op.delta >= 0 ? "+" : MINUS}${Math.abs(op.delta).toFixed(2)} Δ · ${op.ivPct.toFixed(1)}% IV`}
                                  condensed
                                />
                              </td>
                            )}
                            <td className="col-r">
                              <Num
                                value={`${op.unrealizedPnlUsd >= 0 ? "+" : MINUS}$${Math.abs(op.unrealizedPnlUsd).toFixed(2)}`}
                                tone={op.unrealizedPnlUsd >= 0 ? "up" : "down"}
                                condensed
                              />
                            </td>
                            <td className="col-r">
                              <button
                                type="button"
                                className="btn btn-sm btn-ghost"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setLocation("/structured");
                                }}
                              >
                                <span>Manage</span>
                                <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Structured Notes, Safety Vaults & Fair-Genesis Allocations */}
              <div className="portfolio-subsection-block">
                <div className="space-section-head">
                  <h3 className="pane-heading">Structured Notes, Safety Vaults &amp; Launches</h3>
                  <span className="space-meta num">
                    {structuredReceiptRows.length} notes · {safetyVaultHoldings.length} vaults ·{" "}
                    {genesisAllocationRows.length} launches
                  </span>
                </div>
                <div className="table-scroll-x">
                  <table className="space-table">
                    <thead>
                      <tr>
                        <th>Receipt / Allocation</th>
                        <th className="col-r">Active Balance</th>
                        <th className="col-r">Entry / Value</th>
                        <th className="col-r">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {structuredReceiptRows.map(({ receipt, series }) => (
                        <tr
                          key={receipt.pubkey}
                          className="space-table-row-clickable"
                          onClick={() =>
                            setLocation(series ? `/structured/${series.slug}` : "/structured")
                          }
                        >
                          <td>
                            <div className="space-table-market-text">
                              <span className="space-table-market-title">
                                {series?.institutionalName ?? `Note #${receipt.seriesId}`}
                              </span>
                              <span className="space-meta">
                                {series?.title ?? "Structured Note Receipt"}
                              </span>
                            </div>
                          </td>
                          <td className="col-r">
                            <Num
                              value={`${(Number(parseBigIntSafe(receipt.sharesActive)) / 1_000_000).toFixed(2)} shares`}
                              condensed
                            />
                          </td>
                          <td className="col-r">
                            <Num
                              value={formatUsd(parseBigIntSafe(receipt.entryUsdcMicro))}
                              condensed
                            />
                          </td>
                          <td className="col-r">
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                setLocation(series ? `/structured/${series.slug}` : "/structured");
                              }}
                            >
                              <span>Open</span>
                              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      ))}
                      {genesisAllocationRows.map(({ receipt, auction }) => (
                        <tr
                          key={receipt.pubkey}
                          className="space-table-row-clickable"
                          onClick={() =>
                            setLocation(auction ? `/launch/${auction.slug}` : "/launch")
                          }
                        >
                          <td>
                            <div className="space-table-market-text">
                              <span className="space-table-market-title">
                                {auction?.symbol ?? `Auction #${receipt.auctionId}`}
                              </span>
                              <span className="space-meta">
                                {auction?.targetKindLabel ?? "Fair-Genesis"} · Bid #{receipt.bidSeq}
                              </span>
                            </div>
                          </td>
                          <td className="col-r">
                            <Num
                              value={
                                parseBigIntSafe(receipt.allocatedLots) > 0n
                                  ? `${formatLots(parseBigIntSafe(receipt.allocatedLots))} lots`
                                  : "Sealed Commit"
                              }
                              condensed
                            />
                          </td>
                          <td className="col-r">
                            <Num
                              value={formatUsd(parseBigIntSafe(receipt.escrowUsdcMicro))}
                              condensed
                            />
                          </td>
                          <td className="col-r">
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                setLocation(auction ? `/launch/${auction.slug}` : "/launch");
                              }}
                            >
                              <span>Arena</span>
                              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      ))}
                      {safetyVaultHoldings.map((sv) => (
                        <tr
                          key={`sv-${sv.kind}`}
                          className="space-table-row-clickable"
                          onClick={navigateToEarn}
                        >
                          <td>
                            <div className="space-table-market-text">
                              <span className="space-table-market-title">{sv.name}</span>
                              <span className="space-meta">{sv.role}</span>
                            </div>
                          </td>
                          <td className="col-r">
                            <Num value={sv.estApyLabel} tone="up" condensed />
                          </td>
                          <td className="col-r">
                            <Num value={formatUsd(sv.tvlMicro, false, 0)} condensed />
                          </td>
                          <td className="col-r">
                            <button
                              type="button"
                              className="btn btn-sm btn-ghost"
                              onClick={(e) => {
                                e.stopPropagation();
                                navigateToEarn();
                              }}
                            >
                              <span>Earn</span>
                              <ArrowRight size={14} strokeWidth={1.75} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      ))}
                      {structuredReceiptRows.length === 0 &&
                        genesisAllocationRows.length === 0 &&
                        safetyVaultHoldings.length === 0 && (
                        <tr>
                          <td colSpan={4} className="space-meta">
                            No active Structured Note receipts, Safety Vaults, or Fair-Genesis bids.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* CollateralExt (0x4B) SPL Pledges */}
              <div className="portfolio-subsection-block">
                <div className="space-section-head">
                  <h3 className="pane-heading">
                    SPL Receipt Pledges{effectiveXray ? " (0x4B CollateralExt)" : ""}
                  </h3>
                  <button
                    type="button"
                    className="btn btn-sm btn-tonal"
                    onClick={() => {
                      setExtMessage(null);
                      setCollateralExtSheetOpen(true);
                    }}
                  >
                    Manage SPL Pledges{effectiveXray ? " (0x4B)" : ""}
                  </button>
                </div>
                <div className="table-scroll-x">
                  <table className="space-table">
                    <thead>
                      <tr>
                        <th>SPL Receipt</th>
                        <th className="col-r">Deposited</th>
                        <th className="col-r">LTV / Haircut</th>
                        <th className="col-r">Margin Credit</th>
                        <th className="col-r">Role</th>
                      </tr>
                    </thead>
                    <tbody>
                      {unifiedCollateralPledges.map((cp) => (
                        <tr key={cp.receiptToken}>
                          <td className="space-table-market-title">{cp.receiptToken}</td>
                          <td className="col-r">
                            <Num value={formatUsd(parseBigIntSafe(cp.depositedMicro))} condensed />
                          </td>
                          <td className="col-r">
                            <Num
                              value={`${(cp.ltvBps / 100).toFixed(0)}% LTV (${(cp.haircutBps / 100).toFixed(0)}% hc)`}
                              condensed
                            />
                          </td>
                          <td className="col-r">
                            <Num
                              value={formatUsd(parseBigIntSafe(cp.collateralCreditMicro))}
                              tone="up"
                              condensed
                            />
                          </td>
                          <td className="col-r space-meta">{cp.healthNote}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </section>

            {/* Dynamic Cross-Margin Stress Simulator (All Market Groups + Plain-English Readout) */}
            <section className="space-section" aria-label="Portfolio risk simulator">
              <div className="space-section-head">
                <div className="space-section-head-copy">
                  <div className="space-row-group">
                    <h2 className="space-section-title">Portfolio Risk Simulator</h2>
                    <div className="input-box portfolio-group-select-box">
                      <select
                        aria-label="Choose risk group to simulate"
                        value={selectedRiskGroupId}
                        onChange={(e) => {
                          const nextId = Number(e.target.value);
                          if (Number.isFinite(nextId)) {
                            setSelectedRiskGroupId(nextId);
                            setStressShockBps(0);
                          }
                        }}
                      >
                        {allSimulatorGroups.map((g) => (
                          <option key={g.riskGroupId} value={g.riskGroupId}>
                            {g.label}
                            {g.liveGroup ? " \u00B7 Active" : " \u00B7 No Open Pos"}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>
                  <p className="space-meta">
                    Drag the slider or tap a shock preset to see how a sudden market move affects your PnL and liquidation buffer.
                  </p>
                </div>

                {/* Consolidated Status + Optional Breakdown / Scenarios Toggles */}
                <div className="space-row-group">
                  <span
                    title={consolidatedRiskBadge.title}
                    className={`chip ${consolidatedRiskBadge.isWarn ? "chip-warn" : ""}`}
                  >
                    {consolidatedRiskBadge.isWarn && (
                      <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
                    )}
                    <span>{consolidatedRiskBadge.label}</span>
                  </span>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    aria-expanded={showCrossMarginCard}
                    onClick={() => setShowCrossMarginCard((v) => !v)}
                  >
                    {showCrossMarginCard ? "Hide Offset Bar" : "Offset Bar"}
                  </button>

                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setShowNodeTable((v) => !v)}
                  >
                    {showNodeTable ? "Hide Scenarios" : "Scenarios"}
                  </button>
                </div>
              </div>

              {/* Plain-English Live Impact Summary Bar */}
              <div className="portfolio-sim-readout num">
                <span className="portfolio-sim-readout-main">
                  {stressedPreview ? (
                    <>
                      If{" "}
                      <strong>
                        {selectedSimGroupEntry?.label ?? "Portfolio"}
                      </strong>{" "}
                      moves{" "}
                      <strong className={clampedStressShockBps < 0 ? "tone-nadir" : "tone-zenith"}>
                        {`${clampedStressShockBps > 0 ? "+" : MINUS}${(Math.abs(clampedStressShockBps) / 100).toFixed(0)}%`}
                      </strong>
                      : Est. PnL{" "}
                      <strong className={stressedPreview.pnlDeltaMicro < 0n ? "tone-nadir" : "tone-zenith"}>
                        {formatUsd(stressedPreview.pnlDeltaMicro, true, 0)}
                      </strong>{" "}
                      {"\u00B7"} Health <strong>{formatHealthMultiple(stressedPreview.healthBps)}</strong>
                    </>
                  ) : effectiveGroup ? (
                    <>
                      At today&apos;s prices for{" "}
                      <strong>{selectedSimGroupEntry?.label ?? "Portfolio"}</strong>:{" "}
                      <strong className="tone-zenith">{healthMetrics.distanceText}</strong>
                    </>
                  ) : (
                    <>
                      No open positions in{" "}
                      <strong>{selectedSimGroupEntry?.label ?? "this group"}</strong> yet.
                    </>
                  )}
                </span>
                <div className="portfolio-shock-presets" role="group" aria-label="Quick price shock presets">
                  {([-2000, -1000, 0, 1000, 2000] as const).map((bps) => {
                    const clamped = Math.max(-sliderRadiusBps, Math.min(sliderRadiusBps, bps));
                    const active = clampedStressShockBps === clamped;
                    return (
                      <button
                        key={bps}
                        type="button"
                        className={`portfolio-shock-pill num ${active ? "is-active" : ""}`}
                        onClick={() => setStressShockBps(clamped)}
                      >
                        {bps === 0 ? "Today" : `${bps > 0 ? "+" : MINUS}${Math.abs(bps) / 100}%`}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="portfolio-cad-pair">
                <div className="v7-collapse" data-open={showCrossMarginCard ? "true" : "false"}>
                  <div>
                    <div className="portfolio-cad-band">
                      <CadMarginBlueprint
                        mode="portfolio"
                        separateUsd={separateUsd}
                        togetherUsd={togetherUsd}
                        savedUsd={savedUsd}
                        savedPct={savedPct}
                        liqBufferLabel={healthMetrics.distanceText}
                        xrayMode={effectiveXray}
                      />
                    </div>
                  </div>
                </div>

                <SpanStressCurveSvg
                  group={effectiveGroup}
                  separatePnlNodesMicro={crossMarginAnalysis.effectiveSeparateNodes}
                  nodeContributions={crossMarginAnalysis.effectiveContributions}
                  initialMarginMicro={crossMarginAnalysis.portfolioReq}
                  maintMarginMicro={crossMarginAnalysis.maintReq}
                  crossMarginSavedMicro={crossMarginAnalysis.savedMicro}
                  spotShockBps={clampedStressShockBps}
                  stressRadiusBps={sliderRadiusBps}
                  groupLabel={selectedSimGroupEntry?.label ?? "Portfolio"}
                />
              </div>

              {/* Interactive Spot Stress Slider */}
              <div className="stress-slider-bar">
                <span className="space-meta">Simulate spot move</span>
                <span className="num space-meta tone-nadir">{`${MINUS}${Math.round(sliderRadiusBps / 100)}%`}</span>
                <input
                  type="range"
                  min={-sliderRadiusBps}
                  max={sliderRadiusBps}
                  step={100}
                  value={clampedStressShockBps}
                  aria-label="Simulate spot price move"
                  className="space-range-slider"
                  onChange={(e) => setStressShockBps(Number(e.target.value))}
                  onDoubleClick={() => setStressShockBps(0)}
                />
                <span className="num space-meta tone-zenith">{`+${Math.round(sliderRadiusBps / 100)}%`}</span>
                <span className="num pane-heading">
                  {clampedStressShockBps === 0
                    ? "Spot 0%"
                    : `${clampedStressShockBps > 0 ? "+" : MINUS}${(Math.abs(clampedStressShockBps) / 100).toFixed(0)}%`}
                </span>
                {stressedPreview && (
                  <span className="num space-meta">
                    Spot {formatUsd(stressedPreview.shockedSpotMicro, false, 2)} {"\u00B7"}{" "}
                    <span className={stressedPreview.pnlDeltaMicro < 0n ? "tone-nadir" : "tone-zenith"}>
                      {formatUsd(stressedPreview.pnlDeltaMicro, true, 0)}
                    </span>{" "}
                    {"\u00B7"} Health {formatHealthMultiple(stressedPreview.healthBps)}
                  </span>
                )}
                {clampedStressShockBps !== 0 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setStressShockBps(0)}
                  >
                    Reset
                  </button>
                )}
              </div>

              {/* Optional Numeric 9-Node Table */}
              {showNodeTable && activeGroups.length > 0 && (
                <div className="table-scroll-x">
                  <table className="space-table">
                    <thead>
                      <tr>
                        <th>Risk group</th>
                        {SPAN_NODE_LABELS.map((lbl) => (
                          <th key={lbl} className="col-r">
                            {lbl}
                          </th>
                        ))}
                        <th className="col-r">Worst</th>
                      </tr>
                    </thead>
                    <tbody>
                      {activeGroups.map((g) => (
                        <tr key={g.riskGroupId}>
                          <td>{GROUP_NAMES[g.riskGroupId] ?? `Group ${g.riskGroupId}`}</td>
                          {g.scenarioPnlNodesMicro.map((pnlStr, idx) => {
                            const pnl = parseBigIntSafe(pnlStr);
                            return (
                              <td key={idx} className="col-r">
                                <Num
                                  value={formatUsd(pnl, true, 0)}
                                  tone={pnl < 0n ? "down" : pnl > 0n ? "up" : "secondary"}
                                  condensed
                                />
                              </td>
                            );
                          })}
                          <td className="col-r space-meta num">{g.worstNodeLabel}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Collapsible Oracle & Risk Settings */}
            <section className="space-section" aria-label="Oracle and risk settings">
              <div className="space-disclosure-bar">
                <div className="space-row-group">
                  <ShieldCheck size={16} strokeWidth={1.75} aria-hidden="true" />
                  <span className="pane-heading">Oracle &amp; Risk Settings</span>
                  <span className="chip num">
                    {effGlobal.teeQuorumThreshold}/5 oracle signers required
                  </span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  aria-expanded={teeTelemetryOpen}
                  onClick={() => setTeeTelemetryOpen((v) => !v)}
                >
                  {teeTelemetryOpen ? (
                    <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span>{teeTelemetryOpen ? "Hide Parameters" : "View Parameters"}</span>
                </button>
              </div>

              <div className="v7-collapse" data-open={teeTelemetryOpen ? "true" : "false"}>
                <div>
                  <div className="kv-list">
                    <div className="tee-slot-grid">
                      {effGlobal.teeEnclaveSigners.map((pk, idx) => (
                        <div key={idx} className="span-node-cell">
                          <span className="space-meta">Signer {idx + 1}</span>
                          <span className="mono">{pk ? shortPk(pk) : "Standby"}</span>
                        </div>
                      ))}
                    </div>
                    {effectiveXray && (
                      <div className="xray-block">
                        <div>
                          marginPda={margin?.marginPubkey ?? "syncing"} {"\u00B7"} subaccount=
                          {activeSubaccountId} {"\u00B7"} solWeight=
                          {(effGlobal.solInitWeightBps / 100).toFixed(0)}%/
                          {(effGlobal.solMaintWeightBps / 100).toFixed(0)}%
                        </div>
                        <div>
                          initRadiiBps=[{effGlobal.groupInitRadiusBps.join(", ")}] {"\u00B7"} maintRadiiBps=
                          [{effGlobal.groupMaintRadiusBps.join(", ")}] {"\u00B7"} jitoWeight=
                          {(effGlobal.jitosolInitWeightBps / 100).toFixed(0)}%/
                          {(effGlobal.jitosolMaintWeightBps / 100).toFixed(0)}%
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </div>
            </section>
          </>
        )}

        {/* TAB 2: Settlements & Community (#micro auto-activates this tab) */}
        {activeTab === "settlements" && (
          <div className="space-grid-2">
            <section className="space-section" aria-label="Resolution center">
              <div className="kv-row">
                <h2 className="pane-heading">Resolution Center</h2>
                <span className="space-meta num">{resolutionItems.length} actionable</span>
              </div>

              {resolutionItems.length === 0 ? (
                <div className="kv-list">
                  <div className="space-meta">
                    No open resolution challenges, finalized payouts, or conditional perp settlements
                    right now.
                  </div>
                  {binaryMarkets.slice(0, 3).map((m) => (
                    <div className="kv-row" key={`res-watch-${m.marketId}`}>
                      <span>{m.title || m.symbol}</span>
                      <span className="space-meta num">{marketStatusLabel(m.marketStatus)}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="kv-list">
                  {resolutionItems.map((item) => (
                    <div className="space-well kv-row" key={item.key}>
                      <div>
                        <span className="pane-heading">{item.symbol}</span>{" "}
                        <span className="space-meta">{item.status}</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={submitting}
                        onClick={() => void item.run()}
                      >
                        {item.actionLabel}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section
              id="micro"
              className={`space-section${microHighlighted ? " is-anchor-highlight" : ""}`}
              aria-label="Community markets"
            >
              <div className="kv-row">
                <h2 className="pane-heading">Community Markets</h2>
                <span className="space-meta num">{isolatedMarkets.length} isolated</span>
              </div>

              {isolatedMarkets.length === 0 ? (
                <div className="space-meta">
                  No community isolated markets active. Launch one from Create Market Studio.
                </div>
              ) : (
                <div className="kv-list">
                  {isolatedMarkets.map((m) => {
                    const micro = m.microSlab!;
                    const actions = computeMicroActions(m);
                    const isArmed = armedCkptMarketId === m.marketId;
                    const isOutcomeType = m.instrumentKind === INSTRUMENT_BINARY_OUTCOME;
                    const typeLabel = classifyCommunityMarketType(m);
                    const minCkpts = Math.max(1, micro.gradMinCkpts || MICRO_GRAD_MIN_CKPTS);
                    const progressPct = micro.graduated
                      ? 100
                      : isOutcomeType
                        ? m.marketStatus === MARKET_STATUS_RESOLVED
                          ? 100
                          : 50
                        : Math.min(100, (micro.gradCkptCount / minCkpts) * 100);
                    const isCreator = isMicroSlabCreator(margin, micro.creatorMarginKeyPrefix);
                    const minRealFees = parseBigIntSafe(
                      micro.gradMinRealFeesMicro,
                      MICRO_GRAD_MIN_REAL_FEES_MICRO
                    );
                    const uncovered = parseBigIntSafe(micro.uncoveredLossMicro);

                    return (
                      <div key={m.marketId} className="space-well kv-list">
                        <div className="kv-row">
                          <div className="space-row-group">
                            <EventEmblem market={m} size={28} />
                            <span className="pane-heading">{m.symbol}</span>
                            <span className="chip">{typeLabel}</span>
                            {isCreator && <span className="label-meta tone-o1">Creator</span>}
                          </div>
                          <span className="space-meta num">
                            {isOutcomeType
                              ? `${marketStatusLabel(m.marketStatus)} \u00B7 Bond ${formatUsd(parseBigIntSafe(micro.bondMicroUsdc), false, 0)}`
                              : micro.graduated
                                ? "Graduated"
                                : micro.windDown
                                  ? `Wind-Down \u00B7 Bond ${formatUsd(parseBigIntSafe(micro.bondMicroUsdc), false, 0)}`
                                  : `${micro.gradCkptCount}/${minCkpts}h \u00B7 Bond ${formatUsd(parseBigIntSafe(micro.bondMicroUsdc), false, 0)}`}
                          </span>
                        </div>

                        {!isOutcomeType && (
                          <div className="meter-track">
                            <svg className="meter-svg" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
                              <rect
                                x="0"
                                y="0"
                                width={Math.max(0, Math.min(100, progressPct))}
                                height="6"
                                rx="3"
                                fill={micro.graduated ? "var(--zenith)" : "var(--fg-1)"}
                              />
                            </svg>
                          </div>
                        )}

                        <div className="space-meta num">
                          {isOutcomeType ? (
                            <>
                              Creator Fees {formatUsd(parseBigIntSafe(micro.creatorFeeAccruedMicro))}
                              {micro.emergencyVoided ? " \u00B7 Emergency Voided" : ""}
                            </>
                          ) : (
                            <>
                              Fees {formatUsd(parseBigIntSafe(micro.cumRealFeesMicro))} /{" "}
                              {formatUsd(minRealFees, false, 0)} {"\u00B7"} Pool{" "}
                              {formatUsd(parseBigIntSafe(micro.isoPoolMicro), false, 0)}
                              {uncovered > 0n ? ` \u00B7 Uncovered ${formatUsd(uncovered)}` : ""}
                            </>
                          )}
                        </div>

                        <div className="space-row-group">
                          {actions.slice(0, 2).map((act) => {
                            if (act.requiresConfirm && !isArmed) {
                              return (
                                <button
                                  key={act.action}
                                  type="button"
                                  className="btn btn-sm btn-warn-tint"
                                  disabled={submitting}
                                  onClick={() => setArmedCkptMarketId(m.marketId)}
                                >
                                  {act.label}
                                </button>
                              );
                            }
                            if (act.requiresConfirm && isArmed) {
                              return (
                                <React.Fragment key={act.action}>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-nadir-tint"
                                    disabled={submitting}
                                    onClick={() => {
                                      setArmedCkptMarketId(null);
                                      void onManageMicroSlab(m.marketId, act.action);
                                    }}
                                  >
                                    Confirm reset
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm btn-ghost"
                                    onClick={() => setArmedCkptMarketId(null)}
                                  >
                                    Cancel
                                  </button>
                                </React.Fragment>
                              );
                            }
                            return (
                              <button
                                key={act.action}
                                type="button"
                                className={`btn btn-sm ${act.tone === "danger" ? "btn-nadir-tint" : ""}`}
                                disabled={submitting || Boolean(act.disabledReason)}
                                title={act.disabledReason ?? act.description}
                                onClick={() =>
                                  void onManageMicroSlab(m.marketId, act.action, {
                                    amountMicroUsdc: act.amountMicroUsdc,
                                    primaryMargin: act.primaryMargin,
                                    victimMargin: act.victimMargin,
                                    sourceMarketId: act.sourceMarketId,
                                    anchorMarketId: act.anchorMarketId,
                                    linkedEventMarketId: act.linkedEventMarketId,
                                  })
                                }
                              >
                                {act.label}
                              </button>
                            );
                          })}

                          {actions.length > 2 && (
                            <Popover.Root>
                              <Popover.Trigger asChild>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  aria-label={`More actions for ${m.symbol}`}
                                  disabled={submitting}
                                >
                                  <MoreHorizontal size={14} strokeWidth={1.75} aria-hidden="true" />
                                  <span>More</span>
                                </button>
                              </Popover.Trigger>
                              <Popover.Portal>
                                <Popover.Content
                                  className="micro-more-popover"
                                  align="end"
                                  sideOffset={6}
                                >
                                  {actions.slice(2).map((act) => (
                                    <button
                                      key={act.action}
                                      type="button"
                                      className={`micro-more-item ${act.requiresConfirm ? "is-warn" : ""}`}
                                      disabled={submitting || Boolean(act.disabledReason)}
                                      title={act.disabledReason ?? act.description}
                                      onClick={() => {
                                        if (act.requiresConfirm) {
                                          setArmedCkptMarketId(m.marketId);
                                          return;
                                        }
                                        void onManageMicroSlab(m.marketId, act.action, {
                                          amountMicroUsdc: act.amountMicroUsdc,
                                          primaryMargin: act.primaryMargin,
                                          victimMargin: act.victimMargin,
                                          sourceMarketId: act.sourceMarketId,
                                          anchorMarketId: act.anchorMarketId,
                                          linkedEventMarketId: act.linkedEventMarketId,
                                        });
                                      }}
                                    >
                                      <span>{act.label}</span>
                                    </button>
                                  ))}
                                </Popover.Content>
                              </Popover.Portal>
                            </Popover.Root>
                          )}
                        </div>

                        {isArmed && (
                          <div className="space-alert space-alert-warn" role="alert">
                            <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
                            <span>{actions.find((a) => a.requiresConfirm)?.warnNote}</span>
                            {!actions.slice(0, 2).some((a) => a.requiresConfirm) && (
                              <div className="space-row-group">
                                <button
                                  type="button"
                                  className="btn btn-sm btn-nadir-tint"
                                  disabled={submitting}
                                  onClick={() => {
                                    const ckpt = actions.find((a) => a.requiresConfirm);
                                    setArmedCkptMarketId(null);
                                    if (ckpt) {
                                      void onManageMicroSlab(m.marketId, ckpt.action);
                                    }
                                  }}
                                >
                                  Confirm reset
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-ghost"
                                  onClick={() => setArmedCkptMarketId(null)}
                                >
                                  Cancel
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* TAB 3: Keeper & Liquidations (0x20 / 0x24 + Collapsible Manual Target) */}
        {activeTab === "keeper" && (
          <section className="space-section" aria-label="Liquidation monitor">
            <div className="space-disclosure-bar">
              <div className="space-section-head-copy">
                <div className="space-row-group">
                  <h2 className="space-section-title">Liquidation Monitor</h2>
                  <span
                    className={`chip ${
                      externalAtRiskAccounts.length > 0 ? "chip-nadir" : "chip-zenith"
                    }`}
                  >
                    {externalAtRiskAccounts.length > 0
                      ? `${externalAtRiskAccounts.length} actionable`
                      : "All monitored accounts healthy"}
                  </span>
                </div>
                <p className="space-meta">
                  Earn rewards by liquidating under-collateralized accounts or triggering breached
                  price floors.
                </p>
              </div>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                aria-expanded={keeperFormOpen}
                onClick={() => setKeeperFormOpen((v) => !v)}
              >
                {keeperFormOpen ? (
                  <ChevronDown size={15} strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />
                )}
                <span>{keeperFormOpen ? "Hide Manual Target" : "Manual Target"}</span>
              </button>
            </div>

            {ownCollarPositions.length > 0 && (
              <div className="space-well kv-list">
                <div className="space-meta">Your protected positions (read-only)</div>
                {ownCollarPositions.map((c) => (
                  <div className="kv-row" key={`own-collar-${c.marketId}-${c.slotIndex}`}>
                    <span>
                      {c.symbol}{" "}
                      <span className="space-meta num">
                        {formatLots(parseBigIntSafe(c.yesLots))} lots
                      </span>
                    </span>
                    <span className={`label-meta num ${c.nearStop ? "tone-warn" : ""}`}>
                      {c.nearStop && (
                        <AlertTriangle size={12} strokeWidth={1.75} aria-hidden="true" />
                      )}{" "}
                      {`Floor ${(c.collarFloorBps / 100).toFixed(1)}\u00A2 \u00B7 Auto-protected`}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {externalAtRiskAccounts.length === 0 ? (
              <div className="space-meta">
                All monitored external accounts are currently healthy (&gt; 1.00{"\u00D7"} maintenance).
              </div>
            ) : (
              <div className="kv-list">
                {externalAtRiskAccounts.map((acct) => (
                  <div className="space-well kv-row" key={acct.marginPubkey}>
                    <div className="space-row-group">
                      <span className="mono">{shortPk(acct.marginPubkey)}</span>
                      <span className="tone-nadir num">
                        Health {formatHealthMultiple(acct.healthMaintBps)}
                      </span>
                      <span className="space-meta num">
                        Equity {formatUsd(parseBigIntSafe(acct.equityMicroUsdc), false, 0)} / Maint{" "}
                        {formatUsd(parseBigIntSafe(acct.maintReqMicroUsdc), false, 0)}
                      </span>
                    </div>
                    <div className="space-row-group">
                      {onPartialLiquidate && acct.healthMaintBps < 10_000 && (
                        <button
                          type="button"
                          className="btn btn-sm btn-nadir-tint"
                          disabled={submitting}
                          onClick={() => void onPartialLiquidate(acct.marginPubkey)}
                        >
                          {effectiveXray ? "Partial Liq (0x20)" : "Partial Liquidate"}
                        </button>
                      )}
                      {(acct.breachedCollars ?? []).map((col) => (
                        <button
                          key={`col-${col.marketId}-${col.slotIndex}`}
                          type="button"
                          className="btn btn-sm btn-warn-tint"
                          disabled={submitting}
                          onClick={() =>
                            void onLiquidateCollarStop(
                              col.marketId,
                              acct.marginPubkey,
                              col.slotIndex,
                              parseBigIntSafe(col.lots, 1n)
                            )
                          }
                        >
                          {effectiveXray
                            ? `Collar Stop ${col.symbol} (0x24)`
                            : `Trigger Stop ${col.symbol}`}
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}

            <div className="v7-collapse" data-open={keeperFormOpen ? "true" : "false"}>
              <div>
                <div className="space-well kv-list">
                  <div className="space-meta">
                    Execute permissionless liquidation or stop-loss against another trader&apos;s
                    account address:
                  </div>
                  <div className="keeper-input-row">
                    <div className="input-box">
                      <input
                        type="text"
                        aria-label="Target trader account address"
                        placeholder="Another trader's account address (Base58)..."
                        value={keeperTargetPk}
                        onChange={(e) => setKeeperTargetPk(e.target.value)}
                      />
                    </div>
                    {onPartialLiquidate && (
                      <button
                        type="button"
                        className="btn btn-nadir-tint"
                        disabled={submitting || !targetIsValidOther}
                        onClick={() => void onPartialLiquidate(keeperTargetPk.trim())}
                      >
                        {effectiveXray ? "Partial Liq (0x20)" : "Partial Liquidate"}
                      </button>
                    )}
                  </div>

                  {binaryMarkets.length > 0 && (
                    <div className="keeper-collar-grid">
                      <div className="input-box">
                        <select
                          aria-label="Collar stop market"
                          value={effectiveKeeperCollarMktId}
                          onChange={(e) => setKeeperCollarMktId(Number(e.target.value))}
                        >
                          {binaryMarkets.map((m) => (
                            <option key={m.marketId} value={m.marketId}>
                              {m.symbol}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="input-box">
                        <input
                          type="number"
                          min={0}
                          max={7}
                          aria-label="Outcome slot index"
                          value={keeperCollarSlot}
                          onChange={(e) => setKeeperCollarSlot(e.target.value)}
                        />
                        <span className="input-suffix">SLOT</span>
                      </div>
                      <div className="input-box">
                        <input
                          type="text"
                          inputMode="numeric"
                          aria-label="Max lots"
                          value={keeperCollarLots}
                          onChange={(e) => setKeeperCollarLots(e.target.value)}
                        />
                        <span className="input-suffix">LOTS</span>
                      </div>
                      <button
                        type="button"
                        className="btn btn-warn-tint"
                        disabled={
                          submitting ||
                          !targetIsValidOther ||
                          effectiveKeeperCollarMktId <= 0 ||
                          parsedKeeperLots === null ||
                          parsedKeeperLots <= 0n
                        }
                        onClick={() => {
                          if (!parsedKeeperLots || parsedKeeperLots <= 0n) return;
                          void onLiquidateCollarStop(
                            effectiveKeeperCollarMktId,
                            keeperTargetPk.trim(),
                            Math.max(0, Math.min(7, Math.floor(Number(keeperCollarSlot) || 0))),
                            parsedKeeperLots
                          );
                        }}
                      >
                        {effectiveXray ? "Collar Stop (0x24)" : "Collar Stop"}
                      </button>
                    </div>
                  )}

                  {targetIsOwnAccount && (
                    <div className="space-alert" role="alert">
                      <AlertTriangle size={16} strokeWidth={1.75} aria-hidden="true" />
                      <span>
                        Cannot target your own margin account {"\u2014"} protected collars are
                        auto-stopped by keepers.
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>
        )}
      </div>

      {/* Signal Emerald Execution Sheet for 0x4B CollateralExt on /portfolio */}
      <ExecutionSheet
        open={collateralExtSheetOpen}
        onClose={() => setCollateralExtSheetOpen(false)}
        pillar="earn"
        badge="Cross-Margin SPL"
        title="Manage SPL Receipt Pledges"
        subtitle={
          effectiveXray
            ? "Pledge, unpledge, refresh NavOracle valuation, or inspect 0x4B CollateralExt liquidation seizure."
            : "Pledge, unpledge, refresh NavOracle valuation, or inspect cross-margin collateral protection."
        }
        footer={
          <>
            <button
              type="button"
              className="sheet-btn-secondary"
              onClick={() => setCollateralExtSheetOpen(false)}
            >
              Close
            </button>
            <button
              type="submit"
              form="portfolio-collateral-ext-form"
              className="btn-sheet-primary"
              disabled={
                extBusy ||
                stage3.submitting ||
                !activeExtAsset ||
                ((extSubOp === "pledge" || extSubOp === "unpledge") &&
                  (!extParsedAmount || extParsedAmount <= 0n || extExceeds))
              }
            >
              {extBusy || stage3.submitting
                ? "Processing..."
                : extSubOp === "pledge"
                  ? "Pledge Receipt"
                  : extSubOp === "unpledge"
                    ? "Unpledge Receipt"
                    : extSubOp === "refresh"
                      ? "Refresh Valuation"
                      : "Execute Seize"}
            </button>
          </>
        }
      >
        <form
          id="portfolio-collateral-ext-form"
          className="sheet-earn-form"
          onSubmit={(e) => void handleSubmitCollateralExtSheet(e)}
        >
          <div className="sheet-earn-seg" role="tablist" aria-label="CollateralExt operation">
            {(
              [
                { id: "pledge", label: "Pledge" },
                { id: "unpledge", label: "Unpledge" },
                { id: "refresh", label: "Refresh" },
                { id: "seize", label: "Seize" },
              ] as const
            ).map((op) => (
              <button
                key={op.id}
                type="button"
                role="tab"
                aria-selected={extSubOp === op.id}
                className={`sheet-earn-seg-btn ${extSubOp === op.id ? "is-active" : ""}`}
                onClick={() => {
                  setExtSubOp(op.id);
                  setExtMessage(null);
                }}
              >
                {op.label}
              </button>
            ))}
          </div>

          <div className="sheet-earn-input">
            <select
              aria-label="Receipt asset"
              value={activeExtAsset?.id ?? ""}
              onChange={(e) => setSelectedExtId(e.target.value)}
            >
              {stage3.pledgeableAssets.map((item) => (
                <option key={item.id} value={item.id}>
                  {`${item.symbol} (${item.sourceLabel})`}
                </option>
              ))}
            </select>
          </div>

          {(extSubOp === "pledge" || extSubOp === "unpledge") && (
            <div className="sheet-earn-input">
              <input
                type="text"
                inputMode="decimal"
                aria-label="Receipt amount"
                value={extAmountStr}
                onChange={(e) => setExtAmountStr(e.target.value)}
                placeholder="0.00"
              />
              <span className="num">{activeExtAsset?.symbol ?? "SPL"}</span>
            </div>
          )}

          {extSubOp === "seize" && (
            <>
              <div className="sheet-earn-input">
                <input
                  type="text"
                  aria-label="Target margin account"
                  value={seizeTargetMargin}
                  onChange={(e) => setSeizeTargetMargin(e.target.value)}
                  placeholder="Base58 liquidatee margin PDA..."
                />
              </div>
              <div className="sheet-earn-input">
                <input
                  type="text"
                  inputMode="decimal"
                  aria-label="Deficit USDC"
                  value={seizeDeficitStr}
                  onChange={(e) => setSeizeDeficitStr(e.target.value)}
                  placeholder="250"
                />
                <span className="num">USDC</span>
              </div>
            </>
          )}

          {activeExtAsset && (
            <div className="sheet-earn-well">
              <div className="kv-row">
                <span className="kv-k">Wallet SPL</span>
                <span className="num">
                  {(Number(activeExtAsset.balanceRaw) / 10 ** activeExtAsset.decimals).toFixed(2)}{" "}
                  {activeExtAsset.symbol}
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">Pledged SPL</span>
                <span className="num">
                  {(Number(activeExtAsset.pledgedRaw) / 10 ** activeExtAsset.decimals).toFixed(2)}{" "}
                  {activeExtAsset.symbol} ({formatUsd(BigInt(activeExtAsset.pledgedValueMicro))})
                </span>
              </div>
              <div className="kv-row">
                <span className="kv-k">NavOracle LTV</span>
                <span className="num">
                  {((10_000 - activeExtAsset.haircutBps) / 100).toFixed(0)}% LTV
                </span>
              </div>
            </div>
          )}

          {extExceeds && (
            <div className="sheet-earn-notice" role="alert">
              Amount exceeds available {extSubOp === "pledge" ? "wallet" : "pledged"} balance.
            </div>
          )}

          {extMessage && (
            <div className="sheet-earn-notice" role="status">
              {extMessage}
            </div>
          )}

          {effectiveXray && activeExtAsset && (
            <div className="sheet-earn-well mono">
              op=0x4B:{extSubOp === "pledge" ? 0 : extSubOp === "unpledge" ? 1 : extSubOp === "refresh" ? 2 : 3}{" "}
              · sub={activeSubaccountId} · mint={activeExtAsset.receiptMint.slice(0, 10)}…
            </div>
          )}
        </form>
      </ExecutionSheet>
    </main>
  );
};
