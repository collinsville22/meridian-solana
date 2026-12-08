import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveNetworkConfig } from "../config/networks";
import {
  OFFLINE_OWNER_PUBKEY,
  createInitialGenesisAuctions,
  createInitialOfflineStore,
  createInitialOpAmmPools,
  createInitialPhase2Status,
  createInitialStructuredSeries,
  createInitialTrancheVaults,
  simulateOfflineRfqQuote,
} from "./stage3Fixtures";
import {
  BAM_FLAG_ENABLED,
  COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS,
  COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS,
  COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
  COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
  GENESIS_VRF_PAYLOAD_SIZE_BYTES,
  GLOBAL_FLAG_FLOAT_DOLLAR_SCALE,
  SERIES_STATUS_LABELS,
  TRANCHE_FLAG_SENIOR_TBILL_MODE,
  TRANCHE_MUSD_SENIOR,
  type BamAceConfigDto,
  type CollateralExtPledgeItem,
  type CorrelationClusterDto,
  type DefiNavFeedEntryDto,
  type FairGenesisAuctionDto,
  type GenesisBidReceiptDto,
  type GenesisPhase,
  type GenesisSnapshotResponse,
  type GenesisTargetKind,
  type MarketRiskLedgerDto,
  type NoteReceiptDto,
  type OpAmmPoolDto,
  type ProtocolPhase2StatusDto,
  type RfqQuoteRequest,
  type RfqQuoteResponse,
  type Stage3ActionKind,
  type Stage3ActionRequest,
  type Stage3ActionResult,
  type Stage3DataSource,
  type Stage3WalletSigner,
  type StructuredLegDto,
  type StructuredSeriesDto,
  type StructuredSeriesStatus,
  type StructuredSnapshotResponse,
  type StructuredTemplateKind,
  type TrancheKind,
  type TrancheVaultDto,
  type TranchesSnapshotResponse,
  type WatcherReadinessDto,
  type WithdrawNoticeTicketDto,
} from "./stage3Types";

export interface Stage3ClientOptions {
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  ownerPubkey?: string;
  preferOffline?: boolean;
  walletSigner?: Stage3WalletSigner | null;
}

interface OfflineStoreState {
  tranches: TranchesSnapshotResponse;
  structured: StructuredSnapshotResponse;
  genesis: GenesisSnapshotResponse;
  trancheHeldShares: Record<number, bigint>;
  tranchePledgedShares: Record<number, bigint>;
  slot: number;
  txCounter: number;
}

let storeState: OfflineStoreState = createStoreSnapshot(OFFLINE_OWNER_PUBKEY);
const listeners = new Set<() => void>();

function createStoreSnapshot(owner = OFFLINE_OWNER_PUBKEY): OfflineStoreState {
  const initial = createInitialOfflineStore(owner);
  return {
    tranches: initial.tranches,
    structured: initial.structured,
    genesis: initial.genesis,
    trancheHeldShares: {
      1: 1_200_000_000n, // 1,200 mTAIL SPL receipt tokens
      2: 3_500_000_000n, // 3,500 mLP SPL receipt tokens
      3: 5_000_000_000n, // 5,000 mUSD-Senior SPL receipt tokens
    },
    tranchePledgedShares: {
      1: 0n,
      2: 0n,
      3: 0n,
    },
    slot: 312_400_126,
    txCounter: 1,
  };
}

function emitStoreChange(): void {
  for (const fn of listeners) {
    fn();
  }
}

export function resetStage3OfflineStore(owner = OFFLINE_OWNER_PUBKEY): void {
  storeState = createStoreSnapshot(owner);
  emitStoreChange();
}

function resolveGatewayBaseUrl(override?: string): string {
  return (override ?? resolveNetworkConfig("devnet").gatewayUrl).replace(/\/+$/, "");
}

function canAttemptNetworkFetch(opts?: Stage3ClientOptions): boolean {
  if (opts?.preferOffline) return false;
  if (opts?.baseUrl !== undefined && opts.baseUrl.trim() === "") return false;
  const fetchImpl = opts?.fetchFn ?? (typeof globalThis.fetch === "function" ? globalThis.fetch : null);
  if (!fetchImpl) return false;
  if (typeof window === "undefined" && !opts?.fetchFn && !opts?.baseUrl) return false;
  return true;
}

async function fetchGatewayJson<T>(
  path: string,
  init: RequestInit | undefined,
  opts?: Stage3ClientOptions
): Promise<T | null> {
  if (!canAttemptNetworkFetch(opts)) return null;
  const fetchImpl = opts?.fetchFn ?? globalThis.fetch;
  const baseUrl = resolveGatewayBaseUrl(opts?.baseUrl);
  const controller = new AbortController();
  const timeoutMs = opts?.timeoutMs ?? 2_200;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        accept: "application/json",
        ...(init?.body ? { "content-type": "application/json" } : {}),
        ...(init?.headers ?? {}),
      },
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function parseBigIntSafe(raw: string | undefined | null): bigint {
  if (!raw) return 0n;
  try {
    return BigInt(raw);
  } catch {
    return 0n;
  }
}

function makeOfflineSignature(opcodeHex: string, counter: number): string {
  const prefix = opcodeHex.replace(/^0x/i, "").padStart(2, "0");
  const tail = counter.toString(16).padStart(8, "0");
  return `Sim${prefix}MerdStage3${tail}SolanaOfflineProof9xQeWvG816bUx9EPjHmaT23yv`;
}

function computePledgeValueMicro(
  rawAmount: bigint,
  navPerUnitMicro: bigint,
  decimals: number,
  haircutBps: number
): bigint {
  if (rawAmount <= 0n || navPerUnitMicro <= 0n) return 0n;
  const clampedHaircut = Math.max(0, Math.min(10_000, haircutBps));
  const ltvBps = 10_000 - clampedHaircut;
  const scale = 10n ** BigInt(decimals);
  const grossMicro = (rawAmount * navPerUnitMicro) / scale;
  return (grossMicro * BigInt(ltvBps)) / 10_000n;
}

export function getStage3PledgeableAssets(
  tranchesSnap: TranchesSnapshotResponse = storeState.tranches,
  structuredSnap: StructuredSnapshotResponse = storeState.structured,
  ownerPubkey?: string
): CollateralExtPledgeItem[] {
  const items: CollateralExtPledgeItem[] = [];
  const normalizedOwner = ownerPubkey?.trim() || "";
  const distinctOwners = new Set<string>();
  for (const r of structuredSnap.receipts) {
    if (r.owner) distinctOwners.add(r.owner);
  }
  const hasMultipleOwners = distinctOwners.size > 1;

  for (const s of structuredSnap.series) {
    const receipt = normalizedOwner
      ? structuredSnap.receipts.find(
          (r) => r.seriesId === s.seriesId && r.owner === normalizedOwner
        )
      : hasMultipleOwners
        ? undefined
        : structuredSnap.receipts.find((r) => r.seriesId === s.seriesId);
    const activeRaw = parseBigIntSafe(receipt?.sharesActive);
    const pledgedRaw = parseBigIntSafe(receipt?.sharesPledgedMargin);
    const navMicro = parseBigIntSafe(s.navPerShareMicro || "1000000");
    const noteHaircutBps = COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS;
    items.push({
      id: `series-${s.seriesId}`,
      sourceKind: COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL,
      sourceLabel: "StructuredNote SPL",
      receiptMint: s.receiptMint,
      sourceStatePubkey: s.pubkey,
      symbol: s.institutionalName,
      title: s.title,
      balanceRaw: activeRaw.toString(),
      pledgedRaw: pledgedRaw.toString(),
      decimals: 6,
      navPerUnitMicro: navMicro.toString(),
      haircutBps: noteHaircutBps,
      pledgedValueMicro: computePledgeValueMicro(
        pledgedRaw,
        navMicro,
        6,
        noteHaircutBps
      ).toString(),
      maxValueMicro: computePledgeValueMicro(
        activeRaw + pledgedRaw,
        navMicro,
        6,
        noteHaircutBps
      ).toString(),
    });
  }

  for (const v of tranchesSnap.vaults) {
    if (v.kind === 0) continue; // SITG is protocol-owned, non-transferable
    const heldRaw = storeState.trancheHeldShares[v.kind] ?? 0n;
    const pledgedRaw = storeState.tranchePledgedShares[v.kind] ?? 0n;
    const navMicro = parseBigIntSafe(v.navPerShareMicro || "1000000");
    const trancheHaircutBps =
      v.kind === TRANCHE_MUSD_SENIOR
        ? COLLATERAL_EXT_SENIOR_NOTE_HAIRCUT_BPS
        : COLLATERAL_EXT_JUNIOR_TRANCHE_HAIRCUT_BPS;
    items.push({
      id: `tranche-${v.kind}`,
      sourceKind: COLLATERAL_SOURCE_TRANCHE_VAULT_SPL,
      sourceLabel: "TrancheVault SPL",
      receiptMint: v.receiptMint,
      sourceStatePubkey: v.pubkey,
      symbol: v.name,
      title: v.subtitle,
      balanceRaw: heldRaw.toString(),
      pledgedRaw: pledgedRaw.toString(),
      decimals: 6,
      navPerUnitMicro: navMicro.toString(),
      haircutBps: trancheHaircutBps,
      pledgedValueMicro: computePledgeValueMicro(
        pledgedRaw,
        navMicro,
        6,
        trancheHaircutBps
      ).toString(),
      maxValueMicro: computePledgeValueMicro(
        heldRaw + pledgedRaw,
        navMicro,
        6,
        trancheHaircutBps
      ).toString(),
    });
  }

  return items;
}

type JsonRecord = Record<string, unknown>;

function strField(obj: JsonRecord, key: string, fallback = ""): string {
  const v = obj[key];
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  return fallback;
}

function numField(obj: JsonRecord, key: string, fallback = 0): number {
  const v = obj[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim().length > 0) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function boolField(obj: JsonRecord, key: string, fallback = false): boolean {
  const v = obj[key];
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  return fallback;
}

function parseOptionalUintCapField(
  obj: JsonRecord,
  camelKey: string,
  snakeKey: string
): { value: string | undefined; invalid: boolean } {
  const hasCamel = obj[camelKey] !== undefined;
  const hasSnake = obj[snakeKey] !== undefined;
  if (!hasCamel && !hasSnake) {
    return { value: "0", invalid: false };
  }
  const rawVal = hasCamel ? obj[camelKey] : obj[snakeKey];
  if (typeof rawVal === "bigint") {
    return rawVal >= 0n ? { value: rawVal.toString(), invalid: false } : { value: undefined, invalid: true };
  }
  if (typeof rawVal === "number") {
    return Number.isInteger(rawVal) && rawVal >= 0
      ? { value: String(rawVal), invalid: false }
      : { value: undefined, invalid: true };
  }
  if (typeof rawVal === "string") {
    const trimmed = rawVal.trim();
    if (/^\d+$/.test(trimmed)) {
      return { value: trimmed, invalid: false };
    }
    return { value: undefined, invalid: true };
  }
  return { value: undefined, invalid: true };
}

function q64StrToNumber(raw: unknown, fallback = 0): number {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || raw.trim().length === 0) return fallback;
  try {
    return Number(BigInt(raw)) / 2 ** 64;
  } catch {
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  }
}

const LEG_KIND_LABELS: readonly StructuredLegDto["legKindLabel"][] = [
  "SPOT",
  "PERP",
  "OPTION",
  "DIGITAL_SIMPLEX",
  "FIXED_YIELD",
];

function normalizeTrancheVault(raw: JsonRecord, defaults: readonly TrancheVaultDto[]): TrancheVaultDto {
  const kindRaw = numField(raw, "kind", numField(raw, "trancheKind", 3));
  const kind = (kindRaw >= 0 && kindRaw <= 3 ? kindRaw : 3) as TrancheKind;
  const tpl = defaults.find((d) => d.kind === kind) ?? defaults[0]!;
  const realizedEq = parseBigIntSafe(strField(raw, "realizedEquityMicro", tpl.realizedEquityMicro));
  const lockedExp = parseBigIntSafe(strField(raw, "lockedExposureMicro", tpl.lockedExposureMicro));
  const totalShares = parseBigIntSafe(strField(raw, "totalShares", tpl.totalShares));
  const queuedShares = parseBigIntSafe(strField(raw, "queuedSharesTotal", tpl.queuedSharesTotal));
  const navMicro = parseBigIntSafe(strField(raw, "navPerShareMicro", tpl.navPerShareMicro || "1000000"));
  const utilBps =
    typeof raw.utilizationBps === "number"
      ? raw.utilizationBps
      : realizedEq > 0n
        ? Number((lockedExp * 10_000n) / realizedEq)
        : 0;
  const queueBps =
    typeof raw.queueUtilizationBps === "number"
      ? raw.queueUtilizationBps
      : totalShares > 0n
        ? Number((queuedShares * 10_000n) / totalShares)
        : 0;
  const inStressMode = boolField(raw, "inStressMode", tpl.inStressMode);
  const baseExitFeeBps = numField(raw, "baseExitFeeBps", tpl.baseExitFeeBps);
  const utilKinkBps = numField(raw, "utilKinkBps", tpl.utilKinkBps);
  const maxUtilHaircutBps = numField(raw, "maxUtilHaircutBps", tpl.maxUtilHaircutBps);
  const queueKinkBps = numField(raw, "queueKinkBps", tpl.queueKinkBps);
  const maxQueueHaircutBps = numField(raw, "maxQueueHaircutBps", tpl.maxQueueHaircutBps);
  const endogenousGroupIvBps = numField(raw, "endogenousGroupIvBps", tpl.endogenousGroupIvBps);
  const defaultIvAddonBps =
    kind === 1 ? 1_500 : kind === 2 ? 1_000 : kind === 3 ? 200 : 0;
  const defaultStressAddonBps = kind === 1 ? 1_500 : kind === 2 ? 1_000 : 0;
  const ivCatalystAddonBps = numField(
    raw,
    "ivCatalystAddonBps",
    tpl.ivCatalystAddonBps ?? defaultIvAddonBps
  );
  const stressAddonBps = numField(
    raw,
    "stressAddonBps",
    tpl.stressAddonBps ?? defaultStressAddonBps
  );
  const clampedUtilBps = Math.min(10_000, Math.max(0, Math.trunc(utilBps)));
  const clampedQueueBps = Math.min(10_000, Math.max(0, Math.trunc(queueBps)));
  const utilPen =
    clampedUtilBps > utilKinkBps && utilKinkBps < 10_000
      ? Math.floor(
          ((clampedUtilBps - utilKinkBps) *
            (clampedUtilBps - utilKinkBps) *
            maxUtilHaircutBps) /
            ((10_000 - utilKinkBps) * (10_000 - utilKinkBps))
        )
      : 0;
  const queuePen =
    clampedQueueBps > queueKinkBps && queueKinkBps < 10_000
      ? Math.floor(
          ((clampedQueueBps - queueKinkBps) *
            (clampedQueueBps - queueKinkBps) *
            maxQueueHaircutBps) /
            ((10_000 - queueKinkBps) * (10_000 - queueKinkBps))
        )
      : 0;
  const effectiveExitHaircutBps =
    typeof raw.effectiveExitHaircutBps === "number"
      ? raw.effectiveExitHaircutBps
      : Math.min(
          9_500,
          baseExitFeeBps +
            utilPen +
            queuePen +
            (endogenousGroupIvBps > 12_000 ? ivCatalystAddonBps : 0) +
            (inStressMode ? stressAddonBps : 0)
        );
  const shareEpoch = numField(raw, "shareEpoch", tpl.shareEpoch);
  const activeMintEpoch = numField(raw, "activeMintEpoch", tpl.activeMintEpoch ?? shareEpoch);
  const flags = numField(raw, "flags", tpl.flags ?? 0);
  const isSeniorTbillMode = boolField(
    raw,
    "isSeniorTbillMode",
    (flags & TRANCHE_FLAG_SENIOR_TBILL_MODE) !== 0 || Boolean(tpl.isSeniorTbillMode)
  );
  const instantClobCash = parseBigIntSafe(
    strField(raw, "instantCancelableClobCashMicro", tpl.instantCancelableClobCashMicro)
  );
  const sitgBasisReserve = parseBigIntSafe(
    strField(raw, "sitgBasisReserveMicro", tpl.sitgBasisReserveMicro)
  );
  const seniorLoanToMlp = parseBigIntSafe(
    strField(raw, "seniorLoanToMlpMicro", tpl.seniorLoanToMlpMicro)
  );
  const seniorMlpCreditLineBps =
    typeof raw.seniorMlpCreditLineBps === "number"
      ? raw.seniorMlpCreditLineBps
      : kind === 3 && realizedEq > 0n
        ? Number((seniorLoanToMlp * 10_000n) / realizedEq)
        : tpl.seniorMlpCreditLineBps;
  const seniorClobCashRatioBps =
    typeof raw.seniorClobCashRatioBps === "number"
      ? raw.seniorClobCashRatioBps
      : undefined;
  const mlpClobCashToEquityBps =
    typeof raw.mlpClobCashToEquityBps === "number"
      ? raw.mlpClobCashToEquityBps
      : kind === 2 && realizedEq > 0n
        ? Number((instantClobCash * 10_000n) / realizedEq)
        : tpl.mlpClobCashToEquityBps;
  const seniorLoanToClobCashBps =
    typeof raw.seniorLoanToClobCashBps === "number"
      ? raw.seniorLoanToClobCashBps
      : undefined;
  const sitgBasisReserveRatioBps =
    typeof raw.sitgBasisReserveRatioBps === "number"
      ? raw.sitgBasisReserveRatioBps
      : kind === 0 && realizedEq > 0n
        ? Number((sitgBasisReserve * 10_000n) / realizedEq)
        : tpl.sitgBasisReserveRatioBps;
  const capParsed = parseOptionalUintCapField(raw, "depositTvlCapMicro", "deposit_tvl_cap_micro");
  const depositTvlCapMicro = capParsed.value;
  const capInvalid = capParsed.invalid;

  return {
    ...tpl,
    kind,
    slug: strField(raw, "slug", tpl.slug) as TrancheVaultDto["slug"],
    name: strField(raw, "name", tpl.name),
    subtitle: strField(raw, "subtitle", tpl.subtitle),
    pubkey: strField(raw, "pubkey", tpl.pubkey),
    usdcTokenVault: strField(raw, "usdcTokenVault", tpl.usdcTokenVault),
    receiptMint: strField(raw, "receiptMint", tpl.receiptMint),
    queueEscrowAta: strField(raw, "queueEscrowAta", tpl.queueEscrowAta ?? ""),
    realizedEquityMicro: realizedEq.toString(),
    unrealizedPnlInvMicro: strField(raw, "unrealizedPnlInvMicro", "0"),
    pendingLossReserveMicro: strField(raw, "pendingLossReserveMicro", "0"),
    lockedExposureMicro: lockedExp.toString(),
    instantCancelableClobCashMicro: instantClobCash.toString(),
    totalShares: totalShares.toString(),
    queuedSharesTotal: queuedShares.toString(),
    sitgPermanentSeedShares: strField(raw, "sitgPermanentSeedShares", tpl.sitgPermanentSeedShares),
    sitgBasisReserveMicro: sitgBasisReserve.toString(),
    seniorLoanToMlpMicro: seniorLoanToMlp.toString(),
    seniorBasisNotionalMicro: strField(raw, "seniorBasisNotionalMicro", tpl.seniorBasisNotionalMicro),
    cumYieldRoutedMicro: strField(raw, "cumYieldRoutedMicro", tpl.cumYieldRoutedMicro),
    cumLossesAbsorbedMicro: strField(raw, "cumLossesAbsorbedMicro", tpl.cumLossesAbsorbedMicro),
    cumExitHaircutsMicro: strField(raw, "cumExitHaircutsMicro", tpl.cumExitHaircutsMicro),
    cumEpochSettledMicro: strField(raw, "cumEpochSettledMicro", tpl.cumEpochSettledMicro),
    cumDustSweptShares: strField(raw, "cumDustSweptShares", tpl.cumDustSweptShares),
    totalTicketsActive: numField(raw, "totalTicketsActive", 0),
    shareEpoch,
    activeMintEpoch,
    epochRotationPending: boolField(
      raw,
      "epochRotationPending",
      shareEpoch !== activeMintEpoch
    ),
    flags,
    isSeniorTbillMode,
    seniorBasisEmaLastTsS: numField(raw, "seniorBasisEmaLastTsS", tpl.seniorBasisEmaLastTsS ?? 0),
    seniorBasisEmaAprBps: numField(raw, "seniorBasisEmaAprBps", tpl.seniorBasisEmaAprBps ?? 0),
    seniorMlpCreditLineBps,
    seniorClobCashRatioBps,
    seniorLoanToClobCashBps,
    mlpClobCashToEquityBps,
    sitgBasisReserveRatioBps,
    nextTicketId: numField(raw, "nextTicketId", tpl.nextTicketId),
    navPerShareMicro: navMicro.toString(),
    estApyBps: numField(raw, "estApyBps", tpl.estApyBps),
    noticeSec: numField(raw, "noticeSec", tpl.noticeSec),
    epochSec: numField(raw, "epochSec", tpl.epochSec),
    maxEpochOutflowBps: numField(raw, "maxEpochOutflowBps", tpl.maxEpochOutflowBps),
    baseExitFeeBps,
    utilKinkBps,
    maxUtilHaircutBps,
    queueKinkBps,
    maxQueueHaircutBps,
    ivCatalystAddonBps,
    stressAddonBps,
    maxSingleMarketLossBps: numField(raw, "maxSingleMarketLossBps", tpl.maxSingleMarketLossBps),
    maxClusterLossBps: numField(raw, "maxClusterLossBps", tpl.maxClusterLossBps),
    globalDdHaltBps: numField(raw, "globalDdHaltBps", tpl.globalDdHaltBps),
    maxUtilCapBps: numField(raw, "maxUtilCapBps", tpl.maxUtilCapBps),
    endogenousGroupIvBps,
    inStressMode,
    allowDeposit: boolField(raw, "allowDeposit", tpl.allowDeposit),
    utilizationBps: utilBps,
    queueUtilizationBps: queueBps,
    effectiveExitHaircutBps,
    sharePriceUsd: numField(raw, "sharePriceUsd", Number(navMicro) / 1_000_000),
    depositTvlCapMicro,
    ...(capInvalid ? { capInvalid: true } : {}),
  };
}

function normalizeTranchesSnapshot(raw: JsonRecord): Omit<TranchesSnapshotResponse, "source"> {
  const defaults = createInitialTrancheVaults();
  const rawVaults = Array.isArray(raw.vaults) ? (raw.vaults as JsonRecord[]) : [];
  const vaults = rawVaults.map((v) => normalizeTrancheVault(v, defaults));
  const seniorVault = vaults.find((v) => v.kind === 3);
  const mlpVault = vaults.find((v) => v.kind === 2);
  if (mlpVault) {
    const seniorLoanMicro = parseBigIntSafe(
      seniorVault?.seniorLoanToMlpMicro || mlpVault.seniorLoanToMlpMicro || "0"
    );
    const mlpClobCashMicro = parseBigIntSafe(mlpVault.instantCancelableClobCashMicro || "0");
    const computedLoanToClobBps =
      mlpClobCashMicro > 0n
        ? Math.round(Number((seniorLoanMicro * 10_000n) / mlpClobCashMicro))
        : seniorLoanMicro > 0n
          ? 10_000
          : 0;
    const computedClobToLoanBps =
      seniorLoanMicro > 0n
        ? Math.round(Number((mlpClobCashMicro * 10_000n) / seniorLoanMicro))
        : 10_000;
    if (mlpVault.seniorLoanToClobCashBps === undefined) {
      mlpVault.seniorLoanToClobCashBps = computedLoanToClobBps;
    }
    if (seniorVault && seniorVault.seniorLoanToClobCashBps === undefined) {
      seniorVault.seniorLoanToClobCashBps = computedLoanToClobBps;
    }
    if (mlpVault.seniorClobCashRatioBps === undefined) {
      mlpVault.seniorClobCashRatioBps = computedClobToLoanBps;
    }
    if (seniorVault && seniorVault.seniorClobCashRatioBps === undefined) {
      seniorVault.seniorClobCashRatioBps = computedClobToLoanBps;
    }
  }

  const rawTickets = Array.isArray(raw.tickets) ? (raw.tickets as JsonRecord[]) : [];
  const tickets: WithdrawNoticeTicketDto[] = rawTickets.map((t) => {
    const kind = Math.min(3, Math.max(0, numField(t, "trancheKind", 3))) as TrancheKind;
    const vault = vaults.find((v) => v.kind === kind);
    const shares = parseBigIntSafe(strField(t, "shares", "0"));
    const nav = parseBigIntSafe(vault?.navPerShareMicro || "1000000");
    const statusRaw = numField(t, "status", 0);
    return {
      ticketId: numField(t, "ticketId", 0),
      pubkey: strField(t, "pubkey", strField(t, "ticketPda", "")),
      trancheVault: strField(t, "trancheVault", vault?.pubkey ?? ""),
      trancheKind: kind,
      owner: strField(t, "owner", ""),
      shares: shares.toString(),
      requestedTsS: numField(t, "requestedTsS", 0),
      earliestSettleTsS: numField(t, "earliestSettleTsS", 0),
      shareEpochAtReq: numField(t, "shareEpochAtReq", 0),
      status: (statusRaw >= 0 && statusRaw <= 2 ? statusRaw : 0) as 0 | 1 | 2,
      flags: numField(t, "flags", 0),
      appliedHaircutBps: numField(t, "appliedHaircutBps", 0),
      estPayoutMicro: strField(t, "estPayoutMicro", ((shares * nav) / 1_000_000n).toString()),
    };
  });

  const rawClusters = Array.isArray(raw.clusters) ? (raw.clusters as JsonRecord[]) : [];
  const clusters: CorrelationClusterDto[] = rawClusters.map((c) => {
    const clusterId = numField(c, "clusterId", 0);
    const flags = numField(c, "flags", 0);
    return {
      clusterId,
      pubkey: strField(c, "pubkey", ""),
      name: strField(c, "name", clusterId === 0 ? "Cluster 0 · SOL Core" : `Cluster ${clusterId}`),
      windowStartTsS: numField(c, "windowStartTsS", 0),
      lastUpdateTsS: numField(c, "lastUpdateTsS", 0),
      sitgClusterLoss24hMicro: strField(c, "sitgClusterLoss24hMicro", "0"),
      mTailClusterLoss24hMicro: strField(c, "mTailClusterLoss24hMicro", "0"),
      mLpClusterLoss24hMicro: strField(c, "mLpClusterLoss24hMicro", "0"),
      clusterOiNotionalMicro: strField(c, "clusterOiNotionalMicro", "0"),
      maxClusterOiMicro: strField(c, "maxClusterOiMicro", "0"),
      clusterBackstopDrawnMicro: strField(c, "clusterBackstopDrawnMicro", "0"),
      maxClusterLossOverrideBps: numField(c, "maxClusterLossOverrideBps", 0),
      endogenousGroupIvBps: numField(c, "endogenousGroupIvBps", 0),
      activeMarketCount: numField(c, "activeMarketCount", 0),
      frozen: boolField(c, "frozen", (flags & 1) !== 0),
      anomalyHalt: boolField(c, "anomalyHalt", (flags & 2) !== 0),
    };
  });

  const rawLedgers = Array.isArray(raw.riskLedgers) ? (raw.riskLedgers as JsonRecord[]) : [];
  const riskLedgers: MarketRiskLedgerDto[] = rawLedgers.map((l) => {
    const marketId = numField(l, "marketId", 0);
    const flags = numField(l, "flags", 0);
    const tier = Math.min(2, Math.max(0, numField(l, "marketTier", 0))) as 0 | 1 | 2;
    const defaultSym =
      marketId === 1
        ? "SOL-PERP"
        : marketId === 2
          ? "BTC-PERP"
          : marketId === 3
            ? "SOL-CLOSE-24H"
            : `MKT-${marketId}`;
    return {
      marketId,
      pubkey: strField(l, "pubkey", ""),
      symbol: strField(l, "symbol", defaultSym),
      clusterId: numField(l, "clusterId", 0),
      marketTier: tier,
      dEffMicro: strField(l, "dEffMicro", "0"),
      aggBadDebt10mMicro: strField(l, "aggBadDebt10mMicro", "0"),
      sitgLoss24hMicro: strField(l, "sitgLoss24hMicro", "0"),
      mTailLoss24hMicro: strField(l, "mTailLoss24hMicro", "0"),
      mLpLoss24hMicro: strField(l, "mLpLoss24hMicro", "0"),
      feeResLoss24hMicro: strField(l, "feeResLoss24hMicro", "0"),
      adlExtinguishedTotalMicro: strField(l, "adlExtinguishedTotalMicro", "0"),
      gradNetBurnedFeesMicro: strField(l, "gradNetBurnedFeesMicro", "0"),
      gradActiveBondMicro: strField(l, "gradActiveBondMicro", "0"),
      inAnomalyCooldown: boolField(l, "inAnomalyCooldown", false),
      anomalyCooldownUntilTsS: numField(l, "anomalyCooldownUntilTsS", 0),
      seniorExemptConfirmed: boolField(l, "seniorExemptConfirmed", (flags & 1) !== 0),
    };
  });

  return {
    vaults,
    tickets,
    clusters,
    riskLedgers,
    tsMs: numField(raw, "tsMs", Date.now()),
  };
}

function parseOptionalPoolIdU16(v: unknown): number | undefined {
  if (typeof v === "number") {
    return Number.isInteger(v) && v >= 0 && v <= 0xffff ? v : undefined;
  }
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isInteger(parsed) && parsed >= 0 && parsed <= 0xffff ? parsed : undefined;
    }
  }
  return undefined;
}

function normalizeStructuredSnapshot(raw: JsonRecord): Omit<StructuredSnapshotResponse, "source"> {
  const poolDefault = createInitialOpAmmPools()[0]!;
  const seriesDefaults = createInitialStructuredSeries();

  const rawPools = Array.isArray(raw.pools) ? (raw.pools as JsonRecord[]) : [];
  const pools: OpAmmPoolDto[] = rawPools.map((p) => {
    const maxCapParsed = parseOptionalUintCapField(p, "maxPoolTvlCapMicro", "max_pool_tvl_cap_micro");
    const activeParsed = parseOptionalUintCapField(
      p,
      "activeUnderwrittenPrincipalMicro",
      "active_underwritten_principal_micro"
    );
    const hasCamelPoolId = p.poolId !== undefined;
    const hasSnakePoolId = p.pool_id !== undefined;
    const hasPoolId = hasCamelPoolId || hasSnakePoolId;
    const rawPoolId = hasCamelPoolId ? p.poolId : hasSnakePoolId ? p.pool_id : undefined;
    const parsedPoolId = parseOptionalPoolIdU16(rawPoolId);
    const poolIdInvalid = hasPoolId && parsedPoolId === undefined;
    const poolCapInvalid = maxCapParsed.invalid || activeParsed.invalid || poolIdInvalid;
    return {
      ...poolDefault,
      pubkey: strField(p, "pubkey", poolDefault.pubkey),
      poolId: poolIdInvalid ? -1 : (parsedPoolId ?? 0),
      riskGroupId: numField(p, "riskGroupId", 0),
      isPaused: boolField(p, "isPaused", false),
      minDigitalCliffTauMin: numField(p, "minDigitalCliffTauMin", poolDefault.minDigitalCliffTauMin),
      eMlpMicro: strField(p, "eMlpMicro", poolDefault.eMlpMicro),
      sviA: typeof p.sviA === "number" ? p.sviA : q64StrToNumber(p.sviAQ64, poolDefault.sviA),
      sviB: typeof p.sviB === "number" ? p.sviB : q64StrToNumber(p.sviBQ64, poolDefault.sviB),
      sviRho: typeof p.sviRho === "number" ? p.sviRho : q64StrToNumber(p.sviRhoQ64, poolDefault.sviRho),
      sviM: typeof p.sviM === "number" ? p.sviM : q64StrToNumber(p.sviMQ64, poolDefault.sviM),
      sviSigma: typeof p.sviSigma === "number" ? p.sviSigma : q64StrToNumber(p.sviSigmaQ64, poolDefault.sviSigma),
      g0DeltaUsd: typeof p.g0DeltaUsd === "number" ? p.g0DeltaUsd : q64StrToNumber(p.g0DeltaQ64, 0),
      g0GammaUsd: typeof p.g0GammaUsd === "number" ? p.g0GammaUsd : q64StrToNumber(p.g0GammaQ64, 0),
      g0VegaUsd: typeof p.g0VegaUsd === "number" ? p.g0VegaUsd : q64StrToNumber(p.g0VegaQ64, 0),
      g0FundingUsd: typeof p.g0FundingUsd === "number" ? p.g0FundingUsd : q64StrToNumber(p.g0FundingQ64, 0),
      g0JumpUsd: typeof p.g0JumpUsd === "number" ? p.g0JumpUsd : q64StrToNumber(p.g0JumpQ64, 0),
      sigmaSpotBps: numField(p, "sigmaSpotBps", poolDefault.sigmaSpotBps),
      sigmaVolBps: numField(p, "sigmaVolBps", poolDefault.sigmaVolBps),
      sigmaFundingBps: numField(p, "sigmaFundingBps", poolDefault.sigmaFundingBps),
      lambdaDeltaBps: numField(p, "lambdaDeltaBps", poolDefault.lambdaDeltaBps),
      lambdaGammaBps: numField(p, "lambdaGammaBps", poolDefault.lambdaGammaBps),
      lambdaVegaBps: numField(p, "lambdaVegaBps", poolDefault.lambdaVegaBps),
      lambdaFundingBps: numField(p, "lambdaFundingBps", poolDefault.lambdaFundingBps),
      lambdaJumpBps: numField(p, "lambdaJumpBps", poolDefault.lambdaJumpBps),
      kappaTailBps: numField(p, "kappaTailBps", poolDefault.kappaTailBps),
      kappaPinE5: numField(p, "kappaPinE5", poolDefault.kappaPinE5),
      kappaCliffBaseBps: numField(p, "kappaCliffBaseBps", poolDefault.kappaCliffBaseBps),
      lockupFactorBps: numField(p, "lockupFactorBps", poolDefault.lockupFactorBps),
      totalNotionalUnderwrittenMicro: strField(p, "totalNotionalUnderwrittenMicro", "0"),
      totalSpreadEarnedMicro: strField(p, "totalSpreadEarnedMicro", "0"),
      totalUserDiscountMicro: strField(p, "totalUserDiscountMicro", "0"),
      lastSpotMicro: strField(p, "lastSpotMicro", poolDefault.lastSpotMicro),
      lastUpdateTsS: numField(p, "lastUpdateTsS", poolDefault.lastUpdateTsS),
      rfqReplayNonceEpoch: strField(p, "rfqReplayNonceEpoch", "0"),
      maxPoolTvlCapMicro: maxCapParsed.value,
      activeUnderwrittenPrincipalMicro: activeParsed.value,
      ...(poolCapInvalid ? { capInvalid: true } : {}),
    };
  });

  const rawSeries = Array.isArray(raw.series) ? (raw.series as JsonRecord[]) : [];
  const series: StructuredSeriesDto[] = rawSeries.map((s) => {
    const seriesId = numField(s, "seriesId", 1);
    const tKindRaw = numField(s, "templateKind", Math.max(0, Math.min(13, seriesId - 1)));
    const templateKind = (tKindRaw >= 0 && tKindRaw <= 13 ? tKindRaw : 0) as StructuredTemplateKind;
    const tpl =
      seriesDefaults.find((d) => d.templateKind === templateKind) ??
      seriesDefaults[0]!;
    const rawLegs = Array.isArray(s.legs) ? (s.legs as JsonRecord[]) : [];
    const legs: StructuredLegDto[] = rawLegs.map((lg, idx) => {
      const tplLeg = tpl.legs[idx];
      const legKindNum = Math.min(4, Math.max(0, numField(lg, "legKind", 0))) as StructuredLegDto["legKind"];
      const flags = numField(lg, "flags", 0);
      const legKindLabel =
        (strField(lg, "legKindLabel") as StructuredLegDto["legKindLabel"]) ||
        LEG_KIND_LABELS[legKindNum] ||
        "SPOT";
      return {
        index: numField(lg, "index", idx),
        marketId: numField(lg, "marketId", tplLeg?.marketId ?? 0),
        legKind: legKindNum,
        legKindLabel,
        flags,
        isPut: boolField(lg, "isPut", (flags & 1) !== 0),
        isAboveDig: boolField(lg, "isAboveDig", (flags & 2) !== 0),
        extinguished: boolField(
          lg,
          "extinguished",
          boolField(lg, "isExtinguished", (flags & 4) !== 0)
        ),
        isJitoSol: boolField(lg, "isJitoSol", (flags & 8) !== 0),
        isBarrierDi: boolField(lg, "isBarrierDi", (flags & 16) !== 0),
        isKnockOut: boolField(lg, "isKnockOut", (flags & 32) !== 0),
        isDcrCredit: boolField(lg, "isDcrCredit", (flags & 64) !== 0),
        isEquationOrFundSwap: boolField(lg, "isEquationOrFundSwap", (flags & 128) !== 0),
        baseSpreadBps: numField(lg, "baseSpreadBps", 0),
        advSelBps: numField(lg, "advSelBps", 0),
        qtyPerShareE6: strField(lg, "qtyPerShareE6", "0"),
        strikeMicro: strField(lg, "strikeMicro", "0"),
        tauDaysE4: numField(lg, "tauDaysE4", 0),
        extHedgeFloorBps: numField(lg, "extHedgeFloorBps", 0),
        survivalWeightBps: numField(lg, "survivalWeightBps", 10_000),
        label: strField(lg, "label", tplLeg?.label ?? `${legKindLabel} Leg ${idx + 1}`),
        q64FairUsdMicro: strField(lg, "q64FairUsdMicro", tplLeg?.q64FairUsdMicro ?? "0"),
      };
    });
    const statusNum = Math.min(9, Math.max(0, numField(s, "status", 1))) as StructuredSeriesStatus;
    const pubkey = strField(s, "pubkey", strField(s, "seriesPda", tpl.pubkey));
    const rawBarrierKi = strField(s, "barrierKiMicro", tpl.barrierKiMicro);
    const rawKnockOut = strField(s, "knockOutBarrierMicro", tpl.knockOutBarrierMicro ?? "");
    const isSharkFin = templateKind === 7;
    const normalizedKnockOut = isSharkFin
      ? (rawKnockOut && rawKnockOut !== "0" ? rawKnockOut : rawBarrierKi) || undefined
      : rawKnockOut || undefined;
    const normalizedBarrierKi = isSharkFin ? "0" : rawBarrierKi;
    const rawBoundPoolId = s.boundPoolId !== undefined ? s.boundPoolId : s.bound_pool_id;
    const boundPoolId = parseOptionalPoolIdU16(rawBoundPoolId);
    const rawBindingPrincipal =
      s.bindingActivePrincipalMicro ?? s.binding_active_principal_micro;
    const bindingActivePrincipalMicro =
      typeof rawBindingPrincipal === "string" && rawBindingPrincipal.trim().length > 0
        ? rawBindingPrincipal.trim()
        : typeof rawBindingPrincipal === "number" || typeof rawBindingPrincipal === "bigint"
          ? String(rawBindingPrincipal)
          : undefined;
    return {
      ...tpl,
      seriesId,
      slug: strField(s, "slug", tpl.slug),
      pubkey,
      creator: strField(s, "creator", tpl.creator),
      receiptMint: strField(s, "receiptMint", tpl.receiptMint),
      marginAccount: strField(s, "marginAccount", tpl.marginAccount),
      usdcVault: strField(s, "usdcVault", tpl.usdcVault),
      templateKind,
      seriesType: (numField(s, "seriesType", tpl.seriesType) === 1 ? 1 : 0) as 0 | 1,
      status: statusNum,
      statusLabel: strField(
        s,
        "statusLabel",
        statusNum === 1 ? tpl.statusLabel : SERIES_STATUS_LABELS[statusNum] ?? `Status ${statusNum}`
      ),
      title: strField(s, "title", tpl.title),
      institutionalName: strField(s, "institutionalName", tpl.institutionalName),
      subtitle: strField(s, "subtitle", tpl.subtitle),
      goalCategory: strField(s, "goalCategory", tpl.goalCategory) as StructuredSeriesDto["goalCategory"],
      phaseTag: (strField(s, "phaseTag", tpl.phaseTag ?? (templateKind <= 2 ? "phase-0" : "phase-1")) as "phase-0" | "phase-1"),
      navPerShareMicro: strField(s, "navPerShareMicro", tpl.navPerShareMicro),
      totalSharesMinted: strField(s, "totalSharesMinted", tpl.totalSharesMinted),
      totalPrincipalUsdcMicro: strField(s, "totalPrincipalUsdcMicro", tpl.totalPrincipalUsdcMicro),
      reserveBufferUsdcMicro: strField(s, "reserveBufferUsdcMicro", "0"),
      unvestedDiscountPoolMicro: strField(s, "unvestedDiscountPoolMicro", "0"),
      cliffVestEndTsS: numField(s, "cliffVestEndTsS", tpl.cliffVestEndTsS),
      expiryTsS: numField(s, "expiryTsS", tpl.expiryTsS),
      nextObsTsS: numField(s, "nextObsTsS", tpl.nextObsTsS),
      obsIndex: numField(s, "obsIndex", 0),
      obsCount: numField(s, "obsCount", tpl.obsCount),
      obsDeferStartTsS: numField(s, "obsDeferStartTsS", 0),
      lastFundingCheckTsS: numField(s, "lastFundingCheckTsS", 0),
      negFundingStreak8h: numField(s, "negFundingStreak8h", 0),
      circuitBreakerTripped: boolField(s, "circuitBreakerTripped", false),
      knockInTriggered: boolField(s, "knockInTriggered", statusNum === 3),
      knockOutTriggered: boolField(s, "knockOutTriggered", statusNum === 7),
      dcrTriggered: boolField(s, "dcrTriggered", statusNum === 8),
      strikePriceMicro: strField(s, "strikePriceMicro", tpl.strikePriceMicro),
      barrierKiMicro: normalizedBarrierKi,
      knockOutBarrierMicro: normalizedKnockOut,
      autocallBarrierMicro: strField(s, "autocallBarrierMicro", tpl.autocallBarrierMicro ?? "") || undefined,
      couponBps: numField(s, "couponBps", tpl.couponBps),
      earlyExitFeeBps: numField(s, "earlyExitFeeBps", tpl.earlyExitFeeBps) & 0x3fff,
      seriesPoolBound: boolField(
        s,
        "seriesPoolBound",
        (numField(s, "earlyExitFeeBps", 0) & 0x8000) !== 0
      ),
      seriesPoolCapTracked: boolField(
        s,
        "seriesPoolCapTracked",
        (numField(s, "earlyExitFeeBps", 0) & 0x4000) !== 0
      ),
      ...(boundPoolId !== undefined ? { boundPoolId } : {}),
      ...(bindingActivePrincipalMicro !== undefined ? { bindingActivePrincipalMicro } : {}),
      noticePeriodSec: numField(s, "noticePeriodSec", tpl.noticePeriodSec),
      pythLazerFeedId: numField(s, "pythLazerFeedId", tpl.pythLazerFeedId),
      riskGroupId: numField(s, "riskGroupId", tpl.riskGroupId),
      settledSpotMicro: strField(s, "settledSpotMicro", "0"),
      settledPayoutPerShareMicro: strField(s, "settledPayoutPerShareMicro", "0"),
      accruedSpreadUsdcMicro: strField(s, "accruedSpreadUsdcMicro", "0"),
      legs: legs.length > 0 ? legs : tpl.legs,
      spotRefMicro: strField(s, "spotRefMicro", pools[0]?.lastSpotMicro || tpl.spotRefMicro),
      solscanSeriesUrl: strField(s, "solscanSeriesUrl", `https://solscan.io/account/${pubkey}?cluster=devnet`),
    };
  });

  const rawReceipts = Array.isArray(raw.receipts) ? (raw.receipts as JsonRecord[]) : [];
  const receipts: NoteReceiptDto[] = rawReceipts.map((r) => {
    const boundPoolFlags = numField(r, "boundPoolFlags", numField(r, "bound_pool_flags", 0));
    const hasReceiptBoundPoolId = r.boundPoolId !== undefined || r.bound_pool_id !== undefined;
    const rawReceiptBoundPoolId =
      r.boundPoolId !== undefined ? r.boundPoolId : r.bound_pool_id;
    const parsedReceiptBoundPoolId = parseOptionalPoolIdU16(rawReceiptBoundPoolId);
    const receiptBoundPoolId = hasReceiptBoundPoolId
      ? parsedReceiptBoundPoolId
      : (boundPoolFlags & 1) !== 0
        ? undefined
        : 0;
    return {
      pubkey: strField(r, "pubkey", ""),
      seriesPubkey: strField(r, "seriesPubkey", strField(r, "series", "")),
      seriesId: numField(r, "seriesId", 1),
      owner: strField(r, "owner", ""),
      sharesMinted: strField(r, "sharesMinted", "0"),
      sharesActive: strField(r, "sharesActive", "0"),
      sharesPledgedMargin: strField(r, "sharesPledgedMargin", "0"),
      entryUsdcMicro: strField(r, "entryUsdcMicro", "0"),
      entryNavMicro: strField(r, "entryNavMicro", "1000000"),
      opammDiscountSavedMicro: strField(r, "opammDiscountSavedMicro", "0"),
      noticeShares: strField(r, "noticeShares", "0"),
      noticeUnlockTsS: numField(r, "noticeUnlockTsS", 0),
      mintedTsS: numField(r, "mintedTsS", 0),
      couponsClaimedMicro: strField(r, "couponsClaimedMicro", "0"),
      redeemedUsdcMicro: strField(r, "redeemedUsdcMicro", "0"),
      lastExecPriceMicro: strField(r, "lastExecPriceMicro", "1000000"),
      execSource: (numField(r, "execSource", 0) === 1 ? 1 : 0) as 0 | 1,
      flags: numField(r, "flags", 0),
      boundPoolFlags,
      ...(receiptBoundPoolId !== undefined ? { boundPoolId: receiptBoundPoolId } : {}),
    };
  });

  return {
    pools,
    series,
    receipts,
    tsMs: numField(raw, "tsMs", Date.now()),
  };
}

function normalizeRfqQuote(
  raw: JsonRecord,
  series: StructuredSeriesDto,
  req: RfqQuoteRequest
): RfqQuoteResponse {
  const sharesBig = parseBigIntSafe(strField(raw, "shares", req.shares));
  const navMicro = parseBigIntSafe(series.navPerShareMicro || "1000000");
  const notionalMicro = (sharesBig * navMicro) / 1_000_000n;
  const winningSpread = parseBigIntSafe(strField(raw, "winningSpreadMicro", "0"));
  const defaultGross = (notionalMicro * BigInt(Math.round(series.legByLegBps * 100))) / 1_000_000n;
  const legByLegSpread = parseBigIntSafe(
    strField(raw, "legByLegSpreadMicro", (defaultGross > winningSpread ? defaultGross : winningSpread).toString())
  );
  const savings =
    typeof raw.savingsMicro === "string"
      ? parseBigIntSafe(raw.savingsMicro)
      : legByLegSpread > winningSpread
        ? legByLegSpread - winningSpread
        : 0n;
  const savingsPct =
    typeof raw.savingsPct === "number"
      ? raw.savingsPct
      : legByLegSpread > 0n
        ? Math.round(Number((savings * 10_000n) / legByLegSpread) / 100)
        : 0;
  const edIxRaw = (raw.ed25519VerifyIx ?? {}) as JsonRecord;
  const edKeysRaw = Array.isArray(edIxRaw.keys) ? (edIxRaw.keys as JsonRecord[]) : [];
  const isValidPoolIdU16 = (v: unknown): v is number =>
    typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffff;
  const rawPoolId = raw.poolId;
  const rawPoolIdInvalid = rawPoolId !== undefined && !isValidPoolIdU16(rawPoolId);
  const validReqPoolId = isValidPoolIdU16(req.poolId) ? req.poolId : undefined;
  const resolvedPoolId = isValidPoolIdU16(rawPoolId)
    ? rawPoolId
    : rawPoolId === undefined
      ? validReqPoolId
      : undefined;
  const opAmmSpreadStr = strField(raw, "opAmmSpreadMicro", "0");
  const effectiveWinningSource: "MAKER_RFQ" | "OP_AMM" =
    rawPoolIdInvalid || strField(raw, "winningSource", "MAKER_RFQ") === "OP_AMM"
      ? "OP_AMM"
      : "MAKER_RFQ";
  const effectiveWinningSpread = rawPoolIdInvalid
    ? parseBigIntSafe(opAmmSpreadStr)
    : winningSpread;
  const effectiveSavings = rawPoolIdInvalid
    ? legByLegSpread > effectiveWinningSpread
      ? legByLegSpread - effectiveWinningSpread
      : 0n
    : savings;
  const effectiveSavingsPct = rawPoolIdInvalid
    ? legByLegSpread > 0n
      ? Math.round(Number((effectiveSavings * 10_000n) / legByLegSpread) / 100)
      : 0
    : savingsPct;
  return {
    makerPubkey: strField(raw, "makerPubkey", ""),
    seriesPubkey: strField(raw, "seriesPubkey", series.pubkey),
    ...(resolvedPoolId !== undefined ? { poolId: resolvedPoolId } : {}),
    side: (numField(raw, "side", req.side) === 1 ? 1 : 0) as 0 | 1,
    shares: sharesBig.toString(),
    quoteSpreadMicro: strField(raw, "quoteSpreadMicro", "0"),
    opAmmSpreadMicro: opAmmSpreadStr,
    legByLegSpreadMicro: legByLegSpread.toString(),
    winningSpreadMicro: effectiveWinningSpread.toString(),
    savingsMicro: effectiveSavings.toString(),
    savingsPct: effectiveSavingsPct,
    winningSource: effectiveWinningSource,
    expiryTsS: numField(raw, "expiryTsS", 0),
    nonce: strField(raw, "nonce", "0"),
    messageHex: strField(raw, "messageHex", ""),
    signatureHex: strField(raw, "signatureHex", ""),
    ed25519VerifyIx: {
      programId: strField(edIxRaw, "programId", ""),
      keys: edKeysRaw.map((k) => ({
        pubkey: strField(k, "pubkey", ""),
        isSigner: boolField(k, "isSigner", false),
        isWritable: boolField(k, "isWritable", false),
      })),
      dataBase64: strField(edIxRaw, "dataBase64", ""),
    },
    expiresAtMs: numField(raw, "expiresAtMs", Date.now() + 20_000),
    source: "gateway",
  };
}

const TARGET_KIND_LABELS: readonly FairGenesisAuctionDto["targetKindLabel"][] = [
  "Spot",
  "Perp",
  "Prediction",
  "Structured Note",
];

function normalizeGenesisSnapshot(raw: JsonRecord): Omit<GenesisSnapshotResponse, "source"> {
  const auctionDefaults = createInitialGenesisAuctions();
  const rawAuctions = Array.isArray(raw.auctions) ? (raw.auctions as JsonRecord[]) : [];
  const auctions: FairGenesisAuctionDto[] = rawAuctions.map((a, idx) => {
    const auctionId = numField(a, "auctionId", idx + 1);
    const tpl =
      auctionDefaults.find((d) => d.auctionId === auctionId) ??
      auctionDefaults[idx % auctionDefaults.length]!;
    const targetKindNum = Math.min(3, Math.max(0, numField(a, "targetKind", tpl.targetKind))) as GenesisTargetKind;
    const phaseNum = Math.min(6, Math.max(0, numField(a, "phase", 1))) as GenesisPhase;
    const bidCount = numField(a, "bidCount", 0);
    const cancelledCount = numField(a, "cancelledCount", 0);
    const revealedCount = numField(a, "revealedCount", 0);
    const unrevealed = numField(
      a,
      "unrevealedCommittedCount",
      Math.max(0, bidCount - cancelledCount - revealedCount)
    );
    const wMinSlot = numField(a, "wMinSlot", tpl.wMinSlot);
    const teeBondMicro = strField(a, "teeBondMicro", tpl.teeBondMicro);
    const defaultGates = {
      ...tpl.graduationGates,
      backstopCapMicro: (((parseBigIntSafe(tpl.graduationGates.feeReserveMicro) + parseBigIntSafe(teeBondMicro)) * 8_000n) / 10_000n).toString(),
    };
    const rawGates = a.graduationGates && typeof a.graduationGates === "object"
      ? (a.graduationGates as JsonRecord)
      : null;

    return {
      ...tpl,
      auctionId,
      pubkey: strField(a, "pubkey", tpl.pubkey),
      slug: strField(a, "slug", `genesis-${auctionId}`),
      title: strField(a, "title", `Fair-Genesis Auction #${auctionId}`),
      symbol: strField(a, "symbol", `FG-${auctionId}`),
      targetKind: targetKindNum,
      targetKindLabel: (strField(a, "targetKindLabel") as FairGenesisAuctionDto["targetKindLabel"]) || TARGET_KIND_LABELS[targetKindNum] || "Spot",
      creator: strField(a, "creator", tpl.creator),
      targetMintOrMarket: strField(a, "targetMintOrMarket", tpl.targetMintOrMarket),
      usdcVault: strField(a, "usdcVault", tpl.usdcVault),
      tokenVault: strField(a, "tokenVault", tpl.tokenVault),
      sumTreeRootHex: strField(a, "sumTreeRootHex", tpl.sumTreeRootHex),
      commitChainHashHex: strField(a, "commitChainHashHex", tpl.commitChainHashHex),
      totalSupplyLots: strField(a, "totalSupplyLots", tpl.totalSupplyLots),
      p1SupplyLots: strField(a, "p1SupplyLots", tpl.p1SupplyLots),
      p2SupplyLots: strField(a, "p2SupplyLots", tpl.p2SupplyLots),
      allocatedSupplyLots: strField(a, "allocatedSupplyLots", "0"),
      p1ClearedLots: strField(a, "p1ClearedLots", "0"),
      anchorFloorPriceMicro: strField(a, "anchorFloorPriceMicro", tpl.anchorFloorPriceMicro),
      p1ClearingPriceMicro: strField(a, "p1ClearingPriceMicro", "0"),
      lastClearingPriceMicro: strField(a, "lastClearingPriceMicro", tpl.lastClearingPriceMicro),
      organicQuorumMicro: strField(a, "organicQuorumMicro", tpl.organicQuorumMicro),
      totalEscrowedUsdcMicro: strField(a, "totalEscrowedUsdcMicro", "0"),
      totalClearedUsdcMicro: strField(a, "totalClearedUsdcMicro", "0"),
      polUsdcMicro: strField(a, "polUsdcMicro", "0"),
      polTokenLots: strField(a, "polTokenLots", "0"),
      maxBidUsdcMicro: strField(a, "maxBidUsdcMicro", tpl.maxBidUsdcMicro),
      antiSpamFeeMicro: strField(a, "antiSpamFeeMicro", tpl.antiSpamFeeMicro),
      teeBondMicro,
      startSlot: numField(a, "startSlot", tpl.startSlot),
      wMinSlot,
      wMaxSlot: numField(a, "wMaxSlot", tpl.wMaxSlot),
      p1CloseSlot: numField(a, "p1CloseSlot", 0),
      challengeEndSlot: numField(a, "challengeEndSlot", 0),
      p2EndSlot: numField(a, "p2EndSlot", tpl.p2EndSlot),
      vestEndSlot: numField(a, "vestEndSlot", tpl.vestEndSlot),
      p2RevealEndSlot: numField(a, "p2RevealEndSlot", tpl.p2RevealEndSlot),
      minSlotDelay: numField(a, "minSlotDelay", tpl.minSlotDelay),
      currentSlot: numField(a, "currentSlot", wMinSlot),
      rootTotalEscrowMicro: strField(a, "rootTotalEscrowMicro", "0"),
      bidCount,
      rootBidCount: numField(a, "rootBidCount", bidCount),
      revealedCount,
      cancelledCount,
      unrevealedCommittedCount: unrevealed,
      p1FeeBps: numField(a, "p1FeeBps", tpl.p1FeeBps),
      p2FeeBps: numField(a, "p2FeeBps", tpl.p2FeeBps),
      skimTier1Bps: numField(a, "skimTier1Bps", tpl.skimTier1Bps),
      skimTier2Bps: numField(a, "skimTier2Bps", tpl.skimTier2Bps),
      phase: phaseNum,
      currentP2Epoch: numField(a, "currentP2Epoch", 0),
      teeSlashed: boolField(a, "teeSlashed", false),
      p1QuorumMet: boolField(a, "p1QuorumMet", false),
      epochClearingPrices: Array.isArray(a.epochClearingPrices) ? (a.epochClearingPrices as string[]) : tpl.epochClearingPrices,
      epochAllocatedLots: Array.isArray(a.epochAllocatedLots) ? (a.epochAllocatedLots as string[]) : tpl.epochAllocatedLots,
      epochRaisedUsdc: Array.isArray(a.epochRaisedUsdc) ? (a.epochRaisedUsdc as string[]) : tpl.epochRaisedUsdc,
      p2EpochDemandUsdc: Array.isArray(a.p2EpochDemandUsdc) ? (a.p2EpochDemandUsdc as string[]) : tpl.p2EpochDemandUsdc,
      bucketTickPricesMicro: Array.isArray(a.bucketTickPricesMicro) ? (a.bucketTickPricesMicro as string[]) : tpl.bucketTickPricesMicro,
      priceHistogramUsdc: Array.isArray(a.priceHistogramUsdc) ? (a.priceHistogramUsdc as string[]) : tpl.priceHistogramUsdc,
      p1EndBidSeq: numField(a, "p1EndBidSeq", tpl.p1EndBidSeq ?? 0),
      p1RevealEndSlot: numField(a, "p1RevealEndSlot", tpl.p1RevealEndSlot ?? 0),
      p2ClearingLocked: boolField(a, "p2ClearingLocked", Boolean(tpl.p2ClearingLocked)),
      p2RevealedPendingSettle: numField(a, "p2RevealedPendingSettle", tpl.p2RevealedPendingSettle ?? 0),
      polReserveLots: strField(a, "polReserveLots", tpl.polReserveLots ?? "0"),
      treasuryUsdcMicro: strField(a, "treasuryUsdcMicro", tpl.treasuryUsdcMicro ?? "0"),
      belowFloorEscrowMicro: strField(a, "belowFloorEscrowMicro", tpl.belowFloorEscrowMicro ?? "0"),
      vrfPayloadSizeBytes: numField(a, "vrfPayloadSizeBytes", tpl.vrfPayloadSizeBytes ?? GENESIS_VRF_PAYLOAD_SIZE_BYTES),
      graduationGates: rawGates
        ? {
            feeReserveMet: boolField(rawGates, "feeReserveMet", defaultGates.feeReserveMet),
            feeReserveMicro: strField(rawGates, "feeReserveMicro", defaultGates.feeReserveMicro),
            activeDepthHours: numField(rawGates, "activeDepthHours", defaultGates.activeDepthHours),
            requiredDepthHours: numField(rawGates, "requiredDepthHours", defaultGates.requiredDepthHours),
            uniqueTraders: numField(rawGates, "uniqueTraders", defaultGates.uniqueTraders),
            requiredUniqueTraders: numField(rawGates, "requiredUniqueTraders", defaultGates.requiredUniqueTraders),
            creatorBondDays: numField(rawGates, "creatorBondDays", defaultGates.creatorBondDays),
            requiredBondDays: numField(rawGates, "requiredBondDays", defaultGates.requiredBondDays),
            backstopCapMicro: strField(rawGates, "backstopCapMicro", defaultGates.backstopCapMicro),
          }
        : defaultGates,
    };
  });

  const rawReceipts = Array.isArray(raw.receipts) ? (raw.receipts as JsonRecord[]) : [];
  const receipts: GenesisBidReceiptDto[] = rawReceipts.map((r) => {
    const auctionId = numField(r, "auctionId", 1);
    const parentAuction = auctions.find((a) => a.auctionId === auctionId);
    const statusNum = Math.min(6, Math.max(0, numField(r, "status", 0))) as GenesisBidReceiptDto["status"];
    const phaseFilledNum = Math.min(3, Math.max(0, numField(r, "phaseFilled", 0))) as GenesisBidReceiptDto["phaseFilled"];
    return {
      pubkey: strField(r, "pubkey", ""),
      auctionId,
      bidder: strField(r, "bidder", ""),
      bidCommitHex: strField(r, "bidCommitHex", ""),
      escrowUsdcMicro: strField(r, "escrowUsdcMicro", "0"),
      allocatedLots: strField(r, "allocatedLots", "0"),
      entryPriceMicro: strField(r, "entryPriceMicro", "0"),
      maxPriceMicro: strField(r, "maxPriceMicro", strField(r, "entryPriceMicro", "0")),
      refundUsdcMicro: strField(r, "refundUsdcMicro", "0"),
      commitSlot: numField(r, "commitSlot", 0),
      bidSeq: numField(r, "bidSeq", 0),
      bucketIdx: numField(r, "bucketIdx", 0),
      status: statusNum,
      phaseFilled: phaseFilledNum,
      currentPriceMicro: strField(r, "currentPriceMicro", parentAuction?.lastClearingPriceMicro ?? "0"),
    };
  });

  return {
    auctions,
    receipts,
    tsMs: numField(raw, "tsMs", Date.now()),
  };
}

export async function getStage3TranchesSnapshot(
  opts?: Stage3ClientOptions
): Promise<TranchesSnapshotResponse> {
  const remote = await fetchGatewayJson<JsonRecord>(
    "/api/tranches",
    undefined,
    opts
  );
  if (remote && Array.isArray(remote.vaults) && remote.vaults.length > 0) {
    const snap: TranchesSnapshotResponse = {
      ...normalizeTranchesSnapshot(remote),
      source: "gateway",
    };
    storeState = { ...storeState, tranches: snap };
    emitStoreChange();
    return snap;
  }
  return storeState.tranches;
}

export async function getStage3StructuredSnapshot(
  opts?: Stage3ClientOptions
): Promise<StructuredSnapshotResponse> {
  const remote = await fetchGatewayJson<JsonRecord>(
    "/api/structured/series",
    undefined,
    opts
  );
  if (remote && Array.isArray(remote.series) && remote.series.length > 0) {
    const snap: StructuredSnapshotResponse = {
      ...normalizeStructuredSnapshot(remote),
      source: "gateway",
    };
    storeState = { ...storeState, structured: snap };
    emitStoreChange();
    return snap;
  }
  return storeState.structured;
}

export async function requestStage3RfqQuote(
  req: RfqQuoteRequest,
  opts?: Stage3ClientOptions
): Promise<RfqQuoteResponse> {
  const series =
    storeState.structured.series.find(
      (s) => s.pubkey === req.seriesPubkey || String(s.seriesId) === String(req.seriesId)
    ) ?? storeState.structured.series[0]!;
  const remote = await fetchGatewayJson<JsonRecord>(
    "/api/rfq/quote",
    {
      method: "POST",
      body: JSON.stringify(req),
    },
    opts
  );
  if (remote && remote.winningSpreadMicro) {
    return normalizeRfqQuote(remote, series, req);
  }
  const fallback = simulateOfflineRfqQuote({
    series,
    side: req.side,
    sharesRaw: req.shares,
    takerPubkey: req.takerPubkey ?? opts?.ownerPubkey ?? OFFLINE_OWNER_PUBKEY,
  });
  if (storeState.structured.source === "gateway") {
    const legSpread = parseBigIntSafe(fallback.legByLegSpreadMicro);
    const opAmmSpread = parseBigIntSafe(fallback.opAmmSpreadMicro);
    const savings = legSpread > opAmmSpread ? legSpread - opAmmSpread : 0n;
    const savingsPct =
      legSpread > 0n
        ? Math.round(Number((savings * 10_000n) / legSpread) / 100)
        : 0;
    return {
      ...fallback,
      winningSource: "OP_AMM",
      winningSpreadMicro: fallback.opAmmSpreadMicro,
      savingsMicro: savings.toString(),
      savingsPct,
    };
  }
  return fallback;
}

export async function getStage3GenesisSnapshot(
  opts?: Stage3ClientOptions
): Promise<GenesisSnapshotResponse> {
  const remote = await fetchGatewayJson<JsonRecord>(
    "/api/genesis/auctions",
    undefined,
    opts
  );
  if (remote && Array.isArray(remote.auctions) && remote.auctions.length > 0) {
    const snap: GenesisSnapshotResponse = {
      ...normalizeGenesisSnapshot(remote),
      source: "gateway",
    };
    storeState = { ...storeState, genesis: snap };
    emitStoreChange();
    return snap;
  }
  return storeState.genesis;
}

function normalizeDefiProtocolName(raw: unknown): "Jupiter" | "Kamino" | "Marginfi" | null {
  if (typeof raw !== "string") return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "jupiter") return "Jupiter";
  if (lower === "kamino") return "Kamino";
  if (lower === "marginfi") return "Marginfi";
  return null;
}

export async function fetchProtocolPhase2Status(
  opts?: Stage3ClientOptions
): Promise<ProtocolPhase2StatusDto> {
  const fallback = createInitialPhase2Status();
  if (!canAttemptNetworkFetch(opts)) {
    return fallback;
  }
  const [protoCfg, navFeedsRaw, watcherRaw] = await Promise.all([
    fetchGatewayJson<JsonRecord>("/api/protocol-config", undefined, opts),
    fetchGatewayJson<JsonRecord | JsonRecord[]>("/api/defi/nav-feeds", undefined, opts),
    fetchGatewayJson<JsonRecord>("/api/watcher/status", undefined, opts),
  ]);

  if (!protoCfg && !navFeedsRaw && !watcherRaw) {
    return fallback;
  }

  const endpoints = {
    protocolConfigOk: protoCfg !== null,
    defiNavFeedsOk: navFeedsRaw !== null,
    watcherStatusOk: watcherRaw !== null,
  };

  const pauseFlags = protoCfg
    ? numField(protoCfg, "globalPauseFlags", numField(protoCfg, "global_pause_flags", 0))
    : 0;
  const dollarFloatScaleEnabled = protoCfg
    ? boolField(
        protoCfg,
        "dollarFloatScaleEnabled",
        boolField(
          protoCfg,
          "isDollarFloatScale",
          (pauseFlags & GLOBAL_FLAG_FLOAT_DOLLAR_SCALE) !== 0
        )
      )
    : false;
  const rawFloatCap = protoCfg
    ? (protoCfg.floatScaleCapUsd ?? protoCfg.floatCeilingUsd)
    : undefined;
  const floatCeilingUsd =
    typeof rawFloatCap === "string" && rawFloatCap.trim().length > 0
      ? rawFloatCap.trim()
      : typeof rawFloatCap === "number" && Number.isFinite(rawFloatCap) && rawFloatCap > 0
        ? rawFloatCap >= 1_000_000_000
          ? `$${(rawFloatCap / 1_000_000_000).toFixed(3)}B`
          : rawFloatCap >= 1_000_000
            ? `$${(rawFloatCap / 1_000_000).toFixed(2)}M`
            : `$${rawFloatCap.toLocaleString("en-US", { maximumFractionDigits: 2 })}`
        : dollarFloatScaleEnabled
          ? "$4.295B"
          : "$42.95M";

  const bamRaw = (
    protoCfg && typeof protoCfg.bamAce === "object" && protoCfg.bamAce !== null
      ? protoCfg.bamAce
      : protoCfg && typeof protoCfg.bamAceConfig === "object" && protoCfg.bamAceConfig !== null
        ? protoCfg.bamAceConfig
        : null
  ) as JsonRecord | null;
  const bamTierFlags = bamRaw
    ? numField(bamRaw, "tierFlags", numField(bamRaw, "flags", 0))
    : 0;
  const bamAce: BamAceConfigDto = bamRaw
    ? {
        enabled: boolField(bamRaw, "enabled", (bamTierFlags & BAM_FLAG_ENABLED) !== 0),
        tierFlags: bamTierFlags,
        makerRebateBoostBps: numField(bamRaw, "makerRebateBoostBps", 0),
        minTipLamportsK: numField(bamRaw, "minTipLamportsK", 0),
      }
    : {
        enabled: false,
        tierFlags: 0,
        makerRebateBoostBps: 0,
        minTipLamportsK: 0,
      };

  const navFeedsObj =
    navFeedsRaw && !Array.isArray(navFeedsRaw) ? (navFeedsRaw as JsonRecord) : null;
  const navFeedTsS = navFeedsObj
    ? numField(
        navFeedsObj,
        "updatedTsS",
        Math.floor(numField(navFeedsObj, "tsMs", Date.now()) / 1000)
      )
    : Math.floor(Date.now() / 1000);
  const defaultDefiProtocols: readonly ("Jupiter" | "Kamino" | "Marginfi")[] = [
    "Jupiter",
    "Kamino",
    "Marginfi",
  ];
  const hasNestedNavShape = Boolean(
    navFeedsObj && (Array.isArray(navFeedsObj.tranches) || Array.isArray(navFeedsObj.structuredNotes))
  );
  const nestedNavFeeds: DefiNavFeedEntryDto[] = [];
  if (navFeedsObj && Array.isArray(navFeedsObj.tranches)) {
    for (const entry of navFeedsObj.tranches) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as JsonRecord;
      if (numField(row, "trancheKind", -1) === 0) continue; // SITG is non-pledgeable
      const consPrice = strField(row, "conservativeCollateralPriceMicro");
      nestedNavFeeds.push({
        symbol: strField(row, "kindName"),
        mint: strField(row, "receiptMint"),
        sourceState: strField(row, "vaultPubkey"),
        sourceKind: "tranche-vault",
        navPerShareMicro: consPrice || strField(row, "navPerShareMicro"),
        maxLtvBps: numField(row, "kaminoLtvBps", numField(row, "recommendedLtvBps", 0)),
        protocols: defaultDefiProtocols,
        classicSpl: true,
        stale:
          consPrice === "0" ||
          boolField(row, "epochRotationPending", false) ||
          boolField(row, "inStressMode", false),
        updatedTsS: numField(row, "updatedTsS", navFeedTsS),
      });
    }
  }
  if (navFeedsObj && Array.isArray(navFeedsObj.structuredNotes)) {
    for (const entry of navFeedsObj.structuredNotes) {
      if (!entry || typeof entry !== "object") continue;
      const row = entry as JsonRecord;
      const consPrice = strField(row, "conservativeCollateralPriceMicro");
      nestedNavFeeds.push({
        symbol: strField(row, "templateName"),
        mint: strField(row, "receiptMint"),
        sourceState: strField(row, "seriesPubkey"),
        sourceKind: "structured-series",
        navPerShareMicro: consPrice || strField(row, "navPerShareMicro"),
        maxLtvBps: numField(row, "kaminoLtvBps", numField(row, "recommendedLtvBps", 0)),
        protocols: defaultDefiProtocols,
        classicSpl: true,
        stale: consPrice === "0" || boolField(row, "circuitBreakerTripped", false),
        updatedTsS: numField(row, "updatedTsS", navFeedTsS),
      });
    }
  }

  const rawFeedsList: JsonRecord[] = Array.isArray(navFeedsRaw)
    ? navFeedsRaw
    : navFeedsObj && Array.isArray(navFeedsObj.feeds)
      ? (navFeedsObj.feeds as JsonRecord[])
      : navFeedsObj && Array.isArray(navFeedsObj.navFeeds)
        ? (navFeedsObj.navFeeds as JsonRecord[])
        : [];
  const defiNavFeeds: DefiNavFeedEntryDto[] = !endpoints.defiNavFeedsOk
    ? []
    : hasNestedNavShape
      ? nestedNavFeeds
      : rawFeedsList.map((f) => {
          const rawProtocols = Array.isArray(f.protocols)
            ? f.protocols
                .map(normalizeDefiProtocolName)
                .filter((p): p is "Jupiter" | "Kamino" | "Marginfi" => p !== null)
            : [];
          const sourceKindRaw = strField(f, "sourceKind", "tranche-vault");
          const sourceKind: "tranche-vault" | "structured-series" =
            sourceKindRaw === "structured-series" ? "structured-series" : "tranche-vault";
          return {
            symbol: strField(f, "symbol"),
            mint: strField(f, "mint", strField(f, "receiptMint")),
            sourceState: strField(f, "sourceState"),
            sourceKind,
            navPerShareMicro: strField(f, "navPerShareMicro", "0"),
            maxLtvBps: numField(f, "maxLtvBps", numField(f, "ltvBps", 0)),
            protocols: rawProtocols.length > 0 ? rawProtocols : defaultDefiProtocols,
            classicSpl: boolField(f, "classicSpl", true),
            stale: boolField(f, "stale", false),
            updatedTsS: numField(f, "updatedTsS", navFeedTsS),
          };
        });

  const watcherObj = (
    watcherRaw && typeof watcherRaw.watcher === "object" && watcherRaw.watcher !== null
      ? watcherRaw.watcher
      : watcherRaw
  ) as JsonRecord | null;
  const genesis =
    watcherObj && typeof watcherObj.genesis === "object" && watcherObj.genesis !== null
      ? (watcherObj.genesis as JsonRecord)
      : null;
  const watcherTranches =
    watcherObj && typeof watcherObj.tranches === "object" && watcherObj.tranches !== null
      ? (watcherObj.tranches as JsonRecord)
      : null;
  const watcherStructured =
    watcherObj && typeof watcherObj.structured === "object" && watcherObj.structured !== null
      ? (watcherObj.structured as JsonRecord)
      : null;

  let watcher: WatcherReadinessDto;
  if (watcherObj) {
    const pendingEpochRotationCount = watcherTranches
      ? numField(watcherTranches, "pendingEpochRotationCount", 0)
      : numField(watcherObj, "pendingEpochRotationCount", 0);
    const staleWithdrawTicketCount = watcherTranches
      ? numField(watcherTranches, "staleWithdrawTicketCount", 0)
      : numField(watcherObj, "staleWithdrawTicketCount", 0);
    const observationDueCount = watcherStructured
      ? numField(watcherStructured, "observationDueCount", 0)
      : numField(watcherObj, "observationDueCount", 0);
    const offlineTeeTimeoutCandidateCount = genesis
      ? numField(genesis, "offlineTeeTimeoutCandidateCount", 0)
      : numField(watcherObj, "offlineTeeTimeoutCandidateCount", 0);
    const abortedPolSweepCandidateCount = genesis
      ? numField(genesis, "abortedPolSweepCandidateCount", 0)
      : numField(watcherObj, "abortedPolSweepCandidateCount", 0);
    const slashedBondsCount = genesis
      ? numField(genesis, "teeSlashedCount", 0)
      : numField(watcherObj, "slashedBondsCount", 0);
    const pendingChallenges = genesis
      ? numField(genesis, "challengeWindowActiveCount", 0)
      : numField(watcherObj, "pendingChallenges", 0);
    const computedActionRequired =
      offlineTeeTimeoutCandidateCount +
      abortedPolSweepCandidateCount +
      pendingEpochRotationCount +
      staleWithdrawTicketCount +
      observationDueCount;
    const actionRequiredCount = numField(watcherObj, "actionRequiredCount", computedActionRequired);
    const online = true;
    const active =
      watcherObj.active !== undefined
        ? Boolean(watcherObj.active)
        : watcherObj.running !== undefined
          ? Boolean(watcherObj.running)
          : online;
    const healthy =
      watcherObj.healthy !== undefined
        ? Boolean(watcherObj.healthy) && actionRequiredCount === 0 && slashedBondsCount === 0
        : active && actionRequiredCount === 0 && slashedBondsCount === 0;
    watcher = {
      active,
      online,
      healthy,
      actionRequiredCount,
      monitoredAuctions: genesis
        ? numField(genesis, "totalAuctions", 0)
        : numField(watcherObj, "monitoredAuctions", 0),
      pendingChallenges,
      slashedBondsCount,
      bountyShareBps: numField(watcherObj, "bountyShareBps", 5_000),
      lastCheckTsS: numField(watcherObj, "nowTsS", numField(watcherObj, "lastCheckTsS", 0)),
      pendingEpochRotationCount,
      staleWithdrawTicketCount,
      observationDueCount,
      offlineTeeTimeoutCandidateCount,
      abortedPolSweepCandidateCount,
    };
  } else {
    watcher = {
      active: false,
      online: false,
      healthy: false,
      actionRequiredCount: 0,
      monitoredAuctions: 0,
      pendingChallenges: 0,
      slashedBondsCount: 0,
      bountyShareBps: 5_000,
      lastCheckTsS: 0,
      pendingEpochRotationCount: 0,
      staleWithdrawTicketCount: 0,
      observationDueCount: 0,
      offlineTeeTimeoutCandidateCount: 0,
      abortedPolSweepCandidateCount: 0,
    };
  }

  return {
    dollarFloatScaleEnabled,
    floatCeilingUsd,
    bamAce,
    defiNavFeeds,
    watcher,
    endpoints,
    tsMs: Date.now(),
    source: "gateway",
  };
}

const OPCODE_BY_ACTION: Record<Stage3ActionKind, string> = {
  mintStructuredNote: "0x82",
  observeAutocallOrBreaker: "0x83",
  requestNoteExitNotice: "0x84",
  redeemStructuredNote: "0x85",
  pledgeCollateralExt: "0x4B",
  unpledgeCollateralExt: "0x4B",
  depositTrancheVault: "0x35",
  requestTrancheWithdraw: "0x35",
  executeTrancheWithdraw: "0x35",
  rotateTrancheEpochMint: "0x35",
  commitGenesisBid: "0x89",
  cancelGenesisBid: "0x8A",
  challengeTeeSettlement: "0x8C",
  revealGenesisBid: "0x8D",
  abortRefundGenesisBid: "0x8D",
  disposeUnrevealedGenesisBids: "0x8D",
  earlySellGenesis: "0x8E",
  claimVestedGenesis: "0x8F",
  claimTeeBond: "0x90",
};

function applyOfflineAction(req: Stage3ActionRequest): Stage3ActionResult {
  const owner = req.ownerPubkey || OFFLINE_OWNER_PUBKEY;
  const opcodeHex = OPCODE_BY_ACTION[req.kind];
  storeState.slot += 1;
  storeState.txCounter += 1;
  const sig = makeOfflineSignature(opcodeHex, storeState.txCounter);
  const nowS = Math.floor(Date.now() / 1000);
  const amt = parseBigIntSafe(req.amountRaw);

  if (req.kind === "mintStructuredNote") {
    const seriesIdx = storeState.structured.series.findIndex((s) => s.seriesId === req.seriesId);
    const series = storeState.structured.series[seriesIdx];
    if (!series || amt <= 0n) {
      return {
        ok: false,
        opcodeHex,
        signature: "",
        slot: storeState.slot,
        cuEstimate: 0,
        driftMicro: "0",
        source: "offline-sim",
        summary: "Invalid series or share amount",
        errorMsg: "Enter a positive deposit amount.",
      };
    }
    const nav = parseBigIntSafe(series.navPerShareMicro || "1000000") || 1_000_000n;
    const principalMicro = amt > 0n ? (amt * nav + 999_999n) / 1_000_000n : 0n;

    const failOffline = (summary: string, errorMsg: string): Stage3ActionResult => ({
      ok: false,
      opcodeHex,
      signature: "",
      slot: storeState.slot,
      cuEstimate: 0,
      driftMicro: "0",
      source: "offline-sim",
      summary,
      errorMsg,
    });

    const pools = storeState.structured.pools;
    const activeShares = parseBigIntSafe(series.totalSharesMinted);
    const activeBindingPrincipal = parseBigIntSafe(series.bindingActivePrincipalMicro);
    const isActivelySeriesBound = Boolean(
      series.seriesPoolBound && (activeShares > 0n || activeBindingPrincipal > 0n)
    );
    const requiresUncappedPool = activeShares > 0n && !series.seriesPoolCapTracked;

    let matchedPool: (typeof pools)[number] | undefined;
    if (isActivelySeriesBound) {
      if (series.boundPoolId === undefined) {
        return failOffline(
          "Bound OP-AMM pool telemetry unavailable",
          "Cannot safely mint into active pool-bound series without boundPoolId."
        );
      }
      const boundPool = pools.find((p) => p.poolId === series.boundPoolId);
      if (!boundPool) {
        return failOffline(
          `Bound OP-AMM pool #${series.boundPoolId} is unavailable for Series #${series.seriesId}`,
          `Series #${series.seriesId} is actively bound to pool #${series.boundPoolId}, which is missing from active pool telemetry.`
        );
      }
      if (boundPool.isPaused) {
        return failOffline(
          `Bound OP-AMM pool #${boundPool.poolId} is paused`,
          `Series #${series.seriesId} is pinned to bound pool #${boundPool.poolId} and cannot switch pools while shares remain outstanding.`
        );
      }
      if (parseBigIntSafe(boundPool.eMlpMicro) <= 0n) {
        return failOffline(
          `Bound OP-AMM pool #${boundPool.poolId} has zero mLP equity`,
          `Series #${series.seriesId} is pinned to unfunded bound pool #${boundPool.poolId}.`
        );
      }
      if (boundPool.capInvalid) {
        return failOffline(
          `Bound OP-AMM pool #${boundPool.poolId} has invalid TVL cap telemetry`,
          `Refusing to mint fail-closed while bound pool #${boundPool.poolId} cap telemetry is invalid.`
        );
      }
      const boundCap = parseBigIntSafe(boundPool.maxPoolTvlCapMicro);
      if (boundCap > 0n && activeShares > 0n && !series.seriesPoolCapTracked) {
        return failOffline(
          `Bound OP-AMM pool #${boundPool.poolId} was retroactively capped while uncapped shares remain active`,
          `Series #${series.seriesId} has active uncapped shares on bound pool #${boundPool.poolId}; minting is blocked until active shares drain to 0 or the pool cap is lifted.`
        );
      }
      const boundActive = parseBigIntSafe(boundPool.activeUnderwrittenPrincipalMicro);
      if (boundCap > 0n && boundActive + principalMicro > boundCap) {
        return failOffline(
          `Bound OP-AMM pool #${boundPool.poolId} TVL cap exceeded`,
          `Series #${series.seriesId} is pinned to bound pool #${boundPool.poolId}; requested principal exceeds remaining pool cap headroom.`
        );
      }
      matchedPool = boundPool;
    } else {
      const candidatePools = pools
        .filter(
          (p) =>
            !p.isPaused &&
            p.riskGroupId === series.riskGroupId &&
            parseBigIntSafe(p.eMlpMicro) > 0n &&
            !p.capInvalid &&
            (!requiresUncappedPool || parseBigIntSafe(p.maxPoolTvlCapMicro) === 0n)
        )
        .sort((a, b) => a.poolId - b.poolId);
      const hasPoolHeadroom = (p: (typeof candidatePools)[number]): boolean => {
        const cap = parseBigIntSafe(p.maxPoolTvlCapMicro);
        if (cap === 0n) return true;
        const active = parseBigIntSafe(p.activeUnderwrittenPrincipalMicro);
        return active + principalMicro <= cap;
      };
      const requestedCandidate =
        req.poolId !== undefined
          ? candidatePools.find((p) => p.poolId === req.poolId && hasPoolHeadroom(p))
          : undefined;
      const poolWithHeadroom = requestedCandidate ?? candidatePools.find(hasPoolHeadroom);
      if (!poolWithHeadroom && candidatePools.length > 0) {
        return failOffline(
          `All eligible OP-AMM pools for risk group ${series.riskGroupId} exceeded TVL cap`,
          `Requested principal exceeds remaining TVL cap headroom across all ${candidatePools.length} eligible OP-AMM pool(s) for riskGroupId=${series.riskGroupId}.`
        );
      }
      if (!poolWithHeadroom) {
        if (requiresUncappedPool) {
          return failOffline(
            `No uncapped OP-AMM pool available for active uncapped Series #${series.seriesId}`,
            `Series #${series.seriesId} has active uncapped shares and cannot mint against capped OP-AMM pools for riskGroupId=${series.riskGroupId}.`
          );
        }
        return failOffline(
          `No active funded OP-AMM pool available for risk group ${series.riskGroupId}`,
          `All pools for riskGroupId=${series.riskGroupId} are paused, unfunded (eMlpMicro=0), cap-invalid, or unavailable.`
        );
      }
      matchedPool = poolWithHeadroom;
    }

    const nextPools = storeState.structured.pools.map((p) =>
      p.poolId === matchedPool.poolId
        ? {
            ...p,
            activeUnderwrittenPrincipalMicro: (
              parseBigIntSafe(p.activeUnderwrittenPrincipalMicro) + principalMicro
            ).toString(),
          }
        : p
    );

    const matchedPoolCap = parseBigIntSafe(matchedPool.maxPoolTvlCapMicro);
    const nextSeries = {
      ...series,
      totalSharesMinted: (parseBigIntSafe(series.totalSharesMinted) + amt).toString(),
      totalPrincipalUsdcMicro: (parseBigIntSafe(series.totalPrincipalUsdcMicro) + principalMicro).toString(),
      ...(matchedPoolCap > 0n || series.seriesPoolBound
        ? {
            seriesPoolBound: true,
            seriesPoolCapTracked: matchedPoolCap > 0n ? true : series.seriesPoolCapTracked,
            boundPoolId: matchedPool.poolId,
            bindingActivePrincipalMicro: (activeBindingPrincipal + principalMicro).toString(),
          }
        : {}),
    };
    const nextSeriesList = [...storeState.structured.series];
    nextSeriesList[seriesIdx] = nextSeries;

    const effectiveRfqQuote =
      req.useRfq === false ||
      !req.rfqQuote ||
      req.rfqQuote.side !== 0 ||
      (req.rfqQuote.poolId !== undefined && req.rfqQuote.poolId !== matchedPool.poolId)
        ? undefined
        : req.rfqQuote;
    const usedMakerRfq = effectiveRfqQuote?.winningSource === "MAKER_RFQ";
    const savedMicro = parseBigIntSafe(effectiveRfqQuote?.savingsMicro);

    const existingIdx = storeState.structured.receipts.findIndex(
      (r) => r.seriesId === series.seriesId
    );
    const nextReceipts = [...storeState.structured.receipts];
    if (existingIdx >= 0) {
      const prev = nextReceipts[existingIdx]!;
      nextReceipts[existingIdx] = {
        ...prev,
        sharesMinted: (parseBigIntSafe(prev.sharesMinted) + amt).toString(),
        sharesActive: (parseBigIntSafe(prev.sharesActive) + amt).toString(),
        entryUsdcMicro: (parseBigIntSafe(prev.entryUsdcMicro) + principalMicro).toString(),
        opammDiscountSavedMicro: (parseBigIntSafe(prev.opammDiscountSavedMicro) + savedMicro).toString(),
        execSource: usedMakerRfq ? 1 : 0,
      };
    } else {
      const created: NoteReceiptDto = {
        pubkey: makeOfflineSignature("NRC", storeState.txCounter).slice(0, 44),
        seriesPubkey: series.pubkey,
        seriesId: series.seriesId,
        owner,
        sharesMinted: amt.toString(),
        sharesActive: amt.toString(),
        sharesPledgedMargin: "0",
        entryUsdcMicro: principalMicro.toString(),
        entryNavMicro: nav.toString(),
        opammDiscountSavedMicro: savedMicro.toString(),
        noticeShares: "0",
        noticeUnlockTsS: 0,
        mintedTsS: nowS,
        couponsClaimedMicro: "0",
        redeemedUsdcMicro: "0",
        lastExecPriceMicro: nav.toString(),
        execSource: usedMakerRfq ? 1 : 0,
        flags: 0,
      };
      nextReceipts.push(created);
    }

    storeState = {
      ...storeState,
      structured: {
        ...storeState.structured,
        pools: nextPools,
        series: nextSeriesList,
        receipts: nextReceipts,
        tsMs: Date.now(),
      },
    };
    emitStoreChange();
    const humanShares = (Number(amt) / 1_000_000).toLocaleString("en-US", {
      maximumFractionDigits: 2,
    });
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 145_200,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Minted ${humanShares} ${series.institutionalName} via ${usedMakerRfq ? "Maker RFQ" : "OP-AMM"}`,
    };
  }

  if (req.kind === "requestNoteExitNotice") {
    const nextReceipts = storeState.structured.receipts.map((r) => {
      if (r.seriesId !== req.seriesId) return r;
      const active = parseBigIntSafe(r.sharesActive);
      const reqShares = amt > 0n && amt <= active ? amt : active;
      const series = storeState.structured.series.find((s) => s.seriesId === r.seriesId);
      const unlockTsS = nowS + (series?.noticePeriodSec ?? 259_200);
      return {
        ...r,
        noticeShares: reqShares.toString(),
        noticeUnlockTsS: unlockTsS,
        flags: r.flags | 2,
      };
    });
    storeState = {
      ...storeState,
      structured: { ...storeState.structured, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 28_400,
      driftMicro: "0",
      source: "offline-sim",
      summary: "Queued 72h zero-fee exit notice",
    };
  }

  if (req.kind === "redeemStructuredNote") {
    const targetSeries = storeState.structured.series.find((s) => s.seriesId === req.seriesId);
    let releasedPrincipalMicro = 0n;
    let burnedShares = 0n;
    const nextReceipts = storeState.structured.receipts.map((r) => {
      if (r.seriesId !== req.seriesId) return r;
      const active = parseBigIntSafe(r.sharesActive);
      const burn = amt > 0n && amt <= active ? amt : active;
      const rem = active - burn;
      const nav = parseBigIntSafe(r.entryNavMicro || "1000000");
      const gross = (burn * nav) / 1_000_000n;
      burnedShares += burn;
      releasedPrincipalMicro += gross;
      const fee = req.instantExit ? (gross * 10n) / 10_000n : 0n;
      return {
        ...r,
        sharesActive: rem.toString(),
        noticeShares: "0",
        noticeUnlockTsS: 0,
        redeemedUsdcMicro: (parseBigIntSafe(r.redeemedUsdcMicro) + (gross - fee)).toString(),
      };
    });
    const nextSeriesList =
      targetSeries && (burnedShares > 0n || releasedPrincipalMicro > 0n)
        ? storeState.structured.series.map((s) => {
            if (s.seriesId !== targetSeries.seriesId) return s;
            const prevShares = parseBigIntSafe(s.totalSharesMinted);
            const nextShares = prevShares > burnedShares ? prevShares - burnedShares : 0n;
            const prevPrincipal = parseBigIntSafe(s.totalPrincipalUsdcMicro);
            const nextPrincipal =
              prevPrincipal > releasedPrincipalMicro ? prevPrincipal - releasedPrincipalMicro : 0n;
            const prevBinding = parseBigIntSafe(s.bindingActivePrincipalMicro);
            const nextBinding =
              prevBinding > releasedPrincipalMicro ? prevBinding - releasedPrincipalMicro : 0n;
            return {
              ...s,
              totalSharesMinted: nextShares.toString(),
              totalPrincipalUsdcMicro: nextPrincipal.toString(),
              ...(s.seriesPoolBound || s.bindingActivePrincipalMicro !== undefined
                ? { bindingActivePrincipalMicro: nextBinding.toString() }
                : {}),
            };
          })
        : storeState.structured.series;
    const targetPoolId =
      targetSeries?.seriesPoolBound && targetSeries.boundPoolId !== undefined
        ? targetSeries.boundPoolId
        : (req.poolId ??
          storeState.structured.pools.find(
            (p) => targetSeries && p.riskGroupId === targetSeries.riskGroupId
          )?.poolId);
    const nextPools =
      releasedPrincipalMicro > 0n && targetSeries && targetPoolId !== undefined
        ? storeState.structured.pools.map((p) => {
            if (p.poolId !== targetPoolId) return p;
            const cur = parseBigIntSafe(p.activeUnderwrittenPrincipalMicro);
            const next = cur > releasedPrincipalMicro ? cur - releasedPrincipalMicro : 0n;
            return { ...p, activeUnderwrittenPrincipalMicro: next.toString() };
          })
        : storeState.structured.pools;
    storeState = {
      ...storeState,
      structured: {
        ...storeState.structured,
        pools: nextPools,
        series: nextSeriesList,
        receipts: nextReceipts,
        tsMs: Date.now(),
      },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 112_800,
      driftMicro: "0",
      source: "offline-sim",
      summary: req.instantExit ? "Instant exit settled (0.10% fee)" : "Matured redemption settled",
    };
  }

  if (req.kind === "observeAutocallOrBreaker") {
    const nextSeriesList = storeState.structured.series.map((s) => {
      if (s.seriesId !== req.seriesId) return s;
      if (s.templateKind === 0 || req.actionCode === 1) {
        const neg = (req.fundingAprBps ?? -5_500) < -5_000;
        const nextStreak = neg ? s.negFundingStreak8h + 1 : 0;
        return {
          ...s,
          negFundingStreak8h: nextStreak,
          circuitBreakerTripped: nextStreak >= 2,
          lastFundingCheckTsS: nowS,
        };
      }
      return {
        ...s,
        obsIndex: Math.min(s.obsCount, s.obsIndex + 1),
        nextObsTsS: nowS + 604_800,
      };
    });
    storeState = {
      ...storeState,
      structured: { ...storeState.structured, series: nextSeriesList, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 54_100,
      driftMicro: "0",
      source: "offline-sim",
      summary: "Observation checkpoint recorded",
    };
  }

  if (req.kind === "pledgeCollateralExt" || req.kind === "unpledgeCollateralExt") {
    const isPledge = req.kind === "pledgeCollateralExt";
    const sourceKind = req.sourceKind ?? COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL;
    if (sourceKind === COLLATERAL_SOURCE_STRUCTURED_SERIES_SPL) {
      const targetSeries =
        storeState.structured.series.find(
          (s) =>
            s.seriesId === req.seriesId ||
            s.pubkey === req.sourceStatePubkey ||
            s.receiptMint === req.receiptMint
        ) ?? storeState.structured.series[0];
      if (!targetSeries) {
        return {
          ok: false,
          opcodeHex,
          signature: "",
          slot: storeState.slot,
          cuEstimate: 0,
          driftMicro: "0",
          source: "offline-sim",
          summary: "Note series not found",
          errorMsg: "Note series not found.",
        };
      }
      const nextReceipts = storeState.structured.receipts.map((r) => {
        if (r.seriesId !== targetSeries.seriesId) return r;
        const active = parseBigIntSafe(r.sharesActive);
        const pledged = parseBigIntSafe(r.sharesPledgedMargin);
        if (isPledge) {
          const delta = amt > 0n ? (amt > active ? active : amt) : active;
          return {
            ...r,
            sharesActive: (active - delta).toString(),
            sharesPledgedMargin: (pledged + delta).toString(),
            flags: r.flags | 1,
          };
        }
        const delta = amt > 0n ? (amt > pledged ? pledged : amt) : pledged;
        return {
          ...r,
          sharesActive: (active + delta).toString(),
          sharesPledgedMargin: (pledged - delta).toString(),
        };
      });
      storeState = {
        ...storeState,
        structured: { ...storeState.structured, receipts: nextReceipts, tsMs: Date.now() },
      };
      emitStoreChange();
      return {
        ok: true,
        opcodeHex,
        signature: sig,
        slot: storeState.slot,
        cuEstimate: 48_900,
        driftMicro: "0",
        source: "offline-sim",
        summary: isPledge
          ? `Pledged ${targetSeries.institutionalName} SPL into Cross-Margin (90% LTV)`
          : `Unpledged ${targetSeries.institutionalName} SPL to wallet`,
      };
    }

    // TrancheVault SPL receipt pledge / unpledge
    const targetVault =
      storeState.tranches.vaults.find(
        (v) =>
          v.kind === req.trancheKind ||
          v.pubkey === req.sourceStatePubkey ||
          v.receiptMint === req.receiptMint
      ) ?? storeState.tranches.vaults[1]!;
    const held = storeState.trancheHeldShares[targetVault.kind] ?? 0n;
    const pledged = storeState.tranchePledgedShares[targetVault.kind] ?? 0n;
    const nextHeld = { ...storeState.trancheHeldShares };
    const nextPledged = { ...storeState.tranchePledgedShares };
    if (isPledge) {
      const delta = amt > 0n ? (amt > held ? held : amt) : held;
      nextHeld[targetVault.kind] = held - delta;
      nextPledged[targetVault.kind] = pledged + delta;
    } else {
      const delta = amt > 0n ? (amt > pledged ? pledged : amt) : pledged;
      nextHeld[targetVault.kind] = held + delta;
      nextPledged[targetVault.kind] = pledged - delta;
    }
    storeState = {
      ...storeState,
      trancheHeldShares: nextHeld,
      tranchePledgedShares: nextPledged,
    };
    emitStoreChange();
    const trancheLtvPct = targetVault.kind === TRANCHE_MUSD_SENIOR ? 90 : 65;
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 48_900,
      driftMicro: "0",
      source: "offline-sim",
      summary: isPledge
        ? `Pledged ${targetVault.name} SPL into Cross-Margin (${trancheLtvPct}% LTV)`
        : `Unpledged ${targetVault.name} SPL to wallet`,
    };
  }

  if (
    req.kind === "depositTrancheVault" ||
    req.kind === "requestTrancheWithdraw" ||
    req.kind === "executeTrancheWithdraw" ||
    req.kind === "rotateTrancheEpochMint"
  ) {
    const kind: TrancheKind = req.trancheKind ?? 3;
    if (req.kind === "depositTrancheVault" && amt > 0n) {
      const targetVault = storeState.tranches.vaults.find((v) => v.kind === kind);
      if (targetVault) {
        if (targetVault.capInvalid) {
          return {
            ok: false,
            opcodeHex,
            signature: "",
            slot: storeState.slot,
            cuEstimate: 0,
            driftMicro: "0",
            source: "offline-sim",
            summary: `${targetVault.name} TVL cap telemetry invalid`,
            errorMsg: `Malformed ${targetVault.name} TVL cap telemetry; deposits blocked fail-closed.`,
          };
        }
        const cap = parseBigIntSafe(targetVault.depositTvlCapMicro);
        const curEq = parseBigIntSafe(targetVault.realizedEquityMicro);
        if (cap > 0n && curEq + amt > cap) {
          return {
            ok: false,
            opcodeHex,
            signature: "",
            slot: storeState.slot,
            cuEstimate: 0,
            driftMicro: "0",
            source: "offline-sim",
            summary: `${targetVault.name} progressive TVL cap reached`,
            errorMsg: `Deposit exceeds ${targetVault.name} progressive TVL cap (${cap.toString()} µUSDC).`,
          };
        }
      }
    }
    const nextHeld = { ...storeState.trancheHeldShares };
    let nextTickets = [...storeState.tranches.tickets];
    const nextVaults = storeState.tranches.vaults.map((v) => {
      if (v.kind !== kind) return v;
      if (req.kind === "rotateTrancheEpochMint") {
        const nextEpoch = req.shareEpoch ?? v.shareEpoch;
        return {
          ...v,
          activeMintEpoch: nextEpoch,
          epochRotationPending: v.shareEpoch !== nextEpoch,
        };
      }
      if (req.kind === "depositTrancheVault" && amt > 0n) {
        const nav = parseBigIntSafe(v.navPerShareMicro || "1000000");
        const minted = nav > 0n ? (amt * 1_000_000n) / nav : amt;
        nextHeld[kind] = (nextHeld[kind] ?? 0n) + minted;
        return {
          ...v,
          realizedEquityMicro: (parseBigIntSafe(v.realizedEquityMicro) + amt).toString(),
          totalShares: (parseBigIntSafe(v.totalShares) + minted).toString(),
        };
      }
      if (req.kind === "requestTrancheWithdraw" && amt > 0n) {
        const held = nextHeld[kind] ?? 0n;
        const reqShares = amt > held ? held : amt;
        nextHeld[kind] = held - reqShares;
        const nav = parseBigIntSafe(v.navPerShareMicro || "1000000");
        const estPayout = (reqShares * nav) / 1_000_000n;
        const newTicket: WithdrawNoticeTicketDto = {
          ticketId: v.nextTicketId,
          pubkey: makeOfflineSignature("WDT", storeState.txCounter).slice(0, 44),
          trancheVault: v.pubkey,
          trancheKind: kind,
          owner,
          shares: reqShares.toString(),
          requestedTsS: nowS,
          earliestSettleTsS: nowS + v.noticeSec,
          shareEpochAtReq: v.shareEpoch,
          status: 0,
          flags: 0,
          appliedHaircutBps: v.effectiveExitHaircutBps,
          estPayoutMicro: estPayout.toString(),
        };
        nextTickets = [newTicket, ...nextTickets];
        return {
          ...v,
          nextTicketId: v.nextTicketId + 1,
          queuedSharesTotal: (parseBigIntSafe(v.queuedSharesTotal) + reqShares).toString(),
          totalTicketsActive: v.totalTicketsActive + 1,
        };
      }
      return v;
    });

    if (req.kind === "executeTrancheWithdraw") {
      const nextStatus: 1 | 2 = req.subOp === 3 ? 2 : 1;
      nextTickets = nextTickets.map((t) =>
        t.ticketId === req.ticketId && t.trancheKind === kind ? { ...t, status: nextStatus } : t
      );
    }

    storeState = {
      ...storeState,
      trancheHeldShares: nextHeld,
      tranches: { ...storeState.tranches, vaults: nextVaults, tickets: nextTickets, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 68_400,
      driftMicro: "0",
      source: "offline-sim",
      summary:
        req.kind === "depositTrancheVault"
          ? "Deposited USDC into Safety Vault"
          : req.kind === "requestTrancheWithdraw"
            ? "Created WithdrawNoticeTicket in queue"
            : req.kind === "rotateTrancheEpochMint"
              ? "Rotated tranche epoch receipt mint (0x35:6)"
              : req.subOp === 3
                ? `Swept dust / stale remainder on ticket #${req.ticketId ?? 0}`
                : "Claimed settled USDC from WithdrawNoticeTicket",
    };
  }

  // Fair-Genesis actions (`0x89..0x90`)
  const auctionId = req.auctionId ?? storeState.genesis.auctions[0]?.auctionId ?? 101;
  if (req.kind === "commitGenesisBid" && amt > 0n) {
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId
        ? {
            ...a,
            totalEscrowedUsdcMicro: (parseBigIntSafe(a.totalEscrowedUsdcMicro) + amt).toString(),
            rootTotalEscrowMicro: (parseBigIntSafe(a.rootTotalEscrowMicro) + amt).toString(),
            bidCount: a.bidCount + 1,
            rootBidCount: a.rootBidCount + 1,
            unrevealedCommittedCount: a.unrevealedCommittedCount + 1,
          }
        : a
    );
    const targetAuction = nextAuctions.find((a) => a.auctionId === auctionId);
    const nextBidSeq =
      req.bidSeq ?? (targetAuction ? targetAuction.bidCount - 1 : storeState.txCounter);
    const maxPx = req.maxPriceMicro ?? targetAuction?.anchorFloorPriceMicro ?? "240000";
    storeState = {
      ...storeState,
      genesis: {
        ...storeState.genesis,
        auctions: nextAuctions,
        receipts: [
          {
            pubkey: makeOfflineSignature("GBR", storeState.txCounter).slice(0, 44),
            auctionId,
            bidder: owner,
            bidCommitHex: "9d3e5b7a1c2f4068e0a2c4b6d8f01234a6c8e0b2d4f61829e3a5c7b9d1f30579",
            escrowUsdcMicro: amt.toString(),
            allocatedLots: "0",
            entryPriceMicro: maxPx,
            maxPriceMicro: maxPx,
            refundUsdcMicro: "0",
            commitSlot: storeState.slot,
            bidSeq: nextBidSeq,
            bucketIdx: 5,
            status: 0,
            phaseFilled: 1,
            currentPriceMicro: targetAuction?.lastClearingPriceMicro ?? "265000",
          },
          ...storeState.genesis.receipts,
        ],
        tsMs: Date.now(),
      },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 44_200,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Committed sealed Fair-Genesis bid #${nextBidSeq}`,
    };
  }

  if (req.kind === "cancelGenesisBid") {
    const nextReceipts = storeState.genesis.receipts.map((r) =>
      r.auctionId === auctionId && r.bidSeq === req.bidSeq ? { ...r, status: 5 as const } : r
    );
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId
        ? {
            ...a,
            cancelledCount: a.cancelledCount + 1,
            unrevealedCommittedCount: Math.max(0, a.unrevealedCommittedCount - 1),
          }
        : a
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, auctions: nextAuctions, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 31_600,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Cancelled sealed bid #${req.bidSeq ?? 0}`,
    };
  }

  if (req.kind === "earlySellGenesis") {
    const nextReceipts = storeState.genesis.receipts.map((r) =>
      r.auctionId === auctionId && r.bidSeq === req.bidSeq
        ? { ...r, status: 3 as const, allocatedLots: "0" }
        : r
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 52_300,
      driftMicro: "0",
      source: "offline-sim",
      summary: "Executed POL early exit",
    };
  }

  if (req.kind === "claimVestedGenesis") {
    const nextReceipts = storeState.genesis.receipts.map((r) =>
      r.auctionId === auctionId && r.bidSeq === req.bidSeq
        ? { ...r, status: 4 as const, allocatedLots: "0" }
        : r
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 39_100,
      driftMicro: "0",
      source: "offline-sim",
      summary: "Claimed vested Classic SPL launch tokens",
    };
  }

  if (req.kind === "abortRefundGenesisBid") {
    const nextReceipts = storeState.genesis.receipts.map((r) => {
      const match =
        r.auctionId === auctionId &&
        (req.bidSeq === undefined || r.bidSeq === req.bidSeq) &&
        r.status !== 6;
      if (!match) return r;
      return {
        ...r,
        status: 6 as const,
        refundUsdcMicro: (parseBigIntSafe(r.refundUsdcMicro) + parseBigIntSafe(r.escrowUsdcMicro)).toString(),
        escrowUsdcMicro: "0",
      };
    });
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 41_800,
      driftMicro: "0",
      source: "offline-sim",
      summary: `100% Quorum-Unmet Refund processed for Bid #${req.bidSeq ?? 0} via 0x8D (0xFF)`,
    };
  }

  if (req.kind === "challengeTeeSettlement") {
    const slashOnMode1 = (req.challengeMode ?? 0) === 1;
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId && slashOnMode1 ? { ...a, teeSlashed: true } : a
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, auctions: nextAuctions, tsMs: Date.now() },
    };
    emitStoreChange();
    const targetAuction = nextAuctions.find((a) => a.auctionId === auctionId);
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 49_200,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Verified Sum-Tree inclusion proof (0x8C ChallengeTeeSettlement): root_bid_count == bid_count (${targetAuction?.rootBidCount ?? 0}), 0 omissions.`,
    };
  }

  if (req.kind === "disposeUnrevealedGenesisBids") {
    let disposedCount = 0;
    let penaltySum = 0n;
    const nextReceipts = storeState.genesis.receipts.map((r) => {
      if (r.auctionId === auctionId && r.status === 0) {
        disposedCount += 1;
        const escrow = parseBigIntSafe(r.escrowUsdcMicro);
        const penalty = (escrow * 1_000n) / 10_000n;
        penaltySum += penalty;
        return {
          ...r,
          status: 6 as const,
          escrowUsdcMicro: "0",
          refundUsdcMicro: (parseBigIntSafe(r.refundUsdcMicro) + (escrow - penalty)).toString(),
        };
      }
      return r;
    });
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId
        ? {
            ...a,
            cancelledCount: a.cancelledCount + (disposedCount > 0 ? disposedCount : Math.max(0, a.bidCount - a.revealedCount - a.cancelledCount)),
            unrevealedCommittedCount: 0,
            polUsdcMicro: (parseBigIntSafe(a.polUsdcMicro) + penaltySum).toString(),
          }
        : a
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, auctions: nextAuctions, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 46_400,
      driftMicro: "0",
      source: "offline-sim",
      summary: "Settled unrevealed bids disposed via 0x8D (finalize_epoch = 0xFE); 10% non-reveal penalty routed to POL.",
    };
  }

  if (req.kind === "revealGenesisBid") {
    let revealedDelta = 0;
    const nextReceipts = storeState.genesis.receipts.map((r) => {
      const match =
        r.auctionId === auctionId &&
        r.status === 0 &&
        (req.bidSeq === undefined || r.bidSeq === req.bidSeq);
      if (!match) return r;
      revealedDelta += 1;
      return {
        ...r,
        status: 2 as const,
        entryPriceMicro: r.maxPriceMicro ?? r.entryPriceMicro,
      };
    });
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId
        ? {
            ...a,
            revealedCount: a.revealedCount + revealedDelta,
            unrevealedCommittedCount: Math.max(0, a.unrevealedCommittedCount - revealedDelta),
          }
        : a
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, auctions: nextAuctions, receipts: nextReceipts, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 58_300,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Revealed & cleared ${revealedDelta} Fair-Genesis bid(s) via 0x8D`,
    };
  }

  if (req.kind === "claimTeeBond") {
    const targetAuction = storeState.genesis.auctions.find((a) => a.auctionId === auctionId);
    const nextAuctions = storeState.genesis.auctions.map((a) =>
      a.auctionId === auctionId ? { ...a, teeBondMicro: "0" } : a
    );
    storeState = {
      ...storeState,
      genesis: { ...storeState.genesis, auctions: nextAuctions, tsMs: Date.now() },
    };
    emitStoreChange();
    return {
      ok: true,
      opcodeHex,
      signature: sig,
      slot: storeState.slot,
      cuEstimate: 34_800,
      driftMicro: "0",
      source: "offline-sim",
      summary: `Claimed creator TEE bond (${targetAuction?.teeBondMicro ?? "0"} µUSDC) via 0x90`,
    };
  }

  return {
    ok: false,
    opcodeHex,
    signature: "",
    slot: storeState.slot,
    cuEstimate: 0,
    driftMicro: "0",
    source: "offline-sim",
    summary: `Unsupported action: ${String(req.kind)}`,
    errorMsg: `Unsupported offline Stage 3 action: ${String(req.kind)}`,
  };
}

export async function submitStage3Action(
  req: Stage3ActionRequest,
  opts?: Stage3ClientOptions
): Promise<Stage3ActionResult> {
  if (!canAttemptNetworkFetch(opts) || opts?.preferOffline) {
    return applyOfflineAction(req);
  }
  const fetchImpl = opts?.fetchFn ?? globalThis.fetch;
  const baseUrl = resolveGatewayBaseUrl(opts?.baseUrl);
  const timeoutMs = opts?.timeoutMs ?? 8_000;
  const opcodeHex = OPCODE_BY_ACTION[req.kind] ?? "0x82";

  const needsTranches =
    (req.kind === "requestTrancheWithdraw" && req.ticketId === undefined) ||
    ((req.kind === "depositTrancheVault" ||
      req.kind === "executeTrancheWithdraw" ||
      req.kind === "rotateTrancheEpochMint" ||
      req.kind === "pledgeCollateralExt" ||
      req.kind === "unpledgeCollateralExt") &&
      storeState.tranches.source !== "gateway");
  const needsGenesis =
    (req.kind === "commitGenesisBid" && req.bidSeq === undefined) ||
    ((req.kind === "cancelGenesisBid" ||
      req.kind === "challengeTeeSettlement" ||
      req.kind === "revealGenesisBid" ||
      req.kind === "abortRefundGenesisBid" ||
      req.kind === "disposeUnrevealedGenesisBids" ||
      req.kind === "earlySellGenesis" ||
      req.kind === "claimVestedGenesis" ||
      req.kind === "claimTeeBond") &&
      storeState.genesis.source !== "gateway");
  const needsStructured =
    (req.kind === "mintStructuredNote" ||
      req.kind === "requestNoteExitNotice" ||
      req.kind === "redeemStructuredNote" ||
      req.kind === "observeAutocallOrBreaker" ||
      req.kind === "pledgeCollateralExt" ||
      req.kind === "unpledgeCollateralExt") &&
    storeState.structured.source !== "gateway";

  const isTrancheAction =
    req.kind === "depositTrancheVault" ||
    req.kind === "requestTrancheWithdraw" ||
    req.kind === "executeTrancheWithdraw" ||
    req.kind === "rotateTrancheEpochMint";
  const isGenesisAction =
    req.kind === "commitGenesisBid" ||
    req.kind === "cancelGenesisBid" ||
    req.kind === "challengeTeeSettlement" ||
    req.kind === "revealGenesisBid" ||
    req.kind === "abortRefundGenesisBid" ||
    req.kind === "disposeUnrevealedGenesisBids" ||
    req.kind === "earlySellGenesis" ||
    req.kind === "claimVestedGenesis" ||
    req.kind === "claimTeeBond";
  const isStructuredAction =
    req.kind === "mintStructuredNote" ||
    req.kind === "requestNoteExitNotice" ||
    req.kind === "redeemStructuredNote" ||
    req.kind === "observeAutocallOrBreaker";
  const isCollateralAction =
    req.kind === "pledgeCollateralExt" ||
    req.kind === "unpledgeCollateralExt";

  if (needsTranches || needsGenesis || needsStructured) {
    await Promise.all([
      needsTranches ? getStage3TranchesSnapshot(opts) : Promise.resolve(storeState.tranches),
      needsGenesis ? getStage3GenesisSnapshot(opts) : Promise.resolve(storeState.genesis),
      needsStructured ? getStage3StructuredSnapshot(opts) : Promise.resolve(storeState.structured),
    ]);
  }

  const isOfflineSource =
    (isTrancheAction && storeState.tranches.source === "offline-sim") ||
    (isGenesisAction && storeState.genesis.source === "offline-sim") ||
    (isStructuredAction && storeState.structured.source === "offline-sim") ||
    (isCollateralAction &&
      storeState.tranches.source === "offline-sim" &&
      storeState.structured.source === "offline-sim");

  const effectiveTimeoutMs = isOfflineSource ? Math.min(timeoutMs, 1_500) : timeoutMs;

  const isOfflineNetworkFailure = (summary?: string, errorMsg?: string): boolean => {
    const combined = `${summary ?? ""} ${errorMsg ?? ""}`;
    if (/\bHTTP\s+[45]\d\d\b/i.test(combined)) {
      return false;
    }
    return /failed to fetch|fetch failed|networkerror|econnrefused|aborterror|unable to connect|err_connection|load failed/i.test(
      combined
    );
  };

  const builders = await import("./stage3TxBuilders");
  let res: Stage3ActionResult;
  try {
    res = await builders.executeStage3ActionViaGateway({
      req,
      opcodeHex,
      baseUrl,
      fetchImpl,
      timeoutMs: effectiveTimeoutMs,
      walletSigner: opts?.walletSigner,
      tranches: storeState.tranches,
      structured: storeState.structured,
      genesis: storeState.genesis,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (isOfflineNetworkFailure(msg, msg)) {
      return applyOfflineAction(req);
    }
    throw err;
  }

  if (!res.ok && isOfflineNetworkFailure(res.summary, res.errorMsg)) {
    return applyOfflineAction(req);
  }

  if (res.ok) {
    await Promise.all([
      getStage3StructuredSnapshot(opts),
      getStage3TranchesSnapshot(opts),
      getStage3GenesisSnapshot(opts),
    ]);
  } else if (req.kind === "commitGenesisBid") {
    await getStage3GenesisSnapshot(opts);
  }
  return res;
}

export interface UseStage3StateResult {
  tranches: TranchesSnapshotResponse;
  structured: StructuredSnapshotResponse;
  genesis: GenesisSnapshotResponse;
  pledgeableAssets: CollateralExtPledgeItem[];
  loading: boolean;
  submitting: boolean;
  source: Stage3DataSource;
  lastResult: Stage3ActionResult | null;
  refresh: () => Promise<void>;
  requestRfqQuote: (req: RfqQuoteRequest) => Promise<RfqQuoteResponse>;
  submitAction: (req: Stage3ActionRequest) => Promise<Stage3ActionResult>;
}

/**
 * Shared Stage 3 reactive state hook used by `/structured`, `/launch`, `/launch/:id`,
 * `/earn` Safety Vaults, and `CollateralDrawer` (`0x4B`).
 * Automatically hydrates from live gateway when available and falls back seamlessly
 * to deterministic offline protocol state (`source: "offline-sim"`).
 */
export function useStage3State(
  ownerPubkey?: string,
  gatewayUrl?: string,
  walletSigner?: Stage3WalletSigner | null
): UseStage3StateResult {
  const [, setTick] = useState(0);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lastResult, setLastResult] = useState<Stage3ActionResult | null>(null);

  useEffect(() => {
    const onStore = () => setTick((t) => t + 1);
    listeners.add(onStore);
    return () => {
      listeners.delete(onStore);
    };
  }, []);

  const refresh = useCallback(async () => {
    const opts: Stage3ClientOptions = { baseUrl: gatewayUrl, ownerPubkey };
    if (!canAttemptNetworkFetch(opts)) return;
    setLoading(true);
    try {
      await Promise.all([
        getStage3TranchesSnapshot(opts),
        getStage3StructuredSnapshot(opts),
        getStage3GenesisSnapshot(opts),
      ]);
    } finally {
      setLoading(false);
    }
  }, [gatewayUrl, ownerPubkey]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const requestRfqQuote = useCallback(
    (req: RfqQuoteRequest) =>
      requestStage3RfqQuote(req, { baseUrl: gatewayUrl, ownerPubkey }),
    [gatewayUrl, ownerPubkey]
  );

  const submitAction = useCallback(
    async (req: Stage3ActionRequest) => {
      setSubmitting(true);
      try {
        const res = await submitStage3Action(
          { ...req, ownerPubkey: req.ownerPubkey ?? ownerPubkey },
          { baseUrl: gatewayUrl, ownerPubkey, walletSigner }
        );
        setLastResult(res);
        return res;
      } finally {
        setSubmitting(false);
      }
    },
    [gatewayUrl, ownerPubkey, walletSigner]
  );

  const pledgeableAssets = useMemo(
    () => getStage3PledgeableAssets(storeState.tranches, storeState.structured, ownerPubkey),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      storeState.tranches,
      storeState.structured,
      storeState.trancheHeldShares,
      storeState.tranchePledgedShares,
      ownerPubkey,
    ]
  );

  const source: Stage3DataSource =
    storeState.structured.source === "gateway" ||
    storeState.tranches.source === "gateway" ||
    storeState.genesis.source === "gateway"
      ? "gateway"
      : "offline-sim";

  return {
    tranches: storeState.tranches,
    structured: storeState.structured,
    genesis: storeState.genesis,
    pledgeableAssets,
    loading,
    submitting,
    source,
    lastResult,
    refresh,
    requestRfqQuote,
    submitAction,
  };
}
