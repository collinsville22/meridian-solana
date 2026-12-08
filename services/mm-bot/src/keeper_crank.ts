/**
 * MERIDIAN v2 — Institutional Keeper Crank Automation Planner & Scheduler
 * (`0x83`, `0x0C`, `0x25`, `0x35`, `0x8D`, `0x90`).
 *
 * Pure, deterministic, stateless-plannable crank scheduler (`planKeeperActions`) that inspects
 * on-chain state snapshots and emits prioritized, deduplicated crank actions across:
 *   1. Structured Notes (`0x83`: autocall/range obs, `mBASIS-SOL` 8h funding freshness before 10h
 *      collateral markdown, Shark-Fin KO barrier, CLN DCR/14d void, maturity settlement).
 *   2. MTUVE Safety Vaults (`0x35`, `0x25`, `0x0C`: matured withdraw tickets, stale/dust ticket
 *      pruning, `mUSD-Senior` 72h EMA vs 420 bps T-bill switch, `mLP` 1-slot CLOB-cash covenant
 *      sync, micro-slab graduation checkpoint & Day-31 bond expiry, bad-debt waterfall, yield
 *      routing, Senior basis settlement, Sybil-invariant JELLY anomaly cooldown).
 *   3. Fair-Genesis (`0x8D`, `0x90`: P1 locked clear, P2 epoch step & settlement, permissionless
 *      TEE offline timeout slashing `0x8D:5`, unrevealed bid disposal `0x8D:0xFE`, unmet-quorum
 *      abort `0x8D:0xFF`, permissionless aborted POL sweep `0x90`).
 */

import {
  GenesisPhase,
  MICRO_ACTION_CHECKPOINT,
  MeridianOpcode,
  RISK_SUBOP_SYNC_GRADUATION,
  SERIES_STATUS_ACTIVE,
  StructuredOpcode,
  TICKET_STATUS_QUEUED,
  TRANCHE_SUBOP_EXECUTE_WITHDRAW,
  TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
  TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
  TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
  TrancheKind,
  WATERFALL_SUBOP_ABSORB_BAD_DEBT,
  WATERFALL_SUBOP_ROUTE_YIELD,
  WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
  WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
} from "@meridian/sdk";
import { StructuredTemplateKind } from "./rfq_quoter.js";

// Exact on-chain constants matching `meridian-core`, `meridian-structured-core`, & `meridian-structured-svm`
export const KEEPER_OPCODE_RISK_LEDGER = 0x0c;
export const KEEPER_OPCODE_SAFETY_WATERFALL = 0x25;
export const KEEPER_OPCODE_MANAGE_TRANCHE = 0x35;
export const KEEPER_OPCODE_MANAGE_MICRO_SLAB = MeridianOpcode.ManageMicroSlab; // 0x47
export const KEEPER_OPCODE_OBSERVE_NOTE = StructuredOpcode.ObserveAutocallOrBreaker; // 0x83
export const KEEPER_OPCODE_GENESIS_CLEAR = StructuredOpcode.RevealAndClearGenesisBatch; // 0x8d
export const KEEPER_OPCODE_GENESIS_CLAIM_BOND = StructuredOpcode.ClaimTeeBond; // 0x90

export const OBSERVE_ACTION_AUTOCALL = 0;
export const OBSERVE_ACTION_MBASIS_BREAKER = 1;
export const OBSERVE_ACTION_SHARK_FIN_KO = 2;
export const OBSERVE_ACTION_CLN_DCR = 3;
export const OBSERVE_ACTION_MATURITY_SETTLE = 4;

export const GENESIS_FINALIZE_PARTIAL = 0;
export const GENESIS_FINALIZE_P1_TO_P2 = 1;
export const GENESIS_FINALIZE_P2_TO_SETTLED = 2;
export const GENESIS_FINALIZE_STEP_P2_EPOCH = 3;
export const GENESIS_FINALIZE_REVEAL_ONLY = 4;
export const GENESIS_FINALIZE_TEE_OFFLINE_SLASH = 5;
export const GENESIS_FINALIZE_DISPOSE_UNREVEALED = 0xfe;
export const GENESIS_FINALIZE_ABORT_UNMET = 0xff;

export const MBASIS_FUNDING_CHECK_INTERVAL_S = 28_800n; // 8h
export const MBASIS_COLLATERAL_MARKDOWN_AGE_S = 36_000n; // 10h
export const CLN_DCR_EMERGENCY_VOID_S = 14n * 86_400n; // 14d
export const DUST_SWEEP_SHARES = 1_000_000n; // 1.0 share
export const SENIOR_TBILL_FLOOR_BPS = 420; // 4.20% T-bill floor
export const GRAD_BOND_LOCK_S = 30n * 86_400n; // 30d bond clawback window (Day 31 expiry)
export const JELLY_ANOMALY_BAD_DEBT_BPS = 800n; // 0.08 * dEff (8%)
export const GENESIS_TEE_TIMEOUT_GRACE_SLOTS = 50n; // w_max_slot + 50
export const GENESIS_P1_REVEAL_GRACE_SLOTS = 50n; // challenge_end_slot + 50 (`genesis_handlers.rs:1240`)
export const GENESIS_P2_TOTAL_EPOCHS = 20;
export const GENESIS_P2_SLOTS_PER_EPOCH = 20n;
export const GENESIS_P2_TOTAL_SLOTS = 400n;
export const GENESIS_MAX_BATCH_ITEMS = 16;

export const KeeperPriority = {
  CRITICAL_SAFETY: 10,
  URGENT_LIFECYCLE: 20,
  GENESIS_CLEARING: 30,
  VAULT_SETTLEMENT: 40,
  HOUSEKEEPING: 50,
} as const;
export type KeeperPriority = (typeof KeeperPriority)[keyof typeof KeeperPriority];

export type KeeperActionKind =
  | "NOTE_AUTOCALL_OR_RANGE_OBS"
  | "NOTE_MBASIS_FUNDING_CHECK"
  | "NOTE_SHARK_FIN_KO"
  | "NOTE_CLN_DCR_OR_VOID"
  | "NOTE_MATURITY_SETTLE"
  | "VAULT_EXECUTE_WITHDRAW"
  | "VAULT_PRUNE_STALE_OR_DUST"
  | "VAULT_SENIOR_TBILL_SWITCH"
  | "VAULT_MLP_CLOB_CASH_SYNC"
  | "RISK_GRADUATION_CHECKPOINT_SYNC"
  | "RISK_DAY31_BOND_EXPIRY_SYNC"
  | "WATERFALL_ABSORB_BAD_DEBT"
  | "WATERFALL_ROUTE_YIELD"
  | "WATERFALL_SETTLE_SENIOR_BASIS"
  | "WATERFALL_JELLY_ANOMALY_COOLDOWN"
  | "GENESIS_TEE_OFFLINE_SLASH"
  | "GENESIS_P1_LOCKED_CLEAR"
  | "GENESIS_P2_EPOCH_STEP"
  | "GENESIS_FINALIZE_LOCK_P2_AND_SETTLE_BATCH"
  | "GENESIS_P2_SETTLE"
  | "GENESIS_DISPOSE_UNREVEALED"
  | "GENESIS_ABORT_UNMET_QUORUM"
  | "GENESIS_SWEEP_ABORTED_POL";

export interface KeeperAction {
  kind: KeeperActionKind;
  opcode: number;
  subOp: number;
  priority: number;
  dedupeKey: string;
  targetPubkey: string;
  reason: string;
  params: Readonly<Record<string, string | number | bigint | boolean | readonly number[]>>;
}

export interface KeeperStructuredNoteSnapshot {
  seriesPubkey: string;
  seriesId: bigint;
  templateKind: number;
  /** `SERIES_STATUS_ACTIVE = 1` */
  status: number;
  /** `0` = Fixed, `1` = Open-ended */
  seriesType: number;
  nextObsTsS: bigint;
  expiryTsS: bigint;
  lastFundingCheckTsS: bigint;
  circuitBreakerTripped: boolean;
  barrierKiMicro: bigint;
  /** Optional live 300s EMA spot for Shark-Fin KO barrier check */
  liveEmaSpotMicro?: bigint;
  /** Optional observed 8h annualized funding rate in bps for `mBASIS-SOL` */
  liveFundingAprBps?: bigint;
  /** True if 3-of-5 TEE DCR credit-event signatures are ready for `TEMPLATE_CLN` */
  clnDcrQuorumReady?: boolean;
}

export interface KeeperWithdrawTicketSnapshot {
  ticketPubkey: string;
  vaultPubkey: string;
  /** Ticket owner pubkey (`0x35:2` is strictly owner-signed on-chain; `0x35:3` is permissionless) */
  ownerPubkey?: string;
  trancheKind: number;
  ticketId: bigint;
  shares: bigint;
  earliestSettleTsS: bigint;
  shareEpochAtReq: bigint;
  /** `0` = PENDING/QUEUED */
  status: number;
}

export interface KeeperTrancheVaultSnapshot {
  vaultPubkey: string;
  trancheKind: number;
  shareEpoch: bigint;
  instantCancelableClobCashMicro: bigint;
  seniorLoanToMlpMicro: bigint;
  /** Live off-chain 1-slot cancelable CLOB cash computed from resting `mLP` orders */
  liveCancelableClobCashMicro?: bigint;
  /** For `mUSD-Senior`: current 72h SOL basis EMA in bps */
  solBasisEma72hBps?: number;
  /** For `mUSD-Senior`: whether vault is currently parked in 4.2% T-bill floor mode */
  inTbillFloorMode?: boolean;
  /** Pending unabsorbed bad debt attributable to waterfall (micro-USDC) */
  pendingBadDebtMicro?: bigint;
  /** Pending accrued protocol yield ready to route across tranches (micro-USDC) */
  accruedYieldMicro?: bigint;
  /** Pending signed Senior basis PnL ready to settle via `0x25:2` (micro-USDC) */
  pendingSeniorBasisPnlMicro?: bigint;
  /** Associated marketId for bad-debt waterfall (if applicable) */
  badDebtMarketId?: bigint;
  /** Associated clusterId for bad-debt waterfall (if applicable) */
  badDebtClusterId?: bigint;
}

export interface KeeperRiskLedgerSnapshot {
  ledgerPubkey: string;
  /** Associated `MarketState` PDA pubkey (`a2` for `0x47:3` pre-grad micro-slab checkpoint) */
  marketPubkey?: string;
  /** Associated `CorrelationClusterState` PDA pubkey (`a2_cluster` for `0x25:3`) */
  clusterPubkey?: string;
  marketId: bigint;
  clusterId: bigint;
  dEffMicro: bigint;
  aggBadDebt10mMicro: bigint;
  inAnomalyCooldown: boolean;
  /** Pre-graduation micro-slab state */
  isPreGradMicroSlab: boolean;
  /** True when a periodic `±100 bps` 73h depth checkpoint (`0x47:3`) or post-grad sync (`0x0C:2`) is due */
  graduationCheckpointDue?: boolean;
  /** True when a graduated micro-slab `MarketRiskLedger` sync (`0x0C:2`) is due */
  graduationSyncDue?: boolean;
  /** Unix timestamp when the market graduated (0 if not graduated) */
  graduatedAtTsS: bigint;
  /** Active locked graduation bond in micro-USDC (`> 0` before Day-31 expiry sync) */
  gradActiveBondMicro: bigint;
  /** Pending delta of burned net fees to sync */
  pendingBurnedFeesDeltaMicro?: bigint;
}

export interface KeeperGenesisAuctionSnapshot {
  auctionPubkey: string;
  auctionId: bigint;
  phase: number;
  wMaxSlot: bigint;
  challengeEndSlot: bigint;
  /** Optional explicit P1 reveal grace deadline (`max(challengeEndSlot, p1DelayEnd) + 50`) */
  p1RevealEndSlot?: bigint;
  p2EndSlot: bigint;
  p2RevealEndSlot: bigint;
  currentP2Epoch: number;
  p1QuorumMet: boolean;
  totalClearedUsdcMicro: bigint;
  organicQuorumMicro: bigint;
  allocatedSupplyLots: bigint;
  totalEscrowedUsdcMicro: bigint;
  polUsdcMicro: bigint;
  /** Number of committed bids still awaiting P1 or P2 reveal */
  unrevealedCommittedCount: number;
  /** Number of revealed P2 bid receipts awaiting global-lock settlement (`0x8D:0`) */
  p2RevealedPendingSettle?: number;
  /** Bid seqs of revealed P2 receipts ready to settle via `0x8D:0` before `0x8D:2` / `0x8D:0xFF` */
  pendingP2SettleBidSeqs?: readonly number[];
  /** Number of P1 bids ready to clear in batches (`<= 16`) */
  pendingP1ClearBidSeqs?: readonly number[];
  /** Unrevealed bid seqs eligible for `0x8D:0xFE` disposal after `p2RevealEndSlot` */
  unrevealedSettledBidSeqs?: readonly number[];
  /** Bid seqs eligible for `0x8D:0xFF` abort refund */
  abortRefundBidSeqs?: readonly number[];
}

export interface KeeperWorldSnapshot {
  notes?: readonly KeeperStructuredNoteSnapshot[];
  vaults?: readonly KeeperTrancheVaultSnapshot[];
  withdrawTickets?: readonly KeeperWithdrawTicketSnapshot[];
  riskLedgers?: readonly KeeperRiskLedgerSnapshot[];
  genesisAuctions?: readonly KeeperGenesisAuctionSnapshot[];
}

export interface KeeperPlannerOptions {
  /** Minimum yield accrual (micro-USDC) before emitting `0x25:1` yield routing crank (default $100) */
  minYieldRouteMicro: bigint;
  /** Minimum relative divergence in bps between live and on-chain `mLP` CLOB cash before syncing (default 200 bps = 2%) */
  clobCashSyncToleranceBps: bigint;
  /** Senior T-bill switch floor in bps (default `420 bps` = 4.20% APY) */
  seniorTbillFloorBps: number;
  /** Max batch size for Fair-Genesis `0x8D` reveal/clear/dispose/abort batches (default `16`) */
  genesisMaxBatchSize: number;
  /** Signer pubkey of this keeper; `0x35:2` (`VAULT_EXECUTE_WITHDRAW`) is emitted only for tickets owned by this pubkey */
  keeperPubkey?: string;
}

export const DEFAULT_KEEPER_PLANNER_OPTIONS: KeeperPlannerOptions = {
  minYieldRouteMicro: 100_000_000n, // $100
  clobCashSyncToleranceBps: 200n, // 2%
  seniorTbillFloorBps: SENIOR_TBILL_FLOOR_BPS,
  genesisMaxBatchSize: GENESIS_MAX_BATCH_ITEMS,
};

export interface KeeperCrankPlan {
  nowTsS: bigint;
  nowSlot: bigint;
  actions: KeeperAction[];
  countsByOpcode: Readonly<Record<string, number>>;
}

function toBigInt(v: number | bigint): bigint {
  return typeof v === "bigint" ? v : BigInt(Math.trunc(v));
}

function absDiffBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a - b : b - a;
}

/**
 * Pure, deterministic keeper crank planner inspecting on-chain state snapshots and returning
 * prioritized, deduplicated crank actions across `0x83`, `0x0C`, `0x25`, `0x35`, `0x8D`, `0x90`.
 *
 * Strictly idempotent: when all accounts are up-to-date, returns `actions = []`.
 */
export function planKeeperActions(
  snapshot: KeeperWorldSnapshot,
  nowTsSInput: number | bigint,
  nowSlotInput: number | bigint,
  optionsOverrides?: Partial<KeeperPlannerOptions>
): KeeperCrankPlan {
  const nowTsS = toBigInt(nowTsSInput);
  const nowSlot = toBigInt(nowSlotInput);
  const opts: KeeperPlannerOptions = {
    ...DEFAULT_KEEPER_PLANNER_OPTIONS,
    ...(optionsOverrides ?? {}),
  };

  const deduped = new Map<string, KeeperAction>();
  const emit = (action: KeeperAction): void => {
    const existing = deduped.get(action.dedupeKey);
    if (!existing || action.priority < existing.priority) {
      deduped.set(action.dedupeKey, action);
    }
  };

  // =========================================================================
  // 1. STRUCTURED NOTES (`0x83 ObserveAutocallOrBreaker`)
  // =========================================================================
  for (const note of snapshot.notes ?? []) {
    if (note.status !== SERIES_STATUS_ACTIVE) continue;

    // 1a. mBASIS-SOL 8h funding-check freshness crank (BEFORE 10h collateral markdown!)
    if (
      note.templateKind === StructuredTemplateKind.MbasisSol &&
      !note.circuitBreakerTripped
    ) {
      const ageS =
        note.lastFundingCheckTsS > 0n
          ? nowTsS - note.lastFundingCheckTsS
          : MBASIS_FUNDING_CHECK_INTERVAL_S;
      if (ageS >= MBASIS_FUNDING_CHECK_INTERVAL_S) {
        const nearMarkdown = ageS >= MBASIS_COLLATERAL_MARKDOWN_AGE_S - 3_600n;
        emit({
          kind: "NOTE_MBASIS_FUNDING_CHECK",
          opcode: KEEPER_OPCODE_OBSERVE_NOTE,
          subOp: OBSERVE_ACTION_MBASIS_BREAKER,
          priority: nearMarkdown
            ? KeeperPriority.CRITICAL_SAFETY
            : KeeperPriority.URGENT_LIFECYCLE,
          dedupeKey: `0x83:1:${note.seriesPubkey}`,
          targetPubkey: note.seriesPubkey,
          reason: `mBASIS-SOL funding check due (age=${ageS}s >= 28800s; 10h markdown at 36000s)`,
          params: {
            seriesId: note.seriesId,
            action: OBSERVE_ACTION_MBASIS_BREAKER,
            fundingAprBps: note.liveFundingAprBps ?? 0n,
            ageSec: ageS,
          },
        });
      }
      continue;
    }

    // 1b. CLN: 3-of-5 TEE DCR event or 14-day emergency-void fallback
    if (note.templateKind === StructuredTemplateKind.CreditLinkedNote) {
      const voidDue =
        note.expiryTsS > 0n && nowTsS >= note.expiryTsS + CLN_DCR_EMERGENCY_VOID_S;
      if (note.clnDcrQuorumReady || voidDue) {
        emit({
          kind: "NOTE_CLN_DCR_OR_VOID",
          opcode: KEEPER_OPCODE_OBSERVE_NOTE,
          subOp: OBSERVE_ACTION_CLN_DCR,
          priority: KeeperPriority.URGENT_LIFECYCLE,
          dedupeKey: `0x83:3:${note.seriesPubkey}`,
          targetPubkey: note.seriesPubkey,
          reason: note.clnDcrQuorumReady
            ? "CLN 3-of-5 TEE DCR credit attestation ready"
            : "CLN 14-day emergency-void liveness fallback elapsed",
          params: {
            seriesId: note.seriesId,
            action: OBSERVE_ACTION_CLN_DCR,
            useEmergencyVoid: !note.clnDcrQuorumReady && voidDue,
          },
        });
      }
      continue;
    }

    // 1c. Expiry maturity settlement (`0x83 action=4`) for matured dated series
    if (note.expiryTsS > 0n && nowTsS >= note.expiryTsS) {
      emit({
        kind: "NOTE_MATURITY_SETTLE",
        opcode: KEEPER_OPCODE_OBSERVE_NOTE,
        subOp: OBSERVE_ACTION_MATURITY_SETTLE,
        priority: KeeperPriority.URGENT_LIFECYCLE,
        dedupeKey: `0x83:4:${note.seriesPubkey}`,
        targetPubkey: note.seriesPubkey,
        reason: `Structured note expired (nowTsS=${nowTsS} >= expiryTsS=${note.expiryTsS})`,
        params: {
          seriesId: note.seriesId,
          action: OBSERVE_ACTION_MATURITY_SETTLE,
          expiryTsS: note.expiryTsS,
        },
      });
      continue;
    }

    // 1d. Periodic autocall / coupon / range-accrual observation crank (`0x83 action=0`)
    if (
      (note.templateKind === StructuredTemplateKind.SolAutocallable ||
        note.templateKind === StructuredTemplateKind.RangeAccrual) &&
      note.nextObsTsS > 0n &&
      nowTsS >= note.nextObsTsS
    ) {
      emit({
        kind: "NOTE_AUTOCALL_OR_RANGE_OBS",
        opcode: KEEPER_OPCODE_OBSERVE_NOTE,
        subOp: OBSERVE_ACTION_AUTOCALL,
        priority: KeeperPriority.URGENT_LIFECYCLE,
        dedupeKey: `0x83:0:${note.seriesPubkey}`,
        targetPubkey: note.seriesPubkey,
        reason: `Periodic observation due (nowTsS=${nowTsS} >= nextObsTsS=${note.nextObsTsS})`,
        params: {
          seriesId: note.seriesId,
          action: OBSERVE_ACTION_AUTOCALL,
          nextObsTsS: note.nextObsTsS,
        },
      });
    }

    // 1e. Shark-Fin knock-out barrier observation (`0x83 action=2`)
    if (
      note.templateKind === StructuredTemplateKind.SharkFin &&
      note.barrierKiMicro > 0n &&
      note.liveEmaSpotMicro !== undefined &&
      note.liveEmaSpotMicro >= note.barrierKiMicro
    ) {
      emit({
        kind: "NOTE_SHARK_FIN_KO",
        opcode: KEEPER_OPCODE_OBSERVE_NOTE,
        subOp: OBSERVE_ACTION_SHARK_FIN_KO,
        priority: KeeperPriority.URGENT_LIFECYCLE,
        dedupeKey: `0x83:2:${note.seriesPubkey}`,
        targetPubkey: note.seriesPubkey,
        reason: `Shark-Fin 300s EMA spot (${note.liveEmaSpotMicro}) breached KO barrier (${note.barrierKiMicro})`,
        params: {
          seriesId: note.seriesId,
          action: OBSERVE_ACTION_SHARK_FIN_KO,
          liveEmaSpotMicro: note.liveEmaSpotMicro,
          barrierKiMicro: note.barrierKiMicro,
        },
      });
    }
  }

  // =========================================================================
  // 2. MTUVE SAFETY VAULTS (`0x35`, `0x25`)
  // =========================================================================
  const vaultByPubkey = new Map<string, KeeperTrancheVaultSnapshot>();
  const seniorVault = (snapshot.vaults ?? []).find(
    (v) => v.trancheKind === TrancheKind.MusdSenior
  );
  for (const vault of snapshot.vaults ?? []) {
    vaultByPubkey.set(vault.vaultPubkey, vault);

    // 2a. Bad-debt waterfall (`0x25:0`)
    if (vault.pendingBadDebtMicro !== undefined && vault.pendingBadDebtMicro > 0n) {
      emit({
        kind: "WATERFALL_ABSORB_BAD_DEBT",
        opcode: KEEPER_OPCODE_SAFETY_WATERFALL,
        subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT,
        priority: KeeperPriority.CRITICAL_SAFETY,
        dedupeKey: `0x25:0:${vault.badDebtMarketId ?? 0n}:${vault.badDebtClusterId ?? 0n}`,
        targetPubkey: vault.vaultPubkey,
        reason: `Unabsorbed bad debt ${vault.pendingBadDebtMicro} micro-USDC requires 6-step waterfall`,
        params: {
          subOp: WATERFALL_SUBOP_ABSORB_BAD_DEBT,
          marketId: vault.badDebtMarketId ?? 0n,
          clusterId: vault.badDebtClusterId ?? 0n,
          amountMicro: vault.pendingBadDebtMicro,
        },
      });
    }

    // 2b. Yield routing (`0x25:1`)
    if (
      vault.accruedYieldMicro !== undefined &&
      vault.accruedYieldMicro >= opts.minYieldRouteMicro
    ) {
      emit({
        kind: "WATERFALL_ROUTE_YIELD",
        opcode: KEEPER_OPCODE_SAFETY_WATERFALL,
        subOp: WATERFALL_SUBOP_ROUTE_YIELD,
        priority: KeeperPriority.HOUSEKEEPING,
        dedupeKey: `0x25:1:${vault.vaultPubkey}`,
        targetPubkey: vault.vaultPubkey,
        reason: `Accrued protocol yield ${vault.accruedYieldMicro} micro-USDC ready to route`,
        params: {
          subOp: WATERFALL_SUBOP_ROUTE_YIELD,
          amountMicro: vault.accruedYieldMicro,
        },
      });
    }

    // 2c. Senior basis reserve settlement (`0x25:2`)
    if (
      vault.trancheKind === TrancheKind.MusdSenior &&
      vault.pendingSeniorBasisPnlMicro !== undefined &&
      vault.pendingSeniorBasisPnlMicro !== 0n
    ) {
      emit({
        kind: "WATERFALL_SETTLE_SENIOR_BASIS",
        opcode: KEEPER_OPCODE_SAFETY_WATERFALL,
        subOp: WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
        priority:
          vault.pendingSeniorBasisPnlMicro < 0n
            ? KeeperPriority.CRITICAL_SAFETY
            : KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x25:2:${vault.vaultPubkey}`,
        targetPubkey: vault.vaultPubkey,
        reason: `Settle mUSD-Senior basis PnL (${vault.pendingSeniorBasisPnlMicro} micro-USDC) against SITG basis reserve`,
        params: {
          subOp: WATERFALL_SUBOP_SETTLE_SENIOR_BASIS,
          basisPnlMicro: vault.pendingSeniorBasisPnlMicro,
        },
      });
    }

    // 2d. `mUSD-Senior` 72h EMA T-bill switch crank (`0x35:5`, `ticket_id = 2`)
    if (
      vault.trancheKind === TrancheKind.MusdSenior &&
      vault.solBasisEma72hBps !== undefined &&
      Number.isFinite(vault.solBasisEma72hBps) &&
      vault.inTbillFloorMode !== undefined
    ) {
      const observedBasisAprBps = Math.trunc(vault.solBasisEma72hBps);
      const shouldUseTbill = observedBasisAprBps < opts.seniorTbillFloorBps;
      if (shouldUseTbill !== vault.inTbillFloorMode) {
        emit({
          kind: "VAULT_SENIOR_TBILL_SWITCH",
          opcode: KEEPER_OPCODE_MANAGE_TRANCHE,
          subOp: TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
          priority: KeeperPriority.VAULT_SETTLEMENT,
          dedupeKey: `0x35:5:tbill:${vault.vaultPubkey}`,
          targetPubkey: vault.vaultPubkey,
          reason: shouldUseTbill
            ? `72h SOL basis EMA (${observedBasisAprBps} bps) < ${opts.seniorTbillFloorBps} bps T-bill floor -> switch to T-bill mode`
            : `72h SOL basis EMA (${observedBasisAprBps} bps) >= ${opts.seniorTbillFloorBps} bps -> re-enable native SOL basis`,
          params: {
            subOp: TRANCHE_SUBOP_UPDATE_GATE_AND_IV,
            trancheKind: TrancheKind.MusdSenior,
            ticketId: 2,
            observedBasisAprBps,
            minSharesOrAssetsOut: BigInt.asUintN(64, BigInt(observedBasisAprBps)),
            targetTbillMode: shouldUseTbill,
            solBasisEma72hBps: vault.solBasisEma72hBps,
            floorBps: opts.seniorTbillFloorBps,
          },
        });
      }
    }

    // 2e. `mLP` `instant_cancelable_clob_cash_micro` covenant sync crank (`0x35:4`, `ticket_id = 2`)
    if (
      vault.trancheKind === TrancheKind.MLp &&
      vault.liveCancelableClobCashMicro !== undefined
    ) {
      const onChainCash = vault.instantCancelableClobCashMicro;
      const liveCash = vault.liveCancelableClobCashMicro;
      const diff = absDiffBigInt(liveCash, onChainCash);
      const tolMicro = (onChainCash * opts.clobCashSyncToleranceBps) / 10_000n;
      const onChainSafeCap = (liveCash * 8_500n) / 10_000n;
      const effectiveSeniorLoan =
        vault.seniorLoanToMlpMicro > 0n
          ? vault.seniorLoanToMlpMicro
          : (seniorVault?.seniorLoanToMlpMicro ?? 0n);
      const covenantPressure =
        effectiveSeniorLoan > 0n && effectiveSeniorLoan > onChainSafeCap;
      if (diff > 0n && (diff > tolMicro || onChainCash === 0n || covenantPressure)) {
        emit({
          kind: "VAULT_MLP_CLOB_CASH_SYNC",
          opcode: KEEPER_OPCODE_MANAGE_TRANCHE,
          subOp: TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
          priority: covenantPressure
            ? KeeperPriority.CRITICAL_SAFETY
            : KeeperPriority.VAULT_SETTLEMENT,
          dedupeKey: `0x35:4:clob:${vault.vaultPubkey}`,
          targetPubkey: vault.vaultPubkey,
          reason: covenantPressure
            ? `mLP CLOB cash covenant pressure: loan=${effectiveSeniorLoan} > 85% of liveClobCash=${liveCash}`
            : `Sync mLP instant_cancelable_clob_cash_micro (${onChainCash} -> ${liveCash})`,
          params: {
            subOp: TRANCHE_SUBOP_LOCK_OR_RELEASE_CPI,
            trancheKind: TrancheKind.MLp,
            ticketId: 2,
            amountOrShares: liveCash,
            instantCancelableClobCashMicro: liveCash,
            covenantPressure,
          },
        });
      }
    }
  }

  // 2f. Withdraw notice tickets: owner-signed matured settlement (`0x35:2`) & permissionless stale/dust pruning (`0x35:3`)
  for (const ticket of snapshot.withdrawTickets ?? []) {
    if (ticket.status !== TICKET_STATUS_QUEUED) continue;
    const vault = vaultByPubkey.get(ticket.vaultPubkey);
    const vaultEpoch = vault?.shareEpoch ?? ticket.shareEpochAtReq;
    const isStale = ticket.shareEpochAtReq < vaultEpoch;
    const isMatured = nowTsS >= ticket.earliestSettleTsS;
    const isDust = ticket.shares <= DUST_SWEEP_SHARES && isMatured;

    if (isStale || isDust) {
      emit({
        kind: "VAULT_PRUNE_STALE_OR_DUST",
        opcode: KEEPER_OPCODE_MANAGE_TRANCHE,
        subOp: TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
        priority: KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x35:3:${ticket.vaultPubkey}:${ticket.ticketId}`,
        targetPubkey: ticket.ticketPubkey,
        reason: isStale
          ? `Prune stale withdraw ticket #${ticket.ticketId} (ticketEpoch=${ticket.shareEpochAtReq} < vaultEpoch=${vaultEpoch})`
          : `Prune dust withdraw ticket #${ticket.ticketId} (shares=${ticket.shares} <= ${DUST_SWEEP_SHARES})`,
        params: {
          subOp: TRANCHE_SUBOP_PRUNE_STALE_OR_DUST,
          trancheKind: ticket.trancheKind,
          vaultPubkey: ticket.vaultPubkey,
          ticketId: ticket.ticketId,
          shares: ticket.shares,
        },
      });
    } else if (
      isMatured &&
      ticket.shares > DUST_SWEEP_SHARES &&
      opts.keeperPubkey !== undefined &&
      ticket.ownerPubkey === opts.keeperPubkey
    ) {
      emit({
        kind: "VAULT_EXECUTE_WITHDRAW",
        opcode: KEEPER_OPCODE_MANAGE_TRANCHE,
        subOp: TRANCHE_SUBOP_EXECUTE_WITHDRAW,
        priority: KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x35:2:${ticket.vaultPubkey}:${ticket.ticketId}`,
        targetPubkey: ticket.ticketPubkey,
        reason: `Execute matured withdraw ticket #${ticket.ticketId} (nowTsS=${nowTsS} >= ${ticket.earliestSettleTsS})`,
        params: {
          subOp: TRANCHE_SUBOP_EXECUTE_WITHDRAW,
          trancheKind: ticket.trancheKind,
          vaultPubkey: ticket.vaultPubkey,
          ticketId: ticket.ticketId,
          shares: ticket.shares,
        },
      });
    }
  }

  // =========================================================================
  // 3. MARKET RISK LEDGERS (`0x0C:2` Graduation/Day-31 & `0x25:3` JELLY Anomaly)
  // =========================================================================
  for (const ledger of snapshot.riskLedgers ?? []) {
    // 3a. Sybil-Invariant JELLY anomaly cooldown (`aggBadDebt10m > 0.08 * dEff`)
    if (
      !ledger.inAnomalyCooldown &&
      ledger.dEffMicro > 0n &&
      ledger.aggBadDebt10mMicro * 10_000n > ledger.dEffMicro * JELLY_ANOMALY_BAD_DEBT_BPS
    ) {
      const clusterPubkey = ledger.clusterPubkey ?? ledger.ledgerPubkey;
      emit({
        kind: "WATERFALL_JELLY_ANOMALY_COOLDOWN",
        opcode: KEEPER_OPCODE_SAFETY_WATERFALL,
        subOp: WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
        priority: KeeperPriority.CRITICAL_SAFETY,
        dedupeKey: `0x25:3:${ledger.ledgerPubkey}`,
        targetPubkey: clusterPubkey,
        reason: `JELLY Sybil anomaly triggered: aggBadDebt10m=${ledger.aggBadDebt10mMicro} > 8% of dEff=${ledger.dEffMicro}`,
        params: {
          subOp: WATERFALL_SUBOP_UPDATE_CLUSTER_ANOMALY,
          marketId: ledger.marketId,
          clusterId: ledger.clusterId,
          clusterPubkey,
          ledgerPubkey: ledger.ledgerPubkey,
          stressModeFlag: 1,
          aggBadDebt10mMicro: ledger.aggBadDebt10mMicro,
          dEffMicro: ledger.dEffMicro,
        },
      });
    }

    // 3b. Pre-graduation micro-slab 73h ±100 bps checkpoint (`0x47:3` `MICRO_ACTION_CHECKPOINT`)
    //     vs graduated micro-slab `MarketRiskLedger` graduation sync (`0x0C:2`).
    //     On-chain `0x0C:2` rejects pre-grad micro-slabs (`stage2_handlers.rs:1424-1426`).
    if (ledger.isPreGradMicroSlab && ledger.graduationCheckpointDue) {
      emit({
        kind: "RISK_GRADUATION_CHECKPOINT_SYNC",
        opcode: KEEPER_OPCODE_MANAGE_MICRO_SLAB,
        subOp: MICRO_ACTION_CHECKPOINT,
        priority: KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x47:${MICRO_ACTION_CHECKPOINT}:checkpoint:${ledger.marketId}`,
        targetPubkey: ledger.marketPubkey ?? ledger.ledgerPubkey,
        reason: `Pre-graduation micro-slab #${ledger.marketId} 73h ±100 bps depth checkpoint crank due (0x47:3)`,
        params: {
          action: MICRO_ACTION_CHECKPOINT,
          marketId: ledger.marketId,
          clusterId: ledger.clusterId,
          ledgerPubkey: ledger.ledgerPubkey,
          burnedFeesDeltaMicro: ledger.pendingBurnedFeesDeltaMicro ?? 0n,
          activeBondMicro: ledger.gradActiveBondMicro,
        },
      });
    } else if (
      !ledger.isPreGradMicroSlab &&
      (ledger.graduationCheckpointDue || ledger.graduationSyncDue)
    ) {
      emit({
        kind: "RISK_GRADUATION_CHECKPOINT_SYNC",
        opcode: KEEPER_OPCODE_RISK_LEDGER,
        subOp: RISK_SUBOP_SYNC_GRADUATION,
        priority: KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x0C:2:grad:${ledger.ledgerPubkey}`,
        targetPubkey: ledger.ledgerPubkey,
        reason: `Graduated micro-slab #${ledger.marketId} MarketRiskLedger sync due (0x0C:2)`,
        params: {
          subOp: RISK_SUBOP_SYNC_GRADUATION,
          marketId: ledger.marketId,
          clusterId: ledger.clusterId,
          burnedFeesDeltaMicro: ledger.pendingBurnedFeesDeltaMicro ?? 0n,
          activeBondMicro: ledger.gradActiveBondMicro,
        },
      });
    }

    // 3c. Day-31 bond-expiry `0x0C:2` sync (zeroes `grad_active_bond_micro` to block Day-32 rugs)
    if (
      !ledger.isPreGradMicroSlab &&
      ledger.graduatedAtTsS > 0n &&
      ledger.gradActiveBondMicro > 0n &&
      nowTsS >= ledger.graduatedAtTsS + GRAD_BOND_LOCK_S
    ) {
      emit({
        kind: "RISK_DAY31_BOND_EXPIRY_SYNC",
        opcode: KEEPER_OPCODE_RISK_LEDGER,
        subOp: RISK_SUBOP_SYNC_GRADUATION,
        priority: KeeperPriority.VAULT_SETTLEMENT,
        dedupeKey: `0x0C:2:day31:${ledger.ledgerPubkey}`,
        targetPubkey: ledger.ledgerPubkey,
        reason: `Day-31 bond clawback window expired on market #${ledger.marketId} -> drop B_currently_locked to 0`,
        params: {
          subOp: RISK_SUBOP_SYNC_GRADUATION,
          marketId: ledger.marketId,
          clusterId: ledger.clusterId,
          activeBondMicro: 0n,
        },
      });
    }
  }

  // =========================================================================
  // 4. FAIR-GENESIS AUCTIONS (`0x8D`, `0x90`)
  // =========================================================================
  for (const auc of snapshot.genesisAuctions ?? []) {
    const effectiveP2RevealEnd =
      auc.p2RevealEndSlot > auc.p2EndSlot ? auc.p2RevealEndSlot : auc.p2EndSlot;

    // 4a. Permissionless TEE offline timeout slashing (`0x8D:5` when `P1_OPEN && slot > wMaxSlot + 50`)
    if (
      auc.phase === GenesisPhase.P1Open &&
      nowSlot > auc.wMaxSlot + GENESIS_TEE_TIMEOUT_GRACE_SLOTS
    ) {
      emit({
        kind: "GENESIS_TEE_OFFLINE_SLASH",
        opcode: KEEPER_OPCODE_GENESIS_CLEAR,
        subOp: GENESIS_FINALIZE_TEE_OFFLINE_SLASH,
        priority: KeeperPriority.URGENT_LIFECYCLE,
        dedupeKey: `0x8D:5:${auc.auctionPubkey}`,
        targetPubkey: auc.auctionPubkey,
        reason: `TEE offline timeout exceeded (slot=${nowSlot} > wMaxSlot+50=${auc.wMaxSlot + GENESIS_TEE_TIMEOUT_GRACE_SLOTS})`,
        params: {
          auctionId: auc.auctionId,
          finalizeEpoch: GENESIS_FINALIZE_TEE_OFFLINE_SLASH,
        },
      });
      continue;
    }

    // 4b. P1 locked clear batching (`0x8D:0` / `0x8D:1` when `P1_CHALLENGE && slot > challengeEndSlot`)
    if (auc.phase === GenesisPhase.P1Challenge && nowSlot > auc.challengeEndSlot) {
      const allPendingP1 = auc.pendingP1ClearBidSeqs ?? [];
      const pendingSeqs = allPendingP1.slice(0, opts.genesisMaxBatchSize);
      const hasMoreReadyP1Batches = allPendingP1.length > pendingSeqs.length;
      const p1RevealEndSlot =
        auc.p1RevealEndSlot ?? auc.challengeEndSlot + GENESIS_P1_REVEAL_GRACE_SLOTS;
      const revealGraceEnded = nowSlot >= p1RevealEndSlot;
      const finalizeToP2 =
        !auc.p1QuorumMet ||
        (!hasMoreReadyP1Batches &&
          (auc.unrevealedCommittedCount === 0 ||
            pendingSeqs.length >= auc.unrevealedCommittedCount ||
            revealGraceEnded));
      const batchBidSeqs = auc.p1QuorumMet ? pendingSeqs : [];
      if (batchBidSeqs.length === 0 && !finalizeToP2) {
        // Wait for private salt reveals or the 50-slot reveal grace window (`p1RevealEndSlot`)
        // instead of emitting reverting `0x8D:1` transactions (`genesis_handlers.rs:1228-1244`).
        continue;
      }
      const subOp = finalizeToP2 ? GENESIS_FINALIZE_P1_TO_P2 : GENESIS_FINALIZE_PARTIAL;
      emit({
        kind: "GENESIS_P1_LOCKED_CLEAR",
        opcode: KEEPER_OPCODE_GENESIS_CLEAR,
        subOp,
        priority: KeeperPriority.GENESIS_CLEARING,
        dedupeKey: `0x8D:p1:${auc.auctionPubkey}`,
        targetPubkey: auc.auctionPubkey,
        reason: `P1 challenge window elapsed (slot=${nowSlot} > ${auc.challengeEndSlot}); clear batch (${batchBidSeqs.length} bids, finalizeToP2=${finalizeToP2})`,
        params: {
          auctionId: auc.auctionId,
          finalizeEpoch: subOp,
          batchBidSeqs,
          p1RevealEndSlot,
          revealGraceEnded,
        },
      });
      continue;
    }

    // 4c. P2 CCA / TEE Fallback: epoch stepping (`0x8D:3`), P2 revealed settlement (`0x8D:0`),
    // unmet-quorum abort (`0x8D:0xFF`), or settle (`0x8D:2`)
    if (
      auc.phase === GenesisPhase.P2Cca ||
      auc.phase === GenesisPhase.TeeFallbackReveal
    ) {
      if (nowSlot >= auc.p2EndSlot) {
        const canLock =
          auc.unrevealedCommittedCount === 0 || nowSlot >= effectiveP2RevealEnd;
        const p2PendingSettle = auc.p2RevealedPendingSettle ?? 0;
        if (canLock && p2PendingSettle > 0) {
          const batchSeqs = (auc.pendingP2SettleBidSeqs ?? []).slice(0, opts.genesisMaxBatchSize);
          emit({
            kind: "GENESIS_FINALIZE_LOCK_P2_AND_SETTLE_BATCH",
            opcode: KEEPER_OPCODE_GENESIS_CLEAR,
            subOp: GENESIS_FINALIZE_PARTIAL,
            priority: KeeperPriority.GENESIS_CLEARING,
            dedupeKey: `0x8D:0:p2settle:${auc.auctionPubkey}`,
            targetPubkey: auc.auctionPubkey,
            reason: `Lock P2 clearing and settle ${p2PendingSettle} revealed P2 bids before finalizing/aborting (slot=${nowSlot} >= ${auc.p2EndSlot})`,
            params: {
              auctionId: auc.auctionId,
              finalizeEpoch: GENESIS_FINALIZE_PARTIAL,
              p2RevealedPendingSettle: p2PendingSettle,
              batchBidSeqs: batchSeqs,
            },
          });
        } else if (canLock && auc.totalClearedUsdcMicro < auc.organicQuorumMicro) {
          const batchSeqs = (auc.abortRefundBidSeqs ?? []).slice(0, opts.genesisMaxBatchSize);
          emit({
            kind: "GENESIS_ABORT_UNMET_QUORUM",
            opcode: KEEPER_OPCODE_GENESIS_CLEAR,
            subOp: GENESIS_FINALIZE_ABORT_UNMET,
            priority: KeeperPriority.GENESIS_CLEARING,
            dedupeKey: `0x8D:0xFF:${auc.auctionPubkey}`,
            targetPubkey: auc.auctionPubkey,
            reason: `Fair-Genesis quorum unmet (cleared=${auc.totalClearedUsdcMicro} < quorum=${auc.organicQuorumMicro}) -> abort batch`,
            params: {
              auctionId: auc.auctionId,
              finalizeEpoch: GENESIS_FINALIZE_ABORT_UNMET,
              batchBidSeqs: batchSeqs,
            },
          });
        } else if (canLock) {
          emit({
            kind: "GENESIS_P2_SETTLE",
            opcode: KEEPER_OPCODE_GENESIS_CLEAR,
            subOp: GENESIS_FINALIZE_P2_TO_SETTLED,
            priority: KeeperPriority.GENESIS_CLEARING,
            dedupeKey: `0x8D:2:${auc.auctionPubkey}`,
            targetPubkey: auc.auctionPubkey,
            reason: `Fair-Genesis P2 ended (slot=${nowSlot} >= ${auc.p2EndSlot}) with quorum met -> lock & settle`,
            params: {
              auctionId: auc.auctionId,
              finalizeEpoch: GENESIS_FINALIZE_P2_TO_SETTLED,
            },
          });
        }
      } else if (auc.currentP2Epoch < GENESIS_P2_TOTAL_EPOCHS) {
        const p2Start =
          auc.p2EndSlot > GENESIS_P2_TOTAL_SLOTS
            ? auc.p2EndSlot - GENESIS_P2_TOTAL_SLOTS
            : 0n;
        const epCloseRaw =
          p2Start + BigInt(auc.currentP2Epoch + 1) * GENESIS_P2_SLOTS_PER_EPOCH;
        const epClose = epCloseRaw < auc.p2EndSlot ? epCloseRaw : auc.p2EndSlot;
        if (nowSlot >= epClose) {
          emit({
            kind: "GENESIS_P2_EPOCH_STEP",
            opcode: KEEPER_OPCODE_GENESIS_CLEAR,
            subOp: GENESIS_FINALIZE_STEP_P2_EPOCH,
            priority: KeeperPriority.GENESIS_CLEARING,
            dedupeKey: `0x8D:3:${auc.auctionPubkey}:${auc.currentP2Epoch}`,
            targetPubkey: auc.auctionPubkey,
            reason: `Advance Fair-Genesis P2 CCA epoch ${auc.currentP2Epoch} -> ${auc.currentP2Epoch + 1} (slot=${nowSlot} >= ${epClose})`,
            params: {
              auctionId: auc.auctionId,
              finalizeEpoch: GENESIS_FINALIZE_STEP_P2_EPOCH,
              currentP2Epoch: auc.currentP2Epoch,
            },
          });
        }
      }
      continue;
    }

    // 4d. Unrevealed bid disposal (`0x8D:0xFE` when `SETTLED && slot > p2RevealEndSlot`)
    if (
      auc.phase === GenesisPhase.Settled &&
      nowSlot > effectiveP2RevealEnd &&
      (auc.unrevealedSettledBidSeqs?.length ?? 0) > 0
    ) {
      const batchSeqs = (auc.unrevealedSettledBidSeqs ?? []).slice(0, opts.genesisMaxBatchSize);
      emit({
        kind: "GENESIS_DISPOSE_UNREVEALED",
        opcode: KEEPER_OPCODE_GENESIS_CLEAR,
        subOp: GENESIS_FINALIZE_DISPOSE_UNREVEALED,
        priority: KeeperPriority.HOUSEKEEPING,
        dedupeKey: `0x8D:0xFE:${auc.auctionPubkey}`,
        targetPubkey: auc.auctionPubkey,
        reason: `Dispose ${batchSeqs.length} unrevealed settled bids (slot=${nowSlot} > p2RevealEndSlot=${effectiveP2RevealEnd})`,
        params: {
          auctionId: auc.auctionId,
          finalizeEpoch: GENESIS_FINALIZE_DISPOSE_UNREVEALED,
          batchBidSeqs: batchSeqs,
        },
      });
      continue;
    }

    // 4e. Aborted auction: refund remaining bids (`0x8D:0xFF`) or permissionless POL sweep (`0x90`)
    if (auc.phase === GenesisPhase.Aborted) {
      if ((auc.abortRefundBidSeqs?.length ?? 0) > 0 && auc.totalEscrowedUsdcMicro > 0n) {
        const batchSeqs = (auc.abortRefundBidSeqs ?? []).slice(0, opts.genesisMaxBatchSize);
        emit({
          kind: "GENESIS_ABORT_UNMET_QUORUM",
          opcode: KEEPER_OPCODE_GENESIS_CLEAR,
          subOp: GENESIS_FINALIZE_ABORT_UNMET,
          priority: KeeperPriority.GENESIS_CLEARING,
          dedupeKey: `0x8D:0xFF:${auc.auctionPubkey}`,
          targetPubkey: auc.auctionPubkey,
          reason: `Refund ${batchSeqs.length} remaining escrowed bids on aborted auction #${auc.auctionId}`,
          params: {
            auctionId: auc.auctionId,
            finalizeEpoch: GENESIS_FINALIZE_ABORT_UNMET,
            batchBidSeqs: batchSeqs,
          },
        });
      } else if (
        auc.allocatedSupplyLots === 0n &&
        auc.totalEscrowedUsdcMicro === 0n &&
        auc.polUsdcMicro > 0n
      ) {
        emit({
          kind: "GENESIS_SWEEP_ABORTED_POL",
          opcode: KEEPER_OPCODE_GENESIS_CLAIM_BOND,
          subOp: 0,
          priority: KeeperPriority.HOUSEKEEPING,
          dedupeKey: `0x90:pol:${auc.auctionPubkey}`,
          targetPubkey: auc.auctionPubkey,
          reason: `Permissionless sweep of ${auc.polUsdcMicro} micro-USDC aborted POL to insurance vault`,
          params: {
            auctionId: auc.auctionId,
            polUsdcMicro: auc.polUsdcMicro,
          },
        });
      }
    }
  }

  // Deterministic priority sort: (priority ASC, dedupeKey ASC)
  const actions = Array.from(deduped.values()).sort(
    (a, b) => a.priority - b.priority || (a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0)
  );

  const countsByOpcode: Record<string, number> = {};
  for (const act of actions) {
    const hex = `0x${act.opcode.toString(16).toUpperCase().padStart(2, "0")}`;
    countsByOpcode[hex] = (countsByOpcode[hex] ?? 0) + 1;
  }

  return {
    nowTsS,
    nowSlot,
    actions,
    countsByOpcode,
  };
}

/**
 * Stateful keeper crank scheduler wrapping `planKeeperActions` with per-`dedupeKey`
 * dispatch cooldowns so live bots never spam duplicate transactions on consecutive ticks.
 */
export class KeeperCrankScheduler {
  private readonly options: KeeperPlannerOptions;
  private readonly minRedispatchMs: number;
  private readonly lastDispatchedAtMs = new Map<string, number>();

  constructor(options?: Partial<KeeperPlannerOptions>, minRedispatchMs = 5_000) {
    this.options = {
      ...DEFAULT_KEEPER_PLANNER_OPTIONS,
      ...(options ?? {}),
    };
    this.minRedispatchMs = Math.max(0, minRedispatchMs);
  }

  public getOptions(): KeeperPlannerOptions {
    return { ...this.options };
  }

  /**
   * Plan all eligible actions and filter out any `dedupeKey` dispatched within `minRedispatchMs`.
   */
  public planDueActions(
    snapshot: KeeperWorldSnapshot,
    nowTsS: number | bigint,
    nowSlot: number | bigint,
    wallNowMs = Date.now()
  ): KeeperCrankPlan {
    const fullPlan = planKeeperActions(snapshot, nowTsS, nowSlot, this.options);
    if (this.minRedispatchMs === 0) {
      return fullPlan;
    }
    const actions = fullPlan.actions.filter((act) => {
      const prev = this.lastDispatchedAtMs.get(act.dedupeKey);
      return prev === undefined || wallNowMs - prev >= this.minRedispatchMs;
    });
    const countsByOpcode: Record<string, number> = {};
    for (const act of actions) {
      const hex = `0x${act.opcode.toString(16).toUpperCase().padStart(2, "0")}`;
      countsByOpcode[hex] = (countsByOpcode[hex] ?? 0) + 1;
    }
    return {
      nowTsS: fullPlan.nowTsS,
      nowSlot: fullPlan.nowSlot,
      actions,
      countsByOpcode,
    };
  }

  public markDispatched(dedupeKey: string, wallNowMs = Date.now()): void {
    this.lastDispatchedAtMs.set(dedupeKey, wallNowMs);
  }

  public clearCooldown(dedupeKey?: string): void {
    if (dedupeKey === undefined) {
      this.lastDispatchedAtMs.clear();
    } else {
      this.lastDispatchedAtMs.delete(dedupeKey);
    }
  }
}
