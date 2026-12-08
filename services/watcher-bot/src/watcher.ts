/**
 * MERIDIAN v2 — Autonomous Watcher & Liveness Bot (`MeridianWatcherBot`).
 *
 * Orchestrates continuous scanning across `meridian-structured` & `meridian-clearing`:
 * 1. Exact Sum-Tree Augmented Merkle & histogram fraud auditing (`0x8C`, modes `0..=3`)
 * 2. Fair-Genesis offline TEE timeout slashing (`0x8D:5`), MTU-safe fallback reveal
 *    batching (`0x8D`, `<= 16` No-ALT / `<= 40` ALT under `1,232 B`), & aborted POL sweep (`0x90`)
 * 3. MTUVE post-wipe stale-ticket pruning (`0x35:3`) & 3-seed epoch mint rotation (`0x35:6`)
 * 4. DCR fast-track finalization (`0x23`), emergency void timeout (`0x47:7`), &
 *    Structured Note observation / maturity settlement (`0x83:0/2/3/4`)
 *
 * Strictly typed (zero `any`), supports Mainnet & Devnet (`devnet-ids`), dry-run mode,
 * pluggable snapshot/sender hooks, structured telemetry, and clean `start()` / `stop()` lifecycle.
 */

import {
  Connection,
  PublicKey,
  type Commitment,
  type TransactionInstruction,
} from "@solana/web3.js";
import {
  DISC_FAIR_GENESIS_AUCTION,
  DISC_GENESIS_BID_RECEIPT,
  DISC_MARKET_STATE,
  DISC_STRUCTURED_NOTE_SERIES,
  DISC_TRANCHE_VAULT,
  DISC_WITHDRAW_TICKET,
  FAIR_GENESIS_AUCTION_SIZE,
  GENESIS_BID_RECEIPT_SIZE,
  MARKET_STATE_SIZE,
  PYTH_LAZER_STORAGE_ID,
  STRUCTURED_NOTE_SERIES_SIZE,
  TRANCHE_VAULT_SIZE,
  WITHDRAW_TICKET_SIZE,
  bytesToBase58,
  decodeFairGenesisAuction,
  decodeGenesisBidReceipt,
  decodeGlobalConfig,
  decodeMarketState,
  decodeStructuredNoteSeries,
  decodeTrancheVaultState,
  decodeWithdrawNoticeTicket,
  deriveAssociatedTokenAddress,
  deriveGlobalConfigPda,
  u64LeBytes,
  type FairGenesisAuctionData,
  type GlobalConfigAccount,
  type MarketStateAccount,
  type StructuredNoteSeriesData,
  type TrancheVaultStateData,
} from "@meridian/sdk";
import {
  auditFairGenesisSettlement,
  type DetectedTeeFraud,
  type GenesisAuditResult,
  type KnownBidReveal,
  type ObservedBidReceipt,
  type SumTreeLeafEntry,
} from "./sum_tree_auditor.js";
import {
  buildFallbackRevealBatches,
  evaluateAbortedPolSweep,
  evaluateMarketDcrLiveness,
  evaluateMtuveEpochLiveness,
  evaluateOfflineTeeTimeout,
  evaluateStructuredNoteLiveness,
  resolveWatcherProgramIds,
  type AbortedPolSweepPlan,
  type DcrLivenessPlan,
  type EpochMintRotationPlan,
  type FallbackRevealCandidate,
  type FallbackRevealTxPlan,
  type MeridianNetwork,
  type MtuveLivenessReport,
  type ObservedWithdrawTicket,
  type OfflineTeeTimeoutPlan,
  type StaleTicketPrunePlan,
  type StructuredNoteLivenessPlan,
} from "./liveness_monitor.js";

// ============================================================================
// PUBLIC INTERFACES & TELEMETRY TYPES
// ============================================================================

export const DEFAULT_MAINNET_RPC_URL = "https://api.mainnet-beta.solana.com";
export const DEFAULT_DEVNET_RPC_URL = "https://api.devnet.solana.com";
export const DEFAULT_POLL_INTERVAL_MS = 2_000;
/** Default slot TTL (~60s at 400ms/slot) before a dispatched tx key expires for automatic retry. */
export const DEFAULT_DISPATCH_TTL_SLOTS = 150n;

export interface ObservedGenesisAuctionSnapshot {
  readonly address: PublicKey;
  readonly auction: FairGenesisAuctionData;
  readonly observedBids: readonly ObservedBidReceipt[];
  readonly teePublishedLeaves?: readonly SumTreeLeafEntry[];
  readonly postedBelowFloorMicro?: bigint;
  /** Optional map of `bidSeq -> bidderUsdcAta` for fallback reveal batching. */
  readonly bidderUsdcAtas?: ReadonlyMap<number, PublicKey>;
}

export interface ObservedTrancheVaultSnapshot {
  readonly address: PublicKey;
  readonly vault: TrancheVaultStateData;
  readonly tickets: readonly ObservedWithdrawTicket[];
}

export interface ObservedMarketSnapshot {
  readonly address: PublicKey;
  readonly market: MarketStateAccount;
  readonly proposerMarginOrUsdc?: PublicKey;
  readonly challengerMargin?: PublicKey;
  readonly proposerUsdcAta?: PublicKey;
  readonly challengerUsdcAta?: PublicKey;
  readonly simplexAnchorMarketPda?: PublicKey;
}

export interface ObservedStructuredNoteSnapshot {
  readonly address: PublicKey;
  readonly series: StructuredNoteSeriesData;
  readonly observedSpotMicro?: bigint;
  readonly lazerEd25519Ix?: number;
}

export interface WatcherChainSnapshot {
  readonly currentSlot: bigint;
  readonly nowTsS: bigint;
  readonly globalConfig?: GlobalConfigAccount;
  readonly genesisAuctions: readonly ObservedGenesisAuctionSnapshot[];
  readonly trancheVaults: readonly ObservedTrancheVaultSnapshot[];
  readonly markets: readonly ObservedMarketSnapshot[];
  readonly structuredNotes: readonly ObservedStructuredNoteSnapshot[];
}

export type WatcherActionKind =
  | "GENESIS_TEE_CHALLENGE"
  | "GENESIS_TEE_OFFLINE_TIMEOUT"
  | "GENESIS_FALLBACK_REVEAL_BATCH"
  | "GENESIS_ABORTED_POL_SWEEP"
  | "MTUVE_PRUNE_STALE_TICKET"
  | "MTUVE_ROTATE_EPOCH_MINT"
  | "DCR_FINALIZE_FAST_TRACK"
  | "DCR_EMERGENCY_VOID_TIMEOUT"
  | "NOTE_OBSERVE_AUTOCALL_OR_RANGE"
  | "NOTE_OBSERVE_SHARK_FIN_KO"
  | "NOTE_CLN_EMERGENCY_VOID"
  | "NOTE_SETTLE_MATURITY";

export interface WatcherActionSubmission {
  readonly idempotencyKey: string;
  readonly kind: WatcherActionKind;
  readonly label: string;
  readonly instructions: readonly TransactionInstruction[];
  readonly estimatedBountyMicro: bigint;
  readonly requiresAdminSigner: boolean;
  readonly requiresLazerEd25519Precompile: boolean;
  readonly useAlt?: boolean;
  readonly auctionId?: bigint;
}

export interface WatcherTxSendResult {
  readonly signature: string;
  readonly submitted: boolean;
}

export interface WatcherSnapshotProvider {
  fetchSnapshot(): Promise<WatcherChainSnapshot>;
}

export interface WatcherTxSender {
  send(submission: WatcherActionSubmission): Promise<WatcherTxSendResult>;
}

export interface WatcherLogger {
  info(event: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(event: string, fields?: Readonly<Record<string, unknown>>): void;
  error(event: string, fields?: Readonly<Record<string, unknown>>): void;
}

export interface WatcherTelemetry {
  readonly challengesFired: number;
  readonly bountiesEstimatedMicro: bigint;
  readonly staleTicketsPruned: number;
  readonly epochRotationsReady: number;
  readonly fallbackBatchesSubmitted: number;
  readonly polSweepsFired: number;
  readonly lastScanSlot: bigint;
  readonly offlineTimeoutsFired: number;
  readonly dcrActionsFired: number;
  readonly noteObservationsFired: number;
  readonly scansCompleted: number;
  readonly errorsEncountered: number;
  readonly lastScanTsMs: number;
}

export interface WatcherScanReport {
  readonly scanSlot: bigint;
  readonly nowTsS: bigint;
  readonly dryRun: boolean;
  readonly genesisAudits: readonly GenesisAuditResult[];
  readonly teeChallenges: readonly DetectedTeeFraud[];
  readonly offlineTimeouts: readonly OfflineTeeTimeoutPlan[];
  readonly fallbackBatches: readonly FallbackRevealTxPlan[];
  readonly polSweeps: readonly AbortedPolSweepPlan[];
  readonly mtuveReports: readonly MtuveLivenessReport[];
  readonly staleTicketPrunes: readonly StaleTicketPrunePlan[];
  readonly epochRotations: readonly EpochMintRotationPlan[];
  readonly dcrPlans: readonly DcrLivenessPlan[];
  readonly notePlans: readonly StructuredNoteLivenessPlan[];
  readonly submissions: readonly WatcherActionSubmission[];
  readonly signatures: readonly string[];
  readonly telemetry: WatcherTelemetry;
}

export interface MeridianWatcherConfig {
  readonly network?: MeridianNetwork;
  readonly rpcUrl?: string;
  readonly commitment?: Commitment;
  readonly clearingProgramId?: PublicKey | string;
  readonly structuredProgramId?: PublicKey | string;
  readonly pollIntervalMs?: number;
  /** Slot TTL before an idempotency key expires so dropped/expired txs retry automatically (default `150n`). */
  readonly dispatchTtlSlots?: bigint;
  readonly dryRun?: boolean;
  readonly useAlt?: boolean;
  readonly caller: PublicKey | string;
  readonly callerUsdcAta: PublicKey | string;
  readonly adminAuthority?: PublicKey | string;
  readonly globalConfig?: PublicKey | string;
  readonly insuranceVault?: PublicKey | string;
  readonly lazerStorage?: PublicKey | string;
  /** When `true`, submits admin-only actions like `0x35:6` via `txSender` (default `false`). */
  readonly autoSubmitAdminActions?: boolean;
  readonly snapshotProvider?: WatcherSnapshotProvider;
  readonly txSender?: WatcherTxSender;
  readonly logger?: WatcherLogger;
}

export interface RpcSnapshotProviderOptions {
  readonly rpcUrl: string;
  readonly commitment?: Commitment;
  readonly clearingProgramId: PublicKey;
  readonly structuredProgramId: PublicKey;
  readonly globalConfig?: PublicKey;
  readonly getTeePublishedLeaves?: (
    auctionId: bigint,
    auctionPda: PublicKey
  ) => Promise<readonly SumTreeLeafEntry[] | undefined>;
  readonly getKnownBidReveals?: (
    auctionId: bigint,
    auctionPda: PublicKey
  ) => Promise<ReadonlyMap<number, KnownBidReveal> | undefined>;
  readonly getObservedSpotMicro?: (feedId: number) => Promise<bigint | undefined>;
}

// ============================================================================
// DEFAULT LOGGER & LIVE RPC SNAPSHOT PROVIDER
// ============================================================================

const DEFAULT_LOGGER: WatcherLogger = {
  info(event, fields) {
    console.log(
      JSON.stringify({
        level: "info",
        ts: new Date().toISOString(),
        event,
        ...serializeTelemetryFields(fields),
      })
    );
  },
  warn(event, fields) {
    console.warn(
      JSON.stringify({
        level: "warn",
        ts: new Date().toISOString(),
        event,
        ...serializeTelemetryFields(fields),
      })
    );
  },
  error(event, fields) {
    console.error(
      JSON.stringify({
        level: "error",
        ts: new Date().toISOString(),
        event,
        ...serializeTelemetryFields(fields),
      })
    );
  },
};

function serializeTelemetryFields(
  fields?: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  if (!fields) return {};
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(fields)) {
    out[key] = typeof val === "bigint" ? val.toString() : val;
  }
  return out;
}

function toPubkey(input: PublicKey | string): PublicKey {
  return typeof input === "string" ? new PublicKey(input) : input;
}

function discBase58(disc: bigint): string {
  return bytesToBase58(u64LeBytes(disc));
}

/**
 * Live Solana JSON-RPC snapshot provider fetching MERIDIAN v2 zero-copy accounts
 * filtered by locked byte sizes & 8-byte ASCII discriminators (`memcmp @ 0`).
 */
export function createRpcWatcherSnapshotProvider(
  options: RpcSnapshotProviderOptions
): WatcherSnapshotProvider {
  const connection = new Connection(options.rpcUrl, options.commitment ?? "confirmed");
  const globalConfigPda =
    options.globalConfig ?? deriveGlobalConfigPda(options.clearingProgramId).address;

  return {
    async fetchSnapshot(): Promise<WatcherChainSnapshot> {
      const slotNum = await connection.getSlot(options.commitment ?? "confirmed");
      const currentSlot = BigInt(slotNum);
      const blockTime = await connection.getBlockTime(slotNum).catch(() => null);
      const nowTsS =
        blockTime !== null ? BigInt(blockTime) : BigInt(Math.floor(Date.now() / 1_000));

      const [
        globalInfo,
        auctionAccts,
        bidReceiptAccts,
        trancheAccts,
        ticketAccts,
        marketAccts,
        noteAccts,
      ] = await Promise.all([
        connection.getAccountInfo(globalConfigPda, options.commitment ?? "confirmed"),
        connection.getProgramAccounts(options.structuredProgramId, {
          filters: [
            { dataSize: FAIR_GENESIS_AUCTION_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_FAIR_GENESIS_AUCTION) } },
          ],
        }),
        connection.getProgramAccounts(options.structuredProgramId, {
          filters: [
            { dataSize: GENESIS_BID_RECEIPT_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_GENESIS_BID_RECEIPT) } },
          ],
        }),
        connection.getProgramAccounts(options.clearingProgramId, {
          filters: [
            { dataSize: TRANCHE_VAULT_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_TRANCHE_VAULT) } },
          ],
        }),
        connection.getProgramAccounts(options.clearingProgramId, {
          filters: [
            { dataSize: WITHDRAW_TICKET_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_WITHDRAW_TICKET) } },
          ],
        }),
        connection.getProgramAccounts(options.clearingProgramId, {
          filters: [
            { dataSize: MARKET_STATE_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_MARKET_STATE) } },
          ],
        }),
        connection.getProgramAccounts(options.structuredProgramId, {
          filters: [
            { dataSize: STRUCTURED_NOTE_SERIES_SIZE },
            { memcmp: { offset: 0, bytes: discBase58(DISC_STRUCTURED_NOTE_SERIES) } },
          ],
        }),
      ]);

      const globalConfig =
        globalInfo && globalInfo.data.byteLength >= 512
          ? decodeGlobalConfig(
              new Uint8Array(
                globalInfo.data.buffer,
                globalInfo.data.byteOffset,
                globalInfo.data.byteLength
              )
            )
          : undefined;
      const usdcMintPk = globalConfig ? new PublicKey(globalConfig.usdcMint) : undefined;

      // Index decoded GenesisBidReceipts by auctionId
      const bidsByAuction = new Map<bigint, ObservedBidReceipt[]>();
      const bidderAtasByAuction = new Map<bigint, Map<number, PublicKey>>();
      for (const acc of bidReceiptAccts) {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const receipt = decodeGenesisBidReceipt(bytes);
        const list = bidsByAuction.get(receipt.auctionId) ?? [];
        list.push({ address: acc.pubkey, receipt });
        bidsByAuction.set(receipt.auctionId, list);
        if (usdcMintPk) {
          const ataMap = bidderAtasByAuction.get(receipt.auctionId) ?? new Map<number, PublicKey>();
          ataMap.set(
            receipt.bidSeq,
            deriveAssociatedTokenAddress(receipt.bidderBytes, usdcMintPk).address
          );
          bidderAtasByAuction.set(receipt.auctionId, ataMap);
        }
      }

      const genesisAuctions: ObservedGenesisAuctionSnapshot[] = [];
      for (const acc of auctionAccts) {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const auction = decodeFairGenesisAuction(bytes);
        const rawBids = bidsByAuction.get(auction.auctionId) ?? [];
        const reveals = options.getKnownBidReveals
          ? await options.getKnownBidReveals(auction.auctionId, acc.pubkey)
          : undefined;
        const observedBids: ObservedBidReceipt[] = rawBids.map((b) => ({
          address: b.address,
          receipt: b.receipt,
          reveal: reveals?.get(b.receipt.bidSeq),
        }));
        const teePublishedLeaves = options.getTeePublishedLeaves
          ? await options.getTeePublishedLeaves(auction.auctionId, acc.pubkey)
          : undefined;
        genesisAuctions.push({
          address: acc.pubkey,
          auction,
          observedBids,
          teePublishedLeaves,
          bidderUsdcAtas: bidderAtasByAuction.get(auction.auctionId),
        });
      }

      // Index WithdrawNoticeTickets by trancheVault pubkey
      const ticketsByVault = new Map<string, ObservedWithdrawTicket[]>();
      for (const acc of ticketAccts) {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const ticket = decodeWithdrawNoticeTicket(bytes);
        const key = ticket.trancheVault;
        const list = ticketsByVault.get(key) ?? [];
        list.push({
          address: acc.pubkey,
          ownerUsdcAta: usdcMintPk
            ? deriveAssociatedTokenAddress(ticket.ownerBytes, usdcMintPk).address
            : undefined,
          ticket,
        });
        ticketsByVault.set(key, list);
      }

      const trancheVaults: ObservedTrancheVaultSnapshot[] = trancheAccts.map((acc) => {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const vault = decodeTrancheVaultState(bytes);
        return {
          address: acc.pubkey,
          vault,
          tickets: ticketsByVault.get(acc.pubkey.toBase58()) ?? [],
        };
      });

      const markets: ObservedMarketSnapshot[] = marketAccts.map((acc) => {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const market = decodeMarketState(bytes);
        return {
          address: acc.pubkey,
          market,
        };
      });

      const structuredNotes: ObservedStructuredNoteSnapshot[] = [];
      for (const acc of noteAccts) {
        const bytes = new Uint8Array(
          acc.account.data.buffer,
          acc.account.data.byteOffset,
          acc.account.data.byteLength
        );
        const series = decodeStructuredNoteSeries(bytes);
        const observedSpotMicro = options.getObservedSpotMicro
          ? await options.getObservedSpotMicro(series.pythLazerFeedId)
          : undefined;
        structuredNotes.push({
          address: acc.pubkey,
          series,
          observedSpotMicro,
        });
      }

      return {
        currentSlot,
        nowTsS,
        globalConfig,
        genesisAuctions,
        trancheVaults,
        markets,
        structuredNotes,
      };
    },
  };
}

// ============================================================================
// MERIDIAN WATCHER BOT
// ============================================================================

export class MeridianWatcherBot {
  readonly network: MeridianNetwork;
  readonly rpcUrl: string;
  readonly clearingProgramId: PublicKey;
  readonly structuredProgramId: PublicKey;
  readonly globalConfigPda: PublicKey;
  readonly caller: PublicKey;
  readonly callerUsdcAta: PublicKey;
  readonly adminAuthority?: PublicKey;
  readonly insuranceVaultOverride?: PublicKey;
  readonly lazerStorageOverride?: PublicKey;
  readonly pollIntervalMs: number;
  readonly dispatchTtlSlots: bigint;
  readonly dryRun: boolean;
  readonly useAlt: boolean;
  readonly autoSubmitAdminActions: boolean;

  private readonly snapshotProvider: WatcherSnapshotProvider;
  private readonly txSender?: WatcherTxSender;
  private readonly logger: WatcherLogger;

  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private scanning = false;
  private readonly dispatchedKeys = new Map<string, bigint>();

  private telemetryState: {
    challengesFired: number;
    bountiesEstimatedMicro: bigint;
    staleTicketsPruned: number;
    epochRotationsReady: number;
    fallbackBatchesSubmitted: number;
    polSweepsFired: number;
    lastScanSlot: bigint;
    offlineTimeoutsFired: number;
    dcrActionsFired: number;
    noteObservationsFired: number;
    scansCompleted: number;
    errorsEncountered: number;
    lastScanTsMs: number;
  } = {
    challengesFired: 0,
    bountiesEstimatedMicro: 0n,
    staleTicketsPruned: 0,
    epochRotationsReady: 0,
    fallbackBatchesSubmitted: 0,
    polSweepsFired: 0,
    lastScanSlot: 0n,
    offlineTimeoutsFired: 0,
    dcrActionsFired: 0,
    noteObservationsFired: 0,
    scansCompleted: 0,
    errorsEncountered: 0,
    lastScanTsMs: 0,
  };

  constructor(config: MeridianWatcherConfig) {
    const network: MeridianNetwork = config.network ?? "mainnet";
    const resolved = resolveWatcherProgramIds(network, {
      clearingProgramId: config.clearingProgramId,
      structuredProgramId: config.structuredProgramId,
    });

    this.network = resolved.network;
    this.clearingProgramId = resolved.clearingProgramId;
    this.structuredProgramId = resolved.structuredProgramId;
    this.rpcUrl =
      config.rpcUrl ??
      (network === "devnet" ? DEFAULT_DEVNET_RPC_URL : DEFAULT_MAINNET_RPC_URL);
    this.globalConfigPda = config.globalConfig
      ? toPubkey(config.globalConfig)
      : deriveGlobalConfigPda(this.clearingProgramId).address;
    this.caller = toPubkey(config.caller);
    this.callerUsdcAta = toPubkey(config.callerUsdcAta);
    this.adminAuthority = config.adminAuthority ? toPubkey(config.adminAuthority) : undefined;
    this.insuranceVaultOverride = config.insuranceVault
      ? toPubkey(config.insuranceVault)
      : undefined;
    this.lazerStorageOverride = config.lazerStorage ? toPubkey(config.lazerStorage) : undefined;
    this.pollIntervalMs = Math.max(100, config.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.dispatchTtlSlots =
      config.dispatchTtlSlots !== undefined && config.dispatchTtlSlots > 0n
        ? config.dispatchTtlSlots
        : DEFAULT_DISPATCH_TTL_SLOTS;
    this.dryRun = config.dryRun ?? true;
    this.useAlt = config.useAlt ?? false;
    this.autoSubmitAdminActions = config.autoSubmitAdminActions ?? false;
    this.logger = config.logger ?? DEFAULT_LOGGER;
    this.txSender = config.txSender;
    this.snapshotProvider =
      config.snapshotProvider ??
      createRpcWatcherSnapshotProvider({
        rpcUrl: this.rpcUrl,
        commitment: config.commitment,
        clearingProgramId: this.clearingProgramId,
        structuredProgramId: this.structuredProgramId,
        globalConfig: this.globalConfigPda,
      });
  }

  isRunning(): boolean {
    return this.running;
  }

  getTelemetry(): WatcherTelemetry {
    return { ...this.telemetryState };
  }

  clearDispatchCache(): void {
    this.dispatchedKeys.clear();
  }

  private pruneExpiredDispatches(currentSlot: bigint): void {
    for (const [key, dispatchedAtSlot] of this.dispatchedKeys) {
      if (
        currentSlot >= dispatchedAtSlot &&
        currentSlot - dispatchedAtSlot >= this.dispatchTtlSlots
      ) {
        this.dispatchedKeys.delete(key);
      }
    }
  }

  private hasActiveDispatch(key: string, currentSlot: bigint): boolean {
    const dispatchedAtSlot = this.dispatchedKeys.get(key);
    if (dispatchedAtSlot === undefined) {
      return false;
    }
    if (
      currentSlot >= dispatchedAtSlot &&
      currentSlot - dispatchedAtSlot >= this.dispatchTtlSlots
    ) {
      this.dispatchedKeys.delete(key);
      return false;
    }
    return true;
  }

  private markDispatched(key: string, currentSlot: bigint): void {
    this.dispatchedKeys.set(key, currentSlot);
  }

  /** Start the polling loop cleanly (idempotent if already running). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.logger.info("watcher.start", {
      network: this.network,
      rpcUrl: this.rpcUrl,
      clearingProgramId: this.clearingProgramId.toBase58(),
      structuredProgramId: this.structuredProgramId.toBase58(),
      pollIntervalMs: this.pollIntervalMs,
      dryRun: this.dryRun,
      useAlt: this.useAlt,
    });

    void this.runTickSafe();
    this.timer = setInterval(() => {
      void this.runTickSafe();
    }, this.pollIntervalMs);
  }

  /** Stop the polling loop cleanly (idempotent). */
  stop(): void {
    if (!this.running && this.timer === null) return;
    this.running = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.logger.info("watcher.stop", {
      telemetry: this.getTelemetry(),
    });
  }

  private async runTickSafe(): Promise<void> {
    if (this.scanning || !this.running) return;
    this.scanning = true;
    try {
      await this.scanOnce();
    } catch (err) {
      this.telemetryState.errorsEncountered += 1;
      this.logger.error("watcher.scan_error", {
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      this.scanning = false;
    }
  }

  /**
   * Execute a single deterministic audit & liveness pass over the current chain snapshot.
   */
  async scanOnce(): Promise<WatcherScanReport> {
    const snapshot = await this.snapshotProvider.fetchSnapshot();
    const { currentSlot, nowTsS, globalConfig } = snapshot;

    const insuranceVault =
      this.insuranceVaultOverride ??
      (globalConfig ? new PublicKey(globalConfig.insuranceVault) : undefined);
    const lazerStorage =
      this.lazerStorageOverride ??
      (globalConfig ? new PublicKey(globalConfig.pythLazerStorage) : PYTH_LAZER_STORAGE_ID);

    const genesisAudits: GenesisAuditResult[] = [];
    const teeChallenges: DetectedTeeFraud[] = [];
    const offlineTimeouts: OfflineTeeTimeoutPlan[] = [];
    const fallbackBatches: FallbackRevealTxPlan[] = [];
    const polSweeps: AbortedPolSweepPlan[] = [];
    const mtuveReports: MtuveLivenessReport[] = [];
    const staleTicketPrunes: StaleTicketPrunePlan[] = [];
    const epochRotations: EpochMintRotationPlan[] = [];
    const dcrPlans: DcrLivenessPlan[] = [];
    const notePlans: StructuredNoteLivenessPlan[] = [];
    const submissions: WatcherActionSubmission[] = [];

    // -----------------------------------------------------------------------
    // 1. FAIR-GENESIS AUDIT (`0x8C`) & LIVENESS (`0x8D:5`, `0x8D`, `0x90`)
    // -----------------------------------------------------------------------
    for (const item of snapshot.genesisAuctions) {
      const audit = auditFairGenesisSettlement({
        auctionPda: item.address,
        auction: item.auction,
        observedBids: item.observedBids,
        teePublishedLeaves: item.teePublishedLeaves,
        currentSlot,
        challenger: this.caller,
        challengerUsdcAta: this.callerUsdcAta,
        structuredProgramId: this.structuredProgramId,
        postedBelowFloorMicro: item.postedBelowFloorMicro,
      });
      genesisAudits.push(audit);

      if (audit.bestChallenge) {
        const ch = audit.bestChallenge;
        teeChallenges.push(ch);
        submissions.push({
          idempotencyKey: `0x8C:${item.auction.auctionId}:${ch.mode}:${ch.leafIndex}`,
          kind: "GENESIS_TEE_CHALLENGE",
          label: `0x8C ChallengeTeeSettlement auction=${item.auction.auctionId} mode=${ch.mode} code=${ch.code}`,
          instructions: [ch.instruction],
          estimatedBountyMicro: ch.estimatedBountyMicro,
          requiresAdminSigner: false,
          requiresLazerEd25519Precompile: false,
        });
      }

      const timeoutPlan = evaluateOfflineTeeTimeout({
        auctionPda: item.address,
        auction: item.auction,
        currentSlot,
        caller: this.caller,
        callerUsdcAta: this.callerUsdcAta,
        structuredProgramId: this.structuredProgramId,
      });
      if (timeoutPlan) {
        offlineTimeouts.push(timeoutPlan);
        submissions.push({
          idempotencyKey: `0x8D:5:${item.auction.auctionId}`,
          kind: "GENESIS_TEE_OFFLINE_TIMEOUT",
          label: `0x8D:5 OfflineTeeTimeout auction=${item.auction.auctionId}`,
          instructions: [timeoutPlan.instruction],
          estimatedBountyMicro: timeoutPlan.estimatedBountyMicro,
          requiresAdminSigner: false,
          requiresLazerEd25519Precompile: false,
        });
      }

      const candidates: FallbackRevealCandidate[] = [];
      for (const obs of item.observedBids) {
        const bidderUsdcAta =
          item.bidderUsdcAtas?.get(obs.receipt.bidSeq) ??
          (globalConfig
            ? deriveAssociatedTokenAddress(
                obs.receipt.bidderBytes,
                new PublicKey(globalConfig.usdcMint)
              ).address
            : undefined);
        if (!bidderUsdcAta) continue;
        candidates.push({
          bidReceiptPda: obs.address,
          bidderUsdcAta,
          receipt: obs.receipt,
          reveal: obs.reveal,
        });
      }
      const batches = buildFallbackRevealBatches({
        auctionPda: item.address,
        auction: item.auction,
        candidates,
        currentSlot,
        caller: this.caller,
        useAlt: this.useAlt,
        structuredProgramId: this.structuredProgramId,
      });
      for (const batch of batches) {
        fallbackBatches.push(batch);
        const seqSuffix = batch.bidSeqs.length > 0 ? batch.bidSeqs.join(",") : "empty";
        submissions.push({
          idempotencyKey: `0x8D:fallback:${item.auction.auctionId}:${item.auction.p2ClearingLocked ? "settle" : "reveal"}:${batch.finalizeEpoch}:${seqSuffix}`,
          kind: "GENESIS_FALLBACK_REVEAL_BATCH",
          label: `0x8D FallbackReveal auction=${item.auction.auctionId} batch=${batch.batchIndex} items=${batch.totalItems} bytes=${batch.estimatedBytes}`,
          instructions: batch.instructions,
          estimatedBountyMicro: 0n,
          requiresAdminSigner: false,
          requiresLazerEd25519Precompile: false,
          useAlt: batch.useAlt,
          auctionId: batch.auctionId,
        });
      }

      if (insuranceVault) {
        const sweepPlan = evaluateAbortedPolSweep({
          auctionPda: item.address,
          auction: item.auction,
          caller: this.caller,
          callerUsdcAta: this.callerUsdcAta,
          globalConfig: this.globalConfigPda,
          insuranceVault,
          structuredProgramId: this.structuredProgramId,
        });
        if (sweepPlan) {
          polSweeps.push(sweepPlan);
          submissions.push({
            idempotencyKey: `0x90:pol:${item.auction.auctionId}:${sweepPlan.polUsdcMicro}`,
            kind: "GENESIS_ABORTED_POL_SWEEP",
            label: `0x90 AbortedPolSweep auction=${item.auction.auctionId} polMicro=${sweepPlan.polUsdcMicro}`,
            instructions: [sweepPlan.instruction],
            estimatedBountyMicro: 0n,
            requiresAdminSigner: false,
            requiresLazerEd25519Precompile: false,
          });
        }
      }
    }

    // -----------------------------------------------------------------------
    // 2. MTUVE STALE-TICKET PRUNE (`0x35:3`) & EPOCH MINT ROTATION (`0x35:6`)
    // -----------------------------------------------------------------------
    for (const item of snapshot.trancheVaults) {
      const report = evaluateMtuveEpochLiveness({
        trancheVaultPda: item.address,
        vault: item.vault,
        tickets: item.tickets,
        nowTsS,
        globalConfig: this.globalConfigPda,
        caller: this.caller,
        callerUsdcAta: this.callerUsdcAta,
        adminAuthority: this.adminAuthority,
        clearingProgramId: this.clearingProgramId,
      });
      mtuveReports.push(report);

      for (const prune of report.staleTicketPrunes) {
        staleTicketPrunes.push(prune);
        submissions.push({
          idempotencyKey: `0x35:3:${prune.trancheKind}:${prune.ticketId}`,
          kind: "MTUVE_PRUNE_STALE_TICKET",
          label: `0x35:3 PruneStaleTicket tranche=${prune.trancheKind} ticket=${prune.ticketId}`,
          instructions: [prune.instruction],
          estimatedBountyMicro: 0n,
          requiresAdminSigner: false,
          requiresLazerEd25519Precompile: false,
        });
      }

      if (report.epochRotation) {
        const rot = report.epochRotation;
        epochRotations.push(rot);
        submissions.push({
          idempotencyKey: `0x35:6:${rot.trancheKind}:${rot.targetEpoch}`,
          kind: "MTUVE_ROTATE_EPOCH_MINT",
          label: `0x35:6 RotateTrancheEpochMint tranche=${rot.trancheKind} epoch=${rot.targetEpoch}`,
          instructions: [rot.instruction],
          estimatedBountyMicro: 0n,
          requiresAdminSigner: true,
          requiresLazerEd25519Precompile: false,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 3. DCR FINALIZATION (`0x23`) & EMERGENCY VOID TIMEOUT (`0x47:7`)
    // -----------------------------------------------------------------------
    const usdcMint = globalConfig ? new PublicKey(globalConfig.usdcMint) : undefined;
    for (const item of snapshot.markets) {
      const plan = evaluateMarketDcrLiveness({
        marketPda: item.address,
        market: item.market,
        nowTsS,
        caller: this.caller,
        globalConfig: this.globalConfigPda,
        insuranceVault,
        proposerMarginOrUsdc: item.proposerMarginOrUsdc,
        challengerMargin: item.challengerMargin,
        proposerUsdcAta: item.proposerUsdcAta,
        challengerUsdcAta: item.challengerUsdcAta,
        usdcMint,
        simplexAnchorMarketPda: item.simplexAnchorMarketPda,
        clearingProgramId: this.clearingProgramId,
      });
      if (plan) {
        dcrPlans.push(plan);
        submissions.push({
          idempotencyKey: `dcr:${plan.kind}:${plan.marketId}`,
          kind: plan.kind,
          label: `${plan.kind} market=${plan.marketId}`,
          instructions: [plan.instruction],
          estimatedBountyMicro: 0n,
          requiresAdminSigner: false,
          requiresLazerEd25519Precompile: false,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 4. STRUCTURED NOTE OBSERVATION & MATURITY (`0x83:0/2/3/4`)
    // -----------------------------------------------------------------------
    for (const item of snapshot.structuredNotes) {
      const plan = evaluateStructuredNoteLiveness({
        seriesPda: item.address,
        series: item.series,
        nowTsS,
        caller: this.caller,
        adminAuthority: this.adminAuthority,
        globalConfig: this.globalConfigPda,
        insuranceVault,
        lazerStorage,
        lazerEd25519Ix: item.lazerEd25519Ix,
        observedSpotMicro: item.observedSpotMicro,
        clearingProgramId: this.clearingProgramId,
        structuredProgramId: this.structuredProgramId,
      });
      if (plan) {
        notePlans.push(plan);
        submissions.push({
          idempotencyKey: `0x83:${plan.action}:${plan.seriesId}:${item.series.obsIndex}:${item.series.obsDeferStartTsS}:${item.series.nextObsTsS}`,
          kind: plan.kind,
          label: `0x83:${plan.action} ${plan.kind} series=${plan.seriesId}`,
          instructions: [plan.instruction],
          estimatedBountyMicro: 0n,
          requiresAdminSigner: plan.requiresAdminSigner,
          requiresLazerEd25519Precompile: plan.requiresLazerEd25519Precompile,
        });
      }
    }

    // -----------------------------------------------------------------------
    // 5. DISPATCH & TELEMETRY ACCOUNTING
    // -----------------------------------------------------------------------
    const signatures: string[] = [];
    const blockedFallbackAuctionIds = new Set<string>();
    this.pruneExpiredDispatches(currentSlot);

    for (const sub of submissions) {
      if (sub.kind === "MTUVE_ROTATE_EPOCH_MINT") {
        this.telemetryState.epochRotationsReady += 1;
      }

      if (
        sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
        sub.auctionId !== undefined &&
        blockedFallbackAuctionIds.has(sub.auctionId.toString())
      ) {
        this.logger.warn("watcher.fallback_batch_skipped_blocked", {
          kind: sub.kind,
          label: sub.label,
          auctionId: sub.auctionId.toString(),
        });
        continue;
      }

      if (sub.requiresAdminSigner && !this.autoSubmitAdminActions) {
        this.logger.info("watcher.admin_action_ready", {
          kind: sub.kind,
          label: sub.label,
          dryRun: this.dryRun,
        });
        continue;
      }

      if (this.hasActiveDispatch(sub.idempotencyKey, currentSlot)) {
        // [Adv P2-1]: If an earlier fallback chunk (`Partial (0)`) is still in-flight
        // confirming on-chain, block all subsequent chunks (e.g. `P2ToSettled (2)`) for
        // the same auction so they cannot race ahead and revert!
        if (
          sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
          sub.auctionId !== undefined
        ) {
          blockedFallbackAuctionIds.add(sub.auctionId.toString());
        }
        continue;
      }

      if (this.dryRun) {
        this.markDispatched(sub.idempotencyKey, currentSlot);
        // [Adv P1-2]: Serialize multi-chunk fallback batches for the same auction to at most 1
        // in-flight chunk per scan/confirmation cycle (eliminates same-scan 0x8D(0) vs 0x8D(2) races).
        if (
          sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
          sub.auctionId !== undefined
        ) {
          blockedFallbackAuctionIds.add(sub.auctionId.toString());
        }
        this.recordActionTelemetry(sub);
        this.logger.info("watcher.dry_run_action", {
          kind: sub.kind,
          label: sub.label,
          estimatedBountyMicro: sub.estimatedBountyMicro,
          ixCount: sub.instructions.length,
        });
        continue;
      }

      if (!this.txSender) {
        this.logger.warn("watcher.missing_tx_sender", {
          kind: sub.kind,
          label: sub.label,
        });
        continue;
      }

      try {
        const res = await this.txSender.send(sub);
        if (res.submitted) {
          this.markDispatched(sub.idempotencyKey, currentSlot);
          // [Adv P1-2]: Serialize multi-chunk fallback batches for the same auction to at most 1
          // in-flight chunk per scan/confirmation cycle (eliminates same-scan 0x8D(0) vs 0x8D(2) races).
          if (
            sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
            sub.auctionId !== undefined
          ) {
            blockedFallbackAuctionIds.add(sub.auctionId.toString());
          }
          signatures.push(res.signature);
          this.recordActionTelemetry(sub);
          this.logger.info("watcher.tx_submitted", {
            kind: sub.kind,
            label: sub.label,
            signature: res.signature,
            estimatedBountyMicro: sub.estimatedBountyMicro,
          });
        } else if (
          sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
          sub.auctionId !== undefined
        ) {
          blockedFallbackAuctionIds.add(sub.auctionId.toString());
        }
      } catch (err) {
        if (
          sub.kind === "GENESIS_FALLBACK_REVEAL_BATCH" &&
          sub.auctionId !== undefined
        ) {
          blockedFallbackAuctionIds.add(sub.auctionId.toString());
        }
        this.telemetryState.errorsEncountered += 1;
        this.logger.error("watcher.tx_failed", {
          kind: sub.kind,
          label: sub.label,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    this.telemetryState.lastScanSlot = currentSlot;
    this.telemetryState.scansCompleted += 1;
    this.telemetryState.lastScanTsMs = Date.now();

    return {
      scanSlot: currentSlot,
      nowTsS,
      dryRun: this.dryRun,
      genesisAudits,
      teeChallenges,
      offlineTimeouts,
      fallbackBatches,
      polSweeps,
      mtuveReports,
      staleTicketPrunes,
      epochRotations,
      dcrPlans,
      notePlans,
      submissions,
      signatures,
      telemetry: this.getTelemetry(),
    };
  }

  private recordActionTelemetry(sub: WatcherActionSubmission): void {
    this.telemetryState.bountiesEstimatedMicro += sub.estimatedBountyMicro;
    switch (sub.kind) {
      case "GENESIS_TEE_CHALLENGE":
        this.telemetryState.challengesFired += 1;
        break;
      case "GENESIS_TEE_OFFLINE_TIMEOUT":
        this.telemetryState.offlineTimeoutsFired += 1;
        break;
      case "GENESIS_FALLBACK_REVEAL_BATCH":
        this.telemetryState.fallbackBatchesSubmitted += 1;
        break;
      case "GENESIS_ABORTED_POL_SWEEP":
        this.telemetryState.polSweepsFired += 1;
        break;
      case "MTUVE_PRUNE_STALE_TICKET":
        this.telemetryState.staleTicketsPruned += 1;
        break;
      case "DCR_FINALIZE_FAST_TRACK":
      case "DCR_EMERGENCY_VOID_TIMEOUT":
        this.telemetryState.dcrActionsFired += 1;
        break;
      case "NOTE_OBSERVE_AUTOCALL_OR_RANGE":
      case "NOTE_OBSERVE_SHARK_FIN_KO":
      case "NOTE_CLN_EMERGENCY_VOID":
      case "NOTE_SETTLE_MATURITY":
        this.telemetryState.noteObservationsFired += 1;
        break;
      case "MTUVE_ROTATE_EPOCH_MINT":
        // Already counted in `epochRotationsReady`
        break;
    }
  }
}
