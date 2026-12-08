import { PublicKey } from "@solana/web3.js";
import type { GatewayTxResponse } from "@meridian/sdk/api-types";
import type { WsSubscriptionHandle } from "@meridian/sdk/client";
import {
  ALL_FEED_SPECS,
  DEFAULT_FEED_SPECS,
  FEED_SPEC_BY_LAZER_ID,
  loadKeeperConfigFromEnv,
  type KeeperMeshConfig,
} from "./config";
import { bytesEqual, deriveSeededKeypair } from "./crypto/ed25519";
import type { DcrOutcomeBps, ResolutionSpecV1 } from "./dcr/attestation";
import { ParametricSettler } from "./dcr/parametric";
import { DCR_STATE_UNRESOLVED, DcrEnclaveRelay, parseTeeEnclaveSecretKeys } from "./dcr/relay";
import {
  SpanLiquidator,
  fromDecodedSdkAccounts,
  fromDecodedSdkGlobal,
  type PartialLiquidationPlan,
} from "./liquidator/span-liquidator";
import { OracleCrankEngine } from "./oracle/crank";
import { PythOracleProvider, type NormalizedPriceFeed } from "./oracle/hermes";
import {
  AceBatchSequencer,
  type AceFlushReceipt,
  type AceQueuedOperation,
} from "./sequencer/ace-batcher";
import {
  SimplexArbRebalancer,
  type SimplexRebalancePlan,
} from "./simplex/simplex-arb";
import {
  KeeperGatewayTransport,
  buildMarketSnapshotsFromBundles,
  type DecodedMarketBundle,
} from "./transport/gateway";

export * from "./config";
export * from "./devnet";
export * from "./crypto/ed25519";
export * from "./oracle/hermes";
export * from "./oracle/crank";
export * from "./sequencer/ace-batcher";
export * from "./liquidator/span-liquidator";
export * from "./simplex/simplex-arb";
export * from "./dcr/attestation";
export * from "./dcr/parametric";
export * from "./dcr/relay";
export * from "./transport/gateway";

export interface MicroSlabActionPlan {
  readonly marketId: number;
  readonly action: 0 | 3; // 0 = GRADUATE, 3 = CHECKPOINT
  readonly reason: string;
}

/**
 * Gate 5 `#7`: Plan permissionless `0x47 ManageMicroSlab` `CHECKPOINT` (action 3) or `GRADUATE` (action 0)
 * transitions for pre-graduation isolated micro-slabs (exact mirror of `clearing.rs:4075-4202`).
 */
export function planMicroSlabGraduationOrCheckpoint(
  bundles: readonly DecodedMarketBundle[],
  nowTsS: bigint,
): MicroSlabActionPlan[] {
  const MICRO_FLAG_BOND_SLASHED = 1 << 2;
  const MICRO_FLAG_BOND_RECLAIMED = 1 << 4;
  const plans: MicroSlabActionPlan[] = [];
  for (const b of bundles) {
    if (
      b.state.marketStatus !== 1 ||
      !b.state.isMicroSlabIsolated ||
      b.state.isMicroSlabGraduated ||
      b.state.isMicroSlabWindDown ||
      b.state.isEmergencyVoided
    ) {
      continue;
    }
    const ms = b.dto.microSlab;
    if (!ms || ms.emergencyVoided) continue;
    const uncovered = BigInt(ms.uncoveredLossMicro ?? "0");
    if (uncovered > 0n) continue;
    // Mirror `MarketState::anomaly_cooldown_remaining_s(now_ts_s)` (`state.rs:959-974`)
    const lastLazerS = b.state.lastLazerTsUs / 1_000_000n;
    const elapsedSinceLazer = nowTsS > lastLazerS ? nowTsS - lastLazerS : 0n;
    const liveAnomalyRemS =
      b.state.anomalyCooldownRemS > 0
        ? Math.max(0, b.state.anomalyCooldownRemS - Number(elapsedSinceLazer > 65_535n ? 65_535n : elapsedSinceLazer))
        : 0;
    if (liveAnomalyRemS > 0) continue;

    const cumFees = BigInt(ms.cumRealFeesMicro ?? "0");
    const oracleFresh = b.state.lastLazerTsUs > 0n && nowTsS - lastLazerS <= 300n;
    const slashOrReclaimMask = MICRO_FLAG_BOND_SLASHED | MICRO_FLAG_BOND_RECLAIMED;
    if (
      (ms.flags & slashOrReclaimMask) === 0 &&
      ms.gradCkptCount >= 73 &&
      cumFees >= 2_500_000_000n &&
      oracleFresh
    ) {
      plans.push({
        marketId: b.state.marketId,
        action: 0,
        reason: `Ready to GRADUATE (${ms.gradCkptCount}/73 ckpts, fees=${ms.cumRealFeesMicro})`,
      });
      continue;
    }
    const dt = nowTsS - BigInt(ms.gradLastCkptTsS);
    const depthFresh = nowTsS - b.state.dEffLastTsS <= 300n;
    if (dt >= 3_600n && dt <= 7_200n && ms.minDepthKusd !== 0xffff && ms.minDepthKusd >= 50 && depthFresh) {
      plans.push({
        marketId: b.state.marketId,
        action: 3,
        reason: `Checkpoint eligible (dt=${dt}s, minDepth=$${ms.minDepthKusd}k, count=${ms.gradCkptCount}/73)`,
      });
    }
  }
  return plans;
}

export interface KeeperTickReport {
  readonly tickNumber: number;
  readonly slot: number;
  readonly oraclePushed: boolean;
  readonly oracleReason: string;
  readonly feeds: readonly NormalizedPriceFeed[];
  readonly liquidationsExecuted: number;
  readonly liquidationPlans: readonly PartialLiquidationPlan[];
  readonly simplexRebalancesExecuted: number;
  readonly simplexPlans: readonly SimplexRebalancePlan[];
  readonly parametricSettledIds: readonly number[];
  readonly dcrProposedIds: readonly number[];
  readonly dcrFinalizedIds: readonly number[];
  readonly rssMb: number;
  readonly durationMs: number;
  readonly errors: readonly string[];
}

export interface KeeperMeshStats {
  readonly ticksCompleted: number;
  readonly oracleUpdatesSent: number;
  readonly liquidationsExecuted: number;
  readonly simplexRebalancesExecuted: number;
  readonly parametricSettlements: number;
  readonly dcrProposalsSent: number;
  readonly dcrFinalizationsSent: number;
  readonly aceBatchesFlushed: number;
  readonly lastSlot: number;
  readonly rssMb: number;
  readonly lastError: string | null;
}

export interface KeeperMeshHandle {
  readonly service: KeeperMeshService;
  tickOnce: (opts?: { forceOracle?: boolean; nowMs?: number }) => Promise<KeeperTickReport>;
  triggerPriceShock: (
    feedId: number,
    shock: { shockBps?: number; targetPriceMicro?: bigint },
  ) => Promise<KeeperTickReport>;
  submitAceOperations: (
    ops: readonly AceQueuedOperation<string>[],
    atomicBundle?: boolean,
  ) => Promise<{ receipt: AceFlushReceipt; responses: GatewayTxResponse[] }>;
  proposeDcrOutcome: (params: {
    readonly marketId: number;
    readonly outcomeBps: DcrOutcomeBps;
    readonly evidenceBody: string | Uint8Array;
    readonly proposerPubkey?: PublicKey;
    readonly proposerMarginOrUsdc?: PublicKey;
    readonly signerIndices?: readonly number[];
  }) => Promise<GatewayTxResponse>;
  challengeDcrProposal: (params: {
    readonly marketId: number;
    readonly counterOutcomeBps: DcrOutcomeBps;
    readonly challengerPubkey: PublicKey;
    readonly challengerMarginOrUsdc: PublicKey;
  }) => Promise<GatewayTxResponse>;
  finalizeDcrResolution: (params: {
    readonly marketId: number;
    readonly mode: 0 | 1 | 2;
    readonly callerPubkey?: PublicKey;
    readonly winnerMarginOrUsdc?: PublicKey;
  }) => Promise<GatewayTxResponse>;
  getStats: () => KeeperMeshStats;
  stop: () => Promise<void>;
}

export type KeeperMeshRuntimeConfig = KeeperMeshConfig & {
  /** Boot grace period (seconds) before Loop E (`SimplexArbRebalancer` 0x45) auto-arbs skewed clusters. */
  readonly simplexBootGraceSec?: number;
};

export function resolveSimplexBootGraceSec(explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 0) {
    return explicit;
  }
  const raw = process.env.MERIDIAN_SIMPLEX_GRACE_SEC?.trim();
  if (!raw) return 0;
  const lower = raw.toLowerCase();
  if (lower === "false" || lower === "off" || lower === "no") return 0;
  if (lower === "true" || lower === "on" || lower === "yes") return 120;
  const parsed = Number(raw);
  if (Number.isFinite(parsed) && parsed >= 0) {
    return parsed;
  }
  return 0;
}

/**
 * Unified `services/keeper-mesh` coordinator orchestrating:
 * - Loop A: Pyth Hermes / Lazer + JitoSOL Oracle Crank (`0x02`)
 * - Loop B: ACE Priority Tier Batch Sequencer (`Tier 0 -> 4`, `0x41`)
 * - Loop C: Group-Proportional 9-Node `{K-, K+}` SPAN Partial Liquidator (`0x20`)
 * - Loop D: `<100ms` Autonomous Parametric Settlement (`0x03`) & 3-of-5 TEE DCR Relay (`0x21..0x23`)
 */
export class KeeperMeshService {
  readonly config: KeeperMeshConfig;
  readonly simplexBootGraceSec: number;
  readonly transport: KeeperGatewayTransport;
  readonly oracleProvider: PythOracleProvider;
  readonly oracleCrank: OracleCrankEngine;
  readonly aceSequencer: AceBatchSequencer<string>;
  readonly spanLiquidator: SpanLiquidator;
  readonly simplexRebalancer: SimplexArbRebalancer;
  readonly parametricSettler: ParametricSettler;
  readonly dcrRelay: DcrEnclaveRelay;

  private readonly bootWallMs: number;
  private tickNumber = 0;
  private oracleUpdatesSent = 0;
  private liquidationsExecuted = 0;
  private simplexRebalancesExecuted = 0;
  private parametricSettlements = 0;
  private dcrProposalsSent = 0;
  private dcrFinalizationsSent = 0;
  private lastSlot = 0;
  private lastError: string | null = null;
  private bootstrapped = false;
  private seededGbmFromChain = false;
  private readonly hasExplicitTeeEnclaves: boolean;
  private readonly dcrAutoProposedIds = new Set<number>();

  constructor(config: KeeperMeshRuntimeConfig, transport?: KeeperGatewayTransport) {
    this.config = config;
    this.simplexBootGraceSec = resolveSimplexBootGraceSec(config.simplexBootGraceSec);
    this.bootWallMs = Date.now();
    this.transport = transport ?? new KeeperGatewayTransport(config);

    const defaultLazerKey = deriveSeededKeypair(config.lazerSignerSeedByte, 0);
    this.oracleProvider = new PythOracleProvider({
      hermesUrl: config.hermesUrl,
      mode: config.oracleMode,
      timeoutMs: config.hermesTimeoutMs,
      gbmSeed: config.gbmSeed,
      specs: DEFAULT_FEED_SPECS,
    });
    this.oracleCrank = new OracleCrankEngine(
      defaultLazerKey,
      config.priceMoveThresholdBps,
      config.maxOracleSlotGapMs,
    );
    this.aceSequencer = new AceBatchSequencer<string>();
    this.spanLiquidator = new SpanLiquidator();
    this.simplexRebalancer = new SimplexArbRebalancer();
    this.parametricSettler = new ParametricSettler(defaultLazerKey);
    // Phase 3 (`P1-7` + `P1-10`): On Mainnet, refuse deterministic dev TEE seeds and ALWAYS parse
    // `MERIDIAN_TEE_SECRET_KEYS` into 5 real Ed25519 `TeeEnclaveSignerNode` instances!
    if (config.cluster === "mainnet" && !config.teeEnclaveSecretKeysEnv) {
      throw new Error(
        "Refusing to start KeeperMeshService on mainnet with deterministic dev TEE seeds. Set MERIDIAN_TEE_SECRET_KEYS."
      );
    }
    if (config.teeEnclaveSecretKeysEnv && config.teeEnclaveSecretKeysEnv.trim().length > 0) {
      const enclaves = parseTeeEnclaveSecretKeys(
        config.teeEnclaveSecretKeysEnv,
        config.cluster === "mainnet",
      );
      this.dcrRelay = new DcrEnclaveRelay(enclaves);
      this.hasExplicitTeeEnclaves = true;
    } else {
      this.dcrRelay = new DcrEnclaveRelay();
      this.hasExplicitTeeEnclaves = false;
    }
  }

  async ensureBootstrapped(): Promise<void> {
    if (this.bootstrapped) return;
    await this.transport.bootstrap();
    const lazerKp = this.transport.getBootstrappedLazerKeypair();
    if (lazerKp) {
      this.oracleCrank.setSigner(lazerKp);
      this.parametricSettler.setLazerSigner(lazerKp);
    }
    const enclaves = this.transport.getBootstrappedTeeEnclaves();
    if (enclaves && !this.hasExplicitTeeEnclaves) {
      this.dcrRelay.setEnclaves(enclaves);
    }
    try {
      const marketBundles = await this.transport.fetchMarketsWithRawState();
      this.seedGbmPricesFromMarkets(marketBundles);
    } catch {
      // Non-fatal if markets endpoint temporarily unavailable during bootstrap
    }
    this.bootstrapped = true;
  }

  private seedGbmPricesFromMarkets(bundles: readonly DecodedMarketBundle[]): void {
    if (this.seededGbmFromChain) return;
    for (const b of bundles) {
      if (
        b.state.instrumentKind === 0 &&
        !b.state.isEquationMarket &&
        !b.state.isMicroSlab &&
        b.state.pythLazerFeedId > 0
      ) {
        if (this.oracleProvider.gbm.hasShockOverride(b.state.pythLazerFeedId)) {
          continue;
        }
        const spotMicro = b.state.indexPriceQ64 >> 64n;
        if (spotMicro > 0n) {
          this.oracleProvider.gbm.setPriceOverride(b.state.pythLazerFeedId, spotMicro);
          this.oracleProvider.gbm.clearShockOverride(b.state.pythLazerFeedId);
        }
      }
    }
    this.seededGbmFromChain = true;
  }

  async tickOnce(opts: { forceOracle?: boolean; nowMs?: number } = {}): Promise<KeeperTickReport> {
    const t0 = performance.now();
    const nowMs = opts.nowMs ?? Date.now();
    const errors: string[] = [];
    this.tickNumber += 1;

    await this.ensureBootstrapped();

    const global = await this.transport.fetchGlobalConfig();
    const marketBundles = await this.transport.fetchMarketsWithRawState();
    this.seedGbmPricesFromMarkets(marketBundles);

    const { parametricMarkets, dcrMarkets, marketIdByGroup } =
      buildMarketSnapshotsFromBundles(marketBundles);

    // Discover active maker/taker MarginAccounts
    await this.transport.discoverMakersAcrossMarkets(marketBundles.map((b) => b.state.marketId));

    // Loop A: Oracle Sync (`0x02 SyncPythLazerAndJito`) — V6.2 dynamic catalog discovery across all 12 verified Pyth feeds
    const neededFeedIds = new Set<number>();
    let hasUnsyncedActiveMarket = false;
    const bundleById = new Map<number, DecodedMarketBundle>();
    for (const b of marketBundles) {
      bundleById.set(b.state.marketId, b);
      if (b.state.marketStatus !== 1) continue;
      if (b.state.pythLazerFeedId > 0) {
        neededFeedIds.add(b.state.pythLazerFeedId);
        if (b.state.lastLazerTsUs === 0n) {
          hasUnsyncedActiveMarket = true;
        }
      } else if (b.state.isFundingRateEmaEquation && b.state.lastLazerTsUs === 0n) {
        hasUnsyncedActiveMarket = true;
      }
      if (b.state.isEquationMarket && !b.state.isFundingRateEmaEquation && b.state.eqFeedBId > 0) {
        neededFeedIds.add(b.state.eqFeedBId);
      }
    }
    const feeds = await this.oracleProvider.fetchLatestForFeedIds(
      Array.from(neededFeedIds),
      nowMs,
      Math.max(1, Math.round(this.config.tickMs / 1000)),
    );
    const feedMap = new Map<number, NormalizedPriceFeed>();
    for (const f of feeds) feedMap.set(f.lazerFeedId, f);

    let maxOnChainLazerTsUs = 0n;
    const syncFeeds: NormalizedPriceFeed[] = [];
    const nonEquationMarketIds: number[] = [];
    const equationMarketIds: number[] = [];
    const syncFeedIdsIncluded = new Set<number>();
    const extraEquationEventIds = new Set<number>();

    // Pair ALL active markets (`LinearPerp`, `Equation Perp`, `Funding Swap`, AND `Binary/Simplex/DCR`) with deduplicated Pyth Lazer feeds (`Gate 2` + `Gate 3.8` + `V6.2`).
    // Non-equation markets run BEFORE equation markets so `PROB_WEIGHTED` & `FUNDING_RATE_EMA` equations always read freshly synced inputs!
    const nowSec = Math.max(1, Math.floor(nowMs / 1000));
    const ensureSyncFeed = (feedId: number, fallbackPriceMicro: bigint, label: string): void => {
      if (feedId <= 0 || syncFeedIdsIncluded.has(feedId)) return;
      const existing = feedMap.get(feedId);
      if (existing) {
        syncFeeds.push(existing);
        syncFeedIdsIncluded.add(feedId);
        return;
      }
      const catalogSpec = FEED_SPEC_BY_LAZER_ID.get(feedId) ?? ALL_FEED_SPECS.find((s) => s.lazerFeedId === feedId);
      syncFeeds.push({
        symbol: catalogSpec?.symbol ?? label,
        hermesId: catalogSpec?.hermesId ?? "",
        lazerFeedId: feedId,
        priceMicroUsdc: catalogSpec?.initialPriceMicroUsdc ?? fallbackPriceMicro,
        confBps: 8,
        publishTimeSec: nowSec,
        source: "gbm-fallback",
      });
      syncFeedIdsIncluded.add(feedId);
    };

    for (const b of marketBundles) {
      if (b.state.lastLazerTsUs > maxOnChainLazerTsUs) {
        maxOnChainLazerTsUs = b.state.lastLazerTsUs;
      }
      if (b.state.marketStatus !== 1 || b.state.isEmergencyVoided || b.state.simplexEmergencyVoid) {
        continue;
      }
      if (b.state.pythLazerFeedId > 0) {
        const markMicro =
          b.state.instrumentKind === 1
            ? (() => {
                const probMicro = (b.state.markPriceQ64 * 1_000_000n) >> 64n;
                return probMicro > 0n ? probMicro : 500_000n;
              })()
            : (() => {
                const px = b.state.markPriceQ64 >> 64n;
                return px > 0n ? px : 1_000_000n;
              })();
        ensureSyncFeed(b.state.pythLazerFeedId, markMicro, b.dto.symbol ?? `MKT-${b.state.marketId}`);
        if (b.state.isEquationMarket) {
          equationMarketIds.push(b.state.marketId);
        } else {
          nonEquationMarketIds.push(b.state.marketId);
        }
      } else if (b.state.isFundingRateEmaEquation) {
        // V6.2 Type 5 Permissionless Funding Swap has `pyth_lazer_feed_id === 0` — MUST still be cranked in `0x02`!
        equationMarketIds.push(b.state.marketId);
      }

      if (b.state.isEquationMarket) {
        if (!b.state.isFundingRateEmaEquation && b.state.eqFeedBId > 0) {
          ensureSyncFeed(b.state.eqFeedBId, 3_200_000_000n, `FEED#${b.state.eqFeedBId}`);
        }
        if (b.state.isProbWeightedEquation && b.state.eqLinkedEventMktId > 0) {
          extraEquationEventIds.add(b.state.eqLinkedEventMktId);
        }
        if (b.state.isFundingRateEmaEquation && b.state.fundingSourceMarketId > 0) {
          extraEquationEventIds.add(b.state.fundingSourceMarketId);
        }
      }
    }
    if (syncFeeds.length === 0 && equationMarketIds.length > 0) {
      // Anchor Ed25519 payload with core SOL feed when only zero-feed funding swaps are active
      ensureSyncFeed(6, 200_000_000n, "SOL/USD");
    }
    const syncMarketIds = [...nonEquationMarketIds, ...equationMarketIds];
    const syncFeedById = new Map<number, NormalizedPriceFeed>(syncFeeds.map((f) => [f.lazerFeedId, f]));

    let oraclePushed = false;
    let oracleReason = "skip";
    if (syncFeeds.length > 0 && syncMarketIds.length > 0) {
      const decision = this.oracleCrank.evaluatePushTrigger(
        syncFeeds,
        nowMs,
        (opts.forceOracle ?? false) || hasUnsyncedActiveMarket,
      );
      oracleReason = hasUnsyncedActiveMarket && !opts.forceOracle ? "unsynced-community-market" : decision.reason;
      if (decision.shouldPush) {
        try {
          const pkg = this.oracleCrank.buildSignedSyncPackage(
            syncFeeds,
            maxOnChainLazerTsUs,
            nowMs,
          );
          const extraLinkedIds = Array.from(extraEquationEventIds).filter(
            (id) => !syncMarketIds.includes(id),
          );
          let chunkTsCursor = maxOnChainLazerTsUs;
          const res = await this.transport.submitLazerSync(
            pkg,
            syncMarketIds,
            true,
            extraLinkedIds,
            {
              buildPackageForChunk: (chunkIds) => {
                const chunkFeedIds = new Set<number>();
                for (const id of chunkIds) {
                  const st = bundleById.get(id)?.state;
                  if (!st) continue;
                  if (st.pythLazerFeedId > 0) chunkFeedIds.add(st.pythLazerFeedId);
                  if (st.isEquationMarket && !st.isFundingRateEmaEquation && st.eqFeedBId > 0) {
                    chunkFeedIds.add(st.eqFeedBId);
                  }
                }
                const chunkFeeds: NormalizedPriceFeed[] = [];
                for (const fid of chunkFeedIds) {
                  const f = syncFeedById.get(fid);
                  if (f) chunkFeeds.push(f);
                }
                if (chunkFeeds.length === 0) {
                  chunkFeeds.push(syncFeeds[0]!);
                }
                const chunkPkg = this.oracleCrank.buildSignedSyncPackage(
                  chunkFeeds,
                  chunkTsCursor,
                  nowMs,
                );
                chunkTsCursor = chunkPkg.timestampUs;
                return chunkPkg;
              },
              extraMarketsForChunk: (chunkIds) => {
                const extras = new Set<number>();
                for (const id of chunkIds) {
                  const st = bundleById.get(id)?.state;
                  if (!st) continue;
                  if (st.isProbWeightedEquation && st.eqLinkedEventMktId > 0) {
                    extras.add(st.eqLinkedEventMktId);
                  }
                  if (st.isFundingRateEmaEquation && st.fundingSourceMarketId > 0) {
                    extras.add(st.fundingSourceMarketId);
                  }
                }
                return Array.from(extras);
              },
            },
          );
          if (res.ok) {
            oraclePushed = true;
            this.oracleUpdatesSent += 1;
            this.lastSlot = res.slot;
          } else {
            errors.push(`0x02 SyncPythLazer failed: ${res.errorMessage ?? res.errorCode}`);
          }
        } catch (err) {
          errors.push(`0x02 error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Re-read refreshed GlobalConfig & MarketStates if oracle updated
    const refreshedGlobal = oraclePushed ? await this.transport.fetchGlobalConfig() : global;
    const refreshedMarketBundles = oraclePushed
      ? await this.transport.fetchMarketsWithRawState()
      : marketBundles;
    const {
      parametricMarkets: activeParametricMarkets,
      dcrMarkets: activeDcrMarkets,
    } = oraclePushed
      ? buildMarketSnapshotsFromBundles(refreshedMarketBundles)
      : { parametricMarkets, dcrMarkets };
    const marketMarksMicro = new Map<number, bigint>();
    const marketsById = new Map<number, (typeof refreshedMarketBundles)[number]["state"]>();
    for (const mb of refreshedMarketBundles) {
      marketsById.set(mb.state.marketId, mb.state);
      if (mb.state.instrumentKind === 0) {
        marketMarksMicro.set(mb.state.marketId, mb.state.markPriceQ64 >> 64n);
      }
    }
    const latestArenaTsS =
      refreshedGlobal.lastOracleSyncTsS > 0n
        ? refreshedGlobal.lastOracleSyncTsS
        : BigInt(nowSec);

    // Loop C: Group-Proportional SPAN Partial Liquidations (`0x20 LiquidatePartialSpan`)
    let liquidationPlans: PartialLiquidationPlan[] = [];
    let liqCount = 0;
    if (this.config.enableAutoLiquidation) {
      const marginBundles = await this.transport.fetchTrackedMarginAccounts();
      const spanInputs = marginBundles.map((m) => fromDecodedSdkAccounts(m.marginPubkey, m.data));
      liquidationPlans = this.spanLiquidator.planUnderwaterLiquidations(
        fromDecodedSdkGlobal(refreshedGlobal),
        spanInputs,
        latestArenaTsS,
        marketIdByGroup,
        marketMarksMicro,
        marketsById,
      );
      for (const plan of liquidationPlans) {
        try {
          const res = await this.transport.submitPartialLiquidation(plan);
          if (res.ok) {
            liqCount += 1;
            this.liquidationsExecuted += 1;
            this.lastSlot = res.slot;
          } else {
            errors.push(`0x20 Liq failed for ${plan.liquidateeMarginPubkey}: ${res.errorMessage ?? res.errorCode}`);
          }
        } catch (err) {
          errors.push(`0x20 error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Loop D1: Autonomous Parametric Settlement (`0x03 SettleParametricMarket`)
    const parametricSettledIds: number[] = [];
    if (this.config.enableAutoParametricSettle) {
      const lazerSigner = this.parametricSettler.getLazerSigner();
      for (const pm of activeParametricMarkets) {
        const currentArenaS = pm.lastLazerTsUs / 1_000_000n;
        const effectiveNowS = currentArenaS > latestArenaTsS ? currentArenaS : latestArenaTsS;
        if (this.parametricSettler.isMarketEligible(pm, effectiveNowS)) {
          const feed = feedMap.get(pm.pythLazerFeedId);
          const anchorFrozenSpot =
            pm.simplex && pm.simplex.outcomeIdx > 0
              ? marketsById.get(pm.simplex.anchorMarketId)?.simplexSettledSpotMicro ?? 0n
              : 0n;
          if (!feed && anchorFrozenSpot <= 0n) {
            errors.push(
              `0x03 Settle #${pm.marketId} skipped: missing live Pyth feed #${pm.pythLazerFeedId} (refusing unsafe fallback)`,
            );
            continue;
          }
          const spotMicro = anchorFrozenSpot > 0n ? anchorFrozenSpot : feed!.priceMicroUsdc;
          const confBps = feed ? feed.confBps : 10;
          try {
            const pkg = this.parametricSettler.buildSettlePackage(
              pm,
              spotMicro,
              confBps,
              effectiveNowS,
            );
            const res = await this.transport.submitParametricSettle(
              pm,
              pkg.spotMicroUsdc,
              confBps,
              pkg.timestampUs,
              lazerSigner,
            );
            if (res.ok) {
              this.parametricSettler.markSettled(pm.marketId);
              parametricSettledIds.push(pm.marketId);
              this.parametricSettlements += 1;
              this.lastSlot = res.slot;
            } else {
              errors.push(`0x03 Settle #${pm.marketId} failed: ${res.errorMessage ?? res.errorCode}`);
            }
          } catch (err) {
            errors.push(`0x03 error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    // Loop D2: Auto-Propose Expired DCR Markets (`0x21`) & Auto-Finalize FastTrack DCR Markets (`0x23`)
    const dcrProposedIds: number[] = [];
    const dcrFinalizedIds: number[] = [];
    if (this.config.enableAutoDcrRelay) {
      const localEnclaveKeys = this.dcrRelay.getEnclavePublicKeys();
      const trustedEnclaveKeys = refreshedGlobal.teeEnclaveSignerBytes;
      const matchingTeeCount = localEnclaveKeys.filter((lk) =>
        trustedEnclaveKeys.some((tk) => bytesEqual(lk, tk)),
      ).length;
      const teeQuorumReady = matchingTeeCount >= this.dcrRelay.quorumThreshold;

      for (const dm of activeDcrMarkets) {
        const effNowS =
          dm.lastLazerTsUs / 1_000_000n > latestArenaTsS
            ? dm.lastLazerTsUs / 1_000_000n
            : latestArenaTsS;
        const allowBlindVwapFallback =
          this.config.cluster !== "mainnet" &&
          (this.config.enableAutoDcrVwapFallback ?? this.config.keeperMode !== "rpc");
        if (
          allowBlindVwapFallback &&
          dm.resolutionKind === 2 &&
          dm.marketStatus === 1 &&
          dm.dcrState === DCR_STATE_UNRESOLVED &&
          dm.expiryTsS > 0n &&
          effNowS >= dm.expiryTsS &&
          teeQuorumReady &&
          !this.dcrAutoProposedIds.has(dm.marketId)
        ) {
          try {
            const mState = marketsById.get(dm.marketId);
            const liveMarkProbBps = mState
              ? Number((mState.markPriceQ64 * 10_000n) >> 64n)
              : 5_000;
            const refProbBps = dm.vwapPrice300sBps > 0 ? dm.vwapPrice300sBps : liveMarkProbBps;
            // Choose binary outcome aligned with market consensus (also avoids 50/50 VOID ban on Simplex legs)
            const outcomeBps: DcrOutcomeBps = refProbBps >= 5_000 ? 10_000 : 0;
            const evidenceBody = JSON.stringify({
              source: "keeper-mesh-dcr-relay",
              marketId: dm.marketId,
              cutoffTsS: dm.expiryTsS.toString(),
              attestedAtTsS: effNowS.toString(),
              referenceProbBps: refProbBps,
              outcomeBps,
            });
            const res = await this.proposeDcrOutcome({
              marketId: dm.marketId,
              outcomeBps,
              evidenceBody,
            });
            if (res.ok) {
              this.dcrAutoProposedIds.add(dm.marketId);
              dcrProposedIds.push(dm.marketId);
            } else {
              errors.push(`0x21 Propose #${dm.marketId} failed: ${res.errorMessage ?? res.errorCode}`);
            }
          } catch (err) {
            errors.push(`0x21 error: ${err instanceof Error ? err.message : String(err)}`);
          }
        } else if (this.dcrRelay.canFinalizeFastTrack(dm, effNowS)) {
          try {
            const res = await this.transport.submitDcrFinalize({
              marketId: dm.marketId,
              mode: 0,
              simplexAnchorMarketId:
                dm.simplex?.enabled && dm.simplex.outcomeIdx > 0
                  ? dm.simplex.anchorMarketId
                  : undefined,
            });
            if (res.ok) {
              dcrFinalizedIds.push(dm.marketId);
              this.dcrFinalizationsSent += 1;
              this.lastSlot = res.slot;
            } else {
              errors.push(`0x23 Finalize #${dm.marketId} failed: ${res.errorMessage ?? res.errorCode}`);
            }
          } catch (err) {
            errors.push(`0x23 error: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      }
    }

    // Loop D3: Kill-Shot #1 Permissionless Settlement (`0x44 SettleContingentPerp`) for resolved event links
    const resolvedContingentMarkets = refreshedMarketBundles.filter((b) => {
      if (!b.state.isContingentPerp) return false;
      const evMkt = marketsById.get(b.state.contingentEventMarketId);
      return Boolean(evMkt && evMkt.marketStatus === 4);
    });
    if (resolvedContingentMarkets.length > 0) {
      const marginBundles = await this.transport.fetchTrackedMarginAccounts();
      for (const cm of resolvedContingentMarkets) {
        for (const mb of marginBundles) {
          for (let slotIdx = 0; slotIdx < mb.data.perpPositions.length; slotIdx++) {
            const p = mb.data.perpPositions[slotIdx]!;
            if (
              p.isActive &&
              p.marketId === cm.state.marketId &&
              (p.baseLots !== 0n ||
                (p.isContingentSlot && p.realizedPnlMicro !== 0n) ||
                p.lockedBidLots > 0n ||
                p.lockedAskLots > 0n)
            ) {
              try {
                const res = await this.transport.submitContingentPerpSettle({
                  contingentMarketId: cm.state.marketId,
                  eventMarketId: cm.state.contingentEventMarketId,
                  targetPerpMarketId: cm.state.contingentTargetPerpMarketId,
                  traderMarginPubkey: mb.marginPubkey,
                });
                if (res.ok) {
                  this.lastSlot = res.slot;
                }
              } catch (err) {
                errors.push(`0x44 error: ${err instanceof Error ? err.message : String(err)}`);
              }
            }
          }
        }
      }
    }

    // Loop E: Gate 3.8 Invention #2 Simplex NegRisk Atomic Arbitrage Rebalancer (`0x45 ConvertNegRiskSimplex`)
    // Respect configurable `simplexBootGraceSec` (e.g., 120s in live demo) so skewed Simplex clusters remain
    // visibly arbitrageable during the initial startup sync window before keeper auto-rebalancing.
    let simplexPlans: SimplexRebalancePlan[] = [];
    let simplexExecCount = 0;
    const elapsedSinceBootMs = nowMs - this.bootWallMs;
    const simplexGraceActive =
      this.simplexBootGraceSec > 0 && elapsedSinceBootMs < this.simplexBootGraceSec * 1_000;
    if (this.config.enableAutoSimplexArb && !simplexGraceActive) {
      simplexPlans = this.simplexRebalancer.plan(
        refreshedMarketBundles.map((b) => b.state),
        latestArenaTsS,
      );
      for (const plan of simplexPlans) {
        try {
          const res = await this.transport.submitSimplexRebalance(plan);
          if (res.ok) {
            simplexExecCount += 1;
            this.simplexRebalancesExecuted += 1;
            this.lastSlot = res.slot;
          } else {
            errors.push(
              `0x45 Simplex Arb group #${plan.simplexGroupId} failed: ${res.errorMessage ?? res.errorCode}`,
            );
          }
        } catch (err) {
          errors.push(`0x45 error: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }

    // Loop F: Gate 5 `#7` Permissionless Micro-Slab `0x47` (`CHECKPOINT` / `GRADUATE`) Crank
    const microSlabPlans = planMicroSlabGraduationOrCheckpoint(refreshedMarketBundles, latestArenaTsS);
    for (const plan of microSlabPlans) {
      try {
        const res =
          plan.action === 0
            ? await this.transport.submitMicroSlabGraduate(plan.marketId)
            : await this.transport.submitMicroSlabCheckpoint(plan.marketId);
        if (res.ok) {
          this.lastSlot = res.slot;
        } else {
          errors.push(
            `0x47 MicroSlab action=${plan.action} #${plan.marketId} failed: ${res.errorMessage ?? res.errorCode}`,
          );
        }
      } catch (err) {
        errors.push(`0x47 error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    this.lastError = errors.length > 0 ? errors[errors.length - 1]! : null;
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

    return {
      tickNumber: this.tickNumber,
      slot: this.lastSlot,
      oraclePushed,
      oracleReason,
      feeds,
      liquidationsExecuted: liqCount,
      liquidationPlans,
      simplexRebalancesExecuted: simplexExecCount,
      simplexPlans,
      parametricSettledIds,
      dcrProposedIds,
      dcrFinalizedIds,
      rssMb,
      durationMs: performance.now() - t0,
      errors,
    };
  }

  async proposeDcrOutcome(params: {
    readonly marketId: number;
    readonly outcomeBps: DcrOutcomeBps;
    readonly evidenceBody: string | Uint8Array;
    readonly proposerPubkey?: PublicKey;
    readonly proposerMarginOrUsdc?: PublicKey;
    readonly signerIndices?: readonly number[];
  }): Promise<GatewayTxResponse> {
    await this.ensureBootstrapped();
    const bundles = await this.transport.fetchMarketsWithRawState();
    const { dcrMarkets } = buildMarketSnapshotsFromBundles(bundles);
    const target = dcrMarkets.find((m) => m.marketId === params.marketId);
    if (!target) {
      throw new Error(`DCR market ${params.marketId} not found`);
    }
    const dcrMeta = await this.transport.fetchDcrExplorer(params.marketId);
    const global = await this.transport.fetchGlobalConfig();
    const pkg = this.dcrRelay.buildFastTrackProposal({
      market: target,
      outcomeBps: params.outcomeBps,
      evidenceBody: params.evidenceBody,
      spec: (dcrMeta?.resolutionSpec as ResolutionSpecV1 | null) ?? undefined,
      specCanonicalJson: dcrMeta?.resolutionSpecCanonicalJson ?? undefined,
      signerIndices: params.signerIndices,
      trustedEnclaveKeys: global.teeEnclaveSignerBytes,
    });

    const def = this.transport.getDefaultProposer();
    const res = await this.transport.submitDcrFastTrack(
      pkg,
      params.proposerPubkey ?? def.pubkey,
      params.proposerMarginOrUsdc ?? def.marginPubkey,
    );
    if (res.ok) {
      this.dcrAutoProposedIds.add(params.marketId);
      this.dcrProposalsSent += 1;
      this.lastSlot = res.slot;
    }
    return res;
  }

  async challengeDcrProposal(params: {
    readonly marketId: number;
    readonly counterOutcomeBps: DcrOutcomeBps;
    readonly challengerPubkey: PublicKey;
    readonly challengerMarginOrUsdc: PublicKey;
  }): Promise<GatewayTxResponse> {
    await this.ensureBootstrapped();
    const res = await this.transport.submitDcrChallenge(params);
    if (res.ok) this.lastSlot = res.slot;
    return res;
  }

  async finalizeDcrResolution(params: {
    readonly marketId: number;
    readonly mode: 0 | 1 | 2;
    readonly callerPubkey?: PublicKey;
    readonly winnerMarginOrUsdc?: PublicKey;
    readonly simplexAnchorMarketId?: number;
    readonly simplexAnchorMarket?: PublicKey;
  }): Promise<GatewayTxResponse> {
    await this.ensureBootstrapped();
    const res = await this.transport.submitDcrFinalize(params);
    if (res.ok) {
      this.dcrFinalizationsSent += 1;
      this.lastSlot = res.slot;
    }
    return res;
  }

  getStats(): KeeperMeshStats {
    return {
      ticksCompleted: this.tickNumber,
      oracleUpdatesSent: this.oracleUpdatesSent,
      liquidationsExecuted: this.liquidationsExecuted,
      simplexRebalancesExecuted: this.simplexRebalancesExecuted,
      parametricSettlements: this.parametricSettlements,
      dcrProposalsSent: this.dcrProposalsSent,
      dcrFinalizationsSent: this.dcrFinalizationsSent,
      aceBatchesFlushed: this.aceSequencer.totalBatchesFlushed,
      lastSlot: this.lastSlot,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      lastError: this.lastError,
    };
  }
}

export async function startKeeperMesh(
  overrides: Partial<KeeperMeshRuntimeConfig> & { runInitialTick?: boolean } = {},
): Promise<KeeperMeshHandle> {
  const { runInitialTick = true, simplexBootGraceSec, ...cfgOverrides } = overrides;
  const baseConfig = loadKeeperConfigFromEnv(cfgOverrides);
  const config: KeeperMeshRuntimeConfig =
    simplexBootGraceSec !== undefined ? { ...baseConfig, simplexBootGraceSec } : baseConfig;
  const service = new KeeperMeshService(config);

  let stopped = false;
  let tickInFlight = false;
  let wsHandle: WsSubscriptionHandle | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  try {
    await service.ensureBootstrapped();
    if (service.transport.client.mode === "gateway") {
      wsHandle = service.transport.subscribeMarginAndOracleEvents((pk) => {
        service.transport.trackMarginAccount(pk);
      });
    }
    if (runInitialTick) {
      await service.tickOnce({ forceOracle: true });
    }
  } catch {
    // Allow lazy retry on periodic tick if gateway is booting concurrently
  }

  timer = setInterval(() => {
    if (stopped || tickInFlight) return;
    tickInFlight = true;
    service
      .tickOnce()
      .catch(() => {
        // Recorded in service.lastError
      })
      .finally(() => {
        tickInFlight = false;
      });
  }, config.tickMs);

  return {
    service,
    tickOnce: (opts) => service.tickOnce(opts),
    triggerPriceShock: async (feedId, shock) => {
      await service.ensureBootstrapped();
      if (shock.targetPriceMicro !== undefined) {
        service.oracleProvider.gbm.setPriceOverride(feedId, shock.targetPriceMicro);
      } else if (shock.shockBps !== undefined) {
        service.oracleProvider.gbm.applyShockBps(feedId, shock.shockBps);
      }
      service.oracleProvider.setMode("shock");
      return service.tickOnce({ forceOracle: true });
    },
    submitAceOperations: async (ops, atomicBundle = true) => {
      for (const op of ops) {
        service.aceSequencer.enqueue(op);
      }
      return service.transport.flushAceSequencer(service.aceSequencer, atomicBundle);
    },
    proposeDcrOutcome: (params) => service.proposeDcrOutcome(params),
    challengeDcrProposal: (params) => service.challengeDcrProposal(params),
    finalizeDcrResolution: (params) => service.finalizeDcrResolution(params),
    getStats: () => service.getStats(),
    stop: async () => {
      if (stopped) return;
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (wsHandle) {
        wsHandle.close();
        wsHandle = null;
      }
    },
  };
}

if (import.meta.main) {
  const handle = await startKeeperMesh();
  const stats = handle.getStats();
  console.log(
    `[keeper-mesh] started (gateway=${handle.service.config.gatewayUrl}, tickMs=${handle.service.config.tickMs}, simplexGraceSec=${handle.service.simplexBootGraceSec}, rss=${stats.rssMb}MB, slot=${stats.lastSlot})`,
  );

  const shutdown = async () => {
    await handle.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
