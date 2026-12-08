import { PublicKey } from "./solana_lite";
import type { SvmArena } from "./ffi";
import {
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_PROGRAM_ID_BYTES,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  SYSVAR_CLOCK_PUBKEY,
  deriveSeriesPoolBindingPda,
  parsePubkeyBytes,
  pubkeyToBase58,
} from "./pda";
import {
  BAM_FLAG_ENABLED,
  CLUSTER_FLAG_ANOMALY_HALT,
  COLLATERAL_EXT_SIZE,
  CORRELATION_CLUSTER_SIZE,
  DEFAULT_CHALLENGE_WINDOW_SLOTS,
  DISC_COLLATERAL_EXT,
  DISC_CORRELATION_CLUSTER,
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  DISC_GLOBAL_CONFIG,
  DISC_GOVERNANCE_TIMELOCK,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_RISK_LEDGER,
  DISC_NOTE_RECEIPT_ACCOUNT,
  DISC_OP_AMM_POOL_STATE,
  DISC_OPTION_SERIES,
  DISC_SERIES_POOL_BINDING,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  ETN_DEFAULT_EQUATION_MARKET_ID,
  FAIR_GENESIS_AUCTION_SIZE,
  FLOAT_SCALE_CAP_CENT_USD,
  FLOAT_SCALE_CAP_DOLLAR_USD,
  GENESIS_BID_RECEIPT_SIZE,
  GLOBAL_CONFIG_SIZE,
  GOVERNANCE_TIMELOCK_SIZE,
  LEG_FLAG_IS_PUT,
  MARGIN_ACCOUNT_SIZE,
  MARKET_RISK_LEDGER_SIZE,
  MBASIS_FUNDING_CHECK_HARD_STALE_S,
  MBASIS_FUNDING_CHECK_INTERVAL_S,
  MBASIS_FUNDING_CHECK_MAX_AGE_S,
  NOTE_RECEIPT_ACCOUNT_SIZE,
  OBSERVE_ACTION_CLN_CREDIT_DEFAULT,
  OBSERVE_ACTION_MATURITY_SETTLE,
  OBSERVE_ACTION_SHARK_FIN_KNOCK_OUT,
  OP_AMM_POOL_STATE_SIZE,
  OPTION_SERIES_SIZE,
  RECEIPT_POOL_FLAG_BOUND,
  RECEIPT_POOL_FLAG_CAP_TRACKED,
  SENIOR_LOAN_CLOB_COVENANT_BPS,
  SENIOR_MAX_BASIS_ALLOC_BPS,
  SENIOR_MAX_MLP_CREDIT_LINE_BPS,
  SENIOR_TBILL_FLOOR_APR_BPS,
  SERIES_POOL_BINDING_SIZE,
  SERIES_STATUS_ACTIVE,
  SITG_BASIS_RESERVE_SHARE_BPS,
  STRUCTURED_NOTE_SERIES_SIZE,
  TEMPLATE_DCI,
  TEMPLATE_DELTA_NEUTRAL_YIELD,
  TEMPLATE_ETN,
  TEMPLATE_LEVERAGED_BOOSTER,
  TEMPLATE_MBASIS_SOL,
  TEMPLATE_REVERSE_CONVERTIBLE,
  TEMPLATE_SHARK_FIN,
  TEMPLATE_SOL_AUTOCALLABLE,
  TEMPLATE_SOL_COVERED_CALL,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  decodeCorrelationClusterState,
  decodeFairGenesisAuction,
  decodeGenesisBidReceipt,
  decodeGlobalConfig,
  decodeGovernanceTimelockBamAce,
  decodeMarginAccount,
  decodeMarketRiskLedger,
  decodeNoteReceiptAccount,
  decodeOpAmmPoolState,
  decodeSeriesPoolBinding,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  decodeWithdrawNoticeTicket,
  type DecodedCorrelationClusterState,
  type DecodedFairGenesisAuction,
  type DecodedGenesisBidReceipt,
  type DecodedMarketRiskLedger,
  type DecodedNoteReceiptAccount,
  type DecodedOpAmmPoolState,
  type DecodedSeriesPoolBinding,
  type DecodedStructuredLeg,
  type DecodedStructuredNoteSeries,
  type DecodedTrancheVaultState,
  type DecodedWithdrawNoticeTicket,
} from "./decoders";
import type { ActivitySignerRole } from "./projector";

export interface TrancheCovenantsTelemetryDto {
  seniorMlpCreditLineBps: number;
  seniorMlpCreditLineCapBps: number;
  seniorMlpCreditLineOk: boolean;
  seniorBasisAllocBps: number;
  seniorBasisAllocCapBps: number;
  seniorBasisAllocOk: boolean;
  seniorClobCashRatioBps: number;
  seniorLoanToClobCashBps: number;
  mlpClobCashToEquityBps: number;
  seniorClobCovenantMinBps: number;
  seniorClobCovenantOk: boolean;
  sitgBasisReserveRatioBps: number;
  sitgBasisReserveTargetBps: number;
  sitgBasisReserveOk: boolean;
  seniorTbillModeActive: boolean;
  seniorBasisEmaAprBps: number;
  seniorTbillFloorAprBps: number;
  maxQueueUtilizationBps: number;
  anyQueueHalvingActive: boolean;
  jellyAnomalyCooldownActive: boolean;
  anyEpochRotationPending: boolean;
}

export interface TranchesSnapshotDto {
  vaults: DecodedTrancheVaultState[];
  tickets: DecodedWithdrawNoticeTicket[];
  clusters: DecodedCorrelationClusterState[];
  riskLedgers: DecodedMarketRiskLedger[];
  covenants?: TrancheCovenantsTelemetryDto;
  tsMs: number;
}

export interface TrancheDetailDto {
  vault: DecodedTrancheVaultState;
  tickets: DecodedWithdrawNoticeTicket[];
}

export interface StructuredSeriesExtendedDto extends DecodedStructuredNoteSeries {
  seriesMarginBalanceMicro?: string;
  seriesMarginActive?: boolean;
  boundPoolId?: number;
  boundPoolFlags?: number;
  bindingActivePrincipalMicro?: string;
  bindingCapTracked?: boolean;
}

export interface StructuredSeriesSnapshotDto {
  pools: DecodedOpAmmPoolState[];
  series: StructuredSeriesExtendedDto[];
  receipts: DecodedNoteReceiptAccount[];
  tsMs: number;
}

export interface StructuredSeriesDetailDto {
  series: StructuredSeriesExtendedDto;
  pool: DecodedOpAmmPoolState | null;
  legs: DecodedStructuredLeg[];
  receipts: DecodedNoteReceiptAccount[];
}

export interface GenesisBidReceiptExtendedDto extends DecodedGenesisBidReceipt {
  maxPriceMicro: string;
  currentPriceMicro: string;
}

export interface FairGenesisSnapshotDto {
  auctions: DecodedFairGenesisAuction[];
  receipts: GenesisBidReceiptExtendedDto[];
  tsMs: number;
}

export interface FairGenesisDetailDto {
  auction: DecodedFairGenesisAuction;
  receipts: GenesisBidReceiptExtendedDto[];
}

export interface BamAceConfigDto {
  enabled: boolean;
  tierFlags: number;
  makerRebateBoostBps: number;
  minTipLamportsK: number;
}

export interface ProtocolScaleAndBamAceDto {
  isDollarFloatScale: boolean;
  floatScaleCapUsd: number;
  bamAceConfig: BamAceConfigDto;
}

export interface DefiTrancheNavFeedDto {
  trancheKind: number;
  kindName: string;
  vaultPubkey: string;
  receiptMint: string;
  navPerShareMicro: string;
  conservativeCollateralPriceMicro: string;
  recommendedLtvBps: number;
  kaminoLtvBps: number;
  marginfiAssetWeightInitBps: number;
  depositTvlCapMicro: string;
  tvlCapUtilizationBps: number;
  realizedEquityMicro: string;
  totalShares: string;
  shareEpoch: number;
  activeMintEpoch: number;
  epochRotationPending: boolean;
  isSeniorTbillMode: boolean;
  inStressMode: boolean;
  allowDeposit: boolean;
}

export interface DefiStructuredNavFeedDto {
  seriesId: string;
  seriesPubkey: string;
  receiptMint: string;
  templateKind: number;
  templateName: string;
  status: number;
  statusName: string;
  navPerShareMicro: string;
  conservativeCollateralPriceMicro: string;
  recommendedLtvBps: number;
  kaminoLtvBps: number;
  marginfiAssetWeightInitBps: number;
  totalPrincipalUsdcMicro: string;
  totalSharesMinted: string;
  expiryTsS: number;
  nextObsTsS: number;
  circuitBreakerTripped: boolean;
  knockInTriggered: boolean;
}

export interface DefiOpAmmPoolCapDto {
  poolId: number;
  poolPubkey: string;
  riskGroupId: number;
  isPaused: boolean;
  maxPoolTvlCapMicro: string;
  activeUnderwrittenPrincipalMicro: string;
  tvlCapUtilizationBps: number;
}

export interface DefiNavFeedsResponseDto {
  activeStructuredProgramId: string;
  slot: number;
  tsMs: number;
  tranches: DefiTrancheNavFeedDto[];
  structuredNotes: DefiStructuredNavFeedDto[];
  opAmmPools: DefiOpAmmPoolCapDto[];
}

export interface WatcherReadinessDto {
  slot: number;
  nowTsS: number;
  tsMs: number;
  healthy: boolean;
  actionRequiredCount: number;
  genesis: {
    totalAuctions: number;
    challengeWindowActiveCount: number;
    teeSlashedCount: number;
    offlineTeeTimeoutCandidateCount: number;
    abortedPolSweepCandidateCount: number;
    challengeWindowActiveIds: string[];
    offlineTeeTimeoutCandidateIds: string[];
    abortedPolSweepCandidateIds: string[];
  };
  tranches: {
    totalVaults: number;
    pendingEpochRotationCount: number;
    pendingEpochRotationKinds: number[];
    staleWithdrawTicketCount: number;
    staleWithdrawTicketPubkeys: string[];
  };
  structured: {
    activeSeriesCount: number;
    observationDueCount: number;
    observationDueSeriesIds: string[];
  };
}

function makeEmptySplAtaBytes(mintBytes: Uint8Array, ownerBytes: Uint8Array): Uint8Array {
  const buf = new Uint8Array(165);
  buf.set(mintBytes, 0);
  buf.set(ownerBytes, 32);
  buf[108] = 1; // Initialized
  return buf;
}

export function computeTrancheCovenantsTelemetry(
  vaults: DecodedTrancheVaultState[],
  clusters: DecodedCorrelationClusterState[],
  riskLedgers: DecodedMarketRiskLedger[],
  nowTsS?: number
): TrancheCovenantsTelemetryDto {
  const sitg = vaults.find((v) => v.trancheKind === 0);
  const mlp = vaults.find((v) => v.trancheKind === 2);
  const senior = vaults.find((v) => v.trancheKind === 3);

  const seniorEq = BigInt(senior?.realizedEquityMicro ?? "0");
  const seniorPosEq = seniorEq > 0n ? seniorEq : 0n;
  const seniorLoan = BigInt(senior?.seniorLoanToMlpMicro ?? "0");
  const seniorBasis = BigInt(senior?.seniorBasisNotionalMicro ?? "0");
  const mlpEq = BigInt(mlp?.realizedEquityMicro ?? "0");
  const mlpPosEq = mlpEq > 0n ? mlpEq : 0n;
  const mlpClobCash = BigInt(mlp?.instantCancelableClobCashMicro ?? "0");
  const sitgEq = BigInt(sitg?.realizedEquityMicro ?? "0");
  const sitgPosEq = sitgEq > 0n ? sitgEq : 0n;
  const sitgReserve = BigInt(sitg?.sitgBasisReserveMicro ?? "0");

  const seniorMlpCreditLineBps =
    seniorPosEq > 0n ? Number((seniorLoan * 10_000n) / seniorPosEq) : 0;
  const seniorMlpCreditLineOk =
    seniorLoan === 0n ||
    seniorLoan * 10_000n <= seniorPosEq * BigInt(SENIOR_MAX_MLP_CREDIT_LINE_BPS);

  const seniorBasisAllocBps =
    seniorPosEq > 0n ? Number((seniorBasis * 10_000n) / seniorPosEq) : 0;
  const seniorBasisAllocOk =
    seniorBasis === 0n ||
    seniorBasis * 10_000n <= seniorPosEq * BigInt(SENIOR_MAX_BASIS_ALLOC_BPS);

  const seniorLoanToClobCashBps =
    seniorLoan === 0n
      ? 0
      : mlpClobCash > 0n
        ? Number((seniorLoan * 10_000n) / mlpClobCash)
        : 10_000;
  const mlpClobCashToEquityBps =
    mlpPosEq > 0n ? Number((mlpClobCash * 10_000n) / mlpPosEq) : 0;
  const seniorClobCashRatioBps =
    seniorLoan === 0n
      ? 10_000
      : mlpClobCash > 0n
        ? Number((mlpClobCash * 10_000n) / seniorLoan)
        : 0;
  const seniorClobCovenantOk =
    seniorLoan === 0n ||
    seniorLoan * 10_000n <= mlpClobCash * BigInt(SENIOR_LOAN_CLOB_COVENANT_BPS);

  const sitgBasisReserveRatioBps =
    sitgPosEq > 0n ? Number((sitgReserve * 10_000n) / sitgPosEq) : 0;
  const sitgBasisReserveOk =
    sitgPosEq === 0n || sitgBasisReserveRatioBps >= SITG_BASIS_RESERVE_SHARE_BPS;

  const nowSec =
    typeof nowTsS === "number" && Number.isFinite(nowTsS) && nowTsS > 0
      ? nowTsS
      : Math.floor(Date.now() / 1000);
  const jellyAnomalyCooldownActive =
    clusters.some((c) => (c.flags & CLUSTER_FLAG_ANOMALY_HALT) !== 0) ||
    riskLedgers.some(
      (l) =>
        l.inAnomalyCooldown &&
        l.anomalyCooldownUntilTsS > 0 &&
        nowSec < l.anomalyCooldownUntilTsS
    );

  let maxQueueUtilizationBps = 0;
  let anyQueueHalvingActive = false;
  let anyEpochRotationPending = false;
  for (const v of vaults) {
    const qUtil = v.queueUtilizationBps ?? 0;
    if (qUtil > maxQueueUtilizationBps) maxQueueUtilizationBps = qUtil;
    if (v.queueHalvingActive) anyQueueHalvingActive = true;
    if (v.epochRotationPending) anyEpochRotationPending = true;
  }

  return {
    seniorMlpCreditLineBps,
    seniorMlpCreditLineCapBps: SENIOR_MAX_MLP_CREDIT_LINE_BPS,
    seniorMlpCreditLineOk,
    seniorBasisAllocBps,
    seniorBasisAllocCapBps: SENIOR_MAX_BASIS_ALLOC_BPS,
    seniorBasisAllocOk,
    seniorClobCashRatioBps,
    seniorLoanToClobCashBps,
    mlpClobCashToEquityBps,
    seniorClobCovenantMinBps: SENIOR_LOAN_CLOB_COVENANT_BPS,
    seniorClobCovenantOk,
    sitgBasisReserveRatioBps,
    sitgBasisReserveTargetBps: SITG_BASIS_RESERVE_SHARE_BPS,
    sitgBasisReserveOk,
    seniorTbillModeActive: senior?.isSeniorTbillMode ?? false,
    seniorBasisEmaAprBps: senior?.seniorBasisEmaAprBps ?? 0,
    seniorTbillFloorAprBps: SENIOR_TBILL_FLOOR_APR_BPS,
    maxQueueUtilizationBps,
    anyQueueHalvingActive,
    jellyAnomalyCooldownActive,
    anyEpochRotationPending,
  };
}

const SYSVAR_CLOCK_BYTES = SYSVAR_CLOCK_PUBKEY.toBytes();

/**
 * Resolve canonical evaluation timestamp (`nowTsS`, unix seconds) for an SVM arena without
 * ever falling back to `GlobalConfig.last_oracle_sync_ts_s` (which would mask global oracle staleness).
 * Priority: explicit `nowTsSOverride` -> `SysvarClock.unix_timestamp` (`i64 LE @ 32`) -> wall-clock `Date.now() / 1000`.
 */
export function resolveArenaNowTsS(arena: SvmArena, nowTsSOverride?: number): number {
  if (
    typeof nowTsSOverride === "number" &&
    Number.isFinite(nowTsSOverride) &&
    nowTsSOverride > 0
  ) {
    return Math.floor(nowTsSOverride);
  }
  const rawClock =
    typeof arena.readAccount === "function"
      ? arena.readAccount(SYSVAR_CLOCK_BYTES)
      : typeof arena.readSmallIntoScratch === "function"
        ? arena.readSmallIntoScratch(SYSVAR_CLOCK_BYTES, 40)
        : null;
  if (rawClock && rawClock.byteLength >= 40) {
    const view = new DataView(rawClock.buffer, rawClock.byteOffset, 40);
    const clockTs = view.getBigInt64(32, true);
    if (clockTs > 0n) {
      return Number(clockTs);
    }
  }
  return Math.floor(Date.now() / 1000);
}

export function buildTranchesSnapshot(
  arena: SvmArena,
  nowTsSOverride?: number
): TranchesSnapshotDto {
  const vaults: DecodedTrancheVaultState[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_TRANCHE_VAULT)) {
    const raw = arena.readSmallIntoScratch(pkBytes, TRANCHE_VAULT_SIZE);
    if (!raw || raw.byteLength < TRANCHE_VAULT_SIZE) continue;
    try {
      vaults.push(decodeTrancheVaultState(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  vaults.sort((a, b) => a.trancheKind - b.trancheKind);

  const tickets: DecodedWithdrawNoticeTicket[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_WITHDRAW_TICKET)) {
    const raw = arena.readSmallIntoScratch(pkBytes, WITHDRAW_TICKET_SIZE);
    if (!raw || raw.byteLength < WITHDRAW_TICKET_SIZE) continue;
    try {
      tickets.push(decodeWithdrawNoticeTicket(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  tickets.sort((a, b) => a.trancheKind - b.trancheKind || a.ticketId - b.ticketId);

  const clusters: DecodedCorrelationClusterState[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_CORRELATION_CLUSTER)) {
    const raw = arena.readSmallIntoScratch(pkBytes, CORRELATION_CLUSTER_SIZE);
    if (!raw || raw.byteLength < CORRELATION_CLUSTER_SIZE) continue;
    try {
      clusters.push(decodeCorrelationClusterState(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  clusters.sort((a, b) => a.clusterId - b.clusterId);

  const riskLedgers: DecodedMarketRiskLedger[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_MARKET_RISK_LEDGER)) {
    const raw = arena.readSmallIntoScratch(pkBytes, MARKET_RISK_LEDGER_SIZE);
    if (!raw || raw.byteLength < MARKET_RISK_LEDGER_SIZE) continue;
    try {
      riskLedgers.push(decodeMarketRiskLedger(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  riskLedgers.sort((a, b) => a.marketId - b.marketId);

  const nowTsS = resolveArenaNowTsS(arena, nowTsSOverride);

  const covenants = computeTrancheCovenantsTelemetry(vaults, clusters, riskLedgers, nowTsS);
  for (const v of vaults) {
    v.anomalyCooldownActive = covenants.jellyAnomalyCooldownActive;
    if (v.trancheKind === 2) {
      v.mlpClobCashToEquityBps = covenants.mlpClobCashToEquityBps;
      v.seniorLoanToClobCashBps = covenants.seniorLoanToClobCashBps;
    } else if (v.trancheKind === 3) {
      v.seniorClobCashRatioBps = covenants.seniorClobCashRatioBps;
      v.seniorLoanToClobCashBps = covenants.seniorLoanToClobCashBps;
    }
  }

  return {
    vaults,
    tickets,
    clusters,
    riskLedgers,
    covenants,
    tsMs: Date.now(),
  };
}

export function buildTrancheDetail(arena: SvmArena, kindRaw: string): TrancheDetailDto | null {
  const snap = buildTranchesSnapshot(arena);
  const norm = kindRaw.trim().toLowerCase();
  const nameToKind: Record<string, number> = {
    sitg: 0,
    mtail: 1,
    tail: 1,
    mlp: 2,
    "musd-senior": 3,
    musd: 3,
    senior: 3,
  };
  const parsedKind =
    norm in nameToKind
      ? nameToKind[norm]!
      : /^\d+$/.test(norm)
        ? Number.parseInt(norm, 10)
        : -1;
  const vault =
    snap.vaults.find(
      (v) => v.trancheKind === parsedKind || v.pubkey?.toLowerCase() === norm
    ) ?? null;
  if (!vault) return null;
  const tickets = snap.tickets.filter(
    (t) => t.trancheKind === vault.trancheKind || t.trancheVault === vault.pubkey
  );
  return { vault, tickets };
}

export function buildStructuredSeriesSnapshot(arena: SvmArena): StructuredSeriesSnapshotDto {
  const pools: DecodedOpAmmPoolState[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_OP_AMM_POOL_STATE)) {
    const raw = arena.readSmallIntoScratch(pkBytes, OP_AMM_POOL_STATE_SIZE);
    if (!raw || raw.byteLength < OP_AMM_POOL_STATE_SIZE) continue;
    try {
      pools.push(decodeOpAmmPoolState(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  pools.sort((a, b) => a.poolId - b.poolId);

  const bindingsBySeriesId = new Map<string, DecodedSeriesPoolBinding>();
  for (const pkBytes of arena.listAccountsByDisc(DISC_SERIES_POOL_BINDING)) {
    const raw = arena.readSmallIntoScratch(pkBytes, SERIES_POOL_BINDING_SIZE);
    if (!raw || raw.byteLength < SERIES_POOL_BINDING_SIZE) continue;
    try {
      const binding = decodeSeriesPoolBinding(raw, pubkeyToBase58(pkBytes));
      bindingsBySeriesId.set(binding.seriesId, binding);
    } catch {
      // skip malformed
    }
  }

  const series: StructuredSeriesExtendedDto[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_STRUCTURED_NOTE_SERIES)) {
    const raw = arena.readSmallIntoScratch(pkBytes, STRUCTURED_NOTE_SERIES_SIZE);
    if (!raw || raw.byteLength < STRUCTURED_NOTE_SERIES_SIZE) continue;
    try {
      const dec = decodeStructuredNoteSeries(raw, pubkeyToBase58(pkBytes));
      let seriesMarginBalanceMicro: string | undefined;
      let seriesMarginActive = false;
      try {
        const mgnBytes = parsePubkeyBytes(dec.marginAccount);
        const mgnRaw = arena.readSmallIntoScratch(mgnBytes, MARGIN_ACCOUNT_SIZE);
        if (mgnRaw && mgnRaw.byteLength >= MARGIN_ACCOUNT_SIZE) {
          const mv = new DataView(mgnRaw.buffer, mgnRaw.byteOffset, MARGIN_ACCOUNT_SIZE);
          if (mv.getBigUint64(0, true) === DISC_MARGIN_ACCOUNT) {
            seriesMarginActive = true;
            seriesMarginBalanceMicro = decodeMarginAccount(mgnRaw, mgnBytes).usdcBalanceMicro.toString();
          }
        }
      } catch {
        // ignore missing margin account
      }
      const binding = bindingsBySeriesId.get(dec.seriesId);
      const bindingIsBound = Boolean(binding && (binding.flags & RECEIPT_POOL_FLAG_BOUND) !== 0);
      series.push({
        ...dec,
        seriesMarginBalanceMicro,
        seriesMarginActive,
        ...(bindingIsBound && binding
          ? {
              boundPoolId: binding.boundPoolId,
              boundPoolFlags: binding.flags,
              bindingActivePrincipalMicro: binding.activePrincipalMicro,
              bindingCapTracked: (binding.flags & RECEIPT_POOL_FLAG_CAP_TRACKED) !== 0,
            }
          : {}),
      });
    } catch {
      // skip malformed
    }
  }
  series.sort((a, b) => Number(BigInt(a.seriesId) - BigInt(b.seriesId)));

  const receipts: DecodedNoteReceiptAccount[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_NOTE_RECEIPT_ACCOUNT)) {
    const raw = arena.readSmallIntoScratch(pkBytes, NOTE_RECEIPT_ACCOUNT_SIZE);
    if (!raw || raw.byteLength < NOTE_RECEIPT_ACCOUNT_SIZE) continue;
    try {
      receipts.push(decodeNoteReceiptAccount(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }

  return {
    pools,
    series,
    receipts,
    tsMs: Date.now(),
  };
}

export function buildStructuredSeriesDetail(
  arena: SvmArena,
  idOrPubkey: string
): StructuredSeriesDetailDto | null {
  const snap = buildStructuredSeriesSnapshot(arena);
  const target = idOrPubkey.trim();
  const series =
    snap.series.find(
      (s) => s.seriesId === target || s.pubkey === target
    ) ?? null;
  if (!series) return null;
  const activeShares = BigInt(series.totalSharesMinted || "0");
  const isActivelySeriesBound =
    series.seriesPoolBound &&
    (activeShares > 0n || BigInt(series.bindingActivePrincipalMicro ?? "0") > 0n);
  const requiresUncappedPool = activeShares > 0n && !series.seriesPoolCapTracked;
  const pool = isActivelySeriesBound
    ? series.boundPoolId !== undefined
      ? snap.pools.find((p) => p.poolId === series.boundPoolId) ?? null
      : null
    : (() => {
        const eligibleUnboundPools = snap.pools.filter(
          (p) =>
            !p.isPaused &&
            p.riskGroupId === series.riskGroupId &&
            BigInt(p.eMlpMicro || "0") > 0n &&
            (!requiresUncappedPool || BigInt(p.maxPoolTvlCapMicro || "0") === 0n)
        );
        const poolWithHeadroom = eligibleUnboundPools.find((p) => {
          const cap = BigInt(p.maxPoolTvlCapMicro || "0");
          const active = BigInt(p.activeUnderwrittenPrincipalMicro || "0");
          return cap === 0n || active < cap;
        });
        return poolWithHeadroom ?? eligibleUnboundPools[0] ?? null;
      })();
  const receipts = snap.receipts.filter(
    (r) => r.series === series.pubkey || r.seriesId === series.seriesId
  );
  return {
    series,
    pool,
    legs: series.legs,
    receipts,
  };
}

export function buildFairGenesisSnapshot(arena: SvmArena): FairGenesisSnapshotDto {
  const auctions: DecodedFairGenesisAuction[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_FAIR_GENESIS_AUCTION)) {
    const raw = arena.readAccount(pkBytes);
    if (!raw || raw.byteLength < FAIR_GENESIS_AUCTION_SIZE) continue;
    try {
      auctions.push(decodeFairGenesisAuction(raw, pubkeyToBase58(pkBytes)));
    } catch {
      // skip malformed
    }
  }
  auctions.sort((a, b) => Number(BigInt(a.auctionId) - BigInt(b.auctionId)));

  const auctionById = new Map<string, DecodedFairGenesisAuction>();
  for (const a of auctions) {
    auctionById.set(a.auctionId, a);
  }

  const receipts: GenesisBidReceiptExtendedDto[] = [];
  for (const pkBytes of arena.listAccountsByDisc(DISC_GENESIS_BID_RECEIPT)) {
    const raw = arena.readSmallIntoScratch(pkBytes, GENESIS_BID_RECEIPT_SIZE);
    if (!raw || raw.byteLength < GENESIS_BID_RECEIPT_SIZE) continue;
    try {
      const dec = decodeGenesisBidReceipt(raw, pubkeyToBase58(pkBytes));
      const parent = auctionById.get(dec.auctionId);
      const bucketTick =
        parent?.bucketTickPricesMicro?.[dec.bucketIdx] &&
        parent.bucketTickPricesMicro[dec.bucketIdx] !== "0"
          ? parent.bucketTickPricesMicro[dec.bucketIdx]!
          : null;
      const currentPriceMicro =
        parent?.lastClearingPriceMicro && parent.lastClearingPriceMicro !== "0"
          ? parent.lastClearingPriceMicro
          : parent?.anchorFloorPriceMicro ?? "0";
      const maxPriceMicro =
        (dec.bucketIdx > 0 || dec.status !== 0) && bucketTick
          ? bucketTick
          : dec.entryPriceMicro !== "0"
            ? dec.entryPriceMicro
            : bucketTick ?? parent?.anchorFloorPriceMicro ?? "0";
      receipts.push({
        ...dec,
        maxPriceMicro,
        currentPriceMicro,
      });
    } catch {
      // skip malformed
    }
  }
  receipts.sort(
    (a, b) =>
      Number(BigInt(a.auctionId) - BigInt(b.auctionId)) || a.bidSeq - b.bidSeq
  );

  return {
    auctions,
    receipts,
    tsMs: Date.now(),
  };
}

export function buildFairGenesisDetail(
  arena: SvmArena,
  idOrPubkey: string
): FairGenesisDetailDto | null {
  const snap = buildFairGenesisSnapshot(arena);
  const target = idOrPubkey.trim();
  const auction =
    snap.auctions.find(
      (a) => a.auctionId === target || a.pubkey === target
    ) ?? null;
  if (!auction) return null;
  const receipts = snap.receipts.filter(
    (r) => r.auctionId === auction.auctionId
  );
  return { auction, receipts };
}

export function buildProtocolScaleAndBamAceConfig(arena: SvmArena): ProtocolScaleAndBamAceDto {
  let isDollarFloatScale = false;
  let globalTierFlags: number | null = null;
  for (const pkBytes of arena.listAccountsByDisc(DISC_GLOBAL_CONFIG)) {
    const raw = arena.readSmallIntoScratch(pkBytes, GLOBAL_CONFIG_SIZE);
    if (!raw || raw.byteLength < GLOBAL_CONFIG_SIZE) continue;
    try {
      const cfg = decodeGlobalConfig(raw);
      isDollarFloatScale = cfg.isDollarFloatScale;
      globalTierFlags = cfg.bamAceTierFlags;
      break;
    } catch {
      // skip malformed
    }
  }

  let timelockTierFlags = 0;
  let makerRebateBoostBps = 0;
  let minTipLamportsK = 0;
  for (const pkBytes of arena.listAccountsByDisc(DISC_GOVERNANCE_TIMELOCK)) {
    const raw = arena.readSmallIntoScratch(pkBytes, GOVERNANCE_TIMELOCK_SIZE);
    if (!raw || raw.byteLength < GOVERNANCE_TIMELOCK_SIZE) continue;
    try {
      const tl = decodeGovernanceTimelockBamAce(raw, pubkeyToBase58(pkBytes));
      timelockTierFlags = tl.tierFlags;
      makerRebateBoostBps = tl.makerRebateBoostBps;
      minTipLamportsK = tl.minTipLamportsK;
      break;
    } catch {
      // skip malformed
    }
  }

  const tierFlags = globalTierFlags !== null ? globalTierFlags : timelockTierFlags;
  return {
    isDollarFloatScale,
    floatScaleCapUsd: isDollarFloatScale ? FLOAT_SCALE_CAP_DOLLAR_USD : FLOAT_SCALE_CAP_CENT_USD,
    bamAceConfig: {
      enabled: (tierFlags & BAM_FLAG_ENABLED) !== 0,
      tierFlags,
      makerRebateBoostBps,
      minTipLamportsK,
    },
  };
}

const ERC4626_VIRTUAL_ASSETS = 1_000_000n;
const ERC4626_VIRTUAL_SHARES = 1_000_000n;
const STRUCTURED_PAR_NAV_MICRO = 1_000_000n;
const STRUCTURED_U64_MAX = 0xffff_ffff_ffff_ffffn;
const STRUCTURED_LEG_KIND_OPTION = 2;
const STRUCTURED_LEG_KIND_DIGITAL_SIMPLEX = 3;
const SERIES_TYPE_FIXED = 0;
const SERIES_TYPE_OPEN_ENDED = 1;

function resolveStructuredInitialSpotMicro(s: DecodedStructuredNoteSeries): bigint {
  const legCount = Math.min(s.legCount, s.legs.length);
  if (s.templateKind === TEMPLATE_ETN && legCount >= 2 && s.legs[1] !== undefined) {
    const leg1Strike = BigInt(s.legs[1].strikeMicro);
    if (leg1Strike > 0n) return leg1Strike;
  }
  if (
    legCount >= 1 &&
    s.legs[0] !== undefined &&
    (s.templateKind === TEMPLATE_SOL_AUTOCALLABLE ||
      s.templateKind === TEMPLATE_SOL_COVERED_CALL ||
      s.templateKind === TEMPLATE_DCI ||
      s.templateKind === TEMPLATE_LEVERAGED_BOOSTER) &&
    s.legs[0].legKind !== STRUCTURED_LEG_KIND_OPTION &&
    s.legs[0].legKind !== STRUCTURED_LEG_KIND_DIGITAL_SIMPLEX
  ) {
    const leg0Strike = BigInt(s.legs[0].strikeMicro);
    if (leg0Strike > 0n) return leg0Strike;
  }
  if (s.templateKind === TEMPLATE_LEVERAGED_BOOSTER && legCount >= 1 && s.legs[0] !== undefined) {
    const qty = BigInt(s.legs[0].qtyPerShareE6);
    const absQty = qty < 0n ? -qty : qty;
    const half = absQty / 2n;
    if (half > 0n) {
      return 1_000_000_000_000n / half;
    }
  }
  return 0n;
}

export function buildDefiNavFeeds(
  arena: SvmArena,
  activeStructuredProgramId?: PublicKey | string,
  nowTsSOverride?: number
): DefiNavFeedsResponseDto {
  const nowTsS = resolveArenaNowTsS(arena, nowTsSOverride);
  const tranchesSnap = buildTranchesSnapshot(arena, nowTsS);
  const structuredSnap = buildStructuredSeriesSnapshot(arena);
  const slot = typeof arena.slot === "function" ? arena.slot() : 0;
  const structuredProgStr =
    typeof activeStructuredProgramId === "string"
      ? activeStructuredProgramId
      : (activeStructuredProgramId ?? MERIDIAN_STRUCTURED_PROGRAM_ID).toBase58();

  let globalSyncTsS = 0;
  let globalGroupSpotQ64: [bigint, bigint, bigint] = [0n, 0n, 0n];
  for (const pkBytes of arena.listAccountsByDisc(DISC_GLOBAL_CONFIG)) {
    const raw = arena.readSmallIntoScratch(pkBytes, GLOBAL_CONFIG_SIZE);
    if (!raw || raw.byteLength < GLOBAL_CONFIG_SIZE) continue;
    try {
      const g = decodeGlobalConfig(raw);
      const ts = Number(g.lastOracleSyncTsS);
      if (Number.isFinite(ts) && ts > globalSyncTsS) {
        globalSyncTsS = ts;
        globalGroupSpotQ64 = g.groupSpotPriceQ64;
      } else if (globalSyncTsS === 0) {
        globalGroupSpotQ64 = g.groupSpotPriceQ64;
      }
    } catch {
      // skip malformed
    }
  }
  const globalOracleStale =
    globalSyncTsS <= 0 || globalSyncTsS > nowTsS + 30 || nowTsS - globalSyncTsS > 3_600;
  const jellyAnomalyCooldownActive = Boolean(tranchesSnap.covenants?.jellyAnomalyCooldownActive);
  const anyTrancheInStressMode = tranchesSnap.vaults.some((v) => v.inStressMode);

  const tranches: DefiTrancheNavFeedDto[] = tranchesSnap.vaults.map((v) => {
    const activeMintEpoch = v.activeMintEpoch ?? 0;
    const epochMismatch = v.shareEpoch !== activeMintEpoch;
    const realizedEq = BigInt(v.realizedEquityMicro);
    const unrealizedPnl = BigInt(v.unrealizedPnlInvMicro);
    const pendingLoss = BigInt(v.pendingLossReserveMicro);
    const negUpnl = unrealizedPnl < 0n ? -unrealizedPnl : 0n;
    const withdrawableEq =
      realizedEq > negUpnl + pendingLoss ? realizedEq - negUpnl - pendingLoss : 0n;
    const totalShares = BigInt(v.totalShares);
    const conservativeNavMicro =
      totalShares > 0n
        ? ((withdrawableEq + ERC4626_VIRTUAL_ASSETS) * 1_000_000n) /
          (totalShares + ERC4626_VIRTUAL_SHARES)
        : 0n;
    const failClosed =
      globalOracleStale ||
      v.trancheKind === 0 ||
      epochMismatch ||
      jellyAnomalyCooldownActive ||
      Boolean(v.anomalyCooldownActive) ||
      withdrawableEq <= 0n ||
      totalShares <= 0n ||
      conservativeNavMicro <= 0n;

    let recommendedLtvBps = 0;
    let kaminoLtvBps = 0;
    let marginfiAssetWeightInitBps = 0;
    if (!failClosed) {
      if (v.trancheKind === 3) {
        // mUSD-Senior
        recommendedLtvBps = 9_000;
        kaminoLtvBps = 8_500;
        marginfiAssetWeightInitBps = 8_500;
      } else if (v.trancheKind === 2 || v.trancheKind === 1) {
        // mLP & mTAIL
        recommendedLtvBps = 6_500;
        kaminoLtvBps = 6_000;
        marginfiAssetWeightInitBps = 6_000;
      }
      if (v.inStressMode) {
        recommendedLtvBps = Math.floor(recommendedLtvBps / 2);
        kaminoLtvBps = Math.floor(kaminoLtvBps / 2);
        marginfiAssetWeightInitBps = Math.floor(marginfiAssetWeightInitBps / 2);
      }
      // SITG (kind 0): protocol-owned first-loss equity -> fail-closed 0 price & 0 LTV
    }

    return {
      trancheKind: v.trancheKind,
      kindName: v.kindName,
      vaultPubkey: v.pubkey ?? "",
      receiptMint: v.receiptMint,
      navPerShareMicro: v.navPerShareMicro,
      conservativeCollateralPriceMicro: failClosed ? "0" : conservativeNavMicro.toString(),
      recommendedLtvBps,
      kaminoLtvBps,
      marginfiAssetWeightInitBps,
      depositTvlCapMicro: v.depositTvlCapMicro,
      tvlCapUtilizationBps: v.tvlCapUtilizationBps,
      realizedEquityMicro: v.realizedEquityMicro,
      totalShares: v.totalShares,
      shareEpoch: v.shareEpoch,
      activeMintEpoch,
      epochRotationPending: epochMismatch,
      isSeniorTbillMode: v.isSeniorTbillMode ?? false,
      inStressMode: v.inStressMode,
      allowDeposit: v.allowDeposit,
    };
  });

  const structuredNotes: DefiStructuredNavFeedDto[] = structuredSnap.series
    .filter((s) => s.status === SERIES_STATUS_ACTIVE)
    .map((s) => {
      const navBig = BigInt(s.navPerShareMicro);
      const isValidTemplate = s.templateKind >= 0 && s.templateKind <= 13;
      const expectedSeriesType =
        s.templateKind === TEMPLATE_MBASIS_SOL || s.templateKind === TEMPLATE_ETN
          ? SERIES_TYPE_OPEN_ENDED
          : SERIES_TYPE_FIXED;
      const seriesTypeMismatch = !isValidTemplate || s.seriesType !== expectedSeriesType;
      const isExpired =
        (s.expiryTsS > 0 && nowTsS >= s.expiryTsS) ||
        (s.seriesType === SERIES_TYPE_FIXED && s.expiryTsS <= 0);
      const groupIdx = s.riskGroupId >= 0 && s.riskGroupId < 3 ? s.riskGroupId : -1;
      const rawGroupQ64 =
        !globalOracleStale && groupIdx >= 0 ? globalGroupSpotQ64[groupIdx]! : 0n;
      const groupSpotMicro = rawGroupQ64 > 0n ? rawGroupQ64 >> 64n : 0n;

      let failClosed =
        globalOracleStale ||
        groupSpotMicro <= 0n ||
        jellyAnomalyCooldownActive ||
        s.circuitBreakerTripped ||
        s.status !== SERIES_STATUS_ACTIVE ||
        seriesTypeMismatch ||
        navBig <= 0n ||
        isExpired ||
        groupIdx < 0;
      let conservativePrice = navBig;

      if (!failClosed) {
        if (s.templateKind === TEMPLATE_MBASIS_SOL) {
          const isMissingOrFuture =
            s.lastFundingCheckTsS <= 0 || s.lastFundingCheckTsS > nowTsS + 30;
          const ageS = isMissingOrFuture ? Number.POSITIVE_INFINITY : nowTsS - s.lastFundingCheckTsS;
          if (ageS > MBASIS_FUNDING_CHECK_HARD_STALE_S) {
            failClosed = true;
            conservativePrice = 0n;
          } else if (ageS > MBASIS_FUNDING_CHECK_MAX_AGE_S) {
            conservativePrice = (navBig * 9_000n) / 10_000n;
          } else {
            conservativePrice = navBig;
          }
        } else if (s.templateKind === TEMPLATE_ETN) {
          const initialSpotMicro = resolveStructuredInitialSpotMicro(s);
          if (groupSpotMicro <= 0n || initialSpotMicro <= 0n) {
            failClosed = true;
            conservativePrice = 0n;
          } else {
            const isSquared =
              s.legCount >= 2 &&
              s.legs[1] !== undefined &&
              s.legs[1].marketId === ETN_DEFAULT_EQUATION_MARKET_ID;
            const r1 = (STRUCTURED_PAR_NAV_MICRO * groupSpotMicro) / initialSpotMicro;
            const rawMtm = isSquared ? (r1 * groupSpotMicro) / initialSpotMicro : r1;
            conservativePrice = rawMtm > STRUCTURED_U64_MAX ? STRUCTURED_U64_MAX : rawMtm;
          }
        } else if (
          s.templateKind === TEMPLATE_SOL_AUTOCALLABLE ||
          s.templateKind === TEMPLATE_SOL_COVERED_CALL ||
          s.templateKind === TEMPLATE_REVERSE_CONVERTIBLE ||
          s.templateKind === TEMPLATE_DCI ||
          s.templateKind === TEMPLATE_LEVERAGED_BOOSTER ||
          s.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD
        ) {
          if (groupSpotMicro <= 0n) {
            failClosed = true;
            conservativePrice = 0n;
          } else {
            const initialSpotMicro = resolveStructuredInitialSpotMicro(s);
            const strikeMicro = BigInt(s.strikePriceMicro);
            const barrierKiMicro = BigInt(s.barrierKiMicro);
            const refSpot =
              initialSpotMicro > 0n
                ? initialSpotMicro
                : strikeMicro > 0n
                  ? strikeMicro
                  : groupSpotMicro;
            let conservativeExit = STRUCTURED_PAR_NAV_MICRO;

            if (s.templateKind === TEMPLATE_SOL_AUTOCALLABLE) {
              if (strikeMicro === 0n) {
                failClosed = true;
                conservativeExit = 0n;
              } else if (
                (s.knockInTriggered || groupSpotMicro < strikeMicro) &&
                groupSpotMicro < refSpot
              ) {
                const down = (STRUCTURED_PAR_NAV_MICRO * groupSpotMicro) / refSpot;
                conservativeExit =
                  down < STRUCTURED_PAR_NAV_MICRO ? down : STRUCTURED_PAR_NAV_MICRO;
              }
            } else if (s.templateKind === TEMPLATE_SOL_COVERED_CALL) {
              if (strikeMicro === 0n) {
                failClosed = true;
                conservativeExit = 0n;
              } else {
                const cappedSpot = groupSpotMicro < strikeMicro ? groupSpotMicro : strikeMicro;
                const val = (STRUCTURED_PAR_NAV_MICRO * cappedSpot) / refSpot;
                conservativeExit =
                  val < STRUCTURED_PAR_NAV_MICRO ? val : STRUCTURED_PAR_NAV_MICRO;
              }
            } else if (s.templateKind === TEMPLATE_REVERSE_CONVERTIBLE) {
              if (strikeMicro === 0n) {
                failClosed = true;
                conservativeExit = 0n;
              } else if (groupSpotMicro < strikeMicro) {
                const val = (STRUCTURED_PAR_NAV_MICRO * groupSpotMicro) / strikeMicro;
                conservativeExit =
                  val < STRUCTURED_PAR_NAV_MICRO ? val : STRUCTURED_PAR_NAV_MICRO;
              }
            } else if (s.templateKind === TEMPLATE_DCI) {
              if (strikeMicro === 0n) {
                failClosed = true;
                conservativeExit = 0n;
              } else {
                const isPutMode =
                  (s.legCount >= 2 &&
                    s.legs[1] !== undefined &&
                    (s.legs[1].flags & LEG_FLAG_IS_PUT) !== 0) ||
                  (s.legCount < 2 && strikeMicro < refSpot);
                if (isPutMode) {
                  if (groupSpotMicro < strikeMicro) {
                    const val = (STRUCTURED_PAR_NAV_MICRO * groupSpotMicro) / strikeMicro;
                    conservativeExit =
                      val < STRUCTURED_PAR_NAV_MICRO ? val : STRUCTURED_PAR_NAV_MICRO;
                  }
                } else {
                  const effSpot = groupSpotMicro < strikeMicro ? groupSpotMicro : strikeMicro;
                  const val = (STRUCTURED_PAR_NAV_MICRO * effSpot) / refSpot;
                  conservativeExit =
                    val < STRUCTURED_PAR_NAV_MICRO ? val : STRUCTURED_PAR_NAV_MICRO;
                }
              }
            } else if (s.templateKind === TEMPLATE_LEVERAGED_BOOSTER) {
              if (strikeMicro === 0n || barrierKiMicro === 0n || barrierKiMicro >= strikeMicro) {
                failClosed = true;
                conservativeExit = 0n;
              } else {
                const collared =
                  groupSpotMicro < barrierKiMicro
                    ? barrierKiMicro
                    : groupSpotMicro > strikeMicro
                      ? strikeMicro
                      : groupSpotMicro;
                const delta = collared - refSpot;
                const pnl = (2n * STRUCTURED_PAR_NAV_MICRO * delta) / refSpot;
                const rawIntrinsic = STRUCTURED_PAR_NAV_MICRO + pnl;
                const intrinsic = rawIntrinsic > 0n ? rawIntrinsic : 0n;
                conservativeExit =
                  intrinsic < STRUCTURED_PAR_NAV_MICRO ? intrinsic : STRUCTURED_PAR_NAV_MICRO;
              }
            } else if (s.templateKind === TEMPLATE_DELTA_NEUTRAL_YIELD) {
              let kSc = strikeMicro;
              let kLc = strikeMicro;
              let kSp = barrierKiMicro;
              let kLp = barrierKiMicro;
              let wingQtyE6 = 0n;
              if (
                s.legCount >= 6 &&
                s.legs[2] !== undefined &&
                s.legs[3] !== undefined &&
                s.legs[4] !== undefined &&
                s.legs[5] !== undefined
              ) {
                kSc = BigInt(s.legs[2].strikeMicro);
                kLc = BigInt(s.legs[3].strikeMicro);
                kSp = BigInt(s.legs[4].strikeMicro);
                kLp = BigInt(s.legs[5].strikeMicro);
                const rawQty = BigInt(s.legs[2].qtyPerShareE6);
                wingQtyE6 = rawQty < 0n ? -rawQty : rawQty;
              }
              const upperCap = groupSpotMicro < kLc ? groupSpotMicro : kLc;
              const upperLoss = kSc > 0n && groupSpotMicro > kSc && upperCap > kSc ? upperCap - kSc : 0n;
              const lowerFloor = groupSpotMicro > kLp ? groupSpotMicro : kLp;
              const lowerLoss = kSp > 0n && groupSpotMicro < kSp && kSp > lowerFloor ? kSp - lowerFloor : 0n;
              const condorLoss =
                (wingQtyE6 * (upperLoss + lowerLoss)) / STRUCTURED_PAR_NAV_MICRO;
              conservativeExit =
                STRUCTURED_PAR_NAV_MICRO > condorLoss ? STRUCTURED_PAR_NAV_MICRO - condorLoss : 0n;
            }

            if (!failClosed) {
              const parCapped =
                conservativeExit < STRUCTURED_PAR_NAV_MICRO
                  ? conservativeExit
                  : STRUCTURED_PAR_NAV_MICRO;
              conservativePrice = navBig < parCapped ? navBig : parCapped;
            }
          }
        } else {
          // Other active fixed notes (PPN, SharkFin, CLN, RangeAccrual, FixedYield, BasisTrade)
          if (s.templateKind === TEMPLATE_SHARK_FIN) {
            const strikeMicro = BigInt(s.strikePriceMicro);
            const barrierKiMicro = BigInt(s.barrierKiMicro);
            if (strikeMicro === 0n || barrierKiMicro <= strikeMicro) {
              failClosed = true;
              conservativePrice = 0n;
            }
          }
          if (!failClosed) {
            conservativePrice =
              navBig < STRUCTURED_PAR_NAV_MICRO ? navBig : STRUCTURED_PAR_NAV_MICRO;
          }
        }
      }

      if (conservativePrice <= 0n) {
        failClosed = true;
        conservativePrice = 0n;
      }

      const isEtn = s.templateKind === TEMPLATE_ETN;
      let recommendedLtvBps = failClosed ? 0 : 9_000;
      let kaminoLtvBps = failClosed ? 0 : isEtn ? 5_500 : 8_000;
      let marginfiAssetWeightInitBps = failClosed ? 0 : isEtn ? 5_500 : 8_000;
      if (!failClosed && anyTrancheInStressMode) {
        recommendedLtvBps = Math.floor(recommendedLtvBps / 2);
        kaminoLtvBps = Math.floor(kaminoLtvBps / 2);
        marginfiAssetWeightInitBps = Math.floor(marginfiAssetWeightInitBps / 2);
      }

      return {
        seriesId: s.seriesId,
        seriesPubkey: s.pubkey ?? "",
        receiptMint: s.receiptMint,
        templateKind: s.templateKind,
        templateName: s.templateName ?? `Template-${s.templateKind}`,
        status: s.status,
        statusName: s.statusName ?? `Status-${s.status}`,
        navPerShareMicro: s.navPerShareMicro,
        conservativeCollateralPriceMicro: failClosed ? "0" : conservativePrice.toString(),
        recommendedLtvBps,
        kaminoLtvBps,
        marginfiAssetWeightInitBps,
        totalPrincipalUsdcMicro: s.totalPrincipalUsdcMicro,
        totalSharesMinted: s.totalSharesMinted,
        expiryTsS: s.expiryTsS,
        nextObsTsS: s.nextObsTsS,
        circuitBreakerTripped: s.circuitBreakerTripped,
        knockInTriggered: s.knockInTriggered,
      };
    });

  const opAmmPools: DefiOpAmmPoolCapDto[] = structuredSnap.pools.map((p) => ({
    poolId: p.poolId,
    poolPubkey: p.pubkey ?? "",
    riskGroupId: p.riskGroupId,
    isPaused: p.isPaused,
    maxPoolTvlCapMicro: p.maxPoolTvlCapMicro,
    activeUnderwrittenPrincipalMicro: p.activeUnderwrittenPrincipalMicro,
    tvlCapUtilizationBps: p.tvlCapUtilizationBps,
  }));

  return {
    activeStructuredProgramId: structuredProgStr,
    slot,
    tsMs: Date.now(),
    tranches,
    structuredNotes,
    opAmmPools,
  };
}

export function buildWatcherReadiness(
  arena: SvmArena,
  opts?: { currentSlot?: bigint; nowTsS?: number }
): WatcherReadinessDto {
  const slotNum =
    opts?.currentSlot !== undefined
      ? Number(opts.currentSlot)
      : typeof arena.slot === "function"
        ? arena.slot()
        : 0;
  const currentSlot = opts?.currentSlot !== undefined ? opts.currentSlot : BigInt(slotNum);

  const nowTsS = resolveArenaNowTsS(arena, opts?.nowTsS);

  // 1. Fair-Genesis auctions inspection
  const genesisSnap = buildFairGenesisSnapshot(arena);
  const challengeWindowActiveIds: string[] = [];
  const offlineTeeTimeoutCandidateIds: string[] = [];
  const abortedPolSweepCandidateIds: string[] = [];
  let teeSlashedCount = 0;

  for (const a of genesisSnap.auctions) {
    if (a.teeSlashed) {
      teeSlashedCount += 1;
    }
    const challengeEndSlot = BigInt(a.challengeEndSlot);
    const wMaxSlot = BigInt(a.wMaxSlot);
    if (a.phase === 2 && currentSlot < challengeEndSlot) {
      challengeWindowActiveIds.push(a.auctionId);
    }
    if (a.phase === 1 && wMaxSlot > 0n && currentSlot > wMaxSlot + DEFAULT_CHALLENGE_WINDOW_SLOTS) {
      offlineTeeTimeoutCandidateIds.push(a.auctionId);
    }
    if (
      a.phase === 5 &&
      BigInt(a.allocatedSupplyLots) === 0n &&
      BigInt(a.totalEscrowedUsdcMicro) === 0n &&
      BigInt(a.polUsdcMicro) > 0n
    ) {
      abortedPolSweepCandidateIds.push(a.auctionId);
    }
  }

  // 2. MTUVE tranches & withdraw tickets inspection
  const tranchesSnap = buildTranchesSnapshot(arena, nowTsS);
  const vaultByKind = new Map<number, DecodedTrancheVaultState>();
  const vaultByPubkey = new Map<string, DecodedTrancheVaultState>();
  const pendingEpochRotationKinds: number[] = [];

  for (const v of tranchesSnap.vaults) {
    vaultByKind.set(v.trancheKind, v);
    if (v.pubkey) {
      vaultByPubkey.set(v.pubkey, v);
    }
    if (v.shareEpoch > (v.activeMintEpoch ?? 0)) {
      pendingEpochRotationKinds.push(v.trancheKind);
    }
  }

  const staleWithdrawTicketPubkeys: string[] = [];
  for (const t of tranchesSnap.tickets) {
    if (t.status !== 0) continue; // Only pending/active tickets can become stale
    const parentVault = vaultByPubkey.get(t.trancheVault) ?? vaultByKind.get(t.trancheKind);
    if (parentVault && t.shareEpochAtReq < parentVault.shareEpoch) {
      staleWithdrawTicketPubkeys.push(t.pubkey ?? `${t.trancheKind}:${t.ticketId}`);
    }
  }

  // 3. Structured note series due for 0x83 observation
  const structuredSnap = buildStructuredSeriesSnapshot(arena);
  const activeSeries = structuredSnap.series.filter((s) => s.status === SERIES_STATUS_ACTIVE);
  const observationDueSeriesIds: string[] = [];

  for (const s of activeSeries) {
    const dueObs = s.nextObsTsS > 0 && nowTsS >= s.nextObsTsS;
    const dueExpiry = s.expiryTsS > 0 && nowTsS >= s.expiryTsS;
    const dueMbasisFunding =
      s.templateKind === TEMPLATE_MBASIS_SOL &&
      !s.circuitBreakerTripped &&
      s.lastFundingCheckTsS > 0 &&
      nowTsS >= s.lastFundingCheckTsS + MBASIS_FUNDING_CHECK_INTERVAL_S;
    if (dueObs || dueExpiry || dueMbasisFunding) {
      observationDueSeriesIds.push(s.seriesId);
    }
  }

  const actionRequiredCount =
    offlineTeeTimeoutCandidateIds.length +
    abortedPolSweepCandidateIds.length +
    pendingEpochRotationKinds.length +
    staleWithdrawTicketPubkeys.length +
    observationDueSeriesIds.length;

  return {
    slot: slotNum,
    nowTsS,
    tsMs: Date.now(),
    healthy: actionRequiredCount === 0 && teeSlashedCount === 0,
    actionRequiredCount,
    genesis: {
      totalAuctions: genesisSnap.auctions.length,
      challengeWindowActiveCount: challengeWindowActiveIds.length,
      teeSlashedCount,
      offlineTeeTimeoutCandidateCount: offlineTeeTimeoutCandidateIds.length,
      abortedPolSweepCandidateCount: abortedPolSweepCandidateIds.length,
      challengeWindowActiveIds,
      offlineTeeTimeoutCandidateIds,
      abortedPolSweepCandidateIds,
    },
    tranches: {
      totalVaults: tranchesSnap.vaults.length,
      pendingEpochRotationCount: pendingEpochRotationKinds.length,
      pendingEpochRotationKinds,
      staleWithdrawTicketCount: staleWithdrawTicketPubkeys.length,
      staleWithdrawTicketPubkeys,
    },
    structured: {
      activeSeriesCount: activeSeries.length,
      observationDueCount: observationDueSeriesIds.length,
      observationDueSeriesIds,
    },
  };
}

export interface AutoProvisionIxInput {
  programId: Uint8Array;
  accounts: Array<{ pubkey: Uint8Array; isSigner: boolean; isWritable: boolean }>;
  data: Uint8Array;
}

/**
 * Host SvmArena PDA & SPL ATA pre-allocation for Stage 2 (`0x0A..0x4C`) and
 * Stage 3 Structured/Genesis (`0x80..0x90`) instructions so `POST /api/tx` and
 * `POST /api/tx/simulate` succeed seamlessly on newly-derived PDAs.
 */
export function autoProvisionStage2And3Accounts(
  targetArena: SvmArena,
  ix: AutoProvisionIxInput,
  onProvision?: (pk: Uint8Array) => void
): void {
  if (ix.programId.length !== 32 || ix.data.length === 0) return;

  const isClearing = ix.programId.every((b, i) => b === MERIDIAN_PROGRAM_ID_BYTES[i]);
  const isStructured = ix.programId.every(
    (b, i) => b === MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES[i]
  );

  const provision = (
    pk: Uint8Array,
    owner: Uint8Array,
    lamports: bigint,
    data: Uint8Array,
    isWritable = true
  ) => {
    if (!targetArena.hasAccount(pk)) {
      targetArena.upsertAccount(pk, owner, lamports, false, isWritable, data);
      onProvision?.(pk);
    }
  };

  const ensureProgramPda = (
    pk: Uint8Array,
    owner: Uint8Array,
    lamports: bigint,
    len: number,
    isWritable = true
  ) => {
    provision(pk, owner, lamports, new Uint8Array(len), isWritable);
  };

  if (isClearing) {
    const op = ix.data[0];
    if (op === 0x0a && ix.accounts.length >= 3) {
      ensureProgramPda(ix.accounts[2]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, OPTION_SERIES_SIZE);
    } else if (op === 0x0b && ix.accounts.length >= 5) {
      ensureProgramPda(ix.accounts[2]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, TRANCHE_VAULT_SIZE);
      ensureProgramPda(ix.accounts[4]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
      const kind = ix.data[1];
      if (kind !== 0 && ix.accounts.length >= 7) {
        ensureProgramPda(ix.accounts[5]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 82);
        ensureProgramPda(ix.accounts[6]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
        if (ix.accounts.length >= 9) {
          provision(
            ix.accounts[8]!.pubkey,
            SPL_TOKEN_PROGRAM_ID.toBytes(),
            1_000_000n,
            makeEmptySplAtaBytes(ix.accounts[5]!.pubkey, ix.accounts[1]!.pubkey)
          );
        }
      }
    } else if (op === 0x0c) {
      const subOp = ix.data[1];
      if (subOp === 0 && ix.accounts.length >= 5) {
        ensureProgramPda(ix.accounts[3]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 5_000_000n, MARKET_RISK_LEDGER_SIZE);
        ensureProgramPda(ix.accounts[4]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 5_000_000n, CORRELATION_CLUSTER_SIZE);
      } else if (subOp === 1 && ix.accounts.length >= 3) {
        ensureProgramPda(ix.accounts[2]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 5_000_000n, CORRELATION_CLUSTER_SIZE);
      }
    }
    const ensureAtaFromSplVault = (ataPk: Uint8Array, splVaultPk: Uint8Array, ownerPk: Uint8Array) => {
      if (targetArena.hasAccount(ataPk)) return;
      const rawVault = targetArena.readAccount(splVaultPk);
      if (rawVault && rawVault.byteLength >= 64) {
        provision(
          ataPk,
          SPL_TOKEN_PROGRAM_ID.toBytes(),
          1_000_000n,
          makeEmptySplAtaBytes(rawVault.subarray(0, 32), ownerPk)
        );
      }
    };

    if (op === 0x35) {
      const subOp = ix.data[1];
      if (subOp === 0 && ix.accounts.length >= 7) {
        provision(
          ix.accounts[6]!.pubkey,
          SPL_TOKEN_PROGRAM_ID.toBytes(),
          1_000_000n,
          makeEmptySplAtaBytes(ix.accounts[5]!.pubkey, ix.accounts[1]!.pubkey)
        );
      } else if (subOp === 1 && ix.accounts.length >= 4) {
        ensureProgramPda(ix.accounts[3]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 5_000_000n, WITHDRAW_TICKET_SIZE);
      } else if ((subOp === 2 || subOp === 3) && ix.accounts.length >= 8) {
        const rawTicket = targetArena.readAccount(ix.accounts[3]!.pubkey);
        const ticketOwner = rawTicket && rawTicket.byteLength >= 0x48 ? rawTicket.subarray(0x28, 0x48) : ix.accounts[1]!.pubkey;
        ensureAtaFromSplVault(ix.accounts[7]!.pubkey, ix.accounts[6]!.pubkey, ticketOwner);
      } else if (subOp === 6 && ix.accounts.length >= 5) {
        // 0x35 subOp=6 (RotateTrancheEpochMint): [3] new_receipt_mint (82B), [4] new_queue_escrow (165B)
        ensureProgramPda(ix.accounts[3]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 82);
        ensureProgramPda(ix.accounts[4]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
      }
    } else if (op === 0x4b) {
      const subOp = ix.data[1];
      if (subOp === 0 && ix.accounts.length >= 8) {
        ensureProgramPda(ix.accounts[3]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 5_000_000n, COLLATERAL_EXT_SIZE);
        ensureProgramPda(ix.accounts[7]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
        provision(
          ix.accounts[6]!.pubkey,
          SPL_TOKEN_PROGRAM_ID.toBytes(),
          1_000_000n,
          makeEmptySplAtaBytes(ix.accounts[4]!.pubkey, ix.accounts[1]!.pubkey)
        );
      }
    }
    return;
  }

  if (isStructured) {
    const ensureAtaFromSplVault = (ataPk: Uint8Array, splVaultPk: Uint8Array, ownerPk: Uint8Array) => {
      if (targetArena.hasAccount(ataPk)) return;
      const rawVault = targetArena.readAccount(splVaultPk);
      if (rawVault && rawVault.byteLength >= 64) {
        provision(
          ataPk,
          SPL_TOKEN_PROGRAM_ID.toBytes(),
          1_000_000n,
          makeEmptySplAtaBytes(rawVault.subarray(0, 32), ownerPk)
        );
      }
    };

    const op = ix.data[0];
    if (op === 0x80 && ix.accounts.length >= 2) {
      ensureProgramPda(ix.accounts[1]!.pubkey, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, OP_AMM_POOL_STATE_SIZE);
    } else if (op === 0x81 && ix.accounts.length >= 9) {
      ensureProgramPda(ix.accounts[1]!.pubkey, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, STRUCTURED_NOTE_SERIES_SIZE);
      ensureProgramPda(ix.accounts[2]!.pubkey, SYSTEM_PROGRAM_ID.toBytes(), 10_000_000n, 0, true);
      ensureProgramPda(ix.accounts[3]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 82);
      ensureProgramPda(ix.accounts[4]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
      ensureProgramPda(ix.accounts[8]!.pubkey, MERIDIAN_PROGRAM_ID_BYTES, 10_000_000n, MARGIN_ACCOUNT_SIZE);
    } else if (op === 0x82 && ix.accounts.length >= 7) {
      provision(
        ix.accounts[2]!.pubkey,
        SPL_TOKEN_PROGRAM_ID.toBytes(),
        1_000_000n,
        makeEmptySplAtaBytes(ix.accounts[6]!.pubkey, ix.accounts[0]!.pubkey)
      );
      ensureProgramPda(ix.accounts[3]!.pubkey, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, NOTE_RECEIPT_ACCOUNT_SIZE);
      if (ix.accounts.length >= 18) {
        const [expectedBinding] = deriveSeriesPoolBindingPda(
          ix.accounts[4]!.pubkey,
          MERIDIAN_STRUCTURED_PROGRAM_ID
        );
        const expectedBindingBytes = expectedBinding.toBytes();
        for (const acc of ix.accounts.slice(17)) {
          if (
            acc.pubkey.length === 32 &&
            acc.pubkey.every((b, i) => b === expectedBindingBytes[i])
          ) {
            ensureProgramPda(
              acc.pubkey,
              MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES,
              2_000_000n,
              SERIES_POOL_BINDING_SIZE
            );
            break;
          }
        }
      }
    } else if (op === 0x85 && ix.accounts.length >= 8) {
      ensureAtaFromSplVault(ix.accounts[1]!.pubkey, ix.accounts[7]!.pubkey, ix.accounts[0]!.pubkey);
    } else if (op === 0x88 && ix.accounts.length >= 5) {
      ensureProgramPda(ix.accounts[1]!.pubkey, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 10_000_000n, FAIR_GENESIS_AUCTION_SIZE);
      ensureProgramPda(ix.accounts[2]!.pubkey, SYSTEM_PROGRAM_ID.toBytes(), 10_000_000n, 0, false);
      ensureProgramPda(ix.accounts[3]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
      ensureProgramPda(ix.accounts[4]!.pubkey, SPL_TOKEN_PROGRAM_ID.toBytes(), 1_000_000n, 165);
    } else if (op === 0x89 && ix.accounts.length >= 4) {
      ensureProgramPda(ix.accounts[3]!.pubkey, MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES, 5_000_000n, GENESIS_BID_RECEIPT_SIZE);
    } else if ((op === 0x8a || op === 0x8c || op === 0x8e) && ix.accounts.length >= 6) {
      ensureAtaFromSplVault(ix.accounts[1]!.pubkey, ix.accounts[5]!.pubkey, ix.accounts[0]!.pubkey);
    } else if (op === 0x8d && ix.data.length >= 4 && ix.data[3] === 5 && ix.accounts.length === 6) {
      ensureAtaFromSplVault(ix.accounts[5]!.pubkey, ix.accounts[3]!.pubkey, ix.accounts[0]!.pubkey);
    } else if (op === 0x8d && ix.accounts.length >= 7) {
      const vaultPk = ix.accounts[3]!.pubkey;
      for (let i = 5; i + 1 < ix.accounts.length; i += 2) {
        const rawRec = targetArena.readAccount(ix.accounts[i]!.pubkey);
        const ownerPk = rawRec && rawRec.byteLength >= 0x28 ? rawRec.subarray(0x08, 0x28) : ix.accounts[0]!.pubkey;
        ensureAtaFromSplVault(ix.accounts[i + 1]!.pubkey, vaultPk, ownerPk);
      }
    } else if (op === 0x90 && ix.accounts.length >= 5) {
      ensureAtaFromSplVault(ix.accounts[1]!.pubkey, ix.accounts[4]!.pubkey, ix.accounts[0]!.pubkey);
    } else if (op === 0x8f && ix.accounts.length >= 7) {
      const bidderTokAta = ix.accounts[1]!.pubkey;
      if (!targetArena.hasAccount(bidderTokAta)) {
        const rawAuct = targetArena.readAccount(ix.accounts[2]!.pubkey);
        if (rawAuct && rawAuct.byteLength >= FAIR_GENESIS_AUCTION_SIZE) {
          const mintBytes = rawAuct.subarray(0x30, 0x50);
          provision(
            bidderTokAta,
            SPL_TOKEN_PROGRAM_ID.toBytes(),
            1_000_000n,
            makeEmptySplAtaBytes(mintBytes, ix.accounts[0]!.pubkey)
          );
        }
      }
    }
  }
}

export function classifyStage2Or3Opcode(
  programIdBytes: Uint8Array,
  op: number,
  data?: Uint8Array
): { opcodeHex: string; actionName: string; signerRole: ActivitySignerRole } | null {
  const isStructured = programIdBytes.every(
    (b, i) => b === MERIDIAN_STRUCTURED_PROGRAM_ID_BYTES[i]
  );
  const hex = `0x${op.toString(16).padStart(2, "0")}`;
  if (isStructured) {
    switch (op) {
      case 0x80:
        return { opcodeHex: hex, actionName: "InitOpAmmPool", signerRole: "admin" };
      case 0x81:
        return { opcodeHex: hex, actionName: "CreateStructuredSeries", signerRole: "admin" };
      case 0x82:
        return { opcodeHex: hex, actionName: "MintStructuredNote", signerRole: "user" };
      case 0x83: {
        const obsAction = data && data.length > 2 ? data[2] : 0;
        const name =
          obsAction === OBSERVE_ACTION_SHARK_FIN_KNOCK_OUT
            ? "ObserveSharkFinKnockOut"
            : obsAction === OBSERVE_ACTION_CLN_CREDIT_DEFAULT
              ? "ObserveClnCreditDefault"
              : obsAction === OBSERVE_ACTION_MATURITY_SETTLE
                ? "ObserveMaturitySettle"
                : "ObserveAutocallOrBreaker";
        return { opcodeHex: hex, actionName: name, signerRole: "keeper" };
      }
      case 0x84:
        return { opcodeHex: hex, actionName: "RequestNoteExitNotice", signerRole: "user" };
      case 0x85:
        return { opcodeHex: hex, actionName: "RedeemStructuredNote", signerRole: "user" };
      case 0x86:
        return { opcodeHex: hex, actionName: "UpdateOpAmmPool", signerRole: "admin" };
      case 0x88:
        return { opcodeHex: hex, actionName: "InitFairGenesisAuction", signerRole: "admin" };
      case 0x89:
        return { opcodeHex: hex, actionName: "CommitGenesisBid", signerRole: "user" };
      case 0x8a:
        return { opcodeHex: hex, actionName: "CancelGenesisBid", signerRole: "user" };
      case 0x8b:
        return { opcodeHex: hex, actionName: "FinalizeP1VrfClose", signerRole: "keeper" };
      case 0x8c:
        return { opcodeHex: hex, actionName: "ChallengeTeeSettlement", signerRole: "user" };
      case 0x8d:
        return { opcodeHex: hex, actionName: "RevealAndClearGenesisBatch", signerRole: "keeper" };
      case 0x8e:
        return { opcodeHex: hex, actionName: "EarlySellGenesisAllocation", signerRole: "user" };
      case 0x8f:
        return { opcodeHex: hex, actionName: "ClaimVestedGenesisTokens", signerRole: "user" };
      case 0x90:
        return { opcodeHex: hex, actionName: "ClaimTeeBond", signerRole: "admin" };
      default:
        return { opcodeHex: hex, actionName: `StructuredIx(${hex})`, signerRole: "user" };
    }
  }

  switch (op) {
    case 0x0a:
      return { opcodeHex: hex, actionName: "InitOptionSeries", signerRole: "admin" };
    case 0x0b:
      return { opcodeHex: hex, actionName: "InitTrancheVault", signerRole: "admin" };
    case 0x0c:
      return { opcodeHex: hex, actionName: "InitRiskLedgerOrCluster", signerRole: "admin" };
    case 0x15:
      return { opcodeHex: hex, actionName: "MarkOrExpireOptionSeries", signerRole: "keeper" };
    case 0x25:
      return { opcodeHex: hex, actionName: "ExecuteSafetyWaterfall", signerRole: "keeper" };
    case 0x35: {
      const sub = data && data.length > 1 ? data[1] : 0;
      const name =
        sub === 0
          ? "TrancheDeposit"
          : sub === 1
            ? "RequestTrancheWithdraw"
            : sub === 2
              ? "ExecuteTrancheWithdraw"
              : sub === 3
                ? "PruneTrancheTicket"
                : sub === 4
                  ? "TrancheCpiLock"
                  : sub === 6
                    ? "RotateTrancheEpochMint"
                    : "UpdateTrancheGate";
      return {
        opcodeHex: hex,
        actionName: name,
        signerRole: sub <= 2 ? "user" : sub === 6 ? "admin" : "keeper",
      };
    }
    case 0x4b: {
      const sub = data && data.length > 1 ? data[1] : 0;
      const name =
        sub === 0
          ? "PledgeCollateralExt"
          : sub === 1
            ? "UnpledgeCollateralExt"
            : sub === 2
              ? "RefreshCollateralExt"
              : "SeizeCollateralExt";
      return { opcodeHex: hex, actionName: name, signerRole: sub === 3 ? "keeper" : "user" };
    }
    case 0x4c:
      return { opcodeHex: hex, actionName: "TradeOrSettleOptionSeries", signerRole: "keeper" };
    default:
      return null;
  }
}

export function copyStage2And3KeysToSim(
  sourceArena: SvmArena,
  addKey: (pk: Uint8Array | null | undefined) => void
): void {
  const discs = [
    DISC_GOVERNANCE_TIMELOCK,
    DISC_TRANCHE_VAULT,
    DISC_WITHDRAW_TICKET,
    DISC_COLLATERAL_EXT,
    DISC_MARKET_RISK_LEDGER,
    DISC_CORRELATION_CLUSTER,
    DISC_OPTION_SERIES,
    DISC_OP_AMM_POOL_STATE,
    DISC_SERIES_POOL_BINDING,
    DISC_STRUCTURED_NOTE_SERIES,
    DISC_NOTE_RECEIPT_ACCOUNT,
    DISC_FAIR_GENESIS_AUCTION,
    DISC_GENESIS_BID_RECEIPT,
  ];
  for (const disc of discs) {
    for (const pk of sourceArena.listAccountsByDisc(disc)) {
      addKey(pk);
    }
  }
  // Copy SPL vaults, mints, escrows, and series margins referenced inside Stage 2/3 state accounts
  for (const pk of sourceArena.listAccountsByDisc(DISC_TRANCHE_VAULT)) {
    const raw = sourceArena.readSmallIntoScratch(pk, TRANCHE_VAULT_SIZE);
    if (!raw || raw.byteLength < TRANCHE_VAULT_SIZE) continue;
    addKey(raw.subarray(8, 40)); // usdc_token_vault
    addKey(raw.subarray(40, 72)); // receipt_mint
    addKey(raw.subarray(400, 432)); // queue_escrow_ata
  }
  for (const pk of sourceArena.listAccountsByDisc(DISC_STRUCTURED_NOTE_SERIES)) {
    const raw = sourceArena.readSmallIntoScratch(pk, STRUCTURED_NOTE_SERIES_SIZE);
    if (!raw || raw.byteLength < STRUCTURED_NOTE_SERIES_SIZE) continue;
    addKey(raw.subarray(0x30, 0x50)); // receipt_mint
    addKey(raw.subarray(0x50, 0x70)); // margin_account
    addKey(raw.subarray(0x70, 0x90)); // usdc_vault
  }
  for (const pk of sourceArena.listAccountsByDisc(DISC_FAIR_GENESIS_AUCTION)) {
    const raw = sourceArena.readAccount(pk);
    if (!raw || raw.byteLength < FAIR_GENESIS_AUCTION_SIZE) continue;
    addKey(raw.subarray(0x30, 0x50)); // target_mint_or_market
    addKey(raw.subarray(0x50, 0x70)); // usdc_vault
    addKey(raw.subarray(0x70, 0x90)); // token_vault
  }
}

export const STAGE3_STRUCTURED_ID_CONSTS = {
  MERIDIAN_PROGRAM_ID,
  MERIDIAN_STRUCTURED_PROGRAM_ID,
  PublicKey,
};
