import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { Keypair, PublicKey } from "@solana/web3.js";
import {
  ASSET_USDC,
  DISC_MARGIN_ACCOUNT,
  DISC_MARKET_STATE,
  DISC_ORDERBOOK_SLAB,
  INSTRUMENT_BINARY_OUTCOME,
  INSTRUMENT_LINEAR_PERP,
  MARGIN_ACCOUNT_SIZE,
  MARKET_STATE_SIZE,
  MARKET_STATUS_ACTIVE,
  MeridianClient,
  ONE_Q64,
  ORDERBOOK_SLAB_SIZE,
  ORDER_FLAG_ACTIVE,
  ORDER_FLAG_IS_BID,
  ORDER_FLAG_ORACLE_PEGGED,
  ORDER_FLAG_RPI,
  ORDER_FLAG_SYNTHETIC_NO,
  PROGRAM_ID,
  SLAB_OFFSET_ORDERS,
  base64ToBytes,
  bytesToBase64,
  decodeMarginAccount,
  decodeMarketState,
  decodeSlabHeader,
  deriveMarginAccountPda,
  encodeBatchUpdateMarketIx,
  hashSha256,
  hexToBytes,
  pubkeyPrefixU64,
  type CancelOrderArgs,
  type ExecuteHybridTradeArgs,
  type GatewayMarginResponse,
  type GatewayMarketBookResponse,
  type GatewayMarketDto,
  type GatewayRestingOrderDto,
  type GatewayWsFrame,
  type PlaceMakerOrderArgs,
  type WsChannelTopic,
  type WsSubscriptionHandle,
} from "@meridian/sdk";
import {
  DEFAULT_QUOTER_PARAMS,
  computeBinaryQuotes,
  computeBlackScholesScoreZ,
  computeCrossMarginGroupDeltaHedge,
  computePerpLadderQuotes,
  estimatePerpSideInitMarginMicro,
  floatToScoreQ64,
  q64MicroUsdcToUsd,
  q64ToFloat,
  type BinaryDeltaExposureInput,
  type GroupDeltaHedgeResult,
  type PerpMarginBudgetParams,
  type QuoterRiskParams,
} from "./quoter.js";
import { MlpAsQuoter, type MlpAsQuoterConfig } from "./mlp_as_quoter.js";
import { RfqMakerQuoter, type RfqQuoterConfig } from "./rfq_quoter.js";
import { KeeperCrankScheduler, type KeeperPlannerOptions } from "./keeper_crank.js";

export type MmBotMode = "gateway" | "standalone" | "rpc";

export interface MmBotConfig {
  mode?: MmBotMode;
  gatewayUrl?: string;
  rpcUrl?: string;
  programId?: PublicKey | string;
  lookupTableAddress?: PublicKey | string;
  keypair?: Keypair;
  tickMs?: number;
  enableWs?: boolean;
  enableCrossHedgeTakes?: boolean;
  crossHedgeMinGapLots?: bigint;
  enableAmmArbTake?: boolean;
  /** Gate 3.8 Invention #3A: Enable optional `ORDER_FLAG_RPI` inside-spread retail quotes */
  enableRpiQuotes?: boolean;
  cancelOnShutdown?: boolean;
  requoteMaxAgeMs?: number;
  riskParams?: Partial<QuoterRiskParams>;
  /** Stage 3B: Optional `mLP` Avellaneda-Stoikov quoter instance or config override */
  mlpAsQuoter?: MlpAsQuoter;
  mlpAsConfig?: Partial<MlpAsQuoterConfig>;
  /** Stage 3B: Optional authorized Maker RFQ Ed25519 quoter instance or config override */
  rfqQuoter?: RfqMakerQuoter;
  rfqConfig?: Partial<RfqQuoterConfig>;
  /** Stage 3B: Optional institutional keeper crank scheduler instance or config override */
  keeperScheduler?: KeeperCrankScheduler;
  keeperConfig?: Partial<KeeperPlannerOptions>;
  client?: MeridianClient;
  silent?: boolean;
}

export interface MarketQuoteTelemetry {
  marketId: number;
  symbol: string;
  fairOrMarkDisplay: string;
  bidLevels: number;
  askLevels: number;
  cancelsSent: number;
  postsSent: number;
  takesSent: number;
  lastTxSignature?: string;
  lastWireBytes?: number;
}

export interface MmTickSummary {
  tickNumber: number;
  timestampMs: number;
  mode: MmBotMode;
  marketsProcessed: number;
  txSubmitted: number;
  txFailed: number;
  spanHealthInitBps: number;
  spanHealthMaintBps: number;
  conservationOk: boolean;
  groupHedges: GroupDeltaHedgeResult[];
  marketTelemetry: MarketQuoteTelemetry[];
  rssMb: number;
  lastError?: string;
}

export interface MmBotStatus {
  running: boolean;
  mode: MmBotMode;
  makerPubkey: string;
  marginPubkey: string;
  enableRpiQuotes: boolean;
  tickCount: number;
  totalTxSubmitted: number;
  totalTxFailed: number;
  lastTick: MmTickSummary | null;
  rssMb: number;
}

export interface MmBotHandle {
  stop: () => Promise<void>;
  tickOnce: () => Promise<MmTickSummary>;
  getStatus: () => MmBotStatus;
}

export const MAX_BATCH_OPS = 16;
export const MAX_PERP_SLOTS = 4;
export const MAX_OUTCOME_SLOTS = 8;
/** Keep core subaccount 0 at <= 6 total markets (`MAX_PAIR_EXTRA_MARKETS + 2`) so 2-leg `0x46 AtomicPairFlow` always fits within 4 extraMarkets. */
export const MAX_CORE_SUB0_MARKETS = 6;

export interface BatchUpdateChunk {
  cancels: CancelOrderArgs[];
  posts: PlaceMakerOrderArgs[];
  takes: ExecuteHybridTradeArgs[];
}

/**
 * Split a market's `0x41 BatchUpdateMarket` operations into clean `<= maxOpsPerBatch` (`<= 16`)
 * chunks while strictly preserving Phase 1 (all cancels) -> Phase 2 (all posts) -> Phase 3 (all takes)
 * ordering so zero stale orders leak and newly posted PostOnly orders never cross uncanceled stale quotes.
 */
export function chunkBatchUpdateOps(params: {
  cancels: readonly CancelOrderArgs[];
  posts: readonly PlaceMakerOrderArgs[];
  takes?: readonly ExecuteHybridTradeArgs[];
  maxOpsPerBatch?: number;
}): BatchUpdateChunk[] {
  const limit = Math.max(1, Math.min(MAX_BATCH_OPS, Math.floor(params.maxOpsPerBatch ?? MAX_BATCH_OPS)));
  const cancels = params.cancels;
  const posts = params.posts;
  const takes = params.takes ?? [];

  if (cancels.length === 0 && posts.length === 0 && takes.length === 0) {
    return [];
  }

  const chunks: BatchUpdateChunk[] = [];
  let cIdx = 0;
  let pIdx = 0;
  let tIdx = 0;

  // Phase 1: Drain ALL cancels first. Only pack posts/takes into the FINAL cancel chunk
  // once zero stale cancels remain (guarantees zero self-crossing on PostOnly!).
  while (cIdx < cancels.length) {
    const remCancels = cancels.length - cIdx;
    if (remCancels > limit) {
      chunks.push({
        cancels: cancels.slice(cIdx, cIdx + limit),
        posts: [],
        takes: [],
      });
      cIdx += limit;
    } else {
      const cSlice = cancels.slice(cIdx);
      cIdx = cancels.length;
      let remCap = limit - cSlice.length;
      const pSlice = remCap > 0 && pIdx < posts.length ? posts.slice(pIdx, pIdx + remCap) : [];
      pIdx += pSlice.length;
      remCap -= pSlice.length;
      const tSlice =
        pIdx >= posts.length && remCap > 0 && tIdx < takes.length
          ? takes.slice(tIdx, tIdx + remCap)
          : [];
      tIdx += tSlice.length;
      chunks.push({
        cancels: cSlice,
        posts: pSlice,
        takes: tSlice,
      });
    }
  }

  // Phase 2: Drain remaining posts (packing takes into the final post chunk if room permits).
  while (pIdx < posts.length) {
    const pSlice = posts.slice(pIdx, pIdx + limit);
    pIdx += pSlice.length;
    const remCap = limit - pSlice.length;
    const tSlice =
      pIdx >= posts.length && remCap > 0 && tIdx < takes.length
        ? takes.slice(tIdx, tIdx + remCap)
        : [];
    tIdx += tSlice.length;
    chunks.push({
      cancels: [],
      posts: pSlice,
      takes: tSlice,
    });
  }

  // Phase 3: Drain any remaining takes.
  while (tIdx < takes.length) {
    const tSlice = takes.slice(tIdx, tIdx + limit);
    tIdx += tSlice.length;
    chunks.push({
      cancels: [],
      posts: [],
      takes: tSlice,
    });
  }

  return chunks;
}

export interface SubaccountAssignableMarket {
  marketId: number;
  instrumentKind: number;
  marketStatus: number;
  pythLazerFeedId?: number;
  lastLazerTsUs?: string;
  emergencyVoided?: boolean;
  microSlab?: { isolated?: boolean; graduated?: boolean; emergencyVoided?: boolean };
  simplex?: { groupId?: number; nOutcomes?: number; initMask?: number; emergencyVoid?: boolean };
  equation?: { eqOp?: number };
  fundingRate?: unknown;
}

/**
 * V6.2 Quoting Readiness Gate: skips voided markets, unsynced permissionless Pyth markets
 * (`lastLazerTsUs === "0"` before `FIRST_ORACLE_SYNCED`), and partially initialized Simplex clusters.
 */
export function isMarketQuotingReady(m: SubaccountAssignableMarket): boolean {
  if (m.marketStatus !== MARKET_STATUS_ACTIVE) return false;
  if (m.emergencyVoided || m.microSlab?.emergencyVoided || m.simplex?.emergencyVoid) {
    return false;
  }
  const isCommunity = m.marketId >= 0x8000 || isPreGraduationIsolatedMicroSlab(m);
  if (isCommunity) {
    if (m.pythLazerFeedId !== undefined && m.pythLazerFeedId > 0 && m.lastLazerTsUs === "0") {
      return false;
    }
    if (
      m.instrumentKind === INSTRUMENT_BINARY_OUTCOME &&
      m.simplex &&
      (m.simplex.nOutcomes ?? 0) >= 2 &&
      m.simplex.initMask !== undefined
    ) {
      const fullMask = (1 << m.simplex.nOutcomes!) - 1;
      if (m.simplex.initMask !== fullMask) {
        return false;
      }
    }
  }
  return true;
}

function isPreGraduationIsolatedMicroSlab(m: SubaccountAssignableMarket): boolean {
  return (
    (Boolean(m.microSlab?.isolated) && !Boolean(m.microSlab?.graduated)) ||
    (m.marketId >= 0x8000 && !Boolean(m.microSlab?.graduated))
  );
}

function isSimplexClusterBinary(m: SubaccountAssignableMarket): boolean {
  if (m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME || !m.simplex) return false;
  return (m.simplex.nOutcomes ?? 0) > 0 || (m.simplex.groupId ?? 0) > 0;
}

function isNonFundingEquationPerp(m: SubaccountAssignableMarket): boolean {
  if (m.instrumentKind !== INSTRUMENT_LINEAR_PERP || !m.equation) return false;
  // `eqOp === 5` (`EQ_OP_FUNDING_RATE_EMA`) stays in core sub0 alongside its source perp (`#8 SOL-FUND-SWAP`)
  return m.equation.eqOp !== 5 && !m.fundingRate;
}

/**
 * Deterministically route active markets across `MarginAccount` subaccounts so each
 * subaccount stays strictly within `MAX_PERP_SLOTS = 4` active perp slots and `MAX_OUTCOME_SLOTS = 8`
 * active binary outcome slots, while keeping core subaccount 0 at `<= MAX_CORE_SUB0_MARKETS = 6`
 * (`MAX_PAIR_EXTRA_MARKETS + 2`) for `0x46 AtomicPairFlow`, routing Simplex clusters & non-funding
 * Rational Equation perps cleanly onto dedicated subaccount `>= 1`, and isolating pre-graduation
 * Micro-Slabs (`marketId >= 0x8000`) onto their own dedicated USDC-only subaccount `marketId & 0xffff`
 * (strict Gate 5 `#7` R1 Isolation + exact parity with `genesis.ts`).
 */
export function assignMarketSubaccounts(
  markets: readonly SubaccountAssignableMarket[]
): Map<number, number> {
  const corePerps: SubaccountAssignableMarket[] = [];
  const coreBinaries: SubaccountAssignableMarket[] = [];
  const specializedPerps: SubaccountAssignableMarket[] = [];
  const specializedBinaries: SubaccountAssignableMarket[] = [];
  const isolatedMicroPerps: SubaccountAssignableMarket[] = [];
  const isolatedMicroBinaries: SubaccountAssignableMarket[] = [];

  for (const m of markets) {
    if (!isMarketQuotingReady(m)) continue;
    if (isPreGraduationIsolatedMicroSlab(m)) {
      if (m.instrumentKind === INSTRUMENT_LINEAR_PERP) {
        isolatedMicroPerps.push(m);
      } else if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        isolatedMicroBinaries.push(m);
      }
      continue;
    }
    if (m.instrumentKind === INSTRUMENT_LINEAR_PERP) {
      if (isNonFundingEquationPerp(m)) {
        specializedPerps.push(m);
      } else {
        corePerps.push(m);
      }
    } else if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
      if (isSimplexClusterBinary(m)) {
        specializedBinaries.push(m);
      } else {
        coreBinaries.push(m);
      }
    }
  }

  const byId = (a: SubaccountAssignableMarket, b: SubaccountAssignableMarket) =>
    a.marketId - b.marketId;
  corePerps.sort(byId);
  coreBinaries.sort(byId);
  specializedPerps.sort(byId);
  specializedBinaries.sort(byId);
  isolatedMicroPerps.sort(byId);
  isolatedMicroBinaries.sort(byId);

  const counts = new Map<number, { perps: number; outcomes: number }>();
  const getCount = (subId: number) => {
    let c = counts.get(subId);
    if (!c) {
      c = { perps: 0, outcomes: 0 };
      counts.set(subId, c);
    }
    return c;
  };
  const canPlace = (subId: number, isPerp: boolean): boolean => {
    const c = getCount(subId);
    if (subId === 0 && c.perps + c.outcomes >= MAX_CORE_SUB0_MARKETS) {
      return false;
    }
    return isPerp ? c.perps < MAX_PERP_SLOTS : c.outcomes < MAX_OUTCOME_SLOTS;
  };
  const place = (marketId: number, isPerp: boolean, minSubId: number, out: Map<number, number>) => {
    let subId = minSubId;
    while (!canPlace(subId, isPerp)) {
      subId += 1;
    }
    const c = getCount(subId);
    if (isPerp) {
      c.perps += 1;
    } else {
      c.outcomes += 1;
    }
    out.set(marketId, subId);
  };

  const assignment = new Map<number, number>();
  // Place core perps & core binaries first (keeping sub0 <= MAX_CORE_SUB0_MARKETS = 6 & <= 4 perps)
  for (const m of corePerps) {
    place(m.marketId, true, 0, assignment);
  }
  for (const m of coreBinaries) {
    place(m.marketId, false, 0, assignment);
  }
  // Route specialized Equation perps & Simplex cluster binaries onto dedicated subaccount >= 1
  for (const m of specializedPerps) {
    place(m.marketId, true, 1, assignment);
  }
  for (const m of specializedBinaries) {
    place(m.marketId, false, 1, assignment);
  }
  // Route each pre-graduation isolated Micro-Slab (Perp AND Binary/Simplex) onto its own dedicated USDC-only subaccount (`marketId & 0xffff`)
  for (const m of isolatedMicroPerps) {
    assignment.set(m.marketId, m.marketId & 0xffff);
  }
  for (const m of isolatedMicroBinaries) {
    assignment.set(m.marketId, m.marketId & 0xffff);
  }
  return assignment;
}

interface SubaccountState {
  subaccountId: number;
  marginPubkey: PublicKey;
  marginPubkeyB58: string;
  marginPrefixHex: string;
  initialized: boolean;
  funded: boolean;
  usdcBalanceMicro: bigint;
  solLamports: bigint;
  jitosolLamports: bigint;
  lockedOrderUsdcMicro: bigint;
  perpInvByMarket: Map<number, bigint>;
  outcomeNetYesByMarket: Map<number, bigint>;
  activeMarginMarketIds: Set<number>;
  marginResp: GatewayMarginResponse | null;
}

const RPC_RETRYABLE_PATTERN =
  /429|Too Many Requests|Blockhash not found|block height exceeded|ECONNRESET|ETIMEDOUT|fetch failed|Node is behind/i;

function isRetryableRpcError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return RPC_RETRYABLE_PATTERN.test(msg);
}

async function withRpcRetry<T>(
  fn: () => Promise<T>,
  maxAttempts = 4,
  baseDelayMs = 600
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= maxAttempts || !isRetryableRpcError(err)) {
        throw err;
      }
      const delayMs = baseDelayMs * Math.pow(2, attempt - 1);
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

interface MarketCacheEntry {
  baseGlobalTick: bigint;
  tickSizeMicroUsdc: number;
  subaccountId: number;
  lastQuotedAtMs: number;
  lastAnchorPrice: number;
  lastNetInventory: bigint;
  openOrders: CancelOrderArgs[];
}

interface StandaloneSimMarket {
  marketId: number;
  symbol: string;
  instrumentKind: 0 | 1;
  riskGroupId: number;
  markPriceQ64: bigint;
  parametricStrikeQ64: bigint;
  ammScoreZQ64: bigint;
  ammDynamicFeeBps: number;
  baseGlobalTick: bigint;
  tickSizeMicroUsdc: number;
  tauRemSec: number;
  netPerpLots: bigint;
  netYesLots: bigint;
  comparisonOp?: number;
  orPmAmm?: { enabled: boolean; sigmaBps: number; zOffsetQ64: string };
}

const GENESIS_KERNEL_NOW_SEC = 1_700_000_000;
const TEXT_ENCODER = new TextEncoder();

export interface MmDevnetManifest {
  programId: string;
  rpcUrl?: string;
  lookupTableAddress?: string;
  markets?: Array<{ marketId: number; symbol: string; marketPda: string; slabPda: string; vaultPda: string }>;
}

export function loadMmDevnetManifest(explicitPath?: string): MmDevnetManifest | null {
  const candidates = [
    explicitPath,
    process.env.MERIDIAN_DEVNET_MANIFEST,
    resolve(import.meta.dir, "..", "..", "..", "deployments", "devnet.json"),
    resolve(process.cwd(), "deployments", "devnet.json"),
  ].filter((p): p is string => Boolean(p && p.length > 0));

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const parsed = JSON.parse(readFileSync(p, "utf8").replace(/^\uFEFF/, "")) as MmDevnetManifest;
      if (parsed && typeof parsed.programId === "string" && parsed.programId.length >= 32) {
        return parsed;
      }
    } catch {
      // try next path
    }
  }
  return null;
}

function tryLoadSolanaJsonKeypair(path: string): Keypair | null {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 64) {
      return Keypair.fromSecretKey(Uint8Array.from(parsed as number[]));
    }
    if (Array.isArray(parsed) && parsed.length === 32) {
      return Keypair.fromSeed(Uint8Array.from(parsed as number[]));
    }
  } catch {
    // ignore missing or malformed keypair file
  }
  return null;
}

/**
 * Derive the MM maker keypair:
 * - Explicit `Keypair` override
 * - In `rpc` mode: `DEVNET_MM_KEYPAIR` (JSON keypair file path or hex), then `MM_SECRET_HEX`,
 *   then `SOLANA_KEYPAIR_PATH` / WSL `~/.config/solana/id.json`
 * - In `gateway` / `standalone` mode: `MM_SECRET_HEX`, or deterministic Genesis keypair
 *   (`sha256("MERIDIAN_GENESIS_V1:MM_GENESIS_MAKER")`).
 */
export function resolveMmMakerKeypair(explicit?: Keypair, mode: MmBotMode = "gateway"): Keypair {
  if (explicit) return explicit;
  const devnetMmEnv = process.env.DEVNET_MM_KEYPAIR?.trim();
  if (devnetMmEnv) {
    const fromFile = tryLoadSolanaJsonKeypair(devnetMmEnv);
    if (fromFile) return fromFile;
    if (/^(0x)?[0-9a-fA-F]{64,128}$/.test(devnetMmEnv)) {
      const raw = hexToBytes(devnetMmEnv);
      return raw.length === 64 ? Keypair.fromSecretKey(raw) : Keypair.fromSeed(raw);
    }
  }
  const envHex = process.env.MM_SECRET_HEX;
  if (envHex && envHex.trim().length > 0) {
    const raw = hexToBytes(envHex.trim());
    if (raw.length === 32) return Keypair.fromSeed(raw);
    if (raw.length === 64) return Keypair.fromSecretKey(raw);
    throw new Error(`Invalid MM_SECRET_HEX byte length: expected 32 or 64, got ${raw.length}`);
  }
  if (mode === "rpc") {
    for (const candidate of [
      process.env.SOLANA_KEYPAIR_PATH?.trim(),
      "",
      "",
      join(homedir(), ".config", "solana", "id.json"),
    ].filter((p): p is string => Boolean(p && p.length > 0))) {
      const kp = tryLoadSolanaJsonKeypair(candidate);
      if (kp) return kp;
    }
  }
  const seed = hashSha256(TEXT_ENCODER.encode("MERIDIAN_GENESIS_V1:MM_GENESIS_MAKER"));
  return Keypair.fromSeed(seed);
}

function normalizePrefixHex(prefix: bigint): string {
  return `0x${prefix.toString(16).toLowerCase()}`;
}

function computeEffectiveTauSec(market: GatewayMarketDto): number {
  if (market.expiryTsS <= 0) return 86_400;
  const wallNowSec = Math.floor(Date.now() / 1000);
  if (market.expiryTsS > wallNowSec) {
    return Math.max(60, market.expiryTsS - wallNowSec);
  }
  // When running against genesis markets anchored at 1_700_000_000s, measure relative to anchor
  return Math.max(60, market.expiryTsS - GENESIS_KERNEL_NOW_SEC);
}

export class MeridianMmBot {
  private readonly mode: MmBotMode;
  private readonly client: MeridianClient;
  private readonly keypair: Keypair;
  private readonly marginPubkey: PublicKey;
  private readonly marginPubkeyB58: string;
  private readonly marginPrefixHex: string;
  private readonly tickMs: number;
  private readonly enableWs: boolean;
  private readonly enableCrossHedgeTakes: boolean;
  private readonly crossHedgeMinGapLots: bigint;
  private readonly enableAmmArbTake: boolean;
  private readonly enableRpiQuotes: boolean;
  private readonly cancelOnShutdown: boolean;
  private readonly requoteMaxAgeMs: number;
  private readonly risk: QuoterRiskParams;
  private readonly silent: boolean;
  private readonly mlpAsQuoter: MlpAsQuoter;
  private readonly rfqQuoter: RfqMakerQuoter;
  private readonly keeperScheduler: KeeperCrankScheduler;

  private readonly marketCache = new Map<number, MarketCacheEntry>();
  private readonly latestGroupSpotsUsd = new Map<number, number>();
  private wsHandle: WsSubscriptionHandle | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private ticking = false;
  private stopped = false;

  private nextClientOrderId = 900_000n;
  private tickCount = 0;
  private totalTxSubmitted = 0;
  private totalTxFailed = 0;
  private lastTick: MmTickSummary | null = null;

  private readonly standaloneMarkets: StandaloneSimMarket[];
  private rpcAltResolved = false;
  private rpcMarketPdaCache: PublicKey[] = [];
  private rpcMarketPdaCacheAtMs = 0;

  constructor(config: MmBotConfig = {}) {
    this.mode = config.mode ?? "gateway";
    this.keypair = resolveMmMakerKeypair(config.keypair, this.mode);
    const devnetManifest = this.mode === "rpc" ? loadMmDevnetManifest() : null;
    const effectiveProgramId = config.programId
      ? typeof config.programId === "string"
        ? new PublicKey(config.programId)
        : config.programId
      : this.mode === "rpc" && (process.env.MERIDIAN_PROGRAM_ID || devnetManifest?.programId)
        ? new PublicKey(process.env.MERIDIAN_PROGRAM_ID ?? devnetManifest!.programId)
        : PROGRAM_ID;
    const effectiveAltStr = config.lookupTableAddress
      ? typeof config.lookupTableAddress === "string"
        ? config.lookupTableAddress
        : config.lookupTableAddress.toBase58()
      : this.mode === "rpc"
        ? process.env.MERIDIAN_ALT_ADDRESS ?? devnetManifest?.lookupTableAddress
        : undefined;

    this.client =
      config.client ??
      new MeridianClient({
        mode: this.mode === "rpc" ? "rpc" : "gateway",
        programId: effectiveProgramId,
        gatewayUrl: config.gatewayUrl ?? "http://localhost:4000",
        rpcUrl:
          config.rpcUrl ??
          process.env.SOLANA_RPC_URL ??
          devnetManifest?.rpcUrl ??
          "https://api.devnet.solana.com",
        lookupTableAddresses: effectiveAltStr ? [new PublicKey(effectiveAltStr)] : [],
        requestTimeoutMs: this.mode === "rpc" ? 20_000 : 5_000,
      });

    const marginPda = deriveMarginAccountPda(this.keypair.publicKey, 0, this.client.programId).address;
    this.marginPubkey = marginPda;
    this.marginPubkeyB58 = marginPda.toBase58();
    this.marginPrefixHex = normalizePrefixHex(pubkeyPrefixU64(marginPda));

    this.tickMs = Math.max(25, config.tickMs ?? 500);
    this.enableWs = config.enableWs ?? this.mode === "gateway";
    this.enableCrossHedgeTakes = config.enableCrossHedgeTakes ?? true;
    this.crossHedgeMinGapLots = config.crossHedgeMinGapLots ?? 5n;
    this.enableAmmArbTake = config.enableAmmArbTake ?? false;
    const envRpi = process.env.MM_ENABLE_RPI?.trim().toLowerCase();
    this.enableRpiQuotes =
      config.enableRpiQuotes ??
      config.riskParams?.enableRpiQuotes ??
      (envRpi === "1" || envRpi === "true");
    this.cancelOnShutdown = config.cancelOnShutdown ?? false;
    this.requoteMaxAgeMs = config.requoteMaxAgeMs ?? (this.mode === "rpc" ? 60_000 : 5_000);
    this.silent = config.silent ?? false;

    this.risk = {
      ...DEFAULT_QUOTER_PARAMS,
      ...(config.riskParams ?? {}),
    };
    this.mlpAsQuoter = config.mlpAsQuoter ?? new MlpAsQuoter(config.mlpAsConfig);
    this.rfqQuoter = config.rfqQuoter ?? new RfqMakerQuoter(this.keypair, config.rfqConfig);
    this.keeperScheduler = config.keeperScheduler ?? new KeeperCrankScheduler(config.keeperConfig);

    // Bounded simulated market set for offline `--standalone` verification & soak tests
    this.standaloneMarkets = [
      {
        marketId: 1,
        symbol: "SOL-PERP",
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 0,
        markPriceQ64: 185_000_000n << 64n,
        parametricStrikeQ64: 0n,
        ammScoreZQ64: 0n,
        ammDynamicFeeBps: 0,
        baseGlobalTick: 13_504n,
        tickSizeMicroUsdc: 10_000,
        tauRemSec: 0,
        netPerpLots: 0n,
        netYesLots: 0n,
      },
      {
        marketId: 2,
        symbol: "BTC-PERP",
        instrumentKind: INSTRUMENT_LINEAR_PERP,
        riskGroupId: 1,
        markPriceQ64: 95_000_000_000n << 64n,
        parametricStrikeQ64: 0n,
        ammScoreZQ64: 0n,
        ammDynamicFeeBps: 0,
        baseGlobalTick: 90_000n,
        tickSizeMicroUsdc: 1_000_000,
        tauRemSec: 0,
        netPerpLots: 0n,
        netYesLots: 0n,
      },
      {
        marketId: 3,
        symbol: "SOL-200-24H",
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        riskGroupId: 0,
        markPriceQ64: (ONE_Q64 * 42n) / 100n,
        parametricStrikeQ64: 200_000_000n << 64n,
        ammScoreZQ64: -((ONE_Q64 * 20n) / 100n),
        ammDynamicFeeBps: 15,
        baseGlobalTick: 0n,
        tickSizeMicroUsdc: 100,
        tauRemSec: 85 * 86_400,
        netPerpLots: 0n,
        netYesLots: 600n, // Deliberate SOL binary exposure so cross-margin hedge triggers cleanly
        orPmAmm: { enabled: true, sigmaBps: 8_000, zOffsetQ64: "0" },
      },
      {
        marketId: 4,
        symbol: "FOMC-CUT25",
        instrumentKind: INSTRUMENT_BINARY_OUTCOME,
        riskGroupId: 2,
        markPriceQ64: (ONE_Q64 * 64n) / 100n,
        parametricStrikeQ64: 0n,
        ammScoreZQ64: (ONE_Q64 * 36n) / 100n,
        ammDynamicFeeBps: 12,
        baseGlobalTick: 0n,
        tickSizeMicroUsdc: 100,
        tauRemSec: 604_800,
        netPerpLots: 0n,
        netYesLots: -350n,
      },
    ];
  }

  public start(): void {
    if (this.running) return;
    this.stopped = false;
    this.running = true;

    if (this.mode === "gateway" && this.enableWs) {
      this.connectWebSocket();
    }

    // Immediate first tick followed by fixed interval cadence
    void this.tickOnce().catch((err) => {
      if (!this.silent) {
        console.error("[mm-bot] initial tick error:", err instanceof Error ? err.message : String(err));
      }
    });

    this.timer = setInterval(() => {
      if (!this.running || this.ticking) return;
      void this.tickOnce().catch((err) => {
        if (!this.silent) {
          console.error("[mm-bot] interval tick error:", err instanceof Error ? err.message : String(err));
        }
      });
    }, this.tickMs);
  }

  public async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;

    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }

    if (this.wsHandle !== null) {
      this.wsHandle.close();
      this.wsHandle = null;
    }

    if (this.cancelOnShutdown && this.mode === "gateway") {
      await Promise.race([
        this.cancelAllKnownQuotes().catch(() => undefined),
        new Promise<void>((resolve) => setTimeout(resolve, 750)),
      ]);
    }
  }

  public getStatus(): MmBotStatus {
    return {
      running: this.running,
      mode: this.mode,
      makerPubkey: this.keypair.publicKey.toBase58(),
      marginPubkey: this.marginPubkeyB58,
      enableRpiQuotes: this.enableRpiQuotes,
      tickCount: this.tickCount,
      totalTxSubmitted: this.totalTxSubmitted,
      totalTxFailed: this.totalTxFailed,
      lastTick: this.lastTick,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
    };
  }

  public getMlpAsQuoter(): MlpAsQuoter {
    return this.mlpAsQuoter;
  }

  public getRfqQuoter(): RfqMakerQuoter {
    return this.rfqQuoter;
  }

  public getKeeperScheduler(): KeeperCrankScheduler {
    return this.keeperScheduler;
  }

  public async tickOnce(): Promise<MmTickSummary> {
    if (this.ticking) {
      if (this.lastTick) return this.lastTick;
    }
    this.ticking = true;
    try {
      this.tickCount += 1;
      const summary =
        this.mode === "standalone"
          ? this.runStandaloneTick(this.tickCount)
          : await this.runLiveTick(this.tickCount);
      this.lastTick = summary;
      return summary;
    } finally {
      this.ticking = false;
    }
  }

  private connectWebSocket(): void {
    try {
      const topics: WsChannelTopic[] = ["oracle:lazer", `margin:${this.marginPubkeyB58}`];
      this.wsHandle = this.client.subscribe(
        topics,
        (frame: GatewayWsFrame) => {
          if (frame.type === "oracle" && frame.data && typeof frame.data === "object") {
            const payload = frame.data as Record<string, unknown>;
            const feeds = payload.feeds;
            if (Array.isArray(feeds)) {
              for (const f of feeds) {
                if (f && typeof f === "object") {
                  const feedObj = f as Record<string, unknown>;
                  const feedId = Number(feedObj.feedId ?? 0);
                  const priceMicro = Number(feedObj.priceMicroUsdc ?? 0);
                  if (feedId === 6 && priceMicro > 0) {
                    this.latestGroupSpotsUsd.set(0, priceMicro / 1_000_000);
                  } else if (feedId === 1 && priceMicro > 0) {
                    this.latestGroupSpotsUsd.set(1, priceMicro / 1_000_000);
                  }
                }
              }
            }
          }
        },
        () => {
          // Non-fatal WS disconnect; HTTP polling loop remains authoritative
        }
      );
    } catch {
      // Gateway WS unavailable; polling continues safely
    }
  }

  private async cancelAllKnownQuotes(): Promise<void> {
    for (const [marketId, cache] of this.marketCache.entries()) {
      if (cache.openOrders.length === 0) continue;
      const chunks = chunkBatchUpdateOps({
        cancels: cache.openOrders,
        posts: [],
        maxOpsPerBatch: MAX_BATCH_OPS,
      });
      for (const chunk of chunks) {
        await this.client
          .batchUpdateMarket(
            {
              submitter: this.keypair.publicKey,
              subaccountId: cache.subaccountId,
              marketId,
              cancels: chunk.cancels,
            },
            { signers: [this.keypair], aceOrdered: true }
          )
          .catch(() => undefined);
      }
      cache.openOrders = [];
    }
  }

  private runStandaloneTick(tickNumber: number): MmTickSummary {
    // Deterministic micro-oscillation in SOL spot & FOMC score so standalone smoke tests observe live adaptive quoting
    const phase = (tickNumber % 8) - 4;
    const solSpot = 185 + phase * 1.25;
    this.standaloneMarkets[0]!.markPriceQ64 = BigInt(Math.round(solSpot * 1_000_000)) << 64n;
    const tauSolSec = this.standaloneMarkets[2]!.tauRemSec;
    const zSol = computeBlackScholesScoreZ({
      spotUsd: solSpot,
      strikeUsd: 200,
      tauRemSec: tauSolSec,
      annualVol: this.risk.annualVol,
    });
    this.standaloneMarkets[2]!.ammScoreZQ64 = floatToScoreQ64(zSol);

    const outcomes: BinaryDeltaExposureInput[] = [];
    const groupSpots = new Map<number, number>([
      [0, solSpot],
      [1, 95_000],
      [2, 1.0],
    ]);

    for (const m of this.standaloneMarkets) {
      if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        outcomes.push({
          marketId: m.marketId,
          riskGroupId: m.riskGroupId,
          netYesLots: m.netYesLots,
          ammScoreZQ64: m.ammScoreZQ64,
          spotUsd: groupSpots.get(m.riskGroupId) ?? 0,
          tauRemSec: m.tauRemSec,
          annualVol: this.risk.annualVol,
        });
      }
    }

    const groupHedges: GroupDeltaHedgeResult[] = [];
    const marketTelemetry: MarketQuoteTelemetry[] = [];
    let txSubmitted = 0;

    for (const m of this.standaloneMarkets) {
      const cache = this.marketCache.get(m.marketId) ?? {
        baseGlobalTick: m.baseGlobalTick,
        tickSizeMicroUsdc: m.tickSizeMicroUsdc,
        subaccountId: 0,
        lastQuotedAtMs: 0,
        lastAnchorPrice: 0,
        lastNetInventory: 0n,
        openOrders: [],
      };

      if (m.instrumentKind === INSTRUMENT_LINEAR_PERP) {
        const hedge = computeCrossMarginGroupDeltaHedge({
          riskGroupId: m.riskGroupId,
          outcomes,
          currentPerpLots: m.netPerpLots,
          defaultAnnualVol: this.risk.annualVol,
        });
        groupHedges.push(hedge);

        // Simulate partial fill converging perp inventory toward optimal SPAN hedge target
        if (hedge.hedgeGapLots !== 0n && Math.abs(Number(hedge.hedgeGapLots)) >= 1) {
          const step = hedge.hedgeGapLots > 0n ? 1n : -1n;
          m.netPerpLots += step;
        }

        const { plan, nextClientOrderId } = computePerpLadderQuotes({
          markPriceQ64: m.markPriceQ64,
          baseGlobalTick: m.baseGlobalTick,
          tickSizeMicroUsdc: m.tickSizeMicroUsdc,
          netPerpLots: m.netPerpLots,
          crossHedgeTargetPerpLots: hedge.targetHedgePerpLots,
          nextClientOrderId: this.nextClientOrderId,
          risk: this.risk,
          enableRpiQuotes: this.enableRpiQuotes,
        });
        this.nextClientOrderId = nextClientOrderId;

        const prevCancelCount = cache.openOrders.length;
        const chunks = chunkBatchUpdateOps({
          cancels: cache.openOrders,
          posts: plan.posts,
          maxOpsPerBatch: MAX_BATCH_OPS,
        });
        let totalWireBytes = 0;
        for (const chunk of chunks) {
          totalWireBytes += encodeBatchUpdateMarketIx({
            cancels: chunk.cancels,
            posts: chunk.posts,
            takes: chunk.takes,
          }).length;
        }

        cache.openOrders = plan.posts.map((p, idx) => ({
          orderSlotIdx: idx,
          orderId: p.clientId,
        }));
        cache.lastQuotedAtMs = Date.now();
        this.marketCache.set(m.marketId, cache);

        txSubmitted += chunks.length;
        this.totalTxSubmitted += chunks.length;
        const markDisplay =
          m.tickSizeMicroUsdc < 1_000_000
            ? `$${((plan.markTick * m.tickSizeMicroUsdc) / 1_000_000).toFixed(2)}`
            : `$${plan.markTick}`;
        marketTelemetry.push({
          marketId: m.marketId,
          symbol: m.symbol,
          fairOrMarkDisplay: markDisplay,
          bidLevels: plan.levels.filter((l) => l.bidQtyLots > 0n).length,
          askLevels: plan.levels.filter((l) => l.askQtyLots > 0n).length,
          cancelsSent: prevCancelCount,
          postsSent: plan.posts.length,
          takesSent: 0,
          lastTxSignature: `standalone-sim-${tickNumber}-${m.marketId}`,
          lastWireBytes: totalWireBytes,
        });
      } else {
        const spotUsd = groupSpots.get(m.riskGroupId) ?? 0;
        const { plan, nextClientOrderId } = computeBinaryQuotes({
          ammScoreZQ64: m.ammScoreZQ64,
          parametricStrikeQ64: m.parametricStrikeQ64,
          groupSpotQ64: spotUsd > 0 ? BigInt(Math.round(spotUsd * 1_000_000)) << 64n : undefined,
          tauRemSec: m.tauRemSec,
          ammDynamicFeeBps: m.ammDynamicFeeBps,
          netYesLots: m.netYesLots,
          nextClientOrderId: this.nextClientOrderId,
          risk: this.risk,
          enableAmmArbTake: this.enableAmmArbTake,
          orPmAmm: m.orPmAmm
            ? {
                enabled: m.orPmAmm.enabled,
                sigmaBps: m.orPmAmm.sigmaBps,
                zOffsetQ64: BigInt(m.orPmAmm.zOffsetQ64),
                comparisonOp: m.comparisonOp ?? 0,
              }
            : undefined,
          enableRpiQuotes: this.enableRpiQuotes,
        });
        this.nextClientOrderId = nextClientOrderId;

        const prevCancelCount = cache.openOrders.length;
        const takes = plan.optionalAmmArbTake ? [plan.optionalAmmArbTake] : [];
        const chunks = chunkBatchUpdateOps({
          cancels: cache.openOrders,
          posts: plan.posts,
          takes,
          maxOpsPerBatch: MAX_BATCH_OPS,
        });
        let totalWireBytes = 0;
        for (const chunk of chunks) {
          totalWireBytes += encodeBatchUpdateMarketIx({
            cancels: chunk.cancels,
            posts: chunk.posts,
            takes: chunk.takes,
          }).length;
        }
        cache.openOrders = plan.posts.map((p, idx) => ({
          orderSlotIdx: idx,
          orderId: p.clientId,
        }));
        cache.lastQuotedAtMs = Date.now();
        this.marketCache.set(m.marketId, cache);

        txSubmitted += chunks.length;
        this.totalTxSubmitted += chunks.length;
        marketTelemetry.push({
          marketId: m.marketId,
          symbol: m.symbol,
          fairOrMarkDisplay: `${plan.fairProbBps} bps (z*=${q64ToFloat(plan.reservationScoreZQ64).toFixed(3)})`,
          bidLevels: plan.levels.filter((l) => l.bidQtyLots > 0n).length,
          askLevels: plan.levels.filter((l) => l.askQtyLots > 0n).length,
          cancelsSent: prevCancelCount,
          postsSent: plan.posts.length,
          takesSent: takes.length,
          lastTxSignature: `standalone-sim-${tickNumber}-${m.marketId}`,
          lastWireBytes: totalWireBytes,
        });
      }
    }

    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));
    return {
      tickNumber,
      timestampMs: Date.now(),
      mode: "standalone",
      marketsProcessed: this.standaloneMarkets.length,
      txSubmitted,
      txFailed: 0,
      spanHealthInitBps: 24_500,
      spanHealthMaintBps: 26_200,
      conservationOk: true,
      groupHedges,
      marketTelemetry,
      rssMb,
    };
  }

  private async fetchRpcMarkets(): Promise<GatewayMarketDto[]> {
    const conn = this.client.connection;
    if (!conn) throw new Error("Solana RPC connection not initialized");
    const manifest = loadMmDevnetManifest();
    const nowMs = Date.now();
    let accounts: Array<{ pubkey: PublicKey; data: Uint8Array }> = [];

    // Discover market PDAs via `getProgramAccounts` at most once per 60s; refresh via cheap
    // `getMultipleAccountsInfo` in between so public Devnet RPC never rate-limits (429).
    if (this.rpcMarketPdaCache.length === 0 || nowMs - this.rpcMarketPdaCacheAtMs >= 60_000) {
      try {
        const discovered = await withRpcRetry(() =>
          conn.getProgramAccounts(this.client.programId, {
            commitment: "confirmed",
            filters: [{ dataSize: MARKET_STATE_SIZE }],
          })
        );
        this.rpcMarketPdaCache = discovered.map((item) => item.pubkey);
        this.rpcMarketPdaCacheAtMs = nowMs;
        accounts = discovered.map((item) => ({ pubkey: item.pubkey, data: item.account.data }));
      } catch (err) {
        // Fallback to manifest PDAs if getProgramAccounts is transiently rate-limited
        if (this.rpcMarketPdaCache.length === 0 && manifest?.markets?.length) {
          this.rpcMarketPdaCache = manifest.markets.map((m) => new PublicKey(m.marketPda));
          this.rpcMarketPdaCacheAtMs = nowMs;
        } else if (this.rpcMarketPdaCache.length === 0) {
          throw err;
        }
      }
    }

    if (accounts.length === 0 && this.rpcMarketPdaCache.length > 0) {
      const infos = await withRpcRetry(() =>
        conn.getMultipleAccountsInfo(this.rpcMarketPdaCache, "confirmed")
      );
      for (let i = 0; i < infos.length; i += 1) {
        const info = infos[i];
        if (!info) continue;
        accounts.push({ pubkey: this.rpcMarketPdaCache[i]!, data: info.data });
      }
    }

    const out: GatewayMarketDto[] = [];
    const decodedStates: ReturnType<typeof decodeMarketState>[] = [];
    for (const item of accounts) {
      const data = item.data;
      if (data.byteLength < MARKET_STATE_SIZE) continue;
      if (new DataView(data.buffer, data.byteOffset, 8).getBigUint64(0, true) !== DISC_MARKET_STATE) {
        continue;
      }
      const s = decodeMarketState(data);
      const manifestEntry = manifest?.markets?.find((m) => m.marketId === s.marketId);
      decodedStates.push(s);
      out.push({
        marketId: s.marketId,
        pubkey: item.pubkey.toBase58(),
        slabPubkey: s.orderbookSlab,
        usdcVaultPubkey: s.usdcVault,
        symbol: manifestEntry?.symbol ?? `MKT-${s.marketId}`,
        title: `Market #${s.marketId}`,
        instrumentKind: s.instrumentKind as 0 | 1 | 2,
        riskGroupId: s.riskGroupId,
        marketStatus: s.marketStatus,
        resolutionKind: s.resolutionKind,
        markPriceQ64: s.markPriceQ64.toString(),
        indexPriceQ64: s.indexPriceQ64.toString(),
        parametricStrikeQ64: s.parametricStrikeQ64.toString(),
        expiryTsS: Number(s.expiryTsS),
        ammScoreZQ64: s.ammScoreZQ64.toString(),
        ammLEffQ64: s.ammLEffQ64.toString(),
        ammL0Q64: s.ammL0Q64.toString(),
        ammDynamicFeeBps: s.ammFBaseBps,
        dEffMicroUsdc: s.dEffMicroUsdc.toString(),
        openInterestLots: s.openInterestLots.toString(),
        vaultConservationOk: true,
        totalVaultUsdcMicro: (s.vaultMintedPairsLots * 1_000_000n + s.restingBidCollateralMicro).toString(),
        comparisonOp: s.comparisonOp,
        tickSizeMicroUsdc: s.tickSizeMicroUsdc,
        isContingentPerp: s.isContingentPerp,
        contingentEventMarketId: s.contingentEventMarketId,
        contingentTriggerOutcome: s.contingentTriggerOutcome,
        contingentTargetPerpMarketId: s.contingentTargetPerpMarketId,
        isCommunity: s.marketId >= 0x8000 || s.isMicroSlab,
        pythLazerFeedId: s.pythLazerFeedId,
        lastLazerTsUs: s.lastLazerTsUs.toString(),
        emergencyVoided: s.isEmergencyVoided || s.simplexEmergencyVoid,
        equation: s.isEquationMarket
          ? {
              eqOp: s.eqOp,
              feedBId: s.eqFeedBId,
              linkedEventMktId: s.eqLinkedEventMktId,
              spreadBiasUsd: s.eqSpreadBiasUsd,
              scaleExp: s.eqScaleExp,
            }
          : undefined,
        simplex: s.isSimplexMarket
          ? {
              groupId: s.simplexGroupId,
              nOutcomes: s.simplexNOutcomes,
              outcomeIdx: s.simplexOutcomeIdx,
              anchorMktId: s.simplexAnchorMktId,
              flags: s.simplexFlags,
              resolvedNoMask: s.simplexResolvedNoMask,
              winnerIdx: s.simplexWinnerIdx,
              netCompleteSetsLots: s.simplexNetCompleteSetsLots.toString(),
              initMask: s.simplexInitMask,
              settledSpotMicro: s.simplexSettledSpotMicro.toString(),
              emergencyVoid: s.simplexEmergencyVoid,
              upperStrikeMicroUsdc: s.upperStrikeMicroUsdc.toString(),
            }
          : undefined,
        microSlab: s.isMicroSlab
          ? {
              isolated: s.isMicroSlabIsolated,
              graduated: s.isMicroSlabGraduated,
              windDown: s.isMicroSlabWindDown,
              flags: 0,
              modeFlags: s.microSlabModeFlags,
              creatorMarginKeyPrefix: "0x0",
              bondMicroUsdc: "0",
              creatorFeeAccruedMicro: "0",
              cumRealFeesMicro: "0",
              isoPoolMicro: "0",
              uncoveredLossMicro: "0",
              gradLastCkptTsS: 0,
              minDepthKusd: 0,
              gradCkptCount: 0,
              gradMinCkpts: 73,
              gradMinRealFeesMicro: "2500000000",
              emergencyVoided: s.isEmergencyVoided,
            }
          : undefined,
      });
    }

    // V6.2: Batch-fetch 240-byte OrderbookSlab headers for `isMicroSlab` and `isFundingRateEmaEquation`
    // markets so `microSlab` & `fundingRate` DTOs reflect real on-chain slab state on Devnet RPC!
    const hydrateIndices: number[] = [];
    const hydratePks: PublicKey[] = [];
    for (let i = 0; i < decodedStates.length; i += 1) {
      const s = decodedStates[i]!;
      if (s.isMicroSlab || s.isFundingRateEmaEquation) {
        hydrateIndices.push(i);
        hydratePks.push(new PublicKey(s.orderbookSlab));
      }
    }
    for (let off = 0; off < hydratePks.length; off += 100) {
      const chunkPks = hydratePks.slice(off, off + 100);
      const infos = await conn
        .getMultipleAccountsInfo(chunkPks, {
          commitment: "confirmed",
          dataSlice: { offset: 0, length: 240 },
        })
        .catch(() => []);
      for (let j = 0; j < infos.length; j += 1) {
        const info = infos[j];
        if (!info || info.data.byteLength < 240) continue;
        const disc = new DataView(info.data.buffer, info.data.byteOffset, 8).getBigUint64(0, true);
        if (disc !== DISC_ORDERBOOK_SLAB) continue;
        const idx = hydrateIndices[off + j]!;
        const s = decodedStates[idx]!;
        const dto = out[idx]!;
        const hdr = decodeSlabHeader(info.data);
        if (s.isMicroSlab) {
          dto.microSlab = {
            isolated: s.isMicroSlabIsolated,
            graduated: s.isMicroSlabGraduated,
            windDown: s.isMicroSlabWindDown,
            flags: hdr.microSlab.flags,
            modeFlags: s.microSlabModeFlags,
            creatorMarginKeyPrefix: `0x${hdr.microSlab.creatorMarginKeyPrefix.toString(16)}`,
            bondMicroUsdc: hdr.microSlab.bondMicroUsdc.toString(),
            creatorFeeAccruedMicro: hdr.microSlab.creatorFeeAccruedMicro.toString(),
            cumRealFeesMicro: hdr.microSlab.cumRealFeesMicro.toString(),
            isoPoolMicro: hdr.microSlab.isoPoolMicro.toString(),
            uncoveredLossMicro: hdr.microSlab.uncoveredLossMicro.toString(),
            gradLastCkptTsS: hdr.microSlab.gradLastCkptTsS,
            minDepthKusd: hdr.microSlab.minDepthKusd,
            gradCkptCount: hdr.microSlab.gradCkptCount,
            gradMinCkpts: 73,
            gradMinRealFeesMicro: "2500000000",
            microCreatedTsS: hdr.microSlab.microCreatedTsS,
            emergencyVoided: s.isEmergencyVoided || hdr.microSlab.isEmergencyVoided,
          };
          dto.microCreatedTsS = hdr.microSlab.microCreatedTsS;
          if (hdr.microSlab.isEmergencyVoided) {
            dto.emergencyVoided = true;
          }
        }
        if (s.isFundingRateEmaEquation) {
          const emaQ64 = hdr.fundingEma.emaQ64;
          const emaAprBps = Number((emaQ64 * 10_000n) >> 64n);
          const markMicro = s.markPriceQ64 >> 64n;
          const impliedAprBps =
            s.fundingUnit100PctMicroUsdc > 0n
              ? Number(((markMicro - s.fundingParMicroUsdc) * 10_000n) / s.fundingUnit100PctMicroUsdc)
              : emaAprBps;
          dto.fundingRate = {
            sourceMarketId: s.fundingSourceMarketId,
            parUsd: s.fundingParUsd,
            parMicroUsdc: s.fundingParMicroUsdc.toString(),
            unit100PctMicroUsdc: s.fundingUnit100PctMicroUsdc.toString(),
            scaleExp: s.eqScaleExp,
            emaQ64: emaQ64.toString(),
            emaAprBps,
            impliedAprBps,
            dGateMicroUsdc: s.fundingDGateMicroUsdc.toString(),
            lastTsS: Number(hdr.fundingEma.lastTsS),
            initialized: hdr.fundingEma.initialized,
            sampleCount: hdr.fundingEma.sampleCount,
          };
        }
      }
    }
    out.sort((a, b) => a.marketId - b.marketId);
    return out;
  }

  private async fetchRpcMargins(marginPks: readonly PublicKey[]): Promise<Map<string, GatewayMarginResponse | null>> {
    const conn = this.client.connection;
    const out = new Map<string, GatewayMarginResponse | null>();
    if (!conn || marginPks.length === 0) return out;
    const infos = await withRpcRetry(() => conn.getMultipleAccountsInfo([...marginPks], "confirmed"));
    for (let i = 0; i < marginPks.length; i += 1) {
      const marginPk = marginPks[i]!;
      const info = infos[i];
      if (!info || info.data.byteLength < MARGIN_ACCOUNT_SIZE) {
        out.set(marginPk.toBase58(), null);
        continue;
      }
      if (new DataView(info.data.buffer, info.data.byteOffset, 8).getBigUint64(0, true) !== DISC_MARGIN_ACCOUNT) {
        out.set(marginPk.toBase58(), null);
        continue;
      }
      const decoded = decodeMarginAccount(info.data);
      out.set(marginPk.toBase58(), {
        marginPubkey: marginPk.toBase58(),
        owner: decoded.owner,
        subaccountId: decoded.subaccountId,
        slot: 0,
        rawMarginBase64: bytesToBase64(info.data),
        usdcBalanceMicro: decoded.usdcBalanceMicro.toString(),
        solLamports: decoded.solLamports.toString(),
        jitosolLamports: decoded.jitosolLamports.toString(),
        lockedOrderUsdcMicro: decoded.lockedOrderUsdcMicro.toString(),
        span: {
          marginPubkey: marginPk.toBase58(),
          owner: decoded.owner,
          slot: 0,
          weightedCollateralInitMicro: decoded.usdcBalanceMicro.toString(),
          weightedCollateralMaintMicro: decoded.usdcBalanceMicro.toString(),
          jitosolApyBps: null,
          unrealizedPnlMicro: "0",
          totalInitReqMicro: "0",
          totalMaintReqMicro: "0",
          healthInitQ64: (ONE_Q64 * 2n).toString(),
          healthMaintQ64: (ONE_Q64 * 2n).toString(),
          groups: [],
        },
      });
    }
    return out;
  }

  private async fetchRpcMarketBook(m: GatewayMarketDto): Promise<GatewayMarketBookResponse> {
    const conn = this.client.connection;
    if (!conn) throw new Error("Solana RPC connection not initialized");
    const slabPk = new PublicKey(m.slabPubkey);
    const info = await withRpcRetry(() => conn.getAccountInfo(slabPk, "confirmed"));
    if (!info || info.data.byteLength < ORDERBOOK_SLAB_SIZE) {
      throw new Error(`OrderbookSlab for market #${m.marketId} unavailable on RPC`);
    }
    const buf = info.data;
    const v = new DataView(buf.buffer, buf.byteOffset, ORDERBOOK_SLAB_SIZE);
    if (v.getBigUint64(0, true) !== DISC_ORDERBOOK_SLAB) {
      throw new Error(`Invalid OrderbookSlab discriminator on market #${m.marketId}`);
    }
    const header = decodeSlabHeader(buf);
    const restingOrders: GatewayRestingOrderDto[] = [];
    const watermark = Math.min(1_508, header.bumpAllocWatermark);
    for (let slotIdx = 0; slotIdx < watermark; slotIdx += 1) {
      const off = SLAB_OFFSET_ORDERS + slotIdx * 32;
      const flags = v.getUint8(off + 28);
      if ((flags & ORDER_FLAG_ACTIVE) === 0) continue;
      const qtyLots = v.getBigUint64(off + 0, true);
      if (qtyLots === 0n) continue;
      const clientOrderId = v.getBigUint64(off + 8, true);
      const ownerPrefix = v.getBigUint64(off + 16, true);
      const priceTick = v.getUint16(off + 24, true);
      const pegOrTtl = v.getInt8(off + 29);
      restingOrders.push({
        slotIdx,
        priceTick,
        qtyLots: qtyLots.toString(),
        clientOrderId: clientOrderId.toString(),
        ownerMarginPrefix: normalizePrefixHex(ownerPrefix),
        flags,
        pegOrTtl,
        isBid: (flags & ORDER_FLAG_IS_BID) !== 0,
        isSyntheticNo: (flags & ORDER_FLAG_SYNTHETIC_NO) !== 0,
        isOraclePegged: (flags & ORDER_FLAG_ORACLE_PEGGED) !== 0,
        isRpi: (flags & ORDER_FLAG_RPI) !== 0,
      });
    }
    return {
      market: m,
      book: {
        topic: `book:${m.marketId}`,
        type: "snapshot",
        slot: 0,
        seqNo: header.orderSeqNo.toString(),
        marketId: m.marketId,
        instrumentKind: m.instrumentKind,
        markPriceQ64: m.markPriceQ64,
        indexPriceQ64: m.indexPriceQ64,
        ammScoreZQ64: m.ammScoreZQ64,
        ammLEffQ64: m.ammLEffQ64,
        ammDynamicFeeBps: m.ammDynamicFeeBps,
        dEffMicroUsdc: m.dEffMicroUsdc,
        openInterestLots: m.openInterestLots,
        vaultConservationOk: true,
        tickSizeMicroUsdc: header.tickSizeMicroUsdc,
        bids: [],
        asks: [],
        topBidMakerMargins: [],
        topAskMakerMargins: [],
      },
      restingOrders,
      rawSlabBase64: bytesToBase64(buf),
    };
  }

  private async runLiveTick(tickNumber: number): Promise<MmTickSummary> {
    let markets: GatewayMarketDto[] = [];
    let marginResp: GatewayMarginResponse | null = null;
    let lastError: string | undefined;

    if (this.mode === "rpc" && !this.rpcAltResolved) {
      await this.client.resolveLookupTables().catch(() => []);
      this.rpcAltResolved = true;
    }

    try {
      markets = this.mode === "rpc" ? await this.fetchRpcMarkets() : await this.client.getMarkets();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.totalTxFailed += 1;
      return {
        tickNumber,
        timestampMs: Date.now(),
        mode: this.mode,
        marketsProcessed: 0,
        txSubmitted: 0,
        txFailed: 1,
        spanHealthInitBps: 0,
        spanHealthMaintBps: 0,
        conservationOk: false,
        groupHedges: [],
        marketTelemetry: [],
        rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
        lastError: `getMarkets failed: ${msg}`,
      };
    }

    // Assign active non-micro markets across MarginAccount subaccounts (`MAX_PERP_SLOTS = 4` per subaccount!)
    const marketSubaccountMap = assignMarketSubaccounts(markets);
    const requiredSubaccountIds = Array.from(new Set<number>([0, ...marketSubaccountMap.values()])).sort(
      (a, b) => a - b
    );
    const subStates = new Map<number, SubaccountState>();
    const marginPdasBySub = new Map<number, PublicKey>();
    for (const subId of requiredSubaccountIds) {
      marginPdasBySub.set(
        subId,
        subId === 0
          ? this.marginPubkey
          : deriveMarginAccountPda(this.keypair.publicKey, subId, this.client.programId).address
      );
    }

    let rpcMarginsByPubkey: Map<string, GatewayMarginResponse | null> | null = null;
    if (this.mode === "rpc") {
      try {
        rpcMarginsByPubkey = await this.fetchRpcMargins(
          requiredSubaccountIds.map((subId) => marginPdasBySub.get(subId)!)
        );
      } catch (err) {
        lastError = `getMargins warning: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    for (const subId of requiredSubaccountIds) {
      const marginPda = marginPdasBySub.get(subId)!;
      const marginPubkeyB58 = subId === 0 ? this.marginPubkeyB58 : marginPda.toBase58();
      const marginPrefixHex =
        subId === 0 ? this.marginPrefixHex : normalizePrefixHex(pubkeyPrefixU64(marginPda));

      const state: SubaccountState = {
        subaccountId: subId,
        marginPubkey: marginPda,
        marginPubkeyB58,
        marginPrefixHex,
        initialized: false,
        funded: false,
        usdcBalanceMicro: 0n,
        solLamports: 0n,
        jitosolLamports: 0n,
        lockedOrderUsdcMicro: 0n,
        perpInvByMarket: new Map<number, bigint>(),
        outcomeNetYesByMarket: new Map<number, bigint>(),
        activeMarginMarketIds: new Set<number>(),
        marginResp: null,
      };

      try {
        const fetched =
          this.mode === "rpc"
            ? (rpcMarginsByPubkey?.get(marginPubkeyB58) ?? null)
            : await this.client.getMargin(marginPubkeyB58, { includeRaw: true });
        if (fetched && (!fetched.marginPubkey || fetched.marginPubkey === marginPubkeyB58)) {
          state.marginResp = fetched;
        }
      } catch (err) {
        if (subId === 0) {
          lastError = `getMargin warning: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      if (state.marginResp?.rawMarginBase64) {
        try {
          const margin = decodeMarginAccount(base64ToBytes(state.marginResp.rawMarginBase64));
          state.initialized = true;
          state.usdcBalanceMicro = margin.usdcBalanceMicro;
          state.solLamports = margin.solLamports;
          state.jitosolLamports = margin.jitosolLamports;
          state.lockedOrderUsdcMicro = margin.lockedOrderUsdcMicro;
          state.funded =
            margin.usdcBalanceMicro > 0n ||
            margin.solLamports > 0n ||
            margin.jitosolLamports > 0n;
          for (const p of margin.perpPositions) {
            if (
              p.isActive ||
              p.isAnomalyProfitSlot ||
              p.baseLots !== 0n ||
              p.quoteEntryMicroUsdc !== 0n ||
              (p.isContingentSlot && p.realizedPnlMicro !== 0n) ||
              p.lockedBidLots !== 0n ||
              p.lockedAskLots !== 0n
            ) {
              state.activeMarginMarketIds.add(p.marketId);
            }
            if (!p.isActive) continue;
            state.perpInvByMarket.set(p.marketId, p.baseLots);
          }
          for (const o of margin.outcomePositions) {
            if (
              o.isActive ||
              o.yesLots !== 0n ||
              o.noLots !== 0n ||
              o.lockedOrderLots !== 0n ||
              o.trancheTailDebtMicro !== 0n ||
              o.trancheTraderCollateralMicro !== 0n
            ) {
              state.activeMarginMarketIds.add(o.marketId);
            }
            if (!o.isActive) continue;
            const prev = state.outcomeNetYesByMarket.get(o.marketId) ?? 0n;
            state.outcomeNetYesByMarket.set(o.marketId, prev + o.yesLots - o.noLots);
          }
        } catch {
          // Fallback to JSON collateral check below if raw buffer unavailable
        }
      } else if (state.marginResp) {
        try {
          const usdc = BigInt(state.marginResp.usdcBalanceMicro ?? "0");
          const sol = BigInt(state.marginResp.solLamports ?? "0");
          const jito = BigInt(state.marginResp.jitosolLamports ?? "0");
          const locked = BigInt(state.marginResp.lockedOrderUsdcMicro ?? "0");
          state.usdcBalanceMicro = usdc;
          state.solLamports = sol;
          state.jitosolLamports = jito;
          state.lockedOrderUsdcMicro = locked;
          if (usdc > 0n || sol > 0n || jito > 0n) {
            state.initialized = true;
            state.funded = true;
          }
        } catch {
          // Ignore malformed collateral string
        }
      }

      // Self-bootstrap uninitialized/unfunded subaccount via `/api/faucet` + `0x42` deposit in gateway mode (`[P1-1]`)
      if ((!state.initialized || !state.funded) && this.mode === "gateway") {
        const isIsolatedSub = subId >= 0x8000;
        const depositMicro = isIsolatedSub
          ? 50_000_000_000n
          : subId === 0
            ? 100_000_000_000n
            : 500_000_000_000n;
        const faucetMicro = isIsolatedSub
          ? "60000000000"
          : subId === 0
            ? "200000000000"
            : "600000000000";
        try {
          await this.client
            .requestFaucet({
              owner: this.keypair.publicKey.toBase58(),
              usdcAmountMicro: faucetMicro,
            })
            .catch(() => {});
          const depResp = await this.client.depositOrWithdrawMargin(
            {
              owner: this.keypair.publicKey,
              subaccountId: subId,
              isDeposit: true,
              assetId: ASSET_USDC,
              amount: depositMicro,
            },
            { signers: [this.keypair], aceOrdered: true }
          );
          if (depResp.ok) {
            state.initialized = true;
            state.funded = true;
            state.usdcBalanceMicro += depositMicro;
          }
        } catch {
          // Subaccount remains unfunded; subId > 0 markets will be skipped gracefully below
        }
      }

      subStates.set(subId, state);
    }

    const primarySubState = subStates.get(0)!;
    marginResp = primarySubState.marginResp;
    const allOwnMarginPubkeys = new Set<string>(
      Array.from(subStates.values()).map((s) => s.marginPubkeyB58)
    );

    // Index spot prices by risk group strictly from unconditional core non-equation, non-micro Perp markets
    const groupSpotQ64 = new Map<number, bigint>();
    const groupSpotUsd = new Map<number, number>(this.latestGroupSpotsUsd);
    const marketById = new Map<number, GatewayMarketDto>();
    for (const m of markets) {
      marketById.set(m.marketId, m);
      const isFundingPerp = Boolean(m.fundingRate) || m.equation?.eqOp === 5;
      const isMicro = Boolean(m.microSlab) || m.marketId >= 0x8000;
      if (
        m.instrumentKind === INSTRUMENT_LINEAR_PERP &&
        !m.equation &&
        !isFundingPerp &&
        !m.isContingentPerp &&
        !isMicro
      ) {
        const markQ64 = BigInt(m.markPriceQ64);
        groupSpotQ64.set(m.riskGroupId, markQ64);
        groupSpotUsd.set(m.riskGroupId, q64MicroUsdcToUsd(markQ64));
      }
    }

    // Build Binary outcome exposure list for Risk Group SPAN Cross-Margin Delta Hedging (Subaccount 0)
    const outcomeExposures: BinaryDeltaExposureInput[] = [];
    for (const m of markets) {
      if (m.instrumentKind !== INSTRUMENT_BINARY_OUTCOME) continue;
      const subForBin = subStates.get(marketSubaccountMap.get(m.marketId) ?? 0) ?? primarySubState;
      const netYes = subForBin.outcomeNetYesByMarket.get(m.marketId) ?? 0n;
      outcomeExposures.push({
        marketId: m.marketId,
        riskGroupId: m.riskGroupId,
        netYesLots: netYes,
        ammScoreZQ64: BigInt(m.ammScoreZQ64),
        spotUsd: groupSpotUsd.get(m.riskGroupId) ?? 0,
        tauRemSec: computeEffectiveTauSec(m),
        annualVol: m.orPmAmm?.enabled ? m.orPmAmm.sigmaBps / 10_000 : this.risk.annualVol,
      });
    }

    const groupHedges: GroupDeltaHedgeResult[] = [];
    const seenGroups = new Set<number>();
    const marketTelemetry: MarketQuoteTelemetry[] = [];
    let txSubmitted = 0;
    let txFailed = 0;
    let conservationOk = true;
    const nowMs = Date.now();

    // Collateral-aware Perp initial-margin budgeting per subaccount:
    // Compute conservative free collateral (USDC already net of binary lockedOrderUsdcMicro +
    // hair-cutted SOL & JitoSOL) and allocate dynamically across each subaccount's Perp markets
    // proportional to their exact Anti-JELLY/Equation IM demand so 0x1772 InsufficientMargin never occurs.
    const solSpotMicro = BigInt(Math.max(1, Math.round((groupSpotUsd.get(0) ?? 100) * 1_000_000)));
    const perpDesiredImByMarket = new Map<number, bigint>();
    const subTotalDesiredPerpIm = new Map<number, bigint>();
    const subFreePerpCollateral = new Map<number, bigint>();
    const subRemainingDesiredIm = new Map<number, bigint>();
    const subConsumedPerpIm = new Map<number, bigint>();
    const subBinaryCount = new Map<number, number>();

    for (const m of markets) {
      if (m.marketStatus !== MARKET_STATUS_ACTIVE) continue;
      const subId = marketSubaccountMap.get(m.marketId);
      if (subId === undefined) continue;
      if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME) {
        subBinaryCount.set(subId, (subBinaryCount.get(subId) ?? 0) + 1);
      } else if (m.instrumentKind === INSTRUMENT_LINEAR_PERP) {
        const isIso = isPreGraduationIsolatedMicroSlab(m);
        const effRisk: QuoterRiskParams = isIso
          ? {
              ...this.risk,
              perpLadderBps: [25, 50, 75, 100, 125, 175, 225, 275, 350, 425, 525, 625],
              perpMinTicks: [1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 24],
              perpLevelSizes: [25n, 35n, 50n, 65n, 80n, 100n, 120n, 150n, 180n, 210n, 250n, 300n],
              maxPerpLevelNotionalUsd: 2_500,
              maxInventoryLots: 2_000n,
            }
          : this.risk;
        const markQ64 = BigInt(m.markPriceQ64);
        const markMicro = markQ64 > 0n ? (markQ64 >> 64n) || 1n : 1_000_000n;
        const markUsd = Math.max(0.01, q64MicroUsdcToUsd(markQ64));
        const maxByNotional = BigInt(
          Math.max(1, Math.floor((effRisk.maxPerpLevelNotionalUsd ?? 500_000) / Math.max(1, markUsd)))
        );
        const lvlCount = Math.min(
          effRisk.perpLadderBps.length,
          effRisk.perpLevelSizes.length,
          effRisk.perpMinTicks.length
        );
        let desiredSideLots = 0n;
        for (let i = 0; i < lvlCount; i += 1) {
          const rawQ = effRisk.perpLevelSizes[i] ?? 20n;
          desiredSideLots += rawQ > maxByNotional ? maxByNotional : rawQ;
        }
        if (!isIso && this.enableRpiQuotes) {
          const rawRpi = effRisk.rpiPerpQtyLots ?? 10n;
          desiredSideLots += rawRpi > maxByNotional ? maxByNotional : rawRpi;
        }
        const subSt = subStates.get(subId);
        const curInv = subSt?.perpInvByMarket.get(m.marketId) ?? 0n;
        const absInv = curInv < 0n ? -curInv : curInv;
        const eqOp = m.fundingRate ? 5 : (m.equation?.eqOp ?? 0);
        const desiredIm = estimatePerpSideInitMarginMicro({
          effectiveLots: absInv + desiredSideLots,
          markMicroUsdc: markMicro,
          dEffMicroUsdc: BigInt(m.dEffMicroUsdc || "0"),
          openInterestLots: BigInt(m.openInterestLots || "0"),
          groupInitRadiusBps: 500,
          eqOp,
          isMicroSlab: Boolean(m.microSlab) || m.marketId >= 0x8000,
          fundingParMicroUsdc: m.fundingRate ? BigInt(m.fundingRate.parMicroUsdc || "100000000") : undefined,
          fundingUnit100PctMicroUsdc: m.fundingRate
            ? BigInt(m.fundingRate.unit100PctMicroUsdc || "100000000")
            : undefined,
          underlyingSpotMicroUsdc: groupSpotQ64.has(m.riskGroupId)
            ? groupSpotQ64.get(m.riskGroupId)! >> 64n
            : undefined,
        });
        const flooredDesired = desiredIm > 0n ? desiredIm : 1_000_000n;
        perpDesiredImByMarket.set(m.marketId, flooredDesired);
        subTotalDesiredPerpIm.set(subId, (subTotalDesiredPerpIm.get(subId) ?? 0n) + flooredDesired);
      }
    }

    for (const [subId, st] of subStates.entries()) {
      const solWeighted = (st.solLamports * solSpotMicro * 8_500n) / 10_000_000_000_000n;
      const jitoWeighted = (st.jitosolLamports * solSpotMicro * 8_000n) / 10_000_000_000_000n;
      const freeRaw = st.usdcBalanceMicro + solWeighted + jitoWeighted;
      const freePos = freeRaw > 0n ? freeRaw : 0n;
      // Reserve headroom for binary quotes on this subaccount if they are not yet locked in `lockedOrderUsdcMicro`
      const binCnt = subBinaryCount.get(subId) ?? 0;
      let binReserve = 0n;
      if (binCnt > 0 && st.lockedOrderUsdcMicro === 0n) {
        const wantReserve = BigInt(binCnt) * 2_000_000_000n;
        const maxReserve = freePos / 4n;
        binReserve = wantReserve < maxReserve ? wantReserve : maxReserve;
      }
      const usableForPerps = freePos > binReserve ? freePos - binReserve : 0n;
      subFreePerpCollateral.set(subId, usableForPerps);
      subRemainingDesiredIm.set(subId, subTotalDesiredPerpIm.get(subId) ?? 0n);
      subConsumedPerpIm.set(subId, 0n);
    }

    for (const m of markets) {
      if (!m.vaultConservationOk) conservationOk = false;
      if (m.marketStatus !== MARKET_STATUS_ACTIVE) continue; // Only quote active markets (status === 1)
      const isIsoMicro = isPreGraduationIsolatedMicroSlab(m);
      const assignedSubId = marketSubaccountMap.get(m.marketId);
      if (assignedSubId === undefined) {
        continue;
      }
      const subState = subStates.get(assignedSubId) ?? primarySubState;
      // Gracefully skip non-zero / isolated subaccounts if unfunded (never fall back to core subaccount 0!)
      if (assignedSubId > 0 && !subState.funded) {
        continue;
      }

      let bookResp: GatewayMarketBookResponse;
      try {
        bookResp =
          this.mode === "rpc"
            ? await this.fetchRpcMarketBook(m)
            : await this.client.getMarketBook(m.marketId, { includeRaw: true });
      } catch (err) {
        txFailed += 1;
        this.totalTxFailed += 1;
        lastError = err instanceof Error ? err.message : String(err);
        continue;
      }

      const prevCache = this.marketCache.get(m.marketId);
      let baseGlobalTick = prevCache?.baseGlobalTick ?? 0n;
      let hasExplicitTickSize = Boolean(m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0);
      let tickSizeMicroUsdc =
        prevCache?.tickSizeMicroUsdc ??
        (m.tickSizeMicroUsdc && m.tickSizeMicroUsdc > 0
          ? m.tickSizeMicroUsdc
          : m.instrumentKind === INSTRUMENT_BINARY_OUTCOME
            ? 100
            : 1_000_000);
      if (bookResp.rawSlabBase64) {
        try {
          const header = decodeSlabHeader(base64ToBytes(bookResp.rawSlabBase64));
          baseGlobalTick = header.baseGlobalTick;
          if (header.tickSizeMicroUsdc > 0) {
            tickSizeMicroUsdc = header.tickSizeMicroUsdc;
            hasExplicitTickSize = true;
          }
        } catch {
          // Retain cached baseGlobalTick & tickSizeMicroUsdc
        }
      }

      const resting = bookResp.restingOrders ?? [];
      const myOrders: GatewayRestingOrderDto[] = [];
      const strayOrdersBySubId = new Map<number, GatewayRestingOrderDto[]>();
      const extBids: number[] = [];
      const extAsks: number[] = [];

      for (const o of resting) {
        const orderPrefix = o.ownerMarginPrefix.toLowerCase();
        const isMine =
          orderPrefix === subState.marginPrefixHex ||
          o.makerMarginPubkey === subState.marginPubkeyB58;
        if (isMine) {
          myOrders.push(o);
          continue;
        }
        // Detect stray resting orders owned by another one of our own subaccounts so they never
        // leak or act as fake external competitors if a market migrates across subaccounts!
        let matchedOtherSubId: number | null = null;
        for (const [otherSubId, otherState] of subStates.entries()) {
          if (otherSubId === subState.subaccountId || !otherState.initialized) continue;
          if (
            orderPrefix === otherState.marginPrefixHex ||
            o.makerMarginPubkey === otherState.marginPubkeyB58
          ) {
            matchedOtherSubId = otherSubId;
            break;
          }
        }
        if (matchedOtherSubId !== null) {
          const list = strayOrdersBySubId.get(matchedOtherSubId) ?? [];
          list.push(o);
          strayOrdersBySubId.set(matchedOtherSubId, list);
          continue;
        }
        if (o.isBid) {
          extBids.push(o.priceTick);
        } else {
          extAsks.push(o.priceTick);
        }
      }

      // Clean up any stray orders resting under another own subaccount before quoting on `subState`
      if (strayOrdersBySubId.size > 0) {
        for (const [otherSubId, strayOrders] of strayOrdersBySubId.entries()) {
          const seenStray = new Set<number>();
          const strayCancels: CancelOrderArgs[] = [];
          for (const so of strayOrders) {
            if (seenStray.has(so.slotIdx)) continue;
            seenStray.add(so.slotIdx);
            strayCancels.push({
              orderSlotIdx: so.slotIdx,
              orderId: BigInt(so.clientOrderId),
            });
          }
          const strayChunks = chunkBatchUpdateOps({
            cancels: strayCancels,
            posts: [],
            maxOpsPerBatch: MAX_BATCH_OPS,
          });
          for (const sc of strayChunks) {
            const cResp = await this.client
              .batchUpdateMarket(
                {
                  submitter: this.keypair.publicKey,
                  subaccountId: otherSubId,
                  marketId: m.marketId,
                  cancels: sc.cancels,
                },
                { signers: [this.keypair], aceOrdered: true }
              )
              .catch(() => null);
            if (cResp?.ok) {
              txSubmitted += 1;
              this.totalTxSubmitted += 1;
            }
          }
        }
      }

      // Include continuous on-chain `pm-AMM` bid/ask bounds so CLOB quotes never cross AMM fair curve
      if (m.instrumentKind === INSTRUMENT_BINARY_OUTCOME && BigInt(m.ammLEffQ64) > 0n) {
        const ammProbBps = Number((BigInt(m.markPriceQ64) * 10_000n) >> 64n);
        const ammFee = Math.max(5, m.ammDynamicFeeBps);
        if (ammProbBps > 50 && ammProbBps < 9_950) {
          extBids.push(Math.max(10, ammProbBps - ammFee));
          extAsks.push(Math.min(9_990, ammProbBps + ammFee));
        }
      }

      const extBestBid = extBids.length > 0 ? Math.max(...extBids) : null;
      const extBestAsk = extAsks.length > 0 ? Math.min(...extAsks) : null;

      // Cancel inside-spread RPI orders in the very first chunk to minimize adverse-selection window.
      // Deduplicate ALL resting orders for this subaccount (never truncate to 16; chunkBatchUpdateOps splits cleanly!)
      myOrders.sort((a, b) => Number(Boolean(b.isRpi)) - Number(Boolean(a.isRpi)));
      const seenSlots = new Set<number>();
      const cancels: CancelOrderArgs[] = [];
      for (const o of myOrders) {
        if (seenSlots.has(o.slotIdx)) continue;
        seenSlots.add(o.slotIdx);
        cancels.push({
          orderSlotIdx: o.slotIdx,
          orderId: BigInt(o.clientOrderId),
        });
      }

      let posts: PlaceMakerOrderArgs[] = [];
      let takes: ExecuteHybridTradeArgs[] = [];
      let makerMarginsForTake: PublicKey[] = [];
      let anchorPrice = 0;
      let netInv = 0n;
      let bidCount = 0;
      let askCount = 0;
      let displayPrice = "";

      if (m.instrumentKind === INSTRUMENT_LINEAR_PERP) {
        netInv = subState.perpInvByMarket.get(m.marketId) ?? 0n;
        const isDirectSpotPerp =
          !m.equation &&
          !m.fundingRate &&
          !m.isContingentPerp &&
          !m.microSlab &&
          m.marketId < 0x8000;
        const hedge = isDirectSpotPerp
          ? computeCrossMarginGroupDeltaHedge({
              riskGroupId: m.riskGroupId,
              outcomes: outcomeExposures,
              currentPerpLots: netInv,
              defaultAnnualVol: this.risk.annualVol,
            })
          : {
              riskGroupId: m.riskGroupId,
              rawOutcomeDeltaPerpEquiv: 0,
              targetHedgePerpLots: 0n,
              currentPerpLots: netInv,
              hedgeGapLots: 0n,
            };
        if (isDirectSpotPerp && !seenGroups.has(m.riskGroupId)) {
          seenGroups.add(m.riskGroupId);
          groupHedges.push(hedge);
        }

        const markQ64 = BigInt(m.markPriceQ64);
        const effectiveRisk: QuoterRiskParams = isIsoMicro
          ? {
              ...this.risk,
              perpLadderBps: [25, 50, 75, 100, 125, 175, 225, 275, 350, 425, 525, 625],
              perpMinTicks: [1, 2, 3, 4, 5, 6, 8, 10, 13, 16, 20, 24],
              perpLevelSizes: [25n, 35n, 50n, 65n, 80n, 100n, 120n, 150n, 180n, 210n, 250n, 300n],
              maxPerpLevelNotionalUsd: 2_500,
              maxInventoryLots: 2_000n,
            }
          : this.risk;

        // Allocate collateral-aware margin budget for this Perp from its subaccount's remaining headroom
        let marginBudget: PerpMarginBudgetParams | undefined;
        const desiredImForM = perpDesiredImByMarket.get(m.marketId) ?? 0n;
        if (subState.initialized) {
          const totalFree = subFreePerpCollateral.get(assignedSubId) ?? 0n;
          const alreadyConsumed = subConsumedPerpIm.get(assignedSubId) ?? 0n;
          const remainingFree = totalFree > alreadyConsumed ? totalFree - alreadyConsumed : 0n;
          const remDesiredSum = subRemainingDesiredIm.get(assignedSubId) ?? desiredImForM;
          const allocMicro =
            remDesiredSum > 0n && desiredImForM > 0n
              ? (remainingFree * desiredImForM) / remDesiredSum
              : remainingFree;
          const eqOp = m.fundingRate ? 5 : (m.equation?.eqOp ?? 0);
          marginBudget = {
            availableMarginMicroUsdc: allocMicro,
            utilizationBps: 8_000,
            dEffMicroUsdc: BigInt(m.dEffMicroUsdc || "0"),
            openInterestLots: BigInt(m.openInterestLots || "0"),
            groupInitRadiusBps: 500,
            eqOp,
            isMicroSlab: Boolean(m.microSlab) || m.marketId >= 0x8000,
            fundingParMicroUsdc: m.fundingRate ? BigInt(m.fundingRate.parMicroUsdc || "100000000") : undefined,
            fundingUnit100PctMicroUsdc: m.fundingRate
              ? BigInt(m.fundingRate.unit100PctMicroUsdc || "100000000")
              : undefined,
            underlyingSpotMicroUsdc: groupSpotQ64.has(m.riskGroupId)
              ? groupSpotQ64.get(m.riskGroupId)! >> 64n
              : undefined,
            enforcePriceBand: hasExplicitTickSize || this.mode === "rpc",
          };
        }

        const { plan, nextClientOrderId } = computePerpLadderQuotes({
          markPriceQ64: markQ64,
          baseGlobalTick,
          tickSizeMicroUsdc,
          netPerpLots: netInv,
          crossHedgeTargetPerpLots: hedge.targetHedgePerpLots,
          externalBestBidTick: extBestBid,
          externalBestAskTick: extBestAsk,
          nextClientOrderId: this.nextClientOrderId,
          risk: effectiveRisk,
          enableRpiQuotes: isIsoMicro ? false : this.enableRpiQuotes,
          marginBudget,
        });
        this.nextClientOrderId = nextClientOrderId;

        if (subState.initialized) {
          const prevRemDesired = subRemainingDesiredIm.get(assignedSubId) ?? 0n;
          subRemainingDesiredIm.set(
            assignedSubId,
            prevRemDesired > desiredImForM ? prevRemDesired - desiredImForM : 0n
          );
          const actualIm = plan.estimatedInitMarginMicroUsdc ?? 0n;
          subConsumedPerpIm.set(assignedSubId, (subConsumedPerpIm.get(assignedSubId) ?? 0n) + actualIm);
        }

        posts = plan.posts;
        anchorPrice = plan.markTick;
        bidCount = plan.levels.filter((l) => l.bidQtyLots > 0n).length;
        askCount = plan.levels.filter((l) => l.askQtyLots > 0n).length;
        displayPrice =
          tickSizeMicroUsdc < 1_000_000
            ? `$${((plan.markTick * tickSizeMicroUsdc) / 1_000_000).toFixed(2)}`
            : `$${plan.markTick}`;

        // Cross-Margin SPAN Delta-Hedge Take Leg (never crosses own resting makers!)
        if (
          isDirectSpotPerp &&
          this.enableCrossHedgeTakes &&
          (hedge.hedgeGapLots >= this.crossHedgeMinGapLots ||
            hedge.hedgeGapLots <= -this.crossHedgeMinGapLots)
        ) {
          const buyToHedge = hedge.hedgeGapLots > 0n;
          const externalMakers = (
            buyToHedge ? bookResp.book.topAskMakerMargins : bookResp.book.topBidMakerMargins
          )
            .filter((pk) => !allOwnMarginPubkeys.has(pk))
            .slice(0, 6);
          if (externalMakers.length > 0) {
            const absGap = hedge.hedgeGapLots > 0n ? hedge.hedgeGapLots : -hedge.hedgeGapLots;
            const hedgeLots = absGap > 10n ? 10n : absGap;
            const physMark = plan.markTick - Number(baseGlobalTick);
            const limitPhys = buyToHedge
              ? Math.min(9_998, physMark + 25)
              : Math.max(1, physMark - 25);
            takes = [
              {
                side: buyToHedge ? 1 : 0,
                isNo: 0,
                limitPriceBps: limitPhys,
                maxLots: hedgeLots,
                // `[R3-P1-3]`: Use `TIF_PARTIAL_ON_MISSING_MAKER` (3) so delta-hedge takes never
                // abort if a matched maker concurrently opens a new active market between book read and exec.
                tif: 3,
              },
            ];
            makerMarginsForTake = externalMakers.map((pk) => new PublicKey(pk));
          }
        }
      } else {
        netInv = subState.outcomeNetYesByMarket.get(m.marketId) ?? 0n;
        const { plan, nextClientOrderId } = computeBinaryQuotes({
          ammScoreZQ64: BigInt(m.ammScoreZQ64),
          parametricStrikeQ64: BigInt(m.parametricStrikeQ64),
          groupSpotQ64: groupSpotQ64.get(m.riskGroupId),
          tauRemSec: computeEffectiveTauSec(m),
          ammDynamicFeeBps: m.ammDynamicFeeBps,
          netYesLots: netInv,
          externalBestBidBps: extBestBid,
          externalBestAskBps: extBestAsk,
          nextClientOrderId: this.nextClientOrderId,
          risk: this.risk,
          enableAmmArbTake: this.enableAmmArbTake,
          orPmAmm: m.orPmAmm
            ? {
                enabled: m.orPmAmm.enabled,
                sigmaBps: m.orPmAmm.sigmaBps,
                zOffsetQ64: BigInt(m.orPmAmm.zOffsetQ64),
                comparisonOp: m.comparisonOp ?? 0,
              }
            : undefined,
          enableRpiQuotes: this.enableRpiQuotes,
        });
        this.nextClientOrderId = nextClientOrderId;
        posts = plan.posts;
        anchorPrice = plan.reservationProbBps;
        bidCount = plan.levels.filter((l) => l.bidQtyLots > 0n).length;
        askCount = plan.levels.filter((l) => l.askQtyLots > 0n).length;
        displayPrice = `${plan.fairProbBps} bps`;

        if (plan.optionalAmmArbTake) {
          const takeBuy = plan.optionalAmmArbTake.side === 1;
          const externalMakers = (
            takeBuy ? bookResp.book.topAskMakerMargins : bookResp.book.topBidMakerMargins
          )
            .filter((pk) => !allOwnMarginPubkeys.has(pk))
            .slice(0, 6);
          takes = [plan.optionalAmmArbTake];
          makerMarginsForTake = externalMakers.map((pk) => new PublicKey(pk));
        }
      }

      // Skip redundant cancel+repost cycles unless prices shifted, orders missing, or stale.
      // In `rpc` mode (public Solana Devnet), use wider drift tolerances because inner Perp levels
      // are `ORDER_FLAG_ORACLE_PEGGED` (auto-tracking mark on-chain) and avoid 429 churn!
      const priceMovedThreshold =
        m.instrumentKind === INSTRUMENT_LINEAR_PERP
          ? this.mode === "rpc"
            ? Math.max(2, Math.round(anchorPrice * 0.0015))
            : 1
          : this.mode === "rpc"
            ? 15
            : 5;
      const hasWork = cancels.length > 0 || posts.length > 0 || takes.length > 0;
      const needsRequote =
        hasWork &&
        (!prevCache ||
          (posts.length > 0 && myOrders.length === 0) ||
          myOrders.length !== posts.length ||
          Math.abs(anchorPrice - prevCache.lastAnchorPrice) >= priceMovedThreshold ||
          netInv !== prevCache.lastNetInventory ||
          nowMs - prevCache.lastQuotedAtMs >= this.requoteMaxAgeMs ||
          takes.length > 0);

      if (!needsRequote) {
        marketTelemetry.push({
          marketId: m.marketId,
          symbol: m.symbol,
          fairOrMarkDisplay: displayPrice,
          bidLevels: bidCount,
          askLevels: askCount,
          cancelsSent: 0,
          postsSent: 0,
          takesSent: 0,
        });
        continue;
      }

      try {
        const baseExtraMarketMap = new Map<string, PublicKey>();
        const addExtraMkt = (target: Map<string, PublicKey>, id: number) => {
          if (id !== m.marketId) {
            const pk = this.client.marketPda(id);
            target.set(pk.toBase58(), pk);
          }
        };
        const addLinkedEventsFor = (target: Map<string, PublicKey>, dto?: GatewayMarketDto) => {
          if (!dto) return;
          if (dto.equation && dto.equation.eqOp === 4 && dto.equation.linkedEventMktId > 0) {
            addExtraMkt(target, dto.equation.linkedEventMktId);
          }
          if (dto.isContingentPerp && dto.contingentEventMarketId && dto.contingentEventMarketId > 0) {
            addExtraMkt(target, dto.contingentEventMarketId);
          }
        };
        addLinkedEventsFor(baseExtraMarketMap, m);
        for (const id of subState.activeMarginMarketIds) {
          addExtraMkt(baseExtraMarketMap, id);
          addLinkedEventsFor(baseExtraMarketMap, marketById.get(id));
        }

        const takeExtraMarketMap = new Map<string, PublicKey>(baseExtraMarketMap);
        // `[R3-P1-3]`: Include active markets of any matched `makerMarginsForTake` so `0x40` fills
        // against cross-margined makers succeed even when `opens_or_flips` requires full maker SPAN valuation.
        if (takes.length > 0 && makerMarginsForTake.length > 0) {
          try {
            const makerExtras = await this.client.resolveActiveExtraMarkets(
              makerMarginsForTake,
              m.marketId
            );
            for (const pk of makerExtras) {
              takeExtraMarketMap.set(pk.toBase58(), pk);
            }
          } catch {
            // `tif: 3` (`TIF_PARTIAL_ON_MISSING_MAKER`) safely degrades if RPC lookup fails transiently.
          }
        }
        const baseExtraMarkets = isIsoMicro ? [] : Array.from(baseExtraMarketMap.values());
        const takeExtraMarkets = isIsoMicro ? [] : Array.from(takeExtraMarketMap.values());

        const chunks = chunkBatchUpdateOps({
          cancels,
          posts,
          takes,
          maxOpsPerBatch: MAX_BATCH_OPS,
        });

        let allChunksOk = chunks.length > 0;
        let marketCancelsSent = 0;
        let marketPostsSent = 0;
        let marketTakesSent = 0;
        let lastChunkSig: string | undefined;

        for (const chunk of chunks) {
          const hasTake = chunk.takes.length > 0;
          const sendOpts =
            this.mode === "rpc"
              ? { payer: this.keypair, signers: [this.keypair], computeUnitLimit: 1_000_000, aceOrdered: true }
              : { signers: [this.keypair], aceOrdered: true };
          const submitChunk = async () =>
            this.mode === "rpc" &&
            chunk.cancels.length === 0 &&
            chunk.takes.length === 0 &&
            chunk.posts.length === 1
              ? this.client.placeMakerOrder(
                  {
                    trader: this.keypair.publicKey,
                    subaccountId: subState.subaccountId,
                    marketId: m.marketId,
                    extraMarkets: baseExtraMarkets,
                    order: chunk.posts[0]!,
                  },
                  sendOpts
                )
              : this.client.batchUpdateMarket(
                  {
                    submitter: this.keypair.publicKey,
                    subaccountId: subState.subaccountId,
                    marketId: m.marketId,
                    cancels: chunk.cancels,
                    posts: chunk.posts,
                    takes: chunk.takes,
                    makerMargins: hasTake ? makerMarginsForTake : [],
                    extraMarkets: hasTake ? takeExtraMarkets : baseExtraMarkets,
                  },
                  sendOpts
                );
          let txResp = await submitChunk();
          if (this.mode === "rpc" && !txResp.ok && isRetryableRpcError(txResp.errorMessage ?? "")) {
            for (let retry = 1; retry <= 3 && !txResp.ok; retry += 1) {
              await new Promise((r) => setTimeout(r, 700 * Math.pow(2, retry - 1)));
              txResp = await submitChunk();
              if (txResp.ok || !isRetryableRpcError(txResp.errorMessage ?? "")) break;
            }
          }

          if (txResp.ok) {
            if (chunk.posts.length > 0 || chunk.takes.length > 0) {
              subState.activeMarginMarketIds.add(m.marketId);
            }
            txSubmitted += 1;
            this.totalTxSubmitted += 1;
            marketCancelsSent += chunk.cancels.length;
            marketPostsSent += chunk.posts.length;
            marketTakesSent += chunk.takes.length;
            lastChunkSig = txResp.signature;
            if (this.mode === "rpc") {
              await new Promise((r) => setTimeout(r, 140));
            }
          } else {
            allChunksOk = false;
            txFailed += 1;
            this.totalTxFailed += 1;
            lastError = txResp.errorMessage ?? `Tx rejected on market ${m.marketId}`;
            break;
          }
        }

        if (allChunksOk) {
          this.marketCache.set(m.marketId, {
            baseGlobalTick,
            tickSizeMicroUsdc,
            subaccountId: subState.subaccountId,
            lastQuotedAtMs: nowMs,
            lastAnchorPrice: anchorPrice,
            lastNetInventory: netInv,
            openOrders: cancels,
          });
          marketTelemetry.push({
            marketId: m.marketId,
            symbol: m.symbol,
            fairOrMarkDisplay: displayPrice,
            bidLevels: bidCount,
            askLevels: askCount,
            cancelsSent: marketCancelsSent,
            postsSent: marketPostsSent,
            takesSent: marketTakesSent,
            lastTxSignature: lastChunkSig,
          });
        }
      } catch (err) {
        txFailed += 1;
        this.totalTxFailed += 1;
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    const healthInitNum = marginResp
      ? Number((BigInt(marginResp.span.healthInitQ64) * 10_000n) >> 64n)
      : 0;
    const healthMaintNum = marginResp
      ? Number((BigInt(marginResp.span.healthMaintQ64) * 10_000n) >> 64n)
      : 0;

    return {
      tickNumber,
      timestampMs: nowMs,
      mode: this.mode,
      marketsProcessed: markets.length,
      txSubmitted,
      txFailed,
      spanHealthInitBps: healthInitNum,
      spanHealthMaintBps: healthMaintNum,
      conservationOk,
      groupHedges,
      marketTelemetry,
      rssMb: Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2)),
      lastError,
    };
  }
}

/**
 * Start an autonomous MERIDIAN Market-Maker & Cross-Margin Basis Bot.
 */
export function startMmBot(config: MmBotConfig = {}): MmBotHandle {
  const bot = new MeridianMmBot(config);
  bot.start();
  return {
    stop: () => bot.stop(),
    tickOnce: () => bot.tickOnce(),
    getStatus: () => bot.getStatus(),
  };
}
