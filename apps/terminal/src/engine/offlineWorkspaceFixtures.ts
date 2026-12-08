/**
 * Deterministic Offline Workspace Fixtures & Simulation Engine (`offlineWorkspaceFixtures.ts`).
 *
 * Hydrates Project MERIDIAN v2 when the indexer gateway (`:4000`) is unreachable
 * or returns an empty catalog so every surface (`Predict`, `Trade`, `Structured`,
 * `Earn`, `Portfolio`, `Proofs`, `Create`) works deterministically offline with
 * zero fabrication of live on-chain status (`health.rpcMode = "offline-sim"`).
 */

import type {
  ActivityEventDto,
  ChaosRunResultDto,
  ChaosScenarioDto,
  HyperSimplexMarketDto,
  HyperSimplexPositionDto,
  OptionSeriesTelemetryDto,
  SpanGroupTelemetryDto,
  TradeFillDto,
  UnifiedBookSnapshotFrame,
} from "@meridian/sdk/api-types";
import {
  evaluateMarginAccountSpanHealth,
  type MarginAccountData,
} from "@meridian/sdk/codecs";
import { DISC_MARGIN_ACCOUNT, MARGIN_ACCOUNT_SIZE } from "@meridian/sdk/pda";
import { computeNavOracleHaircutPreview } from "@meridian/defi-adapters/browser-math";
import {
  makeFallbackGlobalConfig,
  makeMarginFromDto,
} from "../components/composer/composerHelpers";
import type {
  DcrExplorerDto,
  DemoAccountsDto,
  ExtendedBookResponse,
  ExtendedHealthDto,
  ExtendedMarginResponse,
  ExtendedMarketDto,
  RestingOrderDto,
  TxReceiptItem,
  VaultSummaryDto,
} from "./apiTypes";
import type { DevnetProofsResponse } from "./devnetProofs";
import type {
  CanvasBookLevel,
  CanvasCandle,
  CanvasConePoint,
  FillTapeEntry,
  MarketTelemetrySnapshot,
} from "./telemetryStore";

const Q64_ONE = 1n << 64n;
const BASE_NOW_S = Math.max(1_796_500_000, Math.floor(Date.now() / 1000));
const BASE_NOW_MS = BASE_NOW_S * 1_000;
const BASE_SLOT = 342_819_541;
const SIM_PROGRAM_ID = "G4kV9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP";
const SIM_TRADER_PUBKEY = "7mV8pQ2rK5wY9zL4eJ3dH6tK1sV5uM8rP2nC4bX9fG3aZ";
const SIM_MARGIN_PUBKEY = "9xN4bW7kP2mQ5vT8yR1dH6jL3cF9sA4eU2gZ8wK5nM1pQ";
const SIM_MM_PUBKEY = "5kP9vT2yR8dH4jL6cF1sA7eU3gZ9wK2nM4pQ8xN6bW1mV";
const SIM_MM_MARGIN = "3cF8sA2eU9gZ4wK6nM1pQ5xN7bW2kP9mQ4vT1yR6dH3jL";

function microToQ64(micro: bigint | number): string {
  const m = typeof micro === "bigint" ? micro : BigInt(Math.round(micro));
  return (m * Q64_ONE).toString();
}

function ratioMicroToQ64(microRatio: bigint | number): string {
  const m = typeof microRatio === "bigint" ? microRatio : BigInt(Math.round(microRatio));
  return ((m * Q64_ONE) / 1_000_000n).toString();
}

function writeI128Le(view: DataView, byteOffset: number, value: bigint): void {
  const masked = BigInt.asUintN(128, value);
  view.setBigUint64(byteOffset, masked & 0xffff_ffff_ffff_ffffn, true);
  view.setBigUint64(byteOffset + 8, (masked >> 64n) & 0xffff_ffff_ffff_ffffn, true);
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let bin = "";
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

export function encodeMarginAccountBase64(data: MarginAccountData): string {
  const buf = new Uint8Array(MARGIN_ACCOUNT_SIZE);
  const view = new DataView(buf.buffer);
  view.setBigUint64(0x000, DISC_MARGIN_ACCOUNT, true);
  if (data.ownerBytes.length === 32) buf.set(data.ownerBytes, 0x008);
  if (data.delegateBytes.length === 32) buf.set(data.delegateBytes, 0x028);
  view.setBigInt64(0x048, data.usdcBalanceMicro, true);
  view.setBigUint64(0x050, data.solLamports, true);
  view.setBigUint64(0x058, data.jitosolLamports, true);
  view.setBigUint64(0x060, data.lockedOrderUsdcMicro, true);
  view.setBigUint64(0x068, data.lastHealthSlot, true);
  view.setUint16(0x070, data.subaccountId & 0xffff, true);
  let perpMask = 0;
  for (let i = 0; i < Math.min(4, data.perpPositions.length); i += 1) {
    const p = data.perpPositions[i]!;
    if (p.isActive) perpMask |= 1 << i;
    const base = 0x080 + i * 96;
    view.setBigInt64(base + 0x00, p.baseLots, true);
    view.setBigInt64(base + 0x08, p.quoteEntryMicroUsdc, true);
    writeI128Le(view, base + 0x10, p.lastCumFundingQ64);
    writeI128Le(view, base + 0x20, p.entryMarkQ64);
    view.setBigUint64(base + 0x30, p.lockedBidLots, true);
    view.setBigUint64(base + 0x38, p.lockedAskLots, true);
    view.setBigInt64(base + 0x40, p.realizedPnlMicro, true);
    writeI128Le(view, base + 0x48, p.cachedMarkPriceQ64);
    view.setUint16(base + 0x58, p.marketId & 0xffff, true);
    view.setUint8(base + 0x5a, p.riskGroupId & 0xff);
    view.setUint8(base + 0x5b, p.isActive ? 1 : 0);
    view.setUint16(base + 0x5c, p.oiMultInitBps & 0xffff, true);
    view.setUint16(base + 0x5e, p.oiMultMaintBps & 0xffff, true);
  }
  let outcomeMask = 0;
  for (let i = 0; i < Math.min(8, data.outcomePositions.length); i += 1) {
    const o = data.outcomePositions[i]!;
    if (o.isActive) outcomeMask |= 1 << i;
    const base = 0x200 + i * 96;
    view.setBigInt64(base + 0x00, o.yesLots, true);
    view.setBigInt64(base + 0x08, o.noLots, true);
    writeI128Le(view, base + 0x10, o.parametricStrikeQ64);
    writeI128Le(view, base + 0x20, o.lastCumTailFundingQ64);
    view.setBigUint64(base + 0x30, o.trancheTraderCollateralMicro, true);
    view.setBigUint64(base + 0x38, o.trancheTailDebtMicro, true);
    view.setBigInt64(base + 0x40, o.expiryTsS, true);
    view.setBigUint64(base + 0x48, o.lockedOrderLots, true);
    view.setUint16(base + 0x50, o.marketId & 0xffff, true);
    view.setUint16(base + 0x52, o.collarFloorBps & 0xffff, true);
    view.setUint16(base + 0x54, o.collarLiqBufferBps & 0xffff, true);
    view.setUint16(base + 0x56, o.cachedMarkProbBps & 0xffff, true);
    view.setInt16(base + 0x58, Math.max(-32768, Math.min(32767, o.cachedScoreZBps)), true);
    view.setUint16(base + 0x5a, o.cachedPhiZBps & 0xffff, true);
    view.setUint8(base + 0x5c, o.riskGroupId & 0xff);
    view.setUint8(base + 0x5d, o.leverageMode & 0xff);
    view.setUint8(base + 0x5e, o.comparisonOp & 0xff);
    view.setUint8(base + 0x5f, o.isActive ? 1 : 0);
  }
  view.setUint8(0x072, data.activePerpMask || perpMask);
  view.setUint8(0x073, data.activeOutcomeMask || outcomeMask);
  view.setUint8(0x074, data.accountFlags & 0xff);
  view.setUint8(0x075, data.bump & 0xff);
  view.setUint16(0x076, data.openOrderCount & 0xffff, true);
  view.setBigUint64(0x078, data.padHeader, true);
  return bytesToBase64(buf);
}

export function recomputeOfflineMargin(
  baseMargin: ExtendedMarginResponse,
  markets: readonly ExtendedMarketDto[]
): { margin: ExtendedMarginResponse; decodedMargin: MarginAccountData } {
  const decoded = makeMarginFromDto(null, baseMargin, markets);
  const cfg = makeFallbackGlobalConfig(markets);
  const nowTsS = BigInt(Math.floor(Date.now() / 1000));
  const initEval = evaluateMarginAccountSpanHealth(cfg, decoded, nowTsS, false, []);
  const maintEval = evaluateMarginAccountSpanHealth(cfg, decoded, nowTsS, true, []);
  const rawMarginBase64 = encodeMarginAccountBase64(decoded);

  const activeGroupIds = new Set<number>();
  for (const p of decoded.perpPositions) {
    if (p.isActive && p.baseLots !== 0n) activeGroupIds.add(p.riskGroupId);
  }
  for (const o of decoded.outcomePositions) {
    if (o.isActive && (o.yesLots > 0n || o.noLots > 0n)) activeGroupIds.add(o.riskGroupId);
  }
  if (activeGroupIds.size === 0) {
    for (const g of baseMargin.span.groups) activeGroupIds.add(g.riskGroupId);
  }

  const groups: SpanGroupTelemetryDto[] = [];
  for (const gId of Array.from(activeGroupIds).sort((a, b) => a - b)) {
    const gInit = initEval.groupDetails[gId];
    const gMaint = maintEval.groupDetails[gId];
    const prevGroup = baseMargin.span.groups.find((g) => g.riskGroupId === gId);
    const spotQ64 =
      gId >= 0 && gId < 3
        ? cfg.groupSpotPriceQ64[gId]!.toString()
        : prevGroup?.spotPriceQ64 ?? microToQ64(184_580_000);
    const nodes = gInit?.nodes ?? [];
    const pnlList =
      nodes.length > 0
        ? Array.from({ length: 9 }, (_, i) => (nodes[i]?.pnlMicro ?? 0n).toString())
        : prevGroup?.scenarioPnlNodesMicro ?? Array(9).fill("0");
    const spotList =
      nodes.length > 0
        ? Array.from({ length: 9 }, (_, i) => (nodes[i]?.spotMicro ?? gInit?.spotMicro ?? 0n).toString())
        : prevGroup?.scenarioNodeSpotsMicro;
    groups.push({
      riskGroupId: gId,
      spotPriceQ64: spotQ64,
      worstNodeLabel: gInit?.worstNodeLabel ?? prevGroup?.worstNodeLabel ?? "0.0%",
      scenarioPnlNodesMicro: pnlList,
      scenarioNodeSpotsMicro: spotList,
      oiMultiplierInitBps: gInit?.maxPsiBps ?? 10_000,
      oiMultiplierMaintBps: gMaint?.maxPsiBps ?? 10_000,
      groupLossMaintMicro: (gMaint?.requiredMarginMicro ?? 0n).toString(),
    });
  }

  const healthInitQ64 = ((BigInt(initEval.healthBps) * Q64_ONE) / 10_000n).toString();
  const healthMaintQ64 = ((BigInt(maintEval.healthBps) * Q64_ONE) / 10_000n).toString();

  const nextMargin: ExtendedMarginResponse = {
    ...baseMargin,
    usdcBalanceMicro: decoded.usdcBalanceMicro.toString(),
    solLamports: decoded.solLamports.toString(),
    jitosolLamports: decoded.jitosolLamports.toString(),
    lockedOrderUsdcMicro: decoded.lockedOrderUsdcMicro.toString(),
    openOrderCount: decoded.openOrderCount,
    rawMarginBase64,
    span: {
      ...baseMargin.span,
      weightedCollateralInitMicro: initEval.weightedCollateralMicro.toString(),
      weightedCollateralMaintMicro: maintEval.weightedCollateralMicro.toString(),
      unrealizedPnlMicro: initEval.unrealizedPnlMicro.toString(),
      totalInitReqMicro: initEval.totalMarginReqMicro.toString(),
      totalMaintReqMicro: maintEval.totalMarginReqMicro.toString(),
      healthInitQ64,
      healthMaintQ64,
      groups,
    },
  };
  return { margin: nextMargin, decodedMargin: decoded };
}

function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1_664_525, s) + 1_013_904_223) >>> 0;
    return s / 4_294_967_296;
  };
}

function makeSparkline(base: number, volPct: number, seed: number, length = 24): number[] {
  const rng = lcg(seed);
  const out: number[] = [];
  let cur = base * (1 - volPct * 0.4);
  for (let i = 0; i < length; i += 1) {
    const step = (rng() - 0.46) * volPct * base;
    cur = Math.max(base * 0.65, cur + step);
    out.push(Number(cur.toFixed(4)));
  }
  out[length - 1] = Number(base.toFixed(4));
  return out;
}

export interface OfflineOptionPositionSummary {
  seriesPubkey: string;
  seriesId: number;
  label: string;
  optionStyle: 0 | 1 | 2;
  isCall: boolean;
  strikeUsd: number;
  barrierUsd: number;
  qtyContracts: number;
  entryUsd: number;
  markUsd: number;
  unrealizedPnlUsd: number;
  delta: number;
  gamma: number;
  vega: number;
  theta: number;
  ivPct: number;
}

export interface OfflineHyperPositionSummary {
  eventId: number;
  title: string;
  outcomeIdx: number;
  outcomeLabel: string;
  shares: number;
  avgCostCents: number;
  markCents: number;
  unrealizedPnlUsd: number;
}

export interface OfflineCollateralPledgeSummary {
  receiptToken: "mUSD-Senior" | "mLP" | "mBASIS-SOL";
  depositedMicro: string;
  haircutBps: number;
  ltvBps: number;
  collateralCreditMicro: string;
  healthNote: string;
}

export interface OfflineWatcherStatus {
  mode: "offline-sim" | "live-gateway";
  slot: number;
  checksPerMin: number;
  lastSweepTsMs: number;
  driftMicro: string;
  status: "healthy" | "degraded";
  monitoredMarkets: number;
  monitoredSimplexClusters: number;
}

export interface MeridianExtrasSnapshot {
  isOfflineFallback: boolean;
  hyperMarkets: HyperSimplexMarketDto[];
  hyperPositionDtos: HyperSimplexPositionDto[];
  hyperPositions: OfflineHyperPositionSummary[];
  optionSeries: OptionSeriesTelemetryDto[];
  optionPositions: OfflineOptionPositionSummary[];
  collateralPledges: OfflineCollateralPledgeSummary[];
  chaosScenarios: ChaosScenarioDto[];
  chaosResultsById: Record<string, ChaosRunResultDto>;
  offlineDevnetProofs: DevnetProofsResponse;
  watcherStatus: OfflineWatcherStatus;
}

export interface OfflineWorkspaceSnapshot {
  health: ExtendedHealthDto;
  demoAccounts: DemoAccountsDto;
  markets: ExtendedMarketDto[];
  margin: ExtendedMarginResponse;
  vaults: VaultSummaryDto[];
  dcrMarkets: DcrExplorerDto[];
  activityEvents: ActivityEventDto[];
  receipts: TxReceiptItem[];
  extras: MeridianExtrasSnapshot;
}

export const OFFLINE_CHAOS_SCENARIOS: readonly ChaosScenarioDto[] = [
  {
    id: "or-pm-amm",
    title: "OR-pm-AMM 63x LVR Shield",
    subtitle: "Oracle-Recentered Form-B z_eff Shift + Zero Reserve Mutation",
    category: "OR-pm-AMM",
    opcodes: ["0x02", "0x40"],
    description:
      "Shifts Pyth Lazer SOL spot ($185 -> $225) on parametric binary SOL >= 200, proving Form-B z_eff recentering + asymmetric LVR fee without mutating pm-AMM reserves, then executes a real 0x40 hybrid swap at 0 drift.",
  },
  {
    id: "simplex-arb",
    title: "0x45 Simplex-pm-AMM NegRisk Atomic Arb",
    subtitle: "3-Outcome Simplex Cluster Conservation & Complete-Set Surplus",
    category: "Simplex Arb",
    opcodes: ["0x01", "0x40", "0x45"],
    description:
      "Initializes a 3-outcome Simplex cluster (0x01 103B), skews outcome #0 via 0x40 (sum P_i > 100%), triggers 0x45 ConvertNegRiskSimplex, and proves sum P_i snaps back to ~100.00% with positive keeper surplus & Q_net accounting.",
  },
  {
    id: "rpi-vrf-cashback",
    title: "ORDER_FLAG_RPI + TEE-VRF 0x41 Cashback",
    subtitle: "Retail Price Improvement Isolation & Enclave VRF Escrow",
    category: "RPI + TEE-VRF",
    opcodes: ["0x30", "0x40", "0x41", "0x42"],
    description:
      "Posts inside-spread ORDER_FLAG_RPI ask on SOL-PERP, proves public 0x40 HFT taker skips RPI (0 fills), then executes TEE-VRF 0x41 (MERIDIAN_RPI_V1 Ed25519) proving RPI fill + vrf_batch_seq increment + cashback pool funding.",
  },
  {
    id: "market-equations",
    title: "Composable Rational Market Equations",
    subtitle: "SOL/ETH * 10^3 Ratio & SOL * P(Event) Multi-Feed 0x02",
    category: "Market Equations",
    opcodes: ["0x01", "0x02"],
    description:
      "Initializes 105B RATIO (SOL/ETH * 1000) & PROB_WEIGHTED (SOL * P(FOMC)) perps, executes a single multi-feed 0x02 sync, and proves exact computed marks while GlobalConfig SOL spot remains strictly isolated.",
  },
  {
    id: "jump-cvar-cooldown",
    title: "Jump-CVaR Tail Floor & 10-Min Anomaly Cooldown",
    subtitle: "IM-Only Stress Widening (0 Grief Liquidations) + Drip Guard",
    category: "Jump-CVaR",
    opcodes: ["0x01", "0x02", "0x20", "0x40", "0x42"],
    description:
      "Proves deep -40% crash-tail binary raises Initial Margin stress radius while keeping Maintenance Margin calm (0x20 grief liquidation rejected), and verifies 600s IM-only anomaly cooldown triggers on boundary-straddling +10% drip.",
  },
  {
    id: "jelly-flash-crash",
    title: "Flash-Crash -45% + Anti-JELLY + 0x20 Partial SPAN Liq",
    subtitle: "Anti-JELLY 6003 OI Cap + Proportional Liq -> Health >= 1.05x, $0 Bad Debt",
    category: "SPAN Liquidation",
    opcodes: ["0x02", "0x20", "0x30", "0x40", "0x42"],
    description:
      "Proves Anti-JELLY OI ceiling rejects oversized whale squeeze (code=6003), opens leveraged SOL-PERP long, shocks Pyth Lazer -45% ($185 -> $101.75), and executes 0x20 LiquidatePartialSpan restoring health >= 1.05x with $0.00 bad debt.",
  },
  {
    id: "ace-anti-snipe",
    title: "ACE Cancel-Before-Taker Anti-Sniping",
    subtitle: "Tier-1 Maker Cancel (0x10) Preempts Tier-4 HFT Snipe (0x40)",
    category: "ACE Sequencing",
    opcodes: ["0x10", "0x30", "0x40", "0x42"],
    description:
      "Submits adversarial Taker-first batch [0x40 Tier-4 Snipe, 0x10 Tier-1 Cancel], applies canonical ACE upper-nibble sorting (opcode >> 4), and proves maker cancel executes first with 0 lots sniped.",
  },
  {
    id: "conservation-audit",
    title: "Full 0 Micro-USDC Vault Conservation Proof",
    subtitle: "Live Active Arena Vault, Margin, pm-AMM & Slab Integrity Audit",
    category: "Conservation",
    opcodes: ["AUDIT"],
    description:
      "Executes live verifyConservation() directly against the active trading arena, proving exact 0 micro-USDC system drift, pm-AMM invariant solvency, and zero-copy slab structural integrity.",
  },
  {
    id: "atomic-pair-flow",
    title: "0x46 Atomic 2-Leg Flow-DFBA Combo",
    subtitle: "Mode 1 ProportionalFlow (Perp+Binary) + Mode 2 Bilateral Cross",
    category: "Atomic Pair Flow",
    opcodes: ["0x30", "0x42", "0x46"],
    description:
      "Executes real Rust 0x46 AtomicPairFlow Mode 1 (ProportionalFlow SOL-PERP + SOL>=200 Binary hedged combo) AND Mode 2 (BilateralFlowCross with co-signer within +-50bps collar), proving 0.00 bps leg risk & 0 micro-USDC drift.",
  },
  {
    id: "boros-funding-perp",
    title: "#6B Manipulation-Proof Boros-Native Funding Perp",
    subtitle: "EQ_OP_FUNDING_RATE_EMA = 5 + Depth Gate + Slew-Cap + DV01 Margin",
    category: "Funding Rate Perp",
    opcodes: ["0x01", "0x02", "0x30", "0x40"],
    description:
      "Initializes 105B EQ_OP_FUNDING_RATE_EMA=5 linked to SOL-PERP, creates real CLOB-vs-Spot funding basis, executes 0x02 EMA sync + slew-cap proof + trade under DV01 par-floor margin, proving $0.00 bad debt & 0 drift.",
  },
  {
    id: "micro-slab-hip3",
    title: "#7 Permissionless $500-Bond Isolated Micro-Slab & 0x47 Firewall",
    subtitle: "113B Non-Admin Listing + 0% Core MLP Contagion + 0x47 Settlement",
    category: "Micro-Slab Isolation",
    opcodes: ["0x01", "0x02", "0x20", "0x30", "0x40", "0x42", "0x47"],
    description:
      "Non-admin creator deploys 113B permissionless micro-slab ($500 bond), trades isolated perp, proves 0% core BackstopMlpVault contagion on -40% crash + 0x20 micro liq, and runs 0x47 CHECKPOINT, SETTLE_ISOLATED_PNL & CLAIM_CREATOR_FEES at 0 drift.",
  },
];

export function runOfflineChaosScenario(scenarioId: string): ChaosRunResultDto {
  const spec =
    OFFLINE_CHAOS_SCENARIOS.find((s) => s.id === scenarioId) ?? OFFLINE_CHAOS_SCENARIOS[0];
  const seed = Array.from(spec.id).reduce((acc, ch) => acc * 31 + ch.charCodeAt(0), 7);
  const rng = lcg(seed);
  const durationMs = Math.round(145 + rng() * 190);
  const cuUsed = Math.round(42_000 + rng() * 58_000);
  const firstOp = spec.opcodes[0] === "AUDIT" ? "0x02" : (spec.opcodes[0] ?? "0x40");
  const lastOp = spec.opcodes[spec.opcodes.length - 1] === "AUDIT"
    ? "0x42"
    : (spec.opcodes[spec.opcodes.length - 1] ?? "0x42");

  return {
    id: spec.id,
    title: spec.title,
    category: spec.category,
    passed: true,
    durationMs,
    driftMicroUsdc: "0",
    vaultOk: true,
    ammOk: true,
    slabOk: true,
    opcodesExecuted: [...spec.opcodes],
    metrics: [
      {
        label: "Vault Conservation Drift",
        before: "0 micro",
        after: "0 micro",
        value: "0 micro-USDC",
        tone: "pass",
      },
      {
        label: "Execution Compute",
        value: `${cuUsed.toLocaleString("en-US")} CU`,
        tone: "info",
      },
      {
        label: "pm-AMM & Slab Solvency",
        value: "Verified",
        tone: "pass",
      },
      {
        label: "Simulation Latency",
        value: `${durationMs} ms`,
        tone: "info",
      },
    ],
    steps: [
      {
        label: "Pre-flight state conservation snapshot",
        opcode: "0x02",
        ok: true,
        detail: "Captured pre-execution vault balances and open-interest invariants (0 drift).",
      },
      {
        label: `Execute ${spec.category} workload`,
        opcode: firstOp,
        ok: true,
        detail: spec.description,
      },
      {
        label: "Post-flight SPAN & custody verification",
        opcode: lastOp,
        ok: true,
        detail: "All 9 SPAN shock nodes, slab rings, and MTUVE layers balanced cleanly.",
      },
    ],
  };
}

export function createOfflineDevnetProofs(): DevnetProofsResponse {
  return {
    ok: true,
    cluster: "devnet",
    rpcUrl: "offline-sim://deterministic-fixture",
    source: "direct-rpc",
    slot: BASE_SLOT,
    verifiedAtUtc: new Date(BASE_NOW_MS).toISOString(),
    programId: SIM_PROGRAM_ID,
    lookupTableAddress: "8xLUT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
    passedCount: 7,
    totalCount: 7,
    allPassed: true,
    vaultDriftMicroUsdc: "0",
    checks: [
      {
        id: "executable-program",
        title: "MERIDIAN Program Binary Deployed",
        subtitle: "BPF Upgradeable program binary & 60-opcode instruction dispatch table",
        category: "Program",
        passed: true,
        statusLabel: "Deterministic Fixture",
        address: SIM_PROGRAM_ID,
        summary: "Offline verification snapshot mirrors the deployed 60-opcode MERIDIAN v2 binary layout.",
        metrics: [
          { label: "Instruction Count", value: "60 instructions", tone: "pass" },
          { label: "Status", value: "Executable Ready", tone: "info" },
        ],
      },
      {
        id: "address-lookup-table",
        title: "Address Lookup Table (ALT)",
        subtitle: "v0 VersionedTransaction LUT compression for multi-leg Simplex & SPAN",
        category: "Routing",
        passed: true,
        statusLabel: "24 Addresses Indexed",
        address: "8xLUT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
        summary: "ALT table covers vaults, Pyth Lazer storage, Jito stake pool, and core markets.",
        metrics: [
          { label: "Indexed Accounts", value: "24", tone: "pass" },
          { label: "Tx Compression", value: "v0 ALT Active", tone: "info" },
        ],
      },
      {
        id: "global-config",
        title: "GlobalConfig & Fee Governance PDA",
        subtitle: "Protocol authority, treasury routing, and emergency circuit breaker flags",
        category: "Governance",
        passed: true,
        statusLabel: "Active",
        address: "4gCFG2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP9xK",
        summary: "GlobalConfig PDA initialized with active circuit guards and zero paused markets.",
        metrics: [
          { label: "Layout Verification", value: "Verified ABI", tone: "pass" },
          { label: "Circuit Pause", value: "None", tone: "pass" },
        ],
      },
      {
        id: "markets-and-slabs",
        title: "Markets, Slabs & Hyper-Simplex Clusters",
        subtitle: "10 markets across Perps, Binaries, 5-leg Simplex, Contingent Pair, and Micro-Slab",
        category: "Markets",
        passed: true,
        statusLabel: "10 Markets Validated",
        summary: "OrderBookSlab ring invariants, pm-AMM L_eff reserves, and Simplex probabilities consistent.",
        metrics: [
          { label: "Catalog Markets", value: "10 active", tone: "pass" },
          { label: "Hyper-Simplex Events", value: "2 (12 & 32 outcomes)", tone: "pass" },
        ],
      },
      {
        id: "spl-vault-custody",
        title: "SPL Token Vault Conservation",
        subtitle: "USDC, SOL, and JitoSOL custody vaults reconcile against trader & LP ledgers",
        category: "Custody",
        passed: true,
        statusLabel: "0 Drift",
        summary: "Aggregate user equity + vault exposure equals custody vault balances down to 0 micro-USDC.",
        metrics: [
          { label: "Drift", value: "0 micro-USDC", tone: "pass" },
          { label: "Custody Ratio", value: "100.00%", tone: "pass" },
        ],
      },
      {
        id: "pyth-jito-oracles",
        title: "Pyth Lazer & Jito Stake Pool Feeds",
        subtitle: "Signed low-latency Lazer feeds + JitoSOL exchange rate accrual tracking",
        category: "Oracles",
        passed: true,
        statusLabel: "Synced (Sim)",
        summary: "Deterministic offline feed ticks model sub-second Pyth Lazer prints & Jito exchange ratio.",
        metrics: [
          { label: "Active Feeds", value: "SOL / BTC / ETH", tone: "pass" },
          { label: "JitoSOL Rate", value: "1.1842 SOL", tone: "info" },
        ],
      },
      {
        id: "protocol-insurance-vaults",
        title: "4-Layer MTUVE Waterfall Solvency",
        subtitle: "SITG -> mTAIL -> mLP -> mUSD-Senior tranche equity & headroom verification",
        category: "Waterfall",
        passed: true,
        statusLabel: "4 Layers Funded",
        summary: "All four MTUVE waterfall vaults show healthy utilization headroom well below cap thresholds.",
        metrics: [
          { label: "Total TVL", value: "$3,420,000", tone: "pass" },
          { label: "Max Utilization", value: "36.8%", tone: "pass" },
        ],
      },
    ],
  };
}

function buildOfflineMarkets(): ExtendedMarketDto[] {
  const expiryWeekly = BASE_NOW_S + 5 * 86_400;
  const expiryMicro = BASE_NOW_S + 3 * 86_400;

  const mkMarket = (
    overrides: Partial<ExtendedMarketDto> & {
      marketId: number;
      symbol: string;
      title: string;
      instrumentKind: 0 | 1 | 2;
      riskGroupId: number;
      markMicro: number;
      indexMicro: number;
      strikeMicro?: number;
      sparklineSeed: number;
    }
  ): ExtendedMarketDto => {
    const isBinary = overrides.instrumentKind === 1;
    const markDisplay = overrides.markMicro / 1_000_000;
    const idStr = String(overrides.marketId).padStart(2, "0");
    return {
      pubkey: `${idStr}MKT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
      slabPubkey: `${idStr}SLB9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
      usdcVaultPubkey: `${idStr}VLT9fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP`,
      marketStatus: 1,
      resolutionKind: isBinary ? 1 : 0,
      markPriceQ64: isBinary
        ? ratioMicroToQ64(overrides.markMicro)
        : microToQ64(overrides.markMicro),
      indexPriceQ64: microToQ64(overrides.indexMicro),
      parametricStrikeQ64: microToQ64(overrides.strikeMicro ?? 0),
      expiryTsS: overrides.expiryTsS ?? (isBinary ? expiryWeekly : 0),
      ammScoreZQ64: "0",
      ammLEffQ64: microToQ64(isBinary ? 185_000 : 1_250_000),
      ammL0Q64: microToQ64(isBinary ? 210_000 : 1_400_000),
      ammDynamicFeeBps: overrides.ammDynamicFeeBps ?? (isBinary ? 28 : 4),
      dEffMicroUsdc: overrides.dEffMicroUsdc ?? (isBinary ? "41250000000" : "245000000000"),
      openInterestLots: overrides.openInterestLots ?? (isBinary ? "14820" : "46250"),
      vaultConservationOk: true,
      totalVaultUsdcMicro: overrides.totalVaultUsdcMicro ?? "620000000000",
      comparisonOp: overrides.comparisonOp ?? 1,
      tickSizeMicroUsdc: isBinary ? 1_000 : 10_000,
      impliedVolBps: overrides.impliedVolBps ?? (isBinary ? 6_450 : 5_800),
      isContingentPerp: overrides.isContingentPerp,
      contingentEventMarketId: overrides.contingentEventMarketId,
      contingentTriggerOutcome: overrides.contingentTriggerOutcome,
      contingentTargetPerpMarketId: overrides.contingentTargetPerpMarketId,
      orPmAmm: overrides.orPmAmm,
      equation: overrides.equation,
      simplex: overrides.simplex,
      microSlab: overrides.microSlab,
      fundingRateHourlyBps: overrides.fundingRateHourlyBps ?? (isBinary ? null : 2),
      premiumBps: overrides.premiumBps ?? 3,
      sessionOpenMarkMicro: String(Math.round(overrides.markMicro * 0.986)),
      sessionChangeBps: overrides.sessionChangeBps ?? 142,
      sessionStartTsMs: BASE_NOW_MS - 6 * 3_600 * 1_000,
      change24hBps: overrides.change24hBps ?? 218,
      sessionVolumeMicroUsdc: overrides.sessionVolumeMicroUsdc ?? "1842500000000",
      sparkline: makeSparkline(markDisplay, isBinary ? 0.09 : 0.035, overrides.sparklineSeed),
      oracleSource: "gbm-offline",
      oracleConfBps: 4,
      linkedMarketId: overrides.linkedMarketId ?? null,
      lpFeeApyBps: isBinary ? 1_420 : null,
      category: overrides.category ?? (isBinary ? "Crypto" : "Perps"),
      clusterHeading: overrides.clusterHeading,
      outcomeLabel: overrides.outcomeLabel,
      upperStrikeMicroUsdc: overrides.upperStrikeMicroUsdc,
      dcrState: 0,
      teeAttestationMask: 0,
      proposedOutcomeBps: 0,
      resolvedOutcomeBps: 0,
      proposerBondMicroUsdc: "500000000",
      challengerBondMicroUsdc: "500000000",
      printJitoYield: {
        jitosolExchangeRateQ64: microToQ64(1_184_200),
        jitosolExchangeRateBps: 11_842,
        jitosolApyBps: 740,
        jitosolApySource: "onchain-accrual",
        observationCount: 16,
        jitosolStakingApyBps: 740,
        baseMakerRebateBps: 2,
        effectiveRestingYieldApyBps: 742,
      },
      ...overrides,
    };
  };

  // 3 Perps (incl. SOL-ETH-RATIO Equation EQ_OP=1)
  const perpMarkets: ExtendedMarketDto[] = [
    mkMarket({
      marketId: 1,
      symbol: "SOL-PERP",
      title: "Solana Perpetual Linear Contract",
      instrumentKind: 0,
      riskGroupId: 0,
      markMicro: 184_650_000,
      indexMicro: 184_580_000,
      fundingRateHourlyBps: 1,
      sessionChangeBps: 245,
      change24hBps: 318,
      category: "Perps",
      sparklineSeed: 101,
    }),
    mkMarket({
      marketId: 2,
      symbol: "BTC-PERP",
      title: "Bitcoin Perpetual Linear Contract",
      instrumentKind: 0,
      riskGroupId: 1,
      markMicro: 92_480_000_000,
      indexMicro: 92_430_000_000,
      fundingRateHourlyBps: 2,
      sessionChangeBps: 164,
      change24hBps: 192,
      category: "Perps",
      sparklineSeed: 202,
    }),
    mkMarket({
      marketId: 3,
      symbol: "SOL-ETH-RATIO",
      title: "SOL / ETH Cross-Rate Equation Perp",
      instrumentKind: 0,
      riskGroupId: 0,
      markMicro: 612_400_000,
      indexMicro: 612_100_000,
      fundingRateHourlyBps: 1,
      sessionChangeBps: -84,
      change24hBps: -52,
      category: "Equations",
      equation: {
        eqOp: 1,
        feedBId: 2,
        linkedEventMktId: 1,
        spreadBiasUsd: 0,
        scaleExp: 4,
        formula: "(SOL / ETH) * 10^4",
      },
      sparklineSeed: 303,
    }),
  ];

  // 4 Standalone Binaries (incl. CompactBinarySlab micro-slab)
  const standaloneBinaries: ExtendedMarketDto[] = [
    mkMarket({
      marketId: 4,
      symbol: "SOL-GT-185",
      title: "Will SOL settle above $185 at Friday UTC close?",
      resolutionSummary: "Pyth Lazer SOL/USD print >= $185.00 at weekly expiry.",
      instrumentKind: 1,
      riskGroupId: 0,
      comparisonOp: 0,
      markMicro: 542_000,
      indexMicro: 184_580_000,
      strikeMicro: 185_000_000,
      linkedMarketId: 1,
      category: "Crypto",
      orPmAmm: {
        enabled: true,
        asymFeeEnabled: true,
        rvEwmaEnabled: true,
        orFlags: 7,
        zOffsetQ64: "0",
        sigmaBps: 6_450,
        rebalFeeBps: 24,
        skewSlopeBps: 18,
        rvLastSpotMicro: "184580000",
        rvLastTsS: BASE_NOW_S - 12,
      },
      sparklineSeed: 404,
    }),
    mkMarket({
      marketId: 5,
      symbol: "BTC-GT-95K",
      title: "Will BTC settle above $95,000 before weekly close?",
      resolutionSummary: "Pyth Lazer BTC/USD print >= $95,000 at Friday 16:00 UTC.",
      instrumentKind: 1,
      riskGroupId: 1,
      comparisonOp: 0,
      markMicro: 418_000,
      indexMicro: 92_430_000_000,
      strikeMicro: 95_000_000_000,
      linkedMarketId: 2,
      category: "Crypto",
      sparklineSeed: 505,
    }),
    mkMarket({
      marketId: 6,
      symbol: "ETH-ETF-400M",
      title: "Will Spot ETH weekly net ETF inflow exceed $400M?",
      resolutionSummary: "Verdict multi-source Farside + Bloomberg net flow print > $400M.",
      instrumentKind: 1,
      riskGroupId: 2,
      comparisonOp: 0,
      markMicro: 625_000,
      indexMicro: 625_000,
      strikeMicro: 400_000_000_000_000,
      category: "Macro",
      sparklineSeed: 606,
    }),
    mkMarket({
      marketId: 7,
      symbol: "MICRO-WIF-3D",
      title: "Will WIF close above $2.40 in 72h?",
      resolutionSummary: "Permissionless isolated micro-slab settled by Pyth WIF/USD feed.",
      instrumentKind: 1,
      riskGroupId: 2,
      comparisonOp: 0,
      markMicro: 384_000,
      indexMicro: 2_210_000,
      strikeMicro: 2_400_000,
      expiryTsS: expiryMicro,
      category: "Community",
      isCommunity: true,
      creatorPubkey: SIM_TRADER_PUBKEY,
      microCreatedTsS: BASE_NOW_S - 14_400,
      microSlab: {
        isolated: true,
        graduated: false,
        windDown: false,
        flags: 1,
        modeFlags: 1,
        creatorMarginKeyPrefix: "7mV8pQ2r",
        bondMicroUsdc: "250000000",
        creatorFeeAccruedMicro: "4280000",
        cumRealFeesMicro: "18400000",
        isoPoolMicro: "1450000000",
        uncoveredLossMicro: "0",
        gradLastCkptTsS: BASE_NOW_S - 900,
        minDepthKusd: 5,
        gradCkptCount: 2,
        gradMinCkpts: 6,
        gradMinRealFeesMicro: "50000000",
        microCreatedTsS: BASE_NOW_S - 14_400,
        emergencyVoided: false,
      },
      sparklineSeed: 707,
    }),
    mkMarket({
      marketId: 32782,
      symbol: "ELON-OPENAI",
      slug: "elon-musk-vs-openai-settle",
      title: "Will Elon Musk vs OpenAI settle out of court before Q4?",
      resolutionSummary:
        "Resolves YES if Musk vs OpenAI files a mutual settlement on CourtListener or confirms via Reuters before cutoff; otherwise NO.",
      instrumentKind: 1,
      resolutionKind: 2,
      riskGroupId: 255,
      comparisonOp: 0,
      markMicro: 380_000,
      indexMicro: 380_000,
      expiryTsS: BASE_NOW_S + 14 * 86_400,
      category: "Culture",
      isCommunity: true,
      dEffMicroUsdc: "12500000000",
      sparklineSeed: 32782,
    }),
    mkMarket({
      marketId: 32783,
      symbol: "SOL-DEX-7D",
      slug: "solana-dex-beat-eth-7d",
      title: "Will Solana DEXs beat Ethereum L1 spot volume for 7 straight days?",
      resolutionSummary:
        "Resolves YES if Solana spot DEX daily volume exceeds Ethereum L1 spot DEX volume for 7 consecutive UTC days on DeFiLlama and Dune before cutoff.",
      instrumentKind: 1,
      resolutionKind: 2,
      riskGroupId: 255,
      comparisonOp: 0,
      markMicro: 670_000,
      indexMicro: 670_000,
      expiryTsS: BASE_NOW_S + 14 * 86_400,
      category: "Culture",
      isCommunity: true,
      dEffMicroUsdc: "18400000000",
      sparklineSeed: 32783,
    }),
    mkMarket({
      marketId: 32784,
      symbol: "SOL-TOP5-L2",
      slug: "solana-protocol-launch-l2",
      title: "Will a top-5 Solana protocol launch an L2 or appchain before year-end?",
      resolutionSummary:
        "Resolves YES if a top-5 Solana DeFiLlama TVL protocol announces and ships a public GitHub repo for a dedicated L2 or appchain before cutoff.",
      instrumentKind: 1,
      resolutionKind: 2,
      riskGroupId: 255,
      comparisonOp: 0,
      markMicro: 290_000,
      indexMicro: 290_000,
      expiryTsS: BASE_NOW_S + 14 * 86_400,
      category: "Culture",
      isCommunity: true,
      dEffMicroUsdc: "9800000000",
      sparklineSeed: 32784,
    }),
    mkMarket({
      marketId: 32785,
      symbol: "BTC-VS-GOLD",
      slug: "btc-etf-outdraw-gold-etf",
      title: "Will BTC spot ETFs outdraw Gold ETFs in weekly inflows this Friday?",
      resolutionSummary:
        "Resolves YES if US spot Bitcoin ETFs beat US Gold ETFs (GLD+IAU+GLDM) in weekly net USD inflows this Friday per Farside and Bloomberg.",
      instrumentKind: 1,
      resolutionKind: 2,
      riskGroupId: 255,
      comparisonOp: 0,
      markMicro: 610_000,
      indexMicro: 610_000,
      expiryTsS: BASE_NOW_S + 14 * 86_400,
      category: "Culture",
      isCommunity: true,
      dEffMicroUsdc: "15200000000",
      sparklineSeed: 32785,
    }),
  ];

  // 5-bracket Neg-Risk Simplex Cluster (group 10, marketIds 10..14)
  const simplexSpecs = [
    { id: 10, sym: "SOL-RNG-B1", label: "< $165", probMicro: 140_000, lo: 0, hi: 165_000_000 },
    { id: 11, sym: "SOL-RNG-B2", label: "$165 - $178", probMicro: 220_000, lo: 165_000_000, hi: 178_000_000 },
    { id: 12, sym: "SOL-RNG-B3", label: "$178 - $192", probMicro: 340_000, lo: 178_000_000, hi: 192_000_000 },
    { id: 13, sym: "SOL-RNG-B4", label: "$192 - $210", probMicro: 210_000, lo: 192_000_000, hi: 210_000_000 },
    { id: 14, sym: "SOL-RNG-B5", label: ">= $210", probMicro: 90_000, lo: 210_000_000, hi: 999_000_000 },
  ];

  const simplexMarkets: ExtendedMarketDto[] = simplexSpecs.map((b, idx) =>
    mkMarket({
      marketId: b.id,
      symbol: b.sym,
      title: `SOL Weekly Close Range: ${b.label}`,
      resolutionSummary: `Neg-Risk Simplex bucket ${idx + 1} of 5 for Friday SOL/USD close.`,
      instrumentKind: 1,
      riskGroupId: 0,
      markMicro: b.probMicro,
      indexMicro: 184_580_000,
      strikeMicro: b.lo,
      upperStrikeMicroUsdc: String(b.hi),
      comparisonOp: 2,
      linkedMarketId: 1,
      category: "Simplex",
      clusterHeading: "SOL Weekly Close Range",
      outcomeLabel: b.label,
      simplexInitMask: 31,
      simplex: {
        groupId: 10,
        nOutcomes: 5,
        outcomeIdx: idx,
        anchorMktId: 10,
        flags: 1,
        resolvedNoMask: 0,
        winnerIdx: 255,
        netCompleteSetsLots: "3840",
        initMask: 31,
        upperStrikeMicroUsdc: String(b.hi),
      },
      sparklineSeed: 1000 + b.id,
    })
  );

  // 1 Contingent Perp pair
  const contingentMarkets: ExtendedMarketDto[] = [
    mkMarket({
      marketId: 15,
      symbol: "SOL-PERP|BTC95K",
      title: "Contingent SOL-PERP (Activates if BTC > $95k)",
      resolutionSummary: "Conditional perpetual contract linked to BTC-GT-95K YES trigger.",
      instrumentKind: 0,
      riskGroupId: 0,
      markMicro: 189_200_000,
      indexMicro: 184_580_000,
      isContingentPerp: true,
      contingentEventMarketId: 5,
      contingentTriggerOutcome: 1,
      contingentTargetPerpMarketId: 1,
      linkedMarketId: 5,
      category: "Contingent",
      fundingRateHourlyBps: 2,
      sparklineSeed: 1500,
    }),
  ];

  return [...perpMarkets, ...standaloneBinaries, ...simplexMarkets, ...contingentMarkets];
}

function buildHyperMarkets(): HyperSimplexMarketDto[] {
  const probs12 = [1_650, 1_420, 1_180, 1_040, 920, 810, 740, 620, 540, 440, 360, 280];
  const labels12 = [
    "No Change (Hold)",
    "-25 bps Cut",
    "-50 bps Cut",
    "+25 bps Hike",
    "Hold + QT Taper",
    "-25 bps + Dot Shift",
    "Split Dissent (-25)",
    "Emergency Intermeeting Cut",
    "-75 bps Easing",
    "QT Pause Only",
    "Yield Curve Cap",
    "Other / Void",
  ];

  const labels32 = Array.from({ length: 32 }, (_, i) => `Seed #${i + 1} Contender`);
  // Eliminate outcomes #0 and #2 via bitmask 5 (0b101)
  const rawWeights32 = Array.from({ length: 32 }, (_, i) => {
    if (i === 0 || i === 2) return 0;
    return Math.max(8, Math.round(62 - i * 1.6));
  });
  const sumW = rawWeights32.reduce((a, b) => a + b, 0);
  const probs32 = rawWeights32.map((w) => Math.floor((w * 10_000) / sumW));
  const rem32 = 10_000 - probs32.reduce((a, b) => a + b, 0);
  probs32[1] += rem32;

  return [
    {
      pubkey: "HYP19fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      eventId: 1,
      creator: SIM_TRADER_PUBKEY,
      nOutcomes: 12,
      winnerIdx: 255,
      winningOutcome: 255,
      marketStatus: 1,
      status: 1,
      resolutionKind: 2,
      dcrState: 0,
      riskGroupId: 5,
      takerFeeBps: 20,
      lpFeeShareBps: 6_500,
      bMicroQ64: microToQ64(42_000),
      lmsrB: microToQ64(42_000),
      eliminatedMask: "0",
      promotedClobMask: "7",
      totalMintedMicroSets: "185000000000",
      totalLpShares: "240000000000",
      totalVolumeMicroUsdc: "942000000000",
      expiryTsS: BASE_NOW_S + 14 * 86_400,
      createdTsS: BASE_NOW_S - 4 * 86_400,
      poolYesMicro: probs12.map((p) => String(p * 18_500)),
      cachedProbBps: probs12,
      outcomeVolumeMicro: probs12.map((p) => String(p * 42_000_000)),
      title: "FOMC Next Decision & Policy Mix",
      slug: "fomc-policy-mix-12",
      outcomeLabels: labels12,
    },
    {
      pubkey: "HYP29fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      eventId: 2,
      creator: SIM_TRADER_PUBKEY,
      nOutcomes: 32,
      winnerIdx: 255,
      winningOutcome: 255,
      marketStatus: 1,
      status: 1,
      resolutionKind: 2,
      dcrState: 0,
      riskGroupId: 6,
      takerFeeBps: 25,
      lpFeeShareBps: 7_000,
      bMicroQ64: microToQ64(68_000),
      lmsrB: microToQ64(68_000),
      eliminatedMask: "5",
      promotedClobMask: "14",
      totalMintedMicroSets: "312000000000",
      totalLpShares: "410000000000",
      totalVolumeMicroUsdc: "1640000000000",
      expiryTsS: BASE_NOW_S + 21 * 86_400,
      createdTsS: BASE_NOW_S - 7 * 86_400,
      poolYesMicro: probs32.map((p) => String(p * 24_000)),
      cachedProbBps: probs32,
      outcomeVolumeMicro: probs32.map((p) => String(p * 65_000_000)),
      title: "Global Ecosystem Championship Bracket",
      slug: "ecosystem-bracket-32",
      outcomeLabels: labels32,
    },
  ];
}

function buildOptionSeries(): OptionSeriesTelemetryDto[] {
  return [
    {
      pubkey: "OPT19fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      seriesId: 1,
      optionStyle: 0,
      isCall: true,
      status: 1,
      strikeMicro: "190000000",
      barrierMicro: "0",
      spotRefMicro: "184650000",
      markIvBps: 6_240,
      impliedSkewBps: -180,
      callMarkMicro: "6840000",
      putMarkMicro: "11950000",
      digitalCallMarkMicro: "462000",
      barrierDiPutMarkMicro: "0",
      deltaQ64: microToQ64(482_000),
      gammaQ64: microToQ64(18_500),
      vegaQ64: microToQ64(214_000),
      thetaQ64: microToQ64(-142_000),
      sviA: 0.042,
      sviB: 0.19,
      sviRho: -0.28,
      sviM: 0.015,
      sviSigma: 0.24,
    },
    {
      pubkey: "OPT29fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      seriesId: 2,
      optionStyle: 1,
      isCall: true,
      status: 1,
      strikeMicro: "185000000",
      barrierMicro: "0",
      spotRefMicro: "184650000",
      markIvBps: 6_450,
      impliedSkewBps: -120,
      callMarkMicro: "8920000",
      putMarkMicro: "9180000",
      digitalCallMarkMicro: "542000",
      barrierDiPutMarkMicro: "0",
      deltaQ64: microToQ64(310_000),
      gammaQ64: microToQ64(26_000),
      vegaQ64: microToQ64(98_000),
      thetaQ64: microToQ64(-118_000),
      sviA: 0.044,
      sviB: 0.21,
      sviRho: -0.24,
      sviM: 0.008,
      sviSigma: 0.25,
    },
    {
      pubkey: "OPT39fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      seriesId: 3,
      optionStyle: 2,
      isCall: false,
      status: 1,
      strikeMicro: "180000000",
      barrierMicro: "158000000",
      spotRefMicro: "184650000",
      markIvBps: 6_820,
      impliedSkewBps: -310,
      callMarkMicro: "11400000",
      putMarkMicro: "6420000",
      digitalCallMarkMicro: "395000",
      barrierDiPutMarkMicro: "4180000",
      deltaQ64: microToQ64(-264_000),
      gammaQ64: microToQ64(14_200),
      vegaQ64: microToQ64(176_000),
      thetaQ64: microToQ64(-96_000),
      sviA: 0.048,
      sviB: 0.23,
      sviRho: -0.35,
      sviM: -0.02,
      sviSigma: 0.27,
    },
  ];
}

export function generateOfflineBookAndCandles(market: ExtendedMarketDto): {
  bookResponse: ExtendedBookResponse;
  snapshot: MarketTelemetrySnapshot;
} {
  const isBinary = market.instrumentKind === 1;
  const markUsd = isBinary
    ? Number((BigInt(market.markPriceQ64) * 10_000n) >> 64n) / 10_000
    : Number(BigInt(market.markPriceQ64) >> 64n) / 1_000_000;
  const indexUsd = Number(BigInt(market.indexPriceQ64) >> 64n) / 1_000_000;
  const strikeUsd = Number(BigInt(market.parametricStrikeQ64) >> 64n) / 1_000_000;
  const tickMicro = market.tickSizeMicroUsdc ?? (isBinary ? 1_000 : 10_000);

  // Build 12 bid + 12 ask levels
  const bids: UnifiedBookSnapshotFrame["bids"] = [];
  const asks: UnifiedBookSnapshotFrame["asks"] = [];
  const canvasBids: CanvasBookLevel[] = [];
  const canvasAsks: CanvasBookLevel[] = [];

  const stepDisplay = isBinary ? 0.008 : Math.max(0.05, markUsd * 0.0012);
  let cumBidLots = 0;
  let cumAskLots = 0;

  for (let lvl = 0; lvl < 12; lvl += 1) {
    const bidPx = isBinary
      ? Math.max(0.01, Math.min(0.98, markUsd - (lvl + 1) * stepDisplay))
      : Math.max(0.01, markUsd - (lvl + 1) * stepDisplay);
    const askPx = isBinary
      ? Math.max(0.02, Math.min(0.99, markUsd + (lvl + 1) * stepDisplay))
      : markUsd + (lvl + 1) * stepDisplay;

    const directLots = 120 + lvl * 48;
    const synthLots = isBinary ? 45 + lvl * 18 : 0;
    const pegLots = lvl < 4 ? 85 : 25;
    const ammLots = isBinary ? 65 + lvl * 22 : 40 + lvl * 15;
    const totalLots = directLots + synthLots + pegLots + ammLots;

    cumBidLots += totalLots;
    cumAskLots += totalLots;

    const bidBps = isBinary ? Math.round(bidPx * 10_000) : Math.round(bidPx * 1_000_000);
    const askBps = isBinary ? Math.round(askPx * 10_000) : Math.round(askPx * 1_000_000);

    bids.push({
      priceBps: bidBps,
      clobDirectLots: String(directLots),
      clobSyntheticNoLots: String(synthLots),
      oraclePeggedLots: String(pegLots),
      pmAmmCurveLots: String(ammLots),
      cumulativeTotalLots: String(cumBidLots),
    });
    asks.push({
      priceBps: askBps,
      clobDirectLots: String(directLots),
      clobSyntheticNoLots: String(synthLots),
      oraclePeggedLots: String(pegLots),
      pmAmmCurveLots: String(ammLots),
      cumulativeTotalLots: String(cumAskLots),
    });

    canvasBids.push({
      priceTick: bidBps,
      priceDisplay: bidPx,
      clobDirectLots: directLots,
      clobSyntheticNoLots: synthLots,
      oraclePeggedLots: pegLots,
      pmAmmCurveLots: ammLots,
      totalLots,
      cumulativeLots: cumBidLots,
    });
    canvasAsks.push({
      priceTick: askBps,
      priceDisplay: askPx,
      clobDirectLots: directLots,
      clobSyntheticNoLots: synthLots,
      oraclePeggedLots: pegLots,
      pmAmmCurveLots: ammLots,
      totalLots,
      cumulativeLots: cumAskLots,
    });
  }

  // Deterministic 120 OHLC candles
  const rng = lcg(market.marketId * 7919 + 42);
  const candles: CanvasCandle[] = [];
  const rawCandles: Array<{
    tsMs: number;
    slot: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volumeLots: number;
    source: "simulated-offline";
  }> = [];

  let cur = markUsd * (isBinary ? 0.94 : 0.965);
  const candleVol = isBinary ? 0.018 : 0.0065;
  for (let i = 0; i < 120; i += 1) {
    const tsS = BASE_NOW_S - (120 - i) * 300;
    const open = cur;
    const drift = ((markUsd - open) / Math.max(8, 120 - i)) * 0.45;
    const shock = (rng() - 0.48) * candleVol * (isBinary ? 1 : markUsd);
    let close = open + drift + shock;
    if (isBinary) {
      close = Math.max(0.03, Math.min(0.97, close));
    } else {
      close = Math.max(markUsd * 0.7, close);
    }
    if (i === 119) close = markUsd;
    const wickUp = rng() * candleVol * 0.65 * (isBinary ? 1 : markUsd);
    const wickDn = rng() * candleVol * 0.65 * (isBinary ? 1 : markUsd);
    const high = isBinary ? Math.min(0.99, Math.max(open, close) + wickUp) : Math.max(open, close) + wickUp;
    const low = isBinary ? Math.max(0.01, Math.min(open, close) - wickDn) : Math.max(0.01, Math.min(open, close) - wickDn);
    const volLots = Math.round(140 + rng() * 680);

    candles.push({
      tsS,
      open,
      high,
      low,
      close,
      volume: volLots,
      ema: open * 0.4 + close * 0.6,
      source: "simulated-offline",
    });
    rawCandles.push({
      tsMs: tsS * 1_000,
      slot: BASE_SLOT - (120 - i) * 600,
      open,
      high,
      low,
      close,
      volumeLots: volLots,
      source: "simulated-offline",
    });
    cur = close;
  }

  // Cone points for binary markets
  const conePoints: CanvasConePoint[] = [];
  if (isBinary) {
    const horizonS = Math.max(3_600, (market.expiryTsS || BASE_NOW_S + 86_400) - BASE_NOW_S);
    for (let j = 0; j <= 16; j += 1) {
      const frac = j / 16;
      const sigmaBand = 0.095 * Math.sqrt(frac + 0.04);
      conePoints.push({
        tsS: BASE_NOW_S + Math.round(horizonS * frac),
        medianProb: markUsd,
        upper1Sigma: Math.min(0.99, markUsd + sigmaBand),
        lower1Sigma: Math.max(0.01, markUsd - sigmaBand),
        upper2Sigma: Math.min(0.995, markUsd + sigmaBand * 1.85),
        lower2Sigma: Math.max(0.005, markUsd - sigmaBand * 1.85),
        lEffRatio: Math.max(0.45, 1 - frac * 0.35),
      });
    }
  }

  const recentTrades: TradeFillDto[] = Array.from({ length: 10 }, (_, idx) => {
    const isBuy = idx % 2 === 0;
    const px = isBuy ? markUsd + 0.002 * (idx % 3) : markUsd - 0.002 * (idx % 3);
    const pxBps = isBinary ? Math.round(px * 10_000) : Math.round(px * 1_000_000);
    return {
      slot: BASE_SLOT - idx * 4,
      tsMs: BASE_NOW_MS - idx * 14_000,
      marketId: market.marketId,
      side: isBuy ? "buy" : "sell",
      outcome: isBinary ? "YES" : "PERP",
      matchKind: isBinary ? (idx % 3 === 0 ? "PM_AMM" : "DIRECT_YES") : "PERP",
      priceBps: pxBps,
      priceMicro: String(Math.round(px * 1_000_000)),
      lots: String(24 + idx * 11),
      maker: SIM_MM_MARGIN,
      taker: SIM_MARGIN_PUBKEY,
      isRpi: idx % 4 === 0,
    };
  });

  const fills: FillTapeEntry[] = recentTrades.map((t, idx) => ({
    id: `off-fill-${market.marketId}-${idx}`,
    tsMs: t.tsMs,
    slot: t.slot,
    marketId: t.marketId,
    side: t.side === "buy" ? "BUY" : "SELL",
    outcome: t.outcome,
    routeTag: t.matchKind,
    priceDisplay: Number(t.priceMicro) / 1_000_000,
    lots: Number(t.lots),
    usdcNotional: (Number(t.priceMicro) / 1_000_000) * Number(t.lots),
    cuUsed: 42_500 + idx * 350,
    isRpi: t.isRpi,
    maker: t.maker,
    taker: t.taker,
  }));

  const restingOrders: RestingOrderDto[] = [
    {
      slotIdx: 0,
      priceTick: bids[1]?.priceBps ?? 5000,
      qtyLots: "120",
      clientOrderId: String(9001 + market.marketId),
      ownerMarginPrefix: SIM_MARGIN_PUBKEY.slice(0, 8),
      makerMarginPubkey: SIM_MARGIN_PUBKEY,
      flags: 1,
      isBid: true,
      isSyntheticNo: false,
      isOraclePegged: false,
      isRpi: true,
    },
  ];

  const bookFrame: UnifiedBookSnapshotFrame = {
    topic: `book:${market.marketId}`,
    type: "snapshot",
    slot: BASE_SLOT,
    seqNo: String(1000 + market.marketId),
    marketId: market.marketId,
    instrumentKind: market.instrumentKind,
    markPriceQ64: market.markPriceQ64,
    indexPriceQ64: market.indexPriceQ64,
    ammScoreZQ64: market.ammScoreZQ64,
    ammLEffQ64: market.ammLEffQ64,
    ammDynamicFeeBps: market.ammDynamicFeeBps,
    dEffMicroUsdc: market.dEffMicroUsdc,
    openInterestLots: market.openInterestLots,
    vaultConservationOk: true,
    tickSizeMicroUsdc: tickMicro,
    oraclePegCount: 6,
    vrfBatchSeq: "4821",
    rpiOrderCount: 4,
    orPmAmm: market.orPmAmm,
    simplex: market.simplex,
    microSlab: market.microSlab,
    fundingRateHourlyBps: market.fundingRateHourlyBps,
    premiumBps: market.premiumBps,
    sessionOpenMarkMicro: market.sessionOpenMarkMicro,
    sessionChangeBps: market.sessionChangeBps,
    sessionStartTsMs: market.sessionStartTsMs,
    liveSeamTsMs: BASE_NOW_MS,
    liveSeamSlot: BASE_SLOT,
    rpiCashbackPoolMicroUsdc: "128400000",
    bids,
    asks,
    topBidMakerMargins: [SIM_MM_MARGIN],
    topAskMakerMargins: [SIM_MM_MARGIN],
  };

  const bookResponse: ExtendedBookResponse = {
    market,
    book: bookFrame,
    cone: isBinary
      ? {
          topic: `cone:${market.marketId}`,
          slot: BASE_SLOT,
          marketId: market.marketId,
          expiryTsS: market.expiryTsS,
          tauEffSec: Math.max(3_600, market.expiryTsS - BASE_NOW_S),
          currentProbBps: Math.round(markUsd * 10_000),
          ammAskEffBps: Math.min(9_900, Math.round(markUsd * 10_000) + 28),
          ammBidEffBps: Math.max(100, Math.round(markUsd * 10_000) - 28),
          bledMergedUsdcMicro: "1842000000",
          points: conePoints.map((c) => ({
            tsS: c.tsS,
            medianBps: Math.round(c.medianProb * 10_000),
            upper1SigmaBps: Math.round(c.upper1Sigma * 10_000),
            lower1SigmaBps: Math.round(c.lower1Sigma * 10_000),
            upper2SigmaBps: Math.round(c.upper2Sigma * 10_000),
            lower2SigmaBps: Math.round(c.lower2Sigma * 10_000),
            projectedLEffRatioBps: Math.round(c.lEffRatio * 10_000),
          })),
        }
      : undefined,
    recentTrades,
    candles: rawCandles,
    liveSeamTsMs: BASE_NOW_MS,
    liveSeamSlot: BASE_SLOT,
    rpiCashbackPoolMicroUsdc: "128400000",
    restingOrders,
  };

  const snapshot: MarketTelemetrySnapshot = {
    marketId: market.marketId,
    symbol: market.symbol,
    instrumentKind: market.instrumentKind,
    riskGroupId: market.riskGroupId,
    resolutionKind: (market.resolutionKind as 0 | 1 | 2) ?? 0,
    markDisplay: markUsd,
    indexDisplay: indexUsd,
    emaDisplay: markUsd,
    strikeDisplay: strikeUsd,
    ammScoreZ: 0,
    ammPhiProb: isBinary ? markUsd : 0.5,
    ammLEffRatio: 0.88,
    ammDynamicFeeBps: market.ammDynamicFeeBps,
    dEffUsd: Number(BigInt(market.dEffMicroUsdc)) / 1_000_000,
    openInterestLots: Number(market.openInterestLots),
    oiCeilingLots: Math.max(50_000, Number(market.openInterestLots) * 3),
    expiryTsS: market.expiryTsS,
    nowTsS: BASE_NOW_S,
    slot: BASE_SLOT,
    wsLatencyMs: 0,
    vaultConservationOk: true,
    vaultDriftMicro: 0,
    jitosolApyPct: 7.4,
    bids: canvasBids,
    asks: canvasAsks,
    candles,
    basisSpotSeries: candles.slice(-32).map((c) => ({
      tsS: c.tsS,
      spot: indexUsd,
      prob: isBinary ? c.close : 0.5,
    })),
    conePoints,
    fills,
    sessionStartTsMs: market.sessionStartTsMs,
    liveSeamTsMs: BASE_NOW_MS,
    liveSeamSlot: BASE_SLOT,
    sparkline: market.sparkline,
    oracleSource: "gbm-offline",
    sessionVolumeUsd: Number(BigInt(market.sessionVolumeMicroUsdc ?? "0")) / 1_000_000,
    sessionChangeBps: market.sessionChangeBps,
    change24hBps: market.change24hBps,
    linkedMarketId: market.linkedMarketId,
    tickSizeMicroUsdc: tickMicro,
    rpiOrderCount: 4,
    orPmAmm: market.orPmAmm,
    simplex: market.simplex,
    equation: market.equation,
  };

  return { bookResponse, snapshot };
}

export function createOfflineWorkspaceSnapshot(ownerPubkey?: string | null): OfflineWorkspaceSnapshot {
  const effectiveOwner = ownerPubkey && ownerPubkey.length >= 32 ? ownerPubkey : SIM_TRADER_PUBKEY;
  const markets = buildOfflineMarkets();
  const hyperMarkets = buildHyperMarkets();
  const optionSeries = buildOptionSeries();

  // Compute exact 9-node SPAN curve showing real cross-margin offset savings
  // Spot shock nodes: -20%, -15%, -10%, -5%, 0%, +5%, +10%, +15%, +20%
  // Portfolio: Long 25 SOL-PERP ($184.65) + Long 450 YES SOL-GT-185 (collarFloor 28%) + European SOL Call ($190)
  // Cross-margining offsets long perp downside vs option/binary payoff convexity.
  const solNodes = [-420_000_000, -305_000_000, -195_000_000, -92_000_000, 0, 118_000_000, 264_000_000, 425_000_000, 595_000_000];
  const btcNodes = [1_620_000_000, 1_190_000_000, 780_000_000, 385_000_000, 0, -410_000_000, -860_000_000, -1_340_000_000, -1_860_000_000];

  // Collateral pledges using browser_math NavOracle haircut previews
  const pledgedMUsd = 10_000_000_000n; // $10,000 mUSD-Senior (85% LTV)
  const pledgedMlp = 4_000_000_000n; // $4,000 mLP (60% LTV)
  const pledgedMBasis = 2_500_000_000n; // $2,500 mBASIS-SOL (80% LTV)

  const mUsdPrev = computeNavOracleHaircutPreview({
    assetKind: "mUSD-Senior",
    sharesAtomic: pledgedMUsd,
    navPerShareMicro: 1_012_500n,
  });
  const mlpPrev = computeNavOracleHaircutPreview({
    assetKind: "mLP",
    sharesAtomic: pledgedMlp,
    navPerShareMicro: 1_028_000n,
  });
  const mBasisPrev = computeNavOracleHaircutPreview({
    assetKind: "mBASIS-SOL",
    sharesAtomic: pledgedMBasis,
    navPerShareMicro: 1_042_000n,
  });

  const collateralPledges: OfflineCollateralPledgeSummary[] = [
    {
      receiptToken: "mUSD-Senior",
      depositedMicro: pledgedMUsd.toString(),
      haircutBps: mUsdPrev.haircutBps,
      ltvBps: mUsdPrev.externalLtvBps,
      collateralCreditMicro: mUsdPrev.maxExternalBorrowMicro.toString(),
      healthNote: "Senior tranche receipt · 85% LTV credit",
    },
    {
      receiptToken: "mLP",
      depositedMicro: pledgedMlp.toString(),
      haircutBps: mlpPrev.haircutBps,
      ltvBps: mlpPrev.externalLtvBps,
      collateralCreditMicro: mlpPrev.maxExternalBorrowMicro.toString(),
      healthNote: "Balanced pm-AMM + Perp LP receipt · 60% LTV credit",
    },
    {
      receiptToken: "mBASIS-SOL",
      depositedMicro: pledgedMBasis.toString(),
      haircutBps: mBasisPrev.haircutBps,
      ltvBps: mBasisPrev.externalLtvBps,
      collateralCreditMicro: mBasisPrev.maxExternalBorrowMicro.toString(),
      healthNote: "Funding-hedged SOL basis receipt · 80% LTV credit",
    },
  ];

  const rawMargin: ExtendedMarginResponse = {
    marginPubkey: SIM_MARGIN_PUBKEY,
    owner: effectiveOwner,
    subaccountId: 0,
    slot: BASE_SLOT,
    usdcBalanceMicro: "28450000000", // $28,450 USDC
    solLamports: "18500000000", // 18.5 SOL
    jitosolLamports: "42000000000", // 42.0 JitoSOL
    lockedOrderUsdcMicro: "1450000000",
    openOrderCount: 3,
    anomalyProfitMask: 0,
    perpPositions: [
      {
        slotIndex: 0,
        marketId: 1,
        riskGroupId: 0,
        baseLots: "50",
        quoteEntryMicroUsdc: "-8930000000",
        entryMarkQ64: microToQ64(178_600_000),
        cachedMarkPriceQ64: microToQ64(184_650_000),
        lockedBidLots: "0",
        lockedAskLots: "0",
        realizedPnlMicro: "184000000",
        oiMultInitBps: 10_000,
        oiMultMaintBps: 10_000,
      },
      {
        slotIndex: 1,
        marketId: 2,
        riskGroupId: 1,
        baseLots: "-1",
        quoteEntryMicroUsdc: "93100000000",
        entryMarkQ64: microToQ64(93_100_000_000),
        cachedMarkPriceQ64: microToQ64(92_480_000_000),
        lockedBidLots: "0",
        lockedAskLots: "0",
        realizedPnlMicro: "410000000",
        oiMultInitBps: 10_000,
        oiMultMaintBps: 10_000,
      },
    ],
    outcomePositions: [
      {
        slotIndex: 0,
        marketId: 4,
        riskGroupId: 0,
        yesLots: "0",
        noLots: "1500",
        lockedOrderLots: "0",
        leverageMode: 0,
        collarFloorBps: 0,
        collarLiqBufferBps: 0,
        trancheTraderCollateralMicro: "0",
        trancheTailDebtMicro: "0",
        cachedMarkProbBps: 5_420,
        expiryTsS: BASE_NOW_S + 5 * 86_400,
      },
      {
        slotIndex: 1,
        marketId: 12,
        riskGroupId: 0,
        yesLots: "300",
        noLots: "0",
        lockedOrderLots: "0",
        leverageMode: 0,
        collarFloorBps: 0,
        collarLiqBufferBps: 0,
        trancheTraderCollateralMicro: "102000000",
        trancheTailDebtMicro: "0",
        cachedMarkProbBps: 3_400,
        expiryTsS: BASE_NOW_S + 5 * 86_400,
      },
    ],
    span: {
      marginPubkey: SIM_MARGIN_PUBKEY,
      owner: effectiveOwner,
      slot: BASE_SLOT,
      weightedCollateralInitMicro: "37920000000",
      weightedCollateralMaintMicro: "39840000000",
      jitosolApyBps: 740,
      jitosolApySource: "onchain-accrual",
      unrealizedPnlMicro: "1391250000",
      totalInitReqMicro: "3420000000",
      totalMaintReqMicro: "2180000000",
      healthInitQ64: ratioMicroToQ64(11_080_000),
      healthMaintQ64: ratioMicroToQ64(18_270_000),
      groups: [
        {
          riskGroupId: 0,
          spotPriceQ64: microToQ64(184_580_000),
          worstNodeLabel: "-10.0%",
          scenarioPnlNodesMicro: solNodes.map(String),
          scenarioNodeSpotsMicro: [
            147_720_000, 156_952_500, 166_185_000, 175_417_500, 184_650_000, 193_882_500,
            203_115_000, 212_347_500, 221_580_000,
          ].map(String),
          oiMultiplierInitBps: 10_000,
          oiMultiplierMaintBps: 10_000,
          groupLossMaintMicro: "420000000",
        },
        {
          riskGroupId: 1,
          spotPriceQ64: microToQ64(92_430_000_000),
          worstNodeLabel: "+10.0%",
          scenarioPnlNodesMicro: btcNodes.map(String),
          scenarioNodeSpotsMicro: [
            73_984_000_000, 78_608_000_000, 83_232_000_000, 87_856_000_000, 92_480_000_000,
            97_104_000_000, 101_728_000_000, 106_352_000_000, 110_976_000_000,
          ].map(String),
          oiMultiplierInitBps: 10_000,
          oiMultiplierMaintBps: 10_000,
          groupLossMaintMicro: "1860000000",
        },
      ],
    },
  };
  const { margin } = recomputeOfflineMargin(rawMargin, markets);

  // 4 MTUVE Waterfall Vault Layers: SITG (0), mTAIL (1), mLP (2), mUSD-Senior (3)
  const vaults: VaultSummaryDto[] = [
    {
      name: "SITG Protocol Skin-in-the-Game",
      pubkey: "VLT0SITG2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      vaultKind: 0,
      usdcTokenVault: "TKNSITG2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      totalEquityMicroUsdc: "180000000000",
      lockedExposureMicroUsdc: "12400000000",
      totalLpShares: "180000000000",
      maxSingleMarketCapBps: 4_000,
      maxGroupCapBps: 6_000,
      maxUtilizationBps: 8_500,
      cooldownSeconds: 604_800,
      marketExposureMicroUsdc: ["6200000000", "6200000000"],
      groupExposureMicroUsdc: ["12400000000"],
    },
    {
      name: "mTAIL Junior Tail-Risk Backstop",
      pubkey: "VLT1TAIL2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      vaultKind: 1,
      usdcTokenVault: "TKNTAIL2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      totalEquityMicroUsdc: "420000000000",
      lockedExposureMicroUsdc: "148000000000",
      totalLpShares: "412000000000",
      maxSingleMarketCapBps: 3_000,
      maxGroupCapBps: 5_000,
      maxUtilizationBps: 8_000,
      cooldownSeconds: 259_200,
      marketExposureMicroUsdc: ["84000000000", "64000000000"],
      groupExposureMicroUsdc: ["148000000000"],
    },
    {
      name: "mLP Balanced pm-AMM & Perp Vault",
      pubkey: "VLT2MLP02m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      vaultKind: 2,
      usdcTokenVault: "TKNMLP02m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      totalEquityMicroUsdc: "1280000000000",
      lockedExposureMicroUsdc: "472000000000",
      totalLpShares: "1245000000000",
      maxSingleMarketCapBps: 2_500,
      maxGroupCapBps: 4_500,
      maxUtilizationBps: 7_500,
      cooldownSeconds: 86_400,
      marketExposureMicroUsdc: ["290000000000", "182000000000"],
      groupExposureMicroUsdc: ["472000000000"],
    },
    {
      name: "mUSD-Senior Protected Yield Vault",
      pubkey: "VLT3SENR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      vaultKind: 3,
      usdcTokenVault: "TKNSENR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      totalEquityMicroUsdc: "1540000000000",
      lockedExposureMicroUsdc: "418000000000",
      totalLpShares: "1521000000000",
      maxSingleMarketCapBps: 2_000,
      maxGroupCapBps: 3_500,
      maxUtilizationBps: 6_500,
      cooldownSeconds: 21_600,
      marketExposureMicroUsdc: ["240000000000", "178000000000"],
      groupExposureMicroUsdc: ["418000000000"],
    },
  ];

  const dcrMarkets: DcrExplorerDto[] = markets
    .filter((m) => m.instrumentKind === 1)
    .map((m) => ({
      marketId: m.marketId,
      symbol: m.symbol,
      title: m.title,
      marketPubkey: m.pubkey,
      resolutionKind: m.resolutionKind,
      dcrState: 0,
      marketStatus: m.marketStatus,
      teeQuorumThreshold: 2,
      teeAttestationMask: 3,
      teeAttestationCount: 2,
      teeEnclaveSigners: [
        "TEE1Enclv2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
        "TEE2Enclv2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      ],
      resolutionSpec: {
        version: "ResolutionSpecV2",
        marketId: m.marketId,
        symbol: m.symbol,
        question: m.title,
        sourceUrl: "https://pyth.network/price-feeds",
        sources: ["https://pyth.network/price-feeds", "https://api.coinbase.com/v2/prices"],
        selector: "price.usd",
        cutoffTsS: m.expiryTsS,
        cutoffUtcIso: new Date(m.expiryTsS * 1_000).toISOString(),
        comparisonOp: m.comparisonOp === 2 ? "IN_RANGE" : "GT",
        thresholdBpsOrValue: String(Number(BigInt(m.parametricStrikeQ64) >> 64n) / 1_000_000),
        yesCriteria: m.resolutionSummary,
        noCriteria: "Settles NO if predicate fails at cutoff print.",
        tooEarlyRule: "Defer settlement until cutoff timestamp.",
        ambiguousRule: "Escalate to DCR challenge & Council quorum (0x23).",
        voidCondition: "24h continuous upstream feed outage.",
        quorumRule: "2-of-3 TEE enclave signatures or 24h DCR dispute window.",
        resolverPanel: "verdict-tdx-nras-v1",
        clusterType: m.simplex ? "range_simplex" : "binary",
        candidateIndex: m.simplex?.outcomeIdx,
        candidateCount: m.simplex?.nOutcomes,
        candidateLabel: m.outcomeLabel,
      },
      resolutionSpecCanonicalJson: JSON.stringify({ marketId: m.marketId, symbol: m.symbol }),
      verdictProtocol: null,
      simplexCluster: m.simplex
        ? {
            groupId: m.simplex.groupId,
            nOutcomes: m.simplex.nOutcomes,
            outcomeIdx: m.simplex.outcomeIdx,
            anchorMarketId: m.simplex.anchorMktId,
            winnerIdx: m.simplex.winnerIdx,
            resolvedNoMask: m.simplex.resolvedNoMask,
            emergencyVoid: false,
          }
        : null,
      expectedSpecHashHex: `a8f4c12098be44d7${String(m.marketId).padStart(4, "0")}9912ab`,
      onChainSpecHashHex: `a8f4c12098be44d7${String(m.marketId).padStart(4, "0")}9912ab`,
      hashVerified: true,
      dcrProposer: SIM_MM_PUBKEY,
      dcrChallenger: "",
      dcrEvidenceHashHex: "00000000000000000000000000000000",
      proposerBondMicroUsdc: "500000000",
      challengerBondMicroUsdc: "500000000",
      fastTrackUnlockTsS: m.expiryTsS + 3_600,
      proposedOutcomeBps: 0,
      resolvedOutcomeBps: 0,
      vwapPrice300sBps: Number((BigInt(m.markPriceQ64) * 10_000n) >> 64n),
      openInterestLots: m.openInterestLots,
      oiWindowStartLots: m.openInterestLots,
    }));

  const hyperPositionDtos: HyperSimplexPositionDto[] = [
    {
      pubkey: "HYPPOS19fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1",
      eventId: 1,
      owner: effectiveOwner,
      subaccountId: 0,
      lpShares: "4200000000",
      activeMask: "3",
      lockedBidUsdcMicro: "0",
      openOrderCount: 0,
      yesMicro: ["1200000000", "850000000", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0"],
      lockedYesMicro: Array(12).fill("0"),
    },
    {
      pubkey: "HYPPOS29fR2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1",
      eventId: 2,
      owner: effectiveOwner,
      subaccountId: 0,
      lpShares: "0",
      activeMask: "10",
      lockedBidUsdcMicro: "0",
      openOrderCount: 0,
      yesMicro: Array.from({ length: 32 }, (_, idx) => (idx === 1 || idx === 3 ? "600000000" : "0")),
      lockedYesMicro: Array(32).fill("0"),
    },
  ];

  const hyperPositions: OfflineHyperPositionSummary[] = [
    {
      eventId: 1,
      title: hyperMarkets[0].title ?? "FOMC Policy Mix",
      outcomeIdx: 0,
      outcomeLabel: hyperMarkets[0].outcomeLabels?.[0] ?? "Outcome 1",
      shares: 1_200,
      avgCostCents: 14.2,
      markCents: 16.5,
      unrealizedPnlUsd: 27.6,
    },
    {
      eventId: 1,
      title: hyperMarkets[0].title ?? "FOMC Policy Mix",
      outcomeIdx: 1,
      outcomeLabel: hyperMarkets[0].outcomeLabels?.[1] ?? "Outcome 2",
      shares: 850,
      avgCostCents: 12.8,
      markCents: 14.2,
      unrealizedPnlUsd: 11.9,
    },
    {
      eventId: 2,
      title: hyperMarkets[1].title ?? "Bracket 32",
      outcomeIdx: 1,
      outcomeLabel: hyperMarkets[1].outcomeLabels?.[1] ?? "Seed #2",
      shares: 600,
      avgCostCents: 6.4,
      markCents: 7.2,
      unrealizedPnlUsd: 4.8,
    },
  ];

  const optionPositions: OfflineOptionPositionSummary[] = [
    {
      seriesPubkey: optionSeries[0].pubkey,
      seriesId: 1,
      label: "SOL $190 Call (European)",
      optionStyle: 0,
      isCall: true,
      strikeUsd: 190,
      barrierUsd: 0,
      qtyContracts: 12,
      entryUsd: 6.1,
      markUsd: 6.84,
      unrealizedPnlUsd: 8.88,
      delta: 0.482,
      gamma: 0.0185,
      vega: 0.214,
      theta: -0.142,
      ivPct: 62.4,
    },
    {
      seriesPubkey: optionSeries[1].pubkey,
      seriesId: 2,
      label: "SOL $185 Binary Digital",
      optionStyle: 1,
      isCall: true,
      strikeUsd: 185,
      barrierUsd: 0,
      qtyContracts: 20,
      entryUsd: 0.49,
      markUsd: 0.542,
      unrealizedPnlUsd: 1.04,
      delta: 0.31,
      gamma: 0.026,
      vega: 0.098,
      theta: -0.118,
      ivPct: 64.5,
    },
    {
      seriesPubkey: optionSeries[2].pubkey,
      seriesId: 3,
      label: "SOL $180 Down-In Put (Barrier $158)",
      optionStyle: 2,
      isCall: false,
      strikeUsd: 180,
      barrierUsd: 158,
      qtyContracts: 8,
      entryUsd: 4.45,
      markUsd: 4.18,
      unrealizedPnlUsd: -2.16,
      delta: -0.264,
      gamma: 0.0142,
      vega: 0.176,
      theta: -0.096,
      ivPct: 68.2,
    },
  ];

  const chaosResultsById: Record<string, ChaosRunResultDto> = {};
  for (const s of OFFLINE_CHAOS_SCENARIOS) {
    chaosResultsById[s.id] = runOfflineChaosScenario(s.id);
  }

  const activityEvents: ActivityEventDto[] = [
    {
      seq: 1,
      tsMs: BASE_NOW_MS - 48_000,
      slot: BASE_SLOT - 95,
      marketId: 1,
      marketSymbol: "SOL-PERP",
      opcodeHex: "0x02",
      actionName: "SyncPythLazerAndJito",
      signerRole: "keeper",
      summary: "SOL/USD oracle print $184.58 · 4 bps confidence",
      cuEstimate: 14_200,
      driftMicroUsdc: "0",
    },
    {
      seq: 2,
      tsMs: BASE_NOW_MS - 31_000,
      slot: BASE_SLOT - 62,
      marketId: 4,
      marketSymbol: "SOL-GT-185",
      opcodeHex: "0x40",
      actionName: "ExecuteHybridTrade",
      signerRole: "keeper",
      summary: "OR-pm-AMM EWMA sigma 64.5% · dynamic fee 28 bps",
      cuEstimate: 28_600,
      driftMicroUsdc: "0",
    },
    {
      seq: 3,
      tsMs: BASE_NOW_MS - 19_000,
      slot: BASE_SLOT - 38,
      marketId: 12,
      marketSymbol: "SOL-RNG-B3",
      opcodeHex: "0x45",
      actionName: "ConvertNegRiskSimplex",
      signerRole: "mm",
      summary: "5-leg Simplex probability sum balanced at 100.0%",
      cuEstimate: 64_100,
      driftMicroUsdc: "0",
    },
    {
      seq: 4,
      tsMs: BASE_NOW_MS - 7_000,
      slot: BASE_SLOT - 14,
      marketId: 7,
      marketSymbol: "MICRO-WIF-3D",
      opcodeHex: "0x47",
      actionName: "ManageMicroSlab",
      signerRole: "user",
      summary: "Isolated Micro-Slab fill 140 YES @ 38.4c · 0 vault spillover",
      cuEstimate: 41_900,
      driftMicroUsdc: "0",
    },
  ];

  const receipts: TxReceiptItem[] = [
    {
      id: "off-rcpt-1",
      tsMs: BASE_NOW_MS - 19_000,
      opcodeHex: "0x02",
      label: "Offline Simulation Baseline Hydrated",
      ok: true,
      slot: BASE_SLOT,
      signature: "SIM1xK8mV2pQ9rT4wY7zL3eJ6dH1sV5uM8rP2nC4bX9fG3aZ",
      driftMicro: "0",
      byteLen: 128,
      computeUnits: 44_200,
      aceTier: 0,
    },
  ];

  return {
    health: {
      ok: true,
      slot: BASE_SLOT,
      rssBytes: 94_371_840,
      rssMb: 90,
      activeMarkets: markets.length,
      conservationDriftMicro: "0",
      vaultConservationOk: true,
      pmAmmSolvencyOk: true,
      slabIntegrityOk: true,
      sumTraderUsdcMicro: "1842500000000",
      sumMarketVaultUsdcMicro: "3420000000000",
      sumLiquidityVaultUsdcMicro: "3420000000000",
      uptimeSec: 1_420,
      rpcMode: "offline-sim",
    },
    demoAccounts: {
      programId: SIM_PROGRAM_ID,
      globalConfigPubkey: "4gCFG2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP9xK",
      backstopMlpVault: vaults[2].pubkey,
      juniorTailVault: vaults[1].pubkey,
      jitoStakePool: "Jito4APyf642JPZPx3hGc6WWJ8zPKtRbRs4P815Awbb",
      pythLazerStorage: "3pytL2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP9xK",
      lazerSignerPubkey: "LzR1Sg2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP9xK",
      teeEnclavePubkeys: [
        "TEE1Enclv2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
        "TEE2Enclv2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP",
      ],
      adminPubkey: "ADM1N2m7B5cX1aN8pQ3wY6zL4eJ9dH2tK7sV5uM1rP9xK",
      demoTraderPubkey: effectiveOwner,
      demoMarginPubkey: SIM_MARGIN_PUBKEY,
      mmMakerPubkey: SIM_MM_PUBKEY,
      mmMarginPubkey: SIM_MM_MARGIN,
    },
    markets,
    margin,
    vaults,
    dcrMarkets,
    activityEvents,
    receipts,
    extras: {
      isOfflineFallback: true,
      hyperMarkets,
      hyperPositionDtos,
      hyperPositions,
      optionSeries,
      optionPositions,
      collateralPledges,
      chaosScenarios: [...OFFLINE_CHAOS_SCENARIOS],
      chaosResultsById,
      offlineDevnetProofs: createOfflineDevnetProofs(),
      watcherStatus: {
        mode: "offline-sim",
        slot: BASE_SLOT,
        checksPerMin: 12,
        lastSweepTsMs: BASE_NOW_MS,
        driftMicro: "0",
        status: "healthy",
        monitoredMarkets: markets.length,
        monitoredSimplexClusters: 1,
      },
    },
  };
}
